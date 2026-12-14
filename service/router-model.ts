import { statSync } from 'node:fs';
import { executionCheck } from './router-context-launch.ts';
import { accountCredentialFile } from './secrets.ts';
import { createLogins } from './logins.ts';
import type { Executors } from '../adapters/types.ts';
import {
  createLeadRoute, checkNodeLeadRouteNegotiation, requiresLeadRouteV1, sameLeadRouteProvider, sameLeadRouteStamp,
  LeadRouteError, type LeadRouteStamp,
} from '../shared/lead-route.ts';
import type { Nodes } from './nodes.ts';
import type { routerTargetReader, routerScopeChoice } from './router-target-reader.ts';
import { requireLeadAccess, requireSideAsk, registeredExecutors, isRouterExecutor, registeredAdapter } from '../adapters/access.ts';
import { tooOld, versionOf } from '../adapters/version.ts';
import type { Login, LoginStore } from '../runner/snapshot.ts';
import type { ModelInfo, Tier } from '../shared/adapter-types.ts';
import type { NodeExecutorReport } from '../shared/node-protocol.ts';
import { t } from '../shared/i18n.ts';
import { modelFields, type ChatIssue, type RouterModel, type RouterModelView } from '../shared/router-model.ts';
import { resolveTier } from '../shared/tiers.ts';
import { credentialRejected, type AccountRecord, loginRefused, type Ledger } from './ledger.ts';
import type { RouterLaunch } from './session-host.ts';
import { routerTierProblem } from './router-quota-target.ts';
import { inForce } from './settings.ts';
import { routedLogin } from './task-route.ts';

export function requestedModel(executor: string, tier?: Tier | null) {
  const fields = registeredAdapter(executor)?.tierForm?.parse(tier?.text ?? '');
  return modelFields(fields?.model, fields?.effort);
}

// A blank router tier means native defaults. Render only the explicit fields in that case.
export function routerModelTier(login: Login, tier: string, selection: RouterModel | null, models: ModelInfo[]) {
  if (!selection) return resolveTier(tier, login)?.value;
  const base: Login = tier ? login : { ...login, tiers: { standard: { kind: 'content', text: '' } } };
  const key = tier || 'standard';
  const routed = routedLogin(base, { account: login.id, ...selection }, key, registeredExecutors([login.executor]), () => models);
  const value = routed && resolveTier(key, routed)?.value;
  if (!value || routerTierProblem(login.executor, key, value)) return;
  const rendered = requestedModel(login.executor, value);
  if (
    (selection.model && selection.model !== rendered.model) ||
    (selection.effort && selection.effort !== rendered.effort)
  )
    return;
  return value;
}

export function usesMachineCatalog(login: Login) {
  return !login.machine && !login.provider && registeredAdapter(login.executor)?.listModels?.({ token: 'present' }).kind === 'command';
}

export function freshRouterFacts(ledger: Ledger, now = Date.now()) {
  const maxAge = inForce(ledger.getTunables(), 'models.refreshMs');
  return (at?: string | null) => !!at && Math.abs(now - Date.parse(at)) < maxAge;
}

