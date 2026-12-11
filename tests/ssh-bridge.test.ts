// Guards the scripts run on the bridged machine, including recursive artifact listing and reads.
import './guard.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import type { TestContext } from 'node:test';
import { createSshBridgeBackend, parseSshTarget, readRemoteSourceHead, shQuote, type SshExecResult, type SshTransport } from '../node/ssh-bridge.ts';
import { boxOf } from '../node/runbox.ts';
import { ARTIFACTS_PLACEHOLDER, MATERIALS_PLACEHOLDER, NODE_ARTIFACT_MAX_DEPTH } from '../shared/node-protocol.ts';
import { git, scratchRepo } from './git-repo.ts';
import { PROXY_ENV, serveGitHttp, serveGitTls } from './git-https-server.ts';
import { gitTool, posixBash, posixShell } from './posix-shell.ts';

const TOKEN = 'ghp_bridge_managed_token_5b17';
const GITHUB_KEYS = ['GH_TOKEN', 'GITHUB_TOKEN', 'TYCHO_GITHUB_TOKEN', 'GIT_ASKPASS'];
const REMOTE_RUN_DIR = '/home/worker/.tycho-bridge/tasks/t9/runs/r9';

// What a bridged round's Worker is given, decoded from the runner script the launch script writes:
// the base64 in the launch script is the only place its environment is written down.
function runnerScriptOf(launch: string): string {
  const lines = launch.split('\n');
  const at = lines.findIndex((line) => line.includes("base64 -d <<'TYCHO_RUNNER_EOF'"));
  return at === -1 ? '' : Buffer.from(lines[at + 1] ?? '', 'base64').toString('utf8');
}

// The askpass script the launch script writes on the remote machine, decoded from its base64.
function remoteAskpassScriptOf(launch: string): string {
  const found = /printf '%s' '([A-Za-z0-9+/=]+)' \| base64 -d > /.exec(launch);
  return found === null ? '' : Buffer.from(found[1]!, 'base64').toString('utf8');
}

// A bridge over a transport that records what it was asked to run and answers as the remote machine
// would for the two calls one start makes.
function bridgeRig(t: TestContext, launchOnRemote?: (script: string, remoteDir: string) => SshExecResult) {
  const scripts: string[] = [];
  const dataDir = mkdtempSync(join(tmpdir(), 'tycho-bridge-gh-'));
  t.after(() => rmSync(dataDir, { recursive: true, force: true }));
  const remoteDir = launchOnRemote === undefined ? '~/.tycho-bridge' : join(dataDir, 'remote').replace(/\\/g, '/');
  const transport: SshTransport = {
    async exec(script: string): Promise<SshExecResult> {
      scripts.push(script);
      if (script.includes('printf "%s" "$HOME"')) {
        return { code: 0, stdout: Buffer.from('/home/worker'), stderr: Buffer.alloc(0) };
      }
      if (script.includes('TYCHO_RUNNER_EOF')) {
        return launchOnRemote?.(script, remoteDir)
          ?? { code: 0, stdout: Buffer.from('STARTED 4242 2026-12-01T12:00:00Z\n'), stderr: Buffer.alloc(0) };
      }
      return { code: 0, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0) };
    },
  };
  const backend = createSshBridgeBackend({
    target: parseSshTarget('worker@gpu-01'),
    remoteDir,
    transport,
    tailIntervalMs: 25,
  });
  return {
    backend,
    dataDir,
    launch: (): string => scripts.filter((script) => script.includes('TYCHO_RUNNER_EOF')).pop() ?? '',
  };
}

// One bridged round of a repository source, as the client hands it over: the snapshot on this
// machine, the command the host sent (its `env` is what the Worker is meant to have), and the token
// it delivered (if any).
async function startBridged(
  t: TestContext,
  options: {
    source: Record<string, unknown>;
    access?: 'read' | 'write';
    githubToken?: string;
    panel?: Record<string, string>;
    launchOnRemote?: (script: string, remoteDir: string) => SshExecResult;
  },
): Promise<{ code: number; launch: string; runner: string; error: string | undefined; phase: string | undefined; reasons: string[] }> {
  const rig = bridgeRig(t, options.launchOnRemote);
  const reasons: string[] = [];
  const box = boxOf(rig.dataDir, 'tasks/t9/runs/r9');
  mkdirSync(join(box.runDir, 'snapshot'), { recursive: true });
  writeFileSync(join(box.runDir, 'snapshot', 'brief.md'), '# 做点事\n');
  writeFileSync(join(box.runDir, 'snapshot', 'source.json'), `${JSON.stringify(options.source)}\n`);
  {
    writeFileSync(join(box.runDir, 'snapshot', 'task-kind.json'), `${JSON.stringify({ review: options.access === 'read' })}\n`);
  }
  const result = await rig.backend.start({
    box,
    command: {
      id: 'cmd-1',
      kind: 'start',
      run_dir: 'tasks/t9/runs/r9',
      task_id: 't9',
      run_id: 'r9',
      round: 1,
      argv: ['claude', '-p', MATERIALS_PLACEHOLDER, '--out', ARTIFACTS_PLACEHOLDER],
      env: options.panel ?? {},
      credential: null,
    },
    credential: undefined,
    materials: null,
    githubToken: options.githubToken,
    knowledgeToken: undefined,
    hostOrigin: 'https://host.example.com',
    openCapture: async () => options.launchOnRemote === undefined ? undefined : {
      async finish(_outcome, reason) {
        if (reason !== undefined) reasons.push(reason);
        return undefined as never;
      },
      feed() { throw new Error('启动失败时不应采集输出'); },
    },
  });
  const launch = rig.launch();
  return { code: result.code, launch, runner: runnerScriptOf(launch), error: result.error, phase: result.not_started_phase, reasons };
}

