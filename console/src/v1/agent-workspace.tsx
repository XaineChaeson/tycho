// V1AgentWorkspace: single-row 48px agent header bar sharing the site-wide 48px horizontal
// baseline with the left rail. Distinguishes direct personal agents (`leads.length === 0`,
// `sources.length === 0`) from orchestrated multi-lead teams (`leads.length > 0`) so direct
// agents carry zero engineering/delegation noise while team agents expose rich context.
import { useQuery } from '@tanstack/react-query';
import { Menu as MenuIcon } from 'lucide-react';
import { useMemo } from 'react';
import { Link, NavLink, Outlet, useOutletContext, useParams } from 'react-router';
import { ProjectMark } from '@/components/bits';
import { useProjectFlag } from '@/hooks/use-project-flag';
import { useI18n } from '@/lib/i18n';
import { projectsQuery } from '@/lib/queries';
import type { Project, ProjectLeadBrief } from '@/lib/types';
import { cn } from '@/lib/utils';
import { V1Badge, V1Button, V1Empty } from './primitives.tsx';
import { useV1MobileNav } from './shell.tsx';

export type AgentTopologyMode = 'direct' | 'orchestrated';

export interface V1AgentContext {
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
  const { data: projects, isPending } = useQuery(projectsQuery);
  const agent = projects?.find((p) => p.id === id);

  const contextValue = useMemo<V1AgentContext>(() => {
    const activeLeads = (agent?.leads ?? []).filter((lead) => lead.state !== 'retired');
    const leadCount = Math.max(activeLeads.length, agent?.active_leads ?? 0);
    const hasSubLeads = leadCount > 0;
    const hasCodeSources = (agent?.sources?.length ?? 0) > 0;
    return {
      agentId: id,
      agent,
      projectId: id,
      project: agent,
      leads: activeLeads,
      hasSubLeads,
      hasCodeSources,
      topologyMode: hasSubLeads ? 'orchestrated' : 'direct',
    };
  }, [id, agent]);

  const encodedId = encodeURIComponent(id);
  const tabs = [
    { to: `/v1/agents/${encodedId}/chat`, label: t('v1.project.tabChat') },
    { to: `/v1/agents/${encodedId}/work`, label: t('v1.project.tabWork'), count: agent?.waiting || undefined },
    { to: `/v1/agents/${encodedId}/files`, label: t('v1.project.tabFiles') },
    { to: `/v1/agents/${encodedId}/wiki`, label: t('v1.project.tabWiki') },
    { to: `/v1/agents/${encodedId}/settings`, label: t('v1.project.tabSettings') },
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
      {/* Single-row 48px header bar sharing exact horizontal baseline with left rail */}
      <header
        data-slot="v1-topbar"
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
          <ProjectMark name={agent?.name ?? '·'} className="size-4 rounded-[4px] text-[10px]" />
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

        <span aria-hidden="true" className="h-3.5 w-px flex-none bg-[var(--border-section)]" />

        {/* Page navigation tabs (<nav> + <NavLink>, NOT ARIA tablist — per modern-web-guidance `tabs` rule) */}
        <nav
          aria-label={t('v1.project.tabsAria')}
          className="flex h-full min-w-0 flex-1 flex-nowrap items-stretch gap-0.5 overflow-x-auto [scrollbar-width:none]"
        >
          {tabs.map((tab) => (
            <NavLink
              key={tab.to}
              to={tab.to}
              data-v1-agent-tab=""
              className={cn(
                'v1-workspace-tab inline-flex h-full flex-none items-center gap-1.5 px-2.5 text-[13px] whitespace-nowrap no-underline',
                'text-[var(--fg-secondary)] transition-[color] duration-[75ms] hover:text-[var(--fg-primary)]',
                'aria-[current=page]:font-medium aria-[current=page]:text-[var(--fg-primary)]',
              )}
            >
              <span>{tab.label}</span>
              {tab.count ? (
                <span className="inline-flex h-4 min-w-4 items-center justify-center rounded-[var(--radius-v1-xs)] bg-[var(--state-waiting-soft)] px-1 font-mono text-[10.5px] leading-none text-[var(--state-waiting)] tabular-nums">
                  {tab.count}
                </span>
              ) : null}
            </NavLink>
          ))}
        </nav>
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
                to="/v1/dispatch"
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
