import { ChevronDown, ChevronUp } from 'lucide-react';
import { useId, useLayoutEffect, useRef, useState } from 'react';
import type { BadgeTone } from '@/components/ui/badge';
import type { DecisionAttribution } from '@shared/task-semantics.ts';
import { t as translate } from '@shared/i18n.ts';
import { Markdown } from '@/components/markdown';
import { useI18n, type MessageKey } from '@/lib/i18n';
import type { Approval, Question } from '@/lib/types';
import { cn } from '@/lib/utils';
import { humanizeDisplayPath } from '@/v1/primitives';

export interface PresentedQuestion {
  title: string;
  detail: string | null;
  hint: string | null;
}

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

function isStructuredDetail(detail: string): boolean {
  return detail.includes('\n') || detail.length > 110 || /```|^[-*#>\d.]\s/m.test(detail);
}

export function DecisionQuestion({ question, projectId }: { question: Question; projectId?: string }) {
  const presented = presentQuestion(question);
  const structured = presented.detail ? isStructuredDetail(presented.detail) : false;
  return (
    <div className="min-w-0">
      <Markdown
        text={humanizeDisplayPath(presented.title)}
        projectId={projectId}
        className="text-[13.5px] leading-[1.5] font-medium text-[var(--fg-primary)]"
      />
      {presented.detail ? (
        structured ? (
          <div className="action-detail-inset text-[13px] text-[var(--fg-secondary)]">
            <DecisionPreview
              key={presented.detail}
              text={humanizeDisplayPath(presented.detail)}
              projectId={projectId}
              expandLabel="tsk.approval.expandAll"
              collapseLabel="tsk.approval.collapseDetail"
            />
          </div>
        ) : (
          <div className="mt-1 text-[12.5px] leading-[1.55] text-[var(--fg-secondary)]">
            <DecisionPreview
              key={presented.detail}
              text={humanizeDisplayPath(presented.detail)}
              projectId={projectId}
              expandLabel="tsk.approval.expandAll"
              collapseLabel="tsk.approval.collapseDetail"
            />
          </div>
        )
      ) : null}
      {presented.hint ? (
        <Markdown
          text={humanizeDisplayPath(presented.hint)}
          projectId={projectId}
          className="mt-1.5 text-xs text-[var(--fg-tertiary)]"
        />
      ) : null}
    </div>
  );
}

export function answerDisplayText(answer: unknown): string {
  if (answer === null || answer === undefined) return '—';
  if (typeof answer === 'string') return answer;
  if (typeof answer === 'number' || typeof answer === 'boolean') return String(answer);
  if (Array.isArray(answer)) return answer.map(answerDisplayText).join(', ');
  try {
    return JSON.stringify(answer);
  } catch {
    return String(answer);
  }
}

const PREVIEW_LINES = 6;

export function DecisionConclusion({ answer, projectId }: { answer: unknown; projectId?: string }) {
  const text = humanizeDisplayPath(answerDisplayText(answer));
  return (
    <DecisionPreview
      key={text}
      text={text}
      projectId={projectId}
      expandLabel="tsk.approval.expandConclusion"
      collapseLabel="common.collapse"
    />
  );
}

function DecisionPreview({ text, projectId, expandLabel, collapseLabel }: {
  text: string; projectId?: string; expandLabel: MessageKey; collapseLabel: MessageKey;
}) {
  const { t } = useI18n();
  const bodyId = useId();
  const body = useRef<HTMLDivElement>(null);
  const [overflows, setOverflows] = useState(false);
  const [expanded, setExpanded] = useState(false);

  useLayoutEffect(() => {
    const element = body.current;
    if (!element) return;
    const measure = () => {
      const limit = PREVIEW_LINES * Number.parseFloat(getComputedStyle(element).lineHeight);
      setOverflows(element.getBoundingClientRect().height > limit + 1);
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, [text]);

  const folded = overflows && !expanded;
  return (
    <div className="min-w-0">
      <div
        id={bodyId}
        className={cn(
          'text-[13.5px] leading-relaxed',
          folded && 'overflow-hidden [mask-image:linear-gradient(to_bottom,black_70%,transparent)]',
        )}
        style={folded ? { maxBlockSize: PREVIEW_LINES + 'lh' } : undefined}
        onFocusCapture={() => { if (folded) setExpanded(true); }}
      >
        <div ref={body} className="flow-root">
          <Markdown text={text} projectId={projectId} className="text-[13.5px] leading-relaxed" />
        </div>
      </div>
      {overflows ? (
        <button
          type="button"
          aria-expanded={expanded}
          aria-controls={bodyId}
          className="mt-1 inline-flex min-h-hit cursor-pointer items-center gap-1 text-xs font-medium text-[var(--accent)] hover:underline"
          onClick={() => setExpanded(!expanded)}
        >
          {expanded ? <ChevronUp size={14} aria-hidden="true" /> : <ChevronDown size={14} aria-hidden="true" />}
          {t(expanded ? collapseLabel : expandLabel)}
        </button>
      ) : null}
    </div>
  );
}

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

export function RecordedQuestion({ card, question, index }: {
  card: Omit<Approval, 'task_title'>; question: Question; index: number;
}) {
  const { t } = useI18n();
  const projectId = card.project_id ?? undefined;
  const given = card.answers?.[index];
  const prior = card.prior_answers?.[index];
  const changed = prior !== undefined && answerDisplayText(prior) !== answerDisplayText(given);
  return (
    <div className="flex min-w-0 flex-col gap-2">
      <DecisionQuestion question={question} projectId={projectId} />
      {given !== undefined ? (
        <div className="border-l-2 border-[var(--accent-border)] pl-3 text-[var(--fg-primary)]">
          <DecisionConclusion answer={given} projectId={projectId} />
        </div>
      ) : null}
      {changed ? (
        <div className="border-l-2 border-[var(--border-section)] pl-3 text-[var(--fg-secondary)]">
          <span className="mb-0.5 block text-[11.5px] font-medium text-[var(--fg-tertiary)]">
            {t('tsk.approval.priorAnswerLabel', { who: t(attributionMeta(priorAttribution(card)).labelKey) })}
          </span>
          <DecisionConclusion answer={prior} projectId={projectId} />
        </div>
      ) : null}
    </div>
  );
}
