// Mirrors the payload built in server/src/snapshot.ts. Kept as a hand-written
// copy rather than a shared workspace so the frontend needs no build ordering;
// if you change the server payload, change this too.

export interface EntitySnapshot {
  entity_id: string;
  state: string;
  friendlyName: string | null;
  unit: string | null;
  deviceClass: string | null;
  icon: string | null;
  lastChanged: string | null;
  /** Raw HA attributes; the UPS problem sensor carries status/reason/ups_status here. */
  attributes: Record<string, unknown>;
  missing: boolean;
}

export interface HaStatus {
  connected: boolean;
  version: string | null;
  lastError: string | null;
  authFailed: boolean;
}

export interface EntityRef {
  entity_id: string;
  name?: string;
  /** Disk-chart panel only: draw this size sensor as a named wedge carved out of the used share instead of a text row. */
  slice?: boolean;
}

export interface CameraRef {
  name: string;
  label?: string;
}

/** Polled services that get a panel of their own. Mirrors SERVICE_NAMES in server/src/config.ts. */
export type ServiceName = 'uptimeKuma' | 'jellyfin' | 'immich' | 'adguard' | 'llamaSwap';

export type SystemMetricKind = 'uptime' | 'percent' | 'value';

export interface SystemMetricRef extends EntityRef {
  kind?: SystemMetricKind;
  warn?: number;
  crit?: number;
}

/** The rack UPS's five discovery entities, by role. Mirrors UpsEntityRefs in server/src/config.ts. */
export interface UpsEntityRefs {
  charge: string;
  runtime: string;
  load: string;
  voltage: string;
  problem: string;
}

export type Panel =
  | {
      id: string;
      title: string;
      type: 'entities';
      entities: EntityRef[];
      /** Draw the largest filesystem Frigate reports above the rows. */
      chart?: 'disk';
      /** Disk chart only: the host that disk is in, e.g. "ladybird". Titles the pie. */
      diskHost?: string;
      /** Disk chart only: more hosts to draw a root-disk pie for, by their Prometheus `host` label. */
      hosts?: string[];
    }
  | {
      id: string;
      title: string;
      type: 'controls';
      entities: EntityRef[];
      /** Lamp buttons drawn in this order, left to right, matching the room. Writable. */
      lights?: { name?: string; entities: EntityRef[] };
      /** Read-only status rows (doors, leak sensors). */
      sensors?: EntityRef[];
    }
  | { id: string; title: string; type: 'cameras'; cameras: CameraRef[]; refreshSeconds?: number }
  | {
      id: string;
      title: string;
      type: 'service';
      service: ServiceName;
      /** The panel's "Open chat" link (llama.cpp's chat UI) - a site-relative /snibbly proxy path. */
      chat?: string;
      /** llama-swap's own /ui/ dashboard, also a site-relative /snibbly proxy path. */
      dashboard?: string;
      /** Langfuse trace UI - an absolute link to snibbly's own tailnet name (own login, not a proxy path). */
      langfuse?: string;
    }
  | { id: string; title: string; type: 'system'; metrics: SystemMetricRef[] }
  | { id: string; title: string; type: 'ups'; entities: UpsEntityRefs }
  | {
      id: string;
      title: string;
      type: 'mesh';
      /** How many of the buffered messages the feed shows. Default 20, ceiling 50. */
      maxMessages?: number;
    }
  | {
      id: string;
      title: string;
      type: 'adsb';
      /** Host[:port] of tar1090; the server's /adsb/* relay dials it, the browser never does. */
      baseHost: string;
      refreshSeconds?: number;
    }
  | {
      id: string;
      title: string;
      type: 'monitoring';
      /** Browser-facing Grafana root; sections link to its dashboards. */
      grafanaUrl?: string;
    };

/** One point of recorded numeric history, from /api/history/:entityId. */
export interface HistoryPoint {
  /** Epoch milliseconds. */
  t: number;
  v: number;
}

