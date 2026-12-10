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
  logicalAccountKey,
  normalizeTierSlots,
  type DispatchSlotsConfig,
  type TierDispatchSlots,
} from '../shared/dispatch-slots.ts';
import { parsePoolLoginId } from '../shared/node-pools.ts';
import { isTierId, tierLabel, type TierId } from '../shared/tiers.ts';
import { ConfigConflict, InputError } from './errors.ts';
import type { Ctx, Ledger } from './ledger.ts';
import { inForce, SETTINGS, type SettingKey, type Settings } from './settings.ts';
import type { LoginStore } from '../runner/snapshot.ts';

const MAX_STORED_PROPOSALS = 80;
const SYSTEM_ACTOR = 'system';
const STALE_PROPOSAL_NOTE = '配置已有更新，本提案已过时自动关闭';
const STALE_APPROVE_ERROR = '相关配置已变更，该提案已过时并自动失效';
const STALE_REVERT_ERROR = '相关配置已被后续修改，无法一键回滚此提案';
// Aligns with console `humanizeDisplayPath` so no bare Crockford Base32 ULID reaches UI text.
const BARE_ULID_RE = /\b[0-9A-HJKMNP-TV-Z]{26}\b/g;
const HAS_ULID_RE = /\b[0-9A-HJKMNP-TV-Z]{26}\b/;
const IS_ULID_RE = /^[0-9A-HJKMNP-TV-Z]{26}$/;
const PROPOSAL_CONFIG_ACTION_RE = /^(?:dispatch\.configuration|setting\.update|project\.(?:update|delete)|account\.(?:update|delete)|machine_login\.(?:update|delete)|pool_login\.update|machine\.(?:delete|destroyed)|node_pool\.(?:update|delete))$/;

// Subclasses ConfigConflict so HTTP still maps proposal version races to 409, while
// giving the inbox proposal card a direct explanation instead of a settings-form prompt.
class ProposalConfigConflict extends ConfigConflict {
  constructor(message: string) {
    super();
    this.message = message;
  }
}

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
  | { kind: 'global_dispatch_slots'; tier: TierId; slots: TierDispatchSlots }
  | { kind: 'project_dispatch_slots'; project_id: string; tier: TierId; slots: TierDispatchSlots | null }
  | { kind: 'project_router'; project_id: string; account: string | null; tier: TierId | null }
  | { kind: 'project_machines'; project_id: string; action: 'add' | 'remove'; machine_id: string; machine_uid?: string }
  | { kind: 'login_max_runs'; login_id: string; max_runs: number | null };

export function proposalChangeFromArgs(args: Record<string, unknown>, projectId: string): ConfigProposalChange {
  const kind = String(args.kind);
  let change: ConfigProposalChange;
  if (kind === 'global_setting') {
    change = { kind: 'global_setting', key: String(args.key ?? '') as never, value: args.value as never };
  } else if (kind === 'global_dispatch_slots') {
    change = { kind: 'global_dispatch_slots', tier: String(args.tier ?? '') as never, slots: args.slots as never };
  } else if (kind === 'project_dispatch_slots') {
    change = { kind: 'project_dispatch_slots', project_id: projectId, tier: String(args.tier ?? '') as never, slots: (args.slots ?? null) as never };
  } else if (kind === 'project_machines') {
    if (args.action !== 'add' && args.action !== 'remove') throw new InputError('机器变更需要指定 add 或 remove');
    change = { kind, project_id: projectId, machine_id: String(args.machine_id ?? ''), action: args.action };
  } else if (kind === 'project_router') {
    change = {
      kind: 'project_router',
      project_id: projectId,
      account: args.account === undefined ? null : (args.account as string | null),
      tier: args.tier === undefined ? null : (args.tier as never),
    };
  } else if (kind === 'login_max_runs') {
    change = {
      kind: 'login_max_runs',
      login_id: String(args.login_id ?? ''),
      max_runs: args.max_runs === undefined ? null : (args.max_runs as number | null),
    };
  } else {
    throw new InputError(`不支持的配置变更类型：${kind}`);
  }
  return change;
}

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
    | 'transaction' | 'getMachine' | 'projectMachines' | 'setProjectMachines'
  > & Partial<Pick<Ledger, 'loginAliases' | 'listProjects' | 'listMachines' | 'getTunables' | 'onChange' | 'nodePools'>>;
  settings: Pick<Settings, 'get' | 'set'>;
  logins: Pick<LoginStore, 'get' | 'list'>;
  connected: (id: string) => boolean;
  onChanged?: () => void;
  onRouterChanged?: () => void;
  now?: () => number;
}

