// Paginated task views need the receipt outcome, never the receipt body or frozen snapshot.
import type { Db } from './db.ts';

export interface TaskRunSpan {
  receipt_status: string | null;
  id: string;
  created_at: string;
  started_at: string | null;
  ended_at: string | null;
  state: string;
  exit_kind: string | null;
  login_name: string | null;
  host: string;
}

export function listRunSpans(db: Db, taskIds: readonly string[]): Map<string, TaskRunSpan[]> {
  const grouped = new Map<string, TaskRunSpan[]>();
  if (taskIds.length === 0) return grouped;
  const unique = [...new Set(taskIds)];
  for (let i = 0; i < unique.length; i += 400) {
    const chunk = unique.slice(i, i + 400);
    const marks = chunk.map(() => '?').join(', ');
    // Read only the receipt status for normal exits. Never materialize reports or snapshots.
    const rows = db.all<TaskRunSpan & { task_id: string }>(
      `SELECT id, task_id, created_at, started_at, ended_at, state, exit_kind, login_name, host,
              CASE WHEN exit_kind = 'completed' THEN
                CASE WHEN json_valid(receipt_json) THEN json_extract(receipt_json, '$.status') END
              END AS receipt_status
       FROM run WHERE task_id IN (${marks}) ORDER BY rowid`,
      ...chunk,
    );
    for (const { task_id, ...span } of rows) {
      const list = grouped.get(task_id);
      if (list) list.push(span);
      else grouped.set(task_id, [span]);
    }
  }
  return grouped;
}
