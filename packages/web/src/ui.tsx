import { Fragment, useRef, useSyncExternalStore, type ReactNode } from 'react';
import { useWindowEvent } from './shared-hooks/useWindowEvent.ts';
import { KINDS, tokenParts, type Kind } from './model.ts';

const ICONS = {
  check: 'M3.5 8.5l3 3 6-7',
  clock: 'M8 4.5V8l2.2 1.6M14 8A6 6 0 1 1 2 8a6 6 0 0 1 12 0Z',
  alert: 'M8 4.2v4.6M8 11.4v.4',
  arrow: 'M3 8h10M9.5 4.5 13 8l-3.5 3.5',
  lock: 'M4.5 7.5h7v5.5h-7zM6 7.5V5.6a2 2 0 0 1 4 0v1.9',
  print: 'M4.5 6V2.5h7V6M4.5 11.5h-2V6h11v5.5h-2M4.5 9.5h7v4h-7z',
  x: 'M4 4l8 8M12 4l-8 8',
  swap: 'M3 5.5h9.5M10 3l2.5 2.5L10 8M13 10.5H3.5M6 8l-2.5 2.5L6 13',
  search: 'M11 11l3 3M12 7.5a4.5 4.5 0 1 1-9 0 4.5 4.5 0 0 1 9 0Z',
  ext: 'M6 3.5H3.5v9h9V10M9 3.5h3.5V7M12.5 3.5 7.5 8.5',
  shield: 'M8 2.2l4.8 1.8v3.6c0 3-2 5-4.8 6.2C5.2 12.6 3.2 10.6 3.2 7.6V4z',
  moon: 'M13 9.6A5.6 5.6 0 0 1 6.4 3 5.6 5.6 0 1 0 13 9.6Z',
  sun: 'M8 5.2a2.8 2.8 0 1 0 0 5.6 2.8 2.8 0 0 0 0-5.6ZM8 1.8v1.4M8 12.8v1.4M1.8 8h1.4M12.8 8h1.4M3.6 3.6l1 1M11.4 11.4l1 1M3.6 12.4l1-1M11.4 4.6l1-1',
  enter: 'M12.5 3.5v5h-9M6 6 3.5 8.5 6 11',
  chevron: 'M5.5 3.5 10 8l-4.5 4.5',
  layers: 'M8 2.5 2.5 5.5 8 8.5l5.5-3zM2.5 8.5 8 11.5l5.5-3',
  filter: 'M2.5 4h11M4.5 8h7M6.5 12h3',
};
export type IconName = keyof typeof ICONS;

export function Icon({ name, size = 14 }: { name: IconName; size?: number }) {
  return (
    <svg className="ic" width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d={ICONS[name]} />
    </svg>
  );
}

export function O2({ text }: { text: string }) {
  const parts = text.split('O2');
  return <>{parts.map((part, i) => <Fragment key={i}>{i > 0 && <>O<span className="sub2">2</span></>}{part}</Fragment>)}</>;
}

const MARK_WIDTH: Record<Kind, number> = { oxygen_bay: 32, ada_cot: 36, dialysis_transfer: 40, animal_bay: 38, general_cot: 34 };

function markShape(kind: Kind, w: number) {
  if (kind === 'oxygen_bay') return <rect className="nm-line" x=".75" y=".75" width={w - 1.5} height="18.5" rx="9.25" />;
  if (kind === 'ada_cot') return <><rect className="nm-line" x=".75" y=".75" width={w - 1.5} height="18.5" rx="1" /><rect className="nm-hair" x="3.5" y="3.5" width={w - 7} height="13" /></>;
  if (kind === 'dialysis_transfer') return <path className="nm-fill" d={`M7 0H${w - 7}L${w} 10L${w - 7} 20H7L0 10Z`} />;
  if (kind === 'animal_bay') return <><rect className="nm-line" x=".75" y=".75" width={w - 1.5} height="18.5" rx="1" /><rect className="nm-fill" x="0" y="0" width="5.5" height="20" rx="1" /></>;
  return <rect className="nm-dash" x=".5" y=".5" width={w - 1} height="19" rx="1" />;
}

export function Badge({ kind }: { kind: Kind }) {
  const w = MARK_WIDTH[kind];
  const short = KINDS[kind].short;
  const centre = kind === 'animal_bay' ? w / 2 + 2.5 : w / 2;
  return (
    <svg className={`nm ${kind}`} width={w} height="20" viewBox={`0 0 ${w} 20`} role="img" aria-label={KINDS[kind].label}>
      <title>{KINDS[kind].label}</title>
      {markShape(kind, w)}
      <text x={centre} y="14">{short === 'O2' ? <>O<tspan dy="2" fontSize="8.5">2</tspan></> : short}</text>
    </svg>
  );
}

export function Badges({ needs }: { needs: Kind[] }) {
  return <span className="bds">{needs.map((kind) => <Badge key={kind} kind={kind} />)}</span>;
}

export function Token({ value }: { value: string }) {
  const [head, tail] = tokenParts(value);
  return <span className="tok" aria-label={`Token ${value}`}>#{head}<i>{tail}</i></span>;
}

