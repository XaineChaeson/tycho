// Guards credential delivery and rejection of incomplete or invalid handovers (docs/design/nodes.md §4.2).
//
// What this file is here to catch:
//   - a credential that reaches the Worker's own environment but also its command line, its
//     output or a file of the round,
//   - a handover that is read twice, left behind or emptied rather than taken away,
//   - the environment-inline handover this program used to take being read as a credential,
//   - a lease round whose isolated executor directory is built from somewhere other than the
//     directory the adapter declares for that executor (Adapter.home through
//     service/home-paths.ts): the machine's own configuration would then be copied from the
//     wrong place, or not at all.
import './guard.ts';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { encodeCodexOAuthLease } from '../adapters/codex-auth.ts';
import { HANDOVER_FILE_ENV } from '../node/client.ts';
import { readExit } from '../node/runbox.ts';
import type { RunBox } from '../node/runbox.ts';
import { parseWatchArgs } from '../node/watch.ts';

import { run, machine, everyFile, FAKE, WATCH } from './node-watch-fixture.ts';

test('凭据经环境变量交付：Worker 在自己的环境变量里读到它，命令行、输出和这一轮的文件里都没有', async (t) => {
  const m = machine(t);
  const box = m.box('t1', run.r15);
  // Where the Worker writes what reached it: outside the round's directory, which is checked whole.
  const outside = mkdtempSync(join(tmpdir(), 'tycho-watch-env-'));
  t.after(() => rmSync(outside, { recursive: true, force: true }));
  const envFile = join(outside, 'env.json');
  const secret = 'env-credential-not-a-real-key-7f3a';
  const args = ['--credential=TYCHO_TEST_KEY'];
  const code = await m.start('t1', run.r15, 1, { env: { TYCHO_FAKE_ENV_FILE: envFile }, args, handover: { credential: secret } });
  assert.equal(code, 0);
  assert.equal(readExit(box), 0, readFileSync(join(box.runDir, 'watch.log'), 'utf8'));
  const seen = JSON.parse(readFileSync(envFile, 'utf8')) as Record<string, string>;
  assert.equal(seen.TYCHO_TEST_KEY, secret, '凭据是那个变量的值');
  assert.equal(seen[HANDOVER_FILE_ENV], undefined, '交接变量不进 Worker 的环境');
  assert.equal(args.join(' ').includes(secret), false, '看管进程的命令行上没有凭据');
  for (const name of ['stdout.ndjson', 'stderr.log']) {
    assert.equal(readFileSync(join(box.runDir, name), 'utf8').includes(secret), false, `${name} 里没有凭据`);
  }
  assert.equal(everyFile(box.taskDir).includes(secret), false, '这一轮目录的任何文件里都没有凭据');
});

// The handover carries the credential, and the environment of a Linux process is readable by any
// process of the same user — including a read-only Worker, this one or a later round's. So the
// handover is a file of this user's own whose *path* is all the environment holds, and the watch
// reads it and takes it away before anything is started.
test('交接走一次性文件：Worker 拿到凭据，看管进程自己的环境里没有它，起 Worker 之前文件就没了', async (t) => {
  const m = machine(t);
  const box = m.box('t1', run.r9);
  const outside = mkdtempSync(join(tmpdir(), 'tycho-watch-handover-'));
  t.after(() => rmSync(outside, { recursive: true, force: true }));
  const envFile = join(outside, 'env.json');
  const procFile = join(outside, 'parent.json');
  const probeFile = join(outside, 'probe.json');
  const secret = 'handover-credential-not-a-real-key-2c4e';
  const code = await m.start('t1', run.r9, 1, {
    env: {
      TYCHO_FAKE_ENV_FILE: envFile,
      TYCHO_FAKE_PROC_ENV: procFile,
      // The round's own directory, as the Worker found it while it ran: the handover file is
      // written there, and it must be gone by then.
      TYCHO_FAKE_PROBE_DIR: box.runDir,
      TYCHO_FAKE_PROBE_FILE: probeFile,
    },
    args: ['--credential=TYCHO_TEST_KEY'],
    handover: { credential: secret },
  });
  assert.equal(code, 0);
  assert.equal(readExit(box), 0, readFileSync(join(box.runDir, 'watch.log'), 'utf8'));
  const seen = JSON.parse(readFileSync(envFile, 'utf8')) as Record<string, string>;
  assert.equal(seen.TYCHO_TEST_KEY, secret, '凭据照旧交到 Worker 手里');
  assert.equal(seen[HANDOVER_FILE_ENV], undefined, '那条路径也不进 Worker 的环境');

  // What the watch process itself was carrying, as this machine lets it be read: on Linux the
  // Worker reads `/proc/<ppid>/environ`, and neither the credential nor the handover it came in may
  // be there. The old environment-inline name is not the new one: only `…​_FILE=` would match it.
  const parent = JSON.parse(readFileSync(procFile, 'utf8')) as { read: boolean; text: string | null };
  if (parent.read) {
    assert.equal((parent.text ?? '').includes(secret), false, '看管进程自己的环境里没有令牌');
    assert.equal(/TYCHO_NODE_HANDOVER=/.test(parent.text ?? ''), false, '也没有交接载荷');
  }

  // And the file it came in was already gone when the Worker ran.
  const names = (JSON.parse(readFileSync(probeFile, 'utf8')) as { names: string[] | null }).names ?? [];
  assert.equal(names.some((name) => name.startsWith('handover')), false, `起 Worker 时交接文件已销毁：${JSON.stringify(names)}`);
  assert.equal(existsSync(join(box.runDir, 'handover.json')), false, '这一轮结束后也不在了');
});

