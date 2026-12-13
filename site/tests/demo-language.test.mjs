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
