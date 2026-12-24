import { getJson } from './http.js';

/**
 * The monitoring panel's data: a digest of the Prometheus + Loki stack on
 * ladybird (home-automation docs/monitoring.md). The full views live in
 * Grafana; this pulls only the handful of numbers worth a glance from across
 * the room - recording coverage per camera, host health, and what broke in
 * the last day.
 *
 * Prometheus is required (it is the source). Loki is optional: without it, or
 * when a log query fails, the panel still renders and just omits error counts.
 */

export const WINDOW_HOURS = 24;

export interface CoverageRow {
  camera: string;
  /** One cell per hour, oldest first; the share of that hour with recording segments, 0..1. Null = no data. */
  hours: (number | null)[];
  /** Mean of the non-null hours, 0..1. */
  average: number | null;
}

export interface GpuHealth {
  name: string;
  tempC: number | null;
  powerW: number | null;
}

export interface HostHealth {
  host: string;
  /** Prometheus could reach the host's node-exporter on its last scrape. */
  up: boolean;
  uptimeSeconds: number | null;
  /** 0..1 */
  cpu: number | null;
  /** 0..1 */
  memory: number | null;
  /** Hottest hwmon sensor on the board. */
  maxTempC: number | null;
  gpus: GpuHealth[];
}

export interface Problem {
  /** restarts = container (re)starts incl. deploy recreates; errors = error-looking log lines; camera = Frigate errors */
  kind: 'restarts' | 'errors' | 'camera';
  host: string | null;
  name: string;
  count: number;
}

export interface MonitoringSummary {
  windowHours: number;
  coverage: CoverageRow[];
  hosts: HostHealth[];
  /** Biggest first, capped. */
  problems: Problem[];
  /** False when Loki is unset or its queries failed - error counts are then missing, not zero. */
  logsAvailable: boolean;
}

interface PromVectorSample {
  metric: Record<string, string>;
  value: [number, string];
}
interface PromMatrixSample {
  metric: Record<string, string>;
  values: [number, string][];
}
interface PromResponse<T> {
  status: string;
  data?: { resultType: string; result: T[] };
  error?: string;
}

const HOUR = 3600;
const MAX_PROBLEMS = 8;
/**
 * A single (re)start in a day is almost always a deploy recreating the
 * container; two or more is a pattern worth a line.
 */
export const MIN_RESTARTS = 2;
// LogQL string literal: "\\b" reaches the regex engine as \b (word boundary).
const ERROR_FILTER = '|~ "(?i)\\\\b(error|fatal|panic|exception|traceback)\\\\b"';

export const QUERIES = {
  coverage: 'avg_over_time(frigate_recording_coverage_ratio[1h])',
  up: 'up{job="node"}',
  uptime: 'node_time_seconds - node_boot_time_seconds',
  cpu: '1 - avg by (host) (rate(node_cpu_seconds_total{mode="idle"}[5m]))',
  memory: '1 - node_memory_MemAvailable_bytes / node_memory_MemTotal_bytes',
  // Board Super I/O chips (nct67xx) report unconnected inputs as junk - snibbly's
  // nct6791 temp4 sits at 90-106 °C at idle. coretemp/nvme/thermal zones are real.
  temp: 'max by (host) (node_hwmon_temp_celsius{chip!~"platform_nct67.*"})',
  gpuTemp: 'nvidia_smi_temperature_gpu * on(uuid) group_left(index, name) nvidia_smi_gpu_info',
  gpuPower: 'nvidia_smi_power_draw_watts * on(uuid) group_left(index, name) nvidia_smi_gpu_info',
  // changes() counts restarts of the same container; a recreate (deploy,
  // compose up) is a new cAdvisor series, so distinct series minus one counts those.
  restarts:
    `(sum by (host, name) (changes(container_start_time_seconds{name!=""}[${WINDOW_HOURS}h]))` +
    ` + (count by (host, name) (count_over_time(container_start_time_seconds{name!=""}[${WINDOW_HOURS}h])) - 1)) > 0`,
  logErrors: `topk(${MAX_PROBLEMS}, sum by (host, container) (count_over_time({source="docker"} ${ERROR_FILTER} [${WINDOW_HOURS}h])))`,
  cameraErrors: `sum by (camera) (count_over_time({source="frigate", level=~"ERROR|CRITICAL"} [${WINDOW_HOURS}h]))`,
} as const;

