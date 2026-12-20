import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { chromium, type Browser, type Page } from 'playwright';
import { build } from 'vite';
import { createSite } from '../../local-backend/src/site.ts';
import { KEY, startStack, type Stack } from '../../local-backend/tests/support.ts';

declare global {
  interface Window { sheets: string[] }
}

const DESKTOP = { width: 1440, height: 900 };
const LAPTOP = { width: 1280, height: 800 };
const PHONE = { width: 390, height: 844 };
const ADA_FIRST = ['ada_cot', 'animal_bay', 'oxygen_bay', 'dialysis_transfer', 'general_cot'];

let stack: Stack;
let browser: Browser;
let site: ReturnType<typeof createSite>;
let directory = '';
let origin = '';
const issues: string[] = [];

before(async () => {
  directory = await mkdtemp(join(tmpdir(), 'baymuster-dispatch-'));
  site = createSite({ directory, config: {} });
  origin = `http://127.0.0.1:${await site.listen(0)}`;
  stack = await startStack('dispatch', [origin]);
  await build({
    root: fileURLToPath(new URL('..', import.meta.url)), logLevel: 'warn', build: { outDir: directory, emptyOutDir: true },
    define: {
      'import.meta.env.AMPLIFY_BACKEND_URL': JSON.stringify(stack.base),
      'import.meta.env.AMPLIFY_BACKEND_PUBLISHABLE_KEY': JSON.stringify(KEY),
    },
  });
  browser = await chromium.launch({ args: ['--disable-webgl'] });
});

after(async () => {
  await browser?.close();
  await stack?.close();
  site?.close();
  await rm(directory, { recursive: true, force: true });
});

async function open(viewport: { width: number; height: number }, touch = false): Promise<Page> {
  const context = await browser.newContext({ viewport, reducedMotion: 'reduce', hasTouch: touch, isMobile: touch });
  await context.addInitScript(() => {
    window.sheets = [];
    window.print = () => { window.sheets.push(document.querySelector('.printonly')!.innerHTML); };
  });
  const page = await context.newPage();
  page.setDefaultTimeout(10000);
  page.on('pageerror', (error) => issues.push(error.name));
  page.on('console', (message) => {
    if (['error', 'warning'].includes(message.type())) issues.push(message.type());
  });
  await page.goto(origin);
  return page;
}

async function closure(viewport: { width: number; height: number }, touch = false): Promise<Page> {
  const page = await open(viewport, touch);
  await page.getByRole('button', { name: /Start live drill/ }).click();
  await page.getByRole('button', { name: /Review wave/ }).waitFor();
  await page.getByRole('button', { name: 'Close Callinan Sports Center' }).click();
  await page.getByRole('heading', { name: 'Closed Callinan Sports Center' }).waitFor();
  await page.evaluate(() => window.scrollTo(0, 0));
  return page;
}

async function confirm(page: Page) {
  await page.getByRole('button', { name: /Review wave/ }).click();
  await page.getByRole('button', { name: /Confirm dispatch/ }).click();
  await page.getByRole('heading', { name: /Wave confirmed/ }).waitFor();
}

async function openDesk(dispatch: Page, code: string): Promise<Page> {
  await dispatch.getByRole('button', { name: `Create link · Shelter ${code} intake desk` }).click();
  const [desk] = await Promise.all([
    dispatch.context().waitForEvent('page'),
    dispatch.getByRole('link', { name: new RegExp(`Shelter ${code} intake desk`) }).click(),
  ]);
  desk.setDefaultTimeout(10000);
  await desk.getByText(/Signed in as intake supervisor/).waitFor();
  return desk;
}

const arrival = (desk: Page, token: string) => desk.locator('article.arr').filter({ has: desk.getByLabel(`Token ${token}`) });

async function arrive(desk: Page, token: string) {
  await arrival(desk, token).getByRole('button', { name: 'Mark arrived' }).click();
  await desk.getByRole('status').filter({ hasText: `#${token} checked in` }).waitFor();
}

async function release(desk: Page, token: string) {
  await arrive(desk, token);
  await arrival(desk, token).getByRole('button', { name: 'Release bay' }).click();
  await desk.getByRole('status').filter({ hasText: `#${token} released` }).waitFor();
  assert.equal(await arrival(desk, token).count(), 0);
}

type Sheet = { text: string; tokens: string[]; priorities: string[] };

async function printed(page: Page, count: number): Promise<Sheet> {
  await page.waitForFunction((n) => window.sheets.length === n, count);
  const html = await page.evaluate(() => window.sheets.at(-1)!);
  const words = (markup: string) => markup.replace(/<svg[\s\S]*?<\/svg>/g, ' ').replace(/<span class="sub2">2<\/span>/g, '2').replace(/<[^>]+>/g, ' ').replace(/&amp;/g, '&').replace(/\s+/g, ' ').trim();
  return {
    text: words(html),
    tokens: [...html.matchAll(/aria-label="Token (BM-[A-Z0-9]+)"/g)].map((m) => m[1]).sort(),
    priorities: [...(/<ol[^>]*>([\s\S]*?)<\/ol>/.exec(html)?.[1] ?? '').matchAll(/<li[^>]*>([\s\S]*?)<\/li>/g)].map((m) => words(m[1])),
  };
}

const returnTo = (page: Page) => page.evaluate(() => { window.dispatchEvent(new Event('focus')); });
const stored = async (drillId: string) => (await stack.admin.query(
  `select (select count(*)::int from public.dispatch_waves where drill_id = $1) waves,
          (select count(*)::int from public.dispatch_assignments where drill_id = $1) assignments,
          (select count(*)::int from public.resource_reservations where drill_id = $1 and released_at is null) held`, [drillId])).rows[0];
