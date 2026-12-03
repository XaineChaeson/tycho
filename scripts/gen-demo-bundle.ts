// Builds the 100% real, interactive static Tycho Console Demo inside `docs-site/demo/`.
// 1. Boots a temporary isolated Tycho stage service (zero user data touched) and snapshots
//    schema-exact JSON responses across every real Console API route.
// 2. Generates `docs-site/demo/demo-engine.js` with embedded seed state + interactive in-browser
//    fetch & EventSource('/api/stream') handlers (live task dispatch, approvals, acceptance,
//    knowledge self-evolution promotion, priority slots, and swimlane/blueprint switching).
// 3. Copies the built real Console SPA (`console/dist`, built with TYCHO_CONSOLE_BASE=./) into
//    `docs-site/demo/` and injects `demo-engine.js` ahead of the React bundle.
import { execFileSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { NODE_PROTOCOL } from '../shared/node-protocol.ts';
import { openLedger } from '../service/ledger.ts';
import { startService } from '../service/main.ts';
import { createTools } from '../service/tools.ts';
import { fakeRemote } from '../tests/fake-remote.ts';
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

function createDemoWikiRepo(repoDir: string): void {
  mkdirSync(join(repoDir, 'env'), { recursive: true });
  mkdirSync(join(repoDir, 'domains', 'payments'), { recursive: true });
  mkdirSync(join(repoDir, 'playbooks'), { recursive: true });
  mkdirSync(join(repoDir, 'raw'), { recursive: true });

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
- **元规范**
  - [[SCHEMA]] — 目录分层、Frontmatter 元数据、巡检周期与人类锁定区块约定

## 使用方式

派发给 Claude Code 或 Codex 的每一轮执行都会自动挂载只读/提议受限的内置 \`tycho-knowledge\` MCP：先用 \`search_library\` 按语义或别名定位页面，再按需 \`read_library\`，发现过时或遗漏时通过 \`propose_wiki_update\` 提交修订提议。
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
3. 所有自动化修订提议均执行 \`base_commit\` + \`base_mutation_version\` 乐观锁校验，避免覆盖最新提交。

## My Notes

这里属于主人手写锁定区（\`## My Notes\`）：Tycho 引擎在审校任何自动化 \`propose_wiki_update\` 提议时，都会强制拒绝修改或删除本区块，确保核心架构判断永远不被模型误改。
`,
    'env/workstation-topology.md': `---
id: env/workstation-topology
title: 多机节点定位与 L0 Dotfiles 边界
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
3. **知识沉淀**：确认通用经验已通过 \`propose_learning\` 或 \`propose_wiki_update\` 提交待审。
`,
    'raw/scratch-notes.md': `# Scratchpad (auto-excluded)

This raw draft file sits inside \`raw/\` and is intentionally excluded by Tycho's Wiki indexer.
`,
  };

  for (const [rel, content] of Object.entries(files)) {
    writeFileSync(join(repoDir, rel), content, 'utf8');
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
const toolDone = (id: string, failed = false): string => ndjson({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: 'ok', is_error: failed }] } });

