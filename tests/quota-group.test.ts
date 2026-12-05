// Guards against one subscription's quota being read three different ways
// (docs/design/usage.md §3, docs/design/roles-and-tiers.md): the dispatcher's pick, the
// Router's `list_logins` and `get_dispatch_policy` all draw on `service/quota-group.ts`, so a
// stale report on one login of a shared `(executor, quotaOwner|organizationId)` can no longer
// hide a fresh report on a peer of it — the peak is the figure — while two different owners
// must not bleed into each other and a window that has already started over must not count at
// all. It also guards the merge rule itself: inside one cycle the peak is kept, across cycles
// the later cycle is the one that still says anything.
import './guard.ts';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { ADAPTERS } from '../adapters/all.ts';
import type { Account, LoginStore } from '../runner/snapshot.ts';
import { createDispatcher } from '../service/dispatcher.ts';
import type { LoginState } from '../service/ledger.ts';
import { TRANSIENT_REST_REASON } from '../service/ledger.ts';
import { mergeUsageWindow, ownerKeysOf, quotaPeersOf } from '../service/quota-group.ts';
import { createTools } from '../service/tools.ts';
import { codexTier, DISPATCH_TUNED, fixture, readOnlyEverywhere, tuned, USER } from './helpers.ts';

const ago = (minutes: number): string => new Date(Date.now() - minutes * 60_000).toISOString();
const reset = (): string => new Date(Date.now() + 5 * 86_400_000).toISOString();
const gone = (): string => new Date(Date.now() - 86_400_000).toISOString();
const OWNER = 'v1:shared-owner';
// A login state as the merge reads it: the tests give what the rule looks at, not the whole
// row the ledger keeps.
const stateOf = (fields: Partial<LoginState>): LoginState => fields as LoginState;

const CODE: Pick<Account, 'executor' | 'tiers'> = {
  executor: 'codex',
  tiers: { standard: codexTier('standard'), light: codexTier('light') },
};

// The one window two peers of a subscription report: inside a cycle the larger reading wins,
// a later cycle outranks an earlier one, and the moment it was read comes along with it.
test('one window merges to the peak inside a cycle and to the later cycle across cycles', () => {
  const stale = { window: 'seven_day', used: 0.55, resets_at: reset(), at: ago(60) };
  const fresh = { window: 'seven_day', used: 0.62, resets_at: reset(), at: ago(1) };
  assert.deepEqual(mergeUsageWindow(undefined, fresh), fresh);
  assert.deepEqual(mergeUsageWindow(stale, fresh), fresh, '同一周期里以用得多的为准');
  assert.deepEqual(mergeUsageWindow(fresh, stale), fresh, '先后顺序不影响峰值');
  const nextCycle = { window: 'seven_day', used: 0.1, resets_at: new Date(Date.now() + 12 * 86_400_000).toISOString(), at: ago(1) };
  assert.deepEqual(mergeUsageWindow(fresh, nextCycle), nextCycle, '已经重开的周期才算数');
  assert.deepEqual(mergeUsageWindow(nextCycle, stale), nextCycle);
});

test('only a login with an owner key merges, and only with the same executor and key', () => {
  const windows = [{ window: 'seven_day', used: 0.9, resets_at: reset(), at: ago(1) }];
  const peers = quotaPeersOf([
    { executor: 'codex', state: stateOf({ identity: { quotaOwner: OWNER }, usage: windows }) },
    { executor: 'codex', state: stateOf({ identity: { quotaOwner: OWNER }, usage: [] }) },
    { executor: 'codex', state: stateOf({ identity: { quotaOwner: 'v1:other' }, usage: windows }) },
    { executor: 'claude', state: stateOf({ identity: { quotaOwner: OWNER }, usage: windows }) },
    { executor: 'codex', state: stateOf({ identity: {}, usage: windows }) },
  ], Date.now());
  assert.deepEqual(ownerKeysOf('codex', { quotaOwner: ` ${OWNER} `, organizationId: 'org-1' }), [
    `["codex","owner","${OWNER}"]`, '["codex","org","org-1"]',
  ]);
  assert.deepEqual(ownerKeysOf('codex', undefined), []);
  // A peer of the same subscription: the peak reaches a login whose own report says nothing.
  assert.deepEqual(peers.of('codex', stateOf({ identity: { quotaOwner: OWNER } })).windows, windows);
  // Another owner, another executor, and no key at all are each their own: no bleed.
  assert.deepEqual(peers.of('codex', stateOf({ identity: { quotaOwner: 'v1:other' }, usage: windows })).windows, windows);
  assert.deepEqual(peers.of('claude', stateOf({ identity: { quotaOwner: OWNER }, usage: windows })).windows, windows);
  assert.deepEqual(peers.of('codex', stateOf({ identity: {}, usage: windows })).windows, windows);
  assert.deepEqual(peers.of('codex', stateOf({ identity: { quotaOwner: 'v1:unknown' } })).windows, []);
});

