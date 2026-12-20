import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { closeRing, COUNTY_VIEW, fitProjection, focusBounds, graticule, mapModel, ringAreaKm2, scaleRing } from '../src/geo.ts';
import {
  diffPlans, findToken, FILTERS, km, matchesFilter, planWords, qrPayload, reasonText, scarcity, sceneFromDrill, sceneFromReplay, sites, tokenParts, type Plan,
} from '../src/model.ts';

const replay = JSON.parse(readFileSync(new URL('../src/data/replay.json', import.meta.url), 'utf8'));
const scene = sceneFromReplay(replay);
const pad = { t: 70, r: 26, b: 62, l: 26 };

test('the published replay places 19 of 20 and leaves H-05 with a reason code', () => {
  assert.equal(scene.plan.placed, 19);
  assert.equal(scene.plan.eligible, 20);
  assert.deepEqual(scene.plan.unplaced.map((u) => [u.ref, u.code]), [['H-05', 'CAPACITY_EXHAUSTED:dialysis_transfer']]);
  assert.equal(scene.plan.greedy?.placed, 18);
  assert.deepEqual(scene.plan.greedy?.stranded, ['H-02', 'H-05']);
});

test('the published replay carries no household names, addresses or notes', () => {
  const text = JSON.stringify(replay);
  for (const field of ['display_name', 'street_address', 'case_notes', 'household_id', 'intake_token']) assert.ok(!text.includes(field), field);
  assert.ok(!/household"\s*:\s*"[A-Z][a-z]+ household/.test(text));
});

test('only true scarcity diversions are marked, and they hold the bay for H-02', () => {
  const s = scarcity(scene)!;
  assert.deepEqual(s.moves.map((m) => `${m.ref}>${m.to}`).sort(), ['H-01>C', 'H-08>E', 'H-09>B']);
  assert.deepEqual(s.holders.map((h) => `${h.ref}>${h.to}`), ['H-02>A']);
  assert.equal(scene.plan.placements.filter((p) => p.heldFor.length > 0).length, 3);
});

test('site states: five open, the library sits inside the fire perimeter, lamps never exceed capacity', () => {
  const list = sites(scene);
  assert.deepEqual(list.map((s) => `${s.shelter.code}:${s.state}`), ['A:open', 'B:open', 'C:open', 'D:open', 'E:open', 'F:buffer']);
  assert.equal(list.find((s) => s.shelter.code === 'F')!.meters, 0);
  for (const s of list) for (const k of s.kinds) assert.ok(k.used <= k.capacity, `${s.shelter.code} ${k.kind}`);
  assert.equal(list.reduce((n, s) => n + s.rows.length, 0), 19);
});

test('a replan diff names who moved, who was newly placed and who lost a place', () => {
  const before: Plan = scene.plan;
  const after: Plan = {
    ...before,
    placements: before.placements.filter((p) => p.ref !== 'H-02').map((p) => (p.ref === 'H-01' ? { ...p, to: 'A' } : p)),
    unplaced: [...before.unplaced, { ref: 'H-02', needs: ['oxygen_bay', 'ada_cot'], code: 'SHELTER_CLOSED', detail: '' }],
  };
  const diff = diffPlans('Closed A', before, after);
  assert.deepEqual(diff.moved, [['H-01', 'C', 'A']]);
  assert.deepEqual(diff.unplaced, [['H-02', 'SHELTER_CLOSED']]);
  assert.deepEqual(diff.placed, []);
  assert.deepEqual(diff.dropped, []);
  assert.deepEqual(diffPlans('same', before, before).moved, []);
});

test('filters pick households by need, diversion and unplaced state', () => {
  assert.ok(matchesFilter(scene, 'H-05', 'unplaced'));
  assert.ok(!matchesFilter(scene, 'H-02', 'unplaced'));
  assert.ok(matchesFilter(scene, 'H-01', 'diverted'));
  assert.ok(matchesFilter(scene, 'H-02', 'oxygen_bay'));
  assert.ok(matchesFilter(scene, 'H-05', null));
  assert.equal(new Set(FILTERS.map((f) => f.id)).size, FILTERS.length);
});

