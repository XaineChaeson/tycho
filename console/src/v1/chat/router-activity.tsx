import { ChevronRight } from 'lucide-react';
import { useEffect, useMemo, useState } from 'react';
import type { NormalizedEvent } from '@shared/adapter-types.ts';
import { traceTool, useRouterTrace } from '@/components/router-trajectory';
import { SiteRows } from '@/components/run-site';
import { useI18n } from '@/lib/i18n';
import { projectSite } from '@/lib/timeline';
import { formatElapsedCompact, humanizeDisplayPath } from '../primitives.tsx';

interface Props {
  messageId: string;
  steps?: { events: readonly NormalizedEvent[]; count: number };
  count: number;
  since: string | null;
  compact?: boolean;
}

export function RouterActivity({ messageId, steps, count, since, compact }: Props) {
  const { t } = useI18n();
  const [now, setNow] = useState(Date.now);
  const [open, setOpen] = useState(false);
  useEffect(() => {
    if (!since) return;
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [since]);
  const trace = useRouterTrace(messageId, open && !compact, true);
  const site = useMemo(() => projectSite(steps?.events ?? []), [steps]);
  const tools = site.rows.flatMap(row => row.kind === 'tool' ? [row] : row.kind === 'group' ? row.tools : []);
  const saved = trace.data?.pages.flatMap(page => page.calls.map(call => traceTool(call, true))) ?? [];
  const known = new Set(tools.map(row => row.id));
  const restored = saved.filter(row => !known.has(row.id));
  const expandedSite = restored.length ? { ...site, rows: [...restored, ...site.rows] } : site;
  const running = tools.filter(row => row.status === 'running');
  const current = running.at(-1);
  const total = Math.max(count, steps?.count ?? 0, site.calls);
  const line = (
    <>
      <span className="size-1.5 flex-none rounded-full bg-[var(--state-running)]" aria-hidden="true" />
      <span className="min-w-0 truncate">{current ? t('v1.chat.activeTitle', { title: humanizeDisplayPath(current.call.title) }) : t('v1.chat.activeWait')}</span>
      {running.length > 1 && <span className="flex-none tabular-nums">+{running.length - 1}</span>}
      {since && <time className="flex-none tabular-nums">{formatElapsedCompact(since, null, now)}</time>}
      <span className="flex-none">{t('v1.chat.activeCount', { n: total })}</span>
    </>
  );
  const row = 'flex min-w-0 items-center gap-2 text-left text-xs text-[var(--fg-secondary)]';
  const action = 'min-h-hit-sm cursor-pointer rounded-sm hover:bg-[var(--bg-hover)] hover:text-[var(--fg-primary)] pointer-coarse:min-h-hit';
  return (
    <div data-slot="router-activity" className="min-w-0 max-w-full">
      {compact || total === 0 ? <div className={row}>{line}</div> : (
        <>
          <button type="button" aria-expanded={open} className={row + ' ' + action} onClick={() => setOpen(!open)}>
            {line}<ChevronRight aria-hidden="true" size={14} className={open ? 'rotate-90' : ''} />
          </button>
          {open && <div className="mt-2">
            {trace.error && <p role="alert" className="text-xs">{trace.error.message}</p>}
            {trace.isPending && !tools.length && <p role="status">{t('proj.traj.loading')}</p>}
            <SiteRows site={expandedSite} id={messageId} />
            {trace.hasNextPage && <button type="button" disabled={trace.isFetchingNextPage} onClick={() => void trace.fetchNextPage()} className={action + ' px-1 text-xs underline'}>{t('proj.traj.moreCalls')}</button>}
          </div>}
        </>
      )}
    </div>
  );
}
