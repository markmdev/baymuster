import { writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { DEFAULT_DATABASE_URL } from './migrate.ts';

const target = fileURLToPath(new URL('../../web/src/data/replay.json', import.meta.url));
const client = new pg.Client({ connectionString: process.env.DATABASE_URL ?? DEFAULT_DATABASE_URL });
await client.connect();
try {
  await client.query('begin');
  await client.query('set local role anon');
  const { rows } = await client.query('select fixture_version, summary from public.replay_snapshots order by published_at desc limit 1');
  await client.query('commit');
  if (!rows[0]) throw new Error('No published replay: run the migrations first');
  const { elapsed_ms: _elapsed, ...plan } = rows[0].summary.plan;
  await writeFile(target, JSON.stringify({ ...rows[0].summary, plan }, null, 1) + '\n');
  console.log(`Wrote the public replay (${plan.placed_count} of ${plan.eligible_count} placed) read as anon`);
} finally {
  await client.end();
}
