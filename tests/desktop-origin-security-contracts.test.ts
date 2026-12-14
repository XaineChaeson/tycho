// Guards the WP3 Desktop & Verified Origin architectural contract counterexamples:
// O-01 (one-way revocation invalidating sessions + node_token + forbidding resurrection),
// non-truncating >200 device store + SQLite restart consistency, pool-node & overwrite refusal,
// HMAC challenge-response proof, O-02 (verified origin never authorizes or falls back),
// O-03 (mixed-origin steer never spoofs head desktop origin & preserves original text),
// offline origin fidelity in createRun, and live machine_uid re-verification on recovery.
import './guard.ts';
import assert from 'node:assert/strict';
import { createHash, createHmac, randomBytes } from 'node:crypto';
import { join } from 'node:path';
import { test } from 'node:test';
import { openLedger } from '../service/ledger.ts';
import { createNodes } from '../service/nodes.ts';
import { createDesktopDevices } from '../service/desktop-devices.ts';
import {
  enforceOriginExecutionTarget,
  forwardedOriginOf,
  renderSteeredMessageOrigins,
  workerInputOriginFor,
} from '../service/message-origin.ts';
import { recentRouterChat } from '../service/router-chat-recovery.ts';
import { consoleApp, LOGIN_TOKEN } from './console-helpers.ts';
import { claudeTier, fixture, NODES_TUNED, testCredentialRef, USER } from './helpers.ts';
import { NODE_PROTOCOL } from '../shared/node-protocol.ts';

function randHex(bytes: number): string {
  return randomBytes(bytes).toString('hex');
}

function hmacProof(installSecret: string, action: string, ticket: string, installId: string): string {
  const keyHex = createHash('sha256').update(installSecret).digest('hex');
  return createHmac('sha256', keyHex)
    .update(`tycho-desktop-v1:${action}:${ticket}:${installId}`)
    .digest('hex');
}

async function loginFreshSession(url: string): Promise<{ cookie: string; origin: string }> {
  const linkRes = await fetch(`${url}/api/login-links`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${LOGIN_TOKEN}` },
  });
  assert.equal(linkRes.status, 201);
  const { path } = (await linkRes.json()) as { path: string };
  const origin = new URL(url).origin;
  const credential = new URL(path, url).hash.slice(1);
  const loginRes = await fetch(`${url}/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded', origin },
    body: new URLSearchParams({ credential }),
    redirect: 'manual',
  });
  assert.equal(loginRes.status, 303);
  const rawCookie = loginRes.headers.get('set-cookie');
  assert.ok(rawCookie);
  return { cookie: rawCookie.split(';')[0]!, origin };
}

