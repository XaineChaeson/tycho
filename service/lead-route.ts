// A route is still an internal event. Only a committed, one-hop transfer can point
// back to a console receipt. Neither the internal text nor a caller-provided id is proof.
import { createHash } from 'node:crypto';
import type { Ctx, Db } from './db.ts';
import type { MessageRow } from './session-rows.ts';

type Call = { id: string; name: string; active: boolean };
function singleCall(db: Db, project: string, head: string, call: Call, lead: string | null) {
  return db.get<MessageRow>(
    `SELECT m.* FROM router_call r JOIN message m ON m.id=r.message_id AND m.project_id=r.project_id
     WHERE r.id=? AND r.name=? AND r.project_id=? AND r.message_id=? AND m.lead_id IS ?
       AND r.message_ids_json=json_array(m.id) AND m.direction='in'
       AND (?=0 OR (r.finished_at IS NULL AND m.state='processing'))
       AND NOT EXISTS (SELECT 1 FROM accepted_event WHERE message_id=m.id AND origin='external')`,
    call.id, call.name, project, head, lead, Number(call.active));
}

function source(db: Db, project: string, head: string, call: string, active: boolean) {
  const m = singleCall(db, project, head, { id: call, name: 'route_to_lead', active }, null);
  if (m?.channel !== 'console' || m.basis !== 'console' || !m.origin_json) return;
  if (db.get(`SELECT 1 FROM accepted_event WHERE message_id=? AND kind='owner_message' AND origin='owner'`, head)) return m;
}

function digest(m: MessageRow, route: MessageRow) {
  return createHash('sha256').update(JSON.stringify([
    m.project_id, m.id, m.at, m.text, m.attachments_json, m.origin_json,
    route.id, route.external_id, route.lead_id, route.text,
  ])).digest('hex');
}

// Equality limits disclosure to what was deliberately forwarded in full. The
// admitted call, not a search for matching text, identifies the sole source.
export function routeDigest(db: Db, ctx: Ctx, project: string, id: string, instruction: string) {
  if (ctx.actor !== 'router' || !ctx.messageId || !ctx.toolCallId ||
      (ctx.messageIds && (ctx.messageIds.length !== 1 || ctx.messageIds[0] !== ctx.messageId))) return;
  const row = source(db, project, ctx.messageId, ctx.toolCallId, true);
  if (!row || !row.text.trim() || row.text !== instruction) return;
  return digest(row, db.get<MessageRow>('SELECT * FROM message WHERE id=?', id)!);
}

export function routedOwner(db: Db, project: string, lead: string, head: string, call?: Call) {
  const route = call ? singleCall(db, project, head, call, lead) :
    db.get<MessageRow>("SELECT * FROM message WHERE id=? AND project_id=? AND lead_id=? AND direction='in'", head, project, lead);
  const prefix = 'lead_route:' + lead + ':';
  if (route?.channel !== 'internal' || route.actor !== 'router' || !route.external_id.startsWith(prefix)) return;
  const key = route.external_id.slice(prefix.length);
  const change = db.get<{ message_id: string; proof: string }>(
    `SELECT message_id, json_extract(detail_json,'$.owner_digest') AS proof FROM change
     WHERE tool_call_id=? AND action='lead.route' AND actor='router'
       AND json_extract(detail_json,'$.message_id')=? AND json_extract(detail_json,'$.lead_id')=?
       AND json_extract(detail_json,'$.project_id')=?`, key, head, lead, project);
  if (!change?.proof) return;
  const m = source(db, project, change.message_id, key, false);
  if (m && digest(m, route) === change.proof) return m;
}

export function routedRequests(db: Db, taskId: string, lead: string, createOnly = false) {
  const changes = db.all<{ project_id: string; message_id: string; tool_call_id: string; name: string; original: string }>(
    `SELECT t.project_id,c.message_id,c.tool_call_id,
       CASE c.action WHEN 'task.create' THEN 'create_task' WHEN 'task.update' THEN 'update_task' ELSE 'continue_task' END AS name,
       json_extract(c.detail_json,'$.dispatch_basis.messages[0].id') AS original
     FROM task t JOIN change c ON c.task_id=t.id JOIN message h ON h.id=c.message_id
     WHERE t.id=? AND t.lead_id=? AND c.actor='router' AND h.channel='internal'
       AND (c.action='task.create' OR (?=0 AND c.action IN ('task.update','task.continue','task.rework')))
       AND json_extract(c.detail_json,'$.dispatch_basis.version')=1`, taskId, lead, Number(createOnly));
  const rows: MessageRow[] = [];
  for (const c of changes) {
    if (!c.original || !c.tool_call_id) continue;
    const m = routedOwner(db, c.project_id, lead, c.message_id, { id: c.tool_call_id, name: c.name, active: false });
    if (m?.id === c.original) rows.push(m);
  }
  return rows;
}
