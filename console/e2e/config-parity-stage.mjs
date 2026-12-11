// Exercise production HTTP, ticket verification, ledger writes and token generation. Only
// provider observations and the remote machine are fixtures, controlled through stdin.
import { ACTION_CARD_KINDS } from '../../shared/config-parity.ts';
import { randomUUID } from 'node:crypto';
import { createInterface } from 'node:readline';
import { resolve } from 'node:path';
import { consoleApp } from '../../tests/console-helpers.ts';
import { fixture, USER, NODES_TUNED } from '../../tests/helpers.ts';
import { createActionCards } from '../../service/action-cards.ts';
import { createCardHandlers } from '../../service/config-actions/cards.ts';
import { createNodes } from '../../service/nodes.ts';
import { createSettings } from '../../service/settings.ts';
import { replaceSecret, wecomSecretFile } from '../../service/secrets.ts';

const cleanup = [];
const t = {after: fn=>cleanup.unshift(fn)};
const f = fixture(t);
const {ledger,projectId} = f;
const segmentId = ledger.ensureSegment(projectId).id;
const source = ledger.createInboundSource({kind:'standard-webhooks',name:'构建通知',project_ids:[projectId]},USER);
ledger.nodePools.createPool({id:'build-night',name:'夜间构建'},USER);
const machineId = 'build-runner';
ledger.joinMachine({id:machineId,host:'构建机器',nodeId:'build-node',tokenHash:'fixture-only',local:false,platform:'linux',ephemeral:false,source:null},USER);
const nodes = {...createNodes({...NODES_TUNED,ledger,log:()=>{}}),
  connected:id=>id===machineId,
  reportedExecutors:id=>id===machineId?{at:new Date().toISOString(),executors:[{executor:'codex',installed:true,logged_in:false}]}:null,
  reportedIsolation:id=>id===machineId?{supported:true,mechanisms:['linux_namespace'],startupProbe:{bootId:'boot-fixture',passed:true,probedAt:new Date().toISOString()}}:null,
};
const finished = new Set();
function native(executor, kind) {
  let session;
  return {
    available:()=>true,
    start() {
      session = {id:randomUUID(),executor,machine:machineId,name:'构建账号',mode:'new',saved:false,
        models:{list:[],refreshing:false},identity:{},duplicate:null,ended:false,
        state:executor==='claude'?'preparing':'starting',url:null,code:null};
      return session;
    },
    get(id) {
      if (!session || id!==session.id) throw Error('Unknown login session');
      return finished.has(kind) ? {...session,saved:true,ended:true,state:kind==='machine_executor_sign_in'?'done':'signed_in'} : session;
    },
    cancel(id) { return this.get(id); },
  };
}
const providers = {
  claudeLogin:native('claude','oauth_login_claude'), codexLogin:native('codex','oauth_login_codex'),
  signIns:native('codex','machine_executor_sign_in'),
  weixin:{status:()=>({state:finished.has('weixin_auth')?'connected':'disconnected'})},
  github:{status:()=>({connected:finished.has('github_auth'),connection:null,client_id:null})},
};
let app;
const settings = createSettings({ledger});
const cards = createActionCards({ledger,onChanged:()=>app?.stream.publish('changed',{}),...createCardHandlers({
  ledger,settings,...providers,nodes,auth:()=>app.auth,accounts:()=>app.accounts,inbounds:()=>app.inbounds,
  wecomSecret:{set:(value,ctx)=>replaceSecret(wecomSecretFile(f.dir),value,()=>ledger.noteAction('wecom.secret_set',ctx))},
})});
try {
  app = await consoleApp(t,{f,consoleDir:resolve('console/dist'),dataDir:f.dir,actionCards:cards,nodes,...providers});
  const {account} = app.accounts.put({executor:'codex',name:'构建账号',credential:'sk-fixture-key-for-rotation'},USER);
  const targets = {account_credential_rotate:{account_id:account.id},security_setting_change:{key:'config.agentAutoApply'}, machine_isolation_trust:{machine_id:machineId},
    machine_executor_sign_in:{machine_id:machineId,executor:'codex'}, inbound_key_rotate:{source_id:source.id},
    pool_token_manage:{pool_id:'build-night'}, destructive_delete:{pool_id:'build-night'}};
  const code = app.auth.createDeviceLogin(false,'Fixture Edge').code;
  const output = value=>console.log(JSON.stringify(value));
  output({url:app.url,login:await app.newLink(),projectId,code});
  for await (const line of createInterface({input:process.stdin})) {
    const {seed,finish,history} = JSON.parse(line);
    if (finish) {finished.add(finish);output({ok:true});continue;}
    if (history) {
      for (let i=1;i<=34;i++) {
        const row = cards.request({actor:'router',projectId,segmentId,cardKind:ACTION_CARD_KINDS[(i-1)%ACTION_CARD_KINDS.length],reason:i%2 ? '发布前复查构建环境的访问范围。' : '交接后核对夜间构建的授权状态。'});
        cards.cancel(row.card_id,{actor:'console:fixture'});
      }
      output({ok:true});continue;
    }
    const row = cards.request({actor:'router',projectId,segmentId,cardKind:seed,reason:'本次发布值班需要主人核对并办理。',target:targets[seed]??{}});
    output({title:cards.list({projectId}).find(c=>c.id===row.card_id).title,id:row.card_id});
  }
} finally { for (const fn of cleanup) await fn(); }
