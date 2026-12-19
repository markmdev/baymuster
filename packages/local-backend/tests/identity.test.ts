import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { KEY, confirmPlan, joinAs, startStack, startDrill, type Stack, type Response } from './support.ts';
import { recordProof } from './proof.ts';

let stack: Stack;
const matrix: { persona: string; check: string; expect: string; got: string; pass: boolean }[] = [];

function note(persona: string, check: string, expect: string, got: string) {
  matrix.push({ persona, check, expect, got, pass: expect === got });
  assert.equal(got, expect, `${persona}: ${check}`);
}

const rows = (r: Response) => (r.status === 200 && Array.isArray(r.body) ? `${r.body.length} rows` : `HTTP ${r.status} ${r.body?.code ?? ''}`.trim());
const denied = (r: Response) => (r.status === 401 || r.status === 403 ? `denied ${r.body.code}` : `HTTP ${r.status} ${JSON.stringify(r.body).slice(0, 80)}`);

let w: {
  d1: Awaited<ReturnType<typeof startDrill>>;
  d2: Awaited<ReturnType<typeof startDrill>>;
  shelterA1: string; shelterB1: string; residentA1: string; residentB1: string; outsider: string;
  tokensA: string[]; tokensB: string[]; usedInvite: string;
};

before(async () => {
  stack = await startStack('identity');
  const d1 = await startDrill(stack);
  const d2 = await startDrill(stack);
  const { wave } = await confirmPlan(stack, d1, 'identity-wave-0001');
  await confirmPlan(stack, d2, 'identity-wave-0002');
  const persona = (args: Record<string, unknown>) => joinAs(stack, d1, args);
  const a = await persona({ p_role: 'shelter_supervisor', p_shelter_id: d1.shelters.A });
  const b = await persona({ p_role: 'shelter_supervisor', p_shelter_id: d1.shelters.B });
  const ra = await persona({ p_role: 'resident', p_household_id: d1.households['H-02'] });
  const rb = await persona({ p_role: 'resident', p_household_id: d1.households['H-09'] });
  const tokens = (code: string) => wave.assignments.filter((x: any) => x.shelter_id === d1.shelters[code]).map((x: any) => x.intake_token);
  w = { d1, d2, shelterA1: a.token, shelterB1: b.token, residentA1: ra.token, residentB1: rb.token, outsider: await stack.session(),
    tokensA: tokens('A'), tokensB: tokens('B'), usedInvite: ra.invite };
});

after(async () => {
  recordProof('rls_matrix', { checks: matrix.length, passed: matrix.filter((m) => m.pass).length, rows: matrix });
  await stack.close();
});

