import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { post, put, messageOf } from '@/lib/api';
import { useI18n } from '@/lib/i18n';
import { isPermanentActiveMachine } from '@/lib/machines';
import { accountsQuery } from '@/lib/queries';
import type { Project, ProjectLead } from '@/lib/types';
import { Inspector } from '../inspector';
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

type Fields = Pick<ProjectLead, 'name' | 'charter' | 'placement_mode' | 'placement_machines' | 'offline_policy' |
  'wiki_prefixes' | 'grants_override' | 'default_source_id' | 'default_machine_id' | 'default_pool_id' |
  'router_account' | 'router_tier' | 'dormant_after_days' | 'pinned'>;
const empty: Fields = { name:'', charter:'', placement_mode:'host', placement_machines:[], offline_policy:'queue',
  wiki_prefixes:[], grants_override:null, default_source_id:null, default_machine_id:null, default_pool_id:null,
  router_account:null, router_tier:null, dormant_after_days:null, pinned:false };
const inputClass = 'h-8 w-full rounded-[var(--radius-v1-sm)] border border-[var(--border-input)] bg-[var(--surface-elevated)] px-2.5 text-xs text-[var(--fg-primary)]';
const textareaClass = 'w-full rounded-[var(--radius-v1-sm)] border border-[var(--border-input)] bg-[var(--surface-elevated)] px-2.5 py-2 text-xs leading-5 text-[var(--fg-primary)]';
type Choice = {id:string; name:string};
function SelectField({label, value, options, onChange}: {label:string; value:string | null | undefined; options:Choice[]; onChange:(value:string)=>void}) {
  const {t} = useI18n();
  return <label className="grid gap-1.5 text-xs text-[var(--fg-secondary)]">
    <span>{label}</span>
    <select className={inputClass} value={value ?? ''} onChange={e=>onChange(e.target.value)}>
      {value && !options.some(o=>o.id===value) && <option value={value}>{t('w3b.agent.unavailable')}</option>}
      {options.map(o=><option key={o.id} value={o.id}>{o.name}</option>)}
    </select>
  </label>;
}

export function LeadEditor({ agent, lead, onClose, onSaved }: {
  agent: Project; lead: ProjectLead | null; onClose:()=>void; onSaved:(result:ProjectLead)=>Promise<void>;
}) {
  const { t } = useI18n();
  const { data } = useQuery(accountsQuery);
  const base: Fields = {...empty, ...lead};
  const [patch, setPatch] = useState<Partial<Fields>>({});
  const [prefixes, setPrefixes] = useState((base.wiki_prefixes ?? []).join(', '));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const shown = {...base,...patch};
  const dirty = Object.keys(patch).length > 0;
  function edit<K extends keyof Fields>(key:K, value:Fields[K]) {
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
  const routers = [...(data?.accounts ?? []).filter(a=>a.can_route).map(a=>({id:a.id, name:humanizeDisplayPath(a.name)})),
    ...machines.flatMap(m=>(m.logins ?? []).filter(l=>l.configured && l.can_route && l.id).map(l=>({
      id:l.id!, name:`${machineDisplayLabel(m)} · ${humanizeDisplayPath(l.name)}`,
    })))];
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
        <SelectField label={t('w3b.agent.targetAccount')} value={shown.router_account} options={[inherited,...routers]} onChange={v=>edit('router_account',v || null)}/>
        <SelectField label={t('w3b.agent.targetTier')} value={shown.router_tier} options={[inherited,{id:'standard',name:t('v1.dispatch.tierStandard')},{id:'light',name:t('v1.dispatch.tierLight')}]} onChange={v=>edit('router_tier',v || null)}/>
      </div>
      <details className="border-t border-[var(--border-subtle)] pt-3">
        <summary className="cursor-pointer py-1 text-xs font-medium text-[var(--fg-primary)]">{t('w3b.agent.advancedLead')}</summary>
        <div className="grid gap-3.5 pt-3">
          <SelectField label={t('proj.leads.fieldPlacement')} value={shown.placement_mode}
            options={[{id:'host',name:t('proj.leads.fieldPlacementHost')},{id:'machine',name:t('proj.leads.fieldPlacementMachine')}]}
            onChange={v=>edit('placement_mode',v as Fields['placement_mode'])}/>
          {shown.placement_mode==='machine' && <>
            <fieldset className="grid gap-1.5 rounded-[var(--radius-v1-sm)] border border-[var(--border-subtle)] bg-[var(--surface-subtle)] p-3">
              <legend className="px-1 text-xs font-medium text-[var(--fg-primary)]">{t('proj.leads.fieldMachines')}</legend>
              {machines.map(m=>{
                const held=shown.placement_machines.find(id=>id===m.id || id===m.uid);
                return <label key={m.uid} className="inline-flex cursor-pointer items-center gap-2 py-0.5 text-xs text-[var(--fg-primary)]">
                  <input type="checkbox" className="accent-[var(--cta-bg)]" checked={Boolean(held)} onChange={e=>
                    edit('placement_machines',e.target.checked ? [...shown.placement_machines,m.id] : shown.placement_machines.filter(id=>id!==held))}/>
                  <span>{machineDisplayLabel(m)}</span>
                  {held ? <span className="font-mono text-[11px] text-[var(--fg-tertiary)] tabular-nums">#{shown.placement_machines.indexOf(held)+1}</span> : null}
                </label>;
              })}
            </fieldset>
            <SelectField label={t('proj.leads.fieldOfflinePolicy')} value={shown.offline_policy}
              options={[{id:'queue',name:t('proj.leads.offlineQueue')},{id:'fallback_host',name:t('proj.leads.offlineFallback')}]}
              onChange={v=>edit('offline_policy',v as Fields['offline_policy'])}/>
          </>}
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
