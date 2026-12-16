// Console v1.0 Shell (IA v2.1 + twenty × dub × orca pure achromatic craft).
// Separates frequent actions, Agents and management (adaptive 1–2 level tree, zero task-list duplication)
// with a 14% translucent hairline, locks the left header strictly to the site-wide 48px baseline,
// and holds `:root[data-ui="v1"]` as the sole Console design language.
import { useQuery, useQueryClient } from '@tanstack/react-query';
import {
  Activity,
  BookOpen,
  CalendarClock,
  Wrench,
  Cpu,
  Inbox,
  Monitor,
  Moon,
  Search,
  Settings,
  Sun,
  X,
} from 'lucide-react';
import { Fragment, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { focusInvoker, useNavigationDrawer } from './use-navigation-drawer';
import { NavLink, Outlet, useLocation, useNavigate } from 'react-router';
import { bannerNotes, type BannerNote } from '@shared/labels.ts';
import { EMPTY_SIDEBAR_GROUPS } from '@shared/agent-identity.ts';
import { useInbox } from './inbox/use-inbox';
import { taskNeedsOwnerAttention } from '@shared/task-semantics.ts';
import { formatTime, fullTime } from '@shared/time.ts';
import { HashLink } from '@/components/bits';
import { NewProjectDialog } from '@/components/new-project';
import { AccountQuotaPopover } from '@/components/account-quota-popover';
import { ConsoleVersionNotice } from '@/components/console-version-notice';
import type { DirectoryView } from '@shared/project-directory.ts';
import { Palette, type PaletteTarget } from '@/components/palette';
import { api, messageOf, post, put } from '@/lib/api';
import { useI18n } from '@/lib/i18n';
import { useLive, useLiveState } from '@/lib/live-context';
import { groupActiveProjects, archivedProjectIds } from '@/lib/projects';
import { PAGE, projectsQuery, sidebarProjectsQuery, stateQuery, tasksQuery, type SidebarProject } from '@/lib/queries';
import { applyTheme, readTheme, saveTheme, syncColorSchemeMeta, type ThemeChoice } from '@/lib/theme';
import type { ServiceState } from '@/lib/types';
import { cn } from '@/lib/utils';
import { V1MobileNavContext, type V1MobileNavState } from './mobile-nav.tsx';
import { V1Button, V1ResizeHandle, V1SectionLabel } from './primitives.tsx';
import { AgentIdentityDialog } from './sidebar/agent-identity-picker.tsx';
import { SidebarAgentTree } from './sidebar/sidebar-agent-tree.tsx';
import { DissolveGroupDialog, SidebarGroupNameDialog, type SidebarGroupDialogState } from './sidebar/sidebar-group-dialogs.tsx';
import { useSidebarOrganization } from './sidebar/use-sidebar-organization.ts';
import {
  DesktopDeviceSidebarTrigger,
  DesktopExecutionDialog,
  useDesktopDialogTrigger,
} from './desktop-device/device-control.tsx';

const MAC = typeof navigator !== 'undefined' && /mac/i.test(navigator.platform);
const SIDEBAR_WIDTH_KEY = 'tycho.v1.sidebarWidth';
const EXPANDED_AGENTS_KEY = 'tycho.v1.expandedAgents';
const DEFAULT_SIDEBAR_WIDTH = 224;
const MIN_SIDEBAR_WIDTH = 180;
const MAX_SIDEBAR_WIDTH = 320;
const AGENT_TABS = new Set(['chat', 'work', 'schedule', 'files', 'wiki', 'settings']);

function readExpandedAgents(): Record<string, boolean> {
  try {
    const raw = localStorage.getItem(EXPANDED_AGENTS_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const out: Record<string, boolean> = {};
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof v === 'boolean') out[k] = v;
    }
    return out;
  } catch {
    return {};
  }
}

function writeExpandedAgents(map: Record<string, boolean>): void {
  try {
    localStorage.setItem(EXPANDED_AGENTS_KEY, JSON.stringify(map));
  } catch {
    // Ignore storage refusal.
  }
}

function readSidebarWidth(): number {
  try {
    const raw = localStorage.getItem(SIDEBAR_WIDTH_KEY);
    if (!raw) return DEFAULT_SIDEBAR_WIDTH;
    const n = Number(raw);
    if (!Number.isFinite(n)) return DEFAULT_SIDEBAR_WIDTH;
    return Math.max(MIN_SIDEBAR_WIDTH, Math.min(MAX_SIDEBAR_WIDTH, Math.round(n)));
  } catch {
    return DEFAULT_SIDEBAR_WIDTH;
  }
}

