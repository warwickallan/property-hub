// Property Hub installer / updater / rollback for Windows, run with the bundled Node only.
// No git, npm, PowerShell or admin rights. Application versions are installed side by side:
//
//   %LOCALAPPDATA%\PropertyHub\
//     data\            operational database, uploads, drafts  (never replaced by an update)
//     demo-data\       fictional demo database
//     versions\0.6.0\  one folder per installed release (app, runtime, portable)
//     current.txt      the version the shortcuts start
//     install-state.json  current/previous versions and update history (with backup paths)
//     START Property Hub.cmd, UPDATE ..., ROLLBACK ..., BACKUP ..., RESTORE ..., TRY Demo ...
//
// Commands:
//   updater.mjs install [bundle folder]          install/switch to an extracted release bundle
//   updater.mjs update [--tag vX.Y.Z] [--from-zip file.zip [--sha256 hex]]
//   updater.mjs rollback
//   updater.mjs status
// Add --yes to skip the typed confirmation (automated tests only).
//
// Before switching versions the updater (1) refuses while the app is running, (2) rehearses the
// new version's database migrations on a throwaway COPY of the data, (3) takes a verified backup
// of the data and documents, and only then (4) changes current.txt. The real migration happens on
// the next START, which also keeps its own pre-migration SQLite copy.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { pipeline } from 'node:stream/promises';
import { Readable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { createInterface } from 'node:readline/promises';

const SELF_BUNDLE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ROOT = process.env.PH_PORTABLE_DATA_ROOT
  ? path.resolve(process.env.PH_PORTABLE_DATA_ROOT)
  : path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local'), 'PropertyHub');
const VERSIONS = path.join(ROOT, 'versions');
const STATE_FILE = path.join(ROOT, 'install-state.json');
const CURRENT_FILE = path.join(ROOT, 'current.txt');
const DATA_DIR = path.join(ROOT, 'data');
const PORT = Number(process.env.PH_PORTABLE_PORT || 3001);
const KEEP_VERSIONS = 3;

const args = process.argv.slice(2);
const command = args[0];
const flag = (name) => args.includes(name);
const option = (name) => { const i = args.indexOf(name); return i > 0 ? args[i + 1] : undefined; };
const YES = flag('--yes');

class UserError extends Error {}
const say = (s = '') => console.log(s);

// ---------- helpers ----------
function semver(v) {
  const m = /^v?(\d+)\.(\d+)\.(\d+)$/.exec(String(v).trim());
  if (!m) throw new UserError('Not a release version: ' + v);
  return [Number(m[1]), Number(m[2]), Number(m[3])];
}
function compareVersions(a, b) {
  const x = semver(a), y = semver(b);
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] - y[i];
  return 0;
}
async function appRunning() {
  return await new Promise((resolve) => {
    const s = net.connect({ host: '127.0.0.1', port: PORT });
    const t = setTimeout(() => { s.destroy(); resolve(false); }, 800);
    s.once('connect', () => { clearTimeout(t); s.destroy(); resolve(true); });
    s.once('error', () => { clearTimeout(t); resolve(false); });
  });
}
function readJson(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return fallback; }
}
function writeFileAtomic(file, text) {
  const tmp = file + '.tmp-' + crypto.randomBytes(3).toString('hex');
  fs.writeFileSync(tmp, text);
  fs.renameSync(tmp, file);
}
function readState() {
  const s = readJson(STATE_FILE, null) ?? { current: null, previous: null, history: [] };
  if (!s.current && fs.existsSync(CURRENT_FILE)) s.current = fs.readFileSync(CURRENT_FILE, 'utf8').trim() || null;
  s.history ??= [];
  return s;
}
function saveState(s) {
  fs.mkdirSync(ROOT, { recursive: true });
  writeFileAtomic(STATE_FILE, JSON.stringify(s, null, 2));
  writeFileAtomic(CURRENT_FILE, s.current ?? '');
}
/** Release metadata of a bundle folder (release.json from the build, or package.json for older builds). */
function bundleRelease(bundle) {
  if (!fs.existsSync(path.join(bundle, 'runtime', 'node.exe')) || !fs.existsSync(path.join(bundle, 'app', 'dist', 'index.html'))) {
    throw new UserError('Not a complete Property Hub release folder: ' + bundle);
  }
  const rel = readJson(path.join(bundle, 'release.json'), null);
  if (rel?.version) return rel;
  const pkg = readJson(path.join(bundle, 'app', 'package.json'), {});
  return { version: pkg.version, schema_version: null, commit: null };
}
function sha256File(file) {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}
async function confirm(word, prompt) {
  if (YES) return true;
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    const answer = await rl.question(prompt + ' Type ' + word + ' to continue, or anything else to cancel: ');
    return answer.trim() === word;
  } finally {
    rl.close();
  }
}
function nodeOf(bundle) { return path.join(bundle, 'runtime', 'node.exe'); }
function childEnv() { return { ...process.env, PH_PORTABLE_DATA_ROOT: ROOT, PH_PORTABLE_PORT: String(PORT) }; }

