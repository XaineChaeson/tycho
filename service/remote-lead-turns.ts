import { createStopDelivery, STOP_REQUEST_MS, type StopDelivery, type StopTarget } from './lead-stops.ts';
import type { LoginStore } from '../runner/snapshot.ts';
import { readRouterMachine, routerScopeChoice, routerTargetReader, subscriptionPicker } from './router-target-reader.ts';
import { machineRouterCwd } from './router-placement.ts';
import { routerModelTier } from './router-model.ts';
export { pickRemoteFallbackExecutor } from './router-placement.ts';
// Host-side orchestration runner for node-hosted Domain Leads (`placement_mode = 'machine'`).
// - Ledger remains 100% on Host; only the executor turn runs on an online candidate node.
// - Pool scheduling honors Prompt Cache affinity (`context.host_machine_uid`) and fails over
//   to backup pool machines or honors `offline_policy` (`queue` vs `fallback_host`).
// - Secrets (ephemeral turn MCP bearer token + optional account token) are delivered strictly
//   over `POST /api/node/lead-turns/:turnId/credential`, never inside `NodeCommand`.
import timers from 'node:timers/promises';
import { executorIsolationCapability, requireLeadAccess, isRouterExecutor, supportsRouterSteer, registeredAdapter } from '../adapters/access.ts';
import { routerRoleProblem } from '../adapters/router-executor.ts';
import type { Adapter, ExecutorIsolationCapability, Provider, Tier, Usage } from '../adapters/types.ts';
import { authorizeNodeExecution } from '../runner/snapshot.ts';
import { parseExecutionRequestSnapshot, type ExecutionRequestSnapshot, type RequestOrigin } from './execution-isolation.ts';
import {
  checkLeadRouteLaunchPolicy, checkNodeLeadRouteNegotiation, createLeadRoute, LEAD_ROUTE_MAX_BYTES, LeadRouteError,
  leadRouteErrorMessage, parseLeadRouteCredentialEcho, parseStrictJson, requiresLeadRouteV1, sameLeadRouteStamp,
  verifyLeadRouteCredentialEcho, verifyLeadRouteProjection,
  type LeadRoute, type LeadRouteResult, type LeadRouteStamp, type ParsedLeadRouteCredentialEcho,
} from '../shared/lead-route.ts';
import {
  ENV_NAME, NODE_PROTOCOL, type LeadTurnSteerOutcome, type NodeLeadTurnCredentialAnswer, type NodeLeadTurnOutputResult,
  type NodeLeadTurnProcessEvent, type NodeLeadTurnStartResult, type NodeLeadTurnStatusResult,
  type NodeLeadTurnSteerResult, type NodeLeadTurnSteerSettlement,
} from '../shared/node-protocol.ts';
import { addBoundedSet, createContiguousSeqTracker, LEAD_PROCESS_LIMITS } from '../shared/lead-process.ts';
import { LEAD_POLL_REPLIES } from '../shared/performance.ts';
import type { LeadPollOutcome } from './db.ts';
import { ulid } from './ids.ts';
import { mergeOrigins } from './execution-policy.ts';
import { scopeKey } from './leads.ts';
import { localAccessForTurn } from './agent-placement.ts';
import type { Ledger } from './ledger.ts';
import type { LeadTurnAuth } from './lead-turn-auth.ts';
import { NodeAway, NodeCommandTimeout, NodeRefused, type Nodes } from './nodes.ts';
import type { RemoteLeadPlacement, RemoteLeadTurnRunner, RouterLaunch } from './session-host.ts';

export { LEAD_ROUTE_MAX_BYTES };

type RouteAwareRouterLaunch = RouterLaunch & { route?: LeadRoute; loginVersion?: string };

export interface TurnCredentialPickup {
  readonly echo: ParsedLeadRouteCredentialEcho;
  readonly machineUid?: string;
  readonly onReject?: (message: string) => void;
}

export function parseLeadTurnCredentialBody(raw: string): LeadRouteResult<ParsedLeadRouteCredentialEcho> {
  const parsed = parseLeadRouteCredentialEcho(raw, { maxBytes: LEAD_ROUTE_MAX_BYTES });
  if (parsed.ok || parsed.code !== 'invalid_structure') return parsed;
  // Pre-v1 Node clients (`node/client-transport.ts`) inject `{"protocol":7}` on every POST.
  // Accept ONLY that exact single-key integer shape as legacy; reject duplicates, nulls, and extra keys.
  const strict = parseStrictJson(raw, { maxBytes: LEAD_ROUTE_MAX_BYTES });
  if (strict.ok && strict.value !== null && typeof strict.value === 'object' && !Array.isArray(strict.value)) {
    const obj = strict.value as Record<string, unknown>;
    const keys = Object.getOwnPropertyNames(obj);
    if (keys.length === 1 && keys[0] === 'protocol' && obj.protocol === NODE_PROTOCOL) {
      return { ok: true, value: { kind: 'legacy' } };
    }
  }
  return parsed;
}

export function pickupLeadTurnCredential(
  remoteLeadTurns: Pick<RemoteLeadTurns, 'credentialForTurn'> | undefined,
  turnId: string,
  node: { id: string; uid?: string },
  rawBody: string,
): { ok: true; answer: NodeLeadTurnCredentialAnswer } | { ok: false; status: 400 | 409; message: string } {
  const parsed = parseLeadTurnCredentialBody(rawBody);
  if (!parsed.ok) return { ok: false, status: 400, message: parsed.message };
  let rejectMessage: string | undefined;
  const answer = remoteLeadTurns?.credentialForTurn(turnId, node.id, {
    echo: parsed.value, machineUid: node.uid, onReject: (message) => { rejectMessage = message; },
  });
  if (!answer) return { ok: false, status: 409, message: rejectMessage ?? '该分管托管回合没有可领取的凭据（可能已结束或不属于本机）' };
  if (answer.lead_route !== undefined) {
    if (parsed.value.kind !== 'v1' || !sameLeadRouteStamp(parsed.value.lead_route, answer.lead_route.stamp)) {
      return { ok: false, status: 409, message: rejectMessage ?? leadRouteErrorMessage(parsed.value.kind !== 'v1' ? 'route_required' : 'stamp_mismatch') };
    }
  } else if (parsed.value.kind !== 'legacy') {
    return { ok: false, status: 409, message: rejectMessage ?? leadRouteErrorMessage('route_unexpected') };
  }
  return { ok: true, answer };
}

