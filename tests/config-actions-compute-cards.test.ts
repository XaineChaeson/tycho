// Guards the Wave B3 contract, piece by piece:
//   - the compute / accounts / pools / machines / executors domains are real actions with the tier,
//     the CAS and the honest undo each one promises (a raw credential or a plaintext cloud key is
//     refused fail-closed and redirected to the card that accepts it);
//   - all 17 `action_card` kinds have a real backend: the 12 single-step ones write through the
//     existing services, the 5 interactive ones only complete after the server saw the flow end;
//   - a one-time plaintext (pool token, inbound signing key) exists in the `no-store` HTTP answer
//     exactly once and is written nowhere;
//   - `service/config-route-manifest.ts` holds zero `pending_wave_b` entries.
import './guard.ts';
import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { ADAPTERS } from '../adapters/all.ts';
import { ACTION_CARD_TICKET_HEADER, type ActionCardKind } from '../shared/config-parity.ts';
import { normalizeExecutorAutoUpdatePolicy, type ExecutorAutoUpdatePolicy } from '../shared/executor-updates.ts';
import { createAccounts } from '../service/accounts.ts';
import { createActionCards } from '../service/action-cards.ts';
import { createCardHandlers, type CardServices } from '../service/config-actions/cards.ts';
import { createConfigActions, type HostOpsServices } from '../service/config-actions/index.ts';
import { createConfigProposals } from '../service/config-proposals.ts';
import { CONFIG_ROUTE_MANIFEST } from '../service/config-route-manifest.ts';
import { InputError } from '../service/errors.ts';
import { createLogins } from '../service/logins.ts';
import { createMachines } from '../service/machines.ts';
import { createSettings } from '../service/settings.ts';
import { consoleApp } from './console-helpers.ts';
import { claudeTier, codexTier, content, fixture, type Fixture, USER } from './helpers.ts';

const COMPUTE_ACTION_IDS = [
  'account.update', 'account.check', 'account.line_models.read', 'machine_login.update',
  'machine_login.batch_update', 'machine_login.delete', 'login.alias.set', 'login.retry',
  'login.max_runs.set', 'quota.refresh', 'dispatch.slots.global', 'dispatch.update_task_target',
  'pool.update', 'pool.delete', 'pool.compute.park', 'pool.compute.wake', 'pool.compute.reconcile',
  'machine.note.set', 'machine.check', 'machine.handover_service', 'machine.invite.revoke',
  'machine.create_dir', 'machine.rename_dir',
  'executor.updates.check', 'executor.updates.run', 'executor.updates.policy',
] as const;

const DIRECT_CARD_KINDS: readonly ActionCardKind[] = [
  'account_create_api_key', 'account_credential_rotate', 'admit_device_or_machine', 'passphrase_manage',
  'manage_console_sessions', 'pool_create_with_token', 'pool_token_manage', 'inbound_key_rotate',
  'wecom_secret_set', 'machine_isolation_trust', 'security_setting_change', 'destructive_delete',
];
const FLOW_CARD_KINDS: readonly ActionCardKind[] = [
  'oauth_login_claude', 'oauth_login_codex', 'machine_executor_sign_in', 'weixin_auth', 'github_auth',
];

interface Calls {
  accounts: unknown[];
  quota: unknown[];
  quotaStale: unknown[];
  models: unknown[];
  checks: unknown[];
  node: unknown[];
  upstream: unknown[];
  updates: Record<string, unknown>[];
  wecom: unknown[];
  passphrase: unknown[];
  sessions: unknown[];
  inbounds: unknown[];
}

