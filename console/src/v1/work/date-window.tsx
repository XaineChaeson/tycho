import { isTerminalTaskState, taskRecencyMs } from '@shared/task-semantics.ts';
import type { Task } from '@/lib/types';
import { useI18n } from '@/lib/i18n';
import { useWorkCopy } from './work-copy';

export const DEFAULT_WINDOW_HOURS = 48;
const DEFAULT_WINDOW_MS = DEFAULT_WINDOW_HOURS * 3600_000;

export function dateWindow(params: URLSearchParams, nowMs = Date.now()) {
  const from = params.get('from') ?? '';
  const to = params.get('to') ?? '';
  const allHistory = params.get('window') === 'all';
  const hasExplicitDates = Boolean(from || to);
  const isDefaultWindow = !hasExplicitDates && !allHistory;
  const explicitStart = from ? new Date(from + 'T00:00:00').getTime() : undefined;
  const endDate = to ? new Date(to + 'T00:00:00') : undefined;
  if (endDate) endDate.setDate(endDate.getDate() + 1);
  const explicitEnd = endDate?.getTime();
  const dateStart = isDefaultWindow ? nowMs - DEFAULT_WINDOW_MS : explicitStart;
  const dateEnd = explicitEnd;
  const invalidDates = Boolean(
    (from && !Number.isFinite(explicitStart))
    || (to && !Number.isFinite(explicitEnd))
    || (explicitStart !== undefined && explicitEnd !== undefined && explicitStart >= explicitEnd),
  );
  return { from, to, dateStart, dateEnd, explicitStart, explicitEnd, isDefaultWindow, allHistory, invalidDates };
}

export function inDateWindow(
  task: Task,
  start?: number,
  end?: number,
  options?: { keepActive?: boolean },
): boolean {
  if (options?.keepActive && (!isTerminalTaskState(task.state) || task.thread_pinned)) {
    return true;
  }
  const time = task.summary?.ended_at ? Date.parse(task.summary.ended_at) : taskRecencyMs(task);
  return !(start !== undefined && time < start || end !== undefined && time >= end);
}

export function DateFields({ from, to, isDefaultWindow, allHistory, change }: {
  from: string;
  to: string;
  isDefaultWindow?: boolean;
  allHistory?: boolean;
  change: (key: string, value: string) => void;
}) {
  const { t } = useI18n();
  const copy = useWorkCopy();
  return (
    <div className="flex flex-col gap-2">
      {(['from', 'to'] as const).map(key => (
        <label key={key} className="flex items-center gap-1.5 text-xs">
          <span className="min-w-8 text-[var(--fg-secondary)]">{t(key === 'from' ? 'w3.from' : 'w3.to')}</span>
          <input
            type="date"
            value={key === 'from' ? from : to}
            min={key === 'to' ? from : undefined}
            max={key === 'from' ? to : undefined}
            onChange={event => change(key, event.target.value)}
            className="h-7 flex-1 rounded-[var(--radius-v1-sm)] border border-[var(--border-input)] bg-[var(--surface-primary)] px-1.5 text-xs"
          />
        </label>
      ))}
      {isDefaultWindow ? (
        <div className="flex items-center justify-between gap-2 text-[11px] text-[var(--fg-tertiary)]">
          <span>{copy('window.defaultNote', { hours: DEFAULT_WINDOW_HOURS })}</span>
          <button
            type="button"
            onClick={() => change('window', 'all')}
            className="cursor-pointer font-medium text-[var(--accent)] hover:underline"
          >
            {copy('window.showAll')}
          </button>
        </div>
      ) : allHistory ? (
        <div className="flex items-center justify-end text-[11px]">
          <button
            type="button"
            onClick={() => change('window', '')}
            className="cursor-pointer font-medium text-[var(--accent)] hover:underline"
          >
            {copy('window.resetDefault', { hours: DEFAULT_WINDOW_HOURS })}
          </button>
        </div>
      ) : null}
    </div>
  );
}
