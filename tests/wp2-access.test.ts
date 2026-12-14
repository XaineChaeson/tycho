// No executor may inherit a login, tier or permissions from an absent registration.
import './guard.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import { ADAPTERS, executorIsolationCapability, isRouterExecutor, requireLeadAccess, requireSideAsk, workerRoleError, registeredAdapter, registeredExecutors } from '../adapters/access.ts';
import { ownLoginHere, reportedAuthState } from '../service/executor-status.ts';
import { executionPermissionSummary } from '../shared/dispatch-slots.ts';
import { prepareSnapshot } from '../runner/snapshot.ts';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { runWatch } from '../node/watch.ts';
import { machineScope } from '../node/runbox.ts';
import { createOutputPool } from '../node/output-pool.ts';
import { DEFAULT_OUTPUT_POLICY } from '../node/capture.ts';
import { withFakeAdapters } from './wp2-fixture.ts';
import { createDispatcher } from '../service/dispatcher.ts';
import { fixture, LOGIN, DISPATCH_TUNED, memoryLogins, memoryMachines, testMachine, tuned, USER } from './helpers.ts';

test('the test host cannot send simulated provider requests to an external URL', async () => {
  await assert.rejects(fetch('http://127.0.0.2:8080/models'), /测试进程禁止外部请求/);
});

test('C-04 unknown and inherited object keys are never capabilities', () => {
  for (const id of ['unknown-unregistered-exec', 'constructor', '__proto__']) {
    assert.equal(isRouterExecutor(id), false);
    assert.equal(executorIsolationCapability(id).supported, false);
  }
});

test('C-04 unknown tier cannot be frozen into a launch', t => {
  const f = fixture(t);
  const task = f.runningRun().task;
  assert.throws(() => prepareSnapshot(task, { ...LOGIN.login, executor: 'unknown-unregistered-exec' },
    {}, { timeoutMs: 1000 }), /EXECUTOR_UNKNOWN/);
});

test('C-01/02 worker dispatch freezes the selected registration and rechecks it after probing', async t => {
  await withFakeAdapters(async () => {
    const f = fixture(t);
    const { ledger } = f;
    const machines = memoryMachines({ box: testMachine('box') }, ledger);
    const ids = ['fake-worker-only', 'fake-full'];
    const logins = memoryLogins(Object.fromEntries(ids.map(executor => [executor, {
      id: executor, name: executor, executor, tiers: { standard: { kind: 'content', text: 'fixture' } },
    }])), ledger);
    const status = { executor: 'fake-full', installed: true, version: '1.0.0', logged_in: true };
    assert.equal(ownLoginHere(status), true);
    assert.equal(executionPermissionSummary(status.executor, 'danger-full-access', { [status.executor]: ['danger-full-access'] }).autoFullAccess, false);
    const launches: string[] = [];
    let revoke = false;
    const dispatcher = createDispatcher({
      ...DISPATCH_TUNED, ledger, machines, logins, executors: registeredExecutors(ids), runTimeoutMs: tuned('run.timeoutMs'),
      runner: {
        findMachine: async (_login, candidates) => {
          if (revoke) registeredAdapter('fake-full')!.roles.worker = false;
          return candidates[0];
        },
        lostCandidates: () => [], presume: async () => 'unknown', sweep: async () => {},
        launch: async run => { launches.push(JSON.parse(run.snapshot_json).executor); },
        watch: async () => {},
      },
    });
    try {
      for (const loginId of [...ids, 'fake-full']) {
        revoke = launches.length === 2;
        const task = ledger.createTask({ projectId: f.projectId, title: loginId, goal: '验证', acceptance: '核对', loginId }, USER);
        ledger.queueTask(task.id, USER);
        await dispatcher.tick();
        assert.equal(ledger.listRuns(task.id).length, revoke ? 0 : 1, JSON.stringify(f.task(task.id)));
      }
      assert.deepEqual(launches, ids);
      assert.equal(ownLoginHere(status), false);
      assert.equal(reportedAuthState(status), 'unusable');
    } finally { await dispatcher.stop(); }
  });
  assert.equal(Object.hasOwn(ADAPTERS, 'fake-full'), false);
});

