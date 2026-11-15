// End-to-end test of the portable installer / updater / rollback against a built bundle.
//   <bundle>\runtime\node.exe portable\updater-smoke.mjs <bundle>
// Uses temporary folders and a local mock of the GitHub releases API: no network, no real data.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import crypto from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';

const bundle = path.resolve(process.argv[2] || '.');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ph-updater-smoke-'));
const root = path.join(tmp, 'PropertyHub');
const port = 34128, apiPort = 34129;
const base = 'http://127.0.0.1:' + port;
const env = { ...process.env, PH_PORTABLE_DATA_ROOT: root, PH_PORTABLE_BACKUP_ROOT: path.join(tmp, 'backups'),
  PH_PORTABLE_PORT: String(port), PORT: String(port), NODE_ENV: 'production',
  PH_UPDATE_API: 'http://127.0.0.1:' + apiPort, PH_UPDATE_REPO: 'test/good' };
let passed = 0;
const ok = (v, d) => { if (!v) throw new Error('FAIL: ' + d); passed++; console.log('PASS ' + d); };
const current = () => fs.readFileSync(path.join(root, 'current.txt'), 'utf8').trim();
const state = () => JSON.parse(fs.readFileSync(path.join(root, 'install-state.json'), 'utf8'));
const sha = (f) => crypto.createHash('sha256').update(fs.readFileSync(f)).digest('hex');
const tar = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe');

function updater(fromVersionDir, args) {
  return new Promise((resolve) => {
    const out = [];
    const c = spawn(path.join(fromVersionDir, 'runtime', 'node.exe'), [path.join(fromVersionDir, 'portable', 'updater.mjs'), ...args, '--yes'], { env });
    c.stdout.on('data', (d) => out.push(String(d)));
    c.stderr.on('data', (d) => out.push(String(d)));
    c.on('exit', (code) => resolve({ code, out: out.join('') }));
  });
}
const installed = (v) => path.join(root, 'versions', v);
async function startServer(v) {
  const log = [];
  const c = spawn(path.join(installed(v), 'runtime', 'node.exe'), ['--import', 'tsx', './server/index.ts'],
    { cwd: path.join(installed(v), 'app'), env: { ...env, PH_DATA_DIR: path.join(root, 'data'), PH_DEMO_DATA: '0' } });
  c.stdout.on('data', (d) => log.push(String(d)));
  c.stderr.on('data', (d) => log.push(String(d)));
  const exited = new Promise((r) => c.once('exit', r));
  for (let i = 0; i < 120; i++) {
    try { if ((await fetch(base + '/api/status')).ok) return { c, exited }; } catch {}
    if (c.exitCode !== null) return { c, exited, failed: log.join('') };
    await new Promise((r) => setTimeout(r, 250));
  }
  c.kill();
  throw new Error('server not ready: ' + log.join(''));
}
async function stopServer(s) { s.c.kill(); await s.exited; }
async function areas() { return (await (await fetch(base + '/api/core')).json()).areas.map((a) => a.name); }
async function addArea(name) {
  const r = await fetch(base + '/api/areas', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name }) });
  if (!r.ok) throw new Error('add area failed');
}

