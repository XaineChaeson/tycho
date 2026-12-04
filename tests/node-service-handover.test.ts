// Guards remote Linux `systemd --user` node handover (`handover_service`), its Console HTTP
// route (`POST /api/machines/:id/handover-service`), and `tycho node service install --takeover`:
//   - rejects any extra arguments supplied to `handover_service` (strict zero-arg closed set);
//   - hard-asserts only the installation's own unambiguously owned `node` systemd unit is ever
//     touched (never `host` units, foreign units, duplicate entries, or mismatched dataDirs);
//   - refuses handover when worker rounds, remote lead turns, or other commands are active
//     without force-killing running rounds;
//   - refuses non-Linux, already-managed, uninstalled, permission-denied, or missing
//     `systemd-run` hosts without dangerous self-termination;
//   - never re-queues an unacknowledged `handover_service` across disconnect;
//   - translates legacy `0.2.64` unknown-command refusals into HTTP 501 with upgrade guidance;
//   - ensures `--takeover` validates flags, checks idle, installs/enables before stopping the
//     unmanaged holder, never force-kills on timeout, and skips takeover when already managed.
import './guard.ts';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import {
  buildSystemdHandoverArgs,
  HANDOVER_WAIT_SCRIPT,
  handoverSystemdNodeService,
  nameOf,
  ownerId,
  systemdUnit,
  type ServiceSpec,
} from '../cli/autostart.ts';
import { runCli } from '../cli/main.ts';
import { writeRecord } from '../cli/record.ts';
import type { ExecResult, System } from '../cli/system.ts';
import { CLIENT_LOCK, readClientHolder, writeOrigin } from '../node/cli.ts';
import { clientStopRequestedFor, createClient, factsOf, identityOf, writeToken } from '../node/client.ts';
import type { HostProcesses } from '../node/hostprocess.ts';
import { boxOf } from '../node/runbox.ts';
import { claimLock } from '../service/lock.ts';
import { createNodes } from '../service/nodes.ts';
import { NODE_PROTOCOL, type NodeCommand, type NodeHandoverServiceResult } from '../shared/node-protocol.ts';
import { isHandoverEligibleSystemdNodeService } from '../shared/service-manager.ts';
import { stage, tempDir } from './cli-helpers.ts';
import { consoleApp } from './console-helpers.ts';
import { NODES_TUNED, USER, fixture } from './helpers.ts';

function fakeLinuxNodeSetup(
  t: TestContext,
  opts: {
    activeState?: string;
    unitFileState?: string;
    mainPid?: number;
    showResult?: ExecResult;
    systemdRunVersion?: ExecResult;
    systemdRunExec?: ExecResult;
    legacyName?: boolean;
    role?: 'node' | 'host';
    unitContentOverride?: string;
    skipWriteUnit?: boolean;
  } = {},
) {
  const dir = tempDir(t, 'tycho-handover-');
  const home = join(dir, 'home');
  const dataDir = join(dir, 'data');
  mkdirSync(home, { recursive: true });
  mkdirSync(dataDir, { recursive: true });
  const role = opts.role ?? 'node';
  const spec: ServiceSpec = {
    program: [join(dir, 'prefix', 'bin', 'tycho')],
    dataDir,
    logFile: join(dataDir, role === 'node' ? 'node.log' : 'service.log'),
    role,
  };
  const calls: { file: string; args: string[] }[] = [];
  const unitName = opts.legacyName ? nameOf(role) : `${nameOf(role)}-${ownerId(spec)}`;
  const unitFile = join(home, '.config', 'systemd', 'user', `${unitName}.service`);
  if (!opts.skipWriteUnit) {
    mkdirSync(dirname(unitFile), { recursive: true });
    writeFileSync(unitFile, opts.unitContentOverride ?? systemdUnit(spec));
  }
  const activeState = opts.activeState ?? 'failed';
  const unitFileState = opts.unitFileState ?? 'enabled';
  const mainPid = opts.mainPid ?? 0;
  const sys: System = {
    platform: 'linux',
    env: { HOME: home, PATH: '/usr/bin:/bin', TYCHO_DATA: dataDir },
    home,
    user: 'runner',
    uid: 1000,
    execPath: process.execPath,
    nodeVersion: process.versions.node,
    release: '6.8.0',
    launch: () => null,
    exec(file, args) {
      calls.push({ file, args: [...args] });
      if (file === 'systemctl' && args[0] === '--user' && args[1] === 'is-enabled') {
        return { code: 0, stdout: `${unitFileState}\n`, stderr: '' };
      }
      if (file === 'systemctl' && args[0] === '--user' && args[1] === 'show') {
        return opts.showResult ?? {
          code: 0,
          stdout: `ActiveState=${activeState}\nUnitFileState=${unitFileState}\nMainPID=${mainPid}\n`,
          stderr: '',
        };
      }
      if (file === 'loginctl') {
        return { code: 0, stdout: 'Linger=yes\n', stderr: '' };
      }
      if (file === 'systemd-run' && args[0] === '--version') {
        return opts.systemdRunVersion ?? { code: 0, stdout: 'systemd 255\n', stderr: '' };
      }
      if (file === 'systemd-run') {
        return opts.systemdRunExec ?? { code: 0, stdout: 'Running as unit: transient.service\n', stderr: '' };
      }
      return { code: 0, stdout: '', stderr: '' };
    },
  };
  return { dir, home, dataDir, spec, unitName, unit: `${unitName}.service`, unitFile, sys, calls };
}

