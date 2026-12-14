// Node-side execution isolation probe & sandboxed launcher (Wave 2A / 2E-6).
//
// Design invariants:
//   1. Honest platform probing: on any platform/executor without a measured, verified OS sandbox
//      backend enforcing all 9 `REQUIRED_ISOLATION_SWITCHES`, the probe MUST report
//      `supported: false` with `mechanism: 'none'` and `passed: false`. Never fabricate isolation.
//   2. Boot-generation invalidation: any OS/node boot change (`bootId` mismatch) or probe age
//      expiry immediately invalidates cached probe evidence and triggers a fresh probe.
//   3. Zero unisolated fallback: `launchIsolatedProcess` re-validates every `IsolatedLaunchSpec`
//      through `buildIsolatedLaunchSpec`, verifies empty HOME, filtered readonly mounts (including
//      realpath symlink escape checks), strict env allowlist with zero credential leakage, current
//      boot match, adapter capability, and a real sandbox backend. If no verified sandbox backend
//      is registered for `spec.mechanism`, it throws `IsolatedLaunchError('UNSUPPORTED_SANDBOX_BACKEND')`
//      and NEVER falls back to spawning an ordinary unisolated native process.
import { spawn, type ChildProcess, type StdioOptions } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { ExecutorIsolationCapability, IsolationBackendMechanism } from '../shared/adapter-types.ts';
import type { NodeIsolatedLaunchSpec, NodeIsolationCapabilitiesReport } from '../shared/node-protocol.ts';
import {
  ISOLATION_ENV_ALLOWLIST,
  IsolationError,
  REQUIRED_ISOLATION_SWITCHES,
  buildIsolatedLaunchSpec,
  parseIsolationCapabilities,
  type IsolatedLaunchProfile,
  type IsolatedLaunchRequest,
  type IsolatedLaunchSpec,
  type NodeIsolationCapabilities,
  type RequiredIsolationSwitch,
} from '../service/execution-isolation.ts';

export type IsolatedLaunchErrorCode =
  | 'UNSUPPORTED_SANDBOX_BACKEND'
  | 'ADAPTER_ISOLATION_UNSUPPORTED'
  | 'BOOT_ID_MISMATCH'
  | 'UNSAFE_MOUNT_TARGET'
  | 'NON_EMPTY_HOME'
  | 'CREDENTIAL_ENV_LEAK'
  | 'INVALID_SPEC';

export class IsolatedLaunchError extends Error {
  override name = 'IsolatedLaunchError';
  readonly code: IsolatedLaunchErrorCode;
  readonly detail: Readonly<Record<string, unknown>>;

  constructor(code: IsolatedLaunchErrorCode, message: string, detail: Readonly<Record<string, unknown>> = {}) {
    super(message);
    this.code = code;
    this.detail = detail;
  }
}

// Per-process boot generation nonce used on platforms without a kernel boot_id file so a restarted
// node process never silently inherits a prior process's probe generation.
const PROCESS_BOOT_ID = `boot-${process.platform}-${randomBytes(8).toString('hex')}`;
const LINUX_BOOT_ID_PATH = '/proc/sys/kernel/random/boot_id';
const DEFAULT_REPROBE_INTERVAL_MS = 5 * 60_000;

const ALLOWED_ISOLATED_EXTRA_ENV = new Set(['HOME', 'TMPDIR', 'USERPROFILE', 'TEMP', 'TMP']);
const CREDENTIAL_ENV_KEY_RE = /(?:TOKEN|SECRET|KEY|PASSWORD|PASSWD|CREDENTIAL|COOKIE|AUTH|PROXY|SOCKET|SESSION|PRIVATE|CERT)/i;
const CREDENTIAL_ENV_PREFIXES = [
  'OPENAI_', 'ANTHROPIC_', 'GEMINI_', 'DEEPSEEK_', 'GITHUB_', 'GH_', 'SSH_', 'TYCHO_',
  'AWS_', 'AZURE_', 'GOOGLE_',
] as const;

function looksLikeCredentialEnvKey(key: string): boolean {
  const upper = key.toUpperCase();
  if (CREDENTIAL_ENV_PREFIXES.some((prefix) => upper.startsWith(prefix))) return true;
  return CREDENTIAL_ENV_KEY_RE.test(upper);
}

