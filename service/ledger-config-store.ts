// Dedicated SQLite store for v69 `config_proposal` and `action_card` tables.
// Single DDL source of truth shared between `service/db.ts` and `service/migrate-v69.ts`.
import type { DatabaseSync, SQLInputValue } from 'node:sqlite';
import {
  ACTION_CARD_KINDS, ACTION_CARD_STATUSES, ACTION_ID_TO_LEGACY6_KIND, CONFIG_DELIVERY_MODES,
  CONFIG_DOMAINS, CONFIG_PROPOSAL_ORIGINS, CONFIG_PROPOSAL_STATUSES, CONFIG_RISK_LEVELS,
  CONFIG_ROLLBACK_MODES, CONFIG_SCOPES, LEGACY6_KIND_TO_ACTION_ID, isConfigProposalStatus,
  isLegacy6ActionId, isLegacy6Kind, type ActionCardKind, type ActionCardStatus,
  type ConfigDeliveryMode, type ConfigDomain, type ConfigProposalOrigin, type ConfigProposalStatus,
  type ConfigRiskLevel, type ConfigRollbackMode, type ConfigScope, type Legacy6Kind,
} from '../shared/config-parity.ts';
import { withWriteTransaction } from './ledger-policy-store.ts';

const sqlLiterals = (values: readonly string[]): string => values.map((v) => `'${v}'`).join(', ');
export const V69_NEW_TABLES = ['config_proposal', 'action_card'] as const;

export const CONFIG_PARITY_TABLES_AND_INDEXES_DDL = `
CREATE TABLE IF NOT EXISTS config_proposal (
  id TEXT PRIMARY KEY,
  created_at TEXT NOT NULL,
  action_id TEXT NOT NULL,
  domain TEXT NOT NULL CHECK (domain IN (${sqlLiterals(CONFIG_DOMAINS)})),
  risk_level TEXT NOT NULL CHECK (risk_level IN (${sqlLiterals(CONFIG_RISK_LEVELS)})),
  delivery TEXT NOT NULL CHECK (delivery IN (${sqlLiterals(CONFIG_DELIVERY_MODES)})),
  scope TEXT NOT NULL CHECK (scope IN (${sqlLiterals(CONFIG_SCOPES)})),
  project_id TEXT,
  project_name TEXT,
  lead_id TEXT,
  segment_id TEXT,
  message_id TEXT,
  tool_call_id TEXT,
  proposer TEXT NOT NULL,
  origin TEXT NOT NULL CHECK (origin IN (${sqlLiterals(CONFIG_PROPOSAL_ORIGINS)})),
  reason TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN (${sqlLiterals(CONFIG_PROPOSAL_STATUSES)})),
  rollback_mode TEXT NOT NULL CHECK (rollback_mode IN (${sqlLiterals(CONFIG_ROLLBACK_MODES)})),
  input_json TEXT NOT NULL,
  before_json TEXT,
  diff_json TEXT NOT NULL DEFAULT '[]',
  config_version TEXT,
  applied_version TEXT,
  idempotency_key TEXT,
  summary TEXT NOT NULL,
  before_text TEXT NOT NULL DEFAULT '',
  after_text TEXT NOT NULL DEFAULT '',
  requires_restart INTEGER NOT NULL DEFAULT 0 CHECK (requires_restart IN (0, 1)),
  decided_at TEXT,
  decided_by TEXT,
  decision_note TEXT,
  reverted_at TEXT,
  reverted_by TEXT
) STRICT;
CREATE INDEX IF NOT EXISTS idx_config_proposal_status_created ON config_proposal(status, created_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_config_proposal_scope_project ON config_proposal(scope, project_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_config_proposal_segment ON config_proposal(segment_id, created_at DESC) WHERE segment_id IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS idx_config_proposal_idempotency ON config_proposal(scope, COALESCE(project_id, ''), action_id, idempotency_key) WHERE idempotency_key IS NOT NULL;

CREATE TABLE IF NOT EXISTS action_card (
  id TEXT PRIMARY KEY,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  card_kind TEXT NOT NULL CHECK (card_kind IN (${sqlLiterals(ACTION_CARD_KINDS)})),
  action_id TEXT,
  scope TEXT NOT NULL CHECK (scope IN (${sqlLiterals(CONFIG_SCOPES)})),
  project_id TEXT,
  lead_id TEXT,
  segment_id TEXT,
  message_id TEXT,
  tool_call_id TEXT,
  origin TEXT NOT NULL CHECK (origin IN (${sqlLiterals(CONFIG_PROPOSAL_ORIGINS)})),
  title TEXT NOT NULL,
  reason TEXT NOT NULL,
  target_key TEXT NOT NULL DEFAULT '',
  params_json TEXT NOT NULL DEFAULT '{}',
  status TEXT NOT NULL CHECK (status IN (${sqlLiterals(ACTION_CARD_STATUSES)})),
  ticket_hash TEXT,
  ticket_expires_at TEXT,
  bound_session_id TEXT,
  flow_session_id TEXT,
  completed_at TEXT,
  completed_by TEXT,
  receipt_summary TEXT,
  receipt_message_id TEXT
) STRICT;
CREATE INDEX IF NOT EXISTS idx_action_card_status_expires ON action_card(status, expires_at);
CREATE INDEX IF NOT EXISTS idx_action_card_project_status ON action_card(project_id, status, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_action_card_segment ON action_card(segment_id, created_at DESC) WHERE segment_id IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS idx_action_card_active_dedupe ON action_card(card_kind, target_key, COALESCE(project_id, '')) WHERE status IN ('open', 'in_progress');`;

