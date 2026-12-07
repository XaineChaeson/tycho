// Notification routing (Wave 2D): one three-tier decision for events, one quiet-window rule, and one
// idempotent outbox that turns digest-tier events into single-commit briefs.
//
// "Start Quiet" is the default: an event whose type is not on the interrupt whitelist stays quiet, and
// a type the vocabulary does not know is refused rather than guessed at. Quiet hours delay the
// non-urgent interrupt into the digest; an explicit urgency declaration crosses the window only when
// the policy says it may.
//
// Quiet hours are pure arithmetic on an explicitly supplied local minute of day: this module never
// asks the host for its timezone, and the tests never wait for a real clock. There is no timer here
// either -- the router reads the injected clock and nothing else.
//
// The outbox is a port with an in-memory reference implementation. Two rules keep it from flooding:
// the same notification key with the same canonical payload is one record, and an open circuit's
// first open is one interrupt per epoch. A digest batch commits once per batch key, and an
// uncertain send stays uncertain until it is explicitly reconciled, so it can never be blindly
// resent. Error messages are developer-facing English; the machine-readable contract is the error
// `code`.
import { createHash } from 'node:crypto';

export type Clock = () => number;

// ------------------------------------------------------------------------------------------------
// Tiers and the decision table
// ------------------------------------------------------------------------------------------------

export const NOTIFICATION_TIERS = ['silent', 'digest', 'interrupt'] as const;

export type NotificationTier = (typeof NOTIFICATION_TIERS)[number];

export function isNotificationTier(value: unknown): value is NotificationTier {
  return typeof value === 'string' && (NOTIFICATION_TIERS as readonly string[]).includes(value);
}

// The closed vocabulary. A producer that needs another kind of event changes this contract instead of
// passing a free-form string, so an unrouted event can never arrive by accident.
export const NOTIFICATION_EVENT_TYPES = [
  // Interrupt class: these carry a decision, a deadline, an unknown scene or an explicit ask.
  'blocking_decision',
  'default_timeout_escalation',
  'breaker_opened',
  'node_unverified_offline',
  'ready_delivery',
  'critical_persistence_failure',
  // Digest class: worth telling the owner once, at the next brief, and never before.
  'task_completed',
  'consolidation_summary',
  'advisory',
  'recovery_notice',
  'compute_pool_sleep_wake',
  // Silent class: the ledger and the timeline only, zero pushes.
  'heartbeat',
  'progress',
  'idempotent_duplicate',
  'no_change_scan',
  'internal_coordination',
] as const;

export type NotificationEventType = (typeof NOTIFICATION_EVENT_TYPES)[number];

export function isNotificationEventType(value: unknown): value is NotificationEventType {
  return typeof value === 'string' && (NOTIFICATION_EVENT_TYPES as readonly string[]).includes(value);
}

export const INTERRUPT_EVENT_TYPES = [
  'blocking_decision',
  'default_timeout_escalation',
  'breaker_opened',
  'node_unverified_offline',
  'ready_delivery',
  'critical_persistence_failure',
] as const satisfies readonly NotificationEventType[];

export const DIGEST_EVENT_TYPES = [
  'task_completed',
  'consolidation_summary',
  'advisory',
  'recovery_notice',
  'compute_pool_sleep_wake',
] as const satisfies readonly NotificationEventType[];

export const SILENT_EVENT_TYPES = [
  'heartbeat',
  'progress',
  'idempotent_duplicate',
  'no_change_scan',
  'internal_coordination',
] as const satisfies readonly NotificationEventType[];

// The one place a default tier is written down. An event type appears exactly once.
export const DEFAULT_TIER_BY_EVENT_TYPE: Readonly<Record<NotificationEventType, NotificationTier>> = {
  blocking_decision: 'interrupt',
  default_timeout_escalation: 'interrupt',
  breaker_opened: 'interrupt',
  node_unverified_offline: 'interrupt',
  ready_delivery: 'interrupt',
  critical_persistence_failure: 'interrupt',
  task_completed: 'digest',
  consolidation_summary: 'digest',
  advisory: 'digest',
  recovery_notice: 'digest',
  compute_pool_sleep_wake: 'digest',
  heartbeat: 'silent',
  progress: 'silent',
  idempotent_duplicate: 'silent',
  no_change_scan: 'silent',
  internal_coordination: 'silent',
};

