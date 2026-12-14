// C-04 counterexample & registry-backed executor-status tests:
// Prevents unregistered, empty, prototype-inherited, or non-worker executors from ever
// passing ownLoginHere / fitsHere / accountHere / reportedAuthState (even with logged_in: true),
// while preserving built-in executor local & managed contracts and revocation semantics.
import './guard.ts';
import assert from 'node:assert/strict';
import test from 'node:test';
import { ADAPTERS } from '../adapters/all.ts';
import { registerTestAdapter } from '../adapters/registry.ts';
import type { AdapterCapabilities } from '../shared/adapter-capabilities.ts';
import type { NodeExecutorStatus } from '../shared/node-protocol.ts';
import { accountHere, fitsHere, ownLoginHere, reportedAuthState, unusableHere } from '../service/executor-status.ts';
import { createDispatcher } from '../service/dispatcher.ts';
import { createMachines } from '../service/machines.ts';
import { createNodes } from '../service/nodes.ts';
import { capabilities as baseCaps } from './fixtures/fake-adapter/capabilities.ts';
import { fixture, NODES_TUNED } from './helpers.ts';

const USER = { actor: 'console' as const };

function makeStatus(executor: string, over: Partial<NodeExecutorStatus> = {}): NodeExecutorStatus {
  return {
    executor,
    installed: true,
    version: '1.0.0',
    logged_in: null,
    ...over,
  };
}

test('C-04: unknown, empty, whitespace, and prototype-inherited executor names fail closed everywhere', () => {
  const badNames = [
    'unknown-unregistered-exec',
    '',
    '   ',
    ' codex',
    'codex ',
    'constructor',
    'toString',
    '__proto__',
    'valueOf',
    'hasOwnProperty',
  ];
  const loginValues: (boolean | null | undefined)[] = [true, null, false, undefined];

  for (const name of badNames) {
    for (const logged_in of loginValues) {
      const status = makeStatus(name, { logged_in: logged_in as boolean | null });
      assert.equal(ownLoginHere(status), false, `ownLoginHere(${JSON.stringify(name)}, logged_in=${String(logged_in)}) must be false`);
      assert.notEqual(unusableHere(status), undefined, `unusableHere(${JSON.stringify(name)}) must refuse unregistered executor`);
      assert.equal(fitsHere(status, {}), false, `fitsHere(${JSON.stringify(name)}, {}) must be false`);
      assert.equal(fitsHere(status, { account: true }), false, `fitsHere(${JSON.stringify(name)}, managed) must be false`);
      assert.equal(accountHere(status, undefined).ok, false, `accountHere(${JSON.stringify(name)}) must fail closed`);
      assert.notEqual(reportedAuthState(status), 'signed_in', `reportedAuthState(${JSON.stringify(name)}) must never report signed_in`);
    }
  }
});

