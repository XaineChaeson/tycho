// Every read of the console, by the key its answer is kept under. The side column, the
// question cards and the banner are read by the shell; what is under PAGE belongs to
// the page in view. Whatever is on screen is read again when the service says the ledger
// changed (live.ts); only what the ledger does not keep (whether a machine is connected,
// the self-check, the service's own state, what a Run is doing now) is also read on a clock.
import type { QueryClient } from '@tanstack/react-query';
import { api } from './api.ts';
import { EMPTY_SIDEBAR_GROUPS, type SidebarGroupsConfig } from '@shared/agent-identity.ts';
import type { ComposerReferenceCatalogue } from '@shared/composer-references.ts';
import type { AssembledContext } from './context-preview';
import type { ExecutorFleetStatus } from '@shared/executor-updates.ts';
import type { AccountsAndMachines, Approval, ConfigProposalsPage, Conversation, DoctorCheck, HostUpdateStatus, ImGroupsPage, InboundPage, Overview, PendingJoin, Project, ProjectCollaborationPage, ProjectFileSummary, ProjectGroupsPage, ProjectLead, ProjectRootRuntime, ServiceState, SettingsPage, SkillSource, SkillsPage, Task, TaskPage, TriggersPage, WikiConsolePage } from './types.ts';

// How often a read of what no event tells of is made again.
export const POLL_MS = 15_000;
export const PAGE = 'page';
export const desktopDeviceKey = ['desktop-device'] as const;
export const desktopDevicesListKey = ['desktop-devices'] as const;

export const tasksQuery = {
  queryKey: ['tasks'],
  queryFn: ({ signal }: { signal: AbortSignal }) => api<{ tasks: Task[]; children?: Task[]; ended_counts?: Record<string, number> }>('/api/tasks?top=1', { signal }),
};

export const approvalsQuery = {
  queryKey: ['approvals'],
  // These reads are the ones a settled decision re-reads: the cancelling signal reaches
  // the browser's own request, so a superseded read stops instead of landing after it.
  queryFn: async ({ signal }: { signal: AbortSignal }) => (await api<{ approvals: Approval[] }>('/api/approvals', { signal })).approvals,
};

export const stateQuery = {
  queryKey: ['state'],
  queryFn: () => api<ServiceState>('/api/state'),
  refetchInterval: POLL_MS,
};

export const overviewQuery = {
  queryKey: [PAGE, 'overview'],
  queryFn: ({ signal }: { signal: AbortSignal }) => api<Overview>('/api/overview', { signal }),
  refetchInterval: POLL_MS,
};

export type Doctor = { checks: DoctorCheck[]; failure?: undefined } | { failure: string; checks?: undefined };

// The self-check rides along with the overview. That it cannot be read is a line of its
// own, never the overview's failure.
export const doctorQuery = {
  queryKey: [PAGE, 'doctor'],
  queryFn: (): Promise<Doctor> => api<{ checks: DoctorCheck[] }>('/api/doctor').catch((error: Error) => ({ failure: error.message })),
  refetchInterval: POLL_MS,
};

// With the Router as it is now, which the ledger does not keep: on the clock too.
export const settingsQuery = {
  queryKey: [PAGE, 'settings'],
  queryFn: () => api<SettingsPage>('/api/settings'),
  refetchInterval: POLL_MS,
};

type RawAccountsPayload = Omit<AccountsAndMachines, 'machines' | 'pools' | 'invites'>;
type RawMachinesPayload = Pick<AccountsAndMachines, 'machines' | 'stale_registrations' | 'pools' | 'invites' | 'fleet_counts' | 'host_version' | 'host_machine' | 'public_url'>;

// Coalesce concurrent requests initiated in the same synchronous JS tick (e.g. Shell's
// `accountsOnlyQuery` + page's `accountsQuery` mounting or invalidating together), while
// never coalescing a fresh post-mutation refetch onto an older still-in-flight read.
function coalesceSameTick<T>(fn: () => Promise<T>): () => Promise<T> {
  let pending: Promise<T> | null = null;
  return () => {
    if (pending === null) {
      pending = fn();
      queueMicrotask(() => { pending = null; });
    }
    return pending;
  };
}

