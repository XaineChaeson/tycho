// Two tasks in one project keep the same machine and executor but report different models.
import type { Ledger } from '../service/ledger.ts';
import type { Login, Machine } from '../runner/snapshot.ts';

export function executionModelProject(ledger: Ledger, login: Login, machine: Machine) {
  const user = { actor: 'test' };
  return ledger.transaction(() => {
    const projectId = ledger.createProject({ name: '发布复核', logins: [login.id] }, user);
    for (const [title, model] of [['复核部署回执', 'review-model-A'], ['核对安装包清单', 'review-model-B']]) {
      const task = ledger.createTask({ projectId, title, goal: title, ownerAcceptRequired: true }, user);
      ledger.queueTask(task.id, user);
      const run = ledger.createRun(task.id, { machine, login, expectedRevision: task.revision,
        snapshot: { executor: login.executor, brief: title, timeout_ms: 60_000 } }, user);
      ledger.markRunRunning(run.id);
      ledger.settleRun(run.id, 0, { status: 'done', summary: '已核对' }, { usage: [
        { model, inputTokens: 12, outputTokens: 5, cacheReadTokens: 0, cacheWriteTokens: 0 },
      ] });
    }
    return projectId;
  });
}
