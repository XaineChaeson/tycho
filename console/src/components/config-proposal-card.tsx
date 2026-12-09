// Unified Config Proposal Diff Card (Before -> After structured diff) shared by
// Inbox (`InboxOperationDetail`) and Compute Dispatch Slots (`slots-tab.tsx`).
import { ArrowRight, Check, Globe, RotateCcw, ShieldCheck, SlidersHorizontal, X } from 'lucide-react';
import { formatTime, fullTime } from '@shared/time.ts';
import { useI18n, type MessageKey } from '@/lib/i18n';
import type { ConfigProposalRecord } from '@/lib/types';
import { cn } from '@/lib/utils';
import { humanizeDisplayPath, V1Button } from '@/v1/primitives';
import { useActionCardCopy } from './action-card-copy';
import { ActionCardShell, ActionStatusPill, SettledSummaryCard, type ActionPillTone } from './action-card-shell';
import { humanizeProposalSummary, parseProposalDiff, type ProposalDiffRow } from './config-proposal-diff';

const STATUS_KEY: Record<ConfigProposalRecord['status'], MessageKey> = {
  pending: 'set.proposals.statusPending',
  applied: 'set.proposals.statusApplied',
  auto_applied: 'set.proposals.statusAutoApplied',
  rejected: 'set.proposals.statusRejected',
  reverted: 'set.proposals.statusReverted',
};

function statusToneOf(status: ConfigProposalRecord['status']): ActionPillTone {
  switch (status) {
    case 'pending':
      return 'accent';
    case 'applied':
    case 'auto_applied':
      return 'success';
    default:
      return 'neutral';
  }
}

function statusIconOf(status: ConfigProposalRecord['status']) {
  if (status === 'applied' || status === 'auto_applied') {
    return <Check className="size-3 flex-none" aria-hidden="true" />;
  }
  if (status === 'rejected') {
    return <X className="size-3 flex-none" aria-hidden="true" />;
  }
  if (status === 'reverted') {
    return <RotateCcw className="size-3 flex-none" aria-hidden="true" />;
  }
  return undefined;
}

function formatDiffChipText(value: string, labelKey: ProposalDiffRow['labelKey'], copy: ReturnType<typeof useActionCardCopy>): string {
  if (!value) return copy('wave2e.card.diffEmpty');
  if (labelKey === 'wave2e.card.diffRouterTier') {
    if (value === 'light') return copy('wave2e.card.tierLight');
    if (value === 'standard') return copy('wave2e.card.tierStandard');
  }
  return value;
}

export function ProposalDiffTable({
  rows,
}: {
  rows: readonly ProposalDiffRow[];
}) {
  const copy = useActionCardCopy();
  return (
    <div data-slot="proposal-diff-table" className="proposal-diff-table">
      <div className="proposal-diff-head" aria-hidden="true">
        <span>{copy('wave2e.card.diffHeaderField')}</span>
        <span>
          {copy('wave2e.card.diffHeaderBefore')} → {copy('wave2e.card.diffHeaderAfter')}
        </span>
      </div>
      {rows.map((row) => {
        const label = row.label ?? (row.labelKey ? copy(row.labelKey) : copy('wave2e.card.diffFallbackField'));
        const beforeText = formatDiffChipText(row.before, row.labelKey, copy);
        const afterText = formatDiffChipText(row.after, row.labelKey, copy);
        return (
          <div key={row.id} data-slot="proposal-diff-row" data-changed={row.changed ? 'true' : 'false'} className="proposal-diff-row">
            <span className="proposal-diff-label">{label}</span>
            <div className="proposal-diff-values">
              {row.changed ? (
                <>
                  <span className={cn(row.before ? 'proposal-chip-before' : 'proposal-chip-neutral', row.mono && 'proposal-chip-mono')}>
                    {beforeText}
                  </span>
                  <ArrowRight className="size-3.5 flex-none text-[var(--fg-faint)]" aria-hidden="true" />
                  <span className={cn(row.after ? 'proposal-chip-after' : 'proposal-chip-neutral', row.mono && 'proposal-chip-mono')}>
                    {afterText}
                  </span>
                </>
              ) : (
                <span className={cn('proposal-chip-neutral', row.mono && 'proposal-chip-mono')}>
                  {afterText}
                </span>
              )}
            </div>
          </div>
        );
      })}
    </div>
  );
}

