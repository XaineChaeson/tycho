import { useQuery } from '@tanstack/react-query';
import { RefreshCw } from 'lucide-react';
import { useId, useState, type ReactNode } from 'react';
import type { PerfV1, PerformanceLatency, PerformancePhase } from '@shared/performance.ts';
import { providerLabelOf } from '@/lib/logical-accounts';
import { Details, Note, Problem, SectionTitle } from '@/components/bits';
import { Button } from '@/components/ui/button';
import { Segmented } from '@/components/ui/segmented';
import { SkeletonPage } from '@/components/ui/skeleton';
import { useI18n } from '@/lib/i18n';
import { performanceQuery, performanceUnavailable, performanceWindow } from '@/lib/performance-query';
import { projectsQuery } from '@/lib/queries';
import { formatDuration, RANGES, type Range } from '@/lib/usage';

const PHASE_COLORS: Record<PerformancePhase, string> = {
  draft: 'bg-series-5', queued: 'bg-series-3', launch_or_unconfirmed: 'bg-series-2',
  execute: 'bg-series-1', review: 'bg-series-4', ready_wait: 'bg-series-2',
  held: 'bg-waiting', stopping: 'bg-ended', needs_verification: 'bg-series-3',
  waiting_person: 'bg-series-5', waiting_timer: 'bg-series-4', unknown: 'bg-faint',
};
export function PerformancePanel({ days, onDays }: { days: Range; onDays(days: Range): void }) {
  const { t } = useI18n();
  const projectLabel = useId();
  const [project, setProject] = useState('');
  const [anchor, setAnchor] = useState(Date.now);
  const query = useQuery(performanceQuery(performanceWindow(days, anchor), project));
  const projects = useQuery({ ...projectsQuery, refetchInterval: false });
  const oldHost = performanceUnavailable(query.error);
  const refresh = () => {
    const now = Date.now();
    if (now === anchor) void query.refetch();
    else setAnchor(now);
  };

  return (
    <div className="grid min-w-0 gap-5">
      <div className="flex flex-wrap items-end gap-x-4 gap-y-2">
        <label htmlFor={projectLabel} className="grid min-w-0 gap-1 text-sm text-muted-foreground">
          {t('acct.usage.dim.project')}
          <select
            id={projectLabel}
            value={project}
            disabled={oldHost || projects.isPending || projects.isError}
            onChange={(event) => setProject(event.target.value)}
            className="min-h-hit max-w-[min(240px,100%)] rounded-md border border-border bg-raised px-2.5 text-foreground focus-visible:outline-ring disabled:opacity-60"
          >
            <option value="">{t('acct.perf.allProjects')}</option>
            {projects.data?.map(({ id, name }) => <option key={id} value={id}>{name}</option>)}
          </select>
        </label>
        <Segmented
          label={t('acct.usage.timeRangeLabel')}
          value={String(days)}
          options={RANGES.map((value) => ({ value: String(value), label: t('acct.usage.daysOption', { days: value }) }))}
          onChange={(value) => onDays(Number(value) as Range)}
          disabled={oldHost}
        />
        <Button variant="secondary" size="sm" disabled={query.isFetching || oldHost} onClick={refresh}>
          <RefreshCw aria-hidden="true" />
          {t('acct.perf.refresh')}
        </Button>
      </div>
      {projects.isError && !oldHost ? <Problem role="alert">{t('acct.perf.projectError')}</Problem> : null}
      {oldHost ? <Note>{t('acct.perf.oldHost')}</Note> : null}
      {query.isError && !oldHost ? <Problem role="alert">{t('acct.perf.error')}</Problem> : null}
      {query.isPending ? <SkeletonPage rows={3} /> : null}
      {query.data ? <PerformanceReport report={query.data} /> : null}
    </div>
  );
}