function harness(t: TestContext) {
  const f: Fixture = fixture(t);
  const settings = createSettings({ ledger: f.ledger });
  const accounts = createAccounts({
    ledger: f.ledger,
    executors: ADAPTERS,
    credentialExecutors: Object.entries(ADAPTERS).filter(([, each]) => each.credential).map(([id]) => id),
    routingExecutors: ['claude'],
    dataDir: f.dir,
    log: () => {},
  });
  const logins = createLogins({ ledger: f.ledger, accounts, executors: ADAPTERS });
  const machines = createMachines({ ledger: f.ledger });
  const calls: Calls = {
    accounts: [], quota: [], quotaStale: [], models: [], checks: [], node: [],
    upstream: [], updates: [], wecom: [], passphrase: [], sessions: [], inbounds: [],
  };
  let policy: ExecutorAutoUpdatePolicy = normalizeExecutorAutoUpdatePolicy(null);
  const logLines: string[] = [];
  const state = { weixin: 'waiting', github: false };
  // The flow services as the real ones answer: a session id the server can look up, and a state
  // that says whether the flow really finished. `config-actions/cards-oauth.ts` is what is tested;
  // the services' own state machines are covered by `tests/claude-login.test.ts` and friends.
  const flowView = (id: string): Record<string, unknown> => {
    if (id === 'cl-flow-1' || id === 'codex-flow-1') return { id, state: 'signed_in', saved: true };
    if (id === 'cl-running') return { id, state: 'waiting_code', saved: false };
    throw new InputError(`没有这次登录：${id}`);
  };
  const services = {
    ledger: f.ledger,
    settings,
    accounts,
    logins,
    machines,
    log: (line: string) => logLines.push(line),
    quota: {
      read: async (account: unknown) => { calls.quota.push(account); return { ok: true }; },
      readStale: (list: unknown) => { calls.quotaStale.push(list); },
    },
    models: {
      readLine: async (executor: string, line: unknown) => { calls.models.push([executor, line]); return { ok: true, models: [], at: 'now' }; },
      refresh: async (account: unknown) => { calls.models.push(account); return { ok: true }; },
      state: () => ({ list: [], at: null, refreshing: false }),
    },
    runner: {
      check: async (login: unknown) => { calls.checks.push(login); return { machine_id: 'h1', host: 'h1', reachable: true, version: '1', logged_in: true }; },
      checkMachine: async (machine: unknown) => { calls.checks.push(machine); return { machine_id: 'h1', host: 'h1', reachable: true }; },
    },
    nodes: {
      connected: () => true,
      send: async (_id: string, command: unknown) => { calls.node.push(command); return { ok: true }; },
      pendingJoins: () => [],
      decide: () => ({ state: 'approved' as const }),
    },
    executorUpdates: {
      status: () => ({ policy, upstream: {}, jobs: [], active_by_key: {} }),
      refreshUpstream: async () => { calls.upstream.push(true); return {}; },
      triggerUpdate: (input: Record<string, unknown>) => { calls.updates.push(input); return []; },
      setPolicy: (raw: unknown) => { policy = normalizeExecutorAutoUpdatePolicy(raw); return policy; },
    },
    auth: {
      setPassphrase: (passphrase: unknown) => { calls.passphrase.push(passphrase); },
      clearPassphrase: () => { calls.passphrase.push(null); },
      decideDeviceLogin: (code: unknown) => (code === '424242' ? { code: '424242', device: '测试设备', duration_ms: 1000 } : undefined),
      revokeSession: (id: string) => { calls.sessions.push(id); return id !== 'missing'; },
      revokeOthers: (id: string) => { calls.sessions.push(`others:${id}`); return []; },
      listSessions: () => [],
    },
    wecomSecret: { isSet: () => true, set: (secret: unknown) => { calls.wecom.push(secret); } },
    weixin: { status: () => ({ state: state.weixin }), login: async () => ({ state: 'waiting' }), pin: () => ({ state: 'connected' }), disconnect: () => ({ state: 'disconnected' }) },
    github: { status: () => ({ connected: state.github, connection: null, client_id: null }) },
    claudeLogin: { get: (id: string) => flowView(id) },
    codexLogin: { get: (id: string) => flowView(id) },
    signIns: {
      get: (id: string) => (id === 'sign-done' ? { state: 'done' }
        : id === 'sign-running' ? { state: 'waiting' } : undefined),
    },
    inbounds: { issue: (sourceId: string) => { calls.inbounds.push(sourceId); return { key_id: 'key-1', secret: 'whsec_once_only_0123456789', source: {} }; } },
  } as unknown as CardServices & Record<string, unknown>;
  const ops = {
    dataDir: f.dir,
    accounts,
    logins,
    machines,
    quota: services.quota,
    models: services.models,
    runner: services.runner,
    nodes: services.nodes,
    executorUpdates: services.executorUpdates,
    log: (line: string) => logLines.push(line),
  } as unknown as HostOpsServices;
  const proposals = createConfigProposals({ ledger: f.ledger, settings, logins, connected: () => true, ops });
  const propose = (actionId: string, params: Record<string, unknown>, projectId: string | null = f.projectId) =>
    proposals.proposeAction({ actionId, params, projectId, actor: 'router', reason: '测试' });
  const cards = () => createActionCards({ ledger: f.ledger, ...createCardHandlers(services) });
  return { f, settings, accounts, logins, machines, calls, services, state, logLines, proposals, propose, cards, policyOf: () => policy };
}

// A托管 codex account with a real credential file, the way the console makes one.
function createCodexAccount(h: ReturnType<typeof harness>): string {
  const { account } = h.accounts.put({
    name: '主力 codex', executor: 'codex', tiers: { standard: codexTier('gpt-5') }, credential: 'sk-codex-credential-0001',
  } as never, USER);
  return (account as { id: string }).id;
}

// Every card a test opens gets its own target, so a card left `in_progress` by an expected
// rejection cannot be handed back by the (card_kind, target) dedupe to the next call.
let cardSeq = 0;

// Opens, begins and submits one single-step card the way the Console does, in one call.
async function submitCard(
  cards: ReturnType<typeof createActionCards>,
  projectId: string,
  kind: ActionCardKind,
  payload: Record<string, unknown>,
  target?: Record<string, unknown>,
) {
  const requested = cards.request({
    cardKind: kind, reason: `测试 ${kind}`, projectId, target: kind === 'account_create_api_key' ? {} : { ...(target ?? {}), probe: `p${++cardSeq}` }, actor: 'router',
  });
  const begun = cards.begin(requested.card_id, { sessionId: 'session-1', actor: 'console:session-1' });
  return cards.submit(requested.card_id, { ticket: begun.ticket, sessionId: 'session-1', actor: 'console:session-1', payload });
}

