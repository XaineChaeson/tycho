import { useQuery } from '@tanstack/react-query';
import { lazy, Suspense, useEffect, useMemo, useState } from 'react';
import { Link, useLocation, useSearchParams } from 'react-router';
import type { UsageReport, TaskUsage } from '@shared/usage.ts';
import { V1Empty, humanizeDisplayPath } from '../primitives';
import { Note, Problem, Rows, SectionTitle } from '@/components/bits';
import { Button } from '@/components/ui/button';
import { Segmented } from '@/components/ui/segmented';
import { api, messageOf } from '@/lib/api';
import { useI18n } from '@/lib/i18n';
import { accountsQuery, projectsQuery, PAGE } from '@/lib/queries';
import { resolveLogicalAccounts } from '@/lib/logical-accounts';
import { CompetencePanel } from './competence-panel';
import { PerformancePanel } from './performance-panel';
import {
  DIMENSIONS, DRAWN, RANGES, axisLabel, dayLabel, daysOf, formatDuration, formatTokens, formatUsd, keyOf, metricOf, niceMax, rangeOf, summarize, tokensOf, usagePath,
  type Day, type Dimension, type Group, type Metric, type Range,
} from '@/lib/usage';
import { cn } from '@/lib/utils';

const UsageTasks = lazy(() => import('./usage-tasks'));

function scopedPath(days: Range, project: string, logins: readonly string[]) {
  const range = rangeOf(days);
  const scope = new URLSearchParams();
  if (project) scope.set('project', project);
  for (const id of logins) scope.append('login', id);
  return { range, path: usagePath(range) + (scope.size ? '&' + scope : '') };
}

const usageQuery = (days: Range, project: string, logins: readonly string[]) => ({
  queryKey: [PAGE, 'usage', days, project, logins],
  gcTime: 0,
  queryFn: async ({ signal }: { signal: AbortSignal }) => {
    const { range, path } = scopedPath(days, project, logins);
    return { range, report: await api<UsageReport>(path, { signal }) };
  },
});

const SERIES = ['bg-series-1', 'bg-series-2', 'bg-series-3', 'bg-series-4', 'bg-series-5', 'bg-series-6'] as const;
const OTHER = 'bg-ended';

const showMetric = (value: number, metric: Metric): string => (metric === 'tokens' ? formatTokens(value) : formatUsd(value));

