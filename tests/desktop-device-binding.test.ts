// Guards the Desktop installation identity, session-binding security contract, deduplication,
// logout/revocation invalidation, forged-claim rejection, in-place existing-node linking,
// and runtime bootstrap authorization through real isolated Host HTTP entry points.
import './guard.ts';
import assert from 'node:assert/strict';
import { createHash, createHmac, randomBytes } from 'node:crypto';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { consoleApp, LOGIN_TOKEN } from './console-helpers.ts';
import { createNodes } from '../service/nodes.ts';
import { NODES_TUNED, USER } from './helpers.ts';
import { NODE_PROTOCOL } from '../shared/node-protocol.ts';

function randHex(bytes: number): string {
  return randomBytes(bytes).toString('hex');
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

async function setupAppWithNodes(t: TestContext, nowRef = { value: Date.now() }) {
  const now = () => nowRef.value;
  const { fixture } = await import('./helpers.ts');
  const f = fixture(t);
  const nodes = createNodes({
    ledger: f.ledger,
    ...NODES_TUNED,
    now,
  });
  const app = await consoleApp(t, { f, nodes, now });
  return { app, nodes, f, nowRef };
}

test('desktop identity binds to live console session, defaults to console-only, and deduplicates reconnect/upgrade/rename', async (t) => {
  const { app } = await setupAppWithNodes(t);
  const origin = new URL(app.url).origin;
  const installId = randHex(16);
  const installSecret = randHex(32);

  const machinesBefore = app.f.ledger.listMachines().length;
  // Before binding, GET /api/desktop/device returns null device (unidentified browser/unbound session).
  const beforeRes = await app.get('/api/desktop/device');
  assert.equal(beforeRes.status, 200);
  const before = (await beforeRes.json()) as { device: unknown };
  assert.equal(before.device, null);

  // Step 1: Mint single-use bind challenge from authenticated console session.
  const challengeRes = await fetch(`${app.url}/api/desktop/bind/challenge`, {
    method: 'POST',
    headers: { Cookie: app.cookie, origin },
  });
  assert.equal(challengeRes.status, 201);
  const { ticket, expires_at } = (await challengeRes.json()) as { ticket: string; expires_at: string };
  assert.match(ticket, /^[0-9a-f]{64}$/);
  assert.ok(Date.parse(expires_at) > Date.now() - 1000);

  // Step 2: Native Desktop completes binding directly to Host without cookie.
  const completeRes = await fetch(`${app.url}/api/desktop/bind/complete`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      ticket,
      install_id: installId,
      install_secret: installSecret,
      device_label: 'WIN-OFFICE-01',
      platform: 'win32',
      arch: 'x64',
      app_version: '0.2.6',
    }),
  });
  assert.equal(completeRes.status, 200);
  const bound = (await completeRes.json()) as {
    device: {
      install_id: string;
      device_label: string;
      platform: string;
      execution_opt_in: boolean;
      machine_uid: string | null;
      execution_state: string;
    };
  };
  assert.equal(bound.device.install_id, installId);
  assert.equal(bound.device.device_label, 'WIN-OFFICE-01');
  assert.equal(bound.device.platform, 'win32');
  assert.equal(bound.device.execution_opt_in, false);
  assert.equal(bound.device.machine_uid, null);
  assert.equal(bound.device.execution_state, 'console_only');
  // Must NOT auto-create any machine or expose secret_hash.
  assert.equal(app.f.ledger.listMachines().length, machinesBefore);
  assert.equal('secret_hash' in (bound.device as Record<string, unknown>), false);
  assert.equal('install_secret' in (bound.device as Record<string, unknown>), false);

  // Replaying the same single-use ticket MUST fail.
  const replayRes = await fetch(`${app.url}/api/desktop/bind/complete`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      ticket,
      install_id: installId,
      install_secret: installSecret,
      device_label: 'WIN-OFFICE-01',
      platform: 'win32',
      arch: 'x64',
      app_version: '0.2.6',
    }),
  });
  assert.equal(replayRes.status, 401);

  // Reconnect with a fresh session, upgraded app version, and renamed computer: deduplicates cleanly.
  const session2 = await loginFreshSession(app.url);
  const challenge2Res = await fetch(`${app.url}/api/desktop/bind/challenge`, {
    method: 'POST',
    headers: { Cookie: session2.cookie, origin },
  });
  assert.equal(challenge2Res.status, 201);
  const { ticket: ticket2 } = (await challenge2Res.json()) as { ticket: string };
  const complete2Res = await fetch(`${app.url}/api/desktop/bind/complete`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      ticket: ticket2,
      install_id: installId,
      install_secret: installSecret,
      device_label: 'WIN-OFFICE-RENAMED',
      platform: 'win32',
      arch: 'x64',
      app_version: '0.2.7',
    }),
  });
  assert.equal(complete2Res.status, 200);

  const devicesListRes = await app.get('/api/desktop/devices');
  assert.equal(devicesListRes.status, 200);
  const { devices } = (await devicesListRes.json()) as { devices: Array<{ install_id: string; device_label: string; app_version: string }> };
  assert.equal(devices.length, 1);
  assert.equal(devices[0]!.install_id, installId);
  assert.equal(devices[0]!.device_label, 'WIN-OFFICE-RENAMED');
  assert.equal(devices[0]!.app_version, '0.2.7');
});

