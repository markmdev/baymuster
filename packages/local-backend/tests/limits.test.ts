import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { startDrill, startStack, type Response, type Stack } from './support.ts';

let stack: Stack;
before(async () => { stack = await startStack('limits'); });
after(() => stack.close());

async function race(table: 'drills' | 'drill_invites', calls: (() => Promise<Response>)[]) {
  const gate = await stack.admin.connect();
  try {
    await gate.query('begin');
    // WHY: let every caller read the count but hold the first write until all requests overlap in Postgres.
    await gate.query(`lock table public.${table} in share mode`);
    const results = Promise.all(calls.map((call) => call()));
    try {
      const deadline = performance.now() + 5000;
      for (;;) {
        const { rows: [row] } = await stack.admin.query(
          `select count(*)::int as waiting from pg_stat_activity
            where datname = current_database() and state = 'active' and wait_event_type = 'Lock'`);
        if (row.waiting === calls.length) break;
        assert.ok(performance.now() < deadline, `only ${row.waiting} of ${calls.length} requests overlapped`);
      }
    } finally {
      await gate.query('rollback');
    }
    return await results;
  } finally {
    gate.release();
  }
}

test('concurrent handoffs at 49 invites issue exactly one more for that drill', async () => {
  const d = await startDrill(stack);
  const issue = () => stack.rpc(d.lead, 'create_drill_invite', {
    p_drill_id: d.drillId, p_role: 'shelter_supervisor', p_shelter_id: d.shelters.A,
  });
  for (let i = 0; i < 49; i++) assert.equal((await issue()).body.ok, true);
  const results = await race('drill_invites', Array(8).fill(issue));
  const { rows: [row] } = await stack.admin.query('select count(*)::int n from public.drill_invites where drill_id = $1', [d.drillId]);
  assert.equal(row.n, 50);
  assert.equal(results.filter((r) => r.body.ok).length, 1);
  for (const r of results) {
    assert.equal(r.status, 200);
    if (!r.body.ok) {
      assert.equal(r.body.code, 'INVITE_LIMIT');
      assert.match(r.body.detail, /50 links/);
      assert.ok(!('token' in r.body));
    }
  }
});

test('eight distinct visitors race for the last live drill, excluding expired drills and the published replay', async () => {
  const visitors = await Promise.all(Array.from({ length: 8 }, () => stack.signUp()));
  const count = async () => (await stack.admin.query(
    'select count(*)::int n from public.drills where not is_public_replay and expires_at > now()')).rows[0].n;
  await stack.admin.query(`insert into public.drills (title, fixture_version, expires_at)
    select 'Generated drill', 'test', now() + interval '1 day' from generate_series(1, $1::int)
    union all select 'Expired drill', 'test', now() - interval '1 day'`, [1999 - await count()]);
  assert.equal(await count(), 1999);
  const start = (token: string) => stack.rpc(token, 'start_live_drill');
  const results = await race('drills', visitors.map((v) => () => start(v.token)));
  const winners = results.filter((r) => r.body.ok);
  assert.deepEqual({ admitted: winners.length, active: await count() }, { admitted: 1, active: 2000 });
  const refusal = { ok: false, code: 'DRILL_CAPACITY', detail: 'Too many live drills right now.' };
  for (const r of results) {
    assert.equal(r.status, 200);
    if (!r.body.ok) assert.deepEqual(r.body, refusal);
  }
  const winner = winners[0];
  const { rows } = await stack.admin.query(
    `select d.id, d.created_by, m.role, h.id as hazard_id from public.drills d
       join public.drill_memberships m on m.drill_id = d.id and m.user_id = d.created_by
       join public.hazard_zones h on h.drill_id = d.id where d.created_by = any($1::text[])`, [visitors.map((v) => v.userId)]);
  assert.deepEqual(rows, [{ id: winner.body.drill_id, created_by: visitors[results.indexOf(winner)].userId,
    role: 'dispatch_lead', hazard_id: winner.body.hazard_id }]);
  const retry = visitors[results.findIndex((r) => !r.body.ok)].token;
  assert.deepEqual((await start(retry)).body, refusal);
  await stack.admin.query('update public.drills set expires_at = now() where id = $1', [winner.body.drill_id]);
  assert.equal((await start(retry)).body.ok, true);
  assert.equal(await count(), 2000);
});