function writeSidebarWidth(width: number): void {
  try {
    localStorage.setItem(SIDEBAR_WIDTH_KEY, String(width));
  } catch {
    // Ignore storage refusal.
  }
}

// Crisp monochrome Tycho astrolabe mark for v1 chrome (zero gradient/neon).
function V1BrandMark({ className }: { className?: string }) {
  return (
    <svg viewBox="0 0 24 24" className={className} aria-hidden="true">
      <rect width="24" height="24" rx="5" fill="var(--cta-bg)" />
      <path d="M6.5 8h11M12 8v9.5" fill="none" stroke="var(--cta-fg)" strokeWidth="2.1" strokeLinecap="round" />
      <circle cx="17.5" cy="14.5" r="1.6" fill="var(--cta-fg)" opacity="0.72" />
    </svg>
  );
}

// Compute smart target URL when clicking an agent in the left sidebar:
// preserves current agent sub-tab (`chat|work|files|wiki|settings`) and drops `?lead=`/`?file=`.
export function smartAgentHref(pathname: string, targetAgentId: string): string {
  const match = /^\/(?:v1\/)?(?:agents|projects)\/[^/]+\/([^/]+)/.exec(pathname);
  const currentTab = match?.[1] && AGENT_TABS.has(match[1]) ? match[1] : 'chat';
  return `/agents/${encodeURIComponent(targetAgentId)}/${currentTab}`;
}

// Compute 1-click target URL for a level-2 sub-lead row in the left sidebar:
// preserves `work` when already viewing Worklines, otherwise lands directly on the sub-lead's Chat.
export function smartLeadHref(pathname: string, targetAgentId: string, leadId: string): string {
  const match = /^\/(?:v1\/)?(?:agents|projects)\/[^/]+\/([^/]+)/.exec(pathname);
  const targetTab = match?.[1] === 'work' ? 'work' : 'chat';
  return `/agents/${encodeURIComponent(targetAgentId)}/${targetTab}?lead=${encodeURIComponent(leadId)}`;
}

export const smartProjectHref = smartAgentHref;

function V1Banner({
  notes,
  title,
  restore,
}: {
  notes: readonly BannerNote[];
  title: string;
  restore?: ServiceState['restore'];
}) {
  const { t } = useI18n();
  const client = useQueryClient();
  const live = useLive();
  if (!notes.length && !restore) return null;
  const held = restore?.held_tasks.length ?? 0;

  return (
    <div
      role="status"
      title={title}
      className="flex flex-none flex-wrap items-center justify-center gap-x-3 gap-y-1 border-b border-[var(--border-subtle)] bg-[var(--surface-subtle)] px-4 py-1 text-xs text-[var(--fg-primary)]"
    >
      {notes.map(({ text, href, label, detail }, index) => (
        <Fragment key={text}>
          {index > 0 ? <span aria-hidden="true">·</span> : null}
          <span title={detail || undefined} data-diagnostic-detail={detail || undefined}>
            {text}
            {href ? <HashLink href={href} className="ml-1.5 underline">{label}</HashLink> : null}
          </span>
        </Fragment>
      ))}
      {restore ? (
        <V1Button
          size="xs"
          variant="secondary"
          disabled={held > 0}
          onClick={async () => {
            try {
              await post('/api/restore/confirm');
              await Promise.all([
                client.invalidateQueries({ queryKey: ['state'] }),
                client.invalidateQueries({ queryKey: [PAGE] }),
              ]);
            } catch (err) {
              live.showError(messageOf(err));
            }
          }}
        >
          {t('core.shell.restoreConfirm')}
        </V1Button>
      ) : null}
    </div>
  );
}

const NAV_ROW = [
  'group/v1nav flex min-h-7 min-w-0 items-center gap-2 rounded-[var(--radius-v1-sm)] px-2.5 text-[13px] leading-snug',
  'text-[var(--fg-secondary)] no-underline transition-[background-color,color] duration-[75ms]',
  'hover:bg-[var(--bg-hover)] hover:text-[var(--fg-primary)]',
  'aria-[current=page]:bg-[var(--bg-active)] aria-[current=page]:font-medium aria-[current=page]:text-[var(--accent)]',
].join(' ');