test('forged install_secret, expired ticket, same-name reinstall, and forged message headers are rejected', async (t) => {
  const nowRef = { value: 1_760_000_000_000 };
  const { app } = await setupAppWithNodes(t, nowRef);
  const origin = new URL(app.url).origin;
  const installId = randHex(16);
  const installSecret = randHex(32);

  // Bind genuine installation first.
  const c1 = await (await fetch(`${app.url}/api/desktop/bind/challenge`, {
    method: 'POST',
    headers: { Cookie: app.cookie, origin },
  })).json() as { ticket: string };
  const ok1 = await fetch(`${app.url}/api/desktop/bind/complete`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      ticket: c1.ticket,
      install_id: installId,
      install_secret: installSecret,
      device_label: 'LAPTOP-MAIN',
      platform: 'win32',
      arch: 'x64',
      app_version: '0.2.6',
    }),
  });
  assert.equal(ok1.status, 200);

  // Hijack attempt with right install_id but wrong install_secret -> 403.
  const s2 = await loginFreshSession(app.url);
  const c2 = await (await fetch(`${app.url}/api/desktop/bind/challenge`, {
    method: 'POST',
    headers: { Cookie: s2.cookie, origin },
  })).json() as { ticket: string };
  const hijack = await fetch(`${app.url}/api/desktop/bind/complete`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      ticket: c2.ticket,
      install_id: installId,
      install_secret: randHex(32),
      device_label: 'LAPTOP-MAIN',
      platform: 'win32',
      arch: 'x64',
      app_version: '0.2.6',
    }),
  });
  assert.equal(hijack.status, 403);

  // Expired ticket -> 401.
  const c3 = await (await fetch(`${app.url}/api/desktop/bind/challenge`, {
    method: 'POST',
    headers: { Cookie: s2.cookie, origin },
  })).json() as { ticket: string };
  nowRef.value += 120_000;
  const expired = await fetch(`${app.url}/api/desktop/bind/complete`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      ticket: c3.ticket,
      install_id: randHex(16),
      install_secret: randHex(32),
      device_label: 'LAPTOP-MAIN',
      platform: 'win32',
      arch: 'x64',
      app_version: '0.2.6',
    }),
  });
  assert.equal(expired.status, 401);

  // Browser session forging X-Tycho-Device-Id and body sender_origin MUST record as browser, not desktop.
  const browserMsg = await fetch(`${app.url}/api/messages`, {
    method: 'POST',
    headers: {
      Cookie: s2.cookie,
      origin,
      'content-type': 'application/json',
      'x-tycho-device-id': installId,
    },
    body: JSON.stringify({
      project_id: app.f.projectId,
      text: '在本机跑测试',
      sender_origin: { kind: 'desktop', install_id: installId, machine_uid: 'FAKE' },
    }),
  });
  assert.equal(browserMsg.status, 201);
  const { id: browserMsgId } = (await browserMsg.json()) as { id: string };
  const msgs = (await (await fetch(`${app.url}/api/messages?project=${app.f.projectId}`, {
    headers: { Cookie: s2.cookie },
  })).json()) as { messages: Array<{ id: string; sender_origin?: { kind: string; install_id?: string } }> };
  const found = msgs.messages.find((m) => m.id === browserMsgId);
  assert.ok(found);
  assert.equal(found.sender_origin?.kind, 'browser');
  assert.equal(found.sender_origin?.install_id, undefined);
});

