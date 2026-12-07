// Memory consolidation (Wave 2D): the one deterministic pipeline that decides whether a distilled
// conclusion may enter the wiki, and how far the scan cursor may move afterwards.
//
// No memory table is added here and none is needed: the pipeline consumes the facts the ledger
// already keeps through a narrow read-only cursor port, so a later wave can wire it to SQLite
// without this module changing shape.
//
// The gates run in one fixed order, and the order is the safety property: the path, lock and room
// guards first, then the manual-revert registry (which outranks the duplicate shortcut, so a reverted
// conclusion can never answer "already committed"), then the duplicate shortcut, then provenance
// taint and finally evidence counting. Only a conclusion that passes all of them reaches exactly one
// write through an idempotent commit port. Every gate that cannot be satisfied from the server-frozen
// facts fails closed: the conclusion is reported, never written. The outcome vocabulary is the
// machine-readable contract, so the messages below are developer-facing English and this module needs
// no text catalog.
//
// The human-lock guard judges the text this pipeline would write, since the reader hands it
// candidates rather than pages; a commit port that merges into an existing page must refuse to touch
// a locked region of that page itself.
//
// Time is always the injected `clock`; there is no timer here. A cursor advances only when the whole
// batch reached a deterministic terminal state, so a crash between the write and the bookkeeping
// replays the same item with the same operation key instead of skipping it.
import { createHash } from 'node:crypto';

// The instant source every entry point takes: milliseconds since the epoch, as the service already
// reads time elsewhere.
export type Clock = () => number;

export const DEFAULT_CONSOLIDATION_BATCH_LIMIT = 50;

// One automatic conclusion needs two independent pieces of evidence; an owner's own words need one.
export const AUTO_EVIDENCE_THRESHOLD = 2;

// ------------------------------------------------------------------------------------------------
// Provenance
// ------------------------------------------------------------------------------------------------

export const ORIGINS = ['owner', 'internal', 'external'] as const;

export type Origin = (typeof ORIGINS)[number];

export function isOrigin(value: unknown): value is Origin {
  return typeof value === 'string' && (ORIGINS as readonly string[]).includes(value);
}

// The one order taints compose in. `external` outranks everything and is never washed by a later
// step; an owner fact is never lowered to internal.
const ORIGIN_RANK: Readonly<Record<Origin, number>> = { internal: 0, owner: 1, external: 2 };

// The one composition of a set of origins. An empty set is refused rather than answered: a caller
// with no evidence at all would otherwise get the most permissive answer by accident.
export function mergeOrigins(origins: readonly Origin[]): Origin {
  if (!Array.isArray(origins) || origins.length === 0) {
    throw invalidInput('mergeOrigins needs at least one origin', { field: 'origins' });
  }
  let winner: Origin = 'internal';
  for (const origin of origins) {
    if (!isOrigin(origin)) {
      throw invalidInput('every origin must be owner, internal or external', { field: 'origins', value: origin });
    }
    if (ORIGIN_RANK[origin] > ORIGIN_RANK[winner]) winner = origin;
  }
  return winner;
}

// ------------------------------------------------------------------------------------------------
// Vocabulary of the pipeline
// ------------------------------------------------------------------------------------------------

export const CONSOLIDATION_MODES = ['nightly', 'pre_compact', 'pre_archive'] as const;

export type ConsolidationMode = (typeof CONSOLIDATION_MODES)[number];

export function isConsolidationMode(value: unknown): value is ConsolidationMode {
  return typeof value === 'string' && (CONSOLIDATION_MODES as readonly string[]).includes(value);
}

// Kinds that rest on the owner's own decision or preference: one real owner fact satisfies the
// evidence gate, because the owner's meaning has to survive intact and on time.
export const OWNER_CANDIDATE_KINDS = ['owner_decision', 'owner_preference'] as const;

// Kinds the agent distilled by itself. A hallucination has to survive independent corroboration,
// and the same run or message never counts twice.
export const AUTO_CANDIDATE_KINDS = ['fact', 'pitfall', 'convention', 'procedure'] as const;

// The one vocabulary, derived from the two classes so a kind cannot be listed here and classified
// nowhere, and so the partition is the definition rather than a claim about it.
export const CANDIDATE_KINDS = [...OWNER_CANDIDATE_KINDS, ...AUTO_CANDIDATE_KINDS] as const;

export type CandidateKind = (typeof CANDIDATE_KINDS)[number];

export function isOwnerCandidateKind(kind: CandidateKind): boolean {
  return (OWNER_CANDIDATE_KINDS as readonly string[]).includes(kind);
}

