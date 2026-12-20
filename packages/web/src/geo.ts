import { KINDS, planWords, scarcity, sites, type Filter, type Kind, type LonLat, type Scene, type SiteState } from './model.ts';
import { matchesFilter } from './model.ts';

export type Point = [number, number];
export type Projection = { project: (at: LonLat) => Point; unproject: (at: Point) => LonLat; pxPerKm: number };
export type Pad = { t: number; r: number; b: number; l: number };
export type Bounds = [number, number, number, number];

export const COUNTY_VIEW: Bounds = [-122.905, 38.222, -122.565, 38.652];
const KM_PER_DEGREE = 111.19;
const round = (n: number) => Math.round(n * 10) / 10;

export function fitProjection(bounds: Bounds, width: number, height: number, pad: Pad): Projection {
  const kx = Math.cos((((bounds[1] + bounds[3]) / 2) * Math.PI) / 180);
  const geoWidth = (bounds[2] - bounds[0]) * kx;
  const geoHeight = bounds[3] - bounds[1];
  const scale = Math.max(1, Math.min((width - pad.l - pad.r) / geoWidth, (height - pad.t - pad.b) / geoHeight));
  const ox = pad.l + (width - pad.l - pad.r - geoWidth * scale) / 2;
  const oy = pad.t + (height - pad.t - pad.b - geoHeight * scale) / 2;
  return {
    project: (at) => [round(ox + (at[0] - bounds[0]) * kx * scale), round(oy + (bounds[3] - at[1]) * scale)],
    unproject: (at) => [bounds[0] + (at[0] - ox) / (kx * scale), bounds[3] - (at[1] - oy) / scale],
    pxPerKm: scale / KM_PER_DEGREE,
  };
}

export function focusBounds(scene: Scene): Bounds {
  const lons = scene.hazard.buffer.map((p) => p[0]);
  const lats = scene.hazard.buffer.map((p) => p[1]);
  let box: Bounds = [Math.min(...lons), Math.min(...lats), Math.max(...lons), Math.max(...lats)];
  const reach = 0.07;
  for (const s of scene.shelters) {
    if (s.at[0] > box[0] - reach && s.at[0] < box[2] + reach && s.at[1] > box[1] - reach && s.at[1] < box[3] + reach) {
      box = [Math.min(box[0], s.at[0]), Math.min(box[1], s.at[1]), Math.max(box[2], s.at[0]), Math.max(box[3], s.at[1])];
    }
  }
  const dx = (box[2] - box[0]) * 0.07;
  const dy = (box[3] - box[1]) * 0.07;
  return [box[0] - dx, box[1] - dy, box[2] + dx, box[3] + dy];
}

export const pathOf = (points: Point[], close: boolean) => points.map((p, i) => `${i ? 'L' : 'M'}${p[0]} ${p[1]}`).join('') + (close ? 'Z' : '');

export function splinePath(points: Point[]): string {
  let d = `M${points[0][0]} ${points[0][1]}`;
  for (let i = 0; i < points.length - 1; i++) {
    const a = points[Math.max(0, i - 1)], b = points[i], c = points[i + 1], e = points[Math.min(points.length - 1, i + 2)];
    d += `C${round(b[0] + (c[0] - a[0]) / 6)} ${round(b[1] + (c[1] - a[1]) / 6)} ${round(c[0] - (e[0] - b[0]) / 6)} ${round(c[1] - (e[1] - b[1]) / 6)} ${c[0]} ${c[1]}`;
  }
  return d;
}

export function edgeTicks(ring: Point[], step: number, length: number): string {
  let d = '';
  const cx = ring.reduce((a, p) => a + p[0], 0) / ring.length;
  const cy = ring.reduce((a, p) => a + p[1], 0) / ring.length;
  for (let i = 0; i < ring.length; i++) {
    const a = ring[i], z = ring[(i + 1) % ring.length];
    const span = Math.hypot(z[0] - a[0], z[1] - a[1]);
    if (span < 1) continue;
    const count = Math.max(1, Math.round(span / step));
    let nx = -(z[1] - a[1]) / span, ny = (z[0] - a[0]) / span;
    const mx = (a[0] + z[0]) / 2, my = (a[1] + z[1]) / 2;
    if ((mx + nx - cx) ** 2 + (my + ny - cy) ** 2 < (mx - cx) ** 2 + (my - cy) ** 2) {
      nx = -nx;
      ny = -ny;
    }
    for (let j = 0; j < count; j++) {
      const u = (j + 0.5) / count;
      d += `M${round(a[0] + (z[0] - a[0]) * u)} ${round(a[1] + (z[1] - a[1]) * u)}l${round(nx * length)} ${round(ny * length)}`;
    }
  }
  return d;
}

