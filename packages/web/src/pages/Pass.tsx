import { useMemo, useState } from 'react';
import QRCode from 'qrcode';
import { backendReady, persona } from '../backend.ts';
import { BackendError, ensureVisitor, failureText, rpc } from '../calls.ts';
import { KINDS, km, type Kind } from '../model.ts';
import { useOnOpen } from '../shared-hooks/useOnOpen.ts';
import { useWhileVisible } from '../shared-hooks/useWhileVisible.ts';
import { Badge, Badges, Band, Icon, O2, Token } from '../ui.tsx';

type PassData = {
  needs: Kind[];
  notice: { title: string; body_markdown: string } | null;
  placement: null | {
    status: string; intake_token: string; token_expires_at: string; distance_m: number; perimeter_clearance_m: number; outside_warning_area: boolean; shelter_status: string;
    shelter: { code: string; name: string; public_address: string };
    prepared: { kind: Kind; label: string; held: boolean }[];
  };
};

const REFRESH_MS = 10000;

function Qr({ text, label }: { text: string; label: string }) {
  const code = useMemo(() => QRCode.create(text, { errorCorrectionLevel: 'M' }), [text]);
  const n = code.modules.size;
  let d = '';
  for (let y = 0; y < n; y++) for (let x = 0; x < n; x++) if (code.modules.data[y * n + x]) d += `M${x} ${y}h1v1h-1z`;
  return (
    <svg viewBox={`-2 -2 ${n + 4} ${n + 4}`} shapeRendering="crispEdges" role="img" aria-label={label}>
      <rect x={-2} y={-2} width={n + 4} height={n + 4} fill="#fff" /><path d={d} fill="#111" />
    </svg>
  );
}

export function Pass() {
  const params = useMemo(() => new URLSearchParams(typeof location === 'undefined' ? '' : location.hash.slice(1)), []);
  const drillId = params.get('drill'), householdId = params.get('household');
  const client = useMemo(() => (backendReady && drillId && householdId ? persona(`pass.${drillId}.${householdId}`) : null), []);
  const [pass, setPass] = useState<PassData | null>(null);
  const [problem, setProblem] = useState<string | null>(null);

  const [stale, setStale] = useState<string | null>(null);
  const read = async () => rpc<PassData & { ok: boolean }>(client!, 'my_boarding_pass', { p_drill_id: drillId });

  useOnOpen((stillOpen) => {
    if (!client) return;
    void (async () => {
      try {
        const invite = params.get('invite');
        if (invite) {
          await ensureVisitor(client);
          const accepted = await rpc(client, 'accept_drill_invite', { p_token: invite });
          if (accepted.ok) history.replaceState(null, '', `#drill=${drillId}&household=${householdId}`);
        }
        const first = await read();
        if (stillOpen()) setPass(first);
      } catch (e) {
        if (!stillOpen()) return;
        setProblem(e instanceof BackendError && (e.code === '42501' || e.status === 401)
          ? 'This link has already been used in another browser, or it has expired. Ask the dispatcher for a new one.'
          : failureText(e));
      }
    })();
  });

  useWhileVisible(REFRESH_MS, () => {
    if (!pass) return;
    void read().then((next) => { setPass(next); setStale(null); }, (e) => setStale(`This pass may be out of date. ${failureText(e)}`));
  });

  if (!client || problem) {
    return (
      <div className="app">
        <Band mode="Boarding pass" />
        <div className="gate">
          <h1>{problem ? 'This pass did not open' : 'A boarding pass opens from a dispatch link'}</h1>
          <p>{problem ?? 'Each household gets its own link after a wave is confirmed. The pass shows that household only.'}</p>
          <a className="btn pri" href="/">Go to the drill <Icon name="arrow" size={16} /></a>
        </div>
      </div>
    );
  }
  if (!pass) return <div className="app"><Band mode="Boarding pass" /><div className="gate"><p role="status">Opening your pass…</p></div></div>;

  const p = pass.placement;
  const inside = p?.status === 'checked_in';
  const released = p?.status === 'released';
  const closed = p ? p.shelter_status !== 'open' : false;
  const expired = p ? !inside && !released && Date.parse(p.token_expires_at) <= Date.now() : false;
  return (
    <div className="app">
      <Band mode="Boarding pass" />
      <div className="passpage">
        {stale && <p className="alert" role="alert"><Icon name="alert" /><span>{stale}</span></p>}
        <article className="pass">
          <div className="ph"><span className="cap">BayMuster boarding pass</span><span className="cap">Drill</span></div>
          {p ? <>
            <p className="cap k">Your shelter</p>
            <h1>{p.shelter.name}</h1>
            <p className="addr">{p.shelter.public_address}</p>
            <div className="facts">
              <div><b>{km(p.distance_m)}</b><span>straight line</span></div>
              {closed
                ? <div className="warnf"><b>This shelter has closed</b><span>Do not travel there. Wait for a new pass.</span></div>
                : p.outside_warning_area
                  ? <div><b>Outside the warning area</b><span>{km(p.perimeter_clearance_m)} from the fire perimeter</span></div>
                  : <div className="warnf"><b>Site is being reassigned</b><span>The fire moved. Wait for a new pass.</span></div>}
            </div>
            <p className="cap k">Being prepared for you</p>
            <ul className="prep">
              {p.prepared.map((item) => (
                <li key={item.label}>
                  <Badge kind={item.kind} />
                  <span><O2 text={KINDS[item.kind].label} /><small>{item.label}</small></span>
                  {item.held && <span className="held"><Icon name="check" size={13} />Held</span>}
                </li>
              ))}
            </ul>
            <div className="perf" />
            <div className="stub">
              <Qr text={`BAYMUSTER:${p.intake_token}`} label={`Check-in code ${p.intake_token}`} />
              <div>
                <p className="cap">Show this at intake</p>
                <Token value={p.intake_token} />
                <span className={`st${inside ? ' in' : released || expired ? ' off' : ''}`}>
                  {inside ? <><Icon name="check" size={15} />Checked in</> : released ? 'Bay released' : expired ? 'Token expired' : <><Icon name="clock" size={15} />Bay held for you</>}
                </span>
              </div>
            </div>
          </> : (
            <div className="wait">
              <p className="cap k">Your shelter</p>
              <h1>Not assigned yet</h1>
              <p>The county is still finding a site with <Badges needs={pass.needs} /> free. You will not be sent somewhere that cannot take you. Keep this page open; it updates when a bay is held.</p>
            </div>
          )}
        </article>
        <aside className="pnote">
          <h2>{pass.notice?.title ?? 'What to bring'}</h2>
          <p>{pass.notice?.body_markdown}</p>
          <div className="sec"><p className="pv"><Icon name="shield" size={17} /><span>No name on this pass. The intake desk knows you by token and sees only the equipment to prepare.</span></p></div>
          <p className="foot" style={{ marginTop: 14 }}>Drill data. This pass shows only your household.</p>
        </aside>
      </div>
    </div>
  );
}
