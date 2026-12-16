import { quotaUsedUp } from '../shared/labels.ts';
import { ADAPTERS, workerRoleError } from '../adapters/access.ts';
import { freshModelFacts, includesChoice, modelEnvironment, modelGroups, modelOption } from './model-options.ts';
import { parseTaskPrefer } from '../shared/tasks.ts';
import type { LoginStore } from '../runner/snapshot.ts';
import type { ChatIssue, RouterModelView } from '../shared/router-model.ts';
import type { Reported } from './executor-status.ts';
import type { Ledger, TaskRow } from './ledger.ts';
import { workerEntry, workerMachines } from './worker-model.ts';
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
  const fresh = freshModelFacts(ledger);
  const issues = new Set<ChatIssue>();
  if ('conflict' in range) issues.add('chat.issue.scope');
  const route = parseTaskPrefer(task.prefer_json)?.route;
  const machines = ledger
    .listMachines()
    .filter(
      (m) =>
        (task.review_of_json === null || supportsReview?.(m.id)) &&
        !m.drainAt &&
        !m.evidenceAt && ledger.computeAcceptsDispatch(m),
    );
  const groups = modelGroups();
  let valid = !selection;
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
      if (workerRoleError(ADAPTERS, login.executor, task.review_of_json !== null)) continue;
      const block = blockedBy(row, now);
      if ((block && block !== 'full') || quotaUsedUp(row.quota.windows) || (!task.login_id && row.match.slot === 'off'))
        continue;
      const pins = route?.filter(entry => entry.account === login.id) ?? [{ account: login.id }];
      if (!pins.length) continue;
      const possible = machines.filter(m => acceptsMachine(m, login)).flatMap(m => {
        if (!connected(m.id)) {
          issues.add('chat.issue.offline');
          return [];
        }
        const env = modelEnvironment(ledger, login, fresh, reported(m.id, login.executor));
        if (env.issue) {
          issues.add(env.issue);
          return [];
        }
        return [env.accepts];
      });
      if (!possible.length) continue;
      const entry = workerEntry(login, task.tier, ADAPTERS);
      const catalog = ledger.routeCatalog(login, task.tier);
      if (!catalog.length) issues.add(login.machine || login.poolId ? 'chat.issue.local' : 'chat.issue.empty');
      for (const item of catalog) {
        const option = modelOption(item, effort => {
          const pick = { executor: login.executor, model: item.id, ...(effort ? { effort } : {}) };
          for (const pin of pins) {
            const choice = entry(pin, () => [item], pick)?.workerChoice;
            if (choice && possible.some(fits => fits(choice))) return true;
          }
          return false;
        });
        if (!option) continue;
        groups.add(login.executor, option);
        if (selection?.executor === login.executor && selection.model === item.id && includesChoice(option, selection.effort))
          valid = true;
      }
    }
  }
  const problem = valid ? null : '所选组合不可用，请重新选择或跟随默认';
  const model_selection_version = ledger.workerModelVersion(task.id);
  const worker_effect = task.state === 'queued'
    ? { scope: 'next_input' as const, queued_round: ledger.workerPendingRound(task.id) }
    : { scope: 'next_input' as const };
  const options = groups.list();
  const issue = !options.length && issues.size === 1 ? [...issues][0] : undefined;
  return { selection, model_selection_version, requested: selection ?? {}, inherited: {}, models: [],
    groups: options, ...(issue && { issue }), problem, worker_effect };
}
