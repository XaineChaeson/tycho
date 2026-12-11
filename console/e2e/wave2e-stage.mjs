// Isolated real-Host stage for Wave 2E Approval & Config Proposal Card E2E + visual proof shots.
// Seeds realistic CN/EN mixed data:
// - Single-question & multi-question pending approvals (with default_timeout & Markdown detail)
// - Terminal owner-settled & closed/abandoned historical approval cards (strictly read-only)
// - Active unreviewed AI-handled decision card
// - Diverse config proposals: P1/P2/off dispatch slots diff, permanent machine list diff,
//   global setting concurrency diff, and an applied historical proposal
// - Permanent machine registered under a 26-char ULID to assert zero bare-ULID leaks.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createConfigProposals } from '../../service/config-proposals.ts';
import { openLedger } from '../../service/ledger.ts';
import { startService } from '../../service/main.ts';
import { createTools } from '../../service/tools.ts';
import { memoryLogins, noAccept } from '../../tests/helpers.ts';
import { createSettings } from '../../service/settings.ts';

const actor = { actor: 'owner' };
const ULID_MACHINE_ID = '01M99MAC000000000000000001';

const dataDir = mkdtempSync(join(tmpdir(), 'tycho-wave2e-e2e-'));
const dbPath = join(dataDir, 'ledger.db');

