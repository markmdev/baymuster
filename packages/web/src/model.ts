export type Kind = 'oxygen_bay' | 'ada_cot' | 'dialysis_transfer' | 'animal_bay' | 'general_cot';
export type LonLat = [number, number];

export const KIND_ORDER: Kind[] = ['oxygen_bay', 'ada_cot', 'dialysis_transfer', 'animal_bay', 'general_cot'];
export const KINDS: Record<Kind, { short: string; label: string; prep: string }> = {
  oxygen_bay: { short: 'O2', label: 'Powered O2 bay', prep: 'Check power at the outlet' },
  ada_cot: { short: 'ADA', label: 'ADA cot', prep: 'Clear a lift path to the cot' },
  dialysis_transfer: { short: 'DIA', label: 'Dialysis transfer', prep: 'Confirm the dialysis transport contact' },
  animal_bay: { short: 'SVC', label: 'Service-animal bay', prep: 'Keep the bay clear for a service animal' },
  general_cot: { short: 'COT', label: 'General cot', prep: 'Set up the cot' },
};

const REASONS: Record<string, string> = {
  SHELTER_CLOSED: 'No compatible site open outside buffer',
  SHELTER_IN_HAZARD_BUFFER: 'No compatible site outside the buffer',
  NO_COMPATIBLE_BUNDLE: 'No site offers this combination of equipment',
  BAY_RELEASED: 'Bay released at the intake desk',
  NOT_IN_WAVE: 'Not in the confirmed wave',
  INVALID_POLYGON: 'The outline crosses itself',
  POLYGON_TOO_LARGE: 'That perimeter is larger than 1,500 km²',
  POLYGON_TOO_COMPLEX: 'The outline has too many points',
  TOKEN_EXPIRED: 'This token has expired',
  TOKEN_NOT_EXPECTED_HERE: 'This token is not waiting at this desk',
  TOKEN_NOT_ACTIVE_HERE: 'This token no longer holds a bay at this desk',
};

export function reasonText(code: string): string {
  const [head, kind] = code.split(':');
  if (head === 'CAPACITY_EXHAUSTED' && kind in KINDS) return `No ${KINDS[kind as Kind].label.replace(/^Powered /, 'powered ').replace(/^(Dialysis|Service|General)/, (m) => m.toLowerCase())} left in range`;
  return REASONS[code] ?? code;
}

export type Shelter = {
  id: string | null;
  code: string;
  name: string;
  short: string;
  address: string;
  at: LonLat;
  status: 'open' | 'closed';
  capacity: Partial<Record<Kind, number>>;
  held: Partial<Record<Kind, number>> | null;
};
export type Household = { id: string | null; ref: string; needs: Kind[]; at: LonLat };
export type Placement = {
  ref: string;
  householdId: string | null;
  needs: Kind[];
  to: string;
  meters: number;
  nearestMeters: number;
  from: string | null;
  heldFor: string[];
  why: string;
  token: string | null;
  raw: unknown;
};
export type Unplaced = { ref: string; needs: Kind[]; code: string; detail: string };
export type Excluded = { code: string; reason: 'SHELTER_CLOSED' | 'SHELTER_IN_HAZARD_BUFFER'; meters: number };
export type Hazard = { id: string | null; label: string; bufferMeters: number; ring: LonLat[]; buffer: LonLat[] };
export type Plan = {
  confirmed: boolean;
  eligible: number;
  placed: number;
  upper: number;
  alreadyPlaced: number;
  stateVersion: number | null;
  priority: Kind[] | null;
  greedy: { placed: number; stranded: string[] } | null;
  placements: Placement[];
  unplaced: Unplaced[];
  excluded: Excluded[];
};
export type Scene = { fixture: string; hazard: Hazard; shelters: Shelter[]; households: Household[]; plan: Plan };

type Geometry = { coordinates: LonLat[][] };
const openRing = (g: Geometry): LonLat[] => g.coordinates[0].slice(0, -1);

function shelterCodes(shelters: { id?: string; code: string }[]): Map<string, string> {
  return new Map(shelters.filter((s) => s.id).map((s) => [s.id!, s.code]));
}

