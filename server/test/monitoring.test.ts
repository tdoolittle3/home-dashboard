import { describe, expect, it } from 'vitest';
import { QUERIES, coverageRows, hostRows, problemRows } from '../src/sources/monitoring.js';

const v = (metric: Record<string, string>, value: string) => ({ metric, value: [0, value] as [number, string] });

describe('coverageRows', () => {
  it('lays hourly points onto a fixed grid and leaves missing hours null', () => {
    const start = 1_000_000;
    const rows = coverageRows(
      [
        {
          metric: { camera: 'simplicam' },
          values: [
            [start, '0.3'],
            [start + 7200, '0.5'],
          ],
        },
        { metric: { camera: 'driveway' }, values: [[start + 3600, '1.2']] },
      ],
      start,
      3,
    );
    expect(rows.map((row) => row.camera)).toEqual(['driveway', 'simplicam']);
    expect(rows[1]).toEqual({ camera: 'simplicam', hours: [0.3, null, 0.5], average: 0.4 });
    // clamped to 1
    expect(rows[0]?.hours).toEqual([null, 1, null]);
  });

  it('gives a null average when the camera has no data at all', () => {
    expect(coverageRows([{ metric: { camera: 'x' }, values: [] }], 0, 2)[0]?.average).toBeNull();
  });
});

describe('hostRows', () => {
  it('joins per-host readings and names GPUs by index and card', () => {
    const hosts = hostRows({
      up: [v({ host: 'snibbly' }, '1'), v({ host: 'ladybird' }, '0')],
      uptime: [v({ host: 'snibbly' }, '3600')],
      cpu: [v({ host: 'snibbly' }, '0.25')],
      memory: [],
      temp: [v({ host: 'ladybird' }, '55')],
      gpuTemp: [
        v({ host: 'snibbly', uuid: 'b', index: '1', name: 'NVIDIA GeForce GTX 1050 Ti' }, '33'),
        v({ host: 'snibbly', uuid: 'a', index: '0', name: 'NVIDIA GeForce RTX 2070 SUPER' }, '30'),
      ],
      gpuPower: [v({ host: 'snibbly', uuid: 'a', index: '0', name: 'NVIDIA GeForce RTX 2070 SUPER' }, '12.5')],
    });
    expect(hosts.map((host) => [host.host, host.up])).toEqual([
      ['ladybird', false],
      ['snibbly', true],
    ]);
    expect(hosts[0]).toMatchObject({ maxTempC: 55, uptimeSeconds: null, gpus: [] });
    expect(hosts[1]?.gpus).toEqual([
      { name: 'GPU0 RTX 2070 SUPER', tempC: 30, powerW: 12.5 },
      { name: 'GPU1 GTX 1050 Ti', tempC: 33, powerW: null },
    ]);
  });
});

describe('problemRows', () => {
  it('puts camera trouble first, then error logs, then restart loops, and drops single restarts', () => {
    const rows = problemRows({
      restarts: [v({ host: 'ladybird', name: 'frigate' }, '2'), v({ host: 'ladybird', name: 'deployed' }, '1')],
      logErrors: [v({ host: 'snibbly', container: 'langfuse-web' }, '40')],
      cameraErrors: [v({ camera: 'simplicam' }, '689')],
    });
    expect(rows).toEqual([
      { kind: 'camera', host: null, name: 'simplicam', count: 689 },
      { kind: 'errors', host: 'snibbly', name: 'langfuse-web', count: 40 },
      { kind: 'restarts', host: 'ladybird', name: 'frigate', count: 2 },
    ]);
  });
});

describe('QUERIES', () => {
  it('escapes the log error filter so Loki sees a \\b word boundary', () => {
    expect(QUERIES.logErrors).toContain(String.raw`"(?i)\\b(error|fatal|panic|exception|traceback)\\b"`);
  });
});