test('O-01: revoking a desktop installation invalidates bound sessions, device binding, and linked node_token, and completeBind refuses resurrection (403 DEVICE_REVOKED)', async (t) => {
  const f = fixture(t);
  const nodes = createNodes({ ledger: f.ledger, ...NODES_TUNED });
  const app = await consoleApp(t, { f, nodes });
  const origin = new URL(app.url).origin;

  // Owner session (used to manage & revoke) + Desktop session (stolen laptop).
  const desktopSession = await loginFreshSession(app.url);
  const installId = randHex(16);
  const installSecret = randHex(32);

  // Join a real node & link it to the Desktop installation.
  const nodeId = randHex(16);
  const nodeToken = randHex(32);
  const machine = f.ledger.joinMachine(
    {
      id: 'stolen-laptop',
      host: 'stolen-laptop',
      nodeId,
      tokenHash: createHash('sha256').update(nodeToken).digest('hex'),
      platform: 'win32',
      source: null,
      ephemeral: false,
    },
    USER,
  );

  // Bind stolen laptop session.
  const ch1 = (await (await fetch(`${app.url}/api/desktop/bind/challenge`, {
    method: 'POST',
    headers: { Cookie: desktopSession.cookie, origin },
  })).json()) as { ticket: string };
  assert.equal(
    (await fetch(`${app.url}/api/desktop/bind/complete`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        ticket: ch1.ticket,
        install_id: installId,
        install_secret: installSecret,
        device_label: 'Stolen-Laptop',
        platform: 'win32',
        arch: 'x64',
        app_version: '0.2.6',
      }),
    })).status,
    200,
  );

  // Link the live node to this Desktop installation.
  const act1 = (await (await fetch(`${app.url}/api/desktop/device/action-ticket`, {
    method: 'POST',
    headers: { Cookie: desktopSession.cookie, origin, 'content-type': 'application/json' },
    body: JSON.stringify({ action: 'enable_execution' }),
  })).json()) as { ticket: string };
  assert.equal(
    (await fetch(`${app.url}/api/desktop/device/link-existing`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        ticket: act1.ticket,
        install_id: installId,
        install_secret: installSecret,
        node_id: nodeId,
        node_token: nodeToken,
      }),
    })).status,
    200,
  );

  // Mint an outstanding runtime_bootstrap ticket right before revocation.
  const pendingRt = (await (await fetch(`${app.url}/api/desktop/device/action-ticket`, {
    method: 'POST',
    headers: { Cookie: desktopSession.cookie, origin, 'content-type': 'application/json' },
    body: JSON.stringify({ action: 'runtime_bootstrap' }),
  })).json()) as { ticket: string };

  // Confirm node_token authenticates before revocation.
  const pollBefore = await fetch(`${app.url}/api/node/status`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${nodeToken}`, 'content-type': 'application/json' },
    body: JSON.stringify({ protocol: NODE_PROTOCOL, runs: [] }),
  });
  assert.equal(pollBefore.status, 200);

  // Owner revokes the stolen Desktop installation from another session.
  const revokeRes = await fetch(`${app.url}/api/desktop/devices/${installId}/revoke`, {
    method: 'POST',
    headers: { Cookie: app.cookie, origin, 'content-type': 'application/json' },
    body: JSON.stringify({}),
  });
  assert.equal(revokeRes.status, 200);

  // 1) Bound console session MUST immediately be invalidated (401, not 200 { device: null }).
  const deadSessionRes = await fetch(`${app.url}/api/desktop/device`, {
    headers: { Cookie: desktopSession.cookie },
  });
  assert.equal(deadSessionRes.status, 401);

  // 2) Linked machine node_token MUST immediately be invalidated (401).
  const pollAfter = await fetch(`${app.url}/api/node/status`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${nodeToken}`, 'content-type': 'application/json' },
    body: JSON.stringify({ protocol: NODE_PROTOCOL, runs: [] }),
  });
  assert.equal(pollAfter.status, 401);
  assert.equal(f.ledger.machineByNodeToken(createHash('sha256').update(nodeToken).digest('hex')), undefined);
  assert.ok(f.ledger.getMachine(machine.id)?.leftAt !== undefined);

  // 3) Outstanding action ticket MUST fail.
  const pendingRtRes = await fetch(`${app.url}/api/desktop/runtime/info`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ ticket: pendingRt.ticket, install_id: installId, install_secret: installSecret }),
  });
  assert.ok(pendingRtRes.status === 401 || pendingRtRes.status === 403);

  // 4) Even with a brand-new login session + valid bind ticket + genuine install_secret,
  //    completeBind MUST refuse resurrection with 403 DEVICE_REVOKED and keep revoked_at non-null!
  const freshSession = await loginFreshSession(app.url);
  const ch2 = (await (await fetch(`${app.url}/api/desktop/bind/challenge`, {
    method: 'POST',
    headers: { Cookie: freshSession.cookie, origin },
  })).json()) as { ticket: string };
  const resurrectRes = await fetch(`${app.url}/api/desktop/bind/complete`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      ticket: ch2.ticket,
      install_id: installId,
      install_secret: installSecret,
      device_label: 'Stolen-Laptop',
      platform: 'win32',
      arch: 'x64',
      app_version: '0.2.6',
    }),
  });
  assert.equal(resurrectRes.status, 403);
  const resurrectBody = (await resurrectRes.json()) as { error_code?: string };
  assert.equal(resurrectBody.error_code, 'DEVICE_REVOKED');
  assert.ok(f.ledger.getDesktopClient(installId)?.revoked_at !== null);
});

