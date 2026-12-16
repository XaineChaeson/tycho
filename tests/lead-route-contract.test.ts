// Guards the v1 managed lead-route public contract: proves legacy same-URL projection collision,
// recomputes all seven verified fixture revisions with real shared code, exercises all
// interface-decidable positive/negative cases, enforces deep-copy freezing, strict wire-level
// duplicate-key rejection, structure/order/size/Unicode/version boundaries, legacy driver
// compatibility without downgrade, and zero route/credential leakage in diagnostics.
import './guard.ts';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { ADAPTERS } from '../adapters/all.ts';
import { dshLeadDrivers } from '../adapters/dsh-lead.ts';
import { bridgeLead, type LeadLaunchContext } from '../adapters/lead-launch.ts';
import { registerTestAdapter, registry } from '../adapters/registry.ts';
import { claudeSideAsk, codexSideAsk, geminiSideAsk } from '../adapters/side-ask.ts';
import type { Provider, Tier } from '../adapters/types.ts';
import {
  LEAD_ROUTE_ERROR_KEYS,
  LEAD_ROUTE_MAX_BYTES,
  LEAD_ROUTE_MAX_DEPTH,
  LEAD_ROUTE_VERSION,
  LeadRouteError,
  canonicalizeLeadRouteProvider,
  checkLeadRouteLaunchPolicy,
  checkNodeLeadRouteCommand,
  checkNodeLeadRouteNegotiation,
  computeLeadRouteRevision,
  createLeadRoute,
  decideLeadRouteContextReuse,
  isValidLeadRouteRevision,
  isWellFormedUnicode,
  leadRouteErrorMessage,
  leadRouteRevisionPrefix,
  parseLeadRouteCredentialEcho,
  parseLeadRouteJson,
  parseLeadRouteStampJson,
  parseStrictJson,
  requiresLeadRouteV1,
  sameLeadRouteProvider,
  sameLeadRouteStamp,
  validateLeadRoute,
  validateLeadRouteStamp,
  verifyLeadRouteCredentialEcho,
  verifyLeadRouteProjection,
  type LeadRoute,
  type LeadRouteErrorCode,
  type LeadRouteStamp,
} from '../shared/lead-route.ts';
import {
  NODE_PROTOCOL,
  type NodeCapabilities,
  type NodeLeadTurnCredentialAnswer,
  type NodeLeadTurnCredentialRequest,
  type NodeLeadTurnStart,
} from '../shared/node-protocol.ts';
import { capabilities as fakeAdapterCapabilities } from './fixtures/fake-adapter/capabilities.ts';

interface RouteFixtureFile {
  schema: string;
  selection: { provider: string; model: string; effort: string };
  routes: Record<string, { stamp: LeadRouteStamp; provider: Record<string, unknown> }>;
}

const FIXTURE_URL = new URL('./fixtures/contracts/dsh-route-v1.json', import.meta.url);
const EXPECTED_FIXTURE_SHA256 = '77c0c2cba9597387fb3bda7c8f46932dfd03f4973a72cebb91c0b6c2ae83cd9f';
const CONTROLLED_TIER_TEXT = '- id: agent-default-model\n  config:\n    provider: tycho\n    model: "fixture-x"\n    reasoningEffort: high\n';
const ALT_CONTROLLED_TIER_TEXT = '- id: agent-default-model\n  config:\n    provider: tycho\n    model: "fixture-y"\n    reasoningEffort: low\n';

function loadVerifiedFixture(): RouteFixtureFile {
  const rawBytes = readFileSync(FIXTURE_URL);
  const digest = createHash('sha256').update(rawBytes).digest('hex');
  assert.equal(digest, EXPECTED_FIXTURE_SHA256);
  const parsed = parseStrictJson(rawBytes.toString('utf8'));
  assert.equal(parsed.ok, true);
  return parsed.value as RouteFixtureFile;
}

