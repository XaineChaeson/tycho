// Guards against execution isolation being granted on anything but Host configuration plus a fresh
// boot self-test: a node's own "passed: true" taken as trust, a legacy read-only flag read as an
// isolation proof, a probe from a previous boot or an unreadable timestamp treated as fresh, one
// required switch silently missing, a cross-domain session reused across permission domains, an
// external write or connection reaching a native executor, a fallback that quietly drops to an
// unisolated executor, and a launch spec that lets a credential store, a socket, a host system tree
// or a traversing path into the sandbox.
//
// Everything runs on a virtual clock: no setTimeout, no real wait, no ledger, no executor.
import './guard.ts';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { withFakeAdapters } from './wp2-fixture.ts';
import { ADAPTERS, executorIsolationCapability } from '../adapters/access.ts';
import {
  authorizeNodeExecution,
  unsupportedNodeCapabilities,
  untrustedNodeRecord,
} from '../runner/snapshot.ts';
import {
  EXECUTION_CAPABILITIES,
  EXECUTION_DECISIONS,
  EXECUTION_ISOLATION_REASONS,
  EXTERNAL_DENIED_CAPABILITIES,
  ISOLATION_ENV_ALLOWLIST,
  ISOLATION_ERROR_CODES,
  ISOLATION_MECHANISMS,
  ISOLATION_SWITCH_REASONS,
  IsolationError,
  REQUIRED_ISOLATION_SWITCHES,
  authorizeExecution,
  buildIsolatedLaunchSpec,
  isExternalDeniedCapability,
  parseExecutionRequestSnapshot,
  parseIsolationCapabilities,
  parseNodeTrustRecord,
  type ExecutionAuthorization,
  type ExecutionIsolationReason,
  type ExecutionRequestSnapshot,
  type IsolatedLaunchProfile,
  type IsolatedLaunchRequest,
  type IsolationErrorCode,
  type NodeIsolationCapabilities,
  type NodeTrustRecord,
} from '../service/execution-isolation.ts';

const T0 = Date.parse('2026-05-01T00:00:00.000Z');
const MINUTE = 60_000;
const BOOT = 'boot-0007';
const ROOT = '/srv/tycho/sandbox-root';
const ENDPOINT = 'https://model.example.test/transport';

// A clock that only moves when a test moves it: freshness is decided by the injected instant, never
// by how long the test took.
function virtualClock(startMs = T0) {
  let current = startMs;
  return {
    now: () => current,
    at: () => current,
    advance: (ms: number) => { current += ms; },
  };
}

const iso = (ms: number): string => new Date(ms).toISOString();

// ---------------------------------------------------------------------------
// Fixtures: one builder per wire shape, all valid until a test says otherwise
// ---------------------------------------------------------------------------

const allSwitchesOn = (): Record<string, boolean> =>
  Object.fromEntries(REQUIRED_ISOLATION_SWITCHES.map((name) => [name, true]));

const probe = (overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
  bootId: BOOT,
  probedAt: iso(T0),
  passed: true,
  mechanism: 'linux_namespace',
  checks: allSwitchesOn(),
  ...overrides,
});

const capabilities = (overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
  nodeId: 'node-1',
  supported: true,
  mechanisms: ['linux_namespace'],
  modelTransportEndpoint: ENDPOINT,
  isolatedTempDir: ROOT,
  ...allSwitchesOn(),
  startupProbe: probe(),
  ...overrides,
});

const trust = (overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
  nodeId: 'node-1',
  trustedForExternalIsolation: true,
  allowedMechanisms: ['linux_namespace'],
  expectedBootId: BOOT,
  maxProbeAgeMs: 5 * MINUTE,
  ...overrides,
});

type MutableLaunchRequest = {
  workdir: string;
  mounts: { hostPath: string; sandboxPath: string }[];
  command: string;
  args: string[];
  env: Record<string, string>;
};

const launchRequest = (overrides: Partial<MutableLaunchRequest> = {}): MutableLaunchRequest => ({
  workdir: '/work/repo',
  mounts: [{ hostPath: '/srv/repos/repo', sandboxPath: '/work/repo' }],
  command: 'rg',
  args: ['--files'],
  env: { PATH: '/usr/bin:/bin', LANG: 'C.UTF-8' },
  ...overrides,
});

const profile = (overrides: Partial<IsolatedLaunchProfile> = {}): IsolatedLaunchProfile => ({
  nodeId: 'node-1',
  mechanism: 'linux_namespace',
  bootId: BOOT,
  modelTransportEndpoint: ENDPOINT,
  isolatedTempDir: ROOT,
  ...overrides,
});

const snapshot = (overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
  origin: 'external',
  requestedCapabilities: ['filesystem_read'],
  nativeReadonlyTools: true,
  hasTypedQueryFallback: true,
  launchRequest: launchRequest(),
  ...overrides,
});

// The judgement re-reads all three inputs, so a test may hand it the raw wire shapes.
function authorize(snap: unknown, caps: unknown = capabilities(), nodeTrust: unknown = trust(), now = T0): ExecutionAuthorization {
  return authorizeExecution(
    snap as ExecutionRequestSnapshot,
    caps as NodeIsolationCapabilities,
    nodeTrust as NodeTrustRecord,
    () => now,
  );
}

function refuses(code: IsolationErrorCode) {
  return (error: unknown): boolean => {
    assert.ok(error instanceof IsolationError, `expected IsolationError, got ${String(error)}`);
    assert.equal(error.code, code);
    return true;
  };
}

function expectReason(decision: ExecutionAuthorization, code: ExecutionIsolationReason): void {
  assert.notEqual(decision.decision, 'isolated_native_readonly', `${code} must not be granted an isolated run`);
  assert.notEqual(decision.decision, 'standard_trusted', `${code} must not fall back to the trusted path`);
  assert.ok(
    decision.reasons.includes(code),
    `expected ${code} in [${decision.reasons.join(', ')}] for ${decision.decision}`,
  );
}

function expectGrant(decision: ExecutionAuthorization): void {
  assert.equal(decision.decision, 'isolated_native_readonly');
  assert.deepEqual(decision.reasons, []);
  assert.equal(decision.reason, null);
  assert.ok(decision.profile !== null);
  assert.ok(decision.launchSpec !== null);
}