export function routerModelPlan(
  ledger: Ledger,
  project: string,
  login: Login | undefined,
  tier: string,
  selection: RouterModel | null,
  machine: string | null | undefined,
  report?: NodeExecutorReport | null,
  includeModels = false,
): RouterModelView {
  const inherited = login ? requestedModel(login.executor, resolveTier(tier, login)?.value) : {};
  const empty = { selection, inherited, requested: selection ?? inherited, models: [] };
  const blocked = (issue: ChatIssue) => ({
    ...empty, issue, problem: t(issue),
    ...(['chat.issue.scope', 'chat.issue.grant', 'chat.issue.target'].includes(issue)
      ? { inherited: {}, requested: selection ?? {} } : {}),
  });
  if (!machine) return blocked('chat.issue.target');
  if (
    !login ||
    !isRouterExecutor(login.executor) ||
    (selection?.executor && selection.executor !== login.executor) ||
    login.poolId ||
    login.credential === 'missing' ||
    !ledger.loginPool({ project_id: project }, true).ids.includes(login.id) ||
    (login.machine && login.machine !== machine)
  )
    return blocked('chat.issue.grant');
  const executor = registeredAdapter(login.executor)!;
  const state = ledger.loginState(login.id);
  if (loginRefused(state, ledger.accountCredentialRef(login.id))) return blocked('chat.issue.auth');
  const status = report?.executors.find(row => row.executor === login.executor);
  const fresh = freshRouterFacts(ledger);
  if (
    !ledger.composerMachines(project).some(row => row.id === machine && !row.poolId && !row.drainAt) ||
    ledger.getMachine(machine)?.scope?.executors?.includes(login.executor) === false
  ) return blocked('chat.issue.scope');
  if (!report) return blocked('chat.issue.missing');
  if (!fresh(report.at)) return blocked('chat.issue.stale');
  if (!status) return blocked('chat.issue.executor');
  if (!status.installed) return blocked('chat.issue.install');
  if (!status.version || !versionOf(status.version)) return blocked('chat.issue.version');
  if (status.unusable || (executor.minVersion && tooOld(executor.minVersion, status.version)))
    return blocked('chat.issue.upgrade');
  if (login.machine && status.logged_in !== true)
    return blocked(status.logged_in === false ? 'chat.issue.signedOut' : 'chat.issue.login');
  if (!login.machine && status.credential?.adopted === false) return blocked('chat.issue.credential');
  const declared = login.provider && executor.provider?.models(login.provider);
  if (!login.machine && !declared && !fresh(state.models_at)) return blocked('chat.issue.catalog');
  const catalog = login.machine ? status.models?.list : ledger.routeCatalog(login, tier);
  const local = status.models?.list;
  const needsLocal = usesMachineCatalog(login);
  const models = (catalog ?? []).flatMap(item => {
    if (!includeModels && item.id !== (selection?.model ?? inherited.model)) return [];
    if (item.hidden || !modelFields(item.id, undefined).model) return [];
    const peer = needsLocal ? local?.find(other => other.id === item.id && !other.hidden) : item;
    if (!peer) return [];
    const efforts = (item.efforts ?? []).filter(
      effort =>
        peer.efforts?.includes(effort) &&
        modelFields(undefined, effort).effort &&
        routerModelTier(login, tier, { model: item.id, effort }, [item]),
    );
    return routerModelTier(login, tier, { model: item.id }, [item]) ? [{ id: item.id, efforts }] : [];
  });
  if (!catalog?.length || (includeModels && !models.length))
    return blocked((login.machine || needsLocal) && !local?.length ? 'chat.issue.local' : 'chat.issue.empty');
  const value = routerModelTier(login, tier, selection, models);
  return {
    ...empty,
    models,
    version: status.version,
    requested: value ? requestedModel(login.executor, value) : empty.requested,
    problem: selection && !value ? '当前登录或机器不支持所选模型或推理强度，请重新选择或恢复默认' : null,
  };
}

// Read-only selection. Only inspection or an authorized launch may ask for a secret.
export interface Binding {
  account: string;
  target?: RouterLaunch['target'];
  executor: string;
  // The tier the settings name, as the account can run it: a place on the machine, or
  // the executor's own text. Null when no tier is named, or the account cannot run that
  // one (light can use the login's standard content).
  tier: Tier | null;
  credentialRef: string | null;
  // Why what is saved cannot be started, in words for the owner; null when it can.
  problem: string | null;
}

export function driverModelKey(
  ledger: Ledger,
  login: Login | undefined,
  target: {
    machineUid?: string;
    model_view?: RouterModelView;
    problem: string | null;
    requested?: RouterModel;
    tier: string | null;
  },
) {
  return JSON.stringify([
    target.machineUid,
    ...(login && managedRoute(login.executor) ? [ledger.loginConfigVersion(login.id)] : []),
    login?.id,
    login?.executor,
    target.tier,
    target.problem,
    target.requested,
    target.model_view?.version,
    login && ledger.accountCredentialRef(login.id),
    login && ledger.quotaGeneration(login.id),
    login && resolveTier(target.tier, login)?.value,
  ]);
}

