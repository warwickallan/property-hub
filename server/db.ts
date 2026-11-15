import fs from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';
import { MIGRATIONS } from './migrations.js';

export type DB = Database.Database;

/** Highest database schema version this build understands. */
export const SCHEMA_VERSION = Math.max(...MIGRATIONS.map((m) => m.version));

export interface OpenOptions {
  /**
   * Folder for an automatic SQLite copy taken before any pending migration runs on an
   * existing database. Defaults to `<db folder>/pre-migration-backups`; `null` disables it
   * (used for in-memory databases and for upgrade rehearsals on throwaway copies).
   */
  preMigrationBackupDir?: string | null;
}

export function openDb(file: string, opts: OpenOptions = {}): DB {
  const db = new Database(file);
  if (file !== ':memory:') db.pragma('journal_mode = WAL');
  db.pragma('foreign_keys = ON');
  const backupDir = opts.preMigrationBackupDir !== undefined
    ? opts.preMigrationBackupDir
    : file === ':memory:' ? null : path.join(path.dirname(path.resolve(file)), 'pre-migration-backups');
  try {
    migrate(db, { backupDir });
  } catch (e) {
    db.close();
    throw e;
  }
  return db;
}

/** Thrown when this build must not open (and so must not change) a database. */
export class IncompatibleDatabaseError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'IncompatibleDatabaseError';
  }
}

export interface AppliedMigration { version: number; name: string; applied_at: string }

/**
 * Refuses databases this build cannot safely upgrade, before anything is written:
 * the obsolete v0.2 schema, the unreleased v0.4.0 test build, databases already upgraded by a
 * NEWER build (protects a rolled-back app from damaging newer data), and databases whose applied
 * migration names differ from this build's (a divergent build). Migration names are therefore
 * immutable once released — tests/upgrade-safety.test.ts pins them.
 */
export function assertCompatible(applied: AppliedMigration[]): void {
  const m3 = applied.find((m) => m.version === 3);
  if (m3 && m3.name.startsWith('P1.1')) {
    throw new IncompatibleDatabaseError('This database was created by an unreleased v0.4.0 test build. Restore a v0.3 backup or recreate it; it cannot be upgraded automatically.');
  }
  for (const a of applied) {
    const known = MIGRATIONS.find((m) => m.version === a.version);
    if (!known) {
      throw new IncompatibleDatabaseError(
        `This database has been upgraded by a newer version of Property Hub (database schema ${Math.max(...applied.map((x) => x.version))}; ` +
          `this version supports schema ${SCHEMA_VERSION}). Start the newer version, or restore a backup taken before that upgrade. Nothing has been changed.`,
      );
    }
    if (known.name !== a.name) {
      throw new IncompatibleDatabaseError(
        `Database migration ${a.version} was applied as "${a.name}" but this version expects "${known.name}". ` +
          'The database came from a different build and cannot be upgraded automatically. Restore a backup. Nothing has been changed.',
      );
    }
  }
}

export function readApplied(db: DB): AppliedMigration[] {
  const has = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='schema_migrations'").get();
  if (!has) return [];
  return db.prepare('SELECT version, name, applied_at FROM schema_migrations ORDER BY version').all() as AppliedMigration[];
}

export function migrate(db: DB, opts: { backupDir?: string | null } = {}): void {
  const legacy = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name IN ('properties','property_checks')").all();
  if (legacy.length) {
    throw new IncompatibleDatabaseError(
      'This database uses the obsolete v0.2 flat properties/property_checks schema. ' +
        'Run `npm run seed` to recreate it with the v0.3 Area > Site > Room > Equipment model.',
    );
  }
  const appliedRows = readApplied(db);
  assertCompatible(appliedRows);
  db.exec('CREATE TABLE IF NOT EXISTS schema_migrations (version INTEGER PRIMARY KEY, name TEXT NOT NULL, applied_at TEXT NOT NULL)');
  const applied = new Set(appliedRows.map((r) => r.version));
  const pending = MIGRATIONS.filter((m) => !applied.has(m.version));
  if (pending.length && appliedRows.length && opts.backupDir) {
    preMigrationBackup(db, opts.backupDir, Math.max(...applied), SCHEMA_VERSION);
  }
  for (const m of pending) {
    db.transaction(() => {
      db.exec(m.sql);
      m.up?.(db);
      db.prepare('INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)').run(m.version, m.name, new Date().toISOString());
    })();
  }
}

/** Consistent single-file SQLite copy (VACUUM INTO), integrity-checked, taken before migrating. */
function preMigrationBackup(db: DB, dir: string, from: number, to: number): string {
  fs.mkdirSync(dir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const file = path.join(dir, `propertyhub-schema${from}-before-schema${to}-${stamp}.db`);
  db.prepare('VACUUM INTO ?').run(file);
  const copy = new Database(file, { readonly: true });
  try {
    const result = copy.pragma('quick_check', { simple: true });
    if (result !== 'ok') throw new Error('Pre-migration backup failed its integrity check: ' + String(result));
  } finally {
    copy.close();
  }
  console.log(`Database upgrade: schema ${from} -> ${to}. Safety copy saved first: ${file}`);
  return file;
}

// ---- settings -------------------------------------------------------------

export const DEFAULT_SETTINGS: Record<string, string> = {
  operator_name: 'Compliance Officer (demo)',
  warning_days: '30',
  reminder_thresholds: '30,14,7',
  email_mode: 'demo',
  recalculation_pending: 'false',
};

/** Settings the operator may edit through the API. */
export const EDITABLE_SETTINGS = ['operator_name', 'warning_days', 'reminder_thresholds'] as const;

export function getSetting(db: DB, key: string): string {
  const row = db.prepare('SELECT value FROM settings WHERE key = ?').get(key) as { value: string } | undefined;
  return row?.value ?? DEFAULT_SETTINGS[key] ?? '';
}

export function setSetting(db: DB, key: string, value: string): void {
  db.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(key, value);
}

/** Any saved change that could affect calculated status flags the snapshot as stale. */
export function markPending(db: DB): void {
  setSetting(db, 'recalculation_pending', 'true');
}

export function isPending(db: DB): boolean {
  return getSetting(db, 'recalculation_pending') === 'true';
}

export function parseThresholds(raw: string): number[] {
  return raw
    .split(',')
    .map((s) => Number(s.trim()))
    .filter((n) => Number.isInteger(n) && n >= 0);
}
