// Guard the binary handoff across the router, retention sweep and a separate node's snapshot.
import './guard.ts';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, linkSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createInterface } from 'node:readline';
import { test, type TestContext } from 'node:test';
import type { ToolResult } from '../service/tool-schema.ts';
import type { Scope } from '../service/tools.ts';
import { pathToFileURL } from 'node:url';
import { MATERIALS_PLACEHOLDER } from '../shared/node-protocol.ts';
import { registrationDir } from '../service/releases.ts';
import { MAX_PROJECT_FILE_BYTES, projectFilePath, projectFilesDir, writeProjectFileBytes } from '../service/project-files.ts';
import { consoleApp, TOOL_TOKEN } from './console-helpers.ts';
import { fixture, USER, writeTokenFile, type Fixture } from './helpers.ts';
import { bench, FAKE, until, workerAdapter } from './node-run-fixture.ts';

const zip = Buffer.from('UEsDBBQAAAAAAAAAIQBs6hL5BQAAAAUAAAAIAAAAZGF0YS5iaW4A/4AAAFBLAQIUAxQAAAAAAAAAIQBs6hL5BQAAAAUAAAAIAAAAAAAAAAAAAACAAQAAAABkYXRhLmJpblBLBQYAAAAAAQABADYAAAArAAAAAAA=', 'base64');
const second = Buffer.from('UEsDBBQAAAAAAAAAIQC1ijrgBgAAAAYAAAAIAAAAZGF0YS5iaW4A/4ABAAFQSwECFAMUAAAAAAAAACEAtYo64AYAAAAGAAAACAAAAAAAAAAAAAAAgAEAAAAAZGF0YS5iaW5QSwUGAAAAAAEAAQA2AAAALAAAAAAA', 'base64');
const third = Buffer.from('UEsDBBQAAAAAAAAAIQDGXFKVBwAAAAcAAAAIAAAAZGF0YS5iaW4A/4ACAAECUEsBAhQDFAAAAAAAAAAhAMZcUpUHAAAABwAAAAgAAAAAAAAAAAAAAIABAAAAAGRhdGEuYmluUEsFBgAAAAABAAEANgAAAC0AAAAAAA==', 'base64');
const digest = (body: Buffer) => ({ bytes: body.length, sha256: createHash('sha256').update(body).digest('hex') });

function register(f: Fixture, runId: string, entries: Record<string, Buffer>) {
  const files = Object.entries(entries).map(([name, body]) => ({ name, ...digest(body) }));
  const registration_id = f.ledger.registerArtifacts(runId, files);
  return files.map(file => {
    const path = join(registrationDir(f.dir, runId, registration_id), file.name);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, entries[file.name]!);
    return { path, source: { task_id: f.run(runId).task_id, run_id: runId, registration_id, ...file } };
  });
}

async function router(t: TestContext, f: Fixture) {
  const app = await consoleApp(t, { f, dataDir: f.dir });
  app.state.current = f.ledger.receiveMessage({ projectId: f.projectId, actor: 'console', channel: 'console', externalId: 'import', text: '转存' }).id;
  const child = spawn(process.execPath, [join(import.meta.dirname, '../service/tools-proxy.ts')], {
    env: { TYCHO_TOOLS_URL: app.url, TYCHO_TOOLS_TOKEN: TOOL_TOKEN },
  });
  t.after(() => { child.kill(); });
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  let id = 0;
  async function request(method: string, params: unknown) {
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: ++id, method, params }) + '\n');
    const answer = JSON.parse((await lines.next()).value!);
    assert.equal(answer.id, id);
    return answer.result;
  }
  async function call(name: string, args: unknown) {
    const result = await request('tools/call', { name, arguments: args });
    const text = result.content[0].text;
    assert.ok(!result.isError, text);
    return text;
  }
  return { app, request, call };
}