export function runtimeReceipt(spec: RouterLaunch, actual?: RouterModel, version?: string | null) {
  const executor = spec.executor ?? 'claude';
  return {
    executor,
    requested: requestedModel(executor, spec.tier),
    confirmed: modelFields(actual?.model, actual?.effort),
    ...(version && versionOf(version) ? { version: versionOf(version) } : {}),
  };
}

export function globalTierChanged(choice: { account: string; tier: string }, logins: LoginStore, launch: RouterLaunch) {
  if (!launch.account || choice.account !== launch.account) return false;
  const login = logins.get(launch.account);
  return !!login && resolveTier(choice.tier, login)?.value.text !== launch.tier?.text;
}

// accounts.get/list read the secret file to report status. A selection may check only its metadata.
export function routerLogins(ledger: Ledger, executors: Executors, dataDir: string) {
  const view = (account: AccountRecord): AccountRecord => {
    const ref = ledger.accountCredentialRef(account.id);
    const file = ref && statSync(accountCredentialFile(dataDir, ref), { throwIfNoEntry: false });
    const credential = !file || !file.isFile() || !file.size ? 'missing'
      : credentialRejected(ledger.loginState(account.id), ref) ? 'rejected' : 'set';
    return { ...account, credential };
  };
  const accounts = {
    get(id: string) { const account = ledger.getAccount(id); return account && view(account); },
    list: () => ledger.listAccounts().map(view),
  };
  return createLogins({ ledger, executors, accounts });
}

export const managedRoute = (executor?: string | null) =>
  requiresLeadRouteV1(executor ? registeredAdapter(executor) : undefined);

interface ManagedLaunchSources {
  ledger: Ledger;
  logins: LoginStore;
  nodes: Pick<Nodes, 'reportedExecutors' | 'reportedCapabilities'> & Partial<Pick<Nodes, 'reportedIsolation'>>;
  choice: (project: string, lead: string | null) => ReturnType<typeof routerScopeChoice>;
  target: ReturnType<typeof routerTargetReader>;
  locate: (executor: string) => { command: string; args: string[]; found?: string };
  credential: (account: string, lease: boolean) =>
    Promise<{ value: string; ref: string } | undefined> | { value: string; ref: string } | undefined;
}

// Do not close over a launch, its projection, the account object or a leased credential.
function routeGuard(read: () => Pick<RouterLaunch, 'tier' | 'loginVersion' | 'loginGeneration' | 'credentialRef'> &
  { key: string; route: { stamp: LeadRouteStamp } }, key: string, stamp: LeadRouteStamp, sideLead?: string | null) {
  let valid = true;
  return (spec?: RouterLaunch, supplied?: LeadRouteStamp, requestedSideLead?: string | null) => {
    if (!valid) return false;
    try {
      const now = read();
      valid = now.key === key && sameLeadRouteStamp(now.route.stamp, stamp)
        && (!spec || (requestedSideLead === sideLead && sameLeadRouteStamp(supplied, stamp) && spec.loginVersion === now.loginVersion
          && spec.credentialRef === now.credentialRef && spec.loginGeneration === now.loginGeneration
          && spec.tier?.kind === 'content' && spec.tier.text === now.tier?.text));
    } catch { valid = false; }
    return valid;
  };
}

export function watchRoute(ledger: Ledger, current: () => boolean, revoked?: () => void) {
  return ledger.onChange(({ actions }) => {
    if (actions.some(action => /^(account|project|lead|machine|setting|pause|dispatch|login|router)[._]/.test(action))
      && !current()) revoked?.();
  });
}

// The selected member can lose its grant while credentials or context are loading.
export async function whilePreparing<T>(ledger: Ledger, spec: RouterLaunch, work: () => Promise<T>) {
  if (!spec.routeCurrent) return work();
  const release = watchRoute(ledger, spec.routeCurrent);
  try { return await work(); }
  finally { release(); }
}