// ---------------------------------------------------------------------------
// 1. The vocabulary is closed and internally consistent
// ---------------------------------------------------------------------------

test('the vocabulary is one closed set with no duplicated member', () => {
  assert.equal(new Set(EXECUTION_ISOLATION_REASONS).size, EXECUTION_ISOLATION_REASONS.length);
  assert.equal(new Set(EXECUTION_CAPABILITIES).size, EXECUTION_CAPABILITIES.length);
  assert.equal(new Set(EXECUTION_DECISIONS).size, EXECUTION_DECISIONS.length);
  assert.equal(new Set(ISOLATION_MECHANISMS).size, ISOLATION_MECHANISMS.length);
  assert.equal(new Set(ISOLATION_ERROR_CODES).size, ISOLATION_ERROR_CODES.length);

  // Every required switch names a distinct reason, and that reason is part of the reason vocabulary.
  const switchReasons = REQUIRED_ISOLATION_SWITCHES.map((name) => ISOLATION_SWITCH_REASONS[name]);
  assert.equal(new Set(switchReasons).size, REQUIRED_ISOLATION_SWITCHES.length);
  for (const reason of switchReasons) assert.ok(EXECUTION_ISOLATION_REASONS.includes(reason));

  // The read-only set is exactly the capability list minus the denied one: there is no third way.
  for (const capability of EXECUTION_CAPABILITIES) {
    const readOnly = capability === 'read_query' || capability === 'filesystem_read';
    assert.equal(isExternalDeniedCapability(capability), !readOnly, `${capability} must be read-only or denied`);
  }
  assert.ok(!isExternalDeniedCapability('read_query'));
  assert.ok(!isExternalDeniedCapability('filesystem_read'));

  // No allowlisted environment name is itself credential-shaped: the two rules cannot contradict.
  for (const name of ISOLATION_ENV_ALLOWLIST) {
    assert.ok(!looksLikeCredentialForTest(name), `${name} must survive its own environment filter`);
  }
});

// The environment rule is not exported as a predicate, so the test states it: the same names the
// sanitizer must strip are the ones checked here.
function looksLikeCredentialForTest(key: string): boolean {
  const upper = key.toUpperCase();
  if (['OPENAI_', 'ANTHROPIC_', 'GEMINI_', 'DEEPSEEK_', 'GITHUB_', 'GH_', 'SSH_', 'TYCHO_', 'AWS_', 'AZURE_', 'GOOGLE_'].some((prefix) => upper.startsWith(prefix))) return true;
  return /(?:TOKEN|SECRET|KEY|PASSWORD|PASSWD|CREDENTIAL|COOKIE|AUTH|PROXY|SOCKET|SESSION|PRIVATE|CERT)/.test(upper);
}

// ---------------------------------------------------------------------------
// 2. The typed query path is the default for an external read
// ---------------------------------------------------------------------------

test('an external read takes the typed query path unless native tools are requested', () => {
  const byDefault = authorize(snapshot({ nativeReadonlyTools: undefined }));
  assert.equal(byDefault.decision, 'host_typed_query_only');
  assert.deepEqual(byDefault.reasons, []);
  assert.deepEqual(byDefault.fallbackReasons, []);
  assert.equal(byDefault.reason, null);
  assert.equal(byDefault.profile, null);
  assert.equal(byDefault.launchSpec, null);
  assert.equal(byDefault.origin, 'external');

  const explicitlyOff = authorize(snapshot({ nativeReadonlyTools: false }));
  assert.equal(explicitlyOff.decision, 'host_typed_query_only');
  assert.deepEqual(explicitlyOff.reasons, []);

  // A request that asks for nothing still has the typed query answer.
  const empty = authorize(snapshot({ requestedCapabilities: [], nativeReadonlyTools: undefined }));
  assert.equal(empty.decision, 'host_typed_query_only');
});

// ---------------------------------------------------------------------------
// 3. The nine external negatives are hard refusals
// ---------------------------------------------------------------------------

test('every high-risk capability is refused for an external origin, before any isolation story', () => {
  assert.equal(EXTERNAL_DENIED_CAPABILITIES.length, 9);
  // The isolation-free fixture is perfect in every other respect, so only the capability decides.
  for (const capability of EXTERNAL_DENIED_CAPABILITIES) {
    const decision = authorize(snapshot({ requestedCapabilities: [capability] }));
    assert.equal(decision.decision, 'denied', `${capability} must be denied`);
    assert.equal(decision.reason, 'EXTERNAL_ISOLATION_DENIED');
    assert.deepEqual(decision.reasons, ['EXTERNAL_ISOLATION_DENIED']);
    assert.equal(decision.profile, null);
    assert.equal(decision.launchSpec, null);
  }

  // One denied capability among reads poisons the whole request rather than narrowing it.
  const mixed = authorize(snapshot({ requestedCapabilities: ['read_query', 'filesystem_read', 'git_write'] }));
  assert.equal(mixed.decision, 'denied');
  assert.equal(mixed.reason, 'EXTERNAL_ISOLATION_DENIED');

  // A dangerous request is out of bounds, not a request waiting for a fallback: the Host's typed
  // query path cannot answer a write, so it is never offered.
  const noFallback = authorize(snapshot({ requestedCapabilities: ['subprocess_write'], hasTypedQueryFallback: false }));
  assert.equal(noFallback.decision, 'denied');
  assert.deepEqual(noFallback.fallbackReasons, []);

  // The same capability is ordinary work for the owner and for internal turns: provenance decides.
  for (const origin of ['owner', 'internal'] as const) {
    const trusted = authorize(snapshot({ origin, requestedCapabilities: [...EXTERNAL_DENIED_CAPABILITIES] }));
    assert.equal(trusted.decision, 'standard_trusted');
    assert.equal(trusted.profile, null);
    assert.equal(trusted.launchSpec, null);
  }
});

// ---------------------------------------------------------------------------
// 4. Cross-domain session reuse is refused for every pair
// ---------------------------------------------------------------------------

