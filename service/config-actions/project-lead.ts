import { routerAccountName } from '../router-accounts.ts';
// Wave B2: the Lead half of the project domain. Governance (the grants a domain lead may exercise,
// its own Router account and tier), waking a dormant lead, retiring one and revoking its merge
// right all forward to `service/leads.ts` through the ledger — the same writers the console's
// `POST/PUT /api/projects/:id/leads...` routes call. A retired lead cannot be reactivated by the
// ledger, so retirement and waking are honestly irreversible here instead of a false one-click undo.
import { GRANT_IDS, GRANTS, isGrantId, type GrantId } from '../../shared/grants.ts';
import { isTierId, TIER_IDS, type TierId } from '../../shared/tiers.ts';
import { InputError } from '../errors.ts';
import type { ProjectRow } from '../messages.ts';
import { described, object } from '../tool-schema.ts';
import type { ConfigActionContext, ConfigActionSpec } from './index.ts';
import { changeItem, formatRouterBinding, joined } from './util.ts';

const TIER_SCHEMA = { type: 'string' as const, enum: [...TIER_IDS], description: '算力档位（light / standard）' };
const PROJECT_ID_SCHEMA = described('可选项目编号（只能是当前回合的项目）');
const LEAD_ID_SCHEMA = described('目标分管负责人编号（由 list_leads / get_project 获得）');

const tryProject = (ctx: ConfigActionContext, id: string): ProjectRow | undefined => {
  try { return ctx.ledger.getProject(id); } catch { return undefined; }
};

// A lead is reachable only through its own project, and only the project's own turn may name it.
function targetLead(raw: Record<string, unknown>, callerProjectId: string | null, ctx: ConfigActionContext) {
  const asked = typeof raw.project_id === 'string' && raw.project_id.trim() !== '' ? raw.project_id.trim() : callerProjectId;
  if (!asked) throw new InputError('缺少目标项目编号 project_id');
  if (callerProjectId !== null && asked !== callerProjectId) throw new InputError('不能跨项目修改其他项目的负责人');
  const project = tryProject(ctx, asked);
  if (!project) throw new InputError(`项目不存在：${asked}`);
  const lead = ctx.ledger.findLead(String(raw.lead_id ?? ''));
  if (!lead || lead.project_id !== project.id) throw new InputError(`项目中找不到这个分管负责人：${String(raw.lead_id ?? '')}`);
  return { project, lead };
}

const grantLabels = (grants: readonly GrantId[]): string[] => grants.map((grant) => GRANTS[grant].label);
const leadStateText = (state: string): string =>
  state === 'active' ? '在用' : state === 'dormant' ? '休眠' : '已退役';