try {
  const ledger = openLedger(dbPath);
  let primaryAgentId = '';
  let queueProject;
  let singleApprovalId = '';
  let multiApprovalId = '';
  let terminalOwnerApprovalId = '';
  let terminalClosedApprovalId = '';
  let aiApprovalId = '';
  let slotsProposalId = '';
  let machineProposalId = '';
  let scalarProposalId = '';
  let appliedProposalId = '';
  let manualRejectedProposalId = '';
  let systemExpiredProposalId = '';

  try {
    // Allow console actor before seeding messages and console-answered approvals.
    ledger.setWhitelist({ console: ['console'] }, actor);

    // 1. Permanent machines (one with a 26-char ULID id to guard against bare-ULID leaks).
    ledger.joinMachine({
      id: ULID_MACHINE_ID,
      host: 'XaineMBPM5.local',
      nodeId: 'node-wave2e-mac',
      tokenHash: 'tok-wave2e-mac',
      local: true,
      platform: 'darwin',
      source: null,
      ephemeral: false,
    }, actor);
    ledger.joinMachine({
      id: 'build-linux-01.lan',
      host: 'build-linux-01.lan',
      nodeId: 'node-wave2e-linux',
      tokenHash: 'tok-wave2e-linux',
      local: false,
      platform: 'linux',
      source: null,
      ephemeral: false,
    }, actor);

    // 2. Agents + sub-lead.
    primaryAgentId = ledger.createProject({
      name: '发布值班',
      category: '工程运维',
      loginMode: 'all',
    }, actor);
    const opsAgentId = ledger.createProject({
      name: '运维巡检',
      category: '工程运维',
      loginMode: 'all',
    }, actor);

    ledger.createLead(primaryAgentId, {
      name: '发布总控分管',
      charter: '守护发布窗口、验收构建产物与核对升级清单。',
      placement_mode: 'host',
      pinned: true,
    }, actor);

    if (process.env.TYCHO_ROUTER_TARGET_STAGE === '1') {
      const login = { id: 'managed-dsh', name: 'dsh 账号', executor: 'dsh', tiers: { standard: { kind: 'content', text: '' } } };
      ledger.putAccount(login, actor, 'fixture-credential-ref');
      queueProject = ledger.createProject({ name: 'Mac 调度验收', logins: [login.id] }, actor);
      for (const [title, reason] of [
        ['普通排队任务', null],
        ['[v1.4.2 实测验活] 用全网托管 dsh 账号在 Mac（XaineMBPM5.local）', '机器 XaineMBPM5.local 未检测到 dsh'],
      ]) {
        const task = ledger.createTask({ projectId: queueProject, title, goal: title, loginId: login.id }, actor);
        ledger.queueTask(task.id, actor);
        if (reason) ledger.noteQueuedReason(ledger.getTask(task.id), reason);
      }
      // Keep the two recorded queue decisions stable while the browser reads the real listing and detail.
      ledger.setProjectPaused(queueProject, true, actor);
      const id = 'build-linux-01.lan';
      ledger.noteJobWatermark('wiki.patrol_last_attempt_at', new Date(Date.now() - 3600000).toISOString());
      ledger.noteJobWatermark('consolidation.last_nightly_at', new Date(Date.now() - 8 * 3600000).toISOString());
      const offline = 'continuous-integration-west.release.example.test';
      ledger.joinMachine({ id: offline, host: offline, nodeId: 'offline-demo', tokenHash: 'offline-demo',
        platform: 'linux', source: null, ephemeral: false }, actor);
      ledger.putMachineLogin({ machine: offline, executor: 'dsh', tiers: {} }, actor);
      ledger.putMachineLogin({ machine: id, executor: 'codex', tiers: {} }, actor);
      const uid = ledger.getMachine(id).uid;
      ledger.setProjectSources(primaryAgentId, [{ kind: 'folder', machine_uid: uid, path: '/srv/projects/release' }], actor);
      ledger.setProjectPlacement(primaryAgentId, { placement_mode: 'machine', placement_machines: [uid] }, actor);
      ledger.setProjectRouter(primaryAgentId, ledger.getMachineLogin(id, 'codex').id, null, actor);
    }
    // 3. Seed realistic conversation messages in the current segment so approval cards sit
    //    inside an authentic editorial chat stream.
    ledger.ensureSegment(primaryAgentId);
    const ownerMsg = ledger.receiveMessage({
      projectId: primaryAgentId,
      channel: 'console',
      actor: 'console',
      externalId: 'wave2e-in-1',
      text: '帮我汇总一下 v1.3.1 Console Wave 2E 的切流准备情况，有需要拍板的配置或窗口直接列给我确认。',
    });
    const taken = ledger.takeNextTurn(primaryAgentId);
    const turnId = taken?.message.id ?? ownerMsg.id;
    ledger.writeOutbound({
      channel: 'console',
      replyTo: turnId,
      final: true,
      text: '已完成预发布健康巡检与近 24 小时队列负载核对。以下是两项待拍板事项（发布窗口与扩缩参数），另外已同步提交了槽位与机器调优提案供你在收件箱或算力页一键生效。',
    });
    if (taken) ledger.finishMessage(turnId, 'processed');

    const mkTask = (title, projectId = primaryAgentId) =>
      ledger.createTask({ title, goal: `推进并核对「${title}」。`, projectId }, actor);

    // 4a. Terminal owner-settled history card (should default to compact collapsible summary).
    const doneTask = mkTask('夜间回归测试执行器偏好与灰度门禁确认');
    ledger.queueTask(doneTask.id, actor);
    terminalOwnerApprovalId = ledger.openApproval(doneTask.id, [{
      question: '夜间 E2E 回归优先使用哪组执行器并保留多久日志？',
      about: '当前 `build-linux-01.lan` 空闲核数充足，开启独立复核会额外占用约 4 分钟。',
      options: ['优先 Codex 执行，日志保留 14 天', '优先 Claude 执行，日志保留 30 天'],
      recommend: 0,
    }], actor);
    ledger.answerApproval(terminalOwnerApprovalId, ['优先 Codex 执行，日志保留 14 天'], 'console', 'console');

    // 4b. Terminal closed / abandoned card (strictly read-only, zero buttons).
    const abandonedTask = mkTask('旧版构建节点降级演练确认');
    ledger.queueTask(abandonedTask.id, actor);
    terminalClosedApprovalId = ledger.openApproval(abandonedTask.id, [{
      question: '是否对 legacy-builder-01 执行离线降级演练？',
      options: ['执行演练', '取消演练'],
    }], actor);

    // 4c. Active unreviewed AI-handled decision (stays expanded for owner inspection).
    const aiTask = mkTask('跨区域文档站 CDN 缓存失效策略核对');
    ledger.queueTask(aiTask.id, actor);
    aiApprovalId = ledger.openApproval(aiTask.id, [{
      question: '发布后是否只刷新变更路径还是全站失效？',
      about: '静态资源文件名均携带内容哈希，仅 HTML 入口需要即时刷新。',
      options: ['仅按变更路径精准刷新', '全站路径强制失效'],
      recommend: 0,
    }], actor);
    ledger.answerApproval(
      aiApprovalId,
      ['**已采用精准路径刷新**，避免冷启动穿透源站。\n\n1. 仅失效 `/zh/`、`/en/` 与受影响文档 HTML。\n2. 静态资源继续沿用内容哈希强缓存。'],
      'router',
      'router',
    );
    ledger.scheduleWake(aiTask.id, new Date(Date.now() + 7 * 86_400_000), actor, '下一次发布窗口');

    // 4d. Single-question pending approval (must NOT display Q1 / 01 index prefix!).
    const singleTask = mkTask('v1.3.1 Console Wave 2E 发布窗口与 Canary 切流策略确认');
    ledger.queueTask(singleTask.id, actor);
    singleApprovalId = ledger.openApproval(singleTask.id, [{
      question: '本次 v1.3.1 Console 控制台更新采用哪一套发布窗口与验证策略？',
      about: '已核对近 7 日活跃会话分布与 GitHub Actions 门禁耗时：\n\n- 工作日 `10:00–11:30` 期间值班人员齐备，且无定时巡检任务冲突。\n- 启用 10% Canary 预热 15 分钟可提前暴露客户端缓存兼容问题。',
      options: [
        '工作日 10:00–11:30 切流，先放 10% Canary 观察 15 分钟再全量',
        '工作日 14:30–16:00 直接全量切流，并同步推送企微值班摘要',
        '先仅在 XaineMBPM5.local 预发布节点灰度验证 24 小时后再定生产窗口',
      ],
      recommend: 0,
    }], actor, {
      mode: 'blocking',
    });

    // 4e. Multi-question (3 items) pending approval with default_timeout countdown (must show 01/02/03).
    const multiTask = mkTask('生产集群 Dispatch 槽位扩缩与跨机备份总确认');
    ledger.queueTask(multiTask.id, actor);
    multiApprovalId = ledger.openApproval(multiTask.id, [
      {
        question: '灰度批次比例与首轮观察时长如何设定？',
        about: '首轮 10% 观察 15 分钟可确认 P95 延迟与错误率处于基线内。',
        options: ['10% → 50% → 100%（每段 15 分钟）', '25% → 100%（每段 20 分钟）'],
        recommend: 0,
      },
      {
        question: '如果远程节点出现短时心跳抖动，是否自动暂停扩量？',
        about: '自动暂停可防止节点重连窗口期重复派发。',
        options: ['自动暂停扩量并保留人工放行', '仅告警，等待 2 分钟自愈后继续'],
        recommend: 0,
      },
      {
        question: '升级前自动备份是否保留额外一份跨机快照？',
        about: '当前备份磁盘余量充足，同步耗时约 18 秒。',
        options: ['保留本地与远端双份快照', '仅保留本地标准备份'],
        recommend: 0,
      },
    ], actor, {
      mode: 'default_timeout',
      defaultAnswers: [
        '10% → 50% → 100%（每段 15 分钟）',
        '自动暂停扩量并保留人工放行',
        '保留本地与远端双份快照',
      ],
      autoProceedAfterMinutes: 42,
    });

    // 5. Diverse Config Proposals (dispatch slots, machines, global scalar setting, + applied history).
    const fakeLogins = [
      { id: 'login-claude', name: '主力 Claude', maxRuns: 4 },
      { id: 'login-codex', name: '主力 Codex', maxRuns: 4 },
      { id: 'login-gemini', name: '备用 Gemini', maxRuns: 2 },
    ];
    ledger.setTierDispatchSlots('standard', {
      p1: ['主力 Codex', '主力 Claude'],
      p2: ['备用 Gemini'],
      off: ['旧测试账号'],
    });
    const settings = createSettings({ ledger });
    settings.set('dispatch.maxRunsPerMachine', 4, actor);
    const proposals = createConfigProposals({
      ledger,
      settings,
      logins: {
        get: (id) => fakeLogins.find((l) => l.id === id),
        list: () => fakeLogins,
      },
      connected: () => true,
    });

    // Seed settled history proposals first so approving `run.timeoutMs` naturally supersedes
    // `expiredProp` (status='rejected', decided_by='system') without invalidating the fresh
    // pending dispatch-slot proposal created afterwards.
    const expiredProp = proposals.propose({
      projectId: primaryAgentId,
      actor: 'router',
      reason: '建议将单轮默认超时调整至 50 分钟以容纳超长批处理。',
      change: {
        kind: 'global_setting',
        key: 'run.timeoutMs',
        value: 3_000_000,
      },
    });
    systemExpiredProposalId = expiredProp.proposal.id;

    const histProp = proposals.propose({
      projectId: primaryAgentId,
      actor: 'router',
      reason: '放宽单轮默认超时至 40 分钟，避免大型端到端回归被误中断。',
      change: {
        kind: 'global_setting',
        key: 'run.timeoutMs',
        value: 2_400_000,
      },
    });
    appliedProposalId = histProp.proposal.id;
    proposals.approve(appliedProposalId, actor, '已在预发布验证耗时曲线，批准生效');

    const rejectedProp = proposals.propose({
      projectId: opsAgentId,
      actor: 'router',
      reason: '建议将额度预警阈值调高至 90% 以减少晚间低峰期提醒频率。',
      change: {
        kind: 'global_setting',
        key: 'quota.warnPercent',
        value: 90,
      },
    });
    manualRejectedProposalId = rejectedProp.proposal.id;
    proposals.reject(manualRejectedProposalId, actor, '当前发布窗口需保持提前预警，暂不调高阈值');

    const slotsProp = proposals.propose({
      projectId: primaryAgentId,
      actor: 'router',
      reason: '近 6 小时 Codex 5h 窗口消耗偏快，建议在 standard 档位将「主力 Claude」前置至 P1 首位并移除已停用的旧测试账号。',
      change: {
        kind: 'global_dispatch_slots',
        tier: 'standard',
        slots: {
          p1: ['主力 Claude', '主力 Codex'],
          p2: ['备用 Gemini'],
          off: [],
        },
      },
    });
    slotsProposalId = slotsProp.proposal.id;

    const machProp = proposals.propose({
      projectId: primaryAgentId,
      actor: 'router',
      reason: '将已在线的 build-linux-01.lan 纳入发布值班可用常驻机器，缓解夜间构建排队。',
      change: {
        kind: 'project_machines',
        project_id: primaryAgentId,
        action: 'add',
        machine_id: 'build-linux-01.lan',
      },
    });
    machineProposalId = machProp.proposal.id;

    const scalarProp = proposals.propose({
      projectId: opsAgentId,
      actor: 'router',
      reason: '近 24 小时并发峰值增高，建议提高单机最大并行会话数以缩短排队等待时间。',
      change: {
        kind: 'global_setting',
        key: 'dispatch.maxRunsPerMachine',
        value: 8,
      },
    });
    scalarProposalId = scalarProp.proposal.id;

    // Mark terminal task states directly so terminal approval cards exercise strict read-only rendering.
    const db = new DatabaseSync(dbPath);
    try {
      db.prepare("UPDATE task SET state = 'done' WHERE id = ?").run(doneTask.id);
      db.prepare("UPDATE task SET state = 'abandoned' WHERE id = ?").run(abandonedTask.id);
      if (process.env.TYCHO_C1_STAGE === '1') {
        const {seedConfigurationStage} = await import('./wave-c1-fixture.mjs');
        seedConfigurationStage(ledger, db, primaryAgentId, proposals);
      }
      // Mark all initial outbox notifications sent so Inbox badge stays clean.
      for (const row of db.prepare("SELECT id FROM outbox WHERE state = 'pending'").all()) {
        ledger.outbox.markSent(row.id);
      }
    } finally {
      db.close();
    }
  } finally {
    ledger.close();
  }

  if (process.env.TYCHO_C1_STAGE === '1') {
    const tools = createTools({
      ledger: undefined, machines: undefined, logins: memoryLogins({}), accept: noAccept,
      runner: {interrupt: async () => 'ended', events: () => [], abandon: async () => {}},
    });
    process.env.FAKE_CLAUDE_LOG = join(dataDir, 'fixture-router.log');
    process.env.FAKE_CLAUDE_TOOLS = JSON.stringify(tools.names.map(name => 'mcp__tycho__' + name));
  }
  const host = await startService({
    dataDir,
    port: 0,
    claude: process.env.TYCHO_C1_STAGE === '1' ? [process.execPath, join(import.meta.dirname,'../../tests/fake-claude.mjs')] : [process.execPath, '-e', 'process.exit(0)'],
  });
  const abort = new AbortController();
  if (process.env.TYCHO_ROUTER_TARGET_STAGE === '1') {
    const id = 'build-linux-01.lan';
    void host.nodes.poll(id, { runs: [], facts: { name: id, hostname: id, platform: 'linux', node_id: 'node-wave2e-linux' },
      capabilities: { lead_turns: true } }, abort.signal).catch(() => {});
  }
  try {
    console.log(JSON.stringify({
      url: 'http://127.0.0.1:' + host.port,
      login: '/login#' + host.auth.createLink().credential,
      agentId: primaryAgentId,
      queueProject,
      singleApprovalId,
      multiApprovalId,
      terminalOwnerApprovalId,
      terminalClosedApprovalId,
      aiApprovalId,
      slotsProposalId,
      machineProposalId,
      scalarProposalId,
      appliedProposalId,
      manualRejectedProposalId,
      systemExpiredProposalId,
    }));
    for await (const _ of process.stdin) {
      // Hold process open until the E2E test closes stdin.
    }
  } finally {
    abort.abort();
    await host.stop();
  }
} finally {
  rmSync(dataDir, { recursive: true, force: true });
}