const wave = async (drillId: string): Promise<{ ref: string; code: string; token: string; status: string; needs: string[] }[]> => (await stack.admin.query(
  `select h.case_ref ref, s.code, a.intake_token token, a.status, h.needs from public.dispatch_assignments a
     join public.household_registry h on h.id = a.household_id join public.shelters s on s.id = a.shelter_id
    where a.drill_id = $1 order by h.case_ref`, [drillId])).rows;
const STALE = 'Nothing was reserved: the drill changed after this plan was built. Review the fresh plan below.';

const drillOf = (page: Page) => new URLSearchParams(new URL(page.url()).hash.slice(1)).get('drill')!;
const fold = (page: Page, name: RegExp) => page.locator('summary').filter({ hasText: name });
const tally = (page: Page) => page.getByRole('region', { name: 'Placement tally' });

async function nearestFirst(drillId: string, order?: string[]) {
  const { rows: [{ plan }] } = await stack.admin.query(
    `select private.plan_wave(d.id, h.id, coalesce($2::text[], array['dialysis_transfer', 'oxygen_bay', 'ada_cot', 'animal_bay', 'general_cot']), 'greedy_nearest') plan
       from public.drills d join public.hazard_zones h on h.drill_id = d.id and h.is_active where d.id = $1`, [drillId, order ?? null]);
  return { placed: plan.placed_count as number, upper: plan.upper_bound as number, stranded: (plan.unplaced as { case_ref: string }[]).map((u) => u.case_ref).sort() };
}

const strandedIn = (paragraphs: string[]) => [...new Set(paragraphs.flatMap((p) => p.split(/(?<=\.)\s+/)).filter((s) => /strand/i.test(s)).flatMap((s) => s.match(/H-\d+/g) ?? []))].sort();

test('a confirmed wave counts households and reserved bays the way PostgreSQL holds them', async () => {
  const page = await closure(DESKTOP);
  await confirm(page);
  const drillId = drillOf(page);
  const { rows: [held] } = await stack.admin.query(
    `select count(distinct assignment_id)::int households, count(distinct resource_slot_id)::int bays
       from public.resource_reservations where drill_id = $1 and released_at is null`, [drillId]);
  const { rows: sites } = await stack.admin.query(
    `select s.code, count(r.id)::int total,
            count(r.id) filter (where exists (select 1 from public.resource_reservations rr where rr.resource_slot_id = r.id and rr.released_at is null))::int held
       from public.shelters s join public.hazard_zones h on h.drill_id = s.drill_id and h.is_active
       join public.shelter_resource_slots r on r.shelter_id = s.id
      where s.drill_id = $1 and s.status = 'open' and not extensions.st_dwithin(s.geog, h.geog, h.buffer_meters)
      group by s.code order by s.code`, [drillId]);
  const usable = sites.reduce((n, s) => n + s.total, 0);
  assert.ok(held.bays > held.households, 'the wave must include households that hold more than one bay');
  assert.equal(sites.reduce((n, s) => n + s.held, 0), held.bays);

  for (const reloaded of [false, true]) {
    if (reloaded) {
      await page.reload();
      await page.getByRole('heading', { name: /Wave confirmed/ }).waitFor();
    }
    const text = (await page.locator('main').innerText()).replace(/\s+/g, ' ');
    assert.match(text, new RegExp(`${held.households} households placed`));
    assert.match(text, new RegExp(`${held.bays} of ${usable} bays reserved`));
    assert.doesNotMatch(text, /bays locked|Every bay is locked/);
    assert.equal(await page.evaluate(() => document.scrollingElement!.scrollHeight - innerHeight), 0, 'the confirmed sheet is exactly as tall as the window');
    const matrix = (await page.getByRole('table', { name: /Shelter bays/ }).innerText()).replace(/\s+/g, ' ');
    for (const s of sites) assert.ok(matrix.includes(`${s.held}/${s.total}`), `site ${s.code} shows ${s.held}/${s.total}`);
  }
  await page.context().close();
});

const pending: Promise<void>[] = [];

pending.push(test('a confirmation the drill has outrun reserves nothing and says so in plain words', async () => {
  const page = await open(DESKTOP);
  await page.getByRole('button', { name: /Start live drill/ }).click();
  await page.getByRole('button', { name: /Review wave/ }).click();
  await page.getByRole('button', { name: /Confirm dispatch/ }).waitFor();
  const other = await page.context().newPage();
  await other.goto(page.url());
  await other.getByRole('button', { name: 'Close Callinan Sports Center' }).click();
  await other.getByRole('heading', { name: 'Closed Callinan Sports Center' }).waitFor();
  await other.close();

  await page.getByRole('button', { name: /Confirm dispatch/ }).click();
  const alert = (await page.getByRole('alert').innerText()).trim();
  assert.equal(alert, STALE);
  assert.deepEqual(await stored(drillOf(page)), { waves: 0, assignments: 0, held: 0 });
  assert.match(await tally(page).innerText(), /Proposed · nothing reserved/i);
  await page.getByRole('button', { name: /Review wave/ }).waitFor();
  await page.context().close();
}));