/** Run the target version's own migrations against a throwaway copy of the live data. */
function rehearse(versionDir) {
  const x = spawnSync(nodeOf(versionDir), ['--import', 'tsx', './server/migrate-check.ts', DATA_DIR], {
    cwd: path.join(versionDir, 'app'), env: childEnv(), encoding: 'utf8', timeout: 120000,
  });
  const line = (x.stdout || '').split(/\r?\n/).find((l) => l.startsWith('MIGRATE_CHECK '));
  if (!line) {
    if (!fs.existsSync(path.join(versionDir, 'app', 'server', 'migrate-check.ts'))) {
      return { ok: false, problems: ['This release is too old to be installed by the updater (no upgrade rehearsal). Use v0.6.0 or later.'] };
    }
    return { ok: false, problems: ['Upgrade rehearsal did not run: ' + (x.stderr || x.stdout || String(x.error)).trim().slice(0, 800)] };
  }
  return JSON.parse(line.slice('MIGRATE_CHECK '.length));
}
/** Verified backup of data + documents with the given version's data-manager. */
function backup(versionDir) {
  const x = spawnSync(nodeOf(versionDir), [path.join(versionDir, 'portable', 'data-manager.mjs'), 'backup'], {
    env: childEnv(), encoding: 'utf8', timeout: 600000,
  });
  const m = /Backup complete and verified: (.+)/.exec(x.stdout || '');
  if (x.status !== 0 || !m) throw new UserError('Backup failed, nothing was changed: ' + (x.stderr || x.stdout).trim());
  return m[1].trim();
}
function dbSchema() {
  const file = path.join(DATA_DIR, 'propertyhub.db');
  if (!fs.existsSync(file)) return null;
  const require = createRequire(path.join(SELF_BUNDLE, 'app', 'package.json'));
  const Database = require('better-sqlite3');
  const db = new Database(file, { readonly: true, fileMustExist: true });
  try {
    const has = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='schema_migrations'").get();
    return has ? (db.prepare('SELECT MAX(version) AS v FROM schema_migrations').get().v ?? 0) : 0;
  } finally {
    db.close();
  }
}

// ---------- shortcuts ----------
function cmd(lines) { return ['@echo off', 'setlocal', ...lines].join('\r\n') + '\r\n'; }
const PREAMBLE = [
  'set "PH_PORTABLE_DATA_ROOT=%~dp0."',
  'if not exist "%~dp0current.txt" (echo Property Hub is not installed in this folder. & pause & exit /b 1)',
  'set /p PH_VERSION=<"%~dp0current.txt"',
  'set "PH_HOME=%~dp0versions\\%PH_VERSION%"',
  'if not exist "%PH_HOME%\\runtime\\node.exe" (echo Installed version %PH_VERSION% is missing. Run UPDATE or ROLLBACK. & pause & exit /b 1)',
];
function writeShortcuts() {
  const run = (script, extra, tail) => cmd([...PREAMBLE, `"%PH_HOME%\\runtime\\node.exe" "%PH_HOME%\\portable\\${script}"${extra}`, tail]);
  const files = {
    'START Property Hub.cmd': run('launcher.mjs', '', 'if errorlevel 1 pause'),
    'TRY Demo (fictional properties).cmd': run('launcher.mjs', ' --demo', 'if errorlevel 1 pause'),
    'BACKUP Property Hub.cmd': run('data-manager.mjs', ' backup', 'pause'),
    'RESTORE Property Hub.cmd': run('data-manager.mjs', ' restore', 'pause'),
    'UPDATE Property Hub.cmd': run('updater.mjs', ' update', 'pause'),
    'ROLLBACK Property Hub.cmd': run('updater.mjs', ' rollback', 'pause'),
    'Property Hub version.cmd': run('updater.mjs', ' status', 'pause'),
  };
  for (const [name, text] of Object.entries(files)) writeFileAtomic(path.join(ROOT, name), text);
  writeFileAtomic(path.join(ROOT, 'READ ME - Property Hub.txt'), [
    'PROPERTY HUB',
    '',
    'START Property Hub.cmd      start the app (keep the black window open; close it to stop)',
    'UPDATE Property Hub.cmd     check GitHub for a newer release and install it safely',
    'ROLLBACK Property Hub.cmd   go back to the previously installed version',
    'BACKUP / RESTORE            verified copies of the database and documents',
    'Property Hub version.cmd    show installed versions and update history',
    '',
    'Your records live in the "data" folder and are never replaced by an update.',
    'Application versions live in "versions". Do not delete "data".',
    'Close Property Hub before UPDATE, ROLLBACK, BACKUP or RESTORE.',
    '',
  ].join('\r\n'));
}
function prune(state) {
  if (!fs.existsSync(VERSIONS)) return;
  const keep = new Set([state.current, state.previous].filter(Boolean));
  const all = fs.readdirSync(VERSIONS).filter((v) => /^\d+\.\d+\.\d+$/.test(v)).sort(compareVersions).reverse();
  for (const v of all) {
    if (keep.size >= KEEP_VERSIONS) break;
    keep.add(v);
  }
  for (const v of all) if (!keep.has(v)) fs.rmSync(path.join(VERSIONS, v), { recursive: true, force: true });
}

