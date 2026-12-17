import { createRoot } from 'react-dom/client';
import './styles.css';
import { Dispatch } from './pages/Dispatch.tsx';
import { Intake } from './pages/Intake.tsx';
import { Pass } from './pages/Pass.tsx';
import { Results } from './pages/Results.tsx';
import { Band, Icon, showTheme, storedTheme } from './ui.tsx';

function NotFound() {
  return (
    <div className="app">
      <Band mode="Not found" />
      <div className="gate">
        <h1>There is no page here</h1>
        <p>BayMuster has a drill map, a shelter intake desk, a boarding pass and a proof page.</p>
        <a className="btn pri" href="/">Go to the drill <Icon name="arrow" size={16} /></a>
      </div>
    </div>
  );
}

const pages: Record<string, () => JSX.Element> = { '/': () => <Dispatch />, '/intake': () => <Intake />, '/pass': () => <Pass />, '/results': () => <Results /> };
const path = location.pathname.replace(/\/index\.html$/, '').replace(/\/$/, '') || '/';
const Page = pages[path] ?? NotFound;
const root = document.body.firstElementChild;
if (!(root instanceof HTMLDivElement)) throw new Error('The page has no root element to draw into.');
showTheme(path === '/pass' ? 'paper' : storedTheme());
createRoot(root).render(<Page />);
