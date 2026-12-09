import { CheckCircle2, Clock } from 'lucide-react';
import type { KeyboardEvent } from 'react';
import { isTerminalTaskState, taskRecencyMs } from '@shared/task-semantics.ts';
import type { Task } from '@/lib/types';
import { useI18n } from '@/lib/i18n';
import { cn } from '@/lib/utils';
import { V1Button, V1Empty } from '../primitives';
import { useWorkCopy } from './work-copy';

export type WorkScopePreset = 'open' | '48h' | 'all';
export type WorkScope = WorkScopePreset | 'custom';

export const DEFAULT_WINDOW_HOURS = 48;
const DEFAULT_WINDOW_MS = DEFAULT_WINDOW_HOURS * 3600_000;

const SCOPE_OPTIONS = [
  { id: 'open', key: 'scope.open' },
  { id: '48h', key: 'scope.48h' },
  { id: 'all', key: 'scope.all' },
] as const;

export interface DateWindowState {
  scope: WorkScope;
  activePreset: WorkScopePreset | null;
  from: string;
  to: string;
  dateStart: number | undefined;
  dateEnd: number | undefined;
  explicitStart: number | undefined;
  explicitEnd: number | undefined;
  recentCutoffMs: number;
  isOpenOnly: boolean;
  isRecentWindow: boolean;
  allHistory: boolean;
  hasExplicitDates: boolean;
  invalidDates: boolean;
}

export function dateWindow(params: URLSearchParams, nowMs = Date.now()): DateWindowState {
  const from = params.get('from') ?? '';
  const to = params.get('to') ?? '';
  const hasExplicitDates = Boolean(from || to);
  const rawWindow = params.get('window');
  const legacyHistory = params.get('history') === '1';

  const scope: WorkScope = hasExplicitDates
    ? 'custom'
    : (rawWindow === 'all' || legacyHistory)
      ? 'all'
      : rawWindow === '48h'
        ? '48h'
        : 'open';

  const explicitStart = from ? new Date(from + 'T00:00:00').getTime() : undefined;
  const endDate = to ? new Date(to + 'T00:00:00') : undefined;
  if (endDate) endDate.setDate(endDate.getDate() + 1);
  const explicitEnd = endDate?.getTime();
  const recentCutoffMs = nowMs - DEFAULT_WINDOW_MS;
  const dateStart = scope === '48h' ? recentCutoffMs : explicitStart;
  const dateEnd = scope === 'custom' ? explicitEnd : undefined;
  const invalidDates = Boolean(
    (from && !Number.isFinite(explicitStart))
    || (to && !Number.isFinite(explicitEnd))
    || (explicitStart !== undefined && explicitEnd !== undefined && explicitStart >= explicitEnd),
  );
  return {
    scope,
    activePreset: scope === 'custom' ? null : scope,
    from,
    to,
    dateStart,
    dateEnd,
    explicitStart,
    explicitEnd,
    recentCutoffMs,
    isOpenOnly: scope === 'open',
    isRecentWindow: scope === '48h',
    allHistory: scope === 'all',
    hasExplicitDates,
    invalidDates,
  };
}

export function applyWorkScopeParams(next: URLSearchParams, preset: WorkScopePreset): void {
  next.delete('from');
  next.delete('to');
  next.delete('history');
  if (preset === 'open') next.delete('window');
  else next.set('window', preset);
}

export function isOpenTask(task: Pick<Task, 'state'>): boolean {
  return !isTerminalTaskState(task.state);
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

export function inWorkScope(task: Task, win: Pick<DateWindowState, 'scope' | 'dateStart' | 'explicitStart' | 'explicitEnd'>): boolean {
  if (win.scope === 'open') return isOpenTask(task);
  if (win.scope === '48h') return inDateWindow(task, win.dateStart, undefined, { keepActive: true });
  if (win.scope === 'custom') return inDateWindow(task, win.explicitStart, win.explicitEnd);
  return true;
}

export function countRecentEnded48h(tasks: readonly Task[], recentCutoffMs: number): number {
  let count = 0;
  for (const task of tasks) {
    if (isTerminalTaskState(task.state) && inDateWindow(task, recentCutoffMs, undefined)) {
      count += 1;
    }
  }
  return count;
}

function reviewedTaskId(task: Task): string | null {
  if (!task.review_of_json) return null;
  try {
    const parsed = JSON.parse(task.review_of_json) as { task_id?: unknown };
    return typeof parsed?.task_id === 'string' ? parsed.task_id : null;
  } catch {
    return null;
  }
}

// Keep direct closed ancestor chains for open child/review tasks in the dispatch graph
// without pulling in unrelated historical siblings.
export function withOpenCausalAncestors(openTasks: readonly Task[], pool: readonly Task[]): Task[] {
  if (openTasks.length === 0) return [];
  const byId = new Map<string, Task>(pool.map(task => [task.id, task]));
  const included = new Set<string>(openTasks.map(task => task.id));
  const queue = [...openTasks];

  while (queue.length > 0) {
    const current = queue.pop()!;
    const upstreamIds = [current.parent_id, reviewedTaskId(current)];
    for (const upId of upstreamIds) {
      if (!upId || included.has(upId)) continue;
      const ancestor = byId.get(upId);
      if (!ancestor) continue;
      included.add(ancestor.id);
      queue.push(ancestor);
    }
  }

  if (included.size === openTasks.length) return [...openTasks];
  const ordered: Task[] = [];
  const seen = new Set<string>();
  for (const task of pool) {
    if (!included.has(task.id) || seen.has(task.id)) continue;
    seen.add(task.id);
    ordered.push(task);
  }
  for (const task of openTasks) {
    if (seen.has(task.id)) continue;
    seen.add(task.id);
    ordered.push(task);
  }
  return ordered;
}

function moveGroupFocus(event: KeyboardEvent<HTMLDivElement>): void {
  if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
  const buttons = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>('button:not(:disabled)'));
  const index = buttons.indexOf(document.activeElement as HTMLButtonElement);
  if (index < 0) return;
  event.preventDefault();
  const next = event.key === 'Home'
    ? 0
    : event.key === 'End'
      ? buttons.length - 1
      : (index + (event.key === 'ArrowRight' ? 1 : -1) + buttons.length) % buttons.length;
  buttons[next]?.focus();
}

