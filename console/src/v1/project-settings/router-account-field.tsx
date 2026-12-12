import { useQueryClient, useIsFetching } from '@tanstack/react-query';
import { accountsQuery } from '@/lib/queries';
import { useId, useMemo, useRef, useState } from 'react';
import { useI18n } from '@/lib/i18n';
import { providerLabelOf } from '@/lib/logical-accounts';
import { projectRouterAccounts } from '@/lib/project-router-accounts';
import type { Machine, Placement, Project, RouterCandidate } from '@/lib/types';
import { humanizeDisplayPath } from '../primitives';
import { machineDisplayLabel, PlacementFields } from './placement-fields';
import { RouterRepair } from './router-repair';

type Binding = { account: string | null; tier: string | null };
type Props = Binding & {
  agent: Project;
  lead?: boolean;
  placement: Placement;
  machines: Machine[];
  host?: string | null;
  disabled: boolean;
  edit: <K extends keyof Placement>(key: K, value: Placement[K]) => void;
  onChange: (value: Binding) => void;
};

const selectClass = 'min-h-10 min-w-0 w-full rounded-[var(--radius-v1-sm)] border border-[var(--border-input)] bg-[var(--surface-elevated)] px-2.5 py-1.5 text-xs text-[var(--fg-primary)] focus-visible:outline-2 focus-visible:outline-[var(--accent-focus)]';

function RefreshMachine() {
  const {t} = useI18n();
  const client = useQueryClient();
  const filter = {queryKey:accountsQuery.queryKey, exact:true};
  const pending = useIsFetching(filter);
  return <button type="button" disabled={pending > 0} className="min-h-10 text-[var(--accent)]"
    onClick={() => void client.invalidateQueries(filter)}>{t(pending ? 'mach.repair.verifying' : 'mach.repair.refresh')}</button>;
}

function Target({agent, placement, machine, selected, disabled}: Pick<Props,'agent'|'placement'|'disabled'> & {
  machine: Machine; selected: RouterCandidate;
}) {
  const {t} = useI18n();
  const { node, uid } = machine;
  const remote = placement.placement_mode === 'machine';
  const member = machine.logins?.find(login => login.executor === selected.executor);
  const local = selected.machine_refs.length > 0;
  const restricted = agent.machines.length > 0 || !!agent.machines_gone;
  const allowed = !restricted || agent.machines.some(m => m.uid === uid);
  const matched = !local || Boolean(member?.id && (selected.member_ids ?? [selected.id]).includes(member.id));
  const blocked = !allowed || (local && agent.login_mode !== 'all' && !matched && (!member?.id || !agent.logins.includes(member.id)));
  const problem = blocked ? t('v1.router.scope')
    : !node?.connected ? t('v1.router.offline')
    : remote && (!node.capabilities?.lead_turns || (placement.local_access === 'controller' && !node.capabilities.controller_turns))
      ? t('v1.router.upgrade') : null;
  if (problem) return <p role="status">{machineDisplayLabel(machine)} · {problem}{' '}
    {allowed && !blocked && !node?.connected && <RefreshMachine/>}</p>;
  return <RouterRepair projectId={agent.id} machine={machine} executor={selected.executor}
    verified={selected.subscription === true} needLogin={local} matched={matched} disabled={disabled}/>;
}

