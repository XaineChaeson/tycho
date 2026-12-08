// The inspector fetches these task-wide facts only when the owner opens them.
import { useQuery } from '@tanstack/react-query';
import type { TaskRunFacts } from '@shared/run-facts.ts';
import { Card, Mono, Note, SectionTitle } from '@/components/bits';
import { Badge } from '@/components/ui/badge';
import { api, messageOf } from '@/lib/api';
import { useI18n } from '@/lib/i18n';
import { PAGE } from '@/lib/queries';

export function RunFactsCard({ taskId, runs }: { taskId: string; runs: readonly { id: string }[] }) {
  const { t } = useI18n();

  const query = useQuery({
    queryKey: [PAGE, 'task-facts', taskId],
    queryFn: () => api<TaskRunFacts>(`/api/tasks/${encodeURIComponent(taskId)}/facts`),
    retry: false,
  });

  const facts = query.data;
  const incompleteRuns = facts?.coverage?.incomplete_runs ?? 0;
  if (query.isError) return <p role="alert">{messageOf(query.error)}</p>;
  if (query.isPending || !facts) return <p role="status">{t('common.loading')}</p>;
  if (!facts.noteworthy && incompleteRuns === 0) return <Note>{t('tsk.facts.analyzedRounds', { count: facts.analyzed_runs })}</Note>;

  if (!facts.noteworthy) {
    return (
      <Note className="text-xs">
        {facts.coverage?.reasons.length
          ? t('tsk.facts.incompleteNoteWithReasons', { count: incompleteRuns, reasons: facts.coverage.reasons.join(t('tsk.facts.reasonSep')) })
          : t('tsk.facts.incompleteNote', { count: incompleteRuns })}
      </Note>
    );
  }

  const reworkRejectCount = facts.ping_pong.filter((item) => item.kind !== 'escalation').length;

  return (
    <Card aria-label={t('tsk.facts.title')} className="grid gap-3">
      <SectionTitle
        count={facts.analyzed_runs}
        className="mb-0"
        action={<Badge tone="waiting">{t('tsk.facts.noteworthyBadge')}</Badge>}
      >
        {t('tsk.facts.title')}
      </SectionTitle>

      {facts.noteworthy_reasons.length > 0 ? (
        <ul aria-label={t('tsk.facts.reasonsLabel')} className="flex flex-wrap gap-1.5">
          {facts.noteworthy_reasons.map((reason, index) => (
            <li key={index}>
              <Badge tone="plain" className="whitespace-normal">{reason}</Badge>
            </li>
          ))}
        </ul>
      ) : null}

      <div className="flex flex-wrap gap-x-4 gap-y-1 text-xs text-muted-foreground tabular-nums">
        <span>{t('tsk.facts.analyzedRounds', { count: facts.analyzed_runs })}</span>
        {incompleteRuns > 0 ? <span>{t('tsk.facts.incompleteRounds', { count: incompleteRuns })}</span> : null}
        {facts.failed_rounds > 0 ? <span>{t('tsk.facts.failedRounds', { count: facts.failed_rounds })}</span> : null}
        {reworkRejectCount > 0 ? <span>{t('tsk.facts.reworkRejects', { count: reworkRejectCount })}</span> : null}
        {facts.escalations > 0 ? <span>{t('tsk.facts.escalations', { count: facts.escalations })}</span> : null}
        {facts.tool_repeats.length > 0 ? <span>{t('tsk.facts.toolAnomalies', { count: facts.tool_repeats.length })}</span> : null}
      </div>

      {incompleteRuns > 0 && facts.coverage?.reasons.length ? (
        <Note className="text-xs">{t('tsk.facts.coverageNote', { reasons: facts.coverage.reasons.join(t('tsk.facts.reasonSep')) })}</Note>
      ) : null}

      {facts.tool_repeats.length > 0 ? (
        <div className="grid gap-1 border-t border-border pt-2.5">
          <p className="text-xs font-medium text-muted-foreground">{t('tsk.facts.toolRepeatsHeading')}</p>
          <ul className="grid gap-1 text-xs">
            {facts.tool_repeats.slice(0, 5).map((item, index) => (
              <li key={`${item.run_id}:${item.name}:${index}`} className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5 wrap-anywhere">
                <Mono>{item.name}</Mono>
                <span className="min-w-0 flex-1 text-foreground">{item.normalized_title}</span>
                <span className="text-muted-foreground tabular-nums">
                  {t('tsk.facts.execCount', { count: item.count })}
                  {item.error_count > 0 ? t('tsk.facts.failCountSuffix', { count: item.error_count }) : ''}
                  {item.consecutive_errors >= 2 ? t('tsk.facts.consecutiveFailSuffix', { count: item.consecutive_errors }) : ''}
                </span>
              </li>
            ))}
          </ul>
        </div>
      ) : null}

      {facts.error_facts.length > 0 ? (
        <div className="grid gap-1 border-t border-border pt-2.5">
          <p className="text-xs font-medium text-muted-foreground">{t('tsk.facts.errorFactsHeading')}</p>
          <ul className="grid gap-1.5 text-xs">
            {facts.error_facts.slice(0, 5).map((item) => (
              <li key={item.signature} className="grid gap-0.5 wrap-anywhere">
                <div className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5">
                  <Badge tone="failed" className="tabular-nums">{`×${item.count}`}</Badge>
                  <span className="min-w-0 flex-1 text-foreground">{item.sample}</span>
                </div>
                <span className="text-muted-foreground">
                  {t('tsk.facts.firstSeenRound')}
                  <Mono>{runs.findIndex(run => run.id === item.first_run_id) + 1 || '—'}</Mono>
                </span>
              </li>
            ))}
          </ul>
        </div>
      ) : null}
    </Card>
  );
}