// A machine whose start did not come up says so in its own words, and those words can carry what
// this program handed it: a shell profile that turned tracing on prints every export, the credential
// included. The launch script turns tracing off before it exports anything, and whatever the far
// side does say passes through the redaction before it is reported or logged.
test('桥接启动失败：脚本先关掉跟踪，远端回传的原话里绝不出现令牌', async (t) => {
  const leaked = `+ export TYCHO_GITHUB_TOKEN='${TOKEN}'
+ export GIT_ASKPASS='/home/worker/.git-fetch-askpass.sh'
fatal: 远端起不来`;
  const { code, launch, error, reasons } = await startBridged(t, {
    source: { kind: 'repo', url: 'git@github.com:acme/private-repo.git', binding_key: 's-gh' },
    access: 'write',
    githubToken: TOKEN,
    launchOnRemote: () => ({ code: 1, stdout: Buffer.alloc(0), stderr: Buffer.from(leaked) }),
  });
  assert.equal(code, 2, '没能开工的一轮');
  assert.equal(error?.includes(TOKEN), false, `回传的理由里没有令牌：${error ?? ''}`);
  assert.match(error ?? '', /\[已隐去的凭据\]/, '而是明确说了那里被隐去了');
  assert.equal(reasons.some((reason) => reason.includes(TOKEN)), false, '记下的理由里也没有令牌');
  assert.equal(reasons.some((reason) => reason.includes('[已隐去的凭据]')), true);
  // And the script itself stops tracing after the machine's profile and before anything is handed
  // over, which also keeps it out of `SHELLOPTS` for the Worker's own runner.
  const profile = launch.indexOf('.profile');
  const off = launch.indexOf('set +x +v');
  const firstExport = launch.indexOf('export TYCHO_GITHUB_TOKEN=');
  assert.ok(profile > 0 && off > profile, 'profile 之后立刻关掉跟踪');
  assert.ok(firstExport > off, '凭据导出之前就已经关掉了');
});

test('桥接启动失败：真实执行开启 shell 跟踪的 profile，失败日志仍然脱敏', async (t) => {
  const bash = posixBash();
  if (bash === null) return t.skip('没有可用的 bash');
  let bashStartupFailed = false;
  const { code, error, reasons } = await startBridged(t, {
    source: { kind: 'repo', url: 'git@github.com:acme/private-repo.git' },
    access: 'write',
    githubToken: TOKEN,
    launchOnRemote(script, remoteDir) {
      const home = dirname(remoteDir).replace(/\\/g, '/');
      writeFileSync(join(home, '.profile'), [
        'set -xv',
        'git() {',
        '  printf "%s\n" "fatal: simulated clone failure for $TYCHO_GITHUB_TOKEN" "Authorization: Basic $TYCHO_GITHUB_TOKEN" >&2',
        '  return 1',
        '}',
        '',
      ].join('\n'));
      const launchFile = join(home, 'launch.sh');
      writeFileSync(launchFile, `HOME=${shQuote(home)}\n${script}`);
      const runDir = join(remoteDir, 'tasks/t9/runs/r9');
      const execute = () => spawnSync(bash, [launchFile], {
        env: { ...process.env, HOME: home, PATH: [dirname(bash), process.env.PATH ?? ''].join(delimiter) },
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
        timeout: 30_000,
      });
      // Git for Windows can fail initializing MSYS before Bash reads any of the script.
      const didNotStart = (run: ReturnType<typeof execute>) => process.platform === 'win32'
        && run.stderr?.includes('fatal error - add_item')
        && !existsSync(runDir);
      let run = execute();
      if (didNotStart(run)) run = execute();
      assert.ifError(run.error);
      if (didNotStart(run)) {
        bashStartupFailed = true;
        return { code: 1, stdout: run.stdout, stderr: run.stderr };
      }
      assert.equal(run.status, 2, run.stderr.toString());
      assert.match(run.stderr.toString(), /\+ set \+x \+v/);
      assert.equal(run.stderr.includes(TOKEN), false, 'shell 跟踪没有打印出令牌');
      const log = readFileSync(join(runDir, 'repo.log'), 'utf8');
      assert.match(log, /simulated clone failure for \[已隐去的凭据\]/);
      assert.equal(log.includes(TOKEN), false);
      assert.equal(log.includes('Authorization:'), false);
      assert.equal(existsSync(join(runDir, '.git-fetch-askpass.sh')), false);
      return { code: run.status, stdout: run.stdout, stderr: run.stderr };
    },
  });
  if (bashStartupFailed) return t.skip('Git for Windows 的 MSYS 初始化失败，未执行到启动脚本');
  assert.equal(code, 2);
  assert.match(error ?? '', /远端克隆仓库失败/);
  assert.deepEqual(reasons, [error]);
});

test('桥接端建立轮次目录、闸门、写入标记或建立产物目录失败时报告 workspace', async t => {
  const bash = posixBash();
  if (bash === null) return t.skip('没有可用的 bash');
  const cases = [
    ['runs', '轮次目录'], ['rounds', '轮次目录'], ['runs/r9/started', '启动闸门'],
    ['rounds/1', '轮次标记'], ['runs/r9/artifacts', 'artifacts/'],
  ] as const;
  for (const [conflict, expected] of cases) {
    const result = await startBridged(t, {
      source: { kind: 'folder', path: '/tmp' },
      launchOnRemote(script, remoteDir) {
        const path = join(remoteDir, 'tasks/t9', conflict);
        mkdirSync(dirname(path), { recursive: true });
        if (conflict === 'rounds/1') mkdirSync(path);
        else writeFileSync(path, '');
        const run = spawnSync(bash, ['-s'], {
          input: script, windowsHide: true, timeout: 30_000,
          env: { ...process.env, PATH: [dirname(bash), process.env.PATH ?? ''].join(delimiter) },
        });
        assert.ifError(run.error);
        return { code: run.status, stdout: run.stdout, stderr: run.stderr };
      },
    });
    assert.equal(result.code, 2, result.error ?? expected);
    assert.equal(result.phase, 'workspace', result.error ?? expected);
    assert.ok(result.error?.includes(expected), result.error ?? expected);
  }
});

test('parseSshTarget parses valid targets and rejects option injection or bad syntax', () => {
  assert.deepEqual(parseSshTarget('alice@10.0.0.5'), { destination: 'alice@10.0.0.5', display: 'alice@10.0.0.5' });
  assert.deepEqual(parseSshTarget('alice@gpu-01.internal:2222'), {
    destination: 'alice@gpu-01.internal',
    port: 2222,
    display: 'alice@gpu-01.internal:2222',
  });
  assert.deepEqual(parseSshTarget('ssh://bob@node-2:2200'), {
    destination: 'bob@node-2',
    port: 2200,
    display: 'bob@node-2:2200',
  });
  assert.deepEqual(parseSshTarget('alice@[::1]:2222'), {
    destination: 'alice@::1',
    port: 2222,
    display: 'alice@::1:2222',
  });

  // Injection & syntax rejections
  assert.throws(() => parseSshTarget('-oProxyCommand=evil'), /不能以 '-' 开头/);
  assert.throws(() => parseSshTarget('alice@-evil'), /主机名不合法/);
  assert.throws(() => parseSshTarget('alice@host with space'), /格式不对/);
  assert.throws(() => parseSshTarget('alice@host:99999'), /端口范围/);
  assert.throws(() => parseSshTarget('alice@host:abc'), /端口不合法/);
});

