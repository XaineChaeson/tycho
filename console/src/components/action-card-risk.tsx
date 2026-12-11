import { useQuery } from '@tanstack/react-query';
import { useId, useState } from 'react';
import { accountsQuery, projectsQuery } from '@/lib/queries';
import { humanizeDisplayPath } from '@/v1/primitives';
import { CardForm, TargetSelect, control, label, targetParam, type Choice, type FormProps } from './action-card-fields';
import { useActionCardCopy } from './action-card-copy';

const targets = ['project','account','login','machine','pool'] as const;
type Target = typeof targets[number];

export function DeleteForm({card,submit}: FormProps) {
  const copy = useActionCardCopy();
  const fixedType = targets.find(t=>t === card.params.target || !!targetParam(card,t + '_id'));
  const [type,setType] = useState<Target | ''>(fixedType ?? '');
  const fixed = targetParam(card,type + '_id','id') || (type === 'project' ? card.project_id ?? '' : '');
  const [picked,setPicked] = useState('');
  const id = fixed || picked;
  const [typed,setTyped] = useState('');
  const errorId = useId();
  const fleet = useQuery({...accountsQuery,enabled:!!type && type !== 'project'});
  const projects = useQuery({...projectsQuery,enabled:type === 'project'});
  const data = fleet.data;
  const choices: Record<Target,readonly Choice[]> = {
    project:(projects.data ?? []).filter(p=>!card.project_id || p.id === card.project_id),
    account:data?.accounts ?? [],
    login:(data?.machines ?? []).flatMap(m=>(m.logins ?? []).flatMap(l=>l.id ? [{id:l.id,name:data?.login_aliases?.[l.id] ?? l.id}] : [])),
    machine:(data?.machines ?? []).map(m=>({id:m.id,name:m.host})), pool:data?.pools ?? [],
  };
  const names = type ? choices[type] : [];
  const name = names.find(c=>c.id===id)?.name;
  const readable = !!name && humanizeDisplayPath(name) === name;
  const matches = readable && name === typed;
  return <CardForm action={copy('deleteTarget')} disabled={!matches} send={()=>{
    if (type && matches) submit({target:type,[type + '_id']:id,confirm_name:typed});
  }}>
    <p className="secure-card-risk">{copy('deleteRisk')}</p>
    {!fixedType && <label className={label}>{copy('targetKind')}<select className={control} value={type}
      onChange={e=>{setType(e.target.value as Target);setPicked('');setTyped('');}}>
      <option value="">{copy('chooseTarget')}</option>{targets.map(t=><option key={t} value={t}>{copy(t)}</option>)}
    </select></label>}
    {type && !fixed && <TargetSelect title={copy('target')} choices={names} value={id} fixed={!!fixed} change={v=>{setPicked(v);setTyped('');}}/>}
    {fixedType && <p>{copy('targetKind')} · {copy(fixedType)}</p>}
    {readable && <label className={label}>{copy('typeName',{name})}<input className={control} autoComplete="off" spellCheck={false}
      aria-invalid={!!typed && !matches} aria-describedby={typed && !matches ? errorId : undefined} value={typed} onChange={e=>setTyped(e.target.value)} required/></label>}
    {typed && !matches && <p id={errorId} role="alert" className="action-card-error">{copy('nameMismatch')}</p>}
    {id && !readable && (data || projects.data) && <p>{copy('targetUnavailable')}</p>}
    {(projects.isError || fleet.isError) && <p role="alert" className="action-card-error">{copy('loadFailed')}</p>}
  </CardForm>;
}

export function IsolationForm({card,submit}: FormProps) {
  const copy = useActionCardCopy();
  const fleet = useQuery(accountsQuery);
  const fixed = targetParam(card,'machine_id','id');
  const [id,setId] = useState(fixed);
  const machines = fleet.data?.machines ?? [];
  const machine = machines.find(m=>m.id===id);
  const probe = machine?.node.isolation;
  const mechanisms = probe?.mechanisms.filter(m=>m !== 'none') ?? [];
  const [decision,setDecision] = useState('');
  const existing = machine?.node.isolation_trust;
  return <CardForm action={copy('saveTrust')} disabled={!decision || !probe?.startupProbe.bootId || !mechanisms.length || !machine}
    send={()=>{
      if (!machine || !probe) return;
      submit({machine_id:id,trust:{...existing,nodeId:machine.node.node_id,expectedBootId:probe.startupProbe.bootId,
        allowedMechanisms:existing?.allowedMechanisms.length ? existing.allowedMechanisms : mechanisms,trustedForExternalIsolation:decision === 'trust'}});
    }}>
    <p className="secure-card-risk">{copy('trustRisk')}</p>
    <TargetSelect title={copy('machine')} choices={machines.map(m=>({id:m.id,name:m.host}))} value={id} fixed={!!fixed} change={v=>{setId(v);setDecision('');}}/>
    <label className={label}>{copy('trustDecision')}<select className={control} value={decision} onChange={e=>setDecision(e.target.value)}>
      <option value="">{copy('chooseTarget')}</option><option value="trust">{copy('trust')}</option><option value="deny">{copy('denyTrust')}</option>
    </select></label>
    {id && !probe?.startupProbe.bootId && <p>{copy('probeNeeded')}</p>}
    {fleet.isError && <p role="alert" className="action-card-error">{copy('loadFailed')}</p>}
  </CardForm>;
}
