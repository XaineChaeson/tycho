// Mission-control widgets for the Overview page: Project Pulse cards, 7-day rhythm & spend
// summary, compact account-level Fleet & Quota meter, and governance attention rows.
import { BookOpen, Cpu, FolderKanban, MessageSquare, Pin, Server, Sparkles } from 'lucide-react';
import { useMemo, useState } from 'react';
import { Link } from 'react-router';
import { WORK_GROUPS, workGroup } from '@shared/labels.ts';
import { quotaSeverityTone, selectPrimaryQuotaWindow } from '@shared/logical-accounts.ts';
import { taskRecencyMs } from '@shared/task-semantics.ts';
import type { UsageReport } from '@shared/usage.ts';
import {
  collectQuotaLogins,
  formatCompactTokens,
  formatResetCountdown,
  formatSpecialQuotaLabel,
  titleMentionsProvider,
  type QuotaLoginItem,
} from '@/components/account-quota-popover';
import { Chevron, Dot, SectionTitle, Time, type Tone } from '@/components/bits';
import { taskPath, workPath } from '@/components/work-row';
import { Badge } from '@/components/ui/badge';
import { useI18n } from '@/lib/i18n';
import { formatUsd, tokensOf } from '@/lib/usage';
import { isActiveMachine } from '@/lib/machines';
import type { AccountsAndMachines, Project, Task } from '@/lib/types';
import { cn } from '@/lib/utils';

const MAX_PULSE_PROJECTS = 8;
const MAX_QUOTA_ROWS = 5;

const projectPath = (id: string, tab?: 'work'): string =>
  tab ? `/projects/${encodeURIComponent(id)}/${tab}` : `/projects/${encodeURIComponent(id)}`;

function taskStampMs(task: Task): number {
  return taskRecencyMs({
    updated_at: task.updated_at,
    finished_at: task.finished_at ?? task.summary?.ended_at,
    started_at: task.latest_run?.started_at,
    created_at: task.created_at,
  });
}

function taskStampIso(task: Task): string | null {
  return task.finished_at ?? task.summary?.ended_at ?? task.latest_run?.started_at ?? task.updated_at ?? task.created_at ?? null;
}

export function GovernanceAttentionRows({
  knowledgeAwaiting,
  pendingJoins,
  pendingConfigProposals,
}: {
  knowledgeAwaiting: number;
  pendingJoins: number;
  pendingConfigProposals: number;
}) {
  const { t } = useI18n();
  if (knowledgeAwaiting <= 0 && pendingJoins <= 0 && pendingConfigProposals <= 0) return null;
  return (
    <>
      {knowledgeAwaiting > 0 ? (
        <Link to="/knowledge" className="flex items-center gap-2.5 px-3 py-2.5 text-sm no-underline hover:bg-muted">
          <BookOpen className="size-4 flex-none text-waiting-foreground" aria-hidden="true" />
          <span className="min-w-0 flex-1">
            <strong className="block font-medium">{t('core.home.govKnowledgeTitle', { count: knowledgeAwaiting })}</strong>
            <span className="block text-xs text-muted-foreground">{t('core.home.govKnowledgeNote')}</span>
          </span>
          <Badge tone="waiting">{knowledgeAwaiting}</Badge>
          <Chevron />
        </Link>
      ) : null}
      {pendingJoins > 0 ? (
        <Link to="/machines" className="flex items-center gap-2.5 px-3 py-2.5 text-sm no-underline hover:bg-muted">
          <Server className="size-4 flex-none text-waiting-foreground" aria-hidden="true" />
          <span className="min-w-0 flex-1">
            <strong className="block font-medium">{t('core.home.govJoinsTitle', { count: pendingJoins })}</strong>
            <span className="block text-xs text-muted-foreground">{t('core.home.govJoinsNote')}</span>
          </span>
          <Badge tone="waiting">{pendingJoins}</Badge>
          <Chevron />
        </Link>
      ) : null}
      {pendingConfigProposals > 0 ? (
        <Link to="/accounts" className="flex items-center gap-2.5 px-3 py-2.5 text-sm no-underline hover:bg-muted">
          <Sparkles className="size-4 flex-none text-primary" aria-hidden="true" />
          <span className="min-w-0 flex-1">
            <strong className="block font-medium">{t('core.home.govProposalsTitle', { count: pendingConfigProposals })}</strong>
            <span className="block text-xs text-muted-foreground">{t('core.home.govProposalsNote')}</span>
          </span>
          <Badge tone="waiting">{pendingConfigProposals}</Badge>
          <Chevron />
        </Link>
      ) : null}
    </>
  );
}

