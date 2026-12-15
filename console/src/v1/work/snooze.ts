// Shared Snooze state hook for Console v1 Worklines and Chat Companion Rail.
// Reuses the canonical `tycho.snoozedTasks` storage key and auto-unsnooze rules so
// classic and v1 surfaces remain 100% consistent.
import { useCallback, useEffect, useState } from 'react';
import { isTaskReadyForOwner, isTaskReviewHeld } from '@shared/task-semantics.ts';
import type { Task } from '@/lib/types';

export const V1_SNOOZED_STORAGE_KEY = 'tycho.snoozedTasks';

export interface V1SnoozeEntry {
  at: number;
  state: string;
  updatedAt?: string;
}

export type V1SnoozeMap = Record<string, V1SnoozeEntry>;

function readSnoozed(): V1SnoozeMap {
  try {
    if (typeof window === 'undefined') return {};
    const raw = window.localStorage.getItem(V1_SNOOZED_STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const clean: V1SnoozeMap = {};
    for (const [id, entry] of Object.entries(parsed as Record<string, unknown>)) {
      if (
        entry
        && typeof entry === 'object'
        && typeof (entry as V1SnoozeEntry).at === 'number'
        && typeof (entry as V1SnoozeEntry).state === 'string'
      ) {
        clean[id] = {
          at: (entry as V1SnoozeEntry).at,
          state: (entry as V1SnoozeEntry).state,
          ...(typeof (entry as { updatedAt?: unknown }).updatedAt === 'string'
            ? { updatedAt: (entry as { updatedAt: string }).updatedAt }
            : {}),
        };
      }
    }
    return clean;
  } catch {
    return {};
  }
}

function writeSnoozed(map: V1SnoozeMap): void {
  try {
    if (typeof window === 'undefined') return;
    if (Object.keys(map).length === 0) window.localStorage.removeItem(V1_SNOOZED_STORAGE_KEY);
    else window.localStorage.setItem(V1_SNOOZED_STORAGE_KEY, JSON.stringify(map));
  } catch {
    // Ignore storage quota or private-mode refusal.
  }
}

function shouldAutoUnsnooze(task: Task, entry: V1SnoozeEntry): boolean {
  const needsOwner = task.state === 'waiting_person' || isTaskReadyForOwner(task) || isTaskReviewHeld(task);
  if (!needsOwner) return false;
  if (task.state !== entry.state) return true;
  const stamp = task.updated_at ?? '';
  if (entry.updatedAt && stamp && stamp !== entry.updatedAt) return true;
  if (!entry.updatedAt && stamp) {
    const updatedMs = Date.parse(stamp);
    if (Number.isFinite(updatedMs) && updatedMs > entry.at) return true;
  }
  return false;
}

export function useSnoozedTasks(tasks: readonly Task[]) {
  const [snoozed, setSnoozed] = useState<V1SnoozeMap>(readSnoozed);

  useEffect(() => {
    if (tasks.length === 0) return;
    setSnoozed((prev) => {
      if (Object.keys(prev).length === 0) return prev;
      let changed = false;
      const next: V1SnoozeMap = { ...prev };
      for (const task of tasks) {
        const entry = prev[task.id];
        if (entry && shouldAutoUnsnooze(task, entry)) {
          delete next[task.id];
          changed = true;
        }
      }
      if (!changed) return prev;
      writeSnoozed(next);
      return next;
    });
  }, [tasks]);

  const toggleSnooze = useCallback((task: Task) => {
    setSnoozed((prev) => {
      const next: V1SnoozeMap = { ...prev };
      if (next[task.id]) {
        delete next[task.id];
      } else {
        next[task.id] = {
          at: Date.now(),
          state: task.state,
          ...(task.updated_at ? { updatedAt: task.updated_at } : {}),
        };
      }
      writeSnoozed(next);
      return next;
    });
  }, []);

  const isSnoozed = useCallback((taskId: string) => Boolean(snoozed[taskId]), [snoozed]);

  return { snoozed, isSnoozed, toggleSnooze };
}