export default function UsageTab() {
  const { t } = useI18n();
  const [view, setView] = useState<'spend' | 'performance' | 'competence'>('spend');
  const [params, setParams] = useSearchParams();
  const { state } = useLocation();
  const days = RANGES.find(n => String(n) === params.get('days')) ?? 7;
  const project = params.get('project') ?? '';
  const selectedLogins = params.getAll('login');
  const dimension = DIMENSIONS.find(item => item.value === params.get('group'))?.value ?? 'project';
  const metric = params.get('metric') === 'cost' ? 'cost' : 'tokens';
  const detail = params.has('tasks');
  function change(name: string, values: string[]) {
    const next = new URLSearchParams(params);
    next.delete(name);
    for (const value of values) if (value) next.append(name, value);
    if (detail) next.set('tasks', '1');
    setParams(next, { replace: true });
  }
  const setDays = (n: Range) => change('days', [String(n)]);
  const accounts = useQuery(accountsQuery);
  const projects = useQuery({ ...projectsQuery, enabled: view === 'spend' });
  const logical = useMemo(() => resolveLogicalAccounts(accounts.data), [accounts.data]);
  const loginSelection = JSON.stringify(selectedLogins);
  const spending = view === 'spend' && !detail;
  const overview = usageQuery(days, project, selectedLogins);
  const usage = useQuery({ ...overview, queryKey: spending ? overview.queryKey : [PAGE, 'usage', 'inactive'], enabled: spending });
  const aliases = useMemo(() => {
    const map = new Map<string, string>();
    for (const account of logical) {
      for (const id of account.memberLoginIds) map.set(id, account.memberLoginIds[0]!);
    }
    return map;
  }, [logical]);
  const period = <Segmented className="[&_label]:pointer-coarse:min-h-10" label={t('acct.usage.timeRangeLabel')} value={String(days)}
    options={RANGES.map(n => ({ value: String(n), label: t('acct.usage.daysOption', { days: n }) }))}
    onChange={v => setDays(Number(v) as Range)} />;
  return <div data-slot="v1-compute-usage" className="@container/usage mx-auto w-full max-w-[var(--content-max)] min-w-0 flex-1 space-y-5 overflow-y-auto p-4 sm:p-6 wide:px-8">
    <Segmented className="[&_label]:pointer-coarse:min-h-10" label={t('w3b.compute.usage')} value={view} options={[
      { value: 'spend', label: t('acct.usage.tabSpend') }, { value: 'performance', label: t('acct.usage.tabPerformance') },
      { value: 'competence', label: t('acct.usage.tabCompetence') }]} onChange={setView} />
    {view === 'performance' ? <PerformancePanel days={days} onDays={setDays} />
      : view === 'competence' ? <CompetencePanel days={days} action={period} /> : <>
      <SectionTitle className="flex-wrap" action={period}>{t('acct.usage.spendHeading')}</SectionTitle>
      <div className="flex flex-wrap items-center gap-3 text-xs">
        <label className="inline-flex min-w-0 max-w-full items-center gap-1.5 text-[var(--fg-secondary)]">
          <span className="shrink-0">{t('w3b.compute.agent')}</span>
          <select
            className="h-7 min-w-0 max-sm:h-10 pointer-coarse:h-10 rounded-[var(--radius-v1-xs)] border border-[var(--border-subtle)] bg-[var(--surface-primary)] px-2 text-xs text-[var(--fg-primary)]"
            value={project}
            onChange={e => change('project', [e.target.value])}
          >
            <option value="">{t('w3b.compute.allAgents')}</option>
            {project && !projects.data?.some(p => p.id === project) && <option value={project}>{t('acct.usage.originalAgent')}</option>}
            {projects.data?.map(p => <option key={p.id} value={p.id}>{humanizeDisplayPath(p.name)}</option>)}
          </select>
        </label>
        <label className="inline-flex min-w-0 max-w-full items-center gap-1.5 text-[var(--fg-secondary)]">
          <span className="shrink-0">{t('acct.usage.dim.account')}</span>
          <select
            className="h-7 min-w-0 max-sm:h-10 pointer-coarse:h-10 rounded-[var(--radius-v1-xs)] border border-[var(--border-subtle)] bg-[var(--surface-primary)] px-2 text-xs text-[var(--fg-primary)]"
            value={loginSelection}
            onChange={e => change('login', JSON.parse(e.target.value) as string[])}
          >
            <option value="[]">{t('w3b.compute.allAccounts')}</option>
            {selectedLogins.length > 0 && !logical.some(a => JSON.stringify(a.memberLoginIds) === loginSelection)
              && <option value={loginSelection}>{t('acct.usage.originalLogins')}</option>}
            {logical.map(a => <option key={a.key} value={JSON.stringify(a.memberLoginIds)}>{humanizeDisplayPath(a.name)}</option>)}
          </select>
        </label>
      </div>
      {detail ? <Suspense fallback={<p role="status">{t('acct.usage.loadingSpend')}</p>}>
        <UsageTasks key={params.toString()} path={scopedPath(days, project, selectedLogins).path} projects={projects.data ?? []} />
      </Suspense> : usage.error ? <Problem role="alert">{messageOf(usage.error)}</Problem> : usage.data ?
        <Spend report={usage.data.report} days={usage.data.range.days} dimension={dimension} metric={metric}
          aliasToPrimary={aliases} onDimension={d => change('group', [d])} onMetric={m => change('metric', [m])}
          onAll={() => change('tasks', ['1'])} returning={state?.usageReturn === true} /> : <p role="status">{t('acct.usage.loadingSpend')}</p>}
    </>}
  </div>;
}

