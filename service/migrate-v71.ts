// v70 -> v71 ledger incremental DDL contract (v1.4.0 Wave B5: elastic pool lifecycle).
//
// Single source of truth for the v71 schema additions, shared between incremental migration
// (`applyV71Migration`) and fresh v71 ledger initialization (`service/db.ts`) so both paths
// produce identical columns, defaults, CHECK constraints and indexes.
//
// v71 gives one remote instance one live registration. A pool node that carries an opaque
// `external_id` (the provider's own name for the instance) is identified by the pair
// `(pool_id, external_id)`; before this version every restart of the same container added
// another `machine` row that still looked live, so a pool could hold `worker`, `worker@2` …
// `worker@7` for one instance. The step therefore does two things, in one transaction:
//
//   1. converges the rows already in that state — per pair the newest registration stays live,
//      every older live one is marked superseded (the audit Wave B4 already writes) and given
//      its `left_at`, so nothing is deleted and every historical round stays readable;
//   2. installs the partial unique index that keeps it true from here on, plus the two columns
//      that record what the pool provider last confirmed about the instance from the outside.
//
// The two columns are appended last on both paths, so an upgraded `machine` table is
// column-for-column identical to a fresh one.
import type { DatabaseSync } from 'node:sqlite';
import { REMOTE_INSTANCE_STATES } from '../shared/compute-provider.ts';
import { ulid } from './ids.ts';
import { migrateInTransaction as inTransaction, migrateReadSchemaVersion as readSchemaVersion } from './migrate-helpers.ts';

export const V70_SCHEMA_VERSION = 70;
export const V71_SCHEMA_VERSION = 71;

// v71 adds no table: a ledger of this version is whole with the same list.
export const V71_NEW_TABLES = [] as const;

// What the pool provider last confirmed about a machine's remote instance, on tycho's clock
// (`shared/compute-provider.ts` owns the vocabulary and its CHECK constraint below).
export const V71_REMOTE_STATES = REMOTE_INSTANCE_STATES;

export const V71_MACHINE_COLUMNS = [
  { table: 'machine', name: 'last_remote_confirmed_at', definition: 'last_remote_confirmed_at TEXT' },
  {
    table: 'machine',
    name: 'last_remote_state',
    definition: `last_remote_state TEXT CHECK (last_remote_state IS NULL OR last_remote_state IN (${V71_REMOTE_STATES.map((state) => `'${state}'`).join(', ')}))`,
  },
] as const;

// Ready-to-splice column fragment for the fresh `CREATE TABLE machine` definition. It starts
// with the comma that separates it from the column before it, so the fresh definition produces
// the same SQL as the migration's trailing ALTERs.
export const V71_MACHINE_COLUMNS_DDL = V71_MACHINE_COLUMNS
  .map((column) => `,\n  ${column.definition}`)
  .join('');

// One live registration per remote instance, enforced by the database rather than by every
// writer remembering to look. A machine the owner let in by hand has neither column set and can
// never match; `idx_machine_pool_external_all` serves the reads that want the whole history.
export const V71_MACHINE_INDEXES_DDL = `
CREATE UNIQUE INDEX IF NOT EXISTS idx_machine_pool_external_active ON machine(pool_id, external_id)
  WHERE pool_id IS NOT NULL AND external_id IS NOT NULL AND left_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_machine_pool_external_all ON machine(pool_id, external_id);
`;

export interface V71MigrationResult {
  readonly applied: boolean;
  readonly fromVersion: number;
  readonly toVersion: number;
  // How many older live rows were folded away for a pair that now has one live registration;
  // empty on a rerun, which is what makes the step converge.
  readonly superseded: readonly string[];
}

export interface LivePoolInstanceRow {
  id: string;
  uid: string;
  pool_id: string;
  external_id: string;
  // 1 for the registration that keeps the instance; 2 and up for the older live rows this step
  // folds. Deterministic and newest-first: the highest `rowid` of a pair survives, whatever
  // order the rows were written in.
  rank: number;
}

// Every live registration that belongs to a remote instance, ranked within its own pair, so the
// caller sees both the survivor and the rows that must give up "live".
export function livePoolInstances(db: DatabaseSync): LivePoolInstanceRow[] {
  return db.prepare(
    `SELECT id, uid, pool_id, external_id,
            ROW_NUMBER() OVER (PARTITION BY pool_id, external_id ORDER BY rowid DESC) AS rank
     FROM machine
     WHERE pool_id IS NOT NULL AND external_id IS NOT NULL AND left_at IS NULL
     ORDER BY pool_id, external_id, rowid DESC`,
  ).all() as unknown as LivePoolInstanceRow[];
}

