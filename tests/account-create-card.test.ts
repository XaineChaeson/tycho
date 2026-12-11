// Guards against an incomplete or unauthorized account save, a credential escaping into
// ordinary records, and two accounts being created when one card's submission is replayed.
import './guard.ts';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createActionCards } from '../service/action-cards.ts';
import { createCardHandlers } from '../service/config-actions/cards.ts';
import { createSettings } from '../service/settings.ts';
import { ACTION_CARD_TICKET_HEADER } from '../shared/config-parity.ts';
import { consoleApp, TOOL_TOKEN } from './console-helpers.ts';
import { fixture } from './helpers.ts';

const credential = 'sk-card-fixture-key-911172123415';
const provider = {
  line: 'custom', baseURL: 'http://127.0.0.1:31459/v1', api: 'openai-completions',
  models: [{ id: 'fixture-model' }, { id: 'vision-model', image: true, efforts: ['high'] }],
};
const payload = { name: '测试网关', executor: 'dsh', provider, credential };

test('account card checks owner, line and fields before saving once, with safe readback', async (t) => {
  const f = fixture(t);
  let app: Awaited<ReturnType<typeof consoleApp>>;
  const cards = createActionCards({ ledger: f.ledger, ...createCardHandlers({
    ledger: f.ledger, settings: createSettings({ ledger: f.ledger }), accounts: () => app.accounts,
  }) });
  app = await consoleApp(t, { f, actionCards: cards });
  app.state.current = f.ledger.receiveMessage({
    channel: 'console', externalId: 'gateway-request', actor: 'console', text: '添加测试网关', projectId: f.projectId,
  }).id;
  const envelope = await app.post('/tools/call', {
    name: 'request_action_card',
    arguments: { card_kind: 'account_create_api_key', reason: '办理网关', target: { executor: 'dsh' } },
  }, { Authorization: `Bearer ${TOOL_TOKEN}` });
  const { content } = await envelope.json() as { content: { text: string }[] };
  const { card_id: id } = JSON.parse(content[0]!.text);
  const path = `/api/action-cards/${id}`;
  const { ticket } = await (await app.post(path + '/begin', {})).json() as { ticket: string };
  const send = (body: unknown, headers: Record<string, string> = app.browser) =>
    app.post(path + '/submit', body, { ...headers, [ACTION_CARD_TICKET_HEADER]: ticket });
  assert.equal((await send(payload, { Authorization: `Bearer ${TOOL_TOKEN}` })).status, 401);
  const other = await app.exchange(await app.newLink());
  const cookie = other.headers.get('set-cookie')!.split(';')[0]!;
  assert.equal((await send(payload, { ...app.origin, Cookie: cookie })).status, 403);
  assert.equal((await send(payload, { ...app.browser, Origin: 'https://outside.invalid' })).status, 403);
  for (const [body, error] of [
    [{ ...payload, executor: 'codex', provider: undefined }, /执行器/],
    [{ ...payload, provider: undefined }, /线路/],
    [{ ...payload, credential: ' ' }, /密钥/],
    [{ ...payload, provider: { ...provider, models: [] } }, /至少要填一个模型/],
    [{ ...payload, provider: { ...provider, api: 'bogus' } }, /协议/],
    [{ ...payload, provider: { ...provider, baseURL: `http://user:${credential}@127.0.0.1/v1` } }, /地址|密钥/],
    [{ ...payload, provider: { ...provider, baseURL: 'http://127.0.0.1/v1?key=private' } }, /地址/],
    [{ ...payload, provider: { ...provider, more: 'headers: { x-secret: private }' } }, /字段|设置/],
    [{ ...payload, provider: { ...provider, models: [{ id: 'fixture-model', credential }] } }, /字段|密钥/],
    [{ ...payload, name: credential }, /密钥/],
    [{ ...payload, id: 't1' }, /字段/],
  ] as const) {
    const response = await send(body);
    assert.equal(response.status, 400);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    const reply = await response.text();
    assert.match(reply, error);
    assert.ok(!reply.includes(credential));
  }
  assert.equal(f.ledger.listAccounts().some((account) => account.executor === 'dsh'), false);
  const answers = await Promise.all([send(payload), send(payload)]);
  assert.deepEqual(answers.map((res) => res.status).sort(), [200, 409]);
  for (const res of answers) assert.ok(!(await res.text()).includes(credential));
  const [account, ...others] = app.accounts.list().filter((row) => row.executor === 'dsh');
  assert.ok(account);
  assert.equal(others.length, 0);
  assert.deepEqual(account.provider, provider);
  for (const tier of ['standard', 'light']) {
    assert.match(account.tiers[tier]!.text, /provider: .*tycho/);
    assert.match(account.tiers[tier]!.text, /model: .*fixture-model/);
  }
  assert.equal(app.accounts.credentialOf(account.id)?.value === credential, true);
  assert.ok(!JSON.stringify(f.dump()).includes(credential));
  assert.ok(!(await (await app.get('/api/accounts')).text()).includes(credential));
  assert.ok(!(await (await app.get('/api/action-cards')).text()).includes(credential));

  const legacy = cards.request({ cardKind: 'account_create_api_key', actor: 'router', reason: '旧版官方线路卡', projectId: f.projectId });
  const legacyPath = `/api/action-cards/${legacy.card_id}`;
  const begin = await (await app.post(legacyPath + '/begin', {})).json() as { ticket: string };
  const official = await app.post(legacyPath + '/submit', { ...payload, name: '官方', provider: { line: 'official' } },
    { ...app.browser, [ACTION_CARD_TICKET_HEADER]: begin.ticket });
  assert.equal(official.status, 200);
  assert.deepEqual(app.accounts.list().find((row) => row.name === '官方')?.provider, { line: 'official' });
});

test('account creation rolls back when card completion fails and the same ticket can retry', async (t) => {
  let fail = false;
  const f = fixture(t, { testHooks: { beforeCommit(actions) {
    if (fail && actions.includes('action_card.complete')) throw new Error('fixture commit failure');
  } } });
  let app: Awaited<ReturnType<typeof consoleApp>>;
  const cards = createActionCards({ ledger: f.ledger, ...createCardHandlers({
    ledger: f.ledger, settings: createSettings({ ledger: f.ledger }), accounts: () => app.accounts,
  }) });
  app = await consoleApp(t, { f, actionCards: cards });
  const { card_id: id } = cards.request({ cardKind: 'account_create_api_key', actor: 'router', reason: '办理网关', projectId: f.projectId });
  const { ticket } = cards.begin(id, { actor: 'console:owner', sessionId: 'owner' });
  const submit = () => cards.submit(id, { actor: 'console:owner', sessionId: 'owner', ticket, payload });
  fail = true;
  await assert.rejects(submit, /fixture commit failure/);
  assert.equal(cards.list()[0]?.status, 'in_progress');
  assert.equal(app.accounts.list().filter((row) => row.executor === 'dsh').length, 0);
  fail = false;
  await submit();
  assert.equal(app.accounts.list().filter((row) => row.executor === 'dsh').length, 1);
});
