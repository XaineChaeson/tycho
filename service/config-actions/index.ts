import { isSubscription, routerSubscriptions } from '../router-subscriptions.ts';
// Central aggregator & shared action types / readable-name resolver for Tycho's config registry.
// Wave A registers the 6 legacy operational tuning actions; Waves B1/B2/B3 append their modules here.
import type { ConfigDeliveryMode, ConfigDiffItem, ConfigDomain, ConfigProposalRecord, ConfigRiskLevel, ConfigRollbackMode, ConfigScope, Legacy6Kind } from '../../shared/config-parity.ts';
import { logicalAccountKey } from '../../shared/dispatch-slots.ts';
import { parsePoolLoginId } from '../../shared/node-pools.ts';
import type { Accounts } from '../accounts.ts';
import type { ExecutorUpdates } from '../executor-updates.ts';
import type { Logins } from '../logins.ts';
import type { LoginStore } from '../../runner/snapshot.ts';
import type { Machines } from '../machines.ts';
import type { Models } from '../models.ts';
import type { Nodes } from '../nodes.ts';
import type { QuotaReads } from '../quota-read.ts';
import type { Runner } from '../../runner/runner.ts';
import { ConfigConflict } from '../errors.ts';
import type { Ctx, Ledger } from '../ledger.ts';
import type { Settings } from '../settings.ts';
import type { Schema } from '../tool-schema.ts';
import { createChannelsActions } from './channels.ts';
import { createComputeAccountActions } from './compute-accounts.ts';
import { createComputeActions } from './compute.ts';
import { createComputeMachineActions } from './compute-machines.ts';
import { createComputePoolActions } from './compute-pools.ts';
import { createHostOpsActions } from './host-ops.ts';
import { createKnowledgeActions } from './knowledge.ts';
import { createProjectActions } from './project.ts';
import { createAgentPlacementActions } from './agent-placement.ts';
import { AGENT_TUNABLE_SETTINGS, createSettingsActions, type AgentTunableSettingKey } from './settings.ts';

export { AGENT_TUNABLE_SETTINGS, type AgentTunableSettingKey };

const BARE_ULID_RE = /\b[0-9A-HJKMNP-TV-Z]{26}\b/g;
const IS_ULID_RE = /^[0-9A-HJKMNP-TV-Z]{26}$/;
export const STALE_REVERT_ERROR = '相关配置已被后续修改，无法一键回滚此提案';

export class ProposalConfigConflict extends ConfigConflict {
  constructor(message: string) {
    super();
    this.message = message;
  }
}

export type ConfigRegistryLedger = Pick<
  Ledger,
  'getProject' | 'dispatchSlots' | 'setTierDispatchSlots' | 'projectDispatchSlots' | 'setProjectDispatchSlots'
  | 'loginPool' | 'listAccounts' | 'listMachineLogins' | 'loginStates'
  | 'setProjectRouter' | 'setLoginMaxRuns' | 'noteAction' | 'dispatchConfigVersion' | 'transaction'
  | 'getMachine' | 'projectMachines' | 'setProjectMachines'
  | 'setPause' | 'dispatchConditions' | 'getRestore' | 'confirmRestore'
  // Wave B2 project & lead surface: the console's own ledger writers, never re-implemented here.
  | 'createProject' | 'setProjectName' | 'setProjectIdentity' | 'projectIdentity' | 'setProjectCategory' | 'setProjectPinned'
  | 'reorderProjects' | 'renameProjectCategory' | 'updateSidebarGroups' | 'sidebarGroups' | 'deleteProject'
  | 'setProjectLogins' | 'setProjectDispatchOrder' | 'setProjectSources' | 'setProjectSpawnMachines'
  | 'setProjectGrants' | 'setProjectPaused' | 'setProjectArchived' | 'projectSources'
  | 'pinProjectFile' | 'deleteProjectFile' | 'getProjectFile' | 'listProjectFiles'
  | 'createLead' | 'updateLead' | 'activateLead' | 'retireLead' | 'revokeLeadAndMerge' | 'findLead' | 'listLeads'
  | 'setProjectPlacement' | 'agentPlacement' | 'hostMachine'
  // Wave B2 knowledge surface: skills, skill sources and the Git Wiki.
  | 'putSkillBinding' | 'skillRegistry' | 'skillSources' | 'wiki'
  // Wave B2 channels surface: triggers, IM group bindings, inbound sources.
  | 'createTrigger' | 'updateTrigger' | 'deleteTrigger' | 'restoreTrigger' | 'getTrigger'
  | 'createImGroupBinding' | 'updateImGroupBinding' | 'deleteImGroupBinding' | 'getImGroupBinding' | 'listImGroupBindings'
  | 'createInboundSource' | 'updateInboundSource' | 'setInboundEnabled' | 'deleteInboundSource'
  | 'restoreInboundSource' | 'getInboundSource' | 'listInboundSources'
  | 'projectDispatchOrder'
  // Wave B3 compute / accounts / machines surface: the ledger writers the console routes use.
  | 'getTask' | 'updateTask' | 'getInvite' | 'revokeInvite' | 'setMachineNote' | 'setMachineIsolationTrust'
  | 'endRest' | 'loginConfigVersion' | 'renameAccount' | 'getAccount' | 'getMachineLogin'
  | 'getMachineLoginById' | 'setLoginAlias'
