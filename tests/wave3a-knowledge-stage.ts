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
    '交班前核对本轮交付、待确认通知与回退记录。接班人从工作线继续跟进。\n\n## 每次交班\n\n1. 先核实上线窗口与负责人的可用时间。\n2. 把仍需人工核实的通知留在收件箱。\n3. 在工作线附上本轮核验记录。', 'resident');
  await storePage(`projects/${neighbour}/health.md`, '别处的私人笔记', '这份笔记只属于另一位智能体。', 'on_demand');
  await storePage(shared + 'release.md', '发布窗口与例外处理', '工作日发布前征得接班人确认。', 'on_demand');
  await storePage(shared + 'triage.md', '交付物核验步骤', '对照冻结的产物核验版本。', 'on_demand');
  const sourceRepo = join(dataDir, 'release-runbooks');
  const file = join(sourceRepo, 'skills', 'handover', 'SKILL.md');
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, '---\nname: 值班交接\ndescription: 值班换班前核对发布记录与待确认事项。\n---\n\n先核对工作线，再登记接班回执。');
  for (const args of [['init', '-b', 'main'], ['add', '.'], ['-c', 'user.name=Stage', '-c', 'user.email=stage@example.org', 'commit', '-m', 'Add duty handover']]) {
    execFileSync('git', ['-C', sourceRepo, ...args], {stdio: 'pipe'});
  }
  const { sync } = await ledger.skillSources.createSource({name:'交付与值班手册', remote_url: sourceRepo, subpath: 'skills'}, actor);
  if (!sync || sync.error) throw new Error(sync?.error ?? '技能源未同步');
}
