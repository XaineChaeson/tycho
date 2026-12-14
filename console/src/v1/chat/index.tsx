import { ConversationTranscript } from './conversation-transcript';
import { composerReferenceKey, composerReferenceDisplayName } from '@shared/composer-references.ts';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { ArrowUpRight, ChevronRight, PanelRightClose, PanelRightOpen, Pause, Play, RotateCcw, ShieldAlert } from 'lucide-react';
import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Link, useLocation, useSearchParams } from 'react-router';
import { formatAutoProceedRemaining } from '@/components/approval-card';
import { EarlierMessages } from './earlier-messages';
import { PageScroll } from '@/components/page-scroll';
import { SelectionQuotePopover, type SelectedExcerpt } from '@/components/selection-quote-popover';
import { SideAskDrawer, type SideAskQuote } from '@/components/side-ask-drawer';
import { ApiError, messageOf, post, put } from '@/lib/api';
import { isConfirmedTurnState } from '@/lib/conversation';
import { useI18n } from '@/lib/i18n';
import { useLive, useLiveState } from '@/lib/live-context';
import { isTerminalTaskState } from '@shared/task-semantics.ts';
import { sanitizeRouterBannerError } from '@shared/router-tools.ts';
import { accountsOnlyQuery, settingsQuery, accountsQuery, approvalsQuery, conversationMetaQuery, PAGE, projectTeamQuery, stateQuery, tasksQuery } from '@/lib/queries';
import { MAX_COMPOSER_QUOTES, type QuoteSourceKey } from '@/lib/quotes';
import { FileReferenceTarget } from '@/components/file-reference-action';
import { MAX_ATTACHMENTS } from '@/lib/file-reference';
import { FileReferenceHandoff } from './file-reference-handoff';
import type { Conversation, Message, Segment, Task, ProjectFileSummary } from '@/lib/types';
import { useV1Agent } from '../agent-workspace.tsx';
import { humanizeDisplayPath, V1Badge, V1Button, V1ConfirmDialog, V1ResizeHandle } from '../primitives.tsx';
import { TaskDetailPane } from '../task-detail-pane.tsx';
import { AttachmentPreviewGroup, AttachmentPreviewLog } from '@/components/attachment-preview-group';
import { ChatAttachment } from './attachment';
import { RouterActivity } from './router-activity.tsx';
import { Sheet, SheetContent } from '@/components/ui/dialog';
import { V1ChatCompanionRail } from './companion-rail.tsx';
import { CurrentChatLink } from './current-chat-link.tsx';
import { ChatChoice,chatChoiceUrl,TopicHistory } from './chat-choice';
import { V1ChatComposer } from './composer.tsx';
import { V1LeadCapsuleBar } from './lead-capsule-bar.tsx';
import { V1MessageItem } from './message-item.tsx';

const MIN_CENTER_WIDTH = 420;
const COMPANION_MIN = 320;
const COMPANION_STORAGE = 'tycho.chat.companion.width';
const INSPECTOR_WIDTH = 520;
const INSPECTOR_MAX_WIDTH = 840;

function inView(
  rows: Iterable<Message>,
  agentId: string,
  segment: string | null,
  writable: boolean,
  leadId: string | null,
  linked: string[] = [],
): Message[] {
  const all = [...rows];
  const mine = (row: Message): boolean => {
    if (row.project_id != null && row.project_id !== agentId) return false;
    if (row.basis === 'legacy') return false;
    if (row.segment_id == null) {
      if ((row.lead_id ?? null) !== leadId) return false;
      return writable || row.project_id == null;
    }
    return row.segment_id === segment || (writable && linked.includes(row.segment_id));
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
      if (row.segment_id != null) return row.segment_id === segment || (writable && linked.includes(row.segment_id));
      if (row.lead_id !== undefined && (row.lead_id ?? null) !== leadId) return false;
      const target = row.external_id.slice('reply:'.length);
      return inbound.has(target) || turns.has(target);
    }
    return mine(row);
  });
}

export default function V1AgentChatPage() {
  const { agentId } = useV1Agent();
  return <AgentConversation key={agentId} />;
}