test('C-04: WP0 registry & capabilities govern test adapters, missing probe declarations, unknown logged_in values, and removal', () => {
  const withExplicitProbe = registerTestAdapter('fake-explicit-login', {
    ...ADAPTERS.codex!,
    capabilities: { ...baseCaps, roles: { ...baseCaps.roles, worker: true } },
  });
  const withImplicitProbe = registerTestAdapter('fake-implicit-login', {
    ...ADAPTERS.dsh!,
    capabilities: { ...baseCaps, roles: { ...baseCaps.roles, worker: true } },
  });
  const withoutProbe = registerTestAdapter('fake-no-probe', {
    ...ADAPTERS.dsh!,
    probe: undefined,
    loginStatus: undefined,
    capabilities: { ...baseCaps, roles: { ...baseCaps.roles, worker: true } },
  });
  const noWorkerCaps: AdapterCapabilities = {
    ...baseCaps,
    roles: { worker: false, lead: false, review: false, sideAsk: false },
  };
  const workerDisabled = registerTestAdapter('fake-worker-disabled', {
    ...ADAPTERS.dsh!,
    capabilities: noWorkerCaps,
  });

  try {
    // 1. Registered adapter with explicit loginStatus: requires logged_in === true.
    assert.equal(ownLoginHere(makeStatus('fake-explicit-login', { logged_in: true })), true);
    assert.equal(ownLoginHere(makeStatus('fake-explicit-login', { logged_in: null })), false);
    assert.equal(ownLoginHere(makeStatus('fake-explicit-login', { logged_in: false })), false);
    assert.equal(ownLoginHere(makeStatus('fake-explicit-login', { logged_in: 'yes' as unknown as boolean })), false);
    assert.equal(fitsHere(makeStatus('fake-explicit-login', { logged_in: null }), { account: true }), true);

    // 2. Registered adapter with probe and no loginStatus: null/true usable, false or unknown non-boolean rejected.
    assert.equal(ownLoginHere(makeStatus('fake-implicit-login', { logged_in: null })), true);
    assert.equal(ownLoginHere(makeStatus('fake-implicit-login', { logged_in: true })), true);
    assert.equal(ownLoginHere(makeStatus('fake-implicit-login', { logged_in: false })), false);
    assert.equal(ownLoginHere(makeStatus('fake-implicit-login', { logged_in: 'unknown' as unknown as boolean })), false);
    assert.equal(fitsHere(makeStatus('fake-implicit-login', { logged_in: null }), {}), true);

    // 3. Registered adapter missing probe declaration: cannot infer logged_in from null or unprobed reports.
    assert.equal(ownLoginHere(makeStatus('fake-no-probe', { logged_in: null })), false);
    assert.equal(ownLoginHere(makeStatus('fake-no-probe', { logged_in: true })), false);
    assert.equal(reportedAuthState(makeStatus('fake-no-probe', { logged_in: true })), 'unusable');

    // 4. Registered adapter with roles.worker === false: ineligible for local login or dispatch.
    assert.equal(ownLoginHere(makeStatus('fake-worker-disabled', { logged_in: true })), false);
    assert.equal(ownLoginHere(makeStatus('fake-worker-disabled', { logged_in: null })), false);
    assert.equal(fitsHere(makeStatus('fake-worker-disabled', { logged_in: true }), {}), false);
    assert.equal(accountHere(makeStatus('fake-worker-disabled', { logged_in: true }), undefined).ok, false);
  } finally {
    withExplicitProbe();
    withImplicitProbe();
    withoutProbe();
    workerDisabled();
  }

  // 5. After unregistering (revoking test adapter), previously passing statuses immediately fail closed.
  assert.equal(ownLoginHere(makeStatus('fake-explicit-login', { logged_in: true })), false);
  assert.equal(fitsHere(makeStatus('fake-explicit-login', { logged_in: true }), { account: true }), false);
  assert.equal(ownLoginHere(makeStatus('fake-implicit-login', { logged_in: null })), false);
});

