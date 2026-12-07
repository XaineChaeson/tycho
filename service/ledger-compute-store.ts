import type { DatabaseSync } from 'node:sqlite';
import {
  COMPUTE_INSTANCE_STATES,
  COMPUTE_OP_ACTIONS,
  COMPUTE_OP_STATES,
  ComputePoolError,
  OPEN_COMPUTE_OP_STATES,
  invalidComputeInput,
  isOpenComputeOpState,
  isTerminalComputeOpState,
  requireInstant,
} from '../shared/compute-provider.ts';
import type {
  ComputeInstanceRecord,
  ComputeOperationQuery,
  ComputeOperationRecord,
  ComputePoolStore,
} from './compute-pool.ts';
import { withWriteTransaction } from './ledger-policy-store.ts';

export { withWriteTransaction };

// These lists come only from the closed provider contract, never from a query or a record.
const sqlLiterals = (values: readonly string[]) => values.map(value => `'${value}'`).join(', ');
const openOperation = `state IN (${sqlLiterals(OPEN_COMPUTE_OP_STATES)})`;

export const COMPUTE_POOL_TABLES_AND_INDEXES_DDL = `
CREATE TABLE IF NOT EXISTS compute_instance (
  resource_uid TEXT PRIMARY KEY,
  pool_id TEXT NOT NULL,
  machine_uid TEXT,
  state TEXT NOT NULL CHECK (state IN (${sqlLiterals(COMPUTE_INSTANCE_STATES)})),
  revision INTEGER NOT NULL CHECK (revision >= 0),
  last_idle_at TEXT,
  observed_at TEXT NOT NULL,
  needs_verification INTEGER NOT NULL CHECK (needs_verification IN (0, 1)),
  verification_reason TEXT
) STRICT;
CREATE TABLE IF NOT EXISTS compute_operation (
  id TEXT PRIMARY KEY,
  pool_id TEXT NOT NULL,
  resource_uid TEXT NOT NULL,
  expected_revision INTEGER NOT NULL CHECK (expected_revision >= 0),
  action TEXT NOT NULL CHECK (action IN (${sqlLiterals(COMPUTE_OP_ACTIONS)})),
  state TEXT NOT NULL CHECK (state IN (${sqlLiterals(COMPUTE_OP_STATES)})),
  intent_hash TEXT NOT NULL,
  provider_op_ref TEXT,
  reason TEXT,
  next_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
) STRICT;
CREATE UNIQUE INDEX IF NOT EXISTS idx_compute_operation_open_resource
  ON compute_operation(resource_uid) WHERE ${openOperation};`;

export function ensureComputePoolSchema(db: DatabaseSync): void {
  withWriteTransaction(db, () => db.exec(COMPUTE_POOL_TABLES_AND_INDEXES_DDL));
}

const instanceColumns = `resource_uid AS resourceUid, pool_id AS poolId, machine_uid AS machineUid,
  state, revision, last_idle_at AS lastIdleAt, observed_at AS observedAt,
  needs_verification AS needsVerification, verification_reason AS verificationReason`;
const operationColumns = `id, pool_id AS poolId, resource_uid AS resourceUid,
  expected_revision AS expectedRevision, action, state, intent_hash AS intentHash,
  provider_op_ref AS providerOpRef, reason, next_at AS nextAt, created_at AS createdAt, updated_at AS updatedAt`;

type InstanceRow = Omit<ComputeInstanceRecord, 'needsVerification'> & { needsVerification: number };
const instanceFromRow = (row: InstanceRow): ComputeInstanceRecord =>
  ({ ...row, needsVerification: row.needsVerification === 1 });

function utcInstant(value: string, field: string): string {
  const ms = Date.parse(requireInstant(value, field));
  return new Date(ms).toISOString();
}

function assertSameIntent(saved: ComputeOperationRecord, next: ComputeOperationRecord): void {
  if (saved.intentHash !== next.intentHash || saved.resourceUid !== next.resourceUid
    || saved.poolId !== next.poolId || saved.expectedRevision !== next.expectedRevision || saved.action !== next.action) {
    throw new ComputePoolError('OPERATION_CONFLICT', `operation "${next.id}" is bound to another intent`, { operationId: next.id });
  }
}

export interface LedgerComputePoolStore extends ComputePoolStore {
  writeOperation(record: ComputeOperationRecord): ComputeOperationRecord;
  // Call after the provider returns, with the observation and terminal decision from the engine.
  settleOperation(instance: ComputeInstanceRecord, terminal: ComputeOperationRecord): ComputeOperationRecord;
}

