import type { createClient } from '@aws-amplifygen3/backend-client-js';

export type Client = ReturnType<typeof createClient<any>>;

export class BackendError extends Error {
  code: string;
  status: number;
  constructor(code: string, status: number, message: string) {
    super(message);
    this.code = code;
    this.status = status;
  }
}

const randomText = (bytes: number) => Array.from(crypto.getRandomValues(new Uint8Array(bytes)), (b) => b.toString(16).padStart(2, '0')).join('');

export async function ensureVisitor(client: Client): Promise<void> {
  const current = await client.auth.getSession();
  if (current.data.session) return;
  const { error } = await client.auth.signUp.email({ email: `drill-${randomText(9)}@baymuster.invalid`, password: randomText(18), name: 'Drill visitor' });
  if (error) throw new BackendError(error.code ?? 'SIGN_UP_FAILED', error.status ?? 0, error.message);
}

export async function isSignedIn(client: Client): Promise<boolean> {
  return Boolean((await client.auth.getSession()).data.session);
}

export async function rpc<T = any>(client: Client, name: string, args: Record<string, unknown> = {}): Promise<T> {
  const { data, error, status } = await client.rpc(name, args);
  if (error) throw new BackendError(error.code ?? 'REQUEST_FAILED', status, error.message);
  return data as T;
}

export async function rows<T = any>(client: Client, table: string, columns: string, match: Record<string, string>): Promise<T[]> {
  let query = client.from(table).select(columns);
  for (const [column, value] of Object.entries(match)) query = query.eq(column, value);
  const { data, error, status } = await query;
  if (error) throw new BackendError(error.code ?? 'REQUEST_FAILED', status, error.message);
  return data as T[];
}

export async function acceptHandoff(client: Client, params: URLSearchParams, target: 'shelter' | 'household'): Promise<void> {
  const invite = params.get('invite');
  if (invite === null) return;
  await ensureVisitor(client);
  const accepted = await rpc(client, 'accept_drill_invite', {
    p_token: invite, p_drill_id: params.get('drill'), [`p_${target}_id`]: params.get(target),
  });
  if (!accepted.ok) {
    const reasons: Record<string, string> = {
      ROLE_ALREADY_ASSIGNED: 'This sign-in already has a different role in the drill.',
      INVITE_MISMATCH: 'This link belongs to a different handoff.',
      INVITE_INVALID_OR_USED: 'This link has already been used or has expired. Ask the dispatcher for a new one.',
    };
    throw new BackendError(accepted.code, 200, reasons[accepted.code] ?? 'The handoff could not be opened.');
  }
  history.replaceState(null, '', `#drill=${accepted.drill_id}&${target}=${accepted[`${target}_id`]}`);
}

export type LiveDrill = { drill_id: string; hazard_id: string };

export async function startLiveDrill(client: Client): Promise<LiveDrill> {
  await ensureVisitor(client);
  let started = await rpc(client, 'start_live_drill');
  if (started.code === 'DRILL_LIMIT') {
    // WHY: the cap is five live drills per throwaway visitor, so a sixth start becomes a new visitor instead of a browser stuck for a day.
    await client.auth.signOut();
    await ensureVisitor(client);
    started = await rpc(client, 'start_live_drill');
  }
  if (!started.ok) throw new BackendError(started.code, 200, started.detail ?? 'The drill could not start.');
  return started;
}

export const newKey = () => `wave-${randomText(12)}`;

export function failureText(error: unknown): string {
  if (error instanceof BackendError) {
    if (error.status === 0 || error.code === 'REQUEST_FAILED') return 'The backend did not answer. Check your connection and try again.';
    if (error.code === '42501') return 'This sign-in is not allowed to do that.';
    if (error.status === 429) return 'Too many requests right now. Wait a moment and try again.';
    return `${error.message} (${error.code})`;
  }
  return error instanceof Error ? error.message : 'Something went wrong.';
}