pending.push(test('a confirmation that lost only the version race reserves nothing, and the retry submits the version its fresh plan was built on', async () => {
  const page = await open(DESKTOP);
  await page.getByRole('button', { name: /Start live drill/ }).click();
  await page.getByRole('button', { name: /Review wave/ }).click();
  await page.getByRole('button', { name: /Confirm dispatch/ }).waitFor();
  const drillId = drillOf(page);
  const version = async () => (await stack.admin.query('select state_version::int v from public.drills where id = $1', [drillId])).rows[0].v as number;
  const built = await version();
  const other = await page.context().newPage();
  await other.goto(page.url());
  await other.getByRole('button', { name: 'Close Callinan Sports Center' }).click();
  await other.getByRole('heading', { name: 'Closed Callinan Sports Center' }).waitFor();
  await other.getByRole('button', { name: 'Reopen Callinan Sports Center' }).click();
  await other.getByRole('heading', { name: 'Reopened Callinan Sports Center' }).waitFor();
  await other.close();
  assert.equal(await version(), built + 2, 'the same shelters are open again, two versions later');

  const submit = async () => {
    const [request] = await Promise.all([
      page.waitForRequest((r) => r.url().endsWith('/confirm_dispatch_wave')),
      page.getByRole('button', { name: /Confirm dispatch/ }).click(),
    ]);
    return { sent: request.postDataJSON().p_expected_state_version as number, answer: await (await request.response())!.json() };
  };
  const lost = await submit();
  assert.deepEqual([lost.sent, lost.answer.ok, lost.answer.code], [built, false, 'STALE_STATE_VERSION']);
  assert.equal((await page.getByRole('alert').innerText()).trim(), STALE);
  assert.deepEqual(await stored(drillId), { waves: 0, assignments: 0, held: 0 });
  assert.match(await tally(page).innerText(), /Proposed · nothing reserved/i);

  await page.getByRole('button', { name: /Review wave · 19 placements/ }).click();
  const retry = await submit();
  assert.deepEqual([retry.sent, retry.answer.ok], [built + 2, true]);
  await page.getByRole('heading', { name: /Wave confirmed/ }).waitFor();
  assert.equal(await page.getByRole('alert').count(), 0);
  assert.deepEqual(await stored(drillId), { waves: 1, assignments: 19, held: 22 });
  await page.context().close();
}));

pending.push(test('a confirmation that lost to another window shows that window’s confirmed wave and says this attempt changed nothing', async () => {
  const page = await open(DESKTOP);
  await page.getByRole('button', { name: /Start live drill/ }).click();
  await page.getByRole('button', { name: /Review wave/ }).click();
  await page.getByRole('button', { name: /Confirm dispatch/ }).waitFor();
  const drillId = drillOf(page);
  const other = await page.context().newPage();
  await other.goto(page.url());
  await confirm(other);
  await other.close();
  const before = await stored(drillId);
  assert.deepEqual(before, { waves: 1, assignments: 19, held: 22 });

  const [request] = await Promise.all([
    page.waitForRequest((r) => r.url().endsWith('/confirm_dispatch_wave')),
    page.getByRole('button', { name: /Confirm dispatch/ }).click(),
  ]);
  assert.equal((await (await request.response())!.json()).code, 'HOUSEHOLD_ALREADY_PLACED');
  await page.getByRole('heading', { name: /Wave confirmed · 19 households placed/ }).waitFor();
  const notice = (await page.getByRole('status').filter({ hasText: /another window/ }).innerText()).trim();
  assert.equal(notice, 'This drill was already confirmed in another window. This attempt changed nothing: the confirmed wave is below.');
  const text = (await page.locator('main').innerText()).replace(/\s+/g, ' ');
  assert.match(text, /22 of 32 bays reserved/);
  assert.doesNotMatch(text, /Nothing was reserved|fresh plan/);
  assert.equal(await page.getByRole('alert').count(), 0);
  assert.equal(await page.getByRole('button', { name: /Review wave|Confirm dispatch/ }).count(), 0);
  assert.deepEqual(await stored(drillId), before, 'the losing attempt wrote nothing');
  await page.context().close();
}));

pending.push(test('releasing the last bay leaves the drill on its one confirmed wave, with nothing to review and a fresh drill on offer', async () => {
  const page = await open(DESKTOP);
  await page.getByRole('button', { name: /Start live drill/ }).click();
  await page.getByRole('button', { name: /Review wave/ }).waitFor();
  for (const name of ['Santa Rosa Veterans Memorial Building', 'Sonoma-Marin Fairgrounds', 'Finley Community Center', 'Callinan Sports Center']) {
    await page.getByRole('button', { name: `Close ${name}` }).click();
    await page.getByRole('heading', { name: `Closed ${name}` }).waitFor();
  }
  await confirm(page);
  const drillId = drillOf(page);
  const placed = await wave(drillId);
  assert.ok(placed.length > 1 && placed.every((p) => p.code === 'D'));

  const desk = await openDesk(page, 'D');
  const cots = placed.filter((p) => p.needs.includes('general_cot')).length;
  const toPrepare = () => desk.locator('aside.brief li').filter({ has: desk.getByLabel('General cot') }).locator('small').innerText();
  const reserved = async () => (await desk.locator('.preps span').filter({ has: desk.getByLabel('General cot') }).innerText()).replace(/^COT\s*/, '');
  assert.deepEqual([await toPrepare(), await reserved()], [`${cots} expected`, `× ${cots}`]);
  await arrive(desk, placed[0].token);
  assert.deepEqual([await toPrepare(), await reserved()], [`${cots - 1} expected`, `× ${cots}`], 'an arrival leaves the preparation list but keeps its bay');
  await arrival(desk, placed[0].token).getByRole('button', { name: 'Release bay' }).click();
  await desk.getByRole('status').filter({ hasText: `#${placed[0].token} released` }).waitFor();
  assert.equal(await reserved(), `× ${cots - 1}`);
  for (const p of placed.slice(1)) await release(desk, p.token);
  await desk.getByText('No one is assigned to this site in the confirmed wave.').waitFor();
  await desk.close();
  const after = await stored(drillId);
  assert.deepEqual(after, { waves: 1, assignments: placed.length, held: 0 });

  await returnTo(page);
  for (const reloaded of [false, true]) {
    if (reloaded) await page.reload();
    await page.getByRole('heading', { name: 'Wave confirmed · every bay released' }).waitFor();
    assert.equal(await page.getByRole('button', { name: /Review wave|Confirm dispatch/ }).count(), 0, 'no second wave is on offer');
    assert.ok(await page.getByRole('button', { name: /Start a fresh drill/ }).isEnabled());
    const text = (await page.locator('main').innerText()).replace(/\s+/g, ' ');
    assert.match(text, /Confirmed · every bay released/i);
    assert.match(text, /\b0 of \d+ bays reserved/);
    assert.doesNotMatch(text, /Proposed|Needs a decision/i);
    assert.equal(await page.getByRole('listitem').filter({ hasText: 'Bay released at the intake desk', hasNotText: /unplaced/ }).count(), placed.length);
    assert.equal(await page.getByRole('button', { name: /intake desk|boarding pass/ }).count(), 0, 'no handoff is offered for a released bay');
  }
  assert.deepEqual(await stored(drillId), after);
  await page.context().close();
}));

