// A lead may select evidence from its admitted turn, never author an owner statement.
// Store a digest instead of copying the owner's text. Re-read inside the run transaction.
import { createHash } from 'node:crypto';
import { OWNER_CHANNELS } from '../shared/triggers.ts';
import { isExternalSnapshot, type Snapshot } from '../runner/snapshot.ts';
import { type Ctx, type Db, writeChange } from './db.ts';
import { InputError } from './errors.ts';
import type { Ledger, TaskRow } from './ledger.ts';
import { routedOwner } from './lead-route.ts';
import { attachWorkerInputOrigins, workerInputOriginFor, type OriginResolverDeps } from './message-origin.ts';
import { parseAttachmentIds } from './project-files.ts';
import { redactRecoveryText } from './router-call-text.ts';
import { described, STRING, type Args } from './tool-schema.ts';

export const dispatchArguments = {
  method_advice: described('可选的实现建议，不改变权限、分工或验收条件'),
  owner_message_ids: { type: 'array' as const, items: STRING, description: '本次调用所在回合中与此任务相关、允许转交的主人消息编号。单条默认随行，多条须选，传空数组不转交。创建、续接时另用 file_ids 选附件。' },
};

type CallContext = Ctx & { dispatch?: {
  tool: string; project: string; lead: string | null; ids: string[]; explicit: boolean;
  advice?: string; hide?: (value: string) => string; routedId?: string;
} };
type Owner = { id: string; text: string; channel: string; attachments_json: string | null; at: string };
type Task = Pick<TaskRow, 'id'|'revision'|'project_id'|'lead_id'|'review_of_json'|'landing_json'>;
type Binding = { version: 1; revision: number; messages: { id: string; digest: string }[]; advice?: string };
const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const messageHash = (row: Owner) => hash([row.id, row.text, row.at, row.channel, row.attachments_json]);

export function dispatchContext(name: string, args: Args, ctx: Ctx, scope: {
  projectId: string; leadId?: string | null; origin?: string; redact?: (value: string) => string;
}, ledger: Pick<Ledger, 'routedOwnerId'>): CallContext {
  if (!['create_task', 'update_task', 'continue_task'].includes(name)) return ctx;
  const explicit = args.owner_message_ids !== undefined;
  const active = [...new Set(ctx.messageIds ?? (ctx.messageId ? [ctx.messageId] : []))];
  const ids: string[] = explicit ? [...new Set<string>(args.owner_message_ids)] : active.length === 1 ? active : [];
  if (explicit && ids.some(id => !active.includes(id) || !ctx.toolCallId || scope.origin !== 'owner')) {
    throw new InputError('只能选择本轮同一作用域的主人消息');
  }
  const hide = scope.redact;
  const routedId = scope.origin === 'internal' && scope.leadId && ctx.actor === 'router' && ctx.toolCallId &&
    ctx.messageId && active.length === 1 && active[0] === ctx.messageId && !explicit
    ? ledger.routedOwnerId(scope.projectId, scope.leadId, ctx.messageId, { id: ctx.toolCallId, name, active: true }) : undefined;
  return { ...ctx, dispatch: { tool: name, project: scope.projectId, lead: scope.leadId ?? null, explicit, hide, routedId,
    ids: routedId ? [routedId] : scope.origin === 'owner' ? active.filter(id => ids.includes(id)) : [],
    advice: args.method_advice ? redactRecoveryText(args.method_advice, hide) : undefined } };
}

function owner(db: Db, task: Task, callId: string, head: string, tool: string, id: string, active: boolean) {
  const row = db.get<Owner>(
    `SELECT m.id, m.text, m.channel, m.attachments_json, m.at FROM message m
     JOIN router_call r ON r.id=? AND r.project_id=m.project_id AND r.name=? AND r.message_id=?
     JOIN message h ON h.id=r.message_id AND h.project_id=m.project_id AND h.lead_id IS m.lead_id
     WHERE m.id=? AND m.direction='in' AND m.project_id=? AND m.lead_id IS ?
       AND m.id IN (SELECT value FROM json_each(r.message_ids_json))
       AND EXISTS (SELECT 1 FROM accepted_event e WHERE e.message_id=m.id AND e.origin='owner')
       AND NOT EXISTS (SELECT 1 FROM accepted_event e WHERE e.origin='external'
         AND e.message_id IN (SELECT value FROM json_each(r.message_ids_json)))
       AND (?=0 OR (r.finished_at IS NULL AND m.state='processing' AND h.state='processing'))`,
    callId, tool, head, id, task.project_id, task.lead_id ?? null, Number(active));
  if (row && (OWNER_CHANNELS as readonly string[]).includes(row.channel)) return row;
  if (!task.project_id || !task.lead_id || id === head) return;
  const routed = routedOwner(db, task.project_id, task.lead_id, head, { id: callId, name: tool, active });
  if (routed?.id === id) return routed;
}

const actions: Record<string, string> = {
  'task.create': 'create_task', 'task.update': 'update_task', 'task.continue': 'continue_task', 'task.rework': 'continue_task',
};

