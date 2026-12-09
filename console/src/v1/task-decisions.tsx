import { Link } from 'react-router';
import { decisionAttribution, isTerminalTaskState } from '@shared/task-semantics.ts';
import { attributionMeta, RecordedQuestion } from '@/components/decision-reading';
import { Markdown } from '@/components/markdown';
import { useI18n } from '@/lib/i18n';
import type { TaskPage } from '@/lib/types';

export function TaskDecisions({ decisions, taskState }: { decisions: TaskPage['approvals']; taskState: string }) {
  const { t } = useI18n();
  if (!decisions?.length) return null;
  return <details className="min-w-0 text-sm">
    <summary className="cursor-pointer font-medium">{t('v1b3.inbox.taskDecisionTag')} · {decisions.length}</summary>
    <div className="mt-2 divide-y divide-border">
      {decisions.map(card => <section key={card.id} className="grid gap-2 py-3">
        <Link to={'/inbox?item=decision:' + encodeURIComponent(card.id)} className="w-fit text-xs text-primary hover:underline">
          {t(card.state === 'answered' ? attributionMeta(decisionAttribution(card)).labelKey
            : card.state === 'open' && !isTerminalTaskState(taskState) ? 'home.waitingYou' : 'tsk.approval.closed')}
        </Link>
        {card.questions.map((question, index) => <RecordedQuestion key={index} card={card} question={question} index={index} />)}
        {card.next_step && <div>
          <span className="text-xs text-muted-foreground">{t('v1b3.inbox.nextStepLabel')}</span>
          <Markdown text={card.next_step} projectId={card.project_id ?? undefined} />
        </div>}
      </section>)}
    </div>
  </details>;
}
