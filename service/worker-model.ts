import { ADAPTERS } from '../adapters/all.ts';
import { tooOld, versionOf } from '../adapters/version.ts';
import { machineAllowed, type Login, type Machine } from '../runner/snapshot.ts';
import type { RouterModel, WorkerPendingRound } from '../shared/router-model.ts';
import type { Executors } from '../adapters/types.ts';
import { resolveTier } from '../shared/tiers.ts';
import { parseTaskPrefer, type TaskRouteEntry } from '../shared/tasks.ts';
import { writeChange, type Db } from './db.ts';
import { InputError } from './errors.ts';
import type { Reported } from './executor-status.ts';
import type { Ctx, Ledger, TaskRow } from './ledger.ts';
import { parseSelection } from './router-model-store.ts';
import { prepareRoute, type CatalogFor } from './task-route.ts';
import { matchesLabels } from '../shared/node-pools.ts';
import { poolAllowedForProject } from './node-pools.ts';
import { inForce } from './settings.ts';

function parseModelJson(raw: string | null | undefined): RouterModel | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as RouterModel | null;
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

function sameWorkerModel(a: RouterModel | null, b: RouterModel | null): boolean {
  return (a?.executor ?? null) === (b?.executor ?? null)
    && (a?.model ?? null) === (b?.model ?? null)
    && (a?.effort ?? null) === (b?.effort ?? null);
}

const QUEUED_INPUT_ACTIONS = "'task.continue','task.rework','input.add','approval.answer','approval.auto_proceed'";
const LIFECYCLE_ACTIONS =
  "'run.create','task.queue','task.resume','task.wake','task.early_failover','task.auto_continue','task.rework','task.hold','task.revert_ready','approval.answer','approval.auto_proceed'";

