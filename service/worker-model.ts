import { createHash } from 'node:crypto';
import { matchesTaskPin } from './task-machine-pin.ts';
import { ADAPTERS } from '../adapters/all.ts';
import { tooOld, versionOf } from '../adapters/version.ts';
import { machineAllowed, type Login, type Machine } from '../runner/snapshot.ts';
import type { RouterModel, WorkerInputKind, WorkerPendingRound } from '../shared/router-model.ts';
import type { Executors } from '../adapters/types.ts';
import { resolveTier } from '../shared/tiers.ts';
import { parseTaskPrefer, type TaskRouteEntry } from '../shared/tasks.ts';
import { type Db } from './db.ts';
import { InputError, ModelConflict } from './errors.ts';
import type { Reported } from './executor-status.ts';
import { ulid } from './ids.ts';
import type { Ctx, Ledger, TaskRow } from './ledger.ts';
import { parseSelection } from './router-model-store.ts';
import { prepareRoute, type CatalogFor } from './task-route.ts';
import { matchesLabels } from '../shared/node-pools.ts';
import { poolAllowedForProject } from './node-pools.ts';
import { inForce } from './settings.ts';
import {
  createWorkerModelStorage,
  EMPTY_PENDING_ROUND,
  parseModelJson,
  parseStoredPendingRound,
  queuedInputRecordsFromRows,
  sameWorkerModel,
  taskModelFromRow,
  type QueuedInputRecord,
  type StoredPendingRound,
  type TaskEmptyReturnState,
} from './worker-model-storage.ts';

// Called only from the accepting ledger transaction. An omitted choice remains the default.
export function insertQueuedInputWithModel(
  db: Db,
  kind: WorkerInputKind,
  id: string,
  at: string,
  taskId: string,
  text: string,
  actor: string,
  messageId: string | null,
): void {
  db.run(
    `INSERT INTO input (id,created_at,task_id,text,actor,message_id,state,kind,worker_model_json)
     VALUES (?,?,?,?,?,?,'queued',?,(SELECT model_selection_json FROM task WHERE id=?))`,
    id, at, taskId, text, actor, messageId, kind, taskId,
  );
}

export interface WorkerModelWriteOptions {
  expectedModelVersion?: number;
  modelSelection?: unknown;
  overrideQueuedInputs?: boolean;
}

export interface InsertQueuedInputArgs {
  id?: string;
  createdAt?: string;
  taskId: string;
  text: string;
  actor: string;
  messageId?: string | null;
  kind: WorkerInputKind;
  expectedModelVersion?: number;
  modelSelection?: unknown;
}

export interface ResolvedWorkerBatch {
  inputs: { id: string; text: string }[];
  selection: RouterModel | null;
  source: WorkerPendingRound['source'];
  locked: boolean;
}

export interface WorkerBatchFingerprint {
  inputIdsHash: string;
  selectionHash: string;
}

function validateWorkerSelection(raw: unknown): RouterModel | null {
  const selection = parseSelection(raw);
  if (selection && (!selection.executor || !selection.model)) {
    throw new InputError('请同时选择执行器和模型');
  }
  return selection;
}

