// The whole service for the console's browser smoke test (console/e2e), started as a
// process of its own: a real ledger in a scratch data directory, the fake CLI as the
// Router, a fake instance for the Workers, on whatever port is free. Nothing of the
// owner's is touched: not ~/.tycho, not a service already running on this machine.
// It holds work in the states the pages have to show, prints one JSON line saying where
// it listens and a login link, and runs until its stdin closes.
import './guard.ts';
import { seedWikiRuns } from './wiki-runs-stage.ts';
import { DatabaseSync } from 'node:sqlite';
import { createHash } from 'node:crypto';
import { createInterface } from 'node:readline';
import { formatTaskProjectFilesScope } from '../shared/task-file-scope.ts';
import { writeProjectFileBytes } from '../service/project-files.ts';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { registrationDir } from '../service/releases.ts';
import { computeProviderRegistry } from '../service/compute-providers.ts';
import { openLedger } from '../service/ledger.ts';
import { startService } from '../service/main.ts';
import { windowsCommandLine } from '../service/ptybridge.ts';
import { createTools } from '../service/tools.ts';
import { providerCapabilities, type ComputeInstanceState } from '../shared/compute-provider.ts';
import { fakeRemote } from './fake-remote.ts';
import { seedWave3aKnowledge } from './wave3a-knowledge-stage.ts';
import { seedComposerFixture } from './composer-seed.ts';
import { executionModelProject } from './execution-model-stage.ts';
import { claudeTier, machineLogin, memoryLogins, noAccept, OUTPUT_AVAILABLE, seed, signedInEverywhere, testMachine } from './helpers.ts';
import { LOGIN, MACHINE, until } from './stage.ts';

const FAKE = join(import.meta.dirname, 'fake-claude.mjs');
// The stand-in for `claude setup-token`: the code it takes and the token it prints.
const FAKE_LOGIN = join(import.meta.dirname, 'fake-claude-login.mjs');
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);
const nativeFetch = globalThis.fetch;
globalThis.fetch = (input, init) => {
  const url = new URL(input instanceof Request ? input.url : input);
  if (LOOPBACK_HOSTS.has(url.hostname)) return nativeFetch(input, init);
  if (url.origin === 'https://registry.npmjs.org') {
    return Promise.resolve(Response.json({ version: '1.6.0' }));
  }
  if (url.origin === 'https://api.anthropic.com') {
    if (url.pathname === '/v1/models') {
      return Promise.resolve(Response.json({ data: [{ id: '<模型名>', display_name: '<模型名>' }] }));
    }
    if (url.pathname === '/v1/messages') {
      return Promise.resolve(Response.json({}, { headers: { 'anthropic-ratelimit-unified-7d-utilization': '0.5' } }));
    }
    return Promise.reject(new Error(`Unexpected Anthropic request in smoke test: ${url.pathname}`));
  }
  return Promise.reject(new Error(`Loopback-only console-stage guard blocked external request: ${url.origin}${url.pathname}`));
};
export const STAGE_LOGIN_CODE = 'smoke-code#smoke-state';
const USER = { actor: 'test' };
const line = (value: unknown): string => `${JSON.stringify(value)}\n`;
const said = (text: string): string => line({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text } } });
const toolCall = (id: string, name: string, input: object = {}): string => line({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', id, name, input }] } });
const lineOfResult = (id: string, content: string, failed = false): string => line({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content, is_error: failed }] } });

const toolDone = (id: string, failed = false): string => lineOfResult(id, 'ok', failed);

const dataDir = mkdtempSync(join(tmpdir(), 'tycho-console-e2e-'));
const remote = fakeRemote();
const tools = createTools({
  ledger: undefined as never,
  runner: { interrupt: async () => 'ended', events: () => [], abandon: async () => {} },
  logins: memoryLogins({}),
  machines: undefined as never,
  accept: noAccept,
});
Object.assign(process.env, {
  FAKE_CLAUDE_LOG: join(dataDir, 'fake.log'),
  ...(process.env.TYCHO_MOBILE_SCROLL_STAGE === '1' ? { FAKE_CLAUDE_RELEASE_TURN: join(dataDir, 'finish-chat') } : {}),
  FAKE_CLAUDE_TOOLS: JSON.stringify(tools.names.map((name) => `mcp__tycho__${name}`)),
});

// Register a realistic in-memory Wave 3B compute-pool provider (`cluster-api`) for stage & E2E verification.
const stageComputeStates = new Map<string, ComputeInstanceState>([
  ['gpu-worker-01', 'active'],
  ['gpu-worker-02', 'parked'],
  ['gpu-worker-03', 'active'],
]);
let stageVerifyFirstWakeUnknown = true;
computeProviderRegistry.register({
  kind: 'cluster-api',
  create: () => ({
    kind: 'cluster-api',
    capabilities: providerCapabilities({ wake: true, sleep: true, destroy: false, idempotentOps: true, authoritativeStatus: true }),
    async status(resourceUid) {
      return {
        state: stageComputeStates.get(resourceUid) ?? 'active',
        observedAt: new Date().toISOString(),
        evidence: 'stage-provider-status',
      };
    },
    async wake(req) {
      if (req.resourceUid === 'gpu-worker-03' && stageVerifyFirstWakeUnknown) {
        stageVerifyFirstWakeUnknown = false;
        return { outcome: 'unknown', reason: 'provider timeout unconfirmed' };
      }
      stageComputeStates.set(req.resourceUid, 'active');
      return { outcome: 'confirmed', observedState: 'active', providerOpRef: `op-wake-${req.operationId.slice(-6)}` };
    },
    async sleep(req) {
      stageComputeStates.set(req.resourceUid, 'parked');
      return { outcome: 'confirmed', observedState: 'parked', providerOpRef: `op-sleep-${req.operationId.slice(-6)}` };
    },
    async destroy() {
      return { outcome: 'refused', reason: 'destroy forbidden' };
    },
  }),
}, { replace: true });
const otherLogin = machineLogin('h2', 'claude', { tiers: LOGIN.tiers });
const choiceProbe = process.env.TYCHO_CHOICE_STAGE === '1' ? join(dataDir, 'selections') : undefined;
if (choiceProbe) process.env.FAKE_CLAUDE_CHOICE = choiceProbe;
const executionStage = process.env.TYCHO_EXECUTION_STAGE === '1';
const ownLogin = executionStage ? { ...LOGIN, tiers: { standard: claudeTier('sonnet') } } : LOGIN;
let wikiRuns;
const initial = openLedger(join(dataDir, 'ledger.db'));
try {
  initial.joinMachine({
    id: MACHINE.id, host: MACHINE.host, nodeId: MACHINE.nodeId!, tokenHash: 'token-of-node-h1',
    local: true, platform: 'test', source: null, ephemeral: false,
  }, USER);
  if (process.env.TYCHO_WIKI_RUNS_STAGE === '1') wikiRuns = await seedWikiRuns(initial);
} finally {
  initial.close();
}
const capacityMachines = executionStage || process.env.TYCHO_WAVE3B_STAGE === '1'
  ? Array.from({ length: 7 }, (_, i) => testMachine('worker-' + String(i + 1).padStart(2, '0')))
  : [];
