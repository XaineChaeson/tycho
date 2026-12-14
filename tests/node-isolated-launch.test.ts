// Guards Wave 2E-6 execution isolation wiring across v7 protocol, Host independent trust,
// adapter capability declarations, node isolated launcher, route-before-spawn dispatch/runner,
// and signed inbound read-only end-to-end execution.
//
// Failure modes prevented:
//   - fabricating isolation support on a platform/adapter without a measured OS sandbox backend,
//   - reusing a persisted startup probe across a node reboot or past its freshness window,
//   - falling back to an ordinary unisolated native spawn for external requests,
//   - letting node self-reported isolation substitute for Host-owned `external_isolation_trust_json`,
//   - leaking host credentials, symlinks, sensitive mounts, or project codeDir into external/isolated runs,
//   - breaking bidirectional v7 compatibility with older v7 nodes that omit `isolation`,
//   - allowing trust revocation or boot change between createRun and host.start to launch unisolated.
import './guard.ts';
import { withFakeAdapters } from './wp2-fixture.ts';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { test } from 'node:test';
import { ADAPTERS, executorIsolationCapability, registeredExecutors } from '../adapters/access.ts';
import type { ExecutorIsolationCapability } from '../adapters/types.ts';
import {
  BUILTIN_ISOLATED_SANDBOX_BACKENDS,
  IsolatedLaunchError,
  assertIsolatedEnvClean,
  createNodeIsolationProbe,
  launchIsolatedProcess,
  prepareIsolatedLaunch,
  probeNodeIsolation,
  toWireIsolationReport,
  type IsolatedSandboxBackend,
} from '../node/isolated-launch.ts';
import { createLeadTurnManager } from '../node/lead-turn.ts';
import { boxOf, readNotStarted } from '../node/runbox.ts';
import { runWatch } from '../node/watch.ts';
import { createRunner } from '../runner/runner.ts';
import type { RemoteHost, StartRequest } from '../runner/host.ts';
import {
  authorizeNodeExecution,
  isExternalSnapshot,
  prepareSnapshot,
} from '../runner/snapshot.ts';
import { createAccounts } from '../service/accounts.ts';
import { createDispatcher } from '../service/dispatcher.ts';
import {
  REQUIRED_ISOLATION_SWITCHES,
  buildIsolatedLaunchSpec,
  parseExecutionRequestSnapshot,
  parseIsolationCapabilities,
  parseNodeTrustRecord,
  type ExecutionRequestSnapshot,
  type IsolatedLaunchProfile,
  type NodeIsolationCapabilities,
  type NodeTrustRecord,
} from '../service/execution-isolation.ts';
import { tychoSignature } from '../service/inbound/tycho-v1.ts';
import { createLogins } from '../service/logins.ts';
import { createMachines } from '../service/machines.ts';
import { createNodes } from '../service/nodes.ts';
import { createSessionHost } from '../service/session-host.ts';
import { DEFAULT_TRIGGER_POLICY } from '../service/triggers.ts';
import { DEFAULT_WIKI_LIMITS } from '../service/wiki-limits.ts';
import { NODE_PROTOCOL, type NodeIsolationCapabilitiesReport } from '../shared/node-protocol.ts';
import { TYCHO_V1_HEADERS } from '../shared/triggers.ts';
import { consoleApp } from './console-helpers.ts';
import { claudeTier, fixture, NODES_TUNED, ROUTER_TUNED, testCredentialRef, USER, writeTokenFile } from './helpers.ts';

const NOW_MS = Date.parse('2026-12-07T12:00:00.000Z');
const FRESH_PROBED_AT = '2026-12-07T11:55:00.000Z';
const ENDPOINT = 'https://model-transport.example.test/v1';

const SUPPORTED_ADAPTER_ISOLATION: ExecutorIsolationCapability = Object.freeze({
  supported: true,
  mechanisms: Object.freeze(['linux_namespace'] as const),
  requirements: REQUIRED_ISOLATION_SWITCHES,
  notes: Object.freeze(['test-only supported adapter capability fixture']),
});

function allChecksTrue(): Record<string, boolean> {
  return Object.fromEntries(REQUIRED_ISOLATION_SWITCHES.map((key) => [key, true]));
}

function passingCapabilities(
  nodeId: string,
  bootId: string,
  tempDir: string,
  probedAt = FRESH_PROBED_AT,
): NodeIsolationCapabilities {
  return parseIsolationCapabilities({
    nodeId,
    supported: true,
    mechanisms: ['linux_namespace'],
    modelTransportEndpoint: ENDPOINT,
    isolatedTempDir: tempDir,
    filteredReadonlyMounts: true,
    emptyHome: true,
    envAllowlist: true,
    isolatedNetwork: true,
    inheritToChildren: true,
    separateModelTransport: true,
    noSharedNativeSession: true,
    noPlugins: true,
    noHostCredentials: true,
    startupProbe: {
      bootId,
      probedAt,
      passed: true,
      mechanism: 'linux_namespace',
      checks: allChecksTrue(),
    },
  });
}

function trustFor(nodeId: string, expectedBootId: string, overrides: Partial<NodeTrustRecord> = {}): NodeTrustRecord {
  return parseNodeTrustRecord({
    nodeId,
    trustedForExternalIsolation: true,
    allowedMechanisms: ['linux_namespace'],
    expectedBootId,
    maxProbeAgeMs: 10 * 60_000,
    ...overrides,
  });
}

function testSandboxBackend(onLaunch?: (info: { home: string; tempDir: string; env: Record<string, string>; cwd: string }) => void): IsolatedSandboxBackend {
  return {
    mechanism: 'linux_namespace',
    buildCommand(plan) {
      onLaunch?.({
        home: plan.spec.home,
        tempDir: plan.spec.tempDir,
        env: { ...plan.env },
        cwd: plan.cwd,
      });
      return {
        command: plan.command,
        args: plan.args,
        cwd: plan.cwd,
        env: plan.env,
      };
    },
  };
}

function toCanonicalAbs(path: string): string {
  return path.replace(/\\/g, '/').replace(/\/+$/, '');
}

async function waitUntil(predicate: () => boolean, timeoutMs = 8_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await sleep(20);
  }
  throw new Error('等待条件超时');
}

// ---------------------------------------------------------------------------
// 1. Honest adapter declarations & honest default platform probe
// ---------------------------------------------------------------------------