function num(raw: string | undefined): number | null {
  if (raw === undefined) return null;
  const value = Number(raw);
  return Number.isFinite(value) ? value : null;
}

/** host label -> value, for per-host instant queries. */
export function byHost(samples: PromVectorSample[]): Map<string, number> {
  const out = new Map<string, number>();
  for (const sample of samples) {
    const host = sample.metric['host'];
    const value = num(sample.value[1]);
    if (host && value !== null) out.set(host, value);
  }
  return out;
}

/**
 * Lays each camera's hourly points onto a fixed grid of `hours` cells ending at
 * `end`. Points Prometheus could not compute (no samples that hour) stay null,
 * which the panel draws as "no data" rather than "nothing recorded".
 */
export function coverageRows(samples: PromMatrixSample[], start: number, hours: number): CoverageRow[] {
  const rows: CoverageRow[] = [];
  for (const sample of samples) {
    const camera = sample.metric['camera'];
    if (!camera) continue;
    const cells: (number | null)[] = Array.from({ length: hours }, () => null);
    for (const [ts, raw] of sample.values) {
      const index = Math.round((ts - start) / HOUR);
      const value = num(raw);
      if (index >= 0 && index < hours && value !== null) cells[index] = Math.min(1, Math.max(0, value));
    }
    const known = cells.filter((cell): cell is number => cell !== null);
    rows.push({
      camera,
      hours: cells,
      average: known.length > 0 ? known.reduce((sum, cell) => sum + cell, 0) / known.length : null,
    });
  }
  return rows.sort((a, b) => a.camera.localeCompare(b.camera));
}

export function hostRows(input: {
  up: PromVectorSample[];
  uptime: PromVectorSample[];
  cpu: PromVectorSample[];
  memory: PromVectorSample[];
  temp: PromVectorSample[];
  gpuTemp: PromVectorSample[];
  gpuPower: PromVectorSample[];
}): HostHealth[] {
  const up = byHost(input.up);
  const uptime = byHost(input.uptime);
  const cpu = byHost(input.cpu);
  const memory = byHost(input.memory);
  const temp = byHost(input.temp);

  const gpus = new Map<string, Map<string, GpuHealth & { index: number }>>();
  const gpuEntry = (sample: PromVectorSample) => {
    const host = sample.metric['host'] ?? 'unknown';
    const key = sample.metric['uuid'] ?? sample.metric['index'] ?? '?';
    const perHost = gpus.get(host) ?? new Map<string, GpuHealth & { index: number }>();
    gpus.set(host, perHost);
    const name = (sample.metric['name'] ?? 'GPU').replace(/^NVIDIA (GeForce )?/, '');
    const index = num(sample.metric['index']) ?? perHost.size;
    const entry = perHost.get(key) ?? { name: `GPU${index} ${name}`, index, tempC: null, powerW: null };
    perHost.set(key, entry);
    return entry;
  };
  for (const sample of input.gpuTemp) gpuEntry(sample).tempC = num(sample.value[1]);
  for (const sample of input.gpuPower) gpuEntry(sample).powerW = num(sample.value[1]);

  return [...up.keys()].sort().map((host) => ({
    host,
    up: up.get(host) === 1,
    uptimeSeconds: uptime.get(host) ?? null,
    cpu: cpu.get(host) ?? null,
    memory: memory.get(host) ?? null,
    maxTempC: temp.get(host) ?? null,
    gpus: [...(gpus.get(host)?.values() ?? [])]
      .sort((a, b) => a.index - b.index)
      .map(({ name, tempC, powerW }) => ({ name, tempC, powerW })),
  }));
}