// The environment-inline handover this program used to take is gone: nothing reads it, so a round
// that is handed its credential that way is a round with no credential at all — refused loudly
// rather than run as the machine.
test('老的内联交接变量不再起作用：那一轮没有开工，Worker 没有被起来', async (t) => {
  const m = machine(t);
  const box = m.box('t1', run.r10);
  const outside = mkdtempSync(join(tmpdir(), 'tycho-watch-inline-'));
  t.after(() => rmSync(outside, { recursive: true, force: true }));
  const envFile = join(outside, 'env.json');
  const secret = 'inline-credential-not-a-real-key-5b7d';
  const code = await m.start('t1', run.r10, 1, {
    env: { TYCHO_FAKE_ENV_FILE: envFile, TYCHO_NODE_HANDOVER: JSON.stringify({ credential: secret }) },
    args: ['--credential=TYCHO_TEST_KEY'],
  });
  assert.equal(code, 2, '“什么都没起”的退出码');
  assert.equal(readExit(box), 2);
  assert.match(readFileSync(join(box.runDir, 'stderr.log'), 'utf8'), /看管进程却没有拿到它：不开工/);
  assert.equal(existsSync(envFile), false, 'Worker 没有被起来');
});

// The handover file holds the credential the host handed over, so a round that cannot take it away
// does not run at all — not a git command of the code preparation, not the Worker. A path that is
// not a file is exactly that state: nothing reads it as a handover, nothing removes it as one, and
// nothing empties it either.
test('交接文件既删不掉也清不空：这一轮没有开工，Worker 没有被起来', async (t) => {
  const m = machine(t);
  const box = m.box('t1', run.r11);
  const outside = mkdtempSync(join(tmpdir(), 'tycho-watch-stuck-'));
  t.after(() => rmSync(outside, { recursive: true, force: true }));
  const envFile = join(outside, 'env.json');
  const stuck = join(box.runDir, 'handover.json');
  mkdirSync(stuck, { recursive: true });
  const code = await m.start('t1', run.r11, 1, {
    env: { TYCHO_FAKE_ENV_FILE: envFile, [HANDOVER_FILE_ENV]: stuck },
    args: ['--credential=TYCHO_TEST_KEY'],
  });
  assert.equal(code, 2, '“什么都没起”的退出码');
  assert.equal(readExit(box), 2);
  assert.match(readFileSync(join(box.runDir, 'stderr.log'), 'utf8'), /交接文件删不掉，也清不空：这一轮没有开工/);
  assert.equal(existsSync(envFile), false, 'Worker 没有被起来');
  assert.equal(existsSync(join(box.runDir, 'stdout.ndjson')), false, '这一轮什么都没跑');
  assert.equal(existsSync(stuck), true, '交接还在那儿，这正是这一轮不开工的原因');
});

test('主机给的变量名不能用：这一轮没有开工，看管进程不崩', async (t) => {
  const m = machine(t);
  const box = m.box('t1', run.r16);
  const code = await m.start('t1', run.r16, 1, { args: ['--credential=BAD NAME;rm'], handover: { credential: 'x' } });
  assert.equal(code, 2, '“什么都没起”的退出码');
  assert.equal(readExit(box), 2);
  assert.match(readFileSync(join(box.runDir, 'stderr.log'), 'utf8'), /Worker 没能启动：主机给的凭据变量名不能用/);
  assert.equal(existsSync(join(box.runDir, 'stdout.ndjson')), false, 'Worker 没有被起来');
});

