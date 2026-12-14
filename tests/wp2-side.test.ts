// Unregistered and Worker-only executors must not inherit a Lead command, login or tier.
import './guard.ts';
import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { mkdtempSync, existsSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { runSideAsk } from '../service/side-ask.ts';
import { pickRemoteFallbackExecutor, resolveRouterTarget } from '../service/router-placement.ts';
import { routerTierProblem } from '../service/router-quota-target.ts';
import { deploymentFacts } from '../service/doctor.ts';
import { routerCommand } from '../service/router-commands.ts';
import { withFakeAdapters } from './wp2-fixture.ts';
import { registeredAdapter } from '../adapters/access.ts';
import { fixture, USER } from './helpers.ts';
import { routerTargetReader } from '../service/router-target-reader.ts';

const context = { projectName: '隔离测试', recentMessages: [], recentTasks: [] };
const input = { question: '请复述本句' };

test('C-01/02: registered driver and child serve Side Ask. On revocation the same launch is denied', async () => {
  const executor = 'fake-full';
  const launch = await withFakeAdapters(async () => {
    const { command, args } = routerCommand(executor);
    const spec = { executor, claude: [command, ...args] };
    const result = await runSideAsk(spec, context, input);
    assert.equal(result.executor, executor);
    assert.equal(result.answer, input.question);
    const worker = { executor: 'fake-worker-only', claude: spec.claude };
    await assert.rejects(runSideAsk(worker, context, input), /CAPABILITY_UNSUPPORTED/);
    assert.throws(() => routerCommand(worker.executor), /ROLE_NOT_ALLOWED/);
    const adapter = registeredAdapter(executor)!;
    adapter.roles.sideAsk = false;
    await assert.rejects(runSideAsk(spec, context, input), /CAPABILITY_UNSUPPORTED/);
    adapter.roles.sideAsk = true;
    delete adapter.sideAsk;
    await assert.rejects(runSideAsk(spec, context, input), /CAPABILITY_UNSUPPORTED/);
    return spec;
  });
  await assert.rejects(runSideAsk(launch, context, input), /EXECUTOR_UNKNOWN/);
});

test('C-01/02: the Lead chooser checks roles and ambient-login permission before ranking', () =>
  withFakeAdapters(async () => {
    const candidate = { executor: 'fake-full', installed: true, usable: true,
      loggedIn: true, configured: true, exhausted: false, slotRank: 0 as const };
    const worker = { ...candidate, executor: 'fake-worker-only' };
    assert.equal(pickRemoteFallbackExecutor([worker, candidate], worker.executor), candidate.executor);
    assert.equal(pickRemoteFallbackExecutor([worker, { ...candidate, configured: false }], null), null);
    const value = { kind: 'content' as const, text: '' };
    assert.match(routerTierProblem(worker.executor, 'standard', value) ?? '', /ROLE_NOT_ALLOWED/);
    assert.equal(routerTierProblem(candidate.executor, 'standard', value), undefined);
  }));

test('C-01/02: machine placement enumerates currently registered Leads and rechecks the login grant', t =>
  withFakeAdapters(async () => {
    const { ledger, projectId } = fixture(t);
    const machine = 'h1';
    ledger.setProjectPlacement(projectId, { placement_mode: 'machine', placement_machines: [ledger.getMachine(machine)!.uid] }, USER);
    const executors = ['fake-worker-only', 'fake-full'].map(executor => {
      ledger.putMachineLogin({ machine, executor, tiers: { standard: { kind: 'content', text: '' } } }, USER);
      return { executor, installed: true, logged_in: true, version: '1.0.0' };
    });
    const logins = { list: () => ledger.listMachineLogins(), get: (id: string) => ledger.getMachineLoginById(id) };
    const read = routerTargetReader(ledger, logins, { connected: () => true, supportsLeadTurns: () => true,
      reportedExecutors: () => ({ at: new Date().toISOString(), executors }) });
    const choice = { account: '', tier: 'standard', source: 'global' } as const;
    const full = ledger.getMachineLogin(machine, 'fake-full')!;
    const worker = ledger.getMachineLogin(machine, 'fake-worker-only')!;
    ledger.setProjectLogins(projectId, [full.id, worker.id], USER);
    assert.equal(read(projectId, null, choice).account_id, full.id);
    const incompatible = read(projectId, null, { ...choice, account: worker.id });
    assert.match(incompatible.problem ?? '', /ROLE_NOT_ALLOWED/);
    assert.equal(incompatible.substituted, null);
    ledger.setProjectLogins(projectId, [worker.id], USER);
    const denied = read(projectId, null, choice);
    assert.equal(denied.account_id, null);
    assert.ok(denied.problem);
  }));

test('C-04: unknown Side Ask cannot start a process even when a command is provided', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'wp2-ask-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const marker = join(dir, 'called');
  const claude = [process.execPath, '-e', `require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'called')`, '--'];
  for (const executor of ['unknown-unregistered-exec', 'constructor', 'toString', '__proto__']) {
    assert.throws(() => routerCommand(executor), /EXECUTOR_UNKNOWN/);
    await assert.rejects(runSideAsk({ executor, claude }, context, input), /EXECUTOR_UNKNOWN/);
    assert.equal(existsSync(marker), false);
  }
});

test('C-04: unknown Lead cannot pass tier validation or be inherited from a machine', () => {
  const executor = 'unknown-unregistered-exec';
  assert.match(routerTierProblem(executor, 'standard', { kind: 'content', text: '' }) ?? '', /EXECUTOR_UNKNOWN/);
  assert.equal(pickRemoteFallbackExecutor([
    { executor, installed: true, usable: true, loggedIn: true, configured: true, exhausted: false, slotRank: 0 },
  ], executor), null);
  const target = resolveRouterTarget({
    location: { mode: 'machine', machineId: 'box', machineUid: 'uid', localAccess: 'readonly' },
    choice: { account: '', tier: 'standard', source: 'project' }, leadId: null, hostId: 'host',
    hostUid: 'host-uid', sources: [], fallback: { id: 'account', name: 'Account', executor }, exhausted: false,
  });
  assert.ok(target.problem);
  assert.equal(target.account_id, null);
});

test('C-04: unknown Lead diagnostics cannot report another login as healthy', () => {
  const facts = deploymentFacts({
    listening: { host: 'localhost', port: 8000 }, dataDir: 'example', launched: null,
    saved: { executor: 'unknown-unregistered-exec', cli: null, account: '', token: false, tier: null },
    claude: { path: null, command: null, problem: null, login: { loggedIn: true, detail: 'different-account' } },
  });
  assert.doesNotMatch(JSON.stringify(facts), /different-account|Claude/);
  assert.match(JSON.stringify(facts), /unknown-unregistered-exec/);
});
