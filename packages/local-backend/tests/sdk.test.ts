import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { createClient } from '@aws-amplifygen3/backend-client-js';
import { KEY, confirmPlan, startDrill, startStack, type Stack } from './support.ts';
import { recordProof } from './proof.ts';

let stack: Stack;
before(async () => {
  stack = await startStack('sdk');
});
after(async () => {
  await stack.close();
});

const visitor = () => ({
  email: `drill-${randomBytes(9).toString('hex')}@baymuster.invalid`, password: randomBytes(18).toString('base64url'), name: 'Drill visitor' });
const client = (storageKey: string) =>
  createClient<any>(stack.base, KEY, { auth: { authMode: 'token', sessionStore: 'memory', storageKey, crossTabSync: false } });

test('the official client signs a throwaway visitor up in token mode and runs a whole drill through /rest/rpc', async () => {
  const lead = client('dispatch');
  const signedUp = await lead.auth.signUp.email(visitor());
  assert.equal(signedUp.error, null);
  assert.equal(signedUp.data.session!.access_token.split('.').length, 3);

  const started = await lead.rpc('start_live_drill');
  assert.equal(started.error, null);
  assert.equal(started.data.ok, true);
  const drillId: string = started.data.drill_id;

  const shelters = await lead.from('shelters').select('code,short_name,status').eq('drill_id', drillId).order('code');
  assert.equal(shelters.error, null);
  assert.deepEqual(shelters.data!.map((s: any) => s.code), ['A', 'B', 'C', 'D', 'E', 'F']);
  assert.deepEqual(Object.keys(shelters.data![0]).sort(), ['code', 'short_name', 'status']);

  const one = await lead.from('shelters').select('code').eq('drill_id', drillId).eq('code', 'B').single();
  assert.deepEqual(one.data, { code: 'B' });
  const many = await lead.from('shelters').select('code').eq('drill_id', drillId).single();
  assert.equal(many.error!.code, 'PGRST116');

  const plan = await lead.rpc('preview_dispatch_wave', { p_drill_id: drillId, p_hazard_id: started.data.hazard_id });
  assert.equal(plan.data.placed_count, 19);
  const wave = await lead.rpc('confirm_dispatch_wave', {
    p_drill_id: drillId, p_hazard_id: started.data.hazard_id, p_expected_state_version: plan.data.state_version,
    p_idempotency_key: 'sdk-wave-0001', p_plan_json: plan.data.assignments });
  assert.equal(wave.data.ok, true);

  const unknown = await lead.rpc('seed_drill', { p_drill_id: drillId });
  assert.equal(unknown.error!.code, 'PGRST202');
  const noTable = await lead.from('no_such_table').select('*');
  assert.equal(noTable.error!.code, 'PGRST205');

  const outsider = client('outsider');
  await outsider.auth.signUp.email(visitor());
  const foreign = await outsider.from('household_registry').select('case_ref').eq('drill_id', drillId);
  assert.deepEqual(foreign.data, [], 'a second signed-in client is a different person');
  const refused = await outsider.rpc('preview_dispatch_wave', { p_drill_id: drillId, p_hazard_id: started.data.hazard_id });
  assert.equal(refused.status, 403);
  assert.equal(refused.error!.code, '42501');

  await lead.auth.signOut();
  const after = await lead.rpc('start_live_drill');
  assert.equal(after.status, 401);
  const replay = await lead.from('replay_snapshots').select('summary').limit(1).single();
  assert.equal(replay.data!.summary.plan.placed_count, 19, 'signed out, the public replay still reads');
  recordProof('sdk_contract', {
    client: '@aws-amplifygen3/backend-client-js 1.0.0', auth_mode: 'token', sign_up: 'throwaway email, session at once',
    drill_through_rpc: wave.data.assignments.length, second_client_rows: foreign.data!.length, signed_out_rpc_status: after.status });
});

test('the auth surface answers like the hosted one where the client depends on it', async () => {
  const noKey = await fetch(`${stack.base}/auth/get-session`);
  assert.equal(noKey.status, 401);
  const signedOut = await stack.call('GET', '/auth/get-session', null);
  assert.equal(signedOut.status, 200);
  assert.equal(signedOut.body, null);
  assert.equal((await stack.call('GET', '/auth/token', null)).status, 401);
  const who = visitor();
  const created = await stack.call('POST', '/auth/sign-up/email', null, who);
  assert.equal(created.status, 200);
  const lines = JSON.parse(created.headers.get('x-amplifygen3-set-session')!);
  assert.match(lines[0], /^amplifygen3\.session_token=.+; Max-Age=604800/);
  assert.equal((await stack.call('POST', '/auth/sign-up/email', null, who)).body.code, 'USER_ALREADY_EXISTS_USE_ANOTHER_EMAIL');
  assert.equal((await stack.call('POST', '/auth/sign-up/email', null, { ...visitor(), password: 'short' })).body.code, 'PASSWORD_TOO_SHORT');
  assert.equal((await stack.call('POST', '/auth/sign-in/email', null, { email: who.email, password: 'wrong-password' })).status, 401);
  assert.equal((await stack.call('POST', '/auth/sign-in/email', null, who)).status, 200);
  const forged = await stack.rpc(`${'x'.repeat(20)}.${'y'.repeat(20)}.${'z'.repeat(20)}`, 'start_live_drill');
  assert.equal(forged.status, 401);
});

