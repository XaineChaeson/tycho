// Backward-compatible facade over `service/config-registry.ts` for v1.3.1 callers,
// existing unit tests (`tests/config-proposals.test.ts`), and E2E staging scripts.
import {
  ACTION_CARD_KINDS,
  CONFIG_PROPOSAL_STATUSES,
  LEGACY6_KIND_TO_ACTION_ID,
  isLegacy6Kind,
  type ConfigProposalRecord,
  type ConfigProposalStatus,
} from '../shared/config-parity.ts';
import type { TierDispatchSlots } from '../shared/dispatch-slots.ts';
import { TIER_IDS, type TierId } from '../shared/tiers.ts';
import type { ActionCards } from './action-cards.ts';
import {
  AGENT_TUNABLE_SETTINGS,
  ProposalConfigConflict,
  type AgentTunableSettingKey,
} from './config-actions/index.ts';
import {
  createConfigRegistry,
  type ConfigRegistry,
  type ConfigRegistryOptions,
} from './config-registry.ts';
import { InputError } from './errors.ts';
import type { Ctx, Ledger } from './ledger.ts';
import { described, json, object, openObject, STRING, type Args, type Schema } from './tool-schema.ts';

export { AGENT_TUNABLE_SETTINGS, ProposalConfigConflict, type AgentTunableSettingKey };
export type { ConfigProposalRecord, ConfigProposalStatus };
// The 17 zero-secret action cards' real backends, handed to `service/action-cards.ts` by
// `service/main.ts` through this one facade (Wave B3).
export { createCardHandlers, type CardServices, type CardSubmitOutcome } from './config-actions/cards.ts';

export type ConfigProposalChange =
  | { kind: 'global_setting'; key: AgentTunableSettingKey; value: number | string | boolean }
  | { kind: 'global_dispatch_slots'; tier: TierId; slots: TierDispatchSlots }
  | { kind: 'project_dispatch_slots'; project_id: string; tier: TierId; slots: TierDispatchSlots | null }
  | { kind: 'project_router'; project_id: string; account: string | null; tier: TierId | null }
  | { kind: 'project_machines'; project_id: string; action: 'add' | 'remove'; machine_id: string; machine_uid?: string }
  | { kind: 'login_max_runs'; login_id: string; max_runs: number | null };

export function proposalChangeFromArgs(args: Record<string, unknown>, projectId: string): ConfigProposalChange {
  const kind = String(args.kind);
  if (kind === 'global_setting') {
    return { kind: 'global_setting', key: String(args.key ?? '') as never, value: args.value as never };
  }
  if (kind === 'global_dispatch_slots') {
    return { kind: 'global_dispatch_slots', tier: String(args.tier ?? '') as never, slots: args.slots as never };
  }
  if (kind === 'project_dispatch_slots') {
    return { kind: 'project_dispatch_slots', project_id: projectId, tier: String(args.tier ?? '') as never, slots: (args.slots ?? null) as never };
  }
  if (kind === 'project_machines') {
    if (args.action !== 'add' && args.action !== 'remove') throw new InputError('机器变更需要指定 add 或 remove');
    return { kind, project_id: projectId, machine_id: String(args.machine_id ?? ''), action: args.action };
  }
  if (kind === 'project_router') {
    return {
      kind: 'project_router',
      project_id: projectId,
      account: args.account === undefined ? null : (args.account as string | null),
      tier: args.tier === undefined ? null : (args.tier as never),
    };
  }
  if (kind === 'login_max_runs') {
    return {
      kind: 'login_max_runs',
      login_id: String(args.login_id ?? ''),
      max_runs: args.max_runs === undefined ? null : (args.max_runs as number | null),
    };
  }
  throw new InputError(`不支持的配置变更类型：${kind}`);
}

export type ConfigProposalsOptions = ConfigRegistryOptions;

export function createConfigProposals(options: ConfigProposalsOptions) {
  const registry: ConfigRegistry = createConfigRegistry(options);
  return {
    catalog: registry.catalog,
    inspectAction: registry.inspectAction,
    list: registry.list,
    proposeAction: registry.propose,
    propose(input: {
      projectId: string | null;
      actor: string;
      reason: string;
      change: ConfigProposalChange;
      origin?: 'owner' | 'internal' | 'external';
      leadId?: string | null;
      segmentId?: string | null;
      messageId?: string | null;
      toolCallId?: string | null;
      idempotencyKey?: string | null;
    }) {
      if (!input.change || typeof input.change !== 'object') throw new InputError('缺少配置变更内容 change');
      const { kind, ...params } = input.change as Record<string, unknown>;
      if (!isLegacy6Kind(kind)) throw new InputError(`不支持的配置变更类型：${String(kind)}`);
      return registry.propose({
        actionId: LEGACY6_KIND_TO_ACTION_ID[kind],
        params,
        projectId: input.projectId,
        actor: input.actor,
        reason: input.reason,
        origin: input.origin,
        leadId: input.leadId,
        segmentId: input.segmentId,
        messageId: input.messageId,
        toolCallId: input.toolCallId,
        idempotencyKey: input.idempotencyKey,
      });
    },
    approve: (id: string, ctx: Ctx, note?: string): ConfigProposalRecord => registry.approve(id, ctx, note),
    reject: (id: string, ctx: Ctx, note?: string): ConfigProposalRecord => registry.reject(id, ctx, note),
    revert: (id: string, ctx: Ctx): ConfigProposalRecord => registry.revert(id, ctx),
  };
}

