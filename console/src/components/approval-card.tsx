// A structured decision card (project-level or task-level), shown in the project banner,
// conversation history, overview todo, task page, and Decision Board.
// Picking only marks the choice; nothing is sent until submit or override confirm.
import { useQueryClient, type QueryClient } from '@tanstack/react-query';
import { ArrowRight, Bot, Check, CheckCheck, ChevronDown, ChevronUp, CircleHelp, Clock, Pencil, RotateCcw, Sparkles, UserCheck } from 'lucide-react';
import { useContext, useRef, useState, useSyncExternalStore } from 'react';
import { Link } from 'react-router';
import { t as translate } from '@shared/i18n.ts';
import { ACCEPT_WITHOUT_REVIEW_LABEL } from '@shared/review.ts';
import { decisionAttribution, isUnreviewedAiDecision, type DecisionAttribution } from '@shared/task-semantics.ts';
import { Time } from '@/components/bits';
import { Markdown } from '@/components/markdown';
import { Badge, type BadgeTone } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Textarea } from '@/components/ui/input';
import { ApiError, isAbortError, messageOf, post } from '@/lib/api';
import { useI18n, type MessageKey } from '@/lib/i18n';
import { LiveContext } from '@/lib/live-context';
import { approvalsQuery, overviewQuery, taskQuery } from '@/lib/queries';
import { invalidateDomains } from '@/lib/query-bus';
import type { Approval, Overview, Question, TaskPage } from '@/lib/types';
import { cn } from '@/lib/utils';

interface Draft {
  choice: string | null;
  other: string;
  otherOpen: boolean;
}

export interface PresentedQuestion {
  title: string;
  detail: string | null;
  hint: string | null;
}

export { decisionAttribution, isUnreviewedAiDecision, type DecisionAttribution };

export function priorAttribution(card: Pick<Approval, 'prior_answered_by' | 'prior_answered_via'>): Exclude<DecisionAttribution, 'overridden'> {
  if (card.prior_answered_via === 'timeout' || card.prior_answered_by === 'auto') return 'timeout';
  if (card.prior_answered_via === 'advisory' || card.prior_answered_via === 'router' || card.prior_answered_by === 'router') return 'ai';
  return 'owner';
}

export function attributionMeta(kind: DecisionAttribution): { labelKey: MessageKey; tone: BadgeTone } {
  switch (kind) {
    case 'ai':
      return { labelKey: 'tsk.approval.byAi', tone: 'running' };
    case 'timeout':
      return { labelKey: 'tsk.approval.byTimeout', tone: 'waiting' };
    case 'overridden':
      return { labelKey: 'tsk.approval.byOwnerOverridden', tone: 'success' };
    default:
      return { labelKey: 'tsk.approval.byOwner', tone: 'success' };
  }
}

export function formatAutoProceedRemaining(autoProceedAt: string | null | undefined, t: (key: MessageKey, params?: Record<string, string | number>) => string): string | null {
  if (!autoProceedAt) return null;
  const target = Date.parse(autoProceedAt);
  if (Number.isNaN(target)) return null;
  const diffMinutes = Math.ceil((target - Date.now()) / 60_000);
  if (diffMinutes <= 0) return t('tsk.approval.autoProceedSoon');
  return t('tsk.approval.autoProceedIn', { minutes: diffMinutes });
}

// What the owner has picked or typed into a question, kept while the console is open:
// the same card shows in the conversation, on the overview, Decision Board, and task page,
// and a half-written answer is not lost by walking between them.
const drafts = new Map<string, Draft>();

// One POST per decision at a time, whichever place the same card is mounted in (project
// banner, conversation, overview todo, Task page, Decision Board): the card is pending in
// all of them from the click until that answer is in, and a second click anywhere is the
// same click. A lock that is never let go is worse than a repeated post, so every caller
// takes it in `try` and gives it back in `finally`.
const submitting = new Set<string>();
const submittingListeners = new Set<() => void>();

function subscribeSubmitting(listener: () => void): () => void {
  submittingListeners.add(listener);
  return () => { submittingListeners.delete(listener); };
}

function beginSubmit(approvalId: string): boolean {
  if (submitting.has(approvalId)) return false;
  submitting.add(approvalId);
  for (const listener of submittingListeners) listener();
  return true;
}

function endSubmit(approvalId: string): void {
  if (!submitting.delete(approvalId)) return;
  for (const listener of submittingListeners) listener();
}

function useSubmitting(approvalId: string): boolean {
  return useSyncExternalStore(subscribeSubmitting, () => submitting.has(approvalId));
}

