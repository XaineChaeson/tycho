// Domain Leads inside a project (docs/design/domain-leads.md):
// Persistent scoped coordinators (`active` <-> `dormant` -> `retired`) with optional
// machine-pool placement and strict 2-level hierarchy enforced structurally.
import { isGrantId, type GrantId } from '../shared/grants.ts';
import type { LeadState } from '../shared/task-semantics.ts';
import { isTierId, type TierId } from '../shared/tiers.ts';
import type { Ctx, Db } from './db.ts';
import { nowIso, writeChange } from './db.ts';
import { InputError } from './errors.ts';
import { ulid } from './ids.ts';
import type { SettingKey, SettingValue } from './settings.ts';

import type { LeadPlacementMode } from '../shared/project-lead.ts';
export type { LeadState, LeadPlacementMode };
export type LeadOfflinePolicy = 'queue' | 'fallback_host';
export type LeadLocalAccess = 'readonly';

export interface RouterScope {
  projectId: string;
  leadId: string | null;
}

export const scopeKey = (projectId: string, leadId: string | null = null): string =>
  leadId ? `${projectId}::${leadId}` : projectId;

export function parseScopeKey(key: string): RouterScope {
  const idx = key.indexOf('::');
  if (idx === -1) return { projectId: key, leadId: null };
  const leadId = key.slice(idx + 2);
  return { projectId: key.slice(0, idx), leadId: leadId === '' ? null : leadId };
}

export interface ProjectLeadRow {
  id: string;
  created_at: string;
  updated_at: string;
  project_id: string;
  name: string;
  charter: string;
  state: LeadState;
  pinned: number;
  dormant_after_days: number | null;
  placement_mode: LeadPlacementMode;
  placement_machines_json: string;
  offline_policy: LeadOfflinePolicy;
  local_access: LeadLocalAccess | 'controller';
  default_source_id: string | null;
  default_machine_id: string | null;
  default_pool_id: string | null;
  router_account: string | null;
  router_tier: TierId | null;
  grants_override_json: string | null;
  wiki_prefixes_json: string;
  sort_order: number;
  last_active_at: string;
  dormant_at: string | null;
  retired_at: string | null;
  retire_reason: string | null;
  paused_at: string | null;
  pause_epoch: number;
}

export interface ProjectLeadView {
  id: string;
  created_at: string;
  updated_at: string;
  project_id: string;
  name: string;
  charter: string;
  state: LeadState;
  pinned: boolean;
  dormant_after_days: number | null;
  effective_dormant_days: number;
  placement_mode: LeadPlacementMode;
  placement_machines: string[];
  offline_policy: LeadOfflinePolicy;
  local_access: LeadLocalAccess;
  default_source_id: string | null;
  default_machine_id: string | null;
  default_pool_id: string | null;
  router_account: string | null;
  router_tier: TierId | null;
  grants_override: GrantId[] | null;
  wiki_prefixes: string[];
  sort_order: number;
  last_active_at: string;
  dormant_at: string | null;
  retired_at: string | null;
  retire_reason: string | null;
  paused_at: string | null;
  pause_epoch: number;
  // Live runtime counters for UI badges & router summaries.
  active_tasks: number;
  running_tasks: number;
  queued_tasks: number;
  scheduled_tasks: number;
  held_tasks: number;
  ready_tasks: number;
  waiting_tasks: number;
  running_titles: string[];
  open_decisions: number;
  pending_messages: number;
  host_machine_uid: string | null;
}

export interface ScopeLoadSummary {
  active_tasks: number;
  running_tasks: number;
  queued_tasks: number;
  scheduled_tasks: number;
  held_tasks: number;
  ready_tasks: number;
  waiting_tasks: number;
  running_titles: string[];
  open_decisions: number;
  pending_messages: number;
}

export interface CreateLeadInput {
  name: string;
  charter?: string;
  pinned?: boolean;
  dormant_after_days?: number | null;
  placement_mode?: LeadPlacementMode;
  placement_machines?: readonly string[];
  offline_policy?: LeadOfflinePolicy;
  local_access?: ProjectLeadRow['local_access'];
  default_source_id?: string | null;
  default_machine_id?: string | null;
  default_pool_id?: string | null;
  router_account?: string | null;
  router_tier?: string | null;
  grants_override?: readonly string[] | null;
  wiki_prefixes?: readonly string[];
  sort_order?: number;
}

export type UpdateLeadInput = Partial<CreateLeadInput>;

export interface RetireLeadInput {
  reason?: string;
  migrateToLeadId?: string | null;
  migrateToProject?: boolean;
}

const MAX_NAME_CHARS = 60;
const MAX_CHARTER_CHARS = 2000;
const PLACEMENT_MODES: readonly LeadPlacementMode[] = ['host', 'machine'];
const OFFLINE_POLICIES: readonly LeadOfflinePolicy[] = ['queue', 'fallback_host'];

function normalizeName(raw: unknown): string {
  if (typeof raw !== 'string') throw new InputError('分管负责人名称不能为空');
  const trimmed = raw.trim().replace(/\s+/g, ' ');
  if (trimmed === '') throw new InputError('分管负责人名称不能为空');
  if (trimmed.length > MAX_NAME_CHARS) throw new InputError(`分管负责人名称不能超过 ${MAX_NAME_CHARS} 个字`);
  return trimmed;
}