test('handoverSystemdNodeService: schedules detached transient unit for idle unmanaged Linux node', (t) => {
  const env = fakeLinuxNodeSetup(t, { activeState: 'failed' });
  const lockPath = join(env.dataDir, 'nodes', 'm', 'abc', CLIENT_LOCK);
  const result = handoverSystemdNodeService(env.sys, env.spec, { pid: 43210, lockPath, randomSuffix: 'a1b2c3d4' });
  assert.deepEqual(result, { ok: true, handed_over: true, unit: env.unit });
  const runCall = env.calls.find((c) => c.file === 'systemd-run' && c.args[0] === '--user');
  assert.ok(runCall, 'must invoke systemd-run --user');
  assert.ok(runCall.args.includes('--collect'), 'transient unit must pass --collect');
  assert.ok(runCall.args.includes('--unit=tycho-node-handover-43210-a1b2c3d4'));
  assert.deepEqual(runCall.args.slice(-3), ['43210', lockPath, env.unit]);
  assert.ok(HANDOVER_WAIT_SCRIPT.includes('reset-failed'));
  assert.ok(HANDOVER_WAIT_SCRIPT.includes("'start'"));
});

test('handoverSystemdNodeService: hard-refuses host units and host-owned unit files', (t) => {
  const hostEnv = fakeLinuxNodeSetup(t, { role: 'host', activeState: 'inactive' });
  const hostRes = handoverSystemdNodeService(hostEnv.sys, hostEnv.spec, { pid: 1234, lockPath: '/tmp/client.lock' });
  assert.equal(hostRes.ok, false);
  assert.equal(hostRes.handed_over, false);
  assert.equal(hostRes.reason, 'ownership_conflict');
  assert.equal(hostEnv.calls.filter((c) => c.file === 'systemd-run').length, 0);

  // Even if someone placed a host owner marker inside the node unit file, handover rejects it.
  const dir = tempDir(t, 'tycho-host-marker-');
  const nodeSpec: ServiceSpec = { program: [join(dir, 'bin', 'tycho')], dataDir: dir, logFile: join(dir, 'node.log'), role: 'node' };
  const hostSpec: ServiceSpec = { ...nodeSpec, role: 'host' };
  const tampered = fakeLinuxNodeSetup(t, { unitContentOverride: systemdUnit(hostSpec) });
  const tamperedRes = handoverSystemdNodeService(tampered.sys, tampered.spec, { pid: 1234, lockPath: '/tmp/client.lock' });
  assert.equal(tamperedRes.ok, false);
  assert.equal(tamperedRes.reason, 'ownership_conflict');
  assert.equal(tampered.calls.filter((c) => c.file === 'systemd-run').length, 0);

  // buildSystemdHandoverArgs itself rejects non-node unit names.
  assert.throws(
    () => buildSystemdHandoverArgs({ execPath: process.execPath, pid: 1, lockPath: '/tmp/l', unit: 'tycho.service', transientUnit: 'tycho-node-handover-1-ab' }),
    /非节点 systemd/,
  );
  assert.throws(
    () => buildSystemdHandoverArgs({ execPath: process.execPath, pid: 1, lockPath: '/tmp/l', unit: 'tycho-0123456789abcdef.service', transientUnit: 'tycho-node-handover-1-ab' }),
    /非节点 systemd/,
  );
});