test('a session from another permission domain is refused for every origin pair', () => {
  const origins = ['owner', 'internal', 'external'] as const;
  for (const origin of origins) {
    for (const sessionOrigin of origins) {
      const decision = authorize(snapshot({ origin, sessionOrigin }));
      if (origin === sessionOrigin) {
        assert.notEqual(decision.decision, 'denied', `${origin} in its own session is not a cross-domain reuse`);
        continue;
      }
      assert.equal(decision.decision, 'denied', `${origin} reusing a ${sessionOrigin} session must be denied`);
      assert.equal(decision.reason, 'FORBIDDEN_CROSS_ORIGIN_SESSION');
      assert.deepEqual(decision.reasons, ['FORBIDDEN_CROSS_ORIGIN_SESSION']);
      assert.equal(decision.profile, null);
      assert.equal(decision.launchSpec, null);
    }
  }

  // A null session origin means no session is reused, not an unknown domain.
  assert.equal(authorize(snapshot({ sessionOrigin: null })).decision, 'isolated_native_readonly');
});

// ---------------------------------------------------------------------------
// 5. A node's own report is never the Host's trust
// ---------------------------------------------------------------------------

test('a self-reported pass is refused when the Host did not trust the node', () => {
  const untrusted = authorize(snapshot(), capabilities({ startupProbe: probe({ passed: true }) }), trust({ trustedForExternalIsolation: false }));
  expectReason(untrusted, 'UNTRUSTED_NODE');
  assert.equal(untrusted.decision, 'host_typed_query_only');
  assert.ok(untrusted.fallbackReasons.includes('UNTRUSTED_NODE'));

  const mismatch = authorize(snapshot(), capabilities({ nodeId: 'node-9' }), trust({ nodeId: 'node-1' }));
  expectReason(mismatch, 'UNTRUSTED_NODE');

  // Without a fallback nothing runs at all, rather than running unisolated.
  const noFallback = authorize(snapshot({ hasTypedQueryFallback: false }), capabilities(), trust({ trustedForExternalIsolation: false }));
  expectReason(noFallback, 'UNTRUSTED_NODE');
  assert.equal(noFallback.decision, 'suspend_unisolated');
  assert.deepEqual(noFallback.fallbackReasons, []);

  // A trust record that never states the flag is not a record that grants it: Host configuration is
  // loud about a missing field rather than quietly leaving the node looking trusted.
  assert.throws(
    () => authorize(snapshot(), capabilities(), { nodeId: 'node-1', allowedMechanisms: ['linux_namespace'], expectedBootId: BOOT }),
    refuses('INVALID_INPUT'),
  );
});

// ---------------------------------------------------------------------------
// 6. The boot probe must be of this generation, fresh, and readable
// ---------------------------------------------------------------------------

test('a probe is evidence only inside its window and on its own boot', () => {
  const clock = virtualClock();
  // Fresh at the instant it was taken.
  expectGrant(authorize(snapshot(), capabilities(), trust(), clock.at()));

  // Still fresh at the exact edge of the window...
  clock.advance(5 * MINUTE);
  expectGrant(authorize(snapshot(), capabilities(), trust(), clock.at()));

  // ...and stale one millisecond later, without anything having waited in real time.
  clock.advance(1);
  const stale = authorize(snapshot(), capabilities(), trust(), clock.at());
  expectReason(stale, 'PROBE_STALE');
  assert.equal(stale.decision, 'host_typed_query_only');
  assert.deepEqual(stale.fallbackReasons, ['PROBE_STALE']);

  // Without a fallback the run is suspended rather than started unisolated.
  const suspended = authorize(snapshot({ hasTypedQueryFallback: false }), capabilities(), trust(), clock.at());
  expectReason(suspended, 'PROBE_STALE');
  assert.equal(suspended.decision, 'suspend_unisolated');
  assert.deepEqual(suspended.fallbackReasons, []);

  // With no window configured the boot id alone decides the generation, so an old probe of this boot
  // is still evidence...
  const noWindow = trust({ maxProbeAgeMs: undefined });
  expectGrant(authorize(snapshot(), capabilities(), noWindow, T0 + 400 * MINUTE));
  // ...while an unreadable instant fails closed whether or not a window is configured.
  expectReason(
    authorize(snapshot(), capabilities({ startupProbe: probe({ probedAt: 'not-a-time' }) }), noWindow, T0 + 400 * MINUTE),
    'PROBE_TIMESTAMP_INVALID',
  );
});

test('a probe from another boot or an unreadable instant is refused, with or without a fallback', () => {
  const cases: { readonly name: string; readonly caps: Record<string, unknown>; readonly code: ExecutionIsolationReason }[] = [
    { name: 'the self-test failed', caps: capabilities({ startupProbe: probe({ passed: false }) }), code: 'PROBE_NOT_PASSED' },
    { name: 'passed is missing', caps: capabilities({ startupProbe: probe({ passed: undefined }) }), code: 'PROBE_NOT_PASSED' },
    { name: 'the boot id moved on', caps: capabilities({ startupProbe: probe({ bootId: 'boot-0008' }) }), code: 'PROBE_BOOT_ID_MISMATCH' },
    { name: 'the boot id is missing', caps: capabilities({ startupProbe: probe({ bootId: undefined }) }), code: 'PROBE_BOOT_ID_MISMATCH' },
    { name: 'the timestamp is not an instant', caps: capabilities({ startupProbe: probe({ probedAt: 'yesterday' }) }), code: 'PROBE_TIMESTAMP_INVALID' },
    { name: 'the timestamp is missing', caps: capabilities({ startupProbe: probe({ probedAt: undefined }) }), code: 'PROBE_TIMESTAMP_INVALID' },
    { name: 'the timestamp is empty', caps: capabilities({ startupProbe: probe({ probedAt: '' }) }), code: 'PROBE_TIMESTAMP_INVALID' },
    { name: 'the timestamp is in the future', caps: capabilities({ startupProbe: probe({ probedAt: iso(T0 + MINUTE) }) }), code: 'PROBE_TIMESTAMP_INVALID' },
  ];

  for (const item of cases) {
    const fallback = authorize(snapshot(), item.caps, trust());
    expectReason(fallback, item.code);
    assert.equal(fallback.decision, 'host_typed_query_only');
    assert.ok(fallback.fallbackReasons.includes(item.code), `${item.name} must report its reason as a fallback`);

    const suspended = authorize(snapshot({ hasTypedQueryFallback: false }), item.caps, trust());
    expectReason(suspended, item.code);
    assert.equal(suspended.decision, 'suspend_unisolated');
    assert.deepEqual(suspended.fallbackReasons, []);
  }

  // The clock is the only instant source; a clock that is not an instant is a caller bug.
  assert.throws(
    () => authorizeExecution(snapshot() as unknown as ExecutionRequestSnapshot, capabilities() as unknown as NodeIsolationCapabilities, trust() as unknown as NodeTrustRecord, () => Number.NaN),
    refuses('INVALID_INPUT'),
  );
});

