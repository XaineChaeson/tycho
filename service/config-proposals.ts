// Self-configuration proposal & safe-tuning engine for Tycho's Router / Agents.
//
// Lets the Router propose (or auto-apply when `config.agentAutoApply` is explicitly enabled)
// low-risk operational tuning changes across both project-level and global scopes:
//   - global operational settings (strict allowlist — never secrets, auth, ports, or permissions)
//   - global / project-level dispatch priority slots (P1 / P2 / off)
//   - per-login concurrent session caps (`max_runs`)
//   - project Router binding (`router_account` / `router_tier`)
//
// Every proposal captures an exact `before` snapshot so the owner can approve, reject, or
// 1-click revert any applied change with full ledger auditability.
import { ulid } from './ids.ts';
import {
  normalizeTierSlots,
  type DispatchSlotsConfig,
  type TierDispatchSlots,
} from '../shared/dispatch-slots.ts';
import { isTierId, isTierInput, type TierInput } from '../shared/tiers.ts';
import { ConfigConflict, InputError } from './errors.ts';
import type { Ctx, Ledger } from './ledger.ts';
import { dispatchOrderKey, SETTINGS, type SettingKey, type Settings } from './settings.ts';
import type { LoginStore } from '../runner/snapshot.ts';

const MAX_STORED_PROPOSALS = 80;

// Strict allowlist of safe operational settings an agent may propose or tune.
// Security redlines (tokens/secrets, ports/host/publicUrl, gateway, login, IM channels,
// router.cli, backup paths, and config.agentAutoApply itself) are permanently forbidden.
export const AGENT_TUNABLE_SETTINGS = [
  'quota.warnPercent',
  'dispatch.maxRunsPerMachine',
  'run.timeoutMs',
  'run.modelIdleTimeoutMs',
  'quota.restMs',
  'quota.maxRestMs',
  'wiki.patrolIntervalMs',
  'host.updateCheckIntervalMs',
  'push.daily',
  'push.dailyAt',
] as const;

export type AgentTunableSettingKey = (typeof AGENT_TUNABLE_SETTINGS)[number];

const AGENT_TUNABLE_SET: ReadonlySet<string> = new Set(AGENT_TUNABLE_SETTINGS);

export type ConfigProposalStatus = 'pending' | 'applied' | 'auto_applied' | 'rejected' | 'reverted';

export type ConfigProposalChange =
  | { kind: 'global_setting'; key: AgentTunableSettingKey; value: number | string | boolean }
  | { kind: 'global_dispatch_slots'; tier: TierInput; slots: TierDispatchSlots }
  | { kind: 'project_dispatch_slots'; project_id: string; tier: TierInput; slots: TierDispatchSlots | null }
  | { kind: 'project_router'; project_id: string; account: string | null; tier: TierInput | null }
  | { kind: 'login_max_runs'; login_id: string; max_runs: number | null };

export interface ConfigProposalRecord {
  id: string;
  created_at: string;
  scope: 'global' | 'project';
  project_id: string | null;
  project_name: string | null;
  proposer: string;
  reason: string;
  status: ConfigProposalStatus;
  change: ConfigProposalChange;
  before: unknown;
  config_version?: string;
  applied_version?: string;
  summary: string;
  before_text: string;
  after_text: string;
  decided_at: string | null;
  decided_by: string | null;
  decision_note: string | null;
}

export interface ConfigProposalsOptions {
  ledger: Pick<
    Ledger,
    | 'readConfigProposalsJson'
    | 'writeConfigProposalsJson'
    | 'getProject'
    | 'dispatchSlots'
    | 'setTierDispatchSlots'
    | 'projectDispatchSlots'
    | 'setProjectDispatchSlots'
    | 'setProjectRouter'
    | 'setLoginMaxRuns'
    | 'noteAction'
    | 'dispatchConfigVersion'
  >;
  settings: Pick<Settings, 'get' | 'set'>;
  logins: Pick<LoginStore, 'get' | 'list'>;
  onChanged?: () => void;
  onRouterChanged?: () => void;
  now?: () => number;
}