/** The built-in Services tiles a link can attach its URL to. Mirrors TILE_SERVICES in server/src/config.ts. */
export type TileService = 'ha' | 'frigate' | 'jellyfin' | 'uptimeKuma' | 'immich';

/**
 * One entry of the Services panel. With `service` set, the URL lands on that
 * built-in tile; without it, the entry is a generic link tile, with an up/down
 * dot when the server pings its `health` url.
 */
export interface ServiceLink {
  label: string;
  url: string;
  service?: TileService;
  health?: string;
  /** Server-side only: IP the health ping dials in place of DNS (tailnet names don't resolve in the container). */
  resolve?: string;
  /** Services panel section this tile sits under; sections keep config order. Absent = the leading, unlabelled section. */
  group?: string;
  /** Tile glyph, one of TileIcon's names; unknown names fall back to the generic link glyph. */
  icon?: string;
}

/** The outdoor pair the topbar shows instead of the "updated ..." label. Mirrors OutdoorRefs in server/src/config.ts. */
export interface OutdoorRefs {
  temperature: string;
  humidity: string;
}

/** One server in the OS update banner. Mirrors OsUpdateRef in server/src/config.ts. */
export interface OsUpdateRef {
  /** State is the ISO instant the server's next patch window starts. */
  entity_id: string;
  name: string;
  affects: string;
}

/** The assistant button and chat overlay; `model` is the llama-swap model Quick mode talks to. */
export interface AssistantConfig {
  model: string;
}

/** One /tv?room= preset: camera names for the hero row, look-only panel ids for the rail. Mirrors TvRoom in server/src/config.ts. */
export interface TvRoom {
  cameras?: string[];
  panels?: string[];
}

/** The /tv view. Mirrors TvConfig in server/src/config.ts; no slideshow = the photo band stays off. */
export interface TvConfig {
  slideshow?: { album: string; seconds?: number };
  rooms?: Record<string, TvRoom>;
}

export interface DashboardConfig {
  title: string;
  panels: Panel[];
  links: ServiceLink[];
  outdoor?: OutdoorRefs;
  osUpdates?: OsUpdateRef[];
  assistant?: AssistantConfig;
  tv?: TvConfig;
}

export type SourceResult<T> = { ok: true; data: T } | { ok: false; error: string };

export interface FrigateSummary {
  version: string | null;
  uptimeSeconds: number | null;
  cameras: {
    name: string;
    cameraFps: number | null;
    detectionFps: number | null;
    processFps: number | null;
    skippedFps: number | null;
  }[];
  detectors: { name: string; inferenceSpeedMs: number | null }[];
  storage: { mount: string; totalMb: number | null; usedMb: number | null; freeMb: number | null }[];
  recentEvents: {
    id: string;
    camera: string;
    label: string;
    startTime: number | null;
    endTime: number | null;
    score: number | null;
    hasSnapshot: boolean;
    hasClip: boolean;
    zones: string[];
    /** Near-duplicate detections folded into this row; 1 when nothing was. */
    count: number;
  }[];
}

export interface JellyfinSession {
  user: string | null;
  client: string | null;
  device: string | null;
  nowPlaying: string | null;
  paused: boolean;
  progressPercent: number | null;
  lastActivity: string | null;
}

export interface JellyfinRecentItem {
  id: string;
  name: string;
  type: string | null;
  series: string | null;
  year: number | null;
  addedAt: string | null;
}

export interface JellyfinSummary {
  serverName: string | null;
  version: string | null;
  sessions: JellyfinSession[];
  playing: number;
  counts: Record<string, number> | null;
  recentlyAdded: JellyfinRecentItem[];
}

export type KumaStatus = 'up' | 'down' | 'pending' | 'maintenance' | 'unknown';

export interface KumaMonitor {
  name: string;
  type: string | null;
  target: string | null;
  status: KumaStatus;
  responseTimeMs: number | null;
  certDaysRemaining: number | null;
}

