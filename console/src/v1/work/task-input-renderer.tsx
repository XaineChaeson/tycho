// Renders `task_input` entries cleanly inside `派发 Brief 与本轮输入`:
// - Structured approval Q&A JSON (`[{"question":...,"context":...,"answer":...}]`) renders as a
//   scannable decision reply block with question, subtle context subtitle, and Markdown-formatted
//   answer (real headings, lists, inline code, and line breaks — zero raw JSON or literal `\n`).
// - Plain follow-up notes render as crisp Markdown.
// - Long inputs stay cleanly height-clamped with an accessible expand/collapse toggle so a
//   multi-paragraph decision reply never hijacks the live execution stream below.
import { CheckCircle2, ChevronDown, ChevronRight, MessageSquareText } from 'lucide-react';
import { useMemo, useState } from 'react';
import { Time } from '@/components/bits';
import { Markdown } from '@/components/markdown';
import { useI18n } from '@/lib/i18n';
import type { Run, TaskInput } from '@/lib/types';
import { cn } from '@/lib/utils';
import { parseTaskInput, type ParsedTaskInput } from './task-input-parser';
import { useWorkCopy } from './work-copy';
import './thread-cockpit.css';

function roundBindingLabel(
  input: TaskInput,
  runs: readonly Run[],
  t: (key: string, params?: Record<string, string | number>) => string,
): string {
  if (input.state === 'void') return t('tsk.input.void');
  if (input.state === 'queued') return t('tsk.input.queued');
  if (input.run_id) {
    const idx = runs.findIndex((run) => run.id === input.run_id);
    const run = idx >= 0 ? runs[idx] : undefined;
    if (run && run.state !== 'unknown' && run.exit_kind !== 'lost' && run.exit_kind !== 'quota') {
      return t('tsk.input.boundToRound', { round: idx + 1 });
    }
  }
  return t('tsk.input.unconfirmed');
}

export function TaskInputBody({
  text,
  projectId,
  collapsible = true,
  defaultExpanded = false,
}: {
  text: string;
  projectId?: string;
  collapsible?: boolean;
  defaultExpanded?: boolean;
}) {
  const copy = useWorkCopy();
  const parsed: ParsedTaskInput = useMemo(() => parseTaskInput(text), [text]);
  const [expanded, setExpanded] = useState(defaultExpanded);
  const clamped = collapsible && parsed.isLong && !expanded;

  if (parsed.kind === 'approval_qa') {
    const clampSingleAnswer = clamped && parsed.items.length === 1 && !parsed.suffix;
    return (
      <div data-slot="task-input-qa" className="min-w-0">
        <div className={cn('grid min-w-0 gap-2.5', clamped && !clampSingleAnswer && 'v1-input-clamped')}>
          {parsed.prefix ? (
            <div className="wide-reading min-w-0 text-xs text-[var(--fg-secondary)]">
              <Markdown text={parsed.prefix} projectId={projectId} />
            </div>
          ) : null}
          {parsed.items.map((item, idx) => (
            <div
              key={`${idx}:${item.question.slice(0, 24)}`}
              data-slot="task-input-qa-item"
              className={cn(
                'grid min-w-0 gap-1.5',
                idx > 0 && 'border-t border-[var(--border-subtle)] pt-2.5',
              )}
            >
              <div className="flex min-w-0 items-start gap-1.5">
                {parsed.items.length > 1 ? (
                  <span className="mt-0.5 flex-none rounded-[var(--radius-v1-xs)] bg-[var(--surface-muted)] px-1 font-mono text-[10px] font-semibold text-[var(--fg-secondary)] tabular-nums">
                    {copy('input.questionPrefix', { index: idx + 1 })}
                  </span>
                ) : null}
                <div className="min-w-0 flex-1">
                  <p className="text-xs font-semibold leading-snug text-[var(--fg-primary)] wrap-anywhere">
                    {item.question}
                  </p>
                  {item.context ? (
                    <p className="mt-0.5 text-[11px] leading-snug text-[var(--fg-tertiary)] wrap-anywhere">
                      {item.context}
                    </p>
                  ) : null}
                </div>
                {item.autoProceeded ? (
                  <span className="flex-none rounded-[var(--radius-v1-xs)] bg-[var(--state-waiting-soft)] px-1.5 py-0.5 text-[10px] font-medium text-[var(--state-waiting)]">
                    {copy('input.autoProceeded')}
                  </span>
                ) : null}
              </div>
              {item.answer ? (
                <div
                  data-slot="task-input-qa-answer"
                  className={cn(
                    'wide-reading min-w-0 rounded-[var(--radius-v1-xs)] bg-[var(--surface-subtle)] px-2.5 py-2 text-xs leading-relaxed text-[var(--fg-primary)]',
                    clampSingleAnswer && 'v1-input-clamped v1-input-clamped-subtle',
                  )}
                >
                  <Markdown text={item.answer} projectId={projectId} />
                </div>
              ) : null}
            </div>
          ))}
          {parsed.suffix ? (
            <div className="wide-reading min-w-0 text-xs text-[var(--fg-secondary)]">
              <Markdown text={parsed.suffix} projectId={projectId} />
            </div>
          ) : null}
        </div>
        {collapsible && parsed.isLong ? (
          <button
            type="button"
            aria-expanded={expanded}
            onClick={() => setExpanded((prev) => !prev)}
            className="mt-1.5 inline-flex min-h-6 cursor-pointer items-center gap-1 rounded-[var(--radius-v1-xs)] px-1.5 text-[11px] font-medium text-[var(--accent)] transition-[background-color,color] duration-[75ms] hover:bg-[var(--bg-hover)] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--accent-focus)]"
          >
            {expanded ? (
              <ChevronDown className="size-3" aria-hidden="true" />
            ) : (
              <ChevronRight className="size-3" aria-hidden="true" />
            )}
            <span>{expanded ? copy('input.collapseFull') : copy('input.expandFull')}</span>
          </button>
        ) : null}
      </div>
    );
  }

  return (
    <div data-slot="task-input-markdown" className="min-w-0">
      <div className={cn('wide-reading min-w-0 text-xs leading-relaxed text-[var(--fg-primary)]', clamped && 'v1-input-clamped')}>
        <Markdown text={parsed.text} projectId={projectId} />
      </div>
      {collapsible && parsed.isLong ? (
        <button
          type="button"
          aria-expanded={expanded}
          onClick={() => setExpanded((prev) => !prev)}
          className="mt-1.5 inline-flex min-h-6 cursor-pointer items-center gap-1 rounded-[var(--radius-v1-xs)] px-1.5 text-[11px] font-medium text-[var(--accent)] transition-[background-color,color] duration-[75ms] hover:bg-[var(--bg-hover)] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--accent-focus)]"
        >
          {expanded ? (
            <ChevronDown className="size-3" aria-hidden="true" />
          ) : (
            <ChevronRight className="size-3" aria-hidden="true" />
          )}
          <span>{expanded ? copy('input.collapseFull') : copy('input.expandFull')}</span>
        </button>
      ) : null}
    </div>
  );
}