const fetchRawAccounts = coalesceSameTick(() => api<RawAccountsPayload>('/api/accounts'));
export const fetchRawMachines = coalesceSameTick(() => api<RawMachinesPayload>('/api/machines'));

// A slower machine list must not overwrite a newer lightweight read after reconnect.
// Keep only request identity, scoped to this QueryClient.
const latestAccountsRead = new WeakMap<QueryClient, symbol>();

// The console's two pages of logins and machines (账号 and 机器) read the same service
// answer: one query, so a page come to from the other one is already answered.
export const accountsQuery = {
  queryKey: [PAGE, 'accounts-and-machines'],
  queryFn: async ({ client, signal }: { client: QueryClient; signal?: AbortSignal }): Promise<AccountsAndMachines> => {
    const read = Symbol();
    latestAccountsRead.set(client, read);
    const [accounts, machines] = await Promise.all([fetchRawAccounts(), fetchRawMachines()]);
    const merged: AccountsAndMachines = { ...accounts, ...machines };
    if (!signal?.aborted && latestAccountsRead.get(client) === read) {
      const queryKey = accountsOnlyQuery.queryKey;
      void client.cancelQueries({ queryKey, exact: true });
      client.setQueryData(queryKey, merged);
    }
    return merged;
  },
  refetchInterval: POLL_MS,
};

// Lightweight accounts/quota query for chrome widgets (e.g. Shell `AccountQuotaPopover`):
// reads backend SSOT `logical_accounts` from `/api/accounts` alone without polling `/api/machines`.
// Falls back to `/api/machines` only for legacy payloads lacking `logical_accounts`.
export const accountsOnlyQuery = {
  queryKey: [PAGE, 'accounts-only'],
  queryFn: async ({ client }: { client: QueryClient }): Promise<AccountsAndMachines> => {
    latestAccountsRead.set(client, Symbol());
    const accounts = await fetchRawAccounts();
    if (Array.isArray(accounts.logical_accounts)) {
      return { ...accounts, machines: [], pools: [], invites: [] };
    }
    const machines = await fetchRawMachines();
    return { ...accounts, ...machines };
  },
  refetchInterval: POLL_MS,
};

// One change at a time to what that read holds. The two pages that write it (账号 and 机器)
// share the lock: they write one list, so a change on either holds the other until its
// answer is in, exactly as one page's changes always held each other.
export const LOGINS_CHANGE = ['accounts-and-machines-change'];

// The machines asking to be let in. Read while the owner has that list open: the command on
// that machine sits there waiting for this answer.
export const nodeJoinsQuery = {
  queryKey: [PAGE, 'node-joins'],
  queryFn: async (): Promise<PendingJoin[]> => (await api<{ joins: PendingJoin[] }>('/api/node/joins')).joins,
  refetchInterval: POLL_MS,
};

export const executorUpdatesQuery = {
  queryKey: [PAGE, 'executor-updates'],
  queryFn: () => api<ExecutorFleetStatus>('/api/executors/updates'),
  refetchInterval: 5_000,
};

// A project's sources, logins and machines as the pages read them: on the clock too.
export const projectsQuery = {
  queryKey: [PAGE, 'projects'],
  queryFn: async (): Promise<Project[]> => (await api<{ projects: Project[] }>('/api/projects')).projects,
  refetchInterval: POLL_MS,
};

export type SidebarProject = Pick<Project, 'id' | 'name' | 'identity' | 'identity_auto' | 'category' | 'pinned' | 'sort_order' | 'paused_at' | 'archived_at' | 'moving' | 'waiting' | 'unfinished'>;

export interface SidebarProjectsPayload {
  projects: SidebarProject[];
  sidebar_groups: SidebarGroupsConfig;
}

export const sidebarProjectsQuery = {
  queryKey: [...projectsQuery.queryKey, 'sidebar'],
  queryFn: async ({ signal }: { signal: AbortSignal }): Promise<SidebarProjectsPayload> => {
    const response = await api<{ projects: SidebarProject[]; sidebar_groups?: SidebarGroupsConfig }>('/api/projects?view=sidebar', { signal });
    return {
      projects: response.projects,
      sidebar_groups: response.sidebar_groups ?? EMPTY_SIDEBAR_GROUPS,
    };
  },
};

