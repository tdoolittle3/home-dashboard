import { createServer, request, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import Fastify, { type FastifyInstance } from 'fastify';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AppConfig } from '../src/config.js';
import type { HaClient } from '../src/ha/client.js';
import type { HermesEvent } from '../src/hermes.js';
import { registerApiRoutes } from '../src/routes/api.js';
import type { SnapshotBuilder } from '../src/snapshot.js';

/** A stand-in for Hermes's API server, speaking the frames its session stream does. */
type Turn = (send: (event: string, data?: object) => void, res: ServerResponse) => void;

let app: FastifyInstance;
let hermes: Server;
let calls: { path: string; auth: string | undefined; body: Record<string, unknown> }[];

async function start(turn: Turn, streamStatus = 200) {
  calls = [];
  hermes = createServer((req: IncomingMessage, res) => {
    let raw = '';
    req.on('data', (chunk) => (raw += chunk));
    req.on('end', () => {
      calls.push({ path: req.url!, auth: req.headers.authorization, body: JSON.parse(raw) });
      if (!req.url!.endsWith('/chat/stream')) {
        res.writeHead(200, { 'Content-Type': 'application/json' }).end('{}');
      } else if (streamStatus !== 200) {
        res
          .writeHead(streamStatus, { 'Content-Type': 'application/json' })
          .end(JSON.stringify({ error: { message: 'nope', code: streamStatus === 404 ? 'session_not_found' : 'x' } }));
      } else {
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        turn((event, data = {}) => {
          res.write(`event: ${event}\ndata: ${JSON.stringify({ run_id: 'run_1', ...data })}\n\n`);
        }, res);
      }
    });
  });
  await new Promise<void>((resolve) => hermes.listen(0, '127.0.0.1', resolve));
  const { port } = hermes.address() as AddressInfo;
  const config = {
    hermes: { baseUrl: `http://127.0.0.1:${port}/p/dashboard`, apiKey: 'secret' },
    llamaSwap: null,
    dashboard: { title: 'Home', panels: [], links: [] },
    watchedEntities: [],
    controllableEntities: new Set(),
    proxyableCameras: new Set(),
  } as unknown as AppConfig;
  app = Fastify();
  registerApiRoutes(app, config, {} as HaClient, {} as SnapshotBuilder, null);
}

const post = (payload: object) => app.inject({ method: 'POST', url: '/api/chat/hermes', payload });

const eventsOf = (body: string): HermesEvent[] =>
  body
    .split('\n')
    .filter((line) => line.startsWith('data: '))
    .map((line) => JSON.parse(line.slice(6)) as HermesEvent);

afterEach(async () => {
  await app?.close();
  hermes?.closeAllConnections();
  await new Promise((resolve) => hermes.close(resolve));
});