// Read the current machine/node boot generation identifier.
// On Linux, `/proc/sys/kernel/random/boot_id` changes on every OS reboot; elsewhere a per-process
// identifier guarantees restarts never reuse an old boot proof.
export function readNodeBootId(platform: NodeJS.Platform = process.platform): string {
  if (platform === 'linux') {
    try {
      const raw = readFileSync(LINUX_BOOT_ID_PATH, 'utf8').trim();
      if (raw.length > 0 && raw.length <= 200 && !/[\u0000-\u001f\u007f\s]/.test(raw)) {
        return raw;
      }
    } catch {
      // Fall through to per-process boot id when `/proc` is unavailable.
    }
  }
  return PROCESS_BOOT_ID;
}

function allSwitchesFalse(): Record<RequiredIsolationSwitch, boolean> {
  return Object.fromEntries(REQUIRED_ISOLATION_SWITCHES.map((name) => [name, false])) as Record<RequiredIsolationSwitch, boolean>;
}

export function buildUnsupportedIsolationReport(
  nodeId: string,
  bootId: string,
  probedAt: string,
): NodeIsolationCapabilities {
  const checks = allSwitchesFalse();
  return parseIsolationCapabilities({
    nodeId,
    supported: false,
    mechanisms: [],
    modelTransportEndpoint: '',
    isolatedTempDir: '',
    ...checks,
    startupProbe: {
      bootId,
      probedAt,
      passed: false,
      mechanism: 'none',
      checks,
    },
  });
}

// Convert a normalized `NodeIsolationCapabilities` into a clean wire report matching v7 protocol.
export function toWireIsolationReport(capabilities: NodeIsolationCapabilities): NodeIsolationCapabilitiesReport {
  return {
    nodeId: capabilities.nodeId,
    supported: capabilities.supported,
    mechanisms: [...capabilities.mechanisms],
    modelTransportEndpoint: capabilities.modelTransportEndpoint,
    isolatedTempDir: capabilities.isolatedTempDir,
    filteredReadonlyMounts: capabilities.filteredReadonlyMounts,
    emptyHome: capabilities.emptyHome,
    envAllowlist: capabilities.envAllowlist,
    isolatedNetwork: capabilities.isolatedNetwork,
    inheritToChildren: capabilities.inheritToChildren,
    separateModelTransport: capabilities.separateModelTransport,
    noSharedNativeSession: capabilities.noSharedNativeSession,
    noPlugins: capabilities.noPlugins,
    noHostCredentials: capabilities.noHostCredentials,
    startupProbe: {
      bootId: capabilities.startupProbe.bootId,
      probedAt: capabilities.startupProbe.probedAt,
      passed: capabilities.startupProbe.passed,
      mechanism: capabilities.startupProbe.mechanism,
      checks: { ...capabilities.startupProbe.checks },
    },
    ...(capabilities.defects.length > 0 ? { defects: [...capabilities.defects] } : {}),
  };
}

export type IsolationBackendProbe = (context: {
  nodeId: string;
  bootId: string;
  probedAt: string;
  platform: NodeJS.Platform;
}) => NodeIsolationCapabilitiesReport;

export interface NodeIsolationProbeOptions {
  nodeId: string;
  platform?: NodeJS.Platform;
  readBootId?: () => string;
  now?: () => number;
  reprobeIntervalMs?: number;
  // Optional measured OS sandbox backend probe. Absent means this node has no measured OS
  // sandbox backend and honestly reports `supported: false` (`mechanism: 'none'`).
  backendProbe?: IsolationBackendProbe;
  // Optional state file path (e.g. `<identityDir>/isolation-probe.json`) to detect boot changes
  // across node client restarts and immediately discard stale proofs.
  stateFile?: string;
}

