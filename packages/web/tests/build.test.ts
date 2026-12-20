import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createSite, parseJsonc, type SiteConfig } from '../../local-backend/src/site.ts';

const dist = fileURLToPath(new URL('../dist', import.meta.url));
const config = parseJsonc(readFileSync(new URL('../../../amplify.jsonc', import.meta.url), 'utf8')) as { deploy: { output_directory: string } } & SiteConfig;
const visible = (html: string) => html.replace(/<script[\s\S]*?<\/script>|<style[\s\S]*?<\/style>|<[^>]+>/g, ' ').replace(/&amp;/g, '&').replace(/\s+/g, ' ');
const files = (dir: string): string[] => readdirSync(dir).flatMap((name) => {
  const path = join(dir, name);
  return statSync(path).isDirectory() ? files(path) : [path];
});

let site: ReturnType<typeof createSite>;
let origin = '';

before(async () => {
  assert.ok(existsSync(join(dist, 'index.html')), 'build the site first: npm run build');
  site = createSite({ directory: dist, config });
  origin = `http://127.0.0.1:${await site.listen(0)}`;
});
after(() => site?.close());

test('the deploy config publishes this build', () => {
  assert.equal(config.deploy.output_directory, 'packages/web/dist');
  for (const page of ['index.html', 'intake/index.html', 'pass/index.html', 'results/index.html']) assert.ok(existsSync(join(dist, page)), page);
});

test('every page opens its body with the element the app draws into', () => {
  for (const page of ['index.html', 'intake/index.html', 'pass/index.html', 'results/index.html']) {
    assert.match(readFileSync(join(dist, page), 'utf8'), /<body>\s*<div id="root">/, page);
  }
});

test('the drill replay reads without JavaScript', () => {
  const text = visible(readFileSync(join(dist, 'index.html'), 'utf8'));
  for (const phrase of ['19', 'of 20 placed', 'H-05', 'No dialysis transfer left in range', 'Scarcity diversions', 'Wave plan', 'Santa Rosa Veterans Memorial Building', 'The map as a list', 'Start live drill']) {
    assert.ok(text.toLowerCase().includes(phrase.toLowerCase()), phrase);
  }
  assert.ok(/<svg[\s\S]*class="scar/.test(readFileSync(join(dist, 'index.html'), 'utf8')), 'the prerendered map draws the diversions');
});

test('the replay markup keeps the tally and the decisions outside every disclosure, with codes, legend and plan tables inside one', () => {
  const html = readFileSync(join(dist, 'index.html'), 'utf8');
  assert.ok(!/<details[^>]*\sopen/.test(html), 'every disclosure ships closed');
  const first = visible(html.replace(/<details[\s\S]*?<\/details>|<section class="(printonly|sr)"[\s\S]*?<\/section>/g, ' '));
  for (const phrase of ['19', 'Proposed · nothing reserved', 'of 20 placed', '1 needs a decision', 'H-05', 'No dialysis transfer left in range', 'Scarcity diversions', 'Free after plan', 'For county emergency dispatchers', 'Source on GitHub', 'Start live drill']) {
    assert.ok(first.includes(phrase), `${phrase} is outside every disclosure`);
  }
  for (const phrase of ['The plan uses every open, hazard-clear dialysis transfer', 'Fire perimeter, uncontrolled edge', 'Nearest-first would place', 'nearest was']) {
    assert.ok(html.includes(phrase) && !first.includes(phrase), `${phrase} sits behind a disclosure`);
  }
});

const pending: Promise<void>[] = [];

pending.push(test('the replay never words its proposal as a reservation or shows a raw reason code', () => {
  const html = readFileSync(join(dist, 'index.html'), 'utf8');
  for (const phrase of ['bays held', 'Bay held', 'Free now', 'hold a bay', 'CAPACITY_EXHAUSTED', 'state version', 'Reason codes']) {
    assert.ok(!html.includes(phrase), `${phrase} is not in the replay`);
  }
  assert.ok(html.includes('bays proposed') && html.includes('Bay proposed'));
}));

test('the proof page reads without JavaScript', () => {
  const text = visible(readFileSync(join(dist, 'results/index.html'), 'utf8'));
  for (const phrase of ['What we checked, and how', '19 of 20 placed', '71 of 71 checks pass', '$0 a month', '18.49 MB measured on hosted PostgreSQL 17.9', 'Four routes, two prerendered']) assert.ok(text.includes(phrase), phrase);
  assert.ok(!text.includes('Measure 10 previews'), 'the proof page starts no drill of its own');
});

pending.push(test('the proof receipt lists every migration in the repository by name and content hash', () => {
  const directory = new URL('../../../migrations/', import.meta.url);
  const onDisk = readdirSync(directory).filter((name) => name.endsWith('.sql')).sort()
    .map((name) => `${name} ${createHash('sha256').update(readFileSync(new URL(name, directory), 'utf8')).digest('hex').slice(0, 12)}`);
  const proof = JSON.parse(readFileSync(new URL('../src/data/proof.json', import.meta.url), 'utf8'));
  assert.ok(onDisk.length > 0);
  assert.deepEqual(proof.platform.migrations, onDisk);
  const page = visible(readFileSync(join(dist, 'results/index.html'), 'utf8'));
  assert.ok(page.includes(`The same ${onDisk.length} migrations`), 'the proof page counts the migrations in the repository');
  assert.ok(page.includes(`Proof & cost · ${onDisk.length} migrations · live on Amplify Gen 3`), 'the proof header counts them too, in plain words');
  assert.ok(page.includes(`at commit ${proof.source_commit}`) && !page.includes(`Proof & cost · ${proof.source_commit}`), 'the measured commit is named as one, not left bare in the header');
}));

pending.push(test('exactly the pages the proof page calls prerendered ship with their content', () => {
  const drawn = ['index.html', 'intake/index.html', 'pass/index.html', 'results/index.html']
    .filter((page) => !/<div id="root">\s*<\/div>/.test(readFileSync(join(dist, page), 'utf8')));
  assert.deepEqual(drawn, ['index.html', 'results/index.html']);
}));

test('nothing in the build leaks a machine path, a private field, or a third-party font host', () => {
  for (const path of files(dist).filter((f) => /\.(html|js|css|json|svg)$/.test(f))) {
    const text = readFileSync(path, 'utf8');
    assert.ok(!/\/Users\/|\/home\/[a-z]/.test(text), `machine path in ${path}`);
    assert.ok(!/fonts\.googleapis|fonts\.gstatic|use\.typekit/.test(text), `font host in ${path}`);
    for (const field of ['display_name', 'street_address', 'case_notes']) assert.ok(!text.includes(field), `${field} in ${path}`);
  }
  assert.ok(files(dist).some((f) => /instrument-sans.*\.woff2$/.test(f)) && files(dist).some((f) => /ibm-plex-mono.*\.woff2$/.test(f)), 'fonts ship with the site');
});

test('the routes from the deploy config serve each persona page, and unknown paths fall back to the replay', async () => {
  const titles: Record<string, string> = {};
  for (const path of ['/', '/intake', '/pass', '/results', '/no-such-page']) {
    const response = await fetch(origin + path);
    assert.equal(response.status, 200, path);
    titles[path] = (await response.text()).match(/<title>([^<]*)<\/title>/)?.[1] ?? '';
  }
  assert.equal(new Set([titles['/'], titles['/intake'], titles['/pass'], titles['/results']]).size, 4, JSON.stringify(titles));
  assert.equal(titles['/no-such-page'], titles['/']);
});

await Promise.all(pending);
