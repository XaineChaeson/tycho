// Outbox failure detail inspector inside Global Inbox (`#/v1/inbox`).
// Supports confirm received, confirm all, retry (normal failure), and force-resend via native `<dialog>` (uncertain delivery).
import { useQueryClient } from '@tanstack/react-query';
import { AlertTriangle, ArrowUpRight, Check, RefreshCw, Send } from 'lucide-react';
import { useState } from 'react';
import { Link } from 'react-router';
import { formatTime, fullTime } from '@shared/time.ts';
import { messageOf, post } from '@/lib/api';
import { useI18n } from '@/lib/i18n';
import { invalidateDomains } from '@/lib/query-bus';
import type { OutboxFailure } from '@/lib/types';
import {
  humanizeDisplayPath,
  V1Badge,
  V1Button,
  V1ConfirmDialog,
} from '../primitives.tsx';
import { isUncertainDelivery, parseOutboxPayload } from './inbox-model.ts';

export function InboxOutboxDetail({
  failure,
  failures,
  historical = false,
  onConfirmGroup,
}: {
  failure: OutboxFailure;
  historical?: boolean;
  onConfirmGroup: (items: readonly OutboxFailure[]) => void;
  failures: readonly OutboxFailure[];
}) {
  const { t } = useI18n();
  const client = useQueryClient();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [confirmResendOpen, setConfirmResendOpen] = useState(false);

  const uncertain = isUncertainDelivery(failure.error);
  const parsed = parseOutboxPayload(failure, t('v1b3.inbox.outboxFailedBadge'));

  async function refresh(): Promise<void> {
    await invalidateDomains(client, ['overview', 'state']);
  }

  async function runAction(url: string, body: object = {}): Promise<void> {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      await post(url, body);
      setConfirmResendOpen(false);
      await refresh();
    } catch (err) {
      setError(messageOf(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div data-slot="v1-inbox-outbox-detail" className="wide-reading inbox-detail-body flex flex-col gap-6">
      <header className="flex flex-col gap-2.5 border-b border-[var(--border-subtle)] pb-5">
        <div className="flex flex-wrap items-center gap-2 text-xs">
          <V1Badge tone={historical ? 'neutral' : uncertain ? 'waiting' : 'failed'}>
            {historical ? t('inbox.triage.readOnly') : uncertain ? t('v1b3.inbox.outboxUncertainBadge') : t('v1b3.inbox.outboxFailedBadge')}
          </V1Badge>
          {uncertain && !historical ? (
            <V1Badge tone="waiting">{t('v1.inbox.outboxUnknownGuardBadge')}</V1Badge>
          ) : null}
          {parsed.isBreakerAlert ? (
            <V1Badge tone="failed">{t('v1.inbox.outboxBreakerKind')}</V1Badge>
          ) : null}
          <time
            dateTime={failure.first_failed_at ?? failure.created_at}
            title={fullTime(failure.first_failed_at ?? failure.created_at)}
            className="ml-auto font-mono text-[11px] text-[var(--fg-tertiary)] tabular-nums"
          >
            {formatTime(failure.first_failed_at ?? failure.created_at)}
          </time>
        </div>

        <h2 className="text-base leading-snug font-semibold tracking-[-0.015em] text-[var(--fg-primary)] text-balance">
          {parsed.label}
        </h2>

        {parsed.taskId ? (
          <Link
            to={`/dispatch?task=${encodeURIComponent(parsed.taskId)}`}
            className="inline-flex w-fit items-center gap-1 text-xs text-[var(--fg-secondary)] no-underline hover:text-[var(--fg-primary)]"
          >
            <span>{t('v1b3.inbox.openTaskLink')}</span>
            <ArrowUpRight className="size-3" aria-hidden="true" />
          </Link>
        ) : null}
      </header>

      {uncertain ? (
        <div
          role="status"
          data-slot="v1-outbox-unknown-guard"
          className="flex items-start gap-2 rounded-[var(--radius-v1-sm)] border border-[var(--waiting-border)] bg-[var(--state-waiting-soft)] px-3 py-2.5 text-xs text-[var(--state-waiting)]"
        >
          <AlertTriangle className="mt-0.5 size-3.5 flex-none" aria-hidden="true" />
          <div className="flex min-w-0 flex-1 flex-col gap-1">
            <span className="font-medium">{t('v1b3.inbox.outboxUncertainHint')}</span>
            <span className="text-[11.5px] opacity-90">{t('v1.inbox.outboxUnknownProtection')}</span>
          </div>
        </div>
      ) : null}

      {error ? (
        <p role="alert" className="rounded-[var(--radius-v1-sm)] bg-[var(--state-failed-soft)] px-3 py-2 text-xs text-[var(--state-failed)] wrap-anywhere">
          {error}
        </p>
      ) : null}

      <dl className="grid grid-cols-1 gap-3 border-b border-[var(--border-subtle)] pb-5 text-xs sm:grid-cols-[120px_1fr]">
        <dt className="text-[var(--fg-tertiary)]">{t('v1b3.inbox.outboxTargetLabel')}</dt>
        <dd className="text-[var(--fg-primary)] wrap-anywhere">{parsed.label}</dd>

        {parsed.channel ? (
          <>
            <dt className="text-[var(--fg-tertiary)]">{t('v1.inbox.outboxChannelLabel')}</dt>
            <dd className="font-mono text-[var(--fg-secondary)]">{parsed.channel}</dd>
          </>
        ) : null}

        {parsed.deliveryTier ? (
          <>
            <dt className="text-[var(--fg-tertiary)]">{t('v1.inbox.outboxTierLabel')}</dt>
            <dd className="text-[var(--fg-secondary)]">
              {parsed.deliveryTier === 'interrupt' ? t('v1.inbox.outboxTierInterrupt') : t('v1.inbox.outboxTierDigest')}
            </dd>
          </>
        ) : null}

        {parsed.tries !== null ? (
          <>
            <dt className="text-[var(--fg-tertiary)]">{t('v1.inbox.outboxTriesLabel')}</dt>
            <dd className="font-mono text-[var(--fg-secondary)] tabular-nums">{parsed.tries}</dd>
          </>
        ) : null}

        <dt className="text-[var(--fg-tertiary)]">{t('v1b3.inbox.outboxTimeLabel')}</dt>
        <dd className="font-mono text-[var(--fg-secondary)] tabular-nums">
          {fullTime(failure.first_failed_at ?? failure.created_at)}
        </dd>

        <dt className="text-[var(--fg-tertiary)]">{t('v1b3.inbox.outboxErrorLabel')}</dt>
        <dd className="rounded-[var(--radius-v1-xs)] bg-[var(--surface-subtle)] px-2.5 py-2 font-mono text-[11.5px] text-[var(--state-failed)] wrap-anywhere">
          {humanizeDisplayPath(failure.error ?? '—')}
        </dd>
      </dl>

      {!historical && <footer data-slot="inspector-actions" className="inbox-sticky-actions">
        <V1Button
          variant="primary"
          size="sm"
          disabled={busy}
          onClick={() => void runAction(`/api/outbox/${encodeURIComponent(failure.id)}/confirm`)}
        >
          <Check className="size-3.5" aria-hidden="true" />
          <span>{t('v1b3.inbox.outboxConfirmBtn')}</span>
        </V1Button>

        {uncertain ? (
          <V1Button
            variant="secondary"
            size="sm"
            disabled={busy}
            onClick={() => setConfirmResendOpen(true)}
          >
            <Send className="size-3.5" aria-hidden="true" />
            <span>{t('v1b3.inbox.outboxForceResendBtn')}</span>
          </V1Button>
        ) : (
          <V1Button
            variant="secondary"
            size="sm"
            disabled={busy}
            onClick={() => void runAction(`/api/outbox/${encodeURIComponent(failure.id)}/retry`)}
          >
            <RefreshCw className="size-3.5" aria-hidden="true" />
            <span>{t('v1b3.inbox.outboxRetryBtn')}</span>
          </V1Button>
        )}

        {failures.length > 1 ? (
          <V1Button
            variant="ghost"
            size="sm"
            disabled={busy}
            onClick={() => onConfirmGroup(failures)}
          >
            {t('v1b3.inbox.outboxConfirmAllBtn', { count: failures.length })}
          </V1Button>
        ) : null}
      </footer>}

      <V1ConfirmDialog
        open={confirmResendOpen}
        title={t('v1b3.inbox.outboxForceResendTitle')}
        description={t('v1b3.inbox.outboxForceResendDesc')}
        confirmLabel={t('v1b3.inbox.outboxForceResendConfirm')}
        destructive
        busy={busy}
        onConfirm={() => runAction(`/api/outbox/${encodeURIComponent(failure.id)}/force-resend`)}
        onClose={() => setConfirmResendOpen(false)}
      />


    </div>
  );
}

export function ConfirmOutboxGroup({ items, onClose, onSuccess }: {
  items: readonly OutboxFailure[]; onClose: () => void; onSuccess: () => void;
}) {
  const { t } = useI18n();
  const client = useQueryClient();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  async function confirm() {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      await post('/api/outbox/confirm-all', {ids: items.map(item => item.id)});
      await invalidateDomains(client, ['overview', 'state']);
      onSuccess();
    } catch (err) { setError(messageOf(err)); }
    finally { setBusy(false); }
  }
  return (
      <V1ConfirmDialog
        open
        title={t('v1b3.inbox.outboxConfirmAllTitle', { count: items.length })}
        description={t('v1b3.inbox.outboxConfirmAllDesc')}
        confirmLabel={t('v1b3.inbox.outboxConfirmAllConfirm')}
        busy={busy}
        error={error}
        onConfirm={confirm}
        onClose={onClose}
      >
        <ul className="max-h-52 overflow-auto text-sm">
          {items.map(item => <li key={item.id}>{parseOutboxPayload(item, t('v1b3.inbox.outboxFailedBadge')).label}</li>)}
        </ul>
      </V1ConfirmDialog>
  );
}
