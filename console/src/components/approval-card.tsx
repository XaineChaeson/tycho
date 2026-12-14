// A structured decision card (agent-level or task-level), shown in agent conversation streams.
// Shares the unified Wave 2E ActionCardShell, tactile radio rows, and compact settled summary card.
// Picking only marks the choice; nothing is sent until submit or override confirm.
import { useQueryClient, type QueryClient } from '@tanstack/react-query';
import { ArrowRight, Bot, Check, CheckCheck, Clock, ExternalLink, Pencil, RotateCcw, Sparkles } from 'lucide-react';
import { useContext, useState, useSyncExternalStore } from 'react';
import { Link } from 'react-router';
import { ACCEPT_WITHOUT_REVIEW_LABEL } from '@shared/review.ts';
import { decisionAttribution, isTerminalTaskState, isUnreviewedAiDecision, type DecisionAttribution } from '@shared/task-semantics.ts';
import { formatTime, fullTime } from '@shared/time.ts';
import { Time } from '@/components/bits';
import { Markdown } from '@/components/markdown';
import { Button } from '@/components/ui/button';
import { Textarea } from '@/components/ui/input';
import { ApiError, isAbortError, messageOf, post } from '@/lib/api';
import { useI18n, type MessageKey } from '@/lib/i18n';
import { LiveContext } from '@/lib/live-context';
import { approvalsQuery, overviewQuery, taskQuery } from '@/lib/queries';
import { invalidateDomains } from '@/lib/query-bus';
import type { Approval, Overview, Question, TaskPage } from '@/lib/types';
import { cn } from '@/lib/utils';
import { humanizeDisplayPath } from '@/v1/primitives';
import { useActionCardCopy } from './action-card-copy';
import { ActionCardShell, ActionStatusPill, SettledSummaryCard, type ActionPillTone } from './action-card-shell';
import { DecisionOptionRows, DecisionQuestionHeading, formatQuestionIndex, summarizeDecisionCard } from './decision-controls';
import { attributionMeta, RecordedQuestion } from './decision-reading';

interface Draft {
  choice: string | null;
  other: string;
  otherOpen: boolean;
}

export { presentQuestion, attributionMeta, priorAttribution } from './decision-reading';
export { decisionAttribution, isUnreviewedAiDecision, type DecisionAttribution };

export function formatAutoProceedRemaining(autoProceedAt: string | null | undefined, t: (key: MessageKey, params?: Record<string, string | number>) => string): string | null {
  if (!autoProceedAt) return null;
  const target = Date.parse(autoProceedAt);
  if (Number.isNaN(target)) return null;
  const diffMinutes = Math.ceil((target - Date.now()) / 60_000);
  if (diffMinutes <= 0) return t('tsk.approval.autoProceedSoon');
  return t('tsk.approval.autoProceedIn', { minutes: diffMinutes });
}

// Draft answers persist across route navigation while the console tab remains open.
const drafts = new Map<string, Draft>();

// One POST per decision at a time across concurrent mounts of the same card.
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

function mergeApproval(card: Approval, response: unknown): Approval {
  const given = (response as { approval?: unknown } | null | undefined)?.approval;
  if (given !== null && typeof given === 'object' && (given as { id?: unknown }).id === card.id) {
    return { ...card, ...(given as Partial<Approval>) };
  }
  return card;
}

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
    const taskStillCounted = mine?.task_id != null && approvals.some((card) => card.task_id === mine.task_id);
    const waiting = !wasOpen || taskStillCounted ? page.counts.waiting : Math.max(0, page.counts.waiting - 1);
    return {
      ...page,
      approvals,
      counts: { ...page.counts, waiting },
      ...(answered.state === 'answered' && wasOpen
        ? { recent_decisions: [answered, ...(page.recent_decisions ?? [])].slice(0, 8) }
        : {}),
    };
  });
}

const answerOf = (draft: Draft | undefined): string => (!draft ? '' : draft.otherOpen ? draft.other.trim() : draft.choice ?? '');