function formatSlots(slots: TierDispatchSlots | null | undefined): string {
  if (!slots) return '沿用全局';
  const parts: string[] = [];
  if (slots.p1.length > 0) parts.push(`P1:[${slots.p1.join(', ')}]`);
  if (slots.p2.length > 0) parts.push(`P2:[${slots.p2.join(', ')}]`);
  if (slots.off.length > 0) parts.push(`停用:[${slots.off.join(', ')}]`);
  return parts.length > 0 ? parts.join(' · ') : '空';
}

function formatMaxRuns(value: number | null | undefined): string {
  return value == null ? '不限' : `${value} 并行`;
}

function formatSettingScalar(key: SettingKey, value: unknown): string {
  const def = SETTINGS[key];
  if (def.type === 'boolean') return value ? '开启' : '关闭';
  if (def.type === 'duration' && typeof value === 'number') {
    if (value === 0) return '关闭 (0)';
    if (def.unit === 'hours') return `${+(value / 3_600_000).toFixed(2)} 小时`;
    if (def.unit === 'minutes') return `${+(value / 60_000).toFixed(2)} 分钟`;
    return `${+(value / 1_000).toFixed(2)} 秒`;
  }
  if (key === 'quota.warnPercent') {
    const reserve = Math.max(0, Math.min(100, Math.round(100 - Number(value))));
    return reserve === 0 ? '0% · 关闭' : `剩 ≤ ${reserve}%`;
  }
  if (key === 'dispatch.maxRunsPerMachine') return Number(value) === 0 ? '不限' : `${String(value)} 并行/机`;
  return String(value);
}

function parseStoredProposals(raw: string | null): ConfigProposalRecord[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((item): item is ConfigProposalRecord => (
      Boolean(item) && typeof item === 'object' && typeof (item as { id?: unknown }).id === 'string'
    ));
  } catch {
    return [];
  }
}

