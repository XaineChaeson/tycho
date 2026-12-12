import { ADAPTERS, isRouterExecutor } from '../adapters/all.ts';
import { tooOld, versionOf } from '../adapters/version.ts';
import type { Login, LoginStore } from '../runner/snapshot.ts';
import type { ModelInfo, Tier } from '../shared/adapter-types.ts';
import type { NodeExecutorReport } from '../shared/node-protocol.ts';
import { modelFields, type RouterModel, type RouterModelView } from '../shared/router-model.ts';
import { resolveTier } from '../shared/tiers.ts';
import { loginRefused, type Ledger } from './ledger.ts';
import type { RouterLaunch } from './session-host.ts';
import { routerTierProblem } from './router-quota-target.ts';
import { inForce } from './settings.ts';
import { routedLogin } from './task-route.ts';

export function requestedModel(executor: string, tier?: Tier | null) {
  const fields = ADAPTERS[executor]?.tierForm?.parse(tier?.text ?? '');
  return modelFields(fields?.model, fields?.effort);
}

// A blank router tier means native defaults. Render only the explicit fields in that case.
export function routerModelTier(login: Login, tier: string, selection: RouterModel | null, models: ModelInfo[]) {
  if (!selection) return resolveTier(tier, login)?.value;
  const base: Login = tier ? login : { ...login, tiers: { standard: { kind: 'content', text: '' } } };
  const key = tier || 'standard';
  const routed = routedLogin(base, { account: login.id, ...selection }, key, ADAPTERS, () => models);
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
  const blocked = (problem: string) => ({ ...empty, problem });
  if (
    !login ||
    !isRouterExecutor(login.executor) ||
    (selection?.executor && selection.executor !== login.executor) ||
    login.poolId ||
    login.credential === 'missing' ||
    !ledger.loginPool({ project_id: project }, true).ids.includes(login.id) ||
    (login.machine && login.machine !== machine)
  )
    return blocked('当前位置没有已获授权的负责人登录');
  const executor = ADAPTERS[login.executor]!;
  const state = ledger.loginState(login.id);
  if (loginRefused(state, ledger.accountCredentialRef(login.id))) return blocked('负责人登录已失效，请重新登录');
  const status = report?.executors.find(row => row.executor === login.executor);
  const fresh = freshRouterFacts(ledger);
  if (
    !machine ||
    !fresh(report?.at) ||
    !status?.installed ||
    !status.version ||
    !versionOf(status.version) ||
    status.unusable ||
    (executor.minVersion && tooOld(executor.minVersion, status.version)) ||
    (login.machine ? status.logged_in !== true : status.credential?.adopted === false) ||
    !ledger.composerMachines(project).some(row => row.id === machine && !row.poolId && !row.drainAt) ||
    ledger.getMachine(machine)?.scope?.executors?.includes(login.executor) === false
  ) {
    return blocked('运行机器或执行器版本尚未核实，请刷新机器探测');
  }
  const declared = login.provider && executor.provider?.models(login.provider);
  if (!login.machine && !declared && !fresh(state.models_at)) return blocked('账号模型目录缺失或已过期，请刷新账号');
  const catalog = login.machine ? status.models?.list : ledger.routeCatalog(login, tier);
  const local = status.models?.list;
  const needsLocal =
    !login.machine && !login.provider && executor.listModels?.({ token: 'present' }).kind === 'command';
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
    return blocked('当前机器没有可核实的模型目录，请刷新账号和机器探测');
  const value = routerModelTier(login, tier, selection, models);
  return {
    ...empty,
    models,
    version: status.version,
    requested: value ? requestedModel(login.executor, value) : empty.requested,
    problem: selection && !value ? '当前登录或机器不支持所选模型或推理强度，请重新选择或恢复默认' : null,
  };
}

// Everything the Router runs as, as the settings and the account stand at this moment:
// the account it is bound to, or this machine's own login and the executor's own
// default tier. Read at each use, so no page or launch holds a copy. The token is the
// account's; it goes to a process environment and nowhere else.
export interface Binding {
  account: string;
  target?: RouterLaunch['target'];
  executor: string;
  // The tier the settings name, as the account can run it: a place on the machine, or
  // the executor's own text. Null when no tier is named, or the account cannot run that
  // one (light can use the login's standard content).
  tier: Tier | null;
  token: string;
  // The number the ledger gives the token named above, or null for none. A number,
  // not the token: it is what tells one token from another after the fact.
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