test('browser calls are answered only for trusted origins, and the backend sits on its own origin', async () => {
  const preflight = (origin: string) => fetch(`${stack.base}/rest/rpc/start_live_drill`, {
    method: 'OPTIONS', headers: { origin, 'access-control-request-method': 'POST', 'access-control-request-headers': 'apikey,authorization,content-type' } });
  const ok = await preflight('http://127.0.0.1:5173');
  assert.equal(ok.status, 204);
  assert.equal(ok.headers.get('access-control-allow-origin'), 'http://127.0.0.1:5173');
  assert.match(ok.headers.get('access-control-allow-headers')!, /x-amplifygen3-session/);
  const stranger = await preflight('http://127.0.0.1:9999');
  assert.equal(stranger.headers.get('access-control-allow-origin'), null);
  const refused = await fetch(`${stack.base}/auth/get-session`, { headers: { origin: 'http://127.0.0.1:9999', apikey: KEY } });
  assert.equal(refused.status, 403);
  assert.equal((await fetch(`${stack.base}/health`)).status, 200);
  assert.equal((await fetch(`${stack.base}/`)).status, 404, 'the backend serves no pages');
});

test('boarding pass: a resident reads only their own placement, with the fire-perimeter clearance and what is being prepared', async () => {
  const d = await startDrill(stack);
  const before = await stack.rpc(d.lead, 'my_boarding_pass', { p_drill_id: d.drillId });
  assert.equal(before.status, 403, 'a dispatcher is not a resident');
  const { wave } = await confirmPlan(stack, d, 'pass-wave-0001');
  const join = async (caseRef: string) => {
    const invite = await stack.rpc(d.lead, 'create_drill_invite', { p_drill_id: d.drillId, p_role: 'resident', p_household_id: d.households[caseRef] });
    const token = await stack.session();
    assert.equal((await stack.rpc(token, 'accept_drill_invite', { p_token: invite.body.token })).body.ok, true);
    return token;
  };
  const h02 = await join('H-02');
  const pass = (await stack.rpc(h02, 'my_boarding_pass', { p_drill_id: d.drillId })).body;
  assert.equal(pass.ok, true);
  assert.equal(pass.placement.shelter.code, 'A');
  assert.deepEqual(pass.placement.prepared.map((p: any) => p.kind).sort(), ['ada_cot', 'oxygen_bay']);
  assert.ok(pass.placement.prepared.every((p: any) => p.held === true));
  assert.equal(pass.placement.outside_warning_area, true);
  assert.ok(Math.abs(pass.placement.perimeter_clearance_m - 2651) < 2, `Shelter A clears the perimeter by ${pass.placement.perimeter_clearance_m} m`);
  assert.equal(pass.placement.intake_token, wave.assignments.find((a: any) => a.household_id === d.households['H-02']).intake_token);
  const registry = (await stack.admin.query('select display_name, street_address, case_notes from public.household_registry where drill_id = $1', [d.drillId])).rows;
  const blob = JSON.stringify(pass);
  assert.deepEqual(registry.flatMap((r) => [r.display_name, r.street_address, r.case_notes]).filter((v) => v && blob.includes(v)), [], 'no name on the pass');

  const arrived = await stack.rpc(d.lead, 'mark_intake_arrived', { p_drill_id: d.drillId, p_shelter_id: d.shelters.A, p_intake_token: pass.placement.intake_token });
  assert.equal(arrived.body.ok, true);
  assert.equal((await stack.rpc(h02, 'my_boarding_pass', { p_drill_id: d.drillId })).body.placement.status, 'checked_in');

  const h05 = await join('H-05');
  const waiting = (await stack.rpc(h05, 'my_boarding_pass', { p_drill_id: d.drillId })).body;
  assert.equal(waiting.ok, true);
  assert.equal(waiting.placement, null, 'the unplaced household gets an honest pass with no shelter');
  assert.deepEqual(waiting.needs, ['dialysis_transfer']);
  recordProof('boarding_pass', { shelter: pass.placement.shelter.code, clearance_m: pass.placement.perimeter_clearance_m,
    prepared: pass.placement.prepared.map((p: any) => p.label), private_fields_found: 0, unplaced_household_pass: 'no shelter shown' });
});
