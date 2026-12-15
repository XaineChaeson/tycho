import type { QueryClient } from '@tanstack/react-query';
import { useSyncExternalStore } from 'react';

// Individual decisions lock their ID. Batch reviews and undo share the console lifetime.
type SubmitKey = string | QueryClient;
const submittingIds = new Set<SubmitKey>();
const listeners = new Set<() => void>();

function emitSubmitting(): void {
  for (const listener of listeners) listener();
}

export function beginCardSubmit(id: SubmitKey): boolean {
  if (submittingIds.has(id)) return false;
  submittingIds.add(id);
  emitSubmitting();
  return true;
}

export function endCardSubmit(id: SubmitKey): void {
  if (!submittingIds.delete(id)) return;
  emitSubmitting();
}

export function useCardSubmitting(id: SubmitKey): boolean {
  return useSyncExternalStore(
    (onStoreChange) => {
      listeners.add(onStoreChange);
      return () => { listeners.delete(onStoreChange); };
    },
    () => submittingIds.has(id),
    () => false,
  );
}
