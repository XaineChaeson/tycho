// Exercise an independent OS process and real node channel. A controlled executor records
// each launch, while the harness plays the lead and invokes the real origin-checked tool.
import { nodeTestPath } from './guard.ts';
import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { createHash, createHmac, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer, request, type IncomingMessage, type ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { existingIdentity, readPendingJoin, readToken } from '../node/client-identity.ts';
import { readClientHolder } from '../node/cli.ts';
import { boxOf, readExit } from '../node/runbox.ts';
import { startService } from '../service/main.ts';
import { CONSOLE_DIST, content, testCredentialRef, writeTokenFile } from './helpers.ts';
import { FAKE, MACHINE_TABLE_MS, removeTree, until, USER, workerAdapter } from './node-run-fixture.ts';

type Intercept = (req: IncomingMessage, res: ServerResponse) => boolean;

export async function desktopRound(consoleDir = CONSOLE_DIST, intercept?: Intercept) {
  const root = mkdtempSync(join(tmpdir(), 'tycho-desktop-round-'));
  const home = join(root, 'a');
  const dataDir = join(root, 'service');
  const bin = join(root, 'bin'), launch = join(bin, 'fixture.mjs');
  mkdirSync(bin);
  mkdirSync(dataDir);
  writeFileSync(launch, `import { appendFileSync } from 'node:fs';
appendFileSync(process.env.TEST_CLI_MARKER, process.env.TYCHO_RUN + '\\n');
await import(${JSON.stringify(pathToFileURL(FAKE).href)});`);
  if (process.platform === 'win32') {
    writeFileSync(join(bin, 'claude.cmd'), '@echo off\r\nif "%~1"=="--version" (\r\n echo 2.1.312\r\n exit /b 0\r\n)\r\nexit /b 1\r\n');
  } else {
    writeFileSync(join(bin, 'claude'), '#!/bin/sh\nif [ "$1" = --version ]; then echo 2.1.312; exit 0; fi\nexit 1\n', { mode: 0o700 });
  }
  const auth = process.env.FAKE_CLAUDE_AUTH;
  process.env.FAKE_CLAUDE_AUTH = 'out';
  const command = () => ({ argv: [process.execPath, launch], env: {} });
  const host = await startService({ dataDir, consoleDir, port: 0,
    claude: [process.execPath, join(import.meta.dirname, 'fake-claude.mjs')],
    adapters: { claude: { ...workerAdapter({}), launch: command, resume: command } },
    dispatchIntervalMs: 20, watchIntervalMs: 20, stopWaitMs: 3000 });
  // Cookie scope ignores ports. Two loopback hostnames separate WebView storage
  // even when the OS shares a website data store between launches of one app.
  const polls = new Set<ServerResponse>();
  let cut = false;
  const proxy = createServer((req, res) => {
    const incoming = 'http://' + req.headers.host;
    if (incoming !== originA && incoming !== originB) return res.writeHead(403).end();
    if (intercept?.(req, res)) return;
    if (incoming === originA && req.url === '/api/node/poll') {
      if (cut) return res.destroy();
      polls.add(res);
      res.on('close', () => polls.delete(res));
    }
    const headers = { ...req.headers, host: '127.0.0.1:' + host.port };
    if (headers.origin === incoming) headers.origin = 'http://' + headers.host;
    const upstream = request({ hostname: '127.0.0.1', port: host.port, path: req.url, headers, method: req.method },
      reply => { res.writeHead(reply.statusCode!, reply.headers); reply.pipe(res); });
    res.on('close', () => upstream.destroy());
    upstream.on('error', () => res.destroy());
    req.pipe(upstream);
  });
  proxy.listen(0, '127.0.0.1');
  await once(proxy, 'listening');
  const address = proxy.address();
  assert.ok(address && typeof address !== 'string');
  const originA = 'http://127.0.0.1:' + address.port;
  const originB = 'http://localhost:' + address.port;
  const { ledger, nodes } = host;
  const children: ChildProcess[] = [];
  async function stop() {
    for (const child of children) if (child.exitCode === null && child.signalCode === null) {
      const exited = once(child, 'exit');
      child.kill();
      await exited;
    }
    proxy.closeAllConnections();
    proxy.close();
    await host.stop();
    await removeTree(root);
    if (auth === undefined) delete process.env.FAKE_CLAUDE_AUTH;
    else process.env.FAKE_CLAUDE_AUTH = auth;
  }
  async function connect(home: string, name: string, origin: string) {
    mkdirSync(home);
    const nodeDir = join(home, '.tycho', 'host'), trace = join(home, 'marker');
    writeFileSync(trace, '');
    const env = { ...process.env, HOME: home, USERPROFILE: home, TYCHO_DATA: nodeDir, TYCHO_PREFIX: join(home, 'app'),
      TEST_CLI_MARKER: trace, TYCHO_NODE_SUPERVISED: '1', PATH: nodeTestPath(bin) };
    const child = spawn(process.execPath, [join(import.meta.dirname, '..', 'cli/main.ts'), 'node', 'join',
      '--to', origin, '--name', name, '--no-auto-update', '--log', join(home, 'node.log')],
    { env, stdio: 'ignore', windowsHide: true });
    children.push(child);
    const check = () => {
      if (child.exitCode !== null || child.signalCode !== null) throw Error('独立节点提前退出');
      return existingIdentity(nodeDir);
    };
    const identity = await until(check, '节点身份');
    const pending = await until(() => readPendingJoin(identity)?.code, '独立节点请求放行');
    const machine = nodes.approve(pending, USER);
    assert.ok(machine);
    await until(() => nodes.connected(machine.id) && nodes.reportedExecutors(machine.id)?.executors
      .some(e => e.executor === 'claude' && e.installed), '独立节点首次上报');
    const token = readToken(identity)!;
    assert.ok(token);
    const uid = ledger.getMachine(machine.id)!.uid;
    const runs: string[] = [];
    return { home, origin, identity, uid, token, nodeDir, machine, runs, verify(online = true) {
      assert.equal(readClientHolder(identity)?.pid, child.pid);
      assert.equal(readToken(identity) === token, true);
      assert.equal(nodes.connected(machine.id), online);
      assert.equal(ledger.getMachine(machine.id)?.uid, uid);
      const markers = readFileSync(trace, 'utf8').split('\n');
      assert.equal(markers.pop(), '');
      assert.deepEqual(markers, runs);
      return markers;
    } };
  }
  try {
    const a = await connect(home, 'workstation', originA);
    const b = await connect(join(root, 'b'), 'peer', originB);
    assert.notEqual(a.uid, b.uid);
    assert.notEqual(a.identity.id, b.identity.id);
    const count = ledger.listMachines().length;
    writeTokenFile(dataDir, 't1', 'token-t1');
    ledger.putAccount({ id: 't1', name: 'test', executor: 'claude', tiers: { standard: content('{}') } }, USER, testCredentialRef('t1'));
    const project = ledger.createProject({ name: '回环核验', logins: ['t1'], machines: [a.uid, b.uid] }, USER);
    const topic = ledger.ensureSegment(project).id;
    const verify = () => {
      assert.equal(ledger.currentSegment(project)?.id, topic);
      assert.equal(ledger.listMachines().length, count);
      return new Map([[a, a.verify(!cut)], [b, b.verify()]]);
    };
    const settle = async (taskId: string, client: typeof a) => {
      const { machine, identity, nodeDir } = client;
      const run = await until(() => ledger.listRuns(taskId).find(r => r.state === 'ended'), '回执落账', MACHINE_TABLE_MS);
      assert.equal(run.machine_id, machine.id);
      assert.equal(run.node_id, identity.id);
      const runs = ledger.listRuns(taskId).length;
      assert.equal(runs, 1);
      assert.equal(run.exit_kind, 'completed');
      const summary: string = JSON.parse(run.receipt_json!).summary;
      assert.equal(summary, '节点上这一轮跑完了');
      const exit = readExit(boxOf(nodeDir, `.tycho/tasks/${taskId}/runs/${run.id}`));
      assert.equal(exit, 0);
      client.runs.push(run.id);
      const markers = verify().get(client)!.filter(id => id === run.id).length;
      assert.equal(markers, 1);
      const target = createHash('sha256').update(run.node_id).digest('hex').slice(0, 12);
      return { target, runs, markers, exit, summary };
    };
    const preflight = ledger.createTask({ projectId: project, title: '独立节点预检', goal: '临时文件', machineId: a.machine.id, loginId: 't1' }, USER);
    ledger.queueTask(preflight.id, USER);
    const first = await settle(preflight.id, a);
    const seen = new Set<string>();
    const installs = new Map<typeof a, string>();
    const create = (messageId: string) => host.tools.call('create_task',
      { title: '本机核验', goal: ledger.getMessage(messageId).text, run_on_origin: true },
      { actor: 'router', messageId }, { projectId: project });
    async function refuse(messageId: string, reason = /禁止回退|已撤销|ORIGIN_NOT_EXECUTABLE/) {
      const message = ledger.getMessage(messageId);
      assert.equal(message.project_id, project);
      assert.equal(message.text, '在本机写入临时标记');
      const result = await create(messageId);
      assert.equal(result.isError, true);
      assert.match(result.content[0]!.text, reason);
      assert.equal(ledger.listTasks({ projectId: project }).length, seen.size + 1);
      verify();
    }
    return { host, project, a, b, verify, stop, preflight: first, refuse,
      async checkDisconnect(messageId: string) {
        assert.equal(ledger.readMessageOrigins([messageId]).get(messageId)?.machine_uid, a.uid);
        cut = true;
        try {
          for (const response of polls) response.destroy();
          await until(() => !nodes.connected(a.machine.id), '甲断线');
          await refuse(messageId, /离线/);
        } finally {
          cut = false;
        }
        await until(() => nodes.connected(a.machine.id), '甲原进程重连');
        verify();
      },
      async dispatch(client: typeof a, messageId: string) {
        const message = ledger.getMessage(messageId);
        assert.equal(message.project_id, project);
        assert.equal(message.lead_id ?? null, null);
        assert.equal(message.segment_id ?? topic, topic);
        assert.equal(message.text, '在本机写入临时标记');
        assert.ok(!seen.has(messageId));
        seen.add(messageId);
        const source = ledger.readMessageOrigins([messageId]).get(messageId);
        assert.equal(source?.machine_uid, client.uid);
        assert.ok(source?.install_id);
        if (!installs.has(client)) installs.set(client, source.install_id);
        assert.equal(source.install_id, installs.get(client));
        assert.equal(ledger.getDesktopClient(source.install_id)?.node_id, client.identity.id);
        const result = await create(messageId);
        assert.equal(result.isError, undefined, result.content[0]?.text);
        const id = result.content[0]!.text.match(/任务已创建并排队：([0-9A-Z]+)/)![1]!;
        assert.equal(ledger.getTask(id).machine_uid, client.uid);
        assert.equal(ledger.getTask(id).origin_message_id, messageId);
        assert.equal(ledger.listTasks({ projectId: project }).length, seen.size + 1);
        return settle(id, client);
      },
    };
  } catch (e) {
    await stop();
    throw e;
  }
}

// Only the HTTP integration test emulates the proof. Installed clients use the Rust bridge.
type Round = Awaited<ReturnType<typeof desktopRound>>;
export async function linkDesktop(round: Round, client: Round['a']) {
  const { origin } = client;
  const { host } = round;
  const login = await fetch(origin + '/login', { method: 'POST', headers: { origin },
    body: new URLSearchParams({ credential: host.auth.createLink().credential }), redirect: 'manual' });
  assert.equal(login.status, 303);
  const cookie = login.headers.get('set-cookie')!.split(';')[0]!;
  const post = async (path: string, body = {}) => {
    const r = await fetch(origin + path, { method: 'POST', headers: { cookie, origin, 'content-type': 'application/json' },
      body: JSON.stringify(body) });
    assert.ok(r.ok, path + ' HTTP ' + r.status);
    return await r.json() as { id: string; ticket: string; device: { candidate_state: string; execution_state: string } };
  };
  const install_id = randomBytes(16).toString('hex'), install_secret = randomBytes(32).toString('hex');
  const proof = (ticket: string) => ({ ticket, install_id, install_secret, node_id: client.identity.id,
    node_proof: createHmac('sha256', createHash('sha256').update(client.token).digest('hex'))
      .update(`tycho-cli-v1:${ticket}:${install_id}:${client.identity.id}`).digest('hex') });
  const bind = async () => (await post('/api/desktop/bind/complete', proof((await post('/api/desktop/bind/challenge')).ticket))).device;
  const found = await bind();
  assert.equal(found.candidate_state, 'online');
  assert.equal(found.execution_state, 'console_only');
  const action = await post('/api/desktop/device/action-ticket', { action: 'enable_execution' });
  await post('/api/desktop/device/link-existing', proof(action.ticket));
  assert.equal((await bind()).execution_state, 'ready');
  return {
    send: async () => (await post('/api/messages', { project_id: round.project, text: '在本机写入临时标记' })).id,
    async unlink() {
      await post('/api/desktop/device/disable');
      assert.equal((await bind()).execution_state, 'console_only');
    },
    revoke: () => post(`/api/desktop/devices/${install_id}/revoke`),
  };
}
