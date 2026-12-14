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
import { snapshotAttachments } from '../service/task-project-files.ts';
import { createAcceptor } from '../service/accept.ts';
import { ARTIFACTS_PLACEHOLDER, MATERIALS_PLACEHOLDER } from '../shared/node-protocol.ts';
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
      assert.equal(file.name, 'sample.zip');
      assert.equal(name, index === 0 ? file.name : `sample-${id}.zip`);
      assert.equal(file.sha256, sha256);
      assert.ok(snapshot.brief.includes(`file_id=${id}，SHA-256=${sha256}`));
      const info = JSON.parse(await call('read_project_file', { file_id: id }));
      assert.equal(info.sha256, sha256);
      assert.equal(info.readable_as_text, false);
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

test('MCP imports remain mandatory between queue admission and freezing, without blocking other tasks', async t => {
  const adapter = workerAdapter({});
  const produce = `
    import { mkdirSync, writeFileSync } from 'node:fs';
    import { join } from 'node:path';
    for (const dir of ['a','b','c','d','e','f']) {
      mkdirSync(join(process.argv[1], dir), { recursive: true });
      writeFileSync(join(process.argv[1], dir, 'same.zip'), Buffer.from('${zip.toString('base64')}', 'base64'));
    }
    await import(process.argv[2]);`;
  adapter.launch = () => ({ argv: [process.execPath, '--input-type=module', '-e', produce, ARTIFACTS_PLACEHOLDER, pathToFileURL(FAKE).href], env: {} });
  // Let the bench close SQLite before its own directory is removed on Windows.
  const b = await bench(t, {}, { adapters: { claude: adapter } }, { hold: true });
  const f = { ...fixture(t), dir: b.hostDataDir };
  f.ledger.close();
  const { ledger, runner, settings } = b.host;
  const { projectId, taskId } = b;
  ledger.queueTask(taskId, USER);
  const run = await until(() => ledger.listRunsMeta(taskId).find(r => r.state === 'ended'), '原件生成');
  assert.equal(run.exit_kind, 'completed');
  const accept = createAcceptor({ ledger, runner, dataDir: f.dir });
  const result = await accept.accept(taskId, '通过', USER, { withoutReview: true });
  assert.equal(result.problem, null);
  const { call } = await router(t, { ...f, projectId, ledger });
  const detail = JSON.parse(await call('get_task', { task_id: taskId }));
  const reg = JSON.parse(detail.runs[0].artifacts_json).registration;
  const ids: string[] = [];
  for (const dir of ['a','b','c','d','e','f']) {
    const name = dir + '/same.zip';
    const file = reg.files.find((item: { name: string }) => item.name === name);
    assert.deepEqual(file, { name, ...digest(zip) });
    const from_artifact = { task_id: taskId, run_id: run.id, registration_id: reg.id, ...file };
    ids.push(JSON.parse(await call('write_project_file', { from_artifact })).file.id);
  }
  const [a, missingRow, missingBytes, corrupt, changed, z] = ids as [string, string, string, string, string, string];
  const file = (id: string) => projectFilePath(f.dir, projectId, id);
  const create = async (file_ids: string[], scope?: string) =>
    (await call('create_task', { title: '收件', goal: '核对', acceptance: '收齐', file_ids, scope })).match(/任务已创建并排队：([A-Z0-9]+)/)![1]!;
  const ordinary = (body: Buffer) => {
    const row = ledger.createProjectFile({ projectId, name: 'same.zip', mime: 'application/octet-stream', size: body.length,
      sha256: digest(body).sha256, kind: 'upload', origin: 'owner' });
    writeProjectFileBytes(f.dir, projectId, row.id, body);
    return row.id;
  };
  // Keep the only machine slot occupied until every MCP reply and fault is recorded.
  const release = join(f.dir, 'release-slot');
  settings.set('dispatch.maxRunsPerMachine', 1, USER);
  adapter.launch = workerAdapter({ waitFile: release }).launch;
  const blocker = await create([]);
  await until(() => ledger.getTask(blocker).state === 'running', '占满机器');
  const rowTask = await create([a, missingRow, z]);
  const continued = await create([a]);
  await call('continue_task', { task_id: continued, note: '再加两件', file_ids: [missingBytes, z] });
  const corruptTask = await create([a, corrupt, z]);
  const changedTask = await create([changed]);
  const countTask = await create([ordinary(zip), a, ordinary(zip), z]);
  const totalTask = await create([ordinary(Buffer.alloc(1024 * 1024)), a]);
  const opt = ordinary(zip);
  const unrelated = await create([opt], '[项目参考文件]\n- same.zip (tycho-file://' + missingRow + ')');
  const normal = await create([z, a, a]);
  await call('continue_task', { task_id: taskId, note: '验收后续接', file_ids: [missingRow] });
  const cases: [string, string, RegExp][] = [
    [rowTask, missingRow, /不存在|失效/], [continued, missingBytes, /缺失|不符/],
    [corruptTask, corrupt, /不符/], [changedTask, changed, /不符|变更/],
    [countTask, z, /3 个/], [totalTask, a, /上限/],
  ];
  for (const [id] of cases) {
    assert.equal(ledger.getTask(id).state, 'queued');
    assert.equal(ledger.listRunsMeta(id).length, 0);
  }
  ledger.deleteProjectFile(projectId, missingRow);
  rmSync(file(missingBytes));
  const altered = Buffer.alloc(zip.length, 0xaa);
  writeFileSync(file(corrupt), altered);
  writeFileSync(file(changed), altered);
  ledger.updateProjectFile(projectId, changed, { sha256: digest(altered).sha256 });
  rmSync(file(opt));
  settings.set('dispatch.maxProjectFiles', 3, USER);
  settings.set('dispatch.maxProjectFilesMb', 1, USER);
  writeFileSync(release, 'go');
  const finished = (id: string) => until(() => ledger.listRunsMeta(id).find(r => r.state === 'ended'), '正常任务完成');
  for (const id of [unrelated, normal]) assert.equal((await finished(id)).exit_kind, 'completed');
  for (const [id] of cases) await until(() => ['held', 'ready', 'done'].includes(ledger.getTask(id).state), '确定派发结果');
  for (const [id, invalid, reason] of cases) {
    const task = JSON.parse(await call('get_task', { task_id: id })).task;
    assert.equal(task.state, 'held');
    assert.match(task.reason, new RegExp(invalid));
    assert.match(task.reason, reason);
    assert.equal(ledger.listRunsMeta(id).length, 0);
    assert.equal(ledger.listChanges({ taskId: id }).filter(c => c.action === 'task.hold').length, 1);
  }
  await until(() => ledger.getTask(taskId).state === 'held', '已验收任务续接时也核对附件');
  assert.match(ledger.getTask(taskId).reason!, new RegExp(missingRow));
  assert.equal(ledger.listRunsMeta(taskId).length, 1);
  writeFileSync(file(missingBytes), zip);
  await call('resume_task', { task_id: continued });
  const resumed = await finished(continued);
  assert.equal(resumed.exit_kind, 'completed');
  assert.deepEqual(ledger.readRunSnapshot(ledger.getRun(resumed.id)).project_files!.map(item => item.id), [a, missingBytes, z]);
});

