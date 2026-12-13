// V1AgentWorkspace: single-row 48px agent header bar sharing the site-wide 48px horizontal
// baseline with the left rail. Distinguishes direct personal agents (`leads.length === 0`,
// `sources.length === 0`) from orchestrated multi-lead teams (`leads.length > 0`) so direct
// agents carry zero engineering/delegation noise while team agents expose rich context.
import { useQuery } from '@tanstack/react-query';
import { Menu as MenuIcon } from 'lucide-react';
import { useEffect, useMemo, useRef, useState } from 'react';
import { Link, NavLink, Outlet, useLocation, useOutletContext, useParams } from 'react-router';
import { ProjectMark } from '@/components/bits';
import { useProjectFlag } from '@/hooks/use-project-flag';
import { useI18n } from '@/lib/i18n';
import { projectsQuery } from '@/lib/queries';
import type { Project, ProjectLeadBrief } from '@/lib/types';
import { cn } from '@/lib/utils';
import { V1Badge, V1Button, V1Empty } from './primitives.tsx';
import { MobileQuotaButton, useV1MobileNav } from './mobile-nav.tsx';

export type AgentTopologyMode = 'direct' | 'orchestrated';

export interface V1AgentContext {
  headerActions: HTMLDivElement | null;
  agentId: string;
  agent: Project | undefined;
  /** Compatibility aliases for Batch 2/3 subviews reading backend `/api/projects/:id/*`. */
  projectId: string;
  project: Project | undefined;
  /** Active non-retired sub-leads under this agent (empty for direct personal agents). */
  leads: readonly ProjectLeadBrief[];
  hasSubLeads: boolean;
  hasCodeSources: boolean;
  topologyMode: AgentTopologyMode;
}

export type V1ProjectContext = V1AgentContext;

export function useV1Agent(): V1AgentContext {
  return useOutletContext<V1AgentContext>();
}

export function useV1Project(): V1AgentContext {
  return useV1Agent();
}