export function isCandidateKind(value: unknown): value is CandidateKind {
  return typeof value === 'string' && (CANDIDATE_KINDS as readonly string[]).includes(value);
}

// The four ledger facts a distillation may rest on. The vocabulary is closed on purpose: widening it
// means changing this contract, not passing a free-form string.
export const EVIDENCE_KINDS = ['message', 'run', 'approval', 'wiki_commit'] as const;

export type EvidenceKind = (typeof EVIDENCE_KINDS)[number];

export function isEvidenceKind(value: unknown): value is EvidenceKind {
  return typeof value === 'string' && (EVIDENCE_KINDS as readonly string[]).includes(value);
}

// Where a fact comes from: the source kind and the source's own id. This is the source reference the
// pipeline dedupes and counts under, and it is the only identity a piece of evidence has.
export interface SourceRef {
  readonly kind: EvidenceKind;
  readonly sourceId: string;
}

export interface EvidenceRef extends SourceRef {
  // The provenance the server froze for this fact. It is never read out of a claim, a body or a
  // receipt, which is why a self-declared origin cannot wash anything.
  readonly origin: Origin;
}

// The one identity a source reference is deduped and counted under: `(kind, sourceId)`. A quote, an
// excerpt, a line number collapses into this key, so the same run cannot be cited twice to reach the
// automatic threshold, and a re-read of one fact is one fact.
export function sourceRefKey(ref: SourceRef): string {
  return `${ref.kind}:${ref.sourceId}`;
}

export interface OwnerConfirmationRef {
  // The reference the distillation cites: either an evidence key or a bare source id of the owner's
  // own words (a message, a decision, an approval).
  readonly ref: string;
  // Admissible only as `owner`. Anything else is ignored, never trusted, and never throws: ignoring
  // a claim keeps every gate closed, while the outcome reports that it was ignored.
  readonly origin: Origin;
  readonly confirmed: boolean;
  readonly at: number;
}

export interface CandidateContent {
  readonly targetPath: string;
  readonly kind: CandidateKind;
  readonly claim: string;
  readonly body: string;
}

export interface DistilledCandidate extends CandidateContent {
  readonly evidence: readonly EvidenceRef[];
  // A confirmed owner original bound to one of the evidence entries: the only way an externally
  // tainted conclusion may still be written.
  readonly ownerConfirmationRef?: OwnerConfirmationRef | null;
  // An explicit owner override: the only way a manually reverted conclusion may be written again.
  readonly ownerOverride?: OwnerConfirmationRef | null;
}

// ------------------------------------------------------------------------------------------------
// Errors
// ------------------------------------------------------------------------------------------------

export const CONSOLIDATION_ERROR_CODES = [
  'INVALID_INPUT',
  // A single-thread distillation (pre_compact / pre_archive) has no thread to work on.
  'THREAD_REQUIRED',
] as const;

export type ConsolidationErrorCode = (typeof CONSOLIDATION_ERROR_CODES)[number];

export class ConsolidationError extends Error {
  readonly code: ConsolidationErrorCode;
  readonly details: Readonly<Record<string, unknown>>;

  constructor(code: ConsolidationErrorCode, message: string, details: Readonly<Record<string, unknown>> = {}) {
    super(message);
    this.name = 'ConsolidationError';
    this.code = code;
    this.details = details;
  }
}

function invalidInput(message: string, details: Readonly<Record<string, unknown>> = {}): ConsolidationError {
  return new ConsolidationError('INVALID_INPUT', message, details);
}

// ------------------------------------------------------------------------------------------------
// Paths, locks and the deterministic digest
// ------------------------------------------------------------------------------------------------

// A wiki target path is accepted exactly as the canon this pipeline will key on. Anything that has
// to be rewritten first -- a backslash, a relative step, an absolute or non-NFC form -- is refused
// loudly instead of being silently repaired, because the cross-room guard below must test the path
// that will actually be written.
export function normalizeTargetPath(raw: unknown): string {
  if (typeof raw !== 'string' || raw.trim() === '') {
    throw invalidInput('a wiki target path must be a non-empty string', { field: 'targetPath', value: raw });
  }
  // Surrounding whitespace would key a second page next to the real one; the path is the canon.
  if (raw !== raw.trim()) throw invalidInput('a wiki target path must not carry surrounding whitespace', { field: 'targetPath' });
  const nfc = raw.normalize('NFC');
  if (nfc !== raw) {
    throw invalidInput('a wiki target path must already be in NFC form', { field: 'targetPath' });
  }
  // Control characters (including NUL) cannot appear in a page path or a commit message.
  if (/[\u0000-\u001f\u007f]/.test(nfc)) {
    throw invalidInput('a wiki target path must not carry control characters', { field: 'targetPath' });
  }
  if (nfc.includes('\\')) {
    throw invalidInput('a wiki target path must use forward slashes', { field: 'targetPath' });
  }
  // POSIX absolute, UNC (already caught by the backslash rule) and Windows drive-absolute.
  if (nfc.startsWith('/') || /^[A-Za-z]:/.test(nfc)) {
    throw invalidInput('a wiki target path must be relative to the vault', { field: 'targetPath' });
  }
  for (const segment of nfc.split('/')) {
    // An empty segment is a doubled or trailing slash; `.` and `..` are relative steps.
    if (segment === '' || segment === '.' || segment === '..') {
      throw invalidInput('a wiki target path must not contain empty, current or parent segments', { field: 'targetPath', value: segment });
    }
  }
  return nfc;
}