test('shQuote safely escapes single quotes and rejects NUL bytes', () => {
  assert.equal(shQuote("hello 'world'"), "'hello '\\''world'\\'''");
  assert.equal(shQuote('/tmp/a b/$HOME'), "'/tmp/a b/$HOME'");
  assert.throws(() => shQuote('bad\0arg'), /NUL/);
});

test('SSH 的真实脚本列出嵌套产物，取回时重新拒绝目录链接', async (t) => {
  const bash = process.platform === 'win32' ? gitTool('bash') : posixBash();
  if (bash === null) return t.skip('没有可用的 bash');
  const root = mkdtempSync(join(tmpdir(), 'tycho-bridge-artifacts-')).replaceAll('\\', '/');
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const relative = 'tasks/t1/runs/r1';
  const box = boxOf(root, relative);
  const backend = createSshBridgeBackend({
    target: parseSshTarget('worker@test'), remoteDir: root,
    transport: { async exec(script) {
      const run = spawnSync(bash, ['-s'], {
        input: script, windowsHide: true, env: { ...process.env, PATH: [dirname(bash), process.env.PATH ?? ''].join(delimiter) },
      });
      assert.ifError(run.error);
      return { code: run.status, stdout: run.stdout, stderr: run.stderr };
    } },
  });
  const dir = join(box.runDir, 'artifacts', '图 片');
  const name = "图 片/figure'1.png";
  mkdirSync(dir, { recursive: true });
  const body = Buffer.from([0, 3, 255]);
  writeFileSync(join(box.runDir, 'artifacts', name), body);
  assert.deepEqual(await backend.artifacts(box), [{ name, sha256: createHash('sha256').update(body).digest('hex'), bytes: body.length }]);
  const read = () => backend.readOutput({ path: `${relative}/artifacts/${name}`, offset: 0, bytes: 128 });
  assert.deepEqual(Buffer.from((await read()).base64, 'base64'), body);
  for (const invalid of ['/report', '../report', 'D:/file', '图 片\\figure.png', 'a/.hidden']) {
    await assert.rejects(backend.readOutput({ path: `${relative}/artifacts/${invalid}`, offset: 0, bytes: 16 }), /路径/);
  }
  mkdirSync(join(dir, ...Array<string>(NODE_ARTIFACT_MAX_DEPTH).fill('d')), { recursive: true });
  await assert.rejects(backend.artifacts(box), /上限/);
  rmSync(dir, { recursive: true });
  const outside = join(root, 'elsewhere');
  mkdirSync(outside);
  writeFileSync(join(outside, "figure'1.png"), 'outside');
  symlinkSync(outside, dir, process.platform === 'win32' ? 'junction' : 'dir');
  await assert.rejects(backend.artifacts(box), /链接/);
  await assert.rejects(read(), /链接/);
  // A bridge owns the checkout, but cannot verify a native Codex home in shared storage.
  const nativeHome = join(box.taskDir, 'codex-home');
  mkdirSync(nativeHome);
  mkdirSync(join(box.taskDir, 'repo'));
  writeFileSync(join(nativeHome, 'state.sqlite'), 'native session');
  await backend.dropTaskCode('tasks/t1');
  assert.equal(existsSync(join(box.taskDir, 'repo')), false);
  assert.equal(readFileSync(join(nativeHome, 'state.sqlite'), 'utf8'), 'native session');
});

