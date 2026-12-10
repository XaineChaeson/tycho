// Which retired pool-node registrations a pass may remove from the ledger, and why (v1.4.0
// Wave B5, docs/design/node-pools.md §7).
//
// A pool node the provider keeps handing back — or one the owner replaced a dozen times — leaves
// a `machine` row behind for every enrollment. Those rows are history: the rounds they ran stay
// readable in `run`, the audits that recorded their endings stay in `change`. What is not worth
// keeping forever is the registration row itself, and this module is the one place that decides
// when it may go. Four guards, all of them necessary, and none of them is "the row looks old":
//
//   1. it is a pool node the provider made (`pool_id IS NOT NULL AND ephemeral = 1`) — a machine
//      the owner let in by hand is never touched, however old it is;
//   2. its enrollment really ended (`left_at IS NOT NULL`) and it reached one of the three
//      historical endings: its instance was confirmed destroyed, it was replaced by the same
//      instance's newer registration, or the owner confirmed the external instance was kept;
//   3. nothing on it is still open: no round that has not ended, no lost round whose output was
//      never dispositioned, no unfinished task whose latest round ran there, and no unresolved
//      compute operation on the instance bound to it;
//   4. its ending is older than the retention period in force (`retention.poolHistoryDays`, 0
//      disables it entirely).
//
// The SQL is here; the transaction, the setting it reads and the cascading writes are the
// ledger's, so this module never writes on its own.
import type { Db } from './db.ts';

// Everything the four guards say about one registration, in the words the SQL uses. Kept as a
// shape so the ledger's deletion loop and the tests name the same rows.
export interface HistoricalPoolMachine {
  id: string;
  uid: string;
  pool_id: string;
  external_id: string | null;
  // The later of the two moments that ended it: when its registration ended and when its instance
  // was confirmed destroyed.
  ended_at: string;
}

// The guards, as SQL. Read-only: the caller decides what to do with the answer.
//
// `LEFT JOIN machine_login` is deliberately absent: a machine's own logins go with the row in the
// deletion, which is the caller's business (the same cleanup `deleteMachine` does).
const HISTORY_SQL = `
SELECT m.id AS id, m.uid AS uid, m.pool_id AS pool_id, m.external_id AS external_id,
       CASE WHEN m.destroyed_at IS NOT NULL AND m.destroyed_at > m.left_at THEN m.destroyed_at ELSE m.left_at END AS ended_at
FROM machine m
WHERE m.pool_id IS NOT NULL
  AND m.ephemeral = 1
  AND m.left_at IS NOT NULL
  AND (
    m.destroyed_at IS NOT NULL
    OR EXISTS (SELECT 1 FROM change c WHERE c.action = 'machine.external_superseded'
                 AND json_valid(c.detail_json) AND json_extract(c.detail_json, '$.machine_uid') = m.uid)
    OR EXISTS (SELECT 1 FROM change c WHERE c.action = 'machine.external_retained'
                 AND json_valid(c.detail_json) AND json_extract(c.detail_json, '$.machine_uid') = m.uid)
  )
  AND NOT EXISTS (SELECT 1 FROM run r WHERE r.machine_id = m.id AND r.state != 'ended')
  AND NOT EXISTS (
    SELECT 1 FROM run r WHERE r.machine_id = m.id AND r.state = 'ended' AND r.exit_kind = 'lost'
      AND (
        r.capture_result_json IS NULL
        OR NOT json_valid(r.capture_result_json)
        OR COALESCE(json_extract(r.capture_result_json, '$.disposition'), '') NOT IN ('adopted', 'not_adopted')
      )
  )
  AND NOT EXISTS (
    SELECT 1 FROM task t
    WHERE t.state NOT IN ('done', 'abandoned')
      AND (
        t.machine_id = m.id
        OR (SELECT r.machine_id FROM run r WHERE r.task_id = t.id AND r.machine_id IS NOT NULL
            ORDER BY r.rowid DESC LIMIT 1) = m.id
      )
  )
  AND NOT EXISTS (
    SELECT 1 FROM compute_operation o
    JOIN compute_instance i ON i.resource_uid = o.resource_uid
    WHERE i.machine_uid = m.uid AND o.state IN ('queued', 'pending', 'unknown')
  )
  AND (CASE WHEN m.destroyed_at IS NOT NULL AND m.destroyed_at > m.left_at THEN m.destroyed_at ELSE m.left_at END) <= ?
ORDER BY m.rowid`;

// The rows a pass at `at` may remove under a period of `days`. `days <= 0` disables the cleanup
// and answers with nothing: the caller's setting may say "keep them".
export function dueHistoricalPoolMachines(
  db: Db,
  at: Date,
  days: number,
): HistoricalPoolMachine[] {
  if (!Number.isFinite(days) || days <= 0) return [];
  const cutoff = new Date(at.getTime() - days * 86_400_000).toISOString();
  return db.all<HistoricalPoolMachine>(HISTORY_SQL, cutoff);
}

// The one deletion, for a row the guards already cleared.
export function deleteHistoricalPoolMachine(db: Db, id: string): void {
  db.run('DELETE FROM machine WHERE id = ?', id);
}
