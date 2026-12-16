// Centralized cross-domain TanStack Query invalidation bus (`QueryBus`).
// Mutations declare which domain facts they changed instead of hand-coding scattered
// `client.invalidateQueries(...)` lists that forget Overview, Sidebar, Decisions, or Accounts.
import { desktopDeviceKey, desktopDevicesListQuery } from './desktop-device';
import { matchQuery, type Query, type QueryClient, type QueryKey } from '@tanstack/react-query';
import {
  accountsOnlyQuery,
  accountsQuery,
  approvalsQuery,
  overviewQuery,
  PAGE,
  projectsQuery,
  settingsQuery,
  sidebarProjectsQuery,
  SKILLS,
  stateQuery,
  taskQuery,
  tasksQuery,
  triggersQuery,
  WIKI,
} from './queries.ts';

export type QueryDomain =
  | 'tasks'
  | 'overview'
  | 'files'
  | 'projects'
  | 'projectRuntime'
  | 'approvals'
  | 'sign-in'
  | 'accounts'
  | 'machines'
  | 'quota'
  | 'leads'
  | 'triggers'
  | 'knowledge'
  | 'settings'
  | 'state'
  | 'usage'
  | 'allPage';

export interface InvalidateScope {
  taskId?: string;
  projectId?: string;
  leadId?: string | null;
}

const QUOTA_QUERY_KEY: QueryKey = [PAGE, 'quota'];
const USAGE_QUERY_KEY: QueryKey = [PAGE, 'usage'];
const UNASSIGNED_QUERY_KEY: QueryKey = [PAGE, 'unassigned'];
const COMPETENCE_QUERY_KEY: QueryKey = [PAGE, 'competence'];

function conversationKey(scope: InvalidateScope): QueryKey {
  const prefix = [PAGE, 'conversation'];
  if (!scope.projectId) return prefix;
  return scope.leadId === undefined ? [...prefix, scope.projectId] : [...prefix, scope.projectId, scope.leadId];
}

const projectKey = (name: string, scope: InvalidateScope): QueryKey =>
  scope.projectId ? [PAGE, name, scope.projectId] : [PAGE, name];

function endedTaskKeys(scope: InvalidateScope): QueryKey[] {
  const prefix = [PAGE, 'ended-tasks'];
  if (!scope.projectId) return [prefix];
  const project = [...prefix, scope.projectId];
  return [
    [...prefix, ''],
    ...(scope.leadId === undefined ? [project] : [[...project, ''], [...project, scope.leadId ?? 'root']]),
  ];
}

function keysForDomain(domain: QueryDomain, scope: InvalidateScope): QueryKey[] {
  switch (domain) {
    case 'files':
      return ['project-files', 'v1-file-catalog'].map((name) => projectKey(name, scope));
    case 'tasks':
      return [
        tasksQuery.queryKey, sidebarProjectsQuery.queryKey, ...endedTaskKeys(scope),
        scope.taskId ? taskQuery(scope.taskId).queryKey : [PAGE, 'task'],
        scope.taskId ? [PAGE, 'v1-dispatch-diagnostics', scope.taskId] : [PAGE, 'v1-dispatch-diagnostics'],
        projectKey('v1-file-catalog', scope), projectKey('composer-references', scope),
      ];
    case 'overview':
      return [overviewQuery.queryKey, UNASSIGNED_QUERY_KEY];
    case 'projects':
      return [
        projectsQuery.queryKey,
        scope.projectId ? [...desktopDeviceKey, scope.projectId] : desktopDeviceKey,
        ...keysForDomain('projectRuntime', scope),
      ];
    case 'projectRuntime':
      return [conversationKey(scope), ...keysForDomain('files', scope)];
    case 'approvals':
      // A Worker's Task card also lives in the Task page read: the same decision is a fact
      // of one Task, so a scoped approval invalidation takes that one Task read with it.
      return scope.taskId
        ? [approvalsQuery.queryKey, sidebarProjectsQuery.queryKey, taskQuery(scope.taskId).queryKey]
        : [approvalsQuery.queryKey, sidebarProjectsQuery.queryKey];
    case 'sign-in':
      return [[PAGE, 'sign-in']];
    case 'accounts':
      return [accountsQuery.queryKey, accountsOnlyQuery.queryKey, QUOTA_QUERY_KEY];
    case 'machines':
      return [accountsQuery.queryKey, accountsOnlyQuery.queryKey, [PAGE, 'node-joins'], [PAGE, 'executor-updates'], [PAGE, 'update-center-machines'],
        desktopDeviceKey, desktopDevicesListQuery.queryKey];
    case 'quota':
      return [QUOTA_QUERY_KEY, accountsQuery.queryKey, accountsOnlyQuery.queryKey, overviewQuery.queryKey];
    case 'leads':
      return scope.projectId
        ? [[PAGE, 'project-leads', scope.projectId], conversationKey(scope)]
        : [[PAGE, 'project-leads']];
    case 'triggers':
      return scope.projectId ? [triggersQuery(scope.projectId).queryKey] : [[PAGE, 'triggers']];
    case 'knowledge':
      // A write in one room may change a shared page; the vault, not the writer's project,
      // determines which readers see that content or gain/lose access to a pinned revision.
      return [
        WIKI, SKILLS, ...['v1-wiki-pages', 'v1-wiki-page', 'v1-wiki-search', 'v1-wiki-lint', 'wiki-commits', 'skill-sources'].map(name => [PAGE, name]),
        ...['project-collaboration', 'project-context-preview', 'composer-references'].map(name => projectKey(name, scope)),
      ];
    case 'settings':
      return [settingsQuery.queryKey, [PAGE, 'v1-settings-internal']];
    case 'state':
      return [stateQuery.queryKey];
    case 'usage':
      return [USAGE_QUERY_KEY, COMPETENCE_QUERY_KEY, QUOTA_QUERY_KEY];
    case 'allPage':
      return [[PAGE]];
  }
}

