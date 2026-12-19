import { useMemo, useState } from 'react';
import replayData from '../data/replay.json';
import { backendReady, persona } from '../backend.ts';
import { BackendError, failureText, isSignedIn, newKey, rows, rpc, startLiveDrill, type Client } from '../calls.ts';
import { closeRing } from '../geo.ts';
import { MapSheet } from '../MapSheet.tsx';
import { useOnOpen } from '../shared-hooks/useOnOpen.ts';
import { useWindowEvent } from '../shared-hooks/useWindowEvent.ts';
import {
  FILTERS, KINDS, PRIORITY_ORDERS, diffPlans, km, matchesFilter, reasonText, scarcity, sceneFromDrill, sceneFromReplay, searchCommands, sites,
  type Command, type Filter, type LonLat, type PlanDiff, type Scene,
} from '../model.ts';
import { Badges, Band, Icon, Markdown, O2, Square, ThemeButton, Token, useTheme } from '../ui.tsx';

const replayScene = sceneFromReplay(replayData);
const PRESET_NAMES: Record<string, string> = { initial: 'Initial', wind_shift_south: 'Wind shift south' };
const REFUSALS: Record<string, string> = {
  INVALID_POLYGON: 'Not applied: the outline crosses itself.',
  POLYGON_TOO_LARGE: 'Not applied: that perimeter is larger than 1,500 km².',
  POLYGON_TOO_COMPLEX: 'Not applied: too many points.',
};

type Preset = { key: string; label: string; ring: LonLat[] };
type Handoff = { label: string; kind: 'shelter' | 'household'; id: string };
type Invite = { id: string; shelter_id: string | null; household_id: string | null; expires_at: string; href?: string };
type Live = { drillId: string; snapshot: any; scene: Scene; pending: Invite[] };

async function pendingInvites(client: Client, drillId: string): Promise<Invite[]> {
  const invites = await rows<Invite & { used_at: string | null }>(client, 'drill_invites',
    'id,shelter_id,household_id,expires_at,used_at', { drill_id: drillId });
  return invites.filter((i) => !i.used_at && Date.parse(i.expires_at) > Date.now());
}

const sameRing = (a: LonLat[], b: LonLat[]) => a.length === b.length && a.every((p, i) => Math.abs(p[0] - b[i][0]) < 1e-6 && Math.abs(p[1] - b[i][1]) < 1e-6);
const hazardTitle = (label: string) => label.replace(/ \(drill\)$/, '');
const town = (address: string) => address.split(', ')[1] ?? address;