// ---------- commands ----------
async function install(source) {
  const src = path.resolve(source ?? SELF_BUNDLE);
  const rel = bundleRelease(src);
  const version = String(rel.version);
  semver(version);
  if (await appRunning()) throw new UserError('Property Hub is running (port ' + PORT + '). Close its black console window first.');
  const state = readState();
  const dest = path.join(VERSIONS, version);
  if (state.current === version && fs.existsSync(dest)) {
    writeShortcuts();
    say('Version ' + version + ' is already installed and current. Shortcuts refreshed in ' + ROOT);
    return;
  }
  if (state.current && compareVersions(version, state.current) < 0) {
    throw new UserError(`Version ${version} is older than the installed ${state.current}. Use ROLLBACK to go back.`);
  }
  let copied = false;
  if (path.resolve(src) !== path.resolve(dest)) {
    fs.mkdirSync(VERSIONS, { recursive: true });
    const staging = path.join(VERSIONS, '.staging-' + version + '-' + crypto.randomBytes(3).toString('hex'));
    say('Copying version ' + version + ' into ' + dest + ' ...');
    fs.cpSync(src, staging, { recursive: true });
    if (fs.existsSync(dest)) fs.rmSync(dest, { recursive: true, force: true });
    fs.renameSync(staging, dest);
    copied = true;
  }
  say('Rehearsing the upgrade on a copy of your data ...');
  const r = rehearse(dest);
  if (!r.ok) {
    if (copied && state.current !== version) fs.rmSync(dest, { recursive: true, force: true });
    throw new UserError('The upgrade rehearsal FAILED, so nothing was switched and your data is untouched:\n  - ' + (r.problems ?? []).join('\n  - '));
  }
  say('');
  say(`Installed version : ${state.current ?? '(none)'}`);
  say(`New version       : ${version}${rel.commit ? '  (commit ' + String(rel.commit).slice(0, 7) + ')' : ''}`);
  if (r.fresh) say('Database          : none yet (fresh install)');
  else if (r.schemaChange) say(`Database          : WILL BE UPGRADED on next start (schema ${r.fromSchema} -> ${r.toSchema}); rehearsal passed, all rows kept`);
  else say('Database          : no change (front-end / application update only); rehearsal passed');
  say('');
  if (!await confirm('INSTALL', `Switch Property Hub to version ${version}?`)) {
    if (copied && state.current !== version) fs.rmSync(dest, { recursive: true, force: true });
    say('Cancelled. Nothing was changed.');
    return;
  }
  let backupPath = null;
  if (!r.fresh) {
    say('Backing up your data and documents ...');
    backupPath = backup(dest);
    say('Backup verified: ' + backupPath);
  }
  const from = state.current;
  state.history.push({
    at: new Date().toISOString(), action: 'install', from, to: version,
    fromSchema: r.fresh ? null : r.fromSchema, toSchema: r.toSchema, schemaChange: !!r.schemaChange, backup: backupPath,
  });
  state.previous = from && from !== version ? from : state.previous;
  state.current = version;
  saveState(state);
  writeShortcuts();
  prune(state);
  say('');
  say('Property Hub ' + version + ' is installed. Start it with "START Property Hub.cmd" in:');
  say('  ' + ROOT);
  if (from) say('If anything looks wrong, close the app and run "ROLLBACK Property Hub.cmd".');
}

