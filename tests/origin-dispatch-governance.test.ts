// Guards real O-02 server-side enforcement in create_task -> queue -> dispatcher/createRun,
// historical origin vs current desktop execution permission separation (independent CLI intact),
// and O-01 governance alignment of POST /api/desktop/devices/:id/revoke with manage_console_sessions.
import './guard.ts';
import assert from 'node:assert/strict';
import { createHash, createHmac, randomBytes } from 'node:crypto';
import { test } from 'node:test';
import { ADAPTERS } from '../adapters/all.ts';
import { createActionCards } from '../service/action-cards.ts';
import { createCardHandlers } from '../service/config-actions/cards.ts';
import { CONFIG_ROUTE_MANIFEST } from '../service/config-route-manifest.ts';
import { createDesktopDevices } from '../service/desktop-devices.ts';
import { taskRepairScope } from '../service/executor-repair-scope.ts';
import { createDispatcher } from '../service/dispatcher.ts';
import { renderMessageOriginSectionFor } from '../service/message-origin.ts';
import { createMachines } from '../service/machines.ts';
import { createNodes } from '../service/nodes.ts';
import { createSettings } from '../service/settings.ts';
import { createTools } from '../service/tools.ts';
import { consoleApp } from './console-helpers.ts';
import {
  claudeTier,
  DISPATCH_TUNED,
  fixture,
  memoryLogins,
  NODES_TUNED,
  noAccept,
  testCredentialRef,
  USER,
} from './helpers.ts';

// Strict loopback-only isolation: zero external requests, zero real providers.
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);
const rawFetch = globalThis.fetch;
globalThis.fetch = (input, init) => {
  const url = new URL(input instanceof Request ? input.url : input);
  if (!LOOPBACK_HOSTS.has(url.hostname)) {
    return Promise.reject(new Error(`Loopback-only test guard blocked non-loopback fetch: ${url.origin}${url.pathname}`));
  }
  return rawFetch(input, init);
};

const randHex = (bytes: number): string => randomBytes(bytes).toString('hex');

function hmacProof(installSecret: string, action: string, ticket: string, installId: string): string {
  const keyHex = createHash('sha256').update(installSecret).digest('hex');
  return createHmac('sha256', keyHex)
    .update(`tycho-desktop-v1:${action}:${ticket}:${installId}`)
    .digest('hex');
}

async function bindAndLinkDesktop(
  appUrl: string,
  cookie: string,
  opts: { label: string; platform?: string; nodeId?: string; nodeToken?: string },
): Promise<{ installId: string; installSecret: string }> {
  const origin = new URL(appUrl).origin;
  const installId = randHex(16);
  const installSecret = randHex(32);
  const chRes = await fetch(`${appUrl}/api/desktop/bind/challenge`, {
    method: 'POST',
    headers: { Cookie: cookie, origin },
  });
  assert.equal(chRes.status, 201);
  const { ticket: bindTicket } = (await chRes.json()) as { ticket: string };
  const bindRes = await fetch(`${appUrl}/api/desktop/bind/complete`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      ticket: bindTicket,
      install_id: installId,
      install_secret: installSecret,
      proof: hmacProof(installSecret, 'bind', bindTicket, installId),
      device_label: opts.label,
      platform: opts.platform ?? 'win32',
      arch: 'x64',
      app_version: '0.2.6',
    }),
  });
  assert.equal(bindRes.status, 200);
  if (opts.nodeId && opts.nodeToken) {
    const actRes = await fetch(`${appUrl}/api/desktop/device/action-ticket`, {
      method: 'POST',
      headers: { Cookie: cookie, origin, 'content-type': 'application/json' },
      body: JSON.stringify({ action: 'enable_execution' }),
    });
    assert.equal(actRes.status, 201);
    const { ticket: actTicket } = (await actRes.json()) as { ticket: string };
    const linkRes = await fetch(`${appUrl}/api/desktop/device/link-existing`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        ticket: actTicket,
        install_id: installId,
        proof: hmacProof(installSecret, 'enable_execution', actTicket, installId),
        node_id: opts.nodeId,
        node_token: opts.nodeToken,
      }),
    });
    assert.equal(linkRes.status, 200);
  }
  return { installId, installSecret };
}

