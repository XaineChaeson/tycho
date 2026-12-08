// The two raw-connection helpers both incremental migrations start from: joining the caller's
// transaction (or opening one), and reading the ledger's stored schema version. Each migration
// keeps its own accepted from/to versions and its own messages.
import type { DatabaseSync } from 'node:sqlite';

export function migrateInTransaction<T>(db: DatabaseSync, fn: () => T): T {
  if (db.isTransaction) return fn();
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = fn();
    db.exec('COMMIT');
    return result;
  } catch (err) {
    if (db.isTransaction) db.exec('ROLLBACK');
    throw err;
  }
}

export function migrateReadSchemaVersion(db: DatabaseSync): number | undefined {
  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'setting'").get()) {
    return undefined;
  }
  const row = db.prepare("SELECT value_json FROM setting WHERE key = 'schema_version'").get() as
    | { value_json: string }
    | undefined;
  if (!row || !/^\d+$/.test(row.value_json)) return undefined;
  return Number(row.value_json);
}