test('createSshBridgeBackend runs deterministic SSH scripts for probe, prepare, start, state, artifacts, output, stop, and cleanup', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tycho-ssh-bridge-test-'));
  try {
    const scripts: string[] = [];
    let workerRunning = false;
    let workerExit: number | null = null;
    const remoteFiles = new Map<string, Buffer>();

    const transport: SshTransport = {
      async exec(script: string): Promise<SshExecResult> {
        scripts.push(script);
        // 1. $HOME resolution
        if (script.includes('printf "%s" "$HOME"')) {
          return { code: 0, stdout: Buffer.from('/home/worker'), stderr: Buffer.alloc(0) };
        }
        // 2. Start worker (must precede generic `command -v` probe check since launch checks `command -v setsid`)
        if (script.includes('TYCHO_RUNNER_EOF')) {
          workerRunning = true;
          remoteFiles.set('/home/worker/.tycho-bridge/tasks/t1/runs/r1/stdout.ndjson', Buffer.from('{"type":"hello"}\n'));
          remoteFiles.set('/home/worker/.tycho-bridge/tasks/t1/runs/r1/stderr.log', Buffer.alloc(0));
          return { code: 0, stdout: Buffer.from('STARTED 4242 2026-12-01T12:00:00Z\n'), stderr: Buffer.alloc(0) };
        }
        // 3. Executor probe
        if (script.includes('command -v')) {
          if (script.includes("'claude'")) {
            if (script.includes("'--version'")) return { code: 0, stdout: Buffer.from('2.1.42 (Claude Code)\n'), stderr: Buffer.alloc(0) };
            return { code: 0, stdout: Buffer.from('ok\n'), stderr: Buffer.alloc(0) };
          }
          return { code: 127, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0) };
        }
        // 4. Snapshot upload (onPrepared)
        if (script.includes('snapshot.incoming.$$')) {
          return { code: 0, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0) };
        }
        // 5. Stop worker
        if (script.includes('kill -TERM')) {
          workerRunning = false;
          workerExit = 137;
          return { code: 0, stdout: Buffer.from('0\n'), stderr: Buffer.alloc(0) };
        }
        // 6. State check
        if (script.includes('NOT_STARTED=""')) {
          const alive = workerRunning ? '1' : '0';
          const exit = workerExit === null ? '' : String(workerExit);
          const left = workerExit === null ? '' : 'none';
          return { code: 0, stdout: Buffer.from(`1\t${alive}\t${exit}\t${left}\t\n`), stderr: Buffer.alloc(0) };
        }
        // 7. aliveRuns listing
        if (script.includes('for TDIR in "$TASKS"/*')) {
          const alive = workerRunning ? '1' : '0';
          return { code: 0, stdout: Buffer.from(`t1\tr1\t${alive}\n`), stderr: Buffer.alloc(0) };
        }
        // 8. readRemoteRange
        if (script.includes('dd if="$F"')) {
          const match = /F='([^']+)'/.exec(script);
          const path = match?.[1] ?? '';
          const buf = remoteFiles.get(path);
          if (!buf) return { code: 0, stdout: Buffer.from('MISSING\n'), stderr: Buffer.alloc(0) };
          const skip = Number(/skip=(\d+)/.exec(script)?.[1] ?? 0);
          const count = Number(/count=(\d+)/.exec(script)?.[1] ?? 0);
          const slice = buf.subarray(skip, skip + count);
          const payload = slice.length > 0 ? `${slice.toString('base64')}\n` : '';
          return { code: 0, stdout: Buffer.from(`OK ${buf.length} 1700000000\n${payload}`), stderr: Buffer.alloc(0) };
        }
        // 9. Artifacts listing
        if (script.includes('sha256sum')) {
          return { code: 0, stdout: Buffer.from(['初始化核对单.md', 'a'.repeat(64), '128', ''].join('\0')), stderr: Buffer.alloc(0) };
        }
        // 10. Drop run / drop task code
        return { code: 0, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0) };
      },
    };

    const backend = createSshBridgeBackend({
      target: parseSshTarget('worker@gpu-01'),
      remoteDir: '~/.tycho-bridge',
      transport,
      tailIntervalMs: 25,
    });

    // Probe detects claude installed and others absent
    const report = await backend.probe();
    const claude = report.executors.find((e) => e.executor === 'claude');
    assert.ok(claude?.installed, 'claude should be detected as installed via remote probe');
    const codex = report.executors.find((e) => e.executor === 'codex');
    assert.equal(codex?.installed, false, 'exit 127 should mark codex as uninstalled');

    // Prepare snapshot locally then transfer over SSH
    const box = boxOf(dir, 'tasks/t1/runs/r1');
    mkdirSync(join(box.runDir, 'snapshot'), { recursive: true });
    writeFileSync(join(box.runDir, 'snapshot', 'brief.md'), '# hello\n', 'utf8');
    writeFileSync(join(box.runDir, 'snapshot', 'source.json'), JSON.stringify({ kind: 'repo', url: 'https://example.com/repo.git', binding_key: 's1-abcd1234' }), 'utf8');
    await backend.onPrepared!(box, [{ path: 'brief.md', sha256: 'abc', bytes: 8 }]);
    assert.ok(scripts.some((s) => s.includes('base64 -d') && s.includes("'brief.md'")), 'onPrepared streams base64 snapshot files');

    // Start detached worker with capture streaming
    const fedStdout: Buffer[] = [];
    let captureFinishedExit: number | null | undefined;
    const startResult = await backend.start({
      box,
      command: {
        id: 'cmd-1',
        kind: 'start',
        run_dir: 'tasks/t1/runs/r1',
        task_id: 't1',
        run_id: 'r1',
        round: 1,
        argv: ['claude', '-p', MATERIALS_PLACEHOLDER, '--out', ARTIFACTS_PLACEHOLDER],
        env: { CUSTOM_FLAG: '1' },
        credential: null,
      },
      credential: undefined,
      materials: null,
      githubToken: undefined,
      knowledgeToken: undefined,
      hostOrigin: 'https://host.example.com',
      openCapture: async () => ({
        feed(stream, bytes) {
          if (stream === 'stdout') fedStdout.push(Buffer.from(bytes));
        },
        async finish(exit) {
          captureFinishedExit = exit;
          return undefined as never;
        },
      }),
    });
    assert.equal(startResult.code, 0);
    assert.equal(startResult.confirmed, true);
    assert.equal(startResult.pid, 4242);

    // Launch script must pass CWD via TYCHO_BRIDGE_CWD env var (no sed quoting hazard) and substitute remote placeholders
    const launchScript = scripts.find((s) => s.includes('TYCHO_RUNNER_EOF'))!;
    assert.ok(launchScript.includes('export TYCHO_BRIDGE_CWD="$CWD"'));
    assert.ok(!launchScript.includes('__CWD_PLACEHOLDER__'));

    // Alive runs while running
    const alive1 = await backend.aliveRuns();
    assert.deepEqual(alive1, [{ task_id: 't1', run_id: 'r1', alive: true }]);

    // Read output directly
    const range = await backend.readOutput({ path: 'tasks/t1/runs/r1/stdout.ndjson', offset: 0, bytes: 1024 });
    assert.equal(Buffer.from(range.base64, 'base64').toString('utf8'), '{"type":"hello"}\n');

    // List artifacts
    const arts = await backend.artifacts(box);
    assert.deepEqual(arts, [{ name: '初始化核对单.md', sha256: 'a'.repeat(64), bytes: 128 }]);

    // Simulate worker finishing normally -> state() drains and seals capture synchronously before returning
    workerRunning = false;
    workerExit = 0;
    const state = await backend.state(box);
    assert.equal(state.exit, 0);
    assert.equal(state.pid_alive, false);
    assert.equal(captureFinishedExit, 0);
    assert.equal(Buffer.concat(fedStdout).toString('utf8'), '{"type":"hello"}\n');

    // Alive runs now reports settled
    const alive2 = await backend.aliveRuns();
    assert.deepEqual(alive2, [{ task_id: 't1', run_id: 'r1', alive: false }]);

    // Stop & cleanup commands
    const stopRes = await backend.stop(box);
    assert.equal(stopRes.alive, false);
    await backend.dropRun(box);
    await backend.dropTaskCode('tasks/t1');
    await backend.close?.();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// The host's GitHub token on a bridged round (docs/design/code-sources.md §2): the same keyless