function AgentConversation() {
  const { agentId, agent, headerActions } = useV1Agent();
  const { t } = useI18n();
  const live = useLive();
  const client = useQueryClient();
  const [params, setParams] = useSearchParams();
  const workspaceRef = useRef<HTMLDivElement | null>(null);
  const [workspaceWidth, setWorkspaceWidth] = useState(1200);
  const [problem, setProblem] = useState<string | null>(null);
  const [railChoice, setRailChoice] = useState<boolean | null>(null);
  const toggleRef = useRef<HTMLButtonElement>(null);
  const [railWidth, setRailWidth] = useState<number | null>(() => {
    try {
      const saved = Number(localStorage.getItem(COMPANION_STORAGE));
      return Number.isFinite(saved) && saved >= COMPANION_MIN ? saved : null;
    } catch { return null; }
  });
  const [sideAskOpen, setSideAskOpen] = useState(false);
  const [sideAskQuote, setSideAskQuote] = useState<SideAskQuote | null>(null);
  const [focusSignal, setFocusSignal] = useState(0);
  const focusAfterRail = useRef(false);
  const [confirmNewTopic, setConfirmNewTopic] = useState(false);
  const [newTopicBusy, setNewTopicBusy] = useState(false);
  const [wakingLead, setWakingLead] = useState(false);
  const [retryingLead, setRetryingLead] = useState(false);
  const [retryingMsgId, setRetryingMsgId] = useState<string | null>(null);
  const [restartingRouter, setRestartingRouter] = useState(false);
  const [inspectorMax, setInspectorMax] = useState(false);

  const location=useLocation();
  const rawLead = params.get('lead');
  const activeLeadId = rawLead && rawLead !== 'root' ? rawLead : null;
  const askedSegment = params.get('segment') || null;
  const currentParams = new URLSearchParams(params);
  currentParams.delete('segment');
  const currentChat = `/agents/${encodeURIComponent(agentId)}/chat` + (currentParams.size ? '?' + currentParams : '');
  const selectedTaskId = params.get('thread') || params.get('task') || null;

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
  const activeLead = useMemo(
    () => (activeLeadId ? teamRes.data?.leads.find((l) => l.id === activeLeadId) ?? null : null),
    [teamRes.data?.leads, activeLeadId],
  );

  const selectLead = useCallback((nextLeadId: string | null) => {
    setSideAskOpen(false);
    setSideAskQuote(null);
    setProblem(null);
    setParams((prev) => {
      const next = new URLSearchParams(prev);
      next.delete('segment');
      next.delete('task');
      next.delete('thread');
      if (nextLeadId) next.set('lead', nextLeadId);
      else next.delete('lead');
      return next;
    }, { replace: true });
  }, [setParams]);

  const selectTask = useCallback((taskId: string | null) => {
    setInspectorMax(false);
    setParams((prev) => {
      const next = new URLSearchParams(prev);
      next.delete('task');
      if (taskId) next.set('thread', taskId);
      else next.delete('thread');
      return next;
    }, { replace: true });
  }, [setParams]);

  const meta = useQuery(conversationMetaQuery(agentId, activeLeadId, askedSegment));

  const shownSegment = meta.data?.segment ?? null;
  const writable = !askedSegment && (meta.data?.writable ?? false);
  function selectSegment(segment: string | null,message?:string) {
    const next = new URLSearchParams(currentParams);
    if (segment && !meta.data?.segments.some(item => item.id === segment && item.state === 'current')) {
      next.set('segment', segment);
    }
    setParams(next, { state: { message, fromTopicPicker: next.has('segment'), focusTopicPicker: !message&&!next.has('segment') } });
  }
  const archived = agent !== undefined ? agent.archived_at != null : meta.data?.project.archived_at != null;

  useEffect(() => {
    if (meta.data) {
      const first = meta.data.segments.reduce<Segment | undefined>((earliest, item) =>
        !earliest || item.seq < earliest.seq ? item : earliest, undefined);
      live.focusOn({ project: agentId, segment: shownSegment, lead: activeLeadId }, first?.id);
    }
  }, [live, agentId, meta.data, shownSegment, activeLeadId]);

  useEffect(() => () => live.focusOn(null), [live]);

  const { data: listing } = useQuery(tasksQuery);
  const { data: approvals } = useQuery(approvalsQuery);
  const { data: serviceState } = useQuery(stateQuery);
  const { data: accountsPage } = useQuery({ ...accountsQuery, enabled: Boolean(selectedTaskId), retry: false });

  const liveTasks = useMemo(() => {
    const map = new Map<string, Task>();
    for (const item of [...(listing?.tasks ?? []), ...(listing?.children ?? [])]) {
      map.set(item.id, item);
    }
    return map;
  }, [listing?.tasks, listing?.children]);

  const projectApprovals = useMemo(() => (approvals ?? [])
    .filter(card => card.project_id === undefined || card.project_id === agentId)
    .map(card => {
      const task = card.task_id && liveTasks.get(card.task_id);
      return task && task.state !== card.task_state ? { ...card, task_state: task.state } : card;
    }), [approvals, agentId, liveTasks]);
  const scopedApprovals = useMemo(
    () => (writable
      ? projectApprovals.filter(card => (card.lead_id ?? null) === activeLeadId)
      : []),
    [projectApprovals, writable, activeLeadId],
  );
  const pending = projectApprovals.filter(card => card.state === 'open' && !isTerminalTaskState(card.task_state ?? ''));
  const openApprovals = writable ? pending.filter(card => (card.lead_id ?? null) === activeLeadId) : [];
  const pendingByLead = new Map<string | null, number>();
  for (const card of pending) {
    const lead = card.lead_id ?? null;
    pendingByLead.set(lead, (pendingByLead.get(lead) ?? 0) + 1);
  }

  const { draft, references, attachments, quotes, messages, changes, routerSteps, sending, sendingAttachments, sendingReferences, summary, loaded, focus } = useLiveState();
  const focused = focus?.project === agentId && (focus.lead ?? null) === activeLeadId && focus.segment === shownSegment;
  const ready = loaded && meta.data !== undefined && focused;

  const rows = useMemo(
    () => inView(messages.values(), agentId, shownSegment, writable, activeLeadId,meta.data?.linked),
    [messages, agentId, shownSegment, writable, activeLeadId,meta.data?.linked],
  );

  const conversation = useMemo(
    () => ({
      messages: rows,
      changes,
      approvals: scopedApprovals,
      sending: writable ? sending : null,
      sendingAttachments: writable ? sendingAttachments : [],
      sendingReferences: writable ? sendingReferences : [],
    }),
    [rows, changes, scopedApprovals, sending, sendingAttachments, sendingReferences, writable],
  );

  const processing = ready ? rows.find(row => row.direction === 'in' && row.state === 'processing') : undefined;
  const busy = processing !== undefined;
  const turnId = processing?.turn_message_id || processing?.id;
  const [inlineActivityNode, setInlineActivityNode] = useState<HTMLDivElement | null>(null);
  const [compactNode, setCompactNode] = useState<HTMLDivElement | null>(null);
  const [inlineVisible, setInlineVisible] = useState(false);
  useEffect(() => {
    setInlineVisible(false);
    if (!inlineActivityNode || typeof IntersectionObserver === 'undefined') return;
    const observer = new IntersectionObserver(([entry]) => setInlineVisible(Boolean(entry?.isIntersecting)), {
      root: inlineActivityNode.closest('[data-scroll]'),
    });
    observer.observe(inlineActivityNode);
    return () => observer.disconnect();
  }, [inlineActivityNode]);
  const activity = turnId ? {
    messageId: turnId, steps: routerSteps.get(turnId),
    replying: rows.some(row => row.direction === 'out' && row.external_id === 'reply:' + turnId && row.final === 0 && row.text),
    count: changes.get(turnId)?.steps?.count ?? 0,
    since: (activeLeadId ? activeLead : rootRuntime)?.busy_since ?? changes.get(turnId)?.steps?.started_at ?? null,
  } : null;
  const canStartNewTopic = Boolean(meta.data) && writable && !archived && !busy && rows.length > 0;
  const scrollOutput = useMemo(() => ({ conversation, steps: routerSteps.get(turnId ?? '') }), [conversation, routerSteps, turnId]);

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
  const routerErrorInfo = fatalRouterError ? sanitizeRouterBannerError(fatalRouterError) : null;
  const routerErrorSummary = routerErrorInfo ? routerErrorInfo.text.trim().replace(/\s+/g, ' ') : '';
  const routerErrorDetail = routerErrorInfo
    ? (routerErrorInfo.detail ? `${routerErrorInfo.text}\n\n${routerErrorInfo.detail}` : fatalRouterError!)
    : '';
  const isLongRouterError = Boolean(
    routerErrorInfo && (routerErrorInfo.detail || routerErrorInfo.text.includes('\n') || routerErrorSummary.length > 72),
  );

  async function handleNewTopicConfirm(): Promise<void> {
    if (!canStartNewTopic || newTopicBusy) return;
    setNewTopicBusy(true);
    setProblem(null);
    try {
      const { segment, model_selection } = await post<{ segment: Segment; model_selection?: Conversation['model_selection'] }>(`/api/projects/${encodeURIComponent(agentId)}/new-topic`, activeLeadId ? { lead_id: activeLeadId } : undefined);
      const current = conversationMetaQuery(agentId, activeLeadId);
      await client.cancelQueries({ queryKey: current.queryKey, exact: true });
      client.setQueryData<Conversation>(current.queryKey, previous => previous?.segment !== shownSegment ? previous : ({
        ...previous, segment: segment.id, model_selection, writable: true, linked: [],
        segments: [...previous.segments.filter(item => item.id !== segment.id).map(item =>
          item.state === 'current' ? { ...item, state: 'closed' as const } : item), segment],
      }));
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

  const handleSelectionSideAsk = useCallback((selection: SelectedExcerpt) => {
    setSideAskQuote({ source: selection.source, excerpt: selection.excerpt });
    setSideAskOpen(true);
  }, []);

  const agentName = agent?.name ?? meta.data?.project.name ?? t('v1.project.defaultTitle');
  const explicitAccount = activeLead?.router_account ?? agent?.router?.account;
  const defaults = useQuery({ ...settingsQuery, enabled: Boolean(agent) && !explicitAccount, refetchInterval: false });
  const quota = useQuery({ ...accountsOnlyQuery, refetchInterval: false });
  const defaultValue = (key: string) => String(defaults.data?.settings?.find(row => row.key === key)?.value ?? '');
  const accountId = explicitAccount ?? defaultValue('router.account');
  const accountName = (agent?.router?.account === accountId ? agent.router.account_name : null)
    || agent?.router_candidates?.find(row => row.id === accountId)?.name
    || quota.data?.router_subscriptions?.find(row => row.id === accountId)?.name
    || quota.data?.accounts?.find(row => row.id === accountId)?.name
    || quota.data?.logical_accounts?.find(row => row.member_login_ids.includes(accountId))?.name;
  const fallbackAccount = accountId || defaults.isError ? t('core.home.unknownLogin')
    : defaults.isPending ? t('common.loading') : t('acct.usage.hostLogin');
  const choiceUrl=chatChoiceUrl(agentId,activeLeadId);
  const [linking,setLinking]=useState(false);
  const linked=!!askedSegment&&meta.data?.linked?.includes(askedSegment);
  const currentTopic=meta.data?.segments.find(row=>row.state==='current')?.id;
  async function linkHistory(){
    if(linking||!askedSegment||!currentTopic)return;
    setLinking(true);
    try{
      await put(choiceUrl,{topic:currentTopic,history:askedSegment,link:!linked});
      await client.invalidateQueries({queryKey:[PAGE,'conversation',agentId]});
      selectSegment(null);
    }catch(err){live.showError(messageOf(err));}
    finally{setLinking(false);}
  }
  const speakerName = activeLead?.name ?? agentName;

  // Enforce center >= 420px strictly whenever showing right inspector or 340px companion rail.
  const canFitCompanion = workspaceWidth >= MIN_CENTER_WIDTH + COMPANION_MIN + 8;
  const companionOpen = !selectedTaskId && (railChoice ?? canFitCompanion);
  const companionSheetOpen = companionOpen && !canFitCompanion;
  const maxRailWidth = Math.min(520, workspaceWidth - MIN_CENTER_WIDTH - 8);
  const effectiveRailWidth = Math.max(COMPANION_MIN, Math.min(maxRailWidth, railWidth ?? Math.round(workspaceWidth * 0.3)));
  function saveRailWidth(next: number | null) {
    setRailWidth(next);
    try {
      if (next === null) localStorage.removeItem(COMPANION_STORAGE);
      else localStorage.setItem(COMPANION_STORAGE, String(next));
    } catch { /* Storage can be unavailable in private browsing. */ }
  }
  const toggleCompanion = useCallback(() => {
    if (selectedTaskId) selectTask(null);
    setRailChoice(!companionOpen);
  }, [companionOpen, selectedTaskId, selectTask]);
  const closeCompanion = () => {
    setRailChoice(false);
    // A mounted sheet would pull focus back. Its onCloseAutoFocus owns the return.
    if (canFitCompanion) toggleRef.current?.focus();
  };
  useEffect(() => {
    function shortcut(e: KeyboardEvent) {
      if ((e.ctrlKey || e.metaKey) && e.altKey && e.code === 'KeyB') {
        e.preventDefault();
        toggleCompanion();
        if (!companionSheetOpen) toggleRef.current?.focus();
      }
    }
    window.addEventListener('keydown', shortcut);
    return () => window.removeEventListener('keydown', shortcut);
  }, [toggleCompanion, companionSheetOpen]);
  const maxInspector = Math.max(360, workspaceWidth - MIN_CENTER_WIDTH);
  const canFitInspector = Boolean(selectedTaskId) && workspaceWidth >= MIN_CENTER_WIDTH + 360;
  const effectiveInspectorW = Math.min(inspectorMax ? INSPECTOR_MAX_WIDTH : INSPECTOR_WIDTH, maxInspector);

  function attachFile(file: ProjectFileSummary) {
    if (!live.addAttachment(file, activeLeadId, shownSegment)) throw new Error(t('proj.chat.maxAttachments', { max: MAX_ATTACHMENTS }));
    const focus = live.getState().focus;
    if (focus?.project !== agentId || (focus.lead ?? null) !== activeLeadId || focus.segment !== shownSegment) return;
    if (companionSheetOpen) {
      focusAfterRail.current = true;
      setRailChoice(false);
      return;
    }
    setFocusSignal(value => value + 1);
  }

  const companion = <V1ChatCompanionRail agentId={agentId} leadId={activeLeadId}
    selectedTaskId={selectedTaskId} onSelectTask={selectTask}
    onClose={closeCompanion} />;

  return (
    <FileReferenceTarget project={agentId} attachments={attachments} focus={() => setFocusSignal(n => n + 1)} onAttach={focused && writable && !archived && sending === null ? attachFile : undefined} onError={live.showError}>
    <FileReferenceHandoff project={agentId} ready={focused && Boolean(meta.data)} />
    <div
      ref={workspaceRef}
      data-slot="v1-chat-page"
      data-topology={leads.length > 0 ? 'orchestrated' : 'direct'}
      className="@container/chat flex min-h-0 min-w-0 flex-1 overflow-clip bg-[var(--surface-primary)]"
    >
      {headerActions && createPortal(
        <button type="button" ref={toggleRef} aria-expanded={companionOpen} aria-controls="chat-companion"
          aria-label={t(companionOpen ? 'v1.chat.railClose' : 'v1.chat.railOpen')}
          title={t(companionOpen ? 'v1.chat.railClose' : 'v1.chat.railOpen')}
          aria-keyshortcuts="Control+Alt+B Meta+Alt+B" onClick={toggleCompanion}
          className="inline-flex h-8 items-center justify-center gap-1.5 rounded px-1.5 text-xs text-[var(--fg-secondary)] hover:bg-[var(--bg-hover)]">
          {companionOpen ? <PanelRightClose size={16} /> : <PanelRightOpen size={16} />}
          <span className="hidden @[800px]/header:inline">{t(companionOpen ? 'v1.chat.railClose' : 'v1.chat.railOpen')}</span>
        </button>, headerActions)}
      {/* Center Primary Conversation Column (strictly >= 420px) */}
      <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-y-auto">
        {/* Adaptive 38px Sub-Lead Capsule Strip (ZERO DOM when leads.length === 0!) */}
        <V1LeadCapsuleBar
          agentId={agentId}
          leads={leads}
          root={rootRuntime}
          activeLeadId={activeLeadId}
          rootBusy={activeLeadId === null && busy}
          pendingByLead={pendingByLead}
          onSelectLead={selectLead}
        />

        {(askedSegment || (meta.data && !writable && activeLead?.state !== 'retired')) && (
          <div className="sticky top-0 z-10 flex shrink-0 flex-wrap items-center justify-between gap-x-2 border-b border-[var(--border-subtle)] bg-[var(--surface-subtle)] px-3 py-1 sm:px-5">
            <div className="flex min-w-0 flex-wrap items-center gap-2 text-xs text-[var(--fg-secondary)]">
              <span>{t('v1.chat.readOnlyNotice')}</span>
              {ready && askedSegment && currentTopic && currentTopic!==askedSegment && !archived &&
                <V1Button size="xs" variant="secondary" disabled={linking} onClick={()=>void linkHistory()}>
                  {t(linked?'chat.unlink':'chat.link')} · {meta.data?.messages_total}
                </V1Button>}
            </div>
            {askedSegment && <CurrentChatLink to={currentChat} />}
          </div>
        )}

        {/* Pinned Pending Decisions Strip (compact single-row utility bar on desktop and mobile) */}
        {openApprovals.length > 0 ? (
          <div
            role="status"
            data-slot="v1-chat-pinned-decisions"
            className="flex flex-none items-center gap-2 border-b border-[var(--border-subtle)] bg-[var(--surface-subtle)] px-3 py-1.5 text-xs sm:px-4"
          >
            <span className="inline-flex flex-none items-center gap-1.5 rounded-full bg-[var(--state-waiting-soft)] px-2 py-0.5 text-[11.5px] font-medium whitespace-nowrap text-[var(--state-waiting)]">
              <span className="size-1.5 rounded-full bg-[var(--state-waiting-mark)]" aria-hidden="true" />
              <span>{t('v1.chat.pinnedDecisions', { count: openApprovals.length })}</span>
            </span>
            <div className="flex min-w-0 flex-1 items-center gap-1.5 overflow-x-auto [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
              {openApprovals.map((card) => {
                const cd = card.mode === 'default_timeout' ? formatAutoProceedRemaining(card.auto_proceed_at, t) : null;
                return (
                  <button
                    key={card.id}
                    type="button"
                    onClick={() => document.getElementById(`approval-${card.id}`)?.scrollIntoView({ behavior: 'smooth', block: 'center' })}
                    className="inline-flex max-w-[240px] flex-none cursor-pointer items-center gap-1.5 rounded-full border border-[var(--border-subtle)] bg-[var(--surface-elevated)] px-2.5 py-0.5 text-[11.5px] font-medium text-[var(--fg-primary)] transition-[background-color,border-color] duration-150 hover:border-[var(--border-strong)] hover:bg-[var(--bg-hover)]"
                  >
                    <span className="truncate">{humanizeDisplayPath(card.task_title || speakerName)}</span>
                    {cd ? <span className="hidden flex-none text-[10.5px] text-[var(--state-waiting)] tabular-nums sm:inline">· {cd}</span> : null}
                  </button>
                );
              })}
            </div>
            <Link
              to="/inbox"
              className="inline-flex flex-none items-center gap-0.5 text-[11.5px] font-medium whitespace-nowrap text-[var(--fg-secondary)] no-underline hover:text-[var(--accent)] hover:underline"
            >
              <span>{t('v1.chat.pinnedDecisionsInbox')}</span>
              <ArrowUpRight className="size-3" aria-hidden="true" />
            </Link>
          </div>
        ) : null}

        {/* Editorial Scrollable Transcript (`max-w-[960px]`) */}
        <div data-slot="v1-chat-transcript-frame" className="flex min-h-[min(220px,45dvh)] [@media(height<600px)]:min-h-20 min-w-0 flex-1 flex-col">
        <PageScroll follow opens="latest" output={scrollOutput} resetKey={`${agentId}:${activeLeadId ?? 'root'}:${shownSegment ?? ''}`}>
          <div className="mx-auto w-full min-w-0 max-w-[960px] px-3 pt-5 pb-8 sm:px-5">
            {problem ? (
              <p role="alert" className="mb-4 rounded-[var(--radius-v1-sm)] bg-[var(--state-failed-soft)] px-3 py-2 text-xs text-[var(--state-failed)]">
                {problem}
              </p>
            ) : null}
            {meta.error ? (
              <p role="alert" className="mb-4 rounded-[var(--radius-v1-sm)] bg-[var(--state-failed-soft)] px-3 py-2 text-xs text-[var(--state-failed)]">
                {askedSegment && meta.error instanceof ApiError && meta.error.status === 404
                  ? t('v1.chat.segmentMissing') : <>{t(meta.data ? 'w2.stale' : 'w2.loadError')} · {meta.error.message}</>}
                <V1Button size="xs" className="ml-2" onClick={() => void meta.refetch()}>{t('common.retry')}</V1Button>
              </p>
            ) : null}

            {teamRes.error && <p role="alert" className="mb-3 text-xs">{t(teamRes.data ? 'w2.stale' : 'w2.loadError')} · {teamRes.error.message}
              <V1Button size="xs" className="ml-2" onClick={() => void teamRes.refetch()}>{t('common.retry')}</V1Button></p>}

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
            ) : null}

            {focused && ready && <EarlierMessages key={location.key} anchor={location.state?.message} />}
            <AttachmentPreviewLog label={t('v1.project.tabChat')} className="flex min-w-0 flex-col gap-6 wrap-anywhere [&>*]:min-w-0 [&>*]:max-w-full">
              {writable && summary ? (
                <p className="text-center text-[11px] text-[var(--fg-faint)]">{summary}</p>
              ) : null}

              {ready ? <ConversationTranscript key={JSON.stringify([agentId, activeLeadId, shownSegment])}
                project={agentId} lead={activeLeadId} segment={meta.data?.segments.find(s => s.id === shownSegment)}
                writable={writable && !archived} conversation={conversation} messages={messages}>{group => {
                const item = group[0]!;
                if (group.length > 1) return (
                  <details key={item.key} className="text-xs text-[var(--fg-secondary)]">
                    <summary className="cursor-pointer py-1">{t('v1.chat.stateEvents', { n: group.length })}</summary>
                    <div className="grid gap-1 pt-1">{group.map(note => (
                      <V1MessageItem key={note.key} item={note} agentId={agentId} speakerName={speakerName} liveTasks={liveTasks} />
                    ))}</div>
                  </details>
                );
                return (
                  <Fragment key={item.key}>
                    <V1MessageItem
                      item={item}
                      processingTurn={turnId}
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
                    {activity && item.kind === 'mine' && item.messageId === (rows.some(r => r.id === turnId && r.direction === 'in') ? turnId : processing?.id)
                      ? <div ref={setInlineActivityNode} /> : null}
                  </Fragment>
                );
              }}</ConversationTranscript> : meta.error ? null : (
                <div className="flex flex-col gap-5 py-8" aria-hidden="true">
                  <div className="ml-auto h-10 w-2/5 rounded-xl bg-[var(--surface-muted)]" />
                  <div className="h-20 w-4/5 rounded-xl bg-[var(--surface-subtle)]" />
                </div>
              )}
            </AttachmentPreviewLog>
          </div>
        </PageScroll>
        </div>

        {activity && <RouterActivity key={activity.messageId} {...activity} inline={inlineActivityNode} compact={compactNode} />}
        {/* Bottom Status Callouts (Fatal Router / Remote Lead Offline / Archived) + Composer */}
        {archived ? (
          <div className="flex-none border-t border-[var(--border-subtle)] bg-[var(--surface-subtle)] px-5 py-3 text-center text-xs text-[var(--fg-secondary)]">
            {t('v1.chat.archivedNotice')}
          </div>
        ) : !askedSegment && meta.data?.writable !== false ? (
          <>
            {writable && fatalRouterError ? (
              <div
                data-slot="v1-chat-router-stopped"
                className="mx-auto w-full max-w-[960px] flex-none px-3 pt-1.5 sm:px-5 sm:pt-2"
              >
                <div
                  role="alert"
                  className="flex max-h-[36dvh] flex-col gap-2 overflow-y-auto rounded-[var(--radius-v1-md)] border border-[var(--failed-border)] bg-[var(--state-failed-soft)] px-3 py-2 text-xs text-[var(--state-failed)] sm:flex-row sm:items-start sm:justify-between sm:px-3.5"
                >
                  <div className="min-w-0 flex-1">
                    {isLongRouterError ? (
                      <details data-slot="v1-chat-router-error-details" className="group/err min-w-0">
                        <summary className="flex cursor-pointer list-none items-start gap-1.5 text-[var(--state-failed)] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--accent-focus)] [&::-webkit-details-marker]:hidden">
                          <ChevronRight className="mt-0.5 size-3.5 flex-none transition-transform duration-150 group-open/err:rotate-90" aria-hidden="true" />
                          <span className="min-w-0 flex-1">
                            <span className="inline-flex flex-wrap items-center gap-x-2 gap-y-1 align-baseline">
                              {/* i18n-ignore */}
                              {/breaker_open|BREAKER_OPEN|熔断/i.test(fatalRouterError) ? (
                                <V1Badge tone="failed">
                                  <ShieldAlert className="size-3" aria-hidden="true" />
                                  <span>{t('v1.chat.breakerNoticeBadge')}</span>
                                </V1Badge>
                              ) : null}
                              <span className="font-semibold">{t('v1.chat.routerStoppedTitle')}</span>
                              <span className="text-[11px] font-medium underline underline-offset-2 group-open/err:hidden">
                                {t('mach.cli.viewDetails')}
                              </span>
                              <span className="hidden text-[11px] font-medium underline underline-offset-2 group-open/err:inline">
                                {t('common.collapse')}
                              </span>
                            </span>
                            <span className="mt-0.5 line-clamp-1 group-open/err:hidden sm:line-clamp-2 wrap-anywhere">
                              {routerErrorSummary}
                            </span>
                          </span>
                        </summary>
                        <div className="mt-1.5 max-h-32 overflow-y-auto rounded-[var(--radius-v1-xs)] border border-[var(--failed-border)] bg-[var(--surface-primary)] px-2.5 py-1.5 font-mono text-[11px] leading-relaxed text-[var(--fg-primary)] whitespace-pre-wrap wrap-anywhere">
                          {routerErrorDetail}
                        </div>
                      </details>
                    ) : (
                      <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                        {/* i18n-ignore */}
                        {/breaker_open|BREAKER_OPEN|熔断/i.test(fatalRouterError) ? (
                          <V1Badge tone="failed">
                            <ShieldAlert className="size-3" aria-hidden="true" />
                            <span>{t('v1.chat.breakerNoticeBadge')}</span>
                          </V1Badge>
                        ) : null}
                        <span className="font-semibold">{t('v1.chat.routerStoppedTitle')}</span>
                        <span className="wrap-anywhere">{routerErrorSummary}</span>
                      </div>
                    )}
                  </div>
                  <div className="flex flex-none flex-wrap items-center gap-2 sm:pt-0.5">
                    <V1Button
                      size="xs"
                      variant="secondary"
                      className="h-auto min-h-[40px] px-2.5 py-1 sm:min-h-6 sm:px-2 pointer-coarse:min-h-[40px] pointer-coarse:px-3"
                      disabled={restartingRouter || Boolean(serviceState?.router.restarting)}
                      onClick={() => void restartRouter()}
                    >
                      <RotateCcw className="size-3" aria-hidden="true" />
                      <span>{t('v1.chat.routerRestartBtn')}</span>
                    </V1Button>
                    <Link
                      to={`/agents/${encodeURIComponent(agentId)}/settings`}
                      className="inline-flex min-h-[40px] items-center rounded-[var(--radius-v1-xs)] px-2 text-xs font-medium text-[var(--fg-primary)] no-underline hover:underline sm:min-h-6 sm:px-1.5 sm:text-[11px] pointer-coarse:min-h-[40px] pointer-coarse:px-2.5"
                    >
                      {t('v1.chat.routerSettingsLink')}
                    </Link>
                  </div>
                </div>
              </div>
            ) : null}

            {writable && machineLead && remoteNotice ? (
              <div className="mx-auto w-full max-w-[960px] flex-none px-5 pt-2">
                <div role="status" className="flex flex-wrap items-center justify-between gap-2 rounded-[var(--radius-v1-md)] border border-[var(--waiting-border)] bg-[var(--state-waiting-soft)] px-3.5 py-2 text-xs text-[var(--state-waiting)]">
                  <span className="min-w-0 flex-1 wrap-anywhere">{remoteNotice.message}</span>
                  <V1Button size="xs" variant="secondary" disabled={retryingLead} onClick={() => void retryRemoteLead()}>
                    {t('v1.chat.leadRetryBtn')}
                  </V1Button>
                </div>
              </div>
            ) : null}

            <div className="mx-auto flex w-full max-w-[960px] items-center justify-between gap-2 px-5 pt-1.5">
              <Link to={`/agents/${encodeURIComponent(agentId)}/settings`} className="wrap-anywhere text-[11px] text-[var(--fg-secondary)] hover:underline">
                {t('w3a.chat.responding')} · {accountName || fallbackAccount}
              </Link>
              {meta.data&&<TopicHistory key={choiceUrl} meta={meta.data} select={selectSegment}/>}
            </div>
            <V1ChatComposer
              agentId={agentId}
              agentName={agentName}
              leadId={activeLeadId}
              leadName={activeLead?.name ?? null}
              enabled={writable && focused}
              activity={writable && activity ? <div ref={setCompactNode} className={inlineVisible ? 'min-w-0 max-[839px]:hidden' : 'min-w-0'} /> : null}
              focusSignal={focusSignal}
              choice={<ChatChoice key={JSON.stringify([choiceUrl, shownSegment])} url={choiceUrl} topic={shownSegment}
                selection={meta.isSuccess && writable ? meta.data.model_selection : undefined} />}
              currentSegmentId={shownSegment}
              canStartNewTopic={canStartNewTopic}
              sideAskOpen={sideAskOpen}
              onRequestNewTopic={() => setConfirmNewTopic(true)}
              onToggleSideAsk={() => setSideAskOpen((prev) => !prev)}
            />
          </>
        ) : meta.data && focused && (draft || attachments.length || references.length || quotes.length) ? (
          <details className="max-h-[34dvh] shrink-0 overflow-y-auto border-t border-[var(--border-subtle)] px-4 py-2 text-xs">
            <summary className="cursor-pointer">{t('v1.chat.historicalDraft')}</summary>
            <p className="my-2 whitespace-pre-wrap break-words">{draft}</p>
            {references.map(item => <p key={composerReferenceKey(item)}>{composerReferenceDisplayName(item)}</p>)}
            {quotes.map(item => <blockquote key={item.id}>{item.excerpt} {item.reply}</blockquote>)}
            <AttachmentPreviewGroup projectId={agentId} files={attachments} draft>
              {attachments.map(file => <ChatAttachment key={file.id} projectId={agentId} file={file} draft />)}
            </AttachmentPreviewGroup>
          </details>
        ) : null}
        <SelectionQuotePopover key={JSON.stringify([agentId, activeLeadId, shownSegment])}
          rootRef={workspaceRef} onQuote={writable && focused && !archived ? quoteToMain : undefined} onSideAsk={handleSelectionSideAsk} />
      </div>

      {/* On-Demand Task Inspector (when clicking a receipt card or companion workline) OR 340px Companion Rail */}
      {selectedTaskId ? (
        <TaskDetailPane key={selectedTaskId} taskId={selectedTaskId} projectId={agentId} leadId={activeLeadId ?? undefined} sheet={!canFitInspector}
          taskSummary={liveTasks.get(selectedTaskId)} accountsPage={accountsPage}
          width={effectiveInspectorW} maximized={inspectorMax}
          onToggleMaximize={() => setInspectorMax(previous => !previous)} onClose={() => selectTask(null)} />
      ) : companionOpen ? (canFitCompanion ? (
        <>
          <V1ResizeHandle side="left" value={effectiveRailWidth} min={COMPANION_MIN} max={maxRailWidth}
            label={t('v1.chat.railWidth')} onResize={saveRailWidth} onReset={() => saveRailWidth(null)} className="mx-0 touch-none @max-[748px]/chat:hidden" />
          <div id="chat-companion" className="min-w-0 flex-none @max-[748px]/chat:hidden" style={{ width: effectiveRailWidth }}>{companion}</div>
        </>
      ) : (
        <Sheet open onOpenChange={open => { if (!open) closeCompanion(); }}>
          <SheetContent bodyOwnsHeader title={t('v1.chat.companionTabWork')} bodyClassName="p-0"
            onEscapeKeyDown={e => {
              // Another dialog can already have focus while this sheet still owns Escape.
              const dialog = e.target instanceof Element && e.target.closest('[role="dialog"]');
              if (e.isComposing || (dialog && !dialog.querySelector('#chat-companion'))) e.preventDefault();
            }}
            onCloseAutoFocus={e => {
              e.preventDefault();
              if (focusAfterRail.current) setFocusSignal(n => n + 1);
              else toggleRef.current?.focus();
              focusAfterRail.current = false;
            }}>
            <div id="chat-companion" className="h-full">{companion}</div>
          </SheetContent>
        </Sheet>
      )) : null}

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
    </FileReferenceTarget>
  );
}