// Hash the snapshot inside the Worker child, independently of the Host and node inventory.
const reader = `
  import { createHash } from 'node:crypto';
  import { readFileSync, readdirSync } from 'node:fs';
  import { join } from 'node:path';
  const files = join(process.argv[1], 'project-files');
  const sums = readdirSync(files).map(name => {
    const data = readFileSync(join(files, name));
    return { name, bytes: data.length, sha256: createHash('sha256').update(data).digest('hex') };
  });
  process.env.TYCHO_FAKE_RECEIPT = JSON.stringify({ summary: JSON.stringify(sums) });
  await import(process.argv[2]);`;

test('earlier ZIPs on an abandoned task reach a new node after release expiry', async t => {
  const f = fixture(t);
  const task = f.queuedTask();
  const inputs: ReturnType<typeof register> = [];
  const rounds: Record<string, Buffer>[] = [{ 'a/sample.zip': zip, '乙/sample.zip': second }, { 'a/sample.zip': third }, {}];
  for (const entries of rounds) {
    if (inputs.length) f.ledger.reworkTask(task.id, '再做一次', f.task(task.id).revision, USER);
    const run = f.ledger.createRun(task.id, { ...f.login, expectedRevision: f.task(task.id).revision }, USER);
    f.ledger.markRunRunning(run.id);
    f.ledger.settleRun(run.id, 0, { status: 'done', summary: '完成' });
    inputs.push(...register(f, run.id, entries));
  }
  f.ledger.abandonTask(task.id, '结束', USER);
  f.ledger.deleteMachine(f.login.machine.id, USER, { confirmed: true });
  f.ledger.setProjectName(f.projectId, '历史文件', USER);
  f.ledger.close();
  await t.test('reopen the ledger and dispatch through file_ids', async t => {
    const adapter = workerAdapter({});
    adapter.launch = () => ({ argv: [process.execPath, '--input-type=module', '-e', reader, MATERIALS_PLACEHOLDER, pathToFileURL(FAKE).href], env: {} });
    const b = await bench(t, {}, { dataDir: f.dir, adapters: { claude: adapter } }, { hold: true });
    const ledger = b.host.ledger;
    writeTokenFile(f.dir, 't1', 'token-t1');
    const { app, call, request } = await router(t, { ...f, ledger });
    const list = await request('tools/list', {});
    assert.ok(list.tools.find((tool: { name: string }) => tool.name === 'write_project_file').inputSchema.properties.from_artifact);
    assert.match(await call('list_tasks', { states: ['abandoned'] }), new RegExp(task.id));
    const detail = JSON.parse(await call('get_task', { task_id: task.id }));
    assert.equal(detail.task.state, 'abandoned');
    assert.equal(detail.runs.length, 3);
    const ids: string[] = [];
    for (const { source } of inputs) {
      const run = detail.runs.find((r: { id: string }) => r.id === source.run_id);
      assert.notEqual(run.id, detail.runs.at(-1).id);
      const reg = JSON.parse(run.artifacts_json).registration;
      const file = reg.files.find((v: { name: string }) => v.name === source.name);
      const from_artifact = { task_id: detail.task.id, run_id: run.id, registration_id: reg.id, ...file };
      assert.deepEqual(from_artifact, source);
      const saved = JSON.parse(await call('write_project_file', { from_artifact }));
      assert.deepEqual(saved.source, source);
      assert.equal(saved.file.previewable, false);
      const id = saved.file.id;
      ids.push(id);
      const row = ledger.getProjectFile(f.projectId, id)!;
      assert.deepEqual([row.origin, row.retention, row.size, row.sha256], ['worker', 'project', source.bytes, source.sha256]);
      assert.deepEqual([saved.bytes, saved.sha256], [source.bytes, source.sha256]);
      assert.deepEqual(digest(readFileSync(projectFilePath(f.dir, f.projectId, id))), { bytes: source.bytes, sha256: source.sha256 });
    }
    assert.equal(new Set(ids).size, 3);
    const changes = ledger.listChanges({ taskId: task.id }).filter(c => c.action === 'project_file.import');
    assert.equal(changes.length, 3);
    assert.ok(changes.every(c => c.tool_call_id && ids.includes(JSON.parse(c.detail_json!).file_id)));
    assert.equal(ledger.getTask(task.id).state, 'abandoned');
    ledger.dropDueReleases(new Date(Date.now() + 9 * 86400000));
    app.accept.sweep();
    assert.ok(inputs.every(i => !existsSync(i.path)));
    const created = await call('create_task', { title: '核验', goal: '核验文件', acceptance: '摘要一致', file_ids: ids });
    const next = created.match(/任务已创建并排队：([A-Z0-9]+)/)![1]!;
    const received = await until(() => ledger.listRunsMeta(next).find(r => r.state === 'ended'), '接收端结算');
    assert.equal(received.exit_kind, 'completed');
    assert.equal(received.machine_id, b.machine.id);
    const sums = JSON.parse(JSON.parse(received.receipt_json!).summary);
    const snapshot = ledger.readRunSnapshot(ledger.getRun(received.id));
    assert.equal(sums.length, 3);
    for (const [index, id] of ids.entries()) {
      const file = snapshot.project_files!.find(file => file.id === id)!;
      const { bytes, sha256 } = inputs[index]!.source;
      const name = file.path.slice('project-files/'.length);
      assert.deepEqual(sums.find((s: { name: string }) => s.name === name), { name, bytes, sha256 });
    }
  });
});