test('handoverSystemdNodeService: rejects non-Linux, uninstalled, already-managed, permission denied, duplicate, and missing systemd-run', (t) => {
  const win = fakeLinuxNodeSetup(t);
  win.sys.platform = 'win32';
  assert.equal(handoverSystemdNodeService(win.sys, win.spec, { pid: 100, lockPath: 'x' }).reason, 'unsupported');

  const mac = fakeLinuxNodeSetup(t);
  mac.sys.platform = 'darwin';
  assert.equal(handoverSystemdNodeService(mac.sys, mac.spec, { pid: 100, lockPath: 'x' }).reason, 'unsupported');

  const notInstalled = fakeLinuxNodeSetup(t, { skipWriteUnit: true });
  assert.equal(handoverSystemdNodeService(notInstalled.sys, notInstalled.spec, { pid: 100, lockPath: 'x' }).reason, 'not_installed');

  const alreadyRunning = fakeLinuxNodeSetup(t, { activeState: 'active', mainPid: 999 });
  assert.equal(handoverSystemdNodeService(alreadyRunning.sys, alreadyRunning.spec, { pid: 100, lockPath: 'x' }).reason, 'already_managed');
  assert.equal(alreadyRunning.calls.filter((c) => c.file === 'systemd-run').length, 0);

  const activating = fakeLinuxNodeSetup(t, { activeState: 'activating' });
  const actRes = handoverSystemdNodeService(activating.sys, activating.spec, { pid: 100, lockPath: 'x' });
  assert.equal(actRes.reason, 'busy');
  assert.equal(actRes.busy, true);

  const denied = fakeLinuxNodeSetup(t, { showResult: { code: 1, stdout: '', stderr: 'Permission denied' } });
  assert.equal(handoverSystemdNodeService(denied.sys, denied.spec, { pid: 100, lockPath: 'x' }).reason, 'permission_denied');

  const noSystemdRun = fakeLinuxNodeSetup(t, { systemdRunVersion: { code: 127, stdout: '', stderr: 'spawnSync systemd-run ENOENT' } });
  const noRunRes = handoverSystemdNodeService(noSystemdRun.sys, noSystemdRun.spec, { pid: 100, lockPath: 'x' });
  assert.equal(noRunRes.ok, false);
  assert.equal(noRunRes.handed_over, false);
  assert.equal(noRunRes.reason, 'unsupported');

  const failedRun = fakeLinuxNodeSetup(t, { systemdRunExec: { code: 1, stdout: '', stderr: 'Failed to connect to bus' } });
  const failRes = handoverSystemdNodeService(failedRun.sys, failedRun.spec, { pid: 100, lockPath: 'x' });
  assert.equal(failRes.ok, false);
  assert.equal(failRes.handed_over, false);
  assert.equal(failRes.reason, 'unavailable');

  // Duplicate owned legacy + suffixed unit files must be refused.
  const dup = fakeLinuxNodeSetup(t);
  writeFileSync(join(dup.home, '.config', 'systemd', 'user', 'tycho-node.service'), systemdUnit(dup.spec));
  assert.equal(handoverSystemdNodeService(dup.sys, dup.spec, { pid: 100, lockPath: 'x' }).reason, 'ownership_conflict');
});

const IDLE_PROCS: HostProcesses = {
  alive: () => false,
  startOf: async () => undefined,
  descendants: async () => [],
  tagged: async () => [],
  endGroup: async () => {},
  endTree: async () => {},
};

