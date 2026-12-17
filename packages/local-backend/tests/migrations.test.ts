import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { migrate, migrationFiles } from '../src/migrate.ts';
import { startDrill, startStack, type Stack } from './support.ts';
import { recordProof } from './proof.ts';

let stack: Stack;
before(async () => {
  stack = await startStack('migrations');
});
after(async () => {
  await stack.close();
});

const q = async (sql: string) => (await stack.admin.query(sql)).rows;

test('the chain runs on PostgreSQL 17 with PostGIS and btree_gist in the extensions schema', async () => {
  const [{ v }] = await q(`select current_setting('server_version_num')::int as v`);
  assert.ok(v >= 170000 && v < 180000);
  const ext = await q(`select e.extname, e.extversion, n.nspname from pg_extension e join pg_namespace n on n.oid = e.extnamespace
    where e.extname in ('postgis', 'btree_gist') order by 1`);
  assert.deepEqual(ext.map((e) => [e.extname, e.nspname]), [['btree_gist', 'extensions'], ['postgis', 'extensions']]);
  const [{ version }] = await q(`select version()`);
  const [{ postgis }] = await q(`select extensions.postgis_full_version() as postgis`);
  const part = (name: string) => new RegExp(`${name}="([^" ]+)`).exec(postgis)?.[1];
  recordProof('platform', {
    postgres: version.split(' on ')[0], postgis_full: `PostGIS ${part('POSTGIS')} · GEOS ${part('GEOS')} · PROJ ${part('PROJ')}`,
    extensions: Object.fromEntries(ext.map((e) => [e.extname, e.extversion])),
    migrations: stack.migrations.map((m) => `${m.name} ${m.checksum.slice(0, 12)}`),
  });
});

test('reapplying the unchanged chain is a no-op with matching checksums', async () => {
  const again = await migrate(stack.databaseUrl);
  assert.deepEqual(again, stack.migrations);
});

test('every public table has RLS on and no policy is USING (true)', async () => {
  const off = await q(`select relname from pg_class where relnamespace = 'public'::regnamespace and relkind = 'r' and not relrowsecurity`);
  assert.deepEqual(off, []);
  const open = await q(`select tablename, policyname from pg_policies where schemaname = 'public' and (qual = 'true' or with_check = 'true')`);
  assert.deepEqual(open, []);
});

test('every foreign key leads a whole-table index, as the hosted database lint asks', async () => {
  const bare = await q(`select c.conrelid::regclass::text || ' ' || pg_get_constraintdef(c.oid) as fk from pg_constraint c
    where c.contype = 'f' and c.connamespace = 'public'::regnamespace and not exists (
      select 1 from pg_index i where i.indrelid = c.conrelid and i.indpred is null
        and (i.indkey::int2[])[0:cardinality(c.conkey) - 1] @> c.conkey and c.conkey @> (i.indkey::int2[])[0:cardinality(c.conkey) - 1])
    order by 1`);
  assert.deepEqual(bare.map((r) => r.fk), []);
});

test('anon reaches only the published replay table and no function', async () => {
  const tables = await q(`select table_name, privilege_type from information_schema.role_table_grants
    where grantee = 'anon' and table_schema = 'public' order by 1, 2`);
  assert.deepEqual(tables, [{ table_name: 'replay_snapshots', privilege_type: 'SELECT' }]);
  const fns = await q(`select p.proname from pg_proc p where p.pronamespace in ('public'::regnamespace, 'private'::regnamespace)
    and has_function_privilege('anon', p.oid, 'execute') order by 1`);
  assert.deepEqual(fns, []);
  const writes = await q(`select table_name, privilege_type from information_schema.role_table_grants
    where grantee = 'authenticated' and table_schema = 'public' and privilege_type <> 'SELECT'`);
  assert.deepEqual(writes, [], 'every write goes through a checked RPC');
});

test('elevated functions live only in private, pin search_path and are never served by /rest/rpc', async () => {
  const definers = await q(`select n.nspname, p.proname, p.proconfig from pg_proc p join pg_namespace n on n.oid = p.pronamespace
    where p.prosecdef and n.nspname in ('public', 'private')`);
  assert.ok(definers.length > 0);
  for (const f of definers) {
    assert.equal(f.nspname, 'private', `${f.proname} is SECURITY DEFINER outside private`);
    assert.ok((f.proconfig ?? []).some((c: string) => c.startsWith('search_path=')), `${f.proname} pins search_path`);
  }
  const r = await stack.rpc(await stack.session(), 'seed_drill', { p_drill_id: '00000000-0000-0000-0000-000000000000' });
  assert.equal(r.status, 404);
  assert.equal(r.body.code, 'PGRST202');
});

test('migration files follow the hosted naming rule, and a wrong name is refused before anything runs', async () => {
  assert.ok(stack.migrations.length >= 8);
  for (const m of stack.migrations) assert.match(m.name, /^\d{14}_[a-z0-9_]+\.sql$/);
  const dir = await mkdtemp(join(tmpdir(), 'baymuster-migrations-'));
  await writeFile(join(dir, '0001_schema.sql'), 'select 1;');
  await assert.rejects(migrationFiles(dir), /naming_error: 0001_schema\.sql/);
});

test('the planner needs no TEMP privilege: preview works with TEMP revoked from every app role', async () => {
  const [row] = await q(`select has_database_privilege('authenticated', current_database(), 'TEMP') as authenticated,
    has_database_privilege('anon', current_database(), 'TEMP') as anon`);
  assert.deepEqual(row, { authenticated: false, anon: false });
  const d = await startDrill(stack);
  const plan = await stack.rpc(d.lead, 'preview_dispatch_wave', { p_drill_id: d.drillId, p_hazard_id: d.hazardId });
  assert.equal(plan.status, 200);
  assert.equal(plan.body.placed_count, 19);
  recordProof('no_temp_privilege', { authenticated_has_temp: row.authenticated, preview_placed: plan.body.placed_count });
});

test('the migration chain publishes its own public replay: computed in SQL, redacted, readable by anon', async () => {
  const r = await stack.get(null, 'replay_snapshots?select=fixture_version,source_commit,summary');
  assert.equal(r.status, 200);
  assert.equal(r.body.length, 1);
  const { summary } = r.body[0];
  assert.equal(summary.plan.placed_count, 19);
  assert.equal(summary.plan.upper_bound, 19);
  assert.deepEqual(summary.plan.greedy_baseline, { placed_count: 18, stranded_case_refs: ['H-02', 'H-05'] });
  assert.equal(summary.households.length, 24);
  const registry = await q('select display_name, street_address, case_notes from public.household_registry');
  const blob = JSON.stringify(summary);
  const leaked = registry.flatMap((h) => [h.display_name, h.street_address, h.case_notes]).filter((v) => v && blob.includes(v));
  assert.deepEqual(leaked, []);
  assert.ok(!/"(id|household_id|shelter_id|slot_ids)"/.test(blob), 'no row ids in the public summary');
  recordProof('public_replay', { placed: summary.plan.placed_count, households: summary.households.length, private_fields_found: leaked.length });
});
