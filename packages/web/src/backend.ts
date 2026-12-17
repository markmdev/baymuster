import { createClient } from '@aws-amplifygen3/backend-client-js';
import type { Client } from './calls.ts';

const url: string = import.meta.env.AMPLIFY_BACKEND_URL;
const key: string = import.meta.env.AMPLIFY_BACKEND_PUBLISHABLE_KEY;

export const backendReady = Boolean(url && key);

const clients = new Map<string, Client>();

export function persona(name: string): Client {
  let client = clients.get(name);
  if (!client) {
    // WHY: the SDK keeps one session per storage key, so a key per persona lets the dispatcher, a desk and a resident stay signed in side by side.
    client = createClient<any>(url, key, { auth: { authMode: 'token', storageKey: `baymuster.${name}` } });
    clients.set(name, client);
  }
  return client;
}
