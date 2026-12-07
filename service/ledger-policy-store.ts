// SQLite ledger-backed EventStore, BreakerStore, and approval question projection (Wave 2E-2a).
//
// Implements the Wave 2C persistence ports (`EventStore` from `service/agent-events.ts` and
// `BreakerStore` from `service/execution-policy.ts`) directly on the frozen v67 SQLite schema
// (`accepted_event`, `breaker_scope`, `approval`, and `change`) with zero runtime dependencies.
//
// Concurrency and transaction discipline:
//   - Top-level write units acquire the SQLite write lock up front with `BEGIN IMMEDIATE`, so two
//     independent `DatabaseSync` connections on the same file DB serialize through SQLite's
//     `busy_timeout` instead of hitting deferred read-to-write `SQLITE_BUSY` or lost updates.
//   - Nested calls inside an already-open transaction use `SAVEPOINT` / `RELEASE` / `ROLLBACK TO`,
//     so an inner failure leaves the enclosing transaction intact and an outer rollback leaks zero
//     rows into `accepted_event`, `approval`, `change`, or `breaker_scope`.
//
// Error messages are developer-facing English; the machine-readable contract is `PolicyError.code`.
import type { DatabaseSync, SQLInputValue } from 'node:sqlite';
import { ulid } from './ids.ts';
import {
  PolicyError,
  breakerScopeKey,
  createCircuitBreaker,
  invalidPolicyInput,
  isEventKind,
  isEventOrigin,
  requireActionKind,
  requireInstant,
  requireNonNegativeInteger,
  requirePauseEpochToken,
  requirePolicyId,
  type ActionKind,
  type BreakerConfig,
  type BreakerScope,
  type BreakerScopeRecord,
  type BreakerStore,
  type CircuitBreaker,
  type Clock,
  type EventOrigin,
  type PauseEpochToken,
} from './execution-policy.ts';
import {
  acceptEvent as acceptEventInStore,
  consumeQuestionAnswer as consumeQuestionAnswerInStore,
  registerQuestion as registerQuestionInStore,
  type AcceptEventInput,
  type AcceptEventResult,
  type AcceptedEvent,
  type EventStore,
  type QuestionAnswerConsumption,
  type QuestionAnswerInput,
  type QuestionRecord,
  type RegisterQuestionInput,
} from './agent-events.ts';

export const QUESTION_REGISTER_ACTION = 'approval.question_register';
export const QUESTION_CONSUME_ACTION = 'approval.answer_consume';

export type PauseEpochValue = number | PauseEpochToken;

// ------------------------------------------------------------------------------------------------
// Transactions (BEGIN IMMEDIATE at top level, SAVEPOINT when nested)
// ------------------------------------------------------------------------------------------------

let savepointSeq = 0;

function requireDatabase(db: DatabaseSync): DatabaseSync {
  if (
    db === null
    || typeof db !== 'object'
    || typeof db.prepare !== 'function'
    || typeof db.exec !== 'function'
  ) {
    throw invalidPolicyInput('a node:sqlite DatabaseSync connection is required', { field: 'db' });
  }
  return db;
}

export function withWriteTransaction<T>(db: DatabaseSync, fn: () => T): T {
  requireDatabase(db);
  if (typeof fn !== 'function') {
    throw invalidPolicyInput('transaction callback must be a function', { field: 'fn' });
  }
  if (db.isTransaction) {
    savepointSeq = (savepointSeq + 1) % 1_000_000_000;
    const name = `sp_policy_${savepointSeq}`;
    db.exec(`SAVEPOINT ${name}`);
    try {
      const result = fn();
      db.exec(`RELEASE SAVEPOINT ${name}`);
      return result;
    } catch (error) {
      if (db.isTransaction) {
        try {
          db.exec(`ROLLBACK TO SAVEPOINT ${name}`);
          db.exec(`RELEASE SAVEPOINT ${name}`);
        } catch {
          // Keep the original error if SQLite already rolled back the enclosing transaction.
        }
      }
      throw error;
    }
  }

  db.exec('BEGIN IMMEDIATE');
  try {
    const result = fn();
    db.exec('COMMIT');
    return result;
  } catch (error) {
    if (db.isTransaction) {
      try {
        db.exec('ROLLBACK');
      } catch {
        // Keep the original error if SQLite already aborted the transaction.
      }
    }
    throw error;
  }
}

// ------------------------------------------------------------------------------------------------
// Shared encoding / decoding helpers
// ------------------------------------------------------------------------------------------------

function normalizePauseEpochForWrite(value: unknown): string | number {
  if (typeof value === 'number') {
    return requireNonNegativeInteger(value, 'pauseEpoch');
  }
  if (typeof value === 'string') {
    return requirePauseEpochToken(value, 'pauseEpochSnapshot');
  }
  throw invalidPolicyInput('pause_epoch must be a non-negative integer or a PauseEpochToken string', {
    field: 'pause_epoch',
    type: typeof value,
  });
}

function decodePauseEpoch(raw: unknown): { readonly token: PauseEpochToken; readonly value: PauseEpochValue } {
  if (typeof raw === 'number') {
    requireNonNegativeInteger(raw, 'pause_epoch');
    return { token: String(raw), value: raw };
  }
  if (typeof raw === 'bigint') {
    if (raw < 0n || raw > BigInt(Number.MAX_SAFE_INTEGER)) {
      throw invalidPolicyInput('stored pause_epoch bigint is out of safe non-negative integer range', {
        field: 'pause_epoch',
      });
    }
    const asNumber = Number(raw);
    return { token: raw.toString(), value: asNumber };
  }
  if (typeof raw === 'string') {
    const token = requirePauseEpochToken(raw, 'pause_epoch');
    return { token, value: token };
  }
  throw invalidPolicyInput('stored pause_epoch is neither a non-negative integer nor a token string', {
    field: 'pause_epoch',
    type: typeof raw,
  });
}