> & Partial<Pick<
  Ledger,
  'configStore' | 'readConfigProposalsJson' | 'writeConfigProposalsJson' | 'loginAliases'
  | 'listProjects' | 'listMachines' | 'getTunables' | 'onChange' | 'nodePools' | 'computePool'
  | 'composerMachines' | 'jobWatermark' | 'noteJobWatermark' | 'repairStore'
  | 'listChanges' | 'listApprovals' | 'listRuns' | 'scopePaused'
>>;

export interface ConfigNameResolver {
  readonly loginLabel: (id: string) => string;
  readonly slotKeyLabel: (key: string) => string;
  readonly projectLabel: (id: string | null, fallbackName?: string | null) => string | null;
  readonly resolveText: (text: string, fallback: string) => string;
  readonly hasLogin: (key: string) => boolean;
}

export interface HostUpdateSnapshot {
  readonly current_version: string;
  readonly current_ledger?: number;
  readonly latest: { readonly version: string } | null;
  readonly last_checked_at?: string | null;
  readonly upgrading?: boolean;
}

// The existing host executors, handed in by `service/main.ts`: config actions forward to these
// instead of re-implementing pause, backup, release, update, replay or theme/locale storage.
export interface HostUpdateService {
  readonly status?: () => HostUpdateSnapshot;
  readonly checkNow?: () => Promise<unknown>;
  readonly applyUpdate?: (input: { version?: string; allowLedgerMigration?: boolean; actor: string }) => Promise<unknown>;
}

export type Lazy<T> = T | (() => T);

export interface HostOpsServices {
  readonly dataDir?: string;
  readonly backup?: Lazy<{ trigger: () => Promise<unknown> | unknown }>;
  readonly routerRestart?: () => Promise<unknown> | unknown;
  readonly releaseLaunch?: (runId: string, chosen: { name: string; sha256: string; bytes: number }, ctx: Ctx) => { started: boolean; version: string } | Promise<unknown>;
  readonly hostUpdate?: Lazy<HostUpdateService>;
  readonly replay?: Lazy<{ run: (input: unknown) => Promise<unknown> }>;
  readonly updateTargetLedger?: () => number | null;
  // Wave B2 channels: the live 企微 channel and the GitHub integration `service/http.ts` owns.
  // Both answer `null` when the feature is not configured on this host.
  readonly wecomReconnect?: () => unknown;
  readonly githubCheck?: () => Promise<unknown> | unknown;
  readonly log?: (line: string) => void;
  // Wave B3: the existing compute / account / machine services, handed in lazily because
  // `service/main.ts` assigns several of them after the registry is built. Every action reaches
  // them through these; none of them re-implements a console route.
  readonly accounts?: Lazy<Pick<Accounts, 'get' | 'put' | 'setCredential' | 'remove' | 'checkLine' | 'list' | 'accountLogins'>>;
  readonly logins?: Lazy<Pick<Logins, 'get' | 'putMachineLogin' | 'removeMachineLogin'>>;
  readonly models?: Lazy<Pick<Models, 'readLine' | 'refresh' | 'state'>>;
  readonly quota?: Lazy<Pick<QuotaReads, 'read' | 'readStale'>>;
  readonly runner?: Lazy<Pick<Runner, 'check' | 'checkMachine'>>;
  readonly machines?: Lazy<Pick<Machines, 'get' | 'list' | 'setNote' | 'setIsolationTrust' | 'getIsolationTrust'>>;
  readonly nodes?: Lazy<Pick<Nodes, 'send' | 'connected' | 'pendingJoins' | 'decide'> & Partial<Pick<Nodes, 'reportedExecutors'>>>;
  readonly executorUpdates?: Lazy<Pick<ExecutorUpdates, 'status' | 'refreshUpstream' | 'triggerUpdate' | 'setPolicy'> & Partial<Pick<ExecutorUpdates, 'queryOriginal'>>>;
}