function PerformanceReport({ report }: { report: PerfV1 }) {
  const { locale, t } = useI18n();
  const { coverage, fragmentation, held, latencies, phases, reuse, reviews, lead_status: lead } = report;
  const number = new Intl.NumberFormat(locale, { maximumFractionDigits: 2 });
  const percent = new Intl.NumberFormat(locale, { style: 'percent', maximumFractionDigits: 1 });
  const missing = t('acct.perf.insufficient');
  const uncollected = t('acct.perf.uncollected');
  const n = (value: number | null) => value === null ? missing : number.format(value);
  const rate = (value: number | null) => value === null ? missing : percent.format(value);
  const date = (value: string | null) => value ?? uncollected;
  const duration = (ms: number | null) => {
    if (ms === null) return missing;
    if (ms < 1_000) return t('acct.perf.milliseconds', { value: n(ms) });
    if (ms < 60_000) return t('acct.perf.seconds', { value: n(ms / 1_000) });
    return formatDuration(ms);
  };
  const partial = coverage.gaps.length > 0 || coverage.invalid_rows > 0 || coverage.unknown_pool_runs > 0
    || reuse.unknown > 0 || reviews.unattributed_rework > 0 || latencies.some((entry) => entry.group === 'unknown');
  const noPhases = coverage.state_since === null || coverage.state_since >= report.to
    || (phases.length === 0 && coverage.gaps.some((gap) => gap.metric === 'state' && gap.from === report.from && gap.to === report.to));
  const completePollMinutes = coverage.poll_from !== null && coverage.poll_to !== null;
  const total = phases.reduce((sum, phase) => sum + phase.task_ms, 0);
  const labelGroup = (entry: PerformanceLatency) => {
    if (entry.group === 'unknown') return t('acct.perf.unknown');
    if (entry.dimension === 'executor') return providerLabelOf(entry.group);
    if (entry.group === 'unpooled') return t('acct.perf.unpooled');
    return t('acct.perf.poolNumber', { number: Number(entry.group.slice(5)) });
  };
  const phaseLabel = (phase: PerformancePhase) => t(`acct.perf.phase.${phase}`);

  return (
    <div className="grid min-w-0 gap-5">
      {partial ? <Note className="border-s-2 border-waiting ps-2.5">{t('acct.perf.partial')}</Note> : null}
      <section aria-labelledby="performance-phase-title">
        <SectionTitle id="performance-phase-title">{t('acct.perf.phases')}</SectionTitle>
        <Note>{t('acct.perf.phaseNote')}</Note>
        {total > 0 ? (
          <>
            <div aria-hidden="true" className="mt-3 flex h-3 overflow-hidden rounded bg-muted">
              {phases.map(({ phase, task_ms }) => (
                <span key={phase} title={phaseLabel(phase) + ' · ' + duration(task_ms)} className={PHASE_COLORS[phase]} style={{ width: `${100 * task_ms / total}%` }} />
              ))}
            </div>
            <div aria-hidden="true" className="mb-3 flex justify-between text-[10px] text-muted-foreground tabular-nums">
              {[0, .25, .5, .75, 1].map(fraction => <span key={fraction}>{duration(total * fraction)}</span>)}
            </div>
            <MetricTable title={t('acct.perf.phases')} headers={[t('acct.perf.phaseLabel'), t('acct.perf.duration')]}
              rows={phases.map(({ phase, task_ms }) => [
                <span className="inline-flex items-center gap-2"><span aria-hidden="true" className={`size-2.5 shrink-0 rounded-sm ${PHASE_COLORS[phase]}`} />{phaseLabel(phase)}</span>,
                duration(task_ms),
              ])} />
          </>
        ) : <Note className="mt-2">{noPhases ? uncollected : missing}</Note>}
        <dl className="mt-3 flex flex-wrap gap-x-8 gap-y-2 rounded-md border border-border px-3 py-2.5">
          {([
            ['heldTotal', noPhases ? uncollected : duration(held.held_ms)],
            ['heldIdle', noPhases ? uncollected : duration(held.idle_ms)],
            ['heldOpen', noPhases ? uncollected : n(held.open)],
          ] as const).map(([key, value]) => (
            <div key={key}>
              <dt className="text-xs text-muted-foreground">{t(`acct.perf.${key}`)}</dt>
              <dd className="text-sm font-medium tabular-nums">{value}</dd>
            </div>
          ))}
        </dl>
      </section>
      <section aria-labelledby="performance-latency-title">
        <SectionTitle id="performance-latency-title">{t('acct.perf.latencies')}</SectionTitle>
        {latencies.length > 0 ? (
          <MetricTable title={t('acct.perf.latencies')}
            headers={[t('acct.perf.group'), t('acct.perf.samples'), 'P50', 'P90']}
            rows={latencies.map((entry) => [
              <span>{labelGroup(entry)} <span className="text-xs text-muted-foreground">{t(`acct.perf.${entry.dimension}`)}</span></span>,
              n(entry.n), duration(entry.p50_ms), duration(entry.p90_ms),
            ])} />
        ) : <Note>{missing}</Note>}
      </section>
      <div className="divide-y divide-border border-y border-border">
        <Metrics title="fragmentation" rows={[
          ['roots', n(fragmentation.roots)], ['tasksPerRoot', n(fragmentation.tasks_per_root)],
          ['runsPerRoot', n(fragmentation.runs_per_root)], ['splitRate', rate(fragmentation.split_rate)],
          ['messages', n(fragmentation.messages)], ['directPerMessage', n(fragmentation.direct_per_message)],
        ]} />
        <Metrics title="reuse" rows={[
          ['opportunities', n(reuse.opportunities)], ['attempted', n(reuse.attempted)],
          ['confirmed', n(reuse.confirmed)], ['resumeFailed', n(reuse.failed)], ['unconfirmed', n(reuse.unconfirmed)],
          ['unknown', n(reuse.unknown)], ['hitRate', rate(reuse.hit_rate)], ['confirmationRate', rate(reuse.confirmation_rate)],
        ]} />
        <Metrics title="reviews" rows={[
          ['pass', n(reviews.pass)], ['reject', n(reviews.reject)], ['cannot', n(reviews.cannot)],
          ['stale', n(reviews.stale)], ['invalid', n(reviews.invalid)],
          ['passRate', rate(reviews.pass_rate)], ['rejectRate', rate(reviews.reject_rate)],
          ['rejectedProducts', n(reviews.rejected_products)], ['confirmedReworked', n(reviews.confirmed_reworked)],
          ['unattributedRework', n(reviews.unattributed_rework)], ['confirmedReworkRate', rate(reviews.confirmed_rework_rate)],
        ]} />
        <Metrics title="leadStatus" rows={completePollMinutes ? [
          ['pollAttempts', n(lead.attempts)], ['pollReplies', n(lead.replies)], ['transportErrors', n(lead.transport_errors)],
          ['timeouts', n(lead.timeouts)], ['away', n(lead.away)], ['refused', n(lead.refused)],
          ['invalidResponse', n(lead.invalid_response)], ['otherErrors', n(lead.other)],
          ['preflightDisconnected', n(lead.preflight_disconnected)],
          ['remoteFailed', n(lead.remote_failed)], ['remoteMissing', n(lead.remote_missing)],
          ['pollSuccess', rate(lead.success_rate)], ['meanRtt', duration(lead.mean_rtt_ms)],
        ] : []} empty={coverage.lead_poll_since === null ? uncollected : missing} />
        <Metrics title="coverage" rows={[
          ['stateSince', date(coverage.state_since)], ['leadPollSince', date(coverage.lead_poll_since)],
          ['pollWindow', completePollMinutes ? t('acct.perf.interval', { from: coverage.poll_from, to: coverage.poll_to }) : missing],
          ['unknownPool', n(coverage.unknown_pool_runs)], ['invalidRows', n(coverage.invalid_rows)],
          ['excludedUnstarted', n(coverage.excluded_unstarted)], ['openRuns', n(coverage.open_runs)],
          ...coverage.gaps.map(({ from, to, metric }): [string, string] => [
            metric === 'state' ? 'stateGap' : 'leadPollGap', t('acct.perf.interval', { from, to }),
          ]),
        ]} />
      </div>
    </div>
  );
}

