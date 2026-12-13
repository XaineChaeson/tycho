import { ChevronRight } from 'lucide-react';
import { useEffect, useMemo, useState } from 'react';
import { isAuthDenial, isNotFoundError, useLeadOutputLoader, useLeadProcessSnapshot } from '@/components/lead-output-loader';
import { traceTool, useRouterTrace } from '@/components/router-trajectory';
import { SiteRows, ToolOutputLoaderContext } from '@/components/run-site';
import { useI18n } from '@/lib/i18n';
import {
  activeSiteStatus,
  flattenSiteTools,
  mergeLeadProcessSnapshot,
  projectLeadProcessSite,
  type LeadStepStreamState,
} from '@/lib/lead-process';
import { formatElapsedCompact, humanizeDisplayPath } from '../primitives.tsx';

interface Props {
  messageId: string;
  steps?: LeadStepStreamState;
  count: number;
  processCount?: number;
  since: string | null;
  compact?: boolean;
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  onOrderedTextVisible?: (visible: boolean) => void;
}

export function RouterActivity({ messageId, steps, count, processCount = 0, since, compact, open: controlledOpen, onOpenChange, onOrderedTextVisible }: Props) {
  const { t } = useI18n();
  const [now, setNow] = useState(Date.now);
  const [uncontrolledOpen, setUncontrolledOpen] = useState(false);
  const open = controlledOpen ?? uncontrolledOpen;
  const setOpen = (next: boolean) => {
    if (controlledOpen === undefined) setUncontrolledOpen(next);
    onOpenChange?.(next);
  };
  useEffect(() => {
    if (!since) return;
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [since]);

  const needCatchUp = Boolean(!compact && steps?.hasGap);
  const trace = useRouterTrace(messageId, open && !compact, true);
  const processQuery = useLeadProcessSnapshot(messageId, (open && !compact) || needCatchUp, true);
  const queryAuthDenied = isAuthDenial(processQuery.error) || isAuthDenial(trace.error);
  const outputLoader = useLeadOutputLoader(messageId, open && !compact && !queryAuthDenied);
  const accessDenied = queryAuthDenied || outputLoader.revoked;
  const processError = processQuery.error && !isNotFoundError(processQuery.error) ? processQuery.error : null;

  const savedCalls = useMemo(
    () => (accessDenied ? [] : trace.data?.pages.flatMap((page) => page.calls) ?? []),
    [accessDenied, trace.data],
  );
  const merged = useMemo(
    () => mergeLeadProcessSnapshot(steps, accessDenied ? undefined : processQuery.data),
    [accessDenied, processQuery.data, steps],
  );
  const site = useMemo(
    () => projectLeadProcessSite(merged.events, {
      ended: false,
      dropped: merged.dropped,
      tychoCalls: savedCalls,
      fallbackEvents: steps?.events,
    }),
    [merged.dropped, merged.events, savedCalls, steps?.events],
  );
  const tools = useMemo(() => flattenSiteTools(site.rows), [site.rows]);
  const savedRows = useMemo(() => {
    const known = new Set(tools.map((row) => row.id));
    return savedCalls.filter((call) => !known.has(call.id)).map((call) => traceTool(call, true));
  }, [savedCalls, tools]);
  const expandedSite = useMemo(
    () => (savedRows.length ? { ...site, rows: [...savedRows, ...site.rows] } : site),
    [savedRows, site],
  );
  const ownsLiveText = !compact && open && !accessDenied && expandedSite.rows.some((r) => r.kind === 'text');
  useEffect(() => {
    onOrderedTextVisible?.(ownsLiveText);
    return () => onOrderedTextVisible?.(false);
  }, [onOrderedTextVisible, ownsLiveText]);

  const { runningTools, currentTool, activeProgress, retrying } = useMemo(() => activeSiteStatus(site), [site]);
  const totalTools = Math.max(count, steps?.count ?? 0, site.calls);
  const hasVisibleProcess = totalTools > 0 || processCount > 0 || site.rows.length > 0 || site.diagnostics.length > 0 || Boolean(retrying);

  const headline = retrying
    ? (retrying.attempt === undefined
      ? t('tsk.site.retrying')
      : t('v1.chat.activeRetrying', { attempt: retrying.attempt, max: retrying.maxRetries ?? '?' }))
    : currentTool
      ? t('v1.chat.activeTitle', { title: humanizeDisplayPath(currentTool.call.title) })
      : activeProgress
        ? t('v1.chat.activeProgress', { text: activeProgress.text ?? activeProgress.name ?? t('tsk.site.progressFallback') })
        : t('v1.chat.activeWait');

  const line = (
    <>
      <span className="size-1.5 flex-none rounded-full bg-[var(--state-running)]" aria-hidden="true" />
      <span className="min-w-0 truncate">{headline}</span>
      {runningTools.length > 1 && <span className="flex-none tabular-nums">+{runningTools.length - 1}</span>}
      {since && <time className="flex-none tabular-nums">{formatElapsedCompact(since, null, now)}</time>}
      <span className="flex-none tabular-nums">{t('v1.chat.activeCount', { n: totalTools })}</span>
    </>
  );
  const row = 'flex min-w-0 items-center gap-2 text-left text-xs text-[var(--fg-secondary)]';
  const action = 'min-h-hit-sm cursor-pointer rounded-sm py-1 hover:bg-[var(--bg-hover)] hover:text-[var(--fg-primary)] focus-visible:outline focus-visible:outline-2 max-sm:min-h-hit pointer-coarse:min-h-hit';

  return (
    <div data-slot="router-activity" className="min-w-0 max-w-full">
      {compact || !hasVisibleProcess ? <div className={row}>{line}</div> : (
        <>
          <button type="button" aria-expanded={open} className={row + ' ' + action} onClick={() => setOpen(!open)}>
            {line}<ChevronRight aria-hidden="true" size={14} className={open ? 'rotate-90' : ''} />
          </button>
          {open && (
            <div className="mt-2">
              {accessDenied ? (
                <p role="alert" className="text-xs text-destructive">{t('proj.traj.processAccessDenied')}</p>
              ) : (
                <>
                  {(trace.error || processError) && (
                    <p role="alert" className="text-xs text-destructive">{(processError ?? trace.error)?.message}</p>
                  )}
                  {(trace.isPending && processQuery.isPending) && !expandedSite.rows.length && (
                    <p role="status" className="text-xs text-[var(--fg-tertiary)]">{t('proj.traj.loading')}</p>
                  )}
                  <ToolOutputLoaderContext.Provider value={outputLoader}>
                    <SiteRows site={expandedSite} id={messageId} />
                  </ToolOutputLoaderContext.Provider>
                  {trace.hasNextPage && (
                    <button
                      type="button"
                      disabled={trace.isFetchingNextPage}
                      onClick={() => void trace.fetchNextPage()}
                      className={action + ' px-1 text-xs underline'}
                    >
                      {t('proj.traj.moreCalls')}
                    </button>
                  )}
                </>
              )}
            </div>
          )}
        </>
      )}
    </div>
  );
}
