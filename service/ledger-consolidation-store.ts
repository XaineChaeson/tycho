// SQLite-backed ConsolidationStore and ConsolidationSourceReader (Wave 2E-2c).
//
// Persists consolidation cursors and attempt digests strictly against the frozen v67 ledger DDL:
//   - `consolidation_cursor(agent_key, vault_id, cursor, PK(agent_key, vault_id))`
//   - `consolidation_attempt(vault_id, digest, target_path, kind, status, at, PK(vault_id, digest))`
//   - Existing `wiki_commit(vault_id, operation_key, commit_sha, reverts_sha)` for committed SHA
//     projection and manual-revert blocking (zero synthetic `wiki_commit` rows are ever written).
//   - Existing `setting` table (`consolidation.reverted:<digest>`) for explicit `putRevertedDigest`
//     registrations, carrying only `{ digest, revertCommitSha, at }` — never a second copy of
//     knowledge body text.
//
// Every write executes inside `SAVEPOINT` when an outer SQLite transaction is active (or a fresh
// `BEGIN IMMEDIATE` transaction otherwise), guaranteeing rollback atomicity with zero dirty writes.
//
// The source reader paginates read-only ledger originals (`run` + `change(run.report)`, `approval`
// with `answer_revision` / `prior_answers_json`, `message` with `accepted_event` / `trigger_fire`)
// within strict project or domain-lead scope and deterministic cursor order. Provenance (`owner` /
// `internal` / `external`) and `SourceRef` / `OwnerConfirmationRef` primary keys are always frozen
// from SQLite truth, never trusted from text claims or distiller drafts.
import type { DatabaseSync, SQLInputValue } from 'node:sqlite';
import {
  ConsolidationError,
  SUBMISSION_STATUSES,
  consolidationOperationKey,
  isCandidateKind,
  isConsolidationMode,
  isEvidenceKind,
  isOrigin,
  mergeOrigins,
  normalizeTargetPath,
  sourceRefKey,
  type CandidateKind,
  type ConsolidationReadPage,
  type ConsolidationReadRequest,
  type ConsolidationSourceReader,
  type ConsolidationStore,
  type DistilledCandidate,
  type EvidenceRef,
  type Origin,
  type OwnerConfirmationRef,
  type RevertedDigestRecord,
  type SourceRef,
  type SubmissionRecord,
  type SubmissionStatus,
} from './consolidation.ts';
import type { Db } from './db.ts';
import { ulid } from './ids.ts';
import type { ChangeRow } from './messages.ts';
import { RUN_REPORT_ACTION, reportFromChange } from './run-report.ts';
import type { RunReport } from '../shared/report.ts';
import {
  OWNER_CHANNELS,
  PROJECT_MESSAGE_CHANNEL,
  TRIGGER_CHANNEL,
  projectMessageMetaOf,
  splitMessageMeta,
} from '../shared/triggers.ts';

export type ConsolidationDb =
  | DatabaseSync
  | Pick<Db, 'get' | 'all' | 'run' | 'savepoint'>;

// Key prefix in `setting` for explicit `putRevertedDigest` entries (no knowledge body stored).
export const REVERTED_DIGEST_SETTING_PREFIX = 'consolidation.reverted:';

const MAX_DATE_MS = 8_640_000_000_000_000;
const SHA256_HEX_RE = /^[0-9a-f]{64}$/;
const OWNER_CHANNEL_SET: ReadonlySet<string> = new Set(OWNER_CHANNELS);
const INTERNAL_APPROVAL_VIAS: ReadonlySet<string> = new Set(['router', 'timeout', 'advisory']);
const NON_OWNER_ACTORS: ReadonlySet<string> = new Set(['router', 'auto', 'service', 'runner', 'system']);

function invalidInput(message: string, details: Readonly<Record<string, unknown>> = {}): ConsolidationError {
  return new ConsolidationError('INVALID_INPUT', message, details);
}

function requireNonEmptyString(raw: unknown, field: string): string {
  if (typeof raw !== 'string' || raw.trim() === '') {
    throw invalidInput(`${field} must be a non-empty string`, { field, value: raw });
  }
  return raw;
}

function requireDigest(raw: unknown, field = 'digest'): string {
  if (typeof raw !== 'string' || !SHA256_HEX_RE.test(raw)) {
    throw invalidInput(`${field} must be a 64-character lowercase hex sha-256 digest`, { field, value: raw });
  }
  return raw;
}

function isSubmissionStatus(value: unknown): value is SubmissionStatus {
  return typeof value === 'string' && (SUBMISSION_STATUSES as readonly string[]).includes(value);
}

// ------------------------------------------------------------------------------------------------
// Epoch ms <-> ISO-8601 storage boundary
// ------------------------------------------------------------------------------------------------

export function epochMsToIso(ms: number, field = 'at'): string {
  if (typeof ms !== 'number' || !Number.isFinite(ms) || Math.trunc(ms) !== ms || Math.abs(ms) > MAX_DATE_MS) {
    throw invalidInput(`${field} must be a finite integer epoch millisecond`, { field, value: ms });
  }
  return new Date(ms).toISOString();
}

export function isoToEpochMs(iso: string, field = 'at'): number {
  if (typeof iso !== 'string' || iso.trim() === '') {
    throw invalidInput(`${field} must be an ISO-8601 timestamp string`, { field, value: iso });
  }
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) {
    throw invalidInput(`${field} is not a valid ISO-8601 timestamp`, { field, value: iso });
  }
  return ms;
}

// ------------------------------------------------------------------------------------------------
// Unified SQLite runner supporting both raw `DatabaseSync` and `Db` wrapper
// ------------------------------------------------------------------------------------------------

interface SqlRunner {
  get<T>(sql: string, ...params: SQLInputValue[]): T | undefined;
  all<T>(sql: string, ...params: SQLInputValue[]): T[];
  run(sql: string, ...params: SQLInputValue[]): void;
  savepoint<T>(fn: () => T): T;
}

function isDatabaseSync(db: ConsolidationDb): db is DatabaseSync {
  return 'prepare' in db && typeof (db as Partial<DatabaseSync>).prepare === 'function';
}

function createSqlRunner(db: ConsolidationDb): SqlRunner {
  if (isDatabaseSync(db)) {
    const raw = db;
    let spSeq = 0;
    return {
      get<T>(sql: string, ...params: SQLInputValue[]): T | undefined {
        return raw.prepare(sql).get(...params) as T | undefined;
      },
      all<T>(sql: string, ...params: SQLInputValue[]): T[] {
        return raw.prepare(sql).all(...params) as T[];
      },
      run(sql: string, ...params: SQLInputValue[]): void {
        raw.prepare(sql).run(...params);
      },
      savepoint<T>(fn: () => T): T {
        if (!raw.isTransaction) {
          raw.exec('BEGIN IMMEDIATE');
          try {
            const result = fn();
            raw.exec('COMMIT');
            return result;
          } catch (err) {
            if (raw.isTransaction) raw.exec('ROLLBACK');
            throw err;
          }
        }
        spSeq += 1;
        const name = `tycho_consolidation_sp_${spSeq}`;
        raw.exec(`SAVEPOINT ${name}`);
        try {
          const result = fn();
          raw.exec(`RELEASE SAVEPOINT ${name}`);
          return result;
        } catch (err) {
          if (raw.isTransaction) {
            raw.exec(`ROLLBACK TO SAVEPOINT ${name}`);
            raw.exec(`RELEASE SAVEPOINT ${name}`);
          }
          throw err;
        }
      },
    };
  }
  const wrapped = db;
  return {
    get: <T>(sql: string, ...params: SQLInputValue[]): T | undefined => wrapped.get<T>(sql, ...params),
    all: <T>(sql: string, ...params: SQLInputValue[]): T[] => wrapped.all<T>(sql, ...params),
    run: (sql: string, ...params: SQLInputValue[]): void => {
      wrapped.run(sql, ...params);
    },
    savepoint: <T>(fn: () => T): T => wrapped.savepoint(fn),
  };
}

// ------------------------------------------------------------------------------------------------
// SQLite ConsolidationStore
// ------------------------------------------------------------------------------------------------

interface CursorRow {
  cursor: string;
}

interface AttemptRow {
  vault_id: string;
  digest: string;
  target_path: string;
  kind: string;
  status: string;
  at: string;
}

interface WikiCommitShaRow {
  commit_sha: string;
}

interface WikiRevertRow {
  vault_id?: string;
  commit_sha: string;
  at: string;
  operation_key?: string;
}

interface SettingValueRow {
  value_json: string;
}

function parseExplicitRevertedSetting(rawJson: string, expectedDigest: string): RevertedDigestRecord | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson);
  } catch {
    throw invalidInput('corrupted reverted digest record in setting', { field: 'value_json' });
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw invalidInput('corrupted reverted digest record in setting', { field: 'value_json' });
  }
  const obj = parsed as Record<string, unknown>;
  const digest = requireDigest(obj.digest, 'setting.digest');
  if (digest !== expectedDigest) {
    throw invalidInput('reverted digest record key mismatch', { field: 'digest' });
  }
  const revertCommitSha = requireNonEmptyString(obj.revertCommitSha, 'setting.revertCommitSha');
  const at = typeof obj.at === 'string'
    ? isoToEpochMs(obj.at, 'setting.at')
    : typeof obj.at === 'number'
      ? isoToEpochMs(epochMsToIso(obj.at, 'setting.at'), 'setting.at')
      : (() => {
          throw invalidInput('corrupted reverted digest timestamp in setting', { field: 'at' });
        })();
  return { digest, revertCommitSha, at };
}