test('positive controls: every persona reads its own populated rows first', async () => {
  const { d1, d2 } = w;
  const hh = await stack.get(d1.lead, `household_registry?drill_id=eq.${d1.drillId}`);
  note('dispatch_1', 'household registry, own drill', '24 rows', rows(hh));
  assert.ok(hh.body.every((h: any) => h.drill_id === d1.drillId && h.display_name && h.street_address));
  note('dispatch_1', 'assignments, own drill', '19 rows', rows(await stack.get(d1.lead, `dispatch_assignments?drill_id=eq.${d1.drillId}`)));
  note('dispatch_1', 'briefs, all audiences', '8 rows', rows(await stack.get(d1.lead, `incident_briefs?drill_id=eq.${d1.drillId}`)));
  note('dispatch_2', 'household registry, own drill', '24 rows', rows(await stack.get(d2.lead, `household_registry?drill_id=eq.${d2.drillId}`)));

  const intakeA = await stack.rpc(w.shelterA1, 'list_shelter_intake', { p_drill_id: d1.drillId, p_shelter_id: d1.shelters.A });
  note('shelter_A1', 'intake list, Shelter A', `${w.tokensA.length} rows`, rows(intakeA));
  assert.deepEqual(intakeA.body.map((r: any) => r.intake_token).sort(), [...w.tokensA].sort());
  assert.deepEqual(Object.keys(intakeA.body[0]).sort(),
    ['allocated_slot_labels', 'assignment_id', 'checked_in_at', 'intake_token', 'required_equipment_tags', 'shelter_id', 'status', 'token_expires_at']);
  const registry = (await stack.admin.query('select display_name, street_address, case_notes from public.household_registry where drill_id = $1', [d1.drillId])).rows;
  const blob = JSON.stringify(intakeA.body);
  const leaked = registry.flatMap((r) => [r.display_name, r.street_address, r.case_notes]).filter((v) => v && blob.includes(v));
  note('shelter_A1', 'names, addresses or case notes in intake payload', '0 found', `${leaked.length} found`);
  const briefsA = await stack.get(w.shelterA1, `incident_briefs?drill_id=eq.${d1.drillId}`);
  note('shelter_A1', 'briefs visible', '1 rows', rows(briefsA));
  assert.equal(briefsA.body[0].shelter_id, d1.shelters.A);
  assert.equal(briefsA.body[0].audience, 'shelter_specific');
  const slotsA = await stack.get(w.shelterA1, `shelter_resource_slots?drill_id=eq.${d1.drillId}`);
  assert.ok(slotsA.body.length > 0 && slotsA.body.every((s: any) => s.shelter_id === d1.shelters.A));
  note('shelter_B1', 'intake list, Shelter B', `${w.tokensB.length} rows`, rows(await stack.rpc(w.shelterB1, 'list_shelter_intake', { p_drill_id: d1.drillId, p_shelter_id: d1.shelters.B })));

  const own = await stack.get(w.residentA1, 'household_registry');
  note('resident_A1', 'household registry', '1 rows', rows(own));
  assert.equal(own.body[0].case_ref, 'H-02');
  const placement = await stack.get(w.residentA1, 'dispatch_assignments');
  note('resident_A1', 'own placement', '1 rows', rows(placement));
  assert.equal(placement.body[0].shelter_id, d1.shelters.A);
  const notice = await stack.get(w.residentA1, 'incident_briefs');
  note('resident_A1', 'resident notice only', '1 rows', rows(notice));
  assert.equal(notice.body[0].audience, 'resident_notice');
  const ownB = await stack.get(w.residentB1, 'household_registry');
  note('resident_B1', 'household registry', '1 rows', rows(ownB));
  assert.equal(ownB.body[0].case_ref, 'H-09');
  note('anon', 'published replay summary', '1 rows', rows(await stack.get(null, 'replay_snapshots')));
});

