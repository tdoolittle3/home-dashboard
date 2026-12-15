import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { rename, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import mqtt, { type MqttClient } from 'mqtt';

/**
 * Client for a Meshtastic node bridged onto the local Mosquitto broker with
 * `mqtt.json_enabled` on. The node publishes decoded packets as JSON under
 * `<root>/2/json/<channelname>/<!gatewayid>` and a retained online/offline
 * status under `<root>/2/stat/<!gatewayid>` (LWT). Sending goes the other way:
 * a JSON envelope published to `<root>/2/json/mqtt/` that the gateway node
 * picks up and transmits over LoRa.
 */

export interface MeshClientConfig {
  mqttUrl: string;
  rootTopic: string;
  /** Channel NAME - it is a topic path segment on the uplink side. */
  channel: string;
  /** Channel INDEX - the downlink envelope selects the TX channel by number. */
  channelIndex: number | null;
  /** The gateway node's decimal node number; downlinks with any other `from` are dropped. */
  gatewayNode: number | null;
  /**
   * Where feed, roster and learned channel indexes are kept between restarts.
   * Null = memory only. Every deploy restarts the server, so without this a
   * merge empties the panel and un-learns every non-home channel's TX index.
   */
  stateFile?: string | null;
}

/**
 * Dashboard-sent messages only. The broker accepting a publish says nothing
 * about the radio: the firmware silently drops a downlink it does not like.
 * `confirmed` = the gateway echoed the transmission back on the uplink;
 * `unconfirmed` = no echo within CONFIRM_WINDOW_S.
 */
export type MeshDelivery = 'pending' | 'confirmed' | 'unconfirmed';

export interface MeshMessage {
  /** Packet id from the envelope; dashboard-sent (and id-less) messages get a synthetic negative id. */
  id: number;
  /** Sender's decimal node number; 0 for dashboard-sent messages. */
  from: number;
  /** 4294967295 (broadcast) unless it was a DM. */
  to: number;
  channel: number;
  /** Channel NAME from the uplink topic - the key the feed tabs filter on. */
  channelName: string;
  text: string;
  /**
   * Epoch seconds. The envelope's stamp is the gateway's receive clock; it is
   * used only while it agrees with this server's clock (see #stamp).
   */
  timestamp: number;
  /** True for messages sent from this dashboard. */
  viaDashboard: boolean;
  /** Null for everything heard over the mesh. */
  delivery: MeshDelivery | null;
}

export interface MeshNode {
  num: number;
  /** "!hex" id from nodeinfo. */
  id: string | null;
  longName: string | null;
  shortName: string | null;
  batteryLevel: number | null;
  voltage: number | null;
  snr: number | null;
  rssi: number | null;
  /** Hops between this node and the gateway on its newest packet; 0 = heard directly. */
  hopsAway: number | null;
  /** Degrees, from the newest position packet. */
  latitude: number | null;
  longitude: number | null;
  /** Metres. */
  altitude: number | null;
  /** Celsius / percent, from environment telemetry. */
  temperature: number | null;
  relativeHumidity: number | null;
  /** Epoch seconds of the newest packet seen from this node. */
  lastHeard: number;
}

export interface MeshStatus {
  /** Our connection to the broker. */
  connected: boolean;
  /** The gateway node's retained stat topic; null until the first frame arrives. */
  gatewayOnline: boolean | null;
  /**
   * Epoch seconds (this server's clock) of the newest frame the gateway
   * uplinked. The retained stat frame is wiped by a broker restart, so this is
   * the fallback proof of life: a gateway that just uplinked is plainly up.
   */
  lastUplink: number | null;
  lastError: string | null;
}

export interface MeshSummary {
  status: MeshStatus;
  channel: string;
  /** The gateway's node number when configured - the roster's and the map's "home". */
  gatewayNode: number | null;
  /**
   * Every channel heard on the uplink (any frame type, not just texts), other
   * channels first (alphabetical) and the home channel last - the mesh's
   * shared channel is the headline, ours is the one you tab over to. Always
   * contains `channel`.
   */
  channels: string[];
  /**
   * Channels sends can go out on: the gateway node is configured and the
   * channel's TX index is known - seeded from MESH_CHANNEL_INDEX, learned for
   * the rest from the `channel` field uplink envelopes carry. Whether the
   * gateway actually transmits also needs downlink enabled on that channel in
   * its device config; the firmware drops the request silently otherwise,
   * which is what each message's `delivery` is there to surface.
   */
  sendable: string[];
  /** Oldest first, capped at MESSAGE_CAP per channel. */
  messages: MeshMessage[];
  /** Sorted by lastHeard, newest first; nodes silent for NODE_TTL_S are dropped. */
  nodes: MeshNode[];
}

const MESSAGE_CAP = 50;
const BROADCAST = 4_294_967_295;
/** A public channel hears strangers passing through; forget them after two silent days. */
const NODE_TTL_S = 48 * 3_600;
const NODE_CAP = 150;
/** How long a send waits for the gateway's echo before it reads as unconfirmed. */
const CONFIRM_WINDOW_S = 30;
/** A late echo still confirms - retries and a busy channel can delay the TX. */
const CONFIRM_MATCH_S = 300;
/** An envelope stamp further than this from our clock is a wrong clock, not a slow packet. */
const CLOCK_TOLERANCE_S = 600;
const SAVE_DEBOUNCE_MS = 5_000;
const STATE_VERSION = 1;

interface PersistedState {
  version: number;
  messages: Record<string, MeshMessage[]>;
  nodes: MeshNode[];
  channelIndexes: [string, number][];
  channelsSeen: string[];
  seenOrder: number[];
  syntheticId: number;
  lastUplink: number | null;
}

/** The JSON envelope the firmware publishes; every field treated as optional. */
interface Envelope {
  id?: number;
  from?: number;
  to?: number;
  channel?: number;
  timestamp?: number;
  type?: string;
  snr?: number;
  rssi?: number;
  hops_away?: number;
  payload?: Record<string, unknown>;
}

function nowSeconds(): number {
  return Math.floor(Date.now() / 1000);
}

function numberOr<T>(value: unknown, fallback: T): number | T {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

function stringOrNull(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null;
}

function blankNode(num: number): MeshNode {
  return {
    num,
    id: null,
    longName: null,
    shortName: null,
    batteryLevel: null,
    voltage: null,
    snr: null,
    rssi: null,
    hopsAway: null,
    latitude: null,
    longitude: null,
    altitude: null,
    temperature: null,
    relativeHumidity: null,
    lastHeard: 0,
  };
}

export class MeshClient {
  #config: MeshClientConfig;
  #log: (message: string, extra?: unknown) => void;

  #client: MqttClient | null = null;
  #listeners = new Set<() => void>();
  #textListeners = new Set<(message: MeshMessage, sender: string) => void>();
  /** Per-channel buffers so a busy public channel cannot evict the home one. */
  #messages = new Map<string, MeshMessage[]>();
  /**
   * Channels heard on ANY uplink frame, not just texts - telemetry is constant
   * while texts are rare, so this is what makes a channel's tab appear promptly.
   */
  #channelsSeen = new Set<string>();
  /**
   * Channel name -> the gateway's TX index for it, learned from the `channel`
   * field uplink envelopes carry (and seeded from config for the home
   * channel). Downlink sends select their channel by this number.
   */
  #channelIndexes = new Map<string, number>();
  #nodes = new Map<number, MeshNode>();
  #status: MeshStatus = { connected: false, gatewayOnline: null, lastUplink: null, lastError: null };
  /** "!hex" topic segment the configured gateway uplinks under; null = any gateway counts. */
  #gatewayId: string | null;
  #confirmTimers = new Set<NodeJS.Timeout>();
  #saveTimer: NodeJS.Timeout | null = null;
  /** Dashboard-sent messages need ids too; the envelope ids are positive, so count down. */
  #syntheticId = -1;
  /**
   * Packet ids already shown. A one-node mesh hears no rebroadcast, so the
   * radio retries every broadcast up to 3 times and each retry is echoed to
   * MQTT with the SAME packet id - without this, one message renders thrice.
   */
  #seenIds = new Set<number>();
  #seenOrder: number[] = [];

  #jsonPrefix: string;
  #statPrefix: string;
  #downlinkTopic: string;

  constructor(config: MeshClientConfig, log: (message: string, extra?: unknown) => void) {
    this.#config = config;
    this.#log = log;
    const root = config.rootTopic.replace(/\/+$/, '');
    this.#jsonPrefix = `${root}/2/json/`;
    this.#statPrefix = `${root}/2/stat/`;
    this.#downlinkTopic = `${root}/2/json/mqtt/`;
    this.#gatewayId =
      config.gatewayNode !== null ? `!${config.gatewayNode.toString(16).padStart(8, '0')}` : null;
    this.#load();
    // After the load on purpose: at boot the configured index beats a stale
    // persisted one, and uplink traffic corrects either from there.
    if (config.channelIndex !== null) {
      this.#channelIndexes.set(config.channel, config.channelIndex);
    }
  }

  get status(): MeshStatus {
    return { ...this.#status };
  }

  start(): void {
    // mqtt.js owns the reconnect loop (and MQTT keepalive is the heartbeat),
    // unlike the HA client where both are hand-rolled.
    const client = mqtt.connect(this.#config.mqttUrl, { reconnectPeriod: 5_000, keepalive: 60 });
    this.#client = client;

    client.on('connect', () => {
      this.#setStatus({ connected: true, lastError: null });
      this.#log(`Meshtastic broker connected (${this.#config.mqttUrl})`);
      client.subscribe([`${this.#jsonPrefix}+/+`, `${this.#statPrefix}+`], (error) => {
        if (error) this.#setStatus({ lastError: `subscribe failed: ${error.message}` });
      });
    });
    client.on('close', () => {
      if (this.#status.connected) this.#log('Meshtastic broker disconnected');
      this.#setStatus({ connected: false });
    });
    client.on('error', (error) => {
      this.#setStatus({ lastError: error.message });
    });
    client.on('message', (topic, payload) => this.ingest(topic, payload));
  }

  stop(): void {
    this.#client?.end(true);
    this.#client = null;
    for (const timer of this.#confirmTimers) clearTimeout(timer);
    this.#confirmTimers.clear();
    if (this.#saveTimer) {
      clearTimeout(this.#saveTimer);
      this.#saveTimer = null;
      this.#saveNow();
    }
  }

  addListener(listener: () => void): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  /**
   * Fires once per text heard over the mesh (never for dashboard sends, their
   * echoes, or radio retries) with the sender's display name - the hook the
   * ntfy alerts hang off.
   */
  addTextListener(listener: (message: MeshMessage, sender: string) => void): () => void {
    this.#textListeners.add(listener);
    return () => this.#textListeners.delete(listener);
  }

  /** Best name the roster has for a node number. */
  nameOf(num: number): string {
    const node = this.#nodes.get(num);
    return node?.longName ?? node?.shortName ?? node?.id ?? `!${num.toString(16).padStart(8, '0')}`;
  }

  canSendOn(channelName: string): boolean {
    return (
      this.#status.connected &&
      this.#config.gatewayNode !== null &&
      this.#channelIndexes.has(channelName)
    );
  }

  summary(): MeshSummary {
    this.#pruneNodes();
    const home = this.#config.channel;
    const others = [...this.#channelsSeen].filter((name) => name !== home).sort();
    const channels = [...others, home];
    return {
      status: this.status,
      channel: home,
      gatewayNode: this.#config.gatewayNode,
      channels,
      sendable: channels.filter((name) => this.canSendOn(name)),
      messages: [...this.#messages.values()].flat().sort((a, b) => a.timestamp - b.timestamp),
      nodes: [...this.#nodes.values()].sort((a, b) => b.lastHeard - a.lastHeard),
    };
  }

  /**
   * Publish a text message for the gateway to transmit on the given channel
   * (default: the home channel). The firmware requires `from` to be the
   * gateway's own node number and silently drops anything else - and it also
   * silently drops channels without downlink enabled in its device config.
   */
  send(text: string, channelName: string = this.#config.channel): void {
    const { gatewayNode } = this.#config;
    const channelIndex = this.#channelIndexes.get(channelName);
    const client = this.#client;
    if (!client || !this.#status.connected || gatewayNode === null || channelIndex === undefined) {
      throw new Error('mesh send is not available');
    }
    client.publish(
      this.#downlinkTopic,
      JSON.stringify({ from: gatewayNode, type: 'sendtext', payload: text, channel: channelIndex }),
    );
    // Show it at once, as pending: the gateway's echo of its own transmission
    // (see ingest) is what upgrades it to confirmed.
    const message: MeshMessage = {
      id: this.#syntheticId--,
      from: 0,
      to: BROADCAST,
      channel: channelIndex,
      channelName,
      text,
      timestamp: nowSeconds(),
      viaDashboard: true,
      delivery: 'pending',
    };
    this.#pushMessage(message);
    const timer = setTimeout(() => {
      this.#confirmTimers.delete(timer);
      if (message.delivery !== 'pending') return;
      message.delivery = 'unconfirmed';
      this.#scheduleSave();
      this.#emit();
    }, CONFIRM_WINDOW_S * 1000);
    timer.unref();
    this.#confirmTimers.add(timer);
  }

  /** One broker frame. Public so tests can feed frames without a broker. */
  ingest(topic: string, payload: Buffer): void {
    if (topic.startsWith(this.#statPrefix)) {
      const state = payload.toString().trim().toLowerCase();
      if (state === 'online' || state === 'offline') {
        this.#setStatus({ gatewayOnline: state === 'online' });
      }
      return;
    }
    if (!topic.startsWith(this.#jsonPrefix)) return;

    let envelope: Envelope;
    try {
      envelope = JSON.parse(payload.toString()) as Envelope;
    } catch {
      this.#log(`Ignoring unparseable mesh frame on ${topic}`);
      return;
    }
    if (envelope === null || typeof envelope !== 'object' || typeof envelope.from !== 'number') return;

    // Topic shape: <root>/2/json/<channelname>/<!gatewayid>
    const [channelName = '', uplinkedBy = ''] = topic.slice(this.#jsonPrefix.length).split('/');
    const timestamp = this.#stamp(envelope);

    // The downlink topic sits under the json prefix too (`.../json/mqtt/`), so
    // our own publishes echo back with 'mqtt' (or nothing) as the "channel".
    const realChannel = channelName.length > 0 && channelName !== 'mqtt';
    if (realChannel) {
      this.#channelsSeen.add(channelName);
      // Envelopes carry the gateway's numeric index for the channel they rode
      // in on - remember it so sends can target this channel too.
      const index = numberOr(envelope.channel, null);
      if (index !== null) this.#channelIndexes.set(channelName, index);
      if (this.#gatewayId === null || uplinkedBy.toLowerCase() === this.#gatewayId) {
        this.#status = { ...this.#status, lastUplink: nowSeconds() };
      }
    }

    this.#upsertNode(envelope, timestamp);

    if (envelope.type === 'text' && realChannel) {
      const text = stringOrNull(envelope.payload?.['text']);
      if (text === null) return;
      const packetId = numberOr(envelope.id, 0);
      if (packetId !== 0) {
        if (this.#seenIds.has(packetId)) {
          this.#emit(); // the node table still got its lastHeard bump
          return;
        }
        this.#seenIds.add(packetId);
        this.#seenOrder.push(packetId);
        if (this.#seenOrder.length > 200) {
          const oldest = this.#seenOrder.shift();
          if (oldest !== undefined) this.#seenIds.delete(oldest);
        }
      }
      // Firmware 2.7.26 echoes the gateway's OWN transmissions back onto the
      // JSON uplink (observed live; the docs say it never does). A send from
      // here is already in the buffer, so the radio's copy is not a new
      // message - it is the proof the radio took the downlink.
      if (envelope.from === this.#config.gatewayNode) {
        const now = nowSeconds();
        const sent = (this.#messages.get(channelName) ?? []).find(
          (m) =>
            m.viaDashboard &&
            m.delivery !== 'confirmed' &&
            m.text === text &&
            now - m.timestamp < CONFIRM_MATCH_S,
        );
        if (sent) {
          sent.delivery = 'confirmed';
          this.#scheduleSave();
          this.#emit();
          return;
        }
      }
      const message: MeshMessage = {
        // Id-less packets still need a unique key in the feed.
        id: packetId !== 0 ? packetId : this.#syntheticId--,
        from: envelope.from,
        to: numberOr(envelope.to, BROADCAST),
        channel: numberOr(envelope.channel, 0),
        channelName,
        text,
        timestamp,
        viaDashboard: false,
        delivery: null,
      };
      this.#pushMessage(message);
      const sender = this.nameOf(message.from);
      for (const listener of this.#textListeners) {
        try {
          listener(message, sender);
        } catch (error) {
          this.#log('A mesh text listener threw', error);
        }
      }
      return;
    }
    this.#emit();
  }

  /**
   * The envelope's timestamp is the gateway's receive clock (0 before it has
   * time sync). Trust it while it agrees with ours; a gateway whose clock is
   * wrong would otherwise sort its traffic into the past or future and make
   * every node look long gone.
   */
  #stamp(envelope: Envelope): number {
    const now = nowSeconds();
    const stamped = numberOr(envelope.timestamp, 0);
    return Math.abs(stamped - now) <= CLOCK_TOLERANCE_S ? stamped : now;
  }

  #upsertNode(envelope: Envelope, timestamp: number): void {
    const from = envelope.from as number;
    const node: MeshNode = this.#nodes.get(from) ?? blankNode(from);

    node.lastHeard = Math.max(node.lastHeard, timestamp);
    node.snr = numberOr(envelope.snr, node.snr);
    node.rssi = numberOr(envelope.rssi, node.rssi);
    node.hopsAway = numberOr(envelope.hops_away, node.hopsAway);

    const payload = envelope.payload ?? {};
    if (envelope.type === 'nodeinfo') {
      node.id = stringOrNull(payload['id']) ?? node.id;
      node.longName = stringOrNull(payload['longname']) ?? node.longName;
      node.shortName = stringOrNull(payload['shortname']) ?? node.shortName;
    } else if (envelope.type === 'telemetry') {
      // Device and environment metrics arrive as separate packets of the same
      // type; each carries only its own fields, so neither clears the other.
      node.batteryLevel = numberOr(payload['battery_level'], node.batteryLevel);
      node.voltage = numberOr(payload['voltage'], node.voltage);
      node.temperature = numberOr(payload['temperature'], node.temperature);
      node.relativeHumidity = numberOr(payload['relative_humidity'], node.relativeHumidity);
    } else if (envelope.type === 'position') {
      const lat = numberOr(payload['latitude_i'], null);
      const lon = numberOr(payload['longitude_i'], null);
      // 0,0 is "no fix", not a node in the Gulf of Guinea.
      if (lat !== null && lon !== null && (lat !== 0 || lon !== 0)) {
        node.latitude = lat / 1e7;
        node.longitude = lon / 1e7;
        node.altitude = numberOr(payload['altitude'], node.altitude);
      }
    }

    this.#nodes.set(from, node);
    this.#scheduleSave();
  }

  /** Drop nodes silent past the TTL, then the quietest beyond the cap. The gateway always stays. */
  #pruneNodes(): void {
    const keep = this.#config.gatewayNode;
    const cutoff = nowSeconds() - NODE_TTL_S;
    for (const [num, node] of this.#nodes) {
      if (num !== keep && node.lastHeard < cutoff) this.#nodes.delete(num);
    }
    if (this.#nodes.size <= NODE_CAP) return;
    const quietest = [...this.#nodes.values()]
      .filter((node) => node.num !== keep)
      .sort((a, b) => a.lastHeard - b.lastHeard);
    for (const node of quietest.slice(0, this.#nodes.size - NODE_CAP)) this.#nodes.delete(node.num);
  }

  #pushMessage(message: MeshMessage): void {
    const buffer = this.#messages.get(message.channelName) ?? [];
    buffer.push(message);
    if (buffer.length > MESSAGE_CAP) buffer.splice(0, buffer.length - MESSAGE_CAP);
    this.#messages.set(message.channelName, buffer);
    this.#scheduleSave();
    this.#emit();
  }

  #load(): void {
    const file = this.#config.stateFile;
    if (!file) return;
    try {
      mkdirSync(dirname(file), { recursive: true });
    } catch {
      /* the first save reports it */
    }
    let state: PersistedState;
    try {
      state = JSON.parse(readFileSync(file, 'utf8')) as PersistedState;
    } catch (error) {
      // No file yet is the normal first boot; anything else is worth a line.
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        this.#log(`Ignoring unreadable mesh state file ${file}`, error);
      }
      return;
    }
    if (state?.version !== STATE_VERSION) return;
    try {
      for (const [name, buffer] of Object.entries(state.messages ?? {})) {
        this.#messages.set(
          name,
          buffer.slice(-MESSAGE_CAP).map((message) => ({
            ...message,
            // Nobody was listening for the echo across the restart.
            delivery: message.delivery === 'pending' ? 'unconfirmed' : (message.delivery ?? null),
          })),
        );
      }
      for (const node of state.nodes ?? []) {
        if (typeof node?.num === 'number') this.#nodes.set(node.num, { ...blankNode(node.num), ...node });
      }
      for (const [name, index] of state.channelIndexes ?? []) this.#channelIndexes.set(name, index);
      for (const name of state.channelsSeen ?? []) this.#channelsSeen.add(name);
      this.#seenOrder = (state.seenOrder ?? []).slice(-200);
      this.#seenIds = new Set(this.#seenOrder);
      this.#syntheticId = Math.min(-1, numberOr(state.syntheticId, -1));
      this.#status = { ...this.#status, lastUplink: numberOr(state.lastUplink, null) };
      this.#pruneNodes();
    } catch (error) {
      this.#log(`Ignoring malformed mesh state file ${file}`, error);
    }
  }

  #serialize(): string {
    this.#pruneNodes();
    const state: PersistedState = {
      version: STATE_VERSION,
      messages: Object.fromEntries(this.#messages),
      nodes: [...this.#nodes.values()],
      channelIndexes: [...this.#channelIndexes],
      channelsSeen: [...this.#channelsSeen],
      seenOrder: this.#seenOrder,
      syntheticId: this.#syntheticId,
      lastUplink: this.#status.lastUplink,
    };
    return JSON.stringify(state);
  }

  /** Telemetry arrives constantly; write at most once per SAVE_DEBOUNCE_MS. */
  #scheduleSave(): void {
    const file = this.#config.stateFile;
    if (!file || this.#saveTimer) return;
    this.#saveTimer = setTimeout(() => {
      this.#saveTimer = null;
      // Write-then-rename so a crash mid-write cannot leave half a file.
      const tmp = `${file}.tmp`;
      writeFile(tmp, this.#serialize())
        .then(() => rename(tmp, file))
        .catch((error: unknown) => this.#log(`Could not save mesh state to ${file}`, error));
    }, SAVE_DEBOUNCE_MS);
    this.#saveTimer.unref();
  }

  /** Synchronous flush for shutdown - the process exits right after. */
  #saveNow(): void {
    const file = this.#config.stateFile;
    if (!file) return;
    try {
      const tmp = `${file}.tmp`;
      writeFileSync(tmp, this.#serialize());
      renameSync(tmp, file);
    } catch (error) {
      this.#log(`Could not save mesh state to ${file}`, error);
    }
  }

  #setStatus(patch: Partial<MeshStatus>): void {
    this.#status = { ...this.#status, ...patch };
    this.#emit();
  }

  #emit(): void {
    for (const listener of this.#listeners) {
      try {
        listener();
      } catch (error) {
        this.#log('A mesh listener threw', error);
      }
    }
  }
}
