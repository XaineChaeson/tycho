// SQLite ledger-backed OutboxStore (Wave 2E-2b).
//
// Persists routed logical notifications in the v67 `push` table (reusing existing NOT NULL / UNIQUE
// columns alongside the v67 routing columns) and digest batches in `notification_batch`.
//
// Invariants maintained here:
//   - Legacy v66 `push` rows (`route_status IS NULL`) are invisible to routed reads, never swept
//     into digest batches, and never overwritten by routed writes.
//   - Epoch millisecond timestamps convert losslessly to/from canonical UTC ISO-8601 `TEXT NOT NULL`
//     at the storage boundary (`push.created_at`, `notification_batch.{window_end_at, committed_at}`).
//   - Batch commits and member item updates land atomically inside `BEGIN IMMEDIATE` at top level
//     or a nested `SAVEPOINT` when already inside an outer SQLite transaction.
//   - Breaker deduplication aligns with `idx_push_breaker_interrupt_once`: at most one unsuppressed
//     `breaker_opened` `interrupt` per `(breaker_scope, breaker_epoch)`, while quiet-hours
//     downgraded `digest` rows and repeated `suppressed` observations (carrying
//     `first_notification_id`) coexist cleanly.
import type { DatabaseSync, SQLInputValue } from 'node:sqlite';
import {
  DIGEST_BATCH_STATUSES,
  NOTIFICATION_TIERS,
  NotificationError,
  OUTBOX_NOTIFICATION_STATUSES,
  isNotificationEventType,
  type BreakerEpochRecord,
  type BreakerSuppressionRecord,
  type DigestBatchRecord,
  type DigestBatchStatus,
  type NotificationEventType,
  type NotificationTier,
  type OutboxBatchWrite,
  type OutboxItemWrite,
  type OutboxNotificationFilter,
  type OutboxNotificationRecord,
  type OutboxNotificationStatus,
  type OutboxStore,
} from './notification-routing.ts';

export interface LegacyPushColumns {
  readonly level?: string;
  readonly kind?: string;
  readonly state?: 'open' | 'sent' | 'closed';
  readonly lastAt?: string | null;
}

export interface LedgerNotificationStoreOptions {
  // Optional explicit resolver for `push.project_id` (nullable FK to `project(id)`). When omitted,
  // a non-empty `project_id` string inside the JSON payload is persisted only when that project row
  // exists in `project`; otherwise `NULL` is stored.
  readonly resolveProjectId?: (record: OutboxNotificationRecord) => string | null;
  // Optional projection onto legacy `push` columns (`level`, `kind`, `state`, `last_at`) so
  // production `service/pushes.ts` can preserve reminder/result-window compatibility on routed rows
  // without altering the v67 routing columns or default standalone store behavior.
  readonly resolveLegacyColumns?: (
    record: OutboxNotificationRecord,
    existing: { readonly level: string; readonly kind: string; readonly lastAt: string | null } | null,
  ) => LegacyPushColumns | undefined;
}

export interface DigestBatchFilter {
  readonly recipientKey?: string;
  readonly status?: DigestBatchStatus;
}

export interface LedgerNotificationStore extends OutboxStore {
  // Lists persisted digest batches in deterministic `(committedAt, batchKey)` order so startup
  // recovery can locate unconfirmed (`committed` / `indeterminate`) batches without guessing keys.
  listBatches(filter?: DigestBatchFilter): readonly DigestBatchRecord[];
}

interface PushNotificationRow {
  readonly id: string;
  readonly created_at: string;
  readonly key: string;
  readonly payload_json: string;
  readonly recipient_key: string | null;
  readonly event_type: string | null;
  readonly event_key: string | null;
  readonly delivery_tier: string | null;
  readonly route_status: string | null;
  readonly payload_hash: string | null;
  readonly batch_key: string | null;
  readonly breaker_scope: string | null;
  readonly breaker_epoch: number | null;
  readonly first_notification_id: string | null;
}

interface BreakerEpochRow {
  readonly id: string;
  readonly created_at: string;
  readonly breaker_scope: string;
  readonly breaker_epoch: number;
}

interface BreakerSuppressionRow {
  readonly breaker_scope: string;
  readonly breaker_epoch: number;
  readonly first_notification_id: string;
  readonly created_at: string;
}