// HTTPS transport a round that fetches here uses, through a one-time helper written on the remote
// machine, with the machine's own credential helpers cleared for the fetch and git's debug switches
// taken out — and, on a read-only round, gone again before the Worker is started.
const FETCH_ASKPASS = `${REMOTE_RUN_DIR}/.git-fetch-askpass.sh`;
const WORKER_ASKPASS = `${REMOTE_RUN_DIR}/git-askpass.sh`;
// What a shell script needs quoted to be read back as a literal path in a regular expression.
const re = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

test('桥接可写轮：托管 Token 走无密钥 HTTPS + 远端一次性 askpass，机器凭据助手清空，Worker 照旧拿到凭据', async (t) => {
  const { code, launch, runner } = await startBridged(t, {
    source: { kind: 'repo', url: 'git@github.com:acme/private-repo.git', binding_key: 's-gh' },
    access: 'write',
    githubToken: TOKEN,
  });
  assert.equal(code, 0);

  // The clone goes to the keyless HTTPS address, through the helper, with the machine's own
  // credential helpers emptied and the interactive question put back to its default for this one
  // command (a machine configured `credential.interactive=never` would otherwise skip the askpass).
  assert.match(launch, /git -c credential\.helper= -c credential\.interactive=auto -c protocol\.ssh\.allow=never clone --quiet 'https:\/\/github\.com\/acme\/private-repo\.git' "\$CWD"/);
  assert.equal(launch.includes("'git@github.com:acme/private-repo.git'"), false, '不再用 SSH 地址取');
  assert.equal(launch.includes('--no-checkout'), false, '可写轮照旧由克隆签出');
  // The fetch's helper is written on the remote machine, holds no secret, and this script's own
  // EXIT trap takes it away whether the fetch worked or not.
  assert.match(launch, new RegExp(`chmod 700 '${re(FETCH_ASKPASS)}'`));
  assert.ok(launch.includes(`trap ${shQuote(`rm -f -- ${shQuote(FETCH_ASKPASS)}`)} EXIT`));
  assert.match(launch, new RegExp(`export GIT_ASKPASS='${re(FETCH_ASKPASS)}' TYCHO_GITHUB_TOKEN='${TOKEN}'`));
  assert.match(launch, /unset GIT_TRACE GIT_TRACE_PACKET GIT_TRACE_CURL GIT_TRACE2\b/);
  assert.match(launch, /export GIT_TRACE_REDACT=1/);
  const askpass = remoteAskpassScriptOf(launch);
  assert.match(askpass, /TYCHO_GITHUB_TOKEN/);
  assert.equal(askpass.includes(TOKEN), false, 'askpass 文件里没有令牌');
  assert.equal(launch.includes(`x-access-token:${TOKEN}`), false);

  // The Worker is given the token through the launch script's environment (its stdin, never a file)
  // and answers its own pushes with a helper of its own, which the runner writes and removes again.
  for (const key of GITHUB_KEYS) {
    assert.match(launch, new RegExp(`export ${key}=`), `${key} 照旧给桥接的 Worker`);
  }
  assert.match(runner, new RegExp(`base64 -d > '${re(WORKER_ASKPASS)}'`));
  assert.ok(runner.includes(`trap ${shQuote(`rm -f -- ${shQuote(WORKER_ASKPASS)}`)} EXIT`));
  assert.match(runner, new RegExp(`export GIT_ASKPASS='${re(WORKER_ASKPASS)}'`));

  // What the runner is written with holds no credential at all: it is a file of that machine, and
  // the host's environment reaches it only through the launch script's own.
  assert.equal(runner.includes(TOKEN), false, 'runner 脚本里没有令牌');
  assert.equal(/export (GH_TOKEN|GITHUB_TOKEN|TYCHO_GITHUB_TOKEN)=/.test(runner), false, 'runner 脚本里没有凭据导出');
});

test('桥接只读轮：联网只取代码，签出与 Worker 都拿不到那四个键，askpass 在起 Worker 前销毁', async (t) => {
  const head = 'a'.repeat(40);
  const { code, launch, runner } = await startBridged(t, {
    source: { kind: 'repo', url: 'git@github.com:acme/private-repo.git', binding_key: 's-gh', commit: head },
    access: 'read',
    githubToken: TOKEN,
  });
  assert.equal(code, 0);

  // The network fetches without checking anything out: the commit is signed out afterwards, by a
  // local command with none of that credential in its environment.
  assert.match(launch, /git -c credential\.helper= -c credential\.interactive=auto -c protocol\.ssh\.allow=never clone --quiet --no-checkout 'https:\/\/github\.com\/acme\/private-repo\.git' "\$CWD"/);
  assert.match(launch, /unset GIT_ASKPASS TYCHO_GITHUB_TOKEN/);
  assert.match(launch, new RegExp(`checkout --quiet --detach '${head}'`));
  assert.match(launch, /remote remove origin/);
  assert.ok(launch.indexOf('unset GIT_ASKPASS') < launch.indexOf('checkout --quiet --detach'), '签出之前先摘掉凭据环境');
  // The fetch's helper is destroyed here and now — the Worker is started before this script exits,
  // so its EXIT trap would be too late for that — and the trap is there for every other way out.
  assert.match(launch, new RegExp(`rm -f '${re(FETCH_ASKPASS)}'`));
  assert.ok(launch.includes(`trap ${shQuote(`rm -f -- ${shQuote(FETCH_ASKPASS)}`)} EXIT`));
  assert.ok(launch.indexOf(`rm -f '${FETCH_ASKPASS}'`) < launch.indexOf('TYCHO_RUNNER_EOF'), 'askpass 在起 Worker 之前就销毁');

  // No helper for the Worker, no credential exported for it, and the runner strips what the
  // machine's own profile or the host's panel may have spelled.
  assert.equal(runner.includes('git-askpass'), false, '只读轮不给 Worker 写 askpass');
  assert.equal(/export (GH_TOKEN|GITHUB_TOKEN)=/.test(launch), false, '只读轮不导出那四个名字');
  assert.match(runner, /gh_token\|github_token\|tycho_github_token\|git_askpass/);
  assert.equal(runner.includes(TOKEN), false, 'runner 脚本里没有令牌');
});