test('the diverted filter and the strip count the same households: the scarcity diversions', () => {
  const moves = scarcity(scene)!.moves.map((m) => m.ref).sort();
  const filtered = scene.plan.placements.filter((p) => matchesFilter(scene, p.ref, 'diverted')).map((p) => p.ref).sort();
  assert.ok(scene.plan.placements.some((p) => p.from && !p.heldFor.length), 'the replay has placements away from the nearest site that protect no one');
  assert.deepEqual(filtered, moves);
  assert.equal(FILTERS.find((f) => f.id === 'diverted')!.label, 'Scarcity diverted');
});

test('a proposal never borrows the words of a reservation', () => {
  const proposed = planWords(scene.plan);
  const reserved = planWords({ ...scene.plan, confirmed: true });
  for (const text of Object.values(proposed)) assert.doesNotMatch(text, /held|Free now|Confirmed/i, text);
  assert.match(proposed.state, /^Proposed/);
  assert.deepEqual([reserved.bays, reserved.free], ['reserved', 'Free now']);
});

test('find a token works from the last three characters, with or without the dash', () => {
  const rows = [{ intake_token: 'BM-6AG9VS' }, { intake_token: 'BM-D175TC' }];
  assert.deepEqual(findToken(rows, '9vs'), [rows[0]]);
  assert.deepEqual(findToken(rows, 'bm-d17'), [rows[1]]);
  assert.equal(findToken(rows, '').length, 2);
  assert.equal(findToken(rows, 'zzz').length, 0);
  assert.deepEqual(tokenParts('BM-6AG9VS'), ['BM-6AG', '9VS']);
});

test('the QR payload a boarding pass shows finds that arrival and no other', () => {
  const rows = [{ intake_token: 'BM-6AG9VS' }, { intake_token: 'BM-D175TC' }];
  assert.equal(qrPayload('BM-6AG9VS'), 'BAYMUSTER:BM-6AG9VS');
  for (const row of rows) {
    assert.deepEqual(findToken(rows, qrPayload(row.intake_token)), [row]);
    assert.deepEqual(findToken(rows, ` ${qrPayload(row.intake_token).toLowerCase()}\n`), [row]);
  }
  assert.equal(findToken(rows, qrPayload('BM-000000')).length, 0);
});

test('reason codes read as plain sentences and distances as kilometres', () => {
  assert.equal(reasonText('CAPACITY_EXHAUSTED:dialysis_transfer'), 'No dialysis transfer left in range');
  assert.equal(reasonText('SHELTER_CLOSED'), 'Only compatible site is closed');
  assert.equal(km(7421), '7.4 km');
});

test('the county sheet keeps every household and the three numbered diversions on the page', () => {
  const projection = fitProjection(COUNTY_VIEW, 732, 844, pad);
  const m = mapModel(scene, projection, 732, 844, pad, null);
  assert.equal(m.homes.length, scene.households.length);
  for (const h of m.homes) assert.ok(h.x >= 0 && h.x <= 732 && h.y >= 0 && h.y <= 844, h.ref);
  assert.deepEqual(m.links.filter((l) => l.kind === 'scarcity').map((l) => l.number).sort(), [1, 2, 3]);
  assert.equal(m.links.filter((l) => l.kind === 'hold').length, 1);
  assert.equal(m.links.filter((l) => l.kind === 'calm').length, 15);
  assert.ok(m.sites.every((s) => !s.offscreen));
});

test('the phone crop pins far shelters to the edge instead of losing them', () => {
  const size = { width: 390, height: 392 };
  const inset = { t: 22, r: 20, b: 46, l: 20 };
  const m = mapModel(scene, fitProjection(focusBounds(scene), size.width, size.height, inset), size.width, size.height, inset, null);
  assert.ok(m.sites.some((s) => s.offscreen));
  for (const s of m.sites) assert.ok(s.x >= 0 && s.x <= size.width && s.y >= 0 && s.y <= size.height, s.shelter.code);
});

