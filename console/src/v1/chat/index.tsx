// Agent Chat (`#/v1/agents/:id/chat`) — Batch 2 complete rewrite.
// Replaces the classic `ProjectPage` bridge shell with twenty × orca pure achromatic craft:
// - Personal Agent adaptive chrome:
//   - Direct personal agent (`leads.length === 0`): ZERO sub-lead capsule bar noise,
//     straight into centered editorial conversation (`max-w-[74ch]`).
//   - Multi-lead orchestrated agent (`leads.length > 0`): crisp 38px horizontal capsule bar
//     flush below the 48px agent topbar (`[主智能体] [分管 A ●] [分管 B] [+ 添加分管]`),
//     URL-synced via `?lead=`.
// - Reuses canonical `useLive` / `useLiveState`, `conversationItems` (`turn_message_id` anchoring,
//   `pendingSends`, `x-tycho-message-request`), `SelectionQuotePopover`, and `SideAskDrawer`.
// - Collapsible 340px right Companion Rail (`实时工作线` with single-line streaming step + Snooze,
//   and `本轮产出` files), plus on-demand `V1WorkInspector` when clicking a task receipt,
//   strictly preserving center pane width >= 420px.
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { CircleHelp, Pause, Play, RotateCcw, ShieldAlert } from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Link, useSearchParams } from 'react-router';
import { formatAutoProceedRemaining } from '@/components/approval-card';
import { PageScroll } from '@/components/page-scroll';
import { SelectionQuotePopover, type SelectedExcerpt } from '@/components/selection-quote-popover';
import { SideAskDrawer, type SideAskQuote } from '@/components/side-ask-drawer';
import { api, messageOf, post } from '@/lib/api';
import { conversationItems, isConfirmedTurnState } from '@/lib/conversation';
import { useI18n } from '@/lib/i18n';
import { useLive, useLiveState } from '@/lib/live-context';
import { accountsQuery, approvalsQuery, PAGE, projectTeamQuery, stateQuery, tasksQuery } from '@/lib/queries';
import { MAX_COMPOSER_QUOTES, type QuoteSourceKey } from '@/lib/quotes';
import type { Conversation, Message, Task } from '@/lib/types';
import { useV1Agent } from '../agent-workspace.tsx';
import { V1Badge, V1Button, V1ConfirmDialog } from '../primitives.tsx';
import type { ProjectLeadRuntime } from '../types.ts';
import { V1WorkInspector, type WorkInspectorTab } from '../work/inspector.tsx';
import { V1ChatCompanionRail } from './companion-rail.tsx';
import { V1ChatComposer } from './composer.tsx';
import { V1LeadCapsuleBar } from './lead-capsule-bar.tsx';
import { V1MessageItem } from './message-item.tsx';

const MIN_CENTER_WIDTH = 420;
const COMPANION_WIDTH = 340;
const INSPECTOR_WIDTH = 520;
const INSPECTOR_MAX_WIDTH = 840;

function inView(
  rows: Iterable<Message>,
  agentId: string,
  segment: string | null,
  writable: boolean,
  leadId: string | null,
): Message[] {
  const all = [...rows];
  const mine = (row: Message): boolean => {
    if (row.project_id != null && row.project_id !== agentId) return false;
    if (row.basis === 'legacy') return false;
    if (row.segment_id == null) {
      if ((row.lead_id ?? null) !== leadId) return false;
      return writable || row.project_id == null;
    }
    return row.segment_id === segment;
  };
  const inboundRows = all.filter((row) => row.direction === 'in' && mine(row));
  const inbound = new Set(inboundRows.map(({ id }) => id));
  const turns = new Set(
    inboundRows.flatMap((row) => (row.turn_message_id && isConfirmedTurnState(row.state) ? [row.turn_message_id] : [])),
  );
  return all.filter((row) => {
    if (row.direction === 'in') return inbound.has(row.id);
    if (row.external_id.startsWith('reply:')) {
      if (row.project_id != null && row.project_id !== agentId) return false;
      if (row.basis === 'legacy') return false;
      if (row.segment_id != null) return row.segment_id === segment;
      if (row.lead_id !== undefined && (row.lead_id ?? null) !== leadId) return false;
      const target = row.external_id.slice('reply:'.length);
      return inbound.has(target) || turns.has(target);
    }
    return mine(row);
  });
}

