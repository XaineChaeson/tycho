// Project a run from causal evidence. Never match by wall-clock proximity, page title,
// mutable trigger definitions, model output, or the commit returned by an identical write.
import { type Ctx, type Db, writeChange } from './db.ts';
import type { ConsolidationResult } from './consolidation.ts';
import { InputError } from './errors.ts';
import { ulid } from './ids.ts';
import { redactRecoveryText } from './router-call-text.ts';
import { hasWikiSecret } from './wiki-secrets.ts';
import {
  wikiPathRoom,
  parseWikiMarkdown,
  wikiPageReadableByProject,
  wikiProjectReachesPath,
  type WikiLintReport,
} from '../shared/wiki.ts';
import type { WikiOperationStatus, WikiRun, WikiRunDiff, WikiRunOperation, WikiRunPage } from '../shared/wiki-runs.ts';

type Write = <T>(fn: () => T) => T;
const sha = /^[0-9a-f]{40}$/;

export function patrolEvidence(
  sync: boolean,
  lint: WikiLintReport | null,
  snapshot: string | null,
  syncError: string | null,
  pushError: string | null,
) {
  const findings: Record<string, number> = {};
  for (const issue of lint?.issues ?? []) findings[issue.code] = (findings[issue.code] ?? 0) + 1;
  return {
    rule: 1,
    sync,
    snapshot: lint?.commit_sha ?? snapshot,
    findings,
    status: !lint ? 'failed' : syncError ? 'sync_failed' : pushError ? 'push_failed' : 'completed',
  };
}

function reason(text: string, fallback: WikiOperationStatus): WikiOperationStatus {
  if (/stale_snapshot/.test(text)) return 'conflict';
  if (/锁定/.test(text)) return 'locked';
  if (/凭据不能写入/.test(text)) return 'secret';
  if (/授权|权限|房间|只读/.test(text)) return 'denied';
  if (/未提交修改/.test(text)) return 'dirty';
  return fallback;
}

export async function observeWikiWrite<T>(
  db: Db,
  write: Write,
  ctx: Ctx,
  run: () => Promise<T>,
  revert?: { vault: string; commit: string },
): Promise<T> {
  try {
    return await run();
  } catch (error) {
    if (!db.isOpen || !(error instanceof InputError)) throw error;
    if (revert && sha.test(revert.commit)) {
      write(() =>
        writeChange(db, 'wiki.revert.refused', ctx, {}, { ...revert, status: reason(error.message, 'failed') }),
      );
    } else if (ctx.toolCallId) {
      write(() => writeChange(db, 'wiki.write.refused', ctx, {}, { status: reason(error.message, 'failed') }));
    }
    throw error;
  }
}

export function consolidationEvidence(
  db: Db,
  write: Write,
  input: {
    projectId: string;
    leadId: string | null;
    vaultId: string;
    mode: string;
    limit: number;
    threadId: string | null;
  },
) {
  const run = ulid();
  const ctx = { actor: 'consolidation' };
  write(() =>
    writeChange(
      db,
      'wiki.run',
      ctx,
      {},
      {
        run,
        rule: 1,
        source: input.mode,
        project: input.projectId,
        lead: input.leadId,
        vault_id: input.vaultId,
        limit: input.limit,
        thread: input.threadId,
      },
    ),
  );
  return {
    run,
    finish(result?: ConsolidationResult) {
      const operations = result?.outcomes.map((o) => {
        if (
          o.commitSha &&
          db.get(
            `SELECT 1 FROM change WHERE action='wiki.write.skipped'
          AND json_extract(detail_json,'$.run')=? AND json_extract(detail_json,'$.key')=?`,
            run,
            o.operationKey,
          )
        ) {
          return { kind: o.kind, evidence: o.evidenceDistinctCount, status: 'unchanged' };
        }
        return {
          kind: o.kind,
          evidence: o.evidenceDistinctCount,
          status: o.disposition === 'transient_error' ? reason(o.detail, o.disposition) : o.disposition,
          ...(o.commitSha ? { commit: o.commitSha, key: o.operationKey } : {}),
        };
      });
      write(() => writeChange(db, 'wiki.run.end', ctx, {}, { run, status: result?.status ?? 'failed', operations }));
    },
  };
}

type Access = { path_prefixes: string[]; pinned_commit: string | null };
type Commit = { parent_sha: string | null; paths_json: string };
type Change = { seq: number; id: string; actor: string; at: string; action: string; detail_json: string };
type Facts = Partial<WikiRun> & { run?: string; vault_id?: string; checked_pages?: number; commit?: string };
const facts = (row: Change): Facts => {
  try {
    return JSON.parse(row.detail_json) ?? {};
  } catch {
    return {};
  }
};

