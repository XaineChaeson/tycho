// Isolated real-Host stage for Wave 2C dense E2E gates (G20–G23):
// Seeds 13+ pending inbox items (including tall multi-question decision cards), a 36-page 6-level
// Git Markdown Wiki with real commit diffs and lint issues, multiple agents/sub-leads, and a
// permanent machine registered under a 26-char ULID ID to verify zero bare-ULID leaks.
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createConfigProposals } from '../../service/config-proposals.ts';
import { openLedger } from '../../service/ledger.ts';
import { startService } from '../../service/main.ts';
import { createSettings } from '../../service/settings.ts';

const actor = { actor: 'owner' };
const ULID_MACHINE_ID = '01M99MAC000000000000000001';

const SHARED_PAGES = [
  ['platform/runtime/scheduler/dispatch/policies/recovery/runbook.md', '调度恢复与接管手册', 'resident'],
  ['platform/runtime/scheduler/dispatch/policies/recovery/orphan-runs.md', '孤儿轮次核实流程', 'on_demand'],
  ['platform/runtime/scheduler/dispatch/policies/quotas/thresholds.md', '额度退避与切换阈值', 'resident'],
  ['platform/runtime/scheduler/dispatch/policies/quotas/cooldown-windows.md', '冷却窗口采样口径', 'on_demand'],
  ['platform/runtime/scheduler/dispatch/lanes/priority-matrix.md', 'P1 与 P2 槽位优先级说明', 'on_demand'],
  ['platform/runtime/scheduler/dispatch/lanes/executor-hints.md', '执行器偏好匹配规则', 'on_demand'],
  ['platform/runtime/scheduler/queues/backoff-strategy.md', '队列重试与退避间隔', 'on_demand'],
  ['platform/runtime/scheduler/queues/fair-share.md', '多智能体并发配额分配', 'on_demand'],
  ['platform/runtime/sessions/lead-lifecycle.md', '分管负责人休眠与唤醒', 'on_demand'],
  ['platform/runtime/sessions/turn-anchoring.md', '消息回合锚定与回放', 'on_demand'],
  ['platform/observability/metrics/latency/p95-sampling.md', '延迟分位数采样规范', 'on_demand'],
  ['platform/observability/metrics/latency/slow-turns.md', '慢回合定位与排障', 'on_demand'],
  ['platform/observability/metrics/throughput/dispatch-rate.md', '派发吞吐基线参考', 'on_demand'],
  ['platform/observability/alerts/oncall/escalation.md', '值班告警升级路径', 'on_demand'],
  ['platform/observability/alerts/oncall/breaker-response.md', '熔断告警应急处置', 'resident'],
  ['platform/observability/alerts/digests/quiet-hours.md', '免打扰窗口与摘要合并', 'on_demand'],
  ['infra/nodes/linux/systemd/service-install.md', 'Linux 节点服务安装说明', 'on_demand'],
  ['infra/nodes/linux/systemd/log-rotation.md', '节点日志轮转与保留', 'on_demand'],
  ['infra/nodes/macos/launchd/upgrade-steps.md', 'macOS 节点平滑升级步骤', 'on_demand'],
  ['infra/nodes/macos/launchd/permissions.md', 'macOS 本地权限检查表', 'on_demand'],
  ['infra/nodes/windows/service/bootstrap.md', 'Windows 节点引导流程', 'on_demand'],
  ['infra/nodes/pools/elastic/wake-sleep.md', '弹性算力池休眠与唤醒', 'on_demand'],
  ['infra/nodes/pools/elastic/retire-gate.md', '安全退池闸门与外部保留', 'on_demand'],
  ['infra/security/tls/nginx-gateway.md', '公网反代与门牌配置', 'on_demand'],
  ['infra/security/tls/device-admission.md', '六位码新设备放行规范', 'on_demand'],
  ['infra/security/isolation/sandbox-contract.md', '外部来件执行隔离契约', 'on_demand'],
  ['infra/security/secrets/rotation-playbook.md', '签名密钥与令牌轮换', 'on_demand'],
  ['guides/release/checklist/preflight.md', '发版前机械门禁核对表', 'resident'],
  ['guides/release/checklist/rollback.md', '宿主机升级回退预案', 'on_demand'],
  ['guides/release/checklist/desktop-shell.md', '桌面薄壳版本核对说明', 'on_demand'],
  ['guides/handover/shift-template.md', '值班交接模板与必查项', 'on_demand'],
  ['guides/handover/incident-postmortem.md', '线上异常复盘书写规范', 'on_demand'],
  ['guides/console/visual-baseline.md', '控制台石板靛蓝视觉基线', 'on_demand'],
  ['guides/console/accessibility-notes.md', '键盘焦点与高对比度自检', 'on_demand'],
  ['guides/console/deprecated-legacy.md', '旧版双轨知识迁移说明', 'on_demand'],
];

