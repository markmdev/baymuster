import { KINDS, KIND_ORDER, scarcityMoves, type BayCount, type Kind, type Plan, type PlanWords, type SiteState } from './model.ts';
import { useTweenedNumber } from './shared-hooks/useTweenedNumber.ts';

const byRef = (a: { ref: string }, b: { ref: string }) => a.ref.localeCompare(b.ref, 'en', { numeric: true });

export function Target({ size = 22 }: { size?: number }) {
  return (
    <svg className="tg" width={size} height={size} viewBox="0 0 22 22" aria-hidden="true">
      <circle className="tg2" cx="11" cy="11" r="9.6" /><circle className="tg1" cx="11" cy="11" r="5.8" /><circle className="tg0" cx="11" cy="11" r="2.2" />
    </svg>
  );
}

export function Muster({ plan, bays, words }: { plan: Plan; bays: BayCount; words: PlanWords }) {
  const shown = useTweenedNumber(plan.placed);
  const cells = [
    ...[...plan.placements].sort(byRef).map((p) => ({ ref: p.ref, state: p.heldFor.length ? 'div' : 'on', note: `${plan.confirmed ? 'reserved at' : 'proposed for'} ${p.to}${p.heldFor.length ? `, diverted to keep a bay for ${p.heldFor.join(' and ')}` : ''}` })),
    ...[...plan.unplaced].sort(byRef).map((u) => ({ ref: u.ref, state: 'un', note: words.unplaced.toLowerCase() })),
  ];
  const count = Math.max(cells.length, 1);
  const pitch = Math.min(19, 400 / count);
  const side = Math.min(14, pitch - 4);
  const width = pitch * count - (pitch - side);
  const edge = (n: number) => Math.min(width, Math.max(0, n * pitch - (pitch - side) / 2));
  const cap = !plan.confirmed && plan.upper > 0 && plan.placed === plan.upper ? plan.upper : null;
  const naive = plan.greedy?.placed ?? null;
  const diverted = scarcityMoves(plan).length;
  const flag = (x: number, hollow: boolean) => <path className={hollow ? 'ms-naive' : 'ms-cap'} d={`M${x - 4} 1h8l-4 6z`} />;
  return (
    <section className="muster" aria-label="Placement tally">
      <div className="ms-read">
        <span className="n">{shown}</span>
        <div className="ms-side">
          <span className={`cap ps${plan.confirmed ? ' ok' : ''}`}>{words.state}</span>
          <span className="of">of {plan.eligible} placed</span>
          {plan.unplaced.length > 0
            ? <span className="st al"><Target size={18} />{plan.unplaced.length} {plan.confirmed ? 'not placed in this wave' : `need${plan.unplaced.length === 1 ? 's' : ''} a decision`}</span>
            : <span className="st okk">Everyone inside the buffer is placed</span>}
        </div>
      </div>
      <svg className="ms-strip" viewBox={`0 0 ${Math.max(width, 1)} ${side + 10}`} width={width} role="img"
        aria-label={`${plan.placed} of ${plan.eligible} households inside the buffer ${plan.confirmed ? 'hold a reserved bay' : 'are placed in this proposal, with no bay reserved yet'}; ${plan.unplaced.length} ${plan.confirmed ? 'not placed in this wave' : 'need a decision'}`}>
        {cells.map((c, i) => {
          const x = i * pitch, mid = side / 2;
          return (
            <g key={c.ref} className={`ms-c ${c.state}`} style={{ animationDelay: `${120 + i * 22}ms` }}>
              <title>{`${c.ref} · ${c.note}`}</title>
              {c.state === 'un'
                ? <><circle className="ring" cx={x + mid} cy={10 + mid} r={mid - 1.1} /><circle className="dot" cx={x + mid} cy={10 + mid} r={Math.max(1.4, mid * 0.3)} /></>
                : <rect x={x} y={10} width={side} height={side} rx="1.5" />}
            </g>
          );
        })}
        {naive !== null && flag(edge(naive) - (naive === cap ? 9 : 0), true)}
        {cap !== null && flag(edge(cap), false)}
      </svg>
      <p className="ms-key">
        {plan.confirmed
          ? <span><b>{bays.held}</b> of <b>{bays.usable}</b> bays reserved</span>
          : <>
              {cap !== null && <span><svg width="9" height="7" viewBox="0 0 8 6" aria-hidden="true"><path className="ms-cap" d="M0 0h8L4 6z" /></svg>Supply cap <b>{cap}</b></span>}
              {naive !== null && <span><svg width="9" height="7" viewBox="0 0 8 6" aria-hidden="true"><path className="ms-naive" d="M.8 .6h6.4L4 5.2z" /></svg>Nearest-first <b>{naive}</b></span>}
            </>}
        {diverted > 0 && <span className="dv"><i />Scarcity diverted <b>{diverted}</b></span>}
      </p>
    </section>
  );
}

