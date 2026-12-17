import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { closeRing, COUNTY_VIEW, fitProjection, focusBounds, graticule, mapModel, ringAreaKm2, scaleRing } from '../src/geo.ts';
import {
  diffPlans, findToken, FILTERS, km, matchesFilter, reasonText, scarcity, sceneFromReplay, searchCommands, sites, tokenParts, type Plan,
} from '../src/model.ts';

const replay = JSON.parse(readFileSync(new URL('../src/data/replay.json', import.meta.url), 'utf8'));
const scene = sceneFromReplay(replay);
const pad = { t: 70, r: 26, b: 62, l: 26 };

test('the published replay places 19 of 20 and leaves H-05 with a reason code', () => {
  assert.equal(scene.plan.placed, 19);
  assert.equal(scene.plan.eligible, 20);
  assert.deepEqual(scene.plan.unplaced.map((u) => [u.ref, u.code]), [['H-05', 'CAPACITY_EXHAUSTED:dialysis_transfer']]);
  assert.equal(scene.plan.greedy?.placed, 18);
  assert.deepEqual(scene.plan.greedy?.stranded, ['H-02', 'H-05']);
});

test('the published replay carries no household names, addresses or notes', () => {
  const text = JSON.stringify(replay);
  for (const field of ['display_name', 'street_address', 'case_notes', 'household_id', 'intake_token']) assert.ok(!text.includes(field), field);
  assert.ok(!/household"\s*:\s*"[A-Z][a-z]+ household/.test(text));
});

test('only true scarcity diversions are marked, and they hold the bay for H-02', () => {
  const s = scarcity(scene)!;
  assert.deepEqual(s.moves.map((m) => `${m.ref}>${m.to}`).sort(), ['H-01>C', 'H-08>E', 'H-09>B']);
  assert.deepEqual(s.holders.map((h) => `${h.ref}>${h.to}`), ['H-02>A']);
  assert.equal(scene.plan.placements.filter((p) => p.heldFor.length > 0).length, 3);
});

test('site states: five open, the library sits inside the fire perimeter, lamps never exceed capacity', () => {
  const list = sites(scene);
  assert.deepEqual(list.map((s) => `${s.shelter.code}:${s.state}`), ['A:open', 'B:open', 'C:open', 'D:open', 'E:open', 'F:buffer']);
  assert.equal(list.find((s) => s.shelter.code === 'F')!.meters, 0);
  for (const s of list) for (const k of s.kinds) assert.ok(k.used <= k.capacity, `${s.shelter.code} ${k.kind}`);
  assert.equal(list.reduce((n, s) => n + s.rows.length, 0), 19);
});

test('a replan diff names who moved, who was newly placed and who lost a place', () => {
  const before: Plan = scene.plan;
  const after: Plan = {
    ...before,
    placements: before.placements.filter((p) => p.ref !== 'H-02').map((p) => (p.ref === 'H-01' ? { ...p, to: 'A' } : p)),
    unplaced: [...before.unplaced, { ref: 'H-02', needs: ['oxygen_bay', 'ada_cot'], code: 'SHELTER_CLOSED', detail: '' }],
  };
  const diff = diffPlans('Closed A', before, after);
  assert.deepEqual(diff.moved, [['H-01', 'C', 'A']]);
  assert.deepEqual(diff.unplaced, [['H-02', 'SHELTER_CLOSED']]);
  assert.deepEqual(diff.placed, []);
  assert.deepEqual(diff.dropped, []);
  assert.deepEqual(diffPlans('same', before, before).moved, []);
});

test('filters pick households by need, diversion and unplaced state', () => {
  assert.ok(matchesFilter(scene, 'H-05', 'unplaced'));
  assert.ok(!matchesFilter(scene, 'H-02', 'unplaced'));
  assert.ok(matchesFilter(scene, 'H-01', 'diverted'));
  assert.ok(matchesFilter(scene, 'H-02', 'oxygen_bay'));
  assert.ok(matchesFilter(scene, 'H-05', null));
  assert.equal(new Set(FILTERS.map((f) => f.id)).size, FILTERS.length);
});

