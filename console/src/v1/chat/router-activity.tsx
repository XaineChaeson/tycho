import { ChevronRight } from 'lucide-react';
import { useEffect, useState } from 'react';
import type { NormalizedEvent } from '@shared/adapter-types.ts';
import { TraceControls, useRouterTrace } from '@/components/router-trajectory';
import { SiteRows, ToolSupplement } from '@/components/run-site';
import { useI18n } from '@/lib/i18n';
import { formatElapsedCompact } from '../primitives.tsx';

interface Props {
  messageId: string;
  steps?: { events: readonly NormalizedEvent[]; count: number };
  count: number;
  since: string | null;
  replying: boolean;
  compact?: boolean;
}

export function RouterActivity({ messageId, steps, count, since, replying, compact }: Props) {
  const { t } = useI18n();
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    if (!since) return;
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [since]);
  const trace = useRouterTrace(messageId, true, steps?.events);
  const { open, setOpen, query, site, tools } = trace;
  const running = tools.filter(row => row.status === 'running');
  const current = running.at(-1);
  const total = Math.max(count, steps?.count ?? 0, site.calls);
  const line = (
    <>
      <span className="size-1.5 flex-none rounded-full bg-[var(--state-running)]" aria-hidden="true" />
      <span className="min-w-0 truncate">{current ? t('v1.chat.activeTitle', { title: current.call.title }) : replying ? t('v1.chat.activeReply') : t('v1.chat.activeWait')}</span>
      {running.length > 1 && <span className="flex-none tabular-nums">+{running.length - 1}</span>}
      {since && <time className="flex-none tabular-nums">{formatElapsedCompact(since, null, now)}</time>}
      <span className="flex-none">{t('v1.chat.activeCount', { n: total })}</span>
    </>
  );
  const row = 'flex min-w-0 items-center gap-2 text-left text-xs text-[var(--fg-secondary)]';
  const action = 'min-h-hit-sm max-w-full cursor-pointer rounded-sm hover:bg-[var(--bg-hover)] hover:text-[var(--fg-primary)] pointer-coarse:min-h-hit';
  return (
    <div data-slot="router-activity" className="min-w-0 max-w-full">
      {compact ? <div className={row}>{line}</div> : (
        <>
          <button type="button" aria-expanded={open} className={row + ' ' + action} onClick={() => setOpen(!open)}>
            {line}<ChevronRight aria-hidden="true" size={14} className={open ? 'rotate-90' : ''} />
          </button>
          {open && <div className="mt-2">
            {query.isPending && !tools.length && <p role="status">{t('proj.traj.loading')}</p>}
            <ToolSupplement.Provider value={trace.supplement}><SiteRows site={site} id={messageId} /></ToolSupplement.Provider>
            {query.isSuccess && !trace.denied && !tools.length && <p className="text-xs">{t('proj.traj.noCalls')}</p>}
            <TraceControls trace={trace} />
          </div>}
        </>
      )}
    </div>
  );
}