export type HomeMark = { ref: string; needs: Kind[]; x: number; y: number; state: 'placed' | 'unplaced' | 'outside'; role: 'holder' | 'diverted' | null; dim: boolean; special: boolean };
export type SiteMark = SiteState & { x: number; y: number; offscreen: boolean; angle: number };
export type Link = { ref: string; to: string; kind: 'calm' | 'hold' | 'scarcity'; number: number; d: string; mid: Point; dim: boolean };
export type Callout = { x: number; y: number; r: number; alarm: boolean; fire: boolean; title: string; note: string };
export type MapModel = {
  width: number; height: number; pxPerKm: number;
  ring: Point[]; buffer: Point[]; box: { l: number; r: number; t: number; b: number };
  homes: HomeMark[]; sites: SiteMark[]; links: Link[]; north: Callout[]; east: Callout[];
};

const ARC_BEND: Record<string, number> = { 'H-01': 0.2, 'H-08': -0.13, 'H-09': -0.1 };

function arc(a: Point, z: Point, bend: number): { d: string; mid: Point } {
  const dx = z[0] - a[0], dy = z[1] - a[1];
  const cx = round((a[0] + z[0]) / 2 - dy * bend), cy = round((a[1] + z[1]) / 2 + dx * bend);
  return { d: `M${a[0]} ${a[1]}Q${cx} ${cy} ${z[0]} ${z[1]}`, mid: [round(0.25 * a[0] + 0.5 * cx + 0.25 * z[0]), round(0.25 * a[1] + 0.5 * cy + 0.25 * z[1])] };
}

const needsText = (needs: Kind[]) => needs.map((n) => KINDS[n].short).join(' + ');