function validateV1RouteForTurn(
  adapter: Adapter, route: LeadRoute, tier: Tier | undefined, executor: string, accountId: string | undefined,
): { ok: true; route: LeadRoute; tierText: string } | { ok: false; message: string } {
  if (!tier || tier.kind !== 'content' || typeof tier.text !== 'string' || tier.text.length === 0 || adapter.checkRouterTier?.(tier)) {
    return { ok: false, message: leadRouteErrorMessage('tier_mismatch') };
  }
  const checked = adapter.provider!.check(route.provider);
  if ('problem' in checked) return { ok: false, message: leadRouteErrorMessage('provider_mismatch') };
  if (adapter.provider!.tierProblem(checked.provider, tier)) return { ok: false, message: leadRouteErrorMessage('tier_mismatch') };
  let projected: unknown;
  try { projected = adapter.provider!.leadRouteV1!(checked.provider, tier); }
  catch (err) { return { ok: false, message: err instanceof LeadRouteError ? err.message : leadRouteErrorMessage('provider_mismatch') }; }
  const exact = verifyLeadRouteProjection(route, projected, {
    expectedStamp: route.stamp, expectedExecutor: executor, ...(accountId !== undefined ? { expectedLoginId: accountId } : {}),
  });
  return exact.ok ? { ok: true, route: exact.value, tierText: tier.text } : { ok: false, message: exact.message };
}

function verifyLiveV1Route(
  adapter: Adapter | undefined, login: { id: string; machine?: string; provider?: Provider } | undefined,
  tier: Tier | undefined, executor: string, frozenStamp: LeadRouteStamp,
): boolean {
  if (!adapter?.provider?.leadRouteV1 || !login || login.machine || !login.provider || !tier || adapter.checkRouterTier?.(tier)) return false;
  const checked = adapter.provider.check(login.provider);
  if ('problem' in checked || adapter.provider.tierProblem(checked.provider, tier)) return false;
  try {
    const built = createLeadRoute({ executor, loginId: login.id, provider: adapter.provider.leadRouteV1(checked.provider, tier) });
    return built.ok && sameLeadRouteStamp(built.value.stamp, frozenStamp);
  } catch { return false; }
}

interface PendingTurnCredential {
  machineId: string;
  machineUid: string;
  answer: NodeLeadTurnCredentialAnswer;
  routeStamp?: LeadRouteStamp;
  tierText?: string;
  valid: () => boolean;
  admittedBeforeRevocation?: number;
}

interface ActiveRemoteTurn extends StopTarget {
  executor: string;
  executorVersion: string | null;
  initSeen: boolean;
  cancel: AbortController;
  pollWake: AbortController;
  stopping?: Promise<StopDelivery>;
  stopDeadline?: number;
  exitVerified?: boolean;
  terminalLocked?: boolean;
  steers: Map<string, { messageIds: readonly string[]; settled: boolean }>;
}

export interface CreateRemoteLeadTurnsOptions {
  ledger: Ledger;
  nodes: Nodes;
  leadTurnAuth: LeadTurnAuth;
  logins?: LoginStore;
  toolNamesFor: (projectId: string, leadId: string | null) => string[];
  resolveLaunch?: (projectId: string, leadId: string | null, machineId: string) => Promise<RouterLaunch>;
  pollIntervalMs?: number;
  commandTimeoutMs?: number | (() => number);
  disconnectGraceMs?: () => number;
  now?: () => number;
  adapterIsolationFor?: (executor: string) => ExecutorIsolationCapability | null | undefined;
  log?: (line: string) => void;
}

const MAX_STATUS_BACKOFF_MS = 8_000;
const TERMINAL_GAP_CATCHUP_MS = 1_500;
const DEFAULT_DISCONNECT_GRACE_MS = 10 * 60_000;