function findWikiCommitRevert(sql: SqlRunner, digest: string): RevertedDigestRecord | null {
  // Fast indexed path: reconcile against vaults where this digest has a recorded attempt.
  const attemptVaults = sql.all<{ vault_id: string }>(
    'SELECT DISTINCT vault_id FROM consolidation_attempt WHERE digest = ?',
    digest,
  );
  let best: RevertedDigestRecord | null = null;
  for (const { vault_id: vaultId } of attemptVaults) {
    const opKey = consolidationOperationKey(vaultId, digest);
    const row = sql.get<WikiRevertRow>(
      `SELECT r.commit_sha, r.at
         FROM wiki_commit AS c
         JOIN wiki_commit AS r
           ON r.vault_id = c.vault_id AND r.reverts_sha = c.commit_sha
        WHERE c.vault_id = ? AND c.operation_key = ?
        ORDER BY r.at DESC, r.commit_sha DESC
        LIMIT 1`,
      vaultId,
      opKey,
    );
    if (!row) continue;
    const at = isoToEpochMs(row.at, 'wiki_commit.at');
    if (best === null || at > best.at || (at === best.at && row.commit_sha > best.revertCommitSha)) {
      best = { digest, revertCommitSha: row.commit_sha, at };
    }
  }
  if (best !== null) return best;

  // Crash-recovery / direct-revert path: detect a `wiki_commit` revert pointing to a
  // consolidation commit even when no `consolidation_attempt` row was written for that vault.
  const revertedConsolidations = sql.all<WikiRevertRow>(
    `SELECT r.vault_id, r.commit_sha, r.at, c.operation_key
       FROM wiki_commit AS r
       JOIN wiki_commit AS c
         ON c.vault_id = r.vault_id AND c.commit_sha = r.reverts_sha
      WHERE r.reverts_sha IS NOT NULL
        AND c.operation_key LIKE 'consolidate:%'
      ORDER BY r.at DESC, r.commit_sha DESC`,
  );
  for (const row of revertedConsolidations) {
    if (typeof row.vault_id !== 'string' || typeof row.operation_key !== 'string') continue;
    if (consolidationOperationKey(row.vault_id, digest) !== row.operation_key) continue;
    const at = isoToEpochMs(row.at, 'wiki_commit.at');
    return { digest, revertCommitSha: row.commit_sha, at };
  }
  return null;
}

export function createLedgerConsolidationStore(db: ConsolidationDb): ConsolidationStore {
  const sql = createSqlRunner(db);

  return {
    getCursor(agentId: string, vaultId: string): string | null {
      const agentKey = requireNonEmptyString(agentId, 'agentId');
      const vault = requireNonEmptyString(vaultId, 'vaultId');
      const row = sql.get<CursorRow>(
        'SELECT cursor FROM consolidation_cursor WHERE agent_key = ? AND vault_id = ?',
        agentKey,
        vault,
      );
      return row?.cursor ?? null;
    },

    setCursor(agentId: string, vaultId: string, cursor: string): void {
      const agentKey = requireNonEmptyString(agentId, 'agentId');
      const vault = requireNonEmptyString(vaultId, 'vaultId');
      const next = requireNonEmptyString(cursor, 'cursor');
      sql.savepoint(() => {
        sql.run(
          `INSERT INTO consolidation_cursor (agent_key, vault_id, cursor)
           VALUES (?, ?, ?)
           ON CONFLICT (agent_key, vault_id) DO UPDATE SET cursor = excluded.cursor`,
          agentKey,
          vault,
          next,
        );
      });
    },

    findSubmission(vaultId: string, digest: string): SubmissionRecord | null {
      const vault = requireNonEmptyString(vaultId, 'vaultId');
      const normalizedDigest = requireDigest(digest, 'digest');
      const row = sql.get<AttemptRow>(
        `SELECT vault_id, digest, target_path, kind, status, at
           FROM consolidation_attempt
          WHERE vault_id = ? AND digest = ?`,
        vault,
        normalizedDigest,
      );
      if (!row) return null;
      if (!isCandidateKind(row.kind)) {
        throw invalidInput('corrupted candidate kind in consolidation_attempt', { field: 'kind', value: row.kind });
      }
      if (!isSubmissionStatus(row.status)) {
        throw invalidInput('corrupted submission status in consolidation_attempt', { field: 'status', value: row.status });
      }
      const operationKey = consolidationOperationKey(vault, normalizedDigest);
      const wikiRow = row.status === 'committed'
        ? sql.get<WikiCommitShaRow>(
            'SELECT commit_sha FROM wiki_commit WHERE vault_id = ? AND operation_key = ? LIMIT 1',
            vault,
            operationKey,
          )
        : undefined;
      return {
        vaultId: row.vault_id,
        digest: row.digest,
        operationKey,
        targetPath: row.target_path,
        kind: row.kind,
        status: row.status,
        commitSha: wikiRow?.commit_sha ?? null,
        at: isoToEpochMs(row.at, 'consolidation_attempt.at'),
      };
    },

    putSubmission(record: SubmissionRecord): void {
      if (!record || typeof record !== 'object') {
        throw invalidInput('putSubmission requires a submission record', { field: 'record' });
      }
      const vaultId = requireNonEmptyString(record.vaultId, 'vaultId');
      const digest = requireDigest(record.digest, 'digest');
      const expectedOpKey = consolidationOperationKey(vaultId, digest);
      if (record.operationKey !== expectedOpKey) {
        throw invalidInput('operationKey does not match (vaultId, digest)', {
          field: 'operationKey',
          expected: expectedOpKey,
          actual: record.operationKey,
        });
      }
      const targetPath = normalizeTargetPath(record.targetPath);
      if (!isCandidateKind(record.kind)) {
        throw invalidInput('unknown candidate kind', { field: 'kind', value: record.kind });
      }
      if (!isSubmissionStatus(record.status)) {
        throw invalidInput('unknown submission status', { field: 'status', value: record.status });
      }
      const atIso = epochMsToIso(record.at, 'at');
      sql.savepoint(() => {
        sql.run(
          `INSERT INTO consolidation_attempt (vault_id, digest, target_path, kind, status, at)
           VALUES (?, ?, ?, ?, ?, ?)
           ON CONFLICT (vault_id, digest) DO UPDATE SET
             target_path = excluded.target_path,
             kind = excluded.kind,
             status = excluded.status,
             at = excluded.at`,
          vaultId,
          digest,
          targetPath,
          record.kind,
          record.status,
          atIso,
        );
      });
    },

    findRevertedDigest(digest: string): RevertedDigestRecord | null {
      const normalizedDigest = requireDigest(digest, 'digest');
      const fromWiki = findWikiCommitRevert(sql, normalizedDigest);
      const settingRow = sql.get<SettingValueRow>(
        'SELECT value_json FROM setting WHERE key = ?',
        `${REVERTED_DIGEST_SETTING_PREFIX}${normalizedDigest}`,
      );
      const fromSetting = settingRow
        ? parseExplicitRevertedSetting(settingRow.value_json, normalizedDigest)
        : null;

      if (fromWiki === null) return fromSetting;
      if (fromSetting === null) return fromWiki;
      // Prefer the newer revert instant; tie-break in favor of the authoritative Git audit row.
      return fromSetting.at > fromWiki.at ? fromSetting : fromWiki;
    },

    putRevertedDigest(record: RevertedDigestRecord): void {
      if (!record || typeof record !== 'object') {
        throw invalidInput('putRevertedDigest requires a reverted digest record', { field: 'record' });
      }
      const digest = requireDigest(record.digest, 'digest');
      const revertCommitSha = requireNonEmptyString(record.revertCommitSha, 'revertCommitSha');
      const atIso = epochMsToIso(record.at, 'at');
      const key = `${REVERTED_DIGEST_SETTING_PREFIX}${digest}`;
      const valueJson = JSON.stringify({ digest, revertCommitSha, at: atIso });
      sql.savepoint(() => {
        sql.run(
          `INSERT INTO setting (id, created_at, key, value_json)
           VALUES (?, ?, ?, ?)
           ON CONFLICT (key) DO UPDATE SET
             created_at = excluded.created_at,
             value_json = excluded.value_json`,
          ulid(),
          atIso,
          key,
          valueJson,
        );
      });
    },
  };
}

// ------------------------------------------------------------------------------------------------
// SQLite ConsolidationSourceReader
// ------------------------------------------------------------------------------------------------

export type LedgerSourceKind = 'approval' | 'message' | 'run';

export interface LedgerAgentScope {
  readonly projectId: string;
  readonly leadId: string | null;
  readonly scopeKey: string;
}

interface LedgerSourceItemBase {
  readonly sourceKind: LedgerSourceKind;
  readonly sourceRef: SourceRef;
  readonly evidenceRef: EvidenceRef;
  readonly at: number;
  readonly atIso: string;
  readonly revision: number;
  readonly projectId: string;
  readonly leadId: string | null;
  readonly taskId: string | null;
  readonly corroboratingEvidence: readonly EvidenceRef[];
  readonly ownerConfirmationRef: OwnerConfirmationRef | null;
}

export interface LedgerRunSourceItem extends LedgerSourceItemBase {
  readonly sourceKind: 'run';
  readonly taskId: string;
  readonly taskRevision: number;
  readonly taskTitle: string;
  readonly exitKind: string | null;
  readonly summary: string | null;
  readonly report: RunReport | null;
  readonly reportChangeId: string | null;
}

export interface LedgerApprovalSourceItem extends LedgerSourceItemBase {
  readonly sourceKind: 'approval';
  readonly runId: string | null;
  readonly taskRevision: number;
  readonly answerRevision: number;
  readonly isCorrection: boolean;
  readonly title: string | null;
  readonly questions: readonly string[];
  readonly answers: readonly string[];
  readonly priorAnswers: readonly string[] | null;
  readonly answeredBy: string | null;
  readonly answeredVia: string | null;
  readonly reviewedBy: string | null;
  readonly reviewedAt: string | null;
  readonly originEventId: string | null;
  readonly linkedExternalEvidence: EvidenceRef | null;
}

export interface LedgerMessageSourceItem extends LedgerSourceItemBase {
  readonly sourceKind: 'message';
  readonly segmentId: string | null;
  readonly channel: string;
  readonly direction: 'in' | 'out';
  readonly actor: string | null;
  readonly text: string;
}

export type LedgerSourceItem =
  | LedgerRunSourceItem
  | LedgerApprovalSourceItem
  | LedgerMessageSourceItem;

