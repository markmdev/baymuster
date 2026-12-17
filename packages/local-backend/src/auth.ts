import type http from 'node:http';
import { createHmac, randomBytes, scrypt, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';
import type pg from 'pg';

const scryptAsync = promisify(scrypt) as (password: string, salt: string, keylen: number) => Promise<Buffer>;

const SESSION_COOKIE = 'amplifygen3.session_token';
const SESSION_COOKIE_NAMES = [`__Host-${SESSION_COOKIE}`, `__Secure-${SESSION_COOKIE}`, SESSION_COOKIE];
const SESSION_SECONDS = 7 * 24 * 60 * 60;
const JWT_SECONDS = 15 * 60;
export const SESSION_HEADER = 'x-amplifygen3-session';
export const SET_SESSION_HEADER = 'X-AmplifyGen3-Set-Session';

export type AuthUser = {
  id: string; email: string; name: string; emailVerified: boolean; image: string | null; createdAt: string; updatedAt: string;
};
export type AuthReply = { status: number; body: unknown; setCookies?: string[] };
export type Claims = { sub: string; email: string; name: string; role: 'authenticated'; iat: number; exp: number };

export class AuthFailure extends Error {
  status: number;
  code: string;
  constructor(status: number, code: string, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

const b64url = (input: Buffer | string) => Buffer.from(input).toString('base64url');

function parseCookieString(value: string | undefined): Map<string, string> {
  const out = new Map<string, string>();
  for (const part of (value ?? '').split(';')) {
    const at = part.indexOf('=');
    if (at > 0) out.set(part.slice(0, at).trim(), part.slice(at + 1).trim());
  }
  return out;
}

export function createAuth(pool: pg.Pool, secret: Buffer = randomBytes(32)) {
  function sign(claims: Claims): string {
    const head = b64url(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));
    const body = b64url(JSON.stringify(claims));
    return `${head}.${body}.${b64url(createHmac('sha256', secret).update(`${head}.${body}`).digest())}`;
  }

  function verify(jwt: string): Claims | null {
    const [head, body, signature, extra] = jwt.split('.');
    if (!head || !body || !signature || extra !== undefined) return null;
    const expected = createHmac('sha256', secret).update(`${head}.${body}`).digest();
    const given = Buffer.from(signature, 'base64url');
    if (given.length !== expected.length || !timingSafeEqual(given, expected)) return null;
    const claims = JSON.parse(Buffer.from(body, 'base64url').toString('utf8')) as Claims;
    return claims.exp > Date.now() / 1000 ? claims : null;
  }

  function sessionToken(req: http.IncomingMessage): string | null {
    const header = req.headers[SESSION_HEADER];
    const jar = parseCookieString(typeof header === 'string' ? header : req.headers.cookie);
    for (const name of SESSION_COOKIE_NAMES) {
      const value = jar.get(name);
      if (value) return decodeURIComponent(value);
    }
    return null;
  }

  async function sessionUser(req: http.IncomingMessage): Promise<{ token: string; expiresAt: Date; user: AuthUser } | null> {
    const token = sessionToken(req);
    if (!token) return null;
    const { rows } = await pool.query(
      `select s.expires_at, u.id, u.email, u.name, u."emailVerified", u.image, u."createdAt", u."updatedAt"
         from local_auth.session s join auth."user" u on u.id = s.user_id
        where s.token = $1 and s.expires_at > now()`, [token]);
    if (!rows[0]) return null;
    const { expires_at: expiresAt, ...user } = rows[0];
    return { token, expiresAt, user: { ...user, createdAt: user.createdAt.toISOString(), updatedAt: user.updatedAt.toISOString() } };
  }

  async function openSession(userId: string): Promise<{ token: string; cookie: string }> {
    const token = randomBytes(32).toString('base64url');
    await pool.query(`insert into local_auth.session (token, user_id, expires_at) values ($1, $2, now() + make_interval(secs => $3))`,
      [token, userId, SESSION_SECONDS]);
    return { token, cookie: `${SESSION_COOKIE}=${token}; Max-Age=${SESSION_SECONDS}; Path=/; HttpOnly; SameSite=Lax` };
  }

  async function userByEmail(email: string): Promise<(AuthUser & { salt: string; password_hash: string }) | null> {
    const { rows } = await pool.query(
      `select u.id, u.email, u.name, u."emailVerified", u.image, u."createdAt", u."updatedAt", c.salt, c.password_hash
         from auth."user" u join local_auth.credential c on c.user_id = u.id where u.email = $1`, [email]);
    if (!rows[0]) return null;
    return { ...rows[0], createdAt: rows[0].createdAt.toISOString(), updatedAt: rows[0].updatedAt.toISOString() };
  }

  async function signUp(body: Record<string, unknown>): Promise<AuthReply> {
    const email = typeof body.email === 'string' ? body.email.trim().toLowerCase() : '';
    const password = typeof body.password === 'string' ? body.password : '';
    const name = typeof body.name === 'string' ? body.name : '';
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) throw new AuthFailure(400, 'INVALID_EMAIL', 'Invalid email');
    if (password.length < 8) throw new AuthFailure(400, 'PASSWORD_TOO_SHORT', 'Password too short');
    if (password.length > 128) throw new AuthFailure(400, 'PASSWORD_TOO_LONG', 'Password too long');
    if (await userByEmail(email)) throw new AuthFailure(422, 'USER_ALREADY_EXISTS_USE_ANOTHER_EMAIL', 'User already exists. Use another email.');
    const id = randomBytes(16).toString('base64url');
    const salt = randomBytes(16).toString('hex');
    const hash = (await scryptAsync(password, salt, 32)).toString('hex');
    const client = await pool.connect();
    try {
      await client.query('begin');
      await client.query(`insert into auth."user" (id, name, email) values ($1, $2, $3)`, [id, name, email]);
      await client.query(`insert into local_auth.credential (user_id, salt, password_hash) values ($1, $2, $3)`, [id, salt, hash]);
      await client.query('commit');
    } catch (error) {
      await client.query('rollback');
      throw error;
    } finally {
      client.release();
    }
    const session = await openSession(id);
    const user = (await userByEmail(email))!;
    const { salt: _salt, password_hash: _hash, ...publicUser } = user;
    return { status: 200, body: { token: session.token, user: publicUser }, setCookies: [session.cookie] };
  }

  async function signIn(body: Record<string, unknown>): Promise<AuthReply> {
    const email = typeof body.email === 'string' ? body.email.trim().toLowerCase() : '';
    const password = typeof body.password === 'string' ? body.password : '';
    const found = await userByEmail(email);
    const refused = new AuthFailure(401, 'INVALID_EMAIL_OR_PASSWORD', 'Invalid email or password');
    if (!found) throw refused;
    const given = await scryptAsync(password, found.salt, 32);
    if (!timingSafeEqual(given, Buffer.from(found.password_hash, 'hex'))) throw refused;
    const session = await openSession(found.id);
    const { salt: _salt, password_hash: _hash, ...publicUser } = found;
    return { status: 200, body: { redirect: false, token: session.token, user: publicUser }, setCookies: [session.cookie] };
  }

  async function handle(req: http.IncomingMessage, path: string, body: unknown): Promise<AuthReply> {
    const input = (body ?? {}) as Record<string, unknown>;
    if (path === '/auth/sign-up/email' && req.method === 'POST') return signUp(input);
    if (path === '/auth/sign-in/email' && req.method === 'POST') return signIn(input);
    if (path === '/auth/get-session' && req.method === 'GET') {
      const current = await sessionUser(req);
      if (!current) return { status: 200, body: null };
      return { status: 200, body: {
        session: { id: current.token.slice(0, 12), token: current.token, userId: current.user.id, expiresAt: current.expiresAt.toISOString(),
          createdAt: current.user.createdAt, updatedAt: current.user.updatedAt },
        user: current.user } };
    }
    if (path === '/auth/token' && req.method === 'GET') {
      const current = await sessionUser(req);
      if (!current) throw new AuthFailure(401, 'UNAUTHORIZED', 'No session');
      const now = Math.floor(Date.now() / 1000);
      return { status: 200, body: { token: sign({ sub: current.user.id, email: current.user.email, name: current.user.name,
        role: 'authenticated', iat: now, exp: now + JWT_SECONDS }) } };
    }
    if (path === '/auth/sign-out' && req.method === 'POST') {
      const token = sessionToken(req);
      if (token) await pool.query('delete from local_auth.session where token = $1', [token]);
      return { status: 200, body: { success: true }, setCookies: [`${SESSION_COOKIE}=; Max-Age=0; Path=/; HttpOnly; SameSite=Lax`] };
    }
    throw new AuthFailure(404, 'NOT_FOUND', 'Unknown auth route');
  }

  return { handle, verify };
}
