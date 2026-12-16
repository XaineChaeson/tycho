import {topicSources} from './chat-topic.ts';
import { OWNER_CHANNELS, type ProjectMessageOrigin } from '../shared/triggers.ts';
import type { Db } from './db.ts';
import { InputError } from './errors.ts';
import type { MessageRow } from './messages.ts';
import { routedOwner, routedRequests } from './lead-route.ts';

const EVIDENCE_INLINE = 4096;
export type EvidenceScope = { projectId: string; segmentId: string; leadId: string | null };
export type EvidenceRow = {
  id: string;
  at: string;
  state: 'processed' | 'unverified';
  text: string | null;
  reply_id: string | null;
  attachments_json: string | null;
  question_attachments: string | null;
  quoted: number;
  question_id: string | null;
  previous_id: string | null;
  previous_text: string | null;
};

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
         WHERE m.segment_id IN (SELECT value FROM json_each(?)) AND m.project_id = ? AND m.lead_id IS ?
           AND m.direction = 'in' AND m.state = 'processed' AND m.basis IS NOT 'legacy'
           AND m.channel IN (${OWNER_CHANNELS.map(() => '?').join(', ')})
         ORDER BY m.id DESC LIMIT ?`,
        maxBytes, maxBytes, JSON.stringify(topicSources(db,segmentId)), projectId, leadId, ...OWNER_CHANNELS, limit,
      );
    },

    // Keep the owner and both ends of the reply in the same scope. An explicit
    // quote that cannot be resolved is never replaced with a nearby answer.
    requestEvidence(scope: EvidenceScope, limit: number, before?: string, unverifiedOnly = false): EvidenceRow[] {
      return db.all<EvidenceRow>(
        `SELECT m.id, m.at, m.state, m.attachments_json, p.attachments_json AS question_attachments,
                CASE WHEN length(CAST(m.text AS BLOB)) <= ? THEN m.text END AS text,
                own.id AS reply_id, m.reply_to_external_id IS NOT NULL AS quoted,
                p.id AS question_id, r.id AS previous_id,
                CASE WHEN length(CAST(r.text AS BLOB)) <= ? THEN r.text END AS previous_text
         FROM message m
         LEFT JOIN message own ON own.channel = m.channel AND own.external_id = 'reply:' || m.id
           AND own.project_id = m.project_id AND own.segment_id = m.segment_id AND own.lead_id IS m.lead_id
           AND own.direction = 'out' AND own.actor = 'router' AND own.final = 1 AND m.state = 'processed'
         LEFT JOIN message r ON r.channel = m.channel AND r.external_id = COALESCE(m.reply_to_external_id,
           'reply:' || (SELECT q.id FROM message q WHERE q.segment_id = m.segment_id AND q.id < m.id
             AND q.project_id = m.project_id AND q.lead_id IS m.lead_id AND q.channel = m.channel
             AND q.direction = 'in' AND q.basis IS NOT 'legacy' AND q.state IN ('processed','unverified')
             ORDER BY q.id DESC LIMIT 1))
           AND r.project_id = m.project_id AND r.segment_id = m.segment_id AND r.lead_id IS m.lead_id
           AND r.id < m.id AND r.direction = 'out' AND r.actor = 'router' AND r.final = 1
         LEFT JOIN message p ON p.id = substr(r.external_id, 7) AND r.external_id = 'reply:' || p.id
           AND p.project_id = m.project_id AND p.segment_id = m.segment_id AND p.lead_id IS m.lead_id
           AND p.channel = m.channel AND p.direction = 'in' AND p.basis IS NOT 'legacy' AND p.state = 'processed'
         WHERE m.segment_id IN (SELECT value FROM json_each(?)) AND m.project_id = ? AND m.lead_id IS ?
           AND m.channel IN (${OWNER_CHANNELS.map(() => '?').join(', ')})
           AND m.direction = 'in' AND m.basis IS NOT 'legacy'
           AND m.state ${unverifiedOnly ? "= 'unverified'" : "IN ('processed','unverified')"}
           ${before === undefined ? '' : 'AND m.id < ?'}
         ORDER BY m.id DESC LIMIT ?`,
        EVIDENCE_INLINE, EVIDENCE_INLINE, JSON.stringify(topicSources(db,scope.segmentId)), scope.projectId, scope.leadId,
        ...OWNER_CHANNELS, ...(before === undefined ? [] : [before]), limit,
      );
    },

    evidenceText(scope: EvidenceScope, id: string): string | undefined {
      return db.get<{ text: string }>(
        `SELECT r.text FROM message r JOIN message m
           ON m.id = CASE WHEN r.direction = 'in' THEN r.id ELSE substr(r.external_id, 7) END
         WHERE r.id = ? AND m.segment_id IN (SELECT value FROM json_each(?)) AND m.project_id = ? AND m.lead_id IS ?
           AND m.channel IN (${OWNER_CHANNELS.map(() => '?').join(', ')})
           AND m.direction = 'in' AND m.basis IS NOT 'legacy' AND m.state IN ('processed','unverified')
           AND (r.id = m.id OR (m.state = 'processed' AND r.external_id = 'reply:' || m.id
             AND r.channel = m.channel AND r.direction = 'out' AND r.actor = 'router' AND r.final = 1
             AND r.segment_id = m.segment_id AND r.project_id = m.project_id AND r.lead_id IS m.lead_id))`,
        id, JSON.stringify(topicSources(db,scope.segmentId)), scope.projectId, scope.leadId, ...OWNER_CHANNELS,
      )?.text;
    },

    evidenceChanges(scope: EvidenceScope, messageId: string, limit: number) {
      return db.all<{ seq: number; action: string; task_id: string | null; decision_id: string | null;
        task_title: string | null; task_state: string | null; call_id: string | null; receipt: 'confirmed' | 'unknown' | null }>(
        `SELECT c.seq, c.action, t.id AS task_id, t.state AS task_state, a.id AS decision_id,
                CASE WHEN length(CAST(t.title AS BLOB)) <= 256 THEN t.title END AS task_title,
                rc.id AS call_id, CASE WHEN rc.id IS NULL THEN NULL
                  WHEN rc.receipt_at IS NULL THEN 'unknown' ELSE 'confirmed' END AS receipt
         FROM change c
         LEFT JOIN router_call rc ON rc.id = c.tool_call_id AND rc.project_id = ? AND rc.message_id = c.message_id
         LEFT JOIN task t ON t.id = c.task_id AND t.project_id = ? AND t.lead_id IS ?
         LEFT JOIN approval a ON c.action LIKE 'approval.%' AND a.task_id IS NULL
           AND a.id = json_extract(c.detail_json, '$.approval_id') AND a.project_id = ? AND a.lead_id IS ?
         WHERE c.message_id = ? AND c.action NOT LIKE 'message.%' AND c.action NOT LIKE 'router.%'
         ORDER BY c.seq DESC LIMIT ?`,
        scope.projectId, scope.projectId, scope.leadId, scope.projectId, scope.leadId, messageId, limit,
      );
    },

    routedOwnerId(project: string, lead: string, head: string, call?: { id: string; name: string; active: boolean }) {
      return routedOwner(db, project, lead, head, call)?.id;
    },

    // An operation commits work, not every constraint in the owner's request. Keep the
    // original messages reachable from their causal Task after a context is rebuilt.
    taskOwnerRequests(taskId: string, scope?: { leadId: string | null; origin?: ProjectMessageOrigin; pendingIds?: ReadonlySet<string> }): MessageRow[] {
      if (scope?.origin === 'external') return [];
      const direct = db.all<MessageRow>(
        `SELECT m.* FROM message m JOIN task t ON t.id = ? AND t.project_id = m.project_id
         WHERE m.direction = 'in'
           AND EXISTS (SELECT 1 FROM change c WHERE c.task_id = t.id AND c.message_id = m.id)
         ORDER BY m.id`, taskId,
      ).filter(row => (OWNER_CHANNELS as readonly string[]).includes(row.channel)
        && (!scope || (row.lead_id ?? null) === scope.leadId && !scope.pendingIds?.has(row.id)));
      if (!scope?.leadId) return direct;
      const rows = new Map(direct.map(m => [m.id, m]));
      for (const m of routedRequests(db, taskId, scope.leadId)) {
        if (!scope.pendingIds?.has(m.id)) rows.set(m.id, m);
      }
      return [...rows.values()].sort((a, b) => a.id < b.id ? -1 : a.id === b.id ? 0 : 1);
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
