import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import 'dotenv/config';

export interface EntityRef {
  entity_id: string;
  name?: string;
  /**
   * On the disk-chart panel: draw this size sensor as a named wedge carved out
   * of the pie's used share instead of a text row. The sensor must report a
   * plain number with a byte unit (MB/GB/TB...). Ignored elsewhere.
   */
  slice?: boolean;
}

export interface CameraRef {
  name: string;
  label?: string;
}

/**
 * How a system metric is drawn. Left out, it is inferred from the entity: a
 * `timestamp` sensor is an uptime (time since that instant), a `%` sensor is a
 * gauge, anything else is a plain figure with its unit.
 */
export type SystemMetricKind = 'uptime' | 'percent' | 'value';

export interface SystemMetricRef extends EntityRef {
  kind?: SystemMetricKind;
  /** Reading at or above this colours the metric as a warning. */
  warn?: number;
  /** Reading at or above this colours the metric as a fault. */
  crit?: number;
}

/**
 * The five entities the ups-guard publishes via MQTT discovery, by role. The
 * panel needs to know which is which - runtime is the hero during an outage,
 * and the problem sensor's attributes carry status, reason and the raw NUT
 * status string.
 */
export interface UpsEntityRefs {
  /** Battery charge, % - e.g. sensor.ladybird_ups_battery_charge */
  charge: string;
  /** Estimated runtime, minutes. */
  runtime: string;
  /** Output load, %. */
  load: string;
  /** Input voltage, V (nominal 120). */
  voltage: string;
  /** Problem binary_sensor; attributes hold status/reason/ups_status. */
  problem: string;
}

export const UPS_ROLES = ['charge', 'runtime', 'load', 'voltage', 'problem'] as const;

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
      /**
       * A strip of lamp buttons drawn in this order, left to right, matching
       * where the lamps sit in the room. Writable, like `entities`.
       */
      lights?: { name?: string; entities: EntityRef[] };
      /** Read-only status rows (doors, leak sensors): watched, never writable. */
      sensors?: EntityRef[];
    }
  | { id: string; title: string; type: 'cameras'; cameras: CameraRef[]; refreshSeconds?: number }
  | {
      id: string;
      title: string;
      type: 'service';
      service: ServiceName;
      /**
       * Browser-facing URL rendered as the panel's "Open chat" link - the
       * llamaSwap panel's way into llama.cpp's chat UI. Site-relative paths
       * ride the dashboard origin, which is how the snibbly links reach the
       * /snibbly/* proxy (the server adds the API key there; embedding it in
       * the link as userinfo loses to iPhone Safari, which ignores it and
       * prompts anyway).
       */
      chat?: string;
      /** Browser-facing URL of llama-swap's own /ui/ dashboard; same rules as `chat`. */
      dashboard?: string;
      /**
       * Browser-facing URL of the Langfuse trace UI. Unlike `chat`/`dashboard`,
       * Langfuse is a separate app on snibbly with its own login, not a
       * llama-swap surface - so this is an absolute link to snibbly's own
       * tailnet name (snibbly.tail0e6756.ts.net:3000), not a /snibbly proxy path.
       */
      langfuse?: string;
    }
  | {
      id: string;
      title: string;
      type: 'system';
      /** Host uptime and hardware readings, drawn as stat tiles rather than rows. */
      metrics: SystemMetricRef[];
    }
  | { id: string; title: string; type: 'ups'; entities: UpsEntityRefs }
  | {
      id: string;
      title: string;
      type: 'mesh';
      /** How many of the buffered messages the feed shows. Default 20, ceiling 50 (the server buffer). */
      maxMessages?: number;
    }
  | {
      id: string;
      title: string;
      type: 'adsb';
      /**
       * Host[:port] of the tar1090 instance, e.g. "ladybird:8080". The server's
       * /adsb/* relay dials it; the browser only ever sees the dashboard
       * origin, so it needs to resolve from inside the container, and a LAN
       * address is fine.
       */
      baseHost: string;
      /** How often the aircraft table refreshes. Default 8. */
      refreshSeconds?: number;
    }
  | {
      id: string;
      title: string;
      type: 'monitoring';
      /**
       * Browser-facing Grafana root (no trailing slash). The panel links its
       * sections to the Cameras, Homelab overview and Logs dashboards under it.
       * Data comes from PROMETHEUS_BASE_URL / LOKI_BASE_URL, not from here.
       */
      grafanaUrl?: string;
    };

