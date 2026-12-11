// Inspector detail for Config Proposals and Machine Join admissions inside Global Inbox (`#/inbox`).
// Reuses the unified Wave 2E ConfigProposalCard & ActionCardShell for visual parity with Chat & Compute.
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Check, Server, ShieldAlert } from 'lucide-react';
import { useActionCardCopy } from '@/components/action-card-copy';
import { ActionCardShell, ActionStatusPill } from '@/components/action-card-shell';
import { ConfigProposalCard } from '@/components/config-proposal-card';
import { humanizeProposalSummary } from '@/components/config-proposal-diff';
import { post } from '@/lib/api';
import { useI18n } from '@/lib/i18n';
import { accountsQuery, configProposalsQuery, stateQuery } from '@/lib/queries';
import { invalidateDomains } from '@/lib/query-bus';
import { humanizeDisplayPath, V1Button } from '../primitives.tsx';
import type { OperationSelection } from './inbox-model.ts';

export function operationTitle(item: OperationSelection) {
  return item.kind === 'join'
    ? humanizeDisplayPath(item.join.name || item.join.hostname)
    : humanizeProposalSummary(item.proposal.summary);
}

export function InboxOperationDetail({
  item,
  onDecided,
  historical = false,
}: {
  item: OperationSelection;
  historical?: boolean;
  onDecided: () => void;
}) {
  const { t } = useI18n();
  const copy = useActionCardCopy();
  const client = useQueryClient();
  const join = item.kind === 'join';
  const state = useQuery({ ...stateQuery, enabled: join });
  const machines = useQuery({ ...accountsQuery, enabled: join });
  const restore = state.data?.restore;
  const recoveryLocked = join && (state.data?.dispatch.recovering || restore?.held_tasks.length
    || restore?.orphan_runs.some((r) => r.runs === null) || machines.data?.machines.some((m) => m.node?.reported_unknown));
  const recoveryReadError = join && (state.error || machines.error);

  const decision = useMutation({
    mutationFn: (action: 'approve' | 'reject' | 'revert') => (join
      ? post('/api/admissions/' + action, { kind: 'machine', code: item.id })
      : post('/api/config-proposals/' + encodeURIComponent(item.id) + '/' + action, {})),
    onSuccess: () => {
      if (join) void invalidateDomains(client, ['machines', 'state', 'overview']);
      else {
        void client.invalidateQueries({ queryKey: configProposalsQuery.queryKey });
        void invalidateDomains(client, ['accounts', 'settings']);
      }
    },
  });

  if (item.kind === 'proposal') {
    return (
      <ConfigProposalCard
        variant="inspector"
        proposal={item.proposal}
        historical={historical}
        busy={decision.isPending}
        error={decision.error?.message ?? null}
        onRevert={() => decision.mutate('revert')}
        onApprove={() => decision.mutate('approve', { onSuccess: onDecided })}
        onReject={() => decision.mutate('reject', { onSuccess: onDecided })}
      />
    );
  }

  const title = operationTitle(item);
  const joinDisabled = decision.isPending || Boolean(recoveryLocked) || !state.isSuccess || !machines.isSuccess;

  return (
    <ActionCardShell
      variant="inspector"
      dataSlot="v1-inbox-join-detail"
      statusPill={
        <ActionStatusPill tone="accent" icon={<Server className="size-3 flex-none" aria-hidden="true" />}>
          {t('w3.join')}
        </ActionStatusPill>
      }
      title={
        <h2 className="text-[16px] leading-snug font-semibold tracking-[-0.015em] text-[var(--fg-primary)] text-balance">
          {title}
        </h2>
      }
      footer={!historical ? (
        <footer data-slot="inspector-actions" className="inbox-sticky-actions">
          <V1Button
            size="sm"
            variant="primary"
            disabled={joinDisabled}
            onClick={() => decision.mutate('approve', { onSuccess: onDecided })}
          >
            <Check className="size-3.5" aria-hidden="true" />
            <span>{t('v1b3.compute.joinsApprove')}</span>
          </V1Button>
          <V1Button
            size="sm"
            variant="secondary"
            disabled={joinDisabled}
            onClick={() => decision.mutate('reject', { onSuccess: onDecided })}
          >
            {t('mach.join.reject')}
          </V1Button>
        </footer>
      ) : undefined}
    >
      <div className="proposal-diff-table">
        <div className="proposal-diff-row">
          <span className="proposal-diff-label">{copy('wave2e.card.joinHost')}</span>
          <span className="font-mono text-xs text-[var(--fg-primary)]">{humanizeDisplayPath(item.join.hostname)}</span>
        </div>
        <div className="proposal-diff-row">
          <span className="proposal-diff-label">{copy('wave2e.card.joinPlatform')}</span>
          <span className="font-mono text-xs text-[var(--fg-secondary)]">{item.join.platform}</span>
        </div>
        <div className="proposal-diff-row">
          <span className="proposal-diff-label">{copy('wave2e.card.joinCode')}</span>
          <code className="proposal-chip-neutral proposal-chip-mono">{item.join.code}</code>
        </div>
      </div>

      <p className="text-xs leading-5 text-[var(--fg-tertiary)]">
        {copy('wave2e.card.joinRiskNote')}
      </p>

      {decision.error ? (
        <p role="alert" className="rounded-[var(--radius-v1-sm)] bg-[var(--state-failed-soft)] px-3 py-2 text-xs text-[var(--state-failed)]">
          {decision.error.message}
        </p>
      ) : null}
      {recoveryReadError ? (
        <p role="alert" className="rounded-[var(--radius-v1-sm)] bg-[var(--state-failed-soft)] px-3 py-2 text-xs text-[var(--state-failed)]">
          {recoveryReadError.message}
        </p>
      ) : null}
      {recoveryLocked ? (
        <p role="status" className="flex items-start gap-2 rounded-[var(--radius-v1-sm)] bg-[var(--state-waiting-soft)] px-3 py-2 text-xs text-[var(--state-waiting)]">
          <ShieldAlert className="mt-0.5 size-3.5 flex-none" aria-hidden="true" />
          <span>{t('v1b3.compute.recoveryLockedNote')}</span>
        </p>
      ) : null}
    </ActionCardShell>
  );
}