test('桥接：主机的 command.env 不进克隆阶段，Worker 阶段才注入（无令牌与非 GitHub 来源都一样）', async (t) => {
  // What a host may put in the Worker's environment, and what must not reach the fetch: a git
  // command of the Worker's own, or a git configuration file of its own, would be the fetch's if it
  // were exported before the clone — and the fetch is this program's, with its own transport.
  const panel = { GIT_SSH_COMMAND: 'ssh -i /nowhere', GIT_CONFIG_GLOBAL: '/nowhere/gitconfig' };
  const rounds: [string, Parameters<typeof startBridged>[1]][] = [
    ['没有令牌', { source: { kind: 'repo', url: 'git@github.com:acme/private-repo.git', binding_key: 's-gh' }, access: 'write', panel }],
    ['非 GitHub 来源、有令牌', { source: { kind: 'repo', url: 'https://gitlab.example.com/acme/other.git', binding_key: 's-other' }, access: 'read', githubToken: TOKEN, panel }],
    ['GitHub 来源、有令牌', { source: { kind: 'repo', url: 'git@github.com:acme/private-repo.git', binding_key: 's-gh' }, access: 'read', githubToken: TOKEN, panel }],
  ];
  for (const [label, options] of rounds) {
    const { code, launch } = await startBridged(t, options);
    assert.equal(code, 0, label);
    const cloned = launch.indexOf('clone --quiet');
    assert.ok(cloned > 0, `${label}：这一轮确实要取代码`);
    for (const name of Object.keys(panel)) {
      const exported = launch.indexOf(`export ${name}=`);
      assert.ok(exported > 0, `${label}：${name} 要给 Worker`);
      assert.ok(exported > cloned, `${label}：${name} 要在克隆完成之后才导出`);
      assert.equal(launch.slice(0, cloned).includes(name), false, `${label}：克隆之前看不到 ${name}`);
    }
  }
});

test('桥接没有托管 Token 时：照来源地址取，不写 askpass，也不清机器的凭据助手', async (t) => {
  const { code, launch, runner } = await startBridged(t, {
    source: { kind: 'repo', url: 'git@github.com:acme/private-repo.git', binding_key: 's-gh' },
    access: 'write',
  });
  assert.equal(code, 0);
  assert.match(launch, /git clone --quiet 'git@github\.com:acme\/private-repo\.git' "\$CWD"/);
  assert.equal(launch.includes('git-askpass'), false, '没有令牌就没有 askpass');
  assert.equal(launch.includes('credential.helper='), false, '没有令牌就不动机器自己配置');
  for (const key of GITHUB_KEYS) {
    assert.equal(new RegExp(`export ${key}=`).test(launch), false, `${key} 不给`);
  }
  assert.equal(runner.includes('git-askpass'), false);
});

test('桥接：不是 github.com 本身（换个主机名或端口）的地址，有令牌也照原样取', async (t) => {
  for (const url of ['https://www.github.com/acme/private-repo.git', 'https://github.com:8443/acme/private-repo.git']) {
    const { code, launch } = await startBridged(t, {
      source: { kind: 'repo', url, binding_key: 's-odd' },
      access: 'read',
      githubToken: TOKEN,
    });
    assert.equal(code, 0, url);
    assert.ok(launch.includes(`'${url}'`), `${url} 用来源自己的地址`);
    assert.equal(launch.includes('git-askpass'), false, `${url} 不写 askpass`);
    assert.equal(launch.includes('credential.helper='), false, `${url} 不动凭据助手`);
  }
});