// The room this vault owns, when the caller can name one. Absent means "cannot prove what is ours",
// which is exactly the case where a `projects/...` target is refused rather than guessed at.
export function isCrossRoomPath(targetPath: string, roomPath: string | null): boolean {
  if (targetPath.split('/')[0] !== 'projects') return false;
  if (roomPath === null) return true;
  return targetPath !== roomPath && !targetPath.startsWith(`${roomPath}/`);
}

// Two regions of a page belong to the human: the notes heading the console round-trips, and the
// explicit lock marker. A distillation never writes through either of them.
const HUMAN_LOCK_MARKER = '<!-- tycho:human-locked -->';
const HUMAN_NOTES_HEADING_RE = /^##\s+My\s+Notes\s*$/m;

export const HUMAN_LOCKED_REGIONS = ['notes_heading', 'lock_marker'] as const;

export type HumanLockedRegion = (typeof HUMAN_LOCKED_REGIONS)[number];

export function findHumanLockedRegion(body: string): HumanLockedRegion | null {
  if (typeof body !== 'string') return null;
  if (HUMAN_NOTES_HEADING_RE.test(body)) return 'notes_heading';
  if (body.includes(HUMAN_LOCK_MARKER)) return 'lock_marker';
  return null;
}

// Whitespace and Unicode form are normalized before hashing, so the same conclusion written with
// different spacing is one conclusion. The normalized text is never what gets written: the page
// receives the caller's bytes.
function normalizeTextForDigest(raw: unknown, field: string): string {
  if (typeof raw !== 'string') throw invalidInput(`${field} must be a string`, { field });
  const normalized = raw.normalize('NFC').replace(/\s+/g, ' ').trim();
  if (normalized === '') throw invalidInput(`${field} must not be empty`, { field });
  return normalized;
}

function sha256Hex(input: string): string {
  return createHash('sha256').update(input, 'utf8').digest('hex');
}

// A caller cannot hand in its own hash: the digest is the calendar of every conclusion the pipeline
// has seen, and a caller-chosen value would let a conclusion escape the revert registry or collide
// with a committed one. Both this function and the pipeline refuse extra hash-shaped fields by name
// at runtime, since a caller that reached them through untyped data would otherwise have them
// silently ignored.
const FORBIDDEN_DIGEST_FIELDS = ['digest', 'contentDigest', 'hash', 'payloadHash'] as const;

export function computeCandidateDigest(content: CandidateContent): string {
  if (!content || typeof content !== 'object') {
    throw invalidInput('computeCandidateDigest needs a candidate content object', { field: 'content' });
  }
  for (const field of FORBIDDEN_DIGEST_FIELDS) {
    if (field in content) {
      throw invalidInput('the candidate digest is computed here; a supplied hash cannot override it', { field });
    }
  }
  const kind = isCandidateKind(content.kind) ? content.kind : null;
  if (kind === null) throw invalidInput('unknown candidate kind', { field: 'kind', value: content.kind });
  const targetPath = normalizeTargetPath(content.targetPath);
  const claim = normalizeTextForDigest(content.claim, 'claim');
  const body = normalizeTextForDigest(content.body, 'body');
  return sha256Hex(JSON.stringify(['tycho:consolidation:digest:1', targetPath, kind, claim, body]));
}

// The digest is the identity of a conclusion's content; the operation key adds the vault it is
// written into, because the same page path and text in two vaults are two different revisions and
// the commit port claims one write per key.
export function consolidationOperationKey(vaultId: string, contentDigest: string): string {
  requireNonEmptyString(vaultId, 'vaultId');
  if (typeof contentDigest !== 'string' || !/^[0-9a-f]{64}$/.test(contentDigest)) {
    throw invalidInput('an operation key is derived from a sha-256 content digest', { field: 'contentDigest' });
  }
  return `consolidate:${sha256Hex(`tycho:consolidation:operation:1|${vaultId}|${contentDigest}`)}`;
}