test('all built-in adapters explicitly declare isolation capability honestly and default probe reports unsupported', () => {
  assert.equal(NODE_PROTOCOL, 7, 'v7 node protocol version must remain 7');
  assert.deepEqual(BUILTIN_ISOLATED_SANDBOX_BACKENDS, [], 'no unmeasured sandbox backend is shipped by default');

  for (const name of ['claude', 'codex', 'gemini', 'dsh'] as const) {
    const cap = executorIsolationCapability(name);
    assert.ok(cap !== undefined, `adapter ${name} must declare isolation`);
    assert.equal(cap.supported, false, `built-in adapter ${name} must honestly report unsupported until measured OS sandbox exists`);
    assert.ok(cap.reason.trim().length > 0, `adapter ${name} must explain why isolation is unsupported`);
    assert.deepEqual([...cap.requirements], [...REQUIRED_ISOLATION_SWITCHES]);
  }

  const probe = probeNodeIsolation({ nodeId: 'node-honest', bootId: 'boot-1', now: () => NOW_MS });
  assert.equal(probe.supported, false);
  assert.deepEqual(probe.mechanisms, []);
  assert.equal(probe.startupProbe.passed, false);
  assert.equal(probe.startupProbe.mechanism, 'none');
  assert.equal(probe.startupProbe.bootId, 'boot-1');
  for (const key of REQUIRED_ISOLATION_SWITCHES) {
    assert.equal(probe[key], false);
    assert.equal(probe.startupProbe.checks[key], false);
  }
});

// ---------------------------------------------------------------------------
// 2. Boot-id invalidation & probe freshness lifecycle
// ---------------------------------------------------------------------------

test('createNodeIsolationProbe discards stale disk proof on boot change and re-probes on boot switch or expiry', (t) => {
  const f = fixture(t);
  const persistFile = join(f.dir, 'isolation-probe.json');
  const tempRoot = toCanonicalAbs(join(f.dir, 'iso-root'));
  mkdirSync(tempRoot, { recursive: true });

  // Seed persisted proof from a previous boot.
  writeFileSync(persistFile, JSON.stringify(toWireIsolationReport(passingCapabilities('node-boot', 'boot-old', tempRoot))));

  let currentBoot = 'boot-1';
  let currentNow = NOW_MS;
  let probeCalls = 0;

  const probe = createNodeIsolationProbe({
    nodeId: 'node-boot',
    readBootId: () => currentBoot,
    now: () => currentNow,
    reprobeIntervalMs: 60_000,
    stateFile: persistFile,
    backendProbe: ({ nodeId, bootId, probedAt }) => {
      probeCalls += 1;
      return toWireIsolationReport(passingCapabilities(nodeId, bootId, tempRoot, probedAt));
    },
  });

  // First read must discard persisted 'boot-old' proof and probe for 'boot-1'.
  const first = probe.current();
  assert.equal(probeCalls, 1);
  assert.equal(first.startupProbe.bootId, 'boot-1');
  assert.equal(first.supported, true);

  // Within freshness window on same boot: cached without re-probing.
  currentNow += 30_000;
  const cached = probe.current();
  assert.equal(probeCalls, 1);
  assert.equal(cached.startupProbe.probedAt, first.startupProbe.probedAt);

  // Past maxAgeMs: automatically re-probes with fresh timestamp.
  currentNow += 40_000;
  const refreshed = probe.current();
  assert.equal(probeCalls, 2);
  assert.equal(refreshed.startupProbe.probedAt, new Date(currentNow).toISOString());

  // Boot change immediately invalidates cached proof and triggers a new probe.
  currentBoot = 'boot-2';
  const rebooted = probe.current();
  assert.equal(probeCalls, 3);
  assert.equal(rebooted.startupProbe.bootId, 'boot-2');

  // Wire format round-trips cleanly through Host parser.
  const wire = probe.wireReport();
  const reparsed = parseIsolationCapabilities(wire);
  assert.equal(reparsed.supported, true);
  assert.equal(reparsed.startupProbe.bootId, 'boot-2');
});

// ---------------------------------------------------------------------------
// 3. Isolated launcher: refuses unisolated fallback, validates mounts/symlinks/home/env
// ---------------------------------------------------------------------------

