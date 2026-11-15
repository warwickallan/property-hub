// Writes release.json for a portable bundle. Run from the repo root with:
//   node --import tsx portable/write-release-json.mjs <output file>
import fs from 'node:fs';
import { execFileSync } from 'node:child_process';
import { MIGRATIONS } from '../server/migrations.ts';

const out = process.argv[2];
if (!out) throw new Error('Usage: write-release-json.mjs <output file>');
const git = (...a) => { try { return execFileSync('git', a, { encoding: 'utf8' }).trim(); } catch { return null; } };
const pkg = JSON.parse(fs.readFileSync('package.json', 'utf8'));
const release = {
  version: pkg.version,
  commit: git('rev-parse', 'HEAD'),
  dirty: Boolean(git('status', '--porcelain')),
  schema_version: Math.max(...MIGRATIONS.map((m) => m.version)),
  migrations: MIGRATIONS.map((m) => ({ version: m.version, name: m.name })),
  node: process.version,
  built_at: new Date().toISOString(),
};
fs.writeFileSync(out, JSON.stringify(release, null, 2) + '\n');
console.log('release.json: ' + release.version + ' schema ' + release.schema_version + ' commit ' + release.commit + (release.dirty ? ' (dirty)' : ''));