function normalizeCharter(raw: unknown): string {
  if (raw === undefined || raw === null) return '';
  if (typeof raw !== 'string') throw new InputError('职责边界说明必须是文字');
  const trimmed = raw.trim();
  if (trimmed.length > MAX_CHARTER_CHARS) throw new InputError(`职责边界说明不能超过 ${MAX_CHARTER_CHARS} 个字`);
  return trimmed;
}

function normalizeDormantDays(raw: unknown): number | null {
  if (raw === undefined || raw === null || raw === '') return null;
  const n = typeof raw === 'number' ? raw : Number(raw);
  if (!Number.isInteger(n) || n < 1 || n > 365) throw new InputError('休眠天数须为 1 到 365 的整数，或留空沿用全局设置');
  return n;
}

function normalizePlacementMode(raw: unknown): LeadPlacementMode {
  if (raw === undefined || raw === null || raw === '') return 'host';
  if (typeof raw === 'string' && (PLACEMENT_MODES as readonly string[]).includes(raw)) return raw as LeadPlacementMode;
  throw new InputError(`运行位置不对：${String(raw)}（可选 host 或 machine）`);
}

function normalizeOfflinePolicy(raw: unknown): LeadOfflinePolicy {
  if (raw === undefined || raw === null || raw === '') return 'queue';
  if (typeof raw === 'string' && (OFFLINE_POLICIES as readonly string[]).includes(raw)) return raw as LeadOfflinePolicy;
  throw new InputError(`离线策略不对：${String(raw)}（可选 queue 或 fallback_host）`);
}

function normalizeStringList(raw: unknown, label: string): string[] {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) throw new InputError(`${label}应为字符串列表`);
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== 'string') throw new InputError(`${label}应为字符串列表`);
    const trimmed = item.trim();
    if (trimmed === '' || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out;
}

function normalizeGrantsOverride(raw: unknown): GrantId[] | null {
  if (raw === undefined || raw === null) return null;
  if (!Array.isArray(raw)) throw new InputError('授权覆写应为数组或 null');
  const out: GrantId[] = [];
  for (const item of raw) {
    if (typeof item !== 'string' || !isGrantId(item)) throw new InputError(`不认识的授权项：${String(item)}`);
    if (!out.includes(item)) out.push(item);
  }
  return out;
}

function normalizeOptionalString(raw: unknown): string | null {
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== 'string') throw new InputError('字段应为字符串或空');
  const trimmed = raw.trim();
  return trimmed === '' ? null : trimmed;
}

function normalizeTier(raw: unknown): TierId | null {
  const s = normalizeOptionalString(raw);
  if (s === null) return null;
  if (!isTierId(s)) throw new InputError(`档位不对：${s}（可选 light / standard）`);
  return s;
}

function parseJsonArray(raw: string | null | undefined): string[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed) ? parsed.filter((v): v is string => typeof v === 'string') : [];
  } catch {
    return [];
  }
}