// A hosted account whose cached report is older and lower, the machine's own login of the
// same subscription whose report is fresh and higher, and a third login of another owner.
// When `peerExpired` is set the fresh peer's only window has already started over.
function setup(t: TestContext, { peerExpired = false } = {}) {
  const f = fixture(t);
  f.ledger.putAccount({ id: 'acc-stale', name: 'stale', ...CODE }, USER, 'ref-stale');
  f.ledger.putAccount({ id: 'acc-other', name: 'other', ...CODE }, USER, 'ref-other');
  f.ledger.putMachineLogin({ machine: 'h1', ...CODE }, USER);
  const fresh = f.ledger.getMachineLogin('h1', 'codex')!;
  f.ledger.noteIdentity('acc-stale', { quotaOwner: OWNER, accountLabel: 'same@g***.com' });
  f.ledger.noteMachineIdentity(fresh.id, { quotaOwner: OWNER, accountLabel: 'same@g***.com' });
  f.ledger.noteIdentity('acc-other', { quotaOwner: 'v1:other-owner', accountLabel: 'other@g***.com' });
  // The moment the fresh peer's report carries: fixed here, since it is what the peak's `at`
  // must come back as.
  const freshAt = new Date(Date.now() - 45_000).toISOString();
  f.ledger.noteQuota('acc-stale', [{ window: 'seven_day', used: 0.55, resetsAt: reset() }], ago(60));
  f.ledger.noteQuota(fresh.id, [{ window: 'seven_day', used: 0.9, resetsAt: peerExpired ? gone() : reset() }], freshAt);
  // The other owner's live window is low, and its five-hour window has already started over.
  f.ledger.noteQuota('acc-other', [
    { window: 'seven_day', used: 0.2, resetsAt: reset() },
    { window: 'five_hour', used: 0.99, resetsAt: gone() },
  ], freshAt);

  const store: LoginStore = {
    get: (id) => f.ledger.getAccount(id) ?? f.ledger.getMachineLoginById(id),
    list: () => [...f.ledger.listAccounts(), ...f.ledger.listMachineLogins()],
  };
  const launched: string[] = [];
  const everywhere = readOnlyEverywhere({ get: (id) => f.ledger.getMachine(id), list: () => f.ledger.listMachines() });
  const dispatcher = createDispatcher({
    ...DISPATCH_TUNED,
    usageWarnAt: () => 0.85,
    runTimeoutMs: tuned('run.timeoutMs'),
    ledger: f.ledger,
    logins: store,
    machines: everywhere.machines,
    reported: everywhere.reported,
    executors: ADAPTERS,
    runner: {
      findMachine: async (_login, offered) => offered[0],
      launch: async (run) => { launched.push(run.login_id ?? ''); },
      watch: async () => {},
      lostCandidates: () => [],
      presume: async () => 'unknown',
      sweep: async () => {},
    },
    log: () => {},
  });
  t.after(() => dispatcher.stop());

  const tools = createTools({
    ledger: f.ledger,
    runner: { interrupt: async () => 'ended', events: () => [], abandon: async () => {} },
    logins: store,
    machines: { list: () => f.ledger.listMachines() },
    reported: everywhere.reported,
    accept: { accept: async () => ({ adopted: false, artifacts: [] }), sweep: () => {} } as never,
  });
  const call = async (name: string): Promise<any> =>
    JSON.parse((await tools.call(name, {}, { actor: 'router' }, { projectId: f.projectId })).content[0]!.text);
  return { f, dispatcher, launched, store, call, peerId: fresh.id, freshAt };
}

