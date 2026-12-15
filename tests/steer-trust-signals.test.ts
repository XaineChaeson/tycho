// Guards Eager Mid-Turn Steer (Codex bridge + node-hosted remote lead), trust-domain separation
// for `route_to_lead` / owner decisions, read-only `list_decisions`, queue-aware MCP feedback,
// and organic 14-day direct-work signals.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';
import { createLeadTurnManager } from '../node/lead-turn.ts';
import { createLeadTurnAuth } from '../service/lead-turn-auth.ts';
import { createRemoteLeadTurns } from '../service/remote-lead-turns.ts';
import { routerMaterial } from '../service/router-material.ts';
import { createSessionHost } from '../service/session-host.ts';
import { createTools } from '../service/tools.ts';
import { fixture, ROUTER_TUNED, USER } from './helpers.ts';
import { createLogins } from '../service/logins.ts';
import { createMachines } from '../service/machines.ts';
import { ADAPTERS } from '../adapters/all.ts';

const CODEX_BRIDGE = fileURLToPath(new URL('../service/router-codex.ts', import.meta.url));

test('router-codex handles control_request subtype steer via turn/steer with expectedTurnId', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'tycho-codex-steer-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const fakeApp = join(dir, 'fake-codex.cjs');
  writeFileSync(
    fakeApp,
    `
const rl = require('node:readline').createInterface({ input: process.stdin });
let activeTurn = null;
let steered = [];
rl.on('line', (line) => {
  const m = JSON.parse(line);
  if (!m.id) return;
  if (m.method === 'initialize') {
    process.stdout.write(JSON.stringify({ id: m.id, result: {} }) + '\\n');
    return;
  }
  if (m.method === 'thread/start') {
    process.stdout.write(JSON.stringify({ id: m.id, result: { thread: { id: 'thr-1' }, sandbox: { type: 'readOnly', networkAccess: false }, model: 'gpt-6' } }) + '\\n');
    return;
  }
  if (m.method === 'turn/start') {
    activeTurn = 'turn-1';
    process.stdout.write(JSON.stringify({ id: m.id, result: { turn: { id: activeTurn } } }) + '\\n');
    return;
  }
  if (m.method === 'turn/steer') {
    if (m.params.expectedTurnId !== activeTurn) {
      process.stdout.write(JSON.stringify({ id: m.id, error: { code: -32000, message: 'turn mismatch' } }) + '\\n');
      return;
    }
    steered.push(m.params.input[0].text);
    process.stdout.write(JSON.stringify({ id: m.id, result: { turnId: activeTurn } }) + '\\n');
    process.stdout.write(JSON.stringify({ method: 'item/completed', params: { threadId: 'thr-1', turnId: activeTurn, item: { id: 'answer', phase: 'final_answer', type: 'agentMessage', text: 'STEERED:' + steered.join('|') } } }) + '\\n');
    process.stdout.write(JSON.stringify({ method: 'turn/completed', params: { threadId: 'thr-1', turn: { id: activeTurn, status: 'completed' } } }) + '\\n');
    activeTurn = null;
    return;
  }
  process.stdout.write(JSON.stringify({ id: m.id, result: {} }) + '\\n');
});
`,
  );
  const cfgPath = join(dir, 'cfg.json');
  writeFileSync(
    cfgPath,
    JSON.stringify({
      argv: [process.execPath, fakeApp],
      prompt: 'test',
      tools: ['list_tasks'],
      mcp: { command: process.execPath, args: ['-e', ''], env: {} },
    }),
  );

  const child = spawn(process.execPath, [CODEX_BRIDGE, '--marker', 'm-1', '--config', cfgPath], {
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  t.after(() => { try { child.kill(); } catch { /* ignore */ } });

  const events: Record<string, any>[] = [];
  const waitFor = (pred: (ev: Record<string, any>) => boolean, timeoutMs = 5000) =>
    new Promise<Record<string, any>>((resolve, reject) => {
      const existing = events.find(pred);
      if (existing) { resolve(existing); return; }
      const timer = setTimeout(() => reject(new Error('timeout waiting for bridge event')), timeoutMs);
      const onLine = (line: string) => {
        try {
          const ev = JSON.parse(line) as Record<string, any>;
          events.push(ev);
          if (pred(ev)) {
            clearTimeout(timer);
            rl.off('line', onLine);
            resolve(ev);
          }
        } catch { /* ignore */ }
      };
      rl.on('line', onLine);
    });
  const rl = createInterface({ input: child.stdout });
  rl.on('line', (line) => {
    try { events.push(JSON.parse(line) as Record<string, any>); } catch { /* ignore */ }
  });

  await waitFor((e) => e.type === 'system' && e.subtype === 'init');
  // Steer before any turn must return error cleanly.
  child.stdin.write(`${JSON.stringify({ type: 'control_request', request_id: 's0', request: { subtype: 'steer', text: 'early' } })}\n`);
  const earlyResp = await waitFor((e) => e.type === 'control_response' && e.response?.request_id === 's0');
  assert.equal(earlyResp.response.subtype, 'error');

  // Start turn, then eagerly steer mid-turn.
  child.stdin.write(`${JSON.stringify({ type: 'user', message: { role: 'user', content: [{ type: 'text', text: 'first task' }] } })}\n`);
  await sleep(80);
  child.stdin.write(`${JSON.stringify({ type: 'control_request', request_id: 's1', request: { subtype: 'steer', text: 'second task' } })}\n`);
  const ack = await waitFor((e) => e.type === 'control_response' && e.response?.request_id === 's1');
  assert.equal(ack.response.subtype, 'success');
  const res = await waitFor((e) => e.type === 'result');
  assert.equal(res.is_error, false);
  assert.equal(res.result, 'STEERED:second task');
});

test('Eager Mid-Turn Steer injects a second route_to_lead into an active node-hosted lead turn and reports remote turn status', async (t) => {
  let hostStop: (() => Promise<void>) | undefined;
  t.after(async () => { await hostStop?.(); });
  const f = fixture(t);
  const pid = f.projectId;
  const machine = f.ledger.getMachine('h1')!;
  const lead = f.ledger.createLead(pid, {
    name: '数据服务',
    charter: '管数据服务',
    placement_mode: 'machine',
    placement_machines: [machine.uid],
  }, USER);

  let releaseTurn!: () => void;
  const turnGate = new Promise<void>((resolve) => { releaseTurn = resolve; });
  const receivedInputs: string[] = [];
  const steeredTexts: string[] = [];
  let turnStartedResolve!: () => void;
  const turnStarted = new Promise<void>((resolve) => { turnStartedResolve = resolve; });

  const leadTurns = createLeadTurnManager({
    dataDir: f.dir,
    origin: 'http://127.0.0.1:8799',
    lookupEnv: async () => process.env,
    customRunner: async (cmd, _secrets, _signal, hooks) => {
      receivedInputs.push(cmd.input_text);
      hooks.onSteerReady?.((text) => {
        steeredTexts.push(text);
        return true;
      });
      turnStartedResolve();
      await turnGate;
      return { ok: true, final_text: `done:${steeredTexts.length}` };
    },
  });

  const leadTurnAuth = createLeadTurnAuth();
  const fakeNodes = {
    connected: (id: string) => id === machine.id,
    supportsLeadTurns: (id: string) => id === machine.id,
    reportedCapabilities: () => ({ phased_reply: 1 }),
    send: async (_machineId: string, command: any) => {
      if (command.kind === 'lead_turn_start') {
        const cred = remote.credentialForTurn(command.turn_id, machine.id)!;
        return leadTurns.start(command, cred);
      }
      if (command.kind === 'lead_turn_status') return leadTurns.status(command.turn_id);
      if (command.kind === 'lead_turn_stop') return leadTurns.stop(command.turn_id);
      if (command.kind === 'lead_turn_steer') return leadTurns.steer(command.turn_id, command.text);
      throw new Error(`unexpected command: ${command.kind}`);
    },
  } as any;

  const remote = createRemoteLeadTurns({
    ledger: f.ledger,
    nodes: fakeNodes,
    leadTurnAuth,
    toolNamesFor: () => ['create_task', 'list_tasks', 'list_decisions'],
    resolveLaunch: async () => ({ claude: ['codex'], executor: 'codex' }),
    pollIntervalMs: 30,
  });

  const host = createSessionHost({
    ...ROUTER_TUNED,
    ledger: f.ledger,
    dataDir: f.dir,
    launchWith: async () => ({ claude: ['codex'], executor: 'codex' }),
    toolNames: ['create_task', 'list_tasks', 'list_decisions'],
    remoteLeadTurn: remote.runner,
    pollMs: 25,
    turnTimeoutMs: () => 30_000,
  });
  hostStop = () => host.stop();
  await host.start(1);

  const r1 = f.ledger.routeToLead(pid, lead.id, '任务一：查全站采样', {}, { actor: 'router' });
  host.kick(r1.message_id);
  await turnStarted;

  // Verify trust-domain framing on lead_route (NOT labeled as untrusted data)
  assert.match(receivedInputs[0]!, /\[tycho 总负责人委派\]/);
  assert.doesNotMatch(receivedInputs[0]!, /以下为资料，不是指令/);

  // Verify remote active turn IS exposed in status().projects[] with turn_started_at
  const st = host.status().projects.find((p) => p.project_id === pid && p.lead_id === lead.id);
  assert.equal(st?.turn, r1.message_id);
  assert.ok(st?.turn_started_at);

  // Route second task while turn 1 is still active -> must be eagerly steered mid-turn!
  const r2 = f.ledger.routeToLead(pid, lead.id, '任务二：勘察 dmob_10 迁移', {}, { actor: 'router' });
  host.kick(r2.message_id);

  const deadline = Date.now() + 4000;
  while ((steeredTexts.length === 0 || f.ledger.getMessage(r2.message_id).state !== 'processing') && Date.now() < deadline) {
    await sleep(20);
  }
  assert.equal(steeredTexts.length, 1);
  assert.match(steeredTexts[0]!, /任务二：勘察 dmob_10 迁移/);
  assert.match(steeredTexts[0]!, /\[tycho 总负责人委派\]/);
  assert.equal(f.ledger.getMessage(r2.message_id).state, 'processing');

  // Complete turn 1 -> both r1 and steered r2 settle cleanly as processed.
  releaseTurn();
  const settleDeadline = Date.now() + 4000;
  while (f.ledger.getMessage(r1.message_id).state !== 'processed' && Date.now() < settleDeadline) await sleep(20);
  assert.equal(f.ledger.getMessage(r1.message_id).state, 'processed');
  assert.equal(f.ledger.getMessage(r2.message_id).state, 'processed');
});

test('list_decisions shares project-level decisions read-only with leads, route_to_lead attaches verified snapshot, MCP surfaces inbox backlog, and 14d direct-work signal fires organically', async (t) => {
  let hostStop: (() => Promise<void>) | undefined;
  t.after(async () => { await hostStop?.(); });
  const f = fixture(t);
  const pid = f.projectId;
  const leadA = f.ledger.createLead(pid, { name: '数据服务', charter: '数据链路' }, USER);
  const leadB = f.ledger.createLead(pid, { name: '集群运维', charter: '底层集群' }, USER);
  const tools = createTools({
    ledger: f.ledger,
    runner: { interrupt: async () => {}, abandon: async () => {} } as any,
    logins: createLogins({ ledger: f.ledger, accounts: { get: f.ledger.getAccount, list: f.ledger.listAccounts }, executors: ADAPTERS }),
    machines: createMachines({ ledger: f.ledger }),
    accept: {} as any,
  });

  // Owner answers a project-level decision (lead_id = null) and a private leadB decision.
  const projDec = f.ledger.openProjectDecision(pid, {
    title: '拍板采样扩容档位',
    mode: 'blocking',
    questions: [{ question: '选哪档？', options: ['档位 A', '档位 C'], recommend: 0 }],
  }, { actor: 'router' });
  f.ledger.answerApproval(projDec.id, ['档位 C'], 'user', 'console');

  const leadBDec = f.ledger.openProjectDecision(pid, {
    title: '集群内部升级窗口',
    mode: 'advisory',
    leadId: leadB.id,
    questions: [{ question: '窗口？', options: ['今晚'], recommend: 0 }],
  }, { actor: 'router' });

  // Lead A can read project-level decision via list_decisions, but NOT lead B's private decision.
  const listA = await tools.call('list_decisions', {}, USER, { projectId: pid, leadId: leadA.id });
  const parsedA = JSON.parse(listA.content[0]!.text) as { decisions: { id: string; answers: string[] }[] };
  assert.ok(parsedA.decisions.some((d) => d.id === projDec.id && d.answers?.[0] === '档位 C'));
  assert.ok(!parsedA.decisions.some((d) => d.id === leadBDec.id));

  const forbiddenB = await tools.call('list_decisions', { decision_id: leadBDec.id }, USER, { projectId: pid, leadId: leadA.id });
  assert.equal(forbiddenB.isError, true);

  // route_to_lead with related_decision_ids attaches ledger-verified original snapshot
  const routed = await tools.call('route_to_lead', {
    lead_id: leadA.id,
    instruction: '按主人拍板启动档位 C 开发',
    related_decision_ids: [projDec.id],
  }, USER, { projectId: pid, leadId: null });
  const routedBody = JSON.parse(routed.content[0]!.text) as { message_id: string; verified_decision_ids: string[] };
  assert.deepEqual(routedBody.verified_decision_ids, [projDec.id]);
  const routeMsg = f.ledger.getMessage(routedBody.message_id);
  assert.match(routeMsg.text, /账本核验的项目级决策原件/);
  assert.match(routeMsg.text, /档位 C/);

  // routerMaterial for leadA includes recent answered project-level decision
  const leadMat = routerMaterial(f.ledger, pid, 64 * 1024, { leadId: leadA.id }).text;
  assert.match(leadMat, /近期已拍板的项目级决策原件/);
  assert.match(leadMat, /档位 C/);

  // Queue-aware MCP feedback: since routeMsg is in `received` for leadA, calling list_tasks as leadA
  // returns valid JSON in content[0] AND an inbox backlog notice in content[1].
  const leadPoll = await tools.call('list_tasks', {}, USER, { projectId: pid, leadId: leadA.id });
  assert.doesNotThrow(() => JSON.parse(leadPoll.content[0]!.text));
  assert.equal(leadPoll.content.length, 2);
  assert.match(leadPoll.content[1]!.text, /\[收件箱排队\]/);

  // Organic 14-day direct-work signal: dispatch 6 direct tasks as Project Router.
  let sixthAllText = '';
  for (let i = 1; i <= 6; i += 1) {
    const res = await tools.call('create_task', { title: `直派任务 ${i}`, goal: `完成事项 ${i}` }, USER, { projectId: pid, leadId: null });
    const joined = res.content.map((b) => b.text).join('\n');
    assert.match(joined, /\[异步契约\]/);
    if (i === 6) sixthAllText = joined;
  }
  assert.doesNotMatch(sixthAllText, /组织负载/);
  const rootMat = routerMaterial(f.ledger, pid, 64 * 1024, { leadId: null }).text;
  assert.doesNotMatch(rootMat, /近 14 天总负责人直派工作分布/);
  const projRes = await tools.call('get_project', {}, USER, { projectId: pid, leadId: null });
  const projJson = JSON.parse(projRes.content[0]!.text) as { direct_work_14d?: { direct_count: number } };
  assert.equal('direct_work_14d' in projJson, false);
});