test('a late continuation invalidates preparation, and only an explicit scope edit drops the binding', async t => {
  const { f, call, save } = await setup(t);
  const { ledger, projectId } = f;
  const id = JSON.parse((await save()).content[0]!.text).file.id;
  const task = f.queuedTask();
  const args = { task_id: task.id, note: '追加', file_ids: [id] };
  const leadId = ledger.createLead(projectId, { name: '另一分管' }, USER).id;
  await refused(call('continue_task', args, { projectId, leadId }), /分管/);
  const other = ledger.createProject({ name: '另一项目' }, USER);
  const foreign = ledger.createTask({ projectId: other, title: '其他', goal: '核验' }, USER);
  const attach = (ref: string) => refused(call('continue_task', { ...args, task_id: foreign.id, file_ids: [ref] },
    { projectId: other }), /没有这个文件/);
  assert.equal((await attach(id)).replace(id, 'unknown'), await attach('unknown'));
  assert.ok(!(await call('continue_task', args)).isError);
  assert.equal(ledger.getTask(task.id).revision, task.revision);
  assert.throws(() => ledger.createRun(task.id, { ...f.login, expectedRevision: task.revision, expectedScope: task.scope }, USER), /附件已变更/);
  assert.equal(ledger.listRunsMeta(task.id).length, 0);
  const reopened = f.open();
  const current = reopened.getTask(task.id);
  assert.deepEqual(reopened.requiredTaskFiles(task.id), [{ id, size: zip.length, sha256: digest(zip).sha256 }]);
  assert.throws(() => snapshotAttachments(reopened, current, join(f.dir, 'no-root'), assert.fail, 20, 10), err =>
    err instanceof Error && err.message.includes(id) && err.message.includes('读取失败') && !err.message.includes(f.dir));
  reopened.updateTask(task.id, { scope: '改用另一组材料' }, USER);
  assert.deepEqual(reopened.requiredTaskFiles(task.id), []);
  reopened.updateTask(task.id, { scope: current.scope! }, USER);
  assert.deepEqual(reopened.requiredTaskFiles(task.id), []);
});