export function WorkScopeSwitch({
  value,
  onChange,
  compact = false,
  fullWidth = false,
  className,
}: {
  value: WorkScopePreset | null;
  onChange: (preset: WorkScopePreset) => void;
  compact?: boolean;
  fullWidth?: boolean;
  className?: string;
}) {
  const copy = useWorkCopy();
  return (
    <div
      role="group"
      data-slot="v1-work-scope-switch"
      aria-label={copy('scope.aria')}
      onKeyDown={moveGroupFocus}
      className={cn(
        'inline-flex shrink-0 items-center rounded-[var(--radius-v1-sm)] bg-[var(--surface-muted)] p-0.5',
        fullWidth && 'w-full',
        compact && '@max-[500px]/dispatch:w-full',
        className,
      )}
    >
      {SCOPE_OPTIONS.map(({ id, key }) => (
        <button
          key={id}
          type="button"
          data-scope-option={id}
          aria-pressed={value === id}
          onClick={() => onChange(id)}
          className={cn(
            'inline-flex min-h-7 cursor-pointer items-center justify-center rounded-[var(--radius-v1-xs)] px-2 text-xs whitespace-nowrap text-[var(--fg-secondary)] transition-[background-color,color,box-shadow] duration-[75ms]',
            'hover:text-[var(--fg-primary)] focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-[var(--accent-focus)]',
            'aria-pressed:bg-[var(--surface-primary)] aria-pressed:font-semibold aria-pressed:text-[var(--fg-primary)] aria-pressed:shadow-[0_1px_2px_var(--shadow)]',
            fullWidth && 'flex-1',
            compact && '@max-[500px]/dispatch:flex-1',
          )}
        >
          {copy(key)}
        </button>
      ))}
    </div>
  );
}

export function WorkOpenEmptyState({
  recentEndedCount,
  onViewRecent,
}: {
  recentEndedCount: number;
  onViewRecent: () => void;
}) {
  const copy = useWorkCopy();
  return (
    <div
      data-slot="v1-open-empty"
      className="flex min-h-0 min-w-0 flex-1 flex-col items-center justify-center bg-[var(--surface-primary)]"
    >
      <V1Empty
        className="m-auto"
        icon={(
          <span className="inline-flex size-10 items-center justify-center rounded-full border border-[var(--border-subtle)] bg-[var(--surface-subtle)] text-[var(--fg-tertiary)]">
            <CheckCircle2 className="size-4" strokeWidth={1.65} aria-hidden="true" />
          </span>
        )}
        title={copy('empty.openTitle')}
        description={copy('empty.openDesc', { hours: DEFAULT_WINDOW_HOURS, count: recentEndedCount })}
        action={(
          <V1Button size="sm" variant="secondary" onClick={onViewRecent}>
            {copy('empty.viewRecent')}
          </V1Button>
        )}
      />
    </div>
  );
}

export function WorkRecentEmptyState({
  onViewAll,
}: {
  onViewAll: () => void;
}) {
  const copy = useWorkCopy();
  return (
    <div
      data-slot="v1-recent-empty"
      className="flex min-h-0 min-w-0 flex-1 flex-col items-center justify-center bg-[var(--surface-primary)]"
    >
      <V1Empty
        className="m-auto"
        icon={(
          <span className="inline-flex size-10 items-center justify-center rounded-full border border-[var(--border-subtle)] bg-[var(--surface-subtle)] text-[var(--fg-tertiary)]">
            <Clock className="size-4" strokeWidth={1.65} aria-hidden="true" />
          </span>
        )}
        title={copy('empty.recentTitle', { hours: DEFAULT_WINDOW_HOURS })}
        action={(
          <V1Button size="sm" variant="secondary" onClick={onViewAll}>
            {copy('empty.viewAll')}
          </V1Button>
        )}
      />
    </div>
  );
}

export function DateFields({
  from,
  to,
  activePreset,
  onSelectScope,
  change,
}: {
  from: string;
  to: string;
  activePreset: WorkScopePreset | null;
  onSelectScope: (preset: WorkScopePreset) => void;
  change: (key: string, value: string) => void;
}) {
  const { t } = useI18n();
  const copy = useWorkCopy();
  return (
    <div className="flex flex-col gap-2.5">
      <div className="flex flex-col gap-1.5">
        <span className="text-[11px] font-medium text-[var(--fg-secondary)]">{copy('scope.label')}</span>
        <WorkScopeSwitch value={activePreset} onChange={onSelectScope} fullWidth />
      </div>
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
    </div>
  );
}