interface ProjectPulseEntry {
  project: Project;
  waiting: number;
  moving: number;
  openCount: number;
  endedTotal: number;
  highlightTask: Task | null;
  highlightKind: 'waiting' | 'moving' | 'ended' | null;
  latestAt: string | null;
  latestMs: number;
}

export function ProjectPulsePanel({
  projects,
  tasks,
  recent,
  endedCounts,
}: {
  projects: readonly Project[];
  tasks: readonly Task[];
  recent: readonly Task[];
  endedCounts?: Readonly<Record<string, number>>;
}) {
  const { t } = useI18n();
  const [expanded, setExpanded] = useState(false);

  const entries = useMemo<ProjectPulseEntry[]>(() => {
    const byProject = new Map<string, Task[]>();
    const seen = new Set<string>();
    for (const task of [...tasks, ...recent]) {
      if (!task.project_id || seen.has(task.id)) continue;
      seen.add(task.id);
      const list = byProject.get(task.project_id);
      if (list) list.push(task);
      else byProject.set(task.project_id, [task]);
    }

    const built = projects.map((project, orderIndex) => {
      const list = byProject.get(project.id) ?? [];
      const waitingTasks: Task[] = [];
      const movingTasks: Task[] = [];
      const endedTasks: Task[] = [];
      for (const task of list) {
        const group = workGroup(task);
        if (group === WORK_GROUPS.waiting || group === WORK_GROUPS.ready) waitingTasks.push(task);
        else if (group === WORK_GROUPS.moving) movingTasks.push(task);
        else if (group === WORK_GROUPS.ended) endedTasks.push(task);
      }
      waitingTasks.sort((a, b) => taskStampMs(b) - taskStampMs(a));
      movingTasks.sort((a, b) => taskStampMs(b) - taskStampMs(a));
      endedTasks.sort((a, b) => taskStampMs(b) - taskStampMs(a));

      const waiting = Math.max(project.waiting ?? 0, waitingTasks.length);
      const moving = Math.max(project.moving ?? 0, movingTasks.length);
      const openCount = waitingTasks.length + movingTasks.length;
      const endedTotal = Math.max(endedCounts?.[project.id] ?? 0, endedTasks.length);

      let highlightTask: Task | null = null;
      let highlightKind: ProjectPulseEntry['highlightKind'] = null;
      if (waitingTasks[0]) {
        highlightTask = waitingTasks[0];
        highlightKind = 'waiting';
      } else if (movingTasks[0]) {
        highlightTask = movingTasks[0];
        highlightKind = 'moving';
      } else if (endedTasks[0]) {
        highlightTask = endedTasks[0];
        highlightKind = 'ended';
      }

      const latestAt = highlightTask ? taskStampIso(highlightTask) : null;
      const latestMs = highlightTask ? taskStampMs(highlightTask) : 0;

      return {
        orderIndex,
        entry: { project, waiting, moving, openCount, endedTotal, highlightTask, highlightKind, latestAt, latestMs },
      };
    });

    built.sort((a, b) => {
      const rank = (e: ProjectPulseEntry): number => {
        if (e.waiting > 0) return 0;
        if (e.moving > 0) return 1;
        if (e.project.pinned) return 2;
        if (e.latestMs > 0) return 3;
        return 4;
      };
      const diff = rank(a.entry) - rank(b.entry);
      if (diff !== 0) return diff;
      if (a.entry.latestMs !== b.entry.latestMs) return b.entry.latestMs - a.entry.latestMs;
      return a.orderIndex - b.orderIndex;
    });

    return built.map((item) => item.entry);
  }, [projects, tasks, recent, endedCounts]);

  if (entries.length === 0) return null;

  const visible = expanded ? entries : entries.slice(0, MAX_PULSE_PROJECTS);
  const hiddenCount = entries.length - visible.length;

  return (
    <section aria-labelledby="home-projects" className="min-w-0">
      <SectionTitle
        id="home-projects"
        count={entries.length}
        action={<Link to="/projects" className="text-xs text-muted-foreground">{t('core.home.allProjectsLink')}</Link>}
      >
        {t('core.home.activeProjectsTitle')}
      </SectionTitle>
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
        {visible.map(({ project, waiting, moving, openCount, endedTotal, highlightTask, highlightKind, latestAt }) => {
          const paused = project.paused_at != null;
          const dotTone: Tone = waiting > 0 ? 'waiting' : moving > 0 ? 'running' : paused ? 'ended' : 'success';
          return (
            <div
              key={project.id}
              className="flex min-w-0 flex-col justify-between rounded-xl border border-border bg-raised p-3.5 shadow-card transition-colors hover:border-border-strong"
            >
              <div className="min-w-0">
                <div className="flex items-center gap-2">
                  <Dot tone={dotTone} pulse={moving > 0 && waiting === 0} />
                  <Link
                    to={projectPath(project.id)}
                    className="min-w-0 flex-1 truncate text-sm font-semibold text-foreground no-underline hover:text-primary"
                  >
                    {project.name}
                  </Link>
                  {project.pinned ? <Pin className="size-3 flex-none text-faint" aria-hidden="true" /> : null}
                  {paused ? (
                    <Badge tone="ended">{t('proj.card.paused')}</Badge>
                  ) : waiting > 0 ? (
                    <Badge tone="waiting">{t('core.home.pulseWaitingBadge', { count: waiting })}</Badge>
                  ) : moving > 0 ? (
                    <Badge tone="running">{t('core.home.pulseMovingBadge', { count: moving })}</Badge>
                  ) : project.category ? (
                    <span className="max-w-20 truncate rounded bg-muted px-1.5 py-0.5 text-2xs text-muted-foreground">{project.category}</span>
                  ) : null}
                </div>

                <div className="mt-2 min-h-[1.25rem] text-xs text-muted-foreground">
                  {highlightTask ? (
                    <div className="flex items-baseline gap-1.5">
                      <span className="flex-none text-faint">
                        {highlightKind === 'waiting'
                          ? t('core.home.pulsePrefixWaiting')
                          : highlightKind === 'moving'
                            ? t('core.home.pulsePrefixMoving')
                            : t('core.home.pulsePrefixEnded')}
                      </span>
                      <Link
                        to={highlightKind === 'waiting' ? taskPath(highlightTask.id) : workPath(highlightTask.id)}
                        className="min-w-0 flex-1 truncate text-foreground/90 no-underline hover:underline"
                      >
                        {highlightTask.title}
                      </Link>
                      {latestAt ? <Time at={latestAt} className="flex-none text-2xs text-faint" /> : null}
                    </div>
                  ) : (
                    <span className="text-faint">{t('core.home.pulseIdle')}</span>
                  )}
                </div>
              </div>

              <div className="mt-2.5 flex items-center justify-between gap-2 border-t border-border/60 pt-2 text-xs">
                <div className="flex items-center gap-3">
                  <Link
                    to={projectPath(project.id)}
                    className="inline-flex items-center gap-1 text-muted-foreground no-underline hover:text-foreground"
                  >
                    <MessageSquare className="size-3" aria-hidden="true" />
                    {t('core.home.pulseChatLink')}
                  </Link>
                  <Link
                    to={projectPath(project.id, 'work')}
                    className="inline-flex items-center gap-1 text-muted-foreground no-underline hover:text-foreground"
                  >
                    <FolderKanban className="size-3" aria-hidden="true" />
                    {openCount > 0
                      ? t('core.home.pulseWorkLinkOpen', { count: openCount })
                      : t('core.home.pulseWorkLink')}
                  </Link>
                  {(project.active_leads ?? 0) > 0 ? (
                    <span className="inline-flex items-center rounded-full border border-brand-border/70 bg-brand-soft/60 px-1.5 py-0 text-2xs leading-4 font-medium text-brand-foreground tabular-nums">
                      {t('core.home.pulseLeadsCount', { count: project.active_leads! })}
                    </span>
                  ) : null}
                </div>
                {endedTotal > 0 ? (
                  <span className="text-2xs text-faint tabular-nums">
                    {t('core.home.pulseEndedCount', { count: endedTotal })}
                  </span>
                ) : null}
              </div>
            </div>
          );
        })}
      </div>
      {entries.length > MAX_PULSE_PROJECTS ? (
        <div className="mt-2.5 text-right">
          <button
            type="button"
            className="cursor-pointer text-xs font-medium text-link hover:underline"
            onClick={() => setExpanded((prev) => !prev)}
          >
            {expanded
              ? t('core.home.pulseCollapse', { count: MAX_PULSE_PROJECTS })
              : t('core.home.pulseExpand', { count: hiddenCount, total: entries.length })}
          </button>
        </div>
      ) : null}
    </section>
  );
}

