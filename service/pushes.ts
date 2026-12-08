// What reaches the owner on IM channels, and how, decided by the closed notification routing
// vocabulary (`service/notification-routing.ts`) and persisted in SQLite (`service/ledger-notification-store.ts`)
// with `service/outbox.ts` + `service/outbox-sender.ts` as the sole physical delivery path.
//
// Legacy pre-v67 `push` rows (`route_status IS NULL`) stay untouched by the routed store and
// continue draining along their original reminder / result-window loops.
import type { Ctx, Db } from './db.ts';
import { nowIso, writeChange } from './db.ts';
import { InputError } from './errors.ts';
import { ulid } from './ids.ts';
import {
  createLedgerNotificationStore,
  type DigestBatchFilter,
  type LedgerNotificationStore,
  type LegacyPushColumns,
} from './ledger-notification-store.ts';
import { ARCHIVED_AT, IN_SIGHT } from './messages.ts';
import {
  classifyNotification,
  createOutboxRouter,
  isWithinQuietHours,
  localMinuteOfDayFrom,
  type BatchReconcileInput,
  type BreakerEpochRecord,
  type BreakerSuppressionRecord,
  type Clock,
  type DigestBatchInput,
  type DigestBatchRecord,
  type DigestBatchResult,
  type NotificationEnqueueResult,
  type NotificationEvent,
  type NotificationEventType,
  type NotificationPolicy,
  type NotificationTier,
  type OutboxNotificationFilter,
  type OutboxNotificationRecord,
  type QuietHoursWindow,
} from './notification-routing.ts';
import { isUncertainOutboxError, type OutboxRow, type OutboxSettlementOutcome } from './outbox.ts';
import { SETTINGS } from './settings.ts';
import { workSummaries } from './work-summary.ts';

type PushLevel = 'wait' | 'result';

// The one table of legacy push event kinds. A kind not here is not an automatic owner push:
// replies, follow-ups of an item already pushed, and service lifecycle messages go straight
// through outbox without entering wait/result push state.
export const PUSH_LEVELS: Readonly<Record<string, PushLevel>> = {
  // A question, a Task the rules stopped, a refused login, no machine for a login, residue only
  // the owner can clear.
  approval: 'wait',
  held: 'wait',
  account_credential_rejected: 'wait',
  machine_login_refused: 'wait',
  no_machine: 'wait',
  verify: 'wait',
  // A trigger that keeps failing by itself (docs/design/triggers.md §8).
  trigger_problem: 'wait',
  // A login's token expected to run out soon, or already (docs/design/native-login.md §2).
  account_expiry: 'wait',
  // Hard circuit breaker opened for a scope (Wave 2C/2E): emitted once per open generation.
  breaker_open: 'wait',
  // A piece of work done and waiting for acceptance; merged; integrated; released.
  work_ready: 'result',
  merged: 'result',
  integrated: 'result',
  released: 'result',
};

const RESULT_KINDS = new Set(['work_ready', 'merged', 'integrated', 'released']);
const NATIVE_NOTIFY_KINDS = new Set([
  'approval',
  'held',
  'account_credential_rejected',
  'machine_login_refused',
  'no_machine',
  'verify',
  'trigger_problem',
  'account_expiry',
  'breaker_open',
  'work_ready',
  'merged',
  'integrated',
  'released',
]);

const RESULT_RECIPIENT_PREFIX = 'owner:project:';
const SYSTEM_RESULT_RECIPIENT = 'owner:system';

export interface PushPolicy {
  remindMs: number;
  // Zero: none.
  remindMax: number;
  // Zero: every result alone.
  resultWindowMs: number;
  // Optional Wave 2D/2E-8 routing controls (defaults keep legacy behavior intact).
  digestWindowMs?: number;
  quietHours?: QuietHoursWindow | null;
  utcOffsetMinutes?: number | null;
  localMinuteOfDay?: number | null;
  allowUrgentBypass?: boolean;
  interruptTypes?: readonly NotificationEventType[] | null;
}

export function parseClockMinute(clock: string): number {
  const [hour, minute] = clock.split(':').map(Number) as [number, number];
  return hour * 60 + minute;
}

// Explicit UTC minute of day computed strictly from epoch ms, never consulting host timezone.
export function utcMinuteOfDayAt(epochMs: number): number {
  const totalMinutes = Math.floor(epochMs / 60_000);
  return ((totalMinutes % 1440) + 1440) % 1440;
}

// For a ledger opened without the service's settings: what the settings declare, not a copy.
export const DEFAULT_PUSH_POLICY: PushPolicy = {
  remindMs: SETTINGS['push.remindMs'].default,
  remindMax: SETTINGS['push.remindMax'].default,
  resultWindowMs: SETTINGS['push.resultWindowMs'].default,
  digestWindowMs: SETTINGS['push.digestWindowMs'].default,
  quietHours: null,
  utcOffsetMinutes: SETTINGS['push.quietHoursUtcOffsetMinutes'].default,
  allowUrgentBypass: SETTINGS['push.quietHoursAllowUrgentBypass'].default,
};

interface PushRow {
  id: string;
  created_at: string;
  key: string;
  level: string;
  kind: string;
  project_id: string | null;
  payload_json: string;
  state: 'open' | 'sent' | 'closed';
  reminded: number;
  last_at: string | null;
  recipient_key: string | null;
  event_type: string | null;
  event_key: string | null;
  delivery_tier: string | null;
  route_status: string | null;
  batch_key: string | null;
}

// `external_id`: what makes it once. A row without one is its own.
type Payload = { external_id?: string } & Record<string, unknown>;

// What the brief counts for a project: what waits for the owner, what runs, what is stuck.
interface BriefState {
  waiting: string[];
  running: string[];
  held: string[];
}

interface BriefMark {
  // The scheduled moment it covered, and when it was taken: the start of "done since".
  due: string;
  taken: string;
  projects: Record<string, BriefState>;
}

export interface RoutedNotificationInput {
  readonly dedupeKey: string;
  readonly recipientKey?: string;
  readonly event: NotificationEvent;
  readonly payload: Readonly<Record<string, unknown>>;
  readonly policy?: NotificationPolicy | null;
  readonly outboxKind?: string;
  readonly projectId?: string | null;
  readonly channels?: readonly string[];
}

