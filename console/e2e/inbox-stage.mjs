// Seeds independent ledger states for the inbox browser test, including stale legacy decisions.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { openLedger } from '../../service/ledger.ts';
import { startService } from '../../service/main.ts';
import { createConfigProposals } from '../../service/config-proposals.ts';
import { createSettings } from '../../service/settings.ts';

const dense = process.argv.includes('--dense');
const dataDir = mkdtempSync(join(tmpdir(), 'tycho-inbox-e2e-'));
const actor = { actor: 'owner' };
const path = join(dataDir, 'ledger.db');
try {
  const ledger = openLedger(path);
  try {
    const projectId = ledger.createProject({ name: '发布值班', loginMode: 'all' }, actor);
    const secondaryProjectId = dense ? ledger.createProject({ name: '质量门禁平台', loginMode: 'all' }, actor) : projectId;
    const task = (title, ownerAcceptRequired = false, targetProject = projectId) =>
      ledger.createTask({ title, goal: title, projectId: targetProject, ownerAcceptRequired }, actor);
    function decision(title, question, options, targetProject = projectId) {
      const record = task(title, false, targetProject);
      ledger.queueTask(record.id, actor);
      const card = ledger.openApproval(record.id, [{ question, options: ['今天发布', '延后一天'] }], actor, options);
      return { id: record.id, card };
    }
    decision('确认发布窗口', '生产切换安排在哪一天？');
    const zombie = decision('已结束的灰度演练', '演练是否继续？');
    const aiTitles = ['安排回退演练', '补齐交接记录', '复查流量采样', '归档上周值班记录', '归档已结案任务'];
    const cards = aiTitles.map(title => {
      const timed = title === '复查流量采样';
      const row = decision(title, '如何安排下一步？', timed ? {
        mode: 'default_timeout', defaultAnswers: ['延后一天'], autoProceedAfterMinutes: 5,
      } : undefined);
      if (timed) {
        const clock = new DatabaseSync(path);
        try { clock.prepare('UPDATE approval SET auto_proceed_at=? WHERE id=?').run(new Date(Date.now() - 1000).toISOString(), row.card); }
        finally { clock.close(); }
        ledger.processDueApprovals();
      } else {
        const answer = title === '安排回退演练'
          ? ['**保留当前版本**，完成核验后再切换。', '1. 对照发布单核对版本号和包摘要。\n2. 从值班机读取回退包。\n3. 在预发布环境完成一次回退。', '交接时请记录两项结果。', '1. 将健康检查结果附在值班记录中。\n2. 记下切换和恢复时间，供下一班核对。'].join('\n\n')
          : '交接记录已经补齐，沿用本次值班窗口。';
        ledger.answerApproval(row.card, [answer], 'router', 'router');
      }
      ledger.scheduleWake(row.id, new Date(Date.now() + 7 * 86400_000), actor, '等待下一次交接窗口');
      return row;
    });
    const delivery = task('验收版本切换报告', true);
    const extraDeliveries = [];
    if (dense) {
      for (let i = 1; i <= 27; i++) {
        const title = i === 12
          ? '核对超长跨语言标题 Continuous-Deployment-Verification-Checkpoint-2026-12-13 与中文值班窗口确认单'
          : `确认第 ${String(i).padStart(2, '0')} 项待办审批：核对发布窗口与值班交接`;
        decision(title, `第 ${i} 项生产切换窗口是否就绪？`, undefined, i % 2 ? projectId : secondaryProjectId);
      }
      for (let i = 1; i <= 6; i++) {
        extraDeliveries.push(task(`验收第 ${String(i).padStart(2, '0')} 项交付清单与回归摘要`, true, i % 2 ? projectId : secondaryProjectId));
      }
    }
    const proposals = createConfigProposals({ ledger, settings: createSettings({ ledger }), logins: { get: () => undefined, list: () => [] } });
    proposals.propose({ projectId, actor: 'router', reason: '调整全站每台机器并发上限会影响正在排队的任务，需要主人核对。',
      change: { kind: 'global_setting', key: 'dispatch.maxRunsPerMachine', value: 12 } });
    const notification = ledger.outbox.enqueue('wecom', 'markdown', { project_id: projectId, title: '发布交接通知' });
    ledger.outbox.markUncertain(notification.id, '网关未确认送达，请核对原聊天。');
    if (dense) {
      for (let i = 1; i <= 2; i++) {
        const extra = ledger.outbox.enqueue('wecom', 'markdown', { project_id: projectId, title: `异常通知 ${String(i + 1).padStart(2, '0')}：发布交接回执送达结果待核实` });
        ledger.outbox.markUncertain(extra.id, '网关未确认送达，请先在原聊天核对最后一段。');
      }
    }
    const db = new DatabaseSync(path);
    try {
      for (const pending of db.prepare("SELECT id FROM outbox WHERE state='pending'").all()) ledger.outbox.markSent(pending.id);
      // Reproduce a stale open card left behind by an older Host on a finished task.
      db.prepare("UPDATE task SET state='done' WHERE id=?").run(zombie.id);
      db.prepare("UPDATE task SET state='done' WHERE id=?").run(cards[4].id);
      db.prepare("UPDATE task SET state='ready' WHERE id=?").run(delivery.id);
      for (const item of extraDeliveries) db.prepare("UPDATE task SET state='ready' WHERE id=?").run(item.id);
      db.prepare("UPDATE approval SET decided_at=? WHERE id=?").run(new Date(Date.now() - 73 * 3600_000).toISOString(), cards[3].card);
    } finally { db.close(); }
  } finally { ledger.close(); }
  const host = await startService({ dataDir, port: 0, claude: [process.execPath, '-e', 'process.exit(0)'] });
  try {
    console.log(JSON.stringify({ url: 'http://127.0.0.1:' + host.port, login: '/login#' + host.auth.createLink().credential }));
    for await (const _ of process.stdin) { /* The test closes stdin when it leaves. */ }
  } finally { await host.stop(); }
} finally { rmSync(dataDir, { recursive: true, force: true }); }