// ---------------------------------------------------------------------------
// 7. One mechanism: the one this boot proved, allowed by the Host and declared by the node
// ---------------------------------------------------------------------------

test('a mechanism must be real, allowed by the Host and declared by the node', () => {
  const notAllowed = authorize(snapshot(), capabilities(), trust({ allowedMechanisms: ['macos_sandbox'] }));
  expectReason(notAllowed, 'MECHANISM_NOT_ALLOWED');
  assert.equal(notAllowed.decision, 'host_typed_query_only');

  const emptyAllowlist = authorize(snapshot(), capabilities(), trust({ allowedMechanisms: [] }));
  expectReason(emptyAllowlist, 'MECHANISM_NOT_ALLOWED');

  // The probe reports a mechanism the declaration never offered: inconsistent evidence, refused.
  const notDeclared = authorize(snapshot(), capabilities({ mechanisms: ['macos_sandbox'] }), trust());
  expectReason(notDeclared, 'MECHANISM_NOT_DECLARED');

  const noMechanism = authorize(snapshot(), capabilities({ startupProbe: probe({ mechanism: 'none' }) }), trust());
  expectReason(noMechanism, 'MECHANISM_NONE');

  const bogus = authorize(snapshot(), capabilities({ startupProbe: probe({ mechanism: 'chroot-ish' }) }), trust());
  expectReason(bogus, 'CAPABILITIES_UNSUPPORTED');

  // Declaring `none` is an honest declaration that closes the declaration, not an allowed mechanism.
  const declaredNone = parseIsolationCapabilities(capabilities({ mechanisms: ['none'] }));
  assert.equal(declaredNone.supported, false);
  assert.ok(declaredNone.defects.includes('mechanism_none_declared'));
  expectReason(authorize(snapshot(), declaredNone), 'CAPABILITIES_UNSUPPORTED');

  // An unknown mechanism name never survives the parse.
  const unknown = parseIsolationCapabilities(capabilities({ mechanisms: ['linux_namespace', 'jail-ish'] }));
  assert.equal(unknown.supported, false);
  assert.deepEqual(unknown.mechanisms, ['linux_namespace']);
});

// ---------------------------------------------------------------------------
// 8. Every required switch must be designed in and measured on
// ---------------------------------------------------------------------------

test('a required switch that is not declared or not measured refuses the isolated path', () => {
  for (const name of REQUIRED_ISOLATION_SWITCHES) {
    const reason = ISOLATION_SWITCH_REASONS[name];

    // Declared off, measured on.
    const declaredOff = authorize(snapshot(), capabilities({ [name]: false }), trust());
    expectReason(declaredOff, reason);
    assert.equal(declaredOff.decision, 'host_typed_query_only');

    // Declared on, measured off.
    const measuredOff = authorize(snapshot(), capabilities({ startupProbe: probe({ checks: { ...allSwitchesOn(), [name]: false } }) }), trust());
    expectReason(measuredOff, reason);

    // Declared on, never measured at all.
    const unmeasured = Object.fromEntries(REQUIRED_ISOLATION_SWITCHES.filter((other) => other !== name).map((other) => [other, true]));
    const missing = authorize(snapshot(), capabilities({ startupProbe: probe({ checks: unmeasured }) }), trust());
    expectReason(missing, reason);

    // The same switch without a fallback suspends rather than degrading to the trusted path.
    const suspended = authorize(snapshot({ hasTypedQueryFallback: false }), capabilities({ [name]: false }), trust());
    expectReason(suspended, reason);
    assert.equal(suspended.decision, 'suspend_unisolated');
  }

  // The two the brief names explicitly, asserted on their own so a rename cannot hide them.
  const noTransport = authorize(snapshot(), capabilities({ separateModelTransport: false }), trust());
  expectReason(noTransport, 'SEPARATE_MODEL_TRANSPORT_REQUIRED');
  const noInheritance = authorize(snapshot(), capabilities({ inheritToChildren: false }), trust());
  expectReason(noInheritance, 'INHERIT_TO_CHILDREN_REQUIRED');

  // A declaration with a missing switch closes the whole declaration, not only that switch.
  const incomplete = parseIsolationCapabilities(capabilities({ isolatedNetwork: undefined }));
  assert.equal(incomplete.supported, false);
  assert.equal(incomplete.isolatedNetwork, false);
  assert.ok(incomplete.defects.includes('isolatedNetwork_missing'));
});

// ---------------------------------------------------------------------------
// 9. A fully earned grant returns the frozen sanitized spec
// ---------------------------------------------------------------------------

