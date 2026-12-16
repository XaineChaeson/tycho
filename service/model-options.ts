// Keep the grant, adapter render and target check together until a complete choice passes.
import { registeredAdapter } from '../adapters/access.ts';
import { tooOld, versionOf } from '../adapters/version.ts';
import type { Executors, ModelInfo } from '../adapters/types.ts';
import type { Login } from '../runner/snapshot.ts';
import type { ReportedStatus } from '../shared/node-protocol.ts';
import { modelFields, type ChatIssue, type ModelOption, type RouterModel } from '../shared/router-model.ts';
import type { TaskRouteEntry } from '../shared/tasks.ts';
import { resolveTier } from '../shared/tiers.ts';
import type { Ledger } from './ledger.ts';
import { inForce } from './settings.ts';
import { prepareRoute, type CatalogFor } from './task-route.ts';

export function prepareModel(login: Login, tier: string | null, executors: Executors) {
  const resolve = prepareRoute(login, tier, executors);
  return (entry: TaskRouteEntry, catalog: CatalogFor) => {
    const effective = resolve(entry, catalog);
    const value = effective && resolveTier(tier, effective)?.value;
    if (!effective || !value) return;
    const fields = executors[login.executor]?.tierForm?.parse(value.text);
    const actual = modelFields(fields?.model, fields?.effort);
    if (!actual.model || (entry.model && entry.model !== actual.model) ||
      (entry.effort && entry.effort !== actual.effort)) return;
    return { effective, value, actual };
  };
}

export function usesMachineCatalog(login: Login) {
  return !login.machine && !login.poolId && !login.provider &&
    registeredAdapter(login.executor)?.listModels?.({ token: 'present' }).kind === 'command';
}

export function freshModelFacts(ledger: Pick<Ledger, 'getTunables'>, now = Date.now()) {
  const maxAge = inForce(ledger.getTunables(), 'models.refreshMs');
  return (at?: string | null) => !!at && Math.abs(now - Date.parse(at)) < maxAge;
}

type Environment = { issue?: ChatIssue; accepts: (choice: RouterModel) => boolean };
const deny = (issue: ChatIssue): Environment => ({ issue, accepts: () => false });
const allow: Environment = { accepts: () => true };

// The Host command is checked by the placement owner. It proves no node facts.
export function modelEnvironment(ledger: Ledger, login: Login, fresh: ReturnType<typeof freshModelFacts>,
  target: ReportedStatus | 'host' | null | undefined): Environment {
  const adapter = registeredAdapter(login.executor);
  if (!adapter) return deny('chat.issue.executor');
  if (target !== 'host') {
    if (!target || target.executor !== login.executor) return deny('chat.issue.executor');
    if (!fresh(target.asked_at)) return deny('chat.issue.stale');
    if (!target.installed) return deny('chat.issue.install');
    if (!target.version || !versionOf(target.version)) return deny('chat.issue.version');
    if (target.unusable || (adapter.minVersion && tooOld(adapter.minVersion, target.version)))
      return deny('chat.issue.upgrade');
    if (login.machine || login.poolId) return target.logged_in === true ? allow :
      deny(target.logged_in === false ? 'chat.issue.signedOut' : 'chat.issue.login');
    if (target.credential?.adopted === false) return deny('chat.issue.credential');
  } else if (login.machine || login.poolId || !ledger.accountCredentialRef(login.id)) return deny('chat.issue.grant');
  if (login.provider && adapter.provider?.models(login.provider)) return allow;
  if (!fresh(ledger.loginState(login.id).models_at)) return deny('chat.issue.catalog');
  if (target === 'host' || !usesMachineCatalog(login)) return allow;
  const local = new Map(target.models?.list.filter(m => !m.hidden).map(m => [m.id, m]));
  if (!local.size) return deny('chat.issue.local');
  return { accepts: ({ model, effort }) => {
    const item = model && local.get(model);
    return !!item && (!effort || !!item.efforts?.includes(effort));
  } };
}

export function modelOption(item: ModelInfo, accepts: (effort?: string) => boolean): ModelOption | undefined {
  if (item.hidden || !modelFields(item.id, undefined).model) return;
  const efforts = [...new Set(item.efforts)].filter(e => modelFields(undefined, e).effort && accepts(e));
  const optional = accepts();
  if (!optional && !efforts.length) return;
  const defaultEffort = item.defaultEffort && efforts.includes(item.defaultEffort) ? item.defaultEffort : undefined;
  return { id: item.id, efforts, ...(defaultEffort && { defaultEffort }), ...(!optional && { requiresEffort: true }) };
}

export function includesChoice(option: ModelOption, effort?: string) {
  return effort === undefined ? !option.requiresEffort : !!option.efforts?.includes(effort);
}

export function modelGroups() {
  const groups = new Map<string, Map<string, ModelOption>>();
  return {
    add(executor: string, option: ModelOption) {
      let models = groups.get(executor);
      if (!models) groups.set(executor, models = new Map());
      const previous = models.get(option.id);
      if (!previous) models.set(option.id, { ...option });
      else {
        previous.efforts = [...new Set([...(previous.efforts ?? []), ...(option.efforts ?? [])])];
        if (option.defaultEffort !== previous.defaultEffort) delete previous.defaultEffort;
        if (!option.requiresEffort) delete previous.requiresEffort;
      }
    },
    list: () => Array.from(groups, ([executor, models]) => ({ executor, models: [...models.values()] })),
  };
}
