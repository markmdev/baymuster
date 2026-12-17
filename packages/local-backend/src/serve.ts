import { spawn } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { createGateway } from './gateway.ts';
import { DEFAULT_DATABASE_URL, migrate } from './migrate.ts';
import { createSite, parseJsonc, type SiteConfig } from './site.ts';

const repoRoot = fileURLToPath(new URL('../../..', import.meta.url));
const webRoot = join(repoRoot, 'packages', 'web');
const dev = process.argv.includes('--dev');
const databaseUrl = process.env.DATABASE_URL ?? DEFAULT_DATABASE_URL;
const backendPort = Number(process.env.BACKEND_PORT ?? 3001);
const sitePort = Number(process.env.SITE_PORT ?? 5173);
const publishableKey = 'hpk_v1.local';

type Config = SiteConfig & { backend?: { auth?: { trustedOrigins?: string[] } } };
const config = parseJsonc(await readFile(join(repoRoot, 'amplify.jsonc'), 'utf8')) as Config;

function run(command: string, args: string[], env: NodeJS.ProcessEnv): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { cwd: webRoot, env, stdio: 'inherit' });
    child.once('error', reject);
    child.once('exit', (code) => (code === 0 ? resolve() : reject(new Error(`${command} ${args.join(' ')} exited with ${code}`))));
  });
}

for (const m of await migrate(databaseUrl)) console.log(`migration ${m.name}`);

const gateway = createGateway({
  databaseUrl,
  publishableKey,
  trustedOrigins: [`http://127.0.0.1:${sitePort}`, `http://localhost:${sitePort}`, ...(config.backend?.auth?.trustedOrigins ?? [])],
});
await gateway.listen(backendPort);
const backendUrl = `http://127.0.0.1:${backendPort}`;
const env = { ...process.env, AMPLIFY_BACKEND_URL: backendUrl, AMPLIFY_BACKEND_PUBLISHABLE_KEY: publishableKey };
console.log(`Backend  ${backendUrl}  (auth, /rest, /health)`);

if (dev) {
  console.log(`Site     http://127.0.0.1:${sitePort}  (Vite dev server)`);
  await run('npx', ['vite', '--host', '127.0.0.1', '--port', String(sitePort), '--strictPort'], env);
} else {
  if (!process.argv.includes('--no-build')) await run('npm', ['run', 'build'], env);
  const site = createSite({ directory: join(webRoot, 'dist'), config });
  await site.listen(sitePort);
  console.log(`Site     http://127.0.0.1:${sitePort}  (built files, routes from amplify.jsonc)`);
}
