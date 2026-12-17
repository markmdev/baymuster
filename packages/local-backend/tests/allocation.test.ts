import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startStack, startDrill, byCase, type Stack } from './support.ts';
import { recordProof } from './proof.ts';

let stack: Stack;
before(async () => {
  stack = await startStack('allocation');
});
after(async () => {
  await stack.close();
});

const EXPECTED_INITIAL: Record<string, string> = {
  'H-01': 'C', 'H-02': 'A', 'H-03': 'A', 'H-04': 'E', 'H-06': 'B', 'H-07': 'D', 'H-08': 'E', 'H-09': 'B', 'H-10': 'A',
  'H-11': 'C', 'H-12': 'C', 'H-13': 'C', 'H-14': 'E', 'H-15': 'C', 'H-16': 'E', 'H-17': 'E', 'H-18': 'A', 'H-19': 'A', 'H-20': 'A',
};

function assertCompleteBundles(plan: any, slotKinds: Map<string, { kind: string; shelter: string }>) {
  for (const a of plan.assignments) {
    const kinds = a.slot_ids.map((id: string) => slotKinds.get(id)!.kind).sort();
    assert.deepEqual(kinds, [...a.needs].sort(), `${a.case_ref} bundle`);
    for (const id of a.slot_ids) assert.equal(slotKinds.get(id)!.shelter, a.shelter_id, `${a.case_ref} slot at its shelter`);
  }
  const all = plan.assignments.flatMap((a: any) => a.slot_ids);
  assert.equal(new Set(all).size, all.length, 'no slot used twice');
}

async function slotIndex(drillId: string) {
  const { rows } = await stack.admin.query('select id, kind, shelter_id from public.shelter_resource_slots where drill_id = $1', [drillId]);
  return new Map(rows.map((r) => [r.id, { kind: r.kind, shelter: r.shelter_id }]));
}

test('meter-based geography: boundary, just-inside and just-outside the 1,500 m buffer', async () => {
  const d = await startDrill(stack);
  const { rows } = await stack.admin.query(
    `select h.case_ref, extensions.st_distance(h.geog, z.geog) as m, extensions.st_dwithin(h.geog, z.geog, z.buffer_meters) as inside
       from public.household_registry h join public.hazard_zones z on z.drill_id = h.drill_id and z.is_active
      where h.drill_id = $1 and h.case_ref in ('H-19', 'H-20', 'H-21') order by h.case_ref`,
    [d.drillId],
  );
  const [edge, justIn, justOut] = rows;
  assert.ok(edge.m < 1, `H-19 sits on the perimeter (${edge.m} m)`);
  assert.ok(justIn.m > 1400 && justIn.m < 1500 && justIn.inside, `H-20 just inside (${justIn.m} m)`);
  assert.ok(justOut.m > 1500 && justOut.m < 1600 && !justOut.inside, `H-21 just outside (${justOut.m} m)`);
  recordProof('geography_boundary', { h19_m: +edge.m.toFixed(2), h20_m: +justIn.m.toFixed(1), h21_m: +justOut.m.toFixed(1) });
});

