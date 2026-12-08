import { reportAuditView } from './run-report.ts';
import type { Ctx, Db } from './db.ts';
import { nowIso, TASK_SELECT, writeChange } from './db.ts';
import { InputError } from './errors.ts';
import { PolicyError } from './execution-policy.ts';
import type { LedgerPolicy } from './ledger-policy.ts';
import { serializeMessagePayload } from '../shared/composer-references.ts';
import type { ComposerReference } from '../shared/composer-references.ts';
import type { TierId } from '../shared/tiers.ts';
import { fromOwner, PROJECT_MESSAGE_CHANNEL } from '../shared/triggers.ts';
import { ulid } from './ids.ts';
import { scopeKey, type RouterScope } from './leads.ts';
import type { RunRow, TaskRow, TaskState, Whitelist } from './ledger.ts';

// `unassigned`: a message of the owner's that belongs to no project yet. It is never taken;
// the owner gives it a project, which makes it `received` (docs/design/project-sessions.md §2).
type MessageState = 'received' | 'unassigned' | 'processing' | 'processed' | 'ignored' | 'unverified';

// Why a message belongs where it does (§1): the console page it was written on, the Task or Run
// it names (or an internal event is about), the WeCom chat's current project, the owner's choice
// or naming, the old global record (§6), or the trigger that delivered it (docs/design/triggers.md §3).
type MessageBasis = 'console' | 'object' | 'current' | 'owner' | 'legacy' | 'trigger';

export interface MessageRow {
  id: string;
  created_at: string;
  channel: string;
  external_id: string;
  thread: string | null;
  direction: 'in' | 'out';
  actor: string | null;
  text: string;
  state: MessageState | null;
  final: number;
  at: string;
  project_id: string | null;
  // Set when the message is taken: what is queued follows the project's current segment.
  segment_id: string | null;
  basis: MessageBasis | null;
  // What the WeCom front desk put to the owner when it could not place the message (§2): JSON of
  // front-desk.ts Candidates. Null for every other message.
  candidates_json: string | null;
  // The Task an internal message is about; null for every other message.
  task_id: string | null;
  // Project file ids attached to this message as a JSON string array; null when none.
  attachments_json: string | null;
  // External message id this message replies to / quotes (from IM channel); null when none.
  reply_to_external_id?: string | null;
  // Optional domain lead inside the project (null = Project Router).
  lead_id?: string | null;
  // Derived on projection from the latest confirmed `message.take` (not a ledger column).
  turn_message_id?: string | null;
}

// Among the messages a restart left processing, the first of each scope's turn, in the order
// they were read (rowid): its audit rows are where the turn's committed operations hang, so a
// later message of the same turn lists them. A message of no project stands alone.
export function turnFirsts(messages: readonly Pick<MessageRow, 'id' | 'project_id' | 'lead_id'>[]): string[] {
  const first = new Map<string, string>();
  return messages.map(({ id, project_id, lead_id }) => {
    if (project_id === null) return id;
    const key = scopeKey(project_id, lead_id ?? null);
    const held = first.get(key);
    if (held !== undefined) return held;
    first.set(key, id);
    return id;
  });
}

export interface ChangeRow {
  seq: number;
  at: string;
  actor: string;
  message_id: string | null;
  task_id: string | null;
  run_id: string | null;
  action: string;
  detail_json: string | null;
  tool_call_id?: string | null;
}

interface SegmentRow {
  id: string;
  created_at: string;
  project_id: string;
  seq: number;
  state: 'current' | 'closed';
  closed_at: string | null;
  lead_id?: string | null;
}

// One executor context (§1): the session a Router process is started or resumed as, under one
// login. No segment: the old global Router's, kept as the record (§6).
export interface ContextRow {
  id: string;
  created_at: string;
  segment_id: string | null;
  project_id: string | null;
  session_ref: string | null;
  pid: number | null;
  marker: string;
  state: 'open' | 'closed';
  // The account it runs as; null is this computer's own login.
  login_id: string | null;
  login_name: string | null;
  credential_ref: string | null;
  launch_json: string | null;
  live_at: string | null;
  last_turn_at: string | null;
  closed_at: string | null;
  closed_reason: string | null;
  material_json: string | null;
  knowledge_json: string | null;
  // How large the context was at the last call its process reported; null before any.
  context_tokens: number | null;
  lead_id?: string | null;
  host_machine_uid?: string | null;
}

export type LoginMode = 'all' | 'selected';

export interface ProjectRow {
  id: string;
  created_at: string;
  name: string;
  logins_json: string;
  machines_json: string;
  // Where this project's code comes from, in order, the first being the default; empty for a
  // project with no code (shared/sources.ts Source, docs/design/code-sources.md).
  sources_json: string;
  // 1 when the owner lets this project's tasks spawn machines (docs/design/nodes.md §1.3).
  spawn_machines: number;
  // Every login there is when dispatching, or only those `logins_json` lists (§1, §5).
  login_mode: LoginMode;
  // When the owner paused it (§5): nothing of it is dispatched and its Router takes no message.
  paused_at: string | null;
  // Monotonic pause epoch incremented on every pause/resume/archive transition (Wave 2C/2E).
  pause_epoch: number;
  // When the owner archived it: the same hold, until it is restored.
  archived_at: string | null;
  // What its Router may do without asking, as shared/grants.ts names it.
  grants_json: string;
  // Null account inherits the service default. Null tier uses the selected executor's default.
  router_account: string | null;
  router_tier: string | null;
  // Optional single-group category for organizing projects in the sidebar and projects directory.
  category: string | null;
  // 1 when pinned to the top of the project list.
  pinned: number;
  // Ascending display order; newly created projects insert at the top (MIN(sort_order) - 10).
  sort_order: number;
}

// What a project's messages and Tasks are held back by while it is put away: one condition,
// joined into every query that hands out work, and asked by whatever else needs to know.
// `ARCHIVED_AT` is also the one reading of "archived" for what asks the owner: the daily brief
// and the missing-login notice leave an archived project out, and the reminder tick skips its
// waiting rows without closing them, so a restore resumes them. A paused project is only
// resting, so it still asks.
export const ARCHIVED_AT = 'archived_at IS NOT NULL';
export const IN_SIGHT = `NOT (${ARCHIVED_AT})`;
const STOPPED_PROJECTS = `SELECT id FROM project WHERE paused_at IS NOT NULL OR ${ARCHIVED_AT}`;
const RUNNING_PROJECT = (column: string): string => `(${column} IS NULL OR ${column} NOT IN (${STOPPED_PROJECTS}))`;
// Which of the two states holds a project back, for the places whose words differ (§5).
export const projectStoppedIn = (db: Pick<Db, 'get'>, projectId: string | null): 'paused' | 'archived' | null => {
  if (projectId === null) return null;
  const row = db.get<{ paused_at: string | null; archived_at: string | null }>('SELECT paused_at, archived_at FROM project WHERE id = ?', projectId);
  if (!row) return null;
  return row.archived_at !== null ? 'archived' : row.paused_at !== null ? 'paused' : null;
};

export interface InputRow {
  id: string;
  created_at: string;
  task_id: string;
  text: string;
  actor: string;
  message_id: string | null;
  state: 'queued' | 'attached' | 'void';
  run_id: string | null;
}

export type DecisionMode = 'blocking' | 'default_timeout' | 'advisory';

export interface ApprovalRow {
  id: string;
  created_at: string;
  task_id: string | null;
  project_id: string | null;
  title: string | null;
  run_id: string | null;
  task_revision: number;
  questions_json: string;
  state: 'open' | 'answered' | 'closed';
  mode: DecisionMode;
  default_answers_json: string | null;
  auto_proceed_at: string | null;
  auto_proceeded_at: string | null;
  answers_json: string | null;
  answered_by: string | null;
  answered_via: string | null;
  decided_at: string | null;
  prior_answers_json: string | null;
  prior_answered_by: string | null;
  prior_answered_via: string | null;
  reviewed_at?: string | null;
  reviewed_by?: string | null;
  next_step?: string | null;
  review_task_id?: string | null;
  lead_id?: string | null;
  action_json?: string | null;
  origin_event_id?: string | null;
  answer_revision?: number;
}

export interface TaskRunSpan {
  id: string;
  created_at: string;
  started_at: string | null;
  ended_at: string | null;
  state: string;
  exit_kind: string | null;
  login_name: string | null;
  host: string;
}

export interface TaskSummary {
  id: string;
  created_at: string;
  closed_at: string | null;
  // Null for a knowledge gate or curation Task, which belongs to no project.
  project_id: string | null;
  title: string;
  state: TaskState;
  // A Task has no column for this; its audit trail knows.
  updated_at: string;
  reason: string | null;
  wake_at: string | null;
  // The source the Task is pinned to (shared/sources.ts TaskSource), for the page's list.
  source_json: string | null;
  tier: TierId;
  login_id: string | null;
  thread_pinned: number;
  thread_archived_at: string | null;
  lead_id?: string | null;
}