test('dispatcher, list_logins and get_dispatch_policy read one subscription the same way', async (t) => {
  const { f, dispatcher, call, peerId, freshAt } = setup(t);
  // The shared subscription's peak is above the warn threshold: the stale P1 login is
  // exhausted like its fresh peer, so the Task must fail over to P2 instead of taking it.
  f.ledger.setTierDispatchSlots('standard', { p1: ['acc-stale'], p2: ['acc-other'], off: [] });
  const task = f.ledger.createTask({ projectId: f.projectId, title: '额度', goal: '目标' }, USER);
  f.ledger.queueTask(task.id, USER);
  await dispatcher.tick();
  const [run] = f.ledger.listRuns(task.id);
  assert.equal(run!.login_id, 'acc-other', '同订阅的对端已用尽：不要派给报数陈旧的 P1');
  assert.equal(f.ledger.placementOf(run!.id), 'order');

  type Row = { id: string; executor: string; usage?: { window: string; used: number; at: string }[] };
  const listed = (await call('list_logins')) as Row[];
  const stale = listed.find(({ id }) => id === 'stale')!;
  const fresh = listed.find(({ id }) => id === 'h1/codex')!;
  const other = listed.find(({ id }) => id === 'other')!;
  assert.ok(stale && fresh && other, JSON.stringify(listed));
  // One figure for one subscription, and the moment it was read is the fresh peer's.
  assert.deepEqual(stale.usage, fresh.usage, '同订阅的两份登录必须报同一个峰值');
  assert.deepEqual(fresh.usage!.map(({ window, used, at }) => [window, used, at]), [['seven_day', 0.9, freshAt]]);
  // The other owner keeps its own live figure, and its started-over window says nothing.
  assert.deepEqual(other.usage!.map(({ window, used }) => [window, used]), [['seven_day', 0.2]]);

  const policy = (await call('get_dispatch_policy')) as {
    logins: { id: string; peak_used_pct: number | null; burn_pressure: number }[];
    presets: Record<string, unknown>;
  };
  const row = (id: string) => policy.logins.find((each) => each.id === id)!;
  assert.equal(row('acc-stale').peak_used_pct, 90, 'P1 的陈旧报数不能盖住同订阅的 90%');
  assert.equal(row(peerId).peak_used_pct, 90);
  assert.equal(row('acc-stale').burn_pressure, row(peerId).burn_pressure, '燃尽压力也按同一个峰值算');
  assert.equal(row('acc-other').peak_used_pct, 20, '别的订阅互不串扰，过期窗口不误计');
  assert.deepEqual(policy.presets, {}, '还没配置任何派发预设');
});

test('a subscription whose only fresh window has started over keeps the stale-but-live login', async (t) => {
  const { f, dispatcher } = setup(t, { peerExpired: true });
  f.ledger.setTierDispatchSlots('standard', { p1: ['acc-stale'], p2: ['acc-other'], off: [] });
  const task = f.ledger.createTask({ projectId: f.projectId, title: '额度', goal: '目标' }, USER);
  f.ledger.queueTask(task.id, USER);
  await dispatcher.tick();
  assert.equal(f.ledger.listRuns(task.id)[0]!.login_id, 'acc-stale', '过期窗口不把一个健康的 P1 判成用尽');
});

// A sit-out after the provider's link broke is about one machine's link, not about the
// subscription: the login handed the work next must not be idled by it. A used-up quota is the
// subscription's own fact and does spread.
test('a network sit-out is not merged into the subscription while a used-up quota is', () => {
  const at = Date.now();
  const until = new Date(at + 2 * 60_000).toISOString();
  const owner = { quotaOwner: OWNER };
  const peers = (reason: string) => quotaPeersOf([
    { executor: 'codex', state: stateOf({ identity: owner, rest_until: until, rest_streak: 1, rest_reason: reason }) },
    { executor: 'codex', state: stateOf({ identity: owner }) },
  ], at);
  const network = peers(TRANSIENT_REST_REASON);
  assert.equal(network.of('codex', stateOf({ identity: owner, rest_until: until, rest_reason: TRANSIENT_REST_REASON })).restUntil, Date.parse(until), '自己仍然在歇');
  assert.equal(network.of('codex', stateOf({ identity: owner })).restUntil, undefined, '同订阅的对端不跟着歇');
  assert.equal(peers('用量额度用完，等恢复').of('codex', stateOf({ identity: owner })).restUntil, Date.parse(until), '额度用尽是订阅级的事实');
});
