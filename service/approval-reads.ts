import type { Db } from './db.ts';
import { InputError } from './errors.ts';
import type { ApprovalCard, ApprovalRow } from './messages.ts';

const APPROVAL_CARD_COLUMNS = `SELECT a.*, t.state AS task_state, COALESCE(t.title, a.title, '') AS task_title, t.model_selection_version AS task_model_version,
                COALESCE(a.project_id, t.project_id) AS project_id, p.name AS project_name,
                COALESCE(a.lead_id, t.lead_id) AS lead_id, l.name AS lead_name`;

const APPROVAL_STATES = ['open', 'answered', 'closed'];

export function createApprovalReads(db: Db) {
  return {
    listApprovals: (taskId: string): ApprovalRow[] =>
      db.all<ApprovalRow>('SELECT * FROM approval WHERE task_id = ? ORDER BY rowid', taskId),

    listApprovalCards({
      state,
      projectId,
      leadId,
      limit,
      newestFirst,
      cursor,
    }: { state?: string; projectId?: string; leadId?: string | null; limit?: number; newestFirst?: boolean; cursor?: string } = {}): ApprovalCard[] {
      if (state !== undefined && !APPROVAL_STATES.includes(state)) throw new InputError(`问题状态不对：${state}`);
      const clauses: string[] = [];
      const params: (string | number)[] = [];
      if (state) {
        clauses.push('a.state = ?');
        params.push(state);
      }
      if (projectId) {
        clauses.push('COALESCE(a.project_id, t.project_id) = ?');
        params.push(projectId);
      }
      if (leadId !== undefined) {
        if (leadId === null) clauses.push('COALESCE(a.lead_id, t.lead_id) IS NULL');
        else {
          clauses.push('COALESCE(a.lead_id, t.lead_id) = ?');
          params.push(leadId);
        }
      }
      // The page's position, resolved once to the ordering key the chosen order reads. A row that is
      // gone cannot be positioned, and answering an empty page would say history ended there.
      if (cursor !== undefined) {
        const found = db.get<{ rid: number; at: string }>(
          `SELECT rowid AS rid, COALESCE(decided_at, created_at) AS at FROM approval WHERE id = ?`, cursor,
        );
        if (!found) throw new InputError('历史游标已失效，请重新从第一页读');
        if (newestFirst) {
          clauses.push('(COALESCE(a.decided_at, a.created_at) < ? OR (COALESCE(a.decided_at, a.created_at) = ? AND a.rowid < ?))');
          params.push(found.at, found.at, found.rid);
        } else {
          clauses.push('a.rowid > ?');
          params.push(found.rid);
        }
      }
      const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
      const order = newestFirst ? 'ORDER BY COALESCE(a.decided_at, a.created_at) DESC, a.rowid DESC' : 'ORDER BY a.rowid';
      const cap = limit !== undefined && Number.isInteger(limit) && limit > 0 ? ' LIMIT ?' : '';
      if (cap) params.push(limit!);
      return db.all<ApprovalCard>(
        `${APPROVAL_CARD_COLUMNS}
         FROM approval a
         LEFT JOIN task t ON t.id = a.task_id
         LEFT JOIN project p ON p.id = COALESCE(a.project_id, t.project_id)
         LEFT JOIN project_lead l ON l.id = COALESCE(a.lead_id, t.lead_id)
         ${where} ${order}${cap}`,
        ...params,
      );
    },

    listProjectOpenDecisions: (projectId: string, leadId?: string | null): ApprovalCard[] => {
      const leadClause = leadId === undefined ? '' : leadId === null ? 'AND a.lead_id IS NULL' : 'AND a.lead_id = ?';
      const leadParams = typeof leadId === 'string' ? [leadId] : [];
      return db.all<ApprovalCard>(
        `${APPROVAL_CARD_COLUMNS}
         FROM approval a
         LEFT JOIN task t ON t.id = a.task_id
         LEFT JOIN project p ON p.id = COALESCE(a.project_id, t.project_id)
         LEFT JOIN project_lead l ON l.id = a.lead_id
         WHERE a.state = 'open' AND a.task_id IS NULL AND a.project_id = ? ${leadClause}
         ORDER BY a.rowid`,
        projectId,
        ...leadParams,
      );
    },

    // Project-level decisions visible read-only to a scope:
    // - Project Router (`leadId` null/undefined) sees all project-level decisions in the project.
    // - Domain Lead (`leadId` string) sees shared project-level decisions (`a.lead_id IS NULL`)
    //   PLUS its own lead-scoped decisions (`a.lead_id = leadId`), never another lead's private ones.
    listProjectDecisions: (
      projectId: string,
      opts: { leadId?: string | null; state?: 'open' | 'answered'; limit?: number } = {},
    ): ApprovalCard[] => {
      const clauses = ['a.task_id IS NULL', 'a.project_id = ?'];
      const params: (string | number)[] = [projectId];
      if (opts.state) {
        clauses.push('a.state = ?');
        params.push(opts.state);
      }
      if (typeof opts.leadId === 'string' && opts.leadId !== '') {
        clauses.push('(a.lead_id IS NULL OR a.lead_id = ?)');
        params.push(opts.leadId);
      }
      const cap = Math.max(1, Math.min(50, opts.limit ?? 20));
      params.push(cap);
      return db.all<ApprovalCard>(
        `${APPROVAL_CARD_COLUMNS}
         FROM approval a
         LEFT JOIN task t ON t.id = a.task_id
         LEFT JOIN project p ON p.id = COALESCE(a.project_id, t.project_id)
         LEFT JOIN project_lead l ON l.id = a.lead_id
         WHERE ${clauses.join(' AND ')}
         ORDER BY COALESCE(a.decided_at, a.created_at) DESC, a.rowid DESC
         LIMIT ?`,
        ...params,
      );
    },

    getApprovalCard: (id: string): ApprovalCard | undefined =>
      db.get<ApprovalCard>(
        `${APPROVAL_CARD_COLUMNS}
         FROM approval a
         LEFT JOIN task t ON t.id = a.task_id
         LEFT JOIN project p ON p.id = COALESCE(a.project_id, t.project_id)
         LEFT JOIN project_lead l ON l.id = COALESCE(a.lead_id, t.lead_id)
         WHERE a.id = ?`,
        id,
      ),
  };
}