test('negative controls: across drills, shelters, residents and anon', async () => {
  const { d1 } = w;
  const before = (await stack.admin.query(
    `select (select count(*) from public.dispatch_assignments)::int a, (select count(*) from public.drill_memberships)::int m,
            (select count(*) from public.dispatch_assignments where status = 'checked_in')::int c,
            (select string_agg(status, ',' order by code) from public.shelters where drill_id = $1) s`, [d1.drillId])).rows[0];

  for (const table of ['household_registry', 'dispatch_assignments', 'incident_briefs', 'shelters', 'drills', 'resource_reservations', 'drill_memberships', 'hazard_zones']) {
    note('dispatch_2', `${table} of drill_1`, '0 rows', rows(await stack.get(w.d2.lead, `${table}?drill_id=eq.${d1.drillId}`.replace('drills?drill_id', 'drills?id'))));
  }
  note('dispatch_2', 'preview drill_1', 'denied 42501', denied(await stack.rpc(w.d2.lead, 'preview_dispatch_wave', { p_drill_id: d1.drillId, p_hazard_id: d1.hazardId })));
  note('dispatch_2', 'close a drill_1 shelter', 'denied 42501', denied(await stack.rpc(w.d2.lead, 'set_shelter_status', { p_drill_id: d1.drillId, p_shelter_id: d1.shelters.A, p_status: 'closed' })));
  note('dispatch_2', 'mint invite into drill_1', 'denied 42501', denied(await stack.rpc(w.d2.lead, 'create_drill_invite', { p_drill_id: d1.drillId, p_role: 'shelter_supervisor', p_shelter_id: d1.shelters.A })));
  note('dispatch_2', 'confirm into drill_1', 'denied 42501', denied(await stack.rpc(w.d2.lead, 'confirm_dispatch_wave', {
    p_drill_id: d1.drillId, p_hazard_id: d1.hazardId, p_expected_state_version: 1, p_idempotency_key: 'cross-drill-0001', p_plan_json: [] })));
  note('dispatch_2', 'intake list of drill_1 Shelter A', 'denied 42501', denied(await stack.rpc(w.d2.lead, 'list_shelter_intake', { p_drill_id: d1.drillId, p_shelter_id: d1.shelters.A })));

  note('shelter_B1', 'intake list of Shelter A', 'denied 42501', denied(await stack.rpc(w.shelterB1, 'list_shelter_intake', { p_drill_id: d1.drillId, p_shelter_id: d1.shelters.A })));
  note('shelter_B1', 'mark a Shelter A token arrived', 'denied 42501', denied(await stack.rpc(w.shelterB1, 'mark_intake_arrived', { p_drill_id: d1.drillId, p_shelter_id: d1.shelters.A, p_intake_token: w.tokensA[0] })));
  note('shelter_B1', 'release a Shelter A token', 'denied 42501', denied(await stack.rpc(w.shelterB1, 'release_assignment', { p_drill_id: d1.drillId, p_shelter_id: d1.shelters.A, p_intake_token: w.tokensA[0] })));
  const smuggle = await stack.rpc(w.shelterB1, 'mark_intake_arrived', { p_drill_id: d1.drillId, p_shelter_id: d1.shelters.B, p_intake_token: w.tokensA[0] });
  note('shelter_B1', 'Shelter A token via own shelter id', 'TOKEN_NOT_EXPECTED_HERE', smuggle.body.code);
  note('shelter_A1', 'intake list of Shelter B', 'denied 42501', denied(await stack.rpc(w.shelterA1, 'list_shelter_intake', { p_drill_id: d1.drillId, p_shelter_id: d1.shelters.B })));
  note('shelter_A1', 'drill_invites incl. token hash column', 'denied 42501', denied(await stack.get(w.shelterA1, 'drill_invites')));
  for (const table of ['household_registry', 'dispatch_assignments', 'resource_reservations', 'dispatch_waves']) {
    note('shelter_A1', table, '0 rows', rows(await stack.get(w.shelterA1, table)));
  }
  note('shelter_A1', 'dispatch_only briefs', '0 rows', rows(await stack.get(w.shelterA1, 'incident_briefs?audience=eq.dispatch_only')));
  note('shelter_A1', 'Shelter B brief', '0 rows', rows(await stack.get(w.shelterA1, `incident_briefs?shelter_id=eq.${d1.shelters.B}`)));
  note('shelter_A1', 'preview', 'denied 42501', denied(await stack.rpc(w.shelterA1, 'preview_dispatch_wave', { p_drill_id: d1.drillId, p_hazard_id: d1.hazardId })));

  note('resident_A1', 'H-09 registry row', '0 rows', rows(await stack.get(w.residentA1, `household_registry?id=eq.${d1.households['H-09']}`)));
  note('resident_A1', 'H-09 placement', '0 rows', rows(await stack.get(w.residentA1, `dispatch_assignments?household_id=eq.${d1.households['H-09']}`)));
  note('resident_A1', 'shelter briefs', '0 rows', rows(await stack.get(w.residentA1, 'incident_briefs?audience=eq.shelter_specific')));
  note('resident_A1', 'intake list', 'denied 42501', denied(await stack.rpc(w.residentA1, 'list_shelter_intake', { p_drill_id: d1.drillId, p_shelter_id: d1.shelters.A })));
  note('resident_A1', 'mark own token arrived', 'denied 42501', denied(await stack.rpc(w.residentA1, 'mark_intake_arrived', { p_drill_id: d1.drillId, p_shelter_id: d1.shelters.A, p_intake_token: w.tokensA[0] })));

  for (const table of ['household_registry', 'dispatch_assignments', 'incident_briefs', 'drills', 'shelters', 'drill_memberships', 'resource_reservations', 'hazard_zones', 'shelter_resource_slots', 'dispatch_waves', 'drill_invites']) {
    note('anon', `read ${table}`, 'denied 42501', denied(await stack.get(null, table)));
  }
  for (const [fn, args] of [
    ['start_live_drill', {}], ['preview_dispatch_wave', { p_drill_id: d1.drillId, p_hazard_id: d1.hazardId }],
    ['confirm_dispatch_wave', { p_drill_id: d1.drillId, p_hazard_id: d1.hazardId, p_expected_state_version: 1, p_idempotency_key: 'anon-0001', p_plan_json: [] }],
    ['set_shelter_status', { p_drill_id: d1.drillId, p_shelter_id: d1.shelters.A, p_status: 'closed' }],
    ['accept_drill_invite', { p_token: w.usedInvite }], ['list_shelter_intake', { p_drill_id: d1.drillId, p_shelter_id: d1.shelters.A }],
    ['release_assignment', { p_drill_id: d1.drillId, p_shelter_id: d1.shelters.A, p_intake_token: w.tokensA[0] }],
  ] as const) {
    note('anon', `rpc ${fn}`, 'denied 42501', denied(await stack.rpc(null, fn, args)));
  }
  note('anon', 'write replay_snapshots', 'denied 42501', denied(await stack.post(null, 'replay_snapshots', { fixture_version: 'x', source_commit: 'x', summary: {} })));

  note('outsider', 'replay a used invite to claim a role', 'INVITE_INVALID_OR_USED', (await stack.rpc(w.outsider, 'accept_drill_invite', { p_token: w.usedInvite })).body.code);
  note('dispatch_1', 'mint a dispatch_lead invite', 'INVALID_ROLE', (await stack.rpc(w.d1.lead, 'create_drill_invite', { p_drill_id: d1.drillId, p_role: 'dispatch_lead' })).body.code);
  note('outsider', 'insert own dispatch_lead membership', 'denied 42501', denied(await stack.post(w.outsider, 'drill_memberships', { drill_id: d1.drillId, user_id: 'x', role: 'dispatch_lead' })));
  note('dispatch_1', 'direct insert into dispatch_assignments', 'denied 42501', denied(await stack.post(w.d1.lead, 'dispatch_assignments', { drill_id: d1.drillId })));
  note('dispatch_1', 'direct PATCH of a shelter', 'denied 42501', denied(await stack.patch(w.d1.lead, `shelters?id=eq.${d1.shelters.A}`, { status: 'closed' })));
  note('dispatch_1', 'direct DELETE of a household', 'denied 42501', denied(await stack.del(w.d1.lead, `household_registry?id=eq.${d1.households['H-01']}`)));

  const after = (await stack.admin.query(
    `select (select count(*) from public.dispatch_assignments)::int a, (select count(*) from public.drill_memberships)::int m,
            (select count(*) from public.dispatch_assignments where status = 'checked_in')::int c,
            (select string_agg(status, ',' order by code) from public.shelters where drill_id = $1) s`, [d1.drillId])).rows[0];
  assert.deepEqual(after, before, 'no negative control changed the database');
  note('database', 'state after all negative controls', 'unchanged', 'unchanged');
});