function encodeConstraints(constraints: readonly ActionKind[] | undefined): string {
  if (constraints === undefined) return '[]';
  if (!Array.isArray(constraints)) {
    throw invalidPolicyInput('constraints must be an array of ActionKinds', { field: 'constraints' });
  }
  const validated = constraints.map((action, index) => requireActionKind(action, `constraints[${index}]`));
  return JSON.stringify(validated);
}

function decodeConstraints(raw: unknown): ActionKind[] {
  if (typeof raw !== 'string') {
    throw invalidPolicyInput('stored constraints_json must be a JSON string', { field: 'constraints_json' });
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    throw invalidPolicyInput('stored constraints_json is not valid JSON', {
      field: 'constraints_json',
      error: error instanceof Error ? error.message : String(error),
    });
  }
  if (!Array.isArray(parsed)) {
    throw invalidPolicyInput('stored constraints_json must be a JSON array', { field: 'constraints_json' });
  }
  return parsed.map((action, index) => requireActionKind(action, `constraints_json[${index}]`));
}

function safeParseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

function requireLookupKey(value: unknown, field: string): string {
  if (typeof value !== 'string') {
    throw invalidPolicyInput(`${field} must be a string`, { field, type: typeof value });
  }
  return value;
}

function requireScopeKey(value: unknown): string {
  if (typeof value !== 'string' || value.length === 0) {
    throw invalidPolicyInput('scopeKey must be a non-empty string', { field: 'scopeKey' });
  }
  return value;
}

function requireBreakerScope(scope: BreakerScope): BreakerScope {
  if (scope === null || typeof scope !== 'object') {
    throw invalidPolicyInput('a BreakerScope is required', { field: 'scope' });
  }
  const agentId = requirePolicyId(scope.agentId, 'agentId');
  const budgetKey = requirePolicyId(scope.budgetKey, 'budgetKey');
  if (!isEventOrigin(scope.origin)) {
    throw invalidPolicyInput('origin must be owner, internal or external', { field: 'origin' });
  }
  return { agentId, origin: scope.origin, budgetKey };
}

function normalizeConsumedRevisions(values: unknown): number[] {
  if (!Array.isArray(values)) {
    throw invalidPolicyInput('consumedRevisions must be an array of non-negative integers', {
      field: 'consumedRevisions',
    });
  }
  const seen = new Set<number>();
  const out: number[] = [];
  for (let i = 0; i < values.length; i += 1) {
    const rev = requireNonNegativeInteger(values[i], `consumedRevisions[${i}]`);
    if (!seen.has(rev)) {
      seen.add(rev);
      out.push(rev);
    }
  }
  return out;
}

// ------------------------------------------------------------------------------------------------
// SQLite EventStore & Approval Question Projection
// ------------------------------------------------------------------------------------------------

interface AcceptedEventRow {
  readonly id: string;
  readonly recipient_key: string;
  readonly seq: number;
  readonly thread_key: string;
  readonly kind: string;
  readonly origin: string;
  readonly root_id: string;
  readonly cause_id: string | null;
  readonly source_binding: string;
  readonly external_id: string | null;
  readonly dedup_key: string | null;
  readonly payload_hash: string;
  readonly pause_epoch: string | number | bigint;
  readonly constraints_json: string;
  readonly message_id: string | null;
  readonly created_at: string;
}

interface ApprovalRow {
  readonly id: string;
  readonly created_at: string;
  readonly task_id: string | null;
  readonly project_id: string | null;
  readonly run_id: string | null;
  readonly task_revision: number;
  readonly state: string;
  readonly answers_json: string | null;
  readonly answered_by: string | null;
  readonly answered_via: string | null;
  readonly decided_at: string | null;
  readonly prior_answers_json: string | null;
  readonly prior_answered_by: string | null;
  readonly prior_answered_via: string | null;
  readonly reviewed_at: string | null;
  readonly reviewed_by: string | null;
  readonly origin_event_id: string | null;
  readonly answer_revision: number;
}

interface ChangeRow {
  readonly seq: number;
  readonly action: string;
  readonly detail_json: string | null;
}

interface ParsedPolicyChange {
  readonly seq: number;
  readonly action: string;
  readonly revision: number;
  readonly threadOrigin: EventOrigin;
  readonly consumedRevisions: readonly number[];
}

export interface LedgerEventStoreOptions {
  readonly clock?: Clock;
}

export interface AppendAcceptedOptions {
  readonly constraints?: readonly ActionKind[];
  readonly messageId?: string | null;
}

export interface AcceptedEventLedgerRecord {
  readonly event: AcceptedEvent;
  readonly dedupKey: string | null;
  readonly constraints: readonly ActionKind[];
  readonly messageId: string | null;
  readonly pauseEpoch: PauseEpochValue;
}

export interface RegisterQuestionLedgerOptions {
  readonly originEventId?: string | null;
}

export interface ConsumeQuestionLedgerOptions {
  readonly answers?: readonly unknown[];
  readonly answeredBy?: string;
  readonly answeredVia?: string;
}

export interface QuestionProjection {
  readonly record: QuestionRecord;
  readonly originEventId: string | null;
  readonly taskId: string | null;
  readonly taskRevision: number;
  readonly answerRevision: number;
  readonly state: string;
  readonly answersJson: string | null;
  readonly answeredBy: string | null;
  readonly answeredVia: string | null;
  readonly priorAnswersJson: string | null;
  readonly priorAnsweredBy: string | null;
  readonly priorAnsweredVia: string | null;
}

