// The pool lifecycle as the ledger applies it (v1.4.0 Wave B5): one remote instance's
// registration, what the provider last confirmed about it, and when its history may be cleared.
//
// Split out of `ledger.ts` the way `machine-endings.ts` is: the SQL and the shapes are unchanged,
// the monolith keeps its ratchet, and this file is the one place a machine's remote facts are
// written. Nothing here reads a secret or calls a provider: the judgment table lives in
// `service/pool-lifecycle-reconcile.ts`, the guards for the cleanup in `service/machine-retention.ts`,
// and this module only reads and writes the ledger rows those two decide about.
import type { ComputeProvider, RemoteInstanceState } from '../shared/compute-provider.ts';
import { TERMINAL_COMPUTE_OP_STATES } from '../shared/compute-provider.ts';
import type { NodeTransport } from '../shared/node-pools.ts';
import { machineConfig } from '../runner/snapshot.ts';
import { nowIso, writeChange, type Ctx, type Db } from './db.ts';
import { InputError } from './errors.ts';
import type { MachineRecord } from './ledger.ts';
import type { MachineLeftReason } from '../runner/snapshot.ts';
import { dueHistoricalPoolMachines } from './machine-retention.ts';
import {
  reconcilePoolInstances as reconcilePoolInstancesOf,
  type PoolInstanceObservation,
  type PoolInstanceOccupancy,
  type PoolInstanceRef,
} from './pool-lifecycle-reconcile.ts';
import { isRemoteInstanceState } from '../shared/compute-provider.ts';

// The actor every fact of this module is written under: the reconciliation, not a person.
export const POOL_RECONCILE_ACTOR = 'reconcile';
const RECONCILE_CTX: Ctx = { actor: POOL_RECONCILE_ACTOR };
// The retention pass is housekeeping, not someone acting: its rows say `service`.
const SERVICE_CTX: Ctx = { actor: 'service' };

export interface PoolLifecycleStoreDeps {
  readonly write: <T>(fn: () => T) => T;
  readonly clock: () => number;
  // The period in force now, read in the transaction that applies it (`retention.poolHistoryDays`;
  // 0 keeps every registration).
  readonly poolHistoryDays: () => number;
  readonly currentMachine: (id: string) => MachineRecord | undefined;
  readonly endRegistration: (machine: MachineRecord, reason: MachineLeftReason, ctx: Ctx) => void;
  readonly forgetMachineInProjects: (machine: MachineRecord, uid: string, ctx: Ctx) => void;
  readonly pruneMachineSkillBindings: (machineId: string) => void;
  readonly unfinishedTasksOnMachine: (machineId: string) => readonly unknown[];
  readonly providerFor: (poolId: string) => ComputeProvider | null;
  readonly supersededByUid: () => ReadonlyMap<string, unknown>;
}

// What a pool enrollment needs to continue the registration an instance already has.
export interface PoolInstanceRenewal {
  readonly poolId: string;
  // Set in practice: only an enrollment that names an instance renews a registration.
  readonly externalId: string | null;
  readonly machineId: string;
  readonly host: string;
  readonly uid: string;
  readonly nodeId: string;
  readonly tokenHash: string;
  readonly platform: string;
  readonly ephemeral: boolean;
  readonly labels: readonly string[];
  readonly transport: NodeTransport;
  readonly bridgeHost: string | null;
  readonly at: string;
}

