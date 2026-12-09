// Prevent closed/cold history from flooding default open-only dispatch/work views while keeping 48h, all, custom ranges, and clean closed-parent causal anchors intact.
import { describe, expect, it } from 'vitest';
import type { Task } from '@/lib/types';
import {
  applyWorkScopeParams,
  countRecentEnded48h,
  dateWindow,
  DEFAULT_WINDOW_HOURS,
  inDateWindow,
  inWorkScope,
  withOpenCausalAncestors,
} from './date-window';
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

describe('dateWindow unified open / 48h / all / custom scope', () => {
  const now = Date.parse('2026-12-09T12:00:00Z');

  it('defaults to open-only when no URL scope or date params are provided', () => {
    expect(DEFAULT_WINDOW_HOURS).toBe(48);
    const win = dateWindow(new URLSearchParams(), now);
    expect(win.scope).toBe('open');
    expect(win.activePreset).toBe('open');
    expect(win.isOpenOnly).toBe(true);
    expect(win.isRecentWindow).toBe(false);
    expect(win.allHistory).toBe(false);
    expect(win.from).toBe('');
    expect(win.to).toBe('');
    expect(win.dateStart).toBeUndefined();
    expect(win.dateEnd).toBeUndefined();
    expect(win.recentCutoffMs).toBe(now - 48 * HOUR);
    expect(win.invalidDates).toBe(false);
  });

  it('parses window=48h, window=all, legacy history=1, and explicit from/to date ranges cleanly', () => {
    const recent = dateWindow(new URLSearchParams('window=48h'), now);
    expect(recent.scope).toBe('48h');
    expect(recent.activePreset).toBe('48h');
    expect(recent.isRecentWindow).toBe(true);
    expect(recent.dateStart).toBe(now - 48 * HOUR);
    expect(recent.dateEnd).toBeUndefined();

    const all = dateWindow(new URLSearchParams('window=all'), now);
    expect(all.scope).toBe('all');
    expect(all.activePreset).toBe('all');
    expect(all.allHistory).toBe(true);
    expect(all.dateStart).toBeUndefined();
    expect(all.dateEnd).toBeUndefined();

    const legacy = dateWindow(new URLSearchParams('history=1'), now);
    expect(legacy.scope).toBe('all');
    expect(legacy.activePreset).toBe('all');

    const range = dateWindow(new URLSearchParams('from=2026-12-01&to=2026-12-03'), now);
    expect(range.scope).toBe('custom');
    expect(range.activePreset).toBeNull();
    expect(range.hasExplicitDates).toBe(true);
    expect(range.from).toBe('2026-12-01');
    expect(range.to).toBe('2026-12-03');
    expect(range.dateStart).toBe(new Date('2026-12-01T00:00:00').getTime());
    expect(range.dateEnd).toBe(new Date('2026-12-04T00:00:00').getTime());
  });

  it('applies scope presets as one canonical URL source and clears conflicting range/history params', () => {
    const params = new URLSearchParams('from=2026-12-01&to=2026-12-03&history=1&view=timeline');
    applyWorkScopeParams(params, '48h');
    expect(params.toString()).toBe('view=timeline&window=48h');

    applyWorkScopeParams(params, 'all');
    expect(params.toString()).toBe('view=timeline&window=all');

    applyWorkScopeParams(params, 'open');
    expect(params.toString()).toBe('view=timeline');
  });

  it('strictly shows only non-terminal tasks in open scope, adds last-48h ended + pinned in 48h scope, and counts recent 48h completions', () => {
    const openWin = dateWindow(new URLSearchParams(), now);
    const recentWin = dateWindow(new URLSearchParams('window=48h'), now);
    const allWin = dateWindow(new URLSearchParams('window=all'), now);

    const running = makeTask('running', 'running', 96, now);
    const queued = makeTask('queued', 'queued', 1, now);
    const waitingPerson = makeTask('waiting', 'waiting_person', 2, now);
    const ready = makeTask('ready', 'ready', 3, now);
    const held = makeTask('held', 'held', 4, now);
    const recentDone = makeTask('recent-done', 'done', 12, now);
    const recentAbandoned = makeTask('recent-abandoned', 'abandoned', 6, now);
    const coldDone = makeTask('cold-done', 'done', 72, now);
    const pinnedOld = makeTask('pinned-old', 'done', 200, now, { thread_pinned: true });

    // Open scope: strictly non-done and non-abandoned.
    for (const openTask of [running, queued, waitingPerson, ready, held]) {
      expect(inWorkScope(openTask, openWin), openTask.id).toBe(true);
    }
    for (const closedTask of [recentDone, recentAbandoned, coldDone, pinnedOld]) {
      expect(inWorkScope(closedTask, openWin), closedTask.id).toBe(false);
    }

    // 48h scope: keeps open tasks, pinned threads, and last-48h ended tasks; hides >48h cold tasks.
    expect(inWorkScope(running, recentWin)).toBe(true);
    expect(inWorkScope(recentDone, recentWin)).toBe(true);
    expect(inWorkScope(recentAbandoned, recentWin)).toBe(true);
    expect(inWorkScope(pinnedOld, recentWin)).toBe(true);
    expect(inWorkScope(coldDone, recentWin)).toBe(false);

    // All scope: includes everything.
    expect(inWorkScope(coldDone, allWin)).toBe(true);

    // Recent 48h completed count includes only terminal tasks inside the last 48h.
    expect(countRecentEnded48h([running, recentDone, recentAbandoned, coldDone, pinnedOld], openWin.recentCutoffMs)).toBe(2);

    // Without keepActive (explicit date filter), running tasks outside the explicit range are excluded.
    expect(inDateWindow(running, recentWin.dateStart, recentWin.dateEnd)).toBe(false);
  });

  it('attaches closed direct parent for an open child in graph mode without pulling in unrelated closed siblings', () => {
    const closedParent = makeTask('p-closed', 'done', 5, now);
    const closedSiblingA = makeTask('s-done-1', 'done', 4, now, { parent_id: 'p-closed' });
    const closedSiblingB = makeTask('s-abandoned', 'abandoned', 3, now, { parent_id: 'p-closed' });
    const openChild = makeTask('c-open', 'running', 1, now, { parent_id: 'p-closed' });
    const unrelatedDone = makeTask('u-done', 'done', 2, now);

    const pool = [closedParent, closedSiblingA, closedSiblingB, openChild, unrelatedDone];
    const bridged = withOpenCausalAncestors([openChild], pool);
    expect(bridged.map(t => t.id)).toEqual(['p-closed', 'c-open']);

    // When all open tasks already have open parents (or no parent), zero closed tasks are added.
    const openParent = makeTask('p-open', 'running', 2, now);
    const openSub = makeTask('c-open-2', 'queued', 1, now, { parent_id: 'p-open' });
    const closedSubOfOpen = makeTask('c-done-2', 'done', 1.5, now, { parent_id: 'p-open' });
    expect(withOpenCausalAncestors([openParent, openSub], [openParent, openSub, closedSubOfOpen]).map(t => t.id)).toEqual([
      'p-open',
      'c-open-2',
    ]);
    expect(withOpenCausalAncestors([], pool)).toEqual([]);
  });

  it('keeps work scope & window copy keys matched across zh-CN and en', () => {
    expect(Object.keys(en).sort()).toEqual(Object.keys(zh).sort());
    const params = (text: string) => [...text.matchAll(/\{(\w+)\}/g)].map(m => m[1]).sort();
    for (const key of Object.keys(zh) as Array<keyof typeof zh>) {
      expect(zh[key].trim(), key).not.toBe('');
      expect(en[key].trim(), key).not.toBe('');
      expect(params(zh[key]), key).toEqual(params(en[key]));
    }
  });
});