// One-shot honest isolation probe for the current boot generation.
export function probeNodeIsolation(options: {
  nodeId: string;
  platform?: NodeJS.Platform;
  bootId?: string;
  now?: () => number;
  backendProbe?: IsolationBackendProbe;
}): NodeIsolationCapabilities {
  const platform = options.platform ?? process.platform;
  const bootId = options.bootId ?? readNodeBootId(platform);
  const probedAt = new Date((options.now ?? Date.now)()).toISOString();
  if (!options.backendProbe) {
    return buildUnsupportedIsolationReport(options.nodeId, bootId, probedAt);
  }
  const raw = options.backendProbe({ nodeId: options.nodeId, bootId, probedAt, platform });
  const parsed = parseIsolationCapabilities(raw);
  // Enforce honest identity and boot binding even if a custom backend probe returned a stale value.
  if (parsed.nodeId !== options.nodeId || parsed.startupProbe.bootId !== bootId) {
    return buildUnsupportedIsolationReport(options.nodeId, bootId, probedAt);
  }
  return parsed;
}

export interface NodeIsolationProbeTracker {
  current(): NodeIsolationCapabilities;
  wireReport(): NodeIsolationCapabilitiesReport;
  forceReprobe(): NodeIsolationCapabilities;
  currentBootId(): string;
  probeCount(): number;
}

// Tracks the node's current-boot isolation probe proof. Automatically invalidates and re-probes
// whenever the observed `bootId` changes or the cached probe exceeds `reprobeIntervalMs`, and
// never reuses proof from a prior boot stored on disk.
export function createNodeIsolationProbe(options: NodeIsolationProbeOptions): NodeIsolationProbeTracker {
  const platform = options.platform ?? process.platform;
  const getBootId = options.readBootId ?? (() => readNodeBootId(platform));
  const now = options.now ?? Date.now;
  const reprobeIntervalMs = Math.max(1, options.reprobeIntervalMs ?? DEFAULT_REPROBE_INTERVAL_MS);

  let cached: NodeIsolationCapabilities | null = null;
  let cachedAtMs = -Infinity;
  let probes = 0;

  function loadPersistedForCurrentBoot(currentBoot: string, currentMs: number): NodeIsolationCapabilities | null {
    if (!options.stateFile || !existsSync(options.stateFile)) return null;
    try {
      const parsed = parseIsolationCapabilities(JSON.parse(readFileSync(options.stateFile, 'utf8')));
      if (parsed.nodeId !== options.nodeId) return null;
      if (parsed.startupProbe.bootId !== currentBoot) return null;
      const probedMs = Date.parse(parsed.startupProbe.probedAt);
      if (!Number.isFinite(probedMs) || probedMs > currentMs || currentMs - probedMs >= reprobeIntervalMs) {
        return null;
      }
      return parsed;
    } catch {
      return null;
    }
  }

  function persist(report: NodeIsolationCapabilities): void {
    if (!options.stateFile) return;
    try {
      mkdirSync(dirname(options.stateFile), { recursive: true, mode: 0o700 });
      writeFileSync(options.stateFile, `${JSON.stringify(toWireIsolationReport(report))}\n`, { mode: 0o600 });
    } catch {
      // Best-effort diagnostic persistence; never blocks polling.
    }
  }

  function runFreshProbe(bootId: string, atMs: number): NodeIsolationCapabilities {
    probes += 1;
    const fresh = probeNodeIsolation({
      nodeId: options.nodeId,
      platform,
      bootId,
      now: () => atMs,
      ...(options.backendProbe === undefined ? {} : { backendProbe: options.backendProbe }),
    });
    cached = fresh;
    cachedAtMs = atMs;
    persist(fresh);
    return fresh;
  }

  function current(): NodeIsolationCapabilities {
    const bootId = getBootId();
    const atMs = now();
    if (cached === null) {
      const persisted = loadPersistedForCurrentBoot(bootId, atMs);
      if (persisted !== null) {
        cached = persisted;
        cachedAtMs = Date.parse(persisted.startupProbe.probedAt);
        return persisted;
      }
      return runFreshProbe(bootId, atMs);
    }
    const bootChanged = cached.startupProbe.bootId !== bootId;
    const probeMs = Date.parse(cached.startupProbe.probedAt);
    const expired = !Number.isFinite(probeMs) || probeMs > atMs || atMs - cachedAtMs >= reprobeIntervalMs || atMs - probeMs >= reprobeIntervalMs;
    if (bootChanged || expired) {
      return runFreshProbe(bootId, atMs);
    }
    return cached;
  }

  return {
    current,
    wireReport: () => toWireIsolationReport(current()),
    forceReprobe: () => runFreshProbe(getBootId(), now()),
    currentBootId: () => getBootId(),
    probeCount: () => probes,
  };
}

