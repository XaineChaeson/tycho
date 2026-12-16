import { useQuery } from '@tanstack/react-query';
import { useEffect, useRef, useState } from 'react';
import { Link, useLocation, useSearchParams } from 'react-router';
import { USAGE_TASK_PAGE_SIZE, type UsageTaskPage } from '@shared/usage.ts';
import { Note, Problem, Rows, SectionTitle } from '@/components/bits';
import { Button } from '@/components/ui/button';
import { messageOf, privateApi } from '@/lib/api';
import { useI18n } from '@/lib/i18n';
import { PAGE } from '@/lib/queries';
import { formatUsd, tokensOf } from '@/lib/usage';
import { humanizeDisplayPath } from '../primitives';

export default function UsageTasks({ path, projects }: {
  path: string;
  projects: readonly { id: string; name: string }[];
}) {
  const { t, locale } = useI18n();
  const [params, setParams] = useSearchParams();
  const { state } = useLocation();
  const [anchor] = useState<string | undefined>(() => window.history.state?.usageAnchor);
  const version: string | undefined = state?.usageVersion;
  const request = new URLSearchParams(path.split('?')[1]);
  request.set('page', params.get('tasks') || '1');
  if (anchor) request.set('anchor', anchor);
  else if (version) request.set('version', version);
  const url = '/api/usage/tasks?' + request;
  const query = useQuery({
    queryKey: [PAGE, 'usage', 'tasks', url],
    queryFn: ({ signal }) => privateApi<UsageTaskPage>(url, { signal }),
    retry: false, gcTime: 0,
  });
  const data = query.error ? undefined : query.data;
  const back = useRef<HTMLButtonElement>(null);
  const selected = useRef<HTMLAnchorElement>(null);
  const focused = useRef(false);
  useEffect(() => {
    if (focused.current || (!data && !query.error)) return;
    focused.current = true;
    if (selected.current) {
      selected.current.focus();
      selected.current.scrollIntoView?.({ block: 'center' });
    } else if (document.activeElement === document.body) {
      back.current?.focus();
    }
  }, [data, query.error]);

  function navigate(page?: number) {
    const next = new URLSearchParams(params);
    if (page) next.set('tasks', String(page));
    else next.delete('tasks');
    setParams(next, { replace: true, state: page ? { usageVersion: data?.version } : { usageReturn: true } });
  }
  const offset = ((data?.page ?? 1) - 1) * USAGE_TASK_PAGE_SIZE;
  const numbers = new Intl.NumberFormat(locale);
  return (
    <section aria-labelledby="usage-tasks" className="min-w-0 space-y-3">
      <SectionTitle id="usage-tasks" className="flex-wrap" action={
        <Button ref={back} className="min-h-10" onClick={() => navigate()}>{t('acct.usage.taskBack')}</Button>
      }>{t('acct.usage.taskList')}</SectionTitle>
      <Note>{t('acct.usage.rankingNote')}</Note>
      {query.error ? <Problem role="alert">{messageOf(query.error)} <Button className="min-h-10" onClick={() => void query.refetch()}>{t('acct.usage.retryPage')}</Button></Problem>
        : !data ? <p role="status">{t('acct.usage.loadingSpend')}</p>
        : !data.total ? <p role="status">{t('acct.usage.noTasks')}</p> : <>
          {anchor && !data.tasks.some(task => task.task_id === anchor)
            ? <p role="status">{t('acct.usage.notFound')}</p>
            : !anchor && version && data.version !== version ? <p role="status">{t('acct.usage.changed')}</p> : null}
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span role="status" className="text-sm tabular-nums">{t('acct.usage.pageRange', { start: offset + 1, end: offset + data.tasks.length, total: data.total })}</span>
            <div className="flex gap-2">
              <Button className="min-h-10" disabled={!offset} onClick={() => navigate(data.page - 1)}>{t('acct.usage.previous')}</Button>
              <Button className="min-h-10" disabled={offset + data.tasks.length >= data.total} onClick={() => navigate(data.page + 1)}>{t('acct.usage.next')}</Button>
            </div>
          </div>
          <Rows>
            {data.tasks.map((task, i) => {
              const reported = task.rounds - task.without_usage;
              const name = projects.find(p => p.id === task.project_id)?.name;
              return (
                <Link key={task.task_id} ref={task.task_id === anchor ? selected : undefined}
                  to={'/dispatch?task=' + encodeURIComponent(task.task_id)}
                  onClick={event => {
                    // Keep just the locator on this history entry. Back must reauthorize the read.
                    if (!event.metaKey && !event.ctrlKey && !event.shiftKey && !event.altKey)
                      window.history.replaceState({ ...window.history.state, usageAnchor: task.task_id }, '');
                  }}
                  className="grid min-h-11 scroll-mt-1 grid-cols-[auto_minmax(0,1fr)] items-center gap-x-3 gap-y-1 px-3 py-3 text-sm wrap-anywhere no-underline tabular-nums hover:bg-hover focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring @2xl/usage:grid-cols-[3ch_minmax(0,1fr)_minmax(0,1fr)_minmax(8rem,auto)]">
                  <span className="row-span-3 min-w-[2ch] self-start whitespace-nowrap text-muted-foreground @2xl/usage:row-span-1">{offset + i + 1}</span>
                  <span className="min-w-0 font-medium">{humanizeDisplayPath(task.title)}
                    <span className="block text-xs font-normal text-muted-foreground">{name ? humanizeDisplayPath(name) : task.project_id ? t('acct.usage.originalAgent') : t('acct.usage.noProject')} · {t('acct.usage.coverage', { count: reported, total: task.rounds })}</span>
                  </span>
                  <span className="flex flex-wrap gap-x-3 gap-y-1 text-xs text-muted-foreground">
                    {reported > 0 && ([
                      ['acct.usage.colInput', task.input], ['acct.usage.colOutput', task.output],
                      ['acct.usage.colCacheRead', task.cache_read], ['acct.usage.colCacheWrite', task.cache_write],
                    ] as const).map(([key, n]) => <span key={key}>{t(key)} {numbers.format(n)}</span>)}
                  </span>
                  <span className="flex flex-wrap items-baseline gap-x-3 font-medium @2xl/usage:block @2xl/usage:text-right">
                    <span>{reported ? numbers.format(tokensOf(task)) + ' Token' : t('acct.usage.noReport')}</span>
                    {reported > 0 && <span className="block text-xs font-normal text-muted-foreground">
                      {task.priced ? t(task.unpriced ? 'acct.usage.somePrice' : 'acct.usage.price', { price: formatUsd(task.list_cost_usd) }) : t('acct.usage.unpriced')}
                    </span>}
                  </span>
                </Link>
              );
            })}
          </Rows>
        </>}
    </section>
  );
}
