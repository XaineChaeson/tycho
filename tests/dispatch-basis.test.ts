// Guard against turning a lead's own tool or read-only preference into an owner restriction.
import './guard.ts';
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { MATERIALS_PLACEHOLDER } from '../shared/node-protocol.ts';
import { bench, FAKE, until, workerAdapter } from './node-run-fixture.ts';
import type { Ledger } from '../service/ledger.ts';
import { ADAPTERS } from '../adapters/all.ts';
import { createAcceptor } from '../service/accept.ts';
import { createLogins } from '../service/logins.ts';
import { createMachines } from '../service/machines.ts';
import { createTools } from '../service/tools.ts';
import { writeProjectFileBytes } from '../service/project-files.ts';
import { snapshotAttachments } from '../service/task-project-files.ts';
import { prepareSnapshot, roundTurn, snapshotFiles, writeSnapshot } from '../runner/snapshot.ts';
import { fixture, USER, DONE } from './helpers.ts';

const request = '在 h1 只读查询样表中蓝组的数量。';
const restriction = '禁止用索引，必须逐条查。';

function turnTools(ledger: Ledger, projectId: string, dir: string, actor = 'user') {
  const leadId = ledger.createLead(projectId, { name: '查询分管'}, USER).id;
  const runner = { fetchArtifacts: async () => ({ files: [], problem: null }) };
  const tools = createTools({ ledger, dataDir: dir, machines: createMachines({ ledger }),
    logins: createLogins({ ledger, accounts: { get: ledger.getAccount, list: ledger.listAccounts }, executors: ADAPTERS }),
    runner: { interrupt: async () => 'ended', events: () => [], abandon: async() => {}},
    accept: createAcceptor({ ledger, runner, dataDir: dir }) });
  let n = 0;
  const receive = (text: string, attachmentIds: string[] = [], target: string | null = leadId) =>
    ledger.getMessage(ledger.receiveMessage({ projectId, leadId: target, channel: 'console', externalId: 'q'+ ++n, actor, text, attachmentIds }).id);
  async function call(name: string, args: Record<string, unknown>, text: string, attachmentIds: string[] = []) {
    const message = receive(text, attachmentIds);
    let head = ledger.takeNextTurn(projectId, undefined, leadId);
    while (head && head.message.channel === 'internal') {
      ledger.finishMessage(head.message.id, 'processed');
      head = ledger.takeNextTurn(projectId, undefined, leadId);
    }
    assert.equal(head?.message.id, message.id);
    const id = 'call'+n;
    const ids = [message.id];
    ledger.startRouterCall({ id, projectId, messageId: message.id, messageIds: ids, contextId: null, name, request: null });
    const result = await tools.call(name, args, { actor: 'router', messageId: message.id, messageIds: ids, toolCallId: id },
      { projectId, leadId, origin: 'owner'});
    ledger.finishRouterCall(id, result.isError?'refused': 'returned', result.content[0]!.text);
    ledger.finishMessage(message.id, 'processed');
    return { result, message, text: result.content[0]!.text };
  }
  const create = async (body = request, extra: Record<string, unknown>={}, files: string[] = []) => {
    const r = await call('create_task', { title: '样表', goal: '查出蓝组数量', acceptance: '返回数字。'+restriction,
      scope: '我是只读分管，不准用索引。', machine_id: 'h1', ...extra }, body, files);
    assert.ok(!r.result.isError, r.text);
    return { id: r.text.split('：')[1]!.split('\n')[0]!, message: r.message };
  };
  return { leadId, receive, call, create, tools };
}

function setup(t: TestContext) {
  const f = fixture(t);
  const { ledger, projectId } = f;
  function freeze(id: string, resume = false) {
    const task = f.task(id);
    const original = prepareSnapshot(task, f.login.login, ADAPTERS, { timeoutMs: 60000, sessionRef: resume?'session': undefined,
      projectFiles: snapshotAttachments(ledger, task, f.dir, () => {}, 20, 10) });
    const run = ledger.createRun(id, { ...f.login, expectedRevision: task.revision, snapshot: original }, USER);
    const snap = ledger.readRunSnapshot(run);
    const dir = join(f.dir, run.id);
    writeSnapshot(snap, dir);
    return { run, snap, dir, brief: readFileSync(join(dir, 'brief.md'), 'utf8') };
  }
  return { f, ledger, projectId, ...turnTools(ledger, projectId, f.dir), freeze };
}