pending.push(test('an open dispatch page rechecks the wave before it issues a pass or prints, so a released bay gets neither', async () => {
  const page = await open(DESKTOP);
  let mints = 0;
  page.on('request', (r) => { if (r.url().endsWith('/create_drill_invite')) mints++; });
  await page.getByRole('button', { name: /Start live drill/ }).click();
  await confirm(page);
  const drillId = drillOf(page);
  const placed = await wave(drillId);
  const dialysis = placed.find((p) => p.ref === 'H-03')!;
  const cot = placed.find((p) => p.code === dialysis.code && p.ref !== 'H-03' && p.ref !== 'H-02')!;
  const desk = await openDesk(page, dialysis.code);
  assert.equal(mints, 1);

  await release(desk, dialysis.token);
  assert.equal(await page.getByRole('button', { name: 'Create link · H-03 boarding pass' }).count(), 1, 'the open page has not heard of the release yet');
  await page.getByRole('button', { name: 'Create link · H-03 boarding pass' }).click();
  assert.equal((await page.getByRole('alert').innerText()).trim(), 'No link was created: H-03’s bay was released at the intake desk.');
  assert.equal(mints, 1, 'no pass is issued for a released household');
  await page.getByRole('heading', { name: /Wave confirmed · 18 households placed/ }).waitFor();
  assert.equal(await page.getByRole('button', { name: /H-03 boarding pass/ }).count(), 0);
  assert.match((await page.locator('main').innerText()).replace(/\s+/g, ' '), /21 of 32 bays reserved/);

  await fold(page, /^Why/).click();
  const reasons = Object.fromEntries(await page.locator('.dlist li').filter({ hasText: /^H-0[35]/ }).evaluateAll((items) => items.map((li) => [li.querySelector('b')!.textContent, li.querySelector('.why')!.textContent])));
  assert.deepEqual(reasons, { 'H-03': 'Bay released at the intake desk', 'H-05': 'Not in the confirmed wave' });
  const { rows: [free] } = await stack.admin.query(
    `select count(*)::int n from public.shelter_resource_slots r join public.shelters s on s.id = r.shelter_id
      where s.drill_id = $1 and r.kind = 'dialysis_transfer' and s.code = $2
        and not exists (select 1 from public.resource_reservations rr where rr.resource_slot_id = r.id and rr.released_at is null)`, [drillId, dialysis.code]);
  assert.equal(free.n, 1, 'a dialysis transfer really is free again');
  assert.doesNotMatch((await page.locator('main').innerText()).replace(/\s+/g, ' '), /is committed to|uses every|left in range/, 'nothing claims the free transfer is used up');

  await release(desk, cot.token);
  await desk.close();
  assert.equal(await page.getByRole('button', { name: `Create link · ${cot.ref} boarding pass` }).count(), 1, 'the open page still lists the second released household');
  await page.getByRole('button', { name: /Print dispatch brief/ }).click();
  const sheet = await printed(page, 1);
  const active = (await wave(drillId)).filter((p) => p.status !== 'released');
  assert.equal(active.length, 17);
  assert.deepEqual(sheet.tokens, active.map((p) => p.token).sort(), 'the brief prints exactly the tokens that still hold a bay');
  assert.match(sheet.text, /17 of 20 placed/);
  assert.match(sheet.text, new RegExp(`${cot.ref} Bay released at the intake desk`));
  await page.getByRole('heading', { name: /Wave confirmed · 17 households placed/ }).waitFor();
  assert.equal(mints, 1);
  await page.context().close();
}));

pending.push(test('a second dispatch window that returns to focus shows a link the first window just created, and the first keeps its link', async () => {
  const page = await open(DESKTOP);
  await page.getByRole('button', { name: /Start live drill/ }).click();
  await confirm(page);
  const second = await page.context().newPage();
  second.setDefaultTimeout(10000);
  await second.goto(page.url());
  await second.getByRole('heading', { name: /Wave confirmed/ }).waitFor();
  assert.equal(await second.getByText(/unused/).count(), 0);
  assert.equal(await second.getByRole('button', { name: 'Create link · Shelter E intake desk' }).count(), 1);

  await page.getByRole('button', { name: 'Create link · Shelter E intake desk' }).click();
  const link = page.getByRole('link', { name: /Shelter E intake desk/ });
  const href = await link.getAttribute('href');
  assert.ok(href);

  await returnTo(second);
  await second.getByRole('button', { name: 'New link · Shelter E intake desk' }).waitFor();
  await second.getByText('1 unused').waitFor();

  const reads = page.waitForResponse((r) => r.url().includes('/rest/drill_invites'));
  await returnTo(page);
  await reads;
  await page.getByRole('heading', { name: /Wave confirmed/ }).waitFor();
  assert.equal(await link.getAttribute('href'), href, 'the window that created the link still opens the same one');
  const { rows: [invites] } = await stack.admin.query('select count(*)::int issued from public.drill_invites where drill_id = $1', [drillOf(page)]);
  assert.equal(invites.issued, 1, 'no replacement was issued');
  await page.context().close();
}));

