// Unified idempotent event acceptance (Wave 2C): one entry for everything that arrives at an agent,
// plus the agent tree it arrives through.
//
// Three ideas, and nothing else:
//   * an event is frozen once, with the provenance it was admitted under, so nothing downstream
//     re-derives who asked;
//   * an external id deduplicates within its (recipient, source binding) pair, and a second body
//     under the same id is a conflict rather than a second event;
//   * a question at a revision is consumed once, and the thread's original taint survives the answer.
//
// The agent tree is data: `validateAgentHierarchy` refuses the shapes that cannot be a tree, and
// `effectiveAgentGrants` narrows a child's grants by every ancestor — only ever narrower.
//
// Error messages are developer-facing English; the machine-readable contract is the error `code`.
// The ledger-backed store for this port lands in Wave 2E.
import { createHash } from 'node:crypto';
import {
  PolicyError,
  agentNode,
  ancestorChain,
  invalidPolicyInput,
  isActionKind,
  isEventKind,
  isEventOrigin,
  mergeOrigins,
  requireNonNegativeInteger,
  requirePauseEpochToken,
  requirePolicyId,
  type ActionKind,
  type AgentHierarchy,
  type Clock,
  type EventKind,
  type EventOrigin,
  type PauseEpochToken,
} from './execution-policy.ts';

// ----------------------------------------------------------------------------------------------
// The agent tree
// ----------------------------------------------------------------------------------------------

// The whole tree is checked, so a caller never has to know which parts matter: every parent must
// exist, every node must be shaped like a node, and no node may be its own ancestor at any depth.
export function validateAgentHierarchy(hierarchy: AgentHierarchy): void {
  if (hierarchy === null || typeof hierarchy !== 'object' || Array.isArray(hierarchy)) {
    throw invalidPolicyInput('an agent hierarchy is required', { field: 'hierarchy' });
  }
  for (const agentId of Object.keys(hierarchy)) {
    const node = agentNode(hierarchy, agentId);
    if (node.parentAgentId === agentId) {
      throw new PolicyError('AGENT_CYCLE_DETECTED', `agent "${agentId}" is its own parent`, { agentId });
    }
    // Walking the chain refuses a longer cycle and a parent that was never registered.
    ancestorChain(hierarchy, agentId);
  }
}

// What a child may do on its own: its own grants, narrowed by every ancestor's. The intersection is
// strict — a child can never hold something an ancestor does not — and the child's own order is kept
// so the same tree answers the same list every time. Unknown grant ids mean nothing, as an id for a
// grant that has since been removed means nothing anywhere else.
export function effectiveAgentGrants(hierarchy: AgentHierarchy, agentId: string): ActionKind[] {
  const id = requirePolicyId(agentId, 'agentId');
  const chain = ancestorChain(hierarchy, id);
  const own = agentNode(hierarchy, id).grants.filter(isActionKind);
  return chain.slice(1).reduce(
    (grants, ancestor) => {
      const ancestorGrants = agentNode(hierarchy, ancestor).grants;
      return grants.filter((grant) => ancestorGrants.includes(grant));
    },
    own,
  );
}

export interface CrossAgentTargetRequest {
  readonly fromAgentId: string;
  readonly targetAgentId: string;
  readonly hierarchy: AgentHierarchy;
  // The agents this caller may see at all. Anything else is simply not found, which says nothing
  // about what exists elsewhere.
  readonly visibleAgentIds: readonly string[];
  readonly archivedAgentIds?: readonly string[];
}

