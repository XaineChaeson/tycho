import { createContext, useContext, useState } from 'react';
import { Link } from 'react-router';
import type { AccountsAndMachines, Machine, Task } from '@/lib/types';
import { isLiveMachine } from '../compute/machine-status';
import { nodeVersion, placementLimit } from './node-version';
import { publicWaitText, versionTargets } from './task-wait';
import { useWorkCopy } from './work-copy';

export const VersionContext = createContext<{
  page?: AccountsAndMachines;
  denied: boolean;
  writable: boolean;
  lead: string | null;
  request: (task: Task) => Promise<string | null>;
} | null>(null);

const action = 'inline-flex min-h-6 items-center font-medium text-[var(--link)] underline underline-offset-2 pointer-coarse:min-h-11 max-[839px]:min-h-11';

export function VersionOptions({ task, page }: { task: Task; page?: AccountsAndMachines }) {
  const context = useContext(VersionContext);
  const copy = useWorkCopy();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const targets = versionTargets(task);
  if (!targets.length) return null;
  const fleet = context ? context.page : page;
  const rows = targets.map(id => {
    const candidates = fleet?.machines?.filter(m => m.id === id && m.node && isLiveMachine(m));
    const machine = candidates?.length === 1 ? candidates[0] : undefined;
    return { id, machine, facts: machine && nodeVersion(machine, fleet?.host_version, copy) };
  });
  const limit = placementLimit(task, copy);
  const ask = context?.writable && (task.lead_id ?? null) === context.lead && !limit
    && rows.every(row => row.machine?.uid && row.facts?.name && !row.facts.matched);
  async function request() {
    if (!context || busy) return;
    setBusy(true);
    try { setError(await context.request(task)); }
    finally { setBusy(false); }
  }
  function destination(machine: Machine, name: string) {
    const tab = machine.pool_id ? 'pools' : 'machines';
    return <Link className={action} aria-label={copy('version.go', { name })}
      state={{ versionUid: machine.uid }} to={'/compute?tab=' + tab + '&machine=' + encodeURIComponent(machine.id) + '&check=version'}>
      {name} · {copy('version.link')}
    </Link>;
  }
  return <div data-slot="version-options" className="min-w-0 text-xs leading-relaxed text-[var(--fg-secondary)] [overflow-wrap:anywhere]">
    {context?.denied ? <span>{copy('version.noAccess')}</span> : <>
      {rows.map(({id, machine, facts}) => (
        <div key={id}>
          {machine && facts ? <>
            <div className="flex flex-wrap items-baseline gap-x-2">
              {machine.uid && facts.name && !facts.matched ? destination(machine, facts.name) : facts.name}
              <span className="tabular-nums">{facts.pair}</span>
            </div>
            <span>{facts.mode} · {facts.reason}</span>
            {!machine.uid && <div>{copy('version.unavailable')}</div>}
          </> : <span>{publicWaitText(id)} · {copy(fleet ? 'version.unavailable' : 'version.checking')}</span>}
        </div>
      ))}
      {error === copy('version.changed') ? null : limit ? <span>{limit}</span> : ask
        ? <button type="button" className={action + ' cursor-pointer'} disabled={busy} onClick={request}>{copy('version.request')}</button>
        : context && !context.writable ? <span>{copy('version.ro')}</span> : null}
      {error && <p role="alert">{error}</p>}
    </>}
  </div>;
}
