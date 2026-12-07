// PR-A6 exclusive mount point: System (`#/v1/system/:tab?`).
// Replaced in place by PR-A6 without modifying `routes.tsx`.
import { useQuery } from '@tanstack/react-query';
import { useParams } from 'react-router';
import { useI18n } from '@/lib/i18n';
import { doctorQuery, hostUpdateQuery, stateQuery } from '@/lib/queries';
import { V1CountBadge, V1Panel, V1StatusBadge } from '../primitives.tsx';

export function V1SystemPage() {
  const { t } = useI18n();
  const { tab } = useParams<{ tab?: string }>();
  const { data: state } = useQuery(stateQuery);
  const { data: doctor } = useQuery(doctorQuery);
  const { data: hostUpdate } = useQuery(hostUpdateQuery);

  const doctorIssues = doctor?.checks
    ? doctor.checks.filter((check) => check.level === 'fail' || check.level === 'warn').length
    : doctor?.failure ? 1 : 0;

  return (
    <div data-slot="v1-system-stub" className="v1-scroller flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto p-5">
      <header className="flex flex-wrap items-center justify-between gap-3">
        <div className="min-w-0">
          <h1
            style={{ color: 'var(--fg-primary)' }}
            className="text-[18px] leading-[24px] font-semibold tracking-[-0.02em]"
          >
            {t('v1.nav.system')}
          </h1>
          <p style={{ color: 'var(--fg-muted)' }} className="mt-1 text-[13px] leading-[19px]">
            {t('v1.stub.systemDesc')}
          </p>
        </div>
        <V1StatusBadge
          tone={doctorIssues > 0 ? 'warn' : 'running'}
          label={t('v1.stub.connectedBadge')}
        />
      </header>

      <V1Panel title={t('v1.nav.system')}>
        <dl className="grid grid-cols-2 gap-3 sm:grid-cols-3">
          <div className="grid gap-1">
            <dt style={{ color: 'var(--fg-muted)' }} className="text-[12px] leading-[16px]">
              {t('v1.stub.systemSection')}
            </dt>
            <dd style={{ color: 'var(--fg-primary)' }} className="font-mono text-[12px] leading-[18px]">
              {tab ?? t('v1.stub.systemDefaultSection')}
            </dd>
          </div>
          <div className="grid gap-1">
            <dt style={{ color: 'var(--fg-muted)' }} className="text-[12px] leading-[16px]">
              {t('v1.stub.systemDoctorIssues')}
            </dt>
            <dd>
              <V1CountBadge tone={doctorIssues > 0 ? 'warn' : 'running'} value={doctorIssues} />
            </dd>
          </div>
          <div className="grid gap-1">
            <dt style={{ color: 'var(--fg-muted)' }} className="text-[12px] leading-[16px]">
              {t('v1.stub.systemVersion')}
            </dt>
            <dd style={{ color: 'var(--fg-primary)' }} className="font-mono text-[12px] leading-[18px]">
              {hostUpdate?.current_version ?? state?.version ?? '—'}
            </dd>
          </div>
        </dl>
      </V1Panel>
    </div>
  );
}

export default V1SystemPage;
