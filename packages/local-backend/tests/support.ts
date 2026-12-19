import { randomBytes } from 'node:crypto';
import pg from 'pg';
import { createFreshDatabase, migrate, type AppliedMigration } from '../src/migrate.ts';
import { createGateway } from '../src/gateway.ts';

export const ADMIN_URL = process.env.ADMIN_DATABASE_URL ?? 'postgres://postgres@127.0.0.1:5439/postgres';
export const KEY = 'hpk_v1.local';

export type Response = { status: number; body: any; headers: Headers };

export async function startStack(name: string, trustedOrigins = ['http://127.0.0.1:5173']) {
  const databaseUrl = await createFreshDatabase(ADMIN_URL, `baymuster_test_${name}`);
  const migrations: AppliedMigration[] = await migrate(databaseUrl);
  const gateway = createGateway({ databaseUrl, publishableKey: KEY, trustedOrigins, poolSize: 40 });
  const port = await gateway.listen(0);
  const admin = new pg.Pool({ connectionString: databaseUrl, max: 4 });
  const base = `http://127.0.0.1:${port}`;

  async function call(method: string, path: string, token: string | null, body?: unknown, extra: Record<string, string> = {}): Promise<Response> {
    const headers: Record<string, string> = { apikey: KEY, 'content-type': 'application/json', ...extra };
    if (token) headers.authorization = `Bearer ${token}`;
    const res = await fetch(base + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
    const text = await res.text();
    return { status: res.status, body: text ? JSON.parse(text) : null, headers: res.headers };
  }

  async function signUp(): Promise<{ token: string; userId: string }> {
    const created = await call('POST', '/auth/sign-up/email', null,
      { email: `drill-${randomBytes(9).toString('hex')}@baymuster.invalid`, password: randomBytes(18).toString('base64url'), name: 'Drill visitor' });
    if (created.status !== 200) throw new Error(`sign-up failed ${created.status} ${JSON.stringify(created.body)}`);
    const minted = await call('GET', '/auth/token', null, undefined, { 'x-amplifygen3-session': `amplifygen3.session_token=${created.body.token}` });
    if (minted.status !== 200) throw new Error(`token failed ${minted.status}`);
    return { token: minted.body.token, userId: created.body.user.id };
  }

  return {
    base,
    databaseUrl,
    migrations,
    admin,
    call,
    signUp,
    session: async () => (await signUp()).token,
    rpc: (token: string | null, name: string, args: Record<string, unknown> = {}) => call('POST', `/rest/rpc/${name}`, token, args),
    get: (token: string | null, path: string) => call('GET', `/rest/${path}`, token),
    post: (token: string | null, path: string, body: unknown) => call('POST', `/rest/${path}`, token, body),
    patch: (token: string | null, path: string, body: unknown) => call('PATCH', `/rest/${path}`, token, body),
    del: (token: string | null, path: string) => call('DELETE', `/rest/${path}`, token),
    async close() {
      await admin.end();
      await gateway.close();
    },
  };
}

export type Stack = Awaited<ReturnType<typeof startStack>>;

export async function startDrill(stack: Stack) {
  const lead = await stack.session();
  const started = await stack.rpc(lead, 'start_live_drill');
  if (started.status !== 200 || !started.body.ok) throw new Error(`start_live_drill ${JSON.stringify(started.body)}`);
  const drillId: string = started.body.drill_id;
  const hazardId: string = started.body.hazard_id;
  const ids = async (sql: string) => Object.fromEntries((await stack.admin.query(sql, [drillId])).rows.map((r) => [r.k, r.id]));
  const shelters: Record<string, string> = await ids('select code k, id from public.shelters where drill_id = $1');
  const households: Record<string, string> = await ids('select case_ref k, id from public.household_registry where drill_id = $1');
  return { lead, drillId, hazardId, shelters, households };
}

export type Drill = Awaited<ReturnType<typeof startDrill>>;

export async function confirmPlan(stack: Stack, d: Drill, key: string) {
  const plan = (await stack.rpc(d.lead, 'preview_dispatch_wave', { p_drill_id: d.drillId, p_hazard_id: d.hazardId })).body;
  const wave = await stack.rpc(d.lead, 'confirm_dispatch_wave', {
    p_drill_id: d.drillId, p_hazard_id: d.hazardId, p_expected_state_version: plan.state_version, p_idempotency_key: key, p_plan_json: plan.assignments });
  if (!wave.body.ok) throw new Error(`confirm_dispatch_wave ${JSON.stringify(wave.body)}`);
  return { plan, wave: wave.body };
}

export async function joinAs(stack: Stack, d: Drill, args: Record<string, unknown>) {
  const invite = await stack.rpc(d.lead, 'create_drill_invite', { p_drill_id: d.drillId, ...args });
  if (!invite.body.ok) throw new Error(`create_drill_invite ${JSON.stringify(invite.body)}`);
  const token = await stack.session();
  const accepted = await stack.rpc(token, 'accept_drill_invite', { p_token: invite.body.token });
  if (!accepted.body.ok) throw new Error(`accept_drill_invite ${JSON.stringify(accepted.body)}`);
  return { token, invite: invite.body.token as string };
}

export function byCase(plan: any): Record<string, any> {
  return Object.fromEntries(plan.assignments.map((a: any) => [a.case_ref, a]));
}