const capacityLogins = capacityMachines.map((machine, i) =>
  machineLogin(machine.id, 'codex', { tiers: {}, maxRuns: i % 2 + 1 }));
seed(dataDir, {
  machines: Object.fromEntries([MACHINE, testMachine('h2'), ...capacityMachines].map(machine => [machine.id, machine])),
  logins: Object.fromEntries([ownLogin, otherLogin, ...capacityLogins].map(login => [login.id, login])),
});


const choiceReport = () => ({
  at: new Date().toISOString(),
  executors: [{ executor: 'claude', installed: true, version: '2.1.309', logged_in: true,
    models: { list: [{ id: 'fixture-A' }, { id: 'fixture-B' }] } }],
});

const service = await startService({
  dataDir,
  ...(process.env.TYCHO_STAGE_CONSOLE_DIST ? { consoleDir: process.env.TYCHO_STAGE_CONSOLE_DIST } : {}),
  claude: [process.execPath, FAKE],
  claudeLogin: {
    commandLine: () => windowsCommandLine([process.execPath, FAKE_LOGIN]),
    env: () => ({ ...process.env, FAKE_LOGIN_GOOD: STAGE_LOGIN_CODE, FAKE_LOGIN_TOKEN: `sk-ant-oat01-${'smokeToken_'.repeat(8)}` }),
  },
  port: 0,
  connect: remote.connect,
  reportedExecutors: choiceProbe ? choiceReport : signedInEverywhere(),
  reportedOutput: () => OUTPUT_AVAILABLE,
  dispatchIntervalMs: 20,
  watchIntervalMs: 20,
  outboxIntervalMs: 20,
  stopWaitMs: 2000,
});

// Chat model reads verify the target machine is connected on the node hub (#217),
// so the choice stage keeps the host machine polling with its synthetic report.
const hostNodeAbort = new AbortController();
const hostNodePoll = choiceProbe ? (async () => {
  let cursor: string | undefined;
  while (!hostNodeAbort.signal.aborted) {
    const cmd = await service.nodes.poll(MACHINE.id, {
      facts: { name: MACHINE.id, hostname: MACHINE.host, platform: 'test', node_id: MACHINE.nodeId! },
      runs: [],
      ...(cursor ? { cursor } : {}),
      executors: choiceReport(),
    }, hostNodeAbort.signal);
    if (!cmd) continue;
    cursor = cmd.id;
    if (cmd.kind === 'probe') service.nodes.report(MACHINE.id, cmd.id, true, choiceReport());
    else service.nodes.report(MACHINE.id, cmd.id, false, 'choice fixture only answers executor probes');
  }
})().catch((err) => { if (!hostNodeAbort.signal.aborted) throw err; }) : undefined;

let stopping = false;
async function stop(): Promise<void> {
  if (stopping) return;
  stopping = true;
  hostNodeAbort.abort();
  await service.stop();
  await hostNodePoll;
  rmSync(dataDir, { recursive: true, force: true });
  process.exit(0);
}
process.stdin.on('end', () => void stop());
process.stdin.on('close', () => void stop());
process.stdin.resume();
for (const signal of ['SIGINT', 'SIGTERM'] as const) process.on(signal, () => void stop());

