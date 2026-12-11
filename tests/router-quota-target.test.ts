// Protect the real target reader against an alias of the exhausted subscription, off-slot,
// unauthorized, Worker-only and wrong-machine candidates, for both Host and machine placement.
import './guard.ts';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { routerTargetReader } from '../service/router-target-reader.ts';
import { hardQuotaResult } from '../shared/provider-quota.ts';
import { geminiInlineErrorKind } from '../shared/transient-error.ts';
import { claudeTier, fixture, USER } from './helpers.ts';

test('recorded hard quota result is distinct from temporary throttling and unrelated failures', () => {
  const last = readFileSync(new URL('./fixtures/claude/2.1.309-win/limit.ndjson', import.meta.url), 'utf8').trim().split('\n').at(-1)!;
  assert.ok(hardQuotaResult(JSON.parse(last)));
  for (const result of ['429 Too Many Requests', 'quota service unavailable', 'usage limit reached for requests per minute', 'quota exhausted for RPM', 'network failure']) {
    assert.equal(hardQuotaResult({ is_error: true, api_error_status: 429, result }), false);
  }
  assert.equal(hardQuotaResult({ is_error: false, result: 'usage limit reached' }), false);
  assert.equal(geminiInlineErrorKind('⚠ RESOURCE_EXHAUSTED (code 429): Too many requests'), 'rate_limited');
  assert.equal(geminiInlineErrorKind('⚠ RESOURCE_EXHAUSTED (code 429): usage limit reached'), 'quota');
  const reset = 'You have exhausted your capacity on this model. Your quota will reset after 2h15m.';
  assert.equal(geminiInlineErrorKind('⚠ ' + reset + ' (RESOURCE_EXHAUSTED (code 429): quota)'), 'quota');
  assert.equal(geminiInlineErrorKind('An example: ⚠ ' + reset), null);
  assert.equal(geminiInlineErrorKind('⚠ ' + reset + ' This is a quotation.'), null);
  assert.equal(geminiInlineErrorKind('⚠ RESOURCE_EXHAUSTED (code 429): model capacity unavailable'), 'rate_limited');
});

for (const mode of ['host', 'machine'] as const) test(mode + ' selects only an authorized independent login and honors a pin', t => {
  const { ledger, projectId } = fixture(t);
  const tiers = { standard: claudeTier('test') };
  const machine = ledger.joinMachine({ id: 'lead-node', host: 'lead-node', nodeId: 'node-lead', tokenHash: 'fixture',
    platform: 'linux', ephemeral: false, source: null }, USER);
  if (mode === 'machine') ledger.setProjectPlacement(projectId, { placement_mode: mode, placement_machines: [machine.uid] }, USER);
  const ids = ['primary', 'shared', 'unused', 'denied', 'secondary', 'reserve', 'worker'];
  for (const id of ids) ledger.putAccount({ id, name: id, executor: id === 'worker' ? 'dsh' : 'claude', tiers }, USER, 'ref-' + id);
  ledger.putMachineLogin({ machine: 'h1', executor: 'claude', tiers }, USER);
  const elsewhere = ledger.getMachineLogin('h1', 'claude')!;
  const permitted = [...ids.filter(id => id !== 'denied'), elsewhere.id];
  ledger.setProjectLogins(projectId, permitted, USER);
  ledger.setTierDispatchSlots('standard', { p1: ['shared', 'denied', 'worker', elsewhere.id, 'secondary'],
    p2: ['reserve'], off: ['unused'] });
  ledger.noteIdentity('primary', { quotaOwner: 'fixture-shared' });
  ledger.noteIdentity('shared', { quotaOwner: 'fixture-shared' });
  ledger.restRouterLogin('primary', { message: 'usage limit reached' });
  const store = { list: () => [...ledger.listAccounts(), ...ledger.listMachineLogins()],
    get: (id: string) => ledger.getAccount(id) ?? ledger.getMachineLoginById(id) };
  const executors = [{ executor: 'claude', installed: true, logged_in: true, version: null }];
  const read = routerTargetReader(ledger, store, { connected: () => true, supportsLeadTurns: () => true,
    reportedExecutors: () => ({ at: new Date().toISOString(), executors }) });
  const choice = { account: 'primary', tier: 'standard', source: 'global' } as const;
  assert.equal(read(projectId, null, choice).account_id, 'secondary');
  assert.match(read(projectId, null, { ...choice, source: 'project' }).problem ?? '', /固定/);
  ledger.setProjectLogins(projectId, permitted.filter(id => id !== 'secondary'), USER);
  assert.equal(read(projectId, null, choice).account_id, 'reserve');
  ledger.setProjectLogins(projectId, ['primary', 'shared', 'unused', 'worker'], USER);
  assert.match(read(projectId, null, choice).problem ?? '', /没有.*候补/);
});
