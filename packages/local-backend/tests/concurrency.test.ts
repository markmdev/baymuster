import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startStack, startDrill, byCase, type Stack } from './support.ts';
import { recordProof } from './proof.ts';

let stack: Stack;
before(async () => {
  stack = await startStack('concurrency');
});
after(async () => {
  await stack.close();
});

async function preview(d: Awaited<ReturnType<typeof startDrill>>) {
  const r = await stack.rpc(d.lead, 'preview_dispatch_wave', { p_drill_id: d.drillId, p_hazard_id: d.hazardId });
  assert.equal(r.status, 200);
  return r.body;
}

function confirm(d: Awaited<ReturnType<typeof startDrill>>, version: number, key: string, items: unknown[]) {
  return stack.rpc(d.lead, 'confirm_dispatch_wave', {
    p_drill_id: d.drillId, p_hazard_id: d.hazardId, p_expected_state_version: version, p_idempotency_key: key, p_plan_json: items,
  });
}

async function counts(drillId: string) {
  const { rows } = await stack.admin.query(
    `select (select count(*) from public.dispatch_waves where drill_id = $1)::int as waves,
            (select count(*) from public.dispatch_assignments where drill_id = $1)::int as assignments,
            (select count(*) from public.resource_reservations where drill_id = $1)::int as reservations,
            (select state_version from public.drills where id = $1)::int as state_version`, [drillId]);
  return rows[0];
}

async function integrity(drillId: string) {
  const { rows } = await stack.admin.query(
    `select
       (select count(*) from public.resource_reservations a join public.resource_reservations b
          on a.drill_id = b.drill_id and a.resource_slot_id = b.resource_slot_id and a.id < b.id
         where a.released_at is null and b.released_at is null and a.active_window && b.active_window)::int as overlaps,
       (select count(*) from public.dispatch_assignments a join public.household_registry h on h.id = a.household_id
         where a.drill_id = $1 and a.status in ('dispatched', 'in_transit', 'checked_in')
           and (select coalesce(array_agg(s.kind order by s.kind), '{}') from public.resource_reservations r
                  join public.shelter_resource_slots s on s.id = r.resource_slot_id
                 where r.assignment_id = a.id and r.released_at is null)
               <> (select array_agg(k order by k) from unnest(h.needs) k))::int as partial_bundles,
       (select count(*) from (select household_id from public.dispatch_assignments
          where drill_id = $1 and status in ('dispatched', 'in_transit', 'checked_in') group by household_id having count(*) > 1) x)::int as double_placed`,
    [drillId]);
  return rows[0];
}