// ------------------------------------------------------------------------------------------------
// Read port: the narrow view of facts the ledger already holds
// ------------------------------------------------------------------------------------------------

export interface ConsolidationReadRequest {
  readonly mode: ConsolidationMode;
  readonly agentId: string;
  readonly vaultId: string;
  // Present for pre_compact / pre_archive, null for the nightly scan.
  readonly threadId: string | null;
  // Reader-owned position token. The pipeline stores it verbatim and never parses it. null means
  // "from the start", which the digest registry makes safe to repeat.
  readonly cursor: string | null;
  readonly limit: number;
  // The scan instant from the injected clock, so a reader filters and sorts against the same time
  // the pipeline records.
  readonly at: number;
}

export interface ConsolidationReadPage {
  // Already-distilled candidates with their server-frozen evidence. This module does not distill --
  // it decides.
  readonly items: readonly DistilledCandidate[];
  // Position after the returned page; null means the walk is over.
  readonly nextCursor: string | null;
}

export interface ConsolidationSourceReader {
  read(request: ConsolidationReadRequest): Promise<ConsolidationReadPage>;
}

// ------------------------------------------------------------------------------------------------
// Commit port: an idempotent wiki write
// ------------------------------------------------------------------------------------------------

export interface WikiCommitRequest {
  readonly vaultId: string;
  readonly targetPath: string;
  readonly kind: CandidateKind;
  readonly operationKey: string;
  readonly contentDigest: string;
  readonly body: string;
  readonly sourceRefKeys: readonly string[];
  readonly at: number;
}

export const WIKI_COMMIT_STATUSES = ['committed', 'transient_error', 'indeterminate'] as const;

export type WikiCommitStatus = (typeof WIKI_COMMIT_STATUSES)[number];

export interface WikiCommitOutcome {
  readonly status: WikiCommitStatus;
  readonly commitSha?: string | null;
  readonly message?: string | null;
}

// The port owns claim-once by `operationKey`: replaying the same request after a crash or an
// uncertain answer must not create a second revision.
export interface WikiCommitPort {
  commit(request: WikiCommitRequest): Promise<WikiCommitOutcome>;
}

// ------------------------------------------------------------------------------------------------
// Store: cursors, submission registry and the manual-revert registry
// ------------------------------------------------------------------------------------------------

export const SUBMISSION_STATUSES = ['committed', 'transient_error', 'indeterminate'] as const;

export type SubmissionStatus = (typeof SUBMISSION_STATUSES)[number];

export interface SubmissionRecord {
  // One vault's copy of the conclusion. The vault is part of the identity: a write into another
  // vault is another revision, not a duplicate of this one.
  readonly vaultId: string;
  readonly digest: string;
  readonly operationKey: string;
  readonly targetPath: string;
  readonly kind: CandidateKind;
  readonly status: SubmissionStatus;
  readonly commitSha?: string | null;
  readonly at: number;
}

// A manual revert is the owner's statement about a conclusion, so the registry is keyed by the
// content digest alone and holds across every mode and every vault that would reach it first.
export interface RevertedDigestRecord {
  readonly digest: string;
  readonly revertCommitSha: string;
  readonly at: number;
}

export function consolidationCursorKey(agentId: string, vaultId: string): string {
  return `${agentId}|${vaultId}`;
}

export interface ConsolidationStore {
  getCursor(agentId: string, vaultId: string): string | null;
  setCursor(agentId: string, vaultId: string, cursor: string): void;
  findSubmission(vaultId: string, digest: string): SubmissionRecord | null;
  putSubmission(record: SubmissionRecord): void;
  findRevertedDigest(digest: string): RevertedDigestRecord | null;
  putRevertedDigest(record: RevertedDigestRecord): void;
}

// The in-memory reference implementation the contract tests run on; the ledger-backed store lands
// with the SQLite wiring.
export function createMemoryConsolidationStore(): ConsolidationStore {
  const cursors = new Map<string, string>();
  const submissions = new Map<string, SubmissionRecord>();
  const reverted = new Map<string, RevertedDigestRecord>();
  const submissionKey = (vaultId: string, digest: string): string => `${vaultId}|${digest}`;
  return {
    getCursor: (agentId, vaultId) => cursors.get(consolidationCursorKey(agentId, vaultId)) ?? null,
    setCursor: (agentId, vaultId, cursor) => {
      cursors.set(consolidationCursorKey(agentId, vaultId), cursor);
    },
    findSubmission: (vaultId, digest) => submissions.get(submissionKey(vaultId, digest)) ?? null,
    putSubmission: (record) => {
      submissions.set(submissionKey(record.vaultId, record.digest), record);
    },
    findRevertedDigest: (digest) => reverted.get(digest) ?? null,
    putRevertedDigest: (record) => {
      reverted.set(record.digest, record);
    },
  };
}

