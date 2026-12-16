// A global machine view has no implicit project grant. Read choices only when requested.
import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { executorInstallable, executorRepairable } from '@shared/executor-updates.ts';
import { projectsQuery } from '@/lib/queries';
import { useI18n } from '@/lib/i18n';
import type { Machine, MachineExecutor } from '@/lib/types';
import { V1Button } from '../primitives';
import { ExecutorRepairCard } from './executor-repair-card';

type Props = { machine: Machine; reported: MachineExecutor; busy: boolean };

export function MachineRepair({ machine, reported, busy }: Props) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const [project, selectProject] = useState('');
  const plan = reported.update_plan;
  const action = executorInstallable(reported) ? 'install' : executorRepairable(reported) ? 'repair' : null;
  const projects = useQuery({ ...projectsQuery, enabled: open && Boolean(action), refetchInterval: false });
  if (!plan || !action) {
    return reported.install_block || reported.command_missing
      ? <small>{t(reported.install_block === 'disabled' ? 'mach.repair.disabledHere' : 'mach.repair.manual')}</small>
      : null;
  }
  if (machine.node.executors?.fresh !== true) return <small>{t('mach.repair.staleReport')}</small>;
  const scope = machine.node.scope;
  const allowed = projects.data?.filter(p => !p.archived_at && (scope
    ? scope.project_id === p.id && (!scope.executors || scope.executors.includes(reported.executor))
    : p.machines.some(m => m.uid === machine.uid) || (!p.machines.length && !p.machines_gone)));
  const selected = allowed?.find(p => p.id === project);
  return <>
    <V1Button size="xs" variant="secondary" className="min-h-11" disabled={busy}
      aria-expanded={open} onClick={() => { setOpen(!open); selectProject(''); }}>
      {t(open ? 'mach.repair.collapse' : action === 'install' ? 'mach.repair.actionInstall' : 'mach.repair.actionRepair')}
    </V1Button>
    {open && <div className="grid min-w-0 basis-full gap-2">
      {projects.isError ? <p role="alert">{t('mach.repair.readFailed')}</p>
        : !allowed ? <p role="status">{t('mach.repair.loadingProjects')}</p>
        : !allowed.length ? <p role="status">{t('mach.repair.noProject')}</p>
        : <label className="grid min-w-0 gap-1">{t('mach.repair.chooseProject')}
          <select className="min-h-11 min-w-0 rounded border bg-[var(--surface-primary)] px-2"
            value={selected?.id ?? ''} onChange={event => selectProject(event.target.value)}>
            <option value="">{t('mach.repair.chooseProject')}</option>
            {allowed.map(p => <option key={p.id} value={p.id}>{p.name}</option>)}
          </select>
        </label>}
      {!projects.isError && selected && !busy && <ExecutorRepairCard projectName={selected.name} key={selected.id + plan.key} suggestions={[{
        machine_id: machine.id, machine_uid: machine.uid, project_id: selected.id, connected: true,
        platform: machine.node.platform!, executor: reported.executor, action, channel: 'direct',
        reason: selected.name, plan_key: plan.key, before_version: reported.version,
        report_at: machine.node.executors?.at, probe_failure: reported.probe_failure ?? null,
        worker_issue: reported.worker_issue ?? null, desktop_present: Boolean(reported.desktop_present),
        login_required_after_install: false, can_auto_recover: false,
      }]} />}
    </div>}
  </>;
}