export interface NotificationEvent {
  readonly type: NotificationEventType;
  // An explicit urgency declaration from the producer: the only claim that may cross a quiet window,
  // and only when the policy allows it. It is never inferred from text.
  readonly urgent?: boolean;
  // breaker_opened: the circuit this open belongs to. Required for that type so repeats are provable.
  readonly scopeKey?: string | null;
  readonly breakerEpoch?: number | null;
  // node_unverified_offline: true only while the unknown scene actually blocks an active work line.
  readonly blocksActiveWork?: boolean;
  // ready_delivery: an explicit notify_owner readiness delivery.
  readonly notifyOwner?: boolean;
}

// ------------------------------------------------------------------------------------------------
// Quiet hours: pure arithmetic on an explicit local minute of day
// ------------------------------------------------------------------------------------------------

export interface QuietHoursWindow {
  // Minutes since local midnight. `startMinute` is inclusive, `endMinute` is exclusive, and a start
  // after the end means the window crosses midnight. Equal ends mean an empty window.
  readonly startMinute: number;
  readonly endMinute: number;
}

export interface NotificationPolicy {
  readonly quietHours?: QuietHoursWindow | null;
  // The explicit local minute of day, or the explicit UTC minute plus an offset. Supplying neither
  // while a quiet window is configured is refused: the host's implicit timezone is not a default.
  readonly localMinuteOfDay?: number | null;
  readonly utcMinuteOfDay?: number | null;
  readonly utcOffsetMinutes?: number | null;
  readonly allowUrgentBypass?: boolean;
  // Extra whitelist declarations promoted to interrupt for this call site only.
  readonly interruptTypes?: readonly NotificationEventType[] | null;
}

function requireInteger(value: unknown, field: string, min: number, max: number): number {
  if (!Number.isInteger(value) || (value as number) < min || (value as number) > max) {
    throw invalidInput(`${field} must be an integer between ${min} and ${max}`, { field, value });
  }
  return value as number;
}

export function isWithinQuietHours(window: QuietHoursWindow, minuteOfDay: number): boolean {
  if (!window || typeof window !== 'object') throw invalidInput('a quiet window must be an object', { field: 'quietHours' });
  const start = requireInteger(window.startMinute, 'quietHours.startMinute', 0, 1439);
  const end = requireInteger(window.endMinute, 'quietHours.endMinute', 0, 1439);
  const minute = requireInteger(minuteOfDay, 'minuteOfDay', 0, 1439);
  if (start === end) return false;
  // A window that crosses midnight is the union of its two halves, not an interval test that would
  // be empty by construction.
  return start < end ? minute >= start && minute < end : minute >= start || minute < end;
}

// The only conversion between an absolute instant and a local minute this module accepts: an explicit
// offset, never the host's zone.
export function localMinuteOfDayFrom(utcMinuteOfDay: number, offsetMinutes: number): number {
  const utc = requireInteger(utcMinuteOfDay, 'utcMinuteOfDay', 0, 1439);
  const offset = requireInteger(offsetMinutes, 'utcOffsetMinutes', -1440, 1440);
  return (((utc + offset) % 1440) + 1440) % 1440;
}

function resolveLocalMinute(policy: NotificationPolicy): number | null {
  const local = policy.localMinuteOfDay;
  if (local !== undefined && local !== null) return requireInteger(local, 'localMinuteOfDay', 0, 1439);
  const utc = policy.utcMinuteOfDay;
  if (utc !== undefined && utc !== null) {
    const offset = policy.utcOffsetMinutes === undefined || policy.utcOffsetMinutes === null ? 0 : policy.utcOffsetMinutes;
    return localMinuteOfDayFrom(utc, requireInteger(offset, 'utcOffsetMinutes', -1440, 1440));
  }
  return null;
}

// ------------------------------------------------------------------------------------------------
// Errors
// ------------------------------------------------------------------------------------------------