export interface LedgerEventStore extends EventStore {
  withTransaction<T>(fn: () => T): T;
  acceptEvent(input: AcceptEventInput, clock?: Clock, options?: AppendAcceptedOptions): AcceptEventResult;
  registerQuestion(input: RegisterQuestionInput, options?: RegisterQuestionLedgerOptions): QuestionRecord;
  consumeQuestionAnswer(
    input: QuestionAnswerInput,
    clock?: Clock,
    options?: ConsumeQuestionLedgerOptions,
  ): QuestionAnswerConsumption;
  appendAccepted(event: AcceptedEvent, dedupKey: string | null, options?: AppendAcceptedOptions): void;
  readAcceptedRecord(eventId: string): AcceptedEventLedgerRecord | null;
  readAcceptedByExternalKeyRecord(dedupKey: string): AcceptedEventLedgerRecord | null;
  listAcceptedByRoot(rootEventId: string): AcceptedEventLedgerRecord[];
  listAcceptedByMessageId(messageId: string): AcceptedEventLedgerRecord[];
  readQuestionProjection(questionId: string): QuestionProjection | null;
}

const ACCEPTED_EVENT_COLUMNS = `id, recipient_key, seq, thread_key, kind, origin, root_id, cause_id,
  source_binding, external_id, dedup_key, payload_hash, pause_epoch,
  constraints_json, message_id, created_at`;

function decodeAcceptedRow(row: AcceptedEventRow): AcceptedEventLedgerRecord {
  if (!isEventKind(row.kind)) {
    throw invalidPolicyInput('stored accepted_event.kind is not a known EventKind', {
      field: 'kind',
      eventId: row.id,
      value: row.kind,
    });
  }
  if (!isEventOrigin(row.origin)) {
    throw invalidPolicyInput('stored accepted_event.origin is not a known EventOrigin', {
      field: 'origin',
      eventId: row.id,
      value: row.origin,
    });
  }
  const acceptedSeq = requireNonNegativeInteger(row.seq, 'accepted_event.seq');
  const pause = decodePauseEpoch(row.pause_epoch);
  const constraints = decodeConstraints(row.constraints_json);
  const createdAt = requireInstant(row.created_at, 'accepted_event.created_at');

  const event: AcceptedEvent = {
    eventId: String(row.id),
    acceptedSeq,
    recipientAgentId: String(row.recipient_key),
    threadId: String(row.thread_key),
    kind: row.kind,
    origin: row.origin,
    rootEventId: String(row.root_id),
    causationId: row.cause_id === null ? null : String(row.cause_id),
    sourceBinding: String(row.source_binding),
    externalId: row.external_id === null ? null : String(row.external_id),
    payloadHash: String(row.payload_hash),
    pauseEpochSnapshot: pause.token,
    createdAt,
  };

  return {
    event,
    dedupKey: row.dedup_key === null ? null : String(row.dedup_key),
    constraints,
    messageId: row.message_id === null ? null : String(row.message_id),
    pauseEpoch: pause.value,
  };
}

function sortAcceptedRecords(records: AcceptedEventLedgerRecord[]): AcceptedEventLedgerRecord[] {
  return records.sort(
    (left, right) => left.event.acceptedSeq - right.event.acceptedSeq
      || left.event.eventId.localeCompare(right.event.eventId),
  );
}

function parsePolicyChangeRow(row: ChangeRow, questionId: string): ParsedPolicyChange {
  if (typeof row.detail_json !== 'string') {
    throw invalidPolicyInput('recorded question change row is missing detail_json', {
      questionId,
      seq: row.seq,
    });
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(row.detail_json);
  } catch (error) {
    throw invalidPolicyInput('recorded question change row has malformed detail_json', {
      questionId,
      seq: row.seq,
      error: error instanceof Error ? error.message : String(error),
    });
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw invalidPolicyInput('recorded question change detail_json must be a JSON object', {
      questionId,
      seq: row.seq,
    });
  }
  const detail = parsed as Record<string, unknown>;
  const revision = requireNonNegativeInteger(detail.revision, 'change.detail_json.revision');
  if (!isEventOrigin(detail.thread_origin)) {
    throw invalidPolicyInput('recorded question change has invalid thread_origin', {
      questionId,
      seq: row.seq,
    });
  }
  const consumedRevisions = normalizeConsumedRevisions(detail.consumed_revisions);
  return {
    seq: row.seq,
    action: row.action,
    revision,
    threadOrigin: detail.thread_origin,
    consumedRevisions,
  };
}

function validateAppendOptions(options?: AppendAcceptedOptions): {
  readonly constraintsJson: string;
  readonly messageId: string | null;
} {
  if (options === undefined) {
    return { constraintsJson: '[]', messageId: null };
  }
  if (options === null || typeof options !== 'object') {
    throw invalidPolicyInput('appendAccepted options must be an object', { field: 'options' });
  }
  const constraintsJson = encodeConstraints(options.constraints);
  const messageId = options.messageId === undefined || options.messageId === null
    ? null
    : requirePolicyId(options.messageId, 'messageId');
  return { constraintsJson, messageId };
}

function validateConsumeOptions(options?: ConsumeQuestionLedgerOptions): {
  readonly answersJson: string | null;
  readonly answers: readonly unknown[] | null;
  readonly answeredBy: string | null;
  readonly answeredVia: string | null;
} {
  if (options === undefined) {
    return { answersJson: null, answers: null, answeredBy: null, answeredVia: null };
  }
  if (options === null || typeof options !== 'object') {
    throw invalidPolicyInput('consumeQuestionAnswer options must be an object', { field: 'options' });
  }
  let answersJson: string | null = null;
  let answers: readonly unknown[] | null = null;
  if (options.answers !== undefined) {
    if (!Array.isArray(options.answers)) {
      throw invalidPolicyInput('answers must be an array', { field: 'answers' });
    }
    try {
      answersJson = JSON.stringify(options.answers);
    } catch (error) {
      throw invalidPolicyInput('answers must be JSON-serializable', {
        field: 'answers',
        error: error instanceof Error ? error.message : String(error),
      });
    }
    answers = options.answers;
  }
  const answeredBy = options.answeredBy === undefined ? null : requirePolicyId(options.answeredBy, 'answeredBy');
  const answeredVia = options.answeredVia === undefined ? null : requirePolicyId(options.answeredVia, 'answeredVia');
  return { answersJson, answers, answeredBy, answeredVia };
}