// The service answers a decision with what it committed, not with the whole card
// (`/api/approvals/:id/answer` sends 21–61 bytes of JSON), so the card is confirmed here
// from the answers just sent — and the service's own card is believed whenever it does
// send one.
function mergeApproval(card: Approval, response: unknown): Approval {
  const given = (response as { approval?: unknown } | null | undefined)?.approval;
  if (given !== null && typeof given === 'object' && (given as { id?: unknown }).id === card.id) {
    return { ...card, ...(given as Partial<Approval>) };
  }
  return card;
}

// Every read that holds this decision holds the same record: the Decision Board, the
// overview todo, and the Task page a Worker's card sits on. Each is told what was just
// committed, in place; nothing here waits on a wide re-read to confirm the card.
function confirmInCaches(client: QueryClient, answered: Approval): void {
  const open = answered.state === 'open';
  client.setQueryData<Approval[]>(approvalsQuery.queryKey, (cards) =>
    (cards === undefined ? cards : cards.map((card) => (card.id === answered.id ? { ...card, ...answered } : card))));
  if (answered.task_id !== null) {
    client.setQueryData<TaskPage>(taskQuery(answered.task_id).queryKey, (page) => (page === undefined ? page : {
      ...page,
      approvals: page.approvals.map((card) => (card.id === answered.id ? { ...card, ...answered } : card)),
    }));
  }
  client.setQueryData<Overview>(overviewQuery.queryKey, (page) => {
    if (page === undefined || !Array.isArray(page.approvals)) return page;
    const mine = page.approvals.find((card) => card.id === answered.id);
    const wasOpen = mine !== undefined;
    if (!wasOpen && open) return page;
    const approvals = open
      ? page.approvals.map((card) => (card.id === answered.id ? { ...card, ...answered } : card))
      : page.approvals.filter((card) => card.id !== answered.id);
    // How many works wait on the owner is derived, not stored: one per Task with an open
    // card, one per open project decision, plus the parked Tasks. This card leaving the
    // open list drops its Task's count only when no other open card of that Task is left.
    const taskStillCounted = mine?.task_id != null && approvals.some((card) => card.task_id === mine.task_id);
    const waiting = !wasOpen || taskStillCounted ? page.counts.waiting : Math.max(0, page.counts.waiting - 1);
    return {
      ...page,
      approvals,
      counts: { ...page.counts, waiting },
      // Only a decision that has just been settled is a new row here; one already in the
      // list keeps the order the service put it in.
      ...(answered.state === 'answered' && wasOpen
        ? { recent_decisions: [answered, ...(page.recent_decisions ?? [])].slice(0, 8) }
        : {}),
    };
  });
}

const answerOf = (draft: Draft | undefined): string => (!draft ? '' : draft.otherOpen ? draft.other.trim() : draft.choice ?? '');

const LEGACY_REVIEW_HEAD = /^审阅在(.+?)的产物上又打回了，系统不再升档，要你来定：([\s\S]*?)\n\n独立审阅打回了上一轮的产物：[^\n]*(?:\n\n([\s\S]+))?$/; // i18n-ignore
const LEGACY_REVIEW_TAIL = /\n*按这些意见改，改完照常交回执。?\s*$/; // i18n-ignore
const LEGACY_REVIEW_HINT = '回答之后任务回到队列，回答的内容交给下一轮；不想再做就放弃这个任务'; // i18n-ignore

// Format legacy numbered review lines (`1. 违反的要求：...\n   证据：...\n   要改的范围：...`)
// into clean nested Markdown so already-persisted approvals immediately become readable.
function formatLegacyViolations(raw: string): { markdown: string; count: number } {
  const cleaned = raw.replace(LEGACY_REVIEW_TAIL, '').trim();
  if (!cleaned) return { markdown: '', count: 0 };
  const itemPattern = /(?:^|\n)(\d+)\.\s*违反的要求：([^\n]*)(?:\n\s*证据：([^\n]*))?(?:\n\s*要改的范围：([^\n]*))?/g; // i18n-ignore
  const items: string[] = [];
  let match: RegExpExecArray | null;
  while ((match = itemPattern.exec(cleaned)) !== null) {
    const [, num, req, ev, scope] = match;
    const lines = [translate('tsk.approval.legacyViolationReq', { num: num ?? '', req: (req ?? '').trim() })];
    if (ev?.trim()) lines.push(translate('tsk.approval.legacyViolationEv', { evidence: ev.trim() }));
    if (scope?.trim()) lines.push(translate('tsk.approval.legacyViolationScope', { scope: scope.trim() }));
    items.push(lines.join('\n'));
  }
  if (items.length > 0) return { markdown: items.join('\n'), count: items.length };
  return { markdown: cleaned, count: 0 };
}