function updateSource() {
  const cfg = readJson(path.join(SELF_BUNDLE, 'portable', 'update-source.json'), {});
  return {
    api: (process.env.PH_UPDATE_API || 'https://api.github.com').replace(/\/$/, ''),
    repo: process.env.PH_UPDATE_REPO || cfg.repo,
    pattern: new RegExp(cfg.assetPattern || '^Property-Hub-Portable-Windows-x64.*\\.zip$'),
  };
}
async function getJson(url) {
  const r = await fetch(url, { headers: { 'User-Agent': 'PropertyHub-Updater', Accept: 'application/vnd.github+json' } });
  if (r.status === 404) throw new UserError('No published release found (' + url + ').');
  if (!r.ok) throw new UserError('Could not reach the release server: HTTP ' + r.status);
  return r.json();
}
async function download(url, file) {
  const r = await fetch(url, { headers: { 'User-Agent': 'PropertyHub-Updater', Accept: 'application/octet-stream' } });
  if (!r.ok || !r.body) throw new UserError('Download failed: HTTP ' + r.status + ' for ' + url);
  await pipeline(Readable.fromWeb(r.body), fs.createWriteStream(file));
}
function expectedHash(sumsText, name) {
  for (const line of sumsText.split(/\r?\n/)) {
    const m = /^([a-fA-F0-9]{64})\s+\*?(.+)$/.exec(line.trim());
    if (m && m[2].trim() === name) return m[1].toLowerCase();
  }
  return null;
}
function extract(zip, into) {
  const tar = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe');
  const x = spawnSync(fs.existsSync(tar) ? tar : 'tar', ['-xf', zip, '-C', into], { encoding: 'utf8' });
  if (x.status !== 0) throw new UserError('Could not extract the release ZIP: ' + (x.stderr || x.error));
  const candidates = [into, ...fs.readdirSync(into).map((n) => path.join(into, n))];
  const bundle = candidates.find((d) => fs.existsSync(path.join(d, 'runtime', 'node.exe')));
  if (!bundle) throw new UserError('The ZIP does not contain a Property Hub release.');
  return bundle;
}
async function update() {
  const state = readState();
  if (await appRunning()) throw new UserError('Property Hub is running (port ' + PORT + '). Close its black console window first.');
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'ph-update-'));
  try {
    let zip, hash, version;
    const fromZip = option('--from-zip');
    if (fromZip) {
      zip = path.resolve(fromZip);
      if (!fs.existsSync(zip)) throw new UserError('ZIP not found: ' + zip);
      const sums = path.join(path.dirname(zip), 'SHA256SUMS.txt');
      hash = option('--sha256')?.toLowerCase() ?? (fs.existsSync(sums) ? expectedHash(fs.readFileSync(sums, 'utf8'), path.basename(zip)) : null);
      if (!hash) throw new UserError('No checksum: put the release SHA256SUMS.txt next to the ZIP, or pass --sha256 <hash>.');
    } else {
      const src = updateSource();
      if (!src.repo) throw new UserError('No update source configured.');
      const tag = option('--tag');
      say('Checking for updates (' + src.repo + ') ...');
      const rel = await getJson(`${src.api}/repos/${src.repo}/releases/${tag ? 'tags/' + encodeURIComponent(tag) : 'latest'}`);
      if (rel.draft || rel.prerelease) throw new UserError('Release ' + rel.tag_name + ' is not published for general use.');
      version = String(rel.tag_name).replace(/^v/, '');
      semver(version);
      if (state.current && compareVersions(version, state.current) <= 0 && !tag) {
        say('Property Hub is up to date (installed ' + state.current + ', latest ' + version + ').');
        return;
      }
      const asset = rel.assets.find((a) => src.pattern.test(a.name));
      const sumsAsset = rel.assets.find((a) => a.name === 'SHA256SUMS.txt');
      if (!asset || !sumsAsset) throw new UserError('Release ' + rel.tag_name + ' is missing its ZIP or SHA256SUMS.txt.');
      say(`New release: ${rel.name || rel.tag_name}  (published ${String(rel.published_at).slice(0, 10)})`);
      const notes = String(rel.body || '').split(/\r?\n/).filter(Boolean).slice(0, 20);
      if (notes.length) { say(''); for (const n of notes) say('  ' + n); say(''); }
      const sumsFile = path.join(work, 'SHA256SUMS.txt');
      await download(sumsAsset.browser_download_url, sumsFile);
      hash = expectedHash(fs.readFileSync(sumsFile, 'utf8'), asset.name);
      if (!hash) throw new UserError('SHA256SUMS.txt has no entry for ' + asset.name);
      zip = path.join(work, asset.name);
      say(`Downloading ${asset.name} (${Math.round(asset.size / 1048576)} MB) ...`);
      await download(asset.browser_download_url, zip);
    }
    const actual = sha256File(zip);
    if (actual !== hash) throw new UserError('Checksum mismatch: the download is damaged or not the published release. Nothing was changed.');
    say('Checksum verified.');
    const extracted = fs.mkdtempSync(path.join(work, 'x-'));
    const bundle = extract(zip, extracted);
    const rel = bundleRelease(bundle);
    if (version && String(rel.version) !== version) throw new UserError(`The ZIP contains version ${rel.version}, expected ${version}.`);
    await install(bundle);
  } finally {
    fs.rmSync(work, { recursive: true, force: true });
  }
}

