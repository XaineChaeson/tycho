// A sealed reply can contradict the process exit. Neither old warnings nor pending input
// may replay the work, overwrite the original receipt or promote it on reconnect.
import './guard.ts';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { codexAdapter } from '../adapters/codex.ts';
import { Unreachable, type RemoteHost } from '../runner/host.ts';
import { createRunner } from '../runner/runner.ts';
import { FINAL_MESSAGE_REF } from '../shared/report.ts';
import { capturedHost } from './capture-host.ts';
import { codexTier, fixture, machineLogin, memoryLogins, RUNNER_TUNED, USER } from './helpers.ts';

const dir = join(import.meta.dirname, 'fixtures/codex/0.163.0');
const prompt = readFileSync(join(dir, 'normal.stderr'), 'utf8');
const normal = readFileSync(join(dir, 'normal.ndjson'), 'utf8');
const warning = '{"type":"error","message":"429 quota exceeded"}\n';
const fatal = '{"type":"turn.failed","error":{"message":"provider rejected request"}}\n';
const done = { status: 'done', summary: '已交付', artifacts: [
  { kind: 'commit', ref: 'a'.repeat(40) }, { kind: 'report', ref: FINAL_MESSAGE_REF },
] };
const reply = '报告\n```receipt\n' + JSON.stringify(done) + '\n```';
const stdout = normal.replace(/^.*"agent_message".*$/m, JSON.stringify({
  type: 'item.completed', item: { type: 'agent_message', text: reply },
}));

test('Codex keeps fatal diagnostics ahead of later warnings and ignores only the stdin notice', () => {
  assert.equal(codexAdapter.result(fatal + warning, 1, prompt).error?.message, 'provider rejected request');
  assert.equal(codexAdapter.result(warning + '{"type":"turn.failed"}', 0, prompt).error?.kind, 'other');
  assert.doesNotMatch(codexAdapter.result('{"type":"turn.failed"}', 0, prompt).error!.message, /stdin/);
  assert.equal(codexAdapter.result(warning + normal, 1, prompt + 'disk full\n').error?.message, 'disk full');
  assert.equal(codexAdapter.result(normal, 1, prompt).error?.kind, 'other');
  assert.match(codexAdapter.result(normal, 1, prompt).error!.message, /退出码 1.*原因不明/);
  assert.equal(codexAdapter.result(warning, 1, prompt).error?.kind, 'quota');
  assert.equal(codexAdapter.result(normal, 0, prompt).error, undefined);
});

function bench(t: TestContext, exit: number, output = stdout, stderr = prompt) {
  const f = fixture(t);
  const tier = codexTier('standard');
  const login = machineLogin('h1', 'codex', { tiers: { standard: tier } });
  const logins = memoryLogins({ own: login }, f.ledger);
  const task = f.queuedTask();
  const first = f.ledger.addInput(task.id, '只执行一次', USER);
  const plan = { ...f.login, login, snapshot: { ...f.login.snapshot, tier_value: tier } };
  const run = f.ledger.createRun(task.id, plan, USER);
  f.ledger.markRunRunning(run.id);
  let online = true;
  const callbacks: string[] = [];
  const host: RemoteHost = {
    connected: () => online, place: async () => assert.fail(), start: async () => assert.fail(),
    stop: async () => assert.fail(), list: async () => [], artifacts: async () => [], dropRun: async () => {},
    state: async () => {
      if (!online) throw new Unreachable('断连');
      return { started: true, launcher_alive: false, pid_alive: false, marked: false, exit, unknown: null };
    },
    readRange: async (path, offset) => {
      const bytes = Buffer.from(path.endsWith('stderr.log') ? stderr : output);
      return { bytes: bytes.subarray(offset), size: bytes.length, mtime: 1 };
    },
  };
  const wire = capturedHost(host, f.ledger, codexAdapter, () => exit);
  const runner = createRunner({
    ...RUNNER_TUNED, ledger: f.ledger, logins, adapters: { codex: codexAdapter },
    machines: { get: f.ledger.getMachine, list: f.ledger.listMachines }, connect: () => wire,
    onRunSettled: settled => { callbacks.push(settled.id); },
  });
  return { f, task, run, plan, first, runner, wire, callbacks, connect(value: boolean) { online = value; } };
}

