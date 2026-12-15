// Fail if a request reaches the wrong node, project, conversation, plan or identity.
// Only a simulated node runs here. It cannot install software or contact a login provider.
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { join } from 'node:path';
import { openLedger } from '../../service/ledger.ts';
import { routerSubscriptions } from '../../service/router-subscriptions.ts';
import { startService } from '../../service/main.ts';

const inherited = ['inherit', 'changed'].includes(process.argv[3]);
const owner = { actor: 'console' };
const machine = 'workstation-b';
const nodeToken = randomUUID();
const executor = 'codex';
const facts = id => ({ name: id, hostname: id, platform: 'linux', node_id: 'fixture-' + id });
const plan = { key: 'a'.repeat(64), method: 'npm-tycho-local', resources: null };
const identity = { accountLabel: 'reader@example.test', quotaOwner: 'v1:' + 'b'.repeat(64), planLabel: 'Plus' };
const wrong = { ...identity, accountLabel: 'other@example.test', quotaOwner: 'v1:' + 'c'.repeat(64) };
const status = (installed, user) => ({
  at: new Date().toISOString(),
  executors: [{
    executor, installed, logged_in: installed ? !!user : null, version: installed ? '2.1.0' : null,
    update_supported: true, update_plan: plan, command_missing: !installed, identity: user,
  }],
});

const dataDir = process.env.TYCHO_DATA;
assert.ok(process.send && dataDir === process.env.HOME && process.env.TYCHO_PREFIX === join(dataDir, 'prefix'));
const db = openLedger(join(dataDir, 'ledger.db'));
let project, uid, lead = null;
try {
  db.transaction(() => {
    project = db.createProject({ name: '安装与授权验收', loginMode: 'all' }, owner);
    for (const id of ['host-a', machine, ...Array.from({ length: 32 }, (_, i) => process.argv[3] === 'english' && i === 16
      ? '研发组-上海校对中心现代数字化产品与服务项目-acceleratedReleaseEngineeringWorkstation-abcdefghij_abcdefghijklmn-16'
      : '研发组-校对工作站-' + i)]) {
      const row = db.joinMachine({
        id, host: id, nodeId: facts(id).node_id, local: id === 'host-a', tokenHash: id === machine
          ? createHash('sha256').update(nodeToken).digest('hex') : 'fixture-' + id,
        platform: 'linux', ephemeral: false, source: null,
      }, owner);
      if (id === machine) { uid = row.uid; continue; }
      db.putMachineLogin({ machine: id, executor, tiers: { standard: { kind: 'content', text: '' } } }, owner);
      db.noteMachineIdentity(db.getMachineLogin(id, executor).id, inherited && id.endsWith('-0') ? wrong : identity);
    }
    const placement = { placement_mode: 'machine', placement_machines: [machine] };
    if (process.argv[2] === 'lead') lead = db.createLead(project, { name: '发布分管', charter: '验收', ...placement }, owner).id;
    else db.setProjectPlacement(project, placement, owner);
    db.setWhitelist({ console: ['console'] }, owner);
  });
} finally { db.close(); }

