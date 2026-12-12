import { RouterModelFields } from './router-model-fields';
import { RouterAccountField } from './router-account-field';
import { projectRouterAccounts } from '@/lib/project-router-accounts';
import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { post, put, messageOf } from '@/lib/api';
import { useI18n } from '@/lib/i18n';
import { isPermanentActiveMachine } from '@/lib/machines';
import { accountsQuery } from '@/lib/queries';
import type { Project, ProjectLead, Placement } from '@/lib/types';
import { Inspector } from '../inspector';
import { PlacementFields, machineDisplayLabel, SelectField } from './placement-fields';
export { machineDisplayLabel } from './placement-fields';
import { humanizeDisplayPath } from '../primitives';

type Fields = Pick<ProjectLead, 'name' | 'charter' | 'placement_mode' | 'placement_machines' | 'offline_policy' | 'local_access' |
  'wiki_prefixes' | 'grants_override' | 'default_source_id' | 'default_machine_id' | 'default_pool_id' |
  'router_account' | 'router_tier' | 'dormant_after_days' | 'pinned'> & {router_model?: import('@shared/router-model.ts').RouterModel | null};
const empty: Fields = { name:'', charter:'', placement_mode:'host', placement_machines:[], offline_policy:'queue', local_access:'readonly',
  wiki_prefixes:[], grants_override:null, default_source_id:null, default_machine_id:null, default_pool_id:null,
  router_account:null, router_tier:null, dormant_after_days:null, pinned:false };
