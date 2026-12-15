import type { MeshNode } from '../types';

interface MeshMapProps {
  nodes: MeshNode[];
  /** Node number to centre on (the gateway); the centroid stands in when it has no fix. */
  homeNode: number | null;
}

type Positioned = MeshNode & { latitude: number; longitude: number };

const SIZE = 320;
const CENTER = SIZE / 2;
/** Outer ring radius in px; the margin outside it holds the labels. */
const RADIUS = 128;
const KM_PER_DEG = 111.32;

export function hasFix(node: MeshNode): node is Positioned {
  return node.latitude !== null && node.longitude !== null;
}

/** East/north offset in km. Flat-earth is exact enough at LoRa ranges. */
function offsetKm(from: { latitude: number; longitude: number }, to: Positioned): { x: number; y: number } {
  return {
    x: (to.longitude - from.longitude) * KM_PER_DEG * Math.cos((from.latitude * Math.PI) / 180),
    y: (to.latitude - from.latitude) * KM_PER_DEG,
  };
}

export function distanceKm(from: MeshNode, to: MeshNode): number | null {
  if (!hasFix(from) || !hasFix(to)) return null;
  const { x, y } = offsetKm(from, to);
  return Math.hypot(x, y);
}

/** Smallest 1/2/5 x 10^n at or above the value, so ring labels read as round numbers. */
function niceCeil(value: number): number {
  const magnitude = 10 ** Math.floor(Math.log10(value));
  for (const step of [1, 2, 5, 10]) {
    if (step * magnitude >= value) return step * magnitude;
  }
  return 10 * magnitude;
}

function label(node: MeshNode): string {
  return node.shortName ?? node.longName ?? node.id ?? `#${node.num}`;
}

function formatKm(km: number): string {
  return km >= 10 ? `${Math.round(km)} km` : `${Number(km.toFixed(1))} km`;
}

/**
 * Where the mesh physically is: a north-up range plot of every node that has
 * reported a position, centred on the gateway. No map tiles on purpose - the
 * question it answers is "how far and which way", and it has to work with no
 * internet and no extra dependency.
 */
export function MeshMap({ nodes, homeNode }: MeshMapProps) {
  const positioned = nodes.filter(hasFix);
  if (positioned.length === 0) return null;

  const home = positioned.find((node) => node.num === homeNode);
  const origin = home ?? {
    latitude: positioned.reduce((sum, node) => sum + node.latitude, 0) / positioned.length,
    longitude: positioned.reduce((sum, node) => sum + node.longitude, 0) / positioned.length,
  };

  const points = positioned.map((node) => ({ node, ...offsetKm(origin, node) }));
  const farthest = Math.max(...points.map((point) => Math.hypot(point.x, point.y)));
  // Everything within 50 m still needs a ring to sit inside.
  const range = niceCeil(Math.max(farthest, 0.05));
  const scale = RADIUS / range;

  return (
    <svg
      className="mesh__map"
      viewBox={`0 0 ${SIZE} ${SIZE}`}
      role="img"
      aria-label={`Positions of ${positioned.length} mesh nodes within ${formatKm(range)}`}
    >
      <circle className="mesh__map-ring" cx={CENTER} cy={CENTER} r={RADIUS} />
      <circle className="mesh__map-ring" cx={CENTER} cy={CENTER} r={RADIUS / 2} />
      <line className="mesh__map-axis" x1={CENTER} y1={CENTER - RADIUS} x2={CENTER} y2={CENTER + RADIUS} />
      <line className="mesh__map-axis" x1={CENTER - RADIUS} y1={CENTER} x2={CENTER + RADIUS} y2={CENTER} />
      <text className="mesh__map-scale" x={CENTER} y={CENTER - RADIUS - 6} textAnchor="middle">
        N
      </text>
      <text className="mesh__map-scale" x={CENTER + 4} y={CENTER - RADIUS + 12}>
        {formatKm(range)}
      </text>
      <text className="mesh__map-scale" x={CENTER + 4} y={CENTER - RADIUS / 2 + 12}>
        {formatKm(range / 2)}
      </text>
      {points.map(({ node, x, y }) => {
        const cx = CENTER + x * scale;
        const cy = CENTER - y * scale;
        const isHome = node.num === homeNode;
        // Labels flip to the left of dots on the right half so they stay in frame.
        const leftSide = cx > CENTER + RADIUS / 2;
        return (
          <g key={node.num} className={isHome ? 'mesh__map-node mesh__map-node--home' : 'mesh__map-node'}>
            <title>{`${node.longName ?? label(node)} · ${formatKm(Math.hypot(x, y))}`}</title>
            <circle cx={cx} cy={cy} r={isHome ? 5 : 4} />
            <text x={leftSide ? cx - 8 : cx + 8} y={cy + 4} textAnchor={leftSide ? 'end' : 'start'}>
              {label(node)}
            </text>
          </g>
        );
      })}
    </svg>
  );
}
