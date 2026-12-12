import { OWNER_CHANNELS, type ProjectMessageOrigin } from '../shared/triggers.ts';
import type { Db } from './db.ts';
import { InputError } from './errors.ts';
import type { MessageRow } from './messages.ts';

export type RecoveryChatRow = Pick<MessageRow, 'id' | 'direction' | 'state' | 'project_id' | 'segment_id' | 'lead_id'> & {
  text: string | null;
  reply_id: string | null;
  reply_text: string | null;
};

export function messageRecovery(db: Db, write: <T>(fn: () => T) => T, loadMessage: (id: string) => MessageRow,
  noteRequeue: (id: string, detail: object) => void) {
  // Inside a write. One row per reply: only the draft of the reply to `id`, never a final reply.
  function dropDraft(id: string): number {
    db.run(`DELETE FROM message WHERE direction = 'out' AND final = 0 AND external_id = 'reply:' || ?`, id);
    return db.get<{ n: number }>('SELECT changes() AS n')?.n ?? 0;
  }

  return {
    // Match the ledger's final reply key inside the same scope. Bound the bodies copied out
    // of SQLite as well as the number of candidates, since oversized turns cannot be fitted.
    recoveryChatRows(projectId: string, segmentId: string, leadId: string | null, limit: number, maxBytes: number): RecoveryChatRow[] {
      return db.all<RecoveryChatRow>(
        `SELECT m.id, m.direction, m.state, m.project_id, m.segment_id, m.lead_id,
                CASE WHEN length(CAST(m.text AS BLOB)) <= ? THEN m.text END AS text,
                r.id AS reply_id, CASE WHEN length(CAST(r.text AS BLOB)) <= ? THEN r.text END AS reply_text
         FROM message m
         LEFT JOIN message r ON r.channel = m.channel AND r.external_id = 'reply:' || m.id
           AND r.actor = 'router' AND r.direction = 'out' AND r.final = 1
           AND r.project_id = m.project_id AND r.segment_id = m.segment_id AND r.lead_id IS m.lead_id
         WHERE m.segment_id = ? AND m.project_id = ? AND m.lead_id IS ?
           AND m.direction = 'in' AND m.state = 'processed' AND m.basis IS NOT 'legacy'
           AND m.channel IN (${OWNER_CHANNELS.map(() => '?').join(', ')})
         ORDER BY m.id DESC LIMIT ?`,
        maxBytes, maxBytes, segmentId, projectId, leadId, ...OWNER_CHANNELS, limit,
      );
    },

    // An operation commits work, not every constraint in the owner's request. Keep the
    // original messages reachable from their causal Task after a context is rebuilt.
    taskOwnerRequests(taskId: string, scope?: { leadId: string | null; origin?: ProjectMessageOrigin; pendingIds?: ReadonlySet<string> }): MessageRow[] {
      if (scope?.origin === 'external') return [];
      return db.all<MessageRow>(
        `SELECT m.* FROM message m JOIN task t ON t.id = ? AND t.project_id = m.project_id
         WHERE m.direction = 'in'
           AND EXISTS (SELECT 1 FROM change c WHERE c.task_id = t.id AND c.message_id = m.id)
         ORDER BY m.id`, taskId,
      ).filter(row => (OWNER_CHANNELS as readonly string[]).includes(row.channel)
        && (!scope || (row.lead_id ?? null) === scope.leadId && !scope.pendingIds?.has(row.id)));
    },

    // The unfinished draft of a reply, dropped before its message is taken up again. A retried
    // turn streams a fresh draft under the same `reply:<message>` key, so a leftover half-sentence
    // would be shown once and then overwritten anyway — and, while the retry waits its backoff, it
    // would read as an answer that never came. Drafts are display data and write no change; the
    // final reply of a finished turn is `final = 1` and is never touched here.
    clearUnfinalizedReply(id: string): number {
      return write(() => dropDraft(id));
    },

    // The owner's "try this message again" (docs/design/project-sessions.md §5.1): an unfinished
    // request goes back to its place in the queue, as it was before it was taken, and its
    // half-written draft goes with it. Only from `unverified` — a message still being handled
    // belongs to the turn holding it, and a finished one must not be sent a second time.
    reopenUnverified(id: string): void {
      write(() => {
        const message = loadMessage(id);
        if (message.state !== 'unverified') throw new InputError(`消息 ${id} 状态为 ${message.state}，不能重新排队`);
        dropDraft(id);
        db.run(`UPDATE message SET state = 'received', segment_id = NULL WHERE id = ?`, id);
        noteRequeue(id, { reason: '主人从控制台重试这一条未完成的消息' });
      });
    },

    quotaRetryUsed(id: string): boolean {
      return !!db.get(`SELECT 1 FROM change WHERE action = 'message.requeue'
        AND json_extract(detail_json, '$.message_id') = ? AND json_extract(detail_json, '$.retry_kind') = 'quota' LIMIT 1`, id);
    },
    // Keep every confirmed input and its durable quota retry budget together.
    requeueMessage(id: string, reason: string, retryKind?: 'quota'): void {
      write(() => {
        const message = loadMessage(id);
        if (message.state !== 'processing') throw new InputError(`消息 ${id} 状态为 ${message.state}，不能放回队列`);
        db.run(`UPDATE message SET state = 'received', segment_id = NULL WHERE id = ?`, id);
        noteRequeue(id, { reason, retry_kind: retryKind });
      });
    },
  };
}
