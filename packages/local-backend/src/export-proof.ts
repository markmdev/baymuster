import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const source = fileURLToPath(new URL('../proof/results.json', import.meta.url));
const target = fileURLToPath(new URL('../../web/src/data/proof.json', import.meta.url));
const proof = JSON.parse(readFileSync(source, 'utf8'));
proof.source_commit = execFileSync('git', ['rev-parse', '--short', 'HEAD'], { encoding: 'utf8' }).trim();
writeFileSync(target, JSON.stringify(proof, null, 1) + '\n');
console.log(`Exported measured proof from ${proof.source_commit}`);
