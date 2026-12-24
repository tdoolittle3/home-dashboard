import { getJson } from './http.js';

/**
 * What is on the disks, and why. Two halves that fail independently:
 *
 * - Frigate says how much each camera's recordings take and how long its config
 *   keeps them. The policy is read live, never copied into this repo, so a
 *   retention change shows up here without a deploy.
 * - Prometheus says how full each host's root disk is, and - once the
 *   home-automation exporters are in place - what is on it
 *   (`homelab_storage_bytes`) and which retention rule is still holding each
 *   camera's footage (`frigate_recordings_bytes`). Both are optional: without
 *   them the panel draws plain used/free pies and undivided camera bars.
 */

const MIB = 1_048_576;

/** Why footage is still on disk: inside the keep-everything window, kept for motion, or kept for an event. */
export interface RecordingTiers {
  full: number;
  motion: number;
  event: number;
}

/** Days, straight from Frigate's config. Null = the config did not say (an older schema, usually). */
export interface CameraPolicy {
  recording: boolean;
  detecting: boolean;
  /** Everything is kept until this age. */
  continuousDays: number | null;
  /** Segments with any motion are kept until this age. */
  motionDays: number | null;
  /** Footage around alerts / detections is kept until these ages. */
  alertDays: number | null;
  detectionDays: number | null;
  /** Null when the camera takes no snapshots. */
  snapshots: { defaultDays: number | null; byObject: Record<string, number> } | null;
}

export interface CameraStorage {
  name: string;
  usageBytes: number | null;
  bytesPerHour: number | null;
  policy: CameraPolicy | null;
  /** Null until frigate_recordings_bytes exists for this camera. */
  tiers: RecordingTiers | null;
}

export interface HostDisk {
  host: string;
  sizeBytes: number;
  /** Free including the filesystem's root-only reserve. */
  freeBytes: number;
  /** Free to ordinary users. */
  availBytes: number;
  /** The host is not answering now; these are its last known figures, taken at `seenAt`. */
  stale: boolean;
  /** Epoch seconds. */
  seenAt: number | null;
  /** Biggest first; whatever labels Prometheus has. Empty until homelab_storage_bytes exists. */
  datasets: { name: string; bytes: number }[];
}

export interface StorageSummary {
  cameras: CameraStorage[];
  hosts: HostDisk[];
  /** One line per half that could not be read, safe to show. */
  problems: string[];
}

export interface PromSample {
  metric: Record<string, string>;
  value: [number, string];
}

const ROOT = '{mountpoint="/"}';

/**
 * The live value, or for a host that has stopped reporting, its last one from
 * the past week. A disk's contents do not change while the box is off, so an
 * old figure marked as old beats an empty pie.
 */
function orLastKnown(series: string): string {
  return `${series} or (last_over_time(${series}[7d]) unless on (host) ${series})`;
}

export const STORAGE_QUERIES = {
  live: `node_filesystem_size_bytes${ROOT}`,
  size: orLastKnown(`node_filesystem_size_bytes${ROOT}`),
  free: orLastKnown(`node_filesystem_free_bytes${ROOT}`),
  avail: orLastKnown(`node_filesystem_avail_bytes${ROOT}`),
  seenAt: `max by (host) (max_over_time(timestamp(node_filesystem_size_bytes${ROOT})[7d:5m]))`,
  datasets: orLastKnown('homelab_storage_bytes'),
  tiers: 'frigate_recordings_bytes',
} as const;

