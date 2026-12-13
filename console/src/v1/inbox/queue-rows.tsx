import { memo } from 'react';
import { CheckCheck, CircleHelp, ClipboardCheck, MailWarning, UserRoundCheck, Sparkles } from 'lucide-react';
import { formatTime, fullTime } from '@shared/time.ts';
import { decisionAttribution, isTaskReviewHeld } from '@shared/task-semantics.ts';
import { useI18n } from '@/lib/i18n';
import { answerDisplayText } from '@/components/decision-reading';
import type { Project } from '@/lib/types';
import { humanizeDisplayPath } from '../primitives.tsx';
import { attributionBadgeOf, formatCountdownLabel, isUncertainDelivery, parseOutboxPayload, selectionParamKey, type InboxSelection } from './inbox-model.ts';
import { operationTitle } from './operation-detail.tsx';

export type Track = 'pending' | 'ai' | 'history' | 'unassigned';
type Translate = (key: string, params?: Record<string, string | number>) => string;
export const rowKey = (item: InboxSelection) => selectionParamKey(item.kind, item.id);

export function filterKind(item: InboxSelection) {
  if (item.kind !== 'incident') return item.kind;
  return item.incident.kind === 'breaker' ? 'incident' : item.incident.kind;
}

export function rowSummary(item: InboxSelection, projects: ReadonlyMap<string, Project>, t: Translate) {
  let title = '', meta = '', body = '', date: string | undefined, project = '', lead = '';
  const kind = t('inbox.triage.' + item.kind);
  switch (item.kind) {
    case 'decision': {
      const c = item.card;
      title = c.task_title || c.questions[0]?.question || kind;
      project = c.project_id ?? '';
      lead = c.lead_id ?? 'root';
      date = c.decided_at ?? c.created_at;
      meta = c.lead_name ?? c.project_name ?? '';
      body = [...c.questions.map(q => q.question), ...(c.answers ?? []).map(answerDisplayText)].join(' ');
      if (c.state === 'answered') meta = [meta, attributionBadgeOf(decisionAttribution(c), t).label].filter(Boolean).join(' · ');
      if (c.state === 'open' && c.mode === 'default_timeout') meta = [meta, formatCountdownLabel(c.auto_proceed_at, Date.now(), t)].filter(Boolean).join(' · ');
      break;
    }
    case 'delivery':
      title = item.task.title; project = item.task.project_id ?? ''; date = item.task.updated_at;
      meta = isTaskReviewHeld(item.task) ? t('v1.dispatch.reviewBadge') : kind;
      break;
    case 'outbox': {
      const parsed = parseOutboxPayload(item.failure, kind);
      title = parsed.label; project = item.failure.project_id ?? '';
      body = item.failure.error ?? '';
      meta = [isUncertainDelivery(body) ? t('v1.inbox.outboxUnknownGuardBadge') : '', parsed.isBreakerAlert ? t('v1.inbox.outboxBreakerKind') : ''].filter(Boolean).join(' · ') || body;
      date = item.failure.first_failed_at ?? item.failure.created_at;
      break;
    }
    case 'action_card':
      title = item.card.title; project = item.card.project_id ?? ''; lead = item.card.lead_id ?? 'root';
      body = item.card.reason; date = item.card.completed_at ?? item.card.created_at; break;
    case 'proposal':
      title = operationTitle(item); project = item.proposal.project_id ?? ''; date = item.proposal.decided_at ?? item.proposal.created_at; body = item.proposal.reason; break;
    case 'join':
      title = operationTitle(item); meta = item.join.hostname; break;
    case 'incident':
      title = [t(item.incident.label), item.incident.title].filter(Boolean).join(' · ');
      meta = t('inbox.triage.' + item.incident.kind); body = item.incident.note ?? ''; project = item.incident.project_id ?? ''; date = item.incident.at; break;
    case 'device':
      title = item.device.device || kind; date = new Date(item.device.created_at).toISOString(); break;
    case 'unassigned':
      title = item.message.text; meta = item.message.channel ?? ''; date = item.message.created_at; break;
  }
  const name = projects.get(project)?.name;
  if (name && !meta.includes(name)) meta = [name, meta].filter(Boolean).join(' · ');
  return { title: humanizeDisplayPath(title), meta: humanizeDisplayPath(meta || kind), project, lead, date, body };
}

export function groupOf(item: InboxSelection, track: Track) {
  if (track !== 'pending') return track;
  if (item.kind === 'outbox' || item.kind === 'incident' || item.kind === 'delivery' && (item.task.state === 'held' || isTaskReviewHeld(item.task))) return 'outbox';
  return item.kind === 'delivery' ? 'delivery' : 'decisions';
}

export const groups = [
  ['decisions', 'approvals', CircleHelp], ['delivery', 'deliveries', ClipboardCheck], ['outbox', 'exceptions', MailWarning],
  ['ai', 'aiGroup', Sparkles], ['history', 'handled', CheckCheck], ['unassigned', 'unassigned', UserRoundCheck],
] as const;

const RowTime = memo(function RowTime({ date, label }: { date: string; label: string }) {
  const { locale } = useI18n();
  return <time className="shrink-0 tabular-nums text-[var(--fg-tertiary)]" dateTime={date} title={fullTime(date, locale)}>{label}</time>;
});

export function QueueRows({ rows, group, selected, checked, onChoose, onToggle, onGroup, projects, track }: {
  rows: InboxSelection[]; group: (typeof groups)[number]; selected: string | null; checked: ReadonlySet<string>;
  onChoose: (item: InboxSelection) => void; onToggle: (item: InboxSelection, shift: boolean) => void; onGroup: (items: InboxSelection[]) => void;
  projects: ReadonlyMap<string, Project>; track: Track;
}) {
  const { t } = useI18n();
  const [id, label, Icon] = group;
  const caption = t('inbox.triage.' + label);
  const count = rows.filter(item => checked.has(rowKey(item))).length;
  const selectable = track === 'ai' || track === 'pending';
  return <section data-inbox-group={id}>
    <header className="triage-group">
      {selectable && <label className="triage-check"><input type="checkbox" aria-label={t('inbox.triage.groupSelect', { group: caption })}
        checked={count === rows.length} ref={node => { if (node) node.indeterminate = count > 0 && count < rows.length; }}
        onChange={() => onGroup(rows)} /></label>}
      <Icon aria-hidden="true" className="size-3.5" /><h2>{caption}</h2><span className="ml-auto tabular-nums">{rows.length}</span>
    </header>
    {rows.map(item => {
      const key = rowKey(item);
      const info = rowSummary(item, projects, t);
      return <div key={key} className="triage-row" data-active={selected === key} data-checked={checked.has(key)}>
        {selectable && <label className="triage-check"><input type="checkbox" checked={checked.has(key)}
          aria-label={t('inbox.triage.select', { title: info.title })}
          onChange={event => onToggle(item, (event.nativeEvent as MouseEvent).shiftKey)} /></label>}
        <button type="button" data-row-key={key} data-task-open={item.kind === 'delivery' ? item.id : undefined}
          aria-pressed={selected === key} onClick={() => onChoose(item)} className="triage-open">
          <span className="truncate font-medium">{info.title}</span>
          <span className="flex w-full items-center gap-2 text-xs text-[var(--fg-secondary)]">
            <span className="min-w-0 flex-1 truncate">{info.meta}</span>
            {info.date && <RowTime date={info.date} label={formatTime(info.date)} />}
          </span>
        </button>
      </div>;
    })}
  </section>;
}