test('the command palette matches every typed word, in any order', () => {
  const commands = ['Close Santa Rosa Veterans Memorial Building', 'Move perimeter: wind shift south', 'Needs O2 power'].map((label) => ({ group: 'Replan', label, run: () => {} }));
  assert.deepEqual(searchCommands(commands, 'veterans close').map((c) => c.label), [commands[0].label]);
  assert.deepEqual(searchCommands(commands, 'o₂').map((c) => c.label), [commands[2].label]);
  assert.equal(searchCommands(commands, '').length, 3);
  assert.equal(searchCommands(commands, 'chat with ai').length, 0);
});

test('find a token works from the last three characters, with or without the dash', () => {
  const rows = [{ intake_token: 'BM-6AG9VS' }, { intake_token: 'BM-D175TC' }];
  assert.deepEqual(findToken(rows, '9vs'), [rows[0]]);
  assert.deepEqual(findToken(rows, 'bm-d17'), [rows[1]]);
  assert.equal(findToken(rows, '').length, 2);
  assert.equal(findToken(rows, 'zzz').length, 0);
  assert.deepEqual(tokenParts('BM-6AG9VS'), ['BM-6AG', '9VS']);
});

test('reason codes read as plain sentences and distances as kilometres', () => {
  assert.equal(reasonText('CAPACITY_EXHAUSTED:dialysis_transfer'), 'No dialysis transfer left in range');
  assert.equal(reasonText('SHELTER_CLOSED'), 'Only compatible site is closed');
  assert.equal(km(7421), '7.4 km');
});

test('the county sheet keeps every household and the three numbered diversions on the page', () => {
  const projection = fitProjection(COUNTY_VIEW, 732, 844, pad);
  const m = mapModel(scene, projection, 732, 844, pad, null);
  assert.equal(m.homes.length, scene.households.length);
  for (const h of m.homes) assert.ok(h.x >= 0 && h.x <= 732 && h.y >= 0 && h.y <= 844, h.ref);
  assert.deepEqual(m.links.filter((l) => l.kind === 'scarcity').map((l) => l.number).sort(), [1, 2, 3]);
  assert.equal(m.links.filter((l) => l.kind === 'hold').length, 1);
  assert.equal(m.links.filter((l) => l.kind === 'calm').length, 15);
  assert.ok(m.sites.every((s) => !s.offscreen));
});

test('the phone crop pins far shelters to the edge instead of losing them', () => {
  const size = { width: 390, height: 392 };
  const inset = { t: 22, r: 20, b: 46, l: 20 };
  const m = mapModel(scene, fitProjection(focusBounds(scene), size.width, size.height, inset), size.width, size.height, inset, null);
  assert.ok(m.sites.some((s) => s.offscreen));
  for (const s of m.sites) assert.ok(s.x >= 0 && s.x <= size.width && s.y >= 0 && s.y <= size.height, s.shelter.code);
});

test('perimeter helpers: area, scaling about the centre, closed six-decimal rings, graticule labels', () => {
  const ring = scene.hazard.ring;
  const area = ringAreaKm2(ring);
  assert.ok(area > 20 && area < 80, String(area));
  assert.ok(Math.abs(ringAreaKm2(scaleRing(ring, 2)) / area - 4) < 0.05);
  const closed = closeRing(ring);
  assert.deepEqual(closed[0], closed[closed.length - 1]);
  assert.ok(closed.flat().every((n) => Number(n.toFixed(6)) === n));
  const lines = graticule(COUNTY_VIEW, 0.1);
  assert.ok(lines.lats.some((l) => /38°30′?'?N/.test(l.label)), lines.lats.map((l) => l.label).join(' '));
});
