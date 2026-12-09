import { useQuery, useQueryClient } from '@tanstack/react-query';
import {
  Activity,
  AlertTriangle,
  Check,
  FileDiff,
  Gauge,
  Maximize2,
  Minimize2,
  Pause,
  Play,
  Send,
  ShieldAlert,
  Square,
  X,
} from 'lucide-react';
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { PageScroll } from '@/components/page-scroll';
import { Link, useSearchParams } from 'react-router';
import { runStateLabel, taskStateLabel, tierDisplayLabel } from '@shared/labels.ts';
import { canContinueTaskState, isTerminalTaskState } from '@shared/task-semantics.ts';
import { DispatchForm, QueuedInputCard } from './task-inputs';
import { taskControls, taskExecutionLabel } from './task-presentation';
import { TaskBrief } from './task-brief';
import { TaskDecisions } from './task-decisions';
import { RunDelivery } from './run-delivery';
import { TaskFeedbackPanel } from '@/components/task-feedback';
import { RunDiagnosticsButton } from '@/components/run-diagnostics';
import { RunFactsCard } from '@/components/run-facts-card';
import { Markdown } from '@/components/markdown';
import { SiteRows } from '@/components/run-site';
import { useRunStreams } from '@/hooks/use-run-streams';
import { DraftTextarea } from '@/components/draft-textarea';
import { api, messageOf, post } from '@/lib/api';
import { useI18n } from '@/lib/i18n';
import { invalidateDomains } from '@/lib/query-bus';
import { taskQuery } from '@/lib/queries';
import { diagnosticsSummary, projectSite } from '@/lib/timeline';
import type { AccountsAndMachines, Project, ReportContent, Run, Task } from '@/lib/types';
import { cn } from '@/lib/utils';
import { V1DiffPanel, type V1CheckpointCommit } from './diff/index.tsx';
import {
  formatElapsedCompact,
  isBareUlid,
  moveTabFocus,
  humanizeDisplayPath,
  V1Badge,
  V1Button,
  V1ConfirmDialog,
  V1SectionLabel,
  V1StatusGlyph,
} from './primitives.tsx';
import { dispatchDiagnosticsQuery } from './queries.ts';
import type { DispatchDiagnosticCandidate } from './types.ts';

export type WorkInspectorTab = 'live' | 'diag' | 'diff';
type InspectorAction = 'interrupt' | 'resume' | 'accept' | 'hold' | 'abandon';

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

function translateBlocked(
  code: string | null | undefined,
  t: (key: string, params?: Record<string, string | number>) => string,
  locale: string,
): string | null {
  if (!code) return null;
  if (BLOCKED_REASON_KEYS[code]) return t(BLOCKED_REASON_KEYS[code]!);
  const label = taskStateLabel(code, locale);
  return label && label !== code ? label : code;
}

function extractCheckpointCommits(runs: readonly Run[]): V1CheckpointCommit[] {
  const out: V1CheckpointCommit[] = [];
  const seen = new Set<string>();
  runs.forEach((run, index) => {
    for (const art of run.receipt?.artifacts ?? []) {
      if (art.kind === 'commit' && typeof art.ref === 'string') {
        const sha = art.ref.trim();
        if (sha && !seen.has(sha)) {
          seen.add(sha);
          out.push({ commit: sha, label: `R${index + 1}` });
        }
      }
    }
  });
  return out;
}

export function RunReports({ run, projectId }: { run: Run; projectId?: string }) {
  const { t } = useI18n();
  const [ref, setRef] = useState<string | null>(null);
  const report = useQuery({
    queryKey: ['page', 'report', run.id, ref],
    queryFn: ({ signal }) => api<ReportContent>(`/api/runs/${encodeURIComponent(run.id)}/report?ref=${encodeURIComponent(ref!)}`, { signal }),
    enabled: !!ref,
  });
  return run.report_files?.map(file => (
    <section key={file.ref} className="wide-reading min-w-0 text-xs wrap-anywhere">
      <V1Button size="xs" className="h-auto min-h-6 max-w-full whitespace-normal break-all text-start" aria-expanded={ref === file.ref} onClick={() => setRef(ref === file.ref ? null : file.ref)}>
        {t('tsk.reportArtifact.viewLabel', { name: humanizeDisplayPath(file.name) })}
      </V1Button>
      {ref === file.ref && (
        report.error ? <p role="alert">{messageOf(report.error)}</p>
          : report.isPending ? <p role="status">{t('common.loading')}</p>
          : <>
            {'complete' in report.data && !report.data.complete && <p role="status">{t('tsk.reportArtifact.truncated128k')}</p>}
            <Markdown text={report.data.text} projectId={projectId} />
          </>
      )}
    </section>
  ));
}

