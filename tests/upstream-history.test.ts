// Guards against retrying a thinking-history rejection after the round did work, with missing
// evidence, on an unavailable route, or after the revision already spent its one retry.
import './guard.ts';
import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { readFileSync } from 'node:fs';
import { createDispatcher } from '../service/dispatcher.ts';
import { codexAdapter } from '../adapters/codex.ts';
import { dshAdapter } from '../adapters/dsh.ts';
import { readingOf } from '../runner/capture-result.ts';
import { classifyRunEnd } from '../service/ledger-policy.ts';
import { captureOf } from '../service/capture-result.ts';
import { createRunner } from '../runner/runner.ts';
import { capturedHost } from './capture-host.ts';
import type { RemoteHost } from '../runner/host.ts';
import { content, DISPATCH_TUNED, fixture, memoryLogins, RUNNER_TUNED, USER } from './helpers.ts';
import type { LedgerOptions, SettleOptions } from '../service/ledger.ts';

const cause = 'upstream_history_incompatible' as const;
const message = 'HTTP 400: The `reasoning_content` in the thinking mode must be passed back to the API.';
const recorded = readFileSync(new URL('./fixtures/dsh/0.2.2-rc.1/missing-credential.ndjson', import.meta.url), 'utf8')
  .trim().split(/\r?\n/).map(line => JSON.parse(line));

function transcript(text: string, extra?: string) {
  const lines = recorded.map(row => row.reason ? { ...row, reason: { kind: 'error', error: { message: text } } } : row);
  if (extra !== undefined) lines.splice(3, 0, extra);
  return lines.map(row => typeof row === 'string' ? row : JSON.stringify(row)).join('\n') + '\n';
}

function upstream(text: string, extra?: string) {
  return dshAdapter.result(transcript(text, extra), 1, '');
}

test('only a complete first-step rejection proves the history error preceded all work', () => {
  const reading = upstream(message);
  assert.deepEqual(reading.error, { kind: 'other', message, code: cause, beforeWork: true });
  assert.deepEqual(readingOf(reading, s => s), reading);
  for (const line of ['{"type":"tool_call"}', '{"type":"tool_result"}', '{"type":"text"}', '{"future":"event"}', 'broken']) {
    assert.equal(upstream(message, line).error?.code, cause);
    assert.equal(upstream(message, line).error?.beforeWork, undefined);
  }
  const clean = transcript(message);
  for (const stdout of [
    'malformed\nmalformed\n' + clean,
    clean.replace('"phase":"step_start"', '"phase":"step_start","usage":{}'),
    clean.replace('"step":1', '"step":2'),
    clean.replace('"type":"status","phase":"turn_start"', '"type":"turn_start"'),
  ]) assert.equal(dshAdapter.result(stdout, 1, '').error?.beforeWork, undefined);
  for (const text of ['HTTP 400: invalid model', 'HTTP 400: thinking mode has an invalid reasoning_content length',
    'reasoning_content is required in thinking mode', 'HTTP 401: reasoning_content in thinking mode is required']) {
    assert.equal(upstream(text).error?.code, undefined);
  }
});

function round(t: TestContext, resumed: boolean, backup = true, online = true) {
  let available: NonNullable<LedgerOptions['healthyHistoryFallback']>;
  const f = fixture(t, { healthyHistoryFallback: (...args) => available(...args) });
  f.ledger.putAccount({ id: 'a', executor: 'dsh', provider: {line:'official'}, tiers: { standard: content('- id: test') } }, USER, 'a-ref');
  f.ledger.putAccount({ id: 'b', executor: 'codex', tiers: { standard: content('model="m"') } }, USER, 'b-ref');
  f.ledger.setProjectLogins(f.projectId, backup ? ['a','b'] : ['a'], USER, 'selected');
  const logins = memoryLogins({a: f.ledger.getAccount('a')!, b: f.ledger.getAccount('b')!});
  const machines = {get: f.ledger.getMachine, list: f.ledger.listMachines};
  const stdout = Buffer.from(transcript(message));
  const host: RemoteHost = {
    place: async () => [], start: async () => ({ code: 0, stdout: '', stderr: '' }), stop: async () => {},
    list: async () => [], artifacts: async () => [], dropRun: async () => {}, connected: () => true,
    state: async () => ({ started: true, launcher_alive: false, pid_alive: false, marked: false, exit: 1, unknown: null }),
    readRange: async (path, offset) => {
      const bytes = path.endsWith('stdout.ndjson') ? stdout : Buffer.alloc(0);
      return {size: bytes.length, bytes: bytes.subarray(offset), mtime: 1};
    },
  };
  const runner = createRunner({
    ...RUNNER_TUNED, ledger: f.ledger, adapters: {dsh: dshAdapter},
    logins,
    machines,
    credential: () => ({ref: 'a-ref', value: 'dummy-secret'}),
    connect: () => capturedHost(host, f.ledger, dshAdapter, () => 1),
  });
  const dispatcher = createDispatcher({
    ...DISPATCH_TUNED, runTimeoutMs: () => 60_000, ledger: f.ledger, logins, machines, runner, executors: {dsh: dshAdapter, codex: codexAdapter},
    connected: () => online, outputReady: () => true,
  });
  t.after(() => dispatcher.stop());
  available = dispatcher.healthyHistoryFallback;
  const task = f.queuedTask();
  function start(ref: boolean, login = 'a', failoverOf?: string) {
    const run = f.ledger.createRun(task.id, {
      login: f.ledger.getAccount(login)!, machine: f.login.machine, snapshot: {timeout_ms: 60000, ...(ref ? {session_ref: 'old'} : {})},
      expectedRevision: task.revision, failoverOf,
    }, USER);
    f.ledger.markRunRunning(run.id, {sessionRef: ref ? 'old' : 'new'});
    const capture = captureOf(run)!;
    const opts: SettleOptions = { failureCode: cause, beforeWork: true, reason: message, toolCalls: 0,
      captureResult: {source: capture.source, complete: true, ref: {source: capture.source, version: 1, state: 'ready', size: 20, sha256: 'a'.repeat(64)}} };
    return {run, opts};
  }
  return {f,task,start,runner,...start(resumed)};
}