/** Polled services that get a panel of their own. Each needs its `*_BASE_URL` and credentials in .env. */
export const SERVICE_NAMES = ['uptimeKuma', 'jellyfin', 'immich', 'adguard', 'llamaSwap'] as const;
export type ServiceName = (typeof SERVICE_NAMES)[number];

/** The built-in Services tiles a link can attach its URL to. */
export const TILE_SERVICES = ['ha', 'frigate', 'jellyfin', 'uptimeKuma', 'immich'] as const;
export type TileService = (typeof TILE_SERVICES)[number];

/**
 * One entry of the Services panel. With `service` set, the URL lands on that
 * built-in tile (which already has live status from its own poller). Without
 * it, the entry becomes a generic link tile; `health` is a URL the server pings
 * for the tile's up/down dot. `health` is separate from `url` on purpose: `url`
 * is what the browser opens (the Tailscale FQDN), `health` is what the server
 * can reach from inside the container (the LAN address).
 */
export interface ServiceLink {
  label: string;
  url: string;
  service?: TileService;
  health?: string;
  /**
   * IP the `health` hostname is pinned to for the ping. The container has no
   * DNS for tailnet names, but a service published only through `tailscale
   * serve` is reachable at the host's Tailscale IP - and the ping has to carry
   * the real hostname for TLS to verify, so a bare-IP health URL won't do.
   */
  resolve?: string;
  /** Services panel section this tile sits under; sections keep config order. Absent = the leading, unlabelled section. */
  group?: string;
  /** Tile glyph, one of web/src/components/TileIcon.tsx's names. Unknown names fall back to the generic link glyph. */
  icon?: string;
}

/** The outdoor pair the topbar shows instead of the "updated ..." label. */
export interface OutdoorRefs {
  temperature: string;
  humidity: string;
}

export const OUTDOOR_ROLES = ['temperature', 'humidity'] as const;

/**
 * One server in the "OS update coming up" banner. The entity's state is the
 * instant its next automatic patch window starts; the schedule itself lives in
 * home-automation (docs/upgrades.md there), never here.
 */
export interface OsUpdateRef {
  entity_id: string;
  /** The server's name as the banner prints it. */
  name: string;
  /** What stops working meanwhile, as a phrase: the banner adds "may be down for a few minutes". */
  affects: string;
}

/**
 * The assistant button and its chat overlay. `model` is the llama-swap model
 * the chat's Quick mode talks to; it needs LLAMA_SWAP_BASE_URL and
 * LLAMA_SWAP_API_KEY to answer. Hermes mode is configured by HERMES_* alone.
 */
export interface AssistantConfig {
  model: string;
}

/**
 * One /tv?room=<name> preset: which cameras the hero row shows and which
 * panels fill the bottom band. Both reference things declared elsewhere in
 * this file - camera names from 'cameras' panels, panel ids of the look-only
 * types (entities, system, ups, adsb, service; 'controls' is still accepted
 * for old configs but no longer renders on the TV).
 */
export interface TvRoom {
  cameras?: string[];
  panels?: string[];
}

/**
 * The /tv view. `slideshow.album` is an Immich album id served through the
 * /api/photos/* proxy (needs IMMICH_BASE_URL and IMMICH_API_KEY); without it
 * the photo band stays off. A room named "default" covers a missing or
 * unknown ?room=; with no rooms at all, /tv shows every camera and every
 * look-only panel.
 */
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