const LAMP = 8, GAP = 2, COLUMN_GAP = 8;

function columns(siteList: SiteState[]) {
  const kinds = KIND_ORDER.filter((kind) => siteList.some((s) => s.shelter.capacity[kind]));
  let x = 0;
  const cols = kinds.map((kind) => {
    const most = Math.max(...siteList.map((s) => s.shelter.capacity[kind] ?? 0));
    const width = Math.max(most * (LAMP + GAP) - GAP, 16);
    const col = { kind, x, width };
    x += width + COLUMN_GAP;
    return col;
  });
  return { cols, width: x - COLUMN_GAP };
}

type MatrixProps = {
  siteList: SiteState[];
  words: PlanWords;
  canToggle: boolean;
  locked: boolean;
  onToggle: (code: string) => void;
};

export function BayMatrix({ siteList, words, canToggle, locked, onToggle }: MatrixProps) {
  const { cols, width } = columns(siteList);
  const free = (kind: Kind) => siteList.filter((s) => s.state === 'open').reduce((n, s) => {
    const k = s.kinds.find((x) => x.kind === kind);
    return n + (k ? k.capacity - k.used : 0);
  }, 0);
  const flagText = (s: SiteState) => (s.state === 'closed' ? 'Closed' : s.meters > 0 ? `In buffer · ${s.meters.toLocaleString('en-US')} m` : 'In fire perimeter');
  return (
    <div className="bm" role="table" aria-label={`Shelter bays, ${words.bays} of total, by equipment`}>
      <div className="bm-r bm-h" role="row">
        <span className="cap" role="columnheader">Shelter bays</span>
        <svg className="bm-s" width={width} height="12" viewBox={`0 0 ${width} 12`} aria-hidden="true">
          {cols.map((c) => <text key={c.kind} className="bm-k" x={c.x} y="10">{KINDS[c.kind].short === 'O2' ? <>O<tspan dy="1.6" fontSize="7.4">2</tspan></> : KINDS[c.kind].short}</text>)}
        </svg>
      </div>
      {siteList.map((s) => (
        <div key={s.shelter.code} className={`bm-r st-${s.state}`} role="row">
          <b className="sq" role="rowheader">{s.shelter.code}</b>
          <span className="nm2" role="cell">{s.shelter.short}</span>
          <span className="ct" role="cell">{s.state === 'open' ? `${s.used}/${s.capacity}` : <span className="flag">{flagText(s)}</span>}</span>
          <svg className="bm-s" width={width} height={LAMP + 2} viewBox={`0 0 ${width} ${LAMP + 2}`} role="img"
            aria-label={s.state === 'open' ? s.kinds.map((k) => `${KINDS[k.kind].label} ${k.used} of ${k.capacity} ${words.bays}`).join(', ') : 'Not in use'}>
            {cols.map((c) => {
              const k = s.kinds.find((x) => x.kind === c.kind);
              if (!k) return <circle key={c.kind} className="bm-none" cx={c.x + LAMP / 2} cy={LAMP / 2 + 1} r="1" />;
              return Array.from({ length: k.capacity }, (_, i) => (
                <rect key={c.kind + i} className={`lamp${s.state !== 'open' ? ' off' : i < k.used ? ' on' : ''}`} x={c.x + i * (LAMP + GAP) + 0.6} y="1.6" width={LAMP - 1.2} height={LAMP - 1.2} rx="1" />
              ));
            })}
          </svg>
          {canToggle && s.state !== 'buffer' && (
            <button className="bm-a" onClick={() => onToggle(s.shelter.code)} disabled={locked} aria-label={`${s.shelter.status === 'closed' ? 'Reopen' : 'Close'} ${s.shelter.name}`}>
              {s.shelter.status === 'closed' ? 'Reopen' : 'Close'}
            </button>
          )}
        </div>
      ))}
      <div className="bm-r bm-f" role="row">
        <span className="cap" role="rowheader">{words.free}</span>
        <svg className="bm-s" width={width} height="13" viewBox={`0 0 ${width} 13`} role="img" aria-label={cols.map((c) => `${KINDS[c.kind].label}: ${free(c.kind)} free`).join(', ')}>
          {cols.map((c) => <text key={c.kind} className={`bm-n${free(c.kind) === 0 ? ' zero' : ''}`} x={c.x} y="11">{free(c.kind)}</text>)}
        </svg>
      </div>
      <p className="bm-l"><svg width="30" height="10" viewBox="0 0 30 10" aria-hidden="true"><rect className="lamp on" x=".6" y="1.6" width="6.8" height="6.8" rx="1" /><rect className="lamp" x="11.6" y="1.6" width="6.8" height="6.8" rx="1" /><rect className="lamp off" x="22.6" y="1.6" width="6.8" height="6.8" rx="1" /></svg>{words.bays} · free · not in use</p>
    </div>
  );
}
