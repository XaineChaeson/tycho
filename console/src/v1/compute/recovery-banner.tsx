import type { UseQueryResult } from '@tanstack/react-query';
import { Lock, ShieldAlert } from 'lucide-react';
import { useI18n } from '@/lib/i18n';
import type { AccountsAndMachines, ServiceState } from '@/lib/types';
import { V1Badge } from '../primitives';

export type ReadQuery<T> = Pick<UseQueryResult<T>, 'data' | 'status' | 'dataUpdatedAt'>;

export function recoveryOf(state: ReadQuery<ServiceState>, accounts: ReadQuery<AccountsAndMachines>) {
  const restore = state.data?.restore;
  const recovering = state.data?.dispatch?.recovering;
  const totalUnknownRuns = accounts.data?.machines.reduce((sum, machine) => sum + (machine.node.reported_unknown ?? 0), 0) ?? 0;
  const heldCount = restore?.held_tasks.length ?? 0;
  const counts = { totalUnknownRuns, heldCount };
  if (state.status === 'error' || accounts.status === 'error') {
    const stale = (state.status !== 'error' || state.dataUpdatedAt > 0)
      && (accounts.status !== 'error' || accounts.dataUpdatedAt > 0);
    return { ...counts, kind: 'error' as const, message: stale ? 'w2b.compute.recoveryRefreshError' : 'w2b.compute.recoveryReadError' };
  }
  if (state.status !== 'success' || accounts.status !== 'success') {
    return { ...counts, kind: 'loading' as const };
  }
  const orphanRuns = restore?.orphan_runs ?? [];
  const hasUnknown = orphanRuns.some(orphan => orphan.runs === null);
  const hasKnown = orphanRuns.some(orphan => orphan.runs !== null);
  if (!hasKnown && (hasUnknown || (recovering && totalUnknownRuns === 0))) {
    return { ...counts, kind: 'unknown' as const };
  }
  if (hasUnknown || totalUnknownRuns > 0 || heldCount > 0 || recovering) {
    return { ...counts, kind: 'partial' as const };
  }
  return { ...counts, kind: 'confirmed' as const };
}

const recoveryBadge = {
  loading: ['neutral', 'w2b.compute.recoveryLoading'],
  error: ['failed', 'w2b.compute.recoveryError'],
  partial: ['waiting', 'v1b3.compute.recoveryPartial'],
  unknown: ['failed', 'v1b3.compute.recoveryUnknown'],
} as const;

export function RecoveryBanner({ state, machinePage = false }: { state: ReturnType<typeof recoveryOf>; machinePage?: boolean }) {
  const { t } = useI18n();
  if (state.kind === 'confirmed') return null;
  const badge = recoveryBadge[state.kind];

  return (
    <section data-slot="v1-recovery-state" data-recovery={state.kind} className="flex flex-col gap-2.5 pb-5">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <ShieldAlert className="size-4 text-[var(--state-waiting)]" aria-hidden="true" />
          <h2 className="text-sm font-semibold text-[var(--fg-primary)]">{t('v1b3.compute.recoveryTitle')}</h2>
          <span role="status"><V1Badge tone={badge[0]}>{t(badge[1])}</V1Badge></span>
        </div>

        <div className="flex flex-wrap items-center gap-2 text-xs text-[var(--fg-secondary)]">
          {state.heldCount > 0 ? (
            <V1Badge tone="waiting" className="tabular-nums">
              {t('v1b3.compute.recoveryHeldTasks', { count: state.heldCount })}
            </V1Badge>
          ) : null}
          {state.totalUnknownRuns > 0 ? (
            <V1Badge tone="failed" className="tabular-nums">
              {t('v1b3.compute.recoveryUnknownCount', { count: state.totalUnknownRuns })}
            </V1Badge>
          ) : null}
        </div>
      </div>

      {state.kind === 'error' ? <p role="status" className="text-xs text-[var(--state-failed)]">{t(state.message)}</p> : null}
      {state.kind === 'partial' || state.kind === 'unknown' ? (
        <div role="status" className="flex items-start gap-2 rounded-[var(--radius-v1-sm)] border border-[var(--waiting-border)] bg-[var(--state-waiting-soft)] px-3 py-2 text-xs text-[var(--state-waiting)]">
          <Lock className="mt-0.5 size-3.5 flex-none" aria-hidden="true" />
          <span>{t(machinePage ? 'v1b3.compute.recoveryMachineNote' : 'v1b3.compute.recoveryLockedNote')}</span>
        </div>
      ) : null}
    </section>
  );
}
