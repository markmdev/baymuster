import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { closeRing, COUNTY_VIEW, fitProjection, focusBounds, graticule, mapModel, ringAreaKm2, scaleRing } from '../src/geo.ts';
import {
  diffPlans, drillLink, findToken, FILTERS, freeBays, km, matchesFilter, planWords, PRIORITY_ORDERS, qrPayload, readDrillLink, reasonText, scarcity, sceneFromDrill, sceneFromReplay, sites, tokenParts, whatToBring, type Plan,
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
    unplaced: [...before.unplaced, { ref: 'H-02', needs: ['oxygen_bay', 'ada_cot'], code: 'SHELTER_CLOSED', reason: reasonText('SHELTER_CLOSED'), detail: '' }],
  };
  const diff = diffPlans('Closed A', before, after);
  assert.deepEqual(diff.moved, [['H-01', 'C', 'A']]);
  assert.deepEqual(diff.unplaced, [['H-02', 'No compatible site open outside buffer']]);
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

const pending: Promise<void>[] = [];

pending.push(test('a proposal never borrows the words of a reservation', () => {
  const proposed = planWords(scene.plan);
  const reserved = planWords({ ...scene.plan, confirmed: true });
  for (const text of Object.values(proposed)) assert.doesNotMatch(text, /held|Free now|Confirmed/i, text);
  assert.match(proposed.state, /^Proposed/);
  assert.deepEqual([reserved.bays, reserved.free], ['reserved', 'Free now']);
}));

pending.push(test('find a token works from any part of it: the start, the middle or the end, with or without the dash and the hash', () => {
  const rows = [{ intake_token: 'BM-7CXN0C' }, { intake_token: 'BM-D175TC' }];
  for (const typed of ['7cx', 'N0C', 'cxn', '#BM-7CXN0C', 'bm7cxn0c', ' bm-7cx\n']) assert.deepEqual(findToken(rows, typed), [rows[0]], typed);
  assert.deepEqual(findToken(rows, 'bm-d17'), [rows[1]]);
  assert.equal(findToken(rows, '').length, 2);
  assert.equal(findToken(rows, ' \n\t').length, 2);
  assert.equal(findToken(rows, 'zzz').length, 0);
  assert.deepEqual(tokenParts('BM-6AG9VS'), ['BM-6AG', '9VS']);
}));

pending.push(test('a typed fragment that fits more than one token keeps every match on screen', () => {
  const rows = [{ intake_token: 'BM-12Q7KT' }, { intake_token: 'BM-Q7KT45' }, { intake_token: 'BM-9XQ7KT' }];
  assert.deepEqual(findToken(rows, '7kt'), rows);
  assert.deepEqual(findToken(rows, 'kt45'), [rows[1]]);
  assert.deepEqual(findToken(rows, '9xq'), [rows[2]]);
  assert.deepEqual(findToken(rows, 'g9v'), []);
}));

pending.push(test('the QR payload a boarding pass shows finds that arrival and no other', () => {
  const rows = [{ intake_token: 'BM-6AG9VS' }, { intake_token: 'BM-D175TC' }];
  assert.equal(qrPayload('BM-6AG9VS'), 'BAYMUSTER:BM-6AG9VS');
  for (const row of rows) {
    assert.deepEqual(findToken(rows, qrPayload(row.intake_token)), [row]);
    assert.deepEqual(findToken(rows, ` ${qrPayload(row.intake_token).toLowerCase()}\n`), [row]);
  }
  assert.equal(findToken(rows, qrPayload('BM-000000')).length, 0);
}));

pending.push(test('a cut-off scan matches no arrival: a scanned payload has to carry a whole token', () => {
  const rows = [{ intake_token: 'BM-6AG9VS' }, { intake_token: 'BM-D175TC' }];
  for (const partial of ['BAYMUSTER:', 'baymuster: ', 'BAYMUSTER:BM-', 'BAYMUSTER:BM-6AG', 'BAYMUSTER:9VS', 'BAYMUSTER:BM-6AG9VS9']) {
    assert.deepEqual(findToken(rows, partial), [], partial);
  }
}));

pending.push(test('a shortage reads as a plain sentence and distances as kilometres', () => {
  assert.deepEqual(scene.plan.unplaced.map((u) => [u.reason, u.detail]),
    [['No dialysis transfer left in range', 'The plan uses every open, hazard-clear dialysis transfer.']]);
  assert.equal(km(7421), '7.4 km');
}));

