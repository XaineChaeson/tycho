// A catalogue page must preserve missing and historical deliveries without fetching, recovering or changing any of them.
import './guard.ts';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { FINAL_MESSAGE_REF } from '../shared/report.ts';
import { writeProjectFileBytes } from '../service/project-files.ts';
import { registrationDir } from '../service/releases.ts';
import { consoleApp } from './console-helpers.ts';
import { DONE, tune, USER } from './helpers.ts';

test('catalogue GET preserves all three sources, reports local presence and never contacts the node', async t => {
  let contacts = 0;
  const offline = async (): Promise<never> => { contacts++; throw new Error('offline'); };
  const app = await consoleApp(t, { runner: { fetchArtifacts: offline, readReportFile: offline, recoverRunReport: offline } });
  const { f } = app, { projectId, ledger } = f;
  tune(ledger, 'retention.ephemeralFileDays', 3);
  const missing = ledger.createProjectFile({ projectId, kind: 'doc', origin: 'worker', name: 'missing.md',
    mime: 'text/markdown', size: 10, sha256: '0'.repeat(64), retention: 'temporary' });
  f.force('UPDATE project_file SET created_at=?, updated_at=? WHERE id=?',
    '2026-10-01T00:00:00.000Z', '2026-10-03T00:00:00.000Z', missing.id);
  const bytes = Buffer.from('<b>hello</b>');
  const html = ledger.createProjectFile({ id: 'html', projectId, name: 'chart.html', kind: 'artifact', origin: 'router', summary: '供当班巡检使用',
    retention: 'project', mime: 'text/html', ...writeProjectFileBytes(f.dir, projectId, 'html', bytes) });
  const other = ledger.createProject({ name: '另一个项目' }, USER);
  ledger.createProjectFile({ projectId: other, kind: 'upload', origin: 'owner', name: 'private.txt',
    mime: 'text/plain', size: 1, sha256: '1'.repeat(64) });
  const { task, run } = f.runningRun();
  ledger.settleRun(run.id, 0, { ...DONE, artifacts: [{kind: 'report', ref: FINAL_MESSAGE_REF}, {kind: 'file', ref: '尚未取回.txt'}] },
    { finalReply: 'BODY_ONLY_IN_REPORT' });
  ledger.noteArtifactsProblem(run.id, '节点离线');
  const saved = f.runningRun().run;
  const localName = '设计/a & b.txt';
  ledger.settleRun(saved.id, 0, { ...DONE, artifacts: [
    {kind: 'file', ref: '../artifacts/' + localName}, {kind: 'file', ref: 'later.txt'},
  ] });
  const url = '/api/projects/' + projectId + '/file-catalog';
  const pending = await (await app.get(url)).json() as {items: {name: string; id: string}[]};
  const pendingId = pending.items.find(item => item.name === localName)?.id;
  assert.ok(pendingId);
  const dir = registrationDir(f.dir, saved.id, 'reg');
  mkdirSync(join(dir, '设计'), { recursive: true });
  writeFileSync(join(dir, localName), bytes);
  ledger.registerArtifacts(saved.id, [localName, 'missing.txt'].map(name => ({
    name, bytes: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex'),
  })), 'reg');
  const before = f.dump();
  const response = await app.get(url);
  assert.equal(response.status, 200);
  const page = await response.json() as {items: Record<string, any>[]; next_cursor: string | null};
  assert.equal(page.next_cursor, null);
  const pagedIds: string[] = [];
  let cursor: string | null = null;
  do {
    const params = new URLSearchParams({ limit: '1' });
    if (cursor) params.set('cursor', cursor);
    const next = await (await app.get(url + '?' + params)).json() as typeof page;
    pagedIds.push(...next.items.map(item => item.id));
    assert.ok(pagedIds.length <= page.items.length);
    cursor = next.next_cursor;
  } while (cursor);
  assert.deepEqual(pagedIds, page.items.map(item => item.id));
  assert.doesNotMatch(JSON.stringify(page), /BODY_ONLY_IN_REPORT|private\.txt/);
  const item = (name: string) => { const row = page.items.find(i => i.name === name); assert.ok(row, name); return row; };
  assert.equal(item(missing.name).availability, 'missing');
  assert.equal(item(missing.name).is_ephemeral, true);
  assert.equal(item(missing.name).retention, 'temporary');
  assert.equal(item(missing.name).expires_at, '2026-10-06T00:00:00.000Z');
  assert.equal(item(html.name).expires_at, null);
  assert.equal(item(html.name).raw_url, '/api/projects/' + projectId + '/files/html/raw');
  assert.equal(item(html.name).preview_url, '/api/projects/' + projectId + '/files/html/preview');
  assert.equal(item('尚未取回.txt').availability, 'not_retrieved');
  const local = item(localName);
  assert.equal(local.id, pendingId);
  assert.equal(page.items.filter(i => i.name === localName).length, 1);
  assert.equal(item('later.txt').availability, 'not_retrieved');
  assert.equal(local.run_id, saved.id);
  assert.equal(local.availability, 'local');
  assert.equal(item('missing.txt').availability, 'missing');
  const report = page.items.find(i => i.ref === FINAL_MESSAGE_REF)!;
  assert.deepEqual([report.task_id, report.task_title, report.task_revision, report.run_id], [task.id, task.title, run.task_revision, run.id]);
  assert.equal(report.report_url, '/api/runs/' + run.id + '/report?ref=' + encodeURIComponent(FINAL_MESSAGE_REF));
  for (const [kind, expected] of [['ephemeral', missing.name], ['doc', missing.name]] as const) {
    const filtered = await (await app.get(url + '?kind=' + kind)).json() as typeof page;
    assert.deepEqual(filtered.items.map(i => i.name), [expected]);
  }
  const search = await (await app.get(url + '?q=MISSing&limit=1')).json() as { items: {name: string}[]; total: number; next_cursor: string };
  assert.equal(search.total, 2);
  assert.equal(search.items.length, 1);
  assert.ok(search.next_cursor);
  const second = await (await app.get(url + '?q=MISSing&limit=1&cursor=' + search.next_cursor)).json() as typeof search;
  assert.deepEqual([...search.items, ...second.items].map(file => file.name).sort(), ['missing.md', 'missing.txt']);
  assert.equal((await app.get(url + '?q=other&cursor=' + search.next_cursor)).status, 400);
  const persistent = await (await app.get(url + '?q=missing&category=all')).json() as { total: number; counts: Record<string, number>; items: { name: string }[] };
  assert.equal(persistent.total, 1);
  assert.deepEqual(persistent.items.map(i => i.name), ['missing.txt']);
  assert.equal(persistent.counts.ephemeral, 1);
  const summary = await (await app.get(url + '?q=' + encodeURIComponent('当班巡检'))).json() as typeof search;
  assert.equal(summary.total, 1);
  assert.equal(summary.items[0]!.name, html.name);

  assert.deepEqual(f.dump(), before);
  assert.equal(contacts, 0);
  assert.equal(await (await app.get(local.raw_url)).text(), bytes.toString());
  assert.equal((await (await app.get(report.report_url)).json() as {text: string}).text, 'BODY_ONLY_IN_REPORT');
});