export interface AppConfig {
  port: number;
  host: string;
  ha: { baseUrl: string; token: string };
  /**
   * `baseUrl` is what this server dials (LAN IP); `publicUrl` is the same
   * Frigate as the browser reaches it (the tailnet name), used only to build
   * the /api/events/:id/review redirect. Unset publicUrl = no redirect, the
   * detection links fall back to the proxied clip.
   */
  frigate: { baseUrl: string; publicUrl: string | null } | null;
  jellyfin: { baseUrl: string; apiKey: string } | null;
  uptimeKuma: { baseUrl: string; apiKey: string } | null;
  /**
   * The monitoring stack on ladybird (home-automation docs/monitoring.md).
   * Prometheus is required for the panel; Loki only adds error counts.
   */
  monitoring: { prometheusUrl: string; lokiUrl: string | null } | null;
  immich: { baseUrl: string; apiKey: string } | null;
  adguard: { baseUrl: string; username: string; password: string } | null;
  /**
   * `baseUrl` is the chat door - LiteLLM on snibbly:8080, so /api/chat traffic
   * is captured by Langfuse. `uiBaseUrl` is llama-swap itself (snibbly:9292):
   * LiteLLM fronts the OpenAI chat API but has neither llama-swap's /running
   * (real model load state) nor its /ui and /upstream pages, so the status
   * panel and the /snibbly UI proxy must dial llama-swap directly. Defaults to
   * baseUrl for a plain single-door llama-swap deployment.
   */
  llamaSwap: { baseUrl: string; apiKey: string; uiBaseUrl: string } | null;
  /**
   * The Hermes agent's API server, for the chat's Hermes mode. `baseUrl` always
   * names a profile (/p/<name>): the bare URL is the full Operator, shell and
   * all, and this page has no login, so reaching it has to be spelled out.
   */
  hermes: { baseUrl: string; apiKey: string } | null;
  /** whisper.cpp server for the assistant's mic button (stacks/stt on ladybird). */
  stt: { baseUrl: string } | null;
  /**
   * Kokoro-FastAPI (OpenAI-style /v1/audio/speech) that reads the assistant's
   * replies aloud after a mic turn. On by default at ladybird's address;
   * TTS_BASE_URL=off turns it off.
   */
  tts: { baseUrl: string; voice: string } | null;
  /**
   * The footer's "Restart ladybird" button. Off unless HOST_RESTART=1: the
   * server then drives the Docker socket (mounted into the container) to run a
   * one-shot privileged container that reboots the host, so enabling it hands
   * this app root-equivalent reach over the machine. `image` needs nsenter.
   */
  hostRestart: { socketPath: string; image: string } | null;
  /** tar1090 instance the /adsb/* relay dials. Derived from the 'adsb' panel's baseHost. */
  adsb: { baseUrl: string } | null;
  /**
   * Meshtastic-over-MQTT. `channel` is the channel NAME (an uplink topic
   * segment); `channelIndex` is the numeric index downlink sends go out on -
   * the same channel described two ways, and they must stay in sync. Without
   * `channelIndex` and `gatewayNode` the panel is read-only.
   */
  mesh: {
    mqttUrl: string;
    rootTopic: string;
    channel: string;
    channelIndex: number | null;
    gatewayNode: number | null;
    /** MESH_STATE_FILE: feed + roster survive restarts when set. */
    stateFile: string | null;
    /** MESH_NTFY_URL + MESH_NTFY_TOPIC: home-channel texts are pushed to ntfy. */
    ntfy: { url: string; topic: string; token: string | null } | null;
  } | null;
  sourceTtlMs: number;
  sourcePushMs: number;
  dashboard: DashboardConfig;
  /** Entity ids the dashboard is allowed to display. */
  watchedEntities: string[];
  /** Entity ids /api/action is allowed to write to. Derived from 'controls' panels. */
  controllableEntities: Set<string>;
  /** Frigate camera names /api/camera is allowed to proxy. Derived from 'cameras' panels. */
  proxyableCameras: Set<string>;
}

function required(name: string): string {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`${name} is required - copy .env.example to .env and fill it in`);
  return value;
}

function optional(name: string): string | null {
  const value = process.env[name]?.trim();
  return value ? value : null;
}

function num(name: string, fallback: number): number {
  const raw = process.env[name]?.trim();
  if (!raw) return fallback;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed <= 0) throw new Error(`${name} must be a positive number`);
  return parsed;
}

function stripTrailingSlash(url: string): string {
  return url.replace(/\/+$/, '');
}

/** The channel name is a topic path segment, so keep it boring like camera names. */
const MESH_CHANNEL_NAME = /^[A-Za-z0-9_-]+$/;

