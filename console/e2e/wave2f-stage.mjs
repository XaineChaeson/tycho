// Isolated real-Host stage for Wave 2F Chromium Playwright E2E and visual audit:
// Seeds realistic production-density threads across all lifecycle states:
//   1. `runningQa`: pinned multi-round running thread with real `answerApproval` Q&A JSON input
//      bound to Round 2 + live streaming tool calls (mirrors production screenshot bug).
//   2. `reworkReview`: independent-review thread with R1 -> rejected review -> R2 rework loop.
//   3. `waitingDecision`: `waiting_person` thread with open blocking approval anchored under running.
//   4. `heldTask`: `held` thread with circuit-breaker reason and 1-click resume.
//   5. `doneDeliverables`: completed thread with PR, branch, short commit, report, and registered artifacts.
//   6. `readyOwner`: `ready` thread awaiting owner acceptance for overview micro-projection coverage.
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { openLedger } from '../../service/ledger.ts';
import { startService } from '../../service/main.ts';
import { registrationDir } from '../../service/releases.ts';
import { createTools } from '../../service/tools.ts';
import { fakeRemote } from '../../tests/fake-remote.ts';
import { claudeTier, machineLogin, memoryLogins, noAccept, OUTPUT_AVAILABLE, seed, signedInEverywhere, testMachine } from '../../tests/helpers.ts';
import { until } from '../../tests/stage.ts';

const FAKE = join(import.meta.dirname, '../../tests/fake-claude.mjs');
const tools = createTools({
  ledger: undefined,
  runner: { interrupt: async () => 'ended', events: () => [], abandon: async () => {} },
  logins: memoryLogins({}),
  machines: undefined,
  accept: noAccept,
});

const USER = { actor: 'owner' };
const line = (value) => `${JSON.stringify(value)}\n`;
const said = (text) => line({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text } } });
const toolCall = (id, name, input = {}) => line({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', id, name, input }] } });
const toolDone = (id, failed = false) => line({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: 'ok', is_error: failed }] } });

const dataDir = mkdtempSync(join(tmpdir(), 'tycho-wave2f-e2e-'));
const remote = fakeRemote();
Object.assign(process.env, {
  FAKE_CLAUDE_LOG: join(dataDir, 'fake.log'),
  FAKE_CLAUDE_TOOLS: JSON.stringify(tools.names.map((name) => `mcp__tycho__${name}`)),
});

const srvMachine = { ...testMachine('srv47-210'), host: 'srv47-210', nodeId: 'node-srv47-210' };
const claudeLogin = machineLogin(srvMachine.id, 'claude', { tiers: { standard: claudeTier('sonnet') }, maxRuns: 8 });
const codexLogin = machineLogin(srvMachine.id, 'codex', { tiers: {}, maxRuns: 8 });

const initLedger = openLedger(join(dataDir, 'ledger.db'));
try {
  initLedger.joinMachine({
    id: 'srv47-210',
    host: 'srv47-210',
    nodeId: 'node-srv47-210',
    tokenHash: 'token-wave2f-srv47',
    local: true,
    platform: 'linux',
    source: null,
    ephemeral: false,
  }, USER);
} finally {
  initLedger.close();
}

seed(dataDir, {
  machines: { [srvMachine.id]: srvMachine },
  logins: { [claudeLogin.id]: claudeLogin, [codexLogin.id]: codexLogin },
});

const service = await startService({
  dataDir,
  claude: [process.execPath, FAKE],
  port: 0,
  connect: remote.connect,
  reportedExecutors: signedInEverywhere(),
  reportedOutput: () => OUTPUT_AVAILABLE,
  dispatchIntervalMs: 25,
  watchIntervalMs: 25,
  outboxIntervalMs: 3600_000,
  stopWaitMs: 2000,
});

