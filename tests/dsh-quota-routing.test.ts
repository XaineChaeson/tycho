// Guards the actual node poll and managed refresh paths. Bypassing either can hide a
// rejected identity, a missing reader, or quota and priority leaking across routes.
import './guard.ts';
import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { ADAPTERS } from '../adapters/all.ts';
import { gatewayIdentityKey } from '../adapters/gateway-identity.ts';
import { combineQuotaReaders, createDshQuotaReader } from '../service/dsh-quota.ts';
import { createLogins } from '../service/logins.ts';
import { createNodes } from '../service/nodes.ts';
import { loginStandings } from '../service/pick.ts';
import { createQuotaReads } from '../service/quota-read.ts';
import { ownLoginHere } from '../service/executor-status.ts';
import { effectiveRouteOfLogin, quotaWindowsForRoute } from '../shared/dispatch-slots.ts';
import type { QuotaLogin } from '../shared/usage.ts';
import { consoleApp } from './console-helpers.ts';
import { fixture, NODES_TUNED, USER } from './helpers.ts';

const provider = { line: 'custom', baseURL: 'https://example.test/team/v1', api: 'openai-completions', models: [{ id: 'custom' }] };
const owner = gatewayIdentityKey('dsh', provider.baseURL + '/', 'fixture-one')!;
const tier = (route: string) => ({ kind: 'content' as const, text: 'provider: ' + route });
const now = Date.now();
const slots = { p1: ['executor:dsh:office'], p2: [], off: ['executor:dsh:deepseek-official'] };

async function setup(t: TestContext) {
  const f = fixture(t);
  const { ledger } = f;
  const nodes = createNodes({ ...NODES_TUNED, ledger, log() {} });
  let cents = 9000;
  let status = 200;
  const token = () => 'fixture-one';
  const reader = createDshQuotaReader({ ledger, token, timeoutMs: () => 5000, fetch: async url =>
    String(url).endsWith('/subscription') ? Response.json({ hard_limit_usd: 100 }) : Response.json({ total_usage: cents }, { status }) });
  const quota = createQuotaReads({ ledger, adapters: ADAPTERS, token, customRead: combineQuotaReaders(reader),
    timeoutMs: () => 5000, staleMs: () => 1000, log() {} });
  t.after(() => quota.stop());
  const { accounts, get, post } = await consoleApp(t, { f, nodes, quota });
  const store = createLogins({ ledger, accounts, executors: ADAPTERS });
  const managed = accounts.put({ name: 'Gateway', executor: 'dsh', provider, credential: 'fixture-one' }, USER).account;
  ledger.putMachineLogin({ machine: 'h1', executor: 'dsh', tiers: { light: tier('office'), standard: tier('office') } }, USER);
  const local = ledger.getMachineLogin('h1', 'dsh')!;
  const rows = async () => ((await (await get('/api/quota')).json() as { logins: QuotaLogin[] }).logins).filter(r => r.executor === 'dsh');
  const groups = async () => (await (await get('/api/accounts')).json() as { logical_accounts: { executor: string; member_login_ids: string[] }[] })
    .logical_accounts.filter(r => r.executor === 'dsh').map(r => r.member_login_ids);
  let tick = now;
  function poll(quotaOwner: string | null, routeLabel = 'office', usage = true) {
    const at = new Date(++tick).toISOString();
    return nodes.poll('h1', { runs: [], facts: { node_id: 'a'.repeat(32), name: 'h1', hostname: 'h1', platform: 'linux' },
      executors: { at, executors: [{ executor: 'dsh', installed: true, logged_in: null, identity: { routeLabel, quotaOwner },
        ...(usage ? { quota: { at, windows: [
          { window: 'balance:CNY:1', used: 1, resets_at: null },
          { window: 'gateway_budget:office:$75/$100', used: .25, resets_at: null },
          { window: 'gateway_budget:elsewhere:$1/$100', used: .99, resets_at: null },
        ] } } : {}) }] } }, AbortSignal.abort());
  }
  return { ledger, accounts, store, quota, managed, local, poll, rows, groups, post,
    response: (used: number, code = 200) => { cents = used; status = code; } };
}

test('poll accepts gateway identity, splits on rotation and rejects malformed reports without changing state', async t => {
  const { ledger, managed, local, poll, rows, groups, accounts, store } = await setup(t);
  await poll('v1:' + '1'.repeat(64));
  assert.equal((await rows()).length, 2);
  await poll(owner);
  assert.deepEqual(await groups(), [[managed.id, local.id]]);
  const merged = await rows();
  assert.equal(merged.length, 1);
  assert.deepEqual(merged[0]!.status.usage.map(w => w.used), [.25]);
  const prior = ledger.loginState(local.id);
  for (const bad of [owner.slice(0, -1), owner + '0', owner.toUpperCase(), owner.replace('v2', 'v3')]) {
    assert.throws(() => poll(bad), /归属标识/);
    assert.deepEqual(ledger.loginState(local.id), prior);
  }
  ledger.rejectCredential(managed.id, ledger.accountCredentialRef(managed.id)!);
  const localOnly = loginStandings(ledger, store, [local], null, now, 'light', slots);
  assert.deepEqual(localOnly.map(s => [s.id, s.credentialRejected, s.usage]), [[local.id, false, .25]]);
  const second = gatewayIdentityKey('dsh', provider.baseURL, 'fixture-two')!;
  await poll(second, 'office', false);
  assert.deepEqual(ledger.loginState(local.id).usage, []);
  assert.equal((await groups()).length, 2);
  accounts.setCredential(managed.id, 'fixture-two', USER);
  assert.equal((await groups()).length, 1);
  await poll(null, 'office', false);
  assert.equal((await groups()).length, 2);
});

