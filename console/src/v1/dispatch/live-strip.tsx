// Inline live status metrics + single highest-priority anomaly pill for the unified 48px
// Global Dispatch top bar. Eliminates the dedicated 40px status bar from Batch 1 so the top
// chrome stays strictly <= 80px total (`48px` top bar + `32px` collapsed quota summary strip).
import { AlertTriangle, PauseCircle, ShieldAlert } from 'lucide-react';
import { Link } from 'react-router';
import { useI18n } from '@/lib/i18n';
import { cn } from '@/lib/utils';

export type DispatchStatusFilter = 'all' | 'running' | 'queued' | 'attention' | 'scheduled' | 'verify';

export interface LiveStripMetrics {
  running: number;
  queued: number;
  attention: number;
  scheduled: number;
  onlineMachines: number;
  totalMachines: number;
  activeRuns: number;
  reloginAccounts: number;
  paused: boolean;
  pausedAgents: number;
  degraded: boolean;
  needsVerification: number;
  outboxUnknown: number;
  outboxGivenUp: number;
  offlineMachines: number;
  launchingRuns: number;
  poolParked?: number;
  poolOpenOps?: number;
  poolNeedsVerify?: number;
}

interface AnomalyItem {
  key: string;
  label: string;
  tone: 'failed' | 'waiting' | 'running' | 'neutral';
  to?: string;
  filter?: DispatchStatusFilter;
}