interface NameResolver {
  loginLabel(id: string): string;
  slotKeyLabel(key: string): string;
  projectLabel(id: string | null, fallbackName?: string | null): string | null;
  resolveText(text: string, fallback: string): string;
  hasLogin(key: string): boolean;
}

function ulidFallbackFor(kind: ConfigProposalChange['kind']): string {
  if (kind === 'project_machines') return '已删除机器';
  if (kind === 'global_setting') return '已移除对象';
  return '已删除账号';
}

function targetKeyOf(change: ConfigProposalChange): string {
  switch (change.kind) {
    case 'global_setting': return `global_setting:${change.key}`;
    case 'global_dispatch_slots': return `global_dispatch_slots:${change.tier}`;
    case 'project_dispatch_slots': return `project_dispatch_slots:${change.project_id}:${change.tier}`;
    case 'project_router': return `project_router:${change.project_id}`;
    case 'project_machines': return `project_machines:${change.project_id}:${change.machine_id}`;
    case 'login_max_runs': return `login_max_runs:${change.login_id}`;
  }
}

// The name the owner reads for a machine: its own name, unless that name is a bare ULID (a
// client that joined under one), which names nothing — then its note or hostname, the same
// choice the console's machine label makes. Proposal text must never show a registration id.
function machineDisplayName(machine: { id: string; host: string; note?: string | null }): string {
  if (!IS_ULID_RE.test(machine.id)) return machine.id;
  return machine.note?.trim() || machine.host || machine.id;
}

function formatSlots(slots: TierDispatchSlots | null | undefined, resolver?: Pick<NameResolver, 'slotKeyLabel'>): string {
  if (!slots) return '沿用全局';
  const label = (key: string) => resolver ? resolver.slotKeyLabel(key) : key;
  const parts: string[] = [];
  if (slots.p1.length > 0) parts.push(`P1:[${slots.p1.map(label).join(', ')}]`);
  if (slots.p2.length > 0) parts.push(`P2:[${slots.p2.map(label).join(', ')}]`);
  if (slots.off.length > 0) parts.push(`停用:[${slots.off.map(label).join(', ')}]`);
  return parts.length > 0 ? parts.join(' · ') : '空';
}

function projectSlotsText(slots: TierDispatchSlots | null | undefined, storedText: string, resolver: NameResolver): string {
  if (!slots) return resolver.resolveText(storedText || '沿用全局', '已删除账号');
  const keys = [...slots.p1, ...slots.p2, ...slots.off];
  const hasRawKey = HAS_ULID_RE.test(storedText)
    || keys.some((key) => resolver.hasLogin(key) && resolver.slotKeyLabel(key) !== key && storedText.includes(key));
  const allResolvable = keys.every((key) => !IS_ULID_RE.test(key) || resolver.hasLogin(key));
  return hasRawKey || allResolvable ? formatSlots(slots, resolver) : resolver.resolveText(storedText, '已删除账号');
}

function formatRouterBinding(account: string | null | undefined, tier: TierId | null | undefined, resolver: NameResolver): string {
  return `${account ? resolver.loginLabel(account) : '沿用全局'}${tier ? ` (${tier})` : ''}`;
}

