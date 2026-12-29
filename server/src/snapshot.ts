import type { AppConfig, DashboardConfig } from './config.js';
import type { HaClient, HaStatus, HassState } from './ha/client.js';
import { createAdguardSource, type AdguardSummary } from './sources/adguard.js';
import { createFrigateSource, type FrigateSummary } from './sources/frigate.js';
import { cached, toResult, type SourceResult } from './sources/http.js';
import { createImmichSource, type ImmichSummary } from './sources/immich.js';
import { createJellyfinSource, type JellyfinSummary } from './sources/jellyfin.js';
import { createLlamaSwapSource, type LlamaSwapSummary } from './sources/llamaswap.js';
import type { MeshClient, MeshSummary } from './mesh/client.js';
import { createLinkHealthSource, type LinkHealth } from './sources/linkHealth.js';
import { createMonitoringSource, type MonitoringSummary } from './sources/monitoring.js';
import { createStorageSource, type StorageSummary } from './sources/storage.js';
import { createUptimeKumaSource, type KumaSummary } from './sources/uptimeKuma.js';

export interface EntitySnapshot {
  entity_id: string;
  state: string;
  friendlyName: string | null;
  unit: string | null;
  deviceClass: string | null;
  icon: string | null;
  lastChanged: string | null;
  /**
   * The raw HA attributes. The UPS problem sensor carries its status, reason
   * and NUT status string here; everything else just gets a small object.
   */
  attributes: Record<string, unknown>;
  /** True when the entity is not in HA at all - usually a typo in dashboard.json. */
  missing: boolean;
}

export interface SourcesSnapshot {
  frigate: SourceResult<FrigateSummary> | null;
  jellyfin: SourceResult<JellyfinSummary> | null;
  uptimeKuma: SourceResult<KumaSummary> | null;
  immich: SourceResult<ImmichSummary> | null;
  adguard: SourceResult<AdguardSummary> | null;
  llamaSwap: SourceResult<LlamaSwapSummary> | null;
  /** Prometheus + Loki digest for the monitoring panel; null when PROMETHEUS_BASE_URL is unset. */
  monitoring: SourceResult<MonitoringSummary> | null;
  /** Per-camera footage and retention, plus each host's root disk; null without a disk-chart panel. */
  storage: SourceResult<StorageSummary> | null;
  /** Liveness pings for the generic link tiles; null when no link has a health url. */
  linkHealth: SourceResult<LinkHealth[]> | null;
}

export interface Snapshot {
  generatedAt: string;
  dashboard: DashboardConfig;
  ha: HaStatus;
  entities: Record<string, EntitySnapshot>;
  sources: SourcesSnapshot;
  /**
   * Not a polled SourceResult: mesh state lives in memory off a broker
   * subscription and updates ride their own `mesh` stream event, so it sits
   * beside `sources` rather than inside it. Null when MESH_MQTT_URL is unset.
   */
  mesh: MeshSummary | null;
  /** True when HOST_RESTART is on, so the footer shows its restart button. */
  hostRestart: boolean;
  /** HERMES_* is configured, so the chat offers its Hermes mode. */
  hermes: boolean;
}

function attr(state: HassState, key: string): string | null {
  const value = state.attributes[key];
  return typeof value === 'string' && value.length > 0 ? value : null;
}

export function toEntitySnapshot(entityId: string, state: HassState | null): EntitySnapshot {
  if (!state) {
    return {
      entity_id: entityId,
      state: 'unavailable',
      friendlyName: null,
      unit: null,
      deviceClass: null,
      icon: null,
      lastChanged: null,
      attributes: {},
      missing: true,
    };
  }
  return {
    entity_id: entityId,
    state: state.state,
    friendlyName: attr(state, 'friendly_name'),
    unit: attr(state, 'unit_of_measurement'),
    deviceClass: attr(state, 'device_class'),
    icon: attr(state, 'icon'),
    lastChanged: state.last_changed ?? null,
    attributes: state.attributes ?? {},
    missing: false,
  };
}

/**
 * Assembles the payload the browser renders. Home Assistant data comes from the
 * live in-memory store (no request to HA), while the polled services sit behind
 * a short TTL cache so page refreshes do not hammer them.
 */
export class SnapshotBuilder {
  #config: AppConfig;
  #ha: HaClient;
  #mesh: MeshClient | null;
  #frigate: (() => Promise<SourceResult<FrigateSummary>>) | null;
  #jellyfin: (() => Promise<SourceResult<JellyfinSummary>>) | null;
  #uptimeKuma: (() => Promise<SourceResult<KumaSummary>>) | null;
  #immich: (() => Promise<SourceResult<ImmichSummary>>) | null;
  #adguard: (() => Promise<SourceResult<AdguardSummary>>) | null;
  #llamaSwap: (() => Promise<SourceResult<LlamaSwapSummary>>) | null;
  #monitoring: (() => Promise<SourceResult<MonitoringSummary>>) | null;
  #storage: (() => Promise<SourceResult<StorageSummary>>) | null;
  #linkHealth: (() => Promise<SourceResult<LinkHealth[]>>) | null;

