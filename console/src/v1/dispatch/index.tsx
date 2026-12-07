// PR-A2 exclusive mount point: Global Dispatch Command Center (`#/v1/dispatch`).
// Replaced in place by PR-A2 without modifying `routes.tsx`.
import { useQuery } from '@tanstack/react-query';
import { useI18n } from '@/lib/i18n';
import { overviewQuery } from '@/lib/queries';
import { V1CountBadge, V1LoadingCard, V1Panel, V1StatusBadge } from '../primitives.tsx';
import { V1TimelinePanel } from '../timeline/index.tsx';

export function V1DispatchPage() {
  const { t } = useI18n();
  const { data: overview, isLoading } = useQuery(overviewQuery);

  return (
    <div data-slot="v1-dispatch-stub" className="v1-scroller flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto p-5">
      <header className="flex flex-wrap items-center justify-between gap-3">
        <div className="min-w-0">
          <h1
            style={{ color: 'var(--fg-primary)' }}
            className="text-[18px] leading-[24px] font-semibold tracking-[-0.02em]"
          >
            {t('v1.nav.dispatch')}
          </h1>
          <p style={{ color: 'var(--fg-muted)' }} className="mt-1 text-[13px] leading-[19px]">
            {t('v1.stub.dispatchDesc')}
          </p>
        </div>
        <V1StatusBadge tone="running" label={t('v1.stub.connectedBadge')} />
      </header>

      {isLoading && !overview ? (
        <V1LoadingCard rows={3} />
      ) : (
        <V1Panel title={t('v1.nav.dispatch')}>
          <dl className="grid grid-cols-2 gap-3 sm:grid-cols-4">
            <div className="grid gap-1">
              <dt style={{ color: 'var(--fg-muted)' }} className="text-[12px] leading-[16px]">
                {t('v1.stub.dispatchMoving')}
              </dt>
              <dd className="flex items-center gap-2">
                <V1CountBadge tone="running" value={overview?.counts.moving ?? 0} />
              </dd>
            </div>
            <div className="grid gap-1">
              <dt style={{ color: 'var(--fg-muted)' }} className="text-[12px] leading-[16px]">
                {t('v1.stub.dispatchWaiting')}
              </dt>
              <dd className="flex items-center gap-2">
                <V1CountBadge tone="warn" value={overview?.counts.waiting ?? 0} />
              </dd>
            </div>
            <div className="grid gap-1">
              <dt style={{ color: 'var(--fg-muted)' }} className="text-[12px] leading-[16px]">
                {t('v1.stub.dispatchReady')}
              </dt>
              <dd className="flex items-center gap-2">
                <V1CountBadge tone="info" value={overview?.counts.ready ?? 0} />
              </dd>
            </div>
            <div className="grid gap-1">
              <dt style={{ color: 'var(--fg-muted)' }} className="text-[12px] leading-[16px]">
                {t('v1.stub.dispatchScheduled')}
              </dt>
              <dd className="flex items-center gap-2">
                <V1CountBadge tone="idle" value={overview?.counts.scheduled ?? 0} />
              </dd>
            </div>
          </dl>
        </V1Panel>
      )}

      <V1TimelinePanel compact />
    </div>
  );
}

export default V1DispatchPage;