// The Worker's environment as the round really gives it to it: the runner the launch script wrote is
// run with this machine's bash (the launch script starts it with `bash`, and the script is one),
// against a directory of this test's own (so the paths in it are the ones a remote machine would
// have, under a root that exists here), and the Worker is `env`. What a machine's profile and the
// host's panel put in the environment beforehand is what the strip has to take out — `panel` is the
// host's `command.env`, which the launch script exports before the Worker is started — and `facts`
// is the record the runner leaves about the code, if it wrote one.
async function runBridgedWorker(
  t: TestContext,
  options: {
    access: 'read' | 'write';
    githubToken?: string;
    source?: Record<string, unknown>;
    panel?: Record<string, string>;
    // Configuration of the repository the round works on, the way a machine's own repository has
    // its own: the round-end read runs with `git -C` of that repository.
    repoConfig?: Record<string, string>;
    machineEnv?: Record<string, string>;
  },
): Promise<{ worker: Record<string, string>; facts: string; runDir: string } | null> {
  const shell = posixBash();
  if (shell === null) return null;
  const root = mkdtempSync(join(tmpdir(), 'tycho-bridge-run-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const remoteDir = join(root, 'remote').replace(/\\/g, '/');
  const remoteRunDir = `${remoteDir}/tasks/t9/runs/r9`;
  mkdirSync(remoteRunDir, { recursive: true });
  const scripts: string[] = [];
  const transport: SshTransport = {
    async exec(script: string): Promise<SshExecResult> {
      scripts.push(script);
      if (script.includes('printf "%s" "$HOME"')) return { code: 0, stdout: Buffer.from('/home/worker'), stderr: Buffer.alloc(0) };
      if (script.includes('TYCHO_RUNNER_EOF')) return { code: 0, stdout: Buffer.from('STARTED 4242 2026-12-01T12:00:00Z\n'), stderr: Buffer.alloc(0) };
      return { code: 0, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0) };
    },
  };
  const backend = createSshBridgeBackend({ target: parseSshTarget('worker@gpu-01'), remoteDir, transport, tailIntervalMs: 25 });
  const box = boxOf(root, 'tasks/t9/runs/r9');
  mkdirSync(join(box.runDir, 'snapshot'), { recursive: true });
  writeFileSync(join(box.runDir, 'snapshot', 'brief.md'), '# 做点事\n');
  writeFileSync(join(box.runDir, 'snapshot', 'source.json'), `${JSON.stringify(options.source ?? { kind: 'repo', url: 'git@github.com:acme/private-repo.git', binding_key: 's-gh' })}\n`);
  writeFileSync(join(box.runDir, 'snapshot', 'task-kind.json'), `${JSON.stringify({ review: options.access === 'read' })}\n`);
  await backend.start({
    box,
    command: { id: 'cmd-1', kind: 'start', run_dir: 'tasks/t9/runs/r9', task_id: 't9', run_id: 'r9', round: 1, argv: ['env'], env: options.panel ?? {}, credential: null },
    credential: undefined,
    materials: null,
    githubToken: options.githubToken,
    knowledgeToken: undefined,
    hostOrigin: 'https://host.example.com',
    openCapture: async () => undefined,
  });
  const launch = scripts.filter((script) => script.includes('TYCHO_RUNNER_EOF')).pop() ?? '';
  // The code the round works on, and the environment the launch script would have handed the runner:
  // the host's panel (its `command.env`, exported after the clone), what the machine's profile set,
  // and the four names in spellings of their own.
  const cwd = join(root, 'code');
  mkdirSync(cwd, { recursive: true });
  for (const gitArgs of [['init', '-q', '.'], ['symbolic-ref', 'HEAD', 'refs/heads/main'], ['-c', 'user.email=w@e.test', '-c', 'user.name=w', 'commit', '-q', '--allow-empty', '-m', 'one']]) {
    assert.equal(spawnSync('git', ['-C', cwd, ...gitArgs], { stdio: 'ignore', windowsHide: true, timeout: 60_000 }).status, 0, `git ${gitArgs.join(' ')}`);
  }
  for (const [key, value] of Object.entries(options.repoConfig ?? {})) {
    assert.equal(spawnSync('git', ['-C', cwd, 'config', key, value], { stdio: 'ignore', windowsHide: true, timeout: 60_000 }).status, 0, `git config ${key}`);
  }
  const runnerPath = join(root, 'runner.sh');
  writeFileSync(runnerPath, runnerScriptOf(launch));
  // Shell scripts here need the shell's own directory on PATH for `env`, `base64`, `head` and the
  // rest — git's bundle of them lives beside the shell it ships.
  const path = [dirname(shell), process.env.PATH ?? ''].join(delimiter);
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    PATH: path,
    TYCHO_BRIDGE_CWD: cwd,
    ...(options.machineEnv ?? {}),
    ...(options.panel ?? {}),
    // What the launch script would have exported for the Worker, and what the machine's profile
    // and the host's panel put there first.
    GH_TOKEN: 'profile-gh',
    Gh_Token: 'profile-mixed-gh',
    GITHUB_TOKEN: 'panel-github',
    Tycho_GitHub_Token: 'panel-mixed-tycho',
    // The round's own credential, when it has one: what the launch script exports for the Worker,
    // which is also what the round-end read is given.
    ...(options.githubToken === undefined || options.githubToken === ''
      ? {}
      : { TYCHO_GITHUB_TOKEN: options.githubToken, GIT_ASKPASS: `${remoteRunDir}/${WORKER_ASKPASS}` }),
  };
  // Use only the proxy configured by the test.
  for (const name of PROXY_ENV) delete env[name];
  // Run without blocking: a test that serves the round's read from this process has to be able to
  // answer it while the runner is up.
  const run = await new Promise<{ status: number | null }>((resolve) => {
    const child = spawn(shell, [runnerPath], { stdio: 'ignore', windowsHide: true, env });
    const stop = setTimeout(() => child.kill(), 120_000);
    child.once('exit', (code) => {
      clearTimeout(stop);
      resolve({ status: code });
    });
    child.once('error', () => {
      clearTimeout(stop);
      resolve({ status: null });
    });
  });
  // A shell that died on its way in never ran the script at all (the exit code is Windows'
  // access violation, which no shell script produces by itself — the same MSYS fork failure this
  // machine's other tests meet under load). Nothing was measured, and this test measures: say so
  // rather than call it a failure of the runner.
  if (run.status === 3221225477 && !existsSync(join(remoteRunDir, 'stdout.ndjson'))) return null;
  assert.equal(run.status, 0, 'the runner ran to its end');
  const worker: Record<string, string> = {};
  for (const line of readFileSync(join(remoteRunDir, 'stdout.ndjson'), 'utf8').split(/\r?\n/)) {
    const at = line.indexOf('=');
    if (at > 0) worker[line.slice(0, at)] = line.slice(at + 1);
  }
  const factsPath = join(remoteRunDir, 'source-head');
  return { worker, facts: existsSync(factsPath) ? readFileSync(factsPath, 'utf8') : '', runDir: remoteRunDir };
}

// The worker the tests below measured, or nothing when this machine's shell could not start one.
const measured = async (
  t: TestContext,
  options: Parameters<typeof runBridgedWorker>[1],
): Promise<{ worker: Record<string, string>; facts: string; runDir: string } | null> => {
  const run = await runBridgedWorker(t, options);
  if (run === null) t.skip('这台机器的 bash 没能起来跑这一轮（MSYS fork 失败，0xC0000005）：这次没有测到');
  return run;
};

test('桥接只读轮：真正跑起来的 Worker 环境里四个名字（任何写法）都没有，profile 与主机面板都注入过', async (t) => {
  const run = await measured(t, { access: 'read', githubToken: TOKEN });
  if (run === null) return;
  const { worker, facts } = run;
  const names = new Set(['gh_token', 'github_token', 'tycho_github_token', 'git_askpass']);
  const left = Object.keys(worker).filter((name) => names.has(name.toLowerCase()));
  assert.deepEqual(left, [], `只读 Worker 的最终环境里不该有其中任何一个：${JSON.stringify(left)}`);
  // A read-only round asks nobody: its record says where the code stood and nothing about a remote.
  assert.match(facts, /^kind\trepo$/m);
  assert.match(facts, /^start\t[0-9a-f]{40}$/m);
  assert.match(facts, /^head\t[0-9a-f]{40}$/m);
  assert.match(facts, /^remote_head\t$/m);
});

