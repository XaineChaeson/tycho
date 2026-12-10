// Wave B4: where an orchestrating agent runs and what the owner let it do there.
//
// One action covers the Project Router (`lead_id` absent) and a Domain Lead (`lead_id` given),
// because both carry the same four columns and the same legal values (service/agent-placement.ts).
// Handing out the owner's `controller` grant escalates the proposal itself to L2 here: the registry
// reads `normalized.riskLevel`, so a controller change is always `approve_diff` and never
// auto-applied, whatever the agent's tunable setting says.
import { InputError } from '../errors.ts';
import type { ProjectRow } from '../messages.ts';
import { described, object } from '../tool-schema.ts';
import {
  normalizeLocalAccess, normalizeOfflinePolicy, normalizePlacementMode, normalizeStringList,
  placementOf, requirePlacementMachines,
} from '../agent-placement.ts';
import type { ConfigActionContext, ConfigActionSpec } from './index.ts';
import { changeItem, joined, permanentMachine } from './util.ts';

const PROJECT_ID_SCHEMA = described('可选项目编号（只能是当前回合的项目）');
const LEAD_ID_SCHEMA = described('可选分管负责人编号（由 list_leads / get_project 获得）；不带就是项目总控自己的运行位置');

const MODE_TEXT = (mode: string): string => (mode === 'machine' ? '指定机器' : '主机常驻');
const POLICY_TEXT = (policy: string): string => (policy === 'fallback_host' ? '机器离线时切回主机' : '机器离线时排队等待');
const ACCESS_TEXT = (access: string): string =>
  access === 'controller' ? '可直接在本机修改文件与执行命令（主人授权）' : '只读编排（改代码改机器统一派发）';

// A candidate machine as a page names it: its own readable name when it has one, and never a bare
// 26-char registration id (service/config-actions/index.ts `resolveText`).
const machinesText = (refs: readonly string[], ctx: ConfigActionContext): string =>
  joined(refs.map((ref) => ctx.resolver.resolveText(ref, '已删除机器')), '（无候选机器）');

function targetOf(raw: Record<string, unknown>, callerProjectId: string | null, ctx: ConfigActionContext): {
  project: ProjectRow;
  leadId: string | null;
  leadName: string | null;
} {
  const asked = typeof raw.project_id === 'string' && raw.project_id.trim() !== '' ? raw.project_id.trim() : callerProjectId;
  if (!asked) throw new InputError('缺少目标项目编号 project_id');
  if (callerProjectId !== null && asked !== callerProjectId) throw new InputError('不能跨项目修改其他项目负责人的运行位置');
  let project: ProjectRow | undefined;
  try { project = ctx.ledger.getProject(asked); } catch { project = undefined; }
  if (!project) throw new InputError(`项目不存在：${asked}`);
  if (raw.lead_id === undefined || raw.lead_id === null || raw.lead_id === '') {
    return { project, leadId: null, leadName: null };
  }
  const lead = ctx.ledger.findLead(String(raw.lead_id));
  if (!lead || lead.project_id !== project.id) throw new InputError(`项目中找不到这个分管负责人：${String(raw.lead_id)}`);
  return { project, leadId: lead.id, leadName: lead.name };
}