export interface LedgerSourcePage {
  readonly scope: LedgerAgentScope | null;
  readonly items: readonly LedgerSourceItem[];
  readonly nextCursor: string | null;
}

export interface LedgerDistillDraft {
  readonly targetPath: string;
  readonly kind: CandidateKind;
  readonly claim: string;
  readonly body: string;
  // Ledger source refs supporting this candidate; the reader resolves each ref against SQLite and
  // freezes its authoritative `origin` rather than trusting any caller-supplied origin.
  readonly evidenceRefs: readonly SourceRef[];
  readonly ownerConfirmationRef?: SourceRef | null;
  readonly ownerOverrideRef?: SourceRef | null;
}

export interface LedgerDistillContext {
  readonly request: ConsolidationReadRequest;
  readonly scope: LedgerAgentScope;
  readonly roomPath: string;
  readonly items: readonly LedgerSourceItem[];
}

export type LedgerDistiller = (
  context: LedgerDistillContext,
) => Promise<readonly LedgerDistillDraft[]> | readonly LedgerDistillDraft[];

export interface LedgerConsolidationSourceReaderOptions {
  readonly distill?: LedgerDistiller;
  readonly targetPathFor?: (item: LedgerSourceItem, roomPath: string) => string;
}

export interface LedgerConsolidationSourceReader extends ConsolidationSourceReader {
  readSourcePage(request: ConsolidationReadRequest): LedgerSourcePage;
  resolveOwnerConfirmationForTask(
    projectId: string,
    taskId: string,
    at: number,
    leadId?: string | null,
  ): OwnerConfirmationRef | null;
}

interface CursorPayload {
  readonly v: 1;
  readonly scope: string;
  readonly at: string;
  readonly rev: number;
  readonly kind: LedgerSourceKind;
  readonly id: string;
}

interface CursorPosition {
  readonly atIso: string;
  readonly revision: number;
  readonly sourceKind: LedgerSourceKind;
  readonly sourceId: string;
}

function encodeCursor(scopeKey: string, pos: CursorPosition): string {
  const payload: CursorPayload = {
    v: 1,
    scope: scopeKey,
    at: pos.atIso,
    rev: pos.revision,
    kind: pos.sourceKind,
    id: pos.sourceId,
  };
  return Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
}

function decodeCursor(raw: string, expectedScopeKey: string | null): CursorPosition {
  if (!/^[\w-]{1,512}$/.test(raw)) {
    throw invalidInput('malformed consolidation cursor', { field: 'cursor' });
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8'));
  } catch {
    throw invalidInput('malformed consolidation cursor', { field: 'cursor' });
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw invalidInput('malformed consolidation cursor', { field: 'cursor' });
  }
  const obj = parsed as Record<string, unknown>;
  if (obj.v !== 1 || typeof obj.scope !== 'string' || obj.scope.trim() === '') {
    throw invalidInput('unsupported consolidation cursor version or scope', { field: 'cursor' });
  }
  if (expectedScopeKey !== null && obj.scope !== expectedScopeKey) {
    throw invalidInput('consolidation cursor belongs to a different agent scope', {
      field: 'cursor',
      expectedScope: expectedScopeKey,
      cursorScope: obj.scope,
    });
  }
  if (typeof obj.at !== 'string') {
    throw invalidInput('consolidation cursor missing timestamp', { field: 'cursor' });
  }
  const atIso = epochMsToIso(isoToEpochMs(obj.at, 'cursor.at'), 'cursor.at');
  if (typeof obj.rev !== 'number' || !Number.isInteger(obj.rev) || obj.rev < 0) {
    throw invalidInput('consolidation cursor carries invalid revision', { field: 'cursor' });
  }
  if (obj.kind !== 'approval' && obj.kind !== 'message' && obj.kind !== 'run') {
    throw invalidInput('consolidation cursor carries invalid source kind', { field: 'cursor' });
  }
  const sourceId = requireNonEmptyString(obj.id, 'cursor.id');
  return { atIso, revision: obj.rev, sourceKind: obj.kind, sourceId };
}

function resolveAgentScope(sql: SqlRunner, agentId: string): LedgerAgentScope | null {
  if (agentId.startsWith('project:')) {
    const rest = agentId.slice('project:'.length);
    const leadIdx = rest.indexOf(':lead:');
    if (leadIdx >= 0) {
      const projectId = rest.slice(0, leadIdx);
      const leadId = rest.slice(leadIdx + ':lead:'.length);
      if (!projectId || !leadId) {
        throw invalidInput('invalid project/lead agentId format', { field: 'agentId', value: agentId });
      }
      const lead = sql.get<{ id: string }>(
        'SELECT id FROM project_lead WHERE id = ? AND project_id = ?',
        leadId,
        projectId,
      );
      if (!lead) return null;
      return { projectId, leadId, scopeKey: `project:${projectId}:lead:${leadId}` };
    }
    if (!rest) {
      throw invalidInput('invalid project agentId format', { field: 'agentId', value: agentId });
    }
    const project = sql.get<{ id: string }>('SELECT id FROM project WHERE id = ?', rest);
    if (!project) return null;
    return { projectId: rest, leadId: null, scopeKey: `project:${rest}` };
  }

  if (agentId.startsWith('lead:')) {
    const leadId = agentId.slice('lead:'.length);
    if (!leadId) {
      throw invalidInput('invalid lead agentId format', { field: 'agentId', value: agentId });
    }
    const lead = sql.get<{ project_id: string }>('SELECT project_id FROM project_lead WHERE id = ?', leadId);
    if (!lead) return null;
    return { projectId: lead.project_id, leadId, scopeKey: `project:${lead.project_id}:lead:${leadId}` };
  }

  // Bare id fallback: check project first, then domain lead.
  const project = sql.get<{ id: string }>('SELECT id FROM project WHERE id = ?', agentId);
  if (project) return { projectId: agentId, leadId: null, scopeKey: `project:${agentId}` };
  const lead = sql.get<{ project_id: string }>('SELECT project_id FROM project_lead WHERE id = ?', agentId);
  if (lead) return { projectId: lead.project_id, leadId: agentId, scopeKey: `project:${lead.project_id}:lead:${agentId}` };
  return null;
}

type ThreadFilter =
  | { readonly kind: 'task'; readonly taskId: string; readonly threadKeys: readonly string[] }
  | { readonly kind: 'segment'; readonly segmentId: string; readonly threadKeys: readonly string[] }
  | { readonly kind: 'event_thread'; readonly threadKeys: readonly string[] };

function resolveThreadFilter(sql: SqlRunner, scope: LedgerAgentScope, threadId: string): ThreadFilter {
  if (threadId.startsWith('task:')) {
    const taskId = threadId.slice('task:'.length);
    if (!taskId) throw invalidInput('invalid task threadId', { field: 'threadId', value: threadId });
    return { kind: 'task', taskId, threadKeys: [taskId, threadId] };
  }
  if (threadId.startsWith('segment:')) {
    const segmentId = threadId.slice('segment:'.length);
    if (!segmentId) throw invalidInput('invalid segment threadId', { field: 'threadId', value: threadId });
    return { kind: 'segment', segmentId, threadKeys: [segmentId, threadId] };
  }
  const task = sql.get<{ id: string }>(
    `SELECT id FROM task
      WHERE id = ? AND project_id = ?
        AND ((? IS NULL AND lead_id IS NULL) OR lead_id = ?)`,
    threadId,
    scope.projectId,
    scope.leadId,
    scope.leadId,
  );
  if (task) return { kind: 'task', taskId: threadId, threadKeys: [threadId, `task:${threadId}`] };
  const segment = sql.get<{ id: string }>(
    `SELECT id FROM router_segment
      WHERE id = ? AND project_id = ?
        AND ((? IS NULL AND lead_id IS NULL) OR lead_id = ?)`,
    threadId,
    scope.projectId,
    scope.leadId,
    scope.leadId,
  );
  if (segment) return { kind: 'segment', segmentId: threadId, threadKeys: [threadId, `segment:${threadId}`] };
  return { kind: 'event_thread', threadKeys: [threadId] };
}

// The same event may point to a message more than once. Membership predicates keep one
// candidate per ledger primary key before the global keyset limit is applied.
function sourceThreadPredicates(filter: ThreadFilter | null) {
  if (!filter) return { run: '', approval: '', message: '' };
  const eventApproval = 'a.origin_event_id IN (SELECT id FROM thread_events)';
  const eventMessage = 'm.id IN (SELECT message_id FROM thread_events)';
  if (filter.kind === 'event_thread') {
    return {
      run: "AND (r.task_id IN thread_keys OR ('task:' || r.task_id) IN thread_keys)",
      approval: `AND ${eventApproval}`,
      message: `AND ${eventMessage}`,
    };
  }
  const byTask = filter.kind === 'task' ? '= s.thread_id' : 'IN segment_tasks';
  const messageThread = filter.kind === 'task' ? 'm.task_id' : 'm.segment_id';
  return {
    run: `AND r.task_id ${byTask}`,
    approval: `AND (a.task_id ${byTask} OR ${eventApproval})`,
    message: `AND (${messageThread} = s.thread_id OR ${eventMessage})`,
  };
}

function comparePositions(left: CursorPosition, right: CursorPosition): number {
  if (left.atIso !== right.atIso) return left.atIso < right.atIso ? -1 : 1;
  if (left.revision !== right.revision) return left.revision - right.revision;
  if (left.sourceKind !== right.sourceKind) return left.sourceKind < right.sourceKind ? -1 : 1;
  return left.sourceId < right.sourceId ? -1 : left.sourceId > right.sourceId ? 1 : 0;
}

// SQLite can compare the ledger writer's four-digit UTC timestamps as text.
// Imported timestamps still go through the original millisecond conversion.
function isLedgerIso(column: string): string {
  return `(length(${column}) = 24 AND ${column} GLOB '[0-9]*'
    AND strftime('%Y-%m-%dT%H:%M:%fZ', ${column}, '+0 seconds') IS ${column})`;
}

