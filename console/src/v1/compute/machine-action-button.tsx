import { AlertTriangle, LockKeyhole } from 'lucide-react';
import { Popover } from 'radix-ui';
import { Link } from 'react-router';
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

export function MachineOutputNotice({ machine }: { machine: Machine }) {
  const { t } = useI18n();
  const count = machine.node.output?.unknown_sources ?? 0;
  if (count <= 0) return null;
  return <p className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-[var(--fg-secondary)]">
    <AlertTriangle className="size-3.5 text-[var(--state-waiting)]" aria-hidden="true" />
    {t('mach.output.unverified', { count })}
    <MachineTasksLink machine={machine} />
  </p>;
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
    </div> : <MachineTasksLink machine={machine} />}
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
