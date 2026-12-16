import type { RouterModel } from '@shared/router-model';
import { ChatChoice } from './chat/chat-choice';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { ChevronRight, Send } from 'lucide-react';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { PageScroll } from '@/components/page-scroll';
import { useSearchParams } from 'react-router';
import { canContinueTaskState, isTerminalTaskState, taskRecencyMs } from '@shared/task-semantics.ts';
import { DispatchForm } from './task-inputs';
import { TaskBrief } from './task-brief';
import { TaskDecisions } from './task-decisions';
import { RunDelivery } from './run-delivery';
import { TaskFeedbackPanel } from '@/components/task-feedback';
import { RunDiagnosticsButton } from '@/components/run-diagnostics';
import { RunFactsCard } from '@/components/run-facts-card';
import { Markdown } from '@/components/markdown';
import { useRunStreams } from '@/hooks/use-run-streams';
import { DraftTextarea } from '@/components/draft-textarea';
import { api, ApiError, messageOf, post } from '@/lib/api';
import { useI18n } from '@/lib/i18n';
import { invalidateDomains } from '@/lib/query-bus';
import { useWorkCopy } from './work/work-copy';
import { useWakeBoundary } from './work/use-wake-boundary';
import { taskQuery } from '@/lib/queries';
import { projectSite } from '@/lib/timeline';
import type { AccountsAndMachines, Project, ReportContent, Run, Task } from '@/lib/types';
import { V1DiffPanel, type V1CheckpointCommit } from './diff/index.tsx';
import {
  isBareUlid,
  humanizeDisplayPath,
  V1Button,
  V1SectionLabel,
} from './primitives.tsx';
import { NodeWaitOptions } from './work/node-wait-options';
import { nodeWaitTargets } from './work/task-wait';
import { dispatchDiagnosticsQuery } from './queries.ts';
import { readStorage, TaskQuickActionDialog, useTaskQuickAction, writeStorage } from './work/execution-shared';
import { isAccessRevokedError, purgeRevokedQueryData } from './work/execution-tasks';
import { MultiRoundStream, type StreamViewMode } from './work/multi-round-stream';
import { TaskDiagnosticsPane } from './work/task-diagnostics-pane';
import { ThreadCockpit } from './work/thread-cockpit';
import { individualTask } from './task-presentation';

export type WorkInspectorTab = 'live' | 'diag' | 'diff';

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
  onDiscardHistory?: () => void;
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
    return () => {
      if (el?.open) el.close?.();
      const row = [...document.querySelectorAll<HTMLElement>('[data-task-open]')].find(candidate => candidate.dataset.taskOpen === taskId);
      const target = row ?? (opener instanceof HTMLElement && opener.isConnected ? opener : null);
      target?.focus({ preventScroll: true });
      row?.scrollIntoView?.({ block: 'nearest' });
    };
  }, [taskId]);

  // A resize changes modality, never the editor's lifetime.
  useLayoutEffect(() => {
    if (!sheet) return;
    const el = dialog.current!;
    const workspace = el.parentElement ?? el;
    let invoker: HTMLElement | null = null;
    let observer: MutationObserver | undefined;
    const promote = () => {
      if (workspace.querySelector('dialog[open]')) return;
      observer?.disconnect();
      // Without an invoker, native close can blur the editor and commit a pending preedit.
      if (document.activeElement === document.body) el.querySelector<HTMLElement>('[data-slot="task-detail-close"]')?.focus({ preventScroll: true });
      const target = document.activeElement;
      invoker = target instanceof HTMLElement ? target : null;
      const keep = invoker && el.contains(invoker) && !invoker.autofocus ? invoker : null;
      if (keep) keep.autofocus = true;
      if (typeof el.showModal === 'function') el.showModal();
      else el.open = true;
      if (keep) keep.autofocus = false;
    };
    promote();
    // A confirmation may be unmounted without firing close.
    if (!el.open) {
      observer = new MutationObserver(promote);
      observer.observe(workspace, { subtree: true, childList: true, attributeFilter: ['open'] });
    }
    return () => {
      observer?.disconnect();
      if (!el.open) return;
      const active = document.activeElement;
      // Returning focus even briefly to another invoker ends IME composition.
      const suppress = invoker && el.contains(active) && !invoker.contains(active) && !invoker.inert ? invoker : null;
      if (suppress) suppress.inert = true;
      if (typeof el.close === 'function') el.close();
      else el.open = false;
      if (suppress) suppress.inert = false;
      if (active instanceof HTMLElement && el.contains(active) && document.activeElement !== active) active.focus({ preventScroll: true });
    };
  }, [sheet, taskId]);

  return (
    <dialog
      data-slot={sheet ? 'task-detail-sheet' : undefined}
      role={sheet ? undefined : 'none'}
      ref={dialog}
      aria-label={sheet ? title : undefined}
      onCancel={event => {
        if (event.target !== event.currentTarget) return;
        event.preventDefault();
        onClose();
      }}
      style={{ display: sheet ? 'block' : 'contents' }}
      className="fixed inset-0 m-0 h-dvh max-h-none w-screen max-w-none border-0 bg-[var(--surface-primary)] p-0 text-[var(--fg-primary)]"
    >
      {children}
    </dialog>
  );
}