export interface KumaSummary {
  monitors: KumaMonitor[];
  up: number;
  down: number;
  pending: number;
  maintenance: number;
}

export interface ImmichUserUsage {
  name: string;
  photos: number;
  videos: number;
  usageBytes: number;
  quotaBytes: number | null;
}

export interface ImmichJobQueue {
  name: string;
  active: number;
  waiting: number;
  failed: number;
  paused: boolean;
}

export interface ImmichSummary {
  version: string | null;
  library: {
    photos: number;
    videos: number;
    usageBytes: number;
    users: ImmichUserUsage[];
  } | null;
  disk: {
    sizeBytes: number | null;
    usedBytes: number | null;
    availableBytes: number | null;
    usagePercent: number | null;
  } | null;
  jobs: {
    active: number;
    waiting: number;
    failed: number;
    queues: ImmichJobQueue[];
  } | null;
}

export interface AdguardTopEntry {
  name: string;
  count: number;
}

export interface AdguardQuery {
  domain: string;
  client: string | null;
  blocked: boolean;
  reason: string | null;
  time: string | null;
}

export interface AdguardSummary {
  running: boolean;
  protectionEnabled: boolean;
  version: string | null;
  /** Today's totals; zero before the router cutover, which is expected, not broken. */
  queries: number;
  blocked: number;
  /** null when there are no queries yet, so the UI never divides by zero. */
  blockedPercent: number | null;
  avgProcessingMs: number | null;
  topBlocked: AdguardTopEntry[];
  topClients: AdguardTopEntry[];
  recentQueries: AdguardQuery[];
  /** True when AdGuard stopped answering and this is its last good data. */
  stale: boolean;
  lastError: string | null;
}

// Mirrors server/src/sources/llamaswap.ts.

/** ready/starting/stopping are llama-swap's words; 'off' is a configured model with no process. */
export type LlamaSwapState = 'ready' | 'starting' | 'stopping' | 'off';

export interface LlamaSwapModel {
  id: string;
  name: string | null;
  description: string | null;
  state: LlamaSwapState;
}

export interface LlamaSwapSummary {
  /** Every configured model, loaded first, then starting/stopping, then off. */
  models: LlamaSwapModel[];
  loaded: number;
  /** Mid-swap (starting or stopping). */
  inFlight: number;
}

export interface LinkHealth {
  label: string;
  up: boolean;
  status: number | null;
  latencyMs: number | null;
  error: string | null;
}

/** Mirrors server/src/sources/monitoring.ts. */
export interface CoverageRow {
  camera: string;
  /** One cell per hour, oldest first, 0..1; null = no data that hour. */
  hours: (number | null)[];
  average: number | null;
}

export interface GpuHealth {
  name: string;
  tempC: number | null;
  powerW: number | null;
}

export interface HostHealth {
  host: string;
  up: boolean;
  uptimeSeconds: number | null;
  cpu: number | null;
  memory: number | null;
  maxTempC: number | null;
  gpus: GpuHealth[];
}

export interface Problem {
  kind: 'restarts' | 'errors' | 'camera';
  host: string | null;
  name: string;
  count: number;
}

export interface MonitoringSummary {
  windowHours: number;
  coverage: CoverageRow[];
  hosts: HostHealth[];
  problems: Problem[];
  logsAvailable: boolean;
}

/** Mirrors server/src/sources/storage.ts. */
export interface RecordingTiers {
  full: number;
  motion: number;
  event: number;
}

export interface CameraPolicy {
  recording: boolean;
  detecting: boolean;
  continuousDays: number | null;
  motionDays: number | null;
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
  /** Bytes by the rule still holding them; null until Prometheus has them. */
  tiers: RecordingTiers | null;
}