test('桥接可写轮：真正跑起来的 Worker 拿到四个名字，它自己的 askpass 用完即删，记录里报了远端分支头', async (t) => {
  const served = await serveGitTls(t, { user: 'x-access-token', token: TOKEN });
  if (served === null) return t.skip('没有可用的 openssl');
  const run = await measured(t, {
    access: 'write',
    githubToken: TOKEN,
    repoConfig: {
      'http.proxy': served.proxy,
      'http.sslVerify': 'false',
      'credential.interactive': 'never',
    },
    panel: {
      GIT_TRACE: '1',
      GIT_CURL_VERBOSE: '1',
      GIT_SSH_COMMAND: 'ssh -i /nowhere',
      GIT_CONFIG_COUNT: '1',
      GIT_CONFIG_KEY_0: 'http.proxy',
      GIT_CONFIG_VALUE_0: 'http://127.0.0.1:1',
    },
  });
  if (run === null) return;
  const { worker, facts, runDir } = run;
  assert.equal(worker.GH_TOKEN, 'profile-gh', '可写轮照旧继承，不剥');
  assert.equal(worker.TYCHO_GITHUB_TOKEN, TOKEN);
  const askpass = worker.GIT_ASKPASS ?? '';
  assert.ok(askpass.endsWith('/git-askpass.sh'), `Worker 的 GIT_ASKPASS 指向这一轮的 helper：${askpass}`);
  // The helper is the runner's own, and the runner's EXIT trap took it away when the Worker ended.
  assert.equal(existsSync(askpass), false, 'helper 用完即删');
  assert.ok(served.authed() > 0, '轮末核对实际完成了 HTTPS 认证');
  assert.match(facts, /^kind\trepo$/m);
  assert.match(facts, /^start\t[0-9a-f]{40}$/m);
  assert.match(facts, /^head\t[0-9a-f]{40}$/m);
  assert.match(facts, /^branch\tmain$/m);
  assert.equal(readRemoteSourceHead(facts)?.remote_head, served.head);
  assert.match(facts, /^problem\t$/m);
  assert.equal(readFileSync(join(runDir, 'exit'), 'utf8').trim(), '0');
});

// The remote read at the end of a bridged round runs in a sub-environment of its own: by then the
// Worker's environment has been exported, and its git switches are not this program's transport.
// The round's code is a repository bundle here (so the read really happens), and the Worker's own
// environment points that address somewhere else: if it reached the read, the read would ask the
// wrong place and the record would say it could not be read.
test('桥接轮末的 ls-remote 在自己的干净环境里跑：Worker 的 git 环境不参与', async (t) => {
  const t9 = mkdtempSync(join(tmpdir(), 'tycho-bridge-bundle-'));
  t.after(() => rmSync(t9, { recursive: true, force: true }));
  const upstream = scratchRepo(t);
  const head = upstream.commit('second.txt', '远端分支头');
  // A bundle that carries the branch itself, so that the read has something to answer with.
  const bundle = join(t9, 'source.bundle');
  assert.equal(git(['bundle', 'create', bundle, 'refs/heads/main'], upstream.dir).code, 0);
  const run = await measured(t, {
    access: 'write',
    githubToken: TOKEN,
    source: { kind: 'repo', url: bundle, binding_key: 's-bundle' },
    panel: {
      // None of these may reach the read: the first is debug output (headers go to the log), the
      // second is a transport of the Worker's own, and the third would send the address it names
      // somewhere else entirely — which is what makes this test say something.
      GIT_TRACE: '1',
      GIT_CURL_VERBOSE: '1',
      GIT_SSH_COMMAND: 'ssh -i /nowhere',
      GIT_CONFIG_COUNT: '1',
      GIT_CONFIG_KEY_0: 'url./nowhere/at/all.insteadOf',
      GIT_CONFIG_VALUE_0: bundle,
    },
  });
  if (run === null) return;
  const { facts } = run;
  // The read worked, and it read the head of the branch the round stands on: nothing of the
  // Worker's environment had a say in where it asked.
  assert.match(facts, /^branch\tmain$/m);
  assert.match(facts, /^remote_head\t[0-9a-f]{40}$/m);
  assert.match(facts, /^problem\t$/m);
  assert.equal(facts.split('\n').find((line) => line.startsWith('remote_head\t'))?.slice('remote_head\t'.length), head, '读到的是这个仓库那条分支的头');
});

// With no managed token for this round, the read is the machine's own: the address the owner gave
// it, and whatever authentication that machine has for it — the credential helper of the repository
// itself here, which the read must not clear away.
test('桥接没有托管令牌：轮末读保持机器原有的认证路径，凭据助手照旧被问到', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'tycho-bridge-machine-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const used = join(dir, 'helper-was-asked');
  const served = await serveGitHttp(t, { user: 'x-access-token', token: TOKEN });
  // The machine's own helper is selected by its login environment.
  const helper = `!f() { printf 'username=x-access-token\\npassword=${TOKEN}\\n'; printf 'used\\n' >> ${shQuote(used.replace(/\\/g, '/'))}; }; f`;
  const config = join(dir, 'machine.gitconfig');
  assert.equal(git(['config', '--file', config, 'credential.helper', helper]).code, 0);
  const run = await measured(t, {
    access: 'write',
    source: { kind: 'repo', url: served.url, binding_key: 's-machine' },
    machineEnv: { GIT_CONFIG_GLOBAL: config },
  });
  if (run === null) return;
  const { facts } = run;
  assert.equal(existsSync(used), true, '机器的凭据助手被叫到了（它没被清掉）');
  assert.ok(served.authed() > 0, '这次读确实过了一次需要认证的服务');
  assert.match(facts, /^problem\t$/m);
  const remote = facts.split('\n').find((line) => line.startsWith('remote_head\t'))?.slice('remote_head\t'.length) ?? '';
  assert.equal(remote, served.head, '读到的就是这个仓库那条分支的头');
});

// The record a remote machine writes, read back into the shape the rest of the program uses.
test('桥接的 source_head 记录：按 NodeSourceHead 读回，坏值不当成提交，理由从 base64 回来', () => {
  const problem = Buffer.from('没能问远端（见 repo.log）', 'utf8').toString('base64');
  const head = 'a'.repeat(40);
  const start = 'b'.repeat(40);
  assert.deepEqual(readRemoteSourceHead(`kind\trepo\nstart\t${start}\nhead\t${head}\nbranch\tmain\nremote_head\t${head}\nproblem\t\n`), {
    kind: 'repo', head, start, branch: 'main', remote_head: head,
  });
  // Not a commit is not a commit (and one that is there and wrong is null, the shape the record
  // written on this machine has), and the reason comes back as the words it was.
  assert.deepEqual(readRemoteSourceHead(`kind\trepo\nstart\t\nhead\tnot-a-commit\nbranch\t\nremote_head\tx\nproblem\t${problem}\n`), {
    kind: 'repo', head: null, start: null, remote_head: null, problem: '没能问远端（见 repo.log）',
  });
  // Nothing that says what kind of source it was is not a record at all.
  assert.equal(readRemoteSourceHead('head\t' + head + '\n'), null);
});
