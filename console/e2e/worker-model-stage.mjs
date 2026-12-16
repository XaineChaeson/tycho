// Isolated loopback service + simulated node for Worker model selection E2E & visual QA.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import '../../tests/guard.ts';
import '../../tests/loopback-net-guard.ts';
import { startService } from '../../service/main.ts';
import { fakeRemote } from '../../tests/fake-remote.ts';
import { claudeTier, codexTier, OUTPUT_AVAILABLE, seed, testMachine } from '../../tests/helpers.ts';
import { stageModelFetch, until } from '../../tests/stage.ts';

const USER = { actor: 'owner' };
const dataDir = mkdtempSync(join(tmpdir(), 'tycho-worker-model-stage-'));
process.env.FAKE_CLAUDE_LOG = join(dataDir, 'fake.log');
process.env.FAKE_CLAUDE_TOOLS = '[]';

const claudeModels = [
  { id: 'model-default', efforts: ['low', 'medium', 'high'] },
  { id: 'model-A', efforts: ['medium', 'high'] },
  { id: 'model-B', efforts: ['low', 'medium', 'high'] },
];
const codexModels = [
  { id: 'codex-default', efforts: ['medium', 'high'] },
  { id: 'codex-C', efforts: ['medium', 'high'] },
];
const reportAt = new Date().toISOString();
const reportedExecutors = () => ({
  at: reportAt,
  executors: [
    { executor: 'claude', installed: true, logged_in: true, version: '2.1.309', credential: { adopted: true }, models: { list: claudeModels } },
    { executor: 'codex', installed: true, logged_in: true, version: '0.162.0', credential: { adopted: true }, models: { list: codexModels } },
  ],
});

const remote = fakeRemote();
remote.keepUploads = true;
const machine = testMachine('node-sim');

seed(dataDir, {
  machines: { 'node-sim': machine },
  logins: {
    'acc-claude-1': { id: 'acc-claude-1', name: 'Claude Alpha', executor: 'claude', tiers: { standard: claudeTier('model-default') } },
    'acc-claude-2': { id: 'acc-claude-2', name: 'Claude Beta', executor: 'claude', tiers: { standard: claudeTier('model-default') } },
    'acc-codex-1': { id: 'acc-codex-1', name: 'Codex Primary', executor: 'codex', tiers: { standard: codexTier('codex-default') } },
  },
  credentials: {
    'acc-claude-1': 'fixture-claude-1',
    'acc-claude-2': 'fixture-claude-2',
    'acc-codex-1': 'fixture-codex-1',
  },
});

const host = await startService({
  dataDir,
  port: 0,
  consoleDir: resolve('console/dist'),
  connect: remote.connect,
  modelFetch: stageModelFetch,
  reportedOutput: () => OUTPUT_AVAILABLE,
  reportedExecutors,
  watchIntervalMs: 25,
  dispatchIntervalMs: 40,
  claude: [process.execPath, '-e', 'process.exit(0)'],
});

const { ledger, nodes } = host;
const storedMachine = ledger.getMachine('node-sim');
const nodeAbort = new AbortController();
const nodePollLoop = (async () => {
  let cursor;
  while (!nodeAbort.signal.aborted) {
    try {
      const cmd = await nodes.poll(
        'node-sim',
        { facts: { name: 'node-sim', hostname: 'node-sim', platform: 'linux', node_id: storedMachine.nodeId }, runs: [], cursor, executors: reportedExecutors() },
        nodeAbort.signal,
      );
      if (!cmd) { await new Promise((r) => setTimeout(r, 25)); continue; }
      cursor = cmd.id;
      nodes.report('node-sim', cmd.id, false, 'simulated-node');
    } catch {
      if (nodeAbort.signal.aborted) break;
      await new Promise((r) => setTimeout(r, 80));
    }
  }
})();

