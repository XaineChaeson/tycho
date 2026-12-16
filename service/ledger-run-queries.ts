import { ADAPTERS } from '../adapters/all.ts';
import { CARD_EXECUTOR_SQL, MODEL_INPUT_INDEX, REVIEW_EXECUTOR_SQL, TIER_MODEL_SQL, TIER_TEXT_SQL } from './run-meta.ts';
import type { Db } from './db.ts';
import type { SnapshotSource } from '../shared/sources.ts';
import type { PlacedBy } from '../shared/tasks.ts';
import type { RunAssignmentRow, RunMetaRow, RunResumeFields } from './ledger.ts';

export const RUN_META_COLUMNS = `id, created_at, task_id, task_revision, login_id, login_name, host, session_ref, state, marker, exit_code, exit_kind, receipt_json, error_json, started_at, ended_at, last_progress_at, machine_id, node_id, artifacts_json, releases_dropped_at, code_dropped_at, settlement_digest, capture_result_json`;
export const sqlMarks = (items: readonly unknown[]): string => items.map(() => '?').join(', ');

export interface ExecutionModel {
  name: string;
  source: 'reported' | 'configured';
}

export function createRunQueries(db: Pick<Db, 'get' | 'all'>, chunkSize: number, executorIndex: string) {
  // A stopped ledger may be opened read-only before a writer has installed the index.
  const hasModelIndex = Boolean(db.get("SELECT 1 FROM sqlite_schema WHERE type = 'index' AND name = ?", MODEL_INPUT_INDEX));

  function latestRunMeta(taskId: string): RunMetaRow | undefined {
    return db.get<RunMetaRow>(`SELECT ${RUN_META_COLUMNS} FROM run WHERE task_id = ? ORDER BY rowid DESC LIMIT 1`, taskId);
  }

  function cardExecutors(ids: readonly string[]): Map<string, string | null> {
    const result = new Map<string, string | null>();
    for (let i = 0; i < ids.length; i += chunkSize) {
      const chunk = ids.slice(i, i + chunkSize);
      const rows = db.all<{ id: string; executor: unknown }>(
        `SELECT id, ${CARD_EXECUTOR_SQL} AS executor FROM run ${executorIndex}
         WHERE (task_id, id) IN (SELECT task_id, id FROM run WHERE id IN (${sqlMarks(chunk)}))`, ...chunk);
      for (const { id, executor } of rows) result.set(id, typeof executor === 'string' && executor !== '' ? executor : null);
    }
    return result;
  }

  function streamStates(table: 'task' | 'run', ids: readonly string[] | undefined): { id: string; state: string }[] {
    if (ids === undefined) return db.all(`SELECT id, state FROM ${table} ORDER BY rowid`);
    const rows: { id: string; state: string }[] = [];
    for (let i = 0; i < ids.length; i += chunkSize) {
      const chunk = ids.slice(i, i + chunkSize);
      rows.push(...db.all<{ id: string; state: string }>(`SELECT id, state FROM ${table} WHERE id IN (${sqlMarks(chunk)})`, ...chunk));
    }
    return rows;
  }

  return {
    // Read only owners of the bounded poll page. A renamed or re-enrolled node cannot
    // inherit observations from another registration with the same display name.
    storageOwners(ids: readonly string[], project: string, lead: string | null, machine: string, node: string) {
      type Owner = { id: string; task: string; state: string; closed_at: string | null; thread_pinned: number;
        thread_archived_at: string | null; active: number; standalone: number; dropped: string | null };
      return db.all<Owner>(`SELECT r.id, t.id AS task, t.state, t.closed_at, t.thread_pinned, t.thread_archived_at,
          EXISTS(SELECT 1 FROM run WHERE task_id=t.id AND state!='ended') AS active,
          (t.parent_id IS NULL AND NOT EXISTS(SELECT 1 FROM task WHERE parent_id=t.id)
            AND NOT EXISTS(SELECT 1 FROM approval WHERE task_id=t.id AND state='open')) AS standalone,
          r.code_dropped_at AS dropped
        FROM run r JOIN task t ON t.id=r.task_id
        WHERE r.id IN (SELECT value FROM json_each(?)) AND t.project_id=? AND (? IS NULL OR t.lead_id=?)
          AND r.machine_id=? AND r.node_id=?`, JSON.stringify(ids), project, lead, lead, machine, node);
    },

    activeRunsOnLogin(loginId: string): number {
      return db.get<{ n: number }>(
        `SELECT COUNT(*) AS n FROM run WHERE state != 'ended' AND login_id = ?`,
        loginId,
      )!.n;
    },

    activeRunsByLogin(): Map<string, number> {
      const counts = new Map<string, number>();
      const rows = db.all<{ login_id: string; n: number }>(
        `SELECT login_id, COUNT(*) AS n
         FROM run
         WHERE state != 'ended' AND login_id IS NOT NULL
         GROUP BY login_id`,
      );
      for (const row of rows) counts.set(row.login_id, row.n);
      return counts;
    },

    endedNodeRun(taskId: string, runId: string): boolean {
      return !!db.get("SELECT 1 FROM run WHERE id=? AND task_id=? AND state='ended' AND machine_id IS NOT NULL AND node_id IS NOT NULL", runId, taskId);
    },
    settledForeignNodeRun(taskId: string, runId: string, machineId: string, nodeId: string): boolean {
      return !!db.get(`SELECT 1 FROM run r JOIN machine source ON source.id = r.machine_id AND source.node_id = r.node_id
        WHERE r.id = ? AND r.task_id = ? AND r.state = 'ended' AND r.ended_at IS NOT NULL
          AND r.machine_id != ? AND r.node_id != ? AND r.node_id != ''`, runId, taskId, machineId, nodeId);
    },
    latestRunMeta,
    listTaskStates: (ids?: readonly string[]) => streamStates('task', ids),
    runStates: (ids: readonly string[]) => streamStates('run', ids),

    // Which group of logins placed a Run, from the one audit row that says so
    // (roles-and-tiers.md): the task page reads it for each round.
    placementOf(runId: string): PlacedBy | undefined {
      const row = db.get<{ detail_json: string | null }>(
        `SELECT detail_json FROM change WHERE run_id = ? AND action = 'run.create' ORDER BY seq DESC LIMIT 1`, runId,
      );
      const placed = row === undefined || row === null || row.detail_json === null ? undefined : (JSON.parse(row.detail_json) as { placed_by?: unknown }).placed_by;
      return typeof placed === 'string' ? placed as PlacedBy : undefined;
    },

    placementsOf(runIds: readonly string[]): Map<string, PlacedBy> {
      const result = new Map<string, PlacedBy>();
      if (runIds.length === 0) return result;
      const unique = [...new Set(runIds)];
      for (let i = 0; i < unique.length; i += chunkSize) {
        const chunk = unique.slice(i, i + chunkSize);
        const rows = db.all<{ run_id: string; detail_json: string | null }>(
          `SELECT run_id, detail_json FROM change
           WHERE run_id IN (${sqlMarks(chunk)}) AND action = 'run.create'
           ORDER BY seq ASC`,
          ...chunk,
        );
        for (const row of rows) {
          if (!row.detail_json) continue;
          try {
            const placed = (JSON.parse(row.detail_json) as { placed_by?: unknown }).placed_by;
            if (typeof placed === 'string') result.set(row.run_id, placed as PlacedBy);
          } catch { /* ignore malformed detail */ }
        }
      }
      return result;
    },

    latestRunAssignments(taskIds: readonly string[]): Map<string, RunAssignmentRow> {
      const result = new Map<string, RunAssignmentRow>();
      if (taskIds.length === 0) return result;
      const unique = [...new Set(taskIds)];
      const bestRowid = new Map<string, number>();
      for (let i = 0; i < unique.length; i += chunkSize) {
        const chunk = unique.slice(i, i + chunkSize);
        // Served 100% from covering index `run_by_task_summary` — zero `snapshot_json` reads.
        const rows = db.all<RunAssignmentRow & { rid: number }>(
          `SELECT task_id, id, login_id, login_name, machine_id, host, rowid AS rid
           FROM run WHERE task_id IN (${sqlMarks(chunk)})`,
          ...chunk,
        );
        for (const { rid, ...entry } of rows) {
          const prev = bestRowid.get(entry.task_id);
          if (prev === undefined || rid > prev) {
            bestRowid.set(entry.task_id, rid);
            result.set(entry.task_id, entry);
          }
        }
      }
      return result;
    },

    listRunsMeta(taskId: string): RunMetaRow[] {
      return db.all<RunMetaRow>(`SELECT ${RUN_META_COLUMNS} FROM run WHERE task_id = ? ORDER BY rowid`, taskId);
    },

    latestRunsMeta(taskIds: readonly string[]): Map<string, RunMetaRow> {
      const result = new Map<string, RunMetaRow>();
      if (taskIds.length === 0) return result;
      const unique = [...new Set(taskIds)];
      for (let i = 0; i < unique.length; i += chunkSize) {
        const chunk = unique.slice(i, i + chunkSize);
        const rows = db.all<RunMetaRow>(
          `SELECT ${RUN_META_COLUMNS} FROM run
           WHERE rowid IN (
             SELECT MAX(rowid) FROM run WHERE task_id IN (${sqlMarks(chunk)}) GROUP BY task_id
           )`,
          ...chunk,
        );
        for (const row of rows) result.set(row.task_id, row);
      }
      return result;
    },

    runResumeFields(runId: string): RunResumeFields | null {
      const row = db.get<{
        valid: number;
        machine_uid: unknown;
        executor: unknown;
        source_json: string | null;
        tier: unknown;
        tier_value_json: string | null;
        line_json: string | null;
        permission_mode: unknown;
        permission_mode_type: string | null;
        credential_ref: unknown;
      }>(
        `SELECT
          CASE WHEN json_valid(snapshot_json) AND json_type(snapshot_json) = 'object' THEN 1 ELSE 0 END AS valid,
          CASE WHEN json_valid(snapshot_json) AND json_type(snapshot_json) = 'object' THEN json_extract(snapshot_json, '$.machine_uid') END AS machine_uid,
          CASE WHEN json_valid(snapshot_json) AND json_type(snapshot_json) = 'object' THEN json_extract(snapshot_json, '$.executor') END AS executor,
          CASE WHEN json_valid(snapshot_json) AND json_type(snapshot_json) = 'object' THEN json_extract(snapshot_json, '$.source') END AS source_json,
          CASE WHEN json_valid(snapshot_json) AND json_type(snapshot_json) = 'object' THEN json_extract(snapshot_json, '$.tier') END AS tier,
          CASE WHEN json_valid(snapshot_json) AND json_type(snapshot_json) = 'object' THEN json_extract(snapshot_json, '$.tier_value') END AS tier_value_json,
          CASE WHEN json_valid(snapshot_json) AND json_type(snapshot_json) = 'object' THEN json_extract(snapshot_json, '$.line') END AS line_json,
          CASE WHEN json_valid(snapshot_json) AND json_type(snapshot_json) = 'object' THEN json_extract(snapshot_json, '$.permission_mode') END AS permission_mode,
          CASE WHEN json_valid(snapshot_json) AND json_type(snapshot_json) = 'object' THEN json_type(snapshot_json, '$.permission_mode') END AS permission_mode_type,
          CASE WHEN json_valid(snapshot_json) AND json_type(snapshot_json) = 'object' THEN json_extract(snapshot_json, '$.credential_ref') END AS credential_ref
         FROM run WHERE id = ?`,
        runId,
      );
      if (!row || row.valid !== 1) return null;
      const parseObj = <T>(raw: string | null): T | undefined => {
        if (raw === null) return undefined;
        try {
          const parsed: unknown = JSON.parse(raw);
          return parsed && typeof parsed === 'object' ? (parsed as T) : undefined;
        } catch {
          return undefined;
        }
      };
      const line = parseObj<{ text?: unknown }>(row.line_json);
      return {
        machine_uid: typeof row.machine_uid === 'string' && row.machine_uid !== '' ? row.machine_uid : undefined,
        executor: typeof row.executor === 'string' ? row.executor : undefined,
        source: parseObj<SnapshotSource>(row.source_json),
        tier: typeof row.tier === 'string' ? row.tier : undefined,
        tier_value: parseObj<{ text?: string }>(row.tier_value_json),
        line_text: typeof line?.text === 'string' ? line.text : undefined,
        permission_mode: row.permission_mode_type === null ? undefined : row.permission_mode,
        credential_ref: typeof row.credential_ref === 'string' ? row.credential_ref : null,
      };
    },

    runSnapshotSessionRefs(runIds: readonly string[]): Map<string, string> {
      const result = new Map<string, string>();
      if (runIds.length === 0) return result;
      const unique = [...new Set(runIds)];
      for (let i = 0; i < unique.length; i += chunkSize) {
        const chunk = unique.slice(i, i + chunkSize);
        const rows = db.all<{ id: string; session_ref: unknown }>(
          `SELECT id,
            CASE WHEN json_valid(snapshot_json) AND json_type(snapshot_json) = 'object'
              THEN json_extract(snapshot_json, '$.session_ref') END AS session_ref
           FROM run WHERE id IN (${sqlMarks(chunk)})`,
          ...chunk,
        );
        for (const row of rows) {
          if (typeof row.session_ref === 'string' && row.session_ref.trim() !== '') {
            result.set(row.id, row.session_ref.trim());
          }
        }
      }
      return result;
    },

    runSourceBindings(runIds: readonly string[]): Map<string, { binding_key: string | undefined; machine_uid: string | undefined }> {
      const result = new Map<string, { binding_key: string | undefined; machine_uid: string | undefined }>();
      if (runIds.length === 0) return result;
      const unique = [...new Set(runIds)];
      for (let i = 0; i < unique.length; i += chunkSize) {
        const chunk = unique.slice(i, i + chunkSize);
        const rows = db.all<{ id: string; binding_key: unknown; machine_uid: unknown }>(
          `SELECT id,
            CASE WHEN json_valid(snapshot_json) AND json_type(snapshot_json) = 'object'
              THEN json_extract(snapshot_json, '$.source.binding_key') END AS binding_key,
            CASE WHEN json_valid(snapshot_json) AND json_type(snapshot_json) = 'object'
              THEN json_extract(snapshot_json, '$.machine_uid') END AS machine_uid
           FROM run WHERE id IN (${sqlMarks(chunk)})`,
          ...chunk,
        );
        for (const row of rows) {
          result.set(row.id, {
            binding_key: typeof row.binding_key === 'string' ? row.binding_key : undefined,
            machine_uid: typeof row.machine_uid === 'string' && row.machine_uid !== '' ? row.machine_uid : undefined,
          });
        }
      }
      return result;
    },

    runOutputCaptureMeta(runId: string): { machine_id: string | null; node_id: string | null; source: string | null } | undefined {
      const row = db.get<{ machine_id: string | null; node_id: string | null; source: unknown }>(
        `SELECT machine_id, node_id,
          CASE WHEN json_valid(snapshot_json) AND json_type(snapshot_json) = 'object'
            THEN json_extract(snapshot_json, '$.output_capture.source') END AS source
         FROM run WHERE id = ?`,
        runId,
      );
      if (!row) return undefined;
      return {
        machine_id: row.machine_id,
        node_id: row.node_id,
        source: typeof row.source === 'string' ? row.source : null,
      };
    },

    runModelsOf(runIds: readonly string[]): Map<string, ExecutionModel> {
      const result = new Map<string, ExecutionModel>();
      const ids = [...new Set(runIds)];
      for (let i = 0; i < ids.length; i += chunkSize) {
        const chunk = ids.slice(i, i + chunkSize);
        const rows = db.all<{ run_id: string; model: string; model_basis: 'reported' | 'tier' }>(
          `SELECT run_id, model, model_basis FROM usage WHERE run_id IN (${sqlMarks(chunk)})
           AND model_basis IN ('reported', 'tier') AND trim(model) <> ''
           ORDER BY (model_basis = 'reported') DESC, at DESC, id DESC`, ...chunk);
        for (const row of rows) {
          if (!result.has(row.run_id)) result.set(row.run_id, {
            name: row.model.trim(), source: row.model_basis === 'reported' ? 'reported' : 'configured',
          });
        }
        const missing = chunk.filter(id => !result.has(id));
        if (!missing.length || !hasModelIndex) continue;
        const inputs = db.all<{ id: string; executor: string | null; model: string | null; tier_text: string | null }>(
          `SELECT id, ${REVIEW_EXECUTOR_SQL} AS executor, ${TIER_MODEL_SQL} AS model, ${TIER_TEXT_SQL} AS tier_text
           FROM run INDEXED BY ${MODEL_INPUT_INDEX} WHERE id IN (${sqlMarks(missing)})`, ...missing);
        for (const row of inputs) {
          const name = row.model?.trim() || (row.tier_text && ADAPTERS[row.executor ?? '']?.tierForm?.parse(row.tier_text)?.model.trim());
          if (name) result.set(row.id, { name, source: 'configured' });
        }
      }
      return result;
    },

    runExecutorOf: (runId: string) => cardExecutors([runId]).get(runId) ?? null,
    runExecutorsOf: cardExecutors,

    // How many rounds are under way, for a page that shows the number and not the rounds.
    countActiveRuns(): number {
      return db.get<{ count: number }>(`SELECT COUNT(*) AS count FROM run WHERE state != 'ended'`)?.count ?? 0;
    },

    // The round under way for each named Task, in one read: a listing does not look for it once
    // per Task.
    activeRunsByTask(taskIds: readonly string[]): Map<string, RunMetaRow> {
      const byTask = new Map<string, RunMetaRow>();
      const unique = [...new Set(taskIds)];
      for (let i = 0; i < unique.length; i += chunkSize) {
        const chunk = unique.slice(i, i + chunkSize);
        for (const run of db.all<RunMetaRow>(`SELECT ${RUN_META_COLUMNS} FROM run WHERE state != 'ended' AND task_id IN (${chunk.map(() => '?').join(', ')})`, ...chunk)) {
          byTask.set(run.task_id, run);
        }
      }
      return byTask;
    },

    listActiveRunsMeta(includeExecutor = false): (RunMetaRow & { executor?: unknown })[] {
      return db.all<RunMetaRow>(`SELECT ${RUN_META_COLUMNS}${includeExecutor ? ', executor' : ''} FROM run WHERE state != 'ended' ORDER BY rowid`);
    },
  };
}