// The CLI registration and machine name stay identical under all three selection modes.
// Only the origin-selected task depends on the desktop permission.
for (const change of ['disable', 'unlink', 'revoke', 'race', 'explicit', 'default', 'unpin', 'unknown'] as const) {
  test(`O-02 queued origin after restart (${change}): desktop permission is distinct from independent CLI`, async t => {
    const f = fixture(t);
    const token = randHex(32);
    const cli = f.ledger.joinMachine({
      id: 'independent', host: 'independent', nodeId: randHex(16), platform: 'win32',
      tokenHash: createHash('sha256').update(token).digest('hex'), source: null, ephemeral: false,
    }, USER);
    f.ledger.setProjectMachines(f.projectId, [cli.uid], USER);
    const lead = f.ledger.createLead(f.projectId, { name: '测试分管', default_machine_id: cli.id }, USER);
    const connected = (id: string) => id === cli.id;
    const nodes = { ...createNodes({ ledger: f.ledger, ...NODES_TUNED }), connected };
    const app = await consoleApp(t, { f, nodes });
    const { installId } = await bindAndLinkDesktop(app.url, app.cookie, {
      label: '桌面端', nodeId: cli.nodeId, nodeToken: token,
    });
    const msg = await app.post('/api/messages', { project_id: f.projectId, lead_id: lead.id, text: '在本机执行' });
    assert.equal(msg.status, 201);
    const messageId = ((await msg.json()) as { id: string }).id;
    const login = { id: 'approved', name: 'approved', executor: 'claude', tiers: { standard: claudeTier('/tiers/execute.json') } };
    f.ledger.putAccount(login, USER, testCredentialRef(login.id));
    const logins = memoryLogins({ [login.id]: login });
    const tools = createTools({ ledger: f.ledger, dataDir: f.dir, runner: app.runner, logins,
      machines: createMachines({ ledger: f.ledger }), accept: noAccept, nodes });
    const target = change === 'default' ? {} : change === 'explicit'
      ? { run_on_origin: true, machine_id: cli.id } : { run_on_origin: true };
    const res = await tools.call('create_task', { title: change, goal: change, ...target },
      { actor: 'router', messageId }, { projectId: f.projectId, leadId: lead.id });
    assert.equal(res.isError, undefined, res.content[0]?.text);
    const task = res.content[0]!.text.match(/任务已创建并排队：([0-9A-Z]+)/)![1]!;
    const approved = taskRepairScope(f.ledger, task, f.projectId, cli, login.executor);
    assert.ok(approved, 'eligible before revocation');
    if (change === 'unknown') {
      f.force("UPDATE message SET origin_json = '{}' WHERE id = ?", messageId);
    } else if (change === 'disable' || change === 'explicit' || change === 'default') {
      assert.equal((await app.post('/api/desktop/device/disable')).status, 200);
    } else if (change === 'unpin') {
      f.ledger.updateTask(task, { machineId: null }, { actor: 'router', messageId });
    } else if (change !== 'race') {
      f.ledger.updateDesktopClient(installId, { machine_uid: null, node_id: null }, 'desktop_client.unlink', {}, USER);
      if (change === 'revoke') {
        const other = await app.signIn();
        assert.equal((await app.post(`/api/desktop/devices/${installId}/revoke`, {}, { Cookie: other, ...app.origin })).status, 200);
      }
    }
    await app.http.close();
    f.ledger.close();
    const ledger = f.open();
    assert.equal(ledger.getMachine(cli.id)?.uid, cli.uid);
    const independent = change === 'explicit' || change === 'default';
    assert.equal(ledger.getTask(task).origin_message_id, independent ? null : messageId);
    const scope = taskRepairScope(ledger, task, f.projectId, cli, login.executor);
    assert.equal(scope?.digest, independent || change === 'race' ? approved.digest : undefined, 'repair must also require the original desktop grant');
    if (change === 'race') {
      assert.throws(() => ledger.createRun(task, {
        expectedRevision: ledger.getTask(task).revision, login,
        machine: { id: cli.id, host: cli.host, uid: cli.uid, nodeId: cli.nodeId },
        snapshot: { brief: 'test', timeout_ms: 60_000 },
      }, USER), /离线/);
    }
    const started: string[] = [];
    const dispatcher = createDispatcher({
      ledger, logins, connected, machines: createMachines({ ledger }), executors: ADAPTERS,
      runner: {
        lostCandidates: () => [], presume: async () => 'unknown', sweep: async () => {},
        findMachine: async (_login, offered) => {
          if (change === 'race' && ledger.getDesktopClient(installId)?.execution_opt_in) {
            ledger.updateDesktopClient(installId, { execution_opt_in: false }, 'desktop_client.disable_execution', {}, USER);
          }
          return offered.find(m => connected(m.id));
        },
        launch: async run => { started.push(run.task_id); },
        watch: async () => {},
      },
      ...DISPATCH_TUNED, runTimeoutMs: () => 60_000,
    });
    await dispatcher.tick();
    assert.equal(ledger.listRuns(task).length, independent ? 1 : 0);
    assert.deepEqual(started, independent ? [task] : []);
    if (!independent) assert.equal(ledger.getTask(task).state, 'held');
  });
}

