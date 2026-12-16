// Prevent promoting ordinary ACP to lead access or treating an observed call as safe to replay.
import './guard.ts';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { dshLeadFailure, dshLeadHandshake, dshLeadReady, dshSideAskReady, dshTurnTools, dshLeadDrivers } from '../adapters/dsh-lead.ts';
import { fixture } from './helpers.ts';
import { ulid } from '../service/ids.ts';
import { ROUTER_RECEIPT, routerCallReceipt } from '../shared/trajectory.ts';
import { hardQuotaResult } from '../shared/provider-quota.ts';

const recording = JSON.parse(readFileSync(new URL('./fixtures/dsh/0.3.0-rc.2-macos/stdio.json', import.meta.url), 'utf8'));
const { init, failures } = recording;

test('official stdio initialize lacks lead capabilities even with a matching synthetic catalog', () => {
  assert.equal(init.protocolVersion, 1);
  assert.equal(dshLeadHandshake(init), false);
  const catalog = (tools: string[]) => ({ _meta: { tychoLead: { tools } } });
  assert.equal(dshLeadReady(init, catalog(['mcp__tycho__echo']), ['echo']), false);
  assert.equal(dshSideAskReady(init, catalog([])), false);
});

test('the same native failure can follow zero or one echo, and neither API proves an error class', () => {
  assert.deepEqual(failures.before, failures.after);
  for (const group of [failures.errors, failures.messages]) {
    assert.equal(group.length, 3);
    for (const error of group) {
      assert.equal(error.code, -32603);
      assert.equal(Object.hasOwn(error, 'data'), false);
      assert.deepEqual(dshLeadFailure(error), { is_error: true, result: 'dsh 回合未确认完成' });
    }
  }
});

test('observed activity never supplies a missing quota classification prerequisite', () => {
  const failure = dshLeadFailure({ data: { tychoLeadCode: 'QUOTA', status: 402 } }, true);
  assert.equal(failure.tool_activity, true);
  assert.equal(failure.error_kind, undefined);
});

test('the bridge uses the single-result contract and accepts only its own tool names', () => {
  const driver = dshLeadDrivers([]).lead;
  assert.equal(driver.replyMode, 'legacy');
  const diagnostic = driver.parseLine(JSON.stringify({ type: 'result', is_error: true, result: 'invalid api key' }))[0];
  assert(diagnostic?.kind === 'diagnostic' && diagnostic.cause === 'other');
  const handshake = { _meta: { tychoLead: { version: 1, receipts: true } } };
  assert(!dshLeadHandshake({ ...handshake, protocolVersion: 2 }));
  for (const name of ['', 'echo!', 'echo ', 'echo\n', 'mcp__tycho__echo']) {
    const session = { _meta: { tychoLead: { tools: ['mcp__tycho__' + name] } } };
    assert(!dshLeadReady(handshake, session, [name]));
  }
});

test('native completed, text and unpaired metadata do not establish receipt', () => {
  const [start, end] = recording.toolFrames;
  const receipt = '00000000000000000000000001';
  const completed = { ...end, _meta: { [ROUTER_RECEIPT]: receipt } };
  const tools = dshTurnTools(['echo']);
  assert.equal(tools.observed, undefined);
  tools.observe(start);
  assert.equal(tools.observed, true);
  assert.equal(tools.observe(end), undefined);
  assert.equal(tools.observe(completed), undefined);
  assert.equal(dshTurnTools(['echo']).observe(completed), undefined);
  for (const bad of [{ ...start, title: 'builtin' }, { ...start, status: 'failed' }]) {
    const invalid = dshTurnTools(['echo']);
    invalid.observe(bad);
    assert.equal(invalid.observe(completed), undefined);
  }
  const malformed = dshTurnTools(['echo']);
  malformed.observe(start);
  assert.equal(malformed.observe({ ...completed, _meta: { [ROUTER_RECEIPT]: 'I'.repeat(26) } }), undefined);
  assert.equal(malformed.observe(completed), undefined);
  const repeated = dshTurnTools(['echo']);
  repeated.observe(start);
  repeated.observe(start);
  assert.equal(repeated.observe(completed), undefined);
  const fresh = dshTurnTools(['echo']);
  fresh.observe(start);
  assert.equal(fresh.observe({ ...completed, title: 'changed' }), undefined);
  assert.equal(fresh.observe(completed), undefined);
  for (const id of ['first', 'second']) {
    fresh.observe({ ...start, toolCallId: id });
    assert.equal(fresh.observe({ ...completed, toolCallId: id }), id === 'first' ? receipt : undefined);
  }
});