pending.push(test('both printed sheets describe the perimeter and priority the dispatcher chose, never the seeded brief', async () => {
  const page = await open(DESKTOP);
  await page.getByRole('button', { name: /Start live drill/ }).click();
  await page.getByRole('button', { name: /Review wave/ }).waitFor();
  await page.getByRole('button', { name: 'Wind shift south' }).click();
  await page.getByRole('heading', { name: 'Perimeter: Wind shift south' }).waitFor();
  await fold(page, /Priority order/).click();
  await page.getByRole('button', { name: /^ADA > Service animal/ }).click();
  await page.getByRole('heading', { name: /^Priority ADA/ }).waitFor();
  const { rows: [seeded] } = await stack.admin.query(
    `select body_markdown from public.incident_briefs where drill_id = $1 and audience = 'dispatch_only'`, [drillOf(page)]);
  assert.match(seeded.body_markdown, /Fountaingrove and Rincon Valley[\s\S]*1\. Dialysis transfers/, 'the stored brief still carries the opening scenario');
  const never = /Fountaingrove|Dialysis transfers within 24 h|Powered oxygen bays|## /;

  await page.getByRole('button', { name: /Print proposed plan/ }).click();
  const proposal = await printed(page, 1);
  assert.doesNotMatch(proposal.text, never);
  assert.match(proposal.text, /Wind shift south toward downtown/);
  assert.match(proposal.text, /Warning buffer 1,500 m/);
  assert.match(proposal.text, /Proposed wave · \d+ placements/);
  assert.deepEqual(proposal.priorities, ['ADA cot', 'Service-animal bay', 'Powered O2 bay', 'Dialysis transfer', 'General cot']);

  await confirm(page);
  for (const [count, reloaded] of [[2, false], [1, true]] as const) {
    if (reloaded) {
      await page.reload();
      await page.getByRole('heading', { name: /Wave confirmed/ }).waitFor();
    }
    await page.getByRole('button', { name: /Print dispatch brief/ }).click();
    const brief = await printed(page, count);
    assert.match(brief.text, /Wind shift south toward downtown/);
    assert.match(brief.text, /Warning buffer 1,500 m/);
    assert.match(brief.text, /Confirmed wave · \d+ placements/);
    assert.deepEqual(brief.priorities, [], 'the stored wave records no priority order, so the brief prints none');
    assert.doesNotMatch(brief.text, /Priority|first\b/);
    assert.doesNotMatch(brief.text, never);
  }
  await page.context().close();
}));

test('the comparison names only households the nearest-first plan strands, and a confirmed wave never shows an unsaved priority', async () => {
  const page = await closure(DESKTOP);
  const drillId = drillOf(page);
  await fold(page, /Priority order/).click();
  await page.getByRole('button', { name: /^ADA > Service animal/ }).click();
  await page.getByRole('heading', { name: /^Priority ADA/ }).waitFor();
  const baseline = await nearestFirst(drillId, ADA_FIRST);
  assert.ok(baseline.stranded.length > 0 && !baseline.stranded.includes('H-02'), 'under ADA-first, nearest-first places H-02');

  await fold(page, /Compare with nearest-first/).click();
  assert.deepEqual(strandedIn(await page.locator('main p').allInnerTexts()), baseline.stranded);

  await confirm(page);
  for (const reloaded of [false, true]) {
    if (reloaded) {
      await page.reload();
      await page.getByRole('heading', { name: /Wave confirmed/ }).waitFor();
    }
    for (const summary of await page.locator('summary').all()) {
      if (await summary.isVisible()) await summary.click();
    }
    const text = (await page.locator('main').innerText()).replace(/\s+/g, ' ');
    assert.deepEqual(strandedIn(await page.locator('main p').allInnerTexts()), [], 'no nearest-first claim survives confirmation');
    assert.doesNotMatch(text, /(Dialysis|ADA|O2) > .* first\b/, 'the confirmed wave does not print a priority it did not save');
  }
  await page.context().close();
});

for (const [name, viewport, touch] of [['1440×900', DESKTOP, false], ['1280×800', LAPTOP, false], ['390×844', PHONE, true]] as const) {
  test(`Tab never parks focus under Review at ${name}, with each disclosure opened on the way`, async () => {
    const page = await closure(viewport, touch);
    if (touch) {
      const review = (await page.getByRole('button', { name: /Review wave/ }).boundingBox())!;
      const rows = await page.getByRole('listitem').filter({ hasText: /left in range/, hasNotText: /unplaced/ }).all();
      assert.equal(rows.length, 3);
      for (const row of rows) {
        const box = (await row.boundingBox())!;
        assert.ok(box.y > 0 && box.y + box.height <= review.y, 'each decision sits above Review on the first screen');
      }
      assert.ok(review.y + review.height <= viewport.height);
    }
    await fold(page, /re-routed/).focus();
    const hidden: string[] = [];
    let reached = false;
    for (let step = 0; step < 40 && !reached; step++) {
      const at = () => page.evaluate(() => {
        const el = document.activeElement as HTMLElement;
        const box = el.getBoundingClientRect();
        const hit = document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2);
        return { name: `${el.tagName} ${(el.textContent ?? '').trim().slice(0, 32)}`, summary: el.tagName === 'SUMMARY', shown: hit !== null && (hit === el || el.contains(hit)), review: /Review wave/.test(el.textContent ?? '') };
      });
      let focus = await at();
      if (!focus.shown) hidden.push(focus.name);
      if (focus.summary) {
        await page.keyboard.press('Enter');
        focus = await at();
        if (!focus.shown) hidden.push(`${focus.name} (opened)`);
      }
      reached = focus.review;
      await page.keyboard.press('Tab');
    }
    assert.ok(reached, 'Tab reaches Review');
    assert.deepEqual(hidden, []);
    await page.context().close();
  });
}

