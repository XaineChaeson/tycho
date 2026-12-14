import { useInfiniteQuery, useQueries, type InfiniteData } from '@tanstack/react-query';
import { useEffect, useId, useMemo, useState } from 'react';
import { Link } from 'react-router';
import { ROUTER_CALL_RESULT_TEXT, type RouterStepSummary, type RouterTurnTrace } from '@shared/trajectory.ts';
import { Details, Note, PRE, Problem, Time } from '@/components/bits';
import { ToolLine } from '@/components/run-site';
import { ChevronRight } from 'lucide-react';
import { taskPath } from '@/components/work-row';
import { Button } from '@/components/ui/button';
import { Sheet, SheetContent, SheetTrigger } from '@/components/ui/dialog';
import { ApiError, privateApi } from '@/lib/api';
import { mergeCall, projectRouterSteps } from '@/lib/router-steps';
import type { NormalizedEvent } from '@/lib/types';
import { humanizeDisplayPath } from '@/v1/primitives';
import { useI18n } from '@/lib/i18n';

const OUTCOME_KEYS = {
  completed: 'proj.traj.outcome.completed',
  failed: 'proj.traj.outcome.failed',
  interrupted: 'proj.traj.outcome.interrupted',
  exited: 'proj.traj.outcome.exited',
  not_sent: 'proj.traj.outcome.not_sent',
} as const;

function accessDenied(error: Error | null) {
  return error instanceof ApiError && [401, 403, 404].includes(error.status);
}

// A disclosure is a fresh authorization boundary, including retries after a denial.
export function useRouterTrace(messageId: string, processing: boolean, events?: readonly NormalizedEvent[], finished?: ReadonlyMap<string, boolean>) {
  const { t } = useI18n();
  const instance = useId();
  const [view, setView] = useState({ open: false, epoch: 0, ids: [] as string[] });
  const setOpen = (open: boolean) => setView(v => ({ open, epoch: v.epoch + 1, ids: [] }));
  const key = ['router-trajectory', messageId, processing, instance, view.epoch];
  const path = '/api/messages/' + encodeURIComponent(messageId) + '/trajectory';
  const singles = useQueries({ queries: view.ids.map(id => ({
    queryKey: [...key, id],
    queryFn: async ({ signal }: { signal: AbortSignal }) => {
      const page = await privateApi<RouterTurnTrace>(path + '?calls_only=1&call=' + encodeURIComponent(id), { signal });
      return page.calls.find(call => call.id === id) ?? null;
    },
    gcTime: 0, retry: false, refetchOnWindowFocus: false, refetchOnReconnect: false,
  })), combine: reads => reads.map(({ data, error, isFetching, refetch }) => ({ data, error, isFetching, refetch })) });
  const rejected = singles.find(r => accessDenied(r.error))?.error;
  const query = useInfiniteQuery({
    queryKey: key,
    initialPageParam: null as string | null,
    queryFn: async ({ pageParam, signal, client, queryKey }): Promise<RouterTurnTrace> => {
      const suffix = pageParam ? '?after=' + encodeURIComponent(pageParam) : processing ? '?calls_only=1' : '';
      const page = await privateApi<RouterTurnTrace>(path + suffix, { signal });
      const prior = client.getQueryData<InfiniteData<RouterTurnTrace>>(queryKey);
      const previous = prior?.pages[prior.pageParams.indexOf(pageParam)];
      if (!previous || page.turn_message_id !== previous.turn_message_id) return page;
      const byId = new Map(previous.calls.map(call => [call.id, call]));
      return { ...page, calls: page.calls.map(call => mergeCall(byId.get(call.id), call)) };
    },
    enabled: q => view.open && !rejected && !accessDenied(q.state.error),
    getNextPageParam: page => page.next_call,
    refetchInterval: query => processing && !query.state.error ? 1500 : false,
    gcTime: 0, retry: false,
  });
  const denied = rejected ?? (accessDenied(query.error) ? query.error : null);
  const pages = denied ? undefined : query.data?.pages;
  const projection = useMemo(() => {
    const calls = pages?.flatMap(page => page.calls) ?? [];
    if (pages) for (const read of singles) if (read.data) calls.push(read.data);
    const turn = projectRouterSteps(events ?? [], calls, !processing, finished);
    for (const row of turn.tools) row.call = { ...row.call, title: humanizeDisplayPath(row.call.title) };
    return turn;
  }, [events, pages, processing, singles, finished]);
  function supplement(id: string) {
    if (denied) return <Note>{t('proj.traj.noAccess')}</Note>;
    if (projection.saved.get(id)?.result_state) return null;
    if (!pages) return <Note>{t(query.error ? 'proj.traj.notLoaded' : 'proj.traj.loading')}</Note>;
    const read = singles[view.ids.indexOf(id)];
    if (!read) return <ReadStatus pending request={() => setView(v =>
      v.epoch !== view.epoch || v.ids.includes(id) ? v : { ...v, ids: [...v.ids, id] })} />;
    return <ReadStatus pending={read.isFetching} error={read.error} missing={read.data === null}
      retry={() => void read.refetch()} />;
  }
  return { query, denied, open: view.open, setOpen, supplement, ...projection };
}

