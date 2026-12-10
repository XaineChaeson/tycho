// Wave B3: the login, dispatch and read-only probe actions of the accounts domain — plus the last
// two legacy operational actions, which moved here from `service/config-actions/legacy6.ts` under
// their Wave B3 ids (`dispatch.slots.global`, `login.max_runs.set`); `LEGACY6_KIND_TO_ACTION_ID`
// and `CONFIG_ACTION_ID_ALIASES` still resolve a stored row or an old `kind` to them.
// The account / machine-login writes (whose risk moves with the payload) live in
// `compute-accounts.ts`, the pools in `compute-pools.ts`, the machines in `compute-machines.ts`.
import { normalizeTierSlots, type TierDispatchSlots } from '../../shared/dispatch-slots.ts';
import { isTierId, tierLabel, TIER_IDS, type TierId } from '../../shared/tiers.ts';
import { InputError } from '../errors.ts';
import { described, object, STRING, type Schema } from '../tool-schema.ts';
import type { ConfigActionContext, ConfigActionSpec } from './index.ts';
import { accountsOf, accountOf, changeItem, credentialRefusal, fire, formatSlots, globalScope, modelsOf, onOff, quotaOf, runnerOf, versionOf } from './util.ts';

const POLICY_FIELDS = ['independent_review', 'review_focus', 'owner_accept_required'] as const;

const TIER_SCHEMA: Schema = { type: 'string', enum: [...TIER_IDS], description: '算力档位（light / standard）' };
const SLOTS_SCHEMA: Schema = {
  type: 'object',
  properties: { p1: { type: 'array', items: STRING }, p2: { type: 'array', items: STRING }, off: { type: 'array', items: STRING } },
  required: ['p1', 'p2', 'off'],
  additionalProperties: false,
  description: '派发槽位对象 { p1, p2, off }',
};

function aliasBefore(ctx: ConfigActionContext, target: string): { is_account: boolean; name: string | null } {
  const account = ctx.ledger.getAccount(target);
  const aliases = typeof ctx.ledger.loginAliases === 'function' ? ctx.ledger.loginAliases() : {};
  return { is_account: Boolean(account), name: account ? account.name : (aliases[target] ?? null) };
}

function createLoginAlias(): ConfigActionSpec<any> {
  return {
    actionId: 'login.alias.set', domain: 'account', riskLevel: 'L0', delivery: 'direct', scope: 'global',
    rollbackMode: 'snapshot', allowAgentAutoApply: true,
    title: '重命名账号或设置登录别名', summary: '给托管账号改名，或给机器/算力池登录留一个人类可读的别名；传 null 清空别名',
    ulidFallback: '已删除账号',
    inputSchema: object({ target: described('要重命名的账号或登录编号'), name: { type: 'string', nullable: true, description: '新名称；传 null 或空串清空别名' } }, ['target']),
    targetKey: (p) => `login_alias:${p.target}`,
    readCurrent: (ctx) => (typeof ctx.ledger.loginAliases === 'function' ? ctx.ledger.loginAliases() : {}),
    readState(params, ctx) {
      return { ok: true, version: versionOf(aliasBefore(ctx, params.target)), before: aliasBefore(ctx, params.target) };
    },
    normalize(raw, callerProjectId, ctx) {
      const target = String(raw.target ?? '').trim();
      if (!target) throw new InputError('缺少要重命名的账号标识');
      const rawName = raw.name === null || raw.name === undefined ? null : typeof raw.name === 'string' ? raw.name.trim() : undefined;
      if (rawName === undefined) throw new InputError('账号名称必须是文字');
      const account = ctx.ledger.getAccount(target);
      if (account && !rawName) throw new InputError('先给这个账号起个名字');
      // A non-account target stores an alias for any key, exactly as `PUT /api/logins/alias` does.
      const before = aliasBefore(ctx, target);
      const scope = globalScope(callerProjectId, ctx);
      return {
        ...scope, params: { target, name: rawName }, before,
        diff: [changeItem('名称', before.name, rawName, before.name ?? '无', rawName ?? '清空')],
        summary: account ? `把账号改名为「${rawName}」` : `把「${ctx.resolver.loginLabel(target)}」的别名设为「${rawName ?? '清空'}」`,
        beforeText: before.name ?? '无', afterText: rawName ?? '清空',
      };
    },
    apply(params, ctx, actorCtx) {
      const account = ctx.ledger.getAccount(params.target);
      if (account) ctx.ledger.renameAccount(account.id, String(params.name), actorCtx);
      else ctx.ledger.setLoginAlias(params.target, params.name === null ? null : String(params.name));
    },
    revert(params, before, ctx, actorCtx) {
      const snapshot = before as { is_account?: boolean; name?: string | null } | undefined;
      if (!snapshot) return;
      if (snapshot.is_account) ctx.ledger.renameAccount(params.target, String(snapshot.name ?? ''), actorCtx);
      else ctx.ledger.setLoginAlias(params.target, snapshot.name ?? null);
    },
  };
}

