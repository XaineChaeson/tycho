import { registeredExecutors, isRouterExecutor, registeredAdapter } from '../adapters/access.ts';
import { versionOf } from '../adapters/version.ts';
import type { Login, LoginStore } from '../runner/snapshot.ts';
import type { ModelInfo, Tier } from '../shared/adapter-types.ts';
import type { NodeExecutorReport } from '../shared/node-protocol.ts';
import { t } from '../shared/i18n.ts';
import { modelFields, type ChatIssue, type RouterModel, type RouterModelView } from '../shared/router-model.ts';
import { resolveTier } from '../shared/tiers.ts';
import { loginRefused, type Ledger } from './ledger.ts';
import type { RouterLaunch } from './session-host.ts';
import { hostExecutorAvailable, routerTierProblem } from './router-quota-target.ts';
import { freshModelFacts, includesChoice, modelEnvironment, modelOption, prepareModel } from './model-options.ts';
export { freshModelFacts as freshRouterFacts } from './model-options.ts';

export function requestedModel(executor: string, tier?: Tier | null) {
  const fields = registeredAdapter(executor)?.tierForm?.parse(tier?.text ?? '');
  return modelFields(fields?.model, fields?.effort);
}

// A blank router tier means native defaults. Render only the explicit fields in that case.
function prepareRouterModel(login: Login, tier: string) {
  const base: Login = tier ? login : { ...login, tiers: { standard: { kind: 'content', text: '' } } };
  const key = tier || 'standard';
  const resolve = prepareModel(base, key, registeredExecutors([login.executor]));
  return (selection: RouterModel, models: ModelInfo[]) => {
    const result = resolve({ account: login.id, ...selection }, () => models);
    if (result && !routerTierProblem(login.executor, key, result.value)) return result;
  };
}

export function routerModelTier(login: Login, tier: string, selection: RouterModel | null, models: ModelInfo[]) {
  return selection ? prepareRouterModel(login, tier)(selection, models)?.value : resolveTier(tier, login)?.value;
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
  host = false,
): RouterModelView {
  const inherited = login ? requestedModel(login.executor, resolveTier(tier, login)?.value) : {};
  const empty = { selection, inherited, requested: selection ?? inherited, models: [] };
  const blocked = (issue: ChatIssue) => ({
    ...empty, issue, problem: t(issue),
    ...(['chat.issue.scope', 'chat.issue.grant', 'chat.issue.target'].includes(issue)
      ? { inherited: {}, requested: selection ?? {} } : {}),
  });
  const standalone = host && machine === undefined;
  if (!machine && !standalone) return blocked(host ? 'chat.issue.host' : 'chat.issue.target');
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
  if (login.credential === 'rejected' || loginRefused(ledger.loginState(login.id), ledger.accountCredentialRef(login.id))) return blocked('chat.issue.auth');
  const status = report?.executors.find(row => row.executor === login.executor);
  const fresh = freshModelFacts(ledger);
  if (standalone) {
    const range = ledger.projectMachines(project);
    if (range.machines.length || range.gone) return blocked('chat.issue.scope');
    if (!hostExecutorAvailable(login.executor, ledger)) return blocked('chat.issue.host');
  } else {
    if (!machine || !ledger.composerMachines(project).some(row => row.id === machine && !row.poolId && !row.drainAt) ||
      ledger.getMachine(machine)?.scope?.executors?.includes(login.executor) === false) return blocked('chat.issue.scope');
    if (!report) return blocked('chat.issue.missing');
    if (!fresh(report.at)) return blocked('chat.issue.stale');
  }
  const env = modelEnvironment(ledger, login, fresh, standalone ? 'host' :
    status && { ...status, asked_at: report?.at });
  if (env.issue) return blocked(env.issue);
  const catalog = login.machine ? status?.models?.list : ledger.routeCatalog(login, tier);
  const id = selection?.model ?? inherited.model;
  const resolve = prepareRouterModel(login, tier);
  const models = (catalog ?? []).flatMap(item => {
    if (!includeModels && item.id !== id) return [];
    const option = modelOption(item, effort => {
      const result = resolve({ model: item.id, effort }, [item]);
      return !!result && env.accepts(result.actual);
    });
    return option ? [option] : [];
  });
  if (!catalog?.length || (includeModels && !models.length))
    return blocked(login.machine && !catalog?.length ? 'chat.issue.local' : 'chat.issue.empty');
  const result = selection && models.some(m => m.id === id && includesChoice(m, selection.effort))
    ? resolve(selection, models) : undefined;
  return {
    ...empty,
    models,
    ...(status?.version && { version: status.version }),
    requested: result?.actual ?? empty.requested,
    problem: selection && !result ? '当前登录或机器不支持所选模型或推理强度，请重新选择或恢复默认' : null,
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