pending.push(test('a household with no usable site is never told it has only one site', () => {
  const closed: Plan = { ...scene.plan, unplaced: [{ ref: 'H-05', needs: ['dialysis_transfer'], code: 'SHELTER_CLOSED', reason: reasonText('SHELTER_CLOSED'), detail: '' }] };
  const buffered: Plan = { ...scene.plan, unplaced: [{ ref: 'H-05', needs: ['dialysis_transfer'], code: 'SHELTER_IN_HAZARD_BUFFER', reason: reasonText('SHELTER_IN_HAZARD_BUFFER'), detail: '' }] };
  const projection = fitProjection(COUNTY_VIEW, 732, 844, pad);
  const words = [reasonText('SHELTER_CLOSED'), reasonText('SHELTER_IN_HAZARD_BUFFER'),
    ...[closed, buffered].flatMap((plan) => {
      const m = mapModel({ ...scene, plan }, projection, 732, 844, pad, null);
      return [...m.north, ...m.east].filter((c) => c.title.startsWith('H-05')).map((c) => c.note);
    })];
  assert.equal(words.length, 4);
  for (const text of words) assert.doesNotMatch(text, /only/i, text);
  assert.equal(reasonText('SHELTER_CLOSED'), 'No compatible site open outside buffer');
  assert.equal(reasonText('SHELTER_IN_HAZARD_BUFFER'), 'No compatible site outside the buffer');
}));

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

const ring = { coordinates: [[[0, 0], [0, 1], [1, 1], [0, 0]]] };
const household = (id: string, case_ref: string, needs: string[]) => ({ id, case_ref, needs, lon: 0, lat: 0 });
const shelter = (id: string, code: string, kinds = ['oxygen_bay']) => ({ id, code, name: `Site ${code}`, short_name: code, public_address: 'x, Town', status: 'open', lon: 0, lat: 0, slots: kinds.map((kind) => ({ kind })) });
const stored = (household_id: string, shelter_id: string, status: string, more = {}) => ({
  household_id, shelter_id, status, intake_token: `BM-${household_id.toUpperCase()}000`, distance_m: 7000, nearest_distance_m: 7000, diverted_from_shelter_id: null, held_for: [], ...more });
const drill = (assignments: unknown[]) => ({
  drill: { fixture_version: 'test' }, hazard: { id: 'z', label: 'Fire', buffer_meters: 1500, geometry: ring, buffer_geometry: ring },
  shelters: [shelter('sa', 'A'), shelter('sb', 'B')],
  households: [household('h1', 'H-01', ['oxygen_bay']), household('h2', 'H-02', ['oxygen_bay', 'ada_cot']), household('h3', 'H-03', ['dialysis_transfer']), household('h5', 'H-05', ['dialysis_transfer'])],
  assignments,
});
const DIALYSIS_FIRST = ['dialysis_transfer', 'oxygen_bay', 'ada_cot', 'animal_bay', 'general_cot'];
const fresh = (assignments: unknown[], unplaced: unknown[], more = {}) => ({
  eligible_count: assignments.length + unplaced.length, placed_count: assignments.length, upper_bound: assignments.length, state_version: 4,
  already_placed_count: 0, excluded_shelters: [], priority_order: DIALYSIS_FIRST, assignments, unplaced, ...more });
const proposes = (household_id: string, case_ref: string, needs: string[], shelter_code = 'A') => ({ household_id, case_ref, needs, shelter_code, distance_m: 100, nearest_distance_m: 100, held_for: [] });
const short = (household_id: string, case_ref: string) => ({ household_id, case_ref, needs: ['dialysis_transfer'], reason_code: 'CAPACITY_EXHAUSTED:dialysis_transfer',
  detail: 'Every open, hazard-clear dialysis transfer is committed to a higher-priority or scarcer case.' });

test('a drill with a confirmed wave is drawn from its stored assignments, not from a fresh proposal', () => {
  const snapshot = drill([
    stored('h2', 'sa', 'checked_in'),
    stored('h1', 'sb', 'dispatched', { distance_m: 5000, nearest_distance_m: 3000, diverted_from_shelter_id: 'sa', held_for: ['H-02'] }),
    stored('h3', 'sa', 'released'),
  ]);
  const rest = fresh([proposes('h3', 'H-03', ['dialysis_transfer'])], [short('h5', 'H-05')], { already_placed_count: 2 });
  const { plan } = sceneFromDrill(snapshot, rest);
  assert.equal(plan.confirmed, true);
  assert.deepEqual([plan.placed, plan.eligible, plan.upper], [2, 4, 3]);
  assert.deepEqual(plan.placements.map((p) => [p.ref, p.to, p.from, p.token, p.heldFor, p.nearestMeters]),
    [['H-01', 'B', 'A', 'BM-H1000', ['H-02'], 3000], ['H-02', 'A', null, 'BM-H2000', [], 7000]]);
  const released = plan.unplaced.find((u) => u.ref === 'H-03')!;
  assert.deepEqual([released.code, released.reason], ['BAY_RELEASED', 'Bay released at the intake desk']);
  assert.match(released.detail, /back to the shelter’s capacity/);
  assert.doesNotMatch(released.detail, /again soon|new pass|re-dispatch|will be placed/i);

  const before = sceneFromDrill(drill([]), rest).plan;
  assert.deepEqual([before.confirmed, before.placed, before.placements.map((p) => p.token)], [false, 1, [null]]);
});