export interface StoredConfigProposalRow {
  readonly id: string; readonly created_at: string; readonly action_id: string; readonly domain: ConfigDomain;
  readonly risk_level: ConfigRiskLevel; readonly delivery: ConfigDeliveryMode; readonly scope: ConfigScope;
  readonly project_id: string | null; readonly project_name: string | null; readonly lead_id: string | null;
  readonly segment_id: string | null; readonly message_id: string | null; readonly tool_call_id: string | null;
  readonly proposer: string; readonly origin: ConfigProposalOrigin; readonly reason: string;
  readonly status: ConfigProposalStatus; readonly rollback_mode: ConfigRollbackMode;
  readonly input_json: string; readonly before_json: string | null; readonly diff_json: string;
  readonly config_version: string | null; readonly applied_version: string | null; readonly idempotency_key: string | null;
  readonly summary: string; readonly before_text: string; readonly after_text: string; readonly requires_restart: number;
  readonly decided_at: string | null; readonly decided_by: string | null; readonly decision_note: string | null;
  readonly reverted_at: string | null; readonly reverted_by: string | null;
}

export interface StoredActionCardRow {
  readonly id: string; readonly created_at: string; readonly expires_at: string; readonly card_kind: ActionCardKind;
  readonly action_id: string | null; readonly scope: ConfigScope; readonly project_id: string | null;
  readonly lead_id: string | null; readonly segment_id: string | null; readonly message_id: string | null;
  readonly tool_call_id: string | null; readonly origin: ConfigProposalOrigin; readonly title: string;
  readonly reason: string; readonly target_key: string; readonly params_json: string; readonly status: ActionCardStatus;
  readonly ticket_hash: string | null; readonly ticket_expires_at: string | null; readonly bound_session_id: string | null;
  readonly flow_session_id: string | null; readonly completed_at: string | null; readonly completed_by: string | null;
  readonly receipt_summary: string | null; readonly receipt_message_id: string | null;
}

export interface ProposalCasPatch {
  readonly status: ConfigProposalStatus;
  readonly before_json?: string | null; readonly diff_json?: string; readonly summary?: string;
  readonly before_text?: string; readonly after_text?: string; readonly applied_version?: string | null;
  readonly decided_at?: string | null; readonly decided_by?: string | null; readonly decision_note?: string | null;
  readonly reverted_at?: string | null; readonly reverted_by?: string | null;
}

