// A protocol or catalog edit at the same endpoint must fence even an inherited warm process.
import './guard.ts';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { USER, tune } from './helpers.ts';
import { dshAdapter } from '../adapters/dsh.ts';
import { account, world, routes, secret } from './host-lead-route-fixture.ts';
import { routerSubscriptions } from '../service/router-subscriptions.ts';
import { launchAllowed, sameLogin } from '../service/router-context-launch.ts';
import { runSideAsk } from '../service/side-ask.ts';
import { until } from './session-host-fixture.ts';
import type { ContextRow } from '../service/messages.ts';
import { existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

for (const change of ['protocolOnly', 'catalogOnly', 'imageOnly'] as const) {
  test('same endpoint, warm inherited process must rotate on ' + change, async t => {
    const { host, send, settled, ledger, projectId, starts, builds, save, logLines } = world(t);
    await host.start(1);
    assert.equal(await settled(send('first')), 'processed');
    assert.equal(await settled(send('warm')), 'processed');
    const before = ledger.currentContext(projectId)!;
    save(routes[change]);
    assert.equal(await settled(send('second')), 'processed');
    assert.equal(starts().length, 2);
    assert(!starts()[1]?.argv?.includes('--resume'));
    assert.deepEqual(builds, [routes.A.stamp.revision, routes[change].stamp.revision]);
    assert.deepEqual(JSON.parse(before.launch_json!).lead_route, routes.A.stamp);
    assert.deepEqual(JSON.parse(ledger.currentContext(projectId)!.launch_json!).lead_route, routes[change].stamp);
    const evidence = JSON.stringify([before.launch_json, host.status().launched, logLines]);
    for (const text of [secret, '127.0.0.1:41991', 'openai-completions']) assert(!evidence.includes(text));
  });
}

test('freeze before lease', async t => {
  const { source, launch, save, send, projectId } = world(t);
  send('pending');
  const spec = await launch(projectId, null);
  assert.deepEqual(spec.route, routes.A);
  const get = source.credential;
  source.credential = async () => ({ ref: 'different', value: secret });
  await assert.rejects(launch(projectId, null), { name: 'LeadRouteError' });
  source.credential = async id => { save(routes.protocolOnly); return get(id); };
  await assert.rejects(launch(projectId, null), { name: 'LeadRouteError' });
});

for (const domain of [false, true]) {
  for (const kind of ['global', 'explicit', 'subscription']) {
    test((domain ? 'lead' : 'root') + ' binds the real member before credential use, ' + kind, async t => {
      const { launch, ledger, projectId, save, source, reads } = world(t);
      const other = routes.loginOnly.stamp.login_id;
      save(routes.A, other, 'other-ref');
      let binding = account;
      if (kind === 'subscription') {
        for (const id of [other, account]) ledger.noteIdentity(id, { quotaOwner: 'fixture-owner' });
        binding = [...routerSubscriptions(ledger, projectId).keys()][0];
        assert.ok(binding);
        ledger.setProjectLogins(projectId, [account], USER);
      }
      const lead = domain ? ledger.createLead(projectId, { name: 'fixture', charter: 'fixture',
        ...(kind === 'global' ? {} : { router_account: binding, router_tier: 'standard' }) }, USER).id : null;
      if (!domain && kind !== 'global') ledger.setProjectRouter(projectId, binding, 'standard', USER);
      ledger.receiveMessage({ channel: 'console', externalId: 'test', actor: 'user', text: 'fixture', projectId, leadId: lead });
      const spec = await launch(projectId, lead);
      assert(launchAllowed(spec));
      assert.deepEqual(spec.route, routes.A);
      assert.deepEqual(reads, [account]);
      assert.equal('baseUrl' in spec, false);
      assert(Object.isFrozen(spec.route?.provider.models));
      const credential = source.credential;
      source.credential = async id => {
        if (kind === 'subscription') ledger.setProjectLogins(projectId, [other], USER);
        else if (kind === 'global') tune(ledger, 'router.tier', 'light');
        else save(routes.catalogOnly);
        return credential(id);
      };
      await assert.rejects(launch(projectId, lead), { name: 'LeadRouteError' });
      assert(!launchAllowed(spec));
      if (kind === 'subscription') {
        source.credential = credential;
        assert.deepEqual((await launch(projectId, lead)).route, routes.loginOnly);
      }
    });
  }
}

test('resume requires the complete stamp plus ref, version and quota facts', async t => {
  const { ledger, send, launch, save, projectId } = world(t);
  send('fixture');
  const spec = await launch(projectId, null);
  const row = (stamp: unknown) => ({ login_id: account, credential_ref: spec.credentialRef,
    launch_json: JSON.stringify({ lead_route: stamp, login_generation: spec.loginGeneration }) } as ContextRow);
  assert(sameLogin(row(spec.route!.stamp), spec, account));
  for (const stamp of [null, undefined, false, [], { ...spec.route!.stamp, v: 2 }, routes.catalogOnly.stamp,
    routes.loginOnly.stamp, { ...spec.route!.stamp, unexpected: 'x' }]) assert(!sameLogin(row(stamp), spec, account));
  const old = row(spec.route!.stamp);
  assert(!sameLogin({ ...old, credential_ref: 'rotated' }, spec, account));
  assert(!sameLogin(old, { ...spec, loginGeneration: 'changed' }, account));
  assert(!sameLogin(old, { claude: [] }, account));
  assert(!sameLogin({ ...old, launch_json: old.launch_json!.replace('"v":1', '"v":1,"v":1') }, spec, account));
  for (const baseUrl of [null, '', 'http://127.0.0.1']) assert(!launchAllowed({ ...spec, baseUrl } as typeof spec));
  for (const key of ['base_url', 'provider']) assert(!launchAllowed({ ...spec, [key]: null }));
  assert(!launchAllowed({ claude: [], route: null } as unknown as typeof spec));
  assert(!launchAllowed({ ...spec, route: undefined }));
  save(routes.A, account, 'test-ref', 'renamed');
  assert(!launchAllowed(spec));
  const renamed = await launch(projectId, null);
  ledger.recordAccountCredential(account, 'new-ref', USER);
  assert(!launchAllowed(renamed));
});

test('reject unlisted effort, stale probe, unsupported controller and revoked grants before reading credentials', async t => {
  const { ledger, save, source, launch, reads, projectId, send } = world(t);
  send('no');
  const refuse = () => assert.rejects(launch(projectId, null), error => error instanceof Error && !error.message.includes(secret));
  save(routes.noEffort);
  await refuse();
  save();
  const report = source.nodes.reportedExecutors;
  source.nodes.reportedExecutors = () => ({ ...report(), at: new Date(0).toISOString() });
  await refuse();
  source.nodes.reportedExecutors = report;
  ledger.setProjectPlacement(projectId, { local_access: 'controller' }, USER);
  await refuse();
  ledger.setProjectPlacement(projectId, { local_access: 'readonly' }, USER);
  ledger.setProjectLogins(projectId, [], USER);
  await refuse();
  assert.deepEqual(reads, []);
});

test('material preparation changes the table before the first pipe write', async t => {
  let changed = false;
  const h = world(t, { material() {
    if (!changed) { changed = true; h.save(routes.catalogOnly); }
    return { text: 'material', knowledge: [], more_requests: false };
  } });
  await h.host.start(1);
  assert.equal(await h.settled(h.send('request')), 'processed');
  assert.deepEqual(h.builds, [routes.A.stamp.revision, routes.catalogOnly.stamp.revision]);
  assert.deepEqual(h.users().map(text => JSON.parse(text)[0].text), ['material', 'request']);
});

test('tool admission and recheck both close on a pause, even after resume', async t => {
  const { host, send, settled, ledger, projectId, outbound } = world(t);
  await host.start(1);
  const id = send('长回合');
  const admission = await until(() => {
    const a = host.admitTool(host.toolTokens()[0]);
    return 'refused' in a ? undefined : a;
  }, 'tool admission');
  const token = host.toolTokens()[0];
  assert(host.scopeOfToken(token));
  ledger.setProjectPaused(projectId, true, USER);
  ledger.setProjectPaused(projectId, false, USER);
  assert(!host.scopeOfToken(token) && !host.projectOfToken(token));
  assert('refused' in host.admitTool(token));
  assert(admission.recheck());
  admission.done();
  assert.equal(await settled(id), 'unverified');
  assert(!outbound().some(row => row.final));
});

test('side asks see the selected host route, a disposable home, and no tool or session inputs', async t => {
  const { ledger, projectId, launch, save } = world(t);
  const lead = ledger.createLead(projectId, { name: 'fixture', charter: 'fixture', router_account: account, router_tier: 'standard' }, USER);
  const context = { projectName: 'fixture', recentMessages: [], recentTasks: [] };
  let home = '';
  let drift = false;
  dshAdapter.sideAsk = {
    buildLaunch(input) {
      home = input.workDir;
      assert.deepEqual(Object.keys(input).sort(), ['expectedStamp', 'prompt', 'route', 'secret', 'tier', 'workDir']);
      assert.deepEqual(input.route, routes.A);
      if (drift) save(routes.catalogOnly);
      return { command: process.execPath, args: ['-e', 'console.log(process.cwd()===process.env.USERPROFILE ? "ok" : "bad")'], env: {} };
    },
    parseOutput: text => text.trim(),
  };
  const ask = async (leadId: string | null) => runSideAsk(await launch(projectId, leadId, undefined, true), context,
    { leadId, question: 'fixture' }, { ledger });
  await assert.rejects(runSideAsk(await launch(projectId, lead.id, undefined, true), context,
    { leadId: null, question: 'wrong scope' }, { ledger }), { name: 'LeadRouteError' });
  assert.equal((await ask(lead.id)).answer, 'ok');
  assert(!existsSync(home));
  assert(!ledger.currentContext(projectId, lead.id));
  drift = true;
  await assert.rejects(ask(null), { name: 'LeadRouteError' });
  assert(!existsSync(home));
  assert(!ledger.currentContext(projectId));
});

test('restart resumes the same registration and stamp, a changed table opens a new context', async t => {
  const h = world(t);
  const { host, make, send, settled, starts, ledger, projectId, save } = h;
  await host.start(1);
  assert.equal(await settled(send('one')), 'processed');
  const first = ledger.currentContext(projectId)!;
  await host.stop();
  for (const rotate of [false, true]) {
    if (rotate) save(routes.catalogOnly);
    const next = make();
    try {
      await next.start(1);
      assert.equal(await settled(send('again')), 'processed');
      assert.equal(starts().at(-1)?.argv?.includes('--resume'), !rotate);
      assert.equal(first.id === ledger.currentContext(projectId)?.id, !rotate);
    } finally { await next.stop(); }
  }
});

test('late result cannot settle another attempt or publish its answer', async t => {
  const { host, send, ledger, outbound, f, users, state } = world(t);
  const release = join(f.dir, 'release');
  process.env.FAKE_CLAUDE_RELEASE_TURN = release;
  await host.start(1);
  const id = send('长回合');
  await until(() => users().some(text => text.includes('长回合')), 'written');
  await until(() => outbound().length > 0, 'draft before release');
  const attempt = ledger.beginMessageAttempt(id);
  writeFileSync(release, '');
  await until(() => !host.status().alive, 'old process stopped');
  assert.equal(ledger.messageAttemptSeq(id), attempt);
  assert.equal(state(id), 'processing');
  assert(!outbound().some(row => row.final));
});

test('remote capability, original registration and role are required, no remote side ask', async t => {
  const { ledger, source, launch, reads, projectId, send } = world(t);
  ledger.joinMachine({ id: 'remote', host: 'remote', nodeId: 'other', platform: 'linux',
    tokenHash: 'remote-fixture', ephemeral: false, source: null }, USER);
  ledger.setProjectPlacement(projectId, { placement_mode: 'machine', placement_machines: ['remote'] }, USER);
  send('pending');
  const caps = source.nodes.reportedCapabilities;
  source.nodes.reportedCapabilities = () => ({ ...caps(), lead_route_v1: false });
  await assert.rejects(launch(projectId, null, 'remote'));
  source.nodes.reportedCapabilities = caps;
  await assert.rejects(launch(projectId, null, undefined, true));
  assert.deepEqual(reads, []);
  const spec = await launch(projectId, null, 'remote');
  assert.deepEqual(spec.route, routes.A);
  assert.equal(spec.target?.machineUid, ledger.getMachine('remote')!.uid);
  assert(launchAllowed(spec));
  dshAdapter.roles.lead = false;
  assert(!launchAllowed(spec));
  dshAdapter.roles.lead = true;
  assert(!launchAllowed(spec));
});

test('a mismatched init never receives recovery material or owner input', async t => {
  const { host, send, users, state } = world(t);
  process.env.FIXTURE_BAD_INIT = '1';
  await host.start(1);
  const id = send('no input');
  await until(() => host.status().error || users().length, 'handshake decision');
  assert.equal(users().length, 0);
  assert.equal(state(id), 'received');
});

test('remote lead cannot revive an observed authorization change while the node is running', async t => {
  const h = world(t);
  const { projectId, ledger, launch } = h;
  const leadId = ledger.createLead(projectId, { name: 'fixture', charter: 'fixture', router_account: account,
    placement_mode: 'machine', placement_machines: ['remote'], router_tier: 'standard' }, USER).id;
  ledger.joinMachine({ id: 'remote', host: 'remote', nodeId: 'other', platform: 'linux',
    tokenHash: 'remote-fixture', ephemeral: false, source: null }, USER);
  ledger.setProjectPlacement(projectId, { placement_mode: 'machine', placement_machines: ['remote'] }, USER);
  let received = false;
  const host = h.make({ remoteLeadTurn: {
    shouldHandle: () => ({ mode: 'machine', machineId: 'remote', machineUid: ledger.getMachine('remote')!.uid, localAccess: 'readonly' }),
    resolveLaunch: launch,
    runTurn: async args => {
      assert.equal(args.leadId, leadId);
      assert.deepEqual(args.spec.route, routes.A);
      assert.deepEqual(JSON.parse(args.context.launch_json!).lead_route, routes.A.stamp);
      received = true;
      ledger.setProjectLogins(projectId, [], USER);
      ledger.setProjectLogins(projectId, [account], USER);
      args.onDraft?.('revoked');
      return { ok: true, replied: true, finalText: 'revoked', initSeen: true, resumed: false, toolsAdmitted: 0 };
    },
    steerTurn: async () => ({ steered: false, reason: 'unsupported' }),
  } });
  ledger.setProjectLogins(projectId, [account], USER);
  try {
    await host.start(1);
    const id = ledger.receiveMessage({ channel: 'console', externalId: 'remote', actor: 'user', text: 'request', projectId, leadId }).id;
    assert.equal(await h.settled(id), 'unverified');
    assert(received);
    assert(!h.outbound().some(row => row.text.includes('revoked')));
  } finally { await host.stop(); }
});

test('a path-only managed install never reaches the credential reader', async t => {
  const { projectId, send, reads, launch } = world(t);
  send('pending');
  delete dshAdapter.lead!.verifyInstallation;
  await assert.rejects(launch(projectId, null));
  await assert.rejects(launch(projectId, null, undefined, true));
  assert.deepEqual(reads, []);
});

test('the node capability and version alone cannot attest a remote install', async t => {
  const { ledger, projectId, send, launch, reads } = world(t);
  ledger.joinMachine({ id: 'remote', host: 'remote', nodeId: 'other', platform: 'linux',
    tokenHash: 'remote-fixture', ephemeral: false, source: null }, USER);
  ledger.setProjectPlacement(projectId, { placement_mode: 'machine', placement_machines: ['remote'] }, USER);
  send('pending');
  delete dshAdapter.lead!.verifyRemoteInstallation;
  await assert.rejects(launch(projectId, null, 'remote'));
  assert.deepEqual(reads, []);
});

test('ledger write failure while leasing invalidates the launch and stops further reads', async t => {
  let fail = false;
  const { source, projectId, launch, send, save, reads, ledger, builds } = world(t, {
    ledgerOptions: { testHooks: { beforeCommit() {
      if (fail) throw Object.assign(new Error('fixture disk full'), { errcode: 13 });
    } } },
  });
  send('pending');
  const credential = source.credential;
  source.credential = async id => {
    const answer = await credential(id);
    fail = true;
    assert.throws(() => save(routes.B));
    return answer;
  };
  await assert.rejects(launch(projectId, null));
  assert(ledger.dispatchConditions().degraded);
  await assert.rejects(launch(projectId, null));
  assert.deepEqual(reads, [account]);
  assert.deepEqual(builds, []);
});