export default function V1AgentChatPage() {
  const { agentId, agent } = useV1Agent();
  const { t } = useI18n();
  const live = useLive();
  const client = useQueryClient();
  const [params, setParams] = useSearchParams();
  const workspaceRef = useRef<HTMLDivElement | null>(null);
  const [workspaceWidth, setWorkspaceWidth] = useState(1200);
  const [askedSegment, setAskedSegment] = useState<string | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [companionOpen, setCompanionOpen] = useState(true);
  const [sideAskOpen, setSideAskOpen] = useState(false);
  const [sideAskQuote, setSideAskQuote] = useState<SideAskQuote | null>(null);
  const [focusSignal, setFocusSignal] = useState(0);
  const [confirmNewTopic, setConfirmNewTopic] = useState(false);
  const [newTopicBusy, setNewTopicBusy] = useState(false);
  const [wakingLead, setWakingLead] = useState(false);
  const [retryingLead, setRetryingLead] = useState(false);
  const [retryingMsgId, setRetryingMsgId] = useState<string | null>(null);
  const [restartingRouter, setRestartingRouter] = useState(false);
  const [inspectorTab, setInspectorTab] = useState<WorkInspectorTab>('live');
  const [inspectorMax, setInspectorMax] = useState(false);

  const rawLead = params.get('lead');
  const activeLeadId = rawLead && rawLead !== 'root' ? rawLead : null;
  const selectedTaskId = params.get('thread') || params.get('task') || null;

  useEffect(() => {
    setAskedSegment(null);
    setProblem(null);
  }, [agentId, activeLeadId]);

  useEffect(() => {
    const el = workspaceRef.current;
    if (!el || typeof ResizeObserver === 'undefined') return undefined;
    const observer = new ResizeObserver((entries) => {
      const w = entries[0]?.contentRect.width;
      if (w && w > 0) setWorkspaceWidth(Math.round(w));
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  const teamRes = useQuery({ ...projectTeamQuery(agentId), retry: false });
  const leads = useMemo(
    () => (teamRes.data?.leads ?? []).filter((l) => l.state !== 'retired'),
    [teamRes.data?.leads],
  );
  const rootRuntime = teamRes.data?.root ?? null;
  const activeLead = useMemo<ProjectLeadRuntime | null>(
    () => (activeLeadId ? ((teamRes.data?.leads ?? []).find((l) => l.id === activeLeadId) as ProjectLeadRuntime | undefined) ?? null : null),
    [teamRes.data?.leads, activeLeadId],
  );

  const selectLead = useCallback((nextLeadId: string | null) => {
    setAskedSegment(null);
    setProblem(null);
    setParams((prev) => {
      const next = new URLSearchParams(prev);
      if (nextLeadId) next.set('lead', nextLeadId);
      else next.delete('lead');
      return next;
    }, { replace: true });
  }, [setParams]);

  const selectTask = useCallback((taskId: string | null) => {
    setInspectorTab('live');
    setInspectorMax(false);
    setParams((prev) => {
      const next = new URLSearchParams(prev);
      next.delete('task');
      if (taskId) next.set('thread', taskId);
      else next.delete('thread');
      return next;
    }, { replace: true });
  }, [setParams]);

  const conversationUrl = useMemo(() => {
    const sp = new URLSearchParams();
    if (askedSegment) sp.set('segment', askedSegment);
    if (activeLeadId) sp.set('lead', activeLeadId);
    const qs = sp.toString();
    return `/api/projects/${encodeURIComponent(agentId)}/conversation${qs ? `?${qs}` : ''}`;
  }, [agentId, askedSegment, activeLeadId]);

  const meta = useQuery({
    queryKey: [PAGE, 'conversation', agentId, activeLeadId, askedSegment],
    queryFn: () => api<Conversation>(conversationUrl),
  });

  const shownSegment = meta.data?.segment ?? null;
  const writable = meta.data?.writable ?? false;
  const archived = agent !== undefined ? agent.archived_at != null : meta.data?.project.archived_at != null;

  useEffect(() => {
    if (meta.data) {
      live.focusOn({ project: agentId, segment: shownSegment, ...(activeLeadId ? { lead: activeLeadId } : {}) });
    }
  }, [live, agentId, meta.data, shownSegment, activeLeadId]);

  useEffect(() => () => live.focusOn(null), [live]);

  const { data: listing } = useQuery(tasksQuery);
  const { data: approvals } = useQuery(approvalsQuery);
  const { data: serviceState } = useQuery(stateQuery);
  const { data: accountsPage } = useQuery({ ...accountsQuery, retry: false });

  const liveTasks = useMemo(() => {
    const map = new Map<string, Task>();
    for (const item of [...(listing?.tasks ?? []), ...(listing?.children ?? [])]) {
      map.set(item.id, item);
    }
    return map;
  }, [listing?.tasks, listing?.children]);

  const scopedApprovals = useMemo(
    () => (writable
      ? (approvals ?? []).filter((card) =>
        (card.project_id === undefined || card.project_id === agentId)
        && (activeLeadId === null ? (card.lead_id ?? null) === null : card.lead_id === activeLeadId))
      : []),
    [approvals, writable, agentId, activeLeadId],
  );
  const openApprovals = useMemo(() => scopedApprovals.filter((c) => c.state === 'open'), [scopedApprovals]);
  const rootOpenDecisions = useMemo(
    () => (approvals ?? []).filter((c) => c.state === 'open' && (c.project_id === undefined || c.project_id === agentId) && (c.lead_id ?? null) === null).length,
    [approvals, agentId],
  );

  const { messages, changes, sending, sendingAttachments, sendingReferences, summary, loaded, focus } = useLiveState();
  const focused = focus?.project === agentId && (focus.lead ?? null) === activeLeadId && focus.segment === shownSegment;
  const ready = loaded && meta.data !== undefined && focused;

  const rows = useMemo(
    () => inView(messages.values(), agentId, shownSegment, writable, activeLeadId),
    [messages, agentId, shownSegment, writable, activeLeadId],
  );

  const items = useMemo(
    () => conversationItems({
      messages: rows,
      changes,
      approvals: scopedApprovals,
      sending: writable ? sending : null,
      sendingAttachments: writable ? sendingAttachments : [],
      sendingReferences: writable ? sendingReferences : [],
    }),
    [rows, changes, scopedApprovals, sending, sendingAttachments, sendingReferences, writable],
  );

  const busy = useMemo(() => rows.some((row) => row.state === 'processing'), [rows]);
  const canStartNewTopic = Boolean(meta.data) && writable && !archived && !busy && rows.length > 0;

  const projectRouter = serviceState?.router.projects?.find(
    (each) => each.project_id === agentId && (each.lead_id ?? null) === activeLeadId,
  );
  const machineLead = activeLead?.placement_mode === 'machine' && activeLead.state === 'active' ? activeLead : null;
  const remoteNotice = machineLead?.remote_notice ?? null;
  const fatalRouterError = serviceState
    ? (serviceState.router.host_error
      ?? (machineLead ? machineLead.error : (projectRouter?.error ?? activeLead?.error))
      ?? (!machineLead && (activeLead?.router_account ?? agent?.router?.account ?? null) === null ? serviceState.router.error : null))
    : (meta.data?.router_error ?? activeLead?.error ?? null);

  async function handleNewTopicConfirm(): Promise<void> {
    if (!canStartNewTopic || newTopicBusy) return;
    setNewTopicBusy(true);
    setProblem(null);
    try {
      await post(`/api/projects/${encodeURIComponent(agentId)}/new-topic`, activeLeadId ? { lead_id: activeLeadId } : undefined);
      setAskedSegment(null);
      setConfirmNewTopic(false);
      await client.invalidateQueries({ queryKey: [PAGE, 'conversation', agentId] });
    } catch (err) {
      setProblem(messageOf(err));
    } finally {
      setNewTopicBusy(false);
    }
  }

  async function wakeActiveLead(): Promise<void> {
    if (!activeLead || wakingLead) return;
    setWakingLead(true);
    setProblem(null);
    try {
      await post(`/api/projects/${encodeURIComponent(agentId)}/leads/${encodeURIComponent(activeLead.id)}/activate`, {});
      await Promise.all([
        client.invalidateQueries({ queryKey: [PAGE, 'project-leads', agentId] }),
        client.invalidateQueries({ queryKey: [PAGE, 'conversation', agentId] }),
      ]);
    } catch (err) {
      setProblem(messageOf(err));
    } finally {
      setWakingLead(false);
    }
  }

  async function retryRemoteLead(): Promise<void> {
    if (!machineLead || retryingLead) return;
    setRetryingLead(true);
    setProblem(null);
    try {
      await post(`/api/projects/${encodeURIComponent(agentId)}/leads/${encodeURIComponent(machineLead.id)}/retry`);
      await Promise.all([
        client.invalidateQueries({ queryKey: stateQuery.queryKey }),
        client.invalidateQueries({ queryKey: projectTeamQuery(agentId).queryKey }),
      ]);
    } catch (err) {
      setProblem(messageOf(err));
    } finally {
      setRetryingLead(false);
    }
  }

  async function retryUnverified(messageId: string): Promise<void> {
    if (retryingMsgId) return;
    setRetryingMsgId(messageId);
    setProblem(null);
    try {
      await post(`/api/projects/${encodeURIComponent(agentId)}/messages/${encodeURIComponent(messageId)}/retry`);
      await Promise.all([
        client.invalidateQueries({ queryKey: [PAGE, 'conversation', agentId] }),
        client.invalidateQueries({ queryKey: stateQuery.queryKey }),
      ]);
    } catch (err) {
      setProblem(messageOf(err));
    } finally {
      setRetryingMsgId(null);
    }
  }

  async function restartRouter(): Promise<void> {
    if (restartingRouter) return;
    setRestartingRouter(true);
    setProblem(null);
    try {
      await post('/api/router/restart');
      await Promise.all([
        client.invalidateQueries({ queryKey: stateQuery.queryKey }),
        client.invalidateQueries({ queryKey: [PAGE, 'conversation', agentId] }),
      ]);
    } catch (err) {
      setProblem(messageOf(err));
    } finally {
      setRestartingRouter(false);
    }
  }

  const quoteToMain = useCallback((quote: { source: string; sourceKey?: QuoteSourceKey; excerpt: string }): boolean => {
    if (!writable || archived) return false;
    const ok = live.addQuote(quote, agentId, activeLeadId);
    if (!ok) {
      live.showError(t('quote.trayFull', { max: MAX_COMPOSER_QUOTES }));
      return false;
    }
    setFocusSignal((n) => n + 1);
    return true;
  }, [writable, archived, live, agentId, activeLeadId, t]);

  const handleSelectionQuote = useCallback((selection: SelectedExcerpt) => {
    quoteToMain({
      source: selection.source,
      ...(selection.sourceKey ? { sourceKey: selection.sourceKey } : {}),
      excerpt: selection.excerpt,
    });
  }, [quoteToMain]);

  const handleSelectionSideAsk = useCallback((selection: SelectedExcerpt) => {
    setSideAskQuote({ source: selection.source, excerpt: selection.excerpt });
    setSideAskOpen(true);
  }, []);

  const agentName = agent?.name ?? meta.data?.project.name ?? t('v1.project.defaultTitle');
  const speakerName = activeLead?.name ?? agentName;

  // Enforce center >= 420px strictly whenever showing right inspector or 340px companion rail.
  const canFitCompanion = workspaceWidth >= MIN_CENTER_WIDTH + COMPANION_WIDTH;
  const maxInspector = Math.max(360, workspaceWidth - MIN_CENTER_WIDTH);
  const canFitInspector = Boolean(selectedTaskId) && workspaceWidth >= MIN_CENTER_WIDTH + 360;
  const effectiveInspectorW = Math.min(inspectorMax ? INSPECTOR_MAX_WIDTH : INSPECTOR_WIDTH, maxInspector);

  return (
    <div
      ref={workspaceRef}
      data-slot="v1-chat-page"
      data-topology={leads.length > 0 ? 'orchestrated' : 'direct'}
      className="flex min-h-0 min-w-0 flex-1 overflow-clip bg-[var(--surface-primary)]"
    >
      {/* Center Primary Conversation Column (strictly >= 420px) */}
      <div className="flex min-h-0 min-w-[420px] flex-1 flex-col overflow-clip">
        {/* Adaptive 38px Sub-Lead Capsule Strip (ZERO DOM when leads.length === 0!) */}
        <V1LeadCapsuleBar
          agentId={agentId}
          leads={leads}
          root={rootRuntime}
          activeLeadId={activeLeadId}
          rootBusy={activeLeadId === null && busy}
          rootOpenDecisions={rootOpenDecisions}
          onSelectLead={selectLead}
        />

        {/* Pinned Pending Decisions Strip (when open approvals exist) */}
        {openApprovals.length > 0 ? (
          <div
            role="status"
            className="flex flex-none flex-wrap items-center justify-between gap-2 border-b border-[var(--border-subtle)] bg-[var(--state-waiting-soft)] px-4 py-1.5 text-xs"
          >
            <div className="flex flex-wrap items-center gap-2">
              <span className="inline-flex items-center gap-1.5 font-medium text-[var(--state-waiting)]">
                <CircleHelp className="size-3.5" aria-hidden="true" />
                <span>{t('v1.chat.pinnedDecisions', { count: openApprovals.length })}</span>
              </span>
              {openApprovals.map((card) => {
                const cd = card.mode === 'default_timeout' ? formatAutoProceedRemaining(card.auto_proceed_at, t) : null;
                return (
                  <button
                    key={card.id}
                    type="button"
                    onClick={() => document.getElementById(`approval-${card.id}`)?.scrollIntoView({ behavior: 'smooth', block: 'center' })}
                    className="inline-flex max-w-[220px] cursor-pointer items-center gap-1 rounded-full border border-[var(--waiting-border)] bg-[var(--surface-primary)] px-2.5 py-0.5 text-[11px] font-medium text-[var(--fg-primary)]"
                  >
                    <span className="truncate">{card.task_title || speakerName}</span>
                    {cd ? <span className="text-[10px] text-[var(--state-waiting)]">· {cd}</span> : null}
                  </button>
                );
              })}
            </div>
            <Link
              to="/v1/inbox"
              className="text-[11px] font-medium text-[var(--fg-primary)] no-underline hover:underline"
            >
              {t('v1.chat.pinnedDecisionsInbox')}
            </Link>
          </div>
        ) : null}

        {/* Editorial Scrollable Transcript (`max-w-[74ch]`) */}
        <PageScroll follow opens="latest" resetKey={`${agentId}:${activeLeadId ?? 'root'}:${shownSegment ?? ''}`}>
          <div className="mx-auto w-full max-w-[74ch] px-5 pt-6 pb-8">
            {problem ? (
              <p role="alert" className="mb-4 rounded-[var(--radius-v1-sm)] bg-[var(--state-failed-soft)] px-3 py-2 text-xs text-[var(--state-failed)]">
                {problem}
              </p>
            ) : null}
            {meta.error ? (
              <p role="alert" className="mb-4 rounded-[var(--radius-v1-sm)] bg-[var(--state-failed-soft)] px-3 py-2 text-xs text-[var(--state-failed)]">
                {meta.error.message}
              </p>
            ) : null}

            {activeLead?.paused_at != null && activeLead.state !== 'retired' ? (
              <div
                role="status"
                data-slot="v1-chat-lead-paused"
                className="mb-4 flex items-center gap-2 rounded-[var(--radius-v1-md)] border border-[var(--waiting-border)] bg-[var(--state-waiting-soft)] px-3.5 py-2.5 text-xs text-[var(--state-waiting)]"
              >
                <Pause className="size-3.5 flex-none" aria-hidden="true" />
                <span>{t('v1.chat.leadPausedNotice', { name: activeLead.name })}</span>
              </div>
            ) : null}

            {activeLead?.state === 'dormant' ? (
              <div className="mb-4 flex items-center justify-between gap-3 rounded-[var(--radius-v1-md)] border border-[var(--waiting-border)] bg-[var(--state-waiting-soft)] px-3.5 py-2.5 text-xs text-[var(--state-waiting)]">
                <span>{t('v1.chat.leadDormantNotice', { name: activeLead.name })}</span>
                <V1Button size="xs" variant="secondary" disabled={wakingLead} onClick={() => void wakeActiveLead()}>
                  <Play className="size-3" aria-hidden="true" />
                  <span>{t('v1.chat.leadActivateBtn')}</span>
                </V1Button>
              </div>
            ) : null}

            {activeLead?.state === 'retired' ? (
              <p className="mb-4 rounded-[var(--radius-v1-sm)] bg-[var(--surface-subtle)] px-3.5 py-2 text-xs text-[var(--fg-secondary)]">
                {t('v1.chat.leadRetiredNotice', { name: activeLead.name })}
              </p>
            ) : !writable && meta.data ? (
              <p className="mb-4 rounded-[var(--radius-v1-sm)] bg-[var(--surface-subtle)] px-3.5 py-2 text-xs text-[var(--fg-secondary)]">
                {t('v1.chat.readOnlyNotice')}
              </p>
            ) : null}

            <div role="log" aria-label={t('v1.project.tabChat')} className="flex flex-col gap-6">
              {writable && summary ? (
                <p className="text-center text-[11px] text-[var(--fg-faint)]">{summary}</p>
              ) : null}

              {ready ? items.map((item) => (
                <V1MessageItem
                  key={item.key}
                  item={item}
                  agentId={agentId}
                  speakerName={speakerName}
                  liveTasks={liveTasks}
                  onSelectTask={(tid) => selectTask(tid)}
                  onQuote={writable && !archived ? quoteToMain : undefined}
                  onRetry={writable && !archived ? retryUnverified : undefined}
                  retryingMessageId={writable && !archived ? retryingMsgId : null}
                  empty={(
                    <div className="mx-auto my-16 max-w-md text-center">
                      <h2 className="text-base font-semibold tracking-[-0.015em] text-[var(--fg-primary)]">
                        {t('v1.chat.emptyTitle', { name: speakerName })}
                      </h2>
                      <p className="mt-2 text-xs leading-relaxed text-[var(--fg-secondary)]">
                        {t('v1.chat.emptyDesc')}
                      </p>
                    </div>
                  )}
                />
              )) : (
                <div className="flex flex-col gap-5 py-8" aria-hidden="true">
                  <div className="ml-auto h-10 w-2/5 rounded-xl bg-[var(--surface-muted)]" />
                  <div className="h-20 w-4/5 rounded-xl bg-[var(--surface-subtle)]" />
                </div>
              )}
            </div>
          </div>
        </PageScroll>

        {/* Bottom Status Callouts (Fatal Router / Remote Lead Offline / Archived) + Composer */}
        {archived ? (
          <div className="flex-none border-t border-[var(--border-subtle)] bg-[var(--surface-subtle)] px-5 py-3 text-center text-xs text-[var(--fg-secondary)]">
            {t('v1.chat.archivedNotice')}
          </div>
        ) : meta.data?.writable !== false ? (
          <>
            {writable && fatalRouterError ? (
              <div className="mx-auto w-full max-w-[74ch] flex-none px-5 pt-2">
                <div role="alert" className="flex flex-wrap items-center justify-between gap-2 rounded-[var(--radius-v1-md)] border border-[var(--failed-border)] bg-[var(--state-failed-soft)] px-3.5 py-2 text-xs text-[var(--state-failed)]">
                  <div className="flex min-w-0 flex-1 flex-wrap items-center gap-2">
                    {/* i18n-ignore */}
                    {/breaker_open|BREAKER_OPEN|熔断/i.test(fatalRouterError) ? (
                      <V1Badge tone="failed">
                        <ShieldAlert className="size-3" aria-hidden="true" />
                        <span>{t('v1.chat.breakerNoticeBadge')}</span>
                      </V1Badge>
                    ) : null}
                    <span className="font-semibold">{t('v1.chat.routerStoppedTitle')}</span>
                    <span className="wrap-anywhere">{fatalRouterError}</span>
                  </div>
                  <div className="flex flex-none items-center gap-2">
                    <V1Button
                      size="xs"
                      variant="secondary"
                      disabled={restartingRouter || Boolean(serviceState?.router.restarting)}
                      onClick={() => void restartRouter()}
                    >
                      <RotateCcw className="size-3" aria-hidden="true" />
                      <span>{t('v1.chat.routerRestartBtn')}</span>
                    </V1Button>
                    <Link
                      to={`/v1/agents/${encodeURIComponent(agentId)}/settings`}
                      className="text-[11px] font-medium text-[var(--fg-primary)] no-underline hover:underline"
                    >
                      {t('v1.chat.routerSettingsLink')}
                    </Link>
                  </div>
                </div>
              </div>
            ) : null}

            {writable && machineLead && remoteNotice ? (
              <div className="mx-auto w-full max-w-[74ch] flex-none px-5 pt-2">
                <div role="status" className="flex flex-wrap items-center justify-between gap-2 rounded-[var(--radius-v1-md)] border border-[var(--waiting-border)] bg-[var(--state-waiting-soft)] px-3.5 py-2 text-xs text-[var(--state-waiting)]">
                  <span className="min-w-0 flex-1 wrap-anywhere">{remoteNotice.message}</span>
                  <V1Button size="xs" variant="secondary" disabled={retryingLead} onClick={() => void retryRemoteLead()}>
                    {t('v1.chat.leadRetryBtn')}
                  </V1Button>
                </div>
              </div>
            ) : null}

            <V1ChatComposer
              agentId={agentId}
              agentName={agentName}
              leadId={activeLeadId}
              leadName={activeLead?.name ?? null}
              enabled={writable && focused}
              busy={writable && busy}
              focusSignal={focusSignal}
              segments={meta.data?.segments ?? []}
              currentSegmentId={shownSegment}
              canStartNewTopic={canStartNewTopic}
              sideAskOpen={sideAskOpen}
              companionOpen={companionOpen}
              onSelectSegment={(seg) => setAskedSegment(seg)}
              onRequestNewTopic={() => setConfirmNewTopic(true)}
              onToggleSideAsk={() => setSideAskOpen((prev) => !prev)}
              onToggleCompanion={() => setCompanionOpen((prev) => !prev)}
            />
          </>
        ) : null}
      </div>

      {/* On-Demand Task Inspector (when clicking a receipt card or companion workline) OR 340px Companion Rail */}
      {canFitInspector && selectedTaskId ? (
        <V1WorkInspector
          taskId={selectedTaskId}
          taskSummary={liveTasks.get(selectedTaskId)}
          accountsPage={accountsPage}
          width={effectiveInspectorW}
          maximized={inspectorMax}
          activeTab={inspectorTab}
          onTabChange={setInspectorTab}
          onToggleMaximize={() => setInspectorMax((prev) => !prev)}
          onClose={() => selectTask(null)}
        />
      ) : companionOpen && canFitCompanion ? (
        <V1ChatCompanionRail
          agentId={agentId}
          leadId={activeLeadId}
          selectedTaskId={selectedTaskId}
          onSelectTask={(tid) => selectTask(tid)}
          onAttachFile={writable && !archived ? (file) => live.addAttachment(file, activeLeadId) : undefined}
          onClose={() => setCompanionOpen(false)}
        />
      ) : null}

      <SelectionQuotePopover
        rootRef={workspaceRef}
        onQuote={handleSelectionQuote}
        onSideAsk={handleSelectionSideAsk}
      />

      <SideAskDrawer
        projectId={agentId}
        leadId={activeLeadId}
        open={sideAskOpen}
        initialQuote={sideAskQuote}
        onClose={() => setSideAskOpen(false)}
        onPromoteToMain={quoteToMain}
      />

      <V1ConfirmDialog
        open={confirmNewTopic}
        title={t('v1.chat.composerNewTopicTitle')}
        description={t('v1.chat.composerNewTopicDesc')}
        confirmLabel={t('v1.chat.composerNewTopicConfirm')}
        busy={newTopicBusy}
        onConfirm={handleNewTopicConfirm}
        onClose={() => { if (!newTopicBusy) setConfirmNewTopic(false); }}
      />
    </div>
  );
}
