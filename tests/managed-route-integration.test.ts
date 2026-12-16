// A valid route in the wrong launch, or an untrusted entry, must never receive the next input.
import './guard.ts';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { dshAdapter } from '../adapters/dsh.ts';
import { dshManagedLeadDrivers } from '../adapters/dsh-lead.ts';
import { createClientTransport } from '../node/client-transport.ts';
import { fetchLeadTurnCredential } from '../node/lead-turn.ts';
import { createClient } from '../node/client.ts';
import { createNodes } from '../service/nodes.ts';
import { createLeadTurnAuth } from '../service/lead-turn-auth.ts';
import { createRemoteLeadTurns } from '../service/remote-lead-turns.ts';
import { routerSubscriptions } from '../service/router-subscriptions.ts';
import { runSideAsk } from '../service/side-ask.ts';
import { launchAllowed } from '../service/router-context-launch.ts';
import { createActionCards } from '../service/action-cards.ts';
import { createCardHandlers } from '../service/config-actions/cards.ts';
import { createSettings } from '../service/settings.ts';
import { consoleApp } from './console-helpers.ts';
import { NODES_TUNED, USER } from './helpers.ts';
import { account, routes, secret, tier, world } from './host-lead-route-fixture.ts';
import { until } from './session-host-fixture.ts';

const hash = (data: string | Buffer) => createHash('sha256').update(data).digest('hex');

function integrated(t: TestContext) {
  const h = world(t);
  const script = join(import.meta.dirname, 'dsh-route-acp.mjs');
  const argv = [process.execPath, script];
  const files = [script, join(import.meta.dirname, 'guard.ts'), join(import.meta.dirname, 'loopback.ts')];
  const pins = files.map(file => hash(readFileSync(file)));
  const drivers = dshManagedLeadDrivers({ command: process.execPath, args: [script], verbatim: false },
    actual => JSON.stringify(actual) === JSON.stringify(argv) && files.every((file, i) => hash(readFileSync(file)) === pins[i]));
  Object.assign(dshAdapter, drivers);
  h.source.locate = () => ({ command: process.execPath, args: [script] });
  const launchLog: string[] = [];
  const build = drivers.lead.buildLaunch;
  drivers.lead.buildLaunch = input => {
    const plan = build(input);
    assert(!JSON.stringify([plan.args, plan.config]).includes(secret));
    launchLog.push(input.resume ? 'resume' : 'new');
    return plan;
  };
  const verify = (lead: string | null, route = routes.A) => {
    const row = h.ledger.currentContext(h.projectId, lead)!;
    assert.deepEqual(JSON.parse(row.launch_json!).lead_route, route.stamp);
    for (const text of [secret, 'loginVersion', 'launchReady', 'routeCurrent', '127.0.0.1:41991', 'fixture-y']) {
      assert(!row.launch_json!.includes(text));
    }
    assert(!JSON.stringify([h.outbound(), h.logLines, h.events]).includes(secret));
    return row;
  };
  return { ...h, launchLog, verify };
}

