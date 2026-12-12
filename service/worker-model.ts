import { ADAPTERS } from '../adapters/all.ts';
import { tooOld, versionOf } from '../adapters/version.ts';
import { type Login } from '../runner/snapshot.ts';
import type { RouterModel } from '../shared/router-model.ts';
import type { Executors } from '../adapters/types.ts';
import { parseTaskPrefer } from '../shared/tasks.ts';
import { writeChange, type Db } from './db.ts';
import { InputError } from './errors.ts';
import type { Reported } from './executor-status.ts';
import type { Ctx, Ledger, TaskRow } from './ledger.ts';
import { parseSelection } from './router-model-store.ts';
import { orderedRouteLogins, routedLogin, type CatalogFor } from './task-route.ts';
import { inForce } from './settings.ts';

export function workerModelStore(db: Db, write: <T>(fn: () => T) => T) {
  function workerModel(task: string): RouterModel | null {
    const row = db.get<{ detail_json: string }>(
      "SELECT detail_json FROM change WHERE task_id=? AND action='task.model' ORDER BY seq DESC LIMIT 1",
      task,
    );
    return row ? JSON.parse(row.detail_json).selection : null;
  }
  const queued = `(SELECT json_extract(c.detail_json,'$.worker_model') FROM change c
        WHERE c.task_id=i.task_id AND c.action IN ('task.continue','task.rework','input.add')
        AND json_extract(c.detail_json,'$.input_id')=i.id ORDER BY c.seq DESC LIMIT 1) model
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
        if (JSON.stringify(workerModel(task)) !== JSON.stringify(selection))
          writeChange(db, 'task.model', ctx, { taskId: task }, { selection });
      });
    },
  };
}

export function workerLogins(
  task: TaskRow,
  candidates: Login[],
  executors: Executors,
  catalog: CatalogFor,
  selection: RouterModel | null,
) {
  const route = parseTaskPrefer(task.prefer_json)?.route;
  const base = orderedRouteLogins(route, candidates, task.tier, executors, catalog);
  if (!selection) return base;
  return base.flatMap((login) => {
    if (
      login.executor !== selection.executor ||
      !catalog(login, task.tier).some((item) => item.id === selection.model && !item.hidden)
    )
      return [];
    const pin = route?.find((r) => r.account === login.id);
    if (
      (pin?.model && pin.model !== selection.model) ||
      (pin?.effort && selection.effort && pin.effort !== selection.effort)
    )
      return [];
    const selected = routedLogin(
      login,
      { account: login.id, effort: pin?.effort, ...selection },
      task.tier,
      executors,
      catalog,
    );
    return selected ? [selected] : [];
  });
}

export function workerMachineFits(
  ledger: Ledger,
  login: Login,
  machine: string,
  selection: RouterModel,
  reported?: Reported,
) {
  const status = reported?.(machine, login.executor);
  const adapter = ADAPTERS[login.executor];
  const maxAge = inForce(ledger.getTunables(), 'models.refreshMs');
  const fresh = (at?: string | null) => !!at && Math.abs(Date.now() - Date.parse(at)) < maxAge;
  if (
    !adapter ||
    !status?.installed ||
    status.unusable ||
    !fresh(status.asked_at) ||
    !status.version ||
    !versionOf(status.version) ||
    (adapter.minVersion && tooOld(adapter.minVersion, status.version))
  )
    return false;
  if (login.machine || login.poolId) return status.logged_in === true;
  if (status.credential?.adopted === false) return false;
  const declared = login.provider && adapter.provider?.models(login.provider);
  if (!declared && !fresh(ledger.loginState(login.id).models_at)) return false;
  return (
    !!declared ||
    adapter.listModels?.({ token: 'present' }).kind !== 'command' ||
    !!status.models?.list.some(
      (m) => m.id === selection.model && !m.hidden && (!selection.effort || m.efforts?.includes(selection.effort)),
    )
  );
}
