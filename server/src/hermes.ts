import { randomUUID } from 'node:crypto';

/**
 * What the browser sees of a Hermes turn, one JSON object per SSE `data:`
 * line. Mirrored by HermesEvent in web/src/hermesEvents.ts. Deliberately
 * small: Hermes's own events also carry raw tool arguments, tool results and
 * the whole turn transcript, none of which belongs on a page with no login.
 */
export type HermesEvent =
  | { type: 'session'; id: string }
  | { type: 'delta'; text: string }
  | { type: 'thinking'; text: string }
  | { type: 'tool'; name: string; state: 'started' | 'completed' | 'failed'; preview?: string }
  | { type: 'denied'; text: string }
  | { type: 'error'; message: string }
  | { type: 'done' };

/** Only ids minted here are accepted back, so a page cannot name some other Hermes session and read into it. */
export const HERMES_SESSION_ID = /^dash_[0-9a-f-]{36}$/;

/** How many compressed-conversation aliases to remember before dropping the oldest. */
const MAX_ALIASES = 200;
const PREVIEW_MAX = 120;
/** For the short control calls (create, stop, deny), not for the turn itself. */
const CONTROL_TIMEOUT_MS = 10_000;

export class HermesError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
  }
}

interface Frame {
  event: string;
  data: Record<string, unknown>;
}

/** Splits an SSE byte stream into named JSON frames; comments and unparseable frames are skipped. */
export async function* readFrames(body: AsyncIterable<Uint8Array>): AsyncGenerator<Frame> {
  const decoder = new TextDecoder();
  let buffer = '';
  for await (const chunk of body) {
    buffer += decoder.decode(chunk, { stream: true });
    const blocks = buffer.split('\n\n');
    buffer = blocks.pop() ?? '';
    for (const block of blocks) {
      let event = 'message';
      let data = '';
      for (const line of block.split('\n')) {
        if (line.startsWith('event: ')) event = line.slice(7).trim();
        else if (line.startsWith('data: ')) data += line.slice(6);
      }
      if (!data) continue;
      try {
        yield { event, data: JSON.parse(data) as Record<string, unknown> };
      } catch {
        // Not JSON - nothing the chat could show.
      }
    }
  }
}

const str = (value: unknown): string => (typeof value === 'string' ? value : '');

/** Turns one run's Hermes frames into browser events. Holds state, so make one per turn. */
export function createTranslator(): (frame: Frame) => HermesEvent[] {
  let streamed = false;
  let toolSinceText = false;
  let failed = false;

  const text = (value: string): HermesEvent[] => {
    if (!value) return [];
    // Text either side of a tool call arrives as one run-on stream.
    const lead = streamed && toolSinceText ? '\n\n' : '';
    streamed = true;
    toolSinceText = false;
    return [{ type: 'delta', text: lead + value }];
  };
  const error = (message: string): HermesEvent[] => {
    if (failed) return [];
    failed = true;
    return [{ type: 'error', message }];
  };

  return ({ event, data }) => {
    switch (event) {
      case 'assistant.delta':
        return text(str(data['delta']));
      case 'assistant.completed':
        // Normally a repeat of the deltas; the only copy when nothing streamed.
        // Generated images are inlined as data URLs, unreadable as text.
        return streamed ? [] : text(str(data['content']).replace(/data:image\/[^\s)]+/g, 'image'));
      case 'tool.progress': {
        const delta = str(data['delta']);
        return delta && data['tool_name'] === '_thinking' ? [{ type: 'thinking', text: delta }] : [];
      }
      case 'tool.started':
      case 'tool.completed':
      case 'tool.failed': {
        toolSinceText = true;
        const preview = str(data['preview']).slice(0, PREVIEW_MAX);
        return [
          {
            type: 'tool',
            name: str(data['tool_name']) || 'tool',
            state: event.slice(5) as 'started' | 'completed' | 'failed',
            ...(preview && event === 'tool.started' ? { preview } : {}),
          },
        ];
      }
      case 'approval.request':
        return [{ type: 'denied', text: 'That step needs approval, which this dashboard cannot give, so it was refused.' }];
      case 'run.failed':
        return error(`Hermes could not finish${data['turn_exit_reason'] ? `: ${str(data['turn_exit_reason'])}` : ''}`);
      case 'error':
        // For the first seconds after a restart Hermes accepts the turn, then sends only this.
        if (str(data['message']).includes('runtime_draining')) return error('Hermes is starting - try again in a moment');
        return error(str(data['message']) || 'Hermes reported an error');
      case 'done':
        return [{ type: 'done' }];
      default:
        return [];
    }
  };
}

