import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startStack, startDrill, type Stack } from './support.ts';
import { recordProof } from './proof.ts';

let stack: Stack;
before(async () => {
  stack = await startStack('bench');
});
after(async () => {
  await stack.close();
});

const pct = (xs: number[], p: number) => {
  const s = [...xs].sort((a, b) => a - b);
  return +s[Math.min(s.length - 1, Math.ceil((p / 100) * s.length) - 1)].toFixed(2);
};

function findNodes(node: any, out: any[] = []): any[] {
  out.push(node);
  for (const child of node.Plans ?? []) findNodes(child, out);
  return out;
}

test('10,000 synthetic households: the meter-buffer query uses the GiST index', async () => {
  const d = await startDrill(stack);
  await stack.admin.query(`select setseed(0.42)`);
  await stack.admin.query(
    `insert into public.household_registry (drill_id, case_ref, display_name, street_address, geog, needs, triage_priority)
     select $1, 'H-' || lpad((1000 + g)::text, 5, '0'), 'Synthetic ' || g, 'synthetic',
       extensions.st_setsrid(extensions.st_makepoint(-123.10 + random() * 0.80, 38.10 + random() * 0.70), 4326)::extensions.geography,
       '{general_cot}', 4
     from generate_series(1, 10000) g`, [d.drillId]);
  await stack.admin.query('analyze public.household_registry');
  const sql = `select count(*) from public.household_registry h join public.hazard_zones z on z.id = $1
    where h.drill_id = $2 and extensions.st_dwithin(h.geog, z.geog, z.buffer_meters)`;
  const { rows: [plan] } = await stack.admin.query(`explain (analyze, buffers, format json) ${sql}`, [d.hazardId, d.drillId]);
  const root = plan['QUERY PLAN'][0];
  const nodes = findNodes(root.Plan);
  const indexNode = nodes.find((n) => n['Index Name'] === 'household_registry_geog_idx');
  assert.ok(indexNode, `plan uses household_registry_geog_idx: ${nodes.map((n) => n['Node Type']).join(' > ')}`);
  const timings: number[] = [];
  let matched = 0;
  for (let i = 0; i < 20; i++) {
    const t0 = performance.now();
    matched = Number((await stack.admin.query(sql, [d.hazardId, d.drillId])).rows[0].count);
    timings.push(performance.now() - t0);
  }
  const { rows: [{ seq }] } = await stack.admin.query(`select count(*)::int seq from public.household_registry h, public.hazard_zones z
    where z.id = $1 and h.drill_id = $2 and extensions.st_distance(h.geog, z.geog) <= z.buffer_meters`, [d.hazardId, d.drillId]);
  assert.equal(matched, seq, 'index result matches an exhaustive ST_Distance scan');
  recordProof('spatial_bench', {
    rows: 10024, matched_in_buffer: matched, plan_nodes: nodes.map((n) => `${n['Node Type']}${n['Index Name'] ? ` (${n['Index Name']})` : ''}`),
    explain_execution_ms: +root['Execution Time'].toFixed(3), explain_planning_ms: +root['Planning Time'].toFixed(3),
    query_p50_ms: pct(timings, 50), query_p95_ms: pct(timings, 95),
  });
});

test('warm preview and confirm latency on the 24-household fixture over the Data API', async () => {
  const d = await startDrill(stack);
  const http: number[] = [];
  const sqlMs: number[] = [];
  for (let i = 0; i < 20; i++) {
    const t0 = performance.now();
    const r = await stack.rpc(d.lead, 'preview_dispatch_wave', { p_drill_id: d.drillId, p_hazard_id: d.hazardId });
    http.push(performance.now() - t0);
    assert.equal(r.body.placed_count, 19);
    sqlMs.push(Number(r.body.elapsed_ms));
  }
  const confirms: number[] = [];
  for (let i = 0; i < 20; i++) {
    const fresh = await startDrill(stack);
    const plan = (await stack.rpc(fresh.lead, 'preview_dispatch_wave', { p_drill_id: fresh.drillId, p_hazard_id: fresh.hazardId })).body;
    const t0 = performance.now();
    const r = await stack.rpc(fresh.lead, 'confirm_dispatch_wave', {
      p_drill_id: fresh.drillId, p_hazard_id: fresh.hazardId, p_expected_state_version: plan.state_version,
      p_idempotency_key: `bench-confirm-${i}-0000`, p_plan_json: plan.assignments });
    confirms.push(performance.now() - t0);
    assert.equal(r.body.ok, true);
  }
  assert.ok(pct(http, 95) <= 1000, 'preview p95 within 1 s');
  assert.ok(pct(confirms, 95) <= 2000, 'confirm p95 within 2 s');
  recordProof('latency_local', {
    preview_http_p50_ms: pct(http, 50), preview_http_p95_ms: pct(http, 95),
    preview_sql_p50_ms: pct(sqlMs, 50), preview_sql_p95_ms: pct(sqlMs, 95),
    confirm_http_p50_ms: pct(confirms, 50), confirm_http_p95_ms: pct(confirms, 95), runs: 20,
    note: 'Loopback only: no network, TLS or cold wake.',
  });
});
