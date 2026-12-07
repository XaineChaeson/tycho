// Project Workspace Header Shell (`#/v1/projects/:id/*`, IA v2.1).
// Renders a sticky 44px bar with project name, live status badges, and 5 project-exclusive tabs
// (`Chat` · `Work` · `Files & Artifacts` · `Memory Room` · `Project Settings`).
// Uses `<nav>` + `<NavLink>` (route navigation, not WAI-ARIA `tablist`) with a `border-block-end`
// pseudo-element active underline so forced-colors mode preserves the active indicator.
import { useQuery } from '@tanstack/react-query';
import {
  ArrowLeft,
  BookOpen,
  FolderOpen,
  FolderX,
  GitBranch,
  MessageSquare,
  SlidersHorizontal,
} from 'lucide-react';
import { Suspense, useMemo } from 'react';
import { Link, NavLink, Outlet, useLocation, useOutletContext, useParams, useSearchParams } from 'react-router';
import { useI18n } from '@/lib/i18n';
import { projectsQuery, projectTeamQuery } from '@/lib/queries';
import { cn } from '@/lib/utils';
import {
  V1CountBadge,
  V1Divider,
  V1EmptyCard,
  V1LoadingCard,
  V1StatusBadge,
} from './primitives.tsx';
import {
  isV1ProjectTab,
  type V1ProjectTab,
  type V1ProjectWorkspaceContext,
} from './types.ts';

interface TabSpec {
  id: V1ProjectTab;
  labelKey: 'v1.project.tabChat' | 'v1.project.tabWork' | 'v1.project.tabFiles' | 'v1.project.tabWiki' | 'v1.project.tabSettings';
  icon: typeof MessageSquare;
}

const PROJECT_TABS: readonly TabSpec[] = [
  { id: 'chat', labelKey: 'v1.project.tabChat', icon: MessageSquare },
  { id: 'work', labelKey: 'v1.project.tabWork', icon: GitBranch },
  { id: 'files', labelKey: 'v1.project.tabFiles', icon: FolderOpen },
  { id: 'wiki', labelKey: 'v1.project.tabWiki', icon: BookOpen },
  { id: 'settings', labelKey: 'v1.project.tabSettings', icon: SlidersHorizontal },
];

function tabFromPathname(pathname: string): V1ProjectTab {
  const match = /^\/v1\/projects\/[^/]+\/([^/]+)/.exec(pathname);
  return isV1ProjectTab(match?.[1]) ? match[1] : 'chat';
}

export function useV1ProjectWorkspace(): V1ProjectWorkspaceContext {
  return useOutletContext<V1ProjectWorkspaceContext>();
}

