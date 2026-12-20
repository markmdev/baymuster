import { useMemo, useState } from 'react';
import { backendReady, persona } from '../backend.ts';
import { BackendError, acceptHandoff, failureText, rows, rpc } from '../calls.ts';
import { KINDS, KIND_ORDER, findToken, reasonText, type Kind } from '../model.ts';
import { useOnOpen } from '../shared-hooks/useOnOpen.ts';
import { useWhileVisible } from '../shared-hooks/useWhileVisible.ts';
import { Badge, Badges, Band, Icon, ThemeButton, Token, useTheme } from '../ui.tsx';

type Arrival = {
  assignment_id: string; intake_token: string; status: 'dispatched' | 'in_transit' | 'checked_in' | 'released';
  required_equipment_tags: Kind[]; allocated_slot_labels: string[]; checked_in_at: string | null; token_expires_at: string;
};
type Site = { code: string; name: string; public_address: string };
type Desk = { site: Site; arrivals: Arrival[] };

const REFRESH_MS = 15000;
const simple = (a: Arrival) => (a.required_equipment_tags.length === 1 && a.required_equipment_tags[0] === 'general_cot' ? 1 : 0);

export function Intake() {
  const [theme, toggleTheme] = useTheme();
  const params = useMemo(() => new URLSearchParams(typeof location === 'undefined' ? '' : location.hash.slice(1)), []);
  const drillId = params.get('drill'), shelterId = params.get('shelter');
  const client = useMemo(() => (backendReady && drillId && shelterId ? persona(`intake.${drillId}.${shelterId}`) : null), []);
  const [desk, setDesk] = useState<Desk | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const [find, setFind] = useState('');
  const [pending, setPending] = useState<string | null>(null);
  const [fresh, setFresh] = useState<string | null>(null);
  const [stale, setStale] = useState<string | null>(null);

  async function refresh() {
    const arrivals = await rpc<Arrival[]>(client!, 'list_shelter_intake', { p_drill_id: drillId, p_shelter_id: shelterId });
    setDesk((current) => (current ? { ...current, arrivals } : current));
    return arrivals;
  }

  useOnOpen((stillOpen) => {
    if (!client) return;
    void (async () => {
      try {
        await acceptHandoff(client, params, 'shelter');
        const [arrivals, site] = await Promise.all([
          rpc<Arrival[]>(client, 'list_shelter_intake', { p_drill_id: drillId, p_shelter_id: shelterId }),
          rows<Site>(client, 'shelters', 'code,name,public_address', { id: shelterId! }),
        ]);
        if (stillOpen()) setDesk({ site: site[0], arrivals });
      } catch (e) {
        if (!stillOpen()) return;
        setProblem(e instanceof BackendError && (e.code === '42501' || e.status === 401)
          ? 'This link has already been used in another browser, or it has expired. Ask the dispatcher to open the intake desk again.'
          : failureText(e));
      }
    })();
  });

  useWhileVisible(REFRESH_MS, () => {
    if (!desk) return;
    void refresh().then(() => setStale(null), (e) => setStale(`This list may be out of date. ${failureText(e)}`));
  });

  const act = async (arrival: Arrival, fn: 'mark_intake_arrived' | 'release_assignment') => {
    setPending(arrival.intake_token);
    setProblem(null);
    try {
      const result = await rpc(client!, fn, { p_drill_id: drillId, p_shelter_id: shelterId, p_intake_token: arrival.intake_token });
      if (result.code === 'TOKEN_EXPIRED') throw new BackendError(result.code, 200, `#${arrival.intake_token} has expired and cannot be checked in. Release its bay to return it to this shelter’s capacity.`);
      if (!result.ok) throw new BackendError(result.code, 200, `Not done. ${reasonText(result.code)}.`);
      setFresh(fn === 'mark_intake_arrived' ? arrival.intake_token : null);
      await refresh();
      setNote(fn === 'mark_intake_arrived' ? `#${arrival.intake_token} checked in` : `#${arrival.intake_token} released. Its bays are back in this shelter’s capacity.`);
    } catch (e) {
      setProblem(failureText(e));
    } finally {
      setPending(null);
    }
  };

  if (!client || (problem && !desk)) {
    return (
      <div className="app">
        <Band mode="Shelter intake" />
        <div className="gate">
          <h1>{problem ? 'This desk did not open' : 'The intake desk opens from a dispatch link'}</h1>
          <p>{problem ?? 'A dispatcher confirms a wave, then opens each shelter’s desk from the drill. That link signs this browser in for one site only.'}</p>
          <a className="btn pri" href="/">Go to the drill <Icon name="arrow" size={16} /></a>
        </div>
      </div>
    );
  }
  if (!desk) return <div className="app"><Band mode="Shelter intake" /><div className="gate"><p role="status">Opening the desk…</p></div></div>;

  const active = desk.arrivals.filter((a) => a.status !== 'released');
  const waiting = active.filter((a) => a.status !== 'checked_in').sort((a, b) => simple(a) - simple(b));
  const arrived = active.filter((a) => a.status === 'checked_in');
  const shown = new Set(findToken(active, find).map((a) => a.intake_token));
  const totals = KIND_ORDER.map((kind) => ({ kind, count: active.filter((a) => a.required_equipment_tags.includes(kind)).length })).filter((t) => t.count);
  const prep = KIND_ORDER.map((kind) => ({ kind, count: waiting.filter((a) => a.required_equipment_tags.includes(kind)).length })).filter((p) => p.count);

  const row = (a: Arrival) => {
    const inside = a.status === 'checked_in';
    const expired = !inside && Date.parse(a.token_expires_at) <= Date.now();
    const isFresh = fresh === a.intake_token;
    return (
      <article className={`arr${inside ? ' in' : ''}`} key={a.assignment_id} hidden={!shown.has(a.intake_token)}>
        <div className="tk"><Token value={a.intake_token} /></div>
        <div className="gear"><Badges needs={a.required_equipment_tags} /><small>{a.allocated_slot_labels.join(' · ')}</small></div>
        <div className="stat">
          <i className={`lampi${isFresh ? ' fresh' : ''}`} />
          <span className="punch"><i className="on" /><i className={inside ? `on${isFresh ? ' fresh' : ''}` : ''} /></span>
          {inside ? 'Arrived' : expired ? 'Token expired' : 'Expected'}
        </div>
        <div className="act">
          {inside || expired
            ? <button className="btn sec" disabled={pending !== null} onClick={() => void act(a, 'release_assignment')}>Release bay</button>
            : <button className="btn pri" disabled={pending !== null} onClick={() => void act(a, 'mark_intake_arrived')}>Mark arrived</button>}
        </div>
      </article>
    );
  };

  return (
    <div className="app">
      <Band mode={`Intake · ${desk.site.code}`}>
        <span className="lnk who">Signed in as intake supervisor, this site only</span>
        <ThemeButton theme={theme} toggle={toggleTheme} />
      </Band>
      <div className="page">
        <section className="form">
          <div><p className="cap">Site</p><h1>{desk.site.name}</h1><p className="addr">{desk.site.public_address}</p></div>
          <div><p className="cap">Expected</p><p className="num">{waiting.length}</p></div>
          <div><p className="cap">Checked in</p><p className="num">{arrived.length}</p></div>
          <div><p className="cap">Equipment reserved here</p><div className="preps">{totals.length ? totals.map((t) => <span key={t.kind}><Badge kind={t.kind} />× {t.count}</span>) : <span>Nothing reserved</span>}</div></div>
        </section>
        <p className="priv"><Icon name="shield" size={18} /><span><b>Tokens and equipment only.</b> Names, addresses and case notes stay with the county EOC. Match the token, prep the bay, don&rsquo;t ask for a diagnosis.</span></p>
        <div className="desk">
          <section className="arrs">
            <label className="find"><Icon name="search" size={16} /><input value={find} onChange={(e) => setFind(e.target.value)} placeholder="Scan a pass or type the last 3" aria-label="Find a token" autoComplete="off" /></label>
            {(problem ?? stale) && <p className="alert" role="alert"><Icon name="alert" /><span>{problem ?? stale}</span></p>}
            {note && <div className="note" role="status"><Icon name="check" />{note}</div>}
            <div className="board">
              <div className="bhd"><span className="cap">Token</span><span className="cap">Prepare</span><span className="cap">Status</span><span className="cap">Action</span></div>
              {waiting.map(row)}
              {arrived.map(row)}
              {active.length === 0 && <p className="empty">No one is assigned to this site in the confirmed wave.</p>}
              {active.length > 0 && shown.size === 0 && <p className="empty">No token here matches &ldquo;{find}&rdquo;.</p>}
            </div>
          </section>
          <aside className="brief">
            <div className="bh">
              <div style={{ flex: 1 }}><h2>Before arrivals</h2><p className="v">{desk.site.name} · bays reserved for this wave</p></div>
              <button className="btn sec" onClick={() => window.print()}><Icon name="print" />Print</button>
            </div>
            {prep.length > 0
              ? <ul>{prep.map((p) => <li key={p.kind}><Badge kind={p.kind} /><span>{KINDS[p.kind].prep}<small>{p.count} expected</small></span></li>)}</ul>
              : <p>{active.length ? 'Everyone expected here has checked in.' : 'No bay is reserved at this site in the confirmed wave.'}</p>}
          </aside>
        </div>
      </div>
    </div>
  );
}