export function Dispatch({ staticSize }: { staticSize?: { width: number; height: number } }) {
  const [theme, toggleTheme] = useTheme();
  const [live, setLive] = useState<Live | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [diff, setDiff] = useState<PlanDiff | null>(null);
  const [filter, setFilter] = useState<Filter | null>(null);
  const [palette, setPalette] = useState(false);
  const [query, setQuery] = useState('');
  const [cursor, setCursor] = useState(0);
  const [review, setReview] = useState(false);
  const [editing, setEditing] = useState(false);
  const [resetKey, setResetKey] = useState(0);
  const [perimeterNote, setPerimeterNote] = useState<{ text: string; bad: boolean } | null>(null);
  const [priority, setPriority] = useState(PRIORITY_ORDERS[0].id);
  const [tilesLive, setTilesLive] = useState(false);
  const shortcut = typeof navigator !== 'undefined' && /Mac|iPhone|iPad/.test(navigator.platform) ? '⌘K' : 'Ctrl K';
  const client = useMemo(() => (backendReady && typeof window !== 'undefined' ? persona('dispatch') : null), []);

  const scene = live?.scene ?? replayScene;
  const plan = scene.plan;
  const confirmed = plan.confirmed;
  const locked = confirmed || busy !== null;
  const siteList = sites(scene);
  const scarce = scarcity(scene);
  const presets: Preset[] = (live?.snapshot.perimeter_presets ?? []).map((p: any) => ({ key: p.key, label: p.label, ring: p.ring.slice(0, -1) }));
  const currentPreset = presets.find((p) => sameRing(p.ring, scene.hazard.ring)) ?? null;
  const order = PRIORITY_ORDERS.find((p) => p.id === priority)!;

  async function load(drillId: string, orderId = priority): Promise<Live> {
    const snapshot = await rpc(client!, 'drill_snapshot', { p_drill_id: drillId });
    if (!snapshot.drill) throw new BackendError('DRILL_GONE', 404, 'That drill has expired or was started by another visitor. Start a new one.');
    const preview = await rpc(client!, 'preview_dispatch_wave', {
      p_drill_id: drillId, p_hazard_id: snapshot.hazard.id, p_priority_order: PRIORITY_ORDERS.find((p) => p.id === orderId)!.order });
    if (!preview.ok) throw new BackendError(preview.code, 200, `The planner refused the request: ${preview.code}`);
    const scene = sceneFromDrill(snapshot, preview);
    const pending = scene.plan.confirmed ? await pendingInvites(client!, drillId) : [];
    return { drillId, snapshot, scene, pending };
  }

  async function run(label: string, work: () => Promise<void>) {
    setBusy(label);
    setError(null);
    try {
      await work();
    } catch (e) {
      setError(failureText(e));
    } finally {
      setBusy(null);
    }
  }

  const start = () => run('Starting your drill', async () => {
    const started = await startLiveDrill(client!);
    const next = await load(started.drill_id, PRIORITY_ORDERS[0].id);
    history.replaceState(null, '', `#drill=${next.drillId}`);
    setPriority(PRIORITY_ORDERS[0].id);
    setDiff(null);
    setFilter(null);
    setEditing(false);
    setPerimeterNote(null);
    setLive(next);
  });

  const replan = (title: string, change: () => Promise<{ ok: boolean; code?: string }>, orderId = priority) => run(title, async () => {
    const before = live!.scene.plan;
    const result = await change();
    if (!result.ok) throw new BackendError(result.code ?? 'REFUSED', 200, `Not applied: ${result.code}`);
    const next = await load(live!.drillId, orderId);
    setDiff(diffPlans(title, before, next.scene.plan));
    setLive(next);
  });

  const toggleSite = (code: string) => {
    const site = live!.scene.shelters.find((s) => s.code === code)!;
    const closing = site.status === 'open';
    return replan(`${closing ? 'Closed' : 'Reopened'} ${site.name}`, () =>
      rpc(client!, 'set_shelter_status', { p_drill_id: live!.drillId, p_shelter_id: site.id, p_status: closing ? 'closed' : 'open' }));
  };

  const movePerimeter = (ring: LonLat[], label: string, title: string) => run(title, async () => {
    const before = live!.scene.plan;
    const moved = await rpc(client!, 'set_hazard_zone', { p_drill_id: live!.drillId, p_ring: closeRing(ring), p_buffer_meters: scene.hazard.bufferMeters, p_label: label });
    if (!moved.ok) {
      setPerimeterNote({ text: REFUSALS[moved.code] ?? `Not applied: ${moved.code}`, bad: true });
      setResetKey((k) => k + 1);
      return;
    }
    const next = await load(live!.drillId);
    setPerimeterNote(editing ? { text: `Applied · ${moved.area_km2} km² · ${next.scene.plan.eligible} households inside`, bad: false } : null);
    setDiff(diffPlans(title, before, next.scene.plan));
    setLive(next);
  });

  const choosePriority = (id: string) => {
    const chosen = PRIORITY_ORDERS.find((p) => p.id === id)!;
    setPriority(id);
    return replan(`Priority ${chosen.label}`, async () => ({ ok: true }), id);
  };

  const holder = scarce?.holders[0] ?? plan.placements[0];
  const handoffs: Handoff[] = confirmed ? [
    ...siteList.filter((s) => s.rows.length).slice(0, 2).map(({ shelter }) => ({
      label: `Shelter ${shelter.code} intake desk`, kind: 'shelter' as const, id: shelter.id!,
    })),
    ...(holder ? [{ label: `${holder.ref} boarding pass`, kind: 'household' as const, id: holder.householdId! }] : []),
  ] : [];

  const createInvite = (h: Handoff) => run('Creating link', async () => {
    const drillId = live!.drillId;
    const intake = h.kind === 'shelter';
    const invite = await rpc(client!, 'create_drill_invite', {
      p_drill_id: drillId, p_role: intake ? 'shelter_supervisor' : 'resident', [`p_${h.kind}_id`]: h.id,
    });
    if (!invite.ok) throw new BackendError(invite.code, 200, invite.detail ?? 'Could not create the link.');
    const href = `/${intake ? 'intake' : 'pass'}#invite=${invite.token}&drill=${drillId}&${h.kind}=${h.id}`;
    const issued = { id: invite.id, href, expires_at: invite.expires_at, shelter_id: intake ? h.id : null, household_id: intake ? null : h.id };
    setLive((current) => current?.drillId === drillId ? { ...current, pending: [issued, ...current.pending] } : current);
  });

  useWindowEvent('focus', () => {
    if (!confirmed || !client || !live?.pending.length) return;
    const { drillId, pending } = live;
    void pendingInvites(client, drillId).then((active) => {
      setLive((current) => current?.pending === pending ? {
        ...current, pending: active.map((i) => ({ ...i, href: pending.find((old) => old.id === i.id)?.href })),
      } : current);
    }, (e) => setError(failureText(e)));
  });

  const confirm = () => run('Confirming the wave', async () => {
    const current = live!;
    const wave = await rpc(client!, 'confirm_dispatch_wave', {
      p_drill_id: current.drillId, p_hazard_id: current.scene.hazard.id, p_expected_state_version: current.scene.plan.stateVersion,
      p_idempotency_key: newKey(), p_plan_json: current.scene.plan.placements.map((p) => p.raw) });
    setReview(false);
    if (!wave.ok) {
      const next = await load(current.drillId);
      setDiff(diffPlans('Plan refreshed', current.scene.plan, next.scene.plan));
      setLive(next);
      throw new BackendError(wave.code, 200, wave.code === 'STALE_STATE_VERSION'
        ? 'The drill changed after this plan was built. Nothing was committed. Review the fresh plan below.'
        : `Nothing was committed: ${wave.code}. The plan below is fresh.`);
    }
    const next = await load(current.drillId);
    setEditing(false);
    setDiff(null);
    setLive(next);
  });

  useOnOpen(() => {
    const drillId = new URLSearchParams(location.hash.slice(1)).get('drill');
    if (!drillId || !client) return;
    void run('Opening your drill', async () => {
      if (!(await isSignedIn(client))) {
        history.replaceState(null, '', location.pathname);
        return;
      }
      try {
        const next = await load(drillId);
        setLive(next);
      } catch (e) {
        if (e instanceof BackendError && e.code === 'DRILL_GONE') history.replaceState(null, '', location.pathname);
        throw e;
      }
    });
  });

  const commands: Command[] = [];
  if (!live) {
    if (client) commands.push({ group: 'Drill', label: 'Start live drill', run: () => void start() });
  } else if (!confirmed) {
    for (const s of siteList) {
      if (s.state === 'buffer') continue;
      commands.push({ group: 'Replan', label: `${s.shelter.status === 'closed' ? 'Reopen' : 'Close'} ${s.shelter.name}`, run: () => void toggleSite(s.shelter.code) });
    }
    for (const p of presets) {
      if (p !== currentPreset) commands.push({ group: 'Replan', label: `Move perimeter: ${PRESET_NAMES[p.key] ?? p.label}`.toLowerCase().replace(/^m/, 'M'), run: () => void movePerimeter(p.ring, p.label, `Perimeter: ${PRESET_NAMES[p.key] ?? p.label}`) });
    }
    commands.push({ group: 'Replan', label: editing ? 'Stop editing the perimeter' : 'Edit the perimeter by hand', run: () => setEditing((e) => !e) });
    for (const p of PRIORITY_ORDERS) if (p.id !== priority) commands.push({ group: 'Priority', label: `Prioritize ${p.label}`, run: () => void choosePriority(p.id) });
    commands.push({ group: 'Dispatch', label: 'Review wave', run: () => openReview() });
  } else {
    commands.push({ group: 'Drill', label: 'Start a fresh drill', run: () => void start() });
  }
  if (live) commands.push({ group: 'Dispatch', label: 'Print dispatch brief', run: () => window.print() });
  for (const f of FILTERS) commands.push({ group: 'Filter', label: f.label, run: () => setFilter(f.id) });
  if (filter) commands.push({ group: 'Filter', label: 'Clear filters', run: () => setFilter(null) });
  commands.push({ group: 'View', label: theme === 'night' ? 'Paper sheet' : 'Night EOC mode', run: toggleTheme });
  commands.push({ group: 'View', label: 'Proof & cost', run: () => location.assign('/results') });
  const found = searchCommands(commands, query);

  const openReview = () => setReview(true);
  const runCommand = (c: Command | undefined) => {
    if (!c) return;
    setPalette(false);
    c.run();
  };

  useWindowEvent('keydown', (e) => {
    if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
      e.preventDefault();
      setPalette((open) => !open);
      setQuery('');
      setCursor(0);
      setReview(false);
    } else if (e.key === 'Escape') {
      setPalette(false);
      setReview(false);
    }
  });

  const brief = live?.snapshot.briefs.find((b: any) => b.audience === 'dispatch_only');
  const unplacedCount = plan.unplaced.length;
  const title = hazardTitle(scene.hazard.label);

  return (
    <div className="app">
      <Band mode={live ? 'Live drill' : 'Drill replay'} detail={live ? 'yours only' : scene.fixture} live={Boolean(live)}>
        <button className="cmd" onClick={() => { setPalette(true); setQuery(''); setCursor(0); }} aria-haspopup="dialog" aria-label="Commands"><Icon name="search" size={16} /><span>Commands</span><kbd>{shortcut}</kbd></button>
        <ThemeButton theme={theme} toggle={toggleTheme} />
        <a className="lnk" href="/results">Proof<span className="far"> &amp; cost</span></a>
      </Band>
      <main className="sheet">
        <aside className="side">
          <div>
            <h2>{title}</h2>
            <p className="sub">Tabletop drill · {scene.hazard.bufferMeters.toLocaleString('en-US')} m warning buffer · {plan.eligible} households inside</p>
          </div>
          <hr />
          <div>
            <p className="cap" style={{ marginBottom: 6 }}>Sites · bays held of total</p>
            <div className="bays">
              {siteList.map((s) => (
                <div key={s.shelter.code} className={`bay st-${s.state}`}>
                  <Square code={s.shelter.code} />
                  <div className="nm">{s.shelter.short}<small>{town(s.shelter.address)}</small></div>
                  <div className="ct">
                    {s.state === 'open' ? `${s.used}/${s.capacity}` : <span className="flag">{s.state === 'closed' ? 'Closed' : s.meters > 0 ? `In buffer · ${s.meters.toLocaleString('en-US')} m` : 'In fire perimeter'}</span>}
                    {live && !confirmed && s.state !== 'buffer' && (
                      <button onClick={() => void toggleSite(s.shelter.code)} disabled={locked} aria-label={`${s.shelter.status === 'closed' ? 'Reopen' : 'Close'} ${s.shelter.name}`}>
                        {s.shelter.status === 'closed' ? 'Reopen' : 'Close'}
                      </button>
                    )}
                  </div>
                  <div className="cells">
                    {s.kinds.map((k) => (
                      <span className="cg" key={k.kind}>
                        <em><O2 text={KINDS[k.kind].short} /></em>
                        <span>{Array.from({ length: k.capacity }, (_, i) => <i key={i} className={i < k.used ? 'on' : ''} />)}</span>
                      </span>
                    ))}
                  </div>
                </div>
              ))}
            </div>
          </div>
          <hr />
          <div className="key">
            <div><svg width="26" height="14"><path className="k-fire" d="M1 11L25 4" strokeWidth="2.2" /><path className="k-fire" d="M5 9.8l-1.2-4M12 7.8l-1.2-4M19 5.7l-1.2-4" strokeWidth="1.4" /></svg>Fire perimeter, uncontrolled edge</div>
            <div><svg width="26" height="14"><path className="k-fire" d="M1 7h24" strokeWidth="1.2" strokeDasharray="5 3" /></svg>{(scene.hazard.bufferMeters / 1000).toFixed(1)} km warning buffer</div>
            <div><svg width="26" height="14"><path className="k-ink" d="M1 11L25 3" strokeWidth=".8" opacity=".45" /><circle className="k-inkf" cx="3" cy="10.5" r="2.4" /></svg>Placement, straight line</div>
            <div><svg width="26" height="14"><path className="k-div" d="M2 12Q10 0 24 5" strokeWidth="2.4" /></svg>Scarcity diversion, numbered</div>
            <div><svg width="26" height="14"><path className="k-ink" d="M1 7h22" strokeWidth="3.2" /><path className="k-inkf" d="M19 3l5 4l-5 4z" /></svg>Keeps its only compatible bay</div>
            <div><svg width="26" height="14"><circle className="k-alarm" cx="13" cy="7" r="5.6" strokeWidth="1" /><circle className="k-alarmf" cx="13" cy="7" r="3.4" strokeWidth="2" /></svg>Needs a decision</div>
            <div><svg width="26" height="14"><rect className="k-inkf" x="2" y="3.5" width="7" height="7" rx="1" /><rect className="k-lamp" x="12" y="3.5" width="7" height="7" rx="1" strokeWidth="1.2" /></svg>Bay held · bay free</div>
          </div>
          <div className="sfoot">
            <span>Straight-line assignment links and geodesic distances, not road routes. {tilesLive ? 'Roads and water © OpenStreetMap contributors, tiles by OpenFreeMap.' : 'US 101 and CA 12 drawn schematically.'}</span>
            <span>Facility locations © OpenStreetMap contributors. Statuses, capacities, households and needs are synthetic drill data.</span>
          </div>
        </aside>

        <section className="mapwrap" aria-label="Drill map">
          <MapSheet scene={scene} filter={filter} theme={theme} intro={!staticSize} toolsShown={Boolean(live) && !confirmed} editing={editing && !locked}
            resetKey={resetKey} onRing={(ring) => void movePerimeter(ring, 'Custom perimeter', 'Perimeter: redrawn by hand')} onBase={setTilesLive} staticSize={staticSize} />
          {live && !confirmed && (
            <div className="maptools">
              <span className="cap">Perimeter</span>
              {presets.map((p) => (
                <button key={p.key} className={`chip${p === currentPreset ? ' cur' : ''}`} disabled={locked || p === currentPreset}
                  onClick={() => void movePerimeter(p.ring, p.label, `Perimeter: ${PRESET_NAMES[p.key] ?? p.label}`)}>{PRESET_NAMES[p.key] ?? p.label}</button>
              ))}
              <span className="sep" />
              <button className={`chip${editing ? ' cur' : ''}`} aria-pressed={editing} disabled={busy !== null} onClick={() => { setEditing((e) => !e); setPerimeterNote(null); }}>{editing ? 'Done' : 'Edit'}</button>
              {editing && <p className={`msg${perimeterNote?.bad ? ' bad' : ''}`} role="status">{perimeterNote?.text ?? 'Drag a point, the hatch to move it, or the square to resize.'}</p>}
            </div>
          )}
          <div className="fbar" role="group" aria-label="Filter the map">
            {FILTERS.map((f) => (
              <button key={f.id} className={`chip${filter === f.id ? ' cur' : ''}`} aria-pressed={filter === f.id} onClick={() => setFilter(filter === f.id ? null : f.id)}><O2 text={f.label} /></button>
            ))}
          </div>
          {filter && <div className="fchip">Showing: <O2 text={FILTERS.find((f) => f.id === filter)!.label} /><button onClick={() => setFilter(null)}>Clear</button></div>}
        </section>

        <aside className="margin">
          <div className="m-top">
            <section className="tally" aria-label="Placement tally">
              <div><div className="n">{plan.placed}</div><div className="of">of {plan.eligible} placed</div></div>
              <ul>
                <li className={unplacedCount ? 'al' : 'okk'}><Icon name={unplacedCount ? 'alert' : 'check'} /><span>{unplacedCount ? `${unplacedCount} need${unplacedCount === 1 ? 's' : ''} a decision` : 'Everyone inside the buffer is placed'}</span></li>
                {confirmed
                  ? <li><Icon name="lock" /><span><b>{plan.placed}</b> locked in by the confirmed wave</span></li>
                  : plan.greedy && <li><Icon name="swap" /><span>Nearest-first would place <b>{plan.greedy.placed}</b>{plan.greedy.stranded.length > 0 && <> and strand {plan.greedy.stranded.map((ref, i) => <span className="nw" key={ref}>{i > 0 && ', '}{ref}</span>)}</>}</span></li>}
                {plan.placed === plan.upper && unplacedCount > 0 && <li className="okk"><Icon name="check" /><span>No plan can place more: equipment supply caps it at {plan.upper}.</span></li>}
              </ul>
            </section>
            {error && <p className="alert" role="alert"><Icon name="alert" /><span>{error}</span></p>}
            {!live && (
              <div className="cta">
                <button className="btn pri big" onClick={() => void start()} disabled={!backendReady || busy !== null}>{busy ?? 'Start live drill'} {!busy && <Icon name="arrow" size={16} />}</button>
                <p>{backendReady
                  ? 'Your own copy of this drill, no sign-up. Close a shelter, move the fire, confirm a wave, then open the shelter’s intake desk.'
                  : 'This copy is the published replay only. Live drills need the BayMuster backend.'}</p>
              </div>
            )}
            {confirmed && (
              <section className="hand">
                <h3><Icon name="check" size={16} />Wave confirmed · {plan.placed} placements</h3>
                <p>Bays are locked in the database. Create a single-use link, then copy it or open it in a new tab.</p>
                {handoffs.map((h) => {
                  const pending = live!.pending.filter((i) => i[`${h.kind}_id`] === h.id);
                  const href = pending.find((i) => i.href)?.href;
                  return href
                    ? <a key={h.id} className="btn sec" href={href} target="_blank" rel="noopener">Open {h.label} <Icon name="ext" /></a>
                    : <button key={h.id} className="btn sec" disabled={busy !== null} onClick={() => void createInvite(h)}>
                        {pending.length ? 'New link' : 'Create link'} · {h.label}
                        {pending.length > 0 && <small>{pending.length} unused</small>}
                      </button>;
                })}
                <div className="row2">
                  <button className="btn sec" onClick={() => window.print()}>Print dispatch brief <Icon name="print" /></button>
                  <button className="btn sec" onClick={() => void start()} disabled={busy !== null}>Start a fresh drill <Icon name="arrow" /></button>
                </div>
              </section>
            )}
            {diff && <DiffCard key={JSON.stringify(diff)} diff={diff} scene={scene} />}
            {unplacedCount > 0 && (
              <section className="sec">
                <h3><Icon name="alert" />Needs a decision<span>{unplacedCount} of {plan.eligible}</span></h3>
                {plan.unplaced.map((u) => (
                  <div className="tag" key={u.ref}>
                    <span className="stamp">Unplaced</span>
                    <div className="r1">{u.ref} <Badges needs={u.needs} /></div>
                    <div className="why"><Icon name="alert" /><O2 text={reasonText(u.code)} /></div>
                    <code>{u.code}</code>
                    {unplacedCount === 1 && <p>{u.detail}</p>}
                  </div>
                ))}
              </section>
            )}
            {scarce && (
              <section className="sec">
                <h3><Icon name="swap" />Scarcity diversions<span>{scarce.moves.length} {scarce.moves.length === 1 ? 'move' : 'moves'}, {scarce.moves.length + scarce.holders.length} placed</span></h3>
                {scarce.holders.map((h) => {
                  const site = scene.shelters.find((s) => s.code === h.to)!;
                  return (
                    <div className="holdrow" key={h.ref}>
                      <Icon name="lock" size={16} />
                      <div><b>{h.ref}</b> <Badges needs={h.needs} /> keeps {site.code} {site.short}<small>The only compatible site for {h.ref} · {km(h.meters)}</small></div>
                    </div>
                  );
                })}
                {scarce.moves.map((mv, i) => (
                  <div className="mv" key={mv.ref}>
                    <span className="no">{i + 1}</span><span className="ref">{mv.ref}</span><Badges needs={mv.needs} />
                    <span className="to"><Icon name="arrow" size={12} /> {mv.to} {scene.shelters.find((s) => s.code === mv.to)!.short}<small>nearest was {mv.from}, {km(mv.nearestMeters)}</small></span>
                    <span className="kmv">{km(mv.meters)}</span>
                  </div>
                ))}
                {scarce.holders.length > 0 && <p className="fine">Nearest-first gives {[...new Set(scarce.moves.map((mv) => mv.from))].join(' and ')}&rsquo;s scarce bays to the closest households and strands {scarce.holders.map((h) => h.ref).join(', ')}.</p>}
              </section>
            )}
          </div>

          <div className="m-plan">
            {brief && (
              <section className="printonly">
                <h1>{brief.title}</h1>
                <p>{title} · {plan.placed} of {plan.eligible} placed · printed {new Date().toISOString().slice(0, 16).replace('T', ' ')} UTC</p>
                <div className="brief"><Markdown text={brief.body_markdown} /></div>
              </section>
            )}
            {live && !confirmed && (
              <section className="sec noprint">
                <h3>Priority order<span>who gets scarce bays first</span></h3>
                <div className="prio">
                  {PRIORITY_ORDERS.map((p) => (
                    <button key={p.id} className={`chip${p.id === priority ? ' cur' : ''}`} aria-pressed={p.id === priority} disabled={locked || p.id === priority} onClick={() => void choosePriority(p.id)}><O2 text={p.label} /></button>
                  ))}
                </div>
              </section>
            )}
            <section className="sec">
              <h3>Wave plan<span>{plan.placements.length} placements</span></h3>
              {siteList.filter((s) => s.rows.length).map((s) => (
                <div className="grp" key={s.shelter.code}>
                  <h4><Square code={s.shelter.code} />{s.shelter.name}<span>{s.rows.length}</span></h4>
                  {s.rows.map((p) => (
                    <div className={`ln${matchesFilter(scene, p.ref, filter) ? '' : ' dim'}`} key={p.ref}>
                      <span className="ref">{p.ref}</span><Badges needs={p.needs} /><span className="km">{km(p.meters)}</span>
                      {p.token ? <span className="tk"><Token value={p.token} /></span> : <span className="fr">{p.from ? `nearest was ${p.from}` : ''}</span>}
                    </div>
                  ))}
                </div>
              ))}
            </section>
            <section className="sr" aria-label="The map as a list">
              <h3>The map as a list</h3>
              <p>{title}. {plan.eligible} households are inside the {scene.hazard.bufferMeters.toLocaleString('en-US')} metre warning buffer; {plan.placed} are placed.</p>
              <ul>
                {siteList.map((s) => (
                  <li key={s.shelter.code}>
                    Site {s.shelter.code}, {s.shelter.name}, {s.shelter.address}: {s.state === 'open' ? `open, ${s.used} of ${s.capacity} bays held` : s.state === 'closed' ? 'closed' : s.meters > 0 ? `inside the warning buffer, ${s.meters} metres from the fire line, not used` : 'inside the fire perimeter, not used'}.
                    {s.rows.length > 0 && ` Receives ${s.rows.map((p) => `${p.ref} (${p.needs.map((n) => KINDS[n].label).join(' and ')}, ${km(p.meters)}${p.heldFor.length ? `, diverted from ${p.from} to keep a bay for ${p.heldFor.join(' and ')}` : ''})`).join('; ')}.`}
                  </li>
                ))}
                {plan.unplaced.map((u) => <li key={u.ref}>{u.ref} is unplaced: {reasonText(u.code)}.</li>)}
              </ul>
            </section>
            <p className="foot">Fixture {scene.fixture}. {live ? `Live drill, state version ${plan.stateVersion}, ${order.label} first.` : 'This replay is computed by the same SQL planner the live drill calls.'}</p>
          </div>
          {live && !confirmed && (
            <div className="sticky"><button className="btn pri big" onClick={openReview} disabled={busy !== null || plan.placements.length === 0}>{busy ?? `Review wave · ${plan.placements.length} placements`}</button></div>
          )}
        </aside>
      </main>

      {palette && (
        <div className="scrim" onMouseDown={(e) => { if (e.target === e.currentTarget) setPalette(false); }}>
          <div className="pal" role="dialog" aria-modal="true" aria-label="Commands">
            <div className="in">
              <Icon name="search" size={16} />
              <input autoFocus value={query} placeholder="Type a command: close veterans, wind shift, unplaced…" aria-label="Command" role="combobox" aria-expanded="true" aria-controls="palette-list"
                aria-activedescendant={found[cursor] ? `cmd-${cursor}` : undefined}
                onChange={(e) => { setQuery(e.target.value); setCursor(0); }}
                onKeyDown={(e) => {
                  if (e.key === 'ArrowDown') { e.preventDefault(); setCursor((c) => Math.min(c + 1, found.length - 1)); }
                  if (e.key === 'ArrowUp') { e.preventDefault(); setCursor((c) => Math.max(c - 1, 0)); }
                  if (e.key === 'Enter') { e.preventDefault(); runCommand(found[cursor]); }
                }} />
            </div>
            <ul id="palette-list" role="listbox">
              {found.map((c, i) => (
                <li key={c.group + c.label} id={`cmd-${i}`} role="option" aria-selected={i === cursor} className={i === cursor ? 'cur' : ''} onMouseMove={() => setCursor(i)} onClick={() => runCommand(c)}>
                  <span className="cap">{c.group}</span><span><O2 text={c.label} /></span>{i === cursor && <kbd>Enter</kbd>}
                </li>
              ))}
              {found.length === 0 && <li className="none">No command matches.</li>}
            </ul>
          </div>
        </div>
      )}

      {review && live && (
        <div className="scrim" onMouseDown={(e) => { if (e.target === e.currentTarget) setReview(false); }}>
          <div className="rev" role="dialog" aria-modal="true" aria-label="Review wave">
            <h2>Review wave</h2>
            <p>Built on state version {plan.stateVersion}. Confirming locks every bay in each household&rsquo;s bundle in one transaction.</p>
            {siteList.filter((s) => s.rows.length).map((s) => (
              <div className="rv" key={s.shelter.code}><Square code={s.shelter.code} /><span>{s.shelter.name}</span><b>{s.rows.length}</b></div>
            ))}
            {unplacedCount > 0 && <div className="warn"><Icon name="alert" /><span>{unplacedCount} household{unplacedCount > 1 ? 's stay' : ' stays'} on the decision list: {plan.unplaced.map((u, i) => <span className="nw" key={u.ref}>{i > 0 && ', '}{u.ref}</span>)}.</span></div>}
            <div className="acts">
              <button className="btn sec" onClick={() => setReview(false)}>Back</button>
              <button className="btn pri" autoFocus onClick={() => void confirm()} disabled={busy !== null}>{busy ?? `Confirm dispatch · ${plan.placements.length}`}</button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

function DiffCard({ diff, scene }: { diff: PlanDiff; scene: Scene }) {
  const quiet = !diff.moved.length && !diff.placed.length && !diff.unplaced.length && !diff.dropped.length;
  const short = (code: string) => scene.shelters.find((s) => s.code === code)?.short ?? '';
  return (
    <section className="diff" aria-live="polite">
      <h3>Replan · {diff.title}</h3>
      {quiet ? <p className="sum">No placement changed.</p> : <>
        <p className="sum">{diff.moved.length} re-routed · {diff.placed.length} newly placed · {diff.unplaced.length} newly unplaced</p>
        <div className="dgrid">
          {diff.moved.map(([ref, from, to], i) => (
            <div key={ref} className="dr" style={{ animationDelay: `${300 + i * 30}ms` }}><b>{ref}</b>{from}<Icon name="arrow" size={12} /><b>{to}</b></div>
          ))}
        </div>
        {diff.placed.map(([ref, to]) => <div className="dx good" key={ref}><Icon name="check" /><span><b>{ref}</b> now placed at <b>{to}</b> {short(to)}</span></div>)}
        {diff.unplaced.map(([ref, code]) => <div className="dx bad" key={ref}><Icon name="alert" /><span><b>{ref}</b> unplaced · <code>{code}</code></span></div>)}
        {diff.dropped.length > 0 && <div className="dx"><Icon name="check" /><span>{diff.dropped.join(', ')} now outside the warning buffer</span></div>}
      </>}
    </section>
  );
}
