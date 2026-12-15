import { useInfiniteQuery, useQueryClient, type QueryClient, type QueryKey } from '@tanstack/react-query';
import { useEffect, useMemo, useRef } from 'react';
import { ApiError, api, messageOf } from '@/lib/api';
import { useI18n } from '@/lib/i18n';
import { PAGE } from '@/lib/queries';
import type { Task } from '@/lib/types';
import { V1Button } from '../primitives';

type EndedPage = { works: Task[]; children: Task[]; next: string | null; total: number };

export function isAccessRevokedError(error: unknown): boolean {
  return error instanceof ApiError && (error.status === 401 || error.status === 403);
}

// Scrub cached payloads on 401/403 while keeping error state intact (no refetch loop),
// and cancel any overlapping in-flight sibling fetches without reverting to pre-revocation data.
export function purgeRevokedQueryData(client: QueryClient, queryKeys: readonly QueryKey[]): void {
  for (const queryKey of queryKeys) {
    void client.cancelQueries({ queryKey }, { revert: false, silent: true });
    for (const query of client.getQueryCache().findAll({ queryKey })) {
      if (query.state.data !== undefined) {
        query.setState({ data: undefined, dataUpdatedAt: 0 });
      }
    }
  }
}

export function useEndedTasks(project: string, lead: string, search: string, enabled: boolean, from?: number, to?: number) {
  const client = useQueryClient();
  const words = search.trim();
  const queryKey = useMemo<QueryKey>(() => [PAGE, 'ended-tasks', project, lead, words, from, to], [project, lead, words, from, to]);
  const query = useInfiniteQuery({
    queryKey,
    enabled,
    initialPageParam: null as string | null,
    queryFn: ({ pageParam, signal }) => {
      const params = new URLSearchParams({ limit: '50' });
      if (project) params.set('project', project);
      if (lead) params.set('lead', lead);
      if (words) params.set('q', words);
      if (Number.isFinite(from)) params.set('from', new Date(from!).toISOString());
      if (Number.isFinite(to)) params.set('to', new Date(to!).toISOString());
      if (pageParam) params.set('after', pageParam);
      return api<EndedPage>(`/api/tasks/ended?${params}`, { signal });
    },
    getNextPageParam: page => page.next,
  });
  const revoked = isAccessRevokedError(query.error);
  useEffect(() => {
    if (revoked) purgeRevokedQueryData(client, [queryKey]);
  }, [revoked, client, queryKey]);
  const tasks = useMemo(
    () => (revoked ? [] : query.data?.pages.flatMap(page => [...page.works, ...page.children]) ?? []),
    [revoked, query.data],
  );
  // Track task IDs fetched via ended pagination so `useStableTasks` appends paged rows at the tail
  // without reordering already-rendered rows or clearing live `pendingNewIds`.
  const scopeKey = `${project}|${lead}|${words}|${from ?? ''}|${to ?? ''}|${enabled}`;
  const seenScopeRef = useRef(scopeKey);
  const pageCountRef = useRef(0);
  const appendedRef = useRef<Set<string>>(new Set());
  const pages = revoked ? undefined : query.data?.pages;
  const appendedIds = useMemo(() => {
    if (seenScopeRef.current !== scopeKey) {
      seenScopeRef.current = scopeKey;
      pageCountRef.current = 0;
      appendedRef.current = new Set();
    }
    const count = pages?.length ?? 0;
    if (count > pageCountRef.current && pages) {
      const next = new Set(appendedRef.current);
      for (let i = pageCountRef.current; i < count; i++) {
        const page = pages[i];
        if (!page) continue;
        for (const item of [...page.works, ...page.children]) next.add(item.id);
      }
      pageCountRef.current = count;
      appendedRef.current = next;
    }
    return appendedRef.current;
  }, [pages, scopeKey]);
  return { query, tasks, enabled, appendedIds, revoked: enabled && revoked };
}

export function EndedPageStatus({ history }: { history: ReturnType<typeof useEndedTasks> }) {
  const { t } = useI18n();
  if (!history.enabled) return null;
  const { query } = history;
  if (query.error) return <p role="alert" className="text-xs text-[var(--state-failed)]">{messageOf(query.error)}</p>;
  if (query.isPending) return <p role="status" className="text-xs text-[var(--fg-tertiary)]">{t('common.loading')}</p>;
  if (!query.hasNextPage) return null;
  return (
    <V1Button
      size="xs"
      disabled={query.isFetchingNextPage}
      onClick={() => void query.fetchNextPage()}
    >
      {t('tsk.workList.loadMore')}
    </V1Button>
  );
}
