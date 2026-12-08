// Console v1 Shell (IA v2.1 + twenty × dub × orca pure achromatic craft).
// Physically divides Global Command (5 items) and Agents (all active agents, zero task-list duplication)
// with a 14% translucent hairline, locks the left header strictly to the site-wide 48px baseline,
// and manages `:root[data-ui="v1"]` cleanly without polluting classic `#/`.
import { useQuery, useQueryClient } from '@tanstack/react-query';
import {
  Activity,
  ArrowLeft,
  BookOpen,
  ChevronDown,
  ChevronRight,
  Cpu,
  Inbox,
  Monitor,
  Moon,
  Pause,
  Plus,
  Search,
  Settings,
  Sun,
  X,
} from 'lucide-react';
import { createContext, Fragment, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Link, NavLink, Outlet, useLocation, useNavigate } from 'react-router';
import { bannerNotes, type BannerNote } from '@shared/labels.ts';
import { taskNeedsOwnerAttention } from '@shared/task-semantics.ts';
import { formatTime, fullTime } from '@shared/time.ts';
import { HashLink, ProjectMark } from '@/components/bits';
import { NewProjectDialog } from '@/components/new-project';
import { Palette } from '@/components/palette';
import { messageOf, post, put } from '@/lib/api';
import { syncDirectoryLocalePacks, useI18n } from '@/lib/i18n';
import { useLive, useLiveState } from '@/lib/live-context';
import { activeProjects, archivedProjectIds } from '@/lib/projects';
import { accountsQuery, doctorQuery, overviewQuery, PAGE, projectsQuery, stateQuery, tasksQuery } from '@/lib/queries';
import { applyTheme, applyThemeSkin, readTheme, readThemeSkin, saveTheme, type ThemeChoice } from '@/lib/theme';
import type { Project, ServiceState } from '@/lib/types';
import { cn } from '@/lib/utils';
import { V1Button, V1ResizeHandle, V1SectionLabel } from './primitives.tsx';
import { quotaQuery } from './queries.ts';
import type { ProjectLeadBriefWithSignals } from './types.ts';

const MAC = typeof navigator !== 'undefined' && /mac/i.test(navigator.platform);
const SIDEBAR_WIDTH_KEY = 'tycho.v1.sidebarWidth';
const EXPANDED_AGENTS_KEY = 'tycho.v1.expandedAgents';
const DEFAULT_SIDEBAR_WIDTH = 224;
const MIN_SIDEBAR_WIDTH = 180;
const MAX_SIDEBAR_WIDTH = 320;
const AGENT_TABS = new Set(['chat', 'work', 'files', 'wiki', 'settings']);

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

function syncColorSchemeMeta(choice: ThemeChoice): void {
  let meta = document.querySelector<HTMLMetaElement>('meta[name="color-scheme"]');
  if (!meta) {
    meta = document.createElement('meta');
    meta.name = 'color-scheme';
    document.head.appendChild(meta);
  }
  meta.content = choice === 'system' ? 'light dark' : choice;
}

export interface V1MobileNavState {
  open: boolean;
  openDrawer: () => void;
  closeDrawer: () => void;
}

const V1MobileNavContext = createContext<V1MobileNavState>({
  open: false,
  openDrawer: () => {},
  closeDrawer: () => {},
});

export function useV1MobileNav(): V1MobileNavState {
  return useContext(V1MobileNavContext);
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
  const match = /^\/v1\/(?:agents|projects)\/[^/]+\/([^/]+)/.exec(pathname);
  const currentTab = match?.[1] && AGENT_TABS.has(match[1]) ? match[1] : 'chat';
  return `/v1/agents/${encodeURIComponent(targetAgentId)}/${currentTab}`;
}