test('logout and session revocation invalidate binding; host switch keeps bindings strictly separate', async (t) => {
  const hostA = await setupAppWithNodes(t);
  const hostB = await setupAppWithNodes(t);
  const originA = new URL(hostA.app.url).origin;
  const originB = new URL(hostB.app.url).origin;
  const sessionA = await loginFreshSession(hostA.app.url);
  const installA = randHex(16);
  const secretA = randHex(32);

  // Bind sessionA on Host A.
  const cA = await (await fetch(`${hostA.app.url}/api/desktop/bind/challenge`, {
    method: 'POST',
    headers: { Cookie: sessionA.cookie, origin: originA },
  })).json() as { ticket: string };
  assert.equal((await fetch(`${hostA.app.url}/api/desktop/bind/complete`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      ticket: cA.ticket,
      install_id: installA,
      install_secret: secretA,
      device_label: 'WIN-A',
      platform: 'win32',
      arch: 'x64',
      app_version: '0.2.6',
    }),
  })).status, 200);

  // Host B does NOT know about Host A's installation or session.
  const bDevice = (await (await hostB.app.get('/api/desktop/device')).json()) as { device: unknown };
  assert.equal(bDevice.device, null);
  const bList = (await (await hostB.app.get('/api/desktop/devices')).json()) as { devices: unknown[] };
  assert.equal(bList.devices.length, 0);

  // Bind challenge minted on Host A cannot be completed after logout on Host A.
  const cBeforeLogout = await (await fetch(`${hostA.app.url}/api/desktop/bind/challenge`, {
    method: 'POST',
    headers: { Cookie: sessionA.cookie, origin: originA },
  })).json() as { ticket: string };
  const logoutRes = await fetch(`${hostA.app.url}/api/logout`, {
    method: 'POST',
    headers: { Cookie: sessionA.cookie, origin: originA },
  });
  assert.equal(logoutRes.status, 200);
  const afterLogoutGet = await fetch(`${hostA.app.url}/api/desktop/device`, {
    headers: { Cookie: sessionA.cookie },
  });
  assert.equal(afterLogoutGet.status, 401);
  const completeAfterLogout = await fetch(`${hostA.app.url}/api/desktop/bind/complete`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      ticket: cBeforeLogout.ticket,
      install_id: installA,
      install_secret: secretA,
      device_label: 'WIN-A',
      platform: 'win32',
      arch: 'x64',
      app_version: '0.2.6',
    }),
  });
  assert.equal(completeAfterLogout.status, 401);

  // Fresh login on Host A starts unbound (device: null) until Desktop binds again.
  const freshA = await loginFreshSession(hostA.app.url);
  const freshDevice = (await (await fetch(`${hostA.app.url}/api/desktop/device`, {
    headers: { Cookie: freshA.cookie },
  })).json()) as { device: unknown };
  assert.equal(freshDevice.device, null);
  void originB;
});