export function createLeadActions(): readonly ConfigActionSpec<any>[] {
  const governance: ConfigActionSpec<any> = {
    actionId: 'lead.governance.update', domain: 'project', riskLevel: 'L2', delivery: 'approve_diff', scope: 'project',
    rollbackMode: 'snapshot', allowAgentAutoApply: false, allowLead: false,
    title: '调整分管负责人治理', summary: '改一个分管负责人能用的授权、它自己的负责人账号与算力档位；一键撤销恢复原来的治理', ulidFallback: '已删除负责人',
    inputSchema: object({
      project_id: PROJECT_ID_SCHEMA,
      lead_id: LEAD_ID_SCHEMA,
      grants_override: { type: 'array', nullable: true, items: { type: 'string', enum: [...GRANT_IDS] }, description: '这一分管的授权；null 表示沿用项目默认' },
      router_account: { type: 'string', nullable: true, description: '这一分管的负责人账号；null 表示沿用项目' },
      router_tier: { ...TIER_SCHEMA, nullable: true, description: '这一分管的负责人档位；null 表示沿用项目' },
    }, ['lead_id']),
    targetKey: (params) => `lead:${params.lead_id}`,
    readCurrent: (ctx, projectId) => (projectId ? ctx.ledger.listLeads(projectId) : null),
    readState(params, ctx) {
      const lead = ctx.ledger.findLead(String(params.lead_id ?? ''));
      if (!lead) return { ok: false };
      const before = { grants_override: lead.grants_override, router_account: lead.router_account, router_tier: lead.router_tier };
      return { ok: true, version: JSON.stringify(before), before };
    },
    normalize(raw, callerProjectId, ctx) {
      const { project, lead } = targetLead(raw, callerProjectId, ctx);
      if (raw.grants_override === undefined && raw.router_account === undefined && raw.router_tier === undefined) {
        throw new InputError('要说明 grants_override、router_account 或 router_tier 之一');
      }
      const grants = raw.grants_override === undefined
        ? undefined
        : raw.grants_override === null ? null : (raw.grants_override as unknown[]).map((id) => {
          if (!isGrantId(id)) throw new InputError(`不认识的授权：${String(id)}`);
          return id;
        });
      const account = raw.router_account === undefined
        ? undefined
        : raw.router_account === null || raw.router_account === '' ? null : String(raw.router_account).trim();
      if (account !== undefined && account !== null && !routerAccountName(ctx.ledger, ctx.logins, account, project.id)) throw new InputError(`找不到负责人账号：${account}`);
      const tier = raw.router_tier === undefined ? undefined : raw.router_tier === null || raw.router_tier === '' ? null : raw.router_tier as TierId;
      if (tier !== undefined && tier !== null && !isTierId(tier)) throw new InputError(`不认识的负责人档位：${String(tier)}`);
      const before = { grants_override: lead.grants_override, router_account: lead.router_account, router_tier: lead.router_tier };
      const diff = [
        ...(grants === undefined ? [] : [changeItem(
          '负责人授权',
          joined(grantLabels(before.grants_override ?? []), '沿用项目'),
          joined(grantLabels(grants ?? []), '沿用项目'),
          joined(grantLabels(before.grants_override ?? []), '沿用项目'),
          joined(grantLabels(grants ?? []), '沿用项目'),
        )]),
        ...(account === undefined ? [] : [changeItem(
          '负责人账号',
          before.router_account,
          account,
          formatRouterBinding(before.router_account, before.router_tier as TierId | null, ctx.resolver),
          formatRouterBinding(account, (tier === undefined ? before.router_tier : tier) as TierId | null, ctx.resolver),
        )]),
        ...(tier === undefined ? [] : [changeItem(
          '负责人档位',
          before.router_tier,
          tier,
          formatRouterBinding(account === undefined ? before.router_account : account, before.router_tier as TierId | null, ctx.resolver),
          formatRouterBinding(account === undefined ? before.router_account : account, tier, ctx.resolver),
        )]),
      ];
      return {
        params: {
          project_id: project.id, lead_id: lead.id,
          ...(grants === undefined ? {} : { grants_override: grants }),
          ...(account === undefined ? {} : { router_account: account }),
          ...(tier === undefined ? {} : { router_tier: tier }),
        },
        scope: 'project', projectId: project.id, projectName: project.name,
        before, diff,
        summary: `调整分管负责人「${lead.name}」的治理`,
        beforeText: diff.map((item) => item.before_text ?? '').join('；'),
        afterText: diff.map((item) => item.after_text ?? '').join('；'),
      };
    },
    apply(params, ctx, actorCtx) {
      ctx.ledger.updateLead(params.lead_id, {
        ...(params.grants_override === undefined ? {} : { grants_override: params.grants_override }),
        ...(params.router_account === undefined ? {} : { router_account: params.router_account }),
        ...(params.router_tier === undefined ? {} : { router_tier: params.router_tier }),
      }, actorCtx);
      ctx.onRouterChanged?.();
    },
    revert(params, before, ctx, actorCtx) {
      const held = before as { grants_override: string[] | null; router_account: string | null; router_tier: string | null };
      ctx.ledger.updateLead(params.lead_id, {
        grants_override: held.grants_override, router_account: held.router_account, router_tier: held.router_tier,
      }, actorCtx);
      ctx.onRouterChanged?.();
    },
  };

  const activate: ConfigActionSpec<{ project_id?: string; lead_id: string }> = {
    actionId: 'lead.activate', domain: 'project', riskLevel: 'L0', delivery: 'direct', scope: 'project',
    rollbackMode: 'none', allowAgentAutoApply: true, allowLead: false,
    title: '唤醒分管负责人', summary: '把一个休眠中的分管负责人叫醒；唤醒是单向的，账本没有把负责人放回休眠的办法', ulidFallback: '已删除负责人',
    inputSchema: object({ project_id: PROJECT_ID_SCHEMA, lead_id: LEAD_ID_SCHEMA }, ['lead_id']),
    targetKey: (params) => `lead:${params.lead_id}`,
    readCurrent: (ctx, projectId) => (projectId ? ctx.ledger.listLeads(projectId) : null),
    readState(params, ctx) {
      const lead = ctx.ledger.findLead(String(params.lead_id ?? ''));
      return lead ? { ok: true, version: lead.state, before: { state: lead.state } } : { ok: false };
    },
    normalize(raw, callerProjectId, ctx) {
      const { project, lead } = targetLead(raw, callerProjectId, ctx);
      if (lead.state === 'retired') throw new InputError(`分管负责人「${lead.name}」已退役，不能再唤醒`);
      return {
        params: { project_id: project.id, lead_id: lead.id }, scope: 'project', projectId: project.id, projectName: project.name,
        before: { state: lead.state },
        diff: [changeItem('负责人状态', lead.state, 'active', leadStateText(lead.state), leadStateText('active'))],
        summary: `唤醒分管负责人「${lead.name}」`, beforeText: leadStateText(lead.state), afterText: leadStateText('active'),
      };
    },
    apply: (params, ctx, actorCtx) => { ctx.ledger.activateLead(params.lead_id, actorCtx); ctx.onRouterChanged?.(); },
  };

  const retire: ConfigActionSpec<{ project_id?: string; lead_id: string; reason?: string; migrate_to_lead_id?: string; migrate_to_project?: boolean }> = {
    actionId: 'lead.retire', domain: 'project', riskLevel: 'L2', delivery: 'approve_diff', scope: 'project',
    rollbackMode: 'none', allowAgentAutoApply: false, allowLead: false,
    title: '退役分管负责人', summary: '让一个分管负责人退役，它的任务与消息可迁给另一个分管或回到项目；退役不可撤销', ulidFallback: '已删除负责人',
    inputSchema: object({
      project_id: PROJECT_ID_SCHEMA,
      lead_id: LEAD_ID_SCHEMA,
      reason: described('可选：退役原因'),
      migrate_to_lead_id: described('可选：把它的任务迁给哪个分管负责人'),
      migrate_to_project: { type: 'boolean', description: '可选：把它的任务迁回项目负责人' },
    }, ['lead_id']),
    targetKey: (params) => `lead:${params.lead_id}`,
    readCurrent: (ctx, projectId) => (projectId ? ctx.ledger.listLeads(projectId) : null),
    readState(params, ctx) {
      const lead = ctx.ledger.findLead(String(params.lead_id ?? ''));
      return lead ? { ok: true, version: `${lead.state}:${lead.retired_at ?? ''}`, before: { state: lead.state } } : { ok: false };
    },
    normalize(raw, callerProjectId, ctx) {
      const { project, lead } = targetLead(raw, callerProjectId, ctx);
      if (lead.state === 'retired') throw new InputError(`分管负责人「${lead.name}」已经退役`);
      if (raw.migrate_to_lead_id !== undefined && raw.migrate_to_project === true) {
        throw new InputError('迁移目标只能选一个：另一个分管，或回到项目');
      }
      const target = raw.migrate_to_lead_id === undefined ? undefined : String(raw.migrate_to_lead_id);
      const where = raw.migrate_to_project === true ? '迁回项目负责人' : target ? `迁给分管「${ctx.ledger.findLead(target)?.name ?? '已删除负责人'}」` : '不迁移';
      const afterText = `已退役（${where}）`;
      return {
        params: {
          project_id: project.id, lead_id: lead.id,
          ...(typeof raw.reason === 'string' && raw.reason.trim() !== '' ? { reason: raw.reason.trim() } : {}),
          ...(target === undefined ? {} : { migrate_to_lead_id: target }),
          ...(raw.migrate_to_project === true ? { migrate_to_project: true } : {}),
        },
        scope: 'project', projectId: project.id, projectName: project.name,
        before: { state: lead.state },
        diff: [changeItem('负责人状态', lead.state, 'retired', leadStateText(lead.state), afterText)],
        summary: `退役分管负责人「${lead.name}」`, beforeText: leadStateText(lead.state), afterText,
      };
    },
    apply(params, ctx, actorCtx) {
      ctx.ledger.retireLead(params.lead_id, {
        ...(params.reason === undefined ? {} : { reason: params.reason }),
        ...(params.migrate_to_lead_id === undefined ? {} : { migrateToLeadId: params.migrate_to_lead_id }),
        ...(params.migrate_to_project === true ? { migrateToProject: true } : {}),
      }, actorCtx);
      ctx.onRouterChanged?.();
    },
  };

  const revokeMerge: ConfigActionSpec<{ project_id?: string; lead_id: string }> = {
    actionId: 'lead.revoke_merge', domain: 'project', riskLevel: 'L2', delivery: 'approve_diff', scope: 'project',
    rollbackMode: 'none', allowAgentAutoApply: false, allowLead: false,
    title: '撤回并归并分管负责人', summary: '主人单方面撤回一个分管负责人：它的任务与消息并回项目，不可撤销', ulidFallback: '已删除负责人',
    inputSchema: object({ project_id: PROJECT_ID_SCHEMA, lead_id: LEAD_ID_SCHEMA }, ['lead_id']),
    targetKey: (params) => `lead:${params.lead_id}`,
    readCurrent: (ctx, projectId) => (projectId ? ctx.ledger.listLeads(projectId) : null),
    readState(params, ctx) {
      const lead = ctx.ledger.findLead(String(params.lead_id ?? ''));
      return lead ? { ok: true, version: `${lead.state}:${lead.retired_at ?? ''}`, before: { state: lead.state } } : { ok: false };
    },
    normalize(raw, callerProjectId, ctx) {
      const { project, lead } = targetLead(raw, callerProjectId, ctx);
      if (lead.state === 'retired') throw new InputError(`分管负责人「${lead.name}」已经退役`);
      return {
        params: { project_id: project.id, lead_id: lead.id }, scope: 'project', projectId: project.id, projectName: project.name,
        before: { state: lead.state },
        diff: [changeItem('负责人状态', lead.state, 'retired', leadStateText(lead.state), '已撤回并归并')],
        summary: `撤回并归并分管负责人「${lead.name}」`, beforeText: leadStateText(lead.state), afterText: '已撤回并归并',
      };
    },
    apply: (params, ctx, actorCtx) => { ctx.ledger.revokeLeadAndMerge(params.lead_id, actorCtx); ctx.onRouterChanged?.(); },
  };

  return [governance, activate, retire, revokeMerge];
}
