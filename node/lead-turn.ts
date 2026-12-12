// Node-side supervised single-turn executor manager for machine-hosted Domain Leads.
// Each turn runs one bounded turn of a lead-capable harness locally on the node (gaining direct
// intranet/cluster visibility), with its Tycho MCP orchestration tools proxied back to Host over
// the turn's ephemeral bearer token (`POST /api/node/lead-tools/{list,call}`).
import { rootSpawnOptions } from '../service/processes.ts';
import { stopProbeTree } from './hostprocess.ts';
import { hardQuotaResult } from '../shared/provider-quota.ts';
import { spawn } from 'node:child_process';
import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { chmodSync, closeSync, existsSync, fchmodSync, mkdirSync, openSync, statSync, writeFileSync } from 'node:fs';
import { lstat, opendir, rm } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { ADAPTERS, isRouterExecutor, routerSteerCapability } from '../adapters/all.ts';
import { claudeAdapter, claudeAmbientEnv, claudeRouterArgs } from '../adapters/claude.ts';
import { geminiAdapter } from '../adapters/gemini.ts';
import { modelFields, type RouterModel } from '../shared/router-model.ts';
import { codexSettings } from '../adapters/tier.ts';
import { addUsage } from '../adapters/usage.ts';
import type { ExecutorIsolationCapability, Usage } from '../adapters/types.ts';
import { codexRouterEnv } from '../service/codex-router-safety.ts';
import { nativeRouterLaunch } from '../service/native-router-launch.ts';
import { ROUTER_RECEIPT } from '../shared/trajectory.ts';
import { hider } from '../runner/redact.ts';
import type {
  LeadTurnSteerOutcome,
  NodeLeadTurnCredentialAnswer,
  NodeLeadTurnErrorKind,
  NodeLeadTurnStart,
  NodeLeadTurnStartResult,
  NodeLeadTurnStatusResult,
  NodeLeadTurnSteerResult,
  NodeLeadTurnSteerSettlement,
} from '../shared/node-protocol.ts';
import { NODE_LEAD_TOOLS_PREFIX, routerInterruptLine } from '../shared/node-protocol.ts';
import { launchOf } from './launch.ts';
import {
  prepareIsolatedLaunch,
  readNodeBootId,
  type IsolatedSandboxBackend,
} from './isolated-launch.ts';

const TOOLS_PROXY_PATH = fileURLToPath(new URL('../service/tools-proxy.ts', import.meta.url));
const CODEX_BRIDGE_PATH = fileURLToPath(new URL('../service/router-codex.ts', import.meta.url));
const GEMINI_BRIDGE_PATH = fileURLToPath(new URL('../service/router-gemini.ts', import.meta.url));
const ROUTER_ENV = { CLAUDE_CODE_SUBPROCESS_ENV_SCRUB: '1', GIT_OPTIONAL_LOCKS: '0', IS_SANDBOX: '1' };
// What a read-only turn may not touch, for the one executor that takes such a list on its command
// line. The prompt says the same thing for every executor; a `controller` turn is sent no list.
const READONLY_DISALLOWED_TOOLS = 'Bash,Edit,Write,NotebookEdit';
const FINISHED_KEEP_MS = 10 * 60_000;
const MANAGED_HOME_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const MANAGED_HOME_SWEEP_MS = 60 * 60_000;
const MAX_FINISHED_TURNS = 64;
const STDERR_TAIL = 2000;
const FORCE_STOP_MS = 5_000;

function scrubbedClaudeEnv(base: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(base)) {
    if (/^(?:CLAUDECODE|CLAUDE_CODE_.*|CLAUDE_AGENT_.*|CLAUDE_CONFIG_DIR)$/i.test(key)) continue;
    out[key] = value;
  }
  // Then the executor's own declaration: what the machine's interactive setup exported (model,
  // effort, thinking budget, rate-limit tier) is not this turn's (adapters/claude.ts).
  return { ...claudeAmbientEnv(out), ...ROUTER_ENV };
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