const THEME_OPTIONS: readonly { value: ThemeChoice; icon: typeof Monitor; labelKey: string }[] = [
  { value: 'system', icon: Monitor, labelKey: 'v1.shell.themeSystem' },
  { value: 'light', icon: Sun, labelKey: 'v1.shell.themeLight' },
  { value: 'dark', icon: Moon, labelKey: 'v1.shell.themeDark' },
];

export function V1Shell() {
  const { locale, pack, setLocale, t } = useI18n();
  const location = useLocation();
  const navigate = useNavigate();
  const live = useLive();
  const { connected, lastUpdate, error } = useLiveState();
  const client = useQueryClient();

  const [sidebarWidth, setSidebarWidth] = useState<number>(readSidebarWidth);
  const [expandedOverrides, setExpandedOverrides] = useState<Record<string, boolean>>(readExpandedAgents);
  const [dormantOpenByAgent, setDormantOpenByAgent] = useState<Record<string, boolean>>({});
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [recentTargets, setRecentTargets] = useState<PaletteTarget[]>([]);
  const dialogInvoker = useRef<HTMLElement | null>(null);
  function openShellDialog(setOpen: (open: boolean) => void, trigger: Element | null) {
    dialogInvoker.current = trigger instanceof HTMLElement ? trigger : null;
    setOpen(true);
  }
  const [creatingAgent, setCreatingAgent] = useState(false);
  const [identityTarget, setIdentityTarget] = useState<SidebarProject | null>(null);
  const [groupDialog, setGroupDialog] = useState<SidebarGroupDialogState | null>(null);
  const [dissolveTarget, setDissolveTarget] = useState<{ category: string; count: number } | null>(null);
  const [desktopDialogOpen, setDesktopDialogOpen] = useState(false);
  const overlayOpen = paletteOpen || creatingAgent || desktopDialogOpen || identityTarget !== null || groupDialog !== null || dissolveTarget !== null;
  const { inDrawer, drawerOpen, setDrawerOpen, drawerRef } = useNavigationDrawer(overlayOpen);
  const [theme, setTheme] = useState<ThemeChoice>(readTheme);
  const sidebarOrg = useSidebarOrganization();
  useDesktopDialogTrigger(() => {
    dialogInvoker.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    setDesktopDialogOpen(true);
  });

  // Keep `:root[data-ui="v1"]` locked before first paint and synchronize the active color scheme.
  useLayoutEffect(() => {
    const root = document.documentElement;
    root.removeAttribute('data-skin');
    root.setAttribute('data-ui', 'v1');
    const initial = readTheme();
    applyTheme(initial);
    syncColorSchemeMeta(initial);
  }, []);

  // Cross-tab theme sync via storage event.
  useEffect(() => {
    const onStorage = (event: StorageEvent) => {
      if (event.key === 'tycho.theme' || event.key === null) {
        const next = readTheme();
        setTheme(next);
        applyTheme(next);
        syncColorSchemeMeta(next);
      }
    };
    window.addEventListener('storage', onStorage);
    return () => window.removeEventListener('storage', onStorage);
  }, []);

  // Global Cmd/Ctrl+K command palette shortcut.
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key.toLowerCase() !== 'k' || !(event.ctrlKey || event.metaKey) || event.altKey || event.shiftKey) return;
      event.preventDefault();
      if (overlayOpen && !paletteOpen) return;
      if (paletteOpen) setPaletteOpen(false);
      else openShellDialog(setPaletteOpen, document.activeElement);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [paletteOpen, overlayOpen]);

  useEffect(() => { live.showError(null); }, [live, location.pathname, location.search]);

  // Live service & badge queries (real APIs only).
  const { data: service } = useQuery(stateQuery);
  const { data: sidebarData } = useQuery(sidebarProjectsQuery);
  const projects = sidebarData?.projects;
  const sidebarGroups = sidebarData?.sidebar_groups ?? EMPTY_SIDEBAR_GROUPS;
  const peers = useQuery({
    queryKey: [PAGE, 'project-directory'],
    queryFn: ({ signal }) => api<DirectoryView>('/api/project-directory', { signal }),
    retry: false,
  });
  const [browsingAgents, setBrowsingAgents] = useState(false);
  const { data: directory } = useQuery({ ...projectsQuery, enabled: browsingAgents || drawerOpen, refetchInterval: false });
  const directoryById = useMemo(() => new Map(directory?.map(agent => [agent.id, agent])), [directory]);
  const { data: listing } = useQuery(tasksQuery);
  const lastServerLocale = useRef<string | undefined>(undefined);
  useEffect(() => {
    if (!service?.locale) return;
    if (lastServerLocale.current !== service.locale) {
      lastServerLocale.current = service.locale;
      if (service.locale !== locale) setLocale(service.locale);
    }
  }, [service?.locale, locale, setLocale]);

  const groups = useMemo(() => groupActiveProjects(projects ?? [], sidebarGroups), [projects, sidebarGroups]);
  const archivedIds = useMemo(() => archivedProjectIds(projects ?? []), [projects]);

  // Count owner actions using the same task and approval facts as the inbox.
  const allTasks = useMemo(
    () => [...(listing?.tasks ?? []), ...(listing?.children ?? [])],
    [listing?.tasks, listing?.children],
  );
  const runningCount = useMemo(() => {
    return allTasks.filter(task => task.state === 'running' && (task.project_id == null || !archivedIds.has(task.project_id))).length;
  }, [allTasks, archivedIds]);

  const { pending } = useInbox({ sidebarArchived: archivedIds });
  const inboxCount = pending.length;

  const bannerList = useMemo<BannerNote[]>(() => [
    ...(!connected && lastUpdate ? [{ text: t('nav.disconnected', { at: formatTime(lastUpdate) }) }] : []),
    ...(service ? bannerNotes({
      dispatch: {
        degraded: Boolean(service.dispatch.degraded),
        recovering: Boolean(service.dispatch.recovering),
        paused: service.dispatch.paused ?? null,
      },
      router: service.router,
      channels: service.channels,
    }) : []),
  ], [connected, lastUpdate, service, t]);

  const activeAgentId = useMemo(() => {
    const match = /^\/(?:v1\/)?(?:agents|projects)\/([^/]+)/.exec(location.pathname);
    return match?.[1] ? decodeURIComponent(match[1]) : null;
  }, [location.pathname]);

  const activeLeadId = useMemo(() => {
    if (!activeAgentId) return null;
    const raw = new URLSearchParams(location.search).get('lead');
    return raw && raw !== 'root' && raw !== 'all' ? raw : null;
  }, [activeAgentId, location.search]);

  useEffect(() => {
    const [, area, , tab] = location.pathname.split('/');
    const params = new URLSearchParams(location.search);
    const agent = projects?.find(project => project.id === activeAgentId);
    const lead = directoryById.get(activeAgentId ?? '')?.leads?.find(item => item.id === activeLeadId);
    const taskId = params.get('task') || params.get('thread');
    const task = taskId && allTasks.find(item => item.id === taskId);
    const pages: Record<string, string> = { dispatch: 'v1.shell.navDispatch', inbox: 'v1.shell.navInbox', wiki: 'v1.shell.navWiki', schedule: 'v1.shell.navSchedule',
      compute: 'v1.shell.navCompute', system: 'v1.shell.navSystem', skills: 'nav.skills', legacy: 'project.legacyRecord' };
    const tabs: Record<string, string> = { chat: 'v1.project.tabChat', work: 'v1.project.tabWork', files: 'v1.project.tabFiles',
      schedule: 'v1.shell.navSchedule', wiki: 'v1.project.tabWiki', settings: 'v1.project.tabSettings' };
    const pageKey = area === 'agents' ? tabs[tab ?? 'chat'] : pages[area ?? ''];
    document.title = [task && task.title, lead?.name, agent?.name, pageKey && t(pageKey), 'tycho'].filter(Boolean).join(' · ');
  }, [activeAgentId, activeLeadId, allTasks, directoryById, location.pathname, location.search, projects, t]);

  // Aggregate per-sub-lead live counts from shared tasks and approvals (zero N+1 calls).
  const leadActivity = useMemo(() => {
    const running = new Map<string, number>();
    const waiting = new Map<string, number>();
    const heldReviewIds = new Set(
      allTasks
        .map((task) => (task.review_gate?.kind === 'review_held' ? task.review_gate.review_task_id : null))
        .filter((id): id is string => Boolean(id)),
    );
    for (const task of allTasks) {
      if (!task.project_id || !task.lead_id || archivedIds.has(task.project_id)) continue;
      const key = `${task.project_id}::${task.lead_id}`;
      if (task.state === 'running') {
        running.set(key, (running.get(key) ?? 0) + 1);
      }
      if (task.summary?.leaf !== false && !heldReviewIds.has(task.id) && taskNeedsOwnerAttention(task)) {
        waiting.set(key, (waiting.get(key) ?? 0) + 1);
      }
    }
    for (const item of pending) {
      if (item.kind !== 'decision') continue;
      const { card } = item;
      if (card.state !== 'open' || card.task_id != null || !card.project_id || !card.lead_id) continue;
      if (archivedIds.has(card.project_id)) continue;
      const key = `${card.project_id}::${card.lead_id}`;
      waiting.set(key, (waiting.get(key) ?? 0) + 1);
    }
    return { running, waiting };
  }, [allTasks, archivedIds, pending]);

  function toggleAgentExpanded(agentId: string, currentlyExpanded: boolean): void {
    setExpandedOverrides((prev) => {
      const next = { ...prev, [agentId]: !currentlyExpanded };
      writeExpandedAgents(next);
      return next;
    });
  }

  function toggleDormantLeads(agentId: string, currentlyOpen: boolean): void {
    setDormantOpenByAgent((prev) => ({ ...prev, [agentId]: !currentlyOpen }));
  }

  function handleThemeChange(next: ThemeChoice): void {
    saveTheme(next);
    syncColorSchemeMeta(next);
    setTheme(next);
  }

  function toggleLocale(): void {
    const next = locale.startsWith('zh') ? 'en' : 'zh-CN';
    setLocale(next);
    void put('/api/settings/ui.locale', { value: next })
      .then(() => client.invalidateQueries({ queryKey: stateQuery.queryKey }))
      .catch(() => { /* keep local preference */ });
  }

  function handleSidebarResize(next: number): void {
    setSidebarWidth(next);
    writeSidebarWidth(next);
  }

  function handleSidebarReset(): void {
    setSidebarWidth(DEFAULT_SIDEBAR_WIDTH);
    writeSidebarWidth(DEFAULT_SIDEBAR_WIDTH);
  }

  const mobileNavValue = useMemo<V1MobileNavState>(() => ({
    open: drawerOpen,
    openDrawer: () => setDrawerOpen(true),
    closeDrawer: () => setDrawerOpen(false),
  }), [drawerOpen]);

  const globalItems = [
    {
      to: '/dispatch',
      label: t('v1.shell.navDispatch'),
      icon: Activity,
      badge: runningCount > 0 ? { text: String(runningCount), tone: 'running' as const } : null,
    },
    {
      to: '/inbox',
      label: t('v1.shell.navInbox'),
      icon: Inbox,
      badge: inboxCount > 0 ? { text: String(inboxCount), tone: 'waiting' as const } : null,
    },
    { to: '/schedule', label: t('v1.shell.navSchedule'), icon: CalendarClock, badge: null },
  ];
  const management = [
    { to: '/compute', label: t('v1.shell.navCompute'), icon: Cpu },
    { to: '/wiki', label: t('v1.shell.navWiki'), icon: BookOpen },
    { to: '/skills', label: t('nav.skills'), icon: Wrench },
    { to: '/system', label: t('v1.shell.navSystem'), icon: Settings },
  ];

  const container = drawerOpen ? drawerRef.current : undefined;
  const treeContainer = inDrawer ? drawerRef.current : undefined;
  // Opening the modal changes the shell and quota controls, not the list or its menus.
  const agentTree = useMemo(() => (
    <SidebarAgentTree
      portalContainer={treeContainer}
      pathname={location.pathname}
      projects={projects}
      grouped={groups}
      archivedIds={archivedIds}
      directoryById={directoryById}
      peers={peers.data}
      activeAgentId={activeAgentId}
      activeLeadId={activeLeadId}
      expandedOverrides={expandedOverrides}
      dormantOpenByAgent={dormantOpenByAgent}
      leadActivity={leadActivity}
      announcement={sidebarOrg.announcement}
      smartAgentHref={smartAgentHref}
      smartLeadHref={smartLeadHref}
      onStartBrowsing={() => setBrowsingAgents(true)}
      onNavigate={() => setDrawerOpen(false)}
      onToggleAgentExpanded={toggleAgentExpanded}
      onToggleDormantLeads={toggleDormantLeads}
      onOpenNewAgent={(trigger) => openShellDialog(setCreatingAgent, trigger)}
      onOpenNewGroup={trigger => setGroupDialog({ kind: 'create', trigger })}
      onOpenAssignNewGroup={(agent) => setGroupDialog({ kind: 'create-and-assign', agent })}
      onOpenRenameGroup={(category) => setGroupDialog({ kind: 'rename', from: category })}
      onOpenDissolveGroup={(category, count) => setDissolveTarget({ category, count })}
      onOpenEditIdentity={(agent) => setIdentityTarget(agent)}
      onPatchAgent={sidebarOrg.patchAgent}
      onReorderAgentsInBucket={sidebarOrg.reorderAgentsInBucket}
      onMoveAgentAcrossBuckets={sidebarOrg.moveAgentAcrossBuckets}
      onToggleGroupCollapsed={sidebarOrg.toggleGroupCollapsed}
      onReorderGroups={sidebarOrg.reorderGroups}
    />
  ), [
    treeContainer, location.pathname, projects, groups, archivedIds, directoryById, peers.data,
    activeAgentId, activeLeadId, expandedOverrides, dormantOpenByAgent, leadActivity,
    sidebarOrg.announcement, sidebarOrg.patchAgent, sidebarOrg.reorderAgentsInBucket,
    sidebarOrg.moveAgentAcrossBuckets, sidebarOrg.toggleGroupCollapsed, sidebarOrg.reorderGroups,
  ]);

  const sidebar = (
    <div className="flex h-full min-h-0 flex-col overflow-y-auto scroll-pt-12 overscroll-none shell:overscroll-contain bg-[var(--surface-chrome)] text-[var(--fg-primary)]">
      {/* Top chrome: strictly locked to site-wide 48px baseline (`h-12`) */}
      <div
        data-slot="v1-sidebar-topbar"
        className="sticky top-0 z-10 flex h-12 flex-none items-center justify-between gap-2 border-b border-[var(--border-subtle)] bg-[var(--surface-chrome)] px-3"
      >
        <div className="flex min-w-0 items-center gap-2">
          <V1BrandMark className="size-4 flex-none" />
          <span translate="no" className="text-[13.5px] font-semibold tracking-[-0.02em] text-[var(--fg-primary)]">
            tycho
          </span>
          <span role="img"
            title={connected ? t('v1.shell.liveConnected') : t('v1.shell.liveReconnecting')}
            aria-label={connected ? t('v1.shell.liveConnected') : t('v1.shell.liveReconnecting')}
            className="inline-flex items-center gap-1 text-[10.5px] leading-none text-[var(--fg-tertiary)]"
          >
            <span
              aria-hidden="true"
              className={cn(
                'size-1.5 rounded-full',
                connected ? 'bg-[var(--state-success)]' : 'bg-[var(--state-waiting)] motion-safe:animate-breathe',
              )}
            />
          </span>
        </div>

        <div className="flex flex-none items-center gap-1">
          <button
            type="button"
            id="sidebar-palette"
            onClick={event => openShellDialog(setPaletteOpen, event.currentTarget)}
            aria-label={t('v1.shell.commandTrigger')}
            title={t('v1.shell.commandTrigger')}
            className="inline-flex h-6 cursor-pointer items-center gap-1 rounded-[var(--radius-v1-xs)] border border-[var(--border-subtle)] bg-transparent px-1.5 text-[11px] text-[var(--fg-tertiary)] transition-[background-color,border-color,color] duration-[75ms] hover:border-[var(--border-input)] hover:bg-[var(--bg-hover)] hover:text-[var(--fg-primary)]"
          >
            <Search className="size-3" strokeWidth={1.65} aria-hidden="true" />
            <kbd className="font-mono text-[10px]">{MAC ? '⌘K' : 'Ctrl K'}</kbd>
          </button>
          {inDrawer ? (
            <button
              id="close-navigation"
              type="button"
              onClick={() => setDrawerOpen(false)}
              aria-label={t('v1.shell.closeNav')}
              className="inline-flex size-6 cursor-pointer items-center justify-center rounded-[var(--radius-v1-xs)] text-[var(--fg-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--fg-primary)]"
            >
              <X className="size-4" strokeWidth={1.65} aria-hidden="true" />
            </button>
          ) : null}
        </div>
      </div>

      {/* Scrollable nav region */}
      <div className="v1-sidebar-body flex min-h-0 flex-1 flex-col px-2 py-2 shell:py-3">

        <nav aria-label={t('v1.shell.sectionGlobal')} className="flex flex-col gap-0.5">
          <div className="px-2.5 pb-1">
            <V1SectionLabel>{t('v1.shell.sectionGlobal')}</V1SectionLabel>
          </div>
          {globalItems.map(({ to, label, icon: Icon, badge }) => (
            <NavLink
              key={to}
              to={to}
              data-v1-nav-row="global"
              onClick={() => setDrawerOpen(false)}
              className={NAV_ROW}
            >
              <Icon className="size-[15px] flex-none opacity-75 group-aria-[current=page]/v1nav:opacity-100" strokeWidth={1.65} aria-hidden="true" />
              <span className="min-w-0 flex-1 truncate">{label}</span>
              {badge ? (
                <span
                  className={cn(
                    'inline-flex min-h-4 min-w-4 flex-none items-center justify-center rounded-[var(--radius-v1-xs)] px-1 font-mono text-[10.5px] leading-none font-medium tabular-nums',
                    badge.tone === 'running'
                      ? 'text-[var(--fg-secondary)]'
                      : 'bg-[var(--state-waiting-soft)] text-[var(--state-waiting)]',
                  )}
                >
                  {badge.text}
                </span>
              ) : null}
            </NavLink>
          ))}
        </nav>

        {/* Physical 14% translucent divider between Global Command and Agents */}
        <div role="separator" className="my-3.5 mx-1 border-t border-[var(--border-section)]" />

        {/* Lower zone: Adaptive 1–2 level Personal Agents tree with server-persisted groups & ordering */}
        {agentTree}
      </div>

      <nav aria-label={t('w2.shell.manage')} className="flex flex-none flex-col gap-0.5 border-t border-[var(--border-subtle)] px-2 py-2">
        {management.map(({to, label, icon: Icon}) => <NavLink key={to} to={to} className={NAV_ROW} data-v1-nav-row="management" onClick={() => setDrawerOpen(false)}>
          <Icon className="size-[15px] flex-none" strokeWidth={1.65} aria-hidden="true" />{label}
        </NavLink>)}
      </nav>
      {(!inDrawer || drawerOpen) && <div className="flex flex-none flex-col gap-1.5 px-2 pb-2">
        <DesktopDeviceSidebarTrigger onOpen={(trigger) => {
          setDrawerOpen(false);
          openShellDialog(setDesktopDialogOpen, trigger);
        }} />
        <AccountQuotaPopover container={container} onNavigate={() => setDrawerOpen(false)} />
      </div>}
      {/* Streamlined chrome footer: borderless theme switcher & compact locale toggle */}
      <div className="flex min-h-12 shell:min-h-10 flex-none items-center justify-between gap-1 border-t border-[var(--border-subtle)] px-2.5">
        <div
          role="radiogroup"
          aria-label={t('v1.shell.themeAria')}
          className="inline-flex items-center gap-0.5"
        >
          {THEME_OPTIONS.map(({ value, icon: Icon, labelKey }) => {
            const active = theme === value;
            const label = t(labelKey);
            return (
              <button
                key={value}
                type="button"
                role="radio"
                aria-checked={active}
                aria-label={label}
                title={label}
                onClick={() => handleThemeChange(value)}
                className={cn(
                  'inline-flex size-6 cursor-pointer items-center justify-center rounded-[var(--radius-v1-xs)] transition-[background-color,color] duration-[75ms]',
                  active
                    ? 'bg-[var(--bg-active)] text-[var(--accent)]'
                    : 'text-[var(--fg-tertiary)] hover:bg-[var(--bg-hover)] hover:text-[var(--fg-primary)]',
                )}
              >
                <Icon className="size-3.5" strokeWidth={1.6} aria-hidden="true" />
              </button>
            );
          })}
        </div>

        <button
          type="button"
          id="sidebar-language"
          onClick={toggleLocale}
          aria-label={t('common.switchLanguage')}
          title={t('common.switchLanguage')}
          className="inline-flex h-6 cursor-pointer items-center rounded-[var(--radius-v1-xs)] px-1.5 font-mono text-[11px] text-[var(--fg-tertiary)] transition-[background-color,color] duration-[75ms] hover:bg-[var(--bg-hover)] hover:text-[var(--fg-primary)]"
        >
          {pack?.shortLabel ?? locale}
        </button>
      </div>
    </div>
  );

  return (
    <V1MobileNavContext value={mobileNavValue}>
      <div data-slot="v1-shell" className="flex h-dvh max-h-full w-full overflow-clip bg-[var(--surface-primary)] text-[var(--fg-primary)]">
        {/* Desktop left rail (>= 840px) */}
        <aside
          data-slot="v1-sidebar"
          style={{ width: `${sidebarWidth}px` }}
          className="hidden h-full flex-none flex-col overflow-clip [container:sidebar/size] shell:flex"
        >
          {!inDrawer && sidebar}
        </aside>
        <V1ResizeHandle
          side="right"
          value={sidebarWidth}
          min={MIN_SIDEBAR_WIDTH}
          max={MAX_SIDEBAR_WIDTH}
          label={t('v1.shell.resizeSidebar')}
          onResize={handleSidebarResize}
          onReset={handleSidebarReset}
          className="hidden shell:block"
        />

        {/* Mobile navigation drawer (< 840px) via native modal <dialog> */}
        <dialog
          ref={drawerRef}
          aria-label={t('v1.shell.sectionGlobal')}
          className="v1-drawer-dialog"
          onClick={(event) => {
            if (!overlayOpen && event.target === event.currentTarget) setDrawerOpen(false);
          }}
          onCancel={event => {
            if (overlayOpen) {
              event.preventDefault();
            } else {
              setDrawerOpen(false);
            }
          }}
          onClose={event => { if (!event.currentTarget.open) setDrawerOpen(false); }}
        >
          <div className="h-full w-[min(320px,88vw)] border-r border-[var(--border-strong)] shadow-[var(--shadow-popover)]">
            {inDrawer && sidebar}
          </div>
        </dialog>

        {/* Main workspace canvas */}
        <main
          data-slot="v1-main"
          className="relative flex min-h-0 min-w-0 flex-1 flex-col overflow-clip bg-[var(--surface-primary)]"
        >
          <ConsoleVersionNotice pageVersion={typeof __TYCHO_VERSION__ === 'string' ? __TYCHO_VERSION__ : ''} serviceVersion={service?.version} onRefresh={() => window.location.reload()} />
          <V1Banner
            notes={bannerList}
            title={lastUpdate ? fullTime(lastUpdate) : ''}
            restore={service?.restore}
          />
          <Outlet />
          {error ? (
            <div className="pointer-events-none absolute inset-x-0 bottom-4 z-30 flex justify-center px-4">
              <div className="pointer-events-auto flex max-w-[560px] items-start gap-2 rounded-[var(--radius-v1-md)] border border-[var(--failed-border)] bg-[var(--surface-elevated)] py-2 pr-2 pl-3.5 text-xs shadow-[var(--shadow-popover)]">
                <p role="alert" className="min-w-0 flex-1 py-0.5 text-[var(--state-failed)] wrap-anywhere">{error}</p>
                <V1Button variant="ghost" size="icon" aria-label={t('common.gotIt')} onClick={() => live.showError(null)}>
                  <X className="size-3.5" aria-hidden="true" />
                </V1Button>
              </div>
            </div>
          ) : null}
        </main>

        {paletteOpen && <Palette open={paletteOpen} onOpenChange={setPaletteOpen}
          recent={recentTargets}
          onVisit={target => {
            setDrawerOpen(false);
            setRecentTargets(items => [target, ...items.filter(item => item.path !== target.path)].slice(0, 6));
          }}
          container={container}
          onDismiss={() => focusInvoker(dialogInvoker.current, t('v1.shell.openNav'))}
          onNewProject={() => setCreatingAgent(true)} />}
        {creatingAgent && <NewProjectDialog
          container={container}
          onCloseAutoFocus={event => { event.preventDefault(); focusInvoker(dialogInvoker.current, t('v1.shell.openNav')); }}
          open={creatingAgent}
          onOpenChange={setCreatingAgent}
          title={t('v1.shell.newAgent')}
          description={t('v1.project.newAgentDesc')}
          onCreated={(created) => {
            void navigate(`/agents/${encodeURIComponent(created.id)}/chat`);
          }}
        />}
        <AgentIdentityDialog
          agent={identityTarget}
          container={container}
          onClose={() => setIdentityTarget(null)}
        />
        <SidebarGroupNameDialog
          state={groupDialog}
          existingCategories={groups.allCategories}
          container={container}
          onClose={() => setGroupDialog(null)}
          onCreateGroup={sidebarOrg.createGroup}
          onAssignNewGroup={sidebarOrg.assignNewGroup}
          onRenameGroup={sidebarOrg.renameGroup}
        />
        <DissolveGroupDialog
          target={dissolveTarget}
          onClose={() => setDissolveTarget(null)}
          onConfirmDissolve={sidebarOrg.dissolveGroup}
        />
        <DesktopExecutionDialog
          open={desktopDialogOpen}
          onClose={() => {
            setDesktopDialogOpen(false);
            dialogInvoker.current?.focus();
          }}
        />
      </div>
    </V1MobileNavContext>
  );
}
