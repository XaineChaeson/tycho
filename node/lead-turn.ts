// Node-side supervised single-turn executor manager for machine-hosted Domain Leads.
// Each turn runs one bounded turn of Claude / Codex / Gemini locally on the node (gaining direct
// intranet/cluster visibility), with its Tycho MCP orchestration tools proxied back to Host over
// the turn's ephemeral bearer token (`POST /api/node/lead-tools/{list,call}`).
import { rootSpawnOptions } from '../service/processes.ts';
import { stopProbeTree } from './hostprocess.ts';
import { hardQuotaResult } from '../shared/provider-quota.ts';
import { spawn } from 'node:child_process';
import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { chmodSync, closeSync, fchmodSync, mkdirSync, openSync, statSync, writeFileSync } from 'node:fs';
import { lstat, opendir, rm } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { ADAPTERS, executorIsolationCapability, requireLeadAccess, routerSteerCapability, registeredAdapter } from '../adapters/access.ts';
import { leadHomePrefix } from '../adapters/lead-launch.ts';
import { INCOMPLETE_REPLY, leadContextSize as contextSizeOf, leadTurnUsage as turnUsage, leadUserLine as userLine } from '../adapters/lead-stream.ts';
import { modelFields, type RouterModel } from '../shared/router-model.ts';
import { addUsage } from '../adapters/usage.ts';
import type { ExecutorIsolationCapability, Tier, Usage } from '../adapters/types.ts';
import { ROUTER_RECEIPT } from '../shared/trajectory.ts';
import { createNodeTurnProcessBuffer, type NodeTurnProcessBuffer } from '../shared/lead-process.ts';
import { hider } from '../runner/redact.ts';
import {
  checkLeadRouteLaunchPolicy, checkNodeLeadRouteCommand, LEAD_ROUTE_MAX_BYTES, LEAD_ROUTE_MAX_DEPTH,
  LeadRouteError, leadRouteErrorMessage, parseStrictJson, requiresLeadRouteV1, sameLeadRouteStamp,
  verifyLeadRouteProjection, type LeadRoute, type LeadRouteNodeCommandDecision, type LeadRouteStamp,
} from '../shared/lead-route.ts';
import type {
  LeadTurnSteerOutcome, NodeLeadTurnCredentialAnswer, NodeLeadTurnErrorKind, NodeLeadTurnOutputResult,
  NodeLeadTurnStart, NodeLeadTurnStartResult, NodeLeadTurnStatusResult, NodeLeadTurnSteerResult,
  NodeLeadTurnSteerSettlement,
} from '../shared/node-protocol.ts';
import { ENV_NAME, NODE_LEAD_TOOLS_PREFIX, routerInterruptLine } from '../shared/node-protocol.ts';
import { boundedNodeText } from './client-transport.ts';
import { launchOf } from './launch.ts';
import { prepareIsolatedLaunch, readNodeBootId, type IsolatedSandboxBackend } from './isolated-launch.ts';

const TOOLS_PROXY_PATH = fileURLToPath(new URL('../service/tools-proxy.ts', import.meta.url));
const FINISHED_KEEP_MS = 10 * 60_000, MANAGED_HOME_TTL_MS = 7 * 24 * 60 * 60 * 1000, MANAGED_HOME_SWEEP_MS = 60 * 60_000;
const MAX_FINISHED_TURNS = 64, STDERR_TAIL = 2000, FORCE_STOP_MS = 5_000;
const CREDENTIAL_RESPONSE_MAX_BYTES = LEAD_ROUTE_MAX_BYTES + 64 * 1024;


interface ExecutableFingerprint { readonly dev: number; readonly ino: number; readonly size: number; readonly mtimeMs: number; }
function executableFingerprint(path: string): ExecutableFingerprint | null {
  try {
    const s = statSync(path);
    return s.isFile() ? { dev: s.dev, ino: s.ino, size: s.size, mtimeMs: s.mtimeMs } : null;
  } catch { return null; }
}
const sameFingerprint = (a: ExecutableFingerprint | null, b: ExecutableFingerprint): boolean =>
  a !== null && a.dev === b.dev && a.ino === b.ino && a.size === b.size && a.mtimeMs === b.mtimeMs;

export interface PreparedLeadStart {
  readonly mode: LeadRouteNodeCommandDecision;
  readonly lead: ReturnType<typeof leadForCommand>;
  readonly env?: NodeJS.ProcessEnv;
  readonly argv?: string[];
  readonly commandPath?: string;
  readonly entry?: string;
  readonly fingerprint?: ExecutableFingerprint;
}

function validateLeadStartCommand(command: NodeLeadTurnStart, supported: boolean):
  { ok: true; lead: ReturnType<typeof leadForCommand>; mode: LeadRouteNodeCommandDecision } | { ok: false; error: string } {
  let lead: ReturnType<typeof leadForCommand>;
  try { lead = leadForCommand(command, supported); }
  catch (err) { return { ok: false, error: '不支持的负责人执行器：' + String(err) }; }
  const adapter = registeredAdapter(command.executor);
  if (!adapter) return { ok: false, error: '不支持的负责人执行器' };
  const requiresV1 = requiresLeadRouteV1(adapter);
  if (command.lead_route === null || (!requiresV1 && Object.hasOwn(command, 'lead_route') && command.lead_route !== undefined)) {
    return { ok: false, error: leadRouteErrorMessage(requiresV1 ? 'route_required' : 'route_unexpected') };
  }
  const cmdCheck = checkNodeLeadRouteCommand({
    requiresRouteV1: requiresV1, commandExecutor: command.executor,
    commandLeadRoute: command.lead_route, commandTierText: command.tier_text,
  });
  if (!cmdCheck.ok) return { ok: false, error: cmdCheck.message };
  if (cmdCheck.value.mode === 'v1') {
    if (['baseUrl', 'base_url', 'provider', 'route'].some(key => Object.hasOwn(command, key))) {
      return { ok: false, error: leadRouteErrorMessage('ambiguous_route_source') };
    }
    if (command.isolated_launch !== undefined || (command.execution_decision !== undefined && command.execution_decision !== 'standard_trusted')) {
      return { ok: false, error: '托管线路 v1 仅允许受信来源执行' };
    }
    if (typeof command.turn_id !== 'string' || !command.turn_id || typeof command.project_id !== 'string' || !command.project_id
      || (command.lead_id !== null && typeof command.lead_id !== 'string') || typeof command.marker !== 'string' || !command.marker) {
      return { ok: false, error: leadRouteErrorMessage('invalid_structure') };
    }
    if (!adapter.checkRouterTier || adapter.checkRouterTier({ kind: 'content', text: cmdCheck.value.tierText })) {
      return { ok: false, error: leadRouteErrorMessage('tier_mismatch') };
    }
    const envVar = lead.credentialEnvVar?.();
    if (!envVar || !ENV_NAME.test(envVar)) return { ok: false, error: '执行器未声明有效的凭据环境变量' };
  }
  return { ok: true, lead, mode: cmdCheck.value };
}