export function createLedgerEventStore(
  db: DatabaseSync,
  storeOptions: LedgerEventStoreOptions = {},
): LedgerEventStore {
  requireDatabase(db);
  const defaultClock = storeOptions.clock ?? Date.now;
  if (typeof defaultClock !== 'function') {
    throw invalidPolicyInput('clock must be a function returning milliseconds', { field: 'clock' });
  }

  const lookupEventOrigin = (eventId: string): EventOrigin | null => {
    const row = db.prepare('SELECT origin FROM accepted_event WHERE id = ?').get(eventId) as
      | { origin: string }
      | undefined;
    if (row === undefined) return null;
    if (!isEventOrigin(row.origin)) {
      throw invalidPolicyInput('accepted_event.origin is not a valid EventOrigin', {
        eventId,
        origin: row.origin,
      });
    }
    return row.origin;
  };

  const validateOriginEventBinding = (
    originEventId: string | null | undefined,
    expectedOrigin: EventOrigin,
  ): string | null => {
    if (originEventId === undefined || originEventId === null) return null;
    const id = requirePolicyId(originEventId, 'originEventId');
    const actualOrigin = lookupEventOrigin(id);
    if (actualOrigin === null) {
      throw new PolicyError('NOT_FOUND', `no accepted event is known as "${id}"`, { originEventId: id });
    }
    if (actualOrigin !== expectedOrigin) {
      throw invalidPolicyInput('originEventId points to an accepted event with another origin', {
        originEventId: id,
        expectedOrigin,
        actualOrigin,
      });
    }
    return id;
  };

  const nextAcceptedSeq = (recipientAgentId: string): number => {
    const key = requirePolicyId(recipientAgentId, 'recipientAgentId');
    const row = db
      .prepare('SELECT COALESCE(MAX(seq), 0) + 1 AS next_seq FROM accepted_event WHERE recipient_key = ?')
      .get(key) as { next_seq: number };
    return Number(row.next_seq);
  };

  const readAcceptedRecord = (eventId: string): AcceptedEventLedgerRecord | null => {
    const id = requireLookupKey(eventId, 'eventId');
    if (id.length === 0) return null;
    const row = db
      .prepare(`SELECT ${ACCEPTED_EVENT_COLUMNS} FROM accepted_event WHERE id = ?`)
      .get(id) as AcceptedEventRow | undefined;
    return row === undefined ? null : decodeAcceptedRow(row);
  };

  const readAcceptedByExternalKeyRecord = (dedupKey: string): AcceptedEventLedgerRecord | null => {
    const key = requireLookupKey(dedupKey, 'dedupKey');
    if (key.length === 0) return null;
    const row = db
      .prepare(`SELECT ${ACCEPTED_EVENT_COLUMNS} FROM accepted_event WHERE dedup_key = ?`)
      .get(key) as AcceptedEventRow | undefined;
    return row === undefined ? null : decodeAcceptedRow(row);
  };

  const readAcceptedEvent = (eventId: string): AcceptedEvent | null => {
    const record = readAcceptedRecord(eventId);
    return record === null ? null : record.event;
  };

  const readAcceptedByExternalKey = (dedupKey: string): AcceptedEvent | null => {
    const record = readAcceptedByExternalKeyRecord(dedupKey);
    return record === null ? null : record.event;
  };

  const appendAccepted = (
    event: AcceptedEvent,
    dedupKey: string | null,
    options?: AppendAcceptedOptions,
  ): void => {
    if (event === null || typeof event !== 'object') {
      throw invalidPolicyInput('an AcceptedEvent is required', { field: 'event' });
    }
    const eventId = requirePolicyId(event.eventId, 'eventId');
    const acceptedSeq = requireNonNegativeInteger(event.acceptedSeq, 'acceptedSeq');
    const recipientAgentId = requirePolicyId(event.recipientAgentId, 'recipientAgentId');
    const threadId = requirePolicyId(event.threadId, 'threadId');
    if (!isEventKind(event.kind)) {
      throw invalidPolicyInput('kind must be a known EventKind', { field: 'kind', value: event.kind });
    }
    if (!isEventOrigin(event.origin)) {
      throw invalidPolicyInput('origin must be owner, internal or external', { field: 'origin' });
    }
    const rootEventId = requirePolicyId(event.rootEventId, 'rootEventId');
    const causationId = event.causationId === null ? null : requirePolicyId(event.causationId, 'causationId');
    const sourceBinding = requirePolicyId(event.sourceBinding, 'sourceBinding');
    if (event.externalId !== null && typeof event.externalId !== 'string') {
      throw invalidPolicyInput('externalId must be a string or null', { field: 'externalId' });
    }
    if (dedupKey !== null && (typeof dedupKey !== 'string' || dedupKey.length === 0)) {
      throw invalidPolicyInput('dedupKey must be a non-empty string or null', { field: 'dedupKey' });
    }
    if (typeof event.payloadHash !== 'string' || event.payloadHash.length === 0) {
      throw invalidPolicyInput('payloadHash must be a non-empty string', { field: 'payloadHash' });
    }
    const pauseEpoch = normalizePauseEpochForWrite(event.pauseEpochSnapshot);
    const createdAt = requireInstant(event.createdAt, 'createdAt');
    const { constraintsJson, messageId } = validateAppendOptions(options);

    withWriteTransaction(db, () => {
      db.prepare(
        `INSERT INTO accepted_event (
           id, recipient_key, seq, thread_key, kind, origin, root_id, cause_id,
           source_binding, external_id, dedup_key, payload_hash, pause_epoch,
           constraints_json, message_id, created_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        eventId,
        recipientAgentId,
        acceptedSeq,
        threadId,
        event.kind,
        event.origin,
        rootEventId,
        causationId,
        sourceBinding,
        event.externalId,
        dedupKey,
        event.payloadHash,
        pauseEpoch,
        constraintsJson,
        messageId,
        createdAt,
      );
    });
  };

  const listAccepted = (recipientAgentId?: string): AcceptedEvent[] => {
    if (recipientAgentId !== undefined && typeof recipientAgentId !== 'string') {
      throw invalidPolicyInput('recipientAgentId must be a string', { field: 'recipientAgentId' });
    }
    const rows = (recipientAgentId === undefined
      ? db.prepare(`SELECT ${ACCEPTED_EVENT_COLUMNS} FROM accepted_event ORDER BY seq ASC, id ASC`).all()
      : db
        .prepare(`SELECT ${ACCEPTED_EVENT_COLUMNS} FROM accepted_event WHERE recipient_key = ? ORDER BY seq ASC, id ASC`)
        .all(recipientAgentId)) as unknown as AcceptedEventRow[];
    return sortAcceptedRecords(rows.map(decodeAcceptedRow)).map((record) => record.event);
  };

  const listAcceptedByRoot = (rootEventId: string): AcceptedEventLedgerRecord[] => {
    const id = requireLookupKey(rootEventId, 'rootEventId');
    if (id.length === 0) return [];
    const rows = db
      .prepare(`SELECT ${ACCEPTED_EVENT_COLUMNS} FROM accepted_event WHERE root_id = ? ORDER BY seq ASC, id ASC`)
      .all(id) as unknown as AcceptedEventRow[];
    return sortAcceptedRecords(rows.map(decodeAcceptedRow));
  };

  const listAcceptedByMessageId = (messageId: string): AcceptedEventLedgerRecord[] => {
    const id = requireLookupKey(messageId, 'messageId');
    if (id.length === 0) return [];
    const rows = db
      .prepare(`SELECT ${ACCEPTED_EVENT_COLUMNS} FROM accepted_event WHERE message_id = ? ORDER BY seq ASC, id ASC`)
      .all(id) as unknown as AcceptedEventRow[];
    return sortAcceptedRecords(rows.map(decodeAcceptedRow));
  };

  const readQuestionProjection = (questionId: string): QuestionProjection | null => {
    const id = requireLookupKey(questionId, 'questionId');
    if (id.length === 0) return null;

    const approval = db.prepare(
      `SELECT id, created_at, task_id, project_id, run_id, task_revision, state,
              answers_json, answered_by, answered_via, decided_at,
              prior_answers_json, prior_answered_by, prior_answered_via,
              reviewed_at, reviewed_by, origin_event_id, answer_revision
       FROM approval
       WHERE id = ?`,
    ).get(id) as ApprovalRow | undefined;
    if (approval === undefined) return null;

    const taskRevision = requireNonNegativeInteger(approval.task_revision, 'approval.task_revision');
    const answerRevision = requireNonNegativeInteger(approval.answer_revision, 'approval.answer_revision');

    const changeRows = db.prepare(
      `SELECT seq, action, detail_json
       FROM change
       WHERE action IN (?, ?)
         AND CASE WHEN json_valid(detail_json) THEN json_extract(detail_json, '$.approval_id') END = ?
       ORDER BY seq ASC`,
    ).all(QUESTION_REGISTER_ACTION, QUESTION_CONSUME_ACTION, id) as unknown as ChangeRow[];

    const policyChanges = changeRows.map((row) => parsePolicyChangeRow(row, id));
    const latestPolicy = policyChanges.at(-1) ?? null;

    let eventOrigin: EventOrigin | null = null;
    if (approval.origin_event_id !== null) {
      eventOrigin = lookupEventOrigin(approval.origin_event_id);
      if (eventOrigin === null && latestPolicy === null) {
        throw invalidPolicyInput('approval.origin_event_id references an unknown accepted_event', {
          questionId: id,
          originEventId: approval.origin_event_id,
        });
      }
    }

    const policyOrigin = latestPolicy?.threadOrigin ?? null;
    if (eventOrigin !== null && policyOrigin !== null && eventOrigin !== policyOrigin) {
      throw invalidPolicyInput('approval origin_event_id disagrees with recorded question threadOrigin', {
        questionId: id,
        originEventId: approval.origin_event_id,
        eventOrigin,
        policyOrigin,
      });
    }

    const threadOrigin = eventOrigin ?? policyOrigin;
    if (threadOrigin === null) {
      // Legacy approval row that predates EventStore provenance tracking.
      return null;
    }

    let revision: number;
    let consumedRevisions: number[];
    if (latestPolicy !== null) {
      if (answerRevision < latestPolicy.revision) {
        throw invalidPolicyInput('approval.answer_revision moved behind recorded question revision', {
          questionId: id,
          answerRevision,
          recordedRevision: latestPolicy.revision,
        });
      }
      if (answerRevision > latestPolicy.revision) {
        // An owner override or external revision bump moved the approval ahead of the last
        // recorded policy event, so the new revision is eligible for one consumption unless closed.
        revision = answerRevision;
        consumedRevisions = approval.state === 'closed' ? [revision] : [];
      } else {
        revision = latestPolicy.revision;
        consumedRevisions = [...latestPolicy.consumedRevisions];
        if (approval.state === 'closed' && !consumedRevisions.includes(revision)) {
          consumedRevisions.push(revision);
        }
      }
    } else {
      revision = answerRevision > 0 ? answerRevision : taskRevision;
      consumedRevisions = approval.state === 'open' ? [] : [revision];
    }

    return {
      record: {
        questionId: id,
        revision,
        threadOrigin,
        consumedRevisions,
      },
      originEventId: approval.origin_event_id,
      taskId: approval.task_id,
      taskRevision,
      answerRevision,
      state: approval.state,
      answersJson: approval.answers_json,
      answeredBy: approval.answered_by,
      answeredVia: approval.answered_via,
      priorAnswersJson: approval.prior_answers_json,
      priorAnsweredBy: approval.prior_answered_by,
      priorAnsweredVia: approval.prior_answered_via,
    };
  };

  const readQuestion = (questionId: string): QuestionRecord | null => {
    const projection = readQuestionProjection(questionId);
    return projection === null ? null : projection.record;
  };

  const writeQuestionInternal = (
    record: QuestionRecord,
    writeClock: Clock,
    extra: {
      readonly originEventId?: string | null;
      readonly consume?: ConsumeQuestionLedgerOptions;
    } = {},
  ): void => {
    if (record === null || typeof record !== 'object') {
      throw invalidPolicyInput('a QuestionRecord is required', { field: 'record' });
    }
    const questionId = requirePolicyId(record.questionId, 'questionId');
    const revision = requireNonNegativeInteger(record.revision, 'revision');
    if (!isEventOrigin(record.threadOrigin)) {
      throw invalidPolicyInput('threadOrigin must be owner, internal or external', { field: 'threadOrigin' });
    }
    const consumedRevisions = normalizeConsumedRevisions(record.consumedRevisions);
    const consumeOpts = validateConsumeOptions(extra.consume);
    const isConsumed = consumedRevisions.includes(revision);

    withWriteTransaction(db, () => {
      const boundOriginEventId = validateOriginEventBinding(extra.originEventId, record.threadOrigin);
      const existing = db.prepare(
        `SELECT id, created_at, task_id, project_id, run_id, task_revision, state,
                answers_json, answered_by, answered_via, decided_at,
                prior_answers_json, prior_answered_by, prior_answered_via,
                reviewed_at, reviewed_by, origin_event_id, answer_revision
         FROM approval
         WHERE id = ?`,
      ).get(questionId) as ApprovalRow | undefined;

      const at = new Date(writeClock()).toISOString();
      let nextOriginEventId: string | null = boundOriginEventId;
      let isOverride = false;
      let previousAnswersForAudit: unknown = undefined;

      if (existing === undefined) {
        const state = isConsumed ? 'answered' : 'open';
        const decidedAt = isConsumed ? at : null;
        const answersJson = isConsumed ? consumeOpts.answersJson : null;
        const answeredBy = isConsumed && consumeOpts.answersJson !== null ? consumeOpts.answeredBy : null;
        const answeredVia = isConsumed && consumeOpts.answersJson !== null ? consumeOpts.answeredVia : null;

        db.prepare(
          `INSERT INTO approval (
             id, created_at, task_id, project_id, title, run_id, task_revision,
             questions_json, state, mode, answers_json, answered_by, answered_via,
             decided_at, origin_event_id, answer_revision
           ) VALUES (?, ?, NULL, NULL, NULL, NULL, 0, '[]', ?, 'blocking', ?, ?, ?, ?, ?, ?)`,
        ).run(
          questionId,
          at,
          state,
          answersJson,
          answeredBy,
          answeredVia,
          decidedAt,
          nextOriginEventId,
          revision,
        );
      } else {
        if (existing.state === 'closed') {
          throw invalidPolicyInput(`cannot mutate closed approval "${questionId}"`, {
            questionId,
            state: existing.state,
          });
        }
        if (existing.origin_event_id !== null) {
          const existingOrigin = lookupEventOrigin(existing.origin_event_id);
          if (existingOrigin !== null && existingOrigin !== record.threadOrigin) {
            throw invalidPolicyInput('cannot write question with an origin that contradicts approval.origin_event_id', {
              questionId,
              originEventId: existing.origin_event_id,
              existingOrigin,
              givenOrigin: record.threadOrigin,
            });
          }
          if (boundOriginEventId !== null && boundOriginEventId !== existing.origin_event_id) {
            throw invalidPolicyInput('approval is already bound to another origin_event_id', {
              questionId,
              existingOriginEventId: existing.origin_event_id,
              givenOriginEventId: boundOriginEventId,
            });
          }
          nextOriginEventId = existing.origin_event_id;
        }

        // Preserve `state = 'answered'` on task-bound or already-answered approvals when a new
        // revision is registered for an owner correction, avoiding any `approval_one_open` index
        // conflict when the task already has a newer open approval.
        let nextState = existing.state;
        if (isConsumed) {
          if (existing.state === 'open') nextState = 'answered';
        } else if (
          existing.task_id === null
          && existing.answers_json === null
          && existing.prior_answers_json === null
          && existing.state === 'answered'
        ) {
          nextState = 'open';
        }

        let nextAnswersJson = existing.answers_json;
        let nextAnsweredBy = existing.answered_by;
        let nextAnsweredVia = existing.answered_via;
        let nextDecidedAt = isConsumed ? (existing.decided_at ?? at) : existing.decided_at;
        let nextPriorAnswersJson = existing.prior_answers_json;
        let nextPriorAnsweredBy = existing.prior_answered_by;
        let nextPriorAnsweredVia = existing.prior_answered_via;
        let nextReviewedAt = existing.reviewed_at;
        let nextReviewedBy = existing.reviewed_by;

        if (isConsumed && consumeOpts.answersJson !== null) {
          if (existing.answers_json !== null) {
            isOverride = true;
            previousAnswersForAudit = safeParseJson(existing.answers_json);
            nextPriorAnswersJson = existing.prior_answers_json ?? existing.answers_json;
            nextPriorAnsweredBy = existing.prior_answered_by ?? existing.answered_by;
            nextPriorAnsweredVia = existing.prior_answered_via ?? existing.answered_via;
            nextReviewedAt = at;
            nextReviewedBy = consumeOpts.answeredBy ?? existing.reviewed_by;
          }
          nextAnswersJson = consumeOpts.answersJson;
          nextAnsweredBy = consumeOpts.answeredBy ?? existing.answered_by;
          nextAnsweredVia = consumeOpts.answeredVia ?? existing.answered_via;
          nextDecidedAt = at;
        }

        db.prepare(
          `UPDATE approval
              SET answer_revision = ?,
                  origin_event_id = ?,
                  state = ?,
                  answers_json = ?,
                  answered_by = ?,
                  answered_via = ?,
                  decided_at = ?,
                  prior_answers_json = ?,
                  prior_answered_by = ?,
                  prior_answered_via = ?,
                  reviewed_at = ?,
                  reviewed_by = ?
            WHERE id = ?`,
        ).run(
          revision,
          nextOriginEventId,
          nextState,
          nextAnswersJson,
          nextAnsweredBy,
          nextAnsweredVia,
          nextDecidedAt,
          nextPriorAnswersJson,
          nextPriorAnsweredBy,
          nextPriorAnsweredVia,
          nextReviewedAt,
          nextReviewedBy,
          questionId,
        );
      }

      const detail: Record<string, unknown> = {
        approval_id: questionId,
        revision,
        thread_origin: record.threadOrigin,
        consumed_revisions: consumedRevisions,
      };
      if (nextOriginEventId !== null) detail.origin_event_id = nextOriginEventId;
      if (isConsumed && consumeOpts.answers !== null) detail.answers = consumeOpts.answers;
      if (isOverride) {
        detail.override = true;
        detail.previous_answers = previousAnswersForAudit;
      }

      db.prepare(
        `INSERT INTO change (id, created_at, at, actor, message_id, task_id, run_id, action, detail_json, tool_call_id)
         VALUES (?, ?, ?, 'service', NULL, ?, ?, ?, ?, NULL)`,
      ).run(
        ulid(writeClock()),
        at,
        at,
        existing?.task_id ?? null,
        existing?.run_id ?? null,
        isConsumed ? QUESTION_CONSUME_ACTION : QUESTION_REGISTER_ACTION,
        JSON.stringify(detail),
      );
    });
  };

  const writeQuestion = (record: QuestionRecord): void => {
    writeQuestionInternal(record, defaultClock);
  };

  const store: LedgerEventStore = {
    withTransaction: (fn) => withWriteTransaction(db, fn),
    nextAcceptedSeq,
    readAcceptedEvent,
    readAcceptedByExternalKey,
    appendAccepted,
    listAccepted,
    readQuestion,
    writeQuestion,
    readAcceptedRecord,
    readAcceptedByExternalKeyRecord,
    listAcceptedByRoot,
    listAcceptedByMessageId,
    readQuestionProjection,

    acceptEvent(input, clock = defaultClock, options) {
      // Validate extended options up front so malformed inputs fail before acquiring a write lock.
      validateAppendOptions(options);
      return withWriteTransaction(db, () => {
        const scoped: EventStore = {
          nextAcceptedSeq,
          readAcceptedEvent,
          readAcceptedByExternalKey,
          appendAccepted: (event, dedupKey) => appendAccepted(event, dedupKey, options),
          listAccepted,
          readQuestion,
          writeQuestion,
        };
        return acceptEventInStore(scoped, input, clock);
      });
    },

    registerQuestion(input, options) {
      if (options !== undefined && (options === null || typeof options !== 'object')) {
        throw invalidPolicyInput('registerQuestion options must be an object', { field: 'options' });
      }
      return withWriteTransaction(db, () => {
        let wrote = false;
        const scoped: EventStore = {
          nextAcceptedSeq,
          readAcceptedEvent,
          readAcceptedByExternalKey,
          appendAccepted,
          listAccepted,
          readQuestion,
          writeQuestion: (record) => {
            wrote = true;
            writeQuestionInternal(record, defaultClock, { originEventId: options?.originEventId });
          },
        };
        const result = registerQuestionInStore(scoped, input);
        if (!wrote && options?.originEventId !== undefined && options.originEventId !== null) {
          const boundOriginEventId = validateOriginEventBinding(options.originEventId, result.threadOrigin);
          const row = db
            .prepare('SELECT origin_event_id FROM approval WHERE id = ?')
            .get(result.questionId) as { origin_event_id: string | null } | undefined;
          if (row !== undefined) {
            if (row.origin_event_id !== null && row.origin_event_id !== boundOriginEventId) {
              throw invalidPolicyInput('approval is already bound to another origin_event_id', {
                questionId: result.questionId,
                existingOriginEventId: row.origin_event_id,
                givenOriginEventId: boundOriginEventId,
              });
            }
            if (row.origin_event_id === null && boundOriginEventId !== null) {
              db.prepare('UPDATE approval SET origin_event_id = ? WHERE id = ?')
                .run(boundOriginEventId, result.questionId);
            }
          }
        }
        return result;
      });
    },

    consumeQuestionAnswer(input, clock = defaultClock, options) {
      if (typeof clock !== 'function') {
        throw invalidPolicyInput('clock must be a function returning milliseconds', { field: 'clock' });
      }
      validateConsumeOptions(options);
      return withWriteTransaction(db, () => {
        const scoped: EventStore = {
          nextAcceptedSeq,
          readAcceptedEvent,
          readAcceptedByExternalKey,
          appendAccepted,
          listAccepted,
          readQuestion,
          writeQuestion: (record) => writeQuestionInternal(record, clock, { consume: options }),
        };
        return consumeQuestionAnswerInStore(scoped, input, clock);
      });
    },
  };

  return store;
}

// ------------------------------------------------------------------------------------------------
// SQLite BreakerStore & Transactional CircuitBreaker
// ------------------------------------------------------------------------------------------------

export type BreakerScopeUpdaterResult<T> =
  | { readonly record: BreakerScopeRecord; readonly value: T }
  | { readonly remove: true; readonly value: T }
  | { readonly unchanged: true; readonly value: T };

export interface LedgerBreakerStore extends BreakerStore {
  withTransaction<T>(fn: () => T): T;
  updateScope<T>(
    scopeOrKey: BreakerScope | string,
    updater: (current: BreakerScopeRecord | null) => BreakerScopeUpdaterResult<T>,
  ): T;
}

function parseBreakerRecord(scopeKey: string, json: string): BreakerScopeRecord {
  let parsed: unknown;
  try {
    parsed = JSON.parse(json);
  } catch (error) {
    throw invalidPolicyInput('stored breaker_scope.record_json is not valid JSON', {
      scopeKey,
      error: error instanceof Error ? error.message : String(error),
    });
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw invalidPolicyInput('stored breaker_scope.record_json must be a JSON object', { scopeKey });
  }
  const record = parsed as Record<string, unknown>;
  if (typeof record.scopeKey !== 'string' || record.scopeKey !== scopeKey) {
    throw invalidPolicyInput('stored breaker_scope record scopeKey does not match primary key', {
      scopeKey,
      storedScopeKey: record.scopeKey,
    });
  }
  return parsed as BreakerScopeRecord;
}

export function createLedgerBreakerStore(db: DatabaseSync): LedgerBreakerStore {
  requireDatabase(db);

  const read = (scopeKey: string): BreakerScopeRecord | null => {
    const key = requireScopeKey(scopeKey);
    const row = db
      .prepare('SELECT record_json FROM breaker_scope WHERE scope_key = ?')
      .get(key) as { record_json: string } | undefined;
    if (row === undefined) return null;
    return parseBreakerRecord(key, row.record_json);
  };

  const write = (record: BreakerScopeRecord): void => {
    if (record === null || typeof record !== 'object' || Array.isArray(record)) {
      throw invalidPolicyInput('a BreakerScopeRecord object is required', { field: 'record' });
    }
    const key = requireScopeKey(record.scopeKey);
    let serialized: string;
    try {
      serialized = JSON.stringify(record);
    } catch (error) {
      throw invalidPolicyInput('BreakerScopeRecord must be JSON-serializable', {
        scopeKey: key,
        error: error instanceof Error ? error.message : String(error),
      });
    }
    withWriteTransaction(db, () => {
      db.prepare(
        `INSERT INTO breaker_scope (scope_key, record_json)
         VALUES (?, ?)
         ON CONFLICT(scope_key) DO UPDATE SET record_json = excluded.record_json`,
      ).run(key, serialized as SQLInputValue);
    });
  };

  const remove = (scopeKey: string): void => {
    const key = requireScopeKey(scopeKey);
    withWriteTransaction(db, () => {
      db.prepare('DELETE FROM breaker_scope WHERE scope_key = ?').run(key);
    });
  };

  const updateScope = <T>(
    scopeOrKey: BreakerScope | string,
    updater: (current: BreakerScopeRecord | null) => BreakerScopeUpdaterResult<T>,
  ): T => {
    const key = typeof scopeOrKey === 'string'
      ? requireScopeKey(scopeOrKey)
      : breakerScopeKey(requireBreakerScope(scopeOrKey));
    if (typeof updater !== 'function') {
      throw invalidPolicyInput('updater must be a function', { field: 'updater' });
    }
    return withWriteTransaction(db, () => {
      const current = read(key);
      const outcome = updater(current);
      if (outcome === null || typeof outcome !== 'object') {
        throw invalidPolicyInput('updater must return an outcome object', { scopeKey: key });
      }
      if ('remove' in outcome && outcome.remove === true) {
        remove(key);
      } else if ('record' in outcome) {
        if (outcome.record.scopeKey !== key) {
          throw invalidPolicyInput('updated BreakerScopeRecord scopeKey does not match target scope', {
            scopeKey: key,
            recordScopeKey: outcome.record.scopeKey,
          });
        }
        write(outcome.record);
      }
      return outcome.value;
    });
  };

  return {
    withTransaction: (fn) => withWriteTransaction(db, fn),
    read,
    write,
    remove,
    updateScope,
  };
}

// Wraps `createCircuitBreaker` so every read-modify-write operation (`beginEffect`, `settleEffect`,
// `stateOf`, `clear`) executes atomically inside `BEGIN IMMEDIATE` (or a nested `SAVEPOINT`),
// preventing lost updates and concurrent `half_open` probe lease races across file-DB connections.
export function createLedgerCircuitBreaker(
  db: DatabaseSync,
  config: Partial<BreakerConfig> = {},
  clock: Clock = Date.now,
): CircuitBreaker {
  const store = createLedgerBreakerStore(db);
  const inner = createCircuitBreaker(store, config, clock);
  return {
    beginEffect(request) {
      return withWriteTransaction(db, () => inner.beginEffect(request));
    },
    settleEffect(report) {
      return withWriteTransaction(db, () => inner.settleEffect(report));
    },
    stateOf(scope) {
      return withWriteTransaction(db, () => inner.stateOf(scope));
    },
    clear(scope) {
      withWriteTransaction(db, () => inner.clear(scope));
    },
  };
}
