import { ArrowRight, Check } from 'lucide-react';
import { Link } from 'react-router';
import { decisionAttribution, isTerminalTaskState } from '@shared/task-semantics.ts';
import { ActionStatusPill, type ActionPillTone } from '@/components/action-card-shell';
import { formatQuestionIndex } from '@/components/decision-controls';
import { attributionMeta, RecordedQuestion } from '@/components/decision-reading';
import { Markdown } from '@/components/markdown';
import { useI18n } from '@/lib/i18n';
import type { TaskPage } from '@/lib/types';
import { humanizeDisplayPath } from './primitives.tsx';

function toneOfCard(state: string, taskState: string, answered: boolean, attrTone?: string): ActionPillTone {
  if (answered) {
    if (attrTone === 'running') return 'running';
    if (attrTone === 'waiting') return 'waiting';
    return 'success';
  }
  return state === 'open' && !isTerminalTaskState(taskState) ? 'waiting' : 'neutral';
}

export function TaskDecisions({ decisions, taskState }: { decisions: TaskPage['approvals']; taskState: string }) {
  const { t } = useI18n();
  if (!decisions?.length) return null;
  return (
    <details className="action-disclosure min-w-0 rounded-[var(--radius-v1-lg)] border border-[var(--border-subtle)] bg-[var(--surface-subtle)] text-sm">
      <summary className="cursor-pointer px-3.5 py-2.5 text-xs font-semibold text-[var(--fg-primary)]">
        {t('v1b3.inbox.taskDecisionTag')} · {decisions.length}
      </summary>
      <div className="divide-y divide-[var(--border-subtle)] border-t border-[var(--border-subtle)] bg-[var(--surface-elevated)] px-3.5">
        {decisions.map((card) => {
          const answered = card.state === 'answered';
          const attr = answered ? attributionMeta(decisionAttribution(card)) : null;
          const tone = toneOfCard(card.state, taskState, answered, attr?.tone);
          const label = t(answered && attr
            ? attr.labelKey
            : card.state === 'open' && !isTerminalTaskState(taskState)
              ? 'home.waitingYou'
              : 'tsk.approval.closed');
          return (
            <section key={card.id} className="grid gap-3 py-3.5">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <Link to={'/inbox?item=decision:' + encodeURIComponent(card.id)} className="w-fit no-underline hover:opacity-85">
                  <ActionStatusPill tone={tone} icon={tone === 'success' ? <Check className="size-3 flex-none" aria-hidden="true" /> : undefined}>
                    {label}
                  </ActionStatusPill>
                </Link>
              </div>
              {card.questions.map((question, index) => (
                <div key={index} className={card.questions.length > 1 ? 'flex items-start gap-2.5' : undefined}>
                  {card.questions.length > 1 ? (
                    <span className="action-q-index mt-0.5" aria-hidden="true">
                      {formatQuestionIndex(index)}
                    </span>
                  ) : null}
                  <div className="min-w-0 flex-1">
                    <RecordedQuestion card={card} question={question} index={index} />
                  </div>
                </div>
              ))}
              {card.next_step ? (
                <div className="flex items-start gap-2 border-t border-[var(--border-subtle)] pt-2.5 text-xs text-[var(--fg-secondary)]">
                  <ArrowRight className="mt-0.5 size-3.5 flex-none text-[var(--accent)]" aria-hidden="true" />
                  <div className="min-w-0 flex-1">
                    <span className="font-medium text-[var(--fg-primary)]">{t('v1b3.inbox.nextStepLabel')}</span>
                    <Markdown text={humanizeDisplayPath(card.next_step)} projectId={card.project_id ?? undefined} />
                  </div>
                </div>
              ) : null}
            </section>
          );
        })}
      </div>
    </details>
  );
}