test('the actual managed reader is eligible for stale and manual refresh and a failed usage request cannot invent credit', async t => {
  const { quota, managed, ledger, rows, response, post } = await setup(t);
  assert.equal((await rows()).find(r => r.login_id === managed.id)?.read.available, true);
  quota.readStale([managed]);
  assert.equal(quota.state(managed.id).reading, true);
  await quota.read(managed);
  assert.equal(ledger.loginState(managed.id).usage[0]?.used, .9);
  response(1000);
  assert.equal((await post('/api/quota/refresh', { login_id: managed.id })).status, 200);
  await quota.read(managed);
  assert.deepEqual((await rows()).find(r => r.login_id === managed.id)?.status.usage.map(w => w.used), [.1]);
  response(0, 503);
  assert.equal((await quota.read(managed)).ok, false);
  assert.deepEqual((await rows()).find(r => r.login_id === managed.id)?.status.usage.map(w => w.used), [.1]);
});

test('a gateway owner only applies to its reported route and the latest balance wins across aliases', async t => {
  const { ledger, managed, local, store, rows, groups } = await setup(t);
  ledger.noteMachineIdentity(local.id, { quotaOwner: owner, routeLabel: 'office' });
  ledger.noteQuota(managed.id, [{ window: 'gateway_budget:$1/$100', used: .99, resetsAt: null }], new Date(now - 5000).toISOString());
  ledger.noteQuota(local.id, [
    { window: 'gateway_budget:office:$75/$100', used: .25, resetsAt: null },
    { window: 'balance:CNY:1', used: 0, resetsAt: null },
    { window: 'seven_day', used: 1, resetsAt: new Date(now - 1).toISOString() },
  ], new Date(now).toISOString());
  const policy = { ...slots, p1: [managed.id] };
  const standings = (name: 'standard' | 'light') => loginStandings(ledger, store, [managed, store.get(local.id)!], null, now, name, policy);
  assert.deepEqual(standings('light').map(s => [s.match.key, s.usage, s.quota.windows.length]), [[managed.id, .25, 1], [managed.id, .25, 1]]);
  ledger.putMachineLogin({ machine: 'h1', executor: 'dsh', tiers: { standard: tier('deepseek-official') } }, USER);
  assert.deepEqual(standings('standard').map(s => [s.match.slot, s.quota_kind]), [[1, 'subscription'], ['off', 'payg']]);
  ledger.putMachineLogin({ machine: 'h1', executor: 'dsh', tiers: { light: tier('deepseek-official') } }, USER);
  assert.equal((await groups()).length, 2);
  assert.equal((await rows()).length, 2);
});

test('offline and unreported logins cannot be refreshed or borrow a managed identity by route name', async t => {
  const { ledger, local, rows, groups } = await setup(t);
  assert.equal(ownLoginHere(null), false);
  assert.equal((await rows()).find(r => r.login_id === local.id)?.read.available, false);
  ledger.putMachineLogin({ machine: 'h1', executor: 'dsh', tiers: { light: tier('tycho'), standard: tier('tycho') } }, USER);
  ledger.noteMachineIdentity(local.id, { routeLabel: 'tycho' });
  assert.equal((await groups()).length, 2);
  assert.equal((await rows()).length, 2);
});

test('another login with the same route and no owner cannot join a verified local gateway', async t => {
  const { ledger, local, groups, rows } = await setup(t);
  ledger.noteMachineIdentity(local.id, { quotaOwner: owner, routeLabel: 'office' });
  ledger.joinMachine({ id: 'h2', host: 'h2', nodeId: 'b'.repeat(32), platform: 'linux', tokenHash: 'fixture-h2', source: null, ephemeral: false }, USER);
  ledger.putMachineLogin({ machine: 'h2', executor: 'dsh', tiers: { light: tier('office'), standard: tier('office') } }, USER);
  const peer = ledger.getMachineLogin('h2', 'dsh')!;
  ledger.noteMachineIdentity(peer.id, { routeLabel: 'office' });
  assert.equal((await groups()).length, 2);
  assert.equal((await rows()).length, 2);
});

test('a provider edit cannot leave the old balance or let an in-flight read refill it', async t => {
  const { accounts, managed, ledger, quota } = await setup(t);
  await quota.read(managed);
  const pending = quota.read(managed);
  accounts.put({ id: managed.id, executor: 'dsh', provider: { ...provider, baseURL: 'https://example.test/new/v1' } }, USER);
  assert.deepEqual(ledger.loginState(managed.id).usage, []);
  await pending;
  assert.deepEqual(ledger.loginState(managed.id).usage, []);
});

test('a blank light tier uses the reported route while an absent light tier inherits standard', () => {
  const standard = tier('office');
  const routeLabel = 'deepseek-official';
  assert.equal(effectiveRouteOfLogin({ routeLabel, tiers: { standard } }, 'light'), 'office');
  assert.equal(effectiveRouteOfLogin({ routeLabel, tiers: { standard, light: { text: '' } } }, 'light'), routeLabel);
  assert.equal(effectiveRouteOfLogin({ routeLabel, tiers: { light: standard } }, 'standard'), routeLabel);
});

test('a report with multiple gateways needs an effective route', () => {
  const mixed = [{ window: 'gateway_budget:office:$10/$100' }, { window: 'gateway_unlimited:other:$0' }];
  assert.deepEqual(quotaWindowsForRoute(mixed, null), []);
  assert.deepEqual(quotaWindowsForRoute(mixed, 'office'), mixed.slice(0, 1));
});