export function createWikiRuns(
  db: Db,
  ports: {
    access: (vault: string, project: string) => Access | null;
    read: (vault: string, commit: string, path: string) => Promise<string | null>;
  },
) {
  function lookup(vault: string, commit: string) {
    return sha.test(commit)
      ? db.get<Commit>(
          'SELECT parent_sha, paths_json FROM wiki_commit WHERE vault_id=? AND commit_sha=?',
          vault,
          commit,
        )
      : undefined;
  }

  function authorized(vault: string, project: string, row: Commit) {
    const access = ports.access(vault, project);
    if (!access || access.pinned_commit) return false;
    const paths = JSON.parse(row.paths_json) as string[];
    return paths.length === 1 && wikiProjectReachesPath(paths[0]!, project, access.path_prefixes);
  }

  function operation(vault: string, commit: string, project?: string): WikiRunOperation {
    const row = lookup(vault, commit);
    if (!row) return { status: 'unknown' };
    if (project && !authorized(vault, project, row)) return { status: 'denied' };
    const reversals = db
      .all<{ commit_sha: string }>(
        `WITH RECURSIVE chain(id, depth) AS (
      SELECT ?, 0 UNION ALL SELECT c.commit_sha, depth+1 FROM chain JOIN wiki_commit c
      ON c.vault_id=? AND c.reverts_sha=chain.id WHERE depth<64
    ) SELECT id AS commit_sha FROM chain WHERE depth>0 ORDER BY depth`,
        commit,
        vault,
      )
      .map((r) => r.commit_sha);
    const issue = !reversals.length
      ? db.get<{ status: WikiOperationStatus }>(
          `SELECT json_extract(detail_json,'$.status') AS status
      FROM change WHERE action='wiki.revert.refused' AND json_extract(detail_json,'$.vault')=?
      AND json_extract(detail_json,'$.commit')=? ORDER BY seq DESC LIMIT 1`,
          vault,
          commit,
        )
      : undefined;
    const path = (JSON.parse(row.paths_json) as string[])[0];
    return {
      status: 'committed',
      vault,
      commit,
      reversals,
      revert_issue: issue?.status,
      scope: path ? (wikiPathRoom(path) ? 'private' : 'sharedPage') : undefined,
    };
  }

  function history(vault: string, cursor?: string | null): WikiRunPage {
    const before = cursor ? Number(cursor) : Number.MAX_SAFE_INTEGER;
    if (!Number.isSafeInteger(before) || before <= 0) throw new InputError('记录位置无效');
    const rows = db.all<Change>(
      `SELECT seq,id,actor,at,action,detail_json FROM change
      WHERE action IN ('wiki.run','wiki.patrol','wiki.patrol_lagging') AND seq<?
      AND json_valid(detail_json) AND json_extract(detail_json,'$.vault_id')=? ORDER BY seq DESC LIMIT 11`,
      before,
      vault,
    );
    const more = rows.length > 10;
    if (more) rows.pop();
    const runs = rows.map((row): WikiRun => {
      const item = facts(row);
      const base = { id: row.id, at: row.at, rule: item.rule ?? null };
      if (row.action !== 'wiki.run') {
        return {
          ...base,
          source: row.actor === 'timer' ? 'timer' : 'manual',
          snapshot: item.snapshot ?? null,
          sync: item.sync,
          checked: item.checked_pages ?? null,
          issues: item.issues ?? null,
          findings: item.findings,
          status: item.status ?? (row.action === 'wiki.patrol_lagging' ? 'failed' : 'unknown'),
          operations: [],
        };
      }
      const done = db.get<Change>(
        `SELECT detail_json FROM change WHERE action='wiki.run.end'
        AND seq>? AND json_extract(detail_json,'$.run')=? ORDER BY seq LIMIT 1`,
        row.seq,
        item.run!,
      );
      const end = done && facts(done);
      const operations: WikiRunOperation[] = (end?.operations ?? []).map((op: WikiRunOperation & { key?: string }) => {
        const { kind, evidence, status } = op;
        if (!op.commit) return { kind, evidence, status };
        const matched = db.get(
          'SELECT 1 FROM wiki_commit WHERE vault_id=? AND commit_sha=? AND operation_key=?',
          vault,
          op.commit,
          op.key!,
        );
        return { kind, evidence, ...(matched ? operation(vault, op.commit) : { status: 'unknown' as const }) };
      });
      // Prefer the publication transaction. Only rely on an intent when recovery
      // found the operation in Git and there is no other publishing run.
      if (!end?.operations) {
        const landed = db.all<{ commit_sha: string }>(
          `SELECT DISTINCT c.commit_sha FROM change x
          JOIN wiki_commit c ON c.vault_id=? AND c.operation_key=json_extract(x.detail_json,'$.key')
          WHERE x.action='wiki.run.intent' AND x.seq>? AND json_extract(x.detail_json,'$.run')=?
          AND json_extract(x.detail_json,'$.vault_id')=? AND NOT EXISTS (
            SELECT 1 FROM change pub WHERE pub.action='wiki.commit'
            AND json_extract(pub.detail_json,'$.vault_id')=c.vault_id
            AND json_extract(pub.detail_json,'$.commit')=c.commit_sha
            AND json_extract(pub.detail_json,'$.run') IS NOT ?
          ) ORDER BY x.seq`,
          vault,
          row.seq,
          item.run!,
          vault,
          item.run!,
        );
        for (const c of landed) operations.push(operation(vault, c.commit_sha));
      }
      return {
        ...base,
        source: item.source!,
        project: item.project,
        lead: item.lead,
        limit: item.limit,
        status: end?.status ?? 'unknown',
        operations,
      };
    });
    return { runs, next_cursor: more ? String(rows.at(-1)!.seq) : null };
  }

  function scheduled(project: string, id: string): WikiRun {
    const fire = db.get<{
      created_at: string;
      revision: number | null;
      message_id: string | null;
      state: string | null;
      outcome: string;
      merged_count: number;
    }>(
      `SELECT f.created_at,f.revision,f.message_id,m.state,f.outcome,f.merged_count FROM trigger_fire f
       LEFT JOIN message m ON m.id=f.message_id AND m.project_id=f.project_id
       WHERE f.id=? AND f.project_id=? AND f.trigger_id IS NOT NULL`,
      id,
      project,
    );
    if (!fire) throw new InputError('找不到这次触发记录');
    const result: WikiRun = {
      id,
      source: 'schedule',
      project,
      at: fire.created_at,
      rule: fire.revision,
      status: 'unknown',
      shared: fire.merged_count > 1 || fire.outcome === 'merged',
      operations: [],
    };
    if (fire.outcome === 'missed' || fire.outcome === 'expired' || fire.outcome === 'replaced') {
      return { ...result, status: fire.outcome };
    }
    if (!fire.message_id || !fire.state) return result;
    const calls = db.all<{ id: string; name: string; result_state: string | null; batch: number }>(
      `
      SELECT id,name,result_state,json_array_length(message_ids_json) AS batch FROM router_call
      WHERE project_id=? AND name IN ('write_wiki','list_wiki','read_wiki','search_wiki')
      AND (message_id=? OR EXISTS (SELECT 1 FROM json_each(message_ids_json) WHERE value=?))
      ORDER BY started_at,id`,
      project,
      fire.message_id,
      fire.message_id,
    );
    result.shared ||=
      calls.some((c) => c.batch > 1) ||
      !!db.get('SELECT 1 FROM trigger_fire WHERE message_id=? AND id<>?', fire.message_id, id);
    result.operations = calls.map((call): WikiRunOperation => {
      const event = db.get<Change>(
        `SELECT action,detail_json FROM change WHERE tool_call_id=?
        AND action IN ('wiki.commit','wiki.write.refused','wiki.write.skipped') ORDER BY seq LIMIT 1`,
        call.id,
      );
      if (event) {
        const data = facts(event);
        if (event.action === 'wiki.commit') return operation(data.vault_id!, data.commit!, project);
        return { status: data.status as WikiOperationStatus };
      }
      if (call.result_state === 'refused' || call.result_state === 'failed') return { status: 'failed' };
      if (call.result_state !== 'returned') return { status: 'unknown' };
      if (call.name === 'write_wiki') return { status: 'unknown' };
      return { status: call.name === 'read_wiki' ? 'read' : call.name === 'list_wiki' ? 'list' : 'search' };
    });
    const unresolved = result.operations.some(
      (op) => !['read', 'list', 'search', 'unchanged', 'claimed', 'committed'].includes(op.status),
    );
    result.status =
      fire.state === 'processed'
        ? !calls.length
          ? 'no_write'
          : unresolved
            ? 'partial'
            : 'completed'
        : fire.state === 'received' || fire.state === 'processing'
          ? 'pending'
          : 'unknown';
    return result;
  }

  async function diff(vault: string, commit: string, project: string | null): Promise<WikiRunDiff> {
    const row = lookup(vault, commit);
    const unavailable = () => new InputError('这次变更的版本不可读，或当前授权不包含它');
    if (!row?.parent_sha || !sha.test(row.parent_sha) || (project !== null && !authorized(vault, project, row)))
      throw unavailable();
    const paths = JSON.parse(row.paths_json) as string[];
    if (paths.length !== 1) throw unavailable();
    const path = paths[0]!;
    const read = (rev: string) =>
      ports.read(vault, rev, path).catch(() => {
        throw unavailable();
      });
    const [before, after] = await Promise.all([read(row.parent_sha), read(commit)]);
    if (before === null && after === null) throw unavailable();
    for (const raw of [before, after]) {
      if (raw === null) continue;
      if (hasWikiSecret(raw)) throw unavailable();
      if (project !== null) {
        const access = ports.access(vault, project);
        if (
          !access ||
          access.pinned_commit ||
          !wikiPageReadableByProject(
            { path, projects: parseWikiMarkdown(path, raw).projects },
            project,
            access.path_prefixes,
          )
        )
          throw unavailable();
      }
    }
    return {
      before: before === null ? null : redactRecoveryText(before),
      after: after === null ? null : redactRecoveryText(after),
    };
  }

  return { history, scheduled, diff };
}