test('a fully satisfied trusted node and this boot probe grant the isolated native path', () => {
  const decision = authorize(snapshot());
  expectGrant(decision);
  assert.equal(decision.decision, 'isolated_native_readonly');
  assert.equal(decision.origin, 'external');
  assert.ok(decision.profile !== null);
  assert.equal(decision.profile.mechanism, 'linux_namespace');
  assert.equal(decision.profile.bootId, BOOT);
  assert.equal(decision.profile.modelTransportEndpoint, ENDPOINT);
  assert.equal(decision.profile.isolatedTempDir, ROOT);

  const spec = decision.launchSpec;
  assert.ok(spec !== null);
  assert.equal(spec.nodeId, 'node-1');
  assert.equal(spec.mechanism, 'linux_namespace');
  assert.equal(spec.bootId, BOOT);
  assert.equal(spec.workdir, '/work/repo');
  assert.deepEqual(spec.mounts, [{ hostPath: '/srv/repos/repo', sandboxPath: '/work/repo', readonly: true }]);
  assert.equal(spec.command, 'rg');
  assert.deepEqual(spec.args, ['--files']);
  assert.deepEqual(Object.keys(spec.env), ['LANG', 'PATH']);
  assert.deepEqual(spec.envDropped, []);
  assert.equal(spec.emptyHome, true);
  assert.equal(spec.home, `${ROOT}/home`);
  assert.equal(spec.tempDir, `${ROOT}/tmp`);
  assert.equal(spec.egressPolicy, 'model_transport_only');
  assert.equal(spec.inheritIsolationToChildren, true);
  assert.equal(spec.pluginsDisabled, true);
  assert.equal(spec.sharedSessionDisabled, true);

  // Everything a caller could reach is frozen, so no later step can widen the granted spec.
  for (const value of [decision, decision.reasons, decision.fallbackReasons, decision.profile, spec, spec.mounts, spec.mounts[0], spec.args, spec.env, spec.envDropped]) {
    assert.ok(Object.isFrozen(value), 'a granted decision must be frozen throughout');
  }

  // The same inputs answer identically: equivalent requests cannot land in different sandboxes.
  assert.deepEqual(authorize(snapshot()), decision);

  // A grant with no launch request has nothing to launch: the fallback asks for the typed path.
  const noLaunch = authorize(snapshot({ launchRequest: undefined }));
  expectReason(noLaunch, 'LAUNCH_REQUEST_MISSING');
  assert.equal(noLaunch.decision, 'host_typed_query_only');
  assert.equal(noLaunch.launchSpec, null);
});

// ---------------------------------------------------------------------------
// 10. The launch spec refuses every way out of the sandbox
// ---------------------------------------------------------------------------

test('the launch spec refuses traversal, host control paths, sockets and credential stores', () => {
  const unsafeHostPaths = [
    'relative/repo',
    './work',
    '/work/../etc/passwd',
    '/work/..',
    '/work/repo/',
    '/work//repo',
    '/srv/repo.',
    '/srv/..',
    'C:\\work\\..\\..\\Windows',
    'C:\\work\\repo\\',
    '\\\\server\\share',
    '/',
    'C:/',
    '/home/node/.SSH',
    '/home/node/.ssh',
    '/srv/repo/.git',
    '/srv/repo/.git/config',
    '/srv/repo/.git/hooks',
    '/var/run/docker.sock',
    '/home/node/.tycho',
    '/home/node/.aws',
    '/home/node/.kube/config',
    '/home/node/.docker/config.json',
    '/home/node/.netrc',
    '/home/node/.git-credentials',
    '/tmp/ssh-abc123/agent.4321',
    '/proc/self/environ',
    '/dev/kvm',
    '/sys/kernel/notes',
    '/boot/vmlinuz',
    '/srv/repo:secret',
  ];

  for (const hostPath of unsafeHostPaths) {
    assert.throws(
      () => buildIsolatedLaunchSpec(launchRequest({ mounts: [{ hostPath, sandboxPath: '/work/repo' }] }) as unknown as IsolatedLaunchRequest, profile()),
      refuses('UNSAFE_PATH'),
      `the sandbox must refuse ${hostPath}`,
    );
  }

  // The sandbox path is inside the sandbox, but it is still a canonical absolute path.
  for (const sandboxPath of ['../work', 'work/repo', '/work/repo/', '/work/../etc']) {
    assert.throws(
      () => buildIsolatedLaunchSpec(launchRequest({ mounts: [{ hostPath: '/srv/repos/repo', sandboxPath }] }) as unknown as IsolatedLaunchRequest, profile()),
      refuses('UNSAFE_PATH'),
      `the sandbox must refuse the sandbox path ${sandboxPath}`,
    );
  }

  // A request cannot ask for a writable mount: the request shape has no such field.
  assert.throws(
    () => buildIsolatedLaunchSpec(
      launchRequest({ mounts: [{ hostPath: '/srv/repos/repo', sandboxPath: '/work/repo', readonly: false } as never] }) as unknown as IsolatedLaunchRequest,
      profile(),
    ),
    refuses('INVALID_INPUT'),
  );

  // A working directory outside every mount would be a directory the run cannot see.
  assert.throws(
    () => buildIsolatedLaunchSpec(launchRequest({ workdir: '/work/other' }) as unknown as IsolatedLaunchRequest, profile()),
    refuses('INVALID_INPUT'),
  );

  // A nested working directory inside a mount is fine, and keeps both path spellings.
  const nested = buildIsolatedLaunchSpec(launchRequest({ workdir: '/work/repo/sub' }) as unknown as IsolatedLaunchRequest, profile());
  assert.equal(nested.workdir, '/work/repo/sub');

  // Odd requests are caller bugs, not policy answers.
  assert.throws(() => buildIsolatedLaunchSpec(launchRequest() as unknown as IsolatedLaunchRequest, profile({ mechanism: 'none' })), refuses('INVALID_INPUT'));
  assert.throws(() => buildIsolatedLaunchSpec(launchRequest({ command: 'sh -c' }) as unknown as IsolatedLaunchRequest, profile()), refuses('INVALID_INPUT'));
  assert.throws(() => buildIsolatedLaunchSpec(launchRequest({ command: 'sh\u0000' }) as unknown as IsolatedLaunchRequest, profile()), refuses('INVALID_INPUT'));
  assert.throws(() => buildIsolatedLaunchSpec(launchRequest({ args: ['ok', 7 as never] }) as unknown as IsolatedLaunchRequest, profile()), refuses('UNSAFE_ENV'));
  assert.throws(() => buildIsolatedLaunchSpec(launchRequest({ args: ['ok\u0000'] }) as unknown as IsolatedLaunchRequest, profile()), refuses('UNSAFE_ENV'));
  assert.throws(() => buildIsolatedLaunchSpec(launchRequest({ env: { PATH: 7 as never } }) as unknown as IsolatedLaunchRequest, profile()), refuses('UNSAFE_ENV'));
  assert.throws(() => buildIsolatedLaunchSpec(launchRequest({ env: { PATH: '/bin\u0000' } }) as unknown as IsolatedLaunchRequest, profile()), refuses('UNSAFE_ENV'));
  assert.throws(() => buildIsolatedLaunchSpec(launchRequest({ env: undefined as never }) as unknown as IsolatedLaunchRequest, profile()), refuses('INVALID_INPUT'));
  assert.throws(() => buildIsolatedLaunchSpec(launchRequest({ mounts: undefined as never }) as unknown as IsolatedLaunchRequest, profile()), refuses('INVALID_INPUT'));
  assert.throws(() => buildIsolatedLaunchSpec(null as unknown as IsolatedLaunchRequest, profile()), refuses('INVALID_INPUT'));
  assert.throws(() => buildIsolatedLaunchSpec(launchRequest() as unknown as IsolatedLaunchRequest, { ...profile(), extra: true } as unknown as IsolatedLaunchProfile), refuses('INVALID_INPUT'));

  // The transport endpoint carries no credential and is encrypted unless it is this machine.
  for (const endpoint of ['http://model.example.test/transport', 'ftp://model.example.test/x', 'https://user:pass@model.example.test/', 'https://model.example.test/x?token=1', 'https://model.example.test/x#frag', 'not-a-url', '']) {
    assert.throws(
      () => buildIsolatedLaunchSpec(launchRequest() as unknown as IsolatedLaunchRequest, profile({ modelTransportEndpoint: endpoint })),
      refuses('UNSAFE_ENDPOINT'),
      `the sandbox must refuse the endpoint ${endpoint}`,
    );
  }
  const loopback = buildIsolatedLaunchSpec(launchRequest() as unknown as IsolatedLaunchRequest, profile({ modelTransportEndpoint: 'http://127.0.0.1:8123/transport' }));
  assert.equal(loopback.modelTransportEndpoint, 'http://127.0.0.1:8123/transport');

  // A temporary root under a credential store is refused here too.
  assert.throws(
    () => buildIsolatedLaunchSpec(launchRequest() as unknown as IsolatedLaunchRequest, profile({ isolatedTempDir: '/home/node/.tycho' })),
    refuses('UNSAFE_PATH'),
  );
});

