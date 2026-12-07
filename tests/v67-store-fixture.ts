// Lightweight v67 SQLite ledger fixture shared by Wave 2E-0 schema contract tests and the parallel
// Wave 2E-2a / 2E-2b / 2E-2c ledger-backed store suites. Initializes a real v66 schema from the
// frozen `tests/fixtures/ledger/schema-v66.sql` snapshot and upgrades it in-place with
// `applyV67Migration`.
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { applyV67Migration, type V67MigrationResult } from '../service/migrate-v67.ts';

export const SCHEMA_V66_URL = new URL('./fixtures/ledger/schema-v66.sql', import.meta.url);
export const DEFAULT_FIXTURE_NOW = '2026-12-07T00:00:00.000Z';

let cachedSchemaV66Sql: string | undefined;

export function readSchemaV66Sql(): string {
  cachedSchemaV66Sql ??= readFileSync(SCHEMA_V66_URL, 'utf8');
  return cachedSchemaV66Sql;
}

export interface V67StoreFixtureOptions {
  readonly mode?: 'memory' | 'file';
  readonly now?: string;
  readonly foreignKeys?: boolean;
  readonly seedV66?: (db: DatabaseSync) => void;
  readonly seed?: (db: DatabaseSync) => void;
}

export interface V67StoreFixture {
  readonly db: DatabaseSync;
  readonly path: string;
  readonly dir: string | null;
  readonly migration: V67MigrationResult;
  close(): void;
  [Symbol.dispose](): void;
}

export function createV67StoreFixture(options: V67StoreFixtureOptions = {}): V67StoreFixture {
  const mode = options.mode ?? 'memory';
  const dir = mode === 'file' ? mkdtempSync(join(tmpdir(), 'tycho-v67-store-')) : null;
  const path = dir === null ? ':memory:' : join(dir, 'ledger.db');
  const db = new DatabaseSync(path);
  let closed = false;

  const cleanup = (): void => {
    if (closed) return;
    closed = true;
    try {
      if (db.isOpen) db.close();
    } finally {
      if (dir !== null) {
        rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
      }
    }
  };

  try {
    if (options.foreignKeys !== false) db.exec('PRAGMA foreign_keys = ON');
    db.exec(readSchemaV66Sql());
    options.seedV66?.(db);
    const migration = applyV67Migration(db, options.now ?? DEFAULT_FIXTURE_NOW);
    options.seed?.(db);
    return {
      db,
      path,
      dir,
      migration,
      close: cleanup,
      [Symbol.dispose]: cleanup,
    };
  } catch (err) {
    cleanup();
    throw err;
  }
}
