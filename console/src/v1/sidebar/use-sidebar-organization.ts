// Optimistic server-persisted mutations for sidebar agent ordering, grouping, and collapse state.
import { useQueryClient } from '@tanstack/react-query';
import { useCallback, useState } from 'react';
import { EMPTY_SIDEBAR_GROUPS, type SidebarGroupsConfig } from '@shared/agent-identity.ts';
import { messageOf, post, put } from '@/lib/api';
import { useI18n } from '@/lib/i18n';
import { useLive } from '@/lib/live-context';
import { moveItem, withProject } from '@/lib/projects';
import { projectsQuery, sidebarProjectsQuery, type SidebarProject, type SidebarProjectsPayload } from '@/lib/queries';
import { invalidateDomains } from '@/lib/query-bus';
import type { Project } from '@/lib/types';

export type SidebarBucket =
  | { kind: 'pinned' }
  | { kind: 'category'; category: string }
  | { kind: 'uncategorized' };

export function bucketKeyOf(bucket: SidebarBucket): string {
  if (bucket.kind === 'pinned') return '__pinned__';
  if (bucket.kind === 'uncategorized') return '__uncategorized__';
  return `cat:${bucket.category}`;
}

function toSidebarProject(project: Project): SidebarProject {
  return {
    id: project.id,
    name: project.name,
    identity: project.identity ?? null,
    category: project.category ?? null,
    pinned: Boolean(project.pinned),
    sort_order: project.sort_order ?? 0,
    paused_at: project.paused_at ?? null,
    archived_at: project.archived_at ?? null,
    moving: project.moving,
    waiting: project.waiting,
    unfinished: project.unfinished,
  };
}