// `project_id`: the decision's or Task's project, for project banners and Decision Board.
export type ApprovalCard = ApprovalRow & {
  task_title: string;
  project_id: string | null;
  project_name: string | null;
  lead_id: string | null;
  lead_name: string | null;
};

const HOST: Ctx = { actor: 'session-host' };
const APPROVAL_STATES = ['open', 'answered', 'closed'];
const CONFIRMED_TURN_STATES = new Set<string>(['processing', 'processed']);
// The most internal events one turn carries, the first one included: a burst of settlements is
// one turn for the Router, not a turn each (default from settings.ts `router.internalEventsPerTurnMax`).
const DEFAULT_INTERNAL_PER_TURN_MAX = 10;

// A MessageRow with the rowid the queue is ordered by, read only to page the next ones.
type QueuedMessage = MessageRow & { rowid: number };

// `taken`: told of each message the Router takes, inside the transaction of the take.
export function createMessages(
  db: Db,
  write: <T>(fn: () => T) => T,
  options: {
    taken?: (message: MessageRow) => void;
    internalEventsPerTurnMax?: () => number;
    touchLead?: (leadId: string, at: string, ctx: Ctx) => void;
    policy?: LedgerPolicy;
  } = {},
) {
  function loadMessage(id: string): MessageRow {
    const message = db.get<MessageRow>('SELECT * FROM message WHERE id = ?', id);
    if (!message) throw new InputError(`消息不存在：${id}`);
    return message;
  }

  // Inside a write. One row per reply: only the draft of the reply to `id`, never a final reply.
  function dropDraft(id: string): number {
    db.run(`DELETE FROM message WHERE direction = 'out' AND final = 0 AND external_id = 'reply:' || ?`, id);
    return db.get<{ n: number }>('SELECT changes() AS n')?.n ?? 0;
  }

  function contextProject(id: string): string {
    const context = db.get<{ project_id: string }>('SELECT project_id FROM router_context WHERE id = ?', id);
    if (!context) throw new InputError(`负责人上下文不存在：${id}`);
    return context.project_id;
  }

  function whitelist(): Whitelist {
    const row = db.get<{ value_json: string }>(`SELECT value_json FROM setting WHERE key = 'whitelist'`);
    return row ? (JSON.parse(row.value_json) as Whitelist) : {};
  }

  function requireProject(id: string): string {
    const project = db.get<{ name: string }>('SELECT name FROM project WHERE id = ?', id);
    if (!project) throw new InputError(`项目不存在：${id}`);
    return project.name;
  }

  function requireLeadForMessage(projectId: string, leadId: string): void {
    const lead = db.get<{ project_id: string; name: string; state: string }>(
      'SELECT project_id, name, state FROM project_lead WHERE id = ?',
      leadId,
    );
    if (!lead || lead.project_id !== projectId) throw new InputError(`项目下没有这个分管负责人：${leadId}`);
    if (lead.state === 'retired') throw new InputError(`分管负责人“${lead.name}”已退役，不能再接收新消息`);
  }

  // The message's own lifecycle goes in the detail, not in change.message_id: that
  // column answers "what was committed because of this message", which is exactly
  // the list an unfinished request shows.
  const lifecycle = (action: string, ctx: Ctx, id: string, detail: object = {}): void =>
    writeChange(db, action, ctx, {}, { message_id: id, ...detail });

  const currentSegment = (projectId: string, leadId: string | null = null): SegmentRow | undefined =>
    db.get<SegmentRow>(
      `SELECT * FROM router_segment WHERE project_id = ? AND COALESCE(lead_id, '') = COALESCE(?, '') AND state = 'current'`,
      projectId,
      leadId ?? '',
    );

  // Inside a write. A scope's first segment is opened when it first needs one.
  function newSegment(projectId: string, ctx: Ctx, leadId: string | null = null): SegmentRow {
    const at = nowIso();
    const last = db.get<{ seq: number | null }>('SELECT max(seq) AS seq FROM router_segment WHERE project_id = ?', projectId)?.seq ?? 0;
    const id = ulid();
    db.run(
      `INSERT INTO router_segment (id, created_at, project_id, seq, state, lead_id) VALUES (?, ?, ?, ?, 'current', ?)`,
      id, at, projectId, last + 1, leadId,
    );
    writeChange(db, 'router.segment', ctx, {}, {
      project_id: projectId, segment_id: id, seq: last + 1, ...(leadId ? { lead_id: leadId } : {}),
    });
    return db.get<SegmentRow>('SELECT * FROM router_segment WHERE id = ?', id)!;
  }

  function closeContextRow(id: string, reason: string, ctx: Ctx): void {
    const row = db.get<ContextRow>('SELECT * FROM router_context WHERE id = ?', id);
    if (!row || row.state === 'closed') return;
    db.run(`UPDATE router_context SET state = 'closed', closed_at = ?, closed_reason = ? WHERE id = ?`, nowIso(), reason, id);
    writeChange(db, 'router.close', ctx, {}, {
      router_context_id: id, project_id: row.project_id, reason, ...(row.lead_id ? { lead_id: row.lead_id } : {}),
    });
  }

  // One turn for the Router or Domain Lead: the first message waiting in this `(projectId, leadId)` scope,
  // and, when that is an internal event, the internal events queued right behind it in the same scope.
  function takeNextTurn(
    projectId: string,
    segmentId?: string,
    leadId: string | null = null,
  ): { message: MessageRow; attached: MessageRow[] } | undefined {
    return write(() => {
      if (!db.mayWriteProject(projectId)) return undefined;
      if (leadId !== null) {
        const lead = db.get<{ state: string; paused_at: string | null }>('SELECT state, paused_at FROM project_lead WHERE id = ? AND project_id = ?', leadId, projectId);
        if (!lead || lead.state === 'retired' || lead.paused_at !== null) return undefined;
      }
      const leadMatch = leadId ?? '';
      if (db.get(`SELECT 1 FROM message WHERE state = 'processing' AND project_id = ? AND COALESCE(lead_id, '') = ?`, projectId, leadMatch)) return undefined;
      const next = db.get<QueuedMessage>(
        `SELECT rowid, * FROM message WHERE state = 'received' AND project_id = ? AND COALESCE(lead_id, '') = ? AND ${RUNNING_PROJECT('project_id')} ORDER BY rowid LIMIT 1`,
        projectId, leadMatch,
      );
      if (!next) return undefined;
      const segment = currentSegment(projectId, leadId) ?? newSegment(projectId, HOST, leadId);
      if (segmentId !== undefined && segment.id !== segmentId) return undefined;
      // Materialize honest accepted_event for legacy v66 queued rows on first take (0 rate quota).
      options.policy?.ensureLegacyAcceptedEvents([next]);
      const headDomain = options.policy?.resolveMessagePolicy(next).privilegeDomain;
      if (leadId !== null) options.touchLead?.(leadId, nowIso(), HOST);
      const take = (row: QueuedMessage, firstId?: string): MessageRow => {
        db.run(`UPDATE message SET state = 'processing', segment_id = ? WHERE id = ?`, segment.id, row.id);
        lifecycle('message.take', HOST, row.id, {
          project_id: projectId, segment_id: segment.id,
          ...(leadId ? { lead_id: leadId } : {}),
          ...(firstId ? { turn_message_id: firstId } : {}),
        });
        const { rowid: _rowid, ...rest } = row;
        options.taken?.(rest);
        return { ...rest, state: 'processing', segment_id: segment.id };
      };
      const message = take(next);
      const attached: MessageRow[] = [];
      // Only internal events ride along, consecutively: the owner's words, a trigger and another
      // project's message (`project_message`) each keep a turn of their own. Also never batch
      // across privilege domains (e.g., an external-tainted reply stays isolated from trusted events).
      if (next.channel === 'internal') {
        const extraLimit = Math.max(0, (options.internalEventsPerTurnMax?.() ?? DEFAULT_INTERNAL_PER_TURN_MAX) - 1);
        const followers = extraLimit === 0 ? [] : db.all<QueuedMessage>(
          `SELECT rowid, * FROM message WHERE state = 'received' AND project_id = ? AND COALESCE(lead_id, '') = ? AND ${RUNNING_PROJECT('project_id')} AND rowid > ? ORDER BY rowid LIMIT ?`,
          projectId,
          leadMatch,
          next.rowid,
          extraLimit,
        );
        for (const row of followers) {
          // The run is consecutive: whatever waits after another kind belongs to a later turn.
          if (row.channel !== 'internal') break;
          if (options.policy) {
            if (options.policy.resolveMessagePolicy(row).privilegeDomain !== headDomain) break;
            options.policy.ensureLegacyAcceptedEvents([row]);
          }
          attached.push(take(row, message.id));
        }
      }
      return { message, attached };
    });
  }

  interface MessageQuery {
    after?: string;
    before?: string;
    segmentId?: string;
    legacy?: boolean;
    projectId?: string;
    leadId?: string | null;
    direction?: 'in' | 'out';
  }

  // The conditions every branch of a conversation read shares: the page bounds, the project,
  // the lead and (for counts) the direction.
  function sharedMessageClauses(q: MessageQuery, bounds: boolean): { clauses: string[]; params: string[] } {
    const clauses: string[] = [];
    const params: string[] = [];
    if (bounds) {
      if (q.after) {
        clauses.push('id > ?');
        params.push(q.after);
      }
      if (q.before) {
        clauses.push('id < ?');
        params.push(q.before);
      }
    }
    if (q.legacy) clauses.push(`basis = 'legacy'`);
    if (q.projectId !== undefined) {
      clauses.push('project_id = ?');
      params.push(q.projectId);
      // A project's own conversation, not the part of the old record linked to it.
      if (!q.legacy) clauses.push(`basis IS NOT 'legacy'`);
    }
    if (q.leadId !== undefined) {
      if (q.leadId === null) clauses.push('lead_id IS NULL');
      else {
        clauses.push('lead_id = ?');
        params.push(q.leadId);
      }
    }
    if (q.direction !== undefined) {
      clauses.push('direction = ?');
      params.push(q.direction);
    }
    return { clauses, params };
  }

  // A segment's conversation is two mutually exclusive sets: the rows filed in the segment, and
  // the rows still queued for the scope before they are taken. They are read as two branches of
  // one UNION ALL so each branch can use its own index — `idx_message_segment_id` and
  // `idx_message_pending_scope` — instead of one OR that scans every message.
  function messageBranches(q: MessageQuery, bounds: boolean): { clauses: string[]; params: string[] }[] {
    const shared = sharedMessageClauses(q, bounds);
    if (q.segmentId === undefined) return [{ clauses: shared.clauses, params: shared.params }];
    const segment = db.get<{ project_id: string; lead_id: string | null; state: string }>(
      'SELECT project_id, lead_id, state FROM router_segment WHERE id = ?',
      q.segmentId,
    );
    const branches = [{ clauses: ['segment_id = ?', ...shared.clauses], params: [q.segmentId, ...shared.params] }];
    // What is queued for the scope belongs to its current segment until it is taken; a segment
    // that is no longer current, and a legacy read, have no such rows.
    if (segment?.state === 'current' && !q.legacy) {
      branches.push({
        clauses: [
          'segment_id IS NULL', `basis IS NOT 'legacy'`, `state IN ('received')`,
          'project_id = ?', `COALESCE(lead_id, '') = ?`, ...shared.clauses,
        ],
        params: [segment.project_id, segment.lead_id ?? '', ...shared.params],
      });
    }
    return branches;
  }

  return {
    getMessage: loadMessage,

    // Derives the confirmed turn head message id for each inbound row from its latest
    // take/requeue/assign lifecycle row. Unconfirmed states (`received`, `unassigned`,
    // `ignored`, `unverified` — including timed-out unknown steers and restarted turns),
    // legacy rows without `message.take`, and cross-scope or unconfirmed anchors yield `null`.
    confirmedTurnMessageIds(
      rows: readonly Pick<MessageRow, 'id' | 'direction' | 'state' | 'project_id' | 'segment_id' | 'lead_id'>[],
    ): Map<string, string | null> {
      const result = new Map<string, string | null>();
      const candidates: Pick<MessageRow, 'id' | 'direction' | 'state' | 'project_id' | 'segment_id' | 'lead_id'>[] = [];
      for (const row of rows) {
        if (row.direction !== 'in') continue;
        result.set(row.id, null);
        if (row.state !== null && CONFIRMED_TURN_STATES.has(row.state)) {
          candidates.push(row);
        }
      }
      if (candidates.length === 0) return result;

      const latestByMsg = new Map<string, { action: string; detail: Record<string, unknown> | null }>();
      const uniqueIds = [...new Set(candidates.map((row) => row.id))];
      for (let i = 0; i < uniqueIds.length; i += 400) {
        const chunk = uniqueIds.slice(i, i + 400);
        const marks = chunk.map(() => '?').join(', ');
        // Uses `perf_change_by_action_at` index on `action`; never full-scans `change`.
        const events = db.all<{ msg_id: string; action: string; detail_json: string | null }>(
          `SELECT json_extract(detail_json, '$.message_id') AS msg_id, action, detail_json
           FROM change
           WHERE action IN ('message.take', 'message.requeue', 'message.assign')
             AND json_extract(detail_json, '$.message_id') IN (${marks})
           ORDER BY seq DESC`,
          ...chunk,
        );
        for (const ev of events) {
          if (latestByMsg.has(ev.msg_id)) continue;
          let detail: Record<string, unknown> | null = null;
          if (ev.detail_json) {
            try {
              const parsed = JSON.parse(ev.detail_json) as unknown;
              if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
                detail = parsed as Record<string, unknown>;
              }
            } catch {
              detail = null;
            }
          }
          latestByMsg.set(ev.msg_id, { action: ev.action, detail });
        }
      }

      const foreignAnchors = new Set<string>();
      const pendingForeign: { row: (typeof candidates)[number]; anchorId: string }[] = [];
      for (const row of candidates) {
        const latest = latestByMsg.get(row.id);
        if (!latest || latest.action !== 'message.take' || !latest.detail) continue;
        const { detail } = latest;
        if (typeof detail.project_id === 'string' && detail.project_id !== row.project_id) continue;
        if (typeof detail.segment_id === 'string' && detail.segment_id !== row.segment_id) continue;
        const takeLead = typeof detail.lead_id === 'string' && detail.lead_id !== '' ? detail.lead_id : null;
        if (takeLead !== (row.lead_id ?? null)) continue;

        const rawAnchor = detail.turn_message_id;
        if (rawAnchor === undefined || rawAnchor === null || rawAnchor === '' || rawAnchor === row.id) {
          result.set(row.id, row.id);
          continue;
        }
        if (typeof rawAnchor !== 'string') continue;
        foreignAnchors.add(rawAnchor);
        pendingForeign.push({ row, anchorId: rawAnchor });
      }

      if (foreignAnchors.size === 0) return result;

      type AnchorRow = Pick<MessageRow, 'id' | 'direction' | 'state' | 'project_id' | 'segment_id' | 'lead_id'>;
      const anchors = new Map<string, AnchorRow>();
      const anchorIds = [...foreignAnchors];
      for (let i = 0; i < anchorIds.length; i += 400) {
        const chunk = anchorIds.slice(i, i + 400);
        const marks = chunk.map(() => '?').join(', ');
        for (const anchor of db.all<AnchorRow>(
          `SELECT id, direction, state, project_id, segment_id, lead_id FROM message WHERE id IN (${marks})`,
          ...chunk,
        )) {
          anchors.set(anchor.id, anchor);
        }
      }

      for (const { row, anchorId } of pendingForeign) {
        const anchor = anchors.get(anchorId);
        if (!anchor) continue;
        if (anchor.direction !== 'in') continue;
        if (anchor.state === null || !CONFIRMED_TURN_STATES.has(anchor.state)) continue;
        if (anchor.project_id !== row.project_id) continue;
        if (anchor.segment_id !== row.segment_id) continue;
        if ((anchor.lead_id ?? null) !== (row.lead_id ?? null)) continue;
        result.set(row.id, anchor.id);
      }

      return result;
    },

    // `projectId`: where the message was written (a project's page), or where the ledger says an
    // event belongs. Without one, a message the owner sent waits to be given a project and is
    // never taken until then (§2).
    // `references`: what the owner picked from the chat box's `/` and `@` menus. They share the
    // attachments column with the file ids — a string is a file, an object is one of these — so
    // that the ledger needs no new field and every reader that only wants files keeps working
    // (shared/composer-references.ts).
    receiveMessage(fields: {
      channel: string;
      externalId: string;
      actor: string;
      text: string;
      thread?: string;
      projectId?: string;
      leadId?: string | null;
      attachmentIds?: readonly string[];
      references?: readonly ComposerReference[];
      replyToExternalId?: string | null;
      taskIntent?: unknown;
      // Trusted internal causal `accepted_event.id` ONLY; never populated from untrusted body text.
      causationId?: string | null;
    }) {
      return write(() => {
        const canonicalPayload = {
          channel: fields.channel,
          actor: fields.actor,
          text: fields.text,
          thread: fields.thread ?? null,
          projectId: fields.projectId ?? null,
          leadId: fields.leadId ?? null,
          attachmentIds: fields.attachmentIds ?? [],
          references: fields.references ?? [],
          replyToExternalId: fields.replyToExternalId ?? null,
          taskIntent: fields.taskIntent ?? null,
        };
        const known = db.get<{
          id: string;
          state: MessageState;
          actor: string | null;
          text: string;
          thread: string | null;
          project_id: string | null;
          lead_id: string | null;
          reply_to_external_id: string | null;
        }>(
          'SELECT id, state, actor, text, thread, project_id, lead_id, reply_to_external_id FROM message WHERE channel = ? AND external_id = ?',
          fields.channel,
          fields.externalId,
        );
        if (known) {
          if (known.state !== 'ignored' && fields.projectId !== undefined && fields.projectId !== known.project_id) {
            throw new PolicyError('EVENT_ID_CONFLICT', `消息编号 ${fields.externalId} 已被其他项目使用`, {
              channel: fields.channel,
              externalId: fields.externalId,
            });
          }
          if (known.state !== 'ignored' && fields.leadId !== undefined && (fields.leadId ?? null) !== (known.lead_id ?? null)) {
            throw new PolicyError('EVENT_ID_CONFLICT', `消息编号 ${fields.externalId} 已被其他分管使用`, {
              channel: fields.channel,
              externalId: fields.externalId,
            });
          }
          const acceptedRows = options.policy ? options.policy.listAcceptedByMessageId(known.id) : [];
          const matchedAccepted = acceptedRows.find((rec) => rec.event.externalId === fields.externalId);
          if (options.policy && known.project_id !== null && matchedAccepted !== undefined) {
            // Re-run `acceptEvent` idempotency check: identical payload returns duplicate with 0 writes;
            // different payload throws PolicyError('EVENT_ID_CONFLICT').
            options.policy.acceptEvent({
              projectId: known.project_id,
              leadId: known.lead_id ?? null,
              kind: matchedAccepted.event.kind,
              origin: matchedAccepted.event.origin,
              sourceBinding: matchedAccepted.event.sourceBinding,
              externalId: fields.externalId,
              payload: canonicalPayload,
              messageId: known.id,
            });
            return { id: known.id, state: known.state };
          }
          const sameFields = known.actor === fields.actor
            && known.text === fields.text
            && (known.thread ?? null) === (fields.thread ?? null)
            && (known.reply_to_external_id ?? null) === (fields.replyToExternalId ?? null);
          if (!sameFields) {
            throw new PolicyError('EVENT_ID_CONFLICT', `消息编号 ${fields.externalId} 已用于不同内容`, {
              channel: fields.channel,
              externalId: fields.externalId,
            });
          }
          return { id: known.id, state: known.state };
        }
        if (fields.projectId !== undefined) requireProject(fields.projectId);
        const leadId = fields.leadId ?? null;
        if (leadId !== null) {
          if (fields.projectId === undefined) throw new InputError('指定分管负责人时必须同时指定所属项目');
          requireLeadForMessage(fields.projectId, leadId);
        }
        const allowed = fields.channel === 'internal' || (whitelist()[fields.channel] ?? []).includes(fields.actor);
        const state: MessageState = !allowed ? 'ignored' : fields.projectId === undefined ? 'unassigned' : 'received';
        const basis: MessageBasis | null = !allowed || fields.projectId === undefined ? null : fields.channel === 'console' ? 'console' : 'object';
        const attachmentsJson = allowed ? serializeMessagePayload(fields.attachmentIds ?? [], fields.references ?? []) : null;
        const id = ulid();
        const at = nowIso();
        db.run(
          `INSERT INTO message (id, created_at, channel, external_id, thread, direction, actor, text, state, at, project_id, basis, attachments_json, reply_to_external_id, lead_id)
           VALUES (?, ?, ?, ?, ?, 'in', ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          id,
          at,
          fields.channel,
          fields.externalId,
          fields.thread ?? null,
          fields.actor,
          fields.text,
          state,
          at,
          allowed ? fields.projectId ?? null : null,
          basis,
          attachmentsJson,
          fields.replyToExternalId ?? null,
          allowed ? leadId : null,
        );
        if (allowed && fields.projectId !== undefined && options.policy) {
          const origin = options.policy.inferLegacyOrigin({
            channel: fields.channel,
            actor: fields.actor,
            text: fields.text,
          });
          const kind = fields.channel === 'internal'
            ? 'internal_event'
            : origin === 'owner'
              ? 'owner_message'
              : 'inbound';
          options.policy.acceptEvent({
            projectId: fields.projectId,
            leadId,
            kind,
            origin,
            sourceBinding: `channel:${fields.channel}`,
            externalId: fields.externalId,
            payload: canonicalPayload,
            causationId: fields.causationId ?? null,
            messageId: id,
          });
        }
        if (allowed && leadId !== null) options.touchLead?.(leadId, at, { actor: fields.actor });
        lifecycle('message.receive', { actor: fields.actor }, id, {
          channel: fields.channel, state,
          ...(basis === null ? {} : { project_id: fields.projectId, basis }),
          ...(allowed && leadId !== null ? { lead_id: leadId } : {}),
        });
        // `fresh`: written now, not a redelivery of one already here.
        return { id, state, fresh: true };
      });
    },

    // The owner gives messages a project: the ones waiting for one, or ones not taken yet that
    // were put somewhere else. All of them or none, in the transaction that makes them takeable;
    // one already taken stays where it was taken (§2).
    assignMessages(ids: string[], projectId: string, ctx: Ctx): MessageRow[] {
      return write(() => {
        requireProject(projectId);
        if (ids.length === 0) throw new InputError('没有要归属的消息');
        const rows = [...new Set(ids)].map(loadMessage);
        const taken = rows.filter((row) => row.direction !== 'in' || (row.state !== 'unassigned' && row.state !== 'received'));
        if (taken.length > 0) {
          throw new InputError(`这些消息已经被负责人取走或不是待处理的消息，不能再改归属：${taken.map(({ id }) => id).join('、')}`);
        }
        for (const row of rows) {
          db.run(`UPDATE message SET project_id = ?, basis = 'owner', state = 'received', segment_id = NULL WHERE id = ?`, projectId, row.id);
          if (options.policy && options.policy.listAcceptedByMessageId(row.id).length === 0) {
            const origin = options.policy.inferLegacyOrigin(row);
            options.policy.acceptEvent({
              projectId,
              leadId: row.lead_id ?? null,
              kind: origin === 'owner' ? 'owner_message' : origin === 'internal' ? 'internal_event' : 'inbound',
              origin,
              sourceBinding: `channel:${row.channel}`,
              externalId: null,
              payload: { message_id: row.id, channel: row.channel, external_id: row.external_id, text: row.text },
              messageId: row.id,
            });
          }
          lifecycle('message.assign', ctx, row.id, { project_id: projectId, from: row.project_id });
        }
        return rows.map(({ id }) => loadMessage(id));
      });
    },

    unassignedMessages: (): MessageRow[] => db.all<MessageRow>(`SELECT * FROM message WHERE state = 'unassigned' ORDER BY rowid`),

    // The projects with a message waiting to be taken, oldest waiting first.
    projectsWaiting: (): string[] =>
      db.all<{ project_id: string }>(
        `SELECT project_id FROM message WHERE state = 'received' AND project_id IS NOT NULL AND ${RUNNING_PROJECT('project_id')} GROUP BY project_id ORDER BY min(rowid)`,
      ).map(({ project_id }) => project_id).filter((projectId) => db.mayWriteProject(projectId)),

    // The `(projectId, leadId)` scopes with a message waiting to be taken, oldest waiting first.
    scopesWaiting: (): RouterScope[] =>
      db.all<{ project_id: string; lead_id: string | null }>(
        `SELECT m.project_id, m.lead_id
         FROM message m
         LEFT JOIN project_lead l ON l.id = m.lead_id
         WHERE m.state = 'received' AND m.project_id IS NOT NULL
           AND ${RUNNING_PROJECT('m.project_id')}
           AND (m.lead_id IS NULL OR (l.id IS NOT NULL AND l.state != 'retired' AND l.paused_at IS NULL))
         GROUP BY m.project_id, m.lead_id
         ORDER BY min(m.rowid)`,
      )
        .filter(({ project_id }) => db.mayWriteProject(project_id))
        .map(({ project_id, lead_id }) => ({ projectId: project_id, leadId: lead_id })),

    // A message its Router or Domain Lead may take now: none while the project or lead is paused.
    hasReceivedMessage(projectId: string, leadId: string | null = null): boolean {
      if (!db.mayWriteProject(projectId)) return false;
      if (leadId !== null) {
        const lead = db.get<{ state: string; paused_at: string | null }>(
          'SELECT state, paused_at FROM project_lead WHERE id = ? AND project_id = ?',
          leadId,
          projectId,
        );
        if (!lead || lead.state === 'retired' || lead.paused_at !== null) return false;
      }
      return db.get(
        `SELECT 1 FROM message WHERE state = 'received' AND project_id = ? AND COALESCE(lead_id, '') = ? AND ${RUNNING_PROJECT('project_id')} LIMIT 1`,
        projectId, leadId ?? '',
      ) !== undefined;
    },

    // Peeks the next waiting message in `(projectId, leadId)` without taking it, so SessionHost
    // can rotate the context when the next message crosses privilege domains (trusted <-> external).
    peekNextMessage(projectId: string, leadId: string | null = null): MessageRow | undefined {
      if (!db.mayWriteProject(projectId)) return undefined;
      if (leadId !== null) {
        const lead = db.get<{ state: string; paused_at: string | null }>(
          'SELECT state, paused_at FROM project_lead WHERE id = ? AND project_id = ?',
          leadId,
          projectId,
        );
        if (!lead || lead.state === 'retired' || lead.paused_at !== null) return undefined;
      }
      return db.get<MessageRow>(
        `SELECT * FROM message WHERE state = 'received' AND project_id = ? AND COALESCE(lead_id, '') = ? AND ${RUNNING_PROJECT('project_id')} ORDER BY rowid LIMIT 1`,
        projectId,
        leadId ?? '',
      );
    },

    // Zero for a message that is not waiting. Only its own scope's queue is ahead of it.
    queuedAhead(id: string): number {
      const row = db.get<{ n: number }>(
        `SELECT count(*) AS n FROM message AS ahead, message AS self
         WHERE self.id = ? AND self.state = 'received' AND ahead.state = 'received'
           AND ahead.project_id = self.project_id AND COALESCE(ahead.lead_id, '') = COALESCE(self.lead_id, '')
           AND ahead.rowid < self.rowid`,
        id,
      );
      return row?.n ?? 0;
    },

    // One turn at a time per project, into the project's current segment as it is now: what
    // was queued before a new topic began goes into the new one (§3). `segmentId`: the segment of
    // the context the turn is for; when it is not the current one nothing is taken.
    takeNextTurn,

    peekSteerableMessages(
      projectId: string,
      leadId: string | null = null,
      opts: { segmentId?: string | null; excludeIds?: readonly string[]; limit?: number } = {},
    ): MessageRow[] {
      if (!db.mayWriteProject(projectId)) return [];
      if (leadId !== null) {
        const lead = db.get<{ state: string; paused_at: string | null }>('SELECT state, paused_at FROM project_lead WHERE id = ? AND project_id = ?', leadId, projectId);
        if (!lead || lead.state === 'retired' || lead.paused_at !== null) return [];
      }
      if (opts.segmentId) {
        const cur = currentSegment(projectId, leadId);
        if (!cur || cur.id !== opts.segmentId) return [];
      }
      const exclude = new Set(opts.excludeIds ?? []);
      const limit = Math.max(1, Math.min(8, opts.limit ?? 4));
      const rows = db.all<MessageRow>(
        `SELECT * FROM message
         WHERE state = 'received' AND project_id = ? AND COALESCE(lead_id, '') = ? AND ${RUNNING_PROJECT('project_id')}
         ORDER BY rowid LIMIT ?`,
        projectId,
        leadId ?? '',
        limit + exclude.size,
      );
      const out: MessageRow[] = [];
      for (const row of rows) {
        if (exclude.has(row.id)) continue;
        // A cross-project message is a message of its own: it is never inserted into another
        // turn's batch, so what the receiving project's Router answers is the answer to that one
        // message.
        if (row.channel === PROJECT_MESSAGE_CHANNEL) break;
        // Leave messages with file/image attachments for their own full multimodal turn.
        if (row.attachments_json && row.attachments_json !== '[]') break;
        out.push(row);
        if (out.length >= limit) break;
      }
      return out;
    },

    attachSteeredMessages(
      projectId: string,
      leadId: string | null,
      turnMessageId: string,
      segmentId: string | null,
      ids: readonly string[],
    ): MessageRow[] {
      if (ids.length === 0) return [];
      return write(() => {
        if (!db.mayWriteProject(projectId) || projectStoppedIn(db, projectId)) return [];
        if (leadId !== null) {
          const lead = db.get<{ state: string; paused_at: string | null }>('SELECT state, paused_at FROM project_lead WHERE id = ? AND project_id = ?', leadId, projectId);
          if (!lead || lead.state === 'retired' || lead.paused_at !== null) return [];
        }
        const attached: MessageRow[] = [];
        const leadMatch = leadId ?? '';
        for (const id of ids) {
          const row = db.get<MessageRow>(
            `SELECT * FROM message WHERE id = ? AND state = 'received' AND project_id = ? AND COALESCE(lead_id, '') = ?`,
            id,
            projectId,
            leadMatch,
          );
          if (!row) continue;
          options.policy?.ensureLegacyAcceptedEvents([row]);
          db.run(`UPDATE message SET state = 'processing', segment_id = ? WHERE id = ?`, segmentId, id);
          lifecycle('message.take', HOST, id, {
            project_id: projectId,
            ...(segmentId ? { segment_id: segmentId } : {}),
            ...(leadId ? { lead_id: leadId } : {}),
            turn_message_id: turnMessageId,
            steered: true,
          });
          options.taken?.(row);
          attached.push({ ...row, state: 'processing', segment_id: segmentId });
        }
        return attached;
      });
    },

    pendingReceivedSummary(
      projectId: string,
      leadId: string | null = null,
      excludeIds: readonly string[] = [],
    ): { count: number; samples: string[] } {
      const leadMatch = leadId ?? '';
      const excluded = [...new Set(excludeIds.filter((id) => typeof id === 'string' && id.length > 0))];
      const excludeClause = excluded.length > 0
        ? ` AND id NOT IN (${excluded.map(() => '?').join(', ')})`
        : '';
      const params: (string | number)[] = [projectId, leadMatch, ...excluded];
      const count = db.get<{ n: number }>(
        `SELECT count(*) AS n FROM message
         WHERE state = 'received' AND project_id = ? AND COALESCE(lead_id, '') = ?${excludeClause} AND ${RUNNING_PROJECT('project_id')}`,
        ...params,
      )?.n ?? 0;
      if (count === 0) return { count: 0, samples: [] };
      const rows = db.all<{ actor: string; channel: string; text: string }>(
        `SELECT actor, channel, text FROM message
         WHERE state = 'received' AND project_id = ? AND COALESCE(lead_id, '') = ?${excludeClause} AND ${RUNNING_PROJECT('project_id')}
         ORDER BY rowid LIMIT 2`,
        ...params,
      );
      const samples = rows.map((row) => {
        const firstLine = row.text.replace(/\s+/g, ' ').trim();
        const snippet = firstLine.length > 64 ? `${firstLine.slice(0, 63)}…` : firstLine;
        const who = row.channel === 'console' || row.channel === 'wecom' || row.channel === 'weixin'
          ? '主人消息'
          : row.actor === 'router'
            ? '总负责人委派'
            : '内部事件';
        return `${who}：${snippet}`;
      });
      return { count, samples };
    },

    finishMessage(id: string, state: 'processed' | 'unverified'): void {
      write(() => {
        const message = loadMessage(id);
        if (message.state !== 'processing') {
          throw new InputError(`消息 ${id} 状态为 ${message.state}，不能收尾`);
        }
        db.run('UPDATE message SET state = ? WHERE id = ?', state, id);
        lifecycle('message.finish', HOST, id, { state });
      });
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
        lifecycle('message.requeue', HOST, id, { reason: '主人从控制台重试这一条未完成的消息' });
      });
    },

    // A taken message that provably never reached a model goes back to its project's queue, in
    // its place: only the Session Host says so, of a resume that failed by itself (§3).
    requeueMessage(id: string, reason: string): void {
      write(() => {
        const message = loadMessage(id);
        if (message.state !== 'processing') throw new InputError(`消息 ${id} 状态为 ${message.state}，不能放回队列`);
        db.run(`UPDATE message SET state = 'received', segment_id = NULL WHERE id = ?`, id);
        lifecycle('message.requeue', HOST, id, { reason });
      });
    },

    // One row per reply: drafts overwrite it and the final text ends it, so a
    // streamed answer does not leave a trail of fragments in the conversation.
    // Drafts are display data like touchRun and write no change. A reply belongs where the
    // message it answers does.
    writeOutbound(fields: { channel: string; thread?: string | null; text: string; final: boolean; replyTo?: string }): MessageRow {
      return write(() => {
        const id = ulid();
        const at = nowIso();
        const externalId = fields.replyTo ? `reply:${fields.replyTo}` : `out:${id}`;
        const answered = fields.replyTo ? db.get<Pick<MessageRow, 'project_id' | 'segment_id' | 'lead_id'>>('SELECT project_id, segment_id, lead_id FROM message WHERE id = ?', fields.replyTo) : undefined;
        db.run(
          `INSERT INTO message (id, created_at, channel, external_id, thread, direction, actor, text, final, at, project_id, segment_id, lead_id)
           VALUES (?, ?, ?, ?, ?, 'out', 'router', ?, ?, ?, ?, ?, ?)
           ON CONFLICT (channel, external_id) DO UPDATE SET text = excluded.text, final = excluded.final, at = excluded.at
           WHERE message.final = 0`,
          id,
          at,
          fields.channel,
          externalId,
          fields.thread ?? null,
          fields.text,
          fields.final ? 1 : 0,
          at,
          answered?.project_id ?? null,
          answered?.segment_id ?? null,
          answered?.lead_id ?? null,
        );
        const row = db.get<MessageRow>(
          'SELECT * FROM message WHERE channel = ? AND external_id = ?',
          fields.channel,
          externalId,
        )!;
        if (fields.final) {
          writeChange(db, 'message.reply', { actor: 'router', messageId: fields.replyTo }, {}, { reply_id: row.id });
        }
        return row;
      });
    },

    // Without `after` this is the newest page (or older than `before`), still oldest first, for a
    // fresh view. `segment` narrows to one segment of a project; `legacy` to the old global record
    // (§6), and with a project to the part of it linked to that project.
    listMessages(q: MessageQuery & { limit: number }): MessageRow[] {
      const branches = messageBranches(q, true);
      const descending = !q.after;
      const order = descending ? 'DESC' : 'ASC';
      // The page bounds and `limit` are pushed into each branch: the newest page over both
      // branches is the newest page of each, merged and cut again.
      const whereOf = (clauses: readonly string[]): string => (clauses.length ? `WHERE ${clauses.join(' AND ')}` : '');
      const sql = `${branches.map((branch) => `SELECT * FROM (SELECT * FROM message ${whereOf(branch.clauses)} ORDER BY id ${order} LIMIT ?)`).join(' UNION ALL ')} ORDER BY id ${order} LIMIT ?`;
      const rows = db.all<MessageRow>(sql, ...branches.flatMap((branch) => [...branch.params, q.limit]), q.limit);
      return descending ? rows.reverse() : rows;
    },

    countMessages(q: MessageQuery): number {
      const branches = messageBranches(q, false);
      const whereOf = (clauses: readonly string[]): string => (clauses.length ? `WHERE ${clauses.join(' AND ')}` : '');
      if (branches.length === 1 && q.segmentId === undefined) {
        return db.get<{ count: number }>(`SELECT COUNT(*) AS count FROM message ${whereOf(branches[0]!.clauses)}`, ...branches[0]!.params)?.count ?? 0;
      }
      const sql = `${branches.map((branch) => `SELECT COUNT(*) AS count FROM message ${whereOf(branch.clauses)}`).join(' UNION ALL ')}`;
      return db.all<{ count: number }>(sql, ...branches.flatMap((branch) => branch.params)).reduce((sum, row) => sum + row.count, 0);
    },

    listChanges(filter: { messageId: string } | { taskId: string }): ChangeRow[] {
      const byMessage = 'messageId' in filter;
      return db.all<ChangeRow>(
        `SELECT seq, at, actor, message_id, task_id, run_id, action, detail_json, tool_call_id FROM change
         WHERE ${byMessage ? 'message_id' : 'task_id'} = ? ORDER BY seq`,
        byMessage ? filter.messageId : filter.taskId,
      ).map(reportAuditView);
    },

    // One page's turns at once: a conversation is drawn from one read per chunk, not one more
    // per turn (`change_by_message_seq` serves every chunk).
    listChangesForMessages(messageIds: readonly string[]): Map<string, ChangeRow[]> {
      const grouped = new Map<string, ChangeRow[]>();
      const unique = [...new Set(messageIds)];
      for (let i = 0; i < unique.length; i += 400) {
        const chunk = unique.slice(i, i + 400);
        const rows = db.all<ChangeRow>(
          `SELECT seq, at, actor, message_id, task_id, run_id, action, detail_json, tool_call_id FROM change
           WHERE message_id IN (${chunk.map(() => '?').join(', ')}) ORDER BY message_id, seq`,
          ...chunk,
        ).map(reportAuditView);
        for (const row of rows) {
          const key = row.message_id!;
          const list = grouped.get(key);
          if (list) list.push(row);
          else grouped.set(key, [row]);
        }
      }
      return grouped;
    },

    // Like the lifecycle rows, this is not something the turn itself committed.
    noteInterrupt(id: string, ctx: Ctx): void {
      write(() => lifecycle('message.interrupt', ctx, id));
    },

    // A message being handled when its turn can no longer be: none of a scope whose turn is
    // still under way (`busy`: accepts either `projectId` or `scopeKey(projectId, leadId)`).
    markProcessingUnverified(busy: readonly string[] = []): string[] {
      return write(() => {
        const open = db.all<{ id: string; project_id: string | null; lead_id: string | null }>(`SELECT id, project_id, lead_id FROM message WHERE state = 'processing' ORDER BY rowid`)
          .filter(({ project_id, lead_id }) => project_id === null || (!busy.includes(project_id) && !busy.includes(scopeKey(project_id, lead_id))));
        for (const { id } of open) {
          db.run(`UPDATE message SET state = 'unverified' WHERE id = ?`, id);
          lifecycle('message.finish', { actor: 'service' }, id, { state: 'unverified', restart: true });
        }
        return open.map(({ id }) => id);
      });
    },

    // An old backup: nobody can say whether a received message was handled later on, nor where
    // one that was waiting for a project was put since.
    markOpenUnverified(): string[] {
      return write(() => {
        const open = db.all<{ id: string }>(`SELECT id FROM message WHERE state IN ('received', 'processing', 'unassigned') ORDER BY rowid`);
        for (const { id } of open) {
          db.run(`UPDATE message SET state = 'unverified' WHERE id = ?`, id);
          lifecycle('message.finish', { actor: 'service' }, id, { state: 'unverified', restore: true });
        }
        return open.map(({ id }) => id);
      });
    },

    // ---- Segments and executor contexts (docs/design/project-sessions.md §1, §3) ----

    currentSegment,

    // The scope's current segment, opened if it has none yet.
    ensureSegment(projectId: string, leadId: string | null = null): SegmentRow {
      return currentSegment(projectId, leadId) ?? write(() => currentSegment(projectId, leadId) ?? newSegment(projectId, HOST, leadId));
    },

    // The owner's "new topic": the current segment of `(projectId, leadId)` becomes history
    // and its executor context is closed with it, in one transaction.
    newTopic(projectId: string, ctx: Ctx, leadId: string | null = null): SegmentRow {
      return write(() => {
        requireProject(projectId);
        if (leadId !== null) requireLeadForMessage(projectId, leadId);
        const current = currentSegment(projectId, leadId);
        if (current) {
          db.run(`UPDATE router_segment SET state = 'closed', closed_at = ? WHERE id = ?`, nowIso(), current.id);
          const open = db.get<{ id: string }>(
            `SELECT id FROM router_context WHERE project_id = ? AND COALESCE(lead_id, '') = ? AND state = 'open'`,
            projectId, leadId ?? '',
          );
          if (open) closeContextRow(open.id, '主人开了新话题', ctx);
        }
        return newSegment(projectId, ctx, leadId);
      });
    },

    listSegments: (projectId: string, leadId?: string | null): SegmentRow[] =>
      leadId === undefined
        ? db.all<SegmentRow>('SELECT * FROM router_segment WHERE project_id = ? ORDER BY seq', projectId)
        : db.all<SegmentRow>(
          `SELECT * FROM router_segment WHERE project_id = ? AND COALESCE(lead_id, '') = ? ORDER BY seq`,
          projectId, leadId ?? '',
        ),

    getSegment: (id: string): SegmentRow | undefined => db.get<SegmentRow>('SELECT * FROM router_segment WHERE id = ?', id),

    openContext(fields: {
      projectId: string; segmentId: string; marker: string; leadId?: string | null; hostMachineUid?: string | null;
      loginId?: string | null; loginName?: string; credentialRef?: string; launch: unknown; knowledge: unknown;
    }): ContextRow {
      return write(() => {
        const leadId = fields.leadId ?? null;
        const segment = db.get<SegmentRow>('SELECT * FROM router_segment WHERE id = ?', fields.segmentId);
        if (!segment || segment.project_id !== fields.projectId || (segment.lead_id ?? null) !== leadId) {
          throw new InputError(`项目没有这一段对话：${fields.segmentId}`);
        }
        if (segment.state !== 'current') throw new InputError(`对话的第 ${segment.seq} 段已经结束，不能再为它开负责人上下文`);
        const open = db.get<{ id: string }>(
          `SELECT id FROM router_context WHERE project_id = ? AND COALESCE(lead_id, '') = ? AND state = 'open'`,
          fields.projectId, leadId ?? '',
        );
        if (open) throw new InputError(`项目的负责人上下文 ${open.id} 还开着，不能再开一个`);
        const id = ulid();
        db.run(
          `INSERT INTO router_context (id, created_at, segment_id, project_id, marker, state, login_id, login_name, credential_ref, launch_json, knowledge_json, lead_id, host_machine_uid)
           VALUES (?, ?, ?, ?, ?, 'open', ?, ?, ?, ?, ?, ?, ?)`,
          id, nowIso(), fields.segmentId, fields.projectId, fields.marker,
          fields.loginId ?? null, fields.loginName ?? null, fields.credentialRef ?? null, JSON.stringify(fields.launch), JSON.stringify(fields.knowledge),
          leadId, fields.hostMachineUid ?? null,
        );
        writeChange(db, 'router.open', HOST, {}, {
          router_context_id: id, project_id: fields.projectId, segment_id: fields.segmentId, login: fields.loginId ?? null,
          ...(leadId ? { lead_id: leadId } : {}),
          ...(fields.hostMachineUid ? { host_machine_uid: fields.hostMachineUid } : {}),
        });
        return db.get<ContextRow>('SELECT * FROM router_context WHERE id = ?', id)!;
      });
    },

    // What a new context was given to start from (§3), kept before it is sent: the Router's
    // actual input, as a Run's snapshot is a Worker's.
    recordMaterial(id: string, material: unknown): void {
      write(() => {
        const projectId = contextProject(id);
        db.run('UPDATE router_context SET material_json = ? WHERE id = ?', JSON.stringify(material), id);
        writeChange(db, 'router.material', HOST, {}, { router_context_id: id, project_id: projectId });
      });
    },

    closeContext(id: string, reason: string): void {
      write(() => closeContextRow(id, reason, HOST));
    },

    closeScopeContext(projectId: string, leadId: string | null, reason: string, ctx: Ctx = HOST): void {
      const open = db.get<{ id: string }>(
        `SELECT id FROM router_context WHERE project_id = ? AND COALESCE(lead_id, '') = ? AND state = 'open'`,
        projectId, leadId ?? '',
      );
      if (open) closeContextRow(open.id, reason, ctx);
    },

    currentContext: (projectId: string, leadId: string | null = null): ContextRow | undefined =>
      db.get<ContextRow>(
        `SELECT * FROM router_context WHERE project_id = ? AND COALESCE(lead_id, '') = ? AND state = 'open'`,
        projectId, leadId ?? '',
      ),

    getContext: (id: string): ContextRow | undefined => db.get<ContextRow>('SELECT * FROM router_context WHERE id = ?', id),

    // Every context a process of which may still be running — one started and not seen gone, or
    // one still open, whatever was recorded of its start: the markers a start, a stop and a
    // release scan for (§3).
    liveContexts: (): ContextRow[] => db.all<ContextRow>(`SELECT * FROM router_context WHERE live_at IS NOT NULL OR state = 'open' ORDER BY rowid`),

    setContextRef(id: string, sessionRef: string): void {
      write(() => {
        const projectId = contextProject(id);
        db.run('UPDATE router_context SET session_ref = ? WHERE id = ?', sessionRef, id);
        writeChange(db, 'router.session_ref', HOST, {}, { router_context_id: id, session_ref: sessionRef, project_id: projectId });
      });
    },

    // A process was started for it: from now on its marker is one to scan for. The pid is
    // display data; the marker is what ownership rests on.
    setContextStarted(id: string, pid: number | null): void {
      write(() => db.run('UPDATE router_context SET pid = ?, live_at = ? WHERE id = ?', pid, nowIso(), id));
    },

    // A scan for its marker found nothing: no process of it runs.
    setContextCleared(id: string): void {
      write(() => db.run('UPDATE router_context SET pid = NULL, live_at = NULL WHERE id = ? AND (pid IS NOT NULL OR live_at IS NOT NULL)', id));
    },

    setContextPid(id: string, pid: number | null): void {
      write(() => db.run('UPDATE router_context SET pid = ? WHERE id = ? AND pid IS NOT ?', pid, id, pid));
    },

    // A turn's end; with the context's size when the turn reported one.
    touchContext(id: string, contextTokens?: number): void {
      write(() => contextTokens === undefined
        ? db.run('UPDATE router_context SET last_turn_at = ? WHERE id = ?', nowIso(), id)
        : db.run('UPDATE router_context SET last_turn_at = ?, context_tokens = ? WHERE id = ?', nowIso(), contextTokens, id));
    },

    // The contexts of a project, and the old global record's (`projectId` null), oldest first.
    listContexts: (projectId: string | null): ContextRow[] =>
      projectId === null
        ? db.all<ContextRow>('SELECT * FROM router_context WHERE segment_id IS NULL ORDER BY rowid')
        : db.all<ContextRow>('SELECT * FROM router_context WHERE project_id = ? ORDER BY rowid', projectId),

    // What the owner asked of a project/scope that nothing has been done about yet (§3): every message of
    // theirs about it whose turn committed no operation, oldest first. Paged by message id.
    openRequests(projectId: string, { after, limit, leadId }: { after?: string; limit: number; leadId?: string | null }): MessageRow[] {
      const leadClause = leadId === undefined ? '' : leadId === null ? 'AND m.lead_id IS NULL' : 'AND m.lead_id = ?';
      const leadParams = typeof leadId === 'string' ? [leadId] : [];
      return db.all<MessageRow>(
        `SELECT m.* FROM message m WHERE m.project_id = ? ${leadClause} AND m.direction = 'in' AND m.channel NOT IN ('internal', 'trigger')
           AND m.state IN ('processed', 'unverified') AND m.id > ?
           AND NOT EXISTS (SELECT 1 FROM change c WHERE c.message_id = m.id AND c.action NOT LIKE 'message.%' AND c.action NOT LIKE 'router.%')
         ORDER BY m.id LIMIT ?`,
        projectId, ...leadParams, after ?? '', limit,
      );
    },

    // An operation commits work, not every constraint in the owner's request. Keep the
    // original messages reachable from their causal Task after a context is rebuilt.
    taskOwnerRequests(taskId: string): MessageRow[] {
      return db.all<MessageRow>(
        `SELECT m.* FROM message m JOIN task t ON t.id = ? AND t.project_id = m.project_id
         WHERE m.direction = 'in'
           AND EXISTS (SELECT 1 FROM change c WHERE c.task_id = t.id AND c.message_id = m.id)
         ORDER BY m.id`, taskId,
      ).filter(({ channel }) => fromOwner(channel));
    },

    // The requests of a project/scope whose turn did not end as it should (§3): every one, oldest first,
    // paged by message id — straight from the ledger, never out of a window of recent history.
    unverifiedRequests(projectId: string, { after, limit, leadId }: { after?: string; limit: number; leadId?: string | null }): MessageRow[] {
      const leadClause = leadId === undefined ? '' : leadId === null ? 'AND lead_id IS NULL' : 'AND lead_id = ?';
      const leadParams = typeof leadId === 'string' ? [leadId] : [];
      return db.all<MessageRow>(
        `SELECT * FROM message WHERE project_id = ? ${leadClause} AND direction = 'in' AND state = 'unverified' AND id > ? ORDER BY id LIMIT ?`,
        projectId, ...leadParams, after ?? '', limit,
      );
    },

    // `openOnly`: only the Tasks that are not over yet (the Router's default view). `after` and
    // `limit` page that order by rowid: `after` is the last Task id of the page before.
    listTasks({ projectId, leadId, states, openOnly = false, after, limit }: { projectId?: string; leadId?: string | null; states?: TaskState[]; openOnly?: boolean; after?: string; limit?: number } = {}): TaskRow[] {
      const filters: string[] = [];
      const params: (string | number)[] = [];
      if (projectId) {
        filters.push('task.project_id = ?');
        params.push(projectId);
      }
      if (leadId !== undefined) {
        if (leadId === null) filters.push('task.lead_id IS NULL');
        else {
          filters.push('task.lead_id = ?');
          params.push(leadId);
        }
      }
      if (states?.length) {
        filters.push(`task.state IN (${states.map(() => '?').join(', ')})`);
        params.push(...states);
      } else if (openOnly) {
        filters.push(`task.state NOT IN ('done', 'abandoned')`);
      }
      if (after !== undefined) {
        // The cursor is one of this project's Tasks: another project's id is not a place in
        // this project's order.
        filters.push(projectId
          ? 'task.rowid > (SELECT rowid FROM task WHERE id = ? AND project_id = ?)'
          : 'task.rowid > (SELECT rowid FROM task WHERE id = ?)');
        params.push(after);
        if (projectId) params.push(projectId);
      }
      const where = filters.length ? `WHERE ${filters.join(' AND ')}` : '';
      const page = limit === undefined ? '' : ' LIMIT ?';
      if (limit !== undefined) params.push(limit);
      return db.all<TaskRow>(`${TASK_SELECT} ${where} ORDER BY task.rowid${page}`, ...params);
    },

    // Newest change first; `ids` picks Tasks whatever their depth.
    listTaskSummaries({ top, ids }: { top?: boolean; ids?: string[] } = {}): TaskSummary[] {
      const where = ids
        ? `task.id IN (${ids.map(() => '?').join(', ')})`
        : top
          ? 'task.parent_id IS NULL'
          : '1 = 1';
      return db.all<TaskSummary>(
        `SELECT task.id, task.created_at, task.closed_at, task.project_id, task.lead_id, task.title, task.state, task.reason, task.wake_at, task.source_json,
                task.tier, task.login_id, task.thread_pinned, task.thread_archived_at,
                COALESCE(MAX(c.at), task.created_at) AS updated_at
         FROM task
         LEFT JOIN change c ON c.task_id = task.id
         WHERE ${where} GROUP BY task.id ORDER BY updated_at DESC, task.rowid DESC`,
        ...(ids ?? []),
      );
    },

    listRunSpans(taskIds: readonly string[]): Map<string, TaskRunSpan[]> {
      const grouped = new Map<string, TaskRunSpan[]>();
      if (taskIds.length === 0) return grouped;
      const unique = [...new Set(taskIds)];
      for (let i = 0; i < unique.length; i += 400) {
        const chunk = unique.slice(i, i + 400);
        const marks = chunk.map(() => '?').join(', ');
        // Served 100% from covering index `run_by_task_summary` — zero `snapshot_json` reads.
        const rows = db.all<TaskRunSpan & { task_id: string }>(
          `SELECT id, task_id, created_at, started_at, ended_at, state, exit_kind, login_name, host
           FROM run WHERE task_id IN (${marks}) ORDER BY rowid`,
          ...chunk,
        );
        for (const { task_id, ...span } of rows) {
          const list = grouped.get(task_id);
          if (list) list.push(span);
          else grouped.set(task_id, [span]);
        }
      }
      return grouped;
    },

    // In dispatch order. All of them: the first may be waiting for a machine. None of a paused
    // project's or paused lead's (§5): they stay queued and come back with the resume.
    queuedTasks(): TaskRow[] {
      return db.all<TaskRow>(
        `${TASK_SELECT}
         LEFT JOIN project_lead pl ON pl.id = task.lead_id
         WHERE task.state = 'queued'
           AND ${RUNNING_PROJECT('task.project_id')}
           AND (task.lead_id IS NULL OR pl.paused_at IS NULL)
         ORDER BY task.priority DESC, task.created_at, task.rowid`,
      ).filter(({ project_id }) => db.mayWriteProject(project_id));
    },

    listRuns: (taskId: string): RunRow[] => db.all<RunRow>('SELECT * FROM run WHERE task_id = ? ORDER BY rowid', taskId),

    // The id and state of every Task, for the page's once-a-second comparison: nothing else of a
    // Task is read to notice that one of them changed.
    listTaskStates: (): { id: string; state: string }[] => db.all<{ id: string; state: string }>('SELECT id, state FROM task ORDER BY rowid'),

    listInputs: (taskId: string): InputRow[] =>
      db.all<InputRow>('SELECT * FROM input WHERE task_id = ? ORDER BY rowid', taskId),

    listApprovals: (taskId: string): ApprovalRow[] =>
      db.all<ApprovalRow>('SELECT * FROM approval WHERE task_id = ? ORDER BY rowid', taskId),

    listApprovalCards({
      state,
      projectId,
      leadId,
      limit,
      newestFirst,
    }: { state?: string; projectId?: string; leadId?: string | null; limit?: number; newestFirst?: boolean } = {}): ApprovalCard[] {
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
      const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
      const order = newestFirst ? 'ORDER BY COALESCE(a.decided_at, a.created_at) DESC, a.rowid DESC' : 'ORDER BY a.rowid';
      const cap = limit !== undefined && Number.isInteger(limit) && limit > 0 ? ' LIMIT ?' : '';
      if (cap) params.push(limit!);
      return db.all<ApprovalCard>(
        `SELECT a.*, COALESCE(t.title, a.title, '') AS task_title,
                COALESCE(a.project_id, t.project_id) AS project_id, p.name AS project_name,
                COALESCE(a.lead_id, t.lead_id) AS lead_id, l.name AS lead_name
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
        `SELECT a.*, COALESCE(t.title, a.title, '') AS task_title,
                COALESCE(a.project_id, t.project_id) AS project_id, p.name AS project_name,
                a.lead_id AS lead_id, l.name AS lead_name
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
        `SELECT a.*, COALESCE(t.title, a.title, '') AS task_title,
                COALESCE(a.project_id, t.project_id) AS project_id, p.name AS project_name,
                a.lead_id AS lead_id, l.name AS lead_name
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
        `SELECT a.*, COALESCE(t.title, a.title, '') AS task_title,
                COALESCE(a.project_id, t.project_id) AS project_id, p.name AS project_name,
                COALESCE(a.lead_id, t.lead_id) AS lead_id, l.name AS lead_name
         FROM approval a
         LEFT JOIN task t ON t.id = a.task_id
         LEFT JOIN project p ON p.id = COALESCE(a.project_id, t.project_id)
         LEFT JOIN project_lead l ON l.id = COALESCE(a.lead_id, t.lead_id)
         WHERE a.id = ?`,
        id,
      ),

    getProject(id: string): ProjectRow {
      const project = db.get<ProjectRow>('SELECT * FROM project WHERE id = ?', id);
      if (!project) throw new InputError(`项目不存在：${id}`);
      return project;
    },

    listProjects: (): ProjectRow[] => db.all<ProjectRow>('SELECT * FROM project ORDER BY sort_order ASC, created_at DESC, rowid DESC'),

    // Whether a project is held back (§5): paused, or archived. A Task of no project, a
    // knowledge one, never is.
    projectPaused: (projectId: string | null): boolean => projectStoppedIn(db, projectId) !== null,

    // Which hold it is, for the sentences that have to say why nothing starts.
    projectStopped: (projectId: string | null): 'paused' | 'archived' | null => projectStoppedIn(db, projectId),

    // The owner's switch, in effect at once (§5). What is running finishes; nothing new starts
    // until the resume. Setting it to what it already is changes and records nothing.
    setProjectPaused(id: string, paused: boolean, ctx: Ctx): ProjectRow {
      return write(() => {
        const project = db.get<ProjectRow>('SELECT * FROM project WHERE id = ?', id);
        if (!project) throw new InputError(`项目不存在：${id}`);
        if ((project.paused_at !== null) === paused) return project;
        const at = paused ? nowIso() : null;
        const nextEpoch = (typeof project.pause_epoch === 'number' ? project.pause_epoch : 0) + 1;
        db.run('UPDATE project SET paused_at = ?, pause_epoch = ? WHERE id = ?', at, nextEpoch, id);
        writeChange(db, paused ? 'project.pause' : 'project.resume', ctx, {}, { project_id: id, pause_epoch: nextEpoch });
        return { ...project, paused_at: at, pause_epoch: nextEpoch };
      });
    },

    // Putting a project away, and taking it out again (project-sessions, "项目的生命周期").
    // Nothing of it changes but this mark: its tasks, messages and records stay as they are,
    // and a pause it had before is still there after the restore.
    setProjectArchived(id: string, archived: boolean, ctx: Ctx): ProjectRow {
      return write(() => {
        const project = db.get<ProjectRow>('SELECT * FROM project WHERE id = ?', id);
        if (!project) throw new InputError(`项目不存在：${id}`);
        if ((project.archived_at !== null) === archived) return project;
        const at = archived ? nowIso() : null;
        const nextEpoch = (typeof project.pause_epoch === 'number' ? project.pause_epoch : 0) + 1;
        db.run('UPDATE project SET archived_at = ?, pause_epoch = ? WHERE id = ?', at, nextEpoch, id);
        writeChange(db, archived ? 'project.archive' : 'project.unarchive', ctx, {}, { project_id: id, pause_epoch: nextEpoch });
        return { ...project, archived_at: at, pause_epoch: nextEpoch };
      });
    },
  };
}