export interface RevertedDigestInput {
  readonly content: CandidateContent;
  readonly revertCommitSha: string;
  readonly at: number;
}

// Registering a manual revert goes through the same digest computation, so an operator who reverts a
// page cannot register a digest the pipeline would never produce for it.
export function recordRevertedDigest(store: ConsolidationStore, input: RevertedDigestInput): RevertedDigestRecord {
  if (!input || typeof input !== 'object') throw invalidInput('recordRevertedDigest needs an input object', { field: 'input' });
  if (typeof input.revertCommitSha !== 'string' || input.revertCommitSha.trim() === '') {
    throw invalidInput('a manual revert must name the commit that reverted it', { field: 'revertCommitSha' });
  }
  if (!Number.isFinite(input.at)) {
    throw invalidInput('a manual revert must carry the instant it happened', { field: 'at', value: input.at });
  }
  const record: RevertedDigestRecord = {
    digest: computeCandidateDigest(input.content),
    revertCommitSha: input.revertCommitSha,
    at: input.at,
  };
  store.putRevertedDigest(record);
  return record;
}

// ------------------------------------------------------------------------------------------------
// The pipeline
// ------------------------------------------------------------------------------------------------

export interface ConsolidationInput {
  readonly mode: ConsolidationMode;
  readonly agentId: string;
  readonly vaultId: string;
  // Required by pre_compact / pre_archive; ignored by the nightly scan.
  readonly threadId?: string | null;
  // The room this scan may write into. Omitted means no `projects/...` target can be proven ours.
  readonly roomPath?: string | null;
  readonly limit?: number | null;
}

export interface ConsolidationDeps {
  readonly clock: Clock;
  readonly store: ConsolidationStore;
  readonly reader: ConsolidationSourceReader;
  readonly wiki: WikiCommitPort;
}

export const CONSOLIDATION_DISPOSITIONS = [
  'committed',
  'skipped_duplicate',
  'skipped_reverted',
  'rejected_external_taint',
  'rejected_cross_room',
  'rejected_human_locked',
  'held_insufficient_evidence',
  'transient_error',
  'indeterminate',
] as const;

export type ConsolidationDisposition = (typeof CONSOLIDATION_DISPOSITIONS)[number];

export interface ConsolidationOutcome {
  readonly disposition: ConsolidationDisposition;
  // Developer-facing English on purpose: the machine-readable contract is `disposition` and the
  // numbers beside it, and this module carries no text catalog.
  readonly detail: string;
  readonly digest: string;
  readonly targetPath: string;
  readonly kind: CandidateKind;
  readonly operationKey: string;
  readonly commitSha?: string | null;
  readonly sourceRefKeys: readonly string[];
  // How many independent sources the evidence collapsed to, counting only owner and internal facts:
  // an external observation may corroborate but never be the second pillar of a memory.
  readonly evidenceDistinctCount: number;
  // True when the candidate carried an owner confirmation or override that was not admissible
  // (wrong provenance, unconfirmed, or malformed). It is reported instead of being trusted.
  readonly ignoredOwnerOverride: boolean;
  readonly at: number;
}

export interface ConsolidationPending {
  readonly digest: string;
  readonly operationKey: string;
  readonly targetPath: string;
  readonly kind: CandidateKind;
  readonly disposition: 'transient_error' | 'indeterminate';
  readonly message: string;
  // The cursor still in force: the batch did not reach a terminal state, so the item is replayed.
  readonly cursor: string | null;
}

export interface ConsolidationResult {
  readonly mode: ConsolidationMode;
  readonly status: 'completed' | 'empty' | 'partial';
  readonly outcomes: readonly ConsolidationOutcome[];
  readonly cursor: string | null;
  readonly cursorAdvanced: boolean;
  readonly pending: ConsolidationPending | null;
}

function requireNonEmptyString(raw: unknown, field: string): string {
  if (typeof raw !== 'string' || raw.trim() === '') throw invalidInput(`${field} must be a non-empty string`, { field, value: raw });
  return raw;
}