// Separate a concise heading from structured Markdown detail. Works for both newly structured
// approvals (`question` = heading, `about` = Markdown detail) and legacy multi-line questions
// (including old decide-tier review rejections whose summary was duplicated in `question`).
export function presentQuestion(question: Question): PresentedQuestion {
  const rawQuestion = question.question.trim();
  const rawAbout = question.about?.trim() ?? '';

  const legacyReview = LEGACY_REVIEW_HEAD.exec(rawQuestion);
  if (legacyReview) {
    const [, tier, summaryRaw, bodyRaw = ''] = legacyReview;
    const summary = (summaryRaw ?? '').trim();
    const { markdown: itemsMd, count } = formatLegacyViolations(bodyRaw);
    const parts: string[] = [];
    if (summary) parts.push(translate('tsk.approval.legacyVerdictSummary', { summary }));
    if (itemsMd) parts.push(itemsMd);
    const countPart = count > 0 ? translate('tsk.approval.legacyCountPart', { count }) : '';
    return {
      title: translate('tsk.approval.legacyTitle', { tier: tier ?? '', countPart }),
      detail: parts.length > 0 ? parts.join('\n\n') : null,
      hint: rawAbout || null,
    };
  }

  const firstBreak = rawQuestion.indexOf('\n');
  if (firstBreak !== -1) {
    const head = rawQuestion.slice(0, firstBreak).trim();
    const rest = rawQuestion.slice(firstBreak + 1).trim();
    const isHintOnly = rawAbout === LEGACY_REVIEW_HINT;
    const detailParts = [rest, !isHintOnly ? rawAbout : ''].filter(Boolean);
    return {
      title: head || rawQuestion,
      detail: detailParts.length > 0 ? detailParts.join('\n\n') : null,
      hint: isHintOnly ? rawAbout : null,
    };
  }

  const isHintOnly = rawAbout === LEGACY_REVIEW_HINT;
  return {
    title: rawQuestion,
    detail: !isHintOnly && rawAbout ? rawAbout : null,
    hint: isHintOnly ? rawAbout : null,
  };
}

function shouldCollapseDetail(detail: string): boolean {
  return detail.length > 900 || detail.split('\n').length > 16;
}

// An option is a sentence of the Worker's or Router's, as long as it made it: it takes the lines it
// needs and never more than the card's width. The chosen one is outlined in ink.
const OPTION = [
  'flex min-h-hit max-w-full cursor-pointer items-center gap-2 rounded-md border border-border-strong bg-raised px-3 py-1 text-left text-sm shadow-xs transition-colors duration-100',
  'hover:bg-muted aria-pressed:border-primary aria-pressed:bg-brand-soft aria-pressed:font-medium aria-pressed:text-brand-foreground disabled:cursor-default disabled:opacity-50',
].join(' ');

function QuestionDetail({ detail, projectId }: { detail: string; projectId?: string }) {
  const { t } = useI18n();
  const collapsible = shouldCollapseDetail(detail);
  const [expanded, setExpanded] = useState(false);

  return (
    <div className="mt-2 rounded-lg border border-border/70 bg-muted/40 px-3 py-2.5 text-sm text-foreground">
      <div className={cn('relative', collapsible && !expanded && 'max-h-72 overflow-hidden')}>
        <Markdown
          text={detail}
          projectId={projectId}
          className="text-sm leading-relaxed [&>*:first-child]:mt-0 [&>*:last-child]:mb-0 [&_li]:my-1 [&_ol]:my-1.5 [&_ol]:pl-5 [&_p]:my-1.5 [&_ul]:my-1 [&_ul]:pl-5"
        />
        {collapsible && !expanded ? (
          <div className="pointer-events-none absolute inset-x-0 bottom-0 h-10 bg-gradient-to-t from-muted/95 to-transparent" aria-hidden="true" />
        ) : null}
      </div>
      {collapsible ? (
        <button
          type="button"
          className="mt-1.5 inline-flex items-center gap-1 text-xs font-medium text-primary hover:underline"
          onClick={() => setExpanded((value) => !value)}
        >
          {expanded ? <ChevronUp className="size-3.5" aria-hidden="true" /> : <ChevronDown className="size-3.5" aria-hidden="true" />}
          {expanded ? t('tsk.approval.collapseDetail') : t('tsk.approval.expandAll')}
        </button>
      ) : null}
    </div>
  );
}

