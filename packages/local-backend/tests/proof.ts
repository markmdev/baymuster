import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const dir = fileURLToPath(new URL('../proof/', import.meta.url));
export const proofFile = `${dir}results.json`;

export function recordProof(key: string, value: unknown): void {
  mkdirSync(dir, { recursive: true });
  let current: Record<string, unknown> = {};
  try {
    current = JSON.parse(readFileSync(proofFile, 'utf8'));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  current[key] = value;
  current.recorded_at = new Date().toISOString();
  writeFileSync(proofFile, JSON.stringify(current, null, 2) + '\n');
}