try {
  const { ledger } = service;
  for (const login of capacityLogins) {
    ledger.noteMachineIdentity(login.id, { quotaOwner: 'v1:stage-capacity', accountLabel: '研发团队订阅' });
    ledger.noteUsage(login.id, [
      { window: 'five_hour', used: 0.28, resetsAt: new Date(Date.now() + 2 * 3600_000).toISOString() },
      { window: 'seven_day', used: 0.16, resetsAt: new Date(Date.now() + 48 * 3600_000).toISOString() },
    ]);
  }

  // Two logins in the project, so its order is something the owner can see and change.
  const projectId = ledger.createProject({ name: '试跑', logins: [ownLogin.id, otherLogin.id] }, USER);
  const task = (title: string, parentId?: string) =>
    ledger.createTask({ projectId, title, goal: `把“${title}”做完。\n\n- 先看现状\n- 再动手`, acceptance: '`npm test` 通过', loginId: ownLogin.id, ...(parentId ? { parentId } : {}) }, USER);
  const launched = (taskId: string) => until(() => {
    const run = ledger.listRuns(taskId).at(-1);
    return run && remote.called('start.sh', run.id) > 0 && ledger.getRun(run.id).state === 'running' && run;
  }, `任务 ${taskId} 启动`);

  const drainLeadInbox = (targetProjectId: string, targetLeadId: string | null): void => {
    ledger.transaction(() => {
      while (true) {
        const taken = ledger.takeNextTurn(targetProjectId, undefined, targetLeadId);
        if (!taken) break;
        ledger.finishMessage(taken.message.id, 'processed');
        for (const attached of taken.attached) ledger.finishMessage(attached.id, 'processed');
      }
    });
  };

  const seedSettledChat = (
    targetProjectId: string,
    targetLeadId: string | null,
    externalId: string,
    ownerText: string,
    replyText: string,
  ): void => {
    ledger.transaction(() => {
      const received = ledger.receiveMessage({
        channel: 'console',
        externalId,
        actor: 'console',
        text: ownerText,
        projectId: targetProjectId,
        ...(targetLeadId ? { leadId: targetLeadId } : {}),
      });
      let replied = false;
      while (true) {
        const taken = ledger.takeNextTurn(targetProjectId, undefined, targetLeadId);
        if (!taken) break;
        if (taken.message.id === received.id) {
          ledger.writeOutbound({ channel: 'console', text: replyText, final: true, replyTo: taken.message.id });
          replied = true;
        }
        ledger.finishMessage(taken.message.id, 'processed');
        for (const attached of taken.attached) ledger.finishMessage(attached.id, 'processed');
      }
      if (!replied) {
        throw new Error(`seedSettledChat(${targetProjectId}, ${externalId}) could not take turn while another turn is processing`);
      }
    });
  };

  // Bulk evidence belongs to its own workspace so ordinary smoke tests keep their original fixtures.
  const wave2 = process.env.TYCHO_WAVE2_STAGE === '1' ? ledger.transaction(() => {
    const archived = ledger.createProject({ name: '上季联调', category: '工程' }, USER);
    ledger.setProjectArchived(archived, true, USER);
    const historyId = ledger.createProject({ name: '交付复盘', category: '工程', logins: [ownLogin.id] }, USER);
    const chatId = ledger.createProject({ name: '发布值班', category: '工程', logins: [ownLogin.id] }, USER);
    const machine = service.machines.get(MACHINE.id)!;
    const settle = (id: string, revision: number, report: string, session: string) => {
      const run = ledger.createRun(id, { login: ownLogin, machine, expectedRevision: revision,
        snapshot: { brief: '交付复核修订 ' + revision, history: [{ summary: '交接前的记录 ' + revision }],
          executor: 'claude', tier: 'standard', machine_uid: machine.uid, timeout_ms: 60_000 } }, USER);
      ledger.markRunRunning(run.id);
      ledger.settleRun(run.id, 0, { status: 'done', summary: report, artifacts: [{ kind: 'report', ref: '最后一条消息' }] },
        { sessionRef: session, finalReply: `# 核验记录\n\n${report}\n\n- 对照当班清单逐项复核。\n- 接班人可以按本轮记录复查。` });
      ledger.acceptTask(id, '已核对记录', USER);
      return run.id;
    };
    ledger.setProjectSources(historyId, [{ kind: 'repo', url: 'https://example.test/release.git' }], USER);
    const instructions = Buffer.from('交接窗口内逐项核验');
    const reference = ledger.createProjectFile({ projectId: historyId, name: '交接核验说明.md', mime: 'text/markdown',
      size: instructions.length, sha256: createHash('sha256').update(instructions).digest('hex'), kind: 'doc', origin: 'owner' });
    writeProjectFileBytes(dataDir, historyId, reference.id, instructions);
    let reportId = '';
    for (let i = 1; i <= 53; i++) {
      const title = i === 53 ? '核对周末上线清单' : `发布窗口复盘 · 第 ${i} 期`;
      const item = ledger.createTask({ projectId: historyId, title, goal: '保留首轮核验记录', scope: i === 53 ? formatTaskProjectFilesScope('核对交接窗口', [reference]) : undefined,
        acceptance: '值班同事能查到记录', loginId: ownLogin.id }, USER);
      ledger.queueTask(item.id, USER);
      settle(item.id, item.revision, '部署记录、回退版本与交接时间已核对。', `stage-thread-${i}`);
      if (i === 53) {
        ledger.continueTask(item.id, '补核交接时段的探针', undefined, USER);
        ledger.updateTask(item.id, { goal: '保存本次上线的核验结果' }, USER);
        settle(item.id, ledger.getTask(item.id).revision, '交接窗口内 12 项探针全部通过，回退包与当前版本已配对。', `stage-thread-${i}`);
        reportId = item.id;
      }
    }
    for (const title of ['每日值班交接', '发布窗口巡检']) {
      const item = ledger.createTask({ projectId: historyId, title, goal: '跟进下一个值班窗口', loginId: ownLogin.id }, USER);
      ledger.queueTask(item.id, USER);
      settle(item.id, item.revision, '本班巡检完成，保留工作线供下班继续。', `stage-duty-${item.id}`);
      ledger.setTaskThreadState(item.id, { pinned: true }, USER);
    }
    let olderFile = '';
    for (let i = 1; i <= 55; i++) {
      const name = i === 1 ? '接班手册.md' : `巡检记录-${String(i).padStart(2, '0')}.md`;
      const bytes = Buffer.from(`# ${name.slice(0, -3)}\n\n先核对当班窗口、已交付的版本与值守人，再更新本班记录。\n\n## 上线窗口\n\n工作日 10:00–16:00。\n\n## 接班前核对\n\n- 查看最近一次回归报告。\n- 确认告警已经交给当班同事。\n`);
      const row = ledger.createProjectFile({ projectId: chatId, name, mime: 'text/markdown', size: bytes.length,
        sha256: createHash('sha256').update(bytes).digest('hex'), kind: 'doc', origin: 'owner', summary: '发布窗口与当班核对项' });
      writeProjectFileBytes(dataDir, chatId, row.id, bytes);
      if (i === 1) olderFile = row.id;
    }
    ledger.ensureSegment(chatId);
    const turn = ledger.receiveMessage({ projectId: chatId, channel: 'console', actor: 'console', externalId: 'stage-check-release', text: '整理今天的交接结果，把还要复查的事项挂到工作线。' });
    ledger.takeNextTurn(chatId);
    const call = 'stage-release-task';
    ledger.startRouterCall({ id: call, projectId: chatId, messageId: turn.id, messageIds: [turn.id], name: 'create_task', contextId: null, request: JSON.stringify({ title: '复查发布窗口内的请求延迟' }) });
    const taskCtx = { actor: 'router', messageId: turn.id, toolCallId: call };
    const card = ledger.createTask({ projectId: chatId, title: '复查发布窗口内的请求延迟', goal: '核对版本切换前后的延迟分布', loginId: ownLogin.id }, taskCtx);
    ledger.finishRouterCall(call, 'returned', '已创建');
    if (process.env.TYCHO_CHAT_IMAGES_STAGE === '1') {
      const task = ledger.createTask({ projectId: chatId, title: '复查值班控制台', goal: '检查桌面布局', loginId: ownLogin.id }, USER);
      ledger.queueTask(task.id, USER);
      const run = settle(task.id, task.revision, '已保存桌面截图。', 'desktop-layout');
      const bytes = readFileSync(join(import.meta.dirname, '../docs/assets/wiki-wide.png'));
      const name = '桌面布局.png';
      const reg = ledger.registerArtifacts(run, [{ name, bytes: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') }]);
      const dir = registrationDir(dataDir, run, reg);
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, name), bytes);
      const image = ledger.createProjectFile({ projectId: chatId, name: '值班页面.png', mime: 'image/png',
        size: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex'), kind: 'artifact', origin: 'router' });
      writeProjectFileBytes(dataDir, chatId, image.id, bytes);
      ledger.writeOutbound({ channel: 'console', replyTo: turn.id, final: true,
        text: '这是复查时保存的页面。\n\n![值班页面](tycho-file://' + image.id + ')' });
    } else {
      ledger.writeOutbound({ channel: 'console', replyTo: turn.id, final: true,
        text: '本次发布的交接记录已整理好。\n\n1. 回退包已归档，值班同事可以从文件台打开手册。\n2. 还需查看切换后的延迟分布，指标名是 `request_duration_seconds_by_deployment_window`。\n\n剩余核验已经登记在下面的工作线。' });
    }
    ledger.finishMessage(turn.id, 'processed');
    // Drain any task-settlement internal notification from `settle()` and seed mobile-scroll
    // turns atomically before commit so the live SessionHost poll cannot take a turn first
    // and silently block `seedSettledChat`.
    drainLeadInbox(chatId, null);
    if (process.env.TYCHO_CHAT_IMAGES_STAGE === '1') {
      seedSettledChat(chatId, null, 'preview-guide', '接班时看哪份材料？', `[接班手册.md](tycho-file://${olderFile})`);
    }
    if (process.env.TYCHO_MOBILE_SCROLL_STAGE === '1') {
      const checks = [
        ['流量切换前的基线', '已对齐旧版本的分位延迟、错误率和采样时段。'],
        ['首批请求的结果', '第一批请求已经完成，成功率和切换前一致。'],
        ['回退包的版本', '已核对回退包的校验值，和交接清单登记的版本相符。'],
        ['当前的延迟分布', '最近一小时有两段并发高峰，检查时请保留各自的时间窗。'],
        ['还在执行的复核', '两个复核线程仍在等待最后一批观测。可以打开实时线程查看执行位置。'],
        ['本班交接记录', '采样窗口、版本和待查事项均已登记。下一个值班窗口继续跟踪异常请求。'],
      ];
      for (const [index, [subject, answer]] of checks.entries()) {
        seedSettledChat(chatId, null, `mobile-shift-${index}`, `请核对${subject}。`, answer!);
      }
    }
    const traceLead = process.env.TYCHO_TRACE_STAGE
      ? ledger.createLead(chatId, { name: '采样复核', charter: '复查交接记录' }, USER).id : null;
    if (traceLead && process.env.TYCHO_TRACE_STAGE === '1') {
      for (const role of [null, traceLead]) {
        for (let i = 1; i <= 40; i++) seedSettledChat(chatId, role, 'trace-' + role + '-' + i,
          '核对第 ' + i + ' 批采样。', '该批采样已登记。' + (i % 5 ? '' : ' release-window-' + 'sampling'.repeat(14)));
      }
    }
    return { historyId, chatId, reportId, olderFile, cardId: card.id, traceLead };
  }) : null;

  // A work with two tasks: one has reported and waits to be accepted, one waits for the owner.
  const work = task('发布新控制台');
  const request = ledger.receiveMessage({ channel: 'console', externalId: 'smoke-tool-trace', actor: 'console', text: '整理设计变量', projectId });
  const traceCall = 'smoke-create-task-call';
  ledger.startRouterCall({ id: traceCall, projectId, messageId: request.id, messageIds: [request.id], contextId: null, name: 'create_task', request: '{"title":"整理设计变量"}' });
  const ctx = { actor: 'router', messageId: request.id, toolCallId: traceCall };
  const reported = ledger.transaction(() => {
    const created = ledger.createTask({ projectId, parentId: work.id, title: '整理设计变量', goal: '把“整理设计变量”做完。\n\n- 先看现状\n- 再动手', acceptance: '`npm test` 通过', loginId: ownLogin.id }, ctx);
    ledger.queueTask(created.id, ctx);
    return created;
  });
  ledger.finishRouterCall(traceCall, 'interrupted', null);
  const first = await launched(reported.id);
  // Exercise the real final-report endpoint with content whose intrinsic width exceeds
  // both the desktop drawer and a phone. Tables and fenced code must scroll locally.
  const reportPath = '/home/researcher/' + 'project_without_breaks_'.repeat(12) + '/report.md';
  const reportText = [
    '# 宽度验收报告',
    '普通段落应在报告抽屉内换行，不能跟着表格撑宽。'.repeat(8),
    `不间断路径：\`${reportPath}\`。`,
    '| 节点 | 文件路径 | 证据 | 最后一列 |\n|---|---|---|---|\n' + `| Linux | \`${reportPath}\` | ${'proof_without_breaks_'.repeat(12)} | 表格末列可读 |`,
    '\`\`\`text\n' + reportPath + '\n\`\`\`',
    '报告末段可完整阅读。',
  ].join('\n\n');
  const reportReceipt = { status: 'done', summary: '颜色、字号、圆角整理成了**一套变量**。', artifacts: [{ kind: 'commit', ref: 'abc1234' }, { kind: 'report', ref: '最后一条消息' }] };
  Object.assign(remote.runOf(first.id), {
    stdout: said('先看现有的样式。') + toolCall('a', 'Read') + toolDone('a') + toolCall('b', 'Bash') + toolDone('b', true) + said('变量整理好了。')
      + line({ type: 'result', is_error: false, result: reportText + '\n\n\`\`\`receipt\n' + JSON.stringify(reportReceipt) + '\n\`\`\`', session_id: 'worker-session' }),
    exit: 0, pid_alive: false, marked: false, launcher_alive: false,
  });
  await until(() => ledger.getTask(reported.id).state === 'ready', '第一个子任务汇报');
  const reportRunDir = join(dataDir, 'tasks', reported.id, 'runs', first.id);
  mkdirSync(reportRunDir, { recursive: true });
  writeFileSync(join(reportRunDir, 'diff.json'), JSON.stringify({
    source: 'git',
    files: [{ path: 'src/layout.ts', status: 'modified', patch: '@@ -1 +1,2 @@\n const grid = 48;\n+export const columns = 2;' }],
    truncated: false,
  }));
  const asking = task('写冒烟测试', work.id);
  if (process.env.TYCHO_DECISION_READING_STAGE === '1') {
    const rollout = task('核对版本切换方案', work.id);
    ledger.queueTask(rollout.id, USER);
    const approval = ledger.openApproval(rollout.id, [{
      question: '切换默认版本前，**先核对哪些条件**？', about: '根据 `release.md` 的发布记录和本次回退演练决定。',
    }], USER);
    const answer = [
      '**保留已验证的版本**，等值班同事完成下面的核对再切换。',
      '1. 核对 `manifest` 中的版本号和包摘要。\n2. 对照发布记录，确认候选版本与测试记录一致。\n3. 检查回退包是否仍可从值班机读取。',
      '核验结束后再安排交接：',
      '1. 将回退演练的结论附在发布记录中。\n2. 在值班窗口内切换默认版本并观察健康检查。\n3. 确认现场恢复后，记录交接时间。',
    ].join('\n\n');
    ledger.answerApproval(approval, [answer], 'router', 'router');
    ledger.holdTask(rollout.id, '等待交接窗口', USER);
  }
  // Queued and asked in one step: the dispatcher never sees it waiting for a machine.
  ledger.queueTask(asking.id, USER);
  // One option is a whole sentence with a machine's name in it: as long as a Worker may write one.
  ledger.openApproval(asking.id, [{
    question: '冒烟用哪个浏览器？', about: '机器上已经装了 Edge', recommend: 0,
    options: ['Edge', 'Chrome', '两个都跑：先用这台机器上已经装好的 Edge 跑一遍，再到 browser-validation-worker-03.example.test 上用 Chrome 重跑同样的用例，结果分开记'],
  }], USER);

  // Text with nowhere to break: a branch for a title, a path in the reason it stopped for.
  const long = task('feature/console-frontend-rewrite-with-a-branch-name-that-has-no-spaces-anywhere-in-it');
  // Queued and stopped in one step, as above: it is never dispatched.
  ledger.queueTask(long.id, USER);
  ledger.holdTask(long.id, '读不到 /home/researcher/projects/tycho-console/console/node_modules/.vite/deps/_metadata.json', USER);

  // A work that is its own task, at work right now.
  const running = task('修登录页的提示');
  ledger.queueTask(running.id, USER);
  const second = await launched(running.id);
  // A table in what it says, and a command too long for a phone that failed: neither may
  // widen the page, and the failure reads by its state, kept on one line.
  const table = '\n\n| 文件 | 说明 |\n|---|---|\n| `console/src/pages/login_page_with_a_file_name_long_enough_to_overflow_a_phone.tsx` | 登录页 |\n\n';
  const command = 'npm --prefix console run test -- --reporter=verbose src/pages/login.test.tsx src/pages/device-login.test.tsx';
  remote.runOf(second.id).stdout = said(`在看登录页。${table}`) + toolCall('d', 'Bash', { command }) + toolDone('d', true) + toolCall('c', 'Grep');

  // What the chat box's `/` and `@` menus offer this project: skills, knowledge, Wiki pages,
  // files and a pool. Additive, and written as the owner's own changes.
  const composer = await seedComposerFixture(ledger, { dataDir, projectId });
  // One cross-project exchange the owner can read from both ends (docs/design/project-sessions.md
  // §4): 甲项目 sends with the owner's own word behind it, 试跑 answers, and the answer comes back
  // to 甲项目's inbox by itself. The row settles here, once, so the smoke reads a finished exchange
  // rather than a race between it and the Router's turn.
  const neighbour = ledger.createProject({ name: '甲项目', logins: [ownLogin.id] }, USER);
  const asked = ledger.receiveMessage({ channel: 'console', externalId: 'smoke-cross-project', actor: 'console', text: '把排期同步给试跑', projectId: neighbour });
  const delivery = ledger.messageProject(neighbour, projectId, '把这一周的排期同步过来：里程碑与风险各写一句。', { summary: '周排期' }, { actor: 'router', messageId: asked.id });
  ledger.settleProjectMessageReply(ledger.getMessage(delivery.message_id!), {
    status: 'processed',
    replyText: '排期已同步：周三一个里程碑，唯一风险是登录页的改动。',
  });

  // Phase B1 single-level vs two-level showcase seed (100% additive: preserves all existing
  // `试跑` / `甲项目` smoke assertions and keeps `overview.counts.waiting === 1`).
  // Two-level orchestrated team #2: `cluster` (2 active sub-leads + 1 dormant sub-lead).
  const clusterAgentId = ledger.createProject({ name: 'cluster', logins: [ownLogin.id, otherLogin.id] }, USER);
  const clusterOfflineLead = ledger.createLead(clusterAgentId, {
    name: '离线巡检',
    charter: '定期巡检历史存储与清理策略',
    dormant_after_days: 1,
  }, USER);
  const clusterOncallLead = ledger.createLead(clusterAgentId, {
    name: '告警值守',
    charter: '守护 GPU 节点健康、队列异常与熔断告警',
    pinned: true,
  }, USER);
  const clusterScheduleLead = ledger.createLead(clusterAgentId, {
    name: '实验调度',
    charter: '编排批处理训练作业与弹性算力池',
    pinned: true,
  }, USER);

  const clusterHeldTask = ledger.createTask({
    projectId: clusterAgentId,
    leadId: clusterOncallLead.id,
    title: '核查 gpu-03 显存告警与熔断阈值',
    goal: '核对 gpu-03 显存水位与熔断冷却配置，确认是否需要切换算力池。',
    acceptance: '给出显存定位结论与恢复建议',
    loginId: ownLogin.id,
  }, USER);
  ledger.queueTask(clusterHeldTask.id, USER);
  ledger.holdTask(clusterHeldTask.id, '等待确认是否切换至备用弹性池', USER);

  const clusterRunningTask = ledger.createTask({
    projectId: clusterAgentId,
    leadId: clusterScheduleLead.id,
    title: '调优 Q4 因子批量回测队列',
    goal: '按节点显存水位重排回测作业并发窗口，减少队列抖动。',
    acceptance: '并发利用率提升且零 OOM',
    loginId: ownLogin.id,
  }, USER);
  ledger.queueTask(clusterRunningTask.id, USER);
  const clusterRunningRun = await launched(clusterRunningTask.id);
  remote.runOf(clusterRunningRun.id).stdout = said('正在拉取最近 6 小时节点调度指标。')
    + toolCall('cl-1', 'Read', { path: 'cluster/scheduler.toml' })
    + toolDone('cl-1')
    + toolCall('cl-2', 'Bash', { command: 'node scripts/check-queue-balance.ts' });

  seedSettledChat(
    clusterAgentId,
    clusterOncallLead.id,
    'demo-cluster-oncall-1',
    '同步一下今天 GPU 池的健康状况和告警摘要。',
    '当前 2 台常驻节点在线，主调度队列稳定；仅 `gpu-03` 在 11:40 触发一次显存水位预警，已挂起等待确认是否切到弹性算力池。',
  );

  // Two-level orchestrated team #1: `ty` (2 active sub-leads + 1 dormant sub-lead).
  const tyAgentId = ledger.createProject({ name: 'ty', logins: [ownLogin.id, otherLogin.id] }, USER);
  const tyReleaseLead = ledger.createLead(tyAgentId, {
    name: '发布归档',
    charter: '版本打包、回归校验与变更留档',
    dormant_after_days: 1,
  }, USER);
  const tyFrontendLead = ledger.createLead(tyAgentId, {
    name: '前端架构',
    charter: '负责 Console v1 视觉语言、自适应侧栏与实时交互',
    pinned: true,
  }, USER);
  const tyCoreLead = ledger.createLead(tyAgentId, {
    name: '引擎核心',
    charter: '负责账本迁移、调度槽位与 v7 执行隔离',
    pinned: true,
  }, USER);

  seedSettledChat(
    tyAgentId,
    tyFrontendLead.id,
    'demo-ty-frontend-1',
    '把 Console v1 的自适应 1–2 层侧栏树落下来：单层助手不要箭头和多余缩进，双层团队展开后直接展示活跃分管并 1 键直达。',
    '已核对侧栏里的三种操作：\n\n1. **单层直连助手（0 分管）**：保持 `28px` 清爽单行，零折叠箭头、零缩进占位；\n2. **双层团队智能体（≥1 分管）**：行首 `12px` 轻箭头，展开后用 `7%` 细竖线列出活跃分管（`26px` 行高 + 运行/待拍板计数），休眠分管折叠在尾部轻计数；\n3. **1 键直达与坐标高亮**：点击分管直接进入对应 `chat` 或 `work` 并携带 `?lead=`，侧栏精准高亮当前分管行。\n\n右侧实时工作线已同步挂载两项子任务进度，待验收项完成后即可合并。',
  );

  const tyReadyTask = ledger.createTask({
    projectId: tyAgentId,
    leadId: tyFrontendLead.id,
    title: '核对浅色与深色主题的对比度',
    ownerAcceptRequired: true,
    goal: '核验 Console v1 暗浅主题在 1440×900 下的对比度与顶栏 48px 对齐。',
    acceptance: 'WCAG AA 达标且零横向溢出',
    loginId: ownLogin.id,
  }, USER);
  ledger.queueTask(tyReadyTask.id, USER);
  const tyReadyRun = await launched(tyReadyTask.id);
  const tyReadyReceipt = {
    status: 'done',
    summary: '已核对两套主题的正文、状态标签和输入框边界，顶栏对齐到同一条基准线。',
    artifacts: [{ kind: 'commit', ref: 'f1a9c02' }],
  };
  Object.assign(remote.runOf(tyReadyRun.id), {
    stdout: said('正在逐项检查 tokens.css 与 shell 顶栏高度。')
      + toolCall('ty-r1', 'Read', { path: 'console/src/v1/tokens.css' })
      + toolDone('ty-r1')
      + line({
        type: 'result',
        is_error: false,
        result: '对比度与基准线全部通过。\n\n```receipt\n' + JSON.stringify(tyReadyReceipt) + '\n```',
        session_id: 'ty-frontend-ready',
      }),
    exit: 0,
    pid_alive: false,
    marked: false,
    launcher_alive: false,
  });
  await until(() => ledger.getTask(tyReadyTask.id).state === 'ready', 'ty 前端待验收任务汇报');
  // Mark the settled task notification processed so the stage's fake router does not echo a stub reply.
  drainLeadInbox(tyAgentId, tyFrontendLead.id);

  const tyFrontendRunning = ledger.createTask({
    projectId: tyAgentId,
    leadId: tyFrontendLead.id,
    title: '实现自适应 1–2 层侧栏智能体树',
    goal: '单层助手清爽零箭头，双层团队支持 7% 细竖线折叠展开与 1 键直达分管。',
    acceptance: '单双层同屏清晰对照且通过单测',
    loginId: ownLogin.id,
  }, USER);
  ledger.queueTask(tyFrontendRunning.id, USER);
  const tyFrontendRunningRun = await launched(tyFrontendRunning.id);
  remote.runOf(tyFrontendRunningRun.id).stdout = said('正在核对侧栏树折叠持久化与精确坐标高亮。')
    + toolCall('ty-f1', 'Read', { path: 'console/src/v1/shell.tsx' })
    + toolDone('ty-f1')
    + toolCall('ty-f2', 'Grep', { pattern: 'smartLeadHref' })
    + toolDone('ty-f2')
    + toolCall('ty-f3', 'Bash', { command: 'npm --prefix console run test -- src/v1/__tests__/shell.test.tsx' });

  const tyCoreRunning = ledger.createTask({
    projectId: tyAgentId,
    leadId: tyCoreLead.id,
    title: '核验 v7 节点执行隔离探针与信任记录',
    goal: '确认节点启动自检代次与主机外部隔离信任配置一致。',
    acceptance: '隔离授权测试全绿',
    loginId: ownLogin.id,
  }, USER);
  ledger.queueTask(tyCoreRunning.id, USER);
  const tyCoreRunningRun = await launched(tyCoreRunning.id);
  remote.runOf(tyCoreRunningRun.id).stdout = said('正在比对节点上报的启动代次与主机授信记录。')
    + toolCall('ty-c1', 'Read', { path: 'service/execution-isolation.ts' })
    + toolDone('ty-c1')
    + toolCall('ty-c2', 'Bash', { command: 'node --test tests/execution-isolation.test.ts' });

  // Transition the two unpinned dormant leads cleanly via the canonical ledger sweep.
  ledger.dormantSweepLeads(new Date(Date.now() + 2 * 86_400_000));

  // Single-level direct personal agent (0 leads): created last so it sits at the very top of
  // the Agents list, immediately contrasting with the expanded two-level `ty` & `cluster` teams.
  const directAgentId = ledger.createProject({ name: '养生小天才', logins: [ownLogin.id] }, USER);
  seedSettledChat(
    directAgentId,
    null,
    'demo-wellness-1',
    '帮我安排今天下午的护眼和颈椎放松节奏，顺便提醒喝水。',
    '已按你的下午专注时段排好三组轻提醒：\n\n- **14:30** 补水 250 ml，远眺窗外 20 秒\n- **16:00** 颈肩后缩与胸椎伸展 2 分钟\n- **17:30** 起身活动手腕与下背，准备收尾',
  );

  // Wave 3B Compute Pool showcase: redacted `cluster-api` provider + 3 tracked instances
  // (active with idle-too-short guard block, parked ready to wake, unknown with open wake op).
  const nowMs = Date.now();
  ledger.nodePools.createPool({
    id: 'gpu-elastic',
    name: '弹性 GPU 算力池',
    description: '支持按闲置窗口自动休眠与按需唤醒的弹性算力池',
    max_nodes: 4,
    provider_binding: {
      kind: 'cluster-api',
      config: { cluster: 'cn-sh-gpu', namespace: 'tycho-workers' },
      secretRef: 'vault:stage-gpu-token',
    },
  }, USER);
  ledger.computePool.registerInstance({
    poolId: 'gpu-elastic',
    resourceUid: 'gpu-worker-01',
    state: 'active',
    lastIdleAt: new Date(nowMs - 4 * 60_000).toISOString(),
    observedAt: new Date(nowMs - 30_000).toISOString(),
  });
  ledger.computePool.registerInstance({
    poolId: 'gpu-elastic',
    resourceUid: 'gpu-worker-02',
    state: 'parked',
    lastIdleAt: new Date(nowMs - 2 * 3600_000).toISOString(),
    observedAt: new Date(nowMs - 60_000).toISOString(),
  });
  ledger.computePool.registerInstance({
    poolId: 'gpu-elastic',
    resourceUid: 'gpu-worker-03',
    state: 'parked',
    lastIdleAt: new Date(nowMs - 3 * 3600_000).toISOString(),
    observedAt: new Date(nowMs - 120_000).toISOString(),
  });
  await ledger.computePool.requestWake({
    poolId: 'gpu-elastic',
    resourceUid: 'gpu-worker-03',
    operationId: '01M9STAGEWAKEUNKNOWN000001',
    expectedRevision: 1,
  });

  // The capture stage has a separate, finite execution history with known overlapping intervals.
  // Real Run and review records go through the ledger. Backdate their clocks after settlement
  // so a screenshot does not depend on the speed of the workstation or an artificial sleep.
  let waterfallProject: string | undefined;
  if (capacityLogins[0]) {
    const reviewer = capacityLogins[0];
    waterfallProject = ledger.createProject({ name: '发布核验', logins: [ownLogin.id, reviewer.id] }, USER);
    const project = waterfallProject;
    let releaseId = '';
    const lead = ledger.createLead(project, { name: '兼容性核验', charter: '安装与协议验证' }, USER);
    const times: { id: string; queued: number; start: number; end: number }[] = [];
    ledger.transaction(() => {
      function complete(title: string, queued: number, start: number, end: number, parentId?: string,
        reviewOf?: {taskId:string;runId:string;revision:number;registration:string}, attempt?: 'retry' | 'failed') {
        const login = reviewOf ? reviewer : ownLogin;
        const task = ledger.createTask({projectId: project, title, goal:title, parentId, reviewOf, leadId:parentId && !reviewOf ? lead.id : undefined, loginId:login.id}, USER);
        ledger.queueTask(task.id, USER);
        function beginRun() {
          const run = ledger.createRun(task.id, {login, machine:service.machines.get(login.machine!)!, expectedRevision:task.revision,
            snapshot:{executor:login.executor,tier:'standard',brief:title,timeout_ms:60_000}}, USER);
          ledger.markRunRunning(run.id);
          return run;
        }
        if (attempt === 'retry') {
          const failed = beginRun();
          ledger.settleRun(failed.id, 1, null, {reason:'校验命令提前退出'});
          times.push({id:failed.id, queued:queued-6, start:queued-5, end:queued-1});
          ledger.resumeTask(task.id, USER);
        }
        const run = beginRun();
        if (attempt === 'failed') ledger.settleRun(run.id, 1, null, { reason:'报告中的摘要与提交清单不一致' });
        else ledger.settleRun(run.id, 0, {status:'done',summary:title,artifacts:[],
          ...(reviewOf ? {verdict:{result:'pass',summary:'已核对登记摘要'}} : {})}, { usage:[{ model:reviewOf ? 'codex' : 'sonnet', inputTokens:2400, outputTokens:130, cacheReadTokens:0, cacheWriteTokens:0 }] });
        times.push({id:run.id,queued,start,end});
        return { taskId:task.id, runId:run.id, revision:task.revision };
      }
      const release = complete('核对本周发布候选', 0, 2, 36);
      releaseId = release.taskId;
      const build = complete('构建候选包并登记校验值', 2, 5, 17, release.taskId);
      const desktop = complete('检查桌面安装与升级', 12, 14, 25, release.taskId, undefined, 'retry');
      complete('验证节点兼容性', 6, 8, 30, release.taskId);
      const report = Buffer.from('候选包校验值已核对');
      const reg = ledger.registerArtifacts(build.runId,[{name:'核验摘要.txt',bytes:report.length,sha256:createHash('sha256').update(report).digest('hex')}]);
      const dir = registrationDir(dataDir,build.runId,reg);
      mkdirSync(dir, {recursive:true});
      writeFileSync(join(dir,'核验摘要.txt'),report);
      const reviewParent = process.env.TYCHO_REVIEW_PARENT === 'desktop' ? desktop : process.env.TYCHO_REVIEW_PARENT === 'release' ? release : build;
      complete('独立复核构建回执',17,21,33,reviewParent.taskId,{...build,registration:reg});
      if (executionStage) {
        complete('冻结上周审阅基线', -4*1440, -4*1440+1, -4*1440+10);
        complete('归档昨日演练结果', -1440, -1438, -1432);
        const translations = complete('核对控制台中文与英文词包', 3, 6, 12, release.taskId);
        ledger.acceptTask(translations.taskId, '中英文词包核验通过', USER);
        complete('比较运行报告与提交清单', 11, 12, 23, build.taskId, undefined, 'failed');
      }
    });
    const liveRounds: string[] = [];
    if (executionStage) {
      for (const title of ['观察候选版本的错误率', '采集移动端交互轨迹']) {
        const item = ledger.createTask({ projectId: project, parentId: releaseId, title, goal:title, loginId:ownLogin.id }, USER);
        ledger.queueTask(item.id, USER);
        const run = await launched(item.id);
        liveRounds.push(run.id);
      }
    }
    const db = new DatabaseSync(join(dataDir,'ledger.db'));
    try {
      const update = db.prepare('UPDATE run SET created_at=?, started_at=?, ended_at=? WHERE id=?');
      const origin = Date.now() - 40 * 60_000;
      const at = (minute:number) => new Date(origin + minute * 60_000).toISOString();
      for (const item of times) update.run(at(item.queued),at(item.start),at(item.end),item.id);
      for (const [i,id] of liveRounds.entries()) update.run(at(18+i*7),at(20+i*7),null,id);
    } finally { db.close(); }
  }

  if (waterfallProject && process.env.TYCHO_SCHEDULE_STAGE === '1') {
    const projectId = waterfallProject;
    ledger.transaction(() => {
      for (const [index, title] of ['核对值班日志', '等候发布确认'].entries()) {
        const item = ledger.createTask({ projectId, title, goal: title, loginId: ownLogin.id }, USER);
        ledger.queueTask(item.id, USER);
        ledger.scheduleWake(item.id, new Date(Date.now() + (index + 1) * 3_600_000), USER, '到值班窗口后再处理');
      }
    });
  }

  if (wave2) {
    const vault = ledger.wiki.listVaults().find(entry => entry.repo_path === join(dataDir, 'composer-wiki'));
    if (!vault) throw new Error('阶段验收需要已索引的 Wiki');
    const wikiInput = { vault_id: vault.id, path: 'docs/shift.md', proposed_by: 'owner' as const, source: 'console' as const, rationale: '更新接班手册' };
    await ledger.wiki.submitUpdate({ ...wikiInput, new_content: '# 接班手册\n\n交接窗口为工作日。' }, USER);
    await ledger.wiki.submitUpdate({ ...wikiInput, new_content: '# 接班手册\n\n交接窗口为工作日 10:00–16:00。' }, USER);
    if (process.env.TYCHO_WAVE3A_STAGE === '1') {
      await seedWave3aKnowledge(ledger, dataDir, tyAgentId, directAgentId);
      ledger.noteUsage(ownLogin.id, [
        { window: 'five_hour', used: 0.28, resetsAt: new Date(Date.now() + 7_200_000).toISOString() },
        { window: 'seven_day', used: 0.16, resetsAt: new Date(Date.now() + 172_800_000).toISOString() },
      ]);
      for (const [project_id, title] of [
        [wave2.chatId, '交接清单已整理'], [wave2.chatId, '延迟采样已复核'], [wave2.historyId, '周末回退包待核对'],
      ] as const) {
        const row = ledger.outbox.enqueue('wecom', 'markdown', { project_id, title });
        ledger.outbox.markUncertain(row.id, '网关未确认送达，请核对原聊天');
      }
    }
    ledger.setProjectName(neighbour, '排期协作', USER);
    ledger.queueTask(wave2.cardId, USER);
    const inspection = process.env.TYCHO_WAIT_STAGE === '1' ? null : await launched(wave2.cardId);
    if (!inspection) {
      ledger.scheduleWake(wave2.cardId, new Date('2032-01-01T16:30:00Z'), USER, '等低峰窗口复查请求延迟');
    } else {
      remote.runOf(inspection.id).stdout = said('正在读取发布窗口内的请求采样，按切换前后分组。')
        + toolCall('latency-1', 'Read', { file_path: 'observations/release-window.json' }) + toolDone('latency-1')
        + toolCall('latency-2', 'Bash', { command: 'node scripts/summarize-latency.mjs --window release' });
    }
    // The fake Router holds this owner's turn. Send the same read-only tool call it normally
    // makes after the test browser has subscribed, through the real Host HTTP and SSE paths.
    createInterface({ input: process.stdin }).on('line', async (line) => {
      if ((line === 'finish-chat' || line === 'first-delta') && process.env.FAKE_CLAUDE_RELEASE_TURN) {
        writeFileSync(join(dataDir, line), '');
        return;
      }
      if (line !== 'wave2-step' && line !== 'lead-step') return;
      const leadId = line === 'lead-step' ? wave2.traceLead : null;
      // The processing row appears before the fake CLI receives its turn. Its first draft proves delivery.
      await until(() => ledger.listMessages({ projectId: wave2.chatId, limit: 1 }).some(
        row => row.direction === 'out' && row.final === 0 && row.text.length > 0,
      ), '值班回合写入首段回复');
      const token = service.session.toolTokens().find(key => {
        const scope = service.session.scopeOfToken(key);
        return scope?.projectId === wave2.chatId && scope.leadId === leadId;
      });
      if (!token) throw new Error('值班回合尚未启动');
      const result = await fetch(`http://127.0.0.1:${service.port}/tools/call`, {
        method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'list_tasks', arguments: {} }),
      });
      if (!result.ok) throw new Error(`值班工具返回 ${result.status}`);
      const reply = await result.json() as { isError?: boolean; content: { text: string }[] };
      if (reply.isError) throw new Error('值班工具调用被拒绝');
      if (inspection && wave2.traceLead && !leadId) {
        // Feed the same public result through the native Worker's event reader.
        remote.runOf(inspection.id).stdout += toolDone('latency-2') + said('开始做')
          + toolCall('trace-list', 'list_tasks')
          + lineOfResult('trace-list', reply.content[0]!.text) + said('采样图已核对，交接记录已更新。');
      }
    });
  }

  if (process.env.TYCHO_QUOTA_COOLDOWN_STAGE === '1') {
    ledger.restRouterLogin(otherLogin.id, { message: 'rate limit', resetsAt: new Date(Date.now() + 3600_000).toISOString() });
  }
  console.log(JSON.stringify({
    wave2, wikiRuns, choiceProbe,
    imageInputLog: process.env.TYCHO_CHAT_IMAGES_STAGE === '1' ? process.env.FAKE_CLAUDE_LOG : undefined,
    waterfallProject,
    modelProject: process.env.TYCHO_EXECUTION_MODEL_STAGE === '1' ? executionModelProject(ledger, ownLogin, service.machines.get(ownLogin.machine!)!) : undefined,
    url: `http://127.0.0.1:${service.port}`,
    project: projectId,
    neighbour,
    login: ('/login#' + service.auth.createLink().credential),
    extraLogins: [
      '/login#' + service.auth.createLink().credential,
      '/login#' + service.auth.createLink().credential,
    ],
    work: work.id,
    reported: reported.id,
    running: running.id,
    long: long.id,
    composer,
    demo: {
      directAgentId,
      tyAgentId,
      tyFrontendLeadId: tyFrontendLead.id,
      tyCoreLeadId: tyCoreLead.id,
      tyReleaseLeadId: tyReleaseLead.id,
      clusterAgentId,
      clusterOncallLeadId: clusterOncallLead.id,
      clusterScheduleLeadId: clusterScheduleLead.id,
      clusterOfflineLeadId: clusterOfflineLead.id,
    },
  }));} catch (error) {
  console.error(error);
  await service.stop();
  rmSync(dataDir, { recursive: true, force: true });
  process.exit(1);
}