describe('POST /api/chat/hermes', () => {
  it('creates a session, then relays text and tool steps without arguments or transcript', async () => {
    await start((send, res) => {
      send('run.started');
      send('tool.progress', { tool_name: '_thinking', delta: 'hmm' });
      send('assistant.delta', { delta: 'Looking.' });
      send('tool.started', { tool_name: 'web_search', preview: 'weather', args: { q: 'PRIVATE' } });
      send('tool.completed', { tool_name: 'web_search', args: { q: 'PRIVATE' } });
      send('assistant.delta', { delta: 'Sunny.' });
      send('assistant.completed', { content: 'Sunny.' });
      send('run.completed', { messages: ['PRIVATE'] });
      send('done');
      res.end();
    });
    const res = await post({ message: ' weather? ' });
    expect(res.body).not.toContain('PRIVATE');
    const [session, ...rest] = eventsOf(res.body);
    expect(rest).toEqual([
      { type: 'thinking', text: 'hmm' },
      { type: 'delta', text: 'Looking.' },
      { type: 'tool', name: 'web_search', state: 'started', preview: 'weather' },
      { type: 'tool', name: 'web_search', state: 'completed' },
      { type: 'delta', text: '\n\nSunny.' },
      { type: 'done' },
    ]);
    const id = (session as { id: string }).id;
    expect(id).toMatch(/^dash_/);
    expect(calls).toEqual([
      { path: '/p/dashboard/api/sessions', auth: 'Bearer secret', body: { id } },
      { path: `/p/dashboard/api/sessions/${id}/chat/stream`, auth: 'Bearer secret', body: { message: 'weather?' } },
    ]);
  });

  it('continues a session, following it when Hermes compresses it into a new id', async () => {
    await start((send, res) => {
      send('assistant.completed', { content: 'ok', session_id: 'compressed_2' });
      send('done');
      res.end();
    });
    const first = eventsOf((await post({ message: 'one' })).body);
    expect(first[1]).toEqual({ type: 'delta', text: 'ok' });
    const sessionId = (first[0] as { id: string }).id;
    const second = eventsOf((await post({ message: 'two', sessionId })).body);
    expect(second[0]).toEqual({ type: 'session', id: sessionId });
    expect(calls.map((call) => call.path)).toEqual([
      '/p/dashboard/api/sessions',
      `/p/dashboard/api/sessions/${sessionId}/chat/stream`,
      '/p/dashboard/api/sessions/compressed_2/chat/stream',
    ]);
  });

  it('refuses session ids it did not mint, and empty or oversized messages', async () => {
    await start(() => {});
    expect((await post({ message: 'hi', sessionId: 'telegram_123' })).statusCode).toBe(400);
    expect((await post({ message: 'hi', sessionId: '../x' })).statusCode).toBe(400);
    expect((await post({ message: '  ' })).statusCode).toBe(400);
    expect((await post({ message: 'x'.repeat(8_001) })).statusCode).toBe(400);
    expect(calls).toEqual([]);
  });

  it('denies approval requests rather than leaving the run waiting', async () => {
    await start((send, res) => {
      send('approval.request', { request_id: 'r1', command: 'rm -rf /' });
      send('done');
      res.end();
    });
    const res = await post({ message: 'clean up' });
    expect(res.body).not.toContain('rm -rf');
    expect(eventsOf(res.body)[1]).toMatchObject({ type: 'denied' });
    expect(calls.at(-1)).toMatchObject({
      path: '/p/dashboard/v1/runs/run_1/approval',
      body: { choice: 'deny', request_id: 'r1' },
    });
  });

  it('reports a failed run, and a stream that just ends', async () => {
    await start((send, res) => {
      send('run.failed', { turn_exit_reason: 'max_iterations' });
      send('done');
      res.end();
    });
    expect(eventsOf((await post({ message: 'x' })).body)[1]).toEqual({
      type: 'error',
      message: 'Hermes could not finish: max_iterations',
    });
    await app.close();
    hermes.close();

    await start((send, res) => {
      send('assistant.delta', { delta: 'par' });
      res.end();
    });
    expect(eventsOf((await post({ message: 'x' })).body).at(-1)).toMatchObject({ type: 'error' });
  });

  it('says Hermes is starting when it is not ready for turns yet', async () => {
    await start((send, res) => {
      send('error', { message: 'runtime_draining' });
      send('done');
      res.end();
    });
    expect(eventsOf((await post({ message: 'x' })).body)[1]).toEqual({
      type: 'error',
      message: 'Hermes is starting - try again in a moment',
    });
  });

  it('explains a conversation Hermes has lost', async () => {
    await start(() => {}, 404);
    const res = await post({ message: 'x', sessionId: 'dash_00000000-0000-0000-0000-000000000000' });
    expect(res.statusCode).toBe(410);
    expect(res.json().error).toMatch(/start a new chat/);
  });

  it('stops the run when the browser goes away', async () => {
    await start((send) => send('run.started'));
    const url = await app.listen({ port: 0, host: '127.0.0.1' });
    // Not fetch: after an abort, Node 22's opens a spare idle connection that
    // app.close() then waits on forever.
    const payload = JSON.stringify({ message: 'long job' });
    const browser = request(`${url}/api/chat/hermes`, {
      method: 'POST',
      agent: false,
      headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) },
    });
    browser.on('error', () => {});
    await new Promise<void>((resolve) => {
      browser.on('response', (res) => res.on('error', () => {}).once('data', () => resolve()));
      browser.end(payload);
    });
    await new Promise((resolve) => setTimeout(resolve, 50));
    browser.destroy();
    await vi.waitFor(() => expect(calls.at(-1)?.path).toBe('/p/dashboard/v1/runs/run_1/stop'));
  });
});
