import http from 'node:http';
import { readFile, stat } from 'node:fs/promises';
import { extname, join, normalize, sep } from 'node:path';

export type SiteConfig = {
  routes?: Record<string, { to: string; status?: number }>;
  spa_fallback?: string;
};

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.json': 'application/json', '.svg': 'image/svg+xml', '.png': 'image/png', '.geojson': 'application/geo+json',
  '.woff2': 'font/woff2', '.ico': 'image/x-icon', '.txt': 'text/plain; charset=utf-8', '.webmanifest': 'application/manifest+json',
};

export function parseJsonc(text: string): unknown {
  return JSON.parse(text.replace(/("(?:\\.|[^"\\])*")|\/\/[^\n]*|\/\*[\s\S]*?\*\//g, (_, quoted) => quoted ?? ''));
}

function routePattern(pattern: string): RegExp {
  const body = pattern.split(/(\*|:[A-Za-z_]+)/).map((part) => {
    if (part === '*') return '.*';
    if (part.startsWith(':')) return '[^/]+';
    return part.replace(/[.+?^${}()|[\]\\]/g, '\\$&');
  }).join('');
  return new RegExp(`^${body}$`);
}

async function isFile(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isFile();
  } catch (error) {
    if (['ENOENT', 'ENOTDIR'].includes((error as NodeJS.ErrnoException).code ?? '')) return false;
    throw error;
  }
}

export function createSite(options: { directory: string; config: SiteConfig }) {
  const routes = Object.entries(options.config.routes ?? {}).map(([pattern, rule]) => ({ match: routePattern(pattern), rule }));

  async function resolve(pathname: string): Promise<{ file: string } | { redirect: string; status: number } | null> {
    const route = routes.find((r) => r.match.test(pathname));
    if (route && route.rule.status && route.rule.status !== 200) return { redirect: route.rule.to, status: route.rule.status };
    const wanted = normalize(decodeURIComponent(route ? route.rule.to : pathname));
    const direct = join(options.directory, wanted);
    if (!direct.startsWith(options.directory + sep) && direct !== options.directory) return null;
    if (await isFile(direct)) return { file: direct };
    const index = join(direct, 'index.html');
    if (await isFile(index)) return { file: index };
    const lastSegment = pathname.split('/').pop() ?? '';
    if (options.config.spa_fallback && !lastSegment.includes('.')) return { file: join(options.directory, options.config.spa_fallback) };
    return null;
  }

  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? '/', 'http://local');
      const found = await resolve(url.pathname);
      if (!found) {
        res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
        return res.end('Not Found');
      }
      if ('redirect' in found) {
        res.writeHead(found.status, { location: found.redirect });
        return res.end();
      }
      const type = MIME[extname(found.file)] ?? 'application/octet-stream';
      const hashed = /\/assets\//.test(found.file);
      res.writeHead(200, { 'content-type': type, 'cache-control': hashed ? 'public, max-age=31536000, immutable' : 'no-cache', 'x-content-type-options': 'nosniff' });
      res.end(await readFile(found.file));
    } catch (error) {
      console.error('site: failed to serve', req.url, error);
      res.writeHead(500).end();
    }
  });

  return {
    listen(port: number): Promise<number> {
      return new Promise((resolvePort, reject) => {
        server.once('error', reject);
        server.listen(port, '127.0.0.1', () => resolvePort((server.address() as { port: number }).port));
      });
    },
    async close(): Promise<void> {
      server.closeAllConnections();
      await new Promise<void>((done) => server.close(() => done()));
    },
  };
}