function record(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

function toNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function sampleValue(sample: PromSample): number | null {
  const value = Number(sample.value[1]);
  return Number.isFinite(value) && value >= 0 ? value : null;
}

/**
 * Copies the retention fields out of one camera's config. That config also
 * holds stream URLs with credentials, so this builds a new object from named
 * fields and must never spread or return any part of its input.
 */
export function toPolicy(raw: unknown): CameraPolicy {
  const camera = record(raw);
  const rec = record(camera['record']);
  const snapshots = record(camera['snapshots']);
  const retain = record(snapshots['retain']);
  const days = (section: unknown) => toNumber(record(section)['days']);

  const byObject: Record<string, number> = {};
  for (const [label, value] of Object.entries(record(retain['objects']))) {
    const parsed = toNumber(value);
    if (parsed !== null) byObject[label] = parsed;
  }

  return {
    recording: camera['enabled'] !== false && rec['enabled'] === true,
    detecting: record(camera['detect'])['enabled'] === true,
    continuousDays: days(rec['continuous']),
    motionDays: days(rec['motion']),
    alertDays: days(record(rec['alerts'])['retain']),
    detectionDays: days(record(rec['detections'])['retain']),
    snapshots: snapshots['enabled'] === true ? { defaultDays: toNumber(retain['default']), byObject } : null,
  };
}

/** camera -> tier bytes. Tiers outside the contract are ignored rather than guessed at. */
export function tiersByCamera(samples: PromSample[]): Map<string, RecordingTiers> {
  const out = new Map<string, RecordingTiers>();
  for (const sample of samples) {
    const camera = sample.metric['camera'];
    const tier = sample.metric['tier'];
    const bytes = sampleValue(sample);
    if (!camera || bytes === null || (tier !== 'full' && tier !== 'motion' && tier !== 'event')) continue;
    const entry = out.get(camera) ?? { full: 0, motion: 0, event: 0 };
    entry[tier] += bytes;
    out.set(camera, entry);
  }
  return out;
}

/** Joins usage, policy and tiers by camera, biggest user of disk first. A half that failed arrives as null. */
export function cameraRows(config: unknown, usage: unknown, tiers: Map<string, RecordingTiers>): CameraStorage[] {
  const configured = record(record(config)['cameras']);
  const used = record(usage);
  return [...new Set([...Object.keys(configured), ...Object.keys(used)])]
    .map((name) => {
      const row = record(used[name]);
      const usageMib = toNumber(row['usage']);
      const mibPerHour = toNumber(row['bandwidth']);
      return {
        name,
        usageBytes: usageMib === null ? null : usageMib * MIB,
        bytesPerHour: mibPerHour === null ? null : mibPerHour * MIB,
        policy: name in configured ? toPolicy(configured[name]) : null,
        tiers: tiers.get(name) ?? null,
      };
    })
    .sort((a, b) => (b.usageBytes ?? -1) - (a.usageBytes ?? -1) || a.name.localeCompare(b.name));
}

export function hostDisks(input: {
  live: PromSample[];
  size: PromSample[];
  free: PromSample[];
  avail: PromSample[];
  seenAt: PromSample[];
  datasets: PromSample[];
}): HostDisk[] {
  const byHost = (samples: PromSample[]) => {
    const out = new Map<string, number>();
    for (const sample of samples) {
      const host = sample.metric['host'];
      const value = sampleValue(sample);
      if (host && value !== null) out.set(host, value);
    }
    return out;
  };
  const live = byHost(input.live);
  const free = byHost(input.free);
  const avail = byHost(input.avail);
  const seenAt = byHost(input.seenAt);

  const datasets = new Map<string, { name: string; bytes: number }[]>();
  for (const sample of input.datasets) {
    const host = sample.metric['host'];
    const name = sample.metric['dataset'];
    const bytes = sampleValue(sample);
    if (!host || !name || bytes === null) continue;
    datasets.set(host, [...(datasets.get(host) ?? []), { name, bytes }]);
  }

  const rows: HostDisk[] = [];
  for (const [host, sizeBytes] of byHost(input.size)) {
    const availBytes = avail.get(host) ?? free.get(host);
    if (sizeBytes <= 0 || availBytes === undefined) continue;
    rows.push({
      host,
      sizeBytes,
      freeBytes: free.get(host) ?? availBytes,
      availBytes,
      stale: !live.has(host),
      seenAt: seenAt.get(host) ?? null,
      datasets: (datasets.get(host) ?? []).sort((a, b) => b.bytes - a.bytes),
    });
  }
  return rows.sort((a, b) => a.host.localeCompare(b.host));
}

export function createStorageSource(frigateUrl: string | null, prometheusUrl: string | null) {
  const prom = async (query: string): Promise<PromSample[]> => {
    const body = await getJson<{ status: string; data?: { result: PromSample[] } }>(
      `${prometheusUrl}/api/v1/query?query=${encodeURIComponent(query)}`,
      { timeoutMs: 15_000 },
    );
    if (body.status !== 'success' || !body.data) throw new Error('query failed');
    return body.data.result;
  };

  return async function fetchStorage(): Promise<StorageSummary> {
    const problems: string[] = [];
    // The caught error is dropped on purpose: a JSON parse error quotes the
    // body it choked on, and Frigate's config body has camera credentials in it.
    const soft = async <T>(load: Promise<T>, fallback: T, problem?: string): Promise<T> => {
      try {
        return await load;
      } catch {
        if (problem) problems.push(problem);
        return fallback;
      }
    };

    const loadCameras = async (): Promise<CameraStorage[]> => {
      if (!frigateUrl) return [];
      const [config, usage, tiers] = await Promise.all([
        soft<unknown>(getJson(`${frigateUrl}/api/config`), null, "Frigate's retention settings could not be read."),
        soft<unknown>(getJson(`${frigateUrl}/api/recordings/storage`), null, "Frigate's per-camera usage could not be read."),
        prometheusUrl ? soft(prom(STORAGE_QUERIES.tiers), []) : [],
      ]);
      return cameraRows(config, usage, tiersByCamera(tiers));
    };

    const loadHosts = async (): Promise<HostDisk[]> => {
      if (!prometheusUrl) return [];
      const load = async () => {
        const [live, size, free, avail, seenAt, datasets] = await Promise.all([
          prom(STORAGE_QUERIES.live),
          prom(STORAGE_QUERIES.size),
          prom(STORAGE_QUERIES.free),
          prom(STORAGE_QUERIES.avail),
          soft(prom(STORAGE_QUERIES.seenAt), []),
          soft(prom(STORAGE_QUERIES.datasets), []),
        ]);
        return hostDisks({ live, size, free, avail, seenAt, datasets });
      };
      return soft(load(), [], 'Prometheus could not be reached, so its disk figures are missing.');
    };

    const [cameras, hosts] = await Promise.all([loadCameras(), loadHosts()]);
    return { cameras, hosts, problems };
  };
}
