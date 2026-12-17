import { createClient } from '@aws-amplifygen3/backend-client-js';

const url: string = import.meta.env.AMPLIFY_BACKEND_URL;
const key: string = import.meta.env.AMPLIFY_BACKEND_PUBLISHABLE_KEY;

export const backendReady = Boolean(url && key);

type Client = ReturnType<typeof createClient<any>>;
const clients = new Map<string, Client>();

export class BackendError extends Error {
  code: string;
  status: number;
  constructor(code: string, status: number, message: string) {
    super(message);
    this.code = code;
    this.status = status;
  }
}

export function persona(name: string): Client {
  let client = clients.get(name);
  if (!client) {
    // WHY: the SDK keeps one session per storage key, so a key per persona lets the dispatcher, a desk and a resident stay signed in side by side.
    client = createClient<any>(url, key, { auth: { authMode: 'token', storageKey: `baymuster.${name}` } });
    clients.set(name, client);
  }
  return client;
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
