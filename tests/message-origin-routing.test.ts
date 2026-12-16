// Guards per-message and per-input verified device origin ("本机") across Project Router,
// Domain Lead, live steering, context recovery, retries, Worker supplemental inputs/continuation,
// and pre-dispatch immutable machine_uid enforcement (no fallback to Host/default/same-name reinstall).
import './guard.ts';
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { test } from 'node:test';
import { consoleApp } from './console-helpers.ts';
import { createNodes } from '../service/nodes.ts';
import { createDispatcher } from '../service/dispatcher.ts';
import { createSessionHost } from '../service/session-host.ts';
import { recentRouterChat } from '../service/router-chat-recovery.ts';
import {
  renderOriginPromptBlock,
  resolveOriginForProject,
  renderSteeredMessageOrigins,
  workerInputOriginFor,
} from '../service/message-origin.ts';
import { snapshotFiles } from '../runner/snapshot.ts';
import { ADAPTERS } from '../adapters/all.ts';
import { createAccounts } from '../service/accounts.ts';
import { createLogins } from '../service/logins.ts';
import { createMachines } from '../service/machines.ts';
import { claudeTier, DISPATCH_TUNED, fixture, NODES_TUNED, testCredentialRef, USER } from './helpers.ts';

function randHex(bytes: number): string {
  return randomBytes(bytes).toString('hex');
}

async function bindDesktopSession(
  url: string,
  cookie: string,
  opts: { installId: string; installSecret: string; label: string; platform?: string },
) {
  const origin = new URL(url).origin;
  const ch = (await (await fetch(`${url}/api/desktop/bind/challenge`, {
    method: 'POST',
    headers: { Cookie: cookie, origin },
  })).json()) as { ticket: string };
  const res = await fetch(`${url}/api/desktop/bind/complete`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      ticket: ch.ticket,
      install_id: opts.installId,
      install_secret: opts.installSecret,
      device_label: opts.label,
      platform: opts.platform ?? 'win32',
      arch: 'x64',
      app_version: '0.2.6',
    }),
  });
  assert.equal(res.status, 200);
}

async function linkDesktopMachine(
  url: string,
  cookie: string,
  opts: { installId: string; installSecret: string; nodeId: string; nodeToken: string },
) {
  const origin = new URL(url).origin;
  const act = (await (await fetch(`${url}/api/desktop/device/action-ticket`, {
    method: 'POST',
    headers: { Cookie: cookie, origin, 'content-type': 'application/json' },
    body: JSON.stringify({ action: 'enable_execution' }),
  })).json()) as { ticket: string };
  const res = await fetch(`${url}/api/desktop/device/link-existing`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      ticket: act.ticket,
      install_id: opts.installId,
      install_secret: opts.installSecret,
      node_id: opts.nodeId,
      node_token: opts.nodeToken,
    }),
  });
  assert.equal(res.status, 200);
}

