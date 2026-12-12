// A task route carries physical grant IDs. Logical-account grouping never confers a grant.
import { executorOf } from './review.ts';
import type { Executors, ModelInfo, Tier } from '../adapters/types.ts';
import type { Login } from '../runner/snapshot.ts';
import { compareVersions, versionOf } from '../adapters/version.ts';
import type { ExecutorIdentity } from '../shared/logins.ts';
import type { NodeExecutorReport, ReportedStatus } from '../shared/node-protocol.ts';
import { ownLoginHere, type Reported } from './executor-status.ts';
import type { Machine } from '../runner/snapshot.ts';
import { resolveTier } from '../shared/tiers.ts';
import type { TaskPrefer, TaskRouteEntry } from '../shared/tasks.ts';
import { InputError } from './errors.ts';
import { described, object, type Schema } from './tool-schema.ts';

export const TASK_ROUTE_SCHEMA: Schema = {
  type: 'array', description: '按顺序尝试本项目已启用的账号。account 取 list_logins 返回的 id，model 和 effort 取 include_models 目录。全部不可用时排队。',
  items: object({ account: described('登录名称'), model: described('单任务模型'), effort: described('该模型支持的强度') }, ['account']),
};

type RouteModel = ModelInfo & { provider?: string };
export type CatalogFor = (login: Login, tier?: string | null) => RouteModel[];

export function projectLoginCatalog(login: Login, executors: Executors, learned: ModelInfo[], local: RouteModel[]): RouteModel[] {
  if (login.machine || login.poolId) return local;
  const declared = login.provider && executors[login.executor]?.provider?.models(login.provider);
  return declared ?? learned;
}

export function machineReporter(read: (machineId: string) => NodeExecutorReport | null): Reported {
  return (machineId, executor) => {
    const report = read(machineId);
    const status = report?.executors.find(each => each.executor === executor);
    return report && status ? { ...status, asked_at: report.at } : null;
  };
}

export function localRouteCatalog(login: Login, tier: string | null, machines: Machine[], connected: (id: string) => boolean,
  reported: Reported, executors: Executors): RouteModel[] {
  const form = executors[login.executor]?.tierForm;
  const configured = form?.parse(resolveTier(tier, login)?.value.text ?? '')?.provider;
  const machineCatalog = (report: ReturnType<Reported>): RouteModel[] => {
    if (!report?.models) return [];
    if (!form?.fields.includes('provider')) return report.models.list;
    const route = configured || report.identity?.routeLabel;
    if (!route || !report.models.by_route || !Object.hasOwn(report.models.by_route, route)) return [];
    return report.models.by_route[route]!.map(model => ({ ...model, provider: route }));
  };
  if (login.machine) return machineCatalog(reported(login.machine, login.executor));
  if (!login.poolId) return [];
  const members = machines.filter(m => m.poolId === login.poolId && !m.leftAt && connected(m.id));
  return commonCatalog(members.map(m => reported(m.id, login.executor)).filter(ownLoginHere)
    .map(machineCatalog));
}

// A pool can send the same physical login to any eligible member. Only advertise the intersection.
function commonCatalog(lists: RouteModel[][]): RouteModel[] {
  if (lists.length < 2) return lists[0] ?? [];
  return lists[0]!.flatMap(model => {
    const peers = lists.slice(1).map(items => items.find(item => item.id === model.id && item.provider === model.provider));
    if (peers.some(peer => !peer)) return [];
    const { multimodal, ...common } = model;
    const image = [multimodal, ...peers.map(peer => peer?.multimodal)];
    return [{ ...common, ...(image.every(v => v === true) ? { multimodal: true } : image.includes(false) ? { multimodal: false } : {}), efforts: (model.efforts ?? []).filter(effort => peers.every(peer => peer?.efforts?.includes(effort))) }];
  });
}

export function routedLogin(login: Login, entry: TaskRouteEntry, tier: string | null, executors: Executors, catalog: CatalogFor): Login | undefined {
  const held = resolveTier(tier, login);
  if (!held) return undefined;
  if (entry.model === undefined && entry.effort === undefined) return login;
  const adapter = executors[login.executor];
  const form = adapter?.tierForm;
  const before = form?.parse(held.value.text);
  if (!form || !before) return undefined;
  const model = entry.model ?? before.model;
  const selected = catalog(login, tier).find(item => item.id === model);
  if (!selected || (entry.effort !== undefined && !selected.efforts?.includes(entry.effort))) return undefined;
  const inheritedEffort = before.model === model && selected.efforts?.includes(before.effort) ? before.effort : '';
  const effort = entry.effort ?? inheritedEffort;
  const provider = login.provider && adapter.provider ? adapter.provider.route(login.provider) : selected.provider ?? before.provider;
  const value = { ...held.value, text: form.render({ ...before, provider, model, effort }, held.value.text) };
  if (adapter.checkTier?.(value) || (login.provider && adapter.provider?.tierProblem(login.provider, value))) return undefined;
  return { ...login, tiers: { ...login.tiers, [held.from]: value } };
}

export function orderedRouteLogins(route: TaskRouteEntry[] | undefined, candidates: Login[], tier: string | null, executors: Executors, catalog: CatalogFor): Login[] {
  if (!route) return candidates;
  const byId = new Map(candidates.map(login => [login.id, login]));
  return route.flatMap(entry => {
    const candidate = byId.get(entry.account);
    const effective = candidate && routedLogin(candidate, entry, tier, executors, catalog);
    if (!effective) return [];
    byId.delete(entry.account);
    return [effective];
  });
}