export function Square({ code }: { code: string }) {
  return <b className="sq">{code}</b>;
}

export type Theme = 'paper' | 'night';
const THEME_KEY = 'baymuster.theme';

const themeWatchers = new Set<() => void>();

export const storedTheme = (): Theme => (localStorage.getItem(THEME_KEY) === 'night' ? 'night' : 'paper');

export function showTheme(theme: Theme): void {
  document.documentElement.dataset.theme = theme;
  for (const watcher of themeWatchers) watcher();
}

function watchTheme(watcher: () => void): () => void {
  const fromAnotherTab = (event: StorageEvent) => { if (event.key === THEME_KEY) showTheme(storedTheme()); };
  themeWatchers.add(watcher);
  window.addEventListener('storage', fromAnotherTab);
  return () => {
    themeWatchers.delete(watcher);
    window.removeEventListener('storage', fromAnotherTab);
  };
}

export function useTheme(): [Theme, () => void] {
  const theme = useSyncExternalStore(watchTheme, storedTheme, (): Theme => 'paper');
  const toggle = () => {
    const next = theme === 'night' ? 'paper' : 'night';
    localStorage.setItem(THEME_KEY, next);
    showTheme(next);
  };
  return [theme, toggle];
}

const Logo = () => (
  <svg width="24" height="24" viewBox="0 0 24 24" aria-hidden="true">
    <path d="M2 3h20v18H2z" fill="none" stroke="#F3F2EC" strokeWidth="2" />
    <path d="M2 9h6v12" fill="none" stroke="#F3F2EC" strokeWidth="2" />
    <circle cx="16" cy="12" r="3.2" fill="#D9411E" />
  </svg>
);

export function Band({ mode, detail, live = false, children }: { mode: string; detail?: string; live?: boolean; children?: ReactNode }) {
  return (
    <header className="band">
      <a className="brand" href="/"><Logo />BayMuster</a>
      <span className="band-t">Mass-care dispatch · Sonoma County fire drill</span>
      <span className={`mode${live ? ' live' : ''}`}>{mode}{detail && <span className="far"> · {detail}</span>}</span>
      <span className="grow" />
      {children}
    </header>
  );
}

export function ThemeButton({ theme, toggle }: { theme: Theme; toggle: () => void }) {
  const label = theme === 'night' ? 'Switch to paper sheet' : 'Switch to night EOC mode';
  return (
    <button className="cmd icon" onClick={toggle} aria-label={label} title={label} aria-pressed={theme === 'night'}>
      <Icon name={theme === 'night' ? 'sun' : 'moon'} size={16} />
    </button>
  );
}

export function Markdown({ text }: { text: string }) {
  const blocks: ReactNode[] = [];
  let list: { ordered: boolean; items: string[] } | null = null;
  const flush = () => {
    if (!list) return;
    const items = list.items.map((item, i) => <li key={i}><span>{item}</span></li>);
    blocks.push(list.ordered ? <ol key={blocks.length}>{items}</ol> : <ul key={blocks.length}>{items}</ul>);
    list = null;
  };
  for (const line of text.split('\n')) {
    const bullet = /^- (.*)$/.exec(line);
    const numbered = /^\d+\. (.*)$/.exec(line);
    if (bullet || numbered) {
      const ordered = Boolean(numbered);
      if (!list || list.ordered !== ordered) {
        flush();
        list = { ordered, items: [] };
      }
      list.items.push((bullet ?? numbered)![1]);
      continue;
    }
    flush();
    if (line.startsWith('## ')) blocks.push(<h4 className="cap" key={blocks.length}>{line.slice(3)}</h4>);
    else if (line.trim()) blocks.push(<p key={blocks.length}>{line}</p>);
  }
  flush();
  return <>{blocks}</>;
}

export function Fold({ title, meta, className = '', children }: { title: ReactNode; meta?: ReactNode; className?: string; children: ReactNode }) {
  return (
    <details className={`fold ${className}`}>
      <summary>
        <Icon name="chevron" size={12} />
        <span className="ft">{title}</span>
        {meta && <span className="fm">{meta}</span>}
      </summary>
      <div className="fc">{children}</div>
    </details>
  );
}

export function Popover({ label, icon, group, note, className = '', children }: { label: string; icon: IconName; group: string; note?: ReactNode; className?: string; children: ReactNode }) {
  const ref = useRef<HTMLDetailsElement>(null);
  const toggle = useRef<HTMLElement>(null);
  const close = () => {
    const el = ref.current;
    if (!el?.open) return;
    el.open = false;
    toggle.current?.focus();
  };
  useWindowEvent('pointerdown', (e) => {
    const el = ref.current;
    if (el?.open && e.target instanceof Node && !el.contains(e.target)) el.open = false;
  });
  useWindowEvent('keydown', (e) => { if (e.key === 'Escape') close(); });
  return (
    <details ref={ref} name={group} className={`pop ${className}`}>
      <summary ref={toggle}><Icon name={icon} size={14} /><span>{label}</span>{note}</summary>
      <div className="pp" role="group" aria-label={label}>{children}</div>
    </details>
  );
}