function ReadStatus({ pending, request, error, missing, retry }: {
  pending: boolean; request?: () => void; error?: Error | null; missing?: boolean; retry?: () => void;
}) {
  const { t } = useI18n();
  useEffect(() => { request?.(); }, [request]);
  if (pending) return <p role="status">{t('proj.traj.loading')}</p>;
  return <>
    {error ? <Problem>{error.message}</Problem> : <Note>{t(missing ? 'proj.traj.noRecord' : 'proj.traj.resultUnconfirmed')}</Note>}
    {retry && <Button size="sm" className="pointer-coarse:min-h-hit" onClick={retry}>{t('common.retry')}</Button>}
  </>;
}

export function TraceControls({ trace }: { trace: ReturnType<typeof useRouterTrace> }) {
  const { t } = useI18n();
  const { query, denied, setOpen } = trace;
  const action = 'pointer-coarse:min-h-hit';
  const error = denied ?? query.error;
  if (error) return <div role="alert">
    <Problem>{error.message}</Problem>
    <Button className={action} size="sm" disabled={query.isFetching} onClick={() => {
      if (denied) setOpen(true);
      else if (query.isFetchNextPageError) void query.fetchNextPage();
      else void query.refetch();
    }}>{t('common.retry')}</Button>
  </div>;
  return query.hasNextPage ? (
    <Button className={action} size="sm" disabled={query.isFetching} onClick={() => void query.fetchNextPage()}>
      {t('proj.traj.moreCalls')}
    </Button>
  ) : null;
}

export function RouterTrajectory({ messageId, steps }: { messageId: string; steps?: RouterStepSummary }) {
  const { t } = useI18n();
  const trace = useRouterTrace(messageId, false);
  const { open, setOpen, query, tools, saved } = trace;
  const exchanges = query.data?.pages[0]?.exchanges ?? [];
  if (!steps?.count) return null;
  const duration = steps.started_at && steps.finished_at
    ? Math.max(0, Math.round((Date.parse(steps.finished_at) - Date.parse(steps.started_at)) / 1000)) : null;
  return (
    <Sheet open={open} onOpenChange={setOpen}>
      <SheetTrigger asChild>
        <button type="button" className="inline-flex min-h-7 pointer-coarse:min-h-hit max-w-full self-start items-center gap-1 rounded-full border border-[var(--border-subtle)] px-2.5 text-xs text-[var(--fg-secondary)] hover:bg-[var(--bg-hover)]">
          {t('v1.chat.trajectoryCount', { n: steps.count })}
          {duration !== null && Number.isFinite(duration) ? <> · {t('v1.chat.trajectoryElapsed', { s: duration })}</> : null}
          <ChevronRight size={13} aria-hidden="true" />
        </button>
      </SheetTrigger>
      {open ? <SheetContent title={t('proj.traj.sheetTitle')}>
        {query.isPending ? <Note>{t('proj.traj.loading')}</Note> : !query.data || trace.denied ? <TraceControls trace={trace} /> : (
          <div className="grid min-w-0 grid-cols-1 gap-4">
            <section>
              <h3 className="text-sm font-semibold">{t('proj.traj.toolCallsHeading')}</h3>
              {tools.length ? tools.map(row => {
                const call = saved.get(row.id)!;
                return (
                  <div key={call.id} className="grid grid-cols-1 gap-1">
                    <ToolLine id={call.id} row={row} />
                    <Note><Time at={call.started_at} /> · {call.committed.length ? t('proj.traj.committedYes') : t('proj.traj.committedNo')}</Note>
                    <Note>{call.result_state ? ROUTER_CALL_RESULT_TEXT[call.result_state] : t('proj.traj.resultUnconfirmed')} {call.receipt_confirmed ? t('proj.traj.receiptConfirmed') : t('proj.traj.receiptUnknown')}</Note>
                    {[...new Set(call.committed.flatMap(({ task_id }) => task_id === null ? [] : [task_id]))].map((taskId) => (
                      <Link key={taskId} to={taskPath(taskId)} className="block text-sm" onClick={() => setOpen(false)}>{t('proj.traj.viewTask')}</Link>
                    ))}
                  </div>
                );
              }) : <Note>{t('proj.traj.noCalls')}</Note>}
              <TraceControls trace={trace} />
            </section>
            <details>
              <summary className="cursor-pointer text-sm font-semibold">{t('proj.traj.routerTurnsHeading')}</summary>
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