const LEGACY_META: Readonly<Record<Legacy6Kind, { actionId: string; domain: ConfigDomain; riskLevel: ConfigRiskLevel }>> = {
  global_setting: { actionId: LEGACY6_KIND_TO_ACTION_ID.global_setting, domain: 'settings', riskLevel: 'L1' },
  global_dispatch_slots: { actionId: LEGACY6_KIND_TO_ACTION_ID.global_dispatch_slots, domain: 'dispatch', riskLevel: 'L1' },
  project_dispatch_slots: { actionId: LEGACY6_KIND_TO_ACTION_ID.project_dispatch_slots, domain: 'dispatch', riskLevel: 'L1' },
  project_router: { actionId: LEGACY6_KIND_TO_ACTION_ID.project_router, domain: 'project', riskLevel: 'L1' },
  project_machines: { actionId: LEGACY6_KIND_TO_ACTION_ID.project_machines, domain: 'project', riskLevel: 'L2' },
  login_max_runs: { actionId: LEGACY6_KIND_TO_ACTION_ID.login_max_runs, domain: 'account', riskLevel: 'L1' },
};

const optStr = (v: unknown): string | null => (typeof v === 'string' ? v : null);

// Maps a legacy `setting.config_proposals_v1` JSON object into a canonical v69 `config_proposal` row.
export function mapLegacyProposalToRow(raw: unknown, fallbackAt: string): StoredConfigProposalRow | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const item = raw as Record<string, unknown>;
  if (typeof item.id !== 'string' || item.id.trim() === '') return null;
  const change = item.change && typeof item.change === 'object' && !Array.isArray(item.change) ? (item.change as Record<string, unknown>) : null;
  const meta = isLegacy6Kind(change?.kind) ? LEGACY_META[change!.kind] : null;
  const actionId = typeof item.action_id === 'string' && item.action_id ? item.action_id : (meta?.actionId ?? 'settings.update_tunable');
  const status: ConfigProposalStatus = isConfigProposalStatus(item.status) ? item.status : 'rejected';
  const proposer = typeof item.proposer === 'string' && item.proposer ? item.proposer : 'router';
  const origin: ConfigProposalOrigin = item.origin === 'owner' || proposer === 'owner' || proposer === 'console' ? 'owner' : 'internal';
  const inputObj = change ? { ...change } : (item.input && typeof item.input === 'object' ? { ...(item.input as Record<string, unknown>) } : {});
  delete inputObj.kind;
  const decidedAt = optStr(item.decided_at);
  const decidedBy = optStr(item.decided_by);
  return {
    id: item.id, created_at: typeof item.created_at === 'string' && item.created_at ? item.created_at : fallbackAt,
    action_id: actionId, domain: meta?.domain ?? 'settings', risk_level: meta?.riskLevel ?? 'L1', delivery: 'approve_diff',
    scope: item.scope === 'project' ? 'project' : 'global',
    project_id: optStr(item.project_id), project_name: optStr(item.project_name),
    lead_id: optStr(item.lead_id), segment_id: optStr(item.segment_id),
    message_id: optStr(item.message_id), tool_call_id: optStr(item.tool_call_id),
    proposer, origin, reason: typeof item.reason === 'string' ? item.reason : '', status, rollback_mode: 'snapshot',
    input_json: JSON.stringify(inputObj), before_json: item.before === undefined ? null : JSON.stringify(item.before),
    diff_json: Array.isArray(item.diff) ? JSON.stringify(item.diff) : '[]',
    config_version: optStr(item.config_version), applied_version: optStr(item.applied_version),
    idempotency_key: optStr(item.idempotency_key), summary: typeof item.summary === 'string' ? item.summary : actionId,
    before_text: typeof item.before_text === 'string' ? item.before_text : '',
    after_text: typeof item.after_text === 'string' ? item.after_text : '',
    requires_restart: item.requires_restart === true || item.requires_restart === 1 ? 1 : 0,
    decided_at: decidedAt, decided_by: decidedBy, decision_note: optStr(item.decision_note),
    reverted_at: optStr(item.reverted_at) ?? (status === 'reverted' ? decidedAt : null),
    reverted_by: optStr(item.reverted_by) ?? (status === 'reverted' ? decidedBy : null),
  };
}