// ----------------------------------------------------------------------------------------------
// Isolated Launch Spec verification, workspace materialization, and sandbox backend execution
// ----------------------------------------------------------------------------------------------

export interface IsolatedSpawnPlan {
  readonly command: string;
  readonly args: readonly string[];
  readonly cwd: string;
  readonly env: Readonly<Record<string, string>>;
  readonly spec: IsolatedLaunchSpec;
}

export interface IsolatedSandboxCommand {
  readonly command: string;
  readonly args: readonly string[];
  readonly cwd: string;
  readonly env: Readonly<Record<string, string>>;
}

// Contract for a real OS-level sandbox backend (`linux_namespace`, `macos_sandbox`, `container`).
// No synthetic/no-op backend is registered by default.
export interface IsolatedSandboxBackend {
  readonly mechanism: IsolationBackendMechanism;
  buildCommand(plan: IsolatedSpawnPlan): IsolatedSandboxCommand;
}

// Built-in verified OS sandbox backends. Intentionally empty until an OS sandbox backend has been
// measured and verified end-to-end against all 9 required isolation switches.
export const BUILTIN_ISOLATED_SANDBOX_BACKENDS: readonly IsolatedSandboxBackend[] = Object.freeze([]);

export function resolveSandboxBackend(
  mechanism: NodeIsolatedLaunchSpec['mechanism'],
  backends: readonly IsolatedSandboxBackend[] = BUILTIN_ISOLATED_SANDBOX_BACKENDS,
): IsolatedSandboxBackend | undefined {
  if (mechanism === 'none') return undefined;
  return backends.find((entry) => entry.mechanism === mechanism);
}