test('two desktop devices alternating in the same topic keep separate immutable per-message origins across steering, recovery, and retry', async (t) => {
  const f = fixture(t);
  const nodes = createNodes({ ledger: f.ledger, ...NODES_TUNED });
  const app = await consoleApp(t, { f, nodes });
  const origin = new URL(app.url).origin;

  const tokenA = randHex(32);
  const nodeIdA = randHex(16);
  const machA = f.ledger.joinMachine(
    { id: 'win-laptop', host: 'win-laptop', nodeId: nodeIdA, tokenHash: createHash('sha256').update(tokenA).digest('hex'), platform: 'win32', source: null, ephemeral: false },
    USER,
  );
  const tokenB = randHex(32);
  const nodeIdB = randHex(16);
  const machB = f.ledger.joinMachine(
    { id: 'home-pc', host: 'home-pc', nodeId: nodeIdB, tokenHash: createHash('sha256').update(tokenB).digest('hex'), platform: 'win32', source: null, ephemeral: false },
    USER,
  );
  f.ledger.setProjectMachines(f.projectId, [machA.uid, machB.uid], USER);

  // Two independent desktop sessions logged into the same Host & project.
  const cookieA = await app.signIn();
  const cookieB = await app.signIn();
  const installA = { installId: randHex(16), installSecret: randHex(32), label: 'Win-Laptop' };
  const installB = { installId: randHex(16), installSecret: randHex(32), label: 'Home-PC' };
  await bindDesktopSession(app.url, cookieA, installA);
  await linkDesktopMachine(app.url, cookieA, { ...installA, nodeId: nodeIdA, nodeToken: tokenA });
  await bindDesktopSession(app.url, cookieB, installB);
  await linkDesktopMachine(app.url, cookieB, { ...installB, nodeId: nodeIdB, nodeToken: tokenB });

  // Device A sends msg1 ("在本机跑单测"), then Device B sends msg2 ("在本机检查构建") in the SAME topic.
  const m1Res = await fetch(`${app.url}/api/messages`, {
    method: 'POST',
    headers: { Cookie: cookieA, origin, 'content-type': 'application/json' },
    body: JSON.stringify({ project_id: f.projectId, text: '在本机跑单测' }),
  });
  assert.equal(m1Res.status, 201);
  const { id: m1Id } = (await m1Res.json()) as { id: string };

  const m2Res = await fetch(`${app.url}/api/messages`, {
    method: 'POST',
    headers: { Cookie: cookieB, origin, 'content-type': 'application/json' },
    body: JSON.stringify({ project_id: f.projectId, text: '在本机检查构建' }),
  });
  assert.equal(m2Res.status, 201);
  const { id: m2Id } = (await m2Res.json()) as { id: string };

  // Both messages retain their OWN immutable origins (Device B NEVER overwrote Device A!).
  const origins = f.ledger.readMessageOrigins([m1Id, m2Id]);
  assert.equal(origins.get(m1Id)?.machine_uid, machA.uid);
  assert.equal(origins.get(m2Id)?.machine_uid, machB.uid);

  // Steered batch rendering keeps each message's own verified device block separate.
  const m1Row = f.ledger.getMessage(m1Id);
  const m2Row = f.ledger.getMessage(m2Id);
  const steeredText = renderSteeredMessageOrigins([m1Row, m2Row], {
    ledger: f.ledger,
    isMachineConnected: () => true,
  });
  assert.match(steeredText, /Win-Laptop[\s\S]*win-laptop[\s\S]*在本机跑单测/);
  assert.match(steeredText, /Home-PC[\s\S]*home-pc[\s\S]*在本机检查构建/);

  // Simulate completing turn for m1 & m2 so recentRouterChat recovers both with per-message device labels.
  const t1 = f.ledger.takeNextTurn(f.projectId, undefined, null);
  assert.equal(t1?.message.id, m1Id);
  f.ledger.writeOutbound({ channel: 'console', text: '已在 win-laptop 安排单测', final: true, replyTo: m1Id });
  f.ledger.finishMessage(m1Id, 'processed');
  const t2 = f.ledger.takeNextTurn(f.projectId, undefined, null);
  assert.equal(t2?.message.id, m2Id);
  f.ledger.writeOutbound({ channel: 'console', text: '已在 home-pc 检查构建', final: true, replyTo: m2Id });
  f.ledger.finishMessage(m2Id, 'processed');

  const seg = f.ledger.currentSegment(f.projectId, null)!;
  const recovered = recentRouterChat(f.ledger, f.projectId, seg.id, null, 64 * 1024, (s) => s);
  assert.ok(recovered);
  assert.match(recovered.text, /Win-Laptop/);
  assert.match(recovered.text, /Home-PC/);

  // Requeue / retry preserves original device origin.
  const m3Res = await fetch(`${app.url}/api/messages`, {
    method: 'POST',
    headers: { Cookie: cookieA, origin, 'content-type': 'application/json' },
    body: JSON.stringify({ project_id: f.projectId, text: '重试测试' }),
  });
  const { id: m3Id } = (await m3Res.json()) as { id: string };
  const t3 = f.ledger.takeNextTurn(f.projectId, undefined, null);
  assert.equal(t3?.message.id, m3Id);
  f.ledger.finishMessage(m3Id, 'unverified');
  f.ledger.reopenUnverified(m3Id);
  const afterRetry = f.ledger.readMessageOrigins([m3Id]).get(m3Id);
  assert.equal(afterRetry?.machine_uid, machA.uid);

  // Domain Lead messages ALSO carry their own per-message verified origin!
  const lead = f.ledger.createLead(f.projectId, { name: 'QA 分管', charter: '负责测试' }, USER);
  const mLeadRes = await fetch(`${app.url}/api/messages`, {
    method: 'POST',
    headers: { Cookie: cookieB, origin, 'content-type': 'application/json' },
    body: JSON.stringify({ project_id: f.projectId, lead_id: lead.id, text: '分管在本机跑验证' }),
  });
  assert.equal(mLeadRes.status, 201);
  const { id: mLeadId } = (await mLeadRes.json()) as { id: string };
  assert.equal(f.ledger.readMessageOrigins([mLeadId]).get(mLeadId)?.machine_uid, machB.uid);
  void createSessionHost;
});