// Compute 1-click target URL for a level-2 sub-lead row in the left sidebar:
// preserves `work` when already viewing Worklines, otherwise lands directly on the sub-lead's Chat.
export function smartLeadHref(pathname: string, targetAgentId: string, leadId: string): string {
  const match = /^\/v1\/(?:agents|projects)\/[^/]+\/([^/]+)/.exec(pathname);
  const targetTab = match?.[1] === 'work' ? 'work' : 'chat';
  return `/v1/agents/${encodeURIComponent(targetAgentId)}/${targetTab}?lead=${encodeURIComponent(leadId)}`;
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
      className="flex flex-none flex-wrap items-center justify-center gap-x-3 gap-y-1 border-b border-[var(--border-subtle)] bg-[var(--state-waiting-soft)] px-4 py-1 text-xs text-[var(--state-waiting)]"
    >
      {notes.map(({ text, href, label }, index) => (
        <Fragment key={text}>
          {index > 0 ? <span aria-hidden="true">·</span> : null}
          <span>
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
  'group/v1nav flex h-7 min-w-0 items-center gap-2 rounded-[var(--radius-v1-sm)] px-2.5 text-[13px] leading-5',
  'text-[var(--fg-secondary)] no-underline transition-[background-color,color] duration-[75ms]',
  'hover:bg-[var(--bg-hover)] hover:text-[var(--fg-primary)]',
  'aria-[current=page]:bg-[var(--bg-active)] aria-[current=page]:font-medium aria-[current=page]:text-[var(--fg-primary)]',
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
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [creatingAgent, setCreatingAgent] = useState(false);
  const [theme, setTheme] = useState<ThemeChoice>(readTheme);
  const drawerRef = useRef<HTMLDialogElement | null>(null);
  const closeDrawerBtnRef = useRef<HTMLButtonElement | null>(null);

  // Activate `:root[data-ui="v1"]` before first paint, stripping classic skin bleed,
  // and cleanly restore classic theme/skin when leaving `/v1/*`.
  useLayoutEffect(() => {
    const root = document.documentElement;
    const prevStyle = root.getAttribute('style');
    const prevSkin = root.getAttribute('data-skin');
    root.removeAttribute('data-skin');
    root.removeAttribute('style');
    root.setAttribute('data-ui', 'v1');
    const initial = readTheme();
    applyTheme(initial);
    syncColorSchemeMeta(initial);
    return () => {
      root.removeAttribute('data-ui');
      if (prevSkin !== null) root.setAttribute('data-skin', prevSkin);
      if (prevStyle !== null) root.setAttribute('style', prevStyle);
      applyTheme(readTheme());
      applyThemeSkin(readThemeSkin());
    };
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
      setPaletteOpen((open) => !open);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  useEffect(() => {
    void syncDirectoryLocalePacks();
  }, []);

  // Close mobile drawer and clear stale page error on route change.
  useEffect(() => {
    setDrawerOpen(false);
    live.showError(null);
  }, [live, location.pathname]);

  // Sync native `<dialog>` for mobile navigation drawer.
  useEffect(() => {
    const el = drawerRef.current;
    if (!el) return;
    if (drawerOpen) {
      if (!el.open) {
        if (typeof el.showModal === 'function') el.showModal();
        else el.setAttribute('open', '');
      }
      closeDrawerBtnRef.current?.focus();
    } else if (el.open || el.hasAttribute('open')) {
      if (typeof el.close === 'function') el.close();
      else el.removeAttribute('open');
    }
  }, [drawerOpen]);

  // Live service & badge queries (real APIs only).
  const { data: service } = useQuery(stateQuery);
  const { data: overview } = useQuery(overviewQuery);
  const { data: projects } = useQuery(projectsQuery);
  const { data: listing } = useQuery(tasksQuery);
  const { data: accountsAndMachines } = useQuery({ ...accountsQuery, retry: false });
  const { data: quota } = useQuery({ ...quotaQuery, retry: false });
  const { data: doctor } = useQuery(doctorQuery);

  const lastServerLocale = useRef<string | undefined>(undefined);
  useEffect(() => {
    if (!service?.locale) return;
    if (lastServerLocale.current !== service.locale) {
      lastServerLocale.current = service.locale;
      if (service.locale !== locale) setLocale(service.locale);
    }
  }, [service?.locale, locale, setLocale]);

  const shownAgents = useMemo(() => activeProjects(projects ?? []), [projects]);
  const archivedIds = useMemo(() => archivedProjectIds(projects ?? []), [projects]);

  // Real badge counts for the 5 Global Command items.
  const allTasks = useMemo(
    () => [...(listing?.tasks ?? []), ...(listing?.children ?? [])],
    [listing?.tasks, listing?.children],
  );
  const runningCount = useMemo(() => {
    const fromTasks = allTasks.filter((task) => task.state === 'running' && (task.project_id == null || !archivedIds.has(task.project_id))).length;
    return fromTasks || (overview?.counts.moving ?? 0);
  }, [allTasks, archivedIds, overview?.counts.moving]);

  const inboxCount = useMemo(() => {
    const openApprovals = (overview?.approvals ?? []).filter(
      (card) => card.state === 'open' && (card.project_id == null || !archivedIds.has(card.project_id)),
    );
    const openProjectDecisions = openApprovals.filter((card) => card.task_id == null).length;
    const heldReviewIds = new Set(
      allTasks
        .map((task) => (task.review_gate?.kind === 'review_held' ? task.review_gate.review_task_id : null))
        .filter((id): id is string => Boolean(id)),
    );
    const waitingTasks = allTasks.filter(
      (task) => task.summary?.leaf !== false
        && !heldReviewIds.has(task.id)
        && taskNeedsOwnerAttention(task)
        && (task.project_id == null || !archivedIds.has(task.project_id)),
    ).length;
    return waitingTasks + openProjectDecisions;
  }, [overview?.approvals, allTasks, archivedIds]);

  const computeIssuesCount = useMemo(() => {
    let issues = overview?.counts.pool_outdated_nodes ?? 0;
    const reloginAccounts = (accountsAndMachines?.accounts ?? []).filter(
      (a) => a.credential === 'missing' || a.credential === 'rejected' || a.status?.rejected === true,
    ).length;
    const reloginQuota = (quota?.logins ?? []).filter((l) => l.status?.rejected === true).length;
    issues += Math.max(reloginAccounts, reloginQuota);
    return issues;
  }, [overview?.counts.pool_outdated_nodes, accountsAndMachines?.accounts, quota?.logins]);

  const doctorIssuesCount = useMemo(() => {
    if (!doctor || !doctor.checks) return 0;
    return doctor.checks.filter((check) => check.level === 'fail' || check.level === 'warn').length;
  }, [doctor]);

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
    const match = /^\/v1\/(?:agents|projects)\/([^/]+)/.exec(location.pathname);
    return match?.[1] ? decodeURIComponent(match[1]) : null;
  }, [location.pathname]);

  const activeLeadId = useMemo(() => {
    if (!activeAgentId) return null;
    const raw = new URLSearchParams(location.search).get('lead');
    return raw && raw !== 'root' && raw !== 'all' ? raw : null;
  }, [activeAgentId, location.search]);

  // Aggregate per-sub-lead live counts from existing `tasksQuery` and `overviewQuery` snapshots (zero N+1 calls).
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
    for (const card of overview?.approvals ?? []) {
      if (card.state !== 'open' || card.task_id != null || !card.project_id || !card.lead_id) continue;
      if (archivedIds.has(card.project_id)) continue;
      const key = `${card.project_id}::${card.lead_id}`;
      waiting.set(key, (waiting.get(key) ?? 0) + 1);
    }
    return { running, waiting };
  }, [allTasks, archivedIds, overview?.approvals]);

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
      to: '/v1/dispatch',
      label: t('v1.shell.navDispatch'),
      icon: Activity,
      badge: runningCount > 0 ? { text: String(runningCount), tone: 'running' as const } : null,
    },
    {
      to: '/v1/inbox',
      label: t('v1.shell.navInbox'),
      icon: Inbox,
      badge: inboxCount > 0 ? { text: String(inboxCount), tone: 'waiting' as const } : null,
    },
    {
      to: '/v1/wiki',
      label: t('v1.shell.navWiki'),
      icon: BookOpen,
      badge: null,
    },
    {
      to: '/v1/compute',
      label: t('v1.shell.navCompute'),
      icon: Cpu,
      badge: computeIssuesCount > 0 ? {
        text: String(computeIssuesCount),
        tone: 'failed' as const,
        title: t('v1.shell.computeIssues', { count: computeIssuesCount }),
      } : null,
    },
    {
      to: '/v1/system',
      label: t('v1.shell.navSystem'),
      icon: Settings,
      badge: doctorIssuesCount > 0 ? {
        text: String(doctorIssuesCount),
        tone: 'waiting' as const,
        title: t('v1.shell.doctorIssues', { count: doctorIssuesCount }),
      } : null,
    },
  ];

  const renderSidebarBody = (inDrawer: boolean) => (
    <div className="flex h-full min-h-0 flex-col bg-[var(--surface-chrome)] text-[var(--fg-primary)]">
      {/* Top chrome: strictly locked to site-wide 48px baseline (`h-12`) */}
      <div
        data-slot="v1-sidebar-topbar"
        className="flex h-12 flex-none items-center justify-between gap-2 border-b border-[var(--border-subtle)] px-3"
      >
        <div className="flex min-w-0 items-center gap-2">
          <V1BrandMark className="size-4 flex-none" />
          <span translate="no" className="text-[13.5px] font-semibold tracking-[-0.02em] text-[var(--fg-primary)]">
            tycho
          </span>
          <span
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
            onClick={() => { setDrawerOpen(false); setPaletteOpen(true); }}
            aria-label={t('v1.shell.commandTrigger')}
            title={t('v1.shell.commandTrigger')}
            className="inline-flex h-6 cursor-pointer items-center gap-1 rounded-[var(--radius-v1-xs)] border border-[var(--border-subtle)] bg-transparent px-1.5 text-[11px] text-[var(--fg-tertiary)] transition-[background-color,border-color,color] duration-[75ms] hover:border-[var(--border-input)] hover:bg-[var(--bg-hover)] hover:text-[var(--fg-primary)]"
          >
            <Search className="size-3" strokeWidth={1.65} aria-hidden="true" />
            <kbd className="font-mono text-[10px]">{MAC ? '⌘K' : 'Ctrl K'}</kbd>
          </button>
          {inDrawer ? (
            <button
              ref={closeDrawerBtnRef}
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
      <div className="flex min-h-0 flex-1 flex-col overflow-y-auto [scrollbar-gutter:stable] px-2 py-3">
        {/* Upper zone: Global Command (strictly 5 items, 28px rows) */}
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
                  title={badge.title}
                  className={cn(
                    'inline-flex h-4 min-w-4 flex-none items-center justify-center rounded-[var(--radius-v1-xs)] px-1 font-mono text-[10.5px] leading-none font-medium tabular-nums',
                    badge.tone === 'running'
                      ? 'bg-[var(--state-running-soft)] text-[var(--state-running)]'
                      : badge.tone === 'failed'
                        ? 'bg-[var(--state-failed-soft)] text-[var(--state-failed)]'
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

        {/* Lower zone: Adaptive 1–2 level Personal Agents tree (strictly capped at Agent -> Sub-lead; zero tasks) */}
        <nav aria-label={t('v1.shell.sectionProjects')} className="group/agentsec flex flex-col gap-0.5">
          <div className="flex h-6 items-center justify-between px-2.5 pb-0.5">
            <V1SectionLabel>{t('v1.shell.sectionProjects')}</V1SectionLabel>
            <button
              type="button"
              onClick={() => { setDrawerOpen(false); setCreatingAgent(true); }}
              aria-label={t('v1.shell.newAgent')}
              title={t('v1.shell.newAgent')}
              className="inline-flex size-5 cursor-pointer items-center justify-center rounded-[var(--radius-v1-xs)] text-[var(--fg-tertiary)] opacity-0 transition-[opacity,background-color,color] duration-[75ms] group-hover/agentsec:opacity-100 group-focus-within/agentsec:opacity-100 focus-visible:opacity-100 [@media(hover:none)]:opacity-100 hover:bg-[var(--bg-hover)] hover:text-[var(--fg-primary)]"
            >
              <Plus className="size-3.5" strokeWidth={1.75} aria-hidden="true" />
            </button>
          </div>
          {shownAgents.length > 0 ? (
            shownAgents.map((agent: Project) => {
              const target = smartAgentHref(location.pathname, agent.id);
              const nonRetiredLeads = ((agent.leads ?? []) as readonly ProjectLeadBriefWithSignals[]).filter(
                (lead) => lead.state !== 'retired',
              );
              const activeLeads = nonRetiredLeads.filter((lead) => lead.state === 'active');
              const dormantLeads = nonRetiredLeads.filter((lead) => lead.state === 'dormant');
              const hasSubLeads = nonRetiredLeads.length > 0;
              const isWithinAgent = activeAgentId === agent.id;
              const matchedLeadId = isWithinAgent && activeLeadId && nonRetiredLeads.some((l) => l.id === activeLeadId)
                ? activeLeadId
                : null;
              const isParentExactCurrent = isWithinAgent && matchedLeadId === null;
              const paused = agent.paused_at != null;

              if (!hasSubLeads) {
                // Direct personal agent (0 sub-leads): crisp single row, zero chevron, zero indentation.
                return (
                  <Link
                    key={agent.id}
                    to={target}
                    data-v1-nav-row="agent"
                    data-agent-tree="flat"
                    aria-current={isParentExactCurrent ? 'page' : undefined}
                    onClick={() => setDrawerOpen(false)}
                    title={agent.name}
                    className={NAV_ROW}
                  >
                    <ProjectMark name={agent.name} className="size-[15px] rounded-[3px] text-[9.5px]" />
                    <span className={cn('min-w-0 flex-1 truncate', paused && 'text-[var(--fg-tertiary)]')}>
                      {agent.name}
                    </span>
                    {paused ? (
                      <Pause className="size-3 flex-none text-[var(--fg-tertiary)]" strokeWidth={1.75} aria-label={t('v1.project.pausedBadge')} />
                    ) : null}
                    {agent.moving > 0 ? (
                      <span
                        aria-hidden="true"
                        className="size-1.5 flex-none rounded-full bg-[var(--state-success)]"
                      />
                    ) : null}
                    {agent.waiting > 0 ? (
                      <span className="inline-flex h-4 min-w-4 flex-none items-center justify-center rounded-[var(--radius-v1-xs)] bg-[var(--state-waiting-soft)] px-1 font-mono text-[10.5px] leading-none font-medium text-[var(--state-waiting)] tabular-nums">
                        {agent.waiting}
                      </span>
                    ) : null}
                  </Link>
                );
              }

              const leadStats = (lead: ProjectLeadBriefWithSignals) => {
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

              const renderLeadRow = (lead: ProjectLeadBriefWithSignals, dormant: boolean) => {
                const { runningDisplay, waitingCount, leadPaused } = leadStats(lead);
                const isLeadActive = isWithinAgent && matchedLeadId === lead.id;
                return (
                  <li key={lead.id}>
                    <Link
                      to={smartLeadHref(location.pathname, agent.id, lead.id)}
                      data-v1-nav-row="lead"
                      data-lead-id={lead.id}
                      data-lead-state={lead.state}
                      aria-current={isLeadActive ? 'page' : undefined}
                      onClick={() => setDrawerOpen(false)}
                      title={lead.name}
                      className={cn(
                        'flex h-[26px] min-w-0 items-center gap-1.5 rounded-[var(--radius-v1-sm)] px-2 text-[12.5px] leading-5 no-underline transition-[background-color,color] duration-[75ms]',
                        dormant ? 'text-[var(--fg-tertiary)]' : 'text-[var(--fg-secondary)]',
                        'hover:bg-[var(--bg-hover)] hover:text-[var(--fg-primary)]',
                        'aria-[current=page]:bg-[var(--bg-active)] aria-[current=page]:font-medium aria-[current=page]:text-[var(--fg-primary)]',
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
                        <Pause
                          className="size-2.5 flex-none text-[var(--state-waiting)]"
                          strokeWidth={1.75}
                          aria-label={t('v1.shell.leadPausedTitle')}
                        />
                      ) : null}
                      {runningDisplay > 0 ? (
                        <span
                          title={t('v1.shell.leadRunningTitle', { count: runningDisplay })}
                          className="flex-none font-mono text-[10.5px] leading-none font-medium text-[var(--state-running)] tabular-nums"
                        >
                          {runningDisplay}
                        </span>
                      ) : null}
                      {waitingCount > 0 ? (
                        <span
                          title={t('v1.shell.leadWaitingTitle', { count: waitingCount })}
                          className="inline-flex h-4 min-w-4 flex-none items-center justify-center rounded-[var(--radius-v1-xs)] bg-[var(--state-waiting-soft)] px-1 font-mono text-[10px] leading-none font-medium text-[var(--state-waiting)] tabular-nums"
                        >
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
                  data-agent-tree="nested"
                  data-expanded={expanded ? 'true' : 'false'}
                  className="flex flex-col"
                >
                  <div
                    className={cn(
                      'flex h-7 min-w-0 items-center rounded-[var(--radius-v1-sm)] transition-[background-color,color] duration-[75ms]',
                      isParentExactCurrent
                        ? 'bg-[var(--bg-active)] font-medium text-[var(--fg-primary)]'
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
                      aria-label={
                        expanded
                          ? t('v1.shell.collapseAgentLeads', { name: agent.name })
                          : t('v1.shell.expandAgentLeads', { name: agent.name })
                      }
                      onClick={() => toggleAgentExpanded(agent.id, expanded)}
                      className="ml-0.5 inline-flex size-5 flex-none cursor-pointer items-center justify-center rounded-[var(--radius-v1-xs)] text-[var(--fg-tertiary)] transition-[background-color,color] duration-[75ms] hover:bg-[var(--bg-hover)] hover:text-[var(--fg-primary)]"
                    >
                      {expanded ? (
                        <ChevronDown className="size-3" strokeWidth={1.75} aria-hidden="true" />
                      ) : (
                        <ChevronRight className="size-3" strokeWidth={1.75} aria-hidden="true" />
                      )}
                    </button>
                    <Link
                      to={target}
                      data-v1-nav-row="agent"
                      data-agent-tree="nested"
                      aria-current={isParentExactCurrent ? 'page' : undefined}
                      onClick={() => setDrawerOpen(false)}
                      title={agent.name}
                      className="flex h-full min-w-0 flex-1 items-center gap-2 pr-2.5 pl-0.5 text-[13px] leading-5 text-inherit no-underline"
                    >
                      <ProjectMark name={agent.name} className="size-[15px] rounded-[3px] text-[9.5px]" />
                      <span className={cn('min-w-0 flex-1 truncate', paused && 'text-[var(--fg-tertiary)]')}>
                        {agent.name}
                      </span>
                      {paused ? (
                        <Pause className="size-3 flex-none text-[var(--fg-tertiary)]" strokeWidth={1.75} aria-label={t('v1.project.pausedBadge')} />
                      ) : null}
                      {!expanded && agent.moving > 0 ? (
                        <span
                          aria-hidden="true"
                          className="size-1.5 flex-none rounded-full bg-[var(--state-success)]"
                        />
                      ) : null}
                      {!expanded && agent.waiting > 0 ? (
                        <span className="inline-flex h-4 min-w-4 flex-none items-center justify-center rounded-[var(--radius-v1-xs)] bg-[var(--state-waiting-soft)] px-1 font-mono text-[10.5px] leading-none font-medium text-[var(--state-waiting)] tabular-nums">
                          {agent.waiting}
                        </span>
                      ) : null}
                    </Link>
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
                            onClick={() => toggleDormantLeads(agent.id, showDormant)}
                            className="flex h-[24px] w-full cursor-pointer items-center gap-1 rounded-[var(--radius-v1-sm)] px-2 text-left text-[11px] text-[var(--fg-tertiary)] transition-[background-color,color] duration-[75ms] hover:bg-[var(--bg-hover)] hover:text-[var(--fg-secondary)]"
                          >
                            {showDormant ? (
                              <ChevronDown className="size-2.5 flex-none" strokeWidth={1.75} aria-hidden="true" />
                            ) : (
                              <ChevronRight className="size-2.5 flex-none" strokeWidth={1.75} aria-hidden="true" />
                            )}
                            <span className="tabular-nums">
                              {t('v1.shell.dormantLeadsCount', { count: dormantLeads.length })}
                            </span>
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
            })
          ) : projects ? (
            <button
              type="button"
              onClick={() => { setDrawerOpen(false); setCreatingAgent(true); }}
              className="flex h-7 cursor-pointer items-center gap-1.5 rounded-[var(--radius-v1-sm)] px-2.5 text-left text-xs text-[var(--fg-tertiary)] transition-[background-color,color] duration-[75ms] hover:bg-[var(--bg-hover)] hover:text-[var(--fg-primary)]"
            >
              <Plus className="size-3.5" aria-hidden="true" />
              <span>{t('v1.shell.createFirstProject')}</span>
            </button>
          ) : null}
        </nav>
      </div>

      {/* Streamlined chrome footer: borderless theme switcher, compact locale toggle, restrained Classic link */}
      <div className="flex h-10 flex-none items-center justify-between gap-1 border-t border-[var(--border-subtle)] px-2.5">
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
                    ? 'bg-[var(--bg-active)] text-[var(--fg-primary)]'
                    : 'text-[var(--fg-tertiary)] hover:bg-[var(--bg-hover)] hover:text-[var(--fg-primary)]',
                )}
              >
                <Icon className="size-3.5" strokeWidth={1.6} aria-hidden="true" />
              </button>
            );
          })}
        </div>

        <div className="flex items-center gap-1">
          <button
            type="button"
            onClick={toggleLocale}
            aria-label={t('common.switchLanguage')}
            title={t('common.switchLanguage')}
            className="inline-flex h-6 cursor-pointer items-center rounded-[var(--radius-v1-xs)] px-1.5 font-mono text-[11px] text-[var(--fg-tertiary)] transition-[background-color,color] duration-[75ms] hover:bg-[var(--bg-hover)] hover:text-[var(--fg-primary)]"
          >
            {pack?.shortLabel ?? locale}
          </button>
          <span aria-hidden="true" className="h-3 w-px bg-[var(--border-subtle)]" />
          <Link
            to="/"
            title={t('v1.shell.backClassicTitle')}
            className="inline-flex h-6 items-center gap-1 rounded-[var(--radius-v1-xs)] px-1.5 text-[11px] text-[var(--fg-tertiary)] no-underline transition-[background-color,color] duration-[75ms] hover:bg-[var(--bg-hover)] hover:text-[var(--fg-primary)]"
          >
            <ArrowLeft className="size-3" strokeWidth={1.65} aria-hidden="true" />
            <span>{t('v1.shell.backClassic')}</span>
          </Link>
        </div>
      </div>
    </div>
  );

  return (
    <V1MobileNavContext value={mobileNavValue}>
      <div className="flex h-dvh w-full overflow-clip bg-[var(--surface-primary)] text-[var(--fg-primary)]">
        {/* Desktop left rail (>= 840px) */}
        <aside
          data-slot="v1-sidebar"
          style={{ width: `${sidebarWidth}px` }}
          className="hidden h-full flex-none flex-col overflow-clip shell:flex"
        >
          {renderSidebarBody(false)}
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
          className="v1-drawer-dialog shell:hidden"
          onClick={(event) => {
            if (event.target === event.currentTarget) setDrawerOpen(false);
          }}
          onCancel={() => setDrawerOpen(false)}
          onClose={() => setDrawerOpen(false)}
        >
          <div className="h-full w-[min(264px,82vw)] border-r border-[var(--border-strong)] shadow-[var(--shadow-popover)]">
            {renderSidebarBody(true)}
          </div>
        </dialog>

        {/* Main workspace canvas */}
        <main
          data-slot="v1-main"
          className="relative flex min-h-0 min-w-0 flex-1 flex-col overflow-clip bg-[var(--surface-primary)]"
        >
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

        <Palette open={paletteOpen} onOpenChange={setPaletteOpen} onNewProject={() => setCreatingAgent(true)} />
        <NewProjectDialog
          open={creatingAgent}
          onOpenChange={setCreatingAgent}
          title={t('v1.shell.newAgent')}
          description={t('v1.project.newAgentDesc')}
          onCreated={(created) => {
            void navigate(`/v1/agents/${encodeURIComponent(created.id)}/chat`);
          }}
        />
      </div>
    </V1MobileNavContext>
  );
}