try {
  await until(() => nodes.connected('node-sim'), 'node-sim connected');
  ledger.noteModels('acc-claude-1', claudeModels, reportAt);
  ledger.noteModels('acc-claude-2', claudeModels, reportAt);
  ledger.noteModels('acc-codex-1', codexModels, reportAt);
  ledger.setTierDispatchSlots('standard', { p1: ['acc-claude-1', 'acc-claude-2', 'acc-codex-1'], p2: [], off: [] });
  ledger.setWhitelist({ console: ['console'] }, USER);

  const projectId = ledger.createProject({ name: '派发与模型连续性验收项目', loginMode: 'all' }, USER);
  ledger.createProject({ name: '知识库巡检项目', loginMode: 'all' }, USER);

  // Task 1 (running + multi-round + mixed queued inputs): complete R1 as A/high, keep R2 live as A/high, queue default + B/medium inputs.
  const runningTask = ledger.createTask({
    projectId,
    title: '实现工作线程选模生效轮次核验与异选队列分批展示（含长标题折行检查）',
    goal: '在任务详情页明确区分当前执行轮次、已排队输入与下一条新补充的模型选择，不改变未运行轮次的已受理冻结值。',
    acceptance: '明暗主题、窄屏与宽屏下文字清晰无截断，且不暴露内部编号路径。',
  }, USER);
  ledger.queueTask(runningTask.id, USER);
  ledger.setWorkerModel(runningTask.id, { executor: 'claude', model: 'model-A', effort: 'high' }, USER);
  ledger.addInput(runningTask.id, '第一轮：先按绿色方案整理当前实现边界，不提交。', USER);
  const run1 = await until(() => ledger.listRuns(runningTask.id)[0], 'runningTask R1');
  await until(() => ledger.getRun(run1.id).state === 'running', 'runningTask R1 running');
  const rr1 = remote.runOf(run1.id);
  rr1.stdout = JSON.stringify({
    type: 'result',
    is_error: false,
    result: '已完成第一轮梳理\n```receipt\n{"status":"done","summary":"R1 已按绿色方案核对边界并输出结构清单。","artifacts":[{"kind":"report","ref":"boundary-summary"}]}\n```',
    session_id: 'sess-e2e-r1',
  }) + '\n';
  rr1.exit = 0;
  rr1.pid_alive = false;
  rr1.marked = false;
  rr1.launcher_alive = false;
  await until(() => ledger.getTask(runningTask.id).state === 'ready', 'runningTask ready');

  ledger.continueTask(runningTask.id, '第二轮：继续使用 model-A / high 核对重试路径与快照一致性。', undefined, USER);
  const run2 = await until(() => ledger.listRuns(runningTask.id)[1], 'runningTask R2');
  await until(() => ledger.getRun(run2.id).state === 'running', 'runningTask R2 running');

  // While R2 is running with A/high, add two queued inputs with different frozen selections and switch picker to codex/codex-C/medium.
  ledger.setWorkerModel(runningTask.id, null, USER);
  ledger.addInput(runningTask.id, '已排队输入 1：按默认配置补齐基础回归断言。', USER);
  ledger.setWorkerModel(runningTask.id, { executor: 'claude', model: 'model-B', effort: 'medium' }, USER);
  ledger.addInput(runningTask.id, '已排队输入 2：切到 model-B / medium 复核长列表排版与折行表现。', USER);
  ledger.setWorkerModel(runningTask.id, { executor: 'codex', model: 'codex-C', effort: 'medium' }, USER);

  // Pause dispatch so W0 and queued-retry tasks remain stably queued for deterministic inspection.
  ledger.setPause(true, USER);

  // Task 2 (W0 queued initial round with 0 inputs, saved choice differs -> model-B/medium vs queued default).
  const w0Task = ledger.createTask({
    projectId,
    title: 'W0 排队任务：验证排队后改选模型仅影响下一条新补充',
    goal: '任务已入队待派发，尚未启动第一轮。测试在界面上改选模型后是否明确告知已排队轮次仍沿用默认。',
  }, USER);
  ledger.queueTask(w0Task.id, USER);

  // Task 3 (queued task with heterogeneous queued inputs and no runs yet — exercises TaskBrief QueuedInputCard).
  const queuedMixedTask = ledger.createTask({
    projectId,
    title: '多条异选排队输入任务（首轮待派发）',
    goal: '检查首轮未启动前，已排队输入各自的冻结模型标签。',
  }, USER);
  ledger.queueTask(queuedMixedTask.id, USER);
  ledger.addInput(queuedMixedTask.id, '队头输入：沿用默认配置执行首轮检查。', USER);
  ledger.setWorkerModel(queuedMixedTask.id, { executor: 'claude', model: 'model-B', effort: 'medium' }, USER);
  ledger.addInput(queuedMixedTask.id, '第二批输入：改为 claude · model-B · medium 执行补充复核。', USER);

  // Task 4 (explicitly locked queue: select A/high while draft -> queueTask -> switch picker to B/medium).
  const explicitQueuedTask = ledger.createTask({
    projectId,
    title: '显式锁定入队任务（A/high 已锁定，不受后到异选影响）',
    goal: '入队前已明确选定 model-A / high，验证启动前改选并追加异选输入时首轮仍锁定 A/high。',
  }, USER);
  ledger.setWorkerModel(explicitQueuedTask.id, { executor: 'claude', model: 'model-A', effort: 'high' }, USER);
  ledger.queueTask(explicitQueuedTask.id, USER);
  ledger.setWorkerModel(explicitQueuedTask.id, { executor: 'claude', model: 'model-B', effort: 'medium' }, USER);

  // Task 5 (idle draft task for rapid switching & draft isolation tests).
  const switchTask = ledger.createTask({
    projectId,
    title: '快速切换对照任务（独立草稿与选模归属）',
    goal: '用于快速来回切换任务时验证草稿与模型选择互不串写。',
  }, USER);
  ledger.setWorkerModel(switchTask.id, { executor: 'codex', model: 'codex-C', effort: 'medium' }, USER);

  console.log(JSON.stringify({
    url: `http://127.0.0.1:${host.port}`,
    login: `/login#${host.auth.createLink().credential}`,
    projectId,
    w0TaskId: w0Task.id,
    runningTaskId: runningTask.id,
    queuedMixedTaskId: queuedMixedTask.id,
    explicitQueuedTaskId: explicitQueuedTask.id,
    switchTaskId: switchTask.id,
  }));
  for await (const _ of process.stdin) { /* Wait for browser runner to close stdin. */ }
} finally {
  nodeAbort.abort();
  await host.stop();
  await nodePollLoop.catch(() => {});
  rmSync(dataDir, { recursive: true, force: true });
}