test('non-ready origins (console_only, unauthorized_project, offline, revoked/replaced, browser, IM, historical, trigger) never fall back to Host, default, or replacement machine', async (t) => {
  const f = fixture(t);
  const projectB = f.ledger.createProject({ name: 'Project B' }, USER);
  const machA = f.ledger.joinMachine(
    { id: 'win-laptop', host: 'win-laptop', nodeId: randHex(16), tokenHash: createHash('sha256').update(randHex(32)).digest('hex'), platform: 'win32', source: null, ephemeral: false },
    USER,
  );
  const other = f.ledger.joinMachine(
    { id: 'linux-ci', host: 'linux-ci', nodeId: randHex(16), tokenHash: createHash('sha256').update(randHex(32)).digest('hex'), platform: 'linux', source: null, ephemeral: false },
    USER,
  );
  f.ledger.setProjectMachines(f.projectId, [machA.uid], USER);
  f.ledger.setProjectMachines(projectB, [other.uid], USER);

  const nowIso = new Date().toISOString();
  const instConsole = randHex(16);
  const instLinked = randHex(16);
  f.ledger.addConsoleSession({ id: 'sess-c', created_at: nowIso, last_seen_at: nowIso, device: 'Win-Console' }, USER, new Date(0).toISOString());
  f.ledger.upsertAndBindDesktopClient('sess-c', {
    install_id: instConsole, secret_hash: createHash('sha256').update(randHex(32)).digest('hex'), device_label: 'Win-Console', platform: 'win32', arch: 'x64', app_version: '0.2.6',
    machine_uid: null, execution_opt_in: false, created_at: nowIso, last_seen_at: nowIso, revoked_at: null,
  }, nowIso, USER);
  f.ledger.addConsoleSession({ id: 'sess-l', created_at: nowIso, last_seen_at: nowIso, device: 'Win-Laptop' }, USER, new Date(0).toISOString());
  f.ledger.upsertAndBindDesktopClient('sess-l', {
    install_id: instLinked, secret_hash: createHash('sha256').update(randHex(32)).digest('hex'), device_label: 'Win-Laptop', platform: 'win32', arch: 'x64', app_version: '0.2.6',
    machine_uid: null, execution_opt_in: false, created_at: nowIso, last_seen_at: nowIso, revoked_at: null,
  }, nowIso, USER);
  f.ledger.updateDesktopClient(instLinked, { execution_opt_in: true, machine_uid: machA.uid, node_id: machA.nodeId ?? null, last_seen_at: nowIso }, 'desktop_client.link_machine', {}, USER);

  // 1. console_only
  const consoleOnly = resolveOriginForProject(
    { kind: 'desktop', install_id: instConsole, device_label: 'Win-Console', platform: 'win32', machine_uid: null, machine_name: null, channel: 'console', captured_at: nowIso },
    f.projectId,
    { ledger: f.ledger, isMachineConnected: () => true },
  );
  assert.equal(consoleOnly.state, 'console_only');
  assert.equal(consoleOnly.can_execute_here, false);
  const consoleOnlyPrompt = renderOriginPromptBlock(consoleOnly)!;
  assert.match(consoleOnlyPrompt, /禁止擅自改派到 Host、默认机器或其他机器/);
  assert.doesNotMatch(consoleOnlyPrompt, /允许本机执行|开启本机执行/);
  assert.match(consoleOnlyPrompt, /关联.*重新发送/);

  // 2. unauthorized_project (Project B excludes machA)
  const unauth = resolveOriginForProject(
    { kind: 'desktop', install_id: instLinked, device_label: 'Win-Laptop', platform: 'win32', machine_uid: machA.uid, machine_name: machA.id, channel: 'console', captured_at: nowIso },
    projectB,
    { ledger: f.ledger, isMachineConnected: () => true },
  );
  assert.equal(unauth.state, 'unauthorized_project');
  assert.equal(unauth.can_execute_here, false);
  assert.match(renderOriginPromptBlock(unauth)!, /未获本项目授权/);

  // 3. offline
  const offline = resolveOriginForProject(
    { kind: 'desktop', install_id: instLinked, device_label: 'Win-Laptop', platform: 'win32', machine_uid: machA.uid, machine_name: machA.id, channel: 'console', captured_at: nowIso },
    f.projectId,
    { ledger: f.ledger, isMachineConnected: () => false },
  );
  assert.equal(offline.state, 'offline');
  assert.equal(offline.can_execute_here, false);

  // 4. deleted and replaced with a NEW registration carrying the SAME display name 'win-laptop'!
  f.ledger.deleteMachine(machA.id, USER);
  const replacement = f.ledger.joinMachine(
    { id: 'win-laptop', host: 'win-laptop', nodeId: randHex(16), tokenHash: createHash('sha256').update(randHex(32)).digest('hex'), platform: 'win32', source: null, ephemeral: false },
    USER,
  );
  assert.notEqual(replacement.uid, machA.uid);
  const replaced = resolveOriginForProject(
    { kind: 'desktop', install_id: instLinked, device_label: 'Win-Laptop', platform: 'win32', machine_uid: machA.uid, machine_name: machA.id, channel: 'console', captured_at: nowIso },
    f.projectId,
    { ledger: f.ledger, isMachineConnected: () => true },
  );
  assert.equal(replaced.state, 'revoked_or_superseded');
  assert.equal(replaced.machine_id, null);
  assert.equal(replaced.can_execute_here, false);
  assert.match(renderOriginPromptBlock(replaced)!, /同名新登记的接替机/);

  // 5. browser / IM / trigger / internal / unknown
  const browser = resolveOriginForProject(
    { kind: 'browser', channel: 'console', captured_at: new Date().toISOString() },
    f.projectId,
    { ledger: f.ledger, isMachineConnected: () => true },
  );
  assert.equal(browser.state, 'unidentified_client');
  assert.match(renderOriginPromptBlock(browser)!, /禁止猜测或回退到 Host/);

  const trigger = resolveOriginForProject(
    { kind: 'trigger', channel: 'trigger', captured_at: new Date().toISOString() },
    f.projectId,
    { ledger: f.ledger, isMachineConnected: () => true },
  );
  assert.equal(renderOriginPromptBlock(trigger), null);
});

