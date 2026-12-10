// Host-side orchestration runner for node-hosted Domain Leads (`placement_mode = 'machine'`).
// - Ledger remains 100% on Host; only the executor turn runs on an online candidate node.
// - Pool scheduling honors Prompt Cache affinity (`context.host_machine_uid`) and fails over
//   to backup pool machines or honors `offline_policy` (`queue` vs `fallback_host`).
// - Secrets (ephemeral turn MCP bearer token + optional account token) are delivered strictly
//   over `POST /api/node/lead-turns/:turnId/credential`, never inside `NodeCommand`.
import timers from 'node:timers/promises';
import { ADAPTERS, supportsRouterSteer } from '../adapters/all.ts';
import { claudeAdapter } from '../adapters/claude.ts';
import type { ExecutorIsolationCapability, Usage } from '../adapters/types.ts';
import { authorizeNodeExecution } from '../runner/snapshot.ts';
import {
  parseExecutionRequestSnapshot,
  type ExecutionRequestSnapshot,
  type RequestOrigin,
} from './execution-isolation.ts';
import type {
  LeadTurnSteerOutcome,
  NodeLeadTurnCredentialAnswer,
  NodeLeadTurnStartResult,
  NodeLeadTurnStatusResult,
  NodeLeadTurnSteerResult,
  NodeLeadTurnSteerSettlement,
} from '../shared/node-protocol.ts';
import { LEAD_POLL_REPLIES } from '../shared/performance.ts';
import type { LeadPollOutcome } from './db.ts';
import { ulid } from './ids.ts';
import { scopeKey } from './leads.ts';
import { localAccessForTurn } from './agent-placement.ts';
import type { Ledger, MachineRecord } from './ledger.ts';
import type { LeadTurnAuth } from './lead-turn-auth.ts';
import { NodeAway, NodeCommandTimeout, NodeRefused, type Nodes } from './nodes.ts';
import type { RemoteLeadPlacement, RemoteLeadTurnRunner, RouterLaunch } from './session-host.ts';

interface PendingTurnCredential {
  machineId: string;
  machineUid: string;
  answer: NodeLeadTurnCredentialAnswer;
}

interface ActiveRemoteTurn {
  turnId: string;
  executor: string;
  executorVersion: string | null;
  initSeen: boolean;
  machineId: string;
  machineUid: string;
  cancel: AbortController;
  pollWake: AbortController;
  stopping?: Promise<void>;
  steers: Map<string, { messageIds: readonly string[]; settled: boolean }>;
}

export interface CreateRemoteLeadTurnsOptions {
  ledger: Ledger;
  nodes: Nodes;
  leadTurnAuth: LeadTurnAuth;
  toolNamesFor: (projectId: string, leadId: string | null) => string[];
  resolveLaunch?: (projectId: string, leadId: string | null, machineId: string) => Promise<RouterLaunch>;
  pollIntervalMs?: number;
  commandTimeoutMs?: number | (() => number);
  disconnectGraceMs?: () => number;
  now?: () => number;
  adapterIsolationFor?: (executor: string) => ExecutorIsolationCapability | null | undefined;
  log?: (line: string) => void;
}

const CLAUDE_CRED_ENV = claudeAdapter.credential!({}).variable;
const MAX_STATUS_BACKOFF_MS = 8_000;
const DEFAULT_DISCONNECT_GRACE_MS = 10 * 60_000;

export type RemoteRouterExecutor = 'claude' | 'codex' | 'gemini';

export interface RemoteFallbackCandidate {
  executor: RemoteRouterExecutor;
  installed: boolean;
  usable: boolean;
  loggedIn: boolean | null;
  configured: boolean;
  exhausted: boolean;
  /** 0 = P1, 1 = P2/default, 2 = off */
  slotRank: 0 | 1 | 2;
}

const DEFAULT_REMOTE_EXECUTOR_ORDER: Record<RemoteRouterExecutor, number> = {
  claude: 0,
  codex: 1,
  gemini: 2,
};