function planFrom(plan: any, codeOf: (id: string | null) => string | null): Plan {
  return {
    confirmed: false,
    eligible: plan.eligible_count,
    placed: plan.placed_count,
    upper: plan.upper_bound,
    alreadyPlaced: plan.already_placed_count ?? 0,
    stateVersion: plan.state_version ?? null,
    priority: plan.priority_order ?? null,
    greedy: plan.greedy_baseline ? { placed: plan.greedy_baseline.placed_count, stranded: plan.greedy_baseline.stranded_case_refs } : null,
    placements: plan.assignments.map((a: any): Placement => ({
      ref: a.case_ref, householdId: a.household_id ?? null, needs: a.needs, to: a.shelter_code, meters: a.distance_m,
      nearestMeters: a.nearest_distance_m, from: a.diverted_from_code ?? codeOf(a.diverted_from_shelter_id ?? null),
      heldFor: a.held_for ?? [], why: a.explanation ?? '', token: null, raw: a,
    })),
    unplaced: plan.unplaced.map((u: any): Unplaced => ({ ref: u.case_ref, needs: u.needs, code: u.reason_code, detail: u.detail })),
    excluded: plan.excluded_shelters.map((x: any): Excluded => ({ code: x.code, reason: x.reason, meters: Math.round(x.hazard_distance_m) })),
  };
}

export function sceneFromReplay(replay: any): Scene {
  return {
    fixture: replay.fixture_version,
    hazard: { id: null, label: replay.hazard.label, bufferMeters: replay.hazard.buffer_meters, ring: openRing(replay.hazard.geometry), buffer: openRing(replay.hazard.buffer_geometry) },
    shelters: replay.shelters.map((s: any): Shelter => ({
      id: null, code: s.code, name: s.name, short: s.short_name, address: s.public_address, at: [s.lon, s.lat], status: s.status, capacity: s.capacity, held: null })),
    households: replay.households.map((h: any): Household => ({ id: null, ref: h.case_ref, needs: h.needs, at: [h.lon, h.lat] })),
    plan: planFrom(replay.plan, () => null),
  };
}

const HOLDS_A_BAY = new Set(['dispatched', 'in_transit', 'checked_in']);
const byRef = (a: { ref: string }, b: { ref: string }) => a.ref.localeCompare(b.ref, 'en', { numeric: true });

const ONE_WAVE = 'This drill confirms one wave, so nothing is reserved for it.';

function confirmedPlan(snapshot: any, rest: Plan, codeOf: (id: string | null) => string | null): Plan {
  const households = new Map<string, any>(snapshot.households.map((h: any) => [h.id, h]));
  const held = snapshot.assignments.filter((a: any) => HOLDS_A_BAY.has(a.status));
  const holding = new Set<string>(held.map((a: any) => a.household_id));
  const released: Unplaced[] = [...new Set<string>(snapshot.assignments.map((a: any) => a.household_id))].filter((id) => !holding.has(id))
    .map((id) => ({ ref: households.get(id).case_ref, needs: households.get(id).needs, code: 'BAY_RELEASED',
      detail: 'The intake desk released this household’s bay back to the shelter’s capacity. This drill confirms one wave, so the household is not placed again.' }));
  const leftOut = (u: { ref: string; needs: Kind[] }, detail: string): Unplaced => ({ ref: u.ref, needs: u.needs, code: 'NOT_IN_WAVE', detail });
  // WHY: a fresh preview hands released bays to other households, so the shortages it reports are real only while it proposes nothing.
  const simulated = (u: Unplaced) => rest.placements.length > 0 && u.code.startsWith('CAPACITY_EXHAUSTED');
  return {
    ...rest,
    confirmed: true,
    eligible: rest.eligible + held.length,
    placed: held.length,
    upper: rest.upper + held.length,
    priority: null,
    greedy: null,
    placements: held.map((a: any): Placement => {
      const household = households.get(a.household_id);
      return {
        ref: household.case_ref, householdId: a.household_id, needs: household.needs, to: codeOf(a.shelter_id)!, meters: a.distance_m,
        nearestMeters: a.nearest_distance_m, from: codeOf(a.diverted_from_shelter_id), heldFor: a.held_for, why: '', token: a.intake_token, raw: a,
      };
    }).sort(byRef),
    unplaced: [
      ...released,
      ...[
        ...rest.placements.map((p) => leftOut(p, `A bay released at an intake desk would now fit this household. ${ONE_WAVE}`)),
        ...rest.unplaced.map((u) => (simulated(u) ? leftOut(u, `This household was not placed when the wave was confirmed. ${ONE_WAVE}`) : u)),
      ].filter((u) => !released.some((r) => r.ref === u.ref)),
    ].sort(byRef),
  };
}

