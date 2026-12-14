import { routerAccountName, validateProjectRouter } from '../router-accounts.ts';
// Wave B2: a project's dispatch configuration — the slots and login order per tier, the Router
// binding, and the range of permanent machines. L2 `project.machines.update` is the one action an
// Agent may never auto-apply (scripts/check-architecture.ts enforces the declaration too).
import { normalizeDispatchSlotsConfig, normalizeTierSlots, type TierDispatchSlots } from '../../shared/dispatch-slots.ts';
import { isTierId, tierLabel, TIER_IDS, type TierId } from '../../shared/tiers.ts';
import { ConfigConflict, InputError } from '../errors.ts';
import { described, object, openObject, STRING, type Schema } from '../tool-schema.ts';
import type { ConfigActionSpec } from './index.ts';
import {
  changeItem, dispatchOrderText, formatRouterBinding, formatSlots, permanentMachine, projectRouterText,
  projectSlotsText, PROJECT_ID_SCHEMA, stringListOf, targetProject, tryProject,
} from './util.ts';

const TIER_SCHEMA: Schema = { type: 'string', enum: [...TIER_IDS], description: '算力档位（light / standard）' };
const SLOTS_SCHEMA: Schema = {
  type: 'object',
  properties: { p1: { type: 'array', items: STRING }, p2: { type: 'array', items: STRING }, off: { type: 'array', items: STRING } },
  required: ['p1', 'p2', 'off'],
  additionalProperties: false,
  description: '派发槽位对象 { p1, p2, off }',
};
const MACHINES_SCHEMA: Schema = { type: 'array', items: described('机器登记号（machine.uid）或机器名称') };

// A dispatch order as the page sends it: tiers, each a list of login (or executor slot) keys.
function orderIn(raw: unknown): Partial<Record<TierId, string[]>> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new InputError('派发顺序应为按档位给出的登录清单对象');
  const parsed: Partial<Record<TierId, string[]>> = {};
  for (const [tier, value] of Object.entries(raw as Record<string, unknown>)) {
    if (!isTierId(tier)) throw new InputError(`派发顺序包含无效档位：${tier}`);
    if (value === undefined) continue;
    if (!Array.isArray(value) || value.some((each) => typeof each !== 'string')) throw new InputError(`派发顺序的 ${tier} 档位应为登录编号清单`);
    parsed[tier] = value as string[];
  }
  return parsed;
}

