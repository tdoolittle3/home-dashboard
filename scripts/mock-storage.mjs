// A stand-in for the two services behind the Storage panel: Frigate (stats,
// config, per-camera usage) and Prometheus (host disks and the storage
// metrics). Pair it with mock-ha.mjs to preview the panel.
//
//   node scripts/mock-storage.mjs [full|plain|down] [port]
//   FRIGATE_BASE_URL=http://127.0.0.1:18124 PROMETHEUS_BASE_URL=http://127.0.0.1:18124 npm start
//
// `full` has homelab_storage_bytes and frigate_recordings_bytes; `plain` is
// Prometheus without them; `down` is plain with snibbly offline, so only its
// last known figures exist. Figures are close to those measured in December 2026.
import { createServer } from 'node:http';

const scenario = process.argv[2] ?? 'full';
const port = Number(process.argv[3] ?? 18124);
if (!['full', 'plain', 'down'].includes(scenario)) {
  console.error(`unknown scenario "${scenario}" - use full|plain|down`);
  process.exit(1);
}

const GIB = 1024 ** 3;
const GB = 1e9;

const camera = (motionDays, detecting) => ({
  enabled: true,
  // The real response carries stream URLs; this stands in for them so a leak
  // into /api/dashboard is easy to grep for.
  ffmpeg: { inputs: [{ path: 'rtsp://must-not-leak.invalid/stream' }] },
  detect: { enabled: detecting },
  record: {
    enabled: true,
    continuous: { days: 1 },
    motion: { days: motionDays },
    alerts: { retain: { days: 10, mode: 'motion' } },
    detections: { retain: { days: 7, mode: 'motion' } },
  },
  snapshots: { enabled: true, retain: { default: 60, objects: { person: 180, car: 90 } } },
});

const mount = (total, used, free) => ({ total, used, free, mount_type: 'ext4' });
const frigate = {
  '/api/stats': {
    cameras: Object.fromEntries(['driveway', 'backyard', 'simplicam'].map((name) => [name, { camera_fps: 5 }])),
    detectors: { ov: { inference_speed: 10 } },
    service: {
      version: '0.17.2',
      uptime: 86_400,
      storage: {
        '/media/frigate/recordings': mount(462_795, 277_677, 161_538),
        '/media/frigate/clips': mount(462_795, 277_677, 161_538),
        '/tmp/cache': mount(1024, 31, 993),
        '/dev/shm': mount(256, 111, 145),
      },
    },
  },
  '/api/config': { cameras: { driveway: camera(2, true), backyard: camera(2, true), simplicam: camera(0, false) } },
  '/api/recordings/storage': {
    driveway: { usage: 92_220, bandwidth: 2263, usage_percent: 19.9 },
    backyard: { usage: 41_580, bandwidth: 507, usage_percent: 9.0 },
    simplicam: { usage: 9_630, bandwidth: 446, usage_percent: 2.1 },
  },
  '/api/events': [],
};

const now = Date.now() / 1000;
const vector = (rows) => rows.map(([metric, value]) => ({ metric, value: [now, String(value)] }));
const disks = (ladybird, snibbly) =>
  vector([
    [{ host: 'ladybird', mountpoint: '/' }, ladybird * GIB],
    [{ host: 'snibbly', mountpoint: '/' }, snibbly * GIB],
  ]);

// Decimal GB, as the exporter's `du` reports them.
const DATASETS = {
  ladybird: { frigate_recordings: 150.5, frigate_clips: 9.7, photos: 38.1, media: 1.5, stacks: 3.8 },
  snibbly: {
    models: 295.6,
    vision_frames: 94.4,
    vision_crops: 28.3,
    vision_db: 2.3,
    llm_builds: 45.3,
    docker: 82,
    backups: 26,
    caches: 12.1,
  },
};
const TIERS = {
  driveway: { full: 60.9, motion: 20.3, event: 15.5 },
  backyard: { full: 38.4, motion: 1.6, event: 3.6 },
  simplicam: { full: 7.7, motion: 0, event: 2.4 },
};

/** Matches on the metric a query mentions, not on PromQL. */
function prometheus(query) {
  if (query.includes('homelab_storage_bytes')) {
    if (scenario !== 'full') return [];
    return vector(
      Object.entries(DATASETS).flatMap(([host, sizes]) =>
        Object.entries(sizes).map(([dataset, gb]) => [{ host, dataset }, gb * GB]),
      ),
    );
  }
  if (query.includes('frigate_recordings_bytes')) {
    if (scenario !== 'full') return [];
    return vector(
      Object.entries(TIERS).flatMap(([name, tiers]) =>
        Object.entries(tiers).map(([tier, gb]) => [{ host: 'ladybird', camera: name, tier }, gb * GB]),
      ),
    );
  }
  if (query.includes('timestamp(')) return vector([[{ host: 'ladybird' }, now], [{ host: 'snibbly' }, now - 5 * 3600]]);
  if (query.includes('node_filesystem_size_bytes')) {
    const rows = disks(452, 886);
    // The bare query is "who is answering now"; the last-known one has everybody.
    return scenario === 'down' && !query.includes('last_over_time') ? rows.slice(0, 1) : rows;
  }
  if (query.includes('node_filesystem_free_bytes')) return disks(181, 280);
  if (query.includes('node_filesystem_avail_bytes')) return disks(158, 235);
  return [];
}

createServer((request, response) => {
  const url = new URL(request.url, `http://127.0.0.1:${port}`);
  const body = url.pathname.startsWith('/api/v1/')
    ? { status: 'success', data: { result: prometheus(url.searchParams.get('query') ?? '') } }
    : frigate[url.pathname];
  response.writeHead(body ? 200 : 404, { 'Content-Type': 'application/json' });
  response.end(JSON.stringify(body ?? { error: 'not mocked' }));
}).listen(port, '127.0.0.1', () => {
  console.log(`mock-storage [${scenario}] listening on http://127.0.0.1:${port}`);
});
