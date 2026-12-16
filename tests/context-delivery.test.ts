// Prevent rebroadcast of a deferred catalog, stale pages and silent withdrawals.
import './guard.ts';
import { snapshotFiles, type Snapshot } from '../runner/snapshot.ts';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { ContextRow } from '../service/messages.ts';
import { catalogMemory, catalogPage, fitCatalog, planCatalog, catalogVersion } from '../service/catalog-delivery.ts';
import { workerMaterial } from '../service/worker-material.ts';
import type { Ledger } from '../service/ledger.ts';
import { DEFAULT_WIKI_LIMITS } from '../service/wiki-limits.ts';

const skills = '[tycho 技能] 项目技能\n- 校验';
const catalog = Array.from({length: 320}, (_, i) => '- 第' + i + '页 [待复核] ' + '知识🙂'.repeat(30)).join('\n') + '\n\n' + skills;
const knowledge = { catalog, skills, resident: [], residentText: '' };
test('overflow keeps discovery, pages only this version and never claims full delivery', () => {
  const fit = fitCatalog(knowledge, 1024);
  assert.equal(fit.mode, 'partial');
  assert.ok(Buffer.byteLength(fit.text) <= 1024 && fit.text.includes(skills) && fit.text.includes('待复核'));
  let offset: number | null = 0, whole = '';
  while (offset !== null) {
    const page = catalogPage(catalog, catalogVersion(catalog), offset);
    whole += page.text;
    offset = page.next_offset;
  }
  assert.equal(whole, catalog);
  assert.throws(() => catalogPage('', catalogVersion(catalog), 0));
  assert.throws(() => catalogPage(catalog, catalogVersion(catalog), -1));
  assert.equal(fitCatalog(knowledge, 5).mode, 'none');
  assert.equal(planCatalog(knowledge, 500, undefined, fit).text, '');
  assert.match(planCatalog({...knowledge, catalog: ''}, 500, 'old').text, /清空/);
});

test('no Worker injection means an actual frozen project file', async () => {
  const ref = {page_id:'p', path:'projects/P/help.md', status:'active', loading:'on_demand', title:'帮助', summary:'摘要', commit_sha:'a'.repeat(40)};
  const ledger = { getMachine: () => null, applicableSkills: () => [], wiki: { ensureDefaultVault() {}, projectVaultGrants: () => [
    {id:'v', name:'库', effective_commit:ref.commit_sha, effective_path_prefixes:['projects/P/'], grant:{}}
  ], pagesAtCommit: () => [ref], readPageForSession: () => ({...ref, body:'原文'}) } } as unknown as Ledger;
  for (const executor of ['dsh', 'codex']) {
    const material = await workerMaterial(ledger, { projectId:'P', projectName:'项目', machineId:'m', executor,
      managed:true, pathPrefixes:[] }, DEFAULT_WIKI_LIMITS, () => null);
    assert.equal(material.wiki?.files[0]?.text, '原文');
  }
});

test('late confirmations and replaced sessions cannot establish a baseline', () => {
  const context = { id:'c', session_ref:'s', launch_json:'{}' } as ContextRow;
  const memory = catalogMemory({ setContextCatalog: () => true }, () => 8192);
  const old = memory.plan(context, knowledge);
  const active = memory.plan(context, knowledge);
  memory.confirm(context, knowledge, old);
  assert.equal(context.launch_json, '{}');
  context.session_ref = 'other';
  memory.confirm(context, knowledge, active);
  assert.equal(context.launch_json, '{}');
  const current = memory.plan(context, knowledge);
  memory.confirm(context, knowledge, current);
  assert.equal(memory.plan(context, knowledge).text, '');
  const changed = { ...knowledge, catalog: catalog.replace('第7页', '新七').replace('第9页', '新九') };
  const delta = memory.plan(context, changed);
  assert.match(delta.text, /新七/);
  assert.match(delta.text, /新九/);
  assert.equal(delta.mode, 'partial');
  assert.ok(memory.plan({ ...context, id:'elsewhere' }, knowledge).text);
});

test('a folded Wiki charges the frozen index to the snapshot and leaves historical file lists unchanged', async () => {
  const ref = {page_id:'p', path:'projects/P/help.md', status:'active', loading:'on_demand', title:'帮助', summary:'摘要', commit_sha:'a'.repeat(40)};
  const ledger = { getMachine: () => null, applicableSkills: () => [], wiki: { ensureDefaultVault() {}, projectVaultGrants: () => [
    {id:'v', name:'库', effective_commit:ref.commit_sha, effective_path_prefixes:['projects/P/'], grant:{}}
  ], pagesAtCommit: () => [ref], readPageForSession: () => ({...ref, body:'原文'}) } } as unknown as Ledger;
  const base = {brief:'',history:[],tier:'standard',tier_value:{kind:'content',text:''},timeout_ms:1} as Snapshot;
  for (const snapshotBytes of [8, 1024]) {
    const { wiki } = await workerMaterial(ledger, {projectId:'P',projectName:'项目',machineId:'m',executor:'dsh',
      managed:true,pathPrefixes:[],preview:true}, {...DEFAULT_WIKI_LIMITS,briefBytes:1,snapshotBytes}, () => null);
    const files = snapshotFiles({...base,wiki}).filter(f => f.path.startsWith('wiki/'));
    const total = files.reduce((n,f) => n + Buffer.byteLength(f.text), 0);
    assert.ok(total <= snapshotBytes, String(total));
    assert.equal(wiki?.diagnostics?.snapshot_bytes, total);
    if (snapshotBytes === 1024) {
      const page = wiki!.files[0]!;
      assert.equal(JSON.parse(files.find(f => f.path === 'wiki/index.json')!.text)[0].path, page.path);
      const legacy = snapshotFiles({...base,wiki:{sections:'',files:[page],pins:[]}});
      assert.deepEqual(legacy.filter(f => f.path.startsWith('wiki/')).map(f => f.path), [page.path]);
    }
  }
});