function Spend({ onAll, returning, report, days, dimension, metric, fetching = false, aliasToPrimary, onDimension, onMetric }: {
  onAll: () => void;
  returning: boolean;
  report: UsageReport;
  days: readonly string[];
  dimension: Dimension;
  metric: Metric;
  fetching?: boolean;
  aliasToPrimary?: ReadonlyMap<string, string>;
  onDimension: (value: Dimension) => void;
  onMetric: (value: Metric) => void;
}) {
  const { t, locale } = useI18n();
  const metrics = useMemo<readonly { value: Metric; label: string; title: string }[]>(() => [
    { value: 'tokens', label: t('acct.usage.metricTokens'), title: t('acct.usage.metricTokensHint') },
    { value: 'cost', label: t('acct.usage.metricCost'), title: t('acct.usage.metricCostHint') },
  ], [t]);
  const summary = useMemo(() => summarize(report, dimension, metric, aliasToPrimary), [report, dimension, metric, aliasToPrimary, locale]);
  const drawn = useMemo(
    () => summary.groups.filter((group) => metricOf(group, metric) > 0).slice(0, DRAWN).map((group) => group.key),
    [summary, metric],
  );
  const chart = useMemo(() => daysOf(report, days, dimension, metric, drawn, aliasToPrimary), [report, days, dimension, metric, drawn, aliasToPrimary]);
  const seriesIndexOf = (key: string): number => drawn.indexOf(key);
  const colorOf = (key: string): string => {
    const at = seriesIndexOf(key);
    return at < 0 ? OTHER : SERIES[at]!;
  };
  const { totals } = summary;
  const nothing = totals.units === 0;
  const pricedGroups = new Set(report.usage
    .filter(cell => cell.list_cost_usd > 0 || cell.unpriced === 0 || cell.units > cell.unpriced)
    .map(cell => keyOf(cell, dimension, report.names, aliasToPrimary)));
  const noPricedData = metric === 'cost' && pricedGroups.size === 0;
  const topTasks = report.top_tasks.filter(task => tokensOf(task) > 0);
  const dimensionLabel = DIMENSIONS.find((each) => each.value === dimension)!.label;
  return (
    <div className={cn('grid grid-cols-[minmax(0,1fr)] gap-5', fetching && 'opacity-70 transition-opacity')}>
      <Tiles summary={summary} priced={pricedGroups.size > 0} />
      {nothing ? (
        <V1Empty title={t('acct.usage.emptySpendTitle')} description={t('acct.usage.emptySpendBody')} />
      ) : (
        <>
          <div className="min-w-0 rounded-[var(--radius-v1-md)] border border-[var(--border-subtle)] bg-[var(--surface-primary)] p-5">
            <div className="mb-4 flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
              <Segmented label={t('acct.usage.groupByLabel')} value={dimension} options={DIMENSIONS} onChange={onDimension} />
              <Segmented label={t('acct.usage.metricLabel')} value={metric} options={metrics} onChange={onMetric} />
            </div>
            {noPricedData ? (
              <div className="flex flex-col items-start gap-3 rounded-lg border border-dashed border-border bg-muted/35 px-4 py-5 text-sm text-muted-foreground">
                <p className="wrap-anywhere">{t('acct.usage.costNoDataChart')}</p>
                <Button type="button" size="sm" variant="secondary" onClick={() => onMetric('tokens')}>
                  {t('acct.usage.switchToTokens')}
                </Button>
              </div>
            ) : (
              <>
                <Legend
                  items={[
                    ...drawn.map((key) => ({ key, label: summary.groups.find((group) => group.key === key)!.label })),
                    ...(chart.some((day) => day.values.some((value) => value.key === '@other')) ? [{ key: '@other', label: t('acct.usage.other') }] : []),
                  ]}
                  colorOf={colorOf}
                  seriesIndexOf={seriesIndexOf}
                />
                <Chart
                  days={chart}
                  metric={metric}
                  labelOf={(key) => (key === '@other' ? t('acct.usage.other') : summary.groups.find((group) => group.key === key)?.label ?? key)}
                  colorOf={colorOf}
                  seriesIndexOf={seriesIndexOf}
                  caption={t('acct.usage.chartCaption', { metric: metrics.find((each) => each.value === metric)!.label, dimension: dimensionLabel })}
                />
                {metric === 'cost' && totals.unpriced > 0 ? <Note className="mt-3 text-xs">{t('acct.usage.unpricedChartNote', { count: totals.unpriced })}</Note> : null}
              </>
            )}
          </div>
          <div className="grid min-w-0 gap-5">
            <div className="min-w-0 space-y-2">
              <GroupTable pricedGroups={pricedGroups} groups={summary.groups} dimension={dimension} dimensionLabel={dimensionLabel} colorOf={colorOf} drawn={drawn} />
              {summary.groups.some((group) => group.unpriced > 0 && pricedGroups.has(group.key)) ? <Note className="text-xs">{t('acct.usage.partialPriceFootnote')}</Note> : null}
              {totals.without_usage > 0 ? <Note className="text-xs">{t('acct.usage.withoutUsageNote', { count: totals.without_usage })}</Note> : null}
            </div>
            {report.top_tasks.length > 0 && <TopTasks onAll={onAll} returning={returning} tasks={topTasks} names={report.names.projects} />}
          </div>
        </>
      )}
    </div>
  );
}

