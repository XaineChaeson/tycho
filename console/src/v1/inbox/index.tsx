// PR-A6 exclusive mount point: Global Inbox (`#/v1/inbox`).
// Replaced in place by PR-A6 without modifying `routes.tsx`.
import { useQuery } from '@tanstack/react-query';
import { api } from '@/lib/api';
import { useI18n } from '@/lib/i18n';
import { overviewQuery, PAGE } from '@/lib/queries';
import type { Message } from '@/lib/types';
import { V1CountBadge, V1LoadingCard, V1Panel, V1StatusBadge } from '../primitives.tsx';

const unassignedQuery = {
  queryKey: [PAGE, 'unassigned'],
  queryFn: async (): Promise<Message[]> => (await api<{ messages: Message[] }>('/api/messages/unassigned')).messages,
};

export function V1InboxPage() {
  const { t } = useI18n();
  const { data: overview, isLoading } = useQuery(overviewQuery);
  const { data: unassigned } = useQuery(unassignedQuery);

  return (
    <div data-slot="v1-inbox-stub" className="v1-scroller flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto p-5">
      <header className="flex flex-wrap items-center justify-between gap-3">
        <div className="min-w-0">
          <h1
            style={{ color: 'var(--fg-primary)' }}
            className="text-[18px] leading-[24px] font-semibold tracking-[-0.02em]"
          >
            {t('v1.nav.inbox')}
          </h1>
          <p style={{ color: 'var(--fg-muted)' }} className="mt-1 text-[13px] leading-[19px]">
            {t('v1.stub.inboxDesc')}
          </p>
        </div>
        <V1StatusBadge tone="warn" label={t('v1.stub.connectedBadge')} />
      </header>

      {isLoading && !overview ? (
        <V1LoadingCard rows={3} />
      ) : (
        <V1Panel title={t('v1.nav.inbox')}>
          <dl className="grid grid-cols-3 gap-3 sm:max-w-[480px]">
            <div className="grid gap-1">
              <dt style={{ color: 'var(--fg-muted)' }} className="text-[12px] leading-[16px]">
                {t('v1.stub.dispatchWaiting')}
              </dt>
              <dd>
                <V1CountBadge tone="warn" value={overview?.counts.waiting ?? 0} />
              </dd>
            </div>
            <div className="grid gap-1">
              <dt style={{ color: 'var(--fg-muted)' }} className="text-[12px] leading-[16px]">
                {t('v1.stub.dispatchReady')}
              </dt>
              <dd>
                <V1CountBadge tone="info" value={overview?.counts.ready ?? 0} />
              </dd>
            </div>
            <div className="grid gap-1">
              <dt style={{ color: 'var(--fg-muted)' }} className="text-[12px] leading-[16px]">
                {t('v1.stub.inboxUnassigned')}
              </dt>
              <dd>
                <V1CountBadge tone="idle" value={unassigned?.length ?? 0} />
              </dd>
            </div>
          </dl>
        </V1Panel>
      )}
    </div>
  );
}

export default V1InboxPage;