const inputClass = 'h-8 w-full rounded-[var(--radius-v1-sm)] border border-[var(--border-input)] bg-[var(--surface-elevated)] px-2.5 text-xs text-[var(--fg-primary)]';
const textareaClass = 'w-full rounded-[var(--radius-v1-sm)] border border-[var(--border-input)] bg-[var(--surface-elevated)] px-2.5 py-2 text-xs leading-5 text-[var(--fg-primary)]';
export function LeadEditor({ agent, lead, onClose, onSaved }: {
  agent: Project; lead: ProjectLead | null; onClose:()=>void; onSaved:(result:ProjectLead)=>Promise<void>;
}) {
  const { t } = useI18n();
  const { data } = useQuery(accountsQuery);
  const base: Fields = {...empty, ...lead, router_model:lead?.model_view?.selection ?? null};
  const [patch, setPatch] = useState<Partial<Fields>>({});
  const [prefixes, setPrefixes] = useState((base.wiki_prefixes ?? []).join(', '));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const shown = {...base,...patch};
  const dirty = Object.keys(patch).length > 0;
  function edit<K extends keyof Placement>(key: K, value: Placement[K]): void;
  function edit<K extends keyof Fields>(key: K, value: Fields[K]): void;
  function edit(key: keyof Fields, value: Fields[keyof Fields]) {
    setError(null);
    setPatch(prev=>{
      const next={...prev,[key]:value};
      if (JSON.stringify(value)===JSON.stringify(base[key])) delete next[key];
      return next;
    });
  }
  function discard() {
    setPatch({});
    setPrefixes((base.wiki_prefixes ?? []).join(', '));
    setError(null);
  }
  const path='/api/projects/'+encodeURIComponent(agent.id)+'/leads';
  async function save() {
    if (busy || !dirty) return;
    if (!shown.name.trim()) {
      setError(t('acct.alias.emptyError'));
      return;
    }
    if (shown.placement_mode === 'machine' && !shown.placement_machines.length) {
      setError(t('know.catalog.selectMachineHint'));
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const result = lead ? await put<{lead:ProjectLead}>(path+'/'+encodeURIComponent(lead.id), patch)
        : await post<{lead:ProjectLead}>(path,patch);
      await onSaved(result.lead);
      onClose();
    } catch(err) {setError(humanizeDisplayPath(messageOf(err)));} finally {setBusy(false);}
  }
  const machines = (data?.machines ?? []).filter(isPermanentActiveMachine);
  const inherited = {id:'', name:t('w3b.agent.inherit')};
  const machineChoices = machines.map(m=>({id:m.id, name:machineDisplayLabel(m)}));
  const routers = projectRouterAccounts(agent, shown).map(c => {
    const machine = machines.find(m => c.machine_refs.includes(m.id));
    const label = humanizeDisplayPath(c.name);
    const name = c.subscription ? t('v1.agentSettings.followSubscription', {name:label}) : machine ? machineDisplayLabel(machine) + ' · ' + label : label;
    return { id: c.id, name: c.reason ? name + ' · ' + t(c.can_route ? 'v1.agentSettings.runtimeOutsideScope' : 'v1.agentSettings.runtimeWorkerOnly') : name,
      disabled: !!c.reason };
  });
  return <Inspector
    open
    title={lead ? t('proj.leads.sheetEditTitle') : t('v1b3.agentSettings.leadsAddBtn')}
    dirty={dirty}
    busy={busy}
    error={error}
    onClose={onClose}
    onSave={() => void save()}
    onDiscard={discard}
  >
    <div data-slot="v1-lead-editor" className="grid gap-4 text-xs">
      <p className="leading-5 text-[var(--fg-secondary)]">{t('v1b3.agentSettings.leadsDesc')}</p>
      <label className="grid gap-1.5 text-[var(--fg-secondary)]">
        <span className="font-medium text-[var(--fg-primary)]">{t('v1b3.agentSettings.leadsNameLabel')}</span>
        <input className={inputClass} name="lead-name" autoComplete="off" value={shown.name} onChange={e=>edit('name',e.target.value)}/>
      </label>
      <label className="grid gap-1.5 text-[var(--fg-secondary)]">
        <span className="font-medium text-[var(--fg-primary)]">{t('v1b3.agentSettings.leadsCharterLabel')}</span>
        <textarea className={textareaClass} name="lead-charter" rows={4} value={shown.charter} onChange={e=>edit('charter',e.target.value)}/>
      </label>
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
        <RouterAccountField label={t('w3b.agent.targetAccount')} inherited={inherited.name} value={shown.router_account}
          options={routers} onChange={v=>edit('router_account',v)}/>
        <SelectField label={t('w3b.agent.targetTier')} value={shown.router_tier} options={[inherited,{id:'standard',name:t('v1.dispatch.tierStandard')},{id:'light',name:t('v1.dispatch.tierLight')}]} onChange={v=>edit('router_tier',v || null)}/>
      </div>
      <RouterModelFields view={lead?.model_view} value={shown.router_model} disabled={busy}
        changed={Object.keys(patch).some(key=>['router_account','router_tier','placement_mode','placement_machines','offline_policy'].includes(key))}
        onChange={value=>edit('router_model',value)}/>
      <details className="border-t border-[var(--border-subtle)] pt-3">
        <summary className="cursor-pointer py-1 text-xs font-medium text-[var(--fg-primary)]">{t('w3b.agent.advancedLead')}</summary>
        <div className="grid gap-3.5 pt-3">
          <PlacementFields shown={shown} machines={machines} edit={edit}/>
          <label className="inline-flex cursor-pointer items-center gap-2 text-[var(--fg-primary)]">
            <input type="checkbox" className="accent-[var(--cta-bg)]" checked={shown.grants_override!=null}
              onChange={e=>edit('grants_override',e.target.checked ? [...agent.grants ?? []] : null)}/>
            <span>{t('w3b.agent.customGrants')}</span>
          </label>
          {shown.grants_override && <fieldset className="flex flex-wrap gap-3 rounded-[var(--radius-v1-sm)] border border-[var(--border-subtle)] bg-[var(--surface-subtle)] px-3 py-2">
            <legend className="sr-only">{t('proj.leads.fieldGrants')}</legend>
            {(['accept','integrate','release'] as const).map((id,i)=><label key={id} className="inline-flex cursor-pointer items-center gap-1.5 text-[var(--fg-primary)]">
              <input type="checkbox" className="accent-[var(--cta-bg)]"
                checked={shown.grants_override!.includes(id)} onChange={e=>edit('grants_override',e.target.checked ?
                  [...shown.grants_override!,id] : shown.grants_override!.filter(v=>v!==id))}/>
              <span>{t((['v1b3.agentSettings.grantAccept','v1b3.agentSettings.grantIntegrate','v1b3.agentSettings.grantRelease'] as const)[i]!)}</span>
            </label>)}
          </fieldset>}
          <label className="grid gap-1.5 text-[var(--fg-secondary)]">
            <span>{t('proj.leads.fieldPrefixes')}</span>
            <input className={inputClass} name="lead-wiki-prefixes" autoComplete="off" spellCheck={false} value={prefixes} onChange={e=>{
              setPrefixes(e.target.value);
              edit('wiki_prefixes', e.target.value.split(/[,，]/).map(s=>s.trim()).filter(Boolean));
            }}/>
          </label>
          <SelectField label={t('w3b.agent.defaultSource')} value={shown.default_source_id}
            options={[inherited,...agent.sources.map(s=>({id:s.id,name:humanizeDisplayPath(s.label || (s.kind==='repo'?s.url:s.path))}))]} onChange={v=>edit('default_source_id',v || null)}/>
          <SelectField label={t('w3b.agent.defaultMachine')} value={shown.default_machine_id} options={[inherited,...machineChoices]}
            onChange={v=>{edit('default_machine_id',v || null); if(v) edit('default_pool_id',null);}}/>
          <SelectField label={t('proj.leads.fieldDefaultPool')} value={shown.default_pool_id}
            options={[inherited,...(data?.pools ?? []).filter(p=>!p.project_ids || p.project_ids.includes(agent.id)).map(p=>({id:p.id,name:humanizeDisplayPath(p.name)}))]}
            onChange={v=>{edit('default_pool_id',v || null); if(v) edit('default_machine_id',null);}}/>
          <label className="grid gap-1.5 text-[var(--fg-secondary)]">
            <span>{t('proj.leads.fieldDormantDays')}</span>
            <input className={inputClass} name="lead-dormant-days" type="number" min={1}
              value={shown.dormant_after_days ?? ''} onChange={e=>edit('dormant_after_days',e.target.value ? Number(e.target.value) : null)}/>
          </label>
          <label className="inline-flex cursor-pointer items-center gap-2 text-[var(--fg-primary)]">
            <input className="accent-[var(--cta-bg)]" type="checkbox" checked={shown.pinned} onChange={e=>edit('pinned',e.target.checked)}/>
            <span>{t('proj.leads.fieldPinned')}</span>
          </label>
        </div>
      </details>
    </div>
  </Inspector>;
}