export function createConfigProposals(options: ConfigProposalsOptions) {
  const { ledger, settings, logins } = options;
  const now = options.now ?? Date.now;
  const nowIso = (): string => new Date(now()).toISOString();

  function versionOf(change: ConfigProposalChange): string | undefined {
    if (change.kind === "global_dispatch_slots") return ledger.dispatchConfigVersion(null);
    if (change.kind === "project_dispatch_slots" || change.kind === "project_router") return ledger.dispatchConfigVersion(change.project_id);
    return undefined;
  }

  function loadAll(): ConfigProposalRecord[] {
    return parseStoredProposals(ledger.readConfigProposalsJson());
  }

  function saveAll(records: ConfigProposalRecord[]): void {
    const trimmed = records.slice(0, MAX_STORED_PROPOSALS);
    ledger.writeConfigProposalsJson(JSON.stringify(trimmed));
  }

  function normalizeAndValidateChange(raw: ConfigProposalChange, callerProjectId: string | null): {
    change: ConfigProposalChange;
    scope: 'global' | 'project';
    projectId: string | null;
    projectName: string | null;
    before: unknown;
    summary: string;
    beforeText: string;
    afterText: string;
  } {
    if (!raw || typeof raw !== 'object') throw new InputError('缺少配置变更内容 change');
    switch (raw.kind) {
      case 'global_setting': {
        if (!AGENT_TUNABLE_SET.has(raw.key)) {
          throw new InputError(`安全护栏拒绝：设置项 ${String(raw.key)} 不在 Agent 可调优白名单内（允许项：${AGENT_TUNABLE_SETTINGS.join(', ')}）`);
        }
        const key = raw.key as AgentTunableSettingKey;
        const def = SETTINGS[key];
        let coercedValue: number | string | boolean = raw.value;
        if (typeof raw.value === 'string') {
          const trimmed = raw.value.trim();
          if (def.type === 'boolean') {
            if (trimmed === 'true') coercedValue = true;
            else if (trimmed === 'false') coercedValue = false;
            else throw new InputError(`${def.title} 需要传 true 或 false`);
          } else if (def.type === 'integer' || def.type === 'duration') {
            const num = Number(trimmed);
            if (!Number.isFinite(num)) throw new InputError(`${def.title} 需要传有效数字`);
            coercedValue = num;
          }
        }
        const current = settings.get(key);
        const title = def.title;
        return {
          change: { kind: 'global_setting', key, value: coercedValue },
          scope: 'global',
          projectId: callerProjectId,
          projectName: callerProjectId ? ledger.getProject(callerProjectId).name : null,
          before: { value: current },
          summary: `调整全局参数「${title}」`,
          beforeText: formatSettingScalar(key, current),
          afterText: formatSettingScalar(key, coercedValue),
        };
      }
      case 'global_dispatch_slots': {
        if (!isTierInput(raw.tier)) throw new InputError(`不认识的档位：${String(raw.tier)}`);
        const normalized = normalizeTierSlots(raw.slots);
        if (!normalized) throw new InputError('派发槽位格式无效，需提供 p1 / p2 / off 数组');
        const current = ledger.dispatchSlots(isTierId(raw.tier) ? 2 : 1)?.[raw.tier] ?? null;
        return {
          change: { kind: 'global_dispatch_slots', tier: raw.tier, slots: normalized },
          scope: 'global',
          projectId: callerProjectId,
          projectName: callerProjectId ? ledger.getProject(callerProjectId).name : null,
          before: { slots: current },
          summary: `调整全局「${raw.tier}」档位派发槽位`,
          beforeText: formatSlots(current),
          afterText: formatSlots(normalized),
        };
      }
      case 'project_dispatch_slots': {
        const projectId = raw.project_id || callerProjectId;
        if (!projectId) throw new InputError('缺少目标项目编号 project_id');
        if (callerProjectId && projectId !== callerProjectId) {
          throw new InputError('不能跨项目修改其他项目的派发槽位');
        }
        if (!isTierInput(raw.tier)) throw new InputError(`不认识的档位：${String(raw.tier)}`);
        const project = ledger.getProject(projectId);
        const normalized = raw.slots === null ? null : normalizeTierSlots(raw.slots);
        if (raw.slots !== null && !normalized) throw new InputError('派发槽位格式无效，需提供 p1 / p2 / off 数组或 null');
        const current = ledger.projectDispatchSlots(projectId, isTierId(raw.tier) ? 2 : 1)?.[raw.tier] ?? null;
        return {
          change: { kind: 'project_dispatch_slots', project_id: projectId, tier: raw.tier, slots: normalized },
          scope: 'project',
          projectId,
          projectName: project.name,
          before: { slots: current },
          summary: `调整项目「${project.name}」的「${raw.tier}」档位槽位`,
          beforeText: formatSlots(current),
          afterText: formatSlots(normalized),
        };
      }
      case 'project_router': {
        const projectId = raw.project_id || callerProjectId;
        if (!projectId) throw new InputError('缺少目标项目编号 project_id');
        if (callerProjectId && projectId !== callerProjectId) {
          throw new InputError('不能跨项目修改其他项目的负责人绑定');
        }
        const project = ledger.getProject(projectId);
        const account = raw.account === null || raw.account === '' ? null : raw.account.trim();
        const tier = raw.tier === null || (raw.tier as string) === '' ? null : raw.tier;
        if (account !== null && !logins.get(account)) {
          throw new InputError(`找不到负责人账号：${account}`);
        }
        if (tier !== null && !isTierInput(tier)) {
          throw new InputError(`不认识的负责人档位：${String(tier)}`);
        }
        const beforeAcctName = project.router_account ? (logins.get(project.router_account)?.name ?? project.router_account) : '沿用全局';
        const afterAcctName = account ? (logins.get(account)?.name ?? account) : '沿用全局';
        return {
          change: { kind: 'project_router', project_id: projectId, account, tier },
          scope: 'project',
          projectId,
          projectName: project.name,
          before: { account: project.router_account, tier: project.router_tier_v2 ?? project.router_tier },
          summary: `调整项目「${project.name}」的负责人绑定`,
          beforeText: `${beforeAcctName}${project.router_tier ? ` (${project.router_tier})` : ''}`,
          afterText: `${afterAcctName}${tier ? ` (${tier})` : ''}`,
        };
      }
      case 'login_max_runs': {
        const login = logins.get(raw.login_id);
        if (!login) throw new InputError(`找不到这个登录：${raw.login_id}`);
        const maxRuns = raw.max_runs === null ? null : Number(raw.max_runs);
        if (maxRuns !== null && (!Number.isInteger(maxRuns) || maxRuns < 1 || maxRuns > 64)) {
          throw new InputError('最大并行会话数需要为 1 到 64 的整数，或 null 表示不限');
        }
        const current = login.maxRuns ?? null;
        return {
          change: { kind: 'login_max_runs', login_id: raw.login_id, max_runs: maxRuns },
          scope: 'global',
          projectId: callerProjectId,
          projectName: callerProjectId ? ledger.getProject(callerProjectId).name : null,
          before: { max_runs: current },
          summary: `调整「${login.name}」最大并行会话数`,
          beforeText: formatMaxRuns(current),
          afterText: formatMaxRuns(maxRuns),
        };
      }
      default:
        throw new InputError(`不支持的配置变更类型：${String((raw as { kind?: unknown }).kind)}`);
    }
  }

  function applyChange(change: ConfigProposalChange, ctx: Ctx): void {
    switch (change.kind) {
      case 'global_setting': {
        settings.set(change.key, change.value as never, ctx);
        break;
      }
      case 'global_dispatch_slots': {
        ledger.setTierDispatchSlots(change.tier, change.slots);
        break;
      }
      case 'project_dispatch_slots': {
        ledger.setProjectDispatchSlots(change.project_id, { [change.tier]: change.slots }, ctx, isTierId(change.tier) ? 2 : 1);
        break;
      }
      case 'project_router': {
        ledger.setProjectRouter(change.project_id, change.account, change.tier, ctx);
        options.onRouterChanged?.();
        break;
      }
      case 'login_max_runs': {
        ledger.setLoginMaxRuns(change.login_id, change.max_runs, ctx);
        break;
      }
    }
  }

  function revertChange(record: ConfigProposalRecord, ctx: Ctx): void {
    const before = record.before as Record<string, unknown>;
    switch (record.change.kind) {
      case 'global_setting': {
        settings.set(record.change.key, before.value as never, ctx);
        break;
      }
      case 'global_dispatch_slots': {
        const prevSlots = (before.slots as TierDispatchSlots | null) ?? null;
        ledger.setTierDispatchSlots(record.change.tier, prevSlots);
        break;
      }
      case 'project_dispatch_slots': {
        const prevSlots = (before.slots as TierDispatchSlots | null) ?? null;
        ledger.setProjectDispatchSlots(record.change.project_id, { [record.change.tier]: prevSlots }, ctx, isTierId(record.change.tier) ? 2 : 1);
        break;
      }
      case 'project_router': {
        ledger.setProjectRouter(
          record.change.project_id,
          (before.account as string | null) ?? null,
          (before.tier as TierInput | null) ?? null,
          ctx,
        );
        options.onRouterChanged?.();
        break;
      }
      case 'login_max_runs': {
        ledger.setLoginMaxRuns(record.change.login_id, (before.max_runs as number | null) ?? null, ctx);
        break;
      }
    }
  }

  return {
    list(filter?: { status?: ConfigProposalStatus; projectId?: string }): ConfigProposalRecord[] {
      return loadAll().filter((item) => (
        (filter?.status === undefined || item.status === filter.status)
        && (filter?.projectId === undefined || item.project_id === filter.projectId || item.scope === 'global')
      ));
    },

    propose(input: {
      projectId: string | null;
      actor: string;
      reason: string;
      change: ConfigProposalChange;
    }): { proposal: ConfigProposalRecord; auto_applied: boolean; deduped: boolean } {
      const reason = input.reason.trim();
      if (!reason) throw new InputError('提出配置调整需要写明原因 reason');
      const validated = normalizeAndValidateChange(input.change, input.projectId);
      const all = loadAll();
      const version = versionOf(validated.change);
      const autoApply = settings.get('config.agentAutoApply') === true;

      if (!autoApply) {
        const sig = JSON.stringify(validated.change);
        const dup = all.find((item) => item.status === 'pending' && item.config_version === version && JSON.stringify(item.change) === sig);
        if (dup) {
          return { proposal: dup, auto_applied: false, deduped: true };
        }
      }

      const at = nowIso();
      const record: ConfigProposalRecord = {
        id: ulid(),
        created_at: at,
        scope: validated.scope,
        project_id: validated.projectId,
        project_name: validated.projectName,
        proposer: input.actor,
        reason,
        status: autoApply ? 'auto_applied' : 'pending',
        change: validated.change,
        before: validated.before,
        ...(version === undefined ? {} : { config_version: version }),
        summary: validated.summary,
        before_text: validated.beforeText,
        after_text: validated.afterText,
        decided_at: autoApply ? at : null,
        decided_by: autoApply ? input.actor : null,
        decision_note: autoApply ? '已开启 Tycho 安全调优自动生效' : null,
      };

      if (autoApply) {
        applyChange(record.change, { actor: input.actor });
        record.applied_version = versionOf(record.change);
      }
      saveAll([record, ...all]);
      ledger.noteAction('config.proposal', { actor: input.actor }, {}, {
        config_proposal_id: record.id,
        status: record.status,
        summary: record.summary,
        before: record.before_text,
        after: record.after_text,
        reason: record.reason,
      });
      options.onChanged?.();
      return { proposal: record, auto_applied: autoApply, deduped: false };
    },

    approve(id: string, ctx: Ctx, note?: string): ConfigProposalRecord {
      const all = loadAll();
      const index = all.findIndex((item) => item.id === id);
      if (index === -1) throw new InputError(`找不到这个配置提案：${id}`);
      const target = all[index]!;
      if (target.status !== 'pending') throw new InputError(`提案 ${id} 当前状态为 ${target.status}，无法重复批准`);
      const fresh = normalizeAndValidateChange(target.change, null);
      const version = versionOf(target.change);
      if (version !== undefined && (target.config_version === undefined ? JSON.stringify(target.before) !== JSON.stringify(fresh.before) : target.config_version !== version)) {
        throw new ConfigConflict();
      }
      applyChange(fresh.change, ctx);
      const updated: ConfigProposalRecord = {
        ...target,
        before: fresh.before,
        before_text: fresh.beforeText,
        status: 'applied',
        applied_version: versionOf(target.change),
        decided_at: nowIso(),
        decided_by: ctx.actor,
        decision_note: note?.trim() || null,
      };
      all[index] = updated;
      saveAll(all);
      options.onChanged?.();
      return updated;
    },

    reject(id: string, ctx: Ctx, note?: string): ConfigProposalRecord {
      const all = loadAll();
      const index = all.findIndex((item) => item.id === id);
      if (index === -1) throw new InputError(`找不到这个配置提案：${id}`);
      const target = all[index]!;
      if (target.status !== 'pending') throw new InputError(`提案 ${id} 当前状态为 ${target.status}，无法拒绝`);
      const updated: ConfigProposalRecord = {
        ...target,
        status: 'rejected',
        decided_at: nowIso(),
        decided_by: ctx.actor,
        decision_note: note?.trim() || null,
      };
      all[index] = updated;
      saveAll(all);
      options.onChanged?.();
      return updated;
    },

    revert(id: string, ctx: Ctx): ConfigProposalRecord {
      const all = loadAll();
      const index = all.findIndex((item) => item.id === id);
      if (index === -1) throw new InputError(`找不到这个配置提案：${id}`);
      const target = all[index]!;
      if (target.status !== 'applied' && target.status !== 'auto_applied') {
        throw new InputError(`提案 ${id} 当前状态为 ${target.status}，只有已生效的变更可以回滚`);
      }
      if (target.applied_version !== undefined && target.applied_version !== versionOf(target.change)) throw new ConfigConflict();
      revertChange(target, ctx);
      const updated: ConfigProposalRecord = {
        ...target,
        status: 'reverted',
        decided_at: nowIso(),
        decided_by: ctx.actor,
        decision_note: '主人已一键回滚',
      };
      all[index] = updated;
      saveAll(all);
      options.onChanged?.();
      return updated;
    },
  };
}

export type ConfigProposals = ReturnType<typeof createConfigProposals>;
