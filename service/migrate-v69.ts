// v68 -> v69 ledger incremental DDL contract (v1.4.0 Wave A: unified config parity & action cards).
//
// Single source of truth for the v69 schema additions, shared between incremental migration
// (`applyV69Migration`) and fresh v69 ledger initialization (`service/db.ts`) so both paths
// produce 100% identical tables, columns, defaults, CHECK constraints, and indexes.
//
// Backfills any pre-existing `setting.config_proposals_v1` JSON records losslessly into the
// new `config_proposal` table (mapping all 6 legacy proposal kinds to canonical `action_id`s)
// and deletes the retired setting key inside the same `BEGIN IMMEDIATE` transaction.
import type { DatabaseSync } from 'node:sqlite';
import {
  CONFIG_PARITY_TABLES_AND_INDEXES_DDL,
  V69_NEW_TABLES,
  insertProposalRowSql,
  mapLegacyProposalToRow,
} from './ledger-config-store.ts';
import { migrateInTransaction as inTransaction, migrateReadSchemaVersion as readSchemaVersion } from './migrate-helpers.ts';

export const V68_SCHEMA_VERSION = 68;
export const V69_SCHEMA_VERSION = 69;

export { V69_NEW_TABLES };
export const V69_TABLES_AND_INDEXES_DDL = CONFIG_PARITY_TABLES_AND_INDEXES_DDL;

export interface V69MigrationResult {
  readonly applied: boolean;
  readonly fromVersion: number;
  readonly toVersion: number;
  readonly migratedProposals: number;
}

export function applyV69Migration(db: DatabaseSync, at: string = new Date().toISOString()): V69MigrationResult {
  const initialVersion = readSchemaVersion(db);
  if (initialVersion === undefined) {
    throw new Error('无法执行 v68 → v69 迁移：缺少有效的 setting.schema_version');
  }
  if (initialVersion === V69_SCHEMA_VERSION) {
    return { applied: false, fromVersion: V69_SCHEMA_VERSION, toVersion: V69_SCHEMA_VERSION, migratedProposals: 0 };
  }
  if (initialVersion !== V68_SCHEMA_VERSION) {
    throw new Error(`无法执行 v68 → v69 迁移：当前数据库 schema_version 为 ${initialVersion}，仅支持从 ${V68_SCHEMA_VERSION} 升级`);
  }

  return inTransaction(db, () => {
    const currentVersion = readSchemaVersion(db);
    if (currentVersion === V69_SCHEMA_VERSION) {
      return { applied: false, fromVersion: V69_SCHEMA_VERSION, toVersion: V69_SCHEMA_VERSION, migratedProposals: 0 };
    }
    if (currentVersion !== V68_SCHEMA_VERSION) {
      throw new Error(`无法执行 v68 → v69 迁移：当前数据库 schema_version 为 ${String(currentVersion)}，仅支持从 ${V68_SCHEMA_VERSION} 升级`);
    }

    db.exec(V69_TABLES_AND_INDEXES_DDL);

    let migratedProposals = 0;
    const legacySetting = db
      .prepare("SELECT value_json FROM setting WHERE key = 'config_proposals_v1'")
      .get() as { value_json?: unknown } | undefined;
    if (typeof legacySetting?.value_json === 'string' && legacySetting.value_json.trim() !== '') {
      let parsed: unknown;
      try {
        parsed = JSON.parse(legacySetting.value_json);
      } catch {
        parsed = null;
      }
      if (Array.isArray(parsed)) {
        for (const item of parsed) {
          const mapped = mapLegacyProposalToRow(item, at);
          if (!mapped) continue;
          insertProposalRowSql(db, mapped, true);
          migratedProposals += 1;
        }
      }
    }

    db.prepare("DELETE FROM setting WHERE key = 'config_proposals_v1'").run();
    db.prepare("UPDATE setting SET value_json = ? WHERE key = 'schema_version'")
      .run(JSON.stringify(V69_SCHEMA_VERSION));

    return {
      applied: true,
      fromVersion: V68_SCHEMA_VERSION,
      toVersion: V69_SCHEMA_VERSION,
      migratedProposals,
    };
  });
}