test('an invite for a second site is refused unspent, and an expired drill accepts none', async () => {
  const { d1 } = w;
  const invite = async (drill: typeof d1, code: string) =>
    (await stack.rpc(drill.lead, 'create_drill_invite', { p_drill_id: drill.drillId, p_role: 'shelter_supervisor', p_shelter_id: drill.shelters[code] })).body.token as string;
  const accept = async (who: string, token: string) => (await stack.rpc(who, 'accept_drill_invite', { p_token: token })).body;
  const first = await stack.session(), second = await stack.session();

  assert.equal((await accept(first, await invite(d1, 'C'))).ok, true);
  const forD = await invite(d1, 'D');
  assert.deepEqual(await accept(first, forD), { ok: false, code: 'ROLE_ALREADY_ASSIGNED' });
  assert.equal((await stack.rpc(first, 'list_shelter_intake', { p_drill_id: d1.drillId, p_shelter_id: d1.shelters.D })).status, 403);
  assert.equal((await stack.rpc(first, 'list_shelter_intake', { p_drill_id: d1.drillId, p_shelter_id: d1.shelters.C })).status, 200);
  const taken = await accept(second, forD);
  assert.deepEqual([taken.ok, taken.shelter_id], [true, d1.shelters.D], 'the refused invite is still good for someone else');
  assert.equal((await accept(first, await invite(d1, 'C'))).ok, true, 'a second link to the same desk opens it again');

  const d3 = await startDrill(stack);
  const stale = await invite(d3, 'A');
  await stack.admin.query(`update public.drills set expires_at = now() - interval '1 minute' where id = $1`, [d3.drillId]);
  assert.deepEqual(await accept(second, stale), { ok: false, code: 'INVITE_INVALID_OR_USED' });
  const { rows } = await stack.admin.query(
    `select (select count(*) from public.drill_invites where drill_id = $1 and used_at is not null)::int as spent,
            (select count(*) from public.drill_memberships where drill_id = $1 and role <> 'dispatch_lead')::int as joined`, [d3.drillId]);
  assert.deepEqual(rows[0], { spent: 0, joined: 0 });
});

