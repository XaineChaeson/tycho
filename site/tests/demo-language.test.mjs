// Both language entries must load their own ledger capture for the release being documented.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { checkDemoVersion } from '../scripts/contracts.mjs';

for (const [lang, title, personal] of [['en', 'Cap webhook retry backoff', 'Daily companion'], ['zh', '修复 webhooks/retry.ts 指数退避抖动上限', '养生小天才']]) {
  test(`the ${lang} demo captures localized task and agent names`, async () => {
    const root = new URL('../dist/demo/', import.meta.url);
    const { seedMap } = JSON.parse(await readFile(new URL(`scene-${lang}.json`, root), 'utf8'));
    checkDemoVersion(seedMap);
    const tasks = seedMap['/api/tasks?top=1'];
    const worker = Object.entries(seedMap).find(([path]) => /^\/api\/tasks\/[^/]+\/chat-model$/.test(path))?.[1];
    assert.ok(worker?.groups[0].models.length >= 30);
    assert.ok(worker.groups[0].models.every(model => model.efforts.length > 1));
    assert.ok(worker.groups[0].models.some(model => model.requiresEffort));
    assert.deepEqual(worker.requested, {});
    assert.equal(worker.selection, null);
    assert.ok([...tasks.tasks, ...tasks.children].some(task => task.title === title));
    const full = seedMap['/api/projects'].projects;
    const report = id => seedMap['/api/machines'].machines.find(m => m.id === id).node.executors;
    const member = id => report(id).executors.find(e => e.executor === 'claude');
    assert.equal(report('linux-gpu-01').fresh, true);
    assert.ok(member('linux-gpu-01').subscription_id);
    assert.equal(member('linux-gpu-01').subscription_id, full.find(p => p.name === 'cluster').router.account);
    assert.equal(report('macbook-pro').fresh, true);
    assert.equal(member('macbook-pro').logged_in, true);
    assert.equal(member('macbook-pro').subscription_id, undefined);
    const topology = Object.values(seedMap).find(page => page?.page_id === 'env/workstation-topology');
    assert.match(topology.body, lang === 'en' ? /tap the machine name.*priority.*unsaved changes/i : /点机名.*优先级.*未保存更改/);
    assert.match(topology.body, lang === 'en' ? /Cancel Follow-up Authorization.*installation continues.*confirmed failure/ : /取消后续授权.*安装仍会继续.*确认失败/);
    assert.match(topology.body, lang === 'en' ? /standalone managed account.*no local sign-in/i : /独立托管账号.*无需逐机登录/);
    assert.match(topology.body, lang === 'en' ? /long machine names.*priority number.*new registration/ : /长机名.*按编号.*换了登记/);
    assert.match(topology.body, lang === 'en' ? /Tab.*installation button/i : /Tab.*安装按钮/);
    assert.match(topology.body, lang === 'en' ? /Execution placement.*field name/i : /运行位置.*字段名/);
    assert.ok(topology.body.includes(lang === 'en' ? 'View this result' : '查看本次结果'));
    assert.ok(topology.body.includes(lang === 'en' ? 'View failed installation' : '查看安装失败的机器'));
    const ty = full.find(p => p.name === 'ty');
    const managed = ty.router_candidates.find(c => c.name === 'Demo Codex');
    assert.deepEqual(managed.machine_refs, []);
    assert.ok(!managed.subscription);
    assert.deepEqual(ty.router_inheritance.lead, {source:'project', account:managed.id, tier:'standard'});
    const frontend = seedMap[`/api/projects/${ty.id}/leads`].leads.find(lead => lead.name === (lang === 'en' ? 'Frontend' : '前端架构'));
    assert.equal(frontend.router_account, null);
    assert.deepEqual(frontend.placement_machines, ['linux-gpu-01']);
    const rail = seedMap['/api/projects?view=sidebar'].projects;
    assert.ok(full.some(project => project.name === personal));
    assert.deepEqual(rail.map(p => p.id), full.map(p => p.id));
    for (const [i, row] of rail.entries()) {
      assert.ok('router_candidates' in full[i] && !('router_candidates' in row));
      for (const [key, value] of Object.entries(row)) assert.deepEqual(full[i][key], value, key);
    }
    for (const project of full) {
      const team = seedMap[`/api/projects/${project.id}/leads`];
      const settings = seedMap[`/api/projects/${project.id}/leads?include_retired=1`];
      const current = settings.leads.filter(lead => lead.state !== 'retired');
      assert.deepEqual(current.map(lead => lead.id), team.leads.map(lead => lead.id));
      for (const [i, lead] of current.entries()) {
        assert.equal(lead.name, team.leads[i].name);
        assert.deepEqual(lead.effective_grants, team.leads[i].effective_grants);
      }
      assert.equal(team.leads.length === 0, project.name === personal);
      for (const member of [team.root, ...team.leads]) {
        assert.ok(Number.isInteger(member.active_tasks));
        assert.ok(Array.isArray(member.effective_grants));
        assert.ok(!('grants_override_json' in member));
      }
    }
    // Switching to the default vault used to leave the offline reader without a page index.
    for (const vault of seedMap['/api/wiki'].vaults) {
      const path = '/api/wiki/vaults/' + encodeURIComponent(vault.id);
      assert.ok(seedMap[path + '/tree']);
      const index = seedMap[path + '/pages'];
      assert.ok(index, vault.name);
      for (const page of index.pages) assert.ok(seedMap[path + '/page?page_id=' + encodeURIComponent(page.page_id)]);
    }
  });
}
