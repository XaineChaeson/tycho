import { useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { messageOf } from '@/lib/api';
import { invalidateDomains } from '@/lib/query-bus';

export function useMachineActions() {
  const client = useQueryClient();
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  async function perform(key: string, action: () => Promise<void>) {
    if (busyKey) return;
    setBusyKey(key);
    setError(null);
    try {
      await action();
    } catch (err) {
      setError(messageOf(err));
    } finally {
      setBusyKey(null);
    }
  }

  function refreshAll() {
    return invalidateDomains(client, ['machines', 'accounts', 'state', 'overview']);
  }

  return { busyKey, error, clearError: () => setError(null), perform, refreshAll };
}

export type MachineActions = ReturnType<typeof useMachineActions>;