async function completeCard(
  cards: ReturnType<typeof createActionCards>,
  projectId: string,
  kind: ActionCardKind,
  flowSessionId: string | null,
) {
  const requested = cards.request({
    cardKind: kind, reason: `完成 ${kind}`, projectId, target: { probe: `p${++cardSeq}` }, actor: 'router',
  });
  const begun = cards.begin(requested.card_id, { sessionId: 'session-1', actor: 'console:session-1' });
  return cards.complete(requested.card_id, { ticket: begun.ticket, sessionId: 'session-1', actor: 'console:session-1', flowSessionId });
}

// An operation the owner attempted and the server refused: the card is left in progress (that is
// the point — the ticket stays usable) and the test cancels it so the per-project card quota is
// not what the next assertion runs into.
async function submitRefused(
  cards: ReturnType<typeof createActionCards>,
  projectId: string,
  kind: ActionCardKind,
  payload: Record<string, unknown>,
  target: Record<string, unknown> | undefined,
  pattern: RegExp,
) {
  const requested = cards.request({ cardKind: kind, reason: `拒绝 ${kind}`, projectId, target: { ...(target ?? {}), probe: `p${++cardSeq}` }, actor: 'router' });
  const begun = cards.begin(requested.card_id, { sessionId: 'session-1', actor: 'console:session-1' });
  await assert.rejects(
    async () => cards.submit(requested.card_id, { ticket: begun.ticket, sessionId: 'session-1', actor: 'console:session-1', payload }),
    pattern,
  );
  cards.cancel(requested.card_id, { actor: 'console:session-1', note: '测试结束' });
}

async function completeRefused(
  cards: ReturnType<typeof createActionCards>,
  projectId: string,
  kind: ActionCardKind,
  flowSessionId: string | null,
  pattern: RegExp,
) {
  const requested = cards.request({ cardKind: kind, reason: `拒绝完成 ${kind}`, projectId, target: { probe: `p${++cardSeq}` }, actor: 'router' });
  const begun = cards.begin(requested.card_id, { sessionId: 'session-1', actor: 'console:session-1' });
  await assert.rejects(
    async () => cards.complete(requested.card_id, { ticket: begun.ticket, sessionId: 'session-1', actor: 'console:session-1', flowSessionId }),
    pattern,
  );
  cards.cancel(requested.card_id, { actor: 'console:session-1', note: '测试结束' });
}

test('the 26 compute / accounts / pools / machines / executors actions carry the tier and the undo each one promises', () => {
  const actions = new Map(createConfigActions().map((action) => [action.actionId, action]));
  for (const id of COMPUTE_ACTION_IDS) assert.ok(actions.has(id), `missing action ${id}`);
  const tier = (id: string) => actions.get(id)!.riskLevel;
  const delivery = (id: string) => actions.get(id)!.delivery;
  const rollback = (id: string) => actions.get(id)!.rollbackMode;
  const auto = (id: string) => actions.get(id)!.allowAgentAutoApply;

  assert.deepEqual(
    [tier('dispatch.slots.global'), delivery('dispatch.slots.global'), auto('dispatch.slots.global'), rollback('dispatch.slots.global')],
    ['L1', 'approve_diff', true, 'snapshot'],
  );
  assert.deepEqual([tier('login.max_runs.set'), auto('login.max_runs.set'), rollback('login.max_runs.set')], ['L1', true, 'snapshot']);
  assert.deepEqual([tier('machine.note.set'), delivery('machine.note.set'), rollback('machine.note.set')], ['L0', 'direct', 'snapshot']);
  assert.deepEqual([tier('login.alias.set'), delivery('login.alias.set'), rollback('login.alias.set')], ['L0', 'direct', 'snapshot']);
  for (const id of ['login.retry', 'account.check', 'quota.refresh', 'pool.compute.reconcile', 'machine.check', 'executor.updates.check', 'account.line_models.read']) {
    assert.deepEqual([tier(id), delivery(id), rollback(id)], ['L0', 'direct', 'none'], id);
  }
  for (const id of ['account.update', 'machine_login.update', 'machine_login.batch_update']) {
    assert.deepEqual([tier(id), delivery(id), auto(id)], ['L1', 'approve_diff', true], id);
  }
  assert.deepEqual([tier('machine_login.delete'), auto('machine_login.delete'), rollback('machine_login.delete')], ['L2', false, 'compensating']);
  for (const id of ['pool.delete', 'machine.handover_service', 'machine.create_dir', 'machine.rename_dir', 'executor.updates.run']) {
    assert.deepEqual([tier(id), auto(id), rollback(id)], ['L2', false, 'none'], id);
  }
  assert.deepEqual([tier('pool.update'), auto('pool.update'), rollback('pool.update')], ['L2', false, 'snapshot']);
  for (const id of ['pool.compute.park', 'pool.compute.wake']) {
    assert.deepEqual([tier(id), delivery(id), auto(id), rollback(id)], ['L1', 'approve_diff', false, 'compensating'], id);
  }
  assert.deepEqual([tier('machine.invite.revoke'), auto('machine.invite.revoke')], ['L1', true]);
  assert.deepEqual([tier('executor.updates.policy'), auto('executor.updates.policy'), rollback('executor.updates.policy')], ['L1', false, 'snapshot']);
  assert.deepEqual([tier('dispatch.update_task_target'), auto('dispatch.update_task_target'), rollback('dispatch.update_task_target')], ['L1', false, 'compensating']);
  assert.equal(actions.has('dispatch.set_global_slots'), false, 'the Wave A ids are aliases, not registered actions');
  assert.equal(actions.has('account.set_login_max_runs'), false);
});

