// Tycho Console v1 Shell (IA v2.1 final spec):
// 232px left sidebar (<840px collapsible drawer) physically split into:
//   - Upper: Global Command (strictly 5 cross-system entries)
//   - 1px physical divider
//   - Lower: All active projects (zero MAX_PULSE_PROJECTS truncation) with 1-click smart switching
// Scopes all v1 visual tokens to `:root[data-ui="v1"]` and cleanly removes them on unmount
// so classic `/` stays 100% unpolluted.
import { useQuery, useQueryClient } from '@tanstack/react-query';
import {
  Activity,
  AlertTriangle,
  ArrowLeft,
  BookOpen,
  Check,
  Cpu,
  Inbox,
  Languages,
  Menu as MenuIcon,
  Monitor,
  Moon,
  Pause,
  Plus,
  Search,
  Settings,
  Settings2,
  Sun,
  X,
} from 'lucide-react';
import {
  Fragment,
  Suspense,
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { Link, NavLink, Outlet, useLocation, useNavigate, useOutletContext } from 'react-router';
import { bannerNotes, PROJECT_PAUSED_LABEL, restoreHeadline, type BannerNote } from '@shared/labels.ts';
import { formatTime, fullTime } from '@shared/time.ts';
import { HashLink } from '@/components/bits';
import { ConsoleVersionNotice } from '@/components/console-version-notice';
import { NewProjectDialog } from '@/components/new-project';
import { Palette } from '@/components/palette';
import { Mark } from '@/components/shell';
import { Menu, MenuContent, MenuItem, MenuTrigger } from '@/components/ui/menu';
import { api, messageOf, post, put } from '@/lib/api';
import { syncDirectoryLocalePacks, useI18n } from '@/lib/i18n';
import { useLive, useLiveState } from '@/lib/live-context';
import { activeProjects } from '@/lib/projects';
import {
  accountsOnlyQuery,
  doctorQuery,
  hostUpdateQuery,
  overviewQuery,
  PAGE,
  projectsQuery,
  stateQuery,
} from '@/lib/queries';
import { applyTheme, readTheme, saveTheme, THEME_CHOICES, type ThemeChoice } from '@/lib/theme';
import type { AccountsAndMachines, Message, Project, ServiceState } from '@/lib/types';
import { cn } from '@/lib/utils';
import {
  V1Button,
  V1CountBadge,
  V1Divider,
  V1Kbd,
  V1LoadingCard,
  V1StatusDot,
} from './primitives.tsx';
import type { V1GlobalNavId, V1ProjectTab, V1ShellOutletContext } from './types.ts';
import './tokens.css';

const VERSION = typeof __TYCHO_VERSION__ === 'string' ? __TYCHO_VERSION__ : '';
const MAC = typeof navigator !== 'undefined' && /mac/i.test(navigator.platform);
const V1_PROJECT_TAB_RE = /^\/v1\/projects\/[^/]+\/(chat|work|files|wiki|settings)(?:\/.*)?$/;
const V1_PROJECT_ID_RE = /^\/v1\/projects\/([^/]+)(?:\/|$)/;

const unassignedMessagesQuery = {
  queryKey: [PAGE, 'unassigned'],
  queryFn: async (): Promise<Message[]> => (await api<{ messages: Message[] }>('/api/messages/unassigned')).messages,
};

// Smart 1-click project switch (IA v2.1):
// - From `#/v1/projects/:oldId/<tab>` -> `#/v1/projects/:newId/<tab>` (drops stale `?lead=`)
// - From any global view -> `#/v1/projects/:newId/chat`
export function resolveV1ProjectSwitchTarget(currentPathname: string, targetProjectId: string): string {
  const encodedId = encodeURIComponent(targetProjectId);
  const tabMatch = V1_PROJECT_TAB_RE.exec(currentPathname);
  const tab: V1ProjectTab = (tabMatch?.[1] as V1ProjectTab | undefined) ?? 'chat';
  return `/v1/projects/${encodedId}/${tab}`;
}

export function currentV1ProjectId(pathname: string): string | null {
  const match = V1_PROJECT_ID_RE.exec(pathname);
  if (!match?.[1]) return null;
  try {
    return decodeURIComponent(match[1]);
  } catch {
    return match[1];
  }
}

function countNeedsRelogin(accountsData: AccountsAndMachines | undefined): number {
  if (!accountsData) return 0;
  if (Array.isArray(accountsData.logical_accounts)) {
    return accountsData.logical_accounts.filter((item) => item.needs_relogin).length;
  }
  let count = 0;
  for (const account of accountsData.accounts) {
    if (
      account.credential === 'missing'
      || account.credential === 'rejected'
      || account.status?.rejected === true
    ) {
      count += 1;
    }
  }
  for (const machine of accountsData.machines) {
    for (const login of machine.logins ?? []) {
      if (Boolean(login.refused) || login.status?.rejected === true || login.signed_in === false) {
        count += 1;
      }
    }
  }
  return count;
}

const THEME_ICONS: Record<ThemeChoice, typeof Monitor> = {
  system: Monitor,
  light: Sun,
  dark: Moon,
};

function V1ThemeSwitch({
  value,
  onChange,
}: {
  value: ThemeChoice;
  onChange: (next: ThemeChoice) => void;
}) {
  const { t } = useI18n();
  const groupName = useId();
  const labels: Record<ThemeChoice, string> = {
    system: t('nav.themeSystem'),
    light: t('nav.themeLight'),
    dark: t('nav.themeDark'),
  };
  return (
    <div
      role="radiogroup"
      aria-label={t('nav.themeSwitchLabel')}
      style={{
        backgroundColor: 'var(--bg-subtle)',
        borderColor: 'var(--border-default)',
      }}
      className="inline-flex flex-none flex-nowrap items-center rounded-[var(--radius-sm)] border p-[2px]"
    >
      {THEME_CHOICES.map(({ value: choice }) => {
        const Icon = THEME_ICONS[choice];
        const active = value === choice;
        const label = labels[choice];
        return (
          <label
            key={choice}
            title={label}
            style={active
              ? {
                  backgroundColor: 'var(--bg-elevated)',
                  color: 'var(--fg-primary)',
                  boxShadow: 'var(--shadow-sm)',
                }
              : { color: 'var(--fg-muted)' }}
            className={cn(
              'relative inline-flex min-h-[24px] min-w-[26px] cursor-pointer items-center justify-center rounded-[var(--radius-xs)] px-1.5 transition-[background-color,color] duration-150',
              'has-[:focus-visible]:outline-2 has-[:focus-visible]:outline-offset-1 has-[:focus-visible]:outline-[var(--accent)]',
              !active && 'hover:text-[var(--fg-primary)]',
            )}
          >
            <input
              type="radio"
              name={groupName}
              value={choice}
              checked={active}
              onChange={() => onChange(choice)}
              className="sr-only"
            />
            <Icon className="size-3.5" strokeWidth={1.5} aria-hidden="true" />
            <span className="sr-only">{label}</span>
          </label>
        );
      })}
    </div>
  );
}

function V1LanguageSwitch() {
  const { locale, pack, packs, setLocale, t } = useI18n();
  const client = useQueryClient();

  function choose(nextId: string): void {
    setLocale(nextId);
    void put('/api/settings/ui.locale', { value: nextId })
      .then(() => client.invalidateQueries({ queryKey: stateQuery.queryKey }))
      .catch(() => { /* local preference remains active */ });
  }

  return (
    <Menu>
      <MenuTrigger asChild>
        <button
          type="button"
          aria-label={t('common.switchLanguage')}
          title={t('common.switchLanguage')}
          style={{
            color: 'var(--fg-secondary)',
            borderColor: 'var(--border-default)',
            backgroundColor: 'var(--bg-surface)',
          }}
          className="inline-flex min-h-[28px] cursor-pointer items-center gap-1 rounded-[var(--radius-sm)] border px-2 font-mono text-[11px] leading-[14px] font-medium transition-[background-color,color] duration-150 hover:bg-[var(--bg-hover)] hover:text-[var(--fg-primary)]"
        >
          <Languages className="size-3.5 flex-none" strokeWidth={1.5} aria-hidden="true" />
          <span>{pack?.shortLabel ?? locale}</span>
        </button>
      </MenuTrigger>
      <MenuContent align="end" side="top" className="min-w-48">
        {packs.map((item) => {
          const active = item.id === locale;
          return (
            <MenuItem key={item.id} onSelect={() => choose(item.id)} className="flex items-center justify-between gap-2">
              <span className="flex min-w-0 items-center gap-1.5">
                <Check className={cn('size-3.5 flex-none', active ? 'opacity-100 text-primary' : 'opacity-0')} aria-hidden="true" />
                <span className="truncate font-medium">{item.nativeName}</span>
                <span className="font-mono text-2xs text-faint">{item.id}</span>
              </span>
              {!item.builtin ? (
                <span className="rounded bg-muted px-1 py-0.5 text-2xs text-muted-foreground">{t('nav.customLocale')}</span>
              ) : null}
            </MenuItem>
          );
        })}
        <MenuItem asChild className="mt-1 border-t border-border pt-1.5 text-xs text-muted-foreground">
          <Link to="/v1/system/settings">
            <Settings2 className="size-3.5" aria-hidden="true" />
            {t('nav.manageLocales')}
          </Link>
        </MenuItem>
      </MenuContent>
    </Menu>
  );
}

function V1Banner({ notes, title }: { notes: readonly BannerNote[]; title: string }) {
  if (notes.length === 0) return null;
  return (
    <div
      role="status"
      title={title}
      style={{
        backgroundColor: 'var(--st-warn-bg)',
        borderColor: 'var(--st-warn-bd)',
        color: 'var(--st-warn-fg)',
      }}
      className="flex flex-none flex-wrap items-center justify-center gap-x-2 gap-y-1 border-b px-4 py-1.5 text-center text-[12px] leading-[17px]"
    >
      <span>
        {notes.map(({ text, href, label }, index) => (
          <Fragment key={text}>
            {index ? ' · ' : null}
            {text}
            {href ? <HashLink href={href} className="ml-2 underline">{label}</HashLink> : null}
          </Fragment>
        ))}
      </span>
    </div>
  );
}

function V1RestoreBanner({ restore }: { restore: NonNullable<ServiceState['restore']> }) {
  const { t } = useI18n();
  const client = useQueryClient();
  const live = useLive();
  const held = restore.held_tasks.length;
  return (
    <div
      role="status"
      style={{
        backgroundColor: 'var(--st-warn-bg)',
        borderColor: 'var(--st-warn-bd)',
        color: 'var(--st-warn-fg)',
      }}
      className="flex flex-none flex-wrap items-center justify-center gap-x-3 gap-y-1 border-b px-4 py-1.5 text-center text-[12px] leading-[17px]"
    >
      <Link to="/v1/dispatch" className="underline">
        {restoreHeadline(fullTime(restore.backup_at))}
      </Link>
      <V1Button
        size="xs"
        variant="secondary"
        disabled={held > 0}
        title={held > 0 ? t('core.shell.restoreTasksWaiting', { count: held }) : undefined}
        onClick={async () => {
          try {
            await post('/api/restore/confirm');
            await Promise.all([
              client.invalidateQueries({ queryKey: stateQuery.queryKey }),
              client.invalidateQueries({ queryKey: [PAGE] }),
            ]);
          } catch (err) {
            live.showError(messageOf(err));
          }
        }}
      >
        {t('core.shell.restoreConfirm')}
      </V1Button>
    </div>
  );
}

export function useV1ShellContext(): V1ShellOutletContext {
  return useOutletContext<V1ShellOutletContext>();
}

interface GlobalNavEntry {
  id: V1GlobalNavId;
  to: string;
  label: string;
  icon: typeof Activity;
  badge?: React.ReactNode;
}

export function V1Shell() {
  const { locale, setLocale, t } = useI18n();
  const location = useLocation();
  const navigate = useNavigate();
  const live = useLive();
  const { connected, lastUpdate, error } = useLiveState();

  const { data: service, isError: stateFailed } = useQuery(stateQuery);
  const { data: projects } = useQuery(projectsQuery);
  const { data: overview } = useQuery(overviewQuery);
  const { data: unassigned } = useQuery(unassignedMessagesQuery);
  const { data: accountsData } = useQuery(accountsOnlyQuery);
  const { data: doctor } = useQuery(doctorQuery);
  const { data: hostUpdate } = useQuery(hostUpdateQuery);

  const [theme, setTheme] = useState<ThemeChoice>(readTheme);
  const [menuOpen, setMenuOpen] = useState(false);
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [creatingProject, setCreatingProject] = useState(false);

  const menuButtonRef = useRef<HTMLButtonElement>(null);
  const sideRef = useRef<HTMLElement>(null);
  const wasMenuOpen = useRef(false);
  const lastServerLocale = useRef<string | undefined>(undefined);

  // Scope `:root[data-ui="v1"]` strictly to the lifetime of V1Shell so returning to `/`
  // restores the classic DOM state with zero leftover attributes.
  useLayoutEffect(() => {
    const root = document.documentElement;
    root.dataset.ui = 'v1';
    return () => {
      delete root.dataset.ui;
      applyTheme(readTheme());
    };
  }, []);

  useLayoutEffect(() => {
    document.documentElement.dataset.theme = theme;
  }, [theme]);

  // Keep cross-tab theme changes in sync without clobbering pinned preferences.
  useEffect(() => {
    const onStorage = (event: StorageEvent): void => {
      if (event.key === null || event.key === 'tycho.theme') {
        setTheme(readTheme());
      }
    };
    window.addEventListener('storage', onStorage);
    return () => window.removeEventListener('storage', onStorage);
  }, []);

  useEffect(() => {
    if (!service?.locale) return;
    if (lastServerLocale.current !== service.locale) {
      lastServerLocale.current = service.locale;
      if (service.locale !== locale) setLocale(service.locale);
    }
  }, [service?.locale, locale, setLocale]);

  useEffect(() => {
    void syncDirectoryLocalePacks();
  }, []);

  useEffect(() => {
    const viewport = window.visualViewport;
    if (!viewport) return undefined;
    const fit = (): void => {
      document.documentElement.style.setProperty('--app-height', `${viewport.height}px`);
    };
    viewport.addEventListener('resize', fit);
    fit();
    return () => viewport.removeEventListener('resize', fit);
  }, []);

  useEffect(() => {
    setMenuOpen(false);
    live.showError(null);
  }, [live, location.pathname]);

  useEffect(() => {
    if (menuOpen) {
      sideRef.current?.querySelector<HTMLElement>('a, button')?.focus();
    } else if (wasMenuOpen.current) {
      menuButtonRef.current?.focus();
    }
    wasMenuOpen.current = menuOpen;
  }, [menuOpen]);

  useEffect(() => {
    const onKey = (event: KeyboardEvent): void => {
      if (event.key.toLowerCase() !== 'k' || !(event.ctrlKey || event.metaKey) || event.altKey || event.shiftKey) return;
      event.preventDefault();
      setPaletteOpen((open) => !open);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  const handleThemeChange = useCallback((next: ThemeChoice) => {
    saveTheme(next);
    document.documentElement.dataset.theme = next;
    setTheme(next);
  }, []);

  const closeMenu = useCallback(() => setMenuOpen(false), []);

  // All active projects — explicitly NO MAX_PULSE_PROJECTS truncation.
  const visibleProjects: Project[] = useMemo(() => activeProjects(projects ?? []), [projects]);
  const archivedCount = useMemo(
    () => (projects ?? []).filter((project) => project.archived_at != null).length,
    [projects],
  );
  const activeProjectId = currentV1ProjectId(location.pathname);

  // Live badge counts from authoritative backend endpoints.
  const runningCount = overview?.counts.moving ?? 0;
  const inboxCount = (overview?.counts.waiting ?? 0)
    + (overview?.counts.ready ?? 0)
    + (unassigned?.length ?? 0);

  const reloginCount = useMemo(() => countNeedsRelogin(accountsData), [accountsData]);
  const pendingJoins = overview?.counts.pending_joins ?? 0;
  const poolOutdated = overview?.counts.pool_outdated_nodes ?? 0;
  const noMachineCount = overview?.no_machine?.length ?? 0;
  const computeAlerts = reloginCount + pendingJoins + poolOutdated + noMachineCount;

  const doctorFails = doctor?.checks?.filter((check) => check.level === 'fail').length ?? (doctor?.failure ? 1 : 0);
  const doctorWarns = doctor?.checks?.filter((check) => check.level === 'warn').length ?? 0;
  const updateCount = hostUpdate?.update_available ? 1 : 0;
  const serviceFails = (service?.dispatch.degraded ? 1 : 0)
    + (service?.router.error ? 1 : 0)
    + (service?.channels?.wecom?.error ? 1 : 0);
  const systemAlerts = doctorFails + doctorWarns + updateCount + serviceFails + (service?.restore ? 1 : 0);
  const systemHasFailure = doctorFails > 0 || serviceFails > 0;

  // Strictly 5 Global Command entries (IA v2.1 — always cross-system).
  const globalNavItems: readonly GlobalNavEntry[] = useMemo(() => [
    {
      id: 'dispatch',
      to: '/v1/dispatch',
      label: t('v1.nav.dispatch'),
      icon: Activity,
      badge: runningCount > 0 ? (
        <V1CountBadge
          tone="running"
          value={runningCount}
          label={t('v1.nav.runningCount', { count: runningCount })}
          prefix={<V1StatusDot tone="running" size="sm" />}
        />
      ) : null,
    },
    {
      id: 'inbox',
      to: '/v1/inbox',
      label: t('v1.nav.inbox'),
      icon: Inbox,
      badge: inboxCount > 0 ? (
        <V1CountBadge
          tone="warn"
          value={inboxCount}
          label={t('v1.nav.inboxCount', { count: inboxCount })}
        />
      ) : null,
    },
    {
      id: 'wiki',
      to: '/v1/wiki',
      label: t('v1.nav.wiki'),
      icon: BookOpen,
    },
    {
      id: 'compute',
      to: '/v1/compute',
      label: t('v1.nav.compute'),
      icon: Cpu,
      badge: computeAlerts > 0 ? (
        <V1CountBadge
          tone={reloginCount > 0 ? 'error' : 'warn'}
          value={computeAlerts}
          label={t('v1.nav.computeAlerts', { count: computeAlerts })}
          prefix={<AlertTriangle className="size-2.5 flex-none" strokeWidth={1.75} aria-hidden="true" />}
        />
      ) : null,
    },
    {
      id: 'system',
      to: '/v1/system',
      label: t('v1.nav.system'),
      icon: Settings,
      badge: systemAlerts > 0 ? (
        <V1CountBadge
          tone={systemHasFailure ? 'error' : 'warn'}
          value={systemAlerts}
          label={t('v1.nav.systemAlerts', { count: systemAlerts })}
        />
      ) : null,
    },
  ], [
    computeAlerts,
    inboxCount,
    reloginCount,
    runningCount,
    systemAlerts,
    systemHasFailure,
    t,
  ]);

  const notes: BannerNote[] = [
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
  ];

  const outletContext = useMemo<V1ShellOutletContext>(() => ({
    openMobileMenu: () => setMenuOpen(true),
    openPalette: () => setPaletteOpen(true),
    openNewProject: () => setCreatingProject(true),
  }), []);

  const liveStatusTitle = connected
    ? (lastUpdate ? `${t('v1.live.connectedTitle')} · ${fullTime(lastUpdate)}` : t('v1.live.connectedTitle'))
    : t('v1.live.reconnectingTitle');

  return (
    <div
      data-slot="v1-shell"
      style={{ backgroundColor: 'var(--bg-shell)', color: 'var(--fg-primary)' }}
      className="flex h-(--app-height,100dvh) min-w-0 overflow-hidden"
      onKeyDown={(event) => {
        if (event.key === 'Escape' && menuOpen) {
          setMenuOpen(false);
        }
      }}
    >
      <a href="#v1-main" className="v1-skip-link">
        {t('v1.a11y.skipToMain')}
      </a>

      {/* Mobile backdrop below 840px */}
      {menuOpen ? (
        <div
          aria-hidden="true"
          style={{ backgroundColor: 'var(--v1-backdrop)' }}
          className="fixed inset-0 z-30 shell:hidden"
          onClick={closeMenu}
        />
      ) : null}

      {/* Left Sidebar: 232px fixed on >=840px, collapsible drawer below 840px */}
      <aside
        id="v1-side"
        ref={sideRef}
        data-open={menuOpen}
        style={{
          backgroundColor: 'var(--bg-shell)',
          borderColor: 'var(--border-default)',
        }}
        className={cn(
          'fixed inset-y-0 left-0 z-40 flex w-[var(--sidebar-w)] flex-col border-r transition-transform duration-150 ease-out',
          'shell:static shell:z-auto shell:flex-none shell:translate-x-0',
          menuOpen ? 'translate-x-0 shadow-[var(--shadow-float)]' : 'invisible -translate-x-full shell:visible',
        )}
      >
        {/* Top Bar: Tycho Brand + Live SSE lamp + Cmd+K button */}
        <div
          style={{ borderColor: 'var(--border-subtle)' }}
          className="flex h-[var(--topbar-h)] flex-none items-center gap-1.5 border-b px-2.5"
        >
          <Link
            to="/v1/dispatch"
            onClick={closeMenu}
            className="flex min-w-0 items-center gap-2 rounded-[var(--radius-sm)] px-1 py-1 no-underline transition-[background-color] duration-150 hover:bg-[var(--bg-hover)]"
          >
            <Mark className="size-5 flex-none" />
            <span
              translate="no"
              style={{ color: 'var(--fg-primary)' }}
              className="truncate text-[14px] leading-none font-semibold tracking-[-0.02em]"
            >
              Tycho
            </span>
          </Link>

          <span
            data-slot="v1-sse-lamp"
            data-connected={connected ? 'true' : 'false'}
            title={liveStatusTitle}
            aria-label={liveStatusTitle}
            style={{
              backgroundColor: connected ? 'var(--st-run-bg)' : 'var(--st-warn-bg)',
              borderColor: connected ? 'var(--st-run-bd)' : 'var(--st-warn-bd)',
              color: connected ? 'var(--st-run-fg)' : 'var(--st-warn-fg)',
            }}
            className="inline-flex flex-none items-center gap-1 rounded-[var(--radius-pill)] border px-1.5 py-[2px] text-[11px] leading-[14px] font-medium"
          >
            <V1StatusDot tone={connected ? 'running' : 'warn'} pulse={connected} size="sm" />
            <span>{connected ? t('v1.live.connected') : t('v1.live.reconnecting')}</span>
          </span>

          <button
            type="button"
            onClick={() => {
              closeMenu();
              setPaletteOpen(true);
            }}
            aria-label={t('nav.searchOrJump')}
            title={`${t('v1.nav.commandHint')} (${MAC ? '⌘K' : 'Ctrl+K'})`}
            style={{
              color: 'var(--fg-muted)',
              backgroundColor: 'var(--bg-surface)',
              borderColor: 'var(--border-default)',
            }}
            className="ml-auto inline-flex min-h-[24px] cursor-pointer items-center gap-1 rounded-[var(--radius-sm)] border px-1.5 transition-[background-color,color] duration-150 hover:bg-[var(--bg-hover)] hover:text-[var(--fg-primary)]"
          >
            <Search className="size-3 flex-none" strokeWidth={1.5} aria-hidden="true" />
            <V1Kbd className="border-0 bg-transparent px-0 shadow-none">
              {MAC ? '⌘K' : 'Ctrl K'}
            </V1Kbd>
          </button>

          <button
            type="button"
            onClick={closeMenu}
            aria-label={t('v1.a11y.closeNav')}
            style={{ color: 'var(--fg-muted)' }}
            className="inline-flex size-7 flex-none cursor-pointer items-center justify-center rounded-[var(--radius-sm)] hover:bg-[var(--bg-hover)] hover:text-[var(--fg-primary)] shell:hidden"
          >
            <X className="size-4" strokeWidth={1.5} aria-hidden="true" />
          </button>
        </div>

        {/* Scrollable Navigation Body */}
        <div className="v1-scroller flex min-h-0 min-w-0 flex-1 flex-col gap-3 overflow-x-hidden overflow-y-auto px-2 py-2.5">
          {/* Upper Section: Global Command (strictly 5 items, always cross-system) */}
          <nav aria-label={t('v1.nav.globalGroup')} className="grid min-w-0 grid-cols-[minmax(0,1fr)] gap-0.5">
            <p
              style={{ color: 'var(--fg-faint)' }}
              className="px-2 pb-1 text-[11px] leading-[14px] font-medium"
            >
              {t('v1.nav.globalGroup')}
            </p>
            {globalNavItems.map(({ id, to, label, icon: Icon, badge }) => (
              <NavLink
                key={id}
                to={to}
                onClick={closeMenu}
                className={({ isActive }) => cn(
                  'flex min-h-[30px] min-w-0 items-center gap-2 rounded-[var(--radius-sm)] px-2 text-[13px] leading-[19px] no-underline transition-[background-color,color] duration-150',
                  isActive
                    ? 'bg-[var(--bg-active)] font-medium text-[var(--fg-primary)]'
                    : 'text-[var(--fg-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--fg-primary)]',
                )}
              >
                {({ isActive }) => (
                  <>
                    <Icon
                      className="size-4 flex-none"
                      strokeWidth={1.5}
                      style={{ color: isActive ? 'var(--accent-fg)' : 'var(--fg-muted)' }}
                      aria-hidden="true"
                    />
                    <span className="min-w-0 flex-1 truncate">{label}</span>
                    {badge}
                  </>
                )}
              </NavLink>
            ))}
          </nav>

          {/* Physical 1px Divider separating Global Command from Projects */}
          <V1Divider />

          {/* Lower Section: Permanent full list of active projects (zero truncation) */}
          <nav aria-label={t('v1.nav.projectsGroup')} className="grid min-w-0 grid-cols-[minmax(0,1fr)] gap-0.5">
            <div className="flex min-h-[24px] items-center justify-between gap-1 px-2 pb-0.5">
              <span
                style={{ color: 'var(--fg-faint)' }}
                className="flex items-center gap-1.5 text-[11px] leading-[14px] font-medium"
              >
                <span>{t('v1.nav.projectsGroup')}</span>
                {visibleProjects.length > 0 ? (
                  <span className="v1-num font-mono text-[10px]">{visibleProjects.length}</span>
                ) : null}
              </span>
              <button
                type="button"
                aria-label={t('nav.newProject')}
                title={t('nav.newProject')}
                onClick={() => {
                  closeMenu();
                  setCreatingProject(true);
                }}
                style={{ color: 'var(--fg-muted)' }}
                className="inline-flex size-6 flex-none cursor-pointer items-center justify-center rounded-[var(--radius-xs)] transition-[background-color,color] duration-150 hover:bg-[var(--bg-hover)] hover:text-[var(--fg-primary)]"
              >
                <Plus className="size-3.5" strokeWidth={1.5} aria-hidden="true" />
              </button>
            </div>

            {visibleProjects.map((project) => {
              const isCurrent = activeProjectId === project.id;
              const paused = project.paused_at != null;
              const target = resolveV1ProjectSwitchTarget(location.pathname, project.id);
              const stateText = t('nav.projectState', {
                paused: paused ? `${PROJECT_PAUSED_LABEL} · ` : '',
                moving: project.moving,
                waiting: project.waiting,
              });
              return (
                <Link
                  key={project.id}
                  to={target}
                  onClick={closeMenu}
                  aria-current={isCurrent ? 'page' : undefined}
                  title={`${project.name} · ${stateText}`}
                  className={cn(
                    'flex min-h-[28px] min-w-0 items-center gap-2 rounded-[var(--radius-sm)] px-2 text-[13px] leading-[18px] no-underline transition-[background-color,color] duration-150',
                    isCurrent
                      ? 'bg-[var(--bg-active)] font-medium text-[var(--fg-primary)]'
                      : 'text-[var(--fg-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--fg-primary)]',
                  )}
                >
                  {paused ? (
                    <Pause
                      className="size-3 flex-none"
                      strokeWidth={1.5}
                      style={{ color: 'var(--fg-faint)' }}
                      aria-hidden="true"
                    />
                  ) : (
                    <V1StatusDot
                      tone={project.moving > 0 ? 'running' : project.waiting > 0 ? 'warn' : 'idle'}
                      pulse={project.moving > 0}
                      size="sm"
                    />
                  )}
                  <span
                    className={cn(
                      'min-w-0 flex-1 truncate',
                      paused && !isCurrent && 'text-[var(--fg-muted)]',
                    )}
                  >
                    {project.name}
                  </span>
                  {project.moving > 0 ? (
                    <span
                      style={{ color: 'var(--st-run-fg)' }}
                      className="v1-num inline-flex flex-none items-center gap-1 font-mono text-[11px] leading-[14px] font-medium"
                    >
                      {project.moving}
                    </span>
                  ) : null}
                  {project.waiting > 0 ? (
                    <span
                      style={{
                        backgroundColor: 'var(--st-warn-bg)',
                        borderColor: 'var(--st-warn-bd)',
                        color: 'var(--st-warn-fg)',
                      }}
                      className="v1-num inline-flex min-w-[18px] flex-none items-center justify-center rounded-[var(--radius-pill)] border px-1 font-mono text-[11px] leading-[14px] font-medium"
                    >
                      {project.waiting}
                    </span>
                  ) : null}
                  <span className="sr-only">{stateText}</span>
                </Link>
              );
            })}

            {projects && visibleProjects.length === 0 ? (
              <button
                type="button"
                onClick={() => {
                  closeMenu();
                  setCreatingProject(true);
                }}
                style={{ color: 'var(--fg-muted)' }}
                className="rounded-[var(--radius-sm)] px-2 py-1.5 text-left text-[12px] leading-[16px] transition-[background-color,color] duration-150 hover:bg-[var(--bg-hover)] hover:text-[var(--fg-primary)]"
              >
                {t('v1.nav.emptyProjects')}
              </button>
            ) : null}

            {archivedCount > 0 ? (
              <p
                style={{ color: 'var(--fg-faint)' }}
                className="px-2 pt-1 text-[11px] leading-[15px]"
              >
                {t('v1.nav.archivedHint', { count: archivedCount })}
              </p>
            ) : null}
          </nav>
        </div>

        {/* Footer: Tri-state Theme Switch, Language Switch, and Back to Classic */}
        <div
          style={{ borderColor: 'var(--border-subtle)' }}
          className="grid flex-none gap-2 border-t px-2.5 py-2.5"
        >
          <div className="flex min-w-0 items-center justify-between gap-2">
            <V1ThemeSwitch value={theme} onChange={handleThemeChange} />
            <V1LanguageSwitch />
          </div>
          <Link
            to="/"
            onClick={closeMenu}
            title={t('v1.brand.backToClassicTitle')}
            style={{
              color: 'var(--fg-secondary)',
              backgroundColor: 'var(--bg-surface)',
              borderColor: 'var(--border-default)',
            }}
            className="flex min-h-[28px] min-w-0 items-center justify-center gap-1.5 rounded-[var(--radius-sm)] border px-2 text-[12px] leading-[16px] font-medium no-underline transition-[background-color,color] duration-150 hover:bg-[var(--bg-hover)] hover:text-[var(--fg-primary)]"
          >
            <ArrowLeft className="size-3.5 flex-none" strokeWidth={1.5} aria-hidden="true" />
            <span className="truncate">{t('v1.brand.backToClassic')}</span>
          </Link>
        </div>
      </aside>

      {/* Main Content Region */}
      <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
        {/* Compact Mobile Top Chrome (< 840px) */}
        <header
          style={{
            backgroundColor: 'var(--bg-shell)',
            borderColor: 'var(--border-default)',
          }}
          className="flex h-[var(--topbar-h)] flex-none items-center gap-2 border-b px-3 shell:hidden"
        >
          <button
            ref={menuButtonRef}
            type="button"
            aria-label={t('v1.a11y.openNav')}
            aria-controls="v1-side"
            aria-expanded={menuOpen}
            onClick={() => setMenuOpen((open) => !open)}
            style={{ color: 'var(--fg-primary)' }}
            className="inline-flex size-8 flex-none cursor-pointer items-center justify-center rounded-[var(--radius-sm)] hover:bg-[var(--bg-hover)]"
          >
            <MenuIcon className="size-4" strokeWidth={1.5} aria-hidden="true" />
          </button>
          <Mark className="size-5 flex-none" />
          <span translate="no" className="text-[14px] leading-none font-semibold tracking-[-0.02em]">
            Tycho
          </span>
          <span className="ml-auto flex items-center gap-1.5">
            <V1StatusDot
              tone={connected ? 'running' : 'warn'}
              pulse={connected}
              size="sm"
              label={liveStatusTitle}
            />
            <button
              type="button"
              aria-label={t('nav.searchOrJump')}
              onClick={() => setPaletteOpen(true)}
              style={{
                color: 'var(--fg-muted)',
                borderColor: 'var(--border-default)',
                backgroundColor: 'var(--bg-surface)',
              }}
              className="inline-flex size-7 cursor-pointer items-center justify-center rounded-[var(--radius-sm)] border"
            >
              <Search className="size-3.5" strokeWidth={1.5} aria-hidden="true" />
            </button>
          </span>
        </header>

        <main
          id="v1-main"
          tabIndex={-1}
          inert={menuOpen || undefined}
          style={{ backgroundColor: 'var(--bg-canvas)' }}
          className="relative flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden focus:outline-none"
        >
          <V1Banner notes={notes} title={lastUpdate ? fullTime(lastUpdate) : ''} />
          <ConsoleVersionNotice
            pageVersion={VERSION}
            serviceVersion={!stateFailed ? service?.version : undefined}
            onRefresh={() => window.location.reload()}
          />
          {service?.restore ? <V1RestoreBanner restore={service.restore} /> : null}

          <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
            <Suspense
              fallback={(
                <div className="p-5">
                  <V1LoadingCard title={t('v1.nav.loadingRoute')} rows={4} />
                </div>
              )}
            >
              <Outlet context={outletContext} />
            </Suspense>
          </div>

          {error ? (
            <div className="pointer-events-none absolute inset-x-0 bottom-4 z-20 flex justify-center px-4">
              <div
                style={{
                  backgroundColor: 'var(--bg-elevated)',
                  borderColor: 'var(--st-err-bd)',
                  boxShadow: 'var(--shadow-float)',
                }}
                className="pointer-events-auto flex max-w-[560px] items-start gap-2 rounded-[var(--radius-md)] border py-2 pr-2 pl-3.5 text-[13px]"
              >
                <p role="alert" style={{ color: 'var(--st-err-fg)' }} className="min-w-0 flex-1 py-0.5 wrap-anywhere">
                  {error}
                </p>
                <button
                  type="button"
                  aria-label={t('common.gotIt')}
                  onClick={() => live.showError(null)}
                  style={{ color: 'var(--fg-muted)' }}
                  className="inline-flex size-6 flex-none cursor-pointer items-center justify-center rounded-[var(--radius-xs)] hover:bg-[var(--bg-hover)] hover:text-[var(--fg-primary)]"
                >
                  <X className="size-3.5" strokeWidth={1.5} aria-hidden="true" />
                </button>
              </div>
            </div>
          ) : null}
        </main>
      </div>

      {/* Reused existing Command Palette & New Project Dialog */}
      <Palette
        open={paletteOpen}
        onOpenChange={setPaletteOpen}
        onNewProject={() => setCreatingProject(true)}
      />
      <NewProjectDialog
        open={creatingProject}
        onOpenChange={setCreatingProject}
        onCreated={(created) => {
          void navigate(`/v1/projects/${encodeURIComponent(created.id)}/chat`);
        }}
      />
    </div>
  );
}