test('in-place linking reuses existing manually joined node without duplicating machine or widening project scope, and same-name reinstall inherits zero trust', async (t) => {
  const { app, nodes, f } = await setupAppWithNodes(t);
  const origin = new URL(app.url).origin;
  const projectA = f.projectId;
  const projectB = f.ledger.createProject({ name: 'Other Project' }, USER);

  // Manually join a node first via existing /api/node/join + /api/admissions/approve.
  const nodeId = randHex(16);
  const joinRes = await fetch(`${app.url}/api/node/join`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      protocol: NODE_PROTOCOL,
      facts: { node_id: nodeId, name: 'WIN-DEV-01', hostname: 'win-dev-01', platform: 'win32' },
    }),
  });
  assert.equal(joinRes.status, 201);
  const { code, secret: joinSecret } = (await joinRes.json()) as { code: string; secret: string };
  const approveRes = await fetch(`${app.url}/api/admissions/approve`, {
    method: 'POST',
    headers: { Cookie: app.cookie, origin, 'content-type': 'application/json' },
    body: JSON.stringify({ kind: 'machine', code }),
  });
  assert.equal(approveRes.status, 200);
  const claimRes = await fetch(`${app.url}/api/node/join`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      protocol: NODE_PROTOCOL,
      facts: { node_id: nodeId, name: 'WIN-DEV-01', hostname: 'win-dev-01', platform: 'win32' },
      claim: { secret: joinSecret },
    }),
  });
  assert.equal(claimRes.status, 200);
  const { token: nodeToken, machine_id: machineId } = (await claimRes.json()) as { token: string; machine_id: string };
  const machine = f.ledger.getMachine(machineId);
  assert.ok(machine);

  const machinesBeforeLink = f.ledger.listMachines().length;
  // Restrict projectB to a different machine scope (excluding WIN-DEV-01).
  const otherNodeId = randHex(16);
  const otherMachine = f.ledger.joinMachine(
    { id: 'linux-ci', host: 'linux-ci', nodeId: otherNodeId, tokenHash: createHash('sha256').update(randHex(32)).digest('hex'), platform: 'linux', source: null, ephemeral: false },
    USER,
  );
  const otherMachineUid = otherMachine.uid;
  f.ledger.setProjectMachines(projectB, [otherMachineUid], USER);
  // Explicitly authorize WIN-DEV-01 ONLY on projectA (not projectB).
  f.ledger.setProjectMachines(projectA, [machine.uid], USER);

  // Bind Desktop installation.
  const installId = randHex(16);
  const installSecret = randHex(32);
  const c1 = await (await fetch(`${app.url}/api/desktop/bind/challenge`, {
    method: 'POST',
    headers: { Cookie: app.cookie, origin },
  })).json() as { ticket: string };
  assert.equal((await fetch(`${app.url}/api/desktop/bind/complete`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      ticket: c1.ticket,
      install_id: installId,
      install_secret: installSecret,
      device_label: 'WIN-DEV-01',
      platform: 'win32',
      arch: 'x64',
      app_version: '0.2.6',
    }),
  })).status, 200);

  // Mint action_ticket for enabling local execution by reusing existing node.
  const actionRes = await fetch(`${app.url}/api/desktop/device/action-ticket`, {
    method: 'POST',
    headers: { Cookie: app.cookie, origin, 'content-type': 'application/json' },
    body: JSON.stringify({ action: 'enable_execution' }),
  });
  assert.equal(actionRes.status, 201);
  const { ticket: actionTicket } = (await actionRes.json()) as { ticket: string };

  // Wrong node_token MUST fail 403!
  const badLinkRes = await fetch(`${app.url}/api/desktop/device/link-existing`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      ticket: actionTicket,
      install_id: installId,
      install_secret: installSecret,
      node_id: nodeId,
      node_token: randHex(32),
    }),
  });
  assert.equal(badLinkRes.status, 403);

  // Re-mint valid action_ticket (previous one was consumed on attempt) and link with genuine node_token.
  const action2 = await (await fetch(`${app.url}/api/desktop/device/action-ticket`, {
    method: 'POST',
    headers: { Cookie: app.cookie, origin, 'content-type': 'application/json' },
    body: JSON.stringify({ action: 'enable_execution' }),
  })).json() as { ticket: string };
  const linkRes = await fetch(`${app.url}/api/desktop/device/link-existing`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      ticket: action2.ticket,
      install_id: installId,
      install_secret: installSecret,
      node_id: nodeId,
      node_token: nodeToken,
    }),
  });
  assert.equal(linkRes.status, 200);
  const linked = (await linkRes.json()) as { device: { machine_uid: string; machine_id: string; execution_opt_in: boolean } };
  assert.equal(linked.device.machine_uid, machine.uid);
  assert.equal(linked.device.machine_id, machine.id);
  assert.equal(linked.device.execution_opt_in, true);
  // ZERO duplicate machines created, ZERO projectB scope expansion!
  assert.equal(f.ledger.listMachines().length, machinesBeforeLink + 1);
  assert.deepEqual(JSON.parse(f.ledger.getProject(projectB).machines_json), [otherMachineUid]);

  // Project-scoped status check: authorized on projectA (offline since not polling yet), unauthorized on projectB!
  const devA = (await (await app.get(`/api/desktop/device?project_id=${projectA}`)).json()) as {
    device: { execution_state: string; project_state: string };
  };
  assert.equal(devA.device.project_state, 'offline');
  const devB = (await (await app.get(`/api/desktop/device?project_id=${projectB}`)).json()) as {
    device: { execution_state: string; project_state: string };
  };
  assert.equal(devB.device.project_state, 'unauthorized_project');

  // Same-name reinstall (new install_id + secret, SAME device_label WIN-DEV-01) MUST NOT inherit machine_uid!
  const sReinstall = await loginFreshSession(app.url);
  const cRe = await (await fetch(`${app.url}/api/desktop/bind/challenge`, {
    method: 'POST',
    headers: { Cookie: sReinstall.cookie, origin },
  })).json() as { ticket: string };
  const reRes = await fetch(`${app.url}/api/desktop/bind/complete`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      ticket: cRe.ticket,
      install_id: randHex(16),
      install_secret: randHex(32),
      device_label: 'WIN-DEV-01',
      platform: 'win32',
      arch: 'x64',
      app_version: '0.2.6',
    }),
  });
  assert.equal(reRes.status, 200);
  const reDevice = (await reRes.json()) as { device: { machine_uid: string | null; execution_opt_in: boolean; execution_state: string } };
  assert.equal(reDevice.device.machine_uid, null);
  assert.equal(reDevice.device.execution_opt_in, false);
  assert.equal(reDevice.device.execution_state, 'console_only');

  // Deleting original machine invalidates desktop's linked machine_uid even if a new machine joins with the SAME name!
  f.ledger.deleteMachine(machine.id, USER);
  f.ledger.joinMachine(
    { id: 'WIN-DEV-01', host: 'win-dev-01', nodeId: randHex(16), tokenHash: createHash('sha256').update(randHex(32)).digest('hex'), platform: 'win32', source: null, ephemeral: false },
    USER,
  );
  const afterDelete = (await (await app.get(`/api/desktop/device?project_id=${projectA}`)).json()) as {
    device: { execution_state: string; project_state: string; machine_id: string | null };
  };
  assert.equal(afterDelete.device.execution_state, 'revoked_or_superseded');
  assert.equal(afterDelete.device.project_state, 'revoked_or_superseded');
  assert.equal(afterDelete.device.machine_id, null);

  // Disabling local execution returns desktop cleanly to console_only.
  const disableRes = await fetch(`${app.url}/api/desktop/device/disable`, {
    method: 'POST',
    headers: { Cookie: app.cookie, origin, 'content-type': 'application/json' },
    body: JSON.stringify({}),
  });
  assert.equal(disableRes.status, 200);
  const afterDisable = (await (await app.get('/api/desktop/device')).json()) as {
    device: { execution_opt_in: boolean; machine_uid: string | null; execution_state: string };
  };
  assert.equal(afterDisable.device.execution_opt_in, false);
  assert.equal(afterDisable.device.machine_uid, null);
  assert.equal(afterDisable.device.execution_state, 'console_only');
  void nodes;
});