export function withTaskRoute(prefer: TaskPrefer | null, route: TaskRouteEntry[] | undefined, pin: string | null | undefined,
  tier: string, lookup: (id: string) => Login | undefined, authorize: (id: string) => void, executors: Executors, catalog: CatalogFor): TaskPrefer | null {
  if (route === undefined) return prefer;
  if (!Array.isArray(route) || !route.length || pin) throw new InputError('route 需要至少一个账号，并与固定登录分开指定');
  for (const entry of route) {
    if (!entry || typeof entry.account !== 'string' || !entry.account.trim()
      || [entry.model, entry.effort].some(value => value !== undefined && (typeof value !== 'string' || !value.trim() || /[\u0000-\u001f\u007f]/.test(value)))) {
      throw new InputError('路由项需要有效的账号、模型及强度');
    }
    authorize(entry.account);
    const login = lookup(entry.account);
    if (!login || !routedLogin(login, entry, tier, executors, catalog)) throw new InputError('路由账号、模型或强度在本档不可用');
  }
  return { ...prefer, login_ids: prefer?.login_ids ?? [], reason: prefer?.reason ?? '', route };
}

export function taskPreference(
  prefer: { loginIds?: readonly string[]; reason?: string | null; executor?: string | null } | null | undefined,
  held: TaskPrefer | null, loginExists: (id: string) => boolean, loginName: (id: string) => string,
): TaskPrefer | null {
  if (prefer === undefined || prefer === null) return null;
  const given = prefer.loginIds;
  if (given !== undefined && !Array.isArray(given)) throw new InputError('优先名单里的登录编号不对');
  const ids = given === undefined ? [...(held?.login_ids ?? [])] : [...new Set(given)];
  for (const id of ids) {
    if (typeof id !== 'string' || id === '') throw new InputError('优先名单里的登录编号不对');
    if (!loginExists(id)) throw new InputError(`${loginName(id)} 不存在`);
  }
  const reason = prefer.reason === undefined
    ? (given === undefined ? held?.reason ?? '' : '')
    : (typeof prefer.reason === 'string' ? prefer.reason.trim() : '');
  const executor = prefer.executor === undefined
    ? held?.executor
    : (typeof prefer.executor === 'string' && prefer.executor.trim() !== '' ? prefer.executor.trim() : undefined);
  if (ids.length === 0 && executor === undefined && !held?.route) {
    // Naming neither leaves nothing to prefer. A caller that sent an empty list asked for
    // something; a bare clear of a preference that was never set is nothing to do.
    if (given !== undefined || prefer.executor === undefined) throw new InputError('优先名单至少要有一个登录，或指定一个偏好执行器');
    return null;
  }
  return { ...(held?.route ? { route: held.route } : {}), login_ids: ids, reason, ...(executor === undefined ? {} : { executor }) };
}

function sameReportedIdentity(account: ExecutorIdentity | undefined, reported: ExecutorIdentity | undefined): boolean {
  const fields = ['quotaOwner', 'organizationId'] as const;
  const comparable = fields.filter(key => account?.[key] && reported?.[key]);
  return comparable.length > 0 && comparable.every(key => account![key] === reported![key]);
}

export function accountMachineCatalog(executor: string, identity: ExecutorIdentity | undefined, machines: Machine[],
  read: (id: string) => NodeExecutorReport | null, connected: (id: string) => boolean) {
  let best: {
    connected: boolean; verified: boolean;
    semver: string | undefined;
    atMs: number;
    at: string;
    models: NonNullable<ReportedStatus['models']>['list'];
  } | null = null;
  for (const machine of machines) {
    const report = read(machine.id);
    const status = report?.executors.find((each) => each.executor === executor);
    if (!report || !status?.installed || !status.models || status.models.list.length === 0) continue;
    const candidate = {
      connected: connected(machine.id),
      verified: sameReportedIdentity(identity, status.identity),
      semver: status.version ? versionOf(status.version) : undefined,
      atMs: Number.isFinite(Date.parse(report.at)) ? Date.parse(report.at) : 0,
      at: report.at,
      models: status.models.list,
    };
    if (best === null) {
      best = candidate;
      continue;
    }
    if (candidate.verified !== best.verified) {
      if (candidate.verified) best = candidate;
      continue;
    }
    if (candidate.connected !== best.connected) {
      if (candidate.connected) best = candidate;
      continue;
    }
    if (candidate.semver && best.semver) {
      const cmp = compareVersions(candidate.semver, best.semver);
      if (cmp !== 0) {
        if (cmp > 0) best = candidate;
        continue;
      }
    } else if (candidate.semver && !best.semver) {
      best = candidate;
      continue;
    }
    if (candidate.atMs > best.atMs) best = candidate;
  }
  return best === null ? null : { models: best.models, at: best.at, verified: best.verified };
}

// The model a round's tier asked for, read the way its executor writes a tier: what an
// executor that does not name its model ran is that one, and recorded as the tier's word.
export function tierModelOf(snapshotJson: string, executors: Executors): string | undefined {
  const snapshot = JSON.parse(snapshotJson) as { tier_value?: Tier };
  const executor = executorOf(snapshotJson);
  if (executor === undefined || snapshot.tier_value?.kind !== 'content') return undefined;
  const model = executors[executor]?.tierForm?.parse(snapshot.tier_value.text)?.model.trim();
  return model === undefined || model === '' ? undefined : model;
}
