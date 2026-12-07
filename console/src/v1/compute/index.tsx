// PR-A6 exclusive mount point: Compute & Models (`#/v1/compute`).
// Replaced in place by PR-A6 without modifying `routes.tsx`.
import { useQuery } from '@tanstack/react-query';
import { useI18n } from '@/lib/i18n';
import { accountsQuery, overviewQuery } from '@/lib/queries';
import { V1CountBadge, V1Panel, V1StatusBadge } from '../primitives.tsx';

export function V1ComputePage() {
  const { t } = useI18n();
  const { data: accounts } = useQuery(accountsQuery);
  const { data: overview } = useQuery(overviewQuery);

  return (
    <div data-slot="v1-compute-stub" className="v1-scroller flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto p-5">
      <header className="flex flex-wrap items-center justify-between gap-3">
        <div className="min-w-0">
          <h1
            style={{ color: 'var(--fg-primary)' }}
            className="text-[18px] leading-[24px] font-semibold tracking-[-0.02em]"
          >
            {t('v1.nav.compute')}
          </h1>
          <p style={{ color: 'var(--fg-muted)' }} className="mt-1 text-[13px] leading-[19px]">
            {t('v1.stub.computeDesc')}
          </p>
        </div>
        <V1StatusBadge tone="info" label={t('v1.stub.connectedBadge')} />
      </header>

      <V1Panel title={t('v1.nav.compute')}>
        <dl className="grid grid-cols-2 gap-3 sm:grid-cols-4">
          <div className="grid gap-1">
            <dt style={{ color: 'var(--fg-muted)' }} className="text-[12px] leading-[16px]">
              {t('v1.stub.computeAccounts')}
            </dt>
            <dd>
              <V1CountBadge tone="accent" value={accounts?.accounts?.length ?? 0} />
            </dd>
          </div>
          <div className="grid gap-1">
            <dt style={{ color: 'var(--fg-muted)' }} className="text-[12px] leading-[16px]">
              {t('v1.stub.computeMachines')}
            </dt>
            <dd>
              <V1CountBadge tone="running" value={accounts?.machines?.length ?? 0} />
            </dd>
          </div>
          <div className="grid gap-1">
            <dt style={{ color: 'var(--fg-muted)' }} className="text-[12px] leading-[16px]">
              {t('v1.stub.computePools')}
            </dt>
            <dd>
              <V1CountBadge tone="idle" value={accounts?.pools?.length ?? 0} />
            </dd>
          </div>
          <div className="grid gap-1">
            <dt style={{ color: 'var(--fg-muted)' }} className="text-[12px] leading-[16px]">
              {t('v1.stub.computePendingJoins')}
            </dt>
            <dd>
              <V1CountBadge tone="warn" value={overview?.counts.pending_joins ?? 0} />
            </dd>
          </div>
        </dl>
      </V1Panel>
    </div>
  );
}

export default V1ComputePage;