function ledgerIsoUpper(iso: string): string {
  if (iso.startsWith('+')) return '9999-12-31T23:59:59.999Z';
  if (iso.startsWith('-')) return '';
  return iso;
}

function mayPrecedeCutoff(column: string): string {
  return `(${column} <= ? OR NOT ${isLedgerIso(column)})`;
}

function readSourcePositions(
  sql: SqlRunner,
  scope: LedgerAgentScope,
  filter: ThreadFilter | null,
  cursor: CursorPosition | null,
  cutoffIso: string,
  limit: number,
): CursorPosition[] {
  const thread = sourceThreadPredicates(filter);
  const threadId = filter?.kind === 'segment' ? filter.segmentId : filter?.kind === 'task' ? filter.taskId : null;
  const after = cursor ? 'AND (atIso, revision, sourceKind, sourceId) > (?, ?, ?, ?)' : '';
  const lowerBound = cursor ? [cursor.atIso, cursor.revision, cursor.sourceKind, cursor.sourceId] : [];
  // Ledger writers use UTC ISO milliseconds. Only narrow ordering columns participate in
  // the compound sort; receipt, snapshot, report and message bodies stay in the ledger.
  const scopedKeys = `WITH scope(project_id, lead_id, thread_id) AS (VALUES (?, ?, ?)),
          thread_keys(key) AS (SELECT value FROM json_each(?)),
          thread_events AS (SELECT id, message_id FROM accepted_event WHERE thread_key IN thread_keys),
          segment_tasks AS (
            SELECT m.task_id FROM scope s JOIN message m
              ON m.project_id = s.project_id AND m.lead_id IS s.lead_id
             WHERE m.segment_id = s.thread_id AND m.task_id IS NOT NULL
          ),
          raw(stamp, reviewed, rev, sourceKind, sourceId) AS (
            SELECT r.ended_at, NULL, r.task_revision, 'run', r.id
              FROM scope s JOIN task t ON t.project_id = s.project_id AND t.lead_id IS s.lead_id
              JOIN run r ON r.task_id = t.id
             WHERE r.state = 'ended' AND r.ended_at IS NOT NULL ${thread.run}
            UNION ALL
            SELECT COALESCE(a.decided_at, a.reviewed_at, a.created_at), a.reviewed_at,
                   a.answer_revision, 'approval', a.id
              FROM approval a LEFT JOIN task t ON t.id = a.task_id
              JOIN scope s ON COALESCE(a.project_id, t.project_id) = s.project_id
                          AND COALESCE(a.lead_id, t.lead_id) IS s.lead_id
             WHERE a.state = 'answered' AND a.answers_json IS NOT NULL ${thread.approval}
            UNION ALL
            SELECT m.at, NULL, 0, 'message', m.id
              FROM scope s JOIN message m ON m.project_id = s.project_id AND m.lead_id IS s.lead_id
             WHERE ((m.direction = 'in' AND COALESCE(m.state, '') != 'ignored')
                 OR (m.direction = 'out' AND m.final = 1)) ${thread.message}
          ),
          positions AS (
            SELECT *, COALESCE(MAX(stamp, reviewed), stamp) AS atIso,
                   CASE WHEN typeof(rev) = 'integer' AND rev >= 0 THEN rev ELSE 0 END AS revision,
                   (${isLedgerIso('stamp')} AND (reviewed IS NULL OR ${isLedgerIso('reviewed')})
                    AND sourceId NOT GLOB '*[^ -~]*') AS nativeOrder
              FROM raw
          )`;
  const scopeParams = [scope.projectId, scope.leadId, threadId, JSON.stringify(filter?.threadKeys ?? [])];
  const batchSize = Math.min(limit + 1, Number.MAX_SAFE_INTEGER);
  let page = sql.all<CursorPosition>(
    `${scopedKeys} SELECT atIso, revision, sourceKind, sourceId FROM positions
      WHERE nativeOrder AND atIso <= ? ${after}
      ORDER BY atIso, revision, sourceKind, sourceId LIMIT ?`,
    ...scopeParams, ledgerIsoUpper(cutoffIso), ...lowerBound, batchSize,
  );

  // An imported ledger can carry offsets, extended years or non-ASCII identifiers.
  // SQLite's text order on those originals is not the public UTC/UTF-16 cursor order.
  // Merge only narrow legacy keys in bounded batches, using their original conversion.
  type LegacyKey = Omit<CursorPosition, 'atIso'> & { stamp: string; reviewed: string | null };
  const cutoffMs = isoToEpochMs(cutoffIso);
  let scanned: LegacyKey | undefined;
  for (;;) {
    const seek = scanned ? 'AND (sourceKind, sourceId) > (?, ?)' : '';
    const bound = scanned ? [scanned.sourceKind, scanned.sourceId] : [];
    const legacy: LegacyKey[] = sql.all<LegacyKey>(
      `${scopedKeys} SELECT stamp, reviewed, revision, sourceKind, sourceId FROM positions
        WHERE NOT nativeOrder ${seek} ORDER BY sourceKind, sourceId LIMIT ?`,
      ...scopeParams, ...bound, batchSize,
    );
    if (legacy.length === 0) break;
    for (const row of legacy) {
      const instant = Math.max(isoToEpochMs(row.stamp), isoToEpochMs(row.reviewed ?? row.stamp));
      if (instant > cutoffMs) continue;
      const position = { atIso: epochMsToIso(instant), revision: row.revision, sourceKind: row.sourceKind, sourceId: row.sourceId };
      if (!cursor || comparePositions(position, cursor) > 0) page.push(position);
    }
    page = page.sort(comparePositions).slice(0, batchSize);
    if (legacy.length < batchSize) break;
    scanned = legacy.at(-1);
  }
  return page;
}