// Re-run `buildIsolatedLaunchSpec` on a wire or in-memory spec to ensure every field (paths,
// readonly mounts, command, args, env allowlist, endpoint, temp root) satisfies Wave 2A's closed
// sanitizer contract without trusting the sender blindly.
export function verifyIsolatedLaunchSpec(
  wireSpec: NodeIsolatedLaunchSpec,
  options: {
    currentBootId?: string;
    expectedNodeId?: string;
    adapterIsolation?: ExecutorIsolationCapability;
  } = {},
): IsolatedLaunchSpec {
  if (!wireSpec || typeof wireSpec !== 'object') {
    throw new IsolatedLaunchError('INVALID_SPEC', 'isolated launch spec must be an object');
  }
  if (wireSpec.emptyHome !== true
    || wireSpec.inheritIsolationToChildren !== true
    || wireSpec.pluginsDisabled !== true
    || wireSpec.sharedSessionDisabled !== true
    || wireSpec.egressPolicy !== 'model_transport_only') {
    throw new IsolatedLaunchError('INVALID_SPEC', 'isolated launch spec is missing mandatory isolation invariants');
  }
  if (!Array.isArray(wireSpec.mounts) || wireSpec.mounts.some((m) => !m || m.readonly !== true)) {
    throw new IsolatedLaunchError('INVALID_SPEC', 'every isolated mount must be explicitly read-only');
  }
  if (options.expectedNodeId !== undefined && wireSpec.nodeId !== options.expectedNodeId) {
    throw new IsolatedLaunchError('INVALID_SPEC', 'isolated launch spec nodeId does not match this node', {
      expectedNodeId: options.expectedNodeId,
    });
  }
  if (options.currentBootId !== undefined && wireSpec.bootId !== options.currentBootId) {
    throw new IsolatedLaunchError('BOOT_ID_MISMATCH', 'node boot generation changed since authorization; refusing isolated launch', {
      expectedBootId: wireSpec.bootId,
      currentBootId: options.currentBootId,
    });
  }
  {
    if (options.adapterIsolation?.supported !== true || !Array.isArray(options.adapterIsolation.mechanisms)) {
      throw new IsolatedLaunchError('ADAPTER_ISOLATION_UNSUPPORTED',
        options.adapterIsolation?.supported === false ? options.adapterIsolation.reason : '执行器未声明隔离能力');
    }
    if (wireSpec.mechanism === 'none' || !options.adapterIsolation.mechanisms.includes(wireSpec.mechanism)) {
      throw new IsolatedLaunchError(
        'ADAPTER_ISOLATION_UNSUPPORTED',
        `adapter does not declare verified support for isolation mechanism "${wireSpec.mechanism}"`,
        { mechanism: wireSpec.mechanism },
      );
    }
  }

  // Derive the isolated temp root from `spec.home` / `spec.tempDir` and rebuild through the
  // authoritative Wave 2A sanitizer so no tampered field can bypass path/env/endpoint hygiene.
  const homeDir = typeof wireSpec.home === 'string' ? wireSpec.home : '';
  const tempDir = typeof wireSpec.tempDir === 'string' ? wireSpec.tempDir : '';
  const sep = homeDir.includes('\\') ? '\\' : '/';
  const expectedHomeSuffix = `${sep}home`;
  const expectedTmpSuffix = `${sep}tmp`;
  if (!homeDir.endsWith(expectedHomeSuffix) || !tempDir.endsWith(expectedTmpSuffix)) {
    throw new IsolatedLaunchError('INVALID_SPEC', 'isolated launch spec home/tempDir layout is malformed');
  }
  const isolatedTempDir = homeDir.slice(0, -expectedHomeSuffix.length);
  if (tempDir.slice(0, -expectedTmpSuffix.length) !== isolatedTempDir) {
    throw new IsolatedLaunchError('INVALID_SPEC', 'isolated launch spec home and tempDir do not share one isolated root');
  }

  const profile: IsolatedLaunchProfile = {
    nodeId: wireSpec.nodeId,
    mechanism: wireSpec.mechanism,
    bootId: wireSpec.bootId,
    modelTransportEndpoint: wireSpec.modelTransportEndpoint,
    isolatedTempDir,
  };
  const request: IsolatedLaunchRequest = {
    workdir: wireSpec.workdir,
    mounts: wireSpec.mounts.map((mount) => ({ hostPath: mount.hostPath, sandboxPath: mount.sandboxPath })),
    command: wireSpec.command,
    args: [...wireSpec.args],
    env: { ...wireSpec.env },
  };
  let rebuilt: IsolatedLaunchSpec;
  try {
    rebuilt = buildIsolatedLaunchSpec(request, profile);
  } catch (err) {
    if (err instanceof IsolationError) {
      throw new IsolatedLaunchError('INVALID_SPEC', `isolated launch spec failed sanitizer (${err.code}): ${err.message}`, {
        isolationCode: err.code,
        detail: err.detail,
      });
    }
    throw err;
  }
  // If any env variable carried on the wire spec had to be dropped by the sanitizer, the spec was
  // tampered with or bypassed sanitization upstream — fail closed.
  if (rebuilt.envDropped.length > 0) {
    throw new IsolatedLaunchError('CREDENTIAL_ENV_LEAK', 'isolated launch spec contained non-allowlisted or credential-like environment variables', {
      droppedKeys: rebuilt.envDropped.map((d) => d.key),
    });
  }
  return rebuilt;
}

