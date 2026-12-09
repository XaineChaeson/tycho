// Give browser acceptance real Git history, a private page with an opaque filename, and a synced skill source.
import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { Ledger } from '../service/ledger.ts';

export async function seedWave3aKnowledge(ledger: Ledger, dataDir: string, agentId: string, neighbour: string) {
  const actor = { actor: 'console' };
  const vault = await ledger.wiki.ensureDefaultVault();
  const shared = 'playbooks/';
  await ledger.wiki.grantProject(vault.id, {
    project_id: agentId, path_prefixes: [`projects/${agentId}/`, shared], write_path_prefixes: [],
  }, actor);
  const storePage = (path: string, title: string, body: string, loading: 'resident' | 'on_demand') =>
    ledger.wiki.submitUpdate({vault_id: vault.id, path, proposed_by: 'owner', source: 'console',
      rationale: '登记值班手册',
      new_content: `---\ntitle: ${title}\nowner: owner\nscope: operations\nloading: ${loading}\n---\n# ${title}\n\n${body}\n`}, actor);
  await storePage(`projects/${agentId}/01M8X2HPR83N9RZW8BZAJ74EZ6.md`, '值班交接约定',
    `交班前核对本轮交付、待确认通知与回退记录。接班人从工作线继续跟进，先处理影响下一次发布窗口的事项。

## 交班前核对

1. 打开本轮任务，确认交付的版本、轮次和产物一致。
2. 在收件箱核实等待主人确认的事项，保留前一班已经取得的答复。
3. 与接班人约定下次核验的时间，将记录附在原任务下。

## 交接清单

| 现场 | 要核对的记录 | 交给下一班的内容 |
| --- | --- | --- |
| 待发布 | 版本、核验结果与上线窗口 | 负责人与窗口结束时间 |
| 已上线 | 安装结果与运行轮次 | 观察项和上次检查时间 |
| 待确认 | 通知的发送结果与任务状态 | 最后一次联系的渠道 |
| 已回退 | 回退版本与原因 | 恢复条件与待复查事项 |

## 遇到延迟

若发布窗口临近结束，先确认现场状态，再与接班人约定处理时间。涉及跨班次的例外，按 [[playbooks/release.md|发布窗口与例外处理]] 登记。

## 留下核验记录

将当前版本、观测时间和结论写进交接记录。接班人打开同一条工作线，即可看到证据及后续安排。`, 'resident');
  await storePage(`projects/${neighbour}/health.md`, '别处的私人笔记', '这份笔记只属于另一位智能体。', 'on_demand');
  await storePage(shared + 'release.md', '发布窗口与例外处理', '工作日发布前征得接班人确认。', 'on_demand');
  await storePage(shared + 'triage.md', '交付物核验步骤', '对照冻结的产物核验版本。', 'on_demand');
  const sourceRepo = join(dataDir, 'release-runbooks');
  const file = join(sourceRepo, 'skills', 'handover', 'SKILL.md');
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, '---\nname: 值班交接\ndescription: 值班换班前核对发布记录与待确认事项。\n---\n\n先核对工作线，再登记接班回执。');
  if (process.env.TYCHO_WIDE_STAGE === '1') {
    for (const [file, title, body] of [
      ['release-shifts', '发布窗口跨班次时的交接与例外处理', '交班前登记版本、仍待观察的指标与下一次核验时间。'],
      ['delivery-checks', '如何核对任务回执、冻结版本与交付产物', '打开任务的本轮回执，逐项核对已登记的文件。'],
      ['pending-notices', '通知送达待确认时的值班处理约定', '查看已有发送结果，将需要人工核实的事项交给接班人。'],
      ['project-access', '项目知识的维护范围与页面引用', '核对项目读取范围后，在手册中链接适用的页面。'],
    ] as const) await storePage(shared + file + '.md', title, body, 'on_demand');
    for (const [slug, name, description] of [
      ['release', '发布窗口核对', '核实候选版本、上线时间与回退责任人。'],
      ['evidence', '交付物核验', '对照任务轮次逐项检查报告、截图与版本摘要。'],
      ['calendar', '值班日历', '按工作日整理班次、预约唤醒与交接时间。'],
      ['audit', '变更审计', '沿提交记录定位一次变更的范围及维护者。'],
      ['assets', '产物整理', '按项目整理长期保留的文件与临时验收材料。'],
      ['alert', '待确认通知', '汇总发送结果待核实的通知与最近联系记录。'],
      ['rollback', '回退记录', '记录生效版本、回退原因与进一步观察的条件。'],
    ] as const) {
      const skillFile = join(sourceRepo, 'skills', slug, 'SKILL.md');
      mkdirSync(dirname(skillFile), { recursive: true });
      writeFileSync(skillFile, `---\nname: ${name}\ndescription: ${description}\n---\n\n${description}\n`);
    }
  }
  for (const args of [['init', '-b', 'main'], ['add', '.'], ['-c', 'user.name=Stage', '-c', 'user.email=stage@example.org', 'commit', '-m', 'Add duty handover']]) {
    execFileSync('git', ['-C', sourceRepo, ...args], {stdio: 'pipe'});
  }
  const { sync } = await ledger.skillSources.createSource({name:'交付与值班手册', remote_url: sourceRepo, subpath: 'skills'}, actor);
  if (!sync || sync.error) throw new Error(sync?.error ?? '技能源未同步');
}