export function V1ProjectWorkspace() {
  const { t } = useI18n();
  const { id = '' } = useParams<{ id: string }>();
  const location = useLocation();
  const [searchParams] = useSearchParams();

  const { data: projects, isLoading: projectsLoading } = useQuery(projectsQuery);
  const project = useMemo(
    () => (projects ?? []).find((item) => item.id === id) ?? null,
    [projects, id],
  );

  const { data: team } = useQuery({
    ...projectTeamQuery(id),
    enabled: Boolean(project),
  });

  const activeTab = tabFromPathname(location.pathname);
  const leadId = searchParams.get('lead');
  const encodedId = encodeURIComponent(id);

  const leads = useMemo(
    () => (team?.leads ?? []).filter((lead) => lead.retired_at == null),
    [team?.leads],
  );

  const workspaceContext = useMemo<V1ProjectWorkspaceContext | null>(() => {
    if (!project) return null;
    return {
      projectId: project.id,
      project,
      leads,
      ...(team?.root ? { rootRuntime: team.root } : {}),
      activeTab,
      leadId,
    };
  }, [activeTab, leadId, leads, project, team?.root]);

  if (projectsLoading && !projects) {
    return (
      <div className="p-5">
        <V1LoadingCard title={t('common.loading')} rows={4} />
      </div>
    );
  }

  if (!project || !workspaceContext) {
    return (
      <div className="v1-scroller flex min-h-0 flex-1 items-center justify-center overflow-y-auto p-6">
        <div className="w-full max-w-[460px]">
          <V1EmptyCard
            icon={<FolderX strokeWidth={1.5} />}
            headingLevel="h1"
            title={t('v1.project.notFoundTitle')}
            description={t('v1.project.notFoundDesc')}
            action={(
              <Link
                to="/v1/dispatch"
                style={{
                  backgroundColor: 'var(--accent)',
                  color: 'var(--accent-on-solid)',
                  borderColor: 'var(--accent)',
                }}
                className="inline-flex min-h-[var(--hit-sm)] items-center gap-1.5 rounded-[var(--radius-sm)] border px-3 text-[12px] leading-[16px] font-medium no-underline transition-opacity duration-150 hover:opacity-90"
              >
                <ArrowLeft className="size-3.5" strokeWidth={1.5} aria-hidden="true" />
                <span>{t('v1.project.backToDispatch')}</span>
              </Link>
            )}
          />
        </div>
      </div>
    );
  }

  const paused = project.paused_at != null;
  const archived = project.archived_at != null;

  return (
    <div data-slot="v1-project-workspace" className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
      {/* Sticky 44px Project Header Bar */}
      <header
        style={{
          backgroundColor: 'var(--bg-surface)',
          borderColor: 'var(--border-default)',
        }}
        className="flex min-h-[var(--topbar-h)] flex-none flex-wrap items-center gap-x-4 gap-y-1 border-b px-4"
      >
        <div className="flex min-w-0 items-center gap-2 py-1.5">
          <h1
            style={{ color: 'var(--fg-primary)' }}
            className="truncate text-[16px] leading-[22px] font-semibold tracking-[-0.02em]"
          >
            {project.name}
          </h1>

          {archived ? (
            <V1StatusBadge tone="idle" label={t('v1.project.statusArchived')} />
          ) : paused ? (
            <V1StatusBadge tone="idle" label={t('v1.project.statusPaused')} />
          ) : project.moving > 0 ? (
            <V1StatusBadge tone="running" label={t('v1.project.statusRunning', { count: project.moving })} />
          ) : project.waiting > 0 ? (
            <V1StatusBadge tone="warn" label={t('v1.project.statusWaiting', { count: project.waiting })} />
          ) : (
            <V1StatusBadge tone="idle" label={t('v1.project.statusIdle')} />
          )}

          {project.moving > 0 && project.waiting > 0 ? (
            <V1CountBadge
              tone="warn"
              value={project.waiting}
              label={t('v1.project.statusWaiting', { count: project.waiting })}
            />
          ) : null}

          {leads.length > 0 ? (
            <V1CountBadge
              tone="accent"
              value={t('v1.project.leadsCount', { count: leads.length })}
            />
          ) : null}
        </div>

        <V1Divider orientation="vertical" subtle className="my-2.5 hidden h-5 shell:inline-block" />

        {/* 5 Project-Exclusive Navigation Tabs (single-row horizontal scroller on narrow screens) */}
        <nav
          aria-label={t('v1.project.tabsLabel')}
          className="flex min-w-0 flex-nowrap items-stretch gap-1 overflow-x-auto"
        >
          {PROJECT_TABS.map(({ id: tabId, labelKey, icon: Icon }) => (
            <NavLink
              key={tabId}
              to={`/v1/projects/${encodedId}/${tabId}`}
              end
              className={({ isActive }) => cn(
                'v1-tab-link flex h-[var(--topbar-h)] flex-none items-center gap-1.5 px-2.5 text-[13px] leading-[19px] whitespace-nowrap transition-[color] duration-150',
                isActive
                  ? 'font-medium text-[var(--fg-primary)]'
                  : 'text-[var(--fg-secondary)] hover:text-[var(--fg-primary)]',
              )}
            >
              {({ isActive }) => (
                <>
                  <Icon
                    className="size-3.5 flex-none"
                    strokeWidth={1.5}
                    style={{ color: isActive ? 'var(--accent-fg)' : 'var(--fg-muted)' }}
                    aria-hidden="true"
                  />
                  <span>{t(labelKey)}</span>
                </>
              )}
            </NavLink>
          ))}
        </nav>
      </header>

      {/* Active Project Sub-View */}
      <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
        <Suspense
          fallback={(
            <div className="p-5">
              <V1LoadingCard title={t('v1.nav.loadingRoute')} rows={4} />
            </div>
          )}
        >
          <Outlet context={workspaceContext} />
        </Suspense>
      </div>
    </div>
  );
}