// Verify that every declared readonly host mount exists on disk and that its canonical realpath
// does not escape through a symlink into a sensitive credential/system/control directory.
export function verifyReadonlyMountsOnDisk(spec: IsolatedLaunchSpec): void {
  const profile: IsolatedLaunchProfile = {
    nodeId: spec.nodeId,
    mechanism: spec.mechanism,
    bootId: spec.bootId,
    modelTransportEndpoint: spec.modelTransportEndpoint,
    isolatedTempDir: dirname(spec.home),
  };
  for (const [index, mount] of spec.mounts.entries()) {
    let lst;
    try {
      lst = lstatSync(mount.hostPath);
    } catch {
      throw new IsolatedLaunchError('UNSAFE_MOUNT_TARGET', `readonly mount[${index}] host path does not exist`, { index });
    }
    if (lst.isSymbolicLink()) {
      throw new IsolatedLaunchError('UNSAFE_MOUNT_TARGET', `readonly mount[${index}] host path must not be a symbolic link`, { index });
    }
    let resolved: string;
    try {
      resolved = realpathSync(mount.hostPath);
    } catch {
      throw new IsolatedLaunchError('UNSAFE_MOUNT_TARGET', `readonly mount[${index}] host path could not be canonicalized`, { index });
    }
    // Re-validate the canonical realpath through `buildIsolatedLaunchSpec` so a parent symlink
    // pointing into `.ssh`, `.git`, `.tycho`, `/proc`, etc. is rejected by the exact same rules.
    try {
      buildIsolatedLaunchSpec(
        {
          workdir: mount.sandboxPath,
          mounts: [{ hostPath: resolved, sandboxPath: mount.sandboxPath }],
          command: spec.command,
          args: [],
          env: {},
        },
        profile,
      );
    } catch (err) {
      if (err instanceof IsolationError) {
        throw new IsolatedLaunchError('UNSAFE_MOUNT_TARGET', `readonly mount[${index}] canonical target is unsafe (${err.code})`, {
          index,
          isolationCode: err.code,
        });
      }
      throw err;
    }
  }
}

// Prepare an isolated empty HOME and isolated TMPDIR under the sanitized root.
// Refuses symlinks and refuses a non-empty HOME so no host dotfiles or prior session state can leak.
export function materializeIsolatedDirs(spec: IsolatedLaunchSpec): { cleanup: () => void } {
  const root = dirname(spec.home);
  mkdirSync(root, { recursive: true, mode: 0o700 });
  for (const dir of [root, spec.home, spec.tempDir]) {
    if (existsSync(dir)) {
      const st = lstatSync(dir);
      if (st.isSymbolicLink() || !st.isDirectory()) {
        throw new IsolatedLaunchError('UNSAFE_MOUNT_TARGET', 'isolated home/tmp path must be a real directory, not a symlink');
      }
    } else {
      mkdirSync(dir, { recursive: true, mode: 0o700 });
    }
  }
  const existingHomeEntries = readdirSync(spec.home);
  if (existingHomeEntries.length > 0) {
    throw new IsolatedLaunchError('NON_EMPTY_HOME', 'isolated HOME directory must be completely empty before launch', {
      entryCount: existingHomeEntries.length,
    });
  }
  return {
    cleanup: () => {
      try {
        rmSync(spec.home, { recursive: true, force: true });
      } catch { /* best-effort cleanup */ }
      try {
        rmSync(spec.tempDir, { recursive: true, force: true });
      } catch { /* best-effort cleanup */ }
    },
  };
}

// Build and double-verify the allowlisted environment passed into the sandboxed child process.
export function buildIsolatedChildEnv(
  spec: IsolatedLaunchSpec,
  platform: NodeJS.Platform = process.platform,
): Readonly<Record<string, string>> {
  const env: Record<string, string> = {
    ...spec.env,
    HOME: spec.home,
    TMPDIR: spec.tempDir,
    ...(platform === 'win32'
      ? { USERPROFILE: spec.home, TEMP: spec.tempDir, TMP: spec.tempDir }
      : {}),
  };
  assertIsolatedEnvClean(env);
  return Object.freeze(env);
}

export function assertIsolatedEnvClean(env: Readonly<Record<string, string>>): void {
  const allowlist = new Set<string>(ISOLATION_ENV_ALLOWLIST);
  for (const [key, value] of Object.entries(env)) {
    const upper = key.toUpperCase();
    if (looksLikeCredentialEnvKey(key)) {
      throw new IsolatedLaunchError('CREDENTIAL_ENV_LEAK', `credential-like env key "${key}" is forbidden in isolated execution`, { key });
    }
    if (!allowlist.has(upper) && !ALLOWED_ISOLATED_EXTRA_ENV.has(upper)) {
      throw new IsolatedLaunchError('CREDENTIAL_ENV_LEAK', `non-allowlisted env key "${key}" is forbidden in isolated execution`, { key });
    }
    if (typeof value !== 'string' || /[\u0000-\u001f\u007f]/.test(value)) {
      throw new IsolatedLaunchError('INVALID_SPEC', `isolated env key "${key}" contains invalid control characters`, { key });
    }
  }
}