function QuestionView({
  card,
  question,
  index,
  editing,
  draftKey,
  onChange,
}: {
  card: Approval;
  question: Question;
  index: number;
  editing: boolean;
  draftKey: string;
  onChange: () => void;
}) {
  const { t } = useI18n();
  const options = question.options ?? [];
  const other = useRef<HTMLTextAreaElement>(null);
  // Read draft without mutating the module map during render; create an entry only when edited.
  const draft = drafts.get(draftKey) ?? { choice: null, other: '', otherOpen: options.length === 0 };
  const update = (patch: Partial<Draft>): void => {
    drafts.set(draftKey, { ...draft, ...patch });
    onChange();
  };

  const presented = presentQuestion(question);
  const header = (
    <>
      <p className="font-semibold leading-snug text-foreground">{presented.title}</p>
      {presented.detail ? <QuestionDetail detail={presented.detail} projectId={card.project_id ?? undefined} /> : null}
      {presented.hint ? <p className="mt-1.5 text-xs text-muted-foreground">{presented.hint}</p> : null}
    </>
  );
  if (!editing) {
    const given = card.answers?.[index];
    const prior = card.prior_answers?.[index];
    const priorChanged = prior !== undefined && String(prior) !== String(given ?? '');
    const priorWho = priorChanged ? t(attributionMeta(priorAttribution(card)).labelKey) : '';
    return (
      <div>
        {header}
        {given === undefined ? null : (
          <p className="mt-1.5 text-sm font-medium text-foreground">{t('tsk.approval.answerPrefix', { answer: String(given) })}</p>
        )}
        {priorChanged ? (
          <p className="mt-1 text-xs text-muted-foreground line-through decoration-muted-foreground/60">
            {t('tsk.approval.priorAnswerLabel', { who: priorWho, answer: String(prior) })}
          </p>
        ) : null}
      </div>
    );
  }
  return (
    <div>
      {header}
      {options.length > 0 ? (
        <div className="mt-3 flex flex-wrap gap-2">
          {options.map((option, optionIndex) => {
            const picked = draft.choice === option && !draft.otherOpen;
            const recommended = optionIndex === question.recommend;
            return (
              <button
                key={optionIndex}
                type="button"
                aria-pressed={picked}
                {...(recommended ? { 'aria-description': t('tsk.approval.recommended') } : {})}
                className={OPTION}
                onClick={() => update({ choice: option, otherOpen: false })}
              >
                {picked ? <Check className="size-3.5 flex-none" aria-hidden="true" /> : null}
                <span className="min-w-0">{option}</span>
                {recommended ? <span aria-hidden="true" className="flex-none rounded-xs bg-hover px-1 text-2xs font-medium text-muted-foreground">{t('tsk.approval.recommended')}</span> : null}
              </button>
            );
          })}
          <button
            type="button"
            aria-pressed={draft.otherOpen}
            className={cn(OPTION, 'text-muted-foreground aria-pressed:text-foreground')}
            onClick={() => {
              update({ otherOpen: true });
              requestAnimationFrame(() => other.current?.focus());
            }}
          >
            {t('tsk.approval.otherOption')}
          </button>
        </div>
      ) : null}
      <Textarea
        ref={other}
        rows={2}
        hidden={!draft.otherOpen}
        aria-label={t('tsk.approval.otherAria')}
        placeholder={t('tsk.approval.otherPlaceholder')}
        className="mt-2 max-h-[40vh] overflow-y-auto"
        value={draft.other}
        onChange={(event) => update({ other: event.target.value })}
      />
    </div>
  );
}

type DirectAction = 'accept' | 'abandon' | null;

