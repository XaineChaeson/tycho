// Unified configuration registry & proposal lifecycle engine (v1.4.0 Wave A).
// Pipeline: normalize -> assertNoSecretMaterial -> origin !== 'external' -> scopeCheck ->
// optimisticVersion -> readBefore -> describeDiff -> transactional apply / dedupe /
// two-phase CAS approve & revert + `change` audit + PR #126 stale-proposal convergence.
import {
  ACTION_ID_TO_LEGACY6_KIND, LEGACY6_KIND_TO_ACTION_ID, isLegacy6ActionId, isLegacy6Kind,
  type ConfigActionCatalogEntry, type ConfigActionDetail, type ConfigDiffItem,
  type ConfigProposalOrigin, type ConfigProposalRecord, type ConfigProposalStatus,
} from '../shared/config-parity.ts';
import type { LoginStore } from '../runner/snapshot.ts';
import {
  createConfigActions, createConfigNameResolver, ProposalConfigConflict, STALE_REVERT_ERROR,
  type ConfigActionContext, type ConfigActionSpec, type ConfigNameResolver, type ConfigRegistryLedger, type HostOpsServices,
} from './config-actions/index.ts';
import { ConfigConflict, InputError } from './errors.ts';
import { PolicyError } from './execution-policy.ts';
import { ulid } from './ids.ts';
import type { Ctx } from './ledger.ts';
import type { LedgerConfigStore, StoredConfigProposalRow } from './ledger-config-store.ts';
import type { Settings } from './settings.ts';
import { problem, toJsonSchema } from './tool-schema.ts';

const SYSTEM_ACTOR = 'system';
const STALE_PROPOSAL_NOTE = '配置已有更新，本提案已过时自动关闭';
const STALE_APPROVE_ERROR = '相关配置已变更，该提案已过时并自动失效';
const PROPOSAL_CONFIG_ACTION_RE = /^(?:dispatch\.configuration|setting\.update|project\.(?:update|delete)|account\.(?:update|delete)|machine_login\.(?:update|delete)|pool_login\.update|machine\.(?:delete|destroyed)|node_pool\.(?:update|delete))$/;
// Wave A stored `settings.update_tunable` proposals; Wave B1's wider action takes that role.
// Wave B2 moved the three project actions out of `legacy6.ts`; the ids those proposals were
// stored under (and the legacy kinds that name them) keep resolving to the new specs, so a
// historical row still presents and reverts through the action that now owns it.
const CONFIG_ACTION_ID_ALIASES: Readonly<Record<string, string>> = {
  'settings.update_tunable': 'setting.update',
  'dispatch.set_project_slots': 'project.dispatch_slots.set',
  'project.set_router': 'project.router.set',
  'project.machines': 'project.machines.update',
  // Wave B3 renamed the last two Wave A actions when they moved out of `legacy6.ts`; a stored row
  // written under the Wave A id still presents and reverts through the action that owns it now.
  'dispatch.set_global_slots': 'dispatch.slots.global',
  'account.set_login_max_runs': 'login.max_runs.set',
};
// Actions an Agent may never auto-apply, whatever tier or tunable setting is given
// (also enforced statically by `scripts/check-architecture.ts`).
const NEVER_AUTO_APPLY_ACTIONS = new Set(['project.machines.update', 'agent.placement.set']);

const SECRET_KEY_RE = /^(?:authorization|proxy[-_]?authorization|cookie|set[-_]?cookie|password|passwd|passphrase|secret|client[-_]?secret|credentials?|private[-_]?key|(?:.*[-_])?(?:api[-_]?key|access[-_]?token|refresh[-_]?token|auth[-_]?token|token))$/i;
const SECRET_VALUE_PATTERNS: readonly RegExp[] = [
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
  /\b(?:gh[pousr]_[A-Za-z0-9_]{10,}|github_pat_[A-Za-z0-9_]{10,})\b/,
  /\b(?:sk-ant-[A-Za-z0-9_-]{12,}|sk-proj-[A-Za-z0-9_-]{12,}|sk-[A-Za-z0-9_-]{20,}|glpat-[A-Za-z0-9_-]{10,}|xox[baprs]-[A-Za-z0-9-]{10,}|AKIA[0-9A-Z]{16})\b/,
  /\b(?:typ|tyn)_[A-Za-z0-9_-]{16,}\b/,
  /\b(?:bearer|basic)\s+[A-Za-z0-9._~+/=-]{12,}/i,
  /\b[a-z][a-z0-9+.-]*:\/\/[^\s/@]+:[^\s/@]+@/i,
  /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/,
];

