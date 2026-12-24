import { afterEach, describe, expect, it, vi } from 'vitest';
import { cameraRows, createStorageSource, hostDisks, tiersByCamera, toPolicy } from '../src/sources/storage.js';

const v = (metric: Record<string, string>, value: string) => ({ metric, value: [0, value] as [number, string] });
const MIB = 1_048_576;

const SECRET = 'rtsp://must-not-leak.invalid/stream';
const camera = (over: Record<string, unknown> = {}) => ({
  enabled: true,
  ffmpeg: { inputs: [{ path: SECRET }] },
  detect: { enabled: true },
  record: {
    enabled: true,
    continuous: { days: 1 },
    motion: { days: 5 },
    alerts: { retain: { days: 10 } },
    detections: { retain: { days: 7 } },
  },
  snapshots: { enabled: true, retain: { default: 60, objects: { person: 180 } } },
  ...over,
});

describe('toPolicy', () => {
  it('reads retention and nothing else', () => {
    expect(toPolicy(camera())).toEqual({
      recording: true,
      detecting: true,
      continuousDays: 1,
      motionDays: 5,
      alertDays: 10,
      detectionDays: 7,
      snapshots: { defaultDays: 60, byObject: { person: 180 } },
    });
  });

  it('reports missing sections as unknown rather than zero', () => {
    expect(toPolicy({ record: { enabled: true } })).toMatchObject({
      continuousDays: null,
      alertDays: null,
      snapshots: null,
    });
  });

  it('treats a camera switched off in Frigate as not recording', () => {
    expect(toPolicy(camera({ enabled: false })).recording).toBe(false);
  });
});

describe('cameraRows', () => {
  it('joins usage, policy and tiers, biggest first', () => {
    const rows = cameraRows(
      { cameras: { backyard: camera(), driveway: camera() } },
      { backyard: { usage: 10, bandwidth: 1 }, driveway: { usage: 20, bandwidth: 2 } },
      tiersByCamera([
        v({ camera: 'driveway', tier: 'full' }, '5'),
        v({ camera: 'driveway', tier: 'motion' }, '15'),
        v({ camera: 'driveway', tier: 'mystery' }, '99'),
      ]),
    );
    expect(rows.map((row) => [row.name, row.usageBytes, row.bytesPerHour])).toEqual([
      ['driveway', 20 * MIB, 2 * MIB],
      ['backyard', 10 * MIB, MIB],
    ]);
    expect(rows[0]?.tiers).toEqual({ full: 5, motion: 15, event: 0 });
    expect(rows[1]?.tiers).toBeNull();
  });

  it('keeps footage of a camera the config no longer has, and works with either half missing', () => {
    expect(cameraRows({ cameras: {} }, { old: { usage: 1 } }, new Map())[0]).toMatchObject({ name: 'old', policy: null });
    expect(cameraRows(null, null, new Map())).toEqual([]);
    expect(cameraRows({ cameras: { a: camera() } }, null, new Map())[0]).toMatchObject({ name: 'a', usageBytes: null });
  });
});

describe('hostDisks', () => {
  const size = [v({ host: 'snibbly' }, '100'), v({ host: 'ladybird' }, '50')];
  const free = [v({ host: 'snibbly' }, '40'), v({ host: 'ladybird' }, '20')];
  const avail = [v({ host: 'snibbly' }, '35'), v({ host: 'ladybird' }, '18')];

  it('marks a host with only last-known figures as stale, and takes any dataset label', () => {
    const disks = hostDisks({
      live: [v({ host: 'ladybird' }, '50')],
      size,
      free,
      avail,
      seenAt: [v({ host: 'snibbly' }, '1234')],
      datasets: [v({ host: 'snibbly', dataset: 'brand_new' }, '1'), v({ host: 'snibbly', dataset: 'models' }, '9')],
    });
    expect(disks).toEqual([
      { host: 'ladybird', sizeBytes: 50, freeBytes: 20, availBytes: 18, stale: false, seenAt: null, datasets: [] },
      {
        host: 'snibbly',
        sizeBytes: 100,
        freeBytes: 40,
        availBytes: 35,
        stale: true,
        seenAt: 1234,
        datasets: [
          { name: 'models', bytes: 9 },
          { name: 'brand_new', bytes: 1 },
        ],
      },
    ]);
  });

  it('drops a host whose free space is unknown instead of drawing it full', () => {
    expect(hostDisks({ live: size, size, free: [], avail: [], seenAt: [], datasets: [] })).toEqual([]);
  });
});

describe('createStorageSource', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200 });

  it('never lets anything else from the raw Frigate config through', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) =>
      String(input).endsWith('/api/config') ? json({ cameras: { driveway: camera() } }) : json({ driveway: { usage: 1 } }),
    );
    const data = await createStorageSource('http://frigate.invalid', null)();
    expect(data.cameras).toHaveLength(1);
    expect(JSON.stringify(data)).not.toContain('rtsp');
  });

  it('does not quote a config body that fails to parse', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) =>
      String(input).endsWith('/api/config') ? new Response(SECRET, { status: 200 }) : json({ driveway: { usage: 1 } }),
    );
    const data = await createStorageSource('http://frigate.invalid', null)();
    expect(data.cameras[0]).toMatchObject({ name: 'driveway', policy: null });
    expect(data.problems).toEqual(["Frigate's retention settings could not be read."]);
  });

  it('keeps the camera half when Prometheus is down', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = String(input);
      if (url.startsWith('http://prom.invalid')) throw new TypeError('fetch failed');
      return url.endsWith('/api/config') ? json({ cameras: { driveway: camera() } }) : json({ driveway: { usage: 1 } });
    });
    const data = await createStorageSource('http://frigate.invalid', 'http://prom.invalid')();
    expect(data.cameras[0]).toMatchObject({ name: 'driveway', usageBytes: MIB, tiers: null });
    expect(data.hosts).toEqual([]);
    expect(data.problems).toHaveLength(1);
  });
});