function createLoginRetry(): ConfigActionSpec<any> {
  return {
    actionId: 'login.retry', domain: 'account', riskLevel: 'L0', delivery: 'direct', scope: 'global',
    rollbackMode: 'none', allowAgentAutoApply: true,
    title: '让登录现在就试', summary: '结束一个账号、机器登录或算力池登录的额度歇息，让它马上重新参与派发；不改任何持久配置',
    ulidFallback: '已删除账号',
    inputSchema: object({ login_id: described('目标登录编号（账号、机器登录或算力池登录均可）') }, ['login_id']),
    targetKey: (p) => `login_retry:${p.login_id}`,
    readState(params, ctx) {
      const login = ctx.logins.get(params.login_id);
      return login ? { ok: true, version: versionOf(login.id), before: { login_id: login.id } } : { ok: false };
    },
    normalize(raw, callerProjectId, ctx) {
      const login = ctx.logins.get(String(raw.login_id ?? ''));
      if (!login) throw new InputError(`找不到这个登录：${String(raw.login_id ?? '')}`);
      const scope = globalScope(callerProjectId, ctx);
      return {
        ...scope, params: { login_id: login.id }, before: { login_id: login.id },
        diff: [changeItem('歇息状态', '歇息中', '立即参与', '歇息中', '立即重试')],
        summary: `让「${ctx.resolver.loginLabel(login.id)}」现在就重试`,
        beforeText: '歇息中', afterText: '立即重试',
      };
    },
    apply(params, ctx, actorCtx) { ctx.ledger.endRest(params.login_id, actorCtx); },
  };
}

function createAccountCheck(): ConfigActionSpec<any> {
  return {
    actionId: 'account.check', domain: 'account', riskLevel: 'L0', delivery: 'direct', scope: 'global',
    rollbackMode: 'none', allowAgentAutoApply: true,
    title: '立即核对账号', summary: '找一台在线并装了该执行器的机器问一次，同时刷新账号的模型清单；只读探测，不改配置',
    ulidFallback: '已删除账号',
    inputSchema: object({ login_id: described('目标托管账号编号') }, ['login_id']),
    targetKey: (p) => `account_check:${p.login_id}`,
    readState(params, ctx) {
      const account = accountsOf(ctx).get(params.login_id);
      return account ? { ok: true, version: versionOf(account.id), before: { login_id: account.id } } : { ok: false };
    },
    normalize(raw, callerProjectId, ctx) {
      const account = accountOf(ctx, String(raw.login_id ?? ''));
      const scope = globalScope(callerProjectId, ctx);
      return {
        ...scope, params: { login_id: account.id }, before: { login_id: account.id },
        diff: [changeItem('核对', '未核对', '已核对', '未核对', '问一次机器')],
        summary: `立即核对账号「${ctx.resolver.loginLabel(account.id)}」`,
        beforeText: '未核对', afterText: '问一次机器',
      };
    },
    apply(params, ctx) {
      const account = accountsOf(ctx).get(params.login_id);
      if (!account) return;
      fire(runnerOf(ctx).check(account as never), ctx, '核对账号');
      fire(modelsOf(ctx).refresh(account as never), ctx, '刷新账号模型清单');
    },
  };
}

