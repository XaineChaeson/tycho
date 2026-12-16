import { executorAuthState } from '@shared/node-protocol.ts';
import { versionOf } from '@shared/version.ts';
import { useI18n } from '@/lib/i18n';
import { providerLabelOf } from '@/lib/logical-accounts';
import { executorLoginText, executorsEmptyText, machineExecutorRows } from '@/lib/machines';
import type { AccountsAndMachines, Machine } from '@/lib/types';
import { V1Button } from '../primitives';
import { MachineRepair } from './machine-repair';
import { missingExecutorLabel } from './executor-repair-card';

export function MachineExecutors({ machine, logins, manage = false, busy, onSignIn }: {
  machine: Machine;
  logins: AccountsAndMachines['account_logins'];
  manage?: boolean;
  busy: boolean;
  onSignIn: (executor: string) => void;
}) {
  const { t } = useI18n();
  const rows = machineExecutorRows(machine).filter(row => manage || row.reported?.installed);
  if (!rows.length) return manage ? <p>{executorsEmptyText(machine.node.executors)}</p> : null;
  return <ul aria-label={t('mach.exec.sectionLabel', { id: machine.id })}
    className={manage ? 'grid divide-y divide-[var(--border-subtle)]' : 'flex flex-wrap items-center gap-2'}>
    {rows.map(row => {
      const { executor, reported } = row;
      const auth = executorAuthState(reported);
      const managed = machine.managed_routes?.[executor] === 'available';
      const name = providerLabelOf(executor);
      const version = reported?.version && versionOf(reported.version);
      const label = version ? name + ' ' + version : name;
      const localState = reported && !reported.installed ? missingExecutorLabel(reported, t)
        : reported?.unusable ?? executorLoginText(row);
      const canSignIn = reported?.installed && auth !== 'unusable' && logins?.[executor]?.some(o => o.way === 'machine');
      const quickSignIn = machine.node.connected && auth === 'signed_out' && !managed;
      const showAction = canSignIn && (manage || quickSignIn);
      const action = auth === 'signed_in' ? t('mach.exec.reSignIn') : managed ? t('mach.managed.useLocal') : t('mach.pool.signInBtn');
      return <li key={executor} data-machine-exec={executor}
        className={manage ? 'flex flex-wrap items-center justify-between gap-2 py-2' : 'inline-flex min-h-6 items-center gap-1 rounded-[var(--radius-v1-xs)] bg-[var(--surface-subtle)] px-2 text-[var(--fg-secondary)]'}>
        <span className="min-w-0 wrap-anywhere" title={[reported?.version, localState].filter(Boolean).join(' · ')}>
          {label}
          {manage && <span className="ml-2 text-[var(--fg-secondary)]">{localState}{managed && ' · ' + t('mach.managed.available')}</span>}
        </span>
        {manage && reported && !reported.installed && machine.node.connected && !machine.pool_id
          && !machine.node.ephemeral && /^win32\b/i.test(machine.node.platform ?? '') &&
          <MachineRepair machine={machine} reported={reported} busy={busy} key={machine.uid} />}
        {showAction && <V1Button size="xs" variant="secondary" disabled={busy}
          aria-label={action + ' · ' + name} onClick={() => onSignIn(executor)}>{action}</V1Button>}
      </li>;
    })}
  </ul>;
}