interface DigestBatchRow {
  readonly batch_key: string;
  readonly recipient_key: string;
  readonly window_end_at: string;
  readonly committed_at: string;
  readonly status: string;
  readonly item_ids_json: string;
}

const PUSH_SELECT_COLUMNS = `
  id,
  created_at,
  key,
  payload_json,
  recipient_key,
  event_type,
  event_key,
  delivery_tier,
  route_status,
  payload_hash,
  batch_key,
  breaker_scope,
  breaker_epoch,
  first_notification_id
`;

const SUPPRESSED_BREAKER_REASON = 'duplicate_breaker_epoch';

function invalidInput(message: string, details: Readonly<Record<string, unknown>> = {}): NotificationError {
  return new NotificationError('INVALID_INPUT', message, details);
}

function requireNonEmptyString(value: unknown, field: string): string {
  if (typeof value !== 'string' || value.trim() === '') {
    throw invalidInput(`${field} must be a non-empty string`, { field, value });
  }
  return value;
}

function requireNonNegativeInteger(value: unknown, field: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    throw invalidInput(`${field} must be a non-negative safe integer`, { field, value });
  }
  return value;
}

function isNotificationTier(value: unknown): value is NotificationTier {
  return typeof value === 'string' && (NOTIFICATION_TIERS as readonly string[]).includes(value);
}

function isNotificationStatus(value: unknown): value is OutboxNotificationStatus {
  return typeof value === 'string' && (OUTBOX_NOTIFICATION_STATUSES as readonly string[]).includes(value);
}

function isDigestBatchStatus(value: unknown): value is DigestBatchStatus {
  return typeof value === 'string' && (DIGEST_BATCH_STATUSES as readonly string[]).includes(value);
}

// Lossless epoch ms -> canonical UTC ISO-8601 conversion. Sub-millisecond floats would silently
// truncate in `Date` and fail round-trip equality, so only integer epoch milliseconds are accepted.
function epochMsToIso(ms: unknown, field: string): string {
  if (typeof ms !== 'number' || !Number.isInteger(ms)) {
    throw invalidInput(`${field} must be an integer epoch millisecond timestamp`, { field, value: ms });
  }
  const date = new Date(ms);
  const time = date.getTime();
  if (!Number.isFinite(time) || time !== ms) {
    throw invalidInput(`${field} is outside the representable ISO-8601 timestamp range`, { field, value: ms });
  }
  const iso = date.toISOString();
  if (Date.parse(iso) !== ms) {
    throw invalidInput(`${field} cannot round-trip losslessly through ISO-8601`, { field, value: ms });
  }
  return iso;
}

function isoToEpochMs(iso: unknown, field: string): number {
  if (typeof iso !== 'string' || iso.trim() === '') {
    throw new Error(`corrupt ${field}: expected non-empty ISO-8601 string`);
  }
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) {
    throw new Error(`corrupt ${field}: invalid ISO-8601 timestamp "${iso}"`);
  }
  return ms;
}

// Maps v67 `route_status` onto legacy `push.state` (`open` | `sent` | `closed`) so existing
// portability checks see pending/batched items as still open while `level` (`interrupt` | `digest`
// | `silent`) keeps them disjoint from legacy `service/pushes.ts` (`wait` | `result`) loops.
function legacyStateOf(status: OutboxNotificationStatus): 'open' | 'sent' | 'closed' {
  if (status === 'pending' || status === 'batched') return 'open';
  if (status === 'delivered') return 'sent';
  return 'closed';
}

// Splits `eventKey` (`${scopeKey}|${breakerEpoch}`) from the right so scope keys that themselves
// contain `|` (for example JSON-encoded scopes with a pipe in `budgetKey`) round-trip faithfully.
function parseBreakerEventKey(eventKey: string | null): { readonly scopeKey: string; readonly breakerEpoch: number } {
  if (typeof eventKey !== 'string') {
    throw invalidInput('breaker_opened notification requires an eventKey', { field: 'record.eventKey', value: eventKey });
  }
  const sep = eventKey.lastIndexOf('|');
  if (sep <= 0) {
    throw invalidInput('breaker_opened eventKey must be "<scopeKey>|<breakerEpoch>"', { field: 'record.eventKey', value: eventKey });
  }
  const scopeKey = eventKey.slice(0, sep);
  const epochText = eventKey.slice(sep + 1);
  if (scopeKey.trim() === '' || !/^(?:0|[1-9]\d*)$/.test(epochText)) {
    throw invalidInput('breaker_opened eventKey has an invalid scopeKey or breakerEpoch', { field: 'record.eventKey', value: eventKey });
  }
  const breakerEpoch = Number(epochText);
  if (!Number.isSafeInteger(breakerEpoch)) {
    throw invalidInput('breaker_opened breakerEpoch must be a safe integer', { field: 'record.eventKey', value: eventKey });
  }
  return { scopeKey, breakerEpoch };
}