export function createLedgerComputePoolStore(db: DatabaseSync): LedgerComputePoolStore {
  const getInstance = db.prepare(`SELECT ${instanceColumns} FROM compute_instance WHERE resource_uid = ?`);
  const getOperation = db.prepare(`SELECT ${operationColumns} FROM compute_operation WHERE id = ?`);
  const getOpen = db.prepare(`SELECT id FROM compute_operation WHERE resource_uid = ? AND ${openOperation}`);
  const putInstance = db.prepare(`INSERT INTO compute_instance
    (resource_uid, pool_id, machine_uid, state, revision, last_idle_at, observed_at, needs_verification, verification_reason)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(resource_uid) DO UPDATE SET pool_id = excluded.pool_id, machine_uid = excluded.machine_uid,
      state = excluded.state, revision = excluded.revision, last_idle_at = excluded.last_idle_at,
      observed_at = excluded.observed_at, needs_verification = excluded.needs_verification,
      verification_reason = excluded.verification_reason`);
  const putOperation = db.prepare(`INSERT INTO compute_operation
    (id, pool_id, resource_uid, expected_revision, action, state, intent_hash, provider_op_ref, reason, next_at, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET state = excluded.state, provider_op_ref = excluded.provider_op_ref,
      reason = excluded.reason, next_at = excluded.next_at, updated_at = excluded.updated_at
    RETURNING ${operationColumns}`);

  function readInstance(uid: string): ComputeInstanceRecord | null {
    const row = getInstance.get(uid) as InstanceRow | undefined;
    return row ? instanceFromRow(row) : null;
  }
  function readOperation(id: string): ComputeOperationRecord | null {
    const row = getOperation.get(id) as unknown as ComputeOperationRecord | undefined;
    return row ? { ...row } : null;
  }
  function writeInstance(r: ComputeInstanceRecord): void {
    putInstance.run(r.resourceUid, r.poolId, r.machineUid, r.state, r.revision,
      r.lastIdleAt == null ? null : utcInstant(r.lastIdleAt, 'lastIdleAt'), utcInstant(r.observedAt, 'observedAt'),
      Number(r.needsVerification), r.verificationReason ?? null);
  }
  function persistOperation(r: ComputeOperationRecord): ComputeOperationRecord {
    const row = putOperation.get(r.id, r.poolId, r.resourceUid, r.expectedRevision, r.action, r.state,
      r.intentHash, r.providerOpRef ?? null, r.reason ?? null, r.nextAt == null ? null : utcInstant(r.nextAt, 'nextAt'),
      utcInstant(r.createdAt, 'createdAt'), utcInstant(r.updatedAt, 'updatedAt')) as unknown as ComputeOperationRecord;
    return { ...row };
  }

  return {
    readInstance,
    readOperation,
    writeInstance,
    listInstances(poolId) {
      const rows = poolId === undefined
        ? db.prepare(`SELECT ${instanceColumns} FROM compute_instance`).all()
        : db.prepare(`SELECT ${instanceColumns} FROM compute_instance WHERE pool_id = ?`).all(poolId);
      // The reference port orders opaque Unicode ids with localeCompare, unlike SQLite BINARY/NOCASE.
      return (rows as InstanceRow[]).map(instanceFromRow)
        .sort((a, b) => a.poolId.localeCompare(b.poolId) || a.resourceUid.localeCompare(b.resourceUid));
    },
    listOperations(query: ComputeOperationQuery = {}) {
      const predicates: string[] = [];
      const params: string[] = [];
      if (query.poolId !== undefined) {
        predicates.push('pool_id = ?');
        params.push(query.poolId);
      }
      if (query.resourceUid !== undefined) {
        predicates.push('resource_uid = ?');
        params.push(query.resourceUid);
      }
      if (query.openOnly) predicates.push(openOperation);
      const where = predicates.length ? ` WHERE ${predicates.join(' AND ')}` : '';
      const rows = db.prepare(`SELECT ${operationColumns} FROM compute_operation${where}`).all(...params);
      return (rows as unknown as ComputeOperationRecord[]).map(row => ({ ...row }))
        .sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id));
    },
    writeOperation(record) {
      return withWriteTransaction(db, () => {
        const saved = readOperation(record.id);
        if (saved) {
          assertSameIntent(saved, record);
          // Replaying the original request must never rewind an acknowledgement or a final result.
          if (record.state === 'queued' || isTerminalComputeOpState(saved.state)) return saved;
        } else if (isOpenComputeOpState(record.state)) {
          const open = getOpen.get(record.resourceUid);
          if (open) throw new ComputePoolError('OPERATION_IN_FLIGHT', 'resource already has an unresolved operation',
            { resourceUid: record.resourceUid, operationId: open.id });
        }
        return persistOperation(record);
      });
    },
    settleOperation(instance, terminal) {
      return withWriteTransaction(db, () => {
        if (!isTerminalComputeOpState(terminal.state) || terminal.resourceUid !== instance.resourceUid
          || terminal.poolId !== instance.poolId) {
          throw invalidComputeInput('settlement requires a terminal operation for the supplied instance');
        }
        const saved = readOperation(terminal.id);
        if (!saved) throw new ComputePoolError('RESOURCE_NOT_FOUND', 'compute operation is missing', { operationId: terminal.id });
        assertSameIntent(saved, terminal);
        if (isTerminalComputeOpState(saved.state)) return saved;

        // Compare under the same write lock as both writes. A failed operation write rolls back the observation.
        const current = readInstance(saved.resourceUid);
        if (!current) throw new ComputePoolError('RESOURCE_NOT_FOUND', 'compute instance is missing', { resourceUid: saved.resourceUid });
        if (current.poolId !== saved.poolId) throw invalidComputeInput('compute instance belongs to another pool');
        if (current.revision !== saved.expectedRevision) {
          throw new ComputePoolError('REVISION_CONFLICT', 'compute instance revision changed', {
            resourceUid: current.resourceUid, expectedRevision: saved.expectedRevision, actualRevision: current.revision,
          });
        }
        if (instance.revision !== current.revision + Number(instance.state !== current.state)) {
          throw invalidComputeInput('a state change must advance the instance revision exactly once');
        }
        writeInstance(instance);
        return persistOperation(terminal);
      });
    },
  };
}
