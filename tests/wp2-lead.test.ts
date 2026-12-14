// A readonly process must enforce its grant at launch, even on the Host.
import './guard.ts';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { once } from 'node:events';
import { spawn } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { registeredAdapter } from '../adapters/access.ts';
import { createLeadTurnManager, leadForCommand } from '../node/lead-turn.ts';
import { parseExecutionRequestSnapshot } from '../service/execution-isolation.ts';
import { createLeadTurnAuth } from '../service/lead-turn-auth.ts';
import { createNodes } from '../service/nodes.ts';
import { createRemoteLeadTurns } from '../service/remote-lead-turns.ts';
import { routerCommand } from '../service/router-commands.ts';
import type { NodeLeadTurnStart } from '../shared/node-protocol.ts';
import { fixture, NODES_TUNED, USER } from './helpers.ts';
import { setup, until } from './session-host-fixture.ts';
import { withFakeAdapters } from './wp2-fixture.ts';
import { fakeLead } from './wp2-lead-driver.ts';

test('Host readonly denies native writes and commands before sending any message', async (t) => {
  const { host, send, settled, starts } = setup(t);
  await host.start(1);
  assert.equal(await settled(send('只读核对')), 'processed');
  const args = starts()[0]!.argv!;
  assert.equal(args[args.indexOf('--tools') + 1], 'Read,Grep,Glob');
  assert.ok(args.includes('--strict-mcp-config'));
  const tools = args[args.indexOf('--disallowedTools') + 1]!.split(',');
  for (const tool of ['Bash', 'Edit', 'Write', 'NotebookEdit', 'PowerShell']) assert.ok(tools.includes(tool), tool);
});

test('A stricter execution snapshot cannot reuse an empty-directory controller process', t =>
  withFakeAdapters(async () => {
    const { f, host, send, settled, outbound } = setup(t, {}, {
      launchWith: async () => ({ executor: 'fake-full', claude: fakeLead.locateCommand() }),
      hostLogin: () => null,
      executionRequestFor: msg => parseExecutionRequestSnapshot({
        origin: msg.text === '外部' ? 'external' : 'owner', sessionOrigin: null,
        requestedCapabilities: ['read_query'], nativeReadonlyTools: false, hasTypedQueryFallback: true,
      }),
    });
    try {
      f.ledger.setProjectPlacement(f.projectId, { local_access: 'controller' }, USER);
      await host.start(1);
      for (const [msg, access] of [['本机', 'controller'], ['外部', 'readonly'], ['再次本机', 'controller']]) {
        assert.equal(await settled(send(msg)), 'processed');
        assert.equal(outbound().at(-1)?.text, 'fixture-' + access);
      }
    } finally { await host.stop(); }
  }));

test('C-01 Host starts a registered lead, parses its private event and rechecks permission on a warm process', t =>
  withFakeAdapters(async () => {
    const executor = 'fake-full';
    const { command, args } = routerCommand(executor);
    const { f, host, send, settled, state, events, outbound } = setup(t, {}, {
      launchWith: async () => ({ executor, claude: [command, ...args] }),
      hostLogin: () => null,
    });
    try {
      f.ledger.setProjectPlacement(f.projectId, { local_access: 'controller' }, USER);
      await host.start(1);
      const id = send('本机核对');
      assert.equal(await settled(id), 'processed');
      assert.equal(outbound().at(-1)?.text, 'fixture-controller');
      assert.ok(events.some(e => e.event === 'router_step' && e.data.message_id === id && e.data.event.name === 'observe'));
      registeredAdapter(executor)!.leadAccess.controllerSupported = false;
      const next = send('授权变化');
      await until(() => host.status().error?.includes('ACCESS_MODE_UNSUPPORTED'), '执行权已撤销');
      assert.equal(state(next), 'received');
      assert.equal(outbound().length, 1);
    } finally { await host.stop(); }
  }));

