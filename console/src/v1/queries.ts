import type { FilesCategoryTab } from '@shared/file-catalog.ts';
// Query definitions exclusive to Console v1 surfaces.
import type { QuotaPage } from '@shared/usage.ts';
import { api } from '@/lib/api';
import { PAGE, POLL_MS } from '@/lib/queries';
import type {
  DispatchDiagnosticsResponse,
  FileCatalogApiKind,
  PoolComputeResponse,
  ProjectFileCatalogResponse,
} from './types.ts';

export const poolComputeQuery = (poolId: string) => ({
  queryKey: [PAGE, 'v1-pool-compute', poolId] as const,
  queryFn: ({ signal }: { signal: AbortSignal }) =>
    api<PoolComputeResponse>(`/api/pools/${encodeURIComponent(poolId)}/compute?include_park_eligibility=1`, { signal }),
  refetchInterval: POLL_MS,
});

export const dispatchDiagnosticsQuery = (taskId: string) => ({
  queryKey: [PAGE, 'v1-dispatch-diagnostics', taskId] as const,
  queryFn: ({ signal }: { signal: AbortSignal }) =>
    api<DispatchDiagnosticsResponse>(`/api/tasks/${encodeURIComponent(taskId)}/dispatch-diagnostics`, { signal }),
  refetchInterval: POLL_MS,
});

export const quotaQuery = {
  queryKey: [PAGE, 'v1-quota'] as const,
  queryFn: ({ signal }: { signal: AbortSignal }) => api<QuotaPage>('/api/quota', { signal }),
  refetchInterval: (query: { state: { data?: QuotaPage } }) =>
    query.state.data?.logins.some((login) => login.read?.reading) ? 1500 : POLL_MS,
};

export function fileCatalogUrl(
  projectId: string,
  options: { kind?: FileCatalogApiKind; q?: string; category?: FilesCategoryTab; cursor?: string | null; limit?: number } = {},
): string {
  const params = new URLSearchParams();
  if (options.q) params.set('q', options.q);
  if (options.category) params.set('category', options.category);
  if (options.kind) params.set('kind', options.kind);
  if (options.cursor) params.set('cursor', options.cursor);
  if (options.limit) params.set('limit', String(options.limit));
  const qs = params.toString();
  return `/api/projects/${encodeURIComponent(projectId)}/file-catalog${qs ? `?${qs}` : ''}`;
}

export const projectFileCatalogQuery = (
  projectId: string,
  options: { kind?: FileCatalogApiKind; q?: string; category?: FilesCategoryTab; cursor?: string | null; limit?: number } = {},
) => ({
  queryKey: [PAGE, 'v1-file-catalog', projectId, options.kind ?? 'all', options.cursor ?? '', options.limit ?? 50, options.q ?? '', options.category ?? ''] as const,
  queryFn: ({ signal }: { signal: AbortSignal }) =>
    api<ProjectFileCatalogResponse>(fileCatalogUrl(projectId, options), { signal }),
});
