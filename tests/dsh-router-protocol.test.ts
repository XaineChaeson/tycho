// Guards against accepting an unpatched dsh or a partial tool roster, and retrying an ambiguous result.
import './guard.ts';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createLeadProcessStore } from '../service/lead-process-store.ts';
import { registry } from '../adapters/registry.ts';
import { dshLeadFailure, dshLeadReady, dshLeadDrivers, dshSideAskReady } from '../adapters/dsh-lead.ts';
import { npmCmdScript } from '../node/launch.ts';
import { previewWindowsShim, npmProgress } from '../scripts/dsh-lead-preview.ts';

test('Windows can resolve the separate lead preview command directly to its Node entry', () => {
  assert.equal(npmCmdScript('C:\\preview\\bin\\dsh-lead-preview.cmd', () => previewWindowsShim('dsh-lead-preview.mjs')),
    'C:\\preview\\bin\\dsh-lead-preview.mjs');
});

test('only the negotiated native version and exact registered tool names may start a lead', () => {
  const protocol = { _meta: { tychoLead: { version: 1, receipts: true } } };
  const session = { _meta: { tychoLead: { tools: ['mcp__tycho__b', 'mcp__tycho__a'] } } };
  assert.equal(dshLeadReady(protocol, session, ['a', 'b']), true);
  assert.equal(dshLeadReady({}, session, ['a', 'b']), false);
  assert.equal(dshLeadReady({ _meta: { tychoLead: { version: 1 } } }, session, ['a', 'b']), false);
  assert.equal(dshLeadReady(protocol, {}, ['a', 'b']), false);
  assert.equal(dshLeadReady(protocol, session, ['a']), false);
  assert.equal(dshLeadReady(protocol, session, ['a', 'a']), false);
  const empty = { _meta: { tychoLead: { tools: [] } } };
  assert.equal(dshLeadReady(protocol, empty, []), false);
  assert.equal(dshSideAskReady(protocol, session), false);
  assert.equal(dshSideAskReady(protocol, {}), false);
  assert.equal(dshSideAskReady({}, empty), false);
  assert.equal(dshSideAskReady(protocol, empty), true);
});

test('quota and transient recovery need native evidence and an explicit tool-activity observation', () => {
  const failure = (code: string, status: number, toolActivity?: boolean) =>
    dshLeadFailure({ data: { tychoLeadCode: code, status, toolActivity } });
  assert.deepEqual(failure('AUTH', 401, false), {
    is_error: true, result: 'dsh authentication required', api_error_status: 401, tool_activity: false,
  });
  assert.equal(failure('QUOTA', 402, false).error_kind, 'quota');
  assert.equal(failure('QUOTA', 402, true).tool_activity, true);
  assert.equal(failure('QUOTA', 402).error_kind, undefined);
  for (const code of ['SERVER', 'TRANSPORT', 'TIMEOUT']) {
    assert.equal(failure(code, 503, false).error_kind, 'transient_network');
    assert.equal(failure(code, 503, true).error_kind, undefined);
    assert.equal(failure(code, 503).error_kind, undefined);
    assert.equal(failure(code, 429, false).error_kind, undefined);
  }
  assert.equal(failure('RATE_LIMIT', 429, false).error_kind, undefined);
  assert.equal(failure('QUOTA', 401, false).error_kind, undefined);
  assert.equal(dshLeadFailure({ message: 'usage limit reached; private metadata' }).result, 'dsh 回合未确认完成');
});

test('npm progress exposes bounded phase counters and error codes without raw npm output', () => {
  const log = npmProgress();
  for (const line of [
    'npm http fetch GET 200 https://private.invalid/secret 21ms (cache miss)',
    'npm http fetch GET 200 https://private.invalid/secret.tgz 32ms (cache miss)',
    'npm timing reifyNode:node_modules/secret Completed in 100ms',
    'npm info run secret@1.0.0 postinstall node_modules/secret node install',
    'npm error code ETIMEDOUT',
    'npm error message private text',
  ]) log.observe(line);
  assert.deepEqual(log.snapshot(), { manifests: 1, tarballs: 1, unpacked: 1, scripts: 1, slowestFetchMs: 32, error: 'ETIMEDOUT' });
});