// Hard fail-closed guard: neither configuration proposals nor action-card requests may carry raw credentials.
export function assertNoSecretMaterial(value: unknown, path = 'input', depth = 0): void {
  if (depth > 16 || value === null || value === undefined) return;
  if (typeof value === 'string') {
    for (const pattern of SECRET_VALUE_PATTERNS) {
      if (pattern.test(value)) {
        throw new InputError(`安全护栏拒绝：${path} 包含疑似密钥或凭据原文，请改用安全卡由主人在控制台直接完成`);
      }
    }
    return;
  }
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i += 1) assertNoSecretMaterial(value[i], `${path}[${i}]`, depth + 1);
    return;
  }
  if (typeof value === 'object') {
    for (const [key, field] of Object.entries(value as Record<string, unknown>)) {
      if (SECRET_KEY_RE.test(key) && field !== null && field !== undefined && field !== '') {
        throw new InputError(`安全护栏拒绝：禁止在配置参数中传递敏感字段 ${key}，请改用安全卡由主人在控制台直接完成`);
      }
      assertNoSecretMaterial(field, `${path}.${key}`, depth + 1);
    }
  }
}

export interface ConfigRegistryOptions {
  readonly ledger: ConfigRegistryLedger;
  readonly settings: Pick<Settings, 'get' | 'set' | 'reset' | 'list'>;
  readonly logins: Pick<LoginStore, 'get' | 'list'>;
  readonly connected: (machineId: string) => boolean;
  readonly actions?: readonly ConfigActionSpec<any>[];
  readonly onChanged?: () => void;
  readonly onRouterChanged?: () => void;
  readonly now?: () => number;
  // Existing host executors for Wave B1 host-op actions (backup, update, release, replay...).
  readonly ops?: HostOpsServices;
}

export interface ProposeConfigInput {
  readonly actionId: string; readonly params: Record<string, unknown>;
  readonly projectId: string | null; readonly leadId?: string | null; readonly segmentId?: string | null;
  readonly messageId?: string | null; readonly toolCallId?: string | null;
  readonly actor: string; readonly origin?: ConfigProposalOrigin | 'external';
  readonly reason: string; readonly idempotencyKey?: string | null;
}

const parseJsonSafe = <T>(raw: string | null, fallback: T): T => {
  if (!raw) return fallback;
  try { return JSON.parse(raw) as T; } catch { return fallback; }
};

function rowToRecord(row: StoredConfigProposalRow): ConfigProposalRecord {
  const input = parseJsonSafe<Record<string, unknown>>(row.input_json, {});
  const before = row.before_json === null ? undefined : parseJsonSafe<unknown>(row.before_json, null);
  const diff = parseJsonSafe<ConfigDiffItem[]>(row.diff_json, []);
  const legacyKind = isLegacy6ActionId(row.action_id) ? ACTION_ID_TO_LEGACY6_KIND[row.action_id] : undefined;
  return {
    id: row.id, created_at: row.created_at, action_id: row.action_id, domain: row.domain,
    risk_level: row.risk_level, delivery: row.delivery, scope: row.scope,
    project_id: row.project_id, project_name: row.project_name, lead_id: row.lead_id,
    segment_id: row.segment_id, message_id: row.message_id, tool_call_id: row.tool_call_id,
    proposer: row.proposer, origin: row.origin, reason: row.reason, status: row.status,
    rollback_mode: row.rollback_mode, input, before, diff,
    ...(row.config_version === null ? {} : { config_version: row.config_version }),
    ...(row.applied_version === null ? {} : { applied_version: row.applied_version }),
    idempotency_key: row.idempotency_key, summary: row.summary, before_text: row.before_text,
    after_text: row.after_text, requires_restart: row.requires_restart === 1,
    decided_at: row.decided_at, decided_by: row.decided_by, decision_note: row.decision_note,
    reverted_at: row.reverted_at, reverted_by: row.reverted_by,
    ...(legacyKind ? { change: { kind: legacyKind, ...input } } : {}),
  };
}