export const NOTIFICATION_ERROR_CODES = [
  'INVALID_INPUT',
  // The same dedupe key arrived with different content.
  'NOTIFICATION_KEY_CONFLICT',
  // The same batch key arrived with a different recipient or window.
  'BATCH_KEY_CONFLICT',
  'BATCH_NOT_FOUND',
  // A state transition the batch's current state does not allow.
  'INVALID_BATCH_STATE',
  // Reconciliation was asked for without an uncertain send to reconcile.
  'BATCH_NOT_INDETERMINATE',
] as const;

export type NotificationErrorCode = (typeof NOTIFICATION_ERROR_CODES)[number];

export class NotificationError extends Error {
  readonly code: NotificationErrorCode;
  readonly details: Readonly<Record<string, unknown>>;

  constructor(code: NotificationErrorCode, message: string, details: Readonly<Record<string, unknown>> = {}) {
    super(message);
    this.name = 'NotificationError';
    this.code = code;
    this.details = details;
  }
}

function invalidInput(message: string, details: Readonly<Record<string, unknown>> = {}): NotificationError {
  return new NotificationError('INVALID_INPUT', message, details);
}

function requireNonEmptyString(value: unknown, field: string): string {
  if (typeof value !== 'string' || value.trim() === '') throw invalidInput(`${field} must be a non-empty string`, { field, value });
  return value;
}

function assertNotificationEvent(event: unknown): NotificationEvent {
  if (!event || typeof event !== 'object') throw invalidInput('a notification event must be an object', { field: 'event' });
  const candidate = event as NotificationEvent;
  // Fail closed: an event the vocabulary does not know is refused, never quietly logged.
  if (!isNotificationEventType(candidate.type)) {
    throw invalidInput('unknown notification event type', { field: 'event.type', value: candidate.type });
  }
  for (const flag of ['urgent', 'blocksActiveWork', 'notifyOwner'] as const) {
    const value = candidate[flag];
    if (value !== undefined && value !== null && typeof value !== 'boolean') {
      throw invalidInput(`${flag} must be a boolean when present`, { field: `event.${flag}`, value });
    }
  }
  if (candidate.type === 'breaker_opened') {
    requireNonEmptyString(candidate.scopeKey, 'event.scopeKey');
    requireInteger(candidate.breakerEpoch, 'event.breakerEpoch', 0, Number.MAX_SAFE_INTEGER);
  }
  return candidate;
}

// The one classification: base tier from the whitelist, the two conditional interrupt types, an
// optional call-site whitelist, then the quiet window.
export function classifyNotification(event: NotificationEvent, policy: NotificationPolicy = {}): NotificationTier {
  const candidate = assertNotificationEvent(event);
  if (policy === null || typeof policy !== 'object') throw invalidInput('a notification policy must be an object', { field: 'policy' });

  const quietHours = policy.quietHours === undefined || policy.quietHours === null ? null : policy.quietHours;
  const quietStart = quietHours === null ? null : requireInteger(quietHours.startMinute, 'quietHours.startMinute', 0, 1439);
  const quietEnd = quietHours === null ? null : requireInteger(quietHours.endMinute, 'quietHours.endMinute', 0, 1439);
  const allowUrgentBypass = policy.allowUrgentBypass === undefined || policy.allowUrgentBypass === null ? false : policy.allowUrgentBypass;
  if (typeof allowUrgentBypass !== 'boolean') throw invalidInput('allowUrgentBypass must be a boolean', { field: 'allowUrgentBypass' });
  const extraInterrupts = resolveExtraInterruptTypes(policy.interruptTypes);
  const localMinute = resolveLocalMinute(policy);

  let tier = DEFAULT_TIER_BY_EVENT_TYPE[candidate.type];
  // Two types interrupt only under the condition the brief names; without it they are an ordinary
  // report to be batched, which is the quieter and safer reading.
  if (candidate.type === 'ready_delivery' && candidate.notifyOwner !== true) tier = 'digest';
  if (candidate.type === 'node_unverified_offline' && candidate.blocksActiveWork !== true) tier = 'digest';
  if (extraInterrupts.has(candidate.type)) tier = 'interrupt';

  if (quietStart === null || quietEnd === null) return tier;
  if (localMinute === null) {
    throw invalidInput('quiet hours need an explicit local minute of day or an explicit UTC minute and offset', { field: 'quietHours' });
  }
  if (!isWithinQuietHours({ startMinute: quietStart, endMinute: quietEnd }, localMinute)) return tier;
  if (tier !== 'interrupt') return tier;
  // Inside the window, every interrupt waits for the digest unless the producer declared it urgent
  // and the policy lets urgency through.
  return allowUrgentBypass && candidate.urgent === true ? 'interrupt' : 'digest';
}