pending.push(test('once a released bay is free, a household left out of the confirmed wave is not told every such bay is committed', () => {
  const held = [stored('h2', 'sa', 'checked_in'), stored('h1', 'sb', 'dispatched')];
  const untouched = sceneFromDrill(drill(held), fresh([], [short('h3', 'H-03'), short('h5', 'H-05')])).plan;
  assert.deepEqual(untouched.unplaced.map((u) => [u.ref, u.code]),
    [['H-03', 'CAPACITY_EXHAUSTED:dialysis_transfer'], ['H-05', 'CAPACITY_EXHAUSTED:dialysis_transfer']], 'with nothing released the shortage is real');
  assert.equal(untouched.unplaced[0].detail, 'The confirmed wave uses every open, hazard-clear dialysis transfer.');

  const freed = sceneFromDrill(drill([...held, stored('h3', 'sa', 'released')]), fresh([proposes('h3', 'H-03', ['dialysis_transfer'])], [short('h5', 'H-05')])).plan;
  const left = freed.unplaced.find((u) => u.ref === 'H-05')!;
  assert.deepEqual([left.code, left.reason], ['NOT_IN_WAVE', 'Not in the confirmed wave']);
  assert.match(left.detail, /was not placed when the wave was confirmed/);
  for (const u of freed.unplaced) assert.doesNotMatch(`${u.reason} ${u.detail}`, /committed|uses every|left in range/, u.ref);

  const swapped = sceneFromDrill(drill([...held, stored('h3', 'sa', 'released')]), fresh([proposes('h5', 'H-05', ['dialysis_transfer'])], [short('h3', 'H-03')])).plan;
  assert.deepEqual(swapped.unplaced.map((u) => [u.ref, u.code]), [['H-03', 'BAY_RELEASED'], ['H-05', 'NOT_IN_WAVE']],
    'a released household keeps its released explanation whatever a fresh preview would do with it');
  assert.match(swapped.unplaced[1].detail, /would now fit this household/);
}));

pending.push(test('releasing every bay leaves the wave confirmed, with nothing placed and nothing left to review', () => {
  const snapshot = drill([stored('h1', 'sb', 'released'), stored('h2', 'sa', 'released')]);
  const rest = fresh([proposes('h1', 'H-01', ['oxygen_bay']), proposes('h2', 'H-02', ['oxygen_bay', 'ada_cot'])], [short('h5', 'H-05')]);
  const scene = sceneFromDrill(snapshot, rest);
  assert.equal(scene.plan.confirmed, true);
  assert.deepEqual([scene.plan.placed, scene.plan.placements.length, scene.plan.eligible], [0, 0, 3]);
  assert.deepEqual(scene.plan.unplaced.map((u) => [u.ref, u.code]), [['H-01', 'BAY_RELEASED'], ['H-02', 'BAY_RELEASED'], ['H-05', 'NOT_IN_WAVE']]);
  assert.equal(sites(scene).reduce((n, s) => n + s.used, 0), 0);
  assert.equal(planWords(scene.plan).state, 'Confirmed · every bay released');
}));

pending.push(test('a plan knows the priority order it was built with only while it is a proposal', () => {
  const rest = fresh([proposes('h3', 'H-03', ['dialysis_transfer'])], [], { priority_order: ['ada_cot', 'animal_bay', 'oxygen_bay', 'dialysis_transfer', 'general_cot'] });
  assert.deepEqual(sceneFromDrill(drill([]), rest).plan.priority, ['ada_cot', 'animal_bay', 'oxygen_bay', 'dialysis_transfer', 'general_cot']);
  assert.equal(sceneFromDrill(drill([stored('h1', 'sb', 'dispatched')]), rest).plan.priority, null, 'a stored wave has no priority field');
  assert.equal(scene.plan.priority, null, 'the published replay does not record one');
}));