test('C-04: preserves known built-in executors for local and managed accounts plus revocation', async (t) => {
  // Known built-ins with explicit loginStatus (claude, codex).
  for (const exec of ['claude', 'codex'] as const) {
    assert.equal(ownLoginHere(makeStatus(exec, { logged_in: true })), true);
    assert.equal(ownLoginHere(makeStatus(exec, { logged_in: null })), false);
    assert.equal(ownLoginHere(makeStatus(exec, { logged_in: false })), false);
    assert.equal(fitsHere(makeStatus(exec, { logged_in: false }), { account: true }), true, 'managed account does not depend on local logged_in');
    assert.equal(fitsHere(makeStatus(exec, { installed: false }), { account: true }), false);
  }

  // Known built-ins with probe and without loginStatus (dsh, gemini).
  for (const exec of ['dsh', 'gemini'] as const) {
    assert.equal(ownLoginHere(makeStatus(exec, { logged_in: null })), true);
    assert.equal(ownLoginHere(makeStatus(exec, { logged_in: true })), true);
    assert.equal(ownLoginHere(makeStatus(exec, { logged_in: false })), false);
    assert.equal(fitsHere(makeStatus(exec, { installed: false }), { account: true }), false);
  }

  // Unreported status (null) semantics remain unchanged.
  assert.equal(ownLoginHere(null), false);
  assert.equal(unusableHere(null), undefined);
  assert.deepEqual(accountHere(null, undefined), { ok: true });
  assert.equal(fitsHere(null, {}), true);

  // Real nodes + ledger: unregistered executors in node probe reports are never auto-adopted,
  // and revoking a local login or machine grant blocks dispatch cleanly.
  const f = fixture(t);
  const machine = f.ledger.joinMachine({
    id: 'desk-c04',
    host: 'desk-c04',
    nodeId: 'node-c04',
    tokenHash: 'hash-c04',
    platform: 'linux',
    ephemeral: false,
    source: null,
  }, USER);
  f.ledger.setProjectMachines(f.projectId, [machine.uid], USER);

  const machines = createMachines({ ledger: f.ledger });
  const nodes = createNodes({
    ...NODES_TUNED,
    ledger: f.ledger,
    pollHoldMs: () => 1,
    commandTimeoutMs: () => 200,
    joinTtlMs: () => 60_000,
    gapSlackMs: () => 10_000,
    log: () => {},
  });

  await nodes.poll(machine.id, {
    runs: [],
    facts: { node_id: machine.nodeId, name: machine.id, platform: 'linux', hostname: machine.id },
    executors: {
      at: new Date().toISOString(),
      executors: [
        makeStatus('unknown-unregistered-exec', { logged_in: true }),
        makeStatus('constructor', { logged_in: null }),
        makeStatus('codex', { logged_in: true }),
      ],
    },
  });

  const adopted = f.ledger.listMachineLogins().filter((l) => l.machine === machine.id);
  assert.deepEqual(adopted.map((l) => l.executor), ['codex'], 'only registered verified executor may be auto-adopted');

  // Revoke local codex login (owner delete) and verify re-reporting does not re-adopt.
  f.ledger.deleteMachineLogin(machine.id, 'codex', USER);
  await nodes.poll(machine.id, {
    runs: [],
    facts: { node_id: machine.nodeId, name: machine.id, platform: 'linux', hostname: machine.id },
    executors: {
      at: new Date(Date.now() + 1000).toISOString(),
      executors: [makeStatus('codex', { logged_in: true })],
    },
  });
  assert.equal(f.ledger.getMachineLogin(machine.id, 'codex'), undefined, 'owner-deleted machine login stays revoked');

  // Managed account dispatch works while machine is authorized (even if machine-local logged_in is false),
  // and stops after project revokes machine grant or when an executor is unregistered.
  await nodes.poll(machine.id, {
    runs: [],
    facts: { node_id: machine.nodeId, name: machine.id, platform: 'linux', hostname: machine.id },
    executors: {
      at: new Date(Date.now() + 2000).toISOString(),
      executors: [
        makeStatus('codex', { logged_in: false }),
        makeStatus('unknown-unregistered-exec', { logged_in: true }),
      ],
    },
  });
  const managedCodexId = 'managed-codex-c04';
  f.ledger.putAccount({
    id: managedCodexId,
    name: 'Managed Codex',
    executor: 'codex',
    tiers: { standard: { kind: 'content', text: '' } },
  }, USER, 'cred-ref-c04');
  const managedCodex = f.ledger.getAccount(managedCodexId)!;
  f.ledger.setProjectLogins(f.projectId, [managedCodexId], USER, 'selected');
  const task = f.queuedTask();
  const dispatcher = createDispatcher({
    ledger: f.ledger,
    runner: { launch: async () => {}, watch: async () => {}, findMachine: async () => undefined, lostCandidates: () => [], presume: () => {}, sweep: async () => {} } as never,
    logins: {
      get: (id) => (id === managedCodexId ? managedCodex : undefined),
      list: () => [managedCodex],
    },
    machines,
    executors: ADAPTERS,
    wikiLimits: () => ({ maxFiles: 1, maxChars: 1000, maxFileChars: 1000 }) as never,
    runTimeoutMs: () => 60_000,
    lostGraceMs: () => 60_000,
    frontLead: () => 0,
    usageWarnAt: () => 0.85,
    connected: (id) => id === machine.id,
    outputReady: () => true,
    reported: (id, exec) => nodes.reportedExecutors(id)?.executors.find((e) => e.executor === exec) ?? null,
  });
  const beforeRevoke = dispatcher.diagnostics(task);
  assert.equal(beforeRevoke.prediction?.login_id, managedCodexId, 'registered managed codex wins on authorized machine even when machine-local logged_in is false');

  // Revoke project authorization for desk-c04 by scoping project machines away from it -> prediction disappears (fail closed).
  const other = f.ledger.joinMachine({
    id: 'other-c04',
    host: 'other-c04',
    nodeId: 'node-other-c04',
    tokenHash: 'hash-other-c04',
    platform: 'linux',
    ephemeral: false,
    source: null,
  }, USER);
  f.ledger.setProjectMachines(f.projectId, [other.uid], USER);
  const afterMachineRevoke = dispatcher.diagnostics(task);
  assert.equal(afterMachineRevoke.prediction, null, 'revoking project machine grant must block managed dispatch');

  // Restore machine grant, then revoke login grant -> prediction also disappears.
  f.ledger.setProjectMachines(f.projectId, [machine.uid], USER);
  assert.equal(dispatcher.diagnostics(task).prediction?.login_id, managedCodexId);
  f.ledger.setProjectLogins(f.projectId, [], USER, 'selected');
  assert.equal(dispatcher.diagnostics(task).prediction, null, 'revoking project login grant must block managed dispatch');
});
