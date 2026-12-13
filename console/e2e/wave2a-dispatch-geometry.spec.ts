// Production-density geometric gates G9-G12 for Wave 2A Dispatch Graph, Classic Vertical Centering, Default Open-Only Scope, 48h Window, Swimlanes, and List:
// - G9: Zero card-card overlap, scrollHeight <= clientHeight + 1 (including minimumFontSize=20),
//       2560px card width <= 320px & text blank ratio <= 0.35, 0 SVG edge samples crossing any non-endpoint card.
// - G10: Root (`主智能体`) & every multi-child parent (including expanded 16-subtask batch) strictly vertically centered
//        across their subtree span with bidirectional UP/DOWN fan-out, short-graph canvas centered on both axes,
//        tall-graph zero top-card clipping, 1:1 parent-child zero drift, zero list row overlap.
// - G11: Default dispatch open shows strictly open (non-done/non-abandoned) tasks across graph/swimlanes/list,
//        zero-active scopes render a centered empty state with recent 48h count + 1-click "查看最近已完成" switch,
//        48h mode hides cold history tasks older than 48h, zero floating Load More on graph/swimlanes,
//        and Load More lives inside scrollable list footer (`data-slot="v1-list-footer"`).
// - G12: Clicking Load More appends page 2 without reordering already-rendered prefix rows or jumping.
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { chromium, expect, test, type BrowserContext, type Page } from '@playwright/test';

const preferEdge = !process.env.CI && (process.platform === 'darwin' || process.platform === 'win32');
const channel = preferEdge ? 'msedge' : undefined;
test.use({ channel });

const shotsDir = process.env.TYCHO_WAVE2A_SHOTS;
const repoRoot = resolve(fileURLToPath(new URL('../..', import.meta.url)));

