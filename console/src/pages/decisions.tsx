// Decision Board: single observability & override view for all pending, AI-decided,
// timed-out auto-proceeded, and owner-decided items across all projects.
import { useQuery } from '@tanstack/react-query';
import { Bot, CircleHelp, Clock, Scale, UserCheck } from 'lucide-react';
import { useMemo, type ReactNode } from 'react';
import { useSearchParams } from 'react-router';
import { ApprovalCard, decisionAttribution } from '@/components/approval-card';
import { Empty, Problem } from '@/components/bits';
import { PageBar, PageBody } from '@/components/page';
import { PageScroll } from '@/components/page-scroll';
import { Option, Select } from '@/components/ui/select';
import { Skeleton } from '@/components/ui/skeleton';
import { useI18n } from '@/lib/i18n';
import { approvalsQuery, projectsQuery } from '@/lib/queries';
import type { Approval } from '@/lib/types';
import { cn } from '@/lib/utils';

type FilterTab = 'all' | 'open' | 'ai' | 'owner' | 'overridden';

function matchesFilter(card: Approval, filter: FilterTab): boolean {
  if (filter === 'all') return true;
  if (filter === 'open') return card.state === 'open';
  if (card.state !== 'answered') return false;
  const attr = decisionAttribution(card);
  if (filter === 'ai') return attr === 'ai' || attr === 'timeout';
  if (filter === 'owner') return attr === 'owner';
  if (filter === 'overridden') return attr === 'overridden';
  return true;
}

function StatCard({
  label,
  count,
  tone,
  icon,
  active,
  onClick,
}: {
  label: string;
  count: number;
  tone: 'waiting' | 'running' | 'success';
  icon: ReactNode;
  active: boolean;
  onClick: () => void;
}) {
  const accent = tone === 'waiting'
    ? 'text-waiting-foreground bg-waiting-soft/60 border-waiting-border/60'
    : tone === 'running'
      ? 'text-running-foreground bg-running-soft/60 border-running-border/60'
      : 'text-success-foreground bg-success-soft/60 border-success-border/60';

  return (
    <button
      type="button"
      onClick={onClick}
      aria-pressed={active}
      className={cn(
        'flex cursor-pointer items-center gap-3 rounded-xl border bg-raised px-3.5 py-3 text-left transition-colors duration-100 hover:bg-muted/60',
        active ? 'border-primary ring-1 ring-primary/25' : 'border-border',
      )}
    >
      <span className={cn('flex size-9 flex-none items-center justify-center rounded-lg border [&>svg]:size-4', accent)} aria-hidden="true">
        {icon}
      </span>
      <span className="min-w-0">
        <span className="block font-mono text-2xl leading-none font-semibold tracking-tight text-foreground tabular-nums">{count}</span>
        <span className="mt-1 block truncate text-xs text-muted-foreground">{label}</span>
      </span>
    </button>
  );
}