test('node/isolated-launch refuses unisolated fallback, enforces mount/home/boot/env invariants, and runs sanitized child via verified backend', async (t) => {
  const f = fixture(t);
  const workDir = toCanonicalAbs(join(f.dir, 'ro-source'));
  const isoRoot = toCanonicalAbs(join(f.dir, 'iso-run-1'));
  mkdirSync(workDir, { recursive: true });
  mkdirSync(isoRoot, { recursive: true });

  const profile: IsolatedLaunchProfile = {
    nodeId: 'node-iso-1',
    mechanism: 'linux_namespace',
    bootId: 'boot-ok',
    modelTransportEndpoint: ENDPOINT,
    isolatedTempDir: isoRoot,
  };
  const spec = buildIsolatedLaunchSpec({
    workdir: workDir,
    mounts: [{ hostPath: workDir, sandboxPath: workDir }],
    command: 'node',
    args: ['-e', 'process.stdout.write(JSON.stringify({ home: process.env.HOME, tmp: process.env.TMPDIR, key: process.env.OPENAI_API_KEY ?? null, path: process.env.PATH ?? null }))'],
    env: {
      PATH: process.env.PATH ?? '/usr/bin:/bin',
      LANG: 'C.UTF-8',
      OPENAI_API_KEY: 'sk-must-drop',
      GITHUB_TOKEN: 'ghp-must-drop',
      TYCHO_TOKEN: 'tycho-must-drop',
    },
  }, profile);

  // Without any verified sandbox backend: MUST refuse, NEVER fall back to unisolated spawn.
  assert.throws(
    () => launchIsolatedProcess(spec, {
      expectedNodeId: 'node-iso-1',
      currentBootId: 'boot-ok',
      adapterIsolation: SUPPORTED_ADAPTER_ISOLATION,
    }),
    (err: unknown) => err instanceof IsolatedLaunchError && err.code === 'UNSUPPORTED_SANDBOX_BACKEND',
  );

  // Built-in adapter (`supported: false`) is refused even if a sandbox backend exists.
  const backend = testSandboxBackend();
  assert.throws(() => prepareIsolatedLaunch(spec, { backends: [backend], currentBootId: 'boot-ok' }),
    (err: unknown) => err instanceof IsolatedLaunchError && err.code === 'ADAPTER_ISOLATION_UNSUPPORTED');
  assert.throws(
    () => prepareIsolatedLaunch(spec, {
      expectedNodeId: 'node-iso-1',
      currentBootId: 'boot-ok',
      adapterIsolation: ADAPTERS.claude!.isolation,
      backends: [backend],
    }),
    (err: unknown) => err instanceof IsolatedLaunchError && err.code === 'ADAPTER_ISOLATION_UNSUPPORTED',
  );

  // Boot ID mismatch is refused.
  assert.throws(
    () => prepareIsolatedLaunch(spec, {
      expectedNodeId: 'node-iso-1',
      currentBootId: 'boot-different',
      adapterIsolation: SUPPORTED_ADAPTER_ISOLATION,
      backends: [backend],
    }),
    (err: unknown) => err instanceof IsolatedLaunchError && err.code === 'BOOT_ID_MISMATCH',
  );

  // Non-empty HOME is refused.
  const preHome = join(isoRoot, 'home');
  mkdirSync(preHome, { recursive: true });
  writeFileSync(join(preHome, 'leaked.txt'), 'secret');
  assert.throws(
    () => prepareIsolatedLaunch(spec, {
      expectedNodeId: 'node-iso-1',
      currentBootId: 'boot-ok',
      adapterIsolation: SUPPORTED_ADAPTER_ISOLATION,
      backends: [backend],
    }),
    (err: unknown) => err instanceof IsolatedLaunchError && err.code === 'NON_EMPTY_HOME',
  );
  rmSync(preHome, { recursive: true, force: true });

  // Symlink mount pointing to a sensitive host directory is refused (when platform permits symlinks).
  const sensitiveDir = join(f.dir, '.ssh');
  mkdirSync(sensitiveDir, { recursive: true });
  const linkPath = toCanonicalAbs(join(f.dir, 'sneaky-link'));
  let symlinkCreated = false;
  try {
    symlinkSync(sensitiveDir, linkPath, process.platform === 'win32' ? 'junction' : 'dir');
    symlinkCreated = true;
  } catch {
    symlinkCreated = false;
  }
  if (symlinkCreated) {
    const sneakySpec = buildIsolatedLaunchSpec({
      workdir: linkPath,
      mounts: [{ hostPath: linkPath, sandboxPath: linkPath }],
      command: 'node',
      args: ['-v'],
      env: { PATH: '/usr/bin' },
    }, profile);
    assert.throws(
      () => prepareIsolatedLaunch(sneakySpec, {
        expectedNodeId: 'node-iso-1',
        currentBootId: 'boot-ok',
        adapterIsolation: SUPPORTED_ADAPTER_ISOLATION,
        backends: [backend],
      }),
      (err: unknown) => err instanceof IsolatedLaunchError && err.code === 'UNSAFE_MOUNT_TARGET',
    );
  }

  // With verified backend + clean empty HOME: child launches with sanitized env and empty HOME.
  let observedHome = '';
  const launched = launchIsolatedProcess(spec, {
    expectedNodeId: 'node-iso-1',
    currentBootId: 'boot-ok',
    adapterIsolation: SUPPORTED_ADAPTER_ISOLATION,
    backends: [testSandboxBackend(({ home, env }) => {
      observedHome = home;
      assertIsolatedEnvClean(env);
      assert.equal(env.OPENAI_API_KEY, undefined);
      assert.equal(env.GITHUB_TOKEN, undefined);
      assert.equal(env.TYCHO_TOKEN, undefined);
    })],
  });
  let stdout = '';
  launched.child.stdout?.on('data', (chunk: Buffer) => { stdout += chunk.toString('utf8'); });
  const code = await new Promise<number | null>((resolve) => launched.child.on('close', resolve));
  assert.equal(code, 0);
  const parsed = JSON.parse(stdout) as { home: string; key: string | null };
  assert.equal(parsed.home, observedHome);
  assert.equal(parsed.key, null);

  launched.cleanup();
  assert.equal(existsSync(launched.spec.home), false, 'cleanup removes isolated empty HOME');
  assert.equal(existsSync(launched.spec.tempDir), false, 'cleanup removes isolated TMPDIR');
});

// ---------------------------------------------------------------------------
// 4. node/watch.ts & node/lead-turn.ts isolated enforcement
// ---------------------------------------------------------------------------

