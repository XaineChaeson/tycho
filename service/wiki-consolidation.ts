// Evidence-backed Wiki consolidation coordinator (Wave 2E-9).
//
// Wires the deterministic consolidation pipeline (`service/consolidation.ts`) and its v67 SQLite
// store/source reader (`service/ledger-consolidation-store.ts`, preserving two-phase SQL keyset
// pagination with zero full-table `run.snapshot_json` scans) to live Git Wiki writes
// (`service/wiki.ts:submitUpdate` / `revertCommit`) and the three lifecycle boundaries:
//   1. Maintenance clock (`nightly`): bounded per-(agent, vault) scan; nightly cursor advances
//      strictly after the whole page reaches deterministic terminal outcomes.
//   2. Host-observable context rebuild (`pre_compact`): single-thread distillation before context
//      rotation/rebuild; never moves the nightly cursor and never blocks rebuild on failure.
//   3. Thread archive (`pre_archive`): `concludeThread` records archive + consolidation intent
//      atomically in the same SQLite transaction (zero Git I/O inside SQLite locks), then drains
//      Git writes asynchronously outside any SQLite transaction.
//
// Crash-recovery & idempotency contract:
//   - All Git writes (`wiki.submitUpdate`) assert `!db.sqlite.isTransaction`.
//   - Concurrent writes under the same `(vaultId, operationKey)` coalesce in-process and serialize
//     per vault in `service/wiki.ts`.
//   - Before writing, the commit port reconciles `(vaultId, operationKey)` against `wiki_commit`
//     (and Git commit trailers via `wiki.reconcileOperationKey` when needed) so a crash between Git
//     commit and DB attempt/cursor persistence claims the existing revision instead of duplicating.
//   - An unresolved `indeterminate` attempt never blindly retries into a second Git commit.
//   - Rebinding against `db.sqlite` on demand keeps every store/reader handle transparent across
//     `Db.reopen()` (degraded recovery / restore).
import type { SQLInputValue } from 'node:sqlite';
import {
  DEFAULT_CONSOLIDATION_BATCH_LIMIT,
  consolidationOperationKey,
  runConsolidation,
  sourceRefKey,
  type CandidateKind,
  type Clock,
  type ConsolidationMode,
  type ConsolidationResult,
  type ConsolidationStore,
  type EvidenceKind,
  type EvidenceRef,
  type SourceRef,
  type WikiCommitOutcome,
  type WikiCommitPort,
  type WikiCommitRequest,
} from './consolidation.ts';
import type { Ctx, Db } from './db.ts';
import { writeChange } from './db.ts';
import { DegradedError, InputError } from './errors.ts';
import { ulid } from './ids.ts';
import {
  REVERTED_DIGEST_SETTING_PREFIX,
  createLedgerConsolidationSourceReader,
  createLedgerConsolidationStore,
  epochMsToIso,
  type ConsolidationDb,
  type LedgerConsolidationSourceReader,
  type LedgerDistillContext,
  type LedgerDistillDraft,
  type LedgerDistiller,
  type LedgerRunSourceItem,
} from './ledger-consolidation-store.ts';
import type { WikiService } from './wiki.ts';

export const PRE_ARCHIVE_INTENT_PREFIX = 'consolidation.intent.pre_archive:';

const CONSOLIDATION_ACTOR = 'consolidation';
const COMMIT_HEX_RE = /^[0-9a-f]{6,64}$/i;
const SUCCEEDED_EXIT_KINDS: ReadonlySet<string> = new Set(['completed', 'succeeded']);
const DEFAULT_DRAIN_BATCH = 20;

export interface PreArchiveIntent {
  readonly version: 1;
  readonly mode: 'pre_archive';
  readonly task_id: string;
  readonly project_id: string;
  readonly lead_id: string | null;
  readonly thread_id: string;
  readonly archived_at: string;
}

export interface AgentVaultConsolidationRun {
  readonly agentId: string;
  readonly projectId: string;
  readonly leadId: string | null;
  readonly vaultId: string;
  readonly mode: ConsolidationMode;
  readonly threadId: string | null;
  readonly result: ConsolidationResult | null;
  readonly error: string | null;
}

export interface SingleThreadConsolidationReport {
  readonly mode: 'pre_compact' | 'pre_archive';
  readonly agentId: string;
  readonly projectId: string;
  readonly leadId: string | null;
  readonly threadId: string;
  readonly runs: readonly AgentVaultConsolidationRun[];
  readonly allTerminal: boolean;
}

export interface PreArchiveDrainReport {
  readonly processed: number;
  readonly cleared: number;
  readonly deferred: number;
  readonly reports: readonly SingleThreadConsolidationReport[];
}

export interface NightlyConsolidationReport {
  readonly at: number;
  readonly drainedPreArchive: PreArchiveDrainReport;
  readonly runs: readonly AgentVaultConsolidationRun[];
}

export interface WikiConsolidationTestHooks {
  readonly afterWikiCommit?: (request: WikiCommitRequest, commitSha: string) => void;
  readonly beforeWikiCommit?: (request: WikiCommitRequest) => Promise<void> | void;
}

export interface WikiConsolidationOptions {
  readonly db: Db;
  readonly write: <T>(fn: () => T) => T;
  readonly wiki: Pick<
    WikiService,
    'projectVaultGrants' | 'getVault' | 'submitUpdate' | 'reconcileOperationKey'
  >;
  readonly clock?: Clock;
  readonly distill?: LedgerDistiller;
  readonly batchLimit?: () => number;
  readonly log?: (line: string) => void;
  readonly testHooks?: WikiConsolidationTestHooks;
}

export function agentIdForScope(projectId: string, leadId: string | null = null): string {
  return leadId ? `project:${projectId}:lead:${leadId}` : `project:${projectId}`;
}

export function preArchiveIntentKey(taskId: string): string {
  return `${PRE_ARCHIVE_INTENT_PREFIX}${taskId}`;
}

// Records a durable `pre_archive` consolidation intent inside the caller's existing archive
// transaction. Carries only primary keys and timestamps — never knowledge body text and never
// performs Git/network I/O while holding SQLite locks.
export function registerPreArchiveIntent(
  db: Pick<Db, 'run'>,
  input: {
    readonly taskId: string;
    readonly projectId: string | null;
    readonly leadId: string | null;
    readonly archivedAt: string;
    readonly ctx: Ctx;
  },
): PreArchiveIntent | null {
  if (!input.projectId) return null;
  const intent: PreArchiveIntent = {
    version: 1,
    mode: 'pre_archive',
    task_id: input.taskId,
    project_id: input.projectId,
    lead_id: input.leadId,
    thread_id: `task:${input.taskId}`,
    archived_at: input.archivedAt,
  };
  const key = preArchiveIntentKey(input.taskId);
  db.run(
    `INSERT INTO setting (id, created_at, key, value_json)
     VALUES (?, ?, ?, ?)
     ON CONFLICT (key) DO UPDATE SET
       created_at = excluded.created_at,
       value_json = excluded.value_json`,
    ulid(),
    input.archivedAt,
    key,
    JSON.stringify(intent),
  );
  writeChange(db as Db, 'consolidation.intent', input.ctx, { taskId: input.taskId }, {
    mode: 'pre_archive',
    project_id: input.projectId,
    lead_id: input.leadId,
    thread_id: intent.thread_id,
    archived_at: input.archivedAt,
  });
  return intent;
}