function shortDayLabel(isoDay: string, isToday: boolean, todayLabel: string): string {
  if (isToday) return todayLabel;
  const parts = isoDay.split('-');
  if (parts.length === 3) return `${Number(parts[1])}/${Number(parts[2])}`;
  return isoDay;
}

export function RhythmSpendPanel({
  dailyEnded7d,
  ended7dCount,
  endedTotal,
  usage7d,
}: {
  dailyEnded7d?: readonly { day: string; count: number }[];
  ended7dCount: number;
  endedTotal?: number;
  usage7d?: UsageReport | null;
}) {
  const { t } = useI18n();
  const hasDaily = Boolean(dailyEnded7d && dailyEnded7d.length > 0);

  const spend = useMemo(() => {
    if (!usage7d) return null;
    let tokens = 0;
    let cost = 0;
    let unpriced = 0;
    let units = 0;
    for (const cell of usage7d.usage ?? []) {
      tokens += tokensOf(cell);
      cost += cell.list_cost_usd;
      unpriced += cell.unpriced;
    }
    for (const cell of usage7d.units ?? []) {
      units += cell.units;
    }
    return { tokens, cost, unpriced, units };
  }, [usage7d]);

  const hasSpend = spend !== null && (spend.tokens > 0 || spend.units > 0 || spend.cost > 0);
  if (!hasDaily && !hasSpend) return null;

  const series = dailyEnded7d ?? [];
  const maxDayCount = Math.max(1, ...series.map((d) => d.count));

  return (
    <section aria-labelledby="home-rhythm" className="min-w-0">
      <SectionTitle
        id="home-rhythm"
        action={<Link to="/usage" className="text-xs text-muted-foreground">{t('core.home.usageDetailLink')}</Link>}
      >
        {t('core.home.rhythmTitle')}
      </SectionTitle>
      <div className="rounded-xl border border-border bg-raised p-4 shadow-card">
        <div className={cn('grid gap-4', hasDaily && hasSpend ? 'grid-cols-1 sm:grid-cols-[minmax(0,1fr)_200px] sm:items-end' : 'grid-cols-1')}>
          {hasDaily ? (
            <div className="min-w-0">
              <p className="mb-2 text-xs text-muted-foreground">{t('core.home.rhythmChartCaption')}</p>
              <div className="grid h-24 grid-cols-7 items-end gap-2" role="img" aria-label={t('core.home.rhythmChartAria', { count: ended7dCount })}>
                {series.map((bucket, idx) => {
                  const isToday = idx === series.length - 1;
                  const heightPct = bucket.count > 0 ? Math.max(18, Math.round((bucket.count / maxDayCount) * 100)) : 0;
                  return (
                    <div
                      key={bucket.day}
                      title={t('core.home.rhythmBarTooltip', { day: bucket.day, count: bucket.count })}
                      className="flex h-full min-w-0 flex-col items-center justify-end gap-1"
                    >
                      <span className={cn('text-2xs leading-none tabular-nums', bucket.count > 0 ? 'font-medium text-foreground' : 'text-transparent')}>
                        {bucket.count}
                      </span>
                      <div className="flex h-14 w-full items-end">
                        <span
                          className={cn(
                            'block w-full rounded-t-[4px] transition-colors',
                            bucket.count > 0
                              ? (isToday ? 'bg-primary/85' : 'bg-success/75')
                              : 'h-[3px] rounded-full bg-muted',
                          )}
                          style={bucket.count > 0 ? { height: `${heightPct}%` } : undefined}
                        />
                      </div>
                      <span className={cn('truncate text-2xs tabular-nums', isToday ? 'font-medium text-foreground' : 'text-faint')}>
                        {shortDayLabel(bucket.day, isToday, t('core.home.todayShort'))}
                      </span>
                    </div>
                  );
                })}
              </div>
            </div>
          ) : null}

          {hasSpend && spend ? (
            <dl className={cn('grid gap-2 text-xs', hasDaily ? 'border-t border-border/70 pt-3 sm:border-t-0 sm:border-l sm:pt-0 sm:pl-4' : 'grid-cols-2 sm:grid-cols-4')}>
              <div className="flex items-baseline justify-between gap-2">
                <dt className="text-muted-foreground">{t('core.home.rhythm7dTokens')}</dt>
                <dd className="font-semibold text-foreground tabular-nums">{formatCompactTokens(spend.tokens)}</dd>
              </div>
              <div className="flex items-baseline justify-between gap-2">
                <dt className="text-muted-foreground">{t('core.home.rhythm7dCost')}</dt>
                <dd className="font-semibold text-foreground tabular-nums">
                  {spend.cost > 0
                    ? `${formatUsd(spend.cost)}${spend.unpriced > 0 ? '*' : ''}`
                    : spend.unpriced > 0
                      ? t('acct.usage.unpriced')
                      : '—'}
                </dd>
              </div>
              <div className="flex items-baseline justify-between gap-2">
                <dt className="text-muted-foreground">{t('core.home.rhythm7dRounds')}</dt>
                <dd className="font-medium text-foreground tabular-nums">{t('core.home.rhythm7dRoundsValue', { count: spend.units })}</dd>
              </div>
              {endedTotal !== undefined ? (
                <div className="flex items-baseline justify-between gap-2">
                  <dt className="text-muted-foreground">{t('core.home.rhythmTotalEnded')}</dt>
                  <dd className="font-medium text-foreground tabular-nums">{endedTotal}</dd>
                </div>
              ) : null}
            </dl>
          ) : null}
        </div>
      </div>
    </section>
  );
}