function parseJsonObject(raw: string | null): Record<string, unknown> | null {
  if (raw === null) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

function parseJsonArray(raw: string | null): unknown[] | null {
  if (raw === null) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function dedupeEvidence(entries: readonly EvidenceRef[]): EvidenceRef[] {
  const byKey = new Map<string, EvidenceRef>();
  for (const entry of entries) {
    const key = sourceRefKey(entry);
    const existing = byKey.get(key);
    if (existing === undefined) {
      byKey.set(key, entry);
    } else if (existing.origin !== entry.origin) {
      byKey.set(key, { ...existing, origin: mergeOrigins([existing.origin, entry.origin]) });
    }
  }
  return [...byKey.values()].sort((left, right) => sourceRefKey(left).localeCompare(sourceRefKey(right)));
}

function firstNonEmptyLine(text: string, maxLen = 200): string {
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (trimmed !== '') return trimmed.slice(0, maxLen);
  }
  return text.trim().slice(0, maxLen);
}

function safePathSegment(id: string): string {
  const cleaned = id.normalize('NFC').replace(/[^A-Za-z0-9._-]/g, '_');
  if (cleaned === '' || cleaned === '.' || cleaned === '..') return 'item';
  return cleaned;
}

// ------------------------------------------------------------------------------------------------
// Raw row queries & authoritative provenance resolution
// ------------------------------------------------------------------------------------------------

interface RawRunRow {
  id: string;
  task_id: string;
  task_revision: number;
  state: string;
  exit_kind: string | null;
  ended_at: string;
  receipt_json: string | null;
  project_id: string;
  lead_id: string | null;
  task_title: string;
}

interface RawApprovalRow {
  id: string;
  created_at: string;
  task_id: string | null;
  eff_project_id: string;
  eff_lead_id: string | null;
  title: string | null;
  run_id: string | null;
  task_revision: number;
  questions_json: string;
  state: string;
  mode: string;
  answers_json: string;
  answered_by: string | null;
  answered_via: string | null;
  decided_at: string | null;
  prior_answers_json: string | null;
  prior_answered_by: string | null;
  prior_answered_via: string | null;
  reviewed_at: string | null;
  reviewed_by: string | null;
  origin_event_id: string | null;
  answer_revision: number;
  origin_event_origin: string | null;
  origin_event_message_id: string | null;
  origin_event_thread_key: string | null;
}

interface RawMessageRow {
  id: string;
  created_at: string;
  channel: string;
  external_id: string;
  thread: string | null;
  direction: 'in' | 'out';
  actor: string | null;
  text: string;
  state: string | null;
  final: number;
  at: string;
  project_id: string;
  segment_id: string | null;
  task_id: string | null;
  lead_id: string | null;
  reply_to_external_id: string | null;
}

interface TriggerFireOriginRow {
  trigger_id: string | null;
  source_id: string | null;
}

interface RawReportChangeRow extends ChangeRow {
  id: string;
}

const RAW_RUN_SELECT = `SELECT r.id, r.task_id, r.task_revision, r.state, r.exit_kind, r.ended_at,
  r.receipt_json, t.project_id, t.lead_id, t.title AS task_title
FROM run AS r
JOIN task AS t ON t.id = r.task_id`;

const RAW_APPROVAL_SELECT = `SELECT
  a.id, a.created_at, a.task_id,
  COALESCE(a.project_id, t.project_id) AS eff_project_id,
  COALESCE(a.lead_id, t.lead_id) AS eff_lead_id,
  a.title, a.run_id, a.task_revision, a.questions_json, a.state, a.mode,
  a.answers_json, a.answered_by, a.answered_via, a.decided_at,
  a.prior_answers_json, a.prior_answered_by, a.prior_answered_via,
  a.reviewed_at, a.reviewed_by, a.origin_event_id, a.answer_revision,
  ae.origin AS origin_event_origin,
  ae.message_id AS origin_event_message_id,
  ae.thread_key AS origin_event_thread_key
FROM approval AS a
LEFT JOIN task AS t ON t.id = a.task_id
LEFT JOIN accepted_event AS ae ON ae.id = a.origin_event_id`;

const RAW_MESSAGE_SELECT = `SELECT id, created_at, channel, external_id, thread, direction, actor, text, state, final,
  at, project_id, segment_id, task_id, lead_id, reply_to_external_id
FROM message`;

function readMessageOrigin(sql: SqlRunner, row: RawMessageRow, visited: Set<string> = new Set()): Origin {
  const origins: Origin[] = [];

  const events = sql.all<{ origin: string }>(
    'SELECT origin FROM accepted_event WHERE message_id = ?',
    row.id,
  );
  for (const event of events) {
    if (isOrigin(event.origin)) origins.push(event.origin);
  }

  const fires = sql.all<TriggerFireOriginRow>(
    'SELECT trigger_id, source_id FROM trigger_fire WHERE message_id = ?',
    row.id,
  );
  for (const fire of fires) {
    if (fire.source_id !== null) origins.push('external');
    else if (fire.trigger_id !== null) origins.push('internal');
  }

  // Router outbound replies are agent output, never owner originals. External taint from the
  // parent inbound message or an accepted event is inherited and never washed.
  if (row.direction === 'out') {
    if (!visited.has(row.id)) {
      visited.add(row.id);
      if (row.external_id.startsWith('reply:')) {
        const parentId = row.external_id.slice('reply:'.length);
        const parent = sql.get<RawMessageRow>(`${RAW_MESSAGE_SELECT} WHERE id = ?`, parentId);
        if (parent && parent.direction === 'in' && readMessageOrigin(sql, parent, visited) === 'external') {
          origins.push('external');
        }
      }
      if (row.reply_to_external_id !== null) {
        const quoted = sql.get<RawMessageRow>(
          `${RAW_MESSAGE_SELECT} WHERE channel = ? AND external_id = ?`,
          row.channel,
          row.reply_to_external_id,
        );
        if (quoted && quoted.direction === 'in' && readMessageOrigin(sql, quoted, visited) === 'external') {
          origins.push('external');
        }
      }
    }
    return origins.includes('external') ? 'external' : 'internal';
  }

  // Inbound message channel classification.
  if (OWNER_CHANNEL_SET.has(row.channel)) {
    origins.push('owner');
  } else if (row.channel === 'internal') {
    origins.push('internal');
  } else if (row.channel === TRIGGER_CHANNEL) {
    if (fires.length === 0) {
      origins.push(row.actor === null || row.actor.startsWith('inbound:') ? 'external' : 'internal');
    }
  } else if (row.channel === PROJECT_MESSAGE_CHANNEL) {
    // Another project's Router wrote this text: external taint propagates, while non-external
    // cross-project relays stay `internal` (never treated as the owner's own words).
    const meta = projectMessageMetaOf(row.text);
    origins.push(meta === null || meta.origin === 'external' ? 'external' : 'internal');
  } else {
    // Fail closed on unrecognized channels.
    origins.push('external');
  }

  return mergeOrigins(origins);
}

function readMessageDisplayText(row: RawMessageRow): string {
  if (row.channel === PROJECT_MESSAGE_CHANNEL) {
    const meta = projectMessageMetaOf(row.text);
    if (meta !== null) {
      return splitMessageMeta(row.text).body.trim();
    }
  }
  return row.text.trim();
}

function readRunSnapshotExternalTaint(sql: SqlRunner, snapshotJson: string): boolean {
  const snapshot = parseJsonObject(snapshotJson);
  if (snapshot === null) return false;

  const directOrigins = [
    snapshot.origin,
    snapshot.event_origin,
    snapshot.eventOrigin,
    parseJsonObject(typeof snapshot.event === 'string' ? snapshot.event : null)?.origin,
    snapshot.event !== null && typeof snapshot.event === 'object' && !Array.isArray(snapshot.event)
      ? (snapshot.event as Record<string, unknown>).origin
      : undefined,
  ];
  if (directOrigins.some((candidate) => candidate === 'external')) return true;

  const eventIds = [
    snapshot.origin_event_id,
    snapshot.originEventId,
    snapshot.event_id,
    snapshot.eventId,
    snapshot.event !== null && typeof snapshot.event === 'object' && !Array.isArray(snapshot.event)
      ? (snapshot.event as Record<string, unknown>).id
      : undefined,
  ];
  for (const eventId of eventIds) {
    if (typeof eventId !== 'string' || eventId.trim() === '') continue;
    const ae = sql.get<{ origin: string }>('SELECT origin FROM accepted_event WHERE id = ?', eventId);
    if (ae?.origin === 'external') return true;
  }
  return false;
}

// A task can have many ended rounds. Keep the narrow, time-ordered history for this
// read only, and inspect each necessary snapshot once, up to the evidence instant.
interface TaskRunHistory {
  runs: { id: string; at: number }[];
  checked: number;
  externalFrom: number;
}
class TaintCache {
  tasks = new Map<string, boolean>();
  histories = new Map<string, TaskRunHistory>();
}

function hasExternalRun(sql: SqlRunner, taskId: string, cutoffMs: number, cache: TaintCache): boolean {
  let history = cache.histories.get(taskId);
  if (!history) {
    const rows = sql.all<{ id: string; ended_at: string }>(
      "SELECT id, ended_at FROM run WHERE task_id = ? AND state = 'ended' AND ended_at IS NOT NULL",
      taskId,
    );
    history = {
      runs: rows.map(row => ({ id: row.id, at: isoToEpochMs(row.ended_at, 'run.ended_at') }))
        .sort((a, b) => a.at - b.at),
      checked: 0,
      externalFrom: Infinity,
    };
    cache.histories.set(taskId, history);
  }
  while (history.checked < history.runs.length && history.externalFrom === Infinity) {
    const run = history.runs[history.checked]!;
    if (run.at > cutoffMs) break;
    const row = sql.get<{ snapshot_json: string }>('SELECT snapshot_json FROM run WHERE id = ?', run.id)!;
    if (readRunSnapshotExternalTaint(sql, row.snapshot_json)) history.externalFrom = run.at;
    history.checked++;
  }
  return history.externalFrom <= cutoffMs;
}

function isTaskExternallyTainted(
  sql: SqlRunner,
  taskId: string,
  cutoffMs: number,
  cache: TaintCache,
): boolean {
  const cacheKey = `${taskId}|${cutoffMs}`;
  const cached = cache.tasks.get(cacheKey);
  if (cached !== undefined) return cached;

  let tainted = false;
  const taskRow = sql.get<{ created_by: string; trigger_fire_id: string | null; fire_source_id: string | null }>(
    `SELECT t.created_by, t.trigger_fire_id, tf.source_id AS fire_source_id
       FROM task AS t
       LEFT JOIN trigger_fire AS tf ON tf.id = t.trigger_fire_id
      WHERE t.id = ?`,
    taskId,
  );
  if (taskRow) {
    if (
      taskRow.fire_source_id !== null
      || taskRow.created_by.startsWith('inbound:')
      || taskRow.created_by === 'external'
    ) {
      tainted = true;
    }
  }

  if (!tainted) {
    const events = sql.all<{ origin: string; created_at: string }>(
      `SELECT origin, created_at FROM accepted_event
        WHERE thread_key IN (?, ?) AND origin = 'external'`,
      taskId,
      `task:${taskId}`,
    );
    if (events.some((event) => isoToEpochMs(event.created_at, 'accepted_event.created_at') <= cutoffMs)) {
      tainted = true;
    }
  }

  if (!tainted) tainted = hasExternalRun(sql, taskId, cutoffMs, cache);

  if (!tainted) {
    const taskMessages = sql.all<RawMessageRow>(
      `${RAW_MESSAGE_SELECT}
        WHERE task_id = ? AND direction = 'in' AND COALESCE(state, '') != 'ignored'
          AND ${mayPrecedeCutoff('at')}`,
      taskId, ledgerIsoUpper(epochMsToIso(cutoffMs)),
    );
    for (const msg of taskMessages) {
      if (isoToEpochMs(msg.at, 'message.at') <= cutoffMs && readMessageOrigin(sql, msg) === 'external') {
        tainted = true;
        break;
      }
    }
  }

  if (!tainted) {
    const creationChanges = sql.all<{ message_id: string | null }>(
      `SELECT message_id FROM change
        WHERE task_id = ? AND action IN ('task.create', 'run.create') AND message_id IS NOT NULL`,
      taskId,
    );
    for (const ch of creationChanges) {
      if (ch.message_id === null) continue;
      const msg = sql.get<RawMessageRow>(`${RAW_MESSAGE_SELECT} WHERE id = ?`, ch.message_id);
      if (msg && isoToEpochMs(msg.at, 'message.at') <= cutoffMs && readMessageOrigin(sql, msg) === 'external') {
        tainted = true;
        break;
      }
    }
  }

  cache.tasks.set(cacheKey, tainted);
  return tainted;
}

function readApprovalEffectiveMs(row: Pick<RawApprovalRow, 'decided_at' | 'reviewed_at' | 'created_at'>): number {
  const candidates: number[] = [];
  if (row.decided_at !== null) candidates.push(isoToEpochMs(row.decided_at, 'approval.decided_at'));
  if (row.reviewed_at !== null) candidates.push(isoToEpochMs(row.reviewed_at, 'approval.reviewed_at'));
  if (candidates.length > 0) return Math.max(...candidates);
  return isoToEpochMs(row.created_at, 'approval.created_at');
}

function isApprovalOwnerConfirmed(sql: SqlRunner, row: RawApprovalRow): boolean {
  if (
    row.answered_via !== null
    && OWNER_CHANNEL_SET.has(row.answered_via)
    && (row.answered_by === null || !NON_OWNER_ACTORS.has(row.answered_by))
  ) {
    return true;
  }
  if (
    row.reviewed_at !== null
    && row.reviewed_by !== null
    && row.reviewed_by.trim() !== ''
    && !NON_OWNER_ACTORS.has(row.reviewed_by)
  ) {
    // Cross-check `approval.review` audit row if present so a non-owner review channel never passes.
    const reviewAudit = sql.get<{ detail_json: string | null }>(
      `SELECT detail_json FROM change
        WHERE action = 'approval.review'
          AND CASE WHEN json_valid(detail_json) THEN json_extract(detail_json, '$.approval_id') END = ?
        ORDER BY seq DESC
        LIMIT 1`,
      row.id,
    );
    if (reviewAudit?.detail_json) {
      const detail = parseJsonObject(reviewAudit.detail_json);
      if (typeof detail?.via === 'string' && !OWNER_CHANNEL_SET.has(detail.via)) {
        return false;
      }
    }
    return true;
  }
  return false;
}

function readApprovalOrigin(
  sql: SqlRunner,
  row: RawApprovalRow,
  effectiveMs: number,
  taintCache: TaintCache,
): { readonly origin: Origin; readonly ownerConfirmed: boolean; readonly linkedExternal: EvidenceRef | null } {
  const ownerConfirmed = isApprovalOwnerConfirmed(sql, row);
  const originEventOrigin = isOrigin(row.origin_event_origin) ? row.origin_event_origin : null;
  const linkedExternal: EvidenceRef | null =
    originEventOrigin === 'external' && row.origin_event_message_id !== null
      ? { kind: 'message', sourceId: row.origin_event_message_id, origin: 'external' }
      : null;

  if (ownerConfirmed) {
    return { origin: 'owner', ownerConfirmed: true, linkedExternal };
  }
  if (originEventOrigin === 'external') {
    return { origin: 'external', ownerConfirmed: false, linkedExternal };
  }
  if (row.task_id !== null && isTaskExternallyTainted(sql, row.task_id, effectiveMs, taintCache)) {
    return { origin: 'external', ownerConfirmed: false, linkedExternal };
  }
  if (row.answered_via !== null && INTERNAL_APPROVAL_VIAS.has(row.answered_via)) {
    return { origin: 'internal', ownerConfirmed: false, linkedExternal };
  }
  // Fail closed when answered_via is missing or unrecognized.
  return { origin: 'external', ownerConfirmed: false, linkedExternal };
}

function readRunReportForRun(sql: SqlRunner, runId: string): { report: RunReport | null; changeId: string | null } {
  const row = sql.get<RawReportChangeRow>(
    'SELECT * FROM change WHERE action = ? AND run_id = ? ORDER BY seq ASC LIMIT 1',
    RUN_REPORT_ACTION,
    runId,
  );
  if (!row) return { report: null, changeId: null };
  const parsed = reportFromChange(row);
  if (!parsed || parsed.run_id !== runId) return { report: null, changeId: null };
  return { report: parsed, changeId: row.id };
}

function parseReceiptSummary(receiptJson: string | null): string | null {
  const parsed = parseJsonObject(receiptJson);
  if (parsed === null) return null;
  return typeof parsed.summary === 'string' && parsed.summary.trim() !== ''
    ? parsed.summary.trim()
    : null;
}

function parseApprovalStrings(rawJson: string | null, extractQuestion = false): string[] {
  const arr = parseJsonArray(rawJson);
  if (arr === null) return [];
  const out: string[] = [];
  for (const entry of arr) {
    if (extractQuestion) {
      if (entry !== null && typeof entry === 'object' && !Array.isArray(entry)) {
        const q = (entry as Record<string, unknown>).question;
        if (typeof q === 'string' && q.trim() !== '') out.push(q.trim());
      } else if (typeof entry === 'string' && entry.trim() !== '') {
        out.push(entry.trim());
      }
    } else if (entry !== null && entry !== undefined) {
      const text = String(entry).trim();
      if (text !== '') out.push(text);
    }
  }
  return out;
}

interface AuthoritativeConfirmation {
  readonly evidenceRef: EvidenceRef;
  readonly confirmationRef: OwnerConfirmationRef;
}

function findAuthoritativeTaskOwnerConfirmation(
  sql: SqlRunner,
  projectId: string,
  leadId: string | null,
  taskId: string,
  cutoffMs: number,
): AuthoritativeConfirmation | null {
  const upper = ledgerIsoUpper(epochMsToIso(cutoffMs));
  const approvalRows = sql.all<RawApprovalRow>(
    `${RAW_APPROVAL_SELECT}
     WHERE a.task_id = ?
       AND COALESCE(a.project_id, t.project_id) = ?
       AND ((? IS NULL AND COALESCE(a.lead_id, t.lead_id) IS NULL) OR COALESCE(a.lead_id, t.lead_id) = ?)
       AND a.state = 'answered'
       AND a.answers_json IS NOT NULL
       AND ${mayPrecedeCutoff('COALESCE(a.decided_at, a.reviewed_at, a.created_at)')}
       AND (a.reviewed_at IS NULL OR ${mayPrecedeCutoff('a.reviewed_at')})`,
    taskId,
    projectId,
    leadId,
    leadId,
    upper, upper,
  );

  interface RankedApproval {
    readonly id: string;
    readonly answerRevision: number;
    readonly taskRevision: number;
    readonly at: number;
    readonly atIso: string;
  }

  const ownerApprovals: RankedApproval[] = [];
  for (const row of approvalRows) {
    const effectiveMs = readApprovalEffectiveMs(row);
    if (effectiveMs > cutoffMs) continue;
    if (!isApprovalOwnerConfirmed(sql, row)) continue;
    ownerApprovals.push({
      id: row.id,
      answerRevision: Number.isInteger(row.answer_revision) && row.answer_revision >= 0 ? row.answer_revision : 0,
      taskRevision: Number.isInteger(row.task_revision) && row.task_revision >= 0 ? row.task_revision : 0,
      at: effectiveMs,
      atIso: epochMsToIso(effectiveMs),
    });
  }

  // Highest `answer_revision` always wins, then `task_revision`, then effective timestamp, then id.
  if (ownerApprovals.length > 0) {
    ownerApprovals.sort((left, right) => {
      if (right.answerRevision !== left.answerRevision) return right.answerRevision - left.answerRevision;
      if (right.taskRevision !== left.taskRevision) return right.taskRevision - left.taskRevision;
      if (right.atIso !== left.atIso) return right.atIso < left.atIso ? -1 : 1;
      return right.id < left.id ? -1 : right.id > left.id ? 1 : 0;
    });
    const winner = ownerApprovals[0]!;
    const evidenceRef: EvidenceRef = { kind: 'approval', sourceId: winner.id, origin: 'owner' };
    return {
      evidenceRef,
      confirmationRef: {
        ref: sourceRefKey(evidenceRef),
        origin: 'owner',
        confirmed: true,
        at: winner.at,
      },
    };
  }

  // Fallback: latest owner inbound message explicitly bound to this task.
  const msgRows = sql.all<RawMessageRow>(
    `${RAW_MESSAGE_SELECT}
      WHERE task_id = ? AND project_id = ?
        AND ((? IS NULL AND lead_id IS NULL) OR lead_id = ?)
        AND direction = 'in' AND COALESCE(state, '') != 'ignored' AND ${mayPrecedeCutoff('at')}`,
    taskId,
    projectId,
    leadId,
    leadId,
    upper,
  );
  const ownerMessages: { id: string; at: number; atIso: string }[] = [];
  for (const msg of msgRows) {
    const at = isoToEpochMs(msg.at, 'message.at');
    if (at > cutoffMs) continue;
    if (readMessageOrigin(sql, msg) !== 'owner') continue;
    ownerMessages.push({ id: msg.id, at, atIso: epochMsToIso(at) });
  }
  if (ownerMessages.length > 0) {
    ownerMessages.sort((left, right) => {
      if (right.atIso !== left.atIso) return right.atIso < left.atIso ? -1 : 1;
      return right.id < left.id ? -1 : right.id > left.id ? 1 : 0;
    });
    const winner = ownerMessages[0]!;
    const evidenceRef: EvidenceRef = { kind: 'message', sourceId: winner.id, origin: 'owner' };
    return {
      evidenceRef,
      confirmationRef: {
        ref: sourceRefKey(evidenceRef),
        origin: 'owner',
        confirmed: true,
        at: winner.at,
      },
    };
  }

  return null;
}

function collectTaskCorroboratingEvidence(
  sql: SqlRunner,
  scope: LedgerAgentScope,
  taskId: string,
  cutoffMs: number,
  taintCache: TaintCache,
): { readonly evidence: readonly EvidenceRef[]; readonly ownerConfirmation: AuthoritativeConfirmation | null } {
  const entries: EvidenceRef[] = [];

  const upper = ledgerIsoUpper(epochMsToIso(cutoffMs));
  const runs = sql.all<RawRunRow>(
    `${RAW_RUN_SELECT}
      WHERE r.task_id = ? AND t.project_id = ?
        AND ((? IS NULL AND t.lead_id IS NULL) OR t.lead_id = ?)
        AND r.state = 'ended' AND r.ended_at IS NOT NULL AND ${mayPrecedeCutoff('r.ended_at')}`,
    taskId,
    scope.projectId,
    scope.leadId,
    scope.leadId,
    upper,
  );
  for (const run of runs) {
    const at = isoToEpochMs(run.ended_at, 'run.ended_at');
    if (at > cutoffMs) continue;
    const { report } = readRunReportForRun(sql, run.id);
    const summary = parseReceiptSummary(run.receipt_json);
    if (report === null && summary === null) continue;
    const tainted = isTaskExternallyTainted(sql, run.task_id, at, taintCache);
    entries.push({ kind: 'run', sourceId: run.id, origin: tainted ? 'external' : 'internal' });
  }

  const messages = sql.all<RawMessageRow>(
    `${RAW_MESSAGE_SELECT}
      WHERE task_id = ? AND project_id = ?
        AND ((? IS NULL AND lead_id IS NULL) OR lead_id = ?)
        AND ((direction = 'in' AND COALESCE(state, '') != 'ignored') OR (direction = 'out' AND final = 1))
        AND ${mayPrecedeCutoff('at')}`,
    taskId,
    scope.projectId,
    scope.leadId,
    scope.leadId,
    upper,
  );
  for (const msg of messages) {
    const at = isoToEpochMs(msg.at, 'message.at');
    if (at > cutoffMs) continue;
    if (readMessageDisplayText(msg) === '') continue;
    let origin = readMessageOrigin(sql, msg);
    if (origin !== 'owner' && isTaskExternallyTainted(sql, taskId, at, taintCache)) {
      origin = 'external';
    }
    entries.push({ kind: 'message', sourceId: msg.id, origin });
  }

  const ownerConfirmation = findAuthoritativeTaskOwnerConfirmation(
    sql,
    scope.projectId,
    scope.leadId,
    taskId,
    cutoffMs,
  );
  if (ownerConfirmation !== null) {
    entries.push(ownerConfirmation.evidenceRef);
  }

  return { evidence: dedupeEvidence(entries), ownerConfirmation };
}

function defaultTargetPath(item: LedgerSourceItem, roomPath: string): string {
  const base = item.leadId === null
    ? roomPath
    : `${roomPath}/leads/${safePathSegment(item.leadId)}`;
  if (item.sourceKind === 'approval') return `${base}/decisions/${safePathSegment(item.sourceRef.sourceId)}.md`;
  if (item.sourceKind === 'run') return `${base}/tasks/${safePathSegment(item.taskId)}.md`;
  return `${base}/notes/${safePathSegment(item.sourceRef.sourceId)}.md`;
}

function projectDefaultCandidate(
  item: LedgerSourceItem,
  roomPath: string,
  targetPathFor?: (item: LedgerSourceItem, roomPath: string) => string,
): DistilledCandidate | null {
  const targetPath = targetPathFor ? targetPathFor(item, roomPath) : defaultTargetPath(item, roomPath);

  if (item.sourceKind === 'run') {
    const reportText = item.report?.text.trim() ?? '';
    const summaryText = item.summary?.trim() ?? '';
    if (reportText === '' && summaryText === '') return null;
    const body = reportText !== '' ? reportText : summaryText;
    const claim = summaryText !== '' ? summaryText : firstNonEmptyLine(body) || item.taskTitle;
    const evidence = dedupeEvidence([item.evidenceRef, ...item.corroboratingEvidence]);
    return {
      targetPath,
      kind: 'fact',
      claim,
      body,
      evidence,
      ownerConfirmationRef: item.ownerConfirmationRef,
      ownerOverride: null,
    };
  }

  if (item.sourceKind === 'approval') {
    if (item.answers.length === 0) return null;
    const heading = item.title?.trim() || item.questions[0] || `Approval ${item.sourceRef.sourceId}`;
    const answerSummary = item.answers.join('; ');
    const revSuffix = item.answerRevision > 0 ? ` (rev ${item.answerRevision})` : '';
    const claim = `${heading}${revSuffix}: ${answerSummary}`;
    const qaLines = item.answers.map((answer, idx) => {
      const q = item.questions[idx];
      return q ? `- Q: ${q}\n  A: ${answer}` : `- A: ${answer}`;
    });
    const bodyLines = [`# ${heading}`, ...qaLines];
    if (item.isCorrection && item.priorAnswers !== null && item.priorAnswers.length > 0) {
      bodyLines.push(`Supersedes prior answer: ${item.priorAnswers.join('; ')}`);
    }
    const evidence = dedupeEvidence([
      item.evidenceRef,
      ...(item.linkedExternalEvidence === null ? [] : [item.linkedExternalEvidence]),
      ...item.corroboratingEvidence,
    ]);
    return {
      targetPath,
      kind: item.evidenceRef.origin === 'owner' ? 'owner_decision' : 'fact',
      claim,
      body: bodyLines.join('\n'),
      evidence,
      ownerConfirmationRef: item.ownerConfirmationRef,
      ownerOverride: null,
    };
  }

  // Message item.
  const body = item.text.trim();
  if (body === '') return null;
  const claim = firstNonEmptyLine(body);
  return {
    targetPath,
    kind: item.evidenceRef.origin === 'owner' ? 'owner_preference' : 'fact',
    claim,
    body,
    evidence: [item.evidenceRef],
    ownerConfirmationRef: item.ownerConfirmationRef,
    ownerOverride: null,
  };
}

function resolveCitedEvidence(
  sql: SqlRunner,
  scope: LedgerAgentScope,
  vaultId: string,
  cutoffMs: number,
  ref: SourceRef,
  taintCache: TaintCache,
): { readonly evidenceRef: EvidenceRef; readonly at: number } | null {
  if (!ref || typeof ref !== 'object' || !isEvidenceKind(ref.kind)) {
    throw invalidInput('invalid SourceRef in distiller draft', { field: 'evidenceRefs', value: ref });
  }
  const sourceId = requireNonEmptyString(ref.sourceId, 'evidenceRefs.sourceId');

  if (ref.kind === 'run') {
    const run = sql.get<RawRunRow>(
      `${RAW_RUN_SELECT}
        WHERE r.id = ? AND t.project_id = ?
          AND ((? IS NULL AND t.lead_id IS NULL) OR t.lead_id = ?)
          AND r.state = 'ended' AND r.ended_at IS NOT NULL`,
      sourceId,
      scope.projectId,
      scope.leadId,
      scope.leadId,
    );
    if (!run) return null;
    const at = isoToEpochMs(run.ended_at, 'run.ended_at');
    if (at > cutoffMs) return null;
    const tainted = isTaskExternallyTainted(sql, run.task_id, at, taintCache);
    return { evidenceRef: { kind: 'run', sourceId: run.id, origin: tainted ? 'external' : 'internal' }, at };
  }

  if (ref.kind === 'approval') {
    const approval = sql.get<RawApprovalRow>(
      `${RAW_APPROVAL_SELECT}
       WHERE a.id = ?
         AND COALESCE(a.project_id, t.project_id) = ?
         AND ((? IS NULL AND COALESCE(a.lead_id, t.lead_id) IS NULL) OR COALESCE(a.lead_id, t.lead_id) = ?)
         AND a.state = 'answered'
         AND a.answers_json IS NOT NULL`,
      sourceId,
      scope.projectId,
      scope.leadId,
      scope.leadId,
    );
    if (!approval) return null;
    const at = readApprovalEffectiveMs(approval);
    if (at > cutoffMs) return null;
    const { origin } = readApprovalOrigin(sql, approval, at, taintCache);
    return { evidenceRef: { kind: 'approval', sourceId: approval.id, origin }, at };
  }

  if (ref.kind === 'message') {
    const msg = sql.get<RawMessageRow>(
      `${RAW_MESSAGE_SELECT}
        WHERE id = ? AND project_id = ?
          AND ((? IS NULL AND lead_id IS NULL) OR lead_id = ?)
          AND ((direction = 'in' AND COALESCE(state, '') != 'ignored') OR (direction = 'out' AND final = 1))`,
      sourceId,
      scope.projectId,
      scope.leadId,
      scope.leadId,
    );
    if (!msg) return null;
    const at = isoToEpochMs(msg.at, 'message.at');
    if (at > cutoffMs) return null;
    let origin = readMessageOrigin(sql, msg);
    if (origin !== 'owner' && msg.task_id !== null && isTaskExternallyTainted(sql, msg.task_id, at, taintCache)) {
      origin = 'external';
    }
    return { evidenceRef: { kind: 'message', sourceId: msg.id, origin }, at };
  }

  // `wiki_commit` reference within the target vault.
  const commit = sql.get<{ commit_sha: string; at: string }>(
    'SELECT commit_sha, at FROM wiki_commit WHERE vault_id = ? AND commit_sha = ?',
    vaultId,
    sourceId,
  );
  if (!commit) return null;
  const at = isoToEpochMs(commit.at, 'wiki_commit.at');
  if (at > cutoffMs) return null;
  return { evidenceRef: { kind: 'wiki_commit', sourceId: commit.commit_sha, origin: 'internal' }, at };
}

function resolveCitedOwnerConfirmation(
  sql: SqlRunner,
  scope: LedgerAgentScope,
  vaultId: string,
  cutoffMs: number,
  ref: SourceRef | null | undefined,
  taintCache: TaintCache,
): OwnerConfirmationRef | null {
  if (ref === null || ref === undefined) return null;
  const resolved = resolveCitedEvidence(sql, scope, vaultId, cutoffMs, ref, taintCache);
  if (resolved === null) {
    // Non-existent owner confirmation ref is reported as inadmissible rather than fabricated.
    return { ref: sourceRefKey(ref), origin: 'internal', confirmed: false, at: cutoffMs };
  }
  return {
    ref: sourceRefKey(resolved.evidenceRef),
    origin: resolved.evidenceRef.origin,
    confirmed: resolved.evidenceRef.origin === 'owner',
    at: resolved.at,
  };
}

export function createLedgerConsolidationSourceReader(
  db: ConsolidationDb,
  options: LedgerConsolidationSourceReaderOptions = {},
): LedgerConsolidationSourceReader {
  const sql = createSqlRunner(db);

  function readSnapshotPage(request: ConsolidationReadRequest): LedgerSourcePage {
    if (!request || typeof request !== 'object') {
      throw invalidInput('read requires a ConsolidationReadRequest object', { field: 'request' });
    }
    if (!isConsolidationMode(request.mode)) {
      throw invalidInput('unknown consolidation mode', { field: 'mode', value: request.mode });
    }
    const agentId = requireNonEmptyString(request.agentId, 'agentId');
    requireNonEmptyString(request.vaultId, 'vaultId');
    if (!Number.isInteger(request.limit) || request.limit < 1) {
      throw invalidInput('limit must be a positive integer', { field: 'limit', value: request.limit });
    }
    const cutoffMs = isoToEpochMs(epochMsToIso(request.at, 'at'), 'at');
    const nightly = request.mode === 'nightly';
    if (!nightly && (typeof request.threadId !== 'string' || request.threadId.trim() === '')) {
      throw new ConsolidationError(
        'THREAD_REQUIRED',
        'pre_compact and pre_archive distil one thread and must name it',
        { field: 'threadId', value: request.threadId },
      );
    }

    const scope = resolveAgentScope(sql, agentId);
    const cursorPos = request.cursor === null
      ? null
      : decodeCursor(request.cursor, scope?.scopeKey ?? null);

    if (scope === null) {
      return { scope: null, items: [], nextCursor: null };
    }

    const threadFilter = nightly ? null : resolveThreadFilter(sql, scope, request.threadId!);
    const taintCache = new TaintCache();
    const taskCorroborationCache = new Map<
      string,
      { readonly evidence: readonly EvidenceRef[]; readonly ownerConfirmation: AuthoritativeConfirmation | null }
    >();
    const getTaskCorroboration = (taskId: string) => {
      let cached = taskCorroborationCache.get(taskId);
      if (cached === undefined) {
        cached = collectTaskCorroboratingEvidence(sql, scope, taskId, cutoffMs, taintCache);
        taskCorroborationCache.set(taskId, cached);
      }
      return cached;
    };

    const positions = readSourcePositions(sql, scope, threadFilter, cursorPos, epochMsToIso(cutoffMs), request.limit)
      .slice(0, request.limit);
    const items = positions.map((position): LedgerSourceItem => {
      const { atIso, revision, sourceId } = position;
      const at = isoToEpochMs(atIso);
      if (position.sourceKind === 'run') {
        const run = sql.get<RawRunRow>(`${RAW_RUN_SELECT} WHERE r.id = ?`, sourceId)!;
        const { report, changeId } = readRunReportForRun(sql, run.id);
        const summary = parseReceiptSummary(run.receipt_json);
        const tainted = isTaskExternallyTainted(sql, run.task_id, at, taintCache);
        const sourceRef: SourceRef = { kind: 'run', sourceId: run.id };
        const evidenceRef: EvidenceRef = { kind: 'run', sourceId: run.id, origin: tainted ? 'external' : 'internal' };
        const taskCorr = getTaskCorroboration(run.task_id);

        return {
          sourceKind: 'run',
          sourceRef,
          evidenceRef,
          at,
          atIso,
          revision,
          projectId: run.project_id,
          leadId: run.lead_id,
          taskId: run.task_id,
          taskRevision: revision,
          taskTitle: run.task_title,
          exitKind: run.exit_kind,
          summary,
          report,
          reportChangeId: changeId,
          corroboratingEvidence: taskCorr.evidence,
          ownerConfirmationRef: taskCorr.ownerConfirmation?.confirmationRef ?? null,
        };
      }

      if (position.sourceKind === 'approval') {
        const approval = sql.get<RawApprovalRow>(`${RAW_APPROVAL_SELECT} WHERE a.id = ?`, sourceId)!;
        const answerRevision = revision;
        const { origin, ownerConfirmed, linkedExternal } = readApprovalOrigin(sql, approval, at, taintCache);
        const sourceRef: SourceRef = { kind: 'approval', sourceId: approval.id };
        const evidenceRef: EvidenceRef = { kind: 'approval', sourceId: approval.id, origin };
        const ownerConfirmationRef: OwnerConfirmationRef | null = ownerConfirmed
          ? { ref: sourceRefKey(sourceRef), origin: 'owner', confirmed: true, at }
          : null;
        const priorAnswers = approval.prior_answers_json === null ? null : parseApprovalStrings(approval.prior_answers_json);
        const isCorrection = priorAnswers !== null || (ownerConfirmed && answerRevision > 1);

        const corroborating: EvidenceRef[] = [];
        if (approval.run_id !== null) {
          const linkedRun = resolveCitedEvidence(
            sql,
            scope,
            request.vaultId,
            cutoffMs,
            { kind: 'run', sourceId: approval.run_id },
            taintCache,
          );
          if (linkedRun !== null) corroborating.push(linkedRun.evidenceRef);
        }

        return {
          sourceKind: 'approval',
          sourceRef,
          evidenceRef,
          at,
          atIso,
          revision: answerRevision,
          projectId: approval.eff_project_id,
          leadId: approval.eff_lead_id,
          taskId: approval.task_id,
          runId: approval.run_id,
          taskRevision: Number.isInteger(approval.task_revision) && approval.task_revision >= 0 ? approval.task_revision : 0,
          answerRevision,
          isCorrection,
          title: approval.title,
          questions: parseApprovalStrings(approval.questions_json, true),
          answers: parseApprovalStrings(approval.answers_json, false),
          priorAnswers,
          answeredBy: approval.answered_by,
          answeredVia: approval.answered_via,
          reviewedBy: approval.reviewed_by,
          reviewedAt: approval.reviewed_at,
          originEventId: approval.origin_event_id,
          linkedExternalEvidence: linkedExternal,
          corroboratingEvidence: dedupeEvidence(corroborating),
          ownerConfirmationRef,
        };
      }

      const msg = sql.get<RawMessageRow>(`${RAW_MESSAGE_SELECT} WHERE id = ?`, sourceId)!;
      let origin = readMessageOrigin(sql, msg);
      if (origin !== 'owner' && msg.task_id !== null && isTaskExternallyTainted(sql, msg.task_id, at, taintCache)) {
        origin = 'external';
      }
      const sourceRef: SourceRef = { kind: 'message', sourceId: msg.id };
      const evidenceRef: EvidenceRef = { kind: 'message', sourceId: msg.id, origin };
      const ownerConfirmationRef: OwnerConfirmationRef | null =
        msg.direction === 'in' && origin === 'owner'
          ? { ref: sourceRefKey(sourceRef), origin: 'owner', confirmed: true, at }
          : null;

      return {
        sourceKind: 'message',
        sourceRef,
        evidenceRef,
        at,
        atIso,
        revision: 0,
        projectId: msg.project_id,
        leadId: msg.lead_id,
        taskId: msg.task_id,
        segmentId: msg.segment_id,
        channel: msg.channel,
        direction: msg.direction,
        actor: msg.actor,
        text: readMessageDisplayText(msg),
        corroboratingEvidence: [],
        ownerConfirmationRef,
      };
    });
    // The last nonempty page is also a durable resume checkpoint.
    const last = positions.at(-1);
    return { scope, items, nextCursor: last ? encodeCursor(scope.scopeKey, last) : null };
  }

  function withReadSnapshot<T>(read: () => T): T {
    // A deferred savepoint also nests in caller transactions and works on read-only handles.
    sql.run('SAVEPOINT consolidation_source_page');
    try {
      return read();
    } finally {
      sql.run('RELEASE consolidation_source_page');
    }
  }

  function readSourcePage(request: ConsolidationReadRequest): LedgerSourcePage {
    return withReadSnapshot(() => readSnapshotPage(request));
  }

  return {
    readSourcePage,

    resolveOwnerConfirmationForTask(
      projectId: string,
      taskId: string,
      at: number,
      leadId: string | null = null,
    ): OwnerConfirmationRef | null {
      const normalizedProject = requireNonEmptyString(projectId, 'projectId');
      const normalizedTask = requireNonEmptyString(taskId, 'taskId');
      const cutoffMs = isoToEpochMs(epochMsToIso(at, 'at'), 'at');
      return withReadSnapshot(() => findAuthoritativeTaskOwnerConfirmation(
        sql,
        normalizedProject,
        leadId,
        normalizedTask,
        cutoffMs,
      )?.confirmationRef ?? null);
    },

    async read(request: ConsolidationReadRequest): Promise<ConsolidationReadPage> {
      const sourcePage = readSourcePage(request);
      if (sourcePage.scope === null || sourcePage.items.length === 0) {
        return { items: [], nextCursor: sourcePage.nextCursor };
      }

      const scope = sourcePage.scope;
      const roomPath = `projects/${scope.projectId}`;
      const cutoffMs = isoToEpochMs(epochMsToIso(request.at, 'at'), 'at');

      if (options.distill !== undefined) {
        const drafts = await options.distill({
          request,
          scope,
          roomPath,
          items: sourcePage.items,
        });
        if (!Array.isArray(drafts)) {
          throw invalidInput('distill must return an array of drafts', { field: 'distill' });
        }
        const taintCache = new TaintCache();
        const candidates: DistilledCandidate[] = withReadSnapshot(() => drafts.map((draft) => {
          if (!draft || typeof draft !== 'object') {
            throw invalidInput('every distiller draft must be an object', { field: 'distill' });
          }
          for (const forbidden of ['digest', 'contentDigest', 'hash', 'payloadHash'] as const) {
            if (forbidden in draft) {
              throw invalidInput('distiller drafts cannot supply precomputed digest fields', { field: forbidden });
            }
          }
          const evidenceRefs: readonly SourceRef[] = draft.evidenceRefs;
          if (!Array.isArray(evidenceRefs) || evidenceRefs.length === 0) {
            throw invalidInput('every distiller draft must cite at least one ledger SourceRef', { field: 'evidenceRefs' });
          }
          const evidence: EvidenceRef[] = evidenceRefs.map((ref: SourceRef) => {
            const resolved = resolveCitedEvidence(sql, scope, request.vaultId, cutoffMs, ref, taintCache);
            if (resolved === null) {
              throw invalidInput('cited evidence SourceRef does not exist in agent scope up to scan instant', {
                field: 'evidenceRefs',
                ref,
              });
            }
            return resolved.evidenceRef;
          });
          const ownerConfirmationRef = resolveCitedOwnerConfirmation(
            sql,
            scope,
            request.vaultId,
            cutoffMs,
            draft.ownerConfirmationRef,
            taintCache,
          );
          const ownerOverride = resolveCitedOwnerConfirmation(
            sql,
            scope,
            request.vaultId,
            cutoffMs,
            draft.ownerOverrideRef,
            taintCache,
          );
          return {
            targetPath: draft.targetPath,
            kind: draft.kind,
            claim: draft.claim,
            body: draft.body,
            evidence,
            ownerConfirmationRef,
            ownerOverride,
          };
        }));
        return { items: candidates, nextCursor: sourcePage.nextCursor };
      }

      const candidates: DistilledCandidate[] = [];
      for (const item of sourcePage.items) {
        const projected = projectDefaultCandidate(item, roomPath, options.targetPathFor);
        if (projected !== null) candidates.push(projected);
      }
      return { items: candidates, nextCursor: sourcePage.nextCursor };
    },
  };
}