for (const [executor, code] of [
  ['fake-worker-only', 'ROLE_NOT_ALLOWED'], ['fake-readonly-lead', 'ACCESS_MODE_UNSUPPORTED'],
  ['unknown-unregistered-exec', 'EXECUTOR_UNKNOWN'],
]) test(`C-02/03/04 Host keeps a controller input queued for ${executor}`, t =>
  withFakeAdapters(async () => {
    const { f, host, send, state } = setup(t, {}, {
      launchWith: async () => ({ executor, claude: fakeLead.locateCommand() }),
      hostLogin: () => null,
    });
    try {
      f.ledger.setProjectPlacement(f.projectId, { local_access: 'controller' }, USER);
      const id = send('保留输入');
      await host.start(1);
      await until(() => host.status().error?.includes(code), code);
      assert.equal(state(id), 'received');
      assert.equal(host.toolTokens().length, 0);
      assert.equal(f.ledger.currentContext(f.projectId, null) == null, true);
    } finally { await host.stop(); }
  }));

test('C-01..04 Node launches only the declared lead, honors cancellation and never accepts a foreign credential env', t =>
  withFakeAdapters(async () => {
    const f = fixture(t);
    let probes = 0;
    const manager = createLeadTurnManager({
      dataDir: f.dir, origin: 'http://127.0.0.1:1', log() {},
      lookupEnv: async () => { probes++; return {}; },
    });
    const start = (executor: string, access: 'controller' | 'readonly', id: string, extra = {}, credential_env?: string) =>
      manager.start({
        id, kind: 'lead_turn_start', turn_id: id, marker: id, project_id: f.projectId, lead_id: null,
        executor: executor as NodeLeadTurnStart['executor'], local_access: access, input_text: id,
        system_prompt: '', tools_names: [], timeout_ms: 15_000, ...extra,
      }, { tools_token: 'fixture', credential_env });
    try {
      const command = { executor: 'fake-full', local_access: 'readonly' } as unknown as NodeLeadTurnStart;
      assert.throws(() => leadForCommand(command, false), /ACCESS_MODE_UNSUPPORTED/);
      assert.match((await start('fake-worker-only', 'readonly', 'bad-role')).error!, /ROLE_NOT_ALLOWED/);
      assert.match((await start('unknown-unregistered-exec', 'readonly', 'unknown')).error!, /EXECUTOR_UNKNOWN/);
      assert.match((await start('fake-readonly-lead', 'controller', 'bad-access')).error!, /ACCESS_MODE_UNSUPPORTED/);
      assert.match((await start('fake-full', 'controller', 'bad-external', { execution_decision: 'host_typed_query_only' })).error!, /ACCESS_MODE_UNSUPPORTED/);
      assert.match((await start('fake-full', 'readonly', 'foreign-key', {}, 'UNRELATED')).error!, /登录凭据与执行器不符/);
      assert.equal(probes, 0);
      for (const access of ['readonly', 'controller'] as const) {
        const started = await start('fake-full', access, access);
        assert.ok(started.started, started.error ?? '未启动');
        await until(() => manager.status(access).state !== 'running', '节点回合结束');
        const status = manager.status(access);
        assert.equal(status.final_text, 'fixture-' + access, status.error ?? '没有终稿');
        assert.ok(status.events?.some(({ event }) => event.kind === 'tool.start' && event.name === 'observe'));
      }
      const id = 'wait-for-stop';
      assert.ok((await start('fake-readonly-lead', 'readonly', id)).started);
      await until(() => manager.status(id).init_seen, '发出启动回执');
      await manager.stop(id);
      await until(() => manager.status(id).state === 'interrupted', '子进程退出');
      assert.equal(manager.status(id).exit_observed, true);
      assert.equal(manager.status(id).final_text, undefined);
    } finally { await manager.stopAll(); }
  }));

