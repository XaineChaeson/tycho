// Capture actual Console responses from a disposable host and its local Git Wiki.
import { registry } from '../adapters/registry.ts';
import { ownLoginHere } from '../service/executor-status.ts';
import { ADAPTERS, requireLeadAccess, workerRoleError } from '../adapters/access.ts';
import { createHash } from 'node:crypto';
import { writeProjectFileBytes } from '../service/project-files.ts';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createDemoWikiRepo, createPersonalDemoWiki } from './demo-wiki.ts';
import type { BackupSpace } from '../shared/storage-space.ts';
import type { NodeExecutorReport } from '../shared/node-protocol.ts';
import { USAGE_TASK_PAGE_SIZE } from '../shared/usage.ts';
import { FINAL_MESSAGE_REF } from '../shared/report.ts';
import { captureConsoleIndexes, completeDemoSnapshots } from './demo-snapshots.ts';
import { providerCapabilities, type ComputeInstanceState } from '../shared/compute-provider.ts';
import { computeProviderRegistry } from '../service/compute-providers.ts';
import { routerSubscriptions } from '../service/router-subscriptions.ts';
import { requestedModel } from '../service/router-model.ts';
import { openLedger } from '../service/ledger.ts';
import { startService } from '../service/main.ts';
import { createTools } from '../service/tools.ts';
import { fakeRemote } from '../tests/fake-remote.ts';
import { claudeTier, codexTier, machineLogin, memoryLogins, noAccept, OUTPUT_AVAILABLE, seed, signedInEverywhere, testMachine } from '../tests/helpers.ts';
import { signIn, stageModelFetch, until } from '../tests/stage.ts';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const FAKE_CLAUDE = join(ROOT, 'tests', 'fake-claude.mjs');
const USER = { actor: 'owner' };

function detectReleaseVersion(): string {
  try {
    const changelog = readFileSync(join(ROOT, 'CHANGELOG.md'), 'utf8');
    const match = /^##\s+\[(\d+\.\d+\.\d+)\]/m.exec(changelog);
    if (match?.[1]) return match[1];
  } catch { /* fallback below */ }
  try {
    const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')) as { version?: string };
    if (pkg.version) return pkg.version;
  } catch { /* fallback below */ }
  throw new Error('Cannot determine the demo release version');
}

export const RELEASE_VERSION = detectReleaseVersion();

const ndjson = (v: unknown): string => `${JSON.stringify(v)}\n`;
const said = (text: string): string => ndjson({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text } } });
const toolCall = (id: string, name: string, input: object = {}): string => ndjson({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', id, name, input }] } });
const toolDone = (id: string, failed = false): string => ndjson({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: failed ? 'AssertionError: retry delay exceeded the limit' : 'ok', is_error: failed }] } });

