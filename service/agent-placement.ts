// One model for where an agent runs and what it may do where it runs (v1.4.0 Wave B4).
//
// The Project Router (`project`) and a Domain Lead (`project_lead`) carry the same four columns
// under the same names, so a scope's placement is one value read through `placementOf` here and
// nowhere re-decided. This module owns the vocabulary, the validation and the one writer for the
// project half; `service/leads.ts` uses the same helpers for the lead half, which is what keeps a
// Router and a Lead from coming to different conclusions about the same words.
import type { AgentLocalAccess, AgentOfflinePolicy, AgentPlacementMode } from '../shared/project-lead.ts';
import type { RequestOrigin } from './execution-isolation.ts';
import type { Ctx, Db } from './db.ts';
import { writeChange } from './db.ts';
import { InputError } from './errors.ts';

export type { AgentLocalAccess, AgentOfflinePolicy, AgentPlacementMode };

export const PLACEMENT_MODES: readonly AgentPlacementMode[] = ['host', 'machine'];
export const OFFLINE_POLICIES: readonly AgentOfflinePolicy[] = ['queue', 'fallback_host'];
export const LOCAL_ACCESS_VALUES: readonly AgentLocalAccess[] = ['readonly', 'controller'];

// The four columns as a row holds them, with no resolvers and no defaults applied twice.
export interface AgentPlacementColumns {
  placement_mode: AgentPlacementMode;
  placement_machines_json: string;
  offline_policy: AgentOfflinePolicy;
  local_access: AgentLocalAccess;
}

export interface AgentPlacement {
  placement_mode: AgentPlacementMode;
  placement_machines: string[];
  offline_policy: AgentOfflinePolicy;
  local_access: AgentLocalAccess;
}

export interface AgentPlacementPatch {
  placement_mode?: unknown;
  placement_machines?: unknown;
  offline_policy?: unknown;
  local_access?: unknown;
}

// A JSON column holding a list of names, read leniently: a value this build cannot read as a list
// reads as none, which is the safe reading for every field that uses it.
export function parseStringArrayJson(raw: string | null | undefined): string[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed) ? parsed.filter((value): value is string => typeof value === 'string') : [];
  } catch {
    return [];
  }
}