test('C-01/03 real node channel intersects grants, rechecks before credential pickup, and constrains an external attachment', t =>
  withFakeAdapters(async () => {
    const { ledger, projectId } = fixture(t);
    const nodes = createNodes({ ...NODES_TUNED, ledger, pollHoldMs: () => 2000, log() {} });
    const facts = { node_id: 'ad430b00bbb9efaf', name: 'test-node', hostname: 'test-node', platform: 'test' };
    const machine = nodes.approve(nodes.register(facts).code, USER)!;
    ledger.setProjectPlacement(projectId, { placement_mode: 'machine', placement_machines: [machine.uid], local_access: 'controller' }, USER);
    const auth = createLeadTurnAuth({ isMachineConnected: nodes.connected });
    const remote = createRemoteLeadTurns({ ledger, nodes, leadTurnAuth: auth, toolNamesFor: () => [], log() {} });
    const context = ledger.openContext({
      projectId, leadId: null, segmentId: ledger.ensureSegment(projectId).id,
      marker: 'test', hostMachineUid: machine.uid, launch: {}, knowledge: [],
    });
    const message = (external: boolean) => ledger.getMessage(ledger.receiveMessage({
      projectId, leadId: null, channel: external ? 'trigger' : 'console', externalId: String(external),
      actor: external ? 'inbound:source' : 'console', text: '核对',
    }).id);
    const owner = message(false), external = message(true);
    const run = (executor: string, mixed = false) => remote.runner.runTurn({
      projectId, leadId: null, machineId: machine.id, machineUid: machine.uid, localAccess: 'controller',
      context, message: owner, attached: mixed ? [external] : [], prompt: '', material: null, knowledgeCatalog: '',
      inputText: '', spec: { executor, claude: fakeLead.locateCommand() }, turnTimeoutMs: 4_000, onDraft() {},
    });
    let cursor;
    for (const mixed of [false, true]) {
      const poll = nodes.poll(machine.id, { facts, runs: [], cursor, capabilities: { lead_turns: true, controller_turns: true } });
      const executor = mixed ? 'fake-readonly-lead' : 'fake-full';
      if (!mixed) {
        assert.match((await run('fake-readonly-lead')).error!, /ACCESS_MODE_UNSUPPORTED/);
        assert.equal(auth.activeCount(), 0);
      }
      const running = run(executor, mixed);
      const cmd = await poll;
      assert.equal(cmd?.kind, 'lead_turn_start');
      cursor = cmd.id;
      assert.equal(cmd.local_access, mixed ? 'readonly' : 'controller');
      assert.equal(String(cmd.executor), executor);
      if (!mixed) registeredAdapter(executor)!.leadAccess.controllerSupported = false;
      assert.equal(!!remote.credentialForTurn(cmd.turn_id, machine.id), mixed);
      if (!mixed) {
        registeredAdapter(executor)!.leadAccess.controllerSupported = true;
        assert.equal(remote.credentialForTurn(cmd.turn_id, machine.id), null);
      }
      nodes.report(machine.id, cmd.id, true, { turn_id: cmd.turn_id, started: false, error: 'fixture ended' });
      await running;
      assert.equal(auth.activeCount(), 0);
    }
  }));

test('Codex refuses a readonly launch if the bridge sees a more permissive sandbox', async t => {
  const { dir } = fixture(t);
  const path = join(dir, 'config.json');
  const server = join(dir, 'fixture.cjs');
  writeFileSync(server, `
    require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
      const { id, method, params } = JSON.parse(line);
      if (!id) return;
      if (method === 'thread/start' && params.sandbox !== 'read-only') process.exit(2);
      console.log(JSON.stringify({ id, result: { thread: { id: 'thread' }, sandbox: { type: 'dangerFullAccess' } } }));
    });
  `);
  writeFileSync(path, JSON.stringify({ localAccess: 'readonly', argv: [process.execPath, server], tools: [], mcp: {} }));
  const child = spawn(process.execPath, ['service/router-codex.ts', '--marker', 'm', '--config', path],
    { timeout: 10_000, env: { CODEX_HOME: dir }, stdio: ['pipe', 'pipe', 'pipe'] });
  let stdout = '', stderr = '';
  child.stdout.setEncoding('utf8').on('data', chunk => { stdout += chunk; });
  child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
  const [status] = await once(child, 'close');
  assert.equal(status, 1);
  assert.match(stderr, /thread policy verification failed/);
  assert.equal(stdout, '');
});
