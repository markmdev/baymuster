import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const source = fileURLToPath(new URL('../proof/results.json', import.meta.url));
const target = fileURLToPath(new URL('../../web/src/data/proof.json', import.meta.url));
const proof = JSON.parse(readFileSync(source, 'utf8'));
const full: string = proof.platform.postgis_full;
const pick = (key: string) => (new RegExp(`${key}="([^" ]+)`).exec(full) ?? [])[1];
proof.platform.postgis_full = `PostGIS ${pick('POSTGIS')} · GEOS ${pick('GEOS')} · PROJ ${pick('PROJ')}`;
proof.platform.postgres = String(proof.platform.postgres).split(' on ')[0];
proof.source_commit = execFileSync('git', ['rev-parse', '--short', 'HEAD'], { encoding: 'utf8' }).trim();
writeFileSync(target, JSON.stringify(proof, null, 1) + '\n');
console.log(`Exported measured proof from ${proof.source_commit}`);
