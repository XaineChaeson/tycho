import { useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { accountsQuery, inboundQuery } from '@/lib/queries';
import { deviceSessionsQuery } from '@/v1/system/device-sessions';
import { useActionCardCopy } from './action-card-copy';
import { CardForm, control, label, targetParam, TargetSelect, type FormProps } from './action-card-fields';

export function SecretForm({card,submit}: FormProps) {
  const copy = useActionCardCopy();
  const rotate = card.card_kind === 'account_credential_rotate';
  const accounts = useQuery({...accountsQuery, enabled:rotate});
  const choices = accounts.data?.accounts.filter(a => accounts.data.account_logins[a.executor]?.some(o => o.way === 'key' || o.way === 'provider')) ?? [];
  const fixed = targetParam(card,'account_id','login_id','id');
  const [id,setId] = useState(fixed);
  return <CardForm action={copy('saveCredential')} disabled={rotate && !choices.some(a=>a.id===id)} send={data=>{
    const value = String(data.get('credential'));
    if (value.trim()) submit(rotate ? {account_id:id,value} : {secret:value});
  }}>
    {rotate && <TargetSelect title={copy('accountName')} choices={choices} value={id} fixed={!!fixed} change={setId}/>}
    {accounts.isError && <p role="alert">{copy('loadFailed')}</p>}
    <label className={label}>{copy('newCredential')}<input className={control} name="credential" required pattern=".*\S.*" autoComplete="off" type="password"/></label>
  </CardForm>;
}

export function AdmitForm({submit}: FormProps) {
  const copy = useActionCardCopy();
  return <CardForm action={copy('admit')} send={data=>submit({kind:data.get('kind'),code:data.get('code')})}>
    <label className={label}>{copy('admitKind')}<select className={control} name="kind" required defaultValue="">
      <option value="">{copy('chooseTarget')}</option><option value="device">{copy('device')}</option><option value="machine">{copy('machine')}</option>
    </select></label>
    <label className={label}>{copy('sixDigits')}<input name="code" className={control} inputMode="numeric" autoComplete="off" pattern="[0-9]{6}" maxLength={6} required/></label>
    <p>{copy('admitHint')}</p>
  </CardForm>;
}

export function SessionForm({card,submit}: FormProps) {
  const copy = useActionCardCopy();
  const sessions = useQuery(deviceSessionsQuery);
  const fixed = targetParam(card,'session_id','id');
  const [id,setId] = useState(fixed);
  const choices = (sessions.data?.sessions ?? []).map(s=>({id:s.id,name:s.device + ' · ' + new Date(s.last_seen_at).toLocaleString()}));
  if (!fixed) choices.push({id:'revoke_others',name:copy('otherSessions')});
  return <CardForm action={copy('revokeSession')} disabled={!choices.some(s=>s.id===id)} send={()=>submit(id==='revoke_others'?{op:'revoke_others'}:{session_id:id})}>
    <TargetSelect title={copy('session')} choices={choices} value={id} fixed={!!fixed} change={setId}/>
    <p>{copy('revokeHint')}</p>{sessions.isError && <p role="alert">{copy('loadFailed')}</p>}
  </CardForm>;
}

export function PoolCreateForm({submit}: FormProps) {
  const copy = useActionCardCopy();
  return <CardForm action={copy('createPool')} send={data=>submit({id:data.get('id'),name:data.get('name')})}>
    <label className={label}>{copy('poolName')}<input className={control} name="name" required/></label>
    <label className={label}>{copy('poolSlug')}<input className={control} name="id" required spellCheck={false}/></label>
    <p>{copy('secretWarning')}</p>
  </CardForm>;
}

export function RotateForm({card,submit}: FormProps) {
  const copy = useActionCardCopy();
  const pool = card.card_kind === 'pool_token_manage';
  const pools = useQuery({...accountsQuery,enabled:pool});
  const sources = useQuery({...inboundQuery,enabled:!pool});
  const choices = (pool ? pools.data?.pools : sources.data?.sources) ?? [];
  const field = pool ? 'pool_id' : 'source_id';
  const fixed = targetParam(card,field,'id');
  const [id,setId] = useState(fixed);
  const [op,setOp] = useState('rotate');
  return <CardForm action={copy(op==='rotate'?'rotateKey':'revokeKey')} disabled={!choices.some(s=>s.id===id)}
    send={()=>submit(pool?{pool_id:id,op}:{source_id:id})}>
    <TargetSelect title={copy(pool?'poolName':'source')} choices={choices} value={id} fixed={!!fixed} change={setId}/>
    {pool && <label className={label}>{copy('tokenAction')}<select className={control} value={op} onChange={e=>setOp(e.target.value)}>
      <option value="rotate">{copy('rotateKey')}</option><option value="revoke">{copy('revokeKey')}</option>
    </select></label>}
    <p>{copy(op==='rotate'?'secretWarning':'revokeKeyHint')}</p>
    {(pools.isError || sources.isError) && <p role="alert">{copy('loadFailed')}</p>}
  </CardForm>;
}