const STAGE_SCRIPT = `
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { openLedger } from ${JSON.stringify(pathToFileURL(join(repoRoot, 'service/ledger.ts')).href)};
import { startService } from ${JSON.stringify(pathToFileURL(join(repoRoot, 'service/main.ts')).href)};
import { registrationDir } from ${JSON.stringify(pathToFileURL(join(repoRoot, 'service/releases.ts')).href)};
import { fakeRemote } from ${JSON.stringify(pathToFileURL(join(repoRoot, 'tests/fake-remote.ts')).href)};

const dataDir = mkdtempSync(join(tmpdir(), 'tycho-wave2a-stage-'));
const remote = fakeRemote();
Object.assign(process.env, { FAKE_CLAUDE_LOG: join(dataDir, 'fake.log'), FAKE_CLAUDE_TOOLS: '[]' });
const USER = { actor: 'owner' };
const HOUR = 3600_000;
const DAY = 24 * HOUR;
const now = Date.now();
const iso = (ms) => new Date(ms).toISOString();

const machineId = 'workstation-01';
const logins = [
  { id: 'login-codex', name: '主力 Codex', executor: 'codex', machine: machineId },
  { id: 'login-gemini', name: '主力 Gemini', executor: 'gemini', machine: machineId },
  { id: 'login-claude', name: '独立复核 Claude', executor: 'claude', machine: machineId },
];

const ledgerInit = openLedger(join(dataDir, 'ledger.db'));
let activeProjectId = '';
let coldProjectId = '';
let quietProjectId = '';
let batchParentId = '';
const taskClocks = [];
const runClocks = [];

try {
  ledgerInit.joinMachine({
    id: machineId,
    host: machineId,
    nodeId: 'node-wave2a',
    tokenHash: 'hash-wave2a',
    local: true,
    platform: 'win32',
    source: null,
    ephemeral: false,
  }, USER);
  const machine = ledgerInit.getMachine(machineId);

  const registeredLogins = [];
  for (const login of logins) {
    ledgerInit.putMachineLogin({
      id: login.id,
      name: login.name,
      executor: login.executor,
      machine: login.machine,
      tiers: {},
      maxRuns: 10,
    }, USER);
    const reg = ledgerInit.getMachineLogin(login.machine, login.executor);
    registeredLogins.push(reg);
  }

  activeProjectId = ledgerInit.createProject({ name: 'tycho', category: '工程', logins: registeredLogins.map(l => l.id) }, USER);
  coldProjectId = ledgerInit.createProject({ name: '历史归档观察', category: '工程', logins: [registeredLogins[0].id] }, USER);
  quietProjectId = ledgerInit.createProject({ name: '近期已收口观察', category: '工程', logins: [registeredLogins[0].id] }, USER);

  const settle = (taskId, revision, loginIdx, startMs, endMs, state, summary, reviewVerdict) => {
    const login = registeredLogins[loginIdx % registeredLogins.length];
    const run = ledgerInit.createRun(taskId, {
      login,
      machine,
      expectedRevision: revision,
      snapshot: { executor: login.executor, tier: 'standard', brief: summary, timeout_ms: 60_000 },
    }, USER);
    ledgerInit.markRunRunning(run.id);
    if (state === 'running') {
      runClocks.push({ id: run.id, created: startMs - 60_000, started: startMs, ended: null });
      Object.assign(remote.runOf(run.id), { started: true, pid_alive: true, marked: true, host: machineId, round: 1 });
      return run.id;
    }
    if (state === 'abandoned') {
      ledgerInit.settleRun(run.id, 1, null, { reason: '已有新方案取代该分支' });
      ledgerInit.abandonTask(taskId, '已由新方案替代', USER);
    } else {
      ledgerInit.settleRun(run.id, 0, {
        status: 'done',
        summary,
        artifacts: [],
        ...(reviewVerdict ? { verdict: { result: 'pass', summary: '几何门禁与回执一致性复核通过' } } : {}),
      }, { usage: [{ model: login.executor, inputTokens: 1800, outputTokens: 220, cacheReadTokens: 0, cacheWriteTokens: 0 }] });
      if (ledgerInit.getTask(taskId).state === 'ready') {
        ledgerInit.acceptTask(taskId, '已核对并完成验收', USER);
      }
    }
    runClocks.push({ id: run.id, created: startMs - 90_000, started: startMs, ended: endMs });
    return run.id;
  };

  ledgerInit.transaction(() => {
    // 1. One parent task + 16 "合入：..." merge subtasks (all within last 4h) -> exercises batch folding (>= 8) & expand!
    const parentStart = now - 3.5 * HOUR;
    const batchParent = ledgerInit.createTask({
      projectId: activeProjectId,
      title: '[v1.3.1 全站重塑 · 总控] 派发图动态零重叠与 48h 窗口批量合入总单（PR）',
      goal: '统一推进 Wave 2A 派发图网格重构、48h 窗口收敛与泳道列表精修。',
      loginId: registeredLogins[0].id,
    }, USER);
    batchParentId = batchParent.id;
    ledgerInit.queueTask(batchParent.id, USER);
    settle(batchParent.id, batchParent.revision, 0, parentStart, null, 'running', '正在追踪 16 项合入子任务');
    taskClocks.push({ id: batchParent.id, created: parentStart - 120_000, closed: null });

    const mergeTopics = [
      '派发图 CSS Grid 动态行高与防溢卡片重塑',
      '正交圆角连线列缝走廊与零穿卡路由',
      '48h 默认窗口收敛与全部历史显式切换',
      '底部列表分页插槽迁入与前缀稳定性锁死',
      '任务列表 scrollMargin=26 虚拟滚动对齐',
      '泳道时间线 sticky 标签列与动态刻度重算',
      '泳道时间窗按钮 aria-pressed 真实状态修正',
      '触屏 hover:none 行操作按钮常显适配',
      '宽屏 2560px 卡宽封顶 320px 留白控制',
      'minimumFontSize=20 大字号无压叠防溢门禁',
      '检视器默认宽度对齐 560px 令牌规范',
      '父子任务零漂移垂直对齐与批量折叠收口',
      '浅色与深色石板靛蓝主题瞬时切换零灰闪',
      '窄屏 390px 树形降级与双上游来源标注',
      '本地多语言词包中英文键与占位符对账',
      '密集生产数据 Playwright 几何门禁脚本落盘',
    ];
    for (let i = 0; i < 16; i++) {
      const state = i < 2 ? 'running' : i === 15 ? 'abandoned' : 'done';
      const start = now - (3.2 - i * 0.14) * HOUR;
      const end = state === 'running' ? null : start + (4 + (i % 5)) * 60_000;
      const loginIdx = i % 2;
      const child = ledgerInit.createTask({
        projectId: activeProjectId,
        parentId: batchParent.id,
        title: \`合入：[v1.3.1 PR #\${201 + i}] \${mergeTopics[i]}（自动合入验证）\`,
        goal: mergeTopics[i],
        loginId: registeredLogins[loginIdx].id,
      }, USER);
      ledgerInit.queueTask(child.id, USER);
      settle(child.id, child.revision, loginIdx, start, end, state, mergeTopics[i]);
      taskClocks.push({ id: child.id, created: start - 60_000, closed: end });
    }

    // 2. 12 parent->child 1:1 pairs (24 long Chinese-title tasks within last 24h) mirroring production image.png!
    const pairSubjects = [
      '需求驱动导航纠偏：常驻额度槽、记忆解耦与技能回归验收',
      '数据引擎提速、主会话透明、侧栏宽屏与核心工作区重建',
      '读路径提速、作用域 SSE、主会话实时步骤流与后端瘦身',
      '默认切新工作台、接算力池休眠门禁与同步双语文档校验',
      '接入算力池休眠引擎、资源恢复对账与账本原地增量迁移',
      '自适应 1-2 层侧栏树、双层对照样例与状态实时接线核验',
      '发布证明清单、热升级连续性测试与显式副本演练脚手架',
      '接入有证据的 Wiki 整理与触发边界授权目录树覆盖预览',
      '接入逻辑通知分流与唯一物理 Outbox 异常未确认补偿链路',
      '接线新可写仓库线程 worktree 与租约超时自动回收周期',
      '接线执行隔离能力探针、机器信任配置与沙箱启动器核对',
      '接入事件受理、暂停代次、熔断保护与主机原子结算运行时',
    ];
    for (let i = 0; i < 12; i++) {
      const start = now - (1.8 + i * 1.4) * HOUR;
      const end = start + (22 + (i % 7) * 5) * 60_000;
      const isRunning = i === 0;
      const parentIdx = i % 2;
      const parent = ledgerInit.createTask({
        projectId: activeProjectId,
        title: \`[v1.3.1 Wave 2A-\${String(i + 1).padStart(2, '0')}] \${pairSubjects[i]}（PR）\`,
        goal: pairSubjects[i],
        loginId: registeredLogins[parentIdx].id,
      }, USER);
      ledgerInit.queueTask(parent.id, USER);
      settle(parent.id, parent.revision, parentIdx, start, isRunning ? null : end, isRunning ? 'running' : 'done', pairSubjects[i]);
      taskClocks.push({ id: parent.id, created: start - 60_000, closed: isRunning ? null : end });

      const mergeStart = isRunning ? now - 12 * 60_000 : end + 120_000;
      const mergeEnd = isRunning ? null : mergeStart + (2 + (i % 3)) * 60_000;
      const childIdx = (i + 1) % 2;
      const child = ledgerInit.createTask({
        projectId: activeProjectId,
        parentId: parent.id,
        title: \`合入：[v1.3.1 Wave 2A-\${String(i + 1).padStart(2, '0')}] \${pairSubjects[i]}（PR）\`,
        goal: '合入已复核分支并核验主线构建。',
        loginId: registeredLogins[childIdx].id,
      }, USER);
      ledgerInit.queueTask(child.id, USER);
      settle(child.id, child.revision, childIdx, mergeStart, mergeEnd, isRunning ? 'running' : 'done', '已合入主线');
      taskClocks.push({ id: child.id, created: mergeStart - 30_000, closed: mergeEnd });
    }

    // 3. Multi-child causal tree with skip-column independent review (10 long Chinese-title tasks within last 6h)
    for (let g = 0; g < 2; g++) {
      const base = now - (0.9 + g * 2.1) * HOUR;
      const root = ledgerInit.createTask({
        projectId: activeProjectId,
        title: \`[v1.3.1 跨列复核组 \${g + 1}] 构建发布候选包、校验离线字体与跨端渲染回归验证（PR）\`,
        goal: '验证跨列独立复核连线严禁穿过中间列任何卡片矩形。',
        loginId: registeredLogins[0].id,
      }, USER);
      ledgerInit.queueTask(root.id, USER);
      settle(root.id, root.revision, 0, base, base + 25 * 60_000, 'done', '主流程已完成');
      taskClocks.push({ id: root.id, created: base - 60_000, closed: base + 25 * 60_000 });

      const c1 = ledgerInit.createTask({
        projectId: activeProjectId,
        parentId: root.id,
        title: \`[复核组 \${g + 1} · 构建] 产出完整控制台静态资产并登记校验摘要文件清单\`,
        goal: '构建并登记产物',
        loginId: registeredLogins[0].id,
      }, USER);
      ledgerInit.queueTask(c1.id, USER);
      const c1Run = settle(c1.id, c1.revision, 0, base + 2 * 60_000, base + 12 * 60_000, 'done', '已登记构建摘要');
      taskClocks.push({ id: c1.id, created: base + 60_000, closed: base + 12 * 60_000 });

      const c2 = ledgerInit.createTask({
        projectId: activeProjectId,
        parentId: root.id,
        title: \`[复核组 \${g + 1} · 巡检] 逐屏核对 2560 与 1920 宽屏布局及无障碍对比度指标\`,
        goal: '巡检布局指标',
        loginId: registeredLogins[1].id,
      }, USER);
      ledgerInit.queueTask(c2.id, USER);
      settle(c2.id, c2.revision, 1, base + 5 * 60_000, base + 18 * 60_000, 'done', '对比度全部通过');
      taskClocks.push({ id: c2.id, created: base + 4 * 60_000, closed: base + 18 * 60_000 });

      const c3 = ledgerInit.createTask({
        projectId: activeProjectId,
        parentId: root.id,
        title: \`[复核组 \${g + 1} · 清理] 确认旧版本遗留缓存与临时工作树退出回收状态\`,
        goal: '核对清理状态',
        loginId: registeredLogins[1].id,
      }, USER);
      ledgerInit.queueTask(c3.id, USER);
      settle(c3.id, c3.revision, 1, base + 8 * 60_000, base + 20 * 60_000, g === 1 ? 'abandoned' : 'done', '清理核对结束');
      taskClocks.push({ id: c3.id, created: base + 7 * 60_000, closed: base + 20 * 60_000 });

      const payload = Buffer.from('wave2a-review-digest-' + g);
      const reg = ledgerInit.registerArtifacts(c1Run, [{
        name: 'digest.txt',
        bytes: payload.length,
        sha256: createHash('sha256').update(payload).digest('hex'),
      }]);
      const dir = registrationDir(dataDir, c1Run, reg);
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, 'digest.txt'), payload);

      // Dual-upstream review (parent=root, reviewOf=c1) creates a skip-column edge from root across column 2 to column 3!
      const rev = ledgerInit.createTask({
        projectId: activeProjectId,
        parentId: root.id,
        reviewOf: { taskId: c1.id, runId: c1Run, revision: c1.revision, registration: reg },
        title: \`[复核组 \${g + 1} · 独立复核] 跨执行器异源核验构建产物与几何门禁报告结论\`,
        goal: '独立复核构建产物',
        loginId: registeredLogins[2].id,
      }, USER);
      ledgerInit.queueTask(rev.id, USER);
      settle(rev.id, rev.revision, 2, base + 14 * 60_000, base + 24 * 60_000, 'done', '独立复核通过', true);
      taskClocks.push({ id: rev.id, created: base + 13 * 60_000, closed: base + 24 * 60_000 });
    }

    // 4. 11 standalone long Chinese-title tasks within 48h (total long titles = 24 + 10 + 11 = 45!)
    const standaloneTitles = [
      '[v1.3.1 独立巡检 01] 实时采集主会话步骤流延迟分位数并校准 15 秒心跳看门狗阈值',
      '[v1.3.1 独立巡检 02] 核对跨项目来件外部入站只读隔离边界与反链过滤白名单规则',
      '[v1.3.1 独立巡检 03] 检查控制台离线字体资源完整打包与零外链 CSP 策略合规性',
      '[v1.3.1 独立巡检 04] 核验节点版本矩阵自动升级提示与协议不兼容成员计数口径',
      '[v1.3.1 独立巡检 05] 压测百条任务并发列表滚动帧率并确认虚拟化 overscan 缓冲稳定',
      '[v1.3.1 独立巡检 06] 审计账号额度窗口 429 冷却状态与同订阅归属合并展示准确性',
      '[v1.3.1 独立巡检 07] 核对文件工作台临时附件 TTL 清理保护与在途任务引用防误删',
      '[v1.3.1 独立巡检 08] 验证知识库页级 CAS 乐观锁冲突返回与单轨提交一键回退链路',
      '[v1.3.1 独立巡检 09] 复核窄屏手机端抽屉导航、触控目标最小尺寸与安全区留白适配',
      '[v1.3.1 独立巡检 10] 检查执行器宿主环境隔离参数拼装与机械架构门禁零回归状态',
      '[v1.3.1 独立巡检 11] 汇总全站重塑阶段性视觉验收清单与各终端实拍对比归档记录',
    ];
    for (let i = 0; i < standaloneTitles.length; i++) {
      const start = now - (0.4 + i * 2.5) * HOUR;
      const state = i < 2 ? 'running' : i === 9 ? 'abandoned' : 'done';
      const end = state === 'running' ? null : start + (8 + i) * 60_000;
      const item = ledgerInit.createTask({
        projectId: activeProjectId,
        title: standaloneTitles[i],
        goal: standaloneTitles[i],
        loginId: registeredLogins[i % registeredLogins.length].id,
      }, USER);
      ledgerInit.queueTask(item.id, USER);
      settle(item.id, item.revision, i, start, end, state, standaloneTitles[i]);
      taskClocks.push({ id: item.id, created: start - 60_000, closed: end });
    }

    // 5. 56 cold historical ended tasks backdated 5-12 days ago -> must NOT appear on default 48h open,
    //    and triggers real multi-page /api/tasks/ended?limit=50 pagination (page 1 = 50, page 2 = 6+)!
    for (let i = 0; i < 56; i++) {
      const daysAgo = 5 + (i / 55) * 7; // 5.0 days to 12.0 days ago
      const endMs = now - daysAgo * DAY;
      const startMs = endMs - (15 + (i % 10)) * 60_000;
      const projectId = i < 12 ? coldProjectId : activeProjectId;
      const loginIdx = i < 12 ? 0 : i % 2;
      const cold = ledgerInit.createTask({
        projectId,
        title: \`旧历史归档巡检 · 第 \${String(i + 1).padStart(2, '0')} 期（\${Math.round(daysAgo)}天前冷数据）\`,
        goal: '验证默认 48h 窗口不展示五至十二天前的旧历史记录。',
        loginId: registeredLogins[loginIdx].id,
      }, USER);
      ledgerInit.queueTask(cold.id, USER);
      settle(cold.id, cold.revision, loginIdx, startMs, endMs, 'done', '冷历史巡检完成');
      taskClocks.push({ id: cold.id, created: startMs - 60_000, closed: endMs });
    }

    // 6. Quiet project with 0 open tasks and 4 completed tasks within the last 48h -> exercises zero-active empty state & 1-click switch.
    const quietTitles = [
      '完成夜间回归日志采样与指标核验',
      '复核离线字体包完整性与 CSP 白名单',
      '验证桌面端升级清单校验摘要一致性',
      '整理本周发布候选验收记录与归档条目',
    ];
    for (let i = 0; i < quietTitles.length; i++) {
      const startMs = now - (3 + i * 2.5) * HOUR;
      const endMs = startMs + (12 + i * 3) * 60_000;
      const qTask = ledgerInit.createTask({
        projectId: quietProjectId,
        title: quietTitles[i],
        goal: quietTitles[i],
        loginId: registeredLogins[0].id,
      }, USER);
      ledgerInit.queueTask(qTask.id, USER);
      settle(qTask.id, qTask.revision, 0, startMs, endMs, 'done', quietTitles[i]);
      taskClocks.push({ id: qTask.id, created: startMs - 60_000, closed: endMs });
    }
  });
} finally {
  ledgerInit.close();
}

// Backdate SQLite timestamps accurately so /api/tasks?top=1 and /api/tasks/ended reflect genuine 48h vs 5-12d windows.
// Also stamp the local node's heartbeat fresh so live running tasks render genuinely as "运行中" instead of machine-lost.
const db = new DatabaseSync(join(dataDir, 'ledger.db'));
try {
  const updTask = db.prepare('UPDATE task SET created_at=?, closed_at=? WHERE id=?');
  for (const row of taskClocks) updTask.run(iso(row.created), row.closed === null ? null : iso(row.closed), row.id);
  const updRun = db.prepare('UPDATE run SET created_at=?, started_at=?, ended_at=? WHERE id=?');
  for (const row of runClocks) updRun.run(iso(row.created), iso(row.started), row.ended === null ? null : iso(row.ended), row.id);
  db.prepare('UPDATE machine SET last_seen_at=? WHERE id=?').run(iso(now), machineId);
} finally {
  db.close();
}

const fakeClaude = ${JSON.stringify(join(repoRoot, 'tests/fake-claude.mjs'))};
const host = await startService({
  dataDir,
  port: 0,
  claude: [process.execPath, fakeClaude],
  connect: remote.connect,
  dispatchIntervalMs: 600_000,
  watchIntervalMs: 600_000,
  outboxIntervalMs: 600_000,
});
try {
  console.log(JSON.stringify({
    url: 'http://127.0.0.1:' + host.port,
    login: '/login#' + host.auth.createLink().credential,
    activeProjectId,
    coldProjectId,
    quietProjectId,
    batchParentId,
  }));
  for await (const _ of process.stdin) { /* keep stage alive until stdin closes */ }
} finally {
  await host.stop();
  rmSync(dataDir, { recursive: true, force: true });
}
`;