function breakerMapKey(scopeKey: string, breakerEpoch: number): string {
  return `${scopeKey}|${breakerEpoch}`;
}

function extractPayloadProjectId(payloadJson: string): string | null {
  try {
    const parsed: unknown = JSON.parse(payloadJson);
    if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
      const candidate = (parsed as Record<string, unknown>).project_id;
      if (typeof candidate === 'string' && candidate.trim() !== '') return candidate;
    }
  } catch {
    // Non-object payloads simply have no implicit project binding.
  }
  return null;
}

function rowToNotification(row: PushNotificationRow): OutboxNotificationRecord {
  if (typeof row.recipient_key !== 'string' || row.recipient_key.trim() === '') {
    throw new Error(`corrupt push row ${row.id}: missing recipient_key`);
  }
  if (!isNotificationEventType(row.event_type)) {
    throw new Error(`corrupt push row ${row.id}: unknown event_type "${String(row.event_type)}"`);
  }
  if (!isNotificationTier(row.delivery_tier)) {
    throw new Error(`corrupt push row ${row.id}: unknown delivery_tier "${String(row.delivery_tier)}"`);
  }
  if (!isNotificationStatus(row.route_status)) {
    throw new Error(`corrupt push row ${row.id}: unknown route_status "${String(row.route_status)}"`);
  }
  if (typeof row.payload_hash !== 'string' || row.payload_hash.trim() === '') {
    throw new Error(`corrupt push row ${row.id}: missing payload_hash`);
  }
  return {
    id: row.id,
    dedupeKey: row.key,
    recipientKey: row.recipient_key,
    eventType: row.event_type,
    eventKey: row.event_key,
    tier: row.delivery_tier,
    status: row.route_status,
    payloadHash: row.payload_hash,
    payload: row.payload_json,
    createdAt: isoToEpochMs(row.created_at, 'push.created_at'),
    batchKey: row.batch_key,
    suppressedReason: row.route_status === 'suppressed' ? SUPPRESSED_BREAKER_REASON : null,
  };
}

function parseItemIdsJson(raw: string, batchKey: string): readonly string[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error(`corrupt notification_batch ${batchKey}: invalid item_ids_json`);
  }
  if (!Array.isArray(parsed) || parsed.some((item) => typeof item !== 'string' || item.trim() === '')) {
    throw new Error(`corrupt notification_batch ${batchKey}: item_ids_json must be an array of non-empty strings`);
  }
  return parsed as string[];
}

function rowToBatch(row: DigestBatchRow): DigestBatchRecord {
  if (!isDigestBatchStatus(row.status)) {
    throw new Error(`corrupt notification_batch ${row.batch_key}: unknown status "${row.status}"`);
  }
  return {
    batchKey: row.batch_key,
    recipientKey: row.recipient_key,
    windowEndAt: isoToEpochMs(row.window_end_at, 'notification_batch.window_end_at'),
    committedAt: isoToEpochMs(row.committed_at, 'notification_batch.committed_at'),
    status: row.status,
    itemIds: parseItemIdsJson(row.item_ids_json, row.batch_key),
  };
}