for (const [name, viewport, touch] of [['desktop', DESKTOP, false], ['phone', PHONE, true]] as const) {
  test(`opening Filter from the keyboard closes Map key on ${name}`, async () => {
    const page = await open(viewport, touch);
    await fold(page, /Map key/).focus();
    await page.keyboard.press('Enter');
    await page.getByRole('group', { name: 'Map key' }).waitFor();
    await page.keyboard.press('Tab');
    await page.keyboard.press('Enter');
    await page.getByRole('group', { name: 'Filter', exact: true }).waitFor();
    assert.equal(await page.getByRole('group', { name: 'Map key' }).isVisible(), false);
    await page.context().close();
  });
}

test('the supply cap appears on the strip only when the plan reaches it', async () => {
  const page = await open(DESKTOP);
  await page.getByRole('button', { name: /Start live drill/ }).click();
  await page.getByRole('button', { name: /Review wave/ }).waitFor();
  const first = await nearestFirst(drillOf(page));
  const firstText = (await tally(page).innerText()).replace(/\s+/g, ' ');
  const firstPlaced = Number(firstText.match(/^(\d+)/)![1]);
  assert.equal(firstPlaced, first.upper, 'the opening plan reaches its bound');
  assert.match(firstText, new RegExp(`Supply cap ${first.upper}`));

  await page.getByRole('button', { name: 'Close Callinan Sports Center' }).click();
  await page.getByRole('heading', { name: 'Closed Callinan Sports Center' }).waitFor();
  const after = await nearestFirst(drillOf(page));
  const afterText = (await tally(page).innerText()).replace(/\s+/g, ' ');
  assert.ok(Number(afterText.match(/^(\d+)/)![1]) < after.upper, 'after the closure the plan sits below the loose bound');
  assert.doesNotMatch(afterText, /Supply cap/);
  await page.context().close();
});

const SHELTERS = ['Santa Rosa Veterans Memorial Building', 'Sonoma-Marin Fairgrounds', 'Finley Community Center', 'Healdsburg Community Center', 'Callinan Sports Center'];
const BAYS = ['powered o2 bay', 'ada cot', 'dialysis transfer', 'service-animal bay', 'general cot'];

pending.push(test('closing any one shelter never words a shortage the bay sheet contradicts, and closing Finley names oxygen power for H-02', async () => {
  const page = await open(DESKTOP);
  await page.getByRole('button', { name: /Start live drill/ }).click();
  await page.getByRole('button', { name: /Review wave/ }).waitFor();
  await fold(page, /^Why/).click();
  for (const name of SHELTERS) {
    await page.getByRole('button', { name: `Close ${name}` }).click();
    await page.getByRole('heading', { name: `Closed ${name}` }).waitFor();
    const sheet = (await page.getByRole('table', { name: /Shelter bays/ }).getByRole('img', { name: /free/ }).getAttribute('aria-label'))!.toLowerCase();
    const free = Object.fromEntries(sheet.split(', ').map((part) => [part.split(': ')[0], Number.parseInt(part.split(': ')[1], 10)]));
    assert.deepEqual(Object.keys(free), BAYS);
    const rows = await page.locator('.dlist li').evaluateAll((items) => items.map((li) => ({ ref: li.querySelector('b')!.textContent!, reason: li.querySelector('.why')!.textContent! })));
    const whys = await page.locator('.rc').evaluateAll((items) => items.map((item) => ({ ref: item.querySelector('b')!.textContent!, detail: item.querySelector('p')!.textContent! })));
    assert.ok(rows.length > 0 && rows.length === whys.length);
    for (const { ref, text } of [...rows.map((r) => ({ ref: r.ref, text: r.reason })), ...whys.map((w) => ({ ref: w.ref, text: w.detail }))]) {
      const claim = /No (.+?) left in range|uses every open, hazard-clear (.+?)\./.exec(text);
      for (const bay of BAYS.filter((b) => (claim?.[1] ?? claim?.[2] ?? '').toLowerCase().includes(b))) {
        assert.equal(free[bay], 0, `${name} closed: ${ref} reads “${text}” while the sheet shows ${free[bay]} ${bay} free`);
      }
    }
    if (name === 'Finley Community Center') {
      assert.deepEqual([free['powered o2 bay'], free['ada cot']], [0, 1]);
      assert.equal(rows.find((r) => r.ref === 'H-02')!.reason, 'No powered O2 bay left in range');
      assert.equal(whys.find((w) => w.ref === 'H-02')!.detail,
        'The plan uses every open, hazard-clear powered O2 bay. A free ADA cot remains, but this household needs powered O2 bay + ADA cot together at one site.');
      await fold(page, /newly unplaced/).click();
      assert.match((await page.locator('.diff').innerText()).replace(/\s+/g, ' '), /H-02 unplaced · No powered O2 bay left in range/);
    }
    await page.getByRole('button', { name: `Reopen ${name}` }).click();
    await page.getByRole('heading', { name: `Reopened ${name}` }).waitFor();
  }
  await page.context().close();
}));