test('account.update / machine_login.* keep their CAS, escalate permission_mode, and refuse a raw credential with the card that takes it', async (t) => {
  const h = harness(t);
  const { f, propose, proposals, accounts } = h;
  const accountId = createCodexAccount(h);
  const before = f.ledger.getAccount(accountId)!;

  await assert.rejects(
    async () => propose('account.update', { login_id: accountId, credential: 'sk-ant-0123456789abcdefghijkl' }),
    /account_credential_rotate/,
  );

  const renamed = propose('account.update', { login_id: accountId, name: '主力 codex 二号' });
  assert.equal(renamed.proposal.status, 'pending');
  assert.equal(renamed.proposal.risk_level, 'L1');
  proposals.approve(renamed.proposal.id, USER);
  assert.equal(f.ledger.getAccount(accountId)!.name, '主力 codex 二号');
  proposals.revert(renamed.proposal.id, USER);
  assert.equal(f.ledger.getAccount(accountId)!.name, before.name);

  // A permission-mode change escalates to L2 and never auto-applies, whatever the global switch says.
  h.settings.set('config.agentAutoApply', true, USER);
  const mode = propose('account.update', { login_id: accountId, permission_mode: 'workspace-write' });
  assert.equal(mode.proposal.risk_level, 'L2');
  assert.equal(mode.proposal.status, 'pending');

  const machineLoginId = f.login.login.id;
  assert.equal(propose('machine_login.update', { login_id: machineLoginId, tiers: { standard: claudeTier('/tiers/x.json') } }).proposal.risk_level, 'L1');
  assert.equal(propose('machine_login.update', { login_id: machineLoginId, permission_mode: 'acceptEdits' }).proposal.risk_level, 'L2');
  assert.equal(propose('machine_login.batch_update', { login_ids: [machineLoginId], max_runs: 2 }).proposal.risk_level, 'L1');
  const removed = propose('machine_login.delete', { login_id: machineLoginId });
  assert.equal(removed.proposal.risk_level, 'L2');
  assert.equal(removed.proposal.rollback_mode, 'compensating');

  // A stale CAS is refused outright, as the console route refuses it.
  await assert.rejects(
    async () => propose('account.update', { login_id: accountId, name: '改名', config_version: 'x'.repeat(64) }),
    /配置已变更/,
  );

  await assert.rejects(
    async () => propose('machine.note.set', { machine_id: 'h1', note: '换机房', external_isolation_trust: { nodeId: 'node-h1' } }),
    /machine_isolation_trust/,
  );
});

test('dispatch slots, login caps, aliases, retry and the read-only probes do their real work', async (t) => {
  const h = harness(t);
  const { f, propose, proposals, settings, accounts } = h;
  const machineLoginId = f.login.login.id;
  settings.set('config.agentAutoApply', true, USER);

  // The Wave A ids still resolve to the action that owns them now.
  const slots = h.proposals.proposeAction({
    actionId: 'dispatch.set_global_slots',
    params: { tier: 'standard', slots: { p1: [machineLoginId], p2: [], off: [] } },
    projectId: f.projectId, actor: 'router', reason: '测试',
  });
  assert.equal(slots.proposal.action_id, 'dispatch.slots.global');
  assert.equal(slots.auto_applied, true);
  assert.deepEqual(f.ledger.dispatchSlots()?.standard?.p1, [machineLoginId]);
  proposals.revert(slots.proposal.id, USER);
  assert.equal(f.ledger.dispatchSlots()?.standard ?? null, null);

  const legacyKind = proposals.propose({
    projectId: f.projectId, actor: 'router', reason: '测试',
    change: { kind: 'login_max_runs', login_id: machineLoginId, max_runs: 2 },
  });
  assert.equal(legacyKind.proposal.action_id, 'login.max_runs.set');
  assert.equal(f.ledger.getMachineLoginById(machineLoginId)!.maxRuns, 2);

  const alias = propose('login.alias.set', { target: machineLoginId, name: '本机 claude' });
  assert.equal(alias.proposal.status, 'direct_applied');
  assert.equal(f.ledger.loginAliases()[machineLoginId], '本机 claude');
  proposals.revert(alias.proposal.id, USER);
  assert.equal(f.ledger.loginAliases()[machineLoginId], undefined);

  assert.equal(propose('login.retry', { login_id: machineLoginId }).proposal.status, 'direct_applied');

  const accountId = createCodexAccount(h);
  assert.equal(propose('account.check', { login_id: accountId }).proposal.status, 'direct_applied');
  assert.equal(h.calls.checks.length, 1);

  assert.equal(propose('quota.refresh', { all: true }).proposal.status, 'direct_applied');
  assert.equal(h.calls.quotaStale.length, 1);
  assert.equal(propose('quota.refresh', { login_id: accountId }).proposal.status, 'direct_applied');
  assert.equal(h.calls.quota.length, 1);

  const line = propose('account.line_models.read', { executor: 'dsh', provider: { line: 'official' } });
  assert.equal(line.proposal.status, 'direct_applied');
  // The account check refreshed the models once, the line read is the second call.
  assert.deepEqual(h.calls.models[1], ['dsh', { line: 'official' }]);

  // A task's dispatch settings: tier alone, or policy fields that need the current revision.
  const task = f.newTask();
  const tierChanged = propose('dispatch.update_task_target', { task_id: task.id, tier: 'light' });
  assert.equal(tierChanged.proposal.status, 'pending');
  proposals.approve(tierChanged.proposal.id, USER);
  assert.equal(f.ledger.getTask(task.id)!.tier, 'light');
  await assert.rejects(
    async () => propose('dispatch.update_task_target', { task_id: task.id, independent_review: true }),
    /expected_revision/,
  );
});