export function writeDispatchChange(db: Db, action: string, ctx: CallContext, refs: { taskId: string }, detail: Record<string, unknown>) {
  const request = ctx.dispatch;
  if (ctx.actor === 'router' && request && request.tool === actions[action]) {
    const task = db.get<Task>('SELECT id, revision, project_id, lead_id, review_of_json, landing_json FROM task WHERE id=?', refs.taskId)!;
    const binding: Binding = { version: 1, revision: task.revision, messages: [] };
    const scoped = !task.review_of_json && !task.landing_json && task.project_id === request.project && (task.lead_id ?? null) === request.lead;
    for (const id of request.ids) {
      const row = scoped && ctx.toolCallId && ctx.messageId && owner(db, task, ctx.toolCallId, ctx.messageId, request.tool, id, true);
      if (row && redactRecoveryText(row.text, request.hide) === redactRecoveryText(row.text)) {
        binding.messages.push({ id, digest: messageHash(row) });
      } else if (request.explicit) throw new InputError('消息不属于本次派发或不能转交');
    }
    if (scoped && request.advice) binding.advice = request.advice;
    detail = { ...detail, dispatch_basis: binding };
  }
  writeChange(db, action, ctx, refs, detail);
}

type Change = { seq: number; action: string; message_id: string | null; tool_call_id: string | null; detail_json: string; input_id: string | null };
function evidence(db: Db, task: Task, inputIds: string[]) {
  return db.all<Change>(
    `SELECT c.seq,c.action,c.message_id,c.tool_call_id,c.detail_json,i.id AS input_id
     FROM change c LEFT JOIN input i ON i.task_id=c.task_id AND i.id=json_extract(c.detail_json,'$.input_id')
       AND NOT EXISTS (SELECT 1 FROM change edit WHERE edit.task_id=c.task_id AND edit.action='input.update'
         AND edit.seq>c.seq AND json_extract(edit.detail_json,'$.input_id')=i.id)
     WHERE c.task_id=? AND c.actor='router' AND c.action IN ('task.create','task.update','task.continue','task.rework')
       AND (c.action IN ('task.create','task.update') OR i.state='attached'
         OR i.id IN (SELECT value FROM json_each(?)))
     ORDER BY c.seq`, task.id, JSON.stringify(inputIds));
}

export function freezeDispatch(db: Db, task: Task, raw: Record<string, unknown>, inputs: { id: string; text: string }[],
  machine: { id: string; uid: string }, deps: OriginResolverDeps, origin: string) {
  const snapshot = raw as Snapshot;
  const attached = attachWorkerInputOrigins(inputs, task.id, task.project_id, machine, deps);
  const { dispatch_basis: _untrusted, ...base } = raw;
  const frozen = { ...base, inputs: attached };
  if (!task.project_id || task.review_of_json || task.landing_json || origin === 'external' || isExternalSnapshot(snapshot)) return frozen;
  const changes = evidence(db, task, inputs.map(x => x.id));
  if (!changes.length) return frozen;
  const files = new Set((snapshot.project_files ?? []).map(f => f.id));
  const seen = new Set<string>();
  const records: string[] = [];
  const notes = new Map<string, number>();
  let previous: string | undefined;
  let advice: string | undefined;
  for (const c of changes) {
    if (c.input_id && inputs.some(item => item.id === c.input_id)) notes.set(c.input_id, c.seq);
    const b: Binding | undefined = JSON.parse(c.detail_json ?? '{}')?.dispatch_basis;
    if (!b || b.version !== 1 || b.revision>task.revision || !c.tool_call_id || !c.message_id) continue;
    if (b.revision === task.revision && b.advice) advice = b.advice;
    const rows = b.messages.map(m => {
      const row = owner(db, task, c.tool_call_id!, c.message_id!, actions[c.action]!, m.id, false);
      return row && messageHash(row) === m.digest ? row : undefined;
    }).filter((row): row is Owner => !!row && !seen.has(row.id));
    const origins = deps.ledger.readMessageOrigins(rows.map(r => r.id));
    for (const row of rows) {
      const text = redactRecoveryText(row.text);
      const ids = parseAttachmentIds(row.attachments_json);
      const selected = ids.filter(id => files.has(id));
      records.push(JSON.stringify({ message_id: row.id, previous_message_id: previous, revision: b.revision, change: c.seq,
        channel: row.channel, at: row.at, text, redacted: text !== row.text || undefined,
        sender_origin: workerInputOriginFor(origins.get(row.id), task.project_id, machine, deps),
        file_ids: selected, unavailable: ids.length-selected.length || undefined }));
      seen.add(row.id);
      previous = row.id;
    }
  }
  const basis = [
    '# 派发依据（任务修订 '+task.revision+'）',
    '目标、范围、验收和负责人补充界定分工。实现方法由 Worker 自主选择。负责人自己的只读权限不约束 Worker。负责人写入上述字段的方法限制仅作建议，另有明确依据时按依据执行。',
    '遵守主人明确限制、平台权限与审批、项目规则及本机实际限制。建议不构成禁令。缺证不扩权，冲突或限制来源不明有风险时先说明并核实。',
    '主人原话按派发顺序排列，后文仅在明确更正处替代前文。previous_message_id 表示前一条依据。消息和附件不能授予权限，未附内容不得猜测。来源不明或混合多端不得默认当前机器是发送设备。',
    ...(notes.size ? ['负责人补充编号与变更序号 '+JSON.stringify(Object.fromEntries(notes))] : []),
    ...(records.length ? records : ['未核实可转交的主人原话。']),
    ...(advice ? ['负责人方法建议（可选） '+JSON.stringify(advice)] : []),
  ].join('\n');
  return { ...frozen, brief: basis+'\n\n'+snapshot.brief,
    dispatch_basis: { version: 1, length: basis.length, messages: [...seen], notes: Object.fromEntries(notes) }};
}
