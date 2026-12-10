// Canonical Wave A registration of the 6 existing operational tuning actions.
// Preserves 100% of PR #126 semantics (human-readable ULID resolution, optimistic versioning,
// stale detection, disabled-slot preservation, and mandatory owner approval for L2 `project.machines`).
import { LEGACY6_KIND_TO_ACTION_ID } from '../../shared/config-parity.ts';
import { normalizeTierSlots, type TierDispatchSlots } from '../../shared/dispatch-slots.ts';
import { isTierId, TIER_IDS, type TierId } from '../../shared/tiers.ts';
import { ConfigConflict, InputError } from '../errors.ts';
import { inForce, SETTINGS, type SettingKey } from '../settings.ts';
import { described, object, STRING, type Schema } from '../tool-schema.ts';
import type { ConfigActionContext, ConfigActionSpec, ConfigNameResolver, ConfigRegistryLedger } from './index.ts';

export const AGENT_TUNABLE_SETTINGS = [
  'quota.warnPercent', 'dispatch.maxRunsPerMachine', 'run.timeoutMs', 'run.modelIdleTimeoutMs',
  'quota.restMs', 'quota.maxRestMs', 'wiki.patrolIntervalMs', 'host.updateCheckIntervalMs',
  'push.daily', 'push.dailyAt',
] as const;
export type AgentTunableSettingKey = (typeof AGENT_TUNABLE_SETTINGS)[number];
const AGENT_TUNABLE_SET: ReadonlySet<string> = new Set(AGENT_TUNABLE_SETTINGS);

const HAS_ULID_RE = /\b[0-9A-HJKMNP-TV-Z]{26}\b/;
const IS_ULID_RE = /^[0-9A-HJKMNP-TV-Z]{26}$/;
const STALE_REVERT_ERROR = '相关配置已被后续修改，无法一键回滚此提案';

class StaleRevertConflict extends ConfigConflict {
  constructor() { super(); this.message = STALE_REVERT_ERROR; }
}

const readSettingValue = (ctx: ConfigActionContext, key: AgentTunableSettingKey): number | string | boolean =>
  (typeof ctx.ledger.getTunables === 'function' ? (inForce(ctx.ledger.getTunables(), key) as number | string | boolean) : ctx.settings.get(key));
const tryProject = (ledger: ConfigRegistryLedger, id: string) => { try { return ledger.getProject(id); } catch { return undefined; } };

function formatSlots(slots: TierDispatchSlots | null | undefined, resolver?: Pick<ConfigNameResolver, 'slotKeyLabel'>): string {
  if (!slots) return '沿用全局';
  const label = (key: string) => (resolver ? resolver.slotKeyLabel(key) : key);
  const parts: string[] = [];
  if (slots.p1.length > 0) parts.push(`P1:[${slots.p1.map(label).join(', ')}]`);
  if (slots.p2.length > 0) parts.push(`P2:[${slots.p2.map(label).join(', ')}]`);
  if (slots.off.length > 0) parts.push(`停用:[${slots.off.map(label).join(', ')}]`);
  return parts.length > 0 ? parts.join(' · ') : '空';
}

function projectSlotsText(slots: TierDispatchSlots | null | undefined, storedText: string, resolver: ConfigNameResolver): string {
  if (!slots) return resolver.resolveText(storedText || '沿用全局', '已删除账号');
  const keys = [...slots.p1, ...slots.p2, ...slots.off];
  const hasRawKey = HAS_ULID_RE.test(storedText) || keys.some((k) => resolver.hasLogin(k) && resolver.slotKeyLabel(k) !== k && storedText.includes(k));
  const allResolvable = keys.every((k) => !IS_ULID_RE.test(k) || resolver.hasLogin(k));
  return hasRawKey || allResolvable ? formatSlots(slots, resolver) : resolver.resolveText(storedText, '已删除账号');
}

