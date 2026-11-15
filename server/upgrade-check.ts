// Upgrade rehearsal: run THIS build's migrations against a throwaway COPY of a data folder and
// report whether it is safe to switch to this build. Never touches the live data folder.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { assertCompatible, openDb, readApplied, SCHEMA_VERSION } from './db.js';
import { ensureReferenceData } from './seed.js';

export interface UpgradeCheckResult {
  ok: boolean;
  /** No database yet: nothing to upgrade. */
  fresh: boolean;
  fromSchema: number | null;
  toSchema: number;
  /** True when this build would change the database schema. */
  schemaChange: boolean;
  problems: string[];
  /** Row counts per table before and after the rehearsal. */
  counts: Record<string, { before: number; after: number | null }>;
}

const DB_NAME = 'propertyhub.db';

function tableCounts(db: Database.Database): Record<string, number> {
  const tables = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all() as { name: string }[];
  return Object.fromEntries(tables.map((t) => [t.name, (db.prepare(`SELECT COUNT(*) AS n FROM "${t.name}"`).get() as { n: number }).n]));
}

/** Rehearse on a copy of `dataDir` (the folder holding propertyhub.db and its -wal/-shm files). */
export function rehearseUpgrade(dataDir: string): UpgradeCheckResult {
  const result: UpgradeCheckResult = { ok: false, fresh: false, fromSchema: null, toSchema: SCHEMA_VERSION, schemaChange: false, problems: [], counts: {} };
  const source = path.join(dataDir, DB_NAME);
  if (!fs.existsSync(source)) {
    result.ok = true;
    result.fresh = true;
    return result;
  }
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ph-upgrade-rehearsal-'));
  try {
    // Copy the database together with any WAL/SHM files so un-checkpointed writes are included
    // (closing the console window can stop the server without a checkpoint).
    for (const suffix of ['', '-wal', '-shm']) {
      if (fs.existsSync(source + suffix)) fs.copyFileSync(source + suffix, path.join(tmp, DB_NAME + suffix));
    }
    const copyFile = path.join(tmp, DB_NAME);
    let before: Record<string, number>;
    {
      const pre = new Database(copyFile);
      try {
        const applied = readApplied(pre);
        result.fromSchema = applied.length ? Math.max(...applied.map((a) => a.version)) : 0;
        result.schemaChange = result.fromSchema !== SCHEMA_VERSION;
        before = tableCounts(pre);
        assertCompatible(applied);
      } finally {
        pre.close();
      }
    }
    const db = openDb(copyFile, { preMigrationBackupDir: null });
    try {
      ensureReferenceData(db);
      const integrity = db.pragma('integrity_check', { simple: true });
      if (integrity !== 'ok') result.problems.push('Integrity check after upgrade: ' + String(integrity));
      const fk = db.pragma('foreign_key_check') as unknown[];
      if (fk.length) result.problems.push(`Foreign key check after upgrade found ${fk.length} problem(s).`);
      const after = tableCounts(db);
      for (const [table, n] of Object.entries(before)) {
        const a = after[table] ?? null;
        result.counts[table] = { before: n, after: a };
        if (a === null) result.problems.push(`Table ${table} disappeared during the upgrade.`);
        else if (a < n) result.problems.push(`Table ${table} lost rows during the upgrade (${n} -> ${a}).`);
      }
    } finally {
      db.close();
    }
    result.ok = result.problems.length === 0;
  } catch (e) {
    result.problems.push((e as Error).message);
    result.ok = false;
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
  return result;
}