let server;
try {
  const rel = JSON.parse(fs.readFileSync(path.join(bundle, 'release.json'), 'utf8'));
  const v1 = rel.version;
  const [a, b, c] = v1.split('.').map(Number);
  const v2 = `${a}.${b}.${c + 1}`;

  // 1. Fresh install from the extracted bundle.
  let r = await updater(bundle, ['install', bundle]);
  ok(r.code === 0 && current() === v1, 'Fresh install of ' + v1 + ' (' + r.out.trim().split('\n').pop() + ')');
  for (const f of ['START Property Hub.cmd', 'UPDATE Property Hub.cmd', 'ROLLBACK Property Hub.cmd', 'BACKUP Property Hub.cmd', 'RESTORE Property Hub.cmd'])
    ok(fs.existsSync(path.join(root, f)), 'Shortcut created: ' + f);
  ok(/set \/p PH_VERSION=<"%~dp0current.txt"/.test(fs.readFileSync(path.join(root, 'START Property Hub.cmd'), 'utf8')), 'START shortcut follows current.txt');

  // 2. Some operational records (fictional).
  let s = await startServer(v1);
  await addArea('Updater Smoke Area (fictional)');
  await stopServer(s);

  // 3. A fake next release (front-end only: same schema) served by a mock GitHub API.
  const nextDir = path.join(tmp, 'next', 'Property-Hub-Portable-Windows-x64');
  fs.cpSync(bundle, nextDir, { recursive: true });
  fs.writeFileSync(path.join(nextDir, 'release.json'), JSON.stringify({ ...rel, version: v2 }, null, 2));
  const pkgFile = path.join(nextDir, 'app', 'package.json');
  fs.writeFileSync(pkgFile, JSON.stringify({ ...JSON.parse(fs.readFileSync(pkgFile, 'utf8')), version: v2 }, null, 2));
  const zipName = `Property-Hub-Portable-Windows-x64-${v2}.zip`;
  const zip = path.join(tmp, zipName);
  const z = spawnSync(tar, ['-a', '-c', '-f', zip, '-C', path.join(tmp, 'next'), 'Property-Hub-Portable-Windows-x64']);
  ok(z.status === 0, 'Built a test release ZIP with Windows tar');
  const sums = `${sha(zip)}  ${zipName}\n`;
  const badSums = `${'0'.repeat(64)}  ${zipName}\n`;
  const api = http.createServer((req, res) => {
    const u = 'http://127.0.0.1:' + apiPort;
    const release = (repo) => ({ tag_name: 'v' + v2, name: 'Property Hub ' + v2, published_at: new Date().toISOString(), body: 'Test release notes',
      draft: false, prerelease: false, assets: [
        { name: zipName, size: fs.statSync(zip).size, browser_download_url: u + '/dl/' + repo + '/zip' },
        { name: 'SHA256SUMS.txt', size: 100, browser_download_url: u + '/dl/' + repo + '/sums' }] });
    const m = /^\/repos\/test\/(good|bad)\/releases\/latest$/.exec(req.url);
    if (m) { res.setHeader('content-type', 'application/json'); return res.end(JSON.stringify(release(m[1]))); }
    if (req.url.endsWith('/zip')) return fs.createReadStream(zip).pipe(res);
    if (req.url === '/dl/good/sums') return res.end(sums);
    if (req.url === '/dl/bad/sums') return res.end(badSums);
    res.statusCode = 404; res.end('{}');
  });
  await new Promise((done) => api.listen(apiPort, '127.0.0.1', done));
  server = api;

  // 4. UPDATE from the installed version via the (mock) releases API.
  r = await updater(installed(v1), ['update']);
  ok(r.code === 0 && current() === v2, 'UPDATE downloads, verifies and switches to ' + v2);
  ok(/no change \(front-end/.test(r.out), 'UPDATE reports a front-end-only update (no database change)');
  const h = state().history.at(-1);
  ok(h.from === v1 && h.to === v2 && h.backup && fs.existsSync(path.join(h.backup, 'manifest.json')), 'Verified data backup taken before switching');
  s = await startServer(v2);
  ok((await areas()).includes('Updater Smoke Area (fictional)'), 'Records survive the update');
  ok((await (await fetch(base + '/api/status')).json()).version === v2, 'New version is running');
  await stopServer(s);
  r = await updater(installed(v2), ['update']);
  ok(r.code === 0 && /up to date/.test(r.out), 'Second UPDATE reports up to date');

  // 5. Front-end rollback: no restore needed, records kept.
  r = await updater(installed(v2), ['rollback']);
  ok(r.code === 0 && current() === v1 && /no restore is needed/.test(r.out), 'ROLLBACK to ' + v1 + ' without restoring data');
  s = await startServer(v1);
  ok((await areas()).includes('Updater Smoke Area (fictional)'), 'Records survive the rollback');
  await stopServer(s);

  // 6. A download whose checksum does not match the release is refused; nothing changes.
  env.PH_UPDATE_REPO = 'test/bad';
  r = await updater(installed(v1), ['update']);
  env.PH_UPDATE_REPO = 'test/good';
  ok(r.code !== 0 && /Checksum mismatch/.test(r.out) && current() === v1, 'Tampered download refused; version unchanged');

  // 7. Rollback after a (simulated) database upgrade restores the pre-update backup.
  r = await updater(installed(v1), ['update']);
  ok(r.code === 0 && current() === v2, 'UPDATE forward again to ' + v2);
  s = await startServer(v2);
  await addArea('Entered after update (fictional)');
  await stopServer(s);
  const st3 = state(); st3.history.at(-1).fromSchema = rel.schema_version - 1; fs.writeFileSync(path.join(root, 'install-state.json'), JSON.stringify(st3, null, 2));
  r = await updater(installed(v2), ['rollback']);
  ok(r.code === 0 && current() === v1 && /RESTORES the backup/.test(r.out), 'ROLLBACK after a schema change restores the pre-update backup');
  s = await startServer(v1);
  const names = await areas();
  ok(names.includes('Updater Smoke Area (fictional)') && !names.includes('Entered after update (fictional)'), 'Data returned to the pre-update backup');
  await stopServer(s);

  // 8. A database from a newer build: app refuses to start, rehearsal blocks installation, file untouched.
  const dbFile = path.join(root, 'data', 'propertyhub.db');
  const Database = createRequire(path.join(bundle, 'app', 'package.json'))('better-sqlite3');
  const db = new Database(dbFile);
  db.pragma('wal_checkpoint(TRUNCATE)');
  db.prepare('INSERT INTO schema_migrations VALUES (?, ?, ?)').run(99, 'Future migration', 'x');
  db.close();
  const before = sha(dbFile);
  s = await startServer(v1);
  ok(s.failed && /newer version of Property Hub/.test(s.failed), 'App refuses to open a database from a newer version');
  await s.exited;
  ok(sha(dbFile) === before, 'Refused database left byte-for-byte unchanged');
  r = await updater(bundle, ['install', nextDir]);
  ok(r.code !== 0 && /rehearsal FAILED/.test(r.out) && current() === v1, 'Install blocked by the upgrade rehearsal; version unchanged');

  console.log('UPDATER SMOKE SUCCESS: ' + passed + ' checks');
} catch (e) {
  console.error(e.stack || String(e));
  process.exitCode = 1;
} finally {
  server?.close();
  fs.rmSync(tmp, { recursive: true, force: true });
}
