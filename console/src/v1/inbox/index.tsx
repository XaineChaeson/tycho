// Global Inbox (`#/v1/inbox`): Master-Detail triage workspace (left queue 340-400px + centered 74ch detail).
// Covers Decision cards (default_timeout, attribution, inline answer/override/close, run-lock),
// Waiting deliveries (artifact previews, accept/rework), Outbox failures (confirm/resend),
// and conditional Unassigned inbound messages (vanishes at 0, preserves selection on failure).
import { useQuery } from '@tanstack/react-query';
import {
  AlertTriangle,
  CheckCircle2,
  Clock,
  Inbox,
  MailWarning,
  Menu as MenuIcon,
  MessageSquarePlus,
  Search,
  Sparkles,
  ListFilter,
} from 'lucide-react';
import { useEffect, useMemo, useLayoutEffect, useRef, useState } from 'react';
import { useSearchParams } from 'react-router';
import {
  decisionAttribution,
  isTaskReadyForOwner,
  isTaskReviewHeld,
  isUnreviewedAiDecision,
} from '@shared/task-semantics.ts';
import { formatTime } from '@shared/time.ts';
import { api } from '@/lib/api';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/menu';
import { useI18n } from '@/lib/i18n';
import { activeProjects, archivedProjectIds } from '@/lib/projects';
import { approvalsQuery, configProposalsQuery, nodeJoinsQuery, overviewQuery, PAGE, projectsQuery, tasksQuery } from '@/lib/queries';
import type { Approval, Message, OutboxFailure, Project, Task } from '@/lib/types';
import { cn } from '@/lib/utils';
import {
  humanizeDisplayPath,
  moveTabFocus,
  V1Button,
  V1Badge,
  V1Empty,
  V1ResizeHandle,
  V1SectionLabel,
  V1StatusGlyph,
} from '../primitives.tsx';
import { MobileQuotaButton, useV1MobileNav } from '../mobile-nav.tsx';
import { DetailSurface } from '../task-detail-pane.tsx';
import { InboxDecisionDetail } from './decision-detail.tsx';
import { InboxDeliveryDetail } from './delivery-detail.tsx';
import {
  attributionBadgeOf,
  formatCountdownLabel,
  isUncertainDelivery,
  parseOutboxPayload,
  parseSelectionParam,
  selectionParamKey,
  type InboxFilterKind,
  type InboxSelection,
} from './inbox-model.ts';
import { InboxOperationDetail, operationTitle } from './operation-detail.tsx';
import { InboxOutboxDetail } from './outbox-detail.tsx';
import { InboxUnassignedDetail } from './unassigned-detail.tsx';

const QUEUE_WIDTH_KEY = 'tycho.v1.inboxQueueWidth';
const DEFAULT_QUEUE_WIDTH = 368;
const MIN_QUEUE_WIDTH = 340;
const MAX_QUEUE_WIDTH = 400;

function readQueueWidth(): number {
  try {
    const raw = localStorage.getItem(QUEUE_WIDTH_KEY);
    if (!raw) return DEFAULT_QUEUE_WIDTH;
    const n = Number(raw);
    if (!Number.isFinite(n)) return DEFAULT_QUEUE_WIDTH;
    return Math.max(MIN_QUEUE_WIDTH, Math.min(MAX_QUEUE_WIDTH, Math.round(n)));
  } catch {
    return DEFAULT_QUEUE_WIDTH;
  }
}

function writeQueueWidth(width: number): void {
  try {
    localStorage.setItem(QUEUE_WIDTH_KEY, String(width));
  } catch {
    // Ignore storage refusal.
  }
}

const unassignedQuery = {
  queryKey: [PAGE, 'unassigned'] as const,
  queryFn: async ({ signal }: { signal: AbortSignal }) =>
    (await api<{ messages: Message[] }>('/api/messages/unassigned', { signal })).messages,
};

function decisionSortRank(card: Approval): number {
  if (card.state === 'open') return 0;
  if (isUnreviewedAiDecision(card)) return 1;
  return 2;
}

