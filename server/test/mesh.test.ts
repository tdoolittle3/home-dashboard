import { EventEmitter } from 'node:events';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MeshClient, type MeshClientConfig } from '../src/mesh/client.js';
import { registerMeshNotifier } from '../src/mesh/notify.js';

/** Stand-in for the mqtt.js client: records publishes, lets tests fire events. */
class FakeBroker extends EventEmitter {
  published: { topic: string; body: Record<string, unknown> }[] = [];
  subscribe(_topics: string[], done: (error: Error | null) => void): void {
    done(null);
  }
  publish(topic: string, payload: string): void {
    this.published.push({ topic, body: JSON.parse(payload) as Record<string, unknown> });
  }
  end(): void {}
}

let broker: FakeBroker;
vi.mock('mqtt', () => ({
  default: {
    connect: () => {
      broker = new FakeBroker();
      return broker;
    },
  },
}));

const GATEWAY = 0x1bbeef5c;
const GATEWAY_ID = '!1bbeef5c';
const OTHER = 0x0a0b0c0d;
const BROADCAST = 4_294_967_295;

function makeConfig(over: Partial<MeshClientConfig> = {}): MeshClientConfig {
  return {
    mqttUrl: 'mqtt://broker.invalid:1883',
    rootTopic: 'msh/US',
    channel: 'homemesh',
    channelIndex: 0,
    gatewayNode: GATEWAY,
    stateFile: null,
    ...over,
  };
}

