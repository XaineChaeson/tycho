// On-Demand Right Inspector Pane for Global Dispatch Command Center.
// Shares the exact site-wide 48px (`h-12`) horizontal top baseline with the left rail and
// center top bar. Uses pure `--surface-subtle` planes, generous 20px padding (`p-5`), 24px
// section spacing (`gap-6`), and single ultra-fine 1px hairlines — zero nested box-in-box cards.
import { useQuery, useQueryClient } from '@tanstack/react-query';
import {
  AlertTriangle,
  Check,
  ExternalLink,
  Maximize2,
  Minimize2,
  Pause,
  Play,
  ShieldAlert,
  Square,
  X,
} from 'lucide-react';
import { useMemo, useState } from 'react';
import { Link } from 'react-router';
import { taskStateLabel, tierDisplayLabel } from '@shared/labels.ts';
import { isTaskInReview } from '@shared/task-semantics.ts';
import { ProjectMark } from '@/components/bits';
import { SiteRows } from '@/components/run-site';
import { useRunStreams } from '@/hooks/use-run-streams';
import { messageOf, post } from '@/lib/api';
import { useI18n } from '@/lib/i18n';
import { invalidateDomains } from '@/lib/query-bus';
import { taskQuery } from '@/lib/queries';
import { diagnosticsSummary, projectSite } from '@/lib/timeline';
import type { AccountsAndMachines, Project, Task } from '@/lib/types';
import { cn } from '@/lib/utils';
import {
  isBareUlid,
  V1Badge,
  V1Button,
  V1ConfirmDialog,
  V1SectionLabel,
  V1StatusGlyph,
} from '../primitives.tsx';
import { dispatchDiagnosticsQuery } from '../queries.ts';
import type { DispatchDiagnosticCandidate } from '../types.ts';

type InspectorAction = 'interrupt' | 'resume' | 'accept' | 'hold';

const BLOCKED_REASON_KEYS: Record<string, string> = {
  pinned_elsewhere: 'v1.dispatch.blocked.pinned_elsewhere',
  review_author: 'v1.dispatch.blocked.review_author',
  off: 'v1.dispatch.blocked.off',
  missing_tier: 'v1.dispatch.blocked.missing_tier',
  placement_scope: 'v1.dispatch.blocked.placement_scope',
  no_machine: 'v1.dispatch.blocked.no_machine',
  resting: 'v1.dispatch.blocked.resting',
  rejected: 'v1.dispatch.blocked.rejected',
  busy: 'v1.dispatch.blocked.busy',
  no_candidate: 'v1.dispatch.blocked.no_candidate',
  paused: 'v1.dispatch.blocked.paused',
  project_paused: 'v1.dispatch.blocked.project_paused',
  breaker_open: 'v1.dispatch.blocked.breaker_open',
  breaker_half_open_busy: 'v1.dispatch.blocked.breaker_half_open_busy',
  degraded: 'v1.dispatch.blocked.degraded',
  recovering: 'v1.dispatch.blocked.recovering',
  wake_at: 'v1.dispatch.blocked.wake_at',
};

const SLOT_REASON_KEYS: Record<DispatchDiagnosticCandidate['slot_reason'], string> = {
  configured: 'v1.dispatch.slotReason.configured',
  default_p2: 'v1.dispatch.slotReason.default_p2',
  linear_order: 'v1.dispatch.slotReason.linear_order',
};

const POLICY_SOURCE_KEYS: Record<string, string> = {
  dispatch_slots: 'v1.dispatch.policySource.dispatch_slots',
  project_order: 'v1.dispatch.policySource.project_order',
  global_order: 'v1.dispatch.policySource.global_order',
  pinned: 'v1.dispatch.policySource.pinned',
};

function translateBlockedReason(
  code: string | null | undefined,
  t: (key: string, params?: Record<string, string | number>) => string,
  locale: string,
): string | null {
  if (!code) return null;
  if (BLOCKED_REASON_KEYS[code]) return t(BLOCKED_REASON_KEYS[code]!);
  const stateLabel = taskStateLabel(code, locale);
  if (stateLabel && stateLabel !== code) return stateLabel;
  return code;
}

