// Centralized cross-domain TanStack Query invalidation bus (`QueryBus`).
// Mutations declare which domain facts they changed instead of hand-coding scattered
// `client.invalidateQueries(...)` lists that forget Overview, Sidebar, Decisions, or Accounts.
import type { QueryClient, QueryKey } from '@tanstack/react-query';
import {
  accountsOnlyQuery,
  accountsQuery,
  approvalsQuery,
  overviewQuery,
  PAGE,
  projectsQuery,
  settingsQuery,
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
  | 'projects'
  | 'approvals'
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
}

const QUOTA_QUERY_KEY: QueryKey = [PAGE, 'quota'];
const USAGE_QUERY_KEY: QueryKey = [PAGE, 'usage'];
const UNASSIGNED_QUERY_KEY: QueryKey = [PAGE, 'unassigned'];
const COMPETENCE_QUERY_KEY: QueryKey = [PAGE, 'competence'];

function keysForDomain(domain: QueryDomain, scope: InvalidateScope): QueryKey[] {
  switch (domain) {
    case 'tasks':
      return scope.taskId
        ? [tasksQuery.queryKey, taskQuery(scope.taskId).queryKey]
        : [tasksQuery.queryKey, [PAGE, 'task']];
    case 'overview':
      return [overviewQuery.queryKey, UNASSIGNED_QUERY_KEY];
    case 'projects':
      return scope.projectId
        ? [projectsQuery.queryKey, [PAGE, 'conversation', scope.projectId], [PAGE, 'project-files', scope.projectId]]
        : [projectsQuery.queryKey];
    case 'approvals':
      // A Worker's Task card also lives in the Task page read: the same decision is a fact
      // of one Task, so a scoped approval invalidation takes that one Task read with it.
      return scope.taskId
        ? [approvalsQuery.queryKey, taskQuery(scope.taskId).queryKey]
        : [approvalsQuery.queryKey];
    case 'accounts':
      return [accountsQuery.queryKey, accountsOnlyQuery.queryKey, QUOTA_QUERY_KEY];
    case 'machines':
      return [accountsQuery.queryKey, accountsOnlyQuery.queryKey, [PAGE, 'node-joins'], [PAGE, 'executor-updates'], [PAGE, 'update-center-machines']];
    case 'quota':
      return [QUOTA_QUERY_KEY, accountsQuery.queryKey, accountsOnlyQuery.queryKey, overviewQuery.queryKey];
    case 'leads':
      return scope.projectId
        ? [[PAGE, 'project-leads', scope.projectId], [PAGE, 'conversation', scope.projectId]]
        : [[PAGE, 'project-leads']];
    case 'triggers':
      return scope.projectId ? [triggersQuery(scope.projectId).queryKey] : [[PAGE, 'triggers']];
    case 'knowledge':
      return [WIKI, SKILLS];
    case 'settings':
      return [settingsQuery.queryKey];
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

export async function invalidateDomains(
  client: QueryClient,
  domains: readonly QueryDomain[],
  scope: InvalidateScope = {},
): Promise<void> {
  const keys = collectDomainQueryKeys(domains, scope);
  await Promise.all(keys.map((queryKey) => client.invalidateQueries({ queryKey })));
}
