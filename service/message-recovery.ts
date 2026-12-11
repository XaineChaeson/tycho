import type { Db } from './db.ts';
import { InputError } from './errors.ts';
import type { MessageRow } from './messages.ts';

export function messageRecovery(db: Db, write: <T>(fn: () => T) => T, loadMessage: (id: string) => MessageRow,
  noteRequeue: (id: string, detail: object) => void) {
  // Inside a write. One row per reply: only the draft of the reply to `id`, never a final reply.
  function dropDraft(id: string): number {
    db.run(`DELETE FROM message WHERE direction = 'out' AND final = 0 AND external_id = 'reply:' || ?`, id);
    return db.get<{ n: number }>('SELECT changes() AS n')?.n ?? 0;
  }

  return {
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
