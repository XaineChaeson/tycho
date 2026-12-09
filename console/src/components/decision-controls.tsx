// Shared tactile decision question & radio option rows used by both Chat ApprovalCard
// and InboxDecisionDetail so both surfaces share one consistent, calm interaction model.
import { useRef } from 'react';
import { answerDisplayText, DecisionQuestion, presentQuestion } from '@/components/decision-reading';
import { useI18n } from '@/lib/i18n';
import { sendsOnEnter, useCoarsePointer } from '@/lib/message-enter';
import type { Approval, Question } from '@/lib/types';
import { humanizeDisplayPath } from '@/v1/primitives';
import { useActionCardCopy } from './action-card-copy';

export function formatQuestionIndex(index: number): string {
  return String(index + 1).padStart(2, '0');
}

export function DecisionQuestionHeading({
  question,
  index,
  total,
  projectId,
}: {
  question: Question;
  index: number;
  total: number;
  projectId?: string;
}) {
  if (total <= 1) {
    return <DecisionQuestion question={question} projectId={projectId} />;
  }
  return (
    <div className="flex items-start gap-2.5">
      <span className="action-q-index" aria-hidden="true">
        {formatQuestionIndex(index)}
      </span>
      <div className="min-w-0 flex-1">
        <DecisionQuestion question={question} projectId={projectId} />
      </div>
    </div>
  );
}

export function DecisionOptionRows({
  question,
  selectedChoice,
  otherOpen,
  otherValue,
  disabled = false,
  selectionRole = 'toggle',
  otherAriaLabel,
  otherPlaceholder,
  onSelectOption,
  onSelectOther,
  onChangeOther,
  onSubmitShortcut,
}: {
  question: Question;
  selectedChoice: string | null;
  otherOpen: boolean;
  otherValue: string;
  disabled?: boolean;
  selectionRole?: 'toggle' | 'radio';
  otherAriaLabel: string;
  otherPlaceholder: string;
  onSelectOption: (option: string) => void;
  onSelectOther: () => void;
  onChangeOther: (next: string) => void;
  onSubmitShortcut?: () => void;
}) {
  const { t } = useI18n();
  const copy = useActionCardCopy();
  const coarse = useCoarsePointer();
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const options = question.options ?? [];
  const isRadio = selectionRole === 'radio';

  return (
    <div className="flex flex-col gap-2.5">
      {options.length > 0 ? (
        <div
          className="action-option-list"
          role={isRadio ? 'radiogroup' : undefined}
          aria-label={isRadio ? humanizeDisplayPath(presentQuestion(question).title) : undefined}
        >
          {options.map((option, optionIndex) => {
            const picked = selectedChoice === option && !otherOpen;
            const recommended = optionIndex === question.recommend;
            return (
              <button
                key={optionIndex}
                type="button"
                role={isRadio ? 'radio' : undefined}
                aria-checked={isRadio ? picked : undefined}
                aria-pressed={isRadio ? undefined : picked}
                aria-description={recommended ? t('tsk.approval.recommended') : undefined}
                disabled={disabled}
                onClick={() => onSelectOption(option)}
                className="action-option"
              >
                <span className="action-option-ring" aria-hidden="true" />
                <span className="action-option-label">{humanizeDisplayPath(option)}</span>
                {recommended ? (
                  <span aria-hidden="true" className="action-option-recommend">
                    {t('tsk.approval.recommended')}
                  </span>
                ) : null}
              </button>
            );
          })}

          <div className={otherOpen ? 'action-option-other-active' : undefined}>
            <button
              type="button"
              role={isRadio ? 'radio' : undefined}
              aria-checked={isRadio ? otherOpen : undefined}
              aria-pressed={isRadio ? undefined : otherOpen}
              disabled={disabled}
              onClick={() => {
                onSelectOther();
                requestAnimationFrame(() => textareaRef.current?.focus());
              }}
              className="action-option"
            >
              <span className="action-option-ring" aria-hidden="true" />
              <span className="action-option-label">
                <span>{t('tsk.approval.otherOption')}</span>
                <span className="action-option-other-hint">{copy('wave2e.card.otherSubtitle')}</span>
              </span>
            </button>
            {otherOpen ? (
              <div className="px-2 pb-1.5">
                <textarea
                  ref={textareaRef}
                  rows={1}
                  autoComplete="off"
                  enterKeyHint={coarse ? 'enter' : 'send'}
                  disabled={disabled}
                  aria-label={otherAriaLabel}
                  placeholder={otherPlaceholder}
                  value={otherValue}
                  onChange={(event) => onChangeOther(event.target.value)}
                  onKeyDown={(event) => {
                    if (!onSubmitShortcut || !sendsOnEnter(event, coarse)) return;
                    event.preventDefault();
                    onSubmitShortcut();
                  }}
                  className="action-custom-input"
                />
              </div>
            ) : null}
          </div>
        </div>
      ) : null}

      {options.length === 0 ? (
        <textarea
          ref={textareaRef}
          rows={1}
          autoComplete="off"
          enterKeyHint={coarse ? 'enter' : 'send'}
          disabled={disabled}
          aria-label={otherAriaLabel}
          placeholder={otherPlaceholder}
          value={otherValue}
          onChange={(event) => onChangeOther(event.target.value)}
          onKeyDown={(event) => {
            if (!onSubmitShortcut || !sendsOnEnter(event, coarse)) return;
            event.preventDefault();
            onSubmitShortcut();
          }}
          className="action-custom-input"
        />
      ) : null}
    </div>
  );
}

// Strip basic Markdown markers to keep collapsed settled summaries crisp on 1-2 lines.
function plainExcerpt(raw: string): string {
  return humanizeDisplayPath(raw)
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/!\[[^\]]*\]\([^)]*\)/g, '')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/[*_~#>]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export function summarizeDecisionCard(
  card: Pick<Approval, 'questions' | 'answers' | 'state'>,
  closedFallback: string,
): { text: string; count: number } {
  const answers = (card.answers ?? [])
    .map((ans) => plainExcerpt(answerDisplayText(ans)))
    .filter((line) => line.length > 0 && line !== '—');
  if (answers.length > 0) {
    return { text: answers.join(' · '), count: answers.length };
  }
  const firstQ = card.questions[0] ? plainExcerpt(presentQuestion(card.questions[0]).title) : '';
  return {
    text: firstQ || closedFallback,
    count: 0,
  };
}
