// Centralized cross-domain TanStack Query invalidation bus (`QueryBus`).
// Mutations declare which domain facts they changed instead of hand-coding scattered
// `client.invalidateQueries(...)` lists that forget Overview, Sidebar, Decisions, or Accounts.
import type { QueryClient, QueryKey } from '@tanstack/react-query';
import {
  accountsOnlyQuery,
  accountsQuery,
  approvalsQuery,
  KNOWLEDGE,
  overviewQuery,
  PAGE,
  projectsQuery,
  settingsQuery,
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
      return [approvalsQuery.queryKey];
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
      return [KNOWLEDGE, WIKI];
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
  return out;
}

export async function invalidateDomains(
  client: QueryClient,
  domains: readonly QueryDomain[],
  scope: InvalidateScope = {},
): Promise<void> {
  const keys = collectDomainQueryKeys(domains, scope);
  await Promise.all(keys.map((queryKey) => client.invalidateQueries({ queryKey })));
}
