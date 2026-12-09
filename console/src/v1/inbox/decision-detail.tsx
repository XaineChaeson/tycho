// Decision card detail inspector inside Global Inbox (`#/v1/inbox`).
// Covers default_timeout countdown, owner/ai/timeout/overridden attribution,
// inline answer / review / override / close / emergent-lead revoke, and run-lock write gating.
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { ArrowUpRight, Clock, Lock, RotateCcw, Sparkles } from 'lucide-react';
import { useEffect, useState } from 'react';
import { Link } from 'react-router';
import { decisionAttribution, isTerminalTaskState, isUnreviewedAiDecision } from '@shared/task-semantics.ts';
import { formatTime, fullTime } from '@shared/time.ts';
import { ApiError, messageOf, post } from '@/lib/api';
import { answerDisplayText, DecisionQuestion, DecisionConclusion } from '@/components/decision-reading';
import { Markdown } from '@/components/markdown';
import { sendsOnEnter, useCoarsePointer } from '@/lib/message-enter';
import { useI18n } from '@/lib/i18n';
import { invalidateDomains } from '@/lib/query-bus';
import { taskQuery } from '@/lib/queries';
import type { Approval, Project } from '@/lib/types';
import { cn } from '@/lib/utils';
import {
  humanizeDisplayPath,
  V1Badge,
  V1Button,
  V1ConfirmDialog,
  V1SectionLabel,
} from '../primitives.tsx';
import {
  attributionBadgeOf,
  beginCardSubmit,
  endCardSubmit,
  formatCountdownLabel,
  priorAttributionOf,
  useCardSubmitting,
} from './inbox-model.ts';

function initialDraftFor(card: Approval): string[] {
  return card.questions.map((_, idx) => {
    const existing = card.answers?.[idx];
    if (existing !== undefined && existing !== null) return answerDisplayText(existing);
    return '';
  });
}