function projectRouterText(account: string | null | undefined, tier: TierId | null | undefined, storedText: string, resolver: NameResolver): string {
  if (!account) return resolver.resolveText(storedText || '沿用全局', '已删除账号');
  const hasRawKey = HAS_ULID_RE.test(storedText)
    || (resolver.hasLogin(account) && resolver.loginLabel(account) !== account && storedText.includes(account));
  return hasRawKey || !IS_ULID_RE.test(account) || resolver.hasLogin(account)
    ? formatRouterBinding(account, tier, resolver)
    : resolver.resolveText(storedText, '已删除账号');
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
  let internalDepth = 0;

  function withInternalWrite<T>(fn: () => T): T {
    internalDepth += 1;
    try {
      return fn();
    } finally {
      internalDepth -= 1;
    }
  }

  function tryProject(projectId: string) {
    try { return ledger.getProject(projectId); } catch { return undefined; }
  }

  function readSettingValue(key: AgentTunableSettingKey): number | string | boolean {
    return typeof ledger.getTunables === 'function'
      ? (inForce(ledger.getTunables(), key) as number | string | boolean)
      : settings.get(key);
  }

  function createNameResolver(): NameResolver {
    const aliases = typeof ledger.loginAliases === 'function' ? ledger.loginAliases() : {};
    const allLogins = logins.list();
    const loginById = new Map(allLogins.map((login) => [login.id, login]));
    const logicalAliasByKey = new Map<string, string>();
    for (const login of allLogins) {
      const alias = aliases[login.id]?.trim();
      if (!alias || (!login.machine && !login.poolId)) continue;
      const logicalKey = logicalAccountKey(login);
      if (!logicalAliasByKey.has(logicalKey)) logicalAliasByKey.set(logicalKey, alias);
    }
    const projectsById = new Map((ledger.listProjects?.() ?? []).map((p) => [p.id, p.name]));
    const machinesByKey = new Map<string, string>();
    for (const m of ledger.listMachines?.() ?? []) {
      const name = machineDisplayName(m);
      machinesByKey.set(m.uid, name);
      machinesByKey.set(m.id, name);
      if (m.nodeId) machinesByKey.set(m.nodeId, name);
    }
    const poolsById = new Map((ledger.nodePools?.listPools?.() ?? []).map((p) => [p.id, p.name]));

    function lookupLogin(id: string): string | undefined {
      const login = loginById.get(id) ?? logins.get(id);
      if (login) {
        const central = !login.machine && !login.poolId;
        const name = central ? (login.name?.trim() || aliases[id]?.trim()) : (aliases[id]?.trim() || login.name?.trim());
        if (name) return name;
      }
      const directAlias = aliases[id]?.trim();
      if (directAlias) return directAlias;
      const parsedPool = parsePoolLoginId(id);
      if (!parsedPool) return undefined;
      const poolName = poolsById.get(parsedPool.poolId);
      return poolName ? `${poolName} (${parsedPool.executor})` : `已删除算力池 (${parsedPool.executor})`;
    }

    const resolveText = (text: string, fallback: string): string =>
      text.replace(BARE_ULID_RE, (token) => lookupLogin(token) ?? projectsById.get(token) ?? machinesByKey.get(token) ?? poolsById.get(token) ?? fallback);

    return {
      hasLogin: (key) => lookupLogin(key) !== undefined || logicalAliasByKey.has(key),
      loginLabel: (id) => lookupLogin(id) ?? (IS_ULID_RE.test(id) ? '已删除账号' : id),
      slotKeyLabel: (key) => lookupLogin(key) ?? logicalAliasByKey.get(key) ?? (IS_ULID_RE.test(key) ? '已删除账号' : key),
      projectLabel(id, fallbackName) {
        const live = id ? (projectsById.get(id) ?? (projectsById.size === 0 ? tryProject(id)?.name : undefined)) : undefined;
        if (live) return live;
        if (fallbackName && !IS_ULID_RE.test(fallbackName.trim())) return resolveText(fallbackName, '已删除项目');
        return id ? '已删除项目' : null;
      },
      resolveText,
    };
  }

  function presentRecord(record: ConfigProposalRecord, resolver: NameResolver): ConfigProposalRecord {
    const fallback = ulidFallbackFor(record.change.kind);
    let summary = record.summary;
    let beforeText = record.before_text;
    let afterText = record.after_text;
    const beforeObj = record.before && typeof record.before === 'object' ? (record.before as Record<string, unknown>) : null;
    if (record.change.kind === 'global_dispatch_slots' || record.change.kind === 'project_dispatch_slots') {
      if (beforeObj && 'slots' in beforeObj) beforeText = projectSlotsText(beforeObj.slots as TierDispatchSlots | null, beforeText, resolver);
      afterText = projectSlotsText(record.change.slots, afterText, resolver);
    } else if (record.change.kind === 'project_router') {
      if (beforeObj && 'account' in beforeObj) {
        beforeText = projectRouterText(beforeObj.account as string | null, (beforeObj.tier as TierId | null) ?? null, beforeText, resolver);
      }
      afterText = projectRouterText(record.change.account, record.change.tier, afterText, resolver);
    } else if (record.change.kind === 'login_max_runs') {
      const lid = record.change.login_id;
      if (resolver.hasLogin(lid) || HAS_ULID_RE.test(summary) || summary.includes(lid)) {
        summary = `调整「${resolver.loginLabel(lid)}」最大并行会话数`;
      }
    }
    return {
      ...record,
      project_name: resolver.projectLabel(record.project_id, record.project_name),
      summary: resolver.resolveText(summary, fallback),
      before_text: resolver.resolveText(beforeText, fallback),
      after_text: resolver.resolveText(afterText, fallback),
      reason: resolver.resolveText(record.reason, fallback),
      decision_note: record.decision_note === null ? null : resolver.resolveText(record.decision_note, fallback),
    };
  }

  function readTargetState(change: ConfigProposalChange): { ok: false } | { ok: true; version: string; before: unknown } {
    switch (change.kind) {
      case 'global_setting': {
        const value = readSettingValue(change.key);
        return { ok: true, version: JSON.stringify(value), before: { value } };
      }
      case 'global_dispatch_slots':
        return { ok: true, version: ledger.dispatchConfigVersion(null), before: { slots: ledger.dispatchSlots()?.[change.tier] ?? null } };
      case 'project_dispatch_slots': {
        if (!tryProject(change.project_id)) return { ok: false };
        return { ok: true, version: ledger.dispatchConfigVersion(change.project_id), before: { slots: ledger.projectDispatchSlots(change.project_id)?.[change.tier] ?? null } };
      }
      case 'project_router': {
        const project = tryProject(change.project_id);
        if (!project) return { ok: false };
        return { ok: true, version: ledger.dispatchConfigVersion(change.project_id), before: { account: project.router_account, tier: project.router_tier } };
      }
      case 'project_machines': {
        const project = tryProject(change.project_id);
        if (!project) return { ok: false };
        return { ok: true, version: project.machines_json, before: { machines: JSON.parse(project.machines_json) as string[] } };
      }
      case 'login_max_runs': {
        const login = logins.get(change.login_id);
        if (!login) return { ok: false };
        const maxRuns = login.maxRuns ?? null;
        return { ok: true, version: JSON.stringify(maxRuns), before: { max_runs: maxRuns } };
      }
    }
  }

  function versionOf(change: ConfigProposalChange): string | undefined {
    const state = readTargetState(change);
    return state.ok ? state.version : undefined;
  }

  function isProposalStale(record: ConfigProposalRecord): boolean {
    if (record.status !== 'pending') return false;
    const { change } = record;
    const state = readTargetState(change);
    if (!state.ok) return true;
    if (record.config_version !== undefined ? record.config_version !== state.version : JSON.stringify(record.before) !== JSON.stringify(state.before)) {
      return true;
    }
    if (change.kind === 'project_router' && change.account !== null && !logins.get(change.account)) return true;
    if (change.kind === 'project_machines') {
      const machine = ledger.getMachine(change.machine_id);
      if (!machine || !machine.nodeId || machine.leftAt || machine.ephemeral || machine.scope || machine.poolId) return true;
      if (change.machine_uid !== undefined && machine.uid !== change.machine_uid) return true;
      if ((state.before as { machines: string[] }).machines.includes(machine.uid) === (change.action === 'add')) return true;
    }
    return false;
  }

  const markStale = (record: ConfigProposalRecord, at: string): ConfigProposalRecord => ({
    ...record, status: 'rejected', decided_at: at, decided_by: SYSTEM_ACTOR, decision_note: STALE_PROPOSAL_NOTE,
  });

  function sweepStaleInPlace(records: ConfigProposalRecord[], opts: { at: string; excludeId?: string; supersedeTarget?: string }): number {
    let closed = 0;
    for (let i = 0; i < records.length; i += 1) {
      const item = records[i]!;
      if (item.status !== 'pending' || item.id === opts.excludeId) continue;
      if ((opts.supersedeTarget !== undefined && targetKeyOf(item.change) === opts.supersedeTarget) || isProposalStale(item)) {
        records[i] = markStale(item, opts.at);
        closed += 1;
      }
    }
    return closed;
  }

  const loadAll = (): ConfigProposalRecord[] => parseStoredProposals(ledger.readConfigProposalsJson());
  const saveAll = (records: ConfigProposalRecord[]): void => ledger.writeConfigProposalsJson(JSON.stringify(records.slice(0, MAX_STORED_PROPOSALS)));

  function findRecord(all: ConfigProposalRecord[], id: string): { index: number; target: ConfigProposalRecord } {
    const index = all.findIndex((item) => item.id === id);
    if (index === -1) throw new InputError(`找不到这个配置提案：${id}`);
    return { index, target: all[index]! };
  }

  // Eagerly close pending proposals when underlying config changes outside this module
  // (e.g., console settings/slots/project/login edits or machine removal).
  ledger.onChange?.((news) => {
    if (internalDepth > 0 || !news.actions.some((action) => PROPOSAL_CONFIG_ACTION_RE.test(action))) return;
    const all = loadAll();
    if (!all.some((item) => item.status === 'pending')) return;
    if (sweepStaleInPlace(all, { at: nowIso() }) === 0) return;
    withInternalWrite(() => saveAll(all));
    options.onChanged?.();
  });

  function normalizeAndValidateChange(
    raw: ConfigProposalChange,
    callerProjectId: string | null,
    resolver: NameResolver = createNameResolver(),
  ): {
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
        const current = readSettingValue(key);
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
        if (!isTierId(raw.tier)) throw new InputError(`不认识的档位：${String(raw.tier)}`);
        const normalized = normalizeTierSlots(raw.slots);
        if (!normalized) throw new InputError('派发槽位格式无效，需提供 p1 / p2 / off 数组');
        const current = ledger.dispatchSlots()?.[raw.tier] ?? null;
        return {
          change: { kind: 'global_dispatch_slots', tier: raw.tier, slots: normalized },
          scope: 'global',
          projectId: callerProjectId,
          projectName: callerProjectId ? ledger.getProject(callerProjectId).name : null,
          before: { slots: current },
          summary: `调整全局「${tierLabel(raw.tier)}」档位派发槽位`,
          beforeText: formatSlots(current, resolver),
          afterText: formatSlots(normalized, resolver),
        };
      }
      case 'project_dispatch_slots': {
        const projectId = raw.project_id || callerProjectId;
        if (!projectId) throw new InputError('缺少目标项目编号 project_id');
        if (callerProjectId && projectId !== callerProjectId) {
          throw new InputError('不能跨项目修改其他项目的派发槽位');
        }
        if (!isTierId(raw.tier)) throw new InputError(`不认识的档位：${String(raw.tier)}`);
        const project = ledger.getProject(projectId);
        const normalized = raw.slots === null ? null : normalizeTierSlots(raw.slots);
        if (raw.slots !== null && !normalized) throw new InputError('派发槽位格式无效，需提供 p1 / p2 / off 数组或 null');
        const current = ledger.projectDispatchSlots(projectId)?.[raw.tier] ?? null;
        return {
          change: { kind: 'project_dispatch_slots', project_id: projectId, tier: raw.tier, slots: normalized },
          scope: 'project',
          projectId,
          projectName: project.name,
          before: { slots: current },
          summary: `调整项目「${project.name}」的「${tierLabel(raw.tier)}」档位槽位`,
          beforeText: formatSlots(current, resolver),
          afterText: formatSlots(normalized, resolver),
        };
      }
      case 'project_machines': {
        if (callerProjectId !== null && callerProjectId !== raw.project_id) throw new InputError('不能跨项目调整机器');
        if (raw.action !== 'add' && raw.action !== 'remove') throw new InputError('机器变更需要指定 add 或 remove');
        const machine = ledger.getMachine(raw.machine_id);
        if (!machine || !machine.nodeId || machine.leftAt || machine.ephemeral || machine.scope || machine.poolId) {
          throw new InputError('请选择已登记的常驻机器');
        }
        if (raw.machine_uid !== undefined && machine.uid !== raw.machine_uid) throw new ConfigConflict();
        if (!options.connected(machine.id)) throw new InputError('机器当前未连接');
        const project = ledger.getProject(raw.project_id);
        const before = JSON.parse(project.machines_json) as string[];
        const adding = raw.action === 'add';
        if (before.includes(machine.uid) === adding) throw new InputError(adding ? '机器已在项目清单中' : '机器不在项目清单中');
        const { machines, gone } = ledger.projectMachines(project.id);
        const names = machines.map(m => m.name);
        const display = (list: string[]) => [...list, ...(gone ? [`已注销 ${gone} 台`] : [])].join('、') || '不限常驻机器';
        return {
          change: { ...raw, machine_uid: machine.uid }, scope: 'project', projectId: project.id, projectName: project.name,
          before: { machines: before }, summary: `${adding ? '加入' : '移出'}项目「${project.name}」的机器「${machineDisplayName(machine)}」`,
          beforeText: display(names), afterText: display(adding ? [...names, machineDisplayName(machine)] : names.filter(name => name !== machine.id)),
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
        if (tier !== null && !isTierId(tier)) {
          throw new InputError(`不认识的负责人档位：${String(tier)}`);
        }
        return {
          change: { kind: 'project_router', project_id: projectId, account, tier },
          scope: 'project',
          projectId,
          projectName: project.name,
          before: { account: project.router_account, tier: project.router_tier },
          summary: `调整项目「${project.name}」的负责人绑定`,
          beforeText: formatRouterBinding(project.router_account, project.router_tier as TierId | null, resolver),
          afterText: formatRouterBinding(account, tier, resolver),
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
          summary: `调整「${resolver.loginLabel(raw.login_id)}」最大并行会话数`,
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
      case 'global_setting': settings.set(change.key, change.value as never, ctx); break;
      case 'global_dispatch_slots': ledger.setTierDispatchSlots(change.tier, change.slots); break;
      case 'project_dispatch_slots': ledger.setProjectDispatchSlots(change.project_id, { [change.tier]: change.slots }, ctx); break;
      case 'project_machines': {
        const current = JSON.parse(ledger.getProject(change.project_id).machines_json) as string[];
        const uid = change.machine_uid!;
        ledger.setProjectMachines(change.project_id, change.action === 'add' ? [...current, uid] : current.filter(id => id !== uid), ctx, true);
        break;
      }
      case 'project_router': ledger.setProjectRouter(change.project_id, change.account, change.tier, ctx); options.onRouterChanged?.(); break;
      case 'login_max_runs': ledger.setLoginMaxRuns(change.login_id, change.max_runs, ctx); break;
    }
  }

  function revertChange(record: ConfigProposalRecord, ctx: Ctx): void {
    const before = record.before as Record<string, unknown>;
    switch (record.change.kind) {
      case 'global_setting': settings.set(record.change.key, before.value as never, ctx); break;
      case 'global_dispatch_slots': ledger.setTierDispatchSlots(record.change.tier, (before.slots as TierDispatchSlots | null) ?? null); break;
      case 'project_dispatch_slots': ledger.setProjectDispatchSlots(record.change.project_id, { [record.change.tier]: (before.slots as TierDispatchSlots | null) ?? null }, ctx); break;
      case 'project_machines': {
        if (ledger.getMachine(record.change.machine_id)?.uid !== record.change.machine_uid) throw new ProposalConfigConflict(STALE_REVERT_ERROR);
        ledger.setProjectMachines(record.change.project_id, before.machines as string[], ctx, true);
        break;
      }
      case 'project_router':
        ledger.setProjectRouter(record.change.project_id, (before.account as string | null) ?? null, (before.tier as TierId | null) ?? null, ctx);
        options.onRouterChanged?.();
        break;
      case 'login_max_runs': ledger.setLoginMaxRuns(record.change.login_id, (before.max_runs as number | null) ?? null, ctx); break;
    }
  }

  return {
    list(filter?: { status?: ConfigProposalStatus; projectId?: string }): ConfigProposalRecord[] {
      const all = loadAll();
      if (all.some((item) => item.status === 'pending') && sweepStaleInPlace(all, { at: nowIso() }) > 0) {
        try {
          withInternalWrite(() => saveAll(all));
        } catch {
          // Read endpoints stay available even in degraded / read-only ledger mode.
        }
      }
      const resolver = createNameResolver();
      return all
        .filter((item) => (
          (filter?.status === undefined || item.status === filter.status)
          && (filter?.projectId === undefined || item.project_id === filter.projectId || item.scope === 'global')
        ))
        .map((item) => presentRecord(item, resolver));
    },

    propose(input: {
      projectId: string | null;
      actor: string;
      reason: string;
      change: ConfigProposalChange;
    }): { proposal: ConfigProposalRecord; auto_applied: boolean; deduped: boolean } {
      const reason = input.reason.trim();
      if (!reason) throw new InputError('提出配置调整需要写明原因 reason');
      const resolver = createNameResolver();
      const validated = normalizeAndValidateChange(input.change, input.projectId, resolver);
      const all = loadAll();
      const at = nowIso();
      const sweptBefore = sweepStaleInPlace(all, { at });
      const version = versionOf(validated.change);
      const autoApply = validated.change.kind !== 'project_machines' && settings.get('config.agentAutoApply') === true;

      if (!autoApply) {
        const sig = JSON.stringify(validated.change);
        const dup = all.find((item) => item.status === 'pending' && item.config_version === version && JSON.stringify(item.change) === sig);
        if (dup) {
          if (sweptBefore > 0) {
            withInternalWrite(() => saveAll(all));
            options.onChanged?.();
          }
          return { proposal: presentRecord(dup, resolver), auto_applied: false, deduped: true };
        }
      }

      const record: ConfigProposalRecord = {
        id: ulid(), created_at: at, scope: validated.scope, project_id: validated.projectId, project_name: validated.projectName,
        proposer: input.actor, reason: resolver.resolveText(reason, ulidFallbackFor(validated.change.kind)),
        status: autoApply ? 'auto_applied' : 'pending', change: validated.change, before: validated.before,
        ...(version === undefined ? {} : { config_version: version }),
        summary: validated.summary, before_text: validated.beforeText, after_text: validated.afterText,
        decided_at: autoApply ? at : null, decided_by: autoApply ? input.actor : null,
        decision_note: autoApply ? '已开启 Tycho 安全调优自动生效' : null,
      };
      withInternalWrite(() => {
        if (autoApply) {
          applyChange(record.change, { actor: input.actor });
          record.applied_version = versionOf(record.change);
          sweepStaleInPlace(all, { at, supersedeTarget: targetKeyOf(record.change) });
        }
        saveAll([record, ...all]);
        ledger.noteAction('config.proposal', { actor: input.actor }, {}, {
          config_proposal_id: record.id, status: record.status, summary: record.summary,
          before: record.before_text, after: record.after_text, reason: record.reason,
        });
      });
      options.onChanged?.();
      return { proposal: presentRecord(record, resolver), auto_applied: autoApply, deduped: false };
    },

    approve(id: string, ctx: Ctx, note?: string): ConfigProposalRecord {
      const all = loadAll();
      const { index, target } = findRecord(all, id);
      if (target.status === 'rejected' && target.decided_by === SYSTEM_ACTOR) throw new ProposalConfigConflict(STALE_APPROVE_ERROR);
      if (target.status !== 'pending') throw new InputError(`提案 ${id} 当前状态为 ${target.status}，无法重复批准`);

      const closeAsStale = (at: string): { stale: true } => {
        all[index] = markStale(target, at);
        sweepStaleInPlace(all, { at, excludeId: id });
        saveAll(all);
        return { stale: true };
      };
      const decide = (): { stale: true } | { stale: false; updated: ConfigProposalRecord } => {
        const at = nowIso();
        const resolver = createNameResolver();
        if (isProposalStale(target)) return closeAsStale(at);
        let fresh: ReturnType<typeof normalizeAndValidateChange>;
        try {
          fresh = normalizeAndValidateChange(target.change, null, resolver);
        } catch (err) {
          if (err instanceof ConfigConflict) return closeAsStale(at);
          throw err;
        }
        const version = versionOf(target.change);
        if (version !== undefined && (target.config_version === undefined
          ? JSON.stringify(target.before) !== JSON.stringify(fresh.before)
          : target.config_version !== version)) {
          return closeAsStale(at);
        }
        applyChange(fresh.change, ctx);
        const updated: ConfigProposalRecord = {
          ...target, before: fresh.before, summary: fresh.summary, before_text: fresh.beforeText, after_text: fresh.afterText,
          status: 'applied', applied_version: versionOf(target.change), decided_at: at, decided_by: ctx.actor,
          decision_note: note?.trim() || null,
        };
        all[index] = updated;
        sweepStaleInPlace(all, { at, excludeId: id, supersedeTarget: targetKeyOf(fresh.change) });
        saveAll(all);
        if (target.change.kind === 'project_machines') {
          ledger.noteAction('config.proposal.approve', ctx, {}, { project_id: target.project_id, config_proposal_id: id, change: target.change, status: updated.status });
        }
        return { stale: false, updated };
      };
      const outcome = withInternalWrite(() => (target.change.kind === 'project_machines' ? ledger.transaction(decide) : decide()));
      options.onChanged?.();
      if (outcome.stale) throw new ProposalConfigConflict(STALE_APPROVE_ERROR);
      return presentRecord(outcome.updated, createNameResolver());
    },

    // Reject intentionally never checks `config_version` or target existence so any stale
    // or superseded card can always be dismissed unconditionally.
    reject(id: string, ctx: Ctx, note?: string): ConfigProposalRecord {
      const all = loadAll();
      const { index, target } = findRecord(all, id);
      if (target.status === 'rejected' && target.decided_by === SYSTEM_ACTOR) return presentRecord(target, createNameResolver());
      if (target.status !== 'pending') throw new InputError(`提案 ${id} 当前状态为 ${target.status}，无法拒绝`);
      const updated: ConfigProposalRecord = {
        ...target, status: 'rejected', decided_at: nowIso(), decided_by: ctx.actor, decision_note: note?.trim() || null,
      };
      all[index] = updated;
      withInternalWrite(() => saveAll(all));
      options.onChanged?.();
      return presentRecord(updated, createNameResolver());
    },

    revert(id: string, ctx: Ctx): ConfigProposalRecord {
      const all = loadAll();
      const { index, target } = findRecord(all, id);
      if (target.status !== 'applied' && target.status !== 'auto_applied') {
        throw new InputError(`提案 ${id} 当前状态为 ${target.status}，只有已生效的变更可以回滚`);
      }
      const decide = () => {
        if (target.applied_version !== undefined && target.applied_version !== versionOf(target.change)) {
          throw new ProposalConfigConflict(STALE_REVERT_ERROR);
        }
        revertChange(target, ctx);
        const at = nowIso();
        const updated: ConfigProposalRecord = {
          ...target, status: 'reverted', decided_at: at, decided_by: ctx.actor, decision_note: '主人已一键回滚',
        };
        all[index] = updated;
        sweepStaleInPlace(all, { at, excludeId: id, supersedeTarget: targetKeyOf(target.change) });
        saveAll(all);
        if (target.change.kind === 'project_machines') {
          ledger.noteAction('config.proposal.revert', ctx, {}, { project_id: target.project_id, config_proposal_id: id, change: target.change, status: updated.status });
        }
        return updated;
      };
      const updated = withInternalWrite(() => (target.change.kind === 'project_machines' ? ledger.transaction(decide) : decide()));
      options.onChanged?.();
      return presentRecord(updated, createNameResolver());
    },
  };
}

export type ConfigProposals = ReturnType<typeof createConfigProposals>;
