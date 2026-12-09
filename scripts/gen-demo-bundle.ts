// Builds the 100% real, interactive static Tycho Console Demo inside `docs-site/demo/`.
// 1. Boots a temporary isolated Tycho stage service (zero user data touched) and snapshots
//    schema-exact JSON responses across every real Console API route.
// 2. Generates `docs-site/demo/demo-engine.js` with embedded seed state + interactive in-browser
//    fetch & EventSource('/api/stream') handlers (live task dispatch, approvals, acceptance,
//    Wiki page reads and writes, priority slots, and Console navigation).
// 3. Copies the built real Console SPA (`console/dist`, built with TYCHO_CONSOLE_BASE=./) into
//    `docs-site/demo/` and injects `demo-engine.js` ahead of the React bundle.
import { execFileSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { FINAL_MESSAGE_REF } from '../shared/report.ts';
import { NODE_PROTOCOL } from '../shared/node-protocol.ts';
import type { ProjectKnowledgeAccess } from '../shared/collaboration.ts';
import { providerCapabilities, type ComputeInstanceState } from '../shared/compute-provider.ts';
import { computeProviderRegistry } from '../service/compute-providers.ts';
import { openLedger } from '../service/ledger.ts';
import { startService } from '../service/main.ts';
import { createTools } from '../service/tools.ts';
import { fakeRemote } from '../tests/fake-remote.ts';
import { MESSAGE_REQUEST_HEADER } from '../shared/contracts/messages.ts';
import { claudeTier, codexTier, machineLogin, memoryLogins, noAccept, OUTPUT_AVAILABLE, seed, signedInEverywhere, testMachine } from '../tests/helpers.ts';
import { signIn, until } from '../tests/stage.ts';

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

const RELEASE_VERSION = detectReleaseVersion();

function createDemoWikiRepo(repoDir: string, paymentsId: string, platformId: string): void {
  const files: Record<string, string> = {
    'index.md': `---
id: index
title: 工程域知识总览（Domain Wiki）
owner: platform-team
scope: global
status: active
search_phrases:
  - 领域知识总览
  - wiki 目录导航
review_after: 2027-06-01
---

# 工程域知识总览（Domain Wiki）

本仓库由 Tycho Host 作为**唯一事实源**统一同步、索引与推送，承载跨项目共享的环境定位、操作手册与按领域隔离的架构规范。

## 分层目录结构

- **公共基础层（全项目默认可见）**
  - [[env/workstation-topology]] — 多机节点角色、算力分配与 L0 Dotfiles 边界
  - [[playbooks/cross-model-review]] — 跨模型独立审阅流程与交付证据规范
- **领域隔离层（按项目显式授权目录前缀）**
  - [[domains/payments/webhook-backoff]] — EU 集群 Webhook 退避上限与幂等键设计
- **项目目录**：在左侧展开「ty」或「cluster」，按标题查看智能体专属记忆页。
- **元规范**
  - [[SCHEMA]] — 目录分层、Frontmatter 元数据、巡检周期与人类锁定区块约定

## 使用方式

派发给 Claude Code 或 Codex 的每一轮执行都会自动挂载按轮授权的内置 \`tycho-wiki\` MCP：先用 \`list_wiki\` 看有哪些库与常驻页面，再用 \`search_wiki\` 按文字找、\`read_wiki\` 按引用读全文，发现过时或遗漏时通过 \`write_wiki\` 校验后直接提交修订。
`,
    'SCHEMA.md': `---
id: SCHEMA
title: Domain Wiki 规范与生命周期
owner: platform-team
scope: global
status: active
search_phrases:
  - wiki 规范
  - 人类锁定区
  - 巡检生命周期
review_after: 2027-06-01
---

# Domain Wiki 规范与生命周期

本仓库是 Tycho 托管的 **L2 领域知识库（Domain LLM Wiki）**，仅由 Host 拉取与推送；执行节点与 Worker 不直接操作 Git 工作区。

## 目录分层与可见性

- \`env/\`：跨项目通用的工作站定位、节点能力与工具链边界（个人可执行 dotfiles 仍由外部 dotfiles 仓库独占维护）。
- \`playbooks/\`：跨项目通用 SOP 与架构决策记录（ADR）。
- \`domains/<domain>/\`：按专业领域隔离的深度文档（通过项目级 \`path_prefixes\` 显式授权，未授权项目零可见）。
- \`raw/\`：未整理摘录与草稿（索引器自动跳过，不进入 FTS5）。

## 生命周期与 Host 巡检

1. 每篇正文页声明 \`review_after\` 复核日期；超期后 Host 内置的零 Token 定期巡检（默认每 6 小时）会自动标出。
2. 已被替代的文档将 \`status\` 置为 \`deprecated\` 并填写 \`superseded_by\` 指向新页面。
3. 所有自动化写入都执行页级 CAS（内容摘要、修订号与基准提交里目标路径的 Git blob）乐观锁校验，避免覆盖最新提交。

## My Notes

这里属于主人手写锁定区（\`## My Notes\`）：Tycho 引擎在每次自动化 \`write_wiki\` 写入时，都会强制拒绝修改或删除本区块，确保核心架构判断永远不被模型误改。
`,
    'env/workstation-topology.md': `---
id: env/workstation-topology
title: 多机节点定位与 L0 Dotfiles 边界
summary: 各执行节点的平台、可用算力与适合承接的任务。
loading: resident
owner: platform-team
scope: global
status: active
search_phrases:
  - 节点拓扑
  - dotfiles 边界
  - 算力机器分工
review_after: 2027-06-01
---

# 多机节点定位与 L0 Dotfiles 边界

## 节点角色分工

| 节点 | 平台 | 典型职责 | 推荐档位 |
| --- | --- | --- | --- |
| \`linux-gpu-01\` | Linux x64 | 主构建、10k 并发压测与长时间实现任务 | \`standard\` / \`light\` |
| \`macbook-pro\` | macOS arm64 | 跨模型独立审阅、架构设计与本地交互调试 | \`standard\` |
| \`win-workstation\` | Windows x64 | 桌面薄壳验证与跨平台兼容性回归 | \`light\` |

## 与 L0 Dotfiles 的硬边界

- 个人 shell 配置（\`.zshrc\`、Git alias、终端配色、SSH config）属于 **L0 Dotfiles**，继续由外部 \`chezmoi\` / 个人仓库独占维护，**不复制进本 Wiki**。
- 本 Wiki 只记录「各台机器能跑什么活、网络与存储路径约定、排障定位事实」，供所有项目的 Worker 与总控按需检索。
`,
    'domains/payments/webhook-backoff.md': `---
id: domains/payments/webhook-backoff
title: Webhook 指数退避上限与幂等键规范
owner: payments-team
scope: payments
status: active
search_phrases:
  - webhook 重试抖动
  - 指数退避上限
  - 支付回调幂等键
review_after: 2027-03-01
---

# Webhook 指数退避上限与幂等键规范

适用于 \`atlas-payments\` 全部外部支付回调与出站 Webhook 投递链路（参见 [[playbooks/cross-model-review]]）。

## 退避窗口硬约束

1. **最大退避上限**：指数退避延迟必须截断在 \`300_000ms\`（5 分钟）以内，严禁在 \`attempt > 12\` 时无上限放大导致队列堆积。
2. **随机抖动（Jitter）**：每次计算退避时间必须叠加 \`0.85 ~ 1.15\` 随机系数，避免下游恢复瞬间被集中重试洪峰击穿。
3. **联合幂等键**：入站回调统一以 \`(source_id, event_id)\` 作为联合唯一约束，严禁仅按时间戳或 payload 哈希去重。

## 验证基线

- 边界单测：\`node --test tests/retry-backoff.test.ts\`（覆盖 \`attempt = 0..32\`）
- 压测门槛：10,000 并发下 P99 延迟需低于 \`60ms\`，零重复穿透。

## My Notes

EU 集群大促期间如需临时缩短回调窗口，必须同步调整下游限流配额，切勿单方面把上限压低到 30 秒以内。
`,
    // Two pages that are no longer in force: the reader keeps them out of the tree and out of the
    // counts until the owner asks for them, and one of them is also a resident page, which is the
    // pair of facts a deprecated page must never carry at once.
    'domains/payments/webhook-retry-legacy.md': `---
id: domains/payments/webhook-retry-legacy
title: Webhook 重试策略（旧版）
owner: payments-team
scope: payments
status: deprecated
superseded_by: domains/payments/webhook-backoff
search_phrases:
  - 旧重试策略
review_after: 2026-09-01
---

# Webhook 重试策略（旧版）

此规范已被 [[domains/payments/webhook-backoff]] 取代：旧版按固定 30 秒间隔重试，无上限、无抖动，在下游恢复时会造成重试洪峰。

保留本文仅作为历史依据：排查 2026 年之前的回调堆积工单时，需按此处的固定间隔口径核对现场。
`,
    'env/legacy-proxy-notes.md': `---
id: env/legacy-proxy-notes
title: 内网代理出口（旧记录）
owner: platform-team
scope: global
status: deprecated
loading: resident
superseded_by: env/workstation-topology
---

# 内网代理出口（旧记录）

这里曾记录旧的代理出口与本地端口约定，已由 [[env/workstation-topology]] 全面取代，不再随轮次注入。
`,
    'playbooks/cross-model-review.md': `---
id: playbooks/cross-model-review
title: 跨模型独立审阅标准流程
owner: platform-team
scope: global
status: active
search_phrases:
  - 跨模型审阅
  - 独立审阅清单
  - 交付证据规范
review_after: 2027-06-01
---

# 跨模型独立审阅标准流程

当主人要求跨模型独立复核时，按本手册检查已绑定的产物（参考 [[index]]）。

## 触发与账号回避

- 实现任务若由 Codex 完成，独立复核排除参与制作的执行器，从项目允许的异源执行器中派发。
- 独立复核使用异源执行器的新会话，按复核重点核查 Diff、单测或报告，留下结论与证据。

## 必查清单

1. **可复现证据**：交付报告必须附带完整测试命令、退出码与 Commit SHA。
2. **边界与回滚**：核对异常路径、并发幂等性与向后兼容性。
3. **知识沉淀**：确认通用经验已通过 \`write_wiki\` 校验并落地成一次提交，而不是留在本轮对话里。
`,
    [`projects/${paymentsId}/callback-release.md`]: `---
id: callback-release
title: 支付回调发版检查
owner: router
scope: ${paymentsId}
status: active
loading: resident
---

先比较待发布版本与线上版本的回调重试参数，再回放一笔重复通知，核对它只入账一次。
`,
    [`projects/${platformId}/runner-drain.md`]: `---
id: runner-drain
title: 执行机器下线检查
owner: owner
scope: ${platformId}
status: active
---

下线前在「机器」页核对该机器已无活跃轮次，并确认其他机器仍能接手排队任务。
`,
    'raw/scratch-notes.md': `# Scratchpad (auto-excluded)

This raw draft file sits inside \`raw/\` and is intentionally excluded by Tycho's Wiki indexer.
`,
  };

  for (const [rel, content] of Object.entries(files)) {
    const path = join(repoDir, rel);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, content, 'utf8');
  }

  const gitEnv = {
    ...process.env,
    GIT_AUTHOR_NAME: 'Tycho Demo',
    GIT_AUTHOR_EMAIL: 'demo@tycho.local',
    GIT_COMMITTER_NAME: 'Tycho Demo',
    GIT_COMMITTER_EMAIL: 'demo@tycho.local',
  };
  const git = (args: string[]) => execFileSync('git', args, { cwd: repoDir, env: gitEnv, stdio: 'pipe' });
  git(['init', '-b', 'main']);
  git(['add', '.']);
  git(['commit', '-m', 'docs(wiki): initialize layered Acme Domain Wiki']);
}