test('node/watch.ts fails closed without verified sandbox backend and refuses host credentials on isolated launch', async (t) => {
  const f = fixture(t);
  const dataDir = join(f.dir, 'node-data');
  const runDir = 'tasks/t-iso/runs/r-iso-1';
  const fullRunDir = join(dataDir, ...runDir.split('/'));
  mkdirSync(join(fullRunDir, 'snapshot'), { recursive: true });
  const workDir = toCanonicalAbs(join(f.dir, 'watch-ro'));
  const isoRoot = toCanonicalAbs(join(f.dir, 'watch-iso-root'));
  mkdirSync(workDir, { recursive: true });
  mkdirSync(isoRoot, { recursive: true });

  const spec = buildIsolatedLaunchSpec({
    workdir: workDir,
    mounts: [{ hostPath: workDir, sandboxPath: workDir }],
    command: 'node',
    args: ['-e', 'process.stdout.write("SHOULD_NOT_RUN\\n")'],
    env: { PATH: process.env.PATH ?? '/usr/bin' },
  }, {
    nodeId: 'node-watch-1',
    mechanism: 'linux_namespace',
    bootId: 'boot-w1',
    modelTransportEndpoint: ENDPOINT,
    isolatedTempDir: isoRoot,
  });

  // Case A: No verified sandbox backend -> must fail closed as `not_started`, never run worker.
  const resultNoBackend = await runWatch({
    dataDir,
    runDir,
    round: 1,
    argv: [process.execPath, '-e', 'process.stdout.write("SHOULD_NOT_RUN\\n")'],
    env: {},
    credentialVariable: null,
    isolatedLaunch: spec,
    currentBootId: 'boot-w1',
  });
  assert.notEqual(resultNoBackend, 0);
  const notStartedA = readNotStarted(boxOf(dataDir, runDir))?.not_started ?? '';
  assert.match(notStartedA, /UNSUPPORTED_SANDBOX_BACKEND|隔离启动被拒绝|no measured OS sandbox backend/);
  assert.equal(existsSync(join(fullRunDir, 'stdout.ndjson')) ? readFileSync(join(fullRunDir, 'stdout.ndjson'), 'utf8') : '', '');

  // Case B: Host credential passed alongside isolatedLaunch -> refused as `not_started`.
  const runDirB = 'tasks/t-iso/runs/r-iso-2';
  const fullRunDirB = join(dataDir, ...runDirB.split('/'));
  mkdirSync(join(fullRunDirB, 'snapshot'), { recursive: true });
  const resultWithCred = await runWatch({
    dataDir,
    runDir: runDirB,
    round: 2,
    argv: [process.execPath, '-e', 'process.stdout.write("SHOULD_NOT_RUN\\n")'],
    env: {},
    credentialVariable: 'OPENAI_API_KEY',
    credential: 'sk-forbidden',
    isolatedLaunch: spec,
    currentBootId: 'boot-w1',
    isolatedBackends: [testSandboxBackend()],
  });
  assert.notEqual(resultWithCred, 0);
  const notStartedB = readNotStarted(boxOf(dataDir, runDirB))?.not_started ?? '';
  assert.match(notStartedB, /禁止携带宿主机凭据|凭据/);

  // Case C: Verified sandbox backend with clean spec -> executes isolated child and cleans up isolated dirs.
  const runDirC = 'tasks/t-iso/runs/r-iso-3';
  const fullRunDirC = join(dataDir, ...runDirC.split('/'));
  mkdirSync(join(fullRunDirC, 'snapshot'), { recursive: true });
  const cleanSpec = buildIsolatedLaunchSpec({
    workdir: workDir,
    mounts: [{ hostPath: workDir, sandboxPath: workDir }],
    command: 'node',
    args: ['-e', 'process.stdout.write("ISOLATED_OK:" + (process.env.OPENAI_API_KEY ?? "clean") + "\\n")'],
    env: { PATH: process.env.PATH ?? '/usr/bin' },
  }, {
    nodeId: 'node-watch-1',
    mechanism: 'linux_namespace',
    bootId: 'boot-w1',
    modelTransportEndpoint: ENDPOINT,
    isolatedTempDir: isoRoot,
  });
  const missing = await runWatch({
    dataDir, runDir: runDirC, round: 3, executor: 'unknown-unregistered-exec', argv: [process.execPath],
    env: {}, credentialVariable: null, isolatedLaunch: cleanSpec, currentBootId: 'boot-w1',
    isolatedBackends: [testSandboxBackend()],
  });
  assert.notEqual(missing, 0);
  assert.ok(readNotStarted(boxOf(dataDir, runDirC))?.not_started);
  const runDirD = 'tasks/t-iso/runs/r-iso-4';
  const fullRunDirD = join(dataDir, ...runDirD.split('/'));
  mkdirSync(join(fullRunDirD, 'snapshot'), { recursive: true });
  const resultOk = await withFakeAdapters(() => runWatch({
    executor: 'fake-full',
    dataDir,
    runDir: runDirD,
    round: 4,
    argv: [process.execPath, '-e', 'process.stdout.write("SHOULD_NOT_RUN_DIRECT\\n")'],
    env: {},
    credentialVariable: null,
    isolatedLaunch: cleanSpec,
    currentBootId: 'boot-w1',
    isolatedBackends: [testSandboxBackend()],
  }));
  assert.equal(resultOk, 0);
  const outC = readFileSync(join(fullRunDirD, 'stdout.ndjson'), 'utf8');
  assert.match(outC, /ISOLATED_OK:clean/);
  assert.equal(existsSync(cleanSpec.home), false, 'watch cleans up isolated empty HOME after run');
});

test('node/lead-turn.ts enforces host_typed_query_only empty cwd and fails closed on isolated_native_readonly without backend', async (t) => {
  const f = fixture(t);
  const dataDir = join(f.dir, 'node-lead');
  const repoDir = join(f.dir, 'secret-repo');
  const isoRoot = toCanonicalAbs(join(f.dir, 'lead-iso-root'));
  mkdirSync(repoDir, { recursive: true });
  mkdirSync(isoRoot, { recursive: true });

  const seenCwds: string[] = [];
  const mgr = createLeadTurnManager({
    dataDir,
    origin: 'http://127.0.0.1:1',
    lookupEnv: async () => process.env,
    isolationBootId: () => 'boot-lead-1',
    customRunner: async (input) => {
      seenCwds.push(input.cwd ?? '');
      return { ok: true, finalText: 'typed-ok', initSeen: true };
    },
  });

  // 1. host_typed_query_only forces emptyDir even if caller supplied repoDir!
  const startTyped = await mgr.start({
    id: 'cmd-typed',
    kind: 'lead_turn_start',
    turn_id: 'turn-typed-1',
    project_id: 'p1',
    lead_id: 'l1',
    marker: 'm-typed',
    executor: 'claude',
    local_access: 'readonly',
    execution_decision: 'host_typed_query_only',
    cwd: repoDir,
    system_prompt: 'sys',
    input_text: 'query status',
    tools_names: ['list_tasks'],
    timeout_ms: 10_000,
  }, { tools_token: 'tok' });
  assert.equal(startTyped.started, true);
  await waitUntil(() => mgr.status('turn-typed-1').state !== 'running');
  assert.equal(mgr.status('turn-typed-1').state, 'completed');
  assert.notEqual(seenCwds[0], repoDir, 'host_typed_query_only must never expose repoDir as cwd');
  assert.match(seenCwds[0] ?? '', /lead-turns[\\/]+empty$/);

  // 2. isolated_native_readonly without isolated_launch -> refused immediately.
  const missingSpec = await mgr.start({
    id: 'cmd-iso-missing',
    kind: 'lead_turn_start',
    turn_id: 'turn-iso-missing',
    project_id: 'p1',
    lead_id: 'l1',
    marker: 'm-iso-missing',
    executor: 'claude',
    local_access: 'readonly',
    execution_decision: 'isolated_native_readonly',
    system_prompt: 'sys',
    input_text: 'read',
    tools_names: ['list_tasks'],
    timeout_ms: 10_000,
  }, { tools_token: 'tok' });
  assert.equal(missingSpec.started, false);
  assert.match(missingSpec.error ?? '', /缺少 isolated_launch/);

  // 3. isolated_native_readonly with spec but NO sandbox backend -> refused immediately, customRunner never called.
  const spec = buildIsolatedLaunchSpec({
    workdir: toCanonicalAbs(repoDir),
    mounts: [{ hostPath: toCanonicalAbs(repoDir), sandboxPath: toCanonicalAbs(repoDir) }],
    command: 'node',
    args: ['-v'],
    env: { PATH: '/usr/bin' },
  }, {
    nodeId: 'node-lead-1',
    mechanism: 'linux_namespace',
    bootId: 'boot-lead-1',
    modelTransportEndpoint: ENDPOINT,
    isolatedTempDir: isoRoot,
  });
  const noBackend = await mgr.start({
    id: 'cmd-iso-nobackend',
    kind: 'lead_turn_start',
    turn_id: 'turn-iso-nobackend',
    project_id: 'p1',
    lead_id: 'l1',
    marker: 'm-iso-nobackend',
    executor: 'claude',
    local_access: 'readonly',
    execution_decision: 'isolated_native_readonly',
    isolated_launch: spec,
    system_prompt: 'sys',
    input_text: 'read',
    tools_names: ['list_tasks'],
    timeout_ms: 10_000,
  }, { tools_token: 'tok' });
  assert.equal(noBackend.started, false);
  assert.equal(seenCwds.length, 1, 'unisolated runner must not execute');

  // 4. isolated_native_readonly with credential_value -> refused (`noHostCredentials`).
  const withCred = await mgr.start({
    id: 'cmd-iso-cred',
    kind: 'lead_turn_start',
    turn_id: 'turn-iso-cred',
    project_id: 'p1',
    lead_id: 'l1',
    marker: 'm-iso-cred',
    executor: 'claude',
    local_access: 'readonly',
    execution_decision: 'isolated_native_readonly',
    isolated_launch: spec,
    system_prompt: 'sys',
    input_text: 'read',
    tools_names: ['list_tasks'],
    timeout_ms: 10_000,
  }, { tools_token: 'tok', credential_value: 'sk-leaked' });
  assert.equal(withCred.started, false);
  assert.match(withCred.error ?? '', /禁止携带宿主账号凭据/);
});

