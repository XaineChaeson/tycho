import { useQuery } from '@tanstack/react-query';
import { useRef, useState } from 'react';
import type { LoginView } from '@shared/claude-login.ts';
import type { CodexLoginView } from '@shared/codex-login.ts';
import { accountsQuery } from '@/lib/queries';
import { privateApi } from '@/lib/api';
import { useI18n } from '@/lib/i18n';
import { V1Button } from '@/v1/primitives';
import { ClaudeLoginSteps, type LoginTarget } from './claude-login';
import { CodexLoginSteps } from './codex-login';
import { MachineSignInSteps } from './machine-sign-in';
import { control, label, targetParam, type FormProps } from './action-card-fields';
import { useActionCardCopy } from './action-card-copy';

export function ConnectionFlow({card,complete,actions}: FormProps) {
  const copy = useActionCardCopy();
  const {t} = useI18n();
  const connection = card.card_kind === 'github_auth' ? 'github' : 'weixin';
  const status = useQuery({
    queryKey:['card-connection',connection],
    queryFn:async ({signal})=>{
      if (connection === 'github') return (await privateApi<{connected:boolean}>('/api/github',{signal})).connected ? 'connected' : 'disconnected';
      return (await privateApi<{state:string}>('/api/weixin',{signal})).state;
    },
    refetchInterval:2000,
  });
  return <div className="grid min-w-0 gap-3">
    <p role="status">{status.data ? connection === 'github' ? copy(status.data === 'connected' ? 'githubConnected' : 'githubDisconnected') : t('set.wx.state.' + status.data) : copy(status.isError?'loadFailed':'loading')}</p>
    <a className="secure-flow-link" href={'#/system/channels?connection='+connection} target="_blank" rel="noopener noreferrer">{copy('openConnection')}</a>
    {actions(<V1Button variant="primary" onClick={()=>complete({})}>{copy('verifyComplete')}</V1Button>)}
  </div>;
}

export function NativeFlow({card,complete,actions}: FormProps) {
  const copy = useActionCardCopy();
  const fleet = useQuery(accountsQuery);
  const claude = useRef<LoginView>(undefined);
  const codex = useRef<CodexLoginView>(undefined);
  const [id,setId] = useState<string|null>(null);
  const [started,setStarted] = useState(false);
  const [chosen,setChosen] = useState('');
  const page = fleet.data;
  if (!page) return <><p role="status">{copy(fleet.isError?'loadFailed':'loading')}</p>{actions()}</>;
  const isMachine = card.card_kind === 'machine_executor_sign_in';
  const accountId = targetParam(card,'account_id','login_id','id');
  const account = page.accounts.find(a=>a.id===accountId);
  const machineId = targetParam(card,'machine_id','id');
  const machine = page.machines.find(m=>m.id===machineId);
  const fixedExecutor = targetParam(card,'executor');
  const executor = fixedExecutor || chosen;
  const options = page.executors.filter(ex=>page.account_logins[ex]?.some(o=>o.way==='machine'));
  const target: LoginTarget = account ? {mode:'relogin',account:account.id,name:account.name} : {mode:'new'};
  if (isMachine ? machineId && !machine : accountId && !account) return <><p role="alert" className="action-card-error">{copy('targetUnavailable')}</p>{actions()}</>;
  function back() {setStarted(false);setId(null);}
  const verify = () => {if (id) complete({flow_session_id:id});};
  return <div className="grid min-w-0 gap-3">
    {!started && <>
      {isMachine && <label className={label}>{copy('executor')}<select className={control} value={executor} disabled={!!fixedExecutor} onChange={e=>setChosen(e.target.value)}>
        <option value="">{copy('chooseTarget')}</option>{options.map(v=><option key={v}>{v}</option>)}
      </select></label>}
      <V1Button disabled={isMachine && !options.includes(executor)} onClick={()=>setStarted(true)}>{copy('startLogin')}</V1Button>
    </>}
    {started && (isMachine
      ? <MachineSignInSteps executor={executor} page={page} busy={false} {...(machine ? {fixedMachine:machine} : {})} onSession={setId} onBack={back} onDone={verify}/>
      : card.card_kind==='oauth_login_claude'
        ? <ClaudeLoginSteps target={target} page={page} seen={claude} onSession={setId} onBack={back} onDone={verify}/>
        : <CodexLoginSteps target={target} page={page} seen={codex} onSession={setId} onBack={back} onDone={verify}/>)}
    {actions(id && <V1Button variant="primary" onClick={verify}>{copy('verifyComplete')}</V1Button>)}
  </div>;
}
