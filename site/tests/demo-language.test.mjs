// Both language entries must load their own ledger capture before the real Console starts.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';

for (const [lang, title, personal] of [['en', 'Cap webhook retry backoff', 'Daily companion'], ['zh', '修复 webhooks/retry.ts 指数退避抖动上限', '养生小天才']]) {
  test(`the ${lang} demo captures localized task and agent names`, async () => {
    const root = new URL('../dist/demo/', import.meta.url);
    const { seedMap } = JSON.parse(await readFile(new URL(`scene-${lang}.json`, root), 'utf8'));
    const tasks = seedMap['/api/tasks?top=1'];
    const worker = Object.entries(seedMap).find(([path]) => /^\/api\/tasks\/[^/]+\/chat-model$/.test(path))?.[1];
    assert.ok(worker?.groups[0].models.length >= 2);
    assert.ok(worker.groups[0].models.every(model => model.efforts.length > 1));
    assert.deepEqual(worker.requested, {});
    assert.equal(worker.selection, null);
    assert.ok([...tasks.tasks, ...tasks.children].some(task => task.title === title));
    assert.ok(seedMap['/api/projects'].projects.some(project => project.name === personal));
    for (const vault of seedMap['/api/wiki'].vaults) assert.ok(seedMap[`/api/wiki/vaults/${vault.id}/tree`]);
  });
}
