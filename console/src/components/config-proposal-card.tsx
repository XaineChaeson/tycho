import { stripMarkdownToPreview } from '@/lib/markdown-preview';
import { Markdown } from './markdown';
// Unified Config Proposal Diff Card (Before -> After structured diff) shared by
// Inbox (`InboxOperationDetail`) and Compute Dispatch Slots (`slots-tab.tsx`).
import { ArrowRight, Check, Clock, Globe, RotateCcw, ShieldCheck, SlidersHorizontal, X } from 'lucide-react';
import { formatTime, fullTime } from '@shared/time.ts';
import { useI18n, type MessageKey } from '@/lib/i18n';
import type { ConfigProposalRecord } from '@/lib/types';
import { cn } from '@/lib/utils';
import { humanizeDisplayPath, V1Button } from '@/v1/primitives';
import { useActionCardCopy } from './action-card-copy';
import { ActionCardShell, ActionStatusPill, SettledSummaryCard, type ActionPillTone } from './action-card-shell';
import { humanizeProposalSummary, parseProposalDiff, type ProposalDiffRow } from './config-proposal-diff';

const STATUS_KEY: Record<ConfigProposalRecord['status'], MessageKey> = {
  direct_applied: 'set.proposals.statusApplied',
  expired: 'set.proposals.statusExpired',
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
    case 'direct_applied':
    case 'applied':
    case 'auto_applied':
      return 'success';
    default:
      return 'neutral';
  }
}

function statusIconOf(status: ConfigProposalRecord['status'], isSystemExpired: boolean) {
  if (isSystemExpired) {
    return <Clock className="size-3 flex-none" aria-hidden="true" />;
  }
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
  compact = false,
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
  compact?: boolean;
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
  const isSystemExpired = proposal.status === 'expired' || proposal.status === 'rejected' && proposal.decided_by === 'system';
  const canRevert = Boolean(onRevert) && proposal.rollback_mode !== 'none' && (proposal.status === 'direct_applied' || proposal.status === 'applied' || proposal.status === 'auto_applied');
  const title = humanizeProposalSummary(proposal.summary);
  const reason = humanizeDisplayPath(proposal.reason);
  const scopeName = proposal.scope === 'global'
    ? t('set.proposals.scopeGlobal')
    : humanizeDisplayPath(proposal.project_name || copy('wave2e.card.scopeAgentFallback'));
  const scopeNote = (() => {
    const isGlobal = proposal.scope === 'global';
    if (isPending && proposal.rollback_mode === 'none') {
      return isGlobal ? copy('globalPendingNoUndo') : copy('agentPendingNoUndo', {name:scopeName});
    }
    if (isPending) {
      return isGlobal ? copy('wave2e.card.scopeGlobalNote') : copy('wave2e.card.scopeAgentNote', { name: scopeName });
    }
    if (canRevert) {
      return isGlobal ? copy('wave2e.card.scopeGlobalAppliedRevertNote') : copy('wave2e.card.scopeAgentAppliedRevertNote', { name: scopeName });
    }
    if (proposal.status === 'direct_applied' || proposal.status === 'applied' || proposal.status === 'auto_applied') {
      return isGlobal ? copy('wave2e.card.scopeGlobalAppliedNote') : copy('wave2e.card.scopeAgentAppliedNote', { name: scopeName });
    }
    if (proposal.status === 'reverted') {
      return isGlobal ? copy('wave2e.card.scopeGlobalRevertedNote') : copy('wave2e.card.scopeAgentRevertedNote', { name: scopeName });
    }
    if (isSystemExpired) {
      return isGlobal ? copy('wave2e.card.scopeGlobalExpiredNote') : copy('wave2e.card.scopeAgentExpiredNote', { name: scopeName });
    }
    return isGlobal ? copy('wave2e.card.scopeGlobalRejectedNote') : copy('wave2e.card.scopeAgentRejectedNote', { name: scopeName });
  })();
  const effectiveDecisionNote = isSystemExpired
    ? copy('wave2e.card.proposalExpiredNote')
    : proposal.decision_note
      ? humanizeDisplayPath(proposal.decision_note)
      : null;
  const timestamp = proposal.reverted_at ?? proposal.decided_at ?? proposal.created_at;
  const rows = parseProposalDiff(proposal);
  const statusLabel = proposal.status === 'direct_applied' ? copy('directApplied') : isSystemExpired ? t('set.proposals.statusExpired') : t(STATUS_KEY[proposal.status]);
  const effectiveState = isSystemExpired ? 'expired' : proposal.status;
  const statusPill = (
    <ActionStatusPill tone={statusToneOf(proposal.status)} icon={statusIconOf(proposal.status, isSystemExpired)}>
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
      {proposal.risk_level && <ActionStatusPill tone={proposal.risk_level === 'L2' ? 'waiting' : 'neutral'}>{proposal.risk_level}{proposal.risk_level === 'L2' && ' · ' + copy('highRisk')}</ActionStatusPill>}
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
        <Markdown text={reason} className="text-[13px] leading-relaxed text-[var(--fg-secondary)]"/>
      ) : null}
      <ProposalDiffTable rows={rows} />
      {effectiveDecisionNote ? (
        <p className="text-xs text-[var(--fg-tertiary)]">
          {effectiveDecisionNote}
        </p>
      ) : null}
      <div className="flex items-start gap-1.5 text-xs text-[var(--fg-tertiary)]">
        <ShieldCheck className="mt-0.5 size-3.5 flex-none text-[var(--fg-faint)]" aria-hidden="true" />
        <span>{scopeNote}</span>
      </div>
      {error ? (
        <p role="alert" className="action-card-error">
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
        dataState={effectiveState}
        statusPill={statusPill}
        title={title}
        meta={meta}
        summary={stripMarkdownToPreview(proposal.diff?.length ? reason : excerpt)}
        className={cn(compact && 'chat-receipt', className)}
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
  ) : canRevert ? <footer className="action-card-footer"><V1Button disabled={busy} onClick={onRevert}>{t('set.proposals.revert')}</V1Button></footer> : undefined;

  return (
    <ActionCardShell
      variant={variant}
      emphasis={isPending ? 'active' : 'settled'}
      dataSlot="config-proposal-card"
      dataState={effectiveState}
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