const ndjson = (v: unknown): string => `${JSON.stringify(v)}\n`;
const said = (text: string): string => ndjson({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text } } });
const toolCall = (id: string, name: string, input: object = {}): string => ndjson({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', id, name, input }] } });
const toolDone = (id: string, failed = false): string => ndjson({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: failed ? 'AssertionError: retry delay exceeded the limit' : 'ok', is_error: failed }] } });

async function collectSeed(): Promise<{ projectId: string; workId: string; seedMap: Record<string, unknown> }> {
  const dataDir = mkdtempSync(join(tmpdir(), 'tycho-demo-seed-'));
  // The host's own skills directory (`<dataDir>/skills/<slug>/SKILL.md`). One skill is global and
  // one is bound to the demo project, so the skills page shows both a project scope and a switch.
  const demoSkills = [
    { slug: 'release-hygiene', name: '发布卫生检查', description: '发版前核对变更说明、迁移步骤与回滚路径。',
      body: '## 在哪里做\n在项目的发布任务里，改动发出之前。\n\n## 按什么顺序\n1. 读 `CHANGELOG.md` 的 Unreleased 段。\n2. 核对迁移与回滚两条路径都写了。\n3. 只报告缺口，不替主人改写正文。\n' },
    { slug: 'webhook-triage', name: 'Webhook 抖动排查', description: '回调队列积压或重试异常时，按固定顺序定位。',
      body: '## 在哪里做\nEU 集群的支付回调与出站 Webhook 链路。\n\n## 按什么顺序\n1. 看退避上限与随机抖动系数。\n2. 看联合幂等键是否唯一。\n3. 留下原始日志再改代码。\n' },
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

  const gpuMachine = { ...testMachine('linux-gpu-01'), host: 'linux-gpu-01', note: '主构建与 GPU 算力节点' };
  const macMachine = { ...testMachine('macbook-pro'), host: 'macbook-pro', note: '随身开发与跨模型审阅节点' };
  const winMachine = { ...testMachine('win-workstation'), host: 'win-workstation', note: '桌面端与本地验证工作站' };

  const allTiers = {
    standard: claudeTier('/tiers/standard.json'),
    light: claudeTier('/tiers/light.json'),
  };
  const primaryLogin = { ...machineLogin('linux-gpu-01', 'claude', { tiers: allTiers }), id: 'work-claude', name: 'Work Claude Pro' };
  const secondaryLogin = { ...machineLogin('macbook-pro', 'codex', { tiers: { standard: codexTier('gpt-5'), light: codexTier('gpt-5-mini') } }), id: 'mac-codex', name: 'Mac Codex' };

  const initDb = openLedger(join(dataDir, 'ledger.db'));
  try {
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

  const service = await startService({
    dataDir,
    claude: [process.execPath, FAKE_CLAUDE],
    port: 0,
    connect: remote.connect,
    reportedExecutors: signedInEverywhere(),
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
    // Two-level orchestrated agents (`ty` and `cluster`, each with active + dormant sub-leads)
    // alongside a zero-lead direct personal agent (`养生小天才`) to showcase adaptive 1-2 level sidebar trees.
    const p1 = ledger.createProject({ name: 'ty', logins: [primaryLogin.id, secondaryLogin.id], category: '核心业务', pinned: true }, USER);
    const p2 = ledger.createProject({ name: 'cluster', logins: [primaryLogin.id], category: '基础设施', pinned: false }, USER);
    const tyReleaseLead = ledger.createLead(p1, {
      name: '发布归档',
      charter: '版本打包、回归校验与变更留档',
      dormant_after_days: 1,
    }, USER);
    const tyFrontendLead = ledger.createLead(p1, {
      name: '前端架构',
      charter: '负责 Console v1 视觉语言、自适应侧栏与实时交互',
      pinned: true,
    }, USER);
    const tyCoreLead = ledger.createLead(p1, {
      name: '引擎核心',
      charter: '负责账本迁移、调度槽位与节点执行隔离',
      pinned: true,
    }, USER);
    const clusterOfflineLead = ledger.createLead(p2, {
      name: '离线扩容',
      charter: '低峰期弹性实例扩容与批量预热',
      dormant_after_days: 1,
    }, USER);
    const clusterScheduleLead = ledger.createLead(p2, {
      name: 'GPU 调度',
      charter: '多机显存均衡与高优作业队列调度',
      pinned: true,
    }, USER);
    const clusterOncallLead = ledger.createLead(p2, {
      name: '集群值守',
      charter: '节点心跳、算力池休眠巡检与告警处置',
      pinned: true,
    }, USER);
    void tyReleaseLead;
    void clusterOfflineLead;
    void clusterOncallLead;
    // Transition unpinned dormant leads via canonical ledger sweep.
    ledger.dormantSweepLeads(new Date(Date.now() + 2 * 86_400_000));
    const p3 = ledger.createProject({ name: '养生小天才', logins: [primaryLogin.id], pinned: true }, USER);
    ledger.transaction(() => {
      const wellnessMsg = ledger.receiveMessage({
        channel: 'console',
        externalId: 'demo-wellness-1',
        actor: 'console',
        text: '帮我安排今天下午的护眼和颈椎放松节奏，顺便提醒喝水。',
        projectId: p3,
      });
      while (true) {
        const taken = ledger.takeNextTurn(p3, undefined, null);
        if (!taken) break;
        if (taken.message.id === wellnessMsg.id) {
          ledger.writeOutbound({
            channel: 'console',
            text: '已按你的下午专注时段排好三组轻提醒：\n\n- **14:30** 补水 250 ml，远眺窗外 20 秒\n- **16:00** 颈肩后缩与胸椎伸展 2 分钟\n- **17:30** 起身活动手腕与下背，准备收尾',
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
      name: '弹性 GPU 算力池',
      description: '支持按闲置窗口自动休眠与按需唤醒的弹性算力池',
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

    const work = ledger.createTask({
      projectId: p1,
      leadId: tyFrontendLead.id,
      title: 'EU 集群 Webhook 重试抖动修复与全链路验证',
      goal: '定位重试退避溢出、补齐边界与压测回归、执行跨模型独立审阅，并同步灰度播报。',
      acceptance: '全部 18 项边界单测与 10k 并发压测通过，独立审阅无阻断项',
      loginId: primaryLogin.id,
      }, USER);

    const reqMsg = ledger.receiveMessage({
      channel: 'console',
      externalId: 'demo-msg-root',
      actor: 'console',
      text: '排查 EU 集群 Webhook 重试抖动问题，修复退避上限溢出并补齐单测，完成后安排跨模型独立审阅。',
      projectId: p1,
    });
    if (ledger.takeNextTurn(p1)?.message.id !== reqMsg.id) throw new Error('Demo owner message was not taken');

    const tc1 = 'demo-call-1';
    ledger.startRouterCall({
      id: tc1, projectId: p1, messageId: reqMsg.id, messageIds: [reqMsg.id], contextId: null,
      name: 'create_task', request: '{"title":"修复 webhooks/retry.ts 指数退避抖动上限","tier":"standard"}',
    });
    const rctx = { actor: 'router', messageId: reqMsg.id, toolCallId: tc1 };

    // Child 1: READY (completed implementation waiting to be accepted, with rich report & commit)
    const readyTask = ledger.transaction(() => {
      const t = ledger.createTask({
        projectId: p1, parentId: work.id,
        title: '修复 webhooks/retry.ts 指数退避抖动上限',
        goal: '1. 定位指数退避抖动计算溢出点\n2. 限制最大退避窗口 300s 并加随机抖动\n3. 补充 18 组边界回归单测',
        acceptance: 'node --test tests/retry-backoff.test.ts 全绿',
        loginId: primaryLogin.id,
        reviewFocus: '核对退避上限、边界测试与向后兼容性。',
      }, rctx);
      ledger.queueTask(t.id, rctx);
      return t;
    });
    ledger.finishRouterCall(tc1, 'returned', null);

    const run1 = await launched(readyTask.id);
    const report1 = [
      '# Webhook 重试抖动修复交付报告',
      '根因定位：`src/webhooks/retry.ts:84` 在 `attempt > 12` 时未对 `Math.pow(2, attempt) * jitter` 做上限截断，导致重试延迟飙升并引发回调队列堆积。',
      '| 验证项 | 执行节点 | 结果 |\n|---|---|---|\n| 边界单测 `tests/retry-backoff.test.ts` | `linux-gpu-01` | 18 / 18 通过 |\n| 10k 并发压测回归 | `linux-gpu-01` | P99 延迟恢复至 42ms |',
      '```ts\nconst MAX_BACKOFF_MS = 300_000;\nexport function nextDelay(attempt: number): number {\n  const raw = Math.min(MAX_BACKOFF_MS, 1000 * 2 ** Math.min(attempt, 16));\n  return Math.round(raw * (0.85 + Math.random() * 0.3));\n}\n```',
    ].join('\n\n');
    const receipt1 = {
      status: 'done',
      summary: '已修复 `webhooks/retry.ts:84` 退避抖动上限截断并补齐 18 项边界单测，全部通过。',
      artifacts: [{ kind: 'commit', ref: 'e4a91bc' }],
    };
    Object.assign(remote.runOf(run1.id), {
      stdout: said('读取 `src/webhooks/retry.ts` 并复现 attempt > 12 时的指数退避溢出。')
        + toolCall('baseline', 'Bash', { command: 'node --test tests/retry-backoff.test.ts' }) + toolDone('baseline', true)
        + said('基线测试已复现失败，修复后重跑同一用例。')
        + toolCall('t1', 'Read', { file: 'src/webhooks/retry.ts' }) + toolDone('t1')
        + toolCall('t2', 'Edit', { file: 'src/webhooks/retry.ts' }) + toolDone('t2')
        + toolCall('t3', 'Bash', { command: 'node --test tests/retry-backoff.test.ts' }) + toolDone('t3')
        + said('18 项单测全绿，提交交付报告并附提炼的退避上限经验。')
        + ndjson({ type: 'result', is_error: false, result: report1 + '\n\n```receipt\n' + JSON.stringify(receipt1) + '\n```', session_id: 'demo-s1' }),
      exit: 0, pid_alive: false, marked: false, launcher_alive: false,
    });
    await until(() => ledger.getTask(readyTask.id).state === 'ready', 'readyTask settled');

    // Child 2: DONE (already accepted benchmark task)
    const doneTask = ledger.createTask({
      projectId: p1, parentId: work.id,
      title: '补充 10k 并发 Webhook 压测基线',
      goal: '建立 EU 集群 Webhook 并发压测脚本并固化 P99 指标基线。',
      acceptance: 'P99 < 60ms 且零内存泄漏',
      loginId: primaryLogin.id, }, USER);
    ledger.queueTask(doneTask.id, USER);
    const runDone = await launched(doneTask.id);
    Object.assign(remote.runOf(runDone.id), {
      stdout: said('运行 10,000 并发 Webhook 压测基线，P99 = 42ms，内存曲线平稳。')
        + toolCall('b1', 'Bash', { command: 'node scripts/bench-webhook.ts --concurrency=10000' }) + toolDone('b1')
        + ndjson({ type: 'result', is_error: false, result: 'Webhook 压测通过：P99 = 42ms。\n\n```receipt\n' + JSON.stringify({
          status: 'done', summary: '10k 并发压测通过（P99 42ms），基线已固化。',
          artifacts: [{ kind: 'report', ref: FINAL_MESSAGE_REF }],
        }) + '\n```', session_id: 'demo-s2' }),
      exit: 0, pid_alive: false, marked: false, launcher_alive: false,
    });
    await until(() => ledger.getTask(doneTask.id).state === 'ready', 'doneTask ready');
    ledger.acceptTask(doneTask.id, '压测指标达标', USER);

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
      title: '跨模型独立审阅 retry.ts 与向后兼容性',
      goal: '由独立执行器交叉审查 commit e4a91bc，确认无死锁、无旧账本兼容回归。',
      acceptance: '审阅无 P0/P1 阻断项',
      loginId: secondaryLogin.id,
      reviewOf: {
        taskId: readyTask.id, runId: run1.id, revision: readyTask.revision,
        registration: ledger.registerArtifacts(run1.id, []),
      },
    }, USER);
    ledger.queueTask(runTask.id, USER);
    const runRev = await launched(runTask.id);
    remote.runOf(runRev.id).stdout = said('正在独立交叉审阅提交 `e4a91bc` 的边界条件与并发抖动分布。')
      + toolCall('r1', 'Read', { file: 'src/webhooks/retry.ts' }) + toolDone('r1')
      + toolCall('r2', 'Bash', { command: 'git diff HEAD~1 -- src/webhooks/retry.ts' }) + toolDone('r2')
      + said('边界截断逻辑清晰，正在核对 18 个单测覆盖率与回滚方案...');

    // Active task under `cluster` -> `GPU 调度` so both multi-lead teams show live signals in the sidebar tree.
    const clusterTask = ledger.createTask({
      projectId: p2,
      leadId: clusterScheduleLead.id,
      title: '均衡 Q4 批量回测队列的 GPU 显存水位',
      goal: '按弹性算力池可用槽位重排回测作业并发窗口，减少队列抖动。',
      acceptance: '并发利用率提升且零 OOM',
      loginId: primaryLogin.id,
    }, USER);
    ledger.queueTask(clusterTask.id, USER);
    const clusterRun = await launched(clusterTask.id);
    remote.runOf(clusterRun.id).stdout = said('正在采样集群节点显存水位与弹性算力池排队情况。')
      + toolCall('cl1', 'Read', { file: 'cluster/scheduler.toml' }) + toolDone('cl1');

    // Child 4: ASKING (waiting for owner approval)
    const askTask = ledger.createTask({
      projectId: p1, parentId: work.id,
      title: '灰度上线与 #eng-ops 群播报确认',
      goal: '合入后是否同步触发预发压测并将交付摘要播报到企业微信/飞书值班群。',
      acceptance: '按主人决定执行发布动作',
      loginId: primaryLogin.id, }, USER);
    ledger.queueTask(askTask.id, USER);
    ledger.openApproval(askTask.id, [{
      question: '验收合入后是否立即触发预发压测并播报 #eng-ops 群？',
      about: '**预发核验**\n\n1. 18 项边界测试已通过。\n2. 已核对 `10k` 压测基线。\n3. 独立审阅正在进行。',
      recommend: 0,
      options: ['自动合入并播报 #eng-ops 群（推荐）', '仅合入代码，暂不外发群播报'],
    }], USER);

    ledger.openProjectDecision(p1, {
      title: '预发压测的对照版本',
      mode: 'advisory',
      questions: [{ question: '用哪个版本做对照？', options: ['当前生产版', '上次预发版'], recommend: 0 }],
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
      chat_name: '#eng-ops 研发值班群',
      project_id: p1,
      trigger_mode: 'mention_or_rules',
      rule_keywords: ['线上告警', '灰度发布', '回滚'],
      cooldown_seconds: 30,
      notify_events: true,
    });
    const opsGroupId = (groupRes.group as { id: string }).id;

    // 2. Seed REAL Inbound Sources (tycho-v1 Feishu bridge + GitHub PR webhook) with real rotating keys
    const feishuSrc = await apiPost('/api/inbound', {
      name: '飞书研发值班群桥接',
      kind: 'tycho-v1',
      note: '研发值班群快慢分流桥接，仅回读总控公开答复',
      project_ids: [p1],
      broadcast_groups: true,
      broadcast_group_ids: [opsGroupId],
    });
    const feishuSrcId = (feishuSrc.source as { id: string }).id;
    await apiPost(`/api/inbound/${encodeURIComponent(feishuSrcId)}/key`, {});

    const ghSrc = await apiPost('/api/inbound', {
      name: 'GitHub PR 自动审阅 Webhook',
      kind: 'github',
      note: 'PR 打开自动派发跨模型安全审阅并播报值班群',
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
      name: '晨间回归与 Webhook 队列巡检',
      instruction: '拉取最新 main 分支运行核心回归测试，核查 EU 集群 Webhook 重试队列积压并输出晨报。',
      schedule: { kind: 'cron', expr: '0 9 * * 1-5', zone: 'Asia/Shanghai' },
      missed: 'skip',
      push_final: true,
      broadcast_groups: true,
      broadcast_group_ids: [opsGroupId],
    });
    await apiPost(`/api/projects/${p1}/triggers`, {
      name: '每 4 小时健康度与延迟采样',
      instruction: '采样最近 4 小时 Webhook P99 延迟与失败重试分布，异常超过 60ms 自动建单定位。',
      schedule: { kind: 'every', every_ms: 4 * 3600_000, anchor: anchor2h },
      missed: 'skip',
      push_final: false,
    });
    await apiPost(`/api/projects/${p1}/triggers`, {
      name: '午后慢查询与接口基线核查',
      instruction: '核对支付回调与幂等键写入路径的慢 SQL 与连接池水位，必要时给出索引建议。',
      schedule: { kind: 'cron', expr: '30 14 * * 1-5', zone: 'Asia/Shanghai' },
      missed: 'skip',
      push_final: false,
    });
    await apiPost(`/api/projects/${p1}/triggers`, {
      name: '晚间依赖安全扫描与夜间压测',
      instruction: '执行依赖漏洞审计与 10k 并发回归压测，生成夜间质量报告并播报值班群。',
      schedule: { kind: 'cron', expr: '0 21 * * 1-5', zone: 'Asia/Shanghai' },
      missed: 'latest',
      push_final: true,
      broadcast_groups: true,
      broadcast_group_ids: [opsGroupId],
    });
    await apiPost(`/api/projects/${p1}/triggers`, {
      name: '单次灰度放量 2 小时后复盘',
      instruction: '检查 EU 集群灰度放量后错误率与内存曲线，确认无回退后总结上线结论。',
      schedule: { kind: 'once', at: in2h30m },
      missed: 'latest',
      push_final: true,
      broadcast_groups: true,
      broadcast_group_ids: [opsGroupId],
    });
    await apiPost(`/api/projects/${p1}/triggers`, {
      name: '工作就绪自动串联跨模型审阅',
      instruction: '收到 {{task_id}} 就绪事件后，优先用不同厂商模型核对边界单测与回滚方案。',
      source: 'event',
      event: { kind: 'work_ready' },
      push_final: true,
    });
    await apiPost(`/api/projects/${p1}/triggers`, {
      name: '合入后自动触发预发回归并播报',
      instruction: '任务 {{task_id}} 合入主干后自动在 linux-gpu-01 跑预发验证并向 #eng-ops 播报摘要。',
      source: 'event',
      event: { kind: 'merged' },
      push_final: true,
      broadcast_groups: true,
      broadcast_group_ids: [opsGroupId],
    });

    // Also add 2 triggers on tycho-core
    await apiPost(`/api/projects/${p2}/triggers`, {
      name: '每日凌晨零依赖全量单测巡检',
      instruction: '运行 npm run typecheck && npm test 与 OSS 合规体检，发现失败自动定位。',
      schedule: { kind: 'cron', expr: '0 3 * * *', zone: 'Asia/Shanghai' },
      missed: 'skip',
      push_final: true,
    });
    await apiPost(`/api/projects/${p2}/triggers`, {
      name: '验收后自动汇总发版说明草稿',
      instruction: '任务 {{task_id}} 验收通过后整理变更摘要并更新 CHANGELOG 草稿。',
      source: 'event',
      event: { kind: 'accepted' },
      push_final: false,
    });

    // Fire one recent trigger occurrence cleanly in ledger so `最近触发记录` is also populated!
    const pastT = new Date(nowDate.getTime() - 25 * 60_000);
    const recentDemoTrig = ledger.createTrigger(p1, {
      name: '盘前回调通道连通性快检',
      instruction: '快速探活 EU 集群 Webhook 签名与出站超时参数，确认正常。',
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
    createDemoWikiRepo(demoWikiDir, p1, p2);
    const { vault: demoVault } = await ledger.wiki.createVault({
      name: 'Acme Domain Wiki',
      repo_path: demoWikiDir,
      branch: 'main',
      description: '工程域架构规范、多机环境定位与跨项目排障手册（Host 唯一事实源）',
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
        '- 压测门槛：10,000 并发下 P99 延迟需低于 `60ms`，零重复穿透。',
        '- 压测门槛：10,000 并发下 P99 延迟需低于 `60ms`，零重复穿透。\n- 线上参考基线：commit `e4a91bc` 修复 `attempt > 12` 溢出后，10k 并发实测 P99 为 `42ms`。',
      ),
      rationale: '补充 commit e4a91bc 10k 并发实测 P99=42ms 基准数据（严格保留 ## My Notes 人类锁定区）',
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
      new_content: `---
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
      rationale: '新增幂等键轮换与回填流程（草案，待主人核定后并入 [[domains/payments/webhook-backoff]]）',
      base_commit: demoVault.published_commit,
      base_mutation_version: 0,
      proposed_by: '主人',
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
        '3. **知识沉淀**',
        '- **证据留档**：审阅意见与原始证据一并留档，便于事后复核。\n3. **知识沉淀**',
      ),
      rationale: '补充「证据留档」一条（授权前缀内直接成为一次可 revert 的提交）',
      base_commit: currentPlaybook.commit_sha,
      base_mutation_version: currentPlaybook.mutation_version,
      proposed_by: '主人',
      source: 'console',
    }, USER);
    if (landedPlaybook.status !== 'applied') throw new Error('演示种子：授权前缀内的写入应直接提交');
    await ledger.wiki.patrolAll(USER, { syncRemote: false });

    const from30d = new Date(nowDate.getTime() - 30 * 86400_000).toISOString();
    const toNow = nowDate.toISOString();
    const tzOffset = nowDate.getTimezoneOffset();

    // Feed the same account and executor projections as a live Console. The demo key is synthetic.
    service.accounts.put({ name: 'Demo Codex', executor: 'codex', credential: 'demo-only',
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
              { executor: 'dsh', installed: true, version: '0.2.2', logged_in: true },
            ];
      await service.nodes.poll(id, { runs: [], facts: { name: id, hostname: id, platform: 'demo',
        node_id: machine.nodeId!, tycho_version: RELEASE_VERSION, auto_update: true },
        executors: { at: new Date().toISOString(), executors: execs },
        skills: {
          digest: 'demo-skills', synced: [demoSkills[0]!.slug],
          native: {
            codex: id === 'linux-gpu-01'
              ? { linked: [], local: [demoSkills[0]!.slug] }
              : { linked: [demoSkills[0]!.slug], local: [] },
          },
          local_skills: id === 'linux-gpu-01'
            ? [{ slug: demoSkills[0]!.slug, name: demoSkills[0]!.name, description: '这台机器自己维护的版本' }]
            : [],
        },
        output_survey_pending: true });
    }
    ledger.writeOutbound({
      channel: 'console', final: true, replyTo: reqMsg.id,
      text: '退避修复的报告和测试结果已就绪，压测任务已完成。独立复核正在核对边界条件与兼容性。在派发图上选中复核任务可以追踪上游，切到泳道时间线可以查看各轮耗时。此前的[压测截图](tycho-file://expired-load-test)已超过保留期。',
    });
    ledger.finishMessage(reqMsg.id, 'processed');

    // Give the quota popover a real cooldown without inventing a usage window.
    ledger.restRouterLogin(secondaryLogin.id, { message: 'rate limit', resetsAt: new Date(Date.now() + 3600_000).toISOString() });
    const seedMap: Record<string, unknown> = {};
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
    const paths: [string, boolean][] = [
      ['/api/state', true],
      ['/api/summary', true],
      ['/api/locales', true],
      ['/api/overview', true],
      ['/api/doctor', true],
      ['/api/tasks?top=1', true],
      ['/api/tasks/ended?limit=20&offset=0', false],
      [`/api/tasks/ended?limit=20&offset=0&project=${p1}`, false],
      [`/api/tasks/ended?limit=20&offset=0&project=${p2}`, false],
      ['/api/approvals', true],
      ['/api/inbox/history', true],
      ['/api/projects', true],
      ['/api/projects?view=sidebar', true],
      ['/api/messages?limit=1', true],
      ['/api/project-directory', false],
      ['/api/accounts', true],
      ['/api/machines', true],
      ['/api/pools', true],
      ['/api/pools/gpu-elastic/compute?include_park_eligibility=1', true],
      ['/api/node/joins', false],
      ['/api/config-proposals', false],
      ['/api/executors/updates', false],
      ['/api/wiki', true],
      [`/api/wiki/vaults/${encodeURIComponent(demoVault.id)}/pages`, true],
      [`/api/wiki/vaults/${encodeURIComponent(demoVault.id)}/lint`, true],
      [`/api/wiki/vaults/${encodeURIComponent(demoVault.id)}/commits?limit=50`, true],
      ['/api/skills', true],
      ['/api/skill-sources', false],
      ['/api/inbound', true],
      ['/api/im/groups', false],
      ['/api/settings', true],
      ['/api/settings?include_internal=1', true],
      ['/api/quota', false],
      [`/api/usage?from=${encodeURIComponent(from30d)}&to=${encodeURIComponent(toNow)}&tz=${tzOffset}`, false],
      [`/api/usage/competence?from=${encodeURIComponent(from30d)}&to=${encodeURIComponent(toNow)}`, false],
      ['/api/console-sessions', false],
      ['/api/auth/passphrase', false],
      ['/api/github', false],
      ['/api/weixin', false],
      ['/api/replay/cases', false],
      ['/api/messages/unassigned', false],
      [`/api/projects/${p1}/leads`, true],
      [`/api/projects/${p2}/leads`, true],
      [`/api/projects/${p3}/leads`, true],
      [`/api/projects/${p1}/file-catalog`, false],
      [`/api/projects/${p2}/file-catalog`, false],
      [`/api/projects/${p3}/file-catalog`, false],
      [`/api/projects/${p1}/composer-references`, true],
      [`/api/projects/${p2}/composer-references`, true],
      [`/api/projects/${p3}/composer-references`, true],
      [`/api/projects/${p1}/conversation`, true],
      [`/api/projects/${p2}/conversation`, false],
      [`/api/projects/${p3}/conversation`, true],
      [`/api/projects/${p1}/collaboration`, true],
      [`/api/projects/${p2}/collaboration`, true],
      [`/api/projects/${p3}/collaboration`, true],
      [`/api/projects/${p1}/triggers`, false],
      [`/api/projects/${p2}/triggers`, false],
      [`/api/projects/${p3}/triggers`, false],
      [`/api/projects/${p1}/files`, false],
      [`/api/projects/${p2}/files`, false],
      [`/api/projects/${p3}/files`, false],
      [`/api/projects/${p1}/groups`, false],
      [`/api/projects/${p2}/groups`, false],
      [`/api/projects/${p3}/groups`, false],
      [`/api/projects/${p1}/history-evidence?limit=20`, false],
      [`/api/projects/${p2}/history-evidence?limit=20`, false],
      [`/api/messages?project=${p1}&limit=50`, true],
      [`/api/messages?project=${p2}&limit=50`, false],
      [`/api/messages?project=${p3}&limit=50`, true],
      [`/api/messages?limit=50`, true],
    ];
    for (const [p, req] of paths) {
      const val = await apiGet(p, req);
      if (val !== null) seedMap[p] = val;
    }

    // Store canonical aliases for query-parametrized endpoints so ANY date/filter query resolves cleanly
    const usageKey = `/api/usage?from=${encodeURIComponent(from30d)}&to=${encodeURIComponent(toNow)}&tz=${tzOffset}`;
    if (seedMap[usageKey]) seedMap['/api/usage'] = seedMap[usageKey];
    const compKey = `/api/usage/competence?from=${encodeURIComponent(from30d)}&to=${encodeURIComponent(toNow)}`;
    if (seedMap[compKey]) seedMap['/api/usage/competence'] = seedMap[compKey];
    if (seedMap['/api/tasks/ended?limit=20&offset=0']) {
      seedMap['/api/tasks/ended'] = seedMap['/api/tasks/ended?limit=20&offset=0'];
    }

    // Dynamically snapshot EVERY task (including auto-spawned independent review tasks!) and ALL their runs
    const tasksListing = seedMap['/api/tasks?top=1'] as { tasks?: { id: string }[]; children?: { id: string }[] } | undefined;
    const allTaskIds = new Set<string>([
      work.id, readyTask.id, doneTask.id, runTask.id, askTask.id,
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

    async function snapshot(path: string) {
      if (!(path in seedMap)) seedMap[path] = await apiGet(path, true);
      return seedMap[path];
    }

    await snapshot('/api/tasks/ended?limit=50');
    for (const project of [p1, p2, p3]) {
      const prefix = `/api/projects/${project}`;
      const { leads } = seedMap[`${prefix}/leads`] as { leads: { id: string }[] };
      for (const lead of [null, 'root', ...leads.map(({ id }) => id)]) {
        const scope = lead ? `&lead=${encodeURIComponent(lead)}` : '';
        await snapshot(`/api/tasks/ended?limit=50&project=${project}${scope}`);
      }
      for (const lead of [null, ...leads.map(({ id }) => id)]) {
        const scope = lead ? `&lead=${encodeURIComponent(lead)}` : '';
        const metaPath = `${prefix}/conversation?meta_only=1`;
        const meta = await snapshot(metaPath + scope) as { segments: { id: string }[] };
        await snapshot(`/api/messages?project=${project}${scope}&limit=50`);
        for (const segment of meta.segments) {
          const id = encodeURIComponent(segment.id);
          await snapshot(`${metaPath}&segment=${id}${scope}`);
          await snapshot(`/api/messages?segment=${id}&limit=50`);
        }
      }
      for (const kind of [null, 'report', 'ephemeral']) {
        let cursor: string | null = null;
        do {
          const params = new URLSearchParams();
          if (kind) params.set('kind', kind);
          if (cursor) params.set('cursor', cursor);
          params.set('limit', '50');
          const page = await snapshot(`${prefix}/file-catalog?${params}`) as { next_cursor: string | null };
          cursor = page.next_cursor;
        } while (cursor);
      }
    }
    await snapshot(`/api/messages/${reqMsg.id}/changes`);
    await snapshot(`/api/messages/${reqMsg.id}/trajectory`);

    // Dynamically snapshot every Wiki page body for our seeded Domain LLM Wiki vault!
    const wikiPagesBox = seedMap[`/api/wiki/vaults/${encodeURIComponent(demoVault.id)}/pages`] as { pages?: { page_id: string }[] } | undefined;
    for (const pg of wikiPagesBox?.pages ?? []) {
      const pgPath = `/api/wiki/vaults/${encodeURIComponent(demoVault.id)}/page?page_id=${encodeURIComponent(pg.page_id)}`;
      const pgDetail = await apiGet(pgPath, false);
      if (pgDetail !== null) seedMap[pgPath] = pgDetail;
    }

    // Any page the console can open — resident or on demand — is opened at the commit granted to
    // that project, which can differ from today's page.
    for (const projectId of [p1, p2]) {
      const access = seedMap[`/api/projects/${projectId}/collaboration`] as ProjectKnowledgeAccess;
      for (const vault of access.wiki_vaults) {
        for (const page of [...vault.resident, ...(vault.on_demand_pages ?? [])]) {
          const current = `/api/wiki/vaults/${encodeURIComponent(vault.id)}/page?page_id=${encodeURIComponent(page.page_id)}`;
          const path = vault.effective_commit ? `${current}&commit=${encodeURIComponent(vault.effective_commit)}` : current;
          if (!(path in seedMap)) seedMap[path] = await apiGet(path, true);
        }
      }
      // The context preview is asked per role; snapshot one of each so the offline demo answers.
      const preview = `/api/projects/${projectId}/context-preview`;
      const takePreview = async (query: string): Promise<void> => {
        const value = await apiGet(`${preview}?${query}`);
        if (value !== null) seedMap[`${preview}?${query}`] = value;
      };
      await takePreview('role=router');
      const activeLead = access.lead_wiki_prefixes.find((entry) => entry.state === 'active');
      if (activeLead) await takePreview(`role=lead&lead_id=${encodeURIComponent(activeLead.id)}`);
      const previewMachine = access.machines?.[0];
      if (previewMachine) {
        const worker = `role=worker&machine_id=${encodeURIComponent(previewMachine.id)}`;
        await takePreview(worker);
        for (const executor of ['claude', 'codex', 'gemini', 'dsh']) await takePreview(worker + '&executor=' + executor);
      }
    }

    // Polish display-only GitHub remote URL on the snapshotted Wiki vault (offline build safety)
    const wikiIndex = seedMap['/api/wiki'] as { vaults?: Record<string, unknown>[] } | undefined;
    if (wikiIndex?.vaults) {
      for (const v of wikiIndex.vaults) {
        if (v.id === demoVault.id) {
          v.remote_url = 'https://github.com/acme/eng-wiki.git';
          v.repo_path = '~/.tycho/host/wikis/acme-domain-wiki';
        }
      }
    }

    // Minimal environment-only polish: fakeRemote does not hold real node WebSockets or public VPS reverse-proxy,
    // so we mark the 3 seeded machines online and inbound reach ready while keeping 100% of real ledger rows intact.
    const now = new Date().toISOString();
    const machPage = seedMap['/api/machines'] as { machines?: Record<string, unknown>[] } | undefined;
    if (machPage?.machines) {
      machPage.machines = machPage.machines.map((m) => {
        const id = String(m.id);
        const node = (m.node as Record<string, unknown> | null) ?? {};
        return {
          ...m,
          online: true,
          node: {
            ...node,
            connected: true,
            last_seen_at: now,
            protocol: NODE_PROTOCOL,
            release: { version: RELEASE_VERSION, at: now, upgrade: null },
            auto_update: true,
            capabilities: { lead_turns: true, independent_review: true, github_https_fetch: true },
            service: { manager: id === 'linux-gpu-01' ? 'systemd' : id === 'macbook-pro' ? 'launchd' : 'windows-task', state: 'running' },
          },
        };
      });
    }

    const inbPage = seedMap['/api/inbound'] as Record<string, unknown> | undefined;
    if (inbPage) {
      inbPage.reach = { reach: 'ready', reach_text: '已就绪 · 公网 HTTPS 入口可用', public_url: 'https://tycho.example.com' };
    }

    const statePage = seedMap['/api/state'] as Record<string, unknown> | undefined;
    if (statePage) {
      statePage.version = RELEASE_VERSION;
      statePage.demo = true;
      const router = (statePage.router as Record<string, unknown> | undefined) ?? {};
      statePage.router = { ...router, alive: true };
    }

    return { projectId: p1, workId: work.id, seedMap };
  } finally {
    await service.stop();
    rmSync(dataDir, { recursive: true, force: true });
  }
}

function buildDemoEngineSource(projectId: string, workId: string, seedMap: Record<string, unknown>, preview: boolean): string {
  const serialized = JSON.stringify({ projectId, workId, seedMap }).replace(/<\/script>/gi, '<\\/script>');
  return `// Tycho Interactive Static Demo Engine (runs the real React Console in-browser with zero backend)
(function () {
  const INITIAL = ${serialized};
  const preview = ${preview};
  const demoBase = new URL('./', document.baseURI);
  const locale = new URLSearchParams(location.search).get('lang');
  if (preview && (locale === 'en' || locale === 'zh')) {
    // Console reads the locale directory at bootstrap and the host state on subscription.
    const selected = locale === 'zh' ? 'zh-CN' : 'en';
    INITIAL.seedMap['/api/locales'].active = selected;
    INITIAL.seedMap['/api/state'].locale = selected;
    try {
      const theme = localStorage.getItem('starlight-theme');
      if (theme === 'light' || theme === 'dark') localStorage.setItem('tycho.theme', theme);
      else localStorage.removeItem('tycho.theme');
    } catch {}
  }
  function unsupported() {
    return jsonRes({ error: 'This action is unavailable in the offline demo', code: 'demo_unsupported' }, 501);
  }
  const deepClone = (v) => JSON.parse(JSON.stringify(v));
  let db = deepClone(INITIAL.seedMap);
  const inboxReviewBatches = new Map();
  const DEFAULT_PROJECT = INITIAL.projectId;
  const DEFAULT_WORK = INITIAL.workId;

  // Prevent /sw.js 404 console error when running as a static sub-path Demo
  try {
    if (navigator.serviceWorker && typeof navigator.serviceWorker.register === 'function') {
      navigator.serviceWorker.register = () => Promise.resolve({ scope: './', update: () => Promise.resolve() });
    }
  } catch {}

  const routes = {
    overview: '#/dispatch',
    dispatch: '#/dispatch',
    decisions: '#/inbox',
    inbox: '#/inbox',
    performance: '#/compute?tab=usage',
    schedule: '#/schedule',
    timeline: '#/dispatch?view=timeline',
    compute: '#/compute',
    project: '#/agents/' + DEFAULT_PROJECT + '/chat',
    work: '#/agents/' + DEFAULT_PROJECT + '/work',
    files: '#/agents/' + DEFAULT_PROJECT + '/files',
    collab: '#/agents/' + DEFAULT_PROJECT + '/wiki',
    triggers: '#/agents/' + DEFAULT_PROJECT + '/schedule',
    wiki: '#/wiki',
    skills: '#/skills',
    accounts: '#/compute',
    machines: '#/compute?tab=machines',
    inbound: '#/system/channels',
    system: '#/system',
  };
  function syncMetaScheme(theme) {
    let meta = document.querySelector('meta[name="color-scheme"]');
    if (!meta && document.head) {
      meta = document.createElement('meta');
      meta.setAttribute('name', 'color-scheme');
      document.head.appendChild(meta);
    }
    if (meta) meta.setAttribute('content', theme === 'dark' || theme === 'light' ? theme : 'light dark');
  }
  let pendingSelection;
  function navigate(route) {
    pendingSelection?.disconnect();
    if (!Object.hasOwn(routes, route)) return;
    window.location.hash = routes[route];
    // The usage subview is a radio group with local state in the real Console.
    if (route === 'performance') {
      const selectDiagnostics = () => {
        const control = document.querySelector('main input[type="radio"][value="performance"]');
        if (window.location.hash === routes.performance && control) {
          pendingSelection.disconnect();
          control.click();
        }
      };
      pendingSelection = new MutationObserver(selectDiagnostics);
      pendingSelection.observe(document.documentElement, { childList: true, subtree: true });
      selectDiagnostics();
    }
  }
  if (!window.location.hash || window.location.hash === '#' || window.location.hash === '#/') {
    navigate(new URLSearchParams(window.location.search).get('go') || 'overview');
  }
  window.addEventListener('message', (ev) => {
    if (ev.origin !== window.location.origin || ev.source !== window.parent) return;
    const d = ev.data;
    if (!d || typeof d !== 'object') return;
    if (d.type === 'tycho-demo-nav') {
      navigate(d.route);
    } else if (d.type === 'tycho-demo-theme') {
      document.documentElement.setAttribute('data-ui', 'v1');
      if (d.theme === 'dark' || d.theme === 'light') {
        document.documentElement.setAttribute('data-theme', d.theme);
        syncMetaScheme(d.theme);
        try { localStorage.setItem('tycho.theme', d.theme); } catch {}
      } else {
        document.documentElement.removeAttribute('data-theme');
        syncMetaScheme('system');
        try { localStorage.removeItem('tycho.theme'); } catch {}
      }
    }
  });

  // Virtual EventSource('/api/stream') bus for real-time SSE updates
  const streams = new Set();
  function emitSSE(type, payload) {
    const data = JSON.stringify(payload);
    for (const s of streams) s._dispatch(type, data);
  }

  class DemoEventSource {
    constructor(url) {
      this.url = url;
      this.onopen = null;
      this.onerror = null;
      this._listeners = new Map();
      streams.add(this);
      setTimeout(() => { if (this.onopen) this.onopen(); }, 25);
    }
    addEventListener(type, fn) {
      const set = this._listeners.get(type) || new Set();
      set.add(fn);
      this._listeners.set(type, set);
    }
    removeEventListener(type, fn) {
      this._listeners.get(type)?.delete(fn);
    }
    _dispatch(type, data) {
      const set = this._listeners.get(type);
      if (set) for (const fn of set) fn({ data });
    }
    close() { streams.delete(this); }
  }
  window.EventSource = DemoEventSource;
  setInterval(() => emitSSE('ping', {}), 15000);

  function jsonRes(obj, status = 200) {
    return new Response(JSON.stringify(obj), {
      status,
      headers: { 'Content-Type': 'application/json; charset=utf-8' },
    });
  }

  let seq = 1;
  const uid = (prefix) => prefix + '_' + String(Date.now()).slice(-6) + '_' + (seq++);

  function findTaskListing(taskId) {
    const listing = db['/api/tasks?top=1'];
    if (!listing) return null;
    const all = [...(listing.tasks || []), ...(listing.children || [])];
    return all.find(t => t.id === taskId) || null;
  }

  function appendMessage(projectId, msg) {
    const scope = msg.lead_id ? '&lead=' + encodeURIComponent(msg.lead_id) : '';
    const keys = ['/api/messages?project=' + projectId + scope + '&limit=50', '/api/messages?limit=50'];
    if (msg.segment_id) keys.push('/api/messages?segment=' + msg.segment_id + '&limit=50');
    for (const k of keys) {
      if (!db[k]) db[k] = { messages: [], changes: {} };
      const arr = db[k].messages || [];
      const idx = arr.findIndex(m => m.id === msg.id);
      if (idx >= 0) arr[idx] = msg;
      else arr.push(msg);
    }
    emitSSE('message', msg);
  }

  function handleSendMessage(body, externalId) {
    const projectId = body.project_id || DEFAULT_PROJECT;
    const text = String(body.text || '').trim();
    const leadId = body.lead_id || null;
    const scope = leadId ? '&lead=' + encodeURIComponent(leadId) : '';
    const conv = db['/api/projects/' + projectId + '/conversation?meta_only=1' + scope];
    const segId = conv?.segment || null;
    const now = new Date().toISOString();
    const inId = uid('msg_in');
    const inMsg = {
      id: inId, created_at: now, direction: 'in', channel: 'console',
      external_id: externalId || ('demo:' + inId), actor: 'owner', text, references: body.references || [], state: 'processing', final: 1,
      project_id: projectId, lead_id: leadId, segment_id: segId,
    };
    appendMessage(projectId, inMsg);

    const outId = uid('msg_out');
    const newTaskId = uid('task_demo');
    const shortTitle = text.length > 26 ? text.slice(0, 26) + '…' : text;
    const replySteps = [
      '正在为「' + shortTitle + '」创建示例任务…',
      '已创建示例任务「' + shortTitle + '」。在项目任务列表查看进展和交付。需要独立复核时，可在任务中指定关注点。',
    ];

    setTimeout(() => {
      emitSSE('delta', { message_id: outId, reply_to: inId, project_id: projectId, lead_id: leadId, segment_id: segId, text: replySteps[0] });
    }, 260);

    setTimeout(() => {
      const listing = db['/api/tasks?top=1'] || { tasks: [], children: [] };
      const templateChild = (listing.children || [])[0] || (listing.tasks || [])[0] || {};
      const newTask = {
        ...deepClone(templateChild),
        id: newTaskId,
        parent_id: DEFAULT_WORK,
        project_id: projectId,
        title: shortTitle,
        goal: text,
        tier: body.task_intent?.tier || 'standard',
        independent_review: body.task_intent?.independent_review ? 1 : 0,
        review_focus: body.task_intent?.review_focus || null,
        owner_accept_required: body.task_intent?.owner_accept_required ? 1 : 0,
        state: 'running',
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
        summary: { dot: 'running', line: 'Claude @ linux-gpu-01 正在执行…' },
      };
      listing.children = [...(listing.children || []), newTask];
      const templateDetailKey = Object.keys(db).find((k) => /^\\/api\\/tasks\\/[^/?]+$/.test(k) && db[k]?.task);
      const templateDetail = templateDetailKey ? deepClone(db[templateDetailKey]) : { task: newTask, work: findTaskListing(DEFAULT_WORK) || newTask, children: [], runs: [], approvals: [] };
      const newRunId = uid('run');
      templateDetail.task = newTask;
      templateDetail.work = findTaskListing(DEFAULT_WORK) || newTask;
      templateDetail.children = [];
      templateDetail.approvals = [];
      if (Array.isArray(templateDetail.runs) && templateDetail.runs.length) {
        templateDetail.runs = [{ ...templateDetail.runs[0], id: newRunId, task_id: newTaskId, state: 'running', created_at: new Date().toISOString() }];
      } else {
        templateDetail.runs = [];
      }
      db['/api/tasks/' + newTaskId] = templateDetail;
      db['/api/messages/' + inId + '/changes'] = {
        changes: [{ id: uid('chg'), kind: 'create_task', title: shortTitle }],
        tasks: [{ id: newTaskId, title: shortTitle, state: 'running', tier: newTask.tier }],
      };
      const outMsg = {
        id: outId, created_at: new Date().toISOString(), direction: 'out', channel: 'console',
        external_id: 'reply:' + inId, actor: 'router', text: replySteps[1], state: 'processed', final: 1,
        project_id: projectId, lead_id: leadId, segment_id: segId,
      };
      inMsg.state = 'processed';
      appendMessage(projectId, inMsg);
      appendMessage(projectId, outMsg);
      emitSSE('task', { id: newTaskId, state: 'running' });
      emitSSE('changed', { at: Date.now() });
    }, 900);

    // Settle the task after 3.2s. Knowledge lives in the Git Wiki served by the /api/wiki
    // snapshots, so nothing is proposed into a ledger library here.
    setTimeout(() => {
      const t = findTaskListing(newTaskId);
      if (t) {
        t.state = 'ready';
        t.summary = { dot: 'waiting', line: '执行与单测已通过，等待验收' };
      }
      if (db['/api/tasks/' + newTaskId]?.task) {
        db['/api/tasks/' + newTaskId].task.state = 'ready';
      }
      emitSSE('task', { id: newTaskId, state: 'ready' });
      emitSSE('changed', { at: Date.now() });
    }, 3200);

    return jsonRes({ id: inId }, 201);
  }

  const nativeFetch = window.fetch.bind(window);
  window.fetch = async function (input, init) {
    const rawUrl = typeof input === 'string' ? input : (input instanceof Request ? input.url : String(input));
    const parsed = new URL(rawUrl, preview ? document.baseURI : window.location.origin);
    if (preview && parsed.origin !== demoBase.origin) return unsupported();
    const pathWithQuery = parsed.pathname + parsed.search;
    const method = ((init && init.method) || (input instanceof Request ? input.method : 'GET')).toUpperCase();

    if (!parsed.pathname.startsWith('/api/')) {
      if (preview && !parsed.pathname.startsWith(demoBase.pathname)) return unsupported();
      return nativeFetch(input, init);
    }

    let body = {};
    if (init && typeof init.body === 'string') {
      try { body = JSON.parse(init.body); } catch {}
    }

    if (preview && method === 'PUT' && parsed.pathname === '/api/settings/ui.locale') {
      if (body.value !== 'en' && body.value !== 'zh-CN') return unsupported();
      db['/api/locales'].active = body.value;
      db['/api/state'].locale = body.value;
      emitSSE('changed', { at: Date.now() });
      return jsonRes({ ok: true });
    }

    // Handle live interactive mutations
    if (method === 'POST' && parsed.pathname === '/api/inbox/review') {
      const cards = db['/api/approvals']?.approvals || [];
      const selected = (body.ids || []).map(id => cards.find(card => card.id === id));
      if (!selected.length || selected.some(card => !card || card.state !== 'answered' || card.reviewed_at)) return unsupported();
      const token = crypto.randomUUID();
      const at = new Date().toISOString();
      for (const card of selected) card.reviewed_at = at;
      inboxReviewBatches.set(token, { selected, at });
      emitSSE('changed', { at: Date.now() });
      return jsonRes({ token });
    }
    if (method === 'POST' && parsed.pathname === '/api/inbox/undo-review') {
      const batch = inboxReviewBatches.get(body.token);
      if (!batch) return unsupported();
      const restored = batch.selected.filter(card => card.reviewed_at === batch.at);
      for (const card of restored) card.reviewed_at = null;
      inboxReviewBatches.delete(body.token);
      emitSSE('changed', { at: Date.now() });
      return jsonRes({ restored: restored.length });
    }
    if (method === 'POST' && parsed.pathname === '/api/messages') {
      return handleSendMessage(body, new Headers(init?.headers).get(${JSON.stringify(MESSAGE_REQUEST_HEADER)}));
    }
    if (method === 'POST' && parsed.pathname === '/api/quota/refresh') {
      return jsonRes(deepClone(db['/api/quota'] || { logins: [], refreshed_at: new Date().toISOString() }));
    }
    if (method === 'POST' && parsed.pathname === '/api/executors/updates/check') {
      return jsonRes(deepClone(db['/api/executors/updates'] || { machines: [], checked_at: new Date().toISOString() }));
    }
    const apMatch = method === 'POST' && /^\\/api\\/approvals\\/([^/]+)\\/answer$/.exec(parsed.pathname);
    if (apMatch) {
      const apId = decodeURIComponent(apMatch[1]);
      const apData = db['/api/approvals'];
      if (preview && !apData?.approvals?.some(a => a.id === apId)) return unsupported();
      if (apData?.approvals) {
        for (const a of apData.approvals) {
          if (a.id === apId) {
            a.state = 'answered';
            a.answers = body.answers || ['已确认'];
            a.answered_via = 'console';
            const t = findTaskListing(a.task_id);
            if (t) { t.state = 'ready'; t.summary = { dot: 'waiting', line: '已确认决策，待验收' }; }
          }
        }
      }
      emitSSE('changed', { at: Date.now() });
      return jsonRes({ status: 'accepted' });
    }
    const accMatch = method === 'POST' && /^\\/api\\/tasks\\/([^/]+)\\/accept$/.exec(parsed.pathname);
    if (accMatch) {
      const tid = decodeURIComponent(accMatch[1]);
      const t = findTaskListing(tid);
      if (preview && !t) return unsupported();
      if (t) { t.state = 'done'; t.summary = { dot: 'success', line: '已验收合并' }; }
      if (db['/api/tasks/' + tid]?.task) db['/api/tasks/' + tid].task.state = 'done';
      emitSSE('task', { id: tid, state: 'done' });
      emitSSE('changed', { at: Date.now() });
      return jsonRes({ task: t || { id: tid, state: 'done' } });
    }
    const trigToggleMatch = method === 'POST' && /^\\/api\\/triggers\\/([^/]+)\\/enabled$/.exec(parsed.pathname);
    if (trigToggleMatch) {
      const tid = decodeURIComponent(trigToggleMatch[1]);
      for (const key of Object.keys(db)) {
        if (!key.endsWith('/triggers')) continue;
        const page = db[key];
        const found = (page?.triggers || []).find(t => t.id === tid);
        if (found) {
          found.enabled = Boolean(body.enabled);
          emitSSE('changed', { at: Date.now() });
          return jsonRes({ trigger: deepClone(found) });
        }
      }
      return preview ? unsupported() : jsonRes({ ok: true });
    }
    // Interactive Domain LLM Wiki handlers
    if (method === 'POST' && parsed.pathname === '/api/wiki/patrol') {
      const wikiBox = db['/api/wiki'];
      const nowIso = new Date().toISOString();
      const targetId = typeof body.vault_id === 'string' && body.vault_id ? body.vault_id : null;
      const vaults = (wikiBox?.vaults || []).filter(v => !targetId || v.id === targetId);
      if (preview && targetId && !vaults.length) return unsupported();
      const results = vaults.map(v => {
        v.last_patrol_at = nowIso;
        v.last_patrol_issues = 0;
        const lint = db['/api/wiki/vaults/' + encodeURIComponent(v.id) + '/lint'] || { checked_pages: v.page_count || 0, issues: [] };
        return {
          vault_id: v.id,
          vault_name: v.name,
          commit: v.published_commit || '',
          patrolled_at: nowIso,
          synced: true,
          sync_error: null,
          push_error: null,
          checked_pages: lint.checked_pages ?? (v.page_count || 0),
          issues: lint.issues || [],
        };
      });
      const totalIssues = results.reduce((acc, item) => acc + (item.issues?.length || 0), 0);
      emitSSE('changed', { at: Date.now() });
      return jsonRes({ patrolled_at: nowIso, total_issues: totalIssues, vaults: results });
    }
    const wikiSyncMatch = method === 'POST' && /^\\/api\\/wiki\\/vaults\\/([^/]+)\\/sync$/.exec(parsed.pathname);
    if (wikiSyncMatch) {
      const vid = decodeURIComponent(wikiSyncMatch[1]);
      const v = (db['/api/wiki']?.vaults || []).find(item => item.id === vid);
      if (preview && !v) return unsupported();
      const lint = db['/api/wiki/vaults/' + encodeURIComponent(vid) + '/lint'] || { vault_id: vid, commit_sha: v?.published_commit || '', checked_pages: v?.page_count || 0, issues: [] };
      if (v) v.last_synced_at = new Date().toISOString();
      emitSSE('changed', { at: Date.now() });
      return jsonRes({ commit: v?.published_commit || '', indexed: v?.page_count || 0, added: [], updated: [], removed: [], lint });
    }
    const wikiPushMatch = method === 'POST' && /^\\/api\\/wiki\\/vaults\\/([^/]+)\\/push$/.exec(parsed.pathname);
    if (wikiPushMatch) {
      const vid = decodeURIComponent(wikiPushMatch[1]);
      const v = (db['/api/wiki']?.vaults || []).find(item => item.id === vid);
      if (preview && !v) return unsupported();
      if (v) v.last_pushed_at = new Date().toISOString();
      emitSSE('changed', { at: Date.now() });
      return jsonRes({ commit: v?.published_commit || '', pushed: true });
    }
    const wikiPatchMatch = method === 'PATCH' && /^\\/api\\/wiki\\/vaults\\/([^/]+)$/.exec(parsed.pathname);
    if (wikiPatchMatch) {
      const vid = decodeURIComponent(wikiPatchMatch[1]);
      const v = (db['/api/wiki']?.vaults || []).find(item => item.id === vid);
      if (preview && !v) return unsupported();
      if (v) {
        if (body.default_access === 'granted_only' || body.default_access === 'all_projects') v.default_access = body.default_access;
        if (Array.isArray(body.default_path_prefixes)) v.default_path_prefixes = body.default_path_prefixes;
        if (typeof body.description === 'string') v.description = body.description;
      }
      emitSSE('changed', { at: Date.now() });
      return jsonRes({ vault: deepClone(v || { id: vid }) });
    }
    const wikiGrantMatch = method === 'POST' && /^\\/api\\/wiki\\/vaults\\/([^/]+)\\/grants$/.exec(parsed.pathname);
    if (wikiGrantMatch) {
      const vid = decodeURIComponent(wikiGrantMatch[1]);
      const v = (db['/api/wiki']?.vaults || []).find(item => item.id === vid);
      if (preview && !v) return unsupported();
      if (v && body.project_id) {
        v.grants = (v.grants || []).filter(g => g.project_id !== body.project_id);
        const g = {
          id: uid('wg'), vault_id: vid, project_id: body.project_id,
          pinned_commit: body.pinned_commit || null,
          write_path_prefixes: Array.isArray(body.write_path_prefixes) ? body.write_path_prefixes : [],
          path_prefixes: Array.isArray(body.path_prefixes) ? body.path_prefixes : [],
          granted_at: new Date().toISOString(),
        };
        v.grants.push(g);
        emitSSE('changed', { at: Date.now() });
        return jsonRes({ grant: g });
      }
      return preview ? unsupported() : jsonRes({ ok: true });
    }
    const wikiRevokeMatch = method === 'DELETE' && /^\\/api\\/wiki\\/vaults\\/([^/]+)\\/grants\\/([^/]+)$/.exec(parsed.pathname);
    if (wikiRevokeMatch) {
      const vid = decodeURIComponent(wikiRevokeMatch[1]);
      const pid = decodeURIComponent(wikiRevokeMatch[2]);
      const v = (db['/api/wiki']?.vaults || []).find(item => item.id === vid);
      if (preview && !v) return unsupported();
      if (preview && !v.grants?.some(g => g.project_id === pid)) return unsupported();
      if (v && Array.isArray(v.grants)) v.grants = v.grants.filter(g => g.project_id !== pid);
      emitSSE('changed', { at: Date.now() });
      return jsonRes({ ok: true });
    }
    // Interactive Wave 3B compute-pool sleep / wake / reconcile handlers
    const poolComputeMatch = method === 'POST' && /^\\/api\\/pools\\/([^/]+)\\/compute\\/(park|wake|reconcile)$/.exec(parsed.pathname);
    if (poolComputeMatch) {
      const pid = decodeURIComponent(poolComputeMatch[1]);
      const action = poolComputeMatch[2];
      const key = '/api/pools/' + encodeURIComponent(pid) + '/compute?include_park_eligibility=1';
      const payload = db[key];
      if (!payload) return jsonRes({ error: 'pool not found', code: 'RESOURCE_NOT_FOUND', detail: {} }, 404);
      const syncPoolSummary = () => {
        const insts = payload.instances || [];
        const summary = {
          instances: insts.length,
          active: insts.filter((i) => i.state === 'active').length,
          parked: insts.filter((i) => i.state === 'parked').length,
          destroyed: insts.filter((i) => i.state === 'destroyed').length,
          unknown: insts.filter((i) => i.state === 'unknown').length,
          needs_verification: insts.filter((i) => i.needs_verification).length,
          open_operations: (payload.open_operations || []).length,
        };
        for (const listKey of ['/api/machines', '/api/pools']) {
          const pools = db[listKey]?.pools || [];
          for (const pool of pools) {
            if (pool.id === pid) pool.compute = summary;
          }
        }
      };
      if (action === 'park') {
        const inst = (payload.instances || []).find((i) => i.resource_uid === body.resource_uid);
        if (!inst) return jsonRes({ error: 'instance not found', code: 'RESOURCE_NOT_FOUND', detail: {} }, 404);
        if (inst.park_eligibility && !inst.park_eligibility.eligible) {
          return jsonRes({
            error: 'park blocked by safety gate',
            code: 'PARK_BLOCKED',
            detail: {
              blocks: inst.park_eligibility.blocks,
              idleMs: inst.park_eligibility.idle_ms,
              requiredIdleMs: inst.park_eligibility.required_idle_ms,
            },
          }, 409);
        }
        inst.state = 'parked';
        inst.revision = (inst.revision || 1) + 1;
        inst.observed_at = new Date().toISOString();
        inst.park_eligibility = { eligible: false, blocks: ['state_not_active'], idle_ms: null, required_idle_ms: 1800000 };
        syncPoolSummary();
        emitSSE('changed', { domain: 'machines' });
        return jsonRes({ ok: true, instance: deepClone(inst), replayed: false, merged: false });
      }
      if (action === 'wake') {
        const inst = (payload.instances || []).find((i) => i.resource_uid === body.resource_uid);
        if (!inst) return jsonRes({ error: 'instance not found', code: 'RESOURCE_NOT_FOUND', detail: {} }, 404);
        inst.state = 'active';
        inst.revision = (inst.revision || 1) + 1;
        inst.observed_at = new Date().toISOString();
        inst.needs_verification = false;
        inst.verification_reason = null;
        inst.park_eligibility = { eligible: true, blocks: [], idle_ms: 3600000, required_idle_ms: 1800000 };
        syncPoolSummary();
        emitSSE('changed', { domain: 'machines' });
        return jsonRes({ ok: true, instance: deepClone(inst), replayed: false, merged: false });
      }
      // reconcile
      const targetOpId = typeof body.operation_id === 'string' && body.operation_id ? body.operation_id : null;
      const ops = (payload.open_operations || []).filter((op) => !targetOpId || op.id === targetOpId);
      payload.open_operations = (payload.open_operations || []).filter((op) => targetOpId && op.id !== targetOpId);
      const outcomes = ops.map((op) => {
        const inst = (payload.instances || []).find((i) => i.resource_uid === op.resource_uid);
        if (inst) {
          inst.state = 'active';
          inst.revision = (inst.revision || 1) + 1;
          inst.needs_verification = false;
          inst.verification_reason = null;
          inst.open_operation = null;
          inst.observed_at = new Date().toISOString();
          inst.park_eligibility = { eligible: true, blocks: [], idle_ms: 3600000, required_idle_ms: 1800000 };
        }
        return { operation_id: op.id, resource_uid: op.resource_uid, state: 'confirmed', settled: true };
      });
      syncPoolSummary();
      emitSSE('changed', { domain: 'machines' });
      return jsonRes({ ok: true, pool_id: pid, outcomes });
    }

    // One-click revert from the Audit Feed: append a reverse commit to the snapshot list, keeping
    // the reverts_sha back-reference on the new row exactly as the service does.
    const wikiRevertMatch = method === 'POST' && /^\\/api\\/wiki\\/vaults\\/([^/]+)\\/revert$/.exec(parsed.pathname);
    if (wikiRevertMatch) {
      const vid = decodeURIComponent(wikiRevertMatch[1]);
      const v = (db['/api/wiki']?.vaults || []).find(item => item.id === vid);
      const key = Object.keys(db).find(k => k.startsWith('/api/wiki/vaults/' + encodeURIComponent(vid) + '/commits'));
      const box = key ? db[key] : null;
      const list = box?.commits || box?.items;
      const reversed = typeof body.commit === 'string' ? body.commit : '';
      const commit = (reversed.slice(0, 39) || '000000000000000000000000000000000000000') + '1';
      const row = {
        vault_id: vid, commit_sha: commit, parent_sha: v?.published_commit || null,
        at: new Date().toISOString(), actor_ref: 'owner', origin: 'console',
        operation_key: null, reverts_sha: reversed || null,
        summary: 'Revert ' + (reversed ? reversed.slice(0, 8) : 'commit'), paths: [],
      };
      if (Array.isArray(list)) list.unshift(row);
      emitSSE('changed', { at: Date.now() });
      return jsonRes({ commit, parent_sha: row.parent_sha, pushed: false, remote_ref: null });
    }

    // Serve GET snapshots (exact match, then pathname match, then schema-exact fallbacks — never empty {})
    if (method === 'GET') {
      if (parsed.pathname === '/api/wiki/search') {
        const q = (parsed.searchParams.get('q') || '').trim().toLowerCase();
        const vid = parsed.searchParams.get('vault_id') || '';
        const vaults = (db['/api/wiki']?.vaults || []).filter(v => !vid || v.id === vid);
        const hits = [];
        for (const v of vaults) {
          const pageList = db['/api/wiki/vaults/' + encodeURIComponent(v.id) + '/pages']?.pages || [];
          for (const pg of pageList) {
            const detail = db['/api/wiki/vaults/' + encodeURIComponent(v.id) + '/page?page_id=' + encodeURIComponent(pg.page_id)];
            const haystack = [pg.title, pg.summary, pg.path, ...(pg.search_phrases || []), detail?.body || ''].join(' ').toLowerCase();
            if (!q || haystack.includes(q)) {
              hits.push({
                vault_id: v.id,
                vault_name: v.name,
                page_id: pg.page_id,
                path: pg.path,
                title: pg.title,
                summary: pg.summary || '',
                owner: pg.owner || '',
                scope: pg.scope || '',
                status: pg.status || 'active',
                commit_sha: pg.commit_sha || v.published_commit || '',
                score: pg.title.toLowerCase().includes(q) ? 1.0 : 0.72,
                coverage: 1,
              });
            }
          }
        }
        return jsonRes({ hits });
      }
      if (parsed.pathname === '/api/usage/performance') {
        const params = parsed.searchParams;
        const days = (Date.parse(params.get('to')) - Date.parse(params.get('from'))) / 86400000;
        const report = db[parsed.pathname + '/' + days + '/' + (params.get('project_id') || '')];
        return report ? jsonRes(report) : jsonRes({ error: 'No demo sample for this window' }, 404);
      }
      if (pathWithQuery in db) return jsonRes(deepClone(db[pathWithQuery]));
      if (parsed.pathname === '/api/tasks/ended' && parsed.searchParams.has('q')) {
        const scope = new URLSearchParams(parsed.searchParams);
        const words = scope.get('q').trim().toLowerCase();
        scope.delete('q');
        const page = db[parsed.pathname + '?' + scope];
        if (!page || page.next) return jsonRes({ error: 'History unavailable for this offline filter' }, 404);
        const works = page.works.filter(task => task.title.toLowerCase().includes(words) || task.id.toLowerCase() === words);
        const parents = new Map(page.children.map(task => [task.id, task.parent_id]));
        const matched = new Set(works.map(task => task.id));
        const children = page.children.filter(task => {
          let parent = task.parent_id;
          while (parent && !matched.has(parent)) parent = parents.get(parent);
          return Boolean(parent);
        });
        return jsonRes({ works, children, total: works.length, next: null });
      }
      if ((parsed.pathname === '/api/tasks/ended' && parsed.search) || parsed.pathname.endsWith('/conversation') || parsed.pathname.endsWith('/file-catalog')
          || parsed.pathname.endsWith('/report') || parsed.pathname.endsWith('/trajectory')
          || (parsed.pathname.endsWith('/page') && parsed.searchParams.has('commit'))) {
        return jsonRes({ error: 'This view is unavailable in the offline demo' }, 404);
      }
      if (parsed.pathname in db) return jsonRes(deepClone(db[parsed.pathname]));
      if (preview) return unsupported();
      if (parsed.pathname === '/api/wiki') return jsonRes(deepClone(db['/api/wiki'] || { vaults: [], projects: [], patrol: { interval_ms: 21600000, sync_remote: true } }));
      if (parsed.pathname.startsWith('/api/wiki/vaults/') && parsed.pathname.endsWith('/commits')) {
        const key = Object.keys(db).find(k => k.startsWith(parsed.pathname + '?'));
        return jsonRes(key ? deepClone(db[key]) : { commits: [], next_cursor: null });
      }
      if (parsed.pathname === '/api/skills') return jsonRes(deepClone(db['/api/skills'] || { dir: '', skills: [], ignored: [], registry: {} }));
      if (parsed.pathname === '/api/skill-sources') return jsonRes(deepClone(db['/api/skill-sources'] || { sources: [] }));
      if (parsed.pathname.endsWith('/collaboration')) return jsonRes(deepClone(db[parsed.pathname] || { wiki_vaults: [], lead_wiki_prefixes: [], machines: [], skills: [], local_skills: [] }));
      // The context preview is asked per role: answer from whichever sample of that role the seed
      // captured, and with an empty-but-shaped report when it captured none.
      if (parsed.pathname.endsWith('/context-preview')) {
        const role = parsed.searchParams.get('role') ?? 'router';
        const exact = parsed.pathname + parsed.search;
        const sample = exact in db ? exact : Object.keys(db).find((key) => key.startsWith(parsed.pathname + '?') && key.includes('role=' + role));
        return jsonRes(sample === undefined
          ? {
            role, project_id: '', lead_id: null, machine_id: null, limit_bytes: 0,
            limit_label: role === 'worker' ? 'wiki.briefLimitKb' : 'router.materialKb',
            blocks: [], total: { bytes: 0, tokens: 0, over_limit: false },
            diagnostics: [], native_sync: [], text: '',
          }
          : deepClone(db[sample]));
      }
      if (parsed.pathname === '/api/project-directory') return jsonRes({ peers: [] });
      if (parsed.pathname === '/api/quota') return jsonRes({ logins: [], refreshed_at: new Date().toISOString() });
      if (parsed.pathname === '/api/usage') return jsonRes(deepClone(db['/api/usage'] || { total: { tokens: 0, cost_usd: 0, rounds: 0 }, days: [], by_project: [], by_login: [], by_machine: [], tasks: [] }));
      if (parsed.pathname === '/api/usage/competence') return jsonRes(deepClone(db['/api/usage/competence'] || { rows: [], totals: { rounds: 0, total_tokens: 0, list_cost_usd: 0 } }));
      if (parsed.pathname === '/api/tasks/ended') return jsonRes(deepClone(db['/api/tasks/ended'] || { total: 0, tasks: [], children: [] }));
      if (parsed.pathname === '/api/console-sessions') return jsonRes(deepClone(db['/api/console-sessions'] || { sessions: [], durations: [] }));
      if (parsed.pathname === '/api/auth/passphrase') return jsonRes(deepClone(db['/api/auth/passphrase'] || { configured: false }));
      if (parsed.pathname === '/api/github') return jsonRes(deepClone(db['/api/github'] || { connected: false, connection: null }));
      if (parsed.pathname === '/api/weixin') return jsonRes(deepClone(db['/api/weixin'] || { state: 'disconnected' }));
      if (parsed.pathname === '/api/replay/cases') return jsonRes({ cases: [] });
      if (parsed.pathname.startsWith('/api/messages/') && parsed.pathname.endsWith('/changes')) {
        return jsonRes({ changes: [], tasks: [] });
      }
      if (parsed.pathname.startsWith('/api/messages')) {
        return jsonRes({ messages: [], changes: {} });
      }
      if (parsed.pathname.endsWith('/feedback')) return jsonRes({ feedback: [] });
      if (parsed.pathname.endsWith('/facts')) return jsonRes({ facts: [], runs: [] });
      if (parsed.pathname.endsWith('/diff')) return jsonRes({ files: [], stat: '', diff: '', empty: true });
      if (parsed.pathname.endsWith('/deliverables')) return jsonRes({ deliverables: [] });
      if (parsed.pathname.endsWith('/leads')) return jsonRes({ leads: [], root: null });
      if (parsed.pathname.endsWith('/dispatch-diagnostics')) return jsonRes({ as_of: new Date().toISOString(), revision: 1, tier: 'standard', policy_source: 'global_slots', candidates: [], blocked_by: null, prediction: null, registered_runs: [] });
      if (parsed.pathname.includes('/history-evidence')) return jsonRes({ items: [], total: 0 });
      if (parsed.pathname.includes('/files')) return jsonRes({ files: [] });
      if (parsed.pathname.includes('/groups')) return jsonRes({ bindings: [], discovered: [] });
      if (parsed.pathname.includes('/triggers')) return jsonRes({ triggers: [], recent: [], groups: [] });
      if (parsed.pathname.includes('/runs/') && parsed.pathname.endsWith('/events')) return jsonRes({ events: [], finished: true });
      if (parsed.pathname.includes('/runs/') && parsed.pathname.endsWith('/snapshot')) return jsonRes({ snapshot: null });
      if (parsed.pathname.includes('/runs/') && parsed.pathname.endsWith('/diagnostics')) return jsonRes({ checks: [], notes: [] });
      if (parsed.pathname.includes('/runs/') && parsed.pathname.endsWith('/trace')) return jsonRes({ events: [] });
      if (parsed.pathname.includes('/runs/')) return jsonRes({ events: [], text: '', report: null });
      return jsonRes({});
    }

    if (preview) return unsupported();
    // Graceful no-op acknowledgement for any other interactive write in Demo mode
    emitSSE('changed', { at: Date.now() });
    return jsonRes({ ok: true });
  };

  // Non-intrusive Demo badge & reset button (only when opened standalone, not inside iframe)
  if (window.self === window.top) {
    window.addEventListener('DOMContentLoaded', () => {
      const bar = document.createElement('div');
      bar.style.cssText = 'position:fixed;right:14px;bottom:14px;z-index:9999;display:flex;align-items:center;gap:8px;padding:6px 12px;border-radius:999px;background:rgba(27,27,27,0.92);color:#EAEAEA;border:1px solid rgba(255,255,255,0.14);font:12px/1.4 system-ui,-apple-system,sans-serif;backdrop-filter:blur(10px);box-shadow:0 8px 24px rgba(0,0,0,0.45)';
      bar.innerHTML = '<span style="color:#EAEAEA;font-weight:600">● 交互式模拟工作台</span><a href="../index.html" style="color:#ADADAD;text-decoration:none;border-left:1px solid rgba(255,255,255,0.14);padding-left:8px">返回官网</a><button id="tycho-demo-reset" style="cursor:pointer;background:rgba(255,255,255,0.1);color:#EAEAEA;border:1px solid rgba(255,255,255,0.18);border-radius:999px;padding:2px 9px;font-size:11px">重置</button>';
      if (preview) {
        const english = locale === 'en';
        bar.querySelector('span').textContent = english ? 'Offline demo · Chinese sample project' : '离线演示 · 示例数据';
        const back = bar.querySelector('a');
        back.textContent = english ? 'Back to Tycho' : '返回官网';
        back.href = english ? '../en/' : '../zh/';
        bar.querySelector('button').textContent = english ? 'Reset' : '重置';
      }
      document.body.appendChild(bar);
      document.getElementById('tycho-demo-reset')?.addEventListener('click', () => {
        db = deepClone(INITIAL.seedMap);
        emitSSE('changed', { at: Date.now() });
        window.location.reload();
      });
    });
  }
})();
`;
}

export async function buildInteractiveDemo(outDemoDir: string, { preview = false } = {}): Promise<{ projectId: string; workId: string }> {
  const consoleDist = join(ROOT, 'console', 'dist');
  const distHtmlPath = join(consoleDist, 'index.html');
  const hasRelativeDist = existsSync(distHtmlPath) && readFileSync(distHtmlPath, 'utf8').includes('./assets/');

  const { projectId, workId, seedMap } = await collectSeed();
  rmSync(outDemoDir, { recursive: true, force: true });
  mkdirSync(outDemoDir, { recursive: true });

  if (hasRelativeDist && !preview) {
    cpSync(consoleDist, outDemoDir, { recursive: true });
  } else {
    // Build a fresh relative-path Console SPA straight into docs-site/demo without touching console/dist!
    const viteBin = join(ROOT, 'console', 'node_modules', 'vite', 'bin', 'vite.js');
    execFileSync(process.execPath, [viteBin, 'build', '--base=./', `--outDir=${outDemoDir}`, '--emptyOutDir'], {
      cwd: join(ROOT, 'console'),
      stdio: 'inherit',
      env: { ...process.env, TYCHO_CONSOLE_BASE: './', TYCHO_RELEASE_VERSION: RELEASE_VERSION },
    });
  }

  const engineJs = buildDemoEngineSource(projectId, workId, seedMap, preview);
  writeFileSync(join(outDemoDir, 'demo-engine.js'), engineJs, 'utf8');

  // Inject synchronous demo-engine.js before Vite's module bundle & strip service worker registration in demo
  const htmlPath = join(outDemoDir, 'index.html');
  let html = readFileSync(htmlPath, 'utf8');
  html = html.replace('<head>', '<head>\n  <script src="./demo-engine.js"></script>');
  html = html.replace(/<link rel="manifest"[^>]*>/i, '');
  html = html.replace(/href="\/icons\//g, 'href="./icons/');
  writeFileSync(htmlPath, html, 'utf8');
  rmSync(join(outDemoDir, 'sw.js'), { force: true });

  if (preview) console.log('Built offline Console demo from an isolated ledger');
  else console.log(`Built real interactive Console Demo in ${outDemoDir} (project=${projectId}, work=${workId}, engine=${Math.round(engineJs.length / 1024)} KB)`);
  return { projectId, workId };
}
