// Isolated real-Host stage for Wave 2G Chromium Playwright E2E and visual audit:
// Seeds realistic production-density scenarios across both Wave 2G features:
//   1. `multiRound`: 3-round pinned Worker thread (`R1 初始派发` -> `R2 拍板答复` with real
//      `answerApproval` JSON Q&A -> `R3 续跑指令` currently running live) + real persisted tool
//      steps on R1/R2 for on-demand expansion + queued follow-up input (`待下一轮接棒`) at tail.
//   2. `reworkReview`: 2-round independent-review rework thread (`R1 初始派发` -> rejected review
//      -> `R2 复核返工`).
//   3. `singleRound`: 1-round running thread to confirm the all/single mode toggle stays hidden.
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { openLedger } from '../../service/ledger.ts';
import { startService } from '../../service/main.ts';
import { createTools } from '../../service/tools.ts';
import { fakeRemote, receiptOutput } from '../../tests/fake-remote.ts';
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

const dataDir = mkdtempSync(join(tmpdir(), 'tycho-wave2g-e2e-'));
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
    tokenHash: 'token-wave2g-srv47',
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
    name: 'Tycho-Console',
    category: '工程研发',
    pinned: true,
    loginMode: 'all',
    logins: [claudeLogin.id, codexLogin.id],
    sources: [{ kind: 'repo', url: 'https://github.com/XaineChaeson/tycho' }],
  }, USER);
  ledger.setProjectIdentity(projectId, { kind: 'icon', value: 'sparkles', color: 'indigo' }, USER);

  // Seed realistic chat history so mobile chat scroll-lock verification has real scrollable height.
  for (let i = 1; i <= 5; i += 1) {
    const msg = ledger.receiveMessage({
      channel: 'console',
      externalId: `wave2g-chat-seed-${i}`,
      actor: 'console',
      text: `验收记录 #${i}：请核对控制台在 390px 触屏与 1920px 桌面下的排版密度、对比度与多轮执行流表现。`,
      projectId,
    });
    while (true) {
      const taken = ledger.takeNextTurn(projectId, undefined, null);
      if (!taken) break;
      if (taken.message.id === msg.id) {
        ledger.writeOutbound({
          channel: 'console',
          text: `已记录第 ${i} 条核对项：\n\n- 共享图片缩放灯箱采用全屏暗色画布 + 底部悬浮条（热区 ≥ 40px），支持双指捏合与双击 2.5× 放大；\n- 多轮实时流支持按轮次触发类型清晰分段，历史轮默认折叠摘要并按需加载步骤。`,
          final: true,
          replyTo: taken.message.id,
        });
      }
      ledger.finishMessage(taken.message.id, 'processed');
    }
  }

  const ids = { projectId };
  const now = Date.now();
  const iso = (ms) => new Date(ms).toISOString();

  // ---- 1. 3-Round Pinned Worker Thread: R1 初始派发 -> R2 拍板答复 -> R3 续跑指令 (live) + Queued Handoff ----
  const multiRound = ledger.createTask({
    projectId,
    title: 'Wave 2G：手机缩放灯箱与多轮实时执行流分界',
    goal: '盘点全站图片预览灯箱与任务详情实时执行流，实现移动端双指捏合/双击缩放与清晰的多轮派发分界。',
    scope: 'console/src/components/** 与 console/src/v1/**；纯前端零后端迁移。',
    acceptance: '- 390px 手机端双指捏合/双击 2.5× 缩放且零底层穿透滚动\n- 多轮实时流清晰区分初始派发、拍板答复、复核返工与续跑指令',
    loginId: claudeLogin.id,
    tier: 'standard',
  }, USER);
  ids.multiRound = multiRound.id;
  ledger.queueTask(multiRound.id, USER);

  // R1 (初始派发): launch via real dispatcher + settle with real historical tool steps.
  const mr1 = await launched(multiRound.id, 1);
  ids.mr1 = mr1.id;
  const r1ApprovalQuestion = {
    question: '共享图片灯箱的缩放倍率范围与触控控制条规范是否按 1×–5× / 双击 2.5× / 热区 ≥ 40px 落盘？',
    about: 'Wave 2G 手机端缩放交互拍板',
    options: ['按 1×–5× + 双击 2.5× + 暗色悬浮控制条落盘（推荐）', '仅支持桌面滚轮缩放'],
    recommend: 0,
  };
  Object.assign(remote.runOf(mr1.id), {
    stdout: said('已核查全站 5 处图片预览入口（对话附件、Markdown 嵌图、文件台、目录缩略图与任务交付物）及 v0.2.68 多轮时间线源码。')
      + toolCall('mr1-t1', 'Read', { path: 'console/src/components/artifact-preview.tsx' })
      + toolDone('mr1-t1')
      + toolCall('mr1-t2', 'Read', { path: 'console/src/v1/task-detail-pane.tsx' })
      + toolDone('mr1-t2')
      + receiptOutput({
        status: 'waiting',
        summary: '第一轮已完成全站图片灯箱入口盘点与手势几何设计，待主人拍板缩放区间与暗色悬浮条规范。',
        ask: [r1ApprovalQuestion],
      }),
    exit: 0,
    pid_alive: false,
    marked: false,
    launcher_alive: false,
  });
  await until(() => ledger.getRun(mr1.id).state === 'ended', 'multiRound R1 结算');
  await until(() => ledger.listApprovals(multiRound.id).some((a) => a.state === 'open'), 'multiRound R1 拍板卡打开');

  // Answer R1 approval via real ledger API -> creates structured Q&A JSON task_input and launches R2.
  const openApproval = ledger.listApprovals(multiRound.id).find((a) => a.state === 'open');
  const qaAnswer = [
    '确认按 **1×–5×** 缩放区间与双击 `2.5×` 落盘：',
    '',
    '1. 手机端支持双指捏合围绕中心缩放、边界约束单指拖移，画布强制 `touch-action: none` 防穿透；',
    '2. 暗色悬浮控制条热区 `≥ 40px`，含缩放/复位/新标签/下载/关闭，多图切换自动复位。',
  ].join('\n');
  ledger.answerApproval(openApproval.id, [qaAnswer], 'console', 'console');

  // R2 (拍板答复): launches with Q&A input bound, executes steps, settles as `done`.
  const mr2 = await launched(multiRound.id, 2);
  ids.mr2 = mr2.id;
  Object.assign(remote.runOf(mr2.id), {
    stdout: said('已按拍板结论实现 `ImageZoomCanvas` 手势数学引擎与全屏暗色悬浮控制条，并接入交付物截图画廊。')
      + toolCall('mr2-t1', 'Edit', { path: 'console/src/components/image-zoom-canvas.tsx' })
      + toolDone('mr2-t1')
      + toolCall('mr2-t2', 'Bash', { command: 'npx vitest run src/components/image-zoom-lightbox.test.tsx' })
      + toolDone('mr2-t2')
      + receiptOutput({
        status: 'done',
        summary: '第二轮已完成全站共享缩放灯箱（双指捏合 1×–5×、双击 2.5×、边界拖移与 ≥40px 暗色悬浮栏），单测全部通过。',
        artifacts: [{ kind: 'commit', ref: 'a4b9c210f31e' }],
      }),
    exit: 0,
    pid_alive: false,
    marked: false,
    launcher_alive: false,
  });
  await until(() => ledger.getRun(mr2.id).state === 'ended', 'multiRound R2 结算');

  // R3 (续跑指令): continueTask triggers R3 live running + add queued input for tail handoff block!
  const latestRev = ledger.getTask(multiRound.id).revision;
  ledger.continueTask(
    multiRound.id,
    '第三轮请补齐实时执行流多轮派发分界（初始派发 / 拍板答复 / 复核返工 / 续跑指令）、历史轮按需折叠与驾驶舱胶囊联动，并跑完真 Edge 实拍回归。',
    latestRev,
    USER,
  );
  const mr3 = await launched(multiRound.id, 3);
  ids.mr3 = mr3.id;
  remote.runOf(mr3.id).stdout = said('正在推进第三轮多轮实时执行流分界与驾驶舱联动，已完成纯模型单测并正在运行 Edge 全视口实拍回归。')
    + toolCall('mr3-t1', 'Edit', { path: 'console/src/v1/work/round-stream.ts' })
    + toolDone('mr3-t1')
    + toolCall('mr3-t2', 'Edit', { path: 'console/src/v1/work/multi-round-stream.tsx' })
    + toolDone('mr3-t2')
    + toolCall('mr3-t3', 'Bash', { command: 'npx playwright test console/e2e/wave2g-lightbox-multiround-stream.spec.ts' });

  // Add an unconsumed queued follow-up input so `待下一轮接棒` renders at stream tail.
  ledger.addInput(
    multiRound.id,
    '收尾前请顺手核验 `DOCS_PR_BASE=origin/main npm run docs:check` 与 GitHub Actions 三项必验 CI 全部绿灯。',
    USER,
  );

  // ---- 2. Review Rework Task (R1 初始派发 -> Review Rejected -> R2 复核返工) ----
  const reworkReview = ledger.createTask({
    projectId,
    title: '算力池并发配额守卫与复核返工验证',
    goal: '补齐并发抢占异常分支回滚逻辑并完成跨执行器独立复核。',
    acceptance: '并发单测全绿且独立复核通过。',
    loginId: claudeLogin.id,
    tier: 'standard',
    independentReview: true,
  }, USER);
  ids.reworkReview = reworkReview.id;
  ledger.queueTask(reworkReview.id, USER);
  const rwR1 = ledger.createRun(reworkReview.id, {
    login: claudeLogin,
    machine,
    expectedRevision: reworkReview.revision,
    snapshot: { executor: 'claude', tier: 'standard', brief: 'R1 初稿', timeout_ms: 600_000 },
  }, USER);
  ledger.markRunRunning(rwR1.id);
  ledger.settleRun(rwR1.id, 0, {
    status: 'done',
    summary: '第一轮完成并发守卫主路径改造并提交复核。',
    artifacts: [{ kind: 'commit', ref: 'e82a91f44b89' }],
  }, { usage: [{ model: 'claude-sonnet', inputTokens: 3200, outputTokens: 410, cacheReadTokens: 0, cacheWriteTokens: 0 }] });

  const rwReg = ledger.registerArtifacts(rwR1.id, [{
    name: 'rework-summary.md',
    bytes: 20,
    sha256: createHash('sha256').update('rework-summary').digest('hex'),
  }]);
  const revTask = ledger.createTask({
    projectId,
    parentId: reworkReview.id,
    title: '独立复核 R1：算力池并发守卫',
    goal: '复核异常分支锁释放',
    loginId: codexLogin.id,
    reviewOf: { taskId: reworkReview.id, runId: rwR1.id, revision: reworkReview.revision, registration: rwReg },
  }, USER);
  ledger.queueTask(revTask.id, USER);
  const revRun = ledger.createRun(revTask.id, {
    login: codexLogin,
    machine,
    expectedRevision: revTask.revision,
    snapshot: { executor: 'codex', tier: 'standard', brief: '独立复核 R1', timeout_ms: 600_000 },
  }, USER);
  ledger.markRunRunning(revRun.id);
  ledger.settleRun(revRun.id, 0, {
    status: 'done',
    summary: '异常回退路径漏释配额预占，打回返工。',
    verdict: {
      result: 'reject',
      summary: '异常分支未释放预占槽位，需补充并发回归用例',
      violations: [{ requirement: '异常必须释放预占槽位', evidence: 'catch 分支缺失释放调用', scope: 'compute-pool.ts' }],
    },
  }, { usage: [{ model: 'codex', inputTokens: 2100, outputTokens: 220, cacheReadTokens: 0, cacheWriteTokens: 0 }] });
  if (ledger.getTask(revTask.id).state === 'ready') ledger.acceptTask(revTask.id, '确认打回意见', USER);
  ledger.reworkTask(reworkReview.id, '按复核意见修复异常释放逻辑并补回归单测。', reworkReview.revision, USER);
  const rwR2 = await launched(reworkReview.id, 2);
  remote.runOf(rwR2.id).stdout = said('已修复异常分支释放逻辑，正在运行并发压测。')
    + toolCall('rw-t1', 'Bash', { command: 'node --test tests/compute-pool-concurrency.test.ts' });

  // ---- 3. Single-Round Task (verifies All/Current switcher stays hidden) ----
  const singleRound = ledger.createTask({
    projectId,
    title: '单轮文档门禁快检',
    goal: '单轮执行检查文档术语表与路由一致性。',
    loginId: claudeLogin.id,
    tier: 'light',
  }, USER);
  ids.singleRound = singleRound.id;
  ledger.queueTask(singleRound.id, USER);
  const sr1 = await launched(singleRound.id, 1);
  remote.runOf(sr1.id).stdout = toolCall('sr-t1', 'Bash', { command: 'npm run docs:check' });

  // Pin `multiRound` and assign realistic timestamps so round durations read clearly.
  const db = new DatabaseSync(join(dataDir, 'ledger.db'));
  try {
    db.prepare('UPDATE task SET thread_pinned = 1 WHERE id = ?').run(multiRound.id);
    db.prepare('UPDATE run SET created_at = ?, started_at = ?, ended_at = ? WHERE id = ?')
      .run(iso(now - 68 * 60_000), iso(now - 67 * 60_000), iso(now - 49 * 60_000), mr1.id);
    db.prepare('UPDATE run SET created_at = ?, started_at = ?, ended_at = ? WHERE id = ?')
      .run(iso(now - 42 * 60_000), iso(now - 41 * 60_000), iso(now - 27 * 60_000), mr2.id);
    db.prepare('UPDATE run SET created_at = ?, started_at = ? WHERE id = ?')
      .run(iso(now - 9 * 60_000), iso(now - 8 * 60_000), mr3.id);
    db.prepare('UPDATE run SET created_at = ?, started_at = ?, ended_at = ? WHERE id = ?')
      .run(iso(now - 55 * 60_000), iso(now - 54 * 60_000), iso(now - 38 * 60_000), rwR1.id);
    db.prepare('UPDATE run SET created_at = ?, started_at = ?, ended_at = ? WHERE id = ?')
      .run(iso(now - 35 * 60_000), iso(now - 34 * 60_000), iso(now - 30 * 60_000), revRun.id);
    const revRow = db.prepare('SELECT verdict_json FROM task WHERE id = ?').get(revTask.id);
    if (revRow && typeof revRow.verdict_json === 'string') {
      const parsed = JSON.parse(revRow.verdict_json);
      parsed.at = iso(now - 30 * 60_000);
      db.prepare('UPDATE task SET verdict_json = ? WHERE id = ?').run(JSON.stringify(parsed), revTask.id);
    }
    db.prepare('UPDATE run SET created_at = ?, started_at = ? WHERE id = ?')
      .run(iso(now - 14 * 60_000), iso(now - 13 * 60_000), rwR2.id);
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
