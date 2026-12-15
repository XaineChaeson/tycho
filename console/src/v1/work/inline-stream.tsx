import { useQuery } from '@tanstack/react-query';
import { useMemo } from 'react';
import { SiteRows } from '@/components/run-site';
import { useRunStreams } from '@/hooks/use-run-streams';
import { messageOf } from '@/lib/api';
import { useI18n } from '@/lib/i18n';
import { taskQuery } from '@/lib/queries';
import { diagnosticsSummary, projectSite } from '@/lib/timeline';
import type { Task } from '@/lib/types';
import { isAccessRevokedError } from './use-ended-tasks';

export function WorkInlineStream({ task, idPrefix = 'v1-work-inline' }: { task: Task; idPrefix?: string }) {
  const { t } = useI18n();
  const { data: detail, isPending, error } = useQuery(taskQuery(task.id));
  const revoked = isAccessRevokedError(error);
  const safeDetail = revoked ? undefined : detail;
  const latestRun = revoked ? null : (safeDetail?.runs?.at(-1) ?? task.latest_run ?? null);
  const runsForStream = useMemo(
    () => (revoked ? [] : safeDetail?.runs && safeDetail.runs.length > 0 ? safeDetail.runs : latestRun ? [latestRun] : []),
    [revoked, safeDetail?.runs, latestRun],
  );
  const streams = useRunStreams(runsForStream, latestRun?.id ?? null);
  const events = latestRun ? streams.events(latestRun.id) : [];
  const site = useMemo(() => projectSite(events, latestRun?.state === 'ended'), [events, latestRun?.state]);
  const diagText = useMemo(() => diagnosticsSummary(site.diagnostics), [site.diagnostics]);

  return (
    <div
      data-slot="v1-inline-stream"
      className="border-t border-[var(--border-subtle)] bg-[var(--surface-subtle)] py-3 pr-5 pl-12 text-xs"
    >
      <div className="mb-2 flex flex-wrap items-center gap-2 text-[11px] text-[var(--fg-tertiary)]">
        <span className="font-mono tabular-nums">{t('v1.dispatch.liveStepsCount', { calls: site.calls })}</span>
        {site.failures > 0 ? (
          <span className="font-mono text-[var(--state-failed)] tabular-nums">
            · {t('v1.dispatch.liveFailuresCount', { failures: site.failures })}
          </span>
        ) : null}
        {diagText ? <span>· {diagText}</span> : null}
      </div>
      {(error || streams.status || (latestRun && streams.history(latestRun.id))) && <p role="alert">
        {error ? messageOf(error) : streams.status || (latestRun && streams.history(latestRun.id))}
      </p>}
      {(error || streams.status || (latestRun && streams.history(latestRun.id))) && !events.length ? null :
        (isPending || (latestRun && !streams.loaded(latestRun.id))) && events.length === 0 ? (
        <p className="text-xs text-[var(--fg-tertiary)]">{t('v1.dispatch.inspectorLoading')}</p>
      ) : site.rows.length > 0 || site.diagnostics.length > 0 ? (
        <div className="max-h-56 overflow-y-auto [scrollbar-gutter:stable] pr-1">
          <SiteRows site={site} id={`${idPrefix}:${task.id}:${latestRun?.id ?? 'none'}`} />
        </div>
      ) : (
        <p className="text-xs text-[var(--fg-tertiary)]">{t('v1.dispatch.liveNoEvents')}</p>
      )}
    </div>
  );
}