export function proposalRowToLegacyWire(row: StoredConfigProposalRow): Record<string, unknown> {
  let parsedInput: Record<string, unknown> = {};
  try { parsedInput = JSON.parse(row.input_json) as Record<string, unknown>; } catch { parsedInput = {}; }
  let before: unknown = undefined;
  if (row.before_json !== null) { try { before = JSON.parse(row.before_json); } catch { before = null; } }
  const legacyKind = isLegacy6ActionId(row.action_id) ? ACTION_ID_TO_LEGACY6_KIND[row.action_id] : undefined;
  return {
    id: row.id, created_at: row.created_at, scope: row.scope, project_id: row.project_id,
    project_name: row.project_name, proposer: row.proposer, reason: row.reason, status: row.status,
    ...(legacyKind ? { change: { kind: legacyKind, ...parsedInput } } : {}), before,
    ...(row.config_version === null ? {} : { config_version: row.config_version }),
    ...(row.applied_version === null ? {} : { applied_version: row.applied_version }),
    summary: row.summary, before_text: row.before_text, after_text: row.after_text,
    decided_at: row.decided_at, decided_by: row.decided_by, decision_note: row.decision_note,
  };
}

export type ConfigStoreDb = DatabaseSync | { readonly sqlite: DatabaseSync };
export interface LedgerConfigStoreOptions { readonly write?: <T>(fn: () => T) => T; }

const INSERT_PROPOSAL_SQL = `INSERT INTO config_proposal (
  id, created_at, action_id, domain, risk_level, delivery, scope, project_id, project_name,
  lead_id, segment_id, message_id, tool_call_id, proposer, origin, reason, status, rollback_mode,
  input_json, before_json, diff_json, config_version, applied_version, idempotency_key,
  summary, before_text, after_text, requires_restart, decided_at, decided_by, decision_note,
  reverted_at, reverted_by
) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`;

const proposalInsertParams = (r: StoredConfigProposalRow): SQLInputValue[] => [
  r.id, r.created_at, r.action_id, r.domain, r.risk_level, r.delivery, r.scope, r.project_id, r.project_name,
  r.lead_id, r.segment_id, r.message_id, r.tool_call_id, r.proposer, r.origin, r.reason, r.status, r.rollback_mode,
  r.input_json, r.before_json, r.diff_json, r.config_version, r.applied_version, r.idempotency_key,
  r.summary, r.before_text, r.after_text, r.requires_restart, r.decided_at, r.decided_by, r.decision_note,
  r.reverted_at, r.reverted_by,
];

export function insertProposalRowSql(conn: DatabaseSync, row: StoredConfigProposalRow, ignoreConflict = false): void {
  const sql = ignoreConflict ? INSERT_PROPOSAL_SQL.replace('INSERT INTO', 'INSERT OR IGNORE INTO') : INSERT_PROPOSAL_SQL;
  conn.prepare(sql).run(...proposalInsertParams(row));
}

const CAS_PATCH_COLUMNS: readonly (keyof ProposalCasPatch)[] = [
  'before_json', 'diff_json', 'summary', 'before_text', 'after_text',
  'applied_version', 'decided_at', 'decided_by', 'decision_note', 'reverted_at', 'reverted_by',
];