test('O-02 real pipeline: create_task(run_on_origin) -> queue -> dispatcher/createRun handles A/B alternation, default-machine counterexamples, disable/unlink with live CLI, mixed steer, and UID replacement', async (t) => {
  const f = fixture(t);
  const connected = new Set<string>();
  const nodes = createNodes({ ledger: f.ledger, ...NODES_TUNED });
  // Controlled online-state double wrapping real nodes without any external network.
  const nodesView = { ...nodes, connected: (id: string) => connected.has(id) };
  const app = await consoleApp(t, { f, nodes: nodesView });
  const origin = new URL(app.url).origin;

  // Join 3 real machines: mach-a (Desktop A / independent CLI), mach-b (Desktop B), work-default (Lead default machine).
  const tokA = randHex(32);
  const nodeIdA = randHex(16);
  const machA = f.ledger.joinMachine(
    { id: 'mach-a', host: 'mach-a', nodeId: nodeIdA, tokenHash: createHash('sha256').update(tokA).digest('hex'), platform: 'win32', source: null, ephemeral: false },
    USER,
  );
  const tokB = randHex(32);
  const nodeIdB = randHex(16);
  const machB = f.ledger.joinMachine(
    { id: 'mach-b', host: 'mach-b', nodeId: nodeIdB, tokenHash: createHash('sha256').update(tokB).digest('hex'), platform: 'darwin', source: null, ephemeral: false },
    USER,
  );
  const tokDef = randHex(32);
  const nodeIdDef = randHex(16);
  const machDef = f.ledger.joinMachine(
    { id: 'work-default', host: 'work-default', nodeId: nodeIdDef, tokenHash: createHash('sha256').update(tokDef).digest('hex'), platform: 'linux', source: null, ephemeral: false },
    USER,
  );
  connected.add(machA.id);
  connected.add(machB.id);
  connected.add(machDef.id);

  // Project P1 authorizes mach-a, mach-b, work-default; Lead has default_machine_id = 'work-default'!
  f.ledger.setProjectMachines(f.projectId, [machA.uid, machB.uid, machDef.uid], USER);
  const leadP1 = f.ledger.createLead(
    f.projectId,
    { name: '研发分管', default_machine_id: machDef.id },
    USER,
  );

  // Project P2 authorizes ONLY work-default (NOT mach-a!), and ALSO has Lead default_machine_id = 'work-default'!
  const projectP2 = f.ledger.createProject({ name: 'Restricted P2', loginMode: 'all' }, USER);
  f.ledger.setProjectMachines(projectP2, [machDef.uid], USER);
  const leadP2 = f.ledger.createLead(
    projectP2,
    { name: '受限分管', default_machine_id: machDef.id },
    USER,
  );

  // Login + controlled Runner + real Dispatcher + real Tools.
  const login = { id: 'l-claude', name: 'l-claude', executor: 'claude' as const, tiers: { standard: claudeTier('/tiers/execute.json') } };
  f.ledger.putAccount(login, USER, testCredentialRef(login.id));
  const logins = memoryLogins({ [login.id]: login });
  const startedRuns: Array<{ taskId: string; runId: string; machineId: string; machineUid: string | null }> = [];
  const fakeRunner = {
    findMachine: async (_login: unknown, offered: Array<{ id: string; uid: string }>) => offered.find((m) => connected.has(m.id)),
    launch: async (run: { id: string; task_id: string; machine_id: string }) => {
      const snap = f.ledger.readRunSnapshot(run as never) as { machine_uid?: string };
      startedRuns.push({ taskId: run.task_id, runId: run.id, machineId: run.machine_id, machineUid: snap.machine_uid ?? null });
    },
    watch: async () => {},
    sweep: async () => [],
    lostCandidates: () => [],
    probe: async () => true,
    stop: async () => true,
    readReportFile: async () => null,
    recoverRunReport: async () => null,
  };
  const machines = createMachines({ ledger: f.ledger });
  const dispatcher = createDispatcher({
    ledger: f.ledger,
    logins,
    machines,
    executors: ADAPTERS,
    runner: fakeRunner as never,
    connected: (id) => connected.has(id),
    ...DISPATCH_TUNED,
    runTimeoutMs: () => 60_000,
  });
  const tools = createTools({
    ledger: f.ledger,
    dataDir: f.dir,
    runner: fakeRunner as never,
    logins,
    machines,
    accept: noAccept,
    nodes: nodesView as never,
  });

  // Bind Desktop A -> mach-a, Desktop B -> mach-b, Desktop C -> console_only, plus plain Web Browser.
  const cookieA = await app.signIn();
  const cookieB = await app.signIn();
  const cookieConsoleOnly = await app.signIn();
  const cookieBrowser = await app.signIn();
  const deskA = await bindAndLinkDesktop(app.url, cookieA, { label: 'Desk-A', platform: 'win32', nodeId: nodeIdA, nodeToken: tokA });
  const deskB = await bindAndLinkDesktop(app.url, cookieB, { label: 'Desk-B', platform: 'darwin', nodeId: nodeIdB, nodeToken: tokB });
  await bindAndLinkDesktop(app.url, cookieConsoleOnly, { label: 'Desk-ConsoleOnly', platform: 'win32' });

  const sendMsg = async (cookie: string, projectId: string, text: string, leadId?: string): Promise<string> => {
    const res = await fetch(`${app.url}/api/messages`, {
      method: 'POST',
      headers: { Cookie: cookie, origin, 'content-type': 'application/json' },
      body: JSON.stringify({ project_id: projectId, ...(leadId ? { lead_id: leadId } : {}), text }),
    });
    assert.equal(res.status, 201);
    return ((await res.json()) as { id: string }).id;
  };

  // 1. A/B alternating "本机" in the SAME topic under a Lead whose default_machine_id is work-default!
  const mA1 = await sendMsg(cookieA, f.projectId, '执行一次本机构建', leadP1.id);
  // Model attempting to pass self-claimed sender_origin MUST be rejected by strict schema validation!
  const resSpoof = await tools.call(
    'create_task',
    {
      title: 'Spoofed',
      goal: 'must reject unknown origin field',
      run_on_origin: true,
      sender_origin: { kind: 'desktop', install_id: deskB.installId, machine_uid: machB.uid },
    },
    { actor: 'router', messageId: mA1, messageIds: [mA1] },
    { projectId: f.projectId, leadId: leadP1.id },
  );
  assert.equal(resSpoof.isError, true);
  assert.match(resSpoof.content[0]!.text, /未知参数/);

  const resA1 = await tools.call(
    'create_task',
    { title: 'A-local', goal: 'build on A', run_on_origin: true },
    { actor: 'router', messageId: mA1, messageIds: [mA1] },
    { projectId: f.projectId, leadId: leadP1.id },
  );
  assert.equal(resA1.isError, undefined, `expected A-local to succeed, got: ${resA1.content[0]?.text}`);
  const taskA1Id = resA1.content[0]!.text.match(/任务已创建并排队：([0-9A-Z]+)/)![1]!;
  const taskA1 = f.ledger.getTask(taskA1Id);
  assert.equal(taskA1.machine_id, machA.id);
  assert.equal(taskA1.machine_uid, machA.uid);

  const mB1 = await sendMsg(cookieB, f.projectId, '现在换到这台 Mac 跑单测', leadP1.id);
  const resB1 = await tools.call(
    'create_task',
    { title: 'B-local', goal: 'test on B', run_on_origin: true },
    { actor: 'router', messageId: mB1, messageIds: [mB1] },
    { projectId: f.projectId, leadId: leadP1.id },
  );
  assert.equal(resB1.isError, undefined, `expected B-local to succeed, got: ${resB1.content[0]?.text}`);
  const taskB1Id = resB1.content[0]!.text.match(/任务已创建并排队：([0-9A-Z]+)/)![1]!;
  const taskB1 = f.ledger.getTask(taskB1Id);
  assert.equal(taskB1.machine_id, machB.id);
  assert.equal(taskB1.machine_uid, machB.uid);

  await dispatcher.tick();
  assert.ok(startedRuns.some((r) => r.taskId === taskA1Id && r.machineId === machA.id && r.machineUid === machA.uid));
  assert.ok(startedRuns.some((r) => r.taskId === taskB1Id && r.machineId === machB.id && r.machineUid === machB.uid));

  // 2. Ordinary unspecified task (NO run_on_origin) STILL preserves Lead default_machine_id even if text mentions "本机" (zero keyword guessing!).
  const mTextOnly = await sendMsg(cookieA, f.projectId, '请在本机顺便看下状态', leadP1.id);
  const resDefault = await tools.call(
    'create_task',
    { title: 'Ordinary default', goal: 'run on lead default' },
    { actor: 'router', messageId: mTextOnly, messageIds: [mTextOnly] },
    { projectId: f.projectId, leadId: leadP1.id },
  );
  assert.equal(resDefault.isError, undefined);
  const taskDefId = resDefault.content[0]!.text.match(/任务已创建并排队：([0-9A-Z]+)/)![1]!;
  assert.equal(f.ledger.getTask(taskDefId).machine_id, machDef.id);

  // 3. Explicit authorized machine_id ALWAYS takes priority over run_on_origin (even from console-only/unauthorized session!).
  const mConsole = await sendMsg(cookieConsoleOnly, f.projectId, '在 work-default 跑', leadP1.id);
  const resExplicit = await tools.call(
    'create_task',
    { title: 'Explicit wins', goal: 'run explicitly', machine_id: machDef.id, run_on_origin: true },
    { actor: 'router', messageId: mConsole, messageIds: [mConsole] },
    { projectId: f.projectId, leadId: leadP1.id },
  );
  assert.equal(resExplicit.isError, undefined);
  const taskExpId = resExplicit.content[0]!.text.match(/任务已创建并排队：([0-9A-Z]+)/)![1]!;
  assert.equal(f.ledger.getTask(taskExpId).machine_id, machDef.id);

  // 4. O-02 CRITICAL COUNTEREXAMPLE: Cross-project unauthorized origin WITH working Lead default_machine_id = 'work-default'!
  const mUnauthP2 = await sendMsg(cookieA, projectP2, '在本机跑受限项目', leadP2.id);
  const tasksBeforeP2 = f.ledger.listTasks({ projectId: projectP2 }).length;
  const resUnauth = await tools.call(
    'create_task',
    { title: 'Blocked unauth', goal: 'must not fall back to work-default', run_on_origin: true },
    { actor: 'router', messageId: mUnauthP2, messageIds: [mUnauthP2] },
    { projectId: projectP2, leadId: leadP2.id },
  );
  assert.equal(resUnauth.isError, true);
  assert.match(resUnauth.content[0]!.text, /ORIGIN_MACHINE_NOT_AUTHORIZED/);
  assert.equal(f.ledger.listTasks({ projectId: projectP2 }).length, tasksBeforeP2, 'must create ZERO tasks on unauthorized origin');

  // 5. Mixed Steer ([mA1, mB1] and [mA1, mBrowser]): MUST refuse & create ZERO tasks!
  const mBrowser = await sendMsg(cookieBrowser, f.projectId, '浏览器追加在本机跑', leadP1.id);
  const tasksBeforeNeg = f.ledger.listTasks({ projectId: f.projectId }).length;
  const resMixedAB = await tools.call(
    'create_task',
    { title: 'Mixed A+B', goal: 'blocked', run_on_origin: true },
    { actor: 'router', messageId: mA1, messageIds: [mA1, mB1] },
    { projectId: f.projectId, leadId: leadP1.id },
  );
  assert.equal(resMixedAB.isError, true);
  assert.match(resMixedAB.content[0]!.text, /混合|多/);

  const resMixedBrowser = await tools.call(
    'create_task',
    { title: 'Mixed A+Browser', goal: 'blocked', run_on_origin: true },
    { actor: 'router', messageId: mA1, messageIds: [mA1, mBrowser] },
    { projectId: f.projectId, leadId: leadP1.id },
  );
  assert.equal(resMixedBrowser.isError, true);

  // 6. Console-only, browser, unknown/no-ctx, and offline origin: ALL refused, ZERO tasks created!
  const resConsoleOnly = await tools.call(
    'create_task',
    { title: 'Console-only', goal: 'blocked', run_on_origin: true },
    { actor: 'router', messageId: mConsole, messageIds: [mConsole] },
    { projectId: f.projectId, leadId: leadP1.id },
  );
  assert.equal(resConsoleOnly.isError, true);

  const resBrowser = await tools.call(
    'create_task',
    { title: 'Browser', goal: 'blocked', run_on_origin: true },
    { actor: 'router', messageId: mBrowser, messageIds: [mBrowser] },
    { projectId: f.projectId, leadId: leadP1.id },
  );
  assert.equal(resBrowser.isError, true);

  const resNoCtx = await tools.call(
    'create_task',
    { title: 'No ctx', goal: 'blocked', run_on_origin: true },
    { actor: 'router' },
    { projectId: f.projectId, leadId: leadP1.id },
  );
  assert.equal(resNoCtx.isError, true);

  connected.delete(machA.id);
  const resOffline = await tools.call(
    'create_task',
    { title: 'Offline A', goal: 'blocked', run_on_origin: true },
    { actor: 'router', messageId: mA1, messageIds: [mA1] },
    { projectId: f.projectId, leadId: leadP1.id },
  );
  assert.equal(resOffline.isError, true);
  assert.match(resOffline.content[0]!.text, /离线/);
  connected.add(machA.id);

  assert.equal(f.ledger.listTasks({ projectId: f.projectId }).length, tasksBeforeNeg, 'none of the blocked counterexamples may create a task');

  // 7. Historical origin vs CURRENT desktop execution permission:
  // Disable Desktop A local execution while independent CLI mach-a stays ONLINE & authorized!
  const disRes = await fetch(`${app.url}/api/desktop/device/disable`, {
    method: 'POST',
    headers: { Cookie: cookieA, origin },
  });
  assert.equal(disRes.status, 200);
  // Old message mA1 (sent BEFORE disable!) MUST NOT execute via run_on_origin!
  const resAfterDisable = await tools.call(
    'create_task',
    { title: 'Stale origin after disable', goal: 'must block', run_on_origin: true },
    { actor: 'router', messageId: mA1, messageIds: [mA1] },
    { projectId: f.projectId, leadId: leadP1.id },
  );
  assert.equal(resAfterDisable.isError, true, 'historical message must NOT bypass disabled desktop execution');
  assert.equal(f.ledger.listTasks({ projectId: f.projectId }).length, tasksBeforeNeg);

  // Meanwhile, independent CLI mach-a is STILL online & explicitly usable!
  const resCliStillWorks = await tools.call(
    'create_task',
    { title: 'Explicit independent CLI', goal: 'must still work', machine_id: machA.id },
    { actor: 'router', messageId: mBrowser, messageIds: [mBrowser] },
    { projectId: f.projectId, leadId: leadP1.id },
  );
  assert.equal(resCliStillWorks.isError, undefined, 'disabling desktop opt-in must NOT break explicit independent CLI dispatch');

  // 8. Same-name machine UID replacement: both pre-create AND post-queue/pre-dispatch MUST block!
  const resPinnedB = await tools.call(
    'create_task',
    { title: 'Queued before B replaced', goal: 'pinned to old B uid', run_on_origin: true },
    { actor: 'router', messageId: mB1, messageIds: [mB1] },
    { projectId: f.projectId, leadId: leadP1.id },
  );
  assert.equal(resPinnedB.isError, undefined);
  const queuedBTaskId = resPinnedB.content[0]!.text.match(/任务已创建并排队：([0-9A-Z]+)/)![1]!;

  // Delete mach-b (confirmed) and join same-name replacement!
  f.ledger.deleteMachine(machB.id, USER, { confirmed: true });
  const machBReplacement = f.ledger.joinMachine(
    { id: 'mach-b', host: 'mach-b', nodeId: randHex(16), tokenHash: createHash('sha256').update(randHex(32)).digest('hex'), platform: 'darwin', source: null, ephemeral: false },
    USER,
  );
  assert.notEqual(machBReplacement.uid, machB.uid);
  connected.add(machBReplacement.id);

  // Pre-create: mB1 with run_on_origin MUST refuse (revoked_or_superseded)!
  const countBeforeRep = f.ledger.listTasks({ projectId: f.projectId }).length;
  const resAfterReplace = await tools.call(
    'create_task',
    { title: 'Must refuse same-name replacement', goal: 'blocked', run_on_origin: true },
    { actor: 'router', messageId: mB1, messageIds: [mB1] },
    { projectId: f.projectId, leadId: leadP1.id },
  );
  assert.equal(resAfterReplace.isError, true);
  assert.equal(f.ledger.listTasks({ projectId: f.projectId }).length, countBeforeRep);

  // Post-queue / pre-dispatch: dispatcher MUST NOT run queuedBTaskId on machBReplacement!
  const runsBeforeTick = startedRuns.length;
  await dispatcher.tick();
  assert.equal(
    startedRuns.slice(runsBeforeTick).some((r) => r.taskId === queuedBTaskId),
    false,
    'dispatcher must not dispatch pinned task to same-name replacement UID',
  );
  assert.equal(f.ledger.getTask(queuedBTaskId).state, 'held');

  // 9. Revoked desktop client: revoking deskA prevents run_on_origin AND prevents resurrection!
  const revA = await fetch(`${app.url}/api/desktop/devices/${deskA.installId}/revoke`, {
    method: 'POST',
    headers: { Cookie: cookieB, origin },
  });
  assert.equal(revA.status, 200);
  const resRevokedA = await tools.call(
    'create_task',
    { title: 'After revoke', goal: 'blocked', run_on_origin: true },
    { actor: 'router', messageId: mA1, messageIds: [mA1] },
    { projectId: f.projectId, leadId: leadP1.id },
  );
  assert.equal(resRevokedA.isError, true);
});