export function workerModelStore(db: Db, write: <T>(fn: () => T) => T) {
  function workerModel(task: string): RouterModel | null {
    const row = db.get<{ detail_json: string }>(
      "SELECT detail_json FROM change WHERE task_id=? AND action='task.model' ORDER BY seq DESC LIMIT 1",
      task,
    );
    return row ? JSON.parse(row.detail_json).selection : null;
  }
  const queued = `(SELECT json_extract(c.detail_json,'$.worker_model') FROM change c
        WHERE c.task_id=i.task_id AND c.action IN (${QUEUED_INPUT_ACTIONS})
        AND json_extract(c.detail_json,'$.input_id')=i.id ORDER BY c.seq DESC LIMIT 1) model,
      (SELECT c.seq FROM change c
        WHERE c.task_id=i.task_id AND c.action IN (${QUEUED_INPUT_ACTIONS})
        AND json_extract(c.detail_json,'$.input_id')=i.id ORDER BY c.seq DESC LIMIT 1) seq
      FROM input i WHERE i.task_id=? AND i.state='queued' ORDER BY i.rowid`;
  function runWorkerModel(task: string, runId: string | null): RouterModel | null {
    const row = runId
      ? db.get<{ model: string | null }>("SELECT json_extract(snapshot_json,'$.worker_model') model FROM run WHERE id=?", runId)
      : db.get<{ model: string | null }>("SELECT json_extract(snapshot_json,'$.worker_model') model FROM run WHERE task_id=? ORDER BY rowid DESC LIMIT 1", task);
    return parseModelJson(row?.model);
  }
  function pendingUnattached(task: string): { selection: RouterModel | null; source: 'queue' | 'resume' | 'retry'; strict: boolean; seq: number } | null {
    const row = db.get<{ seq: number; action: string; run_id: string | null; model: string | null }>(
      `SELECT seq, action, run_id, json_extract(detail_json,'$.worker_model') model FROM change
       WHERE task_id=? AND (action IN (${LIFECYCLE_ACTIONS}) OR (action='task.continue' AND json_extract(detail_json,'$.input_id') IS NULL))
       ORDER BY seq DESC LIMIT 1`,
      task,
    );
    if (!row) return null;
    if (row.action === 'task.queue' || row.action === 'task.resume') {
      const selection = parseModelJson(row.model);
      return { selection, source: row.action === 'task.queue' ? 'queue' : 'resume', strict: selection !== null, seq: row.seq };
    }
    if (row.action === 'task.continue' || row.action === 'task.early_failover' || row.action === 'task.wake') {
      return { selection: runWorkerModel(task, row.run_id), source: 'retry', strict: true, seq: row.seq };
    }
    return null;
  }
  function resolveBatch(task: string): { inputs: { id: string; text: string }[]; selection: RouterModel | null; source: WorkerPendingRound['source']; locked: boolean } {
    const rows = db.all<{ id: string; text: string; model: string | null; seq: number | null }>('SELECT i.id,i.text,' + queued, task);
    const pending = pendingUnattached(task);
    // An input already frozen before queueTask/resumeTask must govern instead of injecting an empty round ahead of it.
    const hasPreExistingInput = pending !== null
      && pending.source !== 'retry'
      && rows.length > 0
      && (rows[0]!.seq === null || rows[0]!.seq < pending.seq);
    if (pending && !hasPreExistingInput && (rows.length === 0 || pending.strict)) {
      const inputs: { id: string; text: string }[] = [];
      for (const row of rows) {
        if (!sameWorkerModel(parseModelJson(row.model), pending.selection)) break;
        inputs.push({ id: row.id, text: row.text });
      }
      return { inputs, selection: pending.selection, source: pending.source, locked: pending.strict };
    }
    if (rows.length > 0) {
      const selection = parseModelJson(rows[0]!.model);
      const inputs: { id: string; text: string }[] = [];
      for (const row of rows) {
        if (!sameWorkerModel(parseModelJson(row.model), selection)) break;
        inputs.push({ id: row.id, text: row.text });
      }
      return { inputs, selection, source: 'input', locked: true };
    }
    return { inputs: [], selection: null, source: 'queue', locked: false };
  }
  function workerSelection(task: string) {
    return resolveBatch(task).selection;
  }
  function workerBatch(task: string) {
    const { inputs, selection } = resolveBatch(task);
    return { inputs, selection };
  }
  function workerPendingRound(task: string): WorkerPendingRound {
    const { inputs, selection, source, locked } = resolveBatch(task);
    return { selection, input_count: inputs.length, source, locked };
  }
  function queuedInputModels(task: string): Map<string, RouterModel | null> {
    const rows = db.all<{ id: string; model: string | null }>('SELECT i.id,' + queued, task);
    return new Map(rows.map((row) => [row.id, parseModelJson(row.model)]));
  }
  return {
    workerSelection,
    workerBatch,
    workerPendingRound,
    queuedInputModels,
    workerModel,
    setWorkerModel(task: string, raw: unknown, ctx: Ctx) {
      write(() => {
        const row = db.get<{ project_id: string | null }>('SELECT project_id FROM task WHERE id=?', task);
        if (!row || (row.project_id && !db.mayWriteProject(row.project_id))) throw new InputError('任务不可用');
        const selection = parseSelection(raw);
        if (selection && (!selection.executor || !selection.model)) throw new InputError('请同时选择执行器和模型');
        if (JSON.stringify(workerModel(task)) !== JSON.stringify(selection))
          writeChange(db, 'task.model', ctx, { taskId: task }, { selection });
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
      (task.machine_id && task.machine_id !== machine.id)) return false;
    if (machine.poolId !== undefined) {
      const pool = ledger.nodePools.getPool(machine.poolId);
      if (!pool || !poolAllowedForProject(pool, task.project_id)) return false;
    }
    if (task.pool_id && (task.pool_id !== machine.poolId || !matchesLabels(machine.labels, labels))) return false;
    if (failover && (failover.poolId !== (machine.poolId ?? null) || failover.excludeMachineUids?.includes(machine.uid!))) return false;
    return machineAllowed(machine, login, folder ? [] : range.allowed, folder ? task.project_id ?? undefined : range.projectId);
  };
}
