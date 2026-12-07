// Single-row Live Status Strip for Global Dispatch Command Center.
// Clickable metric filters (`tabular-nums`) + conditional anomaly pills (shown ONLY when genuinely > 0).
import { AlertTriangle, Clock, PauseCircle, Play, Server, ShieldAlert } from 'lucide-react';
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
  degraded: boolean;
  needsVerification: number;
  offlineMachines: number;
  launchingRuns: number;
}

export function LiveStatusStrip({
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

  const pillClass = (active: boolean) => cn(
    'inline-flex h-7 cursor-pointer items-center gap-1.5 rounded-[var(--radius-v1-sm)] border px-2 text-xs whitespace-nowrap',
    'transition-[background-color,border-color,color] duration-[75ms]',
    active
      ? 'border-[var(--border-strong)] bg-[var(--bg-active)] font-medium text-[var(--fg-primary)]'
      : 'border-transparent bg-transparent text-[var(--fg-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--fg-primary)]',
  );

  return (
    <div
      data-slot="v1-live-strip"
      className="flex flex-none flex-wrap items-center justify-between gap-2 border-b border-[var(--border-subtle)] bg-[var(--surface-subtle)] px-4 py-1.5"
    >
      {/* Left: Clickable core live status counters */}
      <div className="flex flex-wrap items-center gap-1">
        <button
          type="button"
          aria-pressed={activeFilter === 'running'}
          onClick={() => toggle('running')}
          className={pillClass(activeFilter === 'running')}
        >
          <span aria-hidden="true" className="size-1.5 rounded-full bg-[var(--state-running)]" />
          <span>{t('v1.dispatch.stripRunning')}</span>
          <span className="font-mono font-semibold text-[var(--fg-primary)] tabular-nums">{metrics.running}</span>
        </button>

        <button
          type="button"
          aria-pressed={activeFilter === 'queued'}
          onClick={() => toggle('queued')}
          className={pillClass(activeFilter === 'queued')}
        >
          <Play className="size-3 text-[var(--fg-tertiary)]" strokeWidth={1.75} aria-hidden="true" />
          <span>{t('v1.dispatch.stripQueued')}</span>
          <span className="font-mono font-semibold text-[var(--fg-primary)] tabular-nums">{metrics.queued}</span>
        </button>

        <button
          type="button"
          aria-pressed={activeFilter === 'attention'}
          onClick={() => toggle('attention')}
          className={pillClass(activeFilter === 'attention')}
        >
          <span aria-hidden="true" className="size-1.5 rounded-full bg-[var(--state-waiting)]" />
          <span>{t('v1.dispatch.stripAttention')}</span>
          <span className="font-mono font-semibold text-[var(--fg-primary)] tabular-nums">{metrics.attention}</span>
        </button>

        <button
          type="button"
          aria-pressed={activeFilter === 'scheduled'}
          onClick={() => toggle('scheduled')}
          className={pillClass(activeFilter === 'scheduled')}
        >
          <Clock className="size-3 text-[var(--fg-tertiary)]" strokeWidth={1.75} aria-hidden="true" />
          <span>{t('v1.dispatch.stripScheduled')}</span>
          <span className="font-mono font-semibold text-[var(--fg-primary)] tabular-nums">{metrics.scheduled}</span>
        </button>

        <span aria-hidden="true" className="mx-1 h-3.5 w-px bg-[var(--border-subtle)]" />

        <Link
          to="/v1/compute?tab=machines"
          className="inline-flex h-7 items-center gap-1.5 rounded-[var(--radius-v1-sm)] px-2 text-xs text-[var(--fg-secondary)] no-underline transition-[background-color,color] duration-[75ms] hover:bg-[var(--bg-hover)] hover:text-[var(--fg-primary)]"
        >
          <Server className="size-3 text-[var(--state-success)]" strokeWidth={1.75} aria-hidden="true" />
          <span>{t('v1.dispatch.stripMachines')}</span>
          <span className="font-mono font-semibold text-[var(--fg-primary)] tabular-nums">
            {metrics.onlineMachines}/{metrics.totalMachines}
          </span>
        </Link>
      </div>

      {/* Right: Conditional anomaly pills — strictly omitted when count === 0 */}
      <div className="flex flex-wrap items-center gap-1.5">
        {metrics.reloginAccounts > 0 ? (
          <Link
            to="/v1/compute"
            className="inline-flex h-6 items-center gap-1 rounded-[var(--radius-v1-xs)] bg-[var(--state-failed-soft)] px-2 text-[11px] font-medium text-[var(--state-failed)] no-underline hover:opacity-85 tabular-nums"
          >
            <ShieldAlert className="size-3" strokeWidth={1.75} aria-hidden="true" />
            <span>{t('v1.dispatch.anomalyRelogin', { count: metrics.reloginAccounts })}</span>
          </Link>
        ) : null}

        {metrics.degraded ? (
          <span className="inline-flex h-6 items-center gap-1 rounded-[var(--radius-v1-xs)] bg-[var(--state-failed-soft)] px-2 text-[11px] font-medium text-[var(--state-failed)]">
            <AlertTriangle className="size-3" strokeWidth={1.75} aria-hidden="true" />
            <span>{t('v1.dispatch.anomalyDegraded')}</span>
          </span>
        ) : null}

        {metrics.paused ? (
          <Link
            to="/v1/system"
            className="inline-flex h-6 items-center gap-1 rounded-[var(--radius-v1-xs)] bg-[var(--state-waiting-soft)] px-2 text-[11px] font-medium text-[var(--state-waiting)] no-underline hover:opacity-85"
          >
            <PauseCircle className="size-3" strokeWidth={1.75} aria-hidden="true" />
            <span>{t('v1.dispatch.anomalyPaused')}</span>
          </Link>
        ) : null}

        {metrics.needsVerification > 0 ? (
          <button
            type="button"
            onClick={() => toggle('verify')}
            className="inline-flex h-6 cursor-pointer items-center gap-1 rounded-[var(--radius-v1-xs)] bg-[var(--state-waiting-soft)] px-2 text-[11px] font-medium text-[var(--state-waiting)] hover:opacity-85 tabular-nums"
          >
            <AlertTriangle className="size-3" strokeWidth={1.75} aria-hidden="true" />
            <span>{t('v1.dispatch.anomalyVerify', { count: metrics.needsVerification })}</span>
          </button>
        ) : null}

        {metrics.offlineMachines > 0 ? (
          <Link
            to="/v1/compute?tab=machines"
            className="inline-flex h-6 items-center gap-1 rounded-[var(--radius-v1-xs)] bg-[var(--surface-muted)] px-2 text-[11px] font-medium text-[var(--fg-secondary)] no-underline hover:text-[var(--fg-primary)] tabular-nums"
          >
            <span>{t('v1.dispatch.anomalyOffline', { count: metrics.offlineMachines })}</span>
          </Link>
        ) : null}

        {metrics.launchingRuns > 0 ? (
          <span className="inline-flex h-6 items-center gap-1 rounded-[var(--radius-v1-xs)] bg-[var(--state-running-soft)] px-2 text-[11px] font-medium text-[var(--state-running)] tabular-nums">
            <span>{t('v1.dispatch.anomalyLaunching', { count: metrics.launchingRuns })}</span>
          </span>
        ) : null}
      </div>
    </div>
  );
}
