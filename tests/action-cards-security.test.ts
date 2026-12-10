// Guards the fail-closed security invariants of Wave A's zero-secret `action_card` protocol
// and the `nodeLeadToolsCall` redaction fix in `service/http.ts`:
//   - MCP `request_action_card` and `GET /api/action-cards` never leak tickets or secret material;
//   - external-origin turns are rejected at both MCP and service layers;
//   - raw secrets / secret-bearing fields in card requests are rejected fail-closed;
//   - `(card_kind, target_key)` dedupe, per-project (5) and global (15) open-card quotas;
//   - 256-bit one-time ticket minted ONLY on authenticated owner `POST /api/action-cards/:id/begin`,
//     bound to `visitor.id`, stored strictly as `sha256(ticket)`, verified via `timingSafeEqual`;
//   - `submit`/`complete` enforce `X-Tycho-Card-Ticket` + same-origin + session binding + 5m/15m TTL
//     + single-statement atomic SQLite CAS (`changes === 1`) + security headers (`Cache-Control: no-store`,
//     `X-Content-Type-Options: nosniff`, `X-Frame-Options: DENY`);
//   - completion wakes the requesting project strictly via closed server-side sanitized template
//     (zero submitted secrets persisted in ledger/change/message);
//   - `POST /api/node/lead-tools/call` redacts remote turn `tools_token` & `credential_value` in `router_call`.
import './guard.ts';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ACTION_CARD_TICKET_HEADER, ACTION_CARD_TICKET_TTL_MS, ACTION_CARD_TTL_MS } from '../shared/config-parity.ts';
import { createActionCards } from '../service/action-cards.ts';
import { createConfigProposals } from '../service/config-proposals.ts';
import { createLeadTurnAuth } from '../service/lead-turn-auth.ts';
import { createSettings } from '../service/settings.ts';
import { consoleApp, TOOL_TOKEN } from './console-helpers.ts';
import { fixture, memoryLogins, USER } from './helpers.ts';

function assertSecurityHeaders(res: Response): void {
  assert.equal(res.headers.get('cache-control'), 'no-store');
  assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(res.headers.get('x-frame-options'), 'DENY');
}