test('desktop client store never truncates past 200 devices and preserves revocation & active bindings across SQLite reopen', async (t) => {
  const f = fixture(t);
  const dbPath = join(f.dir, 'ledger.db');
  const devices = createDesktopDevices({ ledger: f.ledger });

  // Register and revoke device #0 first (the exact victim a 200-entry cap used to evict!).
  const revokedId = randHex(16);
  const revokedSecret = randHex(32);
  const s0 = { id: 'sess-0', created_at: new Date().toISOString(), last_seen_at: new Date().toISOString() };
  f.ledger.addConsoleSession(s0, USER, new Date(0).toISOString());
  const ch0 = devices.createBindChallenge(s0, false);
  devices.completeBind(
    { ticket: ch0.ticket, install_id: revokedId, install_secret: revokedSecret, device_label: 'Revoked-0', platform: 'win32', arch: 'x64', app_version: '0.2.6' },
    false,
  );
  devices.revokeDesktopClient(revokedId, USER);

  // Register 210 additional desktop installations (> old MAX_DESKTOP_CLIENTS = 200).
  const activeIds: string[] = [];
  for (let i = 1; i <= 210; i++) {
    const sid = `sess-${i}`;
    const sess = { id: sid, created_at: new Date().toISOString(), last_seen_at: new Date().toISOString() };
    f.ledger.addConsoleSession(sess, USER, new Date(0).toISOString());
    const id = randHex(16);
    activeIds.push(id);
    const ch = devices.createBindChallenge(sess, false);
    devices.completeBind(
      { ticket: ch.ticket, install_id: id, install_secret: randHex(32), device_label: `Desk-${i}`, platform: 'win32', arch: 'x64', app_version: '0.2.6' },
      false,
    );
  }

  // Close and reopen ledger from disk (real restart consistency verification).
  f.ledger.close();
  const reopened = openLedger(dbPath);
  try {
    const devicesAfter = createDesktopDevices({ ledger: reopened });

    assert.equal(reopened.listDesktopClients().length, 211);
    assert.ok(reopened.getDesktopClient(revokedId)?.revoked_at !== null, 'revoked device must never be evicted past 200');
    for (const id of [activeIds[0]!, activeIds[100]!, activeIds[209]!]) {
      assert.ok(reopened.getDesktopClient(id), `active device ${id} must survive >200 registrations and restart`);
    }

    // After restart, revoked device STILL cannot resurrect via completeBind.
    const sFresh = { id: 'sess-fresh', created_at: new Date().toISOString(), last_seen_at: new Date().toISOString() };
    reopened.addConsoleSession(sFresh, USER, new Date(0).toISOString());
    const chFresh = devicesAfter.createBindChallenge(sFresh, false);
    assert.throws(
      () => devicesAfter.completeBind(
        { ticket: chFresh.ticket, install_id: revokedId, install_secret: revokedSecret, device_label: 'Revoked-0', platform: 'win32', arch: 'x64', app_version: '0.2.6' },
        false,
      ),
      (err: unknown) => (err as { status?: number; code?: string }).status === 403 && (err as { code?: string }).code === 'DEVICE_REVOKED',
    );
  } finally {
    // Close explicitly before `fixture(t)`'s FIFO `t.after` hook removes the temp directory on Windows.
    reopened.close();
  }
});