export function validateCrossAgentTarget(request: CrossAgentTargetRequest): void {
  if (request === null || typeof request !== 'object') throw invalidPolicyInput('a CrossAgentTargetRequest is required');
  const fromAgentId = requirePolicyId(request.fromAgentId, 'fromAgentId');
  const targetAgentId = requirePolicyId(request.targetAgentId, 'targetAgentId');
  // The caller's own agent must exist: an unknown sender is a bug, not a policy choice.
  agentNode(request.hierarchy, fromAgentId);
  if (targetAgentId === fromAgentId) {
    throw new PolicyError('AGENT_TARGET_REFUSED', `agent "${fromAgentId}" cannot address itself`, { fromAgentId, targetAgentId, reason: 'self' });
  }
  if (!Array.isArray(request.visibleAgentIds)) throw invalidPolicyInput('visibleAgentIds must be an array', { field: 'visibleAgentIds' });
  // Out of scope is answered as missing, before anything about the target is inspected.
  if (!request.visibleAgentIds.includes(targetAgentId)) {
    throw new PolicyError('NOT_FOUND', `no agent is reachable as "${targetAgentId}"`, { targetAgentId });
  }
  agentNode(request.hierarchy, targetAgentId);
  if (Array.isArray(request.archivedAgentIds) && request.archivedAgentIds.includes(targetAgentId)) {
    throw new PolicyError('AGENT_TARGET_REFUSED', `agent "${targetAgentId}" is archived`, { targetAgentId, reason: 'archived' });
  }
}

// ----------------------------------------------------------------------------------------------
// The accepted event
// ----------------------------------------------------------------------------------------------

export interface AcceptedEvent {
  readonly eventId: string;
  // Position in the recipient's own inbox. A duplicate never moves it.
  readonly acceptedSeq: number;
  readonly recipientAgentId: string;
  readonly threadId: string;
  readonly kind: EventKind;
  // Provenance this event was admitted under, already merged with every ancestor's.
  readonly origin: EventOrigin;
  readonly rootEventId: string;
  readonly causationId: string | null;
  readonly sourceBinding: string;
  readonly externalId: string | null;
  // sha256 of the payload's canonical JSON. The body itself is never kept: a stranger's text does
  // not enter the ledger by arriving once.
  readonly payloadHash: string;
  // The pause epoch the acceptance was admitted under, as pauseEpochToken wrote it.
  readonly pauseEpochSnapshot: PauseEpochToken;
  readonly createdAt: string;
}

export interface EventStore {
  // The next position in this recipient's inbox, starting at 1.
  nextAcceptedSeq(recipientAgentId: string): number;
  readAcceptedEvent(eventId: string): AcceptedEvent | null;
  readAcceptedByExternalKey(dedupKey: string): AcceptedEvent | null;
  appendAccepted(event: AcceptedEvent, dedupKey: string | null): void;
  listAccepted(recipientAgentId?: string): AcceptedEvent[];
  readQuestion(questionId: string): QuestionRecord | null;
  writeQuestion(record: QuestionRecord): void;
}

// The deduplication identity: one external id on one source binding for one recipient. Two
// recipients of the same incoming message are two events, which is what keeps a fan-out honest.
export function externalAcceptanceKey(recipientAgentId: string, sourceBinding: string, externalId: string): string {
  return JSON.stringify([recipientAgentId, sourceBinding, externalId]);
}

export interface QuestionRecord {
  readonly questionId: string;
  readonly revision: number;
  // The origin of the thread the question was asked on: the taint an answer must not wash away.
  readonly threadOrigin: EventOrigin;
  readonly consumedRevisions: readonly number[];
}

export function createMemoryEventStore(): EventStore {
  const byId = new Map<string, AcceptedEvent>();
  const byExternalKey = new Map<string, string>();
  const sequences = new Map<string, number>();
  const questions = new Map<string, QuestionRecord>();

  // Values cross the port by value, as the breaker store does: a returned event cannot be edited
  // behind the engine's back.
  const copyEvent = (event: AcceptedEvent): AcceptedEvent => ({ ...event });
  const copyQuestion = (question: QuestionRecord): QuestionRecord => ({ ...question, consumedRevisions: [...question.consumedRevisions] });

  return {
    nextAcceptedSeq(recipientAgentId) {
      const next = (sequences.get(recipientAgentId) ?? 0) + 1;
      sequences.set(recipientAgentId, next);
      return next;
    },
    readAcceptedEvent(eventId) {
      const found = byId.get(eventId);
      return found === undefined ? null : copyEvent(found);
    },
    readAcceptedByExternalKey(dedupKey) {
      const eventId = byExternalKey.get(dedupKey);
      if (eventId === undefined) return null;
      const found = byId.get(eventId);
      return found === undefined ? null : copyEvent(found);
    },
    appendAccepted(event, dedupKey) {
      byId.set(event.eventId, copyEvent(event));
      if (dedupKey !== null) byExternalKey.set(dedupKey, event.eventId);
    },
    listAccepted(recipientAgentId) {
      return [...byId.values()]
        .filter((event) => recipientAgentId === undefined || event.recipientAgentId === recipientAgentId)
        .map(copyEvent)
        .sort((left, right) => left.acceptedSeq - right.acceptedSeq || left.eventId.localeCompare(right.eventId));
    },
    readQuestion(questionId) {
      const found = questions.get(questionId);
      return found === undefined ? null : copyQuestion(found);
    },
    writeQuestion(record) {
      questions.set(record.questionId, copyQuestion(record));
    },
  };
}

