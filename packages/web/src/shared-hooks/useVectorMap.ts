import { useEffect, useRef, useState, type RefObject } from 'react';
import type { Map as GlMap, StyleSpecification } from 'maplibre-gl';
import type { Size } from './useElementSize.ts';

export type MapBounds = [number, number, number, number];
export type MapPad = { t: number; r: number; b: number; l: number };

type Options = {
  enabled: boolean;
  style: StyleSpecification;
  bounds: MapBounds;
  pad: MapPad;
  size: Size | null;
  cooperative: boolean;
  onLive?: (live: boolean) => void;
};

const corners = (b: MapBounds): [[number, number], [number, number]] => [[b[0], b[1]], [b[2], b[3]]];
const padding = (p: MapPad) => ({ top: p.t, right: p.r, bottom: p.b, left: p.l });

export function useVectorMap(options: Options): { host: RefObject<HTMLDivElement>; map: GlMap | null } {
  const host = useRef<HTMLDivElement>(null);
  const [map, setMap] = useState<GlMap | null>(null);
  const [, setMoves] = useState(0);
  const latest = useRef(options);
  latest.current = options;
  const followsBounds = useRef(true);
  const { enabled, style, bounds, pad, size } = options;

  useEffect(() => {
    const container = host.current;
    if (!enabled || !container) return;
    const probe = document.createElement('canvas');
    if (!(probe.getContext('webgl2') ?? probe.getContext('webgl'))) return;
    let cancelled = false;
    let created: GlMap | undefined;
    const start = async () => {
      const [{ default: maplibre }] = await Promise.all([import('maplibre-gl'), import('maplibre-gl/dist/maplibre-gl.css')]);
      if (cancelled) return;
      const now = latest.current;
      const made = new maplibre.Map({
        container, style: now.style, bounds: corners(now.bounds), fitBoundsOptions: { padding: padding(now.pad) },
        attributionControl: false, dragRotate: false, pitchWithRotate: false, touchPitch: false, minZoom: 7, maxZoom: 14,
        fadeDuration: 0, cooperativeGestures: now.cooperative,
      });
      created = made;
      made.touchZoomRotate.disableRotation();
      made.keyboard.disableRotation();
      let loaded = false;
      made.on('error', () => {
        // WHY: MapLibre reports a dead tile host as an error before load; removing the map leaves the page's own base sheet showing.
        if (loaded || cancelled) return;
        cancelled = true;
        made.remove();
      });
      made.once('load', () => {
        if (cancelled) return;
        loaded = true;
        setMap(made);
        latest.current.onLive?.(true);
      });
      made.on('move', () => setMoves((n) => n + 1));
      made.on('dragstart', () => { followsBounds.current = false; });
      made.on('zoomstart', (e) => { if ((e as { originalEvent?: unknown }).originalEvent) followsBounds.current = false; });
    };
    void start();
    return () => {
      cancelled = true;
      created?.remove();
      setMap(null);
      latest.current.onLive?.(false);
    };
  }, [enabled]);

  useEffect(() => {
    map?.setStyle(style);
  }, [map, style]);

  useEffect(() => {
    if (!map || !size) return;
    map.resize();
    if (followsBounds.current) map.fitBounds(corners(bounds), { padding: padding(pad), animate: false });
  }, [map, size?.width, size?.height, bounds, pad.t]);

  return { host, map };
}