test('pool nodes cannot be linked as personal desktop devices, bound sessions reject cross-install overwrite, and HMAC proof works without resending install_secret', async (t) => {
  const f = fixture(t);
  const nodes = createNodes({ ledger: f.ledger, ...NODES_TUNED });
  const app = await consoleApp(t, { f, nodes });
  const origin = new URL(app.url).origin;

  const installA = randHex(16);
  const secretA = randHex(32);

  // Initial registration with install_secret + proof.
  const ch1 = (await (await fetch(`${app.url}/api/desktop/bind/challenge`, {
    method: 'POST',
    headers: { Cookie: app.cookie, origin },
  })).json()) as { ticket: string };
  assert.equal(
    (await fetch(`${app.url}/api/desktop/bind/complete`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        ticket: ch1.ticket,
        install_id: installA,
        install_secret: secretA,
        proof: hmacProof(secretA, 'bind', ch1.ticket, installA),
        device_label: 'Win-A',
        platform: 'win32',
        arch: 'x64',
        app_version: '0.2.6',
      }),
    })).status,
    200,
  );

  // Attempting to silently overwrite the SAME session with a DIFFERENT install_id MUST fail 409.
  const chOverwrite = (await (await fetch(`${app.url}/api/desktop/bind/challenge`, {
    method: 'POST',
    headers: { Cookie: app.cookie, origin },
  })).json()) as { ticket: string };
  const overwriteRes = await fetch(`${app.url}/api/desktop/bind/complete`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      ticket: chOverwrite.ticket,
      install_id: randHex(16),
      install_secret: randHex(32),
      device_label: 'Hijack-B',
      platform: 'win32',
      arch: 'x64',
      app_version: '0.2.6',
    }),
  });
  assert.equal(overwriteRes.status, 409);
  assert.equal(((await overwriteRes.json()) as { error_code?: string }).error_code, 'SESSION_ALREADY_BOUND');

  // Reconnect on a new session using ONLY HMAC proof (NO install_secret on wire!) -> 200.
  const s2 = await loginFreshSession(app.url);
  const ch2 = (await (await fetch(`${app.url}/api/desktop/bind/challenge`, {
    method: 'POST',
    headers: { Cookie: s2.cookie, origin },
  })).json()) as { ticket: string };
  const proofReconnectRes = await fetch(`${app.url}/api/desktop/bind/complete`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      ticket: ch2.ticket,
      install_id: installA,
      proof: hmacProof(secretA, 'bind', ch2.ticket, installA),
      device_label: 'Win-A-Upgraded',
      platform: 'win32',
      arch: 'x64',
      app_version: '0.2.7',
    }),
  });
  assert.equal(proofReconnectRes.status, 200);

  // Pool node MUST be rejected by link-existing with 400 POOL_NODE_NOT_PERSONAL_DEVICE.
  const { token: poolToken } = f.ledger.nodePools.createPool({
    id: 'gpu-pool',
    name: 'GPU Pool',
    project_ids: [f.projectId],
    trust_local_executors: ['claude'],
  }, USER);
  const poolNodeToken = randHex(32);
  const poolNodeId = randHex(16);
  f.ledger.redeemPoolJoin({
    poolId: 'gpu-pool',
    poolToken,
    claimHash: createHash('sha256').update('claim-gpu-pool-1').digest('hex'),
    facts: { node_id: poolNodeId, name: 'gpu-pool-1', hostname: 'gpu-pool-1', platform: 'linux' },
    machineId: 'gpu-pool-1',
    tokenHash: createHash('sha256').update(poolNodeToken).digest('hex'),
    ephemeral: false,
    externalId: 'gpu-ext-1',
  }, USER);
  const actPool = (await (await fetch(`${app.url}/api/desktop/device/action-ticket`, {
    method: 'POST',
    headers: { Cookie: s2.cookie, origin, 'content-type': 'application/json' },
    body: JSON.stringify({ action: 'enable_execution' }),
  })).json()) as { ticket: string };
  const linkPoolRes = await fetch(`${app.url}/api/desktop/device/link-existing`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      ticket: actPool.ticket,
      install_id: installA,
      proof: hmacProof(secretA, 'enable_execution', actPool.ticket, installA),
      node_id: poolNodeId,
      node_token: poolNodeToken,
    }),
  });
  assert.equal(linkPoolRes.status, 400);
  assert.equal(((await linkPoolRes.json()) as { error_code?: string }).error_code, 'POOL_NODE_NOT_PERSONAL_DEVICE');
});

test('O-02: verified desktop origin never authorizes execution target or silently falls back to project default machine', async (t) => {
  const f = fixture(t);
  const machHomeWin = f.ledger.joinMachine(
    { id: 'home-win', host: 'home-win', nodeId: randHex(16), tokenHash: createHash('sha256').update(randHex(32)).digest('hex'), platform: 'win32', source: null, ephemeral: false },
    USER,
  );
  const machWorkLinux = f.ledger.joinMachine(
    { id: 'work-linux', host: 'work-linux', nodeId: randHex(16), tokenHash: createHash('sha256').update(randHex(32)).digest('hex'), platform: 'linux', source: null, ephemeral: false },
    USER,
  );
  // Project authorizes ONLY work-linux (not home-win).
  f.ledger.setProjectMachines(f.projectId, [machWorkLinux.uid], USER);

  const check = enforceOriginExecutionTarget(
    {
      kind: 'desktop',
      install_id: randHex(16),
      device_label: 'Home-Win',
      platform: 'win32',
      machine_uid: machHomeWin.uid,
      machine_name: machHomeWin.id,
      channel: 'console',
      captured_at: new Date().toISOString(),
    },
    f.projectId,
    { explicitMachineId: null, explicitPoolId: null, ownerIntentRunOnOrigin: true },
    { ledger: f.ledger, isMachineConnected: () => true },
  );
  assert.equal(check.ok, false);
  if (!check.ok) {
    assert.equal(check.code, 'ORIGIN_MACHINE_NOT_AUTHORIZED');
    assert.equal(check.allowFallbackToDefault, false);
  }

  // Creating a task explicitly pinned to unauthorized home-win ALSO fails (never falls back to work-linux).
  assert.throws(
    () => f.ledger.createTask({ projectId: f.projectId, title: 'Unauthorized origin', goal: 'Run on home-win', machineId: machHomeWin.id, machineUid: machHomeWin.uid }, USER),
  );
});