test('action_card enforces zero-ticket MCP/list, dedupe, 5/15 quotas, secret & external rejection, and closed-template wakeup', async (t) => {
  let clock = Date.parse('2026-12-10T09:00:00.000Z');
  const f = fixture(t);
  let wokeScopes: Array<[string, string | null]> = [];
  const receivedSecrets: string[] = [];
  const actionCards = createActionCards({
    ledger: f.ledger,
    now: () => clock,
    onSubmit(_card, payload) {
      if (typeof payload.secret === 'string') receivedSecrets.push(payload.secret);
    },
    onWakeScope: (pid, lid) => { wokeScopes.push([pid, lid]); },
  });
  const configProposals = createConfigProposals({
    ledger: f.ledger,
    settings: createSettings({ ledger: f.ledger }),
    logins: memoryLogins({}),
    connected: () => true,
  });
  const app = await consoleApp(t, { f, now: () => clock, configProposals, actionCards });
  app.state.current = f.ledger.receiveMessage({ channel: 'console', externalId: 'turn-1', actor: 'console', projectId: f.projectId, text: '帮我配置企业微信密钥' }).id;
  const bearer = { Authorization: `Bearer ${TOOL_TOKEN}` };

  // 1. Secret material in card request is refused fail-closed.
  const secretAttempt = await app.post('/tools/call', {
    name: 'request_action_card',
    arguments: { card_kind: 'wecom_secret_set', reason: '配置 ghp_1234567890abcdef1234567890abcdef1234', target: { bot_id: 'b1' } },
  }, bearer);
  const secretBody = await secretAttempt.json() as { isError?: boolean; content: { text: string }[] };
  assert.equal(secretBody.isError, true);
  assert.match(secretBody.content[0]!.text, /安全护栏拒绝/);

  // 2. External origin directly rejected at service layer too.
  assert.throws(
    () => actionCards.request({ cardKind: 'wecom_secret_set', reason: 'ext', projectId: f.projectId, actor: 'router', origin: 'external' }),
    /外部来源/,
  );

  // 3. Valid MCP `request_action_card` returns strictly sanitized envelope (zero ticket, zero hash).
  const req1 = await app.post('/tools/call', {
    name: 'request_action_card',
    arguments: { card_kind: 'wecom_secret_set', reason: '需要主人录入企业微信密钥', target: { bot_id: 'bot-alpha' } },
  }, bearer);
  const res1 = await req1.json() as { isError?: boolean; content: { text: string }[] };
  assert.equal(res1.isError, undefined, res1.content[0]!.text);
  const card1 = JSON.parse(res1.content[0]!.text) as Record<string, unknown>;
  assert.deepEqual(Object.keys(card1).sort(), ['card_id', 'card_kind', 'deduped', 'expires_at', 'status', 'summary']);
  assert.equal(card1.card_kind, 'wecom_secret_set');
  assert.equal(card1.status, 'open');
  assert.equal(card1.deduped, false);

  // 4. Same `(card_kind, target_key)` deduplicates cleanly.
  const reqDup = await app.post('/tools/call', {
    name: 'request_action_card',
    arguments: { card_kind: 'wecom_secret_set', reason: '重复发起', target: { bot_id: 'bot-alpha' } },
  }, bearer);
  const cardDup = JSON.parse(((await reqDup.json()) as { content: { text: string }[] }).content[0]!.text) as Record<string, unknown>;
  assert.equal(cardDup.card_id, card1.card_id);
  assert.equal(cardDup.deduped, true);

  // 5. `GET /api/action-cards` & `list_config_proposals` expose zero ticket fields and include security headers.
  const listHttp = await app.get('/api/action-cards');
  assert.equal(listHttp.status, 200);
  assertSecurityHeaders(listHttp);
  const listJson = await listHttp.json() as { cards: Record<string, unknown>[] };
  assert.equal(listJson.cards.length, 1);
  assert.equal('ticket' in listJson.cards[0]!, false);
  assert.equal('ticket_hash' in listJson.cards[0]!, false);

  const mcpList = await app.post('/tools/call', { name: 'list_config_proposals', arguments: {} }, bearer);
  const mcpListBody = JSON.parse(((await mcpList.json()) as { content: { text: string }[] }).content[0]!.text) as { action_cards: Record<string, unknown>[] };
  assert.equal(mcpListBody.action_cards.length, 1);
  assert.equal('ticket' in mcpListBody.action_cards[0]!, false);

  // 6. Owner browser `begin` -> 256-bit ticket bound to `visitor.id`; SQLite stores only sha256(ticket).
  const id = String(card1.card_id);
  assert.equal((await app.post(`/api/action-cards/${id}/begin`, {}, bearer)).status, 401);
  const beginRes = await app.post(`/api/action-cards/${id}/begin`, {});
  assert.equal(beginRes.status, 200);
  assertSecurityHeaders(beginRes);
  const begun = await beginRes.json() as { card: { status: string; bound_session_id: string }; ticket: string; ticket_expires_at: string };
  assert.match(begun.ticket, /^[0-9a-f]{64}$/);
  assert.equal(begun.card.status, 'in_progress');
  assert.ok(begun.card.bound_session_id);
  assert.equal(JSON.stringify(f.dump()).includes(begun.ticket), false, 'raw ticket must never be persisted in SQLite');

  // Double begin -> 409.
  const beginAgain = await app.post(`/api/action-cards/${id}/begin`, {});
  assert.equal(beginAgain.status, 409);
  assertSecurityHeaders(beginAgain);

  // 7. `submit` rejects missing ticket, wrong ticket, cross-origin, and cross-session hijack!
  assert.equal((await app.post(`/api/action-cards/${id}/submit`, { secret: 'super-secret-value-12345' })).status, 403);
  assert.equal((await app.post(`/api/action-cards/${id}/submit`, { secret: 'super-secret-value-12345' }, { ...app.browser, [ACTION_CARD_TICKET_HEADER]: '0'.repeat(64) })).status, 403);

  // Second browser session tries to hijack with the real ticket -> 403!
  const secondExchange = await app.exchange(await app.newLink());
  const secondCookie = secondExchange.headers.get('set-cookie')!.split(';')[0]!;
  const hijack = await app.post(`/api/action-cards/${id}/submit`, { secret: 'x' }, { ...app.origin, Cookie: secondCookie, [ACTION_CARD_TICKET_HEADER]: begun.ticket });
  assert.equal(hijack.status, 403);
  assertSecurityHeaders(hijack);

  // Cross-origin with valid cookie & valid ticket -> 403!
  const crossOrigin = await app.post(`/api/action-cards/${id}/submit`, { secret: 'x' }, { Cookie: app.cookie, Origin: 'https://evil.example', [ACTION_CARD_TICKET_HEADER]: begun.ticket });
  assert.equal(crossOrigin.status, 403);

  // 8. Valid submit consumes atomically (`changes === 1`), burns ticket, writes closed sanitized receipt & wakeup message, never persists submitted secret!
  const secretValue = 'WECOM_TOP_SECRET_VALUE_999888777';
  const submitted = await app.post(`/api/action-cards/${id}/submit`, { secret: secretValue }, { ...app.browser, [ACTION_CARD_TICKET_HEADER]: begun.ticket });
  assert.equal(submitted.status, 200);
  assertSecurityHeaders(submitted);
  const subBody = await submitted.json() as { card: { status: string; receipt_summary: string; receipt_message_id: string } };
  assert.equal(subBody.card.status, 'completed');
  assert.equal(subBody.card.receipt_summary, '主人已完成企业微信密钥配置');
  assert.ok(subBody.card.receipt_message_id);
  assert.deepEqual(receivedSecrets, [secretValue]);
  assert.equal(JSON.stringify(f.dump()).includes(secretValue), false, 'submitted secret must never enter SQLite');
  assert.equal(wokeScopes.length, 1);
  assert.equal(wokeScopes[0]![0], f.projectId);

  // Replay with same ticket -> 409 Conflict!
  const replay = await app.post(`/api/action-cards/${id}/submit`, { secret: 'again' }, { ...app.browser, [ACTION_CARD_TICKET_HEADER]: begun.ticket });
  assert.equal(replay.status, 409);

  // 9. Per-project quota (5) and global quota (15) anti-spam enforcement.
  for (let i = 0; i < 5; i += 1) {
    actionCards.request({ cardKind: 'github_auth', target: { idx: i }, reason: `p1-${i}`, projectId: f.projectId, actor: 'router', origin: 'internal' });
  }
  assert.throws(
    () => actionCards.request({ cardKind: 'github_auth', target: { idx: 99 }, reason: 'overflow', projectId: f.projectId, actor: 'router', origin: 'internal' }),
    /最多 5 张/,
  );
  const p2 = f.ledger.createProject({ name: 'beta', loginMode: 'all' }, USER);
  const p3 = f.ledger.createProject({ name: 'gamma', loginMode: 'all' }, USER);
  const p4 = f.ledger.createProject({ name: 'delta', loginMode: 'all' }, USER);
  for (let i = 0; i < 5; i += 1) actionCards.request({ cardKind: 'github_auth', target: { p: 2, i }, reason: 'p2', projectId: p2, actor: 'router', origin: 'internal' });
  for (let i = 0; i < 5; i += 1) actionCards.request({ cardKind: 'github_auth', target: { p: 3, i }, reason: 'p3', projectId: p3, actor: 'router', origin: 'internal' });
  assert.throws(
    () => actionCards.request({ cardKind: 'github_auth', target: { p: 4, i: 0 }, reason: 'global-overflow', projectId: p4, actor: 'router', origin: 'internal' }),
    /全局最多 15 张/,
  );
});

