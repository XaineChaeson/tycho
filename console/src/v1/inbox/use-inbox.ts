import { useEffect, useMemo, useReducer } from 'react';
import { useQuery } from '@tanstack/react-query';
import { api } from '@/lib/api';
import { archivedProjectIds } from '@/lib/projects';
import { approvalsQuery, configProposalsQuery, nodeJoinsQuery, overviewQuery, PAGE, projectsQuery, tasksQuery } from '@/lib/queries';
import type { InboxIncident, Message, OutboxFailure } from '@/lib/types';
import { projectInbox } from './inbox-projection';
import type { InboxSelection } from './inbox-model';
import { useInboxMarks } from './triage-state';

const unassignedQuery = {
  queryKey: [PAGE, 'unassigned'],
  queryFn: async ({ signal }: { signal: AbortSignal }) => (await api<{ messages: Message[] }>('/api/messages/unassigned', { signal })).messages,
};
const historyQuery = {
  queryKey: [...overviewQuery.queryKey, 'inbox-history'],
  queryFn: ({ signal }: { signal: AbortSignal }) => api<{ outbox: OutboxFailure[]; incidents: InboxIncident[] }>('/api/inbox/history', { signal }),
};

export function useInbox({ sidebarArchived, includeHistory = false }: { sidebarArchived?: Set<string>; includeHistory?: boolean } = {}) {
  const page = !sidebarArchived;
  const cards = useQuery(approvalsQuery);
  const overview = useQuery(overviewQuery);
  const listing = useQuery(tasksQuery);
  const projects = useQuery({ ...projectsQuery, enabled: page });
  const joins = useQuery(nodeJoinsQuery);
  const proposals = useQuery(configProposalsQuery);
  const messages = useQuery({ ...unassignedQuery, enabled: page, retry: false });
  const history = useQuery({ ...historyQuery, enabled: includeHistory, retry: false });
  const marks = useInboxMarks();
  const [tick, advance] = useReducer((n: number) => n + 1, 0);

  const sources = useMemo(() => {
    const ov = overview.data;
    // The dedicated collection wins when a refresh overlaps an older overview snapshot.
    const decisions = new Map([...(ov?.recent_decisions ?? []), ...(ov?.approvals ?? []), ...(cards.data ?? [])].map(card => [card.id, card]));
    const activeIncidents = new Map([...(history.data?.incidents ?? []), ...(ov?.active_breakers ?? [])].map(incident => [incident.id, incident]));
    return {
      approvals: [...decisions.values()],
      tasks: [...(ov?.held ?? []), ...(listing.data?.tasks ?? []), ...(listing.data?.children ?? [])],
      joins: joins.data ?? [],
      proposals: proposals.data?.proposals ?? [],
      devices: ov?.pending_devices ?? [],
      incidents: [...activeIncidents.values()],
      archived: sidebarArchived ?? archivedProjectIds(projects.data ?? []),
      failures: ov?.outbox?.failures ?? ov?.state?.outbox?.failures ?? [],
      resolved: history.data?.outbox ?? [],
    };
  }, [cards.data, overview.data, listing.data, projects.data, joins.data, proposals.data, history.data, sidebarArchived]);

  const lanes = useMemo(() => projectInbox(sources, marks, Date.now()), [sources, marks, tick]);
  useEffect(() => {
    if (!Number.isFinite(lanes.nextChange)) return;
    const timer = window.setTimeout(advance, Math.min(2_147_483_647, Math.max(0, lanes.nextChange - Date.now())));
    return () => clearTimeout(timer);
  }, [lanes.nextChange, tick]);

  const unassigned = useMemo<InboxSelection[]>(() =>
    (messages.data ?? []).map(message => ({ kind: 'unassigned', id: message.id, message })), [messages.data]);
  const queries = [cards, overview, listing, joins, proposals, ...(page ? [messages, projects] : []), ...(includeHistory ? [history] : [])];
  return { ...lanes, projects: projects.data ?? [], unassigned, loading: queries.some(q => q.isPending),
    error: queries.find(q => q.error)?.error ?? null, refetch: () => Promise.all(queries.map(q => q.refetch())) };
}
