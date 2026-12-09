import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Check, X } from 'lucide-react';
import { Link } from 'react-router';
import { formatTime } from '@shared/time.ts';
import { del, post } from '@/lib/api';
import { useI18n } from '@/lib/i18n';
import { settingDestination } from '@/lib/setting-destination';
import { nodeJoinsQuery } from '@/lib/queries';
import type { AccountsAndMachines } from '@/lib/types';
import { humanizeDisplayPath, V1Empty, V1Button, V1ConfirmDialog, V1SectionLabel } from '../primitives';
import { PoolManagement } from './pool-management';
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

  return (
    <>
      <div className="flex flex-wrap items-center gap-3 py-4">
        <V1Button size="sm" onClick={() => setJoining(v => !v)}>{t('w3b.compute.join')}</V1Button>
        <PoolManagement refresh={refreshAll} />
        {joining && <div className="w-full space-y-2 text-sm"><p>{t('w3b.compute.joinWait')}</p>
          <code className="select-all">tycho node join --to {address}</code>
          {localOnly && <p>{t('w2b.compute.joinLoopback')}{' '}
            <Link className="underline" to={settingDestination('http.publicUrl')}>{t('w2b.compute.joinAddress')}</Link>
          </p>}
          {!joins.length && <V1Empty className="py-4" title={t('w3b.compute.admissions')} />}</div>}
        {accountsPage?.invites?.filter(invite => !invite.revoked_at && Date.parse(invite.expires_at) > Date.now()).map(invite =>
          <div key={invite.id} className="flex flex-wrap gap-2 text-xs">{formatTime(invite.expires_at)} · {invite.machines.map(humanizeDisplayPath).join(', ')}
            <V1Button size="xs" onClick={() => setRevokeInvite(invite.id)}>{t('w3b.compute.revokeInvite')}</V1Button></div>)}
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