test('perimeter helpers: area, scaling about the centre, closed six-decimal rings, graticule labels', () => {
  const ring = scene.hazard.ring;
  const area = ringAreaKm2(ring);
  assert.ok(area > 20 && area < 80, String(area));
  assert.ok(Math.abs(ringAreaKm2(scaleRing(ring, 2)) / area - 4) < 0.05);
  const closed = closeRing(ring);
  assert.deepEqual(closed[0], closed[closed.length - 1]);
  assert.ok(closed.flat().every((n) => Number(n.toFixed(6)) === n));
  const lines = graticule(COUNTY_VIEW, 0.1);
  assert.ok(lines.lats.some((l) => /38°30′?'?N/.test(l.label)), lines.lats.map((l) => l.label).join(' '));
});

test('a drill with a confirmed wave is drawn from its stored assignments, not from a fresh proposal', () => {
  const ring = { coordinates: [[[0, 0], [0, 1], [1, 1], [0, 0]]] };
  const household = (id: string, case_ref: string, needs: string[]) => ({ id, case_ref, needs, lon: 0, lat: 0 });
  const shelter = (id: string, code: string) => ({ id, code, name: `Site ${code}`, short_name: code, public_address: 'x, Town', status: 'open', lon: 0, lat: 0, slots: [{ kind: 'oxygen_bay' }] });
  const stored = (household_id: string, shelter_id: string, status: string, more = {}) => ({
    household_id, shelter_id, status, intake_token: `BM-${household_id.toUpperCase()}000`, distance_m: 7000, nearest_distance_m: 7000, diverted_from_shelter_id: null, held_for: [], ...more });
  const snapshot = {
    drill: { fixture_version: 'test' }, hazard: { id: 'z', label: 'Fire', buffer_meters: 1500, geometry: ring, buffer_geometry: ring },
    shelters: [shelter('sa', 'A'), shelter('sb', 'B')],
    households: [household('h1', 'H-01', ['oxygen_bay']), household('h2', 'H-02', ['oxygen_bay', 'ada_cot']), household('h3', 'H-03', ['general_cot']), household('h5', 'H-05', ['dialysis_transfer'])],
    assignments: [
      stored('h2', 'sa', 'checked_in'),
      stored('h1', 'sb', 'dispatched', { distance_m: 5000, nearest_distance_m: 3000, diverted_from_shelter_id: 'sa', held_for: ['H-02'] }),
      stored('h3', 'sa', 'released'),
    ],
  };
  const rest = {
    eligible_count: 2, placed_count: 1, upper_bound: 1, state_version: 4, already_placed_count: 2, excluded_shelters: [],
    assignments: [{ household_id: 'h3', case_ref: 'H-03', needs: ['general_cot'], shelter_code: 'A', distance_m: 100, nearest_distance_m: 100, held_for: [] }],
    unplaced: [{ case_ref: 'H-05', needs: ['dialysis_transfer'], reason_code: 'CAPACITY_EXHAUSTED:dialysis_transfer', detail: '' }],
  };
  const { plan } = sceneFromDrill(snapshot, rest);
  assert.equal(plan.confirmed, true);
  assert.deepEqual([plan.placed, plan.eligible, plan.upper], [2, 4, 3]);
  assert.deepEqual(plan.placements.map((p) => [p.ref, p.to, p.from, p.token, p.heldFor, p.nearestMeters]),
    [['H-01', 'B', 'A', 'BM-H1000', ['H-02'], 3000], ['H-02', 'A', null, 'BM-H2000', [], 7000]]);
  assert.deepEqual(plan.unplaced.map((u) => [u.ref, u.code]), [['H-03', 'BAY_RELEASED'], ['H-05', 'CAPACITY_EXHAUSTED:dialysis_transfer']]);
  assert.equal(reasonText('BAY_RELEASED'), 'Bay released at the intake desk');
  const released = plan.unplaced.find((u) => u.ref === 'H-03')!.detail;
  assert.match(released, /back to the shelter’s capacity/);
  assert.doesNotMatch(released, /again soon|new pass|re-dispatch|will be placed/i);

  const before = sceneFromDrill({ ...snapshot, assignments: [] }, rest).plan;
  assert.deepEqual([before.confirmed, before.placed, before.placements.map((p) => p.token)], [false, 1, [null]]);
});