async function setup(t: TestContext, fail?: 'before' | 'after') {
  const inject = (phase: string, actions: string[]) => {
    if (phase === fail && actions.includes('project_file.import')) throw new Error('commit fault');
  };
  const f = fixture(t, { testHooks: {
    beforeCommit: actions => inject('before', actions),
    afterCommit: actions => inject('after', actions),
  } });
  const { task, run } = f.runningRun();
  f.ledger.settleRun(run.id, 0, { status: 'done', summary: '完成' });
  f.ledger.abandonTask(task.id, '结束', USER);
  const item = register(f, run.id, { 'a/file.zip': zip })[0]!;
  const app = await consoleApp(t, { f });
  const here = { projectId: f.projectId };
  const call = (name: string, args: unknown, scope: Scope = here) =>
    app.tools.call(name, args, { actor: 'router' }, scope);
  const save = (patch: object = {}) => call('write_project_file', { from_artifact: { ...item.source, ...patch } });
  return { f, app, call, save, ...item };
}

async function refused(result: Promise<ToolResult>, pattern: RegExp) {
  const answer = await result;
  assert.equal(answer.isError, true);
  assert.match(answer.content[0]!.text, pattern);
  return answer.content[0]!.text;
}

test('import rechecks project, lead, origin, exact current registration and adopted success', async t => {
  const { f, call, save, source, app } = await setup(t);
  const projectId = f.projectId;
  const args = { from_artifact: source };
  const other = f.ledger.createProject({ name: '另一个' }, USER);
  const leadId = f.ledger.createLead(projectId, { name: '其他分管' }, USER).id;
  await refused(call('write_project_file', args, { projectId, leadId }), /分管/);
  await refused(call('write_project_file', args, { projectId, origin: 'external' }), /只读/);
  assert.ok(!app.tools.namesFor({ projectId, origin: 'external' }).includes('write_project_file'));
  await refused(call('write_project_file', args, { projectId, origin: 'internal', eventConstraints: ['read_query'] }), /约束/);
  await refused(call('write_project_file', { ...args, name: 'x', content: 'x' }), /只能传/);
  await refused(call('write_project_file', { ...args, project_id: other }), /未知参数/);
  await refused(call('write_project_file', { from_artifact: {} }), /缺少/);
  const foreign = f.ledger.createTask({ projectId: other, title: '其他', goal: '核验' }, USER);
  const foreignError = await refused(save({ task_id: foreign.id }), /任务不存在/);
  assert.equal(foreignError.replace(foreign.id, 'absent'), await refused(save({ task_id: 'absent' }), /任务不存在/));
  await refused(call('write_project_file', args, { projectId: other }), /任务不存在/);
  await refused(save({ task_id: f.newTask().id }), /没有这一轮/);
  const bad = f.runningRun().run;
  const [failed] = register(f, bad.id, { 'a/file.zip': zip });
  await refused(save(failed!.source), /成功结算/);
  f.ledger.settleRun(bad.id, 1, { status: 'failed', summary: '失败' });
  await refused(save(failed!.source), /成功结算/);
  await refused(save({ name: 'file.zip' }), /完整路径/);
  await refused(save({ bytes: source.bytes + 1 }), /字节数/);
  await refused(save({ sha256: 'a'.repeat(64) }), /SHA-256/);
  for (const name of ['../file.zip', '/file.zip', 'a//file.zip', 'a\\file.zip', 'a/NUL.zip', 'a/\u200bfile.zip']) {
    await refused(save({ name }), /路径/);
  }
  register(f, source.run_id, { 'a/file.zip': zip });
  await refused(save(), /登记已更换/);
  await refused(save({ name: 'x.png', bytes: 10 * 1024 * 1024 + 1 }), /图片/);
  assert.equal(f.count('project_file'), 0);
});

