import { createContext, useContext, useState } from 'react';
import { Link } from 'react-router';
import type { AccountsAndMachines, Machine, Task } from '@/lib/types';
import { isLiveMachine } from '../compute/machine-status';
import { nodeVersion, placementLimit } from './node-version';
import { outputLimit, outputReading } from './node-output';
import { machineName, nodeWaitTargets, outputBinding, outputWait } from './task-wait';
import { useWorkCopy } from './work-copy';

export const NodeWaitContext = createContext<{
  page?: AccountsAndMachines;
  denied: boolean;
  writable: boolean;
  lead: string | null;
  request: (task: Task) => Promise<string | null>;
} | null>(null);

const action = 'inline-flex min-h-6 items-center font-medium text-[var(--link)] underline underline-offset-2 pointer-coarse:min-h-11 max-[839px]:min-h-11';

export function NodeWaitOptions({ task, page, hasRuns }: { task: Task; page?: AccountsAndMachines; hasRuns?: boolean }) {
  const context = useContext(NodeWaitContext);
  const copy = useWorkCopy();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const targets = nodeWaitTargets(task);
  if (!targets.length) return null;
  const output = outputWait(task);
  const fleet = context ? context.page : page;
  const rows = targets.map(id => {
    const candidates = fleet?.machines?.filter(m => m.id === id && m.node && isLiveMachine(m));
    const machine = candidates?.length === 1 ? candidates[0] : undefined;
    const reading = machine && output ? outputReading(machine) : null;
    const facts = machine && !output ? nodeVersion(machine, fleet?.host_version, copy) : null;
    return { id, machine, facts, reading, name: facts?.name ?? machineName(id) };
  });
  const limit = output ? outputLimit(task, copy, hasRuns) : placementLimit(task, copy);
  const canRequest = context?.writable && (task.lead_id ?? null) === context.lead;
  const ask = canRequest && !limit
    && rows.every(row => row.machine?.uid && row.name && !row.facts?.matched && row.reading !== 'output.ready');
  async function request() {
    if (!context || busy) return;
    setBusy(true);
    try { setError(await context.request(task)); }
    finally { setBusy(false); }
  }
  function destination(machine: Machine, name: string) {
    const tab = machine.pool_id ? 'pools' : 'machines';
    return <Link className={action} aria-label={copy(output ? 'output.go' : 'version.go', { name })}
      state={{ versionUid: machine.uid }} to={'/compute?tab=' + tab + '&machine=' + encodeURIComponent(machine.id) + (output ? '&check=output' : '&check=version')}>
      <span className="min-w-0">{name} <span className="whitespace-nowrap">· {copy(output ? 'output.link' : 'version.link')}</span></span>
    </Link>;
  }
  return <div data-slot={output ? 'output-options' : 'version-options'} className="min-w-0 text-xs leading-relaxed text-[var(--fg-secondary)] [overflow-wrap:anywhere]">
    {output && <span className="font-medium">{outputBinding(task, copy)} · </span>}
    {context?.denied ? <span>{copy(output ? 'output.noAccess' : 'version.noAccess')}</span> : <>
      {rows.map(({id, machine, facts, name, reading}) => output ? (
        <span key={id}>
          {machine?.uid && name ? destination(machine, name) : name ?? copy('version.unavailable')}
          <span className="block">{copy(reading ?? 'output.unknown')}{!machine?.uid && fleet && ' · ' + copy('version.unavailable')}</span>
        </span>
      ) : (
        <div key={id}>
          {machine && facts ? <>
            <div className="flex flex-wrap items-baseline gap-x-2">
              {machine.uid && facts.name && !facts.matched ? destination(machine, facts.name) : facts.name}
              <span className="tabular-nums">{facts.pair}</span>
            </div>
            <span>{facts.mode} · {facts.reason}</span>
            {!machine.uid && <div>{copy('version.unavailable')}</div>}
          </> : <span>{name} · {copy(fleet ? 'version.unavailable' : 'version.checking')}</span>}
        </div>
      ))}
      {error === copy('version.changed') ? null : limit ? <span>{limit}</span> : ask
        ? <button type="button" className={action + ' cursor-pointer'} disabled={busy} onClick={request}>{copy(output && task.output_target === 'fixed' ? 'output.unpin' : 'version.request')}</button>
        : context && !canRequest
          ? <span>{copy(output ? 'output.ro' : 'version.ro')}</span>
          : output && !context ? <span>{copy('output.how')}</span> : null}
      {error && <p role="alert">{error}</p>}
    </>}
  </div>;
}