function resolveExtraInterruptTypes(raw: readonly NotificationEventType[] | null | undefined): ReadonlySet<NotificationEventType> {
  const out = new Set<NotificationEventType>();
  if (raw === undefined || raw === null) return out;
  if (!Array.isArray(raw)) throw invalidInput('interruptTypes must be an array of known event types', { field: 'interruptTypes' });
  for (const type of raw) {
    if (!isNotificationEventType(type)) throw invalidInput('interruptTypes must name known event types', { field: 'interruptTypes', value: type });
    out.add(type);
  }
  return out;
}

// ------------------------------------------------------------------------------------------------
// Canonical payloads
// ------------------------------------------------------------------------------------------------

function sha256Hex(input: string): string {
  return createHash('sha256').update(input, 'utf8').digest('hex');
}

// Canonical form for hashing: sorted keys, undefined object members dropped as `JSON.stringify` drops
// them, and values the hash cannot be stable about (non-finite numbers, undefined array items,
// non-plain objects) refused rather than coerced.
export function canonicalPayloadJson(value: unknown): string {
  return JSON.stringify(canonicalPayloadValue(value, 'payload'));
}

function canonicalPayloadValue(value: unknown, path: string): unknown {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return value;
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw invalidInput('a payload number must be finite', { field: path, value });
    return value;
  }
  if (Array.isArray(value)) {
    return value.map((item, index) => {
      if (item === undefined) throw invalidInput('a payload array item must not be undefined', { field: `${path}[${index}]` });
      return canonicalPayloadValue(item, `${path}[${index}]`);
    });
  }
  if (typeof value === 'object') {
    const prototype = Object.getPrototypeOf(value);
    if (prototype !== Object.prototype && prototype !== null) {
      throw invalidInput('a payload object must be a plain object', { field: path });
    }
    const record = value as Record<string, unknown>;
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(record).sort()) {
      const item = record[key];
      if (item === undefined) continue;
      out[key] = canonicalPayloadValue(item, `${path}.${key}`);
    }
    return out;
  }
  throw invalidInput('a payload value must be JSON-shaped', { field: path, value: typeof value });
}

// A caller cannot hand in its own payload hash: the hash is what makes the same key idempotent and a
// caller-chosen value would let two different bodies pass as one notification.
const FORBIDDEN_ENQUEUE_FIELDS = ['payloadHash', 'hash'] as const;

function payloadHashOf(canonicalJson: string): string {
  return sha256Hex(`tycho:notification:payload:1|${canonicalJson}`);
}

function notificationIdOf(recipientKey: string, dedupeKey: string): string {
  return `ntf_${sha256Hex(`tycho:notification:id:1|${recipientKey}|${dedupeKey}`).slice(0, 32)}`;
}

// ------------------------------------------------------------------------------------------------
// Outbox: records, batches and the store port
// ------------------------------------------------------------------------------------------------

export const OUTBOX_NOTIFICATION_STATUSES = [
  // Waiting: an interrupt for the sender, a digest for the next brief.
  'pending',
  // Packed into a committed digest batch.
  'batched',
  // Confirmed delivered.
  'delivered',
  // Silent tier: the ledger and the timeline only, never a push.
  'logged',
  // A repeated observation of an already-announced circuit open.
  'suppressed',
] as const;

export type OutboxNotificationStatus = (typeof OUTBOX_NOTIFICATION_STATUSES)[number];

export interface OutboxNotificationRecord {
  readonly id: string;
  readonly dedupeKey: string;
  readonly recipientKey: string;
  readonly tier: NotificationTier;
  readonly status: OutboxNotificationStatus;
  readonly payloadHash: string;
  readonly payload: string;
  readonly createdAt: number;
  readonly batchKey: string | null;
  readonly suppressedReason?: string | null;
}

