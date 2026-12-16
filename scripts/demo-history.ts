import type { Ledger } from '../service/ledger.ts';
import { renderBrief, type Login } from '../runner/snapshot.ts';

export function seedCanary(ledger: Ledger, projectId: string, parentId: string, login: Login, lang: 'en' | 'zh') {
  const s = (zh: string, en: string) => lang === 'en' ? en : zh;
  const owner = { actor: 'owner' };
  return ledger.transaction(() => {
    const machine = login.machine && ledger.getMachine(login.machine);
    if (!machine) throw new Error('Missing canary demo machine');
    const task = ledger.createTask({
      projectId, parentId, prefer: { executor: 'codex' },
      title: s('复查灰度部署的重试率', 'Recheck retries after the canary'),
      goal: s('核对上线前的重试基线。', 'Check the retry baseline before rollout.'),
      acceptance: s('逐分钟核对重试次数。', 'Verify retry counts for each minute.'),
    }, owner);
    ledger.queueTask(task.id, owner);
    const files = [{ id: 'baseline', name: 'retry-baseline.csv', path: 'project-files/retry-baseline.csv',
      mime: 'text/csv', text: 'minute,retries\n1,4\n2,2' }];
    const brief = renderBrief(task, undefined, [], undefined, '', false, files);
    const first = ledger.createRun(task.id, {
      login, machine, expectedRevision: task.revision, placedBy: 'order',
      snapshot: { timeout_ms: 60_000, brief, project_files: files },
    }, owner);
    ledger.markRunRunning(first.id);
    ledger.settleRun(first.id, 0, { status: 'done', summary: s('已核对基线。', 'Baseline checked.') });

    // Model a partial archive at creation time, without changing either stored snapshot.
    ledger.updateTask(task.id, { goal: s('检查灰度流量。', 'Check canary traffic.'),
      prefer: { executor: null }, requeue: true }, owner);
    const second = ledger.createRun(task.id, {
      login, machine, expectedRevision: ledger.getTask(task.id).revision, snapshot: { timeout_ms: 60_000 },
    }, owner);
    ledger.markRunRunning(second.id);
    ledger.settleRun(second.id, 0, { status: 'done', summary: s('已确认开始分流。', 'Canary traffic started.') });
    ledger.updateTask(task.id, {
      goal: s('比较灰度部署前后 30 分钟窗口的重试率。', 'Compare retry rates before and after the canary.'),
      acceptance: s('提交两个窗口的测量结果。', 'Report the two measured windows.'),
      prefer: { executor: login.executor }, requeue: true,
    }, owner);
    ledger.scheduleWake(task.id, new Date(Date.now() + 60 * 60_000), owner,
      s('等灰度流量积累一小时后复查重试率', 'Recheck retries after an hour of canary traffic'));
    return task.id;
  });
}
