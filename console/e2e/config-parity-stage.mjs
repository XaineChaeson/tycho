// Exercise production HTTP, ticket verification, ledger writes and token generation. Only
// provider observations and the remote machine are fixtures, controlled through stdin.
import '../../tests/guard.ts';
import { dshCustomStarterTier } from '../../adapters/dsh-provider.ts';
import { ACTION_CARD_KINDS } from '../../shared/config-parity.ts';
import { randomUUID } from 'node:crypto';
import { createInterface } from 'node:readline';
import { resolve } from 'node:path';
import { consoleApp, TOOL_TOKEN } from '../../tests/console-helpers.ts';
import { fixture, USER, NODES_TUNED } from '../../tests/helpers.ts';
import { createConfigProposals } from '../../service/config-proposals.ts';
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
let proposalClock;
const proposals = createConfigProposals({ledger, settings, connected:nodes.connected, logins:{list:()=>[],get:()=>undefined},
  now:()=>proposalClock ?? Date.now(), onChanged:()=>app?.stream.publish('changed',{})});
try {
  app = await consoleApp(t,{f,consoleDir:resolve('console/dist'),dataDir:f.dir,actionCards:cards,configProposals:proposals,nodes,...providers});
  const {account} = app.accounts.put({executor:'codex',name:'构建账号',credential:'sk-fixture-key-for-rotation'},USER);
  const targets = {account_credential_rotate:{account_id:account.id},security_setting_change:{key:'config.agentAutoApply'}, machine_isolation_trust:{machine_id:machineId},
    machine_executor_sign_in:{machine_id:machineId,executor:'codex'}, inbound_key_rotate:{source_id:source.id},
    pool_token_manage:{pool_id:'build-night'}, destructive_delete:{pool_id:'build-night'}};
  const code = app.auth.createDeviceLogin(false,'Fixture Edge').code;
  const output = value=>console.log(JSON.stringify(value));
  output({url:app.url,login:await app.newLink(),projectId,code});
  for await (const line of createInterface({input:process.stdin})) {
    const {seed,finish,history,chatHistory,pendingProposal,finishChat,accountCard,denseChat,checkCredential} = JSON.parse(line);
    if (denseChat) {
      for (let i = 1; i <= 32; i++) {
        ledger.receiveMessage({ projectId, segmentId, channel: 'console', actor: 'console',
          externalId: randomUUID(), text: `核对第 ${i} 项构建任务的执行记录与线路状态。NightlyBuildIntegrationVerification${i}` });
        const message = ledger.takeNextTurn(projectId, segmentId).message;
        ledger.writeOutbound({ channel: 'console', replyTo: message.id, final: true, text: '执行记录和使用的线路已核对。' });
        ledger.finishMessage(message.id, 'processed');
      }
      output({ ok: true }); continue;
    }
    if (accountCard) {
      const target = { executor: 'dsh' };
      if (accountCard === 'gateway') {
        const names = ['构建网关', '内网备用线路'];
        const ids = names.map((name, index) => {
          const provider = { line: 'custom', api: 'openai-responses',
            baseURL: 'http://127.0.0.1:31459/' + (index ? 'backup' : 'NightlyIntegrationGateway'.repeat(3)) + '/v1',
            models: [{ id: 'fixture-' + index }] };
          return app.accounts.put({ name, executor: 'dsh', provider, credential: randomUUID(),
            tiers: { standard: dshCustomStarterTier(provider) } }, USER).account.id;
        });
        ledger.setProjectLogins(projectId, ids, USER);
        target.source_account = names[0];
      }
      app.state.current = ledger.takeNextTurn(projectId, segmentId)?.message.id;
      const response = await app.post('/tools/call', {
        name: 'request_action_card',
        arguments: { card_kind: 'account_create_api_key', reason: '请在安全卡里填写线路和 API 密钥。', target },
      }, { Authorization: `Bearer ${TOOL_TOKEN}` });
      const tool = await response.json();
      if (tool.isError) throw Error('Could not request the account card');
      if (app.state.current) ledger.finishMessage(app.state.current, 'processed');
      const card = JSON.parse(tool.content[0].text);
      output({ id: card.card_id, title: card.summary }); continue;
    }
    if (checkCredential) {
      const accounts = app.accounts.list().filter((account) => account.executor === 'dsh');
      output({ count: accounts.length, safe: !JSON.stringify(f.dump()).includes(checkCredential),
        stored: accounts.some((account) => app.accounts.credentialOf(account.id)?.value === checkCredential) });
      continue;
    }
    if (finishChat) {
      for (let turn = ledger.takeNextTurn(projectId,segmentId); turn; turn = ledger.takeNextTurn(projectId,segmentId)) {
        ledger.finishMessage(turn.message.id,'processed');
      }
      output({ok:true});continue;
    }
    if (chatHistory) {
      proposalClock = Date.now() - 4 * 86400000;
      const submit = change => proposals.propose({projectId,actor:'router',change,reason:'复核上周值班时的调度配置。'}).proposal;
      const global = submit({kind:'global_setting',key:'run.timeoutMs',value:2400000});
      proposals.approve(global.id, USER);
      const scoped = submit({kind:'project_machines',project_id:projectId,action:'add',machine_id:machineId});
      proposals.reject(scoped.id,USER);
      proposalClock = undefined;
      const turns = [
        ['夜间构建完成了吗？','两轮回归均已完成，构建记录已归档。'],
        ['昨晚调整的配置在哪里可以再看？','打开收件箱的历史记录，或在调度槽位展开已处理提案。'],
        ['今天交接前需要核对哪些配置？','先看夜间构建的运行时限，再核对通知来源。上周的调整可以在收件箱历史查到。'],
        ['现在还有待我处理的事项吗？','今天的交接清单已核对完毕。'],
      ];
      for (const [question,answer] of turns) {
        ledger.receiveMessage({projectId,channel:'console',actor:'console',externalId:randomUUID(),text:question});
        const turn = ledger.takeNextTurn(projectId).message.id;
        ledger.writeOutbound({channel:'console',replyTo:turn,final:true,text:answer});
        ledger.finishMessage(turn,'processed');
      }
      output({title:global.summary,id:global.id});continue;
    }
    if (pendingProposal) {
      const {proposal} = proposals.propose({projectId,segmentId,actor:'router',reason:'为夜班构建保留充足的运行时间。',
        change:{kind:'global_setting',key:'run.timeoutMs',value:3000000}});
      output({title:proposal.summary,id:proposal.id});continue;
    }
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
