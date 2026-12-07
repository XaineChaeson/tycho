// V1ProjectWorkspace: single-row 48px project header bar with ProjectMark, project name,
// vertical hairline divider, and 5 horizontal navigation tabs with 1px bottom ink line.
import { useQuery } from '@tanstack/react-query';
import { Menu as MenuIcon } from 'lucide-react';
import { Link, NavLink, Outlet, useOutletContext, useParams } from 'react-router';
import { ProjectMark } from '@/components/bits';
import { useProjectFlag } from '@/hooks/use-project-flag';
import { useI18n } from '@/lib/i18n';
import { projectsQuery } from '@/lib/queries';
import type { Project } from '@/lib/types';
import { cn } from '@/lib/utils';
import { V1Badge, V1Button, V1Empty } from './primitives.tsx';
import { useV1MobileNav } from './shell.tsx';

export interface V1ProjectContext {
  projectId: string;
  project: Project | undefined;
}

export function useV1Project(): V1ProjectContext {
  return useOutletContext<V1ProjectContext>();
}

function V1PausedStrip({ project }: { project: Pick<Project, 'id' | 'paused_at'> }) {
  const { t } = useI18n();
  const pause = useProjectFlag(project, 'paused');
  if (!pause.on) return null;
  return (
    <div
      role="status"
      className="flex flex-none flex-wrap items-center justify-between gap-2 border-b border-[var(--border-subtle)] bg-[var(--state-waiting-soft)] px-4 py-1.5 text-xs text-[var(--state-waiting)]"
    >
      <span>{t('v1.project.pausedNotice')}</span>
      <V1Button size="xs" variant="secondary" disabled={pause.busy} onClick={() => void pause.set(false)}>
        {t('v1.project.resumeBtn')}
      </V1Button>
    </div>
  );
}

export function V1ProjectWorkspace() {
  const { id = '' } = useParams();
  const { t } = useI18n();
  const mobileNav = useV1MobileNav();
  const { data: projects, isPending } = useQuery(projectsQuery);
  const project = projects?.find((p) => p.id === id);

  const encodedId = encodeURIComponent(id);
  const tabs = [
    { to: `/v1/projects/${encodedId}/chat`, label: t('v1.project.tabChat') },
    { to: `/v1/projects/${encodedId}/work`, label: t('v1.project.tabWork'), count: project?.waiting || undefined },
    { to: `/v1/projects/${encodedId}/files`, label: t('v1.project.tabFiles') },
    { to: `/v1/projects/${encodedId}/wiki`, label: t('v1.project.tabWiki') },
    { to: `/v1/projects/${encodedId}/settings`, label: t('v1.project.tabSettings') },
  ];

  const missing = !isPending && projects !== undefined && !project;

  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-clip">
      {/* Single-row 48px header bar (zero double-row breadcrumb stack) */}
      <header
        data-slot="v1-project-topbar"
        className="flex h-12 flex-none items-center gap-3 border-b border-[var(--border-subtle)] bg-[var(--surface-primary)] px-4"
      >
        <button
          type="button"
          onClick={mobileNav.openDrawer}
          aria-label={t('v1.shell.openNav')}
          className="inline-flex size-7 flex-none cursor-pointer items-center justify-center rounded-[var(--radius-v1-sm)] text-[var(--fg-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--fg-primary)] shell:hidden"
        >
          <MenuIcon className="size-4" strokeWidth={1.65} aria-hidden="true" />
        </button>

        <div className="flex min-w-0 flex-none items-center gap-2">
          <ProjectMark name={project?.name ?? '·'} className="size-4.5 rounded-[4px] text-[10px]" />
          <h1 className="max-w-[200px] truncate text-sm font-semibold tracking-[-0.01em] text-[var(--fg-primary)]">
            {project?.name ?? t('project.defaultTitle')}
          </h1>
          {project?.archived_at ? <V1Badge tone="ended">{t('v1.project.archivedBadge')}</V1Badge> : null}
          {!project?.archived_at && project?.paused_at ? <V1Badge tone="waiting">{t('v1.project.pausedBadge')}</V1Badge> : null}
        </div>

        <span aria-hidden="true" className="h-4 w-px flex-none bg-[var(--border-section)]" />

        {/* Page navigation tabs (<nav> + <NavLink>, NOT ARIA tablist — per modern-web-guidance `tabs` rule) */}
        <nav
          aria-label={t('v1.project.tabsAria')}
          className="flex h-full min-w-0 flex-1 flex-nowrap items-stretch gap-1 overflow-x-auto [scrollbar-width:none]"
        >
          {tabs.map((tab) => (
            <NavLink
              key={tab.to}
              to={tab.to}
              data-v1-project-tab=""
              className={cn(
                'v1-workspace-tab inline-flex h-full flex-none items-center gap-1.5 px-2.5 text-[13px] whitespace-nowrap no-underline',
                'text-[var(--fg-secondary)] transition-[color] duration-[75ms] hover:text-[var(--fg-primary)]',
                'aria-[current=page]:text-[var(--fg-primary)]',
              )}
            >
              <span>{tab.label}</span>
              {tab.count ? (
                <span className="inline-flex h-4 min-w-4 items-center justify-center rounded-[var(--radius-v1-xs)] bg-[var(--state-waiting-soft)] px-1 font-mono text-[11px] leading-none text-[var(--state-waiting)] tabular-nums">
                  {tab.count}
                </span>
              ) : null}
            </NavLink>
          ))}
        </nav>
      </header>

      {project && !project.archived_at && project.paused_at ? (
        <V1PausedStrip project={{ id: project.id, paused_at: project.paused_at }} />
      ) : null}

      <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-clip">
        {missing ? (
          <V1Empty
            title={t('v1.shell.projectNotFound')}
            action={(
              <Link
                to="/v1/dispatch"
                className="inline-flex h-7 items-center rounded-[var(--radius-v1-sm)] bg-[var(--cta-bg)] px-3 text-xs font-medium text-[var(--cta-fg)] no-underline hover:bg-[var(--cta-hover)]"
              >
                {t('v1.shell.backToDispatch')}
              </Link>
            )}
          />
        ) : (
          <Outlet context={{ projectId: id, project } satisfies V1ProjectContext} />
        )}
      </div>
    </div>
  );
}