test('session responses are private and no-store, so a volunteer never gets a dispatcher\'s cached bytes', async () => {
  const url = `${stack.base}/rest/household_registry?drill_id=eq.${w.d1.drillId}`;
  const lead = await fetch(url, { headers: { apikey: KEY, authorization: `Bearer ${w.d1.lead}` } });
  assert.equal(lead.headers.get('cache-control'), 'private, no-store');
  assert.equal((await lead.json()).length, 24);
  const volunteer = await fetch(url, { headers: { apikey: KEY, authorization: `Bearer ${w.shelterA1}` } });
  assert.equal(volunteer.headers.get('cache-control'), 'private, no-store');
  note('shelter_A1', 'same URL right after dispatcher read', '0 rows', `${(await volunteer.json()).length} rows`);
});

test('handoff roles cannot see the dispatcher identity or pending invites, including through the snapshot', async () => {
  const { d1, shelterA1, residentA1 } = w;
  const args = { p_drill_id: d1.drillId };
  const issued = await stack.rpc(d1.lead, 'create_drill_invite', { ...args, p_role: 'shelter_supervisor', p_shelter_id: d1.shelters.A });
  assert.equal(issued.body.ok, true);
  const lead = (await stack.rpc(d1.lead, 'drill_snapshot', args)).body;
  assert.ok(lead.drill.created_by);
  const invites = 'drill_invites?select=id,role,shelter_id,household_id,expires_at,used_at&drill_id=eq.' + d1.drillId;
  assert.ok((await stack.get(d1.lead, invites)).body.some((i: any) => i.used_at === null));
  assert.equal((await stack.get(d1.lead, 'drill_invites?select=token_hash')).status, 403);
  for (const token of [shelterA1, residentA1]) {
    const snapshot = await stack.rpc(token, 'drill_snapshot', args);
    assert.equal(snapshot.status, 200);
    assert.ok(!JSON.stringify(snapshot.body).includes(lead.drill.created_by));
    assert.ok(!snapshot.body.briefs.some((b: any) => b.audience === 'dispatch_only'));
    assert.deepEqual((await stack.get(token, 'drills?select=created_by')).body, []);
    assert.deepEqual((await stack.get(token, invites)).body, []);
    assert.equal((await stack.rpc(token, 'create_drill_invite', { ...args, p_role: 'resident', p_household_id: d1.households['H-02'] })).status, 403);
  }
});

test('a handoff cannot add a second role to the same sign-in or burn the invite on refusal', async () => {
  const { d1, shelterA1 } = w;
  const invite = await stack.rpc(d1.lead, 'create_drill_invite', {
    p_drill_id: d1.drillId, p_role: 'resident', p_household_id: d1.households['H-02'],
  });
  const accept = (token: string) => stack.rpc(token, 'accept_drill_invite', { p_token: invite.body.token });
  for (const token of [shelterA1, d1.lead]) {
    assert.deepEqual((await accept(token)).body, { ok: false, code: 'ROLE_ALREADY_ASSIGNED' });
    assert.equal((await stack.rpc(token, 'my_boarding_pass', { p_drill_id: d1.drillId })).status, 403);
  }
  const users = await Promise.all([stack.session(), stack.session()]);
  const attempts = await Promise.all(users.map(accept));
  assert.equal(attempts.filter((r) => r.body.ok).length, 1);
  assert.deepEqual(attempts.find((r) => !r.body.ok)?.body, { ok: false, code: 'INVITE_INVALID_OR_USED' });
});

test('an invite never outlives its drill and cannot be redeemed after its own expiry', async () => {
  const d = await startDrill(stack);
  const { rows: [drill] } = await stack.admin.query(
    "update public.drills set expires_at = now() + interval '10 minutes' where id = $1 returning expires_at", [d.drillId]);
  const issued = await stack.rpc(d.lead, 'create_drill_invite', {
    p_drill_id: d.drillId, p_role: 'resident', p_household_id: d.households['H-02'],
  });
  assert.equal(issued.body.ok, true);
  assert.equal(Date.parse(issued.body.expires_at), drill.expires_at.getTime());
  await stack.admin.query('update public.drill_invites set expires_at = now() where drill_id = $1', [d.drillId]);
  const accepted = await stack.rpc(await stack.session(), 'accept_drill_invite', { p_token: issued.body.token });
  assert.deepEqual(accepted.body, { ok: false, code: 'INVITE_INVALID_OR_USED' });
});