function Tiles({ summary: { totals }, priced }: { summary: ReturnType<typeof summarize>; priced: boolean }) {
  const { t } = useI18n();
  const netTokens = totals.input + totals.output;
  const cacheTokens = totals.cache_read + totals.cache_write;
  const tiles = [
    {
      label: t('acct.usage.metricTokens'),
      value: formatTokens(tokensOf(totals)),
      detail: cacheTokens > 0
        ? t('acct.usage.tileTokensNet', { net: formatTokens(netTokens), input: formatTokens(totals.input), output: formatTokens(totals.output), cache: formatTokens(cacheTokens) })
        : t('acct.usage.tileTokensDetail', { input: formatTokens(totals.input), output: formatTokens(totals.output), cache: formatTokens(cacheTokens) }),
    },
    { label: t('acct.usage.metricCost'), value: priced ? formatUsd(totals.list_cost_usd) : t('acct.usage.noData'), detail: t('acct.usage.tileCostDetail') },
    { label: t('acct.usage.tileExec'), value: t('acct.telemetry.runsCount', { count: totals.rounds }), detail: t('acct.usage.tileRouterTurns', { count: totals.turns }) },
    { label: t('acct.usage.colDuration'), value: formatDuration(totals.duration_ms), detail: t('acct.usage.tileDurationDetail') },
  ];
  return (
    <dl className="grid grid-cols-2 overflow-hidden rounded-xl bg-raised shadow-card wide:grid-cols-4">
      {tiles.map((tile, at) => (
        <div key={tile.label} className={cn('min-w-0 px-4 py-3.5', at % 2 === 1 && 'border-l border-border', at >= 2 && 'border-t border-border wide:border-t-0', at === 2 && 'wide:border-l')}>
          <dt className="text-xs text-muted-foreground">{tile.label}</dt>
          <dd className="mt-1 text-2xl font-semibold tracking-[-0.01em] tabular-nums">{tile.value}</dd>
          <dd className="mt-0.5 text-xs text-faint wrap-anywhere">{tile.detail}</dd>
        </div>
      ))}
    </dl>
  );
}