export function createAgentPlacementActions(): readonly ConfigActionSpec<any>[] {
  const placement: ConfigActionSpec<any> = {
    actionId: 'agent.placement.set',
    domain: 'project',
    // L1 by default; `normalize` raises a `controller` grant to L2 with `approve_diff`.
    riskLevel: 'L1',
    delivery: 'approve_diff',
    scope: 'project',
    rollbackMode: 'snapshot',
    allowAgentAutoApply: true,
    allowLead: false,
    title: '调整负责人运行位置与本机执行权',
    summary: '把项目总控或某个分管负责人放到主机或指定机器上运行，并决定它只能只读编排还是可以直接在本机改文件跑命令；开启本机执行权始终需要主人批准',
    ulidFallback: '已删除负责人',
    inputSchema: object({
      project_id: PROJECT_ID_SCHEMA,
      lead_id: LEAD_ID_SCHEMA,
      placement_mode: { type: 'string', enum: ['host', 'machine'], description: '运行位置：host（主机常驻）或 machine（指定内网机器）' },
      placement_machines: { type: 'array', items: described('候选机器（machine.uid）'), description: 'placement_mode=machine 时的候选机器，按优先级排序' },
      offline_policy: { type: 'string', enum: ['queue', 'fallback_host'], description: '候选机器全部离线时：queue 排队等待（默认）或 fallback_host 切回主机' },
      local_access: { type: 'string', enum: ['readonly', 'controller'], description: '本机执行权：readonly 只读编排（默认）或 controller 可直接在本机改文件跑命令（需主人批准）' },
    }),
    targetKey: (params: any) => `agent:placement:${params.lead_id ?? params.project_id}`,
    readCurrent: (ctx, projectId) => (projectId ? ctx.ledger.agentPlacement(projectId, null) : null),
    readState(params: any, ctx) {
      // A scope that is gone reads as "cannot tell", which the registry treats as stale rather
      // than as a proposal to keep offering.
      try {
        const held = ctx.ledger.agentPlacement(String(params.project_id ?? ''), params.lead_id ?? null);
        return { ok: true, version: JSON.stringify(held), before: held };
      } catch {
        return { ok: false as const };
      }
    },
    normalize(raw, callerProjectId, ctx) {
      const { project, leadId, leadName } = targetOf(raw, callerProjectId, ctx);
      if (raw.placement_mode === undefined && raw.placement_machines === undefined
        && raw.offline_policy === undefined && raw.local_access === undefined) {
        throw new InputError('要说明 placement_mode、placement_machines、offline_policy 或 local_access 之一');
      }
      const before = ctx.ledger.agentPlacement(project.id, leadId);
      const placementMode = raw.placement_mode === undefined
        ? before.placement_mode
        : normalizePlacementMode(raw.placement_mode);
      const placementMachines = raw.placement_machines === undefined
        ? before.placement_machines
        : normalizeStringList(raw.placement_machines, '候选运行机器');
      requirePlacementMachines(placementMode, placementMachines);
      const offlinePolicy = raw.offline_policy === undefined
        ? before.offline_policy
        : normalizeOfflinePolicy(raw.offline_policy);
      const localAccess = raw.local_access === undefined
        ? before.local_access
        : normalizeLocalAccess(raw.local_access);
      // What a candidate machine is named in the diff, and the one validation the writer repeats:
      // a pool member or a temporary node is not a place an orchestrator is put.
      if (raw.placement_machines !== undefined) {
        for (const ref of placementMachines) permanentMachine(ctx, ref);
      }
      const who = leadName === null ? `项目「${project.name}」的总控` : `分管负责人「${leadName}」`;
      const accessChanged = localAccess !== before.local_access;
      const diff = [
        ...(placementMode === before.placement_mode ? [] : [changeItem(
          '运行位置', before.placement_mode, placementMode,
          MODE_TEXT(before.placement_mode), MODE_TEXT(placementMode),
        )]),
        ...(JSON.stringify(placementMachines) === JSON.stringify(before.placement_machines) ? [] : [changeItem(
          '候选机器', before.placement_machines, placementMachines,
          machinesText(before.placement_machines, ctx), machinesText(placementMachines, ctx),
        )]),
        ...(offlinePolicy === before.offline_policy ? [] : [changeItem(
          '离线策略', before.offline_policy, offlinePolicy,
          POLICY_TEXT(before.offline_policy), POLICY_TEXT(offlinePolicy),
        )]),
        ...(accessChanged ? [changeItem(
          '本机执行权', before.local_access, localAccess,
          ACCESS_TEXT(before.local_access), ACCESS_TEXT(localAccess),
        )] : []),
      ];
      return {
        params: {
          project_id: project.id,
          ...(leadId === null ? {} : { lead_id: leadId }),
          placement_mode: placementMode,
          placement_machines: placementMachines,
          offline_policy: offlinePolicy,
          local_access: localAccess,
        },
        scope: 'project', projectId: project.id, projectName: project.name,
        before,
        diff,
        summary: `调整${who}的运行位置与本机执行权`,
        beforeText: diff.map((item) => item.before_text ?? '').join('；'),
        afterText: diff.map((item) => item.after_text ?? '').join('；'),
        // The owner's controller grant is a security boundary: it never rides the ordinary L1
        // path, and `approve_diff` means the Host waits for the owner's own approval.
        ...(localAccess === 'controller' && accessChanged
          ? { riskLevel: 'L2' as const, delivery: 'approve_diff' as const, allowAgentAutoApply: false }
          : {}),
      };
    },
    apply(params, ctx, actorCtx) {
      const patch = {
        placement_mode: params.placement_mode,
        placement_machines: params.placement_machines,
        offline_policy: params.offline_policy,
        local_access: params.local_access,
      };
      if (params.lead_id === undefined) {
        ctx.ledger.setProjectPlacement(params.project_id, patch, actorCtx);
        return;
      }
      ctx.ledger.updateLead(params.lead_id, patch, actorCtx);
      ctx.onRouterChanged?.();
    },
    revert(params, before, ctx, actorCtx) {
      const held = placementOf(before as Parameters<typeof placementOf>[0]);
      const patch = {
        placement_mode: held.placement_mode,
        placement_machines: held.placement_machines,
        offline_policy: held.offline_policy,
        local_access: held.local_access,
      };
      if (params.lead_id === undefined) {
        ctx.ledger.setProjectPlacement(params.project_id, patch, actorCtx);
        return;
      }
      ctx.ledger.updateLead(params.lead_id, patch, actorCtx);
      ctx.onRouterChanged?.();
    },
  };

  return [placement];
}