export function TaskInputEntry({
  input,
  runs,
  projectId,
}: {
  input: TaskInput;
  runs: readonly Run[];
  projectId?: string;
}) {
  const { t } = useI18n();
  const copy = useWorkCopy();
  const parsed = useMemo(() => parseTaskInput(input.text), [input.text]);
  const bindingLabel = roundBindingLabel(input, runs, t);
  const isQa = parsed.kind === 'approval_qa';
  const heading = isQa
    ? (parsed.items.length > 1 ? copy('input.qaCount', { count: parsed.items.length }) : copy('input.qaTitle'))
    : copy('input.followupTitle');

  return (
    <article
      data-slot="task-input-entry"
      data-input-kind={parsed.kind}
      data-input-state={input.state}
      className={cn(
        'min-w-0 rounded-[var(--radius-v1-sm)] border border-[var(--border-subtle)] bg-[var(--surface-primary)] px-3 py-2.5',
        input.state === 'void' && 'opacity-70',
      )}
    >
      <header className="mb-2 flex flex-wrap items-center justify-between gap-2 text-[11px]">
        <span className="inline-flex min-w-0 items-center gap-1.5 font-medium text-[var(--fg-secondary)]">
          {isQa ? (
            <CheckCircle2 className="size-3.5 flex-none text-[var(--accent)]" strokeWidth={1.75} aria-hidden="true" />
          ) : (
            <MessageSquareText className="size-3.5 flex-none text-[var(--fg-tertiary)]" strokeWidth={1.75} aria-hidden="true" />
          )}
          <span>{heading}</span>
        </span>
        <span className="inline-flex flex-none items-center gap-1.5 text-[10.5px] text-[var(--fg-tertiary)] tabular-nums">
          <span className="rounded-[var(--radius-v1-xs)] bg-[var(--surface-muted)] px-1.5 py-0.5 font-medium text-[var(--fg-secondary)]">
            {bindingLabel}
          </span>
          {input.created_at ? <Time at={input.created_at} /> : null}
        </span>
      </header>
      <TaskInputBody text={input.text} projectId={projectId} />
    </article>
  );
}