interface StageInfo {
  url: string;
  login: string;
  activeProjectId: string;
  coldProjectId: string;
  quietProjectId: string;
  batchParentId: string;
}

let hostProc: ReturnType<typeof spawn>;
let stage: StageInfo;
let signedIn: Awaited<ReturnType<BrowserContext['storageState']>>;

async function captureShot(page: Page, filename: string) {
  if (!shotsDir) return;
  await page.evaluate(() => document.fonts.ready);
  await page.waitForTimeout(120);
  await page.screenshot({ path: join(shotsDir, filename), animations: 'disabled' });
}

async function assertZeroBareUlids(page: Page, label: string) {
  const ulids = await page.evaluate(() => {
    const matches = (document.body.innerText || '').match(/\b[0-7][0-9A-HJKMNP-TV-Z]{25}\b/g);
    return matches ? [...new Set(matches)] : [];
  });
  expect(ulids, `${label}: 严禁裸露 26 位 ULID`).toEqual([]);
}

async function assertGraphGeometryG9G10(
  page: Page,
  options: {
    width: number;
    checkBlankRatio?: boolean;
    expectColumns?: boolean;
    expectVerticalCanvasCenter?: boolean;
    minCardCount?: number;
    label: string;
  },
) {
  const graph = page.locator('[data-slot="dispatch-graph"]');
  await expect(graph).toBeVisible();
  if (options.expectColumns !== undefined) {
    await expect(graph).toHaveAttribute('data-layout', options.expectColumns ? 'columns' : 'tree');
  }
  await page.evaluate(() => document.fonts.ready);
  // Wait for ResizeObserver + useLayoutEffect SVG routing pass to settle.
  if (options.expectColumns) {
    await expect.poll(async () => graph.locator('svg.graph-edges path[data-edge-kind]').count()).toBeGreaterThan(0);
  }

  const metrics = await graph.evaluate((root, { checkBlankRatio, expectVerticalCanvasCenter }) => {
    const rootRect = root.getBoundingClientRect();
    const canvas = root.querySelector<HTMLElement>('.graph-canvas');
    const canvasRect = canvas?.getBoundingClientRect() ?? null;
    const cards = [...root.querySelectorAll<HTMLElement>('[data-node-id]')].map((el) => {
      const r = el.getBoundingClientRect();
      const style = getComputedStyle(el);
      const padX = (parseFloat(style.paddingLeft) || 0) + (parseFloat(style.paddingRight) || 0);
      const innerWidth = Math.max(1, r.width - padX);

      // Measure genuine text occupancy on title & metadata spans (independent of ms-auto status row).
      let maxTextWidth = 0;
      const textTargets = el.querySelectorAll('.graph-node-title, .graph-node-meta');
      for (const target of textTargets) {
        const range = document.createRange();
        range.selectNodeContents(target);
        for (const lineRect of range.getClientRects()) {
          if (lineRect.width > maxTextWidth) maxTextWidth = lineRect.width;
        }
      }
      const isTaskCard = el.classList.contains('graph-node') && !el.classList.contains('graph-batch');
      const blankRatio = isTaskCard && maxTextWidth > 0 ? Math.max(0, 1 - Math.min(maxTextWidth, innerWidth) / innerWidth) : 0;

      return {
        id: el.dataset.nodeId!,
        kind: el.dataset.nodeKind ?? 'task',
        parentId: el.dataset.parentId ?? null,
        isTaskCard,
        isBatch: el.classList.contains('graph-batch'),
        alignSelf: style.alignSelf,
        depth: Number(el.dataset.depth ?? 0),
        rowStart: Number(el.dataset.rowStart ?? 0),
        rowSpan: Number(el.dataset.rowSpan ?? 1),
        left: r.left,
        right: r.right,
        top: r.top,
        bottom: r.bottom,
        width: r.width,
        height: r.height,
        cy: (r.top + r.bottom) / 2,
        scrollHeight: el.scrollHeight,
        clientHeight: el.clientHeight,
        blankRatio,
        title: el.querySelector('.graph-node-title, .graph-owner-title')?.textContent?.trim() ?? '',
      };
    });

    // G9-1: Pairwise card boundingBox non-intersection.
    const overlaps: string[] = [];
    for (let i = 0; i < cards.length; i++) {
      for (let j = i + 1; j < cards.length; j++) {
        const a = cards[i]!;
        const b = cards[j]!;
        const sepX = a.right <= b.left + 0.5 || b.right <= a.left + 0.5;
        const sepY = a.bottom <= b.top + 0.5 || b.bottom <= a.top + 0.5;
        if (!sepX && !sepY) {
          overlaps.push(`${a.id}(${a.title.slice(0, 12)}) x ${b.id}(${b.title.slice(0, 12)})`);
        }
      }
    }

    // G9-2: Every card scrollHeight <= clientHeight + 1.
    const overflowCards = cards
      .filter((c) => c.scrollHeight > c.clientHeight + 1)
      .map((c) => `${c.id}: scrollHeight=${c.scrollHeight} > clientHeight=${c.clientHeight}`);

    // G9-3: Max card width & text blank ratio at 2560px.
    const maxCardWidth = cards.filter((c) => c.isTaskCard || c.isBatch).reduce((m, c) => Math.max(m, c.width), 0);
    const blankViolations = checkBlankRatio
      ? cards
        .filter((c) => c.isTaskCard && c.blankRatio > 0.35)
        .map((c) => `${c.id}(${c.title.slice(0, 14)}): blankRatio=${c.blankRatio.toFixed(3)} width=${c.width.toFixed(1)}`)
      : [];

    // G9-4: SVG edge sampling — 0 sample points may fall inside any non-endpoint card rect.
    const svg = root.querySelector<SVGSVGElement>('svg.graph-edges');
    const edgeCrossings: string[] = [];
    const directTargetsByFrom = new Map<string, Set<string>>();
    let sampledEdgeCount = 0;
    if (svg) {
      const svgRect = svg.getBoundingClientRect();
      const paths = [...svg.querySelectorAll<SVGPathElement>('path[data-edge-kind]')];
      sampledEdgeCount = paths.length;
      for (const path of paths) {
        const fromId = path.dataset.edgeFrom ?? '';
        const toId = path.dataset.edgeTo ?? '';
        if (fromId && toId) {
          const set = directTargetsByFrom.get(fromId) ?? new Set<string>();
          set.add(toId);
          directTargetsByFrom.set(fromId, set);
        }
        const total = path.getTotalLength();
        if (total <= 0) continue;
        const samples = 44;
        for (let s = 1; s < samples; s++) {
          const pt = path.getPointAtLength((s / samples) * total);
          const vx = svgRect.left + pt.x;
          const vy = svgRect.top + pt.y;
          for (const card of cards) {
            if (card.id === fromId || card.id === toId) continue;
            if (vx >= card.left + 0.5 && vx <= card.right - 0.5 && vy >= card.top + 0.5 && vy <= card.bottom - 0.5) {
              edgeCrossings.push(`edge ${fromId}->${toId} crossed ${card.id} at (${vx.toFixed(1)},${vy.toFixed(1)})`);
              break;
            }
          }
        }
      }
    }

    // G10-1 & G10-2: Root (`主智能体`) & multi-child parent strict vertical centering + bidirectional UP/DOWN fan-out.
    const alignmentViolations: string[] = [];
    const centeringViolations: string[] = [];
    let centeredMultiParentCount = 0;
    let ownerCentered = false;
    const canvasCenterViolations: string[] = [];
    if (root.dataset.layout === 'columns') {
      const byId = new Map(cards.map((c) => [c.id, c]));
      const childrenByParent = new Map<string, typeof cards>();
      for (const c of cards) {
        if (c.parentId && byId.has(c.parentId)) {
          const list = childrenByParent.get(c.parentId) ?? [];
          list.push(c);
          childrenByParent.set(c.parentId, list);
        }
      }
      for (const [parentId, kids] of childrenByParent) {
        const p = byId.get(parentId)!;
        const minTop = Math.min(...kids.map((k) => k.top));
        const maxBottom = Math.max(...kids.map((k) => k.bottom));
        if (p.cy < minTop - 2 || p.cy > maxBottom + 2) {
          alignmentViolations.push(`parent ${p.id} cy=${p.cy.toFixed(1)} outside kids [${minTop.toFixed(1)}, ${maxBottom.toFixed(1)}]`);
        }
        // For 1:1 parent->child pairs, enforce strict zero vertical drift (|p.cy - kid.cy| <= 2px).
        if (kids.length === 1 && p.rowSpan === 1) {
          const drift = Math.abs(p.cy - kids[0]!.cy);
          if (drift > 2) {
            alignmentViolations.push(`1:1 parent ${p.id} drifted ${drift.toFixed(1)}px from child ${kids[0]!.id}`);
          }
        }
      }

      // Every spanning node (root owner + every multi-child parent, including expanded 16-subtask batch) must be vertically centered!
      for (const p of cards) {
        if (p.rowSpan <= 1) continue;
        if (p.alignSelf !== 'center') {
          centeringViolations.push(`${p.kind} ${p.id} (rowSpan=${p.rowSpan}) alignSelf=${p.alignSelf}, expected center`);
        }
        const spanEnd = p.rowStart + p.rowSpan - 1;
        const spannedDescendants = cards.filter(
          (c) => c.depth > p.depth && c.rowStart >= p.rowStart && (c.rowStart + c.rowSpan - 1) <= spanEnd,
        );
        if (spannedDescendants.length > 0) {
          const spanTop = Math.min(...spannedDescendants.map((c) => c.top));
          const spanBottom = Math.max(...spannedDescendants.map((c) => c.bottom));
          const expectedMidY = (spanTop + spanBottom) / 2;
          const drift = Math.abs(p.cy - expectedMidY);
          if (drift > 2.5) {
            centeringViolations.push(
              `${p.kind} ${p.id} (rowSpan=${p.rowSpan}) cy=${p.cy.toFixed(1)} drifted ${drift.toFixed(1)}px from subtree mid=${expectedMidY.toFixed(1)}`,
            );
          } else {
            centeredMultiParentCount += 1;
            if (p.kind === 'owner') ownerCentered = true;
          }
        }
        // Verify genuine bidirectional UP + DOWN fan-out across immediate next-column children.
        const directKids = [...(directTargetsByFrom.get(p.id) ?? [])]
          .map((id) => byId.get(id))
          .filter((c): c is NonNullable<typeof c> => c !== undefined && c.depth === p.depth + 1);
        if (directKids.length >= 2) {
          const minKidCy = Math.min(...directKids.map((k) => k.cy));
          const maxKidCy = Math.max(...directKids.map((k) => k.cy));
          if (!(minKidCy < p.cy - 1 && maxKidCy > p.cy + 1)) {
            centeringViolations.push(
              `${p.kind} ${p.id} did not fan symmetrically up & down: p.cy=${p.cy.toFixed(1)}, kids=[${minKidCy.toFixed(1)}, ${maxKidCy.toFixed(1)}]`,
            );
          }
        }
      }

      // G10-3: Short-graph canvas vertical + horizontal centering vs tall-graph top-start no clipping.
      if (canvasRect) {
        if (expectVerticalCanvasCenter) {
          if (root.scrollHeight > root.clientHeight + 2) {
            canvasCenterViolations.push(`short graph overflowed vertically: scrollHeight=${root.scrollHeight} > clientHeight=${root.clientHeight}`);
          }
          const containerMidY = (rootRect.top + rootRect.bottom) / 2;
          const canvasMidY = (canvasRect.top + canvasRect.bottom) / 2;
          const driftY = Math.abs(canvasMidY - containerMidY);
          if (driftY > 2.5) {
            canvasCenterViolations.push(`short graph canvas not vertically centered: canvasMidY=${canvasMidY.toFixed(1)} vs containerMidY=${containerMidY.toFixed(1)}`);
          }
          const topMargin = canvasRect.top - rootRect.top;
          const bottomMargin = rootRect.bottom - canvasRect.bottom;
          if (topMargin < 40 || bottomMargin < 40) {
            canvasCenterViolations.push(`short graph lacks symmetric vertical breathing room: top=${topMargin.toFixed(1)}, bottom=${bottomMargin.toFixed(1)}`);
          }
          const containerMidX = (rootRect.left + rootRect.right) / 2;
          const canvasMidX = (canvasRect.left + canvasRect.right) / 2;
          const driftX = Math.abs(canvasMidX - containerMidX);
          if (driftX > 2.5) {
            canvasCenterViolations.push(`short graph canvas not horizontally centered: canvasMidX=${canvasMidX.toFixed(1)} vs containerMidX=${containerMidX.toFixed(1)}`);
          }
        } else if (root.scrollHeight > root.clientHeight + 2 && root.scrollTop === 0) {
          const minCardTop = Math.min(...cards.map((c) => c.top));
          if (minCardTop < rootRect.top - 0.5) {
            canvasCenterViolations.push(`tall graph clipped top card at scrollTop=0: minCardTop=${minCardTop.toFixed(1)} < containerTop=${rootRect.top.toFixed(1)}`);
          }
        }
      }
    }

    return {
      cardCount: cards.length,
      overlaps,
      overflowCards,
      maxCardWidth,
      blankViolations,
      sampledEdgeCount,
      edgeCrossings,
      alignmentViolations,
      centeringViolations,
      centeredMultiParentCount,
      ownerCentered,
      canvasCenterViolations,
    };
  }, { checkBlankRatio: Boolean(options.checkBlankRatio), expectVerticalCanvasCenter: Boolean(options.expectVerticalCanvasCenter) });

  expect(metrics.cardCount, `${options.label}: 应渲染真实任务卡片`).toBeGreaterThanOrEqual(options.minCardCount ?? 10);
  expect(metrics.overlaps, `${options.label} G9: 卡片严禁相交`).toEqual([]);
  expect(metrics.overflowCards, `${options.label} G9: 每卡 scrollHeight <= clientHeight + 1`).toEqual([]);
  if (options.expectColumns) {
    expect(metrics.maxCardWidth, `${options.label} G9: 卡宽 <= 320px`).toBeLessThanOrEqual(320.5);
    expect(metrics.sampledEdgeCount, `${options.label} G9: 应绘制实测正交连线`).toBeGreaterThan(0);
    expect(metrics.edgeCrossings, `${options.label} G9: 0 采样点落入非端点卡片内`).toEqual([]);
    expect(metrics.alignmentViolations, `${options.label} G10: 父子严格对齐零漂移`).toEqual([]);
    expect(metrics.centeringViolations, `${options.label} G10: 根节点与多子父节点必须严格纵向居中并上下对称扇出`).toEqual([]);
    expect(metrics.ownerCentered, `${options.label} G10: 主智能体根节点必须跨越子树严格纵向居中`).toBe(true);
    expect(metrics.centeredMultiParentCount, `${options.label} G10: 应至少验证根节点与多子父节点纵向居中`).toBeGreaterThanOrEqual(2);
    expect(metrics.canvasCenterViolations, `${options.label} G10: 短图画布纵横居中、长图顶部零裁切`).toEqual([]);
  }
  if (options.checkBlankRatio) {
    expect(metrics.blankViolations, `${options.label} G9: 2560px 卡片空白比 <= 0.35`).toEqual([]);
  }
}

