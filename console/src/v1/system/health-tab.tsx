import { useQuery } from '@tanstack/react-query';
import { ArrowUpRight, CircleAlert, CircleCheck, CircleX, RefreshCw } from 'lucide-react';
import { useState } from 'react';
import { Link } from 'react-router';
import { fullTime } from '@shared/time.ts';
import { messageOf } from '@/lib/api';
import { useI18n } from '@/lib/i18n';
import { doctorQuery, stateQuery } from '@/lib/queries';
import { settingDestination } from '@/lib/setting-destination';
import type { DoctorCheck } from '@/lib/types';
import { humanizeDisplayPath, V1Badge, V1Button } from '../primitives';

function repairDestination(href: string): string {
  const path = href.replace(/^#/, '');
  if (path.startsWith('/settings/')) return settingDestination(path.slice('/settings/'.length));
  if (path === '/accounts') return '/compute';
  if (path === '/machines') return '/compute?tab=machines';
  if (path === '/inbound') return '/system/channels?connection=inbound';
  if (path === '/decisions') return '/inbox';
  return path.replace(/^\/projects\//, '/agents/');
}

function CheckList({checks}: {checks: DoctorCheck[]}) {
  const {t} = useI18n();
  return <ul className="divide-y divide-border border-y border-border">{checks.map(check => {
    const Icon = check.level === 'ok' ? CircleCheck : check.level === 'warn' ? CircleAlert : CircleX;
    const tone = check.level === 'ok' ? 'text-[var(--state-success)]' : check.level === 'warn' ? 'text-[var(--state-waiting)]' : 'text-[var(--state-failed)]';
    return <li key={check.id} className="flex flex-wrap items-start justify-between gap-x-3 gap-y-2 py-3">
      <div className="flex min-w-0 flex-1 items-start gap-2">
        <Icon aria-hidden="true" className={'mt-0.5 size-4 shrink-0 ' + tone} />
        <div className="grid min-w-0 gap-1 text-sm wrap-anywhere">
          <span className="font-medium"><span className="sr-only">{t('systemSections.' + check.level)} · </span>{humanizeDisplayPath(check.title)}</span>
          <span className="text-xs leading-5 text-muted-foreground">{humanizeDisplayPath(check.text)}</span>
        </div>
      </div>
      {check.fix && <Link to={repairDestination(check.fix.href)} className="inline-flex items-center gap-1 text-xs font-medium text-link hover:underline">
        {t('v1b3.system.doctorFixBtn')}<ArrowUpRight aria-hidden="true" className="size-3" />
      </Link>}
    </li>;
  })}</ul>;
}

export function SystemHealthTab() {
  const {t} = useI18n();
  const doctor = useQuery(doctorQuery);
  const service = useQuery(stateQuery);
  const [full, setFull] = useState(false);
  const checks = doctor.data?.checks ?? [];
  const issues = checks.filter(check => check.level !== 'ok');
  const failures = issues.filter(check => check.level === 'fail').length;
  const dispatch = service.data?.dispatch;
  const problem = service.error ? messageOf(service.error) : doctor.data?.failure;
  const serviceLabel = dispatch?.degraded ? t('core.health.dispatchDegradedDetail', {extra:''})
    : dispatch?.recovering ? t('core.health.dispatchRecovering') : dispatch?.paused ? t('core.health.dispatchPaused')
    : null;
  const unknown = Boolean(problem || !checks.length || !dispatch);
  const tone = failures || dispatch?.degraded ? 'failed' : issues.length || serviceLabel ? 'waiting' : unknown ? 'neutral' : 'success';
  const checkSummary = unknown ? t('w3b.system.noChecks') : issues.length
    ? t('v1b3.system.doctorIssues',{fail:failures,warn:issues.length-failures})
    : t('v1b3.system.doctorAllOk',{count:checks.length});
  return <div data-slot="v1-system-health" className="grid min-w-0 gap-5">
    <div className="flex flex-wrap items-center gap-x-3 gap-y-2 border-y border-border py-4 text-sm">
      <h3 className="font-semibold">{t('systemSections.service')}</h3>
      <V1Badge tone={tone}>{serviceLabel ?? checkSummary}</V1Badge>
      {service.data?.version ? (
        <V1Badge tone="neutral" className="font-mono tabular-nums">v{service.data.version}</V1Badge>
      ) : null}
      {doctor.dataUpdatedAt > 0 && <span className="text-xs text-muted-foreground tabular-nums">
        {t('systemSections.checked',{at:fullTime(doctor.dataUpdatedAt)})}
      </span>}
      <V1Button className="ml-auto" size="xs" variant="ghost" disabled={doctor.isFetching || service.isFetching}
        onClick={() => { void doctor.refetch(); void service.refetch(); }}>
        <RefreshCw className="size-3.5" aria-hidden="true" />{t('common.refresh')}
      </V1Button>
    </div>
    {problem && <p role="alert">{humanizeDisplayPath(problem)}</p>}
    {issues.length > 0 && <section className="grid min-w-0 gap-3">
      <h3 className="text-sm font-semibold">{t('systemSections.attention',{count:issues.length})}</h3>
      <CheckList checks={issues} />
    </section>}
    {checks.length > 0 && <details data-slot="v1-system-doctor" className="text-sm" onToggle={event => setFull(event.currentTarget.open)}>
      <summary className="cursor-pointer font-medium">{t('systemSections.fullCheck')}</summary>
      {full && <div className="mt-3"><CheckList checks={checks} /></div>}
    </details>}
  </div>;
}