export function clearProjectConsolidationBookkeeping(
  db: Pick<Db, 'run'>,
  projectId: string,
  taskIds: readonly string[],
): void {
  db.run(
    'DELETE FROM consolidation_cursor WHERE agent_key = ? OR agent_key LIKE ?',
    `project:${projectId}`,
    `project:${projectId}:lead:%`,
  );
  if (taskIds.length > 0) {
    const keys = taskIds.map(preArchiveIntentKey);
    const marks = keys.map(() => '?').join(', ');
    db.run(`DELETE FROM setting WHERE key IN (${marks})`, ...keys);
  }
}

// Links a manual `wiki.revertCommit` back to every matching `consolidation_attempt` digest inside
// the revert's SQLite commit transaction, writing only `{ digest, revertCommitSha, at }` to the
// reverted-digest setting registry so no future consolidation mode or vault can revive it.
export function recordWikiRevertForConsolidation(
  db: Pick<Db, 'get' | 'all' | 'run'>,
  input: {
    readonly vaultId: string;
    readonly revertedSha: string;
    readonly revertCommitSha: string;
    readonly operationKey?: string | null;
    readonly touchedPaths?: readonly string[];
    readonly atIso: string;
  },
): string[] {
  const original = db.get<{ operation_key: string | null; paths_json: string | null }>(
    'SELECT operation_key, paths_json FROM wiki_commit WHERE vault_id = ? AND commit_sha = ?',
    input.vaultId,
    input.revertedSha,
  );
  const opKey = original?.operation_key ?? input.operationKey ?? null;
  if (!opKey || !opKey.startsWith('consolidate:')) return [];

  const candidatePaths = new Set<string>(input.touchedPaths ?? []);
  if (original?.paths_json) {
    try {
      const parsed: unknown = JSON.parse(original.paths_json);
      if (Array.isArray(parsed)) {
        for (const entry of parsed) {
          if (typeof entry === 'string' && entry.trim() !== '') candidatePaths.add(entry);
        }
      }
    } catch {
      // Ignore malformed historical paths_json; fallback scans vault attempts below.
    }
  }

  const matched = new Set<string>();
  const scanRows = (rows: readonly { digest: string }[]): void => {
    for (const row of rows) {
      if (typeof row.digest !== 'string' || !/^[0-9a-f]{64}$/.test(row.digest)) continue;
      if (consolidationOperationKey(input.vaultId, row.digest) === opKey) {
        matched.add(row.digest);
      }
    }
  };

  if (candidatePaths.size > 0) {
    const paths = [...candidatePaths];
    const marks = paths.map(() => '?').join(', ');
    scanRows(
      db.all<{ digest: string }>(
        `SELECT digest FROM consolidation_attempt WHERE vault_id = ? AND target_path IN (${marks})`,
        input.vaultId,
        ...paths,
      ),
    );
  }
  if (matched.size === 0) {
    scanRows(
      db.all<{ digest: string }>(
        'SELECT digest FROM consolidation_attempt WHERE vault_id = ?',
        input.vaultId,
      ),
    );
  }

  const recorded: string[] = [];
  for (const digest of [...matched].sort()) {
    const key = `${REVERTED_DIGEST_SETTING_PREFIX}${digest}`;
    const valueJson = JSON.stringify({
      digest,
      revertCommitSha: input.revertCommitSha,
      at: input.atIso,
    });
    db.run(
      `INSERT INTO setting (id, created_at, key, value_json)
       VALUES (?, ?, ?, ?)
       ON CONFLICT (key) DO UPDATE SET
         created_at = excluded.created_at,
         value_json = excluded.value_json`,
      ulid(),
      input.atIso,
      key,
      valueJson,
    );
    recorded.push(digest);
  }
  return recorded;
}

// ------------------------------------------------------------------------------------------------
// First-version deterministic structured distiller (history-evidence, task-feedback, approval,
// accepted runs). Never reads `run.snapshot_json`.
// ------------------------------------------------------------------------------------------------

interface TaskMetaRow {
  id: string;
  title: string;
  state: string;
  revision: number;
  review_of_json: string | null;
  landing_json: string | null;
}

interface NarrowRunRow {
  id: string;
  task_id: string;
  task_revision: number;
  state: string;
  exit_code: number | null;
  exit_kind: string | null;
  receipt_json: string | null;
  error_json: string | null;
}

interface ChangeSnippetRow {
  id: string;
  at: string;
  actor: string;
  task_id: string | null;
  run_id: string | null;
  action: string;
  detail_json: string | null;
}