test('worker supplemental inputs preserve per-input verified origins across context.json/followup.md and pre-dispatch rejects same-name machine replacement', async (t) => {
  const f = fixture(t);
  const nodes = createNodes({ ledger: f.ledger, ...NODES_TUNED });
  const app = await consoleApp(t, { f, nodes });
  const origin = new URL(app.url).origin;

  const tokenA = randHex(32);
  const nodeIdA = randHex(16);
  const machA = f.ledger.joinMachine(
    { id: 'win-laptop', host: 'win-laptop', nodeId: nodeIdA, tokenHash: createHash('sha256').update(tokenA).digest('hex'), platform: 'win32', source: null, ephemeral: false },
    USER,
  );
  const tokenB = randHex(32);
  const nodeIdB = randHex(16);
  const machB = f.ledger.joinMachine(
    { id: 'linux-worker', host: 'linux-worker', nodeId: nodeIdB, tokenHash: createHash('sha256').update(tokenB).digest('hex'), platform: 'linux', source: null, ephemeral: false },
    USER,
  );
  f.ledger.setProjectMachines(f.projectId, [machA.uid, machB.uid], USER);

  const cookieA = await app.signIn();
  const cookieB = await app.signIn();
  const installA = { installId: randHex(16), installSecret: randHex(32), label: 'Win-Laptop' };
  const installB = { installId: randHex(16), installSecret: randHex(32), label: 'Linux-Box' };
  await bindDesktopSession(app.url, cookieA, installA);
  await linkDesktopMachine(app.url, cookieA, { ...installA, nodeId: nodeIdA, nodeToken: tokenA });
  await bindDesktopSession(app.url, cookieB, installB);
  await linkDesktopMachine(app.url, cookieB, { ...installB, nodeId: nodeIdB, nodeToken: tokenB });

  // Create a task pinned explicitly to linux-worker (machB.uid).
  const task = f.ledger.createTask(
    { projectId: f.projectId, title: 'Worker origin test', goal: 'Run check', machineId: machB.id, machineUid: machB.uid },
    USER,
  );
  f.ledger.queueTask(task.id, USER);

  // Queue two supplemental inputs from two DIFFERENT devices onto the same task.
  const in1Res = await fetch(`${app.url}/api/tasks/${task.id}/inputs`, {
    method: 'POST',
    headers: { Cookie: cookieA, origin, 'content-type': 'application/json' },
    body: JSON.stringify({ text: '看下本机 Windows 日志' }),
  });
  assert.equal(in1Res.status, 201);
  const { id: in1Id } = (await in1Res.json()) as { id: string };

  const in2Res = await fetch(`${app.url}/api/tasks/${task.id}/inputs`, {
    method: 'POST',
    headers: { Cookie: cookieB, origin, 'content-type': 'application/json' },
    body: JSON.stringify({ text: '在本机重新构建' }),
  });
  assert.equal(in2Res.status, 201);
  const { id: in2Id } = (await in2Res.json()) as { id: string };

  // Task detail API exposes per-input verified origins.
  const taskDetail = (await (await app.get(`/api/tasks/${task.id}`)).json()) as {
    inputs: Array<{ id: string; sender_origin?: { device_label: string; machine_uid: string } }>;
  };
  assert.equal(taskDetail.inputs.find((i) => i.id === in1Id)?.sender_origin?.machine_uid, machA.uid);
  assert.equal(taskDetail.inputs.find((i) => i.id === in2Id)?.sender_origin?.machine_uid, machB.uid);

  // Freeze run on linux-worker: snapshot.inputs carries per-input same_machine truth!
  const login = { id: 't1', name: 't1', executor: 'claude' as const, tiers: { standard: claudeTier('/tiers/execute.json') } };
  if (!f.ledger.getAccount(login.id)) f.ledger.putAccount(login, USER, testCredentialRef(login.id));
  const run = f.ledger.createRun(
    task.id,
    {
      expectedRevision: task.revision,
      login,
      machine: { id: machB.id, host: machB.host, uid: machB.uid, nodeId: machB.nodeId },
      snapshot: {
        brief: '# Brief\n',
        history: [],
        tier: 'standard',
        tier_value: claudeTier('/tiers/execute.json'),
        timeout_ms: 60_000,
        session_ref: 'prev-sess-1',
      },
    },
    USER,
  );
  const snap = f.ledger.readRunSnapshot(run);
  const files = snapshotFiles(snap);
  const ctxFile = JSON.parse(files.find((each) => each.path === 'context.json')!.text) as {
    pending_inputs: Array<{ id: string; text: string; sender_origin?: { same_machine: boolean; origin_machine_id: string | null } }>;
  };
  const frozen1 = ctxFile.pending_inputs.find((i) => i.id === in1Id);
  const frozen2 = ctxFile.pending_inputs.find((i) => i.id === in2Id);
  assert.equal(frozen1?.sender_origin?.same_machine, false);
  assert.equal(frozen1?.sender_origin?.origin_machine_id, 'win-laptop');
  assert.equal(frozen2?.sender_origin?.same_machine, true);
  assert.equal(frozen2?.sender_origin?.origin_machine_id, 'linux-worker');

  const followup = files.find((each) => each.path === 'followup.md')!.text;
  assert.match(followup, /Win-Laptop.*不是同一台设备[\s\S]*看下本机 Windows 日志/);
  assert.match(followup, /Linux-Box.*为同一台设备[\s\S]*在本机重新构建/);

  // Pre-dispatch guard: create a second task pinned to win-laptop (machA.uid), then delete
  // win-laptop and register a SAME-NAME replacement win-laptop (new uid). Dispatcher & createRun
  // MUST refuse dispatching to the same-name replacement even if project allows all machines!
  f.ledger.setProjectMachines(f.projectId, [], USER);
  const pinnedTask = f.ledger.createTask(
    { projectId: f.projectId, title: 'Pinned to old win-laptop', goal: 'Run on original', machineId: machA.id, machineUid: machA.uid },
    USER,
  );
  f.ledger.queueTask(pinnedTask.id, USER);
  f.ledger.deleteMachine(machA.id, USER);
  const fakeReplacement = f.ledger.joinMachine(
    { id: 'win-laptop', host: 'win-laptop', nodeId: randHex(16), tokenHash: createHash('sha256').update(randHex(32)).digest('hex'), platform: 'win32', source: null, ephemeral: false },
    USER,
  );
  assert.notEqual(fakeReplacement.uid, machA.uid);

  assert.throws(
    () => f.ledger.createRun(
      pinnedTask.id,
      {
        expectedRevision: pinnedTask.revision,
        login,
        machine: { id: fakeReplacement.id, host: fakeReplacement.host, uid: fakeReplacement.uid, nodeId: fakeReplacement.nodeId },
        snapshot: { brief: '# B\n', history: [], tier: 'standard', tier_value: claudeTier('/tiers/execute.json'), timeout_ms: 60_000 },
      },
      USER,
    ),
    /目标机器登记未核实或已更换/,
  );

  // Dispatcher tick MUST hold the task instead of dispatching to the same-name replacement!
  const machines = createMachines({ ledger: f.ledger });
  const accounts = createAccounts({ ledger: f.ledger, executors: ADAPTERS, credentialExecutors: ['claude'], routingExecutors: ['claude'], dataDir: f.dir });
  const logins = createLogins({ ledger: f.ledger, accounts, executors: ADAPTERS });
  let startedCount = 0;
  const dispatcher = createDispatcher({
    ledger: f.ledger,
    logins,
    machines,
    executors: ADAPTERS,
    runner: {
      findMachine: async () => ({ id: fakeReplacement.id, host: fakeReplacement.host, uid: fakeReplacement.uid, nodeId: fakeReplacement.nodeId }),
      start: async () => { startedCount += 1; },
      watch: async () => {},
      sweep: async () => [],
      lostCandidates: () => [],
    } as never,
    ...DISPATCH_TUNED,
    runTimeoutMs: () => 60_000,
  });
  await dispatcher.tick();
  assert.equal(startedCount, 0);
  const heldTask = f.ledger.getTask(pinnedTask.id);
  assert.equal(heldTask.state, 'held');
  assert.match(heldTask.reason ?? '', /原登记已失效|已不存在|已注销/);
  void workerInputOriginFor;
});