export function createPoolLifecycleStore(db: Db, deps: PoolLifecycleStoreDeps) {
  // What is still open on one machine, in the words the destroy gate uses. `null` when it cannot
  // be told (a closed ledger, a machine that is already gone): the reconciler treats that as
  // blocked, never as clear.
  function occupancyOf(machineId: string): PoolInstanceOccupancy | null {
    if (!db.isOpen) return null;
    const machine = deps.currentMachine(machineId);
    if (!machine) return null;
    const rounds = db.get<{ active: number; unverified: number }>(
      `SELECT coalesce(sum(state != 'ended'), 0) AS active,
              coalesce(sum(state = 'ended' AND exit_kind = 'lost' AND (
                capture_result_json IS NULL
                OR NOT json_valid(capture_result_json)
                OR COALESCE(json_extract(capture_result_json, '$.disposition'), '') NOT IN ('adopted', 'not_adopted')
              )), 0) AS unverified
       FROM run WHERE machine_id = ?`,
      machineId,
    )!;
    return {
      activeRuns: rounds.active,
      unverifiedRounds: rounds.unverified,
      unfinishedTasks: deps.unfinishedTasksOnMachine(machineId).length,
      openOperations: db.get<{ n: number }>(
        `SELECT COUNT(*) AS n FROM compute_operation o
         JOIN compute_instance i ON i.resource_uid = o.resource_uid
         WHERE i.machine_uid = ? AND o.state IN ('queued', 'pending', 'unknown')`,
        machine.uid,
      )?.n ?? 0,
    };
  }

  // One machine's remote observation, in its own transaction. The moment and what the provider
  // said are always written; `destroyed_at` only when the reconciler's judgment said the ledger
  // may say the instance is gone — and then the same ending `confirmMachineDestroyed` writes,
  // with `actor = 'reconcile'` and the reason on the audit.
  function noteObservation(observation: PoolInstanceObservation): void {
    deps.write(() => {
      const machine = deps.currentMachine(observation.machineId);
      if (!machine) return;
      const at = nowIso();
      db.run(
        `UPDATE machine SET last_remote_confirmed_at = COALESCE(?, last_remote_confirmed_at),
           last_remote_state = ?, updated_at = ? WHERE id = ?`,
        observation.confirmedAt,
        observation.remoteState,
        at,
        machine.id,
      );
      if (!observation.destroy || machine.destroyedAt !== undefined) return;
      db.run('UPDATE machine SET destroyed_at = ?, destroyed_by = ?, updated_at = ? WHERE id = ?', at, POOL_RECONCILE_ACTOR, at, machine.id);
      writeChange(db, 'machine.destroyed', RECONCILE_CTX, {}, {
        machine_id: machine.id,
        at,
        by: POOL_RECONCILE_ACTOR,
        reason: 'remote_confirmed_gone',
      });
      const active = db.get<{ active: number }>(
        `SELECT coalesce(sum(state != 'ended'), 0) AS active FROM run WHERE machine_id = ?`,
        machine.id,
      )!.active;
      if (machine.leftAt === undefined && active === 0) deps.endRegistration(deps.currentMachine(machine.id)!, 'destroyed', RECONCILE_CTX);
    });
  }

  const port = {
    listPoolInstances(poolId: string): PoolInstanceRef[] {
      return db.all<{ id: string; uid: string; external_id: string | null }>(
        `SELECT id, uid, external_id FROM machine
         WHERE pool_id = ? AND destroyed_at IS NULL
         ORDER BY rowid`,
        poolId,
      ).map((row) => ({ machineId: row.id, machineUid: row.uid, externalId: row.external_id }));
    },
    providerFor: (poolId: string) => deps.providerFor(poolId),
    occupancy: (machineId: string) => occupancyOf(machineId),
    now: () => deps.clock(),
    noteObservation: (observation: PoolInstanceObservation) => noteObservation(observation),
  };

  return {
    // The registration this pool already holds for one remote instance, or undefined. The pair
    // `(pool_id, external_id)` is the instance's identity (ledger v71), and a node enrolling again
    // continues this row instead of adding another one named after it.
    registrationOfInstance(poolId: string, externalId: string): { id: string; uid: string } | undefined {
      return db.get<{ id: string; uid: string }>(
        'SELECT id, uid FROM machine WHERE pool_id = ? AND external_id = ? ORDER BY rowid DESC LIMIT 1',
        poolId,
        externalId,
      );
    },

    // The same remote instance enrolling again: its registration is this row, so it is renewed
    // rather than joined a second time. A new `uid` is what makes it a registration of its own
    // (the endings recorded against the old one — kept, superseded — belong to the enrollment that
    // ended, not to this one); the id, and therefore the readable name the owner has been reading,
    // stays. Its rounds keep running their course on this row, and the older client's token dies
    // with this write.
    renewRegistration(renewal: PoolInstanceRenewal, ctx: Ctx): void {
      db.run(
        `UPDATE machine SET uid = ?, updated_at = ?, host = ?, node_id = ?, token_hash = ?, platform = ?,
           joined_at = ?, last_seen_at = NULL, labels_json = ?, external_id = ?, transport = ?, bridge_host = ?,
           drain_at = NULL, evidence_at = NULL, left_at = NULL, left_reason = NULL, destroyed_at = NULL, destroyed_by = NULL
         WHERE id = ?`,
        renewal.uid, renewal.at, renewal.host, renewal.nodeId, renewal.tokenHash, renewal.platform, renewal.at,
        renewal.labels.length > 0 ? JSON.stringify(renewal.labels) : null, renewal.externalId, renewal.transport,
        renewal.bridgeHost, renewal.machineId,
      );
      writeChange(db, 'machine.join_pool', ctx, {}, {
        machine_id: renewal.machineId,
        machine_uid: renewal.uid,
        pool_id: renewal.poolId,
        host: renewal.host,
        platform: renewal.platform,
        ephemeral: renewal.ephemeral,
        labels: renewal.labels,
        renewed: true,
        ...(renewal.externalId === null ? {} : { external_id: renewal.externalId }),
        transport: renewal.transport,
      });
    },

    // Every other registration that names this instance is this one enrolling anew, not a sibling
    // still worth a look. They are folded before the insert — one instance has one live
    // registration, and the partial unique index of ledger v71 says so — and recorded as
    // superseded in the same transaction, so the machines page can fold them without either
    // calling a ghost live or confusing it with one that was destroyed or deliberately kept. A
    // live one is folded as well, unless a round is still running on it, which is refused instead:
    // folding that row would hide the round's output. A row already left keeps its own audit; a row
    // whose round is still running is never called replaced. Non-pool machines have no `pool_id`
    // and can never match, so their safety rules are untouched.
    foldOtherRegistrationsOfInstance(
      input: { poolId: string; externalId: string; machineId: string; at: string },
      ctx: Ctx,
    ): void {
      const others = db.all<{ id: string; uid: string; left_at: string | null; active: number }>(
        `SELECT machine.id, machine.uid, machine.left_at,
                (SELECT count(*) FROM run WHERE run.machine_id = machine.id AND run.state != 'ended') AS active
         FROM machine
         WHERE machine.pool_id = ? AND machine.external_id = ? AND machine.id != ?
         ORDER BY machine.rowid`,
        input.poolId,
        input.externalId,
        input.machineId,
      );
      const busy = others.find((row) => row.left_at === null && row.active > 0);
      if (busy) {
        throw new InputError(
          `算力池 ${input.poolId} 的同一个外部实例 ${input.externalId} 上还有没结束的轮次（${busy.id}）：等它结束，或先处理那个节点`,
        );
      }
      const already = deps.supersededByUid();
      for (const row of others) {
        if (row.left_at === null) db.run('UPDATE machine SET left_at = ?, updated_at = ? WHERE id = ?', input.at, input.at, row.id);
        if (row.active > 0 || already.has(row.uid)) continue;
        writeChange(db, 'machine.external_superseded', ctx, {}, {
          machine_id: row.id,
          machine_uid: row.uid,
          at: input.at,
          by: input.machineId,
        });
      }
    },

    // What the pool provider last confirmed about each pool machine's remote instance, narrow and
    // indexed: what the state poll carries so a page can say "the provider last saw this instance
    // at ..." without reading a single machine. Only machines a pass has asked about are here; one
    // never asked has no answer, which is not the same as `unknown`.
    poolRemoteInstances(): { machine_id: string; pool_id: string; external_id: string | null; state: RemoteInstanceState; confirmed_at: string | null }[] {
      return db.all<{ machine_id: string; pool_id: string; external_id: string | null; state: string; confirmed_at: string | null }>(
        `SELECT id AS machine_id, pool_id, external_id, last_remote_state AS state, last_remote_confirmed_at AS confirmed_at
         FROM machine
         WHERE pool_id IS NOT NULL AND last_remote_state IS NOT NULL
         ORDER BY rowid`,
      ).filter((row) => isRemoteInstanceState(row.state))
        .map((row) => ({ ...row, state: row.state as RemoteInstanceState }));
    },

    // The pool-node registrations whose history has run out: a retirement, a replacement, or a
    // confirmed destruction older than `retention.poolHistoryDays`, with nothing still open on it.
    // The four guards are `service/machine-retention.ts`'s; this method applies them, reads the
    // period in force itself (the ledger applies its own policy in the transaction that applies
    // it), and takes the row out together with what was that row's own: its machine logins and
    // their learned state, its refusals, its place in a project's machine list and the skill
    // bindings that named it. Rounds, tasks and the change rows that told its story are not
    // touched — a removed registration is not a forgotten one.
    dropPoolMachineHistory(now: Date = new Date()): { machine_id: string; pool_id: string; ended_at: string; days: number }[] {
      return deps.write(() => {
        const days = deps.poolHistoryDays();
        const removed: { machine_id: string; pool_id: string; ended_at: string; days: number }[] = [];
        for (const row of dueHistoricalPoolMachines(db, now, days)) {
          const machine = deps.currentMachine(row.id);
          if (!machine) continue;
          deps.forgetMachineInProjects(machine, row.uid, SERVICE_CTX);
          for (const login of db.all<{ id: string; machine_id: string; executor: string }>(
            'SELECT id, machine_id, executor FROM machine_login WHERE machine_id = ?', row.id,
          )) {
            db.run('DELETE FROM login_state WHERE id = ?', login.id);
            writeChange(db, 'machine_login.delete', SERVICE_CTX, {}, {
              login_id: login.id,
              login_name: `${login.machine_id}/${login.executor}`,
              machine_id: row.id,
            });
          }
          db.run('DELETE FROM machine_login WHERE machine_id = ?', row.id);
          db.run('DELETE FROM machine_login_refusal WHERE machine_uid = ?', row.uid);
          db.run('DELETE FROM machine WHERE id = ?', row.id);
          deps.pruneMachineSkillBindings(row.id);
          writeChange(db, 'machine.delete', SERVICE_CTX, {}, {
            machine_id: row.id,
            machine: machineConfig(machine),
            reason: 'pool_history_retention',
            pool_id: row.pool_id,
            external_id: row.external_id,
            ended_at: row.ended_at,
            days,
          });
          removed.push({ machine_id: row.id, pool_id: row.pool_id, ended_at: row.ended_at, days });
        }
        return removed;
      });
    },

    // The compute ledger is bookkeeping, not audit history: a terminal operation that ended before
    // the period in force, and an instance the provider confirmed destroyed with no operation left
    // naming it, are cleared. The same period decides both (a period of 0 keeps them), read inside
    // the transaction that applies it. Runs, tasks, changes and usage are never touched here — the
    // story of a round is not in these two tables.
    dropComputeHistory(now: Date = new Date()): { operations: number; instances: number; days: number } {
      return deps.write(() => {
        const days = deps.poolHistoryDays();
        if (!Number.isFinite(days) || days <= 0) return { operations: 0, instances: 0, days };
        const cutoff = new Date(now.getTime() - days * 86_400_000).toISOString();
        const terminal = TERMINAL_COMPUTE_OP_STATES.map(state => `'${state}'`).join(', ');
        const operations = db.all<{ id: string }>(
          `SELECT id FROM compute_operation WHERE state IN (${terminal}) AND updated_at <= ?`, cutoff,
        );
        for (const operation of operations) db.run('DELETE FROM compute_operation WHERE id = ?', operation.id);
        const instances = db.all<{ resource_uid: string }>(
          `SELECT i.resource_uid FROM compute_instance i
           WHERE i.state = 'destroyed' AND i.observed_at <= ?
             AND NOT EXISTS (SELECT 1 FROM compute_operation o WHERE o.resource_uid = i.resource_uid)`, cutoff,
        );
        for (const instance of instances) db.run('DELETE FROM compute_instance WHERE resource_uid = ?', instance.resource_uid);
        return { operations: operations.length, instances: instances.length, days };
      });
    },

    reconcilePoolInstances(input: { poolId: string; signal?: AbortSignal }): Promise<PoolInstanceObservation[]> {
      return reconcilePoolInstancesOf({ port, poolId: input.poolId, ...(input.signal ? { signal: input.signal } : {}) });
    },
  };
}

export type PoolLifecycleStore = ReturnType<typeof createPoolLifecycleStore>;
