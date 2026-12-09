import { hashKey, useMutation, useQueryClient, type QueryKey } from '@tanstack/react-query';
import { ApiError, messageOf } from './api';

// The editor previews its pending value locally. Other subscribers only see a value
// confirmed by the server, so rollback never overwrites a newer read or another editor.
export function useInlineMutation<T>({ queryKey, value, save }: {
  queryKey: QueryKey;
  value: T;
  save: (next: T) => Promise<T>;
}) {
  const client = useQueryClient();
  const mutation = useMutation({
    mutationKey: queryKey,
    scope: { id: hashKey(queryKey) },
    mutationFn: save,
    onSuccess: async (confirmed: T) => {
      await client.cancelQueries({ queryKey, exact: true });
      client.setQueryData(queryKey, confirmed);
    },
    onError: async (error: Error) => {
      if (error instanceof ApiError && (error.status === 409 || error.status === 412)) {
        await client.invalidateQueries({ queryKey, exact: true });
      }
    },
  });
  return {
    value: mutation.isPending ? mutation.variables : value,
    commit: mutation.mutate,
    pending: mutation.isPending,
    error: mutation.error ? messageOf(mutation.error) : null,
  };
}