interface DetailProps {
  taskId: string;
  taskSummary?: Task;
  projectId?: string;
  leadId?: string | null;
  accountsPage?: AccountsAndMachines;
  agent?: Project;
  dispatch?: boolean;
  sheet?: boolean;
  width?: number;
  maximized?: boolean;
  activeTab?: WorkInspectorTab;
  onTabChange?: (tab: WorkInspectorTab) => void;
  onToggleMaximize?: () => void;
  onClose: () => void;
}

export function TaskDetailPane(props: DetailProps) {
  const { t } = useI18n();
  return (
    <DetailSurface taskId={props.taskId} sheet={props.sheet} title={t('v1.work.inspectorTabsAria')} onClose={props.onClose}>
      <Detail key={props.taskId} {...props} />
    </DetailSurface>
  );
}

export function DetailSurface({ sheet, taskId, title, onClose, children }: {
  sheet?: boolean;
  taskId?: string;
  title: string;
  onClose: () => void;
  children: ReactNode;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  useLayoutEffect(() => {
    const opener = document.activeElement;
    const el = dialog.current;
    if (el && !el.open) {
      if (typeof el.showModal === 'function') el.showModal();
      else el.setAttribute('open', '');
    }
    return () => {
      if (el?.open) el.close?.();
      const row = [...document.querySelectorAll<HTMLElement>('[data-task-open]')].find(candidate => candidate.dataset.taskOpen === taskId);
      const target = row ?? (opener instanceof HTMLElement && opener.isConnected ? opener : null);
      target?.focus({ preventScroll: true });
      row?.scrollIntoView?.({ block: 'nearest' });
    };
  }, [sheet, taskId]);
  return sheet ? (
    <dialog
      data-slot="task-detail-sheet"
      ref={dialog}
      aria-label={title}
      onCancel={event => {
        if (event.target !== event.currentTarget) return;
        event.preventDefault();
        onClose();
      }}
      className="fixed inset-0 m-0 h-dvh max-h-none w-screen max-w-none border-0 bg-[var(--surface-primary)] p-0 text-[var(--fg-primary)]"
    >
      {children}
    </dialog>
  ) : children;
}

function Detail({
  taskId, taskSummary, accountsPage, width = 480, maximized = false, activeTab: tab, agent,
  dispatch, sheet, projectId, leadId, onTabChange, onToggleMaximize, onClose,
}: DetailProps) {
  const { locale, t } = useI18n();
  const client = useQueryClient();

  const [params, setParams] = useSearchParams();
  const selectedRunId = params.get('run');
  function setSelectedRunId(runId: string | null) {
    const next = new URLSearchParams(params);
    if (runId) next.set('run', runId);
    else next.delete('run');
    setParams(next, { replace: true });
  }
  const [pendingAction, setPendingAction] = useState<InspectorAction | null>(null);
  const [actionBusy, setActionBusy] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const draftKey = `tycho.task.draft.${taskId}`;
  const [followUp, setFollowUp] = useState(() => {
    try { return localStorage.getItem(draftKey) ?? ''; } catch { return ''; }
  });
  useEffect(() => {
    try {
      if (followUp) localStorage.setItem(draftKey, followUp);
      else localStorage.removeItem(draftKey);
    } catch { /* Storage can be unavailable in private browsing. */ }
  }, [draftKey, followUp]);
  const [showFeedback, setShowFeedback] = useState(false);
  const [showFacts, setShowFacts] = useState(false);
  const [sendingFollowUp, setSendingFollowUp] = useState(false);
  const [followUpError, setFollowUpError] = useState<string | null>(null);

  const taskDetail = useQuery({
    ...taskQuery(taskId),
    enabled: Boolean(taskId),
  });

  const candidate = taskDetail.data?.task ?? taskSummary;
  const outsideScope = candidate && ((projectId !== undefined && candidate.project_id !== projectId)
    || (leadId !== undefined && (candidate.lead_id ?? null) !== leadId));
  const task = outsideScope ? undefined : candidate;
  const urlTab = params.get('tab');
  const activeTab = tab ?? (urlTab === 'diff' || urlTab === 'live' || urlTab === 'diag' ? urlTab : null) ?? (dispatch && task?.state === 'queued' ? 'diag' : 'live');
  const selectTab = onTabChange ?? ((value: WorkInspectorTab) => {
    const next = new URLSearchParams(params);
    next.set('tab', value);
    setParams(next, { replace: true });
  });

  const diagQuery = useQuery({
    ...dispatchDiagnosticsQuery(taskId),
    enabled: !!task && activeTab === 'diag',
    retry: false,
  });

  const runs = outsideScope ? [] : taskDetail.data?.runs ?? (taskSummary?.latest_run ? [taskSummary.latest_run] : []);
  const activeRun = useMemo(() => {
    if (selectedRunId) return runs.find(run => run.id === selectedRunId)
      ?? (/^[1-9]\d*$/.test(selectedRunId) ? runs[Number(selectedRunId) - 1] : null) ?? null;
    return runs.at(-1) ?? null;
  }, [runs, selectedRunId]);

  const [stepDisclosure, setStepDisclosure] = useState<{ run: string; open: boolean } | null>(null);
  const stepsOpen = !!activeRun && (stepDisclosure?.run === activeRun.id ? stepDisclosure.open : activeRun.state !== 'ended');
  const readSteps = !!activeRun && (activeTab === 'diff' || (activeTab === 'live' && stepsOpen));
  const streams = useRunStreams(readSteps ? runs : undefined, readSteps ? activeRun.id : null);
  const events = readSteps ? streams.events(activeRun.id) : [];
  const streamProblem = readSteps ? streams.history(activeRun.id) || streams.status : null;
  const site = useMemo(() => projectSite(events, activeRun?.state === 'ended'), [events, activeRun?.state]);
  const [quote, setQuote] = useState('');
  const diagSummary = useMemo(() => diagnosticsSummary(site.diagnostics), [site.diagnostics]);
  const checkpointCommits = useMemo(() => extractCheckpointCommits(runs), [runs]);

  const loginNameById = useMemo(() => {
    const map = new Map<string, string>();
    for (const c of diagQuery.data?.candidates ?? []) map.set(c.id, c.name);
    for (const acc of accountsPage?.accounts ?? []) map.set(acc.id, acc.name);
    for (const m of accountsPage?.machines ?? []) {
      for (const login of m.logins ?? []) {
        if (login.id) map.set(login.id, login.display_name || login.account_label || `${m.id} / ${login.executor}`);
      }
    }
    for (const pl of accountsPage?.pool_logins ?? []) map.set(pl.id, pl.name);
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

  async function runAction(): Promise<void> {
    if (!task || !pendingAction || actionBusy) return;
    setActionBusy(true);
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
      setActionBusy(false);
    }
  }

  async function submitFollowUp(): Promise<void> {
    const text = followUp.trim();
    if (!task || !text || sendingFollowUp) return;
    setSendingFollowUp(true);
    setFollowUpError(null);
    try {
      if (canContinueTaskState(task.state)) {
        await post(`/api/tasks/${encodeURIComponent(task.id)}/continue`, { note: text });
      } else {
        await post(`/api/tasks/${encodeURIComponent(task.id)}/inputs`, { text });
      }
      setFollowUp('');
      await invalidateDomains(client, ['tasks', 'overview'], { taskId: task.id });
      await client.invalidateQueries({ queryKey: dispatchDiagnosticsQuery(task.id).queryKey });
    } catch (err) {
      setFollowUpError(messageOf(err));
    } finally {
      setSendingFollowUp(false);
    }
  }

  const dialogSpec = (() => {
    if (!task || !pendingAction) return null;
    if (pendingAction === 'abandon') return {
      title: t('tsk.actions.abandonTask'), description: t('tsk.actions.abandonConfirm'),
      confirmLabel: t('tsk.actions.abandonBtn'), destructive: true,
    };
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

  const { isRunning, canHold, canResume, canAccept, canAbandon } = taskControls(task);
  const diag = diagQuery.data;

  if (outsideScope || (taskDetail.error && !task)) return (
    <aside aria-label={t('v1.work.inspectorTabsAria')} className="flex min-w-0 flex-col items-start gap-3 p-4">
      <p role="alert">{outsideScope ? t('v1.w2.taskOutsideScope') : messageOf(taskDetail.error)}</p>
      <V1Button onClick={onClose}>{t('common.close')}</V1Button>
    </aside>
  );

  return (
    <>
      <aside
        data-slot={dispatch ? "v1-dispatch-inspector" : "v1-work-inspector"}
        aria-label={t(dispatch ? 'v1.dispatch.inspectorDiagSection' : 'v1.work.inspectorTabsAria')}
        style={{ width: sheet ? '100%' : `${width}px` }}
        className="v1-inspector-enter @container/inspector flex h-full min-h-0 min-w-0 flex-none flex-col border-l border-[var(--border-subtle)] bg-[var(--surface-subtle)]"
      >
        {/* Top 40px Inspector Header aligned with Work secondary bar */}
        <header data-slot="v1-inspector-topbar" className="flex h-12 flex-none items-center justify-between gap-2 border-b border-[var(--border-subtle)] px-4">
          <div className="flex min-w-0 items-center gap-2">
            {task ? <V1StatusGlyph state={task.summary?.dot ?? task.state} /> : null}
            <h2 className="min-w-0 truncate text-xs font-semibold text-[var(--fg-primary)]" title={task?.title}>
              {task?.title ?? t('common.loading')}
            </h2>
          </div>

          <div className="flex flex-none items-center gap-0.5">
            {agent && <Link to={`/agents/${encodeURIComponent(agent.id)}/chat`} className="max-w-24 truncate text-xs">{agent.name}</Link>}
            {onToggleMaximize && !sheet && <V1Button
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
            </V1Button>}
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
        {activeRun && task && (
          <p data-slot="v1-run-identity" className="flex-none break-words border-b border-[var(--border-subtle)] px-4 py-1.5 text-xs tabular-nums text-[var(--fg-secondary)]">
            {[taskExecutionLabel(task, activeRun), activeRun.state === 'ended' && !activeRun.ended_at ? null :
              formatElapsedCompact(activeRun.started_at ?? activeRun.created_at, activeRun.ended_at), runStateLabel(activeRun.state, locale)].filter(Boolean).join(' · ')}
          </p>
        )}

        {/* Tabs + Run switcher + Write Actions */}
        <div className="flex flex-none flex-wrap items-center justify-between gap-2 border-b border-[var(--border-subtle)] bg-[var(--surface-primary)] px-4 py-1.5">
          <div
            role="tablist" onKeyDown={moveTabFocus}
            aria-label={t('v1.work.inspectorTabsAria')}
            className="inline-flex items-center rounded-[var(--radius-v1-sm)] bg-[var(--surface-muted)] p-0.5"
          >
            {([
              { id: 'live' as const, label: t('v1.work.inspectorTabLive'), icon: Activity },
              { id: 'diag' as const, label: t('v1.work.inspectorTabDiag'), icon: Gauge },
              { id: 'diff' as const, label: t('v1.work.inspectorTabDiff'), icon: FileDiff },
            ]).map(({ id, label, icon: Icon }) => (
              <button
                key={id}
                type="button"
                role="tab"
                aria-selected={activeTab === id}
                tabIndex={activeTab === id ? 0 : -1}
                onClick={() => selectTab(id)}
                className={cn(
                  'inline-flex h-6 cursor-pointer items-center gap-1 rounded-[var(--radius-v1-xs)] px-2 text-xs font-medium transition-[background-color,color] duration-[75ms]',
                  activeTab === id
                    ? 'bg-[var(--surface-primary)] text-[var(--fg-primary)]'
                    : 'text-[var(--fg-secondary)] hover:text-[var(--fg-primary)]',
                )}
              >
                <Icon className="size-3" strokeWidth={1.65} aria-hidden="true" />
                <span>{label}</span>
              </button>
            ))}
          </div>

          <div className="flex min-w-0 max-w-full flex-wrap items-center gap-1.5">
            {runs.length > 1 ? (
              <select
                aria-label={t('v1.work.inspectorRunSelect')}
                value={activeRun?.id ?? ''}
                onChange={(event) => setSelectedRunId(event.target.value || null)}
                className="h-6 min-w-0 max-w-full rounded-[var(--radius-v1-xs)] border border-[var(--border-input)] bg-[var(--surface-subtle)] px-1.5 font-mono text-[11px] text-[var(--fg-primary)]"
              >
                {runs.map((run, idx) => (
                  <option key={run.id} value={run.id}>
                    {t('v1.dispatch.roundBadge', { count: idx + 1 })} · {run.executor ?? 'run'}
                  </option>
                ))}
              </select>
            ) : null}

            {canAbandon && <V1Button size="xs" variant="ghost" onClick={() => { setActionError(null); setPendingAction('abandon'); }}>{t('tsk.actions.abandonTask')}</V1Button>}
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

        {taskDetail.error && <p role="alert" className="p-3 text-xs">{taskDetail.data ? t('v1.w2.stale', { reason: messageOf(taskDetail.error) }) : messageOf(taskDetail.error)}</p>}
        {selectedRunId && !activeRun && taskDetail.isSuccess && <p role="alert" className="p-3 text-xs">{t('v1.w2.missingRun')}</p>}
        {/* Tab Body */}
        {activeTab === 'diff' ? (
          <V1DiffPanel
            taskId={taskId}
            taskState={task?.state ?? 'done'}
            taskRevision={task?.revision ?? null}
            selectedRunId={activeRun?.id ?? null}
            fallbackChanges={site.changes}
            checkpointCommits={checkpointCommits}
            defaultMode={width >= 760 || maximized ? 'split' : 'unified'}
            defaultTreeOpen={width >= 560 || maximized}
          />
        ) : activeTab === 'diag' ? (
          <div className="flex min-h-0 flex-1 flex-col gap-5 overflow-y-auto [scrollbar-gutter:stable] p-5">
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
                    data-slot="v1-work-diag-breaker-alert"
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
                    data-slot="v1-work-diag-paused-alert"
                    className="flex items-start gap-2 rounded-[var(--radius-v1-sm)] border border-[var(--waiting-border)] bg-[var(--state-waiting-soft)] px-3 py-2 text-xs text-[var(--state-waiting)]"
                  >
                    <AlertTriangle className="mt-0.5 size-3.5 flex-none" aria-hidden="true" />
                    <div className="flex min-w-0 flex-1 flex-col gap-0.5">
                      <span className="font-semibold">{t('v1.dispatch.pausedCalloutTitle')}</span>
                      <span>{t('v1.dispatch.pausedCalloutDesc')}</span>
                    </div>
                  </div>
                ) : null}

                <div className="flex items-center justify-between gap-2 text-xs">
                  <V1SectionLabel>{t('v1.dispatch.inspectorDiagSection')}</V1SectionLabel>
                  {diag.policy_source ? (
                    <span className="text-[11px] text-[var(--fg-tertiary)]">
                      {t('v1.dispatch.inspectorPolicy')}:{' '}
                      {POLICY_SOURCE_KEYS[diag.policy_source] ? t(POLICY_SOURCE_KEYS[diag.policy_source]!) : diag.policy_source}
                    </span>
                  ) : null}
                </div>

                <div className="grid grid-cols-1 gap-4 @min-[540px]/inspector:grid-cols-2">
                  <div className="flex min-w-0 flex-col gap-1">
                    <span className="text-[11px] text-[var(--fg-tertiary)]">{t('v1.dispatch.inspectorPrediction')}</span>
                    {diag.prediction ? (
                      <>
                        <span className="truncate text-xs font-medium text-[var(--fg-primary)]">
                          {resolveLoginLabel(diag.prediction.login_id)}
                        </span>
                        <div className="flex flex-wrap gap-1">
                          {diag.prediction.affinity ? (
                            <V1Badge tone="running">{t('v1.dispatch.inspectorAffinity')}</V1Badge>
                          ) : null}
                          {diag.prediction.preference === 'matched' ? (
                            <V1Badge tone="success">{t('v1.dispatch.inspectorPreferMatch')}</V1Badge>
                          ) : diag.prediction.preference === 'fallback' ? (
                            <V1Badge tone="waiting">{t('v1.dispatch.inspectorPreferFallback')}</V1Badge>
                          ) : null}
                        </div>
                      </>
                    ) : (
                      <div className="flex flex-col gap-0.5 text-xs">
                        <span className="text-[var(--fg-secondary)]">{t('v1.dispatch.inspectorNoPrediction')}</span>
                        {diag.blocked_by ? (
                          <span className="text-[11px] text-[var(--state-waiting)]">
                            {translateBlocked(diag.blocked_by, t, locale)}
                          </span>
                        ) : null}
                      </div>
                    )}
                  </div>

                  <div className="flex min-w-0 flex-col gap-1">
                    <span className="text-[11px] text-[var(--fg-tertiary)]">
                      {t('v1.dispatch.inspectorRegisteredRuns')} ({diag.registered_runs.length})
                    </span>
                    {diag.registered_runs.length === 0 ? (
                      <span className="text-xs text-[var(--fg-tertiary)]">{t('v1.dispatch.inspectorNoRuns')}</span>
                    ) : (
                      <ul className="flex flex-col gap-1">
                        {diag.registered_runs.slice(-4).reverse().map((run, idx) => (
                          <li key={run.id} className="flex items-center gap-1.5 text-xs">
                            <V1StatusGlyph state={run.state} className="size-3.5" />
                            <span className="font-mono text-[11px] text-[var(--fg-tertiary)] tabular-nums">
                              {t('v1.dispatch.roundBadge', { count: diag.registered_runs.length - idx })}
                            </span>
                            <span className="min-w-0 flex-1 truncate text-[var(--fg-primary)]">
                              {resolveLoginLabel(run.login_id)}
                            </span>
                          </li>
                        ))}
                      </ul>
                    )}
                  </div>
                </div>

                <div className="border-t border-[var(--border-subtle)] pt-4">
                  <span className="mb-2 block text-[11px] text-[var(--fg-tertiary)]">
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
                            <th className="py-1.5 pl-2 text-right font-medium">{t('v1.dispatch.inspectorColQuota')}</th>
                          </tr>
                        </thead>
                        <tbody className="divide-y divide-[var(--border-subtle)]">
                          {diag.candidates.map((cand) => (
                            <tr key={cand.id}>
                              <td className="max-w-[140px] py-2 pr-2">
                                <div className="truncate font-medium text-[var(--fg-primary)]">
                                  {isBareUlid(cand.name) ? cand.executor : cand.name}
                                </div>
                                <div className="font-mono text-[10px] text-[var(--fg-tertiary)]">{cand.executor}</div>
                              </td>
                              <td className="px-2 py-2 whitespace-nowrap">
                                <span className="inline-flex h-4 items-center rounded-[var(--radius-v1-xs)] bg-[var(--surface-muted)] px-1 font-mono text-[10px] font-semibold text-[var(--fg-primary)]">
                                  {cand.slot ? cand.slot.toUpperCase() : '—'}
                                </span>
                                <div className="mt-0.5 text-[10px] text-[var(--fg-faint)]">
                                  {t(SLOT_REASON_KEYS[cand.slot_reason])}
                                </div>
                              </td>
                              <td className="px-2 py-2">
                                {cand.eligible ? (
                                  <span className="text-[11px] font-medium text-[var(--state-success)]">
                                    {t('v1.dispatch.inspectorEligible')}
                                  </span>
                                ) : (
                                  <span className="text-[11px] text-[var(--state-waiting)]">
                                    {translateBlocked(cand.blocked_by, t, locale) ?? t('v1.dispatch.inspectorBlockedCol')}
                                  </span>
                                )}
                              </td>
                              <td className="py-2 pl-2 text-right font-mono text-[11px] text-[var(--fg-secondary)] tabular-nums">
                                {cand.peak_used_pct !== null ? `${Math.round(cand.peak_used_pct)}%` : '—'}
                              </td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  )}
                </div>
              </>
            ) : null}
          </div>
        ) : (
          /* Live Stream Tab */
          <div className="flex min-h-0 flex-1 flex-col overflow-clip">
            <PageScroll resetKey={activeRun?.id ?? taskId} follow={!!activeRun} opens={activeRun?.state === 'ended' ? 'head' : 'latest'}
              output={events.length} className="[scrollbar-gutter:stable]" contentClassName="flex flex-col gap-5 p-5">
              {task ? (
                <div className="flex flex-wrap items-center gap-2 text-xs text-[var(--fg-secondary)]">
                  <V1Badge tone={task.state === 'running' ? 'running' : task.state === 'done' ? 'success' : task.state === 'held' || task.state === 'ready' || task.state === 'waiting_person' ? 'waiting' : 'neutral'}>
                    {taskStateLabel(task.state, locale)}
                  </V1Badge>
                  {task.tier ? <span>· {tierDisplayLabel(task.tier)}</span> : null}
                  {task.revision ? (
                    <span className="font-mono text-[11px] text-[var(--fg-tertiary)] tabular-nums">
                      rev {task.revision}
                    </span>
                  ) : null}
                  {activeRun?.executor ? (
                    <span className="font-mono text-[11px] text-[var(--fg-tertiary)]">
                      · {activeRun.executor}
                    </span>
                  ) : null}
                </div>
              ) : null}

              {task && <TaskBrief task={task} run={activeRun} round={activeRun ? runs.indexOf(activeRun) + 1 : 0} />}
              {taskDetail.data && <TaskDecisions taskState={taskDetail.data.task.state} decisions={taskDetail.data.approvals} />}
              {taskDetail.data && !isTerminalTaskState(taskDetail.data.task.state) &&
                <details className="text-xs">
                  <summary className="cursor-pointer">{t('tsk.dispatch.title')}</summary>
                  <DispatchForm key={taskDetail.data.task.revision} task={taskDetail.data.task}
                    systemTask={Boolean(task?.review_of_json || task?.landing_json || taskDetail.data.review?.of)} />
                </details>}
              {taskDetail.data?.inputs?.map(input => input.state === 'queued'
                ? <QueuedInputCard key={input.id} input={input} taskId={taskId} />
                : <div key={input.id} className="text-xs">
                  <p className="whitespace-pre-wrap">{input.text}</p>
                  <span>{input.state === 'void' ? t('tsk.input.void') : input.run_id && runs.some(run => run.id === input.run_id && run.state !== 'unknown' && run.exit_kind !== 'lost' && run.exit_kind !== 'quota')
                    ? t('tsk.input.boundToRound', { round: runs.findIndex(run => run.id === input.run_id) + 1 })
                    : t('tsk.input.unconfirmed')}</span>
                </div>)}

              {activeRun?.receipt?.summary ? (
                <section className="flex flex-col gap-1.5 border-t border-[var(--border-subtle)] pt-4">
                  <V1SectionLabel>{t('v1.work.inspectorReceiptTitle')}</V1SectionLabel>
                  <div className="wide-reading min-w-0 text-xs leading-relaxed text-[var(--fg-primary)]">
                    <Markdown text={activeRun.receipt.summary} projectId={task?.project_id ?? undefined} />
                  </div>
                </section>
              ) : null}

              {activeRun?.state === 'ended' && taskDetail.data && <RunDelivery key={activeRun.id} data={taskDetail.data} run={activeRun} />}
              {activeRun && <div onPointerUp={() => setQuote(window.getSelection()?.toString().trim() ?? '')} onKeyUp={() => setQuote(window.getSelection()?.toString().trim() ?? '')}>
                <RunReports key={activeRun.id} run={activeRun} projectId={task?.project_id ?? undefined} />
              </div>}
              {activeRun && <div className="flex flex-wrap items-center gap-2">
                <RunDiagnosticsButton key={activeRun.id} runId={activeRun.id} round={runs.indexOf(activeRun) + 1} />
                <V1Button size="xs" aria-expanded={showFacts} onClick={() => setShowFacts(!showFacts)}>{t('tsk.facts.title')}</V1Button>
                <V1Button size="xs" aria-expanded={showFeedback} onClick={() => setShowFeedback(!showFeedback)}>{t('tsk.feedback.sectionLabel')}</V1Button>
              </div>}
              {activeRun?.resume_command && task?.resumable && !isRunning && task.state !== 'stopping' && runs.at(-1)?.id === activeRun.id &&
                accountsPage?.machines.some(machine => (machine.id === activeRun.machine_id || machine.id === activeRun.host) && machine.node.connected) &&
                <details className="text-xs"><summary>{t('tsk.details.roundSession', { round: runs.indexOf(activeRun) + 1 })}</summary>
                  <p className="break-all">{t('tsk.details.resumeCmdHint', { cmd: activeRun.resume_command })}</p>
                </details>}
              {showFacts && <RunFactsCard taskId={taskId} runs={runs} />}
              {showFeedback && activeRun && <TaskFeedbackPanel key={activeRun.id} taskId={taskId} runs={runs} selectedRun={activeRun.id} />}
              {activeRun && <section className="flex flex-col gap-2.5 border-t border-[var(--border-subtle)] pt-4">
                <button type="button" aria-expanded={stepsOpen} onClick={() => setStepDisclosure({ run: activeRun.id, open: !stepsOpen })} className="inline-flex cursor-pointer items-center justify-between gap-2 text-left">
                  <V1SectionLabel>{t('v1.dispatch.inspectorLiveSection')}</V1SectionLabel>
                  {stepsOpen && <span className="flex items-center gap-1.5 font-mono text-[11px] text-[var(--fg-tertiary)] tabular-nums">
                    <span>{t('v1.dispatch.liveStepsCount', { calls: site.calls })}</span>
                    {site.failures > 0 ? (
                      <span className="text-[var(--state-failed)]">
                        · {t('v1.dispatch.liveFailuresCount', { failures: site.failures })}
                      </span>
                    ) : null}
                    {diagSummary ? <span>· {diagSummary}</span> : null}
                  </span>}
                  <span aria-hidden="true">{stepsOpen ? '▾' : '▸'}</span>
                </button>

                {stepsOpen && streamProblem && <p role="alert" className="text-xs">{streamProblem}</p>}
                {!stepsOpen || (streamProblem && !events.length) ? null : !streams.loaded(activeRun.id) && events.length === 0 ? (
                  <p className="text-xs text-[var(--fg-tertiary)]">{t('v1.dispatch.inspectorLoading')}</p>
                ) : site.rows.length > 0 || site.diagnostics.length > 0 ? (
                  <div className="min-w-0 text-xs" onPointerUp={() => setQuote(window.getSelection()?.toString().trim() ?? '')} onKeyUp={() => setQuote(window.getSelection()?.toString().trim() ?? '')}>
                    <SiteRows site={site} id={`v1-work-insp:${taskId}:${activeRun?.id ?? 'none'}`} />
                  </div>
                ) : (
                  <p className="text-xs text-[var(--fg-tertiary)]">{t('v1.dispatch.liveNoEvents')}</p>
                )}
              </section>}
            </PageScroll>

            {/* Follow-up / rework note footer */}
            {task ? (
              <form
                onSubmit={(event) => {
                  event.preventDefault();
                  void submitFollowUp();
                }}
                className="flex flex-none flex-col gap-1.5 border-t border-[var(--border-subtle)] bg-[var(--surface-primary)] p-3"
              >
                {quote && <V1Button size="xs" type="button" onClick={() => { setFollowUp(prev => [prev, quote].filter(Boolean).join('\n')); setQuote(''); }}>{t('v1.w2.quote')}</V1Button>}
                {followUpError ? (
                  <p role="alert" className="text-[11px] text-[var(--state-failed)]">{followUpError}</p>
                ) : null}
                <div className="flex items-center gap-1.5">
                  <DraftTextarea
                    value={followUp}
                    disabled={sendingFollowUp}
                    onChange={(event) => setFollowUp(event.target.value)}
                    placeholder={t('v1.work.inspectorFollowUpPlaceholder')}
                    aria-label={t('v1.work.inspectorFollowUpPlaceholder')}
                    className="min-h-8 flex-1 rounded-[var(--radius-v1-sm)] border border-[var(--border-input)] bg-[var(--surface-subtle)] px-2.5 py-1 text-xs leading-5 text-[var(--fg-primary)] placeholder:text-[var(--fg-tertiary)]"
                  />
                  <V1Button size="xs" variant="primary" type="submit" disabled={!followUp.trim() || sendingFollowUp}>
                    <Send className="size-3" aria-hidden="true" />
                    <span>{canContinueTaskState(task.state) ? t('tsk.brief.continue') : t('v1.work.inspectorFollowUpSend')}</span>
                  </V1Button>
                </div>
              </form>
            ) : null}
          </div>
        )}
      </aside>

      {dialogSpec ? (
        <V1ConfirmDialog
          open={pendingAction !== null}
          title={dialogSpec.title}
          description={dialogSpec.description}
          confirmLabel={dialogSpec.confirmLabel}
          destructive={dialogSpec.destructive}
          busy={actionBusy}
          error={actionError}
          onConfirm={runAction}
          onClose={() => { if (!actionBusy) setPendingAction(null); }}
        />
      ) : null}
    </>
  );
}
