import { quotaUsedUp } from '../shared/labels.ts';
import { ADAPTERS } from '../adapters/all.ts';
import { machineAllowed, type LoginStore } from '../runner/snapshot.ts';
import type { RouterModelView } from '../shared/router-model.ts';
import type { Reported } from './executor-status.ts';
import type { Ledger, TaskRow } from './ledger.ts';
import { workerLogins, workerMachineFits } from './worker-model.ts';
import { taskCandidates, loginStandings, blockedBy } from './pick.ts';
export function workerView(
  ledger: Ledger,
  store: LoginStore,
  task: TaskRow,
  reported: Reported,
  connected: (id: string) => boolean,
): RouterModelView {
  const selection = ledger.workerModel(task.id);
  const range = ledger.machineRange(task);
  const source = ledger.taskSource(task.id)?.pinned;
  const machines = ledger
    .listMachines()
    .filter(
      (m) =>
        connected(m.id) &&
        !m.drainAt &&
        ledger.computeAcceptsDispatch(m) &&
        (source?.kind !== 'folder' || source.machine_uid === m.uid),
    );
  const groups: NonNullable<RouterModelView['groups']> = [];
  const now = Date.now();
  if (!('conflict' in range) && task.tier) {
    const slots = ledger.taskDispatchPolicy(task.tier, task.project_id).slots;
    for (const row of loginStandings(
      ledger,
      store,
      taskCandidates(ledger, store, task, true),
      task.project_id,
      now,
      task.tier,
      slots,
    )) {
      const login = row.login;
      const block = blockedBy(row, now);
      if ((block && block !== 'full') || quotaUsedUp(row.quota.windows) || (!task.login_id && row.match.slot === 'off'))
        continue;
      const possible = machines.filter((m) =>
        machineAllowed(m, login, source?.kind === 'folder' ? [] : range.allowed, range.projectId),
      );
      for (const item of ledger.routeCatalog(login, task.tier)) {
        if (item.hidden) continue;
        const accepts = (effort?: string) => {
          const pick = { executor: login.executor, model: item.id, ...(effort ? { effort } : {}) };
          return (
            possible.some((m) => workerMachineFits(ledger, login, m.id, pick, reported)) &&
            workerLogins(task, [login], ADAPTERS, ledger.routeCatalog, pick).length > 0
          );
        };
        const efforts = (item.efforts ?? []).filter(accepts);
        if (!accepts() && !efforts.length) continue;
        let group = groups.find((g) => g.executor === login.executor);
        if (!group) groups.push((group = { executor: login.executor, models: [] }));
        const existing = group.models.find((m) => m.id === item.id);
        if (existing) existing.efforts = [...new Set([...(existing.efforts ?? []), ...efforts])];
        else group.models.push({ id: item.id, efforts });
      }
    }
  }
  const model = groups.find((g) => g.executor === selection?.executor)?.models.find((m) => m.id === selection?.model);
  const problem =
    selection && (!model || (selection.effort && !model.efforts?.includes(selection.effort)))
      ? '所选组合不可用，请重新选择或跟随默认'
      : null;
  return { selection, requested: selection ?? {}, inherited: {}, models: [], groups, problem };
}