export function DispatchInspector({
  taskId,
  taskSummary,
  agentById,
  accountsPage,
  width,
  maximized,
  onToggleMaximize,
  onClose,
}: {
  taskId: string;
  taskSummary: Task | undefined;
  agentById: ReadonlyMap<string, Project>;
  accountsPage: AccountsAndMachines | undefined;
  width: number;
  maximized: boolean;
  onToggleMaximize: () => void;
  onClose: () => void;
}) {
  const { locale, t } = useI18n();
  const client = useQueryClient();
  const [pendingAction, setPendingAction] = useState<InspectorAction | null>(null);
  const [busy, setBusy] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);

  const taskDetail = useQuery({
    ...taskQuery(taskId),
    enabled: Boolean(taskId),
  });

  const diagQuery = useQuery({
    ...dispatchDiagnosticsQuery(taskId),
    enabled: Boolean(taskId),
    retry: false,
  });

  const runs = taskDetail.data?.runs ?? (taskSummary?.latest_run ? [taskSummary.latest_run] : []);
  const latestRun = runs.at(-1) ?? null;
  const streams = useRunStreams(runs, latestRun?.id ?? null);
  const events = latestRun ? streams.events(latestRun.id) : [];
  const site = useMemo(() => projectSite(events, latestRun?.state === 'ended'), [events, latestRun?.state]);
  const diagSummary = useMemo(() => diagnosticsSummary(site.diagnostics), [site.diagnostics]);

  // Build loginId -> human name lookup so zero bare 26-char ULIDs ever surface in visible DOM text.
  const loginNameById = useMemo(() => {
    const map = new Map<string, string>();
    for (const c of diagQuery.data?.candidates ?? []) {
      map.set(c.id, c.name);
    }
    for (const acc of accountsPage?.accounts ?? []) {
      map.set(acc.id, acc.name);
    }
    for (const m of accountsPage?.machines ?? []) {
      for (const login of m.logins ?? []) {
        if (login.id) map.set(login.id, login.display_name || login.account_label || `${m.id} / ${login.executor}`);
      }
    }
    for (const pl of accountsPage?.pool_logins ?? []) {
      map.set(pl.id, pl.name);
    }
    for (const run of runs) {
      if (run.login_id && run.login_name) map.set(run.login_id, run.login_name);
    }
    return map;
  }, [diagQuery.data?.candidates, accountsPage, runs]);

  function resolveLoginLabel(loginId: string | null | undefined): string {
    if (!loginId) return t('v1.dispatch.unassignedMachine');
    const known = loginNameById.get(loginId);
    if (known && !isBareUlid(known)) return known;
    return isBareUlid(loginId) ? t('v1.dispatch.deletedLogin') : loginId;
  }

  const task = taskDetail.data?.task ?? taskSummary;
  const agent = task?.project_id ? agentById.get(task.project_id) : undefined;

  async function runAction(): Promise<void> {
    if (!task || !pendingAction || busy) return;
    setBusy(true);
    setActionError(null);
    try {
      await post(`/api/tasks/${encodeURIComponent(task.id)}/${pendingAction}`, {});
      await invalidateDomains(client, ['tasks', 'overview', 'approvals', 'projects'], {
        taskId: task.id,
        ...(task.project_id ? { projectId: task.project_id } : {}),
      });
      await client.invalidateQueries({ queryKey: dispatchDiagnosticsQuery(task.id).queryKey });
      setPendingAction(null);
    } catch (err) {
      setActionError(messageOf(err));
    } finally {
      setBusy(false);
    }
  }

  const dialogSpec = (() => {
    if (!task || !pendingAction) return null;
    if (pendingAction === 'interrupt') {
      return {
        title: t('v1.dispatch.confirmInterruptTitle'),
        description: t('v1.dispatch.confirmInterruptDesc', { title: task.title }),
        confirmLabel: t('v1.dispatch.confirmInterruptBtn'),
        destructive: true,
      };
    }
    if (pendingAction === 'resume') {
      return {
        title: t('v1.dispatch.confirmResumeTitle'),
        description: t('v1.dispatch.confirmResumeDesc', { title: task.title }),
        confirmLabel: t('v1.dispatch.confirmResumeBtn'),
        destructive: false,
      };
    }
    if (pendingAction === 'hold') {
      return {
        title: t('v1.dispatch.confirmHoldTitle'),
        description: t('v1.dispatch.confirmHoldDesc', { title: task.title }),
        confirmLabel: t('v1.dispatch.confirmHoldBtn'),
        destructive: false,
      };
    }
    return {
      title: t('v1.dispatch.confirmAcceptTitle'),
      description: t('v1.dispatch.confirmAcceptDesc', { title: task.title }),
      confirmLabel: t('v1.dispatch.confirmAcceptBtn'),
      destructive: false,
    };
  })();

  const isRunning = task?.state === 'running';
  const canResume = task?.state === 'held' || task?.state === 'waiting_person';
  const canHold = task?.state === 'queued' || task?.state === 'waiting_timer';
  const canAccept = task?.state === 'ready' && !isTaskInReview(task) && !task.accept_blocked;
  const diag = diagQuery.data;

  return (
    <>
      <aside
        data-slot="v1-dispatch-inspector"
        aria-label={t('v1.dispatch.inspectorDiagSection')}
        style={{ width: `${width}px` }}
        className="v1-inspector-enter flex h-full min-h-0 flex-none flex-col border-l border-[var(--border-subtle)] bg-[var(--surface-subtle)]"
      >
        {/* Strictly 48px (`h-12`) Inspector Top Bar aligned pixel-for-pixel with left & center topbars */}
        <header
          data-slot="v1-inspector-topbar"
          className="flex h-12 flex-none items-center justify-between gap-2 border-b border-[var(--border-subtle)] bg-[var(--surface-subtle)] px-5"
        >
          <div className="flex min-w-0 items-center gap-2">
            {task ? <V1StatusGlyph state={task.summary?.dot ?? task.state} /> : null}
            <h2 className="min-w-0 truncate text-[13px] font-semibold tracking-[-0.01em] text-[var(--fg-primary)]" title={task?.title}>
              {task?.title ?? t('common.loading')}
            </h2>
          </div>

          <div className="flex flex-none items-center gap-0.5">
            {task ? (
              <Link
                to={`/task/${encodeURIComponent(task.id)}`}
                title={t('v1.dispatch.actionOpenFull')}
                aria-label={t('v1.dispatch.actionOpenFull')}
                className="inline-flex size-6 items-center justify-center rounded-[var(--radius-v1-xs)] text-[var(--fg-tertiary)] no-underline transition-[background-color,color] duration-[75ms] hover:bg-[var(--bg-hover)] hover:text-[var(--fg-primary)]"
              >
                <ExternalLink className="size-3.5" strokeWidth={1.65} aria-hidden="true" />
              </Link>
            ) : null}
            <V1Button
              size="icon"
              variant="ghost"
              className="size-6"
              aria-label={maximized ? t('v1.dispatch.inspectorRestore') : t('v1.dispatch.inspectorMaximize')}
              title={maximized ? t('v1.dispatch.inspectorRestore') : t('v1.dispatch.inspectorMaximize')}
              onClick={onToggleMaximize}
            >
              {maximized ? (
                <Minimize2 className="size-3.5" strokeWidth={1.65} aria-hidden="true" />
              ) : (
                <Maximize2 className="size-3.5" strokeWidth={1.65} aria-hidden="true" />
              )}
            </V1Button>
            <V1Button
              size="icon"
              variant="ghost"
              className="size-6"
              aria-label={t('v1.dispatch.inspectorClose')}
              title={t('v1.dispatch.inspectorClose')}
              onClick={onClose}
            >
              <X className="size-3.5" strokeWidth={1.65} aria-hidden="true" />
            </V1Button>
          </div>
        </header>

        {/* Independent vertical scroll body with generous 20px padding & 24px section rhythm (zero nested boxes) */}
        <div className="flex min-h-0 flex-1 flex-col gap-6 overflow-y-auto [scrollbar-gutter:stable] p-5">
          {/* Status, Agent attribution & write gates */}
          {task ? (
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div className="flex min-w-0 flex-wrap items-center gap-2 text-xs text-[var(--fg-secondary)]">
                <V1Badge tone={task.state === 'running' ? 'running' : task.state === 'done' ? 'success' : task.state === 'held' || task.state === 'ready' || task.state === 'waiting_person' ? 'waiting' : 'neutral'}>
                  {taskStateLabel(task.state, locale)}
                </V1Badge>
                {agent ? (
                  <Link
                    to={`/v1/agents/${encodeURIComponent(agent.id)}/chat`}
                    title={t('v1.dispatch.inspectorAgentLabel')}
                    className="inline-flex min-w-0 items-center gap-1.5 text-xs text-[var(--fg-secondary)] no-underline hover:text-[var(--fg-primary)]"
                  >
                    <ProjectMark name={agent.name} className="size-3.5 rounded-[3px] text-[9px]" />
                    <span className="max-w-[120px] truncate">{agent.name}</span>
                  </Link>
                ) : null}
                {task.tier ? (
                  <span className="text-[11px] text-[var(--fg-tertiary)]">
                    · {tierDisplayLabel(task.tier)}
                  </span>
                ) : null}
                {task.revision ? (
                  <span className="font-mono text-[11px] text-[var(--fg-tertiary)] tabular-nums">
                    rev {task.revision}
                  </span>
                ) : null}
              </div>

              <div className="flex flex-wrap items-center gap-1.5">
                {canAccept ? (
                  <V1Button size="xs" variant="primary" onClick={() => { setActionError(null); setPendingAction('accept'); }}>
                    <Check className="size-3" aria-hidden="true" />
                    <span>{t('v1.dispatch.actionAccept')}</span>
                  </V1Button>
                ) : null}
                {canResume ? (
                  <V1Button size="xs" variant="primary" onClick={() => { setActionError(null); setPendingAction('resume'); }}>
                    <Play className="size-3" aria-hidden="true" />
                    <span>{t('v1.dispatch.actionResume')}</span>
                  </V1Button>
                ) : null}
                {canHold ? (
                  <V1Button size="xs" variant="secondary" onClick={() => { setActionError(null); setPendingAction('hold'); }}>
                    <Pause className="size-3" aria-hidden="true" />
                    <span>{t('v1.dispatch.actionHold')}</span>
                  </V1Button>
                ) : null}
                {isRunning ? (
                  <V1Button size="xs" variant="danger" onClick={() => { setActionError(null); setPendingAction('interrupt'); }}>
                    <Square className="size-3" aria-hidden="true" />
                    <span>{t('v1.dispatch.actionInterrupt')}</span>
                  </V1Button>
                ) : null}
              </div>
            </div>
          ) : null}

          {/* 1. Live Streaming Execution Site — directly on plane, no inner rounded box */}
          <section data-slot="v1-inspector-live" className="flex flex-col gap-3 border-t border-[var(--border-subtle)] pt-5">
            <div className="flex items-center justify-between gap-2">
              <V1SectionLabel>{t('v1.dispatch.inspectorLiveSection')}</V1SectionLabel>
              <div className="flex items-center gap-1.5 font-mono text-[11px] text-[var(--fg-tertiary)] tabular-nums">
                <span>{t('v1.dispatch.liveStepsCount', { calls: site.calls })}</span>
                {site.failures > 0 ? (
                  <span className="text-[var(--state-failed)]">
                    · {t('v1.dispatch.liveFailuresCount', { failures: site.failures })}
                  </span>
                ) : null}
                {diagSummary ? <span>· {diagSummary}</span> : null}
              </div>
            </div>

            <div className="min-w-0 text-xs">
              {taskDetail.isPending && events.length === 0 ? (
                <p className="text-[var(--fg-tertiary)]">{t('v1.dispatch.inspectorLoading')}</p>
              ) : site.rows.length > 0 || site.diagnostics.length > 0 ? (
                <div className="max-h-72 overflow-y-auto [scrollbar-gutter:stable] pr-1">
                  <SiteRows site={site} id={`v1-insp:${taskId}:${latestRun?.id ?? 'none'}`} />
                </div>
              ) : (
                <p className="text-[var(--fg-tertiary)]">{t('v1.dispatch.liveNoEvents')}</p>
              )}
              {streams.status ? (
                <p className="mt-2 text-[11px] text-[var(--state-waiting)]">{streams.status}</p>
              ) : null}
            </div>
          </section>

          {/* 2. Dispatch Diagnostics — clean flat grid separated by hairlines */}
          <section className="flex flex-col gap-5 border-t border-[var(--border-subtle)] pt-5">
            <div className="flex items-center justify-between gap-2">
              <V1SectionLabel>{t('v1.dispatch.inspectorDiagSection')}</V1SectionLabel>
              {diag?.policy_source ? (
                <span className="text-[11px] text-[var(--fg-tertiary)]">
                  {t('v1.dispatch.inspectorPolicy')}:{' '}
                  {POLICY_SOURCE_KEYS[diag.policy_source]
                    ? t(POLICY_SOURCE_KEYS[diag.policy_source]!)
                    : diag.policy_source}
                </span>
              ) : null}
            </div>

            {diagQuery.isPending ? (
              <p className="text-xs text-[var(--fg-tertiary)]">{t('v1.dispatch.inspectorLoading')}</p>
            ) : diagQuery.error ? (
              <p role="alert" className="rounded-[var(--radius-v1-sm)] bg-[var(--state-failed-soft)] px-3 py-2 text-xs text-[var(--state-failed)]">
                {t('v1.dispatch.inspectorDiagError', { reason: diagQuery.error.message })}
              </p>
            ) : diag ? (
              <>
                {diag.blocked_by === 'breaker_open' || diag.blocked_by === 'breaker_half_open_busy' ? (
                  <div
                    role="status"
                    data-slot="v1-diag-breaker-alert"
                    className="flex items-start gap-2 rounded-[var(--radius-v1-sm)] border border-[var(--failed-border)] bg-[var(--state-failed-soft)] px-3 py-2 text-xs text-[var(--state-failed)]"
                  >
                    <ShieldAlert className="mt-0.5 size-3.5 flex-none" aria-hidden="true" />
                    <div className="flex min-w-0 flex-1 flex-col gap-0.5">
                      <span className="font-semibold">{t('v1.dispatch.breakerCalloutTitle')}</span>
                      <span>{t('v1.dispatch.breakerCalloutDesc')}</span>
                    </div>
                  </div>
                ) : diag.blocked_by === 'paused' || diag.blocked_by === 'project_paused' ? (
                  <div
                    role="status"
                    data-slot="v1-diag-paused-alert"
                    className="flex items-start gap-2 rounded-[var(--radius-v1-sm)] border border-[var(--waiting-border)] bg-[var(--state-waiting-soft)] px-3 py-2 text-xs text-[var(--state-waiting)]"
                  >
                    <AlertTriangle className="mt-0.5 size-3.5 flex-none" aria-hidden="true" />
                    <div className="flex min-w-0 flex-1 flex-col gap-0.5">
                      <span className="font-semibold">{t('v1.dispatch.pausedCalloutTitle')}</span>
                      <span>{t('v1.dispatch.pausedCalloutDesc')}</span>
                    </div>
                  </div>
                ) : null}

                {/* Split 2A: Next Placement Prediction vs Registered Runs — flat two-column editorial layout */}
                <div className="grid grid-cols-1 gap-5 sm:grid-cols-2">
                  <div data-slot="v1-diag-prediction" className="flex min-w-0 flex-col gap-1.5">
                    <span className="text-[11px] text-[var(--fg-tertiary)]">{t('v1.dispatch.inspectorPrediction')}</span>
                    {diag.prediction ? (
                      <div className="flex flex-col gap-1.5 text-xs">
                        <span className="truncate font-medium text-[var(--fg-primary)]">
                          {resolveLoginLabel(diag.prediction.login_id)}
                        </span>
                        <div className="flex flex-wrap items-center gap-1.5 text-[11px] text-[var(--fg-secondary)]">
                          {diag.prediction.placed_by ? (
                            <span className="rounded-[var(--radius-v1-xs)] bg-[var(--surface-muted)] px-1.5 py-0.5 font-mono text-[10px]">
                              {diag.prediction.placed_by}
                            </span>
                          ) : null}
                          {diag.prediction.affinity ? (
                            <V1Badge tone="running">{t('v1.dispatch.inspectorAffinity')}</V1Badge>
                          ) : null}
                          {diag.prediction.preference === 'matched' ? (
                            <V1Badge tone="success">{t('v1.dispatch.inspectorPreferMatch')}</V1Badge>
                          ) : diag.prediction.preference === 'fallback' ? (
                            <V1Badge tone="waiting">{t('v1.dispatch.inspectorPreferFallback')}</V1Badge>
                          ) : null}
                        </div>
                      </div>
                    ) : (
                      <div className="flex flex-col gap-1 text-xs">
                        <span className="text-[var(--fg-secondary)]">{t('v1.dispatch.inspectorNoPrediction')}</span>
                        {diag.blocked_by ? (
                          <span className="text-[11px] text-[var(--state-waiting)]">
                            {t('v1.dispatch.inspectorBlocked')}: {translateBlockedReason(diag.blocked_by, t, locale)}
                          </span>
                        ) : null}
                      </div>
                    )}
                  </div>

                  <div data-slot="v1-diag-registered" className="flex min-w-0 flex-col gap-1.5">
                    <span className="text-[11px] text-[var(--fg-tertiary)]">
                      {t('v1.dispatch.inspectorRegisteredRuns')} ({diag.registered_runs.length})
                    </span>
                    {diag.registered_runs.length === 0 ? (
                      <span className="text-xs text-[var(--fg-tertiary)]">{t('v1.dispatch.inspectorNoRuns')}</span>
                    ) : (
                      <ul className="flex flex-col gap-1.5">
                        {diag.registered_runs.slice(-4).reverse().map((run, idx) => {
                          const roundNum = diag.registered_runs.length - idx;
                          return (
                            <li key={run.id} className="flex items-center gap-1.5 text-xs">
                              <V1StatusGlyph state={run.state} className="size-3.5" />
                              <span className="font-mono text-[11px] text-[var(--fg-tertiary)] tabular-nums">
                                {t('v1.dispatch.roundBadge', { count: roundNum })}
                              </span>
                              <span className="min-w-0 flex-1 truncate text-[var(--fg-primary)]">
                                {resolveLoginLabel(run.login_id)}
                              </span>
                              {run.machine_id ? (
                                <span className="flex-none font-mono text-[10.5px] text-[var(--fg-tertiary)]">
                                  {run.machine_id}
                                </span>
                              ) : null}
                            </li>
                          );
                        })}
                      </ul>
                    )}
                  </div>
                </div>

                {/* Split 2B: Borderless Candidate Logins Scoring Table */}
                <div className="flex flex-col gap-2 border-t border-[var(--border-subtle)] pt-4">
                  <span className="text-[11px] text-[var(--fg-tertiary)]">
                    {t('v1.dispatch.inspectorCandidates')} ({diag.candidates.length})
                  </span>
                  {diag.candidates.length === 0 ? (
                    <p className="text-xs text-[var(--fg-tertiary)]">{t('v1.dispatch.inspectorNoCandidates')}</p>
                  ) : (
                    <div className="overflow-x-auto">
                      <table className="w-full border-collapse text-left text-xs">
                        <thead>
                          <tr className="border-b border-[var(--border-subtle)] text-[11px] text-[var(--fg-tertiary)]">
                            <th className="py-1.5 pr-2 font-medium">{t('v1.dispatch.inspectorColLogin')}</th>
                            <th className="px-2 py-1.5 font-medium">{t('v1.dispatch.inspectorColSlot')}</th>
                            <th className="px-2 py-1.5 font-medium">{t('v1.dispatch.inspectorColStatus')}</th>
                            <th className="px-2 py-1.5 text-right font-medium">{t('v1.dispatch.inspectorColLoad')}</th>
                            <th className="py-1.5 pl-2 text-right font-medium">{t('v1.dispatch.inspectorColQuota')}</th>
                          </tr>
                        </thead>
                        <tbody className="divide-y divide-[var(--border-subtle)]">
                          {diag.candidates.map((cand) => {
                            const slotLabel = cand.slot === 'p1'
                              ? t('v1.dispatch.slotP1')
                              : cand.slot === 'p2'
                                ? t('v1.dispatch.slotP2')
                                : cand.slot === 'off'
                                  ? t('v1.dispatch.slotOff')
                                  : '—';
                            const slotReason = t(SLOT_REASON_KEYS[cand.slot_reason]);
                            const blockedText = translateBlockedReason(cand.blocked_by, t, locale);
                            return (
                              <tr key={cand.id} className={cn(!cand.eligible && 'opacity-70')}>
                                <td className="max-w-[136px] py-2 pr-2">
                                  <div className="truncate font-medium text-[var(--fg-primary)]" title={cand.name}>
                                    {isBareUlid(cand.name) ? cand.executor : cand.name}
                                  </div>
                                  <div className="font-mono text-[10px] text-[var(--fg-tertiary)]">{cand.executor}</div>
                                </td>
                                <td className="px-2 py-2 whitespace-nowrap" title={slotReason}>
                                  <span
                                    className={cn(
                                      'inline-flex h-4 items-center rounded-[var(--radius-v1-xs)] px-1 font-mono text-[10px] font-semibold',
                                      cand.slot === 'p1'
                                        ? 'bg-[var(--cta-bg)] text-[var(--cta-fg)]'
                                        : 'bg-[var(--surface-muted)] text-[var(--fg-secondary)]',
                                    )}
                                  >
                                    {slotLabel}
                                  </span>
                                  <div className="mt-0.5 text-[10px] text-[var(--fg-faint)]">{slotReason}</div>
                                </td>
                                <td className="px-2 py-2">
                                  {cand.eligible ? (
                                    <span className="text-[11px] font-medium text-[var(--state-success)]">
                                      {t('v1.dispatch.inspectorEligible')}
                                    </span>
                                  ) : (
                                    <span className="text-[11px] text-[var(--state-waiting)]" title={blockedText ?? undefined}>
                                      {blockedText ?? t('v1.dispatch.inspectorBlockedCol')}
                                    </span>
                                  )}
                                </td>
                                <td className="px-2 py-2 text-right font-mono text-[11px] text-[var(--fg-secondary)] tabular-nums">
                                  {cand.max_runs !== null
                                    ? `${cand.active_runs_global}/${cand.max_runs}`
                                    : String(cand.active_runs_global)}
                                </td>
                                <td className="py-2 pl-2 text-right font-mono text-[11px] tabular-nums">
                                  {cand.peak_used_pct !== null ? (
                                    <span
                                      className={cn(
                                        cand.quota_band === 'near_limit'
                                          ? 'text-[var(--state-waiting)]'
                                          : 'text-[var(--fg-primary)]',
                                      )}
                                    >
                                      {Math.round(cand.peak_used_pct)}%
                                    </span>
                                  ) : (
                                    <span className="text-[var(--fg-faint)]">—</span>
                                  )}
                                </td>
                              </tr>
                            );
                          })}
                        </tbody>
                      </table>
                    </div>
                  )}
                </div>
              </>
            ) : null}
          </section>
        </div>
      </aside>

      {dialogSpec ? (
        <V1ConfirmDialog
          open={pendingAction !== null}
          title={dialogSpec.title}
          description={dialogSpec.description}
          confirmLabel={dialogSpec.confirmLabel}
          destructive={dialogSpec.destructive}
          busy={busy}
          error={actionError}
          onConfirm={runAction}
          onClose={() => { if (!busy) setPendingAction(null); }}
        />
      ) : null}
    </>
  );
}