// Invalidation matches by prefix: a key already under another key collected here
// (`[PAGE]` covers every `[PAGE, ...]`) is read again by that one alone. Keeping both
// would cancel and restart the same in-flight query twice in one burst.
function coveredByAnother(keys: readonly QueryKey[], key: QueryKey, index: number): boolean {
  return keys.some((other, otherIndex) =>
    otherIndex !== index
    && other.length < key.length
    && other.every((part, partIndex) => Object.is(part, key[partIndex])));
}

export function collectDomainQueryKeys(
  domains: readonly QueryDomain[],
  scope: InvalidateScope = {},
): QueryKey[] {
  const seen = new Set<string>();
  const out: QueryKey[] = [];
  for (const domain of domains) {
    for (const key of keysForDomain(domain, scope)) {
      const fingerprint = JSON.stringify(key);
      if (seen.has(fingerprint)) continue;
      seen.add(fingerprint);
      out.push(key);
    }
  }
  return out.filter((key, index) => !coveredByAnother(out, key, index));
}

// TanStack normally reuses a pending first fetch. A reconnect or revocation
// must replace it even when the old snapshot has not reached the cache yet.
const replaceOnFirstRead = new Set<string>([
  'project-leads', 'task', 'ended-tasks', accountsQuery.queryKey[1]!, accountsOnlyQuery.queryKey[1]!,
]);

function needsFreshSnapshot({ queryKey: [domain, name], state }: Query): boolean {
  return state.data === undefined && (
    domain === tasksQuery.queryKey[0] || domain === approvalsQuery.queryKey[0]
    || domain === desktopDeviceKey[0] || domain === desktopDevicesListQuery.queryKey[0]
    || (domain === PAGE && typeof name === 'string' && replaceOnFirstRead.has(name))
  );
}

function cancelPendingSnapshots(client: QueryClient, matches: (query: Query) => boolean): void {
  void client.cancelQueries({
    type: 'active', fetchStatus: 'fetching',
    predicate: query => needsFreshSnapshot(query) && matches(query),
  });
}

export function refreshLiveQueries(client: QueryClient, matches: (query: Query) => boolean): void {
  cancelPendingSnapshots(client, matches);
  void client.invalidateQueries({ predicate: matches });
}

export async function invalidateDomains(
  client: QueryClient,
  domains: readonly QueryDomain[],
  scope: InvalidateScope = {},
): Promise<void> {
  const keys = collectDomainQueryKeys(domains, scope);
  cancelPendingSnapshots(client, query => keys.some(queryKey => matchQuery({ queryKey }, query)));
  await Promise.all(keys.map((queryKey) => client.invalidateQueries({ queryKey })));
}