test('给了变量名却没拿到令牌：这一轮没有开工', async (t) => {
  const m = machine(t);
  const box = m.box('t1', run.r17);
  const code = await m.start('t1', run.r17, 1, { args: ['--credential=TYCHO_TEST_KEY'] });
  assert.equal(code, 2, '“什么都没起”的退出码');
  assert.equal(readExit(box), 2);
  assert.match(readFileSync(join(box.runDir, 'stderr.log'), 'utf8'), /看管进程却没有拿到它：不开工/);
  assert.equal(existsSync(join(box.runDir, 'stdout.ndjson')), false, 'Worker 没有被起来');
});

test('拿到了令牌却不知道放进哪个变量：这一轮没有开工', async (t) => {
  const m = machine(t);
  const box = m.box('t1', run.r18);
  const code = await m.start('t1', run.r18, 1, { handover: { credential: 'x' } });
  assert.equal(code, 2, '“什么都没起”的退出码');
  assert.equal(readExit(box), 2);
  assert.match(readFileSync(join(box.runDir, 'stderr.log'), 'utf8'), /看管进程拿到了令牌，却不知道放进哪个变量：不开工/);
  assert.equal(existsSync(join(box.runDir, 'stdout.ndjson')), false, 'Worker 没有被起来');
});

test('看管进程的参数：认得的照收，认不得的当场拒绝', () => {
  const parsed = parseWatchArgs(['--data=/tmp/x', '--run=tasks/a/runs/b', '--round=3', '--timeout-ms=5000', '--', 'node', 'worker.mjs']);
  assert.equal(parsed.dataDir, '/tmp/x');
  assert.equal(parsed.runDir, 'tasks/a/runs/b');
  assert.equal(parsed.round, 3);
  assert.equal(parsed.timeoutMs, 5000);
  assert.deepEqual(parsed.argv, ['node', 'worker.mjs']);
  assert.equal(parsed.credentialVariable, null);
  assert.equal(parseWatchArgs(['--data=/x', '--run=r', '--round=1', '--credential=DSH_KEY']).credentialVariable, 'DSH_KEY');
  assert.throws(() => parseWatchArgs(['--data=/x', '--run=r', '--round=1', '--credential-fd=A_FD']), /不认识的参数|credential-fd/, '旧开关不再收');
  assert.throws(() => parseWatchArgs(['--data=/tmp/x', '--run=tasks/a/runs/b']), /round/);
  assert.throws(() => parseWatchArgs(['--data=/tmp/x', '--run=tasks/a/runs/b', '--round=0']), /正整数/);
  assert.throws(() => parseWatchArgs(['--data=/tmp/x', '--run=tasks/a/runs/b', '--round=1', 'oops']), /不认识的参数/);
});

// A stand-in for the executor's own command, found on the round's PATH: node/watch.ts matches
// the round to the adapter that declares `codex` as its probe command, and node/launch.ts finds
// this one and starts the round's Worker through it.
function fakeCodex(t: TestContext): { bin: string } {
  const root = mkdtempSync(join(tmpdir(), 'tycho-watch-codex-'));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }));
  const bin = join(root, 'bin');
  mkdirSync(bin, { recursive: true });
  if (process.platform === 'win32') {
    // npm's own kind of wrapper without the shim shape node/launch.ts starts directly: cmd runs
    // it, and it starts the Worker by its own name.
    writeFileSync(join(bin, 'codex.cmd'), ['@ECHO off', `"${process.execPath}" "${FAKE}" %*`, ''].join('\r\n'));
  } else {
    const file = join(bin, 'codex');
    writeFileSync(file, `#!/bin/sh\nexec "${process.execPath}" "${FAKE}" "$@"\n`);
    chmodSync(file, 0o755);
  }
  return { bin };
}

