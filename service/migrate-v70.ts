// v69 -> v70 ledger incremental DDL contract (v1.4.0 Wave B4: unified single-agent placement).
//
// Single source of truth for the v70 schema additions, shared between incremental migration
// (`applyV70Migration`) and fresh v70 ledger initialization (`service/db.ts`) so both paths
// produce identical columns, defaults and CHECK constraints.
//
// v70 adds no table and no hidden second mode: it aligns `project` with the four placement
// columns `project_lead` has carried since v55, so the Project Router and a Domain Lead are one
// model — `placement_mode` / `placement_machines_json` / `offline_policy` / `local_access` —
// with the same defaults and the same legal values. The columns are appended last on both paths
// so an upgraded table is column-for-column identical to a fresh one.
import type { DatabaseSync } from 'node:sqlite';
import { migrateInTransaction as inTransaction, migrateReadSchemaVersion as readSchemaVersion } from './migrate-helpers.ts';

export const V69_SCHEMA_VERSION = 69;
export const V70_SCHEMA_VERSION = 70;

// v70 adds no table: a ledger of this version is whole with the same list.
export const V70_NEW_TABLES = [] as const;

export type V70AlteredTable = 'project';

export interface V70ColumnAddition {
  readonly table: V70AlteredTable;
  readonly name: string;
  readonly definition: string;
}

export const V70_PROJECT_COLUMNS = [
  { table: 'project', name: 'placement_mode', definition: "placement_mode TEXT NOT NULL DEFAULT 'host' CHECK (placement_mode IN ('host', 'machine'))" },
  { table: 'project', name: 'placement_machines_json', definition: "placement_machines_json TEXT NOT NULL DEFAULT '[]'" },
  { table: 'project', name: 'offline_policy', definition: "offline_policy TEXT NOT NULL DEFAULT 'queue' CHECK (offline_policy IN ('queue', 'fallback_host'))" },
  { table: 'project', name: 'local_access', definition: "local_access TEXT NOT NULL DEFAULT 'readonly' CHECK (local_access IN ('readonly', 'controller'))" },
] as const satisfies readonly V70ColumnAddition[];

// Ready-to-splice column fragment for the fresh v70 `CREATE TABLE project` definition. It starts
// with the comma that separates it from the column before it, so the fresh definition names it on
// the same source line as the v67 fragment while producing the same SQL.
export const V70_PROJECT_COLUMNS_DDL = V70_PROJECT_COLUMNS
  .map((column) => `,\n  ${column.definition}`)
  .join('');

export interface V70MigrationResult {
  readonly applied: boolean;
  readonly fromVersion: number;
  readonly toVersion: number;
  // The columns this run actually added; empty on a rerun, which is what makes it idempotent.
  readonly addedColumns: readonly string[];
}

export function applyV70Migration(db: DatabaseSync, _at: string = new Date().toISOString()): V70MigrationResult {
  const initialVersion = readSchemaVersion(db);
  if (initialVersion === undefined) {
    throw new Error('无法执行 v69 → v70 迁移：缺少有效的 setting.schema_version');
  }
  if (initialVersion === V70_SCHEMA_VERSION) {
    return { applied: false, fromVersion: V70_SCHEMA_VERSION, toVersion: V70_SCHEMA_VERSION, addedColumns: [] };
  }
  if (initialVersion !== V69_SCHEMA_VERSION) {
    throw new Error(`无法执行 v69 → v70 迁移：当前数据库 schema_version 为 ${initialVersion}，仅支持从 ${V69_SCHEMA_VERSION} 升级`);
  }

  return inTransaction(db, () => {
    const currentVersion = readSchemaVersion(db);
    if (currentVersion === V70_SCHEMA_VERSION) {
      return { applied: false, fromVersion: V70_SCHEMA_VERSION, toVersion: V70_SCHEMA_VERSION, addedColumns: [] };
    }
    if (currentVersion !== V69_SCHEMA_VERSION) {
      throw new Error(`无法执行 v69 → v70 迁移：当前数据库 schema_version 为 ${String(currentVersion)}，仅支持从 ${V69_SCHEMA_VERSION} 升级`);
    }

    // A run interrupted between two ALTERs leaves some columns behind; each is added only when it
    // is really missing, so a rerun converges instead of failing on a duplicate column.
    const present = new Set(
      (db.prepare('PRAGMA table_info(project)').all() as { name?: unknown }[])
        .map((column) => String(column.name)),
    );
    const addedColumns: string[] = [];
    for (const column of V70_PROJECT_COLUMNS) {
      if (present.has(column.name)) continue;
      db.exec(`ALTER TABLE project ADD COLUMN ${column.definition}`);
      addedColumns.push(column.name);
    }

    db.prepare('UPDATE setting SET value_json = ? WHERE key = ?')
      .run(JSON.stringify(V70_SCHEMA_VERSION), 'schema_version');

    return { applied: true, fromVersion: V69_SCHEMA_VERSION, toVersion: V70_SCHEMA_VERSION, addedColumns };
  });
}