export type ConfigProposals = ReturnType<typeof createConfigProposals>;

export interface ConfigParityToolScope {
  projectId: string;
  leadId?: string | null;
  origin?: string;
}

export interface ConfigParityToolDef {
  name: string;
  description: string;
  inputSchema: Schema;
  run(args: Args, ctx: Ctx, here: ConfigParityToolScope): string;
}

// Builds the 4 unified config-parity MCP tools (`list_config_actions`, `propose_config_change`,
// `request_action_card`, `list_config_proposals`) shared by Project Routers & Domain Leads.
export function buildConfigParityTools(deps: {
  ledger: Pick<Ledger, 'getMessage'>;
  configProposals?: ConfigProposals;
  actionCards?: ActionCards;
}): ConfigParityToolDef[] {
  const { ledger, configProposals, actionCards } = deps;
  const segmentOf = (ctx: Ctx): string | null => {
    if (!ctx.messageId) return null;
    try { return ledger.getMessage(ctx.messageId).segment_id ?? null; } catch { return null; }
  };
  const originOf = (here: ConfigParityToolScope): 'owner' | 'internal' | 'external' =>
    (here.origin === 'external' ? 'external' : (here.origin === 'owner' ? 'owner' : 'internal'));

  return [
    {
      name: 'list_config_actions',
      description: '查询统一配置注册表的可执行动作目录。不传 action_id 返回紧凑目录（每个动作只有编号、档位、作用域、生效方式与标题，不含说明与参数）；传 action_id 返回单项精确 input_schema、当前脱敏配置值与说明。',
      inputSchema: object({
        action_id: described('可选：配置动作编号，留空返回紧凑目录摘要'),
      }),
      run(args, _ctx, here) {
        if (!configProposals) throw new InputError('配置注册表服务未启用');
        const actionId = typeof args.action_id === 'string' && args.action_id.trim() !== '' ? args.action_id.trim() : null;
        if (actionId) return json(configProposals.inspectAction(actionId, here.projectId));
        return json({ actions: configProposals.catalog() });
      },
    },
    {
      name: 'propose_config_change',
      description: '通过统一配置注册表提出项目级或全局级非密文配置变更（传 action_id + params + reason + 可选 idempotency_key；过渡期兼容旧 kind 别名）。默认生成待审批提案卡；若已开启自动应用且为非 L2 动作则立即生效并支持一键回滚；L2 与 project.machines 始终需主人批准。严禁传入任何密钥或凭据。',
      inputSchema: object({
        reason: described('调整原因（清晰说明业务背景与影响，禁止包含任何密钥）'),
        action_id: described('配置动作编号（由 list_config_actions 查询，如 setting.update、dispatch.slots.global、project.machines.update）'),
        params: openObject('动作参数对象（由目标动作的 input_schema 严格二次校验，禁止多余字段与密钥）'),
        idempotency_key: described('可选幂等键，重复提交直接返回已有提案'),
        kind: { type: 'string', enum: ['global_setting', 'global_dispatch_slots', 'project_dispatch_slots', 'project_router', 'project_machines', 'login_max_runs'], description: '旧版配置变更类型别名（Wave A 过渡兼容，推荐改用 action_id + params）' },
        key: described('兼容旧 kind=global_setting 的白名单设置键名'),
        value: described('兼容旧 kind=global_setting 的目标值'),
        tier: { type: 'string', enum: [...TIER_IDS], nullable: true, description: '兼容旧槽位/负责人变更的档位' },
        slots: { type: 'object', nullable: true, properties: { p1: { type: 'array', items: STRING }, p2: { type: 'array', items: STRING }, off: { type: 'array', items: STRING } }, description: '兼容旧槽位对象 { p1, p2, off } 或 null' },
        account: { type: 'string', nullable: true, description: '兼容旧 kind=project_router 的负责人账号 ID' },
        machine_id: described('兼容旧 kind=project_machines 的在线常驻机器名'),
        action: { type: 'string', enum: ['add', 'remove'], description: '兼容旧 kind=project_machines 的 add 或 remove' },
        login_id: described('兼容旧 kind=login_max_runs 的目标登录 ID'),
        max_runs: { type: 'integer', nullable: true, description: '兼容旧 kind=login_max_runs 的最大并行会话数（1..64）或 null' },
      }, ['reason']),
      run(args, ctx, here) {
        if (!configProposals) throw new InputError('配置调优服务未启用');
        const actor = ctx.actor || `router:${here.projectId}`;
        const origin = originOf(here);
        const segmentId = segmentOf(ctx);
        const idempotencyKey = typeof args.idempotency_key === 'string' ? args.idempotency_key : null;
        let result: ReturnType<ConfigProposals['propose']>;
        if (typeof args.action_id === 'string' && args.action_id.trim() !== '') {
          if (!args.params || typeof args.params !== 'object' || Array.isArray(args.params)) {
            throw new InputError('使用 action_id 时必须提供 params 对象');
          }
          result = configProposals.proposeAction({
            actionId: args.action_id.trim(),
            params: args.params as Record<string, unknown>,
            projectId: here.projectId,
            leadId: here.leadId ?? null,
            segmentId,
            messageId: ctx.messageId ?? null,
            toolCallId: ctx.toolCallId ?? null,
            actor,
            origin,
            reason: String(args.reason ?? ''),
            idempotencyKey,
          });
        } else if (typeof args.kind === 'string') {
          const change = proposalChangeFromArgs(args, here.projectId);
          result = configProposals.propose({
            projectId: here.projectId,
            leadId: here.leadId ?? null,
            segmentId,
            messageId: ctx.messageId ?? null,
            toolCallId: ctx.toolCallId ?? null,
            actor,
            origin,
            reason: String(args.reason ?? ''),
            change,
            idempotencyKey,
          });
        } else {
          throw new InputError('请提供 action_id 与 params（或旧版 kind 参数）');
        }
        return json({
          id: result.proposal.id,
          action_id: result.proposal.action_id,
          domain: result.proposal.domain,
          risk_level: result.proposal.risk_level,
          delivery: result.proposal.delivery,
          status: result.proposal.status,
          auto_applied: result.auto_applied,
          deduped: result.deduped,
          summary: result.proposal.summary,
          before: result.proposal.before_text,
          after: result.proposal.after_text,
          diff: result.proposal.diff,
          requires_restart: result.proposal.requires_restart,
        });
      },
    },
    {
      name: 'request_action_card',
      description: '发起一张零密钥安全卡，引导主人在已登录控制台亲手完成 OAuth 授权、API Key/密钥录入、设备放行、口令/会话管理或高危删除。工具绝不接收或返回任何密钥与一次性票据。',
      inputSchema: object({
        card_kind: { type: 'string', enum: [...ACTION_CARD_KINDS], description: '安全卡类型（17 类高敏/密钥/授权动作之一）' },
        reason: described('说明为什么需要主人在安全卡完成该操作（严禁包含任何密钥原文）'),
        title: described('可选：卡片展示标题'),
        target: openObject('可选：非密文目标定位参数对象（如 { account_id, machine_id, pool_id, executor }）。新建账号卡只传 executor。复用网关传 { executor: "dsh", source_account: 本项目 list_logins 中已核对的托管账号名称 }。禁止传地址、线路内容或密钥，来源不明先问主人'),
      }, ['card_kind', 'reason']),
      run(args, ctx, here) {
        if (!actionCards) throw new InputError('安全卡服务未启用');
        const created = actionCards.request({
          cardKind: String(args.card_kind ?? ''),
          reason: String(args.reason ?? ''),
          ...(typeof args.title === 'string' ? { title: args.title } : {}),
          ...(args.target !== undefined ? { target: args.target as Record<string, unknown> } : {}),
          projectId: here.projectId,
          leadId: here.leadId ?? null,
          segmentId: segmentOf(ctx),
          messageId: ctx.messageId ?? null,
          toolCallId: ctx.toolCallId ?? null,
          actor: ctx.actor || `router:${here.projectId}`,
          origin: originOf(here),
        });
        return json(created);
      },
    },
    {
      name: 'list_config_proposals',
      description: '查看当前待审批及近期已处理/自动生效的配置提案与安全卡脱敏状态，避免重复提交。',
      inputSchema: object({
        status: { type: 'string', enum: [...CONFIG_PROPOSAL_STATUSES], description: '可选提案状态过滤' },
      }),
      run(args, _ctx, here) {
        const items = configProposals?.list({
          projectId: here.projectId,
          ...(typeof args.status === 'string' ? { status: args.status as ConfigProposalStatus } : {}),
        }) ?? [];
        const cards = actionCards?.list({ projectId: here.projectId, limit: 20 }) ?? [];
        return json({
          proposals: items.slice(0, 20).map((p) => ({
            id: p.id,
            created_at: p.created_at,
            action_id: p.action_id,
            domain: p.domain,
            risk_level: p.risk_level,
            delivery: p.delivery,
            scope: p.scope,
            status: p.status,
            summary: p.summary,
            before: p.before_text,
            after: p.after_text,
            reason: p.reason,
            requires_restart: p.requires_restart,
            decided_at: p.decided_at,
          })),
          action_cards: cards.map((c) => ({
            card_id: c.id,
            created_at: c.created_at,
            expires_at: c.expires_at,
            card_kind: c.card_kind,
            scope: c.scope,
            status: c.status,
            title: c.title,
            reason: c.reason,
            completed_at: c.completed_at,
            receipt_summary: c.receipt_summary,
          })),
        });
      },
    },
  ];
}