test('pools: L2 diffs with redacted bindings, the empty guard on delete, and expected_revision on park', async (t) => {
  const h = harness(t);
  const { f, propose, proposals } = h;
  f.ledger.nodePools.createPool({ id: 'pool-a', name: '池甲' }, USER);

  await assert.rejects(
    async () => propose('pool.update', { pool_id: 'pool-a', provider_binding: { kind: 'fake', config: {}, secretRef: 'AKIAIOSFODNN7EXAMPLE' } }),
    /安全护栏拒绝/,
  );
  await assert.rejects(
    async () => propose('pool.update', { pool_id: 'pool-a', provider_binding: { kind: 'fake', config: {}, secretRef: 'ab'.repeat(32) } }),
    /密钥原文/,
  );
  const bound = propose('pool.update', {
    pool_id: 'pool-a', max_nodes: 4,
    provider_binding: { kind: 'fake', config: { region: 'cn-north' }, secretRef: 'env:FAKE_CLOUD' },
  });
  assert.equal(bound.proposal.risk_level, 'L2');
  assert.equal(bound.proposal.status, 'pending');
  proposals.approve(bound.proposal.id, USER);
  assert.equal(f.ledger.nodePools.getPool('pool-a')!.maxNodes, 4);
  proposals.revert(bound.proposal.id, USER);
  assert.equal(f.ledger.nodePools.getPool('pool-a')!.maxNodes ?? null, null);

  // Delete: the `empty=1` guard runs inside the same transaction as the write.
  f.force("UPDATE machine SET pool_id = 'pool-a' WHERE id = 'h1'");
  const refused = propose('pool.delete', { pool_id: 'pool-a' });
  await assert.rejects(async () => proposals.approve(refused.proposal.id, USER), /清空|empty/);
  assert.ok(f.ledger.nodePools.getPool('pool-a'));
  f.force('UPDATE machine SET pool_id = NULL WHERE id = \'h1\'');
  const removed = propose('pool.delete', { pool_id: 'pool-a' });
  proposals.approve(removed.proposal.id, USER);
  assert.equal(f.ledger.nodePools.getPool('pool-a'), undefined);

  // park / wake: the CAS is the instance revision, checked before anything is handed over.
  f.ledger.nodePools.createPool({ id: 'pool-b', name: '池乙' }, USER);
  f.ledger.computePool.registerInstance({ poolId: 'pool-b', resourceUid: 'inst-1', state: 'active', revision: 3, lastIdleAt: new Date(0).toISOString() });
  await assert.rejects(
    async () => propose('pool.compute.park', { pool_id: 'pool-b', resource_uid: 'inst-1', expected_revision: 2 }),
    /配置已变更/,
  );
  const parked = propose('pool.compute.park', { pool_id: 'pool-b', resource_uid: 'inst-1', expected_revision: 3 });
  assert.equal(parked.proposal.risk_level, 'L1');
  assert.equal(parked.proposal.status, 'pending', 'park never auto-applies');
  proposals.approve(parked.proposal.id, USER);
  await new Promise((resolve) => setImmediate(resolve));
  assert.ok(h.logLines.some((line) => line.includes('休眠算力池实例失败')), 'the real provider call was attempted');
  assert.equal(propose('pool.compute.reconcile', { pool_id: 'pool-b' }).proposal.status, 'direct_applied');
});

