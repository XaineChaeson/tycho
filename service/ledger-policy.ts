// Runtime policy coordinator (Wave 2E-5): bridges the Wave 2C pure policy engines
// (`service/execution-policy.ts`, `service/agent-events.ts`) and the v67 SQLite persistence ports
// (`service/ledger-policy-store.ts`) to the live Tycho `Db` (`db.sqlite`).
//
// Responsibilities owned here (one authoritative place per concern):
//   - Canonical agent/thread/budget keys matching `project-home-guard.ts` & `project-home-transfer.ts`;
//   - Live `AgentHierarchy` projection (project -> lead) with strict project ∩ lead `ActionKind` grants;
//   - Monotonic `pause_epoch` vectors across global, project, and domain-lead layers;
//   - Idempotent event acceptance (`acceptEvent`), batch provenance (`external > owner > internal`),
//     privilege-domain classification, and honest legacy v66 message backfill on first take;
//   - Dual hard circuit breaker admission/settlement with single-generation interrupt emission and
//     conservative Run-end classification (unknown/ambiguous causes are never guessed as technical);
//   - Approval question registration & single-consumption revision tracking preserving `external` taint.
import type { Ctx, Db } from './db.ts';
import { nowIso, writeChange } from './db.ts';
import { ulid } from './ids.ts';
import {
  OWNER_CHANNELS,
  PROJECT_MESSAGE_CHANNEL,
  TRIGGER_CHANNEL,
  projectMessageMetaOf,
  projectMessageOriginOf,
  projectMessageReplyMetaOf,
  type ProjectMessageOrigin,
} from '../shared/triggers.ts';
import {
  ACTION_KINDS,
  DEFAULT_BREAKER_CONFIG,
  EXTERNAL_ALLOWED_ACTIONS,
  PolicyError,
  authorizeAction,
  breakerScopeKey,
  createCircuitBreaker,
  isActionKind,
  isEventOrigin,
  isEffectivelyPaused,
  isTechnicalFailureReason,
  mergeOrigins,
  pauseGlobal,
  pauseEpochToken,
  resumeGlobal,
  verifyPauseEpoch,
  type ActionAuthorization,
  type ActionKind,
  type AgentHierarchy,
  type AgentHierarchyNode,
  type BreakerConfig,
  type BreakerDecision,
  type BreakerScope,
  type BreakerSnapshot,
  type Clock,
  type EventKind,
  type EventOrigin,
  type GlobalPauseState,
  type PauseEpochToken,
  type RunEnd,
  type TechnicalFailureReason,
} from './execution-policy.ts';
import {
  effectiveAgentGrants,
  externalAcceptanceKey,
  type AcceptEventResult,
  type AcceptedEvent,
  type QuestionAnswerConsumption,
  type QuestionRecord,
} from './agent-events.ts';
import {
  createLedgerBreakerStore,
  createLedgerCircuitBreaker,
  createLedgerEventStore,
  withWriteTransaction,
  type AcceptedEventLedgerRecord,
  type ConsumeQuestionLedgerOptions,
  type LedgerBreakerStore,
  type LedgerEventStore,
  type QuestionProjection,
} from './ledger-policy-store.ts';
import type { MessageRow } from './messages.ts';
import type { ExitKind, SettleOptions } from './ledger.ts';

export const SERVICE_AGENT_ID = 'service';
export const GLOBAL_PAUSE_EPOCH_KEY = 'pause.epoch';
export const GLOBAL_PAUSE_USER_KEY = 'pause.user';

export const projectAgentId = (projectId: string): string => `project:${projectId}`;
export const leadAgentId = (projectId: string, leadId: string): string => `project:${projectId}:lead:${leadId}`;
export const agentIdFor = (projectId: string | null | undefined, leadId?: string | null): string =>
  !projectId ? SERVICE_AGENT_ID : leadId ? leadAgentId(projectId, leadId) : projectAgentId(projectId);
export const threadKeyForTask = (taskId: string): string => `task:${taskId}`;
export const threadKeyForSegment = (segmentId: string): string => `segment:${segmentId}`;
export const budgetKeyForScope = (projectId: string | null | undefined, leadId?: string | null): string =>
  agentIdFor(projectId, leadId);

// Baseline actions every project/lead agent holds before fine-grained project grants (`integrate` ->
// `merge`, `release` -> `release`) are layered on top. `accept` stays a fine-grained GrantId gate
// checked by `acceptTask`/`requireGrant` alongside this ActionKind set.
export const BASE_AGENT_ACTION_GRANTS: readonly ActionKind[] = [
  'read_query',
  'cross_agent_read',
  'reply',
  'ask_user',
  'wiki_write',
  'direct_write',
  'delegate_write',
  'schedule_write',
  'settle_run',
];

export function actionGrantsFromGrantIds(grantIds: readonly string[]): ActionKind[] {
  const grants: ActionKind[] = [...BASE_AGENT_ACTION_GRANTS];
  if (grantIds.includes('integrate')) grants.push('merge');
  if (grantIds.includes('release')) grants.push('release');
  return grants;
}

export interface SnapshotPolicyMeta {
  readonly version: 1;
  readonly agent_id: string;
  readonly origin: EventOrigin;
  readonly event_id: string | null;
  readonly root_event_id: string | null;
  readonly event_constraints: readonly ActionKind[];
  readonly pause_epoch: PauseEpochToken;
  readonly budget_key: string;
  readonly breaker_generation: number | null;
  readonly probe_lease_id: string | null;
  readonly probe_run_id: string | null;
}

export function parseSnapshotPolicy(raw: unknown): SnapshotPolicyMeta | null {
  let obj: unknown = raw;
  if (typeof raw === 'string') {
    try {
      obj = JSON.parse(raw);
    } catch {
      return null;
    }
  }
  if (obj === null || typeof obj !== 'object' || Array.isArray(obj)) return null;
  const candidate = Object.hasOwn(obj, 'policy') ? (obj as { policy?: unknown }).policy : obj;
  if (candidate === null || candidate === undefined || typeof candidate !== 'object' || Array.isArray(candidate)) {
    return null;
  }
  const p = candidate as Record<string, unknown>;
  if (p.version !== 1) return null;
  if (typeof p.agent_id !== 'string' || p.agent_id.length === 0) return null;
  if (!isEventOrigin(p.origin)) return null;
  if (typeof p.pause_epoch !== 'string' || p.pause_epoch.length === 0) return null;
  if (typeof p.budget_key !== 'string' || p.budget_key.length === 0) return null;
  const constraints = Array.isArray(p.event_constraints)
    ? p.event_constraints.filter(isActionKind)
    : [];
  return {
    version: 1,
    agent_id: p.agent_id,
    origin: p.origin,
    event_id: typeof p.event_id === 'string' && p.event_id.length > 0 ? p.event_id : null,
    root_event_id: typeof p.root_event_id === 'string' && p.root_event_id.length > 0 ? p.root_event_id : null,
    event_constraints: constraints,
    pause_epoch: p.pause_epoch,
    budget_key: p.budget_key,
    breaker_generation: typeof p.breaker_generation === 'number' && Number.isInteger(p.breaker_generation) ? p.breaker_generation : null,
    probe_lease_id: typeof p.probe_lease_id === 'string' && p.probe_lease_id.length > 0 ? p.probe_lease_id : null,
    probe_run_id: typeof p.probe_run_id === 'string' && p.probe_run_id.length > 0 ? p.probe_run_id : null,
  };
}

