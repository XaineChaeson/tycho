// v67 → v68 ledger incremental DDL contract (Wave 3B-b: compute-pool persistence & provider binding).
//
// Single source of truth for the v68 schema additions, shared between incremental migration
// (`applyV68Migration`) and fresh v68 ledger initialization (`service/db.ts`) so both paths
// produce 100% identical tables, columns, defaults, foreign keys, and indexes.
//
// Reuses `COMPUTE_POOL_TABLES_AND_INDEXES_DDL` directly from `service/ledger-compute-store.ts`
// (no duplicated table/index DDL) and adds the nullable `node_pool.provider_binding_json` column
// holding only `{ kind, config, secretRef }` — callers must expose diagnostics exclusively through
// `describeBinding()`.
import type { DatabaseSync } from 'node:sqlite';
import { COMPUTE_POOL_TABLES_AND_INDEXES_DDL } from './ledger-compute-store.ts';

export const V67_SCHEMA_VERSION = 67;
export const V68_SCHEMA_VERSION = 68;

export const V68_NEW_TABLES = [
  'compute_instance',
  'compute_operation',
] as const;

export interface V68ColumnAddition {
  readonly table: 'node_pool';
  readonly name: string;
  readonly definition: string;
}

export const V68_NODE_POOL_COLUMNS = [
  { table: 'node_pool', name: 'provider_binding_json', definition: 'provider_binding_json TEXT' },
] as const satisfies readonly V68ColumnAddition[];

export const V68_NODE_POOL_COLUMNS_DDL = V68_NODE_POOL_COLUMNS
  .map((column) => `  ${column.definition}`)
  .join(',\n');

export const V68_TABLES_AND_INDEXES_DDL = COMPUTE_POOL_TABLES_AND_INDEXES_DDL;

export interface V68MigrationResult {
  readonly applied: boolean;
  readonly fromVersion: number;
  readonly toVersion: number;
}

function inTransaction<T>(db: DatabaseSync, fn: () => T): T {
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

function readSchemaVersion(db: DatabaseSync): number | undefined {
  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'setting'").get()) {
    return undefined;
  }
  const row = db.prepare("SELECT value_json FROM setting WHERE key = 'schema_version'").get() as
    | { value_json: string }
    | undefined;
  if (!row || !/^\d+$/.test(row.value_json)) return undefined;
  return Number(row.value_json);
}

function hasColumn(db: DatabaseSync, table: 'node_pool', column: string): boolean {
  return db.prepare(`SELECT 1 FROM pragma_table_info('${table}') WHERE name = ?`).get(column) !== undefined;
}

// Applies the v67 → v68 schema migration atomically inside the caller's transaction or a fresh
// `BEGIN IMMEDIATE` transaction. Follows `service/db.ts`'s `migrate()` convention: an already-v68
// ledger is an idempotent no-op that writes nothing, while any version other than 67 or 68 fails
// loudly without mutating the database.
export function applyV68Migration(db: DatabaseSync): V68MigrationResult {
  const initialVersion = readSchemaVersion(db);
  if (initialVersion === undefined) {
    throw new Error('无法执行 v67 → v68 迁移：缺少有效的 setting.schema_version');
  }
  if (initialVersion === V68_SCHEMA_VERSION) {
    return {
      applied: false,
      fromVersion: V68_SCHEMA_VERSION,
      toVersion: V68_SCHEMA_VERSION,
    };
  }
  if (initialVersion !== V67_SCHEMA_VERSION) {
    throw new Error(`无法执行 v67 → v68 迁移：当前数据库 schema_version 为 ${initialVersion}，仅支持从 ${V67_SCHEMA_VERSION} 升级`);
  }

  return inTransaction(db, () => {
    const currentVersion = readSchemaVersion(db);
    if (currentVersion === V68_SCHEMA_VERSION) {
      return {
        applied: false,
        fromVersion: V68_SCHEMA_VERSION,
        toVersion: V68_SCHEMA_VERSION,
      };
    }
    if (currentVersion !== V67_SCHEMA_VERSION) {
      throw new Error(`无法执行 v67 → v68 迁移：当前数据库 schema_version 为 ${String(currentVersion)}，仅支持从 ${V67_SCHEMA_VERSION} 升级`);
    }

    for (const column of V68_NODE_POOL_COLUMNS) {
      if (!hasColumn(db, column.table, column.name)) {
        db.exec(`ALTER TABLE ${column.table} ADD COLUMN ${column.definition}`);
      }
    }
    db.exec(V68_TABLES_AND_INDEXES_DDL);
    db.prepare("UPDATE setting SET value_json = ? WHERE key = 'schema_version'")
      .run(JSON.stringify(V68_SCHEMA_VERSION));

    return {
      applied: true,
      fromVersion: V67_SCHEMA_VERSION,
      toVersion: V68_SCHEMA_VERSION,
    };
  });
}