test('10 concurrent confirms for the last oxygen bay, 3 fresh drills: 1 commit, 9 typed conflicts each', async () => {
  const runs = [];
  for (let run = 1; run <= 3; run++) {
    const d = await startDrill(stack);
    const plan = await preview(d);
    const h01 = byCase(plan)['H-01'];
    const first = await confirm(d, plan.state_version, `run${run}-hold-finley-o2`, [h01]);
    assert.equal(first.body.ok, true);
    const { rows: [slot] } = await stack.admin.query(`select id from public.shelter_resource_slots where shelter_id = $1 and kind = 'oxygen_bay'`, [d.shelters.A]);
    const contenders: string[] = [];
    for (let i = 0; i < 10; i++) {
      const { rows } = await stack.admin.query(
        `insert into public.household_registry (drill_id, case_ref, display_name, street_address, geog, needs, triage_priority)
         values ($1, $2, 'Race ' || $2, 'synthetic', extensions.st_setsrid(extensions.st_makepoint(-122.69 + $3 * 0.001, 38.49), 4326)::extensions.geography, '{oxygen_bay}', 2)
         returning id`, [d.drillId, `H-${90 + i}`, i]);
      contenders.push(rows[0].id);
    }
    const version = (await counts(d.drillId)).state_version;
    const before = await counts(d.drillId);
    const started = performance.now();
    const results = await Promise.all(contenders.map(async (householdId, i) => {
      const t0 = performance.now();
      const r = await confirm(d, version, `run${run}-race-${i}`, [{ household_id: householdId, shelter_id: d.shelters.A, slot_ids: [slot.id] }]);
      return { ...r, startedMs: t0 - started, endedMs: performance.now() - started };
    }));
    const ok = results.filter((r) => r.status === 200 && r.body.ok);
    const conflicts = results.filter((r) => r.status === 200 && r.body.code === 'CAPACITY_CONFLICT');
    const fiveHundreds = results.filter((r) => r.status >= 500);
    const after = await counts(d.drillId);
    const check = await integrity(d.drillId);
    assert.equal(ok.length, 1, `run ${run} one commit`);
    assert.equal(conflicts.length, 9, `run ${run} nine typed conflicts`);
    assert.equal(fiveHundreds.length, 0);
    assert.deepEqual(check, { overlaps: 0, partial_bundles: 0, double_placed: 0 });
    assert.equal(after.waves - before.waves, 1);
    assert.equal(after.assignments - before.assignments, 1);
    assert.equal(after.reservations - before.reservations, 1);
    const { rows: holders } = await stack.admin.query(
      `select count(*)::int n from public.resource_reservations where resource_slot_id = $1 and released_at is null`, [slot.id]);
    assert.equal(holders[0].n, 1);
    const maxStart = Math.max(...results.map((r) => r.startedMs));
    const minEnd = Math.min(...results.map((r) => r.endedMs));
    runs.push({ run, committed: ok.length, capacity_conflicts: conflicts.length, http_5xx: fiveHundreds.length, ...check,
      all_in_flight_together: maxStart < minEnd, wall_ms: +Math.max(...results.map((r) => r.endedMs)).toFixed(1) });
  }
  recordProof('race_last_bay', runs);
});

test('PostgreSQL itself refuses an overlapping reservation with SQLSTATE 23P01', async () => {
  const d = await startDrill(stack);
  const plan = await preview(d);
  const h02 = byCase(plan)['H-02'];
  const r = await confirm(d, plan.state_version, 'direct-constraint-0001', [h02]);
  assert.equal(r.body.ok, true);
  const assignmentId = r.body.assignments[0].assignment_id;
  const heldSlot = h02.slot_ids[0];
  const freeSlot = byCase(plan)['H-10'].slot_ids[0];
  await assert.rejects(
    stack.admin.query(`insert into public.resource_reservations (drill_id, assignment_id, resource_slot_id) values ($1, $2, $3)`, [d.drillId, assignmentId, heldSlot]),
    (e: any) => e.code === '23P01' && e.constraint === 'resource_reservations_no_overlap',
  );
  await stack.admin.query(`insert into public.resource_reservations (drill_id, assignment_id, resource_slot_id) values ($1, $2, $3)`, [d.drillId, assignmentId, freeSlot]);
  await stack.admin.query(
    `insert into public.resource_reservations (drill_id, assignment_id, resource_slot_id, active_window, released_at)
     values ($1, $2, $3, tstzrange(now() - interval '2 days', now() - interval '1 day', '[)'), now() - interval '1 day')`,
    [d.drillId, assignmentId, heldSlot]);
  const { rows } = await stack.admin.query(`select count(*)::int n from public.resource_reservations where drill_id = $1`, [d.drillId]);
  assert.equal(rows[0].n, 4);
  recordProof('direct_23P01', { overlapping_insert: '23P01 resource_reservations_no_overlap', non_overlapping_inserts: 2 });
});

