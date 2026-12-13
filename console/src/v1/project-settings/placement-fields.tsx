import { memo, useLayoutEffect, useRef, useState } from 'react';
import { Select } from '@/components/ui/select';
import { moveItem } from '@/lib/projects';
import { useI18n } from '@/lib/i18n';
import type { Machine, Placement } from '@/lib/types';
import { humanizeDisplayPath, isBareUlid } from '../primitives';

export function machineDisplayLabel(machine: { id: string; host?: string | null; note?: string | null }): string {
  const names = [machine.id, machine.host, machine.note].map(value => value?.trim());
  return humanizeDisplayPath(names.find(name => name && !isBareUlid(name)) || names.find(Boolean) || '');
}

export function needsMachine(shown: Placement) {
  return shown.placement_mode === 'machine' && !shown.placement_machines.length;
}

type Choice = {id:string; name:string; disabled?:boolean};
export function SelectField({label, value, options, onChange}: {label:string; value:string | null | undefined; options:Choice[]; onChange:(value:string)=>void}) {
  const {t} = useI18n();
  return <label className="grid min-w-0 scroll-my-2 content-start gap-1.5 text-xs text-[var(--fg-secondary)]">
    <span>{label}</span>
    <Select className="min-h-10 text-balance whitespace-normal wrap-anywhere text-xs leading-6" value={value ?? ''} onChange={e=>onChange(e.target.value)}>
      {value && !options.some(o=>o.id===value) && <option value={value}>{t('w3b.agent.unavailable')}</option>}
      {options.map(o=><option key={o.id} value={o.id} disabled={o.disabled}>{o.name}</option>)}
    </Select>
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
    <PlacementControls mode={shown.placement_mode} policy={shown.offline_policy} access={shown.local_access} edit={edit}/>
    {shown.local_access === 'controller' && <p role="status" className="rounded-md bg-[var(--state-waiting-soft)] px-3 py-2 text-[var(--state-waiting)]">{t('v1.placement.warning')}</p>}
    {shown.placement_mode === 'machine' && <MachineList machines={machines} byRef={byRef} refs={shown.placement_machines} edit={edit}/>}
    {needsMachine(shown) && <p>{t('v1.placement.required')}</p>}
    {children}
  </div>;
}

const PlacementControls = memo(function PlacementControls({mode, policy, access, edit}: {
  mode: Placement['placement_mode']; policy: Placement['offline_policy']; access: Placement['local_access'];
  edit: <K extends keyof Placement>(key: K, value: Placement[K]) => void;
}) {
  const {t} = useI18n();
  return <div className="grid min-w-0 grid-cols-[repeat(auto-fit,minmax(min(100%,12rem),1fr))] gap-3">
    <SelectField label={t('proj.leads.fieldPlacement')} value={mode}
      options={[{id:'host',name:t('proj.leads.fieldPlacementHost')},{id:'machine',name:t('proj.leads.fieldPlacementMachine')}]}
      onChange={v=>edit('placement_mode',v as Placement['placement_mode'])}/>
    {mode === 'machine' && <SelectField label={t('proj.leads.fieldOfflinePolicy')} value={policy}
      options={[{id:'queue',name:t('proj.leads.offlineQueue')},{id:'fallback_host',name:t('proj.leads.offlineFallback')}]}
      onChange={v=>edit('offline_policy',v as Placement['offline_policy'])}/>}
    <SelectField label={t('v1.placement.access')} value={access}
      options={[{id:'readonly', name:t('v1.placement.readonly')},{id:'controller', name:t('v1.placement.controller')}]}
      onChange={value => edit('local_access', value as Placement['local_access'])}/>
  </div>;
});

export function revealFocused(input: HTMLElement | null, reason: 'focus' | 'keyboard' | 'update' = 'focus') {
  if (!input || input !== document.activeElement) return;
  // Native focus can leave the field name above the pane even when the value fits.
  const target = input.closest<HTMLElement>('[data-slot="placement-fields"] label') ?? input;
  const reveal = (item = target) => item.scrollIntoView({block:'nearest', inline:'nearest'});
  // Reveal keyboard focus before paint. A deferred correction can also undo a manual scroll.
  if (reason === 'keyboard') {
    const box = target.getBoundingClientRect();
    let clipped = box.top < 0 || box.bottom > window.innerHeight;
    for (let pane = target.parentElement; pane; pane = pane.parentElement) {
      if (pane.scrollHeight <= pane.clientHeight || !/auto|scroll/.test(getComputedStyle(pane).overflowY)) continue;
      if (box.height > pane.clientHeight) return reveal(input);
      const top = pane.getBoundingClientRect().top + pane.clientTop;
      if (box.top < top || box.bottom > top + pane.clientHeight) clipped = true;
    }
    if (clipped) reveal();
    return;
  }
  if (typeof IntersectionObserver === 'undefined') {
    if (reason === 'focus') reveal();
    return;
  }
  const observer = new IntersectionObserver(([entry]) => {
    observer.disconnect();
    if (!entry || entry.intersectionRatio === 1 || input !== document.activeElement) return;
    // A late status change must not pull someone back after they scrolled away.
    if (reason === 'focus' || entry.intersectionRect.height > 0) reveal();
  }, {threshold:1});
  observer.observe(target);
}

type Toggle = (input: HTMLInputElement, id: string) => void;
const MachineChoice = memo(function MachineChoice({id, machine, rank, toggle}: {
  id: string; machine?: Machine; rank: number; toggle: React.RefObject<Toggle>;
}) {
  const {t} = useI18n();
  return <label className="flex min-h-10 min-w-0 items-center gap-2 py-1 leading-normal">
    <input type="checkbox" className="scroll-my-1" checked={rank > 0}
      onFocus={event => { if (event.currentTarget.matches(':focus-visible')) revealFocused(event.currentTarget, 'keyboard'); }} onChange={event => toggle.current(event.currentTarget, id)}/>
    <span className="min-w-0 text-balance break-all">{machine ? machineDisplayLabel(machine) : t('w3b.agent.unavailable')}</span>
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
    revealFocused(moved.current);
    moved.current = null;
  });
  const selected = new Set(refs);
  // Keep the last cleared row next to the priorities. Moving a focused DOM node
  // back across the entire list forces the browser to blur and restore focus.
  const ordered = refs.slice();
  for (const {id, uid} of machines) {
    if (selected.has(id) || selected.has(uid)) continue;
    if (uid === cleared) ordered.splice(refs.length, 0, uid);
    else ordered.push(uid);
  }
  return <fieldset className="grid min-w-0 gap-1.5 rounded-[var(--radius-v1-sm)] border border-[var(--border-subtle)] bg-[var(--surface-subtle)] p-3">
    <legend className="px-1 text-xs text-balance font-medium text-[var(--fg-primary)]">{t('proj.leads.fieldMachines')}</legend>
    <div className="grid max-h-56 min-w-0 auto-rows-max gap-x-3 gap-y-1.5 overflow-y-auto overscroll-contain px-1 sm:grid-cols-2">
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