test('24-household Sonoma fixture: exact placements, one reason-coded overflow, hazard site excluded', async () => {
  const d = await startDrill(stack);
  const r = await stack.rpc(d.lead, 'preview_dispatch_wave', { p_drill_id: d.drillId, p_hazard_id: d.hazardId });
  assert.equal(r.status, 200);
  const plan = r.body;
  assert.equal(plan.eligible_count, 20);
  assert.equal(plan.placed_count, 19);
  assert.equal(plan.upper_bound, 19, 'placed count equals the capacity upper bound, so no plan places more');
  const placed = Object.fromEntries(plan.assignments.map((a: any) => [a.case_ref, a.shelter_code]));
  assert.deepEqual(placed, EXPECTED_INITIAL);
  assert.deepEqual(plan.unplaced.map((u: any) => [u.case_ref, u.reason_code]), [['H-05', 'CAPACITY_EXHAUSTED:dialysis_transfer']]);
  assert.deepEqual(plan.excluded_shelters.map((s: any) => [s.code, s.reason]), [['F', 'SHELTER_IN_HAZARD_BUFFER']]);
  assert.ok(!plan.assignments.some((a: any) => a.shelter_code === 'F'));
  const h01 = byCase(plan)['H-01'];
  assert.equal(h01.diverted_from_shelter_id, d.shelters.A);
  assert.match(h01.explanation, /only compatible site for H-02/);
  const heldFor = Object.fromEntries(plan.assignments.filter((a: any) => a.held_for.length).map((a: any) => [a.case_ref, a.held_for]));
  assert.deepEqual(heldFor, { 'H-01': ['H-02'], 'H-08': ['H-02'], 'H-09': ['H-02'] }, 'exactly three placements are diverted to hold a scarce bay');
  assert.ok(plan.assignments.every((a: any) => a.nearest_distance_m <= a.distance_m));
  assert.deepEqual(plan.greedy_baseline, { placed_count: 18, stranded_case_refs: ['H-02', 'H-05'] });
  assertCompleteBundles(plan, await slotIndex(d.drillId));
  recordProof('fixture_replay', {
    eligible: plan.eligible_count, placed: plan.placed_count, upper_bound: plan.upper_bound,
    unplaced: plan.unplaced.map((u: any) => `${u.case_ref} ${u.reason_code}`),
    greedy_placed: plan.greedy_baseline.placed_count, greedy_stranded: plan.greedy_baseline.stranded_case_refs,
    diversion: h01.explanation, scarcity_diversions: Object.keys(heldFor),
  });
});

test('closing Santa Rosa Veterans changes the plan deterministically', async () => {
  const d = await startDrill(stack);
  const before = (await stack.admin.query('select state_version from public.drills where id = $1', [d.drillId])).rows[0].state_version;
  const closed = await stack.rpc(d.lead, 'set_shelter_status', { p_drill_id: d.drillId, p_shelter_id: d.shelters.A, p_status: 'closed' });
  assert.equal(closed.body.ok, true);
  assert.equal(Number(closed.body.state_version), Number(before) + 1);
  const plan = (await stack.rpc(d.lead, 'preview_dispatch_wave', { p_drill_id: d.drillId, p_hazard_id: d.hazardId })).body;
  assert.ok(!plan.assignments.some((a: any) => a.shelter_code === 'A'), 'nothing goes to a closed site');
  assert.deepEqual(
    plan.unplaced.map((u: any) => [u.case_ref, u.reason_code]),
    [['H-04', 'CAPACITY_EXHAUSTED:dialysis_transfer'], ['H-05', 'CAPACITY_EXHAUSTED:dialysis_transfer'], ['H-02', 'SHELTER_CLOSED']],
  );
  assert.equal(byCase(plan)['H-03'].shelter_code, 'E');
  assert.equal(byCase(plan)['H-01'].shelter_code, 'C');
  assert.equal(plan.placed_count, 17);
  assertCompleteBundles(plan, await slotIndex(d.drillId));
  recordProof('closure_replan', { placed: plan.placed_count, unplaced: plan.unplaced.map((u: any) => `${u.case_ref} ${u.reason_code}`) });
});

