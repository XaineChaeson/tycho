// Exercise an independent OS process and real node channel. A controlled executor records
// each launch, while the harness plays the lead and invokes the real origin-checked tool.
import { nodeTestPath } from './guard.ts';
import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { existingIdentity, readPendingJoin, readToken } from '../node/client-identity.ts';
import { readClientHolder } from '../node/cli.ts';
import { boxOf, readExit } from '../node/runbox.ts';
import { startService } from '../service/main.ts';
import { CONSOLE_DIST, content, testCredentialRef, writeTokenFile } from './helpers.ts';
import { FAKE, MACHINE_TABLE_MS, removeTree, until, USER, workerAdapter } from './node-run-fixture.ts';

export async function desktopRound(consoleDir = CONSOLE_DIST, forward?: (port: number) => string) {
  const home = mkdtempSync(join(tmpdir(), 'tycho-desktop-round-'));
  const dataDir = join(home, 'service'), nodeDir = join(home, '.tycho', 'host');
  const bin = join(home, 'bin'), trace = join(home, 'marker'), launch = join(bin, 'fixture.mjs');
  mkdirSync(bin);
  mkdirSync(dataDir);
  writeFileSync(launch, `import { appendFileSync } from 'node:fs';
appendFileSync(${JSON.stringify(trace)}, 'launch\\n');
await import(${JSON.stringify(pathToFileURL(FAKE).href)});`);
  if (process.platform === 'win32') {
    writeFileSync(join(bin, 'claude.cmd'), '@echo off\r\nif "%~1"=="--version" (\r\n echo 2.1.312\r\n exit /b 0\r\n)\r\nexit /b 1\r\n');
  } else {
    writeFileSync(join(bin, 'claude'), '#!/bin/sh\nif [ "$1" = --version ]; then echo 2.1.312; exit 0; fi\nexit 1\n', { mode: 0o700 });
  }
  const env = { ...process.env, HOME: home, USERPROFILE: home, TYCHO_DATA: nodeDir, TYCHO_PREFIX: join(home, 'app'),
    TYCHO_NODE_SUPERVISED: '1', PATH: nodeTestPath(bin) };
  const auth = process.env.FAKE_CLAUDE_AUTH;
  process.env.FAKE_CLAUDE_AUTH = 'out';
  const command = () => ({ argv: [process.execPath, launch], env: {} });
  const host = await startService({ dataDir, consoleDir, port: 0,
    claude: [process.execPath, join(import.meta.dirname, 'fake-claude.mjs')],
    adapters: { claude: { ...workerAdapter({}), launch: command, resume: command } },
    dispatchIntervalMs: 20, watchIntervalMs: 20, stopWaitMs: 3000 });
  const origin = forward?.(host.port) ?? 'http://127.0.0.1:' + host.port;
  const { ledger, nodes } = host;
  let child: ChildProcess | undefined;
  async function stop() {
    if (child && child.exitCode === null && child.signalCode === null) {
      const exited = once(child, 'exit');
      child.kill();
      await exited;
    }
    await host.stop();
    await removeTree(home);
    if (auth === undefined) delete process.env.FAKE_CLAUDE_AUTH;
    else process.env.FAKE_CLAUDE_AUTH = auth;
  }
  try {
    child = spawn(process.execPath, [join(import.meta.dirname, '..', 'cli/main.ts'), 'node', 'join',
      '--to', origin, '--name', 'workstation', '--no-auto-update', '--log', join(home, 'node.log')],
    { env, stdio: 'ignore', windowsHide: true });
    const check = () => {
      if (child?.exitCode != null) throw Error('独立节点提前退出');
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
    const count = ledger.listMachines().length;
    const uid = ledger.getMachine(machine.id)!.uid;
    writeTokenFile(dataDir, 't1', 'token-t1');
    ledger.putAccount({ id: 't1', name: 'test', executor: 'claude', tiers: { standard: content('{}') } }, USER, testCredentialRef('t1'));
    const project = ledger.createProject({ name: '回环核验', logins: ['t1'], machines: [uid] }, USER);
    const verify = () => {
      assert.equal(ledger.listMachines().length, count);
      assert.equal(readClientHolder(identity)?.pid, child?.pid);
      assert.equal(readToken(identity) === token, true);
      assert.equal(nodes.connected(machine.id), true);
    };
    const settle = async (taskId: string) => {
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
      assert.equal(existsSync(trace), true);
      const marker = readFileSync(trace, 'utf8');
      assert.equal(marker, 'launch\n');
      verify();
      const target = createHash('sha256').update(run.node_id).digest('hex').slice(0, 12);
      return { target, runs, markers: marker.trim().split('\n').length, exit, summary };
    };
    const preflight = ledger.createTask({ projectId: project, title: '独立节点预检', goal: '临时文件', loginId: 't1' }, USER);
    ledger.queueTask(preflight.id, USER);
    const first = await settle(preflight.id);
    writeFileSync(trace, '');
    return { host, home, origin, project, identity, token, verify, stop, preflight: first, async dispatch() {
      const message = await until(() => ledger.listMessages({ limit: 10 }).find(m => m.text === '在本机写入临时标记'), '原设备消息', MACHINE_TABLE_MS);
      const result = await host.tools.call('create_task', { title: '本机核验', goal: message.text, run_on_origin: true },
        { actor: 'router', messageId: message.id }, { projectId: project });
      assert.equal(result.isError, undefined, result.content[0]?.text);
      const id = result.content[0]!.text.match(/任务已创建并排队：([0-9A-Z]+)/)![1]!;
      assert.equal(ledger.getTask(id).machine_uid, uid);
      assert.equal(ledger.getTask(id).origin_message_id, message.id);
      return settle(id);
    } };
  } catch (e) {
    await stop();
    throw e;
  }
}