// ---------------------------------------------------------------------------
// 11. The environment is an allowlist, and credentials are named as such
// ---------------------------------------------------------------------------

test('the launch environment keeps only allowlisted names and reports every credential dropped', () => {
  const request = launchRequest({
    env: {
      PATH: '/usr/bin:/bin',
      LANG: 'C.UTF-8',
      LC_ALL: 'C.UTF-8',
      TZ: 'UTC',
      TERM: 'dumb',
      NO_COLOR: '1',
      GITHUB_TOKEN: 'gh-token',
      GH_TOKEN: 'gh-token',
      SSH_AUTH_SOCK: '/tmp/agent.sock',
      TYCHO_DATA: '/srv/tycho',
      OPENAI_API_KEY: 'sk-openai',
      ANTHROPIC_API_KEY: 'sk-anthropic',
      GEMINI_API_KEY: 'sk-gemini',
      DEEPSEEK_API_KEY: 'sk-deepseek',
      AWS_SECRET_ACCESS_KEY: 'aws-secret',
      HTTP_PROXY: 'http://proxy.example.test',
      HOME: '/home/node',
      UNRELATED: 'value',
    },
  });
  const spec = buildIsolatedLaunchSpec(request as unknown as IsolatedLaunchRequest, profile());

  assert.deepEqual(Object.keys(spec.env), [...ISOLATION_ENV_ALLOWLIST].sort());
  assert.deepEqual(spec.env, {
    LANG: 'C.UTF-8', LC_ALL: 'C.UTF-8', NO_COLOR: '1', PATH: '/usr/bin:/bin', TERM: 'dumb', TZ: 'UTC',
  });

  const dropped = new Map(spec.envDropped.map((entry) => [entry.key, entry.reason]));
  for (const key of ['GITHUB_TOKEN', 'GH_TOKEN', 'SSH_AUTH_SOCK', 'TYCHO_DATA', 'OPENAI_API_KEY', 'ANTHROPIC_API_KEY', 'GEMINI_API_KEY', 'DEEPSEEK_API_KEY', 'AWS_SECRET_ACCESS_KEY', 'HTTP_PROXY']) {
    assert.equal(dropped.get(key), 'credential_like', `${key} must be reported as a credential`);
    assert.ok(!(key in spec.env), `${key} must not reach the sandbox`);
  }
  for (const key of ['HOME', 'UNRELATED']) {
    assert.equal(dropped.get(key), 'not_allowlisted', `${key} must be reported as not allowlisted`);
    assert.ok(!(key in spec.env));
  }
  // Nothing outside the allowlist survives, whatever prefix it wears.
  for (const key of Object.keys(spec.env)) assert.ok((ISOLATION_ENV_ALLOWLIST as readonly string[]).includes(key));
  // The dropped report is frozen and sorted, so two identical requests report identically.
  assert.ok(Object.isFrozen(spec.envDropped));
  assert.deepEqual([...dropped.keys()], [...dropped.keys()].sort());

  // A key that never reaches the sandbox is dropped with its key whatever its value looked like: the
  // sanitizer refuses a malformed value only where that value would have entered the sandbox.
  const oddValue = buildIsolatedLaunchSpec(
    launchRequest({ env: { PATH: '/usr/bin', GITHUB_TOKEN: 7 as never } }) as unknown as IsolatedLaunchRequest,
    profile(),
  );
  assert.deepEqual(oddValue.envDropped, [{ key: 'GITHUB_TOKEN', reason: 'credential_like' }]);
  assert.deepEqual(Object.keys(oddValue.env), ['PATH']);
});

// ---------------------------------------------------------------------------
// 12. The built spec is a frozen copy, not a window into the caller's object
// ---------------------------------------------------------------------------

test('mutating the request after the build cannot widen the built spec', () => {
  const request = launchRequest();
  const spec = buildIsolatedLaunchSpec(request as unknown as IsolatedLaunchRequest, profile());
  const before = JSON.parse(JSON.stringify(spec)) as unknown;

  request.mounts[0]!.hostPath = '/etc';
  request.mounts[0]!.sandboxPath = '/work';
  request.args.push('--hidden');
  request.env.PATH = '/evil';
  request.env.TOKEN = 'leak';
  request.workdir = '/work/other';
  request.command = 'curl';

  assert.deepEqual(JSON.parse(JSON.stringify(spec)) as unknown, before);
  assert.equal(spec.mounts[0]!.hostPath, '/srv/repos/repo');
  assert.equal(spec.env.PATH, '/usr/bin:/bin');
  assert.ok(!('TOKEN' in spec.env));
  assert.notEqual(spec.mounts[0], request.mounts[0]);

  // The two calls build independent mounts, even for the same request object.
  const second = buildIsolatedLaunchSpec(request as unknown as IsolatedLaunchRequest, profile());
  assert.notEqual(second.mounts[0], spec.mounts[0]);
});

