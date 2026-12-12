import { memo, useLayoutEffect, useRef, useState } from 'react';
import { moveItem } from '@/lib/projects';
import { useI18n } from '@/lib/i18n';
import type { Machine, Placement } from '@/lib/types';
import { humanizeDisplayPath, isBareUlid } from '../primitives';

export function machineDisplayLabel(machine: { id: string; host?: string | null; note?: string | null }): string {
  const id = machine.id.trim();
  if (id && !isBareUlid(id)) return humanizeDisplayPath(id);
  const host = machine.host?.trim();
  if (host && !isBareUlid(host)) return humanizeDisplayPath(host);
  const note = machine.note?.trim();
  if (note && !isBareUlid(note)) return humanizeDisplayPath(note);
  return humanizeDisplayPath(id || host || note || '');
}

const inputClass = 'min-h-10 min-w-0 w-full rounded-[var(--radius-v1-sm)] border border-[var(--border-input)] bg-[var(--surface-elevated)] px-2.5 text-xs text-[var(--fg-primary)]';
type Choice = {id:string; name:string; disabled?:boolean};
export function SelectField({label, value, options, onChange}: {label:string; value:string | null | undefined; options:Choice[]; onChange:(value:string)=>void}) {
  const {t} = useI18n();
  return <label className="grid gap-1.5 text-xs text-[var(--fg-secondary)]">
    <span>{label}</span>
    <select className={inputClass} value={value ?? ''} onChange={e=>onChange(e.target.value)}>
      {value && !options.some(o=>o.id===value) && <option value={value}>{t('w3b.agent.unavailable')}</option>}
      {options.map(o=><option key={o.id} value={o.id} disabled={o.disabled}>{o.name}</option>)}
    </select>
  </label>;
}

export function PlacementFields({shown, byRef, machines, edit, children}: {
  children?: React.ReactNode;
  byRef: ReadonlyMap<string, Machine>;
  shown: Placement; machines: readonly Machine[];
  edit: <K extends keyof Placement>(key: K, value: Placement[K]) => void;
}) {
  const {t} = useI18n();
  return <div className="flex min-w-0 flex-col gap-3" data-slot="placement-fields">
    <SelectField label={t('proj.leads.fieldPlacement')} value={shown.placement_mode}
      options={[{id:'host',name:t('proj.leads.fieldPlacementHost')},{id:'machine',name:t('proj.leads.fieldPlacementMachine')}]}
      onChange={v=>edit('placement_mode',v as Placement['placement_mode'])}/>
    {shown.placement_mode === 'machine' && <MachineList machines={machines} byRef={byRef} refs={shown.placement_machines} edit={edit}/>}
    {children}
    {shown.placement_mode === 'machine' && <SelectField label={t('proj.leads.fieldOfflinePolicy')} value={shown.offline_policy}
      options={[{id:'queue',name:t('proj.leads.offlineQueue')},{id:'fallback_host',name:t('proj.leads.offlineFallback')}]}
      onChange={v=>edit('offline_policy',v as Placement['offline_policy'])}/>}
    {shown.placement_mode === 'machine' && !shown.placement_machines.length && <p role="status">{t('know.catalog.selectMachineHint')}</p>}
    <SelectField label={t('v1.placement.access')} value={shown.local_access}
      options={[{id:'readonly', name:t('v1.placement.readonly')},{id:'controller', name:t('v1.placement.controller')}]}
      onChange={value => edit('local_access', value as Placement['local_access'])}/>
    {shown.local_access === 'controller' && <p role="status" className="rounded-md bg-[var(--state-waiting-soft)] px-3 py-2 text-[var(--state-waiting)]">{t('v1.placement.warning')}</p>}
  </div>;
}

type Toggle = (input: HTMLInputElement, id: string) => void;
const MachineChoice = memo(function MachineChoice({id, machine, rank, toggle}: {
  id: string; machine?: Machine; rank: number; toggle: React.RefObject<Toggle>;
}) {
  const {t} = useI18n();
  return <label className="flex min-h-10 min-w-0 items-center gap-2 py-1 leading-normal">
    <input type="checkbox" checked={rank > 0} onChange={event => toggle.current(event.currentTarget, id)}/>
    <span className="min-w-0 wrap-anywhere">{machine ? machineDisplayLabel(machine) : t('w3b.agent.unavailable')}</span>
    {rank > 0 && <span className="shrink-0 whitespace-nowrap tabular-nums text-[var(--fg-secondary)]">#{rank}</span>}
  </label>;
});

const MachineList = memo(function MachineList({refs, machines, byRef, edit}: {
  byRef: ReadonlyMap<string, Machine>;
  refs: string[];
  machines: readonly Machine[];
  edit: (key: 'placement_machines', value: string[]) => void;
}) {
  const {t} = useI18n();
  const [cleared, setCleared] = useState<string | null>(null);
  const moved = useRef<HTMLInputElement | null>(null);
  function change(input: HTMLInputElement, id: string) {
    moved.current = input;
    setCleared(input.checked ? null : byRef.get(id)?.uid ?? null);
    edit('placement_machines', input.checked ? [...refs, id] : refs.filter(ref => ref !== id));
  }
  const toggle = useRef(change);
  useLayoutEffect(() => {
    toggle.current = change;
    const input = moved.current;
    moved.current = null;
    if (input && input === document.activeElement)
      input.closest('label')?.scrollIntoView({block:'nearest', inline:'nearest'});
  });
  const selected = new Set(refs);
  // Keep the last cleared row next to the priorities. Moving a focused DOM node
  // back across the entire list forces the browser to blur and restore focus.
  const available = machines.filter(m => !selected.has(m.id) && !selected.has(m.uid)).map(m => m.uid);
  const ordered = refs.concat(cleared ? moveItem(available, available.indexOf(cleared), 0) : available);
  return <fieldset className="grid min-w-0 gap-1.5 rounded-[var(--radius-v1-sm)] border border-[var(--border-subtle)] bg-[var(--surface-subtle)] p-3">
    <legend className="px-1 text-xs font-medium text-[var(--fg-primary)]">{t('proj.leads.fieldMachines')}</legend>
    <div className={`grid min-w-0 px-1 auto-rows-max gap-x-3 gap-y-1.5 overflow-y-auto overscroll-contain sm:grid-cols-2 ${
      ordered.length > 12 ? 'h-56 [contain:strict]' : 'max-h-56'}`}>
      {ordered.map((ref, index) => {
        const machine = byRef.get(ref);
        const checked = index < refs.length;
        // A legacy name and the registration UID can coexist in a saved selection.
        const key = machine && !selected.has(machine.uid) ? machine.uid : ref;
        return <div key={key} className="flex min-w-0 flex-wrap items-center gap-2">
          <MachineChoice id={ref} machine={machine}
            rank={checked ? index + 1 : 0} toggle={toggle}/>
          {checked && index > 0 && <button type="button" className="min-h-10 px-2 text-[var(--accent)]" onClick={() =>
            edit('placement_machines', moveItem(refs, index, index - 1))}>{t('v1.placement.moveUp')}</button>}
        </div>;
      })}
    </div>
  </fieldset>;
});