// Choose the best router-capable local executor on a target node when a Domain Lead does not
// have an explicit same-machine or usable centralized account binding.
// Ranking (lexicographic, lowest wins):
//   1. Healthy (not resting/refused/quota-exhausted) ALWAYS beats exhausted
//   2. Matches the inherited project/global router executor (e.g. kr/gemini -> node/gemini)
//   3. Has a configured machine_login on the target node (carries tiers & quota tracking)
//   4. Effective dispatch slot (P1 < P2 < off)
//   5. Stable tie-break: claude < codex < gemini
export function pickRemoteFallbackExecutor(
  candidates: readonly RemoteFallbackCandidate[],
  inheritedExecutor: RemoteRouterExecutor | null,
): RemoteRouterExecutor {
  const eligible = candidates.filter((c) => c.installed && c.usable && c.loggedIn !== false);
  if (eligible.length === 0) return inheritedExecutor ?? 'claude';
  const sorted = [...eligible].sort((a, b) => {
    const healthDiff = (a.exhausted ? 1 : 0) - (b.exhausted ? 1 : 0);
    if (healthDiff !== 0) return healthDiff;
    const inheritDiff = (a.executor === inheritedExecutor ? 0 : 1) - (b.executor === inheritedExecutor ? 0 : 1);
    if (inheritDiff !== 0) return inheritDiff;
    const cfgDiff = (a.configured ? 0 : 1) - (b.configured ? 0 : 1);
    if (cfgDiff !== 0) return cfgDiff;
    if (a.slotRank !== b.slotRank) return a.slotRank - b.slotRank;
    return DEFAULT_REMOTE_EXECUTOR_ORDER[a.executor] - DEFAULT_REMOTE_EXECUTOR_ORDER[b.executor];
  });
  return sorted[0]!.executor;
}