export function InboxDecisionDetail({
  card,
  agentById,
  historical = false,
}: {
  card: Approval;
  historical?: boolean;
  agentById: ReadonlyMap<string, Project>;
}) {
  const { t } = useI18n();
  const client = useQueryClient();
  const coarse = useCoarsePointer();
  const submitting = useCardSubmitting(card.id);

  const [drafts, setDrafts] = useState<string[]>(() => initialDraftFor(card));
  const [overriding, setOverriding] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const [confirmCloseOpen, setConfirmCloseOpen] = useState(false);
  const [confirmRevokeOpen, setConfirmRevokeOpen] = useState(false);
  const [revokedDone, setRevokedDone] = useState(false);
  const [directBasis, setDirectBasis] = useState('');
  const [confirmDirectAcceptOpen, setConfirmDirectAcceptOpen] = useState(false);
  const [abandonReason, setAbandonReason] = useState('');
  const [confirmAbandonOpen, setConfirmAbandonOpen] = useState(false);

  // Sync draft when switching between cards.
  useEffect(() => {
    setDrafts(initialDraftFor(card));
    setOverriding(false);
    setError(null);
    setNotice(null);
    setRevokedDone(false);
    setDirectBasis('');
  }, [card.id, card.state]);

  // Live minute ticker for `default_timeout` countdown.
  useEffect(() => {
    if (card.state !== 'open' || card.mode !== 'default_timeout' || !card.auto_proceed_at) return undefined;
    const timer = window.setInterval(() => setNowMs(Date.now()), 30_000);
    return () => window.clearInterval(timer);
  }, [card.state, card.mode, card.auto_proceed_at]);

  // Fetch linked task when `task_id` exists so we enforce run-lock write gates cleanly.
  const linkedTask = useQuery({
    ...taskQuery(card.task_id ?? ''),
    enabled: Boolean(card.task_id),
    retry: false,
  });

  const activeRunLocked = Boolean(
    card.task_id && (
      linkedTask.data?.runs.some((run) => run.state !== 'ended')
      || linkedTask.data?.task.state === 'needs_verification'
    ),
  );

  const terminal = isTerminalTaskState(linkedTask.data?.task.state ?? card.task_state ?? '');
  const isOpen = !terminal && !historical && card.state === 'open';
  const isAnswered = card.state === 'answered';
  const isClosed = card.state === 'closed' || !isOpen && card.state === 'open';
  const attr = isAnswered ? decisionAttribution(card) : null;
  const attrBadge = attr ? attributionBadgeOf(attr, t) : null;
  const unreviewed = isUnreviewedAiDecision(card);
  const countdown = isOpen && card.mode === 'default_timeout'
    ? formatCountdownLabel(card.auto_proceed_at, nowMs, t)
    : null;
  const recommended = card.questions.map(q => q.recommend == null ? '' : q.options?.[q.recommend] ?? '');
  const hasRecommendation = recommended.length > 0 && recommended.every(Boolean);
  const agentName = (card.project_id ? agentById.get(card.project_id)?.name : null)
    ?? card.project_name
    ?? t('v1b3.inbox.agentFallback');

  const projectId = card.project_id ?? undefined;
  const canRevokeLead = card.action?.kind === 'emergent_lead_created'
    && Boolean(card.action.lead_id)
    && Boolean(card.action.project_id ?? card.project_id)
    && !revokedDone;

  async function refreshAll(): Promise<void> {
    await invalidateDomains(client, ['approvals', 'overview', 'tasks', 'projects', 'leads'], {
      taskId: card.task_id ?? undefined,
      projectId: card.project_id ?? undefined,
    });
  }

  async function runGuarded(action: () => Promise<void>): Promise<void> {
    if (terminal || activeRunLocked) return;
    if (!beginCardSubmit(card.id)) return;
    setError(null);
    setNotice(null);
    try {
      await action();
      await refreshAll();
    } catch (err) {
      if (err instanceof ApiError && err.status === 409) {
        setNotice(t('v1b3.inbox.conflictRefresh'));
        await refreshAll();
      } else {
        setError(messageOf(err));
      }
    } finally {
      endCardSubmit(card.id);
    }
  }

  async function submitAnswers(answers: unknown[], mode: 'answer' | 'override'): Promise<void> {
    if (answers.length !== card.questions.length || answers.some((a) => String(a ?? '').trim() === '')) {
      setError(t('v1b3.inbox.answerRequired'));
      return;
    }
    await runGuarded(async () => {
      const url = mode === 'override'
        ? `/api/approvals/${encodeURIComponent(card.id)}/override`
        : `/api/approvals/${encodeURIComponent(card.id)}/answer`;
      await post(url, { answers });
      if (mode === 'override') setOverriding(false);
    });
  }


  async function handleCloseDecision(): Promise<void> {
    await runGuarded(async () => {
      await post(`/api/approvals/${encodeURIComponent(card.id)}/close`, {});
      setConfirmCloseOpen(false);
    });
  }

  async function handleRevokeLead(): Promise<void> {
    const pid = card.action?.project_id ?? card.project_id;
    const lid = card.action?.lead_id;
    if (!pid || !lid) return;
    await runGuarded(async () => {
      await post(`/api/projects/${encodeURIComponent(pid)}/leads/${encodeURIComponent(lid)}/revoke-merge`, {});
      setRevokedDone(true);
      setConfirmRevokeOpen(false);
      setNotice(t('v1b3.inbox.revokeLeadDone'));
    });
  }

  async function handleDirectAccept(): Promise<void> {
    if (!card.task_id) return;
    const basis = directBasis.trim();
    if (!basis) {
      setError(t('v1b3.inbox.deliveryBasisRequired'));
      setConfirmDirectAcceptOpen(false);
      return;
    }
    await runGuarded(async () => {
      await post(`/api/tasks/${encodeURIComponent(card.task_id!)}/accept`, { basis, without_review: true });
      setConfirmDirectAcceptOpen(false);
    });
  }

  async function handleAbandonTask(): Promise<void> {
    if (!card.task_id) return;
    await runGuarded(async () => {
      await post(`/api/tasks/${encodeURIComponent(card.task_id!)}/abandon`, { reason: abandonReason.trim() || t('w2.inbox.noReason') });
      setConfirmAbandonOpen(false);
    });
  }

  const editingForm = isOpen || (!terminal && overriding);
  const writeDisabled = submitting || activeRunLocked;

  return (
    <div data-slot="v1-inbox-decision-detail" className="wide-reading inbox-detail-body flex flex-col gap-6">
      {/* Header metadata strip */}
      <header className="flex flex-col gap-2.5 border-b border-[var(--border-subtle)] pb-5">
        <div className="flex flex-wrap items-center gap-1.5 text-xs">
          <V1Badge tone={isOpen ? 'waiting' : isClosed ? 'ended' : (attrBadge?.tone ?? 'neutral')}>
            {isOpen
              ? (card.mode === 'default_timeout'
                ? t('v1b3.inbox.modeDefaultTimeout')
                : card.mode === 'advisory'
                  ? t('v1b3.inbox.modeAdvisory')
                  : t('v1b3.inbox.modeBlocking'))
              : isClosed
                ? t(card.state === 'closed' ? 'v1b3.inbox.closedBadge' : 'inbox.triage.readOnly')
                : (attrBadge?.label ?? '')}
          </V1Badge>
          {unreviewed && !historical ? <V1Badge tone="neutral">{t('inbox.triage.review')}</V1Badge> : null}
          {isAnswered && card.reviewed_at ? <V1Badge tone="neutral">{t('v1b3.inbox.reviewedBadge')}</V1Badge> : null}
          {countdown ? (
            <V1Badge tone="waiting" title={card.auto_proceed_at ? fullTime(card.auto_proceed_at) : undefined}>
              <Clock className="size-3" aria-hidden="true" />
              <span className="tabular-nums">{countdown}</span>
            </V1Badge>
          ) : null}
          <span className="text-[11px] text-[var(--fg-tertiary)]">
            {card.task_id ? t('v1b3.inbox.taskDecisionTag') : t('v1b3.inbox.agentDecisionTag')}
          </span>
          {card.lead_name ? (
            <span className="text-[11px] text-[var(--fg-tertiary)]">· {card.lead_name}</span>
          ) : null}
          {(card.decided_at ?? card.created_at) ? (
            <time
              dateTime={card.decided_at ?? card.created_at}
              title={fullTime((card.decided_at ?? card.created_at)!)}
              className="ml-auto font-mono text-[11px] text-[var(--fg-tertiary)] tabular-nums"
            >
              {formatTime((card.decided_at ?? card.created_at)!)}
            </time>
          ) : null}
        </div>

        <h2 className="text-base leading-snug font-semibold tracking-[-0.015em] text-[var(--fg-primary)] text-balance">
          {humanizeDisplayPath(card.task_title || card.questions[0]?.question || agentName)}
        </h2>

        <div className="flex flex-wrap items-center gap-3 text-xs text-[var(--fg-secondary)]">
          {card.project_id ? (
            <Link
              to={`/agents/${encodeURIComponent(card.project_id)}/chat`}
              className="inline-flex items-center gap-1 text-[var(--fg-secondary)] no-underline hover:text-[var(--fg-primary)]"
            >
              <span>{agentName}</span>
              <ArrowUpRight className="size-3" aria-hidden="true" />
            </Link>
          ) : (
            <span>{agentName}</span>
          )}
          {card.task_id ? (
            <Link
              to={`/dispatch?task=${encodeURIComponent(card.task_id)}`}
              className="inline-flex items-center gap-1 text-[var(--fg-secondary)] no-underline hover:text-[var(--fg-primary)]"
            >
              <span>{t('v1b3.inbox.openTaskLink')}</span>
              <ArrowUpRight className="size-3" aria-hidden="true" />
            </Link>
          ) : null}
        </div>
      </header>

      {/* Run-lock write gate notice */}
      {activeRunLocked ? (
        <div
          role="status"
          data-slot="v1-inbox-run-lock"
          className="flex items-start gap-2 rounded-[var(--radius-v1-sm)] border border-[var(--waiting-border)] bg-[var(--state-waiting-soft)] px-3 py-2.5 text-xs text-[var(--state-waiting)]"
        >
          <Lock className="mt-0.5 size-3.5 flex-none" aria-hidden="true" />
          <span>{t('v1b3.inbox.runLockNotice')}</span>
        </div>
      ) : null}

      {notice ? (
        <p role="status" className="rounded-[var(--radius-v1-sm)] bg-[var(--surface-muted)] px-3 py-2 text-xs text-[var(--fg-secondary)]">
          {notice}
        </p>
      ) : null}

      {error ? (
        <p role="alert" className="rounded-[var(--radius-v1-sm)] bg-[var(--state-failed-soft)] px-3 py-2 text-xs text-[var(--state-failed)] wrap-anywhere">
          {error}
        </p>
      ) : null}

      {/* Prior answers comparison if overridden */}
      {isAnswered && Array.isArray(card.prior_answers) && card.prior_answers.length > 0 ? (
        <section className="rounded-[var(--radius-v1-sm)] border border-[var(--border-subtle)] bg-[var(--surface-subtle)] px-4 py-3">
          <V1SectionLabel>
            {t('v1b3.inbox.priorAnswerHeading', {
              who: attributionBadgeOf(priorAttributionOf(card), t).label,
            })}
          </V1SectionLabel>
          <ol className={cn("mt-2 flex flex-col gap-1 text-xs text-[var(--fg-secondary)]", card.questions.length > 1 && "list-decimal pl-5")}>
            {card.prior_answers.map((ans, idx) => (
              <li key={idx} className="wrap-anywhere">
                <DecisionConclusion answer={ans} projectId={projectId} />
              </li>
            ))}
          </ol>
        </section>
      ) : null}

      {/* Questions list */}
      <div className="flex flex-col divide-y divide-[var(--border-subtle)]">
        {card.questions.map((q, idx) => {
          const currentDraft = drafts[idx] ?? '';
          const recordedAnswer = card.answers?.[idx];
          return (
            <section key={idx} className="flex flex-col gap-3 py-4 first:pt-0">
              <div className="flex items-baseline gap-1.5">
                {card.questions.length > 1 && <span>{idx + 1}.</span>}
                <div className="min-w-0 flex-1"><DecisionQuestion question={q} projectId={projectId} /></div>
              </div>

              {editingForm ? (
                <div className="flex flex-col gap-2.5">
                  {q.options && q.options.length > 0 ? (
                    <div className="flex flex-col gap-1.5" role="radiogroup" aria-label={q.question}>
                      {q.options.map((opt, optIdx) => {
                        const selected = currentDraft === opt;
                        const isRec = q.recommend === optIdx;
                        return (
                          <button
                            key={optIdx}
                            type="button"
                            role="radio"
                            aria-checked={selected}
                            disabled={writeDisabled}
                            onClick={() => {
                              setDrafts((prev) => prev.map((v, i) => (i === idx ? opt : v)));
                            }}
                            className={cn(
                              'flex w-full cursor-pointer items-start gap-2.5 rounded-[var(--radius-v1-sm)] border px-3 py-2 text-left text-xs transition-[background-color,border-color,color] duration-[75ms]',
                              'disabled:pointer-events-none disabled:opacity-50',
                              selected
                                ? 'border-[var(--fg-primary)] bg-[var(--bg-active)] text-[var(--fg-primary)]'
                                : 'border-[var(--border-subtle)] bg-[var(--surface-subtle)] text-[var(--fg-secondary)] hover:border-[var(--border-strong)] hover:bg-[var(--bg-hover)] hover:text-[var(--fg-primary)]',
                            )}
                          >
                            <span
                              aria-hidden="true"
                              className={cn(
                                'mt-0.5 size-3.5 flex-none rounded-full border',
                                selected
                                  ? 'border-[var(--fg-primary)] bg-[var(--fg-primary)] shadow-[inset_0_0_0_2.5px_var(--surface-primary)]'
                                  : 'border-[var(--border-strong)]',
                              )}
                            />
                            <span className="min-w-0 flex-1 leading-5 wrap-anywhere">{humanizeDisplayPath(opt)}</span>
                            {isRec ? (
                              <V1Badge tone="neutral">{t('v1b3.inbox.recommendTag')}</V1Badge>
                            ) : null}
                          </button>
                        );
                      })}
                    </div>
                  ) : null}
                  <textarea
                    rows={1}
                    enterKeyHint={coarse ? 'enter' : 'send'}
                    onKeyDown={event => {
                      if (!sendsOnEnter(event, coarse)) return;
                      event.preventDefault();
                      if (!writeDisabled && drafts.every(answer => answer.trim())) void submitAnswers(drafts, overriding ? 'override' : 'answer');
                    }}
                    value={currentDraft}
                    disabled={writeDisabled}
                    onChange={(event) => {
                      const val = event.target.value;
                      setDrafts((prev) => prev.map((v, i) => (i === idx ? val : v)));
                    }}
                    placeholder={t('v1b3.inbox.customAnswerPlaceholder')}
                    aria-label={q.question}
                    autoComplete="off"
                    className="min-h-8 max-h-32 field-sizing-content w-full rounded-[var(--radius-v1-sm)] border border-[var(--border-input)] bg-[var(--surface-subtle)] px-2.5 text-xs text-[var(--fg-primary)] placeholder:text-[var(--fg-tertiary)] disabled:opacity-50"
                  />
                </div>
              ) : (
                <div className="rounded-[var(--radius-v1-sm)] bg-[var(--surface-subtle)] px-3 py-2 text-xs text-[var(--fg-primary)] wrap-anywhere">
                  <DecisionConclusion answer={recordedAnswer} projectId={projectId} />
                </div>
              )}
            </section>
          );
        })}
      </div>

      {/* Next step note when provided */}
      {card.next_step ? (
        <div className="flex flex-col gap-1 border-t border-[var(--border-subtle)] pt-4">
          <V1SectionLabel>{t('v1b3.inbox.nextStepLabel')}</V1SectionLabel>
          <Markdown text={card.next_step} projectId={projectId} className="text-xs leading-5 text-muted-foreground" />
        </div>
      ) : null}

      {/* Direct review-rejection actions if card points to a review task */}
      {isOpen && card.review_task_id && card.task_id ? (
        <section className="flex flex-col gap-2.5 border-t border-[var(--border-subtle)] pt-4">
          <label className="text-xs text-[var(--fg-secondary)]" htmlFor={`direct-basis-${card.id}`}>
            {t('v1b3.inbox.deliveryBasisLabel')}
          </label>
          <input
            id={`direct-basis-${card.id}`}
            type="text"
            value={directBasis}
            disabled={writeDisabled}
            onChange={(event) => setDirectBasis(event.target.value)}
            placeholder={t('v1b3.inbox.deliveryBasisPlaceholder')}
            autoComplete="off"
            className="min-h-8 max-h-32 field-sizing-content w-full rounded-[var(--radius-v1-sm)] border border-[var(--border-input)] bg-[var(--surface-subtle)] px-2.5 text-xs text-[var(--fg-primary)] placeholder:text-[var(--fg-tertiary)]"
          />
          <div className="flex flex-wrap items-center gap-2">
            <V1Button
              variant="secondary"
              size="sm"
              disabled={writeDisabled}
              onClick={() => setConfirmDirectAcceptOpen(true)}
            >
              {t('v1b3.inbox.deliveryAcceptWithoutReviewBtn')}
            </V1Button>
            <V1Button
              variant="danger"
              size="sm"
              disabled={writeDisabled}
              onClick={() => { setAbandonReason(''); setConfirmAbandonOpen(true); }}
            >
              {t('v1b3.inbox.deliveryAbandonBtn')}
            </V1Button>
          </div>
        </section>
      ) : null}

      {/* Primary Action Bar */}
      {!terminal && <>
      {(isOpen || isAnswered || canRevokeLead) && <footer data-slot="inspector-actions" className="inbox-sticky-actions">
        {isOpen ? (
          <>
            <V1Button
              variant="primary"
              size="sm"
              disabled={writeDisabled || drafts.some(answer => !answer.trim())}
              onClick={() => void submitAnswers(drafts, 'answer')}
            >
              {submitting ? t('common.sending') : t('v1b3.inbox.submitAnswerBtn')}
            </V1Button>
            {hasRecommendation ? (
              <V1Button
                variant="secondary"
                size="sm"
                disabled={writeDisabled}
                onClick={() => void submitAnswers(recommended, 'answer')}
              >
                <Sparkles className="size-3.5" aria-hidden="true" />
                <span>{t('w2.inbox.recommended')}</span>
              </V1Button>
            ) : null}
            {card.task_id === null ? (
              <V1Button
                variant="ghost"
                size="sm"
                disabled={writeDisabled}
                onClick={() => setConfirmCloseOpen(true)}
              >
                {t('v1b3.inbox.closeDecisionBtn')}
              </V1Button>
            ) : null}
          </>
        ) : null}

        {isAnswered && !overriding ? (
            <V1Button
              variant="secondary"
              size="sm"
              disabled={writeDisabled}
              onClick={() => {
                setDrafts(initialDraftFor(card));
                setOverriding(true);
              }}
            >
              <RotateCcw className="size-3.5" aria-hidden="true" />
              <span>{t('inbox.triage.override')}</span>
            </V1Button>
        ) : null}

        {isAnswered && overriding ? (
          <>
            <V1Button
              variant="primary"
              size="sm"
              disabled={writeDisabled}
              onClick={() => void submitAnswers(drafts, 'override')}
            >
              {submitting ? t('common.sending') : t('v1b3.inbox.overrideSubmitBtn')}
            </V1Button>
            <V1Button
              variant="ghost"
              size="sm"
              disabled={submitting}
              onClick={() => setOverriding(false)}
            >
              {t('v1b3.inbox.cancelOverrideBtn')}
            </V1Button>
          </>
        ) : null}

        {canRevokeLead ? (
          <V1Button
            variant="danger"
            size="sm"
            disabled={writeDisabled}
            onClick={() => setConfirmRevokeOpen(true)}
          >
            {t('v1b3.inbox.revokeLeadBtn')}
          </V1Button>
        ) : null}
      </footer>}

      <V1ConfirmDialog
        open={confirmCloseOpen}
        title={t('v1b3.inbox.closeDecisionTitle')}
        description={t('v1b3.inbox.closeDecisionDesc')}
        confirmLabel={t('v1b3.inbox.closeDecisionConfirm')}
        destructive
        busy={submitting}
        onConfirm={handleCloseDecision}
        onClose={() => setConfirmCloseOpen(false)}
      />

      <V1ConfirmDialog
        open={confirmRevokeOpen}
        title={t('v1b3.inbox.revokeLeadTitle', { name: card.action?.name ?? card.lead_name ?? '' })}
        description={t('v1b3.inbox.revokeLeadDesc')}
        confirmLabel={t('v1b3.inbox.revokeLeadConfirm')}
        destructive
        busy={submitting}
        onConfirm={handleRevokeLead}
        onClose={() => setConfirmRevokeOpen(false)}
      />

      <V1ConfirmDialog
        open={confirmDirectAcceptOpen}
        title={t('v1b3.inbox.deliveryAcceptConfirmTitle')}
        description={t('v1b3.inbox.deliveryAcceptConfirmDesc', { title: humanizeDisplayPath(card.task_title) })}
        confirmLabel={t('v1b3.inbox.deliveryAcceptConfirmBtn')}
        busy={submitting}
        onConfirm={handleDirectAccept}
        onClose={() => setConfirmDirectAcceptOpen(false)}
      />

      <V1ConfirmDialog
        open={confirmAbandonOpen}
        title={t('v1b3.inbox.deliveryAbandonTitle', { title: humanizeDisplayPath(card.task_title) })}
        description={t('v1b3.inbox.deliveryAbandonDesc')}
        confirmLabel={t('v1b3.inbox.deliveryAbandonConfirm')}
        destructive
        busy={submitting}
        onConfirm={handleAbandonTask}
        onClose={() => setConfirmAbandonOpen(false)}
      >
        <label className="grid gap-1 text-xs">{t('w2.inbox.reason')}
          <textarea rows={2} value={abandonReason} onChange={event => setAbandonReason(event.target.value)} className="rounded border border-[var(--border-input)] p-2" />
        </label>
        <p className="text-xs text-[var(--fg-secondary)]">{t('w2.inbox.record', {reason: abandonReason.trim() || t('w2.inbox.noReason')})}</p>
      </V1ConfirmDialog>
      </>}
    </div>
  );
}