function quotaBarColor(remaining: number): string {
  const tone = quotaSeverityTone(remaining);
  if (tone === 'failed') return 'bg-failed';
  if (tone === 'waiting') return 'bg-waiting';
  return 'bg-success';
}

function QuotaMeterRow({ item }: { item: QuotaLoginItem }) {
  const { t } = useI18n();
  const special = item.usage
    .map((fig) => formatSpecialQuotaLabel(fig.window))
    .find((label) => label !== null) ?? null;
  // Pair the tightest remaining percentage with THAT EXACT SAME window's reset countdown.
  const primaryWindow = selectPrimaryQuotaWindow(item.usage);
  const effectiveRemaining = primaryWindow?.remaining_pct ?? item.tightestRemaining;
  const resetText = item.resting
    ? formatResetCountdown(item.restUntil)
    : formatResetCountdown(primaryWindow?.resets_at ?? item.sevenDay?.resets_at ?? item.fiveHour?.resets_at);

  const showProvider = !titleMentionsProvider(item.name, item.providerLabel, item.executor);
  const severity = effectiveRemaining !== null ? quotaSeverityTone(effectiveRemaining) : null;

  return (
    <li className="grid gap-1 py-2 first:pt-0 last:pb-0">
      <div className="flex min-w-0 items-center justify-between gap-2 text-xs">
        <span className="flex min-w-0 flex-1 items-center gap-1.5">
          <span className="min-w-0 truncate font-medium text-foreground" title={item.name}>
            {item.name}
          </span>
          {showProvider ? (
            <span className="flex-none rounded bg-hover px-1 py-px font-mono text-2xs text-muted-foreground">
              {item.providerLabel}
            </span>
          ) : null}
        </span>
        <span className="flex flex-none items-center gap-1.5 tabular-nums">
          {item.needsRelogin ? (
            <Badge tone="failed">{t('core.home.quotaRelogin')}</Badge>
          ) : item.resting ? (
            <Badge tone="waiting">{t('core.home.quotaResting')}</Badge>
          ) : effectiveRemaining !== null ? (
            <span className={cn('font-semibold', severity === 'failed' ? 'text-failed-foreground' : severity === 'waiting' ? 'text-waiting-foreground' : 'text-foreground')}>
              {`${effectiveRemaining}%`}
            </span>
          ) : special ? (
            <span className="font-medium text-muted-foreground">{special.value}</span>
          ) : (
            <span className="text-faint">{t('core.home.quotaAvailable')}</span>
          )}
        </span>
      </div>
      {effectiveRemaining !== null && !item.needsRelogin ? (
        <div className="flex items-center gap-2">
          <div className="h-1.5 min-w-0 flex-1 overflow-hidden rounded-full bg-muted">
            <div
              className={cn('h-full rounded-full transition-[width] duration-200 motion-reduce:transition-none', quotaBarColor(effectiveRemaining))}
              style={{ width: `${Math.max(2, Math.min(100, effectiveRemaining))}%` }}
            />
          </div>
          {resetText ? <span className="flex-none text-2xs text-faint tabular-nums">{resetText}</span> : null}
        </div>
      ) : resetText ? (
        <span className="text-2xs text-faint tabular-nums">{resetText}</span>
      ) : null}
    </li>
  );
}