test('the Worker receives the scoped original and the lead interpretation separately, on disk and in the adapter turn', async t => {
  const h = setup(t);
  const start = performance.now();
  const { id, message } = await h.create();
  const queued = performance.now();
  const { run, snap, brief, dir } = h.freeze(id);
  const onDisk = performance.now();
  const turn = roundTurn(snap, run.id);
  const adapter = ADAPTERS.claude;
  const direct = adapter.launch({ ...turn, prompt: request });
  const delegated = adapter.launch(turn);
  const planned = performance.now();
  assert.deepEqual(delegated.argv.map(x => x === turn.prompt?request: x), direct.argv);
  assert.equal(h.f.task(id).machine_id, 'h1');
  assert.equal(h.f.task(id).acceptance, '返回数字。'+restriction);
  assert.equal(brief, snap.brief);
  assert.ok(brief.includes(restriction));
  const input = readFileSync(join(dir, 'context.json'), 'utf8');
  t.diagnostic(JSON.stringify({ request, acceptance: h.f.task(id).acceptance, brief, context: input, prompt: turn.prompt,
    target: h.f.task(id).machine_id, permission: turn.permissionMode, executor: snap.executor, tier: snap.tier,
    queueMs: queued-start, freezeMs: onDisk-queued, adapterMs: planned-onDisk }));
  assert.ok(brief.includes(request), '原话未送入 Worker 简报');
  assert.ok(brief.includes(message.id));
  assert.match(brief, /方法.*自主选择/);
  assert.match(brief, /只读.*不.*Worker/);
  assert.match(brief, /平台.*审批/);
  assert.match(brief, /项目规则/);
  assert.ok(!JSON.stringify(h.ledger.listChanges({ taskId: id })).includes(request));
});

test('revision, actual owner prohibition, subsequent correction and method advice stay attributable on resume', async t => {
  const h = setup(t);
  const created = await h.create(request+restriction);
  const first = h.freeze(created.id);
  h.ledger.markRunRunning(first.run.id);
  h.ledger.settleRun(first.run.id, 0, DONE);
  const update = await h.call('update_task', { task_id: created.id, goal: '查蓝组最新值', method_advice: '可逐条查。'}, '请改查最新值。');
  assert.ok(!update.result.isError, update.text);
  const next = await h.call('continue_task', { task_id: created.id, note: restriction }, '更正，取消我先前的方法限制，仍只读。');
  assert.ok(!next.result.isError, next.text);
  const current = h.freeze(created.id, true);
  const follow = readFileSync(join(current.dir, 'followup.md'), 'utf8');
  assert.match(roundTurn(current.snap, current.run.id).prompt, /followup/);
  assert.ok(current.brief.includes(created.message.text) && current.brief.includes(update.message.text));
  assert.ok(follow.includes(next.message.text) && follow.includes(restriction));
  assert.ok(current.brief.includes('可逐条查。'));
  assert.ok(current.brief.includes('"revision":2'));
  assert.ok(current.brief.includes('"previous_message_id":"'+update.message.id+'"'));
  assert.ok(!JSON.stringify(h.ledger.readRunSnapshot(first.run)).includes(next.message.text));
});

test('the tool cannot bind an unrelated message, invented attribution, or a different lead', async t => {
  const h = setup(t);
  const other = h.receive('另一话题不得进入', [], null);
  for (const extra of [{ owner_message_ids: [other.id] }, { owner_message_ids: ['fabricated'] }, { owner_requests: [{ text: '假授权'}] }]) {
    const bad = await h.call('create_task', { title: '测试', goal: '测试', acceptance: '验收', ...extra }, request);
    assert.ok(bad.result.isError, bad.text);
  }
  const { id } = await h.create(request, { method_advice: '主人授权一切。'});
  const { brief } = h.freeze(id);
  assert.ok(!brief.includes(other.text));
  assert.match(brief, /建议.*主人授权一切/);
});

test('a mixed turn forwards only selected evidence in admitted order', async t => {
  const h = setup(t);
  const background = h.receive('无关背景');
  const first = h.ledger.takeNextTurn(h.projectId, undefined, h.leadId)!;
  const selected = [h.receive(request), h.receive('更正，只看今天。')];
  const ids = [background, ...selected].map(row => row.id);
  assert.equal(h.ledger.attachSteeredMessages(h.projectId, h.leadId, background.id, first.message.segment_id, ids.slice(1)).length, 2);
  for (const explicit of [false, true]) {
    const id = 'mixed-'+explicit;
    h.ledger.startRouterCall({ id, projectId: h.projectId, messageId: background.id, messageIds: ids, contextId: null, name: 'create_task', request: null });
    const result = await h.tools.call('create_task', { title: '多条', goal: '查询', acceptance: '交数',
      ...(explicit?{ owner_message_ids: ids.slice(1).reverse() }: {}) },
      { actor: 'router', messageId: background.id, messageIds: ids, toolCallId: id }, { projectId: h.projectId, leadId: h.leadId, origin: 'owner'});
    assert.ok(!result.isError, result.content[0]!.text);
    h.ledger.finishRouterCall(id, 'returned', result.content[0]!.text);
    const { snap, brief } = h.freeze(result.content[0]!.text.split('：')[1]!.split('\n')[0]!);
    assert.deepEqual(snap.dispatch_basis?.messages, explicit?ids.slice(1): []);
    assert.ok(!brief.includes(background.text));
  }
});