test('keyset pages preserve same-name deliveries across revisions and tasks even at equal timestamps', async t => {
  const app = await consoleApp(t), { f } = app;
  const { task, run } = f.runningRun();
  const register = (id: string) => {
    f.ledger.settleRun(id, 0, { ...DONE, artifacts: [] });
    f.ledger.registerArtifacts(id, ['same.txt', 'other.txt'].map(name => ({name, bytes: 1, sha256: '1'.repeat(64)})));
  };
  register(run.id);
  f.ledger.updateTask(task.id, { goal: '第二版', requeue: true }, USER);
  const revised = f.ledger.createRun(task.id, { ...f.login, expectedRevision: f.task(task.id).revision }, USER);
  f.ledger.markRunRunning(revised.id);
  register(revised.id);
  register(f.runningRun().run.id);
  f.force("UPDATE run SET created_at=?, ended_at=?, artifacts_json=json_set(artifacts_json, '$.registration.at', ?)",
    ...Array.from({length: 3}, () => '2026-11-01T00:00:00.000Z'));
  const url = '/api/projects/' + f.projectId + '/file-catalog';
  const page = async (params: URLSearchParams) => {
    const response = await app.get(url + '?' + params);
    assert.equal(response.status, 200);
    return response.json() as Promise<{items: {id: string; name: string; task_id: string; task_revision: number}[]; next_cursor: string | null}>;
  };
  const all = (await page(new URLSearchParams())).items;
  assert.equal(all.length, 6);
  assert.equal(new Set(all.map(i => i.id)).size, 6);
  assert.equal(new Set(all.filter(i => i.name === 'same.txt').map(i => i.task_id + '/' + i.task_revision)).size, 3);
  const seen = [];
  let cursor: string | null = null;
  do {
    const params = new URLSearchParams({ limit: '1' });
    if (cursor) params.set('cursor', cursor);
    const next = await page(params);
    assert.deepEqual(await page(params), next);
    seen.push(...next.items);
    assert.ok(seen.length <= all.length);
    cursor = next.next_cursor;
  } while (cursor);
  assert.deepEqual(seen, all);
  for (const query of ['?cursor=invalid', '?limit=0', '?kind=unknown']) assert.equal((await app.get(url + query)).status, 400);
});