  constructor(config: AppConfig, ha: HaClient, mesh: MeshClient | null = null) {
    this.#config = config;
    this.#ha = ha;
    this.#mesh = mesh;

    const ttl = config.sourceTtlMs;
    const { frigate, jellyfin, uptimeKuma, immich, adguard, llamaSwap, monitoring } = config;

    const frigateSource = frigate ? createFrigateSource(frigate.baseUrl) : null;
    const jellyfinSource = jellyfin ? createJellyfinSource(jellyfin.baseUrl, jellyfin.apiKey) : null;
    const kumaSource = uptimeKuma ? createUptimeKumaSource(uptimeKuma.baseUrl, uptimeKuma.apiKey) : null;
    const immichSource = immich ? createImmichSource(immich.baseUrl, immich.apiKey) : null;
    // The adguard source paces itself per endpoint (stats 30s, query log 10s,
    // backoff on errors); this outer cache only coalesces concurrent builds.
    const adguardSource = adguard ? createAdguardSource(adguard.baseUrl, adguard.username, adguard.password) : null;
    // Dials llama-swap directly (uiBaseUrl), not LiteLLM: only there do
    // /v1/models and /running return the real local catalogue and load state.
    const llamaSwapSource = llamaSwap ? createLlamaSwapSource(llamaSwap.uiBaseUrl, llamaSwap.apiKey) : null;

    this.#frigate = frigateSource ? cached(ttl, () => toResult('frigate', frigateSource)) : null;
    this.#jellyfin = jellyfinSource ? cached(ttl, () => toResult('jellyfin', jellyfinSource)) : null;
    this.#uptimeKuma = kumaSource ? cached(ttl, () => toResult('uptime-kuma', kumaSource)) : null;
    this.#immich = immichSource ? cached(ttl, () => toResult('immich', immichSource)) : null;
    this.#adguard = adguardSource ? cached(ttl, () => toResult('adguard', adguardSource)) : null;
    this.#llamaSwap = llamaSwapSource ? cached(ttl, () => toResult('llama-swap', llamaSwapSource)) : null;
    // Its own 60 s cache, not the page TTL: the problem counts are 24 h Loki
    // scans, and nothing on this panel moves faster than a minute anyway.
    const monitoringSource = monitoring ? createMonitoringSource(monitoring.prometheusUrl, monitoring.lokiUrl) : null;
    this.#monitoring = monitoringSource ? cached(60_000, () => toResult('monitoring', monitoringSource)) : null;

    // Retention and disk contents move slowly, and Frigate's /api/config is a
    // big response, so this shares monitoring's one-minute pace.
    const wantsStorage = config.dashboard.panels.some((panel) => panel.type === 'entities' && panel.chart === 'disk');
    const storageSource =
      wantsStorage && (frigate || monitoring)
        ? createStorageSource(frigate?.baseUrl ?? null, monitoring?.prometheusUrl ?? null)
        : null;
    this.#storage = storageSource ? cached(60_000, () => toResult('storage', storageSource)) : null;

    const healthLinks = config.dashboard.links.filter((link) => link.health !== undefined);
    const linkHealthSource = healthLinks.length > 0 ? createLinkHealthSource(healthLinks) : null;
    this.#linkHealth = linkHealthSource ? cached(ttl, () => toResult('link-health', linkHealthSource)) : null;
  }

  entities(): Record<string, EntitySnapshot> {
    const entities: Record<string, EntitySnapshot> = {};
    for (const entityId of this.#config.watchedEntities) {
      entities[entityId] = toEntitySnapshot(entityId, this.#ha.states.get(entityId) ?? null);
    }
    return entities;
  }

  async sources(): Promise<SourcesSnapshot> {
    const [frigate, jellyfin, uptimeKuma, immich, adguard, llamaSwap, monitoring, storage, linkHealth] = await Promise.all([
      this.#frigate ? this.#frigate() : Promise.resolve(null),
      this.#jellyfin ? this.#jellyfin() : Promise.resolve(null),
      this.#uptimeKuma ? this.#uptimeKuma() : Promise.resolve(null),
      this.#immich ? this.#immich() : Promise.resolve(null),
      this.#adguard ? this.#adguard() : Promise.resolve(null),
      this.#llamaSwap ? this.#llamaSwap() : Promise.resolve(null),
      this.#monitoring ? this.#monitoring() : Promise.resolve(null),
      this.#storage ? this.#storage() : Promise.resolve(null),
      this.#linkHealth ? this.#linkHealth() : Promise.resolve(null),
    ]);
    return { frigate, jellyfin, uptimeKuma, immich, adguard, llamaSwap, monitoring, storage, linkHealth };
  }

  async build(): Promise<Snapshot> {
    return {
      generatedAt: new Date().toISOString(),
      dashboard: this.#config.dashboard,
      ha: this.#ha.status,
      entities: this.entities(),
      sources: await this.sources(),
      mesh: this.#mesh?.summary() ?? null,
      hostRestart: this.#config.hostRestart !== null,
      hermes: this.#config.hermes !== null,
    };
  }
}