export function useSidebarOrganization() {
  const { t } = useI18n();
  const client = useQueryClient();
  const live = useLive();
  const [announcement, setAnnouncement] = useState('');

  const announce = useCallback((message: string) => {
    setAnnouncement('');
    queueMicrotask(() => setAnnouncement(message));
  }, []);

  const syncFromResponse = useCallback((projects?: Project[], sidebarGroups?: SidebarGroupsConfig) => {
    if (projects) {
      client.setQueryData<Project[]>(projectsQuery.queryKey, projects);
      client.setQueryData<SidebarProjectsPayload>(sidebarProjectsQuery.queryKey, (prev) => ({
        projects: projects.map(toSidebarProject),
        sidebar_groups: sidebarGroups ?? prev?.sidebar_groups ?? EMPTY_SIDEBAR_GROUPS,
      }));
    } else if (sidebarGroups) {
      client.setQueryData<SidebarProjectsPayload>(sidebarProjectsQuery.queryKey, (prev) => (
        prev ? { ...prev, sidebar_groups: sidebarGroups } : prev
      ));
    }
    void invalidateDomains(client, ['projects']);
  }, [client]);

  const patchAgent = useCallback(async (agent: SidebarProject, body: Record<string, unknown>): Promise<void> => {
    const prevSidebar = client.getQueryData<SidebarProjectsPayload>(sidebarProjectsQuery.queryKey);
    try {
      const { project: saved } = await put<{ project: Project }>(
        `/api/projects/${encodeURIComponent(agent.id)}`,
        body,
      );
      client.setQueryData<Project[]>(projectsQuery.queryKey, (prev) => (prev ? withProject(prev, saved) : prev));
      client.setQueryData<SidebarProjectsPayload>(sidebarProjectsQuery.queryKey, (prev) => {
        if (!prev) return prev;
        const nextOrder = saved.category && !prev.sidebar_groups.order.includes(saved.category)
          ? [...prev.sidebar_groups.order, saved.category]
          : prev.sidebar_groups.order;
        return {
          projects: prev.projects.map((each) => (each.id === saved.id ? toSidebarProject(saved) : each)),
          sidebar_groups: { ...prev.sidebar_groups, order: nextOrder },
        };
      });
      void invalidateDomains(client, ['projects'], { projectId: agent.id });
    } catch (err) {
      if (prevSidebar) client.setQueryData(sidebarProjectsQuery.queryKey, prevSidebar);
      live.showError(messageOf(err));
      throw err;
    }
  }, [client, live]);

  const reorderAgentsInBucket = useCallback(async (
    bucket: readonly SidebarProject[],
    fromIndex: number,
    toIndex: number,
  ): Promise<void> => {
    if (fromIndex === toIndex || fromIndex < 0 || toIndex < 0 || fromIndex >= bucket.length || toIndex >= bucket.length) {
      return;
    }
    const movedAgent = bucket[fromIndex]!;
    const nextBucket = moveItem(bucket, fromIndex, toIndex);
    const nextIds = nextBucket.map((each) => each.id);
    const idSet = new Set(nextIds);
    const prevSidebar = client.getQueryData<SidebarProjectsPayload>(sidebarProjectsQuery.queryKey);

    if (prevSidebar) {
      let cursor = 0;
      client.setQueryData<SidebarProjectsPayload>(sidebarProjectsQuery.queryKey, {
        ...prevSidebar,
        projects: prevSidebar.projects.map((each) => (idSet.has(each.id) ? nextBucket[cursor++]! : each)),
      });
    }

    try {
      const res = await post<{ projects: Project[]; sidebar_groups?: SidebarGroupsConfig }>(
        '/api/projects/reorder',
        { project_ids: nextIds },
      );
      syncFromResponse(res.projects, res.sidebar_groups);
      announce(t('v1.sidebar.announceMoved', { name: movedAgent.name }));
    } catch (err) {
      if (prevSidebar) client.setQueryData(sidebarProjectsQuery.queryKey, prevSidebar);
      live.showError(messageOf(err));
    }
  }, [announce, client, live, syncFromResponse, t]);

  const moveAgentAcrossBuckets = useCallback(async (
    agent: SidebarProject,
    target: SidebarBucket,
    nextTargetBucketIds: readonly string[],
  ): Promise<void> => {
    const move: { id: string; category?: string | null; pinned?: boolean } = target.kind === 'pinned'
      ? { id: agent.id, pinned: true }
      : target.kind === 'category'
        ? { id: agent.id, category: target.category, pinned: false }
        : { id: agent.id, category: null, pinned: false };

    const prevSidebar = client.getQueryData<SidebarProjectsPayload>(sidebarProjectsQuery.queryKey);
    if (prevSidebar) {
      const updated = prevSidebar.projects.map((each) => {
        if (each.id !== agent.id) return each;
        return {
          ...each,
          ...(Object.hasOwn(move, 'category') ? { category: move.category ?? null } : {}),
          ...(typeof move.pinned === 'boolean' ? { pinned: move.pinned } : {}),
        };
      });
      const idSet = new Set(nextTargetBucketIds);
      const byId = new Map(updated.map((each) => [each.id, each]));
      let cursor = 0;
      const reordered = updated.map((each) => (idSet.has(each.id) ? byId.get(nextTargetBucketIds[cursor++]!)! : each));
      client.setQueryData<SidebarProjectsPayload>(sidebarProjectsQuery.queryKey, {
        ...prevSidebar,
        projects: reordered,
      });
    }

    try {
      const res = await post<{ projects: Project[]; sidebar_groups?: SidebarGroupsConfig }>(
        '/api/projects/reorder',
        { project_ids: [...nextTargetBucketIds], move },
      );
      syncFromResponse(res.projects, res.sidebar_groups);
      announce(t('v1.sidebar.announceMoved', { name: agent.name }));
    } catch (err) {
      if (prevSidebar) client.setQueryData(sidebarProjectsQuery.queryKey, prevSidebar);
      live.showError(messageOf(err));
    }
  }, [announce, client, live, syncFromResponse, t]);

  const createGroup = useCallback(async (name: string): Promise<void> => {
    const res = await put<{ sidebar_groups: SidebarGroupsConfig; projects: Project[] }>(
      '/api/projects/sidebar-groups',
      { create: name },
    );
    syncFromResponse(res.projects, res.sidebar_groups);
  }, [syncFromResponse]);

  const assignNewGroup = useCallback(async (agent: SidebarProject, category: string): Promise<void> => {
    await patchAgent(agent, { category, ...(agent.pinned ? { pinned: false } : {}) });
  }, [patchAgent]);

  const renameGroup = useCallback(async (from: string, to: string): Promise<void> => {
    const res = await post<{ projects: Project[]; sidebar_groups?: SidebarGroupsConfig }>(
      '/api/projects/categories/rename',
      { from, to },
    );
    syncFromResponse(res.projects, res.sidebar_groups);
  }, [syncFromResponse]);

  const dissolveGroup = useCallback(async (category: string): Promise<void> => {
    const res = await post<{ projects: Project[]; sidebar_groups?: SidebarGroupsConfig }>(
      '/api/projects/categories/rename',
      { from: category, to: null },
    );
    syncFromResponse(res.projects, res.sidebar_groups);
  }, [syncFromResponse]);

  const toggleGroupCollapsed = useCallback(async (category: string, collapsed: boolean): Promise<void> => {
    const prevSidebar = client.getQueryData<SidebarProjectsPayload>(sidebarProjectsQuery.queryKey);
    if (prevSidebar) {
      const set = new Set(prevSidebar.sidebar_groups.collapsed);
      if (collapsed) set.add(category);
      else set.delete(category);
      client.setQueryData<SidebarProjectsPayload>(sidebarProjectsQuery.queryKey, {
        ...prevSidebar,
        sidebar_groups: { ...prevSidebar.sidebar_groups, collapsed: [...set] },
      });
    }
    try {
      const res = await put<{ sidebar_groups: SidebarGroupsConfig; projects: Project[] }>(
        '/api/projects/sidebar-groups',
        { toggle_collapse: { category, collapsed } },
      );
      syncFromResponse(res.projects, res.sidebar_groups);
    } catch (err) {
      if (prevSidebar) client.setQueryData(sidebarProjectsQuery.queryKey, prevSidebar);
      live.showError(messageOf(err));
    }
  }, [client, live, syncFromResponse]);

  const reorderGroups = useCallback(async (
    orderedCategories: readonly string[],
    fromIndex: number,
    toIndex: number,
  ): Promise<void> => {
    if (fromIndex === toIndex || fromIndex < 0 || toIndex < 0 || fromIndex >= orderedCategories.length || toIndex >= orderedCategories.length) {
      return;
    }
    const movedName = orderedCategories[fromIndex]!;
    const nextOrder = moveItem(orderedCategories, fromIndex, toIndex);
    const prevSidebar = client.getQueryData<SidebarProjectsPayload>(sidebarProjectsQuery.queryKey);
    if (prevSidebar) {
      client.setQueryData<SidebarProjectsPayload>(sidebarProjectsQuery.queryKey, {
        ...prevSidebar,
        sidebar_groups: { ...prevSidebar.sidebar_groups, order: nextOrder },
      });
    }
    try {
      const res = await put<{ sidebar_groups: SidebarGroupsConfig; projects: Project[] }>(
        '/api/projects/sidebar-groups',
        { order: nextOrder },
      );
      syncFromResponse(res.projects, res.sidebar_groups);
      announce(t('v1.sidebar.announceGroupMoved', { name: movedName }));
    } catch (err) {
      if (prevSidebar) client.setQueryData(sidebarProjectsQuery.queryKey, prevSidebar);
      live.showError(messageOf(err));
    }
  }, [announce, client, live, syncFromResponse, t]);

  return {
    announcement,
    patchAgent,
    reorderAgentsInBucket,
    moveAgentAcrossBuckets,
    createGroup,
    assignNewGroup,
    renameGroup,
    dissolveGroup,
    toggleGroupCollapsed,
    reorderGroups,
  };
}
