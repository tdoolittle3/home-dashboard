import L from 'leaflet';
import 'leaflet/dist/leaflet.css';
import { useEffect, useRef } from 'react';
import type { MeshNode } from '../types';

interface MeshMapProps {
  nodes: MeshNode[];
  /** The gateway's node number; drawn in the accent colour. */
  homeNode: number | null;
  /** Node highlighted in the roster, or null. */
  selected: number | null;
  onSelect: (num: number) => void;
  /** False while the fold holding the map is closed - Leaflet must re-measure when it opens. */
  visible: boolean;
}

type Positioned = MeshNode & { latitude: number; longitude: number };

const KM_PER_DEG = 111.32;
const TILE_URL = 'https://tile.openstreetmap.org/{z}/{x}/{y}.png';
const ATTRIBUTION = '&copy; <a href="https://www.openstreetmap.org/copyright" target="_blank" rel="noreferrer">OpenStreetMap</a> contributors';

export function hasFix(node: MeshNode): node is Positioned {
  return node.latitude !== null && node.longitude !== null;
}

/** Straight-line km. Flat-earth is exact enough at LoRa ranges. */
export function distanceKm(from: MeshNode, to: MeshNode): number | null {
  if (!hasFix(from) || !hasFix(to)) return null;
  const x = (to.longitude - from.longitude) * KM_PER_DEG * Math.cos((from.latitude * Math.PI) / 180);
  const y = (to.latitude - from.latitude) * KM_PER_DEG;
  return Math.hypot(x, y);
}

function label(node: MeshNode): string {
  return node.shortName ?? node.longName ?? node.id ?? `#${node.num}`;
}

function markerStyle(isHome: boolean, isSelected: boolean): L.CircleMarkerOptions {
  return {
    radius: isSelected ? 10 : isHome ? 7 : 6,
    weight: isSelected ? 4 : 2,
    color: isSelected ? '#ffd479' : '#0e1015',
    fillColor: isHome ? '#5aa9e6' : '#eef0f4',
    fillOpacity: 1,
  };
}

/**
 * Where the mesh physically is: every node that has reported a position, on
 * OpenStreetMap. Selection is shared with the roster - tapping a marker
 * highlights its row, tapping a row highlights its marker and pans to it.
 *
 * Leaflet owns its DOM, so React only hands it a container and then syncs
 * markers imperatively. Tiles come straight from openstreetmap.org; with no
 * internet the markers still plot on a blank background.
 */
export function MeshMap({ nodes, homeNode, selected, onSelect, visible }: MeshMapProps) {
  const containerRef = useRef<HTMLDivElement>(null);
  const mapRef = useRef<L.Map | null>(null);
  const markersRef = useRef(new Map<number, L.CircleMarker>());
  /** The set of plotted nodes the view was last fitted to; a new arrival refits, a moving node does not. */
  const fittedRef = useRef('');
  const onSelectRef = useRef(onSelect);
  onSelectRef.current = onSelect;

  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;
    const map = L.map(container, { zoomControl: true, attributionControl: true, scrollWheelZoom: false });
    L.tileLayer(TILE_URL, { maxZoom: 18, attribution: ATTRIBUTION }).addTo(map);
    map.setView([0, 0], 2);
    mapRef.current = map;
    const markers = markersRef.current;
    return () => {
      map.remove();
      mapRef.current = null;
      markers.clear();
      fittedRef.current = '';
    };
  }, []);

  // A map built inside a closed fold measured itself at the wrong size.
  useEffect(() => {
    const map = mapRef.current;
    if (!map || !visible) return;
    const timer = setTimeout(() => map.invalidateSize(), 320);
    return () => clearTimeout(timer);
  }, [visible]);

  useEffect(() => {
    const map = mapRef.current;
    if (!map) return;
    const markers = markersRef.current;
    const positioned = nodes.filter(hasFix);
    const present = new Set(positioned.map((node) => node.num));

    for (const [num, marker] of markers) {
      if (!present.has(num)) {
        marker.remove();
        markers.delete(num);
      }
    }
    for (const node of positioned) {
      const at: L.LatLngTuple = [node.latitude, node.longitude];
      const style = markerStyle(node.num === homeNode, node.num === selected);
      let marker = markers.get(node.num);
      if (!marker) {
        marker = L.circleMarker(at, style).addTo(map);
        marker.bindTooltip(label(node), { permanent: true, direction: 'right', offset: [8, 0], className: 'mesh__map-label' });
        const num = node.num;
        marker.on('click', () => onSelectRef.current(num));
        markers.set(node.num, marker);
      } else {
        marker.setLatLng(at);
        marker.setStyle(style);
        marker.setRadius(style.radius ?? 6);
        marker.setTooltipContent(label(node));
      }
      if (node.num === selected) marker.bringToFront();
    }

    const key = [...present].sort().join(',');
    if (key !== fittedRef.current && positioned.length > 0) {
      fittedRef.current = key;
      const bounds = L.latLngBounds(positioned.map((node) => [node.latitude, node.longitude] as L.LatLngTuple));
      map.fitBounds(bounds.pad(0.25), { maxZoom: 14, animate: false });
    }
  }, [nodes, homeNode, selected]);

  // Bring a row's node into view - without changing zoom if it is already on screen.
  useEffect(() => {
    const map = mapRef.current;
    const marker = selected !== null ? markersRef.current.get(selected) : undefined;
    if (!map || !marker) return;
    if (!map.getBounds().pad(-0.1).contains(marker.getLatLng())) map.panTo(marker.getLatLng());
  }, [selected]);

  return <div className="mesh__map" ref={containerRef} role="application" aria-label="Map of mesh node positions" />;
}