export interface BatchPolicy {
  readonly origin: EventOrigin;
  readonly eventId: string | null;
  readonly eventIds: readonly string[];
  readonly rootEventId: string | null;
  readonly eventConstraints: readonly ActionKind[];
  readonly crossProject: { readonly origin: ProjectMessageOrigin } | undefined;
  readonly privilegeDomain: string;
  readonly pauseEpoch: PauseEpochToken | null;
}

export function privilegeDomainOf(origin: EventOrigin, eventConstraints?: readonly ActionKind[]): string {
  if (origin === 'external') return 'external';
  if (origin === 'internal' && eventConstraints !== undefined) {
    const narrowed = BASE_AGENT_ACTION_GRANTS.some((action) => !eventConstraints.includes(action));
    if (narrowed) {
      return `internal:${[...new Set(eventConstraints)].sort().join(',')}`;
    }
  }
  return 'trusted';
}

export interface BreakerInterruptInfo {
  readonly scope: BreakerScope;
  readonly scopeKey: string;
  readonly generation: number;
  readonly reason: string;
  readonly openUntilAt: string | null;
  readonly retryAfterMs: number;
  readonly projectId: string | null;
  readonly leadId: string | null;
}

export interface LedgerPolicyOptions {
  readonly clock?: Clock;
  readonly breakerConfig?: () => Partial<BreakerConfig>;
  readonly onBreakerOpen?: (info: BreakerInterruptInfo) => void;
}

export function projectAndLeadFromAgentId(agentId: string): { projectId: string | null; leadId: string | null } {
  if (!agentId.startsWith('project:')) return { projectId: null, leadId: null };
  const rest = agentId.slice('project:'.length);
  const idx = rest.indexOf(':lead:');
  if (idx === -1) return { projectId: rest || null, leadId: null };
  return {
    projectId: rest.slice(0, idx) || null,
    leadId: rest.slice(idx + ':lead:'.length) || null,
  };
}

function parseJsonStringArray(raw: string | null | undefined): string[] {
  if (!raw) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === 'string') : [];
  } catch {
    return [];
  }
}

function intersectActions(a: readonly ActionKind[], b: readonly ActionKind[]): ActionKind[] {
  const allowed = new Set(b);
  return a.filter((item) => allowed.has(item));
}

export interface RunEndClassificationInput {
  readonly exitCode: number | null;
  readonly exitKind: ExitKind;
  readonly outcomeState: 'ready' | 'held' | 'waiting_person' | 'waiting_timer' | 'continue' | 'requeue';
  readonly stopIntent: boolean;
  readonly startupNetworkFailure: boolean;
  readonly opts: SettleOptions;
  readonly technicalReason?: TechnicalFailureReason;
}

// Conservative classification of a Run settlement into the circuit breaker's three-way `RunEnd`.
// Only explicit known technical failures count against the technical-failure ceiling; non-technical
// endings never count, and unknown/ambiguous reasons are never guessed into `technical_failure`.
export function classifyRunEnd(input: RunEndClassificationInput): RunEnd {
  const { exitCode, exitKind, outcomeState, stopIntent, startupNetworkFailure, opts, technicalReason } = input;
  if (technicalReason !== undefined && isTechnicalFailureReason(technicalReason)) {
    return { kind: 'technical_failure', reason: technicalReason };
  }
  const reasonText = (opts.reason ?? opts.workerNotStarted ?? '').trim();
  if (opts.failureCode === 'upstream_history_incompatible' && exitKind === 'failed' && !stopIntent) {
    return { kind: 'technical_failure', reason: 'protocol_error' };
  }
  // Timeout enforced by Runner's clock stops the run with stopIntent + reason === '超时'.
  if (reasonText === '超时' || /\btimeout\b|timed out|执行超时/i.test(reasonText)) {
    return { kind: 'technical_failure', reason: 'executor_timeout' };
  }
  if (stopIntent || opts.kind === 'interrupted') {
    return { kind: 'non_technical_end', reason: 'owner_cancel' };
  }
  if (outcomeState === 'waiting_person') {
    return { kind: 'non_technical_end', reason: 'waiting_person' };
  }
  if (outcomeState === 'waiting_timer') {
    return { kind: 'non_technical_end', reason: 'long_run_heartbeat' };
  }
  if (exitKind === 'quota' || opts.quota !== undefined) {
    return { kind: 'non_technical_end', reason: 'quota_rest' };
  }
  if (opts.kind === 'network' || startupNetworkFailure) {
    return { kind: 'non_technical_end', reason: 'network_recovery_retry' };
  }
  if (exitKind === 'auth') {
    // Auth refusal waits on owner credentials rather than tripping technical-failure backoff.
    return { kind: 'non_technical_end', reason: 'waiting_person' };
  }
  if (exitKind === 'completed' && outcomeState === 'ready') {
    return { kind: 'reliable_success' };
  }
  if (exitKind === 'lost') {
    const basis = opts.lost?.basis ?? 'seen';
    // Machine/network disappearance (`seen` / `presumed`) is expected infrastructure loss bounded
    // by `run.maxLostContinuations`; `not_started`, `removed`, `abandoned`, and `superseded` are
    // operational lifecycle cancellations. None is an observed executor technical failure.
    return {
      kind: 'non_technical_end',
      reason: basis === 'seen' || basis === 'presumed' ? 'network_recovery_retry' : 'owner_cancel',
    };
  }
  if (exitKind === 'failed') {
    if (opts.workerNotStartedPhase === 'executor' || opts.workerNotStartedPhase === 'launch') {
      return { kind: 'technical_failure', reason: 'executor_crash' };
    }
    if (opts.workerNotStarted !== undefined) {
      // Source/workspace/credential pre-flight failures are non-technical or config problems unless
      // explicitly classified as executor/launch crash above.
      return { kind: 'non_technical_end', reason: 'log_output' };
    }
    if (/protocol|回执无法解析|原生结果不可核实/i.test(reasonText)) {
      return { kind: 'technical_failure', reason: 'protocol_error' };
    }
    if (/transport/i.test(reasonText)) {
      return { kind: 'technical_failure', reason: 'transport_error' };
    }
    if (/tool_failure|tool failure/i.test(reasonText)) {
      return { kind: 'technical_failure', reason: 'tool_failure' };
    }
    if (exitCode !== null && exitCode !== 0) {
      return { kind: 'technical_failure', reason: 'executor_crash' };
    }
    // Business failure (`exitCode === 0` with `receipt.status === 'failed'`) or unknown/ambiguous
    // reason without a known technical cause: never guess `technical_failure`.
    return { kind: 'non_technical_end', reason: 'log_output' };
  }
  // Remaining `completed` held cases (e.g. review verdict 'cannot' or waiting conflict) are
  // business outcomes, not technical failures.
  return { kind: 'non_technical_end', reason: 'log_output' };
}