test('two concurrent waves place the same household into different slots: at most one active placement', async () => {
  const d = await startDrill(stack);
  const plan = await preview(d);
  const generalA = byCase(plan)['H-10'];
  const generalC = byCase(plan)['H-11'];
  const [one, two] = await Promise.all([
    confirm(d, plan.state_version, 'same-household-a', [{ household_id: d.households['H-10'], shelter_id: generalA.shelter_id, slot_ids: generalA.slot_ids }]),
    confirm(d, plan.state_version, 'same-household-c', [{ household_id: d.households['H-10'], shelter_id: generalC.shelter_id, slot_ids: generalC.slot_ids }]),
  ]);
  const codes = [one.body.ok ? 'ok' : one.body.code, two.body.ok ? 'ok' : two.body.code].sort();
  assert.deepEqual(codes, ['HOUSEHOLD_ALREADY_PLACED', 'ok']);
  const { rows } = await stack.admin.query(
    `select count(*)::int n from public.dispatch_assignments where drill_id = $1 and household_id = $2 and status in ('dispatched', 'in_transit', 'checked_in')`,
    [d.drillId, d.households['H-10']]);
  assert.equal(rows[0].n, 1);
  assert.deepEqual(await integrity(d.drillId), { overlaps: 0, partial_bundles: 0, double_placed: 0 });
  recordProof('same_household_race', { outcomes: codes, active_placements: rows[0].n });
});

test('a checked-in household past its window keeps its bays until an explicit release', async () => {
  const d = await startDrill(stack);
  const plan = await preview(d);
  const h02 = byCase(plan)['H-02'];
  const placed = await confirm(d, plan.state_version, 'overdue-0001', [h02]);
  const token = placed.body.assignments[0].intake_token;
  const arrived = await stack.rpc(d.lead, 'mark_intake_arrived', { p_drill_id: d.drillId, p_shelter_id: d.shelters.A, p_intake_token: token });
  assert.equal(arrived.body.ok, true);
  await stack.admin.query(
    `update public.resource_reservations set active_window = tstzrange(now() - interval '3 days', 'infinity', '[)') where drill_id = $1`, [d.drillId]);
  await stack.admin.query(`update public.dispatch_assignments set token_expires_at = now() - interval '2 days' where drill_id = $1`, [d.drillId]);
  const { rows: [{ id: o2Slot }] } = await stack.admin.query(`select id from public.shelter_resource_slots where shelter_id = $1 and kind = 'oxygen_bay'`, [d.shelters.A]);
  const version = () => counts(d.drillId).then((c) => c.state_version);
  const blocked = await confirm(d, await version(), 'overdue-0002', [{ household_id: d.households['H-01'], shelter_id: d.shelters.A, slot_ids: [o2Slot] }]);
  assert.equal(blocked.body.code, 'CAPACITY_CONFLICT', 'overdue check-in still holds the bay');
  const released = await stack.rpc(d.lead, 'release_assignment', { p_drill_id: d.drillId, p_shelter_id: d.shelters.A, p_intake_token: token });
  assert.equal(released.body.ok, true);
  assert.equal(released.body.slots_released, 2);
  const { rows } = await stack.admin.query(
    `select upper(active_window) <> 'infinity' and upper(active_window) <= now() as closed from public.resource_reservations where drill_id = $1`, [d.drillId]);
  assert.ok(rows.every((r) => r.closed));
  const after = await confirm(d, await version(), 'overdue-0003', [{ household_id: d.households['H-01'], shelter_id: d.shelters.A, slot_ids: [o2Slot] }]);
  assert.equal(after.body.ok, true);
  recordProof('overdue_hold', { while_overdue: blocked.body.code, released_slots: released.body.slots_released, after_release: 'ok' });
});