// The watch as the client starts it, but with the executor's own command as argv[0]: only then
// does node/watch.ts find the adapter the round is for (`probe.command`) and resolve that
// adapter's `home`.
function startExecutorRound(m: ReturnType<typeof machine>, task: string, roundRun: string, options: {
  argv: string[]; env: NodeJS.ProcessEnv; credential: string; variable: string;
}): Promise<number> {
  const box: RunBox = m.box(task, roundRun);
  mkdirSync(box.runDir, { recursive: true });
  const handover = join(box.runDir, 'handover.json');
  writeFileSync(handover, JSON.stringify({ credential: options.credential }), { mode: 0o600 });
  const child = spawn(process.execPath, [
    WATCH, `--data=${m.dataDir}`, `--run=tasks/${task}/runs/${roundRun}`, '--round=1',
    `--credential=${options.variable}`, '--', ...options.argv,
  ], {
    stdio: 'ignore',
    windowsHide: true,
    env: { ...process.env, ...options.env, [HANDOVER_FILE_ENV]: handover },
  });
  return new Promise<number>((resolve, reject) => {
    child.once('error', reject);
    child.once('exit', (value) => resolve(value ?? -1));
  });
}

// A leased Codex account is materialized into the round's own CODEX_HOME, which starts from the
// directory the adapter declares for that executor (Adapter.home: the variable it names, else
// the place under the home), resolved through service/home-paths.ts. A watch that resolved
// anything else — the round's scratch directory, nothing at all, another executor's variable —
// would copy the machine's own configuration from the wrong place into every leased round.
test('Codex 租约轮：看管进程按适配器声明的 home 解析出基础目录，用它准备这一轮的隔离 CODEX_HOME', async (t) => {
  const m = machine(t);
  const root = mkdtempSync(join(tmpdir(), 'tycho-watch-executor-home-'));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }));
  // This machine's home and its own Codex directory, as Adapter.home's variable names it.
  const home = join(root, 'home');
  const machineCodexHome = join(root, 'codex-home-machine');
  mkdirSync(machineCodexHome, { recursive: true });
  writeFileSync(join(machineCodexHome, 'config.toml'), 'model = "gpt-6"\nservice_tier = "fast"\n');
  writeFileSync(join(machineCodexHome, 'AGENTS.md'), '# 这台机器自己的指令\n');

  const fake = fakeCodex(t);
  const envFile = join(root, 'worker-env.json');
  const probeFile = join(root, 'isolation.json');
  const box = m.box('t1', run.r12);
  const isolated = join(box.taskDir, 'codex-home');
  const code = await startExecutorRound(m, 't1', run.r12, {
    argv: ['codex'],
    env: {
      HOME: home, USERPROFILE: home,
      CODEX_HOME: machineCodexHome,
      PATH: `${fake.bin}${delimiter}${process.env.PATH ?? ''}`,
      TYCHO_FAKE_ENV_FILE: envFile,
      // What the isolation directory held while the Worker ran: the lease is there for the round.
      TYCHO_FAKE_PROBE_DIR: isolated, TYCHO_FAKE_PROBE_FILE: probeFile,
    },
    credential: encodeCodexOAuthLease({ id_token: 'id-token', access_token: 'access-token', account_id: 'acct-1', last_refresh: '2026-11-24T00:00:00.000Z' }),
    variable: 'CODEX_API_KEY',
  });
  assert.equal(code, 0, readFileSync(join(box.runDir, 'watch.log'), 'utf8'));
  assert.equal(readExit(box), 0, readFileSync(join(box.runDir, 'watch.log'), 'utf8'));

  // What reached the isolation directory came from the declared home — `service_tier` stripped
  // is prepareCredential's own doing — and the lease became auth.json instead of a key.
  assert.equal(readFileSync(join(isolated, 'config.toml'), 'utf8'), 'model = "gpt-6"\n');
  assert.equal(readFileSync(join(isolated, 'AGENTS.md'), 'utf8'), '# 这台机器自己的指令\n');
  const during = JSON.parse(readFileSync(probeFile, 'utf8')) as { names: string[] | null };
  assert.ok(during.names?.includes('auth.json'), `租约这一轮里落地了：${JSON.stringify(during.names)}`);
  assert.equal(existsSync(join(isolated, 'auth.json')), false, '这一轮结束后不留下租约');
  const seen = JSON.parse(readFileSync(envFile, 'utf8')) as Record<string, string | undefined>;
  assert.equal(seen.CODEX_HOME, isolated, 'Worker 读的就是这个隔离目录');
  assert.equal(seen.CODEX_API_KEY, undefined);
  assert.equal(seen.OPENAI_API_KEY, undefined);
});

// The local limit is what ends a round whose host cannot be reached. The host has the same
// limit; this one is the backstop (nodes.md §4.4).