// ---------------------------------------------------------------------------
// 5. v7 bidirectional compatibility, Host independent trust & credential 409 block
// ---------------------------------------------------------------------------

test('v7 bidirectional compatibility: legacy node omits isolation, new node reports isolation, Host trust is owner-only, external credential fetch returns 409', async (t) => {
  const f = fixture(t);
  const nodes = createNodes({ ledger: f.ledger, ...NODES_TUNED });
  const app = await consoleApp(t, {
    f,
    nodes,
    roundCredential: async (runId) => ({ run_id: runId, value: 'sk-should-be-blocked-for-external' }),
  });
  const isoRoot = toCanonicalAbs(join(f.dir, 'http-iso'));
  mkdirSync(isoRoot, { recursive: true });

  // Legacy v7 node joins and polls WITHOUT `isolation` field.
  const legacyAdmit = nodes.admitLocal({
    name: 'legacy-v7',
    node_id: 'a1b2c3d4e5f60701',
    platform: 'linux',
    hostname: 'legacy.local',
  }, USER);
  assert.equal(legacyAdmit.state, 'approved');
  const legacyPoll = await fetch(`${app.url}/api/node/poll`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${legacyAdmit.token}` },
    body: JSON.stringify({ protocol: NODE_PROTOCOL, runs: [], version: '0.2.90' }),
  });
  assert.equal(legacyPoll.status, 200);

  // New v7 node joins and polls WITH `isolation` field.
  const modernAdmit = nodes.admitLocal({
    name: 'modern-v7',
    node_id: 'a1b2c3d4e5f60702',
    platform: 'linux',
    hostname: 'modern.local',
  }, USER);
  assert.equal(modernAdmit.state, 'approved');
  const report: NodeIsolationCapabilitiesReport = toWireIsolationReport(
    passingCapabilities('a1b2c3d4e5f60702', 'boot-m1', isoRoot),
  );
  const modernPoll = await fetch(`${app.url}/api/node/poll`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${modernAdmit.token}` },
    body: JSON.stringify({ protocol: NODE_PROTOCOL, runs: [], version: '0.2.99', isolation: report }),
  });
  assert.equal(modernPoll.status, 200);

  // GET /api/machines exposes node.isolation and node.isolation_trust (initially null even with self-report!).
  const machinesRes = await app.get('/api/machines');
  assert.equal(machinesRes.status, 200);
  const machinesBody = await machinesRes.json() as {
    machines: Array<{ id: string; node: { isolation: NodeIsolationCapabilities | null; isolation_trust: NodeTrustRecord | null } }>;
  };
  const legacyView = machinesBody.machines.find((m) => m.id === 'legacy-v7')!;
  const modernView = machinesBody.machines.find((m) => m.id === 'modern-v7')!;
  assert.equal(legacyView.node.isolation, null);
  assert.equal(legacyView.node.isolation_trust, null);
  assert.equal(modernView.node.isolation?.supported, true);
  assert.equal(modernView.node.isolation?.startupProbe.bootId, 'boot-m1');
  assert.equal(modernView.node.isolation_trust, null, 'node self-report must NEVER populate Host trust');

  // Owner sets independent Host trust via PUT /api/machines/:id.
  const badTrust = await app.send('PUT', '/api/machines/modern-v7', {
    external_isolation_trust: {
      trustedForExternalIsolation: true,
      allowedMechanisms: ['none'],
      expectedBootId: 'boot-m1',
    },
  });
  assert.equal(badTrust.status, 400, 'invalid trust record (mechanism none) must fail loudly');

  const okTrust = await app.send('PUT', '/api/machines/modern-v7', {
    external_isolation_trust: {
      trustedForExternalIsolation: true,
      allowedMechanisms: ['linux_namespace'],
      expectedBootId: 'boot-m1',
      maxProbeAgeMs: 600_000,
    },
  });
  assert.equal(okTrust.status, 200);
  const stored = f.ledger.getMachine('modern-v7')!.externalIsolationTrust;
  assert.equal(stored?.nodeId, 'a1b2c3d4e5f60702');
  assert.equal(stored?.trustedForExternalIsolation, true);
  assert.equal(stored?.expectedBootId, 'boot-m1');

  // HTTP credential endpoint returns 409 for any Run whose frozen snapshot has origin: 'external'.
  const extTask = f.ledger.createTask({ projectId: f.projectId, title: 'ext-cred-block', goal: 'inspect' }, USER);
  f.ledger.queueTask(extTask.id, USER);
  const extSnap = prepareSnapshot(extTask, app.accounts.get('t1')!, ADAPTERS, {
    timeoutMs: 60_000,
    executionRequest: parseExecutionRequestSnapshot({
      origin: 'external',
      sessionOrigin: null,
      requestedCapabilities: ['read_query', 'filesystem_read'],
      nativeReadonlyTools: true,
      hasTypedQueryFallback: false,
    }),
  });
  const extRun = f.ledger.createRun(extTask.id, {
    login: app.accounts.get('t1')!,
    machine: app.machines.get('modern-v7')!,
    snapshot: extSnap,
    expectedRevision: extTask.revision,
  }, USER);
  const credRes = await fetch(`${app.url}/api/node/runs/${extRun.id}/credential`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${modernAdmit.token}` },
    body: JSON.stringify({}),
  });
  assert.equal(credRes.status, 409, 'external Run must NEVER fetch host credentials over /api/node/runs/:id/credential');

  // Malformed isolation report on a later poll fails closed (`supported: false`) without breaking poll!
  const badReportPoll = await fetch(`${app.url}/api/node/poll`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${modernAdmit.token}` },
    body: JSON.stringify({
      protocol: NODE_PROTOCOL,
      runs: [],
      isolation: { ...report, unknownSneakyField: true },
    }),
  });
  assert.equal(badReportPoll.status, 200);
  const afterBad = await (await app.get('/api/machines')).json() as typeof machinesBody;
  assert.equal(afterBad.machines.find((m) => m.id === 'modern-v7')?.node.isolation?.supported, false);

  // Clearing trust sets machine.external_isolation_trust_json back to null.
  const clearRes = await app.send('PUT', '/api/machines/modern-v7', { external_isolation_trust: null });
  assert.equal(clearRes.status, 200);
  assert.equal(f.ledger.getMachine('modern-v7')!.externalIsolationTrust, undefined);
});

