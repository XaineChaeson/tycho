// A tool reference cannot choose a new destination or carry any part of a credential.
// A stale project grant, changed route or second browser press must never create an account.
import './guard.ts';
import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { dshCustomStarterTier } from '../adapters/dsh-provider.ts';
import { createActionCards } from '../service/action-cards.ts';
import { createCardHandlers } from '../service/config-actions/cards.ts';
import { createSettings } from '../service/settings.ts';
import { ACTION_CARD_TICKET_TTL_MS, ACTION_CARD_TTL_MS } from '../shared/config-parity.ts';
import { consoleApp } from './console-helpers.ts';
import { fixture, USER } from './helpers.ts';

const provider = { line: 'custom', api: 'openai-responses', baseURL: 'http://127.0.0.1:31519/v1',
  models: [{ id: 'fixture', image: true, efforts: ['high'] }] };
const owner = { actor: 'console:owner', sessionId: 'owner' };
const target = { executor: 'dsh', source_account: '现有网关' };

async function stage(t: TestContext) {
  const f = fixture(t);
  const { ledger, projectId } = f;
  let now = Date.now();
  let app: Awaited<ReturnType<typeof consoleApp>>;
  const cards = createActionCards({ ledger, now: () => now, ...createCardHandlers({
    ledger, settings: createSettings({ ledger }), accounts: () => app.accounts,
  }) });
  app = await consoleApp(t, { f, actionCards: cards });
  const add = (name: string, route = provider) => app.accounts.put({
    executor: 'dsh', name, provider: route, credential: 'fixture-original',
    tiers: { standard: dshCustomStarterTier(route)! },
  }, USER).account;
  const source = add(target.source_account);
  ledger.setProjectLogins(projectId, [source.id], USER);
  const request = { cardKind: 'account_create_api_key', reason: '新建网关', actor: 'router', projectId, target };
  const open = () => cards.request(request).card_id;
  return { ...f, cards, request, open, add, source, advance: (ms: number) => { now += ms; } };
}

test('only a project login reference resolves a custom gateway, on browser begin only', async t => {
  const { cards, open, dump } = await stage(t);
  const id = open();
  assert.equal(open(), id);
  assert.ok(!JSON.stringify(cards.list()).includes(provider.baseURL));
  const { gateway } = cards.begin(id, owner);
  assert.deepEqual(gateway?.routes[0]?.provider, provider);
  assert.ok(gateway?.name);
  assert.ok(!JSON.stringify(gateway).includes('fixture-original'));
  assert.ok(!JSON.stringify(dump()).includes('fixture-original'));
});

test('reject injected fields, external origin, unknown, unsafe and cross-project sources before persisting', async t => {
  const { cards, request, ledger, source, add, projectId } = await stage(t);
  for (const bad of [
    { ...target, baseURL: provider.baseURL }, { ...target, provider }, { ...target, credential: 'private' },
    { ...target, source_account: '' }, { ...target, source_account: 'unknown' }, { source_account: source.name },
    { ...target, executor: 'codex' }, { executor: 'dsh', ticket: 'private' },
  ]) assert.throws(() => cards.request({ ...request, target: bad }));
  assert.throws(() => cards.request({ ...request, origin: 'external' }));
  const other = ledger.createProject({ name: '其他', loginMode: 'selected' }, USER);
  for (const id of [null, other]) assert.throws(() => cards.request({ ...request, projectId: id }));
  for (const extra of [{ baseURL: provider.baseURL + '?token=private' }, { baseURL: provider.baseURL + '#fake' },
    { baseURL: 'http:127.0.0.1' }, { models: [{ id: 'fixture', efforts: ['unknown'] }] },
    { more: 'headers: { key: private }' }, { models: [{ id: 'sk-' + 'X'.repeat(25) }] }]) {
    const unsafe = add('不可带入', { ...provider, ...extra } as typeof provider);
    ledger.setProjectLogins(projectId, [unsafe.id], USER);
    assert.throws(() => cards.request({ ...request, target: { ...target, source_account: unsafe.name } }));
  }
  assert.equal(cards.list().length, 0);
});

test('confirm current trusted address and protocol, accept edits only once', async t => {
  const { cards, open, add, ledger, projectId, source, dump } = await stage(t);
  const second = add('备用', { ...provider, baseURL: provider.baseURL + '/backup' });
  add('未授权');
  ledger.setProjectLogins(projectId, [source.id, second.id], USER);
  const id = open();
  const { ticket, gateway } = cards.begin(id, owner);
  assert.equal(gateway!.routes.length, 2);
  const selected = gateway!.routes[1]!;
  const edited = { ...selected.provider, api: 'anthropic-messages', models: [{ id: 'edited' }] };
  const confirmed_gateway = { version: selected.version, baseURL: edited.baseURL, api: edited.api };
  const payload = { name: '新网关', executor: 'dsh', provider: edited, credential: 'fixture-new-credential', confirmed_gateway };
  const send = (change = {}) => cards.submit(id, { ...owner, ticket, payload: { ...payload, ...change } });
  const foreign = provider.baseURL + '/unknown';
  for (const bad of [
    { confirmed_gateway: undefined }, { confirmed_gateway: { ...confirmed_gateway, api: provider.api } },
    { confirmed_gateway: { ...confirmed_gateway, version: gateway!.routes[0]!.version } },
    { provider: { line: 'official' } }, { provider: { ...edited, api: undefined } },
    { provider: { ...edited, models: [] } }, { provider: { ...edited, more: 'headers: {}' } },
    { provider: { ...edited, baseURL: foreign }, confirmed_gateway: { ...confirmed_gateway, baseURL: foreign } },
    { provider: { ...edited, models: [{ id: 'edited', token: 'private' }] } }, { max_runs: 10 },
  ]) await assert.rejects(send(bad));
  assert.equal(ledger.listAccounts().some(a => a.name === payload.name), false);
  await send();
  await assert.rejects(send(), /消费/);
  assert.deepEqual(ledger.listAccounts().filter(a => a.name === payload.name).map(a => a.provider), [edited]);
  assert.ok(!JSON.stringify(dump()).includes(payload.credential));
  assert.ok(!JSON.stringify(dump()).includes(ticket));
});

for (const failure of ['revoked before begin', 'revoked before submit', 'changed', 'expired card', 'expired ticket']) {
  test('gateway refuses ' + failure, async t => {
    const { cards, open, projectId, ledger, source, advance } = await stage(t);
    const id = open();
    if (failure === 'expired card') advance(ACTION_CARD_TTL_MS);
    if (failure === 'revoked before begin') ledger.setProjectLogins(projectId, [], USER);
    if (failure === 'expired card' || failure === 'revoked before begin') {
      assert.throws(() => cards.begin(id, owner));
      return;
    }
    const { ticket, gateway } = cards.begin(id, owner);
    if (failure === 'expired ticket') advance(ACTION_CARD_TICKET_TTL_MS);
    if (failure === 'revoked before submit') ledger.setProjectLogins(projectId, [], USER);
    if (failure === 'changed') ledger.renameAccount(source.id, '已变更', USER);
    const confirmed_gateway = { version: gateway!.routes[0]!.version, baseURL: provider.baseURL, api: provider.api };
    await assert.rejects(cards.submit(id, { ...owner, ticket, payload: {
      name: '新网关', executor: 'dsh', credential: 'fixture-new', provider, confirmed_gateway,
    } }), /过期|授权|变更/);
    assert.equal(ledger.listAccounts().some(a => a.name === '新网关'), false);
  });
}
