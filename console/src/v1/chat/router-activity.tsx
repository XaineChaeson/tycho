import { createPortal } from 'react-dom';
import { routerStepTitle } from '@shared/trajectory.ts';
import { ChevronRight } from 'lucide-react';
import { useEffect, useMemo, useState } from 'react';
import { isAuthDenial, isNotFoundError, useLeadOutputLoader, useLeadProcessSnapshot } from '@/components/lead-output-loader';
import { TraceControls, useRouterTrace } from '@/components/router-trajectory';
import { SiteRows, ToolOutputLoaderContext, ToolSupplement } from '@/components/run-site';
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
  replying?: boolean;
  inline?: HTMLElement | null;
  compact?: HTMLElement | null;
  compactOnly?: boolean;
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  onOrderedTextVisible?: (visible: boolean) => void;
  onRevoked?: () => void;
}

export function RouterActivity({
  messageId,
  steps,
  count,
  processCount = 0,
  since,
  replying = false,
  inline,
  compact,
  compactOnly = false,
  open: controlledOpen,
  onOpenChange,
  onOrderedTextVisible,
  onRevoked,
}: Props) {
  const { t } = useI18n();
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    if (!since) return;
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [since]);

  // Only terminal bits outlive an open disclosure. The turn key discards them on navigation.
  const [finished, setFinished] = useState(() => new Map<string, boolean>());
  const [localOpen, setLocalOpen] = useState(false);
  const open = controlledOpen ?? localOpen;
  const handleOpenChange = (next: boolean) => {
    if (controlledOpen === undefined) setLocalOpen(next);
    onOpenChange?.(next);
  };

  const needCatchUp = Boolean(!compactOnly && steps?.hasGap);
  const processQuery = useLeadProcessSnapshot(messageId, (open && !compactOnly) || needCatchUp, true, { onRevoked });
  const processAuthDenied = isAuthDenial(processQuery.error);
  const outputLoader = useLeadOutputLoader(messageId, open && !compactOnly && !processAuthDenied, { onRevoked });
  const processRevoked = processAuthDenied || outputLoader.revoked;
  const processError = processQuery.error && !isNotFoundError(processQuery.error) && !processAuthDenied ? processQuery.error : null;

  // Purge cached live SSE steps and terminal bits immediately when access is revoked so
  // neither the expanded drawer nor the collapsed headline leaks revoked tool titles.
  useEffect(() => {
    if (!processRevoked) return;
    setFinished(new Map());
    onRevoked?.();
  }, [onRevoked, processRevoked]);

  const effectiveSteps = processRevoked ? undefined : steps;
  const merged = useMemo(
    () => mergeLeadProcessSnapshot(effectiveSteps, processRevoked ? undefined : processQuery.data),
    [effectiveSteps, processQuery.data, processRevoked],
  );
  const nativeIds = useMemo(() => {
    const ids = new Set<string>();
    for (const item of merged.events) {
      if (item.source === 'native' && 'id' in item.event && item.event.id) ids.add(item.event.id);
    }
    return ids;
  }, [merged.events]);

  const trace = useRouterTrace(messageId, true, effectiveSteps?.events, finished, {
    open: open && !compactOnly && !processRevoked,
    onOpenChange: handleOpenChange,
    nativeIds,
  });
  const { query, saved } = trace;
  useEffect(() => {
    let next: Map<string, boolean> | undefined;
    for (const call of saved.values()) {
      if (!call.result_state || finished.has(call.id)) continue;
      (next ??= new Map(finished)).set(call.id, call.result_state !== 'returned');
    }
    if (next) setFinished(next);
  }, [saved, finished]);

  const useSequenced = merged.events.length > 0;
  const savedCalls = useMemo(() => (trace.denied || processRevoked ? [] : [...saved.values()]), [processRevoked, saved, trace.denied]);
  const effectiveSite = useMemo(() => {
    if (!useSequenced) return trace.site;
    const site = projectLeadProcessSite(merged.events, {
      ended: false,
      dropped: merged.dropped,
      tychoCalls: savedCalls,
      finished,
    });
    for (const row of flattenSiteTools(site.rows)) {
      row.call = { ...row.call, title: humanizeDisplayPath(row.call.title) };
    }
    const known = new Set(flattenSiteTools(site.rows).map((r) => r.id));
    const extraRows = trace.tools.filter((row) => !known.has(row.id));
    return extraRows.length ? { ...site, rows: [...extraRows, ...site.rows], calls: site.calls + extraRows.length } : site;
  }, [finished, merged.dropped, merged.events, savedCalls, trace.site, trace.tools, useSequenced]);

  const ownsLiveText = !compactOnly && open && !processRevoked && effectiveSite.rows.some((r) => r.kind === 'text');
  useEffect(() => {
    onOrderedTextVisible?.(ownsLiveText);
    return () => onOrderedTextVisible?.(false);
  }, [onOrderedTextVisible, ownsLiveText]);

  const { runningTools, currentTool, activeProgress, retrying } = useMemo(
    () => (processRevoked ? { runningTools: [], currentTool: undefined, activeProgress: undefined, retrying: undefined } : activeSiteStatus(effectiveSite)),
    [effectiveSite, processRevoked],
  );
  const liveStart = !processRevoked && currentTool ? effectiveSteps?.events.find((e) => e.kind === 'tool.start' && e.id === currentTool.id) : undefined;
  const currentTitle = processRevoked
    ? undefined
    : liveStart?.kind === 'tool.start'
      ? humanizeDisplayPath(liveStart.title)
      : currentTool
        ? humanizeDisplayPath(currentTool.call.title || routerStepTitle(currentTool.call.name, null))
        : undefined;
  const totalTools = processRevoked ? 0 : Math.max(count, effectiveSteps?.count ?? 0, effectiveSite.calls, finished.size);
  const headline = processRevoked
    ? t('v1.chat.activeRevoked')
    : retrying
      ? (retrying.attempt === undefined
        ? t('tsk.site.retrying')
        : t('v1.chat.activeRetrying', { attempt: retrying.attempt, max: retrying.maxRetries ?? '?' }))
      : currentTitle
        ? t('v1.chat.activeTitle', { title: currentTitle })
        : replying
          ? t('v1.chat.activeReply')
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
  const action = 'min-h-hit-sm max-w-full cursor-pointer rounded-sm py-1 hover:bg-[var(--bg-hover)] hover:text-[var(--fg-primary)] focus-visible:outline focus-visible:outline-2 max-sm:min-h-hit pointer-coarse:min-h-hit';
  const hasVisibleOrRecoverable = !compactOnly || totalTools > 0 || processCount > 0 || effectiveSite.rows.length > 0;
  const inlineContent = (
    <div data-slot="router-activity" className="min-w-0 max-w-full">
      {compactOnly || !hasVisibleOrRecoverable ? <div className={row}>{line}</div> : (
        <>
          <button type="button" aria-expanded={open} className={row + ' ' + action} onClick={() => trace.setOpen(!open)}>
            {line}<ChevronRight aria-hidden="true" size={14} className={open ? 'rotate-90' : ''} />
          </button>
          {open && (
            <div className="mt-2">
              {processRevoked ? (
                <p role="alert" className="text-xs text-destructive">{t('proj.traj.processAccessDenied')}</p>
              ) : (
                <>
                  {processError && <p role="alert" className="text-xs text-destructive">{processError.message}</p>}
                  {query.isPending && !effectiveSite.rows.length && (processQuery.isPending || isNotFoundError(processQuery.error)) && (
                    <p role="status">{t('proj.traj.loading')}</p>
                  )}
                  <ToolOutputLoaderContext.Provider value={outputLoader}>
                    <ToolSupplement.Provider value={trace.supplement}>
                      <SiteRows ended={false} site={effectiveSite} id={messageId} />
                    </ToolSupplement.Provider>
                  </ToolOutputLoaderContext.Provider>
                  {query.isSuccess && !trace.denied && !effectiveSite.rows.length && !processError && (
                    <p className="text-xs">{t('proj.traj.noCalls')}</p>
                  )}
                  <TraceControls trace={trace} />
                </>
              )}
            </div>
          )}
        </>
      )}
    </div>
  );

  // Portal mode (AgentConversation) shares one timer, query, and terminal state across inline & compact bars.
  if (inline !== undefined || compact !== undefined) {
    return (
      <>
        {compact && createPortal(<div data-slot="router-activity" className={row}>{line}</div>, compact)}
        {inline && createPortal(inlineContent, inline)}
      </>
    );
  }
  return inlineContent;
}
