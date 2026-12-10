// Canonical Wave A registration of the two operational tuning actions that remain global:
// the light/standard dispatch slots and a login's parallel-session cap. The three project actions
// that used to live here (project dispatch slots, the project's Router binding, and the project's
// machine range) moved to `project.ts` in Wave B2 as `project.dispatch_slots.set`,
// `project.router.set` and `project.machines.update`; their legacy kinds and Wave A action ids
// still resolve there through `CONFIG_ACTION_ID_ALIASES` (service/config-registry.ts).
// PR #126 semantics are preserved: human-readable slot resolution, optimistic versioning, stale
// detection, disabled-slot preservation, and mandatory owner approval for L2 `project.machines`.
import { LEGACY6_KIND_TO_ACTION_ID } from '../../shared/config-parity.ts';
import { normalizeTierSlots, type TierDispatchSlots } from '../../shared/dispatch-slots.ts';
import { isTierId, TIER_IDS, type TierId } from '../../shared/tiers.ts';
import { InputError } from '../errors.ts';
import { described, object, STRING, type Schema } from '../tool-schema.ts';
import type { ConfigActionSpec } from './index.ts';
import { formatSlots } from './util.ts';

const HAS_ULID_RE = /\b[0-9A-HJKMNP-TV-Z]{26}\b/;

const SLOTS_SCHEMA: Schema = {
  type: 'object',
  properties: { p1: { type: 'array', items: STRING }, p2: { type: 'array', items: STRING }, off: { type: 'array', items: STRING } },
  required: ['p1', 'p2', 'off'],
  additionalProperties: false,
  description: '派发槽位对象 { p1, p2, off }',
};
const TIER_SCHEMA: Schema = { type: 'string', enum: [...TIER_IDS], description: '算力档位（light / standard）' };

export function createLegacy6Actions(): readonly ConfigActionSpec<any>[] {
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
      const stored = (value: TierDispatchSlots | null) => (value ? formatSlots(value, resolver) : '沿用全局');
      return {
        before_text: beforeObj && 'slots' in beforeObj ? stored(beforeObj.slots ?? null) : record.before_text,
        after_text: stored(slots),
      };
    },
    apply: (p, ctx) => ctx.ledger.setTierDispatchSlots(p.tier, p.slots),
    revert: (p, before, ctx) => ctx.ledger.setTierDispatchSlots(p.tier, ((before as { slots?: TierDispatchSlots | null }).slots) ?? null),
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

  return [globalSlots, loginMaxRuns];
}
