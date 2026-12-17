import { Fragment, useMemo, useRef, useState, type KeyboardEvent, type PointerEvent as ReactPointerEvent } from 'react';
import type { FeatureCollection, LineString, MultiPolygon, Point as GeoPoint } from 'geojson';
import type { StyleSpecification } from 'maplibre-gl';
import baseText from './data/sonoma-base.geojson?raw';
import { COUNTY_VIEW, edgeTicks, fitProjection, focusBounds, graticule, mapModel, pathOf, scaleRing, splinePath, type Bounds, type Pad, type Point, type Projection } from './geo.ts';
import { KINDS, type Filter, type Kind, type LonLat, type Scene } from './model.ts';
import { useElementSize } from './shared-hooks/useElementSize.ts';
import { useTweenedRing } from './shared-hooks/useTweenedRing.ts';
import { useVectorMap } from './shared-hooks/useVectorMap.ts';
import type { Theme } from './ui.tsx';

type BaseProps = { kind: string; name?: string; ref?: string; label_at?: LonLat };
const base = JSON.parse(baseText) as FeatureCollection<MultiPolygon | GeoPoint | LineString, BaseProps> & { attribution: string };
const countyRings = base.features.flatMap((f) => (f.geometry.type === 'MultiPolygon' ? f.geometry.coordinates.flat() : [])) as LonLat[][];
const towns = base.features.flatMap((f) => (f.geometry.type === 'Point' ? [{ name: f.properties.name!, at: f.geometry.coordinates as LonLat }] : []));
const roads = base.features.flatMap((f) => (f.geometry.type === 'LineString' ? [{ ref: f.properties.ref!, line: f.geometry.coordinates as LonLat[], labelAt: f.properties.label_at! }] : []));
export const baseAttribution = base.attribution;

const TOWN_LABEL: Record<string, [number, number, 'start' | 'middle' | 'end']> = {
  Healdsburg: [-12, 14, 'end'], Windsor: [-12, 4, 'end'], Sebastopol: [0, 18, 'middle'], 'Santa Rosa': [-6, 94, 'end'],
  'Rohnert Park': [-22, 22, 'end'], Petaluma: [-16, -8, 'end'], Sonoma: [-10, 4, 'end'],
};
const SITE_LABEL: Record<string, [number, number, 1 | -1]> = { A: [-18, 30, -1], B: [20, -4, 1], C: [-18, -6, -1], D: [20, -4, 1], E: [-18, -4, -1] };
const PHONE_WIDTH = 620;
const TILES = 'https://tiles.openfreemap.org/planet';

const PAPER = { land: '#EAE9E1', county: '#FBFAF6', water: '#DCE5EA', road: '#D3C8B2', minor: '#E3DCCB', outline: '#8E8B7E' };
const NIGHT = { land: '#0A0F0D', county: '#0F1613', water: '#0B1A20', road: '#2E3B34', minor: '#1D2823', outline: '#4A5B52' };

function glStyle(theme: Theme): StyleSpecification {
  const c = theme === 'night' ? NIGHT : PAPER;
  return {
    version: 8,
    sources: {
      tiles: { type: 'vector', url: TILES },
      base: { type: 'geojson', data: base },
    },
    layers: [
      { id: 'land', type: 'background', paint: { 'background-color': c.land } },
      { id: 'county', type: 'fill', source: 'base', filter: ['==', ['get', 'kind'], 'county'], paint: { 'fill-color': c.county } },
      { id: 'water', type: 'fill', source: 'tiles', 'source-layer': 'water', paint: { 'fill-color': c.water } },
      { id: 'roads-minor', type: 'line', source: 'tiles', 'source-layer': 'transportation', minzoom: 9.5,
        filter: ['in', ['get', 'class'], ['literal', ['primary', 'secondary']]], paint: { 'line-color': c.minor, 'line-width': 0.7 } },
      { id: 'roads-major', type: 'line', source: 'tiles', 'source-layer': 'transportation',
        filter: ['in', ['get', 'class'], ['literal', ['motorway', 'trunk']]], layout: { 'line-cap': 'round', 'line-join': 'round' },
        paint: { 'line-color': c.road, 'line-width': ['interpolate', ['linear'], ['zoom'], 8, 1.1, 12, 2.2] } },
      { id: 'county-line', type: 'line', source: 'base', filter: ['==', ['get', 'kind'], 'county'],
        paint: { 'line-color': c.outline, 'line-width': 1.1, 'line-dasharray': [8, 3, 1.4, 3, 1.4, 3] } },
    ],
  };
}

