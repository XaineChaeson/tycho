import { useInfiniteQuery } from '@tanstack/react-query';
import { useMemo, useState } from 'react';
import { Link } from 'react-router';
import { ChevronRight } from 'lucide-react';
import type { LeadProcessSummary } from '@shared/lead-process.ts';
import { routerStepTitle, ROUTER_CALL_RESULT_TEXT, type RouterCallTrace, type RouterStepSummary, type RouterTurnTrace } from '@shared/trajectory.ts';
import { Details, Note, PRE, Problem, Time } from '@/components/bits';
import { isAuthDenial, isNotFoundError, useLeadOutputLoader, useLeadProcessSnapshot } from '@/components/lead-output-loader';
import { SiteRows, ToolLine, ToolOutputLoaderContext } from '@/components/run-site';
import { taskPath } from '@/components/work-row';
import { Button } from '@/components/ui/button';
import { Sheet, SheetContent, SheetTrigger } from '@/components/ui/dialog';
import { privateApi } from '@/lib/api';
import { useI18n } from '@/lib/i18n';
import { projectLeadProcessSite } from '@/lib/lead-process';
import type { ToolRow } from '@/lib/timeline';
import { humanizeDisplayPath } from '@/v1/primitives';

const OUTCOME_KEYS = {
  completed: 'proj.traj.outcome.completed',
  failed: 'proj.traj.outcome.failed',
  interrupted: 'proj.traj.outcome.interrupted',
  exited: 'proj.traj.outcome.exited',
  not_sent: 'proj.traj.outcome.not_sent',
} as const;

export function traceTool(call: RouterCallTrace, processing: boolean): ToolRow {
  return {
    kind: 'tool', id: call.id,
    call: { category: 'other', title: humanizeDisplayPath(routerStepTitle(call.name, call.request)), name: call.name, ...(call.request !== null ? { input: call.request } : {}) },
    status: call.result_state === 'returned' ? 'completed' : call.result_state === null ? (processing ? 'running' : 'incomplete') : 'failed',
    ...(call.result === null ? {} : { output: { text: call.result } }),
  };
}

export function useRouterTrace(messageId: string, open: boolean, processing: boolean) {
  return useInfiniteQuery({
    enabled: open,
    queryKey: ['router-trajectory', messageId],
    initialPageParam: null as string | null,
    queryFn: ({ pageParam, signal }) => privateApi<RouterTurnTrace>(
      `/api/messages/${encodeURIComponent(messageId)}/trajectory${pageParam ? '?after=' + encodeURIComponent(pageParam) : ''}`,
      { signal },
    ),
    getNextPageParam: (page) => page.next_call,
    refetchInterval: (query) => (open && processing && !isAuthDenial(query.state.error) ? 1500 : false),
    refetchOnMount: 'always',
    retry: false,
    gcTime: 0,
  });
}