export function DispatchInlineMetrics({
  metrics,
  activeFilter,
  onSelectFilter,
}: {
  metrics: LiveStripMetrics;
  activeFilter: DispatchStatusFilter;
  onSelectFilter: (next: DispatchStatusFilter) => void;
}) {
  const { t } = useI18n();

  const toggle = (target: DispatchStatusFilter) => {
    onSelectFilter(activeFilter === target ? 'all' : target);
  };

  const metricBtnClass = (active: boolean) => cn(
    'inline-flex h-6 cursor-pointer items-center gap-1 rounded-[var(--radius-v1-xs)] px-1.5 text-xs whitespace-nowrap',
    'transition-[background-color,color] duration-[75ms]',
    active
      ? 'bg-[var(--bg-active)] font-medium text-[var(--fg-primary)]'
      : 'text-[var(--fg-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--fg-primary)]',
  );

  // Collect genuine active anomalies in strict priority order and surface AT MOST ONE restrained pill.
  const anomalies: AnomalyItem[] = [];
  if (metrics.reloginAccounts > 0) {
    anomalies.push({
      key: 'relogin',
      label: t('v1.dispatch.anomalyRelogin', { count: metrics.reloginAccounts }),
      tone: 'failed',
      to: '/compute',
    });
  }
  if (metrics.degraded) {
    anomalies.push({
      key: 'degraded',
      label: t('v1.dispatch.anomalyDegraded'),
      tone: 'failed',
    });
  }
  if (metrics.paused) {
    anomalies.push({
      key: 'paused',
      label: t('v1.dispatch.anomalyPaused'),
      tone: 'waiting',
      to: '/system',
    });
  }
  if (metrics.outboxUnknown > 0) {
    anomalies.push({
      key: 'outbox_unknown',
      label: t('v1.dispatch.anomalyOutboxUnknown', { count: metrics.outboxUnknown }),
      tone: 'waiting',
      to: '/inbox?filter=outbox',
    });
  } else if (metrics.outboxGivenUp > 0) {
    anomalies.push({
      key: 'outbox_failed',
      label: t('v1.dispatch.anomalyOutboxFailed', { count: metrics.outboxGivenUp }),
      tone: 'failed',
      to: '/inbox?filter=outbox',
    });
  }
  if (metrics.pausedAgents > 0) {
    anomalies.push({
      key: 'paused_agents',
      label: t('v1.dispatch.anomalyPausedAgents', { count: metrics.pausedAgents }),
      tone: 'waiting',
    });
  }
  if (metrics.needsVerification > 0) {
    anomalies.push({
      key: 'verify',
      label: t('v1.dispatch.anomalyVerify', { count: metrics.needsVerification }),
      tone: 'waiting',
      filter: 'verify',
    });
  }
  if ((metrics.poolNeedsVerify ?? 0) > 0) {
    anomalies.push({
      key: 'pool_verify',
      label: t('v1.dispatch.anomalyPoolVerify', { count: metrics.poolNeedsVerify ?? 0 }),
      tone: 'waiting',
      to: '/compute?tab=machines',
    });
  }
  if (metrics.offlineMachines > 0) {
    anomalies.push({
      key: 'offline',
      label: t('v1.dispatch.anomalyOffline', { count: metrics.offlineMachines }),
      tone: 'neutral',
      to: '/compute?tab=machines',
    });
  }
  if (metrics.launchingRuns > 0) {
    anomalies.push({
      key: 'launching',
      label: t('v1.dispatch.anomalyLaunching', { count: metrics.launchingRuns }),
      tone: 'running',
    });
  }

  const primaryAnomaly = anomalies[0] ?? null;
  const anomalyTooltip = anomalies.length > 1
    ? anomalies.map((a) => a.label).join(' · ')
    : primaryAnomaly?.label;

  const anomalyToneClass = (tone: AnomalyItem['tone']) => cn(
    'inline-flex h-5 items-center gap-1 rounded-full px-2 text-[11px] font-medium whitespace-nowrap tabular-nums transition-opacity duration-[75ms] hover:opacity-85',
    tone === 'failed'
      ? 'bg-[var(--state-failed-soft)] text-[var(--state-failed)]'
      : tone === 'waiting'
        ? 'bg-[var(--state-waiting-soft)] text-[var(--state-waiting)]'
        : tone === 'running'
          ? 'bg-[var(--state-running-soft)] text-[var(--state-running)]'
          : 'bg-[var(--surface-muted)] text-[var(--fg-secondary)]',
  );

  return (
    <div
      data-slot="v1-inline-metrics"
      className="hidden min-w-0 items-center gap-0.5 overflow-hidden text-xs @min-[1040px]/dispatch:flex"
    >
      <button
        type="button"
        aria-pressed={activeFilter === 'running'}
        onClick={() => toggle('running')}
        className={metricBtnClass(activeFilter === 'running')}
      >
        <span
          aria-hidden="true"
          className={cn(
            'size-1.5 flex-none rounded-full',
            metrics.running > 0 ? 'bg-[var(--state-running)]' : 'bg-[var(--fg-faint)]',
          )}
        />
        <span className="font-mono font-medium text-[var(--fg-primary)] tabular-nums">{metrics.running}</span>
        <span>{t('v1.dispatch.stripRunning')}</span>
      </button>

      <span aria-hidden="true" className="text-[var(--fg-faint)]">·</span>

      <button
        type="button"
        aria-pressed={activeFilter === 'attention'}
        onClick={() => toggle('attention')}
        className={metricBtnClass(activeFilter === 'attention')}
      >
        <span className="font-mono font-medium text-[var(--fg-primary)] tabular-nums">{metrics.attention}</span>
        <span>{t('v1.dispatch.stripAttention')}</span>
      </button>

      {metrics.queued > 0 ? (
        <>
          <span aria-hidden="true" className="text-[var(--fg-faint)]">·</span>
          <button
            type="button"
            aria-pressed={activeFilter === 'queued'}
            onClick={() => toggle('queued')}
            className={metricBtnClass(activeFilter === 'queued')}
          >
            <span className="font-mono font-medium text-[var(--fg-primary)] tabular-nums">{metrics.queued}</span>
            <span>{t('v1.dispatch.stripQueued')}</span>
          </button>
        </>
      ) : null}

      {metrics.scheduled > 0 ? (
        <>
          <span aria-hidden="true" className="hidden text-[var(--fg-faint)] @min-[1180px]/dispatch:inline">·</span>
          <button
            type="button"
            aria-pressed={activeFilter === 'scheduled'}
            onClick={() => toggle('scheduled')}
            className={cn(metricBtnClass(activeFilter === 'scheduled'), 'hidden @min-[1180px]/dispatch:inline-flex')}
          >
            <span className="font-mono font-medium text-[var(--fg-primary)] tabular-nums">{metrics.scheduled}</span>
            <span>{t('v1.dispatch.stripScheduled')}</span>
          </button>
        </>
      ) : null}

      <span aria-hidden="true" className="text-[var(--fg-faint)]">·</span>

      <Link
        to="/compute?tab=machines"
        className="inline-flex h-6 items-center gap-1 rounded-[var(--radius-v1-xs)] px-1.5 text-xs text-[var(--fg-secondary)] no-underline whitespace-nowrap transition-[background-color,color] duration-[75ms] hover:bg-[var(--bg-hover)] hover:text-[var(--fg-primary)]"
      >
        <span className="font-mono font-medium text-[var(--fg-primary)] tabular-nums">
          {metrics.onlineMachines}/{metrics.totalMachines}
        </span>
        <span>{t('v1.dispatch.stripMachines')}</span>
        {((metrics.poolParked ?? 0) > 0 || (metrics.poolOpenOps ?? 0) > 0 || (metrics.poolNeedsVerify ?? 0) > 0) ? (
          <span
            data-dispatch-metric="pool-state"
            className="hidden items-center gap-1 font-mono text-[11px] text-[var(--fg-tertiary)] tabular-nums @min-[1180px]/dispatch:inline-flex"
          >
            <span aria-hidden="true">·</span>
            {(metrics.poolParked ?? 0) > 0 ? (
              <span>{t('v1.dispatch.stripPoolParked', { count: metrics.poolParked ?? 0 })}</span>
            ) : null}
            {(metrics.poolOpenOps ?? 0) > 0 ? (
              <span>{t('v1.dispatch.stripPoolTransitioning', { count: metrics.poolOpenOps ?? 0 })}</span>
            ) : null}
            {(metrics.poolNeedsVerify ?? 0) > 0 ? (
              <span className="text-[var(--state-waiting)]">
                {t('v1.dispatch.stripPoolVerify', { count: metrics.poolNeedsVerify ?? 0 })}
              </span>
            ) : null}
          </span>
        ) : null}
      </Link>

      {/* At most ONE restrained anomaly pill, strictly omitted when healthy */}
      {primaryAnomaly ? (
        <span data-dispatch-metric="anomaly" className="ml-1.5 hidden @min-[1180px]/dispatch:inline-flex">
          {primaryAnomaly.to ? (
            <Link
              to={primaryAnomaly.to}
              title={anomalyTooltip}
              className={cn(anomalyToneClass(primaryAnomaly.tone), 'no-underline')}
            >
              {primaryAnomaly.key === 'relogin' ? (
                <ShieldAlert className="size-3" strokeWidth={1.75} aria-hidden="true" />
              ) : primaryAnomaly.key === 'paused' || primaryAnomaly.key === 'paused_agents' ? (
                <PauseCircle className="size-3" strokeWidth={1.75} aria-hidden="true" />
              ) : primaryAnomaly.key === 'outbox_unknown' || primaryAnomaly.key === 'outbox_failed' ? (
                <AlertTriangle className="size-3" strokeWidth={1.75} aria-hidden="true" />
              ) : null}
              <span>{primaryAnomaly.label}</span>
            </Link>
          ) : primaryAnomaly.filter ? (
            <button
              type="button"
              title={anomalyTooltip}
              onClick={() => toggle(primaryAnomaly.filter!)}
              className={cn(anomalyToneClass(primaryAnomaly.tone), 'cursor-pointer')}
            >
              <AlertTriangle className="size-3" strokeWidth={1.75} aria-hidden="true" />
              <span>{primaryAnomaly.label}</span>
            </button>
          ) : (
            <span title={anomalyTooltip} className={anomalyToneClass(primaryAnomaly.tone)}>
              <AlertTriangle className="size-3" strokeWidth={1.75} aria-hidden="true" />
              <span>{primaryAnomaly.label}</span>
            </span>
          )}
        </span>
      ) : null}
    </div>
  );
}