function hashCanonical(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

function takeSameModelPrefix(rows: readonly QueuedInputRecord[], target: RouterModel | null): { id: string; text: string }[] {
  const inputs: { id: string; text: string }[] = [];
  for (const row of rows) {
    if (!sameWorkerModel(row.worker_model, target)) break;
    inputs.push({ id: row.id, text: row.text });
  }
  return inputs;
}

function takeAnchoredBatch(rows: readonly QueuedInputRecord[], anchorIdx: number): { id: string; text: string }[] {
  const head = rows[anchorIdx]!;
  const inputs: { id: string; text: string }[] = [{ id: head.id, text: head.text }];
  for (const row of rows) {
    if (row.id === head.id) continue;
    if (sameWorkerModel(row.worker_model, head.worker_model)) {
      inputs.push({ id: row.id, text: row.text });
    }
  }
  return inputs;
}

// Single-source batch resolution shared by live dispatch/storage reads and zero-SQL `taskPage` projections.
export function resolveWorkerBatchFromState(
  rows: readonly QueuedInputRecord[],
  roundState: StoredPendingRound,
): ResolvedWorkerBatch {
  // S-03: Approval answers lead the unblocking round atomically so the worker always receives
  // the decision first, merging only other queued inputs with the same frozen model.
  const approvalIdx = rows.findIndex((item) => item.kind === 'approval');
  if (approvalIdx >= 0) {
    const head = rows[approvalIdx]!;
    return {
      inputs: takeAnchoredBatch(rows, approvalIdx),
      selection: head.worker_model,
      source: 'approval',
      locked: true,
    };
  }

  // S-01 / §2.3: An override queued behind a different-model followup also anchors the next round.
  const overrideIdx = rows.findIndex((item) => item.kind === 'override');
  if (overrideIdx > 0) {
    const head = rows[overrideIdx]!;
    return {
      inputs: takeAnchoredBatch(rows, overrideIdx),
      selection: head.worker_model,
      source: 'input',
      locked: true,
    };
  }

  const pending = roundState.pending;
  if (pending && (rows.length === 0 || pending.strict)) {
    const inputs = takeSameModelPrefix(rows, pending.selection);
    return {
      inputs,
      selection: pending.selection,
      source: inputs.length > 0 && pending.source !== 'retry' ? 'input' : pending.source,
      locked: pending.strict,
    };
  }

  if (rows.length > 0) {
    const selection = rows[0]!.worker_model;
    return {
      inputs: takeSameModelPrefix(rows, selection),
      selection,
      source: 'input',
      locked: true,
    };
  }

  return { inputs: [], selection: null, source: 'queue', locked: false };
}

export interface TaskModelSnapshot {
  worker_model: RouterModel | null;
  worker_model_version: number;
  queued_round: WorkerPendingRound | null;
  queued_meta: Map<string, { worker_model: RouterModel | null; kind: WorkerInputKind }>;
}

export function workerModelStore(db: Db, write: <T>(fn: () => T) => T) {
  const storage = createWorkerModelStorage(db);

  function workerModel(task: string): RouterModel | null {
    return storage.readTaskModel(task).selection;
  }

  function workerModelVersion(task: string): number {
    return storage.readTaskModel(task).version;
  }

  function assertModelVersion(task: string, expectedVersion: number | undefined): void {
    if (expectedVersion === undefined) return;
    if (!Number.isInteger(expectedVersion) || expectedVersion < 0) {
      throw new InputError('expected_model_version 必须是非负整数');
    }
    const current = storage.readTaskModel(task).version;
    if (expectedVersion !== current) {
      throw new ModelConflict('MODEL_SELECTION_STALE', '任务模型选择已变更，请刷新后再提交', {
        expected_version: expectedVersion,
        current_version: current,
      });
    }
  }

  function runWorkerModel(task: string, runId: string | null): RouterModel | null {
    const row = runId
      ? db.get<{ model: string | null }>("SELECT json_extract(snapshot_json, '$.worker_model') AS model FROM run WHERE id = ?", runId)
      : db.get<{ model: string | null }>("SELECT json_extract(snapshot_json, '$.worker_model') AS model FROM run WHERE task_id = ? ORDER BY rowid DESC LIMIT 1", task);
    return parseModelJson(row?.model);
  }

  function setSelectionInTx(task: string, selection: RouterModel | null, ctx: Ctx, expectedVersion?: number): number {
    const row = db.get<{ project_id: string | null }>('SELECT project_id FROM task WHERE id = ?', task);
    if (!row || (row.project_id && !db.mayWriteProject(row.project_id))) throw new InputError('任务不可用');
    assertModelVersion(task, expectedVersion);
    const current = storage.readTaskModel(task);
    if (sameWorkerModel(current.selection, selection)) return current.version;
    const nextVersion = current.version + 1;
    storage.writeTaskModel(task, selection, nextVersion, ctx);
    return nextVersion;
  }

  function insertQueuedInput(args: InsertQueuedInputArgs): { id: string; selection: RouterModel | null } {
    assertModelVersion(args.taskId, args.expectedModelVersion);
    const selection = args.modelSelection !== undefined
      ? validateWorkerSelection(args.modelSelection)
      : storage.readTaskModel(args.taskId).selection;
    const id = args.id ?? ulid();
    const createdAt = args.createdAt ?? new Date().toISOString();
    storage.insertInput({
      id,
      createdAt,
      taskId: args.taskId,
      text: args.text,
      actor: args.actor,
      messageId: args.messageId ?? null,
      kind: args.kind,
      workerModel: selection,
    });
    return { id, selection };
  }

  function startUnattachedRound(
    taskId: string,
    source: 'queue' | 'resume',
    ctx: Ctx,
    opts?: WorkerModelWriteOptions,
  ): RouterModel | null {
    assertModelVersion(taskId, opts?.expectedModelVersion);
    const queued = storage.readQueuedInputs(taskId);
    if (opts?.modelSelection !== undefined) {
      const explicit = validateWorkerSelection(opts.modelSelection);
      const hasConflict = queued.length > 0 && queued.some((item) => !sameWorkerModel(item.worker_model, explicit));
      if (hasConflict) {
        if (!opts.overrideQueuedInputs) {
          throw new ModelConflict('MODEL_BATCH_CONFLICT', '已有待发输入锁定了其他模型，请明确选择按原输入执行或覆盖待发输入', {
            head_selection: queued[0]!.worker_model,
            requested_selection: explicit,
          });
        }
        storage.rebindQueuedInputs(taskId, queued.map((item) => item.id), explicit);
      }
      setSelectionInTx(taskId, explicit, ctx);
      if (queued.length === 0) {
        storage.writePendingRound(taskId, {
          pending: { source, selection: explicit, strict: explicit !== null },
          return_state_when_empty: null,
        });
      } else {
        storage.writePendingRound(taskId, EMPTY_PENDING_ROUND);
      }
      return explicit;
    }
    const current = storage.readTaskModel(taskId).selection;
    if (queued.length === 0) {
      storage.writePendingRound(taskId, {
        pending: { source, selection: current, strict: current !== null },
        return_state_when_empty: null,
      });
    } else {
      // Pre-existing frozen queued inputs govern instead of injecting an empty round ahead of them.
      storage.writePendingRound(taskId, EMPTY_PENDING_ROUND);
    }
    return current;
  }

  function resolveBatch(task: string): ResolvedWorkerBatch {
    return resolveWorkerBatchFromState(storage.readQueuedInputs(task), storage.readPendingRound(task));
  }

  function workerSelection(task: string): RouterModel | null {
    return resolveBatch(task).selection;
  }

  function workerBatch(task: string): { inputs: { id: string; text: string }[]; selection: RouterModel | null } {
    const { inputs, selection } = resolveBatch(task);
    return { inputs, selection };
  }

  function workerPendingRound(task: string): WorkerPendingRound {
    const { inputs, selection, source, locked } = resolveBatch(task);
    return { selection, input_count: inputs.length, source, locked };
  }

  function workerBatchFingerprint(task: string): WorkerBatchFingerprint {
    const { inputs, selection } = resolveBatch(task);
    return {
      inputIdsHash: hashCanonical(inputs.map((item) => item.id)),
      selectionHash: hashCanonical(selection ?? null),
    };
  }

  function queuedInputModels(task: string): Map<string, RouterModel | null> {
    return new Map(storage.readQueuedInputs(task).map((row) => [row.id, row.worker_model]));
  }

  function queuedInputMeta(task: string): Map<string, { worker_model: RouterModel | null; kind: WorkerInputKind }> {
    return new Map(storage.readQueuedInputs(task).map((row) => [row.id, { worker_model: row.worker_model, kind: row.kind }]));
  }

  // Projects `worker_model`, CAS `worker_model_version`, `queued_round`, and queued-input metadata
  // directly from already-loaded v72 `task` and `listInputs` rows, falling back to storage queries
  // when running against a v71 bridge or a partial test row.
  function taskModelSnapshot(
    task: Pick<TaskRow, 'id' | 'state'> & {
      model_selection_json?: string | null;
      model_selection_version?: number;
      pending_round_json?: string | null;
    },
    rawInputs: readonly { id: string; text: string; state: string; kind?: string | null; worker_model_json?: string | null }[],
  ): TaskModelSnapshot {
    const canProjectFromRows = storage.mode === 'v72_columns'
      && Object.hasOwn(task, 'model_selection_json')
      && Object.hasOwn(task, 'model_selection_version')
      && Object.hasOwn(task, 'pending_round_json')
      && rawInputs.every((row) => row.state !== 'queued' || Object.hasOwn(row, 'worker_model_json'));
    if (canProjectFromRows) {
      const modelState = taskModelFromRow(task);
      const queuedRecords = queuedInputRecordsFromRows(rawInputs);
      const queuedMeta = new Map(
        queuedRecords.map((row) => [row.id, { worker_model: row.worker_model, kind: row.kind }]),
      );
      const queuedRound = task.state === 'queued'
        ? (() => {
            const { inputs, selection, source, locked } = resolveWorkerBatchFromState(
              queuedRecords,
              parseStoredPendingRound(task.pending_round_json),
            );
            return { selection, input_count: inputs.length, source, locked };
          })()
        : null;
      return {
        worker_model: modelState.selection,
        worker_model_version: modelState.version,
        queued_round: queuedRound,
        queued_meta: queuedMeta,
      };
    }
    const modelState = storage.readTaskModel(task.id);
    const hasQueued = rawInputs.some((row) => row.state === 'queued');
    return {
      worker_model: modelState.selection,
      worker_model_version: modelState.version,
      queued_round: task.state === 'queued' ? workerPendingRound(task.id) : null,
      queued_meta: hasQueued ? queuedInputMeta(task.id) : new Map(),
    };
  }

  function onTaskQueued(taskId: string, ctx: Ctx, opts?: WorkerModelWriteOptions): RouterModel | null {
    return startUnattachedRound(taskId, 'queue', ctx, opts);
  }

  function onTaskResumed(taskId: string, ctx: Ctx, opts?: WorkerModelWriteOptions): RouterModel | null {
    return startUnattachedRound(taskId, 'resume', ctx, opts);
  }

  function onTaskRetried(taskId: string, runId: string | null): RouterModel | null {
    const selection = runWorkerModel(taskId, runId);
    storage.writePendingRound(taskId, {
      pending: { source: 'retry', selection, strict: true },
      return_state_when_empty: null,
    });
    return selection;
  }

  function onInputEntryQueued(taskId: string, returnStateWhenEmpty: TaskEmptyReturnState): void {
    storage.writePendingRound(taskId, {
      pending: null,
      return_state_when_empty: returnStateWhenEmpty,
    });
  }

  function onTaskLeftQueue(taskId: string): void {
    storage.writePendingRound(taskId, EMPTY_PENDING_ROUND);
  }

  function returnStateWhenInputsEmpty(taskId: string): TaskEmptyReturnState | null {
    const state = storage.readPendingRound(taskId);
    if (state.pending !== null) return null;
    if (state.return_state_when_empty !== null) return state.return_state_when_empty;
    // Legacy compatibility for v71 tasks already queued via auto_continue before WP1.
    const latestTransition = db.get<{ action: string }>(
      `SELECT action FROM change WHERE task_id = ? AND action IN ('task.auto_continue', 'task.queue', 'task.resume', 'task.rework', 'task.wake', 'run.create') ORDER BY seq DESC LIMIT 1`,
      taskId,
    );
    return latestTransition?.action === 'task.auto_continue' ? 'ready' : null;
  }

  return {
    storageMode: storage.mode,
    workerSelection,
    workerBatch,
    workerBatchFingerprint,
    workerPendingRound,
    queuedInputModels,
    queuedInputMeta,
    taskModelSnapshot,
    workerModel,
    workerModelVersion,
    assertModelVersion,
    insertQueuedInput,
    onTaskQueued,
    onTaskResumed,
    onTaskRetried,
    onInputEntryQueued,
    onTaskLeftQueue,
    returnStateWhenInputsEmpty,
    setWorkerModel(task: string, raw: unknown, ctx: Ctx, opts?: { expectedModelVersion?: number }) {
      return write(() => {
        const selection = validateWorkerSelection(raw);
        return setSelectionInTx(task, selection, ctx, opts?.expectedModelVersion);
      });
    },
  };
}

export type WorkerLogin = Login & { routeIndex?: number; workerChoice?: RouterModel };

// Keep each grant intact until both its constraints and the request have matched.
// A later entry for the same physical login may be the first usable one.
export function workerEntry(login: Login, tier: string | null, executors: Executors) {
  const resolve = prepareRoute(login, tier, executors);
  return (pin: TaskRouteEntry, catalog: CatalogFor, selection: RouterModel | null): WorkerLogin | undefined => {
    if (selection && (login.executor !== selection.executor || !selection.model ||
      (pin.model !== undefined && pin.model !== selection.model) ||
      (pin.effort !== undefined && selection.effort !== undefined && pin.effort !== selection.effort))) return;
    const entry = selection ? { ...pin, ...selection } : pin;
    const effective = resolve(entry, catalog);
    if (!effective || (!entry.model && !entry.effort)) return effective;
    const value = resolveTier(tier, effective)?.value;
    const actual = value && executors[login.executor]?.tierForm?.parse(value.text);
    if (!actual?.model || (entry.model && actual.model !== entry.model) || (entry.effort && actual.effort !== entry.effort)) return;
    return { ...effective, workerChoice: { model: actual.model, effort: actual.effort } };
  };
}

export function workerLogins(task: TaskRow, candidates: Login[], executors: Executors,
  catalog: CatalogFor, selection: RouterModel | null, accepts?: (login: WorkerLogin) => boolean): WorkerLogin[] {
  const route = parseTaskPrefer(task.prefer_json)?.route;
  if (!route && !selection) return accepts ? candidates.filter(accepts) : candidates;
  const byId = new Map(candidates.map(login => [login.id, login]));
  const entries = route ?? candidates.map(login => ({ account: login.id }));
  return entries.flatMap((entry, index) => {
    const login = byId.get(entry.account);
    const effective = login && workerEntry(login, task.tier, executors)(entry, catalog, selection);
    if (!effective) return [];
    const result = route ? { ...effective, routeIndex: index } : effective;
    if (accepts && !accepts(result)) return [];
    byId.delete(entry.account);
    return [result];
  });
}

// Build the machine checks once per read. The next HTTP request, dispatch or
// pre-start check must observe a new report and a new freshness window.
export function workerMachineChecks(ledger: Ledger, reported?: Reported) {
  const now = Date.now();
  const maxAge = inForce(ledger.getTunables(), 'models.refreshMs');
  const fresh = (at?: string | null) => !!at && Math.abs(now - Date.parse(at)) < maxAge;
  return (login: Login, machine: string): ((selection: RouterModel) => boolean) => {
    const status = reported?.(machine, login.executor);
    const adapter = ADAPTERS[login.executor];
    if (!adapter || !status?.installed || status.unusable || !fresh(status.asked_at) ||
      !status.version || !versionOf(status.version) || (adapter.minVersion && tooOld(adapter.minVersion, status.version)))
      return () => false;
    if (login.machine || login.poolId) return () => status.logged_in === true;
    if (status.credential?.adopted === false) return () => false;
    if (login.provider && adapter.provider?.models(login.provider)) return () => true;
    if (!fresh(ledger.loginState(login.id).models_at)) return () => false;
    if (adapter.listModels?.({ token: 'present' }).kind !== 'command') return () => true;
    const models = new Map(status.models?.list.filter(m => !m.hidden).map(m => [m.id, m]));
    return ({ model, effort }) => {
      const item = model && models.get(model);
      return !!item && (!effort || !!item.efforts?.includes(effort));
    };
  };
}

export function parseTaskLabels(raw: string | null | undefined): string[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed) ? parsed.filter((v): v is string => typeof v === 'string') : [];
  } catch {
    return [];
  }
}

export function workerMachines(ledger: Ledger, task: TaskRow, source: ReturnType<Ledger['taskSource']>,
  range: ReturnType<Ledger['machineRange']>) {
  const folder = source?.pinned.kind === 'folder' ? source.pinned : undefined;
  const labels = parseTaskLabels(task.target_labels_json);
  const failover = ledger.earlyFailoverPlacement(task);
  return (machine: Machine, login: Login) => {
    if ('conflict' in range || (folder && folder.machine_uid !== machine.uid) ||
      !matchesTaskPin(task,machine)) return false;
    if (machine.poolId !== undefined) {
      const pool = ledger.nodePools.getPool(machine.poolId);
      if (!pool || !poolAllowedForProject(pool, task.project_id)) return false;
    }
    if (task.pool_id && (task.pool_id !== machine.poolId || !matchesLabels(machine.labels, labels))) return false;
    if (failover && (failover.poolId !== (machine.poolId ?? null) || failover.excludeMachineUids?.includes(machine.uid!))) return false;
    return machineAllowed(machine, login, folder ? [] : range.allowed, folder ? task.project_id ?? undefined : range.projectId);
  };
}