test('missing files, wrong size, same-size corruption and links cannot supply bytes', async t => {
  const { f, path, save } = await setup(t);
  rmSync(path);
  await refused(save(), /缺失/);
  writeFileSync(path, second);
  await refused(save(), /字节数/);
  writeFileSync(path, Buffer.alloc(zip.length));
  await refused(save(), /SHA-256/);
  writeFileSync(path, zip);
  const alias = join(f.dir, 'alias');
  linkSync(path, alias);
  await refused(save(), /不安全/);
  rmSync(alias);
  if (process.platform !== 'win32') {
    renameSync(path, alias);
    symlinkSync(alias, path);
    await refused(save(), /不安全/);
    rmSync(path);
    renameSync(alias, path);
  }
  for (const dir of [dirname(path), dirname(dirname(path)), dirname(dirname(dirname(path))), join(f.dir, 'releases')]) {
    renameSync(dir, alias);
    symlinkSync(alias, dir, 'junction');
    await refused(save(), /不安全/);
    rmSync(dir);
    renameSync(alias, dir);
  }
  mkdirSync(alias);
  symlinkSync(alias, join(f.dir, 'projects'), 'junction');
  await refused(save(), /不安全/);
  assert.deepEqual(readdirSync(alias), []);
  assert.equal(f.count('project_file'), 0);
});

test('concurrent tool retries reuse one audited copy, never an unrelated or stale file', async t => {
  const { f, app, call, source, save } = await setup(t);
  const projectId = f.projectId;
  const old = writeProjectFileBytes(f.dir, projectId, 'old', second);
  f.ledger.createProjectFile({ id: 'old', projectId, name: 'file.zip', mime: 'application/zip', ...old, kind: 'upload', origin: 'owner' });
  app.state.current = f.ledger.receiveMessage({ projectId, channel: 'console', externalId: 'retry', actor: 'console', text: '转存' }).id;
  const results = await Promise.all(Array.from({ length: 6 }, async () => {
    const response = await app.post('/tools/call', { name: 'write_project_file', arguments: { from_artifact: source } }, { Authorization: 'Bearer ' + TOOL_TOKEN });
    const answer = await response.json() as ToolResult;
    return JSON.parse(answer.content[0]!.text).file.id as string;
  }));
  const id = results[0]!;
  assert.equal(new Set(results).size, 1);
  assert.notEqual(id, 'old');
  assert.equal(f.count('project_file'), 2);
  assert.equal(f.ledger.listChanges({ taskId: source.task_id }).filter(c => c.action === 'project_file.import').length, 1);
  const other = f.ledger.createProject({ name: '另一个' }, USER);
  const attach = { title: '用文件', goal: '验证', file_ids: [id] };
  await refused(call('create_task', attach, { projectId: other }), /没有这个文件/);
  const dest = projectFilePath(f.dir, projectId, id);
  writeFileSync(dest, Buffer.alloc(zip.length));
  await refused(save(), /失效/);
  await refused(call('create_task', attach), /内容不符/);
  assert.deepEqual(readFileSync(dest), Buffer.alloc(zip.length));
  rmSync(dest);
  await refused(save(), /失效/);
  f.ledger.deleteProjectFile(projectId, id);
  await refused(save(), /失效/);
  assert.throws(() => writeProjectFileBytes(f.dir, projectId, 'old', zip, 'create'));
  assert.deepEqual(readFileSync(projectFilePath(f.dir, projectId, 'old')), second);
});