// ----------------------------------------------------------------------------------------------
// Acceptance
// ----------------------------------------------------------------------------------------------

export interface AcceptEventInput {
  readonly eventId: string;
  readonly recipientAgentId: string;
  readonly threadId: string;
  readonly kind: EventKind;
  // The origin of the producing site. It is never upgraded by what the event says; an ancestry that
  // is more exposed only ever raises it.
  readonly origin: EventOrigin;
  readonly sourceBinding: string;
  readonly externalId?: string | null;
  readonly payload?: unknown;
  // The event this one came from. From a known parent, the chain root and the origin are inherited,
  // so an external line stays external however many layers derive from it.
  readonly causationId?: string | null;
  readonly rootEventId?: string | null;
  // The origins of ancestors this caller already knows about — ids, never bodies or identity fields.
  readonly ancestorOrigins?: readonly EventOrigin[];
  // The pause epoch this acceptance was admitted under (pauseEpochToken). Required: accepting under
  // no epoch at all is work that may never start, and a missing epoch must not read as a fresh one.
  readonly pauseEpochSnapshot: PauseEpochToken;
}

export type AcceptEventResult =
  | { readonly status: 'accepted'; readonly event: AcceptedEvent }
  | { readonly status: 'duplicate'; readonly event: AcceptedEvent };

// The canonical form hashed here: keys sorted at every level, so the same payload written in
// another order is the same payload.
function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalize);
  if (value !== null && typeof value === 'object') {
    const source = value as Record<string, unknown>;
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(source).sort()) out[key] = canonicalize(source[key]);
    return out;
  }
  return value;
}

export function payloadHashOf(payload: unknown): string {
  const normalized = payload === undefined ? null : payload;
  let text: string;
  try {
    text = JSON.stringify(canonicalize(normalized)) ?? 'null';
  } catch (error) {
    throw invalidPolicyInput('payload must be JSON-serializable', { field: 'payload', error: error instanceof Error ? error.message : String(error) });
  }
  return createHash('sha256').update(text).digest('hex');
}