const both = (reason_code: string) => ({ household_id: 'h2', case_ref: 'H-02', needs: ['oxygen_bay', 'ada_cot'], reason_code, detail: 'Every open, hazard-clear ADA cot is committed to a higher-priority or scarcer case.' });
const twoSites = (b: string[]) => ({ ...drill([]), shelters: [shelter('sa', 'A', ['oxygen_bay', 'ada_cot']), shelter('sb', 'B', b)] });

pending.push(test('a household that needs two bays together is told which one ran out, never one the sheet still shows free', () => {
  const taken = [proposes('h1', 'H-01', ['oxygen_bay']), proposes('h8', 'H-08', ['ada_cot'])];
  const scene = sceneFromDrill(twoSites(['ada_cot']), fresh(taken, [both('CAPACITY_EXHAUSTED:ada_cot')]));
  const free = freeBays(sites(scene));
  assert.deepEqual([free.oxygen_bay, free.ada_cot], [0, 1], 'Site B still has its ADA cot');
  const [stranded] = scene.plan.unplaced;
  assert.equal(stranded.reason, 'No powered O2 bay left in range');
  assert.equal(stranded.detail, 'The plan uses every open, hazard-clear powered O2 bay. A free ADA cot remains, but this household needs powered O2 bay + ADA cot together at one site.');
  assert.doesNotMatch(`${stranded.reason} ${stranded.detail}`, /No ADA cot|every open, hazard-clear ADA cot|higher-priority|scarcer/);
}));

pending.push(test('when every bay it needs is free somewhere but never at one site, the household is told exactly that', () => {
  const apart = { ...drill([]), shelters: [shelter('sa', 'A', ['oxygen_bay', 'ada_cot']), shelter('sb', 'B', ['oxygen_bay']), shelter('sc', 'C', ['oxygen_bay', 'ada_cot'])] };
  const taken = [proposes('h1', 'H-01', ['oxygen_bay']), proposes('h8', 'H-08', ['ada_cot'], 'C'), proposes('h9', 'H-09', ['oxygen_bay'], 'C')];
  const scene = sceneFromDrill(apart, fresh(taken, [both('CAPACITY_EXHAUSTED:ada_cot')]));
  const free = freeBays(sites(scene));
  assert.deepEqual([free.oxygen_bay, free.ada_cot], [1, 1]);
  const [stranded] = scene.plan.unplaced;
  assert.equal(stranded.reason, 'No site has powered O2 bay + ADA cot free together');
  assert.equal(stranded.detail, 'Each is free somewhere, but no open, hazard-clear site has powered O2 bay + ADA cot free together.');
}));

pending.push(test('when both bays it needs are gone, both are named', () => {
  const taken = [proposes('h1', 'H-01', ['oxygen_bay']), proposes('h8', 'H-08', ['ada_cot'])];
  const [stranded] = sceneFromDrill(twoSites(['general_cot']), fresh(taken, [both('CAPACITY_EXHAUSTED:ada_cot')])).plan.unplaced;
  assert.equal(stranded.reason, 'No powered O2 bay or ADA cot left in range');
  assert.equal(stranded.detail, 'The plan uses every open, hazard-clear powered O2 bay and ADA cot.');
}));

pending.push(test('a drill link carries a chosen priority, leaves the default out, and falls back to the default for one it does not know', () => {
  const [first, second] = PRIORITY_ORDERS;
  assert.equal(drillLink({ drill: 'd-1', priority: first.id }), '#drill=d-1');
  assert.equal(drillLink({ drill: 'd-1', priority: second.id }), `#drill=d-1&priority=${second.id}`);
  for (const order of PRIORITY_ORDERS) assert.deepEqual(readDrillLink(drillLink({ drill: 'd-1', priority: order.id })), { drill: 'd-1', priority: order.id });
  assert.deepEqual(readDrillLink('#drill=d-1&priority=nonsense'), { drill: 'd-1', priority: first.id });
  assert.equal(readDrillLink('#priority=access'), null);
  assert.equal(readDrillLink(''), null);
}));

pending.push(test('the packing list names a service animal only for a household that has one', () => {
  assert.equal(whatToBring(['ada_cot']), 'Bring medications for 3 days, chargers for medical devices, and ID if you have it. Show your boarding token at the intake desk.');
  assert.equal(whatToBring(['general_cot', 'animal_bay']), 'Bring medications for 3 days, chargers for medical devices, ID if you have it, and your service animal’s leash and food. Show your boarding token at the intake desk.');
  for (const needs of [['ada_cot'], ['oxygen_bay', 'ada_cot'], ['dialysis_transfer'], ['general_cot']] as const) assert.doesNotMatch(whatToBring([...needs]), /pet|animal|leash/i, needs.join());
}));

await Promise.all(pending);