export async function collectSeed(lang: 'en' | 'zh'): Promise<{ projectId: string; workId: string; seedMap: Record<string, unknown> }> {
  const s = (zh: string, en: string): string => lang === 'en' ? en : zh;
  const dataDir = mkdtempSync(join(tmpdir(), 'tycho-demo-seed-'));
  // The host's own skills directory (`<dataDir>/skills/<slug>/SKILL.md`). One skill is global and
  // one is bound to the demo project, so the skills page shows both a project scope and a switch.
  const demoSkills = [
    { slug: 'release-hygiene', name: s('发布卫生检查', "Release checklist"), description: s('发版前核对变更说明、迁移步骤与回滚路径。', "Check the release notes, migration steps and rollback instructions."),
      body: s('## 在哪里做\n在项目的发布任务里，改动发出之前。\n\n## 按什么顺序\n1. 读 `CHANGELOG.md` 的 Unreleased 段。\n2. 核对迁移与回滚两条路径都写了。\n3. 只报告缺口，不替主人改写正文。\n', "## Where\nIn the release thread before submitting a change.\n\n## Checks\n1. Read the Unreleased heading of CHANGELOG.md.\n2. Verify the migration and rollback instructions.\n3. Report missing evidence to the owner.") },
    { slug: 'webhook-triage', name: s('Webhook 抖动排查', "Webhook triage"), description: s('回调队列积压或重试异常时，按固定顺序定位。', "Trace an unexpected retry or a growing callback queue."),
      body: s('## 在哪里做\nEU 集群的支付回调与出站 Webhook 链路。\n\n## 按什么顺序\n1. 看退避上限与随机抖动系数。\n2. 看联合幂等键是否唯一。\n3. 留下原始日志再改代码。\n', "## Where\nEU payment callbacks.\n\n## Checks\n1. Inspect the backoff cap and jitter.\n2. Check idempotency keys.\n3. Save the original logs before editing.") },
  ];
  for (const skill of demoSkills) {
    mkdirSync(join(dataDir, 'skills', skill.slug), { recursive: true });
    writeFileSync(join(dataDir, 'skills', skill.slug, 'SKILL.md'),
      `---\nname: ${JSON.stringify(skill.name)}\ndescription: ${JSON.stringify(skill.description)}\n---\n\n${skill.body}`, 'utf8');
  }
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
    FAKE_CLAUDE_TOOLS: JSON.stringify(tools.names.map((n: string) => `mcp__tycho__${n}`)),
  });

  const gpuMachine = { ...testMachine('linux-gpu-01'), host: 'linux-gpu-01', note: s('主构建与 GPU 算力节点 · 上海研发中心一号工作站', "Build and GPU node · Shanghai engineering workstation 1") };
  const macMachine = { ...testMachine('macbook-pro'), host: 'macbook-pro', note: s('随身开发与跨模型审阅节点', "Development and independent review") };
  const winMachine = { ...testMachine('win-workstation'), host: 'win-workstation', note: s('桌面端与本地验证工作站', "Desktop verification workstation") };

  const allTiers = {
    standard: claudeTier('/tiers/standard.json'),
    light: claudeTier('/tiers/light.json'),
  };
  const primaryLogin = { ...machineLogin('linux-gpu-01', 'claude', { tiers: allTiers }), id: 'work-claude', name: 'Work Claude Pro' };
  const secondaryLogin = { ...machineLogin('macbook-pro', 'codex', { tiers: { standard: codexTier('gpt-5'), light: codexTier('gpt-5-mini') } }), id: 'mac-codex', name: 'Mac Codex' };

  const initDb = openLedger(join(dataDir, 'ledger.db'));
  try {
    if (lang === 'en') {
      const directory = join(dataDir, 'personal-wiki');
      createPersonalDemoWiki(directory);
      await initDb.wiki.createVault({ name: 'Local Wiki', repo_path: directory, branch: 'main',
        is_default: true, default_access: 'all_projects', autoSync: true }, USER);
    }
    initDb.joinMachine({ id: gpuMachine.id, host: gpuMachine.host, nodeId: gpuMachine.nodeId!, tokenHash: 'tok-gpu', local: true, platform: 'linux 6.8 x64', source: null, ephemeral: false }, USER);
    initDb.joinMachine({ id: macMachine.id, host: macMachine.host, nodeId: macMachine.nodeId!, tokenHash: 'tok-mac', local: false, platform: 'darwin 24.3 arm64', source: null, ephemeral: false }, USER);
    initDb.joinMachine({ id: winMachine.id, host: winMachine.host, nodeId: winMachine.nodeId!, tokenHash: 'tok-win', local: false, platform: 'win32 10.0 x64', source: null, ephemeral: false }, USER);
  } finally {
    initDb.close();
  }

  seed(dataDir, {
    machines: { 'linux-gpu-01': gpuMachine, 'macbook-pro': macMachine, 'win-workstation': winMachine },
    logins: { 'work-claude': primaryLogin, 'mac-codex': secondaryLogin },
  });

  // Bootstrap the scripted tasks, then expose the per-machine reports to the actual Console readers.
  const bootstrap = signedInEverywhere();
  const reports = new Map<string, NodeExecutorReport>();
  const service = await startService({
    dataDir,
    claude: [process.execPath, FAKE_CLAUDE],
    modelFetch: stageModelFetch,
    port: 0,
    connect: remote.connect,
    reportedExecutors: id => reports.get(id) ?? bootstrap(),
    reportedOutput: () => OUTPUT_AVAILABLE,
    dispatchIntervalMs: 20,
    watchIntervalMs: 20,
    outboxIntervalMs: 20,
    stopWaitMs: 2000,
  });

  // Register a deterministic in-memory Wave 3B compute-pool provider for the real Demo ledger snapshot.
  const demoComputeStates = new Map<string, ComputeInstanceState>([
    ['gpu-worker-01', 'active'],
    ['gpu-worker-02', 'parked'],
    ['gpu-worker-03', 'active'],
  ]);
  let demoVerifyFirstWakeUnknown = true;
  computeProviderRegistry.register({
    kind: 'cluster-api',
    create: () => ({
      kind: 'cluster-api',
      capabilities: providerCapabilities({ wake: true, sleep: true, destroy: false, idempotentOps: true, authoritativeStatus: true }),
      async status(resourceUid) {
        return {
          state: demoComputeStates.get(resourceUid) ?? 'active',
          observedAt: new Date().toISOString(),
          evidence: 'demo-provider-status',
        };
      },
      async wake(req) {
        if (req.resourceUid === 'gpu-worker-03' && demoVerifyFirstWakeUnknown) {
          demoVerifyFirstWakeUnknown = false;
          return { outcome: 'unknown', reason: 'provider timeout unconfirmed' };
        }
        demoComputeStates.set(req.resourceUid, 'active');
        return { outcome: 'confirmed', observedState: 'active', providerOpRef: `op-wake-${req.operationId.slice(-6)}` };
      },
      async sleep(req) {
        demoComputeStates.set(req.resourceUid, 'parked');
        return { outcome: 'confirmed', observedState: 'parked', providerOpRef: `op-sleep-${req.operationId.slice(-6)}` };
      },
      async destroy() {
        return { outcome: 'refused', reason: 'destroy forbidden' };
      },
    }),
  }, { replace: true });

  try {
    const { ledger } = service;
    service.settings.set('ui.locale', lang === 'en' ? 'en' : 'zh-CN', USER);
    service.settings.set('push.quietHoursEnabled', true, USER);

    // Two-level orchestrated agents (`ty` and `cluster`, each with active + dormant sub-leads)
    // alongside a zero-lead direct personal agent (`养生小天才`) to showcase adaptive 1-2 level sidebar trees.
    const p1 = ledger.createProject({ name: 'ty', logins: [primaryLogin.id, secondaryLogin.id], category: s('核心业务', "Product engineering"), pinned: true }, USER);
    const p2 = ledger.createProject({ name: 'cluster', logins: [primaryLogin.id], category: s('基础设施', "Infrastructure"), pinned: false }, USER);
    const tyReleaseLead = ledger.createLead(p1, {
      name: s('发布归档', "Release archive"),
      charter: s('版本打包、回归校验与变更留档', "Package releases and record regression results"),
      dormant_after_days: 1,
    }, USER);
    const tyFrontendLead = ledger.createLead(p1, {
      name: s('前端架构', "Frontend"),
      charter: s('负责 Console v1 视觉语言、自适应侧栏与实时交互', "Console design, navigation and live interactions"),
      pinned: true,
    }, USER);
    const tyCoreLead = ledger.createLead(p1, {
      name: s('引擎核心', "Engine"),
      charter: s('负责账本迁移、调度槽位与节点执行隔离', "Ledger migrations, dispatch slots and node isolation"),
      pinned: true,
    }, USER);
    const clusterOfflineLead = ledger.createLead(p2, {
      name: s('离线扩容', "Capacity"),
      charter: s('低峰期弹性实例扩容与批量预热', "Prepare spare instances during low load"),
      dormant_after_days: 1,
    }, USER);
    const clusterScheduleLead = ledger.createLead(p2, {
      name: s('GPU 调度', "GPU scheduling"),
      charter: s('多机显存均衡与高优作业队列调度', "Balance GPU memory and schedule urgent jobs"),
      pinned: true,
    }, USER);
    const clusterOncallLead = ledger.createLead(p2, {
      name: s('集群值守', "On call"),
      charter: s('节点心跳、算力池休眠巡检与告警处置', "Check node heartbeats and sleeping pools"),
      pinned: true,
    }, USER);
    void tyReleaseLead;
    void clusterOfflineLead;
    void clusterOncallLead;
    // Transition unpinned dormant leads via canonical ledger sweep.
    ledger.dormantSweepLeads(new Date(Date.now() + 2 * 86_400_000));
    const p3 = ledger.createProject({ name: s('养生小天才', "Daily companion"), logins: [primaryLogin.id], pinned: true }, USER);
    ledger.transaction(() => {
      const yesterday = ledger.receiveMessage({
        projectId: p3, channel: 'console', actor: 'console', externalId: 'demo-wellness-yesterday',
        text: s('昨天散步了半小时。', 'Yesterday I walked for half an hour.'),
      });
      ledger.takeNextTurn(p3);
      // Reopening the old topic must show one confirmed answer under the same reply key.
      ledger.writeOutbound({ channel: 'console', replyTo: yesterday.id, final: false,
        text: s('昨天散步了半小时。', 'You walked for half an hour yesterday.') });
      ledger.writeOutbound({ channel: 'console', replyTo: yesterday.id, final: false,
        text: s('昨天散步了半小时。已记入', 'You walked for half an hour yesterday. I added it') });
      ledger.writeOutbound({ channel: 'console', replyTo: yesterday.id, final: true,
        text: s('昨天散步了半小时。已记入本周的活动记录。', 'You walked for half an hour yesterday. I added it to your weekly activity log.') });
      ledger.finishMessage(yesterday.id, 'processed');
      ledger.newTopic(p3, USER);
      const wellnessMsg = ledger.receiveMessage({
        channel: 'console',
        externalId: 'demo-wellness-1',
        actor: 'console',
        text: s('帮我安排今天下午的护眼和颈椎放松节奏，顺便提醒喝水。', "Plan afternoon screen breaks and remind me to drink water."),
        projectId: p3,
      });
      while (true) {
        const taken = ledger.takeNextTurn(p3, undefined, null);
        if (!taken) break;
        if (taken.message.id === wellnessMsg.id) {
          ledger.writeOutbound({
            channel: 'console',
            text: s('已按你的下午专注时段排好三组轻提醒：\n\n- **14:30** 补水 250 ml，远眺窗外 20 秒\n- **16:00** 颈肩后缩与胸椎伸展 2 分钟\n- **17:30** 起身活动手腕与下背，准备收尾', "I have scheduled three reminders:\n\n- **14:30** Refill your glass and look outside for 20 seconds.\n- **16:00** Take a two-minute stretch break.\n- **17:30** Stand up and take a short walk."),
            final: true,
            replyTo: taken.message.id,
          });
        }
        ledger.finishMessage(taken.message.id, 'processed');
      }
    });

    // Wave 3B Compute Pool showcase: redacted `cluster-api` provider + 3 tracked instances
    // (active with idle-too-short guard block, parked ready to wake, unknown with open wake op).
    const demoNowMs = Date.now();
    ledger.nodePools.createPool({
      id: 'gpu-elastic',
      name: s('弹性 GPU 算力池', "Elastic GPU pool"),
      description: s('支持按闲置窗口自动休眠与按需唤醒的弹性算力池', "Sleep idle machines and wake them for queued work"),
      max_nodes: 4,
      provider_binding: {
        kind: 'cluster-api',
        config: { cluster: 'cn-sh-gpu', namespace: 'tycho-workers' },
        secretRef: 'vault:demo-gpu-token',
      },
    }, USER);
    ledger.computePool.registerInstance({
      poolId: 'gpu-elastic',
      resourceUid: 'gpu-worker-01',
      state: 'active',
      lastIdleAt: new Date(demoNowMs - 4 * 60_000).toISOString(),
      observedAt: new Date(demoNowMs - 30_000).toISOString(),
    });
    ledger.computePool.registerInstance({
      poolId: 'gpu-elastic',
      resourceUid: 'gpu-worker-02',
      state: 'parked',
      lastIdleAt: new Date(demoNowMs - 2 * 3600_000).toISOString(),
      observedAt: new Date(demoNowMs - 60_000).toISOString(),
    });
    ledger.computePool.registerInstance({
      poolId: 'gpu-elastic',
      resourceUid: 'gpu-worker-03',
      state: 'parked',
      lastIdleAt: new Date(demoNowMs - 3 * 3600_000).toISOString(),
      observedAt: new Date(demoNowMs - 120_000).toISOString(),
    });
    await ledger.computePool.requestWake({
      poolId: 'gpu-elastic',
      resourceUid: 'gpu-worker-03',
      operationId: '01M9DEMOWAKEUNKNOWN0000001',
      expectedRevision: 1,
    });
    // One directory skill is bound to the demo project, the other stays global. The binding is the
    // same ledger row `PUT /api/skills/registry/:slug` writes for the console.
    ledger.putSkillBinding('webhook-triage', { enabled: true, loading: 'resident', project_ids: [p1], roles: [], machine_ids: null }, USER);

    const launched = (taskId: string) => until(() => {
      const run = ledger.listRuns(taskId).at(-1);
      return run && remote.called('start.sh', run.id) > 0 && ledger.getRun(run.id).state === 'running' && run;
    }, `task ${taskId} launched`).catch(error => {
      const task = ledger.getTask(taskId);
      throw new Error(`Demo task "${task.title}" did not launch (state=${task.state}, reason=${task.reason})`, { cause: error });
    });

    // Keep settlement notices out of the walkthrough project’s owner queue.
    const history: string[] = [];
    ledger.transaction(() => {
      for (let i = 1; i <= USAGE_TASK_PAGE_SIZE + 1; i++) {
        const title = s('核对回调延迟 · 第 ' + i + ' 批', 'Check callback latency · batch ' + i);
        const goal = s('核对本批回调的耗时分布。', 'Check latency across this batch of callbacks.');
        const summary = s('已核对本批回调，未发现超时。', 'No timeouts in this batch.');
        const task = ledger.createTask({ projectId: p2, title, goal, acceptance: summary, loginId: primaryLogin.id }, USER);
        ledger.queueTask(task.id, USER);
        const run = ledger.createRun(task.id, {
          machine: ledger.getMachine(gpuMachine.id)!, login: primaryLogin, expectedRevision: task.revision,
          snapshot: { brief: goal, tier: 'standard', tier_value: allTiers.standard, timeout_ms: 60_000 },
        }, USER);
        ledger.markRunRunning(run.id);
        ledger.settleRun(run.id, 0, { status: 'done', summary, artifacts: [] }, {
          usage: [{ inputTokens: 120 * i, outputTokens: 40, cacheReadTokens: 0, cacheWriteTokens: 0 }],
        });
        ledger.acceptTask(task.id, summary, USER);
        history.push(task.id);
      }
    });

    const work = ledger.createTask({
      projectId: p1,
      leadId: tyFrontendLead.id,
      title: s('EU 集群 Webhook 重试抖动修复与全链路验证', "Verify EU webhook retries"),
      goal: s('定位重试退避溢出、补齐边界与压测回归、执行跨模型独立审阅，并同步灰度播报。', "Trace excessive retries, cover edge cases and load-test the fix before independent review."),
      acceptance: s('全部 18 项边界单测与 10k 并发压测通过，独立审阅无阻断项', "All 18 tests and the 10k concurrency run pass, with no blocking review findings."),
      loginId: primaryLogin.id,
      }, USER);

    const reqMsg = ledger.receiveMessage({
      channel: 'console',
      externalId: 'demo-msg-root',
      actor: 'console',
      text: s('排查 EU 集群 Webhook 重试抖动问题，修复退避上限溢出并补齐单测，完成后安排跨模型独立审阅。', "Investigate jitter in EU webhook retries, cap the backoff delay, add tests and request an independent review."),
      projectId: p1,
    });
    if (ledger.takeNextTurn(p1)?.message.id !== reqMsg.id) throw new Error('Demo owner message was not taken');

    // The Windows fixture's installed CLI and balance do not qualify it for lead conversations.
    if (registry.supports('dsh', 'lead') || registry.supports('dsh', 'sideAsk') ||
        !registry.supports('dsh', 'worker') || !registry.supports('dsh', 'review')) {
      throw new Error('演示中的 dsh 资格与生产登记不符，请复核预览边界');
    }
    requireLeadAccess(secondaryLogin.executor, 'readonly');
    if (!ownLoginHere(bootstrap().executors.find(row => row.executor === primaryLogin.executor) ?? null) ||
        workerRoleError(ADAPTERS, primaryLogin.executor, false)) {
      throw new Error('演示中的登录不再支持相应角色，请核对负责人和任务执行器');
    }
    const requested = requestedModel(secondaryLogin.executor, secondaryLogin.tiers.standard);
    ledger.recordRouterModel(reqMsg.id, p1, { executor: secondaryLogin.executor, requested, confirmed: {} });
    const tc1 = 'demo-call-1';
    ledger.startRouterCall({
      id: tc1, projectId: p1, messageId: reqMsg.id, messageIds: [reqMsg.id], contextId: null,
      name: 'create_task', request: s('{"title":"修复 webhooks/retry.ts 指数退避抖动上限","tier":"standard"}', "{\"title\":\"Cap webhook retry backoff\",\"tier\":\"standard\"}"),
    });
    const rctx = { actor: 'router', messageId: reqMsg.id, toolCallId: tc1 };

    // Child 1: READY (completed implementation waiting to be accepted, with rich report & commit)
    const readyTask = ledger.transaction(() => {
      const t = ledger.createTask({
        projectId: p1, parentId: work.id,
        title: s('修复 webhooks/retry.ts 指数退避抖动上限', "Cap webhook retry backoff"),
        goal: s('1. 定位指数退避抖动计算溢出点\n2. 限制最大退避窗口 300s 并加随机抖动\n3. 补充 18 组边界回归单测', "Locate the growth in retry delay, cap it at 300 seconds and add 18 boundary cases."),
        acceptance: s('node --test tests/retry-backoff.test.ts 全绿', "All retry backoff tests pass."),
        loginId: primaryLogin.id,
        reviewFocus: s('核对退避上限、边界测试与向后兼容性。', "Verify the cap, boundary tests and backward compatibility."),
      }, rctx);
      ledger.queueTask(t.id, rctx);
      return t;
    });
    ledger.finishRouterCall(tc1, 'returned', s('已创建任务，等待核对重试上限。', 'Task created to verify the retry cap.'));

    const run1 = await launched(readyTask.id);
    const report1 = [
      s('# Webhook 重试抖动修复交付报告', "# Webhook retry report"),
      s('根因定位：`src/webhooks/retry.ts:84` 在 `attempt > 12` 时未对 `Math.pow(2, attempt) * jitter` 做上限截断，导致重试延迟飙升并引发回调队列堆积。', "The retry calculation exceeded the intended cap after attempt 12. Capping the delay prevents the callback queue from growing."),
      s('| 验证项 | 执行节点 | 结果 |\n|---|---|---|\n| 边界单测 `tests/retry-backoff.test.ts` | `linux-gpu-01` | 18 / 18 通过 |\n| 10k 并发压测回归 | `linux-gpu-01` | P99 延迟恢复至 42ms |', "| Check | Node | Result |\n|---|---|---|\n| Boundary tests | linux-gpu-01 | 18 of 18 passed |\n| 10k concurrent requests | linux-gpu-01 | P99 42 ms |"),
      '```ts\nconst MAX_BACKOFF_MS = 300_000;\nexport function nextDelay(attempt: number): number {\n  const raw = Math.min(MAX_BACKOFF_MS, 1000 * 2 ** Math.min(attempt, 16));\n  return Math.round(raw * (0.85 + Math.random() * 0.3));\n}\n```',
    ].join('\n\n');
    const receipt1 = {
      status: 'done',
      summary: s('已修复 `webhooks/retry.ts:84` 退避抖动上限截断并补齐 18 项边界单测，全部通过。', "Capped the retry delay and verified all 18 boundary tests."),
      artifacts: [{ kind: 'commit', ref: 'e4a91bc' }],
    };
    Object.assign(remote.runOf(run1.id), {
      stdout: said(s('读取 `src/webhooks/retry.ts` 并复现 attempt > 12 时的指数退避溢出。', "Reproduced excessive backoff after attempt 12 in src/webhooks/retry.ts."))
        + toolCall('baseline', 'Bash', { command: 'node --test tests/retry-backoff.test.ts' }) + toolDone('baseline', true)
        + said(s('基线测试已复现失败，修复后重跑同一用例。', "The baseline reproduces the issue. Rerunning after the fix."))
        + toolCall('t1', 'Read', { file: 'src/webhooks/retry.ts' }) + toolDone('t1')
        + toolCall('t2', 'Edit', { file: 'src/webhooks/retry.ts' }) + toolDone('t2')
        + toolCall('t3', 'Bash', { command: 'node --test tests/retry-backoff.test.ts' }) + toolDone('t3')
        + said(s('18 项单测全绿，提交交付报告并附提炼的退避上限经验。', "All 18 tests passed. The report is ready for review."))
        + ndjson({ type: 'result', is_error: false, result: report1 + '\n\n```receipt\n' + JSON.stringify(receipt1) + '\n```', session_id: 'demo-s1' }),
      exit: 0, pid_alive: false, marked: false, launcher_alive: false,
    });
    await until(() => ledger.getTask(readyTask.id).state === 'ready', 'readyTask settled');

    // Child 2: DONE (already accepted benchmark task)
    const doneTask = ledger.createTask({
      projectId: p1, parentId: work.id,
      title: s('补充 10k 并发 Webhook 压测基线', "Benchmark 10k concurrent webhooks"),
      goal: s('建立 EU 集群 Webhook 并发压测脚本并固化 P99 指标基线。', "Measure the P99 latency baseline for EU callbacks under load."),
      acceptance: s('P99 < 60ms 且零内存泄漏', "P99 below 60 ms and no memory leak."),
      loginId: primaryLogin.id, }, USER);
    ledger.queueTask(doneTask.id, USER);
    const runDone = await launched(doneTask.id);
    const benchmarkReport = [
      s('Webhook 压测通过：P99 = 42ms。', 'Webhook load test passed: P99 42 ms.'),
      s('请在清退前指定成功轮次和登记文件的完整路径，让负责人转存到同一项目。派发时若缺少必需的副本，新任务会挂起。',
        'Before cleanup, give the lead the successful run ID and the registered file path. Ask them to save a copy in the same project. If a required copy is missing, the new task goes on hold.'),
    ].join('\n\n');
    Object.assign(remote.runOf(runDone.id), {
      stdout: said(s('运行 10,000 并发 Webhook 压测基线，P99 = 42ms，内存曲线平稳。', "At 10k concurrent callbacks, P99 was 42 ms with stable memory usage."))
        + toolCall('b1', 'Bash', { command: 'node scripts/bench-webhook.ts --concurrency=10000' }) + toolDone('b1')
        + ndjson({ type: 'result', is_error: false, result: benchmarkReport + '\n\n```receipt\n' + JSON.stringify({
          status: 'done', summary: s('10k 并发压测通过（P99 42ms），基线已固化。', "10k concurrent requests passed with P99 of 42 ms."),
          artifacts: [{ kind: 'report', ref: FINAL_MESSAGE_REF }],
        }) + '\n```', session_id: 'demo-s2' }),
      exit: 0, pid_alive: false, marked: false, launcher_alive: false,
    });
    await until(() => ledger.getTask(doneTask.id).state === 'ready', 'doneTask ready');
    ledger.acceptTask(doneTask.id, s('压测指标达标', "Load test met the latency target"), USER);

    // Child 3: RUNNING (cross-model independent review)
    // Review admission reads the capability from the node's latest poll.
    // The fake transport handles commands but does not poll the Host itself.
    void service.nodes.poll(macMachine.id, {
      facts: { node_id: macMachine.nodeId!, name: macMachine.id, hostname: macMachine.host, platform: 'darwin 24.3 arm64' },
      runs: [],
      capabilities: { independent_review: true },
    });
    const runTask = ledger.createTask({
      projectId: p1, parentId: work.id,
      leadId: tyCoreLead.id,
      title: s('跨模型独立审阅 retry.ts 与向后兼容性', "Review retry compatibility"),
      goal: s('由独立执行器交叉审查 commit e4a91bc，确认无死锁、无旧账本兼容回归。', "Independently review commit e4a91bc for concurrency and compatibility risks."),
      acceptance: s('审阅无 P0/P1 阻断项', "No blocking review findings"),
      loginId: secondaryLogin.id,
      reviewOf: {
        taskId: readyTask.id, runId: run1.id, revision: readyTask.revision,
        registration: ledger.registerArtifacts(run1.id, []),
      },
    }, USER);
    ledger.queueTask(runTask.id, USER);
    const runRev = await launched(runTask.id);
    remote.runOf(runRev.id).stdout = said(s('正在独立交叉审阅提交 `e4a91bc` 的边界条件与并发抖动分布。', "Checking the boundary conditions and jitter distribution in commit e4a91bc."))
      + toolCall('r1', 'Read', { file: 'src/webhooks/retry.ts' }) + toolDone('r1')
      + toolCall('r2', 'Bash', { command: 'git diff HEAD~1 -- src/webhooks/retry.ts' }) + toolDone('r2')
      + said(s('边界截断逻辑清晰，正在核对 18 个单测覆盖率与回滚方案...', "Checking coverage of all 18 cases and reviewing the rollback plan."));

    // Active task under `cluster` -> `GPU 调度` so both multi-lead teams show live signals in the sidebar tree.
    const clusterTask = ledger.createTask({
      projectId: p2,
      leadId: clusterScheduleLead.id,
      machineId: gpuMachine.id,
      title: s('均衡 Q4 批量回测队列的 GPU 显存水位', "Balance GPU memory across batch jobs"),
      goal: s('按弹性算力池可用槽位重排回测作业并发窗口，减少队列抖动。', "Tune the concurrency window to match available GPU capacity."),
      acceptance: s('并发利用率提升且零 OOM', "Increase utilization without out-of-memory failures"),
      loginId: primaryLogin.id,
    }, USER);
    if (clusterTask.machine_uid !== ledger.getMachine(gpuMachine.id)?.uid) throw new Error('Demo registration mismatch');
    ledger.queueTask(clusterTask.id, USER);
    const clusterRun = await launched(clusterTask.id);
    remote.runOf(clusterRun.id).stdout = said(s('正在采样集群节点显存水位与弹性算力池排队情况。', "Sampling GPU memory and the pool queue."))
      + toolCall('cl1', 'Read', { file: 'cluster/scheduler.toml' }) + toolDone('cl1');

    // Child 4: ASKING (waiting for owner approval)
    const askTask = ledger.createTask({
      projectId: p1, parentId: work.id,
      title: s('灰度上线与 #eng-ops 群播报确认', "Approve the staging rollout"),
      goal: s('合入后是否同步触发预发压测并将交付摘要播报到企业微信/飞书值班群。', "Decide whether to run a staging load test and share the results with the on-call group."),
      acceptance: s('按主人决定执行发布动作', "Follow the owner’s rollout decision"),
      loginId: primaryLogin.id, }, USER);
    ledger.queueTask(askTask.id, USER);
    ledger.openApproval(askTask.id, [{
      question: s('验收合入后是否立即触发预发压测并播报 #eng-ops 群？', "Run the staging test and notify #eng-ops after acceptance?"),
      about: s('**预发核验**\n\n1. 18 项边界测试已通过。\n2. 已核对 `10k` 压测基线。\n3. 独立审阅正在进行。', "**Staging evidence**\n\n1. All 18 boundary tests passed.\n2. The load-test baseline was checked.\n3. Independent review is in progress."),
      recommend: 0,
      options: [s('自动合入并播报 #eng-ops 群（推荐）', "Merge and notify #eng-ops"), s('仅合入代码，暂不外发群播报', "Merge and hold the notification")],
    }], USER);

    ledger.openProjectDecision(p1, {
      title: s('预发压测的对照版本', "Choose a staging baseline"),
      mode: 'advisory',
      questions: [{ question: s('用哪个版本做对照？', "Which release should we compare against?"), options: [s('当前生产版', "Current production release"), s('上次预发版', "Previous staging release")], recommend: 0 }],
    }, { actor: 'router' });

    // Log in via real HTTP signIn() — ALL Demo entities (triggers, inbound, IM groups, Wiki)
    // are created via REAL ledger & HTTP APIs so the Demo can NEVER drift from source schemas!
    const client = await signIn(service);
    const apiGet = async (path: string, required = false): Promise<unknown> => {
      const r = await client.get(path);
      if (!r.ok) {
        if (required) throw new Error(`Demo seed GET ${path} failed with ${r.status}`);
        return null;
      }
      return await r.json();
    };
    const apiPost = async (path: string, body: unknown): Promise<Record<string, unknown>> => {
      const r = await client.post(path, body);
      if (!r.ok) {
        const text = await r.text();
        throw new Error(`Demo seed POST ${path} failed (${r.status}): ${text}`);
      }
      return (await r.json()) as Record<string, unknown>;
    };

    // 1. Seed REAL IM broadcast group (#eng-ops 研发值班群)
    const groupRes = await apiPost('/api/im/groups', {
      channel: 'wecom',
      chat_id: 'eng-ops-duty',
      chat_name: s('#eng-ops 研发值班群', "#eng-ops on call"),
      project_id: p1,
      trigger_mode: 'mention_or_rules',
      rule_keywords: [s('线上告警', "Production alert"), s('灰度发布', "Canary release"), s('回滚', "Rollback")],
      cooldown_seconds: 30,
      notify_events: true,
    });
    const opsGroupId = (groupRes.group as { id: string }).id;

    // 2. Seed REAL Inbound Sources (tycho-v1 Feishu bridge + GitHub PR webhook) with real rotating keys
    const feishuSrc = await apiPost('/api/inbound', {
      name: s('飞书研发值班群桥接', "Engineering on-call bridge"),
      kind: 'tycho-v1',
      note: s('研发值班群快慢分流桥接，仅回读总控公开答复', "Send selected lead replies to the on-call group"),
      project_ids: [p1],
      broadcast_groups: true,
      broadcast_group_ids: [opsGroupId],
    });
    const feishuSrcId = (feishuSrc.source as { id: string }).id;
    await apiPost(`/api/inbound/${encodeURIComponent(feishuSrcId)}/key`, {});

    const ghSrc = await apiPost('/api/inbound', {
      name: s('GitHub PR 自动审阅 Webhook', "Pull request review webhook"),
      kind: 'github',
      note: s('PR 打开自动派发跨模型安全审阅并播报值班群', "Send opened pull requests to independent review"),
      project_ids: [p1, p2],
      broadcast_groups: true,
      broadcast_group_ids: [opsGroupId],
    });
    const ghSrcId = (ghSrc.source as { id: string }).id;
    await apiPost(`/api/inbound/${encodeURIComponent(ghSrcId)}/key`, {});

    // 3. Seed REAL Project Triggers across Cron / Every / Once / Event kinds so the 24h Schedule Timeline shines!
    const nowDate = new Date();
    const in2h30m = new Date(nowDate.getTime() + 150 * 60_000).toISOString();
    const anchor2h = new Date(nowDate.getTime() + 45 * 60_000).toISOString();

    await apiPost(`/api/projects/${p1}/triggers`, {
      name: s('晨间回归与 Webhook 队列巡检', "Check morning regressions and retry queues"),
      instruction: s('拉取最新 main 分支运行核心回归测试，核查 EU 集群 Webhook 重试队列积压并输出晨报。', "Run the core tests and summarize the EU callback backlog."),
      schedule: { kind: 'cron', expr: '0 9 * * 1-5', zone: 'Asia/Shanghai' },
      missed: 'skip',
      push_final: true,
      broadcast_groups: true,
      broadcast_group_ids: [opsGroupId],
    });
    await apiPost(`/api/projects/${p1}/triggers`, {
      name: s('每 4 小时健康度与延迟采样', "Sample latency every four hours"),
      instruction: s('采样最近 4 小时 Webhook P99 延迟与失败重试分布，异常超过 60ms 自动建单定位。', "Check P99 latency and retry failures. Investigate results above 60 ms."),
      schedule: { kind: 'every', every_ms: 4 * 3600_000, anchor: anchor2h },
      missed: 'skip',
      push_final: false,
    });
    await apiPost(`/api/projects/${p1}/triggers`, {
      name: s('午后慢查询与接口基线核查', "Review slow payment queries"),
      instruction: s('核对支付回调与幂等键写入路径的慢 SQL 与连接池水位，必要时给出索引建议。', "Inspect slow queries and connection-pool usage for callback writes."),
      schedule: { kind: 'cron', expr: '30 14 * * 1-5', zone: 'Asia/Shanghai' },
      missed: 'skip',
      push_final: false,
    });
    await apiPost(`/api/projects/${p1}/triggers`, {
      name: s('晚间依赖安全扫描与夜间压测', "Run the evening dependency and load checks"),
      instruction: s('执行依赖漏洞审计与 10k 并发回归压测，生成夜间质量报告并播报值班群。', "Audit dependencies and report the 10k concurrency result to the on-call group."),
      schedule: { kind: 'cron', expr: '0 21 * * 1-5', zone: 'Asia/Shanghai' },
      missed: 'latest',
      push_final: true,
      broadcast_groups: true,
      broadcast_group_ids: [opsGroupId],
    });
    await apiPost(`/api/projects/${p1}/triggers`, {
      name: s('单次灰度放量 2 小时后复盘', "Review the canary after two hours"),
      instruction: s('检查 EU 集群灰度放量后错误率与内存曲线，确认无回退后总结上线结论。', "Check callback errors and memory after the canary rollout."),
      schedule: { kind: 'once', at: in2h30m },
      missed: 'latest',
      push_final: true,
      broadcast_groups: true,
      broadcast_group_ids: [opsGroupId],
    });
    await apiPost(`/api/projects/${p1}/triggers`, {
      name: s('工作就绪自动串联跨模型审阅', "Request review when a task is ready"),
      instruction: s('收到 {{task_id}} 就绪事件后，优先用不同厂商模型核对边界单测与回滚方案。', "Review the boundary tests and rollback plan for {{task_id}} using an independent executor."),
      source: 'event',
      event: { kind: 'work_ready' },
      push_final: true,
    });
    await apiPost(`/api/projects/${p1}/triggers`, {
      name: s('合入后自动触发预发回归并播报', "Validate staging after merge"),
      instruction: s('任务 {{task_id}} 合入主干后自动在 linux-gpu-01 跑预发验证并向 #eng-ops 播报摘要。', "When {{task_id}} lands, verify staging on linux-gpu-01 and notify #eng-ops."),
      source: 'event',
      event: { kind: 'merged' },
      push_final: true,
      broadcast_groups: true,
      broadcast_group_ids: [opsGroupId],
    });

    // Also add 2 triggers on tycho-core
    await apiPost(`/api/projects/${p2}/triggers`, {
      name: s('每日凌晨零依赖全量单测巡检', "Run the nightly test suite"),
      instruction: s('运行 npm run typecheck && npm test 与 OSS 合规体检，发现失败自动定位。', "Run type checks and tests, then report any failures."),
      schedule: { kind: 'cron', expr: '0 3 * * *', zone: 'Asia/Shanghai' },
      missed: 'skip',
      push_final: true,
    });
    await apiPost(`/api/projects/${p2}/triggers`, {
      name: s('验收后自动汇总发版说明草稿', "Draft the release notes"),
      instruction: s('任务 {{task_id}} 验收通过后整理变更摘要并更新 CHANGELOG 草稿。', "Summarize the accepted changes to {{task_id}} in the release notes."),
      source: 'event',
      event: { kind: 'accepted' },
      push_final: false,
    });

    // Fire one recent trigger occurrence cleanly in ledger so `最近触发记录` is also populated!
    const pastT = new Date(nowDate.getTime() - 25 * 60_000);
    const recentDemoTrig = ledger.createTrigger(p1, {
      name: s('盘前回调通道连通性快检', "Check callback connectivity"),
      instruction: s('快速探活 EU 集群 Webhook 签名与出站超时参数，确认正常。', "Verify the callback signature and outbound timeout."),
      schedule: { kind: 'once', at: new Date(pastT.getTime() + 60_000).toISOString() },
      push_final: false,
    }, USER, pastT);
    ledger.fireDue(new Date(pastT.getTime() + 120_000));
    const takenTurn = ledger.takeNextTurn(p1);
    if (takenTurn) ledger.finishMessage(takenTurn.message.id, 'processed');

    // 4. The knowledge demo is the Git Wiki vault below. There is one store now, so nothing is
    // seeded into a SQLite library: the entry the vault page holds IS the knowledge.

    // 5. Seed REAL Git-backed Domain LLM Wiki Vault + Two-Level Visibility + Direct Write + Patrol!
    const demoWikiDir = join(dataDir, 'demo-wiki-repo');
    createDemoWikiRepo(demoWikiDir, p1, p2, lang);
    const { vault: demoVault } = await ledger.wiki.createVault({
      name: 'Acme Domain Wiki',
      repo_path: demoWikiDir,
      branch: 'main',
      description: s('工程域架构规范、多机环境定位与跨项目排障手册（Host 唯一事实源）', "Engineering practices, machine topology and troubleshooting notes"),
      default_access: 'all_projects',
      default_path_prefixes: ['env/', 'playbooks/', 'projects/{project_slug}/'],
      autoSync: true,
    }, USER);
    await ledger.wiki.grantProject(demoVault.id, {
      project_id: p1,
      path_prefixes: ['domains/payments/'],
      write_path_prefixes: ['domains/payments/', 'playbooks/'],
    }, USER);
    // Every write is validated and then committed on one track: each call below is a real Git
    // commit, and the Console's Audit Feed lists them with one-click revert.
    const currentWebhookPage = await ledger.wiki.readPage(demoVault.id, 'domains/payments/webhook-backoff', { projectId: p1 });
    const rawWebhookMd = readFileSync(join(demoWikiDir, 'domains', 'payments', 'webhook-backoff.md'), 'utf8');
    await ledger.wiki.submitUpdate({
      vault_id: demoVault.id,
      project_id: p1,
      path: 'domains/payments/webhook-backoff.md',
      new_content: rawWebhookMd.replace(
        s('- 压测门槛：10,000 并发下 P99 延迟需低于 `60ms`，零重复穿透。', "- At 10,000 concurrent callbacks, P99 latency must stay below 60 ms."),
        s('- 压测门槛：10,000 并发下 P99 延迟需低于 `60ms`，零重复穿透。\n- 线上参考基线：commit `e4a91bc` 修复 `attempt > 12` 溢出后，10k 并发实测 P99 为 `42ms`。', "- At 10,000 concurrent callbacks, P99 latency must stay below 60 ms.\n- The e4a91bc sample measured P99 at 42 ms."),
      ),
      rationale: s('补充 commit e4a91bc 10k 并发实测 P99=42ms 基准数据（严格保留 ## My Notes 人类锁定区）', "Record the measured callback latency after fixing the backoff cap."),
      base_commit: currentWebhookPage.commit_sha,
      base_mutation_version: currentWebhookPage.mutation_version,
      proposed_by: 'codex @ linux-gpu-01',
      source: 'mcp',
    }, USER);
    // A second direct commit on the same authorized directory, so the Audit Feed has more than one
    // row on this page and each one is separately revertible.
    await ledger.wiki.submitUpdate({
      vault_id: demoVault.id,
      project_id: p1,
      path: 'domains/payments/idempotency-key-rotation.md',
      new_content: lang === 'en' ? `---
id: domains/payments/idempotency-key-rotation
title: Rotate and backfill idempotency keys
owner: payments-team
scope: payments
status: draft
---

# Rotate and backfill idempotency keys

Write both key versions for a settlement cycle. Backfill at most 50,000 rows per transaction and roll back any failed batch.
` : `---
id: domains/payments/idempotency-key-rotation
title: 幂等键轮换与回填
owner: payments-team
scope: payments
status: draft
---

# 幂等键轮换与回填

轮换联合幂等键时先双写 \`(source_id, event_id)\` 与 \`(source_id, event_id_v2)\` 至少一个结算周期，再停写旧键。

回填脚本必须可重入：按 \`event_id\` 分桶，单批不超过 50,000 行，失败即整批回滚。
`,
      rationale: s('新增幂等键轮换与回填流程（草案，待主人核定后并入 [[domains/payments/webhook-backoff]]）', "Document a repeatable idempotency migration."),
      base_commit: demoVault.published_commit,
      base_mutation_version: 0,
      proposed_by: s('主人', "Owner"),
      source: 'console',
    }, USER);
    // A third direct commit on an authorized shared directory: the demo shows what one-click revert
    // undoes.
    const currentPlaybook = await ledger.wiki.readPage(demoVault.id, 'playbooks/cross-model-review');
    const rawPlaybookMd = readFileSync(join(demoWikiDir, 'playbooks', 'cross-model-review.md'), 'utf8');
    const landedPlaybook = await ledger.wiki.submitUpdate({
      vault_id: demoVault.id,
      project_id: p1,
      path: 'playbooks/cross-model-review.md',
      new_content: rawPlaybookMd.replace(
        s('3. **知识沉淀**', "3. **Record what worked**"),
        s('- **证据留档**：审阅意见与原始证据一并留档，便于事后复核。\n3. **知识沉淀**', "- Archive the review evidence with the findings.\n3. **Record what worked**"),
      ),
      rationale: s('补充「证据留档」一条（授权前缀内直接成为一次可 revert 的提交）', "Record evidence alongside the independent review."),
      base_commit: currentPlaybook.commit_sha,
      base_mutation_version: currentPlaybook.mutation_version,
      proposed_by: s('主人', "Owner"),
      source: 'console',
    }, USER);
    if (landedPlaybook.status !== 'applied') throw new Error('演示种子：授权前缀内的写入应直接提交');
    await ledger.wiki.patrolAll(USER, { syncRemote: false });

    const from30d = new Date(nowDate.getTime() - 30 * 86400_000).toISOString();
    const toNow = nowDate.toISOString();

    // Feed the same account and executor projections as a live Console. The demo key is synthetic.
    const {account} = service.accounts.put({ name: 'Demo Codex', executor: 'codex', credential: 'demo-only',
      tiers: { standard: codexTier('demo') } }, USER);
    for (const machine of [gpuMachine, macMachine, winMachine]) {
      const id = machine.id;
      const execs = id === 'linux-gpu-01'
        ? [
            { executor: 'codex', installed: true, version: '0.167.1', logged_in: false },
            { executor: 'claude', installed: true, version: '2.1.309', logged_in: true },
            { executor: 'gemini', installed: true, version: '1.107.0', logged_in: true },
          ]
        : id === 'macbook-pro'
          ? [
              { executor: 'claude', installed: true, version: '2.1.309', logged_in: true },
              { executor: 'codex', installed: true, version: '0.167.1', logged_in: true },
            ]
          : [
              { executor: 'codex', installed: true, version: '0.167.1', logged_in: true },
              { executor: 'dsh', installed: true, version: '0.2.2', logged_in: null,
                identity: { routeLabel: 'demo-gateway', quotaOwner: 'gateway-v2:' + 'b'.repeat(64) },
                quota: { at: new Date().toISOString(), windows: [
                  { window: 'balance:CNY:12.00', used: 0, resets_at: null },
                  { window: 'gateway_budget:demo-gateway:$75.00/$100', used: 0.25, resets_at: null },
                ] } },
            ];
      const report: NodeExecutorReport = { at: new Date().toISOString(), executors: execs.map(status => {
        if (!status.logged_in) return status;
        if (status.executor === 'codex') return { ...status, identity: {
          quotaOwner: 'v1:' + 'a'.repeat(64), accountLabel: 'demo@e***.test', planLabel: 'Plus',
        } };
        if (status.executor === 'claude' && id === gpuMachine.id) return { ...status, identity: {
          quotaOwner: 'v1:' + 'c'.repeat(64),
          accountLabel: 'design.review.and.release.coordination.for.remote.workstations@e***.test',
        } };
        return status;
      }) };
      reports.set(id, report);
      await service.nodes.poll(id, { runs: [], facts: { name: id, hostname: id, platform: 'demo',
        node_id: machine.nodeId!, tycho_version: RELEASE_VERSION, auto_update: true },
        capabilities: { lead_turns: id !== winMachine.id, lead_route_v1: false, controller_turns: id === macMachine.id },
        executors: report,
        skills: {
          digest: 'demo-skills', synced: [demoSkills[0]!.slug],
          native: {
            codex: id === 'linux-gpu-01'
              ? { linked: [], local: [demoSkills[0]!.slug] }
              : { linked: [demoSkills[0]!.slug], local: [] },
          },
          local_skills: id === 'linux-gpu-01'
            ? [{ slug: demoSkills[0]!.slug, name: demoSkills[0]!.name, description: s('这台机器自己维护的版本', "Version maintained on this machine") }]
            : [],
        },
        output_survey_pending: true });
    }
    const result = s('一万并发请求的 P99 延迟为 42 ms。', 'P99 latency at 10,000 concurrent requests was 42 ms.');
    const bytes = Buffer.from(result);
    const file = ledger.createProjectFile({
      projectId: p1, name: 'webhook.txt', mime: 'text/plain', kind: 'artifact', origin: 'router',
      size: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex'),
    });
    writeProjectFileBytes(dataDir, p1, file.id, bytes);
    ledger.writeOutbound({
      channel: 'console', final: true, replyTo: reqMsg.id,
      text: s('退避修复的报告和测试结果已就绪，压测任务已完成。独立复核正在核对边界条件与兼容性。在派发图上选中复核任务可以追踪上游，切到泳道时间线可以查看各轮耗时。试试在任务详情底部写下“核对周五的记录”，选中“周五”后缩窄窗口，输入“周六”替换它。打开选模面板，按 Esc 关闭，再按 Tab 回到补充框。此前的[压测截图](tycho-file://expired-load-test)已超过保留期。', "The backoff fix and load test are ready. An independent reviewer is checking compatibility. Select the review in the dispatch graph, then open the timeline to compare run durations. In task details, type “Check Friday’s logs”, select “Friday”, narrow the window and type “Saturday” to replace it. Open the model picker, press Esc to close it, then Tab to return to the draft.")
        + s(`\n\n打开[压测结果](tycho-file://${file.id})，按 Esc 回到原处。`, `\n\nOpen the [load test results](tycho-file://${file.id}) and press Esc to return to this message.`)
        + s('\n\n首次重试等待 \\(d_1\\)，第二次翻倍。发送「重试公式」查看总和。\n',
            '\n\nThe first retry waits \\(d_1\\). The second doubles the delay. Send “Retry formula” to see the sum.\n')
        + '\\[d_2=2d_1\\]',
    });
    ledger.finishMessage(reqMsg.id, 'processed');

    ledger.transaction(() => {
      const followup = ledger.createTask({
        projectId: p1, parentId: work.id, loginId: primaryLogin.id,
        title: s('复查灰度部署的重试率', 'Recheck retries after the canary'),
        goal: s('比较灰度部署前后 30 分钟窗口的重试率。', 'Compare retry rates before and after the canary.'),
        acceptance: s('提交两个窗口的测量结果。', 'Report the two measured windows.'),
      }, USER);
      ledger.queueTask(followup.id, USER);
      ledger.scheduleWake(followup.id, new Date(nowDate.getTime() + 60 * 60_000), USER,
        s('等灰度流量积累一小时后复查重试率', 'Recheck retries after an hour of canary traffic'));
    });

    // Give the quota popover a real cooldown without inventing a usage window.
    ledger.restRouterLogin(secondaryLogin.id, { message: 'rate limit', resetsAt: new Date(Date.now() + 3600_000).toISOString() });
    const seedMap: Record<string, unknown> = { [`/api/projects/${p1}/files/${file.id}/raw`]: result };
    // Use the Console's three supported windows against the isolated ledger. Keep the
    // service timestamps so the offline panel displays when the sample was captured.
    for (const days of [7, 30, 90]) {
      for (const project of ['', p1, p2]) {
        const from = new Date(nowDate.getTime() - days * 86400_000).toISOString();
        const params = new URLSearchParams({ from, to: toNow });
        if (project) params.set('project_id', project);
        seedMap[`/api/usage/performance/${days}/${project}`] = await apiGet(`/api/usage/performance?${params}`, true);
      }
    }
    const inherited = [...routerSubscriptions(ledger, p2).values()].find(group => group.executor === primaryLogin.executor);
    if (!inherited) throw Error('Missing demo subscription');
    service.settings.set('router.account', inherited.id, USER);
    ledger.setProjectLogins(p1, [primaryLogin.id, secondaryLogin.id, account.id], USER);
    ledger.setProjectRouter(p1, account.id, 'standard', USER);
    ledger.updateLead(tyFrontendLead.id, { placement_mode: 'machine', placement_machines: [gpuMachine.id] }, USER);
    ledger.setProjectRouter(p2, inherited.id, null, USER);
    ledger.updateLead(clusterScheduleLead.id, { placement_mode: 'machine', placement_machines: [gpuMachine.id] }, USER);
    ledger.setProjectPlacement(p2, { placement_mode: 'machine', placement_machines: [gpuMachine.id, macMachine.id] }, USER);
    await captureConsoleIndexes(seedMap, apiGet, [p1, p2, p3], demoVault.id, from30d, toNow, [primaryLogin.id, secondaryLogin.id, account.id]);
    // Dynamically snapshot EVERY task (including auto-spawned independent review tasks!) and ALL their runs
    const tasksListing = seedMap['/api/tasks?top=1'] as { tasks?: { id: string }[]; children?: { id: string }[] } | undefined;
    const allTaskIds = new Set<string>([
      ...history, work.id, readyTask.id, doneTask.id, runTask.id, askTask.id,
      ...(tasksListing?.tasks ?? []).map((t) => t.id),
      ...(tasksListing?.children ?? []).map((t) => t.id),
    ]);
    const allRunIds = new Set<string>([run1.id, runDone.id, runRev.id]);
    for (const tid of allTaskIds) {
      const detail = await apiGet(`/api/tasks/${tid}`, false) as { runs?: { id: string; report_files?: { ref: string }[] }[] } | null;
      if (detail) {
        seedMap[`/api/tasks/${tid}`] = detail;
        for (const r of detail.runs ?? []) {
          allRunIds.add(r.id);
          for (const a of r.report_files ?? []) {
            const repPath = `/api/runs/${r.id}/report?ref=${encodeURIComponent(a.ref)}`;
            const rep = await apiGet(repPath, false);
            if (rep !== null) seedMap[repPath] = rep;
          }
        }
      }
      for (const suffix of ['feedback', 'facts', 'diff', 'deliverables', 'dispatch-diagnostics']) {
        const sub = await apiGet(`/api/tasks/${tid}/${suffix}`, false);
        if (sub !== null) seedMap[`/api/tasks/${tid}/${suffix}`] = sub;
      }
    }
    for (const rid of allRunIds) {
      for (const suffix of ['events', 'snapshot', 'diagnostics', 'trace']) {
        const sub = await apiGet(`/api/runs/${rid}/${suffix}`, false);
        if (sub !== null) seedMap[`/api/runs/${rid}/${suffix}`] = sub;
      }
    }

    // Disk facts belong to the scene, never to the machine building the site.
    seedMap['/api/backup/space'] = {
      at: Date.now(), volumes: [{ roles: ['ledger', 'upgrade'], available: 8 * 1024 ** 3, reserved: 512 * 1024 ** 2, inodes: null }],
      counts: { daily: 0, upgrade: 2, migration: 1, rollback: 0 },
      allocated: 768 * 1024 ** 2, shared: 1, incomplete: false, rollback: 'unknown', reclaimable: null,
    } satisfies BackupSpace;
    await completeDemoSnapshots(seedMap, apiGet, [p1, p2, p3], reqMsg.id, demoVault.id, RELEASE_VERSION, lang);
    // Sample options come from the demo login. Never infer confirmation or billing capability.
    const models=Object.values(secondaryLogin.tiers).flatMap(tier=>{
      const {model,effort}=requestedModel(secondaryLogin.executor,tier);
      return model ? [{id:model,efforts:effort?[effort]:[]}] : [];
    });
    const sample = { executor: secondaryLogin.executor, selection: null, inherited: requested, requested,
      groups: [{ executor: secondaryLogin.executor, models }], models, problem: null };
    const choiceUrl = '/api/projects/' + p1 + '/chat-model';
    seedMap[choiceUrl] = sample;
    seedMap[choiceUrl + '?lead=' + tyCoreLead.id] = { ...sample };
    seedMap[choiceUrl + '?lead=' + tyFrontendLead.id] = { ...sample, check: {kind:'machine', key:'demo'} };
    // This simulated task has its own catalog and starts without a per-input override.
    const taskModels = Array.from({ length: 32 }, (_, i) => ({
      id: models[i]?.id ?? s('演示选项 ', 'Demo option ') + (i + 1),
      efforts: i === 0 ? ['medium', 'high'] : ['low', 'medium', 'high'],
      requiresEffort: i === 0 || undefined,
    }));
    seedMap['/api/tasks/' + runTask.id + '/chat-model'] = {
      selection: null, requested: {}, inherited: {}, models: [], problem: null,
      model_selection_version: 0,
      worker_effect: { scope: 'next_input', queued_round: null },
      groups: [{ executor: secondaryLogin.executor, models: taskModels }],
    };
    return { projectId: p1, workId: work.id, seedMap };
  } finally {
    await service.stop();
    rmSync(dataDir, { recursive: true, force: true });
  }
}