function V1PausedStrip({ agent }: { agent: Pick<Project, 'id' | 'paused_at'> }) {
  const { t } = useI18n();
  const pause = useProjectFlag(agent, 'paused');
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

export function V1AgentWorkspace() {
  const { id = '' } = useParams();
  const { t } = useI18n();
  const mobileNav = useV1MobileNav();
  const { pathname, search } = useLocation();
  const settings = /\/settings\/?$/.test(pathname);
  const lead = new URLSearchParams(search).get('lead');
  const nav = useRef<HTMLElement>(null);
  const [headerActions, setHeaderActions] = useState<HTMLDivElement | null>(null);
  useEffect(() => {
    nav.current?.querySelector('[aria-current="page"]')?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  }, [pathname]);
  const { data: projects, isPending } = useQuery(projectsQuery);
  const agent = projects?.find((p) => p.id === id);

  const contextValue = useMemo<V1AgentContext>(() => {
    const activeLeads = (agent?.leads ?? []).filter((lead) => lead.state !== 'retired');
    const leadCount = Math.max(activeLeads.length, agent?.active_leads ?? 0);
    const hasSubLeads = leadCount > 0;
    const hasCodeSources = (agent?.sources?.length ?? 0) > 0;
    return {
      headerActions,
      agentId: id,
      agent,
      projectId: id,
      project: agent,
      leads: activeLeads,
      hasSubLeads,
      hasCodeSources,
      topologyMode: hasSubLeads ? 'orchestrated' : 'direct',
    };
  }, [id, agent, headerActions]);

  const encodedId = encodeURIComponent(id);
  const leadSearch = lead ? new URLSearchParams({ lead }).toString() : undefined;
  const tabs = [
    { to: `/agents/${encodedId}/chat`, search: leadSearch, label: t('v1.project.tabChat') },
    { to: `/agents/${encodedId}/work`, search: leadSearch, label: t('v1.project.tabWork'), count: agent?.waiting || undefined },
    { to: `/agents/${encodedId}/schedule`, label: t('v1.shell.navSchedule') },
    { to: `/agents/${encodedId}/files`, search: leadSearch, label: t('v1.project.tabFiles') },
    { to: `/agents/${encodedId}/wiki`, label: t('v1.project.tabWiki') },
    { to: `/agents/${encodedId}/settings`, label: t('v1.project.tabSettings') },
  ];

  const missing = !isPending && projects !== undefined && !agent;
  const subLeadCount = Math.max(contextValue.leads.length, agent?.active_leads ?? 0);

  return (
    <div
      data-slot="v1-agent-workspace"
      data-agent-mode={contextValue.topologyMode}
      data-has-leads={contextValue.hasSubLeads ? 'true' : 'false'}
      data-has-sources={contextValue.hasCodeSources ? 'true' : 'false'}
      className="flex min-h-0 min-w-0 flex-1 flex-col overflow-clip"
    >
      {/* Settings wraps instead of clipping the active tab at large font sizes. */}
      <header
        data-slot="v1-topbar"
        className={cn('flex min-w-0 flex-none items-center border-b border-[var(--border-subtle)] bg-[var(--surface-primary)] sm:gap-3 sm:px-4',
          settings ? 'min-h-12 px-1 [&>button]:min-h-10 [&>button]:min-w-10' : 'h-12 gap-1 px-1.5')}
      >
        <button
          type="button"
          onClick={mobileNav.openDrawer}
          aria-label={t('v1.shell.openNav')}
          className="inline-flex size-7 flex-none cursor-pointer items-center justify-center rounded-[var(--radius-v1-sm)] text-[var(--fg-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--fg-primary)] shell:hidden"
        >
          <MenuIcon className="size-4" strokeWidth={1.65} aria-hidden="true" />
        </button>
        <MobileQuotaButton />

        <div className="hidden min-w-0 max-w-[28%] items-center gap-2 sm:flex">
          <ProjectMark id={agent?.id} name={agent?.name ?? '·'} identity={agent?.identity} className="size-4.5 rounded-[4px] text-[10px]" />
          <h1 className="max-w-[220px] truncate text-[13.5px] font-semibold tracking-[-0.015em] text-[var(--fg-primary)]">
            {agent?.name ?? t('v1.project.defaultTitle')}
          </h1>
          {contextValue.hasSubLeads ? (
            <span className="hidden text-[11px] text-[var(--fg-tertiary)] tabular-nums sm:inline">
              {t('v1.project.subLeadsCount', { count: subLeadCount })}
            </span>
          ) : null}
          {agent?.archived_at ? <V1Badge tone="ended">{t('v1.project.archivedBadge')}</V1Badge> : null}
          {!agent?.archived_at && agent?.paused_at ? <V1Badge tone="waiting">{t('v1.project.pausedBadge')}</V1Badge> : null}
        </div>

        <span aria-hidden="true" className="hidden h-3.5 w-px flex-none sm:block bg-[var(--border-section)]" />

        {/* Page navigation tabs (<nav> + <NavLink>, NOT ARIA tablist — per modern-web-guidance `tabs` rule) */}
        <nav
          ref={nav}
          aria-label={t('v1.project.tabsAria')}
          className={cn('flex min-w-0 flex-1 items-stretch',
            settings ? 'flex-wrap justify-evenly self-stretch sm:justify-start' : 'h-full flex-nowrap gap-0.5 overflow-x-auto [scrollbar-width:none]')}
        >
          {tabs.map((tab) => (
            <NavLink
              key={tab.to}
              to={{ pathname: tab.to, search: tab.search }}
              data-v1-agent-tab=""
              className={cn(
                'v1-workspace-tab inline-flex flex-none items-center gap-1 text-xs sm:px-2.5 sm:text-[13px] whitespace-nowrap no-underline',
                settings ? 'min-h-10 min-w-10 justify-center' : 'h-full px-1',
                'text-[var(--fg-secondary)] transition-[color] duration-[75ms] hover:text-[var(--fg-primary)]',
                'aria-[current=page]:font-medium aria-[current=page]:text-[var(--accent)]',
              )}
            >
              <span>{tab.label}</span>
              {tab.count ? (
                <span className="hidden sm:inline-flex h-4 min-w-4 items-center justify-center rounded-[var(--radius-v1-xs)] bg-[var(--state-waiting-soft)] px-1 font-mono text-[10.5px] leading-none text-[var(--state-waiting)] tabular-nums">
                  {tab.count}
                </span>
              ) : null}
            </NavLink>
          ))}
        </nav>
        <div ref={setHeaderActions} className="flex flex-none items-center" />
      </header>

      {agent && !agent.archived_at && agent.paused_at ? (
        <V1PausedStrip agent={{ id: agent.id, paused_at: agent.paused_at }} />
      ) : null}

      <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-clip">
        {missing ? (
          <V1Empty
            title={t('v1.shell.projectNotFound')}
            action={(
              <Link
                to="/dispatch"
                className="inline-flex h-7 items-center rounded-[var(--radius-v1-sm)] bg-[var(--cta-bg)] px-3 text-xs font-medium text-[var(--cta-fg)] no-underline hover:bg-[var(--cta-hover)]"
              >
                {t('v1.shell.backToDispatch')}
              </Link>
            )}
          />
        ) : (
          <Outlet context={contextValue} />
        )}
      </div>
    </div>
  );
}

export const V1ProjectWorkspace = V1AgentWorkspace;