// Validate the stored text before an override can discard unrecognized patches or duplicate selectors.
export function managedTier(login: Login, key: string, selection: RouterModel | null, models: ModelInfo[]): Tier | undefined {
  const adapter = registeredAdapter(login.executor);
  const raw = resolveTier(key, login)?.value;
  if (!raw || !adapter?.checkRouterTier || !adapter.tierForm || adapter.checkRouterTier(raw)) return;
  const resolved = routerModelTier(login, key, selection, models);
  if (!resolved || adapter.checkRouterTier(resolved)) return;
  const fields = adapter.tierForm.parse(resolved.text);
  if (fields) return { kind: 'content', text: adapter.tierForm.render(fields, '') };
}

export function managedLauncher(sources: ManagedLaunchSources) {
  const { ledger, logins, nodes } = sources;
  const authorize = executionCheck({ ledger, reportedIsolation: nodes.reportedIsolation });
  return async (project: string, lead: string | null, machine?: string, side = false): Promise<RouterLaunch> => {
    const refuse = (): never => { throw new LeadRouteError('stamp_mismatch'); };
    function read() {
      const choice = sources.choice(project, lead);
      const target = sources.target(project, lead, choice);
      const { executor, account_id: account } = target;
      const id = machine ?? ledger.hostMachine();
      const uid = machine ? target.machineUid : ledger.hostMachineUid();
      const { degraded, recovering } = ledger.dispatchConditions();
      if (!account || !id || !uid || ledger.getMachine(id)?.uid !== uid || !isRouterExecutor(executor)
        || target.problem || target.mode !== (machine ? 'machine' : 'host') || target.machineId !== machine
        || ledger.policy.isScopePaused(project, lead) || degraded || recovering
        || (lead !== null && ledger.findLead(lead)?.state !== 'active')) return refuse();
      const loginVersion = ledger.loginConfigVersion(account);
      const credentialRef = ledger.accountCredentialRef(account);
      const loginGeneration = ledger.quotaGeneration(account);
      const login = logins.get(account);
      const adapter = registeredAdapter(executor);
      const provider = adapter?.provider;
      if (!loginVersion || !credentialRef || !login?.provider || login.machine || login.poolId || login.executor !== executor
        || !provider?.leadRouteV1 || !adapter?.tierForm || !adapter.checkRouterTier) return refuse();
      const access = ledger.agentPlacement(project, lead).local_access;
      if (side) {
        if (machine) return refuse();
        requireSideAsk(executor);
      } else if (machine) {
        const caps = nodes.reportedCapabilities(machine);
        if (caps.lead_turns !== true || checkNodeLeadRouteNegotiation({ requiresRouteV1: true, nodeLeadRouteV1Cap: caps.lead_route_v1 }).action === 'queue')
          throw new LeadRouteError('route_required');
        requireLeadAccess(executor, access, caps.controller_turns);
      } else requireLeadAccess(executor, access);
      const selection = target.model_view?.selection ?? null;
      const plan = routerModelPlan(ledger, project, login, choice.tier, selection, id, nodes.reportedExecutors(id));
      const tier = managedTier(login, choice.tier, selection, plan.models);
      const checked = provider.check(login.provider);
      if (machine && (!plan.version || adapter.lead?.verifyRemoteInstallation?.(uid, plan.version) !== true)) return refuse();
      if (plan.problem || !tier?.text || !requestedModel(executor, tier).model || routerTierProblem(executor, choice.tier, tier)
        || 'problem' in checked || !sameLeadRouteProvider(login.provider, checked.provider) || provider.tierProblem(checked.provider, tier)) return refuse();
      const built = createLeadRoute({ executor, loginId: account, provider: provider.leadRouteV1(checked.provider, tier) });
      if (!built.ok || ledger.loginConfigVersion(account) !== loginVersion) return refuse();
      const key = JSON.stringify([choice, account, executor, id, uid, target.cwd, selection, tier, plan.version,
        loginVersion, credentialRef, loginGeneration, ledger.agentPlacement(project, lead),
        ledger.policy.pauseEpochTokenFor(project, lead), ledger.effectiveProjectGrants(project, lead)]);
      return { key, route: built.value, account, executor, target, loginVersion, credentialRef, loginGeneration,
        tier: Object.freeze({ ...tier }), executorVersion: plan.version, modelSelection: selection ?? undefined };
    }
    try {
      const { key, ...selected } = read();
      const current = routeGuard(read, key, selected.route.stamp, side ? lead : undefined);
      const message = side ? undefined : ledger.peekNextMessage(project, lead);
      function launchReady() {
        if (side) return true;
        const next = ledger.peekNextMessage(project, lead);
        if (!message || !next || next.id !== message.id || next.attempt_seq !== message.attempt_seq
          || next.project_id !== project || next.lead_id !== lead) return false;
        const { auth } = authorize({ projectId: project, leadId: lead }, next, { executor, machineId: machine });
        return auth.decision === 'standard_trusted' && auth.origin !== 'external';
      }
      const { executor, account } = selected;
      const found = machine ? undefined : sources.locate(executor);
      const argv = Object.freeze(found ? [found.command, ...found.args] : [executor]);
      const verify = registeredAdapter(executor)?.lead?.verifyInstallation;
      let trusted = !!verify;
      const routeCurrent: NonNullable<RouterLaunch['routeCurrent']> = (...args) => {
        try {
          trusted = trusted && registeredAdapter(executor)?.lead?.verifyInstallation === verify
            && (!!machine || verify?.(argv) === true);
          return trusted && current(...args);
        } catch { trusted = false; return false; }
      };
      if (!launchReady() || !routeCurrent()) return refuse();
      const release = watchRoute(ledger, routeCurrent);
      try {
        const credential = await sources.credential(account, !!registeredAdapter(executor)?.credentialLease);
        if (!credential?.value || credential.ref !== selected.credentialRef || !launchReady() || !routeCurrent()) return refuse();
        return Object.freeze({ ...selected, expectedStamp: selected.route.stamp, routeCurrent, launchReady, token: credential.value, accountName: selected.target.account_name ?? undefined,
          claude: [...argv], path: found?.found });
      } finally { release(); }
    } catch (error) {
      if (error instanceof LeadRouteError) throw new LeadRouteError(error.code);
      // An adapter or credential reader may include its input in the exception.
      return refuse();
    }
  };
}

