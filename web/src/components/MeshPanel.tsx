import { useEffect, useRef, useState, type FormEvent } from 'react';
import { sendMeshText } from '../api';
import { formatEventTime, formatRelative } from '../format';
import type { MeshMessage, MeshNode, MeshSummary } from '../types';
import { Collapsible } from './Collapsible';
import { MeshMap, distanceKm, hasFix } from './MeshMap';
import { Panel } from './Panel';

interface MeshPanelProps {
  title: string;
  mesh: MeshSummary | null;
  maxMessages?: number;
}

/** Bytes, not chars - the server enforces the same bound on the LoRa payload. */
const TEXT_MAX_BYTES = 200;
/** The counter stays out of the way until the limit is in sight. */
const COUNTER_FROM_BYTES = 140;
const BROADCAST = 4_294_967_295;
/** With no stat frame, a gateway that uplinked this recently still reads as up. */
const UPLINK_FRESH_S = 15 * 60;
const SEEN_KEY = 'mesh-seen';

const encoder = new TextEncoder();

/** Per-channel "read up to" timestamps (epoch seconds), kept per browser. */
type Seen = Record<string, number>;

function loadSeen(): Seen | null {
  try {
    const raw = localStorage.getItem(SEEN_KEY);
    const parsed: unknown = raw ? JSON.parse(raw) : null;
    return parsed !== null && typeof parsed === 'object' ? (parsed as Seen) : null;
  } catch {
    return null;
  }
}

function saveSeen(seen: Seen): void {
  try {
    localStorage.setItem(SEEN_KEY, JSON.stringify(seen));
  } catch {
    /* private mode: badges simply reset each load */
  }
}

function nodeLabel(node: MeshNode): string {
  return node.longName ?? node.shortName ?? node.id ?? `#${node.num}`;
}

function nameFor(message: MeshMessage, nodes: Map<number, MeshNode>): string {
  if (message.viaDashboard) return 'Dashboard';
  const node = nodes.get(message.from);
  return node?.shortName ?? node?.longName ?? node?.id ?? `#${message.from}`;
}

/** Meshtastic reports Celsius; show what the viewer's locale reads. */
function formatTemperature(celsius: number): string {
  const fahrenheit = typeof navigator !== 'undefined' && navigator.language === 'en-US';
  return fahrenheit ? `${Math.round((celsius * 9) / 5 + 32)}°F` : `${Math.round(celsius)}°C`;
}

function nodeMeta(node: MeshNode, home: MeshNode | undefined): string {
  const parts: string[] = [];
  // The firmware reports 101 for "on external power".
  if (node.batteryLevel !== null) parts.push(node.batteryLevel > 100 ? 'powered' : `${Math.round(node.batteryLevel)}%`);
  if (node.snr !== null) parts.push(`${node.snr.toFixed(1)} dB`);
  if (node.hopsAway !== null) parts.push(node.hopsAway === 0 ? 'direct' : `${node.hopsAway} hop${node.hopsAway === 1 ? '' : 's'}`);
  if (node.temperature !== null) parts.push(formatTemperature(node.temperature));
  const km = home && home.num !== node.num ? distanceKm(home, node) : null;
  if (km !== null) parts.push(`${km >= 10 ? Math.round(km) : Number(km.toFixed(1))} km`);
  return parts.join(' · ');
}

/** The long tail the row has no room for, on hover. */
function nodeDetail(node: MeshNode): string {
  const parts: string[] = [];
  if (node.id) parts.push(node.id);
  if (node.voltage !== null) parts.push(`${node.voltage.toFixed(2)} V`);
  if (node.rssi !== null) parts.push(`RSSI ${node.rssi} dBm`);
  if (node.relativeHumidity !== null) parts.push(`${Math.round(node.relativeHumidity)}% RH`);
  if (node.altitude !== null) parts.push(`${Math.round(node.altitude)} m`);
  return parts.join(' · ');
}