// ---------------------------------------------------------------------------
// 13. The wire declaration fails closed on everything it does not understand
// ---------------------------------------------------------------------------

test('the declaration fails closed on missing, unknown and legacy fields', () => {
  // The identity is the one part that is not optional: without it there is nothing to pair with a
  // trust record and nothing for the Host to answer for.
  assert.throws(() => parseIsolationCapabilities({}), refuses('INVALID_INPUT'));
  assert.throws(() => parseIsolationCapabilities({ nodeId: '  ' }), refuses('INVALID_INPUT'));
  assert.throws(() => parseIsolationCapabilities(null), refuses('INVALID_INPUT'));
  assert.throws(() => parseIsolationCapabilities([]), refuses('INVALID_INPUT'));

  const bare = parseIsolationCapabilities({ nodeId: 'node-1' });
  assert.equal(bare.supported, false);
  assert.ok(bare.defects.length > 0);
  assert.deepEqual(bare.mechanisms, []);
  assert.equal(bare.startupProbe.passed, false);
  assert.equal(bare.startupProbe.mechanism, 'none');
  assert.equal(bare.startupProbe.probedAt, '');

  // An unknown field is refused by name rather than carried along for a later change to read.
  const unknownField = parseIsolationCapabilities(capabilities({ sandboxFlavor: 'loose' }));
  assert.equal(unknownField.supported, false);
  assert.ok(unknownField.defects.includes('unknown_field:sandboxFlavor'));

  // The legacy read-only flag is never an isolation proof, alone or beside a complete declaration.
  const legacyAlone = parseIsolationCapabilities({ nodeId: 'node-1', localAccess: 'readonly' });
  assert.equal(legacyAlone.supported, false);
  assert.ok(legacyAlone.defects.includes('legacy_local_access_is_not_isolation'));
  const legacyDecision = authorize(snapshot(), legacyAlone);
  expectReason(legacyDecision, 'CAPABILITIES_UNSUPPORTED');

  const legacyBeside = parseIsolationCapabilities(capabilities({ localAccess: 'readonly' }));
  assert.equal(legacyBeside.supported, false);
  assert.ok(legacyBeside.defects.includes('legacy_local_access_is_not_isolation'));
  expectReason(authorize(snapshot(), legacyBeside), 'CAPABILITIES_UNSUPPORTED');

  // The parser is idempotent: the normal form re-reads to itself, so the judgement may re-parse.
  const once = parseIsolationCapabilities(capabilities());
  const twice = parseIsolationCapabilities(once);
  assert.deepEqual(twice, once);
  assert.equal(once.supported, true);
  assert.deepEqual(once.defects, []);

  // The snapshot is a closed shape too: a payload field could otherwise be read as provenance.
  assert.throws(() => parseExecutionRequestSnapshot(snapshot({ originFromPayload: 'owner' })), refuses('INVALID_INPUT'));
  assert.throws(() => parseExecutionRequestSnapshot(snapshot({ origin: 'payload' })), refuses('INVALID_INPUT'));
  assert.throws(() => parseExecutionRequestSnapshot(snapshot({ sessionOrigin: 'payload' })), refuses('INVALID_INPUT'));
  assert.throws(() => parseExecutionRequestSnapshot(snapshot({ requestedCapabilities: ['shell'] })), refuses('INVALID_INPUT'));
  assert.throws(() => parseExecutionRequestSnapshot(snapshot({ requestedCapabilities: 'filesystem_read' })), refuses('INVALID_INPUT'));
  assert.throws(() => parseExecutionRequestSnapshot(snapshot({ nativeReadonlyTools: 'yes' })), refuses('INVALID_INPUT'));
  assert.throws(() => parseExecutionRequestSnapshot(null), refuses('INVALID_INPUT'));

  // Host configuration is loud about a defect instead of quietly leaving a node untrusted.
  assert.throws(() => parseNodeTrustRecord(trust({ allowMechanisms: ['linux_namespace'] })), refuses('INVALID_INPUT'));
  assert.throws(() => parseNodeTrustRecord(trust({ allowedMechanisms: ['jail-ish'] })), refuses('INVALID_INPUT'));
  assert.throws(() => parseNodeTrustRecord(trust({ allowedMechanisms: ['none'] })), refuses('INVALID_INPUT'));
  assert.throws(() => parseNodeTrustRecord(trust({ trustedForExternalIsolation: 'yes' })), refuses('INVALID_INPUT'));
  assert.throws(() => parseNodeTrustRecord(trust({ expectedBootId: '' })), refuses('INVALID_INPUT'));
  assert.throws(() => parseNodeTrustRecord(trust({ maxProbeAgeMs: -1 })), refuses('INVALID_INPUT'));
  assert.throws(() => parseNodeTrustRecord(trust({ maxProbeAgeMs: 1.5 })), refuses('INVALID_INPUT'));
  assert.throws(() => parseNodeTrustRecord(null), refuses('INVALID_INPUT'));

  // The trust record is idempotent too.
  const trustOnce = parseNodeTrustRecord(trust());
  assert.deepEqual(parseNodeTrustRecord(trustOnce), trustOnce);
});

// ---------------------------------------------------------------------------
// 14. Owner and internal work is never dressed as isolation
// ---------------------------------------------------------------------------

test('owner and internal work is answered as itself, never as an isolated run', () => {
  for (const origin of ['owner', 'internal'] as const) {
    const decision = authorize(snapshot({ origin, nativeReadonlyTools: true }));
    assert.equal(decision.decision, 'standard_trusted');
    assert.deepEqual(decision.reasons, []);
    assert.equal(decision.profile, null);
    assert.equal(decision.launchSpec, null);

    // Even with no isolation at all and no fallback: this module does not gate what already has an
    // authorization boundary, and it does not pretend the run is sandboxed.
    const broken = authorize(snapshot({ origin, nativeReadonlyTools: true }), { nodeId: 'node-1' }, trust({ trustedForExternalIsolation: false }));
    assert.equal(broken.decision, 'standard_trusted');
    assert.equal(broken.profile, null);
  }
});

