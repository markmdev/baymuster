import { readFile, readdir } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import pg from 'pg';

const packageRoot = fileURLToPath(new URL('..', import.meta.url));
const migrationsDir = join(packageRoot, '..', '..', 'migrations');
const MIGRATION_NAME = /^\d{14}_[a-z0-9_]+\.sql$/;

export const DEFAULT_DATABASE_URL = 'postgres://postgres@127.0.0.1:5439/baymuster_local';

export type AppliedMigration = { name: string; checksum: string };

export async function createFreshDatabase(adminUrl: string, name: string): Promise<string> {
  if (!/^[a-z0-9_]+$/.test(name)) throw new Error(`unsafe database name ${name}`);
  const admin = new pg.Client({ connectionString: adminUrl });
  await admin.connect();
  try {
    await admin.query(`drop database if exists ${name} with (force)`);
    await admin.query(`create database ${name}`);
  } finally {
    await admin.end();
  }
  const url = new URL(adminUrl);
  url.pathname = `/${name}`;
  return url.toString();
}

export async function migrationFiles(dir = migrationsDir): Promise<string[]> {
  const files = (await readdir(dir)).filter((f) => f.endsWith('.sql')).sort();
  for (const name of files) {
    if (!MIGRATION_NAME.test(name)) throw new Error(`naming_error: ${name} is not <14-digit UTC timestamp>_<description>.sql`);
  }
  return files;
}

export async function migrate(databaseUrl: string, dir = migrationsDir): Promise<AppliedMigration[]> {
  const files = await migrationFiles(dir);
  const client = new pg.Client({ connectionString: databaseUrl });
  await client.connect();
  try {
    await client.query(await readFile(join(packageRoot, 'platform.sql'), 'utf8'));
    const applied: AppliedMigration[] = [];
    for (const name of files) {
      const sql = await readFile(join(dir, name), 'utf8');
      const checksum = createHash('sha256').update(sql).digest('hex');
      const { rows } = await client.query('select checksum from amplify.migrations where name = $1', [name]);
      if (rows[0]) {
        if (rows[0].checksum !== checksum) throw new Error(`checksum_mismatch: ${name} changed after it was applied`);
        applied.push({ name, checksum });
        continue;
      }
      await client.query('begin');
      try {
        await client.query(sql);
        await client.query('insert into amplify.migrations (name, checksum) values ($1, $2)', [name, checksum]);
        await client.query('commit');
      } catch (error) {
        await client.query('rollback');
        throw new Error(`${name}: ${(error as Error).message}`, { cause: error });
      }
      applied.push({ name, checksum });
    }
    return applied;
  } finally {
    await client.end();
  }
}

if (import.meta.main) {
  const url = process.env.DATABASE_URL ?? DEFAULT_DATABASE_URL;
  const target = process.argv.includes('--fresh')
    ? await createFreshDatabase(url.replace(/\/[^/]*$/, '/postgres'), new URL(url).pathname.slice(1))
    : url;
  for (const m of await migrate(target)) console.log(`${m.name}  ${m.checksum.slice(0, 12)}`);
}
