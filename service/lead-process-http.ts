// HTTP handler for authorized on-demand Lead public process snapshots and native tool results.
// Never exposes cross-project/cross-lead data; always responds with `Cache-Control: no-store`.
import type { ServerResponse } from 'node:http';
import { InputError } from './errors.ts';
import { HttpError } from './http-response.ts';
import type { Ledger } from './ledger.ts';
import type { LeadProcessStore } from './lead-process-store.ts';

function sendNoStoreJson(response: ServerResponse, status: number, body: unknown): void {
  const payload = Buffer.from(JSON.stringify(body), 'utf8');
  response.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'Content-Length': String(payload.byteLength),
  });
  response.end(payload);
}

export async function handleLeadProcessRequest(args: {
  ledger: Ledger;
  leadProcess: LeadProcessStore;
  messageId: string;
  url: URL;
  response: ServerResponse;
}): Promise<void> {
  const { ledger, leadProcess, messageId, url, response } = args;
  const message = ledger.getMessage(messageId);
  if (message.direction !== 'in' || message.project_id === null) {
    throw new HttpError(404, '没有这条项目消息的回合');
  }
  const trace = ledger.routerTurnTrace(message.project_id, message.id, null);
  const turnMessageId = trace.turn_message_id || message.id;
  const afterRaw = url.searchParams.get('after');
  const attemptRaw = url.searchParams.get('attempt');
  const callId = url.searchParams.get('call');
  if ((afterRaw !== null || attemptRaw !== null) && callId !== null) {
    throw new InputError('不能同时指定 after/attempt 和 call');
  }
  const leadId = message.lead_id ?? null;

  if (callId !== null) {
    const trimmed = callId.trim();
    if (trimmed === '' || trimmed.length > 128) throw new InputError('无效的工具调用编号');
    const result = await leadProcess.readResult(
      { messageId: turnMessageId, projectId: message.project_id, leadId },
      trimmed,
    );
    sendNoStoreJson(response, 200, result);
    return;
  }

  let afterSeq: number | undefined;
  if (afterRaw !== null) {
    if (!/^\d+$/.test(afterRaw)) throw new InputError('无效的过程序号游标');
    const parsed = Number(afterRaw);
    if (!Number.isSafeInteger(parsed) || parsed < 0) throw new InputError('无效的过程序号游标');
    afterSeq = parsed;
  }

  let attemptSeq: number | undefined;
  if (attemptRaw !== null) {
    if (!/^\d+$/.test(attemptRaw)) throw new InputError('无效的尝试序号');
    const parsed = Number(attemptRaw);
    if (!Number.isSafeInteger(parsed) || parsed < 1) throw new InputError('无效的尝试序号');
    attemptSeq = parsed;
  }

  const ended = message.state !== 'received' && message.state !== 'processing';
  const finalReplyPresent = trace.exchanges.some((ex) => ex.outcome === 'completed' && Boolean(ex.output?.trim()));
  const persistedAttemptSeq = (turnMessageId === message.id
    ? message.attempt_seq
    : ledger.getMessage(turnMessageId).attempt_seq) ?? 0;

  const snapshot = leadProcess.snapshot(
    { messageId: message.id, turnMessageId, projectId: message.project_id, leadId },
    {
      ...(afterSeq === undefined ? {} : { afterSeq }),
      ...(attemptSeq === undefined ? {} : { attemptSeq }),
      ended,
      finalReplyPresent,
    },
  );
  sendNoStoreJson(
    response,
    200,
    snapshot.attempt_seq === undefined ? { ...snapshot, attempt_seq: persistedAttemptSeq } : snapshot,
  );
}

export function buildMessagesChangesMap<TaskView>(args: {
  ledger: Ledger;
  leadProcess: LeadProcessStore;
  hydrated: readonly { id: string; direction: string; project_id: string | null; lead_id?: string | null; turn_message_id?: string | null }[];
  presentTask: (task: ReturnType<Ledger['listTaskSummaries']>[number]) => TaskView;
}): Record<string, unknown> {
  const { ledger, leadProcess, hydrated, presentTask } = args;
  const changeIds = new Set<string>();
  const scopeById = new Map<string, { projectId: string; leadId: string | null }>();
  for (const msg of hydrated) {
    if (msg.direction !== 'in') continue;
    changeIds.add(msg.id);
    if (msg.project_id) scopeById.set(msg.id, { projectId: msg.project_id, leadId: msg.lead_id ?? null });
    if (msg.turn_message_id) {
      changeIds.add(msg.turn_message_id);
      if (msg.project_id && !scopeById.has(msg.turn_message_id)) {
        scopeById.set(msg.turn_message_id, { projectId: msg.project_id, leadId: msg.lead_id ?? null });
      }
    }
  }
  const ids = [...changeIds];
  const byMessage = ledger.listChangesForMessages(ids);
  const stepSummaries = ledger.routerCallSummaries(ids);
  const capsuleIds = [...new Set(ids.flatMap((id) => (byMessage.get(id) ?? []).flatMap(({ action, task_id }) => (action === 'task.create' && task_id ? [task_id] : []))))];
  const capsules = capsuleIds.length ? ledger.listTaskSummaries({ ids: capsuleIds }).map(presentTask) : [];
  const changes: Record<string, unknown> = {};
  for (const id of ids) {
    const rows = byMessage.get(id) ?? [];
    const steps = stepSummaries.get(id);
    const process = leadProcess.summary(id, scopeById.get(id));
    if (rows.length === 0 && steps === undefined && process === undefined) continue;
    const created = new Set(rows.flatMap(({ action, task_id }) => (action === 'task.create' && task_id ? [task_id] : [])));
    changes[id] = {
      changes: rows,
      tasks: created.size ? capsules.filter((task) => created.has((task as { id: string }).id)) : [],
      ...(steps === undefined ? {} : { steps }),
      ...(process === undefined ? {} : { process }),
    };
  }
  return changes;
}