test('rollback removes only new bytes and a lost acknowledgement leaves a valid retry', async t => {
  for (const phase of ['before', 'after'] as const) {
    const { f, save } = await setup(t, phase);
    await assert.rejects(save(), /commit fault/);
    const files = f.ledger.listProjectFiles(f.projectId);
    assert.equal(files.length, phase === 'before' ? 0 : 1);
    assert.deepEqual(readdirSync(projectFilesDir(f.dir, f.projectId)), files.map(r => r.id));
    if (phase === 'after') assert.equal(JSON.parse((await save()).content[0]!.text).file.id, files[0]!.id);
  }
});

test('a competing release mark cannot interleave with the project file commit', async t => {
  let locked = false;
  const f: Fixture = fixture(t, { testHooks: {
    beforeCommit(actions) {
      if (!actions.includes('project_file.import')) return;
      const sweeper = new DatabaseSync(f.path);
      try {
        assert.throws(() => sweeper.exec('BEGIN IMMEDIATE'), /locked/);
        locked = true;
      } finally { sweeper.close(); }
    },
  } });
  const { task, run } = f.runningRun();
  f.ledger.settleRun(run.id, 0, { status: 'done', summary: '完成' });
  f.ledger.abandonTask(task.id, '结束', USER);
  const { source } = register(f, run.id, { 'file.zip': zip })[0]!;
  const { tools } = await consoleApp(t, { f });
  const save = () => tools.call('write_project_file', { from_artifact: source }, { actor: 'router' }, { projectId: f.projectId });
  assert.ok(!(await save()).isError);
  assert.ok(locked);
  f.ledger.dropDueReleases(new Date(Date.now() + 9 * 86400000));
  await refused(save(), /清退/);
  assert.equal(f.count('project_file'), 1);
});

test('a sweep winning before import or retry vetoes the read even with bytes still present', async t => {
  const { f, save, path } = await setup(t);
  f.ledger.dropDueReleases(new Date(Date.now() + 9 * 86400000));
  assert.ok(existsSync(path));
  await refused(save(), /清退/);
  assert.equal(f.count('project_file'), 0);
});

test('project retention and dispatch have independent inclusive byte and count ceilings', async t => {
  const { f, source, save, call } = await setup(t);
  const mb = 1024 * 1024;
  const items = register(f, source.run_id, {
    'max.zip': Buffer.alloc(MAX_PROJECT_FILE_BYTES), 'dispatch.zip': Buffer.alloc(10 * mb),
    'large.zip': Buffer.alloc(MAX_PROJECT_FILE_BYTES + 1), 'tiny.zip': Buffer.alloc(1),
  });
  const [max, exact, large, tiny] = items;
  await refused(save(large!.source), /15 MiB/);
  const attach = (file_ids: string[]) => call('create_task', { title: '限额', goal: '验证', file_ids });
  const id = async (item: typeof items[number]) => JSON.parse((await save(item.source)).content[0]!.text).file.id as string;
  await refused(attach([await id(max!)]), /10 MiB/);
  const ten = await id(exact!);
  assert.ok(!(await attach([ten])).isError);
  await refused(attach([ten, await id(tiny!)]), /10 MiB/);
  const many = register(f, source.run_id, Object.fromEntries(Array.from({ length: 21 }, (_, i) => [i + '.zip', zip])));
  const ids = await Promise.all(many.map(id));
  assert.ok(!(await attach(ids.slice(0, 20))).isError);
  await refused(attach(ids), /20 个/);
});
