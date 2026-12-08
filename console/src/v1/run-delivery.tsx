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
  const reading = pr && 'url' in pr ? pr.url : null;
  const land = data.landable;
  const canMerge = land?.landable && land.pr && land.commit && land.pr === reading && run.id === data.runs.at(-1)?.id;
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
  return <section className="grid gap-2 text-xs">
    <V1SectionLabel>{t('tsk.deliverables.title')}</V1SectionLabel>
    {registered.map(name => <a className="underline" key={name} href={`/api/runs/${encodeURIComponent(run.id)}/artifact?name=${encodeURIComponent(name)}`} download>{humanizeDisplayPath(name)}</a>)}
    {fetch?.failed && <p role="status">{t(fetch.registered ? 'tsk.deliverables.fetchFailedHasPrev' : 'tsk.deliverables.fetchFailedNoPrev', { problem: fetch.failed.problem })}</p>}
    {retry && <V1Button size="xs" disabled={busy} onClick={() => void perform('retry')}>{t('tsk.deliverables.refetchBtn')}</V1Button>}
    {reading && <div className="flex flex-wrap items-center gap-2">
      <a href={reading} className="break-all underline" target="_blank" rel="noreferrer">{reading}</a>
      {canMerge && <V1Button size="xs" onClick={() => { setError(''); setConfirm({ kind:'merge', pr: land.pr!, commit: land.commit! }); }}>{t('tsk.land.title')}</V1Button>}
      {land?.pr === reading && land.active_landing_task_id && <Link to={`/dispatch?task=${encodeURIComponent(land.active_landing_task_id)}`}>{t('tsk.land.viewLandingTask')}</Link>}
    </div>}
    {packages.map(pkg => <div key={pkg.file} className="flex flex-wrap items-center gap-2">
      <span>{humanizeDisplayPath(pkg.file)} · {pkg.version}</span>
      <V1Button size="xs" disabled={busy || releases.host_busy || releases.attempting} onClick={() => { setError(''); setConfirm({ kind:'install', pkg }); }}>{t('tsk.release.title')}</V1Button>
    </div>)}
    {error && !confirm && <p role="alert">{error}</p>}
    {confirm && <V1ConfirmDialog open title={title} confirmLabel={title} destructive busy={busy} error={error}
      description={confirm.kind === 'merge' ? `${data.task.title} · ${confirm.pr} · ${confirm.commit}`
        : `${data.task.title} · ${confirm.pkg.file} · ${confirm.pkg.version} · SHA-256 ${confirm.pkg.sha256}`}
      onClose={() => { if (!busy) setConfirm(null); }} onConfirm={() => perform(confirm)} />}
  </section>;
}