test('confirmed gateway settings do not transfer a grant, an effort choice or a warm session', async t => {
  const h = integrated(t);
  const { f, ledger, projectId, launch, reads, host, launchLog } = h;
  const owner = { actor: 'console:owner', sessionId: 'fixture' };
  let app: Awaited<ReturnType<typeof consoleApp>>;
  const cards = createActionCards({ ledger, ...createCardHandlers({
    ledger, settings: createSettings({ ledger }), accounts: () => app.accounts,
  }) });
  app = await consoleApp(t, { f, actionCards: cards });
  ledger.setProjectLogins(projectId, [account], USER);
  const id = cards.request({ projectId, actor: 'router', reason: 'fixture', cardKind: 'account_create_api_key',
    target: { executor: 'dsh', source_account: account } }).card_id;
  const { ticket, gateway } = cards.begin(id, owner);
  const selected = gateway!.routes[0]!;
  assert.deepEqual(selected.provider, routes.A.provider);
  const provider = routes.B.provider;
  const confirmed_gateway = { version: selected.version, baseURL: provider.baseURL, api: provider.api };
  const submit = (api: unknown) => cards.submit(id, { ...owner, ticket, payload: {
    executor: 'dsh', name: 'fixture gateway', provider, credential: secret, confirmed_gateway: { ...confirmed_gateway, api },
  } });
  await assert.rejects(submit(selected.provider.api));
  const { card } = await submit(provider.api);
  const created = ledger.listAccounts().find(row => row.name === 'fixture gateway')!;
  assert.deepEqual(created.provider, provider);
  assert(!ledger.loginPool({ project_id: projectId }).ids.includes(created.id));
  ledger.setProjectLogins(projectId, [account, created.id], USER);
  ledger.setProjectRouter(projectId, created.id, 'standard', USER);
  await assert.rejects(launch(projectId, null));
  assert.deepEqual(reads, []);
  ledger.putAccount({ id: created.id, name: created.name, provider, executor: 'dsh', tiers: { standard: tier } },
    USER, ledger.accountCredentialRef(created.id)!);
  const spec = await launch(projectId, null);
  assert.equal(spec.route?.stamp.login_id, created.id);
  assert.deepEqual(spec.route?.provider, provider);
  assert.deepEqual(reads, [created.id]);
  await host.start(1);
  assert.equal(await h.settled(card.receipt_message_id!), 'processed');
  const next = ledger.receiveMessage({ projectId, channel: 'console', actor: 'console', externalId: 'warm', text: 'warm' });
  assert.equal(await h.settled(next.id), 'processed');
  assert(h.outbound().some(row => row.final && row.text.includes('B-new-3')));
  assert.deepEqual(launchLog, ['new']);
  const context = ledger.currentContext(projectId)!;
  assert.deepEqual(JSON.parse(context.launch_json!).lead_route, spec.route!.stamp);
  assert(!context.launch_json!.includes(secret));
  ledger.setProjectLogins(projectId, [account], USER);
  assert(!launchAllowed(spec));
  const before = reads.length;
  await assert.rejects(launch(projectId, null));
  assert.equal(reads.length, before);
});

for (const domain of [false, true]) {
  test('same login through selection, ledger, bridge, warm input, rotation, restart and member change ' + (domain ? 'lead' : 'router'), async t => {
    const h = integrated(t);
    const { ledger, projectId, save, host, launchLog, verify } = h;
    const other = routes.loginOnly.stamp.login_id;
    save(routes.B, other, 'second-ref');
    for (const id of [account, other]) ledger.noteIdentity(id, { quotaOwner: 'fixture-owner' });
    const group = [...routerSubscriptions(ledger, projectId).keys()][0]!;
    ledger.setProjectLogins(projectId, [account], USER);
    const lead = domain ? ledger.createLead(projectId, { name: 'fixture', charter: 'fixture',
      router_account: group, router_tier: 'standard' }, USER).id : null;
    if (!domain) ledger.setProjectRouter(projectId, group, 'standard', USER);
    const send = async (text: string) => {
      const id = ledger.receiveMessage({ channel: 'console', externalId: text, actor: 'user', text, projectId, leadId: lead }).id;
      assert.equal(await h.settled(id), 'processed');
      assert(h.outbound().some(row => row.final && row.text.includes(text)));
    };
    await host.start(1);
    // The first prompt restores material. The second carries the owner message.
    await send('A-new-2');
    await send('A-new-3');
    const a = verify(lead);
    save(routes.B);
    await send('B-new-2');
    const b = verify(lead, routes.B);
    assert.notEqual(a.marker, b.marker);
    assert.deepEqual(launchLog, ['new', 'new']);
    await host.stop();
    const restarted = h.make();
    try {
      await restarted.start(1);
      await send('B-resume-1');
      assert.equal(verify(lead, routes.B).id, b.id);
      ledger.setProjectLogins(projectId, [other], USER);
      const id = ledger.receiveMessage({ channel: 'console', externalId: 'other', actor: 'user', text: 'other', projectId, leadId: lead }).id;
      assert.equal(await h.settled(id), 'processed');
      assert.equal(ledger.currentContext(projectId, lead)?.login_id, other);
      assert.deepEqual(launchLog, ['new', 'new', 'resume', 'new']);
    } finally { await restarted.stop(); }
  });
}

test('side ask is host only, reuses the pinned command, forgets its home and never uses a session', async t => {
  const { launch, projectId, ledger, source, reads } = integrated(t);
  const context = { projectName: 'test', recentMessages: [], recentTasks: [] };
  const spec = await launch(projectId, null, undefined, true);
  assert(!launchAllowed({ ...spec, route: routes.B }, null));
  let home = '';
  const driver = dshAdapter.sideAsk!;
  const build = driver.buildLaunch;
  driver.buildLaunch = input => { home = input.workDir; return build(input); };
  source.locate = () => { throw Error('second lookup'); };
  const result = await runSideAsk(spec, context, { question: 'test' }, { ledger });
  assert(result.answer.includes('A-side-1') && !result.answer.includes(secret));
  assert(home && !existsSync(home));
  assert.deepEqual(reads, [account]);
  assert(!ledger.currentContext(projectId));
});