export const DIGEST_BATCH_STATUSES = ['committed', 'delivered', 'failed', 'indeterminate', 'released'] as const;

export type DigestBatchStatus = (typeof DIGEST_BATCH_STATUSES)[number];

export interface DigestBatchRecord {
  readonly batchKey: string;
  readonly recipientKey: string;
  readonly windowEndAt: number;
  readonly committedAt: number;
  readonly status: DigestBatchStatus;
  readonly itemIds: readonly string[];
}

export interface BreakerEpochRecord {
  readonly scopeKey: string;
  readonly breakerEpoch: number;
  readonly notificationId: string;
  readonly at: number;
}

export interface BreakerSuppressionRecord {
  readonly scopeKey: string;
  readonly breakerEpoch: number;
  readonly firstNotificationId: string;
  readonly at: number;
}

export interface OutboxNotificationFilter {
  readonly recipientKey?: string;
  readonly tier?: NotificationTier;
  readonly status?: OutboxNotificationStatus;
  readonly batchKey?: string | null;
}

export interface OutboxItemWrite {
  readonly id: string;
  readonly status: OutboxNotificationStatus;
  readonly batchKey: string | null;
  readonly suppressedReason?: string | null;
}

export interface OutboxBatchWrite {
  readonly batch: DigestBatchRecord;
  // Applied with the batch record in one transaction; omitted when the transition leaves the items
  // exactly as they were.
  readonly items?: readonly OutboxItemWrite[];
}

export interface OutboxStore {
  getNotification(id: string): OutboxNotificationRecord | null;
  findNotificationByDedupeKey(dedupeKey: string): OutboxNotificationRecord | null;
  putNotification(record: OutboxNotificationRecord): void;
  listNotifications(filter?: OutboxNotificationFilter): readonly OutboxNotificationRecord[];
  getBatch(batchKey: string): DigestBatchRecord | null;
  // Atomic: the batch record and every listed item land together, or none of them does.
  applyBatchWrite(write: OutboxBatchWrite): void;
  getBreakerEpoch(scopeKey: string, breakerEpoch: number): BreakerEpochRecord | null;
  putBreakerEpoch(record: BreakerEpochRecord): void;
  putSuppression(record: BreakerSuppressionRecord): void;
  listSuppressions(): readonly BreakerSuppressionRecord[];
}

// The in-memory reference implementation the contract tests run on; the ledger-backed store lands
// with the SQLite wiring. `applyBatchWrite` mutates the map in one step, which is what "atomic" means
// for a store with no transaction of its own.
export function createMemoryOutboxStore(): OutboxStore {
  const notifications = new Map<string, OutboxNotificationRecord>();
  const batches = new Map<string, DigestBatchRecord>();
  const epochs = new Map<string, BreakerEpochRecord>();
  const suppressions: BreakerSuppressionRecord[] = [];

  const matches = (record: OutboxNotificationRecord, filter: OutboxNotificationFilter): boolean => {
    if (filter.recipientKey !== undefined && record.recipientKey !== filter.recipientKey) return false;
    if (filter.tier !== undefined && record.tier !== filter.tier) return false;
    if (filter.status !== undefined && record.status !== filter.status) return false;
    if (filter.batchKey !== undefined && record.batchKey !== filter.batchKey) return false;
    return true;
  };

  return {
    getNotification: (id) => notifications.get(id) ?? null,
    findNotificationByDedupeKey: (dedupeKey) => {
      for (const record of notifications.values()) if (record.dedupeKey === dedupeKey) return record;
      return null;
    },
    putNotification: (record) => {
      notifications.set(record.id, record);
    },
    listNotifications: (filter = {}) => [...notifications.values()].filter((record) => matches(record, filter)),
    getBatch: (batchKey) => batches.get(batchKey) ?? null,
    applyBatchWrite: ({ batch, items }) => {
      // Validate first, then mutate: a write the store will refuse leaves the store untouched.
      for (const item of items ?? []) {
        if (!notifications.has(item.id)) throw invalidInput('a batch write may only touch its own items', { field: 'items.id', value: item.id });
      }
      batches.set(batch.batchKey, batch);
      for (const item of items ?? []) {
        const record = notifications.get(item.id)!;
        notifications.set(item.id, {
          ...record,
          status: item.status,
          batchKey: item.batchKey,
          suppressedReason: item.suppressedReason === undefined ? record.suppressedReason ?? null : item.suppressedReason,
        });
      }
    },
    getBreakerEpoch: (scopeKey, breakerEpoch) => epochs.get(`${scopeKey}|${breakerEpoch}`) ?? null,
    putBreakerEpoch: (record) => {
      epochs.set(`${record.scopeKey}|${record.breakerEpoch}`, record);
    },
    putSuppression: (record) => {
      suppressions.push(record);
    },
    listSuppressions: () => suppressions,
  };
}

