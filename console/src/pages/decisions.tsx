// Decision Board: Master-Detail triage workspace separating high-density multi-item
// scanning (left urgency-grouped index) from focused single-item inspection & action (right pane).
import { useQuery } from '@tanstack/react-query';
import {
  ArrowLeft,
  Bot,
  CheckCheck,
  CircleHelp,
  Clock,
  RotateCcw,
  Scale,
  Search,
  UserCheck,
} from 'lucide-react';
import { useCallback, useEffect, useMemo, useState } from 'react';
import { useSearchParams } from 'react-router';
import {
  ApprovalCard,
  attributionMeta,
  decisionAttribution,
  formatAutoProceedRemaining,
  isUnreviewedAiDecision,
} from '@/components/approval-card';
import { Empty, Problem, Time } from '@/components/bits';
import { PageBar } from '@/components/page';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Option, Select } from '@/components/ui/select';
import { Skeleton } from '@/components/ui/skeleton';
import { useI18n } from '@/lib/i18n';
import { approvalsQuery, projectsQuery } from '@/lib/queries';
import type { Approval } from '@/lib/types';
import { cn } from '@/lib/utils';

type FilterTab = 'all' | 'open' | 'ai_unreviewed' | 'ai' | 'owner' | 'overridden';

const VALID_FILTERS: readonly FilterTab[] = ['all', 'open', 'ai_unreviewed', 'ai', 'owner', 'overridden'];

function matchesFilter(card: Approval, filter: FilterTab): boolean {
  if (filter === 'all') return true;
  if (filter === 'open') return card.state === 'open';
  if (filter === 'ai_unreviewed') return isUnreviewedAiDecision(card);
  if (card.state !== 'answered') return false;
  const attr = decisionAttribution(card);
  if (filter === 'ai') return attr === 'ai' || attr === 'timeout';
  if (filter === 'owner') return attr === 'owner';
  if (filter === 'overridden') return attr === 'overridden';
  return true;
}

function matchesSearch(card: Approval, needle: string): boolean {
  if (!needle) return true;
  const hay = [
    card.task_title,
    card.project_name ?? '',
    card.lead_name ?? '',
    card.next_step ?? '',
    ...card.questions.map((q) => `${q.question} ${q.about ?? ''}`),
    ...(card.answers ?? []).map(String),
  ].join(' ').toLowerCase();
  return hay.includes(needle);
}

function urgencyRank(card: Approval): number {
  if (card.state === 'open') return 0;
  if (isUnreviewedAiDecision(card)) return 1;
  return 2;
}

function sortDecisions(cards: readonly Approval[]): Approval[] {
  return [...cards].sort((a, b) => {
    const rankDiff = urgencyRank(a) - urgencyRank(b);
    if (rankDiff !== 0) return rankDiff;
    const atA = a.decided_at ?? a.created_at ?? a.id;
    const atB = b.decided_at ?? b.created_at ?? b.id;
    return atB.localeCompare(atA);
  });
}

