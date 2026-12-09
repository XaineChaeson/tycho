// A real scratch Host makes scroll, selection and image checks exercise the same layout and API as an installation.
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openLedger } from '../../service/ledger.ts';
import { startService } from '../../service/main.ts';
import { writeProjectFileBytes } from '../../service/project-files.ts';

const topics = [
  ['release-readiness', '发布前核对'], ['artifact-review', '交付物核验'], ['change-log', '变更记录'],
  ['capacity-plan', '容量评估'], ['data-check', '数据质量检查'], ['deploy-window', '发布窗口'],
  ['handover', '值班交接'], ['incident-review', '故障复盘'], ['latency', '请求延迟分析'],
  ['observability', '观测指标'], ['queue-monitor', '队列巡检'], ['rollback', '回退演练'],
  ['schema-check', '表结构核对'], ['version-audit', '版本审计'],
];
const stages = [
  ['发布准备', '核对交付物与变更范围', '候选版本', '所有改动均已登记'],
  ['预发布验证', '重放典型请求并对照基线', '预发布', '关键路径复测通过'],
  ['小流量观察', '比较同一时间段的采样结果', '灰度', '波动落在基线区间'],
  ['值班交接', '归档记录并登记下一班负责人', '交接', '每项待办均有接手人'],
];
const checks = [
  ['安装包摘要', 'package_digest', '构建记录', '发布工程师'],
  ['请求错误率', 'request_error_ratio', '服务指标', '服务值班'],
  ['延迟分位数', 'request_latency_p95', '采样报告', '性能值班'],
  ['配置差异', 'config_revision', '配置清单', '发布工程师'],
  ['回退入口', 'rollback_target', '演练记录', '交接负责人'],
  ['队列积压', 'queue_depth', '调度日志', '服务值班'],
  ['版本覆盖率', 'version_coverage', '部署清单', '发布工程师'],
];
const owner = { actor: 'owner' };

function writeSkills(ledger) {
  for (const [slug, title] of topics) {
    const introduction = '用于' + title + '时核对采样、判断条件和交接记录。';
    const sections = stages.map(([heading, action, window, result]) => {
      const rows = checks.map(([name, key, source, operator]) => [
        name, '`release_observations.' + key + '`', source, window, action, result, operator, '记录在' + title + '清单',
      ].join(' | '));
      return ['## ' + heading, action + '。按下表保留同一窗口的证据，交接时可以直接复查。',
        '| 核对项目 | 观测字段 | 事实来源 | 对照窗口 | 核对方法 | 通过条件 | 负责人 | 交接记录 |\n' +
        '| --- | --- | --- | --- | --- | --- | --- | --- |\n' + rows.map(row => '| ' + row + ' |').join('\n'),
      ].join('\n\n');
    });
    const dir = join(ledger.skillsDirPath(), slug);
    mkdirSync(dir, { recursive: true });
    const frontmatter = ['---', 'name: ' + title, 'description: ' + introduction, '---'].join('\n');
    writeFileSync(join(dir, 'SKILL.md'), [frontmatter, ...sections, '## 完成交接',
      '将采样窗口、异常项和后续负责人一同写入交接记录。'].join('\n\n'));
  }
}

function seedConversation(ledger, dataDir) {
  const project = ledger.createProject({ name: '发布值班', category: '工程' }, owner);
  ledger.setWhitelist({ console: ['console'] }, owner);
  ledger.ensureSegment(project);
  const bytes = readFileSync(new URL('../../docs/assets/wiki-wide.png', import.meta.url));
  const file = ledger.createProjectFile({ projectId: project, name: '交接资料库.png', mime: 'image/png',
    size: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex'), kind: 'doc', origin: 'owner' });
  writeProjectFileBytes(dataDir, project, file.id, bytes);
  for (let round = 0; round < 26; round++) {
    const [name, key, source, operator] = checks[round % checks.length];
    const [heading, action, , result] = stages[Math.floor(round / checks.length)];
    const request = ledger.receiveMessage({ projectId: project, channel: 'console', actor: 'console',
      externalId: 'shift-' + round, text: round === 25 ? '资料库已更新。请整理本次交接结论，标出接班后还需要继续观察的项目。' :
        '请检查' + heading + '阶段的' + name + '，对照上一班的' + source + '，把差异和处理建议写进交接清单。',
      attachmentIds: round === 25 ? [file.id] : [] });
    ledger.takeNextTurn(project);
    ledger.writeOutbound({ channel: 'console', replyTo: request.id, final: true,
      text: round === 25 ? [
        '本次发布可以进入交接。**下一班需要继续观察请求延迟**，其余检查均已完成。',
        '1. 发布清单和安装包摘要已经核对，两台值班机记录的版本一致。\n2. 灰度期间的请求错误率处于正常范围。延迟峰值只出现一次，建议在下一个整点复查。\n3. 回退演练已结束，交接材料和采样记录已归入资料库。',
        '交接时请保留相同的采样窗口，便于下一班复核。',
      ].join('\n\n') : [
        '**' + name + '已核对。** ' + action + '，本次观察结果符合「' + result + '」的要求。',
        '1. 已对齐两个观察窗口的版本及采样范围。\n2. 将 `' + key + '` 与上一班记录逐项比较，差异已写入' + source + '。\n3. 如指标再次偏离基线，由' + operator + '重新采样并登记时间。',
      ].join('\n\n') });
    ledger.finishMessage(request.id, 'processed');
  }
  const task = ledger.createTask({ projectId: project, title: '安排下一次延迟复查', goal: '确认交接后的复查窗口' }, owner);
  ledger.queueTask(task.id, owner);
  ledger.openApproval(task.id, [{ question: '下一次延迟复查安排在哪个窗口？', options: ['下一个整点', '晚班交接'],
    about: '使用相同的采样窗口，便于比较发布前后两组观测。', recommend: 0 }], owner);
  return project;
}

const dataDir = mkdtempSync(join(tmpdir(), 'tycho-dense-workspace-'));
try {
  const ledger = openLedger(join(dataDir, 'ledger.db'));
  let project;
  try {
    writeSkills(ledger);
    project = ledger.transaction(() => seedConversation(ledger, dataDir));
  } finally { ledger.close(); }
  const host = await startService({ dataDir, port: 0, claude: [process.execPath, '-e', 'process.exit(0)'] });
  try {
    console.log(JSON.stringify({ project, url: 'http://127.0.0.1:' + host.port, login: '/login#' + host.auth.createLink().credential }));
    for await (const _ of process.stdin) { /* Closing stdin releases the isolated Host. */ }
  } finally { await host.stop(); }
} finally { rmSync(dataDir, { recursive: true, force: true }); }
