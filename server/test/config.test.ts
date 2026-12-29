import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { loadConfig } from '../src/config.js';

const OWNED_ENV = /^(HA_|FRIGATE_|MESH_|LLAMA_|HERMES_|STT_|TTS_|HOST_|DOCKER_|DASHBOARD_|PORT$|JELLYFIN_|IMMICH_|ADGUARD_|UPTIME_)/;

let dir: string;
let saved: NodeJS.ProcessEnv;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'dash-config-'));
  saved = { ...process.env };
  for (const key of Object.keys(process.env)) {
    if (OWNED_ENV.test(key)) delete process.env[key];
  }
  process.env['HA_BASE_URL'] = 'http://ha.local:8123/';
  process.env['HA_TOKEN'] = 'token';
});

afterEach(() => {
  process.env = saved;
  rmSync(dir, { recursive: true, force: true });
});

function load(dashboard: unknown) {
  const path = join(dir, 'dashboard.json');
  writeFileSync(path, JSON.stringify(dashboard));
  process.env['DASHBOARD_CONFIG'] = path;
  return loadConfig();
}

describe('loadConfig', () => {
  it('rejects an osUpdates entry the banner could not render', () => {
    const entry = { entity_id: 'sensor.box_next_os_update', name: 'box', affects: 'Everything' };
    expect(() => load({ panels: [], osUpdates: [{ ...entry, entity_id: 'nope' }] })).toThrow(/osUpdates.*entity_id/);
    expect(() => load({ panels: [], osUpdates: [{ ...entry, affects: ' ' }] })).toThrow(/needs a "affects"/);
    expect(load({ panels: [], osUpdates: [entry] }).dashboard.osUpdates).toEqual([entry]);
    expect(load({ panels: [] }).dashboard.osUpdates).toBeUndefined();
  });

  it('defaults TTS to Kokoro on ladybird, and TTS_BASE_URL=off turns it off', () => {
    expect(load({ panels: [] }).tts).toEqual({ baseUrl: 'http://192.168.0.13:8880', voice: 'am_michael' });
    process.env['TTS_BASE_URL'] = 'http://tts.local:9000/';
    process.env['TTS_VOICE'] = 'af_heart';
    expect(load({ panels: [] }).tts).toEqual({ baseUrl: 'http://tts.local:9000', voice: 'af_heart' });
    process.env['TTS_BASE_URL'] = 'off';
    expect(load({ panels: [] }).tts).toBeNull();
  });

  it('takes a Hermes URL only when it names a profile', () => {
    expect(load({ panels: [] }).hermes).toBeNull();
    process.env['HERMES_API_KEY'] = 'k';
    process.env['HERMES_BASE_URL'] = 'http://hermes.local:8642/p/dashboard/';
    expect(load({ panels: [] }).hermes).toEqual({ baseUrl: 'http://hermes.local:8642/p/dashboard', apiKey: 'k' });
    process.env['HERMES_BASE_URL'] = 'http://hermes.local:8642';
    expect(() => load({ panels: [] })).toThrow(/must name a Hermes profile/);
  });

  it('derives the watch, control and camera allowlists from panels', () => {
    const config = load({
      panels: [
        {
          id: 'c',
          title: 'Controls',
          type: 'controls',
          entities: [{ entity_id: 'switch.fan' }],
          lights: { entities: [{ entity_id: 'light.lamp' }] },
          sensors: [{ entity_id: 'binary_sensor.door' }],
        },
        { id: 'e', title: 'Temps', type: 'entities', entities: [{ entity_id: 'sensor.temp' }] },
        { id: 'cam', title: 'Cams', type: 'cameras', cameras: [{ name: 'driveway' }] },
      ],
      outdoor: { temperature: 'sensor.out_t', humidity: 'sensor.out_h' },
      osUpdates: [{ entity_id: 'sensor.box_next_os_update', name: 'box', affects: 'Everything' }],
    });

    expect([...config.controllableEntities].sort()).toEqual(['light.lamp', 'switch.fan']);
    expect(config.watchedEntities).toEqual(
      expect.arrayContaining([
        'switch.fan',
        'light.lamp',
        'binary_sensor.door',
        'sensor.temp',
        'sensor.out_t',
        'sensor.out_h',
        'sensor.box_next_os_update',
      ]),
    );
    // Read-only sensors and entity rows stream, but must never become writable.
    expect(config.controllableEntities.has('binary_sensor.door')).toBe(false);
    expect(config.controllableEntities.has('sensor.temp')).toBe(false);
    expect([...config.proxyableCameras]).toEqual(['driveway']);
  });

  it('accepts host names on a disk panel and rejects anything else', () => {
    const panel = { id: 's', title: 'Storage', type: 'entities', chart: 'disk', entities: [{ entity_id: 'sensor.a' }] };
    expect(() => load({ panels: [{ ...panel, diskHost: 'ladybird', hosts: ['snibbly'] }] })).not.toThrow();
    expect(() => load({ panels: [{ ...panel, hosts: 'snibbly' }] })).toThrow(/"hosts" to be an array/);
    expect(() => load({ panels: [{ ...panel, hosts: ['snibbly:9100'] }] })).toThrow(/invalid host name/);
  });

  it('strips trailing slashes and applies defaults', () => {
    const config = load({ panels: [] });
    expect(config.ha.baseUrl).toBe('http://ha.local:8123');
    expect(config.port).toBe(8099);
    expect(config.hostRestart).toBeNull();
    expect(config.mesh).toBeNull();
  });

  it('enables host restart only for exactly HOST_RESTART=1', () => {
    process.env['HOST_RESTART'] = 'true';
    expect(load({ panels: [] }).hostRestart).toBeNull();
    process.env['HOST_RESTART'] = '1';
    expect(load({ panels: [] }).hostRestart).toMatchObject({ socketPath: '/var/run/docker.sock' });
  });

  it('requires HA_TOKEN', () => {
    delete process.env['HA_TOKEN'];
    expect(() => load({ panels: [] })).toThrow(/HA_TOKEN is required/);
  });

  it('accepts a link with group, icon and a health url', () => {
    const config = load({
      panels: [],
      links: [
        {
          label: 'Hermes',
          url: 'https://x.ts.net:9119',
          health: 'http://192.168.0.13:9103/health/hermes',
          group: 'Apps',
          icon: 'bot',
        },
      ],
    });
    expect(config.dashboard.links[0]).toMatchObject({ group: 'Apps', icon: 'bot' });
  });

  it('ships health urls the container can reach', () => {
    process.env['DASHBOARD_CONFIG'] = fileURLToPath(new URL('../../config/dashboard.json', import.meta.url));
    const { links } = loadConfig().dashboard;
    // No tailnet DNS in the container, and `tailscale serve` refuses bridge traffic.
    const unreachable = links.filter((link) => link.health && /\.ts\.net$|^100\./.test(new URL(link.health).hostname));
    expect(unreachable).toEqual([]);
    for (const label of ['Hermes', 'Hermes Reports']) {
      expect(links.find((link) => link.label === label)?.health).toBeTruthy();
    }
  });

  const invalid: [string, unknown, RegExp][] = [
    [
      'duplicate panel ids',
      {
        panels: [
          { id: 'a', title: 'A', type: 'mesh' },
          { id: 'a', title: 'B', type: 'mesh' },
        ],
      },
      /duplicate panel id/,
    ],
    [
      'a malformed entity id',
      { panels: [{ id: 'a', title: 'A', type: 'entities', entities: [{ entity_id: 'Not An Entity' }] }] },
      /invalid entity_id/,
    ],
    [
      'a camera name that is not path-safe',
      { panels: [{ id: 'a', title: 'A', type: 'cameras', cameras: [{ name: '../etc' }] }] },
      /invalid camera name/,
    ],
    ['an unknown panel type', { panels: [{ id: 'a', title: 'A', type: 'nope' }] }, /unknown type/],
    [
      'an adsb baseHost with a path or userinfo',
      { panels: [{ id: 'a', title: 'A', type: 'adsb', baseHost: 'user@evil.com/x' }] },
      /baseHost/,
    ],
    [
      'adsb panels pointing at different receivers',
      {
        panels: [
          { id: 'a', title: 'A', type: 'adsb', baseHost: 'one:8080' },
          { id: 'b', title: 'B', type: 'adsb', baseHost: 'two:8080' },
        ],
      },
      /disagree/,
    ],
    [
      'a non-http link',
      { panels: [], links: [{ label: 'x', url: 'javascript:alert(1)' }] },
      /http\(s\)/,
    ],
    [
      'a link with an empty group',
      { panels: [], links: [{ label: 'x', url: 'http://x.ts.net', group: ' ' }] },
      /empty "group"/,
    ],
    [
      'a system metric with warn above crit',
      {
        panels: [
          {
            id: 'a',
            title: 'A',
            type: 'system',
            metrics: [{ entity_id: 'sensor.cpu', warn: 90, crit: 50 }],
          },
        ],
      },
      /"warn" above "crit"/,
    ],
  ];

  it.each(invalid)('rejects %s', (_name, dashboard, message) => {
    expect(() => load(dashboard)).toThrow(message);
  });

  it('validates the mesh env block', () => {
    process.env['MESH_MQTT_URL'] = 'http://wrong';
    expect(() => load({ panels: [] })).toThrow(/mqtt:\/\//);
    process.env['MESH_MQTT_URL'] = 'mqtt://broker:1883';
    expect(() => load({ panels: [] })).toThrow(/MESH_CHANNEL/);
    process.env['MESH_CHANNEL'] = 'homemesh';
    process.env['MESH_GATEWAY_NODE'] = '12345';
    expect(load({ panels: [] }).mesh).toMatchObject({
      channel: 'homemesh',
      gatewayNode: 12345,
      channelIndex: null,
      stateFile: null,
      ntfy: null,
    });
  });

  it('validates the optional mesh state file and ntfy settings', () => {
    process.env['MESH_MQTT_URL'] = 'mqtt://broker:1883';
    process.env['MESH_CHANNEL'] = 'homemesh';
    process.env['MESH_STATE_FILE'] = '/app/data/mesh-state.json';
    process.env['MESH_NTFY_URL'] = 'ntfy.local';
    expect(() => load({ panels: [] })).toThrow(/MESH_NTFY_URL/);
    process.env['MESH_NTFY_URL'] = 'http://ntfy.local:8090/';
    expect(() => load({ panels: [] })).toThrow(/MESH_NTFY_TOPIC/);
    process.env['MESH_NTFY_TOPIC'] = 'ladybird-house';
    expect(load({ panels: [] }).mesh).toMatchObject({
      stateFile: '/app/data/mesh-state.json',
      ntfy: { url: 'http://ntfy.local:8090', topic: 'ladybird-house', token: null },
    });
  });
});
