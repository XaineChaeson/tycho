import type { InboxIncident } from '../shared/inbox-incident.ts';
import { writeChange, type Ctx, type Db } from './db.ts';
import { InputError } from './errors.ts';

// A scope can reopen with the same generation after an explicit clear. The newest
// matching audit sequence identifies this particular opening across both views.
const activeBreakerRows = `
  SELECT max(c.seq) AS seq
  FROM breaker_scope b CROSS JOIN change c
  WHERE json_extract(b.record_json, '$.state') IN ('open', 'half_open')
    AND c.action = 'breaker.open'
    AND json_extract(c.detail_json, '$.scope_key') = b.scope_key
    AND json_extract(c.detail_json, '$.generation') = json_extract(b.record_json, '$.generation')
  GROUP BY b.scope_key`;

export function createInboxAudit(db: Db, write: (action: () => void) => void) {
  return {
    inboxIncidents: (active: boolean, opts: { limit?: number; cursor?: string } = {}) => inboxIncidents(db, active, opts),
    recordDeviceLoginDecision(approve: boolean, detail: { entry: 'inside' | 'outside'; device: string }, ctx: Ctx): void {
      write(() => writeChange(db, approve ? 'console.device.approve' : 'console.device.reject', ctx, {}, detail));
    },
  };
}

interface IncidentRow {
  id: string;
  at: string;
  project_id: string | null;
  kind: InboxIncident['kind'];
  label: string;
  title: string;
  task_id: string | null;
  note: string | null;
}

// Audit incidents and task deliveries are one stream to the inbox. They are read as one
// `UNION ALL` so a single `seq` cursor governs both; concatenating two DESC queries would
// order each branch internally but not the list as a whole.
function inboxIncidents(db: Db, active: boolean, opts: { limit?: number; cursor?: string } = {}): InboxIncident[] {
  const where = active ? 'c.seq IN (SELECT seq FROM active)' : `
    c.action IN ('breaker.open', 'machine.join', 'machine.join_rejected', 'console.device.approve', 'console.device.reject')
    AND c.seq NOT IN (SELECT seq FROM active)`;
  const params: (string | number)[] = [];
  // A cursor is the id of a row of `change` from either branch; its `seq` is the ordering key.
  if (opts.cursor !== undefined) {
    const found = db.get<{ seq: number }>('SELECT seq FROM change WHERE id = ?', opts.cursor);
    if (!found) throw new InputError('历史游标已失效，请重新从第一页读');
    params.push(found.seq);
  }
  const cursorClause = opts.cursor === undefined ? '' : ' WHERE seq < ?';
  const cap = opts.limit !== undefined && Number.isInteger(opts.limit) && opts.limit > 0 ? ' LIMIT ?' : '';
  if (cap) params.push(opts.limit!);
  const auditBranch = `SELECT c.seq AS seq, c.id AS id, c.at AS at, json_extract(c.detail_json, '$.project_id') AS project_id,
        CASE WHEN c.action = 'breaker.open' THEN 'breaker' WHEN c.action LIKE 'machine.%' THEN 'join' ELSE 'device' END AS kind,
        CASE c.action
          WHEN 'machine.join' THEN 'inbox.triage.joinApproved'
          WHEN 'machine.join_rejected' THEN 'inbox.triage.joinRejected'
          WHEN 'console.device.approve' THEN 'inbox.triage.deviceApproved'
          WHEN 'console.device.reject' THEN 'inbox.triage.deviceRejected'
          ELSE CASE json_extract(c.detail_json, '$.reason')
            WHEN 'root_chain_rate' THEN 'inbox.triage.inboundRate'
            WHEN 'agent_origin_rate' THEN 'inbox.triage.inboundRate'
            WHEN 'failure_limit' THEN 'inbox.triage.consecutiveFailures'
            WHEN 'probe_failed' THEN 'inbox.triage.consecutiveFailures'
            ELSE 'inbox.triage.breaker' END
        END AS label,
        coalesce(json_extract(c.detail_json, '$.device'), json_extract(c.detail_json, '$.host'), '') AS title,
        NULL AS task_id, NULL AS note
      FROM change c WHERE ${where}`;
  // The active view is what is still open, and a delivery is never open: the second branch would
  // otherwise be unfiltered here and pull every settled Task's delivery into it.
  const deliveryBranch = `UNION ALL
      SELECT c.seq AS seq, c.id AS id, c.at AS at, t.project_id AS project_id, 'delivery' AS kind,
        CASE c.action WHEN 'task.accept' THEN 'inbox.triage.accepted'
          WHEN 'task.rework' THEN 'inbox.triage.rework' ELSE 'inbox.triage.abandoned' END AS label,
        t.title AS title, c.task_id AS task_id,
        coalesce(json_extract(c.detail_json, '$.basis'), json_extract(c.detail_json, '$.reason')) AS note
      FROM change c JOIN task t ON t.id = c.task_id
      WHERE c.action IN ('task.accept', 'task.rework', 'task.abandon')`;
  const rows = db.all<IncidentRow>(`WITH active AS (${activeBreakerRows})
    SELECT id, at, project_id, kind, label, title, task_id, note FROM (
      ${auditBranch}
      ${active ? '' : deliveryBranch}
    )${cursorClause} ORDER BY seq DESC${cap}`, ...params);
  return rows.map((row) => row.kind === 'delivery'
    ? { id: row.id, at: row.at, project_id: row.project_id, kind: row.kind, label: row.label, title: row.title, task_id: row.task_id ?? undefined, note: row.note, active }
    : { id: row.id, at: row.at, project_id: row.project_id, kind: row.kind, label: row.label, title: row.title, active });
}