test('moving the perimeter south puts Veterans inside the buffer and changes who is eligible', async () => {
  const d = await startDrill(stack);
  const { rows: [{ ring }] } = await stack.admin.query(`select ring from private.fixture_hazards where key = 'wind_shift_south'`);
  const moved = await stack.rpc(d.lead, 'set_hazard_zone', { p_drill_id: d.drillId, p_ring: ring, p_buffer_meters: 1500, p_label: 'Wind shift south' });
  assert.equal(moved.body.ok, true);
  const plan = (await stack.rpc(d.lead, 'preview_dispatch_wave', { p_drill_id: d.drillId, p_hazard_id: moved.body.hazard_id })).body;
  const { rows } = await stack.admin.query(
    `select h.case_ref from public.household_registry h join public.hazard_zones z on z.id = $2
      where h.drill_id = $1 and extensions.st_dwithin(h.geog, z.geog, z.buffer_meters) order by h.case_ref`,
    [d.drillId, moved.body.hazard_id],
  );
  const sqlEligible = rows.map((r) => r.case_ref);
  const planned = [...plan.assignments.map((a: any) => a.case_ref), ...plan.unplaced.map((u: any) => u.case_ref)].sort();
  assert.deepEqual(planned, sqlEligible, 'preview covers exactly the households a direct ST_DWithin query finds');
  assert.ok(sqlEligible.includes('H-21'), 'the just-outside household is now inside the moved buffer');
  assert.equal(sqlEligible.length, 21, 'all 20 original households stay within 1,500 m and H-21 joins');
  assert.deepEqual(plan.excluded_shelters.map((s: any) => [s.code, s.reason]).sort(), [['A', 'SHELTER_IN_HAZARD_BUFFER'], ['F', 'SHELTER_IN_HAZARD_BUFFER']]);
  assert.ok(!plan.assignments.some((a: any) => ['A', 'F'].includes(a.shelter_code)));
  assertCompleteBundles(plan, await slotIndex(d.drillId));
  recordProof('perimeter_move', { eligible: sqlEligible.length, placed: plan.placed_count, excluded: plan.excluded_shelters.map((s: any) => s.code) });
});

test('invalid, oversized and over-complex perimeters are refused and change nothing', async () => {
  const d = await startDrill(stack);
  const version = async () => (await stack.admin.query('select hazard_version, state_version from public.drills where id = $1', [d.drillId])).rows[0];
  const start = await version();
  const bowtie = [[-122.70, 38.46], [-122.65, 38.50], [-122.65, 38.46], [-122.70, 38.50], [-122.70, 38.46]];
  const r1 = await stack.rpc(d.lead, 'set_hazard_zone', { p_drill_id: d.drillId, p_ring: bowtie, p_buffer_meters: 1500 });
  assert.equal(r1.body.code, 'INVALID_POLYGON');
  assert.match(r1.body.detail, /Self-intersection/);
  const county = [[-123.5, 38.1], [-122.3, 38.1], [-122.3, 38.9], [-123.5, 38.9], [-123.5, 38.1]];
  const r2 = await stack.rpc(d.lead, 'set_hazard_zone', { p_drill_id: d.drillId, p_ring: county, p_buffer_meters: 1500 });
  assert.equal(r2.body.code, 'POLYGON_TOO_LARGE');
  const many = Array.from({ length: 70 }, (_, i) => [-122.7 + 0.02 * Math.cos((i / 69) * 2 * Math.PI), 38.48 + 0.02 * Math.sin((i / 69) * 2 * Math.PI)]);
  many[69] = many[0];
  const r3 = await stack.rpc(d.lead, 'set_hazard_zone', { p_drill_id: d.drillId, p_ring: many, p_buffer_meters: 1500 });
  assert.equal(r3.body.code, 'POLYGON_TOO_COMPLEX');
  const r4 = await stack.rpc(d.lead, 'set_hazard_zone', { p_drill_id: d.drillId, p_ring: [[1, 2], [3]], p_buffer_meters: 1500 });
  assert.equal(r4.body.code, 'INVALID_POLYGON');
  assert.deepEqual(await version(), start);
  const { rows } = await stack.admin.query('select count(*)::int n from public.hazard_zones where drill_id = $1', [d.drillId]);
  assert.equal(rows[0].n, 1);
  recordProof('polygon_rejections', { self_intersection: r1.body.code, oversized: r2.body.detail, over_complex: r3.body.code });
});