function validateNotificationRecord(record: OutboxNotificationRecord): {
  readonly id: string;
  readonly dedupeKey: string;
  readonly recipientKey: string;
  readonly eventType: NotificationEventType;
  readonly eventKey: string | null;
  readonly tier: NotificationTier;
  readonly status: OutboxNotificationStatus;
  readonly payloadHash: string;
  readonly payload: string;
  readonly createdAtIso: string;
  readonly batchKey: string | null;
  readonly breakerScope: string | null;
  readonly breakerEpoch: number | null;
} {
  if (!record || typeof record !== 'object') {
    throw invalidInput('notification record must be an object', { field: 'record' });
  }
  const id = requireNonEmptyString(record.id, 'record.id');
  const dedupeKey = requireNonEmptyString(record.dedupeKey, 'record.dedupeKey');
  const recipientKey = requireNonEmptyString(record.recipientKey, 'record.recipientKey');
  if (!isNotificationEventType(record.eventType)) {
    throw invalidInput('unknown notification event type', { field: 'record.eventType', value: record.eventType });
  }
  const eventKey = record.eventKey === null ? null : requireNonEmptyString(record.eventKey, 'record.eventKey');
  if (!isNotificationTier(record.tier)) {
    throw invalidInput('unknown notification tier', { field: 'record.tier', value: record.tier });
  }
  if (!isNotificationStatus(record.status)) {
    throw invalidInput('unknown notification status', { field: 'record.status', value: record.status });
  }
  const payloadHash = requireNonEmptyString(record.payloadHash, 'record.payloadHash');
  if (typeof record.payload !== 'string') {
    throw invalidInput('record.payload must be a JSON string', { field: 'record.payload' });
  }
  const createdAtIso = epochMsToIso(record.createdAt, 'record.createdAt');
  const batchKey = record.batchKey === null ? null : requireNonEmptyString(record.batchKey, 'record.batchKey');

  let breakerScope: string | null = null;
  let breakerEpoch: number | null = null;
  if (record.eventType === 'breaker_opened') {
    const parsed = parseBreakerEventKey(eventKey);
    breakerScope = parsed.scopeKey;
    breakerEpoch = parsed.breakerEpoch;
  }

  return {
    id,
    dedupeKey,
    recipientKey,
    eventType: record.eventType,
    eventKey,
    tier: record.tier,
    status: record.status,
    payloadHash,
    payload: record.payload,
    createdAtIso,
    batchKey,
    breakerScope,
    breakerEpoch,
  };
}

function validateBatchRecord(batch: DigestBatchRecord): {
  readonly batchKey: string;
  readonly recipientKey: string;
  readonly windowEndAtIso: string;
  readonly committedAtIso: string;
  readonly status: DigestBatchStatus;
  readonly itemIdsJson: string;
} {
  if (!batch || typeof batch !== 'object') {
    throw invalidInput('batch record must be an object', { field: 'batch' });
  }
  const batchKey = requireNonEmptyString(batch.batchKey, 'batch.batchKey');
  const recipientKey = requireNonEmptyString(batch.recipientKey, 'batch.recipientKey');
  const windowEndAtIso = epochMsToIso(batch.windowEndAt, 'batch.windowEndAt');
  const committedAtIso = epochMsToIso(batch.committedAt, 'batch.committedAt');
  if (!isDigestBatchStatus(batch.status)) {
    throw invalidInput('unknown digest batch status', { field: 'batch.status', value: batch.status });
  }
  if (!Array.isArray(batch.itemIds)) {
    throw invalidInput('batch.itemIds must be an array', { field: 'batch.itemIds' });
  }
  const itemIds: string[] = [];
  for (let i = 0; i < batch.itemIds.length; i += 1) {
    itemIds.push(requireNonEmptyString(batch.itemIds[i], `batch.itemIds[${i}]`));
  }
  return {
    batchKey,
    recipientKey,
    windowEndAtIso,
    committedAtIso,
    status: batch.status,
    itemIdsJson: JSON.stringify(itemIds),
  };
}

function validateItemWrite(item: OutboxItemWrite): {
  readonly id: string;
  readonly status: OutboxNotificationStatus;
  readonly batchKey: string | null;
} {
  if (!item || typeof item !== 'object') {
    throw invalidInput('batch item write must be an object', { field: 'items' });
  }
  const id = requireNonEmptyString(item.id, 'items.id');
  if (!isNotificationStatus(item.status)) {
    throw invalidInput('unknown notification status in batch write', { field: 'items.status', value: item.status });
  }
  const batchKey = item.batchKey === null ? null : requireNonEmptyString(item.batchKey, 'items.batchKey');
  return { id, status: item.status, batchKey };
}

