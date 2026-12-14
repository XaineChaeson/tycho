import { matchesTaskPin } from './task-machine-pin.ts';
import { ADAPTERS } from '../adapters/all.ts';
import { tooOld, versionOf } from '../adapters/version.ts';
import { machineAllowed, type Login, type Machine } from '../runner/snapshot.ts';
import type { RouterModel } from '../shared/router-model.ts';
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

// Called only from the accepting ledger transaction. An omitted choice remains the default.
export function insertQueuedInputWithModel(db: Db, kind: import('../shared/session-contract.ts').InputKind,
  id: string, at: string, taskId: string, text: string, actor: string, messageId: string | null): void {
  db.run(`INSERT INTO input (id,created_at,task_id,text,actor,message_id,state,kind,worker_model_json)
    VALUES (?,?,?,?,?,?,'queued',?,(SELECT model_selection_json FROM task WHERE id=?))`,
    id,at,taskId,text,actor,messageId,kind,taskId);
}

export function workerModelStore(db: Db, write: <T>(fn: () => T) => T) {
  function workerModel(task: string): RouterModel | null {
    const row = db.get<{ model_selection_json: string | null }>('SELECT model_selection_json FROM task WHERE id=?',task);
    return row?.model_selection_json ? JSON.parse(row.model_selection_json) : null;
  }
  const queued = `i.worker_model_json AS model
      FROM input i WHERE i.task_id=? AND i.state='queued' ORDER BY i.rowid`;
  function workerSelection(task: string) {
    const model = db.get<{ model: string | null }>('SELECT ' + queued + ' LIMIT 1', task)?.model;
    return model ? (JSON.parse(model) as RouterModel) : null;
  }
  function workerBatch(task: string) {
    const rows = db.all<{ id: string; text: string; model: string | null }>('SELECT i.id,i.text,' + queued, task);
    const model = rows[0]?.model;
    const inputs: { id: string; text: string }[] = [];
    for (const row of rows) {
      if (row.model !== model) break;
      inputs.push({ id: row.id, text: row.text });
    }
    return { inputs, selection: model ? (JSON.parse(model) as RouterModel) : null };
  }
  return {
    workerSelection,
    workerBatch,
    workerModel,
    setWorkerModel(task: string, raw: unknown, ctx: Ctx) {
      write(() => {
        const row = db.get<{ project_id: string | null }>('SELECT project_id FROM task WHERE id=?', task);
        if (!row || (row.project_id && !db.mayWriteProject(row.project_id))) throw new InputError('任务不可用');
        const selection = parseSelection(raw);
        if (selection && (!selection.executor || !selection.model)) throw new InputError('请同时选择执行器和模型');
        if (JSON.stringify(workerModel(task)) !== JSON.stringify(selection)) {
          db.run('UPDATE task SET model_selection_json=?, model_selection_version=model_selection_version+1 WHERE id=?',
            selection ? JSON.stringify(selection) : null,task);
          writeChange(db, 'task.model', ctx, { taskId: task }, { selection });
        }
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
