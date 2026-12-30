import { QueryClient } from '@tanstack/react-query'

export const queryClient = new QueryClient({
  defaultOptions: {
    queries: { staleTime: 15_000, gcTime: 300_000, retry: 1, refetchOnWindowFocus: false },
    mutations: { retry: 0 },
  },
})

export const clearQueryCache = () => { queryClient.clear() }
const LIVE_KEYS = new Set([
  'work', 'inbox', 'schedules', 'transfers', 'project-files',
  'accounts', 'quota', 'project-scope', 'project-accounts', 'im-status', 'im-ext-queue',
])
export const invalidateLiveQueries = () => { void queryClient.invalidateQueries({ predicate: (q) => LIVE_KEYS.has(String(q.queryKey[0])) }) }
