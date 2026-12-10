// Adaptive 1-2 level sidebar Agents section with server-persisted collapsible groups,
// smooth desktop drag-and-drop (intra-group, cross-group, group reorder) with thin indigo
// drop markers, and full keyboard/touch parity via `...` overflow menus.
import {
  ChevronDown,
  ChevronRight,
  FolderPlus,
  Pause,
  Plus,
} from 'lucide-react';
import { useEffect, useState, type DragEvent } from 'react';
import { Link } from 'react-router';
import type { DirectoryView } from '@shared/project-directory.ts';
import { ProjectMark } from '@/components/bits';
import { useI18n } from '@/lib/i18n';
import type { GroupedProjects } from '@/lib/projects';
import type { SidebarProject } from '@/lib/queries';
import type { Project, ProjectLeadBrief } from '@/lib/types';
import { cn } from '@/lib/utils';
import { V1SectionLabel } from '../primitives.tsx';
import { AgentQuickMenu, GroupHeaderMenu } from './sidebar-menus.tsx';
import { bucketKeyOf, type SidebarBucket } from './use-sidebar-organization.ts';

type DragPayload =
  | { kind: 'agent'; agent: SidebarProject; sourceBucketKey: string }
  | { kind: 'group'; category: string };

type DropHint =
  | { kind: 'agent'; agentId: string; bucket: SidebarBucket; position: 'before' | 'after' }
  | { kind: 'group-reorder'; category: string; position: 'before' | 'after' }
  | { kind: 'group-inside'; category: string }
  | { kind: 'uncategorized-inside' };

const ROW_CLASS = [
  'group/v1nav flex h-7 min-w-0 flex-1 items-center gap-2 rounded-[var(--radius-v1-sm)] px-2 text-[13px] leading-5',
  'text-[var(--fg-secondary)] no-underline transition-[background-color,color] duration-[75ms]',
  'hover:bg-[var(--bg-hover)] hover:text-[var(--fg-primary)]',
  'aria-[current=page]:bg-[var(--bg-active)] aria-[current=page]:font-medium aria-[current=page]:text-[var(--accent)]',
].join(' ');

export interface SidebarAgentTreeProps {
  inDrawer: boolean;
  portalContainer?: HTMLElement | null;
  pathname: string;
  projects: readonly SidebarProject[] | undefined;
  grouped: GroupedProjects<SidebarProject>;
  archivedIds: ReadonlySet<string>;
  directoryById: ReadonlyMap<string, Project>;
  peers: DirectoryView | undefined;
  activeAgentId: string | null;
  activeLeadId: string | null;
  expandedOverrides: Readonly<Record<string, boolean>>;
  dormantOpenByAgent: Readonly<Record<string, boolean>>;
  leadActivity: { running: ReadonlyMap<string, number>; waiting: ReadonlyMap<string, number> };
  announcement: string;
  smartAgentHref: (pathname: string, targetAgentId: string) => string;
  smartLeadHref: (pathname: string, targetAgentId: string, leadId: string) => string;
  onStartBrowsing: () => void;
  onNavigate: () => void;
  onToggleAgentExpanded: (agentId: string, currentlyExpanded: boolean) => void;
  onToggleDormantLeads: (agentId: string, currentlyOpen: boolean) => void;
  onOpenNewAgent: (trigger: Element | null) => void;
  onOpenNewGroup: (trigger: Element | null) => void;
  onOpenAssignNewGroup: (agent: SidebarProject) => void;
  onOpenRenameGroup: (category: string) => void;
  onOpenDissolveGroup: (category: string, count: number) => void;
  onOpenEditIdentity: (agent: SidebarProject) => void;
  onPatchAgent: (agent: SidebarProject, body: Record<string, unknown>) => Promise<void>;
  onReorderAgentsInBucket: (bucket: readonly SidebarProject[], fromIndex: number, toIndex: number) => Promise<void>;
  onMoveAgentAcrossBuckets: (agent: SidebarProject, target: SidebarBucket, nextTargetBucketIds: readonly string[]) => Promise<void>;
  onToggleGroupCollapsed: (category: string, collapsed: boolean) => Promise<void>;
  onReorderGroups: (orderedCategories: readonly string[], fromIndex: number, toIndex: number) => Promise<void>;
}