async function customDrill(spec: {
  shelters: { code: string; lat: number; lon: number; slots: Record<string, number> }[];
  households: { ref: string; lat: number; lon: number; needs: string[]; triage?: number }[];
}) {
  const { token: lead, userId: leadId } = await stack.signUp();
  const c = await stack.admin.connect();
  try {
    await c.query('begin');
    const drillId = (await c.query(`insert into public.drills (title, fixture_version, created_by) values ('custom', 'test', $1) returning id`, [leadId])).rows[0].id;
    await c.query(`insert into public.drill_memberships (drill_id, user_id, role) values ($1, $2, 'dispatch_lead')`, [drillId, leadId]);
    const shelters: Record<string, string> = {};
    for (const s of spec.shelters) {
      const id = (await c.query(
        `insert into public.shelters (drill_id, code, name, short_name, public_address, facility_source, geog)
         values ($1, $2, 'Site ' || $2, 'Site ' || $2, 'test', 'test', extensions.st_setsrid(extensions.st_makepoint($3, $4), 4326)::extensions.geography) returning id`,
        [drillId, s.code, s.lon, s.lat])).rows[0].id;
      shelters[s.code] = id;
      for (const [kind, n] of Object.entries(s.slots)) {
        await c.query(`insert into public.shelter_resource_slots (drill_id, shelter_id, kind, label)
          select $1, $2, $3, $3 || ' ' || $4 || g from generate_series(1, $5::int) g`, [drillId, id, kind, s.code, n]);
      }
    }
    const households: Record<string, string> = {};
    for (const h of spec.households) {
      households[h.ref] = (await c.query(
        `insert into public.household_registry (drill_id, case_ref, display_name, street_address, geog, needs, triage_priority)
         values ($1, $2, 'Test ' || $2, 'test', extensions.st_setsrid(extensions.st_makepoint($3, $4), 4326)::extensions.geography, $5, $6) returning id`,
        [drillId, h.ref, h.lon, h.lat, h.needs, h.triage ?? 3])).rows[0].id;
    }
    const hazardId = (await c.query(
      `insert into public.hazard_zones (drill_id, label, geog, buffer_meters, hazard_version)
       values ($1, 'test', extensions.st_geogfromtext('SRID=4326;POLYGON((-122.72 38.56,-122.68 38.56,-122.68 38.60,-122.72 38.60,-122.72 38.56))'), 6000, 1) returning id`,
      [drillId])).rows[0].id;
    await c.query('commit');
    return { lead, drillId, hazardId, shelters, households };
  } catch (error) {
    await c.query('rollback');
    throw error;
  } finally {
    c.release();
  }
}

const KM_LAT = 1 / 111.0;
test('two-bay counterexample: the flexible household is diverted so both are placed (0 stranded)', async () => {
  const s1 = { lat: 38.50, lon: -122.70 };
  const d = await customDrill({
    shelters: [
      { code: 'A', ...s1, slots: { oxygen_bay: 1, ada_cot: 1 } },
      { code: 'B', lat: s1.lat - 0.3 * KM_LAT, lon: s1.lon + 0.0169, slots: { oxygen_bay: 1 } },
    ],
    households: [
      { ref: 'H-01', lat: s1.lat + 1.2 * KM_LAT, lon: s1.lon, needs: ['oxygen_bay'], triage: 2 },
      { ref: 'H-02', lat: s1.lat + 2.4 * KM_LAT, lon: s1.lon, needs: ['oxygen_bay', 'ada_cot'], triage: 2 },
    ],
  });
  const plan = (await stack.rpc(d.lead, 'preview_dispatch_wave', { p_drill_id: d.drillId, p_hazard_id: d.hazardId })).body;
  const greedy = (await stack.rpc(d.lead, 'preview_dispatch_wave', { p_drill_id: d.drillId, p_hazard_id: d.hazardId, p_strategy: 'greedy_nearest' })).body;
  assert.equal(greedy.placed_count, 1);
  assert.deepEqual(greedy.unplaced.map((u: any) => u.case_ref), ['H-02'], 'nearest-first strands the wheelchair + O2 household');
  assert.equal(plan.placed_count, 2);
  assert.equal(plan.unplaced.length, 0);
  const a = byCase(plan);
  assert.equal(a['H-02'].shelter_code, 'A');
  assert.equal(a['H-01'].shelter_code, 'B');
  assert.equal(a['H-01'].diverted_from_shelter_id, d.shelters.A);
  const confirmed = await stack.rpc(d.lead, 'confirm_dispatch_wave', {
    p_drill_id: d.drillId, p_hazard_id: d.hazardId, p_expected_state_version: plan.state_version,
    p_idempotency_key: 'two-bay-0001', p_plan_json: plan.assignments,
  });
  assert.equal(confirmed.body.ok, true);
  const { rows } = await stack.admin.query(
    `select h.case_ref, s.code, a.diverted_from_shelter_id = $2 as diverted from public.dispatch_assignments a
       join public.household_registry h on h.id = a.household_id join public.shelters s on s.id = a.shelter_id
      where a.drill_id = $1 order by h.case_ref`, [d.drillId, d.shelters.A]);
  assert.deepEqual(rows.map((r) => [r.case_ref, r.code, r.diverted]), [['H-01', 'B', true], ['H-02', 'A', null]]);
  recordProof('two_bay', { greedy_placed: greedy.placed_count, baymuster_placed: plan.placed_count, h01_diverted: a['H-01'].explanation });
});

