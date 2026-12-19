import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { createClient } from '@aws-amplifygen3/backend-client-js';
import { KEY, startStack, type Stack } from '../../local-backend/tests/support.ts';
import { BackendError, failureText, startLiveDrill } from '../src/calls.ts';

let stack: Stack;
before(async () => {
  stack = await startStack('visitor');
});
after(() => stack.close());

test('a visitor who has used all five drills starts a sixth as a fresh visitor', async () => {
  const client = createClient<any>(stack.base, KEY, { auth: { authMode: 'token', sessionStore: 'memory', storageKey: 'dispatch', crossTabSync: false } });
  const drills: string[] = [];
  for (let i = 0; i < 6; i++) drills.push((await startLiveDrill(client)).drill_id);
  assert.equal(new Set(drills).size, 6);
  const { rows } = await stack.admin.query('select created_by, count(*)::int n from public.drills where id = any($1::uuid[]) group by 1 order by 2', [drills]);
  assert.deepEqual(rows.map((r) => r.n), [1, 5], 'the cap still holds per visitor');
  const sixth = await client.rpc('drill_snapshot', { p_drill_id: drills[5] });
  assert.equal(sixth.data.my_roles[0].role, 'dispatch_lead', 'the browser leads the drill it just started');
});

test('a full service refuses a sixth start without signing the dispatcher out of the five existing drills', async () => {
  const client = createClient<any>(stack.base, KEY, { auth: { authMode: 'token', sessionStore: 'memory', storageKey: 'full', crossTabSync: false } });
  const first = await startLiveDrill(client);
  for (let n = 1; n < 5; n++) await startLiveDrill(client);
  await stack.admin.query(`insert into public.drills (title, fixture_version)
    select 'Generated drill', 'test' from generate_series(1, 2000 - (
      select count(*) from public.drills where expires_at > now() and not is_public_replay))`);
  let message = '';
  await assert.rejects(startLiveDrill(client), (e) => {
    assert.ok(e instanceof BackendError && e.code === 'DRILL_CAPACITY');
    message = failureText(e);
    return true;
  });
  const own = await client.rpc('drill_snapshot', { p_drill_id: first.drill_id });
  assert.equal(own.data.drill?.id, first.drill_id, 'the original dispatcher must still lead this drill');
  assert.equal(message, 'Too many live drills right now. (DRILL_CAPACITY)');
});