test('C-01..04 missing registration, role, enforcement, driver or node support cannot grant access', async () => {
  await withFakeAdapters(async () => {
    for (const id of ['unknown-unregistered-exec', 'toString']) {
      assert.throws(() => requireLeadAccess(id, 'readonly'), /EXECUTOR_UNKNOWN/);
      assert.throws(() => requireSideAsk(id), /EXECUTOR_UNKNOWN/);
    }
    for (const id of ['fake-worker-only', 'dsh']) {
      assert.throws(() => requireLeadAccess(id, 'readonly'), /ROLE_NOT_ALLOWED/);
      assert.throws(() => requireSideAsk(id), /CAPABILITY_UNSUPPORTED/);
    }
    assert.throws(() => requireLeadAccess('fake-readonly-lead', 'controller', true), /ACCESS_MODE_UNSUPPORTED/);
    assert.throws(() => requireLeadAccess('fake-full', 'controller', false), /ACCESS_MODE_UNSUPPORTED/);
    const full = registeredAdapter('fake-full')!;
    assert.match(workerRoleError(ADAPTERS, 'fake-readonly-lead', true)!, /ROLE_NOT_ALLOWED/);
    assert.equal(workerRoleError(ADAPTERS, 'fake-worker-only', true), undefined);
    assert.equal(requireLeadAccess('fake-full', 'controller', true), full.lead);
    assert.equal(requireLeadAccess('fake-full', 'readonly', false), full.lead);
    full.leadAccess.readonlyEnforcement = 'none';
    assert.throws(() => requireLeadAccess('fake-full', 'readonly'), /ACCESS_MODE_UNSUPPORTED/);
    delete full.lead;
    delete full.sideAsk;
    assert.throws(() => requireLeadAccess('fake-full', 'controller', true), /ROLE_NOT_ALLOWED/);
    assert.throws(() => requireSideAsk('fake-full'), /CAPABILITY_UNSUPPORTED/);
  });
});

test('format 1 node uses frozen registration for a generic binary, including ambient and bounded output', async t => {
  const { dir: dataDir } = fixture(t);
  await withFakeAdapters(async () => {
    const nodeId = 'a'.repeat(32);
    const pool = createOutputPool({ root: join(machineScope(dataDir), 'output'), nodeId });
    const source = 'a'.repeat(64);
    const capture = { version: 1 as const, source, raw_bytes: 32768, result_bytes: 16384 };
    const runDir = 'tasks/fixture/runs/worker';
    const snapshot = join(dataDir, runDir, 'snapshot');
    mkdirSync(snapshot, { recursive: true });
    writeFileSync(join(snapshot, 'output.json'), JSON.stringify({ executor: 'fake-worker-only', capture }));
    const reserved = await pool.reserve({ run_dir: runDir, spec: capture }, DEFAULT_OUTPUT_POLICY, { bytes: 0 });
    assert.equal(reserved.state, 'ready');
    const old = process.env.WP2_REMOVE;
    process.env.WP2_REMOVE = 'must-drop';
    t.after(() => { if (old === undefined) delete process.env.WP2_REMOVE; else process.env.WP2_REMOVE = old; });
    const code = await runWatch({
      dataDir, nodeId, runDir, source, round: 1, credentialVariable: null, env: {},
      argv: [process.execPath, '-e', 'process.stdout.write(process.env.WP2_REMOVE ?? "clean")'],
    });
    assert.equal(code, 0);
    const raw = await pool.readCapture({ run_dir: runDir, source, stream: 'stdout', offset: 0, bytes: 100 });
    assert.equal(raw.state, 'range');
    assert.equal(Buffer.from(raw.base64, 'base64').toString(), 'clean');
    assert.equal((await pool.references()).items[0].phase, 'sealed');
  });
});