const host = await startService({
  dataDir, consoleDir: process.env.TYCHO_REPAIR_DIST, port: 0, claude: [process.execPath, '-e', 'process.exit(0)'],
});
function bindUpstream(user) {
  const group = [...routerSubscriptions(host.ledger, project).values()].find(row => row.name === user.accountLabel);
  if (lead) host.ledger.setProjectRouter(project, group.id, null, owner);
  else host.settings.set('router.account', group.id, owner);
}
if (inherited) bindUpstream(identity);
if (['english', 'offline'].includes(process.argv[3])) host.settings.set('ui.locale', 'en', owner);
if (process.argv[3].startsWith('decline')) {
  const {account} = host.accounts.put({name:'办公室托管账号',executor,credential:randomUUID(),
    tiers:{standard:{kind:'content',text:''}}},owner);
  if (lead) host.ledger.setProjectRouter(project,account.id,'standard',owner);
  else host.settings.set('router.account',account.id,owner);
  process.once('message', command => {
    assert.equal(command,'revoke');
    host.ledger.setProjectLogins(project,[],owner,'selected');
    process.send('revoked');
  });
}
const abort = new AbortController();
async function gate(event) {
  const reply = once(process, 'message', { signal: abort.signal });
  process.send(event);
  return (await reply)[0];
}
async function serve() {
  let cursor, reply, sign = [], report = status(false);
  while (!abort.signal.aborted) {
    const cmd = await host.nodes.poll(machine, {
      facts: facts(machine), runs: [], cursor, capabilities: { lead_turns: true, phased_reply: 1 }, executors: report, sign_ins: sign,
    }, abort.signal);
    if (!cmd) continue;
    cursor = cmd.id;
    if (cmd.kind === 'apply_executor_update') {
      assert.equal(cmd.install, true);
      assert.equal(cmd.executor, executor);
      assert.equal(cmd.node_id, facts(machine).node_id);
      assert.equal(cmd.plan_key, plan.key);
      assert.equal(cmd.before_version, null);
      const outcome = await gate('install');
      if (['failure', 'away'].includes(process.argv[3])) {
        assert.equal(outcome, 'failed');
        host.nodes.report(machine, cmd.id, true, {
          ok: false, updated: false, executor, attempt_id: cmd.attempt_id, plan_key: plan.key,
          method: plan.method, before_version: null, after_version: null, report, error: 'fixture permission denied',
        });
        continue;
      }
      assert.equal(outcome, 'installed');
      if (process.argv[3] === 'changed') bindUpstream(wrong);
      report = status(true);
      host.nodes.report(machine, cmd.id, true, {
        ok: true, updated: true, executor, attempt_id: cmd.attempt_id, plan_key: plan.key,
        method: plan.method, before_version: null, after_version: '2.1.0', report,
      });
    } else if (cmd.kind === 'sign_in') {
      assert.equal(cmd.executor, executor);
      assert.equal(report.executors[0].logged_in, false);
      const session = { id: cmd.sign_in_id, executor };
      host.nodes.report(machine, cmd.id, true, { ...session, state: 'waiting', url: 'https://example.invalid/', code: 'TEST-ONLY' });
      const answer = await gate('sign-in');
      assert.ok(['wrong', 'success'].includes(answer));
      report = status(true, answer === 'wrong' ? wrong : identity);
      sign = [{ ...session, state: 'done' }];
    } else if (cmd.kind === 'lead_turn_start') {
      assert.equal(cmd.project_id, project);
      assert.equal(cmd.lead_id, lead);
      assert.equal(cmd.executor, executor);
      assert.equal(report.executors[0].identity?.quotaOwner, identity.quotaOwner);
      if (inherited) {
        const row = lead ? host.ledger.findLead(lead) : host.ledger.getProject(project);
        assert.equal(row.router_account, null);
        assert.equal(row.router_tier, null);
      }
      const login = host.ledger.getMachineLogin(machine, executor);
      assert.equal(host.ledger.currentContext(project, lead)?.login_id, login.id);
      const response = await fetch(`http://127.0.0.1:${host.port}/api/node/lead-turns/${cmd.turn_id}/credential`, {
        method: 'POST', headers: { authorization: 'Bearer ' + nodeToken }, body: '{}', redirect: 'error',
      });
      assert.equal(response.status, 200);
      const grant = await response.json();
      assert.ok(typeof grant.tools_token === 'string' && grant.tools_token.length > 0);
      assert.ok(!('credential_value' in grant));
      const state = cmd.session_ref === 'fixture-session' ? '续接' : '新会话';
      process.send(state);
      reply = [machine, executor, report.executors[0].identity.accountLabel, state].join(' · ');
      host.nodes.report(machine, cmd.id, true, { turn_id: cmd.turn_id, started: true, pid: null });
    } else if (cmd.kind === 'lead_turn_status') {
      host.nodes.report(machine, cmd.id, true, {
        turn_id: cmd.turn_id, state: 'completed', phased_reply: 1, final_text: reply, session_ref: 'fixture-session',
      });
    } else host.nodes.report(machine, cmd.id, false, 'Unexpected fixture command');
  }
}
const node = process.argv[3] === 'offline' ? Promise.resolve() : serve().catch(error => { if (!abort.signal.aborted) throw error; });
try {
  process.send({ url: 'http://127.0.0.1:' + host.port, login: '/login#' + host.auth.createLink().credential, project, uid, lead });
  for await (const _ of process.stdin) { /* The browser owns the fixture's lifetime. */ }
} finally { abort.abort(); await host.stop(); await node; }
