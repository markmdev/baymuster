import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { createClient } from '@aws-amplifygen3/backend-client-js';
import { KEY, startStack, type Stack } from '../../local-backend/tests/support.ts';
import { startLiveDrill } from '../src/calls.ts';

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
