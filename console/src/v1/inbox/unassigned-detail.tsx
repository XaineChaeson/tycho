// Unassigned inbound message detail inspector inside Global Inbox (`#/v1/inbox`).
// Preserves the user's selected Agent across assignment failures so retries never lose context.
import { useQueryClient } from '@tanstack/react-query';
import { CornerDownRight, Inbox } from 'lucide-react';
import { useState } from 'react';
import { formatTime, fullTime } from '@shared/time.ts';
import { messageOf, post } from '@/lib/api';
import { useI18n } from '@/lib/i18n';
import { invalidateDomains } from '@/lib/query-bus';
import type { Message, Project } from '@/lib/types';
import {
  humanizeDisplayPath,
  V1Badge,
  V1ConfirmDialog,
  V1Button,
  V1SectionLabel,
} from '../primitives.tsx';

export function InboxUnassignedDetail({
  message,
  allUnassigned,
  agents,
  chosenByMsg,
  onChooseForMsg,
  bulkAgentId,
  onChooseBulk,
}: {
  message: Message;
  allUnassigned: readonly Message[];
  agents: readonly Project[];
  chosenByMsg: Readonly<Record<string, string>>;
  onChooseForMsg: (msgId: string, agentId: string) => void;
  bulkAgentId: string;
  onChooseBulk: (agentId: string) => void;
}) {
  const { t } = useI18n();
  const client = useQueryClient();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const [review, setReview] = useState<{ messages: readonly Message[]; target: Project } | null>(null);
  const selectedAgentId = agents.find(agent => agent.id === chosenByMsg[message.id])?.id ?? '';
  const bulkTarget = agents.find(agent => agent.id === bulkAgentId);

  const visibleIds = new Set(allUnassigned.map(item => item.id));
  const reviewIsCurrent = review && bulkTarget?.id === review.target.id && review.messages.every(item => visibleIds.has(item.id));
  const bulkLabel = t('know.inbox.assignVisible', { count: allUnassigned.length, name: bulkTarget?.name ?? t('v1b3.inbox.unassignedSelectPlaceholder') });

  async function assignIds(ids: string[], agentId: string): Promise<void> {
    if (!agentId || ids.length === 0 || busy) return;
    setBusy(true);
    setError(null);
    try {
      await post('/api/messages/assign', { ids, project_id: agentId });
      setReview(null);
      await invalidateDomains(client, ['overview', 'projects', 'tasks'], { projectId: agentId });
    } catch (err) {
      // Intentionally preserve `chosenByMsg` and `bulkAgentId` on error so selection is never lost.
      setError(messageOf(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div data-slot="v1-inbox-unassigned-detail" className="wide-reading inbox-detail-body flex flex-col gap-6">
      <header className="flex flex-col gap-2.5 border-b border-[var(--border-subtle)] pb-5">
        <div className="flex flex-wrap items-center gap-2 text-xs">
          <V1Badge tone="waiting">
            <Inbox className="size-3" aria-hidden="true" />
            <span>{t('v1b3.inbox.unassignedTitle')}</span>
          </V1Badge>
          {message.channel ? (
            <span className="font-mono text-[11px] text-[var(--fg-tertiary)]">
              {message.channel}
            </span>
          ) : null}
          {message.created_at ? (
            <time
              dateTime={message.created_at}
              title={fullTime(message.created_at)}
              className="ml-auto font-mono text-[11px] text-[var(--fg-tertiary)] tabular-nums"
            >
              {formatTime(message.created_at)}
            </time>
          ) : null}
        </div>

        <h2 className="text-base leading-snug font-semibold tracking-[-0.015em] text-[var(--fg-primary)]">
          {t('v1b3.inbox.unassignedTitle')}
        </h2>
        <p className="text-xs leading-5 text-[var(--fg-secondary)]">
          {t('v1b3.inbox.unassignedHint')}
        </p>
      </header>

      {error ? (
        <p role="alert" className="rounded-[var(--radius-v1-sm)] bg-[var(--state-failed-soft)] px-3 py-2 text-xs text-[var(--state-failed)] wrap-anywhere">
          {error}
        </p>
      ) : null}

      <section className="flex flex-col gap-2">
        <div className="flex flex-wrap items-center gap-4 text-[11px] text-[var(--fg-tertiary)]">
          {message.channel ? (
            <span>{t('v1b3.inbox.unassignedChannel')}: {message.channel}</span>
          ) : null}
          {message.external_id ? (
            <span className="font-mono">{t('v1b3.inbox.unassignedSender')}: {humanizeDisplayPath(message.external_id)}</span>
          ) : null}
        </div>
        <div className="rounded-[var(--radius-v1-md)] border border-[var(--border-subtle)] bg-[var(--surface-subtle)] px-4 py-3 text-[13px] leading-relaxed text-[var(--fg-primary)] whitespace-pre-wrap wrap-anywhere">
          {humanizeDisplayPath(message.text)}
        </div>
      </section>

      {/* Single message assignment */}
      <section className="flex flex-col gap-2.5 border-t border-[var(--border-subtle)] pt-5">
        <label htmlFor={`unassigned-agent-${message.id}`} className="text-xs font-medium text-[var(--fg-primary)]">
          {t('v1b3.inbox.unassignedSelectLabel')}
        </label>
        <div className="flex flex-wrap items-center gap-2">
          <select
            id={`unassigned-agent-${message.id}`}
            aria-label={t('v1b3.inbox.unassignedSelectLabel')}
            value={selectedAgentId}
            disabled={busy}
            onChange={(event) => onChooseForMsg(message.id, event.target.value)}
            className="h-8 min-w-0 max-w-full flex-[1_1_200px] rounded-[var(--radius-v1-sm)] border border-[var(--border-input)] bg-[var(--surface-subtle)] px-2.5 text-xs text-[var(--fg-primary)]"
          >
            <option value="">{t('v1b3.inbox.unassignedSelectPlaceholder')}</option>
            {agents.map((agent) => (
              <option key={agent.id} value={agent.id}>{agent.name}</option>
            ))}
          </select>
          <V1Button
            variant="primary"
            size="sm"
            disabled={busy || !selectedAgentId}
            onClick={() => void assignIds([message.id], selectedAgentId)}
          >
            <CornerDownRight className="size-3.5" aria-hidden="true" />
            <span>{busy ? t('common.sending') : t('v1b3.inbox.unassignedAssignBtn')}</span>
          </V1Button>
        </div>
      </section>

      {/* Bulk assignment when multiple unassigned messages exist */}
      {allUnassigned.length > 1 ? (
        <section className="flex flex-col gap-2 border-t border-[var(--border-subtle)] pt-4">
          <V1SectionLabel>{t('v1b3.inbox.unassignedBulkLabel', { count: allUnassigned.length })}</V1SectionLabel>
          <div className="flex flex-wrap items-center gap-2">
            <select
              aria-label={t('know.inbox.bulkTarget')}
              value={bulkTarget?.id ?? ''}
              disabled={busy}
              onChange={(event) => onChooseBulk(event.target.value)}
              className="h-8 min-w-0 max-w-full flex-[1_1_200px] rounded-[var(--radius-v1-sm)] border border-[var(--border-input)] bg-[var(--surface-subtle)] px-2.5 text-xs text-[var(--fg-primary)]"
            >
              <option value="">{t('v1b3.inbox.unassignedSelectPlaceholder')}</option>
              {agents.map((agent) => (
                <option key={agent.id} value={agent.id}>{agent.name}</option>
              ))}
            </select>
            <V1Button
              variant="secondary"
              size="sm"
              disabled={busy || !bulkTarget}
              onClick={() => { if (bulkTarget) setReview({ messages: allUnassigned, target: bulkTarget }); }}
            >
              {bulkLabel}
            </V1Button>
          </div>
        </section>
      ) : null}
      <V1ConfirmDialog open={Boolean(review && reviewIsCurrent)} title={t('v1b3.inbox.unassignedBulkBtn')}
        description={t('know.inbox.reviewVisible')} busy={busy} error={error}
        confirmLabel={t('know.inbox.assignVisible', { count: review?.messages.length ?? 0, name: review?.target.name ?? '' })}
        onClose={() => setReview(null)}
        onConfirm={() => { if (review && reviewIsCurrent) return assignIds(review.messages.map(item => item.id), review.target.id); }}>
        <ul className="max-h-52 overflow-auto text-xs">
          {review?.messages.map(item => <li className="py-1 wrap-anywhere" key={item.id}>{humanizeDisplayPath(item.text)}</li>)}
        </ul>
      </V1ConfirmDialog>
    </div>
  );
}
