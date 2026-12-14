import { Select } from '@/components/ui/select';
import { useId, useMemo, useRef, useState } from 'react';
import { useI18n } from '@/lib/i18n';
import { providerLabelOf } from '@/lib/logical-accounts';
import { routerCandidateReason } from '@shared/router-candidates.ts';
import { routerChoices } from '@/lib/project-router-accounts';
import type { Machine, Placement, Project } from '@/lib/types';
import { humanizeDisplayPath } from '../primitives';
import { machineDisplayLabel, PlacementFields, revealFocused } from './placement-fields';
import { RepairSlot, useResultLink, useRepairFleet } from './router-repair';

type Binding = { account: string | null; tier: string | null };
type Props = Binding & {
  agent: Project;
  lead?: string | true;
  savedAccount?: string | null;
  placement: Placement;
  machines: Machine[];
  host?: string | null;
  disabled: boolean;
  edit: <K extends keyof Placement>(key: K, value: Placement[K]) => void;
  onChange: (value: Binding) => void;
};

const selectClass = 'min-h-10 whitespace-normal wrap-anywhere py-1.5 text-xs leading-6';

function revealSelect(event: React.SyntheticEvent) {
  if (event.target instanceof HTMLSelectElement) revealFocused(event.target);
}

export function RouterFields({agent, lead, savedAccount, placement, machines, host, account, tier, disabled, edit, onChange}: Props) {
  const {t} = useI18n();
  const generated = useId();
  const updates = useRepairFleet();
  const {watchResult, link} = useResultLink();
  const field = lead ? generated : 'v1-agent-router-account';
  const input = useRef<HTMLSelectElement>(null);
  const priorTier = useRef<string | null>(null);
  const [expanded, setExpanded] = useState(false);
  const inherited = t(lead ? 'w3b.agent.inherit' : 'v1b3.agentSettings.routerAccountDefault');
  const {placement_mode:mode, placement_machines:refs, local_access:access} = placement;
  const byRef = useMemo(() => {
    const index = new Map<string, Machine>();
    for (const machine of machines) index.set(machine.id, machine).set(machine.uid, machine);
    return index;
  }, [machines]);
  const binding = account === null ? agent.router_inheritance?.[lead ? 'lead' : 'router'] : null;
  const own = (lead ? savedAccount : agent.router?.account) ?? null;
  const inherit = binding ? {...binding, lead_id:lead ?? null, own} : undefined;
  const candidates = agent.router_candidates;
  // Only individual logins change reachability with placement. Subscription labels follow the host snapshot.
  const options = useMemo(() => routerChoices(candidates).map((c, index) => {
    const provider = providerLabelOf(c.executor);
    const local = c.machine_refs[0];
    const name = humanizeDisplayPath(c.name);
    const label = c.subscription ? t('v1.agentSettings.followSubscription', {name:provider + ' · ' + name})
      : [provider, local && c.name.startsWith(local + '/') ? '' : name, local && t('v1.router.unverified', {number:index + 1})].filter(Boolean).join(' · ');
    const render = (reason: string | null) =>
      <option key={c.id} value={c.id} disabled={!!c.blocked_reason}>{label}{reason ? ' · ' + reason : ''}</option>;
    return {candidate:c, label, render, option:render(c.subscription ? c.blocked_reason ?? null : c.reason)};
  }), [candidates, t]);
  const choice = options.find(o => o.candidate.id === (account ?? binding?.account));
  const saved = !choice && account ? candidates?.find(c => c.id === account) : undefined;
  const selected = choice?.candidate ?? saved;
  const group = account && !choice ? candidates?.find(c => c.subscription && c.member_ids?.includes(account))
    : account && selected?.subscription ? selected : undefined;
  const label = choice?.label ?? (saved && t('v1.router.fixed', {
    name:providerLabelOf(saved.executor) + ' · ' + humanizeDisplayPath(group?.name || (saved.machine_refs.length ? providerLabelOf(saved.executor) : saved.name)),
  }));
  const reason = selected ? routerCandidateReason(selected, mode, refs) : null;
  const stale = account && (!selected || reason) ? account : null;
  const preview = binding && selected && !reason &&
    (selected.subscription ? selected.member_ids?.length : !selected.machine_refs.length) ? binding : null;
  const pinned = saved && group && byRef.get(saved.machine_refs[0] ?? '');
  const info = preview && label ? t(preview.source === 'project' ? 'v1.router.project' : 'v1.router.global', {name:label})
    : stale ? reason ?? t('v1.agentSettings.staleAccountHint')
    : account && label && !selected?.subscription ? group ? label : t('v1.router.individual', {name:label})
    : null;
  // Only active repairs need cancelling when the draft or project permissions change.
  const scope = useMemo(() => ({}), [agent.id, lead, own, account, tier, mode, refs, access, placement.offline_policy,
    agent.login_mode, agent.logins, agent.machines, agent.grants, binding?.account, binding?.tier, binding?.source]);
  const targets = new Map<string, {ref:string; position:number}>();
  for (const [index, ref] of (mode === 'host' ? [host] : refs).entries()) {
    if (!ref) continue;
    const key = byRef.get(ref)?.uid ?? ref;
    if (!targets.has(key)) targets.set(key, {ref, position:index + 1});
  }
  function target(machine?: Machine) {
    if (!machine || !selected || stale || !(account || preview)) return null;
    const { node, uid } = machine;
    const local = selected.machine_refs.length > 0;
    if (local && !selected.subscription && !selected.machine_refs.includes(machine.id) && !selected.machine_refs.includes(uid)) return null;
    const allowed = (!agent.machines.length && !agent.machines_gone) || agent.machines.some(m => m.uid === uid);
    const member = allowed && (node?.connected || agent.login_mode !== 'all')
      ? machine.logins?.find(login => login.executor === selected.executor) : undefined;
    const matched = Boolean(member?.id && (selected.member_ids?.includes(member.id) ?? selected.id === member.id));
    const blocked = !allowed || (node?.scope?.executors && !node.scope.executors.includes(selected.executor)) ||
      (local && agent.login_mode !== 'all' && !matched && (!member?.id || !agent.logins.includes(member.id)));
    const upgrade = node?.connected && mode === 'machine' &&
      (!node.capabilities?.lead_turns || (access === 'controller' && !node.capabilities.controller_turns));
    if (blocked || upgrade) return machineDisplayLabel(machine) + ' · ' + t(blocked ? 'v1.router.scope' : 'v1.router.upgrade');
    return {updates, selected, inherit, scope, placement, projectId:agent.id, machine, login:member, matched, disabled};
  }
  function choose(value: string) {
    if (!value) priorTier.current = tier;
    onChange({account:value || null, tier:value ? (account ? tier : tier ?? priorTier.current) : null});
    setExpanded(false);
  }
  return <fieldset disabled={disabled} className="router-fields min-w-0 wrap-anywhere" onFocus={revealSelect} onChange={revealSelect}>
    <div className="flex min-w-0 flex-col gap-3 @container">
      <div className="grid min-w-0 gap-3 @lg:grid-cols-[minmax(0,2fr)_minmax(12rem,1fr)]">
        <div className="grid min-w-0 content-start gap-1.5">
          <label htmlFor={field} className="font-medium">{t(lead ? 'w3b.agent.targetAccount' : 'v1b3.agentSettings.routerAccountLabel')}</label>
          <Select ref={input} id={field} name="router_account" value={account ?? ''} className={selectClass + ' focus:transition-shadow'}
            aria-describedby={info ? field + '-info' : undefined} onChange={e => choose(e.target.value)}>
            <option value="">{inherited}</option>
            {stale && <option value={stale} disabled>{t('v1.agentSettings.staleAccount', {
              name:label ?? t(stale.startsWith('subscription:') ? 'v1.agentSettings.savedSubscription' : 'v1.router.savedLogin'),
            })}</option>}
            {saved && !stale && <option value={saved.id}>{label}</option>}
            {options.map(({candidate, option, render}) => {
              if (candidate.id === stale) return null;
              if (candidate.subscription) return option;
              const next = candidate === selected ? reason : routerCandidateReason(candidate, mode, refs);
              return next === candidate.reason ? option : render(next);
            })}
          </Select>
          {typeof CSS !== 'undefined' && CSS.supports && !CSS.supports('appearance: base-select') &&
            <details><summary className="min-h-10 py-2">{t('v1.router.showNames')}</summary>
              {options.map(({candidate:c,label}) => <button type="button" key={c.id} disabled={!!c.blocked_reason}
                className="block min-h-10 w-full py-2 text-start" onClick={e => {
                  e.currentTarget.closest('details')!.open = false;
                  choose(c.id);
                  input.current?.focus();
                }}>{label}</button>)}
            </details>}
        </div>
        <label className="grid min-w-0 content-start gap-1.5">
          <span>{t(lead ? 'w3b.agent.targetTier' : 'v1b3.agentSettings.routerTierLabel')}</span>
          <Select id={lead ? undefined : 'v1-agent-router-tier'} name="router_tier" disabled={!!preview} value={tier ?? ''} className={selectClass}
            onChange={e => onChange({account, tier:e.target.value || null})}>
            <option value="">{preview?.tier ? t(preview.tier === 'light' ? 'v1.dispatch.tierLight' : 'v1.dispatch.tierStandard') : inherited}</option>
            <option value="standard">{t('v1.dispatch.tierStandard')}</option>
            <option value="light">{t('v1.dispatch.tierLight')}</option>
          </Select>
        </label>
      </div>
      {(info || account) && <div className="flex min-w-0 flex-wrap items-center gap-x-3 text-[var(--fg-secondary)]">
        {info && <p id={field + '-info'} role="status" className="min-w-0 text-balance leading-relaxed">
          {pinned && machineDisplayLabel(pinned) + ' · '}{info}
        </p>}
        {stale && <button type="button" className="min-h-10 font-medium text-[var(--accent)]"
          onClick={() => {choose(''); input.current?.focus();}}>{t('v1.agentSettings.restoreInheritance')}</button>}
        {!!group?.member_ids?.length && <button type="button" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}
          className="min-h-10 text-[var(--accent)]">{t('v1.router.pin')}</button>}
        {account && expanded && group && <Select name="router_pin" wrapperClassName="w-full" aria-label={t('v1.router.pin')} className={selectClass} value={account}
          onChange={e => {choose(e.target.value); input.current?.focus();}}>
          <option value={group.id}>{t('v1.agentSettings.followSubscription', {name:group.name})}</option>
          {candidates?.filter(c => group.member_ids?.includes(c.id)).map(c => {
            const machine = byRef.get(c.machine_refs[0] ?? '');
            return <option key={c.id} value={c.id}>{machine ? machineDisplayLabel(machine) : humanizeDisplayPath(c.name)}</option>;
          })}
        </Select>}
      </div>}
      <PlacementFields byRef={byRef} shown={placement} machines={machines} edit={edit}>
        {Array.from(targets.values(), ({ref, position}) => {
          const machine = byRef.get(ref);
          return <RepairSlot key={JSON.stringify([agent.id, lead, mode, ref, account, tier])}
            position={position} machine={machine} watchResult={watchResult} row={target(machine)}/>;
        })}
      </PlacementFields>
    </div>
    {link}
  </fieldset>;
}