const formatRouterBinding = (account: string | null | undefined, tier: TierId | null | undefined, resolver: ConfigNameResolver): string =>
  `${account ? resolver.loginLabel(account) : '沿用全局'}${tier ? ` (${tier})` : ''}`;

function projectRouterText(account: string | null | undefined, tier: TierId | null | undefined, storedText: string, resolver: ConfigNameResolver): string {
  if (!account) return resolver.resolveText(storedText || '沿用全局', '已删除账号');
  const hasRawKey = HAS_ULID_RE.test(storedText) || (resolver.hasLogin(account) && resolver.loginLabel(account) !== account && storedText.includes(account));
  return hasRawKey || !IS_ULID_RE.test(account) || resolver.hasLogin(account)
    ? formatRouterBinding(account, tier, resolver)
    : resolver.resolveText(storedText, '已删除账号');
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

const SLOTS_SCHEMA: Schema = {
  type: 'object',
  properties: { p1: { type: 'array', items: STRING }, p2: { type: 'array', items: STRING }, off: { type: 'array', items: STRING } },
  required: ['p1', 'p2', 'off'],
  additionalProperties: false,
  description: '派发槽位对象 { p1, p2, off }',
};
const TIER_SCHEMA: Schema = { type: 'string', enum: [...TIER_IDS], description: '算力档位（light / standard）' };

export function createLegacy6Actions(): readonly ConfigActionSpec<any>[] {
  const settingsUpdate: ConfigActionSpec<{ key: AgentTunableSettingKey; value: number | string | boolean }> = {
    actionId: LEGACY6_KIND_TO_ACTION_ID.global_setting, legacyKind: 'global_setting', domain: 'settings',
    riskLevel: 'L1', delivery: 'approve_diff', scope: 'global', rollbackMode: 'snapshot', allowAgentAutoApply: true,
    title: '调整全局运行参数', summary: '修改白名单内的安全运行参数（额度阈值、超时、单机并发、巡检与日报）', ulidFallback: '已移除对象',
    inputSchema: object({
      key: described(`白名单内设置键名（允许项：${AGENT_TUNABLE_SETTINGS.join(', ')}）`),
      value: { type: 'string', anyOf: [{ type: 'string' }, { type: 'number' }, { type: 'boolean' }], description: '目标值' },
    }, ['key', 'value']),
    targetKey: (p) => `global_setting:${p.key}`,
    readCurrent: (ctx) => Object.fromEntries(AGENT_TUNABLE_SETTINGS.map((k) => [k, readSettingValue(ctx, k)])),
    readState: (p, ctx) => { const value = readSettingValue(ctx, p.key); return { ok: true, version: JSON.stringify(value), before: { value } }; },
    normalize(raw, callerProjectId, ctx) {
      const keyStr = String(raw.key ?? '');
      if (!AGENT_TUNABLE_SET.has(keyStr)) {
        throw new InputError(`安全护栏拒绝：设置项 ${keyStr} 不在 Agent 可调优白名单内（允许项：${AGENT_TUNABLE_SETTINGS.join(', ')}）`);
      }
      const key = keyStr as AgentTunableSettingKey;
      const def = SETTINGS[key];
      let coerced = raw.value as number | string | boolean;
      if (typeof raw.value === 'string') {
        const trimmed = raw.value.trim();
        if (def.type === 'boolean') {
          if (trimmed === 'true') coerced = true;
          else if (trimmed === 'false') coerced = false;
          else throw new InputError(`${def.title} 需要传 true 或 false`);
        } else if (def.type === 'integer' || def.type === 'duration') {
          const num = Number(trimmed);
          if (!Number.isFinite(num)) throw new InputError(`${def.title} 需要传有效数字`);
          coerced = num;
        }
      }
      const current = readSettingValue(ctx, key);
      const beforeText = formatSettingScalar(key, current);
      const afterText = formatSettingScalar(key, coerced);
      return {
        params: { key, value: coerced }, scope: 'global', projectId: callerProjectId,
        projectName: callerProjectId ? ctx.ledger.getProject(callerProjectId).name : null,
        before: { value: current },
        diff: [{ field: key, label: def.title, before: current, after: coerced, before_text: beforeText, after_text: afterText }],
        summary: `调整全局参数「${def.title}」`, beforeText, afterText, requiresRestart: Boolean('restart' in def && def.restart),
      };
    },
    apply: (p, ctx, actorCtx) => ctx.settings.set(p.key, p.value as never, actorCtx),
    revert: (p, before, ctx, actorCtx) => ctx.settings.set(p.key, (before as { value: never }).value, actorCtx),
  };

  const globalSlots: ConfigActionSpec<{ tier: TierId; slots: TierDispatchSlots }> = {
    actionId: LEGACY6_KIND_TO_ACTION_ID.global_dispatch_slots, legacyKind: 'global_dispatch_slots', domain: 'dispatch',
    riskLevel: 'L1', delivery: 'approve_diff', scope: 'global', rollbackMode: 'snapshot', allowAgentAutoApply: true,
    title: '调整全局派发槽位', summary: '调整全局 light / standard 档位的 P1 / P2 / 停用 派发优先级槽位', ulidFallback: '已删除账号',
    inputSchema: object({ tier: TIER_SCHEMA, slots: SLOTS_SCHEMA }, ['tier', 'slots']),
    targetKey: (p) => `global_dispatch_slots:${p.tier}`,
    readCurrent: (ctx) => ctx.ledger.dispatchSlots(),
    readState: (p, ctx) => ({ ok: true, version: ctx.ledger.dispatchConfigVersion(null), before: { slots: ctx.ledger.dispatchSlots()?.[p.tier] ?? null } }),
    normalize(raw, callerProjectId, ctx) {
      if (!isTierId(raw.tier)) throw new InputError(`不认识的档位：${String(raw.tier)}`);
      const normalized = normalizeTierSlots(raw.slots as TierDispatchSlots);
      if (!normalized) throw new InputError('派发槽位格式无效，需提供 p1 / p2 / off 数组');
      const current = ctx.ledger.dispatchSlots()?.[raw.tier] ?? null;
      const beforeText = formatSlots(current, ctx.resolver);
      const afterText = formatSlots(normalized, ctx.resolver);
      return {
        params: { tier: raw.tier, slots: normalized }, scope: 'global', projectId: callerProjectId,
        projectName: callerProjectId ? ctx.ledger.getProject(callerProjectId).name : null,
        before: { slots: current },
        diff: [{ field: `dispatch_slots.${raw.tier}`, label: `全局 ${raw.tier} 槽位`, before: current, after: normalized, before_text: beforeText, after_text: afterText }],
        summary: `调整全局「${raw.tier}」档位派发槽位`, beforeText, afterText,
      };
    },
    present(record, resolver) {
      const beforeObj = record.before && typeof record.before === 'object' ? (record.before as { slots?: TierDispatchSlots | null }) : null;
      const slots = (record.input.slots as TierDispatchSlots | null | undefined) ?? null;
      return {
        before_text: beforeObj && 'slots' in beforeObj ? projectSlotsText(beforeObj.slots, record.before_text, resolver) : record.before_text,
        after_text: projectSlotsText(slots, record.after_text, resolver),
      };
    },
    apply: (p, ctx) => ctx.ledger.setTierDispatchSlots(p.tier, p.slots),
    revert: (p, before, ctx) => ctx.ledger.setTierDispatchSlots(p.tier, ((before as { slots?: TierDispatchSlots | null }).slots) ?? null),
  };

  const projectSlots: ConfigActionSpec<{ project_id: string; tier: TierId; slots: TierDispatchSlots | null }> = {
    actionId: LEGACY6_KIND_TO_ACTION_ID.project_dispatch_slots, legacyKind: 'project_dispatch_slots', domain: 'dispatch',
    riskLevel: 'L1', delivery: 'approve_diff', scope: 'project', rollbackMode: 'snapshot', allowAgentAutoApply: true,
    title: '调整项目派发槽位', summary: '调整单个项目的 light / standard 档位派发槽位，或填 null 恢复沿用全局', ulidFallback: '已删除账号',
    inputSchema: object({ project_id: described('可选项目编号（默认当前项目）'), tier: TIER_SCHEMA, slots: { ...SLOTS_SCHEMA, nullable: true } }, ['tier']),
    targetKey: (p) => `project_dispatch_slots:${p.project_id}:${p.tier}`,
    readCurrent: (ctx, projectId) => (projectId && tryProject(ctx.ledger, projectId) ? ctx.ledger.projectDispatchSlots(projectId) : null),
    readState(p, ctx) {
      if (!tryProject(ctx.ledger, p.project_id)) return { ok: false };
      return { ok: true, version: ctx.ledger.dispatchConfigVersion(p.project_id), before: { slots: ctx.ledger.projectDispatchSlots(p.project_id)?.[p.tier] ?? null } };
    },
    normalize(raw, callerProjectId, ctx) {
      const projectId = typeof raw.project_id === 'string' && raw.project_id ? raw.project_id : callerProjectId;
      if (!projectId) throw new InputError('缺少目标项目编号 project_id');
      if (callerProjectId && projectId !== callerProjectId) throw new InputError('不能跨项目修改其他项目的派发槽位');
      if (!isTierId(raw.tier)) throw new InputError(`不认识的档位：${String(raw.tier)}`);
      const project = ctx.ledger.getProject(projectId);
      const rawSlots = raw.slots === undefined ? null : (raw.slots as TierDispatchSlots | null);
      const normalized = rawSlots === null ? null : normalizeTierSlots(rawSlots);
      if (rawSlots !== null && !normalized) throw new InputError('派发槽位格式无效，需提供 p1 / p2 / off 数组或 null');
      const current = ctx.ledger.projectDispatchSlots(projectId)?.[raw.tier] ?? null;
      const beforeText = formatSlots(current, ctx.resolver);
      const afterText = formatSlots(normalized, ctx.resolver);
      return {
        params: { project_id: projectId, tier: raw.tier, slots: normalized }, scope: 'project', projectId, projectName: project.name,
        before: { slots: current },
        diff: [{ field: `project_slots.${raw.tier}`, label: `项目 ${raw.tier} 槽位`, before: current, after: normalized, before_text: beforeText, after_text: afterText }],
        summary: `调整项目「${project.name}」的「${raw.tier}」档位槽位`, beforeText, afterText,
      };
    },
    present: globalSlots.present,
    apply: (p, ctx, actorCtx) => ctx.ledger.setProjectDispatchSlots(p.project_id, { [p.tier]: p.slots }, actorCtx),
    revert: (p, before, ctx, actorCtx) => ctx.ledger.setProjectDispatchSlots(p.project_id, { [p.tier]: ((before as { slots?: TierDispatchSlots | null }).slots) ?? null }, actorCtx),
  };

  const projectRouter: ConfigActionSpec<{ project_id: string; account: string | null; tier: TierId | null }> = {
    actionId: LEGACY6_KIND_TO_ACTION_ID.project_router, legacyKind: 'project_router', domain: 'project',
    riskLevel: 'L1', delivery: 'approve_diff', scope: 'project', rollbackMode: 'snapshot', allowAgentAutoApply: true,
    title: '调整项目负责人绑定', summary: '切换本项目的负责人登录账号与算力档位（null 表示沿用全局）', ulidFallback: '已删除账号',
    inputSchema: object({
      project_id: described('可选项目编号（默认当前项目）'),
      account: { type: 'string', nullable: true, description: '目标负责人账号 ID，null 表示沿用全局' },
      tier: { ...TIER_SCHEMA, nullable: true },
    }),
    targetKey: (p) => `project_router:${p.project_id}`,
    readCurrent(ctx, projectId) {
      const p = projectId ? tryProject(ctx.ledger, projectId) : undefined;
      return p ? { account: p.router_account, tier: p.router_tier } : null;
    },
    readState(p, ctx) {
      const project = tryProject(ctx.ledger, p.project_id);
      return project ? { ok: true, version: ctx.ledger.dispatchConfigVersion(p.project_id), before: { account: project.router_account, tier: project.router_tier } } : { ok: false };
    },
    isStaleExtra: (p, _before, ctx) => p.account !== null && !ctx.logins.get(p.account),
    normalize(raw, callerProjectId, ctx) {
      const projectId = typeof raw.project_id === 'string' && raw.project_id ? raw.project_id : callerProjectId;
      if (!projectId) throw new InputError('缺少目标项目编号 project_id');
      if (callerProjectId && projectId !== callerProjectId) throw new InputError('不能跨项目修改其他项目的负责人绑定');
      const project = ctx.ledger.getProject(projectId);
      const rawAccount = raw.account === undefined ? null : (raw.account as string | null);
      const rawTier = raw.tier === undefined ? null : (raw.tier as TierId | null);
      const account = rawAccount === null || rawAccount === '' ? null : rawAccount.trim();
      const tier = rawTier === null || (rawTier as string) === '' ? null : rawTier;
      if (account !== null && !ctx.logins.get(account)) throw new InputError(`找不到负责人账号：${account}`);
      if (tier !== null && !isTierId(tier)) throw new InputError(`不认识的负责人档位：${String(tier)}`);
      const beforeText = formatRouterBinding(project.router_account, project.router_tier as TierId | null, ctx.resolver);
      const afterText = formatRouterBinding(account, tier, ctx.resolver);
      return {
        params: { project_id: projectId, account, tier }, scope: 'project', projectId, projectName: project.name,
        before: { account: project.router_account, tier: project.router_tier },
        diff: [{ field: 'router', label: '项目负责人绑定', before: { account: project.router_account, tier: project.router_tier }, after: { account, tier }, before_text: beforeText, after_text: afterText }],
        summary: `调整项目「${project.name}」的负责人绑定`, beforeText, afterText,
      };
    },
    present(record, resolver) {
      const beforeObj = record.before && typeof record.before === 'object' ? (record.before as { account?: string | null; tier?: TierId | null }) : null;
      return {
        before_text: beforeObj && 'account' in beforeObj ? projectRouterText(beforeObj.account, beforeObj.tier ?? null, record.before_text, resolver) : record.before_text,
        after_text: projectRouterText((record.input.account as string | null) ?? null, (record.input.tier as TierId | null) ?? null, record.after_text, resolver),
      };
    },
    apply: (p, ctx, actorCtx) => { ctx.ledger.setProjectRouter(p.project_id, p.account, p.tier, actorCtx); ctx.onRouterChanged?.(); },
    revert: (p, before, ctx, actorCtx) => {
      const prev = before as { account?: string | null; tier?: TierId | null };
      ctx.ledger.setProjectRouter(p.project_id, prev.account ?? null, prev.tier ?? null, actorCtx);
      ctx.onRouterChanged?.();
    },
  };

  // L2: permanently forbids `allowAgentAutoApply: true` (enforced both statically and at runtime).
  const projectMachines: ConfigActionSpec<{ project_id: string; action: 'add' | 'remove'; machine_id: string; machine_uid?: string }> = {
    actionId: LEGACY6_KIND_TO_ACTION_ID.project_machines, legacyKind: 'project_machines', domain: 'project',
    riskLevel: 'L2', delivery: 'approve_diff', scope: 'project', rollbackMode: 'snapshot', allowAgentAutoApply: false, transactional: true,
    title: '调整项目机器范围', summary: '向本项目加入或移出常驻执行机器（L2 高敏：始终需要主人显式批准）', ulidFallback: '已删除机器',
    inputSchema: object({
      project_id: described('可选项目编号（默认当前项目）'),
      action: { type: 'string', enum: ['add', 'remove'], description: 'add 加入或 remove 移出' },
      machine_id: described('目标在线常驻机器名称'),
      machine_uid: described('可选机器身份 UID（系统自动绑定）'),
    }, ['action', 'machine_id']),
    targetKey: (p) => `project_machines:${p.project_id}:${p.machine_id}`,
    readCurrent: (ctx, projectId) => (projectId && tryProject(ctx.ledger, projectId) ? ctx.ledger.projectMachines(projectId) : null),
    readState(p, ctx) {
      const project = tryProject(ctx.ledger, p.project_id);
      return project ? { ok: true, version: project.machines_json, before: { machines: JSON.parse(project.machines_json) as string[] } } : { ok: false };
    },
    isStaleExtra(p, stateBefore, ctx) {
      const machine = ctx.ledger.getMachine(p.machine_id);
      if (!machine || !machine.nodeId || machine.leftAt || machine.ephemeral || machine.scope || machine.poolId) return true;
      if (p.machine_uid !== undefined && machine.uid !== p.machine_uid) return true;
      return (stateBefore as { machines: string[] }).machines.includes(machine.uid) === (p.action === 'add');
    },
    normalize(raw, callerProjectId, ctx) {
      const projectId = typeof raw.project_id === 'string' && raw.project_id ? raw.project_id : callerProjectId;
      if (!projectId) throw new InputError('缺少目标项目编号 project_id');
      if (callerProjectId !== null && callerProjectId !== projectId) throw new InputError('不能跨项目调整机器');
      if (raw.action !== 'add' && raw.action !== 'remove') throw new InputError('机器变更需要指定 add 或 remove');
      const machineId = String(raw.machine_id ?? '');
      const machine = ctx.ledger.getMachine(machineId);
      if (!machine || !machine.nodeId || machine.leftAt || machine.ephemeral || machine.scope || machine.poolId) {
        throw new InputError('请选择已登记的常驻机器');
      }
      if (raw.machine_uid !== undefined && machine.uid !== raw.machine_uid) throw new ConfigConflict();
      if (!ctx.connected(machine.id)) throw new InputError('机器当前未连接');
      const project = ctx.ledger.getProject(projectId);
      const before = JSON.parse(project.machines_json) as string[];
      const adding = raw.action === 'add';
      if (before.includes(machine.uid) === adding) throw new InputError(adding ? '机器已在项目清单中' : '机器不在项目清单中');
      const { machines, gone } = ctx.ledger.projectMachines(project.id);
      const names = machines.map((m) => m.name);
      const nextNames = adding ? [...names, machine.id] : names.filter((n) => n !== machine.id);
      const display = (list: string[]) => [...list, ...(gone ? [`已注销 ${gone} 台`] : [])].join('、') || '不限常驻机器';
      const beforeText = display(names);
      const afterText = display(nextNames);
      return {
        params: { project_id: project.id, action: raw.action, machine_id: machineId, machine_uid: machine.uid },
        scope: 'project', projectId: project.id, projectName: project.name, before: { machines: before },
        diff: [{ field: 'machines', label: '项目常驻机器范围', before: names, after: nextNames, before_text: beforeText, after_text: afterText }],
        summary: `${adding ? '加入' : '移出'}项目「${project.name}」的机器「${machine.id}」`, beforeText, afterText,
      };
    },
    apply(p, ctx, actorCtx) {
      const current = JSON.parse(ctx.ledger.getProject(p.project_id).machines_json) as string[];
      const uid = p.machine_uid!;
      ctx.ledger.setProjectMachines(p.project_id, p.action === 'add' ? [...current, uid] : current.filter((id) => id !== uid), actorCtx, true);
    },
    revert(p, before, ctx, actorCtx) {
      if (ctx.ledger.getMachine(p.machine_id)?.uid !== p.machine_uid) throw new StaleRevertConflict();
      ctx.ledger.setProjectMachines(p.project_id, (before as { machines: string[] }).machines, actorCtx, true);
    },
  };

  const loginMaxRuns: ConfigActionSpec<{ login_id: string; max_runs: number | null }> = {
    actionId: LEGACY6_KIND_TO_ACTION_ID.login_max_runs, legacyKind: 'login_max_runs', domain: 'account',
    riskLevel: 'L1', delivery: 'approve_diff', scope: 'global', rollbackMode: 'snapshot', allowAgentAutoApply: true,
    title: '调整登录并行会话上限', summary: '为单个托管账号或机器登录设置最大并行会话数（1..64 或 null 不限）', ulidFallback: '已删除账号',
    inputSchema: object({
      login_id: described('目标登录 ID（可从 get_dispatch_policy / list_logins 获取）'),
      max_runs: { type: 'integer', nullable: true, description: '最大并行会话数（1..64），null 表示不限' },
    }, ['login_id']),
    targetKey: (p) => `login_max_runs:${p.login_id}`,
    readCurrent: (ctx) => ctx.logins.list().map((l) => ({ id: l.id, name: ctx.resolver.loginLabel(l.id), max_runs: l.maxRuns ?? null })),
    readState(p, ctx) {
      const login = ctx.logins.get(p.login_id);
      if (!login) return { ok: false };
      const maxRuns = login.maxRuns ?? null;
      return { ok: true, version: JSON.stringify(maxRuns), before: { max_runs: maxRuns } };
    },
    normalize(raw, callerProjectId, ctx) {
      const loginId = String(raw.login_id ?? '');
      const login = ctx.logins.get(loginId);
      if (!login) throw new InputError(`找不到这个登录：${loginId}`);
      const rawMax = raw.max_runs === undefined ? null : raw.max_runs;
      const maxRuns = rawMax === null ? null : Number(rawMax);
      if (maxRuns !== null && (!Number.isInteger(maxRuns) || maxRuns < 1 || maxRuns > 64)) {
        throw new InputError('最大并行会话数需要为 1 到 64 的整数，或 null 表示不限');
      }
      const current = login.maxRuns ?? null;
      const fmt = (v: number | null) => (v === null ? '不限' : `${v} 并行`);
      return {
        params: { login_id: loginId, max_runs: maxRuns }, scope: 'global', projectId: callerProjectId,
        projectName: callerProjectId ? ctx.ledger.getProject(callerProjectId).name : null,
        before: { max_runs: current },
        diff: [{ field: 'max_runs', label: '最大并行会话数', before: current, after: maxRuns, before_text: fmt(current), after_text: fmt(maxRuns) }],
        summary: `调整「${ctx.resolver.loginLabel(loginId)}」最大并行会话数`, beforeText: fmt(current), afterText: fmt(maxRuns),
      };
    },
    present(record, resolver) {
      const lid = String(record.input.login_id ?? '');
      if (lid && (resolver.hasLogin(lid) || HAS_ULID_RE.test(record.summary) || record.summary.includes(lid))) {
        return { summary: `调整「${resolver.loginLabel(lid)}」最大并行会话数` };
      }
      return {};
    },
    apply: (p, ctx, actorCtx) => ctx.ledger.setLoginMaxRuns(p.login_id, p.max_runs, actorCtx),
    revert: (p, before, ctx, actorCtx) => ctx.ledger.setLoginMaxRuns(p.login_id, ((before as { max_runs?: number | null }).max_runs) ?? null, actorCtx),
  };

  return [settingsUpdate, globalSlots, projectSlots, projectRouter, projectMachines, loginMaxRuns];
}
