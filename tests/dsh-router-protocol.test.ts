// Guards against accepting an unpatched dsh or a partial tool roster, and retrying an ambiguous result.
import './guard.ts';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFileSync } from 'node:fs';
import { nativeRouterEnv } from '../service/native-router-launch.ts';
import { dshLeadFailure, dshLeadReady, dshNativeRouterBridge, dshSideAskReady } from '../adapters/dsh-lead.ts';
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

test('only native quota evidence with an explicit tool-activity observation can reach quota handling', () => {
  const failure = (code: string, status: number, toolActivity?: boolean) =>
    dshLeadFailure({ data: { tychoLeadCode: code, status, toolActivity } });
  assert.deepEqual(failure('AUTH', 401, false), {
    is_error: true, result: 'dsh authentication required', api_error_status: 401, tool_activity: false,
  });
  assert.equal(failure('QUOTA', 402, false).error_kind, 'quota');
  assert.equal(failure('QUOTA', 402, true).tool_activity, true);
  assert.equal(failure('QUOTA', 402).error_kind, undefined);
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

test('official preview uses only the managed environment and the recorded line patch', () => {
  const fixture = (name: string) => readFileSync(new URL('./fixtures/dsh/0.2.2-rc.1/line/' + name, import.meta.url), 'utf8');
  const args = { home: 'isolated', provider: { line: 'official' }, tierText: fixture('official.tier.patch.yml') };
  assert.throws(() => dshNativeRouterBridge.prepare(args));
  const { profile, credentialEnv } = dshNativeRouterBridge.prepare({ ...args, credential: 'synthetic-test-value' });
  const env = nativeRouterEnv({ DEEPSEEK_API_KEY: 'ambient', DEEPSEEK_BASE_URL: 'ambient',
    DSH_HOME: 'ambient', TYCHO_DSH_API_KEY: 'ambient', TYCHO_TOOLS_TOKEN: 'ambient' }, credentialEnv);
  assert.equal(env.DEEPSEEK_API_KEY, 'synthetic-test-value');
  assert(!Object.values(env).includes('ambient'));
  assert.equal(profile.provider, 'deepseek-official');
  assert.deepEqual(profile.patches, [fixture('official.line.patch.yml')]);
  assert(!JSON.stringify(profile).includes('synthetic-test-value'));
});

test('custom leads stay on a declared model and never inherit a wallet or a different provider', () => {
  const provider = { line: 'custom', api: 'openai-completions', baseURL: 'https://gateway.invalid/v1',
    models: [{ id: 'fixture-a' }, { id: 'fixture-b' }] };
  const prepare = (model: string, route = 'tycho') => dshNativeRouterBridge.prepare({
    home: 'isolated', credential: 'fixture-key', provider,
    tierText: `- id: agent-default-model\n  config:\n    provider: ${route}\n    model: ${model}\n`,
  });
  for (const { id } of provider.models) {
    const { credentialEnv, profile } = prepare(id);
    const env = nativeRouterEnv({ DEEPSEEK_API_KEY: 'wallet', DEEPSEEK_BASE_URL: 'wrong', TYCHO_DSH_API_KEY: 'ambient' }, credentialEnv);
    assert.equal(env.TYCHO_DSH_API_KEY, 'fixture-key');
    assert.equal(env.DEEPSEEK_API_KEY, undefined);
    assert.equal(env.DEEPSEEK_BASE_URL, undefined);
    assert.equal(profile.provider, 'tycho');
    assert.equal(profile.model, id);
    assert.match(profile.patches[0]!, /openai-completions/);
    assert.match(profile.patches[0]!, /https:\/\/gateway\.invalid\/v1/);
    assert(!JSON.stringify(profile).includes('fixture-key'));
  }
  assert.throws(() => prepare('fixture-a', 'deepseek-official'));
  assert.throws(() => prepare('undeclared'), /模型/);
});