async function collectSeed(): Promise<{ projectId: string; workId: string; seedMap: Record<string, unknown> }> {
  const dataDir = mkdtempSync(join(tmpdir(), 'tycho-demo-seed-'));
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
    globalEntry: {
      home: join(dataDir, 'home'),
      env: {
        CLAUDE_CONFIG_DIR: join(dataDir, 'home', '.claude'),
        CODEX_HOME: join(dataDir, 'home', '.codex'),
        DSH_HOME: join(dataDir, 'home', '.dsh'),
        DSH_AGENTS_HOME: join(dataDir, 'home', '.agents'),
      },
    },
  });

  try {
    const { ledger } = service;
    const p1 = ledger.createProject({ name: 'atlas-payments', logins: [primaryLogin.id, secondaryLogin.id], category: '核心业务', pinned: true }, USER);
    const p2 = ledger.createProject({ name: 'tycho-core', logins: [primaryLogin.id], category: '基础设施', pinned: false }, USER);

    const launched = (taskId: string) => until(() => {
      const run = ledger.listRuns(taskId).at(-1);
      return run && remote.called('start.sh', run.id) > 0 && ledger.getRun(run.id).state === 'running' && run;
    }, `task ${taskId} launched`).catch(error => {
      const task = ledger.getTask(taskId);
      throw new Error(`Demo task "${task.title}" did not launch (state=${task.state}, reason=${task.reason})`, { cause: error });
    });

    const work = ledger.createTask({
      projectId: p1,
      title: 'EU 集群 Webhook 重试抖动修复与全链路验证',
      goal: '定位重试退避溢出、补齐边界与压测回归、执行跨模型独立审阅，并同步灰度播报。',
      acceptance: '全部 18 项边界单测与 10k 并发压测通过，独立审阅无阻断项',
      loginId: primaryLogin.id,
      }, USER);

    const reqMsg = ledger.receiveMessage({
      channel: 'console',
      externalId: 'demo-msg-root',
      actor: 'owner',
      text: '排查 EU 集群 Webhook 重试抖动问题，修复退避上限溢出并补齐单测，完成后安排跨模型独立审阅。',
      projectId: p1,
    });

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
      artifacts: [{ kind: 'commit', ref: 'e4a91bc' }, { kind: 'report', ref: '交付报告' }],
    };
    Object.assign(remote.runOf(run1.id), {
      stdout: said('读取 `src/webhooks/retry.ts` 并复现 attempt > 12 时的指数退避溢出。')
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
        + ndjson({ type: 'result', is_error: false, result: '压测通过：P99 = 42ms。\n\n```receipt\n{"status":"done","summary":"10k 并发压测通过（P99 42ms），基线已固化。"}\n```', session_id: 'demo-s2' }),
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
      about: '18/18 边界单测与 10k 压测基线均已通过，独立审阅进行中',
      recommend: 0,
      options: ['自动合入并播报 #eng-ops 群（推荐）', '仅合入代码，暂不外发群播报'],
    }], USER);

    // Log in via real HTTP signIn() — ALL Demo entities (triggers, inbound, IM groups, knowledge)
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

    // 4. Seed REAL Knowledge Entries & Self-Evolution Proposals via REAL ledger.propose()!
    // Zero hand-crafted JSON: sha256, digest, impact forecast, effective brief & overview badge are 100% real!
    const OWNER_CTX = { actor: 'console' };
    const OWNER_PROPOSER = { source: 'console' as const, by: 'console', client: 'console', writers: [] };
    const WORKER_PROPOSER = { source: 'mcp' as const, by: 'codex @ linux-gpu-01', client: 'mcp:codex', writers: ['codex'] };

    ledger.propose({
      outputs: [{
        title: '跨模型审阅前必须附带可复现测试命令与退出码',
        when_to_use: '提交写入类任务 ready 回执前',
        body: '所有写入类任务提交回执前，必须附带精确测试命令、通过数及 commit SHA，以便独立审阅轮次直接核对。',
        project_ids: null, loading: 'resident',
      }],
      why: { when: '提交代码改动等待验收前', changes: '统一附带可复现测试命令与 commit SHA', generalizes: '全团队所有研发项目通用' },
      evidence: [{ source: 'run', ref: run1.id, location: '交付报告', excerpt: '18 / 18 边界单测通过，commit e4a91bc' }],
    }, OWNER_PROPOSER, OWNER_CTX);

    ledger.propose({
      outputs: [{
        title: 'atlas-payments 入站幂等键必须按 (source_id, event_id) 联合唯一',
        when_to_use: '新增支付回调或 Webhook 接入点时',
        body: '外部支付回调与入站 Webhook 统一使用复合唯一键防重放，严禁仅依赖时间戳去重。',
        project_ids: [p1], loading: 'resident',
      }],
      why: { when: '接入新的外部支付或 Webhook 回调时', changes: '强制按 (source_id, event_id) 建联合唯一键', generalizes: '适用于 atlas-payments 全部外部入站入口' },
      evidence: [{ source: 'run', ref: runDone.id, location: 'tests/retry-backoff.test.ts', excerpt: '10k 并发压测通过（P99 42ms），重复回调 0 穿透' }],
    }, OWNER_PROPOSER, OWNER_CTX);

    ledger.propose({
      kind: 'skill',
      outputs: [{
        title: '公网 HTTPS 反代 SSE 必配排查清单',
        when_to_use: '部署或排查公网 Nginx / Caddy 反代 Tycho 主机时',
        body: '## 在哪里做\n公网 VPS 的 Nginx / Caddy 反向代理配置。\n\n## 按什么顺序\n1. 设置 `proxy_buffering off` 与 `proxy_http_version 1.1`\n2. 设置 `proxy_read_timeout 3600s` 防止 SSE 长连静默断流\n3. 运行 `tycho doctor` 核验公网入口与实时事件流',
        project_ids: null, loading: 'on_demand',
      }],
      why: { when: '配置或排障公网反代时', changes: '按三步标准清单核对 SSE 缓冲与超时参数', generalizes: '所有公网 VPS 托管场景适用' },
      evidence: [{ source: 'conversation', ref: reqMsg.id, location: '部署排障记录', excerpt: '关闭 proxy_buffering 后 SSE 断流问题彻底消除' }],
    }, OWNER_PROPOSER, OWNER_CTX);

    // Real `awaiting_owner` proposals (global + resident automatically waits for owner approval!)
    ledger.propose({
      outputs: [{
        title: 'Webhook 重试必须加 300s 退避上限与随机抖动',
        when_to_use: '编写或修改外部 Webhook / HTTP 重试退避逻辑时',
        body: '从 `atlas-payments` #e4a91bc 事故提炼：指数退避在 `attempt > 12` 时禁止无上限增长，必须截断至 `300_000ms` 并叠加随机抖动，防止下游恢复瞬间被重试洪峰击穿。',
        project_ids: null, loading: 'resident',
      }],
      why: {
        when: '任何 Webhook 或外部 HTTP 重试逻辑',
        changes: '强制添加 300s 退避上限与 0.85~1.15 随机抖动',
        generalizes: '适用于全部跨机微服务项目，避免重试雪崩',
      },
      evidence: [
        { source: 'run', ref: run1.id, location: 'src/webhooks/retry.ts:84', excerpt: 'const raw = Math.min(MAX_BACKOFF_MS, 1000 * 2 ** Math.min(attempt, 16));' },
        { source: 'run', ref: runDone.id, location: '压测交付报告', excerpt: '18 / 18 边界单测通过，10k 并发 P99 延迟恢复至 42ms。' },
      ],
    }, WORKER_PROPOSER, USER);

    ledger.propose({
      outputs: [{
        title: '无头远程节点密钥落盘必须收紧仅当前用户可读写权限',
        when_to_use: '新增或修改节点令牌、OAuth 凭据或通道密钥落盘逻辑时',
        body: '所有落盘凭据必须统一复用属主 ACL 工具（POSIX `0600` / Windows `icacls`），严禁将凭据明文暴露给同机其他用户或写入工作区目录。',
        project_ids: null, loading: 'resident',
      }],
      why: {
        when: '新增或改动凭据落盘与安全边界代码时',
        changes: '统一通过 secrets 封装写入并校验属主 ACL',
        generalizes: '覆盖 Linux / macOS / Windows 全平台主机与节点',
      },
      evidence: [
        { source: 'run', ref: run1.id, location: 'service/secrets.ts', excerpt: 'putSecret 落盘自动执行 POSIX 0600 / Windows icacls 收紧权限' },
      ],
    }, WORKER_PROPOSER, USER);

    // 5. Seed REAL Git-backed Domain LLM Wiki Vault + Two-Level Visibility + Proposal + Patrol!
    const demoWikiDir = join(dataDir, 'demo-wiki-repo');
    createDemoWikiRepo(demoWikiDir);
    const { vault: demoVault } = ledger.wiki.createVault({
      name: 'Acme Domain Wiki',
      repo_path: demoWikiDir,
      branch: 'main',
      description: '工程域架构规范、多机环境定位与跨项目排障手册（Host 唯一事实源）',
      auto_push: true,
      default_access: 'all_projects',
      default_path_prefixes: ['env/', 'playbooks/'],
      autoSync: true,
    }, USER);
    ledger.wiki.grantProject(demoVault.id, {
      project_id: p1,
      can_propose: true,
      path_prefixes: ['domains/payments/'],
    }, USER);
    const currentWebhookPage = ledger.wiki.readPage(demoVault.id, 'domains/payments/webhook-backoff', { projectId: p1 });
    const rawWebhookMd = readFileSync(join(demoWikiDir, 'domains', 'payments', 'webhook-backoff.md'), 'utf8');
    ledger.wiki.proposeUpdate({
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
    ledger.wiki.patrolAll(USER, { syncRemote: false });

    // 6. Seed REAL L3 Cross-Project Ref & Intra-Project Task Artifact Contract!
    ledger.collaboration.grantCrossProjectRef({
      source_project_id: p1,
      target_project_id: p2,
      ref_kind: 'wiki_page',
      source_ref_id: `wiki:${demoVault.id}/domains/payments/webhook-backoff`,
      title: 'Webhook 退避上限与幂等键规范（冻结定版）',
      summary: '供 tycho-core 入站 Webhook 签名与重试模块单跳只读参考',
    }, USER);
    const demoContract = ledger.collaboration.createTaskContract({
      project_id: p1,
      producer_task_id: readyTask.id,
      consumer_task_id: runTask.id,
      contract_name: 'retry-backoff-patch',
      artifact_path: 'src/webhooks/retry.ts',
    }, USER);
    ledger.collaboration.deliverTaskContract(demoContract.id, {
      artifact_path: 'src/webhooks/retry.ts',
      delivery_summary: '已交付 commit e4a91bc（300s 退避上限 + 18/18 边界单测全绿），供跨模型独立审阅消费。',
      run_id: run1.id,
      expected_project_id: p1,
    }, USER);

    const from30d = new Date(nowDate.getTime() - 30 * 86400_000).toISOString();
    const toNow = nowDate.toISOString();
    const tzOffset = nowDate.getTimezoneOffset();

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
      ['/api/overview', true],
      ['/api/doctor', true],
      ['/api/tasks?top=1', true],
      ['/api/tasks/ended?limit=20&offset=0', false],
      [`/api/tasks/ended?limit=20&offset=0&project=${p1}`, false],
      [`/api/tasks/ended?limit=20&offset=0&project=${p2}`, false],
      ['/api/approvals', true],
      ['/api/projects', true],
      ['/api/project-directory', false],
      ['/api/accounts', true],
      ['/api/machines', true],
      ['/api/node/joins', false],
      ['/api/executors/updates', false],
      ['/api/knowledge', true],
      ['/api/knowledge/effective', false],
      ['/api/knowledge/dotfiles-boundary', false],
      ['/api/wiki', true],
      [`/api/wiki/vaults/${encodeURIComponent(demoVault.id)}/pages`, true],
      [`/api/wiki/vaults/${encodeURIComponent(demoVault.id)}/lint`, true],
      ['/api/inbound', true],
      ['/api/im/groups', false],
      ['/api/settings', true],
      ['/api/quota', false],
      [`/api/usage?from=${encodeURIComponent(from30d)}&to=${encodeURIComponent(toNow)}&tz=${tzOffset}`, false],
      [`/api/usage/competence?from=${encodeURIComponent(from30d)}&to=${encodeURIComponent(toNow)}`, false],
      ['/api/themes', false],
      ['/api/console-sessions', false],
      ['/api/auth/passphrase', false],
      ['/api/github', false],
      ['/api/weixin', false],
      ['/api/replay/cases', false],
      ['/api/messages/unassigned', false],
      [`/api/projects/${p1}/composer-references`, true],
      [`/api/projects/${p2}/composer-references`, true],
      [`/api/projects/${p1}/conversation`, true],
      [`/api/projects/${p2}/conversation`, false],
      [`/api/projects/${p1}/collaboration`, true],
      [`/api/projects/${p2}/collaboration`, false],
      [`/api/projects/${p1}/triggers`, false],
      [`/api/projects/${p2}/triggers`, false],
      [`/api/projects/${p1}/files`, false],
      [`/api/projects/${p2}/files`, false],
      [`/api/projects/${p1}/groups`, false],
      [`/api/projects/${p2}/groups`, false],
      [`/api/projects/${p1}/history-evidence?limit=20`, false],
      [`/api/projects/${p2}/history-evidence?limit=20`, false],
      [`/api/messages?project=${p1}&limit=50`, true],
      [`/api/messages?project=${p2}&limit=50`, false],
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
      const detail = await apiGet(`/api/tasks/${tid}`, false) as { runs?: { id: string; artifacts?: { kind?: string; ref?: string }[] }[] } | null;
      if (detail) {
        seedMap[`/api/tasks/${tid}`] = detail;
        for (const r of detail.runs ?? []) {
          allRunIds.add(r.id);
          for (const a of r.artifacts ?? []) {
            if (a.kind === 'report' && a.ref) {
              const repPath = `/api/runs/${r.id}/report?ref=${encodeURIComponent(a.ref)}`;
              const rep = await apiGet(repPath, false);
              if (rep !== null) seedMap[repPath] = rep;
            }
          }
        }
      }
      for (const suffix of ['feedback', 'facts', 'diff', 'deliverables']) {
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

    // Also snapshot segment messages & turn changes for p1
    const conv1 = seedMap[`/api/projects/${p1}/conversation`] as { segment?: string } | undefined;
    if (conv1?.segment) {
      seedMap[`/api/messages?segment=${conv1.segment}&limit=50`] = await apiGet(`/api/messages?segment=${conv1.segment}&limit=50`);
    }
    seedMap[`/api/messages/${reqMsg.id}/changes`] = await apiGet(`/api/messages/${reqMsg.id}/changes`);

    // Dynamically snapshot EVERY Knowledge Proposal & Entry from the REAL GET /api/knowledge response!
    const knPage = seedMap['/api/knowledge'] as {
      awaiting?: { id: string }[];
      proposals?: { id: string }[];
      entries?: { id: string }[];
    } | undefined;
    const allPropIds = new Set<string>([
      ...(knPage?.awaiting ?? []).map((p) => p.id),
      ...(knPage?.proposals ?? []).map((p) => p.id),
    ]);
    for (const pid of allPropIds) {
      const detail = await apiGet(`/api/knowledge/proposals/${pid}`, false);
      if (detail !== null) seedMap[`/api/knowledge/proposals/${pid}`] = detail;
    }
    for (const entry of knPage?.entries ?? []) {
      const detail = await apiGet(`/api/knowledge/entries/${entry.id}`, false);
      if (detail !== null) seedMap[`/api/knowledge/entries/${entry.id}`] = detail;
    }

    // Dynamically snapshot every Wiki page body for our seeded Domain LLM Wiki vault!
    const wikiPagesBox = seedMap[`/api/wiki/vaults/${encodeURIComponent(demoVault.id)}/pages`] as { pages?: { page_id: string }[] } | undefined;
    for (const pg of wikiPagesBox?.pages ?? []) {
      const pgPath = `/api/wiki/vaults/${encodeURIComponent(demoVault.id)}/page?page_id=${encodeURIComponent(pg.page_id)}`;
      const pgDetail = await apiGet(pgPath, false);
      if (pgDetail !== null) seedMap[pgPath] = pgDetail;
    }

    // Polish display-only GitHub remote URL on the snapshotted Wiki vault (offline build safety)
    const wikiIndex = seedMap['/api/wiki'] as { vaults?: Record<string, unknown>[] } | undefined;
    if (wikiIndex?.vaults) {
      for (const v of wikiIndex.vaults) {
        if (v.id === demoVault.id) {
          v.remote_url = 'https://github.com/acme/eng-wiki.git';
          v.repo_path = '~/.tycho/host/wikis/acme-domain-wiki';
          v.auto_push = true;
        }
      }
    }

    // Minimal environment-only polish: fakeRemote does not hold real node WebSockets or public VPS reverse-proxy,
    // so we mark the 3 seeded machines online and inbound reach ready while keeping 100% of real ledger rows intact.
    const now = new Date().toISOString();
    const machPage = seedMap['/api/machines'] as { machines?: Record<string, unknown>[] } | undefined;
    if (machPage?.machines) {
      machPage.machines = machPage.machines.map((m) => {
        const id = String(m.id ?? '');
        const node = (m.node as Record<string, unknown> | null) ?? {};
        const execs = id === 'linux-gpu-01'
          ? [
              { executor: 'codex', installed: true, version: '0.167.1', logged_in: true },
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
        return {
          ...m,
          online: true,
          node: {
            ...node,
            connected: true,
            last_seen_at: now,
            protocol: NODE_PROTOCOL,
            release: { version: RELEASE_VERSION, at: now, upgrade: null },
            service: { manager: id === 'linux-gpu-01' ? 'systemd' : id === 'macbook-pro' ? 'launchd' : 'windows-task', state: 'running' },
            executors: { at: now, executors: execs },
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

    // Seed a crisp initial Router reply in p1 conversation so visitors see a real dialogue immediately
    const replyMsg = {
      id: '01J9RM0001REPLY00000000001',
      created_at: now,
      direction: 'out',
      channel: 'console',
      external_id: `reply:${reqMsg.id}`,
      actor: 'router',
      text: '已核对 `atlas-payments` 生效知识简报（2 条规则）并将问题拆分为 4 个并行子任务：\n\n1. **修复退避上限**（`linux-gpu-01`）—— 18/18 单测通过，提交 `e4a91bc`，等待你验收；\n2. **10k 并发压测基线**（`linux-gpu-01`）—— 已验收完成，P99 = 42ms；\n3. **跨模型独立审阅**（`macbook-pro`）—— 正在独立复核边界与向后兼容性；\n4. **灰度上线与群播报** —— 待你确认是否自动播报 `#eng-ops` 群。\n\n> 💡 试试在下方输入框发一条新指令，实时观察总控拆活、进入泳道图，并自动生成新的「知识自进化」待审提案！',
      state: 'processed',
      final: 1,
      project_id: p1,
      segment_id: conv1?.segment ?? null,
    };
    for (const k of [`/api/messages?project=${p1}&limit=50`, '/api/messages?limit=50', ...(conv1?.segment ? [`/api/messages?segment=${conv1.segment}&limit=50`] : [])]) {
      const box = seedMap[k] as { messages?: Record<string, unknown>[] } | undefined;
      if (box?.messages) {
        const reqRow = box.messages.find((m) => m.id === reqMsg.id);
        if (reqRow) reqRow.state = 'processed';
        box.messages.push(replyMsg);
      }
    }

    return { projectId: p1, workId: work.id, seedMap };
  } finally {
    await service.stop();
    rmSync(dataDir, { recursive: true, force: true });
  }
}

function buildDemoEngineSource(projectId: string, workId: string, seedMap: Record<string, unknown>): string {
  const serialized = JSON.stringify({ projectId, workId, seedMap }).replace(/<\/script>/gi, '<\\/script>');
  return `// Tycho Interactive Static Demo Engine (runs the real React Console in-browser with zero backend)
(function () {
  const INITIAL = ${serialized};
  const deepClone = (v) => JSON.parse(JSON.stringify(v));
  let db = deepClone(INITIAL.seedMap);
  const DEFAULT_PROJECT = INITIAL.projectId;
  const DEFAULT_WORK = INITIAL.workId;

  // Prevent /sw.js 404 console error when running as a static sub-path Demo
  try {
    if (navigator.serviceWorker && typeof navigator.serviceWorker.register === 'function') {
      navigator.serviceWorker.register = () => Promise.resolve({ scope: './', update: () => Promise.resolve() });
    }
  } catch {}

  // Default Work view to Swimlane ('trace') on first visit so visitors immediately see the signature swimlane DAG!
  try {
    if (!localStorage.getItem('tycho.projectWorkView')) {
      localStorage.setItem('tycho.projectWorkView', 'trace');
    }
  } catch {}

  // Rewrite default /#/ or empty hash to the virtual project's Work Swimlane or requested view
  if (!window.location.hash || window.location.hash === '#' || window.location.hash === '#/') {
    const params = new URLSearchParams(window.location.search);
    const go = params.get('go');
    if (go === 'project') window.location.hash = '#/projects/' + DEFAULT_PROJECT;
    else if (go === 'knowledge') window.location.hash = '#/knowledge';
    else if (go === 'wiki') window.location.hash = '#/knowledge?view=wiki';
    else if (go === 'collab') window.location.hash = '#/projects/' + DEFAULT_PROJECT + '/collaboration';
    else if (go === 'accounts') window.location.hash = '#/accounts';
    else if (go === 'machines') window.location.hash = '#/machines';
    else if (go === 'triggers') window.location.hash = '#/projects/' + DEFAULT_PROJECT + '/triggers';
    else if (go === 'inbound') window.location.hash = '#/inbound';
    else if (go === 'hud') {
      try { localStorage.setItem('tycho.projectWorkView', 'hud'); } catch {}
      window.location.hash = '#/projects/' + DEFAULT_PROJECT + '/work';
    } else {
      window.location.hash = '#/projects/' + DEFAULT_PROJECT + '/work';
    }
  }

  // Allow parent product website to smoothly switch views inside the embedded iframe without reload
  window.addEventListener('message', (ev) => {
    const d = ev.data;
    if (!d || typeof d !== 'object') return;
    if (d.type === 'tycho-demo-nav') {
      if (d.workMode) {
        try { localStorage.setItem('tycho.projectWorkView', d.workMode); } catch {}
      }
      const target = d.route === 'work' ? '#/projects/' + DEFAULT_PROJECT + '/work'
        : d.route === 'project' ? '#/projects/' + DEFAULT_PROJECT
        : d.route === 'knowledge' ? '#/knowledge'
        : d.route === 'wiki' ? '#/knowledge?view=wiki'
        : d.route === 'collab' ? '#/projects/' + DEFAULT_PROJECT + '/collaboration'
        : d.route === 'accounts' ? '#/accounts'
        : d.route === 'machines' ? '#/machines'
        : d.route === 'triggers' ? '#/projects/' + DEFAULT_PROJECT + '/triggers'
        : d.route === 'inbound' ? '#/inbound'
        : '#/';
      const prev = window.location.hash;
      window.location.hash = target;
      if (prev === target && d.workMode) {
        // Click the corresponding view tab button directly if already on Work tab
        const label = d.workMode === 'hud' ? '蓝图' : d.workMode === 'trace' ? '泳道' : '列表';
        const tab = [...document.querySelectorAll('[role="tab"]')].find(el => el.textContent && el.textContent.includes(label));
        if (tab) tab.click();
      }
    } else if (d.type === 'tycho-demo-theme') {
      if (d.theme === 'dark' || d.theme === 'light') {
        document.documentElement.setAttribute('data-theme', d.theme);
        try { localStorage.setItem('tycho.theme', d.theme); } catch {}
      } else {
        document.documentElement.removeAttribute('data-theme');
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
    const conv = db['/api/projects/' + projectId + '/conversation'];
    const keys = ['/api/messages?project=' + projectId + '&limit=50', '/api/messages?limit=50'];
    if (conv && conv.segment) keys.push('/api/messages?segment=' + conv.segment + '&limit=50');
    for (const k of keys) {
      if (!db[k]) db[k] = { messages: [], changes: {} };
      const arr = db[k].messages || [];
      const idx = arr.findIndex(m => m.id === msg.id);
      if (idx >= 0) arr[idx] = msg;
      else arr.push(msg);
    }
    emitSSE('message', msg);
  }

  function handleSendMessage(body) {
    const projectId = body.project_id || DEFAULT_PROJECT;
    const text = String(body.text || '').trim();
    const conv = db['/api/projects/' + projectId + '/conversation'];
    const segId = conv?.segment || null;
    const now = new Date().toISOString();
    const inId = uid('msg_in');
    const inMsg = {
      id: inId, created_at: now, direction: 'in', channel: 'console',
      external_id: 'demo:' + inId, actor: 'owner', text, references: body.references || [], state: 'processing', final: 1,
      project_id: projectId, segment_id: segId,
    };
    appendMessage(projectId, inMsg);

    const outId = uid('msg_out');
    const newTaskId = uid('task_demo');
    const shortTitle = text.length > 26 ? text.slice(0, 26) + '…' : text;
    const replySteps = [
      '已读取项目生效知识简报（2 条规则），正在拆解「' + shortTitle + '」…',
      '已读取项目生效知识简报（2 条规则），正在拆解「' + shortTitle + '」并匹配最优账号与机器：\\n\\n1. 已在 **linux-gpu-01** 上派发执行任务（Work Claude Pro），已同步加入**工作泳道图与 45° 蓝图**；\\n2. 可在任务就绪后请求独立复核，或将新经验提交至**知识自进化**待审队列。',
    ];

    setTimeout(() => {
      emitSSE('delta', { message_id: outId, reply_to: inId, project_id: projectId, segment_id: segId, text: replySteps[0] });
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
        project_id: projectId, segment_id: segId,
      };
      inMsg.state = 'processed';
      appendMessage(projectId, inMsg);
      appendMessage(projectId, outMsg);
      emitSSE('task', { id: newTaskId, state: 'running' });
      emitSSE('changed', { at: Date.now() });
    }, 900);

    // Complete task & auto-propose a new Knowledge Evolution Proposal after 3.2s!
    setTimeout(() => {
      const t = findTaskListing(newTaskId);
      if (t) {
        t.state = 'ready';
        t.summary = { dot: 'waiting', line: '执行与单测已通过，等待验收' };
      }
      if (db['/api/tasks/' + newTaskId]?.task) {
        db['/api/tasks/' + newTaskId].task.state = 'ready';
      }
      const kn = db['/api/knowledge'];
      if (kn && Array.isArray(kn.awaiting)) {
        const pid = uid('01J9KP');
        const prop = {
          ...deepClone(kn.awaiting[0]),
          id: pid,
          created_at: new Date().toISOString(),
          proposed_by: 'codex @ linux-gpu-01',
          change: {
            kind: 'knowledge',
            inputs: [],
            outputs: [{
              key: 'out-live', revises: null,
              title: '从「' + shortTitle + '」提炼的新工程经验',
              when_to_use: '后续执行类似任务或跨模型审阅时',
              body: '本次交互演示自动沉淀：已通过独立把关核验，点击「同意」即可正式晋升为项目生效知识并同步至全网节点。',
              project_ids: [projectId], loading: 'resident',
            }],
          },
        };
        kn.awaiting.unshift(prop);
        kn.proposals.unshift(prop);
        if (db['/api/overview']?.counts) db['/api/overview'].counts.knowledge_awaiting = kn.awaiting.length;
        db['/api/knowledge/proposals/' + pid] = {
          proposal: {
            ...prop,
            evidence: [{
              id: pid + '-ev-1', seq: 1, source: 'task_run', ref: newTaskId,
              location: 'live-demo', excerpt: text, captured_at: new Date().toISOString(),
              sha256: '9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08',
              submitted_by: 'codex @ linux-gpu-01', verified: true,
            }],
          },
          inputs: [],
          impact: { kind: 'forecast', dropped: [], combos: [] },
        };
      }
      emitSSE('task', { id: newTaskId, state: 'ready' });
      emitSSE('changed', { at: Date.now() });
    }, 3200);

    return jsonRes({ id: inId }, 201);
  }

  const nativeFetch = window.fetch.bind(window);
  window.fetch = async function (input, init) {
    const rawUrl = typeof input === 'string' ? input : (input instanceof Request ? input.url : String(input));
    const parsed = new URL(rawUrl, window.location.origin);
    const pathWithQuery = parsed.pathname + parsed.search;
    const method = ((init && init.method) || (input instanceof Request ? input.method : 'GET')).toUpperCase();

    if (!parsed.pathname.startsWith('/api/')) {
      return nativeFetch(input, init);
    }

    let body = {};
    if (init && typeof init.body === 'string') {
      try { body = JSON.parse(init.body); } catch {}
    }

    // Handle live interactive mutations
    if (method === 'POST' && parsed.pathname === '/api/messages') {
      return handleSendMessage(body);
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
      return jsonRes({ ok: true });
    }
    const decMatch = method === 'POST' && /^\\/api\\/knowledge\\/proposals\\/([^/]+)\\/decide$/.exec(parsed.pathname);
    if (decMatch) {
      const pid = decodeURIComponent(decMatch[1]);
      const kn = db['/api/knowledge'];
      if (kn) {
        const idx = (kn.awaiting || []).findIndex(p => p.id === pid);
        const prop = idx >= 0 ? kn.awaiting.splice(idx, 1)[0] : null;
        if (prop) {
          prop.state = body.decision === 'approve' ? 'published' : 'rejected';
          if (body.decision === 'approve' && prop.change?.outputs?.[0]) {
            const o = prop.change.outputs[0];
            const eid = uid('01J9KE');
            const newEntry = {
              id: eid, created_at: new Date().toISOString(), updated_at: new Date().toISOString(),
              title: o.title, when_to_use: o.when_to_use, kind: prop.kind,
              project_ids: o.project_ids, loading: o.loading, roles: o.roles || [],
              revision: 1, state: 'active', reviewed: true, body: o.body,
            };
            kn.entries = [newEntry, ...(kn.entries || [])];
            db['/api/knowledge/entries/' + eid] = { entry: newEntry, revisions: [{ ...newEntry, proposed_by: prop.proposed_by, source: prop.source, evidence: [] }] };
          }
          if (db['/api/knowledge/proposals/' + pid]?.proposal) {
            const dp = db['/api/knowledge/proposals/' + pid].proposal;
            dp.state = prop.state;
            dp.decided_at = new Date().toISOString();
            dp.decided_by = 'owner';
            dp.decided_via = 'console';
            dp.decision_note = body.note || null;
            if (prop.state === 'published') dp.published_at = dp.decided_at;
          }
          if (db['/api/overview']?.counts) db['/api/overview'].counts.knowledge_awaiting = (kn.awaiting || []).length;
        }
      }
      emitSSE('changed', { at: Date.now() });
      return jsonRes({ ok: true });
    }

    // Interactive Domain LLM Wiki handlers
    if (method === 'POST' && parsed.pathname === '/api/wiki/patrol') {
      const wikiBox = db['/api/wiki'];
      const nowIso = new Date().toISOString();
      const targetId = typeof body.vault_id === 'string' && body.vault_id ? body.vault_id : null;
      const vaults = (wikiBox?.vaults || []).filter(v => !targetId || v.id === targetId);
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
      const lint = db['/api/wiki/vaults/' + encodeURIComponent(vid) + '/lint'] || { vault_id: vid, commit_sha: v?.published_commit || '', checked_pages: v?.page_count || 0, issues: [] };
      if (v) v.last_synced_at = new Date().toISOString();
      emitSSE('changed', { at: Date.now() });
      return jsonRes({ commit: v?.published_commit || '', indexed: v?.page_count || 0, added: [], updated: [], removed: [], lint });
    }
    const wikiPushMatch = method === 'POST' && /^\\/api\\/wiki\\/vaults\\/([^/]+)\\/push$/.exec(parsed.pathname);
    if (wikiPushMatch) {
      const vid = decodeURIComponent(wikiPushMatch[1]);
      const v = (db['/api/wiki']?.vaults || []).find(item => item.id === vid);
      if (v) v.last_pushed_at = new Date().toISOString();
      emitSSE('changed', { at: Date.now() });
      return jsonRes({ commit: v?.published_commit || '', pushed: true });
    }
    const wikiPatchMatch = method === 'PATCH' && /^\\/api\\/wiki\\/vaults\\/([^/]+)$/.exec(parsed.pathname);
    if (wikiPatchMatch) {
      const vid = decodeURIComponent(wikiPatchMatch[1]);
      const v = (db['/api/wiki']?.vaults || []).find(item => item.id === vid);
      if (v) {
        if (typeof body.auto_push === 'boolean') v.auto_push = body.auto_push;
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
      if (v && body.project_id) {
        v.grants = (v.grants || []).filter(g => g.project_id !== body.project_id);
        const g = {
          id: uid('wg'), vault_id: vid, project_id: body.project_id,
          pinned_commit: body.pinned_commit || null,
          can_propose: Boolean(body.can_propose),
          path_prefixes: Array.isArray(body.path_prefixes) ? body.path_prefixes : [],
          granted_at: new Date().toISOString(),
        };
        v.grants.push(g);
        emitSSE('changed', { at: Date.now() });
        return jsonRes({ grant: g });
      }
      return jsonRes({ ok: true });
    }
    const wikiRevokeMatch = method === 'DELETE' && /^\\/api\\/wiki\\/vaults\\/([^/]+)\\/grants\\/([^/]+)$/.exec(parsed.pathname);
    if (wikiRevokeMatch) {
      const vid = decodeURIComponent(wikiRevokeMatch[1]);
      const pid = decodeURIComponent(wikiRevokeMatch[2]);
      const v = (db['/api/wiki']?.vaults || []).find(item => item.id === vid);
      if (v && Array.isArray(v.grants)) v.grants = v.grants.filter(g => g.project_id !== pid);
      emitSSE('changed', { at: Date.now() });
      return jsonRes({ ok: true });
    }
    const wikiPropDecMatch = method === 'POST' && /^\\/api\\/wiki\\/proposals\\/([^/]+)\\/decide$/.exec(parsed.pathname);
    if (wikiPropDecMatch) {
      const propId = decodeURIComponent(wikiPropDecMatch[1]);
      const wikiBox = db['/api/wiki'];
      const prop = (wikiBox?.proposals || []).find(p => p.id === propId);
      if (prop) {
        prop.status = body.action === 'approve' ? 'applied' : 'rejected';
        prop.decided_at = new Date().toISOString();
        prop.decided_by = 'owner';
        prop.status_reason = body.reason || null;
      }
      emitSSE('changed', { at: Date.now() });
      return jsonRes({ proposal: deepClone(prop || { id: propId }), pushed: body.action === 'approve' });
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
      if (parsed.pathname in db) return jsonRes(deepClone(db[parsed.pathname]));
      if (parsed.pathname === '/api/wiki') return jsonRes(deepClone(db['/api/wiki'] || { vaults: [], proposals: [], projects: [], patrol: { interval_ms: 21600000, sync_remote: true } }));
      if (parsed.pathname === '/api/knowledge/dotfiles-boundary') return jsonRes(deepClone(db['/api/knowledge/dotfiles-boundary'] || { checked_at: new Date().toISOString(), status: 'clean', notes: [], entries: [] }));
      if (parsed.pathname.endsWith('/collaboration')) return jsonRes({ incoming_refs: [], outgoing_refs: [], contracts: [], wiki_vaults: [] });
      if (parsed.pathname === '/api/project-directory') return jsonRes({ peers: [] });
      if (parsed.pathname === '/api/quota') return jsonRes({ logins: [], refreshed_at: new Date().toISOString() });
      if (parsed.pathname === '/api/usage') return jsonRes(deepClone(db['/api/usage'] || { total: { tokens: 0, cost_usd: 0, rounds: 0 }, days: [], by_project: [], by_login: [], by_machine: [], tasks: [] }));
      if (parsed.pathname === '/api/usage/competence') return jsonRes(deepClone(db['/api/usage/competence'] || { rows: [], totals: { rounds: 0, total_tokens: 0, list_cost_usd: 0 } }));
      if (parsed.pathname === '/api/tasks/ended') return jsonRes(deepClone(db['/api/tasks/ended'] || { total: 0, tasks: [], children: [] }));
      if (parsed.pathname === '/api/knowledge/effective') return jsonRes(deepClone(db['/api/knowledge/effective'] || { brief: '', brief_bytes: 0, files: [], entries: [] }));
      if (parsed.pathname === '/api/console-sessions') return jsonRes(deepClone(db['/api/console-sessions'] || { sessions: [], durations: [] }));
      if (parsed.pathname === '/api/auth/passphrase') return jsonRes(deepClone(db['/api/auth/passphrase'] || { configured: false }));
      if (parsed.pathname === '/api/github') return jsonRes(deepClone(db['/api/github'] || { connected: false, connection: null }));
      if (parsed.pathname === '/api/weixin') return jsonRes(deepClone(db['/api/weixin'] || { state: 'disconnected' }));
      if (parsed.pathname === '/api/replay/cases') return jsonRes({ cases: [] });
      if (parsed.pathname.startsWith('/api/messages/') && parsed.pathname.endsWith('/changes')) {
        return jsonRes({ changes: [], tasks: [] });
      }
      if (parsed.pathname.startsWith('/api/messages/') && parsed.pathname.endsWith('/trajectory')) {
        return jsonRes({ calls: [], events: [], has_more: false });
      }
      if (parsed.pathname.startsWith('/api/messages')) {
        return jsonRes({ messages: [], changes: {} });
      }
      if (parsed.pathname.endsWith('/feedback')) return jsonRes({ feedback: [] });
      if (parsed.pathname.endsWith('/facts')) return jsonRes({ facts: [], runs: [] });
      if (parsed.pathname.endsWith('/diff')) return jsonRes({ files: [], stat: '', diff: '', empty: true });
      if (parsed.pathname.endsWith('/deliverables')) return jsonRes({ deliverables: [] });
      if (parsed.pathname.includes('/history-evidence')) return jsonRes({ items: [], total: 0 });
      if (parsed.pathname.includes('/files')) return jsonRes({ files: [] });
      if (parsed.pathname.includes('/groups')) return jsonRes({ bindings: [], discovered: [] });
      if (parsed.pathname.includes('/triggers')) return jsonRes({ triggers: [], recent: [], groups: [] });
      if (parsed.pathname.includes('/runs/') && parsed.pathname.endsWith('/events')) return jsonRes({ events: [], finished: true });
      if (parsed.pathname.includes('/runs/') && parsed.pathname.endsWith('/snapshot')) return jsonRes({ snapshot: null });
      if (parsed.pathname.includes('/runs/') && parsed.pathname.endsWith('/diagnostics')) return jsonRes({ checks: [], notes: [] });
      if (parsed.pathname.includes('/runs/') && parsed.pathname.endsWith('/trace')) return jsonRes({ events: [] });
      if (parsed.pathname.includes('/runs/') && parsed.pathname.endsWith('/report')) return jsonRes({ content: '# 交付报告\\n\\n任务已通过验证。', ref: 'report' });
      if (parsed.pathname.includes('/runs/')) return jsonRes({ events: [], text: '', report: null });
      return jsonRes({});
    }

    // Graceful no-op acknowledgement for any other interactive write in Demo mode
    emitSSE('changed', { at: Date.now() });
    return jsonRes({ ok: true });
  };

  // Non-intrusive Demo badge & reset button (only when opened standalone, not inside iframe)
  if (window.self === window.top) {
    window.addEventListener('DOMContentLoaded', () => {
      const bar = document.createElement('div');
      bar.style.cssText = 'position:fixed;right:14px;bottom:14px;z-index:9999;display:flex;align-items:center;gap:8px;padding:6px 12px;border-radius:999px;background:rgba(13,19,34,0.92);color:#E4ECF8;border:1px solid rgba(56,189,248,0.35);font:12px/1.4 system-ui,-apple-system,sans-serif;backdrop-filter:blur(10px);box-shadow:0 8px 24px rgba(0,0,0,0.45)';
      bar.innerHTML = '<span style="color:#38BDF8;font-weight:700">● 交互式模拟工作台</span><a href="../index.html" style="color:#CBD5E1;text-decoration:none;border-left:1px solid rgba(148,163,184,0.25);padding-left:8px">返回官网</a><button id="tycho-demo-reset" style="cursor:pointer;background:rgba(56,189,248,0.16);color:#7DD3FC;border:1px solid rgba(56,189,248,0.3);border-radius:999px;padding:2px 9px;font-size:11px">重置</button>';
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

export async function buildInteractiveDemo(outDemoDir: string): Promise<{ projectId: string; workId: string }> {
  const consoleDist = join(ROOT, 'console', 'dist');
  const distHtmlPath = join(consoleDist, 'index.html');
  const hasRelativeDist = existsSync(distHtmlPath) && readFileSync(distHtmlPath, 'utf8').includes('./assets/');

  const { projectId, workId, seedMap } = await collectSeed();
  rmSync(outDemoDir, { recursive: true, force: true });
  mkdirSync(outDemoDir, { recursive: true });

  if (hasRelativeDist) {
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

  const engineJs = buildDemoEngineSource(projectId, workId, seedMap);
  writeFileSync(join(outDemoDir, 'demo-engine.js'), engineJs, 'utf8');

  // Inject synchronous demo-engine.js before Vite's module bundle & strip service worker registration in demo
  const htmlPath = join(outDemoDir, 'index.html');
  let html = readFileSync(htmlPath, 'utf8');
  html = html.replace('<head>', '<head>\n  <script src="./demo-engine.js"></script>');
  html = html.replace(/<link rel="manifest"[^>]*>/i, '');
  html = html.replace(/href="\/icons\//g, 'href="./icons/');
  writeFileSync(htmlPath, html, 'utf8');
  rmSync(join(outDemoDir, 'sw.js'), { force: true });

  console.log(`Built real interactive Console Demo in ${outDemoDir} (project=${projectId}, work=${workId}, engine=${Math.round(engineJs.length / 1024)} KB)`);
  return { projectId, workId };
}