test('an empty failed resume clears the ref exactly once and repeated settlement cannot queue another round', t => {
  const {f,task,start,run,opts} = round(t, true);
  f.ledger.settleRun(run.id, 1, null, opts);
  assert.equal(f.task(task.id).state, 'queued');
  assert.equal(f.run(run.id).session_ref, null);
  assert.equal(JSON.parse(f.run(run.id).error_json!).failure_code, cause);
  assert.equal(f.ledger.settleRun(run.id, 1, null, opts).late, true);
  const second = start(false);
  f.ledger.settleRun(second.run.id, 1, null, second.opts);
  assert.equal(f.task(task.id).state, 'held');
});

for (const why of ['tool','usage','source','receipt','pause','stop','incomplete','no proof','change','report text','files','review','unknown source'] as const) {
  test('an unsafe resume preserves its session: ' + why, t => {
    const {f,task,run,opts} = round(t, true);
    if (why === 'tool') opts.toolCalls = 1;
    if (why === 'usage') opts.usage = [{inputTokens: 1,outputTokens: 0,cacheReadTokens: 0,cacheWriteTokens: 0}];
    if (why === 'source') opts.sourceHead = {kind:'repo',start:'a',head:'b'};
    if (why === 'pause') f.force("UPDATE project SET paused_at = '2026-01-01' WHERE id = ?", f.projectId);
    if (why === 'stop') f.force("UPDATE run SET state = 'stopping' WHERE id = ?", run.id);
    if (why === 'incomplete') opts.captureResult = {...opts.captureResult!,complete:false};
    if (why === 'no proof') delete opts.beforeWork;
    if (why === 'change') f.ledger.noteAction('release.launch', USER, {runId:run.id}, {});
    if (why === 'files') f.ledger.registerArtifacts(run.id, [{name:'result.txt',bytes:1,sha256:'a'.repeat(64)}]);
    if (why === 'review') f.force("UPDATE task SET review_of_json = '{}' WHERE id = ?", task.id);
    if (why === 'unknown source') opts.sourceHead = {kind:'repo',head:null,problem:'HEAD unavailable'};
    if (why === 'report text') opts.finalReply = 'produced';
    f.ledger.settleRun(run.id, 1, why === 'receipt' ? {status:'failed',summary:'acted'} : null, opts);
    assert.equal(f.task(task.id).state, 'held');
    assert.equal(f.run(run.id).session_ref, 'old');
  });
}

for (const backup of [false,true]) {
  test('first-step rejection of a fresh session requires an independent login: ' + backup, t => {
    const {f,task,run,opts} = round(t, false, backup);
    f.ledger.settleRun(run.id, 1, null, opts);
    assert.equal(f.task(task.id).state, backup ? 'queued' : 'held');
    assert.ok(f.ledger.loginState('a').rest_until);
    if (backup) assert.deepEqual(f.ledger.earlyFailoverPlacement(task)?.loginIds, ['b']);
    else assert.match(f.task(task.id).reason!, /线路/);
  });
}

test('Runner verifies the sealed native result before requeueing a resumed round', async t => {
  const {f,task,run,runner} = round(t, true);
  assert.equal(await runner.verify(f.run(run.id)), 'ended');
  assert.equal(f.task(task.id).state, 'queued', f.task(task.id).reason ?? '');
  assert.equal(f.run(run.id).session_ref, null);
  assert.equal(JSON.parse(f.run(run.id).error_json!).failure_code, cause);
});

test('the same failed route under a second account rests with its peer and cannot act as a fallback', t => {
  const {f,task,run,opts} = round(t, false);
  f.ledger.putAccount({id:'peer', executor:'dsh', provider:{line:'official'}, tiers:{standard:content('- id: test')}}, USER, 'another-key');
  f.ledger.setProjectLogins(f.projectId, ['a','peer'], USER, 'selected');
  f.ledger.settleRun(run.id, 1, null, opts);
  assert.equal(f.task(task.id).state, 'held');
  assert.ok(f.ledger.loginState('peer').rest_until);
  assert.equal(f.ledger.loginState('b').rest_until, null);
});

test('an offline fallback cannot consume the one retry', t => {
  const {f,task,run,opts} = round(t, false, true, false);
  f.ledger.settleRun(run.id, 1, null, opts);
  assert.equal(f.task(task.id).state, 'held');
  assert.equal(f.ledger.earlyFailoverPlacement(task), undefined);
});

test('an unavailable clean-rebuild candidate leaves the rejected session in place', t => {
  const {f,task,run,opts} = round(t, true, false, false);
  f.ledger.settleRun(run.id, 1, null, opts);
  assert.equal(f.task(task.id).state, 'held');
  assert.equal(f.run(run.id).session_ref, 'old');
});

test('the circuit breaker counts a provider history rejection as a protocol error', () => {
  assert.deepEqual(classifyRunEnd({exitCode: 1, exitKind:'failed',outcomeState:'held',stopIntent:false,
    startupNetworkFailure:false,opts:{failureCode:cause,reason:message}}), {kind:'technical_failure',reason:'protocol_error'});
});