// ------------------------------------------------------------------------------------------------
// The router
// ------------------------------------------------------------------------------------------------

export interface NotificationEnqueueInput {
  readonly dedupeKey: string;
  readonly recipientKey: string;
  readonly event: NotificationEvent;
  readonly payload: Readonly<Record<string, unknown>>;
  readonly policy?: NotificationPolicy | null;
}

export interface NotificationEnqueueResult {
  readonly status: 'queued' | 'duplicate' | 'suppressed_duplicate_epoch';
  // The stored record: the same record for a duplicate key, the silent suppressed observation for a
  // repeated circuit open, and the newly queued record otherwise.
  readonly record: OutboxNotificationRecord | null;
  readonly suppression: BreakerSuppressionRecord | null;
}

export interface DigestBatchInput {
  readonly recipientKey: string;
  readonly batchKey: string;
  readonly windowEndAt: number;
  readonly maxItems?: number | null;
}

export interface DigestBatchResult {
  readonly status: 'committed' | 'duplicate' | 'empty';
  readonly batch: DigestBatchRecord | null;
}

export interface BatchFailureInput {
  readonly reason: string;
}

export interface BatchDeliveryInput {
  readonly receiptRef?: string | null;
}

export interface BatchReconcileInput {
  readonly outcome: 'delivered' | 'not_delivered';
  readonly receiptRef?: string | null;
}

export interface OutboxRouter {
  enqueueNotification(input: NotificationEnqueueInput): NotificationEnqueueResult;
  commitDigestBatch(input: DigestBatchInput): DigestBatchResult;
  markBatchDelivered(batchKey: string, input?: BatchDeliveryInput): DigestBatchRecord;
  markBatchFailed(batchKey: string, input: BatchFailureInput): DigestBatchRecord;
  markBatchIndeterminate(batchKey: string, input: BatchFailureInput): DigestBatchRecord;
  reconcileBatch(batchKey: string, input: BatchReconcileInput): DigestBatchRecord;
}

function compareNotificationRecords(left: OutboxNotificationRecord, right: OutboxNotificationRecord): number {
  if (left.createdAt !== right.createdAt) return left.createdAt - right.createdAt;
  // Codepoint order, not locale order: the batch must come out the same on every machine.
  if (left.dedupeKey !== right.dedupeKey) return left.dedupeKey < right.dedupeKey ? -1 : 1;
  return left.id < right.id ? -1 : left.id > right.id ? 1 : 0;
}