export function DecisionsPage() {
  const { t } = useI18n();
  const [searchParams, setSearchParams] = useSearchParams();
  const filterParam = searchParams.get('filter') as FilterTab | null;
  const filter: FilterTab = filterParam && ['all', 'open', 'ai', 'owner', 'overridden'].includes(filterParam) ? filterParam : 'all';
  const projectFilter = searchParams.get('project') ?? '';

  const { data: approvals, isPending, error } = useQuery(approvalsQuery);
  const { data: projects } = useQuery(projectsQuery);

  const setFilter = (next: FilterTab): void => {
    const params = new URLSearchParams(searchParams);
    if (next === 'all') params.delete('filter');
    else params.set('filter', next);
    setSearchParams(params, { replace: true });
  };

  const setProjectFilter = (next: string): void => {
    const params = new URLSearchParams(searchParams);
    if (!next) params.delete('project');
    else params.set('project', next);
    setSearchParams(params, { replace: true });
  };

  const scoped = useMemo(() => {
    const list = approvals ?? [];
    if (!projectFilter) return list;
    return list.filter((card) => card.project_id === projectFilter);
  }, [approvals, projectFilter]);

  const stats = useMemo(() => {
    let open = 0;
    let ai = 0;
    let timeout = 0;
    let owner = 0;
    let overridden = 0;
    for (const card of scoped) {
      if (card.state === 'open') {
        open += 1;
        continue;
      }
      if (card.state !== 'answered') continue;
      const attr = decisionAttribution(card);
      if (attr === 'ai') ai += 1;
      else if (attr === 'timeout') timeout += 1;
      else if (attr === 'overridden') overridden += 1;
      else owner += 1;
    }
    return { open, ai, timeout, owner, overridden };
  }, [scoped]);

  const visible = useMemo(() => {
    const matched = scoped.filter((card) => matchesFilter(card, filter));
    // Keep open decisions at top, followed by most recently decided/created.
    return [...matched].sort((a, b) => {
      if (a.state === 'open' && b.state !== 'open') return -1;
      if (a.state !== 'open' && b.state === 'open') return 1;
      const atA = a.decided_at ?? a.created_at ?? a.id;
      const atB = b.decided_at ?? b.created_at ?? b.id;
      return atB.localeCompare(atA);
    });
  }, [scoped, filter]);

  const filterTabs: { id: FilterTab; label: string; count: number }[] = [
    { id: 'all', label: t('core.decisions.filterAll'), count: scoped.length },
    { id: 'open', label: t('core.decisions.filterOpen'), count: stats.open },
    { id: 'ai', label: t('core.decisions.filterAi'), count: stats.ai + stats.timeout },
    { id: 'owner', label: t('core.decisions.filterOwner'), count: stats.owner },
    { id: 'overridden', label: t('core.decisions.filterOverridden'), count: stats.overridden },
  ];

  const openProjects = (projects ?? []).filter((p) => p.archived_at == null);

  return (
    <>
      <PageBar title={t('core.decisions.title')} />
      <PageScroll>
        <PageBody>
          <div className="grid gap-5">
            <p className="text-sm text-muted-foreground">{t('core.decisions.subtitle')}</p>

            <div className="grid grid-cols-2 gap-3 wide:grid-cols-4">
              <StatCard
                label={t('core.decisions.statOpen')}
                count={stats.open}
                tone="waiting"
                icon={<CircleHelp />}
                active={filter === 'open'}
                onClick={() => setFilter(filter === 'open' ? 'all' : 'open')}
              />
              <StatCard
                label={t('core.decisions.statAi')}
                count={stats.ai}
                tone="running"
                icon={<Bot />}
                active={filter === 'ai'}
                onClick={() => setFilter(filter === 'ai' ? 'all' : 'ai')}
              />
              <StatCard
                label={t('core.decisions.statTimeout')}
                count={stats.timeout}
                tone="waiting"
                icon={<Clock />}
                active={filter === 'ai'}
                onClick={() => setFilter(filter === 'ai' ? 'all' : 'ai')}
              />
              <StatCard
                label={t('core.decisions.statOwner')}
                count={stats.owner + stats.overridden}
                tone="success"
                icon={<UserCheck />}
                active={filter === 'owner'}
                onClick={() => setFilter(filter === 'owner' ? 'all' : 'owner')}
              />
            </div>

            <div className="flex flex-wrap items-center justify-between gap-3">
              <div role="tablist" aria-label={t('core.decisions.title')} className="flex flex-wrap items-center gap-1.5">
                {filterTabs.map((tab) => {
                  const active = filter === tab.id;
                  return (
                    <button
                      key={tab.id}
                      type="button"
                      role="tab"
                      aria-selected={active}
                      onClick={() => setFilter(tab.id)}
                      className={cn(
                        'inline-flex min-h-8 cursor-pointer items-center gap-1.5 rounded-full border px-3 text-xs font-medium transition-colors duration-100',
                        active
                          ? 'border-primary bg-brand-soft text-brand-foreground'
                          : 'border-border bg-raised text-muted-foreground hover:bg-muted hover:text-foreground',
                      )}
                    >
                      <span>{tab.label}</span>
                      <span className="font-mono text-2xs tabular-nums opacity-80">{tab.count}</span>
                    </button>
                  );
                })}
              </div>
              {openProjects.length > 0 ? (
                <div className="w-52 max-w-full">
                  <Select
                    aria-label={t('core.decisions.projectFilterAria')}
                    value={projectFilter}
                    onChange={(event) => setProjectFilter(event.target.value)}
                  >
                    <Option value="">{t('core.decisions.allProjects')}</Option>
                    {openProjects.map((project) => (
                      <Option key={project.id} value={project.id}>{project.name}</Option>
                    ))}
                  </Select>
                </div>
              ) : null}
            </div>

            {error ? <Problem role="alert">{error.message}</Problem> : null}

            {isPending ? (
              <div className="grid gap-3">
                <Skeleton className="h-28 rounded-xl" />
                <Skeleton className="h-28 rounded-xl" />
              </div>
            ) : visible.length === 0 ? (
              <Empty icon={<Scale className="size-6" />} title={t('core.decisions.emptyTitle')}>
                {t('core.decisions.emptyNote')}
              </Empty>
            ) : (
              <div className="grid gap-3">
                {visible.map((card) => (
                  <ApprovalCard key={card.id} card={card} showProject />
                ))}
              </div>
            )}
          </div>
        </PageBody>
      </PageScroll>
    </>
  );
}
