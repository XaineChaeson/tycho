import type { InboxIncident } from '../shared/inbox-incident.ts';
import { writeChange, type Ctx, type Db } from './db.ts';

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
    inboxIncidents: (active: boolean) => inboxIncidents(db, active),
    recordDeviceLoginDecision(approve: boolean, detail: { entry: 'inside' | 'outside'; device: string }, ctx: Ctx): void {
      write(() => writeChange(db, approve ? 'console.device.approve' : 'console.device.reject', ctx, {}, detail));
    },
  };
}

function inboxIncidents(db: Db, active: boolean): InboxIncident[] {
  const where = active ? 'seq IN (SELECT seq FROM active)' : `
    action IN ('breaker.open', 'machine.join', 'machine.join_rejected', 'console.device.approve', 'console.device.reject')
    AND seq NOT IN (SELECT seq FROM active)`;
  const rows = db.all<Omit<InboxIncident, 'active'>>(`WITH active AS (${activeBreakerRows})
    SELECT id, at, json_extract(detail_json, '$.project_id') AS project_id,
      CASE WHEN action = 'breaker.open' THEN 'breaker' WHEN action LIKE 'machine.%' THEN 'join' ELSE 'device' END AS kind,
      CASE action
        WHEN 'machine.join' THEN 'inbox.triage.joinApproved'
        WHEN 'machine.join_rejected' THEN 'inbox.triage.joinRejected'
        WHEN 'console.device.approve' THEN 'inbox.triage.deviceApproved'
        WHEN 'console.device.reject' THEN 'inbox.triage.deviceRejected'
        ELSE CASE json_extract(detail_json, '$.reason')
          WHEN 'root_chain_rate' THEN 'inbox.triage.inboundRate'
          WHEN 'agent_origin_rate' THEN 'inbox.triage.inboundRate'
          WHEN 'failure_limit' THEN 'inbox.triage.consecutiveFailures'
          WHEN 'probe_failed' THEN 'inbox.triage.consecutiveFailures'
          ELSE 'inbox.triage.breaker' END
      END AS label,
      coalesce(json_extract(detail_json, '$.device'), json_extract(detail_json, '$.host'), '') AS title
    FROM change WHERE ${where} ORDER BY seq DESC`);
  const incidents = rows.map(row => ({ ...row, active }));
  if (active) return incidents;
  const deliveries = db.all<Omit<InboxIncident, 'active'>>(`
    SELECT c.id, c.at, c.task_id, t.project_id, t.title, 'delivery' AS kind,
      CASE c.action WHEN 'task.accept' THEN 'inbox.triage.accepted'
        WHEN 'task.rework' THEN 'inbox.triage.rework' ELSE 'inbox.triage.abandoned' END AS label,
      coalesce(json_extract(c.detail_json, '$.basis'), json_extract(c.detail_json, '$.reason')) AS note
    FROM change c JOIN task t ON t.id = c.task_id
    WHERE c.action IN ('task.accept', 'task.rework', 'task.abandon')
    ORDER BY c.seq DESC`);
  return incidents.concat(deliveries.map(row => ({ ...row, active })));
}