export function createProjectSettingsActions(): readonly ConfigActionSpec<any>[] {
  const dispatch: ConfigActionSpec<any> = {
    actionId: 'project.dispatch_slots.set', domain: 'dispatch', riskLevel: 'L1', delivery: 'approve_diff', scope: 'project',
    rollbackMode: 'snapshot', allowAgentAutoApply: true, allowLead: true,
    title: '调整项目派发槽位', summary: '按档位调整本项目的 P1 / P2 / 停用槽位或登录顺序，或填 null 恢复沿用全局；旧版单档位写法仍可用', ulidFallback: '已删除账号',
    inputSchema: object({
      project_id: PROJECT_ID_SCHEMA,
      tier: { ...TIER_SCHEMA, description: '旧版单档位写法：只改这一档' },
      slots: { ...SLOTS_SCHEMA, nullable: true, description: '旧版单档位槽位；null 恢复沿用全局' },
      dispatch_slots: { type: 'object', nullable: true, openObject: true, description: '整份按档位的槽位对象；null 恢复沿用全局' },
      dispatch_order: { type: 'object', nullable: true, openObject: true, description: '整份按档位的登录顺序对象；null 恢复沿用全局' },
    }),
    targetKey: (params) => `project:dispatch:${params.project_id}`,
    readCurrent: (ctx, projectId) => (projectId && tryProject(ctx, projectId) ? ctx.ledger.projectDispatchSlots(projectId) : null),
    readState(params, ctx) {
      const project = tryProject(ctx, String(params.project_id ?? ''));
      if (!project) return { ok: false };
      const before = { slots: ctx.ledger.projectDispatchSlots(project.id), order: ctx.ledger.projectDispatchOrder(project.id) };
      return { ok: true, version: ctx.ledger.dispatchConfigVersion(project.id), before };
    },
    normalize(raw, callerProjectId, ctx) {
      const project = targetProject(raw, callerProjectId, ctx);
      if (raw.tier !== undefined || raw.slots !== undefined) {
        if (!isTierId(raw.tier)) throw new InputError(`不认识的档位：${String(raw.tier)}`);
        const rawSlots = raw.slots === undefined ? null : (raw.slots as TierDispatchSlots | null);
        const slots = rawSlots === null ? null : normalizeTierSlots(rawSlots);
        if (rawSlots !== null && !slots) throw new InputError('派发槽位格式无效，需提供 p1 / p2 / off 数组或 null');
        const current = ctx.ledger.projectDispatchSlots(project.id)?.[raw.tier] ?? null;
        const beforeText = formatSlots(current, ctx.resolver);
        const afterText = formatSlots(slots, ctx.resolver);
        return {
          params: { project_id: project.id, tier: raw.tier, slots }, scope: 'project', projectId: project.id, projectName: project.name,
          before: { slots: current },
          diff: [changeItem(`project_slots.${raw.tier}`, current, slots, beforeText, afterText)],
          summary: `调整项目「${project.name}」的「${tierLabel(raw.tier)}」档位槽位`, beforeText, afterText,
        };
      }
      if (raw.dispatch_slots === undefined && raw.dispatch_order === undefined) {
        throw new InputError('要说明 dispatch_slots 或 dispatch_order（或旧版 tier + slots）');
      }
      if (raw.dispatch_slots !== undefined && raw.dispatch_order !== undefined) {
        throw new InputError('dispatch_slots 与 dispatch_order 只能给一个');
      }
      if (raw.dispatch_order !== undefined) {
        const order = raw.dispatch_order === null ? null : orderIn(raw.dispatch_order);
        const current = ctx.ledger.projectDispatchOrder(project.id);
        const beforeText = dispatchOrderText(current, ctx.resolver);
        const afterText = dispatchOrderText(order, ctx.resolver);
        return {
          params: { project_id: project.id, dispatch_order: order }, scope: 'project', projectId: project.id, projectName: project.name,
          before: { order: current },
          diff: [changeItem('dispatch_order', current, order, beforeText, afterText)],
          summary: `调整项目「${project.name}」的派发顺序`, beforeText, afterText,
        };
      }
      const slots = raw.dispatch_slots === null ? null : normalizeDispatchSlotsConfig(raw.dispatch_slots);
      if (raw.dispatch_slots !== null && !slots) throw new InputError('派发槽位格式无效，需提供按档位的 { p1, p2, off } 对象或 null');
      const current = ctx.ledger.projectDispatchSlots(project.id);
      const slotsText = (value: typeof current) => (value ? Object.entries(value).map(([tier, each]) => `${tier}: ${formatSlots(each, ctx.resolver)}`).join(' · ') : '沿用全局');
      return {
        params: { project_id: project.id, dispatch_slots: slots }, scope: 'project', projectId: project.id, projectName: project.name,
        before: { slots: current },
        diff: [changeItem('dispatch_slots', current, slots, slotsText(current), slotsText(slots))],
        summary: `调整项目「${project.name}」的派发槽位`, beforeText: slotsText(current), afterText: slotsText(slots),
      };
    },
    apply(params, ctx, actorCtx) {
      if (params.tier !== undefined) ctx.ledger.setProjectDispatchSlots(params.project_id, { [params.tier as TierId]: params.slots ?? null }, actorCtx);
      else if (params.dispatch_order !== undefined) ctx.ledger.setProjectDispatchOrder(params.project_id, params.dispatch_order, actorCtx);
      else ctx.ledger.setProjectDispatchSlots(params.project_id, params.dispatch_slots, actorCtx);
    },
    revert(params, before, ctx, actorCtx) {
      const held = before as { slots?: unknown; order?: unknown };
      if (params.tier !== undefined) ctx.ledger.setProjectDispatchSlots(params.project_id, { [params.tier as TierId]: (held.slots as TierDispatchSlots | null) ?? null }, actorCtx);
      else if (params.dispatch_order !== undefined) ctx.ledger.setProjectDispatchOrder(params.project_id, (held.order ?? null) as never, actorCtx);
      else ctx.ledger.setProjectDispatchSlots(params.project_id, (held.slots ?? null) as never, actorCtx);
    },
    present(record, resolver) {
      if (record.input.tier === undefined) return {};
      const beforeObj = record.before && typeof record.before === 'object' ? record.before as { slots?: TierDispatchSlots | null } : null;
      return {
        before_text: beforeObj && 'slots' in beforeObj ? projectSlotsText(beforeObj.slots, record.before_text, resolver) : record.before_text,
        after_text: projectSlotsText((record.input.slots as TierDispatchSlots | null) ?? null, record.after_text, resolver),
      };
    },
  };

  const router: ConfigActionSpec<any> = {
    actionId: 'project.router.set', domain: 'project', riskLevel: 'L1', delivery: 'approve_diff', scope: 'project',
    rollbackMode: 'snapshot', allowAgentAutoApply: true, allowLead: false,
    title: '调整项目负责人绑定', summary: '切换本项目的负责人登录账号与算力档位（null 表示沿用全局）', ulidFallback: '已删除账号',
    inputSchema: object({
      project_id: PROJECT_ID_SCHEMA,
      account: { type: 'string', nullable: true, description: '目标负责人账号，null 表示沿用全局' },
      tier: { ...TIER_SCHEMA, nullable: true, description: '负责人算力档位，null 表示用执行器默认' },
      router: {
        type: 'object',
        nullable: true,
        properties: { account: { type: 'string', nullable: true }, tier: { ...TIER_SCHEMA, nullable: true } },
        required: ['account', 'tier'],
        description: '项目页的 router 对象写法',
      },
    }),
    targetKey: (params) => `project:router:${params.project_id}`,
    readCurrent: (ctx, projectId) => {
      const project = projectId ? tryProject(ctx, projectId) : undefined;
      return project ? { account: project.router_account, tier: project.router_tier } : null;
    },
    readState(params, ctx) {
      const project = tryProject(ctx, String(params.project_id ?? ''));
      return project
        ? { ok: true, version: ctx.ledger.dispatchConfigVersion(project.id), before: { account: project.router_account, tier: project.router_tier } }
        : { ok: false };
    },
    isStaleExtra: (params, _before, ctx) => params.account !== null && params.account !== undefined && !routerAccountName(ctx.ledger, ctx.logins, params.account, params.project_id!),
    normalize(raw, callerProjectId, ctx) {
      const project = targetProject(raw, callerProjectId, ctx);
      const nested = raw.router && typeof raw.router === 'object' ? raw.router as { account?: unknown; tier?: unknown } : null;
      const rawAccount = nested ? nested.account : (raw.account === undefined ? null : raw.account);
      const rawTier = nested ? nested.tier : (raw.tier === undefined ? null : raw.tier);
      const account = rawAccount === null || rawAccount === undefined || rawAccount === '' ? null : String(rawAccount).trim();
      const tier = rawTier === null || rawTier === undefined || rawTier === '' ? null : rawTier as TierId;
      validateProjectRouter(ctx.ledger, ctx.logins, project.id, account);
      if (tier !== null && !isTierId(tier)) throw new InputError(`不认识的负责人档位：${String(tier)}`);
      if (account === null && tier !== null) throw new InputError('沿用服务默认负责人时也沿用它的档位');
      const beforeText = formatRouterBinding(project.router_account, project.router_tier as TierId | null, ctx.resolver);
      const afterText = formatRouterBinding(account, tier, ctx.resolver);
      return {
        params: { project_id: project.id, account, tier }, scope: 'project', projectId: project.id, projectName: project.name,
        before: { account: project.router_account, tier: project.router_tier },
        diff: [changeItem('项目负责人绑定', { account: project.router_account, tier: project.router_tier }, { account, tier }, beforeText, afterText)],
        summary: `调整项目「${project.name}」的负责人绑定`, beforeText, afterText,
      };
    },
    present(record, resolver) {
      const beforeObj = record.before && typeof record.before === 'object'
        ? record.before as { account?: string | null; tier?: TierId | null } : null;
      return {
        before_text: beforeObj && 'account' in beforeObj ? projectRouterText(beforeObj.account, beforeObj.tier ?? null, record.before_text, resolver) : record.before_text,
        after_text: projectRouterText((record.input.account as string | null) ?? null, (record.input.tier as TierId | null) ?? null, record.after_text, resolver),
      };
    },
    apply(params, ctx, actorCtx) {
      validateProjectRouter(ctx.ledger, ctx.logins, params.project_id, params.account ?? null);
      ctx.ledger.setProjectRouter(params.project_id, params.account ?? null, params.tier ?? null, actorCtx);
      ctx.onRouterChanged?.();
    },
    revert(params, before, ctx, actorCtx) {
      const held = before as { account?: string | null; tier?: TierId | null };
      validateProjectRouter(ctx.ledger, ctx.logins, params.project_id, held.account ?? null);
      ctx.ledger.setProjectRouter(params.project_id!, held.account ?? null, held.tier ?? null, actorCtx);
      ctx.onRouterChanged?.();
    },
  };

  // L2: permanently forbids `allowAgentAutoApply: true` (enforced both statically and at runtime),
  // and a domain lead may never propose it (`allowLead: false`).
  const machines: ConfigActionSpec<any> = {
    actionId: 'project.machines.update', domain: 'project', riskLevel: 'L2', delivery: 'approve_diff', scope: 'project',
    rollbackMode: 'snapshot', allowAgentAutoApply: false, allowLead: false, transactional: true,
    title: '调整项目机器范围', summary: '整份重写或逐台加入/移出本项目的常驻机器（L2 高敏：始终需要主人显式批准）', ulidFallback: '已删除机器',
    inputSchema: object({
      project_id: PROJECT_ID_SCHEMA,
      machines: MACHINES_SCHEMA,
      action: { type: 'string', enum: ['add', 'remove'], description: '旧版逐台写法：add 加入或 remove 移出' },
      machine_id: described('旧版逐台写法：目标常驻机器'),
      machine_uid: described('旧版逐台写法：可选机器身份 UID（系统自动绑定）'),
    }),
    targetKey: (params) => `project:machines:${params.project_id}`,
    readCurrent: (ctx, projectId) => (projectId && tryProject(ctx, projectId) ? ctx.ledger.projectMachines(projectId) : null),
    readState(params, ctx) {
      const project = tryProject(ctx, String(params.project_id ?? ''));
      if (!project) return { ok: false };
      const before = JSON.parse(project.machines_json) as string[];
      return { ok: true, version: project.machines_json, before: { machines: before } };
    },
    isStaleExtra(params, stateBefore, ctx) {
      if (params.machines !== undefined) return false;
      const machine = ctx.ledger.getMachine(String(params.machine_id ?? ''));
      if (!machine || !machine.nodeId || machine.leftAt || machine.ephemeral || machine.scope || machine.poolId) return true;
      if (params.machine_uid !== undefined && machine.uid !== params.machine_uid) return true;
      return (stateBefore as { machines: string[] }).machines.includes(machine.uid) === (params.action === 'add');
    },
    normalize(raw, callerProjectId, ctx) {
      const project = targetProject(raw, callerProjectId, ctx);
      const current = ctx.ledger.projectMachines(project.id);
      const beforeNames = current.machines.map((machine) => machine.name);
      const display = (names: readonly string[]) => [...names, ...(current.gone > 0 ? [`已注销 ${current.gone} 台`] : [])].join('、') || '不限常驻机器';
      const displayFresh = (names: readonly string[]) => names.join('、') || '不限常驻机器';
      if (raw.machines !== undefined) {
        const refs = [...new Set(stringListOf(raw.machines, '允许的机器'))];
        const machines = refs.map((ref) => permanentMachine(ctx, ref));
        // The params keep what was named, not the resolved uid: `approve` normalizes them again.
        return {
          params: { project_id: project.id, machines: refs }, scope: 'project', projectId: project.id, projectName: project.name,
          before: { machines: JSON.parse(project.machines_json) as string[] },
          diff: [changeItem('项目常驻机器范围', beforeNames, machines.map((machine) => machine.id), display(beforeNames), displayFresh(machines.map((machine) => machine.id)))],
          summary: `整份调整项目「${project.name}」的常驻机器范围`, beforeText: display(beforeNames), afterText: displayFresh(machines.map((machine) => machine.id)),
        };
      }
      if (raw.action !== 'add' && raw.action !== 'remove') throw new InputError('机器变更需要指定 add 或 remove（或直接给 machines 清单）');
      const machine = permanentMachine(ctx, String(raw.machine_id ?? ''));
      if (raw.machine_uid !== undefined && machine.uid !== raw.machine_uid) throw new ConfigConflict();
      if (!ctx.connected(machine.id)) throw new InputError('机器当前未连接');
      const before = JSON.parse(project.machines_json) as string[];
      const adding = raw.action === 'add';
      if (before.includes(machine.uid) === adding) throw new InputError(adding ? '机器已在项目清单中' : '机器不在项目清单中');
      const next = adding ? [...beforeNames, machine.id] : beforeNames.filter((name) => name !== machine.id);
      return {
        params: { project_id: project.id, action: raw.action, machine_id: machine.id, machine_uid: machine.uid },
        scope: 'project', projectId: project.id, projectName: project.name, before: { machines: before },
        diff: [changeItem('项目常驻机器范围', beforeNames, next, display(beforeNames), display(next))],
        summary: `${adding ? '加入' : '移出'}项目「${project.name}」的机器「${machine.id}」`,
        beforeText: display(beforeNames), afterText: display(next),
      };
    },
    apply(params, ctx, actorCtx) {
      if (params.machines !== undefined) {
        // The list is by registration; a name that means another machine by now is refused here.
        ctx.ledger.setProjectMachines(params.project_id, (params.machines as string[]).map((ref) => permanentMachine(ctx, ref).uid), actorCtx);
      } else {
        const current = JSON.parse(ctx.ledger.getProject(params.project_id).machines_json) as string[];
        ctx.ledger.setProjectMachines(params.project_id, params.action === 'add' ? [...current, params.machine_uid] : current.filter((uid) => uid !== params.machine_uid), actorCtx, true);
      }
    },
    revert(params, before, ctx, actorCtx) {
      if (params.machines === undefined && ctx.ledger.getMachine(params.machine_id)?.uid !== params.machine_uid) throw new ConfigConflict();
      ctx.ledger.setProjectMachines(params.project_id, (before as { machines: string[] }).machines, actorCtx, true);
    },
  };

  return [dispatch, router, machines];
}
