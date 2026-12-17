import { renderToStaticMarkup } from 'react-dom/server';
import { Dispatch } from './pages/Dispatch.tsx';
import { Results } from './pages/Results.tsx';

const NO_SCRIPT = 'JavaScript is off, so this is the published drill replay: the plan, the reasons and the map are all on this page. Starting your own live drill needs JavaScript.';

export const pages: Record<string, () => string> = {
  'index.html': () => renderToStaticMarkup(<><noscript><p className="alert" style={{ borderRadius: 0 }}>{NO_SCRIPT}</p></noscript><Dispatch staticSize={{ width: 732, height: 844 }} /></>),
  'results/index.html': () => renderToStaticMarkup(<Results />),
};