// The pairs that carry more than one live registration. Asked before and after a migration
// reports success: a converged ledger answers with an empty list.
export function duplicateLivePoolInstances(db: DatabaseSync): LivePoolInstanceRow[] {
  const ranked = livePoolInstances(db);
  const perPair = new Map<string, number>();
  for (const row of ranked) {
    const key = `${row.pool_id}\u0000${row.external_id}`;
    perPair.set(key, (perPair.get(key) ?? 0) + 1);
  }
  return ranked.filter((row) => (perPair.get(`${row.pool_id}\u0000${row.external_id}`) ?? 0) > 1);
}

// Fold one older live row: it keeps its row and its own audit trail, and gains the ending the
// same instance's re-registration would have given it (Wave B4's `machine.external_superseded`,
// written here with the same detail shape so the machines page folds it the same way).
//
// `left_at` is what makes it not count as live; `left_reason` is left as it stands, because that
// column is the owner's three-word vocabulary for a registration that ended (it left, the owner
// revoked it, its instance was reported destroyed) and none of them is what happened here. The
// supersede audit is what says this row was replaced by the instance's newer registration.
export function foldDuplicatePoolInstance(
  db: DatabaseSync,
  older: LivePoolInstanceRow,
  survivorId: string,
  at: string,
): void {
  db.prepare(
    `UPDATE machine SET left_at = COALESCE(left_at, ?), updated_at = ? WHERE id = ?`,
  ).run(at, at, older.id);
  const already = db.prepare(
    `SELECT 1 FROM change WHERE action = 'machine.external_superseded'
       AND json_valid(detail_json) AND json_extract(detail_json, '$.machine_uid') = ? LIMIT 1`,
  ).get(older.uid);
  if (already) return;
  db.prepare(
    `INSERT INTO change (id, created_at, at, actor, action, detail_json) VALUES (?, ?, ?, 'migration', ?, ?)`,
  ).run(ulid(), at, at, 'machine.external_superseded', JSON.stringify({
    machine_id: older.id,
    machine_uid: older.uid,
    at,
    by: survivorId,
    pool_id: older.pool_id,
    external_id: older.external_id,
    reason: 'migration_duplicate_live_instance',
  }));
}

export function applyV71Migration(db: DatabaseSync, at: string = new Date().toISOString()): V71MigrationResult {
  const initialVersion = readSchemaVersion(db);
  if (initialVersion === undefined) {
    throw new Error('无法执行 v70 → v71 迁移：缺少有效的 setting.schema_version');
  }
  if (initialVersion === V71_SCHEMA_VERSION) {
    return { applied: false, fromVersion: V71_SCHEMA_VERSION, toVersion: V71_SCHEMA_VERSION, superseded: [] };
  }
  if (initialVersion !== V70_SCHEMA_VERSION) {
    throw new Error(`无法执行 v70 → v71 迁移：当前数据库 schema_version 为 ${initialVersion}，仅支持从 ${V70_SCHEMA_VERSION} 升级`);
  }

  return inTransaction(db, () => {
    const currentVersion = readSchemaVersion(db);
    if (currentVersion === V71_SCHEMA_VERSION) {
      return { applied: false, fromVersion: V71_SCHEMA_VERSION, toVersion: V71_SCHEMA_VERSION, superseded: [] };
    }
    if (currentVersion !== V70_SCHEMA_VERSION) {
      throw new Error(`无法执行 v70 → v71 迁移：当前数据库 schema_version 为 ${String(currentVersion)}，仅支持从 ${V70_SCHEMA_VERSION} 升级`);
    }

    // A run interrupted between two ALTERs leaves some columns behind; each is added only when
    // it is really missing, so a rerun converges instead of failing on a duplicate column.
    const present = new Set(
      (db.prepare('PRAGMA table_info(machine)').all() as { name?: unknown }[]).map((column) => String(column.name)),
    );
    for (const column of V71_MACHINE_COLUMNS) {
      if (present.has(column.name)) continue;
      db.exec(`ALTER TABLE machine ADD COLUMN ${column.definition}`);
    }

    // Converge before the index exists: the rows that would make it fail are folded first, so
    // the index is created on data that already satisfies it. The newest row of a pair is the
    // survivor; every older live row points at it in the audit.
    const ranked = livePoolInstances(db);
    const survivorOf = new Map<string, string>();
    for (const row of ranked) {
      const key = `${row.pool_id}\u0000${row.external_id}`;
      if (!survivorOf.has(key)) survivorOf.set(key, row.id);
    }
    const superseded: string[] = [];
    for (const row of ranked) {
      if (row.rank === 1) continue;
      foldDuplicatePoolInstance(db, row, survivorOf.get(`${row.pool_id}\u0000${row.external_id}`)!, at);
      superseded.push(row.id);
    }

    db.exec(V71_MACHINE_INDEXES_DDL);
    db.prepare('UPDATE setting SET value_json = ? WHERE key = ?')
      .run(JSON.stringify(V71_SCHEMA_VERSION), 'schema_version');

    return { applied: true, fromVersion: V70_SCHEMA_VERSION, toVersion: V71_SCHEMA_VERSION, superseded };
  });
}
