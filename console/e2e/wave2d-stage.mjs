// Isolated real-Host stage for Wave 2D Chromium Playwright E2E and visual audit:
// Seeds realistic agents across pinned, collapsible groups, and uncategorized buckets with
// curated Lucide icons, Emojis, abbreviations, and all 8 OKLCH badge colors.
import { cpSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openLedger } from '../../service/ledger.ts';
import { startService } from '../../service/main.ts';

const actor = { actor: 'owner' };
const dataDir = mkdtempSync(join(tmpdir(), 'tycho-wave2d-e2e-'));
const dbPath = join(dataDir, 'ledger.db');

try {
  const ledger = openLedger(dbPath);
  const ids = {};
  try {
    // Only a multi-vault installation renders the global switcher.
    const local = await ledger.wiki.ensureDefaultVault();
    const repo = join(dataDir, 'wiki-second');
    cpSync(local.repo_path, repo, { recursive: true });
    await ledger.wiki.createVault({ name: '跨区域协同与交接记录 OperationsLongIdentifier', repo_path: repo }, actor);

    // Seed agents in reverse creation order so newest-first sort_order produces natural initial order.
    ids.sandbox = ledger.createProject({ name: '临时实验', loginMode: 'all' }, actor);
    ids.schedule = ledger.createProject({ name: '日程规划', category: '个人生活', loginMode: 'all' }, actor);
    ids.health = ledger.createProject({ name: '居家健康', category: '知识与研究', loginMode: 'all' }, actor);
    ids.docs = ledger.createProject({ name: '资料整理', category: '知识与研究', loginMode: 'all' }, actor);
    ids.research = ledger.createProject({ name: '架构研究', category: '知识与研究', loginMode: 'all' }, actor);
    ids.security = ledger.createProject({ name: '安全审计', category: '工程研发', loginMode: 'all' }, actor);
    ids.nodes = ledger.createProject({ name: '算力节点', category: '工程研发', loginMode: 'all' }, actor);
    ids.release = ledger.createProject({ name: '发布值班', category: '工程研发', loginMode: 'all' }, actor);
    ids.core = ledger.createProject({
      name: 'Tycho 核心',
      category: '工程研发',
      pinned: true,
      loginMode: 'all',
      sources: [{ kind: 'repo', url: 'https://github.com/XaineChaeson/tycho' }],
    }, actor);

    // Seed curated identities spanning Lucide icons, Emoji, monogram, and all 8 OKLCH colors.
    ledger.setProjectIdentity(ids.core, { kind: 'icon', value: 'terminal', color: 'indigo' }, actor);
    ledger.setProjectIdentity(ids.release, { kind: 'icon', value: 'rocket', color: 'emerald' }, actor);
    ledger.setProjectIdentity(ids.nodes, { kind: 'icon', value: 'server', color: 'sky' }, actor);
    ledger.setProjectIdentity(ids.security, { kind: 'icon', value: 'shield', color: 'rose' }, actor);
    ledger.setProjectIdentity(ids.research, { kind: 'icon', value: 'flask', color: 'violet' }, actor);
    ledger.setProjectIdentity(ids.docs, { kind: 'abbr', value: 'WK', color: 'teal' }, actor);
    ledger.setProjectIdentity(ids.health, { kind: 'emoji', value: '🏠', color: 'amber' }, actor);
    ledger.setProjectIdentity(ids.schedule, { kind: 'icon', value: 'calendar', color: 'slate' }, actor);

    // Persist initial sidebar group ordering + 1 collapsed group to verify collapsed badges & reload sync.
    ledger.updateSidebarGroups({
      order: ['工程研发', '知识与研究', '个人生活'],
      collapsed: ['个人生活'],
    }, actor);

    // Add 2 sub-leads under Tycho 核心 so adaptive 1-2 level tree is visibly exercised alongside groups.
    ledger.createLead(ids.core, {
      name: '控制台界面',
      charter: '负责控制台视觉一致性、交互可用性与无障碍质量。',
      placement_mode: 'host',
      pinned: true,
    }, actor);
    ledger.createLead(ids.core, {
      name: '调度与账本',
      charter: '守护零迁移账本持久化、派发稳定性和并发契约。',
      placement_mode: 'host',
    }, actor);

    // Seed realistic queued/waiting activity so live dots & collapsed waiting counts render cleanly.
    const tCore = ledger.createTask({
      projectId: ids.core,
      title: '核验 Wave 2D 侧栏分组与图标配色同步',
      goal: '确认所有智能体徽标与分组顺序在浅深色及刷新后保持一致。',
    }, actor);
    ledger.queueTask(tCore.id, actor);

    const tRelease = ledger.createTask({
      projectId: ids.release,
      title: '准备 v1.3.1 发布说明与回归核对清单',
      goal: '梳理控制台与服务端改动并核实门禁结果。',
    }, actor);
    ledger.queueTask(tRelease.id, actor);
    ledger.openApproval(tRelease.id, [{
      question: '是否同步在本次发版中开启默认侧栏分组提示？',
      options: ['仅在建组后展示（推荐）', '始终显示未分组标题'],
    }], actor);

    const tSchedule = ledger.createTask({
      projectId: ids.schedule,
      title: '整理本周体能训练与作息提醒',
      goal: '结合近期日程给出轻量化调整建议。',
    }, actor);
    ledger.queueTask(tSchedule.id, actor);
    ledger.openApproval(tSchedule.id, [{
      question: '晚间提醒时间设在几点更合适？',
      options: ['21:30', '22:00'],
    }], actor);
  } finally {
    ledger.close();
  }

  const host = await startService({ dataDir, port: 0, claude: [process.execPath, '-e', 'process.exit(0)'] });
  try {
    console.log(JSON.stringify({
      url: 'http://127.0.0.1:' + host.port,
      login: '/login#' + host.auth.createLink().credential,
      ids,
    }));
    for await (const _ of process.stdin) { /* Hold until parent closes stdin. */ }
  } finally {
    await host.stop();
  }
} finally {
  rmSync(dataDir, { recursive: true, force: true });
}