test.beforeAll(async ({ browser }) => {
  hostProc = spawn(process.execPath, ['--input-type=module', '-e', STAGE_SCRIPT], {
    cwd: repoRoot,
    stdio: ['pipe', 'pipe', 'inherit'],
  });
  for await (const line of createInterface({ input: hostProc.stdout! })) {
    if (line.startsWith('{')) {
      stage = JSON.parse(line);
      break;
    }
  }
  if (!stage) throw new Error('Wave 2A stage exited before printing endpoint JSON');
  const page = await browser.newPage({ baseURL: stage.url });
  try {
    await page.goto(stage.login);
    await page.getByRole('button', { name: '进入', exact: true }).click();
    await expect(page.locator('[data-slot="v1-main"]')).toBeVisible();
    signedIn = await page.context().storageState();
  } finally {
    await page.close();
  }
});

test.afterAll(async () => {
  if (hostProc?.exitCode === null) {
    const done = once(hostProc, 'exit');
    hostProc.stdin!.end();
    await done;
  }
});

test('G11: 默认仅看未关闭（派发图/泳道/列表联动、短图纵横居中、零活跃空态一键切换与 390px 手机端三段切换）', async ({ browser }) => {
  const desktop = await browser.newPage({
    storageState: signedIn,
    viewport: { width: 1920, height: 1080 },
    colorScheme: 'light',
    reducedMotion: 'reduce',
  });
  const errors: string[] = [];
  desktop.on('pageerror', (err) => errors.push(err.message));
  desktop.on('console', (msg) => { if (msg.type() === 'error') errors.push(msg.text()); });

  try {
    // 1. Default `/#/dispatch?view=graph` opens in `未关闭`: only 7 running tasks + 1 owner hub, zero done/abandoned noise, short graph centered on both axes.
    await desktop.goto(`${stage.url}/#/dispatch?view=graph`);
    const topScope = desktop.locator('[data-slot="v1-topbar"] [data-slot="v1-work-scope-switch"]');
    await expect(topScope.getByRole('button', { name: '未关闭', exact: true })).toHaveAttribute('aria-pressed', 'true');
    await expect(topScope.getByRole('button', { name: '最近 48h', exact: true })).toHaveAttribute('aria-pressed', 'false');
    await expect(topScope.getByRole('button', { name: '全部', exact: true })).toHaveAttribute('aria-pressed', 'false');

    const graph = desktop.locator('[data-slot="dispatch-graph"]');
    await expect(graph.locator('.graph-node')).toHaveCount(7);
    await expect(graph.locator('[data-tone="success"], [data-tone="ended"]')).toHaveCount(0);
    await expect(desktop.getByText(/天前冷数据|复核组/)).toHaveCount(0);
    await expect(desktop.getByRole('button', { name: '加载更多' })).toHaveCount(0);

    await assertGraphGeometryG9G10(desktop, {
      width: 1920,
      expectColumns: true,
      expectVerticalCanvasCenter: true,
      minCardCount: 8,
      label: '1920x1080 default open-only graph',
    });
    await assertZeroBareUlids(desktop, '1920 default open-only graph');
    await captureShot(desktop, '1920-dispatch-default-open-only.png');

    // 2. Switching to Swimlanes keeps `未关闭` active and renders strictly the 7 open lanes (zero done/abandoned noise).
    await desktop.getByRole('tab', { name: '泳道时间线' }).click();
    const timeline = desktop.locator('[data-slot="v1-timeline-panel"]');
    await expect(timeline).toBeVisible();
    await expect(topScope.getByRole('button', { name: '未关闭', exact: true })).toHaveAttribute('aria-pressed', 'true');
    await expect(timeline.locator('.execution-lane-row')).toHaveCount(7);
    await expect(timeline.locator('.execution-lane-row[data-tone="success"], .execution-lane-row[data-tone="ended"]')).toHaveCount(0);
    await assertZeroBareUlids(desktop, '1920 default open-only swimlanes');
    await captureShot(desktop, '1920-swimlanes-default-open-only.png');

    // 3. Zero-active scope renders restrained centered empty state with recent 48h completed count and 1-click switch to `最近 48h`.
    await desktop.goto(`${stage.url}/#/dispatch?view=graph&agent=${encodeURIComponent(stage.quietProjectId)}`);
    const empty = desktop.locator('[data-slot="v1-open-empty"]');
    await expect(empty).toBeVisible();
    await expect(empty).toContainText('当前无未关闭线程');
    await expect(empty).toContainText('最近 48 小时已完成 4 项线程');
    const viewRecentBtn = empty.getByRole('button', { name: '查看最近已完成', exact: true });
    await expect(viewRecentBtn).toBeVisible();
    await captureShot(desktop, '1920-dispatch-zero-open-empty-state.png');

    await viewRecentBtn.click();
    await expect(topScope.getByRole('button', { name: '最近 48h', exact: true })).toHaveAttribute('aria-pressed', 'true');
    await expect(graph.locator('.graph-node')).toHaveCount(4);
    await expect(graph.getByText('完成夜间回归日志采样与指标核验')).toBeVisible();

    expect(errors, '1920 default open-only console/page errors').toEqual([]);
  } finally {
    await desktop.close();
  }

  // 4. 390x844 Mobile default open-only: top-bar 3-way scope switch visible, zero horizontal overflow, zero done noise.
  const mobile = await browser.newPage({
    storageState: signedIn,
    viewport: { width: 390, height: 844 },
    colorScheme: 'light',
    hasTouch: true,
    isMobile: true,
    reducedMotion: 'reduce',
  });
  const mobileErrors: string[] = [];
  mobile.on('pageerror', (err) => mobileErrors.push(err.message));
  mobile.on('console', (msg) => { if (msg.type() === 'error') mobileErrors.push(msg.text()); });

  try {
    await mobile.goto(`${stage.url}/#/dispatch?view=graph`);
    const topScope = mobile.locator('[data-slot="v1-topbar"] [data-slot="v1-work-scope-switch"]');
    await expect(topScope.getByRole('button', { name: '未关闭', exact: true })).toHaveAttribute('aria-pressed', 'true');
    await expect(topScope.getByRole('button', { name: '最近 48h', exact: true })).toBeVisible();
    await expect(topScope.getByRole('button', { name: '全部', exact: true })).toBeVisible();
    const graph = mobile.locator('[data-slot="dispatch-graph"]');
    await expect(graph.locator('.graph-node')).toHaveCount(7);
    const overflow = await mobile.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
    expect(overflow, '390px mobile default open horizontal overflow').toBeLessThanOrEqual(1);
    await assertZeroBareUlids(mobile, '390 mobile default open');
    await captureShot(mobile, '390-mobile-dispatch-default-open.png');
    expect(mobileErrors, '390 mobile default open console/page errors').toEqual([]);
  } finally {
    await mobile.close();
  }
});