function loadMesh(): AppConfig['mesh'] {
  const mqttUrl = optional('MESH_MQTT_URL');
  if (!mqttUrl) return null;
  if (!/^mqtts?:\/\//.test(mqttUrl)) {
    throw new Error('MESH_MQTT_URL must start with mqtt:// or mqtts://');
  }

  const channel = optional('MESH_CHANNEL');
  if (!channel || !MESH_CHANNEL_NAME.test(channel)) {
    throw new Error('MESH_MQTT_URL is set, so MESH_CHANNEL must be the channel name ([A-Za-z0-9_-]+)');
  }

  const intOrNull = (name: string, min: number): number | null => {
    const raw = optional(name);
    if (raw === null) return null;
    const parsed = Number(raw);
    if (!Number.isInteger(parsed) || parsed < min) {
      throw new Error(`${name} must be an integer >= ${min}`);
    }
    return parsed;
  };

  const ntfyUrl = optional('MESH_NTFY_URL');
  const ntfyTopic = optional('MESH_NTFY_TOPIC');
  if (ntfyUrl && !/^https?:\/\//.test(ntfyUrl)) {
    throw new Error('MESH_NTFY_URL must start with http:// or https://');
  }
  if (ntfyUrl && (!ntfyTopic || !MESH_CHANNEL_NAME.test(ntfyTopic))) {
    throw new Error('MESH_NTFY_URL is set, so MESH_NTFY_TOPIC must be the topic name ([A-Za-z0-9_-]+)');
  }

  return {
    mqttUrl,
    rootTopic: stripTrailingSlash(optional('MESH_ROOT_TOPIC') ?? 'msh/US'),
    channel,
    channelIndex: intOrNull('MESH_CHANNEL_INDEX', 0),
    gatewayNode: intOrNull('MESH_GATEWAY_NODE', 1),
    stateFile: optional('MESH_STATE_FILE'),
    ntfy:
      ntfyUrl && ntfyTopic
        ? { url: stripTrailingSlash(ntfyUrl), topic: ntfyTopic, token: optional('MESH_NTFY_TOKEN') }
        : null,
  };
}

const ENTITY_ID = /^[a-z_]+\.[a-z0-9_]+$/;
const METRIC_KINDS = new Set<string>(['uptime', 'percent', 'value']);
/** A bare hostname or host:port; the server builds the http:// relay target on it verbatim. */
const HOST_PORT = /^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?(?::\d{1,5})?$/i;
/** A Prometheus `host` label: a plain machine name, no port. */
const HOST_LABEL = /^[A-Za-z0-9][A-Za-z0-9_.-]*$/;
const HTTP_URL = /^https?:\/\//;
/** An http(s) url, or a site-relative path for pages the dashboard itself proxies (/snibbly/...). */
const HTTP_URL_OR_PATH = /^(https?:\/\/|\/)/;

