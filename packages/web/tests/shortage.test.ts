import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { startDrill, startStack, type Stack } from '../../local-backend/tests/support.ts';
import { KINDS, KIND_ORDER, freeBays, sceneFromDrill, sites, type Kind, type Scene } from '../src/model.ts';

const OPEN = ['A', 'B', 'C', 'D', 'E'];
const pairs = OPEN.flatMap((a, i) => OPEN.slice(i + 1).map((b) => [a, b]));

let stack: Stack;
before(async () => {
  stack = await startStack('shortage');
});
after(() => stack.close());

async function planned(closed: string[], preset = 'initial'): Promise<Scene> {
  const d = await startDrill(stack);
  for (const code of closed) {
    const shut = await stack.rpc(d.lead, 'set_shelter_status', { p_drill_id: d.drillId, p_shelter_id: d.shelters[code], p_status: 'closed' });
    assert.ok(shut.body.ok, `close ${code}`);
  }
  let snapshot = (await stack.rpc(d.lead, 'drill_snapshot', { p_drill_id: d.drillId })).body;
  if (preset !== 'initial') {
    const moved = snapshot.perimeter_presets.find((p: { key: string }) => p.key === preset);
    const applied = await stack.rpc(d.lead, 'set_hazard_zone', { p_drill_id: d.drillId, p_ring: moved.ring, p_buffer_meters: snapshot.hazard.buffer_meters, p_label: moved.label });
    assert.ok(applied.body.ok, preset);
    snapshot = (await stack.rpc(d.lead, 'drill_snapshot', { p_drill_id: d.drillId })).body;
  }
  const plan = (await stack.rpc(d.lead, 'preview_dispatch_wave', { p_drill_id: d.drillId, p_hazard_id: snapshot.hazard.id })).body;
  assert.ok(plan.ok);
  return sceneFromDrill(snapshot, plan);
}

function claimedGone(text: string): Kind[] {
  const claims = [...text.matchAll(/No ([^.]+?) left in range|uses every open, hazard-clear ([^.]+?)\./g)].map((m) => m[1] ?? m[2]);
  return KIND_ORDER.filter((kind) => claims.some((claim) => claim.includes(KINDS[kind].name)));
}

const pending: Promise<void>[] = [];

pending.push(test('closing Finley leaves H-02 short of oxygen power, and says so while an ADA cot is still free', async () => {
  const scene = await planned(['C']);
  const free = freeBays(sites(scene));
  assert.deepEqual([free.oxygen_bay, free.ada_cot], [0, 1]);
  const stranded = scene.plan.unplaced.find((u) => u.ref === 'H-02')!;
  assert.deepEqual(stranded.needs, ['oxygen_bay', 'ada_cot']);
  assert.equal(stranded.reason, 'No powered O2 bay left in range');
  assert.equal(stranded.detail, 'The plan uses every open, hazard-clear powered O2 bay. A free ADA cot remains, but this household needs powered O2 bay + ADA cot together at one site.');
}));

pending.push(test('whatever closes or burns, no household is told a bay has run out while the sheet shows one free', async () => {
  const scenarios = [[], ...OPEN.map((code) => [code]), ...pairs].flatMap((closed) => ['initial', 'wind_shift_south'].map((preset) => ({ closed, preset })));
  let shortages = 0;
  for (const { closed, preset } of scenarios) {
    const scene = await planned(closed, preset);
    const free = freeBays(sites(scene));
    for (const u of scene.plan.unplaced) {
      const gone = claimedGone(`${u.reason}. ${u.detail}`);
      shortages += gone.length;
      for (const kind of gone) assert.equal(free[kind], 0, `${u.ref} with ${closed.join('+') || 'nothing'} closed, ${preset}: “${u.reason}” while ${free[kind]} ${KINDS[kind].name} free`);
      assert.doesNotMatch(`${u.reason} ${u.detail}`, /CAPACITY_EXHAUSTED|[a-z]_[a-z]/, 'no raw code or kind reaches the sheet');
      assert.doesNotMatch(`${u.reason} ${u.detail}`, /higher-priority|scarcer/, 'no shortage claims who outranked whom: distance alone can break the tie');
    }
  }
  assert.ok(shortages > 40, `the walk met ${shortages} shortage claims`);
}));

await Promise.all(pending);