interface ParsedTaskFeedback {
  readonly id: string;
  readonly at: string;
  readonly actor: string;
  readonly kind: 'reuse' | 'slow' | 'incorrect';
  readonly note: string;
  readonly taskRevision: number | null;
  readonly runId: string | null;
  readonly runRevision: number | null;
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

function parseSourceRefKey(key: string): SourceRef | null {
  const idx = key.indexOf(':');
  if (idx <= 0 || idx === key.length - 1) return null;
  const kind = key.slice(0, idx);
  const sourceId = key.slice(idx + 1);
  if (kind !== 'message' && kind !== 'run' && kind !== 'approval' && kind !== 'wiki_commit') {
    return null;
  }
  return { kind: kind as EvidenceKind, sourceId };
}

function dedupeSourceRefs(refs: readonly SourceRef[]): SourceRef[] {
  const seen = new Map<string, SourceRef>();
  for (const ref of refs) {
    const key = sourceRefKey(ref);
    if (!seen.has(key)) seen.set(key, { kind: ref.kind, sourceId: ref.sourceId });
  }
  return [...seen.values()].sort((a, b) => sourceRefKey(a).localeCompare(sourceRefKey(b)));
}

function extractNarrowRunCommits(receiptJson: string | null, errorJson: string | null): string[] {
  const commits: string[] = [];
  const add = (value: unknown): void => {
    if (typeof value !== 'string' || !COMMIT_HEX_RE.test(value)) return;
    const normalized = value.toLowerCase();
    if (!commits.includes(normalized)) commits.push(normalized);
  };
  const receipt = parseJsonObject(receiptJson);
  if (Array.isArray(receipt?.artifacts)) {
    for (const entry of receipt.artifacts) {
      if (entry && typeof entry === 'object' && !Array.isArray(entry)) {
        const obj = entry as Record<string, unknown>;
        if (obj.kind === 'commit') add(obj.ref);
      }
    }
  }
  const settlement = parseJsonObject(errorJson);
  const head = settlement?.source_head;
  if (head && typeof head === 'object' && !Array.isArray(head)) {
    const obj = head as Record<string, unknown>;
    add(obj.head);
    add(obj.remote_head);
  }
  return commits;
}

function isRunAdopted(
  db: Pick<Db, 'get'>,
  run: NarrowRunRow,
  task: TaskMetaRow,
  acceptedAtOrBeforeCutoff: { revision: number | null } | null,
): boolean {
  if (task.state === 'abandoned') return false;
  if (run.state !== 'ended' || !run.exit_kind || !SUCCEEDED_EXIT_KINDS.has(run.exit_kind)) {
    return false;
  }
  const errObj = parseJsonObject(run.error_json);
  if (errObj?.worker_start_conflict === true || errObj?.worker_not_started !== undefined) {
    return false;
  }
  const firstSettle = db.get<{ action: string; task_id: string | null }>(
    `SELECT action, task_id FROM change
      WHERE run_id = ? AND action IN ('run.settle', 'run.settle_late')
      ORDER BY seq ASC LIMIT 1`,
    run.id,
  );
  if (firstSettle?.action === 'run.settle_late') return false;
  if (firstSettle && firstSettle.task_id !== run.task_id) return false;

  const receipt = parseJsonObject(run.receipt_json);
  if (receipt !== null && typeof receipt.status === 'string' && receipt.status !== 'done') {
    return false;
  }
  if (run.exit_code !== null && run.exit_code !== 0) {
    return false;
  }

  // Only consolidate runs whose revision matches the accepted/current revision, avoiding stale
  // pre-rework drafts once a newer revision supersedes them.
  const effectiveAcceptedRev = acceptedAtOrBeforeCutoff?.revision ?? task.revision;
  if (run.task_revision !== effectiveAcceptedRev) return false;

  // Adopted either because the task reached `done` / has a `task.accept` audit row, or because
  // the run has an authoritative `run.settle` adoption row with `done` receipt.
  if (task.state === 'done' || acceptedAtOrBeforeCutoff !== null) return true;
  return firstSettle?.action === 'run.settle' && receipt?.status === 'done';
}

export function createStructuredLedgerDistiller(db: Pick<Db, 'get' | 'all'>): LedgerDistiller {
  return (context: LedgerDistillContext): LedgerDistillDraft[] => {
    const cutoffIso = epochMsToIso(context.request.at, 'at');
    const basePath = context.scope.leadId === null
      ? context.roomPath
      : `${context.roomPath}/leads/${safePathSegment(context.scope.leadId)}`;

    const taskCache = new Map<string, TaskMetaRow | null>();
    const acceptCache = new Map<string, { revision: number | null } | null>();
    const feedbackCache = new Map<string, readonly ParsedTaskFeedback[]>();
    const runExitCache = new Map<string, string | null>();
    const reviewRunCache = new Map<string, string | null>();
    const syntheticMsgCache = new Map<string, boolean>();
    const emittedFeedbackIds = new Set<string>();

    const getTaskMeta = (taskId: string): TaskMetaRow | null => {
      let cached = taskCache.get(taskId);
      if (cached === undefined) {
        cached = db.get<TaskMetaRow>(
          'SELECT id, title, state, revision, review_of_json, landing_json FROM task WHERE id = ?',
          taskId,
        ) ?? null;
        taskCache.set(taskId, cached);
      }
      return cached;
    };

    const getTaskAcceptance = (taskId: string): { revision: number | null } | null => {
      let cached = acceptCache.get(taskId);
      if (cached === undefined) {
        const row = db.get<ChangeSnippetRow>(
          `SELECT id, at, actor, task_id, run_id, action, detail_json
             FROM change
            WHERE task_id = ? AND action = 'task.accept' AND at <= ?
            ORDER BY seq DESC LIMIT 1`,
          taskId,
          cutoffIso,
        );
        if (!row) {
          cached = null;
        } else {
          const detail = parseJsonObject(row.detail_json);
          const rev = typeof detail?.revision === 'number' && Number.isInteger(detail.revision)
            ? detail.revision
            : null;
          cached = { revision: rev };
        }
        acceptCache.set(taskId, cached);
      }
      return cached;
    };

    const getTaskFeedback = (taskId: string): readonly ParsedTaskFeedback[] => {
      let cached = feedbackCache.get(taskId);
      if (cached === undefined) {
        const rows = db.all<ChangeSnippetRow>(
          `SELECT id, at, actor, task_id, run_id, action, detail_json
             FROM change
            WHERE task_id = ? AND action = 'task.feedback' AND at <= ?
            ORDER BY seq ASC`,
          taskId,
          cutoffIso,
        );
        const parsed: ParsedTaskFeedback[] = [];
        for (const row of rows) {
          const detail = parseJsonObject(row.detail_json);
          const kind = detail?.kind;
          const note = typeof detail?.note === 'string' ? detail.note.trim() : '';
          if ((kind !== 'reuse' && kind !== 'slow' && kind !== 'incorrect') || note === '') continue;
          parsed.push({
            id: row.id,
            at: row.at,
            actor: row.actor,
            kind,
            note,
            taskRevision: typeof detail?.task_revision === 'number' && Number.isInteger(detail.task_revision)
              ? detail.task_revision
              : null,
            runId: typeof row.run_id === 'string' && row.run_id !== ''
              ? row.run_id
              : typeof detail?.run_id === 'string' && detail.run_id !== ''
                ? detail.run_id
                : null,
            runRevision: typeof detail?.run_revision === 'number' && Number.isInteger(detail.run_revision)
              ? detail.run_revision
              : null,
          });
        }
        cached = parsed;
        feedbackCache.set(taskId, cached);
      }
      return cached;
    };

    const getRunExitKind = (runId: string): string | null => {
      let cached = runExitCache.get(runId);
      if (cached === undefined) {
        const row = db.get<{ exit_kind: string | null }>('SELECT exit_kind FROM run WHERE id = ?', runId);
        cached = row?.exit_kind ?? null;
        runExitCache.set(runId, cached);
      }
      return cached;
    };

    const findPassedReviewRun = (taskId: string): string | null => {
      let cached = reviewRunCache.get(taskId);
      if (cached === undefined) {
        const row = db.get<{ id: string }>(
          `SELECT r.id
             FROM task AS rt
             JOIN run AS r ON r.task_id = rt.id
            WHERE rt.project_id = ?
              AND rt.lead_id IS ?
              AND rt.review_of_json IS NOT NULL
              AND json_valid(rt.review_of_json)
              AND json_extract(rt.review_of_json, '$.task_id') = ?
              AND rt.verdict_json IS NOT NULL
              AND json_valid(rt.verdict_json)
              AND json_extract(rt.verdict_json, '$.result') = 'pass'
              AND r.state = 'ended'
              AND r.ended_at IS NOT NULL
              AND r.exit_kind IN ('completed', 'succeeded')
              AND r.ended_at <= ?
            ORDER BY r.ended_at DESC, r.id DESC
            LIMIT 1`,
          context.scope.projectId,
          context.scope.leadId,
          taskId,
          cutoffIso,
        );
        cached = row?.id ?? null;
        reviewRunCache.set(taskId, cached);
      }
      return cached;
    };

    const isSyntheticTaskLifecycleMessage = (messageId: string): boolean => {
      let cached = syntheticMsgCache.get(messageId);
      if (cached === undefined) {
        const row = db.get<{ channel: string; actor: string | null; external_id: string | null }>(
          'SELECT channel, actor, external_id FROM message WHERE id = ?',
          messageId,
        );
        const ext = row?.external_id ?? '';
        cached = row !== undefined
          && row.channel === 'internal'
          && (
            row.actor === 'runner'
            || ext.startsWith('run:')
            || ext.startsWith('input:')
            || ext.startsWith('cleanup:')
          );
        syntheticMsgCache.set(messageId, cached);
      }
      return cached;
    };

    const filterCorroboratingEvidence = (
      entries: readonly EvidenceRef[],
      primaryRunId?: string,
    ): SourceRef[] => {
      const refs: SourceRef[] = [];
      for (const entry of entries) {
        // Always retain external evidence so external taint can never be washed by filtering.
        if (entry.origin === 'external') {
          refs.push({ kind: entry.kind, sourceId: entry.sourceId });
          continue;
        }
        if (entry.kind === 'run' && entry.sourceId !== primaryRunId) {
          const exitKind = getRunExitKind(entry.sourceId);
          if (!exitKind || !SUCCEEDED_EXIT_KINDS.has(exitKind)) continue;
        }
        if (entry.kind === 'message' && isSyntheticTaskLifecycleMessage(entry.sourceId)) {
          // A run's own `tellRouter` settlement/input/cleanup notification is an echo of the same
          // lifecycle event and must never count as independent corroborating evidence.
          continue;
        }
        refs.push({ kind: entry.kind, sourceId: entry.sourceId });
      }
      return refs;
    };

    const drafts: LedgerDistillDraft[] = [];

    for (const item of context.items) {
      // 1. Structured decisions (approvals & owner revisions).
      if (item.sourceKind === 'approval') {
        if (item.answers.length === 0) continue;
        const heading = item.title?.trim() || item.questions[0] || `Approval ${item.sourceRef.sourceId}`;
        const answerSummary = item.answers.join('; ');
        const revSuffix = item.answerRevision > 0 ? ` (rev ${item.answerRevision})` : '';
        const claim = `${heading}${revSuffix}: ${answerSummary}`;

        const evidenceRefs = dedupeSourceRefs([
          item.sourceRef,
          ...(item.linkedExternalEvidence === null
            ? []
            : [{ kind: item.linkedExternalEvidence.kind, sourceId: item.linkedExternalEvidence.sourceId }]),
          ...filterCorroboratingEvidence(item.corroboratingEvidence),
        ]);

        const qaLines = item.answers.map((answer, idx) => {
          const question = item.questions[idx];
          return question ? `- Q: ${question}\n  A: ${answer}` : `- A: ${answer}`;
        });
        const bodyLines = [`# ${heading}`, ...qaLines];
        if (item.isCorrection && item.priorAnswers !== null && item.priorAnswers.length > 0) {
          bodyLines.push('', `Supersedes prior answer: ${item.priorAnswers.join('; ')}`);
        }
        bodyLines.push('', `Sources: ${evidenceRefs.map(sourceRefKey).join(', ')}`);

        drafts.push({
          targetPath: `${basePath}/decisions/${safePathSegment(item.sourceRef.sourceId)}.md`,
          kind: item.evidenceRef.origin === 'owner' ? 'owner_decision' : 'fact',
          claim,
          body: bodyLines.join('\n'),
          evidenceRefs,
          ownerConfirmationRef: item.ownerConfirmationRef ? parseSourceRefKey(item.ownerConfirmationRef.ref) : null,
          ownerOverrideRef: null,
        });
        continue;
      }

      // 2. Adopted Runs, history-evidence, and explicit task-feedback observations.
      if (item.sourceKind === 'run') {
        const runItem: LedgerRunSourceItem = item;
        const task = getTaskMeta(runItem.taskId);
        if (!task) continue;
        const narrowRun = db.get<NarrowRunRow>(
          `SELECT id, task_id, task_revision, state, exit_code, exit_kind, receipt_json, error_json
             FROM run WHERE id = ?`,
          runItem.sourceRef.sourceId,
        );
        if (!narrowRun) continue;

        const acceptance = getTaskAcceptance(runItem.taskId);
        const commits = extractNarrowRunCommits(narrowRun.receipt_json, narrowRun.error_json);
        const baseEvidenceRefs = [
          runItem.sourceRef,
          ...filterCorroboratingEvidence(runItem.corroboratingEvidence, runItem.sourceRef.sourceId),
        ];
        const passedReviewRunId = task.review_of_json === null ? findPassedReviewRun(runItem.taskId) : null;
        if (passedReviewRunId !== null && passedReviewRunId !== runItem.sourceRef.sourceId) {
          baseEvidenceRefs.push({ kind: 'run', sourceId: passedReviewRunId });
        }
        const evidenceRefs = dedupeSourceRefs(baseEvidenceRefs);
        const ownerConfirm = runItem.ownerConfirmationRef
          ? parseSourceRefKey(runItem.ownerConfirmationRef.ref)
          : null;

        // 2a. Explicit task-feedback (`reuse` -> procedure, `slow`/`incorrect` -> pitfall).
        const feedbackItems = getTaskFeedback(runItem.taskId).filter((fb) =>
          fb.runId === runItem.sourceRef.sourceId
          || (fb.runId === null && (fb.taskRevision === null || fb.taskRevision === runItem.taskRevision)),
        );
        const markedIncorrect = feedbackItems.some((fb) => fb.kind === 'incorrect');

        for (const fb of feedbackItems) {
          if (emittedFeedbackIds.has(fb.id)) continue;
          emittedFeedbackIds.add(fb.id);
          const kind: CandidateKind = fb.kind === 'reuse' ? 'procedure' : 'pitfall';
          const claim = `[${fb.kind}] ${runItem.taskTitle} (rev ${runItem.taskRevision}): ${firstNonEmptyLine(fb.note)}`;
          const bodyLines = [
            `# ${runItem.taskTitle} (${fb.kind})`,
            '',
            fb.note,
            '',
            `- Task: ${runItem.taskId} (rev ${runItem.taskRevision})`,
            `- Run: ${runItem.sourceRef.sourceId}`,
            `- Feedback: ${fb.id} (${fb.kind})`,
            ...(commits.length > 0 ? [`- Commits: ${commits.join(', ')}`] : []),
            `- Sources: ${evidenceRefs.map(sourceRefKey).join(', ')}`,
          ];
          drafts.push({
            targetPath: `${basePath}/feedback/${safePathSegment(fb.id)}.md`,
            kind,
            claim,
            body: bodyLines.join('\n'),
            evidenceRefs,
            ownerConfirmationRef: ownerConfirm,
            ownerOverrideRef: null,
          });
        }

        // 2b. Adopted Run / history-evidence conclusion (skipped if marked incorrect or unadopted).
        if (markedIncorrect) continue;
        if (!isRunAdopted(db, narrowRun, task, acceptance)) continue;
        const reportText = runItem.report?.text.trim() ?? '';
        const summaryText = runItem.summary?.trim() ?? '';
        if (reportText === '' && summaryText === '') continue;

        const claim = summaryText !== ''
          ? summaryText
          : firstNonEmptyLine(reportText) || runItem.taskTitle;
        const primaryBody = reportText !== '' ? reportText : summaryText;
        const bodyLines = [
          `# ${runItem.taskTitle}`,
          '',
          primaryBody,
          '',
          `- Task: ${runItem.taskId} (rev ${runItem.taskRevision})`,
          `- Run: ${runItem.sourceRef.sourceId}`,
          ...(commits.length > 0 ? [`- Commits: ${commits.join(', ')}`] : []),
          `- Sources: ${evidenceRefs.map(sourceRefKey).join(', ')}`,
        ];

        drafts.push({
          targetPath: `${basePath}/tasks/${safePathSegment(runItem.taskId)}.md`,
          kind: 'fact',
          claim,
          body: bodyLines.join('\n'),
          evidenceRefs,
          ownerConfirmationRef: ownerConfirm,
          ownerOverrideRef: null,
        });
      }

      // 3. Plain chat messages are not independently promoted to Wiki pages in v1; they still act
      //    as corroborating evidence and owner-confirmation originals on tasks/approvals.
    }

    return drafts;
  };
}

// ------------------------------------------------------------------------------------------------
// Markdown rendering & error classification for live `wiki.submitUpdate`
// ------------------------------------------------------------------------------------------------

function renderConsolidatedPageMarkdown(
  request: WikiCommitRequest,
  scope: { readonly projectId: string; readonly leadId: string | null },
): string {
  const body = request.body.trim();
  const h1 = /^#\s+(.+)$/m.exec(body)?.[1]?.trim();
  const title = h1 && h1.length > 0
    ? h1.slice(0, 160)
    : request.targetPath.replace(/\.md$/i, '').split('/').at(-1) ?? 'Consolidation';
  const summaryLines = body
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line !== '' && !line.startsWith('#'));
  const summary = (summaryLines[0] ?? title).slice(0, 200);
  const owner = scope.leadId ? `consolidation:${scope.leadId}` : CONSOLIDATION_ACTOR;

