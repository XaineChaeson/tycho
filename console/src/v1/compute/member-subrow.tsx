import { Cpu, Layers, Server } from 'lucide-react';
import { useI18n } from '@/lib/i18n';
import { accountMembers, type ResolvedLogicalAccount } from '@/lib/logical-accounts';
import type { AccountsAndMachines } from '@/lib/types';
import { cn } from '@/lib/utils';
import { humanizeDisplayPath } from '../primitives';
import { useComputeCopy } from './copy';
import { InlineCap } from './inline-policy';

interface MemberDisplay {
  member: ReturnType<typeof accountMembers>[number];
  displayName: string;
  online: boolean;
  activeRuns: number;
  meta: string;
}

export function AccountMembersSubRow({
  account,
  page,
}: {
  account: ResolvedLogicalAccount;
  page: AccountsAndMachines;
}) {
  const { t } = useI18n();
  const copy = useComputeCopy();
  const rawMembers = accountMembers(account);

  const items: MemberDisplay[] = rawMembers.map((member) => {
    const displayName = humanizeDisplayPath(member.name);
    if (member.kind === 'central') {
      const activeRuns = member.login.status?.active_runs ?? 0;
      return {
        member,
        displayName,
        online: !member.login.status?.rejected && member.login.credential !== 'missing' && member.login.credential !== 'rejected',
        activeRuns,
        meta: `${t('v1b3.compute.memberKindCentral')} · ${t('v1b3.compute.machineConcurrency', { active: activeRuns })}`,
      };
    }
    if (member.kind === 'machine') {
      const found = account.machines.find((m) => m.login.id === member.id);
      const online = Boolean(found?.machine.node?.connected);
      const activeRuns = found?.login.status?.active_runs ?? found?.machine.active_runs ?? 0;
      return {
        member,
        displayName,
        online,
        activeRuns,
        meta: `${t(online ? 'v1b3.compute.machineOnline' : 'v1b3.compute.machineOfflineNever')} · ${t('v1b3.compute.machineConcurrency', { active: activeRuns })}`,
      };
    }
    const pool = account.pools.find((p) => p.id === member.id);
    const onlineMembers = pool?.online_members ?? 0;
    const totalMembers = pool?.member_count ?? 0;
    const activeRuns = pool?.status?.active_runs ?? 0;
    return {
      member,
      displayName,
      online: onlineMembers > 0,
      activeRuns,
      meta: `${t('v1b3.compute.memberKindPool')} · ${onlineMembers}/${totalMembers} ${t('v1b3.compute.machineOnline')} · ${t('v1b3.compute.machineConcurrency', { active: activeRuns })}`,
    };
  });

  const onlineCount = items.filter((item) => item.online).length;

  return (
    <div className="compute-members-panel">
      <div className="mb-2.5 flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2 text-[11.5px] font-medium text-[var(--fg-secondary)]">
          <span>{t('w3b.compute.members')} · {items.length}</span>
          <span aria-hidden="true" className="text-[var(--fg-faint)]">·</span>
          <span className="font-mono text-[11px] text-[var(--fg-tertiary)] tabular-nums">
            {t('v1b3.compute.membersOnlineCount', { online: onlineCount, total: items.length })}
          </span>
        </div>
      </div>

      <div className="compute-members-grid">
        {items.map(({ member, displayName, online, meta }) => {
          const Icon = member.kind === 'pool' ? Layers : member.kind === 'central' ? Cpu : Server;
          return (
            <div key={member.id} data-member-card={member.id} className="compute-member-card">
              <div className="compute-member-identity">
                <span
                  aria-hidden="true"
                  className={cn(
                    'size-2 flex-none rounded-full',
                    online ? 'bg-[var(--state-ok)]' : 'bg-[var(--state-ended-mark)]',
                  )}
                />
                <Icon className="size-3.5 flex-none text-[var(--fg-tertiary)]" aria-hidden="true" />
                <div className="flex min-w-0 flex-1 flex-col gap-0.5">
                  <div
                    data-member-name
                    title={displayName}
                    className="truncate whitespace-nowrap text-xs leading-snug font-medium text-[var(--fg-primary)]"
                  >
                    {displayName}
                  </div>
                  <div className="compute-member-meta truncate whitespace-nowrap font-mono text-[10.5px] leading-snug text-[var(--fg-tertiary)] tabular-nums">
                    {meta}
                  </div>
                  <div className="text-[11px] text-[var(--fg-secondary)]">
                    {member.login.status?.rejected || (member.kind === 'central' && member.login.credential === 'rejected') || (member.kind === 'machine' && (member.login.refused || member.login.signed_in === false))
                      ? t('v1b3.compute.statusRelogin') : member.kind === 'central' && member.login.credential === 'missing'
                        ? t('v1b3.compute.statusMissingCred') : member.login.status?.rest ? t('acct.status.resting')
                        : !online || (member.kind === 'machine' && member.login.usable_here === false) || (member.kind === 'pool' && !member.login.signed_in_members)
                          ? copy('compute.workspace.unavailable') : copy(member.login.can_route ? 'compute.workspace.role' : 'compute.workspace.worker')}
                  </div>
                </div>
              </div>
              <div className="compute-member-cap">
                <span className="compute-member-cap-label" aria-hidden="true">
                  {copy('compute.workspace.limit')}
                </span>
                <InlineCap member={member} page={page} />
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
}