export interface RoutedNotificationOutcome {
  readonly status: NotificationEnqueueResult['status'];
  readonly record: OutboxNotificationRecord | null;
  readonly suppression: BreakerSuppressionRecord | null;
  readonly outboxRows: readonly OutboxRow[];
}

export interface CommittedDigestBatchOutcome {
  readonly status: DigestBatchResult['status'];
  readonly batch: DigestBatchRecord | null;
  readonly outboxRows: readonly OutboxRow[];
}

export interface NotificationFacade {
  enqueue(input: RoutedNotificationInput): RoutedNotificationOutcome;
  commitDigestBatch(input: DigestBatchInput & { readonly channels?: readonly string[] }): CommittedDigestBatchOutcome;
  reconcileBatch(batchKey: string, input: BatchReconcileInput, ctx?: Ctx): DigestBatchRecord;
  get(id: string): OutboxNotificationRecord | null;
  findByDedupeKey(dedupeKey: string): OutboxNotificationRecord | null;
  list(filter?: OutboxNotificationFilter): readonly OutboxNotificationRecord[];
  getBatch(batchKey: string): DigestBatchRecord | null;
  listBatches(filter?: DigestBatchFilter): readonly DigestBatchRecord[];
  getBreakerEpoch(scopeKey: string, breakerEpoch: number): BreakerEpochRecord | null;
  listSuppressions(): readonly BreakerSuppressionRecord[];
  classify(event: NotificationEvent, policy?: NotificationPolicy | null): NotificationTier;
}

const BRIEF_KEY = 'daily_brief';
const BRIEF_TITLES = 3;

const EVENT_TYPE_SUMMARY_LABELS: Readonly<Record<NotificationEventType, string>> = {
  blocking_decision: '待决策',
  default_timeout_escalation: '待处理提醒',
  breaker_opened: '执行熔断',
  node_unverified_offline: '节点离线告警',
  ready_delivery: '交付待验收',
  critical_persistence_failure: '持久化故障',
  task_completed: '任务完成',
  consolidation_summary: '知识整理汇总',
  advisory: '提示',
  recovery_notice: '恢复通知',
  compute_pool_sleep_wake: '算力池状态变更',
  heartbeat: '心跳',
  progress: '进度',
  idempotent_duplicate: '重复事件',
  no_change_scan: '无变更扫描',
  internal_coordination: '内部协作',
};