// ---------------------------------------------------------------------------
// 15. The module itself keeps the architecture red lines
// ---------------------------------------------------------------------------

test('the isolation module keeps the red lines the owner fixed', () => {
  const source = readFileSync(new URL('../service/execution-isolation.ts', import.meta.url), 'utf8');

  // One kind of agent: no second execution mode and no bare mode literal.
  assert.ok(!/execution_mode/.test(source), 'no execution-mode switch may appear');
  assert.ok(!/['"`](?:direct|delegate)['"`]/.test(source), 'no bare direct/delegate literal may appear');
  // No timers: freshness and any other instant is the injected clock's business.
  assert.ok(!/\bsetTimeout\b/.test(source), 'no setTimeout');
  assert.ok(!/\bsetInterval\b/.test(source), 'no setInterval');
  // Developer-facing English plus a machine-readable code: no UI copy to translate.
  assert.ok(!/[\u4e00-\u9fff]/.test(source), 'no CJK characters in the isolation contract');
  // No coupling to one organisation, site or executor. Organisation and personal names are owned
  // repo-wide by `npm run check:hygiene`, which scans every tracked file, so this guard names only
  // the coupling vocabulary that gate does not cover.
  for (const word of ['cluster', 'orca', 'codex', 'claude', 'dsh']) {
    assert.ok(!new RegExp(`\\b${word}\\b`, 'i').test(source), `no coupling word may appear: ${word}`);
  }
  // Errors are the module's own codes, not a second policy vocabulary.
  assert.ok(!/PolicyError|invalidPolicyInput/.test(source), 'the module owns its error vocabulary');
});

// ---------------------------------------------------------------------------
// 16. Host bridge (`authorizeNodeExecution`) intersects adapter capability & fail-closed defaults
// ---------------------------------------------------------------------------

test('authorizeNodeExecution closes isolated path when adapter declares unsupported and intersects allowed mechanisms when supported', () => {
  const clock = virtualClock();
  const req = parseExecutionRequestSnapshot(snapshot({ hasTypedQueryFallback: false }));
  const caps = parseIsolationCapabilities(capabilities());
  const nodeTrust = parseNodeTrustRecord(trust());

  // Built-in adapters honestly declare supported: false -> closes even a passing node probe + Host trust.
  for (const name of ['claude', 'codex', 'gemini', 'dsh'] as const) {
    const decision = authorizeNodeExecution({
      request: req,
      nodeId: 'node-1',
      capabilities: caps,
      trust: nodeTrust,
      adapterIsolation: ADAPTERS[name]!.isolation,
      now: clock.now,
    });
    assert.equal(decision.decision, 'suspend_unisolated', `built-in adapter ${name} must suspend rather than fabricate isolation`);
    assert.ok(decision.reasons.includes('CAPABILITIES_UNSUPPORTED'));
  }

  for (const adapterIsolation of [null, undefined]) {
    const denied = authorizeNodeExecution({
      request: req, nodeId: 'node-1', capabilities: caps, trust: nodeTrust, adapterIsolation, now: clock.now,
    });
    assert.equal(denied.decision, 'suspend_unisolated');
  }

  // Supported adapter with disjoint mechanism refuses with MECHANISM_NOT_ALLOWED.
  const disjoint = authorizeNodeExecution({
    request: req,
    nodeId: 'node-1',
    capabilities: caps,
    trust: nodeTrust,
    adapterIsolation: {
      supported: true,
      mechanisms: ['container'],
      requirements: REQUIRED_ISOLATION_SWITCHES,
      notes: ['test-only container fixture'],
    },
    now: clock.now,
  });
  assert.equal(disjoint.decision, 'suspend_unisolated');
  assert.ok(disjoint.reasons.includes('MECHANISM_NOT_ALLOWED'));

  // Supported adapter matching mechanism + Host trust + fresh probe grants isolated_native_readonly.
  const matched = authorizeNodeExecution({
    request: req,
    nodeId: 'node-1',
    capabilities: caps,
    trust: nodeTrust,
    adapterIsolation: {
      supported: true,
      mechanisms: ['linux_namespace'],
      requirements: REQUIRED_ISOLATION_SWITCHES,
      notes: ['test-only linux_namespace fixture'],
    },
    now: clock.now,
  });
  assert.equal(matched.decision, 'isolated_native_readonly');
  assert.ok(matched.launchSpec !== null);

  // Absent capabilities/trust default to fail-closed unsupported/untrusted records.
  const legacy = authorizeNodeExecution({
    request: req,
    nodeId: 'legacy-node',
    capabilities: null,
    trust: null,
    now: clock.now,
  });
  assert.equal(legacy.decision, 'suspend_unisolated');
  assert.ok(legacy.reasons.includes('UNTRUSTED_NODE'));
  assert.ok(legacy.reasons.includes('CAPABILITIES_UNSUPPORTED'));
  assert.equal(unsupportedNodeCapabilities('legacy-node').supported, false);
  assert.equal(untrustedNodeRecord('legacy-node').trustedForExternalIsolation, false);
});

test('C-01/02/04 a fresh trusted sandbox still needs an explicit adapter grant', async () => {
  await withFakeAdapters(async () => {
    const request = parseExecutionRequestSnapshot(snapshot({ hasTypedQueryFallback: false }));
    const capabilitiesNow = parseIsolationCapabilities(capabilities());
    for (const executor of ['fake-full', 'fake-worker-only', 'unknown-unregistered-exec']) {
      const auth = authorizeNodeExecution({
        request, nodeId: 'node-1', capabilities: capabilitiesNow, trust: parseNodeTrustRecord(trust()),
        adapterIsolation: executorIsolationCapability(executor), now: virtualClock().now,
      });
      assert.equal(auth.decision, executor === 'fake-full' ? 'isolated_native_readonly' : 'suspend_unisolated');
    }
  });
});