// A de-duplicated list of non-empty names, in the order given. The one string-list reader the
// placement fields (and the lead's own list fields) share.
export function normalizeStringList(raw: unknown, label: string): string[] {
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

export function normalizePlacementMode(raw: unknown): AgentPlacementMode {
  if (raw === undefined || raw === null || raw === '') return 'host';
  if (typeof raw === 'string' && (PLACEMENT_MODES as readonly string[]).includes(raw)) return raw as AgentPlacementMode;
  throw new InputError(`运行位置不对：${String(raw)}（可选 host 或 machine）`);
}

export function normalizeOfflinePolicy(raw: unknown): AgentOfflinePolicy {
  if (raw === undefined || raw === null || raw === '') return 'queue';
  if (typeof raw === 'string' && (OFFLINE_POLICIES as readonly string[]).includes(raw)) return raw as AgentOfflinePolicy;
  throw new InputError(`离线策略不对：${String(raw)}（可选 queue 或 fallback_host）`);
}

export function normalizeLocalAccess(raw: unknown): AgentLocalAccess {
  if (raw === undefined || raw === null || raw === '') return 'readonly';
  if (typeof raw === 'string' && (LOCAL_ACCESS_VALUES as readonly string[]).includes(raw)) return raw as AgentLocalAccess;
  throw new InputError(`本机执行权不对：${String(raw)}（可选 readonly 或 controller）`);
}

// What a row resolves to, defaults included. A row this build cannot read as one of the legal
// values is read as the safe one rather than trusted (`readonly` / `host` / `queue`).
export function placementOf(row: AgentPlacementColumns): AgentPlacement {
  const mode = (PLACEMENT_MODES as readonly string[]).includes(row.placement_mode) ? row.placement_mode : 'host';
  const policy = (OFFLINE_POLICIES as readonly string[]).includes(row.offline_policy) ? row.offline_policy : 'queue';
  const access = (LOCAL_ACCESS_VALUES as readonly string[]).includes(row.local_access) ? row.local_access : 'readonly';
  return {
    placement_mode: mode,
    placement_machines: parseStringArrayJson(row.placement_machines_json),
    offline_policy: policy,
    local_access: access,
  };
}

// Fail closed: `placement_mode = 'machine'` names no machine, so there is nowhere to run.
export function requirePlacementMachines(mode: AgentPlacementMode, machines: readonly string[]): void {
  if (mode === 'machine' && machines.length === 0) {
    throw new InputError('运行位置选为指定机器（machine）时，至少要配置 1 台候选机器');
  }
}

// A candidate machine is a permanent registration: a pool member and a temporary node come and go,
// and are already dispatched to by their pool. A reference no machine answers to today is kept —
// the machine may join later — which is the same rule the lead half has always had.
export function assertPermanentMachines(db: Db, refs: readonly string[], label: string): void {
  for (const ref of refs) {
    const machine = db.get<{ id: string; pool_id: string | null; ephemeral: number; left_at: string | null }>(
      'SELECT id, pool_id, ephemeral, left_at FROM machine WHERE id = ? OR uid = ? LIMIT 1',
      ref, ref,
    );
    if (!machine) continue;
    if (machine.pool_id !== null) throw new InputError(`${label}不能选择算力池临时节点 ${machine.id}（所属池 ${machine.pool_id}），请只选择常驻机器`);
    if (machine.ephemeral) throw new InputError(`${label}不能选择临时节点 ${machine.id}`);
    if (machine.left_at !== null) throw new InputError(`${label} ${machine.id} 已退役离线，请重新选择`);
  }
}

// The one place a turn's local access is decided. A turn that came in from the internet is read
// only whatever the project or lead was configured with: an untrusted sender can never talk the
// owner's grant into running a command, and nothing about that is left to each caller.
export function localAccessForTurn(configured: AgentLocalAccess, origin: RequestOrigin | null | undefined): AgentLocalAccess {
  return origin === 'external' ? 'readonly' : configured;
}

export interface ProjectPlacementRow extends AgentPlacementColumns {
  id: string;
}

export interface CreateAgentPlacementOptions {
  closeScopeContext?: (projectId: string, leadId: string | null, reason: string, ctx: Ctx) => void;
}

// The project half of the writer. The lead half lives in `service/leads.ts` and uses the same
// helpers above, so both are validated and defaulted exactly once.
export function createAgentPlacement(
  db: Db,
  write: <T>(fn: () => T) => T,
  options: CreateAgentPlacementOptions = {},
) {
  const reason = '项目总控运行位置或本机执行权配置变更';

  return {
    // Tool discovery must not build a second team view or count a lead's workload.
    activeLeadPlacement(projectId: string, leadId: string): AgentPlacement | undefined {
      const row = db.get<AgentPlacementColumns>(
        `SELECT placement_mode, placement_machines_json, offline_policy, local_access FROM project_lead
         WHERE project_id = ? AND id = ? AND state = 'active' AND paused_at IS NULL`, projectId, leadId,
      );
      return row && placementOf(row);
    },

    // What a scope is configured with, project or lead, through one read. A lead id that names
    // nothing, or a lead of another project, is refused here rather than silently read as the
    // project's own placement.
    agentPlacement(projectId: string, leadId: string | null = null): AgentPlacement {
      if (leadId !== null) {
        const lead = db.get<AgentPlacementColumns & { project_id: string }>(
          'SELECT project_id, placement_mode, placement_machines_json, offline_policy, local_access FROM project_lead WHERE id = ?',
          leadId,
        );
        if (!lead || lead.project_id !== projectId) throw new InputError(`项目下没有这个分管负责人：${leadId}`);
        return placementOf(lead);
      }
      const project = db.get<AgentPlacementColumns>(
        'SELECT placement_mode, placement_machines_json, offline_policy, local_access FROM project WHERE id = ?',
        projectId,
      );
      if (!project) throw new InputError(`项目不存在：${projectId}`);
      return placementOf(project);
    },

    setProjectPlacement(projectId: string, patch: AgentPlacementPatch, ctx: Ctx): ProjectPlacementRow {
      return write(() => {
        const existing = db.get<ProjectPlacementRow>(
          'SELECT id, placement_mode, placement_machines_json, offline_policy, local_access FROM project WHERE id = ?',
          projectId,
        );
        if (!existing) throw new InputError(`项目不存在：${projectId}`);
        const placementMode = patch.placement_mode === undefined
          ? existing.placement_mode
          : normalizePlacementMode(patch.placement_mode);
        const placementMachines = patch.placement_machines === undefined
          ? parseStringArrayJson(existing.placement_machines_json)
          : normalizeStringList(patch.placement_machines, '候选运行机器');
        requirePlacementMachines(placementMode, placementMachines);
        if (patch.placement_machines !== undefined) {
          const prior = new Set(parseStringArrayJson(existing.placement_machines_json));
          assertPermanentMachines(db, placementMachines.filter((ref) => !prior.has(ref)), '项目总控候选托管机器');
        }
        const offlinePolicy = patch.offline_policy === undefined
          ? existing.offline_policy
          : normalizeOfflinePolicy(patch.offline_policy);
        const localAccess = patch.local_access === undefined
          ? existing.local_access
          : normalizeLocalAccess(patch.local_access);
        db.run(
          `UPDATE project SET placement_mode = ?, placement_machines_json = ?, offline_policy = ?, local_access = ?
           WHERE id = ?`,
          placementMode, JSON.stringify(placementMachines), offlinePolicy, localAccess, projectId,
        );
        if (placementMode !== existing.placement_mode || localAccess !== existing.local_access) {
          options.closeScopeContext?.(projectId, null, reason, ctx);
        }
        writeChange(db, 'project.placement', ctx, {}, {
          project_id: projectId, placement_mode: placementMode, local_access: localAccess,
        });
        return {
          id: projectId,
          placement_mode: placementMode,
          placement_machines_json: JSON.stringify(placementMachines),
          offline_policy: offlinePolicy,
          local_access: localAccess,
        };
      });
    },
  };
}

export type AgentPlacementStore = ReturnType<typeof createAgentPlacement>;
