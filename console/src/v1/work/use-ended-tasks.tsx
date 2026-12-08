import { useInfiniteQuery } from '@tanstack/react-query';
import { useMemo } from 'react';
import { api, messageOf } from '@/lib/api';
import { useI18n } from '@/lib/i18n';
import { PAGE } from '@/lib/queries';
import type { Task } from '@/lib/types';
import { V1Button } from '../primitives';

type EndedPage = { works: Task[]; children: Task[]; next: string | null; total: number };

export function useEndedTasks(project: string, lead: string, search: string, enabled: boolean) {
  const words = search.trim();
  const query = useInfiniteQuery({
    queryKey: [PAGE, 'ended-tasks', project, lead, words],
    enabled,
    initialPageParam: null as string | null,
    queryFn: ({ pageParam, signal }) => {
      const params = new URLSearchParams({ limit: '50' });
      if (project) params.set('project', project);
      if (lead) params.set('lead', lead);
      if (words) params.set('q', words);
      if (pageParam) params.set('after', pageParam);
      return api<EndedPage>(`/api/tasks/ended?${params}`, { signal });
    },
    getNextPageParam: page => page.next,
  });
  const tasks = useMemo(() => query.data?.pages.flatMap(page => [...page.works, ...page.children]) ?? [], [query.data]);
  return { query, tasks, enabled };
}

export function EndedPageStatus({ history }: { history: ReturnType<typeof useEndedTasks> }) {
  const { t } = useI18n();
  if (!history.enabled) return null;
  const { query } = history;
  if (query.error) return <p role="alert" className="p-2 text-xs">{messageOf(query.error)}</p>;
  if (query.isPending) return <p role="status" className="p-2 text-xs">{t('common.loading')}</p>;
  if (!query.hasNextPage) return null;
  return <V1Button size="xs" disabled={query.isFetchingNextPage} onClick={() => void query.fetchNextPage()}>{t('tsk.workList.loadMore')}</V1Button>;
}