function lastHeard(node: MeshNode): string {
  return node.lastHeard > 0 ? formatRelative(new Date(node.lastHeard * 1000).toISOString()) : '';
}

const DELIVERY_LABEL = {
  pending: 'sending…',
  confirmed: '✓ sent',
  unconfirmed: 'not confirmed',
} as const;

const DELIVERY_HINT = {
  pending: 'Waiting for the gateway to transmit',
  confirmed: 'The gateway transmitted this over LoRa',
  unconfirmed:
    'The gateway never echoed this back - it may not have transmitted (is downlink enabled on this channel?)',
} as const;

export function MeshPanel({ title, mesh, maxMessages = 20 }: MeshPanelProps) {
  const [draft, setDraft] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // null = "no choice made": follow the server's first tab (the public channel
  // when one has traffic) until the user picks one themselves.
  const [picked, setPicked] = useState<string | null>(null);
  // null = nothing loaded/decided yet; see the first-snapshot effect below.
  const [seen, setSeen] = useState<Seen | null>(null);
  const feedRef = useRef<HTMLUListElement>(null);
  // One selection shared by the roster and the map: picking a node in either
  // highlights it in both, and opens the other's fold so the highlight shows.
  const [selected, setSelected] = useState<number | null>(null);
  const [nodesOpen, setNodesOpen] = useState(false);
  const [mapOpen, setMapOpen] = useState(false);
  const rowRefs = useRef(new Map<number, HTMLLIElement>());

  const channels = mesh?.channels ?? [];
  const active = picked !== null && channels.includes(picked) ? picked : channels[0] ?? '';
  const allMessages = mesh?.messages ?? [];
  const messages = allMessages.filter((message) => message.channelName === active).slice(-maxMessages);
  const newestActive = messages.length > 0 ? messages[messages.length - 1]!.timestamp : 0;
  const ready = mesh !== null;
  const home = mesh?.channel ?? '';

  // First snapshot: restore the read marks. A browser that has never seen the
  // panel starts with everything read - fifty old messages are not news. And
  // if the home channel has unread traffic, open on it instead of the public
  // tab: that is the message someone meant for this house.
  useEffect(() => {
    if (!ready || seen !== null) return;
    const stored = loadSeen();
    if (stored === null) {
      const fresh: Seen = {};
      for (const message of allMessages) {
        fresh[message.channelName] = Math.max(fresh[message.channelName] ?? 0, message.timestamp);
      }
      setSeen(fresh);
      saveSeen(fresh);
      return;
    }
    setSeen(stored);
    const homeUnread = allMessages.some(
      (message) => message.channelName === home && !message.viaDashboard && message.timestamp > (stored[home] ?? 0),
    );
    if (homeUnread) setPicked(home);
    // Deliberately keyed on `ready` alone: runs once, when the first snapshot lands.
  }, [ready]);

  // Whatever is on screen is read.
  useEffect(() => {
    if (seen === null || active === '' || newestActive <= (seen[active] ?? 0)) return;
    const next = { ...seen, [active]: newestActive };
    setSeen(next);
    saveSeen(next);
  }, [seen, active, newestActive]);

  // Keep the feed pinned to the newest message; it reads bottom-up like chat.
  useEffect(() => {
    const feed = feedRef.current;
    if (feed) feed.scrollTop = feed.scrollHeight;
  }, [messages.length, active]);

  // A node picked on the map may be far down the roster; bring its row into
  // view once the fold has had time to open.
  useEffect(() => {
    if (selected === null) return;
    const timer = setTimeout(() => {
      rowRefs.current.get(selected)?.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
    }, 320);
    return () => clearTimeout(timer);
  }, [selected]);

  if (!mesh) {
    return (
      <Panel title={title} aside="not configured">
        <p className="empty">
          Set MESH_MQTT_URL and MESH_CHANNEL in <code>.env</code> and restart to switch this panel on.
        </p>
      </Panel>
    );
  }

  const { status, channel } = mesh;
  const nodes = new Map(mesh.nodes.map((node) => [node.num, node]));
  const homeNode = mesh.gatewayNode !== null ? nodes.get(mesh.gatewayNode) : undefined;
  const positioned = mesh.nodes.filter(hasFix).length;
  // Sendable = the server knows this channel's TX index (learned from uplink
  // traffic, or configured for the home channel) and has a gateway node.
  const canSendHere = mesh.sendable.includes(active);

  const pickFromRoster = (node: MeshNode): void => {
    const next = selected === node.num ? null : node.num;
    setSelected(next);
    if (next !== null && hasFix(node)) setMapOpen(true);
  };
  const pickFromMap = (num: number): void => {
    setSelected(num);
    setNodesOpen(true);
  };

  const unread = (name: string): number =>
    seen === null || name === active
      ? 0
      : allMessages.filter(
          (message) => message.channelName === name && !message.viaDashboard && message.timestamp > (seen[name] ?? 0),
        ).length;

  const draftBytes = encoder.encode(draft.trim()).length;
  const tooLong = draftBytes > TEXT_MAX_BYTES;

  const submit = async (event: FormEvent): Promise<void> => {
    event.preventDefault();
    const text = draft.trim();
    if (text.length === 0 || busy || tooLong) return;
    setBusy(true);
    setError(null);
    try {
      await sendMeshText(text, active);
      // 202 means the broker took it; the message and its delivery state ride the stream.
      setDraft('');
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy(false);
    }
  };

  // The stat frame is the gateway's own word, but a broker restart wipes it;
  // until it is republished, recent uplink traffic is proof enough.
  const uplinkAge = status.lastUplink !== null ? Date.now() / 1000 - status.lastUplink : null;
  const uplinkFresh = uplinkAge !== null && uplinkAge < UPLINK_FRESH_S;
  const gatewayState =
    status.gatewayOnline === false ? 'down' : status.gatewayOnline || uplinkFresh ? 'up' : 'unknown';
  const lastUplinkText =
    status.lastUplink !== null
      ? `last uplink ${formatRelative(new Date(status.lastUplink * 1000).toISOString())}`
      : 'no uplink heard yet';
  const gatewayHint =
    status.gatewayOnline === null
      ? `No status frame from the gateway (a broker restart clears it) - ${lastUplinkText}`
      : `Gateway reports ${status.gatewayOnline ? 'online' : 'offline'} - ${lastUplinkText}`;

  return (
    <Panel
      title={title}
      aside={
        <span className="checks">
          <span className="checks__item" title={status.lastError ?? undefined}>
            <span className={status.connected ? 'dot dot--up' : 'dot dot--down'} aria-hidden="true" />
            broker
          </span>
          <span className="checks__item" title={gatewayHint}>
            <span className={`dot dot--${gatewayState}`} aria-hidden="true" />
            gateway
          </span>
        </span>
      }
    >
      {channels.length > 1 ? (
        <div className="mesh__tabs" role="tablist" aria-label="Mesh channels">
          {channels.map((name) => {
            const count = unread(name);
            return (
              <button
                key={name}
                type="button"
                role="tab"
                aria-selected={name === active}
                className={name === active ? 'mesh__tab mesh__tab--active' : 'mesh__tab'}
                onClick={() => setPicked(name)}
              >
                {name}
                {count > 0 ? (
                  <span className="mesh__tab-badge" aria-label={`${count} unread`}>
                    {count}
                  </span>
                ) : null}
              </button>
            );
          })}
        </div>
      ) : null}

      {messages.length === 0 ? (
        <p className="empty">
          Nothing heard on <code>{active}</code> yet. Messages appear here as nodes talk.
        </p>
      ) : (
        <ul className="mesh__feed" ref={feedRef}>
          {messages.map((message) => {
            const direct = message.to !== BROADCAST;
            const recipient = nodes.get(message.to);
            return (
              <li
                key={message.id}
                className={message.viaDashboard ? 'mesh__msg mesh__msg--self' : 'mesh__msg'}
              >
                <span className="mesh__msg-meta">
                  <span className="mesh__msg-sender">{nameFor(message, nodes)}</span>
                  {direct ? (
                    <span className="mesh__msg-dm" title="Direct message, not a channel broadcast">
                      DM → {recipient ? nodeLabel(recipient) : `#${message.to}`}
                    </span>
                  ) : null}
                  <span className="mesh__msg-time">{formatEventTime(message.timestamp)}</span>
                  {message.delivery ? (
                    <span
                      className={`mesh__msg-state mesh__msg-state--${message.delivery}`}
                      title={DELIVERY_HINT[message.delivery]}
                    >
                      {DELIVERY_LABEL[message.delivery]}
                    </span>
                  ) : null}
                </span>
                <span className="mesh__msg-text">{message.text}</span>
              </li>
            );
          })}
        </ul>
      )}

      {canSendHere ? (
        <form className="mesh__send" onSubmit={(event) => void submit(event)}>
          <input
            type="text"
            value={draft}
            placeholder={`Message ${active}`}
            disabled={busy}
            onChange={(event) => setDraft(event.target.value)}
            aria-label={`Message the ${active} channel`}
            aria-invalid={tooLong}
          />
          {draftBytes >= COUNTER_FROM_BYTES ? (
            <span
              className={tooLong ? 'mesh__count mesh__count--over' : 'mesh__count'}
              title="LoRa payload limit, in bytes - emoji and accents cost more than one"
            >
              {draftBytes}/{TEXT_MAX_BYTES}
            </span>
          ) : null}
          <button type="submit" className="toggle" disabled={busy || tooLong || draft.trim().length === 0}>
            {busy ? 'Sending…' : 'Send'}
          </button>
        </form>
      ) : null}
      {error ? <p className="empty text-alert">{error}</p> : null}
      {active === channel && !canSendHere && status.connected ? (
        <p className="empty">
          Read-only: set MESH_GATEWAY_NODE and MESH_CHANNEL_INDEX in <code>.env</code> to enable sending.
        </p>
      ) : null}

      {mesh.nodes.length > 0 ? (
        <Collapsible
          label={`${mesh.nodes.length} ${mesh.nodes.length === 1 ? 'node' : 'nodes'}`}
          open={nodesOpen}
          onOpenChange={setNodesOpen}
        >
          <ul className="rows rows--tight mesh__nodes">
            {mesh.nodes.map((node) => (
              <li
                key={node.num}
                ref={(element) => {
                  if (element) rowRefs.current.set(node.num, element);
                  else rowRefs.current.delete(node.num);
                }}
                className={node.num === selected ? 'row mesh__node mesh__node--selected' : 'row mesh__node'}
                title={nodeDetail(node) || undefined}
                role="button"
                tabIndex={0}
                aria-pressed={node.num === selected}
                onClick={() => pickFromRoster(node)}
                onKeyDown={(event) => {
                  if (event.key === 'Enter' || event.key === ' ') {
                    event.preventDefault();
                    pickFromRoster(node);
                  }
                }}
              >
                <span className="row__label">
                  {nodeLabel(node)}
                  {node.num === mesh.gatewayNode ? <span className="badge">gateway</span> : null}
                  {hasFix(node) ? (
                    <span className="mesh__node-pin" title="On the map" aria-label="on the map">
                      ◎
                    </span>
                  ) : null}
                </span>
                <span className="row__value">{nodeMeta(node, homeNode) || '—'}</span>
                <span className="row__meta">{lastHeard(node)}</span>
              </li>
            ))}
          </ul>
        </Collapsible>
      ) : null}

      {positioned >= 1 ? (
        <Collapsible label={`map · ${positioned} positioned`} open={mapOpen} onOpenChange={setMapOpen}>
          <MeshMap
            nodes={mesh.nodes}
            homeNode={mesh.gatewayNode}
            selected={selected}
            onSelect={pickFromMap}
            visible={mapOpen}
          />
        </Collapsible>
      ) : null}
    </Panel>
  );
}