export interface ConfigActionContext {
  readonly ledger: ConfigRegistryLedger;
  readonly settings: Pick<Settings, 'get' | 'set' | 'reset' | 'list'>;
  readonly logins: Pick<LoginStore, 'get' | 'list'>;
  readonly connected: (machineId: string) => boolean;
  readonly onRouterChanged?: () => void;
  readonly resolver: ConfigNameResolver;
  readonly ops?: HostOpsServices;
}

export interface NormalizedActionOutcome<TParams = Record<string, unknown>> {
  readonly params: TParams;
  readonly scope: ConfigScope;
  readonly projectId: string | null;
  readonly projectName: string | null;
  readonly before: unknown;
  readonly diff: ConfigDiffItem[];
  readonly summary: string;
  readonly beforeText: string;
  readonly afterText: string;
  readonly requiresRestart?: boolean;
  // A per-key/per-target policy override; the registry falls back to the spec's static values.
  readonly riskLevel?: ConfigRiskLevel;
  readonly delivery?: ConfigDeliveryMode;
  readonly allowAgentAutoApply?: boolean;
}

export interface ConfigActionSpec<TParams = Record<string, unknown>> {
  readonly actionId: string;
  readonly legacyKind?: Legacy6Kind;
  readonly domain: ConfigDomain;
  readonly riskLevel: ConfigRiskLevel;
  readonly delivery: ConfigDeliveryMode;
  readonly scope: ConfigScope;
  readonly rollbackMode: ConfigRollbackMode;
  readonly allowAgentAutoApply: boolean;
  // Whether a domain lead (not only the project's Router) may propose this action. Absent means
  // no: the console's own writer or the Router decides it, exactly as the HTTP route did.
  readonly allowLead?: boolean;
  readonly requiresRestart?: boolean;
  readonly title: string;
  readonly summary: string;
  readonly ulidFallback: string;
  readonly transactional?: boolean;
  readonly inputSchema: Schema;
  readonly targetKey: (params: TParams) => string;
  readonly readCurrent?: (ctx: ConfigActionContext, projectId: string | null) => unknown;
  readonly readState: (params: TParams, ctx: ConfigActionContext) => { ok: false } | { ok: true; version: string; before: unknown };
  readonly isStaleExtra?: (params: TParams, stateBefore: unknown, ctx: ConfigActionContext) => boolean;
  // Asked before the registry's generic secret guard, so an action may answer with the exact card
  // an Agent has to use instead (Wave B3: a raw account credential).
  readonly refuseParams?: (raw: Record<string, unknown>) => string | undefined;
  readonly normalize: (raw: Record<string, unknown>, callerProjectId: string | null, ctx: ConfigActionContext) => NormalizedActionOutcome<TParams>;
  readonly present?: (record: ConfigProposalRecord, resolver: ConfigNameResolver) => Partial<Pick<ConfigProposalRecord, 'summary' | 'before_text' | 'after_text'>>;
  readonly apply: (params: TParams, ctx: ConfigActionContext, actorCtx: Ctx) => void;
  readonly revert?: (params: TParams, before: unknown, ctx: ConfigActionContext, actorCtx: Ctx) => void;
}

export function createConfigNameResolver(ledger: ConfigRegistryLedger, logins: Pick<LoginStore, 'get' | 'list'>): ConfigNameResolver {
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
  // A machine is named the way the console names it (its own name, or the note/hostname when a
  // client joined under a bare registration id): proposal text never shows a registration id.
  const machineDisplayName = (machine: { id: string; host: string; note?: string | null }): string => (
    IS_ULID_RE.test(machine.id) ? (machine.note?.trim() || machine.host || machine.id) : machine.id
  );
  const machinesByKey = new Map<string, string>();
  for (const m of ledger.listMachines?.() ?? []) {
    const name = machineDisplayName(m);
    machinesByKey.set(m.uid, name);
    machinesByKey.set(m.id, name);
    if (m.nodeId) machinesByKey.set(m.nodeId, name);
  }
  const poolsById = new Map((ledger.nodePools?.listPools?.() ?? []).map((p) => [p.id, p.name]));
  const tryProject = (id: string) => { try { return ledger.getProject(id); } catch { return undefined; } };

  function lookupLogin(id: string): string | undefined {
    if (isSubscription(id)) return routerSubscriptions(ledger).get(id)?.name ?? '已选订阅';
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

export function createConfigActions(): readonly ConfigActionSpec<any>[] {
  return [
    ...createSettingsActions(), ...createComputeActions(), ...createComputeAccountActions(), ...createComputePoolActions(),
    ...createComputeMachineActions(), ...createHostOpsActions(),
    ...createProjectActions(), ...createKnowledgeActions(), ...createChannelsActions(),
    ...createAgentPlacementActions(),
  ];
}