export function RouterTrajectory({
  messageId,
  steps,
  process,
  finalReplyText,
}: {
  messageId: string;
  steps?: RouterStepSummary;
  process?: LeadProcessSummary;
  finalReplyText?: string;
}) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const query = useRouterTrace(messageId, open, false);
  const processQuery = useLeadProcessSnapshot(messageId, open, false);
  const queryAuthDenied = isAuthDenial(query.error) || isAuthDenial(processQuery.error);
  const outputLoader = useLeadOutputLoader(messageId, open && !queryAuthDenied);
  const accessDenied = queryAuthDenied || outputLoader.revoked;
  const processUnsupported = isNotFoundError(processQuery.error);

  const exchanges = accessDenied ? [] : (query.data?.pages[0]?.exchanges ?? []);
  const calls = useMemo(
    () => (accessDenied ? [] : query.data?.pages.flatMap((page) => page.calls) ?? []),
    [accessDenied, query.data],
  );
  const processData = accessDenied ? undefined : processQuery.data;
  const processSite = useMemo(
    () => (processData?.available
      ? projectLeadProcessSite(processData.events, {
        ended: true,
        dropped: processData.dropped,
        finalReplyText,
        tychoCalls: calls,
      })
      : null),
    [calls, finalReplyText, processData],
  );

  if (!steps?.count && !process?.count) return null;
  const duration = steps?.started_at && steps?.finished_at
    ? Math.max(0, Math.round((Date.parse(steps.finished_at) - Date.parse(steps.started_at)) / 1000)) : null;

  const pillLabel = steps?.count
    ? t('v1.chat.trajectoryCount', { n: steps.count })
    : process?.tool_count
      ? t('v1.chat.trajectoryCount', { n: process.tool_count })
      : t('v1.chat.trajectoryProcess', { n: process?.count ?? 0 });

  return (
    <Sheet open={open} onOpenChange={setOpen}>
      <SheetTrigger asChild>
        <button
          type="button"
          className="inline-flex min-h-7 max-w-full self-start items-center gap-1 rounded-full border border-[var(--border-subtle)] px-2.5 py-1 text-xs text-[var(--fg-secondary)] hover:bg-[var(--bg-hover)] focus-visible:outline focus-visible:outline-2 max-sm:min-h-hit pointer-coarse:min-h-hit"
        >
          <span className="truncate tabular-nums">{pillLabel}</span>
          {duration !== null && Number.isFinite(duration) ? <span className="flex-none tabular-nums">· {t('v1.chat.trajectoryElapsed', { s: duration })}</span> : null}
          <ChevronRight size={13} aria-hidden="true" className="flex-none" />
        </button>
      </SheetTrigger>
      {open ? <SheetContent title={t('proj.traj.sheetTitle')}>
        {accessDenied ? (
          <Problem>{t('proj.traj.processAccessDenied')}</Problem>
        ) : query.isPending && processQuery.isPending ? (
          <Note>{t('proj.traj.loading')}</Note>
        ) : query.error && processQuery.error ? (
          <Problem>{query.error.message}</Problem>
        ) : (
          <div className="grid gap-4">
            <section className="grid gap-2">
              <h3 className="text-sm font-semibold">{t('proj.traj.processHeading')}</h3>
              {processSite && (processSite.rows.length > 0 || processSite.diagnostics.length > 0) ? (
                <ToolOutputLoaderContext.Provider value={outputLoader}>
                  <SiteRows site={processSite} id={`lead-settled:${messageId}`} />
                </ToolOutputLoaderContext.Provider>
              ) : (processData && !processData.available) || processUnsupported ? (
                <Note>{t('proj.traj.processMissing')}</Note>
              ) : processQuery.isPending ? (
                <Note>{t('proj.traj.loading')}</Note>
              ) : null}
            </section>

            <section>
              <h3 className="text-sm font-semibold">{t('proj.traj.toolCallsHeading')}</h3>
              {calls.length ? calls.map((call) => (
                <div key={call.id} className="grid gap-1">
                  <ToolLine id={`traj:${call.id}`} row={traceTool(call, false)} />
                  <Note><Time at={call.started_at} /> · {call.committed.length ? t('proj.traj.committedYes') : t('proj.traj.committedNo')}</Note>
                  <Note>{call.result_state ? ROUTER_CALL_RESULT_TEXT[call.result_state] : t('proj.traj.resultUnconfirmed')} {call.receipt_confirmed ? t('proj.traj.receiptConfirmed') : t('proj.traj.receiptUnknown')}</Note>
                  {[...new Set(call.committed.flatMap(({ task_id }) => task_id === null ? [] : [task_id]))].map((taskId) => (
                    <Link key={taskId} to={taskPath(taskId)} className="block text-sm" onClick={() => setOpen(false)}>{t('proj.traj.viewTask')}</Link>
                  ))}
                </div>
              )) : <Note>{t('proj.traj.noCalls')}</Note>}
              {query.hasNextPage ? <Button size="sm" onClick={() => void query.fetchNextPage()} disabled={query.isFetchingNextPage}>{t('proj.traj.moreCalls')}</Button> : null}
            </section>

            <details className="group/turns">
              <summary className="flex min-h-hit-sm cursor-pointer list-none items-center gap-1.5 text-sm font-semibold focus-visible:outline focus-visible:outline-2 max-sm:min-h-hit pointer-coarse:min-h-hit [&::-webkit-details-marker]:hidden">
                <ChevronRight size={14} aria-hidden="true" className="flex-none text-[var(--fg-tertiary)] transition-transform group-open/turns:rotate-90" />
                <span>{t('proj.traj.routerTurnsHeading')}</span>
              </summary>
              {query.data?.pages[0]?.turn_message_id !== undefined && query.data.pages[0].turn_message_id !== messageId
                ? <Note>{t('proj.traj.batchedNote')}</Note> : null}
              {exchanges.length ? exchanges.map((item) => (
                <Details key={item.id} id={item.id} title={item.phase === 'material' ? t('proj.traj.phaseMaterial') : t('proj.traj.phaseRequest')}>
                  <Note><Time at={item.started_at} /> · {item.outcome ? t(OUTCOME_KEYS[item.outcome]) : t('proj.traj.outcomeUnconfirmed')}</Note>
                  <pre className={PRE}>{item.input}</pre>
                  <Details id={`template:${item.id}`} title={t('proj.traj.viewTemplate')}><pre className={PRE}>{item.template}</pre></Details>
                  <Details id={`tools:${item.id}`} title={t('proj.traj.viewTools')}>
                    {item.tool_catalog ? (
                      <div className="grid gap-3">
                        <Note>{t('proj.traj.toolsNote')}</Note>
                        {item.tool_catalog.tools.map((tool) => (
                          <Details key={tool.name} id={`schema:${item.id}:${tool.name}`} title={tool.name}>
                            <p className="text-sm">{tool.description}</p>
                            <pre className={PRE}>{JSON.stringify(tool.inputSchema, null, 2)}</pre>
                          </Details>
                        ))}
                      </div>
                    ) : <Note>{t('proj.traj.noToolsSaved')}</Note>}
                  </Details>
                  {item.output === null ? <Note>{t('proj.traj.noOutput')}</Note> : <Details id={`output:${item.id}`} title={t('proj.traj.viewOutput')}><pre className={PRE}>{item.output}</pre></Details>}
                </Details>
              )) : <Note>{t('proj.traj.noExchanges')}</Note>}
            </details>
          </div>
        )}
      </SheetContent> : null}
    </Sheet>
  );
}