function MetricTable({ title, headers, rows }: { title: string; headers: string[]; rows: ReactNode[][] }) {
  return (
    <div className="overflow-x-auto rounded-md border border-border" role="region" aria-label={title} tabIndex={0}>
      <table className="w-full border-collapse text-sm">
        <caption className="sr-only">{title}</caption>
        <thead className="bg-muted text-muted-foreground">
          <tr>{headers.map((label, index) => (
            <th scope="col" key={label} className={index === 0 ? 'px-3 py-2 text-start font-medium' : 'px-3 py-2 text-end font-medium'}>{label}</th>
          ))}</tr>
        </thead>
        <tbody className="divide-y divide-border">
          {rows.map(([label, ...values], row) => (
            <tr key={row}>
              <th scope="row" className="px-3 py-2 text-start font-medium">{label}</th>
              {values.map((value, col) => <td key={col} className="whitespace-nowrap px-3 py-2 text-end tabular-nums">{value}</td>)}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function Metrics({ title, rows, empty }: { title: string; rows: [string, string][]; empty?: string }) {
  const { t } = useI18n();
  return (
    <Details id={`performance-${title}`} title={t(`acct.perf.${title}`)} lazy>
      {rows.length > 0 ? (
        <dl className="mb-3 divide-y divide-border px-3 text-sm">
          {rows.map(([key, value], index) => (
            <div key={`${key}-${index}`} className="flex flex-wrap items-baseline justify-between gap-x-6 gap-y-1 py-1.5">
              <dt className="text-muted-foreground">{t(`acct.perf.${key}`)}</dt>
              <dd className="min-w-0 break-words tabular-nums">{value}</dd>
            </div>
          ))}
        </dl>
      ) : <Note className="mb-3 px-3">{empty}</Note>}
    </Details>
  );
}