test('action_card enforces 5m ticket TTL, 15m card TTL, complete flow, and cancel revocation', async (t) => {
  let clock = Date.parse('2026-12-10T10:00:00.000Z');
  const f = fixture(t);
  // Wave B3 makes `complete` verify the flow server-side. This test stands in for the flow service
  // to exercise the ticket/TTL/cancel mechanics; the real verifiers are covered by
  // `tests/config-actions-compute-cards.test.ts`.
  const actionCards = createActionCards({
    ledger: f.ledger,
    now: () => clock,
    onVerifyComplete(card, flowSessionId) {
      if (card.card_kind === 'oauth_login_claude' && flowSessionId === 'cl-flow-1') return;
      throw new Error('流程还没有真正完成');
    },
  });
  const app = await consoleApp(t, { f, now: () => clock, actionCards });

  // Interactive OAuth complete flow.
  const oauth = actionCards.request({ cardKind: 'oauth_login_claude', target: { slot: 'primary' }, reason: '登录 Claude', projectId: f.projectId, actor: 'router', origin: 'internal' });
  const oauthBegun = await (await app.post(`/api/action-cards/${oauth.card_id}/begin`, {})).json() as { ticket: string };
  const completed = await app.post(`/api/action-cards/${oauth.card_id}/complete`, { flow_session_id: 'cl-flow-1' }, { ...app.browser, [ACTION_CARD_TICKET_HEADER]: oauthBegun.ticket });
  assert.equal(completed.status, 200);
  assertSecurityHeaders(completed);
  const compBody = await completed.json() as { card: { status: string; flow_session_id: string; receipt_summary: string } };
  assert.equal(compBody.card.status, 'completed');
  assert.equal(compBody.card.flow_session_id, 'cl-flow-1');
  assert.equal(compBody.card.receipt_summary, '主人已完成 Claude 账号 OAuth 授权登录');

  // Ticket TTL expiry (5 minutes).
  const expiringTicket = actionCards.request({ cardKind: 'oauth_login_codex', target: { slot: 'codex-1' }, reason: '登录 Codex', projectId: f.projectId, actor: 'router', origin: 'internal' });
  const tBegun = await (await app.post(`/api/action-cards/${expiringTicket.card_id}/begin`, {})).json() as { ticket: string };
  clock += ACTION_CARD_TICKET_TTL_MS + 1000;
  const expiredTickRes = await app.post(`/api/action-cards/${expiringTicket.card_id}/complete`, {}, { ...app.browser, [ACTION_CARD_TICKET_HEADER]: tBegun.ticket });
  assert.equal(expiredTickRes.status, 410);

  // Cancel burns ticket and blocks later complete.
  const toCancel = actionCards.request({ cardKind: 'passphrase_manage', target: { op: 'set' }, reason: '设口令', projectId: f.projectId, actor: 'router', origin: 'internal' });
  const cBegun = await (await app.post(`/api/action-cards/${toCancel.card_id}/begin`, {})).json() as { ticket: string };
  const cancelled = await app.post(`/api/action-cards/${toCancel.card_id}/cancel`, { note: '暂不设置' });
  assert.equal(cancelled.status, 200);
  assertSecurityHeaders(cancelled);
  assert.equal((await app.post(`/api/action-cards/${toCancel.card_id}/complete`, {}, { ...app.browser, [ACTION_CARD_TICKET_HEADER]: cBegun.ticket })).status, 409);

  // Card TTL expiry (15 minutes).
  const expiringCard = actionCards.request({ cardKind: 'weixin_auth', target: { ch: 'wx' }, reason: '扫码', projectId: f.projectId, actor: 'router', origin: 'internal' });
  clock += ACTION_CARD_TTL_MS + 1000;
  assert.equal((await app.post(`/api/action-cards/${expiringCard.card_id}/begin`, {})).status, 410);
});