export interface HostDisk {
  host: string;
  sizeBytes: number;
  /** Free including the root-only reserve; availBytes is what is usable. */
  freeBytes: number;
  availBytes: number;
  /** The host is not answering; these are its last figures, from `seenAt` (epoch seconds). */
  stale: boolean;
  seenAt: number | null;
  datasets: { name: string; bytes: number }[];
}

export interface StorageSummary {
  cameras: CameraStorage[];
  hosts: HostDisk[];
  problems: string[];
}

export interface SourcesSnapshot {
  frigate: SourceResult<FrigateSummary> | null;
  jellyfin: SourceResult<JellyfinSummary> | null;
  uptimeKuma: SourceResult<KumaSummary> | null;
  immich: SourceResult<ImmichSummary> | null;
  adguard: SourceResult<AdguardSummary> | null;
  llamaSwap: SourceResult<LlamaSwapSummary> | null;
  monitoring: SourceResult<MonitoringSummary> | null;
  storage: SourceResult<StorageSummary> | null;
  /** Liveness pings for the generic link tiles; null when no link has a health url. */
  linkHealth: SourceResult<LinkHealth[]> | null;
}

// Mirrors server/src/mesh/client.ts.

export interface MeshMessage {
  id: number;
  /** Sender's decimal node number; 0 for dashboard-sent messages. */
  from: number;
  /** 4294967295 (broadcast) unless it was a DM. */
  to: number;
  channel: number;
  /** Channel NAME from the uplink topic - the key the feed tabs filter on. */
  channelName: string;
  /** Epoch seconds. */
  timestamp: number;
  text: string;
  /** True for messages sent from this dashboard rather than heard over the mesh. */
  viaDashboard: boolean;
  /**
   * Dashboard sends only: confirmed once the gateway echoes its transmission,
   * unconfirmed when no echo came. Null for everything heard over the mesh.
   */
  delivery: 'pending' | 'confirmed' | 'unconfirmed' | null;
}

export interface MeshNode {
  num: number;
  id: string | null;
  longName: string | null;
  shortName: string | null;
  batteryLevel: number | null;
  voltage: number | null;
  snr: number | null;
  rssi: number | null;
  /** Hops to the gateway on the newest packet; 0 = heard directly. */
  hopsAway: number | null;
  latitude: number | null;
  longitude: number | null;
  /** Metres. */
  altitude: number | null;
  /** Celsius / percent. */
  temperature: number | null;
  relativeHumidity: number | null;
  /** Epoch seconds of the newest packet seen from this node. */
  lastHeard: number;
}

export interface MeshStatus {
  /** The server's connection to the MQTT broker. */
  connected: boolean;
  /** The gateway node's retained stat topic; null until the first frame arrives. */
  gatewayOnline: boolean | null;
  /** Epoch seconds of the gateway's newest uplinked frame - proof of life when the stat frame is gone. */
  lastUplink: number | null;
  lastError: string | null;
}

export interface MeshSummary {
  status: MeshStatus;
  /** The home channel - the one sends go out on. */
  channel: string;
  /** The gateway's node number when configured. */
  gatewayNode: number | null;
  /** Every channel heard on the uplink, home channel last. Always non-empty. */
  channels: string[];
  /** The subset of `channels` sends can go out on (TX index known + gateway configured). */
  sendable: string[];
  /** Oldest first. */
  messages: MeshMessage[];
  /** Newest heard first. */
  nodes: MeshNode[];
}

export interface Snapshot {
  generatedAt: string;
  dashboard: DashboardConfig;
  ha: HaStatus;
  entities: Record<string, EntitySnapshot>;
  sources: SourcesSnapshot;
  /** Null when the server has no MESH_MQTT_URL configured. */
  mesh: MeshSummary | null;
  /** True when the server was started with HOST_RESTART=1. */
  hostRestart: boolean;
  /** The chat can offer its Hermes mode. */
  hermes: boolean;
}

export type ControlAction = 'turn_on' | 'turn_off' | 'toggle';