export function ApprovalCard({
  card,
  className,
  showProject = false,
  onActionComplete,
}: {
  card: Approval;
  className?: string;
  showProject?: boolean;
  onActionComplete?: (approvalId?: string) => void;
}) {
  const { t } = useI18n();
  const client = useQueryClient();
  const live = useContext(LiveContext);
  const [failure, setFailure] = useState<string | null>(null);
  // Pending is the module lock itself, so a sibling mount of the same card is pending too.
  const sending = useSubmitting(card.id);
  const [directAction, setDirectAction] = useState<DirectAction>(null);
  const [directNote, setDirectNote] = useState('');
  const [overriding, setOverriding] = useState(false);
  const [revokedNotice, setRevokedNotice] = useState(false);
  const [, redraw] = useState(0);
  const open = card.state === 'open';
  const answered = card.state === 'answered';
  const isProjectLevel = card.task_id == null;
  const isReviewEscalation = Boolean(card.review_task_id && card.task_id);
  const attribution = answered ? decisionAttribution(card) : null;
  const attrMeta = attribution ? attributionMeta(attribution) : null;
  const unreviewedAi = isUnreviewedAiDecision(card);
  const emergentLeadId = card.action?.kind === 'emergent_lead_created'
    ? (typeof card.action.lead_id === 'string' ? card.action.lead_id : (card.lead_id ?? null))
    : null;
  const canRevokeEmergentLead = Boolean(answered && !revokedNotice && card.project_id && emergentLeadId);
  const autoProceedLabel = open && card.mode === 'default_timeout' ? formatAutoProceedRemaining(card.auto_proceed_at, t) : null;
  const hasDefaults = open && card.mode === 'default_timeout' && Array.isArray(card.default_answers) && card.default_answers.length === card.questions.length;

  // With the stream up, the `changed` the same commit sends re-reads everything the ledger
  // touched: a read started here would cancel and restart that one for the same fact. With
  // the stream down nothing else would, so this decision's own reads — and its Task's — are
  // asked again behind the confirmed card, off the path the owner waits on.
  function reconcile(): void {
    if (live?.getState().connected) return;
    void invalidateDomains(client, ['approvals'], card.task_id ? { taskId: card.task_id } : {}).catch(() => undefined);
  }

  // Another tab answered it first, or the Worker's Task moved on under this card: the
  // ledger is the authority, so the one decision is read again rather than left holding an
  // answer the service never took. Asked for whatever the stream is doing — what came back
  // was not this tab's to keep — and off the path the owner waits on.
  function calibrate(): void {
    void invalidateDomains(client, ['approvals'], card.task_id ? { taskId: card.task_id } : {}).catch(() => undefined);
  }

  // Confirmed the moment the service took it: the caches carry the record, the owner is
  // free to move on, and the read that keeps the rest of the page in step is behind them.
  function confirm(answered: Approval, response: unknown): void {
    confirmInCaches(client, mergeApproval(answered, response));
    onActionComplete?.(card.id);
    reconcile();
  }

  async function submit(explicitAnswers?: unknown[]): Promise<void> {
    const answers = explicitAnswers ?? card.questions.map((_, index) => answerOf(drafts.get(`${card.id}:${index}`)));
    if (answers.some((answer) => answer == null || String(answer).trim() === '')) {
      setFailure(t('tsk.approval.answerAllRequired'));
      return;
    }
    if (!beginSubmit(card.id)) return;
    setFailure(null);
    try {
      const response = await post(`/api/approvals/${card.id}/answer`, { answers });
      for (let i = 0; i < card.questions.length; i += 1) {
        drafts.delete(`${card.id}:${i}`);
      }
      confirm({
        ...card,
        state: 'answered',
        answers,
        answered_by: 'console',
        answered_via: 'console',
        decided_at: new Date().toISOString(),
      }, response);
    } catch (error) {
      // A read the browser stopped is not the service refusing; the card says nothing.
      if (isAbortError(error)) return;
      // The answers stay where they were typed: the owner can send them again as they are.
      setFailure(messageOf(error));
      if (error instanceof ApiError && error.status === 409) calibrate();
    } finally {
      endSubmit(card.id);
    }
  }

  async function markReviewed(): Promise<void> {
    if (!beginSubmit(card.id)) return;
    setFailure(null);
    try {
      const response = await post(`/api/approvals/${card.id}/review`, {});
      confirm({ ...card, reviewed_at: new Date().toISOString(), reviewed_by: 'console' }, response);
    } catch (error) {
      if (isAbortError(error)) return;
      setFailure(messageOf(error));
    } finally {
      endSubmit(card.id);
    }
  }

  function startOverride(): void {
    card.questions.forEach((q, index) => {
      const current = card.answers?.[index] !== undefined ? String(card.answers[index]) : '';
      const opts = q.options ?? [];
      const matchesOption = opts.includes(current);
      drafts.set(`override:${card.id}:${index}`, {
        choice: matchesOption ? current : null,
        other: matchesOption ? '' : current,
        otherOpen: opts.length === 0 || (!matchesOption && current !== ''),
      });
    });
    setFailure(null);
    setOverriding(true);
    redraw((n) => n + 1);
  }

  function cancelOverride(): void {
    for (let i = 0; i < card.questions.length; i += 1) {
      drafts.delete(`override:${card.id}:${i}`);
    }
    setOverriding(false);
    setFailure(null);
  }

  async function submitOverride(): Promise<void> {
    const answers = card.questions.map((_, index) => answerOf(drafts.get(`override:${card.id}:${index}`)));
    if (answers.some((answer) => answer === '')) {
      setFailure(t('tsk.approval.answerAllRequired'));
      return;
    }
    if (!beginSubmit(card.id)) return;
    setFailure(null);
    try {
      const response = await post(`/api/approvals/${card.id}/override`, { answers });
      for (let i = 0; i < card.questions.length; i += 1) {
        drafts.delete(`override:${card.id}:${i}`);
      }
      setOverriding(false);
      const at = new Date().toISOString();
      // A change of conclusion keeps the one it replaced, as the ledger does: the card
      // still shows what it was changed from.
      confirm({
        ...card,
        answers,
        answered_by: 'console',
        answered_via: 'console',
        decided_at: at,
        prior_answers: card.prior_answers ?? card.answers,
        prior_answered_by: card.prior_answered_by ?? card.answered_by,
        prior_answered_via: card.prior_answered_via ?? card.answered_via,
        reviewed_at: at,
        reviewed_by: 'console',
      }, response);
    } catch (error) {
      if (isAbortError(error)) return;
      setFailure(messageOf(error));
    } finally {
      endSubmit(card.id);
    }
  }

  async function dismissProjectDecision(): Promise<void> {
    if (!beginSubmit(card.id)) return;
    setFailure(null);
    try {
      const response = await post(`/api/approvals/${card.id}/close`, {});
      confirm({ ...card, state: 'closed', decided_at: new Date().toISOString() }, response);
    } catch (error) {
      if (isAbortError(error)) return;
      setFailure(messageOf(error));
    } finally {
      endSubmit(card.id);
    }
  }

  async function revokeEmergentLead(): Promise<void> {
    if (!card.project_id || !emergentLeadId) return;
    if (!beginSubmit(card.id)) return;
    setFailure(null);
    try {
      await post(`/api/projects/${encodeURIComponent(card.project_id)}/leads/${encodeURIComponent(emergentLeadId)}/revoke-merge`, {});
      setRevokedNotice(true);
      onActionComplete?.(card.id);
      reconcile();
    } catch (error) {
      if (isAbortError(error)) return;
      setFailure(messageOf(error));
    } finally {
      endSubmit(card.id);
    }
  }

  async function submitDirect(action: 'accept' | 'abandon'): Promise<void> {
    if (!card.task_id) return;
    const note = directNote.trim();
    if (action === 'accept' && !note) {
      setFailure(t('tsk.approval.basisRequired'));
      return;
    }
    if (!beginSubmit(card.id)) return;
    setFailure(null);
    try {
      const body = action === 'accept' ? { basis: note, without_review: true } : { reason: note };
      const response = await post(`/api/tasks/${encodeURIComponent(card.task_id)}/${action}`, body);
      setDirectAction(null);
      setDirectNote('');
      // Accepting and abandoning both close every open decision of that Task; the card says
      // so at once instead of waiting for a wide re-read to take it away.
      confirm({ ...card, state: 'closed', decided_at: new Date().toISOString() }, response);
    } catch (error) {
      if (isAbortError(error)) return;
      setFailure(messageOf(error));
    } finally {
      endSubmit(card.id);
    }
  }

  const headerTitle = card.task_title || t('tsk.approval.projectFallback');
  const titleHref = card.task_id
    ? `/dispatch?task=${encodeURIComponent(card.task_id)}`
    : card.project_id
      ? `/agents/${encodeURIComponent(card.project_id)}/chat`
      : null;

  const HeaderIcon = open
    ? CircleHelp
    : attribution === 'ai'
      ? Bot
      : attribution === 'timeout'
        ? Clock
        : attribution === 'overridden'
          ? RotateCcw
          : UserCheck;

  const headerTone = open
    ? 'border-waiting-border bg-waiting-soft font-medium text-waiting-foreground'
    : attribution === 'ai'
      ? 'border-running-border/60 bg-running-soft/45 text-running-foreground'
      : attribution === 'timeout'
        ? 'border-waiting-border/60 bg-waiting-soft/45 text-waiting-foreground'
        : 'border-border bg-muted/60 text-muted-foreground';

  return (
    <section
      id={`approval-${card.id}`}
      aria-label={t('tsk.approval.cardAria', { title: headerTitle })}
      data-state={card.state}
      data-attribution={attribution ?? undefined}
      className={cn(
        'overflow-hidden rounded-xl border text-sm wrap-anywhere',
        open
          ? 'border-waiting-border bg-raised shadow-sm'
          : attribution === 'ai'
            ? 'border-running-border/50 bg-raised'
            : attribution === 'timeout'
              ? 'border-waiting-border/60 bg-raised'
              : 'border-border bg-muted/40 text-muted-foreground',
        className,
      )}
    >
      <div className={cn('flex flex-wrap items-center gap-x-1.5 gap-y-1 border-b px-3.5 py-2 text-xs', headerTone)}>
        <HeaderIcon className="size-3.5 flex-none" aria-hidden="true" />
        <span className="flex-none font-medium">
          {open ? t('home.waitingYou') : attrMeta ? t(attrMeta.labelKey) : t('tsk.approval.closed')}
        </span>
        <span aria-hidden="true">·</span>
        {titleHref ? (
          <Link to={titleHref} className="min-w-0 flex-1 truncate font-normal text-foreground no-underline hover:underline">
            {headerTitle}
          </Link>
        ) : (
          <span className="min-w-0 flex-1 truncate font-normal text-foreground">{headerTitle}</span>
        )}
        <div className="flex flex-wrap items-center gap-1.5">
          {showProject && card.project_name && card.project_id ? (
            <Link
              to={card.lead_id
                ? `/agents/${encodeURIComponent(card.project_id)}/chat?lead=${encodeURIComponent(card.lead_id)}`
                : `/agents/${encodeURIComponent(card.project_id)}/chat`}
              className="rounded-sm border border-border/80 bg-background/80 px-1.5 py-0.5 text-2xs font-medium text-muted-foreground no-underline hover:text-foreground"
            >
              {card.lead_name ? `${card.project_name} · ${card.lead_name}` : card.project_name}
            </Link>
          ) : card.lead_name && card.project_id && card.lead_id ? (
            <Link
              to={`/agents/${encodeURIComponent(card.project_id)}/chat?lead=${encodeURIComponent(card.lead_id)}`}
              className="rounded-sm border border-border/80 bg-background/80 px-1.5 py-0.5 text-2xs font-medium text-muted-foreground no-underline hover:text-foreground"
            >
              {card.lead_name}
            </Link>
          ) : null}
          {isProjectLevel ? (
            <Badge tone="plain">{t('tsk.approval.projectDecision')}</Badge>
          ) : null}
          {autoProceedLabel ? (
            <Badge tone="waiting" className="font-sans">
              <Clock className="size-3 flex-none" aria-hidden="true" />
              {autoProceedLabel}
            </Badge>
          ) : null}
          {card.review_task_id ? (
            <Link
              to={`/dispatch?task=${encodeURIComponent(card.review_task_id)}`}
              className="flex-none rounded px-1.5 py-0.5 text-2xs font-medium no-underline hover:underline"
            >
              {t('tsk.approval.viewReviewReport')}
            </Link>
          ) : null}
        </div>
      </div>
      <div className="grid gap-3.5 px-3.5 py-3">
        {card.questions.map((question, index) => (
          <QuestionView
            key={index}
            card={card}
            question={question}
            index={index}
            editing={open || overriding}
            draftKey={overriding ? `override:${card.id}:${index}` : `${card.id}:${index}`}
            onChange={() => redraw((n) => n + 1)}
          />
        ))}
        {card.next_step ? (
          <div className="flex items-start gap-2 rounded-lg border border-border/70 bg-muted/35 px-3 py-2 text-xs text-muted-foreground">
            <ArrowRight className="mt-0.5 size-3.5 flex-none text-primary" aria-hidden="true" />
            <span>{t('tsk.approval.nextStepLabel', { step: card.next_step })}</span>
          </div>
        ) : null}
        {open ? (
          <div className="grid gap-2.5">
            <div className="flex flex-wrap items-center gap-2">
              <Button variant="primary" disabled={sending} onClick={() => void submit()}>
                {sending ? t('common.sending') : t('tsk.approval.submitReply')}
              </Button>
              {hasDefaults ? (
                <Button variant="ghost" disabled={sending} onClick={() => void submit(card.default_answers ?? undefined)}>
                  <Sparkles className="size-3.5 flex-none" aria-hidden="true" />
                  {t('tsk.approval.proceedWithDefault')}
                </Button>
              ) : null}
              <div className="ml-auto flex flex-wrap items-center gap-2">
                {isReviewEscalation ? (
                  <Button
                    variant="ghost"
                    disabled={sending}
                    aria-expanded={directAction === 'accept'}
                    onClick={() => {
                      setFailure(null);
                      setDirectNote('');
                      setDirectAction((current) => (current === 'accept' ? null : 'accept'));
                    }}
                  >
                    {ACCEPT_WITHOUT_REVIEW_LABEL}
                  </Button>
                ) : null}
                {isProjectLevel ? (
                  <Button variant="ghost" disabled={sending} onClick={() => void dismissProjectDecision()}>
                    {t('tsk.approval.dismissDecision')}
                  </Button>
                ) : (
                  <Button
                    variant="danger"
                    disabled={sending}
                    aria-expanded={directAction === 'abandon'}
                    onClick={() => {
                      setFailure(null);
                      setDirectNote('');
                      setDirectAction((current) => (current === 'abandon' ? null : 'abandon'));
                    }}
                  >
                    {t('tsk.actions.abandonTask')}
                  </Button>
                )}
              </div>
            </div>
            {directAction === 'accept' ? (
              <div className="grid gap-2 rounded-lg border border-border bg-muted/50 p-3">
                <p className="text-xs text-muted-foreground">{t('tsk.approval.directAcceptHint')}</p>
                <Textarea
                  rows={2}
                  aria-label={t('tsk.actions.acceptWithoutReviewAria')}
                  placeholder={t('tsk.approval.directAcceptPlaceholder')}
                  className="max-h-[30vh] overflow-y-auto"
                  value={directNote}
                  readOnly={sending}
                  onChange={(event) => setDirectNote(event.target.value)}
                />
                <div className="flex flex-wrap items-center gap-2">
                  <Button variant="primary" disabled={sending || !directNote.trim()} onClick={() => void submitDirect('accept')}>
                    {sending ? t('common.sending') : t('tsk.actions.confirmPrefix', { label: ACCEPT_WITHOUT_REVIEW_LABEL })}
                  </Button>
                  <Button variant="ghost" disabled={sending} onClick={() => { setDirectAction(null); setFailure(null); }}>{t('common.cancel')}</Button>
                </div>
              </div>
            ) : null}
            {directAction === 'abandon' ? (
              <div className="grid gap-2 rounded-lg border border-border bg-muted/50 p-3">
                <p className="text-xs text-muted-foreground">{t('tsk.approval.abandonConfirm')}</p>
                <Textarea
                  rows={2}
                  aria-label={t('tsk.actions.abandonReasonAria')}
                  placeholder={t('tsk.actions.abandonReasonPlaceholder')}
                  className="max-h-[30vh] overflow-y-auto"
                  value={directNote}
                  readOnly={sending}
                  onChange={(event) => setDirectNote(event.target.value)}
                />
                <div className="flex flex-wrap items-center gap-2">
                  <Button variant="danger-solid" disabled={sending} onClick={() => void submitDirect('abandon')}>
                    {sending ? t('common.sending') : t('tsk.actions.confirmAbandon')}
                  </Button>
                  <Button variant="ghost" disabled={sending} onClick={() => { setDirectAction(null); setFailure(null); }}>{t('common.cancel')}</Button>
                </div>
              </div>
            ) : null}
          </div>
        ) : answered ? (
          overriding ? (
            <div className="grid gap-2 rounded-lg border border-border bg-muted/50 p-3">
              <p className="text-xs text-muted-foreground">{t('tsk.approval.overrideHint')}</p>
              <div className="flex flex-wrap items-center gap-2">
                <Button variant="primary" size="sm" disabled={sending} onClick={() => void submitOverride()}>
                  {sending ? t('common.sending') : t('tsk.approval.overrideConfirm')}
                </Button>
                <Button variant="ghost" size="sm" disabled={sending} onClick={cancelOverride}>
                  {t('common.cancel')}
                </Button>
              </div>
            </div>
          ) : (
            <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border/60 pt-2 text-xs text-muted-foreground">
              <div className="flex flex-wrap items-center gap-2">
                {attrMeta ? <Badge tone={attrMeta.tone} className="font-sans">{t(attrMeta.labelKey)}</Badge> : null}
                {card.reviewed_at && (attribution === 'ai' || attribution === 'timeout') ? (
                  <Badge tone="success" className="font-sans">
                    <CheckCheck className="size-3 flex-none" aria-hidden="true" />
                    {t('tsk.approval.reviewedByOwner')}
                  </Badge>
                ) : null}
                {card.answered_via && !['router', 'advisory', 'timeout'].includes(card.answered_via) ? (
                  <span>{t('tsk.approval.answeredVia', { via: card.answered_via })}</span>
                ) : null}
                {card.decided_at ? <Time at={card.decided_at} /> : null}
              </div>
              <div className="flex flex-wrap items-center gap-1.5">
                {canRevokeEmergentLead ? (
                  <Button
                    variant="danger"
                    size="sm"
                    disabled={sending}
                    className="h-7 min-h-0 px-2.5 text-xs"
                    onClick={() => void revokeEmergentLead()}
                  >
                    <RotateCcw className="size-3 flex-none" aria-hidden="true" />
                    {t('tsk.approval.revokeMergeLead')}
                  </Button>
                ) : null}
                {unreviewedAi ? (
                  <Button
                    variant="primary"
                    size="sm"
                    disabled={sending}
                    className="h-7 min-h-0 px-2.5 text-xs"
                    onClick={() => void markReviewed()}
                  >
                    <CheckCheck className="size-3 flex-none" aria-hidden="true" />
                    {t('tsk.approval.confirmReviewed')}
                  </Button>
                ) : null}
                <Button variant="ghost" size="sm" className="h-7 min-h-0 px-2 text-xs" onClick={startOverride}>
                  <Pencil className="size-3 flex-none" aria-hidden="true" />
                  {t('tsk.approval.overrideBtn')}
                </Button>
              </div>
              {revokedNotice ? (
                <p className="w-full text-xs text-success-foreground">{t('tsk.approval.revokeMergeLeadDone')}</p>
              ) : null}
            </div>
          )
        ) : (
          <p>{t('tsk.approval.closed')}</p>
        )}
        {failure ? <p role="alert" className="text-destructive">{failure}</p> : null}
      </div>
    </section>
  );
}
