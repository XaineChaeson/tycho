// Prevent cold 5-12 day history from dominating default dispatch view while keeping active tasks and explicit ranges intact.
import { describe, expect, it } from 'vitest';
import type { Task } from '@/lib/types';
import { dateWindow, DEFAULT_WINDOW_HOURS, inDateWindow } from './date-window';
import zh from './zh-CN.json';
import en from './en.json';

const HOUR = 3600_000;

function makeTask(id: string, state: Task['state'], hoursAgo: number, now: number, extra: Partial<Task> = {}): Task {
  const iso = new Date(now - hoursAgo * HOUR).toISOString();
  return {
    id,
    project_id: 'p1',
    title: id,
    state,
    created_at: iso,
    updated_at: iso,
    summary: { dot: state, text: '', counts: {}, leaf: true, ...(state === 'done' || state === 'abandoned' ? { ended_at: iso } : {}) },
    ...extra,
  } as Task;
}

describe('dateWindow default 48h window', () => {
  const now = Date.parse('2026-12-09T12:00:00Z');

  it('defaults to the last 48 hours when no URL date params are provided', () => {
    expect(DEFAULT_WINDOW_HOURS).toBe(48);
    const win = dateWindow(new URLSearchParams(), now);
    expect(win.isDefaultWindow).toBe(true);
    expect(win.allHistory).toBe(false);
    expect(win.from).toBe('');
    expect(win.to).toBe('');
    expect(win.dateStart).toBe(now - 48 * HOUR);
    expect(win.dateEnd).toBeUndefined();
    expect(win.invalidDates).toBe(false);
  });

  it('allows clearing the default 48h window via window=all or explicit from/to bounds', () => {
    const all = dateWindow(new URLSearchParams('window=all'), now);
    expect(all.isDefaultWindow).toBe(false);
    expect(all.allHistory).toBe(true);
    expect(all.dateStart).toBeUndefined();
    expect(all.dateEnd).toBeUndefined();

    const range = dateWindow(new URLSearchParams('from=2026-12-01&to=2026-12-03'), now);
    expect(range.isDefaultWindow).toBe(false);
    expect(range.from).toBe('2026-12-01');
    expect(range.to).toBe('2026-12-03');
    expect(range.dateStart).toBe(new Date('2026-12-01T00:00:00').getTime());
    expect(range.dateEnd).toBe(new Date('2026-12-04T00:00:00').getTime());
  });

  it('filters out cold ended tasks older than 48h while retaining active and pinned tasks in default mode', () => {
    const win = dateWindow(new URLSearchParams(), now);
    const recentDone = makeTask('recent-done', 'done', 12, now);
    const coldDone = makeTask('cold-done', 'done', 72, now);
    const coldAbandoned = makeTask('cold-abandoned', 'abandoned', 120, now);
    const longRunning = makeTask('long-running', 'running', 96, now);
    const pinnedOld = makeTask('pinned-old', 'done', 200, now, { thread_pinned: true });

    expect(inDateWindow(recentDone, win.dateStart, win.dateEnd, { keepActive: true })).toBe(true);
    expect(inDateWindow(coldDone, win.dateStart, win.dateEnd, { keepActive: true })).toBe(false);
    expect(inDateWindow(coldAbandoned, win.dateStart, win.dateEnd, { keepActive: true })).toBe(false);
    expect(inDateWindow(longRunning, win.dateStart, win.dateEnd, { keepActive: true })).toBe(true);
    expect(inDateWindow(pinnedOld, win.dateStart, win.dateEnd, { keepActive: true })).toBe(true);

    // Without keepActive (explicit date filter), running tasks outside the explicit range are excluded.
    expect(inDateWindow(longRunning, win.dateStart, win.dateEnd)).toBe(false);
  });

  it('keeps work window copy keys matched across zh-CN and en', () => {
    expect(Object.keys(en).sort()).toEqual(Object.keys(zh).sort());
    const params = (text: string) => [...text.matchAll(/\{(\w+)\}/g)].map(m => m[1]).sort();
    for (const key of Object.keys(zh) as Array<keyof typeof zh>) {
      expect(zh[key].trim(), key).not.toBe('');
      expect(en[key].trim(), key).not.toBe('');
      expect(params(zh[key]), key).toEqual(params(en[key]));
    }
  });
});