function Legend({
  items,
  colorOf,
  seriesIndexOf,
}: {
  items: { key: string; label: string }[];
  colorOf: (key: string) => string;
  seriesIndexOf: (key: string) => number;
}) {
  const { t } = useI18n();
  return (
    <ul aria-label={t('acct.usage.legendAria')} className="mb-4 flex flex-wrap gap-x-4 gap-y-2">
      {items.map((item) => (
        <li key={item.key} className="flex min-w-0 items-center gap-1.5 text-xs font-medium text-[var(--fg-primary)]">
          <span
            aria-hidden="true"
            data-series-swatch={seriesIndexOf(item.key)}
            className={cn('size-2.5 flex-none rounded-full', colorOf(item.key))}
          />
          <span className="truncate">{humanizeDisplayPath(item.label)}</span>
        </li>
      ))}
    </ul>
  );
}

// Daily bars, stacked by group, on one axis that starts at zero. Every day of the range is a
// column, a day with nothing an empty one. Hovering a column says what is in it; the table
// under the chart says the same in words for every group.
function Chart({ days, metric, labelOf, colorOf, seriesIndexOf, caption }: {
  days: Day[];
  metric: Metric;
  labelOf: (key: string) => string;
  colorOf: (key: string) => string;
  seriesIndexOf: (key: string) => number;
  caption: string;
}) {
  const { t } = useI18n();
  const [hovered, setHovered] = useState<number | null>(null);
  useEffect(() => {
    setHovered(null);
  }, [days.length, metric]);
  const top = niceMax(Math.max(0, ...days.map((day) => day.total)));
  const every = days.length <= 7 ? 1 : days.length <= 31 ? 5 : 15;
  const shown = hovered !== null && hovered < days.length ? days[hovered] : undefined;
  return (
    <figure className="m-0 w-full">
      <div className="relative flex h-[clamp(210px,28vh,300px)] gap-3" role="img" aria-label={caption}>
        <div aria-hidden="true" className="flex w-14 flex-none flex-col justify-between text-right font-mono text-2xs text-[var(--fg-tertiary)] tabular-nums">
          <span className="-translate-y-1/2">{showMetric(top, metric)}</span>
          <span>{showMetric(top * 0.75, metric)}</span>
          <span>{showMetric(top * 0.5, metric)}</span>
          <span>{showMetric(top * 0.25, metric)}</span>
          <span className="translate-y-1/2">0</span>
        </div>
        <div className="relative min-w-0 flex-1" onMouseLeave={() => setHovered(null)}>
          <div aria-hidden="true" className="pointer-events-none absolute inset-0 flex flex-col justify-between">
            <span className="border-t border-dashed border-[var(--border-subtle)]" />
            <span className="border-t border-dashed border-[var(--border-subtle)]" />
            <span className="border-t border-dashed border-[var(--border-subtle)]" />
            <span className="border-t border-dashed border-[var(--border-subtle)]" />
            <span className="border-t border-[var(--border-section)]" />
          </div>
          <div className={cn('relative flex h-full items-end', days.length > 31 ? 'gap-px' : 'gap-2')}>
            {days.map((day, at) => (
              <div
                key={day.day}
                data-day={day.day}
                className={cn('flex h-full min-w-0 flex-1 items-end justify-center rounded-t-[5px] transition-colors duration-[75ms]', hovered === at && 'bg-[var(--bg-hover)]')}
                onMouseEnter={() => setHovered(at)}
              >
                {day.total > 0 ? (
                  <div
                    className={cn(
                      'flex flex-col-reverse overflow-hidden rounded-t-[5px]',
                      days.length <= 7 ? 'w-[56%] max-w-28' : days.length <= 31 ? 'w-3/4 max-w-14' : 'w-full max-w-4',
                    )}
                    style={{ height: `${(day.total / top) * 100}%`, minHeight: 3 }}
                  >
                    {day.values.map((value, index) => (
                      <span
                        key={value.key}
                        data-series-segment={seriesIndexOf(value.key)}
                        className={cn('block w-full flex-none', colorOf(value.key), index > 0 && 'border-b border-[var(--surface-primary)]')}
                        style={{ height: `${(value.value / day.total) * 100}%`, minHeight: 2 }}
                      />
                    ))}
                  </div>
                ) : null}
              </div>
            ))}
          </div>
          {shown && hovered !== null ? (
            <div
              role="tooltip"
              className="pointer-events-none absolute top-2 z-10 w-max max-w-[min(18rem,calc(100vw-4rem))] rounded-[var(--radius-v1-md)] border border-[var(--border-section)] bg-[var(--surface-elevated)] px-3 py-2.5 text-xs shadow-pop"
              style={hovered < days.length / 2
                ? { left: `calc(${((hovered + 1) / days.length) * 100}% + 8px)` }
                : { right: `calc(${((days.length - hovered) / days.length) * 100}% + 8px)` }}
            >
              <p className="mb-1.5 font-semibold text-[var(--fg-primary)]">{dayLabel(shown.day)}</p>
              {shown.values.length ? (
                <ul className="grid gap-1">
                  {[...shown.values].reverse().map((value) => (
                    <li key={value.key} className="flex items-center gap-2">
                      <span aria-hidden="true" className={cn('size-2 flex-none rounded-full', colorOf(value.key))} />
                      <span className="min-w-0 truncate text-[var(--fg-secondary)]">{humanizeDisplayPath(labelOf(value.key))}</span>
                      <span className="ml-auto pl-3 font-mono font-medium text-[var(--fg-primary)] tabular-nums">{showMetric(value.value, metric)}</span>
                    </li>
                  ))}
                  <li className="mt-1 flex border-t border-[var(--border-subtle)] pt-1 font-semibold text-[var(--fg-primary)]">
                    <span>{t('acct.usage.tooltipTotal')}</span>
                    <span className="ml-auto pl-3 font-mono tabular-nums">{showMetric(shown.total, metric)}</span>
                  </li>
                </ul>
              ) : <p className="text-[var(--fg-secondary)]">{t('acct.usage.tooltipEmpty')}</p>}
            </div>
          ) : null}
        </div>
      </div>
      <div aria-hidden="true" className={cn('mt-2 ml-[68px] flex font-mono text-2xs text-[var(--fg-tertiary)] tabular-nums', days.length > 31 ? 'gap-px' : 'gap-2')}>
        {days.map((day, at) => {
          const showTick = at === 0 || at === days.length - 1 || (at % every === 0 && days.length - 1 - at >= Math.ceil(every / 2));
          return (
            <span key={day.day} className="min-w-0 flex-1 overflow-visible text-center whitespace-nowrap">{showTick ? axisLabel(day.day) : ''}</span>
          );
        })}
      </div>
    </figure>
  );
}