export function createOutboxRouter(store: OutboxStore, clock: Clock = () => Date.now()): OutboxRouter {
  const now = (): number => {
    const at = clock();
    if (!Number.isFinite(at)) throw invalidInput('the injected clock must return a finite instant', { field: 'at', value: at });
    return at;
  };

  const batchByKey = (batchKey: string): DigestBatchRecord => {
    const batch = store.getBatch(batchKey);
    if (batch === null) throw new NotificationError('BATCH_NOT_FOUND', 'no digest batch carries this key', { batchKey });
    return batch;
  };

  const transition = (
    batchKey: string,
    expect: DigestBatchStatus,
    to: DigestBatchStatus,
    items: (batch: DigestBatchRecord) => readonly OutboxItemWrite[] | undefined,
  ): DigestBatchRecord => {
    const batch = batchByKey(batchKey);
    if (batch.status !== expect) {
      throw new NotificationError('INVALID_BATCH_STATE', `a batch in state ${batch.status} cannot become ${to}`, { batchKey, from: batch.status, to });
    }
    const next: DigestBatchRecord = { ...batch, status: to };
    const writes = items(batch);
    store.applyBatchWrite(writes === undefined ? { batch: next } : { batch: next, items: writes });
    return next;
  };

  const releasedItems = (batch: DigestBatchRecord): readonly OutboxItemWrite[] =>
    batch.itemIds.map((id) => ({ id, status: 'pending' as const, batchKey: null }));

  const deliveredItems = (batch: DigestBatchRecord): readonly OutboxItemWrite[] =>
    batch.itemIds.map((id) => ({ id, status: 'delivered' as const, batchKey: batch.batchKey }));

  return {
    enqueueNotification: (input) => {
      if (!input || typeof input !== 'object') throw invalidInput('enqueueNotification needs an input object', { field: 'input' });
      for (const field of FORBIDDEN_ENQUEUE_FIELDS) {
        if (field in input) throw invalidInput('the payload hash is computed here; a supplied hash cannot override it', { field });
      }
      const dedupeKey = requireNonEmptyString(input.dedupeKey, 'dedupeKey');
      const recipientKey = requireNonEmptyString(input.recipientKey, 'recipientKey');
      const event = assertNotificationEvent(input.event);
      const payload = input.payload;
      if (!payload || typeof payload !== 'object' || Array.isArray(payload)) throw invalidInput('a notification payload must be a plain object', { field: 'payload' });
      const canonicalJson = canonicalPayloadJson(payload);
      const payloadHash = payloadHashOf(canonicalJson);

      // The key is the identity: the same key with the same canonical body is one notification, and
      // the same key with a different body is a caller bug, not a silent replacement.
      const existing = store.findNotificationByDedupeKey(dedupeKey);
      if (existing !== null) {
        if (existing.payloadHash === payloadHash) return { status: 'duplicate', record: existing, suppression: null };
        throw new NotificationError('NOTIFICATION_KEY_CONFLICT', 'the same notification key arrived with different content', { dedupeKey });
      }

      const tier = classifyNotification(event, input.policy ?? {});
      const at = now();
      const id = notificationIdOf(recipientKey, dedupeKey);

      if (event.type === 'breaker_opened') {
        const scopeKey = requireNonEmptyString(event.scopeKey, 'event.scopeKey');
        const breakerEpoch = requireInteger(event.breakerEpoch, 'event.breakerEpoch', 0, Number.MAX_SAFE_INTEGER);
        const first = store.getBreakerEpoch(scopeKey, breakerEpoch);
        // One interrupt per open circuit per epoch. A later observation is recorded on the timeline
        // and never sent, and only an interrupt counts as the announcement.
        if (tier === 'interrupt' && first !== null) {
          const suppression: BreakerSuppressionRecord = { scopeKey, breakerEpoch, firstNotificationId: first.notificationId, at };
          store.putSuppression(suppression);
          const suppressed: OutboxNotificationRecord = {
            id,
            dedupeKey,
            recipientKey,
            tier,
            status: 'suppressed',
            payloadHash,
            payload: canonicalJson,
            createdAt: at,
            batchKey: null,
            suppressedReason: 'duplicate_breaker_epoch',
          };
          store.putNotification(suppressed);
          return { status: 'suppressed_duplicate_epoch', record: suppressed, suppression };
        }
        if (tier === 'interrupt') store.putBreakerEpoch({ scopeKey, breakerEpoch, notificationId: id, at });
      }

      const record: OutboxNotificationRecord = {
        id,
        dedupeKey,
        recipientKey,
        tier,
        // A silent event is logged and done; it is never waiting for a push.
        status: tier === 'silent' ? 'logged' : 'pending',
        payloadHash,
        payload: canonicalJson,
        createdAt: at,
        batchKey: null,
        suppressedReason: null,
      };
      store.putNotification(record);
      return { status: 'queued', record, suppression: null };
    },

    commitDigestBatch: (input) => {
      if (!input || typeof input !== 'object') throw invalidInput('commitDigestBatch needs an input object', { field: 'input' });
      const recipientKey = requireNonEmptyString(input.recipientKey, 'recipientKey');
      const batchKey = requireNonEmptyString(input.batchKey, 'batchKey');
      if (!Number.isFinite(input.windowEndAt)) throw invalidInput('windowEndAt must be a finite instant', { field: 'windowEndAt', value: input.windowEndAt });
      let maxItems: number | null = null;
      if (input.maxItems !== undefined && input.maxItems !== null) {
        if (!Number.isInteger(input.maxItems) || input.maxItems < 1) throw invalidInput('maxItems must be a positive integer', { field: 'maxItems', value: input.maxItems });
        maxItems = input.maxItems;
      }

      const existing = store.getBatch(batchKey);
      if (existing !== null) {
        if (existing.recipientKey !== recipientKey || existing.windowEndAt !== input.windowEndAt) {
          throw new NotificationError('BATCH_KEY_CONFLICT', 'the same batch key arrived with a different recipient or window', { batchKey });
        }
        // Re-running the same batch key returns the same batch: it was committed once.
        return { status: 'duplicate', batch: existing };
      }

      const waiting = store
        .listNotifications({ recipientKey, tier: 'digest', status: 'pending' })
        .slice()
        .sort(compareNotificationRecords);
      const selected = maxItems === null ? waiting : waiting.slice(0, maxItems);
      // No empty briefs: zero waiting items produce no batch row at all.
      if (selected.length === 0) return { status: 'empty', batch: null };

      const batch: DigestBatchRecord = {
        batchKey,
        recipientKey,
        windowEndAt: input.windowEndAt,
        committedAt: now(),
        status: 'committed',
        itemIds: selected.map((record) => record.id),
      };
      store.applyBatchWrite({
        batch,
        items: selected.map((record) => ({ id: record.id, status: 'batched' as const, batchKey })),
      });
      return { status: 'committed', batch };
    },

    markBatchDelivered: (batchKey, input = {}) => {
      const receiptRef = input.receiptRef;
      if (receiptRef !== undefined && receiptRef !== null && typeof receiptRef !== 'string') throw invalidInput('receiptRef must be a string', { field: 'receiptRef' });
      return transition(batchKey, 'committed', 'delivered', deliveredItems);
    },

    // A confirmed failure delivered nothing, so the items are released for a later brief. Only an
    // uncertain answer is held, because it may have reached the owner.
    markBatchFailed: (batchKey, input) => {
      if (!input || typeof input !== 'object') throw invalidInput('markBatchFailed needs an input object', { field: 'input' });
      requireNonEmptyString(input.reason, 'reason');
      return transition(batchKey, 'committed', 'failed', releasedItems);
    },

    markBatchIndeterminate: (batchKey, input) => {
      if (!input || typeof input !== 'object') throw invalidInput('markBatchIndeterminate needs an input object', { field: 'input' });
      requireNonEmptyString(input.reason, 'reason');
      // The items stay attached to this batch: nothing is released, so nothing can be resent.
      return transition(batchKey, 'committed', 'indeterminate', () => undefined);
    },

    reconcileBatch: (batchKey, input) => {
      if (!input || typeof input !== 'object') throw invalidInput('reconcileBatch needs an input object', { field: 'input' });
      const batch = batchByKey(batchKey);
      if (batch.status !== 'indeterminate') {
        throw new NotificationError('BATCH_NOT_INDETERMINATE', 'only an uncertain batch needs reconciliation', { batchKey, from: batch.status });
      }
      const receiptRef = input.receiptRef;
      if (receiptRef !== undefined && receiptRef !== null && typeof receiptRef !== 'string') throw invalidInput('receiptRef must be a string', { field: 'receiptRef' });
      if (input.outcome === 'delivered') {
        const next: DigestBatchRecord = { ...batch, status: 'delivered' };
        store.applyBatchWrite({ batch: next, items: deliveredItems(batch) });
        return next;
      }
      if (input.outcome !== 'not_delivered') throw invalidInput('reconcileBatch outcome must be delivered or not_delivered', { field: 'outcome', value: input.outcome });
      const next: DigestBatchRecord = { ...batch, status: 'released' };
      store.applyBatchWrite({ batch: next, items: releasedItems(batch) });
      return next;
    },
  };
}