export function problemRows(input: {
  restarts: PromVectorSample[];
  logErrors: PromVectorSample[];
  cameraErrors: PromVectorSample[];
}): Problem[] {
  const rows: Problem[] = [];
  for (const sample of input.restarts) {
    const count = num(sample.value[1]);
    if (count && count >= MIN_RESTARTS) {
      rows.push({ kind: 'restarts', host: sample.metric['host'] ?? null, name: sample.metric['name'] ?? '?', count: Math.round(count) });
    }
  }
  for (const sample of input.logErrors) {
    const count = num(sample.value[1]);
    if (count && count > 0) {
      rows.push({ kind: 'errors', host: sample.metric['host'] ?? null, name: sample.metric['container'] ?? '?', count: Math.round(count) });
    }
  }
  for (const sample of input.cameraErrors) {
    const count = num(sample.value[1]);
    if (count && count > 0 && sample.metric['camera']) {
      rows.push({ kind: 'camera', host: null, name: sample.metric['camera'], count: Math.round(count) });
    }
  }
  // Camera trouble first (it is what the panel exists for), then error logs,
  // then restart loops; biggest first within each.
  const rank = { camera: 0, errors: 1, restarts: 2 } as const;
  return rows.sort((a, b) => rank[a.kind] - rank[b.kind] || b.count - a.count).slice(0, MAX_PROBLEMS);
}

export function createMonitoringSource(prometheusUrl: string, lokiUrl: string | null) {
  const instant = async (url: string, query: string): Promise<PromVectorSample[]> => {
    const body = await getJson<PromResponse<PromVectorSample>>(`${url}?query=${encodeURIComponent(query)}`, {
      timeoutMs: 15_000,
    });
    if (body.status !== 'success' || !body.data) throw new Error(body.error ?? `query failed: ${query}`);
    return body.data.result;
  };
  const prom = (query: string) => instant(`${prometheusUrl}/api/v1/query`, query);
  const loki = (query: string) => instant(`${lokiUrl}/loki/api/v1/query`, query);

  return async function fetchMonitoring(): Promise<MonitoringSummary> {
    const end = Math.floor(Date.now() / 1000);
    const start = end - (WINDOW_HOURS - 1) * HOUR;
    const rangeUrl =
      `${prometheusUrl}/api/v1/query_range?query=${encodeURIComponent(QUERIES.coverage)}` +
      `&start=${start}&end=${end}&step=${HOUR}`;

    const [coverage, up, uptime, cpu, memory, temp, gpuTemp, gpuPower, restarts] = await Promise.all([
      getJson<PromResponse<PromMatrixSample>>(rangeUrl, { timeoutMs: 15_000 }).then((body) => {
        if (body.status !== 'success' || !body.data) throw new Error(body.error ?? 'coverage query failed');
        return body.data.result;
      }),
      prom(QUERIES.up),
      prom(QUERIES.uptime),
      prom(QUERIES.cpu),
      prom(QUERIES.memory),
      prom(QUERIES.temp),
      prom(QUERIES.gpuTemp),
      prom(QUERIES.gpuPower),
      prom(QUERIES.restarts),
    ]);

    let logErrors: PromVectorSample[] = [];
    let cameraErrors: PromVectorSample[] = [];
    let logsAvailable = false;
    if (lokiUrl) {
      const [logs, cams] = await Promise.allSettled([loki(QUERIES.logErrors), loki(QUERIES.cameraErrors)]);
      if (logs.status === 'fulfilled' && cams.status === 'fulfilled') {
        logErrors = logs.value;
        cameraErrors = cams.value;
        logsAvailable = true;
      }
    }

    return {
      windowHours: WINDOW_HOURS,
      coverage: coverageRows(coverage, start, WINDOW_HOURS),
      hosts: hostRows({ up, uptime, cpu, memory, temp, gpuTemp, gpuPower }),
      problems: problemRows({ restarts, logErrors, cameraErrors }),
      logsAvailable,
    };
  };
}