test('augmenting path moves an earlier placement when processing order alone would strand someone', async () => {
  const { rows: [{ r }] } = await stack.admin.query(`select private.alloc_try(
    '{"free": {"S1": {"oxygen_bay": 0, "ada_cot": 1}, "S2": {"oxygen_bay": 1}}, "assign": {"HA": "S1"}}'::jsonb,
    '{"needs": {"HA": {"oxygen_bay": 1}, "HB": {"oxygen_bay": 1, "ada_cot": 1}}, "compat": {"HA": ["S1", "S2"], "HB": ["S1"]}}'::jsonb,
    'HB', 3, '{}') as r`);
  assert.deepEqual(r.assign, { HA: 'S2', HB: 'S1' });
  assert.deepEqual(r.free, { S1: { oxygen_bay: 0, ada_cot: 0 }, S2: { oxygen_bay: 0 } });
  const { rows: [{ r: none }] } = await stack.admin.query(`select private.alloc_try(
    '{"free": {"S1": {"oxygen_bay": 0, "ada_cot": 1}, "S2": {"oxygen_bay": 1}}, "assign": {"HA": "S1"}}'::jsonb,
    '{"needs": {"HA": {"oxygen_bay": 1}, "HB": {"oxygen_bay": 1, "ada_cot": 1}}, "compat": {"HA": ["S1", "S2"], "HB": ["S1"]}}'::jsonb,
    'HB', 0, '{}') as r`);
  assert.equal(none, null, 'depth 0 (plain greedy) cannot place HB');
});

test('unserviceable bundle gets NO_COMPATIBLE_BUNDLE, never a silent drop', async () => {
  const d = await startDrill(stack);
  await stack.admin.query(
    `insert into public.household_registry (drill_id, case_ref, display_name, street_address, geog, needs, triage_priority)
     values ($1, 'H-25', 'Test', 'test', extensions.st_setsrid(extensions.st_makepoint(-122.69, 38.49), 4326)::extensions.geography,
       '{dialysis_transfer,animal_bay}', 1)`, [d.drillId]);
  const plan = (await stack.rpc(d.lead, 'preview_dispatch_wave', { p_drill_id: d.drillId, p_hazard_id: d.hazardId })).body;
  const u = plan.unplaced.find((x: any) => x.case_ref === 'H-25');
  assert.equal(u.reason_code, 'NO_COMPATIBLE_BUNDLE');
  assert.equal(plan.eligible_count, plan.placed_count + plan.unplaced_count, 'every eligible household is placed or reason-coded');
});

