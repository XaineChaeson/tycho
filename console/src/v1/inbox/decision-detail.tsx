// Decision card detail inspector inside Global Inbox (`#/inbox`).
// Shares the unified Wave 2E ActionCardShell, tactile radio rows, and read-only recorded view
// with Chat ApprovalCard while keeping Wave 2C's sticky bottom action bar and run-lock gates.
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { ArrowRight, ArrowUpRight, Bot, Check, Clock, Lock, RotateCcw, Sparkles } from 'lucide-react';
import { useEffect, useState } from 'react';
import { Link } from 'react-router';
import { decisionAttribution, isTerminalTaskState, isUnreviewedAiDecision, type DecisionAttribution } from '@shared/task-semantics.ts';
import { formatTime, fullTime } from '@shared/time.ts';
import { ApiError, messageOf, post } from '@/lib/api';
import { ActionCardShell, ActionStatusPill, type ActionPillTone } from '@/components/action-card-shell';
import { DecisionOptionRows, DecisionQuestionHeading, formatQuestionIndex } from '@/components/decision-controls';
import { answerDisplayText, DecisionConclusion, DecisionQuestion } from '@/components/decision-reading';
import { Markdown } from '@/components/markdown';
import { useI18n } from '@/lib/i18n';
import { invalidateDomains } from '@/lib/query-bus';
import { taskQuery } from '@/lib/queries';
import type { Approval, Project } from '@/lib/types';
import { cn } from '@/lib/utils';
import {
  humanizeDisplayPath,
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

interface InboxDraft {
  choice: string | null;
  other: string;
  otherOpen: boolean;
}

function initialDraftsFor(card: Approval): InboxDraft[] {
  return card.questions.map((question, idx) => {
    const existing = card.answers?.[idx];
    const value = existing !== undefined && existing !== null ? answerDisplayText(existing) : '';
    const options = question.options ?? [];
    if (options.length === 0) {
      return { choice: null, other: value, otherOpen: true };
    }
    if (value && options.includes(value)) {
      return { choice: value, other: '', otherOpen: false };
    }
    if (value) {
      return { choice: null, other: value, otherOpen: true };
    }
    return { choice: null, other: '', otherOpen: false };
  });
}

function resolvedAnswerOf(draft: InboxDraft | undefined): string {
  if (!draft) return '';
  return draft.otherOpen ? draft.other.trim() : (draft.choice ?? '').trim();
}

function inspectorStatusPillSpec(
  isOpen: boolean,
  isClosed: boolean,
  attr: DecisionAttribution | null,
  reviewed: boolean,
): { tone: ActionPillTone; icon?: ReturnType<typeof Check> } {
  if (isOpen) return { tone: 'waiting' };
  if (isClosed) return { tone: 'neutral' };
  if (attr === 'ai') {
    return {
      tone: reviewed ? 'success' : 'running',
      icon: reviewed
        ? <Check className="size-3 flex-none" aria-hidden="true" />
        : <Bot className="size-3 flex-none" aria-hidden="true" />,
    };
  }
  if (attr === 'timeout') {
    return {
      tone: reviewed ? 'success' : 'waiting',
      icon: reviewed
        ? <Check className="size-3 flex-none" aria-hidden="true" />
        : <Clock className="size-3 flex-none" aria-hidden="true" />,
    };
  }
  if (attr === 'owner' || attr === 'overridden') {
    return { tone: 'success', icon: <Check className="size-3 flex-none" aria-hidden="true" /> };
  }
  return { tone: 'neutral' };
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
  const submitting = useCardSubmitting(card.id);

  const [drafts, setDrafts] = useState<InboxDraft[]>(() => initialDraftsFor(card));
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

  useEffect(() => {
    setDrafts(initialDraftsFor(card));
    setOverriding(false);
    setError(null);
    setNotice(null);
    setRevokedDone(false);
    setDirectBasis('');
  }, [card.id, card.state]);

  useEffect(() => {
    if (card.state !== 'open' || card.mode !== 'default_timeout' || !card.auto_proceed_at) return undefined;
    const timer = window.setInterval(() => setNowMs(Date.now()), 30_000);
    return () => window.clearInterval(timer);
  }, [card.state, card.mode, card.auto_proceed_at]);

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
  const isClosed = card.state === 'closed' || (!isOpen && card.state === 'open');
  const attr = isAnswered ? decisionAttribution(card) : null;
  const attrBadge = attr ? attributionBadgeOf(attr, t) : null;
  const unreviewed = isUnreviewedAiDecision(card);
  const countdown = isOpen && card.mode === 'default_timeout'
    ? formatCountdownLabel(card.auto_proceed_at, nowMs, t)
    : null;
  const recommended = card.questions.map((q) => (q.recommend == null ? '' : q.options?.[q.recommend] ?? ''));
  const hasRecommendation = recommended.length > 0 && recommended.every(Boolean);
  const agentName = humanizeDisplayPath(
    (card.project_id ? agentById.get(card.project_id)?.name : null)
      ?? card.project_name
      ?? t('v1b3.inbox.agentFallback'),
  );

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
      await post(url, {
        answers,
        ...(card.task_model_version != null ? { expected_model_version: card.task_model_version } : {}),
      });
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
  const resolvedAnswers = card.questions.map((_, idx) => resolvedAnswerOf(drafts[idx]));
  const allAnswered = resolvedAnswers.every((val) => val.length > 0);
  const stamp = card.decided_at ?? card.created_at;

  const statusLabel = isOpen
    ? (card.mode === 'default_timeout'
      ? t('v1b3.inbox.modeDefaultTimeout')
      : card.mode === 'advisory'
        ? t('v1b3.inbox.modeAdvisory')
        : t('v1b3.inbox.modeBlocking'))
    : isClosed
      ? t(card.state === 'closed' ? 'v1b3.inbox.closedBadge' : 'inbox.triage.readOnly')
      : (attrBadge?.label ?? '');
  const pillSpec = inspectorStatusPillSpec(isOpen, isClosed, attr, Boolean(card.reviewed_at));

  const statusPill = (
    <div className="flex flex-wrap items-center gap-1.5">
      <ActionStatusPill tone={pillSpec.tone} icon={pillSpec.icon}>
        {statusLabel}
      </ActionStatusPill>
      {unreviewed && !historical ? (
        <ActionStatusPill tone="neutral">{t('inbox.triage.review')}</ActionStatusPill>
      ) : null}
      {isAnswered && card.reviewed_at ? (
        <ActionStatusPill tone="success" icon={<Check className="size-3 flex-none" aria-hidden="true" />}>
          {t('v1b3.inbox.reviewedBadge')}
        </ActionStatusPill>
      ) : null}
      {countdown ? (
        <ActionStatusPill
          tone="waiting"
          title={card.auto_proceed_at ? fullTime(card.auto_proceed_at) : undefined}
          icon={<Clock className="size-3 flex-none" aria-hidden="true" />}
        >
          <span className="tabular-nums">{countdown}</span>
        </ActionStatusPill>
      ) : null}
    </div>
  );

  const meta = (
    <>
      <span>{card.task_id ? t('v1b3.inbox.taskDecisionTag') : t('v1b3.inbox.agentDecisionTag')}</span>
      {card.lead_name ? <span>· {humanizeDisplayPath(card.lead_name)}</span> : null}
      {stamp ? (
        <time dateTime={stamp} title={fullTime(stamp)} className="font-mono text-[11px] tabular-nums">
          {formatTime(stamp)}
        </time>
      ) : null}
    </>
  );

  const titleNode = (
    <div className="flex flex-col gap-1.5">
      <h2 className="text-[16px] leading-snug font-semibold tracking-[-0.015em] text-[var(--fg-primary)] text-balance">
        {humanizeDisplayPath(card.task_title || card.questions[0]?.question || agentName)}
      </h2>
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-[var(--fg-secondary)]">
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
    </div>
  );

  const footer = !terminal && (isOpen || isAnswered || canRevokeLead) ? (
    <footer data-slot="inspector-actions" className="inbox-sticky-actions">
      {isOpen ? (
        <>
          <V1Button
            variant="primary"
            size="sm"
            disabled={writeDisabled || !allAnswered}
            onClick={() => void submitAnswers(resolvedAnswers, 'answer')}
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
            setDrafts(initialDraftsFor(card));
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
            disabled={writeDisabled || !allAnswered}
            onClick={() => void submitAnswers(resolvedAnswers, 'override')}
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
    </footer>
  ) : undefined;

  return (
    <>
      <ActionCardShell
        variant="inspector"
        dataSlot="v1-inbox-decision-detail"
        dataState={card.state}
        dataAttribution={attr ?? undefined}
        statusPill={statusPill}
        title={titleNode}
        meta={meta}
        footer={footer}
      >
        {activeRunLocked ? (
          <div
            role="status"
            data-slot="v1-inbox-run-lock"
            className="flex items-start gap-2 rounded-[var(--radius-v1-md)] bg-[var(--state-waiting-soft)] px-3.5 py-2.5 text-xs text-[var(--state-waiting)]"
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

        {isAnswered && Array.isArray(card.prior_answers) && card.prior_answers.length > 0 ? (
          <section className="rounded-[var(--radius-v1-md)] bg-[var(--surface-subtle)] px-4 py-3">
            <V1SectionLabel>
              {t('v1b3.inbox.priorAnswerHeading', {
                who: attributionBadgeOf(priorAttributionOf(card), t).label,
              })}
            </V1SectionLabel>
            <ol className={cn('mt-2 flex flex-col gap-1.5 text-xs text-[var(--fg-secondary)]', card.questions.length > 1 && 'list-decimal pl-5')}>
              {card.prior_answers.map((ans, idx) => (
                <li key={idx} className="wrap-anywhere">
                  <DecisionConclusion answer={ans} projectId={projectId} />
                </li>
              ))}
            </ol>
          </section>
        ) : null}

        {/* Questions list: single-question omits index badge; multi-question shows 01/02 + crisp hairlines */}
        <div className="flex flex-col divide-y divide-[var(--border-subtle)]">
          {card.questions.map((q, idx) => {
            const current = drafts[idx] ?? { choice: null, other: '', otherOpen: (q.options?.length ?? 0) === 0 };
            const recordedAnswer = card.answers?.[idx];
            return (
              <section key={idx} className="flex flex-col gap-3 py-4 first:pt-0 last:pb-0">
                {editingForm ? (
                  <>
                    <DecisionQuestionHeading question={q} index={idx} total={card.questions.length} projectId={projectId} />
                    <DecisionOptionRows
                      question={q}
                      selectedChoice={current.choice}
                      otherOpen={current.otherOpen}
                      otherValue={current.other}
                      disabled={writeDisabled}
                      selectionRole="radio"
                      otherAriaLabel={humanizeDisplayPath(q.question)}
                      otherPlaceholder={t('v1b3.inbox.customAnswerPlaceholder')}
                      onSelectOption={(opt) => {
                        setDrafts((prev) => prev.map((entry, i) => (i === idx ? { ...entry, choice: opt, otherOpen: false } : entry)));
                      }}
                      onSelectOther={() => {
                        setDrafts((prev) => prev.map((entry, i) => (i === idx ? { ...entry, otherOpen: true } : entry)));
                      }}
                      onChangeOther={(next) => {
                        setDrafts((prev) => prev.map((entry, i) => (i === idx ? { ...entry, other: next, otherOpen: true } : entry)));
                      }}
                      onSubmitShortcut={() => {
                        if (!writeDisabled && allAnswered) {
                          void submitAnswers(resolvedAnswers, overriding ? 'override' : 'answer');
                        }
                      }}
                    />
                  </>
                ) : (
                  <div className={cn('flex flex-col gap-2.5', card.questions.length > 1 && 'pl-0')}>
                    <div className="flex items-start gap-2.5">
                      {card.questions.length > 1 ? (
                        <span className="action-q-index mt-0.5" aria-hidden="true">
                          {formatQuestionIndex(idx)}
                        </span>
                      ) : null}
                      <div className="min-w-0 flex-1">
                        <DecisionQuestion question={q} projectId={projectId} />
                      </div>
                    </div>
                    {recordedAnswer !== undefined ? (
                      <div className="border-l-2 border-[var(--accent-border)] pl-3 text-[var(--fg-primary)] wrap-anywhere">
                        <DecisionConclusion answer={recordedAnswer} projectId={projectId} />
                      </div>
                    ) : null}
                  </div>
                )}
              </section>
            );
          })}
        </div>

        {card.next_step ? (
          <div className="flex items-start gap-2 border-t border-[var(--border-subtle)] pt-4">
            <ArrowRight className="mt-0.5 size-3.5 flex-none text-[var(--accent)]" aria-hidden="true" />
            <div className="flex min-w-0 flex-1 flex-col gap-1">
              <V1SectionLabel>{t('v1b3.inbox.nextStepLabel')}</V1SectionLabel>
              <Markdown text={humanizeDisplayPath(card.next_step)} projectId={projectId} className="text-xs leading-5 text-[var(--fg-secondary)]" />
            </div>
          </div>
        ) : null}

        {isOpen && card.review_task_id && card.task_id ? (
          <section className="flex flex-col gap-2.5 border-t border-[var(--border-subtle)] pt-4">
            <label className="text-xs font-medium text-[var(--fg-secondary)]" htmlFor={`direct-basis-${card.id}`}>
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
              className="action-custom-input min-h-9"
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
      </ActionCardShell>

      {!terminal ? (
        <>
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
              <textarea rows={2} value={abandonReason} onChange={(event) => setAbandonReason(event.target.value)} className="rounded border border-[var(--border-input)] p-2" />
            </label>
            <p className="text-xs text-[var(--fg-secondary)]">{t('w2.inbox.record', { reason: abandonReason.trim() || t('w2.inbox.noReason') })}</p>
          </V1ConfirmDialog>
        </>
      ) : null}
    </>
  );
}