function safeParseObject(raw: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(raw);
    return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

function nonEmptyString(value: unknown): string | null {
  return typeof value === 'string' && value.trim() !== '' ? value : null;
}

function nonNegSafeInt(value: unknown): number | null {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null;
}

function resolveNotificationPolicy(
  pushPolicy: PushPolicy,
  override: NotificationPolicy | null | undefined,
  nowMs: number,
  extraInterruptTypes?: readonly NotificationEventType[],
): NotificationPolicy {
  const quietHours = override !== undefined && override !== null && 'quietHours' in override
    ? (override.quietHours ?? null)
    : (pushPolicy.quietHours ?? null);
  const allowUrgentBypass = override?.allowUrgentBypass ?? pushPolicy.allowUrgentBypass ?? false;
  const baseInterrupts = override?.interruptTypes !== undefined
    ? override.interruptTypes
    : (pushPolicy.interruptTypes ?? null);
  const interruptTypes = extraInterruptTypes && extraInterruptTypes.length > 0
    ? [...new Set([...(baseInterrupts ?? []), ...extraInterruptTypes])]
    : baseInterrupts;

  let localMinuteOfDay: number | null = null;
  let utcMinuteOfDay: number | null = null;
  let utcOffsetMinutes: number | null = null;

  if (override?.localMinuteOfDay !== undefined && override.localMinuteOfDay !== null) {
    localMinuteOfDay = override.localMinuteOfDay;
  } else if (override?.utcMinuteOfDay !== undefined && override.utcMinuteOfDay !== null) {
    utcMinuteOfDay = override.utcMinuteOfDay;
    utcOffsetMinutes = override.utcOffsetMinutes ?? pushPolicy.utcOffsetMinutes ?? 0;
  } else if (pushPolicy.localMinuteOfDay !== undefined && pushPolicy.localMinuteOfDay !== null) {
    localMinuteOfDay = pushPolicy.localMinuteOfDay;
  } else if (quietHours !== null) {
    utcMinuteOfDay = utcMinuteOfDayAt(nowMs);
    utcOffsetMinutes = override?.utcOffsetMinutes ?? pushPolicy.utcOffsetMinutes ?? 0;
  }

  return {
    quietHours,
    ...(localMinuteOfDay !== null ? { localMinuteOfDay } : {}),
    ...(utcMinuteOfDay !== null ? { utcMinuteOfDay, utcOffsetMinutes } : {}),
    allowUrgentBypass,
    ...(interruptTypes !== null && interruptTypes !== undefined ? { interruptTypes } : {}),
  };
}

function isQuietAt(policy: PushPolicy, nowMs: number): boolean {
  const window = policy.quietHours ?? null;
  if (window === null) return false;
  const localMinute = policy.localMinuteOfDay !== undefined && policy.localMinuteOfDay !== null
    ? policy.localMinuteOfDay
    : localMinuteOfDayFrom(utcMinuteOfDayAt(nowMs), policy.utcOffsetMinutes ?? 0);
  return isWithinQuietHours(window, localMinute);
}

function describeRoutedLine(eventType: NotificationEventType, payload: Record<string, unknown>): string {
  const text = nonEmptyString(payload.summary)
    ?? nonEmptyString(payload.content)
    ?? nonEmptyString(payload.message)
    ?? nonEmptyString(payload.title)
    ?? nonEmptyString(payload.reason);
  const label = EVENT_TYPE_SUMMARY_LABELS[eventType] ?? eventType;
  return text ? `${label}：${text}` : label;
}

function defaultOutboxForRouted(
  event: NotificationEvent,
  payload: Record<string, unknown>,
  record: OutboxNotificationRecord,
  projectId: string | null,
  explicitKind?: string,
): { kind: string; payload: Record<string, unknown> } {
  const basePayload: Record<string, unknown> = {
    ...payload,
    external_id: record.dedupeKey,
    delivery_tier: record.tier,
  };
  if (explicitKind !== undefined && explicitKind.trim() !== '') {
    return { kind: explicitKind, payload: basePayload };
  }
  if (event.type === 'breaker_opened' && typeof payload.agent_id === 'string' && typeof payload.origin === 'string') {
    return { kind: 'breaker_open', payload: basePayload };
  }
  if ((event.type === 'blocking_decision' || event.type === 'default_timeout_escalation') && typeof payload.approval_id === 'string') {
    return { kind: 'approval', payload: basePayload };
  }
  if (event.type === 'node_unverified_offline' && typeof payload.login_id === 'string' && typeof payload.content !== 'string') {
    return { kind: 'no_machine', payload: basePayload };
  }
  if (event.type === 'ready_delivery' && typeof payload.task_id === 'string' && typeof payload.content !== 'string') {
    return { kind: 'work_ready', payload: basePayload };
  }
  return {
    kind: 'markdown',
    payload: {
      ...basePayload,
      project_id: projectId,
      path: nonEmptyString(payload.path) ?? (projectId ? `/projects/${projectId}` : '/overview'),
      content: nonEmptyString(payload.content) ?? describeRoutedLine(event.type, payload),
    },
  };
}

export interface CreatePushesDeps {
  // Enqueue into all active notice channels (or explicit target channels) inside the current transaction.
  enqueue(kind: string, payload: object, channels?: readonly string[]): OutboxRow[];
  hasDestinations?: (channels?: readonly string[]) => boolean;
  policy(): PushPolicy;
  clock?: Clock;
  triggerProblem?: (payload: Record<string, any>) => boolean;
  stillExpiring?: (payload: Record<string, any>) => boolean;
  breakerOpen?: (payload: Record<string, any>) => boolean;
}

// `triggerProblem`: whether a trigger's problem is still there, the triggers' own judgement.
// `stillExpiring`: whether the account still holds the token the notice was about and it is
// still inside the reminder window, the ledger's own judgement (native-login.md §2).
export function createPushes(db: Db, deps: CreatePushesDeps) {
  const clock: Clock = deps.clock ?? Date.now;

  // Scoped metadata active only during a synchronous `router.enqueueNotification(...)` call so
  // `createLedgerNotificationStore` can project legacy `push.{level,kind,state,last_at}` without
  // altering v67 routing columns or polluting standalone store behavior.
  let pendingProjectId: string | null | undefined;
  let pendingLegacyColumns: ((record: OutboxNotificationRecord) => LegacyPushColumns | undefined) | undefined;

  function existingProjectId(candidate: string | null): string | null {
    if (candidate === null || candidate.trim() === '') return null;
    return db.get('SELECT 1 FROM project WHERE id = ? LIMIT 1', candidate) ? candidate : null;
  }

  function projectOf(payload: Record<string, unknown>): string | null {
    if (typeof payload.project_id === 'string') return existingProjectId(payload.project_id);
    const taskId = typeof payload.task_id === 'string' ? payload.task_id
      : typeof payload.run_id === 'string' ? db.get<{ task_id: string }>('SELECT task_id FROM run WHERE id = ?', payload.run_id)?.task_id
        : undefined;
    const resolved = taskId === undefined ? null : db.get<{ project_id: string | null }>('SELECT project_id FROM task WHERE id = ?', taskId)?.project_id ?? null;
    return existingProjectId(resolved);
  }

  const storeOptions = {
    resolveProjectId: (record: OutboxNotificationRecord): string | null => {
      if (pendingProjectId !== undefined) return existingProjectId(pendingProjectId);
      const parsed = safeParseObject(record.payload);
      return parsed ? projectOf(parsed) : null;
    },
    resolveLegacyColumns: (
      record: OutboxNotificationRecord,
      existing: { readonly level: string; readonly kind: string; readonly lastAt: string | null } | null,
    ): LegacyPushColumns | undefined => {
      if (pendingLegacyColumns !== undefined) return pendingLegacyColumns(record);
      if (existing !== null) {
        return { level: existing.level, kind: existing.kind };
      }
      return undefined;
    },
  };

  // `Db.reopen()` closes the previous `DatabaseSync` and replaces `db.sqlite` (degraded recovery
  // or restore). Rebind lazily on handle swap so neither `pushes` nor `createOutboxRouter` ever
  // touches a closed handle.
  let boundSqlite = db.sqlite;
  let rawStore: LedgerNotificationStore = createLedgerNotificationStore(boundSqlite, storeOptions);
  const ensureStore = (): LedgerNotificationStore => {
    const live = db.sqlite;
    if (boundSqlite !== live) {
      boundSqlite = live;
      rawStore = createLedgerNotificationStore(live, storeOptions);
    }
    return rawStore;
  };
  const notificationStore: LedgerNotificationStore = new Proxy({} as LedgerNotificationStore, {
    get(_target, prop) {
      const store = ensureStore();
      const value = Reflect.get(store, prop, store);
      return typeof value === 'function' ? value.bind(store) : value;
    },
  });
  const router = createOutboxRouter(notificationStore, clock);

  function withStoreContext<T>(
    projectId: string | null | undefined,
    legacyResolver: ((record: OutboxNotificationRecord) => LegacyPushColumns | undefined) | undefined,
    fn: () => T,
  ): T {
    const prevProjectId = pendingProjectId;
    const prevLegacy = pendingLegacyColumns;
    pendingProjectId = projectId;
    pendingLegacyColumns = legacyResolver;
    try {
      return fn();
    } finally {
      pendingProjectId = prevProjectId;
      pendingLegacyColumns = prevLegacy;
    }
  }

  function hasDestinations(channels?: readonly string[]): boolean {
    return deps.hasDestinations ? deps.hasDestinations(channels) : true;
  }

  // Is the thing a waiting item is about still waiting for the owner, as the ledger has it now.
  // What the ledger cannot answer (a machine for a login) is not reminded. Whether its project is
  // archived is not the item's answer: tick skips an archived project's rows, so they survive to
  // be reminded again after the restore.
  function stillWaiting(kind: string, payload: Record<string, any>): boolean {
    switch (kind) {
      case 'approval':
        return db.get<{ state: string }>('SELECT state FROM approval WHERE id = ?', payload.approval_id)?.state === 'open';
      case 'held': {
        const task = db.get<{ state: string; reason: string | null }>('SELECT state, reason FROM task WHERE id = ?', payload.task_id);
        return task?.state === 'held' && task.reason === payload.reason;
      }
      case 'account_credential_rejected':
        return payload.ref !== undefined
          && db.get<{ credential_rejected_ref: string | null }>('SELECT credential_rejected_ref FROM login_state WHERE id = ?', payload.account_id)?.credential_rejected_ref === payload.ref;
      case 'machine_login_refused':
        return payload.at !== undefined
          && db.get<{ auth_failed_at: string | null }>('SELECT auth_failed_at FROM login_state WHERE id = ?', payload.login_id)?.auth_failed_at === payload.at;
      case 'account_expiry':
        return deps.stillExpiring?.(payload) ?? false;
      case 'trigger_problem':
        return deps.triggerProblem?.(payload) ?? false;
      case 'breaker_open':
        return deps.breakerOpen?.(payload) ?? false;
      case 'verify':
        return payload.finding === 'residue' && db.get<{ state: string }>('SELECT state FROM run WHERE id = ?', payload.run_id)?.state !== 'ended';
      default:
        return false;
    }
  }

  function lastResultAt(projectId: string | null): number | undefined {
    const row = db.get<{ at: string | null }>(
      `SELECT max(last_at) AS at FROM push
       WHERE level = 'result'
         AND (state = 'sent' OR route_status IN ('batched', 'delivered'))
         AND project_id IS ?`,
      projectId,
    );
    return row?.at ? Date.parse(row.at) : undefined;
  }

  function hasPendingResult(projectId: string | null): boolean {
    return db.get(
      `SELECT 1 FROM push
       WHERE level = 'result'
         AND ((route_status IS NULL AND state = 'open')
           OR (route_status = 'pending' AND delivery_tier = 'digest'))
         AND project_id IS ?
       LIMIT 1`,
      projectId,
    ) !== undefined;
  }

  function outboxRowsForBatch(batchKey: string): OutboxRow[] {
    return db.all<OutboxRow>(
      `SELECT * FROM outbox
       WHERE json_valid(payload_json)
         AND (json_extract(payload_json, '$.batch_key') = ? OR json_extract(payload_json, '$.external_id') = ?)
       ORDER BY rowid`,
      batchKey,
      batchKey,
    );
  }

  function outboxRowsForExternalId(externalId: string): OutboxRow[] {
    return db.all<OutboxRow>(
      `SELECT * FROM outbox
       WHERE json_valid(payload_json)
         AND json_extract(payload_json, '$.external_id') = ?
         AND json_extract(payload_json, '$.batch_key') IS NULL
       ORDER BY rowid`,
      externalId,
    );
  }

  function hasUncertainOutboxForKey(key: string): boolean {
    const rows = db.all<{ state: string; error: string | null }>(
      `SELECT state, error FROM outbox
       WHERE state = 'given_up'
         AND json_valid(payload_json)
         AND json_extract(payload_json, '$.external_id') = ?`,
      key,
    );
    return rows.some((row) => isUncertainOutboxError(row.error));
  }

  function legacyEventMapping(
    kind: string,
    payload: Payload,
    outsideResultWindow: boolean,
  ): {
    event: NotificationEvent;
    extraInterruptTypes?: readonly NotificationEventType[];
  } {
    const urgent = typeof payload.urgent === 'boolean' ? { urgent: payload.urgent } : {};
    switch (kind) {
      case 'approval':
        return {
          event: payload.mode === 'default_timeout'
            ? { type: 'default_timeout_escalation', ...urgent }
            : { type: 'blocking_decision', ...urgent },
        };
      case 'account_expiry':
        return { event: { type: 'default_timeout_escalation', ...urgent } };
      case 'no_machine': {
        const blocks = payload.blocks_active_work === false || payload.blocksActiveWork === false ? false : true;
        return { event: { type: 'node_unverified_offline', blocksActiveWork: blocks, ...urgent } };
      }
      case 'breaker_open': {
        const scopeKey = nonEmptyString(payload.scope_key) ?? nonEmptyString(payload.agent_id) ?? 'breaker:default';
        const breakerEpoch = nonNegSafeInt(payload.generation) ?? 0;
        return { event: { type: 'breaker_opened', scopeKey, breakerEpoch, ...urgent } };
      }
      case 'work_ready': {
        const explicitOff = payload.notify_owner === false || payload.notifyOwner === false;
        return { event: { type: 'ready_delivery', notifyOwner: !explicitOff && outsideResultWindow, ...urgent } };
      }
      case 'merged':
      case 'integrated':
      case 'released':
        return {
          event: { type: 'task_completed', ...urgent },
          ...(outsideResultWindow ? { extraInterruptTypes: ['task_completed'] as const } : {}),
        };
      default:
        return { event: { type: 'blocking_decision', ...urgent } };
    }
  }

  function buildBatchOutbox(batch: DigestBatchRecord): { kind: string; payload: Record<string, unknown> } {
    const rows: PushRow[] = [];
    for (const id of batch.itemIds) {
      const row = db.get<PushRow>('SELECT * FROM push WHERE id = ?', id);
      if (row) rows.push(row);
    }
    const items = rows.map((row) => ({
      row,
      payload: safeParseObject(row.payload_json) ?? {},
    }));

    const allResults = items.length > 0 && items.every((item) => item.row.level === 'result' && RESULT_KINDS.has(item.row.kind));
    const distinctProjects = [...new Set(items.map((item) => item.row.project_id))];
    const singleProjectId = distinctProjects.length === 1 ? distinctProjects[0]! : null;

    if (allResults && items.length === 1) {
      const only = items[0]!;
      return {
        kind: only.row.kind,
        payload: {
          ...only.payload,
          external_id: only.row.key,
          batch_key: batch.batchKey,
        },
      };
    }

    if (allResults && items.length > 1 && distinctProjects.length === 1) {
      return {
        kind: 'results',
        payload: {
          external_id: batch.batchKey,
          batch_key: batch.batchKey,
          project_id: singleProjectId,
          items: items.map((item) => ({ kind: item.row.kind, payload: item.payload })),
        },
      };
    }

    if (items.length === 1 && NATIVE_NOTIFY_KINDS.has(items[0]!.row.kind)) {
      const only = items[0]!;
      return {
        kind: only.row.kind,
        payload: {
          ...only.payload,
          external_id: only.row.key,
          batch_key: batch.batchKey,
        },
      };
    }

    const lines = items.map((item) => {
      const eventType = (item.row.event_type ?? 'advisory') as NotificationEventType;
      return `- ${describeRoutedLine(eventType, item.payload)}`;
    });
    const header = `汇总通知（${items.length} 项）：`;
    return {
      kind: 'markdown',
      payload: {
        external_id: batch.batchKey,
        batch_key: batch.batchKey,
        delivery_tier: 'digest',
        project_id: singleProjectId,
        path: singleProjectId ? `/projects/${singleProjectId}` : '/overview',
        content: `${header}\n${lines.join('\n')}`,
        items: items.map((item) => ({
          kind: item.row.kind,
          event_type: item.row.event_type,
          payload: item.payload,
        })),
      },
    };
  }

  function enqueueRouted(input: RoutedNotificationInput): RoutedNotificationOutcome {
    const recipientKey = input.recipientKey ?? 'owner';
    const nowMs = clock();
    const effectivePolicy = resolveNotificationPolicy(deps.policy(), input.policy, nowMs);
    const resolvedProjectId = input.projectId !== undefined ? input.projectId : projectOf(input.payload);
    const result = withStoreContext(resolvedProjectId, undefined, () =>
      router.enqueueNotification({
        dedupeKey: input.dedupeKey,
        recipientKey,
        event: input.event,
        payload: input.payload,
        policy: effectivePolicy,
      }),
    );

    if (result.status !== 'queued' || result.record === null || result.record.tier !== 'interrupt') {
      return {
        status: result.status,
        record: result.record,
        suppression: result.suppression,
        outboxRows: [],
      };
    }

    if (!hasDestinations(input.channels)) {
      return {
        status: result.status,
        record: result.record,
        suppression: result.suppression,
        outboxRows: [],
      };
    }

    const outgoing = defaultOutboxForRouted(input.event, { ...input.payload }, result.record, resolvedProjectId, input.outboxKind);
    const outboxRows = deps.enqueue(outgoing.kind, outgoing.payload, input.channels);
    return {
      status: result.status,
      record: result.record,
      suppression: result.suppression,
      outboxRows,
    };
  }

  function commitDigestBatch(
    input: DigestBatchInput & { readonly channels?: readonly string[] },
  ): CommittedDigestBatchOutcome {
    const existing = notificationStore.getBatch(input.batchKey);
    if (existing !== null) {
      // Delegate to router so recipient/window conflict validation stays authoritative.
      const dup = router.commitDigestBatch({
        recipientKey: input.recipientKey,
        batchKey: input.batchKey,
        windowEndAt: input.windowEndAt,
        ...(input.maxItems === undefined ? {} : { maxItems: input.maxItems }),
      });
      return {
        status: dup.status,
        batch: dup.batch,
        outboxRows: outboxRowsForBatch(input.batchKey),
      };
    }

    if (!hasDestinations(input.channels)) {
      const waiting = notificationStore
        .listNotifications({ recipientKey: input.recipientKey, tier: 'digest', status: 'pending' })
        .filter((record) => record.createdAt <= input.windowEndAt);
      if (waiting.length === 0) return { status: 'empty', batch: null, outboxRows: [] };
      throw new InputError('没有已启用的通知通道，无法提交汇总批次');
    }

    const committed = router.commitDigestBatch({
      recipientKey: input.recipientKey,
      batchKey: input.batchKey,
      windowEndAt: input.windowEndAt,
      ...(input.maxItems === undefined ? {} : { maxItems: input.maxItems }),
    });
    if (committed.status !== 'committed' || committed.batch === null) {
      return { status: committed.status, batch: committed.batch, outboxRows: [] };
    }

    const committedAtIso = new Date(committed.batch.committedAt).toISOString();
    for (const itemId of committed.batch.itemIds) {
      db.run(
        `UPDATE push SET last_at = COALESCE(last_at, ?) WHERE id = ? AND level = 'result'`,
        committedAtIso,
        itemId,
      );
    }

    const outgoing = buildBatchOutbox(committed.batch);
    const outboxRows = deps.enqueue(outgoing.kind, outgoing.payload, input.channels);
    return { status: 'committed', batch: committed.batch, outboxRows };
  }

  function reconcileBatch(batchKey: string, input: BatchReconcileInput, ctx: Ctx = { actor: 'service' }): DigestBatchRecord {
    const current = notificationStore.getBatch(batchKey);
    if (current !== null && input.outcome === 'not_delivered') {
      const rows = outboxRowsForBatch(batchKey);
      if (rows.some((row) => row.state === 'sent' || row.state === 'pending')) {
        throw new InputError('该汇总批次已有渠道确认送达或仍在发送中，不能按未送达释放整批重发');
      }
    }
    const next = router.reconcileBatch(batchKey, input);
    if (input.outcome === 'delivered') {
      db.run(
        `UPDATE outbox SET state = 'sent', error = '主人已确认收到'
         WHERE state = 'given_up'
           AND json_valid(payload_json)
           AND (json_extract(payload_json, '$.batch_key') = ? OR json_extract(payload_json, '$.external_id') = ?)`,
        batchKey,
        batchKey,
      );
    }
    writeChange(db, 'notification_batch.reconcile', ctx, {}, {
      batch_key: batchKey,
      outcome: input.outcome,
      status: next.status,
    });
    return next;
  }

  function enqueueLegacy(kind: string, payload: Payload): OutboxRow[] {
    const level = PUSH_LEVELS[kind];
    if (!level) return deps.enqueue(kind, payload);
    const dedupeKey = typeof payload.external_id === 'string' && payload.external_id.trim() !== ''
      ? payload.external_id
      : `${kind}:${ulid()}`;

    // Coexistence with pre-migration legacy `push` rows (`route_status IS NULL`): an identical
    // legacy key is an idempotent no-op rather than colliding with the routed store.
    if (payload.external_id !== undefined && db.get('SELECT 1 FROM push WHERE key = ? AND route_status IS NULL', dedupeKey)) {
      return [];
    }

    const projectId = projectOf(payload);
    const nowMs = clock();
    const nowText = new Date(nowMs).toISOString();
    const policy = deps.policy();

    const outsideResultWindow = level === 'result'
      ? !hasPendingResult(projectId) && (() => {
          const last = lastResultAt(projectId);
          return last === undefined || nowMs - last >= policy.resultWindowMs;
        })()
      : true;

    const { event, extraInterruptTypes } = legacyEventMapping(kind, payload, outsideResultWindow);
    const routingPolicy = resolveNotificationPolicy(policy, null, nowMs, extraInterruptTypes);
    const recipientKey = level === 'result'
      ? (projectId !== null ? `${RESULT_RECIPIENT_PREFIX}${projectId}` : SYSTEM_RESULT_RECIPIENT)
      : 'owner';
    const canonicalInput: Record<string, unknown> = { ...payload, external_id: dedupeKey };

    const result = withStoreContext(
      projectId,
      (record) => ({
        level,
        kind,
        state: record.status === 'suppressed' || record.status === 'logged'
          ? 'closed'
          : level === 'result'
            ? (record.tier === 'interrupt' ? 'sent' : 'open')
            : 'open',
        lastAt: level === 'wait' || (level === 'result' && record.tier === 'interrupt') ? nowText : null,
      }),
      () => router.enqueueNotification({
        dedupeKey,
        recipientKey,
        event,
        payload: canonicalInput,
        policy: routingPolicy,
      }),
    );

    if (result.status !== 'queued' || result.record === null || result.record.tier !== 'interrupt') {
      return [];
    }
    return deps.enqueue(kind, canonicalInput);
  }

  function flushLegacyResults(projectId: string | null, rows: PushRow[], at: string): void {
    if (rows.length === 1) {
      deps.enqueue(rows[0]!.kind, JSON.parse(rows[0]!.payload_json) as object);
    } else {
      deps.enqueue('results', {
        external_id: `results:${rows[0]!.id}`,
        project_id: projectId,
        items: rows.map((row) => ({ kind: row.kind, payload: JSON.parse(row.payload_json) as unknown })),
      });
    }
    for (const row of rows) db.run(`UPDATE push SET state = 'sent', last_at = ? WHERE id = ?`, at, row.id);
  }

  function onOutboxSettled(row: OutboxRow, outcome: OutboxSettlementOutcome): void {
    const payload = safeParseObject(row.payload_json);
    if (!payload) return;
    const explicitBatchKey = nonEmptyString(payload.batch_key);
    const externalId = nonEmptyString(payload.external_id);

    const candidateBatchKey = explicitBatchKey ?? (externalId !== null && notificationStore.getBatch(externalId) !== null ? externalId : null);
    if (candidateBatchKey !== null) {
      const batch = notificationStore.getBatch(candidateBatchKey);
      if (batch === null || batch.status === 'delivered' || batch.status === 'failed' || batch.status === 'released') {
        return;
      }
      const rows = outboxRowsForBatch(batch.batchKey);
      const hasPending = rows.some((r) => r.state === 'pending');
      const hasUncertain = outcome === 'unknown' || rows.some((r) => r.state === 'given_up' && isUncertainOutboxError(r.error));
      const hasSent = rows.some((r) => r.state === 'sent');
      const hasActiveFailure = rows.some((r) => r.state === 'given_up' && !isUncertainOutboxError(r.error) && r.error !== '通道未启用');

      // Guard against mid-flight project deletion removing member `push` rows.
      const existingItems = batch.itemIds.every((id) => notificationStore.getNotification(id) !== null);
      if (!existingItems) {
        if (!hasPending) db.run('DELETE FROM notification_batch WHERE batch_key = ?', batch.batchKey);
        return;
      }

      if (hasSent && !hasPending && !hasUncertain && !hasActiveFailure) {
        if (batch.status === 'committed') router.markBatchDelivered(batch.batchKey);
        else if (batch.status === 'indeterminate') router.reconcileBatch(batch.batchKey, { outcome: 'delivered' });
        return;
      }
      if (hasUncertain) {
        if (batch.status === 'committed') router.markBatchIndeterminate(batch.batchKey);
        return;
      }
      if (!hasPending) {
        if (hasSent) {
          // Partial multi-channel delivery: at least one channel succeeded while another failed.
          // Hold the batch as `indeterminate` so the delivered channel is never re-sent; retrying
          // only the failed channel later will reconcile the batch to `delivered`.
          if (batch.status === 'committed') router.markBatchIndeterminate(batch.batchKey);
          return;
        }
        // Confirmed non-delivery across every channel (`committed` only; an already `indeterminate`
        // batch stays held until explicit owner reconciliation).
        if (batch.status === 'committed') router.markBatchFailed(batch.batchKey);
      }
      return;
    }

    if (externalId === null) return;
    const record = notificationStore.findNotificationByDedupeKey(externalId);
    if (record === null || record.batchKey !== null || record.status !== 'pending') return;

    const rows = outboxRowsForExternalId(externalId);
    const hasPending = rows.some((r) => r.state === 'pending');
    const hasUncertain = outcome === 'unknown' || rows.some((r) => r.state === 'given_up' && isUncertainOutboxError(r.error));
    const hasSent = rows.some((r) => r.state === 'sent');
    const hasActiveFailure = rows.some((r) => r.state === 'given_up' && !isUncertainOutboxError(r.error) && r.error !== '通道未启用');

    if (hasSent && !hasPending && !hasUncertain && !hasActiveFailure) {
      notificationStore.putNotification({ ...record, status: 'delivered' });
    }
  }

  function beforeOutboxRetry(row: OutboxRow): void {
    const payload = safeParseObject(row.payload_json);
    if (!payload) return;
    const batchKey = nonEmptyString(payload.batch_key) ?? nonEmptyString(payload.external_id);
    if (batchKey === null) return;
    const batch = notificationStore.getBatch(batchKey);
    if (batch === null) return;
    if (batch.status === 'failed' || batch.status === 'released') {
      throw new InputError('该汇总批次已释放并交由后续批次发送，不能重试旧批次的出站记录');
    }
    if (batch.status === 'delivered') {
      throw new InputError('该汇总批次已确认送达，不能重试');
    }
  }

  function briefState(projectId: string): BriefState {
    const tasks = db.all<{ id: string; parent_id: string | null; state: string; closed_at: string | null; review_of_json: string | null; verdict_json: string | null }>(
      `SELECT id, parent_id, state, closed_at, review_of_json, verdict_json FROM task WHERE project_id = ? ORDER BY rowid`,
      projectId,
    );
    const approvals = db.all<{ task_id: string; state: string }>(
      `SELECT a.task_id, a.state FROM approval a JOIN task t ON t.id = a.task_id WHERE t.project_id = ? AND a.state = 'open'`,
      projectId,
    );
    const summarize = workSummaries(tasks, approvals);
    const waiting: string[] = [];
    const running: string[] = [];
    const held: string[] = [];
    for (const task of tasks) {
      if (task.parent_id !== null || task.review_of_json !== null) continue;
      const summary = summarize(task.id);
      if (summary.dot === 'waiting_person' || summary.dot === 'ready') waiting.push(task.id);
      else if (summary.dot === 'running' || summary.dot === 'needs_verification') running.push(task.id);
      else if (summary.dot === 'held') held.push(task.id);
    }
    return { waiting, running, held };
  }

  function titled(label: string, ids: string[]): string | undefined {
    if (ids.length === 0) return undefined;
    const titles = ids.slice(0, BRIEF_TITLES).map((id) => db.get<{ title: string }>('SELECT title FROM task WHERE id = ?', id)?.title ?? id);
    return `${label} ${ids.length}：${titles.join('、')}${ids.length > BRIEF_TITLES ? ' 等' : ''}`;
  }

  const notifications: NotificationFacade = {
    enqueue: enqueueRouted,
    commitDigestBatch,
    reconcileBatch,
    get: (id) => notificationStore.getNotification(id),
    findByDedupeKey: (dedupeKey) => notificationStore.findNotificationByDedupeKey(dedupeKey),
    list: (filter) => notificationStore.listNotifications(filter),
    getBatch: (batchKey) => notificationStore.getBatch(batchKey),
    listBatches: (filter) => notificationStore.listBatches(filter),
    getBreakerEpoch: (scopeKey, breakerEpoch) => notificationStore.getBreakerEpoch(scopeKey, breakerEpoch),
    listSuppressions: () => notificationStore.listSuppressions(),
    classify: (event, policyOverride) =>
      classifyNotification(event, resolveNotificationPolicy(deps.policy(), policyOverride, clock())),
  };

  return {
    stillWaiting,
    notifications,
    enqueueLegacy,
    onOutboxSettled,
    beforeOutboxRetry,

    resultDelivery(key: string): 'held' | 'pending' | 'sent' | 'given_up' | 'unknown' {
      const push = db.get<Pick<PushRow, 'state' | 'route_status' | 'delivery_tier'>>(
        `SELECT state, route_status, delivery_tier FROM push WHERE key = ? AND level = 'result'`,
        key,
      );
      if (push !== undefined) {
        if (push.route_status === null && push.state === 'open') return 'held';
        if (push.route_status === 'pending' && push.delivery_tier === 'digest') return 'held';
      }
      const outbox = db.get<{ state: 'pending' | 'sent' | 'given_up' }>(`
        SELECT state FROM outbox
        WHERE json_valid(payload_json)
          AND (
            json_extract(payload_json, '$.external_id') = ?
            OR (kind = 'results' AND EXISTS (
              SELECT 1 FROM json_each(payload_json, '$.items')
              WHERE json_extract(value, '$.payload.external_id') = ?
            ))
          )
        ORDER BY rowid DESC LIMIT 1`, key, key);
      return outbox?.state ?? 'unknown';
    },

    // The Router's sentence for a result (§2.1): it takes the place of the service's words while
    // the result has not gone out — held for its window, or still in the Outbox — and does nothing
    // once it has, or when there is no such result. It never makes one. Inside a write.
    supplement(key: string, summary: string): void {
      const held = db.get<PushRow>(`SELECT * FROM push WHERE key = ? AND level = 'result'`, key);
      if (!held) return;
      const stillHeld = (held.route_status === null && held.state === 'open')
        || (held.route_status === 'pending' && held.delivery_tier === 'digest');
      if (stillHeld) {
        db.run('UPDATE push SET payload_json = ? WHERE id = ?', JSON.stringify({ ...(JSON.parse(held.payload_json) as object), summary }), held.id);
        return;
      }
      const queuedRows = db.all<{ id: string; kind: string; payload_json: string }>(
        `SELECT id, kind, payload_json FROM outbox
         WHERE state = 'pending' AND tries = 0
           AND json_valid(payload_json)
           AND (
             json_extract(payload_json, '$.external_id') = ?
             OR (kind = 'results' AND EXISTS (
               SELECT 1 FROM json_each(payload_json, '$.items')
               WHERE json_extract(value, '$.payload.external_id') = ?
             ))
           )`,
        key,
        key,
      );
      for (const queued of queuedRows) {
        const parsed = JSON.parse(queued.payload_json) as Record<string, unknown>;
        if (queued.kind === 'results' && Array.isArray(parsed.items)) {
          const nextItems = parsed.items.map((entry) => {
            if (entry && typeof entry === 'object' && 'payload' in entry) {
              const item = entry as { kind: string; payload: Record<string, unknown> };
              if (item.payload?.external_id === key) {
                return { ...item, payload: { ...item.payload, summary } };
              }
            }
            return entry;
          });
          db.run('UPDATE outbox SET payload_json = ? WHERE id = ?', JSON.stringify({ ...parsed, items: nextItems }), queued.id);
        } else {
          db.run('UPDATE outbox SET payload_json = ? WHERE id = ?', JSON.stringify({ ...parsed, summary }), queued.id);
        }
      }
    },

    // Kept for direct compatibility; production calls route via `enqueueLegacy`.
    waiting(kind: string, payload: Payload): void {
      enqueueLegacy(kind, payload);
    },

    // Kept for direct compatibility; production calls route via `enqueueLegacy`.
    result(kind: string, payload: Payload): void {
      enqueueLegacy(kind, payload);
    },

    // Reminders that are due, legacy held results, and routed digest batches whose window has passed. Inside a write.
    tick(now: Date): void {
      const policy = deps.policy();
      const nowMs = now.getTime();
      if (isQuietAt(policy, nowMs)) return;

      const at = now.toISOString();
      // An archived project is put away, not dealt with: its waiting rows are skipped here, the
      // one place that decides it, so nothing is reminded, no reminder is counted and no row is
      // closed. A restore brings them back into this loop on the next tick.
      for (const row of db.all<PushRow>(
        `SELECT * FROM push
         WHERE level = 'wait'
           AND state IN ('open', 'sent')
           AND (delivery_tier IS NULL OR delivery_tier != 'digest')
           AND (route_status IS NULL OR route_status NOT IN ('suppressed', 'logged'))
           AND NOT EXISTS (SELECT 1 FROM project WHERE project.id = push.project_id AND ${ARCHIVED_AT})
         ORDER BY rowid`,
      )) {
        // Never emit a fresh reminder key while an initial delivery has an unconfirmed outcome.
        if (hasUncertainOutboxForKey(row.key)) continue;
        const payload = JSON.parse(row.payload_json) as Payload;
        if (!stillWaiting(row.kind, payload) || row.reminded >= policy.remindMax) {
          db.run(`UPDATE push SET state = 'closed' WHERE id = ?`, row.id);
          continue;
        }
        if (nowMs - Date.parse(row.last_at ?? row.created_at) < policy.remindMs) continue;
        const n = row.reminded + 1;
        deps.enqueue('remind', { external_id: `${row.key}:remind:${n}`, kind: row.kind, payload, n, of: policy.remindMax, project_id: row.project_id });
        db.run(`UPDATE push SET reminded = ?, last_at = ?, state = ? WHERE id = ?`, n, at, n >= policy.remindMax ? 'closed' : row.state, row.id);
      }

      if (!hasDestinations()) return;

      // 1. Drain pre-migration legacy held results (`route_status IS NULL`).
      const legacyHeld = db.all<PushRow>(
        `SELECT * FROM push WHERE route_status IS NULL AND level = 'result' AND state = 'open' ORDER BY rowid`,
      );
      for (const projectId of new Set(legacyHeld.map((row) => row.project_id))) {
        const last = lastResultAt(projectId);
        if (last !== undefined && nowMs - last < policy.resultWindowMs) continue;
        flushLegacyResults(projectId, legacyHeld.filter((row) => row.project_id === projectId), at);
      }

      // 2. Commit routed pending digest notifications via `OutboxRouter.commitDigestBatch`.
      const pendingRecipients = db.all<{ recipient_key: string; oldest_at: string }>(
        `SELECT recipient_key, min(created_at) AS oldest_at
         FROM push
         WHERE route_status = 'pending'
           AND delivery_tier = 'digest'
           AND recipient_key IS NOT NULL
           AND created_at <= ?
         GROUP BY recipient_key
         ORDER BY oldest_at ASC, recipient_key ASC`,
        at,
      );
      const digestWindowMs = policy.digestWindowMs ?? DEFAULT_PUSH_POLICY.digestWindowMs ?? 0;
      for (const { recipient_key: recipientKey, oldest_at: oldestAt } of pendingRecipients) {
        if (recipientKey === SYSTEM_RESULT_RECIPIENT || recipientKey.startsWith(RESULT_RECIPIENT_PREFIX)) {
          const projectId = recipientKey === SYSTEM_RESULT_RECIPIENT ? null : recipientKey.slice(RESULT_RECIPIENT_PREFIX.length);
          const last = lastResultAt(projectId);
          if (last !== undefined && nowMs - last < policy.resultWindowMs) continue;
          commitDigestBatch({ recipientKey, batchKey: `results:${ulid()}`, windowEndAt: nowMs });
          continue;
        }
        if (digestWindowMs > 0 && nowMs - Date.parse(oldestAt) < digestWindowMs) continue;
        commitDigestBatch({ recipientKey, batchKey: `digest:${ulid()}`, windowEndAt: nowMs });
      }
    },

    // §2.1: once a day, per project, what waits, what was done, what runs, what is stuck — the
    // projects where any of that changed since the last one, and nothing when none did. The first
    // one is the point changes are counted from. `due` is the latest scheduled moment up to now.
    // Inside a write. True when one was composed.
    dailyBrief(now: Date, due: Date, mark: { read(): BriefMark | null; write(value: BriefMark): void }): boolean {
      const before = mark.read();
      if (before !== null && Date.parse(before.due) >= due.getTime()) return false;
      const projects = db.all<{ id: string; name: string }>(`SELECT id, name FROM project WHERE ${IN_SIGHT} ORDER BY rowid`);
      const states = Object.fromEntries(projects.map(({ id }) => [id, briefState(id)]));
      mark.write({ due: due.toISOString(), taken: nowIso(), projects: states });
      if (before === null) return false;
      const lines: string[] = [];
      for (const { id, name } of projects) {
        const state = states[id]!;
        const done = db.all<{ id: string }>(`SELECT id FROM task WHERE project_id = ? AND state = 'done' AND closed_at > ? ORDER BY rowid`, id, before.taken).map((row) => row.id);
        if (done.length === 0 && JSON.stringify(state) === JSON.stringify(before.projects[id] ?? null)) continue;
        const parts = [titled('等你', state.waiting), titled('完成', done), titled('在跑', state.running), titled('卡住', state.held)].filter(Boolean);
        lines.push(`【${name}】${parts.length > 0 ? parts.join('；') : '都结束了'}`);
      }
      if (lines.length === 0) return false;
      deps.enqueue('brief', { external_id: `brief:${due.toISOString()}`, lines });
      return true;
    },
  };
}

export const DAILY_BRIEF_KEY = BRIEF_KEY;
export type { BriefMark };

// The latest moment at `clock` (local "HH:MM") up to `now`: by calendar, so daylight saving
// cannot move it.
export function latestMoment(now: Date, clock: string): Date {
  const [hour, minute] = clock.split(':').map(Number) as [number, number];
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate(), hour, minute);
  return today.getTime() <= now.getTime() ? today : new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1, hour, minute);
}