// A single-thread distillation is synchronous by definition: it needs the thread it is distilling.
function requireThreadId(raw: unknown): string {
  if (typeof raw !== 'string' || raw.trim() === '') {
    throw new ConsolidationError('THREAD_REQUIRED', 'pre_compact and pre_archive distil one thread and must name it', { field: 'threadId', value: raw });
  }
  return raw;
}

function resolveLimit(raw: unknown): number {
  if (raw === undefined || raw === null) return DEFAULT_CONSOLIDATION_BATCH_LIMIT;
  if (!Number.isInteger(raw) || (raw as number) < 1) throw invalidInput('limit must be a positive integer', { field: 'limit', value: raw });
  return raw as number;
}

function resolveRoomPath(raw: unknown): string | null {
  if (raw === undefined || raw === null) return null;
  return normalizeTargetPath(raw);
}

function assertEvidenceList(raw: unknown): readonly EvidenceRef[] {
  if (!Array.isArray(raw) || raw.length === 0) {
    throw invalidInput('a candidate needs at least one piece of evidence', { field: 'evidence' });
  }
  const out: EvidenceRef[] = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== 'object') throw invalidInput('every evidence entry must be an object', { field: 'evidence' });
    const { kind, sourceId, origin } = entry as EvidenceRef;
    if (!isEvidenceKind(kind)) throw invalidInput('unknown evidence kind', { field: 'evidence.kind', value: kind });
    if (typeof sourceId !== 'string' || sourceId.trim() === '') {
      throw invalidInput('evidence must name the source it came from', { field: 'evidence.sourceId' });
    }
    if (!isOrigin(origin)) {
      throw invalidInput('evidence provenance must be owner, internal or external', { field: 'evidence.origin', value: origin });
    }
    out.push({ kind, sourceId, origin });
  }
  return out;
}

// A confirmation is admissible only as a confirmed owner original with a usable reference; anything
// else is reported as ignored. Reporting beats throwing here: the conclusion simply stays gated.
function admissibleOwnerConfirmation(ref: unknown): OwnerConfirmationRef | null {
  if (!ref || typeof ref !== 'object') return null;
  const candidate = ref as OwnerConfirmationRef;
  if (typeof candidate.ref !== 'string' || candidate.ref.trim() === '') return null;
  if (candidate.origin !== 'owner') return null;
  if (candidate.confirmed !== true) return null;
  if (!Number.isFinite(candidate.at)) return null;
  return { ref: candidate.ref, origin: 'owner', confirmed: true, at: candidate.at };
}

// The confirmation has to be bound to a real owner fact in the same evidence list. A reference to
// something the ledger never produced washes nothing.
function confirmationIsBound(confirmation: OwnerConfirmationRef | null, evidence: readonly EvidenceRef[]): boolean {
  if (confirmation === null) return false;
  return evidence.some((entry) => entry.origin === 'owner' && (sourceRefKey(entry) === confirmation.ref || entry.sourceId === confirmation.ref));
}

interface GateOutcome {
  readonly disposition: ConsolidationDisposition;
  readonly detail: string;
}