// ---------------------------------------------------------------------------
// 6. Dispatcher + Runner route-before-spawn & pre-start revocation
// ---------------------------------------------------------------------------

test('Dispatcher and Runner enforce route-before-spawn, never launch unisolated external Workers, and withdraw on pre-start revocation', (t) => withFakeAdapters(async () => {
  const executor = 'fake-full';
  const registration = registeredExecutors([executor])[executor]!;
  const supported = registration.isolation;
  // A caller holding a stale positive declaration cannot grant isolation on its own.
  const customAdapters = { [executor]: { ...registration } };
  registration.isolation = { supported: false, reason: 'fixture', requirements: [] };
  assert.equal(customAdapters[executor].isolation.supported, true);
  assert.equal(executorIsolationCapability(executor, customAdapters).supported, false);
  const f = fixture(t, { executors: customAdapters });
  const workDir = toCanonicalAbs(join(f.dir, 'disp-ro'));
  const isoRoot = toCanonicalAbs(join(f.dir, 'disp-iso'));
  mkdirSync(workDir, { recursive: true });
  mkdirSync(isoRoot, { recursive: true });

  let currentNow = NOW_MS;
  let reportedIso: NodeIsolationCapabilities | null = null;

  const machines = createMachines({ ledger: f.ledger });
  const accounts = createAccounts({
    ledger: f.ledger,
    executors: customAdapters,
    credentialExecutors: [executor],
    routingExecutors: [executor],
    dataDir: f.dir,
  });
  const logins = createLogins({ ledger: f.ledger, accounts, executors: customAdapters });

  const machine = f.ledger.joinMachine({
    id: 'iso-box',
    host: 'iso-box.local',
    nodeId: 'node-iso-box',
    tokenHash: 'hash-iso-box',
    platform: 'linux',
    source: null,
    ephemeral: false,
  }, USER);
  f.ledger.putAccount({ id: 'acc-1', name: 'acc-1', executor, tiers: { standard: { kind: 'content', text: 'fixture' } } }, USER, testCredentialRef('acc-1'));
  writeTokenFile(f.dir, 'acc-1', 'sk-host-secret-must-not-leak');
  const login = logins.get('acc-1')!;
  f.ledger.setProjectLogins(f.projectId, [login.id], USER);
  f.ledger.setProjectMachines(f.projectId, [machine.uid], USER);

  const startedRequests: StartRequest[] = [];
  const fakeHost: RemoteHost = {
    connected: () => true,
    place: async () => [],
    start: async (req) => {
      startedRequests.push(req);
      return { code: 0, stdout: '', stderr: '' };
    },
    stop: async () => {},
    state: async () => ({ started: true, pid_alive: true, launcher_alive: false, marked: false, exit: null }),
    list: async () => [],
    readRange: async () => ({ bytes: Buffer.alloc(0), size: 0, mtime: 0 }),
    artifacts: async () => [],
    dropRun: async () => {},
  };

  const runner = createRunner({
    ledger: f.ledger,
    adapters: customAdapters,
    logins,
    machines,
    connect: () => fakeHost,
    credential: (id) => accounts.credentialOf(id),
    githubToken: () => 'ghp-host-token',
    reportedIsolation: (id) => (id === machine.id ? reportedIso : null),
    lostGraceMs: () => 60_000,
    cooldownMs: () => 1_000,
    probeFreshMs: () => 60_000,
    sweepMs: () => 60_000,
    artifactFileLimitBytes: () => 1024 * 1024,
    artifactsLimitBytes: () => 1024 * 1024,
    displayTextBytes: () => 64 * 1024,
    now: () => currentNow,
    log: () => {},
  });

  const externalRequestByTask = new Map<string, ExecutionRequestSnapshot>();
  const dispatcher = createDispatcher({
    ledger: f.ledger,
    runner,
    logins,
    machines,
    executors: customAdapters,
    wikiLimits: () => DEFAULT_WIKI_LIMITS,
    runTimeoutMs: () => 60_000,
    connected: () => true,
    outputReady: () => true,
    reportedIsolation: (id) => (id === machine.id ? reportedIso : null),
    executionRequestFor: (task, ctx) => externalRequestByTask.get(task.id) ?? parseExecutionRequestSnapshot({
      origin: ctx.origin,
      sessionOrigin: ctx.sessionOrigin,
      requestedCapabilities: ['read_query', 'filesystem_read', 'filesystem_write', 'subprocess_write'],
      nativeReadonlyTools: false,
      hasTypedQueryFallback: false,
    }),
    lostGraceMs: () => 60_000,
    frontLead: () => 2,
    usageWarnAt: () => 0.85,
    now: () => currentNow,
    log: () => {},
  });

  // Case A: External write request -> denied before creating any Run.
  const deniedTask = f.ledger.createTask({ projectId: f.projectId, title: 'ext-write', goal: 'edit' }, USER);
  f.ledger.queueTask(deniedTask.id, USER);
  externalRequestByTask.set(deniedTask.id, parseExecutionRequestSnapshot({
    origin: 'external',
    sessionOrigin: null,
    requestedCapabilities: ['filesystem_write'],
    nativeReadonlyTools: false,
    hasTypedQueryFallback: true,
  }));
  await dispatcher.tick();
  assert.equal(f.ledger.getTask(deniedTask.id).state, 'held');
  assert.equal(f.ledger.listRuns(deniedTask.id).length, 0);
  assert.equal(startedRequests.length, 0);

  // Case B: External read with nativeReadonlyTools: false -> routed to host_typed_query_only, 0 Runs.
  const typedTask = f.ledger.createTask({ projectId: f.projectId, title: 'ext-typed', goal: 'read status' }, USER);
  f.ledger.queueTask(typedTask.id, USER);
  externalRequestByTask.set(typedTask.id, parseExecutionRequestSnapshot({
    origin: 'external',
    sessionOrigin: null,
    requestedCapabilities: ['read_query'],
    nativeReadonlyTools: false,
    hasTypedQueryFallback: true,
  }));
  await dispatcher.tick();
  assert.equal(f.ledger.getTask(typedTask.id).state, 'held');
  assert.equal(f.ledger.listRuns(typedTask.id).length, 0);

  // Case C: External nativeReadonlyTools: true, hasTypedQueryFallback: false -> suspended while untrusted/unsupported.
  const isolatedTask = f.ledger.createTask({ projectId: f.projectId, title: 'ext-iso', goal: 'readonly inspect' }, USER);
  f.ledger.queueTask(isolatedTask.id, USER);
  externalRequestByTask.set(isolatedTask.id, parseExecutionRequestSnapshot({
    origin: 'external',
    sessionOrigin: null,
    requestedCapabilities: ['read_query', 'filesystem_read'],
    nativeReadonlyTools: true,
    hasTypedQueryFallback: false,
    launchRequest: {
      workdir: workDir,
      mounts: [{ hostPath: workDir, sandboxPath: workDir }],
      command: 'node',
      args: ['-v'],
      env: { PATH: '/usr/bin', OPENAI_API_KEY: 'sk-drop' },
    },
  }));
  // Node self-reports pass, but NO Host trust & adapter unsupported -> MUST suspend (0 Runs).
  reportedIso = passingCapabilities(machine.nodeId, 'boot-iso-1', isoRoot);
  await dispatcher.tick();
  assert.equal(f.ledger.getTask(isolatedTask.id).state, 'queued', 'suspended task stays queued without creating an unisolated Run');
  assert.equal(f.ledger.listRuns(isolatedTask.id).length, 0);
  assert.equal(startedRequests.length, 0);

  // Owner grants Host trust, STILL blocked while adapter declares supported: false!
  machines.setIsolationTrust(machine.id, trustFor(machine.nodeId, 'boot-iso-1'), USER);
  await dispatcher.tick();
  assert.equal(f.ledger.listRuns(isolatedTask.id).length, 0, 'adapter supported: false must block even with Host trust + passing probe');

  // Once adapter also supports isolation + Host trust + matching fresh boot probe -> Run launches isolated with ZERO credentials!
  registration.isolation = supported;
  assert.equal(executorIsolationCapability(executor, customAdapters).supported, true);
  await dispatcher.tick();
  const runs = f.ledger.listRuns(isolatedTask.id);
  assert.equal(runs.length, 1, f.ledger.getTask(isolatedTask.id).reason ?? 'expected a registered isolated worker');
  assert.equal(JSON.parse(runs[0]!.snapshot_json).executor, executor);
  assert.equal(startedRequests.length, 1);
  assert.ok(startedRequests[0]!.isolatedLaunch !== undefined, 'isolated run must pass isolatedLaunch to node');
  assert.equal(startedRequests[0]!.credential, null, 'noHostCredentials: isolated run must never carry host credential');
  assert.equal(startedRequests[0]!.invite, undefined, 'isolated run must never carry spawn invite');
  assert.equal(startedRequests[0]!.knowledgeMcp, undefined, 'isolated run must never mount host knowledge MCP');
  assert.equal(isExternalSnapshot(JSON.parse(runs[0]!.snapshot_json)), true);

  // Case D: Pre-start revocation/boot-change barrier in Runner.launch:
  // Create a launching Run while trusted, then revoke Host trust BEFORE runner.launch runs -> withdraws as `not_started`!
  const revokeTask = f.ledger.createTask({ projectId: f.projectId, title: 'ext-revoke', goal: 'inspect' }, USER);
  f.ledger.queueTask(revokeTask.id, USER);
  const req = externalRequestByTask.get(isolatedTask.id)!;
  const authBefore = authorizeNodeExecution({
    request: req,
    nodeId: machine.nodeId,
    capabilities: reportedIso,
    trust: machines.getIsolationTrust(machine.id),
    adapterIsolation: executorIsolationCapability(executor, customAdapters),
    now: () => currentNow,
  });
  assert.equal(authBefore.decision, 'isolated_native_readonly');
  const snap = prepareSnapshot(revokeTask, logins.get(login.id)!, customAdapters, {
    timeoutMs: 60_000,
    executionRequest: req,
    isolationProfile: authBefore.profile,
  });
  const createdRun = f.ledger.createRun(revokeTask.id, {
    login: logins.get(login.id)!,
    machine: machines.get(machine.id)!,
    snapshot: snap,
    expectedRevision: revokeTask.revision,
    executionDecision: { decision: authBefore.decision, mechanism: authBefore.profile!.mechanism, bootId: authBefore.profile!.bootId },
  }, USER);
  // Revoke Host trust right before launch!
  machines.setIsolationTrust(machine.id, null, USER);
  const beforeCount = startedRequests.length;
  await runner.launch(createdRun);
  assert.equal(startedRequests.length, beforeCount, 'revoked trust before host.start must NEVER invoke host.start');
  const settled = f.ledger.getRun(createdRun.id);
  assert.equal(settled.state, 'ended');
  assert.equal(settled.exit_kind, 'lost');
  assert.match(settled.error_json ?? '', /not_started/);
}));