test('machines and executors: notes, checks, invite revocation, node directory commands, and the update policy', async (t) => {
  const h = harness(t);
  const { f, propose, proposals, calls, settings } = h;
  settings.set('config.agentAutoApply', true, USER);

  const note = propose('machine.note.set', { machine_id: 'h1', note: '这台是主力' });
  assert.equal(note.proposal.status, 'direct_applied');
  assert.equal(f.ledger.getMachine('h1')!.note, '这台是主力');
  proposals.revert(note.proposal.id, USER);
  assert.equal(f.ledger.getMachine('h1')!.note ?? null, null);

  assert.equal(propose('machine.check', { machine_id: 'h1' }).proposal.status, 'direct_applied');
  assert.equal(calls.checks.length, 1);

  const handover = propose('machine.handover_service', { machine_id: 'h1' });
  assert.equal(handover.proposal.risk_level, 'L2');
  proposals.approve(handover.proposal.id, USER);
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(calls.node[0], { kind: 'handover_service' });

  const uid = f.ledger.getMachine('h1')!.uid;
  proposals.approve(propose('machine.create_dir', { machine_uid: uid, parent: '/srv', name: 'work' }).proposal.id, USER);
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(calls.node[1], { kind: 'create_dir', parent: '/srv', name: 'work' });
  proposals.approve(propose('machine.rename_dir', { machine_uid: uid, path: '/srv/work', name: 'work2' }).proposal.id, USER);
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(calls.node[2], { kind: 'rename_dir', path: '/srv/work', name: 'work2' });

  // An invite is revocable once, and the undo is honestly absent.
  f.ledger.setProjectSpawnMachines(f.projectId, true, USER);
  const task = f.newTask();
  const invite = f.ledger.createInvite({ taskId: task.id, executors: null, ttlMs: 600_000, maxMachines: 1 }, USER);
  const revoked = propose('machine.invite.revoke', { invite_id: invite.id });
  assert.equal(revoked.proposal.status, 'auto_applied');
  assert.ok(f.ledger.getInvite(invite.id)!.revoked_at);
  await assert.rejects(async () => proposals.revert(revoked.proposal.id, USER), /不支持一键回滚/);

  // The executor fleet: a read-only check is direct, a real update needs the owner, and the policy
  // is a diff whose undo writes the whole previous policy back.
  assert.equal(propose('executor.updates.check', {}).proposal.status, 'direct_applied');
  assert.equal(calls.upstream.length, 1);
  const run = propose('executor.updates.run', { executor: 'codex' });
  assert.equal(run.proposal.risk_level, 'L2');
  proposals.approve(run.proposal.id, USER);
  assert.deepEqual(calls.updates, [{ executor: 'codex', trigger: 'manual' }]);

  const policy = propose('executor.updates.policy', { enabled: true, interval_hours: 12 });
  assert.equal(policy.proposal.risk_level, 'L1');
  assert.equal(policy.proposal.status, 'pending');
  proposals.approve(policy.proposal.id, USER);
  assert.equal(h.policyOf().enabled, true);
  assert.equal(h.policyOf().intervalHours, 12);
  proposals.revert(policy.proposal.id, USER);
  assert.equal(h.policyOf().enabled, false);
  assert.equal(h.policyOf().intervalHours, 24);
});