for (const [name, viewport, touch] of [['1440×900', DESKTOP, false], ['390×844', PHONE, true]] as const) {
  pending.push(test(`Proof & cost and back return to the same confirmed live drill at ${name}, by the Back link and by the logo`, async () => {
    const page = await closure(viewport, touch);
    await confirm(page);
    const drill = page.url();
    const confirmed = (await tally(page).innerText()).replace(/\s+/g, ' ');
    assert.match(confirmed, /^17 Confirmed · bays reserved of 20 placed/i);
    for (const way of [/^Back/, 'BayMuster']) {
      await page.getByRole('link', { name: /^Proof/ }).click();
      await page.getByRole('heading', { name: 'What we checked, and how' }).waitFor();
      await page.getByRole('link', { name: way }).click();
      await page.getByRole('heading', { name: 'Wave confirmed · 17 households placed' }).waitFor();
      assert.equal(page.url(), drill);
      assert.equal((await tally(page).innerText()).replace(/\s+/g, ' '), confirmed);
      assert.match(await page.locator('header.band').innerText(), /Live drill/i);
      assert.equal(await page.getByRole('button', { name: /Start live drill/ }).count(), 0, 'the public replay did not take the drill’s place');
    }
    await page.context().close();
  }));

  pending.push(test(`a proposal built on a chosen priority comes back from Proof & cost with the same placements at ${name}, by the Back link, the logo and a reload`, async () => {
    const page = await open(viewport, touch);
    await page.getByRole('button', { name: /Start live drill/ }).click();
    await page.getByRole('button', { name: /Review wave/ }).waitFor();
    await page.getByRole('button', { name: 'Close Finley Community Center' }).click();
    await page.getByRole('heading', { name: 'Closed Finley Community Center' }).waitFor();
    const placements = (): Promise<Record<string, string>> => page.locator('details.noprint .grp').evaluateAll((groups) => Object.fromEntries(
      groups.flatMap((group) => [...group.querySelectorAll('.ln .ref')].map((ref) => [ref.textContent!, group.querySelector('h4 .sq')!.textContent!]))));
    const chosenOrder = () => page.locator('.prio .chip.cur').evaluateAll((chips) => chips.map((chip) => chip.textContent));
    const byDefault = await placements();
    assert.equal(Object.keys(byDefault).length, 18);
    await fold(page, /Priority order/).click();
    await page.getByRole('button', { name: /^ADA > Service animal/ }).click();
    await page.getByRole('heading', { name: /^Priority ADA/ }).waitFor();
    const chosen = await placements();
    assert.notDeepEqual(chosen, byDefault, 'ADA first hands the scarce bays to different households');
    const drill = page.url();
    const back = async (step: string) => {
      await page.getByRole('button', { name: /Review wave/ }).waitFor();
      assert.equal(page.url(), drill, step);
      assert.deepEqual(await placements(), chosen, `${step}: every household keeps the site the dispatcher was looking at`);
      assert.deepEqual(await chosenOrder(), ['ADA > Service animal > O2'], `${step}: the chosen order is still the selected one`);
    };
    for (const way of [/^Back/, 'BayMuster']) {
      await page.getByRole('link', { name: /^Proof/ }).click();
      await page.getByRole('heading', { name: 'What we checked, and how' }).waitFor();
      await page.getByRole('link', { name: way }).click();
      await back(`returning by ${way}`);
    }
    await page.reload();
    await back('reloading');
    await page.context().close();
  }));

  pending.push(test(`a created link stays inside the handoff panel at ${name}`, async () => {
    const page = await closure(viewport, touch);
    await confirm(page);
    for (const label of ['Shelter A intake desk', 'H-02 boarding pass']) {
      await page.getByRole('button', { name: `Create link · ${label}` }).click();
      await page.getByRole('link', { name: new RegExp(label) }).waitFor();
    }
    const measured = await page.evaluate(() => {
      const section = [...document.querySelectorAll('section.sec')].find((s) => s.querySelector('h3')?.textContent?.startsWith('Handoff links'))!;
      const panel = section.getBoundingClientRect();
      const past = (el: Element) => Math.round(Math.max(el.getBoundingClientRect().right - panel.right, panel.left - el.getBoundingClientRect().left, 0));
      return {
        width: Math.round(panel.width),
        links: [...section.querySelectorAll('a.ho')].map((a) => Math.round(a.getBoundingClientRect().width)),
        clipped: [...section.querySelectorAll('.hl, .hl *, .ln > *, .grp h4 > *')].filter((el) => past(el) > 0).map((el) => `${(el.textContent ?? '').trim().slice(0, 24)} +${past(el)}px`),
        scrolling: [...section.querySelectorAll('.ln, .grp h4'), ...document.querySelectorAll('.rail, html')].filter((el) => el.scrollWidth > el.clientWidth).map((el) => `${el.className || el.tagName} +${el.scrollWidth - el.clientWidth}px`),
      };
    });
    assert.ok(measured.width > 300 && measured.width <= viewport.width, `the panel is on screen: ${measured.width}px`);
    assert.equal(measured.links.length, 2);
    assert.ok(measured.links.every((width) => width >= 86), `each Open control keeps its full width: ${measured.links}`);
    assert.deepEqual(measured.clipped, [], 'nothing in a handoff row reaches past the panel');
    assert.deepEqual(measured.scrolling, [], 'no handoff row scrolls sideways');
    await page.context().close();
  }));

  pending.push(test(`the first screen at ${name} says who BayMuster is for, links to its source, and leaves the proof header in plain words`, async () => {
    const page = await open(viewport, touch);
    const who = page.getByText(/^For county emergency dispatchers: /);
    const start = page.getByRole('button', { name: /Start live drill/ });
    for (const part of [tally(page), who, start]) {
      const box = (await part.boundingBox())!;
      assert.ok(box.y >= 0 && box.y + box.height <= viewport.height, `ends at ${box.y + box.height}`);
    }
    assert.ok((await who.boundingBox())!.y < (await start.boundingBox())!.y);
    const source = page.getByRole('link', { name: 'Source on GitHub' }).filter({ visible: true });
    assert.equal(await source.count(), 1);
    assert.equal(await source.getAttribute('href'), 'https://github.com/markmdev/baymuster');
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth), 0);

    await page.getByRole('link', { name: /^Proof/ }).click();
    await page.getByRole('heading', { name: 'What we checked, and how' }).waitFor();
    assert.match((await page.locator('header.band').innerText()).replace(/\s+/g, ' '), touch ? /Proof & cost Back$/i : /Proof & cost · 11 migrations · live on Amplify Gen 3 Source on GitHub Back to the drill$/i);
    assert.doesNotMatch(await page.locator('header.band').innerText(), /\b[0-9a-f]{7}\b/);
    assert.equal(await page.getByRole('link', { name: 'Source on GitHub' }).filter({ visible: true }).count(), 1);
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth), 0);
    await page.getByRole('link', { name: /^Back/ }).click();
    await start.waitFor();
    assert.equal(page.url(), `${origin}/`);
    await page.context().close();
  }));
}

