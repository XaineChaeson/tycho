// Guard against same-address route collisions, tier injection and credential use before admission.
import './guard.ts';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import { spawn, spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { delimiter, join } from 'node:path';
import { test } from 'node:test';
import { requireLeadAccess, requireSideAsk } from '../adapters/access.ts';
import { dshAdapter } from '../adapters/dsh.ts';
import { dshProvider } from '../adapters/dsh-provider.ts';
import { dshLeadDrivers, dshManagedLeadDrivers } from '../adapters/dsh-lead.ts';
import type { LeadLaunchContext } from '../adapters/lead-launch.ts';
import type { Tier } from '../adapters/types.ts';
import {
  checkLeadRouteLaunchPolicy, createLeadRoute, LeadRouteError, requiresLeadRouteV1, type LeadRoute,
} from '../shared/lead-route.ts';
import { PATCH_LIST } from '../shared/tier-form.ts';

const { routes, selection } = JSON.parse(readFileSync(join(import.meta.dirname, 'fixtures/contracts/dsh-route-v1.json'), 'utf8'));
const { A, B } = routes;
const tier: Tier = { kind: 'content', text: PATCH_LIST.render(selection, '') };
const secret = 'fixture-secret-never-log';
const safe = (err: unknown) => err instanceof LeadRouteError && !/127\.0|fixture-|login-1/.test(err.message);
const project = (provider: object, selected = tier) => dshProvider.leadRouteV1!({ ...provider }, selected);

test('dsh v1 recreates the frozen declarations and rejects noncanonical or extended provider input', () => {
  for (const [id, route] of Object.entries<LeadRoute>(routes)) {
    if (id === 'noEffort') {
      assert.throws(() => project(route.provider), safe);
      continue;
    }
    const projected = project(route.provider);
    assert.deepEqual(projected, route.provider);
    assert.notEqual(projected.models, route.provider.models);
    const result = createLeadRoute({ executor: 'dsh', loginId: route.stamp.login_id, provider: projected });
    assert(result.ok);
    assert.deepEqual(result.value, route);
  }
  const p = A.provider;
  assert.equal(project({ ...p, api: 'openai-responses' }).api, 'openai-responses');
  assert.equal(project({ ...p, baseURL: 'https://fixture.invalid/v1' }).line, 'custom');
  for (const baseURL of ['http://user@127.0.0.1/v1', 'https://fixture.invalid/v1?'+secret,
    'https://fixture.invalid/v1#', 'https://fixture.invalid:443/v1', 'https://fixture.invalid/other/../v1',
    'https://fixture.invalid/v1/', 'http://127.1/v1', 'https://fixture.invalid/'+secret+'/v1', 'http://fixture.invalid/v1']) {
    assert.throws(() => project({ ...p, baseURL }), safe);
  }
  for (const change of [{ line: 'official' }, { api: 'messages' }, { more: '' }, { more: 'headers: '+secret },
    { apiKeyEnv: secret }, { models: [] }, { models: [...p.models, ...p.models] }, { models: Array(65).fill(p.models[0]) }]) {
    assert.throws(() => project({ ...p, ...change }), safe);
  }
  for (const change of [{ id: 'other' }, { id: 'bad\ntext' }, { image: false }, { image: 'true' },
    { header: secret }, { efforts: ['high', 'high'] }, { efforts: ['high', 'not-real'] }, { efforts: null }]) {
    assert.throws(() => project({ ...p, models: [{ ...p.models[0], ...change }] }), safe);
  }
});

test('only an explicit, round-trippable selector may accompany a managed profile', () => {
  for (const text of ['', tier.text.replace('tycho', 'other'), tier.text.replace('high', 'low'),
    tier.text.replace('fixture-x', 'other'), tier.text.replace('    reasoningEffort: high', ''),
    tier.text + tier.text, tier.text + '    model: fixture-x\n', tier.text + '    extra: '+secret+'\n',
    tier.text + '- id: credentials\n  disabled: false\n']) {
    assert.throws(() => project(A.provider, { ...tier, text }), safe);
  }
  const without = { ...A.provider, models: [{ id: selection.model }] };
  const plain = { ...tier, text: PATCH_LIST.render({ ...selection, effort: '' }, '') };
  assert.deepEqual(project(without, plain), without);
  assert.throws(() => project(without), safe);
});

const entry = { command: process.execPath, args: [join(import.meta.dirname, 'dsh-route-acp.mjs')], verbatim: false };
const argv = [entry.command, ...entry.args];
test('a complete valid replacement cannot choose its own expected stamp', () => {
  const drivers = dshManagedLeadDrivers(entry, () => true);
  assert.throws(() => drivers.lead.buildLaunch({ ...leadInput(A), route: B }), safe);
  assert.throws(() => drivers.sideAsk.buildLaunch({ ...sideInput(A), route: B }), safe);
});

test('paths alone do not attest the interpreter, script and dependency closure', () => {
  assert.throws(() => dshManagedLeadDrivers(entry).lead.locateCommand(), safe);
  let current = true;
  const drivers = dshManagedLeadDrivers(entry, () => current);
  assert.deepEqual(drivers.lead.locateCommand(), argv);
  current = false;
  assert.throws(() => drivers.lead.locateCommand(), safe);
  assert.throws(() => drivers.sideAsk.buildLaunch(sideInput(A)), safe);
});

function leadInput(route: LeadRoute): LeadLaunchContext {
  return {
    argv, env: { HOME: 'ambient', DEEPSEEK_API_KEY: 'ambient', TYCHO_TOOLS_TOKEN: 'ambient' },
    access: 'readonly', marker: 'test', cwd: null, prompt: 'fixture', managedHome: import.meta.dirname,
    route, expectedStamp: route?.stamp, model: selection.model, effort: selection.effort, token: secret, tools: ['get_project'],
    proxy: { command: process.execPath, args: [], env: {} }, settingsPath: '', mcpConfigPath: '',
  };
}
function sideInput(route: LeadRoute) {
  return { route, expectedStamp: route?.stamp, tier, secret, prompt: 'fixture', workDir: import.meta.dirname };
}

test('managed lead and side use the same verified entry and the whole profile, never ambient or URL fallback', () => {
  const bound = { ...entry, args: [...entry.args] };
  const drivers = dshManagedLeadDrivers(bound, () => true);
  assert(requiresLeadRouteV1(drivers));
  bound.args[0] = 'changed';
  assert.deepEqual(drivers.lead.locateCommand(), argv);
  for (const route of [A, B, routes.imageOnly]) {
    const plan = drivers.lead.buildLaunch(leadInput(route));
    const side = drivers.sideAsk.buildLaunch(sideInput(route));
    const config = plan.config as { profile: { patches: string[], image: boolean }, argv: string[] };
    const body = JSON.parse(side.stdin!);
    assert.deepEqual(body.argv, argv);
    assert.deepEqual(config.argv, argv);
    assert.deepEqual(body.profile, config.profile);
    const [patch] = config.profile.patches;
    assert(patch!.includes('api: ' + route.provider.api + '\n'));
    assert.equal(patch!.includes('fixture-y'), route === B);
    assert.equal(config.profile.image, route !== routes.imageOnly);
    assert(patch!.includes('maxRetries: 0'));
    for (const { env, ...publicPlan } of [plan, side]) {
      assert.equal(env[drivers.lead.credentialEnvVar!()], secret);
      assert(!JSON.stringify(publicPlan).includes(secret));
      assert(!JSON.stringify(publicPlan).includes('login-1'));
      assert(!JSON.stringify(env).includes('ambient'));
    }
  }
  // The expected stamp belongs to the caller. An intact B is a valid route on its own.
  assert.equal(checkLeadRouteLaunchPolicy({ requiresRouteV1: true, route: B, expectedStamp: A.stamp }).ok, false);
  for (const route of [undefined, null, { ...A, provider: B.provider }, { ...B, provider: A.provider },
    { ...A, stamp: { ...A.stamp, v: 2 } }, routes.noEffort]) {
    assert.throws(() => drivers.lead.buildLaunch(leadInput(route)), safe);
    assert.throws(() => drivers.sideAsk.buildLaunch(sideInput(route)), safe);
  }
  for (const baseUrl of [A.provider.baseURL, null, false]) {
    assert.throws(() => drivers.lead.buildLaunch({ ...leadInput(A), baseUrl }), safe);
    assert.throws(() => drivers.sideAsk.buildLaunch({ ...sideInput(B), baseUrl }), safe);
  }
  for (const patch of [{ model: 'fixture-x\n' }, { model: 'other' }, { effort: undefined },
    { effort: 'low' }, { effort: '' }, { access: 'controller' as const }, { argv: ['dsh'] }, { token: '' }]) {
    assert.throws(() => drivers.lead.buildLaunch({ ...leadInput(A), ...patch }));
  }
  assert.throws(() => drivers.sideAsk.buildLaunch({ ...sideInput(A), tier: undefined }));
  assert.throws(() => drivers.sideAsk.buildLaunch({ ...sideInput(A), secret: undefined }));
});

test('default registry, unbound installation and preview reject managed calls before credentials or spawn', () => {
  let pickups = 0, starts = 0;
  const getSecret = () => { pickups++; return secret; };
  for (const role of ['worker', 'review'] as const) assert(dshAdapter.roles[role]);
  assert.equal(dshAdapter.leadAccess?.controllerSupported, false);
  assert.throws(() => requireLeadAccess('dsh', 'controller', true));
  assert.throws(() => { requireLeadAccess('dsh', 'readonly'); getSecret(); starts++; });
  assert.throws(() => { requireSideAsk('dsh'); getSecret(); starts++; });
  assert.throws(() => dshAdapter.lead!.locateCommand());
  for (const drivers of [dshManagedLeadDrivers(), dshLeadDrivers([A.provider])]) {
    assert.throws(() => { drivers.lead.buildLaunch({ ...leadInput(A), get token() { return getSecret(); } }); starts++; });
    assert.throws(() => { drivers.sideAsk.buildLaunch({ ...sideInput(A), get secret() { return getSecret(); } }); starts++; });
  }
  assert.deepEqual([pickups, starts], [0, 0]);
  for (const bad of [{ ...entry, verbatim: true }, { ...entry, command: 'dsh' },
    { ...entry, args: ['relative.mjs'] }, { ...entry, args: [join(import.meta.dirname, 'dsh-lead-preview.mjs')] }]) {
    assert.throws(() => dshManagedLeadDrivers(bad));
  }
});

test('the bridge pins the entry across PATH changes, checks ACP before input and redacts a split side answer', t => {
  const drivers = dshManagedLeadDrivers(entry, () => true);
  const root = mkdtempSync(join(tmpdir(), 'acp-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const config = join(root, 'bridge.json');
  for (const mode of ['side', 'side-extra', 'side-call', 'no-receipt', 'missing', 'extra', 'wrong-model', 'wrong-reasoning_effort', 'mixed-config', 'wrong-session', 'side-permission', 'side-duplicate']) {
    const side = mode.startsWith('side');
    writeFileSync(join(root, 'scenario'), mode);
    writeFileSync(join(root, 'calls'), '');
    const plan = side ? drivers.sideAsk.buildLaunch({ ...sideInput(B), workDir: root })
      : drivers.lead.buildLaunch({ ...leadInput(B), managedHome: root, cwd: root, mcpConfigPath: config, resume: 'session' });
    if ('config' in plan) writeFileSync(config, JSON.stringify(plan.config));
    const result = spawnSync(plan.command!, plan.args, { cwd: root, encoding: 'utf8', timeout: 15_000,
      env: { ...plan.env, PATH: root }, input: 'stdin' in plan ? plan.stdin : '' });
    assert.ifError(result.error);
    const calls = readFileSync(join(root, 'calls'), 'utf8');
    assert(calls.startsWith('initialize\n'), mode);
    if (mode !== 'no-receipt') assert(calls.includes(side ? 'session/new' : 'session/resume'), mode);
    assert.equal(calls.includes('session/prompt'), ['side', 'side-call', 'side-permission'].includes(mode), mode);
    assert(!result.stderr.includes(secret) && !result.stdout.includes(secret), mode);
    if (mode === 'side') {
      assert.equal(result.status, 0);
      assert.match(drivers.sideAsk.parseOutput(result.stdout, root), /^answer /);
    } else {
      assert.notEqual(result.status, 0);
      assert.equal(result.stdout, '');
    }
  }
});

for (const mode of ['lead', 'no-image']) test('lead checks image support and redacts streamed and final text: ' + mode, async t => {
  const root = mkdtempSync(join(tmpdir(), 'acp-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const config = join(root, 'bridge.json');
  writeFileSync(join(root, 'scenario'), mode);
  const plan = dshManagedLeadDrivers(entry, () => true).lead.buildLaunch({
    ...leadInput(mode === 'lead' ? B : routes.imageOnly), managedHome: root, cwd: root, mcpConfigPath: config,
  });
  writeFileSync(config, JSON.stringify(plan.config));
  const bridge = spawn(plan.command, plan.args, { cwd: root, env: plan.env, timeout: 15_000 });
  t.after(() => { if (bridge.exitCode === null) bridge.kill(); });
  const done = once(bridge, 'close');
  const events: string[] = [];
  let error = '';
  bridge.stderr.on('data', chunk => { error += chunk; });
  for await (const line of createInterface({ input: bridge.stdout })) {
    events.push(line);
    const event = JSON.parse(line);
    if (event.type === 'system') {
      assert.equal(event.tools_verified, true);
      bridge.stdin.write(JSON.stringify({ type: 'user', message: { content: [
        { type: 'image', source: { type: 'base64', data: 'YQ==', media_type: 'image/png' } },
      ] } }) + '\n');
    }
    if (event.type === 'result') bridge.stdin.end();
  }
  assert.equal((await done)[0], 0);
  assert(!events.join('').includes(secret) && !error.includes(secret));
  const frames = events.map(line => JSON.parse(line));
  const calls = readFileSync(join(root, 'calls'), 'utf8');
  if (mode === 'no-image') {
    assert.equal(frames.at(-1).is_error, true);
    assert(!calls.includes('session/prompt'));
    return;
  }
  assert(calls.includes('session/prompt'));
  const text = frames.filter(e => e.type === 'stream_event').map(e => e.event.delta.text).join('');
  assert.match(text, /^answer /);
  assert(!text.includes(secret));
  assert.equal(frames.at(-1).result, text);
});

test('preview side ask reuses the previously located absolute fixture and excludes managed secrets',
  { skip: process.platform === 'win32' }, t => {
    const root = mkdtempSync(join(tmpdir(), 'acp-'));
    const saved = process.env.PATH;
    t.after(() => {
      if (saved === undefined) delete process.env.PATH;
      else process.env.PATH = saved;
      rmSync(root, { recursive: true, force: true });
    });
    const cli = join(root, 'dsh-lead-preview');
    writeFileSync(cli, '#!/bin/sh\nexit 1\n', { mode: 0o700 });
    process.env.PATH = root + delimiter + saved;
    const drivers = dshLeadDrivers([A.provider]);
    const located = drivers.lead.locateCommand();
    assert.equal(located[0], cli);
    process.env.PATH = '';
    const plan = drivers.sideAsk.buildLaunch({ tier, workDir: root, prompt: 'fixture', baseUrl: A.provider.baseURL, secret });
    assert.deepEqual(JSON.parse(plan.stdin!).argv, located);
    assert(!JSON.stringify(plan).includes(secret));
  });

test('a removed absolute entry or a corrupt payload cannot trigger credential access', t => {
  const root = mkdtempSync(join(tmpdir(), 'acp-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const script = join(root, 'installed.mjs');
  writeFileSync(script, 'throw Error();');
  const drivers = dshManagedLeadDrivers({ ...entry, args: [script] }, () => true);
  const resolved = drivers.lead.locateCommand();
  let reads = 0;
  const token = () => { reads++; return secret; };
  const corrupt = { ...A, provider: B.provider };
  assert.throws(() => drivers.lead.buildLaunch({ ...leadInput(corrupt), argv: resolved, get token() { return token(); } }));
  rmSync(script);
  assert.throws(() => drivers.lead.locateCommand());
  assert.throws(() => drivers.lead.buildLaunch({ ...leadInput(A), argv: resolved, get token() { return token(); } }));
  assert.throws(() => drivers.sideAsk.buildLaunch({ ...sideInput(A), get secret() { return token(); } }));
  assert.equal(reads, 0);
});

// Only the handshake and scripted edge cases are synthetic. The ACP events come from the stdio fixture.
for (const mode of ['recorded-error', 'conflict', 'receipts', 'cancelled', 'foreign', 'permission', 'ambiguous']) {
  test('isolated ACP double keeps activity and receipts separate: ' + mode, async t => {
    const root = mkdtempSync(join(tmpdir(), 'acp-'));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const config = join(root, 'bridge.json');
    writeFileSync(join(root, 'scenario'), mode);
    const plan = dshManagedLeadDrivers(entry, () => true).lead.buildLaunch({
      ...leadInput(B), tools: ['echo'], managedHome: root, cwd: root, mcpConfigPath: config,
    });
    writeFileSync(config, JSON.stringify(plan.config));
    const bridge = spawn(plan.command, plan.args, { cwd: root, env: plan.env, timeout: 15_000 });
    t.after(() => { if (bridge.exitCode === null) bridge.kill(); });
    const done = once(bridge, 'close');
    const receipts: unknown[] = [];
    const results = [];
    for await (const line of createInterface({ input: bridge.stdout })) {
      const event = JSON.parse(line);
      assert(!line.includes('unmounted_private_name'));
      if (event.type === 'user') receipts.push(event.message.content[0].content?._meta?.['tycho.dev/call-id']);
      if (event.type === 'result') results.push(event);
      if (event.type === 'system' || event.type === 'result' && results.length === 1) {
        bridge.stdin.write(JSON.stringify({ type: 'user', message: { content: [{ type: 'text', text: 'probe' }] } }) + '\n');
      } else if (event.type === 'result') bridge.stdin.end();
    }
    assert.equal((await done)[0], 0);
    assert.equal(results.length, 2);
    assert.equal(results[1].tool_activity, undefined);
    assert.equal(results[0].is_error, true);
    assert.equal(results[0].error_kind, undefined);
    assert.deepEqual(receipts.filter(Boolean), mode === 'receipts' ? ['00000000000000000000000001'] : []);
    assert.equal(results[0].tool_activity, mode === 'ambiguous' ? undefined : true);
  });
}

test('the driver freezes its tool scope before reading a credential', () => {
  const driver = dshManagedLeadDrivers(entry, () => true).lead;
  const valid = ['get_project'];
  const plan = driver.buildLaunch({ ...leadInput(B), tools: valid });
  valid.push('added_later');
  assert.deepEqual((plan.config as { tools: string[] }).tools, ['get_project']);
  let reads = 0;
  for (const tools of ['x' as unknown as string[], [], ['echo', 'echo'], [''], ['bad name'], ['mcp__tycho__echo']]) {
    assert.throws(() => driver.buildLaunch({ ...leadInput(B), tools, get token() { reads++; return secret; } }));
  }
  assert.equal(reads, 0);
});