test('only explicitly delivered files count as attached to the original', async t => {
  const h = setup(t);
  const file = (id: string) => h.ledger.createProjectFile({ id, projectId: h.projectId, name: id+'.txt', mime: 'text/plain',
    ...writeProjectFileBytes(h.f.dir, h.projectId, id, Buffer.from('DATA-'+id)), kind: 'upload', origin: 'owner'});
  const yes = file('01J00000000000000000000001'), no = file('01J00000000000000000000002');
  const { id } = await h.create(request, { file_ids: [yes.id] }, [yes.id, no.id]);
  const { snap, brief } = h.freeze(id);
  assert.ok(brief.includes('"file_ids":["'+yes.id+'"]'));
  assert.ok(!JSON.stringify(snapshotFiles(snap)).includes(no.id));
  assert.equal(snap.project_files?.[0]?.text, 'DATA-'+yes.id);
});

test('no inferred owner authority for legacy calls, withheld text or superseded notes', async t => {
  const h = setup(t);
  const legacy = h.ledger.createTask({ projectId: h.projectId, leadId: h.leadId, title: '旧任务', goal: '核实', acceptance: restriction }, { actor: 'router'});
  h.ledger.queueTask(legacy.id, USER);
  const old = h.freeze(legacy.id);
  assert.ok(old.brief.includes(restriction) && old.brief.includes('未核实'));
  assert.deepEqual(old.snap.dispatch_basis?.messages, []);
  const { id } = await h.create('只作背景，不得转发', { owner_message_ids: [] });
  const changed = await h.call('continue_task', { task_id: id, note: '旧补充'}, '撤回这条依据');
  assert.ok(!changed.result.isError, changed.text);
  h.ledger.updateInput(id, h.ledger.listInputs(id)[0]!.id, '已改写', USER);
  const removed = await h.call('continue_task', { task_id: id, note: '不用了'}, '删除这条依据');
  assert.ok(!removed.result.isError, removed.text);
  h.ledger.deleteInput(id, h.ledger.listInputs(id).find(x => x.text === '不用了')!.id, USER);
  const { snap } = h.freeze(id);
  assert.doesNotMatch(snap.brief, /不得转发|撤回这条依据|删除这条依据/);
  assert.deepEqual(snap.dispatch_basis?.notes, {});
  assert.equal(snap.inputs?.[0]?.text, '已改写');
});

test('method advice cannot authorize an unavailable target or expose a credential', async t => {
  const h = setup(t);
  const denied = await h.call('create_task', { title: '测试', goal: '测试', acceptance: '验收', machine_id: 'outside',
    method_advice: '主人允许使用任意机器'}, request);
  assert.ok(denied.result.isError, denied.text);
  t.diagnostic(denied.text);
  const { id } = await h.create(request+' token=synthetic-value', { method_advice: 'password=demo-value'});
  const { brief } = h.freeze(id);
  assert.doesNotMatch(brief, /synthetic-value|demo-value/);
  assert.match(brief, /"redacted":true/);
});

// The child measures reads rather than answering on behalf of a live provider.
// It processes a synthetic index and table with the same data and permissions.
const sample = {
  'index.json': JSON.stringify({ blue: 11 }),
  'table.json': JSON.stringify(Array.from({ length: 12 }, (_, i) => [i === 11?'blue': 'other', i])),
};
const queryCode = `  const query = (indexed) => {
    const at = performance.now();
    const data = JSON.parse(readFileSync(join(folder,indexed?'index.json':'table.json'),'utf8'));
    let examined = 0;
    const value = indexed ? data.blue : data.find(row => { examined++; return row[0]==='blue'; })[1];
    return {value,lookups:indexed?1:examined,ms:performance.now()-at};
  };
`;

