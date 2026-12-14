import { quotaUsedUp } from '../shared/labels.ts';
import { ADAPTERS } from '../adapters/all.ts';
import { parseTaskPrefer } from '../shared/tasks.ts';
import type { LoginStore } from '../runner/snapshot.ts';
import type { ModelOption, RouterModelView } from '../shared/router-model.ts';
import type { Reported } from './executor-status.ts';
import type { Ledger, TaskRow } from './ledger.ts';
import { workerEntry, workerMachineChecks, workerMachines } from './worker-model.ts';
import { taskCandidates, loginStandings, blockedBy } from './pick.ts';
export function workerView(
  ledger: Ledger,
  store: LoginStore,
  task: TaskRow,
  reported: Reported,
  connected: (id: string) => boolean,
  supportsReview?: (id: string) => boolean,
): RouterModelView {
  const selection = ledger.workerModel(task.id);
  const range = ledger.machineRange(task);
  const acceptsMachine = workerMachines(ledger, task, ledger.taskSource(task.id), range);
  const check = workerMachineChecks(ledger, reported);
  const route = parseTaskPrefer(task.prefer_json)?.route;
  const machines = ledger
    .listMachines()
    .filter(
      (m) =>
        connected(m.id) && (task.review_of_json === null || supportsReview?.(m.id)) &&
        !m.drainAt &&
        !m.evidenceAt && ledger.computeAcceptsDispatch(m),
    );
  const groups: NonNullable<RouterModelView['groups']> = [];
  let valid = !selection;
  const modelsByExecutor = new Map<string, Map<string, ModelOption>>();
  const now = Date.now();
  if (!('conflict' in range) && task.tier) {
    const slots = ledger.taskDispatchPolicy(task.tier, task.project_id).slots;
    for (const row of loginStandings(
      ledger,
      store,
      taskCandidates(ledger, store, task, 'browse'),
      task.project_id,
      now,
      task.tier,
      slots,
    )) {
      const login = row.login;
      const block = blockedBy(row, now);
      if ((block && block !== 'full') || quotaUsedUp(row.quota.windows) || (!task.login_id && row.match.slot === 'off'))
        continue;
      const pins = route?.filter(entry => entry.account === login.id) ?? [{ account: login.id }];
      if (!pins.length) continue;
      const possible = machines.filter(m => acceptsMachine(m, login)).map(m => check(login, m.id));
      if (!possible.length) continue;
      const entry = workerEntry(login, task.tier, ADAPTERS);
      for (const item of ledger.routeCatalog(login, task.tier)) {
        if (item.hidden) continue;
        const accepts = (effort?: string) => {
          const pick = { executor: login.executor, model: item.id, ...(effort ? { effort } : {}) };
          for (const pin of pins) {
            const choice = entry(pin, () => [item], pick)?.workerChoice;
            if (choice && possible.some(fits => fits(choice))) return true;
          }
          return false;
        };
        const efforts = (item.efforts ?? []).filter(accepts);
        const selectable = accepts();
        const selected = selection?.executor === login.executor && selection.model === item.id;
        if (selected && (selection.effort ? efforts.includes(selection.effort) : selectable)) valid = true;
        if (!selectable && !efforts.length) continue;
        let models = modelsByExecutor.get(login.executor);
        if (!models) modelsByExecutor.set(login.executor, models = new Map());
        const existing = models.get(item.id);
        if (existing) {
          existing.efforts = [...new Set([...(existing.efforts ?? []), ...efforts])];
          if (selectable) delete existing.requiresEffort;
        } else models.set(item.id, { id: item.id, efforts, ...(!selectable && { requiresEffort: true }) });
      }
    }
  }
  for (const [executor, models] of modelsByExecutor) groups.push({ executor, models: [...models.values()] });
  const problem = valid ? null : '所选组合不可用，请重新选择或跟随默认';
  const model_selection_version = ledger.workerModelVersion(task.id);
  const worker_effect = task.state === 'queued'
    ? { scope: 'next_input' as const, queued_round: ledger.workerPendingRound(task.id) }
    : { scope: 'next_input' as const };
  return { selection, model_selection_version, requested: selection ?? {}, inherited: {}, models: [], groups, problem, worker_effect };
}