test('the 12 single-step cards execute for real, mint their one-time plaintext once, and refuse the wrong name', async (t) => {
  const h = harness(t);
  const { f, calls, machines, settings } = h;
  const cards = h.cards();
  f.ledger.joinMachine({ id: 'h2', host: 'h2', nodeId: 'node-h2', tokenHash: 'h2', platform: 'linux', source: null, ephemeral: false }, USER);
  f.ledger.putMachineLogin({ machine: 'h2', executor: 'claude', tiers: { standard: content('/x\n') } }, USER);

  // 1. New API-key account (codex hands logins by key).
  const created = await submitCard(cards, f.projectId, 'account_create_api_key', {
    name: '备用 codex', executor: 'codex', credential: 'sk-codex-credential-0002', tiers: { standard: codexTier('gpt-5') },
  });
  assert.equal(created.card.status, 'completed');
  const accountId = f.ledger.listAccounts().find((account) => account.name === '备用 codex')!.id;

  // 2. Credential rotation on that account.
  await submitCard(cards, f.projectId, 'account_credential_rotate', { value: 'sk-codex-credential-0003' }, { account_id: accountId });
  assert.equal(JSON.stringify(f.dump()).includes('sk-codex-credential-0003'), false, 'a rotated credential never enters the ledger');

  // 3. Device admission by six digits, and the refusal when the code is unknown.
  await submitCard(cards, f.projectId, 'admit_device_or_machine', { code: '424242', kind: 'device' });
  await submitRefused(cards, f.projectId, 'admit_device_or_machine', { code: '000000', kind: 'device' }, undefined, /已经过期/);

  // 4./5. Passphrase and console sessions go to the auth service, never into the ledger.
  await submitCard(cards, f.projectId, 'passphrase_manage', { op: 'set', passphrase: 'correct horse battery' });
  await submitCard(cards, f.projectId, 'passphrase_manage', { op: 'clear' });
  await submitCard(cards, f.projectId, 'manage_console_sessions', { op: 'revoke_others' });
  assert.deepEqual(calls.passphrase, ['correct horse battery', null]);
  assert.deepEqual(calls.sessions, ['others:session-1']);
  assert.equal(JSON.stringify(f.dump()).includes('correct horse battery'), false);

  // 6./7. A pool and its token: the plaintext comes back exactly once.
  const pool = await submitCard(cards, f.projectId, 'pool_create_with_token', { id: 'pool-card', name: '卡片池' });
  assert.match(pool.one_time_secret!, /^typ_[0-9a-f]{48}$/);
  assert.equal(JSON.stringify(f.dump()).includes(pool.one_time_secret!), false, 'the pool token is never persisted');
  const rotated = await submitCard(cards, f.projectId, 'pool_token_manage', { op: 'rotate' }, { pool_id: 'pool-card' });
  assert.match(rotated.one_time_secret!, /^typ_[0-9a-f]{48}$/);
  assert.equal(JSON.stringify(f.dump()).includes(rotated.one_time_secret!), false);
  await submitCard(cards, f.projectId, 'pool_token_manage', { op: 'revoke' }, { pool_id: 'pool-card' });
  assert.equal(f.ledger.nodePools.getPool('pool-card')!.hasToken, false);

  // 8./9. The inbound signing key and the 企微 secret: the same one-time and zero-leak rules.
  const inbound = await submitCard(cards, f.projectId, 'inbound_key_rotate', {}, { source_id: 'inbound-1' });
  assert.equal(inbound.one_time_secret, 'whsec_once_only_0123456789');
  assert.equal(JSON.stringify(f.dump()).includes('whsec_once_only_0123456789'), false);
  await submitCard(cards, f.projectId, 'wecom_secret_set', { secret: 'wecom-secret-value-0001' });
  assert.deepEqual(calls.wecom, ['wecom-secret-value-0001']);
  assert.equal(JSON.stringify(f.dump()).includes('wecom-secret-value-0001'), false);

  // 10. Isolation trust is a real ledger write for the machine's own nodeId.
  await submitCard(cards, f.projectId, 'machine_isolation_trust', {
    trust: { nodeId: 'node-h1', trustedForExternalIsolation: true, allowedMechanisms: ['linux_namespace'], expectedBootId: 'boot-1' },
  }, { machine_id: 'h1' });
  assert.equal(machines.getIsolationTrust('h1')?.trustedForExternalIsolation, true);

  // 11. A security setting changes through the settings registry; a non-security key does not.
  await submitCard(cards, f.projectId, 'security_setting_change', { key: 'config.agentAutoApply', value: true });
  assert.equal(settings.get('config.agentAutoApply'), true);
  await submitRefused(cards, f.projectId, 'security_setting_change', { key: 'quota.warnPercent', value: 10 }, undefined, /不是需要主人亲手改的安全项/);

  // 12. Destructive delete: the name has to match exactly, and a project may only delete itself.
  const throwaway = f.ledger.createProject({ name: '临时项目', loginMode: 'all' }, USER);
  await submitRefused(cards, throwaway, 'destructive_delete', { target: 'project', confirm_name: '临时项目2' }, { project_id: throwaway }, /一字不差/);
  await submitRefused(cards, f.projectId, 'destructive_delete', { target: 'project', confirm_name: '临时项目' }, { project_id: throwaway }, /只能删除它自己那个项目/);
  await submitCard(cards, throwaway, 'destructive_delete', { target: 'project', confirm_name: '临时项目' }, { project_id: throwaway });
  assert.throws(() => f.ledger.getProject(throwaway));
  await submitCard(cards, f.projectId, 'destructive_delete', { target: 'machine', confirm_name: 'h2' }, { machine_id: 'h2' });
  assert.equal(f.ledger.getMachine('h2'), undefined);
  await submitRefused(cards, f.projectId, 'destructive_delete', { target: 'pool', confirm_name: '不是这个名字' }, { pool_id: 'pool-card' }, /一字不差/);
  await submitCard(cards, f.projectId, 'destructive_delete', { target: 'pool', confirm_name: '卡片池' }, { pool_id: 'pool-card' });
  assert.equal(f.ledger.nodePools.getPool('pool-card'), undefined);
  await submitCard(cards, f.projectId, 'destructive_delete', { target: 'account', confirm_name: '备用 codex' }, { account_id: accountId });
  assert.equal(f.ledger.getAccount(accountId), undefined);

  // The card protocol itself refuses the wrong door: no submit for a flow card, no complete here.
  const flow = cards.request({ cardKind: 'github_auth', reason: '授权', projectId: f.projectId, actor: 'router' });
  const begun = cards.begin(flow.card_id, { sessionId: 'session-1', actor: 'console:session-1' });
  await assert.rejects(
    async () => cards.submit(flow.card_id, { ticket: begun.ticket, sessionId: 'session-1', actor: 'console:session-1', payload: {} }),
    /complete/,
  );
  const direct = cards.request({ cardKind: 'wecom_secret_set', reason: '密钥', projectId: f.projectId, actor: 'router' });
  const begunDirect = cards.begin(direct.card_id, { sessionId: 'session-1', actor: 'console:session-1' });
  await assert.rejects(
    async () => cards.complete(direct.card_id, { ticket: begunDirect.ticket, sessionId: 'session-1', actor: 'console:session-1', flowSessionId: null }),
    /submit/,
  );
});