test('runtime bootstrap endpoints require valid runtime_bootstrap action ticket + install_secret and remote revoke unbinds sessions', async (t) => {
  const { mkdtempSync, writeFileSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { fixture } = await import('./helpers.ts');
  const f = fixture(t);
  const pkgDir = mkdtempSync(join(tmpdir(), 'tycho-desktop-pkg-'));
  t.after(() => rmSync(pkgDir, { recursive: true, force: true }));
  const pkgFile = join(pkgDir, 'tycho.tar.gz');
  const pkgBytes = Buffer.from('fake-release-tarball-bytes');
  writeFileSync(pkgFile, pkgBytes);
  const pkgSha = createHash('sha256').update(pkgBytes).digest('hex');

  const app = await consoleApp(t, {
    f,
    nodeRelease: {
      answer: async () => ({ version: '1.6.99', package: { sha256: pkgSha, bytes: pkgBytes.length }, why: null, check_every_ms: 60_000 }),
      package: async () => ({ version: '1.6.99', sha256: pkgSha, bytes: pkgBytes.length, file: pkgFile }),
    },
  });
  const origin = new URL(app.url).origin;
  const installId = randHex(16);
  const installSecret = randHex(32);

  // Bind desktop installation.
  const c1 = await (await fetch(`${app.url}/api/desktop/bind/challenge`, {
    method: 'POST',
    headers: { Cookie: app.cookie, origin },
  })).json() as { ticket: string };
  assert.equal((await fetch(`${app.url}/api/desktop/bind/complete`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      ticket: c1.ticket,
      install_id: installId,
      install_secret: installSecret,
      device_label: 'WIN-CLEAN-01',
      platform: 'win32',
      arch: 'x64',
      app_version: '0.2.6',
    }),
  })).status, 200);

  // Unauthenticated / wrong ticket to /api/desktop/runtime/info MUST fail 401.
  const unauthInfo = await fetch(`${app.url}/api/desktop/runtime/info`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ ticket: randHex(32), install_id: installId, install_secret: installSecret }),
  });
  assert.equal(unauthInfo.status, 401);

  // Valid runtime_bootstrap ticket returns Host package metadata + engines.node single source of truth.
  const rt1 = await (await fetch(`${app.url}/api/desktop/device/action-ticket`, {
    method: 'POST',
    headers: { Cookie: app.cookie, origin, 'content-type': 'application/json' },
    body: JSON.stringify({ action: 'runtime_bootstrap' }),
  })).json() as { ticket: string };
  const infoRes = await fetch(`${app.url}/api/desktop/runtime/info`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ ticket: rt1.ticket, install_id: installId, install_secret: installSecret }),
  });
  assert.equal(infoRes.status, 200);
  const info = (await infoRes.json()) as { version: string; min_node: string; package: { sha256: string; bytes: number } | null };
  assert.equal(info.version, '1.6.99');
  assert.match(info.min_node, /^24\.\d+\.\d+$/);
  assert.deepEqual(info.package, { sha256: pkgSha, bytes: pkgBytes.length });

  // Download tarball with a fresh runtime_bootstrap ticket and verify headers + exact bytes.
  const rt2 = await (await fetch(`${app.url}/api/desktop/device/action-ticket`, {
    method: 'POST',
    headers: { Cookie: app.cookie, origin, 'content-type': 'application/json' },
    body: JSON.stringify({ action: 'runtime_bootstrap' }),
  })).json() as { ticket: string };
  const pkgRes = await fetch(`${app.url}/api/desktop/runtime/package`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ ticket: rt2.ticket, install_id: installId, install_secret: installSecret }),
  });
  assert.equal(pkgRes.status, 200);
  assert.equal(pkgRes.headers.get('x-tycho-sha256'), pkgSha);
  assert.equal(pkgRes.headers.get('x-tycho-version'), '1.6.99');
  const downloaded = Buffer.from(await pkgRes.arrayBuffer());
  assert.deepEqual(downloaded, pkgBytes);

  // O-01: Remote revoke invalidates the bound session immediately (401 + Set-Cookie clear).
  const revokeRes = await fetch(`${app.url}/api/desktop/devices/${installId}/revoke`, {
    method: 'POST',
    headers: { Cookie: app.cookie, origin, 'content-type': 'application/json' },
    body: JSON.stringify({}),
  });
  assert.equal(revokeRes.status, 200);
  const afterRevoke = await app.get('/api/desktop/device');
  assert.equal(afterRevoke.status, 401);
});