async function rollback() {
  const state = readState();
  if (!state.current) throw new UserError('Property Hub is not installed in ' + ROOT);
  if (!state.previous || !fs.existsSync(path.join(VERSIONS, state.previous, 'runtime', 'node.exe'))) {
    throw new UserError('There is no previous version to roll back to.');
  }
  if (await appRunning()) throw new UserError('Property Hub is running (port ' + PORT + '). Close its black console window first.');
  const entry = [...state.history].reverse().find((h) => h.action === 'install' && h.to === state.current && h.from === state.previous);
  const now = dbSchema();
  const needsRestore = entry && entry.fromSchema != null && now != null && now > entry.fromSchema;
  say(`Roll back from ${state.current} to ${state.previous}.`);
  if (needsRestore) {
    if (!entry.backup || !fs.existsSync(entry.backup)) {
      throw new UserError('The database was upgraded by ' + state.current + ' and the backup taken before that update is missing. Rollback refused; keep using ' + state.current + '.');
    }
    say('');
    say(`Version ${state.current} upgraded your database (schema ${entry.fromSchema} -> ${now}), which ${state.previous} cannot open.`);
    say('Rolling back therefore RESTORES the backup taken just before the update:');
    say('  ' + entry.backup + '   (' + entry.at + ')');
    say('Anything entered since then will be removed from the live data; RESTORE keeps a copy of the current data first.');
    if (!await confirm('ROLLBACK', 'Restore that backup and switch versions?')) { say('Cancelled. Nothing was changed.'); return; }
    const restore = spawnSync(nodeOf(SELF_BUNDLE), [path.join(SELF_BUNDLE, 'portable', 'data-manager.mjs'), 'restore', entry.backup], {
      env: childEnv(), stdio: YES ? ['pipe', 'inherit', 'inherit'] : 'inherit', input: YES ? 'RESTORE\n' : undefined,
    });
    if (restore.status !== 0) throw new UserError('Restore did not complete; versions were not switched.');
  } else {
    say('The database was not changed by ' + state.current + ', so no restore is needed.');
    if (!await confirm('ROLLBACK', 'Switch versions?')) { say('Cancelled. Nothing was changed.'); return; }
  }
  const from = state.current;
  state.history.push({ at: new Date().toISOString(), action: 'rollback', from, to: state.previous, restored: needsRestore ? entry.backup : null });
  state.current = state.previous;
  state.previous = null;
  saveState(state);
  writeShortcuts();
  say('Property Hub is back on version ' + state.current + '. Run UPDATE later to move forward again.');
}

function status() {
  const s = readState();
  say('Install folder : ' + ROOT);
  say('Current        : ' + (s.current ?? '(not installed)'));
  say('Previous       : ' + (s.previous ?? '(none)'));
  const installed = fs.existsSync(VERSIONS) ? fs.readdirSync(VERSIONS).filter((v) => /^\d+\.\d+\.\d+$/.test(v)).sort(compareVersions) : [];
  say('Installed      : ' + (installed.join(', ') || '(none)'));
  let schema = '(no database yet)';
  try { const v = dbSchema(); if (v != null) schema = String(v); } catch (e) { schema = 'unreadable: ' + e.message; }
  say('Database schema: ' + schema);
  for (const h of s.history.slice(-5)) say(`  ${h.at}  ${h.action} ${h.from ?? '-'} -> ${h.to}${h.backup ? '  backup: ' + h.backup : ''}`);
}

try {
  if (command === 'install') await install(args[1] && !args[1].startsWith('--') ? args[1] : undefined);
  else if (command === 'update') await update();
  else if (command === 'rollback') await rollback();
  else if (command === 'status') status();
  else throw new UserError('Usage: updater.mjs install [folder] | update [--tag vX.Y.Z] [--from-zip file] | rollback | status');
} catch (e) {
  console.error(e instanceof UserError ? e.message : (e.stack || String(e)));
  process.exitCode = 1;
}