describe('MeshClient', () => {
  let dir: string;
  let clients: MeshClient[];
  let nextId: number;

  function make(over: Partial<MeshClientConfig> = {}, connect = true): MeshClient {
    const client = new MeshClient(makeConfig(over), () => {});
    clients.push(client);
    if (connect) {
      client.start();
      broker.emit('connect');
    }
    return client;
  }

  /** An uplink frame as the gateway publishes it, stamped "now" unless told otherwise. */
  function frame(
    client: MeshClient,
    channel: string,
    envelope: Record<string, unknown>,
    gatewayId = GATEWAY_ID,
  ): void {
    client.ingest(
      `msh/US/2/json/${channel}/${gatewayId}`,
      Buffer.from(
        JSON.stringify({ id: nextId++, from: OTHER, to: BROADCAST, timestamp: Math.floor(Date.now() / 1000), ...envelope }),
      ),
    );
  }

  const text = (body: string, extra: Record<string, unknown> = {}) => ({
    type: 'text',
    payload: { text: body },
    ...extra,
  });

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-14T12:00:00Z'));
    dir = mkdtempSync(join(tmpdir(), 'dash-mesh-'));
    clients = [];
    nextId = 1000;
  });

  afterEach(() => {
    for (const client of clients) client.stop();
    vi.useRealTimers();
    rmSync(dir, { recursive: true, force: true });
  });

  describe('feed', () => {
    it('shows a text once however many times the radio retries it', () => {
      const client = make();
      frame(client, 'homemesh', text('hello', { id: 42 }));
      frame(client, 'homemesh', text('hello', { id: 42 }));
      frame(client, 'homemesh', text('hello', { id: 42 }));
      expect(client.summary().messages.map((m) => m.text)).toEqual(['hello']);
    });

    it('gives id-less packets distinct ids so the feed can key on them', () => {
      const client = make();
      frame(client, 'homemesh', text('one', { id: 0 }));
      frame(client, 'homemesh', text('two', { id: 0 }));
      const ids = client.summary().messages.map((m) => m.id);
      expect(new Set(ids).size).toBe(2);
    });

    it('keeps the downlink pseudo-channel out of the tabs', () => {
      const client = make();
      frame(client, 'mqtt', text('echo of our own publish'));
      frame(client, 'LongFast', { type: 'telemetry', payload: {} });
      const summary = client.summary();
      expect(summary.channels).toEqual(['LongFast', 'homemesh']);
      expect(summary.messages).toEqual([]);
    });

    it('keeps the DM recipient on the message', () => {
      const client = make();
      frame(client, 'homemesh', text('psst', { to: GATEWAY }));
      expect(client.summary().messages[0]?.to).toBe(GATEWAY);
    });

    it('ignores frames that are not JSON objects with a sender', () => {
      const client = make();
      client.ingest(`msh/US/2/json/homemesh/${GATEWAY_ID}`, Buffer.from('not json'));
      client.ingest(`msh/US/2/json/homemesh/${GATEWAY_ID}`, Buffer.from('null'));
      client.ingest(`msh/US/2/json/homemesh/${GATEWAY_ID}`, Buffer.from('{"type":"text"}'));
      expect(client.summary().nodes).toEqual([]);
    });
  });

  describe('timestamps', () => {
    it('uses the gateway stamp while it agrees with the server clock', () => {
      const client = make();
      const stamp = Math.floor(Date.now() / 1000) - 120;
      frame(client, 'homemesh', text('recent', { timestamp: stamp }));
      expect(client.summary().messages[0]?.timestamp).toBe(stamp);
    });

    it('falls back to receive time for a missing or wildly wrong stamp', () => {
      const client = make();
      const now = Math.floor(Date.now() / 1000);
      frame(client, 'homemesh', text('no clock', { timestamp: 0 }));
      frame(client, 'homemesh', text('1970s clock', { timestamp: 86_400 }));
      frame(client, 'homemesh', text('future clock', { timestamp: now + 7 * 86_400 }));
      expect(client.summary().messages.map((m) => m.timestamp)).toEqual([now, now, now]);
    });
  });

  describe('sending', () => {
    it('learns a channel index from uplink traffic and sends on it', () => {
      const client = make();
      expect(client.canSendOn('LongFast')).toBe(false);
      frame(client, 'LongFast', { type: 'telemetry', channel: 1, payload: {} });
      expect(client.summary().sendable).toEqual(['LongFast', 'homemesh']);

      client.send('hi all', 'LongFast');
      expect(broker.published).toEqual([
        {
          topic: 'msh/US/2/json/mqtt/',
          body: { from: GATEWAY, type: 'sendtext', payload: 'hi all', channel: 1 },
        },
      ]);
    });

    it('refuses to send while the broker is down or the gateway is unknown', () => {
      expect(() => make({}, false).send('x')).toThrow(/not available/);
      expect(() => make({ gatewayNode: null }).send('x')).toThrow(/not available/);
    });

    it('marks a send confirmed when the gateway echoes it, without a duplicate', () => {
      const client = make();
      client.send('on my way');
      expect(client.summary().messages.map((m) => m.delivery)).toEqual(['pending']);

      frame(client, 'homemesh', text('on my way', { from: GATEWAY }));
      const { messages } = client.summary();
      expect(messages).toHaveLength(1);
      expect(messages[0]).toMatchObject({ viaDashboard: true, delivery: 'confirmed' });
    });

    it('marks a send unconfirmed when no echo arrives, and a late echo still confirms it', () => {
      const client = make();
      const changes = vi.fn();
      client.send('anyone there');
      client.addListener(changes);

      vi.advanceTimersByTime(31_000);
      expect(client.summary().messages[0]?.delivery).toBe('unconfirmed');
      expect(changes).toHaveBeenCalled();

      frame(client, 'homemesh', text('anyone there', { from: GATEWAY }));
      const { messages } = client.summary();
      expect(messages).toHaveLength(1);
      expect(messages[0]?.delivery).toBe('confirmed');
    });

    it('treats gateway texts that match no send as ordinary messages', () => {
      const client = make();
      client.send('first');
      frame(client, 'homemesh', text('typed on the gateway itself', { from: GATEWAY }));
      const { messages } = client.summary();
      expect(messages.map((m) => [m.text, m.delivery])).toEqual([
        ['first', 'pending'],
        ['typed on the gateway itself', null],
      ]);
    });

    it('confirms two identical sends one echo at a time', () => {
      const client = make();
      client.send('ping');
      client.send('ping');
      frame(client, 'homemesh', text('ping', { from: GATEWAY }));
      expect(client.summary().messages.map((m) => m.delivery)).toEqual(['confirmed', 'pending']);
      frame(client, 'homemesh', text('ping', { from: GATEWAY }));
      expect(client.summary().messages.map((m) => m.delivery)).toEqual(['confirmed', 'confirmed']);
    });
  });

  describe('gateway status', () => {
    it('reads the retained stat frame', () => {
      const client = make();
      expect(client.status.gatewayOnline).toBeNull();
      client.ingest(`msh/US/2/stat/${GATEWAY_ID}`, Buffer.from('online'));
      expect(client.status.gatewayOnline).toBe(true);
      client.ingest(`msh/US/2/stat/${GATEWAY_ID}`, Buffer.from('offline'));
      expect(client.status.gatewayOnline).toBe(false);
    });

    it('records uplink from the configured gateway only', () => {
      const client = make();
      frame(client, 'LongFast', { type: 'telemetry', payload: {} }, '!deadbeef');
      expect(client.status.lastUplink).toBeNull();
      frame(client, 'LongFast', { type: 'telemetry', payload: {} });
      expect(client.status.lastUplink).toBe(Math.floor(Date.now() / 1000));
    });

    it('counts any uplink when no gateway is configured', () => {
      const client = make({ gatewayNode: null });
      frame(client, 'LongFast', { type: 'telemetry', payload: {} }, '!deadbeef');
      expect(client.status.lastUplink).not.toBeNull();
    });
  });

  describe('roster', () => {
    it('merges nodeinfo, both telemetry kinds, position and link quality into one node', () => {
      const client = make();
      frame(client, 'LongFast', { type: 'nodeinfo', payload: { id: '!0a0b0c0d', longname: 'Ridge Relay', shortname: 'RDG' } });
      frame(client, 'LongFast', { type: 'telemetry', payload: { battery_level: 87, voltage: 4.05 } });
      frame(client, 'LongFast', { type: 'telemetry', payload: { temperature: 21.5, relative_humidity: 40 } });
      frame(client, 'LongFast', {
        type: 'position',
        snr: 6.25,
        rssi: -91,
        hops_away: 2,
        payload: { latitude_i: 404_000_000, longitude_i: -1_050_700_000, altitude: 1520 },
      });

      expect(client.summary().nodes).toEqual([
        expect.objectContaining({
          num: OTHER,
          id: '!0a0b0c0d',
          longName: 'Ridge Relay',
          shortName: 'RDG',
          batteryLevel: 87,
          voltage: 4.05,
          temperature: 21.5,
          relativeHumidity: 40,
          snr: 6.25,
          rssi: -91,
          hopsAway: 2,
          latitude: 40.4,
          longitude: -105.07,
          altitude: 1520,
        }),
      ]);
      expect(client.nameOf(OTHER)).toBe('Ridge Relay');
      expect(client.nameOf(1)).toBe('!00000001');
    });

    it('ignores a 0,0 position', () => {
      const client = make();
      frame(client, 'LongFast', { type: 'position', payload: { latitude_i: 0, longitude_i: 0 } });
      expect(client.summary().nodes[0]).toMatchObject({ latitude: null, longitude: null });
    });

    it('forgets nodes silent for two days but never the gateway', () => {
      const client = make();
      frame(client, 'LongFast', { type: 'telemetry', from: GATEWAY, payload: {} });
      frame(client, 'LongFast', { type: 'telemetry', from: 111, payload: {} });
      vi.advanceTimersByTime(47 * 3_600_000);
      frame(client, 'LongFast', { type: 'telemetry', from: 222, payload: {} });
      vi.advanceTimersByTime(2 * 3_600_000);
      expect(client.summary().nodes.map((n) => n.num).sort()).toEqual([222, GATEWAY].sort());
    });

    it('caps the roster at the most recently heard nodes', () => {
      const client = make();
      for (let i = 1; i <= 170; i += 1) {
        vi.advanceTimersByTime(1_000);
        frame(client, 'LongFast', { type: 'telemetry', from: i, payload: {} });
      }
      const nums = client.summary().nodes.map((n) => n.num);
      expect(nums).toHaveLength(150);
      expect(nums).toContain(170);
      expect(nums).not.toContain(1);
    });
  });

  describe('persistence', () => {
    it('restores the feed, roster and learned channel indexes after a restart', () => {
      const stateFile = join(dir, 'nested', 'mesh-state.json');
      const first = make({ stateFile });
      frame(first, 'LongFast', { type: 'nodeinfo', channel: 1, payload: { longname: 'Ridge Relay' } });
      frame(first, 'LongFast', text('hello mesh', { id: 77, channel: 1 }));
      first.send('reply', 'LongFast');
      first.stop();

      const second = make({ stateFile });
      const summary = second.summary();
      expect(summary.channels).toEqual(['LongFast', 'homemesh']);
      expect(summary.sendable).toContain('LongFast');
      expect(summary.nodes[0]).toMatchObject({ num: OTHER, longName: 'Ridge Relay' });
      // The pending send was never confirmed before the restart.
      expect(summary.messages.map((m) => [m.text, m.delivery])).toEqual([
        ['hello mesh', null],
        ['reply', 'unconfirmed'],
      ]);
      expect(second.status.lastUplink).not.toBeNull();

      // Dedupe and synthetic ids carry over too: a retry of 77 stays hidden
      // and a new send cannot reuse the restored send's id.
      frame(second, 'LongFast', text('hello mesh', { id: 77, channel: 1 }));
      second.send('again', 'LongFast');
      const ids = second.summary().messages.map((m) => m.id);
      expect(ids).toHaveLength(3);
      expect(new Set(ids).size).toBe(3);
    });

    it('writes on a debounce, not per frame', async () => {
      const stateFile = join(dir, 'mesh-state.json');
      const client = make({ stateFile });
      frame(client, 'homemesh', text('one'));
      expect(() => readFileSync(stateFile)).toThrow();
      await vi.advanceTimersByTimeAsync(5_100);
      vi.useRealTimers();
      await vi.waitFor(() => {
        const saved = JSON.parse(readFileSync(stateFile, 'utf8')) as { messages: Record<string, unknown[]> };
        expect(saved.messages['homemesh']).toHaveLength(1);
      });
    });

    it('starts empty from a corrupt or foreign state file', () => {
      const stateFile = join(dir, 'mesh-state.json');
      writeFileSync(stateFile, '{"version":99,"messages":{"homemesh":[{"text":"old"}]}}');
      expect(make({ stateFile }).summary().messages).toEqual([]);
      writeFileSync(stateFile, 'garbage');
      expect(make({ stateFile }).summary().messages).toEqual([]);
    });

    it('lets the configured home index win over a stale persisted one', () => {
      const stateFile = join(dir, 'mesh-state.json');
      const first = make({ stateFile, channelIndex: 0 });
      frame(first, 'homemesh', text('x', { channel: 0 }));
      first.stop();

      const second = make({ stateFile, channelIndex: 3 });
      second.send('moved');
      expect(broker.published[0]?.body['channel']).toBe(3);
    });
  });

  describe('ntfy alerts', () => {
    let fetchMock: ReturnType<typeof vi.fn>;

    beforeEach(() => {
      fetchMock = vi.fn().mockResolvedValue(new Response(null, { status: 200 }));
      vi.stubGlobal('fetch', fetchMock);
    });

    afterEach(() => {
      vi.unstubAllGlobals();
    });

    const ntfy = { url: 'http://ntfy.invalid', topic: 'ladybird-house', token: 'secret' };

    function watch(client: MeshClient): void {
      registerMeshNotifier(client, ntfy, { channel: 'homemesh', gatewayNode: GATEWAY }, () => {});
    }

    it('pushes home-channel texts with the sender name, as a JSON body', () => {
      const client = make();
      watch(client);
      frame(client, 'homemesh', { type: 'nodeinfo', payload: { longname: 'Café ☕ node' } });
      frame(client, 'homemesh', text('dinner is ready'));

      expect(fetchMock).toHaveBeenCalledTimes(1);
      const [url, init] = fetchMock.mock.calls[0] as [string, { headers: Record<string, string>; body: string }];
      expect(url).toBe('http://ntfy.invalid/');
      expect(init.headers['Authorization']).toBe('Bearer secret');
      expect(JSON.parse(init.body)).toMatchObject({
        topic: 'ladybird-house',
        title: 'Mesh · Café ☕ node',
        message: 'dinner is ready',
      });
    });

    it('pushes DMs to the gateway but stays quiet for the public channel, retries, sends and echoes', () => {
      const client = make();
      watch(client);
      frame(client, 'LongFast', text('stranger chatter', { channel: 1 }));
      frame(client, 'LongFast', text('dm for someone else', { to: 999 }));
      client.send('from the dashboard');
      frame(client, 'homemesh', text('from the dashboard', { from: GATEWAY }));
      expect(fetchMock).not.toHaveBeenCalled();

      frame(client, 'LongFast', text('dm for the house', { to: GATEWAY, id: 500 }));
      frame(client, 'LongFast', text('dm for the house', { to: GATEWAY, id: 500 }));
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });
  });
});