test('inactive lead and side ask never accept an ambient login, a foreign protocol or an undeclared route', () => {
  assert(!registry.supports('dsh', 'lead') && !registry.supports('dsh', 'sideAsk'));
  assert(registry.supports('dsh', 'worker') && registry.supports('dsh', 'review'));
  const baseUrl = 'http://127.0.0.1:31234/v1';
  const line = { line: 'custom', baseURL: baseUrl, api: 'openai-completions', models: [{ id: 'fixture', efforts: ['high'] }] };
  for (const baseURL of ['https://gateway.invalid/v1', 'http://localhost:20', 'http://127.0.0.1:90@bad.invalid', 'http://127.0.0.1:80/?a']) {
    assert.throws(() => dshLeadDrivers([{ ...line, baseURL }]));
  }
  assert.throws(() => dshLeadDrivers([{ line: 'official' }]));
  assert.throws(() => dshLeadDrivers([{ ...line, more: 'headers: {}' }]));
  assert.throws(() => dshLeadDrivers([line, { ...line, api: 'anthropic-messages' }]));
  const drivers = dshLeadDrivers([line]);
  assert.throws(() => drivers.providerBaseUrl({ ...line, api: 'anthropic-messages' }));
  assert.throws(() => drivers.providerBaseUrl(undefined));
  assert.equal(drivers.providerBaseUrl(line), baseUrl);
  const input = {
    argv: ['isolated'], cwd: null, managedHome: 'isolated', access: 'readonly' as const,
    env: { DEEPSEEK_API_KEY: 'ambient', DSH_HOME: 'ambient', TYCHO_DSH_API_KEY: 'ambient', TYCHO_TOOLS_TOKEN: 'ambient' },
    marker: 'probe', token: 'never-export', baseUrl, model: 'fixture', effort: 'high', tools: ['get_project'],
    prompt: '', proxy: { command: 'proxy', args: [], env: {} }, settingsPath: '', mcpConfigPath: '',
  };
  for (const bad of [{ baseUrl: undefined }, { token: undefined }, { model: 'unknown' }, { effort: 'max' }, { managedHome: undefined }]) {
    assert.throws(() => drivers.lead.buildLaunch({ ...input, ...bad }));
  }
  assert.throws(() => drivers.lead.buildLaunch({ ...input, access: 'controller' }));
  const launch = drivers.lead.buildLaunch(input);
  assert(!/ambient|never-export/.test(JSON.stringify(launch)));
  assert(JSON.stringify(launch.config).includes(baseUrl));
  assert.equal(launch.env.HOME, 'isolated');
  const text = '- id: agent-default-model\n  config:\n    provider: other\n    model: fixture\n';
  assert(drivers.checkRouterTier({ kind: 'content', text }));
});

test('dsh replay cannot publish an expired reply or attach old tools to the new attempt', () => {
  const store = createLeadProcessStore({});
  const parseLine = dshLeadDrivers([]).lead.parseLine;
  for (const leadId of [null, 'domain']) {
    const scope = { projectId: 'isolated', leadId, messageId: leadId ?? 'root' };
    const emit = (attemptSeq: number, raw: object) =>
      store.ingestLocalLine(scope, 'acp', JSON.stringify(raw), undefined, { attemptSeq, parseLine });
    const tool = (id: string) => ({ type: 'assistant', message: { content: [{ type: 'tool_use', id, name: 'get_project' }] } });
    store.beginTurn(scope, { attemptSeq: 1, parseLine });
    emit(1, tool('old'));
    assert.equal(store.snapshot(scope).events.length, 1);
    store.beginTurn(scope, { attemptSeq: 2, parseLine });
    emit(1, tool('late'));
    emit(1, { type: 'result', result: 'expired', is_error: false });
    const settle = (attemptSeq: number, publish: () => void) =>
      store.settleTurnAndPublish(scope.messageId, { attemptSeq, finalReplyPresent: true }, publish);
    assert.equal(settle(1, assert.fail).published, false);
    assert.deepEqual(store.snapshot(scope).events, []);
    assert.equal(settle(2, () => {}).published, true);
    assert.equal(settle(2, assert.fail).published, false);
  }
});
