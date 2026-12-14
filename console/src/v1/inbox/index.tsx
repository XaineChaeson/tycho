import { Dialog, DialogContent } from '@/components/ui/dialog';
import { useActionCardCopy } from '@/components/action-card-copy';
import { OneTimeSecretReveal, SecureActionCard, useOneTimeSecret } from '@/components/secure-action-card';
import { memo, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { hashKey, useQueryClient, type Query } from '@tanstack/react-query';
import type { OutboxFailure } from '@/lib/types';
import { post } from '@/lib/api';
import { approvalsQuery, overviewQuery } from '@/lib/queries';
import { invalidateDomains } from '@/lib/query-bus';
import { Link, useSearchParams } from 'react-router';
import { AlarmClock, CheckCheck, Inbox, ListFilter, Menu, Search, X } from 'lucide-react';
import { fullTime } from '@shared/time.ts';
import { decisionAttribution } from '@shared/task-semantics.ts';
import { useI18n } from '@/lib/i18n';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/menu';
import { DetailSurface } from '../task-detail-pane.tsx';
import { MobileQuotaButton, useV1MobileNav } from '../mobile-nav.tsx';
import { humanizeDisplayPath, moveTabFocus, V1Button, V1Empty, V1ResizeHandle } from '../primitives.tsx';
import { InboxDecisionDetail } from './decision-detail.tsx';
import { InboxDeliveryDetail } from './delivery-detail.tsx';
import { InboxOperationDetail } from './operation-detail.tsx';
import { ConfirmOutboxGroup, InboxOutboxDetail } from './outbox-detail.tsx';
import { InboxUnassignedDetail } from './unassigned-detail.tsx';
import { useInbox } from './use-inbox.ts';
import { markInbox } from './triage-state.ts';
import { filterKind, groupOf, groups, QueueRows, rowKey, rowSummary, type Track } from './queue-rows.tsx';
import { revealFocusedInQueue, syncQueueStickyOffset } from './queue-focus.ts';
import { beginCardSubmit, endCardSubmit, useCardSubmitting, type InboxSelection } from './inbox-model.ts';
import './detail.css';

const widthKey = 'tycho.v1.inboxQueueWidth';
const MIN_QUEUE_WIDTH = 320;
function savedWidth(): number | null {
  try {
    const raw = Number(localStorage.getItem(widthKey));
    return Number.isFinite(raw) && raw >= MIN_QUEUE_WIDTH ? Math.round(raw) : null;
  } catch { return null; }
}
function defaultQueueWidth(workspaceWidth: number): number {
  if (workspaceWidth <= 0) return 384;
  return Math.max(384, Math.min(720, Math.round(workspaceWidth * 0.3)));
}
function maxQueueWidthFor(workspaceWidth: number): number {
  if (workspaceWidth <= 0) return 720;
  return Math.max(560, Math.min(880, Math.round(workspaceWidth * 0.45)));
}
const tracks = ['pending', 'ai', 'history'] as const;
const kinds = ['decision', 'delivery', 'outbox', 'action_card', 'proposal', 'join', 'device', 'incident'] as const;
const legacyKinds: Record<string, string> = { decisions: 'decision', delivery: 'delivery', outbox: 'outbox' };

type Notice = { id: number; text: string; undo?: () => void | Promise<void>; expires: number };

// The shell keeps these queries alive across navigation. A cancelled fetch can
// restore idle success, so only a new result on the same query clears its fence.
const before = new WeakMap<Query, number>();
const reviewKeys = [approvalsQuery, overviewQuery].map(q => hashKey(q.queryKey));
const DecisionDetail = memo(InboxDecisionDetail);

export default function V1InboxPage() {
  const { t } = useI18n();
  const copy = useActionCardCopy();
  const [secret, setSecret] = useOneTimeSecret();
  const mobileNav = useV1MobileNav();
  const [params, setParams] = useSearchParams();
  const includeHistory = params.get('filter') === 'history'
    || (!params.has('filter') && /^(incident|outbox):/.test(params.get('item') ?? ''));
  const inbox = useInbox({ includeHistory });
  const client = useQueryClient();
  const busy = useCardSubmitting(client);
  const [customQueueWidth, setCustomQueueWidth] = useState<number | null>(savedWidth);
  const workspace = useRef<HTMLDivElement>(null);
  const inspector = useRef<HTMLElement>(null);
  const scrollerRef = useRef<HTMLDivElement>(null);
  const keyboardCheckbox = useRef<HTMLInputElement | null>(null);
  const pendingReveal = useRef<{ target: HTMLElement; beforeHeight: number } | null>(null);
  const [workspaceWidth, setWorkspaceWidth] = useState(0);
  useLayoutEffect(() => {
    if (!workspace.current || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(([entry]) => setWorkspaceWidth(Math.round(entry!.contentRect.width)));
    observer.observe(workspace.current);
    return () => observer.disconnect();
  }, []);
  const compact = workspaceWidth > 0 && workspaceWidth < 720;
  const maxQueueWidth = maxQueueWidthFor(workspaceWidth);
  const queueWidth = Math.max(MIN_QUEUE_WIDTH, Math.min(maxQueueWidth, customQueueWidth ?? defaultQueueWidth(workspaceWidth)));
  const [search, setSearch] = useState('');
  const [edited, setEdited] = useState(false);
  const [checked, setChecked] = useState(new Set<string>());
  const anchor = useRef<string | null>(null);
  const [chosenByMsg, setChosenByMsg] = useState<Record<string, string>>({});
  const [bulkAgentId, setBulkAgentId] = useState('');
  const [confirmation, setConfirmation] = useState<readonly OutboxFailure[] | null>(null);
  const [notices, setNotices] = useState<Notice[]>([]);
  const sequence = useRef(0);
  const [error, setError] = useState('');
  const selectedParam = params.get('item');
  const requested = params.get('filter') ?? '';
  const agent = params.get('agent') ?? '';
  const lead = params.get('lead') ?? '';
  const kind = params.get('type') ?? legacyKinds[requested] ?? '';
  const projects = useMemo(() => new Map(inbox.projects.map(p => [p.id, p])), [inbox.projects]);
  const linked = !edited && selectedParam ? [...tracks, 'unassigned' as const].find(lane => inbox[lane].some(i => rowKey(i) === selectedParam)) : undefined;
  const track: Track = requested === 'ai_unreviewed' || requested === 'ai' ? 'ai'
    : requested === 'overridden' || requested === 'history' ? 'history'
    : requested === 'unassigned' ? 'unassigned' : requested ? 'pending' : linked || 'pending';
  const keyword = search.trim().toLowerCase();
  const matches = inbox[track].filter(item => {
    if (kind && kind !== filterKind(item)) return false;
    if (requested === 'overridden' && (item.kind !== 'decision' || decisionAttribution(item.card) !== 'overridden')) return false;
    if (!agent && !lead && !keyword) return true;
    const info = rowSummary(item, projects, t);
    return (!agent || info.project === agent) && (!lead || info.lead === lead)
      && (!keyword || (info.title + ' ' + info.meta + ' ' + info.body).toLowerCase().includes(keyword));
  });
  const sections = groups.map(group => ({ group, items: matches.filter(item => groupOf(item, track) === group[0]) })).filter(s => s.items.length);
  const rows = sections.flatMap(s => s.items);
  const selected = selectedParam ? rows.find(item => rowKey(item) === selectedParam) : edited ? undefined : rows[0];
  const selectedKey = selected ? rowKey(selected) : null;
  const chosen = rows.filter(i => checked.has(rowKey(i)));
  const selectedFailures = chosen.flatMap(i => i.kind === 'outbox' ? [i.failure] : []);
  const onlyFailures = selectedFailures.length > 0 && selectedFailures.length === chosen.length;
  const [snoozeOpen, setSnoozeOpen] = useState(false);
  const scope = [track, agent, lead, kind, keyword].join('|');
  const activeScope = useRef(scope);
  useLayoutEffect(() => {
    activeScope.current = scope;
    setChecked(new Set());
    anchor.current = null;
    setSnoozeOpen(false);
    setBulkAgentId('');
    setChosenByMsg({});
    return () => { activeScope.current = ''; };
  }, [scope]);
  useEffect(() => {
    if (!notices.length) return;
    const timer = window.setTimeout(() => setNotices(existing => existing.filter(n => n.expires > Date.now())),
      Math.max(0, Math.min(...notices.map(n => n.expires)) - Date.now()));
    return () => window.clearTimeout(timer);
  }, [notices]);

  function update(key: string, value: string | null) {
    const next = new URLSearchParams(params);
    if (key === 'filter') {
      next.delete('type'); next.delete('item'); setEdited(false); setSearch('');
    } else if (key !== 'item') {
      setEdited(true);
      if (selectedKey) next.set('item', selectedKey);
    }
    if (value) next.set(key, value); else next.delete(key);
    setParams(next, { replace: true });
  }
  function clearKeyboardReveal() {
    keyboardCheckbox.current = null;
    pendingReveal.current = null;
  }
  function captureKeyboardReveal(viaShortcut = false) {
    const scroller = scrollerRef.current;
    const active = document.activeElement;
    if (!scroller || !(active instanceof HTMLElement) || !scroller.contains(active)) return;
    if (!viaShortcut && keyboardCheckbox.current !== active) return;
    keyboardCheckbox.current = null;
    pendingReveal.current = { target: active, beforeHeight: scroller.clientHeight };
  }
  function choose(item: InboxSelection) { update('item', rowKey(item)); }
  function toggle(item: InboxSelection, shift: boolean, viaShortcut = false) {
    captureKeyboardReveal(viaShortcut);
    const key = rowKey(item);
    const start = rows.findIndex(i => rowKey(i) === anchor.current);
    const end = rows.findIndex(i => rowKey(i) === key);
    const range = shift && start >= 0 ? rows.slice(Math.min(start, end), Math.max(start, end) + 1) : [item];
    changeSelection(range, !checked.has(key));
    if (!shift || start < 0) anchor.current = key;
  }
  function toggleGroup(items: InboxSelection[]) {
    captureKeyboardReveal(false);
    changeSelection(items, !items.every(i => checked.has(rowKey(i))));
  }
  function changeSelection(items: InboxSelection[], include: boolean) {
    setChecked(prev => {
      if (!include && !prev.size) return prev;
      const next = new Set(prev);
      for (const item of items) {
        if (include) next.add(rowKey(item)); else next.delete(rowKey(item));
      }
      return next;
    });
  }
  const reviewQueries = () => reviewKeys.map(key => client.getQueryCache().get(key));
  function refreshReviews() {
    for (const q of reviewQueries()) if (q) before.set(q, q.state.dataUpdateCount);
    void invalidateDomains(client, ['approvals', 'overview']);
  }
  const pending = reviewQueries().map(q => q && before.get(q) === q.state.dataUpdateCount);
  const [cardsPending, overviewPending] = pending;
  const cardIds = useMemo(() => new Set(inbox.cards.data?.map(card => card.id)), [inbox.cards.data]);
  const needsOverview = (item: InboxSelection) => item.kind === 'decision' && !cardIds.has(item.id);
  const checkOverview = track === 'ai' && (overviewPending || !inbox.overview.isSuccess) && matches.some(needsOverview);
  const interrupted = [inbox.cards, inbox.overview].filter((q, i) => track === 'ai' && pending[i] && q.fetchStatus === 'idle');
  const refreshing = cardsPending && inbox.cards.fetchStatus !== 'idle' ||
    checkOverview && overviewPending && inbox.overview.fetchStatus !== 'idle';
  function retry() {
    if (error || inbox.error) void inbox.refetch();
    else for (const q of interrupted) void q.refetch({ cancelRefetch: false });
    setError('');
  }
  function unavailable(items: InboxSelection[]) {
    return busy || !items.length || !inbox.cards.isSuccess || cardsPending ||
      (checkOverview && (items === matches || items.some(needsOverview)));
  }
  function notify(text: string, undo?: Notice['undo']) {
    const notice = { id: ++sequence.current, expires: Date.now() + 5_000, text, undo };
    setNotices(list => [...list, notice]);
  }
  async function runAction(action: () => void | Promise<void>) {
    if (busy || !beginCardSubmit(client)) return;
    try {
      await action();
      setError('');
    } catch (err) { setError(String(err)); }
    finally { endCardSubmit(client); }
  }
  async function review(items: InboxSelection[]) {
    const { token } = await post<{ token: string }>('/api/inbox/review', { ids: items.map(i => i.id) });
    refreshReviews();
    return async () => {
      const { restored } = await post<{ restored: number }>('/api/inbox/undo-review', { token });
      refreshReviews();
      if (restored < items.length) notify(t('inbox.triage.undoPartial', { restored, count: items.length }));
    };
  }
  function apply(items: InboxSelection[], until?: number) {
    if (!items.length || (track !== 'ai' && track !== 'pending')) return;
    if (!until && (track !== 'ai' || unavailable(items))) return;
    void runAction(async () => {
      const route = window.location.hash;
      const undo = until ? markInbox(items.map(rowKey), { until }) : await review(items);
      notify(t(until ? 'inbox.triage.snoozeNotice' : 'inbox.triage.readNotice', { count: items.length }), undo);
      if (activeScope.current !== scope) return;
      changeSelection(items, false);
      setSnoozeOpen(false);
      if (window.location.hash === route && selectedKey && items.some(i => rowKey(i) === selectedKey)) {
        const removed = new Set(items);
        const remaining = rows.filter(i => !removed.has(i));
        const index = rows.findIndex(i => rowKey(i) === selectedKey);
        const next = remaining[Math.min(index, remaining.length - 1)];
        const nextParams = new URLSearchParams(params);
        nextParams.set('filter', track);
        if (next && !compact) nextParams.set('item', rowKey(next)); else nextParams.delete('item');
        setParams(nextParams, { replace: true });
      }
    });
  }
  function undoNotice({ id, undo, expires }: Notice) {
    if (!undo || expires <= Date.now()) return;
    void runAction(async () => {
      await undo();
      setNotices(list => list.filter(n => n.id !== id));
    });
  }
  function wakeTomorrow() {
    const day = new Date();
    day.setDate(day.getDate() + 1); day.setHours(9, 0, 0, 0);
    return day.getTime();
  }
  useLayoutEffect(() => {
    if (scrollerRef.current) syncQueueStickyOffset(scrollerRef.current);
  }, [track, sections.length, workspaceWidth]);
  useLayoutEffect(() => {
    const pending = pendingReveal.current;
    if (!pending) return;
    pendingReveal.current = null;
    const scroller = scrollerRef.current;
    if (!scroller || document.activeElement !== pending.target || !scroller.contains(pending.target)) return;
    if (scroller.clientHeight >= pending.beforeHeight) return;
    revealFocusedInQueue(scroller, pending.target);
  }, [checked, chosen.length, selectedFailures.length, onlyFailures, notices.length, track]);
  useLayoutEffect(() => {
    function onKey(event: KeyboardEvent) {
      const target = event.target instanceof Element ? event.target : null;
      if (compact || event.defaultPrevented || event.ctrlKey || event.altKey || event.metaKey || event.isComposing
        || target?.closest('input:not([type="checkbox"]),textarea,select,[contenteditable]:not([contenteditable="false"]),[role="textbox"],dialog,[role="dialog"],[role="menu"]')
        || document.querySelector('dialog[open],[role="dialog"][data-state="open"]')) return;
      const key = event.key.toLowerCase();
      if (event.repeat && (key === 'x' || key === 'e')) return;
      const listButton = target?.closest('[data-row-key]');
      if ((key.startsWith('arrow') && !listButton) || (key === 'enter' && target?.closest('button,a,input') && !listButton)) return;
      if (key === 'escape') { setChecked(new Set()); anchor.current = null; return; }
      if (['j', 'k', 'arrowdown', 'arrowup'].includes(key)) {
        const i = rows.findIndex(item => rowKey(item) === selectedKey);
        const next = rows[Math.max(0, Math.min(rows.length - 1, i + (key === 'j' || key === 'arrowdown' ? 1 : -1)))];
        if (!next) return;
        choose(next);
        workspace.current?.querySelector<HTMLButtonElement>('[data-row-key="' + CSS.escape(rowKey(next)) + '"]')?.focus();
      } else if (key === 'x' && selected && (track === 'ai' || track === 'pending')) toggle(selected, false, true);
      else if (key === 'e' && track === 'ai') apply(chosen.length ? chosen : selected ? [selected] : []);
      else if (key === 'enter' && selected) { choose(selected); inspector.current?.focus(); }
      else return;
      event.preventDefault();
    }
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  });

  const agentSelect = <select className="triage-select" aria-label={t('v1b3.inbox.agentFilterAria')} value={agent} onChange={e => update('agent', e.target.value)}>
    <option value="">{t('v1b3.inbox.allAgents')}</option>
    {inbox.projects.filter(p => track === 'history' || !p.archived_at || p.id === agent).map(p => <option key={p.id} value={p.id}>{p.name}</option>)}
  </select>;
  const showSheet = compact && !!selectedParam && (!!selected || !edited);
  const info = selected && rowSummary(selected, projects, t);
  const readOnly = track === 'history';
  const detail = selected?.kind === 'decision' ? <DecisionDetail key={selectedKey} card={selected.card} agentById={projects} historical={readOnly} />
    : selected?.kind === 'delivery' ? <InboxDeliveryDetail key={selectedKey} task={selected.task} agentById={projects} historical={readOnly} />
    : selected?.kind === 'outbox' ? <InboxOutboxDetail key={selectedKey} failure={selected.failure} historical={readOnly} onConfirmGroup={setConfirmation} failures={rows.flatMap(i => i.kind === 'outbox' ? [i.failure] : [])} />
    : selected?.kind === 'action_card' ? <SecureActionCard variant="inspector" onReveal={setSecret} key={selectedKey} card={selected.card} readOnly={readOnly}/>
    : selected?.kind === 'join' || selected?.kind === 'proposal' ? <InboxOperationDetail key={selectedKey} item={selected} historical={readOnly} onDecided={() => update('item', null)} />
    : selected?.kind === 'unassigned' ? <InboxUnassignedDetail key={selectedKey} message={selected.message}
      allUnassigned={rows.flatMap(i => i.kind === 'unassigned' ? [i.message] : [])} agents={inbox.projects.filter(p => !p.archived_at)}
      chosenByMsg={chosenByMsg} onChooseForMsg={(id, value) => setChosenByMsg(prev => ({ ...prev, [id]: value }))}
      bulkAgentId={bulkAgentId} onChooseBulk={setBulkAgentId} />
    : selected && info ? <article className="inbox-detail-body grid content-start gap-3">
      <p className="text-xs text-[var(--fg-secondary)]">{t('inbox.triage.' + (selected.kind === 'incident' ? selected.incident.kind : selected.kind))}</p>
      <h2 className="text-lg font-semibold">{info.title}</h2>
      {selected.kind === 'incident' && <>
        <p>{info.meta}</p>
        {info.body && <p className="whitespace-pre-wrap">{humanizeDisplayPath(info.body)}</p>}
        {selected.incident.task_id && <Link to={'/dispatch?task=' + encodeURIComponent(selected.incident.task_id)}>{t('v1b3.inbox.openTaskLink')}</Link>}
      </>}
      {info.date && <time dateTime={info.date}>{fullTime(info.date)}</time>}
      {selected.kind === 'device' && <Link className="underline" to="/system/security">{t('w3b.system.security')}</Link>}
    </article>
    : <V1Empty icon={<Inbox />} className="my-auto" title={t(!selectedParam || edited ? 'v1b3.inbox.selectPrompt' : inbox.loading ? 'common.loading' : inbox.error ? 'w2.loadError' : 'w2.missing')} />;
  const noMatch = !!(keyword || agent || lead || kind);
  const zero = !rows.length && track === 'pending' && !noMatch && !inbox.loading && !inbox.error && !selectedParam;
  function resize(width: number) {
    const bounded = Math.max(MIN_QUEUE_WIDTH, Math.min(maxQueueWidth, width));
    setCustomQueueWidth(bounded);
    try { localStorage.setItem(widthKey, String(bounded)); } catch { /* Keep the session width. */ }
  }
  function resetQueueWidth() {
    setCustomQueueWidth(null);
    try { localStorage.removeItem(widthKey); } catch { /* Keep the session width. */ }
  }
  return <div data-slot="v1-inbox-page" className="triage-page">
    <header data-slot="v1-topbar" className="triage-top">
      <V1Button className="shell:hidden" size="icon" variant="ghost" aria-label={t('v1.shell.openNav')} onClick={mobileNav.openDrawer}><Menu aria-hidden="true" /></V1Button>
      <MobileQuotaButton />
      <h1 className="hidden text-sm font-semibold sm:block">{t('v1b3.inbox.title')}</h1>
      <div role="tablist" aria-label={t('v1b3.inbox.title')} onKeyDown={moveTabFocus} className="triage-tabs">
        {tracks.map(lane => <button type="button" role="tab" aria-selected={lane === track || (lane === 'pending' && track === 'unassigned')}
          tabIndex={lane === track || lane === 'pending' && track === 'unassigned' ? 0 : -1} key={lane} onClick={() => update('filter', lane)}>
          {t('inbox.triage.' + lane)}{lane === 'pending' && inbox.pending.length > 0 && <span>{inbox.pending.length}</span>}
        </button>)}
      </div>
      {compact ? <Popover><PopoverTrigger asChild><V1Button size="icon" variant="ghost" aria-label={t('w2b.inbox.filters')}><ListFilter aria-hidden="true" /></V1Button></PopoverTrigger>
        <PopoverContent align="end">{agentSelect}</PopoverContent></Popover> : agentSelect}
    </header>
    {(inbox.error || error || interrupted.length > 0) && <p role="alert" className="flex items-center gap-2 px-4 py-2 text-xs text-[var(--state-failed)]">
      {humanizeDisplayPath(error || inbox.error?.message || t('inbox.triage.interrupted'))}
      <V1Button onClick={retry}>{t('common.retry')}</V1Button>
    </p>}
    <div ref={workspace} className="relative flex min-h-0 flex-1 overflow-clip">
      <aside data-slot="v1-inbox-queue" aria-label={t('v1b3.inbox.queueAria')} className="triage-queue"
        style={{ width: compact || zero ? '100%' : queueWidth }}>
        <div className="triage-tools">
          <div className="triage-search"><Search aria-hidden="true" className="size-3.5" />
            <input type="search" name="q" autoComplete="off" placeholder={t('v1b3.inbox.searchPlaceholder')} aria-label={t('v1b3.inbox.searchAria')}
              value={search} onChange={e => { if (!edited && selectedKey) update('item', selectedKey); setEdited(true); setSearch(e.target.value); }} />
          </div>
          {track === 'history' && <select className="triage-select" aria-label={t('inbox.triage.kind')} value={kind} onChange={e => update('type', e.target.value)}>
            <option value="">{t('inbox.triage.allKinds')}</option>
            {kinds.map(k => <option key={k} value={k}>{t('inbox.triage.' + k)}</option>)}
          </select>}
          {track === 'ai' && <div className="grid shrink-0 place-items-center">
            <V1Button size="sm" variant="ghost" className="col-start-1 row-start-1" aria-label={t('inbox.triage.readAll')}
              disabled={unavailable(matches)} onClick={() => apply(matches)}>
              <span className={busy || refreshing ? 'invisible flex gap-1' : 'flex items-center gap-1'}>
                <CheckCheck aria-hidden="true" className="size-4" />{t('inbox.triage.readAll')}</span>
            </V1Button>
            <span role="status" className="pointer-events-none col-start-1 row-start-1 text-xs">{busy ? t('common.saving') : refreshing && t('common.loading')}</span>
          </div>}
        </div>
        <div className="triage-body">
          <div key={track} ref={scrollerRef} className="triage-scroll"
            onKeyDownCapture={event => {
              if ((event.key === ' ' || event.code === 'Space') && !event.ctrlKey && !event.altKey && !event.metaKey
                && event.target instanceof HTMLInputElement && event.target.type === 'checkbox') {
                keyboardCheckbox.current = event.target;
              }
            }}
            onPointerDownCapture={clearKeyboardReveal}
            onTouchStartCapture={clearKeyboardReveal}
            onWheel={clearKeyboardReveal}>
            {sections.map(({ group, items }) => <QueueRows key={group[0]} group={group} rows={items} projects={projects} track={track}
              selected={selectedKey} checked={checked} onChoose={choose} onToggle={toggle} onGroup={toggleGroup} />)}
            {track === 'history' && inbox.hasMoreHistory && (
              <div className="flex justify-center border-t border-[var(--border-subtle)] px-3 py-3">
                <V1Button
                  size="sm"
                  variant="secondary"
                  data-slot="v1-inbox-load-more-history"
                  disabled={inbox.loadingMoreHistory}
                  onClick={() => void inbox.loadMoreHistory()}
                >
                  {inbox.loadingMoreHistory ? t('common.loading') : t('inbox.triage.loadMoreHistory')}
                </V1Button>
              </div>
            )}
            {!rows.length && (inbox.loading ? <p role="status" className="p-4 text-xs">{t('common.loading')}</p> : !inbox.error && <V1Empty
              className="my-auto" icon={track === 'pending' ? <CheckCheck className="size-8" strokeWidth={1.4} /> : <Inbox />}
              title={t(noMatch ? 'w2.noMatch' : track === 'pending' ? 'inbox.triage.zero' : track === 'ai' ? 'inbox.triage.noAi' : track === 'history' ? 'inbox.triage.noHistory' : 'v1b3.inbox.emptyTitle')}
              description={zero ? t('inbox.triage.zeroDetail') : undefined}
              action={noMatch ? <V1Button onClick={() => { setSearch(''); setParams({ filter: track }); }}>{t('w2.clear')}</V1Button> : undefined} />)}
          </div>
          {(notices.length > 0 || chosen.length > 0) && <div className="triage-actions">
            {notices.map(n => <div role="status" className="triage-toast" key={n.id}>{n.text}{n.undo && <V1Button size="sm" variant="ghost" disabled={busy} onClick={() => undoNotice(n)}>{t('inbox.triage.undo')}</V1Button>}</div>)}
            {chosen.length > 0 && <div role="toolbar" data-slot="triage-toolbar" aria-label={t('inbox.triage.selected', { count: chosen.length })} className="triage-toolbar">
              <div className="flex flex-wrap items-center justify-center gap-2">
                <strong>{t('inbox.triage.selected', { count: chosen.length })}</strong>
                {selectedFailures.length > 0 && <V1Button size="sm" variant="secondary" disabled={busy} onClick={() => setConfirmation(selectedFailures)}>
                  {t('v1b3.inbox.outboxConfirmAllBtn', { count: selectedFailures.length })}
                </V1Button>}
                {track === 'ai' && <V1Button size="sm" variant="secondary" disabled={unavailable(chosen)} onClick={() => apply(chosen)}>
                  <CheckCheck aria-hidden="true" />{t('inbox.triage.read')}
                </V1Button>}
                <Popover open={snoozeOpen} onOpenChange={setSnoozeOpen}><PopoverTrigger asChild>
                  <V1Button size="sm" variant="secondary" disabled={busy}><AlarmClock aria-hidden="true" />{t('inbox.triage.snooze')}</V1Button>
                </PopoverTrigger><PopoverContent align="center" className="grid w-fit gap-1">
                  <V1Button variant="ghost" onClick={() => apply(chosen, Date.now() + 3_600_000)}>{t('inbox.triage.hour')}</V1Button>
                  <V1Button variant="ghost" onClick={() => apply(chosen, wakeTomorrow())}>{t('inbox.triage.tomorrow')}</V1Button>
                </PopoverContent></Popover>
                <V1Button size="icon" variant="ghost" aria-label={t('inbox.triage.clearSelection')} onClick={() => setChecked(new Set())}><X aria-hidden="true" /></V1Button>
              </div>
              {track !== 'ai' && !onlyFailures && <p>{t('inbox.triage.guard')}</p>}
            </div>}
          </div>}
        </div>
        {track === 'pending' && inbox.unassigned.length > 0 && <V1Button variant="ghost" onClick={() => update('filter', 'unassigned')}>{t('inbox.triage.unassigned')} · {inbox.unassigned.length}</V1Button>}
        {!compact && !zero && <p className="triage-shortcuts">{t('inbox.triage.shortcuts')}</p>}
      </aside>
      {!compact && !zero && <>
        <V1ResizeHandle side="right" min={MIN_QUEUE_WIDTH} max={maxQueueWidth} value={queueWidth} label={t('v1b3.inbox.resizeQueue')} onResize={resize} onReset={resetQueueWidth} />
        <section tabIndex={-1} ref={inspector} data-slot="v1-inbox-detail" className="min-h-0 min-w-0 flex-1 overflow-auto overscroll-contain [scrollbar-gutter:stable]">{detail}</section>
      </>}
      {showSheet && <DetailSurface sheet title={t('v1b3.inbox.title')} taskId={selected?.kind === 'delivery' ? selected.id : undefined} onClose={() => update('item', null)}>
        <div className="flex h-full min-h-0 flex-col">
          <div className="flex flex-none justify-end border-b border-[var(--border-subtle)] p-2"><V1Button className="min-h-10 min-w-10" onClick={() => update('item', null)}>{t('common.close')}</V1Button></div>
          <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain">{detail}</div>
        </div>
      </DetailSurface>}
    </div>
    {secret && <Dialog open onOpenChange={open => { if (!open) setSecret(''); }}>
      <DialogContent title={copy('secretTitle')}><OneTimeSecretReveal secret={secret}/></DialogContent>
    </Dialog>}
    {confirmation && <ConfirmOutboxGroup items={confirmation} onClose={() => setConfirmation(null)}
      onSuccess={() => { setConfirmation(null); setChecked(new Set()); }} />}
  </div>;
}