function statusPillFor(
  open: boolean,
  attribution: DecisionAttribution | null,
  reviewed: boolean,
): { tone: ActionPillTone; icon?: ReturnType<typeof Check> } {
  if (open) return { tone: 'waiting' };
  if (attribution === 'ai') {
    return {
      tone: reviewed ? 'success' : 'running',
      icon: reviewed
        ? <Check className="size-3 flex-none" aria-hidden="true" />
        : <Bot className="size-3 flex-none" aria-hidden="true" />,
    };
  }
  if (attribution === 'timeout') {
    return {
      tone: reviewed ? 'success' : 'waiting',
      icon: reviewed
        ? <Check className="size-3 flex-none" aria-hidden="true" />
        : <Clock className="size-3 flex-none" aria-hidden="true" />,
    };
  }
  if (attribution === 'owner' || attribution === 'overridden') {
    return { tone: 'success', icon: <Check className="size-3 flex-none" aria-hidden="true" /> };
  }
  return { tone: 'neutral' };
}

function QuestionView({
  card,
  question,
  index,
  total,
  editing,
  sending,
  draftKey,
  onSubmit,
  onChange,
}: {
  card: Approval;
  question: Question;
  index: number;
  total: number;
  editing: boolean;
  sending: boolean;
  draftKey: string;
  onSubmit: () => void;
  onChange: () => void;
}) {
  const { t } = useI18n();
  const options = question.options ?? [];
  const draft = drafts.get(draftKey) ?? { choice: null, other: '', otherOpen: options.length === 0 };
  const update = (patch: Partial<Draft>): void => {
    drafts.set(draftKey, { ...draft, ...patch });
    onChange();
  };

  const projectId = card.project_id ?? undefined;
  if (!editing) {
    return (
      <div className={cn('min-w-0', total > 1 && 'flex items-start gap-2.5')}>
        {total > 1 ? (
          <span className="action-q-index mt-0.5" aria-hidden="true">
            {formatQuestionIndex(index)}
          </span>
        ) : null}
        <div className="min-w-0 flex-1">
          <RecordedQuestion card={card} question={question} index={index} />
        </div>
      </div>
    );
  }

  return (
    <div className="flex min-w-0 flex-col gap-3">
      <DecisionQuestionHeading question={question} index={index} total={total} projectId={projectId} />
      <DecisionOptionRows
        question={question}
        selectedChoice={draft.choice}
        otherOpen={draft.otherOpen}
        otherValue={draft.other}
        disabled={sending}
        selectionRole="toggle"
        otherAriaLabel={t('tsk.approval.otherAria')}
        otherPlaceholder={t('tsk.approval.otherPlaceholder')}
        onSelectOption={(option) => update({ choice: option, otherOpen: false })}
        onSelectOther={() => update({ otherOpen: true })}
        onChangeOther={(next) => update({ other: next })}
        onSubmitShortcut={onSubmit}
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
  const copy = useActionCardCopy();
  const client = useQueryClient();
  const live = useContext(LiveContext);
  const [failure, setFailure] = useState<string | null>(null);
  const sending = useSubmitting(card.id);
  const [directAction, setDirectAction] = useState<DirectAction>(null);
  const [directNote, setDirectNote] = useState('');
  const [overrideRequested, setOverriding] = useState(false);
  const [revokedNotice, setRevokedNotice] = useState(false);
  const [, redraw] = useState(0);

  const terminal = isTerminalTaskState(card.task_state ?? '');
  const overriding = overrideRequested && !terminal;
  const open = !terminal && card.state === 'open';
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

  function reconcile(): void {
    if (live?.getState().connected) return;
    void invalidateDomains(client, ['approvals'], card.task_id ? { taskId: card.task_id } : {}).catch(() => undefined);
  }

  function calibrate(): void {
    void invalidateDomains(client, ['approvals'], card.task_id ? { taskId: card.task_id } : {}).catch(() => undefined);
  }

  function confirm(settled: Approval, response: unknown): void {
    confirmInCaches(client, mergeApproval(settled, response));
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
      const response = await post(`/api/approvals/${card.id}/answer`, {
        answers,
        ...(card.task_model_version != null ? { expected_model_version: card.task_model_version } : {}),
      });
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
      if (isAbortError(error)) return;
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
      const response = await post(`/api/approvals/${card.id}/override`, {
        answers,
        ...(card.task_model_version != null ? { expected_model_version: card.task_model_version } : {}),
      });
      for (let i = 0; i < card.questions.length; i += 1) {
        drafts.delete(`override:${card.id}:${i}`);
      }
      setOverriding(false);
      const at = new Date().toISOString();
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
      if (error instanceof ApiError && error.status === 409) calibrate();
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
      confirm({ ...card, state: 'closed', decided_at: new Date().toISOString() }, response);
    } catch (error) {
      if (isAbortError(error)) return;
      setFailure(messageOf(error));
    } finally {
      endSubmit(card.id);
    }
  }

  const headerTitle = humanizeDisplayPath(card.task_title || t('tsk.approval.projectFallback'));
  const titleHref = card.task_id
    ? `/dispatch?task=${encodeURIComponent(card.task_id)}`
    : card.project_id
      ? `/agents/${encodeURIComponent(card.project_id)}/chat`
      : null;

  const statusText = open
    ? t('home.waitingYou')
    : attrMeta
      ? t(attrMeta.labelKey)
      : t('tsk.approval.closed');
  const pillSpec = statusPillFor(open, attribution, Boolean(card.reviewed_at));
  const statusPill = (
    <ActionStatusPill tone={pillSpec.tone} icon={pillSpec.icon}>
      {statusText}
    </ActionStatusPill>
  );

  const sourceLabel = showProject && card.project_name
    ? (card.lead_name
      ? `${humanizeDisplayPath(card.project_name)} · ${humanizeDisplayPath(card.lead_name)}`
      : humanizeDisplayPath(card.project_name))
    : card.lead_name
      ? humanizeDisplayPath(card.lead_name)
      : null;
  const stamp = card.decided_at ?? card.created_at;

  const headerMeta = (
    <>
      {sourceLabel && card.project_id ? (
        <Link
          to={card.lead_id
            ? `/agents/${encodeURIComponent(card.project_id)}/chat?lead=${encodeURIComponent(card.lead_id)}`
            : `/agents/${encodeURIComponent(card.project_id)}/chat`}
          className="text-xs font-medium text-[var(--fg-secondary)] no-underline hover:text-[var(--fg-primary)] hover:underline"
        >
          {sourceLabel}
        </Link>
      ) : sourceLabel ? (
        <span className="text-xs text-[var(--fg-secondary)]">{sourceLabel}</span>
      ) : null}
      {card.questions.length > 1 && open ? (
        <span className="font-mono text-[11px] text-[var(--fg-tertiary)] tabular-nums">
          {copy('wave2e.card.questionProgress', { count: card.questions.length })}
        </span>
      ) : null}
      {autoProceedLabel ? (
        <span className="inline-flex items-center gap-1 rounded-full bg-[var(--state-waiting-soft)] px-2 py-0.5 text-[11px] font-medium text-[var(--state-waiting)] tabular-nums">
          <Clock className="size-3 flex-none" aria-hidden="true" />
          <span>{autoProceedLabel}</span>
        </span>
      ) : null}
      {card.review_task_id ? (
        <Link
          to={`/dispatch?task=${encodeURIComponent(card.review_task_id)}`}
          className="inline-flex items-center gap-1 text-xs font-medium text-[var(--accent)] no-underline hover:underline"
        >
          <span>{t('tsk.approval.viewReviewReport')}</span>
          <ExternalLink className="size-3 flex-none" aria-hidden="true" />
        </Link>
      ) : null}
      {stamp ? (
        <time
          dateTime={stamp}
          title={fullTime(stamp)}
          className="font-mono text-[11px] text-[var(--fg-tertiary)] tabular-nums"
        >
          {formatTime(stamp)}
        </time>
      ) : null}
    </>
  );

  // Terminal, closed, owner-settled, or already-reviewed cards collapse into a sleek,
  // high-density read-only summary card (zero disabled form controls in the chat flow).
  // Unreviewed AI/advisory decisions remain expanded so the owner can inspect their Markdown conclusion.
  const awaitingAiAudit = !terminal && answered && (
    unreviewedAi || ((card.answered_by === 'router' || card.answered_via === 'advisory') && !card.reviewed_at)
  );
  const isCompactSettled = !open && !overriding && (terminal || card.state === 'closed' || (answered && !awaitingAiAudit));

  if (isCompactSettled) {
    const excerpt = summarizeDecisionCard(card, copy('wave2e.card.readOnlyClosed'));
    const canEditSettled = !terminal && answered;
    return (
      <SettledSummaryCard
        id={`approval-${card.id}`}
        ariaLabel={terminal ? headerTitle : t('tsk.approval.cardAria', { title: headerTitle })}
        dataSlot="approval-card"
        dataState={card.state}
        dataAttribution={attribution ?? undefined}
        statusPill={statusPill}
        title={headerTitle}
        meta={headerMeta}
        summary={
          <span>
            {excerpt.text}
            {excerpt.count > 1 ? (
              <span className="ml-1.5 font-mono text-[11px] text-[var(--fg-tertiary)] tabular-nums">
                · {copy('wave2e.card.answeredSummaryCount', { count: excerpt.count })}
              </span>
            ) : null}
          </span>
        }
        className={className}
      >
        <div className={cn('flex flex-col', card.questions.length > 1 ? 'divide-y divide-[var(--border-subtle)]' : 'gap-3')}>
          {card.questions.map((question, index) => (
            <div key={index} className={card.questions.length > 1 ? 'py-3 first:pt-0 last:pb-0' : undefined}>
              <QuestionView
                card={card}
                question={question}
                index={index}
                total={card.questions.length}
                editing={false}
                sending={false}
                draftKey={`${card.id}:${index}`}
                onSubmit={() => undefined}
                onChange={() => undefined}
              />
            </div>
          ))}
        </div>
        {card.next_step ? (
          <div className="flex items-start gap-2 border-t border-[var(--border-subtle)] pt-3 text-xs text-[var(--fg-secondary)]">
            <ArrowRight className="mt-0.5 size-3.5 flex-none text-[var(--accent)]" aria-hidden="true" />
            <div className="min-w-0 flex-1">
              <span className="font-medium text-[var(--fg-primary)]">{t('v1b3.inbox.nextStepLabel')}</span>
              <Markdown text={humanizeDisplayPath(card.next_step)} projectId={card.project_id ?? undefined} />
            </div>
          </div>
        ) : null}
        <div className="flex flex-wrap items-center justify-between gap-2 border-t border-[var(--border-subtle)] pt-2.5 text-xs text-[var(--fg-tertiary)]">
          <div className="flex flex-wrap items-center gap-2">
            {titleHref ? (
              <Link to={titleHref} className="font-medium text-[var(--fg-secondary)] no-underline hover:text-[var(--fg-primary)] hover:underline">
                {headerTitle}
              </Link>
            ) : null}
            {card.reviewed_at && (attribution === 'ai' || attribution === 'timeout') ? (
              <span className="inline-flex items-center gap-1 text-[var(--state-success)]">
                <CheckCheck className="size-3 flex-none" aria-hidden="true" />
                {t('tsk.approval.reviewedByOwner')}
              </span>
            ) : null}
            {card.answered_via && !['router', 'advisory', 'timeout'].includes(card.answered_via) ? (
              <span>{t('tsk.approval.answeredVia', { via: card.answered_via })}</span>
            ) : null}
            {card.decided_at ? <Time at={card.decided_at} /> : null}
          </div>
          {canEditSettled ? (
            <div className="flex flex-wrap items-center gap-1.5">
              {canRevokeEmergentLead ? (
                <Button variant="danger" size="sm" disabled={sending} onClick={() => void revokeEmergentLead()}>
                  <RotateCcw className="size-3 flex-none" aria-hidden="true" />
                  {t('tsk.approval.revokeMergeLead')}
                </Button>
              ) : null}
              <Button variant="ghost" size="sm" onClick={startOverride}>
                <Pencil className="size-3 flex-none" aria-hidden="true" />
                {t('tsk.approval.overrideBtn')}
              </Button>
            </div>
          ) : null}
        </div>
        {revokedNotice ? (
          <p className="text-xs text-[var(--state-success)]">{t('tsk.approval.revokeMergeLeadDone')}</p>
        ) : null}
        {failure ? <p role="alert" className="text-xs text-[var(--state-failed)]">{failure}</p> : null}
      </SettledSummaryCard>
    );
  }

  const titleNode = titleHref ? (
    <Link to={titleHref} className="text-inherit no-underline hover:text-[var(--accent)] hover:underline">
      {headerTitle}
    </Link>
  ) : headerTitle;

  const footer = open ? (
    <>
      <footer className="action-card-footer">
        <div className="action-card-footer-group">
          {isReviewEscalation ? (
            <Button
              variant="ghost"
              size="sm"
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
            <Button variant="ghost" size="sm" disabled={sending} onClick={() => void dismissProjectDecision()}>
              {t('tsk.approval.dismissDecision')}
            </Button>
          ) : (
            <Button
              variant="danger"
              size="sm"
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
        <div className="action-card-footer-group action-card-footer-primary">
          {hasDefaults ? (
            <Button variant="secondary" size="sm" disabled={sending} onClick={() => void submit(card.default_answers ?? undefined)}>
              <Sparkles className="size-3.5 flex-none" aria-hidden="true" />
              {t('tsk.approval.proceedWithDefault')}
            </Button>
          ) : null}
          <Button variant="primary" size="md" disabled={sending} onClick={() => void submit()}>
            {sending ? t('common.sending') : t('tsk.approval.submitReply')}
          </Button>
        </div>
      </footer>

      {directAction === 'accept' ? (
        <div className="action-inline-panel">
          <p className="text-xs text-[var(--fg-secondary)]">{t('tsk.approval.directAcceptHint')}</p>
          <Textarea
            rows={2}
            aria-label={t('tsk.actions.acceptWithoutReviewAria')}
            placeholder={t('tsk.approval.directAcceptPlaceholder')}
            className="max-h-[30vh] overflow-y-auto"
            value={directNote}
            readOnly={sending}
            onChange={(event) => setDirectNote(event.target.value)}
          />
          <div className="flex flex-wrap items-center justify-end gap-2">
            <Button variant="ghost" size="sm" disabled={sending} onClick={() => { setDirectAction(null); setFailure(null); }}>
              {t('common.cancel')}
            </Button>
            <Button variant="primary" size="sm" disabled={sending || !directNote.trim()} onClick={() => void submitDirect('accept')}>
              {sending ? t('common.sending') : t('tsk.actions.confirmPrefix', { label: ACCEPT_WITHOUT_REVIEW_LABEL })}
            </Button>
          </div>
        </div>
      ) : null}

      {directAction === 'abandon' ? (
        <div className="action-inline-panel">
          <p className="text-xs text-[var(--fg-secondary)]">{t('tsk.approval.abandonConfirm')}</p>
          <Textarea
            rows={2}
            aria-label={t('tsk.actions.abandonReasonAria')}
            placeholder={t('tsk.actions.abandonReasonPlaceholder')}
            className="max-h-[30vh] overflow-y-auto"
            value={directNote}
            readOnly={sending}
            onChange={(event) => setDirectNote(event.target.value)}
          />
          <div className="flex flex-wrap items-center justify-end gap-2">
            <Button variant="ghost" size="sm" disabled={sending} onClick={() => { setDirectAction(null); setFailure(null); }}>
              {t('common.cancel')}
            </Button>
            <Button variant="danger-solid" size="sm" disabled={sending} onClick={() => void submitDirect('abandon')}>
              {sending ? t('common.sending') : t('tsk.actions.confirmAbandon')}
            </Button>
          </div>
        </div>
      ) : null}
    </>
  ) : overriding ? (
    <div className="action-inline-panel">
      <p className="text-xs text-[var(--fg-secondary)]">{t('tsk.approval.overrideHint')}</p>
      <div className="flex flex-wrap items-center justify-end gap-2">
        <Button variant="ghost" size="sm" disabled={sending} onClick={cancelOverride}>
          {t('common.cancel')}
        </Button>
        <Button variant="primary" size="sm" disabled={sending} onClick={() => void submitOverride()}>
          {sending ? t('common.sending') : t('tsk.approval.overrideConfirm')}
        </Button>
      </div>
    </div>
  ) : answered ? (
    <footer className="action-card-footer">
      <div className="action-card-footer-group text-xs text-[var(--fg-tertiary)]">
        {card.answered_via && !['router', 'advisory', 'timeout'].includes(card.answered_via) ? (
          <span>{t('tsk.approval.answeredVia', { via: card.answered_via })}</span>
        ) : null}
        {card.decided_at ? <Time at={card.decided_at} /> : null}
      </div>
      {!terminal ? (
        <div className="action-card-footer-group action-card-footer-primary">
          {canRevokeEmergentLead ? (
            <Button variant="danger" size="sm" disabled={sending} onClick={() => void revokeEmergentLead()}>
              <RotateCcw className="size-3 flex-none" aria-hidden="true" />
              {t('tsk.approval.revokeMergeLead')}
            </Button>
          ) : null}
          <Button variant="ghost" size="sm" onClick={startOverride}>
            <Pencil className="size-3 flex-none" aria-hidden="true" />
            {t('tsk.approval.overrideBtn')}
          </Button>
          {unreviewedAi ? (
            <Button variant="primary" size="sm" disabled={sending} onClick={() => void markReviewed()}>
              <CheckCheck className="size-3.5 flex-none" aria-hidden="true" />
              {t('tsk.approval.confirmReviewed')}
            </Button>
          ) : null}
        </div>
      ) : null}
    </footer>
  ) : undefined;

  return (
    <ActionCardShell
      id={`approval-${card.id}`}
      ariaLabel={terminal ? headerTitle : t('tsk.approval.cardAria', { title: headerTitle })}
      dataSlot="approval-card"
      dataState={card.state}
      dataAttribution={attribution ?? undefined}
      emphasis="active"
      statusPill={statusPill}
      title={titleNode}
      meta={headerMeta}
      footer={footer}
      className={className}
    >
      <div className={cn('flex flex-col', card.questions.length > 1 ? 'divide-y divide-[var(--border-subtle)]' : 'gap-3.5')}>
        {card.questions.map((question, index) => (
          <div key={index} className={card.questions.length > 1 ? 'py-3.5 first:pt-0 last:pb-0' : undefined}>
            <QuestionView
              card={card}
              question={question}
              index={index}
              total={card.questions.length}
              editing={open || overriding}
              sending={sending}
              onSubmit={() => void (overriding ? submitOverride() : submit())}
              draftKey={overriding ? `override:${card.id}:${index}` : `${card.id}:${index}`}
              onChange={() => redraw((n) => n + 1)}
            />
          </div>
        ))}
      </div>

      {card.next_step ? (
        <div className="flex items-start gap-2 border-t border-[var(--border-subtle)] pt-3 text-xs text-[var(--fg-secondary)]">
          <ArrowRight className="mt-0.5 size-3.5 flex-none text-[var(--accent)]" aria-hidden="true" />
          <div className="min-w-0 flex-1">
            <span className="font-medium text-[var(--fg-primary)]">{t('v1b3.inbox.nextStepLabel')}</span>
            <Markdown text={humanizeDisplayPath(card.next_step)} projectId={card.project_id ?? undefined} />
          </div>
        </div>
      ) : null}

      {revokedNotice ? (
        <p className="text-xs text-[var(--state-success)]">{t('tsk.approval.revokeMergeLeadDone')}</p>
      ) : null}
      {failure ? (
        <p role="alert" className="rounded-[var(--radius-v1-sm)] bg-[var(--state-failed-soft)] px-3 py-2 text-xs text-[var(--state-failed)] wrap-anywhere">
          {failure}
        </p>
      ) : null}
    </ActionCardShell>
  );
}
