import { decisionInboxLane } from '../shared/task-semantics.ts';
import { nowIso, writeChange, type Db } from './db.ts';
import type { Degraded } from './degraded.ts';
import { InputError } from './errors.ts';
import { ulid } from './ids.ts';
import type { ApprovalCard } from './messages.ts';

export function createInboxReview(db: Db, write: Degraded['write'], get: (id: string) => ApprovalCard | undefined,
  readWhitelist: () => Record<string, string[]>) {
  function checkActor(actor: string, via: string) {
    const allowed = readWhitelist()[via];
    if (!Array.isArray(allowed) || !allowed.includes(actor)) throw new InputError(`${actor} 无权经 ${via} 复核决策`);
  }
  function load(id: string) {
    const card = get(id);
    if (!card) throw new InputError(`决策不存在：${id}`);
    return card;
  }
  function mark(card: ApprovalCard, actor: string, via: string, token?: string) {
    const at = nowIso();
    db.run('UPDATE approval SET reviewed_at = ?, reviewed_by = ? WHERE id = ?', at, actor, card.id);
    writeChange(db, 'approval.review', { actor }, card.task_id ? { taskId: card.task_id } : {},
      { approval_id: card.id, project_id: card.project_id, via,
        ...(token && { batch: token, reviewed_at: at, answer_revision: card.answer_revision }) });
  }
  return {
    reviewApproval(id: string, actor: string, via: string) {
      return write(() => {
        checkActor(actor, via);
        const card = load(id);
        if (card.state !== 'answered') throw new InputError('只有已敲定的决策才能标记为已复核');
        if (card.reviewed_at) return card;
        mark(card, actor, via);
        return load(id);
      });
    },
    reviewInbox(ids: unknown, actor: string, via: string) {
      if (!Array.isArray(ids) || !ids.length || !ids.every(id => typeof id === 'string' && id.length > 0)) {
        throw new InputError('请先选择要标为已阅的决策');
      }
      return write(() => {
        checkActor(actor, via);
        const token = ulid(), now = Date.now();
        for (const id of new Set<string>(ids)) {
          const card = load(id);
          const archived = card.project_id && db.get('SELECT 1 FROM project WHERE id = ? AND archived_at IS NOT NULL', card.project_id);
          if (archived || decisionInboxLane(formatApprovalCard(card), now) !== 'ai') {
            throw new InputError('所选决策状态已变，请刷新后重新选择 AI 已代办事项');
          }
          mark(card, actor, via, token);
        }
        return { token };
      });
    },
    undoInboxReview(token: unknown, actor: string, via: string) {
      if (typeof token !== 'string' || !token) throw new InputError('缺少已阅批次');
      return write(() => {
        checkActor(actor, via);
        const rows = db.all<{ action: string; id: string; at: string; revision: number | null }>(
          `SELECT action, json_extract(detail_json, '$.approval_id') AS id, json_extract(detail_json, '$.reviewed_at') AS at,
             json_extract(detail_json, '$.answer_revision') AS revision FROM change
           WHERE action IN ('approval.review', 'approval.review_undo') AND actor = ?
             AND json_extract(detail_json, '$.batch') = ? AND json_extract(detail_json, '$.via') = ?`, actor, token, via);
        const undone = new Set(rows.filter(row => row.action === 'approval.review_undo').map(row => row.id));
        let restored = 0;
        for (const row of rows) {
          if (undone.has(row.id)) continue;
          const card = db.get<Pick<ApprovalCard, 'task_id' | 'project_id'>>(
            `UPDATE approval SET reviewed_at = NULL, reviewed_by = NULL
             WHERE id = ? AND reviewed_at = ? AND reviewed_by = ? AND answer_revision IS ?
             RETURNING task_id, project_id`, row.id, row.at, actor, row.revision);
          if (!card) continue;
          writeChange(db, 'approval.review_undo', { actor }, card.task_id ? { taskId: card.task_id } : {},
            { approval_id: row.id, project_id: card.project_id, via, batch: token });
          restored++;
        }
        return { restored };
      });
    },
  };
}


export function formatApprovalCard(card: ApprovalCard) {
  let action: unknown = null;
  if (card.action_json) {
    try { action = JSON.parse(card.action_json); } catch { action = null; }
  }
  return {
    id: card.id,
    created_at: card.created_at,
    task_id: card.task_id,
    task_title: card.task_title,
    task_state: card.task_state,
    task_model_version: card.task_model_version ?? null,
    // A project's conversation & Decision Board read project_id and project_name directly.
    project_id: card.project_id,
    project_name: card.project_name ?? null,
    lead_id: card.lead_id ?? null,
    lead_name: card.lead_name ?? null,
    action,
    review_task_id: card.review_task_id ?? null,
    state: card.state,
    mode: card.mode ?? 'blocking',
    default_answers: card.default_answers_json === null ? null : JSON.parse(card.default_answers_json),
    auto_proceed_at: card.auto_proceed_at ?? null,
    auto_proceeded_at: card.auto_proceeded_at ?? null,
    questions: JSON.parse(card.questions_json),
    answers: card.answers_json === null ? null : JSON.parse(card.answers_json),
    answered_by: card.answered_by ?? null,
    answered_via: card.answered_via ?? null,
    decided_at: card.decided_at,
    prior_answers: card.prior_answers_json === null ? null : JSON.parse(card.prior_answers_json),
    prior_answered_by: card.prior_answered_by ?? null,
    prior_answered_via: card.prior_answered_via ?? null,
    reviewed_at: card.reviewed_at ?? null,
    reviewed_by: card.reviewed_by ?? null,
    next_step: card.next_step ?? null,
  };
}
