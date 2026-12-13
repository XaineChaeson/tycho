import { useEffect, useMemo, useReducer } from 'react';
import { useInfiniteQuery, useQuery } from '@tanstack/react-query';
import { api } from '@/lib/api';
import { archivedProjectIds } from '@/lib/projects';
import { actionCardsQuery, approvalsQuery, configProposalsQuery, nodeJoinsQuery, overviewQuery, PAGE, projectsQuery, tasksQuery } from '@/lib/queries';
import type { InboxIncident, Message, OutboxFailure } from '@/lib/types';
import { projectInbox } from './inbox-projection';
import type { InboxSelection } from './inbox-model';
import { useInboxMarks } from './triage-state';

interface InboxHistoryPage {
  outbox: OutboxFailure[];
  incidents: InboxIncident[];
  has_more?: boolean;
  next_cursor?: string | null;
}

const unassignedQuery = {
  queryKey: [PAGE, 'unassigned'],
  queryFn: async ({ signal }: { signal: AbortSignal }) => (await api<{ messages: Message[] }>('/api/messages/unassigned', { signal })).messages,
};

export function useInbox({ sidebarArchived, includeHistory = false }: { sidebarArchived?: Set<string>; includeHistory?: boolean } = {}) {
  const page = !sidebarArchived;
  const cards = useQuery(approvalsQuery);
  const overview = useQuery(overviewQuery);
  const listing = useQuery(tasksQuery);
  const projects = useQuery({ ...projectsQuery, enabled: page });
  const joins = useQuery(nodeJoinsQuery);
  const actions = useQuery(actionCardsQuery());
  const proposals = useQuery(configProposalsQuery);
  const messages = useQuery({ ...unassignedQuery, enabled: page, retry: false });
  const history = useInfiniteQuery({
    queryKey: [...overviewQuery.queryKey, 'inbox-history'],
    initialPageParam: null as string | null,
    queryFn: ({ pageParam, signal }) => api<InboxHistoryPage>(
      pageParam ? `/api/inbox/history?cursor=${encodeURIComponent(pageParam)}` : '/api/inbox/history',
      { signal },
    ),
    getNextPageParam: (lastPage) => (lastPage.has_more && lastPage.next_cursor ? lastPage.next_cursor : undefined),
    enabled: includeHistory,
    retry: false,
  });
  const marks = useInboxMarks();
  const [tick, advance] = useReducer((n: number) => n + 1, 0);

  const historyOutbox = useMemo(() => {
    const map = new Map<string, OutboxFailure>();
    for (const slice of history.data?.pages ?? []) {
      for (const item of slice.outbox ?? []) map.set(item.id, item);
    }
    return [...map.values()];
  }, [history.data?.pages]);

  const historyIncidents = useMemo(() => {
    const map = new Map<string, InboxIncident>();
    for (const slice of history.data?.pages ?? []) {
      for (const item of slice.incidents ?? []) map.set(item.id, item);
    }
    return [...map.values()];
  }, [history.data?.pages]);

  const sources = useMemo(() => {
    const ov = overview.data;
    // The dedicated collection wins when a refresh overlaps an older overview snapshot.
    const decisions = new Map([...(ov?.recent_decisions ?? []), ...(ov?.approvals ?? []), ...(cards.data ?? [])].map(card => [card.id, card]));
    const activeIncidents = new Map([...historyIncidents, ...(ov?.active_breakers ?? [])].map(incident => [incident.id, incident]));
    return {
      approvals: [...decisions.values()],
      tasks: [...(ov?.held ?? []), ...(listing.data?.tasks ?? []), ...(listing.data?.children ?? [])],
      joins: joins.data ?? [],
      actionCards: actions.data?.cards ?? [],
      proposals: proposals.data?.proposals ?? [],
      devices: ov?.pending_devices ?? [],
      incidents: [...activeIncidents.values()],
      archived: sidebarArchived ?? archivedProjectIds(projects.data ?? []),
      failures: ov?.outbox?.failures ?? ov?.state?.outbox?.failures ?? [],
      resolved: historyOutbox,
    };
  }, [cards.data, overview.data, listing.data, projects.data, joins.data, proposals.data, actions.data, historyIncidents, historyOutbox, sidebarArchived]);

  const lanes = useMemo(() => projectInbox(sources, marks, Date.now()), [sources, marks, tick]);
  useEffect(() => {
    if (!Number.isFinite(lanes.nextChange)) return;
    const timer = window.setTimeout(advance, Math.min(2_147_483_647, Math.max(0, lanes.nextChange - Date.now())));
    return () => clearTimeout(timer);
  }, [lanes.nextChange, tick]);

  const unassigned = useMemo<InboxSelection[]>(() =>
    (messages.data ?? []).map(message => ({ kind: 'unassigned', id: message.id, message })), [messages.data]);
  const queries = [cards, overview, listing, joins, proposals, actions, ...(page ? [messages, projects] : []), ...(includeHistory ? [history] : [])];
  return {
    ...lanes,
    cards, overview,
    projects: projects.data ?? [],
    unassigned,
    loading: queries.some(q => q.isPending),
    error: queries.find(q => q.error)?.error ?? null,
    refetch: () => Promise.all(queries.map(q => q.refetch())),
    hasMoreHistory: Boolean(history.hasNextPage),
    loadingMoreHistory: history.isFetchingNextPage,
    loadMoreHistory: () => history.fetchNextPage(),
  };
}