export const conversationMetaQuery = (project: string, lead: string | null = null, segment: string | null = null) => {
  const params = new URLSearchParams({ meta_only: '1' });
  if (segment) params.set('segment', segment);
  if (lead) params.set('lead', lead);
  return {
    queryKey: [PAGE, 'conversation', project, lead, segment],
    queryFn: ({ signal }: { signal: AbortSignal }) =>
      api<Conversation>(`/api/projects/${encodeURIComponent(project)}/conversation?${params}`, { signal }),
  };
};

// With why a queued Task waits, which comes from which machines are connected now: on the clock too.
export const taskQuery = (id: string) => ({
  queryKey: [PAGE, 'task', id],
  queryFn: ({ signal }: { signal: AbortSignal }) => api<TaskPage>(`/api/tasks/${encodeURIComponent(id)}`, { signal }),
  refetchInterval: POLL_MS,
});

// The host's own skills directory and the binding of every skill in it: read by the skills page,
// written only through `PUT /api/skills/registry/:slug`.
export const SKILLS = [PAGE, 'skills'];

export const skillsQuery = {
  queryKey: SKILLS,
  queryFn: () => api<SkillsPage>('/api/skills'),
};

// A project's triggers and their recent occurrences (docs/design/triggers.md §7).
export const triggersQuery = (projectId: string) => ({
  queryKey: [PAGE, 'triggers', projectId],
  queryFn: () => api<TriggersPage>(`/api/projects/${encodeURIComponent(projectId)}/triggers`),
  refetchInterval: POLL_MS,
});

// The inbound sources of the whole tycho, their recent acceptances and what a caller sends
// (docs/design/triggers.md §2.2, §7). The reach of the internet is asked again on the clock.
export const inboundQuery = {
  queryKey: [PAGE, 'inbound'],
  queryFn: () => api<InboundPage>('/api/inbound'),
  refetchInterval: POLL_MS,
};

// A project's uploaded attachments, interactive artifacts and docs.
export const projectFilesQuery = (projectId: string) => ({
  queryKey: [PAGE, 'project-files', projectId],
  queryFn: () => api<{ files: ProjectFileSummary[] }>(`/api/projects/${encodeURIComponent(projectId)}/files`),
});

// What the composer's `/` and `@` menus may offer for one project: its skills, knowledge, wiki
// pages, tasks, machines and pools (shared/composer-references.ts). Read on demand, only while
// one of those triggers is open; project files come from `projectFilesQuery` instead, because a
// picked file becomes an attachment rather than a reference.
export const COMPOSER_REFERENCES = [PAGE, 'composer-references'];

// One read of that catalogue is one page: `q` filters every group on the service, `offset` skips
// that many rows of each group's own order, and the answer's `has_more` says which groups kept
// rows back. `scope` is the comma-separated list of groups this read needs (`skills`, `knowledge`,
// `wiki`, `task`, `machine`, `pool`, or the alias `context` for the five `@` groups); left out, the
// service answers all six, which is what an older service knows anyway. A browse — the menu opened
// with no search word — is the plain address, so an older service that knows none of these
// parameters still answers it.
function composerReferenceQuery(options: { q?: string; offset?: number; scope?: string }): string {
  const params = new URLSearchParams();
  if (options.q) params.set('q', options.q);
  if (options.offset) params.set('offset', String(options.offset));
  if (options.scope) params.set('scope', options.scope);
  const encoded = params.toString();
  return encoded === '' ? '' : `?${encoded}`;
}

export const composerReferencesQuery = (projectId: string, options: { q?: string; offset?: number; scope?: string } = {}) => ({
  queryKey: [...COMPOSER_REFERENCES, projectId, options.q ?? '', options.offset ?? 0, options.scope ?? ''],
  queryFn: () => api<ComposerReferenceCatalogue>(`/api/projects/${encodeURIComponent(projectId)}/composer-references${composerReferenceQuery(options)}`),
});