// ---------------------------------------------------------------------------
// 7. End-to-end signed inbound -> host_typed_query_only -> receipt readback
// ---------------------------------------------------------------------------

test('signed inbound external request routes via host_typed_query_only in emptyDir with zero Workers and returns via receipt readback', async (t) => {
  const f = fixture(t, { triggerPolicy: () => ({ ...DEFAULT_TRIGGER_POLICY }) });
  const localCodeDir = join(f.dir, 'project-code');
  mkdirSync(localCodeDir, { recursive: true });
  writeFileSync(join(localCodeDir, 'README.md'), 'private host code');

  const hostMachine = f.ledger.joinMachine({
    id: 'host-box',
    host: 'localhost',
    nodeId: 'host-node-1',
    tokenHash: 'hash-host-box',
    platform: process.platform,
    source: null,
    ephemeral: false,
    local: true,
  }, USER);
  f.ledger.setProjectSources(f.projectId, [{ kind: 'folder', machine_uid: hostMachine.uid, path: localCodeDir }], USER);

  // Fake Router CLI that records its actual process.cwd() and answers immediately.
  const cwdFile = join(f.dir, 'router-cwd.txt');
  const mockCli = join(f.dir, 'mock-inbound-router.mjs');
  writeFileSync(mockCli, `
import { writeFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
writeFileSync(${JSON.stringify(cwdFile)}, process.cwd());
const emit = (v) => process.stdout.write(JSON.stringify(v) + '\\n');
let inited = false;
createInterface({ input: process.stdin }).on('line', (line) => {
  const msg = JSON.parse(line);
  if (msg.type !== 'user') return;
  if (!inited) {
    inited = true;
    emit({ type: 'system', subtype: 'init', session_id: 'sess-ext-1', tools: ['mcp__tycho__list_tasks'] });
  }
  emit({ type: 'result', subtype: 'success', is_error: false, result: '只读汇总：一切正常' });
});
`);

  let suspendedCount = 0;
  let customReqMode: 'default' | 'suspend' = 'default';
  const session = createSessionHost({
    ...ROUTER_TUNED,
    ledger: f.ledger,
    dataDir: f.dir,
    launchWith: async () => ({ claude: [process.execPath, mockCli], tier: claudeTier('sonnet') }),
    toolNames: ['list_tasks'],
    executionRequestFor: (_msg, ctx) => {
      if (customReqMode === 'suspend' && ctx.origin === 'external') {
        suspendedCount += 1;
        return parseExecutionRequestSnapshot({
          origin: 'external',
          sessionOrigin: ctx.sessionOrigin,
          requestedCapabilities: ['read_query', 'filesystem_read'],
          nativeReadonlyTools: true,
          hasTypedQueryFallback: false,
        });
      }
      return parseExecutionRequestSnapshot({
        origin: ctx.origin,
        sessionOrigin: ctx.sessionOrigin,
        requestedCapabilities: ctx.origin === 'external' ? ['read_query'] : ['read_query', 'filesystem_write'],
        nativeReadonlyTools: false,
        hasTypedQueryFallback: ctx.origin === 'external',
      });
    },
    log: () => {},
    pollMs: 20,
    turnTimeoutMs: () => 15_000,
  });

  const app = await consoleApp(t, { f, session });
  // Create signed inbound source allowed to deliver to f.projectId.
  const createdSource = (await (await app.send('POST', '/api/inbound', {
    name: 'ext-hook',
    kind: 'tycho-v1',
    project_ids: [f.projectId],
    note: '外部只读查状态 {{event_id}}',
  })).json()) as { source: { id: string } };
  const sourceId = createdSource.source.id;
  const keyRes = await app.post(`/api/inbound/${sourceId}/key`, {});
  assert.equal(keyRes.status, 201);
  const { secret } = (await keyRes.json()) as { secret: string };

  await session.start(app.port);
  try {
    // 1. Deliver a signed inbound request to POST /inbound/:id.
    const body = Buffer.from(JSON.stringify({ query: 'status' }));
    const ts = String(Math.floor(Date.now() / 1000));
    const eventId = 'evt-ext-1';
    const postRes = await fetch(`${app.url}/inbound/${sourceId}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        [TYCHO_V1_HEADERS.event]: eventId,
        [TYCHO_V1_HEADERS.time]: ts,
        [TYCHO_V1_HEADERS.signature]: tychoSignature(secret, ts, eventId, '', body),
      },
      body,
    });
    assert.equal(postRes.status, 200);
    const accepted = (await postRes.json()) as { receipts: Array<{ fire_id: string; message_id: string; status: string }> };
    const receipt = accepted.receipts[0]!;
    assert.equal(receipt.status, 'accepted');

    // Wait for SessionHost to process the external message via host_typed_query_only.
    await waitUntil(() => f.ledger.getMessage(receipt.message_id).state === 'processed', 10_000);

    // Verify zero Workers spawned, execution_decision recorded, and cwd forced to router-empty (NOT localCodeDir!).
    assert.equal(f.ledger.listTasks({ projectId: f.projectId }).length, 0, 'zero Workers spawned for external typed query');
    const actualCwd = readFileSync(cwdFile, 'utf8');
    assert.notEqual(actualCwd, localCodeDir, 'external host_typed_query_only must never expose project localCodeDir');
    assert.match(actualCwd, /router-empty$/);
    const ctx = f.ledger.currentContext(f.projectId, null);
    const launchMeta = JSON.parse(ctx?.launch_json ?? '{}') as { execution_decision?: string; privilege_domain?: string };
    assert.equal(launchMeta.execution_decision, 'host_typed_query_only');
    assert.equal(launchMeta.privilege_domain, 'external');

    // Readback via signed GET /inbound/:id/result/:fire_id.
    const readTs = String(Math.floor(Date.now() / 1000));
    const resource = `/inbound/${sourceId}/result/${receipt.fire_id}`;
    const readSig = createHmac('sha256', secret).update(['tycho-result-v1', 'GET', resource, readTs, ''].join('\n')).digest('hex');
    const readRes = await fetch(`${app.url}${resource}`, {
      headers: {
        [TYCHO_V1_HEADERS.time]: readTs,
        [TYCHO_V1_HEADERS.signature]: readSig,
      },
    });
    assert.equal(readRes.status, 200);
    const readBody = (await readRes.json()) as { state: string; fire_id: string };
    assert.equal(readBody.fire_id, receipt.fire_id);
    assert.equal(readBody.state, 'processed');

    // 2. External request requiring native readonly tools with NO fallback -> suspends cleanly without running!
    customReqMode = 'suspend';
    const suspBody = Buffer.from(JSON.stringify({ query: 'native-readonly' }));
    const suspTs = String(Math.floor(Date.now() / 1000));
    const suspEventId = 'evt-ext-suspend-1';
    const suspPost = await fetch(`${app.url}/inbound/${sourceId}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        [TYCHO_V1_HEADERS.event]: suspEventId,
        [TYCHO_V1_HEADERS.time]: suspTs,
        [TYCHO_V1_HEADERS.signature]: tychoSignature(secret, suspTs, suspEventId, '', suspBody),
      },
      body: suspBody,
    });
    assert.equal(suspPost.status, 200);
    const suspAccepted = (await suspPost.json()) as { receipts: Array<{ fire_id: string; message_id: string; status: string }> };
    const suspMsgId = suspAccepted.receipts[0]!.message_id;
    session.kick(suspMsgId);
    await waitUntil(() => suspendedCount > 0, 5_000);
    await sleep(100);
    assert.equal(f.ledger.getMessage(suspMsgId).state, 'received', 'suspended external request stays queued without launching unisolated');
    const suspChanges = f.ledger.listChanges({ messageId: suspMsgId });
    assert.ok(suspChanges.some((c) => c.action === 'execution.suspended'), 'audit records execution.suspended');
  } finally {
    await session.stop();
  }
});