// The ordered decision table for one candidate, before any write. Kept as a pure function so the
// order the gates run in is testable without a store or a port.
function gateCandidate(
  candidate: DistilledCandidate,
  options: { readonly vaultId: string; readonly roomPath: string | null; readonly store: ConsolidationStore; readonly at: number },
): { readonly gate: GateOutcome; readonly digest: string; readonly targetPath: string; readonly kind: CandidateKind; readonly sourceRefKeys: readonly string[]; readonly evidenceDistinctCount: number; readonly ignoredOwnerOverride: boolean } {
  const kind = isCandidateKind(candidate.kind) ? candidate.kind : null;
  if (kind === null) throw invalidInput('unknown candidate kind', { field: 'kind', value: candidate.kind });
  // The digest is computed here, so a candidate that arrives with a hash-shaped field is refused by
  // name instead of having that field quietly ignored.
  for (const field of FORBIDDEN_DIGEST_FIELDS) {
    if (field in candidate) throw invalidInput('the candidate digest is computed here; a supplied hash cannot override it', { field });
  }
  const targetPath = normalizeTargetPath(candidate.targetPath);
  const evidence = assertEvidenceList(candidate.evidence);
  const sourceRefKeys = [...new Set(evidence.map(sourceRefKey))].sort();
  const digest = computeCandidateDigest({ targetPath, kind, claim: candidate.claim, body: candidate.body });
  const confirmation = admissibleOwnerConfirmation(candidate.ownerConfirmationRef);
  const override = admissibleOwnerConfirmation(candidate.ownerOverride);
  // A reference that was carried but is not an admissible confirmed owner original is reported, so a
  // caller cannot believe an override took effect when it did not.
  const ignoredOwnerOverride =
    (candidate.ownerConfirmationRef != null && confirmation === null) || (candidate.ownerOverride != null && override === null);

  const counted = evidence.filter((entry) => entry.origin !== 'external');
  const evidenceDistinctCount = new Set(counted.map(sourceRefKey)).size;

  const decide = (disposition: ConsolidationDisposition, detail: string) => ({
    gate: { disposition, detail },
    digest,
    targetPath,
    kind,
    sourceRefKeys,
    evidenceDistinctCount,
    ignoredOwnerOverride,
  });

  // 1. Guards that depend on where and what the write would touch.
  const locked = findHumanLockedRegion(candidate.body);
  if (locked !== null) return decide('rejected_human_locked', `the page carries a human-locked region (${locked})`);
  if (isCrossRoomPath(targetPath, options.roomPath)) {
    return decide('rejected_cross_room', options.roomPath === null ? 'a projects/ target cannot be proven to be this room' : `the target is outside the room ${options.roomPath}`);
  }

  // 2. A manual revert registers the digest for good; it outranks the duplicate shortcut, so a
  //    reverted conclusion never answers "already committed" and never revives by itself.
  const reverted = options.store.findRevertedDigest(digest);
  if (reverted !== null && override === null) {
    return decide('skipped_reverted', `reverted in ${reverted.revertCommitSha}`);
  }

  // 3. Already written once, in this vault, by any mode. The identity is the deterministic digest --
  //    the same conclusion reached by the nightly scan and by the single-thread paths is one
  //    conclusion -- and the source references are what makes the evidence behind it countable
  //    exactly once. Another vault holds another copy, not a duplicate.
  const submission = options.store.findSubmission(options.vaultId, digest);
  if (submission !== null && submission.status === 'committed') {
    return decide('skipped_duplicate', `already committed in ${submission.operationKey}`);
  }

  // 4. External taint. Any external fact makes the whole conclusion external; only a confirmation
  //    bound to an owner fact in the same list lets it through.
  const candidateOrigin = mergeOrigins(evidence.map((entry) => entry.origin));
  if (candidateOrigin === 'external' && !confirmationIsBound(confirmation, evidence)) {
    return decide('rejected_external_taint', 'the conclusion rests on externally originated evidence');
  }

  // 5. Evidence gate.
  if (isOwnerCandidateKind(kind)) {
    if (!evidence.some((entry) => entry.origin === 'owner')) {
      return decide('held_insufficient_evidence', 'an owner conclusion needs one real owner fact');
    }
  } else if (evidenceDistinctCount < AUTO_EVIDENCE_THRESHOLD) {
    return decide('held_insufficient_evidence', `an automatic conclusion needs ${AUTO_EVIDENCE_THRESHOLD} independent facts, found ${evidenceDistinctCount}`);
  }

  return decide('committed', 'all gates passed');
}

function assertReadPage(page: unknown): ConsolidationReadPage {
  if (!page || typeof page !== 'object') throw invalidInput('the consolidation reader must return a page object', { field: 'page' });
  const { items, nextCursor } = page as ConsolidationReadPage;
  if (!Array.isArray(items)) throw invalidInput('the page items must be an array', { field: 'items' });
  if (nextCursor !== null && (typeof nextCursor !== 'string' || nextCursor === '')) {
    throw invalidInput('nextCursor must be a non-empty string or null', { field: 'nextCursor' });
  }
  return { items, nextCursor };
}

function assertCommitOutcome(outcome: unknown): WikiCommitOutcome {
  if (!outcome || typeof outcome !== 'object') throw invalidInput('the wiki commit port must return an outcome object', { field: 'outcome' });
  const { status, commitSha } = outcome as WikiCommitOutcome;
  if (status === 'committed') {
    if (typeof commitSha !== 'string' || commitSha.trim() === '') {
      throw invalidInput('a committed wiki write must name its commit', { field: 'commitSha' });
    }
    return { status, commitSha };
  }
  if (status === 'transient_error' || status === 'indeterminate') return { status };
  throw invalidInput('a wiki commit outcome must be committed, transient_error or indeterminate', { field: 'status', value: status });
}

