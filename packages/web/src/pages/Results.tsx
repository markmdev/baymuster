import { useMemo, useRef, useState, type ReactNode } from 'react';
import proof from '../data/proof.json';
import { backendReady, persona } from '../backend.ts';
import { BackendError, failureText, rpc, startLiveDrill, type LiveDrill } from '../calls.ts';
import { Band, Icon, ThemeButton, useTheme } from '../ui.tsx';

const PERSONAS: Record<string, string> = {
  dispatch_1: 'Dispatch lead, own drill', dispatch_2: 'Dispatch lead of another drill', shelter_A1: 'Shelter A intake supervisor', shelter_B1: 'Shelter B intake supervisor',
  resident_A1: 'Resident H-02', resident_B1: 'Resident H-09', outsider: 'Signed-in outsider', anon: 'Signed out', database: 'Database afterwards',
};

const Row = ({ label, children }: { label: string; children: ReactNode }) => <div className="dl"><dt>{label}</dt><i /><dd>{children}</dd></div>;
const percentile = (values: number[], p: number) => [...values].sort((a, b) => a - b)[Math.min(values.length - 1, Math.ceil((p / 100) * values.length) - 1)];

function TwoBay() {
  const house = (x: number, y: number, label: string, stranded = false) => (
    <><circle className={stranded ? 'cun' : 'ch'} cx={x} cy={y} r={6} /><text className={stranded ? 'cbad' : 'cl'} x={x + 12} y={y + 3.5}>{label}</text></>
  );
  const site = (x: number, y: number, code: string, bays: string) => (
    <><rect className="cs" x={x - 10} y={y - 10} width={20} height={20} rx={2} /><text className="cst" x={x} y={y + 4}>{code}</text><text className="cl" x={x + 16} y={y + 3.5}>{bays}</text></>
  );
  return (
    <div className="cx">
      <figure>
        <figcaption>Nearest-first<span className="bad">{proof.two_bay.greedy_placed} of 2 placed</span></figcaption>
        <svg viewBox="0 0 300 150" role="img" aria-label="Nearest-first sends H-01 to Site A and takes its only oxygen bay, so H-02, who needs oxygen and an ADA cot, is stranded.">
          <path className="ck" d="M40 66L40 102" />
          {house(40, 24, 'H-02 · O2 + ADA · stranded', true)}{house(40, 60, 'H-01 · O2')}
          {site(40, 114, 'A', '1 O2 bay · 1 ADA cot')}{site(214, 114, 'B', '1 O2 bay')}
        </svg>
      </figure>
      <figure>
        <figcaption>BayMuster<span className="good">{proof.two_bay.baymuster_placed} of 2 placed</span></figcaption>
        <svg viewBox="0 0 300 150" role="img" aria-label="BayMuster diverts H-01 to Site B so that H-02 keeps Site A, its only compatible site. Both are placed.">
          <defs><marker id="cxa" viewBox="0 0 10 10" refX="7.5" refY="5" markerWidth="4.6" markerHeight="4.6" orient="auto"><path className="mk-div" d="M0 0L10 5L0 10z" /></marker></defs>
          <path className="chd" d="M33 27Q10 68 30 106" />
          <path className="cd" d="M45 65Q130 70 204 100" markerEnd="url(#cxa)" />
          {house(40, 24, 'H-02 · O2 + ADA · keeps A')}{house(40, 60, 'H-01 · O2 · diverted')}
          {site(40, 114, 'A', '1 O2 bay · 1 ADA cot')}{site(214, 114, 'B', '1 O2 bay')}
        </svg>
      </figure>
    </div>
  );
}

function Measure() {
  const [state, setState] = useState<{ text: string; busy: boolean }>({ text: '', busy: false });
  const client = useMemo(() => (backendReady && typeof window !== 'undefined' ? persona('measure') : null), []);
  const drillRef = useRef<LiveDrill | null>(null);
  const run = async () => {
    setState({ text: drillRef.current ? 'Timing 10 previews…' : 'Starting a throwaway drill…', busy: true });
    try {
      const drill = (drillRef.current ??= await startLiveDrill(client!));
      const times: number[] = [];
      for (let i = 0; i < 10; i++) {
        const started = performance.now();
        const preview = await rpc(client!, 'preview_dispatch_wave', { p_drill_id: drill.drill_id, p_hazard_id: drill.hazard_id });
        if (!preview.ok) throw new BackendError(preview.code, 200, `The planner refused the request: ${preview.code}`);
        times.push(performance.now() - started);
      }
      setState({ text: `From this browser, 10 previews: median ${percentile(times, 50).toFixed(0)} ms · slowest ${Math.max(...times).toFixed(0)} ms`, busy: false });
    } catch (e) {
      setState({ text: failureText(e), busy: false });
    }
  };
  return (
    <div className="meas">
      <button className="btn sec" onClick={() => void run()} disabled={!client || state.busy}>Measure 10 previews now</button>
      <output aria-live="polite">{client ? state.text : backendReady ? 'Enable JavaScript to time live previews.' : 'Needs the live backend.'}</output>
    </div>
  );
}