function sha256Node(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

test('proves legacy same-URL projection collision and recomputes all seven verified v1 revisions', () => {
  const fixture = loadVerifiedFixture();
  assert.equal(fixture.schema, 'offline-lead-route-v1');
  const routeNames = ['A', 'B', 'protocolOnly', 'catalogOnly', 'loginOnly', 'imageOnly', 'noEffort'] as const;
  assert.deepEqual(Object.keys(fixture.routes), [...routeNames]);

  // 1. Legacy projection (baseURL, model, effort) collides across all seven distinct route records.
  const legacyTuples = new Set(routeNames.map((name) => JSON.stringify([
    fixture.routes[name]!.provider.baseURL,
    fixture.selection.model,
    fixture.selection.effort,
  ])));
  assert.equal(legacyTuples.size, 1);

  // 2. Real #178 preview driver keys routes solely by baseURL and cannot even bind A and B together.
  assert.throws(
    () => dshLeadDrivers([fixture.routes.A!.provider as Provider, fixture.routes.B!.provider as Provider]),
    /回环验收地址重复/,
  );

  // 3. Real v1 implementation recomputes all seven 64-char digests, matches fixture & node:crypto,
  //    and yields seven distinct revisions.
  const seenRevisions = new Set<string>();
  for (const name of routeNames) {
    const entry = fixture.routes[name]!;
    const computed = computeLeadRouteRevision(entry.stamp.executor, entry.stamp.login_id, entry.provider);
    assert.equal(computed.ok, true, `${name} should compute cleanly`);
    assert.equal(computed.value.revision, entry.stamp.revision, `${name} digest must match fixture`);
    assert.equal(computed.value.revision, sha256Node(computed.value.canonicalJson), `${name} must match node:crypto SHA-256`);
    assert.equal(isValidLeadRouteRevision(computed.value.revision), true);
    seenRevisions.add(computed.value.revision);

    const created = createLeadRoute({
      executor: entry.stamp.executor,
      loginId: entry.stamp.login_id,
      provider: entry.provider,
    });
    assert.equal(created.ok, true);
    assert.equal(sameLeadRouteStamp(created.value.stamp, entry.stamp), true);

    const validated = validateLeadRoute(entry, {
      expectedStamp: entry.stamp,
      expectedExecutor: entry.stamp.executor,
      expectedLoginId: entry.stamp.login_id,
    });
    assert.equal(validated.ok, true);

    const reparsed = parseLeadRouteJson(JSON.stringify(entry), { expectedStamp: entry.stamp });
    assert.equal(reparsed.ok, true);
    assert.equal(sameLeadRouteStamp(reparsed.value.stamp, entry.stamp), true);
  }
  assert.equal(seenRevisions.size, routeNames.length);
});

test('pure-TS SHA-256 matches node:crypto across block boundaries and UTF-8 payloads', () => {
  const lengths = [1, 2, 16, 54, 55, 56, 57, 62, 63, 64, 65, 119, 120, 127, 128, 129, 512, 2048];
  for (const len of lengths) {
    const payload = { s: 'x'.repeat(len), flag: len % 2 === 0 };
    const res = computeLeadRouteRevision('dsh', 'login-1', payload);
    assert.equal(res.ok, true);
    assert.equal(res.value.revision, sha256Node(res.value.canonicalJson));
  }
  const utf8Res = computeLeadRouteRevision('dsh', 'login-中文-🚀', {
    note: '你好世界🚀\n\t"\\/\b\f\r\u0000\u001f',
    arr: ['αβγ', '日本語', '한국어'],
    ok: true,
  });
  assert.equal(utf8Res.ok, true);
  assert.equal(utf8Res.value.revision, sha256Node(utf8Res.value.canonicalJson));
});

test('exercises real shared validation on all interface-decidable fixture positive and negative cases', () => {
  const fixture = loadVerifiedFixture();
  const routeA = validateLeadRoute(fixture.routes.A).ok ? (validateLeadRoute(fixture.routes.A) as { ok: true; value: LeadRoute }).value : undefined!;
  const routeB = validateLeadRoute(fixture.routes.B).ok ? (validateLeadRoute(fixture.routes.B) as { ok: true; value: LeadRoute }).value : undefined!;
  const routeProtocolOnly = fixture.routes.protocolOnly!;
  const routeCatalogOnly = fixture.routes.catalogOnly!;
  const routeImageOnly = fixture.routes.imageOnly!;
  const routeLoginOnly = fixture.routes.loginOnly!;
  const routeNoEffort = fixture.routes.noEffort!;

  // root-resume & remote-root: matching stamp allows route-level context reuse and launch.
  const rootReuse = decideLeadRouteContextReuse({
    requiresRouteV1: true,
    savedStampRaw: routeA.stamp,
    currentStamp: routeA.stamp,
  });
  assert.deepEqual(rootReuse, { ok: true, value: { reuse: true, reason: 'stamp_matched' } });
  const rootLaunch = checkLeadRouteLaunchPolicy({
    requiresRouteV1: true,
    route: routeA,
    expectedStamp: routeA.stamp,
    expectedExecutor: 'dsh',
    expectedLoginId: 'login-1',
  });
  assert.equal(rootLaunch.ok, true);

  // lead-start / old-context-no-stamp: missing saved stamp disables old session_ref -> fresh.
  const noSaved = decideLeadRouteContextReuse({
    requiresRouteV1: true,
    savedStampRaw: null,
    currentStamp: routeA.stamp,
  });
  assert.deepEqual(noSaved, { ok: true, value: { reuse: false, reason: 'saved_missing' } });

  // remote-lead-b / restart-table-changed / restart-login-changed: different saved stamp -> fresh.
  for (const saved of [routeA.stamp, routeCatalogOnly.stamp, routeLoginOnly.stamp]) {
    const current = saved === routeA.stamp ? routeB.stamp : routeA.stamp;
    const reuse = decideLeadRouteContextReuse({
      requiresRouteV1: true,
      savedStampRaw: saved,
      currentStamp: current,
    });
    assert.deepEqual(reuse, { ok: true, value: { reuse: false, reason: 'stamp_changed' } });
  }

  // remote-root / remote-lead-b protocol 7 command + echo positive round-trip.
  assert.equal(NODE_PROTOCOL, 7);
  const capOn: NodeCapabilities = { lead_turns: true, lead_route_v1: true };
  assert.deepEqual(
    checkNodeLeadRouteNegotiation({ requiresRouteV1: true, nodeLeadRouteV1Cap: capOn.lead_route_v1 }),
    { action: 'proceed_v1' },
  );
  const startCmd: NodeLeadTurnStart = {
    id: 'cmd-1',
    kind: 'lead_turn_start',
    turn_id: 'turn-1',
    project_id: 'proj-1',
    lead_id: null,
    executor: 'dsh',
    system_prompt: 'sys',
    input_text: 'hi',
    marker: 'm-1',
    tier_text: CONTROLLED_TIER_TEXT,
    tools_names: ['get_project'],
    timeout_ms: 30_000,
    lead_route: routeA.stamp,
  };
  const cmdCheck = checkNodeLeadRouteCommand({
    requiresRouteV1: true,
    commandExecutor: startCmd.executor,
    commandLeadRoute: startCmd.lead_route,
    commandTierText: startCmd.tier_text,
  });
  assert.equal(cmdCheck.ok, true);
  assert.equal(cmdCheck.value.mode, 'v1');
  const echoReq: NodeLeadTurnCredentialRequest = {
    lead_route: startCmd.lead_route,
    tier_text: startCmd.tier_text,
  };
  const parsedEcho = parseLeadRouteCredentialEcho(JSON.stringify(echoReq));
  assert.equal(parsedEcho.ok, true);
  const verifiedEcho = verifyLeadRouteCredentialEcho(parsedEcho.value, {
    required: true,
    stamp: routeA.stamp,
    tierText: CONTROLLED_TIER_TEXT,
  });
  assert.equal(verifiedEcho.ok, true);
  const credAnswer: NodeLeadTurnCredentialAnswer = {
    tools_token: 'ephemeral-tool-token',
    credential_env: 'TYCHO_DSH_API_KEY',
    credential_value: 'synthetic-key',
    lead_route: routeA,
  };
  const nodeLaunch = checkLeadRouteLaunchPolicy({
    requiresRouteV1: true,
    route: credAnswer.lead_route,
    expectedStamp: startCmd.lead_route,
    expectedExecutor: startCmd.executor,
    legacyBaseUrl: credAnswer.base_url,
    legacyProvider: credAnswer.provider,
  });
  assert.equal(nodeLaunch.ok, true);

  // remote-missing-cap: only strict boolean `true` satisfies capability negotiation; otherwise queue.
  for (const badCap of [false, undefined, null, 1, 'true']) {
    assert.deepEqual(
      checkNodeLeadRouteNegotiation({ requiresRouteV1: true, nodeLeadRouteV1Cap: badCap }),
      { action: 'queue', reason: 'node_capability_missing' },
    );
  }

  // remote-no-echo: empty body or `{}` refused when v1 is required.
  for (const emptyBody of ['', '   ', '{}']) {
    const legacyParsed = parseLeadRouteCredentialEcho(emptyBody);
    assert.equal(legacyParsed.ok, true);
    assert.equal(legacyParsed.value.kind, 'legacy');
    const refused = verifyLeadRouteCredentialEcho(legacyParsed.value, {
      required: true,
      stamp: routeA.stamp,
      tierText: CONTROLLED_TIER_TEXT,
    });
    assert.equal(refused.ok, false);
    assert.equal(refused.code, 'route_required');
  }

  // remote-echo-substitution: wrong stamp OR swapped controlled tier_text on same catalog refused.
  const echoWrongStamp = parseLeadRouteCredentialEcho(JSON.stringify({
    lead_route: routeB.stamp,
    tier_text: CONTROLLED_TIER_TEXT,
  }));
  assert.equal(echoWrongStamp.ok, true);
  const wrongStampRes = verifyLeadRouteCredentialEcho(echoWrongStamp.value, {
    required: true,
    stamp: routeA.stamp,
    tierText: CONTROLLED_TIER_TEXT,
  });
  assert.equal(wrongStampRes.ok, false);
  assert.equal(wrongStampRes.code, 'stamp_mismatch');

  const echoWrongTier = parseLeadRouteCredentialEcho(JSON.stringify({
    lead_route: routeA.stamp,
    tier_text: ALT_CONTROLLED_TIER_TEXT,
  }));
  assert.equal(echoWrongTier.ok, true);
  const wrongTierRes = verifyLeadRouteCredentialEcho(echoWrongTier.value, {
    required: true,
    stamp: routeA.stamp,
    tierText: CONTROLLED_TIER_TEXT,
  });
  assert.equal(wrongTierRes.ok, false);
  assert.equal(wrongTierRes.code, 'tier_mismatch');

  // remote-unknown-format: v=2 refused across stamp, route, command, and echo.
  const v2Stamp = { ...routeA.stamp, v: 2 };
  const v2Res = validateLeadRouteStamp(v2Stamp);
  assert.equal(v2Res.ok, false);
  assert.equal(v2Res.code, 'unsupported_version');
  const v2Cmd = checkNodeLeadRouteCommand({
    requiresRouteV1: true,
    commandExecutor: 'dsh',
    commandLeadRoute: v2Stamp,
    commandTierText: CONTROLLED_TIER_TEXT,
  });
  assert.equal(v2Cmd.ok, false);
  assert.equal(v2Cmd.code, 'unsupported_version');

  // side-root-route-drift, remote-duplicate-url, remote-payload-substitution,
  // host-protocol, host-table, host-image, host-member: any drift from frozen A refuses.
  for (const drifted of [routeB, routeProtocolOnly, routeCatalogOnly, routeImageOnly, routeLoginOnly]) {
    assert.equal(sameLeadRouteStamp(routeA.stamp, drifted.stamp), false);
    const driftRes = validateLeadRoute(drifted, { expectedStamp: routeA.stamp });
    assert.equal(driftRes.ok, false);
    assert.equal(driftRes.code, 'stamp_mismatch');
  }
  const loginMismatch = validateLeadRoute(routeLoginOnly, { expectedLoginId: 'login-1' });
  assert.equal(loginMismatch.ok, false);
  assert.equal(loginMismatch.code, 'login_mismatch');

  // remote-stamp-tamper: keeping A's stamp while mutating provider.api fails revision recomputation.
  const tampered = {
    stamp: routeA.stamp,
    provider: { ...routeA.provider, api: routeB.provider.api },
  };
  const tamperRes = validateLeadRoute(tampered, { expectedStamp: routeA.stamp });
  assert.equal(tamperRes.ok, false);
  assert.equal(tamperRes.code, 'revision_mismatch');

  // remote-no-route: missing delivered route on v1 driver refuses even if legacy baseUrl is present.
  const noRouteRes = checkLeadRouteLaunchPolicy({
    requiresRouteV1: true,
    route: undefined,
    expectedStamp: routeA.stamp,
    legacyBaseUrl: String(routeA.provider.baseURL),
  });
  assert.equal(noRouteRes.ok, false);
  assert.equal(noRouteRes.code, 'route_required');

  // noEffort is structurally valid at the executor-agnostic interface layer with its own revision;
  // rejecting unlisted effort for the selected tier belongs to the adapter's `leadRouteV1` hook.
  const noEffortRes = validateLeadRoute(routeNoEffort);
  assert.equal(noEffortRes.ok, true);
  assert.equal(sameLeadRouteStamp(noEffortRes.value.stamp, routeA.stamp), false);
});

test('deep-clones and recursively freezes routes so caller mutations cannot affect validated data', () => {
  const inputProvider = {
    line: 'custom',
    api: 'openai-completions',
    baseURL: 'http://127.0.0.1:41991/v1',
    models: [{ id: 'fixture-x', efforts: ['high'], image: true }],
  };
  const created = createLeadRoute({ executor: 'dsh', loginId: 'login-1', provider: inputProvider });
  assert.equal(created.ok, true);
  const route = created.value;

  // Mutate caller's original nested structures after freezing.
  inputProvider.api = 'anthropic-messages';
  inputProvider.models[0]!.efforts.push('low');
  inputProvider.models.push({ id: 'fixture-z', efforts: ['low'], image: false });

  assert.equal(route.provider.api, 'openai-completions');
  const models = route.provider.models as readonly { id: string; efforts: readonly string[]; image: boolean }[];
  assert.equal(models.length, 1);
  assert.deepEqual(models[0]!.efforts, ['high']);

  // Every level of the returned object graph is frozen.
  assert.equal(Object.isFrozen(route), true);
  assert.equal(Object.isFrozen(route.stamp), true);
  assert.equal(Object.isFrozen(route.provider), true);
  assert.equal(Object.isFrozen(models), true);
  assert.equal(Object.isFrozen(models[0]), true);
  assert.equal(Object.isFrozen(models[0]!.efforts), true);

  assert.throws(() => { (route.stamp as Record<string, unknown>).executor = 'other'; }, TypeError);
  assert.throws(() => { (route.provider as Record<string, unknown>).api = 'mutated'; }, TypeError);
  assert.throws(() => { (models as unknown[]).push({}); }, TypeError);
  assert.throws(() => { (models[0]!.efforts as string[]).push('low'); }, TypeError);

  // `validateLeadRoute` also returns an isolated frozen copy detached from the validated input.
  const mutableCopy = structuredClone(route) as unknown as { stamp: Record<string, unknown>; provider: { models: { efforts: string[] }[] } };
  const validated = validateLeadRoute(mutableCopy);
  assert.equal(validated.ok, true);
  mutableCopy.provider.models[0]!.efforts.push('mutated');
  assert.deepEqual((validated.value.provider.models as { efforts: string[] }[])[0]!.efforts, ['high']);
  assert.equal(Object.isFrozen(validated.value.provider.models), true);
});

test('key order is canonicalized while array order is preserved', () => {
  const first = computeLeadRouteRevision('dsh', 'login-1', {
    models: [{ image: true, efforts: ['low', 'high'], id: 'fixture-x' }],
    line: 'custom',
    baseURL: 'http://127.0.0.1:41991/v1',
    api: 'openai-completions',
  });
  const second = computeLeadRouteRevision('dsh', 'login-1', {
    api: 'openai-completions',
    baseURL: 'http://127.0.0.1:41991/v1',
    line: 'custom',
    models: [{ id: 'fixture-x', efforts: ['low', 'high'], image: true }],
  });
  assert.equal(first.ok, true);
  assert.equal(second.ok, true);
  assert.equal(first.value.canonicalJson, second.value.canonicalJson);
  assert.equal(first.value.revision, second.value.revision);
  assert.equal(sameLeadRouteProvider(first.value.provider, second.value.provider), true);

  // Array order changes canonical JSON and revision (both outer models and inner efforts).
  const swappedEfforts = computeLeadRouteRevision('dsh', 'login-1', {
    api: 'openai-completions',
    baseURL: 'http://127.0.0.1:41991/v1',
    line: 'custom',
    models: [{ id: 'fixture-x', efforts: ['high', 'low'], image: true }],
  });
  assert.equal(swappedEfforts.ok, true);
  assert.notEqual(swappedEfforts.value.revision, first.value.revision);
  assert.equal(sameLeadRouteProvider(first.value.provider, swappedEfforts.value.provider), false);

  const swappedModelsA = computeLeadRouteRevision('dsh', 'login-1', {
    models: [{ id: 'a' }, { id: 'b' }],
  });
  const swappedModelsB = computeLeadRouteRevision('dsh', 'login-1', {
    models: [{ id: 'b' }, { id: 'a' }],
  });
  assert.equal(swappedModelsA.ok, true);
  assert.equal(swappedModelsB.ok, true);
  assert.notEqual(swappedModelsA.value.revision, swappedModelsB.value.revision);

  // ASCII & Unicode code-point key sorting ('Z' < 'a', BMP U+E000 < supplementary U+1F680).
  const keyOrder = canonicalizeLeadRouteProvider({
    'a': '1',
    'Z': '2',
    '🚀': '3',
    '\ue000': '4',
  });
  assert.equal(keyOrder.ok, true);
  assert.equal(keyOrder.value.json, '{"Z":"2","a":"1","\ue000":"4","🚀":"3"}');
});

test('rejects invalid structures, non-v1 JSON types, prototype pollution, accessors, cycles, and deep nesting', () => {
  const invalidProviders: unknown[] = [
    null,
    undefined,
    'string',
    42,
    true,
    [],
    {}, // empty top-level projection
    new Date(),
    new Map([['a', 'b']]),
    new Set(['a']),
    /regex/,
    new URL('http://127.0.0.1:41991/v1'),
    { count: 1 }, // numbers forbidden in v1 projection
    { count: -0 },
    { count: Number.NaN },
    { count: Number.POSITIVE_INFINITY },
    { nullable: null }, // null forbidden (optional fields must be omitted)
    { optional: undefined }, // own undefined property forbidden
    { fn: () => 'x' },
    { big: 1n },
    { sym: Symbol('x') },
    { arr: [1] },
    { arr: [null] },
    { arr: [undefined] },
    { constructor: 'bad' },
    { prototype: 'bad' },
  ];
  for (const candidate of invalidProviders) {
    const res = canonicalizeLeadRouteProvider(candidate);
    assert.equal(res.ok, false);
    assert.equal(res.code, 'invalid_structure');
  }

  // Own `__proto__` property (both in-memory and from raw wire JSON) is rejected without polluting Object.prototype.
  const withProto = Object.defineProperty({ line: 'custom' }, '__proto__', {
    value: { polluted: 'yes' },
    enumerable: true,
    writable: true,
    configurable: true,
  });
  const protoRes = canonicalizeLeadRouteProvider(withProto);
  assert.equal(protoRes.ok, false);
  assert.equal(protoRes.code, 'invalid_structure');

  const rawProto = parseStrictJson('{"__proto__":{"polluted":"yes"},"line":"custom"}');
  assert.equal(rawProto.ok, true);
  assert.equal(({} as Record<string, unknown>).polluted, undefined);
  const rawProtoVal = canonicalizeLeadRouteProvider(rawProto.value);
  assert.equal(rawProtoVal.ok, false);
  assert.equal(rawProtoVal.code, 'invalid_structure');

  // Symbol keys, non-enumerable keys, getters (TOCTOU vector), sparse arrays, arrays with extra keys.
  const withSymKey = { line: 'custom', [Symbol('s')]: 'v' };
  assert.equal(canonicalizeLeadRouteProvider(withSymKey).ok, false);

  const withHidden = Object.defineProperty({ line: 'custom' }, 'hidden', {
    value: 'x',
    enumerable: false,
  });
  assert.equal(canonicalizeLeadRouteProvider(withHidden).ok, false);

  let getterReads = 0;
  const withGetter = Object.defineProperty({}, 'api', {
    enumerable: true,
    get() {
      getterReads += 1;
      return getterReads === 1 ? 'openai-completions' : 'anthropic-messages';
    },
  });
  const getterRes = canonicalizeLeadRouteProvider(withGetter);
  assert.equal(getterRes.ok, false);
  assert.equal(getterRes.code, 'invalid_structure');
  assert.equal(getterReads, 0, 'getter must never be invoked');

  const sparse: unknown[] = ['a'];
  sparse.length = 3;
  assert.equal(canonicalizeLeadRouteProvider({ arr: sparse }).ok, false);

  const taggedArr = ['a'] as string[] & { extra?: string };
  taggedArr.extra = 'bad';
  assert.equal(canonicalizeLeadRouteProvider({ arr: taggedArr }).ok, false);

  // Circular object and circular array references.
  const cycObj: Record<string, unknown> = { a: '1' };
  cycObj.self = cycObj;
  assert.equal(canonicalizeLeadRouteProvider(cycObj).ok, false);

  const cycArr: unknown[] = [];
  cycArr.push(cycArr);
  assert.equal(canonicalizeLeadRouteProvider({ a: cycArr }).ok, false);

  // Exact max depth succeeds; maxDepth + 1 fails.
  const buildNested = (depth: number): Record<string, unknown> => {
    let node: Record<string, unknown> = { leaf: 'ok' };
    for (let i = 1; i < depth; i += 1) node = { next: node };
    return node;
  };
  const atDepth = createLeadRoute({ executor: 'dsh', loginId: 'login-1', provider: buildNested(LEAD_ROUTE_MAX_DEPTH) });
  assert.equal(atDepth.ok, true);
  const atDepthWire = parseLeadRouteJson(JSON.stringify(atDepth.value));
  assert.equal(atDepthWire.ok, true);

  const overDepth = createLeadRoute({ executor: 'dsh', loginId: 'login-1', provider: buildNested(LEAD_ROUTE_MAX_DEPTH + 1) });
  assert.equal(overDepth.ok, false);
  assert.equal(overDepth.code, 'invalid_structure');

  // Closed stamp and LeadRoute envelopes reject missing or extra keys and invalid fields.
  const valid = createLeadRoute({ executor: 'dsh', loginId: 'login-1', provider: { line: 'custom' } });
  assert.equal(valid.ok, true);
  assert.equal(validateLeadRouteStamp({ ...valid.value.stamp, extra: true }).ok, false);
  assert.equal(validateLeadRoute({ ...valid.value, extra: true }).ok, false);
  for (const badExec of ['', 'DSH', '1dsh', 'dsh_1', 'dsh\n', 'a'.repeat(65)]) {
    const res = validateLeadRouteStamp({ ...valid.value.stamp, executor: badExec });
    assert.equal(res.ok, false);
    assert.equal(res.code, 'invalid_executor');
  }
  for (const badLogin of ['', ' ', ' login', 'login ', 'a\nb', 'a\u0000b', 'x'.repeat(257)]) {
    const res = validateLeadRouteStamp({ ...valid.value.stamp, login_id: badLogin });
    assert.equal(res.ok, false);
    assert.equal(res.code, 'invalid_login_id');
  }
  for (const badRev of ['', 'abc', valid.value.stamp.revision.toUpperCase(), `${valid.value.stamp.revision}0`, 'g'.repeat(64)]) {
    const res = validateLeadRouteStamp({ ...valid.value.stamp, revision: badRev });
    assert.equal(res.ok, false);
    assert.equal(res.code, 'invalid_revision');
  }

  // Null-prototype plain objects are valid plain records and return frozen output.
  const nullProto = Object.create(null) as Record<string, unknown>;
  nullProto.line = 'custom';
  const nullProtoRes = createLeadRoute({ executor: 'dsh', loginId: 'login-1', provider: nullProto });
  assert.equal(nullProtoRes.ok, true);
  assert.equal(Object.isFrozen(nullProtoRes.value.provider), true);

  // Strict JSON syntax errors & malformed credential echo envelopes fail cleanly.
  for (const badJson of ['', '{', '{"a":1,}', '{"a":01}', '{"a":1e9999}', '{"a":"\n"}', '{"a":"\\x41"}', '{"a":"\\u12"}', '{}{}', '\ufeff{}']) {
    const res = parseStrictJson(badJson);
    assert.equal(res.ok, false);
    assert.equal(res.code, 'invalid_json');
  }
  for (const badEcho of [
    '[]',
    JSON.stringify({ lead_route: valid.value.stamp }),
    JSON.stringify({ tier_text: CONTROLLED_TIER_TEXT }),
    JSON.stringify({ lead_route: valid.value.stamp, tier_text: CONTROLLED_TIER_TEXT, extra: 1 }),
    JSON.stringify({ lead_route: valid.value.stamp, tier_text: 123 }),
  ]) {
    const res = parseLeadRouteCredentialEcho(badEcho);
    assert.equal(res.ok, false);
    assert.equal(res.code, 'invalid_structure');
  }
  const emptyTierEcho = parseLeadRouteCredentialEcho(JSON.stringify({ lead_route: valid.value.stamp, tier_text: '' }));
  assert.equal(emptyTierEcho.ok, false);
  assert.equal(emptyTierEcho.code, 'tier_mismatch');
  const badTierCmd = checkNodeLeadRouteCommand({
    requiresRouteV1: true,
    commandExecutor: 'dsh',
    commandLeadRoute: valid.value.stamp,
    commandTierText: '',
  });
  assert.equal(badTierCmd.ok, false);
  assert.equal(badTierCmd.code, 'tier_mismatch');
  const loneSurrogateTierCmd = checkNodeLeadRouteCommand({
    requiresRouteV1: true,
    commandExecutor: 'dsh',
    commandLeadRoute: valid.value.stamp,
    commandTierText: 'bad-\ud800-tier',
  });
  assert.equal(loneSurrogateTierCmd.ok, false);
  assert.equal(loneSurrogateTierCmd.code, 'invalid_unicode');
  const badExecCmd = checkNodeLeadRouteCommand({
    requiresRouteV1: true,
    commandExecutor: 'claude',
    commandLeadRoute: valid.value.stamp,
    commandTierText: CONTROLLED_TIER_TEXT,
  });
  assert.equal(badExecCmd.ok, false);
  assert.equal(badExecCmd.code, 'executor_mismatch');
  assert.equal(sameLeadRouteStamp(null, valid.value.stamp), false);
  assert.equal(sameLeadRouteStamp(valid.value.stamp, undefined), false);
  assert.equal(sameLeadRouteStamp({ ...valid.value.stamp, v: 2 } as unknown as LeadRouteStamp, valid.value.stamp), false);
  const missingCurrReuse = decideLeadRouteContextReuse({ requiresRouteV1: true, savedStampRaw: valid.value.stamp });
  assert.equal(missingCurrReuse.ok, false);
  assert.equal(missingCurrReuse.code, 'route_required');
  const legacyWithCurrReuse = decideLeadRouteContextReuse({
    requiresRouteV1: false,
    savedStampRaw: undefined,
    currentStamp: valid.value.stamp,
  });
  assert.equal(legacyWithCurrReuse.ok, false);
  assert.equal(legacyWithCurrReuse.code, 'route_unexpected');
  const tinyEnvelope = computeLeadRouteRevision('dsh', 'login-1', { a: 'b' }, { maxBytes: 8 });
  assert.equal(tinyEnvelope.ok, false);
  assert.equal(tinyEnvelope.code, 'payload_too_large');
});

test('rejects duplicate keys at the raw JSON wire boundary and catches silent field stripping on re-projection', () => {
  const fixture = loadVerifiedFixture();
  const routeA = fixture.routes.A!;

  // Duplicate keys at top level, inside stamp, inside provider, inside array elements, and via \uXXXX escape.
  const dupPayloads = [
    `{"stamp":${JSON.stringify(routeA.stamp)},"stamp":${JSON.stringify(routeA.stamp)},"provider":${JSON.stringify(routeA.provider)}}`,
    `{"stamp":{"v":1,"v":1,"executor":"dsh","login_id":"login-1","revision":${JSON.stringify(routeA.stamp.revision)}},"provider":${JSON.stringify(routeA.provider)}}`,
    `{"stamp":${JSON.stringify(routeA.stamp)},"provider":{"line":"custom","api":"openai-completions","api":"anthropic-messages","baseURL":"http://127.0.0.1:41991/v1","models":[{"id":"fixture-x"}]}}`,
    `{"stamp":${JSON.stringify(routeA.stamp)},"provider":{"line":"custom","api":"openai-completions","baseURL":"http://127.0.0.1:41991/v1","models":[{"id":"fixture-x","id":"fixture-y"}]}}`,
    `{"stamp":${JSON.stringify(routeA.stamp)},"provider":{"line":"custom","api":"openai-completions","\\u0061pi":"anthropic-messages","baseURL":"http://127.0.0.1:41991/v1","models":[{"id":"fixture-x"}]}}`,
  ];
  for (const raw of dupPayloads) {
    const res = parseLeadRouteJson(raw);
    assert.equal(res.ok, false);
    assert.equal(res.code, 'duplicate_key');
  }

  // Stamp-only and credential-echo wire JSON also reject duplicate keys.
  const dupStamp = parseLeadRouteStampJson(
    `{"v":1,"executor":"dsh","login_id":"login-1","login_id":"login-2","revision":${JSON.stringify(routeA.stamp.revision)}}`,
  );
  assert.equal(dupStamp.ok, false);
  assert.equal(dupStamp.code, 'duplicate_key');

  const dupEcho = parseLeadRouteCredentialEcho(
    `{"lead_route":${JSON.stringify(routeA.stamp)},"tier_text":"a","tier_text":"b"}`,
  );
  assert.equal(dupEcho.ok, false);
  assert.equal(dupEcho.code, 'duplicate_key');

  // Demonstrate why wire callers must not use `JSON.parse` before validation:
  // `JSON.parse` silently collapses duplicate keys before any object validator sees them.
  const rawWithDup = `{"stamp":${JSON.stringify(routeA.stamp)},"provider":{"line":"custom","api":"anthropic-messages","api":"openai-completions","baseURL":"http://127.0.0.1:41991/v1","models":[{"id":"fixture-x","efforts":["high"],"image":true}]}}`;
  const collapsed = JSON.parse(rawWithDup) as unknown;
  assert.equal(validateLeadRoute(collapsed).ok, true, 'object validator only sees the post-JSON.parse collapsed object');
  const strict = parseLeadRouteJson(rawWithDup);
  assert.equal(strict.ok, false);
  assert.equal(strict.code, 'duplicate_key');

  // Re-projection check catches when an adapter's `check()` drops an unknown field from received provider.
  const withExtraField = createLeadRoute({
    executor: 'dsh',
    loginId: 'login-1',
    provider: { ...routeA.provider, unexpected: 'smuggled' },
  });
  assert.equal(withExtraField.ok, true);
  const stripped = verifyLeadRouteProjection(withExtraField.value, routeA.provider);
  assert.equal(stripped.ok, false);
  assert.equal(stripped.code, 'provider_mismatch');

  const exactMatch = verifyLeadRouteProjection(routeA, { ...routeA.provider });
  assert.equal(exactMatch.ok, true);
});

test('enforces exact UTF-8 byte limits without truncation and defends against DAG expansion', () => {
  // Exact canonical byte boundary on provider projection (`{"k":"..."}` = 8 + N bytes).
  const limit = 128;
  const exact = canonicalizeLeadRouteProvider({ k: 'a'.repeat(limit - 8) }, { maxBytes: limit });
  assert.equal(exact.ok, true);
  assert.equal(exact.value.bytes, limit);

  const oneOver = canonicalizeLeadRouteProvider({ k: 'a'.repeat(limit - 7) }, { maxBytes: limit });
  assert.equal(oneOver.ok, false);
  assert.equal(oneOver.code, 'payload_too_large');

  // Multi-byte UTF-8 characters ('中' = 3 bytes, '🚀' = 4 bytes) are counted by UTF-8 bytes, not UTF-16 length.
  // `{"k":"中中"}` = 8 + 6 = 14 bytes (JS length 10).
  assert.equal(canonicalizeLeadRouteProvider({ k: '中中' }, { maxBytes: 14 }).ok, true);
  const cjkOver = canonicalizeLeadRouteProvider({ k: '中中' }, { maxBytes: 13 });
  assert.equal(cjkOver.ok, false);
  assert.equal(cjkOver.code, 'payload_too_large');
  // `{"k":"🚀"}` = 8 + 4 = 12 bytes.
  assert.equal(canonicalizeLeadRouteProvider({ k: '🚀' }, { maxBytes: 12 }).ok, true);
  const emojiOver = canonicalizeLeadRouteProvider({ k: '🚀' }, { maxBytes: 11 });
  assert.equal(emojiOver.ok, false);
  assert.equal(emojiOver.code, 'payload_too_large');

  // Raw wire JSON size limit rejects padded oversized text before parsing.
  const padded = `${' '.repeat(LEAD_ROUTE_MAX_BYTES + 1)}{}`;
  const paddedRes = parseStrictJson(padded);
  assert.equal(paddedRes.ok, false);
  assert.equal(paddedRes.code, 'payload_too_large');

  // Shared-reference DAG (exponential expansion without a cycle) terminates quickly with payload_too_large.
  let dag: unknown = ['0123456789abcdef'];
  for (let i = 0; i < 14; i += 1) dag = [dag, dag]; // 2^14 = 16,384 leaves (> 300 KiB) within maxDepth=16
  const dagRes = canonicalizeLeadRouteProvider({ root: dag });
  assert.equal(dagRes.ok, false);
  assert.equal(dagRes.code, 'payload_too_large');
});

test('handles Unicode faithfully without normalization and rejects all ill-formed surrogates', () => {
  // NFC ("\u00e9") vs NFD ("e\u0301") remain distinct (no extra Unicode normalization).
  const nfc = computeLeadRouteRevision('dsh', 'login-1', { label: '\u00e9' });
  const nfd = computeLeadRouteRevision('dsh', 'login-1', { label: 'e\u0301' });
  assert.equal(nfc.ok, true);
  assert.equal(nfd.ok, true);
  assert.notEqual(nfc.value.canonicalJson, nfd.value.canonicalJson);
  assert.notEqual(nfc.value.revision, nfd.value.revision);

  // Valid surrogate pair via literal and via JSON \uD83D\uDE80 escape parse identically.
  const literalEmoji = createLeadRoute({ executor: 'dsh', loginId: 'login-1', provider: { icon: '🚀' } });
  assert.equal(literalEmoji.ok, true);
  const escapedJson = JSON.stringify(literalEmoji.value).replace('🚀', '\\uD83D\\uDE80');
  const parsedEmoji = parseLeadRouteJson(escapedJson, { expectedStamp: literalEmoji.value.stamp });
  assert.equal(parsedEmoji.ok, true);
  assert.equal(parsedEmoji.value.provider.icon, '🚀');

  // Lone surrogates in provider value, provider key, login_id, tier_text, and JSON \uXXXX escapes are rejected.
  assert.equal(isWellFormedUnicode('\ud800'), false);
  assert.equal(isWellFormedUnicode('\udc00'), false);
  assert.equal(isWellFormedUnicode('\udc00\ud800'), false);
  assert.equal(isWellFormedUnicode('🚀'), true);

  for (const bad of ['\ud800', '\udc00', 'a\ud800b', '\udc00\ud800']) {
    const valRes = canonicalizeLeadRouteProvider({ s: bad });
    assert.equal(valRes.ok, false);
    assert.equal(valRes.code, 'invalid_unicode');

    const keyRes = canonicalizeLeadRouteProvider({ [bad]: 'ok' });
    assert.equal(keyRes.ok, false);
    assert.equal(keyRes.code, 'invalid_unicode');

    const loginRes = computeLeadRouteRevision('dsh', bad, { line: 'custom' });
    assert.equal(loginRes.ok, false);
    assert.equal(loginRes.code, 'invalid_unicode');

    const rawRes = parseStrictJson(`{"s":"${bad}"}`);
    assert.equal(rawRes.ok, false);
    assert.equal(rawRes.code, 'invalid_unicode');
  }

  for (const badEscape of ['{"s":"\\uD800"}', '{"s":"\\uDC00"}', '{"s":"\\uD800\\u0041"}', '{"s":"\\uD800\\uD800"}']) {
    const escRes = parseStrictJson(badEscape);
    assert.equal(escRes.ok, false);
    assert.equal(escRes.code, 'invalid_unicode');
  }
});

test('rejects unknown protocol versions cleanly across all entry points', () => {
  const valid = createLeadRoute({ executor: 'dsh', loginId: 'login-1', provider: { line: 'custom' } });
  assert.equal(valid.ok, true);

  for (const badVersion of [0, 2, -1, 99]) {
    const badStamp: Record<string, unknown> = { ...valid.value.stamp, v: badVersion };
    assert.equal(validateLeadRouteStamp(badStamp).ok, false);
    assert.equal((validateLeadRouteStamp(badStamp) as { ok: false; code: LeadRouteErrorCode }).code, 'unsupported_version');

    const badRoute: Record<string, unknown> = { stamp: badStamp, provider: valid.value.provider };
    assert.equal(validateLeadRoute(badRoute).ok, false);
    assert.equal((validateLeadRoute(badRoute) as { ok: false; code: LeadRouteErrorCode }).code, 'unsupported_version');

    const parsedStamp = parseLeadRouteStampJson(JSON.stringify(badStamp));
    assert.equal(parsedStamp.ok, false);
    assert.equal(parsedStamp.code, 'unsupported_version');

    const parsedRoute = parseLeadRouteJson(JSON.stringify(badRoute));
    assert.equal(parsedRoute.ok, false);
    assert.equal(parsedRoute.code, 'unsupported_version');

    const parsedEcho = parseLeadRouteCredentialEcho(JSON.stringify({ lead_route: badStamp, tier_text: CONTROLLED_TIER_TEXT }));
    assert.equal(parsedEcho.ok, false);
    assert.equal(parsedEcho.code, 'unsupported_version');

    const savedReuse = decideLeadRouteContextReuse({
      requiresRouteV1: true,
      savedStampRaw: badStamp,
      currentStamp: valid.value.stamp,
    });
    assert.deepEqual(savedReuse, {
      ok: true,
      value: { reuse: false, reason: 'saved_invalid', problemCode: 'unsupported_version' },
    });
  }

  for (const malformedVersion of ['1', 1.5, true, null, undefined]) {
    const res = validateLeadRouteStamp({ ...valid.value.stamp, v: malformedVersion });
    assert.equal(res.ok, false);
    assert.equal(res.code, 'invalid_structure');
  }
});

test('preserves legacy driver compatibility, enforces fail-closed anti-downgrade, and keeps leadRouteV1 separate from roles', () => {
  const valid = createLeadRoute({ executor: 'dsh', loginId: 'login-1', provider: { line: 'custom' } });
  assert.equal(valid.ok, true);
  const route = valid.value;

  // 1. All current built-in adapters remain undeclared for v1; dsh production lead/sideAsk roles remain disabled.
  for (const id of Object.keys(ADAPTERS)) {
    assert.equal(requiresLeadRouteV1(registry.get(id)), false, `${id} should remain undeclared in interface PR`);
  }
  assert.equal(ADAPTERS.dsh!.roles.lead, false);
  assert.equal(ADAPTERS.dsh!.roles.sideAsk, false);
  assert.equal(registry.supports('dsh', 'lead'), false);
  assert.equal(registry.supports('dsh', 'sideAsk'), false);

  // 2. Declaring `provider.leadRouteV1` enables v1 requirement check without granting lead/sideAsk roles.
  const remove = registerTestAdapter('route-hook-fixture', {
    ...ADAPTERS.dsh!,
    provider: {
      ...ADAPTERS.dsh!.provider!,
      leadRouteV1(provider: Provider, _tier: Tier): Provider {
        return { line: String(provider.line ?? 'custom') };
      },
    },
    capabilities: fakeAdapterCapabilities,
  });
  try {
    assert.equal(requiresLeadRouteV1(registry.get('route-hook-fixture')), true);
    assert.equal(registry.supports('route-hook-fixture', 'lead'), false);
    assert.equal(registry.supports('route-hook-fixture', 'sideAsk'), false);
  } finally {
    remove();
  }

  // 3. Declared v1 driver forbids missing route and forbids co-transmitting legacy baseUrl or provider.
  const missingV1 = checkLeadRouteLaunchPolicy({
    requiresRouteV1: true,
    route: undefined,
    legacyBaseUrl: 'http://127.0.0.1:41991/v1',
  });
  assert.equal(missingV1.ok, false);
  assert.equal(missingV1.code, 'route_required');

  const dualBaseUrl = checkLeadRouteLaunchPolicy({
    requiresRouteV1: true,
    route,
    legacyBaseUrl: 'http://127.0.0.1:41991/v1',
  });
  assert.equal(dualBaseUrl.ok, false);
  assert.equal(dualBaseUrl.code, 'ambiguous_route_source');

  const dualProvider = checkLeadRouteLaunchPolicy({
    requiresRouteV1: true,
    route,
    legacyProvider: 'tycho',
  });
  assert.equal(dualProvider.ok, false);
  assert.equal(dualProvider.code, 'ambiguous_route_source');

  // Old Host + New Node: v1 driver receiving command without stamp refuses before credential fetch.
  const oldHostCmd = checkNodeLeadRouteCommand({
    requiresRouteV1: true,
    commandExecutor: 'dsh',
    commandLeadRoute: undefined,
    commandTierText: CONTROLLED_TIER_TEXT,
  });
  assert.equal(oldHostCmd.ok, false);
  assert.equal(oldHostCmd.code, 'route_required');

  // 4. Undeclared legacy drivers keep legacy behavior and fail closed on v1 data.
  assert.deepEqual(
    checkLeadRouteLaunchPolicy({ requiresRouteV1: false, legacyBaseUrl: 'http://127.0.0.1:41991/v1' }),
    { ok: true, value: { mode: 'legacy' } },
  );
  assert.deepEqual(
    checkNodeLeadRouteNegotiation({ requiresRouteV1: false, nodeLeadRouteV1Cap: false }),
    { action: 'proceed_legacy' },
  );
  assert.deepEqual(
    checkNodeLeadRouteCommand({
      requiresRouteV1: false,
      commandExecutor: 'claude',
      commandLeadRoute: undefined,
      commandTierText: undefined,
    }),
    { ok: true, value: { mode: 'legacy' } },
  );
  const legacyWithV1Route = checkLeadRouteLaunchPolicy({ requiresRouteV1: false, route });
  assert.equal(legacyWithV1Route.ok, false);
  assert.equal(legacyWithV1Route.code, 'route_unexpected');

  const legacyWithV1Cmd = checkNodeLeadRouteCommand({
    requiresRouteV1: false,
    commandExecutor: 'claude',
    commandLeadRoute: route.stamp,
    commandTierText: CONTROLLED_TIER_TEXT,
  });
  assert.equal(legacyWithV1Cmd.ok, false);
  assert.equal(legacyWithV1Cmd.code, 'route_unexpected');

  const legacyEchoOk = verifyLeadRouteCredentialEcho({ kind: 'legacy' }, { required: false });
  assert.equal(legacyEchoOk.ok, true);
  const legacyEchoSmuggled = verifyLeadRouteCredentialEcho(
    { kind: 'v1', lead_route: route.stamp, tier_text: CONTROLLED_TIER_TEXT },
    { required: false },
  );
  assert.equal(legacyEchoSmuggled.ok, false);
  assert.equal(legacyEchoSmuggled.code, 'route_unexpected');

  // Legacy context reuse keeps legacy sessions working while isolating historical v1 contexts.
  assert.deepEqual(
    decideLeadRouteContextReuse({ requiresRouteV1: false, savedStampRaw: undefined }),
    { ok: true, value: { reuse: true, reason: 'legacy' } },
  );
  assert.deepEqual(
    decideLeadRouteContextReuse({ requiresRouteV1: false, savedStampRaw: route.stamp }),
    { ok: true, value: { reuse: false, reason: 'saved_v1_on_legacy' } },
  );

  // 5. Real built-in legacy SideAsk drivers work without `route` and fail closed if handed v1 `route`.
  const scratch = mkdtempSync(join(tmpdir(), 'tycho-lead-route-side-'));
  try {
    const codex = codexSideAsk(() => [], () => []);
    const claude = claudeSideAsk((env) => ({ ...env }));
    assert.ok(codex.buildLaunch({ workDir: scratch, prompt: 'hi' }).args.length > 0);
    assert.ok(geminiSideAsk.buildLaunch({ workDir: scratch, prompt: 'hi', baseUrl: 'http://127.0.0.1:41991' }).args.length > 0);
    assert.ok(claude.buildLaunch({ workDir: scratch, prompt: 'hi' }).args.length > 0);

    for (const driver of [codex, geminiSideAsk, claude]) {
      assert.throws(
        () => driver.buildLaunch({ workDir: scratch, prompt: 'hi', route }),
        (err: unknown) => err instanceof LeadRouteError && err.code === 'route_unexpected',
      );
    }

    // 6. Real `bridgeLead` accepts `LeadLaunchContext.route` without serializing it into default config.
    let seenRoute: LeadRoute | undefined;
    const bridged = bridgeLead(
      {
        bridge: 'router-dsh.ts', replyMode: 'legacy',
        managedHomeTag: 'router',
        locateCommand: () => ['fixture-cmd'],
        parseLine: () => [],
      },
      (input) => input.env,
      (input) => {
        seenRoute = input.route;
        return { revisionPrefix: leadRouteRevisionPrefix(input.route?.stamp.revision) };
      },
    );
    const launchCtx: LeadLaunchContext = {
      argv: ['fixture-cmd'],
      env: {},
      access: 'readonly',
      marker: 'm-1',
      cwd: null,
      prompt: 'hi',
      route,
      settingsPath: join(scratch, 'settings.json'),
      mcpConfigPath: join(scratch, 'mcp.json'),
      tools: ['get_project'],
      proxy: { command: process.execPath, args: [], env: {} },
    };
    const built = bridged.buildLaunch(launchCtx);
    assert.equal(seenRoute, route);
    assert.equal('route' in (built.config as Record<string, unknown>), false);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});

test('never leaks route URLs, provider fields, login IDs, or credentials in errors or log helpers', () => {
  const sentinels = [
    'SENTINEL_URL_127_0_0_1_41991',
    'SENTINEL_SECRET_KEY_987654',
    'SENTINEL_LOGIN_ID_ABCDEF',
    'SENTINEL_API_PROTO_XYZ',
    'SENTINEL_MODEL_SECRET',
  ];
  const valid = createLeadRoute({
    executor: 'dsh',
    loginId: 'SENTINEL_LOGIN_ID_ABCDEF',
    provider: {
      api: 'SENTINEL_API_PROTO_XYZ',
      baseURL: 'http://SENTINEL_URL_127_0_0_1_41991/v1?token=SENTINEL_SECRET_KEY_987654',
      models: [{ id: 'SENTINEL_MODEL_SECRET' }],
    },
  });
  assert.equal(valid.ok, true);

  const allErrorCodes = Object.keys(LEAD_ROUTE_ERROR_KEYS) as LeadRouteErrorCode[];
  const errorMessages: string[] = [
    ...allErrorCodes.map((code) => leadRouteErrorMessage(code)),
    leadRouteRevisionPrefix('SENTINEL_SECRET_KEY_987654'),
  ];

  const failures = [
    parseStrictJson(`{"url":"${sentinels[0]}","key":"${sentinels[1]}",}`),
    parseStrictJson(`{"k":"${sentinels[0]}","k":"${sentinels[1]}"}`),
    parseStrictJson(`{"k":"${sentinels[0]}","v":"\\uD800"}`),
    parseStrictJson(`{"k":"${sentinels[0]}"}`, { maxBytes: 8 }),
    validateLeadRouteStamp({ ...valid.value.stamp, v: 9 }),
    validateLeadRouteStamp({ ...valid.value.stamp, executor: sentinels[1] }),
    validateLeadRouteStamp({ ...valid.value.stamp, login_id: `${sentinels[2]}\n` }),
    validateLeadRouteStamp({ ...valid.value.stamp, revision: sentinels[1] }),
    validateLeadRoute({ stamp: valid.value.stamp, provider: { api: sentinels[3], bad: 123 } }),
    validateLeadRoute({ stamp: valid.value.stamp, provider: { api: 'tampered', secret: sentinels[1] } }),
    validateLeadRoute(valid.value, { expectedLoginId: 'other-login' }),
    validateLeadRoute(valid.value, { expectedExecutor: 'other' }),
    checkLeadRouteLaunchPolicy({
      requiresRouteV1: true,
      route: valid.value,
      legacyBaseUrl: `http://${sentinels[0]}/v1?k=${sentinels[1]}`,
    }),
    checkLeadRouteLaunchPolicy({
      requiresRouteV1: false,
      route: valid.value,
    }),
    verifyLeadRouteProjection(valid.value, { api: sentinels[3] }),
  ];

  for (const res of failures) {
    assert.equal(res.ok, false);
    errorMessages.push(res.message);
  }

  // Thrown LeadRouteError messages also never echo sentinels.
  for (const code of allErrorCodes) {
    errorMessages.push(new LeadRouteError(code).message);
  }
  assert.equal(LEAD_ROUTE_VERSION, 1);

  for (const text of errorMessages) {
    for (const secret of sentinels) {
      assert.equal(text.includes(secret), false, `diagnostic message leaked sentinel ${secret}: ${text}`);
    }
  }
});

test('explicit null is not an omitted route and protocol 7 is a legacy echo only', () => {
  assert.equal(checkLeadRouteLaunchPolicy({ requiresRouteV1: false, route: null }).ok, false);
  assert.equal(checkNodeLeadRouteCommand({ requiresRouteV1: false, commandExecutor: 'legacy', commandLeadRoute: null, commandTierText: undefined }).ok, false);
  assert.deepEqual(parseLeadRouteCredentialEcho('{"protocol":7}'), { ok: true, value: { kind: 'legacy' } });
  for (const raw of ['{"protocol":7,"protocol":7}', '{"protocol":7,"lead_route":null}', '{"protocol":"7"}', '{"protocol":6}'])
    assert(!parseLeadRouteCredentialEcho(raw).ok);
});