pending.push(test('the header keeps its last link on screen at 390, 1101, 1152, 1241 and 1440 wide, on the drill and on the proof page', async () => {
  const page = await open(DESKTOP);
  const pushed: string[] = [];
  for (const width of [390, 1101, 1152, 1241, 1440]) {
    await page.setViewportSize({ width, height: 800 });
    for (const path of ['/', '/results']) {
      await page.goto(origin + path);
      await page.evaluate(() => document.fonts.ready);
      const last = page.locator('header.band a.lnk').filter({ visible: true }).last();
      const box = (await last.boundingBox())!;
      const wide = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
      if (box.x < 0 || box.x + box.width > width || wide !== 0) {
        pushed.push(`${(await last.innerText()).trim()} on ${path} at ${width}: spans ${Math.round(box.x)} to ${Math.round(box.x + box.width)}, page ${wide} px too wide`);
      }
    }
  }
  assert.deepEqual(pushed, []);
  await page.context().close();
}));

pending.push(test('on a phone no shelter marker or coordinate label is cut off or parked under a map control, in the replay and through a live drill', async () => {
  const page = await open(PHONE, true);
  const hidden = async () => {
    await page.evaluate(() => new Promise<void>((settled) => {
      const read = () => JSON.stringify([...document.querySelectorAll('.map .sh, .maptools, .mapdock summary')].map((el) => {
        const box = el.getBoundingClientRect();
        return [box.x, box.y, box.width, box.height];
      }));
      let last = read();
      let same = 0;
      const frame = () => {
        const now = read();
        same = now === last ? same + 1 : 0;
        last = now;
        if (same < 3) requestAnimationFrame(frame);
        else settled();
      };
      requestAnimationFrame(frame);
    }));
    return measure();
  };
  const measure = () => page.evaluate(() => {
    const frame = document.querySelector('.mapwrap')!.getBoundingClientRect();
    const controls = [...document.querySelectorAll('.maptools, .mapdock summary')].map((el) => el.getBoundingClientRect());
    const marks = [
      ...[...document.querySelectorAll('.map .sh')].map((g) => ({ what: `shelter ${g.querySelector('text')!.textContent}`, box: g.getBoundingClientRect() })),
      ...[...document.querySelectorAll('.map text.gl:not(.k)')].map((t) => ({ what: `label ${t.textContent}`, box: t.getBoundingClientRect() })),
    ];
    const cut = (b: DOMRect) => b.left < frame.left || b.right > frame.right || b.top < frame.top || b.bottom > frame.bottom;
    const under = (b: DOMRect) => controls.some((c) => b.left < c.right && b.right > c.left && b.top < c.bottom && b.bottom > c.top);
    return { shelters: marks.filter((m) => m.what.startsWith('shelter')).length, bad: marks.filter((m) => cut(m.box) || under(m.box)).map((m) => m.what) };
  });
  assert.deepEqual(await hidden(), { shelters: 6, bad: [] }, 'replay');
  await page.getByRole('button', { name: /Start live drill/ }).click();
  await page.getByRole('button', { name: /Review wave/ }).waitFor();
  await page.getByRole('button', { name: 'Initial' }).waitFor();
  assert.deepEqual(await hidden(), { shelters: 6, bad: [] }, 'live drill, with the perimeter tools over the map');
  await page.getByRole('button', { name: 'Wind shift south' }).click();
  await page.getByRole('heading', { name: 'Perimeter: Wind shift south' }).waitFor();
  assert.deepEqual(await hidden(), { shelters: 6, bad: [] }, 'after the wind shift');
  await page.getByRole('button', { name: 'Edit' }).click();
  await page.getByText('Drag a point, the hatch to move it, or the square to resize.').waitFor();
  assert.deepEqual(await hidden(), { shelters: 6, bad: [] }, 'while editing, with the instruction row under the tools');
  await page.getByRole('button', { name: 'Done' }).click();
  await page.getByRole('button', { name: 'Edit' }).waitFor();
  assert.deepEqual(await hidden(), { shelters: 6, bad: [] }, 'after editing');
  await page.context().close();
}));

test('on a phone the replay opens with the tally and Start live drill on the first screen', async () => {
  const page = await open(PHONE, true);
  for (const part of [tally(page), page.getByRole('button', { name: /Start live drill/ })]) {
    const box = (await part.boundingBox())!;
    assert.ok(box.y >= 0 && box.y + box.height <= PHONE.height, `ends at ${box.y + box.height}`);
  }
  await page.context().close();
});

test('no console errors, warnings or page errors on any walk above', () => {
  assert.deepEqual(issues, []);
});

await Promise.all(pending);