export function ConfigProposalCard({
  proposal,
  variant = 'card',
  historical = false,
  busy = false,
  error = null,
  onApprove,
  onReject,
  onRevert,
  className,
}: {
  proposal: ConfigProposalRecord;
  variant?: 'card' | 'inspector';
  historical?: boolean;
  busy?: boolean;
  error?: string | null;
  onApprove?: () => void;
  onReject?: () => void;
  onRevert?: () => void;
  className?: string;
}) {
  const { t } = useI18n();
  const copy = useActionCardCopy();

  const isPending = !historical && proposal.status === 'pending';
  const canRevert = Boolean(onRevert) && (proposal.status === 'applied' || proposal.status === 'auto_applied');
  const title = humanizeProposalSummary(proposal.summary);
  const reason = humanizeDisplayPath(proposal.reason);
  const scopeName = proposal.scope === 'global'
    ? t('set.proposals.scopeGlobal')
    : humanizeDisplayPath(proposal.project_name || copy('wave2e.card.scopeAgentFallback'));
  const scopeNote = proposal.scope === 'global'
    ? copy('wave2e.card.scopeGlobalNote')
    : copy('wave2e.card.scopeAgentNote', { name: scopeName });
  const timestamp = proposal.decided_at ?? proposal.created_at;
  const rows = parseProposalDiff(proposal);
  const statusLabel = t(STATUS_KEY[proposal.status]);
  const statusPill = (
    <ActionStatusPill tone={statusToneOf(proposal.status)} icon={statusIconOf(proposal.status)}>
      {statusLabel}
    </ActionStatusPill>
  );

  const meta = (
    <>
      <span className="inline-flex items-center gap-1">
        {proposal.scope === 'global'
          ? <Globe className="size-3 flex-none" aria-hidden="true" />
          : <SlidersHorizontal className="size-3 flex-none" aria-hidden="true" />}
        <span>{scopeName}</span>
      </span>
      {timestamp ? (
        <time dateTime={timestamp} title={fullTime(timestamp)} className="font-mono text-[11px] tabular-nums">
          {formatTime(timestamp)}
        </time>
      ) : null}
    </>
  );

  const diffBody = (
    <>
      {reason ? (
        <p className="text-[13px] leading-[1.6] text-[var(--fg-secondary)] text-pretty">
          {reason}
        </p>
      ) : null}
      <ProposalDiffTable rows={rows} />
      {proposal.decision_note ? (
        <p className="text-xs text-[var(--fg-tertiary)]">
          {humanizeDisplayPath(proposal.decision_note)}
        </p>
      ) : null}
      <div className="flex items-start gap-1.5 text-xs text-[var(--fg-tertiary)]">
        <ShieldCheck className="mt-0.5 size-3.5 flex-none text-[var(--fg-faint)]" aria-hidden="true" />
        <span>{scopeNote}</span>
      </div>
      {error ? (
        <p role="alert" className="rounded-[var(--radius-v1-sm)] bg-[var(--state-failed-soft)] px-3 py-2 text-xs text-[var(--state-failed)] wrap-anywhere">
          {error}
        </p>
      ) : null}
    </>
  );

  // Settled proposals in card lists collapse into a crisp read-only summary card.
  if (!isPending && variant === 'card') {
    const compactBefore = humanizeDisplayPath(proposal.before_text);
    const compactAfter = humanizeDisplayPath(proposal.after_text);
    const excerpt = compactBefore || compactAfter
      ? `${compactBefore || copy('wave2e.card.diffEmpty')} → ${compactAfter || copy('wave2e.card.diffEmpty')}`
      : reason;
    return (
      <SettledSummaryCard
        ariaLabel={title}
        dataSlot="config-proposal-card"
        dataState={proposal.status}
        statusPill={statusPill}
        title={title}
        meta={meta}
        summary={excerpt}
        className={className}
      >
        {diffBody}
        {canRevert ? (
          <div className="flex flex-wrap items-center justify-end gap-2 border-t border-[var(--border-subtle)] pt-3">
            <V1Button size="sm" variant="secondary" disabled={busy} onClick={onRevert}>
              <RotateCcw className="size-3.5" aria-hidden="true" />
              <span>{t('set.proposals.revert')}</span>
            </V1Button>
          </div>
        ) : null}
      </SettledSummaryCard>
    );
  }

  const footer = isPending && (onApprove || onReject) ? (
    variant === 'inspector' ? (
      <footer data-slot="inspector-actions" className="inbox-sticky-actions">
        {onApprove ? (
          <V1Button size="sm" variant="primary" disabled={busy} onClick={onApprove}>
            <Check className="size-3.5" aria-hidden="true" />
            <span>{t('set.proposals.approve')}</span>
          </V1Button>
        ) : null}
        {onReject ? (
          <V1Button size="sm" variant="secondary" disabled={busy} onClick={onReject}>
            {t('mach.join.reject')}
          </V1Button>
        ) : null}
      </footer>
    ) : (
      <footer className="action-card-footer">
        <div className="action-card-footer-group">
          {onReject ? (
            <V1Button size="sm" variant="ghost" disabled={busy} onClick={onReject}>
              {t('set.proposals.reject')}
            </V1Button>
          ) : null}
        </div>
        <div className="action-card-footer-group action-card-footer-primary">
          {onApprove ? (
            <V1Button size="sm" variant="primary" disabled={busy} onClick={onApprove}>
              <Check className="size-3.5" aria-hidden="true" />
              <span>{t('set.proposals.approve')}</span>
            </V1Button>
          ) : null}
        </div>
      </footer>
    )
  ) : undefined;

  return (
    <ActionCardShell
      variant={variant}
      emphasis={isPending ? 'active' : 'settled'}
      dataSlot="config-proposal-card"
      dataState={proposal.status}
      ariaLabel={variant === 'card' ? title : undefined}
      statusPill={statusPill}
      title={variant === 'inspector'
        ? <h2 className="text-base leading-snug font-semibold tracking-[-0.015em] text-[var(--fg-primary)] text-balance">{title}</h2>
        : title}
      meta={meta}
      footer={footer}
      className={className}
    >
      {diffBody}
    </ActionCardShell>
  );
}