export function sceneFromDrill(snapshot: any, plan: any): Scene {
  const codes = shelterCodes(snapshot.shelters);
  const codeOf = (id: string | null) => (id ? codes.get(id) ?? null : null);
  const proposed = planFrom(plan, codeOf);
  const count = (slots: { kind: Kind }[]) => {
    const out: Partial<Record<Kind, number>> = {};
    for (const slot of slots) out[slot.kind] = (out[slot.kind] ?? 0) + 1;
    return out;
  };
  return {
    fixture: snapshot.drill.fixture_version,
    hazard: { id: snapshot.hazard.id, label: snapshot.hazard.label, bufferMeters: snapshot.hazard.buffer_meters,
      ring: openRing(snapshot.hazard.geometry), buffer: openRing(snapshot.hazard.buffer_geometry) },
    shelters: snapshot.shelters.map((s: any): Shelter => ({
      id: s.id, code: s.code, name: s.name, short: s.short_name, address: s.public_address, at: [s.lon, s.lat], status: s.status,
      capacity: count(s.slots), held: count(s.slots.filter((slot: { held?: boolean }) => slot.held)) })),
    households: snapshot.households.map((h: any): Household => ({ id: h.id, ref: h.case_ref, needs: h.needs, at: [h.lon, h.lat] })),
    // WHY: any stored assignment, held or released, means the drill's one wave was confirmed, so a reload never offers a second.
    plan: snapshot.assignments.length ? confirmedPlan(snapshot, proposed, codeOf) : proposed,
  };
}

export type SiteState = { shelter: Shelter; state: 'open' | 'closed' | 'buffer'; meters: number; rows: Placement[];
  kinds: { kind: Kind; capacity: number; used: number }[]; used: number; capacity: number };

export function sites(scene: Scene): SiteState[] {
  return scene.shelters.map((shelter) => {
    const excluded = scene.plan.excluded.find((x) => x.code === shelter.code);
    const rows = scene.plan.placements.filter((p) => p.to === shelter.code);
    const reserved = scene.plan.confirmed ? shelter.held : null;
    const kinds = KIND_ORDER.filter((k) => shelter.capacity[k]).map((kind) => ({
      kind, capacity: shelter.capacity[kind]!,
      used: reserved ? reserved[kind] ?? 0 : rows.reduce((n, p) => n + p.needs.filter((need) => need === kind).length, 0) }));
    return {
      shelter, rows, kinds,
      state: excluded ? (excluded.reason === 'SHELTER_CLOSED' ? 'closed' : 'buffer') : shelter.status === 'closed' ? 'closed' : 'open',
      meters: excluded?.meters ?? 0,
      used: kinds.reduce((n, k) => n + k.used, 0),
      capacity: kinds.reduce((n, k) => n + k.capacity, 0),
    };
  });
}

export type BayCount = { held: number; usable: number };

export type PlanWords = { state: string; bays: string; free: string; unplaced: string };

export const planWords = (plan: Plan): PlanWords => (plan.confirmed
  ? { state: plan.placed ? 'Confirmed · bays reserved' : 'Confirmed · every bay released', bays: 'reserved', free: 'Free now', unplaced: 'Not placed in this wave' }
  : { state: 'Proposed · nothing reserved', bays: 'proposed', free: 'Free after plan', unplaced: 'Needs a decision' });

export function bayCount(siteList: SiteState[]): BayCount {
  return {
    held: siteList.reduce((n, s) => n + s.used, 0),
    usable: siteList.filter((s) => s.state === 'open').reduce((n, s) => n + s.capacity, 0),
  };
}

