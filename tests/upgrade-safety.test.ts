// Upgrade safety: databases from newer or divergent builds are refused untouched, a safety copy is
// taken before any migration, and the updater's rehearsal runs on a copy only. Fictional data only.
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { IncompatibleDatabaseError, openDb, SCHEMA_VERSION } from '../server/db';
import { MIGRATIONS } from '../server/migrations';
import { rehearseUpgrade } from '../server/upgrade-check';

let dir: string;
beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ph-upgrade-safety-')); });
afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });

const sha = (f: string) => crypto.createHash('sha256').update(fs.readFileSync(f)).digest('hex');

/** A database as left by the v0.3.0 (P1) release: migrations 1 and 2, with a few fictional records. */
function makeV03Database(file: string, opts: { keepOpen?: boolean } = {}) {
  const db = new Database(file);
  db.pragma('journal_mode = WAL');
  db.exec(MIGRATIONS[0].sql);
  db.exec(MIGRATIONS[1].sql);
  db.exec('CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, name TEXT NOT NULL, applied_at TEXT NOT NULL)');
  const ins = db.prepare('INSERT INTO schema_migrations VALUES (?, ?, ?)');
  ins.run(1, MIGRATIONS[0].name, '2026-11-01T00:00:00Z');
  ins.run(2, MIGRATIONS[1].name, '2026-11-01T00:00:00Z');
  db.exec(`INSERT INTO areas (code, name, created_at, updated_at) VALUES ('PH-A001', 'Fictional Area', 'x', 'x');
    INSERT INTO sites (area_id, code, name, created_at, updated_at) VALUES (1, 'PH-S001', 'Fictional Site', 'x', 'x');
    INSERT INTO rooms (site_id, code, name, created_at, updated_at) VALUES (1, 'PH-R001', 'Kitchen', 'x', 'x');`);
  if (opts.keepOpen) return db;
  db.close();
  return null;
}

function addAppliedMigration(file: string, version: number, name: string) {
  const db = new Database(file);
  db.prepare('INSERT INTO schema_migrations VALUES (?, ?, ?)').run(version, name, 'x');
  db.close();
}

describe('migration identity', () => {
  it('released migration names never change (existing databases are matched by name)', () => {
    expect(MIGRATIONS.map((m) => [m.version, m.name])).toEqual([
      [1, 'v0.3 hierarchy, activities, document library, recalculation, reminders'],
      [2, 'P1 routine inspections (inspector, refs) and remedial actions (description, room, source inspection, closure)'],
      [3, 'V2: checklist templates, visits (inspection occurrences) with lifecycle, remedials on visits, calculated next due, schedule log'],
    ]);
    expect(SCHEMA_VERSION).toBe(3);
    expect(MIGRATIONS.map((m) => m.version)).toEqual(MIGRATIONS.map((_, i) => i + 1));
  });
});

describe('refusing databases this build must not touch', () => {
  it('refuses a database upgraded by a newer build and leaves it byte-for-byte unchanged', () => {
    const file = path.join(dir, 'propertyhub.db');
    openDb(file).close();
    addAppliedMigration(file, SCHEMA_VERSION + 1, 'Future migration');
    const before = sha(file);
    expect(() => openDb(file)).toThrow(IncompatibleDatabaseError);
    expect(() => openDb(file)).toThrow(/newer version of Property Hub/);
    expect(sha(file)).toBe(before);
  });

  it('refuses a database whose migration was applied under a different name', () => {
    const file = path.join(dir, 'propertyhub.db');
    makeV03Database(file);
    const db = new Database(file);
    db.prepare('UPDATE schema_migrations SET name = ? WHERE version = 2').run('Some other build');
    db.close();
    expect(() => openDb(file)).toThrow(/different build/);
    const check = new Database(file, { readonly: true });
    expect(check.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE name = 'visits'").get()).toEqual({ n: 0 });
    check.close();
  });

  it('still refuses the unreleased v0.4.0 test build with its specific message', () => {
    const file = path.join(dir, 'propertyhub.db');
    makeV03Database(file);
    addAppliedMigration(file, 3, 'P1.1 derived next-due with explicit override, compliance check events, schedule change log');
    expect(() => openDb(file)).toThrow(/unreleased v0.4.0/);
  });
});

describe('automatic safety copy before migrating', () => {
  it('copies an existing database before upgrading it, and the copy holds the pre-upgrade data', () => {
    const file = path.join(dir, 'propertyhub.db');
    makeV03Database(file);
    openDb(file).close();
    const backups = fs.readdirSync(path.join(dir, 'pre-migration-backups'));
    expect(backups).toHaveLength(1);
    expect(backups[0]).toMatch(/^propertyhub-schema2-before-schema3-.*\.db$/);
    const copy = new Database(path.join(dir, 'pre-migration-backups', backups[0]), { readonly: true });
    expect(copy.prepare('SELECT MAX(version) AS v FROM schema_migrations').get()).toEqual({ v: 2 });
    expect(copy.prepare('SELECT name FROM sites').all()).toEqual([{ name: 'Fictional Site' }]);
    copy.close();
  });

  it('takes no copy for a brand-new database or one that is already current', () => {
    const file = path.join(dir, 'propertyhub.db');
    openDb(file).close();
    openDb(file).close();
    expect(fs.existsSync(path.join(dir, 'pre-migration-backups'))).toBe(false);
  });
});

describe('upgrade rehearsal (used by the updater before switching versions)', () => {
  it('reports a fresh install when there is no database', () => {
    const r = rehearseUpgrade(dir);
    expect(r).toMatchObject({ ok: true, fresh: true, toSchema: SCHEMA_VERSION });
  });

  it('upgrades a copy only, includes un-checkpointed WAL writes, and keeps every row', () => {
    const file = path.join(dir, 'propertyhub.db');
    const live = makeV03Database(file, { keepOpen: true })!;
    // Simulate the console window being closed: writes sit in the WAL, never checkpointed.
    live.pragma('wal_autocheckpoint = 0');
    live.exec("INSERT INTO sites (area_id, code, name, created_at, updated_at) VALUES (1, 'PH-S002', 'Written before crash', 'x', 'x')");
    const before = sha(file) + sha(file + '-wal');
    const r = rehearseUpgrade(dir);
    expect(sha(file) + sha(file + '-wal')).toBe(before); // live files untouched by the rehearsal
    live.close();
    expect(r.problems).toEqual([]);
    expect(r).toMatchObject({ ok: true, fresh: false, fromSchema: 2, toSchema: SCHEMA_VERSION, schemaChange: true });
    expect(r.counts.sites).toEqual({ before: 2, after: 2 });
    expect(r.counts.rooms).toEqual({ before: 1, after: 1 });
    expect(fs.existsSync(path.join(dir, 'pre-migration-backups'))).toBe(false);
    const check = new Database(file, { readonly: true });
    expect(check.prepare('SELECT MAX(version) AS v FROM schema_migrations').get()).toEqual({ v: 2 });
    check.close();
  });

  it('reports a front-end-only update when the schema is already current', () => {
    openDb(path.join(dir, 'propertyhub.db')).close();
    expect(rehearseUpgrade(dir)).toMatchObject({ ok: true, fromSchema: SCHEMA_VERSION, schemaChange: false });
  });

  it('fails the rehearsal for a database from a newer build', () => {
    const file = path.join(dir, 'propertyhub.db');
    openDb(file).close();
    addAppliedMigration(file, SCHEMA_VERSION + 1, 'Future migration');
    const r = rehearseUpgrade(dir);
    expect(r.ok).toBe(false);
    expect(r.problems.join(' ')).toMatch(/newer version/);
  });
});