export function createLedgerConfigStore(source: ConfigStoreDb, options: LedgerConfigStoreOptions = {}) {
  const liveDb = (): DatabaseSync => ('sqlite' in source ? source.sqlite : source);
  const runWrite = <T>(fn: () => T): T => {
    const conn = liveDb();
    if (options.write && !conn.isTransaction) return options.write(() => withWriteTransaction(liveDb(), fn));
    return withWriteTransaction(conn, fn);
  };
  const readProposal = (id: string): StoredConfigProposalRow | null =>
    (liveDb().prepare('SELECT * FROM config_proposal WHERE id = ?').get(id) as unknown as StoredConfigProposalRow | undefined) ?? null;
  const readCard = (id: string): StoredActionCardRow | null =>
    (liveDb().prepare('SELECT * FROM action_card WHERE id = ?').get(id) as unknown as StoredActionCardRow | undefined) ?? null;

  return {
    listConfigProposals(filter?: { status?: ConfigProposalStatus; projectId?: string; scope?: ConfigScope; segmentId?: string; limit?: number }): StoredConfigProposalRow[] {
      const clauses: string[] = [];
      const params: SQLInputValue[] = [];
      if (filter?.status !== undefined) { clauses.push('status = ?'); params.push(filter.status); }
      if (filter?.scope !== undefined) { clauses.push('scope = ?'); params.push(filter.scope); }
      if (filter?.projectId !== undefined) { clauses.push("(project_id = ? OR scope = 'global')"); params.push(filter.projectId); }
      if (filter?.segmentId !== undefined) { clauses.push('segment_id = ?'); params.push(filter.segmentId); }
      const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
      const limit = filter?.limit !== undefined && filter.limit > 0 ? `LIMIT ${Math.floor(filter.limit)}` : '';
      return liveDb().prepare(`SELECT * FROM config_proposal ${where} ORDER BY created_at DESC, id DESC ${limit}`).all(...params) as unknown as StoredConfigProposalRow[];
    },

    getProposal: readProposal,

    findProposalByIdempotency(scope: ConfigScope, projectId: string | null, actionId: string, key: string): StoredConfigProposalRow | null {
      const row = liveDb().prepare("SELECT * FROM config_proposal WHERE scope = ? AND COALESCE(project_id, '') = ? AND action_id = ? AND idempotency_key = ?")
        .get(scope, projectId ?? '', actionId, key);
      return (row as unknown as StoredConfigProposalRow | undefined) ?? null;
    },

    findPendingDuplicate(actionId: string, inputJson: string, configVersion: string | null): StoredConfigProposalRow | null {
      const row = liveDb().prepare("SELECT * FROM config_proposal WHERE status = 'pending' AND action_id = ? AND input_json = ? AND config_version IS ? ORDER BY created_at DESC, id DESC LIMIT 1")
        .get(actionId, inputJson, configVersion);
      return (row as unknown as StoredConfigProposalRow | undefined) ?? null;
    },

    insertProposal: (row: StoredConfigProposalRow): StoredConfigProposalRow => runWrite(() => { insertProposalRowSql(liveDb(), row, false); return row; }),

    casTransitionProposal(id: string, fromStatuses: readonly ConfigProposalStatus[], patch: ProposalCasPatch): StoredConfigProposalRow | null {
      if (fromStatuses.length === 0) return null;
      return runWrite(() => {
        const sets: string[] = ['status = ?'];
        const params: SQLInputValue[] = [patch.status];
        for (const key of CAS_PATCH_COLUMNS) {
          if (Object.hasOwn(patch, key)) { sets.push(`${key} = ?`); params.push((patch[key] ?? null) as SQLInputValue); }
        }
        const placeholders = fromStatuses.map(() => '?').join(', ');
        params.push(id, ...fromStatuses);
        const res = liveDb().prepare(`UPDATE config_proposal SET ${sets.join(', ')} WHERE id = ? AND status IN (${placeholders})`).run(...params);
        return Number(res.changes) === 1 ? readProposal(id) : null;
      });
    },

    replaceLegacyProposals(rows: readonly StoredConfigProposalRow[]): void {
      runWrite(() => {
        const conn = liveDb();
        conn.exec('DELETE FROM config_proposal');
        for (const row of rows) insertProposalRowSql(conn, row, true);
      });
    },

    readLegacyProposalsJson(limit = 80): string | null {
      const rows = this.listConfigProposals({ limit });
      return rows.length === 0 ? null : JSON.stringify(rows.map(proposalRowToLegacyWire));
    },

    writeLegacyProposalsJson(rawJson: string, fallbackAt: string): void {
      let parsed: unknown;
      try { parsed = JSON.parse(rawJson); } catch { parsed = []; }
      const rows: StoredConfigProposalRow[] = [];
      if (Array.isArray(parsed)) {
        for (const item of parsed) { const mapped = mapLegacyProposalToRow(item, fallbackAt); if (mapped) rows.push(mapped); }
      }
      this.replaceLegacyProposals(rows);
    },

    listActionCards(filter?: { status?: ActionCardStatus; projectId?: string; segmentId?: string; limit?: number }): StoredActionCardRow[] {
      const clauses: string[] = [];
      const params: SQLInputValue[] = [];
      if (filter?.status !== undefined) { clauses.push('status = ?'); params.push(filter.status); }
      if (filter?.projectId !== undefined) { clauses.push("(project_id = ? OR scope = 'global')"); params.push(filter.projectId); }
      if (filter?.segmentId !== undefined) { clauses.push('segment_id = ?'); params.push(filter.segmentId); }
      const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
      const limit = filter?.limit !== undefined && filter.limit > 0 ? `LIMIT ${Math.floor(filter.limit)}` : '';
      return liveDb().prepare(`SELECT * FROM action_card ${where} ORDER BY created_at DESC, id DESC ${limit}`).all(...params) as unknown as StoredActionCardRow[];
    },

    getActionCard: readCard,

    findActiveActionCard(cardKind: ActionCardKind, targetKey: string, projectId: string | null): StoredActionCardRow | null {
      const row = liveDb().prepare("SELECT * FROM action_card WHERE status IN ('open', 'in_progress') AND card_kind = ? AND target_key = ? AND COALESCE(project_id, '') = ? LIMIT 1")
        .get(cardKind, targetKey, projectId ?? '');
      return (row as unknown as StoredActionCardRow | undefined) ?? null;
    },

    countActiveActionCards(projectId: string | null): { projectCount: number; globalCount: number } {
      const conn = liveDb();
      const globalRow = conn.prepare("SELECT COUNT(*) AS n FROM action_card WHERE status IN ('open', 'in_progress')").get() as { n: number };
      const projectRow = projectId === null ? { n: 0 } : (conn.prepare("SELECT COUNT(*) AS n FROM action_card WHERE status IN ('open', 'in_progress') AND project_id = ?").get(projectId) as { n: number });
      return { projectCount: Number(projectRow.n), globalCount: Number(globalRow.n) };
    },

    insertActionCard(row: StoredActionCardRow): StoredActionCardRow {
      return runWrite(() => {
        liveDb().prepare(`INSERT INTO action_card (
          id, created_at, expires_at, card_kind, action_id, scope, project_id, lead_id,
          segment_id, message_id, tool_call_id, origin, title, reason, target_key, params_json,
          status, ticket_hash, ticket_expires_at, bound_session_id, flow_session_id,
          completed_at, completed_by, receipt_summary, receipt_message_id
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
          row.id, row.created_at, row.expires_at, row.card_kind, row.action_id, row.scope, row.project_id, row.lead_id,
          row.segment_id, row.message_id, row.tool_call_id, row.origin, row.title, row.reason, row.target_key, row.params_json,
          row.status, row.ticket_hash, row.ticket_expires_at, row.bound_session_id, row.flow_session_id,
          row.completed_at, row.completed_by, row.receipt_summary, row.receipt_message_id,
        );
        return row;
      });
    },

    expireOverdueActionCards(nowIso: string): number {
      return runWrite(() => Number(liveDb().prepare("UPDATE action_card SET status = 'expired', ticket_hash = NULL, ticket_expires_at = NULL WHERE status IN ('open', 'in_progress') AND expires_at <= ?").run(nowIso).changes));
    },

    beginActionCard(input: { id: string; nowIso: string; ticketHash: string; ticketExpiresAt: string; boundSessionId: string; flowSessionId?: string | null }): StoredActionCardRow | null {
      return runWrite(() => {
        const res = liveDb().prepare(`UPDATE action_card
          SET status = 'in_progress', ticket_hash = ?, ticket_expires_at = ?, bound_session_id = ?, flow_session_id = COALESCE(?, flow_session_id)
          WHERE id = ? AND status = 'open' AND expires_at > ?`)
          .run(input.ticketHash, input.ticketExpiresAt, input.boundSessionId, input.flowSessionId ?? null, input.id, input.nowIso);
        return Number(res.changes) === 1 ? readCard(input.id) : null;
      });
    },

    consumeActionCard(input: { id: string; nowIso: string; boundSessionId: string; completedBy: string; receiptSummary: string; receiptMessageId: string | null; flowSessionId?: string | null }): StoredActionCardRow | null {
      return runWrite(() => {
        const res = liveDb().prepare(`UPDATE action_card
          SET status = 'completed', ticket_hash = NULL, ticket_expires_at = NULL,
              completed_at = ?, completed_by = ?, receipt_summary = ?, receipt_message_id = ?, flow_session_id = COALESCE(?, flow_session_id)
          WHERE id = ? AND status = 'in_progress' AND bound_session_id = ?
            AND ticket_hash IS NOT NULL AND ticket_expires_at > ? AND expires_at > ?`)
          .run(input.nowIso, input.completedBy, input.receiptSummary, input.receiptMessageId, input.flowSessionId ?? null, input.id, input.boundSessionId, input.nowIso, input.nowIso);
        return Number(res.changes) === 1 ? readCard(input.id) : null;
      });
    },

    setActionCardReceiptMessage(id: string, messageId: string): StoredActionCardRow | null {
      return runWrite(() => { liveDb().prepare('UPDATE action_card SET receipt_message_id = ? WHERE id = ?').run(messageId, id); return readCard(id); });
    },

    cancelActionCard(id: string, actor: string, nowIso: string, note?: string | null): StoredActionCardRow | null {
      return runWrite(() => {
        const res = liveDb().prepare(`UPDATE action_card
          SET status = 'cancelled', ticket_hash = NULL, ticket_expires_at = NULL, completed_at = ?, completed_by = ?, receipt_summary = ?
          WHERE id = ? AND status IN ('open', 'in_progress')`).run(nowIso, actor, note ?? null, id);
        return Number(res.changes) === 1 ? readCard(id) : null;
      });
    },

    pruneTerminalRecords(opts?: { keepProposals?: number; keepCards?: number }): { proposalsPruned: number; cardsPruned: number } {
      const keepProposals = Math.max(20, opts?.keepProposals ?? 500);
      const keepCards = Math.max(20, opts?.keepCards ?? 200);
      return runWrite(() => {
        const conn = liveDb();
        const pRes = conn.prepare(`DELETE FROM config_proposal WHERE status != 'pending' AND id NOT IN (SELECT id FROM config_proposal WHERE status != 'pending' ORDER BY created_at DESC, id DESC LIMIT ?)`).run(keepProposals);
        const cRes = conn.prepare(`DELETE FROM action_card WHERE status NOT IN ('open', 'in_progress') AND id NOT IN (SELECT id FROM action_card WHERE status NOT IN ('open', 'in_progress') ORDER BY created_at DESC, id DESC LIMIT ?)`).run(keepCards);
        return { proposalsPruned: Number(pRes.changes), cardsPruned: Number(cRes.changes) };
      });
    },
  };
}

export type LedgerConfigStore = ReturnType<typeof createLedgerConfigStore>;