export default function V1InboxPage() {
  const { t } = useI18n();
  const mobileNav = useV1MobileNav();
  const [params, setParams] = useSearchParams();

  const [queueWidth, setQueueWidth] = useState<number>(readQueueWidth);
  const [search, setSearch] = useState('');
  const [filtersEdited, setFiltersEdited] = useState(false);
  const [chosenByMsg, setChosenByMsg] = useState<Record<string, string>>({});
  const [bulkAgentId, setBulkAgentId] = useState('');
  const [nowMs, setNowMs] = useState(() => Date.now());

  const workspace = useRef<HTMLDivElement>(null);
  const [compact, setCompact] = useState(false);
  useLayoutEffect(() => {
    const el = workspace.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(([entry]) => setCompact(entry!.contentRect.width < 720));
    observer.observe(el);
    return () => observer.disconnect();
  }, []);
  const requestedFilter = params.get('filter') as InboxFilterKind | null;
  const agentFilter = params.get('agent') ?? '';
  const leadFilter = params.get('lead') ?? '';
  const selectedParam = parseSelectionParam(params.get('item'));

  useEffect(() => {
    const timer = window.setInterval(() => setNowMs(Date.now()), 30_000);
    return () => window.clearInterval(timer);
  }, []);

  const approvalsResult = useQuery(approvalsQuery);
  const { data: approvals = [] } = approvalsResult;
  const overviewResult = useQuery(overviewQuery);
  const { data: overview } = overviewResult;
  const tasksPageResult = useQuery(tasksQuery);
  const { data: tasksPage } = tasksPageResult;
  const projectsResult = useQuery(projectsQuery);
  const { data: projects = [] } = projectsResult;
  const unassignedResult = useQuery({ ...unassignedQuery, retry: false });
  const { data: unassigned = [] } = unassignedResult;

  const joins = useQuery(nodeJoinsQuery);
  const proposals = useQuery(configProposalsQuery);
  const sources = [joins, proposals, approvalsResult, overviewResult, tasksPageResult, projectsResult, unassignedResult];
  const pending = sources.some(q => q.isPending);
  const problem = sources.find(q => q.error);

  const shownAgents = useMemo(() => activeProjects(projects), [projects]);
  const archivedIds = useMemo(() => archivedProjectIds(projects), [projects]);
  const agentById = useMemo(() => new Map<string, Project>(projects.map((p) => [p.id, p])), [projects]);

  const kw = search.trim().toLowerCase();

  // Merge approvals from `/api/approvals` and `/api/overview` (dedup by id).
  const allApprovals = useMemo(() => {
    const map = new Map<string, Approval>();
    for (const card of [...approvals, ...(overview?.approvals ?? []), ...(overview?.recent_decisions ?? [])]) {
      if (!map.has(card.id)) map.set(card.id, card);
    }
    return [...map.values()]
      .filter((card) => {
        if (!agentFilter && card.project_id && archivedIds.has(card.project_id)) return false;
        if (agentFilter && card.project_id !== agentFilter) return false;
        if (leadFilter && (card.lead_id ?? 'root') !== leadFilter) return false;
        if (kw) {
          const hay = `${card.task_title} ${card.project_name ?? ''} ${card.questions.map((q) => q.question).join(' ')}`.toLowerCase();
          if (!hay.includes(kw)) return false;
        }
        return true;
      })
      .sort((a, b) => {
        const rank = decisionSortRank(a) - decisionSortRank(b);
        if (rank !== 0) return rank;
        return (b.decided_at ?? b.created_at ?? b.id).localeCompare(a.decided_at ?? a.created_at ?? a.id);
      });
  }, [approvals, overview?.approvals, overview?.recent_decisions, agentFilter, leadFilter, archivedIds, kw]);

  const activeDecisions = useMemo(
    () => allApprovals.filter((card) => card.state === 'open' || isUnreviewedAiDecision(card)),
    [allApprovals],
  );
  const historyDecisions = useMemo(
    () => allApprovals.filter((card) => card.state !== 'open' && !isUnreviewedAiDecision(card)),
    [allApprovals],
  );

  // Ready deliveries and held tasks waiting for owner attention (matches shell inboxCount SSOT).
  const deliveries = useMemo(() => {
    const allTasks = [...(tasksPage?.tasks ?? []), ...(tasksPage?.children ?? []), ...(overview?.held ?? [])];
    const heldReviewIds = new Set(
      allTasks
        .map((task) => (task.review_gate?.kind === 'review_held' ? task.review_gate.review_task_id : null))
        .filter((id): id is string => Boolean(id)),
    );
    const map = new Map<string, Task>();
    for (const task of allTasks) {
      if (map.has(task.id)) continue;
      if (task.summary?.leaf === false) continue;
      if (heldReviewIds.has(task.id)) continue;
      if (!agentFilter && task.project_id && archivedIds.has(task.project_id)) continue;
      if (agentFilter && task.project_id !== agentFilter) continue;
      const isHeld = task.state === 'held';
      if (!isHeld && task.state !== 'ready' && !isTaskReviewHeld(task)) continue;
      if (!isHeld && !isTaskReadyForOwner(task) && !isTaskReviewHeld(task)) continue;
      if (kw) {
        const agentName = task.project_id ? (agentById.get(task.project_id)?.name ?? '') : '';
        if (!`${task.title} ${agentName}`.toLowerCase().includes(kw)) continue;
      }
      map.set(task.id, task);
    }
    return [...map.values()].sort((a, b) => (b.updated_at ?? b.id).localeCompare(a.updated_at ?? a.id));
  }, [tasksPage?.tasks, tasksPage?.children, overview?.held, agentFilter, archivedIds, kw, agentById]);

  const outboxFailures = useMemo<OutboxFailure[]>(() => {
    const raw = overview?.outbox?.failures ?? overview?.state?.outbox?.failures ?? [];
    return raw.filter(item => (!agentFilter || item.project_id === agentFilter)
      && (!kw || `${parseOutboxPayload(item, '').label} ${item.error ?? ''}`.toLowerCase().includes(kw)));
  }, [overview?.outbox?.failures, overview?.state?.outbox?.failures, kw, agentFilter]);

  const filteredUnassigned = useMemo(() => {
    if (agentFilter) return [];
    if (!kw) return unassigned;
    return unassigned.filter((msg) => `${msg.text} ${msg.channel ?? ''} ${msg.external_id}`.toLowerCase().includes(kw));
  }, [unassigned, agentFilter, kw]);

  const operations = [
    ...(!agentFilter ? (joins.data ?? []).map(join => ({ kind: 'join' as const, id: join.code, join })) : []),
    ...(proposals.data?.proposals ?? []).filter(p => p.status === 'pending' && (!agentFilter || p.project_id === agentFilter))
      .map(proposal => ({ kind: 'proposal' as const, id: proposal.id, proposal })),
  ].filter(item => !kw || (operationTitle(item) + t(item.kind === 'join' ? 'w3.join' : 'w3.proposal')).toLowerCase().includes(kw));
  // A saved decision link can outlive the active queue. Open its actual queue on entry.
  const linkedHistory = !filtersEdited && selectedParam?.kind === 'decision' && historyDecisions.some(card => card.id === selectedParam.id);
  const filterKind = requestedFilter ?? (linkedHistory ? 'history' : 'all');
  const visibleOps = filterKind === 'all' ? operations : [];
  const visibleDecisions = filterKind === 'ai_unreviewed' ? activeDecisions.filter(isUnreviewedAiDecision) : filterKind === 'all' || filterKind === 'decisions' ? activeDecisions : [];
  const visibleDeliveries = filterKind === 'all' || filterKind === 'delivery' ? deliveries : [];
  const visibleOutbox = filterKind === 'all' || filterKind === 'outbox' ? outboxFailures : [];
  const visibleUnassigned = filterKind === 'all' || filterKind === 'unassigned' ? filteredUnassigned : [];
  const visibleHistory = filterKind === 'overridden' ? historyDecisions.filter(card => decisionAttribution(card) === 'overridden') : filterKind === 'history' ? historyDecisions : [];

  // Build flat ordered list for default selection.
  const orderedItems = useMemo<InboxSelection[]>(() => {
    const list: InboxSelection[] = [];
    for (const card of visibleDecisions) list.push({ kind: 'decision', id: card.id, card });
    for (const task of visibleDeliveries) list.push({ kind: 'delivery', id: task.id, task });
    for (const failure of visibleOutbox) list.push({ kind: 'outbox', id: failure.id, failure });
    for (const message of visibleUnassigned) list.push({ kind: 'unassigned', id: message.id, message });
    list.push(...visibleOps);
    for (const card of visibleHistory) list.push({ kind: 'decision', id: card.id, card });
    return list;
  }, [visibleDecisions, visibleDeliveries, visibleOutbox, visibleUnassigned, visibleOps, visibleHistory]);

  const selectedItem = selectedParam
    ? orderedItems.find(item => item.kind === selectedParam.kind && item.id === selectedParam.id) ?? null
    : filtersEdited ? null : orderedItems[0] ?? null;
  const modalItem = compact && !!selectedParam && (!!selectedItem || !filtersEdited);

  function keepSelection(next: URLSearchParams): void {
    setFiltersEdited(true);
    if (selectedItem) next.set('item', selectionParamKey(selectedItem.kind, selectedItem.id));
    else next.delete('item');
  }

  useEffect(() => {
    if (filtersEdited && selectedParam && !selectedItem && !pending && !problem) {
      const next = new URLSearchParams(params);
      next.delete('item');
      setParams(next, { replace: true });
    }
  }, [filtersEdited, selectedParam, selectedItem, pending, problem, params, setParams]);

  function updateParam(key: string, value: string | null): void {
    const next = new URLSearchParams(params);
    if (key === 'filter' || key === 'agent') keepSelection(next);
    if (!value || value === 'all') next.delete(key);
    else next.set(key, value);
    setParams(next, { replace: true });
  }

  function selectItem(item: InboxSelection): void {
    const next = new URLSearchParams(params);
    next.set('item', selectionParamKey(item.kind, item.id));
    setParams(next, { replace: true });
  }

  const totalPending = activeDecisions.length + deliveries.length + outboxFailures.length + filteredUnassigned.length + operations.length;

  const filterChips: readonly { id: InboxFilterKind; label: string; count?: number }[] = [
    { id: 'all', label: t('v1b3.inbox.filterAll'), count: totalPending || undefined },
    { id: 'decisions', label: t('v1b3.inbox.filterDecisions'), count: activeDecisions.length || undefined },
    { id: 'delivery', label: t('v1b3.inbox.filterDelivery'), count: deliveries.length || undefined },
    ...(outboxFailures.length > 0 ? [{ id: 'outbox' as const, label: t('v1b3.inbox.filterOutbox'), count: outboxFailures.length }] : []),
    ...(filteredUnassigned.length > 0 || filterKind === 'unassigned' ? [{ id: 'unassigned' as const, label: t('v1b3.inbox.filterUnassigned'), count: filteredUnassigned.length }] : []),
    { id: 'ai_unreviewed', label: t('w3.unreviewed') },
    { id: 'overridden', label: t('v1b3.inbox.attrOverridden') },
    { id: 'history', label: t('v1b3.inbox.filterHistory'), count: historyDecisions.length || undefined },
  ];

  const agentSelect = (
    <select
      aria-label={t('v1b3.inbox.agentFilterAria')}
      value={agentFilter}
      onChange={(event) => updateParam('agent', event.target.value || null)}
      className="h-8 min-w-0 truncate sm:max-w-40 rounded-[var(--radius-v1-sm)] border border-[var(--border-input)] bg-[var(--surface-subtle)] px-2 text-xs text-[var(--fg-primary)]"
    >
      <option value="">{t('v1b3.inbox.allAgents')}</option>
      {shownAgents.map((agent) => (
        <option key={agent.id} value={agent.id}>{agent.name}</option>
      ))}
    </select>
  );

  const detail = selectedItem?.kind === 'decision' ? (
      <InboxDecisionDetail key={selectedItem.id} card={selectedItem.card} agentById={agentById} />
    ) : selectedItem?.kind === 'delivery' ? (
      <InboxDeliveryDetail key={selectedItem.id} task={selectedItem.task} agentById={agentById} />
    ) : selectedItem?.kind === 'outbox' ? (
      <InboxOutboxDetail failure={selectedItem.failure} failures={visibleOutbox} />
    ) : selectedItem?.kind === 'join' || selectedItem?.kind === 'proposal' ? (
      <InboxOperationDetail key={selectionParamKey(selectedItem.kind, selectedItem.id)} item={selectedItem}
        onDecided={() => updateParam('item', null)} />
    ) : selectedItem?.kind === 'unassigned' ? (
      <InboxUnassignedDetail
        message={selectedItem.message}
        allUnassigned={visibleUnassigned}
        agents={shownAgents}
        chosenByMsg={chosenByMsg}
        onChooseForMsg={(msgId, agentId) => setChosenByMsg((prev) => ({ ...prev, [msgId]: agentId }))}
        bulkAgentId={bulkAgentId}
        onChooseBulk={setBulkAgentId}
      />
    ) : (
      <V1Empty
        icon={<Inbox className="size-7" strokeWidth={1.4} />}
        title={t(!selectedParam || filtersEdited ? 'v1b3.inbox.selectPrompt' : pending ? 'common.loading' : problem ? 'w2.loadError' : 'w2.missing')}
        className="my-auto"
      />
    );

  return (
    <div data-slot="v1-inbox-page" className="flex min-h-0 min-w-0 flex-1 flex-col overflow-clip bg-[var(--surface-primary)]">
      {/* Canonical 48px single-row top bar */}
      <header
        data-slot="v1-topbar"
        className="flex h-12 flex-none items-center justify-between gap-1.5 sm:gap-3 border-b border-[var(--border-subtle)] bg-[var(--surface-primary)] px-4"
      >
        <div className="flex h-full min-w-0 flex-1 items-center gap-1 sm:gap-3">
          <button
            type="button"
            onClick={mobileNav.openDrawer}
            aria-label={t('v1.shell.openNav')}
            className="inline-flex size-7 flex-none cursor-pointer items-center justify-center rounded-[var(--radius-v1-sm)] text-[var(--fg-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--fg-primary)] shell:hidden"
          >
            <MenuIcon className="size-4" strokeWidth={1.65} aria-hidden="true" />
          </button>
        <MobileQuotaButton />

          <h1 className="sr-only sm:not-sr-only sm:flex-none text-[13.5px] font-semibold tracking-[-0.015em] text-[var(--fg-primary)]">
            {t('v1b3.inbox.title')}
          </h1>

          {orderedItems.length > 0 && !['history', 'overridden'].includes(filterKind) ? (
            <V1Badge tone="waiting" className="hidden sm:inline-flex font-mono tabular-nums">
              {t('v1b3.inbox.countPending', { count: orderedItems.length })}
            </V1Badge>
          ) : null}

          <span aria-hidden="true" className="hidden h-3.5 w-px bg-[var(--border-section)] sm:inline-block" />

          <div
            role="tablist" onKeyDown={moveTabFocus}
            aria-label={t('v1b3.inbox.title')}
            className="flex h-full min-w-0 items-stretch gap-0.5 overflow-x-auto [scrollbar-width:none]"
          >
            {filterChips.map((chip) => {
              const active = filterKind === chip.id;
              return (
                <button
                  key={chip.id}
                  type="button"
                  role="tab"
                  aria-selected={active} tabIndex={active ? 0 : -1}
                  onClick={() => updateParam('filter', chip.id)}
                  className={cn(
                    'relative inline-flex h-full flex-none cursor-pointer items-center gap-1.5 px-2.5 text-[12.5px] whitespace-nowrap transition-[color] duration-[75ms]',
                    active
                      ? 'font-medium text-[var(--fg-primary)] after:absolute after:inset-x-0 after:bottom-0 after:border-b-[1.5px] after:border-[var(--fg-primary)]'
                      : 'text-[var(--fg-secondary)] hover:text-[var(--fg-primary)]',
                  )}
                >
                  <span>{chip.label}</span>
                  {chip.count ? (
                    <span className="font-mono text-[10.5px] text-[var(--fg-tertiary)] tabular-nums">
                      {chip.count}
                    </span>
                  ) : null}
                </button>
              );
            })}
          </div>
        </div>

        <div className="flex shrink-0 items-center">
          {compact ? (
            <Popover>
              <PopoverTrigger asChild>
                <V1Button size="icon" variant={agentFilter ? 'primary' : 'ghost'} aria-label={t('w2b.inbox.filters')}>
                  <ListFilter className="size-4" aria-hidden="true" />
                </V1Button>
              </PopoverTrigger>
              <PopoverContent align="end" className="grid w-60 gap-2" aria-label={t('w2b.inbox.filters')}>
                <label className="grid gap-1.5 text-xs">{t('v1b3.inbox.agentFilterAria')}{agentSelect}</label>
              </PopoverContent>
            </Popover>
          ) : agentSelect}
        </div>
      </header>

      {problem && <p className="px-4 py-2 text-xs" role="alert">{t(problem.data ? 'w2.stale' : 'w2.loadError')} · {problem.error?.message} <V1Button size="xs" onClick={() => void Promise.all(sources.filter(q => q.error).map(q => q.refetch()))}>{t('common.retry')}</V1Button></p>}
      {/* Master-Detail Split: Left Queue (340-400px) + Right Editorial Detail (`max-w-[74ch]`) */}
      <div ref={workspace} className="flex min-h-0 min-w-0 flex-1 overflow-clip">
        <aside
          onKeyDown={event => {
            if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
            const rows = Array.from(event.currentTarget.querySelectorAll<HTMLElement>('[data-inbox-group] button, [data-inbox-group] a'));
            const index = rows.indexOf(event.target as HTMLElement);
            if (index < 0) return;
            event.preventDefault();
            const row = rows[Math.max(0, Math.min(rows.length - 1, index + (event.key === 'ArrowDown' ? 1 : -1)))];
            row?.focus();
            if (row?.tagName === 'BUTTON') row.click();
          }}
          data-slot="v1-inbox-queue"
          aria-label={t('v1b3.inbox.queueAria')}
          style={{ width: compact ? '100%' : `${queueWidth}px` }}
          className="flex min-h-0 flex-none flex-col overflow-clip bg-[var(--surface-subtle)]"
        >
          {/* Search bar aligned 40px */}
          <div className="flex h-10 flex-none items-center gap-2 border-b border-[var(--border-subtle)] px-3">
            <div className="relative min-w-0 flex-1">
              <Search
                className="pointer-events-none absolute top-1/2 left-2 size-3.5 -translate-y-1/2 text-[var(--fg-tertiary)]"
                strokeWidth={1.65}
                aria-hidden="true"
              />
              <input
                type="search"
                value={search}
                onChange={(event) => {
                  const next = new URLSearchParams(params);
                  keepSelection(next);
                  setParams(next, { replace: true });
                  setSearch(event.target.value);
                }}
                placeholder={t('v1b3.inbox.searchPlaceholder')}
                aria-label={t('v1b3.inbox.searchAria')}
                autoComplete="off"
                className="h-7 w-full rounded-[var(--radius-v1-sm)] border border-[var(--border-input)] bg-[var(--surface-primary)] pr-2 pl-7 text-xs text-[var(--fg-primary)] placeholder:text-[var(--fg-tertiary)]"
              />
            </div>
          </div>

          <div className="flex min-h-0 flex-1 flex-col overflow-y-auto [scrollbar-gutter:stable]">
            {orderedItems.length === 0 && (pending || problem) ? (pending && <p className="p-4 text-xs" role="status">{t('common.loading')}</p>) : orderedItems.length === 0 ? (
              <V1Empty
                icon={<Inbox className="size-6" strokeWidth={1.4} />}
                title={t(kw || agentFilter || filterKind !== 'all' ? 'w2.noMatch' : 'v1b3.inbox.emptyTitle')}
                action={kw || agentFilter || filterKind !== 'all' ? <V1Button onClick={() => { setFiltersEdited(true); setSearch(''); setParams({}, {replace:true}); }}>{t('w2.clear')}</V1Button> : undefined}
                className="my-auto"
              />
            ) : (
              <>
                {/* Group 1: Decisions & Unreviewed AI */}
                {visibleDecisions.length > 0 ? (
                  <section data-inbox-group="decisions" className="flex flex-col">
                    <div className="sticky top-0 z-10 flex items-center justify-between border-b border-[var(--border-subtle)] bg-[var(--surface-subtle)] px-3.5 py-2">
                      <V1SectionLabel>{t('v1b3.inbox.groupDecisions')}</V1SectionLabel>
                      <span className="font-mono text-[10.5px] text-[var(--fg-tertiary)] tabular-nums">{visibleDecisions.length}</span>
                    </div>
                    {visibleDecisions.map((card) => {
                      const active = selectedItem?.kind === 'decision' && selectedItem.id === card.id;
                      const agentName = (card.project_id ? agentById.get(card.project_id)?.name : null)
                        ?? card.project_name
                        ?? t('v1b3.inbox.agentFallback');
                      const attr = card.state === 'answered' ? decisionAttribution(card) : null;
                      const attrBadge = attr ? attributionBadgeOf(attr, t) : null;
                      const countdown = card.state === 'open' && card.mode === 'default_timeout'
                        ? formatCountdownLabel(card.auto_proceed_at, nowMs, t)
                        : null;
                      return (
                        <button
                          key={card.id}
                          type="button"
                          onClick={() => selectItem({ kind: 'decision', id: card.id, card })}
                          className={cn(
                            'flex w-full cursor-pointer items-start gap-2.5 border-b border-[var(--border-subtle)] px-3.5 py-2.5 text-left transition-[background-color] duration-[75ms]',
                            active ? 'bg-[var(--bg-active)]' : 'hover:bg-[var(--bg-hover)]',
                          )}
                        >
                          <span className="mt-0.5 inline-flex size-4 flex-none items-center justify-center text-[var(--state-waiting)]" aria-hidden="true">
                            {card.state === 'open' ? (
                              <V1StatusGlyph state="waiting_person" />
                            ) : (
                              <Sparkles className="size-3.5 text-[var(--state-running)]" strokeWidth={1.7} />
                            )}
                          </span>
                          <div className="flex min-w-0 flex-1 flex-col gap-1">
                            <div className="flex items-center justify-between gap-2">
                              <span className="truncate text-[13px] font-medium text-[var(--fg-primary)]">
                                {humanizeDisplayPath(card.task_title || card.questions[0]?.question || agentName)}
                              </span>
                              {(card.decided_at ?? card.created_at) ? (
                                <span className="flex-none font-mono text-[10.5px] text-[var(--fg-tertiary)] tabular-nums">
                                  {formatTime((card.decided_at ?? card.created_at)!)}
                                </span>
                              ) : null}
                            </div>
                            <div className="flex flex-wrap items-center gap-1.5 text-[11px] text-[var(--fg-secondary)]">
                              <span className="truncate">{agentName}</span>
                              {attrBadge ? <V1Badge tone={attrBadge.tone}>{attrBadge.label}</V1Badge> : null}
                              {countdown ? (
                                <span className="inline-flex items-center gap-1 font-mono text-[10.5px] text-[var(--state-waiting)] tabular-nums">
                                  <Clock className="size-2.5" aria-hidden="true" />
                                  {countdown}
                                </span>
                              ) : null}
                            </div>
                          </div>
                        </button>
                      );
                    })}
                  </section>
                ) : null}

                {/* Group 2: Ready Deliveries */}
                {visibleDeliveries.length > 0 ? (
                  <section data-inbox-group="delivery" className="flex flex-col">
                    <div className="sticky top-0 z-10 flex items-center justify-between border-b border-[var(--border-subtle)] bg-[var(--surface-subtle)] px-3.5 py-2">
                      <V1SectionLabel>{t('v1b3.inbox.groupDelivery')}</V1SectionLabel>
                      <span className="font-mono text-[10.5px] text-[var(--fg-tertiary)] tabular-nums">{visibleDeliveries.length}</span>
                    </div>
                    {visibleDeliveries.map((task) => {
                      const active = selectedItem?.kind === 'delivery' && selectedItem.id === task.id;
                      const agentName = (task.project_id ? agentById.get(task.project_id)?.name : null)
                        ?? t('v1b3.inbox.agentFallback');
                      return (
                        <button
                          key={task.id}
                          type="button"
                          data-task-open={task.id}
                          onClick={() => selectItem({ kind: 'delivery', id: task.id, task })}
                          className={cn(
                            'flex w-full cursor-pointer items-start gap-2.5 border-b border-[var(--border-subtle)] px-3.5 py-2.5 text-left transition-[background-color] duration-[75ms]',
                            active ? 'bg-[var(--bg-active)]' : 'hover:bg-[var(--bg-hover)]',
                          )}
                        >
                          <V1StatusGlyph state={task.state} className="mt-0.5" />
                          <div className="flex min-w-0 flex-1 flex-col gap-1">
                            <div className="flex items-center justify-between gap-2">
                              <span className="truncate text-[13px] font-medium text-[var(--fg-primary)]">
                                {humanizeDisplayPath(task.title)}
                              </span>
                              {task.updated_at ? (
                                <span className="flex-none font-mono text-[10.5px] text-[var(--fg-tertiary)] tabular-nums">
                                  {formatTime(task.updated_at)}
                                </span>
                              ) : null}
                            </div>
                            <div className="flex items-center gap-1.5 text-[11px] text-[var(--fg-secondary)]">
                              <span className="truncate">{agentName}</span>
                              {isTaskReviewHeld(task) ? (
                                <V1Badge tone="failed">{t('v1.dispatch.reviewBadge')}</V1Badge>
                              ) : null}
                            </div>
                          </div>
                        </button>
                      );
                    })}
                  </section>
                ) : null}

                {/* Group 3: Outbox Failures */}
                {visibleOutbox.length > 0 ? (
                  <section data-inbox-group="outbox" className="flex flex-col">
                    <div className="sticky top-0 z-10 flex items-center justify-between border-b border-[var(--border-subtle)] bg-[var(--surface-subtle)] px-3.5 py-2">
                      <V1SectionLabel>{t('v1b3.inbox.groupOutbox')}</V1SectionLabel>
                      <span className="font-mono text-[10.5px] text-[var(--fg-tertiary)] tabular-nums">{visibleOutbox.length}</span>
                    </div>
                    {visibleOutbox.map((failure) => {
                      const active = selectedItem?.kind === 'outbox' && selectedItem.id === failure.id;
                      const uncertain = isUncertainDelivery(failure.error);
                      const parsed = parseOutboxPayload(failure, t('v1b3.inbox.outboxFailedBadge'));
                      return (
                        <button
                          key={failure.id}
                          type="button"
                          onClick={() => selectItem({ kind: 'outbox', id: failure.id, failure })}
                          className={cn(
                            'flex w-full cursor-pointer items-start gap-2.5 border-b border-[var(--border-subtle)] px-3.5 py-2.5 text-left transition-[background-color] duration-[75ms]',
                            active ? 'bg-[var(--bg-active)]' : 'hover:bg-[var(--bg-hover)]',
                          )}
                        >
                          <span className="mt-0.5 inline-flex size-4 flex-none items-center justify-center" aria-hidden="true">
                            {uncertain ? (
                              <AlertTriangle className="size-3.5 text-[var(--state-waiting)]" strokeWidth={1.7} />
                            ) : (
                              <MailWarning className="size-3.5 text-[var(--state-failed)]" strokeWidth={1.7} />
                            )}
                          </span>
                          <div className="flex min-w-0 flex-1 flex-col gap-1">
                            <div className="flex items-center justify-between gap-2">
                              <span className="truncate text-[13px] font-medium text-[var(--fg-primary)]">
                                {parsed.label}
                              </span>
                              <span className="flex-none font-mono text-[10.5px] text-[var(--fg-tertiary)] tabular-nums">
                                {formatTime(failure.first_failed_at ?? failure.created_at)}
                              </span>
                            </div>
                            <p className="truncate text-[11px] text-[var(--fg-secondary)]">
                              {humanizeDisplayPath(failure.error ?? '')}
                            </p>
                            {(uncertain || parsed.isBreakerAlert) ? (
                              <div className="flex flex-wrap items-center gap-1.5">
                                {uncertain ? (
                                  <V1Badge tone="waiting">{t('v1.inbox.outboxUnknownGuardBadge')}</V1Badge>
                                ) : null}
                                {parsed.isBreakerAlert ? (
                                  <V1Badge tone="failed">{t('v1.inbox.outboxBreakerKind')}</V1Badge>
                                ) : null}
                              </div>
                            ) : null}
                          </div>
                        </button>
                      );
                    })}
                  </section>
                ) : null}

                {/* Group 4: Conditional Unassigned Inbound (strictly hidden when count === 0) */}
                {visibleUnassigned.length > 0 ? (
                  <section data-inbox-group="unassigned" className="flex flex-col">
                    <div className="sticky top-0 z-10 flex items-center justify-between border-b border-[var(--border-subtle)] bg-[var(--surface-subtle)] px-3.5 py-2">
                      <V1SectionLabel>{t('v1b3.inbox.groupUnassigned')}</V1SectionLabel>
                      <span className="font-mono text-[10.5px] text-[var(--fg-tertiary)] tabular-nums">{visibleUnassigned.length}</span>
                    </div>
                    {visibleUnassigned.map((msg) => {
                      const active = selectedItem?.kind === 'unassigned' && selectedItem.id === msg.id;
                      return (
                        <button
                          key={msg.id}
                          type="button"
                          onClick={() => selectItem({ kind: 'unassigned', id: msg.id, message: msg })}
                          className={cn(
                            'flex w-full cursor-pointer items-start gap-2.5 border-b border-[var(--border-subtle)] px-3.5 py-2.5 text-left transition-[background-color] duration-[75ms]',
                            active ? 'bg-[var(--bg-active)]' : 'hover:bg-[var(--bg-hover)]',
                          )}
                        >
                          <span className="mt-0.5 inline-flex size-4 flex-none items-center justify-center text-[var(--state-waiting)]" aria-hidden="true">
                            <MessageSquarePlus className="size-3.5" strokeWidth={1.7} />
                          </span>
                          <div className="flex min-w-0 flex-1 flex-col gap-1">
                            <div className="flex items-center justify-between gap-2">
                              <span className="truncate text-[13px] font-medium text-[var(--fg-primary)]">
                                {humanizeDisplayPath(msg.text)}
                              </span>
                              {msg.created_at ? (
                                <span className="flex-none font-mono text-[10.5px] text-[var(--fg-tertiary)] tabular-nums">
                                  {formatTime(msg.created_at)}
                                </span>
                              ) : null}
                            </div>
                            <span className="truncate font-mono text-[11px] text-[var(--fg-tertiary)]">
                              {msg.channel ?? 'inbound'}
                            </span>
                          </div>
                        </button>
                      );
                    })}
                  </section>
                ) : null}

                {visibleOps.length > 0 && <section data-inbox-group="operations">
                  {visibleOps.map(item => <button key={selectionParamKey(item.kind, item.id)} type="button" onClick={() => selectItem(item)}
                    aria-pressed={selectedItem?.kind === item.kind && selectedItem.id === item.id}
                    className="flex w-full items-center justify-between gap-2 border-b border-[var(--border-subtle)] px-3.5 py-3 text-left text-sm hover:bg-[var(--bg-hover)] aria-pressed:bg-[var(--bg-active)]">
                    <span className="truncate">{operationTitle(item)}</span>
                    <span className="shrink-0 text-xs">{t(item.kind === 'join' ? 'w3.join' : 'w3.proposal')}</span>
                  </button>)}
                </section>}
                {/* Group 5: Recent Decision History */}
                {visibleHistory.length > 0 ? (
                  <section data-inbox-group="history" className="flex flex-col">
                    <div className="sticky top-0 z-10 flex items-center justify-between border-b border-[var(--border-subtle)] bg-[var(--surface-subtle)] px-3.5 py-2">
                      <V1SectionLabel>{t('v1b3.inbox.groupHistory')}</V1SectionLabel>
                      <span className="font-mono text-[10.5px] text-[var(--fg-tertiary)] tabular-nums">{visibleHistory.length}</span>
                    </div>
                    {visibleHistory.map((card) => {
                      const active = selectedItem?.kind === 'decision' && selectedItem.id === card.id;
                      const attr = card.state === 'answered' ? decisionAttribution(card) : null;
                      const attrBadge = attr ? attributionBadgeOf(attr, t) : null;
                      const agentName = (card.project_id ? agentById.get(card.project_id)?.name : null)
                        ?? card.project_name
                        ?? t('v1b3.inbox.agentFallback');
                      return (
                        <button
                          key={card.id}
                          type="button"
                          onClick={() => selectItem({ kind: 'decision', id: card.id, card })}
                          className={cn(
                            'flex w-full cursor-pointer items-start gap-2.5 border-b border-[var(--border-subtle)] px-3.5 py-2.5 text-left transition-[background-color] duration-[75ms]',
                            active ? 'bg-[var(--bg-active)]' : 'hover:bg-[var(--bg-hover)]',
                          )}
                        >
                          <span className="mt-0.5 inline-flex size-4 flex-none items-center justify-center text-[var(--fg-tertiary)]" aria-hidden="true">
                            <CheckCircle2 className="size-3.5" strokeWidth={1.65} />
                          </span>
                          <div className="flex min-w-0 flex-1 flex-col gap-1">
                            <div className="flex items-center justify-between gap-2">
                              <span className="truncate text-[13px] font-medium text-[var(--fg-primary)]">
                                {humanizeDisplayPath(card.task_title || card.questions[0]?.question || agentName)}
                              </span>
                              {(card.decided_at ?? card.created_at) ? (
                                <span className="flex-none font-mono text-[10.5px] text-[var(--fg-tertiary)] tabular-nums">
                                  {formatTime((card.decided_at ?? card.created_at)!)}
                                </span>
                              ) : null}
                            </div>
                            <div className="flex items-center gap-1.5 text-[11px] text-[var(--fg-secondary)]">
                              <span className="truncate">{agentName}</span>
                              {attrBadge ? <V1Badge tone={attrBadge.tone}>{attrBadge.label}</V1Badge> : null}
                            </div>
                          </div>
                        </button>
                      );
                    })}
                  </section>
                ) : null}
              </>
            )}
          </div>
        </aside>

        {!compact && <V1ResizeHandle
          side="right"
          value={queueWidth}
          min={MIN_QUEUE_WIDTH}
          max={MAX_QUEUE_WIDTH}
          label={t('v1b3.inbox.resizeQueue')}
          onResize={(next) => {
            setQueueWidth(next);
            writeQueueWidth(next);
          }}
          onReset={() => {
            setQueueWidth(DEFAULT_QUEUE_WIDTH);
            writeQueueWidth(DEFAULT_QUEUE_WIDTH);
          }}
        />}

        {/* Right Detail Canvas (`flex-1`, centered `max-w-[74ch]`) */}
        {!compact && <section
          data-slot="v1-inbox-detail"
          className="flex min-h-0 min-w-0 flex-1 flex-col overflow-y-auto [scrollbar-gutter:stable] bg-[var(--surface-primary)]"
        >
          {detail}

        </section>}
        {modalItem && (
          <DetailSurface sheet key={selectedParam.id} title={t('v1b3.inbox.title')}
            taskId={selectedItem?.kind === 'delivery' ? selectedItem.id : undefined}
            onClose={() => updateParam('item', null)}>
            <div className="sticky top-0 z-10 flex h-12 justify-end border-b border-[var(--border-subtle)] bg-[var(--surface-primary)] p-2">
              <V1Button onClick={() => updateParam('item', null)}>{t('common.close')}</V1Button>
            </div>
            {detail}
          </DetailSurface>
        )}
      </div>
    </div>
  );
}