export async function runConsolidation(input: ConsolidationInput, deps: ConsolidationDeps): Promise<ConsolidationResult> {
  if (!input || typeof input !== 'object') throw invalidInput('runConsolidation needs an input object', { field: 'input' });
  if (!isConsolidationMode(input.mode)) throw invalidInput('unknown consolidation mode', { field: 'mode', value: input.mode });
  if (!deps || typeof deps !== 'object') throw invalidInput('runConsolidation needs dependencies', { field: 'deps' });
  const mode = input.mode;
  const agentId = requireNonEmptyString(input.agentId, 'agentId');
  const vaultId = requireNonEmptyString(input.vaultId, 'vaultId');
  const nightly = mode === 'nightly';
  const limit = resolveLimit(input.limit);
  const roomPath = resolveRoomPath(input.roomPath);
  const threadId = nightly ? null : requireThreadId(input.threadId);
  if (!nightly && roomPath === null) throw invalidInput('a single-thread distillation must name the room it writes into', { field: 'roomPath' });

  const at = deps.clock();
  if (!Number.isFinite(at)) throw invalidInput('the injected clock must return a finite instant', { field: 'at', value: at });

  const cursorBefore = nightly ? deps.store.getCursor(agentId, vaultId) : null;
  const page = assertReadPage(await deps.reader.read({ mode, agentId, vaultId, threadId, cursor: cursorBefore, limit, at }));

  const outcomes: ConsolidationOutcome[] = [];
  let pending: ConsolidationPending | null = null;

  for (const candidate of page.items) {
    if (!candidate || typeof candidate !== 'object') throw invalidInput('every candidate must be an object', { field: 'items' });
    const evaluated = gateCandidate(candidate, { vaultId, roomPath, store: deps.store, at });
    const operationKey = consolidationOperationKey(vaultId, evaluated.digest);
    const outcome = (disposition: ConsolidationDisposition, detail: string, commitSha: string | null = null): ConsolidationOutcome => ({
      disposition,
      detail,
      digest: evaluated.digest,
      targetPath: evaluated.targetPath,
      kind: evaluated.kind,
      operationKey,
      commitSha,
      sourceRefKeys: evaluated.sourceRefKeys,
      evidenceDistinctCount: evaluated.evidenceDistinctCount,
      ignoredOwnerOverride: evaluated.ignoredOwnerOverride,
      at,
    });

    if (evaluated.gate.disposition !== 'committed') {
      outcomes.push(outcome(evaluated.gate.disposition, evaluated.gate.detail));
      continue;
    }

    const result = assertCommitOutcome(
      await deps.wiki.commit({
        vaultId,
        targetPath: evaluated.targetPath,
        kind: evaluated.kind,
        operationKey,
        contentDigest: evaluated.digest,
        body: candidate.body,
        sourceRefKeys: evaluated.sourceRefKeys,
        at,
      }),
    );

    if (result.status === 'committed') {
      deps.store.putSubmission({
        vaultId,
        digest: evaluated.digest,
        operationKey,
        targetPath: evaluated.targetPath,
        kind: evaluated.kind,
        status: 'committed',
        commitSha: result.commitSha,
        at,
      });
      outcomes.push(outcome('committed', evaluated.gate.detail, result.commitSha ?? null));
      continue;
    }

    // The write did not reach a terminal state. Record what is known, stop the walk here, and leave
    // the cursor untouched: the next run replays this item with the same operation key, which the
    // port claims once, so nothing is written twice and nothing is skipped.
    deps.store.putSubmission({
      vaultId,
      digest: evaluated.digest,
      operationKey,
      targetPath: evaluated.targetPath,
      kind: evaluated.kind,
      status: result.status,
      at,
    });
    outcomes.push(outcome(result.status, typeof result.message === 'string' && result.message.trim() !== '' ? result.message : result.status));
    pending = {
      digest: evaluated.digest,
      operationKey,
      targetPath: evaluated.targetPath,
      kind: evaluated.kind,
      disposition: result.status,
      message: typeof result.message === 'string' && result.message.trim() !== '' ? result.message : result.status,
      cursor: cursorBefore,
    };
    break;
  }

  let cursor = cursorBefore;
  let cursorAdvanced = false;
  // Nightly only: the cursor moves when every item reached a terminal state, including an empty
  // page. A pre_compact / pre_archive distillation has no cursor to move -- it is deduped by digest.
  if (nightly && pending === null && page.nextCursor !== null && page.nextCursor !== cursorBefore) {
    deps.store.setCursor(agentId, vaultId, page.nextCursor);
    cursor = page.nextCursor;
    cursorAdvanced = true;
  }

  const status: ConsolidationResult['status'] = pending !== null ? 'partial' : page.items.length === 0 ? 'empty' : 'completed';
  return { mode, status, outcomes, cursor, cursorAdvanced, pending };
}