function Detail({
  taskId, taskSummary, onDiscardHistory, accountsPage, width = 480, maximized = false, activeTab: tab, agent,
  dispatch, sheet, projectId, leadId, onTabChange, onToggleMaximize, onClose,
}: DetailProps) {
  const { t } = useI18n();
  const client = useQueryClient();

  const [params, setParams] = useSearchParams();
  const selectedRunId = params.get('run');
  function setSelectedRunId(runId: string | null) {
    const next = new URLSearchParams(params);
    if (runId) next.set('run', runId);
    else next.delete('run');
    setParams(next, { replace: true });
  }
  const draftKey = `tycho.task.draft.${taskId}`;
  const [followUp, setFollowUp] = useState(() => readStorage(draftKey) ?? '');
  useEffect(() => { writeStorage(draftKey, followUp || null); }, [draftKey, followUp]);
  const [showFeedback, setShowFeedback] = useState(false);
  const [showFacts, setShowFacts] = useState(false);
  const [sendingFollowUp, setSendingFollowUp] = useState(false);
  const [followUpError, setFollowUpError] = useState<string | null>(null);
  const [savedPickerModel, setSavedPickerModel] = useState<RouterModel | null | undefined>(undefined);
  const [savedModelVersion, setSavedModelVersion] = useState<number | undefined>(undefined);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const liveStreamRef = useRef<HTMLElement | null>(null);
  const deliverablesRef = useRef<HTMLDivElement | null>(null);
  const roundRefs = useRef<Map<string, HTMLElement>>(new Map());
  const registerRoundElement = useCallback((runId: string, el: HTMLElement | null) => {
    if (el) roundRefs.current.set(runId, el);
    else roundRefs.current.delete(runId);
  }, []);
  const [streamMode, setStreamMode] = useState<StreamViewMode>('all');
  const [roundOverrides, setRoundOverrides] = useState<Record<string, boolean>>({});
  const [followSuspended, setFollowSuspended] = useState(false);

  const taskDetail = useQuery({
    ...taskQuery(taskId),
    enabled: Boolean(taskId),
  });
  const detailRevoked = isAccessRevokedError(taskDetail.error) || (taskDetail.error instanceof ApiError && taskDetail.error.status === 404);
  useEffect(() => {
    if (detailRevoked) {
      purgeRevokedQueryData(client, [taskQuery(taskId).queryKey, dispatchDiagnosticsQuery(taskId).queryKey]);
    }
  }, [detailRevoked, client, taskId]);

  const copy = useWorkCopy();
  // A reopened inspector may still have an earlier hold in cache. Until the
  // conflicting read succeeds, show only the listing and withhold its actions.
  const read = taskDetail.data?.task;
  const unconfirmed = taskDetail.isError || !taskDetail.isFetchedAfterMount;
  const conflict = read && taskSummary && taskSummary.state !== read.state;
  const olderHold = read?.state === 'held' && taskSummary && isTerminalTaskState(taskSummary.state)
    && taskRecencyMs(read) <= taskRecencyMs(taskSummary);
  const staleDetail = olderHold || (conflict && (unconfirmed || taskDetail.isFetching))
    || (!taskSummary && read?.state === 'held' && unconfirmed);
  const safeDetail = detailRevoked || staleDetail ? undefined : taskDetail.data;
  useEffect(() => {
    if (detailRevoked || (conflict && safeDetail)) onDiscardHistory?.();
  }, [detailRevoked, conflict, safeDetail, onDiscardHistory]);
  const candidate = detailRevoked ? undefined : (safeDetail?.task ?? taskSummary);
  const outsideScope = candidate && ((projectId !== undefined && candidate.project_id !== projectId)
    || (leadId !== undefined && (candidate.lead_id ?? null) !== leadId));
  const task = useMemo(() => candidate && !outsideScope ? individualTask(candidate) : undefined, [candidate, outsideScope]);
  useWakeBoundary(useMemo(() => task ? [task] : [], [task]));
  const urlTab = params.get('tab');
  const activeTab = tab ?? (urlTab === 'diff' || urlTab === 'live' || urlTab === 'diag' ? urlTab : null) ?? (dispatch && task?.state === 'queued' ? 'diag' : 'live');
  const selectTab = onTabChange ?? ((value: WorkInspectorTab) => {
    const next = new URLSearchParams(params);
    next.set('tab', value);
    setParams(next, { replace: true });
  });

  const diagQuery = useQuery({
    ...dispatchDiagnosticsQuery(taskId),
    enabled: !!task && !detailRevoked && activeTab === 'diag',
    retry: false,
  });
  const diagRevoked = isAccessRevokedError(diagQuery.error);
  useEffect(() => {
    if (diagRevoked) purgeRevokedQueryData(client, [dispatchDiagnosticsQuery(taskId).queryKey]);
  }, [diagRevoked, client, taskId]);

  // A listing has the latest run but cannot establish its ordinal or its history.
  const runs = outsideScope ? [] : safeDetail?.runs ?? [];
  const activeRun = useMemo(() => {
    if (selectedRunId) return runs.find(run => run.id === selectedRunId)
      ?? (/^[1-9]\d*$/.test(selectedRunId) ? runs[Number(selectedRunId) - 1] : null) ?? null;
    return runs.at(-1) ?? null;
  }, [runs, selectedRunId]);

  const liveRun = useMemo(() => runs.findLast((run) => run.state !== 'ended') ?? null, [runs]);
  const currentRun = liveRun ?? runs.at(-1) ?? null;
  const taskInputs = safeDetail?.inputs ?? [];
  const queuedInputCount = useMemo(() => taskInputs.filter((i) => i.state === 'queued').length, [taskInputs]);
  const effectiveModelVersion = savedModelVersion ?? safeDetail?.worker_model_version;
  const taskModelUrl = task ? `/api/tasks/${encodeURIComponent(task.id)}/chat-model` : '';
  const showQueuedModel = useMemo(
    () => Boolean(
      (savedPickerModel !== undefined ? savedPickerModel : safeDetail?.worker_model)
      ?? safeDetail?.queued_round?.selection,
    ) || taskInputs.some((i) => i.state === 'queued' && i.worker_model != null),
    [savedPickerModel, safeDetail?.worker_model, safeDetail?.queued_round?.selection, taskInputs],
  );
  const workerContext = useMemo(() => ({
    liveRun: liveRun
      ? { round: runs.indexOf(liveRun) + 1, executor: liveRun.executor, worker_receipt: liveRun.worker_receipt }
      : null,
    queuedRound: task?.state === 'queued' ? (safeDetail?.queued_round ?? null) : null,
    queuedInputCount,
    modelVersion: effectiveModelVersion,
    onSaved: (selection: RouterModel | null, version?: number) => {
      setSavedPickerModel(selection);
      if (version !== undefined) setSavedModelVersion(version);
      setFollowUpError(null);
    },
    onVersionStale: () => {
      setSavedModelVersion(undefined);
      void client.invalidateQueries({ queryKey: taskQuery(taskId).queryKey });
    },
  }), [client, effectiveModelVersion, liveRun, queuedInputCount, runs, task?.state, safeDetail?.queued_round, taskId]);
  const quickAction = useTaskQuickAction(
    undefined,
    (id) => client.invalidateQueries({ queryKey: dispatchDiagnosticsQuery(id).queryKey }),
    {
      payload: (resumeMode) => {
        const payload: Record<string, unknown> = {};
        if (effectiveModelVersion !== undefined) payload.expected_model_version = effectiveModelVersion;
        if (resumeMode === 'override_queued') {
          payload.model_selection = savedPickerModel !== undefined ? savedPickerModel : (safeDetail?.worker_model ?? null);
          payload.override_queued_inputs = true;
        }
        return payload;
      },
      onModelStale: (id) => {
        setSavedModelVersion(undefined);
        void client.invalidateQueries({ queryKey: taskQuery(id).queryKey });
        if (taskModelUrl) void client.invalidateQueries({ queryKey: ['chat-choice', taskModelUrl, undefined] });
      },
    },
    {
      revoked: detailRevoked || Boolean(outsideScope || staleDetail),
      scopeKey: `${taskId}|${projectId ?? ''}|${leadId ?? ''}`,
    },
  );
  const isRunning = task?.state === 'running' || Boolean(liveRun);
  useEffect(() => {
    if (!isRunning) return undefined;
    const timer = window.setInterval(() => setNowMs(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [isRunning]);

  const expandedRunIds = useMemo(() => {
    const next = new Set<string>();
    for (const run of runs) {
      const override = roundOverrides[run.id];
      const open = override !== undefined ? override : run.state !== 'ended';
      if (open) next.add(run.id);
    }
    return next;
  }, [runs, roundOverrides]);

  const toggleRoundExpand = useCallback((runId: string) => {
    const run = runs.find((candidate) => candidate.id === runId);
    if (liveRun && runId !== liveRun.id) setFollowSuspended(true);
    setRoundOverrides((prev) => {
      const current = prev[runId] !== undefined ? prev[runId]! : (run ? run.state !== 'ended' : false);
      return { ...prev, [runId]: !current };
    });
  }, [runs, liveRun]);

  const scrollToRound = useCallback((runId: string) => {
    const prefersReduced = typeof window !== 'undefined'
      && typeof window.matchMedia === 'function'
      && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    const behavior: ScrollBehavior = prefersReduced ? 'auto' : 'smooth';
    requestAnimationFrame(() => {
      const target = roundRefs.current.get(runId) ?? liveStreamRef.current;
      target?.scrollIntoView?.({ behavior, block: 'start' });
    });
  }, []);

  const handleSelectRunFromCockpit = useCallback((runId: string) => {
    setSelectedRunId(runId || null);
    if (!runId) {
      setFollowSuspended(false);
      return;
    }
    setFollowSuspended(Boolean(liveRun && runId !== liveRun.id));
    setRoundOverrides((prev) => ({ ...prev, [runId]: true }));
    if (activeTab === 'live') {
      scrollToRound(runId);
    }
  }, [activeTab, liveRun, scrollToRound]);

  const streamRun = activeTab === 'diff' ? activeRun : liveRun;
  const readLiveSteps = Boolean(
    streamRun && (activeTab === 'diff' || (activeTab === 'live' && expandedRunIds.has(streamRun.id))),
  );
  const streams = useRunStreams(readLiveSteps && streamRun ? [streamRun] : undefined, readLiveSteps && streamRun ? streamRun.id : null);
  const events = readLiveSteps && streamRun ? streams.events(streamRun.id) : [];
  const site = useMemo(() => projectSite(events, streamRun?.state === 'ended'), [events, streamRun?.state]);
  const [quote, setQuote] = useState('');
  const checkpointCommits = useMemo(() => extractCheckpointCommits(runs), [runs]);

  // Track the freshest real-time activity timestamp from live SSE events, machine node polls,
  // task ledger updates, and run start so the running pulse reports truthful heartbeat age.
  const eventTrackRef = useRef<{ runId: string | null; count: number; seenAt: number | null }>({
    runId: null,
    count: 0,
    seenAt: null,
  });
  const [liveEventAt, setLiveEventAt] = useState<number | null>(null);
  const trackedRunId = liveRun?.id ?? null;
  // The diff tab can be reading an older run while the retry is live.
  const liveSite = streamRun === liveRun ? site : null;
  const liveEventCount = liveSite ? events.length : 0;
  useEffect(() => {
    if (eventTrackRef.current.runId !== trackedRunId) {
      eventTrackRef.current = { runId: trackedRunId, count: liveEventCount, seenAt: null };
      setLiveEventAt(null);
      return;
    }
    if (liveEventCount > eventTrackRef.current.count) {
      const stamp = Date.now();
      eventTrackRef.current = { runId: trackedRunId, count: liveEventCount, seenAt: stamp };
      setLiveEventAt(stamp);
    }
  }, [trackedRunId, liveEventCount]);

  const heartbeatMs = useMemo(() => {
    if (!isRunning) return null;
    const candidates: number[] = [];
    if (liveEventAt !== null) candidates.push(liveEventAt);
    const machineKey = liveRun?.machine_id ?? liveRun?.host ?? task?.assignment?.machine_name;
    if (machineKey) {
      const matched = accountsPage?.machines.find((m) => m.id === machineKey || m.host === machineKey);
      const lastSeen = matched?.node.last_seen_at ? Date.parse(matched.node.last_seen_at) : Number.NaN;
      if (Number.isFinite(lastSeen)) candidates.push(lastSeen);
    }
    const taskUpdated = task?.updated_at ? Date.parse(task.updated_at) : Number.NaN;
    if (Number.isFinite(taskUpdated)) candidates.push(taskUpdated);
    const runStart = liveRun?.started_at ? Date.parse(liveRun.started_at)
      : liveRun?.created_at ? Date.parse(liveRun.created_at) : Number.NaN;
    if (Number.isFinite(runStart)) candidates.push(runStart);
    return candidates.length > 0 ? Math.max(...candidates) : null;
  }, [isRunning, liveEventAt, liveRun?.machine_id, liveRun?.host, liveRun?.started_at, liveRun?.created_at, task?.assignment?.machine_name, task?.updated_at, accountsPage?.machines]);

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

  async function submitFollowUp(): Promise<void> {
    const text = followUp.trim();
    if (!task || !text || sendingFollowUp) return;
    setSendingFollowUp(true);
    setFollowUpError(null);
    const cas = effectiveModelVersion === undefined ? {} : { expected_model_version: effectiveModelVersion };
    try {
      if (canContinueTaskState(task.state)) {
        await post(`/api/tasks/${encodeURIComponent(task.id)}/continue`, { note: text, ...cas });
      } else {
        await post(`/api/tasks/${encodeURIComponent(task.id)}/inputs`, { text, ...cas });
      }
      setFollowUp('');
      await invalidateDomains(client, ['tasks', 'overview'], { taskId: task.id });
      await client.invalidateQueries({ queryKey: dispatchDiagnosticsQuery(task.id).queryKey });
    } catch (err) {
      if (err instanceof ApiError && err.status === 409 && err.body.code === 'MODEL_SELECTION_STALE') {
        setSavedModelVersion(undefined);
        void client.invalidateQueries({ queryKey: taskQuery(task.id).queryKey });
        if (taskModelUrl) void client.invalidateQueries({ queryKey: ['chat-choice', taskModelUrl, undefined] });
        setFollowUpError(t('chat.taskModelStale'));
      } else {
        setFollowUpError(messageOf(err));
      }
    } finally {
      setSendingFollowUp(false);
    }
  }

  const diag = diagRevoked ? undefined : diagQuery.data;
  const showDispatchSettings = Boolean(
    safeDetail && (!isTerminalTaskState(safeDetail.task.state) || activeRun),
  );
  const showResumeSession = Boolean(
    activeRun?.resume_command
      && task?.resumable
      && !isRunning
      && task.state !== 'stopping'
      && runs.at(-1)?.id === activeRun.id
      && accountsPage?.machines.some(machine => (machine.id === activeRun.machine_id || machine.id === activeRun.host) && machine.node.connected),
  );

  if (outsideScope || detailRevoked || (taskDetail.error && !task)) return (
    <aside aria-label={t('v1.work.inspectorTabsAria')} className="flex min-w-0 flex-col items-start gap-3 p-4">
      <p role="alert">{outsideScope ? t('v1.w2.taskOutsideScope') : copy(detailRevoked ? 'wait.restricted' : 'wait.unavailable')}</p>
      <V1Button onClick={onClose}>{t('common.close')}</V1Button>
    </aside>
  );

  return (
    <>
      <aside
        data-slot={dispatch ? 'v1-dispatch-inspector' : 'v1-work-inspector'}
        aria-label={t(dispatch ? 'v1.dispatch.inspectorDiagSection' : 'v1.work.inspectorTabsAria')}
        style={{ width: sheet ? '100%' : `${width}px` }}
        className="v1-inspector-enter @container/inspector flex h-full min-h-0 min-w-0 flex-none flex-col border-l border-[var(--border-subtle)] bg-[var(--surface-subtle)]"
      >
        <ThreadCockpit
          task={task}
          detail={safeDetail}
          runs={runs}
          selectedRun={activeRun}
          currentRun={currentRun}
          site={liveSite}
          heartbeatMs={heartbeatMs}
          nowMs={isRunning ? nowMs : Date.now()}
          agent={agent}
          sheet={sheet}
          maximized={maximized}
          activeTab={activeTab}
          onSelectTab={selectTab}
          onSelectRun={handleSelectRunFromCockpit}
          onAction={(action) => { if (task) quickAction.requestAction(task, action); }}
          onToggleMaximize={onToggleMaximize}
          onClose={onClose}
          onJumpToLive={() => {
            setFollowSuspended(false);
            const target = liveRun ?? activeRun;
            if (target) {
              if (liveRun && selectedRunId && activeRun?.id !== liveRun.id) {
                setSelectedRunId(liveRun.id);
              }
              setRoundOverrides((prev) => ({ ...prev, [target.id]: true }));
              scrollToRound(target.id);
            } else {
              requestAnimationFrame(() => {
                liveStreamRef.current?.scrollIntoView?.({ behavior: 'smooth', block: 'start' });
              });
            }
          }}
          onJumpToDeliverables={() => {
            setFollowSuspended(true);
            requestAnimationFrame(() => {
              deliverablesRef.current?.scrollIntoView?.({ behavior: 'smooth', block: 'start' });
            });
          }}
        />

        {task && taskDetail.isSuccess && nodeWaitTargets(task).length > 0 && (
          <div className="max-h-[25vh] overflow-y-auto border-b border-[var(--border-subtle)] px-3.5 py-1.5">
            <NodeWaitOptions task={task} page={accountsPage} hasRuns={runs.length > 0} />
          </div>
        )}
        {taskDetail.error && <p role="alert" className="p-3 text-xs">{copy(safeDetail ? 'wait.failed' : 'wait.unavailable')}</p>}
        {selectedRunId && !activeRun && taskDetail.isSuccess && <p role="alert" className="p-3 text-xs">{t('v1.w2.missingRun')}</p>}

        {/* Tab Body */}
        {activeTab === 'diff' ? (
          <V1DiffPanel
            taskId={taskId}
            taskState={task?.state ?? 'done'}
            taskRevision={task?.revision ?? null}
            expectedModelVersion={effectiveModelVersion}
            selectedRunId={activeRun?.id ?? null}
            fallbackChanges={site.changes}
            checkpointCommits={checkpointCommits}
            defaultMode={width >= 760 || maximized ? 'split' : 'unified'}
            defaultTreeOpen={width >= 560 || maximized}
          />
        ) : activeTab === 'diag' ? (
          <TaskDiagnosticsPane
            record={safeDetail && activeRun && !diagRevoked ? { run: activeRun, round: runs.indexOf(activeRun) + 1 } : undefined}
            isPending={diagQuery.isPending}
            error={diagQuery.error}
            diag={diag}
            resolveLoginLabel={resolveLoginLabel}
            taskId={taskId}
            taskRevision={task?.revision ?? null}
          />
        ) : (
          /* Live Stream Tab */
          <div className="flex min-h-0 flex-1 flex-col overflow-clip">
            <PageScroll
              resetKey={runs.length >= 2 && streamMode === 'all' ? `${taskId}:all` : `${activeRun?.id ?? taskId}:${streamMode}`}
              follow={Boolean(liveRun ?? activeRun) && !(liveRun && (followSuspended || (selectedRunId && activeRun?.id !== liveRun.id)))}
              opens={(runs.length >= 2 && streamMode === 'all' ? liveRun : activeRun)?.state !== 'ended' && Boolean(liveRun ?? activeRun) ? 'latest' : 'head'}
              output={events}
              className="[scrollbar-gutter:stable]"
              contentClassName="flex flex-col gap-4 p-4"
            >
              {/* 1. Brief & Round/Queued Inputs (all task inputs live here — never under Dispatch Settings) */}
              {task ? (
                <TaskBrief
                  task={task}
                  run={activeRun}
                  runs={runs}
                  inputs={taskInputs}
                  round={activeRun ? runs.indexOf(activeRun) + 1 : 0}
                  hideQueued={runs.length > 0}
                  showQueuedModel={showQueuedModel}
                />
              ) : null}

              {/* 2. Task Decisions */}
              {safeDetail ? <TaskDecisions taskState={safeDetail.task.state} decisions={safeDetail.approvals} /> : null}

              {/* 3. Receipt Summary (rendered inline per round when viewing multi-round timeline to avoid duplication) */}
              {activeRun?.receipt?.summary && !(runs.length >= 2 && streamMode === 'all') ? (
                <section className="flex flex-col gap-1.5 border-t border-[var(--border-subtle)] pt-3.5">
                  <V1SectionLabel>{t('v1.work.inspectorReceiptTitle')}</V1SectionLabel>
                  <div className="wide-reading min-w-0 text-xs leading-relaxed text-[var(--fg-primary)]">
                    <Markdown text={activeRun.receipt.summary} projectId={task?.project_id ?? undefined} />
                  </div>
                </section>
              ) : null}

              {/* 4. Deliverables & Reports Anchor Target */}
              <div ref={deliverablesRef} id={`task-deliverables-${taskId}`} className="flex min-w-0 flex-col gap-2.5 empty:hidden">
                {activeRun?.state === 'ended' && safeDetail ? <RunDelivery key={activeRun.id} data={safeDetail} run={activeRun} /> : null}
                {activeRun && (activeRun.report_files?.length ?? 0) > 0 ? (
                  <div onPointerUp={() => setQuote(window.getSelection()?.toString().trim() ?? '')} onKeyUp={() => setQuote(window.getSelection()?.toString().trim() ?? '')}>
                    <RunReports key={activeRun.id} run={activeRun} projectId={task?.project_id ?? undefined} />
                  </div>
                ) : null}
              </div>

              {/* 5. Dispatch Settings & Diagnostics (purely configuration + troubleshooting tools) */}
              {showDispatchSettings ? (
                <details
                  data-slot="task-dispatch-settings"
                  className="v1-disclosure border-t border-[var(--border-subtle)] pt-3 text-xs"
                >
                  <summary className="flex min-h-7 cursor-pointer items-center gap-1.5 font-medium text-[var(--fg-secondary)] hover:text-[var(--fg-primary)]">
                    <ChevronRight className="v1-disclosure-chevron size-3.5 flex-none" aria-hidden="true" />
                    <span>{t('tsk.dispatch.title')}</span>
                  </summary>
                  <div className="mt-2 grid min-w-0 gap-3 border-s border-[var(--border-subtle)] ps-3">
                    {safeDetail && !isTerminalTaskState(safeDetail.task.state) ? (
                      <DispatchForm
                        key={safeDetail.task.revision}
                        task={safeDetail.task}
                        systemTask={Boolean(task?.review_of_json || task?.landing_json || safeDetail.review?.of)}
                      />
                    ) : null}
                    {activeRun ? (
                      <div className="flex flex-wrap items-center gap-2 border-t border-[var(--border-subtle)] pt-2.5">
                        <RunDiagnosticsButton key={activeRun.id} runId={activeRun.id} round={runs.indexOf(activeRun) + 1} />
                        <V1Button size="xs" aria-expanded={showFacts} onClick={() => setShowFacts(!showFacts)}>{t('tsk.facts.title')}</V1Button>
                        <V1Button size="xs" aria-expanded={showFeedback} onClick={() => setShowFeedback(!showFeedback)}>{t('tsk.feedback.sectionLabel')}</V1Button>
                      </div>
                    ) : null}
                    {showResumeSession && activeRun?.resume_command ? (
                      <details className="v1-disclosure text-xs">
                        <summary className="flex min-h-6 cursor-pointer items-center gap-1 text-[var(--fg-secondary)]">
                          <ChevronRight className="v1-disclosure-chevron size-3 flex-none" aria-hidden="true" />
                          <span>{t('tsk.details.roundSession', { round: runs.indexOf(activeRun) + 1 })}</span>
                        </summary>
                        <p className="mt-1 break-all font-mono text-[11px] text-[var(--fg-secondary)]">{t('tsk.details.resumeCmdHint', { cmd: activeRun.resume_command })}</p>
                      </details>
                    ) : null}
                    {showFacts ? <RunFactsCard taskId={taskId} runs={runs} /> : null}
                    {showFeedback && activeRun ? <TaskFeedbackPanel key={activeRun.id} taskId={taskId} runs={runs} selectedRun={activeRun.id} /> : null}
                  </div>
                </details>
              ) : null}

              {/* 6. Multi-Round Live Execution Stream */}
              <MultiRoundStream
                task={task}
                taskId={taskId}
                detail={safeDetail}
                runs={runs}
                inputs={taskInputs}
                activeRun={activeRun}
                liveRun={liveRun}
                liveSite={site}
                liveStreams={streams}
                streamMode={streamMode}
                onStreamModeChange={setStreamMode}
                expandedRunIds={expandedRunIds}
                onToggleRoundExpand={toggleRoundExpand}
                onSelectRun={handleSelectRunFromCockpit}
                onSelectQuote={setQuote}
                registerRoundElement={registerRoundElement}
                nowMs={nowMs}
                sectionRef={(el) => { liveStreamRef.current = el; }}
                showQueuedModel={showQueuedModel}
              />
            </PageScroll>

            {/* Follow-up / rework note footer */}
            {task && safeDetail ? (
              <form
                onSubmit={(event) => {
                  event.preventDefault();
                  void submitFollowUp();
                }}
                className="flex flex-none flex-col gap-1.5 border-t border-[var(--border-subtle)] bg-[var(--surface-primary)] p-3"
              >
                {quote && <V1Button size="xs" type="button" onClick={() => { setFollowUp(prev => [prev, quote].filter(Boolean).join('\n')); setQuote(''); }}>{t('v1.w2.quote')}</V1Button>}
                <ChatChoice
                  key={task.id}
                  url={taskModelUrl}
                  workerContext={workerContext}
                />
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
                    className="min-h-8 pointer-coarse:min-h-11 flex-1 rounded-[var(--radius-v1-sm)] border border-[var(--border-input)] bg-[var(--surface-subtle)] px-2.5 py-1 text-xs leading-5 text-[var(--fg-primary)] placeholder:text-[var(--fg-tertiary)]"
                  />
                  <V1Button size="xs" className="pointer-coarse:min-h-11" variant="primary" type="submit" disabled={!followUp.trim() || sendingFollowUp}>
                    <Send className="size-3" aria-hidden="true" />
                    <span>{canContinueTaskState(task.state) ? t('tsk.brief.continue') : t('v1.work.inspectorFollowUpSend')}</span>
                  </V1Button>
                </div>
              </form>
            ) : null}
          </div>
        )}
      </aside>

      <TaskQuickActionDialog state={quickAction} />
    </>
  );
}