export type Scarcity = { holders: Placement[]; moves: Placement[] };

export const scarcityMoves = (plan: Plan): Placement[] => plan.placements.filter((p) => p.heldFor.length > 0);

export function scarcity(scene: Scene): Scarcity | null {
  const moves = scarcityMoves(scene.plan);
  if (!moves.length) return null;
  const held = new Set(moves.flatMap((m) => m.heldFor));
  return { moves, holders: scene.plan.placements.filter((p) => held.has(p.ref)) };
}

export type PlanDiff = { title: string; moved: [string, string, string][]; placed: [string, string][]; unplaced: [string, string][]; dropped: string[] };

export function diffPlans(title: string, before: Plan, after: Plan): PlanDiff {
  const was = new Map(before.placements.map((p) => [p.ref, p.to]));
  const wasUnplaced = new Set(before.unplaced.map((u) => u.ref));
  const now = new Set([...after.placements.map((p) => p.ref), ...after.unplaced.map((u) => u.ref)]);
  return {
    title,
    moved: after.placements.filter((p) => was.has(p.ref) && was.get(p.ref) !== p.to).map((p) => [p.ref, was.get(p.ref)!, p.to]),
    placed: after.placements.filter((p) => !was.has(p.ref)).map((p) => [p.ref, p.to]),
    unplaced: after.unplaced.filter((u) => !wasUnplaced.has(u.ref)).map((u) => [u.ref, u.code]),
    dropped: [...was.keys(), ...wasUnplaced].filter((ref) => !now.has(ref)).sort(),
  };
}

export type Filter = Kind | 'diverted' | 'unplaced';
export const FILTERS: { id: Filter; label: string }[] = [
  { id: 'oxygen_bay', label: 'Needs O2 power' },
  { id: 'dialysis_transfer', label: 'Dialysis' },
  { id: 'ada_cot', label: 'ADA cot' },
  { id: 'animal_bay', label: 'Service animal' },
  { id: 'diverted', label: 'Scarcity diverted' },
  { id: 'unplaced', label: 'Unplaced' },
];

export function matchesFilter(scene: Scene, ref: string, filter: Filter | null): boolean {
  if (!filter) return true;
  const placement = scene.plan.placements.find((p) => p.ref === ref);
  const unplaced = scene.plan.unplaced.find((u) => u.ref === ref);
  if (filter === 'unplaced') return Boolean(unplaced);
  if (filter === 'diverted') return Boolean(placement && placement.heldFor.length > 0);
  return Boolean((placement ?? unplaced)?.needs.includes(filter));
}

export const km = (meters: number) => `${(meters / 1000).toFixed(1)} km`;
export const tokenParts = (token: string): [string, string] => [token.slice(0, -3), token.slice(-3)];

export const PRIORITY_ORDERS: { id: string; label: string; order: Kind[] }[] = [
  { id: 'dialysis', label: 'Dialysis > O2 > ADA', order: ['dialysis_transfer', 'oxygen_bay', 'ada_cot', 'animal_bay', 'general_cot'] },
  { id: 'oxygen', label: 'O2 > Dialysis > ADA', order: ['oxygen_bay', 'dialysis_transfer', 'ada_cot', 'animal_bay', 'general_cot'] },
  { id: 'access', label: 'ADA > Service animal > O2', order: ['ada_cot', 'animal_bay', 'oxygen_bay', 'dialysis_transfer', 'general_cot'] },
];

const QR_PREFIX = 'BAYMUSTER:';

export const qrPayload = (token: string) => `${QR_PREFIX}${token}`;

export function findToken<T extends { intake_token: string }>(rows: T[], typed: string): T[] {
  const bare = (text: string) => text.replace(/[^A-Z0-9]/g, '');
  const text = typed.trim().toUpperCase();
  if (text.startsWith(QR_PREFIX)) {
    const scanned = bare(text.slice(QR_PREFIX.length));
    return rows.filter((r) => bare(r.intake_token) === scanned);
  }
  const q = bare(text);
  return q ? rows.filter((r) => bare(r.intake_token).endsWith(q) || bare(r.intake_token).startsWith(q)) : rows;
}