test('the actual reverse channel carries only a stamp until authenticated pickup, then uses the ACP bridge', async t => {
  const h = integrated(t);
  const { projectId, ledger, source, f, launch, launchLog, verify } = h;
  const token = 'a'.repeat(64);
  ledger.joinMachine({ id: 'remote', host: 'remote', nodeId: 'other', platform: process.platform,
    tokenHash: hash(token), ephemeral: false, source: null }, USER);
  ledger.setProjectPlacement(projectId, { placement_mode: 'machine', placement_machines: ['remote'] }, USER);
  const uid = ledger.getMachine('remote')!.uid;
  dshAdapter.lead!.verifyRemoteInstallation = (registered, version) => registered === uid && version === '1.0.0';
  const nodes = createNodes({ ...NODES_TUNED, ledger, pollHoldMs: () => 200, log: line => h.logLines.push(line) });
  const auth = createLeadTurnAuth({ isWritable: () => true, isMachineConnected: id => nodes.connected(id) });
  const remote = createRemoteLeadTurns({ ledger, nodes, leadTurnAuth: auth, logins: source.logins, resolveLaunch: launch,
    toolNamesFor: () => ['get_project'], pollIntervalMs: 20, log: line => h.logLines.push(line) });
  const app = await consoleApp(t, { f, nodes, leadTurnAuth: auth, remoteLeadTurns: remote });
  const dataDir = join(f.dir, 'remote');
  mkdirSync(dataDir);
  const starts: unknown[] = [], echoes: unknown[] = [];
  const client = createClient({
    dataDir, origin: app.url, token, homeProjection: 'none', executors: {
      questions: [{ executor: 'dsh', command: 'fake', version: ['--version'] }],
      run: async () => ({ stdout: '1.0.0', stderr: '', code: 0 }),
    },
    facts: { node_id: 'other', name: 'remote', platform: process.platform, hostname: 'remote' },
    lookupEnv: async () => ({ env: { ...process.env, PATH: '' } }), log: line => h.logLines.push(line),
    fetch: async (url, init) => {
      const result = await fetch(url, init);
      if (String(url).endsWith('/poll')) {
        const { command } = await result.clone().json() as { command?: { kind: string } };
        if (command?.kind === 'lead_turn_start') starts.push(command);
      }
      if (String(url).endsWith('/credential')) echoes.push(JSON.parse(String(init?.body)));
      return result;
    },
  });
  const stop = new AbortController();
  const loop = client.run(stop.signal);
  const host = h.make({ remoteLeadTurn: remote.runner });
  try {
    await until(() => nodes.reportedExecutors('remote')?.executors[0]?.installed && nodes.reportedCapabilities('remote').lead_route_v1, 'route capability');
    source.nodes.reportedCapabilities = () => nodes.reportedCapabilities('remote');
    await assert.rejects(launch(projectId, null, undefined, true));
    assert.deepEqual(h.reads, []);
    await host.start(1);
    const id = ledger.receiveMessage({ channel: 'console', actor: 'console', text: 'remote', externalId: 'remote', projectId }).id;
    assert.equal(await h.settled(id), 'processed');
    verify(null);
    assert.deepEqual(launchLog, ['new']);
    assert(h.outbound().some(row => row.text.includes('A-new-1') && row.final));
    assert.equal(starts.length, 1);
    assert.equal(echoes.length, 1);
    for (const item of [...starts, ...echoes]) {
      assert.deepEqual((item as { lead_route: unknown }).lead_route, routes.A.stamp);
      for (const text of [secret, 'loginVersion', '127.0.0.1:41991', 'test-ref']) assert(!JSON.stringify(item).includes(text));
    }
  } finally {
    await host.stop();
    stop.abort();
    await loop;
  }
});

test('poll rejects duplicated keys before command selection and failed pickups never quote a response', async () => {
  const origin = 'http://127.0.0.1:1';
  const transport = createClientTransport({ origin, token: 'test', fetch: async () =>
    new Response('{"command":{"kind":"lead_turn_start","lead_route":null,"lead_route":{}}}') });
  await assert.rejects(transport.post('/api/node/poll', {}));
  const result = await fetchLeadTurnCredential({ base: origin, token: 'test', timeoutMs: 5000, turnId: 'test',
    mode: { mode: 'legacy' }, fetch: async () => new Response(JSON.stringify({ error: secret }), { status: 409 }) });
  assert(!result.ok && !result.error.includes(secret));
});
