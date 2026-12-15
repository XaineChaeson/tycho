// One local timeout for the next visible change. It never fetches or advances a task.
import { useEffect, useReducer } from 'react';
import type { Task } from '@/lib/types';
import { wakeInstant } from './task-wait';

export function useWakeBoundary(tasks: readonly Task[]) {
  const [version, refresh] = useReducer((n: number) => n + 1, 0);
  useEffect(() => {
    const now = Date.now();
    let next = Infinity;
    for (const task of tasks) {
      const raw = task.state === 'needs_verification' ? task.lost?.eligible_at
        : task.state === 'waiting_timer' || task.state === 'queued' ? task.wake_at : null;
      const at = wakeInstant(raw);
      if (at && at > now) next = Math.min(at, next);
    }
    if (!Number.isFinite(next)) return;
    const timer = window.setTimeout(refresh, Math.min(next - now, 2_147_483_647));
    return () => window.clearTimeout(timer);
  }, [tasks, version]);
}