function createQuotaRefresh(): ConfigActionSpec<any> {
  return {
    actionId: 'quota.refresh', domain: 'account', riskLevel: 'L0', delivery: 'direct', scope: 'global',
    rollbackMode: 'none', allowAgentAutoApply: true,
    title: '刷新额度读数', summary: '按官方接口重读主机账号的额度；机器上的登录随它下一次上报。只读，不改配置',
    ulidFallback: '已删除账号',
    inputSchema: object({ login_id: described('可选：只刷新这一个登录；留空刷新全部账号'), all: { type: 'boolean', description: 'true 表示刷新全部（与留空等价）' } }),
    targetKey: () => 'quota_refresh',
    readState: () => ({ ok: true, version: 'quota', before: {} }),
    normalize(raw, callerProjectId, ctx) {
      const scope = globalScope(callerProjectId, ctx);
      const loginId = typeof raw.login_id === 'string' && raw.login_id.trim() !== '' ? raw.login_id.trim() : null;
      if (loginId !== null && !ctx.logins.get(loginId)) throw new InputError(`没有这个账号：${loginId}`);
      return {
        ...scope, params: loginId ? { login_id: loginId } : {}, before: {},
        diff: [changeItem('额度读数', '缓存', '重读', '按缓存', loginId ? `只重读「${ctx.resolver.loginLabel(loginId)}」` : '重读全部账号')],
        summary: loginId ? `重读「${ctx.resolver.loginLabel(loginId)}」的额度` : '重读全部账号的额度',
        beforeText: '按缓存', afterText: '重读',
      };
    },
    apply(params, ctx) {
      const service = quotaOf(ctx);
      if (params.login_id) {
        const account = accountsOf(ctx).get(params.login_id);
        if (account) fire(service.read(account as never), ctx, '读取额度');
        return;
      }
      service.readStale(accountsOf(ctx).list() as never);
    },
  };
}

function createLineModelsRead(): ConfigActionSpec<any> {
  return {
    actionId: 'account.line_models.read', domain: 'account', riskLevel: 'L0', delivery: 'direct', scope: 'global',
    rollbackMode: 'none', allowAgentAutoApply: true,
    title: '读取一条线路的模型清单', summary: '按主机上保存的账号密钥向上游问一次这条线路有哪些模型；只读，密钥不出主机、不落配置',
    ulidFallback: '已删除账号',
    inputSchema: object({
      executor: described('执行器编号（只有声明了线路的执行器才有这一说）'),
      provider: { type: 'object', openObject: true, additionalProperties: true, description: '线路对象（按执行器声明的形式，如 { line, baseURL?, api?, models? }）' },
    }, ['executor', 'provider']),
    targetKey: (p) => `line_models:${p.executor}:${JSON.stringify(p.provider ?? null)}`,
    readState: () => ({ ok: true, version: 'line', before: {} }),
    refuseParams: (raw) => credentialRefusal(raw, '线路模型查询'),
    normalize(raw, callerProjectId, ctx) {
      const executor = String(raw.executor ?? '').trim();
      if (!executor) throw new InputError('要说是哪个执行器的线路');
      const provider = raw.provider ?? null;
      accountsOf(ctx).checkLine(executor, provider);
      const scope = globalScope(callerProjectId, ctx);
      return {
        ...scope, params: { executor, provider }, before: {},
        diff: [changeItem('模型清单', '未读取', '读一次', '未读取', `${executor} · ${String((provider as { line?: unknown } | null)?.line ?? '默认线路')}`)],
        summary: `读取「${executor}」线路的模型清单`,
        beforeText: '未读取', afterText: '读一次',
      };
    },
    apply(params, ctx) {
      const line = accountsOf(ctx).checkLine(params.executor, params.provider ?? null);
      fire(modelsOf(ctx).readLine(params.executor, line as never, undefined), ctx, '读取线路模型');
    },
  };
}

function taskSnapshot(task: Record<string, unknown>): Record<string, unknown> {
  return {
    tier: task.tier, tier_reason: task.tier_reason ?? null,
    independent_review: task.independent_review === 1 || task.independent_review === true,
    review_focus: task.review_focus ?? null,
    owner_accept_required: task.owner_accept_required === 1 || task.owner_accept_required === true,
  };
}

function taskText(snapshot: Record<string, unknown>): string {
  const parts = [`档位 ${String(snapshot.tier ?? '')}`];
  if (snapshot.tier_reason) parts.push(`理由 ${String(snapshot.tier_reason)}`);
  parts.push(`独立复核 ${onOff(snapshot.independent_review === true)}`);
  parts.push(`主人验收 ${onOff(snapshot.owner_accept_required === true)}`);
  if (snapshot.review_focus) parts.push(`复核重点 ${String(snapshot.review_focus)}`);
  return parts.join(' · ');
}