interface PendingSteerWait {
  resolve(res: NodeLeadTurnSteerResult): void;
  timer: ReturnType<typeof setTimeout>;
}

interface NodeSteerRecord {
  requestId: string;
  status: 'pending' | 'accepted' | 'rejected';
  reason?: string;
  wait?: PendingSteerWait;
}

interface ManagedTurn {
  turnId: string;
  marker: string;
  executor: string;
  executorVersion: string | null;
  state: 'running' | 'completed' | 'failed' | 'interrupted';
  draft: string;
  finalText: string;
  sessionRef: string | null;
  contextTokens: number | null;
  confirmed?: RouterModel;
  initSeen: boolean;
  resumed: boolean;
  exitCode: number | null;
  exitObserved?: true;
  resultUnknown?: true;
  confirmedReceipts: Set<string>;
  assistantUsageSeen: boolean;
  // What the turn used, added up from its own result lines: kept so that a turn the host
  // interrupts, or one whose process dies, still reports the use that already happened.
  usage: Usage[];
  redact: (text: string) => string;
  error?: string;
  // What the bridge's own result line said the failure was, taken as it stands and passed home
  // with the turn's status (shared/node-protocol.ts).
  errorKind?: NodeLeadTurnErrorKind | 'quota';
  toolActivity?: boolean;
  pid: number | null;
  finishedAt?: number;
  abort: AbortController;
  child?: ChildProcessWithoutNullStreams;
  timeout?: ReturnType<typeof setTimeout>;
  forceStop?: ReturnType<typeof setTimeout>;
  forceStopProof?: Promise<boolean>;
  stopping?: { state: 'failed' | 'interrupted'; error: string };
  cleanupPaths: string[];
  cleanupFns: (() => void)[];
  steerRecords: Map<string, NodeSteerRecord>;
  customSteer?: (text: string) => Promise<boolean> | boolean;
}

function userLine(text: string): string {
  return `${JSON.stringify({
    type: 'user',
    session_id: '',
    message: {
      role: 'user',
      content: [{ type: 'text', text }],
    },
    parent_tool_use_id: null,
  })}\n`;
}

function contextSizeOf(usage: Record<string, unknown> | undefined): number | undefined {
  if (!usage || typeof usage !== 'object') return undefined;
  const input = typeof usage.input_tokens === 'number' ? usage.input_tokens : 0;
  const cacheCreate = typeof usage.cache_creation_input_tokens === 'number' ? usage.cache_creation_input_tokens : 0;
  const cacheRead = typeof usage.cache_read_input_tokens === 'number' ? usage.cache_read_input_tokens : 0;
  const total = input + cacheCreate + cacheRead;
  return total > 0 ? total : undefined;
}