function loadDashboard(path: string): DashboardConfig {
  const raw = readFileSync(resolve(path), 'utf8');
  const parsed = JSON.parse(raw) as Partial<DashboardConfig>;
  if (!Array.isArray(parsed.panels)) throw new Error(`${path}: "panels" must be an array`);

  const seen = new Set<string>();
  for (const panel of parsed.panels) {
    if (!panel.id || !panel.title) throw new Error(`${path}: every panel needs an "id" and a "title"`);
    if (seen.has(panel.id)) throw new Error(`${path}: duplicate panel id "${panel.id}"`);
    seen.add(panel.id);

    if (panel.type === 'entities' || panel.type === 'controls') {
      if (!Array.isArray(panel.entities) || panel.entities.length === 0) {
        throw new Error(`${path}: panel "${panel.id}" needs a non-empty "entities" array`);
      }
      for (const entity of panel.entities) {
        if (!ENTITY_ID.test(entity.entity_id ?? '')) {
          throw new Error(`${path}: panel "${panel.id}" has an invalid entity_id: ${entity.entity_id}`);
        }
      }
      if (panel.type === 'entities' && panel.chart !== undefined && panel.chart !== 'disk') {
        throw new Error(
          `${path}: panel "${panel.id}" has unknown chart "${panel.chart}" - the only chart is "disk"`,
        );
      }
      if (panel.type === 'entities') {
        const hosts = panel.hosts ?? [];
        if (!Array.isArray(hosts)) throw new Error(`${path}: panel "${panel.id}" needs "hosts" to be an array`);
        for (const host of [...hosts, ...(panel.diskHost === undefined ? [] : [panel.diskHost])]) {
          if (typeof host !== 'string' || !HOST_LABEL.test(host)) {
            throw new Error(`${path}: panel "${panel.id}" has an invalid host name "${host}"`);
          }
        }
      }
      if (panel.type === 'controls') {
        if (panel.lights !== undefined) {
          if (!Array.isArray(panel.lights.entities) || panel.lights.entities.length === 0) {
            throw new Error(`${path}: panel "${panel.id}" has a "lights" group without a non-empty "entities" array`);
          }
          for (const entity of panel.lights.entities) {
            if (!ENTITY_ID.test(entity.entity_id ?? '')) {
              throw new Error(`${path}: panel "${panel.id}" has an invalid lights entity_id: ${entity.entity_id}`);
            }
          }
        }
        if (panel.sensors !== undefined) {
          if (!Array.isArray(panel.sensors) || panel.sensors.length === 0) {
            throw new Error(`${path}: panel "${panel.id}" has a "sensors" array that is empty - drop it instead`);
          }
          for (const entity of panel.sensors) {
            if (!ENTITY_ID.test(entity.entity_id ?? '')) {
              throw new Error(`${path}: panel "${panel.id}" has an invalid sensor entity_id: ${entity.entity_id}`);
            }
          }
        }
      }
    } else if (panel.type === 'system') {
      if (!Array.isArray(panel.metrics) || panel.metrics.length === 0) {
        throw new Error(`${path}: panel "${panel.id}" needs a non-empty "metrics" array`);
      }
      for (const metric of panel.metrics) {
        if (!ENTITY_ID.test(metric.entity_id ?? '')) {
          throw new Error(`${path}: panel "${panel.id}" has an invalid entity_id: ${metric.entity_id}`);
        }
        if (metric.kind !== undefined && !METRIC_KINDS.has(metric.kind)) {
          throw new Error(
            `${path}: metric ${metric.entity_id} has unknown kind "${metric.kind}" - use ${[...METRIC_KINDS].join(', ')}`,
          );
        }
        for (const key of ['warn', 'crit'] as const) {
          const value = metric[key];
          if (value !== undefined && (typeof value !== 'number' || !Number.isFinite(value))) {
            throw new Error(`${path}: metric ${metric.entity_id} has a non-numeric "${key}"`);
          }
        }
        if (metric.warn !== undefined && metric.crit !== undefined && metric.warn > metric.crit) {
          throw new Error(`${path}: metric ${metric.entity_id} has "warn" above "crit"`);
        }
      }
    } else if (panel.type === 'cameras') {
      if (!Array.isArray(panel.cameras) || panel.cameras.length === 0) {
        throw new Error(`${path}: panel "${panel.id}" needs a non-empty "cameras" array`);
      }
      for (const camera of panel.cameras) {
        // Names land in a URL path we build against Frigate, so keep them boring.
        if (!/^[A-Za-z0-9_-]+$/.test(camera.name ?? '')) {
          throw new Error(`${path}: invalid camera name "${camera.name}" in panel "${panel.id}"`);
        }
      }
    } else if (panel.type === 'ups') {
      if (typeof panel.entities !== 'object' || panel.entities === null || Array.isArray(panel.entities)) {
        throw new Error(`${path}: panel "${panel.id}" needs an "entities" object mapping ${UPS_ROLES.join(', ')}`);
      }
      for (const role of UPS_ROLES) {
        if (!ENTITY_ID.test(panel.entities[role] ?? '')) {
          throw new Error(`${path}: panel "${panel.id}" has a missing or invalid "${role}" entity_id`);
        }
      }
    } else if (panel.type === 'mesh') {
      if (
        panel.maxMessages !== undefined &&
        (!Number.isInteger(panel.maxMessages) || panel.maxMessages < 1 || panel.maxMessages > 50)
      ) {
        throw new Error(`${path}: panel "${panel.id}" needs "maxMessages" between 1 and 50`);
      }
    } else if (panel.type === 'adsb') {
      if (!HOST_PORT.test(panel.baseHost ?? '')) {
        throw new Error(`${path}: panel "${panel.id}" needs a "baseHost" like "ladybird:8080"`);
      }
      if (
        panel.refreshSeconds !== undefined &&
        (typeof panel.refreshSeconds !== 'number' || !Number.isFinite(panel.refreshSeconds) || panel.refreshSeconds <= 0)
      ) {
        throw new Error(`${path}: panel "${panel.id}" has a non-positive "refreshSeconds"`);
      }
    } else if (panel.type === 'monitoring') {
      if (panel.grafanaUrl !== undefined && !HTTP_URL_OR_PATH.test(panel.grafanaUrl)) {
        throw new Error(`${path}: panel "${panel.id}" needs a "grafanaUrl" that is an http(s) url or a site-relative path`);
      }
    } else if (panel.type === 'service') {
      if (!(SERVICE_NAMES as readonly string[]).includes(panel.service)) {
        throw new Error(
          `${path}: panel "${panel.id}" has unknown service "${panel.service}" - one of ${SERVICE_NAMES.join(', ')}`,
        );
      }
      if (panel.chat !== undefined && !HTTP_URL_OR_PATH.test(panel.chat)) {
        throw new Error(`${path}: panel "${panel.id}" needs a "chat" that is an http(s) url or a site-relative path`);
      }
      if (panel.dashboard !== undefined && !HTTP_URL_OR_PATH.test(panel.dashboard)) {
        throw new Error(`${path}: panel "${panel.id}" needs a "dashboard" that is an http(s) url or a site-relative path`);
      }
    } else {
      // `panel` has narrowed to never here, so read the raw JSON shape instead.
      const unknown = panel as unknown as { id: string; type: string };
      throw new Error(`${path}: panel "${unknown.id}" has unknown type "${unknown.type}"`);
    }
  }

  const links = Array.isArray(parsed.links) ? parsed.links : [];
  const linkLabels = new Set<string>();
  for (const link of links) {
    if (!link.label || !HTTP_URL.test(link.url ?? '')) {
      throw new Error(`${path}: every link needs a "label" and an http(s) "url"`);
    }
    if (linkLabels.has(link.label)) throw new Error(`${path}: duplicate link label "${link.label}"`);
    linkLabels.add(link.label);
    if (link.service !== undefined && !(TILE_SERVICES as readonly string[]).includes(link.service)) {
      throw new Error(
        `${path}: link "${link.label}" has unknown service "${link.service}" - one of ${TILE_SERVICES.join(', ')}`,
      );
    }
    if (link.health !== undefined && !HTTP_URL.test(link.health)) {
      throw new Error(`${path}: link "${link.label}" has a non-http(s) "health" url`);
    }
    if (link.resolve !== undefined) {
      if (link.health === undefined) {
        throw new Error(`${path}: link "${link.label}" has "resolve" but no "health" url to pin it to`);
      }
      if (!/^[0-9a-fA-F.:]+$/.test(link.resolve)) {
        throw new Error(`${path}: link "${link.label}" has a "resolve" that is not an IP address`);
      }
    }
    if (link.group !== undefined && (typeof link.group !== 'string' || link.group.trim() === '')) {
      throw new Error(`${path}: link "${link.label}" has an empty "group"`);
    }
  }

  if (parsed.outdoor !== undefined) {
    for (const role of OUTDOOR_ROLES) {
      if (!ENTITY_ID.test(parsed.outdoor[role] ?? '')) {
        throw new Error(`${path}: "outdoor" has a missing or invalid "${role}" entity_id`);
      }
    }
  }

  if (parsed.osUpdates !== undefined) {
    if (!Array.isArray(parsed.osUpdates)) throw new Error(`${path}: "osUpdates" must be an array`);
    for (const ref of parsed.osUpdates) {
      if (!ENTITY_ID.test(ref.entity_id ?? '')) {
        throw new Error(`${path}: "osUpdates" has a missing or invalid entity_id "${ref.entity_id}"`);
      }
      for (const field of ['name', 'affects'] as const) {
        if (typeof ref[field] !== 'string' || ref[field].trim() === '') {
          throw new Error(`${path}: "osUpdates" entry ${ref.entity_id} needs a "${field}"`);
        }
      }
    }
  }

  // The name lands in a JSON body to llama-swap, so keep it boring.
  if (parsed.assistant !== undefined && !/^[\w.:-]+$/.test(parsed.assistant.model ?? '')) {
    throw new Error(`${path}: "assistant" needs a "model" like "8b-abliterated"`);
  }

  if (parsed.tv !== undefined) {
    const tv = parsed.tv;
    if (tv.slideshow !== undefined) {
      // The id lands in a URL path we build against Immich, so keep it boring (uuid-shaped).
      if (!/^[A-Za-z0-9-]+$/.test(tv.slideshow.album ?? '')) {
        throw new Error(`${path}: "tv.slideshow" needs an "album" (an Immich album id)`);
      }
      const seconds = tv.slideshow.seconds;
      if (seconds !== undefined && (typeof seconds !== 'number' || !Number.isFinite(seconds) || seconds < 3)) {
        throw new Error(`${path}: "tv.slideshow.seconds" must be a number >= 3`);
      }
    }
    if (tv.rooms !== undefined) {
      const cameraNames = new Set(
        parsed.panels.flatMap((panel) => (panel.type === 'cameras' ? panel.cameras.map((camera) => camera.name) : [])),
      );
      // The /tv page is look-only, so a room may only pull in panels that never
      // write. 'controls' stays accepted - the live bind-mounted config may
      // still name one - but TvApp renders nothing for it; 'service' is
      // accepted whole, of which TvApp renders only uptimeKuma.
      const tvPanelTypes = new Set(['entities', 'controls', 'system', 'ups', 'adsb', 'service']);
      for (const [room, preset] of Object.entries(tv.rooms)) {
        // Room names arrive as ?room= query values; keep them boring like camera names.
        if (!/^[A-Za-z0-9_-]+$/.test(room)) throw new Error(`${path}: invalid tv room name "${room}"`);
        for (const name of preset.cameras ?? []) {
          if (!cameraNames.has(name)) {
            throw new Error(`${path}: tv room "${room}" names unknown camera "${name}"`);
          }
        }
        for (const id of preset.panels ?? []) {
          const panel = parsed.panels.find((candidate) => candidate.id === id);
          if (!panel) throw new Error(`${path}: tv room "${room}" names unknown panel "${id}"`);
          if (!tvPanelTypes.has(panel.type)) {
            throw new Error(
              `${path}: tv room "${room}" names panel "${id}" of type "${panel.type}" - rooms may only use ${[...tvPanelTypes].join(', ')}`,
            );
          }
        }
      }
    }
  }

  return {
    title: parsed.title ?? 'Home',
    panels: parsed.panels,
    links,
    outdoor: parsed.outdoor,
    osUpdates: parsed.osUpdates,
    assistant: parsed.assistant,
    tv: parsed.tv,
  };
}

