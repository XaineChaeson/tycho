// Right Inspector Pane for Global Dispatch Command Center.
// Renders live streaming tool calls (`useRunStreams`), real `GET /api/tasks/:id/dispatch-diagnostics`
// (strictly separating Prediction vs Registered Runs vs Candidate Logins), and native `<dialog>` write gates.
import { useQuery, useQueryClient } from '@tanstack/react-query';
import {
  Check,
  ExternalLink,
  Maximize2,
  Minimize2,
  Pause,
  Play,
  Square,
  X,
} from 'lucide-react';
import { useMemo, useState } from 'react';
import { Link } from 'react-router';
import { taskStateLabel, tierDisplayLabel } from '@shared/labels.ts';
import { isTaskInReview } from '@shared/task-semantics.ts';
import { SiteRows } from '@/components/run-site';
import { useRunStreams } from '@/hooks/use-run-streams';
import { messageOf, post } from '@/lib/api';
import { useI18n } from '@/lib/i18n';
import { invalidateDomains } from '@/lib/query-bus';
import { taskQuery } from '@/lib/queries';
import { diagnosticsSummary, projectSite } from '@/lib/timeline';
import type { AccountsAndMachines, Task } from '@/lib/types';
import { cn } from '@/lib/utils';
import {
  isBareUlid,
  V1Badge,
  V1Button,
  V1ConfirmDialog,
  V1Empty,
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
  accountsPage,
  width,
  maximized,
  onToggleMaximize,
  onClose,
}: {
  taskId: string | null;
  taskSummary: Task | undefined;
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
    ...taskQuery(taskId ?? ''),
    enabled: Boolean(taskId),
  });

  const diagQuery = useQuery({
    ...dispatchDiagnosticsQuery(taskId ?? ''),
    enabled: Boolean(taskId),
    retry: false,
  });

  const runs = taskDetail.data?.runs ?? (taskSummary?.latest_run ? [taskSummary.latest_run] : []);
  const latestRun = runs.at(-1) ?? null;
  const streams = useRunStreams(taskId ? runs : undefined, latestRun?.id ?? null);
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

  async function runAction(): Promise<void> {
    if (!task || !pendingAction || busy) return;
    setBusy(true);
    setActionError(null);
    try {
      await post(`/api/tasks/${encodeURIComponent(task.id)}/${pendingAction}`, {});
      await invalidateDomains(client, ['tasks', 'overview', 'approvals', 'allPage'], { taskId: task.id });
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

  if (!taskId) {
    return (
      <aside
        data-slot="v1-dispatch-inspector"
        style={{ width: `${width}px` }}
        className="hidden h-full flex-none flex-col border-l border-[var(--border-subtle)] bg-[var(--surface-subtle)] wide:flex"
      >
        <V1Empty
          title={t('v1.dispatch.inspectorEmptyTitle')}
          description={t('v1.dispatch.inspectorEmptyDesc')}
          className="my-auto"
        />
      </aside>
    );
  }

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
        className="flex h-full min-h-0 flex-none flex-col border-l border-[var(--border-subtle)] bg-[var(--surface-subtle)]"
      >
        {/* Inspector header */}
        <div className="flex h-11 flex-none items-center justify-between gap-2 border-b border-[var(--border-subtle)] px-3.5">
          <div className="flex min-w-0 items-center gap-2">
            {task ? <V1StatusGlyph state={task.summary?.dot ?? task.state} /> : null}
            <h2 className="min-w-0 truncate text-xs font-semibold text-[var(--fg-primary)]" title={task?.title}>
              {task?.title ?? t('common.loading')}
            </h2>
          </div>

          <div className="flex flex-none items-center gap-0.5">
            {task ? (
              <Link
                to={`/task/${encodeURIComponent(task.id)}`}
                title={t('v1.dispatch.actionOpenFull')}
                aria-label={t('v1.dispatch.actionOpenFull')}
                className="inline-flex size-6 items-center justify-center rounded-[var(--radius-v1-xs)] text-[var(--fg-tertiary)] no-underline hover:bg-[var(--bg-hover)] hover:text-[var(--fg-primary)]"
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
        </div>

        {/* Action & summary strip */}
        {task ? (
          <div className="flex flex-none flex-wrap items-center justify-between gap-2 border-b border-[var(--border-subtle)] px-3.5 py-2">
            <div className="flex flex-wrap items-center gap-1.5 text-[11px] text-[var(--fg-secondary)]">
              <V1Badge tone={task.state === 'running' ? 'running' : task.state === 'done' ? 'success' : task.state === 'held' || task.state === 'ready' || task.state === 'waiting_person' ? 'waiting' : 'neutral'}>
                {taskStateLabel(task.state, locale)}
              </V1Badge>
              {task.tier ? (
                <span className="rounded-[var(--radius-v1-xs)] border border-[var(--border-subtle)] px-1.5 py-0.5 text-[11px]">
                  {tierDisplayLabel(task.tier)}
                </span>
              ) : null}
              {task.revision ? (
                <span className="font-mono text-[11px] text-[var(--fg-tertiary)] tabular-nums">rev {task.revision}</span>
              ) : null}
            </div>

            <div className="flex flex-wrap items-center gap-1">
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

        {/* Independent vertical scroll body */}
        <div className="flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto [scrollbar-gutter:stable] p-3.5">
          {/* 1. Live Streaming Execution Site */}
          <section className="flex flex-col gap-2">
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

            <div className="rounded-[var(--radius-v1-md)] border border-[var(--border-subtle)] bg-[var(--surface-primary)] p-2.5 text-xs">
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
                <p className="mt-1.5 text-[11px] text-[var(--state-waiting)]">{streams.status}</p>
              ) : null}
            </div>
          </section>

          {/* 2. Dispatch Diagnostics (GET /api/tasks/:id/dispatch-diagnostics) */}
          <section className="flex flex-col gap-2.5">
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
              <p role="alert" className="rounded-[var(--radius-v1-sm)] bg-[var(--state-failed-soft)] px-2.5 py-2 text-xs text-[var(--state-failed)]">
                {t('v1.dispatch.inspectorDiagError', { reason: diagQuery.error.message })}
              </p>
            ) : diag ? (
              <>
                {/* Split 2A: Next Placement Prediction vs Registered Runs (explicitly separated) */}
                <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                  {/* Prediction card */}
                  <div
                    data-slot="v1-diag-prediction"
                    className="flex flex-col gap-1.5 rounded-[var(--radius-v1-md)] border border-[var(--border-subtle)] bg-[var(--surface-primary)] p-2.5"
                  >
                    <V1SectionLabel>{t('v1.dispatch.inspectorPrediction')}</V1SectionLabel>
                    {diag.prediction ? (
                      <div className="flex flex-col gap-1 text-xs">
                        <span className="truncate font-medium text-[var(--fg-primary)]">
                          {resolveLoginLabel(diag.prediction.login_id)}
                        </span>
                        <div className="flex flex-wrap items-center gap-1 text-[11px] text-[var(--fg-secondary)]">
                          {diag.prediction.placed_by ? (
                            <span className="rounded-[var(--radius-v1-xs)] bg-[var(--surface-muted)] px-1 font-mono text-[10px]">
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

                  {/* Registered Runs card */}
                  <div
                    data-slot="v1-diag-registered"
                    className="flex flex-col gap-1.5 rounded-[var(--radius-v1-md)] border border-[var(--border-subtle)] bg-[var(--surface-primary)] p-2.5"
                  >
                    <V1SectionLabel>
                      {t('v1.dispatch.inspectorRegisteredRuns')} ({diag.registered_runs.length})
                    </V1SectionLabel>
                    {diag.registered_runs.length === 0 ? (
                      <span className="text-xs text-[var(--fg-tertiary)]">{t('v1.dispatch.inspectorNoRuns')}</span>
                    ) : (
                      <ul className="flex flex-col gap-1">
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
                                <span className="flex-none font-mono text-[10px] text-[var(--fg-tertiary)]">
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

                {/* Split 2B: Candidate Logins Scoring Table */}
                <div className="flex flex-col gap-1.5">
                  <V1SectionLabel>
                    {t('v1.dispatch.inspectorCandidates')} ({diag.candidates.length})
                  </V1SectionLabel>
                  {diag.candidates.length === 0 ? (
                    <p className="text-xs text-[var(--fg-tertiary)]">{t('v1.dispatch.inspectorNoCandidates')}</p>
                  ) : (
                    <div className="overflow-x-auto rounded-[var(--radius-v1-md)] border border-[var(--border-subtle)] bg-[var(--surface-primary)]">
                      <table className="w-full border-collapse text-left text-xs">
                        <thead>
                          <tr className="border-b border-[var(--border-subtle)] text-[11px] text-[var(--fg-tertiary)]">
                            <th className="px-2.5 py-1.5 font-medium">{t('v1.dispatch.inspectorColLogin')}</th>
                            <th className="px-2 py-1.5 font-medium">{t('v1.dispatch.inspectorColSlot')}</th>
                            <th className="px-2 py-1.5 font-medium">{t('v1.dispatch.inspectorColStatus')}</th>
                            <th className="px-2 py-1.5 text-right font-medium">{t('v1.dispatch.inspectorColLoad')}</th>
                            <th className="px-2.5 py-1.5 text-right font-medium">{t('v1.dispatch.inspectorColQuota')}</th>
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
                                <td className="max-w-[130px] px-2.5 py-1.5">
                                  <div className="truncate font-medium text-[var(--fg-primary)]" title={cand.name}>
                                    {isBareUlid(cand.name) ? cand.executor : cand.name}
                                  </div>
                                  <div className="font-mono text-[10px] text-[var(--fg-tertiary)]">{cand.executor}</div>
                                </td>
                                <td className="px-2 py-1.5 whitespace-nowrap" title={slotReason}>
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
                                  <div className="text-[10px] text-[var(--fg-faint)]">{slotReason}</div>
                                </td>
                                <td className="px-2 py-1.5">
                                  {cand.eligible ? (
                                    <V1Badge tone="success">{t('v1.dispatch.inspectorEligible')}</V1Badge>
                                  ) : (
                                    <span className="text-[11px] text-[var(--state-waiting)]" title={blockedText ?? undefined}>
                                      {blockedText ?? t('v1.dispatch.inspectorBlockedCol')}
                                    </span>
                                  )}
                                </td>
                                <td className="px-2 py-1.5 text-right font-mono text-[11px] text-[var(--fg-secondary)] tabular-nums">
                                  {cand.max_runs !== null
                                    ? `${cand.active_runs_global}/${cand.max_runs}`
                                    : String(cand.active_runs_global)}
                                </td>
                                <td className="px-2.5 py-1.5 text-right font-mono text-[11px] tabular-nums">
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
