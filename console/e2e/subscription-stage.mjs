// Isolated Host and simulated node transport. Replies echo only the launch facts under test.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openLedger } from '../../service/ledger.ts';
import { startService } from '../../service/main.ts';

// A real registry lookup at startup can broadcast an unrelated change while the menu opens.
globalThis.fetch = async input => {
  const url = new URL(input instanceof Request ? input.url : input);
  if (url.origin === 'https://registry.npmjs.org') return Response.json({ version: '1.6.0' });
  throw new Error('Unexpected network request in the simulated host');
};

const dataDir = mkdtempSync(join(tmpdir(), 'tycho-subscription-'));
const owner = { actor:'console' };
const identity = { quotaOwner:'v1:' + 'b'.repeat(64), accountLabel:'reader@example.test' };
const recheck = process.argv.includes('--recheck');
const machine = 'workstation-b';
const model = 'fixture-model';
const tier = {kind:'content', text:JSON.stringify({model, effort:'high'})};
const facts = id => ({name:id, hostname:id, platform:'linux', node_id:'fixture-' + id});
async function run() {
  const db = openLedger(join(dataDir, 'ledger.db'));
  let project,task,lead;
  try {
    db.transaction(() => {
      project = db.createProject({name:'订阅换机验收', loginMode:'all'}, owner);
      for (const id of ['host-a', machine, 'east', 'west', 'desk', 'north', 'south']) {
        db.joinMachine({id, host:id, nodeId:facts(id).node_id, local:id === 'host-a', tokenHash:'fixture-' + id,
          platform:'linux', ephemeral:false, source:null}, owner);
        db.putMachineLogin({machine:id, executor:'gemini', tiers:{standard:tier}}, owner);
        db.noteMachineIdentity(db.getMachineLogin(id,'gemini').id, identity);
      }
      task=db.createTask({title:'复核交接记录',goal:'比对样本',projectId:project,tier:'standard',loginId:db.getMachineLogin(machine,'gemini').id},owner).id;
      db.setProjectRouter(project, db.getMachineLogin('host-a','gemini').id, 'standard', owner);
      db.setProjectPlacement(project, {placement_mode:'machine', placement_machines:[machine]}, owner);
      db.setWhitelist({console:['console']}, owner);
      if (process.argv.includes('--choices')) {
        db.setProjectRouter(project, db.getMachineLogin(machine, 'gemini').id, 'standard', owner);
        lead = db.createLead(project, { name: '整理资料', charter: '整理', placement_mode: 'machine',
          placement_machines: [machine] }, owner).id;
        db.ensureSegment(project);
        db.ensureSegment(project, lead);
      }
      if (recheck) {
        db.setProjectRouter(project, db.getMachineLogin(machine, 'gemini').id, 'standard', owner);
        db.ensureSegment(project);
        for (let i = 1; i <= 45; i++) {
          const row = db.receiveMessage({projectId:project, channel:'console', actor:'console',
            externalId:'review-' + i, text:'验收记录 ' + i + ' · 核对项目交接与执行状态'});
          db.takeNextTurn(project);
          db.finishMessage(row.id, 'processed');
        }
        db.setRouterModel(project, null, {executor:'gemini', model:'fixture-next', effort:'low'}, owner);
      }
      db.putAccount({id:'worker',name:'托管 dsh',executor:'dsh',tiers:{}}, owner, 'fixture-ref');
      for (let i = 1; i <= 26; i++) db.createProject({ name:'资料整理与校对工作组 ' + i, category:'验收项目' }, owner);
    });
  } finally { db.close(); }
  const host = await startService({dataDir, port:0, claude:[process.execPath,'-e','process.exit(0)']});
  const abort = new AbortController();
  async function serveNode() {
    const report = {at:new Date().toISOString(), executors:[{executor:'gemini', installed:true, logged_in:true,
      version:'1.6.0', identity, models:{list:[{id:model, efforts:['high']},{id:'fixture-next',efforts:['low','high']},
        ...Array.from({ length: 40 }, (_, i) => ({ id: 'choice-' + i, efforts: ['low', 'high'] })),
      ]} }]};
    if (recheck) {
      report.at = '2000-01-01T00:00:00Z';
      report.executors[0].models.list.push({id: '长目录测试-' + 'catalog'.repeat(9), efforts:['high']});
    }
    let cursor, reply, confirmed;
    while (!abort.signal.aborted) {
      const cmd = await host.nodes.poll(machine, {facts:facts(machine), runs:[], cursor,
        capabilities:{lead_turns:true}, executors:report}, abort.signal);
      if (!cmd) continue;
      cursor = cmd.id;
      if (recheck && cmd.kind === 'probe') {
        report.at = new Date().toISOString();
        host.nodes.report(machine, cmd.id, true, report);
      } else if (cmd.kind === 'lead_turn_start') {
        const login = host.ledger.currentContext(project, null)?.login_id;
        const correct = login === host.ledger.getMachineLogin(machine, 'gemini').id;
        const fields = JSON.parse(cmd.tier_text);
        confirmed = {model:fields.model,effort:fields.effort};
        reply = [correct ? machine : '错误成员', cmd.executor, fields.model, fields.effort,
          cmd.session_ref === 'fixture-conversation' ? '续接' : '新会话'].join(' · ');
        host.nodes.report(machine, cmd.id, true, {turn_id:cmd.turn_id, started:true, pid:null});
      } else if (cmd.kind === 'lead_turn_status') {
        host.nodes.report(machine, cmd.id, true, {turn_id:cmd.turn_id, state:'completed',
          confirmed, final_text:reply, session_ref:'fixture-conversation'});
      } else host.nodes.report(machine, cmd.id, false, '夹具只接受负责人回合');
    }
  }
  const node = serveNode().catch(error => { if (!abort.signal.aborted) throw error; });
  try {
    console.log(JSON.stringify({url:'http://127.0.0.1:' + host.port, login:'/login#' + host.auth.createLink().credential, project, task, lead}));
    for await (const _ of process.stdin) { /* Hold the isolated service until the browser closes. */ }
  } finally { abort.abort(); await host.stop(); await node; }
}
try { await run(); } finally { rmSync(dataDir, {recursive:true, force:true}); }