test('confirm refuses closed sites, hazard-buffer sites and incomplete bundles without writing', async () => {
  const d = await startDrill(stack);
  const plan = (await stack.rpc(d.lead, 'preview_dispatch_wave', { p_drill_id: d.drillId, p_hazard_id: d.hazardId })).body;
  const h02 = byCase(plan)['H-02'];
  const { rows: fSlots } = await stack.admin.query(`select id from public.shelter_resource_slots where shelter_id = $1 and kind = 'general_cot' limit 1`, [d.shelters.F]);
  const confirm = (items: unknown, key: string) => stack.rpc(d.lead, 'confirm_dispatch_wave', {
    p_drill_id: d.drillId, p_hazard_id: d.hazardId, p_expected_state_version: plan.state_version, p_idempotency_key: key, p_plan_json: items });
  const hazard = await confirm([{ household_id: d.households['H-10'], shelter_id: d.shelters.F, slot_ids: [fSlots[0].id] }], 'refuse-hazard');
  assert.equal(hazard.body.code, 'SHELTER_IN_HAZARD_BUFFER');
  const partial = await confirm([{ ...h02, slot_ids: [h02.slot_ids[0]] }], 'refuse-partial');
  assert.equal(partial.body.code, 'INCOMPLETE_BUNDLE');
  const outside = await confirm([{ household_id: d.households['H-21'], shelter_id: d.shelters.A, slot_ids: [byCase(plan)['H-10'].slot_ids[0]] }], 'refuse-outside');
  assert.equal(outside.body.code, 'HOUSEHOLD_NOT_IN_HAZARD_AREA');
  const elsewhere = await startDrill(stack);
  const h01 = byCase(plan)['H-01'];
  const foreign = await confirm([{ ...h01, diverted_from_shelter_id: elsewhere.shelters.A }], 'refuse-foreign-site');
  assert.equal(foreign.status, 200);
  assert.equal(foreign.body.code, 'INVALID_PLAN', 'a diverted-from site of another drill is a typed refusal, not a write conflict');
  assert.equal((await confirm([{ ...h01, held_for: ['H-99'] }], 'refuse-unknown-hold')).body.code, 'INVALID_PLAN');
  assert.equal((await confirm([{ ...h02, held_for: ['H-01'] }], 'refuse-hold-without-diversion')).body.code, 'INVALID_PLAN');
  await stack.rpc(d.lead, 'set_shelter_status', { p_drill_id: d.drillId, p_shelter_id: d.shelters.A, p_status: 'closed' });
  const closed = await confirm([h02], 'refuse-closed');
  assert.equal(closed.body.code, 'SHELTER_CLOSED');
  const { rows } = await stack.admin.query(
    `select (select count(*) from public.dispatch_assignments where drill_id = $1)::int a,
            (select count(*) from public.resource_reservations where drill_id = $1)::int r,
            (select count(*) from public.dispatch_waves where drill_id = $1)::int w`, [d.drillId]);
  assert.deepEqual(rows[0], { a: 0, r: 0, w: 0 });
});

test('a confirmed wave reads back whole from the drill snapshot: tokens, diversions and who each bay is held for', async () => {
  const d = await startDrill(stack);
  const plan = (await stack.rpc(d.lead, 'preview_dispatch_wave', { p_drill_id: d.drillId, p_hazard_id: d.hazardId })).body;
  const wave = await stack.rpc(d.lead, 'confirm_dispatch_wave', {
    p_drill_id: d.drillId, p_hazard_id: d.hazardId, p_expected_state_version: plan.state_version, p_idempotency_key: 'snapshot-wave-0001', p_plan_json: plan.assignments });
  assert.equal(wave.body.ok, true);
  const snapshot = (await stack.rpc(d.lead, 'drill_snapshot', { p_drill_id: d.drillId })).body;
  const stored = Object.fromEntries(snapshot.assignments.map((a: any) => [a.household_id, a]));
  assert.equal(snapshot.assignments.length, 19);
  for (const a of plan.assignments) {
    const row = stored[a.household_id];
    assert.deepEqual(
      [row.shelter_id, row.diverted_from_shelter_id, row.held_for, row.distance_m, row.nearest_distance_m, row.status],
      [a.shelter_id, a.diverted_from_shelter_id, a.held_for, a.distance_m, a.nearest_distance_m, 'dispatched'], a.case_ref);
    assert.match(row.intake_token, /^BM-[0-9A-Z]{6}$/);
  }
  assert.deepEqual(snapshot.assignments.filter((a: any) => a.held_for.length).map((a: any) => a.held_for), [['H-02'], ['H-02'], ['H-02']]);
  const rest = (await stack.rpc(d.lead, 'preview_dispatch_wave', { p_drill_id: d.drillId, p_hazard_id: d.hazardId })).body;
  assert.deepEqual([rest.eligible_count, rest.placed_count, rest.already_placed_count], [1, 0, 19], 'the next preview holds only who is left');
});