test('CLI proof is read-only until consent, cannot switch a linked machine, and survives desktop revocation', async t => {
  const { app, f } = await setupAppWithNodes(t);
  const install_id = randHex(16), install_secret = randHex(32);
  const node = (id: string) => {
    const node_id = randHex(16), hash = createHash('sha256').update(randHex(32)).digest('hex');
    const machine = f.ledger.joinMachine({ id, host: 'same-name', nodeId: node_id, tokenHash: hash,
      platform: 'darwin', source: null, ephemeral: false }, USER);
    return { hash, machine, proof(ticket: string) {
      return { node_id, node_proof: createHmac('sha256', hash)
        .update(`tycho-cli-v1:${ticket}:${install_id}:${node_id}`).digest('hex') };
    } };
  };
  const a = node('laptop-a'), b = node('laptop-b');
  const before = f.ledger.listMachines().length;
  const bind = async () => {
    const { ticket } = await (await app.post('/api/desktop/bind/challenge')).json() as {ticket: string};
    const res = await app.post('/api/desktop/bind/complete', { ticket, install_id, install_secret, ...a.proof(ticket) });
    assert.equal(res.status, 200);
    return await res.json() as { device: { candidate_state?: string; execution_opt_in: boolean } };
  };
  const mint = async () => (await (await app.post('/api/desktop/device/action-ticket', { action: 'enable_execution' })).json() as {ticket: string}).ticket;
  const link = (ticket: string, candidate = a) => app.post('/api/desktop/device/link-existing',
    { ticket, install_id, install_secret, ...candidate.proof(ticket) });
  const found = await bind();
  assert.equal(found.device.candidate_state, 'offline');
  assert.equal(found.device.execution_opt_in, false);
  assert.equal((await app.post('/api/desktop/device/link-existing',
    { ticket: await mint(), install_id, install_secret, ...a.proof(randHex(32)) })).status, 403);
  const consent = await mint();
  assert.equal((await link(consent)).status, 200);
  assert.equal((await link(consent)).status, 401);
  assert.equal((await link(await mint(), b)).status, 409);
  assert.equal((await bind()).device.execution_opt_in, true);
  assert.equal(f.ledger.getDesktopClient(install_id)?.machine_uid, a.machine.uid);
  const changed = (await (await app.post('/api/desktop/bind/challenge')).json() as { ticket: string }).ticket;
  const conflict = await app.post('/api/desktop/bind/complete', { ticket: changed, install_id, install_secret, ...b.proof(changed) });
  assert.equal((await conflict.json() as { device: {candidate_state: string} }).device.candidate_state, 'conflict');
  const blocked = await app.get('/api/desktop/device');
  assert.equal((await blocked.json() as { device: {execution_state: string} }).device.execution_state, 'revoked_or_superseded');
  assert.equal((await link(await mint(), b)).status, 409);
  assert.equal((await app.post('/api/desktop/bind/complete', { ticket: changed, install_id, install_secret, ...a.proof(changed) })).status, 401);
  assert.equal((await bind()).device.execution_opt_in, true);
  const late = await mint();
  assert.equal((await app.post('/api/desktop/device/disable')).status, 200);
  assert.equal((await link(late)).status, 401);
  assert.equal((await bind()).device.execution_opt_in, false);
  assert.equal((await link(await mint())).status, 200);
  assert.equal((await app.post(`/api/desktop/devices/${install_id}/revoke`)).status, 200);
  assert.ok(f.ledger.getDesktopClient(install_id)?.revoked_at);
  assert.equal(f.ledger.machineByNodeToken(a.hash)?.uid, a.machine.uid);
  assert.equal(f.ledger.listMachines().length, before);
});
