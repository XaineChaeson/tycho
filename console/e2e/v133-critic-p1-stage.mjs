// Isolated real-Host stage for v1.3.3 critic P1 + touch-target E2E regression and Chromium proof captures.
// Seeds:
// - Project 1 ("发布值班"): multi-lead orchestrated agent with open decisions on BOTH main agent (2)
//   and active sub-lead ("发布总控分管", 2) + cross-agent receipt + halted multi-line router error.
// - Real failing router executable that emits a realistic multi-line Node ESM stack trace so both the
//   global V1Banner and chat bottom halted callout exercise authentic multi-line failure layout.
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openLedger } from '../../service/ledger.ts';
import { startService } from '../../service/main.ts';
import { PROJECT_MESSAGE_CHANNEL, projectMessageText } from '../../shared/triggers.ts';

const actor = { actor: 'owner' };
const dataDir = mkdtempSync(join(tmpdir(), 'tycho-v133-p1-e2e-'));
const dbPath = join(dataDir, 'ledger.db');

try {
  const ledger = openLedger(dbPath);
  let primaryAgentId = '';
  let haltedAgentId = '';
  let leadId = '';

  try {
    ledger.setWhitelist({ console: ['console'], [PROJECT_MESSAGE_CHANNEL]: ['project'] }, actor);

    ledger.joinMachine({
      id: 'mac-stage-local',
      host: 'XaineMBPM5.local',
      nodeId: 'node-v133-p1-mac',
      tokenHash: 'tok-v133-p1-mac',
      local: true,
      platform: 'darwin',
      source: null,
      ephemeral: false,
    }, actor);

    const sourceAgentId = ledger.createProject({
      name: '架构研究',
      category: '工程运维',
      loginMode: 'all',
    }, actor);

    // Agent A: multi-lead orchestrated agent for P1-2 (selected main & sub-lead pending badges) and P2 (settings runtime links).
    primaryAgentId = ledger.createProject({
      name: '发布值班',
      category: '工程运维',
      loginMode: 'all',
    }, actor);

    const createdLead = ledger.createLead(primaryAgentId, {
      name: '发布总控分管',
      charter: '守护发布窗口、验收构建产物与核对升级清单。',
      placement_mode: 'host',
      pinned: true,
    }, actor);
    leadId = createdLead.id;

    ledger.createLead(primaryAgentId, {
      name: '值班巡检分管',
      charter: '核查值班监控指标与夜间巡检结果。',
      placement_mode: 'host',
      pinned: false,
    }, actor);

    // Seed 2 pending decisions on main agent (root) and 2 on the active sub-lead.
    const mkPendingApproval = (projectId, title, question, targetLeadId = null) => {
      const task = ledger.createTask({
        title,
        goal: `核对并推进「${title}」。`,
        projectId,
        ...(targetLeadId ? { leadId: targetLeadId } : {}),
      }, actor);
      ledger.queueTask(task.id, actor);
      return ledger.openApproval(task.id, [{
        question,
        options: ['按建议窗口执行', '延后至下一班次'],
        recommend: 0,
      }], actor);
    };

    mkPendingApproval(primaryAgentId, '核对算力池弹性扩容阈值', '是否允许夜间峰值自动扩容至 4 节点？', null);
    mkPendingApproval(primaryAgentId, '审批夜间自动巡检白名单', '是否放行夜间只读巡检命令白名单？', null);
    mkPendingApproval(primaryAgentId, '确认灰度流量切换窗口', '分管是否按 10% -> 50% -> 100% 阶梯切流？', leadId);
    mkPendingApproval(primaryAgentId, '核验发布前产物签名摘要', '是否采用本次构建产物的 SHA-256 清单？', leadId);

    // Seed cross-agent receipt + reply in primaryAgentId conversation (used for BOTH P1-1 and P1-2).
    ledger.ensureSegment(primaryAgentId);
    const crossBody = [
      '## 核验范围',
      '',
      '请复核 **夜间调度**，同时保留 `slot_state` 的读数。',
      '',
      '- 检查首选登录与 P1/P2 优先级',
      '- 核对回退路径与未决任务收口',
    ].join('\n');
    const crossRaw = projectMessageText(
      {
        delivery_id: 'del-v133-p1-1',
        from_project_id: sourceAgentId,
        from_project_name: '架构研究',
        from_lead_id: null,
        origin: 'internal',
        thread_id: 'th-v133-p1',
        correlation_id: 'cor-v133-p1',
        summary: '夜间调度 与 slot_state 核验',
        verified_decision_id: null,
        read_only: false,
      },
      crossBody,
      null,
    );
    const crossMsg = ledger.receiveMessage({
      projectId: primaryAgentId,
      channel: PROJECT_MESSAGE_CHANNEL,
      actor: 'project',
      externalId: 'pm-v133-p1-1',
      text: crossRaw,
    });
    const takenCross = ledger.takeNextTurn(primaryAgentId);
    const crossTurnId = takenCross?.message.id ?? crossMsg.id;
    ledger.writeOutbound({
      channel: 'console',
      replyTo: crossTurnId,
      final: true,
      text: '回复：[跨项目消息] 来自项目「架构研究」，已登记核验项并同步至当前发布值班清单。',
    });
    if (takenCross) ledger.finishMessage(crossTurnId, 'processed');

    // Agent B: direct agent with pinned decision + cross-agent receipt + queued message to trigger real router halt!
    haltedAgentId = ledger.createProject({
      name: '值班停摆演练',
      category: '工程运维',
      loginMode: 'all',
    }, actor);
    mkPendingApproval(haltedAgentId, '核对算力池并发上限', '是否维持当前 4 并发上限直至驱动恢复？', null);
    ledger.ensureSegment(haltedAgentId);
    const haltedCross = ledger.receiveMessage({
      projectId: haltedAgentId,
      channel: PROJECT_MESSAGE_CHANNEL,
      actor: 'project',
      externalId: 'pm-v133-halted-1',
      text: crossRaw,
    });
    const takenHalted = ledger.takeNextTurn(haltedAgentId);
    const haltedTurnId = takenHalted?.message.id ?? haltedCross.id;
    ledger.writeOutbound({
      channel: 'console',
      replyTo: haltedTurnId,
      final: true,
      text: '已收到来自「架构研究」的夜间调度核验回执，稍后驱动恢复后继续推进。',
    });
    if (takenHalted) ledger.finishMessage(haltedTurnId, 'processed');

    // Queue one pending inbound message on haltedAgentId so startService attempts to spawn the failing router immediately.
    ledger.receiveMessage({
      projectId: haltedAgentId,
      channel: 'console',
      actor: 'console',
      externalId: 'halted-trigger-1',
      text: '请同步最新的值班停摆检查摘要。',
    });
  } finally {
    ledger.close();
  }

  const fakeRouterPath = join(dataDir, 'fake-router.mjs');
  writeFileSync(fakeRouterPath, [
    'console.error("ob:561:25) at async node:internal/modules/esm/loader:647:26");',
    'console.error("at async asyncRunEntryPointWithESMLoader (node:internal/modules/run_main:101:5) { code: \'ERR_INVALID_ARG_TYPE\' } Node.js v24.22.3");',
    'process.exit(1);',
  ].join('\n'));

  const host = await startService({
    dataDir,
    port: 0,
    claude: [process.execPath, fakeRouterPath],
  });

  try {
    console.log(JSON.stringify({
      url: 'http://127.0.0.1:' + host.port,
      login: '/login#' + host.auth.createLink().credential,
      primaryAgentId,
      haltedAgentId,
      leadId,
    }));
    for await (const _ of process.stdin) {
      // Keep isolated stage alive until the E2E spec closes stdin.
    }
  } finally {
    await host.stop();
  }
} finally {
  rmSync(dataDir, { recursive: true, force: true });
}