export function Results() {
  const [theme, toggleTheme] = useTheme();
  const p = proof;
  const personas = [...new Set(p.rls_matrix.rows.map((r) => r.persona))];
  return (
    <div className="app">
      <Band mode="Proof & cost" detail={p.source_commit}>
        <ThemeButton theme={theme} toggle={toggleTheme} />
        <a className="lnk" href="/">Back<span className="far"> to the drill</span></a>
      </Band>
      <div className="page res">
        <h1>What we checked, and how</h1>
        <p className="lead">The correctness, concurrency and access-rule suite below ran against real {p.platform.postgres.replace(/ \(.*\)$/, '')} with PostGIS {p.platform.extensions.postgis} and btree_gist {p.platform.extensions.btree_gist} ({p.recorded_at.slice(0, 16).replace('T', ' ')} UTC, local loopback). The same 11 migrations are live on AWS Amplify Gen 3 Basic (<code>preview</code>, PostgreSQL 17.9, PostGIS 3.5.6, btree_gist 1.7; <code>db lint</code> 0 findings; 18.49 MB database; 0% CloudWatch/S3 log delivery; 10 live browser previews median 374 ms, slowest 604 ms).</p>
        <div className="rgrid">
          <section className="rsec">
            <h2>Right people, right sites</h2>
            <TwoBay />
            <dl>
              <Row label="24-household Sonoma fixture">{p.fixture_replay.placed} of {p.fixture_replay.eligible} placed · supply caps it at {p.fixture_replay.upper_bound}</Row>
              <Row label="Nearest-first baseline">{p.fixture_replay.greedy_placed} placed · strands {p.fixture_replay.greedy_stranded.join(', ')}</Row>
              <Row label="Diverted to hold a scarce bay">{p.fixture_replay.scarcity_diversions.join(', ')}</Row>
              <Row label="Close Santa Rosa Veterans">{p.closure_replan.placed} placed{p.closure_replan.unplaced.map((u) => <code key={u}>{u}</code>)}</Row>
              <Row label="Wind shift south">{p.perimeter_move.placed} of {p.perimeter_move.eligible} placed · {p.perimeter_move.excluded.join(' and ')} inside the buffer</Row>
              <Row label="Buffer edge, geodesic meters">on line {p.geography_boundary.h19_m} m · just in {p.geography_boundary.h20_m} m · just out {p.geography_boundary.h21_m} m</Row>
              <Row label="Bad perimeters refused">self-intersection, over 1,500 km², over 64 points · state unchanged</Row>
            </dl>
          </section>
          <section className="rsec">
            <h2>One committed truth</h2>
            <div className="tw">
              <table>
                <thead><tr><th>Race for the last bay</th><th className="n">Committed</th><th className="n">Typed conflicts</th><th className="n">Overlaps</th><th className="n">Partial</th><th className="n">5xx</th></tr></thead>
                <tbody>
                  {p.race_last_bay.map((r) => (
                    <tr key={r.run}><td>10 at once · run {r.run}</td><td className="n">{r.committed}</td><td className="n">{r.capacity_conflicts}</td><td className="n">{r.overlaps}</td><td className="n">{r.partial_bundles}</td><td className="n">{r.http_5xx}</td></tr>
                  ))}
                </tbody>
              </table>
            </div>
            <dl>
              <Row label="Overlapping insert, straight to PostgreSQL">SQLSTATE {p.direct_23P01.overlapping_insert.split(' ')[0]} (exclusion constraint)</Row>
              <Row label="Same household, two slots, at once">{p.same_household_race.active_placements} active placement</Row>
              <Row label="Checked in, past window">bay stays held until release ({p.overdue_hold.released_slots} slots freed)</Row>
              <Row label="Replay same idempotency key">same wave back, {p.idempotent_replay.duplicate_rows_after_replay} duplicate rows</Row>
              <Row label="Stale state version">{p.stale_version.code}, {p.stale_version.rows_written} rows written</Row>
            </dl>
          </section>
          <section className="rsec">
            <h2>Who sees what</h2>
            <p className="fine" style={{ margin: '0 0 6px' }}>{p.rls_matrix.passed} of {p.rls_matrix.checks} checks pass. Each role reads its own rows first, then every cross-drill, cross-shelter, cross-resident and signed-out read or write is refused, and the database is unchanged afterwards.</p>
            {personas.map((persona) => {
              const checks = p.rls_matrix.rows.filter((r) => r.persona === persona);
              return (
                <details key={persona}>
                  <summary>{PERSONAS[persona] ?? persona}<span><Icon name="check" size={13} />{checks.length} {checks.length === 1 ? 'check' : 'checks'}</span></summary>
                  <table><tbody>{checks.map((r) => <tr key={r.check}><td>{r.check}</td><td>{r.got}</td></tr>)}</tbody></table>
                </details>
              );
            })}
            <dl style={{ marginTop: 8 }}>
              <Row label="Intake desk payload">tokens and equipment · 0 names, addresses or notes</Row>
              <Row label="Boarding pass payload">own household only · {p.boarding_pass.private_fields_found} private fields · {(p.boarding_pass.clearance_m / 1000).toFixed(1)} km clearance shown</Row>
            </dl>
          </section>
          <section className="rsec">
            <h2>Speed and contract</h2>
            <dl>
              <Row label="10,000-household buffer query">{p.spatial_bench.plan_nodes.at(-1)} · {p.spatial_bench.explain_execution_ms} ms · warm p95 {p.spatial_bench.query_p95_ms} ms</Row>
              <Row label={`Preview, local, ${p.latency_local.runs} runs`}>HTTP p95 {p.latency_local.preview_http_p95_ms} ms · SQL p95 {p.latency_local.preview_sql_p95_ms} ms</Row>
              <Row label={`Confirm, local, ${p.latency_local.runs} runs`}>HTTP p95 {p.latency_local.confirm_http_p95_ms} ms</Row>
              <Row label="Official Amplify client, token mode">{p.sdk_contract.drill_through_rpc} placements confirmed through /rest/rpc</Row>
              <Row label="Planner with TEMP revoked">{p.no_temp_privilege.preview_placed} placed · no temporary tables</Row>
              <Row label="Public replay, read signed out">{p.public_replay.placed} placed · {p.public_replay.private_fields_found} private fields</Row>
            </dl>
            <p className="fine">Loopback only: no network, TLS or cold wake. The button below times this browser against whichever backend this page was built for.</p>
            <Measure />
          </section>
          <section className="rsec wide">
            <h2>Cost</h2>
            <p>Built for AWS Amplify Gen 3 on the Basic plan, which is $0 a month. The judged build uses no S3, Bedrock, Route 53 or server-side rendering on the hot path: a static site calls the Gen 3 Data API, and briefs live in the same Postgres as everything else.</p>
            <div className="arch">
              <div><span className="cap">Site</span><b>Static files on the Amplify CDN</b><span>Four prerendered pages. The replay reads with JavaScript off. Fonts and the county outline ship with the site.</span></div>
              <div><span className="cap">Sign-in</span><b>Managed auth, no login wall</b><span>Start live drill signs a throwaway visitor up. Each intake desk and boarding pass is its own signed-in person.</span></div>
              <div><span className="cap">Data</span><b>One PostgreSQL 17 database</b><span>PostGIS geography, row-level security, the planner and the atomic bay lock all run in SQL behind /rest/rpc.</span></div>
            </div>
            <div className="tw">
              <table>
                <thead><tr><th>Basic allowance, per month</th><th>What uses it here</th><th>Measured</th></tr></thead>
                <tbody>
                  <tr><td>100 BCU-hours per backend</td><td>Drill previews, confirms, intake reads</td><td>Live on Basic (1 BCU max; 10 hosted previews median 374 ms, slowest 604 ms; 0% DB/access log delivery)</td></tr>
                  <tr><td>1 GB-month database storage per branch</td><td>Drills expire after 24 h; 24 households each</td><td>18.49 MB measured on hosted PostgreSQL 17.9 + PostGIS 3.5.6 (1.8% of cap)</td></tr>
                  <tr><td>1M CDN requests · 100 GB transfer</td><td>Static pages and map geometry</td><td>Static prerendered bundle (~1.6 MB uncompressed, ~450 KB gzip); zero SSR/S3/Bedrock on hot path</td></tr>
                </tbody>
              </table>
            </div>
            <p className="fine">Map tiles come from OpenFreeMap, which is free and needs no key. If it is unreachable the bundled county sheet is the map.</p>
          </section>
        </div>
      </div>
    </div>
  );
}
