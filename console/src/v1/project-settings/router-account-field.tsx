import { useQueryClient, useIsFetching } from '@tanstack/react-query';
import { accountsQuery } from '@/lib/queries';
import { Select } from '@/components/ui/select';
import { useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useI18n } from '@/lib/i18n';
import { providerLabelOf } from '@/lib/logical-accounts';
import { routerCandidateReason } from '@shared/router-candidates.ts';
import { routerChoices } from '@/lib/project-router-accounts';
import type { Machine, Placement, Project, RouterCandidate } from '@/lib/types';
import { humanizeDisplayPath } from '../primitives';
import { machineDisplayLabel, PlacementFields } from './placement-fields';
import { RouterRepair } from './router-repair';

type Binding = { account: string | null; tier: string | null };
type Props = Binding & {
  agent: Project;
  lead?: string | true;
  placement: Placement;
  machines: Machine[];
  host?: string | null;
  disabled: boolean;
  edit: <K extends keyof Placement>(key: K, value: Placement[K]) => void;
  onChange: (value: Binding) => void;
};

const selectClass = 'min-h-10 whitespace-normal wrap-anywhere leading-normal py-1.5 text-xs';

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
    {!blocked && !node?.connected && <RefreshMachine/>}</p>;
  return <RouterRepair selected={selected} placement={placement} projectId={agent.id} machine={machine} executor={selected.executor}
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
  const {placement_mode:mode, placement_machines:refs, local_access:access} = placement;
  const byRef = useMemo(() => new Map(machines.flatMap(m => [[m.id,m], [m.uid,m]] as const)), [machines]);
  const targets = new Set((mode === 'host' ? [host] : refs).map(ref => ref && byRef.get(ref)));
  const candidates = agent.router_candidates;
  const saved = candidates?.find(c => c.id === account);
  const group = saved?.subscription ? saved : candidates?.find(c => c.subscription && account && c.member_ids?.includes(account));
  const pin = saved && ((group && group !== saved) || !saved.can_route) ? saved.id : null;
  const pinnedName = pin ? group?.name : null;
  const choices = useMemo(() => routerChoices(candidates, pin).map((c, index) => {
    const provider = providerLabelOf(c.executor);
    const local = c.machine_refs[0];
    const alias = local && c.name.startsWith(local + '/') ? '' : humanizeDisplayPath(c.name);
    const label = c.subscription ? t('v1.agentSettings.followSubscription', {name:provider + ' · ' + humanizeDisplayPath(c.name)})
      : c.id === pin ? t('v1.router.fixed', {name:provider + ' · ' + humanizeDisplayPath(pinnedName || alias || provider)})
      : [provider, alias, local && t('v1.router.unverified', {number:index + 1})].filter(Boolean).join(' · ');
    return {...c, label};
  }), [candidates, pin, pinnedName, t]);
  const selected = choices.find(c => c.id === account);
  const reason = selected && routerCandidateReason(selected, mode, refs);
  const stale = account && (!selected || reason) ? account : null;
  const options = useMemo(() => choices.map(c => {
    if (c.id === stale) return null;
    const problem = routerCandidateReason(c, mode, refs);
    return <option key={c.id} value={c.id} disabled={!!c.blocked_reason}>{c.label}{problem ? ' · ' + problem : ''}</option>;
  }), [choices, stale, mode, refs]);
  const scope = JSON.stringify([agent.id, lead, account, tier, mode, refs, access, placement.offline_policy,
    agent.login_mode, agent.logins, agent.machines, agent.grants]);
  const form = useRef<HTMLFieldSetElement>(null);
  useLayoutEffect(() => {
    // A new save bar or a wrapped selection can shrink the visible scroll area.
    const active = document.activeElement;
    if (active instanceof HTMLSelectElement && form.current?.contains(active)) active.scrollIntoView({block:'nearest'});
  }, [account, tier, mode, access, placement.offline_policy]);
  function choose(value: string) {
    if (!value) priorTier.current = tier;
    onChange({account:value || null, tier:value ? (account ? tier : tier ?? priorTier.current) : null});
    setExpanded(false);
  }
  return <fieldset ref={form} disabled={disabled} className="router-fields min-w-0 wrap-anywhere"
    onFocus={e => {if (e.target instanceof HTMLSelectElement) e.target.scrollIntoView({block:'nearest'});}}>
    <div className="flex min-w-0 flex-col gap-3">
      <div className="grid min-w-0 gap-3 sm:grid-cols-[minmax(0,2fr)_minmax(0,1fr)]">
        <div className="grid min-w-0 content-start gap-1.5">
          <label htmlFor={field} className="font-medium">{t(lead ? 'w3b.agent.targetAccount' : 'v1b3.agentSettings.routerAccountLabel')}</label>
          <Select ref={input} id={field} name="router_account" value={account ?? ''} className={selectClass}
            aria-describedby={account && (stale || !selected?.subscription) ? field + '-info' : undefined} onChange={e => choose(e.target.value)}>
            <option value="">{inherited}</option>
            {stale && <option value={stale} disabled>{t('v1.agentSettings.staleAccount', {
              name:selected?.label ?? t(stale.startsWith('subscription:') ? 'v1.agentSettings.savedSubscription' : 'v1.router.savedLogin'),
            })}</option>}
            {options}
          </Select>
          {typeof CSS !== 'undefined' && CSS.supports && !CSS.supports('appearance: base-select') &&
            <details><summary className="min-h-10 py-2">{t('v1.router.showNames')}</summary>
              {choices.map(c => <button type="button" key={c.id} disabled={!!c.blocked_reason}
                className="block min-h-10 w-full py-2 text-start" onClick={e => {
                  e.currentTarget.closest('details')!.open = false;
                  choose(c.id);
                  input.current?.focus();
                }}>{c.label}</button>)}
            </details>}
        </div>
        <label className="grid min-w-0 content-start gap-1.5">
          <span>{t(lead ? 'w3b.agent.targetTier' : 'v1b3.agentSettings.routerTierLabel')}</span>
          <Select id={lead ? undefined : 'v1-agent-router-tier'} name="router_tier" value={tier ?? ''} className={selectClass}
            onChange={e => onChange({account, tier:e.target.value || null})}>
            <option value="">{inherited}</option>
            <option value="standard">{t('v1.dispatch.tierStandard')}</option>
            <option value="light">{t('v1.dispatch.tierLight')}</option>
          </Select>
        </label>
      </div>
      {account && <div className="flex min-w-0 flex-wrap items-center gap-x-3 text-[var(--fg-secondary)]">
        {(stale || !selected?.subscription) && <p role="status" id={field + '-info'} className="min-w-0 leading-relaxed">
          {stale ? reason ?? t('v1.agentSettings.staleAccountHint')
            : selected && (group ? selected.label : t('v1.router.individual', {name:selected.label}))}
        </p>}
        {stale && <button type="button" className="min-h-10 font-medium text-[var(--accent)]"
          onClick={() => {choose(''); input.current?.focus();}}>{t('v1.agentSettings.restoreInheritance')}</button>}
        {!!group?.member_ids?.length && <button type="button" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}
          className="min-h-10 text-[var(--accent)]">{t('v1.router.pin')}</button>}
        {expanded && group && <Select wrapperClassName="w-full" aria-label={t('v1.router.pin')} className={selectClass} value={account}
          onChange={e => {choose(e.target.value); input.current?.focus();}}>
          <option value={group.id}>{t('v1.agentSettings.followSubscription', {name:group.name})}</option>
          {candidates?.filter(c => group.member_ids?.includes(c.id)).map(c => {
            const machine = byRef.get(c.machine_refs[0] ?? '');
            return <option key={c.id} value={c.id}>{machine ? machineDisplayLabel(machine) : humanizeDisplayPath(c.name)}</option>;
          })}
        </Select>}
      </div>}
      <PlacementFields byRef={byRef} shown={placement} machines={machines} edit={edit}>
        {selected && !stale && Array.from(targets, machine => {
          if (machine && !selected.subscription && selected.machine_refs.length &&
              !selected.machine_refs.includes(machine.id) && !selected.machine_refs.includes(machine.uid)) return null;
          return machine ? <Target key={scope + machine.uid} agent={agent}
            placement={placement} selected={selected} machine={machine} disabled={disabled}/> : null;
        })}
      </PlacementFields>
    </div>
  </fieldset>;
}