for (const mode of ['prompt', 'warning', 'fatal', 'old-node', 'auth', 'quota'] as const) {
  test('nonzero exit and done stay held after reconnect with queued input: ' + mode, async t => {
    const { f, task, run, plan, runner, first, connect, callbacks, wire } = bench(t, 1,
      mode === 'warning' ? warning + stdout : mode === 'fatal' ? stdout + fatal : stdout,
      mode === 'auth' ? '401 unauthorized' : mode === 'quota' ? '429 quota exceeded' : prompt);
    if (mode === 'old-node') {
      const original = codexAdapter.resultReader!;
      const old = capturedHost(wire, f.ledger, { ...codexAdapter, resultReader(limits) {
        const reader = original(limits);
        return { ...reader, finish: code => ({ ...reader.finish(code), error: { kind: 'other', message: prompt.trim() } }) };
      } }, () => 1);
      wire.readResult = old.readResult;
    }
    const next = f.ledger.continueTask(task.id, '只核对远端', undefined, USER);
    connect(false);
    assert.equal(await runner.verify(f.run(run.id)), 'unknown');
    assert.equal(f.task(task.id).state, 'needs_verification');
    assert.throws(() => f.ledger.createRun(task.id, plan, USER));
    connect(true);
    await Promise.all([runner.verify(f.run(run.id)), runner.verify(f.run(run.id))]);
    const saved = f.run(run.id);
    const reason = f.task(task.id).reason ?? '';
    assert.deepEqual([saved.exit_code, saved.exit_kind, f.task(task.id).state], [1, 'failed', 'held']);
    assert.deepEqual(JSON.parse(saved.receipt_json!), done);
    const proof = JSON.parse(saved.capture_result_json!);
    assert.deepEqual([proof.complete, proof.ref.state, proof.disposition, proof.reason], [true, 'ready', 'not_adopted', reason]);
    assert.match(reason, /退出码 1.*回执.*未采用.*核对/);
    assert.doesNotMatch(reason, /stdin/);
    if (mode === 'warning') assert.doesNotMatch(reason, /429/);
    if (mode === 'quota') assert.match(reason, /429 quota exceeded/);
    if (mode === 'fatal') assert.match(reason, /provider rejected request/);
    if (mode === 'auth') assert.match(reason, /401 unauthorized/);
    assert.equal(f.ledger.runReport(run.id), undefined);
    assert.throws(() => f.ledger.recordRecoveredRunReport(run.id, done, reply), /没有采用/);
    if (mode === 'warning') assert.equal(f.ledger.loginState(run.login_id).rest_until, null);
    if (mode === 'auth') assert.ok(f.ledger.loginState(run.login_id).auth_failed_at);
    if (mode === 'quota') assert.ok(f.ledger.loginState(run.login_id).rest_until);
    assert.deepEqual(callbacks, []);
    assert.equal(f.ledger.settleRun(run.id, 0, done, { finalReply: reply }).late, true);
    assert.equal(f.task(task.id).state, 'held');
    assert.equal(f.run(run.id).capture_result_json, saved.capture_result_json);
    assert.equal(f.count('usage'), 1);
    assert.equal(f.count('run'), 1);
    assert.equal(f.ledger.listChanges({ taskId: task.id }).filter(c => c.action === 'run.settle').length, 1);
    assert.equal(f.peek('SELECT 1 FROM input WHERE id=? AND run_id=?', first, run.id).length, 1);
    assert.equal(f.peek("SELECT 1 FROM input WHERE id=? AND state='queued' AND run_id IS NULL", next.id).length, 1);
    if (mode === 'prompt') {
      f.ledger.resumeTask(task.id, USER);
      const second = f.ledger.createRun(task.id, plan, USER);
      assert.deepEqual(JSON.parse(second.snapshot_json).inputs.map((i: { id: string }) => i.id), [next.id]);
    }
  });
}

test('completed receipt reaches acceptance once, or only the new input continues', async t => {
  for (const pending of [false, true]) {
    const { f, task, run, runner, callbacks } = bench(t, 0, warning + stdout);
    if (pending) f.ledger.continueTask(task.id, '只核对远端', undefined, USER);
    await Promise.all([runner.verify(f.run(run.id)), runner.verify(f.run(run.id))]);
    assert.equal(f.task(task.id).state, pending ? 'queued' : 'ready');
    assert.equal(f.ledger.runReport(run.id)?.text, reply);
    assert.deepEqual(callbacks, [run.id]);
    assert.equal(f.count('usage'), 1);
  }
});

test('unverifiable capture cannot turn pending input into an implicit retry', async t => {
  const { f, task, run, runner, wire, callbacks } = bench(t, 0);
  f.ledger.continueTask(task.id, '等核对', undefined, USER);
  wire.readResult = async req => ({ state: 'missing', source: req.source, size: 0, sha256: null, offset: req.offset, base64: '' });
  await runner.verify(f.run(run.id));
  assert.equal(f.task(task.id).state, 'held');
  assert.match(f.task(task.id).reason!, /核现场/);
  assert.deepEqual(callbacks, []);
});

test('a failed receipt at exit zero is adopted for diagnosis, an explicit turn failure is not', async t => {
  for (const failedTurn of [false, true]) {
    const output = stdout.replace('done', 'failed') + (failedTurn ? fatal : '');
    const { f, task, run, runner, callbacks } = bench(t, 0, output);
    await runner.verify(f.run(run.id));
    assert.equal(f.task(task.id).state, 'held');
    assert.equal(f.task(task.id).reason, failedTurn ? 'provider rejected request' : done.summary);
    assert.equal(JSON.parse(f.run(run.id).capture_result_json!).disposition, failedTurn ? 'not_adopted' : 'adopted');
    assert.equal(f.ledger.runReport(run.id)?.text, failedTurn ? undefined : reply.replace('done', 'failed'));
    assert.deepEqual(callbacks, failedTurn ? [] : [run.id]);
  }
});