export interface PrepareIsolatedLaunchOptions {
  currentBootId?: string;
  expectedNodeId?: string;
  adapterIsolation?: ExecutorIsolationCapability;
  backends?: readonly IsolatedSandboxBackend[];
  platform?: NodeJS.Platform;
  verifyMountsOnDisk?: boolean;
  materializeDirs?: boolean;
}

export interface PreparedIsolatedLaunch {
  readonly spec: IsolatedLaunchSpec;
  readonly spawn: IsolatedSandboxCommand;
  readonly cleanup: () => void;
}

// Build a complete, verified OS-sandboxed launch plan. Throws `IsolatedLaunchError` on any
// invariant defect or when no verified OS sandbox backend is available for `spec.mechanism`.
export function prepareIsolatedLaunch(
  wireSpec: NodeIsolatedLaunchSpec,
  options: PrepareIsolatedLaunchOptions = {},
): PreparedIsolatedLaunch {
  const spec = verifyIsolatedLaunchSpec(wireSpec, {
    ...(options.currentBootId === undefined ? {} : { currentBootId: options.currentBootId }),
    ...(options.expectedNodeId === undefined ? {} : { expectedNodeId: options.expectedNodeId }),
    ...(options.adapterIsolation === undefined ? {} : { adapterIsolation: options.adapterIsolation }),
  });

  const backend = resolveSandboxBackend(spec.mechanism, options.backends);
  if (!backend) {
    throw new IsolatedLaunchError(
      'UNSUPPORTED_SANDBOX_BACKEND',
      `no measured OS sandbox backend is available for mechanism "${spec.mechanism}"; refusing to fall back to an unisolated native process`,
      { mechanism: spec.mechanism },
    );
  }

  if (options.verifyMountsOnDisk !== false) {
    verifyReadonlyMountsOnDisk(spec);
  }

  const dirs = options.materializeDirs !== false
    ? materializeIsolatedDirs(spec)
    : { cleanup: () => {} };

  try {
    const env = buildIsolatedChildEnv(spec, options.platform ?? process.platform);
    const wrapped = backend.buildCommand({
      command: spec.command,
      args: spec.args,
      cwd: spec.workdir,
      env,
      spec,
    });
    if (!wrapped || typeof wrapped.command !== 'string' || wrapped.command.trim() === '' || !Array.isArray(wrapped.args)) {
      throw new IsolatedLaunchError('INVALID_SPEC', 'sandbox backend returned a malformed command');
    }
    // Re-verify the wrapped env so a buggy sandbox backend cannot accidentally inherit `process.env`.
    assertIsolatedEnvClean(wrapped.env);
    return {
      spec,
      spawn: Object.freeze({
        command: wrapped.command,
        args: Object.freeze([...wrapped.args]),
        cwd: wrapped.cwd,
        env: Object.freeze({ ...wrapped.env }),
      }),
      cleanup: dirs.cleanup,
    };
  } catch (err) {
    dirs.cleanup();
    throw err;
  }
}

export interface LaunchIsolatedProcessOptions extends PrepareIsolatedLaunchOptions {
  stdio?: StdioOptions;
  detached?: boolean;
}

// Start a child process strictly through a verified OS sandbox backend.
// Never falls back to launching `spec.command` directly on the host.
export function launchIsolatedProcess(
  wireSpec: NodeIsolatedLaunchSpec,
  options: LaunchIsolatedProcessOptions = {},
): { child: ChildProcess; spec: IsolatedLaunchSpec; spawn: IsolatedSandboxCommand; cleanup: () => void } {
  const prepared = prepareIsolatedLaunch(wireSpec, options);
  try {
    const child = spawn(prepared.spawn.command, [...prepared.spawn.args], {
      cwd: prepared.spawn.cwd,
      env: prepared.spawn.env,
      stdio: options.stdio ?? ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
      ...(options.detached === undefined ? {} : { detached: options.detached }),
    });
    return { child, spec: prepared.spec, spawn: prepared.spawn, cleanup: prepared.cleanup };
  } catch (err) {
    prepared.cleanup();
    throw err;
  }
}