export function loadConfig(): AppConfig {
  const dashboard = loadDashboard(process.env['DASHBOARD_CONFIG']?.trim() || './config/dashboard.json');

  const watched = new Set<string>();
  const controllable = new Set<string>();
  const cameras = new Set<string>();
  let adsbHost: string | null = null;

  for (const panel of dashboard.panels) {
    switch (panel.type) {
      case 'entities':
        for (const entity of panel.entities) watched.add(entity.entity_id);
        break;
      case 'controls':
        for (const entity of [...panel.entities, ...(panel.lights?.entities ?? [])]) {
          watched.add(entity.entity_id);
          controllable.add(entity.entity_id);
        }
        // Sensors are display-only: watched so they stream, never controllable.
        for (const entity of panel.sensors ?? []) watched.add(entity.entity_id);
        break;
      case 'system':
        for (const metric of panel.metrics) watched.add(metric.entity_id);
        break;
      case 'ups':
        for (const role of UPS_ROLES) watched.add(panel.entities[role]);
        break;
      case 'cameras':
        for (const camera of panel.cameras) cameras.add(camera.name);
        break;
      case 'adsb':
        // One relay, one receiver: a second instance would need its own prefix.
        if (adsbHost !== null && adsbHost !== panel.baseHost) {
          throw new Error(`adsb panels disagree on baseHost ("${adsbHost}" vs "${panel.baseHost}") - the /adsb relay dials one receiver`);
        }
        adsbHost = panel.baseHost;
        break;
      case 'service':
      case 'mesh':
      case 'monitoring':
        // These panels read their own APIs, not HA entities.
        break;
    }
  }

  if (dashboard.outdoor) {
    for (const role of OUTDOOR_ROLES) watched.add(dashboard.outdoor[role]);
  }

  for (const ref of dashboard.osUpdates ?? []) watched.add(ref.entity_id);

  const jellyfinBase = optional('JELLYFIN_BASE_URL');
  const jellyfinKey = optional('JELLYFIN_API_KEY');
  const kumaBase = optional('UPTIME_KUMA_BASE_URL');
  const kumaKey = optional('UPTIME_KUMA_API_KEY');
  const immichBase = optional('IMMICH_BASE_URL');
  const immichKey = optional('IMMICH_API_KEY');
  const frigateBase = optional('FRIGATE_BASE_URL');
  const frigatePublic = optional('FRIGATE_PUBLIC_URL');
  const adguardBase = optional('ADGUARD_BASE_URL');
  const adguardUser = optional('ADGUARD_USERNAME');
  const adguardPass = optional('ADGUARD_PASSWORD');
  const llamaSwapBase = optional('LLAMA_SWAP_BASE_URL');
  const llamaSwapKey = optional('LLAMA_SWAP_API_KEY');
  const llamaSwapUiBase = optional('LLAMA_SWAP_UI_BASE_URL');
  const hermesBase = optional('HERMES_BASE_URL');
  const hermesKey = optional('HERMES_API_KEY');
  if (hermesBase && !/^https?:\/\/[^/]+\/p\/[\w-]+\/?$/.test(hermesBase)) {
    throw new Error('HERMES_BASE_URL must name a Hermes profile, like http://host:8642/p/dashboard');
  }
  const sttBase = optional('STT_BASE_URL');
  const prometheusBase = optional('PROMETHEUS_BASE_URL');
  const lokiBase = optional('LOKI_BASE_URL');
  const ttsBase = optional('TTS_BASE_URL') ?? 'http://192.168.0.13:8880';

  return {
    port: num('PORT', 8099),
    host: process.env['HOST']?.trim() || '0.0.0.0',
    ha: { baseUrl: stripTrailingSlash(required('HA_BASE_URL')), token: required('HA_TOKEN') },
    frigate: frigateBase
      ? {
          baseUrl: stripTrailingSlash(frigateBase),
          publicUrl: frigatePublic ? stripTrailingSlash(frigatePublic) : null,
        }
      : null,
    jellyfin: jellyfinBase && jellyfinKey ? { baseUrl: stripTrailingSlash(jellyfinBase), apiKey: jellyfinKey } : null,
    uptimeKuma: kumaBase && kumaKey ? { baseUrl: stripTrailingSlash(kumaBase), apiKey: kumaKey } : null,
    monitoring: prometheusBase
      ? {
          prometheusUrl: stripTrailingSlash(prometheusBase),
          lokiUrl: lokiBase ? stripTrailingSlash(lokiBase) : null,
        }
      : null,
    immich: immichBase && immichKey ? { baseUrl: stripTrailingSlash(immichBase), apiKey: immichKey } : null,
    adguard:
      adguardBase && adguardUser && adguardPass
        ? { baseUrl: stripTrailingSlash(adguardBase), username: adguardUser, password: adguardPass }
        : null,
    llamaSwap:
      llamaSwapBase && llamaSwapKey
        ? {
            baseUrl: stripTrailingSlash(llamaSwapBase),
            apiKey: llamaSwapKey,
            uiBaseUrl: stripTrailingSlash(llamaSwapUiBase || llamaSwapBase),
          }
        : null,
    hermes: hermesBase && hermesKey ? { baseUrl: stripTrailingSlash(hermesBase), apiKey: hermesKey } : null,
    stt: sttBase ? { baseUrl: stripTrailingSlash(sttBase) } : null,
    tts:
      ttsBase.toLowerCase() === 'off'
        ? null
        : { baseUrl: stripTrailingSlash(ttsBase), voice: optional('TTS_VOICE') ?? 'am_michael' },
    adsb: adsbHost ? { baseUrl: `http://${adsbHost}` } : null,
    hostRestart:
      optional('HOST_RESTART') === '1'
        ? {
            socketPath: optional('DOCKER_SOCKET') ?? '/var/run/docker.sock',
            image: optional('HOST_RESTART_IMAGE') ?? 'debian:trixie',
          }
        : null,
    mesh: loadMesh(),
    sourceTtlMs: num('SOURCE_TTL_SECONDS', 10) * 1000,
    sourcePushMs: num('SOURCE_PUSH_SECONDS', 15) * 1000,
    dashboard,
    watchedEntities: [...watched],
    controllableEntities: controllable,
    proxyableCameras: cameras,
  };
}