export function createLeads(
  db: Db,
  write: <T>(fn: () => T) => T,
  options: {
    tuned: <K extends SettingKey>(key: K) => SettingValue<K>;
    closeScopeContext: (projectId: string, leadId: string, reason: string, ctx: Ctx) => void;
  },
) {
  function requireProject(projectId: string): void {
    if (!db.get('SELECT 1 FROM project WHERE id = ?', projectId)) {
      throw new InputError(`项目不存在：${projectId}`);
    }
  }

  function loadLeadRow(leadId: string): ProjectLeadRow {
    const row = db.get<ProjectLeadRow>('SELECT * FROM project_lead WHERE id = ?', leadId);
    if (!row) throw new InputError(`分管负责人不存在：${leadId}`);
    return row;
  }

  function scopeLoadCounts(projectId: string, leadId: string | null): ScopeLoadSummary {
    const taskRows = leadId === null
      ? db.all<{ state: string; n: number }>(
        `SELECT state, COUNT(*) AS n FROM task WHERE project_id = ? AND lead_id IS NULL AND state NOT IN ('done', 'abandoned') GROUP BY state`,
        projectId,
      )
      : db.all<{ state: string; n: number }>(
        `SELECT state, COUNT(*) AS n FROM task WHERE project_id = ? AND lead_id = ? AND state NOT IN ('done', 'abandoned') GROUP BY state`,
        projectId,
        leadId,
      );
    let activeTasks = 0;
    let runningTasks = 0;
    let queuedTasks = 0;
    let scheduledTasks = 0;
    let heldTasks = 0;
    let readyTasks = 0;
    let waitingTasks = 0;
    for (const r of taskRows) {
      activeTasks += r.n;
      if (r.state === 'running' || r.state === 'stopping' || r.state === 'needs_verification') runningTasks += r.n;
      else if (r.state === 'queued') queuedTasks += r.n;
      else if (r.state === 'waiting_timer') scheduledTasks += r.n;
      else if (r.state === 'held') heldTasks += r.n;
      else if (r.state === 'ready') readyTasks += r.n;
      else if (r.state === 'waiting_person') waitingTasks += r.n;
    }
    const runningTitles = (leadId === null
      ? db.all<{ title: string }>(
        `SELECT title FROM task WHERE project_id = ? AND lead_id IS NULL AND state = 'running' ORDER BY rowid DESC LIMIT 2`,
        projectId,
      )
      : db.all<{ title: string }>(
        `SELECT title FROM task WHERE project_id = ? AND lead_id = ? AND state = 'running' ORDER BY rowid DESC LIMIT 2`,
        projectId,
        leadId,
      )).map((r) => r.title);
    const openDecisions = (leadId === null
      ? db.get<{ n: number }>(
        `SELECT COUNT(*) AS n FROM approval a LEFT JOIN task t ON t.id = a.task_id
         WHERE a.state = 'open' AND COALESCE(a.project_id, t.project_id) = ? AND COALESCE(a.lead_id, t.lead_id) IS NULL`,
        projectId,
      )
      : db.get<{ n: number }>(
        `SELECT COUNT(*) AS n FROM approval a LEFT JOIN task t ON t.id = a.task_id
         WHERE a.state = 'open' AND COALESCE(a.lead_id, t.lead_id) = ?`,
        leadId,
      ))?.n ?? 0;
    const pendingMessages = (leadId === null
      ? db.get<{ n: number }>(
        `SELECT COUNT(*) AS n FROM message WHERE project_id = ? AND lead_id IS NULL AND state = 'received'`,
        projectId,
      )
      : db.get<{ n: number }>(
        `SELECT COUNT(*) AS n FROM message WHERE project_id = ? AND lead_id = ? AND state = 'received'`,
        projectId,
        leadId,
      ))?.n ?? 0;
    return {
      active_tasks: activeTasks,
      running_tasks: runningTasks,
      queued_tasks: queuedTasks,
      scheduled_tasks: scheduledTasks,
      held_tasks: heldTasks,
      ready_tasks: readyTasks,
      waiting_tasks: waitingTasks,
      running_titles: runningTitles,
      open_decisions: openDecisions,
      pending_messages: pendingMessages,
    };
  }

  function toView(row: ProjectLeadRow): ProjectLeadView {
    const load = scopeLoadCounts(row.project_id, row.id);
    const openCtx = db.get<{ host_machine_uid: string | null }>(
      `SELECT host_machine_uid FROM router_context WHERE project_id = ? AND lead_id = ? AND state = 'open'`,
      row.project_id, row.id,
    );
    const grantsOverrideRaw = row.grants_override_json === null ? null : parseJsonArray(row.grants_override_json).filter(isGrantId);
    return {
      id: row.id,
      created_at: row.created_at,
      updated_at: row.updated_at,
      project_id: row.project_id,
      name: row.name,
      charter: row.charter,
      state: row.state,
      pinned: Boolean(row.pinned),
      dormant_after_days: row.dormant_after_days,
      effective_dormant_days: row.dormant_after_days ?? options.tuned('lead.dormantAfterDays'),
      placement_mode: row.placement_mode,
      placement_machines: parseJsonArray(row.placement_machines_json),
      offline_policy: row.offline_policy,
      local_access: 'readonly',
      default_source_id: row.default_source_id,
      default_machine_id: row.default_machine_id,
      default_pool_id: row.default_pool_id,
      router_account: row.router_account,
      router_tier: row.router_tier,
      grants_override: grantsOverrideRaw,
      wiki_prefixes: parseJsonArray(row.wiki_prefixes_json),
      sort_order: row.sort_order,
      last_active_at: row.last_active_at,
      dormant_at: row.dormant_at,
      retired_at: row.retired_at,
      retire_reason: row.retire_reason,
      paused_at: row.paused_at ?? null,
      pause_epoch: row.pause_epoch ?? 0,
      active_tasks: load.active_tasks,
      running_tasks: load.running_tasks,
      queued_tasks: load.queued_tasks,
      scheduled_tasks: load.scheduled_tasks,
      held_tasks: load.held_tasks,
      ready_tasks: load.ready_tasks,
      waiting_tasks: load.waiting_tasks,
      running_titles: load.running_titles,
      open_decisions: load.open_decisions,
      pending_messages: load.pending_messages,
      host_machine_uid: openCtx?.host_machine_uid ?? null,
    };
  }

  function unbindInboundRoutesForLead(projectId: string, leadId: string): number {
    const sources = db.all<{ id: string; lead_routes_json: string | null }>(
      'SELECT id, lead_routes_json FROM inbound_source WHERE deleted_at IS NULL AND lead_routes_json IS NOT NULL',
    );
    let updated = 0;
    for (const source of sources) {
      try {
        const routes = JSON.parse(source.lead_routes_json!) as Record<string, string | null>;
        if (routes && typeof routes === 'object' && routes[projectId] === leadId) {
          delete routes[projectId];
          const nextJson = Object.keys(routes).length === 0 ? null : JSON.stringify(routes);
          db.run('UPDATE inbound_source SET lead_routes_json = ?, updated_at = ? WHERE id = ?', nextJson, nowIso(), source.id);
          updated += 1;
        }
      } catch {
        // Ignore malformed routes JSON.
      }
    }
    return updated;
  }

  return {
    rootLoadSummary(projectId: string): ScopeLoadSummary {
      return scopeLoadCounts(projectId, null);
    },

    getLead(leadId: string): ProjectLeadView {
      return toView(loadLeadRow(leadId));
    },

    findLead(leadId: string): ProjectLeadView | undefined {
      const row = db.get<ProjectLeadRow>('SELECT * FROM project_lead WHERE id = ?', leadId);
      return row ? toView(row) : undefined;
    },

    findLeadByName(projectId: string, name: string): ProjectLeadView | undefined {
      const target = name.trim().toLowerCase();
      if (!target) return undefined;
      const rows = db.all<ProjectLeadRow>('SELECT * FROM project_lead WHERE project_id = ? AND state != \'retired\'', projectId);
      const found = rows.find((r) => r.name.trim().toLowerCase() === target);
      return found ? toView(found) : undefined;
    },

    listLeads(
      projectId: string,
      opts: { includeDormant?: boolean; includeRetired?: boolean; state?: LeadState } = {},
    ): ProjectLeadView[] {
      const states: LeadState[] = opts.state
        ? [opts.state]
        : [
          'active',
          ...(opts.includeDormant !== false ? ['dormant' as const] : []),
          ...(opts.includeRetired === true ? ['retired' as const] : []),
        ];
      const placeholders = states.map(() => '?').join(', ');
      const rows = db.all<ProjectLeadRow>(
        `SELECT * FROM project_lead
         WHERE project_id = ? AND state IN (${placeholders})
         ORDER BY CASE state WHEN 'active' THEN 0 WHEN 'dormant' THEN 1 ELSE 2 END,
                  pinned DESC, sort_order ASC, created_at ASC`,
        projectId,
        ...states,
      );
      return rows.map(toView);
    },

    countActiveLeads(projectId: string): number {
      return db.get<{ n: number }>(
        `SELECT COUNT(*) AS n FROM project_lead WHERE project_id = ? AND state = 'active'`,
        projectId,
      )?.n ?? 0;
    },

    leadNamesById(): Map<string, string> {
      const rows = db.all<{ id: string; name: string }>('SELECT id, name FROM project_lead');
      return new Map(rows.map((r) => [r.id, r.name]));
    },

    createLead(projectId: string, input: CreateLeadInput, ctx: Ctx): ProjectLeadView {
      return write(() => {
        requireProject(projectId);
        const name = normalizeName(input.name);
        const dup = db.get<{ id: string; state: LeadState }>(
          'SELECT id, state FROM project_lead WHERE project_id = ? AND lower(trim(name)) = lower(?)',
          projectId, name,
        );
        if (dup) {
          throw new InputError(
            dup.state === 'retired'
              ? `项目中已存在同名已退役分管负责人“${name}”，请换一个名称`
              : `项目中已存在同名分管负责人“${name}”（状态：${dup.state}）`,
          );
        }
        const charter = normalizeCharter(input.charter);
        const pinned = input.pinned ? 1 : 0;
        const dormantAfterDays = normalizeDormantDays(input.dormant_after_days);
        const placementMode = normalizePlacementMode(input.placement_mode);
        const placementMachines = normalizeStringList(input.placement_machines, '候选运行机器');
        if (placementMode === 'machine' && placementMachines.length === 0) {
          throw new InputError('运行位置选为指定机器（machine）时，至少要配置 1 台候选机器');
        }
        for (const ref of placementMachines) {
          const m = db.get<{ id: string; pool_id: string | null; ephemeral: number; left_at: string | null }>(
            'SELECT id, pool_id, ephemeral, left_at FROM machine WHERE id = ? OR uid = ? LIMIT 1',
            ref, ref,
          );
          if (m) {
            if (m.pool_id !== null) throw new InputError(`分管候选托管机器不能选择算力池临时节点 ${m.id}（所属池 ${m.pool_id}），请只选择常驻机器`);
            if (m.ephemeral) throw new InputError(`分管候选托管机器不能选择临时节点 ${m.id}`);
            if (m.left_at !== null) throw new InputError(`分管候选托管机器 ${m.id} 已退役离线，请重新选择`);
          }
        }
        const offlinePolicy = normalizeOfflinePolicy(input.offline_policy);
        // All orchestrators remain read-only and dispatch Workers for writes/commands.
        const localAccess: LeadLocalAccess = 'readonly';
        const defaultSourceId = normalizeOptionalString(input.default_source_id);
        const defaultMachineId = normalizeOptionalString(input.default_machine_id);
        const defaultPoolId = normalizeOptionalString(input.default_pool_id);
        if (defaultPoolId !== null) {
          const poolRow = db.get<{ id: string; project_ids_json: string | null }>('SELECT id, project_ids_json FROM node_pool WHERE id = ?', defaultPoolId);
          if (!poolRow) throw new InputError(`默认算力池不存在：${defaultPoolId}`);
          if (poolRow.project_ids_json !== null) {
            const allowed = JSON.parse(poolRow.project_ids_json) as string[];
            if (!allowed.includes(projectId)) throw new InputError(`默认算力池 ${defaultPoolId} 未对本项目开放，无法设为该分管的默认算力池`);
          }
        }
        const routerAccount = normalizeOptionalString(input.router_account);
        const routerTier = normalizeTier(input.router_tier);
        const grantsOverride = normalizeGrantsOverride(input.grants_override);
        const wikiPrefixes = normalizeStringList(input.wiki_prefixes, 'Wiki 页面路径前缀');
        const nextOrder = input.sort_order ?? ((db.get<{ m: number | null }>('SELECT MAX(sort_order) AS m FROM project_lead WHERE project_id = ?', projectId)?.m ?? -10) + 10);
        const id = ulid();
        const at = nowIso();
        db.run(
          `INSERT INTO project_lead (
             id, created_at, updated_at, project_id, name, charter, state, pinned, dormant_after_days,
             placement_mode, placement_machines_json, offline_policy, local_access,
             default_source_id, default_machine_id, default_pool_id, router_account, router_tier,
             grants_override_json, wiki_prefixes_json, sort_order, last_active_at
           ) VALUES (?, ?, ?, ?, ?, ?, 'active', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          id, at, at, projectId, name, charter, pinned, dormantAfterDays,
          placementMode, JSON.stringify(placementMachines), offlinePolicy, localAccess,
          defaultSourceId, defaultMachineId, defaultPoolId, routerAccount, routerTier,
          grantsOverride === null ? null : JSON.stringify(grantsOverride),
          JSON.stringify(wikiPrefixes), nextOrder, at,
        );
        writeChange(db, 'lead.create', ctx, {}, {
          project_id: projectId, lead_id: id, name, placement_mode: placementMode, local_access: localAccess,
        });
        return toView(loadLeadRow(id));
      });
    },

    updateLead(leadId: string, patch: UpdateLeadInput, ctx: Ctx): ProjectLeadView {
      return write(() => {
        const existing = loadLeadRow(leadId);
        if (existing.state === 'retired') {
          throw new InputError(`分管负责人“${existing.name}”已退役，不能再修改配置`);
        }
        const name = patch.name !== undefined ? normalizeName(patch.name) : existing.name;
        if (name.toLowerCase() !== existing.name.toLowerCase()) {
          const dup = db.get<{ id: string }>(
            'SELECT id FROM project_lead WHERE project_id = ? AND id != ? AND lower(trim(name)) = lower(?)',
            existing.project_id, existing.id, name,
          );
          if (dup) throw new InputError(`项目中已存在同名分管负责人“${name}”`);
        }
        const charter = patch.charter !== undefined ? normalizeCharter(patch.charter) : existing.charter;
        const pinned = patch.pinned !== undefined ? (patch.pinned ? 1 : 0) : existing.pinned;
        const dormantAfterDays = patch.dormant_after_days !== undefined ? normalizeDormantDays(patch.dormant_after_days) : existing.dormant_after_days;
        const placementMode = patch.placement_mode !== undefined ? normalizePlacementMode(patch.placement_mode) : existing.placement_mode;
        const existingPlacementMachines = parseJsonArray(existing.placement_machines_json);
        const placementMachines = patch.placement_machines !== undefined
          ? normalizeStringList(patch.placement_machines, '候选运行机器')
          : existingPlacementMachines;
        if (placementMode === 'machine' && placementMachines.length === 0) {
          throw new InputError('运行位置选为指定机器（machine）时，至少要配置 1 台候选机器');
        }
        if (patch.placement_machines !== undefined) {
          const priorSet = new Set(existingPlacementMachines);
          for (const ref of placementMachines) {
            if (priorSet.has(ref)) continue;
            const m = db.get<{ id: string; pool_id: string | null; ephemeral: number; left_at: string | null }>(
              'SELECT id, pool_id, ephemeral, left_at FROM machine WHERE id = ? OR uid = ? LIMIT 1',
              ref, ref,
            );
            if (m) {
              if (m.pool_id !== null) throw new InputError(`分管候选托管机器不能选择算力池临时节点 ${m.id}（所属池 ${m.pool_id}），请只选择常驻机器`);
              if (m.ephemeral) throw new InputError(`分管候选托管机器不能选择临时节点 ${m.id}`);
              if (m.left_at !== null) throw new InputError(`分管候选托管机器 ${m.id} 已退役离线，请重新选择`);
            }
          }
        }
        const offlinePolicy = patch.offline_policy !== undefined ? normalizeOfflinePolicy(patch.offline_policy) : existing.offline_policy;
        // All orchestrators remain read-only; keep schema column compatible without elevating local access.
        const localAccess: LeadLocalAccess = 'readonly';
        const defaultSourceId = patch.default_source_id !== undefined ? normalizeOptionalString(patch.default_source_id) : existing.default_source_id;
        const defaultPoolId = patch.default_pool_id !== undefined ? normalizeOptionalString(patch.default_pool_id) : existing.default_pool_id;
        // Setting an explicit default_pool_id clears stale default_machine_id unless caller explicitly sent default_machine_id too.
        const defaultMachineId = patch.default_machine_id !== undefined
          ? normalizeOptionalString(patch.default_machine_id)
          : (patch.default_pool_id !== undefined && defaultPoolId !== null ? null : existing.default_machine_id);
        if (patch.default_pool_id !== undefined && defaultPoolId !== null) {
          const poolRow = db.get<{ id: string; project_ids_json: string | null }>('SELECT id, project_ids_json FROM node_pool WHERE id = ?', defaultPoolId);
          if (!poolRow) throw new InputError(`默认算力池不存在：${defaultPoolId}`);
          if (poolRow.project_ids_json !== null) {
            const allowed = JSON.parse(poolRow.project_ids_json) as string[];
            if (!allowed.includes(existing.project_id)) throw new InputError(`默认算力池 ${defaultPoolId} 未对本项目开放，无法设为该分管的默认算力池`);
          }
        }
        const routerAccount = patch.router_account !== undefined ? normalizeOptionalString(patch.router_account) : existing.router_account;
        const routerTier = patch.router_tier === undefined ? undefined : normalizeTier(patch.router_tier);
        const grantsOverrideJson = patch.grants_override !== undefined
          ? (normalizeGrantsOverride(patch.grants_override) === null ? null : JSON.stringify(normalizeGrantsOverride(patch.grants_override)))
          : existing.grants_override_json;
        const wikiPrefixes = patch.wiki_prefixes !== undefined
          ? normalizeStringList(patch.wiki_prefixes, 'Wiki 页面路径前缀')
          : parseJsonArray(existing.wiki_prefixes_json);
        const sortOrder = patch.sort_order !== undefined && Number.isInteger(patch.sort_order) ? patch.sort_order : existing.sort_order;
        const at = nowIso();
        db.run(
          `UPDATE project_lead
           SET updated_at = ?, name = ?, charter = ?, pinned = ?, dormant_after_days = ?,
               placement_mode = ?, placement_machines_json = ?, offline_policy = ?, local_access = ?,
               default_source_id = ?, default_machine_id = ?, default_pool_id = ?, router_account = ?, router_tier = ?,
               grants_override_json = ?, wiki_prefixes_json = ?, sort_order = ?
           WHERE id = ?`,
          at, name, charter, pinned, dormantAfterDays,
          placementMode, JSON.stringify(placementMachines), offlinePolicy, localAccess,
          defaultSourceId, defaultMachineId, defaultPoolId, routerAccount, routerTier === undefined ? existing.router_tier : routerTier,
          grantsOverrideJson, JSON.stringify(wikiPrefixes), sortOrder,
          leadId,
        );
        if (placementMode !== existing.placement_mode || localAccess !== existing.local_access) {
          options.closeScopeContext(existing.project_id, leadId, '分管负责人运行位置或本地权限配置变更', ctx);
        }
        writeChange(db, 'lead.update', ctx, {}, {
          project_id: existing.project_id, lead_id: leadId, name, placement_mode: placementMode, local_access: localAccess,
        });
        return toView(loadLeadRow(leadId));
      });
    },

    activateLead(leadId: string, ctx: Ctx): ProjectLeadView {
      return write(() => {
        const existing = loadLeadRow(leadId);
        if (existing.state === 'retired') {
          throw new InputError(`分管负责人“${existing.name}”已退役，不能重新激活`);
        }
        const at = nowIso();
        const woke = existing.state === 'dormant';
        db.run(
          `UPDATE project_lead SET state = 'active', dormant_at = NULL, last_active_at = ?, updated_at = ? WHERE id = ?`,
          at, at, leadId,
        );
        if (woke) {
          writeChange(db, 'lead.activate', ctx, {}, { project_id: existing.project_id, lead_id: leadId, name: existing.name });
        }
        return toView(loadLeadRow(leadId));
      });
    },

    touchLeadActivity(leadId: string, at: string = nowIso(), ctx: Ctx = { actor: 'service' }): void {
      const existing = db.get<Pick<ProjectLeadRow, 'id' | 'project_id' | 'name' | 'state'>>(
        'SELECT id, project_id, name, state FROM project_lead WHERE id = ?',
        leadId,
      );
      if (!existing || existing.state === 'retired') return;
      if (existing.state === 'dormant') {
        db.run(
          `UPDATE project_lead SET state = 'active', dormant_at = NULL, last_active_at = ?, updated_at = ? WHERE id = ?`,
          at, at, leadId,
        );
        writeChange(db, 'lead.activate', ctx, {}, { project_id: existing.project_id, lead_id: leadId, name: existing.name, auto: true });
      } else {
        db.run('UPDATE project_lead SET last_active_at = ? WHERE id = ?', at, leadId);
      }
    },

    // Periodic sweep: puts inactive unpinned leads with zero open tasks, zero open decisions,
    // and zero queued/processing messages into `dormant` state.
    dormantSweepLeads(now: Date = new Date()): { id: string; project_id: string; name: string }[] {
      return write(() => {
        const nowMs = now.getTime();
        const at = now.toISOString();
        const globalDays = options.tuned('lead.dormantAfterDays');
        const candidates = db.all<ProjectLeadRow>(
          `SELECT * FROM project_lead WHERE state = 'active' AND pinned = 0`,
        );
        const transitioned: { id: string; project_id: string; name: string }[] = [];
        for (const lead of candidates) {
          const days = lead.dormant_after_days ?? globalDays;
          const lastMs = Date.parse(lead.last_active_at);
          if (!Number.isFinite(lastMs) || nowMs - lastMs < days * 86_400_000) continue;
          const busyTasks = db.get<{ n: number }>(
            `SELECT COUNT(*) AS n FROM task WHERE project_id = ? AND lead_id = ? AND state NOT IN ('done', 'abandoned')`,
            lead.project_id, lead.id,
          )?.n ?? 0;
          if (busyTasks > 0) continue;
          const openDecisions = db.get<{ n: number }>(
            `SELECT COUNT(*) AS n FROM approval a LEFT JOIN task t ON t.id = a.task_id
             WHERE a.state = 'open' AND COALESCE(a.lead_id, t.lead_id) = ?`,
            lead.id,
          )?.n ?? 0;
          if (openDecisions > 0) continue;
          const pendingMsgs = db.get<{ n: number }>(
            `SELECT COUNT(*) AS n FROM message WHERE project_id = ? AND lead_id = ? AND state IN ('received', 'processing')`,
            lead.project_id, lead.id,
          )?.n ?? 0;
          if (pendingMsgs > 0) continue;
          db.run(
            `UPDATE project_lead SET state = 'dormant', dormant_at = ?, updated_at = ? WHERE id = ?`,
            at, at, lead.id,
          );
          options.closeScopeContext(lead.project_id, lead.id, `连续 ${days} 天无活动，自动转入休眠`, { actor: 'service' });
          writeChange(db, 'lead.dormant', { actor: 'service' }, {}, {
            project_id: lead.project_id, lead_id: lead.id, name: lead.name, days,
          });
          transitioned.push({ id: lead.id, project_id: lead.project_id, name: lead.name });
        }
        return transitioned;
      });
    },

    retireLead(leadId: string, opts: RetireLeadInput = {}, ctx: Ctx): { lead: ProjectLeadView; migrated_tasks: number; unbound_triggers: number; unbound_inbound: number } {
      return write(() => {
        const existing = loadLeadRow(leadId);
        if (existing.state === 'retired') {
          return { lead: toView(existing), migrated_tasks: 0, unbound_triggers: 0, unbound_inbound: 0 };
        }
        const openTasks = db.all<{ id: string }>(
          `SELECT id FROM task WHERE project_id = ? AND lead_id = ? AND state NOT IN ('done', 'abandoned')`,
          existing.project_id, leadId,
        );
        let targetLeadId: string | null | undefined;
        if (opts.migrateToLeadId) {
          if (opts.migrateToLeadId === leadId) throw new InputError('不能把任务迁移到正在退役的分管负责人自己名下');
          const target = loadLeadRow(opts.migrateToLeadId);
          if (target.project_id !== existing.project_id) throw new InputError('迁移目标分管负责人不属于同一个项目');
          if (target.state === 'retired') throw new InputError(`迁移目标分管负责人“${target.name}”已退役`);
          targetLeadId = target.id;
        } else if (opts.migrateToProject) {
          targetLeadId = null;
        } else if (openTasks.length > 0) {
          throw new InputError(`分管负责人“${existing.name}”名下还有 ${openTasks.length} 项未结案任务，请先结案、放弃或指定迁移目标后再退役`);
        }

        let migratedTasks = 0;
        if (targetLeadId !== undefined) {
          migratedTasks = openTasks.length;
          if (migratedTasks > 0) {
            db.run(
              `UPDATE task SET lead_id = ? WHERE project_id = ? AND lead_id = ? AND state NOT IN ('done', 'abandoned')`,
              targetLeadId, existing.project_id, leadId,
            );
          }
          db.run(
            `UPDATE approval SET lead_id = ? WHERE project_id = ? AND lead_id = ? AND state = 'open'`,
            targetLeadId, existing.project_id, leadId,
          );
          db.run(
            `UPDATE message SET lead_id = ?, segment_id = NULL WHERE project_id = ? AND lead_id = ? AND state = 'received'`,
            targetLeadId, existing.project_id, leadId,
          );
        } else {
          // Even with zero open tasks, move any still-open project-level decisions or queued messages to root.
          db.run(
            `UPDATE approval SET lead_id = NULL WHERE project_id = ? AND lead_id = ? AND state = 'open'`,
            existing.project_id, leadId,
          );
          db.run(
            `UPDATE message SET lead_id = NULL, segment_id = NULL WHERE project_id = ? AND lead_id = ? AND state = 'received'`,
            existing.project_id, leadId,
          );
        }

        const unboundTriggers = db.get<{ n: number }>(
          'SELECT COUNT(*) AS n FROM trigger_rule WHERE deleted_at IS NULL AND lead_id = ?',
          leadId,
        )?.n ?? 0;
        if (unboundTriggers > 0) {
          db.run('UPDATE trigger_rule SET lead_id = NULL, updated_at = ? WHERE lead_id = ?', nowIso(), leadId);
        }
        const unboundInbound = unbindInboundRoutesForLead(existing.project_id, leadId);

        const at = nowIso();
        const reason = opts.reason?.trim() || null;
        options.closeScopeContext(existing.project_id, leadId, reason ? `分管负责人退役：${reason}` : '分管负责人退役', ctx);
        db.run(
          `UPDATE project_lead SET state = 'retired', retired_at = ?, retire_reason = ?, updated_at = ? WHERE id = ?`,
          at, reason, at, leadId,
        );
        writeChange(db, 'lead.retire', ctx, {}, {
          project_id: existing.project_id,
          lead_id: leadId,
          name: existing.name,
          reason,
          migrated_tasks: migratedTasks,
          migrate_to_lead_id: targetLeadId ?? null,
          unbound_triggers: unboundTriggers,
          unbound_inbound: unboundInbound,
        });
        return { lead: toView(loadLeadRow(leadId)), migrated_tasks: migratedTasks, unbound_triggers: unboundTriggers, unbound_inbound: unboundInbound };
      });
    },

    // One-click owner undo from the Decision Board for an emergent `advisory` lead:
    // merges all tasks, open approvals, and queued messages back to Project Router (`lead_id = NULL`),
    // unbinds triggers/inbound routes, and retires the lead cleanly.
    revokeLeadAndMerge(leadId: string, ctx: Ctx): { lead: ProjectLeadView; migrated_tasks: number; migrated_messages: number; unbound_triggers: number; unbound_inbound: number } {
      return write(() => {
        const existing = loadLeadRow(leadId);
        if (existing.state === 'retired') {
          return { lead: toView(existing), migrated_tasks: 0, migrated_messages: 0, unbound_triggers: 0, unbound_inbound: 0 };
        }
        const migratedTasks = db.get<{ n: number }>(
          'SELECT COUNT(*) AS n FROM task WHERE project_id = ? AND lead_id = ?',
          existing.project_id, leadId,
        )?.n ?? 0;
        const migratedMessages = db.get<{ n: number }>(
          `SELECT COUNT(*) AS n FROM message WHERE project_id = ? AND lead_id = ? AND state = 'received'`,
          existing.project_id, leadId,
        )?.n ?? 0;
        db.run('UPDATE task SET lead_id = NULL WHERE project_id = ? AND lead_id = ?', existing.project_id, leadId);
        db.run(`UPDATE approval SET lead_id = NULL WHERE project_id = ? AND lead_id = ? AND state = 'open'`, existing.project_id, leadId);
        db.run(`UPDATE message SET lead_id = NULL, segment_id = NULL WHERE project_id = ? AND lead_id = ? AND state = 'received'`, existing.project_id, leadId);
        const unboundTriggers = db.get<{ n: number }>(
          'SELECT COUNT(*) AS n FROM trigger_rule WHERE deleted_at IS NULL AND lead_id = ?',
          leadId,
        )?.n ?? 0;
        if (unboundTriggers > 0) {
          db.run('UPDATE trigger_rule SET lead_id = NULL, updated_at = ? WHERE lead_id = ?', nowIso(), leadId);
        }
        const unboundInbound = unbindInboundRoutesForLead(existing.project_id, leadId);
        const at = nowIso();
        options.closeScopeContext(existing.project_id, leadId, '主人撤回并归并回项目负责人', ctx);
        db.run(
          `UPDATE project_lead SET state = 'retired', retired_at = ?, retire_reason = ?, updated_at = ? WHERE id = ?`,
          at, '主人撤回并归并回项目负责人', at, leadId,
        );
        // Mark any associated emergent advisory card as reviewed by the owner.
        db.run(
          `UPDATE approval SET reviewed_at = COALESCE(reviewed_at, ?), reviewed_by = COALESCE(reviewed_by, ?)
           WHERE project_id = ? AND lead_id = ? AND mode = 'advisory'`,
          at, ctx.actor, existing.project_id, leadId,
        );
        writeChange(db, 'lead.revoke_merge', ctx, {}, {
          project_id: existing.project_id,
          lead_id: leadId,
          name: existing.name,
          migrated_tasks: migratedTasks,
          migrated_messages: migratedMessages,
          unbound_triggers: unboundTriggers,
          unbound_inbound: unboundInbound,
        });
        return {
          lead: toView(loadLeadRow(leadId)),
          migrated_tasks: migratedTasks,
          migrated_messages: migratedMessages,
          unbound_triggers: unboundTriggers,
          unbound_inbound: unboundInbound,
        };
      });
    },

    // Pauses or resumes one domain lead (Wave 2E-5). A repeated pause/resume leaves `paused_at`
    // and `pause_epoch` unchanged; an actual change bumps `pause_epoch` atomically in the same
    // transaction so any in-flight admission token fails `verifyPauseEpoch`.
    setLeadPaused(leadId: string, paused: boolean, ctx: Ctx): ProjectLeadView {
      return write(() => {
        const existing = loadLeadRow(leadId);
        if (existing.state === 'retired') throw new InputError(`分管负责人“${existing.name}”已退役，不能暂停或恢复`);
        if ((existing.paused_at !== null) === paused) return toView(existing);
        const at = nowIso();
        const nextEpoch = (existing.pause_epoch ?? 0) + 1;
        const pausedAt = paused ? at : null;
        db.run(
          'UPDATE project_lead SET paused_at = ?, pause_epoch = ?, updated_at = ? WHERE id = ?',
          pausedAt,
          nextEpoch,
          at,
          leadId,
        );
        writeChange(db, paused ? 'lead.pause' : 'lead.resume', ctx, {}, {
          project_id: existing.project_id,
          lead_id: leadId,
          pause_epoch: nextEpoch,
        });
        return toView(loadLeadRow(leadId));
      });
    },
  };
}