// Unified IM group bindings across all projects, plus recently discovered unbound groups.
export const imGroupsQuery = {
  queryKey: [PAGE, 'im-groups'],
  queryFn: () => api<ImGroupsPage>('/api/im/groups'),
  refetchInterval: POLL_MS,
};

// IM group bindings scoped to one project, plus recently discovered unbound groups.
export const projectGroupsQuery = (projectId: string) => ({
  queryKey: [PAGE, 'project-groups', projectId],
  queryFn: () => api<ProjectGroupsPage>(`/api/projects/${encodeURIComponent(projectId)}/groups`),
  refetchInterval: POLL_MS,
});

export const WIKI = [PAGE, 'wiki'];

export const wikiQuery = {
  queryKey: WIKI,
  queryFn: () => api<WikiConsolePage>('/api/wiki'),
};

export const SKILL_SOURCES = [PAGE, 'skill-sources'];

export const skillSourcesQuery = {
  queryKey: SKILL_SOURCES,
  queryFn: async (): Promise<SkillSource[]> => (await api<{ sources: SkillSource[] }>('/api/skill-sources')).sources,
};

export const projectCollaborationQuery = (projectId: string) => ({
  queryKey: [PAGE, 'project-collaboration', projectId],
  queryFn: () => api<ProjectCollaborationPage>(`/api/projects/${encodeURIComponent(projectId)}/collaboration`),
  refetchInterval: POLL_MS,
});

// What one role would actually be handed of a project's Wiki and skills: the service runs the
// very fitting functions a round runs, so the preview cannot drift from what is injected. It is
// read on demand only (no clock): the parameters are the owner's own choice, and nothing but
// their change makes a different answer.
export const projectContextPreviewQuery = (
  projectId: string,
  params: { role: 'router' | 'lead' | 'worker'; leadId?: string | null; machineId?: string | null; executor?: string },
) => {
  const search = new URLSearchParams({ role: params.role });
  if (params.role !== 'router' && params.leadId) search.set('lead_id', params.leadId);
  if (params.machineId && params.role !== 'lead') search.set('machine_id', params.machineId);
  if (params.role === 'worker') {
    if (params.executor) search.set('executor', params.executor);
  }
  return {
    queryKey: [PAGE, 'project-context-preview', projectId, params.role, params.leadId ?? '', params.machineId ?? '', params.executor ?? ''],
    queryFn: () => api<AssembledContext>(`/api/projects/${encodeURIComponent(projectId)}/context-preview?${search.toString()}`),
    enabled: Boolean(projectId),
  };
};

export const projectTeamQuery = (projectId: string, includeRetired = false) => ({
  queryKey: [PAGE, 'project-leads', projectId, 'team', includeRetired ? 'all' : 'live'],
  queryFn: () =>
    api<{ leads: ProjectLead[]; root?: ProjectRootRuntime }>(
      `/api/projects/${encodeURIComponent(projectId)}/leads${includeRetired ? '?include_retired=1' : ''}`,
    ),
  refetchInterval: POLL_MS,
});

export const projectLeadsQuery = (projectId: string, includeRetired = false) => ({
  ...projectTeamQuery(projectId, includeRetired),
  select: (data: { leads: ProjectLead[]; root?: ProjectRootRuntime }): ProjectLead[] => data.leads,
});

export const hostUpdateQuery = {
  queryKey: ['host-update'],
  queryFn: () => api<HostUpdateStatus>('/api/host/update'),
  staleTime: 5 * 60_000,
  retry: false,
  meta: { lasting: true },
};

export function actionCardsQuery(project?: string, segment?: string | null) {
  const params = new URLSearchParams();
  if (project) params.set('project_id', project);
  if (segment) params.set('segment_id', segment);
  return {
    queryKey: [PAGE, 'action-cards', project ?? '', segment ?? ''],
    queryFn: ({signal}: {signal: AbortSignal}) => api<{cards: import('@shared/config-parity.ts').ActionCardRecord[]}>(
      '/api/action-cards' + (params.size ? '?' + params.toString() : ''), {signal, cache:'no-store'}),
  };
}

export const configProposalsQuery = {
  queryKey: [PAGE, 'config-proposals'],
  queryFn: () => api<ConfigProposalsPage>('/api/config-proposals'),
  retry: false,
};