export function SidebarAgentTree({
  inDrawer,
  portalContainer,
  pathname,
  projects,
  grouped,
  archivedIds,
  directoryById,
  peers,
  activeAgentId,
  activeLeadId,
  expandedOverrides,
  dormantOpenByAgent,
  leadActivity,
  announcement,
  smartAgentHref,
  smartLeadHref,
  onStartBrowsing,
  onNavigate,
  onToggleAgentExpanded,
  onToggleDormantLeads,
  onOpenNewAgent,
  onOpenNewGroup,
  onOpenAssignNewGroup,
  onOpenRenameGroup,
  onOpenDissolveGroup,
  onOpenEditIdentity,
  onPatchAgent,
  onReorderAgentsInBucket,
  onMoveAgentAcrossBuckets,
  onToggleGroupCollapsed,
  onReorderGroups,
}: SidebarAgentTreeProps) {
  const { t } = useI18n();
  const [dragState, setDragState] = useState<DragPayload | null>(null);
  const [dropHint, setDropHint] = useState<DropHint | null>(null);

  useEffect(() => {
    if (!dragState) return undefined;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        setDragState(null);
        setDropHint(null);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [dragState]);

  const totalActiveCount = grouped.pinned.length
    + grouped.uncategorized.length
    + grouped.groups.reduce((sum, each) => sum + each.projects.length, 0);
  const canDragAnyAgent = totalActiveCount > 1 || grouped.groups.length > 0;
  const canDragGroups = grouped.groups.length > 1;
  const clearDrag = () => {
    setDragState(null);
    setDropHint(null);
  };

  function handleAgentDropOnRow(
    event: DragEvent,
    targetBucket: SidebarBucket,
    targetList: readonly SidebarProject[],
    targetIndex: number,
  ): void {
    if (dragState?.kind !== 'agent') return;
    event.preventDefault();
    event.stopPropagation();
    const dragged = dragState.agent;
    const targetBucketKey = bucketKeyOf(targetBucket);
    const targetRow = targetList[targetIndex]!;
    const position = dropHint?.kind === 'agent' && dropHint.agentId === targetRow.id ? dropHint.position : 'before';
    clearDrag();

    if (dragged.id === targetRow.id) return;

    if (dragState.sourceBucketKey === targetBucketKey) {
      const fromIndex = targetList.findIndex((each) => each.id === dragged.id);
      if (fromIndex < 0) return;
      const rawTo = position === 'after' ? targetIndex + 1 : targetIndex;
      const toIndex = fromIndex < rawTo ? rawTo - 1 : rawTo;
      if (fromIndex !== toIndex) void onReorderAgentsInBucket(targetList, fromIndex, toIndex);
      return;
    }

    const baseIds = targetList.filter((each) => each.id !== dragged.id).map((each) => each.id);
    const targetIdIndex = baseIds.indexOf(targetRow.id);
    const insertAt = targetIdIndex < 0 ? baseIds.length : (position === 'after' ? targetIdIndex + 1 : targetIdIndex);
    const nextIds = [...baseIds.slice(0, insertAt), dragged.id, ...baseIds.slice(insertAt)];
    void onMoveAgentAcrossBuckets(dragged, targetBucket, nextIds);
  }

  function handleAgentDropIntoGroup(event: DragEvent, category: string, list: readonly SidebarProject[]): void {
    if (dragState?.kind !== 'agent') return;
    event.preventDefault();
    event.stopPropagation();
    const dragged = dragState.agent;
    const targetBucket: SidebarBucket = { kind: 'category', category };
    const targetBucketKey = bucketKeyOf(targetBucket);
    clearDrag();
    if (dragState.sourceBucketKey === targetBucketKey) return;
    const nextIds = [...list.filter((each) => each.id !== dragged.id).map((each) => each.id), dragged.id];
    void onMoveAgentAcrossBuckets(dragged, targetBucket, nextIds);
  }

  function handleAgentDropIntoUncategorized(event: DragEvent): void {
    if (dragState?.kind !== 'agent') return;
    event.preventDefault();
    event.stopPropagation();
    const dragged = dragState.agent;
    const targetBucket: SidebarBucket = { kind: 'uncategorized' };
    clearDrag();
    if (dragState.sourceBucketKey === bucketKeyOf(targetBucket)) return;
    const nextIds = [
      ...grouped.uncategorized.filter((each) => each.id !== dragged.id).map((each) => each.id),
      dragged.id,
    ];
    void onMoveAgentAcrossBuckets(dragged, targetBucket, nextIds);
  }

  function handleGroupReorderDrop(event: DragEvent, targetCategory: string, targetIndex: number): void {
    if (dragState?.kind !== 'group') return;
    event.preventDefault();
    event.stopPropagation();
    const fromIndex = grouped.allCategories.indexOf(dragState.category);
    const position = dropHint?.kind === 'group-reorder' && dropHint.category === targetCategory
      ? dropHint.position
      : 'before';
    clearDrag();
    if (fromIndex < 0 || fromIndex === targetIndex) return;
    const rawTo = position === 'after' ? targetIndex + 1 : targetIndex;
    const toIndex = fromIndex < rawTo ? rawTo - 1 : rawTo;
    if (fromIndex !== toIndex) void onReorderGroups(grouped.allCategories, fromIndex, toIndex);
  }

  const renderAgentEntry = (
    agent: SidebarProject,
    bucket: SidebarBucket,
    bucketList: readonly SidebarProject[],
    index: number,
  ) => {
    const bucketKey = bucketKeyOf(bucket);
    const target = smartAgentHref(pathname, agent.id);
    const nonRetiredLeads = (directoryById.get(agent.id)?.leads ?? []).filter((lead) => lead.state !== 'retired');
    const activeLeads = nonRetiredLeads.filter((lead) => lead.state === 'active');
    const dormantLeads = nonRetiredLeads.filter((lead) => lead.state === 'dormant');
    const hasSubLeads = nonRetiredLeads.length > 0;
    const isWithinAgent = activeAgentId === agent.id;
    const matchedLeadId = isWithinAgent && activeLeadId && nonRetiredLeads.some((l) => l.id === activeLeadId)
      ? activeLeadId
      : null;
    const isParentExactCurrent = isWithinAgent && matchedLeadId === null;
    const paused = agent.paused_at != null;

    const isDragging = dragState?.kind === 'agent' && dragState.agent.id === agent.id;
    const isDropBefore = dropHint?.kind === 'agent' && dropHint.agentId === agent.id && dropHint.position === 'before';
    const isDropAfter = dropHint?.kind === 'agent' && dropHint.agentId === agent.id && dropHint.position === 'after';

    const dragProps = {
      draggable: canDragAnyAgent,
      onDragStart: (event: DragEvent) => {
        if (!canDragAnyAgent) return;
        event.stopPropagation();
        setDragState({ kind: 'agent', agent, sourceBucketKey: bucketKey });
        event.dataTransfer.effectAllowed = 'move';
        event.dataTransfer.setData('text/plain', agent.id);
      },
      onDragOver: (event: DragEvent) => {
        if (dragState?.kind !== 'agent' || dragState.agent.id === agent.id) return;
        event.preventDefault();
        event.stopPropagation();
        event.dataTransfer.dropEffect = 'move';
        const rect = event.currentTarget.getBoundingClientRect();
        const position: 'before' | 'after' = event.clientY < rect.top + rect.height / 2 ? 'before' : 'after';
        setDropHint((prev) => (
          prev?.kind === 'agent' && prev.agentId === agent.id && prev.position === position
            ? prev
            : { kind: 'agent', agentId: agent.id, bucket, position }
        ));
      },
      onDragLeave: (event: DragEvent) => {
        if (!event.currentTarget.contains(event.relatedTarget as Node | null)) {
          setDropHint((prev) => (prev?.kind === 'agent' && prev.agentId === agent.id ? null : prev));
        }
      },
      onDrop: (event: DragEvent) => handleAgentDropOnRow(event, bucket, bucketList, index),
      onDragEnd: clearDrag,
    };

    const quickMenu = (
      <AgentQuickMenu
        agent={agent}
        categories={grouped.allCategories}
        canMoveUp={index > 0}
        canMoveDown={index < bucketList.length - 1}
        portalContainer={portalContainer}
        onMoveUp={() => void onReorderAgentsInBucket(bucketList, index, index - 1)}
        onMoveDown={() => void onReorderAgentsInBucket(bucketList, index, index + 1)}
        onEditIdentity={onOpenEditIdentity}
        onPatch={onPatchAgent}
        onOpenNewGroup={onOpenAssignNewGroup}
      />
    );

    if (!hasSubLeads) {
      return (
        <div
          key={agent.id}
          data-sidebar-agent={agent.id}
          data-sidebar-bucket={bucketKey}
          data-drop-position={isDropBefore ? 'before' : isDropAfter ? 'after' : undefined}
          {...dragProps}
          className={cn(
            'group/agentrow relative flex min-w-0 items-center rounded-[var(--radius-v1-sm)]',
            canDragAnyAgent && 'cursor-grab active:cursor-grabbing',
            isDragging && 'opacity-40 select-none',
            isDropBefore && 'v1-drop-before',
            isDropAfter && 'v1-drop-after',
          )}
        >
          <Link
            to={target}
            data-v1-nav-row="agent"
            data-agent-tree="flat"
            aria-current={isParentExactCurrent ? 'page' : undefined}
            onClick={onNavigate}
            title={agent.name}
            className={ROW_CLASS}
          >
            <ProjectMark
              id={agent.id}
              name={agent.name}
              identity={agent.identity}
              className="size-[16px] rounded-[3.5px] text-[9.5px]"
            />
            <span className={cn('min-w-0 flex-1 truncate', paused && 'text-[var(--fg-tertiary)]')}>
              {agent.name}
            </span>
            {paused ? (
              <Pause className="size-3 flex-none text-[var(--fg-tertiary)]" strokeWidth={1.75} aria-label={t('v1.project.pausedBadge')} />
            ) : null}
            {agent.moving > 0 ? (
              <span aria-hidden="true" className="size-1.5 flex-none rounded-full bg-[var(--state-success)]" />
            ) : null}
            {agent.waiting > 0 ? (
              <span className="inline-flex h-4 min-w-4 flex-none items-center justify-center rounded-[var(--radius-v1-xs)] bg-[var(--state-waiting-soft)] px-1 font-mono text-[10.5px] leading-none font-medium text-[var(--state-waiting)] tabular-nums">
                {agent.waiting}
              </span>
            ) : null}
          </Link>
          {quickMenu}
        </div>
      );
    }

    const leadStats = (lead: ProjectLeadBrief) => {
      const key = `${agent.id}::${lead.id}`;
      const runningTasks = leadActivity.running.get(key) ?? 0;
      const waitingCount = Math.max(leadActivity.waiting.get(key) ?? 0, lead.open_decisions ?? 0);
      const runningDisplay = runningTasks > 0
        ? runningTasks
        : (waitingCount === 0 && (lead.active_tasks ?? 0) > 0 ? lead.active_tasks : 0);
      const leadPaused = lead.paused_at != null;
      return { runningDisplay, waitingCount, leadPaused };
    };

    const hasActiveOrWaitingLead = activeLeads.some((lead) => {
      const stats = leadStats(lead);
      return stats.runningDisplay > 0 || stats.waitingCount > 0;
    });
    const expanded = Object.hasOwn(expandedOverrides, agent.id)
      ? Boolean(expandedOverrides[agent.id])
      : (isWithinAgent || hasActiveOrWaitingLead);
    const activeIsDormant = matchedLeadId !== null && dormantLeads.some((l) => l.id === matchedLeadId);
    const showDormant = activeIsDormant || Boolean(dormantOpenByAgent[agent.id]);
    const sublistId = `v1-agent-leads-${inDrawer ? 'drawer' : 'rail'}-${agent.id}`;

    const renderLeadRow = (lead: ProjectLeadBrief, dormant: boolean) => {
      const { runningDisplay, waitingCount, leadPaused } = leadStats(lead);
      const isLeadActive = isWithinAgent && matchedLeadId === lead.id;
      return (
        <li key={lead.id}>
          <Link
            to={smartLeadHref(pathname, agent.id, lead.id)}
            data-v1-nav-row="lead"
            data-lead-id={lead.id}
            data-lead-state={lead.state}
            aria-current={isLeadActive ? 'page' : undefined}
            onClick={onNavigate}
            title={lead.name}
            className={cn(
              'flex h-[26px] min-w-0 items-center gap-1.5 rounded-[var(--radius-v1-sm)] px-2 text-[12.5px] leading-5 no-underline transition-[background-color,color] duration-[75ms]',
              dormant ? 'text-[var(--fg-tertiary)]' : 'text-[var(--fg-secondary)]',
              'hover:bg-[var(--bg-hover)] hover:text-[var(--fg-primary)]',
              'aria-[current=page]:bg-[var(--bg-active)] aria-[current=page]:font-medium aria-[current=page]:text-[var(--accent)]',
            )}
          >
            <span
              aria-hidden="true"
              className={cn(
                'size-1.5 flex-none rounded-full',
                leadPaused
                  ? 'bg-[var(--state-waiting)]'
                  : runningDisplay > 0
                    ? 'bg-[var(--state-running)]'
                    : waitingCount > 0
                      ? 'bg-[var(--state-waiting)]'
                      : dormant
                        ? 'bg-[var(--fg-faint)] opacity-55'
                        : 'bg-[var(--fg-faint)]',
              )}
            />
            <span className={cn('min-w-0 flex-1 truncate', leadPaused && 'text-[var(--fg-tertiary)]')}>
              {lead.name}
            </span>
            {leadPaused ? (
              <Pause className="size-2.5 flex-none text-[var(--state-waiting)]" strokeWidth={1.75} aria-label={t('v1.shell.leadPausedTitle')} />
            ) : null}
            {runningDisplay > 0 ? (
              <span title={t('v1.shell.leadRunningTitle', { count: runningDisplay })} className="flex-none font-mono text-[10.5px] leading-none font-medium text-[var(--state-running)] tabular-nums">
                {runningDisplay}
              </span>
            ) : null}
            {waitingCount > 0 ? (
              <span title={t('v1.shell.leadWaitingTitle', { count: waitingCount })} className="inline-flex h-4 min-w-4 flex-none items-center justify-center rounded-[var(--radius-v1-xs)] bg-[var(--state-waiting-soft)] px-1 font-mono text-[10px] leading-none font-medium text-[var(--state-waiting)] tabular-nums">
                {waitingCount}
              </span>
            ) : null}
          </Link>
        </li>
      );
    };

    return (
      <div
        key={agent.id}
        data-v1-agent-group={agent.id}
        data-sidebar-agent={agent.id}
        data-sidebar-bucket={bucketKey}
        data-agent-tree="nested"
        data-expanded={expanded ? 'true' : 'false'}
        data-drop-position={isDropBefore ? 'before' : isDropAfter ? 'after' : undefined}
        {...dragProps}
        className={cn(
          'relative flex flex-col',
          isDragging && 'opacity-40 select-none',
          isDropBefore && 'v1-drop-before',
          isDropAfter && 'v1-drop-after',
        )}
      >
        <div
          className={cn(
            'group/agentrow flex h-7 min-w-0 items-center rounded-[var(--radius-v1-sm)] transition-[background-color,color] duration-[75ms]',
            canDragAnyAgent && 'cursor-grab active:cursor-grabbing',
            isParentExactCurrent
              ? 'bg-[var(--bg-active)] font-medium text-[var(--accent)]'
              : isWithinAgent
                ? 'text-[var(--fg-primary)] hover:bg-[var(--bg-hover)]'
                : 'text-[var(--fg-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--fg-primary)]',
          )}
        >
          <button
            type="button"
            data-v1-tree-toggle={agent.id}
            aria-expanded={expanded}
            aria-controls={sublistId}
            aria-label={expanded ? t('v1.shell.collapseAgentLeads', { name: agent.name }) : t('v1.shell.expandAgentLeads', { name: agent.name })}
            onClick={() => onToggleAgentExpanded(agent.id, expanded)}
            className="ml-0.5 inline-flex size-5 flex-none cursor-pointer items-center justify-center rounded-[var(--radius-v1-xs)] text-[var(--fg-tertiary)] transition-[background-color,color] duration-[75ms] hover:bg-[var(--bg-hover)] hover:text-[var(--fg-primary)]"
          >
            {expanded ? <ChevronDown className="size-3" strokeWidth={1.75} aria-hidden="true" /> : <ChevronRight className="size-3" strokeWidth={1.75} aria-hidden="true" />}
          </button>
          <Link
            to={target}
            data-v1-nav-row="agent"
            data-agent-tree="nested"
            aria-current={isParentExactCurrent ? 'page' : undefined}
            onClick={onNavigate}
            title={agent.name}
            className="flex h-full min-w-0 flex-1 items-center gap-2 pr-1 pl-0.5 text-[13px] leading-5 text-inherit no-underline"
          >
            <ProjectMark
              id={agent.id}
              name={agent.name}
              identity={agent.identity}
              className="size-[16px] rounded-[3.5px] text-[9.5px]"
            />
            <span className={cn('min-w-0 flex-1 truncate', paused && 'text-[var(--fg-tertiary)]')}>
              {agent.name}
            </span>
            {paused ? <Pause className="size-3 flex-none text-[var(--fg-tertiary)]" strokeWidth={1.75} aria-label={t('v1.project.pausedBadge')} /> : null}
            {!expanded && agent.moving > 0 ? <span aria-hidden="true" className="size-1.5 flex-none rounded-full bg-[var(--state-success)]" /> : null}
            {!expanded && agent.waiting > 0 ? (
              <span className="inline-flex h-4 min-w-4 flex-none items-center justify-center rounded-[var(--radius-v1-xs)] bg-[var(--state-waiting-soft)] px-1 font-mono text-[10.5px] leading-none font-medium text-[var(--state-waiting)] tabular-nums">
                {agent.waiting}
              </span>
            ) : null}
          </Link>
          {quickMenu}
        </div>

        {expanded ? (
          <ul
            id={sublistId}
            role="list"
            data-slot="v1-agent-subleads"
            aria-label={t('v1.shell.subLeadsAria', { name: agent.name })}
            className="mt-0.5 mb-1 ml-[12px] flex flex-col gap-0.5 border-l border-[var(--border-subtle)] pl-2.5"
          >
            {activeLeads.map((lead) => renderLeadRow(lead, false))}
            {dormantLeads.length > 0 ? (
              <li className="flex flex-col gap-0.5">
                <button
                  type="button"
                  data-v1-dormant-toggle={agent.id}
                  aria-expanded={showDormant}
                  aria-label={t('v1.shell.dormantLeadsToggleAria')}
                  onClick={() => onToggleDormantLeads(agent.id, showDormant)}
                  className="flex h-[24px] w-full cursor-pointer items-center gap-1 rounded-[var(--radius-v1-sm)] px-2 text-left text-[11px] text-[var(--fg-tertiary)] transition-[background-color,color] duration-[75ms] hover:bg-[var(--bg-hover)] hover:text-[var(--fg-secondary)]"
                >
                  {showDormant ? <ChevronDown className="size-2.5 flex-none" strokeWidth={1.75} aria-hidden="true" /> : <ChevronRight className="size-2.5 flex-none" strokeWidth={1.75} aria-hidden="true" />}
                  <span className="tabular-nums">{t('v1.shell.dormantLeadsCount', { count: dormantLeads.length })}</span>
                </button>
                {showDormant ? (
                  <ul role="list" className="flex flex-col gap-0.5">
                    {dormantLeads.map((lead) => renderLeadRow(lead, true))}
                  </ul>
                ) : null}
              </li>
            ) : null}
          </ul>
        ) : null}
      </div>
    );
  };

  const draggingGroupedAgent = dragState?.kind === 'agent' && dragState.sourceBucketKey !== '__uncategorized__';
  const showUncategorizedDropZone = grouped.hasOrganization && (grouped.uncategorized.length > 0 || draggingGroupedAgent);

  return (
    <nav
      onFocusCapture={onStartBrowsing}
      onPointerEnter={onStartBrowsing}
      aria-label={t('v1.shell.sectionProjects')}
      className="group/agentsec flex min-h-0 flex-1 flex-col gap-0.5 overflow-y-auto [scrollbar-gutter:stable] [&>*]:shrink-0"
    >
      <span className="sr-only" aria-live="polite">{announcement}</span>
      <div className="flex h-6 items-center justify-between px-2 pb-0.5">
        <V1SectionLabel>{t('v1.shell.sectionProjects')}</V1SectionLabel>
        <div className="flex items-center gap-0.5">
          <button
            type="button"
            onClick={(event) => onOpenNewGroup(event.currentTarget)}
            aria-label={t('v1.sidebar.newGroup')}
            title={t('v1.sidebar.newGroup')}
            className="inline-flex size-5 cursor-pointer items-center justify-center rounded-[var(--radius-v1-xs)] text-[var(--fg-tertiary)] opacity-0 transition-[opacity,background-color,color] duration-[75ms] group-hover/agentsec:opacity-100 group-focus-within/agentsec:opacity-100 focus-visible:opacity-100 [@media(hover:none)]:opacity-100 hover:bg-[var(--bg-hover)] hover:text-[var(--fg-primary)]"
          >
            <FolderPlus className="size-3.5" strokeWidth={1.75} aria-hidden="true" />
          </button>
          <button
            type="button"
            onClick={(event) => onOpenNewAgent(event.currentTarget)}
            aria-label={t('v1.shell.newAgent')}
            title={t('v1.shell.newAgent')}
            className="inline-flex size-5 cursor-pointer items-center justify-center rounded-[var(--radius-v1-xs)] text-[var(--fg-tertiary)] opacity-0 transition-[opacity,background-color,color] duration-[75ms] group-hover/agentsec:opacity-100 group-focus-within/agentsec:opacity-100 focus-visible:opacity-100 [@media(hover:none)]:opacity-100 hover:bg-[var(--bg-hover)] hover:text-[var(--fg-primary)]"
          >
            <Plus className="size-3.5" strokeWidth={1.75} aria-hidden="true" />
          </button>
        </div>
      </div>

      {/* Zero-noise flat mode when no groups or pinned items exist */}
      {!grouped.hasOrganization ? (
        <div className="flex flex-col gap-0.5">
          {grouped.uncategorized.map((agent, index) =>
            renderAgentEntry(agent, { kind: 'uncategorized' }, grouped.uncategorized, index))}
        </div>
      ) : (
        <div className="flex flex-col gap-1.5">
          {grouped.pinned.length > 0 ? (
            <div data-sidebar-section="pinned" className="flex flex-col gap-0.5">
              <div className="px-2 pt-1 pb-0.5">
                <V1SectionLabel>{t('w2.shell.pinned')}</V1SectionLabel>
              </div>
              {grouped.pinned.map((agent, index) =>
                renderAgentEntry(agent, { kind: 'pinned' }, grouped.pinned, index))}
            </div>
          ) : null}

          {grouped.groups.map((group, groupIndex) => {
            const listId = `v1-sidebar-group-${inDrawer ? 'drawer' : 'rail'}-${groupIndex}`;
            const groupMoving = group.projects.some((each) => each.moving > 0);
            const groupWaiting = group.projects.reduce((sum, each) => sum + (each.waiting ?? 0), 0);
            const isDraggingGroup = dragState?.kind === 'group' && dragState.category === group.category;
            const isGroupDropBefore = dropHint?.kind === 'group-reorder' && dropHint.category === group.category && dropHint.position === 'before';
            const isGroupDropAfter = dropHint?.kind === 'group-reorder' && dropHint.category === group.category && dropHint.position === 'after';
            const isAgentDropInside = dropHint?.kind === 'group-inside' && dropHint.category === group.category;

            return (
              <div
                key={group.category}
                data-sidebar-group={group.category}
                data-collapsed={group.collapsed ? 'true' : 'false'}
                data-drop-position={isGroupDropBefore ? 'before' : isGroupDropAfter ? 'after' : isAgentDropInside ? 'inside' : undefined}
                onDragOver={(event) => {
                  if (dragState?.kind === 'group' && dragState.category !== group.category) {
                    event.preventDefault();
                    event.dataTransfer.dropEffect = 'move';
                    const rect = event.currentTarget.getBoundingClientRect();
                    const position: 'before' | 'after' = event.clientY < rect.top + rect.height / 2 ? 'before' : 'after';
                    setDropHint((prev) => (
                      prev?.kind === 'group-reorder' && prev.category === group.category && prev.position === position
                        ? prev
                        : { kind: 'group-reorder', category: group.category, position }
                    ));
                  }
                }}
                onDragLeave={(event) => {
                  if (!event.currentTarget.contains(event.relatedTarget as Node | null)) {
                    setDropHint((prev) => (
                      (prev?.kind === 'group-reorder' || prev?.kind === 'group-inside') && prev.category === group.category
                        ? null
                        : prev
                    ));
                  }
                }}
                onDrop={(event) => {
                  if (dragState?.kind === 'group') {
                    handleGroupReorderDrop(event, group.category, groupIndex);
                  }
                }}
                className={cn(
                  'relative flex flex-col gap-0.5 rounded-[var(--radius-v1-sm)]',
                  isDraggingGroup && 'opacity-45 select-none',
                  isGroupDropBefore && 'v1-drop-before',
                  isGroupDropAfter && 'v1-drop-after',
                )}
              >
                <div
                  draggable={canDragGroups}
                  onDragStart={(event) => {
                    if (!canDragGroups) return;
                    event.stopPropagation();
                    setDragState({ kind: 'group', category: group.category });
                    event.dataTransfer.effectAllowed = 'move';
                    event.dataTransfer.setData('text/plain', `group:${group.category}`);
                  }}
                  onDragOver={(event) => {
                    if (dragState?.kind === 'agent') {
                      event.preventDefault();
                      event.stopPropagation();
                      event.dataTransfer.dropEffect = 'move';
                      setDropHint((prev) => (
                        prev?.kind === 'group-inside' && prev.category === group.category
                          ? prev
                          : { kind: 'group-inside', category: group.category }
                      ));
                    }
                  }}
                  onDrop={(event) => {
                    if (dragState?.kind === 'agent') {
                      handleAgentDropIntoGroup(event, group.category, group.projects);
                    }
                  }}
                  onDragEnd={clearDrag}
                  className={cn(
                    'group/grouphead flex h-6.5 min-w-0 items-center gap-1 rounded-[var(--radius-v1-sm)] px-1.5 transition-[background-color,box-shadow] duration-100',
                    canDragGroups && 'cursor-grab active:cursor-grabbing',
                    isAgentDropInside ? 'v1-drop-inside' : 'hover:bg-[var(--bg-hover)]',
                  )}
                >
                  <button
                    type="button"
                    data-group-toggle={group.category}
                    aria-expanded={!group.collapsed}
                    aria-controls={listId}
                    aria-label={group.collapsed
                      ? t('v1.sidebar.toggleGroupExpand', { name: group.category })
                      : t('v1.sidebar.toggleGroupCollapse', { name: group.category })}
                    onClick={() => void onToggleGroupCollapsed(group.category, !group.collapsed)}
                    className="flex h-full min-w-0 flex-1 cursor-pointer items-center gap-1 text-left text-[11.5px] font-medium text-[var(--fg-secondary)] hover:text-[var(--fg-primary)]"
                  >
                    <ChevronRight
                      aria-hidden="true"
                      className={cn(
                        'size-3 flex-none text-[var(--fg-tertiary)] motion-safe:transition-transform duration-150',
                        !group.collapsed && 'rotate-90',
                      )}
                    />
                    <span className="min-w-0 flex-1 truncate">{group.category}</span>
                    {group.collapsed && groupMoving ? (
                      <span aria-hidden="true" className="size-1.5 flex-none rounded-full bg-[var(--state-success)]" />
                    ) : null}
                    {group.collapsed && groupWaiting > 0 ? (
                      <span className="inline-flex h-4 min-w-4 flex-none items-center justify-center rounded-[var(--radius-v1-xs)] bg-[var(--state-waiting-soft)] px-1 font-mono text-[10px] leading-none font-medium text-[var(--state-waiting)] tabular-nums">
                        {groupWaiting}
                      </span>
                    ) : (
                      <span className="flex-none font-mono text-[10.5px] text-[var(--fg-tertiary)] tabular-nums">
                        {group.projects.length}
                      </span>
                    )}
                  </button>
                  <GroupHeaderMenu
                    category={group.category}
                    canMoveUp={groupIndex > 0}
                    canMoveDown={groupIndex < grouped.groups.length - 1}
                    portalContainer={portalContainer}
                    onRename={() => onOpenRenameGroup(group.category)}
                    onMoveUp={() => void onReorderGroups(grouped.allCategories, groupIndex, groupIndex - 1)}
                    onMoveDown={() => void onReorderGroups(grouped.allCategories, groupIndex, groupIndex + 1)}
                    onDelete={() => onOpenDissolveGroup(group.category, group.projects.length)}
                  />
                </div>

                {!group.collapsed ? (
                  <div
                    id={listId}
                    onDragOver={(event) => {
                      if (dragState?.kind === 'agent' && group.projects.length === 0) {
                        event.preventDefault();
                        event.stopPropagation();
                        event.dataTransfer.dropEffect = 'move';
                        setDropHint({ kind: 'group-inside', category: group.category });
                      }
                    }}
                    onDrop={(event) => {
                      if (dragState?.kind === 'agent' && group.projects.length === 0) {
                        handleAgentDropIntoGroup(event, group.category, group.projects);
                      }
                    }}
                    className="flex flex-col gap-0.5 pl-2"
                  >
                    {group.projects.length > 0 ? (
                      group.projects.map((agent, index) =>
                        renderAgentEntry(agent, { kind: 'category', category: group.category }, group.projects, index))
                    ) : (
                      <p
                        className={cn(
                          'rounded-[var(--radius-v1-sm)] border border-dashed px-2.5 py-1.5 text-[11px] text-[var(--fg-tertiary)] transition-[background-color,border-color] duration-100',
                          isAgentDropInside ? 'border-[var(--accent)] bg-[var(--accent-soft)] text-[var(--accent)]' : 'border-[var(--border-subtle)]',
                        )}
                      >
                        {t('v1.sidebar.emptyGroupDrop')}
                      </p>
                    )}
                  </div>
                ) : null}
              </div>
            );
          })}

          {showUncategorizedDropZone ? (
            <div
              data-sidebar-section="uncategorized"
              onDragOver={(event) => {
                if (dragState?.kind === 'agent' && dragState.sourceBucketKey !== '__uncategorized__') {
                  event.preventDefault();
                  event.dataTransfer.dropEffect = 'move';
                  setDropHint({ kind: 'uncategorized-inside' });
                }
              }}
              onDragLeave={(event) => {
                if (!event.currentTarget.contains(event.relatedTarget as Node | null)) {
                  setDropHint((prev) => (prev?.kind === 'uncategorized-inside' ? null : prev));
                }
              }}
              onDrop={handleAgentDropIntoUncategorized}
              className={cn(
                'flex flex-col gap-0.5 rounded-[var(--radius-v1-sm)] transition-[background-color,box-shadow] duration-100',
                dropHint?.kind === 'uncategorized-inside' && 'v1-drop-inside p-1',
              )}
            >
              <div className="px-2 pt-1 pb-0.5">
                <V1SectionLabel>{t('w2.shell.uncategorized')}</V1SectionLabel>
              </div>
              {grouped.uncategorized.length > 0 ? (
                grouped.uncategorized.map((agent, index) =>
                  renderAgentEntry(agent, { kind: 'uncategorized' }, grouped.uncategorized, index))
              ) : (
                <p className="rounded-[var(--radius-v1-sm)] border border-dashed border-[var(--accent-border)] px-2.5 py-1.5 text-[11px] text-[var(--accent)]">
                  {t('v1.sidebar.dropToUncategorized')}
                </p>
              )}
            </div>
          ) : null}
        </div>
      )}

      {(peers?.peers?.length ?? 0) > 0 ? (
        <details className="px-2 pt-2">
          <summary className="cursor-pointer text-xs text-[var(--fg-secondary)]">{t('w3a.chat.peerAgents')}</summary>
          {peers?.peers.map((peer) => (
            <section key={peer.service_id} className="mt-2 grid gap-1 text-xs">
              <a className="font-medium hover:underline" href={peer.origin} target="_blank" rel="noreferrer">
                {peer.environment} · {t(peer.status === 'online' ? 'common.online' : 'common.offline')}
              </a>
              {peer.projects.map((project) => (
                <a key={project.id} className="truncate hover:underline" href={new URL('/#/agents/' + encodeURIComponent(project.id) + '/chat', peer.origin).href} target="_blank" rel="noreferrer">
                  {project.name}
                </a>
              ))}
            </section>
          ))}
        </details>
      ) : null}

      {archivedIds.size > 0 ? (
        <details className="px-2 pt-2">
          <summary className="cursor-pointer text-xs text-[var(--fg-secondary)]">
            {t('v1.project.archivedBadge')} ({archivedIds.size})
          </summary>
          {projects?.filter((agent) => archivedIds.has(agent.id)).map((agent) => (
            <Link key={agent.id} to={smartAgentHref(pathname, agent.id)} className={ROW_CLASS} onClick={onNavigate}>
              <ProjectMark id={agent.id} name={agent.name} identity={agent.identity} className="size-[15px] rounded-[3px] text-[9px] opacity-75" />
              <span className="min-w-0 flex-1 truncate">{agent.name}</span>
            </Link>
          ))}
        </details>
      ) : null}

      {projects && projects.length === 0 ? (
        <button
          type="button"
          onClick={(event) => onOpenNewAgent(event.currentTarget)}
          className="flex h-7 cursor-pointer items-center gap-1.5 rounded-[var(--radius-v1-sm)] px-2.5 text-left text-xs text-[var(--fg-tertiary)] transition-[background-color,color] duration-[75ms] hover:bg-[var(--bg-hover)] hover:text-[var(--fg-primary)]"
        >
          <Plus className="size-3.5" aria-hidden="true" />
          <span>{t('v1.shell.createFirstProject')}</span>
        </button>
      ) : null}
    </nav>
  );
}