test('G9–G11: 2560×1440 / 1920×1080 / 1440×900 / 390×844 浅深色派发图纵向居中、48h 冷历史隔离与批次折叠展开', async ({ browser }) => {
  const cases: { width: number; height: number; scheme: 'light' | 'dark'; shot?: string; checkExpand?: boolean; swimlanesShot?: string }[] = [
    { width: 2560, height: 1440, scheme: 'light', shot: '2560-dispatch-classic-centered.png', swimlanesShot: '2560-swimlanes-classic-after.png' },
    { width: 1920, height: 1080, scheme: 'light', shot: '1920-dispatch-classic-centered.png', checkExpand: true, swimlanesShot: '1920-swimlanes-classic-after.png' },
    { width: 1920, height: 1080, scheme: 'dark', shot: '1920-dark-dispatch-classic-centered.png' },
    { width: 1440, height: 900, scheme: 'light' },
    { width: 1440, height: 900, scheme: 'dark' },
    { width: 390, height: 844, scheme: 'light', shot: '390-dispatch-after.png' },
    { width: 390, height: 844, scheme: 'dark' },
  ];

  for (const c of cases) {
    const page = await browser.newPage({
      storageState: signedIn,
      viewport: { width: c.width, height: c.height },
      colorScheme: c.scheme,
      hasTouch: c.width === 390,
      isMobile: c.width === 390,
      reducedMotion: 'reduce',
    });
    const errors: string[] = [];
    page.on('pageerror', (err) => errors.push(err.message));
    page.on('console', (msg) => { if (msg.type() === 'error') errors.push(msg.text()); });

    try {
      await page.goto(`${stage.url}/#/dispatch?view=graph&window=48h`);
      const graph = page.locator('[data-slot="dispatch-graph"]');
      await expect(graph.locator('.graph-node').first()).toBeVisible();

      // G11: 0 cold history tasks older than 48h on default open; 0 floating Load More on graph.
      await expect(page.getByText(/天前冷数据/)).toHaveCount(0);
      await expect(page.getByRole('button', { name: '加载更多' })).toHaveCount(0);

      // G10: 16 merge subtasks default to collapsed batch node.
      const batchToggle = graph.locator(`[data-batch-toggle="${stage.batchParentId}"]`);
      await expect(batchToggle).toBeVisible();
      await expect(batchToggle).toHaveAttribute('aria-expanded', 'false');
      await expect(batchToggle).toContainText('16 个合入子任务');
      await expect(graph.getByText(/PR #201/)).toHaveCount(0);

      await assertGraphGeometryG9G10(page, {
        width: c.width,
        expectColumns: c.width >= 560,
        checkBlankRatio: c.width === 2560,
        label: `${c.width}x${c.height} ${c.scheme}`,
      });
      await assertZeroBareUlids(page, `${c.width}x${c.height} ${c.scheme} graph`);

      if (c.shot) {
        if (c.width >= 560) {
          // Center the symmetric root hub in the viewport for visual inspection of upward+downward fan-out.
          await graph.locator('[data-node-kind="owner"]').first().evaluate((el) => {
            el.scrollIntoView({ block: 'center', inline: 'center' });
          });
        }
        await captureShot(page, c.shot);
        if (c.width >= 560) {
          await graph.evaluate((el) => { el.scrollTop = 0; });
        }
      }

      if (c.checkExpand) {
        // Click batch node to expand all 16 subtasks in place and re-verify G9 zero-overlap + G10 parent vertical centering!
        await batchToggle.click();
        await expect(batchToggle).toHaveAttribute('aria-expanded', 'true');
        await expect(graph.getByText(/PR #201/)).toBeVisible();
        await expect(graph.getByText(/PR #216/)).toBeVisible();
        await assertGraphGeometryG9G10(page, {
          width: c.width,
          expectColumns: true,
          label: `${c.width}x${c.height} expanded-batch`,
        });
        // Specifically assert that the expanded 16-item batch parent (`rowSpan=16`) is vertically centered (not pinned to start)!
        const expandedBatchParent = graph.locator(`[data-node-id="${stage.batchParentId}"]`);
        await expect(expandedBatchParent).toHaveAttribute('data-row-span', '16');
        const expandedAlign = await expandedBatchParent.evaluate((el) => getComputedStyle(el).alignSelf);
        expect(expandedAlign).toBe('center');
        await captureShot(page, '1920-dispatch-expanded-batch-after.png');
        // Collapse back cleanly.
        await batchToggle.click();
        await expect(batchToggle).toHaveAttribute('aria-expanded', 'false');
        await expect(graph.getByText(/PR #201/)).toHaveCount(0);
      }

      if (c.swimlanesShot) {
        await page.getByRole('tab', { name: '泳道时间线' }).click();
        const timeline = page.locator('[data-slot="v1-timeline-panel"]');
        await expect(timeline).toBeVisible();
        // G11: zero floating Load More on swimlanes.
        await expect(page.getByRole('button', { name: '加载更多' })).toHaveCount(0);
        // Verify sticky label column, classic hierarchical indentation, colored brackets, gridlines, causality leads & honest aria-pressed.
        const pressedCount = await timeline.locator('header [role="group"] button[aria-pressed="true"]').count();
        expect(pressedCount).toBe(1);
        const laneMetrics = await timeline.evaluate((el) => {
          const rows = [...el.querySelectorAll<HTMLElement>('.execution-lane-row')];
          const firstLabel = rows[0]?.querySelector<HTMLElement>('.lane-label');
          const labelStyle = firstLabel ? getComputedStyle(firstLabel) : null;
          const rootRow = rows.find((r) => r.dataset.depth === '0');
          const childRow = rows.find((r) => Number(r.dataset.depth ?? 0) > 0);
          const rootPad = rootRow ? parseFloat(getComputedStyle(rootRow.querySelector<HTMLElement>('.lane-label')!).paddingLeft) : 0;
          const childPad = childRow ? parseFloat(getComputedStyle(childRow.querySelector<HTMLElement>('.lane-label')!).paddingLeft) : 0;

          // Verify zero overlap between parent colored bracket and execution bars on any lane.
          const bracketOverlaps: string[] = [];
          for (const row of rows) {
            const bracket = row.querySelector<HTMLElement>('.trace-bracket');
            const bar = row.querySelector<HTMLElement>('.execution-round-btn');
            if (bracket && bar) {
              const br = bracket.getBoundingClientRect();
              const ba = bar.getBoundingClientRect();
              if (br.bottom > ba.top + 0.5) {
                bracketOverlaps.push(`${row.dataset.laneId}: bracket.bottom=${br.bottom.toFixed(1)} > bar.top=${ba.top.toFixed(1)}`);
              }
            }
          }

          return {
            rowCount: rows.length,
            minHeight: rows[0]?.getBoundingClientRect().height ?? 0,
            sticky: labelStyle?.position,
            rootPad,
            childPad,
            bracketCount: el.querySelectorAll('.trace-bracket').length,
            leadCount: el.querySelectorAll('[data-lane-lead]').length,
            gridlineCount: el.querySelectorAll('.lane-gridline').length,
            bracketOverlaps,
          };
        });
        expect(laneMetrics.rowCount).toBeGreaterThan(5);
        expect(laneMetrics.minHeight).toBeGreaterThanOrEqual(51);
        expect(laneMetrics.sticky).toBe('sticky');
        expect(laneMetrics.childPad, '泳道子任务必须相对父任务向右层级缩进').toBeGreaterThan(laneMetrics.rootPad + 8);
        expect(laneMetrics.bracketCount, '泳道图必须渲染父任务彩色跨度括号').toBeGreaterThan(0);
        expect(laneMetrics.leadCount, '泳道子任务必须渲染父子因果虚线引导').toBeGreaterThan(0);
        expect(laneMetrics.gridlineCount, '泳道图必须渲染贯通纵向时间网格线').toBeGreaterThanOrEqual(2);
        expect(laneMetrics.bracketOverlaps, '彩色跨度括号严禁与执行条相交').toEqual([]);

        // Verify hover causal lineage highlighting on a child row dims unrelated rows and illuminates parent.
        const firstChild = timeline.locator('.execution-lane-row[data-depth="1"]').first();
        const branch = firstChild.locator('.lane-tree-branch');
        await expect(branch).toBeVisible();
        await expect(branch).toHaveAttribute('aria-hidden', 'true');
        expect(await branch.textContent(), '装饰分支线不应单独加载字形').toBe('');
        await firstChild.hover();
        await expect(timeline.locator('.execution-lane-row[data-related]').first()).toBeVisible();
        await expect(timeline.locator('.execution-lane-row[data-muted]').first()).toBeVisible();
        await page.mouse.move(0, 0);
        await expect(timeline.locator('.execution-lane-row[data-muted]')).toHaveCount(0);

        await assertZeroBareUlids(page, `${c.width} swimlanes`);
        await captureShot(page, c.swimlanesShot);
      }

      expect(errors, `${c.width}x${c.height} ${c.scheme} console/page errors`).toEqual([]);
    } finally {
      await page.close();
    }
  }
});

async function measureHoverFocusContrast(
  page: Page,
  config: {
    containerSelector: string;
    mutedItemSelector: string;
    textSelectors: string[];
    graphicChecks: { selector: string; prop: 'color' | 'borderLeftColor' | 'borderTopColor'; bgTarget: 'self' | 'parent' }[];
  },
) {
  return page.evaluate((cfg) => {
    const canvas = document.createElement('canvas');
    canvas.width = 1;
    canvas.height = 1;
    const ctx = canvas.getContext('2d', { willReadFrequently: true })!;

    function samplePaintedBg(el: Element): [number, number, number] {
      const chain: Element[] = [];
      let cur: Element | null = el;
      while (cur) {
        chain.push(cur);
        cur = cur.parentElement;
      }
      chain.reverse();
      ctx.clearRect(0, 0, 1, 1);
      ctx.globalAlpha = 1;
      const rootScheme = getComputedStyle(document.documentElement).colorScheme;
      ctx.fillStyle = rootScheme.includes('dark') && !rootScheme.startsWith('light') ? '#0b0e14' : '#ffffff';
      ctx.fillRect(0, 0, 1, 1);
      for (const node of chain) {
        const st = getComputedStyle(node);
        const bg = st.backgroundColor;
        const alpha = parseFloat(st.opacity);
        if (bg && bg !== 'rgba(0, 0, 0, 0)' && bg !== 'transparent') {
          ctx.globalAlpha = Number.isFinite(alpha) ? alpha : 1;
          ctx.fillStyle = bg;
          ctx.fillRect(0, 0, 1, 1);
        }
      }
      const d = ctx.getImageData(0, 0, 1, 1).data;
      return [d[0]!, d[1]!, d[2]!];
    }

    function effectiveOpacity(el: Element): number {
      let op = 1;
      let cur: Element | null = el;
      while (cur) {
        const val = parseFloat(getComputedStyle(cur).opacity);
        if (Number.isFinite(val)) op *= val;
        cur = cur.parentElement;
      }
      return op;
    }

    function compositeOver(bg: [number, number, number], fgCss: string, alpha: number): [number, number, number] {
      ctx.clearRect(0, 0, 1, 1);
      ctx.globalAlpha = 1;
      ctx.fillStyle = `rgb(${bg[0]}, ${bg[1]}, ${bg[2]})`;
      ctx.fillRect(0, 0, 1, 1);
      ctx.globalAlpha = alpha;
      ctx.fillStyle = fgCss;
      ctx.fillRect(0, 0, 1, 1);
      const d = ctx.getImageData(0, 0, 1, 1).data;
      return [d[0]!, d[1]!, d[2]!];
    }

    function luminance([r, g, b]: [number, number, number]): number {
      const lin = [r, g, b].map((c) => {
        const v = c / 255;
        return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
      });
      return 0.2126 * lin[0]! + 0.7152 * lin[1]! + 0.0722 * lin[2]!;
    }

    function ratio(a: [number, number, number], b: [number, number, number]): number {
      const la = luminance(a);
      const lb = luminance(b);
      return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05);
    }

    const root = document.querySelector(cfg.containerSelector);
    if (!root) return { mutedCount: 0, minItemOpacity: 0, textViolations: ['missing container'], graphicViolations: [], minTextRatio: 0, minGraphicRatio: 0 };
    const mutedItems = [...root.querySelectorAll<HTMLElement>(cfg.mutedItemSelector)];
    let minItemOpacity = 1;
    let minTextRatio = Infinity;
    let minGraphicRatio = Infinity;
    const textViolations: string[] = [];
    const graphicViolations: string[] = [];

    for (const item of mutedItems.slice(0, 12)) {
      const op = effectiveOpacity(item);
      if (op < minItemOpacity) minItemOpacity = op;
      for (const sel of cfg.textSelectors) {
        const targets = item.matches(sel) ? [item] : [...item.querySelectorAll<HTMLElement>(sel)];
        for (const el of targets) {
          if (!el.textContent?.trim() || el.getBoundingClientRect().width === 0) continue;
          const bg = samplePaintedBg(el);
          const fg = compositeOver(bg, getComputedStyle(el).color, effectiveOpacity(el));
          const r = ratio(fg, bg);
          if (r < minTextRatio) minTextRatio = r;
          if (r < 4.5) {
            textViolations.push(`${sel} ratio=${r.toFixed(2)} fg=rgb(${fg}) bg=rgb(${bg}) text="${el.textContent.trim().slice(0, 24)}"`);
          }
        }
      }
      for (const g of cfg.graphicChecks) {
        const targets = item.matches(g.selector) ? [item] : [...item.querySelectorAll<HTMLElement>(g.selector)];
        for (const el of targets) {
          if (el.getBoundingClientRect().width === 0) continue;
          const bg = samplePaintedBg(g.bgTarget === 'parent' && el.parentElement ? el.parentElement : el);
          const cssVal = getComputedStyle(el)[g.prop];
          if (!cssVal || cssVal === 'rgba(0, 0, 0, 0)' || cssVal === 'transparent') continue;
          const fg = compositeOver(bg, cssVal, effectiveOpacity(el));
          const r = ratio(fg, bg);
          if (r < minGraphicRatio) minGraphicRatio = r;
          if (r < 3.0) {
            graphicViolations.push(`${g.selector}.${g.prop} ratio=${r.toFixed(2)} fg=rgb(${fg}) bg=rgb(${bg})`);
          }
        }
      }
    }

    return {
      mutedCount: mutedItems.length,
      minItemOpacity,
      minTextRatio: Number.isFinite(minTextRatio) ? Number(minTextRatio.toFixed(2)) : 0,
      minGraphicRatio: Number.isFinite(minGraphicRatio) ? Number(minGraphicRatio.toFixed(2)) : 0,
      textViolations,
      graphicViolations,
    };
  }, config);
}

test('P0-1: 派发图与泳道图悬停及焦点追踪态下非关联文字 >= 4.5:1、关键图形 >= 3:1（浅/深色）', async ({ browser }) => {
  for (const scheme of ['light', 'dark'] as const) {
    const page = await browser.newPage({
      storageState: signedIn,
      viewport: { width: 1920, height: 1080 },
      colorScheme: scheme,
      reducedMotion: 'reduce',
    });
    const errors: string[] = [];
    page.on('pageerror', (err) => errors.push(err.message));
    page.on('console', (msg) => { if (msg.type() === 'error') errors.push(msg.text()); });

    try {
      // 1. Dispatch Graph hover + focus contrast verification
      await page.goto(`${stage.url}/#/dispatch?view=graph&window=48h`);
      const graph = page.locator('[data-slot="dispatch-graph"]');
      const focusNode = graph.locator(`[data-node-id="${stage.batchParentId}"]`);
      await expect(focusNode).toBeVisible();

      const graphContrastCfg = {
        containerSelector: '[data-slot="dispatch-graph"]',
        mutedItemSelector: ':is(.graph-node, .graph-owner)[data-muted]',
        textSelectors: ['.graph-node-title', '.graph-node-status', '.graph-node-meta', '.graph-owner-title', '.graph-owner-head'],
        graphicChecks: [
          { selector: ':is(.graph-node, .graph-owner)[data-muted]', prop: 'borderLeftColor' as const, bgTarget: 'self' as const },
          { selector: '.graph-node-status svg, .graph-owner-head svg', prop: 'color' as const, bgTarget: 'parent' as const },
        ],
      };

      // Real pointer hover
      await focusNode.scrollIntoViewIfNeeded();
      await focusNode.hover();
      await expect(graph.locator('[data-muted]').first()).toBeVisible();
      const graphHover = await measureHoverFocusContrast(page, graphContrastCfg);
      expect(graphHover.mutedCount, `${scheme} dispatch hover muted cards`).toBeGreaterThan(0);
      expect(graphHover.minItemOpacity, `${scheme} dispatch hover never dims card opacity`).toBeGreaterThanOrEqual(0.99);
      expect(graphHover.textViolations, `${scheme} dispatch hover text contrast >= 4.5:1`).toEqual([]);
      expect(graphHover.graphicViolations, `${scheme} dispatch hover graphic contrast >= 3:1`).toEqual([]);
      expect(graphHover.minTextRatio, `${scheme} dispatch hover min text ratio`).toBeGreaterThanOrEqual(4.5);
      expect(graphHover.minGraphicRatio, `${scheme} dispatch hover min graphic ratio`).toBeGreaterThanOrEqual(3.0);

      // Verify related edges are thicker than muted edges so lineage clearly stands out
      const edgeWidths = await graph.evaluate((el) => {
        const rel = el.querySelector<SVGPathElement>('path[data-related]');
        const mut = el.querySelector<SVGPathElement>('path[data-muted]');
        return {
          related: rel ? parseFloat(getComputedStyle(rel).strokeWidth) : 0,
          muted: mut ? parseFloat(getComputedStyle(mut).strokeWidth) : 0,
        };
      });
      expect(edgeWidths.related, `${scheme} related edge bolder than muted`).toBeGreaterThan(edgeWidths.muted);

      if (scheme === 'light') {
        await captureShot(page, '01-dispatch-hover-readable-after.png');
      } else {
        await captureShot(page, '06-dispatch-hover-dark-after.png');
      }

      // Real keyboard focus
      await page.mouse.move(0, 0);
      await expect(graph.locator('.graph-node[data-muted]')).toHaveCount(0);
      await focusNode.focus();
      await expect(graph.locator('.graph-node[data-muted]').first()).toBeVisible();
      const graphFocus = await measureHoverFocusContrast(page, graphContrastCfg);
      expect(graphFocus.minItemOpacity, `${scheme} dispatch focus never dims card opacity`).toBeGreaterThanOrEqual(0.99);
      expect(graphFocus.textViolations, `${scheme} dispatch focus text contrast >= 4.5:1`).toEqual([]);
      expect(graphFocus.graphicViolations, `${scheme} dispatch focus graphic contrast >= 3:1`).toEqual([]);

      // 2. Swimlanes hover + focus contrast verification
      await page.getByRole('tab', { name: '泳道时间线' }).click();
      const timeline = page.locator('[data-slot="v1-timeline-panel"]');
      await expect(timeline).toBeVisible();
      const childRow = timeline.locator('.execution-lane-row[data-depth="1"]').first();
      await expect(childRow).toBeVisible();

      const laneContrastCfg = {
        containerSelector: '[data-slot="v1-timeline-panel"]',
        mutedItemSelector: '.execution-lane-row[data-muted]',
        textSelectors: ['.lane-title', '.lane-meta', '.lane-state-label', '.lane-duration', '.execution-span-label'],
        graphicChecks: [
          { selector: '.lane-glyph', prop: 'color' as const, bgTarget: 'parent' as const },
          { selector: '.execution-span', prop: 'borderLeftColor' as const, bgTarget: 'parent' as const },
          { selector: '.execution-span', prop: 'borderTopColor' as const, bgTarget: 'parent' as const },
        ],
      };

      // Real pointer hover
      await childRow.hover();
      await expect(timeline.locator('.execution-lane-row[data-related]').first()).toBeVisible();
      await expect(timeline.locator('.execution-lane-row[data-muted]').first()).toBeVisible();
      const laneHover = await measureHoverFocusContrast(page, laneContrastCfg);
      expect(laneHover.mutedCount, `${scheme} swimlanes hover muted rows`).toBeGreaterThan(0);
      expect(laneHover.minItemOpacity, `${scheme} swimlanes hover never dims row opacity`).toBeGreaterThanOrEqual(0.99);
      expect(laneHover.textViolations, `${scheme} swimlanes hover text contrast >= 4.5:1`).toEqual([]);
      expect(laneHover.graphicViolations, `${scheme} swimlanes hover graphic contrast >= 3:1`).toEqual([]);
      expect(laneHover.minTextRatio, `${scheme} swimlanes hover min text ratio`).toBeGreaterThanOrEqual(4.5);
      expect(laneHover.minGraphicRatio, `${scheme} swimlanes hover min graphic ratio`).toBeGreaterThanOrEqual(3.0);

      if (scheme === 'light') {
        await captureShot(page, '02-swimlanes-hover-readable-after.png');
      }

      // Real keyboard focus
      await page.mouse.move(0, 0);
      await expect(timeline.locator('.execution-lane-row[data-muted]')).toHaveCount(0);
      await childRow.locator('.lane-label').focus();
      await expect(timeline.locator('.execution-lane-row[data-muted]').first()).toBeVisible();
      const laneFocus = await measureHoverFocusContrast(page, laneContrastCfg);
      expect(laneFocus.minItemOpacity, `${scheme} swimlanes focus never dims row opacity`).toBeGreaterThanOrEqual(0.99);
      expect(laneFocus.textViolations, `${scheme} swimlanes focus text contrast >= 4.5:1`).toEqual([]);
      expect(laneFocus.graphicViolations, `${scheme} swimlanes focus graphic contrast >= 3:1`).toEqual([]);

      expect(errors, `${scheme} hover/focus contrast errors`).toEqual([]);
    } finally {
      await page.close();
    }
  }
});

test('G9: 2560×1440 minimumFontSize=20 极端大字号下派发图零溢出、零压叠、零穿卡', async () => {
  const edge = await chromium.launch({
    channel,
    args: ['--blink-settings=minimumFontSize=20'],
  });
  try {
    const context = await edge.newContext({
      storageState: signedIn,
      viewport: { width: 2560, height: 1440 },
      colorScheme: 'light',
      reducedMotion: 'reduce',
    });
    const page = await context.newPage();
    await page.goto(`${stage.url}/#/dispatch?view=graph&window=48h`);
    const graph = page.locator('[data-slot="dispatch-graph"]');
    await expect(graph.locator('.graph-node').first()).toBeVisible();

    // Confirm browser actually applied minimumFontSize=20!
    const computedFont = await graph.locator('.graph-node-meta').first().evaluate((el) => parseFloat(getComputedStyle(el).fontSize));
    expect(computedFont, 'Edge 必须实际启用 minimumFontSize=20').toBeGreaterThanOrEqual(20);

    await assertGraphGeometryG9G10(page, {
      width: 2560,
      expectColumns: true,
      checkBlankRatio: true,
      label: '2560x1440 minimumFontSize=20',
    });
    await assertZeroBareUlids(page, '2560 minimumFontSize=20');
    await graph.locator('[data-node-kind="owner"]').first().evaluate((el) => {
      el.scrollIntoView({ block: 'center', inline: 'center' });
    });
    await captureShot(page, '2560-dispatch-minfont20-centered.png');
    await context.close();
  } finally {
    await edge.close();
  }
});

test('G10: 1920×1080 少任务短图画布纵向+横向居中与多级父子对称扇出', async ({ browser }) => {
  const page = await browser.newPage({
    storageState: signedIn,
    viewport: { width: 1920, height: 1080 },
    colorScheme: 'light',
    reducedMotion: 'reduce',
  });
  const errors: string[] = [];
  page.on('pageerror', (err) => errors.push(err.message));
  page.on('console', (msg) => { if (msg.type() === 'error') errors.push(msg.text()); });

  try {
    // Filter to the 2 multi-child cross-column review groups (1 owner + 2 parents + 6 subtasks + 2 reviews = 11 cards, 6 rows)
    // so total graph height sits comfortably below the 1080px viewport and proves both vertical & horizontal canvas centering.
    await page.goto(`${stage.url}/#/dispatch?view=graph&window=48h&q=${encodeURIComponent('复核组')}`);
    const graph = page.locator('[data-slot="dispatch-graph"]');
    await expect(graph.locator('.graph-node').first()).toBeVisible();

    await assertGraphGeometryG9G10(page, {
      width: 1920,
      expectColumns: true,
      expectVerticalCanvasCenter: true,
      minCardCount: 11,
      label: '1920x1080 short-graph vcentered',
    });
    await assertZeroBareUlids(page, '1920 short-graph vcentered');
    await captureShot(page, '1920-dispatch-short-vcentered.png');
    expect(errors).toEqual([]);
  } finally {
    await page.close();
  }
});

test('G10–G12: 1920×1080 列表虚拟化零行相交、底部插槽分页与加载更多前缀零跳动', async ({ browser }) => {
  const page = await browser.newPage({
    storageState: signedIn,
    viewport: { width: 1920, height: 1080 },
    colorScheme: 'light',
    reducedMotion: 'reduce',
  });
  const errors: string[] = [];
  page.on('pageerror', (err) => errors.push(err.message));
  page.on('console', (msg) => { if (msg.type() === 'error') errors.push(msg.text()); });

  try {
    await page.goto(`${stage.url}/#/dispatch?view=list`);
    const list = page.locator('[data-slot="v1-dispatch-list"]');
    await expect(list).toBeVisible();
    // Default open-only renders only the 4 top-level open works (parent rows collapse their 3 open children).
    await expect(list.locator('[data-slot="v1-dispatch-row"]')).toHaveCount(4);
    await expect(list.getByText(/已完成|已放弃/)).toHaveCount(0);

    // Switch top-bar scope to `全部` to trigger real 50/page pagination over 56+ cold history tasks inside `v1-list-footer`.
    const topScope = page.locator('[data-slot="v1-topbar"] [data-slot="v1-work-scope-switch"]');
    await topScope.getByRole('button', { name: '全部', exact: true }).click();
    await expect(topScope.getByRole('button', { name: '全部', exact: true })).toHaveAttribute('aria-pressed', 'true');

    const footer = list.locator('[data-slot="v1-list-footer"]');
    await expect(footer).toBeVisible();

    const loadMore = footer.getByRole('button', { name: '加载更多', exact: true });
    await expect(loadMore).toBeVisible();

    // G11: Load More sits strictly inside v1-list-footer below the rendered list rows (never floating top-left!).
    await loadMore.scrollIntoViewIfNeeded();
    const listBox = (await list.boundingBox())!;
    const loadMoreBox = (await loadMore.boundingBox())!;
    expect(loadMoreBox.y).toBeGreaterThan(listBox.y + 100);

    // Scroll back to top to check row non-intersection (G10) & record exact prefix order (G12).
    await list.evaluate((el) => { el.scrollTop = 0; });
    await expect(list.locator('[data-index="0"]')).toBeInViewport();

    const rowCheck = await list.evaluate((el) => {
      const rows = [...el.querySelectorAll<HTMLElement>('[data-slot="v1-dispatch-row"]')].map((row) => {
        const r = row.getBoundingClientRect();
        const openBtn = row.querySelector<HTMLElement>('[data-task-open]');
        return { id: openBtn?.dataset.taskOpen ?? '', top: r.top, bottom: r.bottom };
      });
      rows.sort((a, b) => a.top - b.top);
      const overlaps: string[] = [];
      for (let i = 0; i < rows.length - 1; i++) {
        if (rows[i]!.bottom > rows[i + 1]!.top + 0.5) {
          overlaps.push(`${rows[i]!.id}(${rows[i]!.bottom.toFixed(1)}) > ${rows[i + 1]!.id}(${rows[i + 1]!.top.toFixed(1)})`);
        }
      }
      return { overlaps, ids: rows.map((r) => r.id) };
    });
    expect(rowCheck.overlaps, 'G10: 列表任意两行严禁相交').toEqual([]);
    expect(rowCheck.ids.length).toBeGreaterThan(8);
    const prefixBefore = rowCheck.ids;

    // Capture 1920 list screenshot showing clean aligned columns and bottom Load More footer.
    await captureShot(page, '1920-dispatch-list-after.png');
    await loadMore.scrollIntoViewIfNeeded();
    await captureShot(page, '1920-dispatch-list-footer-after.png');

    // G12: Click Load More and verify rendered prefix order at the top stays 100% identical!
    const nextPage = page.waitForResponse((res) => {
      const u = new URL(res.url());
      return u.pathname === '/api/tasks/ended' && Boolean(u.searchParams.get('after')) && res.ok();
    });
    await loadMore.click();
    await nextPage;
    await expect(loadMore).toHaveCount(0);

    // Verify prefix order back at scrollTop=0 is strictly preserved!
    await list.evaluate((el) => { el.scrollTop = 0; });
    await expect(list.locator('[data-index="0"]')).toBeInViewport();
    const afterTopIds = await list.evaluate((el) =>
      [...el.querySelectorAll<HTMLElement>('[data-slot="v1-dispatch-row"]')]
        .map((row) => ({ top: row.getBoundingClientRect().top, id: row.querySelector<HTMLElement>('[data-task-open]')?.dataset.taskOpen ?? '' }))
        .sort((a, b) => a.top - b.top)
        .map((r) => r.id),
    );
    expect(afterTopIds.slice(0, prefixBefore.length), 'G12: 点击加载更多后已渲染行前缀顺序必须 100% 不变').toEqual(prefixBefore);

    await assertZeroBareUlids(page, '1920 list');
    expect(errors).toEqual([]);
  } finally {
    await page.close();
  }
});

test('390px 大字号下能读完同前缀标题，展开现场和子项的按钮互不挤占', async () => {
  const browser = await chromium.launch({ channel, args: ['--blink-settings=minimumFontSize=20'] });
  try {
    for (const path of ['dispatch', `agents/${stage.activeProjectId}/work`]) {
      const page = await browser.newPage({
        storageState: signedIn, viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true,
      });
      await page.route('**/api/tasks?top=1', async route => {
        const response = await route.fetch();
        const json = await response.json();
        for (const [i, task] of json.tasks.entries()) {
          task.title = `相同前缀的发布核验工作 · VerifyArchiveBeforePublishingWithChecksums · 第 ${i + 1} 组`;
          task.thread_pinned = true;
        }
        await route.fulfill({ response, json });
      });
      await page.goto(`${stage.url}/#/${path}?view=list`);
      const rows = page.locator('[data-slot="v1-dispatch-row"], [data-slot="v1-work-row"]');
      await expect(rows).toHaveCount(4);
      for (const row of await rows.all()) {
        expect(await row.evaluate(el => {
          const title = el.querySelector<HTMLElement>('[data-task-open] > span')!;
          return title.clientWidth > 0 && title.scrollWidth <= title.clientWidth &&
            el.scrollWidth <= el.clientWidth && [...el.querySelectorAll('button')].every(button => {
              const { width, height } = button.getBoundingClientRect();
              return width >= 44 && height >= 44;
            });
        })).toBe(true);
      }
      const parent = rows.filter({ has: page.locator('button[aria-expanded][aria-label*="相同前缀"]') }).first();
      await parent.locator('button[aria-expanded]').first().tap();
      await expect(page.locator('[data-slot="v1-inline-stream"]')).toBeVisible();
      await parent.locator('button[aria-expanded]').nth(1).tap();
      await expect.poll(() => rows.count()).toBeGreaterThan(4);
      await page.close();
    }
  } finally {
    await browser.close();
  }
});

test('跳到泳道末页的第一帧就能点中任务，不能先落在空行上', async ({ browser }) => {
  const page = await browser.newPage({ storageState: signedIn, viewport: { width: 1440, height: 600 } });
  try {
    await page.goto(`${stage.url}/#/dispatch?view=timeline&window=48h`);
    const scroll = page.locator('.execution-lanes-scroll');
    await page.locator('.execution-lanes header [role=group] button').last().click();
    await scroll.locator('.execution-lane-row').nth(20).waitFor({ state: 'attached' });
    expect(await scroll.evaluate(async el => {
      await document.fonts.ready;
      el.scrollTop = el.scrollHeight;
      await new Promise(requestAnimationFrame);
      const labels = el.querySelectorAll<HTMLButtonElement>('button.lane-label');
      const last = labels[labels.length - 1]!;
      const r = last.getBoundingClientRect();
      return el.scrollTop > 0 && last.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2));
    })).toBe(true);
  } finally {
    await page.close();
  }
});

test('列表跨宽后滚回屏外旧行，首帧行高贴合且保留任务身份', async ({ browser }) => {
  const page = await browser.newPage({ storageState: signedIn, viewport: { width: 1440, height: 900 } });
  try {
    await page.goto(`${stage.url}/#/dispatch?view=list`);
    const list = page.locator('[data-slot="v1-dispatch-list"]');
    await page.locator('[data-slot="v1-topbar"] [data-slot="v1-work-scope-switch"]')
      .getByRole('button', { name: '全部', exact: true }).click();
    await list.getByRole('button', { name: '加载更多', exact: true }).click();
    await expect(list.locator('[data-index]').first()).toBeAttached();
    await list.evaluate(el => { el.scrollTop = 0; });
    const first = list.locator('[data-index="0"]');
    await expect(first).toBeInViewport();
    const id = await first.locator('[data-task-open]').getAttribute('data-task-open');
    for (const width of [390, 1440]) {
      await list.evaluate(el => { el.scrollTop = el.scrollHeight; });
      await expect(first).toHaveCount(0);
      await page.setViewportSize({ width, height: 900 });
      await expect.poll(() => list.evaluate(el => el.clientWidth < 540)).toBe(width < 540);
      const gap = await list.evaluate(el => new Promise<number>(resolve => {
        const watch = new MutationObserver(() => {
          const a = el.querySelector('[data-index="0"]');
          const b = el.querySelector('[data-index="1"]');
          if (!a || !b) return;
          watch.disconnect();
          resolve(b.getBoundingClientRect().top - a.getBoundingClientRect().bottom);
        });
        watch.observe(el, { childList: true, subtree: true });
        el.scrollTop = 0;
      }));
      expect(Math.abs(gap), String(width)).toBeLessThanOrEqual(0.5);
      await expect(first.locator('[data-task-open]')).toHaveAttribute('data-task-open', id!);
    }
  } finally {
    await page.close();
  }
});
