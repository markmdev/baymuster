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

test('a confirmation the drill has outrun reserves nothing and says so in plain words', async () => {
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
  assert.equal(alert, 'Nothing was reserved: the drill changed after this plan was built. Review the fresh plan below.');
  const { rows: [stored] } = await stack.admin.query(
    `select (select count(*)::int from public.dispatch_assignments where drill_id = $1) assignments,
            (select count(*)::int from public.resource_reservations where drill_id = $1) reservations`, [drillOf(page)]);
  assert.deepEqual(stored, { assignments: 0, reservations: 0 });
  assert.match(await tally(page).innerText(), /Proposed · nothing reserved/i);
  await page.getByRole('button', { name: /Review wave/ }).waitFor();
  await page.context().close();
});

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