export function createLedgerPolicy(db: Db, options: LedgerPolicyOptions = {}) {
  const defaultClock: Clock = options.clock ?? Date.now;
  // `Db` replaces `db.sqlite` on `reopen()` (degraded recovery / restore). Rebind stores lazily
  // whenever the underlying handle swaps so no caller ever touches a closed `DatabaseSync`.
  let boundSqlite = db.sqlite;
  let rawEventStore: LedgerEventStore = createLedgerEventStore(boundSqlite, { clock: defaultClock });
  let rawBreakerStore: LedgerBreakerStore = createLedgerBreakerStore(boundSqlite);
  let rawDefaultBreaker = createLedgerCircuitBreaker(boundSqlite, DEFAULT_BREAKER_CONFIG, defaultClock);

  const ensureBound = () => {
    const live = db.sqlite;
    if (boundSqlite !== live) {
      boundSqlite = live;
      rawEventStore = createLedgerEventStore(live, { clock: defaultClock });
      rawBreakerStore = createLedgerBreakerStore(live);
      rawDefaultBreaker = createLedgerCircuitBreaker(live, DEFAULT_BREAKER_CONFIG, defaultClock);
    }
    return {
      sqlite: boundSqlite,
      eventStore: rawEventStore,
      breakerStore: rawBreakerStore,
      defaultBreaker: rawDefaultBreaker,
    };
  };

  const eventStore: LedgerEventStore = new Proxy({} as LedgerEventStore, {
    get(_target, prop) {
      const store = ensureBound().eventStore;
      const value = Reflect.get(store, prop, store);
      return typeof value === 'function' ? value.bind(store) : value;
    },
  });
  const breakerStore: LedgerBreakerStore = new Proxy({} as LedgerBreakerStore, {
    get(_target, prop) {
      const store = ensureBound().breakerStore;
      const value = Reflect.get(store, prop, store);
      return typeof value === 'function' ? value.bind(store) : value;
    },
  });

  const breakerConfigNow = (): Partial<BreakerConfig> => ({
    ...DEFAULT_BREAKER_CONFIG,
    ...(options.breakerConfig?.() ?? {}),
  });

  const breakerFor = (clock: Clock = defaultClock) => {
    const cfg = options.breakerConfig?.();
    if (cfg === undefined && clock === defaultClock) return ensureBound().defaultBreaker;
    const inner = createCircuitBreaker(breakerStore, breakerConfigNow(), clock);
    return {
      beginEffect: (req: Parameters<typeof inner.beginEffect>[0]) => withWriteTransaction(db.sqlite, () => inner.beginEffect(req)),
      settleEffect: (rep: Parameters<typeof inner.settleEffect>[0]) => withWriteTransaction(db.sqlite, () => inner.settleEffect(rep)),
      stateOf: (scope: BreakerScope) => withWriteTransaction(db.sqlite, () => inner.stateOf(scope)),
      clear: (scope: BreakerScope) => withWriteTransaction(db.sqlite, () => inner.clear(scope)),
    };
  };

  function readSettingJson<T>(key: string, fallback: T): T {
    const row = db.get<{ value_json: string }>('SELECT value_json FROM setting WHERE key = ?', key);
    if (!row) return fallback;
    try {
      return JSON.parse(row.value_json) as T;
    } catch {
      return fallback;
    }
  }

  function writeSettingJson(key: string, value: unknown): void {
    db.run(
      `INSERT INTO setting (id, created_at, key, value_json) VALUES (?, ?, ?, ?)
       ON CONFLICT (key) DO UPDATE SET value_json = excluded.value_json`,
      ulid(),
      nowIso(),
      key,
      JSON.stringify(value),
    );
  }

  function globalPauseState(): GlobalPauseState {
    const paused = readSettingJson<boolean>(GLOBAL_PAUSE_USER_KEY, false) === true;
    const rawEpoch = readSettingJson<unknown>(GLOBAL_PAUSE_EPOCH_KEY, 0);
    const epoch = typeof rawEpoch === 'number' && Number.isInteger(rawEpoch) && rawEpoch >= 0 ? rawEpoch : 0;
    return { paused, pauseEpoch: epoch };
  }

  // Must run inside the caller's ledger write transaction. Uses `pauseGlobal`/`resumeGlobal` so
  // repeated identical calls leave `pause.epoch` untouched.
  function applyGlobalPause(paused: boolean): { changed: boolean; state: GlobalPauseState } {
    const before = globalPauseState();
    const next = paused ? pauseGlobal(before) : resumeGlobal(before);
    const changed = next.paused !== before.paused || next.pauseEpoch !== before.pauseEpoch;
    writeSettingJson(GLOBAL_PAUSE_USER_KEY, next.paused);
    if (changed) writeSettingJson(GLOBAL_PAUSE_EPOCH_KEY, next.pauseEpoch);
    return { changed, state: next };
  }

  // Restore sealing always forces pause = true and advances `pause.epoch` so any pre-restore
  // admission token fails `verifyPauseEpoch`.
  function sealGlobalPause(): GlobalPauseState {
    const before = globalPauseState();
    const next: GlobalPauseState = { paused: true, pauseEpoch: before.pauseEpoch + 1 };
    writeSettingJson(GLOBAL_PAUSE_USER_KEY, true);
    writeSettingJson(GLOBAL_PAUSE_EPOCH_KEY, next.pauseEpoch);
    return next;
  }

  function buildAgentHierarchy(
    projectId?: string | null,
    opts?: { includeSyntheticLeadId?: string | null },
  ): AgentHierarchy {
    const nodes: Record<string, AgentHierarchyNode> = {
      [SERVICE_AGENT_ID]: {
        parentAgentId: null,
        pausedAt: null,
        pauseEpoch: 0,
        grants: [...ACTION_KINDS],
      },
    };
    const projectRows = projectId === undefined
      ? db.all<{ id: string; paused_at: string | null; archived_at: string | null; pause_epoch: number; grants_json: string }>(
          'SELECT id, paused_at, archived_at, pause_epoch, grants_json FROM project',
        )
      : projectId === null
        ? []
        : db.all<{ id: string; paused_at: string | null; archived_at: string | null; pause_epoch: number; grants_json: string }>(
            'SELECT id, paused_at, archived_at, pause_epoch, grants_json FROM project WHERE id = ?',
            projectId,
          );

    const projectGrantsById = new Map<string, ActionKind[]>();
    for (const proj of projectRows) {
      const grants = actionGrantsFromGrantIds(parseJsonStringArray(proj.grants_json));
      projectGrantsById.set(proj.id, grants);
      nodes[projectAgentId(proj.id)] = {
        parentAgentId: null,
        pausedAt: proj.paused_at ?? proj.archived_at ?? null,
        pauseEpoch: typeof proj.pause_epoch === 'number' && Number.isInteger(proj.pause_epoch) && proj.pause_epoch >= 0 ? proj.pause_epoch : 0,
        grants,
      };
    }

    const leadRows = projectId === undefined
      ? db.all<{ id: string; project_id: string; paused_at: string | null; pause_epoch: number; grants_override_json: string | null }>(
          'SELECT id, project_id, paused_at, pause_epoch, grants_override_json FROM project_lead',
        )
      : projectId === null
        ? []
        : db.all<{ id: string; project_id: string; paused_at: string | null; pause_epoch: number; grants_override_json: string | null }>(
            'SELECT id, project_id, paused_at, pause_epoch, grants_override_json FROM project_lead WHERE project_id = ?',
            projectId,
          );

    for (const lead of leadRows) {
      const parentKey = projectAgentId(lead.project_id);
      if (!Object.hasOwn(nodes, parentKey)) continue;
      const inherited = projectGrantsById.get(lead.project_id) ?? [...BASE_AGENT_ACTION_GRANTS];
      const ownGrants = lead.grants_override_json === null
        ? inherited
        : actionGrantsFromGrantIds(parseJsonStringArray(lead.grants_override_json));
      nodes[leadAgentId(lead.project_id, lead.id)] = {
        parentAgentId: parentKey,
        pausedAt: lead.paused_at ?? null,
        pauseEpoch: typeof lead.pause_epoch === 'number' && Number.isInteger(lead.pause_epoch) && lead.pause_epoch >= 0 ? lead.pause_epoch : 0,
        grants: ownGrants,
      };
    }

    if (projectId && opts?.includeSyntheticLeadId) {
      const key = leadAgentId(projectId, opts.includeSyntheticLeadId);
      const parentKey = projectAgentId(projectId);
      if (!Object.hasOwn(nodes, key) && Object.hasOwn(nodes, parentKey)) {
        nodes[key] = {
          parentAgentId: parentKey,
          pausedAt: null,
          pauseEpoch: 0,
          grants: projectGrantsById.get(projectId) ?? [...BASE_AGENT_ACTION_GRANTS],
        };
      }
    }

    return nodes;
  }

  function effectiveActionGrants(
    projectId: string | null,
    leadId: string | null = null,
    opts?: { allowSyntheticLead?: boolean },
  ): ActionKind[] {
    const hierarchy = buildAgentHierarchy(projectId, opts?.allowSyntheticLead && leadId ? { includeSyntheticLeadId: leadId } : undefined);
    const agentId = agentIdFor(projectId, leadId);
    if (!Object.hasOwn(hierarchy, agentId)) {
      return [...BASE_AGENT_ACTION_GRANTS];
    }
    return effectiveAgentGrants(hierarchy, agentId);
  }

  function pauseEpochTokenFor(projectId: string | null, leadId: string | null = null): PauseEpochToken {
    const hierarchy = buildAgentHierarchy(projectId);
    const agentId = agentIdFor(projectId, leadId);
    const effectiveAgent = Object.hasOwn(hierarchy, agentId)
      ? agentId
      : projectId && Object.hasOwn(hierarchy, projectAgentId(projectId))
        ? projectAgentId(projectId)
        : SERVICE_AGENT_ID;
    return pauseEpochToken(effectiveAgent, hierarchy, globalPauseState());
  }

  function isScopePaused(projectId: string | null, leadId: string | null = null): boolean {
    const hierarchy = buildAgentHierarchy(projectId);
    const agentId = agentIdFor(projectId, leadId);
    const effectiveAgent = Object.hasOwn(hierarchy, agentId)
      ? agentId
      : projectId && Object.hasOwn(hierarchy, projectAgentId(projectId))
        ? projectAgentId(projectId)
        : SERVICE_AGENT_ID;
    return isEffectivelyPaused(effectiveAgent, hierarchy, globalPauseState());
  }

  function verifyCurrentPauseEpoch(captured: PauseEpochToken, projectId: string | null, leadId: string | null = null): void {
    verifyPauseEpoch(captured, pauseEpochTokenFor(projectId, leadId));
  }

  function verifyRunPauseEpoch(run: { task_id: string; snapshot_json: string }): void {
    const task = db.get<{ project_id: string | null; lead_id: string | null }>('SELECT project_id, lead_id FROM task WHERE id = ?', run.task_id);
    const projectId = task?.project_id ?? null;
    const leadId = task?.lead_id ?? null;
    const meta = parseSnapshotPolicy(run.snapshot_json);
    if (meta !== null) {
      verifyCurrentPauseEpoch(meta.pause_epoch, projectId, leadId);
    }
    if (isScopePaused(projectId, leadId)) {
      throw new PolicyError('PAUSED', 'execution scope is paused', {
        agentId: agentIdFor(projectId, leadId),
        projectId,
        leadId,
      });
    }
  }

  // Non-mutating breaker status read safe on both read-only and read-write connections.
  function peekBreakerState(scope: BreakerScope, atMs: number = defaultClock()): { state: BreakerSnapshot['state']; generation: number; openUntilAt: string | null; probeLeaseId: string | null } | null {
    const record = breakerStore.read(breakerScopeKey(scope));
    if (record === null) return null;
    const cfg = { ...DEFAULT_BREAKER_CONFIG, ...(options.breakerConfig?.() ?? {}) };
    let state = record.state;
    let openUntilAt = record.openUntilAt;
    let probeLeaseId = record.probeLeaseId;
    if (state === 'open') {
      const until = openUntilAt === null ? null : Date.parse(openUntilAt);
      if (until === null || !Number.isFinite(until) || atMs >= until) {
        state = 'half_open';
        openUntilAt = null;
      }
    } else if (state === 'half_open' && probeLeaseId !== null) {
      const started = record.probeStartedAt === null ? null : Date.parse(record.probeStartedAt);
      if (started === null || !Number.isFinite(started) || atMs >= started + cfg.probeTimeoutMs) {
        state = 'open';
        probeLeaseId = null;
      }
    }
    return { state, generation: record.generation, openUntilAt, probeLeaseId };
  }

  function emitBreakerOpenIfNeeded(scope: BreakerScope, decision: BreakerDecision): void {
    if (!decision.emitInterrupt) return;
    const key = breakerScopeKey(scope);
    const openUntilAt = breakerStore.read(key)?.openUntilAt ?? null;
    const { projectId, leadId } = projectAndLeadFromAgentId(scope.agentId);
    writeChange(db, 'breaker.open', { actor: 'service' }, {}, {
      scope_key: key,
      agent_id: scope.agentId,
      origin: scope.origin,
      budget_key: scope.budgetKey,
      generation: decision.generation,
      reason: decision.reason,
      open_until_at: openUntilAt,
      retry_after_ms: decision.retryAfterMs,
      ...(projectId ? { project_id: projectId } : {}),
      ...(leadId ? { lead_id: leadId } : {}),
    });
    options.onBreakerOpen?.({
      scope,
      scopeKey: key,
      generation: decision.generation,
      reason: decision.reason,
      openUntilAt,
      retryAfterMs: decision.retryAfterMs,
      projectId,
      leadId,
    });
  }

  function beginEffect(
    input: {
      readonly projectId: string | null;
      readonly leadId?: string | null;
      readonly agentId?: string;
      readonly origin: EventOrigin;
      readonly budgetKey?: string;
      readonly kind: EventKind;
      readonly rootEventId?: string | null;
      readonly probeLeaseId?: string | null;
    },
    clock: Clock = defaultClock,
  ): BreakerDecision {
    const agentId = input.agentId ?? agentIdFor(input.projectId, input.leadId ?? null);
    const budgetKey = input.budgetKey ?? agentId;
    const scope: BreakerScope = { agentId, origin: input.origin, budgetKey };
    return withWriteTransaction(db.sqlite, () => {
      const decision = breakerFor(clock).beginEffect({
        ...scope,
        kind: input.kind,
        ...(input.rootEventId === undefined ? {} : { rootEventId: input.rootEventId }),
        ...(input.probeLeaseId === undefined ? {} : { probeLeaseId: input.probeLeaseId }),
      });
      emitBreakerOpenIfNeeded(scope, decision);
      return decision;
    });
  }

  function settleEffect(
    input: {
      readonly scope: BreakerScope;
      readonly end: RunEnd;
      readonly runId?: string | null;
      readonly probeLeaseId?: string | null;
      readonly expectedGeneration?: number | null;
      readonly probeRunId?: string | null;
    },
    clock: Clock = defaultClock,
  ): BreakerDecision {
    return withWriteTransaction(db.sqlite, () => {
      // Enforce strict `(scope, generation, runId)` binding while a half-open probe is active
      // so a mismatched or stale settlement cannot resolve or close the bound probe lease.
      const effectiveAt = clock();
      const live = peekBreakerState(input.scope, effectiveAt);
      let effectiveProbeLease = input.probeLeaseId ?? null;
      if (live?.state === 'half_open' && live.probeLeaseId !== null) {
        const leaseOk = effectiveProbeLease === live.probeLeaseId;
        const genOk = input.expectedGeneration === live.generation;
        const runOk = input.probeRunId != null && input.runId != null && input.probeRunId === input.runId;
        if (!leaseOk || !genOk || !runOk) {
          return {
            scopeKey: breakerScopeKey(input.scope),
            allowed: false,
            code: 'BREAKER_HALF_OPEN_BUSY',
            reason: 'probe_mismatch',
            message: 'half-open probe settlement does not match bound (scope, generation, runId)',
            state: 'half_open',
            generation: live.generation,
            retryAfterMs: 0,
            counted: false,
            emitInterrupt: false,
            probeLeaseId: null,
          };
        }
      } else if (effectiveProbeLease !== null) {
        const current = breakerStore.read(breakerScopeKey(input.scope));
        const genOk = input.expectedGeneration == null || current?.generation === input.expectedGeneration;
        const runOk = input.probeRunId == null || input.runId == null || input.probeRunId === input.runId;
        if (!genOk || !runOk || current?.probeLeaseId !== effectiveProbeLease) {
          effectiveProbeLease = null;
        }
      }
      const decision = breakerFor(clock).settleEffect({
        ...input.scope,
        end: input.end,
        ...(input.runId === undefined ? {} : { runId: input.runId }),
        probeLeaseId: effectiveProbeLease,
      });
      emitBreakerOpenIfNeeded(input.scope, decision);
      return decision;
    });
  }

  function breakerStateOf(scope: BreakerScope, clock: Clock = defaultClock): BreakerSnapshot | null {
    return breakerFor(clock).stateOf(scope);
  }

  function clearBreaker(scope: BreakerScope, ctx: Ctx): void {
    withWriteTransaction(db.sqlite, () => {
      breakerFor().clear(scope);
      const { projectId, leadId } = projectAndLeadFromAgentId(scope.agentId);
      writeChange(db, 'breaker.clear', ctx, {}, {
        scope_key: breakerScopeKey(scope),
        agent_id: scope.agentId,
        origin: scope.origin,
        budget_key: scope.budgetKey,
        ...(projectId ? { project_id: projectId } : {}),
        ...(leadId ? { lead_id: leadId } : {}),
      });
    });
  }

  // ---- Event acceptance & provenance ----

  function acceptEvent(
    input: {
      readonly eventId?: string;
      readonly projectId: string | null;
      readonly leadId?: string | null;
      readonly threadId?: string;
      readonly kind: EventKind;
      readonly origin: EventOrigin;
      readonly sourceBinding: string;
      readonly externalId?: string | null;
      readonly payload?: unknown;
      // Trusted parent `accepted_event.id` ONLY — callers must NEVER populate this from untrusted body text.
      readonly causationId?: string | null;
      readonly ancestorOrigins?: readonly EventOrigin[];
      readonly constraints?: readonly ActionKind[];
      readonly messageId?: string | null;
    },
    clock: Clock = defaultClock,
  ): AcceptEventResult & { readonly constraints: readonly ActionKind[] } {
    const recipientAgentId = agentIdFor(input.projectId, input.leadId ?? null);
    const threadId = input.threadId ?? recipientAgentId;
    const causationId = input.causationId ?? null;
    const parent = causationId === null ? null : eventStore.readAcceptedRecord(causationId);
    if (causationId !== null && parent === null) {
      throw new PolicyError('NOT_FOUND', `no accepted event is known as "${causationId}"`, { causationId });
    }
    const mergedOrigin = mergeOrigins([
      input.origin,
      ...(parent ? [parent.event.origin] : []),
      ...(input.ancestorOrigins ?? []),
    ]);
    let constraints: ActionKind[];
    if (mergedOrigin === 'external') {
      constraints = [...EXTERNAL_ALLOWED_ACTIONS];
    } else if (parent !== null) {
      const parentConstraints = parent.constraints.length > 0 ? parent.constraints : [...ACTION_KINDS];
      constraints = input.constraints === undefined
        ? [...parentConstraints]
        : intersectActions(parentConstraints, input.constraints);
    } else {
      constraints = input.constraints === undefined ? [...ACTION_KINDS] : [...new Set(input.constraints)];
    }

    const epoch = pauseEpochTokenFor(input.projectId, input.leadId ?? null);
    const result = eventStore.acceptEvent(
      {
        eventId: input.eventId ?? ulid(),
        recipientAgentId,
        threadId,
        kind: input.kind,
        origin: input.origin,
        sourceBinding: input.sourceBinding,
        externalId: input.externalId ?? null,
        payload: input.payload,
        causationId,
        // Never allow untrusted body fields to forge rootEventId: inherit from trusted parent only.
        rootEventId: parent?.event.rootEventId ?? null,
        ...(input.ancestorOrigins ? { ancestorOrigins: input.ancestorOrigins } : {}),
        pauseEpochSnapshot: epoch,
      },
      clock,
      {
        constraints,
        messageId: input.messageId ?? null,
      },
    );
    if (result.status === 'duplicate') {
      const existing = eventStore.readAcceptedRecord(result.event.eventId);
      return {
        ...result,
        constraints: existing?.constraints ?? constraints,
      };
    }
    return { ...result, constraints };
  }

  // When a trigger_fire expires past `dedupeKeepMs`, release its dedup_key on `accepted_event` so
  // post-TTL re-acceptance creates a new occurrence cleanly while keeping historical rows intact.
  function releaseAcceptedDedupKey(recipientAgentId: string, sourceBinding: string, externalId: string): void {
    const key = externalAcceptanceKey(recipientAgentId, sourceBinding, externalId);
    db.run('UPDATE accepted_event SET dedup_key = NULL WHERE dedup_key = ?', key);
  }

  // Honest origin classification for legacy v66 messages that predate `accepted_event`.
  // Unknown channels/sources ALWAYS default to `'external'`, never `'internal'`.
  function inferLegacyOrigin(row: Pick<MessageRow, 'channel' | 'actor' | 'text'>): EventOrigin {
    if (row.channel === PROJECT_MESSAGE_CHANNEL) {
      const meta = projectMessageMetaOf(row.text);
      return meta ? meta.origin : 'external';
    }
    if (row.channel === 'internal') {
      const replyMeta = projectMessageReplyMetaOf(row.text);
      if (replyMeta?.origin && isEventOrigin(replyMeta.origin)) return replyMeta.origin;
      return row.actor === 'console' ? 'owner' : 'internal';
    }
    if ((OWNER_CHANNELS as readonly string[]).includes(row.channel)) return 'owner';
    if (row.channel === TRIGGER_CHANNEL) {
      return row.actor === null || row.actor.startsWith('inbound:') ? 'external' : 'internal';
    }
    return 'external';
  }

  function inferEventKindForMessage(row: Pick<MessageRow, 'channel' | 'actor' | 'text'>): EventKind {
    if (row.channel === PROJECT_MESSAGE_CHANNEL) return 'cross_agent_message';
    if (row.channel === 'internal') {
      return projectMessageReplyMetaOf(row.text) !== null ? 'reply' : 'internal_event';
    }
    if ((OWNER_CHANNELS as readonly string[]).includes(row.channel)) return 'owner_message';
    if (row.channel === TRIGGER_CHANNEL) {
      return row.actor?.startsWith('trigger:') ? 'timer' : 'inbound';
    }
    return 'inbound';
  }

  // Materializes honest `accepted_event` rows for legacy v66 queued messages on first take without
  // spending any rate-breaker quota. Never fabricates `'internal'` for unknown channels.
  function ensureLegacyAcceptedEvents(rows: readonly MessageRow[]): void {
    for (const row of rows) {
      if (row.direction !== 'in' || row.project_id === null) continue;
      if (eventStore.listAcceptedByMessageId(row.id).length > 0) continue;
      const origin = inferLegacyOrigin(row);
      const kind = inferEventKindForMessage(row);
      const recipientAgentId = agentIdFor(row.project_id, row.lead_id ?? null);
      const sourceBinding = `legacy:${row.channel}:${row.actor ?? 'unknown'}`;
      const epoch = pauseEpochTokenFor(row.project_id, row.lead_id ?? null);
      const constraints: ActionKind[] = origin === 'external' ? [...EXTERNAL_ALLOWED_ACTIONS] : [...ACTION_KINDS];
      eventStore.acceptEvent(
        {
          eventId: ulid(),
          recipientAgentId,
          threadId: row.segment_id ? threadKeyForSegment(row.segment_id) : recipientAgentId,
          kind,
          origin,
          sourceBinding,
          externalId: null,
          payload: { message_id: row.id, channel: row.channel, external_id: row.external_id, text: row.text },
          causationId: null,
          pauseEpochSnapshot: epoch,
        },
        defaultClock,
        { constraints, messageId: row.id },
      );
    }
  }

  function resolveBatchPolicy(
    messageIds: readonly string[],
    fallbackRows?: readonly Pick<MessageRow, 'id' | 'channel' | 'actor' | 'text' | 'project_id' | 'lead_id'>[],
  ): BatchPolicy {
    const uniqueIds = [...new Set(messageIds.filter((id) => typeof id === 'string' && id.length > 0))];
    const fallbackById = new Map((fallbackRows ?? []).map((row) => [row.id, row]));
    const rows: Pick<MessageRow, 'id' | 'channel' | 'actor' | 'text' | 'project_id' | 'lead_id'>[] = [];
    const records: AcceptedEventLedgerRecord[] = [];
    for (const id of uniqueIds) {
      const msg = fallbackById.get(id) ?? db.get<Pick<MessageRow, 'id' | 'channel' | 'actor' | 'text' | 'project_id' | 'lead_id'>>(
        'SELECT id, channel, actor, text, project_id, lead_id FROM message WHERE id = ?',
        id,
      );
      if (msg) rows.push(msg);
      const accepted = eventStore.listAcceptedByMessageId(id);
      for (const rec of accepted) records.push(rec);
    }

    const origins: EventOrigin[] = [];
    for (const rec of records) origins.push(rec.event.origin);
    for (const row of rows) origins.push(inferLegacyOrigin(row));
    // Also cross-check with `projectMessageOriginOf(rows)` when rows are present.
    if (rows.length > 0) origins.push(projectMessageOriginOf(rows));
    const origin: EventOrigin = origins.length > 0 ? mergeOrigins(origins) : 'internal';

    const externalRecord = records.find((rec) => rec.event.origin === 'external');
    const primaryRecord = externalRecord ?? records[0] ?? null;
    const rootEventId = primaryRecord?.event.rootEventId ?? null;
    const eventId = primaryRecord?.event.eventId ?? null;
    const eventIds = records.map((rec) => rec.event.eventId);

    let eventConstraints: ActionKind[];
    if (origin === 'external') {
      eventConstraints = [...EXTERNAL_ALLOWED_ACTIONS];
    } else if (records.length > 0) {
      eventConstraints = records.reduce<ActionKind[]>(
        (acc, rec) => {
          const next = rec.constraints.length > 0 ? rec.constraints : [...ACTION_KINDS];
          return intersectActions(acc, next);
        },
        [...ACTION_KINDS],
      );
    } else {
      eventConstraints = [...ACTION_KINDS];
    }

    const hasCrossProject = rows.some((row) => row.channel === PROJECT_MESSAGE_CHANNEL);
    const crossProject = hasCrossProject ? { origin } : undefined;
    const firstProjectId = rows[0]?.project_id ?? null;
    const firstLeadId = rows[0]?.lead_id ?? null;
    const pauseEpoch = firstProjectId !== null ? pauseEpochTokenFor(firstProjectId, firstLeadId) : null;

    return {
      origin,
      eventId,
      eventIds,
      rootEventId,
      eventConstraints,
      crossProject,
      privilegeDomain: privilegeDomainOf(origin, eventConstraints),
      pauseEpoch,
    };
  }

  function resolveMessagePolicy(row: Pick<MessageRow, 'id' | 'channel' | 'actor' | 'text' | 'project_id' | 'lead_id'>): BatchPolicy {
    return resolveBatchPolicy([row.id], [row]);
  }

  // Resolves the authoritative provenance & constraints for a Task (for Run admission and approvals)
  // from its causal accepted_event, task.create message, trigger_fire, or latest run policy.
  function resolveTaskPolicy(taskId: string): {
    readonly origin: EventOrigin;
    readonly eventId: string | null;
    readonly rootEventId: string | null;
    readonly eventConstraints: readonly ActionKind[];
  } {
    const task = db.get<{ id: string; project_id: string | null; lead_id: string | null; trigger_fire_id: string | null; parent_id: string | null }>(
      'SELECT id, project_id, lead_id, trigger_fire_id, parent_id FROM task WHERE id = ?',
      taskId,
    );
    if (!task) {
      return { origin: 'internal', eventId: null, rootEventId: null, eventConstraints: [...ACTION_KINDS] };
    }
    const origins: EventOrigin[] = [];
    const candidateMessageIds: string[] = [];
    const candidateRecords: AcceptedEventLedgerRecord[] = [];

    // 1. Causal `task.create` message (if created from a Router turn).
    const createChange = db.get<{ message_id: string | null; actor: string }>(
      `SELECT message_id, actor FROM change WHERE task_id = ? AND action = 'task.create' ORDER BY seq ASC LIMIT 1`,
      task.id,
    );
    if (createChange?.message_id) candidateMessageIds.push(createChange.message_id);

    // 2. Causal trigger fire (if created during an inbound or trigger turn).
    if (task.trigger_fire_id) {
      const fire = db.get<{ source_id: string | null; message_id: string | null }>(
        'SELECT source_id, message_id FROM trigger_fire WHERE id = ?',
        task.trigger_fire_id,
      );
      if (fire?.message_id) candidateMessageIds.push(fire.message_id);
      if (fire?.source_id !== null && fire?.source_id !== undefined) origins.push('external');
    }

    // 3. Previous runs' frozen snapshot policy on this task (preserves taint across retries/rework).
    // Extract only `$.policy` in SQLite so hot-path placement/affinity never loads full `snapshot_json`.
    const prevRun = db.get<{ policy_json: string | null }>(
      `SELECT CASE WHEN json_valid(snapshot_json) THEN json_extract(snapshot_json, '$.policy') ELSE NULL END AS policy_json
       FROM run WHERE task_id = ? ORDER BY rowid DESC LIMIT 1`,
      task.id,
    );
    const prevPolicy = prevRun?.policy_json ? parseSnapshotPolicy(prevRun.policy_json) : null;
    if (prevPolicy) {
      origins.push(prevPolicy.origin);
      if (prevPolicy.event_id) {
        const rec = eventStore.readAcceptedRecord(prevPolicy.event_id);
        if (rec) candidateRecords.push(rec);
      }
    }

    // 4. Open/answered approvals on this task with bound `origin_event_id`.
    const approvalOrigin = db.get<{ origin_event_id: string | null }>(
      'SELECT origin_event_id FROM approval WHERE task_id = ? AND origin_event_id IS NOT NULL ORDER BY rowid DESC LIMIT 1',
      task.id,
    );
    if (approvalOrigin?.origin_event_id) {
      const rec = eventStore.readAcceptedRecord(approvalOrigin.origin_event_id);
      if (rec) candidateRecords.push(rec);
    }

    if (candidateMessageIds.length > 0) {
      const batch = resolveBatchPolicy(candidateMessageIds);
      origins.push(batch.origin);
      for (const eid of batch.eventIds) {
        const rec = eventStore.readAcceptedRecord(eid);
        if (rec) candidateRecords.push(rec);
      }
    }

    if (origins.length === 0 && createChange?.actor === 'console') {
      origins.push('owner');
    }

    // Inherit parent task taint if this is a subtask/review/landing task.
    if (task.parent_id) {
      const parentPolicy = resolveTaskPolicy(task.parent_id);
      origins.push(parentPolicy.origin);
      if (parentPolicy.eventId) {
        const rec = eventStore.readAcceptedRecord(parentPolicy.eventId);
        if (rec) candidateRecords.push(rec);
      }
    }

    const origin: EventOrigin = origins.length > 0 ? mergeOrigins(origins) : 'owner';
    const preferred = candidateRecords.find((rec) => rec.event.origin === 'external') ?? candidateRecords[0] ?? null;
    const eventId = preferred?.event.eventId ?? prevPolicy?.event_id ?? null;
    const rootEventId = preferred?.event.rootEventId ?? prevPolicy?.root_event_id ?? eventId;
    const eventConstraints = origin === 'external'
      ? [...EXTERNAL_ALLOWED_ACTIONS]
      : preferred && preferred.constraints.length > 0
        ? [...preferred.constraints]
        : prevPolicy && prevPolicy.event_constraints.length > 0
          ? [...prevPolicy.event_constraints]
          : [...ACTION_KINDS];

    return { origin, eventId, rootEventId, eventConstraints };
  }

  function authorizeActionFor(input: {
    readonly projectId: string | null;
    readonly leadId?: string | null;
    readonly origin: EventOrigin;
    readonly action: ActionKind;
    readonly eventConstraints?: readonly ActionKind[];
    readonly rootEventId?: string | null;
    readonly probeLeaseId?: string | null;
    readonly checkBreaker?: boolean;
    readonly allowSyntheticLead?: boolean;
    readonly atMs?: number;
  }): ActionAuthorization {
    const hierarchy = buildAgentHierarchy(
      input.projectId,
      input.allowSyntheticLead && input.leadId ? { includeSyntheticLeadId: input.leadId } : undefined,
    );
    const agentId = agentIdFor(input.projectId, input.leadId ?? null);
    const effectiveAgent = Object.hasOwn(hierarchy, agentId)
      ? agentId
      : input.projectId && Object.hasOwn(hierarchy, projectAgentId(input.projectId))
        ? projectAgentId(input.projectId)
        : SERVICE_AGENT_ID;
    const grants = effectiveAgentGrants(hierarchy, effectiveAgent);
    let breaker: { readonly state: BreakerSnapshot['state']; readonly probeLeaseId?: string | null } | null = null;
    if (input.checkBreaker !== false) {
      const peek = peekBreakerState({ agentId: effectiveAgent, origin: input.origin, budgetKey: effectiveAgent }, input.atMs ?? defaultClock());
      if (peek !== null) {
        breaker = { state: peek.state, probeLeaseId: input.probeLeaseId ?? null };
      }
    }
    return authorizeAction({
      agentId: effectiveAgent,
      origin: input.origin,
      action: input.action,
      hierarchy,
      globalPause: globalPauseState(),
      grants,
      ...(input.eventConstraints === undefined ? {} : { eventConstraints: input.eventConstraints }),
      ...(breaker === null ? {} : { breaker }),
      ...(input.rootEventId === undefined ? {} : { rootEventId: input.rootEventId }),
    });
  }

  // ---- Approval question registration & single-consumption ----

  function sameProjectEventId(
    eventId: string | null,
    projectId: string | null,
    expectedOrigin?: EventOrigin,
  ): string | null {
    if (!eventId || !projectId) return null;
    const rec = eventStore.readAcceptedRecord(eventId);
    if (!rec) return null;
    if (expectedOrigin !== undefined && rec.event.origin !== expectedOrigin) return null;
    const { projectId: ownerProject } = projectAndLeadFromAgentId(rec.event.recipientAgentId);
    return ownerProject === projectId ? eventId : null;
  }

  function registerApprovalQuestion(input: {
    readonly approvalId: string;
    readonly revision: number;
    readonly threadOrigin: EventOrigin;
    readonly originEventId?: string | null;
    readonly projectId?: string | null;
  }): QuestionRecord {
    const boundOriginEventId = input.originEventId
      ? (input.projectId !== undefined
        ? sameProjectEventId(input.originEventId, input.projectId, input.threadOrigin)
        : (eventStore.readAcceptedRecord(input.originEventId)?.event.origin === input.threadOrigin ? input.originEventId : null))
      : null;
    return eventStore.registerQuestion(
      {
        questionId: input.approvalId,
        revision: input.revision,
        threadOrigin: input.threadOrigin,
      },
      boundOriginEventId === null ? undefined : { originEventId: boundOriginEventId },
    );
  }

  function consumeApprovalAnswer(
    input: {
      readonly approvalId: string;
      readonly expectedRevision: number;
      readonly answerOrigin: EventOrigin;
      readonly fallbackThreadOrigin?: EventOrigin;
      readonly fallbackOriginEventId?: string | null;
      readonly projectId?: string | null;
    },
    ledgerOptions?: ConsumeQuestionLedgerOptions,
    clock: Clock = defaultClock,
  ): QuestionAnswerConsumption {
    const existing = eventStore.readQuestionProjection(input.approvalId);
    if (existing === null) {
      // Adopt a legacy/unregistered approval row into the question projection before consuming.
      registerApprovalQuestion({
        approvalId: input.approvalId,
        revision: input.expectedRevision,
        threadOrigin: input.fallbackThreadOrigin ?? 'internal',
        originEventId: input.fallbackOriginEventId ?? null,
        projectId: input.projectId,
      });
    }
    return eventStore.consumeQuestionAnswer(
      {
        questionId: input.approvalId,
        expectedRevision: input.expectedRevision,
        answerOrigin: input.answerOrigin,
      },
      clock,
      ledgerOptions,
    );
  }

  function overrideApprovalAnswer(
    input: {
      readonly approvalId: string;
      readonly fallbackRevision: number;
      readonly fallbackThreadOrigin?: EventOrigin;
      readonly fallbackOriginEventId?: string | null;
      readonly projectId?: string | null;
      readonly answerOrigin?: EventOrigin;
    },
    ledgerOptions?: ConsumeQuestionLedgerOptions,
    clock: Clock = defaultClock,
  ): QuestionAnswerConsumption {
    const existing = eventStore.readQuestionProjection(input.approvalId);
    const threadOrigin = existing?.record.threadOrigin ?? input.fallbackThreadOrigin ?? 'internal';
    const currentRevision = existing?.record.revision ?? input.fallbackRevision;
    const nextRevision = Math.max(1, currentRevision + 1);
    const originEventId = existing?.originEventId ?? (
      input.fallbackOriginEventId
        ? (input.projectId !== undefined
          ? sameProjectEventId(input.fallbackOriginEventId, input.projectId, threadOrigin)
          : (eventStore.readAcceptedRecord(input.fallbackOriginEventId)?.event.origin === threadOrigin ? input.fallbackOriginEventId : null))
        : null
    );
    eventStore.registerQuestion(
      { questionId: input.approvalId, revision: nextRevision, threadOrigin },
      originEventId === null ? undefined : { originEventId },
    );
    return eventStore.consumeQuestionAnswer(
      {
        questionId: input.approvalId,
        expectedRevision: nextRevision,
        answerOrigin: input.answerOrigin ?? 'owner',
      },
      clock,
      ledgerOptions,
    );
  }

  function readQuestionProjection(approvalId: string): QuestionProjection | null {
    return eventStore.readQuestionProjection(approvalId);
  }

  // Cleans up project-scoped `accepted_event` and `breaker_scope` rows on project deletion.
  function deleteProjectPolicyRows(projectId: string, messageIds: readonly string[]): void {
    const prefix = `project:${projectId}`;
    const leadPrefix = `project:${projectId}:lead:%`;
    db.run(
      'DELETE FROM accepted_event WHERE recipient_key = ? OR recipient_key LIKE ?',
      prefix,
      leadPrefix,
    );
    if (messageIds.length > 0) {
      for (let i = 0; i < messageIds.length; i += 400) {
        const chunk = messageIds.slice(i, i + 400);
        const marks = chunk.map(() => '?').join(', ');
        db.run(`DELETE FROM accepted_event WHERE message_id IN (${marks})`, ...chunk);
      }
    }
    // `breaker_scope.scope_key` is JSON.stringify([agentId, origin, budgetKey]).
    db.run(
      `DELETE FROM breaker_scope
       WHERE json_extract(record_json, '$.agentId') = ?
          OR json_extract(record_json, '$.agentId') LIKE ?`,
      prefix,
      leadPrefix,
    );
  }

  return {
    eventStore,
    breakerStore,
    globalPauseState,
    applyGlobalPause,
    sealGlobalPause,
    buildAgentHierarchy,
    effectiveActionGrants,
    pauseEpochTokenFor,
    isScopePaused,
    verifyCurrentPauseEpoch,
    verifyRunPauseEpoch,
    peekBreakerState,
    beginEffect,
    settleEffect,
    breakerStateOf,
    clearBreaker,
    acceptEvent,
    releaseAcceptedDedupKey,
    inferLegacyOrigin,
    ensureLegacyAcceptedEvents,
    resolveBatchPolicy,
    resolveMessagePolicy,
    resolveTaskPolicy,
    authorizeActionFor,
    registerApprovalQuestion,
    consumeApprovalAnswer,
    overrideApprovalAnswer,
    readQuestionProjection,
    deleteProjectPolicyRows,
    readAcceptedRecord: (eventId: string): AcceptedEventLedgerRecord | null => eventStore.readAcceptedRecord(eventId),
    readAcceptedEvent: (eventId: string): AcceptedEvent | null => eventStore.readAcceptedEvent(eventId),
    listAcceptedByMessageId: (messageId: string): AcceptedEventLedgerRecord[] => eventStore.listAcceptedByMessageId(messageId),
    listAcceptedByRoot: (rootEventId: string): AcceptedEventLedgerRecord[] => eventStore.listAcceptedByRoot(rootEventId),
  };
}

export type LedgerPolicy = ReturnType<typeof createLedgerPolicy>;