export function createRemoteLeadTurns(options: CreateRemoteLeadTurnsOptions) {
  const { ledger, nodes, leadTurnAuth } = options;
  const log = options.log ?? ((line: string) => console.error(`${new Date().toISOString()} ${line}`));
  const pollIntervalMs = Math.max(50, options.pollIntervalMs ?? 1000);
  const commandTimeout = (limitMs: number): number => Math.min(limitMs,
    typeof options.commandTimeoutMs === 'function' ? options.commandTimeoutMs() : options.commandTimeoutMs ?? limitMs);
  const pendingCredentials = new Map<string, PendingTurnCredential>();
  const activeTurns = new Map<string, ActiveRemoteTurn>();

  function resolvePoolMachines(poolRefs: readonly string[]): MachineRecord[] {
    if (poolRefs.length === 0) return [];
    const all = ledger.listMachines();
    const resolved: MachineRecord[] = [];
    const seen = new Set<string>();
    for (const ref of poolRefs) {
      const found = all.find((m) => m.id === ref || m.uid === ref);
      if (!found || seen.has(found.id)) continue;
      seen.add(found.id);
      resolved.push(found);
    }
    return resolved;
  }

  function resolveCwdForMachine(projectId: string, leadId: string | null, machineUid: string): string | undefined {
    const sources = ledger.projectSources(projectId);
    // A Domain Lead may name its own default source; the Project Router's default is the
    // project's first source, exactly as its host working directory is chosen.
    const lead = leadId === null ? undefined : ledger.findLead(leadId);
    const preferred = lead?.default_source_id
      ? sources.find((s) => s.id === lead.default_source_id)
      : sources[0];
    if (preferred?.kind === 'folder' && preferred.machine_uid === machineUid) {
      return preferred.path;
    }
    const fallback = sources.find((s) => s.kind === 'folder' && s.machine_uid === machineUid);
    return fallback?.kind === 'folder' ? fallback.path : undefined;
  }

  function shouldHandle(projectId: string, leadId: string | null): RemoteLeadPlacement {
    // One model for both orchestrators: a Router with `lead_id = null` reads the project's own
    // placement row, a Domain Lead reads its own.
    const placement = ledger.agentPlacement(projectId, leadId);
    if (placement.placement_mode !== 'machine') return { mode: 'host' };

    const poolRefs = placement.placement_machines;
    const pool = resolvePoolMachines(poolRefs);
    if (pool.length === 0) {
      const reason = '未配置有效的候选托管机器';
      return placement.offline_policy === 'fallback_host'
        ? { mode: 'host', fallbackReason: reason }
        : { mode: 'queue', reason };
    }

    const connectedPool = pool.filter((m) => nodes.connected(m.id) && nodes.supportsLeadTurns(m.id));
    // A `controller` turn may only run where the client itself declared it hosts one. When the
    // owner granted it and the candidate machines are online without that declaration, the turn
    // waits here with the reason said out loud: running it read-only would be a silent downgrade,
    // and running it on the Host would be a different machine than the owner named.
    const eligible = placement.local_access === 'controller'
      ? connectedPool.filter((m) => nodes.reportedCapabilities(m.id).controller_turns)
      : connectedPool;
    if (placement.local_access === 'controller' && eligible.length === 0 && connectedPool.length > 0) {
      return {
        mode: 'queue',
        reason: `托管机器（${connectedPool.map((m) => m.id).join('、')}）在线的节点客户端尚未声明支持本机执行权（controller），升级后自动续接；已按主人授权等待，不降级执行`,
      };
    }
    if (eligible.length > 0) {
      // Prompt Cache affinity: prefer the machine already holding this lead's open context.
      const openCtx = ledger.currentContext(projectId, leadId);
      const sticky = openCtx?.host_machine_uid
        ? eligible.find((m) => m.uid === openCtx.host_machine_uid)
        : undefined;
      const chosen = sticky ?? eligible[0]!;
      return {
        mode: 'machine',
        machineId: chosen.id,
        machineUid: chosen.uid,
        localAccess: placement.local_access,
      };
    }

    const onlineWithoutCap = pool.filter((m) => nodes.connected(m.id));
    const names = pool.map((m) => m.id).join('、');
    const reason = onlineWithoutCap.length > 0
      ? `托管机器（${onlineWithoutCap.map((m) => m.id).join('、')}）已在线，但节点客户端尚未升级到支持负责人托管的版本`
      : `托管机器（${names}）当前离线，上线后将自动续接`;
    return placement.offline_policy === 'fallback_host'
      ? { mode: 'host', fallbackReason: reason }
      : { mode: 'queue', reason };
  }

  function credentialForTurn(turnId: string, machineId: string): NodeLeadTurnCredentialAnswer | null {
    const entry = pendingCredentials.get(turnId);
    if (!entry || entry.machineId !== machineId || !sameMachine(entry)) return null;
    return entry.answer;
  }

  function sameMachine(target: { machineId: string; machineUid: string }): boolean {
    return ledger.getMachine(target.machineId)?.uid === target.machineUid;
  }

  async function stopTurn(projectId: string, leadId: string | null): Promise<void> {
    const active = activeTurns.get(scopeKey(projectId, leadId));
    if (!active) return;
    active.cancel.abort();
    leadTurnAuth.revokeTurn(active.turnId);
    pendingCredentials.delete(active.turnId);
    if (!sameMachine(active)) return;
    await (active.stopping ??= nodes.send(
      active.machineId, { kind: 'lead_turn_stop', turn_id: active.turnId }, commandTimeout(10_000),
    ).then(() => {}, () => {
      log(`lead_turn turn_id=${active.turnId} phase=stop_unconfirmed`);
    }));
  }

  async function steerTurn(
    projectId: string,
    leadId: string | null,
    text: string,
    messageIds: readonly string[],
  ): Promise<{ steered: boolean; outcome?: LeadTurnSteerOutcome; requestId?: string; reason?: string }> {
    const key = scopeKey(projectId, leadId);
    const active = activeTurns.get(key);
    if (!active || active.cancel.signal.aborted || !nodes.connected(active.machineId) || !sameMachine(active)) {
      return { steered: false, outcome: 'rejected', reason: 'not_running' };
    }
    const adapter = ADAPTERS[active.executor];
    if (!active.initSeen && active.executorVersion === null && adapter?.routerSteer.supported && adapter.routerSteer.minVersion) {
      return { steered: false, outcome: 'rejected', reason: 'not_ready' };
    }
    if (!supportsRouterSteer(active.executor, active.executorVersion)) {
      return { steered: false, outcome: 'rejected', reason: 'unsupported' };
    }
    const requestId = `steer-${ulid()}`;
    active.steers.set(requestId, { messageIds: [...messageIds], settled: false });
    active.pollWake.abort();
    active.pollWake = new AbortController();
    try {
      const res = await nodes.send(
        active.machineId,
        { kind: 'lead_turn_steer', turn_id: active.turnId, text, request_id: requestId },
        commandTimeout(8_000),
      ) as NodeLeadTurnSteerResult;
      const resolvedId = typeof res?.request_id === 'string' && res.request_id !== '' ? res.request_id : requestId;
      if (resolvedId !== requestId) {
        const entry = active.steers.get(requestId);
        if (entry) {
          active.steers.delete(requestId);
          active.steers.set(resolvedId, entry);
        }
      }
      if (res?.steered === true) {
        const entry = active.steers.get(resolvedId);
        if (entry) entry.settled = true;
        leadTurnAuth.attachMessages(active.turnId, messageIds);
        return { steered: true, outcome: 'accepted', requestId: resolvedId };
      }
      const outcome: LeadTurnSteerOutcome =
        res?.outcome ?? (res?.reason === 'timeout' || res?.reason === 'in_flight' ? 'unknown' : 'rejected');
      if (outcome === 'rejected') {
        active.steers.delete(resolvedId);
      }
      return {
        steered: false,
        outcome,
        requestId: resolvedId,
        ...(res?.reason ? { reason: res.reason } : {}),
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const definitelyNotDelivered =
        (err instanceof NodeCommandTimeout && err.phase === 'queued')
        || err instanceof NodeRefused
        || /不认识的命令/.test(msg);
      if (definitelyNotDelivered) {
        active.steers.delete(requestId);
        return {
          steered: false,
          outcome: 'rejected',
          requestId,
          reason: /不认识的命令/.test(msg) ? 'unsupported' : msg,
        };
      }
      // Command was dispatched to the node before timeout/disconnect: delivery is unknown;
      // retain correlation so a subsequent `lead_turn_status` poll can settle it cleanly.
      return { steered: false, outcome: 'unknown', requestId, reason: msg };
    }
  }

  function isValidSteerOutcomes(value: unknown): value is NodeLeadTurnSteerSettlement[] {
    return Array.isArray(value) && value.every((item) =>
      item !== null
      && typeof item === 'object'
      && typeof (item as NodeLeadTurnSteerSettlement).request_id === 'string'
      && ((item as NodeLeadTurnSteerSettlement).status === 'accepted' || (item as NodeLeadTurnSteerSettlement).status === 'rejected')
      && ((item as NodeLeadTurnSteerSettlement).reason === undefined || typeof (item as NodeLeadTurnSteerSettlement).reason === 'string'));
  }

  // What the machine said this turn used. A client of 0.2.64 sends none at all — that is the
  // field being absent, not a bad answer (docs/design/usage.md §2). What is present must be
  // the whole shape the adapter writes: four counts and, where the executor named them, a
  // model and a list price. A figure nobody stands behind is no figure.
  function isValidUsage(value: unknown): value is Usage[] {
    return Array.isArray(value) && value.every((item) => {
      if (item === null || typeof item !== 'object') return false;
      const each = item as Usage;
      const counts = [each.inputTokens, each.outputTokens, each.cacheReadTokens, each.cacheWriteTokens];
      return counts.every((count) => Number.isSafeInteger(count) && count >= 0)
        && (each.model === undefined || typeof each.model === 'string')
        && (each.listCostUsd === undefined || (typeof each.listCostUsd === 'number' && Number.isFinite(each.listCostUsd)));
    });
  }

  async function pollStatus(active: ActiveRemoteTurn, projectId: string, timeout: number) {
    let outcome: LeadPollOutcome = 'preflight_disconnected';
    let elapsed = 0;
    let status: NodeLeadTurnStatusResult | undefined;
    if (nodes.connected(active.machineId) && sameMachine(active)) {
      const started = performance.now();
      try {
        const answer = await nodes.send(active.machineId, { kind: 'lead_turn_status', turn_id: active.turnId }, timeout);
        const candidate = answer as NodeLeadTurnStatusResult | undefined;
        if (candidate?.turn_id === active.turnId && LEAD_POLL_REPLIES.includes(candidate.state)
          && (candidate.final_text === undefined || typeof candidate.final_text === 'string')
          && (candidate.draft === undefined || typeof candidate.draft === 'string')
          && (candidate.error === undefined || typeof candidate.error === 'string')
          && (candidate.session_ref == null || typeof candidate.session_ref === 'string')
          && (candidate.executor_version == null || typeof candidate.executor_version === 'string')
          && (candidate.context_tokens == null || Number.isFinite(candidate.context_tokens))
          && (candidate.exit_code == null || Number.isInteger(candidate.exit_code))
          && (candidate.init_seen === undefined || typeof candidate.init_seen === 'boolean')
          && (candidate.resumed === undefined || typeof candidate.resumed === 'boolean')
          && (candidate.error_kind === undefined
            || candidate.error_kind === 'transient_network' || candidate.error_kind === 'request_rejected')
          && (candidate.confirmed_receipts === undefined || Array.isArray(candidate.confirmed_receipts)
            && candidate.confirmed_receipts.every((id) => typeof id === 'string'))
          && (candidate.steer_outcomes === undefined || isValidSteerOutcomes(candidate.steer_outcomes))
          && (candidate.usage === undefined || isValidUsage(candidate.usage))) {
          status = candidate;
          outcome = candidate.state;
        } else {
          outcome = 'invalid_response';
        }
      } catch (error) {
        outcome = error instanceof NodeCommandTimeout ? 'timeout'
          : error instanceof NodeAway ? 'away' : error instanceof NodeRefused ? 'refused' : 'other';
      }
      elapsed = Math.round(performance.now() - started);
    }
    const minuteMs = Math.floor(Date.now() / 60_000) * 60_000;
    try {
      const home = ledger.projectHome(projectId);
      if (!home || home.phase === 'owned') {
        ledger.recordLeadPoll(projectId, minuteMs, outcome, elapsed);
      }
    } catch {
      // Sampling is passive. Turn recovery follows the same path even if the ledger cannot write.
    }
    return status;
  }

  const runner: RemoteLeadTurnRunner = {
    shouldHandle,
    ...(options.resolveLaunch ? { resolveLaunch: options.resolveLaunch } : {}),
    async runTurn(args) {
      const key = scopeKey(args.projectId, args.leadId);
      if (activeTurns.has(key)) {
        return { ok: false, replied: false, outcomeUnknown: true, error: '原托管回合仍在运行或核实中' };
      }
      const executor: 'claude' | 'codex' | 'gemini' =
        args.spec.executor === 'codex' || args.spec.executor === 'gemini' ? args.spec.executor : 'claude';
      // Wave 2E-6: authorize execution isolation before issuing any turn token, credential, or node command.
      const resolvedOrigin: RequestOrigin = ledger.policy.resolveMessagePolicy(args.message).origin;
      // The owner's grant, downgraded here for a turn that came in from the internet: an untrusted
      // sender never talks a controller grant into running a command on this machine.
      const turnLocalAccess = localAccessForTurn(args.localAccess, resolvedOrigin);
      // Fail closed rather than quietly run it read-only: the owner asked for direct access, and a
      // node that never declared it can host one is not the machine that grant was given to.
      if (turnLocalAccess === 'controller' && !(nodes.connected(args.machineId) && nodes.reportedCapabilities(args.machineId).controller_turns)) {
        return {
          ok: false,
          replied: false,
          notDelivered: true,
          error: `托管机器 ${args.machineId} 的节点客户端尚未声明支持本机执行权（controller），本轮不启动，也不降级为只读`,
        };
      }
      const executionRequest: ExecutionRequestSnapshot = args.executionRequest !== undefined
        ? parseExecutionRequestSnapshot(args.executionRequest)
        : resolvedOrigin === 'external'
          ? parseExecutionRequestSnapshot({
              origin: 'external',
              sessionOrigin: null,
              requestedCapabilities: ['read_query'],
              nativeReadonlyTools: false,
              hasTypedQueryFallback: true,
            })
          : parseExecutionRequestSnapshot({
              origin: resolvedOrigin,
              sessionOrigin: null,
              requestedCapabilities: ['read_query', 'filesystem_read', 'filesystem_write', 'subprocess_write'],
              nativeReadonlyTools: false,
              hasTypedQueryFallback: false,
            });
      const targetMachine = ledger.getMachine(args.machineId);
      const adapterIsolation = options.adapterIsolationFor
        ? (options.adapterIsolationFor(executor) ?? null)
        : (ADAPTERS[executor]?.isolation ?? null);
      const executionAuth = authorizeNodeExecution({
        request: executionRequest,
        nodeId: targetMachine?.nodeId ?? args.machineUid,
        capabilities: nodes.reportedIsolation?.(args.machineId) ?? null,
        trust: targetMachine?.externalIsolationTrust ?? null,
        adapterIsolation,
        now: options.now,
      });
      if (executionAuth.decision === 'denied') {
        return {
          ok: false,
          replied: false,
          executionDenied: true,
          error: `执行隔离拒绝：${executionAuth.reasons.join(', ') || 'EXTERNAL_ISOLATION_DENIED'}`,
        };
      }
      if (executionAuth.decision === 'suspend_unisolated') {
        return {
          ok: false,
          replied: false,
          notDelivered: true,
          executionSuspended: true,
          error: `外部请求隔离未就绪，已挂起：${executionAuth.reasons.join(', ') || 'CAPABILITIES_UNSUPPORTED'}`,
        };
      }
      const isolatedLaunch = executionAuth.decision === 'isolated_native_readonly' ? executionAuth.launchSpec : null;
      if (executionAuth.decision === 'isolated_native_readonly' && isolatedLaunch === null) {
        return {
          ok: false,
          replied: false,
          notDelivered: true,
          executionSuspended: true,
          error: '外部请求缺少合法隔离启动规范，已挂起',
        };
      }
      const isIsolated = executionAuth.decision === 'isolated_native_readonly';
      const isTypedQueryOnly = executionAuth.decision === 'host_typed_query_only';

      const turnId = ulid();
      const deadline = performance.now() + args.turnTimeoutMs;
      const messageIds = [args.message.id, ...args.attached.map((m) => m.id)];
      const pauseEpoch = ledger.policy.pauseEpochTokenFor(args.projectId, args.leadId);
      const toolsToken = leadTurnAuth.issue({
        turnId,
        projectId: args.projectId,
        leadId: args.leadId,
        machineId: args.machineId,
        machineUid: args.machineUid,
        messageId: args.message.id,
        messageIds,
        contextId: args.context.id,
        pauseEpoch,
        ttlMs: args.turnTimeoutMs,
      });

      const credAnswer: NodeLeadTurnCredentialAnswer = {
        tools_token: toolsToken,
        // `noHostCredentials`: never deliver host account credentials to an isolated external turn.
        ...(!isIsolated && args.spec.token
          ? {
            credential_env: executor === 'claude' ? CLAUDE_CRED_ENV : undefined,
            credential_value: args.spec.token,
          }
          : {}),
        ...(!isIsolated && args.spec.baseUrl ? { base_url: args.spec.baseUrl } : {}),
      };
      pendingCredentials.set(turnId, { machineId: args.machineId, machineUid: args.machineUid, answer: credAnswer });

      const reportedExecVersion = args.spec.executorVersion
        ?? nodes.reportedExecutors?.(args.machineId)?.executors.find((each) => each.executor === executor)?.version
        ?? null;
      const active: ActiveRemoteTurn = {
        turnId,
        executor,
        executorVersion: typeof reportedExecVersion === 'string' && reportedExecVersion.trim() !== ''
          ? reportedExecVersion.trim()
          : null,
        initSeen: false,
        machineId: args.machineId,
        machineUid: args.machineUid,
        cancel: new AbortController(),
        pollWake: new AbortController(),
        steers: new Map(),
      };
      activeTurns.set(key, active);
      const trace = (phase: string) => log(`lead_turn turn_id=${turnId} phase=${phase}`);
      let unknownSince: number | undefined;
      let failures = 0;
      const unknown = (since: number) => {
        failures += 1;
        if (unknownSince !== undefined) return;
        unknownSince = since;
        trace('status_unknown');
        args.onStatusUnknown?.(true);
      };
      const bounds = () => Math.min(deadline, unknownSince === undefined
        ? deadline : unknownSince + (options.disconnectGraceMs?.() ?? DEFAULT_DISCONNECT_GRACE_MS));
      const wasResumed = Boolean(args.context.session_ref);
      let lastInitSeen = false;

      try {
        // External typed-query turns never expose local repository `cwd`; isolated turns carry
        // their explicit readonly mounts inside `isolated_launch` and never resume native sessions.
        const cwd = isTypedQueryOnly || isIsolated
          ? undefined
          : resolveCwdForMachine(args.projectId, args.leadId, args.machineUid);
        const startAskedAt = performance.now();
        let undelivered: string | undefined;
        const startResult = await nodes.send(
          args.machineId,
          {
            kind: 'lead_turn_start',
            turn_id: turnId,
            project_id: args.projectId,
            lead_id: args.leadId,
            executor,
            ...(active.executorVersion ? { executor_version: active.executorVersion } : {}),
            local_access: turnLocalAccess,
            ...(isTypedQueryOnly || isIsolated ? { execution_decision: executionAuth.decision } : {}),
            ...(isolatedLaunch ? { isolated_launch: isolatedLaunch } : {}),
            system_prompt: args.prompt,
            input_text: args.inputText,
            ...(args.material?.text ? { material_text: args.material.text } : {}),
            ...(!isIsolated && args.context.session_ref ? { session_ref: args.context.session_ref } : {}),
            marker: args.context.marker,
            ...(cwd ? { cwd } : {}),
            ...(args.spec.tier?.text ? { tier_text: args.spec.tier.text } : {}),
            tools_names: options.toolNamesFor(args.projectId, args.leadId),
            timeout_ms: args.turnTimeoutMs,
          },
          Math.max(1, Math.min(commandTimeout(60_000), deadline - startAskedAt)),
        ).then((answer) => answer as NodeLeadTurnStartResult, (error: unknown) => {
          if ((error instanceof NodeAway || error instanceof NodeCommandTimeout) && error.phase === 'queued') {
            undelivered = error.message;
            return undefined;
          }
          // The original start may already be running. Query its ID and do not resend it.
          if (!active.cancel.signal.aborted) unknown(startAskedAt);
          return undefined;
        });

        if (undelivered !== undefined) {
          return { ok: false, replied: false, notDelivered: true, toolsAdmitted: 0, error: undelivered };
        }
        if (!active.cancel.signal.aborted && startResult?.turn_id === turnId && startResult.started === false) {
          return {
            ok: false,
            replied: false,
            initSeen: false,
            resumed: Boolean(args.context.session_ref),
            toolsAdmitted: leadTurnAuth.admittedCount(turnId),
            error: startResult?.error ?? `机器 ${args.machineId} 拒绝启动托管回合`,
          };
        }

        const confirmedReceipts = new Set<string>();
        const confirmNewReceipts = (receipts?: readonly string[]): void => {
          if (!Array.isArray(receipts)) return;
          for (const callId of receipts) {
            if (typeof callId !== 'string' || !callId || confirmedReceipts.has(callId)) continue;
            confirmedReceipts.add(callId);
            try { ledger.confirmRouterCall(args.projectId, args.message.id, args.context.id, callId); } catch { /* best-effort */ }
          }
        };

        let lastDraft = '';
        let runningReplies = 0;
        // What the turn has reported using so far: the machine adds it up, so the last status
        // seen is the fullest. It rides home with whatever ends the turn — a completed turn, an
        // interrupted one, and one whose result the host stopped waiting for alike: what it
        // used, it used (docs/design/usage.md §2).
        let reportedUsage: Usage[] | undefined;
        while (!active.cancel.signal.aborted && performance.now() < bounds()) {
          const wake = active.pollWake.signal;
          const askedAt = performance.now();
          const status = await pollStatus(active, args.projectId,
            Math.max(1, Math.min(commandTimeout(15_000), bounds() - askedAt)));
          if (active.cancel.signal.aborted) break;
          // A missing turn can follow a restart or an as-yet unprocessed start.
          if (!status || status.state === 'missing') {
            runningReplies = 0;
            unknown(askedAt);
            const backoff = Math.min(MAX_STATUS_BACKOFF_MS, pollIntervalMs * 2 ** Math.min(failures - 1, 10));
            await timers.setTimeout(Math.max(0, Math.min(backoff, bounds() - performance.now())), undefined, {
              signal: active.cancel.signal,
            }).catch(() => {});
            continue;
          }
          if (unknownSince !== undefined) {
            unknownSince = undefined;
            failures = 0;
            trace('status_recovered');
            args.onStatusUnknown?.(false);
          }

          const prevInitSeen = active.initSeen;
          const prevVersion = active.executorVersion;
          if (status.init_seen === true) {
            lastInitSeen = true;
            active.initSeen = true;
          }
          if (status.usage !== undefined && status.usage.length > 0) reportedUsage = status.usage;
          if (typeof status.executor_version === 'string' && status.executor_version.trim() !== '') {
            active.executorVersion = status.executor_version.trim();
          }
          if ((!prevInitSeen && active.initSeen) || (prevVersion === null && active.executorVersion !== null)) {
            args.onSteerReady?.();
          }
          confirmNewReceipts(status.confirmed_receipts);
          if (status.steer_outcomes && status.steer_outcomes.length > 0) {
            for (const settled of status.steer_outcomes) {
              const entry = active.steers.get(settled.request_id);
              if (entry && !entry.settled) {
                entry.settled = true;
                if (settled.status === 'accepted') {
                  leadTurnAuth.attachMessages(active.turnId, entry.messageIds);
                }
              }
            }
            args.onSteerOutcomes?.(status.steer_outcomes);
          }

          if (typeof status.draft === 'string' && status.draft !== lastDraft && status.draft.length >= lastDraft.length) {
            lastDraft = status.draft;
            args.onDraft(lastDraft);
          }

          if (status.state === 'completed') {
            const finalText = status.final_text ?? lastDraft;
            return {
              ok: true,
              replied: finalText.trim() !== '',
              finalText,
              turnId,
              initSeen: status.init_seen ?? true,
              resumed: status.resumed ?? wasResumed,
              toolsAdmitted: leadTurnAuth.admittedCount(turnId),
              ...(status.exit_code !== undefined ? { exitCode: status.exit_code } : {}),
              ...(status.session_ref ? { sessionRef: status.session_ref } : {}),
              ...(typeof status.context_tokens === 'number' ? { contextTokens: status.context_tokens } : {}),
              ...(reportedUsage ? { usage: reportedUsage } : {}),
            };
          }
          if (status.state === 'interrupted') {
            return {
              ok: false,
              replied: false,
              interrupted: true,
              turnId,
              initSeen: status.init_seen ?? lastInitSeen,
              resumed: status.resumed ?? wasResumed,
              toolsAdmitted: leadTurnAuth.admittedCount(turnId),
              ...(status.exit_code !== undefined ? { exitCode: status.exit_code } : {}),
              ...(reportedUsage ? { usage: reportedUsage } : {}),
              error: status.error ?? '托管回合已中断',
            };
          }
          if (status.state === 'failed') {
            return {
              ok: false,
              replied: false,
              turnId,
              initSeen: status.init_seen ?? lastInitSeen,
              resumed: status.resumed ?? wasResumed,
              toolsAdmitted: leadTurnAuth.admittedCount(turnId),
              ...(status.exit_code !== undefined ? { exitCode: status.exit_code } : {}),
              ...(reportedUsage ? { usage: reportedUsage } : {}),
              ...(status.error_kind ? { errorKind: status.error_kind } : {}),
              error: status.error ?? '托管回合执行失败',
            };
          }
          runningReplies = Math.min(runningReplies + 1, 3);
          const interval = Math.min(pollIntervalMs * runningReplies, commandTimeout(15_000), deadline - performance.now());
          await timers.setTimeout(Math.max(0, interval), undefined, {
            signal: AbortSignal.any([wake, active.cancel.signal]),
          }).catch(() => {});
          if (wake.aborted) runningReplies = 0;
        }

        const toolsAdmitted = leadTurnAuth.admittedCount(turnId);
        if (active.cancel.signal.aborted) {
          await active.stopping;
          return {
            ok: false,
            replied: false,
            interrupted: true,
            turnId,
            initSeen: lastInitSeen,
            resumed: wasResumed,
            toolsAdmitted,
            ...(reportedUsage ? { usage: reportedUsage } : {}),
            error: '托管回合已中断',
          };
        }
        const graceExpired = bounds() < deadline;
        trace(graceExpired ? 'disconnect_grace_expired' : 'deadline_expired');
        await stopTurn(args.projectId, args.leadId);
        return {
          ok: false,
          replied: false,
          outcomeUnknown: true,
          turnId,
          initSeen: lastInitSeen,
          resumed: wasResumed,
          toolsAdmitted,
          ...(reportedUsage ? { usage: reportedUsage } : {}),
          error: graceExpired ? '托管回合失联超过宽限期，回合结果待核实' : '托管回合超时，回合结果待核实',
        };
      } catch (error) {
        await stopTurn(args.projectId, args.leadId);
        throw error;
      } finally {
        leadTurnAuth.revokeTurn(turnId);
        pendingCredentials.delete(turnId);
        if (activeTurns.get(key)?.turnId === turnId) activeTurns.delete(key);
      }
    },
    stopTurn,
    steerTurn,
  };

  return {
    runner,
    shouldHandle,
    credentialForTurn,
    stopTurn,
    steerTurn,
    activeCount: (): number => activeTurns.size,
  };
}

export type RemoteLeadTurns = ReturnType<typeof createRemoteLeadTurns>;