test('structured errors cannot turn contradictory or missing evidence into a retry', () => {
  const classify = (status: unknown, activity: unknown, observed?: true) =>
    dshLeadFailure({ data: { tychoLeadCode: 'QUOTA', status, toolActivity: activity } }, observed);
  for (const bad of [500, '402', null, 200]) assert(!hardQuotaResult({ ...classify(bad, false) }));
  assert(!hardQuotaResult({ ...classify(402, undefined, true) }));
  assert(hardQuotaResult({ ...classify(402, false) }));
  assert.equal(classify(402, false, true).tool_activity, true);
  assert.equal(dshLeadFailure({ data: { tychoLeadCode: 'SERVER', status: 503.5, toolActivity: false } }).error_kind, undefined);
  const driver = dshLeadDrivers([]).lead;
  for (const [raw, expected] of [
    [{ data: { tychoLeadCode: 'AUTH', status: 401 } }, 'auth'],
    [{ data: { tychoLeadCode: 'QUOTA', status: 402, toolActivity: false } }, 'quota'],
    [{ data: { tychoLeadCode: 'SERVER', status: 503, toolActivity: false } }, 'network'],
    [failures.errors[1], 'other'],
  ] as const) {
    const diagnostic = driver.parseLine(JSON.stringify({ type: 'result', ...dshLeadFailure(raw) }))[0];
    assert(diagnostic?.kind === 'diagnostic');
    assert.equal(diagnostic.cause, expected);
  }
});

test('the older ACP transcript does not inherit the structured headless errors', () => {
  const old = JSON.parse(readFileSync(new URL('./fixtures/dsh/0.2.2-rc.5-macos/lead-protocol.json', import.meta.url), 'utf8'));
  for (const status of [401, 402, 429]) {
    assert.deepEqual(old.acp.errors[status].error, old.acp.errors[401].error);
    assert.equal(old.headless.errors[status].final.reason.error.status, status);
    assert.deepEqual(dshLeadFailure(old.acp.errors[status].error), { is_error: true, result: 'dsh 回合未确认完成' });
  }
});

test('only a matched MCP receipt for a returned call in this scope can confirm the ledger', t => {
  const { ledger, projectId } = fixture(t);
  const messageId = ledger.receiveMessage({ projectId, channel: 'console', actor: 'user', externalId: 'receipt', text: 'fixture' }).id;
  ledger.takeNextTurn(projectId);
  const contextId = ledger.openContext({ projectId, segmentId: ledger.currentSegment(projectId)!.id,
    marker: 'fixture', launch: {}, knowledge: [] }).id;
  const [start, end] = recording.toolFrames;
  for (const gone of [true, false]) {
    const id = ulid();
    ledger.startRouterCall({ id, projectId, messageId, messageIds: [messageId], name: 'echo', contextId, request: '{}' });
    const result = routerCallReceipt({ isError: false }, { callId: id, clientGone: gone, storedText: 'fixture' });
    ledger.finishRouterCall(id, result.state, result.text);
    const confirmed = () => ledger.routerCall(projectId, id)?.receipt_confirmed;
    const bare = dshTurnTools(['echo']);
    bare.observe(start);
    assert.equal(bare.observe(end), undefined);
    assert.equal(confirmed(), false);
    const paired = dshTurnTools(['echo']);
    paired.observe(start);
    const proof = paired.observe({ ...end, _meta: result.reply._meta });
    assert.equal(proof, id);
    ledger.confirmRouterCall(projectId, 'other', contextId, proof);
    ledger.confirmRouterCall(projectId, messageId, 'other', proof);
    ledger.confirmRouterCall('other', messageId, contextId, proof);
    assert.equal(confirmed(), false);
    ledger.confirmRouterCall(projectId, messageId, contextId, proof);
    assert.equal(confirmed(), !gone);
  }
});
