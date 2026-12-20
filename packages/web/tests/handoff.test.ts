import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { chromium, type Page } from 'playwright';
import { build } from 'vite';
import { createSite } from '../../local-backend/src/site.ts';
import { KEY, startStack } from '../../local-backend/tests/support.ts';
import { KINDS, KIND_ORDER, findToken, qrPayload, type Kind } from '../src/model.ts';

await test('confirmed reloads are read-only, and every receiving shelter and every placed household gets its own handoff that admits just one isolated browser', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'baymuster-web-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const site = createSite({ directory, config: {} });
  const origin = `http://127.0.0.1:${await site.listen(0)}`;
  t.after(() => site.close());
  const stack = await startStack('handoff', [origin]);
  t.after(() => stack.close());
  await build({
    root: fileURLToPath(new URL('..', import.meta.url)), logLevel: 'warn', build: { outDir: directory, emptyOutDir: true },
    define: {
      'import.meta.env.AMPLIFY_BACKEND_URL': JSON.stringify(stack.base),
      'import.meta.env.AMPLIFY_BACKEND_PUBLISHABLE_KEY': JSON.stringify(KEY),
    },
  });
  const browser = await chromium.launch({ args: ['--disable-webgl'] });
  t.after(() => browser.close());
  const issues: string[] = [];
  async function isolatedPage() {
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, reducedMotion: 'reduce' });
    page.setDefaultTimeout(10000);
    page.on('pageerror', (error) => issues.push(error.name));
    page.on('console', (message) => {
      if (['error', 'warning'].includes(message.type())) issues.push(message.type());
    });
    return page;
  }
  const dispatch = await isolatedPage();
  let mints = 0;
  dispatch.on('request', (r) => { if (r.url().endsWith('/create_drill_invite')) mints++; });
  await dispatch.goto(origin);
  await dispatch.getByRole('button', { name: /Start live drill/ }).click();
  await dispatch.getByRole('button', { name: /Review wave/ }).click();
  await dispatch.getByRole('button', { name: /Confirm dispatch/ }).click();
  const confirmed = dispatch.getByRole('heading', { name: /Wave confirmed/ });
  await confirmed.waitFor();
  const drillId = new URLSearchParams(new URL(dispatch.url()).hash.slice(1)).get('drill');
  assert.ok(drillId);
  const counts = async () => (await stack.admin.query(
    `select count(*)::int issued, count(used_at)::int spent from public.drill_invites where drill_id = $1`, [drillId])).rows[0];
  const before = await counts();
  let restored = 0;
  for (let i = 0; i < 20; i++) {
    await dispatch.reload();
    await confirmed.or(dispatch.getByRole('alert')).waitFor();
    if (await confirmed.isVisible()) restored++;
  }
  assert.deepEqual({ before, after: await counts(), mints, restored }, {
    before: { issued: 0, spent: 0 }, after: { issued: 0, spent: 0 }, mints: 0, restored: 20,
  });
  await confirmed.waitFor();
  const { rows: registry } = await stack.admin.query(
    'select display_name, street_address, case_notes from public.household_registry where drill_id = $1', [drillId]);
  const { rows: [lead] } = await stack.admin.query(
    `select d.created_by, b.title, b.body_markdown from public.drills d join public.incident_briefs b on b.drill_id = d.id
      where d.id = $1 and b.audience = 'dispatch_only'`, [drillId]);
  const restricted = [...Object.values(lead), ...registry.flatMap(Object.values)].filter(Boolean) as string[];
  assert.ok(registry.length > 1 && restricted.length > registry.length);

  async function refuse(page: Page, url: string) {
    await page.goto('about:blank');
    const response = page.waitForResponse((r) => r.url().endsWith('/accept_drill_invite'));
    await page.goto(url);
    assert.deepEqual(await (await response).json(), { ok: false, code: 'INVITE_INVALID_OR_USED' });
    await page.getByRole('heading', { name: /did not open/ }).waitFor();
    assert.equal(await page.locator('[aria-label^="Token "]').count(), 0);
  }

  type Placed = { code: string; shelter_id: string; household_id: string; case_ref: string; needs: Kind[]; intake_token: string };
  const { rows: placed }: { rows: Placed[] } = await stack.admin.query(
    `select s.code, a.shelter_id, a.household_id, h.case_ref, h.needs, a.intake_token from public.dispatch_assignments a
       join public.shelters s on s.id = a.shelter_id join public.household_registry h on h.id = a.household_id
      where a.drill_id = $1 order by s.code, h.case_ref`, [drillId]);
  const receiving = [...new Set(placed.map((p) => p.code))];
  assert.deepEqual(receiving, ['A', 'B', 'C', 'D', 'E']);
  assert.equal(new Set(placed.map((p) => p.intake_token)).size, placed.length);
  assert.equal(await dispatch.getByRole('button', { name: /^Create link · Shelter [A-E] intake desk$/ }).count(), receiving.length);
  assert.equal(await dispatch.getByRole('button', { name: /^Create link · H-\d+ boarding pass$/ }).count(), placed.length);

  const handoffs: ['shelter' | 'household', string][] = [
    ...receiving.map((code): ['shelter', string] => ['shelter', code]), ...placed.map((p): ['household', string] => ['household', p.case_ref])];
  for (const [index, [target, name]] of handoffs.entries()) {
    const intake = target === 'shelter';
    const label = new RegExp(intake ? `Shelter ${name} intake desk` : `${name} boarding pass`);
    const theirs = placed.filter((p) => (intake ? p.code : p.case_ref) === name);
    const recipient = theirs[0][`${target}_id`];
    assert.ok(theirs.length > 0 && theirs.length < placed.length);
    await dispatch.getByRole('button', { name: label }).click();
    const link = dispatch.getByRole('link', { name: label });
    await link.waitFor();
    const url = new URL((await link.getAttribute('href'))!, origin);
    const params = new URLSearchParams(url.hash.slice(1));
    assert.ok(params.get('invite') && params.get('drill') === drillId);
    assert.equal(params.get(target), recipient, `the control named ${name} hands off to ${name}`);
    assert.equal(url.pathname, intake ? '/intake' : '/pass');
    assert.equal(mints, index + 1);
    assert.deepEqual(await counts(), { issued: index + 1, spent: index });
    await dispatch.reload();
    await confirmed.waitFor();
    await dispatch.getByText(/1 unused/).waitFor();
    const pending = dispatch.getByRole('button', { name: label });
    assert.match((await pending.getAttribute('aria-label'))!, /^New link/);
    for (const width of [390, 1440]) {
      await dispatch.setViewportSize({ width, height: 900 });
      await pending.hover();
      await dispatch.waitForFunction((button) => button.scrollWidth <= button.clientWidth, await pending.elementHandle());
    }
    assert.deepEqual(await counts(), { issued: index + 1, spent: index });

    const wrong = await isolatedPage();
    const other = intake ? 'household' : 'shelter';
    const mismatch = new URL(intake ? '/pass' : '/intake', origin);
    mismatch.hash = new URLSearchParams({ drill: drillId, invite: params.get('invite')!, [other]: randomUUID() }).toString();
    await wrong.goto(mismatch.href);
    await wrong.getByRole('heading', { name: /did not open/ }).waitFor();
    assert.deepEqual(await counts(), { issued: index + 1, spent: index }, 'a link sent to the wrong role must stay unused');
    await wrong.close();

    const page = await isolatedPage();
    const payloads: Promise<string>[] = [];
    page.on('response', (r) => { if (r.url().startsWith(stack.base + '/rest/')) payloads.push(r.text()); });
    await page.goto(url.href);
    await page.getByText(intake ? /Signed in as intake supervisor/ : /This pass shows only your household/).waitFor();
    assert.ok(!page.url().includes('invite='));
    const { rows }: { rows: Record<string, string | null>[] } = await stack.admin.query(
      `select m.role, m.shelter_id, m.household_id from public.drill_invites i
        join public.drill_memberships m on m.drill_id = i.drill_id and m.user_id = i.used_by
        where i.drill_id = $1 and i.role = $2 and coalesce(i.shelter_id, i.household_id) = $3`,
      [drillId, intake ? 'shelter_supervisor' : 'resident', recipient]);
    assert.deepEqual(rows, [{ role: intake ? 'shelter_supervisor' : 'resident',
      shelter_id: intake ? recipient : null, household_id: intake ? null : recipient }]);
    const tokens = page.locator('[aria-label^="Token "]');
    const shown = async (found = tokens) => (await found.evaluateAll((all) => all.map((f) => f.getAttribute('aria-label')))).sort();
    assert.deepEqual(await shown(), theirs.map((p) => `Token ${p.intake_token}`).sort(), `${name} receives exactly its own tokens`);
    if (intake) {
      const expected = KIND_ORDER.filter((kind) => theirs.some((p) => p.needs.includes(kind))).map((kind) => KINDS[kind].label);
      assert.deepEqual(await page.locator('aside.brief li svg').evaluateAll((marks) => marks.map((m) => m.getAttribute('aria-label'))), expected,
        `Shelter ${name} prepares only the equipment reserved there`);
      const visible = page.locator('article.arr:visible [aria-label^="Token "]');
      await page.getByLabel('Find a token').fill(qrPayload(theirs[0].intake_token));
      assert.deepEqual(await shown(visible), [`Token ${theirs[0].intake_token}`], 'a scanned pass finds its own arrival');
      for (const partial of ['BAYMUSTER:', qrPayload(theirs[0].intake_token).slice(0, -1)]) {
        await page.getByLabel('Find a token').fill(partial);
        await page.getByText(/^No token here matches/).waitFor();
        assert.deepEqual(await shown(visible), [], 'a cut-off scan leaves no arrival to act on');
      }
      assert.equal(await page.getByLabel('Find a token').getAttribute('placeholder'), 'Search token or scan QR');
      const [head, tail] = theirs[0].intake_token.split('-');
      for (const typed of [tail.slice(0, 3), tail.slice(1, 4).toLowerCase(), tail.slice(-3), `#${head}-${tail}`]) {
        await page.getByLabel('Find a token').fill(typed);
        const found = await shown(visible);
        assert.ok(found.includes(`Token ${theirs[0].intake_token}`), `typing ${typed} finds ${theirs[0].intake_token}`);
        assert.deepEqual(found, findToken(theirs, typed).map((p) => `Token ${p.intake_token}`).sort(), `typing ${typed} shows every arrival it fits and no other`);
      }
      await page.getByLabel('Find a token').fill('');
    } else {
      const bring = (await page.locator('aside.pnote').innerText()).replace(/\s+/g, ' ');
      assert.match(bring, /^What to bring Bring medications for 3 days, chargers for medical devices,/);
      assert.equal(/your service animal’s leash and food/.test(bring), theirs[0].needs.includes('animal_bay'), `${name} needs ${theirs[0].needs.join(' + ')}`);
      assert.doesNotMatch(bring, /\bpet\b/i);
      if (!theirs[0].needs.includes('animal_bay')) assert.doesNotMatch(bring, /animal|leash/i, `${name} has no animal to pack for`);
    }
    page.removeAllListeners('response');
    const body = await page.locator('body').innerHTML();
    assert.ok(payloads.length >= 2);
    const network = (await Promise.all(payloads)).join('\n');
    for (const text of [body, network]) {
      assert.equal(restricted.filter((v) => text.includes(v)).length, 0);
      for (const p of placed) assert.equal(text.includes(p.intake_token), theirs.includes(p), `${p.case_ref}’s token in what ${name} received`);
    }
    await page.reload();
    await tokens.first().waitFor();
    await refuse(page, url.href);
    await page.close();
    const stranger = await isolatedPage();
    await refuse(stranger, url.href);
    await stranger.close();
    await dispatch.reload();
    await confirmed.waitFor();
    assert.equal(await dispatch.getByText(/unused/).count(), 0);
    assert.match((await dispatch.getByRole('button', { name: label }).getAttribute('aria-label'))!, /^Create link/, 'a spent link leaves a fresh Create link');
    assert.deepEqual(await counts(), { issued: index + 1, spent: index + 1 });
  }
  const made = handoffs.length;
  assert.equal(mints, made);

  await dispatch.getByRole('button', { name: /Shelter E intake desk/ }).click();
  const [desk] = await Promise.all([
    dispatch.context().waitForEvent('page'),
    dispatch.getByRole('link', { name: /Shelter E intake desk/ }).click(),
  ]);
  await desk.getByText(/Signed in as intake supervisor/).waitFor();
  await desk.close();
  await dispatch.reload();
  await confirmed.waitFor();
  assert.equal(mints, made + 1, 'opening a link must never mint a replacement');
  assert.deepEqual(await counts(), { issued: made + 1, spent: made + 1 });

  await stack.admin.query(
    `insert into public.drill_invites (drill_id, role, shelter_id, token_hash, created_by, expires_at)
       select s.drill_id, 'shelter_supervisor', s.id, sha256(uuid_send(gen_random_uuid())), d.created_by, d.expires_at
       from public.shelters s join public.drills d on d.id = s.drill_id cross join generate_series(1, $2::int)
       where s.drill_id = $1 and s.code = 'A'`, [drillId, 49 - made]);
  await dispatch.reload();
  await confirmed.waitFor();
  await dispatch.getByText(`${49 - made} unused`).waitFor();
  assert.equal(mints, made + 1);
  await dispatch.getByRole('button', { name: /boarding pass/ }).first().click();
  const alert = dispatch.getByRole('alert');
  await alert.waitFor();
  assert.match(await alert.innerText(), /50 links/);
  assert.ok(await confirmed.isVisible());
  assert.deepEqual(await counts(), { issued: 50, spent: made + 1 });
  assert.deepEqual(issues, []);
});