// The one entry every arriving event goes through. A caller that already accepted this external id
// with this body gets the event it accepted before, without spending an inbox position; the same id
// with another body is a conflict, not a second event.
export function acceptEvent(store: EventStore, input: AcceptEventInput, clock: Clock = Date.now): AcceptEventResult {
  if (store === null || typeof store !== 'object') throw invalidPolicyInput('an EventStore is required', { field: 'store' });
  if (input === null || typeof input !== 'object') throw invalidPolicyInput('an AcceptEventInput is required');
  if (typeof clock !== 'function') throw invalidPolicyInput('clock must be a function returning milliseconds', { field: 'clock' });

  const eventId = requirePolicyId(input.eventId, 'eventId');
  const recipientAgentId = requirePolicyId(input.recipientAgentId, 'recipientAgentId');
  const threadId = requirePolicyId(input.threadId, 'threadId');
  const sourceBinding = requirePolicyId(input.sourceBinding, 'sourceBinding');
  if (!isEventKind(input.kind)) throw invalidPolicyInput('kind must be a known EventKind', { field: 'kind', value: input.kind });
  if (!isEventOrigin(input.origin)) throw invalidPolicyInput('origin must be owner, internal or external', { field: 'origin' });

  // The parent is looked up rather than trusted from the caller: an unknown causation id is refused
  // instead of being treated as a fresh root, which is how a taint would otherwise be lost.
  const causationId = input.causationId === null || input.causationId === undefined ? null : requirePolicyId(input.causationId, 'causationId');
  const parent = causationId === null ? null : store.readAcceptedEvent(causationId);
  if (causationId !== null && parent === null) {
    throw new PolicyError('NOT_FOUND', `no accepted event is known as "${causationId}"`, { causationId });
  }

  const ancestors: EventOrigin[] = [input.origin];
  if (parent !== null) ancestors.push(parent.origin);
  if (input.ancestorOrigins !== undefined) {
    if (!Array.isArray(input.ancestorOrigins)) throw invalidPolicyInput('ancestorOrigins must be an array of origins', { field: 'ancestorOrigins' });
    for (const origin of input.ancestorOrigins) {
      if (!isEventOrigin(origin)) throw invalidPolicyInput('every ancestor origin must be owner, internal or external', { field: 'ancestorOrigins', value: origin });
      ancestors.push(origin);
    }
  }
  const origin = mergeOrigins(ancestors);

  const rootEventId = input.rootEventId === null || input.rootEventId === undefined
    ? (parent === null ? eventId : parent.rootEventId)
    : requirePolicyId(input.rootEventId, 'rootEventId');

  // An external id is an identity: it is kept verbatim, and only a blank one means "none".
  const externalId = typeof input.externalId === 'string' && input.externalId.trim().length > 0 ? input.externalId : null;
  // The hash is derived here, never asserted by the caller: a body nobody read must not be able to
  // pass as one already seen and slip past the conflict check below.
  const payloadHash = payloadHashOf(input.payload);
  const pauseEpochSnapshot = requirePauseEpochToken(input.pauseEpochSnapshot, 'pauseEpochSnapshot');

  const dedupKey = externalId === null ? null : externalAcceptanceKey(recipientAgentId, sourceBinding, externalId);
  if (dedupKey !== null) {
    const existing = store.readAcceptedByExternalKey(dedupKey);
    if (existing !== null) {
      if (existing.payloadHash !== payloadHash) {
        // The corresponding HTTP answer is 409: the same id cannot be two events.
        throw new PolicyError(
          'EVENT_ID_CONFLICT',
          `external id "${externalId}" already arrived on "${sourceBinding}" with another payload`,
          { reason: 'payload_conflict', recipientAgentId, sourceBinding, externalId, existingEventId: existing.eventId, existingPayloadHash: existing.payloadHash, payloadHash },
        );
      }
      // The recorded event is frozen with the provenance it was admitted under. An arrival under the
      // same identity that claims a more exposed provenance is not the same event either, so it is
      // refused rather than answered with the older, lower origin — a replayed stranger's request
      // must not be able to present itself as internal.
      if (mergeOrigins([existing.origin, origin]) !== existing.origin) {
        throw new PolicyError(
          'EVENT_ID_CONFLICT',
          `external id "${externalId}" already arrived on "${sourceBinding}" under a less exposed origin`,
          { reason: 'origin_conflict', recipientAgentId, sourceBinding, externalId, existingEventId: existing.eventId, recordedOrigin: existing.origin, arrivingOrigin: origin },
        );
      }
      return { status: 'duplicate', event: existing };
    }
  }

  // An event id is an identity too: reusing one for another event would make the causal chain read
  // two ways.
  if (store.readAcceptedEvent(eventId) !== null) {
    throw invalidPolicyInput(`event "${eventId}" was already accepted`, { eventId, reason: 'event_id_reused' });
  }

  const event: AcceptedEvent = {
    eventId,
    acceptedSeq: store.nextAcceptedSeq(recipientAgentId),
    recipientAgentId,
    threadId,
    kind: input.kind,
    origin,
    rootEventId,
    causationId,
    sourceBinding,
    externalId,
    payloadHash,
    pauseEpochSnapshot,
    createdAt: new Date(clock()).toISOString(),
  };
  store.appendAccepted(event, dedupKey);
  return { status: 'accepted', event };
}