// What one result line says this turn used, as the executor's own adapter reads it. The
// bridges print Claude Code's own result shape, and the Claude adapter is its authority; a
// line it does not recognize yields nothing rather than a guess.
function turnUsage(line: string): Usage[] {
  return claudeAdapter.parse(line).flatMap((each) => (each.kind === 'usage' ? each.usage : []));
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
      if ((turn.finishedAt ?? 0) < cutoff) {
        turns.delete(turn.turnId);
      } else {
        ended.push(turn);
      }
    }
    if (ended.length > MAX_FINISHED_TURNS) {
      ended.sort((a, b) => (a.finishedAt ?? 0) - (b.finishedAt ?? 0));
      for (const old of ended.slice(0, ended.length - MAX_FINISHED_TURNS)) {
        turns.delete(old.turnId);
      }
    }
  }

  function maintain(): void {
    const at = performance.now();
    if (sweeping || at < nextSweep) return;
    nextSweep = at + MANAGED_HOME_SWEEP_MS;
    const started = Date.now();
    evictFinished();
    sweeping = (async () => {
      for await (const entry of await opendir(turnsDir)) {
        const marker = /^(?:codex|gemini|router)-home-(.+)$/.exec(entry.name)?.[1];
        if (!entry.isDirectory() || marker === undefined) continue;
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

  async function start(
    command: NodeLeadTurnStart,
    secrets: NodeLeadTurnCredentialAnswer,
  ): Promise<NodeLeadTurnStartResult> {
    maintain();
    const existing = turns.get(command.turn_id);
    if (existing) {
      return { started: true, turn_id: command.turn_id, pid: existing.pid };
    }
    const abort = new AbortController();
    const executor = command.executor;
    if (!isRouterExecutor(executor)) return { started: false, turn_id: command.turn_id, pid: null, error: '不支持的负责人执行器：' + executor };
    const redact = hider([secrets.credential_value, secrets.tools_token], '[REDACTED]');
    const turn: ManagedTurn = {
      turnId: command.turn_id,
      marker: command.marker,
      executor,
      executorVersion: typeof command.executor_version === 'string' && command.executor_version.trim() !== ''
        ? command.executor_version.trim()
        : null,
      state: 'running',
      draft: '',
      finalText: '',
      sessionRef: command.session_ref ?? null,
      contextTokens: null,
      initSeen: false,
      resumed: Boolean(command.session_ref),
      exitCode: null,
      confirmedReceipts: new Set(),
      assistantUsageSeen: false,
      usage: [],
      redact,
      pid: null,
      abort,
      cleanupPaths: [],
      cleanupFns: [],
      steerRecords: new Map(),
    };
    turns.set(command.turn_id, turn);

    const requiresIsolation = command.execution_decision === 'isolated_native_readonly' || command.isolated_launch !== undefined;
    if (requiresIsolation) {
      if (!command.isolated_launch) {
        const error = '外部隔离分管回合缺少 isolated_launch 启动规格，已拒绝启动普通进程';
        finishTurn(turn, 'failed', { error });
        return { started: false, turn_id: command.turn_id, pid: null, error };
      }
      if (secrets.credential_value !== undefined && secrets.credential_value !== '') {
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
      let effectiveCwd = command.execution_decision === 'host_typed_query_only'
        ? resolveCwd(undefined)
        : command.cwd;
      if (requiresIsolation && command.isolated_launch) {
        try {
          const prepared = prepareIsolatedLaunch(command.isolated_launch, {
            currentBootId: options.isolationBootId?.() ?? readNodeBootId(),
            adapterIsolation: options.adapterIsolationFor?.(command.executor) ?? ADAPTERS[command.executor]?.isolation,
            ...(options.isolationBackends === undefined ? {} : { backends: options.isolationBackends }),
          });
          turn.cleanupFns.push(prepared.cleanup);
          effectiveCwd = prepared.spawn.cwd;
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          finishTurn(turn, 'failed', { error: message });
          return { started: false, turn_id: command.turn_id, pid: null, error: message };
        }
      }
      const effectiveCommand: NodeLeadTurnStart = {
        ...command,
        ...(effectiveCwd === undefined ? {} : { cwd: effectiveCwd }),
      };
      void options.customRunner(effectiveCommand, secrets, abort.signal, {
        onDraft: (text) => { turn.draft = text; },
        onSessionRef: (ref) => { turn.sessionRef = ref; },
        onContextTokens: (tokens) => { turn.contextTokens = tokens; },
        onUsage: (usage) => { turn.usage = addUsage(turn.usage, usage); },
        onSteerReady: (handler) => { turn.customSteer = handler; },
      }).then((outcome) => {
        if (turn.stopping) {
          finishTurn(turn, turn.stopping.state, turn.stopping);
          return;
        }
        if (outcome.session_ref !== undefined) turn.sessionRef = outcome.session_ref;
        if (outcome.context_tokens !== undefined) turn.contextTokens = outcome.context_tokens;
        if (outcome.ok) {
          finishTurn(turn, 'completed', { finalText: outcome.final_text ?? turn.draft });
        } else {
          finishTurn(turn, 'failed', { error: outcome.error ?? '分管托管回合执行失败' });
        }
      }).catch((err: unknown) => {
        finishTurn(turn, turn.stopping?.state ?? 'failed', {
          error: turn.stopping?.error ?? (err instanceof Error ? err.message : String(err)),
        });
      });
      return { started: true, turn_id: command.turn_id, pid: null };
    }

    try {
      mkdirSync(turnsDir, { recursive: true });
      const cwd = command.execution_decision === 'host_typed_query_only'
        ? resolveCwd(undefined)
        : resolveCwd(command.cwd);
      const env = await options.lookupEnv();
      abort.signal.throwIfAborted();
      let spawnCmd: string;
      let spawnArgs: string[];
      let spawnEnv: NodeJS.ProcessEnv;
      let spawnCwd = cwd;

      if (requiresIsolation && command.isolated_launch) {
        // Strictly launch through the verified isolated launcher; never fall back to an ordinary process.
        const prepared = prepareIsolatedLaunch(command.isolated_launch, {
          currentBootId: options.isolationBootId?.() ?? readNodeBootId(),
          adapterIsolation: options.adapterIsolationFor?.(command.executor) ?? ADAPTERS[command.executor]?.isolation,
          ...(options.isolationBackends === undefined ? {} : { backends: options.isolationBackends }),
        });
        turn.cleanupFns.push(prepared.cleanup);
        spawnCmd = prepared.spawn.command;
        spawnArgs = [...prepared.spawn.args];
        spawnEnv = { ...prepared.spawn.env };
        spawnCwd = prepared.spawn.cwd;
      } else {
      const mcpConfigPath = join(turnsDir, `mcp-${command.turn_id}.json`);
      const tierFilePath = join(turnsDir, `tier-${command.turn_id}.json`);
      // Key managed executor homes by durable context marker (NOT per-turn ID) so Codex/Gemini
      // native thread rollouts survive across Turn 1 -> Turn 2+ resume on the same context.
      const markerKey = safeMarkerSegment(command.marker);
      await removingHomes.get(markerKey);
      abort.signal.throwIfAborted();
      const managedCodexHome = resolve(turnsDir, `codex-home-${markerKey}`);
      const managedGeminiHome = resolve(turnsDir, `gemini-home-${markerKey}`);
      turn.cleanupPaths.push(mcpConfigPath, tierFilePath);

      const proxy = {
        command: process.execPath,
        args: [TOOLS_PROXY_PATH, '--marker', command.marker],
        env: {
          TYCHO_TOOLS_URL: `${baseOrigin}${NODE_LEAD_TOOLS_PREFIX}`,
          TYCHO_TOOLS_LIST_PATH: '/list',
          TYCHO_TOOLS_CALL_PATH: '/call',
          TYCHO_TOOLS_TOKEN: secrets.tools_token,
        },
      };


      const native = ADAPTERS[executor]?.nativeRouterBridge;
      if (native) {
        const found = launchOf([native.command], env, process.platform, { exclude: options.exclude && [...options.exclude] });
        if (found.verbatim) throw new Error('负责人需要可直接启动的 CLI');
        const prepared = nativeRouterLaunch(native, {
          argv: [found.command, ...found.args], home: join(turnsDir, `router-home-${markerKey}`), cwd, env,
          localAccess: command.local_access, credential: secrets.credential_value, provider: secrets.native_router_provider,
          tierText: command.tier_text, prompt: command.system_prompt, tools: command.tools_names, mcp: proxy, resume: command.session_ref,
        });
        writeOwnerOnlyJson(mcpConfigPath, prepared.config);
        spawnCmd = process.execPath;
        spawnArgs = [native.script, '--marker', command.marker, '--config', mcpConfigPath];
        spawnEnv = prepared.env;
      } else if (executor === 'codex') {
        if (!existsSync(CODEX_BRIDGE_PATH)) throw new Error('节点缺少 Codex 负责人桥接脚本');
        const found = launchOf(['codex'], env, process.platform, { ...(options.exclude ? { exclude: [...options.exclude] } : {}) });
        if (found.verbatim) throw new Error('本机未找到可直接启动的 codex 可执行文件');
        const tierValues = codexSettings(command.tier_text ?? '');
        const tierValue = (key: string): string | undefined => {
          const val = tierValues.find((item) => item.key.trim() === key)?.value.trim();
          if (!val) return undefined;
          try { return JSON.parse(val) as string; } catch { return val; }
        };
        if (secrets.credential_value) {
          mkdirSync(managedCodexHome, { recursive: true, mode: 0o700 });
          try { chmodSync(managedCodexHome, 0o700); } catch { /* Windows */ }
        }
        writeOwnerOnlyJson(mcpConfigPath, {
          argv: [found.command, ...found.args],
          prompt: command.system_prompt,
          ...(command.session_ref ? { resume: command.session_ref } : {}),
          tools: command.tools_names,
          mcp: proxy,
          ...(secrets.credential_value ? { managedHome: managedCodexHome } : {}),
          ...(tierValue('model') ? { model: tierValue('model') } : {}),
          ...(tierValue('model_reasoning_effort') ? { effort: tierValue('model_reasoning_effort') } : {}),
        });
        spawnCmd = process.execPath;
        spawnArgs = [CODEX_BRIDGE_PATH, '--marker', command.marker, '--config', mcpConfigPath];
        spawnEnv = codexRouterEnv({ ...env }, secrets.credential_value);
      } else if (executor === 'gemini') {
        if (!existsSync(GEMINI_BRIDGE_PATH)) throw new Error('节点缺少 Gemini 负责人桥接脚本');
        const found = launchOf(['agy'], env, process.platform, {
          places: geminiAdapter.installs,
          ...(options.exclude ? { exclude: [...options.exclude] } : {}),
        });
        if (found.verbatim) throw new Error('本机未找到可直接启动的 agy 可执行文件');
        let geminiTier: Record<string, unknown> = {};
        if (command.tier_text?.trim()) {
          try {
            const parsed = JSON.parse(command.tier_text) as unknown;
            if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) geminiTier = parsed as Record<string, unknown>;
          } catch { /* ignore invalid tier */ }
        }
        if (secrets.credential_value) {
          mkdirSync(managedGeminiHome, { recursive: true, mode: 0o700 });
          try { chmodSync(managedGeminiHome, 0o700); } catch { /* Windows */ }
        }
        writeOwnerOnlyJson(mcpConfigPath, {
          argv: [found.command, ...found.args],
          prompt: command.system_prompt,
          ...(command.session_ref ? { resume: command.session_ref } : {}),
          tools: command.tools_names,
          mcp: proxy,
          cwd: cwd !== emptyDir ? cwd : null,
          ...(secrets.credential_value ? { managedHome: managedGeminiHome } : {}),
          ...(secrets.base_url ? { baseUrl: secrets.base_url } : {}),
          ...(typeof geminiTier.model === 'string' && geminiTier.model.trim() ? { model: geminiTier.model.trim() } : {}),
          ...(typeof geminiTier.effort === 'string' && geminiTier.effort.trim() ? { effort: geminiTier.effort.trim() } : {}),
        });
        spawnCmd = process.execPath;
        spawnArgs = [GEMINI_BRIDGE_PATH, '--marker', command.marker, '--config', mcpConfigPath];
        spawnEnv = Object.fromEntries(
          Object.entries(env).filter(([key]) => !/^(CODEX_.*|OPENAI_API_KEY|ANTHROPIC_.*|CLAUDE.*|GEMINI_API_KEY|GOOGLE_API_KEY|GOOGLE_GEMINI_BASE_URL)$/i.test(key)),
        );
        if (secrets.credential_value) spawnEnv.GEMINI_API_KEY = secrets.credential_value;
        if (secrets.base_url) spawnEnv.GOOGLE_GEMINI_BASE_URL = secrets.base_url;
      } else {
        const found = launchOf(['claude'], env, process.platform, {
          places: claudeAdapter.installs,
          ...(options.exclude ? { exclude: [...options.exclude] } : {}),
        });
        if (found.verbatim) throw new Error('本机未找到可直接启动的 claude 可执行文件');
        writeOwnerOnlyJson(mcpConfigPath, { mcpServers: { tycho: proxy } });
        writeFileSync(tierFilePath, command.tier_text?.trim() ? command.tier_text : '{}');
        spawnCmd = found.command;
        spawnArgs = claudeRouterArgs({
          prefix: found.args,
          settingsPath: tierFilePath,
          mcpConfigPath,
          systemPrompt: command.system_prompt,
          sessionId: command.marker,
          ...(command.session_ref ? { resume: command.session_ref } : {}),
          ...((command.local_access ?? 'readonly') === 'readonly' ? { disallowedTools: READONLY_DISALLOWED_TOOLS } : {}),
        });
        spawnEnv = scrubbedClaudeEnv(env);
        if (secrets.credential_env && secrets.credential_value) {
          spawnEnv[secrets.credential_env] = secrets.credential_value;
        }
      }
      }

      const child = spawn(spawnCmd, spawnArgs, {
        cwd: spawnCwd,
        env: spawnEnv,
        ...rootSpawnOptions(process.platform),
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      turn.child = child;
      turn.pid = child.pid ?? null;

      let stderrTail = '';
      let terminal: { state: 'completed' | 'failed'; text: string } | undefined;
      child.stderr.setEncoding('utf8').on('data', (chunk: string) => {
        stderrTail = (stderrTail + chunk).slice(-STDERR_TAIL);
      });

      const fullPrompt = command.material_text
        ? `${command.material_text}\n\n${command.input_text}`
        : command.input_text;

      createInterface({ input: child.stdout }).on('line', (line) => {
        let event: Record<string, any>;
        try {
          event = JSON.parse(line) as Record<string, any>;
        } catch {
          return;
        }
        if (event.type === 'system' && event.subtype === 'init') {
          turn.initSeen = true;
          turn.confirmed = modelFields(event.model,event.effort);
          if (typeof event.session_id === 'string' && event.session_id !== '') {
            turn.sessionRef = event.session_id;
          }
          if (typeof event.executor_version === 'string' && event.executor_version.trim() !== '') {
            turn.executorVersion = event.executor_version.trim();
          }
        } else if (event.type === 'stream_event') {
          if (event.event?.content_block?.type === 'tool_use') turn.toolActivity = true;
          const delta = event.event?.type === 'content_block_delta' ? event.event.delta : undefined;
          if (delta?.type === 'text_delta' && typeof delta.text === 'string') {
            turn.draft += delta.text;
          }
        } else if (event.type === 'assistant') {
          if (Array.isArray(event.message?.content) && event.message.content.some((b: {type?: string}) => b?.type === 'tool_use')) turn.toolActivity = true;
          const size = contextSizeOf(event.message?.usage);
          if (size !== undefined) {
            turn.contextTokens = size;
            turn.assistantUsageSeen = true;
          }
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
            const reason = ok
              ? undefined
              : (typeof event.response?.error === 'string' ? event.response.error : 'rejected');
            record.status = ok ? 'accepted' : 'rejected';
            if (reason !== undefined) record.reason = reason;
            if (record.wait) {
              const wait = record.wait;
              record.wait = undefined;
              clearTimeout(wait.timer);
              wait.resolve({
                steered: ok,
                turn_id: turn.turnId,
                request_id: reqId,
                outcome: ok ? 'accepted' : 'rejected',
                ...(reason !== undefined ? { reason } : {}),
              });
            }
          }
        } else if (event.type === 'result') {
          if (event.tool_activity === true) turn.toolActivity = true;
          const size = contextSizeOf(event.usage);
          if (size !== undefined && !turn.assistantUsageSeen) turn.contextTokens = size;
          const used = turnUsage(line);
          if (used.length > 0) turn.usage = addUsage(turn.usage, used);
          const resultText = typeof event.result === 'string' ? event.result : turn.draft;
          // What the bridge's own field says about the failure, kept as it stands: the Host reads
          // it back by that name, not out of the sentence (service/session-host.ts).
          if (hardQuotaResult(event)) turn.errorKind = 'quota';
          else if (event.error_kind === 'transient_network' || event.error_kind === 'request_rejected') {
            turn.errorKind = event.error_kind;
          }
          terminal ??= event.is_error === true
            ? { state: 'failed', text: resultText || stderrTail.trim() || '执行器返回错误' }
            : { state: 'completed', text: resultText };
          try { child.stdin.end(); } catch { /* ignore */ }
        }
      });

      child.on('error', (err) => {
        if (turn.pid === null) finishTurn(turn, 'failed', { error: `启动分管执行器失败：${err.message}` });
      });

      child.on('close', async (code) => {
        if (turn.state === 'running') {
          if (turn.pid !== null && (turn.forceStopProof === undefined || await turn.forceStopProof)) turn.exitObserved = true;
          if (!terminal && turn.pid !== null && turn.stopping?.state !== 'interrupted') turn.resultUnknown = true;
          if (turn.stopping) {
            if (turn.stopping.state === 'failed') turn.resultUnknown = true;
            finishTurn(turn, turn.stopping.state, { error: turn.stopping.error, exitCode: code });
          } else if (terminal?.state === 'completed') {
            finishTurn(turn, 'completed', { finalText: terminal.text, exitCode: code });
          } else {
            finishTurn(turn, 'failed', {
              error: terminal?.text || stderrTail.trim() || `执行器退出前未报告回合结果（退出码 ${code ?? '未知'}）`,
              exitCode: code,
            });
          }
        }
      });

      child.stdin.on('error', () => {
        if (!terminal) requestStop(turn, 'failed', '分管执行器的输入已关闭，回合结果待核实');
      });
      child.stdin.write(userLine(fullPrompt));

      return { started: true, turn_id: command.turn_id, pid: turn.pid };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      log(`启动分管托管回合 ${command.turn_id} 失败：${message}`);
      finishTurn(turn, 'failed', { error: message });
      return { started: false, turn_id: command.turn_id, pid: null, error: message };
    }
  }

  function status(turnId: string): NodeLeadTurnStatusResult {
    const turn = turns.get(turnId);
    if (!turn) return { turn_id: turnId, state: 'missing' };
    const steerOutcomes: NodeLeadTurnSteerSettlement[] = [];
    for (const record of turn.steerRecords.values()) {
      if (record.status === 'pending') continue;
      steerOutcomes.push({
        request_id: record.requestId,
        status: record.status,
        ...(record.reason ? { reason: record.reason } : {}),
      });
    }
    return {
      turn_id: turn.turnId,
      state: turn.state,
      ...(turn.draft ? { draft: turn.draft } : {}),
      ...(turn.finalText ? { final_text: turn.finalText } : {}),
      session_ref: turn.sessionRef,
      ...(turn.confirmed ? {confirmed:turn.confirmed} : {}),
      ...(turn.executorVersion ? { executor_version: turn.executorVersion } : {}),
      context_tokens: turn.contextTokens,
      init_seen: turn.initSeen,
      resumed: turn.resumed,
      exit_code: turn.exitCode,
      ...(turn.exitObserved ? { exit_observed: true } : {}),
      ...(turn.resultUnknown ? { result_unknown: true } : {}),
      ...(turn.confirmedReceipts.size > 0 ? { confirmed_receipts: [...turn.confirmedReceipts] } : {}),
      ...(steerOutcomes.length > 0 ? { steer_outcomes: steerOutcomes } : {}),
      ...(turn.usage.length > 0 ? { usage: turn.usage } : {}),
      ...(turn.error ? { error: turn.error } : {}),
      ...(turn.errorKind === 'quota' ? { quota_tool_activity: turn.toolActivity === true }
        : turn.errorKind ? { error_kind: turn.errorKind } : {}),
    };
  }

  async function stop(turnId: string): Promise<{ stopped: boolean; state: NodeLeadTurnStatusResult['state'] }> {
    const turn = turns.get(turnId);
    if (!turn) return { stopped: true, state: 'missing' };
    requestStop(turn, 'interrupted', '回合已中断');
    return { stopped: turn.state !== 'running', state: turn.state };
  }

  async function steer(turnId: string, text: string, requestedId?: string): Promise<NodeLeadTurnSteerResult> {
    const turn = turns.get(turnId);
    if (!turn || turn.state !== 'running' || turn.stopping) {
      return { steered: false, turn_id: turnId, outcome: 'rejected', reason: 'not_running' };
    }
    const clean = text.trim();
    if (!clean) return { steered: false, turn_id: turnId, outcome: 'rejected', reason: 'empty' };
    if (requestedId) {
      const existing = turn.steerRecords.get(requestedId);
      if (existing) {
        const outcome: LeadTurnSteerOutcome = existing.status === 'pending' ? 'unknown' : existing.status;
        return {
          steered: existing.status === 'accepted',
          turn_id: turnId,
          request_id: requestedId,
          outcome,
          ...(existing.status === 'pending'
            ? { reason: 'in_flight' }
            : existing.reason
              ? { reason: existing.reason }
              : {}),
        };
      }
    }
    if (turn.customSteer) {
      try {
        const ok = Boolean(await turn.customSteer(clean));
        const reqId = requestedId ?? `steer-${randomBytes(8).toString('hex')}`;
        turn.steerRecords.set(reqId, { requestId: reqId, status: ok ? 'accepted' : 'rejected', ...(ok ? {} : { reason: 'rejected' }) });
        return {
          steered: ok,
          turn_id: turnId,
          request_id: reqId,
          outcome: ok ? 'accepted' : 'rejected',
          ...(ok ? {} : { reason: 'rejected' }),
        };
      } catch (err) {
        return {
          steered: false,
          turn_id: turnId,
          ...(requestedId ? { request_id: requestedId } : {}),
          outcome: 'rejected',
          reason: err instanceof Error ? err.message : String(err),
        };
      }
    }
    const adapter = ADAPTERS[turn.executor];
    if (!turn.initSeen && turn.executorVersion === null && adapter?.routerSteer.supported && adapter.routerSteer.minVersion) {
      return { steered: false, turn_id: turnId, outcome: 'rejected', reason: 'not_ready' };
    }
    const capability = routerSteerCapability(turn.executor, turn.executorVersion);
    if (!capability.supported) {
      return { steered: false, turn_id: turnId, outcome: 'rejected', reason: 'unsupported' };
    }
    if (!turn.child?.stdin.writable) {
      return { steered: false, turn_id: turnId, outcome: 'rejected', reason: 'not_running' };
    }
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
        turn.child!.stdin.write(
          `${JSON.stringify({ type: 'control_request', request_id: requestId, request: { subtype: 'steer', text: clean } })}\n`,
        );
      } catch (err) {
        clearTimeout(timer);
        record.wait = undefined;
        turn.steerRecords.delete(requestId);
        resolveWait({
          steered: false,
          turn_id: turnId,
          request_id: requestId,
          outcome: 'rejected',
          reason: err instanceof Error ? err.message : String(err),
        });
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
  return { start, status, stop, steer, activeCount, activeExecutors, stopAll, maintain };
}

export type LeadTurnManager = ReturnType<typeof createLeadTurnManager>;
