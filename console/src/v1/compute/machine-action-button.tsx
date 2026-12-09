import { useComputeCopy } from './copy';
import { AlertTriangle, LockKeyhole } from 'lucide-react';
import { Popover } from 'radix-ui';
import { Link } from 'react-router';
import { useConsoleCopy } from '@/lib/console-copy';
import { useI18n } from '@/lib/i18n';
import type { Machine } from '@/lib/types';
import { humanizeDisplayPath, V1Button, type V1ButtonProps } from '../primitives';
import { blockingReasonsForMachine } from './machine-status';

function MachineTasksLink({ machine }: { machine: Machine }) {
  const { t } = useI18n();
  return <Link className="underline underline-offset-2" to={'/dispatch?machine=' + encodeURIComponent(machine.id)}>
    {t('proj.traj.viewTask')}
  </Link>;
}

export function MachineOutputDetails({ machine }: { machine: Machine }) {
  const { t, locale } = useI18n();
  const copy = useConsoleCopy();
  const capacity = machine.node.output?.capacity;
  if (!machine.node.output?.unknown_sources) return null;
  const number = new Intl.NumberFormat(locale, { maximumSignificantDigits: 3 });
  const mib = (bytes: number) => number.format(bytes / (1024 * 1024));
  return <div className="grid gap-1 text-xs text-[var(--fg-secondary)]">
    {capacity && <p>{t('mach.output.capacity', {
      used: mib(capacity.used_bytes), reserved: mib(capacity.reserved_bytes), external: mib(capacity.external_bytes),
      limit: mib(capacity.limit_bytes), available: capacity.available_runs, unknown: '',
      other: capacity.other_node_reserved_bytes ? t('mach.output.otherReserved', { mib: mib(capacity.other_node_reserved_bytes) }) : '',
    })}</p>}
    <p>{copy('machine.checkOutputSource')}</p>
  </div>;
}

export function MachineOutputNotice({ machine, onInspect, expanded, panelId }: {
  machine: Machine; onInspect?: () => void; expanded?: boolean; panelId?: string;
}) {
  const { t } = useI18n();
  const count = machine.node.output?.unknown_sources ?? 0;
  const copy = useComputeCopy();
  const capacity = machine.node.output?.capacity;
  const warning = (capacity?.issue || capacity?.available_runs === 0) ? <p role="status" className="col-span-full text-xs text-[var(--state-waiting)]">
    {copy('compute.workspace.capacity')} {capacity.issue && humanizeDisplayPath(capacity.issue)}
  </p> : null;
  if (count <= 0) return warning;
  const label = <><AlertTriangle className="size-3.5 text-[var(--state-waiting)]" aria-hidden="true" />
    {t('mach.output.unverified', { count })}</>;
  return <>{warning}{onInspect
    ? <V1Button size="xs" variant="ghost" className="col-span-full w-fit" aria-expanded={expanded} aria-controls={panelId}
        onClick={onInspect}>{label}</V1Button>
    : <details><summary className="cursor-pointer text-xs">{label}</summary><MachineOutputDetails machine={machine} /></details>}</>;
}

export function MachineActionButton({ machine, unverified, label, children, onClick, disabled, ...props }: V1ButtonProps & {
  machine: Machine; unverified: boolean; label: string;
}) {
  const { t } = useI18n();
  const { blocked, active, reserved, unknownSources, unfinishedTasks } = blockingReasonsForMachine(machine);
  const content = <>{children}<span>{label}</span></>;
  if (!blocked && !unverified) {
    return <V1Button {...props} disabled={disabled} onClick={onClick}>{content}</V1Button>;
  }

  const reasons = [
    active > 0 && t('mach.runs.running', { count: active }) + ' · ' + t('w3b.compute.waiting_idle'),
    reserved && t('v1.compute.pool3b.blockPendingOutputs'),
    unknownSources > 0 && t('mach.output.unverified', { count: unknownSources }),
    unverified && t('v1b3.compute.recoveryTitle'),
  ].filter((reason): reason is string => typeof reason === 'string');
  const hint = [...reasons, ...unfinishedTasks.map(task => humanizeDisplayPath(task.title))].join('\n');
  return <ActionExplanation label={label} hint={hint} disabled={disabled}>
    {reasons.map(reason => <p key={reason}>{reason}</p>)}
    {unfinishedTasks.length > 0 ? <div className="grid gap-1">
      <span>{t('v1b3.compute.machineBlockingTasks')}</span>
      {unfinishedTasks.map(task => <Link key={task.task_id} className="wrap-anywhere underline underline-offset-2"
        to={'/dispatch?task=' + encodeURIComponent(task.task_id)}>{humanizeDisplayPath(task.title)}</Link>)}
    </div> : unknownSources > 0 ? <MachineOutputDetails machine={machine} /> : <MachineTasksLink machine={machine} />}
  </ActionExplanation>;
}

export function ActionExplanation({ label, hint, disabled, children }: Pick<V1ButtonProps, 'disabled' | 'children'> & {
  label: string; hint: string;
}) {
  const { t } = useI18n();
  const heading = label + ' · ' + t('w3a.chat.unavailableLogin');
  return <Popover.Root>
    <Popover.Trigger asChild>
      <V1Button size="xs" variant="secondary" disabled={disabled} title={hint} aria-label={heading}>
        <LockKeyhole className="size-3" aria-hidden="true" /><span>{label}</span>
      </V1Button>
    </Popover.Trigger>
    <Popover.Portal>
      <Popover.Content align="end" sideOffset={6} collisionPadding={12} aria-label={heading}
        className="z-50 grid max-h-[var(--radix-popover-content-available-height)] max-w-[min(21rem,calc(100vw-24px))] gap-2 overflow-y-auto overscroll-contain rounded-[var(--radius-v1-sm)] border border-[var(--border-section)] bg-[var(--surface-elevated)] p-3 text-xs text-[var(--fg-secondary)] shadow-md">
        <strong className="text-[var(--fg-primary)]">{heading}</strong>
        {children}
      </Popover.Content>
    </Popover.Portal>
  </Popover.Root>;
}