const dataDir = mkdtempSync(join(tmpdir(), 'tycho-wave2c-e2e-'));
const dbPath = join(dataDir, 'ledger.db');

try {
  const ledger = openLedger(dbPath);
  let primaryAgentId = '';
  let vaultId = '';
  let privatePageId = '';
  let primaryLeadId = '';
  try {
    // 1. Seed permanent machines (one with a 26-char ULID ID + readable host to guard bare-ULID leaks).
    ledger.joinMachine({
      id: ULID_MACHINE_ID,
      host: 'XaineMBPM5.local',
      nodeId: 'node-wave2c-mac',
      tokenHash: 'tok-wave2c-mac',
      local: true,
      platform: 'darwin',
      source: null,
      ephemeral: false,
    }, actor);
    ledger.joinMachine({
      id: 'build-linux-01.lan',
      host: 'build-linux-01.lan',
      nodeId: 'node-wave2c-linux',
      tokenHash: 'tok-wave2c-linux',
      local: false,
      platform: 'linux',
      source: null,
      ephemeral: false,
    }, actor);

    // 2. Seed 4 agents and sub-leads.
    primaryAgentId = ledger.createProject({
      name: '发布值班',
      category: '工程运维',
      loginMode: 'all',
      sources: [{ kind: 'repo', url: 'https://github.com/XaineChaeson/tycho' }],
    }, actor);
    const archAgentId = ledger.createProject({ name: '架构研究', category: '工程运维', loginMode: 'all' }, actor);
    const opsAgentId = ledger.createProject({ name: '运维巡检', category: '工程运维', loginMode: 'all' }, actor);
    const secAgentId = ledger.createProject({ name: '数据合规', category: '安全治理', loginMode: 'all' }, actor);

    const leadRelease = ledger.createLead(primaryAgentId, {
      name: '发布总控分管',
      charter: '守护发布窗口、验收构建产物与核对升级清单。',
      placement_mode: 'host',
      pinned: true,
    }, actor);
    primaryLeadId = leadRelease.id;
    ledger.createLead(primaryAgentId, {
      name: '值班巡检分管',
      charter: '负责夜间健康巡检、节点版本对齐与异常告警分拣。',
      placement_mode: 'host',
    }, actor);

    // 3. Seed 10 directory skills so Context Inspector renders realistic multi-layer context.
    const skillsDir = ledger.skillsDirPath();
    for (let i = 1; i <= 10; i++) {
      const slug = `shift-check-${String(i).padStart(2, '0')}`;
      const dir = join(skillsDir, slug);
      mkdirSync(dir, { recursive: true });
      writeFileSync(
        join(dir, 'SKILL.md'),
        `---\nname: 值班核查手册 ${i}\ndescription: 用于发布与巡检阶段核对第 ${i} 组指标与回退条件。\n---\n\n## 步骤\n\n按核查项逐条记录结论。\n`,
        'utf8',
      );
      ledger.putSkillBinding(slug, { enabled: true, loading: 'on_demand', project_ids: null, machine_ids: null }, actor);
    }

    // 4. Seed 13+ pending Inbox items (tall multi-question decision card + 4 more decisions + 3 deliveries + 2 proposals + 3 outbox failures + 3 AI decisions + 2 history).
    const mkTask = (title, projectId = primaryAgentId, ownerAcceptRequired = false) =>
      ledger.createTask({ title, goal: `核对并推进「${title}」的关键执行步骤与交付验收。`, projectId, ownerAcceptRequired }, actor);

    const tallTask = mkTask('生产发布窗口与灰度回退总确认（多问题详单）', primaryAgentId);
    ledger.queueTask(tallTask.id, actor);
    ledger.openApproval(tallTask.id, [
      {
        question: '第一项：本次 v1.3.1 发布窗口选择哪一个时段执行主线切换？',
        about: '已核对历史流量曲线与近 7 日慢查询分布。\n\n- 10:00 窗口值班人员最齐备，且距夜间批处理最远。\n- 14:30 窗口可顺带观测午间高峰后的连接池回落情况。',
        options: ['工作日 10:00–11:30 切流并留 30 分钟观测', '工作日 14:30–16:00 切流并同步通知群组'],
        recommend: 0,
      },
      {
        question: '第二项：灰度批次比例与首轮观察时长如何设定？',
        about: '建议首轮 10% 观察 15 分钟，确认 P95 延迟与错误率均在基线内再扩至 50%。',
        options: ['10% → 50% → 100%（每段 15 分钟）', '25% → 100%（每段 20 分钟）'],
        recommend: 0,
      },
      {
        question: '第三项：如果远程节点出现短时心跳抖动，是否自动暂停扩量？',
        about: '自动暂停可防止节点重连窗口期重复调度。',
        options: ['自动暂停扩量并保留人工放行', '仅告警，等待 2 分钟自愈后继续'],
        recommend: 0,
      },
      {
        question: '第四项：升级前自动备份是否保留额外一份跨机副本？',
        about: '当前本地备份目录可用空间充足，同步副本约耗时 18 秒。',
        options: ['保留本地与远端双份快照', '仅保留本地标准备份'],
        recommend: 0,
      },
      {
        question: '第五项：发布完成后的交接总结同步到哪些渠道？',
        about: '交接记录会自动落库至团队记忆库对应项目房间。',
        options: ['写入记忆库并推送企微值班摘要', '仅写入记忆库，不发即时推送'],
        recommend: 0,
      },
    ], actor, { mode: 'default_timeout', defaultAnswers: ['工作日 10:00–11:30 切流并留 30 分钟观测', '10% → 50% → 100%（每段 15 分钟）', '自动暂停扩量并保留人工放行', '保留本地与远端双份快照', '写入记忆库并推送企微值班摘要'], autoProceedAfterMinutes: 45 });

    const extraDecisions = [
      ['核对算力池弹性扩容上限', archAgentId, '是否将晚间弹性池最大节点数从 4 调到 6？'],
      ['确认日志归档保留天数', opsAgentId, '诊断正文归档保留期改为 14 天还是 30 天？'],
      ['确认外部 Webhook 签名轮换时间', secAgentId, '是否在明早 09:00 同步轮换入站签名密钥？'],
      ['审批夜间自动巡检白名单', primaryAgentId, '是否将架构研究库纳入每日 03:00 自动巡检？'],
    ];
    for (const [title, pid, question] of extraDecisions) {
      const rec = mkTask(title, pid);
      ledger.queueTask(rec.id, actor);
      ledger.openApproval(rec.id, [{ question, options: ['按建议执行', '延后讨论'], recommend: 0 }], actor);
    }

    const readyTasks = [
      mkTask('验收 v1.3.1 收件箱与记忆库改造报告', primaryAgentId, true),
      mkTask('验收节点自动升级兼容性清单', opsAgentId, true),
      mkTask('验收安全审计与密钥轮换演练记录', secAgentId, true),
    ];

    const proposals = createConfigProposals({
      ledger,
      settings: createSettings({ ledger }),
      logins: { get: () => undefined, list: () => [] },
    });
    proposals.propose({
      projectId: primaryAgentId,
      actor: 'router',
      reason: '近 24 小时排队峰值增加，建议提高单机最大并行会话数以缩短等待。',
      change: { kind: 'global_setting', key: 'dispatch.maxRunsPerMachine', value: 8 },
    });
    proposals.propose({
      projectId: opsAgentId,
      actor: 'router',
      reason: '将单轮默认超时从 30 分钟适度放宽至 40 分钟，减少大型巡检被提前中断。',
      change: { kind: 'global_setting', key: 'run.timeoutMs', value: 2_400_000 },
    });

    const outboxTitles = ['发布交接提醒推送', '节点健康巡检异常推送', '熔断恢复摘要推送'];
    for (const title of outboxTitles) {
      const row = ledger.outbox.enqueue('wecom', 'markdown', { project_id: primaryAgentId, title });
      ledger.outbox.markUncertain(row.id, '网关响应超时，送达结果未知，请核对原聊天。');
    }

    // AI-handled decisions (3 active in `ai` lane)
    for (const title of ['安排回退演练窗口', '补齐值班交接台账', '复查慢回合采样范围']) {
      const rec = mkTask(title, primaryAgentId);
      ledger.queueTask(rec.id, actor);
      const card = ledger.openApproval(rec.id, [{ question: `如何推进「${title}」？`, options: ['立即安排', '下周跟进'], recommend: 0 }], actor);
      ledger.answerApproval(card, ['立即安排：已核对窗口并写入值班记录。'], 'router', 'router');
      ledger.scheduleWake(rec.id, new Date(Date.now() + 7 * 86_400_000), actor, '下一次交接窗口');
    }

    const db = new DatabaseSync(dbPath);
    try {
      for (const pending of db.prepare("SELECT id FROM outbox WHERE state='pending'").all()) {
        ledger.outbox.markSent(pending.id);
      }
      for (const t of readyTasks) {
        db.prepare("UPDATE task SET state='ready' WHERE id=?").run(t.id);
      }
    } finally {
      db.close();
    }

    // 5. Seed a real 36-page 6-level Git Markdown Wiki vault + real commit diff + lint issues.
    const repo = join(dataDir, 'wave2c-wiki');
    const writePage = (relPath, title, loading, extraFrontmatter = '', bodyExtra = '') => {
      const full = join(repo, relPath);
      mkdirSync(dirname(full), { recursive: true });
      const id = relPath.replace(/\.md$/, '');
      const status = relPath.includes('deprecated') ? 'deprecated' : 'active';
      const fm = [
        '---',
        `id: ${id}`,
        `title: ${title}`,
        `summary: ${title}的标准操作约定与现场核查要点。`,
        'owner: owner',
        'scope: global',
        `status: ${status}`,
        `loading: ${loading}`,
        extraFrontmatter,
        '---',
      ].filter(Boolean).join('\n');
      writeFileSync(full, `${fm}\n# ${title}\n\n本页记录「${title}」的适用边界、关键参数与故障恢复要点。\n${bodyExtra}\n`, 'utf8');
    };

    for (const [relPath, title, loading] of SHARED_PAGES) {
      const extraFm = relPath === 'guides/release/checklist/rollback.md' ? 'review_after: 2024-01-01' : '';
      const extraBody = relPath === 'guides/release/checklist/preflight.md'
        ? '\n参考未创建页面 [[platform/missing-playbook]] 以测试巡检断链检测。\n'
        : '';
      writePage(relPath, title, loading, extraFm, extraBody);
    }

    const privateRelPath = `projects/${primaryAgentId}/handover-notes.md`;
    privatePageId = `projects/${primaryAgentId}/handover-notes`;
    writePage(
      privateRelPath,
      '发布值班交接备忘',
      'resident',
      '',
      [
        '',
        '## 本班重点事项',
        '',
        '1. 已确认 **v1.3.1** 控制台静态包通过全量校验。',
        '2. 核对 `XaineMBPM5.local` 与 `build-linux-01.lan` 在线状态正常。',
        '3. 下一班继续关注收件箱待拍板项与巡检告警收敛情况。',
        '',
        '| 检查项 | 当前状态 | 负责分管 |',
        '| --- | --- | --- |',
        '| 收件箱积压 | 正常 | 发布总控分管 |',
        '| 记忆库巡检 | 2 项待修 | 值班巡检分管 |',
      ].join('\n'),
    );

    const git = (...args) => execFileSync('git', ['-C', repo, ...args], { stdio: ['ignore', 'pipe', 'pipe'] });
    git('init', '-b', 'main');
    git('config', 'user.name', 'Tycho Wave2C');
    git('config', 'user.email', 'wave2c@test.local');
    git('add', '.');
    git('commit', '-m', 'seed 36-page 6-level wiki');

    const created = await ledger.wiki.createVault({
      name: '团队核心记忆库',
      description: '涵盖调度、可观测、节点运维与发布规范的 6 层知识库',
      repo_path: repo,
      branch: 'main',
    }, actor);
    vaultId = created.vault.id;

    await ledger.wiki.grantProject(vaultId, {
      project_id: primaryAgentId,
      path_prefixes: ['platform/', 'guides/', `projects/${primaryAgentId}/`],
      write_path_prefixes: ['platform/runtime/scheduler/dispatch/policies/recovery/', `projects/${primaryAgentId}/`],
    }, actor);
    await ledger.wiki.grantProject(vaultId, {
      project_id: archAgentId,
      path_prefixes: ['platform/'],
      write_path_prefixes: [],
    }, actor);
    await ledger.wiki.grantProject(vaultId, {
      project_id: opsAgentId,
      path_prefixes: ['infra/', 'platform/observability/'],
      write_path_prefixes: ['infra/nodes/'],
    }, actor);
    await ledger.wiki.grantProject(vaultId, {
      project_id: secAgentId,
      path_prefixes: ['infra/security/'],
      write_path_prefixes: ['infra/security/'],
    }, actor);

    // Submit a real Wiki update producing a tall (45+ lines) and wide (180-char) diff in Audit Feed.
    const longLine = 'TYCHO_RECOVERY_PIPELINE_CONFIG="retry_backoff_ms=1500&verify_boot_epoch=strict&bounded_spool_limit_bytes=16777216&heartbeat_grace_window_sec=120&audit_trail=enabled"';
    const diffLines = Array.from({ length: 42 }, (_, idx) =>
      `- 第 ${String(idx + 1).padStart(2, '0')} 条恢复核验规则：确认进程代次、输出边界与账本状态三方一致（批次 ${idx + 1}）。`,
    ).join('\n');
    const updatedRunbook = [
      '---',
      'id: platform/runtime/scheduler/dispatch/policies/recovery/runbook',
      'title: 调度恢复与接管手册',
      'summary: 调度恢复与接管手册的标准操作约定与现场核查要点。',
      'owner: owner',
      'scope: global',
      'status: active',
      'loading: resident',
      '---',
      '# 调度恢复与接管手册',
      '',
      '本页已更新为 v1.3.1 恢复基线，补充长配置行与逐条核验清单：',
      '',
      '```bash',
      longLine,
      '```',
      '',
      diffLines,
      '',
    ].join('\n');

    await ledger.wiki.submitUpdate({
      vault_id: vaultId,
      project_id: primaryAgentId,
      path: 'platform/runtime/scheduler/dispatch/policies/recovery/runbook.md',
      new_content: updatedRunbook,
      rationale: '补充恢复基线与长配置参数示例',
    }, actor);
  } finally {
    ledger.close();
  }

  const host = await startService({ dataDir, port: 0, claude: [process.execPath, '-e', 'process.exit(0)'] });
  try {
    host.settings.set('dispatch.presets', { legacy: { tier: 'light' } }, actor);
    console.log(JSON.stringify({
      url: 'http://127.0.0.1:' + host.port,
      login: '/login#' + host.auth.createLink().credential,
      agentId: primaryAgentId,
      leadId: primaryLeadId,
      vaultId,
      privatePageId,
      ulidMachineId: ULID_MACHINE_ID,
    }));
    for await (const _ of process.stdin) { /* Hold until parent closes stdin. */ }
  } finally {
    await host.stop();
  }
} finally {
  rmSync(dataDir, { recursive: true, force: true });
}