export function createConfigRegistry(options: ConfigRegistryOptions) {
  const { ledger, settings, logins } = options;
  const now = options.now ?? Date.now;
  const nowIso = (): string => new Date(now()).toISOString();
  const actions = options.actions ?? createConfigActions();
  const byActionId = new Map<string, ConfigActionSpec<any>>();
  const byLegacyKind = new Map<string, ConfigActionSpec<any>>();
  for (const spec of actions) {
    if ((spec.riskLevel === 'L2' || NEVER_AUTO_APPLY_ACTIONS.has(spec.actionId)) && spec.allowAgentAutoApply) {
      throw new Error(`Invariant violation: ${spec.actionId} (${spec.riskLevel}) cannot enable allowAgentAutoApply`);
    }
    byActionId.set(spec.actionId, spec);
    if (spec.legacyKind) byLegacyKind.set(spec.legacyKind, spec);
  }

  let internalDepth = 0;
  function withInternalWrite<T>(fn: () => T): T {
    internalDepth += 1;
    try { return fn(); } finally { internalDepth -= 1; }
  }
  const requireStore = (): LedgerConfigStore => {
    if (!ledger.configStore) throw new Error('ledger.configStore is required for v69 config registry');
    return ledger.configStore;
  };
  const makeCtx = (resolver?: ConfigNameResolver): ConfigActionContext => ({
    ledger, settings, logins, connected: options.connected,
    onRouterChanged: options.onRouterChanged, resolver: resolver ?? createConfigNameResolver(ledger, logins),
    ...(options.ops ? { ops: options.ops } : {}),
  });
  const runTx = <T>(fn: () => T): T => (typeof ledger.transaction === 'function' ? ledger.transaction(fn) : fn());

  const specById = (actionIdOrKind: string): ConfigActionSpec<any> | undefined =>
    byActionId.get(CONFIG_ACTION_ID_ALIASES[actionIdOrKind] ?? actionIdOrKind);

  function resolveSpec(actionIdOrKind: string): ConfigActionSpec<any> {
    const direct = specById(actionIdOrKind);
    if (direct) return direct;
    if (isLegacy6Kind(actionIdOrKind)) {
      const mapped = byActionId.get(LEGACY6_KIND_TO_ACTION_ID[actionIdOrKind]);
      if (mapped) return mapped;
    }
    const legacy = byLegacyKind.get(actionIdOrKind);
    if (legacy) return legacy;
    throw new InputError(`不支持的配置变更动作：${actionIdOrKind}`);
  }

  function presentRecord(record: ConfigProposalRecord, resolver: ConfigNameResolver): ConfigProposalRecord {
    const spec = specById(record.action_id);
    const fallback = spec?.ulidFallback ?? '已移除对象';
    const override = spec?.present?.(record, resolver) ?? {};
    return {
      ...record,
      project_name: resolver.projectLabel(record.project_id, record.project_name),
      summary: resolver.resolveText(override.summary ?? record.summary, fallback),
      before_text: resolver.resolveText(override.before_text ?? record.before_text, fallback),
      after_text: resolver.resolveText(override.after_text ?? record.after_text, fallback),
      reason: resolver.resolveText(record.reason, fallback),
      decision_note: record.decision_note === null ? null : resolver.resolveText(record.decision_note, fallback),
    };
  }

  function isRowStale(row: StoredConfigProposalRow, ctx: ConfigActionContext): boolean {
    if (row.status !== 'pending') return false;
    const spec = specById(row.action_id);
    if (!spec) return false;
    const params = parseJsonSafe<Record<string, unknown>>(row.input_json, {});
    const state = spec.readState(params, ctx);
    if (!state.ok) return true;
    const before = row.before_json === null ? undefined : parseJsonSafe<unknown>(row.before_json, null);
    if (row.config_version !== null ? row.config_version !== state.version : JSON.stringify(before) !== JSON.stringify(state.before)) {
      return true;
    }
    return Boolean(spec.isStaleExtra?.(params, state.before, ctx));
  }

  function sweepStale(opts: { at: string; excludeId?: string; supersedeTarget?: string; ctx?: ConfigActionContext }): number {
    const store = requireStore();
    const pending = store.listConfigProposals({ status: 'pending' });
    if (pending.length === 0) return 0;
    const ctx = opts.ctx ?? makeCtx();
    let closed = 0;
    for (const row of pending) {
      if (row.id === opts.excludeId) continue;
      const spec = byActionId.get(row.action_id);
      const targetMatch = opts.supersedeTarget !== undefined && spec !== undefined
        && spec.targetKey(parseJsonSafe<Record<string, unknown>>(row.input_json, {})) === opts.supersedeTarget;
      if (targetMatch || isRowStale(row, ctx)) {
        if (store.casTransitionProposal(row.id, ['pending'], { status: 'rejected', decided_at: opts.at, decided_by: SYSTEM_ACTOR, decision_note: STALE_PROPOSAL_NOTE })) closed += 1;
      }
    }
    return closed;
  }

  ledger.onChange?.((news) => {
    if (internalDepth > 0 || !news.actions.some((action) => PROPOSAL_CONFIG_ACTION_RE.test(action))) return;
    if (withInternalWrite(() => sweepStale({ at: nowIso() })) > 0) options.onChanged?.();
  });

  return {
    catalog: (): ConfigActionCatalogEntry[] => actions.map((s) => ({
      action_id: s.actionId, domain: s.domain, risk_level: s.riskLevel, delivery: s.delivery, scope: s.scope, title: s.title,
    })),

    inspectAction(actionId: string, projectId: string | null): ConfigActionDetail {
      const spec = resolveSpec(actionId);
      const ctx = makeCtx();
      return {
        action_id: spec.actionId, domain: spec.domain, risk_level: spec.riskLevel, delivery: spec.delivery,
        scope: spec.scope, rollback_mode: spec.rollbackMode,
        allow_agent_auto_apply: spec.riskLevel !== 'L2' && !NEVER_AUTO_APPLY_ACTIONS.has(spec.actionId) && spec.allowAgentAutoApply,
        requires_restart: Boolean(spec.requiresRestart), title: spec.title, summary: spec.summary,
        input_schema: toJsonSchema(spec.inputSchema), current: spec.readCurrent ? spec.readCurrent(ctx, projectId) : null,
      };
    },

    list(filter?: { status?: ConfigProposalStatus; projectId?: string }): ConfigProposalRecord[] {
      const store = requireStore();
      try { withInternalWrite(() => sweepStale({ at: nowIso() })); } catch { /* read-only/degraded */ }
      const resolver = createConfigNameResolver(ledger, logins);
      return store.listConfigProposals(filter).map((row) => presentRecord(rowToRecord(row), resolver));
    },

    propose(input: ProposeConfigInput): { proposal: ConfigProposalRecord; auto_applied: boolean; deduped: boolean } {
      if ((input.origin as string | undefined) === 'external') {
        throw new PolicyError('EXTERNAL_READ_ONLY', '安全护栏拒绝：外部来源回合禁止发起配置变更提案');
      }
      const reason = input.reason.trim();
      if (!reason) throw new InputError('提出配置调整需要写明原因 reason');
      const spec = resolveSpec(input.actionId);
      // The action gets to answer first: some of them name the safe card a credential has to go
      // through instead of the generic "no secrets here" refusal.
      const refusal = spec.refuseParams?.({ ...input.params } as Record<string, unknown>);
      if (refusal) throw new InputError(refusal);
      assertNoSecretMaterial({ params: input.params, reason, idempotency_key: input.idempotencyKey ?? null }, 'propose_config_change');
      if (spec.delivery === 'action_card') throw new InputError(`动作 ${spec.actionId} 涉及敏感或密钥操作，请改用 request_action_card 发起安全卡`);
      // A domain lead may only propose what its project lets it propose; the owner and the
      // project's Router (no leadId) are not narrowed by this flag.
      if (input.leadId && spec.allowLead !== true) {
        throw new InputError(`「${spec.title}」不在分管负责人可提议的范围里，请由项目负责人或主人在控制台调整`);
      }
      const rawParams = input.params && typeof input.params === 'object' && !Array.isArray(input.params) ? input.params : null;
      if (!rawParams) throw new InputError('缺少配置参数对象 params');
      const schemaProblem = problem(spec.inputSchema, rawParams, 'params');
      if (schemaProblem) throw new InputError(schemaProblem);

      const resolver = createConfigNameResolver(ledger, logins);
      const ctx = makeCtx(resolver);
      const normalized = spec.normalize(rawParams, input.projectId, ctx);
      const state = spec.readState(normalized.params, ctx);
      const version = state.ok ? state.version : null;
      const store = requireStore();
      const at = nowIso();
      const idempotencyKey = typeof input.idempotencyKey === 'string' && input.idempotencyKey.trim() !== '' ? input.idempotencyKey.trim() : null;

      if (idempotencyKey !== null) {
        const existing = store.findProposalByIdempotency(normalized.scope, normalized.projectId, spec.actionId, idempotencyKey);
        if (existing) {
          const rec = presentRecord(rowToRecord(existing), resolver);
          return { proposal: rec, auto_applied: rec.status === 'auto_applied' || rec.status === 'direct_applied', deduped: true };
        }
      }

      // A per-key policy may narrow the spec's static tier (the 167 settings share one action).
      const riskLevel = normalized.riskLevel ?? spec.riskLevel;
      const delivery = normalized.delivery ?? spec.delivery;
      if (delivery === 'action_card') {
        throw new InputError(`动作 ${spec.actionId} 涉及安全边界，请改用 request_action_card 发起安全卡`);
      }
      const sweptBefore = withInternalWrite(() => sweepStale({ at, ctx }));
      const canAutoApply = riskLevel !== 'L2' && !NEVER_AUTO_APPLY_ACTIONS.has(spec.actionId) && (normalized.allowAgentAutoApply ?? spec.allowAgentAutoApply) === true;
      const directApply = delivery === 'direct';
      const autoApply = directApply || (canAutoApply && settings.get('config.agentAutoApply') === true);
      const inputJson = JSON.stringify(normalized.params);

      if (!autoApply) {
        const dup = store.findPendingDuplicate(spec.actionId, inputJson, version);
        if (dup) {
          if (sweptBefore > 0) options.onChanged?.();
          return { proposal: presentRecord(rowToRecord(dup), resolver), auto_applied: false, deduped: true };
        }
      }

      const origin: ConfigProposalOrigin = input.origin === 'owner' ? 'owner' : 'internal';
      const status: ConfigProposalStatus = directApply ? 'direct_applied' : (autoApply ? 'auto_applied' : 'pending');
      const resolvedReason = resolver.resolveText(reason, spec.ulidFallback);
      let appliedVersion: string | null = null;
      const inserted = withInternalWrite(() => runTx(() => {
        if (autoApply) {
          spec.apply(normalized.params, ctx, { actor: input.actor, ...(input.messageId ? { messageId: input.messageId } : {}), ...(input.toolCallId ? { toolCallId: input.toolCallId } : {}) });
          const afterState = spec.readState(normalized.params, ctx);
          appliedVersion = afterState.ok ? afterState.version : null;
          sweepStale({ at, supersedeTarget: spec.targetKey(normalized.params), ctx });
        }
        const row: StoredConfigProposalRow = {
          id: ulid(), created_at: at, action_id: spec.actionId, domain: spec.domain, risk_level: riskLevel,
          delivery, scope: normalized.scope, project_id: normalized.projectId, project_name: normalized.projectName,
          lead_id: input.leadId ?? null, segment_id: input.segmentId ?? null, message_id: input.messageId ?? null,
          tool_call_id: input.toolCallId ?? null, proposer: input.actor, origin, reason: resolvedReason, status,
          rollback_mode: spec.rollbackMode, input_json: inputJson,
          before_json: normalized.before === undefined ? null : JSON.stringify(normalized.before),
          diff_json: JSON.stringify(normalized.diff), config_version: version, applied_version: appliedVersion,
          idempotency_key: idempotencyKey, summary: normalized.summary, before_text: normalized.beforeText,
          after_text: normalized.afterText, requires_restart: (normalized.requiresRestart ?? spec.requiresRestart) ? 1 : 0,
          decided_at: autoApply ? at : null, decided_by: autoApply ? input.actor : null,
          decision_note: directApply ? '低风险配置直接生效' : (autoApply ? '已开启 Tycho 安全调优自动生效' : null),
          reverted_at: null, reverted_by: null,
        };
        store.insertProposal(row);
        ledger.noteAction('config.proposal', { actor: input.actor, ...(input.toolCallId ? { toolCallId: input.toolCallId } : {}) }, {}, {
          config_proposal_id: row.id, action_id: row.action_id, status: row.status, summary: row.summary,
          before: row.before_text, after: row.after_text, reason: row.reason, ...(row.project_id ? { project_id: row.project_id } : {}),
        });
        return row;
      }));
      options.onChanged?.();
      return { proposal: presentRecord(rowToRecord(inserted), resolver), auto_applied: autoApply, deduped: false };
    },

    approve(id: string, actorCtx: Ctx, note?: string): ConfigProposalRecord {
      const store = requireStore();
      const target = store.getProposal(id);
      if (!target) throw new InputError(`找不到这个配置提案：${id}`);
      if (target.status === 'rejected' && target.decided_by === SYSTEM_ACTOR) throw new ProposalConfigConflict(STALE_APPROVE_ERROR);
      if (target.status !== 'pending') throw new InputError(`提案 ${id} 当前状态为 ${target.status}，无法重复批准`);
      const spec = resolveSpec(target.action_id);
      const params = parseJsonSafe<Record<string, unknown>>(target.input_json, {});

      const closeAsStale = (at: string, ctx: ConfigActionContext): { stale: true } => {
        store.casTransitionProposal(id, ['pending'], { status: 'rejected', decided_at: at, decided_by: SYSTEM_ACTOR, decision_note: STALE_PROPOSAL_NOTE });
        sweepStale({ at, excludeId: id, ctx });
        return { stale: true };
      };
      const decide = (): { stale: true } | { stale: false; updated: StoredConfigProposalRow } => {
        const at = nowIso();
        const ctx = makeCtx();
        if (isRowStale(target, ctx)) return closeAsStale(at, ctx);
        let fresh: ReturnType<ConfigActionSpec['normalize']>;
        try { fresh = spec.normalize(params, null, ctx); } catch (err) { if (err instanceof ConfigConflict) return closeAsStale(at, ctx); throw err; }
        const liveState = spec.readState(fresh.params, ctx);
        const targetBefore = target.before_json === null ? undefined : parseJsonSafe<unknown>(target.before_json, null);
        if (!liveState.ok || (target.config_version === null ? JSON.stringify(targetBefore) !== JSON.stringify(fresh.before) : target.config_version !== liveState.version)) {
          return closeAsStale(at, ctx);
        }
        const claimed = store.casTransitionProposal(id, ['pending'], {
          status: 'applied', before_json: fresh.before === undefined ? null : JSON.stringify(fresh.before),
          diff_json: JSON.stringify(fresh.diff), summary: fresh.summary, before_text: fresh.beforeText,
          after_text: fresh.afterText, decided_at: at, decided_by: actorCtx.actor, decision_note: note?.trim() || null,
        });
        if (!claimed) return { stale: true };
        spec.apply(fresh.params, ctx, actorCtx);
        const afterState = spec.readState(fresh.params, ctx);
        const updated = store.casTransitionProposal(id, ['applied'], { status: 'applied', applied_version: afterState.ok ? afterState.version : null }) ?? claimed;
        sweepStale({ at, excludeId: id, supersedeTarget: spec.targetKey(fresh.params), ctx });
        ledger.noteAction('config.proposal.approve', actorCtx, {}, {
          ...(target.project_id ? { project_id: target.project_id } : {}), config_proposal_id: id, action_id: target.action_id, status: updated.status,
        });
        return { stale: false, updated };
      };
      const outcome = withInternalWrite(() => runTx(decide));
      options.onChanged?.();
      if (outcome.stale) throw new ProposalConfigConflict(STALE_APPROVE_ERROR);
      return presentRecord(rowToRecord(outcome.updated), createConfigNameResolver(ledger, logins));
    },

    // Unconditional & idempotent dismissal regardless of config_version or target existence.
    reject(id: string, actorCtx: Ctx, note?: string): ConfigProposalRecord {
      const store = requireStore();
      const target = store.getProposal(id);
      if (!target) throw new InputError(`找不到这个配置提案：${id}`);
      const resolver = createConfigNameResolver(ledger, logins);
      if (target.status === 'rejected' && target.decided_by === SYSTEM_ACTOR) return presentRecord(rowToRecord(target), resolver);
      if (target.status !== 'pending') throw new InputError(`提案 ${id} 当前状态为 ${target.status}，无法拒绝`);
      const updated = withInternalWrite(() => runTx(() => {
        const res = store.casTransitionProposal(id, ['pending'], { status: 'rejected', decided_at: nowIso(), decided_by: actorCtx.actor, decision_note: note?.trim() || null });
        if (!res) throw new InputError(`提案 ${id} 状态已变更，无法拒绝`);
        ledger.noteAction('config.proposal.reject', actorCtx, {}, {
          ...(target.project_id ? { project_id: target.project_id } : {}), config_proposal_id: id, action_id: target.action_id, status: res.status,
        });
        return res;
      }));
      options.onChanged?.();
      return presentRecord(rowToRecord(updated), resolver);
    },

    revert(id: string, actorCtx: Ctx): ConfigProposalRecord {
      const store = requireStore();
      const target = store.getProposal(id);
      if (!target) throw new InputError(`找不到这个配置提案：${id}`);
      if (target.status !== 'applied' && target.status !== 'auto_applied' && target.status !== 'direct_applied') {
        throw new InputError(`提案 ${id} 当前状态为 ${target.status}，只有已生效的变更可以回滚`);
      }
      const spec = resolveSpec(target.action_id);
      if (spec.rollbackMode === 'none' || !spec.revert) throw new InputError(`提案 ${id}（${spec.actionId}）不支持一键回滚`);
      const params = parseJsonSafe<Record<string, unknown>>(target.input_json, {});
      const before = target.before_json === null ? undefined : parseJsonSafe<unknown>(target.before_json, null);

      const updated = withInternalWrite(() => runTx(() => {
        const ctx = makeCtx();
        const liveState = spec.readState(params, ctx);
        const liveVersion = liveState.ok ? liveState.version : undefined;
        if (target.applied_version !== null && target.applied_version !== liveVersion) throw new ProposalConfigConflict(STALE_REVERT_ERROR);
        spec.revert!(params, before, ctx, actorCtx);
        const at = nowIso();
        const res = store.casTransitionProposal(id, ['applied', 'auto_applied', 'direct_applied'], {
          status: 'reverted', decided_at: at, decided_by: actorCtx.actor, decision_note: '主人已一键回滚',
          reverted_at: at, reverted_by: actorCtx.actor,
        });
        if (!res) throw new ProposalConfigConflict(STALE_REVERT_ERROR);
        sweepStale({ at, excludeId: id, supersedeTarget: spec.targetKey(params), ctx });
        ledger.noteAction('config.proposal.revert', actorCtx, {}, {
          ...(target.project_id ? { project_id: target.project_id } : {}), config_proposal_id: id, action_id: target.action_id, status: res.status,
        });
        return res;
      }));
      options.onChanged?.();
      return presentRecord(rowToRecord(updated), createConfigNameResolver(ledger, logins));
    },
  };
}

export type ConfigRegistry = ReturnType<typeof createConfigRegistry>;
