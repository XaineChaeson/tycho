import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Check, Plus, X } from 'lucide-react';
import { Link } from 'react-router';
import { formatTime } from '@shared/time.ts';
import { del, post } from '@/lib/api';
import { useI18n } from '@/lib/i18n';
import { settingDestination } from '@/lib/setting-destination';
import { nodeJoinsQuery } from '@/lib/queries';
import type { AccountsAndMachines } from '@/lib/types';
import { humanizeDisplayPath, V1Empty, V1Button, V1ConfirmDialog, V1SectionLabel } from '../primitives';
import { isLiveMachine } from './machine-status';
import type { MachineActions } from './machine-actions';

export function MachineJoin({ accountsPage, actions, unverified }: {
  accountsPage: AccountsAndMachines | undefined;
  actions: MachineActions;
  unverified: boolean;
}) {
  const { t } = useI18n();
  const { busyKey, perform, refreshAll } = actions;
  const { data: joins = [] } = useQuery({ ...nodeJoinsQuery, retry: false });
  const address = accountsPage?.public_url || window.location.origin;
  const host = new URL(address).hostname;
  const localOnly = host === 'localhost' || host === '[::1]' || /^127(?:\.\d+){3}$/.test(host);
  const [joining, setJoining] = useState(false);
  const [revokeInvite, setRevokeInvite] = useState<string | null>(null);

  async function handleJoinDecision(code: string, action: 'approve' | 'reject'): Promise<void> {
    if (action === 'approve' && unverified) return;
    await perform(`join:${code}`, async () => {
      await post(`/api/admissions/${action}`, { kind: 'machine', code });
      await refreshAll();
    });
  }

  const livePermanent = (accountsPage?.machines ?? []).filter(m => !m.pool_id && isLiveMachine(m));
  const onlinePermanent = livePermanent.filter(m => m.node.connected).length;

  return (
    <>
      <div className="flex flex-wrap items-center justify-between gap-3 pb-4">
        <div className="flex flex-wrap items-center gap-3 text-xs text-[var(--fg-secondary)] tabular-nums">
          <strong className="text-sm font-semibold text-[var(--fg-primary)]">{t('v1b3.compute.machinesTitle')}</strong>
          <span data-machines-summary className="rounded-full bg-[var(--surface-muted)] px-2 py-0.5 font-mono text-[11px] font-medium text-[var(--fg-primary)]">
            {t('v1b3.compute.machinesCountSummary', { online: onlinePermanent, total: livePermanent.length })}
          </span>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <V1Button size="sm" variant="primary" onClick={() => setJoining(v => !v)}>
            <Plus className="size-3.5" aria-hidden="true" />
            <span>{t('w3b.compute.join')}</span>
          </V1Button>
        </div>
        {joining && <div className="w-full space-y-2 rounded-[var(--radius-v1-md)] border border-[var(--border-subtle)] bg-[var(--surface-subtle)] p-4 text-xs"><p className="text-[var(--fg-secondary)]">{t('w3b.compute.joinWait')}</p>
          <code className="block rounded-[var(--radius-v1-xs)] border border-[var(--border-subtle)] bg-[var(--surface-primary)] px-3 py-2 font-mono text-xs text-[var(--fg-primary)] select-all">tycho node join --to {address}</code>
          {localOnly && <p className="text-[var(--fg-secondary)]">{t('w2b.compute.joinLoopback')}{' '}
            <Link className="underline" to={settingDestination('http.publicUrl')}>{t('w2b.compute.joinAddress')}</Link>
          </p>}
          {!joins.length && <V1Empty className="py-3" title={t('w3b.compute.admissions')} />}</div>}
        {accountsPage?.invites?.filter(invite => !invite.revoked_at && Date.parse(invite.expires_at) > Date.now()).map(invite =>
          <div key={invite.id} className="flex w-full flex-wrap items-center justify-between gap-2 rounded-[var(--radius-v1-sm)] border border-[var(--border-subtle)] bg-[var(--surface-subtle)] px-3 py-2 text-xs text-[var(--fg-secondary)]">
            <span>{formatTime(invite.expires_at)} · {invite.machines.map(humanizeDisplayPath).join(', ')}</span>
            <V1Button size="xs" onClick={() => setRevokeInvite(invite.id)}>{t('w3b.compute.revokeInvite')}</V1Button>
          </div>)}
      </div>
      <V1ConfirmDialog open={Boolean(revokeInvite)} title={t('w3b.compute.revokeInvite')} description={formatTime(accountsPage?.invites.find(i => i.id === revokeInvite)?.expires_at ?? null)}
        confirmLabel={t('w3b.compute.revokeInvite')} destructive onClose={() => setRevokeInvite(null)} onConfirm={async () => {
          if (!revokeInvite) return;
          await perform(`revoke:${revokeInvite}`, async () => {
            await del('/api/invites/' + encodeURIComponent(revokeInvite));
            await refreshAll();
          });
          setRevokeInvite(null);
        }} />

      {/* Section 1: Pending Machine Joins (`/api/node/joins`) */}
      {joins.length > 0 ? (
        <section data-slot="v1-pending-joins" className="flex flex-col gap-3 py-6">
          <V1SectionLabel>{t('v1b3.compute.joinsTitle')} ({joins.length})</V1SectionLabel>
          <div className="flex flex-col divide-y divide-[var(--border-subtle)] border-y border-[var(--border-subtle)]">
            {joins.map((join) => (
              <div key={join.code} className="flex flex-wrap items-center justify-between gap-3 py-2.5 text-xs">
                <div className="flex flex-wrap items-center gap-2.5">
                  <span className="rounded-[var(--radius-v1-xs)] bg-[var(--surface-muted)] px-2 py-0.5 font-mono font-semibold text-[var(--fg-primary)] tabular-nums">
                    {join.code}
                  </span>
                  <span className="font-medium text-[var(--fg-primary)]">{humanizeDisplayPath(join.name)}</span>
                  <span className="font-mono text-[11px] text-[var(--fg-tertiary)]">
                    {humanizeDisplayPath(join.hostname)} · {join.platform}
                  </span>
                </div>
                <div className="flex items-center gap-1.5">
                  <V1Button
                    size="xs"
                    variant="primary"
                    disabled={Boolean(busyKey) || unverified}
                    onClick={() => void handleJoinDecision(join.code, 'approve')}
                  >
                    <Check className="size-3" aria-hidden="true" />
                    <span>{t('v1b3.compute.joinsApprove')}</span>
                  </V1Button>
                  <V1Button
                    size="xs"
                    variant="ghost"
                    disabled={Boolean(busyKey)}
                    onClick={() => void handleJoinDecision(join.code, 'reject')}
                  >
                    <X className="size-3" aria-hidden="true" />
                    <span>{t('v1b3.compute.joinsReject')}</span>
                  </V1Button>
                </div>
              </div>
            ))}
          </div>
        </section>
      ) : null}
    </>
  );
}