function DecisionIndexRow({
  card,
  selected,
  onSelect,
}: {
  card: Approval;
  selected: boolean;
  onSelect: (id: string) => void;
}) {
  const { t } = useI18n();
  const open = card.state === 'open';
  const answered = card.state === 'answered';
  const attr = answered ? decisionAttribution(card) : null;
  const attrMeta = attr ? attributionMeta(attr) : null;
  const unreviewed = isUnreviewedAiDecision(card);
  const reviewedAi = answered && Boolean(card.reviewed_at) && (attr === 'ai' || attr === 'timeout');
  const autoProceedLabel = open && card.mode === 'default_timeout' ? formatAutoProceedRemaining(card.auto_proceed_at, t) : null;
  const answerPreview = answered && Array.isArray(card.answers) && card.answers.length > 0
    ? card.answers.map(String).join(' · ')
    : autoProceedLabel ?? (card.questions.length > 1
      ? t('core.decisions.questionsCount', { count: card.questions.length })
      : card.questions[0]?.question ?? '');

  const Icon = open
    ? CircleHelp
    : attr === 'ai'
      ? Bot
      : attr === 'timeout'
        ? Clock
        : attr === 'overridden'
          ? RotateCcw
          : UserCheck;

  const iconTone = open
    ? 'text-waiting-foreground'
    : attr === 'ai'
      ? 'text-running-foreground'
      : attr === 'timeout'
        ? 'text-waiting-foreground'
        : 'text-muted-foreground';

  const title = card.task_title || t('tsk.approval.projectFallback');
  const stamp = card.decided_at ?? card.created_at;

  return (
    <button
      type="button"
      role="option"
      aria-selected={selected}
      data-decision-row={card.id}
      onClick={() => onSelect(card.id)}
      className={cn(
        'group relative flex w-full cursor-pointer flex-col gap-1 border-b border-border/60 px-3.5 py-2.5 text-left transition-colors duration-100',
        selected
          ? 'bg-brand-soft/60 text-foreground'
          : 'bg-transparent hover:bg-muted/65',
      )}
    >
      {selected ? (
        <span aria-hidden="true" className="absolute inset-y-0 left-0 w-0.5 bg-primary" />
      ) : unreviewed ? (
        <span aria-hidden="true" className="absolute inset-y-2 left-0 w-0.5 rounded-r bg-running-foreground/70" />
      ) : open ? (
        <span aria-hidden="true" className="absolute inset-y-2 left-0 w-0.5 rounded-r bg-waiting-foreground/80" />
      ) : null}

      <div className="flex items-center gap-1.5">
        <Icon className={cn('size-3.5 flex-none', iconTone)} aria-hidden="true" />
        <span className={cn('min-w-0 flex-1 truncate text-xs leading-snug', (open || unreviewed || selected) ? 'font-semibold text-foreground' : 'font-medium text-foreground/90')}>
          {title}
        </span>
        {stamp ? <Time at={stamp} className="flex-none text-2xs text-faint" /> : null}
      </div>

      <div className="flex items-center gap-1.5 pl-5">
        {open ? (
          <Badge tone="waiting" className="min-h-4 px-1.5 py-0 text-2xs leading-3.5 font-sans">
            {card.mode === 'default_timeout' ? t('tsk.approval.modeAutoProceed') : t('tsk.approval.modeBlocking')}
          </Badge>
        ) : attrMeta ? (
          <Badge tone={attrMeta.tone} className="min-h-4 px-1.5 py-0 text-2xs leading-3.5 font-sans">
            {t(attrMeta.labelKey)}
          </Badge>
        ) : (
          <Badge tone="plain" className="min-h-4 px-1.5 py-0 text-2xs leading-3.5 font-sans">
            {t('tsk.approval.closed')}
          </Badge>
        )}
        {reviewedAi ? (
          <CheckCheck className="size-3 flex-none text-success-foreground" aria-label={t('tsk.approval.reviewedByOwner')} />
        ) : null}
        {card.project_name || card.lead_name ? (
          <span className="max-w-[160px] flex-none truncate rounded-xs bg-muted px-1 text-2xs leading-4 text-muted-foreground">
            {card.project_name && card.lead_name
              ? `${card.project_name} · ${card.lead_name}`
              : (card.lead_name ?? card.project_name)}
          </span>
        ) : null}
        {answerPreview ? (
          <span className="min-w-0 flex-1 truncate text-2xs text-muted-foreground">
            {answerPreview}
          </span>
        ) : null}
      </div>
    </button>
  );
}