let stopping = false;
async function stop() {
  if (stopping) return;
  stopping = true;
  await service.stop();
  rmSync(dataDir, { recursive: true, force: true });
  process.exit(0);
}
process.stdin.on('end', () => void stop());
process.stdin.on('close', () => void stop());
process.stdin.resume();
for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => void stop());

try {
  const { ledger } = service;
  const machine = service.machines.get(srvMachine.id);
  const launched = (taskId, minRuns = 1) => until(() => {
    const allRuns = ledger.listRuns(taskId);
    const run = allRuns.at(-1);
    return allRuns.length >= minRuns && run && remote.called('start.sh', run.id) > 0 && ledger.getRun(run.id).state === 'running' && run;
  }, `任务 ${taskId} 启动`);
  const projectId = ledger.createProject({
    name: 'Tycho-Cluster',
    category: '工程研发',
    pinned: true,
    loginMode: 'all',
    logins: [claudeLogin.id, codexLogin.id],
    sources: [{ kind: 'repo', url: 'https://github.com/XaineChaeson/tycho' }],
  }, USER);
  ledger.setProjectIdentity(projectId, { kind: 'icon', value: 'server', color: 'indigo' }, USER);

  const qlLead = ledger.createLead(projectId, {
    name: '查询引擎体系',
    charter: '负责 tbl-core 架构收敛、AST 速推引擎与流水线一致性回归。',
    placement_mode: 'host',
    pinned: true,
  }, USER);
  const opsLead = ledger.createLead(projectId, {
    name: '集群平台与运维',
    charter: '守护算力池调度、节点健康与发布回归。',
    placement_mode: 'host',
  }, USER);

  // Seed a realistic settled chat turn on the left so the chat right drawer matches production density.
  const received = ledger.receiveMessage({
    channel: 'console',
    externalId: 'wave2f-chat-in-1',
    actor: 'console',
    text: '同步一下战役 4A 的推进情况，另外 4B 按两段切立项的拍板已经下发给第 2 轮了吗？',
    projectId,
  });
  while (true) {
    const taken = ledger.takeNextTurn(projectId, undefined, null);
    if (!taken) break;
    if (taken.message.id === received.id) {
      ledger.writeOutbound({
        channel: 'console',
        text: '已同步确认：\n\n1. **拍板答复已绑定到第 2 轮**：`ql.scan` 自包含速推 AST 与回调平直迁 `SourceExpr` 正在热会话中推进。\n2. **回归测试在跑**：当前节点 `srv47-210` 心跳正常，实时步骤与变更 Diff 可在右侧线程驾驶舱随时核对。\n3. **待决与待验收项**：右侧列表已同步映射当前阶段与归属，方便按优先级收口。',
        final: true,
        replyTo: taken.message.id,
      });
    }
    ledger.finishMessage(taken.message.id, 'processed');
  }

  const ids = { projectId, qlLeadId: qlLead.id, opsLeadId: opsLead.id };
  const now = Date.now();
  const iso = (ms) => new Date(ms).toISOString();

  // ---- 1. Running Pinned Task with Real `answerApproval` Structured Q&A JSON Input bound to R2 ----
  const runningQa = ledger.createTask({
    projectId,
    title: '战役 4A：拆 ql.scan 与 _plugin_ops 锁扣，大刀拔除 ql-table/expr、registry/、authoring/',
    goal: '拆解 `ql.scan` 对旧版 `expr/` 与 `_plugin_ops` 的锁扣，完成两段切并删除死代码。',
    scope: 'crates/ql-table/** 与 python/tests/**；保留公开 API 零回归。',
    acceptance: '- `cargo test --workspace --locked` 全绿\n- Python 全量 parity 回归误差 `max_abs_diff = 0`',
    loginId: claudeLogin.id,
    tier: 'standard',
  }, USER);
  ids.runningQa = runningQa.id;
  ledger.queueTask(runningQa.id, USER);

  const qaR1 = ledger.createRun(runningQa.id, {
    login: claudeLogin,
    machine,
    expectedRevision: runningQa.revision,
    snapshot: { executor: 'claude', tier: 'standard', brief: 'R1 前置边界盘点', timeout_ms: 600_000 },
  }, USER);
  ledger.markRunRunning(qaR1.id);
  ledger.settleRun(qaR1.id, 0, {
    status: 'waiting',
    summary: '已完成前置产物核验与 7 个阻塞边界梳理，等待确认 4B 是否按两段切一次性推进。',
    ask: [{
      question: '4B 是否按「两段切」立项（scan 自包含速推 AST + 回调平直迁 SourceExpr，约 2–3K 新行换取 ~30K 行删除），还是先只做 ~300 行无争议死代码清理？',
      about: '战役 4B 的范围与顺序',
      options: ['立项两段切（推荐）', '先做 ~300 行死代码清理'],
      recommend: 0,
    }],
  }, { usage: [{ model: 'claude-sonnet', inputTokens: 12400, outputTokens: 980, cacheReadTokens: 0, cacheWriteTokens: 0 }] });

  // Open & answer approval via real ledger API so `task_input` holds authentic JSON Q&A payload.
  const qaApprovalId = ledger.openApproval(runningQa.id, [{
    question: '4B 是否按「两段切」立项（scan 自包含速推 AST + 回调平直迁 SourceExpr，约 2–3K 新行换取 ~30K 行删除），还是先只做 ~300 行无争议死代码清理？',
    about: '战役 4B 的范围与顺序',
    options: ['立项两段切（推荐）', '先做 ~300 行死代码清理'],
    recommend: 0,
  }], USER);
  const fullQaAnswer = [
    '立项两段切（推荐） —— 请直接沿用本热会话，基于已推送的 `dc0562c2` 在 `refactor/ql-lean-fast-core` 上一次性完成「两段切 + 整块拔除 `expr/`/`registry/`/`authoring/`」并按 `done` 结案（暂不合入 `main`）：',
    '',
    '1. **明确拍板全部 7 个阻塞边界（不再二次停顿）**',
    '   - 实现自包含的 `ql.scan` 速推 AST（~700–850 LOC，覆盖现有 57-op + `cast` + `RowOp` 7 variants），确保全部 ~86 个 `ql.scan` 速推用例与批流推进等价全绿；',
    '   - 将回调平面（`python_functions.rs`、`stream_projection.rs`、`polars_bridge/callbacks.rs`）迁离 `ql_table::expr::callback` 与 `authoring::BatchCallbacks`，改为独立的极简回调描述符。',
    '2. **解 `expr ⇄ registry` 循环与 `tbl-engine` 内部脱钩**',
    '   - `tbl-engine` 属于纯内部私有 workspace crate（下游 `engine-backtest` 核实零依赖内部核心 Rust crate），全权允许将 `tbl_engine::engine::program::OpRef / KernelBinder` 改为紧凑独立的内部算子枚举。',
    '3. **整块大刀清理并全量验收推送 `origin refactor/ql-lean-fast-core`**',
    '   - 彻底 `git rm -rf` 删除 `crates/ql-table/src/expr/**`、`crates/ql-table/src/registry/**` 与 `crates/ql-python/src/authoring/**`，本轮净删 ~25,000–32,000+ SLOC；',
    '   - `cargo fmt --all --check`、`cargo clippy --workspace --all-targets -- -D warnings`、`cargo test --workspace --locked --no-fail-fast` 与 Python 全量 parity 回归 `max_abs_diff = 0`。',
  ].join('\n');
  ledger.answerApproval(qaApprovalId, [fullQaAnswer], 'console', 'console');
  const qaR2 = await launched(runningQa.id, 2);
  // Seed live tool events on R2 so Real-Time Pulse + Live Stream render genuine activity.
  remote.runOf(qaR2.id).stdout = said('已完成前置产物核验、仓库克隆（`dc0562c2`）及隔离虚拟环境初始化，正在完成三路边界调用契约重构。')
    + toolCall('qa-t1', 'Read', { path: 'crates/ql-table/src/scan/ast.rs' })
    + toolDone('qa-t1')
    + toolCall('qa-t2', 'Edit', { path: 'crates/ql-table/src/callbacks/descriptor.rs' })
    + toolDone('qa-t2')
    + toolCall('qa-t3', 'Bash', { command: 'cargo test --workspace --locked --no-fail-fast' });

  // ---- 2. Multi-round Rework + Independent Review Task (`R1 ✓ -> 复核 ✗ -> R2 ●`) ----
  const reworkReview = ledger.createTask({
    projectId,
    leadId: qlLead.id,
    title: '重构算力池自动扩缩容状态机与并发配额守卫',
    goal: '消除节点并发抢占竞态，并补充跨执行器独立复核。',
    acceptance: '并发压测零超卖且独立复核给出 pass 结论。',
    loginId: claudeLogin.id,
    tier: 'standard',
    independentReview: true,
    reviewFocus: '重点核验并发锁粒度与异常回退事务边界',
  }, USER);
  ids.reworkReview = reworkReview.id;
  ledger.queueTask(reworkReview.id, USER);

  const rwR1 = ledger.createRun(reworkReview.id, {
    login: claudeLogin,
    machine,
    expectedRevision: reworkReview.revision,
    snapshot: { executor: 'claude', tier: 'standard', brief: 'R1 状态机改造初稿', timeout_ms: 600_000 },
  }, USER);
  ledger.markRunRunning(rwR1.id);
  ledger.settleRun(rwR1.id, 0, {
    status: 'done',
    summary: '第一轮完成配额守卫基本改造并推送 PR #129，等待独立复核。',
    artifacts: [
      { kind: 'pr', ref: 'https://github.com/XaineChaeson/tycho/pull/129' },
      { kind: 'commit', ref: 'e82a91f44b890123' },
    ],
  }, { usage: [{ model: 'claude-sonnet', inputTokens: 8200, outputTokens: 640, cacheReadTokens: 0, cacheWriteTokens: 0 }] });

  const rwReg = ledger.registerArtifacts(rwR1.id, [{
    name: 'rework-r1-summary.md',
    bytes: 32,
    sha256: createHash('sha256').update('rework-r1-summary').digest('hex'),
  }]);
  const rev1Task = ledger.createTask({
    projectId,
    parentId: reworkReview.id,
    title: '独立复核 R1：算力池并发配额守卫',
    goal: '核验 R1 的锁边界与回退单测覆盖。',
    loginId: codexLogin.id,
    reviewOf: { taskId: reworkReview.id, runId: rwR1.id, revision: reworkReview.revision, registration: rwReg },
  }, USER);
  ledger.queueTask(rev1Task.id, USER);
  const rev1Run = ledger.createRun(rev1Task.id, {
    login: codexLogin,
    machine,
    expectedRevision: rev1Task.revision,
    snapshot: { executor: 'codex', tier: 'standard', brief: '独立复核 R1', timeout_ms: 600_000 },
  }, USER);
  ledger.markRunRunning(rev1Run.id);
  ledger.settleRun(rev1Run.id, 0, {
    status: 'done',
    summary: '发现并发抢占回退边界未覆盖，打回补充回归测试。',
    verdict: {
      result: 'reject',
      summary: '并发抢占异常路径未释放配额预占槽位',
      violations: [{
        requirement: '异常回退必须原子释放配额槽位',
        evidence: 'service/compute-pool.ts 异常分支未回滚预占计数',
        scope: 'service/compute-pool.ts',
      }],
    },
  }, { usage: [{ model: 'codex', inputTokens: 4200, outputTokens: 410, cacheReadTokens: 0, cacheWriteTokens: 0 }] });
  if (ledger.getTask(rev1Task.id).state === 'ready') ledger.acceptTask(rev1Task.id, '确认打回意见', USER);

  // Trigger R2 rework on `reworkReview` and let the real dispatcher launch it.
  ledger.reworkTask(reworkReview.id, '根据独立复核意见修复异常分支回滚，并补齐并发抢占单测。', reworkReview.revision, USER);
  const rwR2 = await launched(reworkReview.id, 2);
  remote.runOf(rwR2.id).stdout = said('已定位异常回退分支，正在补充并发抢占释放单测。')
    + toolCall('rw-t1', 'Edit', { path: 'service/compute-pool.ts' })
    + toolDone('rw-t1')
    + toolCall('rw-t2', 'Bash', { command: 'node --test tests/compute-pool-concurrency.test.ts' });

  // ---- 3. Waiting Person Task (`等你拍板` anchored branch beneath running) ----
  const waitingDecision = ledger.createTask({
    projectId,
    leadId: opsLead.id,
    title: '核定 GPU 池高峰时段抢占与保留策略',
    goal: '制定高峰期显存水位超过 92% 时的自动降载策略。',
    loginId: claudeLogin.id,
  }, USER);
  ids.waitingDecision = waitingDecision.id;
  ledger.queueTask(waitingDecision.id, USER);
  const wdR1 = ledger.createRun(waitingDecision.id, {
    login: claudeLogin,
    machine,
    expectedRevision: waitingDecision.revision,
    snapshot: { executor: 'claude', tier: 'standard', brief: '调研显存水位策略', timeout_ms: 600_000 },
  }, USER);
  ledger.markRunRunning(wdR1.id);
  ledger.settleRun(wdR1.id, 0, {
    status: 'waiting',
    summary: '已收集近 14 天显存峰值分布，需要拍板自动降载阈值策略。',
    ask: [{
      question: '高峰期 A100 节点显存超 92% 时，是否自动把低优先级批量回测切到弹性算力池？',
      about: '避免线上推理抢占 OOM',
      options: ['自动切换并留审计记录（推荐）', '仅告警不自动切换'],
      recommend: 0,
    }],
  }, { usage: [{ model: 'claude-sonnet', inputTokens: 3400, outputTokens: 320, cacheReadTokens: 0, cacheWriteTokens: 0 }] });
  ledger.openApproval(waitingDecision.id, [{
    question: '高峰期 A100 节点显存超 92% 时，是否自动把低优先级批量回测切到弹性算力池？',
    about: '避免线上推理抢占 OOM',
    options: ['自动切换并留审计记录（推荐）', '仅告警不自动切换'],
    recommend: 0,
  }], USER);

  // ---- 4. Held Task (`已停住` anchored branch with 1-click resume) ----
  const heldTask = ledger.createTask({
    projectId,
    leadId: opsLead.id,
    title: '核查 srv47-210 夜间快照同步熔断告警',
    goal: '定位连续心跳超时原因并恢复增量同步。',
    loginId: claudeLogin.id,
  }, USER);
  ids.heldTask = heldTask.id;
  ledger.queueTask(heldTask.id, USER);
  ledger.holdTask(heldTask.id, '熔断已打开：连续 3 次节点心跳超时，请确认节点健康后恢复', USER);

  // ---- 5. Done Task with PR, Commit, Reports & Registered Deliverables ----
  const doneDeliverables = ledger.createTask({
    projectId,
    leadId: qlLead.id,
    title: '交付 Wave 2F 实时线程状态机与拍板输入排版（PR #128）',
    goal: '完成五维紧凑驾驶舱、结构化拍板输入渲染及全视口视觉验收。',
    acceptance: '6 张 Edge 实拍与全量 CI 门禁全绿。',
    loginId: claudeLogin.id,
    independentReview: true,
  }, USER);
  ids.doneDeliverables = doneDeliverables.id;
  ledger.queueTask(doneDeliverables.id, USER);
  const doneRun = ledger.createRun(doneDeliverables.id, {
    login: claudeLogin,
    machine,
    expectedRevision: doneDeliverables.revision,
    snapshot: { executor: 'claude', tier: 'standard', brief: 'Wave 2F 交付', timeout_ms: 600_000 },
  }, USER);
  ledger.markRunRunning(doneRun.id);
  const doneReportMd = '# Wave 2F 视觉与门禁核验报告\n\n- 双带驾驶舱高度稳定控制在 `124px`\n- 拍板 JSON 已彻底转为结构化 Markdown 渲染\n- 6 张 Edge 实拍逐张目视通过';
  ledger.settleRun(doneRun.id, 0, {
    status: 'done',
    summary: '已完成实时线程显式状态机、五维紧凑驾驶舱与拍板 JSON 渲染修复，全部单测与 Edge E2E 全绿。',
    artifacts: [
      { kind: 'pr', ref: 'https://github.com/XaineChaeson/tycho/pull/128' },
      { kind: 'branch', ref: 'fix/v1.3.1-ui-wave2f-thread-cockpit' },
      { kind: 'commit', ref: 'dc0562c299123456' },
      { kind: 'report', ref: '最后一条消息' },
      { kind: 'file', ref: 'wave2f-audit-summary.md' },
      { kind: 'file', ref: 'cockpit-metrics.json' },
    ],
  }, {
    finalReply: doneReportMd,
    usage: [{ model: 'claude-sonnet', inputTokens: 9600, outputTokens: 1120, cacheReadTokens: 0, cacheWriteTokens: 0 }],
  });

  const regFiles = [
    { name: 'wave2f-audit-summary.md', content: doneReportMd },
    { name: 'cockpit-metrics.json', content: JSON.stringify({ heightPx: 124, overflowPx: 0 }, null, 2) },
  ];
  const doneReg = ledger.registerArtifacts(doneRun.id, regFiles.map((file) => {
    const bytes = Buffer.byteLength(file.content, 'utf8');
    return { name: file.name, bytes, sha256: createHash('sha256').update(file.content).digest('hex') };
  }));
  const regDir = registrationDir(dataDir, doneRun.id, doneReg);
  mkdirSync(regDir, { recursive: true });
  for (const file of regFiles) writeFileSync(join(regDir, file.name), file.content, 'utf8');

  const doneRev = ledger.createTask({
    projectId,
    parentId: doneDeliverables.id,
    title: '独立复核：Wave 2F 状态机与拍板输入渲染',
    goal: '独立复核 PR #128',
    loginId: codexLogin.id,
    reviewOf: { taskId: doneDeliverables.id, runId: doneRun.id, revision: doneDeliverables.revision, registration: doneReg },
  }, USER);
  ledger.queueTask(doneRev.id, USER);
  const doneRevRun = ledger.createRun(doneRev.id, {
    login: codexLogin,
    machine,
    expectedRevision: doneRev.revision,
    snapshot: { executor: 'codex', tier: 'standard', brief: '独立复核 PR #128', timeout_ms: 600_000 },
  }, USER);
  ledger.markRunRunning(doneRevRun.id);
  ledger.settleRun(doneRevRun.id, 0, {
    status: 'done',
    summary: '独立复核通过，无裸 JSON 或布局回归。',
    verdict: { result: 'pass', summary: '全部验收标准满足' },
  }, { usage: [{ model: 'codex', inputTokens: 3200, outputTokens: 280, cacheReadTokens: 0, cacheWriteTokens: 0 }] });
  if (ledger.getTask(doneRev.id).state === 'ready') ledger.acceptTask(doneRev.id, '复核完成', USER);
  if (ledger.getTask(doneDeliverables.id).state === 'ready') {
    ledger.acceptTask(doneDeliverables.id, '6 张实拍与门禁核验通过', USER, { withoutReview: true });
  }
  // A stopped follow-up keeps the whole tree open after the parent is archived.
  ledger.setTaskThreadState(doneDeliverables.id, { archived: true }, USER);
  const followUp = ledger.createTask({
    projectId, parentId: doneDeliverables.id, title: '复核补充材料', goal: '核对补充说明', loginId: claudeLogin.id,
  }, USER);
  ids.followUp = followUp.id;
  ledger.queueTask(followUp.id, USER);
  ledger.holdTask(followUp.id, '等待补充说明', USER);

  // ---- 6. Ready Task awaiting Owner Acceptance (overview micro-projection) ----
  const readyOwner = ledger.createTask({
    projectId,
    leadId: opsLead.id,
    title: '审阅集群监控看板阈值微调',
    goal: '微调告警静默窗口，降低夜间误报。',
    loginId: claudeLogin.id,
    ownerAcceptRequired: true,
  }, USER);
  ids.readyOwner = readyOwner.id;
  ledger.queueTask(readyOwner.id, USER);
  const readyRun = ledger.createRun(readyOwner.id, {
    login: claudeLogin,
    machine,
    expectedRevision: readyOwner.revision,
    snapshot: { executor: 'claude', tier: 'standard', brief: '阈值微调', timeout_ms: 600_000 },
  }, USER);
  ledger.markRunRunning(readyRun.id);
  ledger.settleRun(readyRun.id, 0, {
    status: 'done',
    summary: '已将夜间静默窗口调整为 15 分钟并核对历史告警重放。',
    artifacts: [],
  }, { usage: [{ model: 'claude-sonnet', inputTokens: 2100, outputTokens: 190, cacheReadTokens: 0, cacheWriteTokens: 0 }] });

  // Pin `runningQa` and set realistic clocks (2h 3m elapsed on R2).
  const db = new DatabaseSync(join(dataDir, 'ledger.db'));
  try {
    db.prepare('UPDATE task SET thread_pinned = 1 WHERE id = ?').run(runningQa.id);
    db.prepare('UPDATE run SET created_at = ?, started_at = ? WHERE id = ?').run(iso(now - 125 * 60_000), iso(now - 123 * 60_000), qaR2.id);
    db.prepare('UPDATE run SET created_at = ?, started_at = ?, ended_at = ? WHERE id = ?').run(iso(now - 180 * 60_000), iso(now - 178 * 60_000), iso(now - 135 * 60_000), qaR1.id);
    db.prepare('UPDATE run SET created_at = ?, started_at = ? WHERE id = ?').run(iso(now - 19 * 60_000), iso(now - 18 * 60_000), rwR2.id);
    db.prepare('UPDATE run SET created_at = ?, started_at = ?, ended_at = ? WHERE id = ?').run(iso(now - 36 * 60_000), iso(now - 35 * 60_000), iso(now - 30 * 60_000), rev1Run.id);
    const rev1Row = db.prepare('SELECT verdict_json FROM task WHERE id = ?').get(rev1Task.id);
    if (rev1Row && typeof rev1Row.verdict_json === 'string') {
      const parsedVerdict = JSON.parse(rev1Row.verdict_json);
      parsedVerdict.at = iso(now - 30 * 60_000);
      db.prepare('UPDATE task SET verdict_json = ? WHERE id = ?').run(JSON.stringify(parsedVerdict), rev1Task.id);
    }
    db.prepare('UPDATE run SET created_at = ?, started_at = ?, ended_at = ? WHERE id = ?').run(iso(now - 65 * 60_000), iso(now - 64 * 60_000), iso(now - 38 * 60_000), rwR1.id);
    db.prepare('UPDATE run SET created_at = ?, started_at = ?, ended_at = ? WHERE id = ?').run(iso(now - 95 * 60_000), iso(now - 94 * 60_000), iso(now - 42 * 60_000), doneRun.id);
  } finally {
    db.close();
  }

  console.log(JSON.stringify({
    url: `http://127.0.0.1:${service.port}`,
    login: `/login#${service.auth.createLink().credential}`,
    ids,
  }));
} catch (error) {
  console.error(error);
  await stop();
  process.exit(1);
}