test('O-03: mixed-origin steer never spoofs head desktop origin, preserves verbatim text, reports real offline state in createRun, and re-verifies recovery history by machine_uid', async (t) => {
  const f = fixture(t);
  const nodes = createNodes({ ledger: f.ledger, ...NODES_TUNED });
  const app = await consoleApp(t, { f, nodes });
  const origin = new URL(app.url).origin;

  const tokenA = randHex(32);
  const nodeIdA = randHex(16);
  const machA = f.ledger.joinMachine(
    { id: 'mach-a', host: 'mach-a', nodeId: nodeIdA, tokenHash: createHash('sha256').update(tokenA).digest('hex'), platform: 'win32', source: null, ephemeral: false },
    USER,
  );
  const tokenB = randHex(32);
  const nodeIdB = randHex(16);
  const machB = f.ledger.joinMachine(
    { id: 'mach-b', host: 'mach-b', nodeId: nodeIdB, tokenHash: createHash('sha256').update(tokenB).digest('hex'), platform: 'linux', source: null, ephemeral: false },
    USER,
  );
  f.ledger.setProjectMachines(f.projectId, [machA.uid, machB.uid], USER);

  // Desktop A session + plain Web Browser session.
  const desktopCookie = await app.signIn();
  const browserCookie = await app.signIn();
  const installA = randHex(16);
  const secretA = randHex(32);
  const ch = (await (await fetch(`${app.url}/api/desktop/bind/challenge`, {
    method: 'POST',
    headers: { Cookie: desktopCookie, origin },
  })).json()) as { ticket: string };
  assert.equal(
    (await fetch(`${app.url}/api/desktop/bind/complete`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        ticket: ch.ticket,
        install_id: installA,
        install_secret: secretA,
        device_label: 'Desk-A',
        platform: 'win32',
        arch: 'x64',
        app_version: '0.2.6',
      }),
    })).status,
    200,
  );
  const act = (await (await fetch(`${app.url}/api/desktop/device/action-ticket`, {
    method: 'POST',
    headers: { Cookie: desktopCookie, origin, 'content-type': 'application/json' },
    body: JSON.stringify({ action: 'enable_execution' }),
  })).json()) as { ticket: string };
  assert.equal(
    (await fetch(`${app.url}/api/desktop/device/link-existing`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        ticket: act.ticket,
        install_id: installA,
        install_secret: secretA,
        node_id: nodeIdA,
        node_token: tokenA,
      }),
    })).status,
    200,
  );

  // m1 sent from Desktop A; m2 steered in from Web Browser!
  const m1Text = '先查一下状态';
  const m2Text = '顺便在本机跑一下构建';
  const { id: m1Id } = (await (await fetch(`${app.url}/api/messages`, {
    method: 'POST',
    headers: { Cookie: desktopCookie, origin, 'content-type': 'application/json' },
    body: JSON.stringify({ project_id: f.projectId, text: m1Text }),
  })).json()) as { id: string };
  const { id: m2Id } = (await (await fetch(`${app.url}/api/messages`, {
    method: 'POST',
    headers: { Cookie: browserCookie, origin, 'content-type': 'application/json' },
    body: JSON.stringify({ project_id: f.projectId, text: m2Text }),
  })).json()) as { id: string };

  // Original stored message text MUST remain 100% verbatim.
  assert.equal(f.ledger.getMessage(m1Id).text, m1Text);
  assert.equal(f.ledger.getMessage(m2Id).text, m2Text);

  // Steered batch keeps both messages verbatim and tags m2 as browser/no local node.
  const steered = renderSteeredMessageOrigins([f.ledger.getMessage(m1Id), f.ledger.getMessage(m2Id)], {
    ledger: f.ledger,
    isMachineConnected: (id) => id === machA.id,
  });
  assert.ok(steered.includes(m1Text));
  assert.ok(steered.includes(m2Text));
  assert.match(steered, /浏览器/);

  // O-03 (explicit triggering message m2): forwardedOriginOf MUST return browser, NOT machA!
  const triggeredOrigin = forwardedOriginOf(f.ledger, {
    messageId: m1Id,
    messageIds: [m1Id, m2Id],
    triggerMessageId: m2Id,
  });
  assert.equal(triggeredOrigin?.kind, 'browser');
  assert.equal(triggeredOrigin?.machine_uid ?? null, null);
  const ctxForMachA = workerInputOriginFor(triggeredOrigin, f.projectId, { id: machA.id, uid: machA.uid }, {
    ledger: f.ledger,
    isMachineConnected: () => true,
  });
  assert.equal(ctxForMachA?.same_machine, false);

  // O-03 (mixed turn without explicit triggerMessageId): MUST NOT spoof head Desktop A!
  const mixedOrigin = forwardedOriginOf(f.ledger, {
    messageId: m1Id,
    messageIds: [m1Id, m2Id],
  });
  assert.equal(mixedOrigin?.kind, 'mixed');
  assert.equal(mixedOrigin?.machine_uid ?? null, null);
  const mixedCtx = workerInputOriginFor(mixedOrigin, f.projectId, { id: machA.id, uid: machA.uid }, {
    ledger: f.ledger,
    isMachineConnected: () => true,
  });
  assert.equal(mixedCtx?.same_machine, false);

  // createRun MUST respect real offline status of origin machine machA when Worker runs on machB!
  const task = f.ledger.createTask({ projectId: f.projectId, title: 'Offline origin check', goal: 'Run on B', machineId: machB.id, machineUid: machB.uid }, USER);
  f.ledger.queueTask(task.id, USER);
  const inRes = await fetch(`${app.url}/api/tasks/${task.id}/inputs`, {
    method: 'POST',
    headers: { Cookie: desktopCookie, origin, 'content-type': 'application/json' },
    body: JSON.stringify({ text: '来自离线 A 的补充' }),
  });
  assert.equal(inRes.status, 201);
  const { id: inId } = (await inRes.json()) as { id: string };
  const login = { id: 't1', name: 't1', executor: 'claude' as const, tiers: { standard: claudeTier('/tiers/execute.json') } };
  if (!f.ledger.getAccount(login.id)) f.ledger.putAccount(login, USER, testCredentialRef(login.id));
  const run = f.ledger.createRun(
    task.id,
    {
      expectedRevision: task.revision,
      login,
      machine: { id: machB.id, host: machB.host, uid: machB.uid, nodeId: machB.nodeId },
      // machA is OFFLINE; only machB is connected!
      isMachineConnected: (id: string) => id === machB.id,
      snapshot: {
        brief: '# Brief\n',
        history: [],
        tier: 'standard',
        tier_value: claudeTier('/tiers/execute.json'),
        timeout_ms: 60_000,
      },
    },
    USER,
  );
  const snap = f.ledger.readRunSnapshot(run) as { inputs?: Array<{ id: string; sender_origin?: { state: string; same_machine: boolean } }> };
  const frozenInput = snap.inputs?.find((i) => i.id === inId);
  assert.equal(frozenInput?.sender_origin?.state, 'offline');
  assert.equal(frozenInput?.sender_origin?.same_machine, false);

  // Recovery history re-verification: delete machA and join a SAME-NAME replacement;
  // recentRouterChat MUST NOT parrot stale `节点 mach-a` and MUST leave browser m2 untouched!
  f.ledger.takeNextTurn(f.projectId, undefined, null);
  f.ledger.writeOutbound({ channel: 'console', text: '收到 m1', final: true, replyTo: m1Id });
  f.ledger.finishMessage(m1Id, 'processed');
  f.ledger.takeNextTurn(f.projectId, undefined, null);
  f.ledger.writeOutbound({ channel: 'console', text: '收到 m2', final: true, replyTo: m2Id });
  f.ledger.finishMessage(m2Id, 'processed');

  f.ledger.deleteMachine(machA.id, USER);
  f.ledger.joinMachine(
    { id: 'mach-a', host: 'mach-a', nodeId: randHex(16), tokenHash: createHash('sha256').update(randHex(32)).digest('hex'), platform: 'win32', source: null, ephemeral: false },
    USER,
  );

  const seg = f.ledger.currentSegment(f.projectId, null)!;
  const recovered = recentRouterChat(f.ledger, f.projectId, seg.id, null, 64 * 1024, (s) => s);
  assert.ok(recovered);
  assert.doesNotMatch(recovered.text, /节点 mach-a/);
  assert.match(recovered.text, /原设备登记已失效/);
  // Browser message m2 stays untouched without injected `[来源: ...]` prefix.
  assert.ok(recovered.text.includes(`"${m2Text}"`));
});