// A task is named by its own title: a bare 26-char id is never what a page shows.
function taskTitle(task: Record<string, unknown>): string {
  const title = typeof task.title === 'string' ? task.title.trim() : '';
  return title !== '' ? title : '未命名任务';
}

function createTaskDispatch(): ConfigActionSpec<any> {
  return {
    actionId: 'dispatch.update_task_target', domain: 'dispatch', riskLevel: 'L1', delivery: 'approve_diff', scope: 'global',
    rollbackMode: 'compensating', allowAgentAutoApply: false,
    title: '调整任务派发与复核设置', summary: '改一个任务的算力档位、独立复核与验收要求；改复核策略要带当前 revision，回滚按当时的策略写回',
    ulidFallback: '已删除任务',
    inputSchema: object({
      task_id: described('目标任务编号'),
      tier: { ...TIER_SCHEMA, nullable: true },
      reason: { type: 'string', nullable: true, description: '档位调整理由' },
      independent_review: { type: 'boolean', description: '是否要求独立复核' },
      review_focus: { type: 'string', nullable: true, description: '复核重点' },
      owner_accept_required: { type: 'boolean', description: '是否要主人验收' },
      requeue: { type: 'boolean', description: 'ready 状态的任务改策略时一起回到队列' },
      expected_revision: { type: 'integer', description: '任务当前修订号（改复核策略时必填）' },
    }, ['task_id']),
    targetKey: (p) => `task_dispatch:${p.task_id}`,
    readState(params, ctx) {
      const task = ctx.ledger.getTask(params.task_id) as unknown as Record<string, unknown> | undefined;
      if (!task) return { ok: false };
      return { ok: true, version: String(task.revision), before: taskSnapshot(task) };
    },
    normalize(raw, callerProjectId, ctx) {
      const task = ctx.ledger.getTask(String(raw.task_id ?? '')) as unknown as Record<string, unknown> | undefined;
      if (!task) throw new InputError(`任务不存在：${String(raw.task_id ?? '')}`);
      const params: Record<string, unknown> = { task_id: String(task.id) };
      if (raw.tier !== undefined && raw.tier !== null) {
        if (!isTierId(raw.tier)) throw new InputError('档位必须为 light 或 standard');
        params.tier = raw.tier;
      }
      if (raw.reason !== undefined && raw.reason !== null) params.reason = String(raw.reason);
      for (const name of POLICY_FIELDS) if (raw[name] !== undefined) params[name] = raw[name];
      if (raw.requeue !== undefined) params.requeue = raw.requeue === true;
      if (raw.expected_revision !== undefined) params.expected_revision = raw.expected_revision;
      if (params.tier === undefined && !POLICY_FIELDS.some((name) => params[name] !== undefined)) throw new InputError('没有要改的设置');
      if (POLICY_FIELDS.some((name) => params[name] !== undefined) && !Number.isInteger(params.expected_revision)) {
        throw new InputError('调整复核策略要带上任务当前的 expected_revision');
      }
      const before = taskSnapshot(task);
      const after: Record<string, unknown> = { ...before };
      if (params.tier !== undefined) after.tier = params.tier;
      if (params.reason !== undefined) after.tier_reason = params.reason;
      for (const name of POLICY_FIELDS) if (params[name] !== undefined) after[name] = params[name];
      const scope = globalScope(callerProjectId, ctx);
      return {
        ...scope, params, before,
        diff: [changeItem('派发设置', before, after, taskText(before), taskText(after))],
        summary: `调整任务「${taskTitle(task)}」的派发与复核设置`,
        beforeText: taskText(before), afterText: taskText(after),
      };
    },
    apply(params, ctx, actorCtx) {
      const patch: Record<string, unknown> = {};
      if (params.tier !== undefined) patch.tier = params.tier;
      if (params.reason !== undefined) patch.tierReason = params.reason;
      if (params.independent_review !== undefined) patch.independentReview = params.independent_review;
      if (params.review_focus !== undefined) patch.reviewFocus = params.review_focus;
      if (params.owner_accept_required !== undefined) patch.ownerAcceptRequired = params.owner_accept_required;
      if (params.requeue === true) patch.requeue = true;
      if (POLICY_FIELDS.some((name) => params[name] !== undefined)) patch.expectedRevision = params.expected_revision;
      ctx.ledger.updateTask(params.task_id, patch as never, actorCtx);
    },
    revert(params, before, ctx, actorCtx) {
      const snapshot = before as Record<string, unknown> | undefined;
      if (!snapshot) return;
      const fresh = ctx.ledger.getTask(params.task_id) as unknown as Record<string, unknown> | undefined;
      if (!fresh) return;
      const patch: Record<string, unknown> = {};
      if (params.tier !== undefined) { patch.tier = snapshot.tier; patch.tierReason = snapshot.tier_reason; }
      if (POLICY_FIELDS.some((name) => params[name] !== undefined)) {
        patch.independentReview = snapshot.independent_review;
        patch.reviewFocus = snapshot.review_focus;
        patch.ownerAcceptRequired = snapshot.owner_accept_required;
        patch.expectedRevision = fresh.revision;
      }
      if (Object.keys(patch).length === 0) return;
      ctx.ledger.updateTask(params.task_id, patch as never, actorCtx);
    },
  };
}