  const fmLines = [
    '---',
    `title: ${JSON.stringify(title)}`,
    `summary: ${JSON.stringify(summary)}`,
    `owner: ${JSON.stringify(owner)}`,
    `scope: ${JSON.stringify(scope.projectId)}`,
    'status: active',
    ...(request.sourceRefKeys.length > 0
      ? ['sources:', ...request.sourceRefKeys.map((ref) => `  - ${JSON.stringify(ref)}`)]
      : []),
    '---',
  ];
  return `${fmLines.join('\n')}\n\n${body}\n`;
}

// ------------------------------------------------------------------------------------------------
// Live Wiki consolidation coordinator
// ------------------------------------------------------------------------------------------------

export function createWikiConsolidation(options: WikiConsolidationOptions) {
  const { db, write, wiki } = options;
  const clock: Clock = options.clock ?? Date.now;
  const log = options.log ?? (() => {});
  const batchLimit = (): number => {
    const raw = options.batchLimit?.() ?? DEFAULT_CONSOLIDATION_BATCH_LIMIT;
    return Number.isInteger(raw) && raw >= 1 ? raw : DEFAULT_CONSOLIDATION_BATCH_LIMIT;
  };

  // Transparent `Db.reopen()` support: wrap `Db` methods and rebind store/reader instances
  // whenever `db.sqlite` swaps after degraded recovery or restore.
  const boundDb: ConsolidationDb = {
    get: <T>(sql: string, ...params: SQLInputValue[]): T | undefined => db.get<T>(sql, ...params),
    all: <T>(sql: string, ...params: SQLInputValue[]): T[] => db.all<T>(sql, ...params),
    run: (sql: string, ...params: SQLInputValue[]): void => {
      db.run(sql, ...params);
    },
    savepoint: <T>(fn: () => T): T => (db.sqlite.isTransaction ? db.savepoint(fn) : write(() => db.savepoint(fn))),
  };

  const distiller: LedgerDistiller = options.distill ?? createStructuredLedgerDistiller(boundDb);
  let boundSqlite = db.sqlite;
  let rawStore: ConsolidationStore = createLedgerConsolidationStore(boundDb);
  let rawReader: LedgerConsolidationSourceReader = createLedgerConsolidationSourceReader(boundDb, {
    distill: distiller,
  });

  const ensureBound = () => {
    const live = db.sqlite;
    if (boundSqlite !== live) {
      boundSqlite = live;
      rawStore = createLedgerConsolidationStore(boundDb);
      rawReader = createLedgerConsolidationSourceReader(boundDb, { distill: distiller });
    }
    return { store: rawStore, reader: rawReader };
  };

  const storeProxy: ConsolidationStore = new Proxy({} as ConsolidationStore, {
    get(_target, prop) {
      const active = ensureBound().store;
      const value = Reflect.get(active, prop, active);
      return typeof value === 'function' ? value.bind(active) : value;
    },
  });

  const readerProxy: LedgerConsolidationSourceReader = new Proxy({} as LedgerConsolidationSourceReader, {
    get(_target, prop) {
      const active = ensureBound().reader;
      const value = Reflect.get(active, prop, active);
      return typeof value === 'function' ? value.bind(active) : value;
    },
  });

  // In-process single-flight coalescing per `(vaultId, operationKey)` so concurrent nightly /
  // pre_compact / pre_archive runs never race into duplicate Git commits.
  const inFlightCommits = new Map<string, Promise<WikiCommitOutcome>>();
  const activeOps = new Set<Promise<unknown>>();
  let drainInFlight: Promise<PreArchiveDrainReport> | null = null;
  let pendingKick: NodeJS.Immediate | null = null;
  let stopped = false;

  const trackOp = <T>(work: Promise<T>): Promise<T> => {
    activeOps.add(work);
    void work.finally(() => activeOps.delete(work));
    return work;
  };

  function findWikiCommitSha(vaultId: string, operationKey: string): string | null {
    const row = db.get<{ commit_sha: string }>(
      'SELECT commit_sha FROM wiki_commit WHERE vault_id = ? AND operation_key = ? LIMIT 1',
      vaultId,
      operationKey,
    );
    return row?.commit_sha ?? null;
  }

  function createLiveWikiPort(scope: { readonly projectId: string; readonly leadId: string | null }): WikiCommitPort {
    return {
      async commit(request: WikiCommitRequest): Promise<WikiCommitOutcome> {
        if (db.sqlite.isTransaction) {
          throw new Error('Wiki consolidation Git write must execute outside any SQLite transaction');
        }
        const opSlotKey = `${request.vaultId}|${request.operationKey}`;
        const existingFlight = inFlightCommits.get(opSlotKey);
        if (existingFlight) return existingFlight;

        const work = (async (): Promise<WikiCommitOutcome> => {
          // 1. Reconcile against `wiki_commit` first (crash window after Git commit + wiki_commit
          //    before `consolidation_attempt`/cursor update). Zero Git writes when already landed.
          const alreadyInLedger = findWikiCommitSha(request.vaultId, request.operationKey);
          if (alreadyInLedger !== null) {
            return { status: 'committed', commitSha: alreadyInLedger };
          }

          // 2. Check existing attempt status: if a prior write ended `indeterminate`, reconcile
          //    against `wiki_commit` + Git trailer only — never blindly retry into a second commit.
          const prior = ensureBound().store.findSubmission(request.vaultId, request.contentDigest);
          if (prior?.status === 'indeterminate') {
            try {
              const reconciled = await wiki.reconcileOperationKey(
                request.vaultId,
                request.targetPath,
                request.operationKey,
                { actor: CONSOLIDATION_ACTOR },
              );
              if (reconciled.found && reconciled.commit) {
                return { status: 'committed', commitSha: reconciled.commit };
              }
            } catch (err) {
              return {
                status: 'indeterminate',
                message: `reconciliation failed for indeterminate attempt: ${err instanceof Error ? err.message : String(err)}`,
              };
            }
            return {
              status: 'indeterminate',
              message: 'previous consolidation write is indeterminate and not reconciled in wiki_commit',
            };
          }

          // 3. Also check Git trailer recovery before starting a fresh write so a crash between
          //    Git commit and `wiki_commit` insertion claims the existing Git revision cleanly.
          try {
            const recovered = await wiki.reconcileOperationKey(
              request.vaultId,
              request.targetPath,
              request.operationKey,
              { actor: CONSOLIDATION_ACTOR },
            );
            if (recovered.found && recovered.commit) {
              return { status: 'committed', commitSha: recovered.commit };
            }
          } catch (err) {
            if (err instanceof InputError) {
              return { status: 'transient_error', message: err.message };
            }
            return {
              status: 'indeterminate',
              message: `reconcileOperationKey failed: ${err instanceof Error ? err.message : String(err)}`,
            };
          }

          if (options.testHooks?.beforeWikiCommit) {
            await options.testHooks.beforeWikiCommit(request);
          }

          // 4. Read current page CAS metadata from the published SQL index (outside any transaction).
          let vaultPublishedCommit: string | null;
          try {
            vaultPublishedCommit = wiki.getVault(request.vaultId).published_commit;
          } catch (err) {
            return {
              status: 'transient_error',
              message: err instanceof Error ? err.message : String(err),
            };
          }
          if (!vaultPublishedCommit) {
            return { status: 'transient_error', message: 'Wiki vault has no published commit yet' };
          }
          const pageRow = db.get<{ commit_sha: string; content_sha256: string; mutation_version: number }>(
            'SELECT commit_sha, content_sha256, mutation_version FROM wiki_page WHERE vault_id = ? AND path = ?',
            request.vaultId,
            request.targetPath,
          );
          const markdown = renderConsolidatedPageMarkdown(request, scope);
          const rationale = `wiki consolidation (${request.kind}): ${request.sourceRefKeys.join(', ')}`;

          let appliedCommit: string;
          try {
            const applied = await wiki.submitUpdate(
              {
                vault_id: request.vaultId,
                project_id: scope.projectId,
                path: request.targetPath,
                new_content: markdown,
                rationale,
                operation_key: request.operationKey,
                proposed_by: scope.leadId ? `consolidation:${scope.leadId}` : CONSOLIDATION_ACTOR,
                source: CONSOLIDATION_ACTOR,
                ...(pageRow
                  ? {
                      base_commit: pageRow.commit_sha,
                      base_content_sha256: pageRow.content_sha256,
                      base_mutation_version: pageRow.mutation_version,
                    }
                  : {
                      base_commit: vaultPublishedCommit,
                    }),
              },
              { actor: CONSOLIDATION_ACTOR },
            );
            appliedCommit = applied.commit;
          } catch (err) {
            // Re-check `wiki_commit` in case the commit actually landed before a post-commit error.
            const landedAfterError = findWikiCommitSha(request.vaultId, request.operationKey);
            if (landedAfterError !== null) {
              return { status: 'committed', commitSha: landedAfterError };
            }
            if (err instanceof InputError) {
              // Deterministic pre-commit rejection (CAS stale_snapshot, locked section, secrets,
              // read-only/dirty worktree, authorization denial): no Git commit was created.
              log(`Wiki 整理写入拒绝（${request.targetPath} @ ${request.vaultId}）：${err.message}`);
              return { status: 'transient_error', message: err.message };
            }
            // Any I/O, Git process, degraded-ledger, or unknown error leaves commit fate uncertain.
            const msg = err instanceof Error ? err.message : String(err);
            log(`Wiki 整理写入结果未明（${request.targetPath} @ ${request.vaultId}）：${msg}`);
            return {
              status: 'indeterminate',
              message: msg,
            };
          }
          // Fired after `wiki.submitUpdate` commits and outside its catch block so tests can
          // simulate a hard crash between Git/wiki_commit persistence and attempt/cursor writeback.
          options.testHooks?.afterWikiCommit?.(request, appliedCommit);
          return { status: 'committed', commitSha: appliedCommit };
        })();

        inFlightCommits.set(opSlotKey, work);
        try {
          return await work;
        } finally {
          if (inFlightCommits.get(opSlotKey) === work) inFlightCommits.delete(opSlotKey);
        }
      },
    };
  }

  function writableVaultIdsForProject(projectId: string, requestedVaultIds?: readonly string[]): string[] {
    const grants = wiki.projectVaultGrants(projectId)
      .filter((vault) => (vault.own_room_writable || vault.write_path_prefixes.length > 0) && vault.published_commit !== null);
    const allowed = new Set(grants.map((vault) => vault.id));
    if (requestedVaultIds !== undefined) {
      return [...new Set(requestedVaultIds)].filter((id) => allowed.has(id)).sort();
    }
    return [...allowed].sort();
  }

  async function runOneScopeVault(input: {
    readonly mode: ConsolidationMode;
    readonly projectId: string;
    readonly leadId: string | null;
    readonly vaultId: string;
    readonly threadId: string | null;
    readonly limit: number;
  }): Promise<AgentVaultConsolidationRun> {
    const agentId = agentIdForScope(input.projectId, input.leadId);
    const roomPath = `projects/${input.projectId}`;
    try {
      if (stopped || !db.isOpen) {
        return {
          agentId,
          projectId: input.projectId,
          leadId: input.leadId,
          vaultId: input.vaultId,
          mode: input.mode,
          threadId: input.threadId,
          result: null,
          error: 'service stopping or ledger closed',
        };
      }
      if (!db.mayWriteProject(input.projectId)) {
        return {
          agentId,
          projectId: input.projectId,
          leadId: input.leadId,
          vaultId: input.vaultId,
          mode: input.mode,
          threadId: input.threadId,
          result: null,
          error: 'project ownership is not writable on this host',
        };
      }
      const { store, reader } = ensureBound();
      const result = await runConsolidation(
        {
          mode: input.mode,
          agentId,
          vaultId: input.vaultId,
          threadId: input.threadId,
          roomPath,
          limit: input.limit,
        },
        {
          clock,
          store,
          reader,
          wiki: createLiveWikiPort({ projectId: input.projectId, leadId: input.leadId }),
        },
      );
      return {
        agentId,
        projectId: input.projectId,
        leadId: input.leadId,
        vaultId: input.vaultId,
        mode: input.mode,
        threadId: input.threadId,
        result,
        error: null,
      };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      if (!(err instanceof DegradedError)) {
        log(`Wiki 整理（${input.mode} ${agentId} @ ${input.vaultId}）失败（已隔离）：${message}`);
      }
      return {
        agentId,
        projectId: input.projectId,
        leadId: input.leadId,
        vaultId: input.vaultId,
        mode: input.mode,
        threadId: input.threadId,
        result: null,
        error: message,
      };
    }
  }

  async function consolidateSingleThread(input: {
    readonly mode: 'pre_compact' | 'pre_archive';
    readonly projectId: string;
    readonly leadId?: string | null;
    readonly threadId: string;
    readonly vaultIds?: readonly string[];
    readonly limit?: number;
  }): Promise<SingleThreadConsolidationReport> {
    const leadId = input.leadId ?? null;
    const agentId = agentIdForScope(input.projectId, leadId);
    const limit = input.limit ?? batchLimit();
    let vaultIds: string[] = [];
    try {
      if (!stopped && db.isOpen && db.mayWriteProject(input.projectId)) {
        vaultIds = writableVaultIdsForProject(input.projectId, input.vaultIds);
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      log(`Wiki 整理（${input.mode} ${agentId}）查询可写知识库失败（已隔离）：${message}`);
      return {
        mode: input.mode,
        agentId,
        projectId: input.projectId,
        leadId,
        threadId: input.threadId,
        runs: [{
          agentId,
          projectId: input.projectId,
          leadId,
          vaultId: '',
          mode: input.mode,
          threadId: input.threadId,
          result: null,
          error: message,
        }],
        allTerminal: false,
      };
    }

    const runs: AgentVaultConsolidationRun[] = [];
    for (const vaultId of vaultIds) {
      if (stopped) break;
      runs.push(await runOneScopeVault({
        mode: input.mode,
        projectId: input.projectId,
        leadId,
        vaultId,
        threadId: input.threadId,
        limit,
      }));
    }
    const allTerminal = !stopped && runs.every((run) => run.error === null && run.result?.pending === null);
    return {
      mode: input.mode,
      agentId,
      projectId: input.projectId,
      leadId,
      threadId: input.threadId,
      runs,
      allTerminal,
    };
  }

  function listPendingPreArchiveIntents(maxItems: number): { key: string; intent: PreArchiveIntent | null }[] {
    if (stopped || !db.isOpen) return [];
    const rows = db.all<{ key: string; value_json: string }>(
      `SELECT key, value_json FROM setting
        WHERE key LIKE ?
        ORDER BY created_at ASC, key ASC
        LIMIT ?`,
      `${PRE_ARCHIVE_INTENT_PREFIX}%`,
      maxItems,
    );
    return rows.map((row) => {
      const parsed = parseJsonObject(row.value_json);
      if (
        parsed?.version === 1
        && parsed.mode === 'pre_archive'
        && typeof parsed.task_id === 'string' && parsed.task_id !== ''
        && typeof parsed.project_id === 'string' && parsed.project_id !== ''
        && typeof parsed.thread_id === 'string' && parsed.thread_id !== ''
        && typeof parsed.archived_at === 'string'
      ) {
        return {
          key: row.key,
          intent: {
            version: 1,
            mode: 'pre_archive',
            task_id: parsed.task_id,
            project_id: parsed.project_id,
            lead_id: typeof parsed.lead_id === 'string' && parsed.lead_id !== '' ? parsed.lead_id : null,
            thread_id: parsed.thread_id,
            archived_at: parsed.archived_at,
          },
        };
      }
      return { key: row.key, intent: null };
    });
  }

  async function drainPreArchiveIntents(opts: { readonly limit?: number } = {}): Promise<PreArchiveDrainReport> {
    if (drainInFlight) return drainInFlight;
    const work = trackOp((async (): Promise<PreArchiveDrainReport> => {
      if (stopped || !db.isOpen || db.sqlite.isTransaction) {
        return { processed: 0, cleared: 0, deferred: 0, reports: [] };
      }
      const entries = listPendingPreArchiveIntents(opts.limit ?? DEFAULT_DRAIN_BATCH);
      const reports: SingleThreadConsolidationReport[] = [];
      let cleared = 0;
      let deferred = 0;

      for (const entry of entries) {
        if (stopped || !db.isOpen) {
          deferred += 1;
          continue;
        }
        const intent = entry.intent;
        if (intent === null) {
          try {
            write(() => db.run('DELETE FROM setting WHERE key = ?', entry.key));
            cleared += 1;
          } catch {
            deferred += 1;
          }
          continue;
        }
        const taskExists = db.get<{ id: string }>(
          'SELECT id FROM task WHERE id = ? AND project_id = ?',
          intent.task_id,
          intent.project_id,
        );
        if (!taskExists) {
          try {
            write(() => db.run('DELETE FROM setting WHERE key = ?', entry.key));
            cleared += 1;
          } catch {
            deferred += 1;
          }
          continue;
        }
        if (!db.mayWriteProject(intent.project_id)) {
          deferred += 1;
          continue;
        }
        const report = await consolidateSingleThread({
          mode: 'pre_archive',
          projectId: intent.project_id,
          leadId: intent.lead_id,
          threadId: intent.thread_id,
        });
        reports.push(report);
        if (report.allTerminal) {
          try {
            write(() => db.run('DELETE FROM setting WHERE key = ?', entry.key));
            cleared += 1;
          } catch {
            deferred += 1;
          }
        } else {
          deferred += 1;
        }
      }

      return { processed: entries.length, cleared, deferred, reports };
    })());

    drainInFlight = work;
    try {
      return await work;
    } finally {
      if (drainInFlight === work) drainInFlight = null;
    }
  }

  function listActiveAgentScopes(): { projectId: string; leadId: string | null }[] {
    const projects = db.all<{ id: string }>(
      'SELECT id FROM project WHERE archived_at IS NULL ORDER BY id ASC',
    );
    const scopes: { projectId: string; leadId: string | null }[] = [];
    for (const proj of projects) {
      if (!db.mayWriteProject(proj.id)) continue;
      scopes.push({ projectId: proj.id, leadId: null });
      const leads = db.all<{ id: string }>(
        `SELECT id FROM project_lead
          WHERE project_id = ? AND state != 'retired'
          ORDER BY id ASC`,
        proj.id,
      );
      for (const lead of leads) {
        scopes.push({ projectId: proj.id, leadId: lead.id });
      }
    }
    return scopes;
  }

  async function runNightly(opts: {
    readonly limit?: number;
    readonly agentIds?: readonly string[];
    readonly vaultIds?: readonly string[];
  } = {}): Promise<NightlyConsolidationReport> {
    return trackOp((async (): Promise<NightlyConsolidationReport> => {
      const at = clock();
      const drainedPreArchive = await drainPreArchiveIntents();
      if (stopped || !db.isOpen) {
        return { at, drainedPreArchive, runs: [] };
      }

      const limit = opts.limit ?? batchLimit();
      const allowedAgents = opts.agentIds ? new Set(opts.agentIds) : null;
      const scopes = listActiveAgentScopes();
      const runs: AgentVaultConsolidationRun[] = [];

      for (const scope of scopes) {
        if (stopped || !db.isOpen) break;
        const agentId = agentIdForScope(scope.projectId, scope.leadId);
        if (allowedAgents !== null && !allowedAgents.has(agentId)) continue;
        let vaultIds: string[];
        try {
          vaultIds = writableVaultIdsForProject(scope.projectId, opts.vaultIds);
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          log(`Wiki 整理（nightly ${agentId}）查询可写知识库失败（已隔离）：${message}`);
          runs.push({
            agentId,
            projectId: scope.projectId,
            leadId: scope.leadId,
            vaultId: '',
            mode: 'nightly',
            threadId: null,
            result: null,
            error: message,
          });
          continue;
        }
        for (const vaultId of vaultIds) {
          if (stopped || !db.isOpen) break;
          runs.push(await runOneScopeVault({
            mode: 'nightly',
            projectId: scope.projectId,
            leadId: scope.leadId,
            vaultId,
            threadId: null,
            limit,
          }));
        }
      }

      return { at, drainedPreArchive, runs };
    })());
  }

  function kickPreArchive(): void {
    if (stopped || pendingKick !== null) return;
    pendingKick = setImmediate(() => {
      pendingKick = null;
      if (stopped || !db.isOpen || db.sqlite.isTransaction) return;
      void drainPreArchiveIntents().catch((err: unknown) => {
        if (!stopped) log(`归档前 Wiki 整理排水失败（已隔离）：${String(err)}`);
      });
    });
    pendingKick.unref();
  }

  function cancel(): void {
    stopped = true;
    if (pendingKick !== null) {
      clearImmediate(pendingKick);
      pendingKick = null;
    }
  }

  async function waitForIdle(): Promise<void> {
    if (pendingKick !== null) {
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
    while (activeOps.size > 0) {
      await Promise.allSettled([...activeOps]);
    }
  }

  async function stop(): Promise<void> {
    cancel();
    await waitForIdle();
  }

  return {
    store: storeProxy,
    reader: readerProxy,
    runNightly,
    consolidatePreCompact(input: {
      readonly projectId: string;
      readonly leadId?: string | null;
      readonly segmentId: string;
      readonly vaultIds?: readonly string[];
      readonly limit?: number;
    }): Promise<SingleThreadConsolidationReport> {
      return trackOp(consolidateSingleThread({
        mode: 'pre_compact',
        projectId: input.projectId,
        leadId: input.leadId,
        threadId: `segment:${input.segmentId}`,
        vaultIds: input.vaultIds,
        limit: input.limit,
      }));
    },
    consolidatePreArchive(input: {
      readonly projectId: string;
      readonly leadId?: string | null;
      readonly taskId: string;
      readonly vaultIds?: readonly string[];
      readonly limit?: number;
    }): Promise<SingleThreadConsolidationReport> {
      return trackOp(consolidateSingleThread({
        mode: 'pre_archive',
        projectId: input.projectId,
        leadId: input.leadId,
        threadId: `task:${input.taskId}`,
        vaultIds: input.vaultIds,
        limit: input.limit,
      }));
    },
    drainPreArchiveIntents,
    kickPreArchive,
    listPendingPreArchiveIntents: (maxItems = DEFAULT_DRAIN_BATCH) => listPendingPreArchiveIntents(maxItems),
    waitForIdle,
    cancel,
    stop,
  };
}

export type WikiConsolidationService = ReturnType<typeof createWikiConsolidation>;