export function FleetQuotaPanel({ accounts }: { accounts: AccountsAndMachines | undefined }) {
  const { t } = useI18n();
  const [expanded, setExpanded] = useState(false);

  const { onlineMachines, totalMachines, activeRuns, quotaItems } = useMemo(() => {
    const machines = (accounts?.machines ?? []).filter(isActiveMachine);
    const online = machines.filter((m) => m.node?.connected).length;
    let runs = 0;
    for (const acc of accounts?.accounts ?? []) runs += acc.status?.active_runs ?? 0;
    for (const m of machines) {
      for (const login of m.logins ?? []) runs += login.status?.active_runs ?? 0;
    }
    for (const poolLogin of accounts?.pool_logins ?? []) runs += poolLogin.status?.active_runs ?? 0;
    const items = collectQuotaLogins(accounts).sort((a, b) => {
      const score = (x: QuotaLoginItem): number => {
        if (x.needsRelogin) return 0;
        if (x.resting) return 1;
        if (x.tightestRemaining !== null) return 2 + x.tightestRemaining / 1000;
        return 4;
      };
      return score(a) - score(b);
    });
    return { onlineMachines: online, totalMachines: machines.length, activeRuns: runs, quotaItems: items };
  }, [accounts]);

  if (totalMachines === 0 && quotaItems.length === 0) return null;

  const visibleQuotas = expanded ? quotaItems : quotaItems.slice(0, MAX_QUOTA_ROWS);
  const fleetTone: Tone = totalMachines === 0 ? 'ended' : onlineMachines === totalMachines ? 'success' : onlineMachines > 0 ? 'waiting' : 'failed';

  return (
    <section aria-labelledby="home-fleet-quota" className="min-w-0">
      <SectionTitle
        id="home-fleet-quota"
        action={(
          <span className="inline-flex items-center gap-2 text-xs text-muted-foreground">
            <Link to="/machines" className="text-muted-foreground">{t('nav.machines')}</Link>
            <span aria-hidden="true" className="text-border-strong">·</span>
            <Link to="/accounts" className="text-muted-foreground">{t('nav.accounts')}</Link>
          </span>
        )}
      >
        {t('core.home.fleetQuotaTitle')}
      </SectionTitle>
      <div className="rounded-xl border border-border bg-raised p-3.5 shadow-card">
        {totalMachines > 0 ? (
          <div className={cn('flex flex-wrap items-center justify-between gap-2 text-xs', quotaItems.length > 0 && 'mb-3 border-b border-border/70 pb-2.5')}>
            <span className="inline-flex items-center gap-1.5 font-medium text-foreground tabular-nums">
              <Dot tone={fleetTone} />
              {t('core.home.fleetMachinesOnline', { online: onlineMachines, total: totalMachines })}
            </span>
            <span className="inline-flex items-center gap-1 text-muted-foreground tabular-nums">
              <Cpu className="size-3 text-faint" aria-hidden="true" />
              {activeRuns > 0
                ? t('core.home.fleetActiveRuns', { count: activeRuns })
                : t('core.home.fleetIdle')}
            </span>
          </div>
        ) : null}

        {visibleQuotas.length > 0 ? (
          <>
            <ul aria-label={t('core.home.fleetQuotaListAria')} className="divide-y divide-border/60">
              {visibleQuotas.map((item) => <QuotaMeterRow key={item.key} item={item} />)}
            </ul>
            {quotaItems.length > MAX_QUOTA_ROWS ? (
              <div className="mt-2 border-t border-border/60 pt-2 text-center">
                <button
                  type="button"
                  className="cursor-pointer text-xs font-medium text-link hover:underline"
                  onClick={() => setExpanded((prev) => !prev)}
                >
                  {expanded
                    ? t('core.home.fleetCollapseQuotas', { count: MAX_QUOTA_ROWS })
                    : t('core.home.fleetExpandQuotas', { count: quotaItems.length - MAX_QUOTA_ROWS, total: quotaItems.length })}
                </button>
              </div>
            ) : null}
          </>
        ) : null}
      </div>
    </section>
  );
}