function SvgO2({ text }: { text: string }) {
  const parts = text.split('O2');
  return <>{parts.map((part, i) => (i === 0
    ? <Fragment key={i}>{part}</Fragment>
    : <Fragment key={i}>O<tspan dy="2" fontSize="0.74em">2</tspan>{part && <tspan dy="-2">{part}</tspan>}</Fragment>))}</>;
}

const planKeyOf = (scene: Scene) => scene.plan.placements.map((p) => `${p.ref}${p.to}`).join() + '|' + scene.plan.unplaced.map((u) => u.ref).join();

type Props = {
  scene: Scene;
  filter: Filter | null;
  theme: Theme;
  intro: boolean;
  toolsShown: boolean;
  editing: boolean;
  resetKey: number;
  onRing?: (ring: LonLat[]) => void;
  onBase?: (live: boolean) => void;
  staticSize?: { width: number; height: number };
};

type Draft = { base: LonLat[]; resetKey: number; ring: LonLat[] };
type Drag = { kind: 'vertex' | 'move' | 'scale'; index: number; from: LonLat; ring: LonLat[]; centre: Point; reach: number };

export function MapSheet({ scene, filter, theme, intro, toolsShown, editing, resetKey, onRing, onBase, staticSize }: Props) {
  const svgRef = useRef<SVGSVGElement>(null);
  const [wrapRef, size] = useElementSize<HTMLDivElement>(staticSize);
  const [draftState, setDraftState] = useState<Draft | null>(null);
  const planKey = planKeyOf(scene);
  const [introKey] = useState(planKey);
  const drag = useRef<Drag | null>(null);
  const draftRef = useRef<Draft | null>(null);

  const phone = (size?.width ?? 1000) < PHONE_WIDTH;
  const pad: Pad = phone ? { t: toolsShown ? 62 : 26, r: 14, b: 30, l: 14 } : { t: 58, r: 170, b: 44, l: 60 };
  const hazardKey = scene.hazard.buffer.length + ':' + scene.hazard.buffer[0].join();
  const bounds: Bounds = useMemo(() => (phone ? focusBounds(scene) : COUNTY_VIEW), [phone, hazardKey]);
  const style = useMemo(() => glStyle(theme), [theme]);
  const { host: hostRef, map: gl } = useVectorMap({ enabled: !staticSize, style, bounds, pad, size, cooperative: phone, onLive: onBase });
  const current = (d: Draft | null) => (d && d.base === scene.hazard.ring && d.resetKey === resetKey ? d.ring : null);
  const draft = current(draftState);
  const tween = useTweenedRing(scene.hazard.ring, () => draftRef.current?.ring ?? null);

  if (!size) return <div className="map" ref={wrapRef}><div className="gl-host" ref={hostRef} /></div>;

  const { width, height } = size;
  const projection: Projection = gl
    ? {
        project: (at) => { const p = gl.project(at); return [Math.round(p.x * 10) / 10, Math.round(p.y * 10) / 10]; },
        unproject: (at) => { const l = gl.unproject(at); return [l.lng, l.lat]; },
        pxPerKm: Math.abs(gl.project([bounds[0] + 0.1, bounds[1]]).x - gl.project([bounds[0], bounds[1]]).x) / (11.119 * Math.cos((bounds[1] * Math.PI) / 180)),
      }
    : fitProjection(bounds, width, height, pad);
  const inset: Pad = phone ? { t: toolsShown ? 70 : 22, r: 20, b: 46, l: 20 } : { t: 70, r: 26, b: 62, l: 26 };
  const liveRing = draft ?? tween;
  const m = mapModel(scene, projection, width, height, inset, filter, liveRing ?? undefined);
  const first = introKey === planKey;
  const drawIn = intro ? ' in' : '';
  const wait = (introMs: number, laterMs = 0) => ({ animationDelay: `${Math.round(first ? introMs : laterMs)}ms` });

  const west = projection.unproject([0, height]), east = projection.unproject([width, 0]);
  const lines = graticule([west[0], west[1], east[0], east[1]], east[0] - west[0] > 0.25 ? 0.1 : 0.05);

  const scaleKm = [10, 5, 2, 1].find((k) => m.pxPerKm * k <= width * 0.4) ?? 1;
  const scalePx = m.pxPerKm * scaleKm;
  const sx = phone ? 12 : width - 200, sy = phone ? height - (gl ? 30 : 14) : height - 34;

  const local = (e: { clientX: number; clientY: number }): Point => {
    const rect = svgRef.current!.getBoundingClientRect();
    return [e.clientX - rect.left, e.clientY - rect.top];
  };
  const ringNow = () => current(draftRef.current) ?? scene.hazard.ring;
  const show = (ring: LonLat[]) => {
    const next = { base: scene.hazard.ring, resetKey, ring };
    draftRef.current = next;
    setDraftState(next);
  };
  const begin = (e: ReactPointerEvent<SVGElement>, kind: Drag['kind'], index: number) => {
    e.preventDefault();
    e.stopPropagation();
    e.currentTarget.setPointerCapture(e.pointerId);
    const at = local(e);
    const centre: Point = [m.ring.reduce((a, p) => a + p[0], 0) / m.ring.length, m.ring.reduce((a, p) => a + p[1], 0) / m.ring.length];
    drag.current = { kind, index, from: projection.unproject(at), ring: ringNow(), centre, reach: Math.hypot(at[0] - centre[0], at[1] - centre[1]) };
  };
  const moveDrag = (e: ReactPointerEvent<SVGElement>) => {
    const d = drag.current;
    if (!d) return;
    const at = local(e);
    const here = projection.unproject(at);
    let next: LonLat[];
    if (d.kind === 'vertex') next = d.ring.map((p, i) => (i === d.index ? here : p));
    else if (d.kind === 'move') next = d.ring.map((p) => [p[0] + here[0] - d.from[0], p[1] + here[1] - d.from[1]]);
    else next = scaleRing(d.ring, Math.min(3, Math.max(0.3, Math.hypot(at[0] - d.centre[0], at[1] - d.centre[1]) / Math.max(1, d.reach))));
    show(next);
  };
  const endDrag = () => {
    if (!drag.current) return;
    drag.current = null;
    const moved = current(draftRef.current);
    if (moved) onRing?.(moved);
  };
  const nudge = (e: KeyboardEvent<SVGElement>, index: number) => {
    const by: Record<string, LonLat> = { ArrowLeft: [-0.004, 0], ArrowRight: [0.004, 0], ArrowUp: [0, 0.003], ArrowDown: [0, -0.003] };
    const step = by[e.key];
    if (!step) return;
    e.preventDefault();
    const next = ringNow().map((p, i): LonLat => (i === index ? [p[0] + step[0], p[1] + step[1]] : p));
    show(next);
    onRing?.(next);
  };

  const bufferWidth = scene.hazard.bufferMeters / 1000 * m.pxPerKm * 2;
  const ringBox = { r: Math.max(...m.ring.map((p) => p[0])), t: Math.min(...m.ring.map((p) => p[1])) };
  const centreY = (m.box.t + m.box.b) / 2;
  const northEdge = m.buffer
    .map((a, i): [Point, Point] => [a, m.buffer[(i + 1) % m.buffer.length]])
    .filter(([a, z]) => (a[1] + z[1]) / 2 < centreY)
    .sort((p, q) => Math.hypot(q[1][0] - q[0][0], q[1][1] - q[0][1]) - Math.hypot(p[1][0] - p[0][0], p[1][1] - p[0][1]))[0];
  const [labelFrom, labelTo] = northEdge && northEdge[0][0] > northEdge[1][0] ? [northEdge[1], northEdge[0]] : northEdge ?? [];
  const northLabelY = (i: number) => m.box.t - 22 - (m.north.length > 2 ? (i % 2) * 28 : 0);
  let lastEast = -99;

  return (
    <div className="map" ref={wrapRef}>
      <div className="gl-host" ref={hostRef} />
      <svg ref={svgRef} className="ink" viewBox={`0 0 ${width} ${height}`} width={staticSize ? '100%' : width} height={staticSize ? '100%' : height}
        role="img" aria-label="Map of the drill: fire perimeter, warning buffer, shelters and placements">
        <defs>
          <pattern id="hatch" width="6" height="6" patternUnits="userSpaceOnUse" patternTransform="rotate(45)">
            <rect className="hatch-bg" width="6" height="6" /><line className="hatch-ln" x1="0" y1="0" x2="0" y2="6" />
          </pattern>
          <pattern id="dead" width="3" height="3" patternUnits="userSpaceOnUse" patternTransform="rotate(45)"><line className="dead-ln" x1="0" y1="0" x2="0" y2="3" /></pattern>
          <marker id="ah" viewBox="0 0 10 10" refX="7.5" refY="5" markerWidth="4.6" markerHeight="4.6" orient="auto-start-reverse"><path className="mk-div" d="M0 0L10 5L0 10z" /></marker>
          <marker id="ahk" viewBox="0 0 10 10" refX="7.5" refY="5" markerWidth="4.2" markerHeight="4.2" orient="auto-start-reverse"><path className="mk-ink" d="M0 0L10 5L0 10z" /></marker>
        </defs>

        {!gl && countyRings.map((ring, i) => <path key={i} className="county" d={pathOf(ring.map(projection.project), true)} />)}
        {lines.lons.map((g) => {
          const x = projection.project([g.value, west[1]])[0];
          return <Fragment key={`x${g.value}`}><line className="grat" x1={x} x2={x} y1={0} y2={height} /><text className="gl" x={x + 4} y={height - 6}>{g.label}</text></Fragment>;
        })}
        {lines.lats.map((g) => {
          const y = projection.project([west[0], g.value])[1];
          return <Fragment key={`y${g.value}`}><line className="grat" y1={y} y2={y} x1={0} x2={width} /><text className="gl" x={width - 6} y={y - 4} textAnchor="end">{g.label}</text></Fragment>;
        })}
        {roads.map((road) => {
          const at = projection.project(road.labelAt);
          return <Fragment key={road.ref}>
            {!gl && <path className="road" d={splinePath(road.line.map(projection.project))} />}
            {!gl && <text className="rshield halo" x={at[0]} y={at[1]} textAnchor="middle">{road.ref}</text>}
          </Fragment>;
        })}
        {!phone && towns.map((town) => {
          const [x, y] = projection.project(town.at), a = TOWN_LABEL[town.name];
          return <text key={town.name} className="town halo" x={x + a[0]} y={y + a[1]} textAnchor={a[2]}>{town.name}</text>;
        })}

        <g className={`hzin${drawIn}`}>
          {liveRing
            ? <path className="bufdrag" d={pathOf(m.ring, true)} strokeWidth={bufferWidth} />
            : <path className="buf" d={pathOf(m.buffer, true)} />}
          <path className={`fire${editing ? ' edit hit' : ''}`} d={pathOf(m.ring, true)}
            onPointerDown={editing ? (e) => begin(e, 'move', -1) : undefined} onPointerMove={editing ? moveDrag : undefined} onPointerUp={editing ? endDrag : undefined} />
          <path className="ticks" d={edgeTicks(m.ring, phone ? 9 : 13, phone ? 4 : 6)} />
          {!phone && !liveRing && labelFrom && labelTo && <>
            <path id="buffer-label" d={`M${labelFrom[0]} ${labelFrom[1]}L${labelTo[0]} ${labelTo[1]}`} fill="none" />
            <text className="bufl" dy="-6"><textPath href="#buffer-label" startOffset="50%" textAnchor="middle">{(scene.hazard.bufferMeters / 1000).toFixed(1)} KM BUFFER</textPath></text>
          </>}
        </g>

        {m.links.filter((l) => l.kind === 'calm').map((l, i) => (
          <path key={`${l.ref}${l.to}`} className={`lk${drawIn}${l.dim ? ' dim' : ''}`} pathLength={1} d={l.d} style={wait(350 + i * 30, 200 + i * 25)} />
        ))}
        {m.links.filter((l) => l.kind === 'hold').map((l) => (
          <path key={`${l.ref}${l.to}`} className={`hold${drawIn}${l.dim ? ' dim' : ''}`} pathLength={1} d={l.d} markerEnd="url(#ahk)" style={wait(900)} />
        ))}
        {m.links.filter((l) => l.kind === 'scarcity').map((l) => (
          <Fragment key={`${l.ref}${l.to}`}>
            <path className={`scar-case${drawIn}`} pathLength={1} d={l.d} style={wait(1150 + l.number * 160, 300 + l.number * 120)} />
            <path className={`scar${drawIn}${l.dim ? ' dim' : ''}`} pathLength={1} d={l.d} markerEnd="url(#ah)" style={wait(1150 + l.number * 160, 300 + l.number * 120)} />
          </Fragment>
        ))}

        {m.homes.filter((h) => !h.role).map((h) => {
          if (h.state === 'outside') return <circle key={h.ref} className="hm out" cx={h.x} cy={h.y} r={2.4} />;
          if (h.state === 'placed') return <circle key={h.ref} className={`hm${h.special ? ' sp' : ''}${h.dim ? ' dim' : ''}`} cx={h.x} cy={h.y} r={h.special ? 3.3 : 2.7} />;
          return null;
        })}
        {m.homes.filter((h) => h.role).map((h) => (h.role === 'holder'
          ? <circle key={h.ref} className="hh" cx={h.x} cy={h.y} r={5} />
          : <circle key={h.ref} className="hk" cx={h.x} cy={h.y} r={4.4} />))}
        {m.links.filter((l) => l.kind === 'scarcity').map((l) => (
          <g key={`${l.ref}${l.to}`} className={`fl${drawIn}`} style={wait(1500 + l.number * 160, 650 + l.number * 120)}>
            <circle cx={l.mid[0]} cy={l.mid[1]} r={9.5} /><text x={l.mid[0]} y={l.mid[1] + 4}>{l.number}</text>
          </g>
        ))}
        {m.homes.filter((h) => h.state === 'unplaced').map((h) => (
          <g key={h.ref} className="un">
            <circle className="ping" cx={h.x} cy={h.y} r={8} />
            <circle className="cw" cx={h.x} cy={h.y} r={10.5} />
            <circle className="c2" cx={h.x} cy={h.y} r={10.5} />
            <circle className="c1" cx={h.x} cy={h.y} r={6.5} />
            <circle className="c0" cx={h.x} cy={h.y} r={2.4} />
          </g>
        ))}

        {m.sites.map((s) => {
          const shut = s.state !== 'open';
          const label = SITE_LABEL[s.shelter.code];
          const showLabel = label && !phone && !s.offscreen;
          const widths = s.kinds.map((k) => Math.max(k.capacity * 10 - 2, KINDS[k.kind].short.length * 5.6));
          const total = widths.reduce((a, b) => a + b, 0) + (widths.length - 1) * 7;
          let gx = label ? (label[2] > 0 ? s.x + label[0] : s.x + label[0] - total) : 0;
          const ty = label ? s.y + label[1] : 0;
          const status = s.state === 'closed' ? 'CLOSED' : s.meters > 0 ? `IN BUFFER · ${s.meters.toLocaleString('en-US')} M FROM THE FIRE LINE` : 'INSIDE THE FIRE PERIMETER';
          return (
            <g key={s.shelter.code}>
              <g className={`sh${s.state === 'closed' ? ' x c' : shut ? ' x' : ''}`}>
                {s.offscreen && <path className="edge" d="M15 -5L22 0L15 5z" transform={`translate(${s.x} ${s.y}) rotate(${s.angle})`} />}
                <rect x={s.x - 10} y={s.y - 10} width={20} height={20} rx={2} />
                {shut && <line x1={s.x - 10} y1={s.y + 10} x2={s.x + 10} y2={s.y - 10} />}
                <text className={`l${shut ? ' halo' : ''}`} x={s.x} y={s.y + 4.5}>{s.shelter.code}</text>
              </g>
              {showLabel && <>
                <text className="sn halo" x={s.x + label[0]} y={ty} textAnchor={label[2] > 0 ? 'start' : 'end'}>{s.shelter.short}</text>
                {shut && <text className={`ss halo ${s.state === 'closed' ? 'c' : 'x'}`} x={s.x + label[0]} y={ty + 13} textAnchor={label[2] > 0 ? 'start' : 'end'}>{status}</text>}
                {s.kinds.map((k, i) => {
                  const x = gx;
                  gx += widths[i] + 7;
                  const top = shut ? ty + 19.5 : ty + 16.5;
                  return (
                    <Fragment key={k.kind}>
                      {!shut && <text className="lmk halo" x={x} y={ty + 13}><SvgO2 text={KINDS[k.kind as Kind].short} /></text>}
                      {Array.from({ length: k.capacity }, (_, j) => (
                        <rect key={j} className={`lamp${shut ? ' off' : j < k.used ? ' on' : ''}`} x={x + j * 10 + 0.5} y={top} width={7} height={7} rx={1} />
                      ))}
                    </Fragment>
                  );
                })}
              </>}
            </g>
          );
        })}

        {phone
          ? m.homes.filter((h) => h.state === 'unplaced').map((h) => (
              <text key={h.ref} className="co al"><tspan className="t1 halo" x={h.x + 14} y={h.y + 4}>{h.ref}</tspan></text>
            ))
          : <>
              {m.north.map((c, i) => {
                const left = i < m.north.length / 2 || (m.north.length === 1 && !c.alarm);
                const ly = northLabelY(i), ax = left ? c.x - 8 : c.x + 8;
                return (
                  <g key={`n${c.title}`} className={`co${c.alarm ? ' al' : ''}${drawIn}`}>
                    <line x1={c.x} y1={c.y - c.r} x2={c.x} y2={ly + 6} />
                    {c.alarm && <>
                      <rect className="fbox" x={left ? ax - 13 : ax} y={ly - 23} width={13} height={13} rx={1.5} />
                      <text className="fx" x={left ? ax - 6.5 : ax + 6.5} y={ly - 13}>!</text>
                    </>}
                    <text className="t1 halo" x={c.alarm ? (left ? ax - 18 : ax + 18) : ax} y={ly - 12} textAnchor={left ? 'end' : 'start'}><SvgO2 text={c.title} /></text>
                    <text className="t2 halo" x={ax} y={ly + 1} textAnchor={left ? 'end' : 'start'}>{c.note}</text>
                  </g>
                );
              })}
              {m.east.map((c) => {
                const ly = Math.max(c.y, lastEast + 34);
                lastEast = ly;
                const lx = m.box.r + 16;
                return (
                  <g key={`e${c.title}`} className={`co${c.alarm ? ' al' : ''}${drawIn}`}>
                    <path d={`M${c.x + c.r} ${c.y}L${lx - 22} ${c.y}L${lx - 6} ${ly}`} />
                    {c.alarm && <>
                      <rect className="fbox" x={lx} y={ly - 12} width={13} height={13} rx={1.5} />
                      <text className="fx" x={lx + 6.5} y={ly - 2}>!</text>
                    </>}
                    <text className="t1 halo" x={lx + (c.alarm ? 18 : 0)} y={ly - 1}><SvgO2 text={c.title} /></text>
                    <text className={`${c.fire ? 'ss x' : 't2'} halo`} x={lx} y={ly + 12}>{c.note}</text>
                  </g>
                );
              })}
            </>}

        {editing && <g>
          {m.ring.map((p, i) => (
            <g key={i} className="hit" role="slider" tabIndex={0} aria-label={`Perimeter point ${i + 1} of ${m.ring.length}. Arrow keys move it.`}
              aria-valuetext={`${ringNow()[i][1].toFixed(3)} north, ${Math.abs(ringNow()[i][0]).toFixed(3)} west`}
              onPointerDown={(e) => begin(e, 'vertex', i)} onPointerMove={moveDrag} onPointerUp={endDrag} onKeyDown={(e) => nudge(e, i)}>
              <circle className="vhit" cx={p[0]} cy={p[1]} r={16} />
              <circle className="vh" cx={p[0]} cy={p[1]} r={6} />
            </g>
          ))}
          <g className="hit" onPointerDown={(e) => begin(e, 'scale', -1)} onPointerMove={moveDrag} onPointerUp={endDrag}>
            <rect className="vhit" x={ringBox.r + 4} y={ringBox.t - 30} width={32} height={32} />
            <rect className="sclh" x={ringBox.r + 12} y={ringBox.t - 22} width={12} height={12} rx={2} />
          </g>
        </g>}

        <g>
          <path className="scale" d={`M${sx} ${sy}h${scalePx}M${sx} ${sy - 4}v8M${sx + scalePx / 2} ${sy - 3}v6M${sx + scalePx} ${sy - 4}v8`} />
          <text className="gl k" x={sx} y={sy - 8}>0</text>
          <text className="gl k" x={sx + scalePx / 2} y={sy - 8} textAnchor="middle">{scaleKm / 2}</text>
          <text className="gl k" x={sx + scalePx} y={sy - 8} textAnchor="end">{scaleKm} km</text>
          {!phone && <>
            <path className="scale" d={`M${sx + scalePx + 30} ${sy + 4}v-22m-5 7l5-7l5 7`} />
            <text className="gl k" x={sx + scalePx + 30} y={sy - 22} textAnchor="middle">N</text>
          </>}
        </g>
      </svg>
      {gl && (
        <p className="credit">
          <a href="https://openfreemap.org" target="_blank" rel="noopener">OpenFreeMap</a> <a href="https://www.openmaptiles.org/" target="_blank" rel="noopener">© OpenMapTiles</a> Data
          from <a href="https://www.openstreetmap.org/copyright" target="_blank" rel="noopener">OpenStreetMap</a>
        </p>
      )}
    </div>
  );
}