// The two legacy operational actions, moved here from `service/config-actions/legacy6.ts`.
// Their canonical action ids are the Wave B3 names; the Wave A ids keep resolving through
// `CONFIG_ACTION_ID_ALIASES` in `service/config-registry.ts`.
function createGlobalSlots(): ConfigActionSpec<{ tier: TierId; slots: TierDispatchSlots }> {
  return {
    actionId: 'dispatch.slots.global', legacyKind: 'global_dispatch_slots', domain: 'dispatch',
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
      const scope = globalScope(callerProjectId, ctx);
      return {
        ...scope, params: { tier: raw.tier, slots: normalized }, before: { slots: current },
        diff: [changeItem(`全局 ${raw.tier} 槽位`, current, normalized, formatSlots(current, ctx.resolver), formatSlots(normalized, ctx.resolver))],
        summary: `调整全局「${tierLabel(raw.tier)}」档位派发槽位`,
        beforeText: formatSlots(current, ctx.resolver), afterText: formatSlots(normalized, ctx.resolver),
      };
    },
    present(record, resolver) {
      const beforeObj = record.before && typeof record.before === 'object' ? (record.before as { slots?: TierDispatchSlots | null }) : null;
      const slots = (record.input.slots as TierDispatchSlots | null | undefined) ?? null;
      const stored = (value: TierDispatchSlots | null) => (value ? formatSlots(value, resolver) : '沿用全局');
      return {
        before_text: beforeObj && 'slots' in beforeObj ? stored(beforeObj.slots ?? null) : record.before_text,
        after_text: stored(slots),
      };
    },
    apply: (p, ctx) => ctx.ledger.setTierDispatchSlots(p.tier, p.slots),
    revert: (p, before, ctx) => ctx.ledger.setTierDispatchSlots(p.tier, ((before as { slots?: TierDispatchSlots | null }).slots) ?? null),
  };
}

function createLoginMaxRuns(): ConfigActionSpec<{ login_id: string; max_runs: number | null }> {
  const HAS_ULID_RE = /\b[0-9A-HJKMNP-TV-Z]{26}\b/;
  return {
    actionId: 'login.max_runs.set', legacyKind: 'login_max_runs', domain: 'account',
    riskLevel: 'L1', delivery: 'approve_diff', scope: 'global', rollbackMode: 'snapshot', allowAgentAutoApply: true,
    title: '调整登录并行会话上限', summary: '为单个托管账号、机器登录或算力池登录设置最大并行会话数（1..64 或 null 不限）', ulidFallback: '已删除账号',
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
      const scope = globalScope(callerProjectId, ctx);
      return {
        ...scope, params: { login_id: loginId, max_runs: maxRuns }, before: { max_runs: current },
        diff: [changeItem('最大并行会话数', current, maxRuns, fmt(current), fmt(maxRuns))],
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
}

export function createComputeActions(): readonly ConfigActionSpec<any>[] {
  return [
    createLoginAlias(), createLoginRetry(), createAccountCheck(), createQuotaRefresh(), createLineModelsRead(),
    createTaskDispatch(), createGlobalSlots(), createLoginMaxRuns(),
  ];
}