export function DecisionsPage() {
  const { t } = useI18n();
  const [searchParams, setSearchParams] = useSearchParams();
  const filterParam = searchParams.get('filter') as FilterTab | null;
  const filter: FilterTab = filterParam && VALID_FILTERS.includes(filterParam) ? filterParam : 'all';
  const projectFilter = searchParams.get('project') ?? '';
  const leadFilter = searchParams.get('lead') ?? '';
  const selectedParam = searchParams.get('id') ?? '';
  const [queryText, setQueryText] = useState('');
  const [mobileDetailOpen, setMobileDetailOpen] = useState(Boolean(selectedParam));

  const { data: approvals, isPending, error } = useQuery(approvalsQuery);
  const { data: projects } = useQuery(projectsQuery);

  const setParam = useCallback((patch: Record<string, string | null>): void => {
    const params = new URLSearchParams(searchParams);
    for (const [key, value] of Object.entries(patch)) {
      if (!value) params.delete(key);
      else params.set(key, value);
    }
    setSearchParams(params, { replace: true });
  }, [searchParams, setSearchParams]);

  const setFilter = (next: FilterTab): void => {
    setMobileDetailOpen(false);
    setParam({ filter: next === 'all' ? null : next });
  };

  const setProjectFilter = (next: string): void => {
    setParam({ project: next || null, lead: null });
  };

  const setLeadFilter = (next: string): void => {
    setParam({ lead: next || null });
  };

  const selectCard = useCallback((id: string | null, openMobile = true): void => {
    setParam({ id });
    if (id && openMobile) setMobileDetailOpen(true);
  }, [setParam]);

  const leadOptions = useMemo(() => {
    const map = new Map<string, string>();
    for (const card of approvals ?? []) {
      if (projectFilter && card.project_id !== projectFilter) continue;
      if (card.lead_id && card.lead_name) map.set(card.lead_id, card.lead_name);
    }
    return [...map.entries()];
  }, [approvals, projectFilter]);

  const archivedIds = useMemo(
    () => new Set((projects ?? []).filter((p) => p.archived_at != null).map((p) => p.id)),
    [projects],
  );

  const scoped = useMemo(() => {
    const list = approvals ?? [];
    const needle = queryText.trim().toLowerCase();
    return list.filter((card) => {
      if (projectFilter) {
        if (card.project_id !== projectFilter) return false;
      } else if (card.project_id != null && archivedIds.has(card.project_id)) {
        // Match Sidebar badge & Overview by excluding archived projects from default view.
        return false;
      }
      if (leadFilter === 'root' && card.lead_id != null) return false;
      if (leadFilter && leadFilter !== 'root' && card.lead_id !== leadFilter) return false;
      return matchesSearch(card, needle);
    });
  }, [approvals, archivedIds, projectFilter, leadFilter, queryText]);

  const counts = useMemo(() => {
    let open = 0;
    let aiUnreviewed = 0;
    let ai = 0;
    let owner = 0;
    let overridden = 0;
    for (const card of scoped) {
      if (card.state === 'open') {
        open += 1;
        continue;
      }
      if (card.state !== 'answered') continue;
      if (isUnreviewedAiDecision(card)) aiUnreviewed += 1;
      const attr = decisionAttribution(card);
      if (attr === 'ai' || attr === 'timeout') ai += 1;
      else if (attr === 'overridden') overridden += 1;
      else owner += 1;
    }
    return { all: scoped.length, open, aiUnreviewed, ai, owner, overridden };
  }, [scoped]);

  const visible = useMemo(
    () => sortDecisions(scoped.filter((card) => matchesFilter(card, filter))),
    [scoped, filter],
  );

  // Resolve the currently focused decision: deep-linked ?id= if still in list (or anywhere in approvals),
  // otherwise default to the first visible item so the detail pane is never awkwardly blank.
  const selectedCard = useMemo(() => {
    if (selectedParam) {
      const inVisible = visible.find((card) => card.id === selectedParam);
      if (inVisible) return inVisible;
      const inAll = (approvals ?? []).find((card) => card.id === selectedParam);
      if (inAll && filter === 'all' && !projectFilter && !queryText.trim()) return inAll;
    }
    return visible[0] ?? null;
  }, [visible, selectedParam, approvals, filter, projectFilter, queryText]);

  const selectedId = selectedCard?.id ?? null;

  // The card just answered has left the list the moment its answer was committed, so the
  // next decision is picked here and now: the wide re-read is behind the owner, not in
  // front of them.
  const advanceSelection = useCallback((completedId?: string): void => {
    const next = visible.find((card) => card.id !== completedId && card.state === 'open')
      ?? visible.find((card) => card.id !== completedId)
      ?? null;
    if (next !== null && next.id !== selectedId) selectCard(next.id, false);
  }, [visible, selectedId, selectCard]);

  // Keyboard ↑ / ↓ triage navigation across the visible decision index.
  useEffect(() => {
    function onKeyDown(event: KeyboardEvent): void {
      if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
      const target = event.target as HTMLElement | null;
      if (target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.tagName === 'SELECT' || target.isContentEditable)) {
        return;
      }
      if (visible.length === 0) return;
      event.preventDefault();
      const idx = visible.findIndex((card) => card.id === selectedId);
      const nextIndex = event.key === 'ArrowDown'
        ? (idx < 0 ? 0 : Math.min(visible.length - 1, idx + 1))
        : (idx <= 0 ? 0 : idx - 1);
      const next = visible[nextIndex];
      if (next && next.id !== selectedId) {
        selectCard(next.id, false);
      }
    }
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [visible, selectedId, selectCard]);

  const grouped = useMemo(() => {
    if (filter !== 'all') return null;
    const pending = visible.filter((c) => c.state === 'open');
    const aiUnreviewed = visible.filter((c) => isUnreviewedAiDecision(c));
    const history = visible.filter((c) => c.state !== 'open' && !isUnreviewedAiDecision(c));
    return [
      { key: 'pending', label: t('core.decisions.groupPending'), items: pending },
      { key: 'ai_unreviewed', label: t('core.decisions.groupAiUnreviewed'), items: aiUnreviewed },
      { key: 'history', label: t('core.decisions.groupHistory'), items: history },
    ].filter((group) => group.items.length > 0);
  }, [filter, visible, t]);

  const filterTabs: { id: FilterTab; label: string; count: number; emphasize?: boolean }[] = [
    { id: 'all', label: t('core.decisions.filterAll'), count: counts.all },
    { id: 'open', label: t('core.decisions.filterOpen'), count: counts.open, emphasize: counts.open > 0 },
    { id: 'ai_unreviewed', label: t('core.decisions.filterAiUnreviewed'), count: counts.aiUnreviewed, emphasize: counts.aiUnreviewed > 0 },
    { id: 'ai', label: t('core.decisions.filterAi'), count: counts.ai },
    { id: 'overridden', label: t('core.decisions.filterOverridden'), count: counts.overridden },
  ];

  const openProjects = (projects ?? []).filter((p) => p.archived_at == null);

  return (
    <>
      <PageBar title={t('core.decisions.title')} />

      {/* Single-row triage toolbar: filter tabs, project selector, and inline search */}
      <div className="flex flex-none flex-wrap items-center gap-2 border-b border-border bg-raised/70 px-3.5 py-2 shell:px-4">
        <div role="tablist" aria-label={t('core.decisions.title')} className="flex flex-wrap items-center gap-1">
          {filterTabs.map((tab) => {
            const active = filter === tab.id;
            return (
              <button
                key={tab.id}
                type="button"
                role="tab"
                aria-selected={active}
                onClick={() => setFilter(tab.id)}
                className={cn(
                  'inline-flex h-7 cursor-pointer items-center gap-1.5 rounded-full border px-2.5 text-xs font-medium transition-colors duration-100',
                  active
                    ? 'border-primary bg-brand-soft text-brand-foreground'
                    : 'border-border bg-background/80 text-muted-foreground hover:bg-muted hover:text-foreground',
                )}
              >
                <span>{tab.label}</span>
                <span
                  className={cn(
                    'font-mono text-2xs tabular-nums',
                    tab.emphasize && !active ? 'font-semibold text-waiting-foreground' : 'opacity-80',
                  )}
                >
                  {tab.count}
                </span>
              </button>
            );
          })}
        </div>

        <div className="ml-auto flex flex-wrap items-center gap-2">
          <div className="relative w-48 max-w-full">
            <Search className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-faint" aria-hidden="true" />
            <Input
              value={queryText}
              onChange={(event) => setQueryText(event.target.value)}
              placeholder={t('core.decisions.searchPlaceholder')}
              aria-label={t('core.decisions.searchAria')}
              className="h-7 min-h-0 pl-8 text-xs"
            />
          </div>
          {openProjects.length > 0 ? (
            <div className="w-44 max-w-full">
              <Select
                aria-label={t('core.decisions.projectFilterAria')}
                value={projectFilter}
                onChange={(event) => setProjectFilter(event.target.value)}
                className="h-7 min-h-0 text-xs"
              >
                <Option value="">{t('core.decisions.allProjects')}</Option>
                {openProjects.map((project) => (
                  <Option key={project.id} value={project.id}>{project.name}</Option>
                ))}
              </Select>
            </div>
          ) : null}
          {leadOptions.length > 0 ? (
            <div className="w-40 max-w-full">
              <Select
                aria-label={t('core.decisions.leadFilterAria')}
                value={leadFilter}
                onChange={(event) => setLeadFilter(event.target.value)}
                className="h-7 min-h-0 text-xs"
              >
                <Option value="">{t('core.decisions.allLeads')}</Option>
                <Option value="root">{t('core.decisions.rootLeadOption')}</Option>
                {leadOptions.map(([leadId, leadName]) => (
                  <Option key={leadId} value={leadId}>{leadName}</Option>
                ))}
              </Select>
            </div>
          ) : null}
        </div>
      </div>

      {error ? (
        <div className="flex-none px-4 pt-3">
          <Problem role="alert">{error.message}</Problem>
        </div>
      ) : null}

      {isPending ? (
        <div className="grid min-h-0 flex-1 grid-cols-1 wide:grid-cols-[minmax(320px,380px)_minmax(0,1fr)]">
          <div className="grid content-start gap-2 border-r border-border p-3">
            <Skeleton className="h-14 rounded-lg" />
            <Skeleton className="h-14 rounded-lg" />
            <Skeleton className="h-14 rounded-lg" />
            <Skeleton className="h-14 rounded-lg" />
          </div>
          <div className="hidden p-6 wide:block">
            <Skeleton className="h-56 rounded-xl" />
          </div>
        </div>
      ) : visible.length === 0 ? (
        <div className="flex min-h-0 flex-1 items-center justify-center p-6">
          <Empty icon={<Scale className="size-6" />} title={t('core.decisions.emptyTitle')}>
            {t('core.decisions.emptyNote')}
          </Empty>
        </div>
      ) : (
        <div className="flex min-h-0 flex-1 overflow-hidden">
          {/* Left Scannable Triage Index */}
          <aside
            className={cn(
              'min-h-0 flex-col overflow-y-auto border-r border-border bg-raised/35 wide:flex wide:w-[376px] wide:flex-none',
              mobileDetailOpen ? 'hidden' : 'flex flex-1',
            )}
          >
            <div role="listbox" aria-label={t('core.decisions.listAria')} className="flex flex-col">
              {grouped ? (
                grouped.map((group) => (
                  <div key={group.key}>
                    <div className="sticky top-0 z-10 flex items-center justify-between border-b border-border/70 bg-muted/90 px-3.5 py-1 text-2xs font-semibold tracking-wide text-muted-foreground backdrop-blur-xs">
                      <span>{group.label}</span>
                      <span className="font-mono tabular-nums">{group.items.length}</span>
                    </div>
                    {group.items.map((card) => (
                      <DecisionIndexRow
                        key={card.id}
                        card={card}
                        selected={card.id === selectedId}
                        onSelect={(id) => selectCard(id, true)}
                      />
                    ))}
                  </div>
                ))
              ) : (
                visible.map((card) => (
                  <DecisionIndexRow
                    key={card.id}
                    card={card}
                    selected={card.id === selectedId}
                    onSelect={(id) => selectCard(id, true)}
                  />
                ))
              )}
            </div>
          </aside>

          {/* Right Focused Detail & Action Pane */}
          <section
            aria-label={t('core.decisions.title')}
            className={cn(
              'min-h-0 min-w-0 flex-1 overflow-y-auto p-4 shell:p-6 wide:block',
              mobileDetailOpen ? 'block' : 'hidden',
            )}
          >
            <div className="mx-auto max-w-3xl">
              {mobileDetailOpen ? (
                <div className="mb-3 wide:hidden">
                  <Button variant="ghost" size="sm" onClick={() => setMobileDetailOpen(false)}>
                    <ArrowLeft className="size-3.5" aria-hidden="true" />
                    {t('core.decisions.backToList')}
                  </Button>
                </div>
              ) : null}

              {selectedCard ? (
                <>
                  <ApprovalCard
                    key={selectedCard.id}
                    card={selectedCard}
                    showProject
                    onActionComplete={advanceSelection}
                  />
                  <p className="mt-3 hidden text-center text-2xs text-faint wide:block">
                    {t('core.decisions.keyboardHint')}
                  </p>
                </>
              ) : (
                <Empty icon={<Scale className="size-6" />} title={t('core.decisions.selectPrompt')} />
              )}
            </div>
          </section>
        </div>
      )}
    </>
  );
}