/** Client for Hermes's session API. `baseUrl` includes the /p/<profile> prefix. */
export class HermesClient {
  readonly #baseUrl: string;
  readonly #apiKey: string;
  /** Hermes moves a long conversation to a new session id when it compresses it; the browser keeps the first one. */
  readonly #aliases = new Map<string, string>();

  constructor(options: { baseUrl: string; apiKey: string }) {
    this.#baseUrl = options.baseUrl;
    this.#apiKey = options.apiKey;
  }

  async #post(path: string, body: unknown, signal: AbortSignal): Promise<Response> {
    let response: Response;
    try {
      response = await fetch(`${this.#baseUrl}${path}`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${this.#apiKey}`, 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
        signal,
      });
    } catch (error) {
      throw new HermesError(`cannot reach Hermes: ${error instanceof Error ? error.message : String(error)}`, 502);
    }
    if (response.ok) return response;
    const detail = (await response.json().catch(() => null)) as { error?: { message?: string; code?: string } } | null;
    if (detail?.error?.code === 'session_not_found') {
      throw new HermesError('Hermes no longer has this conversation - start a new chat', 410);
    }
    if (response.status === 429) throw new HermesError('Hermes is busy with other work - try again shortly', 503);
    const message = detail?.error?.message?.slice(0, 200);
    throw new HermesError(`Hermes returned ${response.status}${message ? `: ${message}` : ''}`, 502);
  }

  /** Starts a turn, creating the conversation when `sessionId` is null. Throws HermesError before any event exists. */
  async startTurn(
    sessionId: string | null,
    message: string,
    signal: AbortSignal,
  ): Promise<AsyncGenerator<HermesEvent>> {
    const id = sessionId ?? `dash_${randomUUID()}`;
    if (!sessionId) await (await this.#post('/api/sessions', { id }, signal)).body?.cancel();
    const target = encodeURIComponent(this.#aliases.get(id) ?? id);
    const response = await this.#post(`/api/sessions/${target}/chat/stream`, { message }, signal);
    if (!response.body) throw new HermesError('Hermes returned an empty reply', 502);
    return this.#events(id, response.body as unknown as AsyncIterable<Uint8Array>, signal);
  }

  async *#events(id: string, body: AsyncIterable<Uint8Array>, signal: AbortSignal): AsyncGenerator<HermesEvent> {
    const translate = createTranslator();
    let runId = '';
    let finished = false;
    // Hermes only notices a dropped stream on its next write, up to 10 s away
    // during a quiet tool call, so an aborted turn is also stopped by name.
    const stop = () => {
      if (runId && !finished) void this.#control(`/v1/runs/${encodeURIComponent(runId)}/stop`, {});
    };
    signal.addEventListener('abort', stop, { once: true });
    try {
      yield { type: 'session', id };
      for await (const frame of readFrames(body)) {
        runId ||= str(frame.data['run_id']);
        if (frame.event === 'approval.request') {
          const requestId = str(frame.data['request_id']);
          await this.#control(`/v1/runs/${encodeURIComponent(runId)}/approval`, {
            choice: 'deny',
            ...(requestId ? { request_id: requestId } : {}),
          });
        }
        if (frame.event === 'assistant.completed') this.#remember(id, str(frame.data['session_id']));
        for (const event of translate(frame)) {
          if (event.type === 'done') finished = true;
          yield event;
        }
        if (finished) return;
      }
      if (!signal.aborted) yield { type: 'error', message: 'the connection to Hermes ended early' };
    } catch (error) {
      if (!signal.aborted) {
        yield { type: 'error', message: error instanceof Error ? error.message : String(error) };
      }
    } finally {
      signal.removeEventListener('abort', stop);
    }
  }

  #remember(id: string, current: string) {
    if (!current || current === id) return;
    this.#aliases.delete(id);
    this.#aliases.set(id, current);
    if (this.#aliases.size > MAX_ALIASES) this.#aliases.delete(this.#aliases.keys().next().value!);
  }

  /** Best effort: a stop or denial that fails leaves Hermes's own disconnect and approval timeouts in charge. */
  async #control(path: string, body: unknown): Promise<void> {
    try {
      await (await this.#post(path, body, AbortSignal.timeout(CONTROL_TIMEOUT_MS))).body?.cancel();
    } catch {
      // See above.
    }
  }
}