test('the 5 interactive cards only complete after the server saw the flow reach its terminal state', async (t) => {
  const h = harness(t);
  const { f, state } = h;
  const cards = h.cards();

  assert.equal((await completeCard(cards, f.projectId, 'oauth_login_claude', 'cl-flow-1')).card.status, 'completed');
  assert.equal((await completeCard(cards, f.projectId, 'oauth_login_codex', 'codex-flow-1')).card.status, 'completed');
  assert.equal((await completeCard(cards, f.projectId, 'machine_executor_sign_in', 'sign-done')).card.status, 'completed');
  state.weixin = 'connected';
  assert.equal((await completeCard(cards, f.projectId, 'weixin_auth', null)).card.status, 'completed');
  state.github = true;
  assert.equal((await completeCard(cards, f.projectId, 'github_auth', null)).card.status, 'completed');

  // Still running, unknown or plainly invented: the ticket stays unspent.
  await completeRefused(cards, f.projectId, 'oauth_login_claude', 'cl-running', /还没有真正完成/);
  await completeRefused(cards, f.projectId, 'oauth_login_claude', 'cl-invented', /没有这次登录/);
  await completeRefused(cards, f.projectId, 'oauth_login_claude', null, /flow_session_id/);
  await completeRefused(cards, f.projectId, 'machine_executor_sign_in', 'sign-running', /还没有成功结束/);
  await completeRefused(cards, f.projectId, 'machine_executor_sign_in', 'sign-gone', /没有这次机器登录/);
  state.weixin = 'scanned';
  await completeRefused(cards, f.projectId, 'weixin_auth', null, /还没有真正连上/);
  state.github = false;
  await completeRefused(cards, f.projectId, 'github_auth', null, /还没有真正连上/);

  // A refused complete leaves the card and its ticket usable.
  const requested = cards.request({ cardKind: 'oauth_login_codex', reason: '再试一次', projectId: f.projectId, actor: 'router' });
  const begun = cards.begin(requested.card_id, { sessionId: 'session-1', actor: 'console:session-1' });
  await assert.rejects(
    async () => cards.complete(requested.card_id, { ticket: begun.ticket, sessionId: 'session-1', actor: 'console:session-1', flowSessionId: 'cl-running' }),
    /还没有真正完成/,
  );
  const afterFailure = await cards.complete(requested.card_id, { ticket: begun.ticket, sessionId: 'session-1', actor: 'console:session-1', flowSessionId: 'codex-flow-1' });
  assert.equal(afterFailure.card.status, 'completed');
});

test('a one-time plaintext leaves through the authenticated no-store answer and nowhere else', async (t) => {
  const h = harness(t);
  const { f } = h;
  const cards = h.cards();
  const app = await consoleApp(t, { f, actionCards: cards });
  f.ledger.nodePools.createPool({ id: 'pool-http', name: 'HTTP 池' }, USER);
  const requested = cards.request({ cardKind: 'pool_token_manage', reason: '轮换令牌', target: { pool_id: 'pool-http' }, projectId: f.projectId, actor: 'router' });

  const begun = await (await app.post(`/api/action-cards/${requested.card_id}/begin`, {})).json() as { ticket: string };
  const response = await app.post(`/api/action-cards/${requested.card_id}/submit`, {}, { ...app.browser, [ACTION_CARD_TICKET_HEADER]: begun.ticket });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  const body = await response.json() as { card: { receipt_summary: string }; one_time_secret: string };
  assert.match(body.one_time_secret, /^typ_[0-9a-f]{48}$/);
  assert.equal(body.card.receipt_summary, '主人已完成算力池接入令牌管理');
  assert.equal(JSON.stringify(f.dump()).includes(body.one_time_secret), false, 'the token exists only in this answer');
  assert.equal((await app.get('/api/action-cards')).headers.get('cache-control'), 'no-store');
});

test('Wave B3 closes the migration: the manifest holds zero pending_wave_b entries and every card has a route', () => {
  const pending = Object.entries(CONFIG_ROUTE_MANIFEST).filter(([, entry]) => entry.kind === 'pending_wave_b');
  assert.deepEqual(pending, []);
  const registered = Object.values(CONFIG_ROUTE_MANIFEST).filter((entry) => entry.kind === 'registered');
  assert.ok(registered.length > 60, 'the whole browser write surface is registered');
  const namedCard = (entry: (typeof CONFIG_ROUTE_MANIFEST)[string]): ActionCardKind | undefined =>
    entry.kind === 'action_card' ? entry.cardKind : entry.kind === 'registered' ? entry.actionCardKind : undefined;
  for (const kind of [...DIRECT_CARD_KINDS, ...FLOW_CARD_KINDS]) {
    assert.ok(
      Object.values(CONFIG_ROUTE_MANIFEST).some((entry) => namedCard(entry) === kind),
      `no browser route names the card ${kind}`,
    );
  }
});