// ----------------------------------------------------------------------------------------------
// Questions: one answer per revision
// ----------------------------------------------------------------------------------------------

export interface RegisterQuestionInput {
  readonly questionId: string;
  readonly revision: number;
  readonly threadOrigin: EventOrigin;
}

// Freezing the thread's origin when the question is asked is what lets an answer be merged with it
// later without trusting whoever answers to describe the thread.
export function registerQuestion(store: EventStore, input: RegisterQuestionInput): QuestionRecord {
  if (input === null || typeof input !== 'object') throw invalidPolicyInput('a RegisterQuestionInput is required');
  const questionId = requirePolicyId(input.questionId, 'questionId');
  const revision = requireNonNegativeInteger(input.revision, 'revision');
  if (!isEventOrigin(input.threadOrigin)) throw invalidPolicyInput('threadOrigin must be owner, internal or external', { field: 'threadOrigin' });
  const existing = store.readQuestion(questionId);
  if (existing !== null) {
    if (existing.threadOrigin !== input.threadOrigin) {
      throw invalidPolicyInput(`question "${questionId}" was asked on a thread of another origin`, {
        questionId, recorded: existing.threadOrigin, given: input.threadOrigin,
      });
    }
    if (existing.revision === revision) return existing;
    // A revision is only ever a later one. A store that accepted an older revision would replace a
    // consumed record with a fresh one, and then the same (question, revision) could be consumed a
    // second time.
    if (revision < existing.revision) {
      throw invalidPolicyInput(`question "${questionId}" is already at revision ${existing.revision}`, {
        questionId, revision, actualRevision: existing.revision, reason: 'revision_not_ahead',
      });
    }
    // Asked again at a later revision: a new question instance, so the earlier consumption does not
    // carry over to it.
  }
  const record: QuestionRecord = { questionId, revision, threadOrigin: input.threadOrigin, consumedRevisions: [] };
  store.writeQuestion(record);
  return record;
}

export interface QuestionAnswerInput {
  readonly questionId: string;
  readonly expectedRevision: number;
  readonly answerOrigin: EventOrigin;
}

export interface QuestionAnswerConsumption {
  readonly questionId: string;
  readonly revision: number;
  // The origin the continued line carries: the thread's own taint merged with the answer's.
  readonly origin: EventOrigin;
  readonly consumedAt: string;
}

// One consumption per (question, revision). An answer to a superseded revision is refused rather
// than applied, and the origin comes out merged: an owner's answer never washes an external thread.
export function consumeQuestionAnswer(store: EventStore, input: QuestionAnswerInput, clock: Clock = Date.now): QuestionAnswerConsumption {
  if (input === null || typeof input !== 'object') throw invalidPolicyInput('a QuestionAnswerInput is required');
  const questionId = requirePolicyId(input.questionId, 'questionId');
  const expectedRevision = requireNonNegativeInteger(input.expectedRevision, 'expectedRevision');
  if (!isEventOrigin(input.answerOrigin)) throw invalidPolicyInput('answerOrigin must be owner, internal or external', { field: 'answerOrigin' });

  const question = store.readQuestion(questionId);
  if (question === null) throw new PolicyError('NOT_FOUND', `no question is recorded as "${questionId}"`, { questionId });
  if (question.revision !== expectedRevision) {
    throw invalidPolicyInput(`question "${questionId}" is at revision ${question.revision}, not ${expectedRevision}`, {
      questionId, expectedRevision, actualRevision: question.revision,
    });
  }
  if (question.consumedRevisions.includes(expectedRevision)) {
    throw new PolicyError('ANSWER_ALREADY_CONSUMED', `question "${questionId}" at revision ${expectedRevision} was already answered`, {
      questionId, revision: expectedRevision,
    });
  }

  const origin = mergeOrigins([question.threadOrigin, input.answerOrigin]);
  store.writeQuestion({ ...question, consumedRevisions: [...question.consumedRevisions, expectedRevision] });
  return { questionId, revision: expectedRevision, origin, consumedAt: new Date(clock()).toISOString() };
}
