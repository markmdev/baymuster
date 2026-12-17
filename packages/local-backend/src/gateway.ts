import http from 'node:http';
import pg from 'pg';
import { AuthFailure, SET_SESSION_HEADER, createAuth, type AuthReply } from './auth.ts';

type Role = 'anon' | 'authenticated';
type Caller = { role: Role; userId: string | null; claims: Record<string, unknown> };
type FunctionShape = { args: { name: string; type: string }[]; returnsSet: boolean };
type Reply = { status: number; body: unknown; headers?: Record<string, string> };

export type GatewayOptions = {
  databaseUrl: string;
  publishableKey: string;
  trustedOrigins: string[];
  poolSize?: number;
};

const TIMEOUT_MS: Record<Role, number> = { anon: 3000, authenticated: 8000 };
const MAX_ROWS = 1000;
const IDENT = /^[a-z_][a-z0-9_]{0,62}$/i;
const ALLOW_HEADERS = 'authorization, x-client-info, apikey, content-type, x-retry-count, x-amplifygen3-session, x-amplifygen3-locale, prefer, accept-profile, content-profile, range';
const COMPARE: Record<string, string> = { eq: '=', neq: '<>', gt: '>', gte: '>=', lt: '<', lte: '<=' };

class ApiError extends Error {
  status: number;
  code: string;
  constructor(status: number, code: string, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

const quote = (name: string) => `"${name}"`;
const errorBody = (code: string, message: string, details: string | null = null, hint: string | null = null) => ({ code, details, hint, message });

export function createGateway(options: GatewayOptions) {
  const pool = new pg.Pool({ connectionString: options.databaseUrl, max: options.poolSize ?? 40 });
  const auth = createAuth(pool);
  const trusted = new Set(options.trustedOrigins);
  const functionCache = new Map<string, FunctionShape | null>();
  const columnCache = new Map<string, Set<string> | null>();

  function caller(req: http.IncomingMessage): Caller {
    const header = req.headers.authorization;
    if (!header) return { role: 'anon', userId: null, claims: { role: 'anon' } };
    const claims = auth.verify(header.replace(/^Bearer\s+/i, ''));
    if (!claims) throw new ApiError(401, 'PGRST301', 'JWT expired or invalid');
    return { role: 'authenticated', userId: claims.sub, claims };
  }

  async function asCaller<T>(who: Caller, work: (client: pg.PoolClient) => Promise<T>): Promise<T> {
    const client = await pool.connect();
    let broken: Error | undefined;
    try {
      await client.query('begin');
      await client.query(`set local role ${who.role}`);
      await client.query(
        `select set_config('request.jwt.claim.sub', $1, true), set_config('request.jwt.claim.role', $2, true),
                set_config('request.jwt.claims', $3, true), set_config('statement_timeout', $4, true)`,
        [who.userId ?? '', who.role, JSON.stringify(who.claims), String(TIMEOUT_MS[who.role])],
      );
      const result = await work(client);
      await client.query('commit');
      return result;
    } catch (error) {
      try {
        await client.query('rollback');
      } catch (rollbackError) {
        broken = rollbackError as Error;
      }
      throw error;
    } finally {
      client.release(broken);
    }
  }

  async function functionShape(name: string): Promise<FunctionShape | null> {
    if (functionCache.has(name)) return functionCache.get(name)!;
    const { rows } = await pool.query(
      `select p.proretset, coalesce(p.proargnames, '{}') as names,
              array(select format_type(t, null) from unnest(p.proargtypes) t) as types
         from pg_proc p where p.pronamespace = 'public'::regnamespace and p.proname = $1`,
      [name],
    );
    const shape = rows[0]
      ? { returnsSet: rows[0].proretset, args: (rows[0].types as string[]).map((type, i) => ({ name: rows[0].names[i], type })) }
      : null;
    functionCache.set(name, shape);
    return shape;
  }

  async function columnsOf(table: string): Promise<Set<string> | null> {
    if (columnCache.has(table)) return columnCache.get(table)!;
    const { rows } = await pool.query(
      `select a.attname from pg_attribute a join pg_class c on c.oid = a.attrelid
        where c.relnamespace = 'public'::regnamespace and c.relkind in ('r', 'v') and c.relname = $1 and a.attnum > 0 and not a.attisdropped`,
      [table],
    );
    const columns = rows.length ? new Set<string>(rows.map((r) => r.attname)) : null;
    columnCache.set(table, columns);
    return columns;
  }

  function known(columns: Set<string>, name: string): string {
    if (!IDENT.test(name) || !columns.has(name)) throw new ApiError(400, '42703', `column ${name} does not exist`);
    return quote(name);
  }

  function filters(url: URL, columns: Set<string>, startAt: number): { where: string; values: unknown[] } {
    const clauses: string[] = [];
    const values: unknown[] = [];
    for (const [column, raw] of url.searchParams) {
      if (['select', 'order', 'limit', 'offset'].includes(column)) continue;
      const name = known(columns, column);
      const dot = raw.indexOf('.');
      const op = raw.slice(0, dot);
      const operand = raw.slice(dot + 1);
      if (op in COMPARE) {
        values.push(operand);
        clauses.push(`${name}::text ${COMPARE[op]} $${startAt + values.length}`);
      } else if (op === 'is' && ['null', 'true', 'false'].includes(operand)) {
        clauses.push(`${name} is ${operand}`);
      } else if (op === 'in' && /^\(.*\)$/.test(operand)) {
        values.push(operand.slice(1, -1).split(',').map((v) => v.replace(/^"|"$/g, '')));
        clauses.push(`${name}::text = any($${startAt + values.length}::text[])`);
      } else {
        throw new ApiError(400, 'PGRST100', `Unsupported filter ${column}=${raw}`);
      }
    }
    return { where: clauses.length ? ` where ${clauses.join(' and ')}` : '', values };
  }

  function projection(url: URL, columns: Set<string>): string {
    const select = url.searchParams.get('select');
    if (!select || select === '*') return '*';
    return select.split(',').map((c) => known(columns, c.trim())).join(', ');
  }

  function ordering(url: URL, columns: Set<string>): string {
    const order = url.searchParams.get('order');
    if (!order) return '';
    const terms = order.split(',').map((term) => {
      const [name, direction = 'asc'] = term.split('.');
      if (!['asc', 'desc'].includes(direction)) throw new ApiError(400, 'PGRST100', `Unsupported order ${term}`);
      return `${known(columns, name)} ${direction}`;
    });
    return ` order by ${terms.join(', ')}`;
  }

  function shaped(req: http.IncomingMessage, rows: unknown[]): Reply {
    if (!String(req.headers.accept ?? '').includes('application/vnd.pgrst.object+json')) return { status: 200, body: rows };
    if (rows.length !== 1) {
      return { status: 406, body: errorBody('PGRST116', 'Cannot coerce the result to a single JSON object', `The result contains ${rows.length} rows`) };
    }
    return { status: 200, body: rows[0] };
  }

  async function handleRpc(req: http.IncomingMessage, who: Caller, name: string, body: unknown): Promise<Reply> {
    const missing = new ApiError(404, 'PGRST202', `Could not find the function public.${name} in the schema cache`);
    if (!IDENT.test(name) || req.method !== 'POST') throw missing;
    const shape = await functionShape(name);
    if (!shape) throw missing;
    const input = (body ?? {}) as Record<string, unknown>;
    const names = new Set(shape.args.map((a) => a.name));
    for (const key of Object.keys(input)) {
      if (!names.has(key)) throw missing;
    }
    const passed = shape.args.filter((a) => a.name in input);
    const call = `public.${quote(name)}(${passed.map((a, i) => `${quote(a.name)} => $${i + 1}::${a.type}`).join(', ')})`;
    const values = passed.map((a) => {
      const v = input[a.name];
      if (v === null || v === undefined) return null;
      return a.type === 'jsonb' || a.type === 'json' ? JSON.stringify(v) : v;
    });
    const sql = shape.returnsSet
      ? `select coalesce(jsonb_agg(to_jsonb(t)), '[]'::jsonb) as r from ${call} t`
      : `select to_jsonb(${call}) as r`;
    const result = await asCaller(who, async (c) => (await c.query(sql, values)).rows[0].r);
    return shape.returnsSet ? shaped(req, result) : { status: 200, body: result };
  }

  async function handleTable(req: http.IncomingMessage, who: Caller, table: string, url: URL, body: unknown): Promise<Reply> {
    const columns = IDENT.test(table) ? await columnsOf(table) : null;
    if (!columns) throw new ApiError(404, 'PGRST205', `Could not find the table 'public.${table}' in the schema cache`);
    const target = `public.${quote(table)}`;
    if (req.method === 'GET') {
      const { where, values } = filters(url, columns, 0);
      const limit = Math.min(Number(url.searchParams.get('limit') ?? MAX_ROWS) || 0, MAX_ROWS);
      const offset = Math.max(Number(url.searchParams.get('offset') ?? 0) || 0, 0);
      const inner = `select ${projection(url, columns)} from ${target}${where}${ordering(url, columns)} limit ${limit} offset ${offset}`;
      const rows = await asCaller(who, async (c) =>
        (await c.query(`select coalesce(jsonb_agg(to_jsonb(t)), '[]'::jsonb) as r from (${inner}) t`, values)).rows[0].r);
      return shaped(req, rows);
    }
    if (req.method === 'POST') {
      const row = (body ?? {}) as Record<string, unknown>;
      const names = Object.keys(row).map((c) => known(columns, c));
      if (!names.length) throw new ApiError(400, 'PGRST100', 'Empty insert body');
      const rows = await asCaller(who, async (c) =>
        (await c.query(
          `with ins as (insert into ${target} (${names.join(', ')})
             select ${names.map((n) => `r.${n}`).join(', ')} from jsonb_populate_record(null::${target}, $1::jsonb) r returning *)
           select coalesce(jsonb_agg(to_jsonb(ins)), '[]'::jsonb) as r from ins`,
          [JSON.stringify(row)],
        )).rows[0].r);
      return { status: 201, body: rows };
    }
    if (req.method === 'PATCH') {
      const patch = (body ?? {}) as Record<string, unknown>;
      const names = Object.keys(patch).map((c) => known(columns, c));
      if (!names.length) throw new ApiError(400, 'PGRST100', 'Empty patch body');
      const { where, values } = filters(url, columns, 1);
      if (!where) throw new ApiError(400, 'PGRST100', 'Refusing an unfiltered write');
      const set = names.map((n) => `${n} = (jsonb_populate_record(null::${target}, $1::jsonb)).${n}`).join(', ');
      const rows = await asCaller(who, async (c) =>
        (await c.query(`with upd as (update ${target} set ${set}${where} returning *)
          select coalesce(jsonb_agg(to_jsonb(upd)), '[]'::jsonb) as r from upd`, [JSON.stringify(patch), ...values])).rows[0].r);
      return { status: 200, body: rows };
    }
    if (req.method === 'DELETE') {
      const { where, values } = filters(url, columns, 0);
      if (!where) throw new ApiError(400, 'PGRST100', 'Refusing an unfiltered write');
      const rows = await asCaller(who, async (c) =>
        (await c.query(`with del as (delete from ${target}${where} returning *)
          select coalesce(jsonb_agg(to_jsonb(del)), '[]'::jsonb) as r from del`, values)).rows[0].r);
      return { status: 200, body: rows };
    }
    throw new ApiError(405, 'PGRST117', 'Unsupported HTTP method');
  }

  function failure(error: unknown, role: Role | null): Reply {
    if (error instanceof AuthFailure) return { status: error.status, body: { code: error.code, message: error.message } };
    if (error instanceof ApiError) return { status: error.status, body: errorBody(error.code, error.message) };
    if (error instanceof SyntaxError) return { status: 400, body: errorBody('PGRST102', 'Empty or invalid json') };
    const e = error as { code?: string; message?: string; detail?: string; hint?: string };
    const code = e.code ?? '';
    const conflict = { status: 409, body: errorBody('WRITE_CONFLICT', 'The write was refused') };
    if (code === '42501' && /row-level security/.test(e.message ?? '')) return conflict;
    if (code === '42501') return { status: role === 'authenticated' ? 403 : 401, body: errorBody(code, e.message ?? '', e.detail ?? null, e.hint ?? null) };
    if (code.startsWith('23')) return conflict;
    if (code === '57014') return { status: 504, body: errorBody(code, 'canceling statement due to statement timeout') };
    if (code.startsWith('22') || code === 'P0001' || code === '42883' || code === '42703') {
      return { status: 400, body: errorBody(code, e.message ?? '', e.detail ?? null, e.hint ?? null) };
    }
    console.error('gateway: unexpected failure', error);
    return { status: 500, body: errorBody(code || 'XX000', 'Internal error') };
  }

  function corsHeaders(req: http.IncomingMessage): Record<string, string> | null {
    const origin = req.headers.origin;
    if (!origin) return {};
    if (!trusted.has(origin) && origin !== `http://${req.headers.host}`) return null;
    return {
      'access-control-allow-origin': origin,
      'access-control-allow-credentials': 'true',
      'access-control-expose-headers': `${SET_SESSION_HEADER}, content-range`,
      vary: 'Origin',
    };
  }

  function send(res: http.ServerResponse, reply: Reply, cors: Record<string, string>) {
    res.writeHead(reply.status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'private, no-store', ...cors, ...reply.headers });
    res.end(JSON.stringify(reply.body));
  }

  async function readBody(req: http.IncomingMessage): Promise<unknown> {
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of req) {
      size += (chunk as Buffer).length;
      if (size > 1_048_576) throw new ApiError(413, 'PGRST102', 'Payload over 1 MiB');
      chunks.push(chunk as Buffer);
    }
    const raw = Buffer.concat(chunks).toString('utf8');
    return raw ? JSON.parse(raw) : undefined;
  }

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://local');
    const cors = corsHeaders(req);
    if (url.pathname === '/health') return send(res, { status: 200, body: { status: 'ok' } }, cors ?? {});
    const isAuth = url.pathname.startsWith('/auth/');
    if (!isAuth && !url.pathname.startsWith('/rest/')) return send(res, { status: 404, body: { code: 'NOT_FOUND', message: 'Not found' } }, cors ?? {});
    if (req.method === 'OPTIONS') {
      res.writeHead(204, { ...(cors ?? {}), 'access-control-allow-headers': ALLOW_HEADERS, 'access-control-allow-methods': 'GET, POST, PUT, PATCH, DELETE, OPTIONS', 'access-control-max-age': '600' });
      return res.end();
    }
    if (cors === null) return send(res, { status: 403, body: { code: 'INVALID_ORIGIN', message: 'Invalid origin' } }, {});
    let role: Role | null = null;
    try {
      if (req.headers.apikey !== options.publishableKey) throw new ApiError(401, 'invalid_credential', 'Missing or unknown publishable key');
      const body = await readBody(req);
      if (isAuth) {
        const reply: AuthReply = await auth.handle(req, url.pathname, body);
        const headers: Record<string, string> = {};
        if (reply.setCookies) headers[SET_SESSION_HEADER] = JSON.stringify(reply.setCookies);
        res.writeHead(reply.status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'private, no-store', ...cors, ...headers,
          ...(reply.setCookies ? { 'set-cookie': reply.setCookies } : {}) });
        return res.end(JSON.stringify(reply.body));
      }
      role = req.headers.authorization ? 'authenticated' : 'anon';
      const who = caller(req);
      const path = url.pathname.slice('/rest/'.length);
      const reply = path.startsWith('rpc/') ? await handleRpc(req, who, path.slice(4), body) : await handleTable(req, who, path, url, body);
      send(res, reply, cors);
    } catch (error) {
      send(res, failure(error, role), cors);
    }
  });

  return {
    pool,
    listen(port: number): Promise<number> {
      return new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(port, '127.0.0.1', () => resolve((server.address() as { port: number }).port));
      });
    },
    async close(): Promise<void> {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await pool.end();
    },
  };
}