test('nodeLeadToolsCall redacts remote turn tools_token and account credential_value in stored router_call rows', async (t) => {
  const f = fixture(t);
  f.ledger.setWhitelist({ console: ['console'] }, USER);
  const lead = f.ledger.createLead(f.projectId, { name: 'remote-lead', charter: '远程分管' }, USER);
  const machine = f.ledger.joinMachine({ id: 'node-r1', host: 'node-r1', nodeId: 'nid-r1', tokenHash: 'th-r1', platform: 'linux', source: null, ephemeral: false }, USER);
  const msg = f.ledger.receiveMessage({ channel: 'console', externalId: 'remote-turn-msg', actor: 'console', projectId: f.projectId, leadId: lead.id, text: '核对安全' });
  const segment = f.ledger.ensureSegment(f.projectId, lead.id);
  const context = f.ledger.openContext({ segmentId: segment.id, projectId: f.projectId, leadId: lead.id, marker: 'marker-redact', launch: {}, knowledge: [] });
  const turnId = '01M9REMOTETURN000000000001';
  const accountCred = 'REMOTE_ACCOUNT_SECRET_TOKEN_XYZ987654321';
  const leadTurnAuth = createLeadTurnAuth({ isWritable: () => true });
  const toolsToken = leadTurnAuth.issue({
    turnId,
    projectId: f.projectId,
    leadId: lead.id,
    machineId: machine.id,
    machineUid: machine.uid,
    messageId: msg.id,
    messageIds: [msg.id],
    contextId: context.id,
  });
  const app = await consoleApp(t, {
    f,
    leadTurnAuth,
    remoteLeadTurns: {
      credentialForTurn: (tid, mid) => (tid === turnId && mid === machine.id
        ? { tools_token: toolsToken, credential_value: accountCred }
        : null),
    },
  });

  // Call a tool via `/api/node/lead-tools/call` whose arguments echo both `toolsToken` and `accountCred`.
  const res = await app.post('/api/node/lead-tools/call', {
    name: 'ask_user',
    arguments: {
      title: '测试脱敏',
      questions: [{ question: `请勿记录 ${toolsToken} 和 ${accountCred}` }],
    },
  }, { Authorization: `Bearer ${toolsToken}` });
  assert.equal(res.status, 200);

  const stored = f.peek<{ request: string | null; result: string | null }>('SELECT request, result FROM router_call ORDER BY rowid DESC LIMIT 1');
  assert.equal(stored.length, 1);
  assert.ok(stored[0]!.request);
  assert.equal(stored[0]!.request!.includes(toolsToken), false, 'tools_token must be redacted from router_call.request');
  assert.equal(stored[0]!.request!.includes(accountCred), false, 'credential_value must be redacted from router_call.request');
  assert.match(stored[0]!.request!, /\[已隐去的密钥\]/);
  if (stored[0]!.result) {
    assert.equal(stored[0]!.result.includes(toolsToken), false);
    assert.equal(stored[0]!.result.includes(accountCred), false);
  }
});
