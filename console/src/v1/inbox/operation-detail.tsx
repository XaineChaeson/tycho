import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { post } from '@/lib/api';
import { useI18n } from '@/lib/i18n';
import { accountsQuery, configProposalsQuery, stateQuery } from '@/lib/queries';
import { invalidateDomains } from '@/lib/query-bus';
import { humanizeDisplayPath, V1Button } from '../primitives.tsx';
import type { OperationSelection } from './inbox-model.ts';

export function operationTitle(item: OperationSelection) {
  return humanizeDisplayPath(item.kind === 'join' ? item.join.name || item.join.hostname : item.proposal.summary);
}

export function InboxOperationDetail({ item, onDecided, historical = false }: { item: OperationSelection; historical?: boolean; onDecided: () => void }) {
  const { t } = useI18n();
  const client = useQueryClient();
  const join = item.kind === 'join';
  const state = useQuery({ ...stateQuery, enabled: join });
  const machines = useQuery({ ...accountsQuery, enabled: join });
  const restore = state.data?.restore;
  const recoveryLocked = join && (state.data?.dispatch.recovering || restore?.held_tasks.length ||
    restore?.orphan_runs.some(r => r.runs === null) || machines.data?.machines.some(m => m.node?.reported_unknown));
  const recoveryReadError = join && (state.error || machines.error);
  const decision = useMutation({
    mutationFn: (action: 'approve' | 'reject') => join
      ? post('/api/admissions/' + action, { kind: 'machine', code: item.id })
      : post('/api/config-proposals/' + encodeURIComponent(item.id) + '/' + action, {}),
    onSuccess: () => {
      if (join) void invalidateDomains(client, ['machines', 'state', 'overview']);
      else {
        void client.invalidateQueries({ queryKey: configProposalsQuery.queryKey });
        void invalidateDomains(client, ['accounts', 'settings']);
      }
    },
  });

  return <article className="inbox-detail-body flex flex-col gap-4 text-sm">
    <header>
      <p className="text-xs text-[var(--fg-secondary)]">{t(join ? 'w3.join' : 'w3.proposal')}</p>
      <h2 className="mt-2 text-lg font-semibold">{operationTitle(item)}</h2>
    </header>
    {historical && item.kind === 'proposal' && <p>{t(({ pending: 'set.proposals.statusPending', applied: 'set.proposals.statusApplied', auto_applied: 'set.proposals.statusAutoApplied', rejected: 'set.proposals.statusRejected', reverted: 'set.proposals.statusReverted' })[item.proposal.status])}
      {item.proposal.decision_note && ' · ' + humanizeDisplayPath(item.proposal.decision_note)}</p>}
    {item.kind === 'join' ? <p>{item.join.hostname} · {item.join.platform} · <code>{item.join.code}</code></p> : <>
      <p>{item.proposal.scope === 'global' ? t('set.proposals.scopeGlobal') : item.proposal.project_name ?? t('core.home.unknown')}</p>
      <p>{humanizeDisplayPath(item.proposal.reason)}</p>
      <p className="whitespace-pre-wrap break-words font-mono">{humanizeDisplayPath(item.proposal.before_text)} → {humanizeDisplayPath(item.proposal.after_text)}</p>
    </>}
    {decision.error && <p role="alert">{decision.error.message}</p>}
    {recoveryReadError && <p role="alert">{recoveryReadError.message}</p>}
    {recoveryLocked ? <p role="status">{t('v1b3.compute.recoveryLockedNote')}</p> : null}
    {!historical && <footer data-slot="inspector-actions" className="inbox-sticky-actions">
      {(['approve', 'reject'] as const).map(action =>
        <V1Button key={action} size="sm" variant={action === 'approve' ? 'primary' : 'secondary'}
          disabled={decision.isPending || Boolean(recoveryLocked) || (join && (!state.isSuccess || !machines.isSuccess))}
          onClick={() => decision.mutate(action, { onSuccess: onDecided })}>
          {t(action === 'reject' ? 'mach.join.reject' : join ? 'v1b3.compute.joinsApprove' : 'v1b3.compute.proposalsApprove')}
        </V1Button>)}
    </footer>}
  </article>;
}
