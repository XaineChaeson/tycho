import { useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { Link } from 'react-router';
import { pullRequestReading } from '@shared/pull-request.ts';
import { messageOf, post } from '@/lib/api';
import { useI18n } from '@/lib/i18n';
import { taskQuery } from '@/lib/queries';
import type { ReleasePackage, Run, TaskPage } from '@/lib/types';
import { humanizeDisplayPath, V1Button, V1ConfirmDialog, V1SectionLabel } from './primitives';

type Confirmation = { kind: 'merge'; pr: string; commit: string } | { kind: 'install'; pkg: ReleasePackage };

export function RunDelivery({ data, run }: { data: TaskPage; run: Run }) {
  const { t } = useI18n();
  const client = useQueryClient();
  const [confirm, setConfirm] = useState<Confirmation | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const releases = data.releases;
  const fetch = releases?.earlier_fetches?.find(item => item.run_id === run.id) ?? (releases?.fetch?.run_id === run.id ? releases.fetch : null);
  const packages = releases?.packages?.filter(pkg => pkg.run_id === run.id) ?? [];
  const pr = pullRequestReading(run.receipt);
  const land = data.landable;
  const current = run.id === data.runs.at(-1)?.id;
  // A reviewed fix-up round may inherit the PR opened by an earlier round.
  const reading = current && land?.pr ? land.pr : pr && 'url' in pr ? pr.url : null;
  const merge = current && land?.landable && land.pr && land.commit
    ? { kind: 'merge' as const, pr: land.pr, commit: land.commit } : null;
  const retry = Boolean(data.task.state === 'done' && !releases?.dropped?.some(item => item.run_id === run.id) &&
    (fetch?.failed || run.receipt?.artifacts?.some(item => item.kind === 'file') && !fetch?.registered));
  const registered = fetch?.registered?.files ?? [];
  const taskUrl = `/api/tasks/${encodeURIComponent(data.task.id)}`;
  const refresh = () => client.invalidateQueries({ queryKey: taskQuery(data.task.id).queryKey });
  async function perform(intent: Confirmation | 'retry') {
    if (busy) return;
    setBusy(true);
    setError('');
    try {
      if (intent === 'retry') {
        const result = await post<{ problem?: string | null }>(taskUrl + '/artifacts', { run_id: run.id });
        if (result?.problem) setError(result.problem);
      } else if (intent.kind === 'merge') {
        await post(taskUrl + '/integrate', { expected: { pr: intent.pr, commit: intent.commit } });
      } else {
        const { file, sha256, bytes } = intent.pkg;
        await post(`/api/releases/${encodeURIComponent(run.id)}/launch?confirm=1`, { name: file, sha256, bytes });
      }
      setConfirm(null);
      await refresh();
    } catch (err) { setError(messageOf(err)); }
    finally { setBusy(false); }
  }
  if (!reading && !registered.length && !packages.length && !retry && !fetch?.failed) return null;
  const title = t(confirm?.kind === 'install' ? 'tsk.release.title' : 'tsk.land.title');
  return <section className="grid min-w-0 grid-cols-[minmax(0,1fr)] gap-2 text-xs wrap-anywhere">
    <V1SectionLabel>{t('tsk.deliverables.title')}</V1SectionLabel>
    {registered.map(name => <a className="underline" key={name} href={`/api/runs/${encodeURIComponent(run.id)}/artifact?name=${encodeURIComponent(name)}`} download>{humanizeDisplayPath(name)}</a>)}
    {fetch?.failed && <p role="status">{t(fetch.registered ? 'tsk.deliverables.fetchFailedHasPrev' : 'tsk.deliverables.fetchFailedNoPrev', { problem: fetch.failed.problem })}</p>}
    {retry && <V1Button size="xs" disabled={busy} onClick={() => void perform('retry')}>{t('tsk.deliverables.refetchBtn')}</V1Button>}
    {reading && <div className="flex flex-wrap items-center gap-2">
      <a href={reading} className="break-all underline" target="_blank" rel="noreferrer">{reading}</a>
      {merge && <V1Button size="xs" onClick={() => { setError(''); setConfirm(merge); }}>{t('tsk.land.title')}</V1Button>}
      {land?.pr === reading && land.active_landing_task_id && <Link to={`/dispatch?task=${encodeURIComponent(land.active_landing_task_id)}`}>{t('tsk.land.viewLandingTask')}</Link>}
    </div>}
    {packages.map(pkg => <div key={pkg.file} className="flex flex-wrap items-center gap-2">
      <span>{humanizeDisplayPath(pkg.file)} · {pkg.version}</span>
      <V1Button size="xs" disabled={busy || releases.host_busy || releases.attempting || Boolean(pkg.blocked_reason)} onClick={() => { setError(''); setConfirm({ kind:'install', pkg }); }}>{t('tsk.release.title')}</V1Button>
      {pkg.blocked_reason && <p>{pkg.blocked_reason}</p>}
    </div>)}
    {error && !confirm && <p role="alert">{error}</p>}
    {confirm && <V1ConfirmDialog open title={title} confirmLabel={title} destructive busy={busy} error={error}
      description={t(confirm.kind === 'merge' ? 'tsk.land.ownerConfirm' : 'tsk.release.ownerConfirm', {
        task: data.task.title, round: data.runs.indexOf(run) + 1,
      })} onClose={() => { if (!busy) setConfirm(null); }} onConfirm={() => perform(confirm)}>
      <p className="break-all text-sm">{confirm.kind === 'merge' ? `${data.task.title} · ${confirm.pr} · ${confirm.commit}`
        : `${confirm.pkg.file} · ${confirm.pkg.version} · SHA-256 ${confirm.pkg.sha256}`}</p>
    </V1ConfirmDialog>}
  </section>;
}