export function createLedgerNotificationStore(
  db: DatabaseSync,
  options: LedgerNotificationStoreOptions = {},
): LedgerNotificationStore {
  let savepointSeq = 0;

  // `createOutboxRouter` calls `putBreakerEpoch` / `putSuppression` one line before `putNotification`
  // inserts the corresponding `push` row. Staging bridges those two port calls without creating
  // synthetic `push` rows, and is always drained when `putNotification` runs (whether it commits or
  // throws) so rollbacks and restarts see only SQLite state.
  const stagedBreakerEpochs = new Map<string, BreakerEpochRecord>();
  const stagedSuppressions: BreakerSuppressionRecord[] = [];

  const runAtomic = <T>(fn: () => T): T => {
    if (db.isTransaction) {
      savepointSeq += 1;
      const sp = `tycho_ntf_sp_${savepointSeq}`;
      db.exec(`SAVEPOINT ${sp}`);
      try {
        const result = fn();
        db.exec(`RELEASE SAVEPOINT ${sp}`);
        return result;
      } catch (err) {
        if (db.isTransaction) {
          try {
            db.exec(`ROLLBACK TO SAVEPOINT ${sp}`);
            db.exec(`RELEASE SAVEPOINT ${sp}`);
          } catch {
            // Preserve the original failure if SQLite already aborted the enclosing transaction.
          }
        }
        throw err;
      }
    }
    db.exec('BEGIN IMMEDIATE');
    try {
      const result = fn();
      db.exec('COMMIT');
      return result;
    } catch (err) {
      if (db.isTransaction) {
        try {
          db.exec('ROLLBACK');
        } catch {
          // Preserve the original failure.
        }
      }
      throw err;
    }
  };

  const queryBreakerEpochRow = (scopeKey: string, breakerEpoch: number): BreakerEpochRow | undefined =>
    db.prepare(
      `SELECT id, created_at, breaker_scope, breaker_epoch
       FROM push
       WHERE event_type = 'breaker_opened'
         AND delivery_tier = 'interrupt'
         AND route_status IS NOT NULL
         AND route_status != 'suppressed'
         AND breaker_scope IS NOT NULL
         AND breaker_epoch IS NOT NULL
         AND breaker_scope = ?
         AND breaker_epoch = ?
       LIMIT 1`,
    ).get(scopeKey, breakerEpoch) as unknown as BreakerEpochRow | undefined;

  const resolveProjectId = (record: OutboxNotificationRecord): string | null => {
    if (options.resolveProjectId !== undefined) {
      const resolved = options.resolveProjectId(record);
      if (resolved !== null && (typeof resolved !== 'string' || resolved.trim() === '')) {
        throw invalidInput('resolveProjectId must return a non-empty string or null', {
          field: 'projectId',
          value: resolved,
        });
      }
      return resolved;
    }
    const candidate = extractPayloadProjectId(record.payload);
    if (candidate === null) return null;
    const exists = db.prepare('SELECT 1 FROM project WHERE id = ? LIMIT 1').get(candidate);
    return exists === undefined ? null : candidate;
  };

  const takeStagedSuppression = (
    scopeKey: string,
    breakerEpoch: number,
    createdAt: number,
  ): BreakerSuppressionRecord | null => {
    let idx = stagedSuppressions.findIndex(
      (entry) => entry.scopeKey === scopeKey && entry.breakerEpoch === breakerEpoch && entry.at === createdAt,
    );
    if (idx === -1) {
      idx = stagedSuppressions.findIndex(
        (entry) => entry.scopeKey === scopeKey && entry.breakerEpoch === breakerEpoch,
      );
    }
    if (idx === -1) return null;
    return stagedSuppressions.splice(idx, 1)[0] ?? null;
  };

  const clearStagedEpochFor = (scopeKey: string, breakerEpoch: number, notificationId: string): void => {
    const key = breakerMapKey(scopeKey, breakerEpoch);
    const staged = stagedBreakerEpochs.get(key);
    if (staged !== undefined && staged.notificationId === notificationId) {
      stagedBreakerEpochs.delete(key);
    }
  };

  return {
    getNotification(id) {
      const row = db.prepare(
        `SELECT ${PUSH_SELECT_COLUMNS}
         FROM push
         WHERE id = ? AND route_status IS NOT NULL`,
      ).get(id) as unknown as PushNotificationRow | undefined;
      return row === undefined ? null : rowToNotification(row);
    },

    findNotificationByDedupeKey(dedupeKey) {
      const row = db.prepare(
        `SELECT ${PUSH_SELECT_COLUMNS}
         FROM push
         WHERE key = ? AND route_status IS NOT NULL`,
      ).get(dedupeKey) as unknown as PushNotificationRow | undefined;
      return row === undefined ? null : rowToNotification(row);
    },

    putNotification(record) {
      const validated = validateNotificationRecord(record);
      const stagedSuppression = validated.eventType === 'breaker_opened'
        && validated.status === 'suppressed'
        && validated.breakerScope !== null
        && validated.breakerEpoch !== null
        ? takeStagedSuppression(validated.breakerScope, validated.breakerEpoch, record.createdAt)
        : null;

      try {
        runAtomic(() => {
          const existingById = db.prepare(
            'SELECT id, route_status, first_notification_id, level, kind, last_at FROM push WHERE id = ?',
          ).get(validated.id) as unknown as {
            readonly id: string;
            readonly route_status: string | null;
            readonly first_notification_id: string | null;
            readonly level: string;
            readonly kind: string;
            readonly last_at: string | null;
          } | undefined;
          if (existingById !== undefined && existingById.route_status === null) {
            throw new NotificationError(
              'NOTIFICATION_KEY_CONFLICT',
              'cannot overwrite a legacy push record with a routed notification',
              { id: validated.id },
            );
          }

          const existingByKey = db.prepare(
            'SELECT id, route_status FROM push WHERE key = ?',
          ).get(validated.dedupeKey) as unknown as {
            readonly id: string;
            readonly route_status: string | null;
          } | undefined;
          if (existingByKey !== undefined && existingByKey.id !== validated.id) {
            throw new NotificationError(
              'NOTIFICATION_KEY_CONFLICT',
              existingByKey.route_status === null
                ? 'notification dedupe key collides with a legacy push record'
                : 'notification dedupe key is already bound to another notification id',
              { dedupeKey: validated.dedupeKey, existingId: existingByKey.id, id: validated.id },
            );
          }

          let firstNotificationId: string | null = null;
          if (
            validated.eventType === 'breaker_opened'
            && validated.status === 'suppressed'
            && validated.breakerScope !== null
            && validated.breakerEpoch !== null
          ) {
            firstNotificationId = stagedSuppression?.firstNotificationId
              ?? existingById?.first_notification_id
              ?? queryBreakerEpochRow(validated.breakerScope, validated.breakerEpoch)?.id
              ?? null;
          }

          const projectId = resolveProjectId(record);
          const legacyCols = options.resolveLegacyColumns?.(
            record,
            existingById === undefined
              ? null
              : { level: existingById.level, kind: existingById.kind, lastAt: existingById.last_at },
          );
          const legacyLevel = legacyCols?.level ?? validated.tier;
          const legacyKind = legacyCols?.kind ?? validated.eventType;
          const legacyState = legacyCols?.state ?? legacyStateOf(validated.status);
          const legacyLastAt = legacyCols?.lastAt !== undefined
            ? legacyCols.lastAt
            : (existingById?.last_at ?? null);

          if (existingById !== undefined) {
            db.prepare(
              `UPDATE push
               SET created_at = ?,
                   key = ?,
                   level = ?,
                   kind = ?,
                   project_id = ?,
                   payload_json = ?,
                   state = ?,
                   last_at = ?,
                   recipient_key = ?,
                   event_type = ?,
                   event_key = ?,
                   delivery_tier = ?,
                   route_status = ?,
                   payload_hash = ?,
                   batch_key = ?,
                   breaker_scope = ?,
                   breaker_epoch = ?,
                   first_notification_id = ?
               WHERE id = ? AND route_status IS NOT NULL`,
            ).run(
              validated.createdAtIso,
              validated.dedupeKey,
              legacyLevel,
              legacyKind,
              projectId,
              validated.payload,
              legacyState,
              legacyLastAt,
              validated.recipientKey,
              validated.eventType,
              validated.eventKey,
              validated.tier,
              validated.status,
              validated.payloadHash,
              validated.batchKey,
              validated.breakerScope,
              validated.breakerEpoch,
              firstNotificationId,
              validated.id,
            );
          } else {
            db.prepare(
              `INSERT INTO push (
                 id, created_at, key, level, kind, project_id, payload_json, state, reminded, last_at,
                 recipient_key, event_type, event_key, delivery_tier, route_status, payload_hash,
                 batch_key, breaker_scope, breaker_epoch, first_notification_id
               ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            ).run(
              validated.id,
              validated.createdAtIso,
              validated.dedupeKey,
              legacyLevel,
              legacyKind,
              projectId,
              validated.payload,
              legacyState,
              legacyLastAt,
              validated.recipientKey,
              validated.eventType,
              validated.eventKey,
              validated.tier,
              validated.status,
              validated.payloadHash,
              validated.batchKey,
              validated.breakerScope,
              validated.breakerEpoch,
              firstNotificationId,
            );
          }
        });
        if (
          validated.eventType === 'breaker_opened'
          && validated.tier === 'interrupt'
          && validated.status !== 'suppressed'
          && validated.breakerScope !== null
          && validated.breakerEpoch !== null
        ) {
          stagedBreakerEpochs.delete(breakerMapKey(validated.breakerScope, validated.breakerEpoch));
        }
      } finally {
        if (validated.breakerScope !== null && validated.breakerEpoch !== null) {
          clearStagedEpochFor(validated.breakerScope, validated.breakerEpoch, validated.id);
        }
      }
    },

    listNotifications(filter: OutboxNotificationFilter = {}) {
      const clauses: string[] = ['route_status IS NOT NULL'];
      const params: SQLInputValue[] = [];
      if (filter.recipientKey !== undefined) {
        clauses.push('recipient_key = ?');
        params.push(filter.recipientKey);
      }
      if (filter.tier !== undefined) {
        clauses.push('delivery_tier = ?');
        params.push(filter.tier);
      }
      if (filter.status !== undefined) {
        clauses.push('route_status = ?');
        params.push(filter.status);
      }
      if (filter.batchKey === null) {
        clauses.push('batch_key IS NULL');
      } else if (filter.batchKey !== undefined) {
        clauses.push('batch_key = ?');
        params.push(filter.batchKey);
      }
      const rows = db.prepare(
        `SELECT ${PUSH_SELECT_COLUMNS}
         FROM push
         WHERE ${clauses.join(' AND ')}
         ORDER BY created_at ASC, key ASC, id ASC`,
      ).all(...params) as unknown as PushNotificationRow[];
      return rows.map(rowToNotification);
    },

    getBatch(batchKey) {
      const row = db.prepare(
        `SELECT batch_key, recipient_key, window_end_at, committed_at, status, item_ids_json
         FROM notification_batch
         WHERE batch_key = ?`,
      ).get(batchKey) as unknown as DigestBatchRow | undefined;
      return row === undefined ? null : rowToBatch(row);
    },

    listBatches(filter: DigestBatchFilter = {}) {
      const clauses: string[] = [];
      const params: SQLInputValue[] = [];
      if (filter.recipientKey !== undefined) {
        clauses.push('recipient_key = ?');
        params.push(filter.recipientKey);
      }
      if (filter.status !== undefined) {
        clauses.push('status = ?');
        params.push(filter.status);
      }
      const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
      const rows = db.prepare(
        `SELECT batch_key, recipient_key, window_end_at, committed_at, status, item_ids_json
         FROM notification_batch
         ${where}
         ORDER BY committed_at ASC, batch_key ASC`,
      ).all(...params) as unknown as DigestBatchRow[];
      return rows.map(rowToBatch);
    },

    applyBatchWrite(write: OutboxBatchWrite) {
      if (!write || typeof write !== 'object') {
        throw invalidInput('batch write must be an object', { field: 'write' });
      }
      const validatedBatch = validateBatchRecord(write.batch);
      const validatedItems = (write.items ?? []).map(validateItemWrite);

      runAtomic(() => {
        if (validatedItems.length > 0) {
          const existsStmt = db.prepare('SELECT 1 FROM push WHERE id = ? AND route_status IS NOT NULL');
          for (const item of validatedItems) {
            if (existsStmt.get(item.id) === undefined) {
              throw invalidInput('a batch write may only touch its own items', {
                field: 'items.id',
                value: item.id,
              });
            }
          }
        }

        db.prepare(
          `INSERT INTO notification_batch (
             batch_key, recipient_key, window_end_at, committed_at, status, item_ids_json
           ) VALUES (?, ?, ?, ?, ?, ?)
           ON CONFLICT(batch_key) DO UPDATE SET
             recipient_key = excluded.recipient_key,
             window_end_at = excluded.window_end_at,
             committed_at = excluded.committed_at,
             status = excluded.status,
             item_ids_json = excluded.item_ids_json`,
        ).run(
          validatedBatch.batchKey,
          validatedBatch.recipientKey,
          validatedBatch.windowEndAtIso,
          validatedBatch.committedAtIso,
          validatedBatch.status,
          validatedBatch.itemIdsJson,
        );

        if (validatedItems.length > 0) {
          const updateItemStmt = db.prepare(
            `UPDATE push
             SET route_status = ?,
                 batch_key = ?,
                 state = ?
             WHERE id = ? AND route_status IS NOT NULL`,
          );
          for (const item of validatedItems) {
            const changed = updateItemStmt.run(
              item.status,
              item.batchKey,
              legacyStateOf(item.status),
              item.id,
            );
            if (Number(changed.changes) !== 1) {
              throw invalidInput('a batch write may only touch its own items', {
                field: 'items.id',
                value: item.id,
              });
            }
          }
        }
      });
    },

    getBreakerEpoch(scopeKey, breakerEpoch) {
      const row = queryBreakerEpochRow(scopeKey, breakerEpoch);
      if (row !== undefined) {
        return {
          scopeKey: row.breaker_scope,
          breakerEpoch: row.breaker_epoch,
          notificationId: row.id,
          at: isoToEpochMs(row.created_at, 'push.created_at'),
        };
      }
      const staged = stagedBreakerEpochs.get(breakerMapKey(scopeKey, breakerEpoch));
      return staged === undefined ? null : { ...staged };
    },

    putBreakerEpoch(record) {
      if (!record || typeof record !== 'object') {
        throw invalidInput('breaker epoch record must be an object', { field: 'record' });
      }
      const scopeKey = requireNonEmptyString(record.scopeKey, 'record.scopeKey');
      const breakerEpoch = requireNonNegativeInteger(record.breakerEpoch, 'record.breakerEpoch');
      const notificationId = requireNonEmptyString(record.notificationId, 'record.notificationId');
      epochMsToIso(record.at, 'record.at');

      const updated = runAtomic(() => {
        const result = db.prepare(
          `UPDATE push
           SET breaker_scope = ?,
               breaker_epoch = ?
           WHERE id = ? AND route_status IS NOT NULL`,
        ).run(scopeKey, breakerEpoch, notificationId);
        return Number(result.changes);
      });

      const key = breakerMapKey(scopeKey, breakerEpoch);
      if (updated === 1) {
        stagedBreakerEpochs.delete(key);
      } else {
        stagedBreakerEpochs.set(key, { scopeKey, breakerEpoch, notificationId, at: record.at });
      }
    },

    putSuppression(record) {
      if (!record || typeof record !== 'object') {
        throw invalidInput('breaker suppression record must be an object', { field: 'record' });
      }
      const scopeKey = requireNonEmptyString(record.scopeKey, 'record.scopeKey');
      const breakerEpoch = requireNonNegativeInteger(record.breakerEpoch, 'record.breakerEpoch');
      const firstNotificationId = requireNonEmptyString(record.firstNotificationId, 'record.firstNotificationId');
      epochMsToIso(record.at, 'record.at');
      stagedSuppressions.push({ scopeKey, breakerEpoch, firstNotificationId, at: record.at });
    },

    listSuppressions() {
      const rows = db.prepare(
        `SELECT breaker_scope, breaker_epoch, first_notification_id, created_at
         FROM push
         WHERE event_type = 'breaker_opened'
           AND route_status = 'suppressed'
           AND breaker_scope IS NOT NULL
           AND breaker_epoch IS NOT NULL
           AND first_notification_id IS NOT NULL
         ORDER BY created_at ASC, rowid ASC`,
      ).all() as unknown as BreakerSuppressionRow[];
      const persisted: BreakerSuppressionRecord[] = rows.map((row) => ({
        scopeKey: row.breaker_scope,
        breakerEpoch: row.breaker_epoch,
        firstNotificationId: row.first_notification_id,
        at: isoToEpochMs(row.created_at, 'push.created_at'),
      }));
      if (stagedSuppressions.length === 0) return persisted;
      return [...persisted, ...stagedSuppressions.map((entry) => ({ ...entry }))];
    },
  };
}