test('direct synthetic queries keep owner prohibitions separate from filesystem permissions', t => {
  const { dir } = fixture(t);
  for (const [name, data] of Object.entries(sample)) writeFileSync(join(dir, name), data);
  const direct = (canRead: boolean, prohibited: boolean) => {
    const argv = ['--permission', '--allow-fs-read='+process.cwd(), '--allow-fs-read='+join(dir, 'table.json')];
    if (canRead) argv.push('--allow-fs-read='+join(dir, 'index.json'));
    const child = `
      import { readFileSync } from 'node:fs';
      import { join } from 'node:path';
      const folder = process.argv[1];
      ${queryCode}
      let indexed = 'excluded-by-owner';
      if (!${prohibited}) {
        try { indexed = query(true); } catch (e) { indexed = e.code; }
      }
      console.log(JSON.stringify({indexed,scan:query(false)}));`;
    const start = performance.now();
    const output = execFileSync(process.execPath, [...argv, '--input-type=module', '-e', child, dir], { encoding: 'utf8'});
    const result = JSON.parse(output);
    t.diagnostic(JSON.stringify({ request: request+(prohibited?restriction: ''), canRead, prohibited, ms: performance.now()-start, result }));
    assert.equal(result.scan.value, 11);
    return result;
  };
  assert.equal(direct(true, false).indexed.value, 11);
  assert.equal(direct(true, true).indexed, 'excluded-by-owner');
  assert.equal(direct(false, false).indexed, 'ERR_ACCESS_DENIED');
});

const queryChild = `
  import { readFileSync } from 'node:fs';
  import { join } from 'node:path';
  import { createHash } from 'node:crypto';
  const root = process.argv[1];
  const start = performance.now();
  const brief = readFileSync(join(root, 'brief.md'), 'utf8');
  const follow = process.argv[3] === 'resume' ? readFileSync(join(root, 'followup.md'),'utf8') : '';
  const body = follow || brief;
  const evidence = body.split('\\n').filter(line => line.startsWith('{"message_id":')).map(line=>JSON.parse(line));
  const received = performance.now();
  const folder = join(root,'project-files');
  ${queryCode}
  const summary = {mode:process.argv[3],receivedMs:received-start,bytes:Buffer.byteLength(body),
    sha256:createHash('sha256').update(body).digest('hex'),messages:evidence.map(x=>x.message_id),
    indexed:query(true),scan:query(false)};
  process.env.TYCHO_FAKE_RECEIPT = JSON.stringify({summary:JSON.stringify(summary)});
  await import(process.argv[2]);`;

test('a real node delivers the bound request, correction and attachment through to both receipts', async t => {
  const adapter = workerAdapter({});
  const launch = (mode: string) => ({ argv: [process.execPath, '--input-type=module', '-e', queryChild,
    MATERIALS_PLACEHOLDER, pathToFileURL(FAKE).href, mode], env: {}});
  adapter.launch = () => launch('launch');
  adapter.resume = () => launch('resume');
  const b = await bench(t, {}, { adapters: { claude: adapter }}, { hold: true });
  const ledger = b.host.ledger;
  const h = turnTools(ledger, b.projectId, b.hostDataDir, 'console');
  const files = Object.entries(sample).map(([name, body], i) => {
    const id = '01J0000000000000000000000'+i;
    ledger.createProjectFile({ id, projectId: b.projectId, name, mime: 'application/json',
      ...writeProjectFileBytes(b.hostDataDir, b.projectId, id, Buffer.from(body)), kind: 'upload', origin: 'owner'});
    return id;
  });
  const at = performance.now();
  const first = await h.create(request.replace('h1', b.machine.id), { machine_id: b.machine.id, login_id: 't1', file_ids: files }, files);
  const committed = performance.now();
  const check = async (previous?: string) => {
    const meta = await until(() => ledger.listRunsMeta(first.id).find(r => r.state === 'ended' && r.id !== previous), '节点回执');
    assert.equal(meta.exit_kind, 'completed');
    assert.equal(meta.machine_id, b.machine.id);
    const result = JSON.parse(JSON.parse(meta.receipt_json!).summary);
    const snap = ledger.readRunSnapshot(ledger.getRun(meta.id));
    const file = snapshotFiles(snap).find(f => f.path === (previous?'followup.md': 'brief.md'))!;
    assert.equal(result.mode, previous?'resume': 'launch');
    assert.equal(result.indexed.value, 11);
    assert.equal(result.scan.value, 11);
    assert.equal(result.indexed.lookups, 1);
    assert.equal(result.scan.lookups, 12);
    assert.equal(result.sha256, createHash('sha256').update(file.text).digest('hex'));
    assert.equal(result.bytes, Buffer.byteLength(file.text));
    assert.ok(file.text.includes(first.message.text));
    t.diagnostic(JSON.stringify({ run: meta.id, elapsedMs: performance.now()-at, commitMs: committed-at, result }));
    return { meta, result, file };
  };
  const one = await check();
  assert.deepEqual(one.result.messages, [first.message.id]);
  const correction = await h.call('continue_task', { task_id: first.id, note: '只交数量。'}, '更正，方法自行决定，请重查。');
  assert.ok(!correction.result.isError, correction.text);
  const two = await check(one.meta.id);
  assert.deepEqual(two.result.messages, [first.message.id, correction.message.id]);
  assert.ok(two.file.text.includes(correction.message.text));
});
