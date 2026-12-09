import { ChevronDown } from 'lucide-react';
import { useId, useState, type ReactNode } from 'react';
import type { ExecutorFleetStatus, ExecutorUpdateJobView } from '@shared/executor-updates.ts';
import { formatTime } from '@shared/time.ts';
import { messageOf, post, put } from '@/lib/api';
import { useI18n } from '@/lib/i18n';
import type { Machine } from '@/lib/types';
import { MachineOutputDetails, MachineOutputNotice } from './machine-action-button';
import { V1Button } from '../primitives';

export function MachineManagement({ machine, fleet, refresh, children }: { children: ReactNode; machine: Machine; fleet: ExecutorFleetStatus | undefined; refresh(): Promise<void> }) {
  const { t } = useI18n();
  const [note, setNote] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState('');
  const [error, setError] = useState('');
  const [expanded, setExpanded] = useState(false);
  const panelId = useId();
  const manager = machine.node.service_manager?.services.find(s => s.role === 'node' && s.manager === 'systemd');
  async function run(action: () => Promise<string>) {
    setBusy(true); setError(''); setResult('');
    try { setResult(await action()); await refresh(); } catch (err) { setError(messageOf(err)); }
    finally { setBusy(false); }
  }
  return <>
    <V1Button size="xs" variant="ghost" className="col-start-2 row-start-1" aria-expanded={expanded} aria-controls={panelId}
      onClick={() => setExpanded(!expanded)}>
      {t('w3b.compute.machineOps')}<ChevronDown aria-hidden="true" className={expanded ? 'size-3 rotate-180' : 'size-3'} />
    </V1Button>
    <MachineOutputNotice machine={machine} expanded={expanded} panelId={panelId} onInspect={() => setExpanded(!expanded)} />
    <div id={panelId} hidden={!expanded} className="col-span-full grid gap-3 rounded-[var(--radius-v1-sm)] border border-[var(--border-subtle)] p-3 text-xs">
      <MachineOutputDetails machine={machine} />
      {children}
      <p className="text-[var(--fg-secondary)]">{machine.node.bounded_output === 1
        ? machine.node.output?.capacity
          ? t('v1b3.compute.machineBoundedOk', { runs: machine.node.output.capacity.available_runs })
          : t('mach.output.waitingReport')
        : t('v1b3.compute.machineBoundedLegacy')}</p>
      <form className="flex flex-wrap items-center gap-2" onSubmit={e => {
        e.preventDefault(); void run(async () => {
          await put('/api/machines/' + encodeURIComponent(machine.id), { note: note?.trim() || null });
          setNote(null); return t('common.saved');
        });
      }}>
        <label>{t('w3b.compute.note')} <input className="border px-2 py-1" value={note ?? machine.note ?? ''} onChange={e => setNote(e.target.value)} /></label>
        <V1Button size="xs" type="submit" disabled={busy || note === null || note === machine.note}>{t('common.save')}</V1Button>
      </form>
      <div className="flex flex-wrap gap-2">
        {manager?.installed && manager.running === false && <V1Button size="xs" disabled={busy || !machine.node.connected || Boolean(machine.active_runs)} onClick={() => void run(async () =>
          JSON.stringify(await post('/api/machines/' + encodeURIComponent(machine.id) + '/handover-service', {}), null, 2))}>{t('w3b.compute.handover')}</V1Button>}
        {machine.node.executors?.executors.filter(ex => ex.installed).map(({ executor }) =>
          <V1Button key={executor} size="xs" disabled={busy || !machine.node.connected} onClick={() => void run(async () => {
            const reply = await post<{ queued: ExecutorUpdateJobView[] }>('/api/executors/updates/run', { executor, machine_ids: [machine.id] });
            return t('w3b.compute.requested', { n: reply.queued.length });
          })}>{t('w3b.compute.upgrade', { executor })}</V1Button>)}
      </div>
      {fleet?.jobs?.filter(j => j.machine_id === machine.id).map(job =>
        <details key={job.id}><summary>{job.executor} · {t('w3b.compute.' + job.state)} · {formatTime(job.finished_at ?? job.started_at)}</summary>
          <p>{job.before_version} → {job.after_version ?? '—'}</p><pre className="whitespace-pre-wrap wrap-anywhere">{job.error ?? job.output}</pre></details>)}
      {result && <pre role="status" className="whitespace-pre-wrap wrap-anywhere">{result}</pre>}
      {error && <p role="alert">{error}</p>}
    </div>
  </>;
}