test('node client handover_service: validates zero args, rejects when busy (worker run or lead turn), and cleanly stops poll when idle', async (t) => {
  const dataDir = tempDir(t, 'tycho-client-handover-');
  const identity = identityOf(dataDir);
  let handoverCalls = 0;
  const client = createClient({
    dataDir,
    origin: 'http://127.0.0.1:1',
    token: 'a'.repeat(64),
    facts: factsOf(identity, 'box'),
    procs: IDLE_PROCS,
    log: () => {},
    handoverService: () => {
      handoverCalls += 1;
      return { ok: true, handed_over: true, unit: 'tycho-node.service' };
    },
  });

  // Extra argument must be rejected before calling handoverService.
  await assert.rejects(
    () => client.execute({ id: 'c1', kind: 'handover_service', unit: 'tycho.service' } as unknown as NodeCommand),
    /不接受任何参数/,
  );
  assert.equal(handoverCalls, 0);

  // Active (unreadable/running) worker round blocks handover without invoking callback.
  const box = boxOf(dataDir, 'tasks/t-busy/runs/r-busy');
  mkdirSync(box.runDir, { recursive: true });
  mkdirSync(box.procDir, { recursive: true });
  writeFileSync(join(box.runDir, 'started'), '1\n');
  writeFileSync(join(box.procDir, 'watch.pid'), 'not-valid-json');
  const busyWorker = await client.execute({ id: 'c2', kind: 'handover_service' }) as NodeHandoverServiceResult;
  assert.equal(busyWorker.ok, false);
  assert.equal(busyWorker.handed_over, false);
  assert.equal(busyWorker.busy, true);
  assert.equal(busyWorker.reason, 'busy');
  assert.equal(handoverCalls, 0);
  rmSync(box.runDir, { recursive: true, force: true });

  // Active remote lead turn blocks handover.
  let releaseLead!: () => void;
  const leadDone = new Promise<void>((resolve) => { releaseLead = resolve; });
  const leadClient = createClient({
    dataDir,
    origin: 'http://127.0.0.1:1',
    token: 'a'.repeat(64),
    facts: factsOf(identity, 'box'),
    procs: IDLE_PROCS,
    log: () => {},
    fetch: async () => new Response(JSON.stringify({ tools_token: 'lead-tok' }), { status: 200, headers: { 'Content-Type': 'application/json' } }),
    leadTurn: {
      customRunner: async () => {
        await leadDone;
        return { ok: true, final_text: 'done' };
      },
    },
    handoverService: () => {
      handoverCalls += 1;
      return { ok: true, handed_over: true, unit: 'tycho-node.service' };
    },
  });
  await leadClient.execute({
    id: 'lt-1',
    kind: 'lead_turn_start',
    turn_id: 'turn-1',
    project_id: 'p1',
    lead_id: 'l1',
    executor: 'codex',
    local_access: 'readonly',
    system_prompt: 'sys',
    input_text: 'hi',
    marker: 'm1',
    tools_names: [],
    timeout_ms: 5_000,
  });
  const busyLead = await leadClient.execute({ id: 'c3', kind: 'handover_service' }) as NodeHandoverServiceResult;
  assert.equal(busyLead.ok, false);
  assert.equal(busyLead.busy, true);
  assert.equal(busyLead.reason, 'busy');
  assert.equal(handoverCalls, 0);
  releaseLead();
  await leadDone;

  // Poll loop end-to-end: reports handover result first, refuses concurrent start, exits loop cleanly with handedOver() === true.
  const reports: { command_id: string; ok: boolean; result?: unknown }[] = [];
  let pollCount = 0;
  const loopClient = createClient({
    dataDir,
    origin: 'http://127.0.0.1:1',
    token: 'a'.repeat(64),
    facts: factsOf(identity, 'box'),
    procs: IDLE_PROCS,
    log: () => {},
    executors: { questions: [] },
    skills: { enabled: false },
    handoverService: () => {
      handoverCalls += 1;
      return { ok: true, handed_over: true, unit: 'tycho-node-1234567890abcdef.service' };
    },
    fetch: async (input, init) => {
      const url = String(input);
      if (url.endsWith('/api/node/poll')) {
        pollCount += 1;
        return new Response(JSON.stringify({
          protocol: NODE_PROTOCOL,
          command: pollCount === 1 ? { id: 'ho-1', kind: 'handover_service' } : null,
          look_every_ms: 60_000,
          models_timeout_ms: 5_000,
          quota_timeout_ms: 5_000,
          sign_ins: [],
        }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      if (url.endsWith('/api/node/report')) {
        reports.push(JSON.parse(String(init?.body ?? '{}')));
        return new Response(JSON.stringify({ accepted: true }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      return new Response('{}', { status: 404 });
    },
  });
  await loopClient.run();
  assert.equal(pollCount, 1, 'poll loop must not issue another poll after handover_service succeeds');
  assert.equal(handoverCalls, 1);
  assert.equal(loopClient.handedOver(), true);
  assert.equal(loopClient.swapRequested(), false);
  assert.equal(reports.length, 1);
  assert.deepEqual(reports[0]?.result, { ok: true, handed_over: true, unit: 'tycho-node-1234567890abcdef.service' });

  // After handover begins, new start commands are refused immediately.
  const refusedStart = await loopClient.execute({
    id: 'st-1',
    kind: 'start',
    run_dir: 'tasks/t/runs/r',
    task_id: 't',
    run_id: 'r',
    round: 1,
    argv: ['true'],
    env: {},
    credential: null,
  }) as { code: number; error?: string };
  assert.equal(refusedStart.code, 2);
  assert.match(refusedStart.error ?? '', /交回 systemd 托管/);
});

test('nodes hub never re-queues an unacknowledged handover_service command after disconnect', async (t) => {
  const f = fixture(t);
  const nodes = createNodes({ ledger: f.ledger, ...NODES_TUNED, log: () => {} });
  const token = 'b'.repeat(64);
  const machine = f.ledger.joinMachine({
    id: 'linux-box',
    host: 'linux-box',
    nodeId: '0123456789abcdef0123456789abcdef',
    tokenHash: createHash('sha256').update(token).digest('hex'),
    platform: 'linux v24.0.0',
    source: null,
    ephemeral: false,
  }, USER);
  const ac = new AbortController();
  const facts = { node_id: machine.nodeId, name: machine.id, platform: 'linux v24.0.0', hostname: 'linux-box' };
  const firstPoll = nodes.poll(machine.id, { runs: [], facts }, ac.signal);
  const sendPromise = nodes.send(machine.id, { kind: 'handover_service' }, 5_000);
  const delivered = await firstPoll;
  assert.equal(delivered?.kind, 'handover_service');

  // Client disconnects before acknowledging cursor (e.g. already exited during handover).
  ac.abort();
  await assert.rejects(() => sendPromise, /不自动重发/);

  // Reconnecting systemd client must receive null, NOT a duplicate handover_service.
  const ac2 = new AbortController();
  const secondPoll = nodes.poll(machine.id, { runs: [], facts, cursor: null }, ac2.signal);
  ac2.abort();
  assert.equal(await secondPoll, null);
});

test('POST /api/machines/:id/handover-service enforces auth, eligibility, zero-arg forwarding, and legacy 0.2.64 501 error', async (t) => {
  const f = fixture(t);
  const nodes = createNodes({ ledger: f.ledger, ...NODES_TUNED, log: () => {} });
  const app = await consoleApp(t, { f, nodes });
  const { token: poolToken } = app.f.ledger.nodePools.createPool({ id: 'p-test', name: 'Test Pool' }, USER);
  const nodeToken = 'c'.repeat(64);
  const machine = app.f.ledger.joinMachine({
    id: 'resident-linux',
    host: 'resident-linux',
    nodeId: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
    tokenHash: createHash('sha256').update(nodeToken).digest('hex'),
    platform: 'linux v24.0.0',
    source: null,
    ephemeral: false,
  }, USER);
  const facts = { node_id: machine.nodeId, name: machine.id, platform: 'linux v24.0.0', hostname: 'resident-linux' };

  // Auth protection: anonymous, node token, and pool token are all rejected with 401.
  assert.equal((await fetch(`${app.url}/api/machines/${machine.id}/handover-service`, { method: 'POST' })).status, 401);
  assert.equal((await fetch(`${app.url}/api/machines/${machine.id}/handover-service`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${nodeToken}` },
  })).status, 401);
  assert.equal((await fetch(`${app.url}/api/machines/${machine.id}/handover-service`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${poolToken}` },
  })).status, 401);

  // Missing machine -> 404.
  assert.equal((await app.post('/api/machines/no-such-box/handover-service', {})).status, 404);

  // Offline machine -> 409.
  assert.equal((await app.post(`/api/machines/${machine.id}/handover-service`, {})).status, 409);

  const pollOnce = (service_manager?: unknown) => {
    const ac = new AbortController();
    const p = nodes.poll(machine.id, { runs: [], facts, ...(service_manager === undefined ? {} : { service_manager }) }, ac.signal);
    return { p, ac };
  };

  // Online without service_manager -> 409.
  const h1 = pollOnce();
  assert.equal((await app.post(`/api/machines/${machine.id}/handover-service`, {})).status, 409);
  h1.ac.abort();
  await h1.p;

  // Online with only host service (never touch host!) -> 409.
  const hostOnly = {
    observed_at: '2026-12-04T00:00:00.000Z',
    services: [{ role: 'host', manager: 'systemd', entry: 'tycho', installed: true, enabled: true, running: false, main_pid: null }],
  };
  assert.equal(isHandoverEligibleSystemdNodeService(hostOnly.services[0] as never, true), false);
  const h2 = pollOnce(hostOnly);
  assert.equal((await app.post(`/api/machines/${machine.id}/handover-service`, {})).status, 409);
  h2.ac.abort();
  await h2.p;

  // Non-systemd (launchd) -> 409.
  const macObs = {
    observed_at: '2026-12-04T00:00:00.000Z',
    services: [{ role: 'node', manager: 'launchd', entry: 'tycho-node', installed: true, enabled: true, running: false, main_pid: null }],
  };
  const h3 = pollOnce(macObs);
  assert.equal((await app.post(`/api/machines/${machine.id}/handover-service`, {})).status, 409);
  h3.ac.abort();
  await h3.p;

  // Already running under systemd -> 409.
  const managedObs = {
    observed_at: '2026-12-04T00:00:00.000Z',
    services: [{ role: 'node', manager: 'systemd', entry: 'tycho-node', installed: true, enabled: true, running: true, main_pid: 42 }],
  };
  const h4 = pollOnce(managedObs);
  assert.equal((await app.post(`/api/machines/${machine.id}/handover-service`, {})).status, 409);
  h4.ac.abort();
  await h4.p;

  // Eligible unmanaged Linux systemd node -> happy path sends strictly zero-arg command.
  const unmanagedObs = {
    observed_at: '2026-12-04T00:00:00.000Z',
    services: [{ role: 'node', manager: 'systemd', entry: 'tycho-node', installed: true, enabled: true, running: false, main_pid: null }],
  };
  const h5 = pollOnce(unmanagedObs);
  const reqOk = app.post(`/api/machines/${machine.id}/handover-service`, { unit: 'tycho.service', cmd: 'rm -rf /' });
  const cmd5 = await h5.p;
  assert.ok(cmd5);
  assert.deepEqual(Object.keys(cmd5).sort(), ['id', 'kind'], 'must never forward caller-supplied arguments');
  assert.equal(cmd5.kind, 'handover_service');
  nodes.report(machine.id, cmd5.id, true, { ok: true, handed_over: true, unit: 'tycho-node.service' });
  const resOk = await reqOk;
  assert.equal(resOk.status, 200);
  assert.deepEqual(await resOk.json(), { ok: true, handed_over: true, machine_id: machine.id, unit: 'tycho-node.service' });

  // Busy response -> 409.
  const h6 = pollOnce(unmanagedObs);
  const reqBusy = app.post(`/api/machines/${machine.id}/handover-service`, {});
  const cmd6 = await h6.p;
  nodes.report(machine.id, cmd6!.id, true, { ok: false, handed_over: false, busy: true, reason: 'busy', error: '本机有 1 个活跃任务' });
  assert.equal((await reqBusy).status, 409);

  // Legacy 0.2.64 node returning unknown command -> HTTP 501 with upgrade hint.
  const h7 = pollOnce(unmanagedObs);
  const reqOld = app.post(`/api/machines/${machine.id}/handover-service`, {});
  const cmd7 = await h7.p;
  nodes.report(machine.id, cmd7!.id, false, undefined, `主机发来一条不认识的命令：${JSON.stringify(cmd7)}`);
  const resOld = await reqOld;
  assert.equal(resOld.status, 501);
  assert.match(((await resOld.json()) as { error: string }).error, /升级节点版本/);
});

test('tycho node service install --takeover parses flags strictly and handles idle/busy/already-managed/failure cases', async (t) => {
  // Helper to stage a fake Linux CLI installation with joined node identity.
  const setupLinuxCli = (opts: {
    activeState?: string;
    daemonReloadFail?: boolean;
    onStart?: (identityDir: string) => void;
    releaseOnStop?: boolean;
  } = {}) => {
    const s = stage(t, {
      platform: 'linux',
      respond({ file, args }) {
        if (file === 'systemctl' && args[0] === '--user' && args[1] === 'daemon-reload') {
          return opts.daemonReloadFail ? { code: 1, stdout: '', stderr: 'Failed to connect to bus' } : { code: 0, stdout: '', stderr: '' };
        }
        if (file === 'systemctl' && args[0] === '--user' && args[1] === 'enable') {
          return { code: 0, stdout: '', stderr: '' };
        }
        if (file === 'systemctl' && args[0] === '--user' && args[1] === 'is-enabled') {
          return { code: 0, stdout: 'enabled\n', stderr: '' };
        }
        if (file === 'systemctl' && args[0] === '--user' && args[1] === 'show') {
          return {
            code: 0,
            stdout: `ActiveState=${opts.activeState ?? 'failed'}\nUnitFileState=enabled\nMainPID=${opts.activeState === 'active' ? process.pid : 0}\n`,
            stderr: '',
          };
        }
        if (file === 'systemctl' && args[0] === '--user' && args[1] === 'reset-failed') {
          return { code: 0, stdout: '', stderr: '' };
        }
        if (file === 'systemctl' && args[0] === '--user' && args[1] === 'start') {
          opts.onStart?.(identity.dir);
          return { code: 0, stdout: '', stderr: '' };
        }
        if (file === 'loginctl') return { code: 0, stdout: 'Linger=yes\n', stderr: '' };
        return { code: 0, stdout: '', stderr: '' };
      },
    });
    const prefix = join(s.dir, 'prefix');
    const appRoot = join(prefix, 'versions', '0.2.64');
    mkdirSync(appRoot, { recursive: true });
    writeFileSync(join(appRoot, 'package.json'), JSON.stringify({ name: 'tycho', version: '0.2.64', engines: { node: '>=24.3.0' } }));
    writeRecord(prefix, { files: ['versions/0.2.64'], paths: [] });
    s.cli.appRoot = appRoot;
    s.cli.timing = { pollMs: 10, stopWaitMs: 250, startWaitMs: 250 };
    const identity = identityOf(s.dataDir);
    writeToken(identity, 'd'.repeat(64));
    writeOrigin(identity, 'https://host.example');
    return { s, identity, lockPath: join(identity.dir, CLIENT_LOCK) };
  };

  // 1. Flag validation: --takeover=1, wrong subcommand, host service install -> exit 2.
  const v = setupLinuxCli();
  assert.equal(await runCli(['node', 'service', 'install', '--takeover=1'], v.s.cli), 2);
  assert.equal(await runCli(['node', 'service', 'start', '--takeover'], v.s.cli), 2);
  assert.equal(await runCli(['service', 'install', '--takeover'], v.s.cli), 2);

  // 2. Without --takeover: preserves running holder and hints --takeover.
  const keep = setupLinuxCli();
  assert.equal(claimLock(keep.lockPath, () => {}), null);
  assert.equal(await runCli(['node', 'service', 'install'], keep.s.cli), 0);
  assert.equal(clientStopRequestedFor(keep.identity, process.pid), false);
  assert.match(keep.s.out.join('\n'), /--takeover/);

  // 3. With --takeover when busy (unreadable/live run): refuses without writing stop file.
  const busy = setupLinuxCli();
  assert.equal(claimLock(busy.lockPath, () => {}), null);
  const busyBox = boxOf(busy.s.dataDir, 'tasks/t1/runs/r1');
  mkdirSync(busyBox.runDir, { recursive: true });
  mkdirSync(busyBox.procDir, { recursive: true });
  writeFileSync(join(busyBox.runDir, 'started'), '1\n');
  writeFileSync(join(busyBox.procDir, 'watch.pid'), '{bad');
  assert.equal(await runCli(['node', 'service', 'install', '--takeover'], busy.s.cli), 1);
  assert.equal(clientStopRequestedFor(busy.identity, process.pid), false);
  assert.match(busy.s.err.join('\n'), /拒绝停止/);

  // 4. With --takeover when unit is already running: syncs definition without stopping.
  const managed = setupLinuxCli({ activeState: 'active' });
  assert.equal(claimLock(managed.lockPath, () => {}), null);
  // First write the owned unit file so observe() sees installed=true, running=true.
  assert.equal(await runCli(['node', 'service', 'install'], managed.s.cli), 0);
  managed.s.out.length = 0;
  assert.equal(await runCli(['node', 'service', 'install', '--takeover'], managed.s.cli), 0);
  assert.equal(clientStopRequestedFor(managed.identity, process.pid), false);
  assert.match(managed.s.out.join('\n'), /无需接管/);

  // 5. With --takeover when systemd daemon-reload fails: does NOT stop running client.
  const broken = setupLinuxCli({ daemonReloadFail: true });
  assert.equal(claimLock(broken.lockPath, () => {}), null);
  assert.equal(await runCli(['node', 'service', 'install', '--takeover'], broken.s.cli), 1);
  assert.equal(clientStopRequestedFor(broken.identity, process.pid), false);

  // 6. With --takeover when holder is on another machine: refuses without stopping.
  const remote = setupLinuxCli();
  writeFileSync(remote.lockPath, `${JSON.stringify({ pid: process.pid, machine: 'other-machine-id-xyz', hostname: 'other-host' })}\n`);
  assert.equal(await runCli(['node', 'service', 'install', '--takeover'], remote.s.cli), 1);
  assert.equal(clientStopRequestedFor(remote.identity, process.pid), false);

  // 7. With --takeover when idle holder exits on stop mark: installs first, stops gracefully, reset-failed + start, waits for new holder.
  let startedByManager = false;
  const happy = setupLinuxCli({
    activeState: 'failed',
    onStart(idDir) {
      startedByManager = true;
      claimLock(join(idDir, CLIENT_LOCK), () => {});
    },
  });
  assert.equal(claimLock(happy.lockPath, () => {}), null);
  const watcher = setInterval(() => {
    if (clientStopRequestedFor(happy.identity, process.pid)) {
      clearInterval(watcher);
      rmSync(happy.lockPath, { force: true });
    }
  }, 5);
  try {
    const code = await runCli(['node', 'service', 'install', '--takeover'], happy.s.cli);
    assert.equal(code, 0, happy.s.err.join('\n'));
    assert.equal(startedByManager, true);
    assert.ok(readClientHolder(happy.identity), 'replacement client holds lock');
    const verbs = happy.s.calls.filter((c) => c.file === 'systemctl').map((c) => c.args[1]);
    assert.ok(verbs.includes('enable'));
    assert.ok(verbs.includes('reset-failed'));
    assert.ok(verbs.includes('start'));
    assert.ok(verbs.indexOf('enable') < verbs.indexOf('start'));
  } finally {
    clearInterval(watcher);
  }

  // 8. With --takeover when holder refuses to exit before stopWaitMs: returns 1 without starting duplicate unit.
  let startedOnTimeout = false;
  const stuck = setupLinuxCli({
    activeState: 'failed',
    onStart() { startedOnTimeout = true; },
  });
  assert.equal(claimLock(stuck.lockPath, () => {}), null);
  const timeoutCode = await runCli(['node', 'service', 'install', '--takeover'], stuck.s.cli);
  assert.equal(timeoutCode, 1);
  assert.equal(startedOnTimeout, false);
  assert.ok(existsSync(join(stuck.identity.dir, 'stop')));
  assert.equal(readFileSync(join(stuck.identity.dir, 'stop'), 'utf8').trim(), String(process.pid));
});