export async function fetchLeadTurnCredential(opts: {
  base: string; token: string; turnId: string; mode: LeadRouteNodeCommandDecision;
  timeoutMs: number; signal?: AbortSignal; fetch?: typeof globalThis.fetch;
}): Promise<{ ok: true; raw: string } | { ok: false; error: string }> {
  const doFetch = opts.fetch ?? globalThis.fetch;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(new Error(`请求超过 ${opts.timeoutMs} 毫秒没有回答`)), opts.timeoutMs);
  timer.unref?.();
  const signal = opts.signal ? AbortSignal.any([ctrl.signal, opts.signal]) : ctrl.signal;
  const body = opts.mode.mode === 'v1' ? JSON.stringify({ lead_route: opts.mode.stamp, tier_text: opts.mode.tierText }) : '{}';
  try {
    const response = await doFetch(`${opts.base}/api/node/lead-turns/${encodeURIComponent(opts.turnId)}/credential`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${opts.token}` }, body, signal, redirect: 'error',
    });
    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      return { ok: false, error: `主机回答 ${response.status}` };
    }
    return { ok: true, raw: await boundedNodeText(response, CREDENTIAL_RESPONSE_MAX_BYTES) };
  } catch (err) {
    return { ok: false, error: err instanceof LeadRouteError ? err.message : '未能领取负责人登录凭据' };
  } finally { clearTimeout(timer); }
}

function verifyLeadTurnCredentialObject(
  secrets: NodeLeadTurnCredentialAnswer, command: NodeLeadTurnStart, prepared: PreparedLeadStart,
): { ok: true; secrets: NodeLeadTurnCredentialAnswer; route?: LeadRoute } | { ok: false; error: string } {
  if (typeof secrets.tools_token !== 'string' || secrets.tools_token === '') return { ok: false, error: '主机未返回分管回合的临时编排令牌' };
  const isV1 = prepared.mode.mode === 'v1';
  const rawRec = secrets as unknown as Record<string, unknown>;
  for (const key of ['credential_env', 'credential_value', 'base_url', 'provider'] as const) {
    if (Object.hasOwn(rawRec, key) && rawRec[key] !== undefined && typeof rawRec[key] !== 'string') {
      return { ok: false, error: leadRouteErrorMessage(isV1 && (key === 'base_url' || key === 'provider') ? 'ambiguous_route_source' : 'invalid_structure') };
    }
  }
  if (Object.hasOwn(rawRec, 'lead_route') && rawRec.lead_route === null) {
    return { ok: false, error: leadRouteErrorMessage(isV1 ? 'route_required' : 'route_unexpected') };
  }
  if (isV1 && Object.keys(rawRec).some(key => !['tools_token', 'credential_env', 'credential_value', 'lead_route'].includes(key))) {
    return { ok: false, error: leadRouteErrorMessage('ambiguous_route_source') };
  }
  const policy = checkLeadRouteLaunchPolicy({
    requiresRouteV1: isV1, route: secrets.lead_route,
    expectedStamp: isV1 ? prepared.mode.stamp : undefined, expectedExecutor: command.executor,
    expectedLoginId: isV1 ? prepared.mode.stamp.login_id : undefined,
    legacyBaseUrl: secrets.base_url, legacyProvider: secrets.provider,
  });
  if (!policy.ok) return { ok: false, error: policy.message };
  const expectedEnv = prepared.lead.credentialEnvVar?.();
  if (policy.value.mode === 'v1') {
    if (!expectedEnv || !ENV_NAME.test(expectedEnv) || secrets.credential_env !== expectedEnv
      || typeof secrets.credential_value !== 'string' || secrets.credential_value.length === 0) {
      return { ok: false, error: '负责人登录凭据与执行器不符' };
    }
    const adapter = registeredAdapter(command.executor);
    if (!adapter?.provider?.leadRouteV1) return { ok: false, error: leadRouteErrorMessage('route_unexpected') };
    const tier: Tier = { kind: 'content', text: (prepared.mode as Extract<LeadRouteNodeCommandDecision, { mode: 'v1' }>).tierText };
    if (adapter.checkRouterTier?.(tier)) return { ok: false, error: leadRouteErrorMessage('tier_mismatch') };
    const checked = adapter.provider.check(policy.value.route.provider);
    if ('problem' in checked) return { ok: false, error: leadRouteErrorMessage('provider_mismatch') };
    if (adapter.provider.tierProblem(checked.provider, tier)) return { ok: false, error: leadRouteErrorMessage('tier_mismatch') };
    let reprojected: unknown;
    try { reprojected = adapter.provider.leadRouteV1(checked.provider, tier); }
    catch (err) { return { ok: false, error: err instanceof LeadRouteError ? err.message : leadRouteErrorMessage('provider_mismatch') }; }
    const exact = verifyLeadRouteProjection(policy.value.route, reprojected, {
      expectedStamp: (prepared.mode as Extract<LeadRouteNodeCommandDecision, { mode: 'v1' }>).stamp,
      expectedExecutor: command.executor,
      expectedLoginId: (prepared.mode as Extract<LeadRouteNodeCommandDecision, { mode: 'v1' }>).stamp.login_id,
    });
    if (!exact.ok) return { ok: false, error: exact.message };
    return {
      ok: true, route: exact.value,
      secrets: { tools_token: secrets.tools_token, credential_env: secrets.credential_env, credential_value: secrets.credential_value, lead_route: exact.value },
    };
  }
  if (secrets.credential_env !== undefined && secrets.credential_env !== expectedEnv) return { ok: false, error: '负责人登录凭据与执行器不符' };
  return { ok: true, secrets };
}

export function verifyLeadTurnCredentialRaw(
  raw: string, command: NodeLeadTurnStart, prepared: PreparedLeadStart,
): { ok: true; secrets: NodeLeadTurnCredentialAnswer; route?: LeadRoute } | { ok: false; error: string } {
  const parsed = parseStrictJson(raw, { maxBytes: CREDENTIAL_RESPONSE_MAX_BYTES, maxDepth: LEAD_ROUTE_MAX_DEPTH + 2 });
  if (!parsed.ok) return { ok: false, error: parsed.message };
  if (parsed.value === null || typeof parsed.value !== 'object' || Array.isArray(parsed.value)) {
    return { ok: false, error: leadRouteErrorMessage('invalid_structure') };
  }
  return verifyLeadTurnCredentialObject(parsed.value as NodeLeadTurnCredentialAnswer, command, prepared);
}

function safeMarkerSegment(marker: string): string {
  const cleaned = marker.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 64);
  return cleaned || 'default';
}

export interface LeadTurnRunnerHooks {
  onDraft(text: string): void;
  onSessionRef(ref: string): void;
  onContextTokens(tokens: number): void;
  // What the turn used so far, as the executor reported it: added up, one entry per model, the
  // same way a Worker's round is read (docs/design/usage.md §1). A runner that reports none
  // leaves the turn with none, and nothing is invented for it.
  onUsage?(usage: readonly Usage[]): void;
  onSteerReady?(handler: (text: string) => Promise<boolean> | boolean): void;
}

export type CustomLeadTurnRunner = (
  command: NodeLeadTurnStart,
  secrets: NodeLeadTurnCredentialAnswer,
  signal: AbortSignal,
  hooks: LeadTurnRunnerHooks,
) => Promise<{ ok: boolean; final_text?: string; session_ref?: string | null; context_tokens?: number | null; error?: string }>;

interface PendingSteerWait { resolve(res: NodeLeadTurnSteerResult): void; timer: ReturnType<typeof setTimeout>; }
interface NodeSteerRecord { requestId: string; status: 'pending' | 'accepted' | 'rejected'; reason?: string; wait?: PendingSteerWait; }
interface ManagedTurn {
  turnId: string; projectId: string; leadId: string | null; attemptSeq?: number;
  localAccess: 'readonly' | 'controller'; executionDecision?: NodeLeadTurnStart['execution_decision'];
  routeStamp?: LeadRouteStamp; tierText?: string; marker: string; executor: string; executorVersion: string | null;
  state: 'running' | 'completed' | 'failed' | 'interrupted'; started: boolean; phasedReply: boolean; draft: string; finalText: string;
  sessionRef: string | null; contextTokens: number | null; confirmed?: RouterModel;
  initSeen: boolean; resumed: boolean; exitCode: number | null; exitObserved?: true; resultUnknown?: true;
  confirmedReceipts: Set<string>; assistantUsageSeen: boolean; usage: Usage[]; redact: (text: string) => string;
  error?: string; errorKind?: NodeLeadTurnErrorKind | 'quota'; toolActivity?: boolean;
  pid: number | null; finishedAt?: number; abort: AbortController; child?: ChildProcessWithoutNullStreams;
  timeout?: ReturnType<typeof setTimeout>; forceStop?: ReturnType<typeof setTimeout>; forceStopProof?: Promise<boolean>;
  stopping?: { state: 'failed' | 'interrupted'; error: string }; cleanupPaths: string[]; cleanupFns: (() => void)[];
  steerRecords: Map<string, NodeSteerRecord>; customSteer?: (text: string) => Promise<boolean> | boolean;
  processBuffer: NodeTurnProcessBuffer;
}

function writeOwnerOnlyJson(path: string, value: unknown): void {
  const fd = openSync(path, 'w', 0o600);
  try {
    try { fchmodSync(fd, 0o600); } catch { /* Windows ignores POSIX mode */ }
    writeFileSync(fd, JSON.stringify(value));
  } finally {
    closeSync(fd);
  }
}

export interface LeadTurnManagerOptions {
  dataDir: string;
  origin: string;
  lookupEnv: () => Promise<NodeJS.ProcessEnv>;
  exclude?: readonly string[];
  log?: (line: string) => void;
  customRunner?: CustomLeadTurnRunner;
  steerTimeoutMs?: number;
  isolationBootId?: () => string;
  isolationBackends?: readonly IsolatedSandboxBackend[];
  adapterIsolationFor?: (executor: string) => ExecutorIsolationCapability | undefined;
}

export function leadForCommand(command: NodeLeadTurnStart, supported: boolean) {
  if (!supported) throw new Error('ACCESS_MODE_UNSUPPORTED：节点不支持托管负责人');
  const access = command.local_access ?? 'readonly';
  if (access === 'controller' && (command.isolated_launch !== undefined ||
      (command.execution_decision !== undefined && command.execution_decision !== 'standard_trusted'))) {
    throw new Error('ACCESS_MODE_UNSUPPORTED：外部回合只允许只读权限');
  }
  return requireLeadAccess(command.executor, access, supported);
}

export function createLeadTurnManager(options: LeadTurnManagerOptions) {
  const log = options.log ?? ((line: string) => console.error(line));
  const baseOrigin = options.origin.replace(/\/+$/, '');
  const turnsDir = join(options.dataDir, 'lead-turns');
  const emptyDir = join(turnsDir, 'empty');
  const turns = new Map<string, ManagedTurn>();
  const removingHomes = new Map<string, Promise<void>>();
  let sweeping: Promise<void> | undefined;
  let nextSweep = 0;

  function evictFinished(): void {
    const cutoff = Date.now() - FINISHED_KEEP_MS;
    const ended: ManagedTurn[] = [];
    for (const turn of turns.values()) {
      if (turn.state === 'running') continue;
      if ((turn.finishedAt ?? 0) < cutoff) turns.delete(turn.turnId);
      else ended.push(turn);
    }
    if (ended.length > MAX_FINISHED_TURNS) {
      ended.sort((a, b) => (a.finishedAt ?? 0) - (b.finishedAt ?? 0));
      for (const old of ended.slice(0, ended.length - MAX_FINISHED_TURNS)) turns.delete(old.turnId);
    }
  }

  function maintain(): void {
    const at = performance.now();
    if (sweeping || at < nextSweep) return;
    nextSweep = at + MANAGED_HOME_SWEEP_MS;
    const started = Date.now();
    evictFinished();
    sweeping = (async () => {
      const prefixes = Object.values(ADAPTERS).flatMap(a => leadHomePrefix(a.lead) ?? []);
      for await (const entry of await opendir(turnsDir)) {
        const prefix = prefixes.find(name => entry.name.startsWith(name));
        const marker = prefix && entry.name.slice(prefix.length);
        if (!entry.isDirectory() || !marker) continue;
        const full = join(turnsDir, entry.name);
        const stat = await lstat(full).catch(() => undefined);
        if (!stat?.isDirectory() || started - stat.mtimeMs <= MANAGED_HOME_TTL_MS) continue;
        if ([...turns.values()].some((turn) => turn.state === 'running' && safeMarkerSegment(turn.marker) === marker)) continue;
        // A new turn registers before waiting here. The check above and the registration
        // of this deletion are adjacent, so no turn can open its home during removal.
        const removal = rm(full, { recursive: true, force: true }).catch(() => {});
        removingHomes.set(marker, removal);
        await removal;
        removingHomes.delete(marker);
      }
    })().catch(() => { /* The directory may not exist yet. */ }).finally(() => {
      sweeping = undefined;
      log(`${new Date().toISOString()} lead_turn phase=home_inventory elapsed_ms=${Math.round(performance.now() - at)}`);
    });
  }

  function cleanup(turn: ManagedTurn): void {
    clearTimeout(turn.forceStop);
    if (turn.timeout) {
      clearTimeout(turn.timeout);
      turn.timeout = undefined;
    }
    for (const record of turn.steerRecords.values()) {
      if (record.wait) {
        const wait = record.wait;
        record.wait = undefined;
        clearTimeout(wait.timer);
        wait.resolve({
          steered: false,
          turn_id: turn.turnId,
          request_id: record.requestId,
          outcome: record.status === 'rejected' ? 'rejected' : 'unknown',
          reason: record.reason ?? 'ended',
        });
      }
    }
    turn.customSteer = undefined;
    for (const path of turn.cleanupPaths) {
      void rm(path, { force: true }).catch(() => {});
    }
    turn.cleanupPaths = [];
    for (const fn of turn.cleanupFns) {
      try { fn(); } catch { /* best-effort cleanup */ }
    }
    turn.cleanupFns = [];
  }

  function finishTurn(
    turn: ManagedTurn,
    state: 'completed' | 'failed' | 'interrupted',
    details: { finalText?: string; error?: string; exitCode?: number | null } = {},
  ): void {
    if (turn.state !== 'running') return;
    turn.state = state;
    if (details.finalText !== undefined) turn.finalText = details.finalText;
    if (details.error !== undefined) turn.error = turn.redact(details.error);
    if (details.exitCode !== undefined) turn.exitCode = details.exitCode;
    turn.finishedAt = Date.now();
    cleanup(turn);
    evictFinished();
  }

  function requestStop(turn: ManagedTurn, state: 'failed' | 'interrupted', error: string): void {
    if (turn.state !== 'running' || turn.stopping) return;
    turn.stopping = { state, error };
    turn.abort.abort(new Error(error));
    const child = turn.child;
    const pid = child?.pid;
    if (!child || pid === undefined || child.exitCode !== null || child.signalCode !== null) return;
    if (child.stdin.writable) child.stdin.write(routerInterruptLine(`cancel-${turn.turnId}`));
    turn.forceStop = setTimeout(() => {
      if (child.exitCode === null && child.signalCode === null) {
        turn.forceStopProof = stopProbeTree(pid, process.platform);
      }
    }, FORCE_STOP_MS);
    turn.forceStop.unref();
  }

  function resolveCwd(requested?: string): string {
    mkdirSync(emptyDir, { recursive: true });
    if (!requested) return emptyDir;
    try {
      if (statSync(requested).isDirectory()) return requested;
    } catch {
      // Fall back cleanly to empty dir if configured folder is absent on this node.
    }
    return emptyDir;
  }

  function checkReplay(command: NodeLeadTurnStart, mode: LeadRouteNodeCommandDecision): { match: true; existing: ManagedTurn } | { match: false } | null {
    const existing = turns.get(command.turn_id);
    if (!existing) return null;
    const sameStamp = (existing.routeStamp === undefined && mode.mode === 'legacy')
      || (existing.routeStamp !== undefined && mode.mode === 'v1' && sameLeadRouteStamp(existing.routeStamp, mode.stamp));
    const sameTier = mode.mode === 'legacy' ? existing.tierText === command.tier_text : existing.tierText === mode.tierText;
    const ok = existing.marker === command.marker && existing.executor === command.executor
      && existing.projectId === command.project_id && existing.leadId === command.lead_id
      && existing.attemptSeq === command.attempt_seq && existing.localAccess === (command.local_access ?? 'readonly')
      && existing.executionDecision === command.execution_decision && sameStamp && sameTier;
    return ok ? { match: true, existing } : { match: false };
  }

  async function prepareStart(
    command: NodeLeadTurnStart, supported: boolean, signal?: AbortSignal,
  ): Promise<
    | { kind: 'ready'; prepared: PreparedLeadStart }
    | { kind: 'replay'; result: NodeLeadTurnStartResult }
    | { kind: 'refuse'; phase: 'launch' | 'executor' | 'credential'; error: string }
  > {
    maintain();
    const validated = validateLeadStartCommand(command, supported);
    if (!validated.ok) return { kind: 'refuse', phase: 'executor', error: validated.error };
    const replay = checkReplay(command, validated.mode);
    if (replay) {
      return replay.match
        ? { kind: 'replay', result: replay.existing.started ? { started: true, turn_id: command.turn_id, pid: replay.existing.pid } : { started: false, turn_id: command.turn_id, pid: null, error: replay.existing.error ?? '托管回合启动失败' } }
        : { kind: 'refuse', phase: 'executor', error: '托管回合身份不符' };
    }
    const requiresIsolation = command.execution_decision === 'isolated_native_readonly' || command.isolated_launch !== undefined;
    if (validated.mode.mode === 'v1' && options.customRunner) return { kind: 'refuse', phase: 'executor', error: leadRouteErrorMessage('invalid_structure') };
    if (options.customRunner || requiresIsolation) {
      return { kind: 'ready', prepared: { mode: validated.mode, lead: validated.lead } };
    }
    const env = await options.lookupEnv();
    if (signal?.aborted) return { kind: 'refuse', phase: 'launch', error: '托管回合已停止' };
    const access = command.local_access ?? 'readonly';
    try {
      if (requireLeadAccess(command.executor, access, supported) !== validated.lead) return { kind: 'refuse', phase: 'executor', error: '负责人执行器已变化' };
    } catch (err) { return { kind: 'refuse', phase: 'executor', error: String(err) }; }
    const adapter = registeredAdapter(command.executor)!;
    let found;
    try { found = launchOf(validated.lead.locateCommand(), env, process.platform, { places: adapter.installs, ...(options.exclude ? { exclude: [...options.exclude] } : {}) }); }
    catch (err) { return { kind: 'refuse', phase: 'executor', error: err instanceof Error ? err.message : String(err) }; }
    if (found.verbatim || (validated.mode.mode === 'v1' && validated.lead.verifyInstallation?.([found.command, ...found.args]) !== true))
      return { kind: 'refuse', phase: 'executor', error: '无法确认执行器安装来源' };
    const entry = found.found ?? found.command;
    const fingerprint = executableFingerprint(entry);
    if (!fingerprint) return { kind: 'refuse', phase: 'executor', error: '无法核实执行器入口' };
    return {
      kind: 'ready',
      prepared: { mode: validated.mode, lead: validated.lead, env, argv: [found.command, ...found.args], commandPath: found.command, entry, fingerprint },
    };
  }

  async function start(
    command: NodeLeadTurnStart,
    secrets: NodeLeadTurnCredentialAnswer,
    prepared?: PreparedLeadStart,
  ): Promise<NodeLeadTurnStartResult> {
    maintain();
    const executor = command.executor;
    const access = command.local_access ?? 'readonly';
    const refuse = (error: string) => ({ started: false, turn_id: command.turn_id, pid: null, error });
    const requiresIsolation = command.execution_decision === 'isolated_native_readonly' || command.isolated_launch !== undefined;
    let activePrepared = prepared;
    if (!activePrepared) {
      const validated = validateLeadStartCommand(command, true);
      if (!validated.ok) return refuse(validated.error);
      if (validated.mode.mode === 'v1') {
        const result = await prepareStart(command, true);
        if (result.kind !== 'ready') return result.kind === 'replay' ? result.result : refuse(result.error);
        activePrepared = result.prepared;
      } else activePrepared = { mode: validated.mode, lead: validated.lead };
    }
    if (activePrepared.mode.mode === 'v1' && (!sameLeadRouteStamp(command.lead_route, activePrepared.mode.stamp)
      || command.tier_text !== activePrepared.mode.tierText)) return refuse(leadRouteErrorMessage('stamp_mismatch'));
    const lead = activePrepared.lead;
    const replay = checkReplay(command, activePrepared.mode);
    if (replay) {
      if (!replay.match) return refuse('托管回合身份不符');
      return replay.existing.started ? { started: true, turn_id: command.turn_id, pid: replay.existing.pid } : refuse(replay.existing.error ?? '托管回合启动失败');
    }
    const credCheck = verifyLeadTurnCredentialObject(secrets, command, activePrepared);
    if (!credCheck.ok) return refuse(credCheck.error);
    const verifiedSecrets = credCheck.secrets;
    const verifiedRoute = credCheck.route;
    const abort = new AbortController();
    const redact = hider([verifiedSecrets.credential_value, verifiedSecrets.tools_token], '[REDACTED]');
    const turn: ManagedTurn = {
      turnId: command.turn_id, projectId: command.project_id, leadId: command.lead_id,
      ...(command.attempt_seq === undefined ? {} : { attemptSeq: command.attempt_seq }),
      localAccess: access, executionDecision: command.execution_decision,
      ...(activePrepared.mode.mode === 'v1' ? { routeStamp: activePrepared.mode.stamp, tierText: activePrepared.mode.tierText }
        : command.tier_text === undefined ? {} : { tierText: command.tier_text }),
      marker: command.marker, executor,
      executorVersion: typeof command.executor_version === 'string' && command.executor_version.trim() !== '' ? command.executor_version.trim() : null,
      state: 'running', started: false, phasedReply: lead.replyMode === 'phased', draft: '', finalText: '', sessionRef: command.session_ref ?? null, contextTokens: null,
      initSeen: false, resumed: Boolean(command.session_ref), exitCode: null, confirmedReceipts: new Set(),
      assistantUsageSeen: false, usage: [], redact, pid: null, abort, cleanupPaths: [], cleanupFns: [],
      steerRecords: new Map(), processBuffer: createNodeTurnProcessBuffer({ hide: redact }),
    };
    turns.set(command.turn_id, turn);

    if (requiresIsolation) {
      if (!command.isolated_launch) {
        const error = '外部隔离分管回合缺少 isolated_launch 启动规格，已拒绝启动普通进程';
        finishTurn(turn, 'failed', { error });
        return { started: false, turn_id: command.turn_id, pid: null, error };
      }
      if (verifiedSecrets.credential_value !== undefined && verifiedSecrets.credential_value !== '') {
        const error = '外部隔离分管回合禁止携带宿主账号凭据，已拒绝启动';
        finishTurn(turn, 'failed', { error });
        return { started: false, turn_id: command.turn_id, pid: null, error };
      }
    }

    const timeoutMs = Math.max(10_000, Number.isFinite(command.timeout_ms) ? command.timeout_ms : 15 * 60_000);
    turn.timeout = setTimeout(() => requestStop(turn, 'failed',
      `分管负责人托管回合超过 ${Math.round(timeoutMs / 1000)} 秒，结果待核实`), timeoutMs);
    turn.timeout.unref?.();

    if (options.customRunner) {
      let effectiveCwd = command.execution_decision === 'host_typed_query_only' ? resolveCwd(undefined) : command.cwd;
      if (requiresIsolation && command.isolated_launch) {
        try {
          const preparedIso = prepareIsolatedLaunch(command.isolated_launch, {
            currentBootId: options.isolationBootId?.() ?? readNodeBootId(),
            adapterIsolation: options.adapterIsolationFor ? options.adapterIsolationFor(executor) : executorIsolationCapability(executor),
            ...(options.isolationBackends === undefined ? {} : { backends: options.isolationBackends }),
          });
          turn.cleanupFns.push(preparedIso.cleanup);
          effectiveCwd = preparedIso.spawn.cwd;
        } catch (err) {
          const message = redact(err instanceof Error ? err.message : String(err));
          finishTurn(turn, 'failed', { error: message });
          return { started: false, turn_id: command.turn_id, pid: null, error: message };
        }
      }
      const effectiveCommand: NodeLeadTurnStart = { ...command, ...(effectiveCwd === undefined ? {} : { cwd: effectiveCwd }) };
      void options.customRunner(effectiveCommand, verifiedSecrets, abort.signal, {
        onDraft: (text) => { turn.draft = text; },
        onSessionRef: (ref) => { turn.sessionRef = ref; },
        onContextTokens: (tokens) => { turn.contextTokens = tokens; },
        onUsage: (usage) => { turn.usage = addUsage(turn.usage, usage); },
        onSteerReady: (handler) => { turn.customSteer = handler; },
      }).then((outcome) => {
        if (turn.stopping) { finishTurn(turn, turn.stopping.state, turn.stopping); return; }
        if (outcome.session_ref !== undefined) turn.sessionRef = outcome.session_ref;
        if (outcome.context_tokens !== undefined) turn.contextTokens = outcome.context_tokens;
        if (outcome.ok && turn.phasedReply && !outcome.final_text?.trim()) {
          turn.resultUnknown = true;
          finishTurn(turn, 'failed', { error: INCOMPLETE_REPLY });
        } else if (outcome.ok) {
          finishTurn(turn, 'completed', { finalText: outcome.final_text ?? turn.draft });
        } else {
          finishTurn(turn, 'failed', { error: outcome.error ?? '分管托管回合执行失败' });
        }
      }).catch((err: unknown) => {
        finishTurn(turn, turn.stopping?.state ?? 'failed', { error: turn.stopping?.error ?? (err instanceof Error ? err.message : String(err)) });
      });
      turn.started = true;
      return { started: true, turn_id: command.turn_id, pid: null };
    }

    try {
      mkdirSync(turnsDir, { recursive: true });
      const cwd = command.execution_decision === 'host_typed_query_only' ? resolveCwd(undefined) : resolveCwd(command.cwd);
      const env = activePrepared.env ?? await options.lookupEnv();
      abort.signal.throwIfAborted();
      if (requireLeadAccess(executor, access, true) !== lead) throw new Error('负责人执行器已变化');
      let spawnCmd: string, spawnArgs: string[], spawnEnv: NodeJS.ProcessEnv, spawnCwd = cwd;

      if (requiresIsolation && command.isolated_launch) {
        // Strictly launch through the verified isolated launcher; never fall back to an ordinary process.
        const preparedIso = prepareIsolatedLaunch(command.isolated_launch, {
          currentBootId: options.isolationBootId?.() ?? readNodeBootId(),
          adapterIsolation: options.adapterIsolationFor ? options.adapterIsolationFor(executor) : executorIsolationCapability(executor),
          ...(options.isolationBackends === undefined ? {} : { backends: options.isolationBackends }),
        });
        turn.cleanupFns.push(preparedIso.cleanup);
        spawnCmd = preparedIso.spawn.command;
        spawnArgs = [...preparedIso.spawn.args];
        spawnEnv = { ...preparedIso.spawn.env };
        spawnCwd = preparedIso.spawn.cwd;
      } else {
        const mcpConfigPath = join(turnsDir, `mcp-${command.turn_id}.json`);
        const tierFilePath = join(turnsDir, `tier-${command.turn_id}.json`);
        // Native sessions survive across turns under the context marker.
        const marker = safeMarkerSegment(command.marker);
        await removingHomes.get(marker);
        abort.signal.throwIfAborted();
        if (requireLeadAccess(executor, access, true) !== lead) throw new Error('负责人执行器已变化');
        const adapter = registeredAdapter(executor)!;
        let argv = activePrepared.argv;
        if (argv && activePrepared.commandPath && activePrepared.fingerprint) {
          const commandLine = lead.locateCommand();
          const recheck = launchOf(commandLine, env, process.platform, { places: adapter.installs, ...(options.exclude ? { exclude: [...options.exclude] } : {}) });
          if (recheck.verbatim || recheck.command !== activePrepared.commandPath || (recheck.found ?? recheck.command) !== activePrepared.entry
            || JSON.stringify([recheck.command, ...recheck.args]) !== JSON.stringify(argv)
            || !sameFingerprint(executableFingerprint(activePrepared.entry!), activePrepared.fingerprint)) {
            throw new Error('执行器安装文件在启动前已变化');
          }
        } else {
          const commandLine = lead.locateCommand();
          const found = launchOf(commandLine, env, process.platform, { places: adapter.installs, ...(options.exclude ? { exclude: [...options.exclude] } : {}) });
          if (found.verbatim) throw new Error(`本机未找到可直接启动的 ${commandLine[0]} 可执行文件`);
          argv = [found.command, ...found.args];
        }
        const prefix = leadHomePrefix(lead);
        const managedHome = prefix && verifiedSecrets.credential_value ? resolve(turnsDir, prefix + marker) : undefined;
        if (managedHome) {
          mkdirSync(managedHome, { recursive: true, mode: 0o700 });
          try { chmodSync(managedHome, 0o700); } catch { /* Windows */ }
        }
        if (verifiedRoute && lead.verifyInstallation?.(argv) !== true) throw new LeadRouteError('invalid_structure');
        const fields = adapter.tierForm?.parse(command.tier_text ?? '');
        const plan = lead.buildLaunch({
          argv, env, marker: command.marker, access,
          settingsPath: tierFilePath, mcpConfigPath, prompt: command.system_prompt, tools: command.tools_names,
          cwd: cwd !== emptyDir ? cwd : null, resume: command.session_ref,
          managedHome, token: verifiedSecrets.credential_value,
          ...(verifiedRoute ? { route: verifiedRoute, expectedStamp: turn.routeStamp } : { baseUrl: verifiedSecrets.base_url }),
          ...modelFields(fields?.model, fields?.effort),
          proxy: {
            command: process.execPath, args: [TOOLS_PROXY_PATH, '--marker', command.marker],
            env: {
              TYCHO_TOOLS_URL: `${baseOrigin}${NODE_LEAD_TOOLS_PREFIX}`,
              TYCHO_TOOLS_LIST_PATH: '/list', TYCHO_TOOLS_CALL_PATH: '/call', TYCHO_TOOLS_TOKEN: verifiedSecrets.tools_token,
            },
          },
        });
        abort.signal.throwIfAborted();
        turn.cleanupPaths.push(mcpConfigPath, tierFilePath);
        writeOwnerOnlyJson(mcpConfigPath, plan.config);
        if (plan.writeSettings) writeFileSync(tierFilePath, command.tier_text?.trim() ? command.tier_text : '{}');
        spawnCmd = plan.command; spawnArgs = plan.args; spawnEnv = plan.env;
      }

      if (verifiedRoute && (!activePrepared.argv || activePrepared.lead.verifyInstallation?.(activePrepared.argv) !== true)) throw new LeadRouteError('invalid_structure');
      abort.signal.throwIfAborted();
      const child = spawn(spawnCmd, spawnArgs, { cwd: spawnCwd, env: spawnEnv, ...rootSpawnOptions(process.platform), stdio: ['pipe', 'pipe', 'pipe'] });
      turn.child = child;
      turn.pid = child.pid ?? null;

      let stderrTail = '';
      let terminal: { state: 'completed' | 'failed'; text: string } | undefined;
      child.stderr.setEncoding('utf8').on('data', (chunk: string) => { stderrTail = (stderrTail + chunk).slice(-STDERR_TAIL); });

      const fullPrompt = command.material_text ? `${command.material_text}\n\n${command.input_text}` : command.input_text;

      createInterface({ input: child.stdout }).on('line', (line) => {
        let event: Record<string, any>;
        try { event = JSON.parse(line) as Record<string, any>; } catch { return; }
        if (!event || typeof event !== 'object' || Array.isArray(event)) return;
        const parsed = lead.parseLine(line);
        turn.processBuffer.ingest(parsed, event);
        if (event.type === 'system' && event.subtype === 'init') {
          turn.initSeen = true;
          turn.confirmed = modelFields(event.model, event.effort);
          if (typeof event.session_id === 'string' && event.session_id !== '') turn.sessionRef = event.session_id;
          if (typeof event.executor_version === 'string' && event.executor_version.trim() !== '') turn.executorVersion = event.executor_version.trim();
        } else if (event.type === 'stream_event') {
          if (event.event?.content_block?.type === 'tool_use') turn.toolActivity = true;
          const delta = event.event?.type === 'content_block_delta' ? event.event.delta : undefined;
          if (delta?.type === 'text_delta' && typeof delta.text === 'string') turn.draft += delta.text;
        } else if (event.type === 'assistant') {
          if (Array.isArray(event.message?.content) && event.message.content.some((b: {type?: string}) => b?.type === 'tool_use')) turn.toolActivity = true;
          const size = contextSizeOf(event.message?.usage);
          if (size !== undefined) { turn.contextTokens = size; turn.assistantUsageSeen = true; }
        } else if (event.type === 'user') {
          const blocks: unknown = event.message?.content;
          if (Array.isArray(blocks)) {
            for (const block of blocks) {
              if (!block || typeof block !== 'object') continue;
              if (block.type === 'tool_result') turn.toolActivity = true;
              const content = (block as { content?: unknown }).content;
              const meta = content && typeof content === 'object' ? (content as { _meta?: Record<string, unknown> })._meta : undefined;
              const receipt = meta?.[ROUTER_RECEIPT];
              if (typeof receipt === 'string' && receipt !== '') turn.confirmedReceipts.add(receipt);
            }
          }
        } else if (event.type === 'control_response') {
          const reqId = typeof event.response?.request_id === 'string' ? event.response.request_id : '';
          const record = reqId ? turn.steerRecords.get(reqId) : undefined;
          if (record && record.status === 'pending') {
            const ok = event.response?.subtype === 'success';
            const reason = ok ? undefined : (typeof event.response?.error === 'string' ? event.response.error : 'rejected');
            record.status = ok ? 'accepted' : 'rejected';
            if (reason !== undefined) record.reason = reason;
            if (record.wait) {
              const wait = record.wait;
              record.wait = undefined;
              clearTimeout(wait.timer);
              wait.resolve({ steered: ok, turn_id: turn.turnId, request_id: reqId, outcome: ok ? 'accepted' : 'rejected', ...(reason !== undefined ? { reason } : {}) });
            }
          }
        } else if (event.type === 'result') {
          if (event.tool_activity === true) turn.toolActivity = true;
          const size = contextSizeOf(event.usage);
          if (size !== undefined && !turn.assistantUsageSeen) turn.contextTokens = size;
          const used = turnUsage(parsed);
          if (used.length > 0) turn.usage = addUsage(turn.usage, used);
          const resultText = typeof event.result === 'string' ? event.result : turn.phasedReply ? '' : turn.draft;
          const incomplete = turn.phasedReply && (event.error_kind === 'incomplete_reply' || (!event.is_error && !resultText.trim()));
          if (incomplete) turn.resultUnknown = true;
          // What the bridge's own field says about the failure, kept as it stands: the Host reads
          // it back by that name, not out of the sentence (service/session-host.ts).
          if (hardQuotaResult(event)) turn.errorKind = 'quota';
          else if (event.error_kind === 'transient_network' || event.error_kind === 'request_rejected') {
            turn.errorKind = event.error_kind;
          }
          terminal ??= event.is_error === true || incomplete
            ? { state: 'failed', text: resultText || (incomplete ? INCOMPLETE_REPLY : stderrTail.trim() || '执行器返回错误') }
            : { state: 'completed', text: resultText };
          try { child.stdin.end(); } catch { /* ignore */ }
        }
      });

      child.on('error', (err) => { if (turn.pid === null) finishTurn(turn, 'failed', { error: `启动分管执行器失败：${err.message}` }); });
      child.on('close', async (code) => {
        if (turn.state !== 'running') return;
        if (turn.pid !== null && (turn.forceStopProof === undefined || await turn.forceStopProof)) turn.exitObserved = true;
        if (!terminal && turn.pid !== null && turn.stopping?.state !== 'interrupted') turn.resultUnknown = true;
        if (turn.stopping) {
          if (turn.stopping.state === 'failed') turn.resultUnknown = true;
          finishTurn(turn, turn.stopping.state, { error: turn.stopping.error, exitCode: code });
        } else if (terminal?.state === 'completed') {
          finishTurn(turn, 'completed', { finalText: terminal.text, exitCode: code });
        } else {
          finishTurn(turn, 'failed', { error: terminal?.text || stderrTail.trim() || `执行器退出前未报告回合结果（退出码 ${code ?? '未知'}）`, exitCode: code });
        }
      });
      child.stdin.on('error', () => { if (!terminal) requestStop(turn, 'failed', '分管执行器的输入已关闭，回合结果待核实'); });
      child.stdin.write(userLine(fullPrompt));
      turn.started = true;
      return { started: true, turn_id: command.turn_id, pid: turn.pid };
    } catch (err) {
      const message = redact(err instanceof Error ? err.message : String(err));
      log(`启动分管托管回合 ${command.turn_id} 失败：${message}`);
      finishTurn(turn, turn.stopping?.state ?? 'failed', { error: turn.stopping?.error ?? message });
      return { started: false, turn_id: command.turn_id, pid: null, error: turn.stopping?.error ?? message };
    }
  }

  function status(turnId: string, eventAfter?: number): NodeLeadTurnStatusResult {
    const turn = turns.get(turnId);
    if (!turn) return { turn_id: turnId, state: 'missing' };
    const steerOutcomes: NodeLeadTurnSteerSettlement[] = [];
    for (const record of turn.steerRecords.values()) {
      if (record.status === 'pending') continue;
      steerOutcomes.push({ request_id: record.requestId, status: record.status, ...(record.reason ? { reason: record.reason } : {}) });
    }
    const sliced = turn.processBuffer.sliceAfter(eventAfter);
    return {
      turn_id: turn.turnId, state: turn.state, ...(turn.phasedReply ? { phased_reply: 1 as const } : {}), session_ref: turn.sessionRef, context_tokens: turn.contextTokens,
      init_seen: turn.initSeen, resumed: turn.resumed, exit_code: turn.exitCode,
      ...(turn.draft ? { draft: turn.draft } : {}), ...(turn.finalText ? { final_text: turn.finalText } : {}),
      ...(turn.confirmed ? { confirmed: turn.confirmed } : {}), ...(turn.executorVersion ? { executor_version: turn.executorVersion } : {}),
      ...(turn.exitObserved ? { exit_observed: true } : {}), ...(turn.resultUnknown ? { result_unknown: true } : {}),
      ...(turn.confirmedReceipts.size > 0 ? { confirmed_receipts: [...turn.confirmedReceipts] } : {}),
      ...(steerOutcomes.length > 0 ? { steer_outcomes: steerOutcomes } : {}),
      ...(turn.usage.length > 0 ? { usage: turn.usage } : {}), ...(turn.error ? { error: turn.error } : {}),
      ...(turn.errorKind === 'quota' ? { quota_tool_activity: turn.toolActivity === true } : turn.errorKind ? { error_kind: turn.errorKind } : {}),
      ...(sliced.events.length > 0 || sliced.dropped > 0
        ? { events: sliced.events, events_first_seq: sliced.firstSeq, ...(sliced.dropped > 0 ? { events_dropped: sliced.dropped } : {}) } : {}),
    };
  }

  function readOutput(turnId: string, callId: string): NodeLeadTurnOutputResult {
    const turn = turns.get(turnId);
    return turn ? turn.processBuffer.readOutput(turnId, callId) : { turn_id: turnId, call_id: callId, found: false, reason: 'not_found' };
  }

  async function stop(turnId: string): Promise<{ stopped: boolean; state: NodeLeadTurnStatusResult['state'] }> {
    const turn = turns.get(turnId);
    if (!turn) return { stopped: true, state: 'missing' };
    requestStop(turn, 'interrupted', '回合已中断');
    return { stopped: turn.state !== 'running', state: turn.state };
  }

  async function steer(turnId: string, text: string, requestedId?: string): Promise<NodeLeadTurnSteerResult> {
    const turn = turns.get(turnId);
    if (!turn || turn.state !== 'running' || turn.stopping) return { steered: false, turn_id: turnId, outcome: 'rejected', reason: 'not_running' };
    const clean = text.trim();
    if (!clean) return { steered: false, turn_id: turnId, outcome: 'rejected', reason: 'empty' };
    if (requestedId) {
      const existing = turn.steerRecords.get(requestedId);
      if (existing) {
        const outcome: LeadTurnSteerOutcome = existing.status === 'pending' ? 'unknown' : existing.status;
        return {
          steered: existing.status === 'accepted', turn_id: turnId, request_id: requestedId, outcome,
          ...(existing.status === 'pending' ? { reason: 'in_flight' } : existing.reason ? { reason: existing.reason } : {}),
        };
      }
    }
    if (turn.customSteer) {
      try {
        const ok = Boolean(await turn.customSteer(clean));
        const reqId = requestedId ?? `steer-${randomBytes(8).toString('hex')}`;
        turn.steerRecords.set(reqId, { requestId: reqId, status: ok ? 'accepted' : 'rejected', ...(ok ? {} : { reason: 'rejected' }) });
        return { steered: ok, turn_id: turnId, request_id: reqId, outcome: ok ? 'accepted' : 'rejected', ...(ok ? {} : { reason: 'rejected' }) };
      } catch (err) {
        return { steered: false, turn_id: turnId, ...(requestedId ? { request_id: requestedId } : {}), outcome: 'rejected', reason: err instanceof Error ? err.message : String(err) };
      }
    }
    const adapter = registeredAdapter(turn.executor);
    if (!turn.initSeen && turn.executorVersion === null && adapter?.routerSteer.supported && adapter.routerSteer.minVersion) {
      return { steered: false, turn_id: turnId, outcome: 'rejected', reason: 'not_ready' };
    }
    if (!routerSteerCapability(turn.executor, turn.executorVersion).supported) return { steered: false, turn_id: turnId, outcome: 'rejected', reason: 'unsupported' };
    if (!turn.child?.stdin.writable) return { steered: false, turn_id: turnId, outcome: 'rejected', reason: 'not_running' };
    const requestId = requestedId && requestedId.trim() !== '' ? requestedId.trim() : `steer-${randomBytes(8).toString('hex')}`;
    const steerTimeoutMs = Math.max(20, options.steerTimeoutMs ?? 5_000);
    return new Promise<NodeLeadTurnSteerResult>((resolveWait) => {
      const record: NodeSteerRecord = { requestId, status: 'pending' };
      const timer = setTimeout(() => {
        if (!record.wait) return;
        record.wait = undefined;
        // Keep `record` in `turn.steerRecords` so a late control_response is recorded and surfaced
        // via `status().steer_outcomes` rather than dropped (prevents duplicate delivery on timeout).
        resolveWait({ steered: false, turn_id: turnId, request_id: requestId, outcome: 'unknown', reason: 'timeout' });
      }, steerTimeoutMs);
      timer.unref?.();
      record.wait = { resolve: resolveWait, timer };
      turn.steerRecords.set(requestId, record);
      try {
        turn.child!.stdin.write(`${JSON.stringify({ type: 'control_request', request_id: requestId, request: { subtype: 'steer', text: clean } })}\n`);
      } catch (err) {
        clearTimeout(timer);
        record.wait = undefined;
        turn.steerRecords.delete(requestId);
        resolveWait({ steered: false, turn_id: turnId, request_id: requestId, outcome: 'rejected', reason: err instanceof Error ? err.message : String(err) });
      }
    });
  }

  function activeCount(): number {
    let count = 0;
    for (const turn of turns.values()) if (turn.state === 'running') count += 1;
    return count;
  }

  async function stopAll(): Promise<void> {
    for (const turn of turns.values()) {
      if (turn.state === 'running') await stop(turn.turnId);
      else cleanup(turn);
    }
  }

  const activeExecutors = () => [...turns.values()].filter(turn => turn.state === 'running').map(turn => turn.executor);
  return { prepareStart, start, status, readOutput, stop, steer, activeCount, activeExecutors, stopAll, maintain };
}

export type LeadTurnManager = ReturnType<typeof createLeadTurnManager>;