test('an expired check-in token is refused, while a resident already checked in keeps the bay until release', async () => {
  const d = await startDrill(stack);
  const plan = await preview(d);
  const placed = await confirm(d, plan.state_version, 'expired-0001', [byCase(plan)['H-02'], byCase(plan)['H-10']]);
  const token = (caseRef: string) => placed.body.assignments.find((a: any) => a.household_id === d.households[caseRef]).intake_token;
  const arrive = (caseRef: string) => stack.rpc(d.lead, 'mark_intake_arrived', { p_drill_id: d.drillId, p_shelter_id: d.shelters.A, p_intake_token: token(caseRef) });
  assert.equal((await arrive('H-02')).body.ok, true);
  await stack.admin.query(`update public.dispatch_assignments set token_expires_at = now() - interval '2 hours' where drill_id = $1`, [d.drillId]);

  const late = await arrive('H-10');
  assert.equal(late.status, 200);
  assert.deepEqual(late.body, { ok: false, code: 'TOKEN_EXPIRED' });
  const { rows } = await stack.admin.query(
    `select h.case_ref, a.status, (select count(*) from public.resource_reservations r where r.assignment_id = a.id and r.released_at is null)::int as held
       from public.dispatch_assignments a join public.household_registry h on h.id = a.household_id where a.drill_id = $1 order by 1`, [d.drillId]);
  assert.deepEqual(rows, [{ case_ref: 'H-02', status: 'checked_in', held: 2 }, { case_ref: 'H-10', status: 'dispatched', held: 1 }]);

  const released = await stack.rpc(d.lead, 'release_assignment', { p_drill_id: d.drillId, p_shelter_id: d.shelters.A, p_intake_token: token('H-10') });
  assert.equal(released.body.slots_released, 1, 'the desk can still free the bay of a household that never arrived');
  recordProof('expired_token', { unarrived: late.body.code, checked_in_bays_still_held: rows[0].held, released_after_expiry: released.body.slots_released });
});

test('10 concurrent starts by one visitor stop at the five-drill cap', async () => {
  const visitor = await stack.signUp();
  const results = await Promise.all(Array.from({ length: 10 }, () => stack.rpc(visitor.token, 'start_live_drill')));
  const created = results.filter((r) => r.body.ok).length;
  const refused = results.filter((r) => r.body.code === 'DRILL_LIMIT').length;
  const { rows } = await stack.admin.query(`select count(*)::int n from public.drills where created_by = $1`, [visitor.userId]);
  assert.deepEqual({ created, refused, rows: rows[0].n }, { created: 5, refused: 5, rows: 5 });
  recordProof('drill_cap_race', { concurrent_starts: results.length, created, refused });
});

test('replaying a committed wave with the same idempotency key returns it and writes nothing', async () => {
  const d = await startDrill(stack);
  const plan = await preview(d);
  const first = await confirm(d, plan.state_version, 'replay-key-0001', plan.assignments);
  assert.equal(first.body.ok, true);
  assert.equal(first.body.replayed, false);
  const before = await counts(d.drillId);
  const again = await confirm(d, plan.state_version, 'replay-key-0001', plan.assignments);
  assert.equal(again.body.ok, true);
  assert.equal(again.body.replayed, true);
  assert.equal(again.body.wave_id, first.body.wave_id);
  assert.deepEqual(again.body.assignments.map((a: any) => a.intake_token), first.body.assignments.map((a: any) => a.intake_token));
  assert.deepEqual(await counts(d.drillId), before);
  const d2 = await startDrill(stack);
  const plan2 = await preview(d2);
  const pair = await Promise.all([1, 2].map(() => confirm(d2, plan2.state_version, 'double-click-0001', plan2.assignments)));
  assert.equal(pair[0].body.wave_id, pair[1].body.wave_id);
  assert.deepEqual(pair.map((p) => p.body.replayed).sort(), [false, true]);
  assert.equal((await counts(d2.drillId)).waves, 1);
  recordProof('idempotent_replay', { placements: first.body.assignments.length, duplicate_rows_after_replay: 0, concurrent_double_submit_waves: 1 });
});

test('a confirm built on a stale state version is refused and leaves the database unchanged', async () => {
  const d = await startDrill(stack);
  const plan = await preview(d);
  await stack.rpc(d.lead, 'set_shelter_status', { p_drill_id: d.drillId, p_shelter_id: d.shelters.D, p_status: 'closed' });
  const before = await counts(d.drillId);
  const r = await confirm(d, plan.state_version, 'stale-0001', plan.assignments.filter((a: any) => a.shelter_code !== 'D'));
  assert.equal(r.status, 200);
  assert.equal(r.body.code, 'STALE_STATE_VERSION');
  assert.equal(Number(r.body.current_state_version), before.state_version);
  assert.deepEqual(await counts(d.drillId), before);
  assert.equal(before.assignments, 0);
  recordProof('stale_version', { code: r.body.code, expected: plan.state_version, current: before.state_version, rows_written: 0 });
});