export function RouterFields({agent, lead, placement, machines, host, account, tier, disabled, edit, onChange}: Props) {
  const {t} = useI18n();
  const generated = useId();
  const field = lead ? generated : 'v1-agent-router-account';
  const input = useRef<HTMLSelectElement>(null);
  const priorTier = useRef<string | null>(null);
  const [expanded, setExpanded] = useState(false);
  const inherited = t(lead ? 'w3b.agent.inherit' : 'v1b3.agentSettings.routerAccountDefault');
  const choices = projectRouterAccounts(agent, placement, account);
  const selected = choices.find(c => c.id === account);
  const stale = account && (!selected || selected.reason);
  const targets = placement.placement_mode === 'host' ? [host] : placement.placement_machines;
  const byRef = useMemo(() => new Map(machines.flatMap(m => [[m.id,m], [m.uid,m]] as const)), [machines]);
  const group = choices.find(c => c.subscription && (c === selected || (account && c.member_ids?.includes(account))));
  const pins = expanded && group ? agent.router_candidates?.filter(c => group.member_ids?.includes(c.id)) : [];
  const saved = !lead && agent.router?.account === account ? agent.router.account_name : null;
  function label(c: RouterCandidate) {
    const name = humanizeDisplayPath(c.name);
    if (c.subscription) return t('v1.agentSettings.followSubscription', {name:providerLabelOf(c.executor) + ' · ' + name});
    const machine = byRef.get(c.machine_refs[0] ?? '');
    if (machine && !c.name.startsWith(machine.id + '/')) return machineDisplayLabel(machine) + ' · ' + name;
    return name + (machine ? '' : ' · ' + providerLabelOf(c.executor));
  }
  function choose(value: string) {
    if (!value) priorTier.current = tier;
    onChange({account:value || null, tier:value ? (account ? tier : tier ?? priorTier.current) : null});
    setExpanded(false);
  }
  return <fieldset disabled={disabled} className="min-w-0 wrap-anywhere">
    <div className="flex min-w-0 flex-col gap-3">
      <div className="grid min-w-0 gap-3 sm:grid-cols-[minmax(0,2fr)_minmax(0,1fr)]">
        <div className="grid min-w-0 content-start gap-1.5">
          <label htmlFor={field} className="font-medium">{t(lead ? 'w3b.agent.targetAccount' : 'v1b3.agentSettings.routerAccountLabel')}</label>
          <select ref={input} id={field} name="router_account" value={account ?? ''} className={selectClass}
            aria-describedby={account ? field + '-info' : undefined} onChange={e => choose(e.target.value)}>
            <option value="">{inherited}</option>
            {stale && account && <option value={account} disabled>{t('v1.agentSettings.staleAccount', {
              name:humanizeDisplayPath(saved || selected?.name || (account.startsWith('subscription:') ? t('v1.agentSettings.savedSubscription') : account)),
            })}</option>}
            {choices.map(c => stale && c === selected ? null :
              <option key={c.id} value={c.id} disabled={!!c.blocked_reason}>
                {label(c)}{c.reason ? ' · ' + c.reason : ''}
              </option>)}
          </select>
        </div>
        <label className="grid min-w-0 content-start gap-1.5">
          <span>{t(lead ? 'w3b.agent.targetTier' : 'v1b3.agentSettings.routerTierLabel')}</span>
          <select id={lead ? undefined : 'v1-agent-router-tier'} name="router_tier" value={tier ?? ''} className={selectClass}
            onChange={e => onChange({account, tier:e.target.value || null})}>
            <option value="">{inherited}</option>
            <option value="standard">{t('v1.dispatch.tierStandard')}</option>
            <option value="light">{t('v1.dispatch.tierLight')}</option>
          </select>
        </label>
      </div>
      {account && <div className="flex min-w-0 flex-wrap items-center gap-x-3 text-[var(--fg-secondary)]">
        <p role="status" id={field + '-info'} className="min-w-0 leading-relaxed">
          {stale ? selected?.reason ?? t('v1.agentSettings.staleAccountHint')
            : selected && (selected.subscription ? humanizeDisplayPath(selected.name) + ' · ' + providerLabelOf(selected.executor)
              : t(group ? 'v1.router.fixed' : 'v1.router.individual', {name:label(selected)}))}
        </p>
        {stale && <button type="button" className="min-h-10 font-medium text-[var(--accent)]"
          onClick={() => {choose(''); input.current?.focus();}}>{t('v1.agentSettings.restoreInheritance')}</button>}
        {!!group?.member_ids?.length && <button type="button" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}
          className="min-h-10 text-[var(--accent)]">{t('v1.router.pin')}</button>}
        {expanded && group && <select aria-label={t('v1.router.pin')} className={selectClass} value={account}
          onChange={e => {choose(e.target.value); input.current?.focus();}}>
          <option value={group.id}>{label(group)}</option>
          {pins?.map(c => <option key={c.id} value={c.id}>{label(c)}</option>)}
        </select>}
      </div>}
      <PlacementFields byRef={byRef} shown={placement} machines={machines} edit={edit}>
        {selected && !stale && targets.map(ref => {
          const machine = ref && byRef.get(ref);
          if (machine && !selected.subscription && selected.machine_refs.length &&
              !selected.machine_refs.includes(machine.id) && !selected.machine_refs.includes(machine.uid)) return null;
          return machine ? <Target key={JSON.stringify([agent.id,account,machine.uid])} agent={agent}
            placement={placement} selected={selected} machine={machine} disabled={disabled}/> : null;
        })}
      </PlacementFields>
    </div>
  </fieldset>;
}
