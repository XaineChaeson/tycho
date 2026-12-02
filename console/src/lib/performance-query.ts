import { PERFORMANCE_DAY_MS, type PerfV1 } from '@shared/performance.ts';
import { ApiError, api } from '@/lib/api';
import { PAGE } from '@/lib/queries';
import type { Range } from '@/lib/usage';

export const performanceWindow = (days: Range, now: number) => ({
  from: new Date(now - days * PERFORMANCE_DAY_MS).toISOString(),
  to: new Date(now).toISOString(),
});

export const performanceQuery = ({ from, to }: { from: string; to: string }, project: string) => ({
  queryKey: [PAGE, 'performance', from, to, project] as const,
  queryFn: async ({ signal }: { signal: AbortSignal }) => {
    const params = new URLSearchParams({ from, to });
    if (project) params.set('project_id', project);
    const report = await api<PerfV1>(`/api/usage/performance?${params}`, { signal });
    if (report.version !== 1) throw new Error('Invalid performance response');
    return report;
  },
  refetchOnWindowFocus: false,
  retry: false,
});

export const performanceUnavailable = (error: unknown) => error instanceof ApiError && error.status === 404;