export function legacyToken(selected: Binding, read: (id: string) => { value: string; ref: string } | undefined) {
  if (!selected.account || !selected.credentialRef || managedRoute(selected.executor)) return;
  const credential = read(selected.account);
  if (!credential?.value || credential.ref !== selected.credentialRef) throw new LeadRouteError('login_mismatch');
  return credential.value;
}

export const bindingKey = ({ account, tier, credentialRef, problem }: Binding): string =>
  JSON.stringify({ account, tier, credentialRef, problem });

export function projectBindingReader(
  ledger: Ledger, logins: LoginStore, choice: ManagedLaunchSources['choice'],
  quota: (id: string, lead: string | null) => ReturnType<ManagedLaunchSources['target']> | undefined,
  binding: (project: string, lead: string | null) => Binding,
) {
  return (id: string, lead: string | null = null) => {
    const target = quota(id, lead);
    if (target?.model_view) return driverModelKey(ledger, target.account_id ? logins.get(target.account_id) : undefined, target);
    const configured = choice(id, lead);
    if (configured.source === 'global' && !target && !managedRoute(logins.get(configured.account)?.executor)) return null;
    const selected = binding(id, lead);
    return JSON.stringify([bindingKey(selected), selected.executor, ledger.quotaGeneration(selected.account),
      ...(managedRoute(selected.executor) ? [ledger.loginConfigVersion(selected.account)] : [])]);
  };
}