function GroupTable({ groups, pricedGroups, dimension, dimensionLabel, colorOf, drawn }: { groups: Group[]; pricedGroups: ReadonlySet<string>; dimension: Dimension; dimensionLabel: string; colorOf: (key: string) => string; drawn: string[] }) {
  const { t } = useI18n();
  // A group whose rounds reported nothing has no figure, which is not a figure of zero.
  const none = (group: Group): boolean => group.units === group.without_usage && !pricedGroups.has(group.key) && group.unpriced === 0;
  const tokens = (group: Group, value: number): string => (none(group) ? '—' : formatTokens(value));
  const cost = (group: Group): string => {
    if (none(group)) return '—';
    if (!pricedGroups.has(group.key) && group.unpriced > 0) return t('acct.usage.noData');
    return `${formatUsd(group.list_cost_usd)}${group.unpriced > 0 ? '*' : ''}`;
  };
  const head = 'px-3 py-2 text-right text-xs font-medium text-muted-foreground whitespace-nowrap';
  const cell = 'px-3 py-2 text-right tabular-nums whitespace-nowrap';
  return (
    <div tabIndex={0} className="overflow-x-auto rounded-xl bg-raised shadow-card focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring">
      <table className="w-full min-w-[760px] table-fixed border-collapse text-sm">
        <caption className="sr-only">{t('acct.usage.tableCaption', { dimension: dimensionLabel })}</caption>
        <thead>
          <tr className="border-b border-border">
            <th scope="col" className={cn(head, 'w-28 text-left')}>{dimensionLabel}</th>
            <th scope="col" className={head} title={t('acct.usage.colUnitsHint')}>{t('acct.usage.colUnits')}</th>
            <th scope="col" className={head}>{t('acct.usage.colInput')}</th>
            <th scope="col" className={head}>{t('acct.usage.colOutput')}</th>
            <th scope="col" className={head}>{t('acct.usage.colCacheRead')}</th>
            <th scope="col" className={head}>{t('acct.usage.colCacheWrite')}</th>
            <th scope="col" className={head}>{t('acct.usage.colTokensTotal')}</th>
            <th scope="col" className={head} title={t('acct.usage.colCostHint')}>{t('acct.usage.metricCost')}</th>
            {dimension === 'model' ? null : <th scope="col" className={head}>{t('acct.usage.colDuration')}</th>}
          </tr>
        </thead>
        <tbody className="divide-y divide-border">
          {groups.map((group) => (
            <tr key={group.key} className="hover:bg-hover/60">
              <th scope="row" className="max-w-[18rem] px-3 py-2 text-left font-normal">
                <span className="flex min-w-0 items-center gap-2">
                  <span aria-hidden="true" className={cn('size-2.5 flex-none rounded-full', drawn.includes(group.key) ? colorOf(group.key) : 'bg-transparent')} />
                  <span className="truncate" title={humanizeDisplayPath(group.label)}>{humanizeDisplayPath(group.label)}</span>
                </span>
              </th>
              <td className={cell}>{group.units}</td>
              <td className={cell}>{tokens(group, group.input)}</td>
              <td className={cell}>{tokens(group, group.output)}</td>
              <td className={cell}>{tokens(group, group.cache_read)}</td>
              <td className={cell}>{tokens(group, group.cache_write)}</td>
              <td className={cn(cell, 'font-medium')}>{tokens(group, tokensOf(group))}</td>
              <td className={cn(cell, !pricedGroups.has(group.key) && group.unpriced > 0 && 'text-faint')}>{cost(group)}</td>
              {dimension === 'model' ? null : <td className={cell}>{group.duration_ms ? formatDuration(group.duration_ms) : '—'}</td>}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function TopTasks({ onAll, returning, tasks, names }: { onAll: () => void; returning: boolean; tasks: TaskUsage[]; names: Record<string, string> }) {
  const { t } = useI18n();
  return (
    <section aria-labelledby="top-tasks">
      <SectionTitle id="top-tasks" className="flex-wrap" action={
        <Button className="min-h-10" autoFocus={returning} onClick={onAll}>{t('acct.usage.allTasks')}</Button>
      }>{t('acct.usage.topTasksHeading')}</SectionTitle>
      {!tasks.length ? <Note>{t('acct.usage.noPositive')}</Note> : <Rows>
        {tasks.map((task) => (
          <Link key={task.task_id} to={`/task/${task.task_id}`} className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-4 px-4 py-2.5 no-underline transition-colors duration-100 hover:bg-muted">
            <span className="min-w-0">
              <span className="block truncate text-sm font-medium">{humanizeDisplayPath(task.title)}</span>
              <span className="block truncate text-xs text-faint">{`${task.project_id ? names[task.project_id] ?? t('acct.usage.deletedProject') : t('acct.usage.noProject')} · ${t('acct.telemetry.runsCount', { count: task.rounds })}`}</span>
            </span>
            <span className="text-right text-sm tabular-nums">
              {formatTokens(tokensOf(task))}
              <span className="block text-xs text-faint">{task.list_cost_usd > 0 || task.unpriced === 0 ? formatUsd(task.list_cost_usd) : t('acct.usage.unpriced')}</span>
            </span>
          </Link>
        ))}
      </Rows>}
    </section>
  );
}