export function mapModel(scene: Scene, projection: Projection, width: number, height: number, inset: Pad, filter: Filter | null, ringOverride?: LonLat[]): MapModel {
  const ring = (ringOverride ?? scene.hazard.ring).map(projection.project);
  const buffer = scene.hazard.buffer.map(projection.project);
  const xs = buffer.map((p) => p[0]), ys = buffer.map((p) => p[1]);
  const box = { l: Math.min(...xs), r: Math.max(...xs), t: Math.min(...ys), b: Math.max(...ys) };
  const scarce = scarcity(scene);
  const holders = new Set(scarce?.holders.map((h) => h.ref));
  const diverted = new Set(scarce?.moves.map((m) => m.ref));
  const placed = new Map(scene.plan.placements.map((p) => [p.ref, p]));
  const unplaced = new Map(scene.plan.unplaced.map((u) => [u.ref, u]));

  const homes: HomeMark[] = scene.households.map((h) => {
    const [x, y] = projection.project(h.at);
    return {
      ref: h.ref, needs: h.needs, x, y,
      state: placed.has(h.ref) ? 'placed' : unplaced.has(h.ref) ? 'unplaced' : 'outside',
      role: holders.has(h.ref) ? 'holder' : diverted.has(h.ref) ? 'diverted' : null,
      dim: !matchesFilter(scene, h.ref, filter),
      special: h.needs.some((n) => n !== 'general_cot'),
    };
  });
  const homeAt = new Map(homes.map((h) => [h.ref, h]));

  const cx = (inset.l + width - inset.r) / 2, cy = (inset.t + height - inset.b) / 2;
  const siteMarks: SiteMark[] = sites(scene).map((site) => {
    const [px, py] = projection.project(site.shelter.at);
    const x = Math.min(Math.max(px, inset.l), width - inset.r);
    const y = Math.min(Math.max(py, inset.t), height - inset.b);
    return { ...site, x, y, offscreen: x !== px || y !== py, angle: (Math.atan2(py - cy, px - cx) * 180) / Math.PI };
  });
  const siteAt = new Map(siteMarks.map((s) => [s.shelter.code, s]));

  let number = 0;
  const links: Link[] = scene.plan.placements.flatMap((p): Link[] => {
    const home = homeAt.get(p.ref), site = siteAt.get(p.to);
    if (!home || !site) return [];
    const kind = p.heldFor.length ? 'scarcity' : holders.has(p.ref) ? 'hold' : 'calm';
    const bend = kind === 'scarcity' ? ARC_BEND[p.ref] ?? (number % 2 ? -0.12 : 0.14) : kind === 'hold' ? 0.16 : 0;
    return [{ ref: p.ref, to: p.to, kind, number: kind === 'scarcity' ? ++number : 0, dim: home.dim, ...arc([home.x, home.y], [site.x, site.y], bend) }];
  });

  const north: Callout[] = [], east: Callout[] = [];
  for (const h of homes.filter((x) => x.state === 'unplaced')) {
    const code = unplaced.get(h.ref)!.code;
    const note = code === 'SHELTER_IN_HAZARD_BUFFER' ? 'no site outside the buffer' : code === 'SHELTER_CLOSED' ? 'no open site outside the buffer' : planWords(scene.plan).unplaced.toLowerCase();
    (h.x > box.l + (box.r - box.l) * 0.62 ? east : north).push({ x: h.x, y: h.y, r: 11, alarm: true, fire: false, title: `${h.ref} · ${needsText(h.needs)}`, note });
  }
  for (const holder of scarce?.holders ?? []) {
    const h = homeAt.get(holder.ref);
    if (h) north.push({ x: h.x, y: h.y, r: 5.5, alarm: false, fire: false, title: `${h.ref} · ${needsText(h.needs)}`, note: `keeps ${holder.to}'s only compatible bay` });
  }
  for (const site of siteMarks) {
    const inside = site.x > box.l && site.x < box.r && site.y > box.t && site.y < box.b;
    if (site.state === 'buffer' && inside && !site.offscreen) {
      east.push({ x: site.x, y: site.y, r: 11, alarm: false, fire: true, title: `${site.shelter.code} · ${site.shelter.name}`, note: site.meters > 0 ? 'IN BUFFER · NOT USED' : 'INSIDE PERIMETER · NOT USED' });
    }
  }
  north.sort((a, b) => a.x - b.x);
  east.sort((a, b) => a.y - b.y);
  return { width, height, pxPerKm: projection.pxPerKm, ring, buffer, box, homes, sites: siteMarks, links, north, east };
}

export function graticule(bounds: Bounds, step: number): { lons: { value: number; label: string }[]; lats: { value: number; label: string }[] } {
  const label = (value: number, whole: number, suffix: string) => {
    const minutes = Math.round((Math.abs(value) - whole) * 60);
    return `${whole}°${String(minutes).padStart(2, '0')}′${suffix}`;
  };
  const lons = [], lats = [];
  for (let lon = Math.ceil(bounds[0] / step) * step; lon <= bounds[2] + 1e-9; lon += step) lons.push({ value: lon, label: label(lon, Math.floor(Math.abs(lon)), 'W') });
  for (let lat = Math.ceil(bounds[1] / step) * step; lat <= bounds[3] + 1e-9; lat += step) lats.push({ value: lat, label: label(lat, Math.floor(lat), 'N') });
  return { lons, lats };
}

export function ringAreaKm2(ring: LonLat[]): number {
  const kx = Math.cos((ring[0][1] * Math.PI) / 180) * KM_PER_DEGREE;
  let twice = 0;
  for (let i = 0; i < ring.length; i++) {
    const a = ring[i], b = ring[(i + 1) % ring.length];
    twice += a[0] * kx * b[1] * KM_PER_DEGREE - b[0] * kx * a[1] * KM_PER_DEGREE;
  }
  return Math.abs(twice) / 2;
}

export function scaleRing(ring: LonLat[], factor: number): LonLat[] {
  const cx = ring.reduce((a, p) => a + p[0], 0) / ring.length;
  const cy = ring.reduce((a, p) => a + p[1], 0) / ring.length;
  return ring.map((p) => [cx + (p[0] - cx) * factor, cy + (p[1] - cy) * factor]);
}

export const closeRing = (ring: LonLat[]): LonLat[] => [...ring, ring[0]].map((p) => [Number(p[0].toFixed(6)), Number(p[1].toFixed(6))]);