test('O-01 governance alignment: POST /api/desktop/devices/:id/revoke is governed by manage_console_sessions card (not exempt), preserves session/CSRF/ticket/CAS/non-resurrection, and exposes #226 reuse hooks', async (t) => {
  // 1. Manifest governance contract: no longer exempt!
  assert.deepEqual(
    CONFIG_ROUTE_MANIFEST['POST /api/desktop/devices/:id/revoke'],
    { kind: 'action_card', cardKind: 'manage_console_sessions' },
  );

  // 2. Real HTTP + ActionCards + DesktopDevices end-to-end card flow.
  const f = fixture(t);
  const nodes = createNodes({ ledger: f.ledger, ...NODES_TUNED });
  const settings = createSettings({ ledger: f.ledger });
  const desktopDevicesRef = createDesktopDevices({ ledger: f.ledger, isMachineConnected: nodes.connected });
  let revokeSideEffects: ((ev: { installId: string; revokedSessionIds: string[]; revokedMachineId: string | null }) => void) | undefined;
  const actionCards = createActionCards({
    ledger: f.ledger,
    ...createCardHandlers({
      ledger: f.ledger,
      settings,
      nodes: () => nodes,
      desktopDevices: () => desktopDevicesRef,
      onDesktopRevoked: (ev) => revokeSideEffects?.(ev),
    }),
  });
  const app = await consoleApp(t, { f, nodes, actionCards, desktopDevices: desktopDevicesRef });
  revokeSideEffects = ({ revokedSessionIds, revokedMachineId }) => {
    app.auth.evictSessions(revokedSessionIds);
    if (revokedMachineId) nodes.leave(revokedMachineId);
  };
  const origin = new URL(app.url).origin;

  // Bind Desktop X linked to mach-x.
  const tokX = randHex(32);
  const nodeIdX = randHex(16);
  const machX = f.ledger.joinMachine(
    { id: 'mach-x', host: 'mach-x', nodeId: nodeIdX, tokenHash: createHash('sha256').update(tokX).digest('hex'), platform: 'win32', source: null, ephemeral: false },
    USER,
  );
  const deskCookie = await app.signIn();
  const ownerCookie = await app.signIn();
  const deskX = await bindAndLinkDesktop(app.url, deskCookie, { label: 'Stolen-X', platform: 'win32', nodeId: nodeIdX, nodeToken: tokX });

  // #226 retirement read hook lists bound desktop without exposing public_key.
  const byUid = f.ledger.desktopStore.listByMachineUid(machX.uid);
  assert.equal(byUid.length, 1);
  assert.equal(byUid[0]!.install_id, deskX.installId);
  assert.equal('public_key' in byUid[0]!, false);

  // External turns MUST NOT even open manage_console_sessions card (no privilege expansion!).
  assert.throws(
    () => actionCards.request({
      cardKind: 'manage_console_sessions',
      reason: 'external attempt',
      target: { desktop_install_id: deskX.installId },
      projectId: f.projectId,
      actor: `router:${f.projectId}`,
      origin: 'external',
    }),
    /外部来源/,
  );

  // Request manage_console_sessions card targeting desktop_install_id (as Router/Lead).
  const reqCard = actionCards.request({
    cardKind: 'manage_console_sessions',
    reason: '撤销已遗失的桌面端 Stolen-X 绑定',
    target: { desktop_install_id: deskX.installId },
    projectId: f.projectId,
    actor: `router:${f.projectId}`,
    origin: 'owner',
  });
  assert.equal(reqCard.status, 'open');

  // Negative controls: unauthenticated / foreign-origin / missing-ticket submit MUST fail!
  assert.equal(
    (await fetch(`${app.url}/api/action-cards/${reqCard.card_id}/submit`, {
      method: 'POST',
      headers: { origin, 'content-type': 'application/json' },
      body: JSON.stringify({ op: 'revoke_desktop', desktop_install_id: deskX.installId }),
    })).status,
    401,
  );
  assert.equal(
    (await fetch(`${app.url}/api/action-cards/${reqCard.card_id}/begin`, {
      method: 'POST',
      headers: { Cookie: ownerCookie, origin: 'https://evil.example' },
    })).status,
    403,
  );

  // Owner browser opens card (begin) -> receives single-use ticket -> submits revocation!
  const beginRes = await fetch(`${app.url}/api/action-cards/${reqCard.card_id}/begin`, {
    method: 'POST',
    headers: { Cookie: ownerCookie, origin, 'content-type': 'application/json' },
    body: JSON.stringify({}),
  });
  assert.equal(beginRes.status, 200);
  const { ticket } = (await beginRes.json()) as { ticket: string };

  const submitRes = await fetch(`${app.url}/api/action-cards/${reqCard.card_id}/submit`, {
    method: 'POST',
    headers: { Cookie: ownerCookie, origin, 'content-type': 'application/json', 'X-Tycho-Card-Ticket': ticket },
    body: JSON.stringify({ op: 'revoke_desktop', desktop_install_id: deskX.installId }),
  });
  assert.equal(submitRes.status, 200);
  const submitted = (await submitRes.json()) as { card: { status: string } };
  assert.equal(submitted.card.status, 'completed');

  // Verify O-01 atomic effects: revoked_at set, desktop session invalidated (401), node_token voided, completeBind 403 DEVICE_REVOKED!
  const afterClient = f.ledger.desktopStore.get('local', deskX.installId);
  assert.ok(afterClient?.revoked_at);
  assert.equal(f.ledger.machineByNodeToken(createHash('sha256').update(tokX).digest('hex')), undefined);
  assert.equal((await fetch(`${app.url}/api/state`, { headers: { Cookie: deskCookie } })).status, 401);

  const chRetry = (await (await fetch(`${app.url}/api/desktop/bind/challenge`, {
    method: 'POST',
    headers: { Cookie: ownerCookie, origin },
  })).json()) as { ticket: string };
  const resurrectRes = await fetch(`${app.url}/api/desktop/bind/complete`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      ticket: chRetry.ticket,
      install_id: deskX.installId,
      install_secret: deskX.installSecret,
      device_label: 'Stolen-X',
      platform: 'win32',
      arch: 'x64',
      app_version: '0.2.6',
    }),
  });
  assert.equal(resurrectRes.status, 403);
  assert.equal(((await resurrectRes.json()) as { error_code?: string }).error_code, 'DEVICE_REVOKED');

  // Verify self-revocation via manage_console_sessions card emits Set-Cookie clear AND #226 revokeForMachineUid hook works cleanly.
  const tokY = randHex(32);
  const nodeIdY = randHex(16);
  const machY = f.ledger.joinMachine(
    { id: 'mach-y', host: 'mach-y', nodeId: nodeIdY, tokenHash: createHash('sha256').update(tokY).digest('hex'), platform: 'win32', source: null, ephemeral: false },
    USER,
  );
  const selfCookie = await app.signIn();
  const deskY = await bindAndLinkDesktop(app.url, selfCookie, { label: 'Self-Y', platform: 'win32', nodeId: nodeIdY, nodeToken: tokY });
  const selfCard = actionCards.request({
    cardKind: 'manage_console_sessions',
    reason: '撤销当前桌面端 Self-Y',
    target: { desktop_install_id: deskY.installId },
    projectId: f.projectId,
    actor: `router:${f.projectId}`,
    origin: 'owner',
  });
  const selfBegin = (await (await fetch(`${app.url}/api/action-cards/${selfCard.card_id}/begin`, {
    method: 'POST',
    headers: { Cookie: selfCookie, origin, 'content-type': 'application/json' },
    body: JSON.stringify({}),
  })).json()) as { ticket: string };
  const selfSubmit = await fetch(`${app.url}/api/action-cards/${selfCard.card_id}/submit`, {
    method: 'POST',
    headers: { Cookie: selfCookie, origin, 'content-type': 'application/json', 'X-Tycho-Card-Ticket': selfBegin.ticket },
    body: JSON.stringify({ op: 'revoke_desktop', desktop_install_id: deskY.installId }),
  });
  assert.equal(selfSubmit.status, 200);
  assert.match(selfSubmit.headers.get('set-cookie') ?? '', /Max-Age=0/);

  // #226 retirement hook `revokeForMachineUid`: revokes active desktop bound to a retiring machine UID.
  const tokZ = randHex(32);
  const nodeIdZ = randHex(16);
  const machZ = f.ledger.joinMachine(
    { id: 'mach-z', host: 'mach-z', nodeId: nodeIdZ, tokenHash: createHash('sha256').update(tokZ).digest('hex'), platform: 'win32', source: null, ephemeral: false },
    USER,
  );
  const cookieZ = await app.signIn();
  const deskZ = await bindAndLinkDesktop(app.url, cookieZ, { label: 'Retiring-Z', platform: 'win32', nodeId: nodeIdZ, nodeToken: tokZ });
  assert.equal(desktopDevicesRef.listForMachineUid(machZ.uid).length, 1);
  const retired = desktopDevicesRef.revokeForMachineUid(machZ.uid, USER);
  assert.deepEqual(retired.revokedInstallIds, [deskZ.installId]);
  assert.equal(retired.revokedMachineId, machZ.id);
  assert.equal(desktopDevicesRef.listForMachineUid(machZ.uid).length, 0);
  assert.ok(f.ledger.desktopStore.get('local', deskZ.installId)?.revoked_at);
});
// A route may carry a receipt, never the sender's privileges or a neighbouring turn.
test('F15/F57: an admitted single owner route pins the source receipt and retains only its constraints', async t => {
  const f = fixture(t);
  const { ledger, projectId } = f;
  const token = randHex(32);
  const cli = ledger.joinMachine({ id: 'origin', host: 'origin', nodeId: randHex(16), platform: 'win32',
    tokenHash: createHash('sha256').update(token).digest('hex'), source: null, ephemeral: false }, USER);
  ledger.setProjectMachines(projectId, [cli.uid], USER);
  const leadId = ledger.createLead(projectId, { name: '核验' }, USER).id;
  const sibling = ledger.createLead(projectId, { name: '旁观' }, USER).id;
  let online = true;
  const nodes = { ...createNodes({ ledger, ...NODES_TUNED }), connected: (id: string) => online && id === cli.id };
  const app = await consoleApp(t, { f, nodes });
  const { installId } = await bindAndLinkDesktop(app.url, app.cookie, { label: '发送端', nodeId: cli.nodeId, nodeToken: token });
  const tools = createTools({ ledger, dataDir: f.dir, runner: app.runner, logins: memoryLogins({}),
    machines: createMachines({ ledger }), accept: noAccept, nodes });
  const text = '只在本机核对平台，禁止写文件。';
  async function send(body: string) {
    const res = await app.post('/api/messages', { project_id: projectId, text: body });
    assert.equal(res.status, 201);
    return ((await res.json()) as { id: string }).id;
  }
  let seq = 0;
  function admit(messageId: string, name: string, messageIds = [messageId]) {
    const id = 'call-' + ++seq;
    ledger.startRouterCall({ id, projectId, messageId, messageIds, contextId: null, name, request: null });
    return { actor: 'router', messageId, messageIds, toolCallId: id };
  }
  const original = await send(text);
  const unrelated = await send('不相关的私事');
  assert.equal(ledger.takeNextTurn(projectId)?.message.id, original);
  async function route(instruction: string, ids = [original]) {
    const ctx = admit(original, 'route_to_lead', ids);
    const result = await tools.call('route_to_lead', { lead_id: leadId, instruction }, ctx, { projectId });
    assert.ok(!result.isError, result.content[0]!.text);
    ledger.finishRouterCall(ctx.toolCallId, 'returned', result.content[0]!.text);
    return JSON.parse(result.content[0]!.text).message_id as string;
  }
  const valid = await route(text);
  const turn = ledger.takeNextTurn(projectId, undefined, leadId)!;
  assert.equal(turn.message.id, valid);
  assert.equal(turn.message.channel, 'internal');
  const deps = { ledger, isMachineConnected: nodes.connected };
  assert.match(renderMessageOriginSectionFor(turn.message, deps)!, /run_on_origin=true/);
  assert.equal(renderMessageOriginSectionFor(turn.message, deps, true), null);
  const create = (ctx: ReturnType<typeof admit>, target = leadId, extra = {}) => tools.call('create_task',
    { title: '查平台', goal: '查平台', method_advice: '可读环境', run_on_origin: true, ...extra },
    ctx, { projectId, leadId: target, origin: 'internal' });
  const refused = async (ctx: ReturnType<typeof admit>, target = leadId, extra = {}) => {
    const before = f.count('task');
    const res = await create(ctx, target, extra);
    assert.equal(res.isError, true, res.content[0]!.text);
    assert.equal(f.count('task'), before);
  };
  await refused(admit(valid, 'create_task'), sibling);
  await refused(admit(original, 'create_task'));
  await refused(admit(valid, 'create_task', [original]));
  await refused(admit(valid, 'create_task', [valid, unrelated]));
  await refused(admit(valid, 'get_task'));
  const expired = admit(valid, 'create_task');
  ledger.finishRouterCall(expired.toolCallId, 'returned', '');
  await refused(expired);
  await refused(admit(valid, 'create_task'), leadId, { owner_message_ids: [original] });
  online = false;
  await refused(admit(valid, 'create_task'));
  online = true;
  const ctx = admit(valid, 'create_task');
  const result = await create(ctx);
  assert.ok(!result.isError, result.content[0]!.text);
  ledger.finishRouterCall(ctx.toolCallId, 'returned', result.content[0]!.text);
  const task = ledger.getTask(result.content[0]!.text.match(/任务已创建并排队：([0-9A-Z]+)/)![1]!);
  assert.equal(task.origin_message_id, original);
  assert.equal(task.machine_uid, cli.uid);
  assert.deepEqual(ledger.taskOwnerRequests(task.id, { leadId }).map(m => m.text), [text]);
  for (const other of [null, sibling]) assert.deepEqual(ledger.taskOwnerRequests(task.id, { leadId: other }), []);
  assert.deepEqual(ledger.taskOwnerRequests(task.id, { leadId, origin: 'external' }), []);
  ledger.finishMessage(valid, 'processed');
  for (const id of [await route('转述：' + text), await route(text, [original, unrelated])]) {
    ledger.takeNextTurn(projectId, undefined, leadId);
    await refused(admit(id, 'create_task'));
    ledger.finishMessage(id, 'processed');
  }
  ledger.finishMessage(original, 'processed');
  const login = { id: 'routed', name: 'routed', executor: 'claude', tiers: { standard: claudeTier('/tiers/execute.json') } };
  ledger.putAccount(login, USER, testCredentialRef(login.id));
  const run = () => ledger.createRun(task.id, {
    expectedRevision: task.revision, login, isMachineConnected: nodes.connected,
    machine: { id: cli.id, host: cli.host, uid: cli.uid, nodeId: cli.nodeId },
    snapshot: { brief: '核对', timeout_ms: 60_000 },
  }, USER);
  const disable = (enabled: boolean) => ledger.updateDesktopClient(installId, { execution_opt_in: enabled },
    enabled ? 'desktop_client.enable_execution' : 'desktop_client.disable_execution', {}, USER);
  disable(false);
  assert.throws(run, /原消息的本机执行权限已失效/);
  disable(true);
  f.force("UPDATE message SET text='其他文字' WHERE id=?", original);
  assert.throws(run, /原消息的本机执行权限已失效/);
  assert.deepEqual(ledger.taskOwnerRequests(task.id, { leadId }), []);
  assert.equal(ledger.listRuns(task.id).length, 0);
});