export function createRemoteLeadTurns(options: CreateRemoteLeadTurnsOptions) {
  const { ledger, nodes, leadTurnAuth } = options;
  const log = options.log ?? ((line: string) => console.error(`${new Date().toISOString()} ${line}`));
  const pollIntervalMs = Math.max(50, options.pollIntervalMs ?? 1000);
  const commandTimeout = (limitMs: number): number => Math.min(limitMs,
    typeof options.commandTimeoutMs === 'function' ? options.commandTimeoutMs() : options.commandTimeoutMs ?? limitMs);
  const pendingCredentials = new Map<string, PendingTurnCredential>();
  const activeTurns = new Map<string, ActiveRemoteTurn>();

  function shouldHandle(projectId: string, leadId: string | null): RemoteLeadPlacement {
    const picker = options.logins && subscriptionPicker(ledger, options.logins, nodes, projectId,
      routerScopeChoice(ledger, projectId, leadId), ledger.turnModel(projectId, leadId));
    return readRouterMachine(ledger, nodes, projectId, leadId, picker);
  }

  function snapshotAndRevoke(turnId: string): void {
    const entry = pendingCredentials.get(turnId);
    if (entry && entry.admittedBeforeRevocation === undefined) {
      entry.admittedBeforeRevocation = leadTurnAuth.admittedCount(turnId);
    }
    leadTurnAuth.revokeTurn(turnId);
    pendingCredentials.delete(turnId);
  }

  function credentialForTurn(turnId: string, machineId: string, pickup?: TurnCredentialPickup): NodeLeadTurnCredentialAnswer | null {
    const entry = pendingCredentials.get(turnId);
    if (!entry || entry.machineId !== machineId) return null;
    if (pickup?.machineUid !== undefined && entry.machineUid !== pickup.machineUid) {
      if (!sameMachine(entry)) snapshotAndRevoke(turnId);
      return null;
    }
    if (!sameMachine(entry) || !entry.valid()) {
      // An earlier pickup may have admitted tools. Revocation must not make the turn retryable.
      snapshotAndRevoke(turnId);
      return null;
    }
    if (pickup !== undefined) {
      const checked = verifyLeadRouteCredentialEcho(
        pickup.echo,
        entry.routeStamp ? { required: true, stamp: entry.routeStamp, tierText: entry.tierText! } : { required: false },
      );
      if (!checked.ok) {
        pickup.onReject?.(checked.message);
        return null;
      }
    }
    return entry.answer;
  }

  const now = options.now ?? (() => Date.now());
  const stops = createStopDelivery(ledger, nodes, now, log, pollIntervalMs, () => commandTimeout(STOP_REQUEST_MS));
  const { sameMachine, requestStop, onNodePoll } = stops;

  // The Console records this in the same commit as message.interrupt. Shutdown and
  // disconnect stops also enter through stopTurn, without a Console request.
  function recordStop(projectId: string, leadId: string | null) {
    const active = activeTurns.get(scopeKey(projectId, leadId));
    if (active && !active.stopping && !active.terminalLocked && active.expiresAt > now()) ledger.leadStops.put(active);
  }

  function stopTurn(projectId: string, leadId: string | null): Promise<void> {
    const active = activeTurns.get(scopeKey(projectId, leadId));
    if (!active) return Promise.resolve();
    if (active.terminalLocked) {
      active.cancel.abort();
      return Promise.resolve();
    }
    if (!active.stopping) {
      recordStop(projectId, leadId);
      const budget = commandTimeout(10_000);
      active.stopDeadline = performance.now() + Math.min(budget, Math.max(0, active.expiresAt - now()));
      active.cancel.abort();
      snapshotAndRevoke(active.turnId);
      active.stopping = requestStop(active, Math.min(budget, STOP_REQUEST_MS));
    }
    return active.stopping.then(() => {});
  }

  async function steerTurn(
    projectId: string,
    leadId: string | null,
    text: string,
    messageIds: readonly string[],
  ): Promise<{ steered: boolean; outcome?: LeadTurnSteerOutcome; requestId?: string; reason?: string }> {
    const key = scopeKey(projectId, leadId);
    const active = activeTurns.get(key);
    if (!active || active.terminalLocked || active.cancel.signal.aborted || !nodes.connected(active.machineId) || !sameMachine(active)) {
      return { steered: false, outcome: 'rejected', reason: 'not_running' };
    }
    const adapter = registeredAdapter(active.executor);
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
      const res = await nodes.send(active.machineId, { kind: 'lead_turn_steer', turn_id: active.turnId, text, request_id: requestId },
        commandTimeout(8_000), () => sameMachine(active)) as NodeLeadTurnSteerResult;
      const resolvedId = typeof res?.request_id === 'string' && res.request_id !== '' ? res.request_id : requestId;
      if (resolvedId !== requestId) {
        const entry = active.steers.get(requestId);
        if (entry) { active.steers.delete(requestId); active.steers.set(resolvedId, entry); }
      }
      if (res?.steered === true) {
        const entry = active.steers.get(resolvedId);
        if (entry) entry.settled = true;
        leadTurnAuth.attachMessages(active.turnId, messageIds);
        return { steered: true, outcome: 'accepted', requestId: resolvedId };
      }
      const outcome: LeadTurnSteerOutcome = res?.outcome ?? (res?.reason === 'timeout' || res?.reason === 'in_flight' ? 'unknown' : 'rejected');
      if (outcome === 'rejected') active.steers.delete(resolvedId);
      return { steered: false, outcome, requestId: resolvedId, ...(res?.reason ? { reason: res.reason } : {}) };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const definitelyNotDelivered = (err instanceof NodeCommandTimeout && err.phase === 'queued') || err instanceof NodeRefused || /不认识的命令/.test(msg);
      if (definitelyNotDelivered) {
        active.steers.delete(requestId);
        return { steered: false, outcome: 'rejected', requestId, reason: /不认识的命令/.test(msg) ? 'unsupported' : msg };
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

  function isValidProcessEvents(value: unknown): value is NodeLeadTurnProcessEvent[] {
    return Array.isArray(value) && value.every((item) => {
      if (item === null || typeof item !== 'object') return false;
      const each = item as NodeLeadTurnProcessEvent;
      return Number.isSafeInteger(each.seq) && each.seq >= 0
        && each.event !== null && typeof each.event === 'object' && typeof (each.event as { kind?: unknown }).kind === 'string'
        && (each.has_output === undefined || each.has_output === true)
        && (each.output_bytes === undefined || (Number.isSafeInteger(each.output_bytes) && each.output_bytes >= 0));
    });
  }

  async function pollStatus(active: ActiveRemoteTurn, projectId: string, timeout: number, eventAfter?: number) {
    let outcome: LeadPollOutcome = 'preflight_disconnected';
    let elapsed = 0;
    let status: NodeLeadTurnStatusResult | undefined;
    if (nodes.connected(active.machineId) && sameMachine(active)) {
      const started = performance.now();
      try {
        const answer = await nodes.send(active.machineId, {
          kind: 'lead_turn_status',
          turn_id: active.turnId,
          ...(eventAfter !== undefined && eventAfter >= 0 ? { event_after: eventAfter } : {}),
        }, timeout, () => sameMachine(active));
        const candidate = answer as NodeLeadTurnStatusResult | undefined;
        if (sameMachine(active) && candidate?.turn_id === active.turnId && LEAD_POLL_REPLIES.includes(candidate.state)
          && (candidate.final_text === undefined || typeof candidate.final_text === 'string')
          && (candidate.draft === undefined || typeof candidate.draft === 'string')
          && (candidate.error === undefined || typeof candidate.error === 'string')
          && (candidate.session_ref == null || typeof candidate.session_ref === 'string')
          && (candidate.executor_version == null || typeof candidate.executor_version === 'string')
          && (candidate.context_tokens == null || Number.isFinite(candidate.context_tokens))
          && (candidate.exit_code == null || Number.isInteger(candidate.exit_code))
          && (candidate.exit_observed === undefined || candidate.exit_observed === true && candidate.exit_code !== undefined)
          && (candidate.result_unknown === undefined || candidate.result_unknown === true && candidate.state === 'failed')
          && (candidate.init_seen === undefined || typeof candidate.init_seen === 'boolean')
          && (candidate.resumed === undefined || typeof candidate.resumed === 'boolean')
          && (candidate.quota_tool_activity === undefined || typeof candidate.quota_tool_activity === 'boolean')
          && (candidate.error_kind === undefined
            || candidate.error_kind === 'transient_network' || candidate.error_kind === 'request_rejected')
          && (candidate.confirmed_receipts === undefined || Array.isArray(candidate.confirmed_receipts)
            && candidate.confirmed_receipts.every((id) => typeof id === 'string'))
          && (candidate.steer_outcomes === undefined || isValidSteerOutcomes(candidate.steer_outcomes))
          && (candidate.usage === undefined || isValidUsage(candidate.usage))
          && (candidate.events === undefined || isValidProcessEvents(candidate.events))
          && (candidate.events_first_seq === undefined || (Number.isSafeInteger(candidate.events_first_seq) && candidate.events_first_seq >= 0))
          && (candidate.events_dropped === undefined || (Number.isSafeInteger(candidate.events_dropped) && candidate.events_dropped >= 0))) {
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

  async function stoppedStatus(active: ActiveRemoteTurn, projectId: string, observe: (status: NodeLeadTurnStatusResult) => void, cursor?: () => number | undefined) {
    let sent = await active.stopping;
    let immediateRetry = true;
    const remaining = () => (active.stopDeadline ?? 0) - performance.now();
    while (remaining() > 0 && sameMachine(active)) {
      if (sent === 'unconfirmed') {
        active.stopping = requestStop(active, Math.max(1, Math.min(remaining(), STOP_REQUEST_MS)));
        sent = await active.stopping;
      }
      if (remaining() <= 0) break;
      const status = await pollStatus(active, projectId, Math.max(1, remaining()), cursor?.());
      if (remaining() <= 0) break;
      if (status) {
        observe(status);
        // A live reply can be the only contact before the stop budget expires. Do not
        // sleep through it, but keep normal pacing if the node repeatedly refuses.
        if (status.state === 'running' && sent !== 'accepted' && immediateRetry) {
          sent = 'unconfirmed';
          immediateRetry = false;
          continue;
        }
        if (status.state === 'missing' && sent !== 'accepted') sent = 'unconfirmed';
        if (status.state !== 'running' && status.state !== 'missing') {
          active.exitVerified = status.exit_observed;
          if (active.exitVerified && sent !== 'accepted') stops.forget(active);
          return status;
        }
      }
      await timers.setTimeout(Math.max(0, Math.min(pollIntervalMs, remaining())));
      immediateRetry = true;
    }
    return undefined;
  }

  const runner: RemoteLeadTurnRunner = {
    shouldHandle,
    ...(options.resolveLaunch ? { resolveLaunch: options.resolveLaunch } : {}),
    async runTurn(args) {
      const key = scopeKey(args.projectId, args.leadId);
      const notDelivered = (error: string, extra?: { executionSuspended?: true }) => ({ ok: false as const, replied: false as const, notDelivered: true as const, toolsAdmitted: 0, ...extra, error });
      if (activeTurns.has(key)) return { ok: false, replied: false, outcomeUnknown: true, error: '原托管回合仍在运行或核实中' };
      if ((args.spec.target && args.spec.target.machineUid !== args.machineUid) || !sameMachine({ machineId: args.machineId, machineUid: args.machineUid })) {
        return notDelivered('托管机器的登记已变化');
      }
      const executor = args.spec.executor;
      if (!isRouterExecutor(executor)) return notDelivered(routerRoleProblem(executor ?? '') ?? '执行器不能担任负责人');
      const adapter = registeredAdapter(executor), requiresRouteV1 = requiresLeadRouteV1(adapter);
      // Wave 2E-6: authorize execution isolation before issuing any turn token, credential, or node command.
      const messages = [args.message, ...args.attached], messageIds = messages.map(m => m.id);
      const batchOrigin = ledger.policy.resolveBatchPolicy(messageIds, messages).origin;
      const snapshot = args.executionRequest === undefined ? undefined : parseExecutionRequestSnapshot(args.executionRequest);
      const resolvedOrigin: RequestOrigin = snapshot ? mergeOrigins([snapshot.origin, batchOrigin]) : batchOrigin;
      const turnLocalAccess = localAccessForTurn(args.localAccess, resolvedOrigin);
      const nodeController = () => turnLocalAccess === 'controller' && nodes.connected(args.machineId) && nodes.reportedCapabilities?.(args.machineId)?.controller_turns === true;
      let lead;
      try { lead = requireLeadAccess(executor, turnLocalAccess, nodeController()); }
      catch (err) { return notDelivered(String(err) + (turnLocalAccess === 'controller' && !nodeController() ? '，节点客户端尚未声明支持本机执行权（controller）' : '')); }
      if (!nodes.supportsLeadTurns?.(args.machineId)) return notDelivered('ACCESS_MODE_UNSUPPORTED：节点未声明支持托管负责人');
      if (checkNodeLeadRouteNegotiation({ requiresRouteV1, nodeLeadRouteV1Cap: nodes.reportedCapabilities?.(args.machineId)?.lead_route_v1 }).action === 'queue') {
        return notDelivered('NODE_CAPABILITY_MISSING：节点未声明支持托管线路 v1，消息已排队等待');
      }
      if (ledger.policy.isScopePaused(args.projectId, args.leadId)) return notDelivered('作用域已暂停，托管回合未启动');
      const executionRequest: ExecutionRequestSnapshot = snapshot
        ? parseExecutionRequestSnapshot({ ...snapshot, origin: resolvedOrigin })
        : parseExecutionRequestSnapshot(resolvedOrigin === 'external'
          ? { origin: 'external', sessionOrigin: null, requestedCapabilities: ['read_query'], nativeReadonlyTools: false, hasTypedQueryFallback: true }
          : { origin: resolvedOrigin, sessionOrigin: null, requestedCapabilities: ['read_query', 'filesystem_read', 'filesystem_write', 'subprocess_write'], nativeReadonlyTools: false, hasTypedQueryFallback: false });
      const targetMachine = ledger.getMachine(args.machineId);
      const adapterIsolation = options.adapterIsolationFor ? (options.adapterIsolationFor(executor) ?? null) : executorIsolationCapability(executor);
      const executionAuth = authorizeNodeExecution({
        request: executionRequest, nodeId: targetMachine?.nodeId ?? args.machineUid,
        capabilities: nodes.reportedIsolation?.(args.machineId) ?? null, trust: targetMachine?.externalIsolationTrust ?? null,
        adapterIsolation, now: options.now,
      });
      if (executionAuth.decision === 'denied') return { ok: false, replied: false, executionDenied: true, error: `执行隔离拒绝：${executionAuth.reasons.join(', ') || 'EXTERNAL_ISOLATION_DENIED'}` };
      if (executionAuth.decision === 'suspend_unisolated') return notDelivered(`外部请求隔离未就绪，已挂起：${executionAuth.reasons.join(', ') || 'CAPABILITIES_UNSUPPORTED'}`, { executionSuspended: true });
      const isolatedLaunch = executionAuth.decision === 'isolated_native_readonly' ? executionAuth.launchSpec : null;
      if (executionAuth.decision === 'isolated_native_readonly' && isolatedLaunch === null) return notDelivered('外部请求缺少合法隔离启动规范，已挂起', { executionSuspended: true });
      const isIsolated = executionAuth.decision === 'isolated_native_readonly';
      if (isIsolated && args.spec.modelSelection) return notDelivered('外部隔离执行器无法应用指定模型和强度，消息保留在队列中', { executionSuspended: true });
      if (requiresRouteV1 && executionAuth.decision !== 'standard_trusted') return notDelivered('托管线路 v1 仅允许受信来源执行，外部请求已挂起', { executionSuspended: true });
      const isTypedQueryOnly = executionAuth.decision === 'host_typed_query_only';

      const rawSpec = args.spec as RouteAwareRouterLaunch;
      if (rawSpec.route === null) return notDelivered(leadRouteErrorMessage(requiresRouteV1 ? 'route_required' : 'route_unexpected'));
      if (requiresRouteV1 && rawSpec.baseUrl !== undefined) return notDelivered(leadRouteErrorMessage('ambiguous_route_source'));
      const launchPolicy = checkLeadRouteLaunchPolicy({
        requiresRouteV1, route: rawSpec.route, expectedExecutor: executor,
        ...(rawSpec.account !== undefined ? { expectedLoginId: rawSpec.account } : {}), legacyBaseUrl: rawSpec.baseUrl,
      });
      if (!launchPolicy.ok) return notDelivered(launchPolicy.message);
      let frozenRoute: LeadRoute | undefined;
      let frozenTierText: string | undefined;
      let credEnv: string | undefined;
      if (launchPolicy.value.mode === 'v1') {
        credEnv = lead.credentialEnvVar?.();
        if (!credEnv || !ENV_NAME.test(credEnv) || typeof rawSpec.token !== 'string' || rawSpec.token.length === 0) return notDelivered('托管线路 v1 缺少有效登录凭据或环境变量声明');
        const checkedRoute = validateV1RouteForTurn(adapter!, launchPolicy.value.route, rawSpec.tier, executor, rawSpec.account);
        if (!checkedRoute.ok) return notDelivered(checkedRoute.message);
        frozenRoute = checkedRoute.route;
        frozenTierText = checkedRoute.tierText;
      }
      const routeAccountId = rawSpec.account ?? frozenRoute?.stamp.login_id;
      const frozenLoginVersion = rawSpec.loginVersion ?? (frozenRoute && options.logins && routeAccountId ? ledger.loginConfigVersion(routeAccountId) : undefined);
      if (rawSpec.loginVersion !== undefined && routeAccountId && ledger.loginConfigVersion(routeAccountId) !== rawSpec.loginVersion) return notDelivered('登录配置版本已变化，已取消本次启动');
      const initialAttemptSeq = ledger.messageAttemptSeq(args.message.id);
      let storedMsgScope: { projectId: string | null; leadId: string | null } | undefined;
      try {
        const row = ledger.getMessage(args.message.id);
        if (row.project_id !== null && (row.project_id !== args.projectId || (row.lead_id ?? null) !== args.leadId)) {
          return notDelivered('消息所属项目或分管已变化');
        }
        storedMsgScope = { projectId: row.project_id, leadId: row.lead_id ?? null };
      } catch { /* synthetic message in tests */ }
      const initialTurnModelJson = JSON.stringify(ledger.turnModel(args.projectId, args.leadId));

      const turnId = ulid();
      const expiresAt = now() + args.turnTimeoutMs;
      const deadline = performance.now() + args.turnTimeoutMs;
      const pauseEpoch = ledger.policy.pauseEpochTokenFor(args.projectId, args.leadId);
      const toolsToken = leadTurnAuth.issue({
        turnId, projectId: args.projectId, leadId: args.leadId, machineId: args.machineId, machineUid: args.machineUid,
        messageId: args.message.id, messageIds, contextId: args.context.id, pauseEpoch, mountedTools: args.mountedTools, ttlMs: args.turnTimeoutMs,
      });

      const credAnswer: NodeLeadTurnCredentialAnswer = frozenRoute
        ? { tools_token: toolsToken, credential_env: credEnv!, credential_value: rawSpec.token!, lead_route: frozenRoute }
        : {
          tools_token: toolsToken,
          // `noHostCredentials`: never deliver host account credentials to an isolated external turn.
          ...(!isIsolated && rawSpec.token ? { credential_env: lead.credentialEnvVar?.(), credential_value: rawSpec.token } : {}),
          ...(!isIsolated && rawSpec.baseUrl ? { base_url: rawSpec.baseUrl } : {}),
        };
      // A start command can outlive its grant. Check the effective access, pause epoch, attempt,
      // login version, and frozen v1 route stamp before handing out credentials or admitting tools.
      const { projectId, leadId, machineId, machineUid } = args;
      const valid = () => {
        if (now() >= expiresAt) return false;
        const cur = activeTurns.get(key);
        if (!cur || cur.turnId !== turnId || cur.stopping || cur.terminalLocked || cur.cancel.signal.aborted) return false;
        try {
          const curAdapter = registeredAdapter(executor);
          if (!nodes.connected(machineId) || !nodes.supportsLeadTurns?.(machineId) || requiresLeadRouteV1(curAdapter) !== requiresRouteV1
            || requireLeadAccess(executor, turnLocalAccess, nodeController()) !== lead) return false;
          if (requiresRouteV1 && checkNodeLeadRouteNegotiation({ requiresRouteV1: true, nodeLeadRouteV1Cap: nodes.reportedCapabilities?.(machineId)?.lead_route_v1 }).action !== 'proceed_v1') return false;
          if (ledger.policy.isScopePaused(projectId, leadId)) return false;
          ledger.policy.verifyCurrentPauseEpoch(pauseEpoch, projectId, leadId);
          if (leadId !== null) {
            const leadRow = ledger.findLead(leadId);
            if (!leadRow || leadRow.project_id !== projectId || leadRow.state === 'retired') return false;
          }
          if (ledger.messageAttemptSeq(args.message.id) !== initialAttemptSeq) return false;
          if (storedMsgScope) {
            const curMsg = ledger.getMessage(args.message.id);
            if (curMsg.project_id !== storedMsgScope.projectId || (curMsg.lead_id ?? null) !== storedMsgScope.leadId) return false;
          }
          if (ledger.policy.resolveBatchPolicy(messageIds, messages).origin !== batchOrigin) return false;
        } catch { return false; }
        const placement = shouldHandle(projectId, leadId);
        if (placement.mode !== 'machine' || placement.machineUid !== machineUid || placement.machineId !== machineId ||
            localAccessForTurn(placement.localAccess, resolvedOrigin) !== turnLocalAccess) return false;
        if (!rawSpec.target && !rawSpec.account && !frozenRoute) return true;
        if (rawSpec.account && (ledger.quotaGeneration(rawSpec.account) !== rawSpec.loginGeneration ||
            ledger.accountCredentialRef(rawSpec.account) !== (rawSpec.credentialRef ?? null))) return false;
        if (frozenLoginVersion !== undefined && routeAccountId && ledger.loginConfigVersion(routeAccountId) !== frozenLoginVersion) return false;
        if (frozenRoute) {
          if (JSON.stringify(ledger.turnModel(projectId, leadId)) !== initialTurnModelJson) return false;
          if (!options.logins) return true;
          const target = routerTargetReader(ledger, options.logins, nodes)(projectId, leadId, routerScopeChoice(ledger, projectId, leadId));
          if (target.problem || target.machineUid !== machineUid || target.account_id !== (routeAccountId ?? null) || target.executor !== executor) return false;
          const curLogin = routeAccountId ? options.logins.get(routeAccountId) : undefined;
          const curTier = curLogin ? routerModelTier(curLogin, target.tier ?? '', target.model_view?.selection ?? null, target.model_view?.models ?? []) : undefined;
          return curTier?.text === frozenTierText && verifyLiveV1Route(registeredAdapter(executor), curLogin, curTier, executor, frozenRoute.stamp);
        }
        if (!options.logins) return false;
        const target = routerTargetReader(ledger, options.logins, nodes)(projectId, leadId, routerScopeChoice(ledger, projectId, leadId));
        return !target.problem && target.machineUid === machineUid && target.account_id === (rawSpec.account ?? null) && target.executor === executor;
      };
      const pending: PendingTurnCredential = {
        machineId, machineUid, answer: credAnswer, valid,
        ...(frozenRoute ? { routeStamp: frozenRoute.stamp, tierText: frozenTierText } : {}),
      };
      const admittedCount = () => pending.admittedBeforeRevocation ?? leadTurnAuth.admittedCount(turnId);

      const reportedExecVersion = args.spec.executorVersion
        ?? nodes.reportedExecutors?.(args.machineId)?.executors.find((each) => each.executor === executor)?.version ?? null;
      const active: ActiveRemoteTurn = {
        turnId, expiresAt, executor,
        executorVersion: typeof reportedExecVersion === 'string' && reportedExecVersion.trim() !== '' ? reportedExecVersion.trim() : null,
        initSeen: false, machineId: args.machineId, machineUid: args.machineUid,
        cancel: new AbortController(), pollWake: new AbortController(), steers: new Map(),
      };
      activeTurns.set(key, active);
      pendingCredentials.set(turnId, pending);
      if (frozenRoute && options.logins && !valid()) {
        snapshotAndRevoke(turnId);
        activeTurns.delete(key);
        return notDelivered('托管线路或登录授权在启动前已变更');
      }
      const cancelled = new Promise<undefined>(resolve => {
        active.cancel.signal.addEventListener('abort', () => resolve(undefined), { once: true });
      });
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
          : args.spec.target ? args.spec.target.cwd.path : machineRouterCwd(ledger.projectSources(args.projectId), args.machineUid, args.leadId ? ledger.findLead(args.leadId)?.default_source_id : null).path;
        const startAskedAt = performance.now();
        let undelivered: string | undefined;
        const startResult = await Promise.race([cancelled, nodes.send(
          args.machineId,
          {
            kind: 'lead_turn_start',
            turn_id: turnId,
            attempt_seq: initialAttemptSeq,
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
            ...(frozenRoute ? { lead_route: frozenRoute.stamp, tier_text: frozenTierText! } : args.spec.tier?.text ? { tier_text: args.spec.tier.text } : {}),
            tools_names: args.mountedTools?.map(tool => tool.name) ?? options.toolNamesFor(args.projectId, args.leadId),
            timeout_ms: args.turnTimeoutMs,
          },
          Math.max(1, Math.min(commandTimeout(60_000), deadline - startAskedAt)),
          () => sameMachine(pending) && valid(),
        ).then((answer) => answer as NodeLeadTurnStartResult, (error: unknown) => {
          if ((error instanceof NodeAway || error instanceof NodeCommandTimeout) && error.phase === 'queued') {
            undelivered = error.message;
            return undefined;
          }
          // The original start may already be running. Query its ID and do not resend it.
          if (!active.cancel.signal.aborted) unknown(startAskedAt);
          return undefined;
        })]);

        if (!active.cancel.signal.aborted && undelivered !== undefined) {
          return { ok: false, replied: false, notDelivered: true, toolsAdmitted: 0, error: undelivered };
        }
        if (!active.cancel.signal.aborted && startResult?.turn_id === turnId && startResult.started === false) {
          return {
            ok: false,
            replied: false,
            initSeen: false,
            resumed: Boolean(args.context.session_ref),
            toolsAdmitted: admittedCount(),
            error: startResult?.error ?? `机器 ${args.machineId} 拒绝启动托管回合`,
          };
        }

        const confirmedReceipts = new Set<string>();
        const confirmNewReceipts = (receipts?: readonly string[]): void => {
          if (!Array.isArray(receipts)) return;
          for (const callId of receipts) {
            if (typeof callId !== 'string' || !callId || confirmedReceipts.has(callId)) continue;
            addBoundedSet(confirmedReceipts, callId, 2048);
            try { ledger.confirmRouterCall(args.projectId, args.message.id, args.context.id, callId); } catch { /* best-effort */ }
          }
        };

        let lastDraft = '';
        let runningReplies = 0;
        const seqTracker = createContiguousSeqTracker<NodeLeadTurnProcessEvent>({ maxPending: LEAD_PROCESS_LIMITS.maxEventsPerTurn });
        const deliverEvents = (update?: NodeLeadTurnStatusResult, flush = false): boolean => {
          const events = flush ? [] : (update?.events ?? []);
          const hasBatch = events.length > 0;
          const hasWindowMeta = update?.events_first_seq !== undefined || (update?.events_dropped ?? 0) > 0;
          if (!hasBatch && !hasWindowMeta && !flush) return false;
          const pushed = seqTracker.push(
            events.map((each) => ({ seq: each.seq, value: each })),
            {
              ...(update?.events_first_seq !== undefined ? { firstSeq: update.events_first_seq } : {}),
              ...(update?.events_dropped !== undefined ? { initialDropped: update.events_dropped } : {}),
              ...(flush ? { flush: true } : {}),
            },
          );
          if (pushed.ready.length === 0 && pushed.droppedGaps === 0) return false;
          args.onProcessEvents?.({
            turnId,
            machineId: active.machineId,
            events: pushed.ready.map((each) => each.value),
            ...(update?.events_first_seq !== undefined ? { firstSeq: update.events_first_seq } : {}),
            ...(update?.events_dropped ? { dropped: update.events_dropped } : {}),
            ...(flush ? { flush: true } : {}),
          });
          return true;
        };
        // What the turn has reported using so far: the machine adds it up, so the last status
        // seen is the fullest. It rides home with whatever ends the turn — a completed turn, an
        // interrupted one, and one whose result the host stopped waiting for alike: what it
        // used, it used (docs/design/usage.md §2).
        let reportedUsage: Usage[] | undefined;
        // Lock settlement from the first verified terminal reply; any optional gap catch-up is
        // strictly process-only, capped at 1 short poll within remaining budget, and never re-enters
        // execution polling or alters the settled outcome.
        const settleTerminal = async (terminal: NodeLeadTurnStatusResult) => {
          const toolsAdmitted = admittedCount();
          const shared = {
            turnId, resumed: terminal.resumed ?? wasResumed, toolsAdmitted,
            ...(terminal.exit_code !== undefined ? { exitCode: terminal.exit_code } : {}),
            ...(reportedUsage ? { usage: reportedUsage } : {}),
          };
          const outcome = terminal.state === 'completed'
            ? (() => {
              const finalText = terminal.final_text ?? lastDraft;
              return {
                ok: true as const, replied: finalText.trim() !== '', finalText, initSeen: terminal.init_seen ?? true, ...shared,
                confirmed: terminal.confirmed, version: terminal.executor_version ?? undefined,
                ...(terminal.session_ref ? { sessionRef: terminal.session_ref } : {}),
                ...(typeof terminal.context_tokens === 'number' ? { contextTokens: terminal.context_tokens } : {}),
              };
            })()
            : terminal.state === 'interrupted'
              ? {
                ok: false as const, replied: false as const, initSeen: terminal.init_seen ?? lastInitSeen, ...shared,
                ...(terminal.exit_observed ? { interrupted: true as const } : { outcomeUnknown: true as const }),
                error: terminal.exit_observed ? terminal.error ?? '托管回合已中断' : '未核实托管执行器已退出，回合结果待核实',
              }
              : {
                ok: false as const, replied: false as const, initSeen: terminal.init_seen ?? lastInitSeen, ...shared,
                ...(terminal.result_unknown ? { outcomeUnknown: true as const } : {}),
                ...(terminal.quota_tool_activity !== undefined ? { errorKind: 'quota' as const, toolActivity: terminal.quota_tool_activity }
                  : terminal.error_kind ? { errorKind: terminal.error_kind } : {}),
                error: terminal.error ?? '托管回合执行失败',
              };
          active.terminalLocked = true;
          if (terminal.state !== 'interrupted' || terminal.exit_observed) active.exitVerified = true;
          snapshotAndRevoke(turnId);
          if (seqTracker.hasGap()) {
            const catchUpMs = Math.min(TERMINAL_GAP_CATCHUP_MS, commandTimeout(TERMINAL_GAP_CATCHUP_MS), Math.floor(bounds() - performance.now()));
            let flushMeta: NodeLeadTurnStatusResult = terminal;
            if (catchUpMs > 0 && !active.cancel.signal.aborted && nodes.connected(active.machineId) && sameMachine(active)) {
              const catchUp = await Promise.race([cancelled, pollStatus(active, args.projectId, catchUpMs, seqTracker.cursor())]);
              if (catchUp && catchUp.state !== 'missing') {
                deliverEvents(catchUp);
                flushMeta = catchUp;
              }
            }
            if (seqTracker.hasGap()) deliverEvents(flushMeta, true);
          }
          return outcome;
        };

        while (!active.cancel.signal.aborted && performance.now() < bounds()) {
          const wake = active.pollWake.signal;
          const askedAt = performance.now();
          const status = await Promise.race([cancelled, pollStatus(active, args.projectId,
            Math.max(1, Math.min(commandTimeout(15_000), bounds() - askedAt)), seqTracker.cursor())]);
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
                if (settled.status === 'accepted') leadTurnAuth.attachMessages(active.turnId, entry.messageIds);
              }
            }
            args.onSteerOutcomes?.(status.steer_outcomes);
          }

          const sawNewEvents = deliverEvents(status);
          if (typeof status.draft === 'string' && status.draft !== lastDraft && status.draft.length >= lastDraft.length) {
            lastDraft = status.draft;
            args.onDraft(lastDraft);
          }
          if (status.state === 'completed' || status.state === 'interrupted' || status.state === 'failed') return await settleTerminal(status);
          runningReplies = sawNewEvents ? 1 : Math.min(runningReplies + 1, 3);
          const interval = Math.min(pollIntervalMs * runningReplies, commandTimeout(15_000), deadline - performance.now());
          await timers.setTimeout(Math.max(0, interval), undefined, { signal: AbortSignal.any([wake, active.cancel.signal]) }).catch(() => {});
          if (wake.aborted) runningReplies = 0;
        }

        const toolsAdmitted = admittedCount();
        if (active.cancel.signal.aborted) {
          let lastStopUpdate: NodeLeadTurnStatusResult | undefined;
          const status = await stoppedStatus(active, args.projectId, update => {
            lastStopUpdate = update;
            confirmNewReceipts(update.confirmed_receipts);
            deliverEvents(update);
            reportedUsage = update.usage ?? reportedUsage;
          }, () => seqTracker.cursor());
          if (seqTracker.hasGap()) deliverEvents(lastStopUpdate, true);
          const interrupted = status?.state === 'interrupted' && status.exit_observed === true;
          return {
            ok: false, replied: false, turnId, toolsAdmitted,
            ...(interrupted ? { interrupted: true, exitCode: status.exit_code } : { outcomeUnknown: true }),
            initSeen: status?.init_seen ?? lastInitSeen, resumed: status?.resumed ?? wasResumed,
            ...(reportedUsage ? { usage: reportedUsage } : {}),
            error: interrupted ? '托管回合已中断' : '未核实托管回合已停止，回合结果待核实',
          };
        }
        const graceExpired = bounds() < deadline;
        trace(graceExpired ? 'disconnect_grace_expired' : 'deadline_expired');
        if (graceExpired) await stopTurn(args.projectId, args.leadId);
        else if (sameMachine(active)) {
          // Preserve the one-shot timeout command. It never creates a retry window.
          snapshotAndRevoke(turnId);
          await nodes.send(active.machineId, { kind: 'lead_turn_stop', turn_id: turnId },
            commandTimeout(STOP_REQUEST_MS), () => sameMachine(active)).catch(() => {});
        }
        return {
          ok: false, replied: false, outcomeUnknown: true, turnId, initSeen: lastInitSeen, resumed: wasResumed,
          toolsAdmitted, ...(reportedUsage ? { usage: reportedUsage } : {}),
          error: graceExpired ? '托管回合失联超过宽限期，回合结果待核实' : '托管回合超时，回合结果待核实',
        };
      } catch (error) {
        await stopTurn(args.projectId, args.leadId);
        throw error;
      } finally {
        snapshotAndRevoke(turnId);
        if (activeTurns.get(key)?.turnId === turnId) activeTurns.delete(key);
        if (active.stopping && !active.exitVerified && (await active.stopping) !== 'accepted') stops.defer(active);
      }
    },
    stopTurn,
    steerTurn,
  };

  async function readTurnOutput(machineId: string, turnId: string, callId: string): Promise<NodeLeadTurnOutputResult | null> {
    if (!nodes.connected(machineId)) return null;
    try {
      const answer = await nodes.send(machineId, { kind: 'lead_turn_output', turn_id: turnId, call_id: callId }, commandTimeout(10_000));
      const res = answer as NodeLeadTurnOutputResult | undefined;
      if (!res || res.turn_id !== turnId || res.call_id !== callId || typeof res.found !== 'boolean') return null;
      return res;
    } catch {
      return null;
    }
  }

  return { runner, shouldHandle, credentialForTurn, readTurnOutput, recordStop, onNodePoll, stopTurn, steerTurn, activeCount: (): number => activeTurns.size };
}

export type RemoteLeadTurns = ReturnType<typeof createRemoteLeadTurns>;
