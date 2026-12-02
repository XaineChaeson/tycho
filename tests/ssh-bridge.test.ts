import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { TestContext } from 'node:test';
import { createSshBridgeBackend, parseSshTarget, shQuote, type SshExecResult, type SshTransport } from '../node/ssh-bridge.ts';
import { boxOf } from '../node/runbox.ts';
import { ARTIFACTS_PLACEHOLDER, MATERIALS_PLACEHOLDER } from '../shared/node-protocol.ts';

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
function bridgeRig(t: TestContext) {
  const scripts: string[] = [];
  const transport: SshTransport = {
    async exec(script: string): Promise<SshExecResult> {
      scripts.push(script);
      if (script.includes('printf "%s" "$HOME"')) {
        return { code: 0, stdout: Buffer.from('/home/worker'), stderr: Buffer.alloc(0) };
      }
      if (script.includes('TYCHO_RUNNER_EOF')) {
        return { code: 0, stdout: Buffer.from('STARTED 4242 2026-12-01T12:00:00Z\n'), stderr: Buffer.alloc(0) };
      }
      return { code: 0, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0) };
    },
  };
  const backend = createSshBridgeBackend({
    target: parseSshTarget('worker@gpu-01'),
    remoteDir: '~/.tycho-bridge',
    transport,
    tailIntervalMs: 25,
  });
  const dataDir = mkdtempSync(join(tmpdir(), 'tycho-bridge-gh-'));
  t.after(() => rmSync(dataDir, { recursive: true, force: true }));
  return {
    backend,
    dataDir,
    launch: (): string => scripts.filter((script) => script.includes('TYCHO_RUNNER_EOF')).pop() ?? '',
  };
}

// One bridged round of a repository source, as the client hands it over: the snapshot on this
// machine, the command the host sent, and the token it delivered (if any).
async function startBridged(
  t: TestContext,
  options: { source: Record<string, unknown>; access?: 'read' | 'write'; githubToken?: string },
): Promise<{ code: number; launch: string; runner: string }> {
  const rig = bridgeRig(t);
  const box = boxOf(rig.dataDir, 'tasks/t9/runs/r9');
  mkdirSync(join(box.runDir, 'snapshot'), { recursive: true });
  writeFileSync(join(box.runDir, 'snapshot', 'brief.md'), '# 做点事\n');
  writeFileSync(join(box.runDir, 'snapshot', 'source.json'), `${JSON.stringify(options.source)}\n`);
  if (options.access !== undefined) {
    writeFileSync(join(box.runDir, 'snapshot', 'access.json'), `${JSON.stringify({ permission: options.access })}\n`);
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
      env: {},
      credential: null,
    },
    credential: undefined,
    materials: null,
    githubToken: options.githubToken,
    knowledgeToken: undefined,
    hostOrigin: 'https://host.example.com',
    openCapture: async () => undefined,
  });
  const launch = rig.launch();
  return { code: result.code, launch, runner: runnerScriptOf(launch) };
}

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
          return { code: 0, stdout: Buffer.from('report.md\tabcdef123456\t128\n'), stderr: Buffer.alloc(0) };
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
    assert.deepEqual(arts, [{ name: 'report.md', sha256: 'abcdef123456', bytes: 128 }]);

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
test('桥接可写轮：托管 Token 走无密钥 HTTPS + 远端一次性 askpass，机器凭据助手清空，Worker 照旧拿到凭据', async (t) => {
  const { code, launch, runner } = await startBridged(t, {
    source: { kind: 'repo', url: 'git@github.com:acme/private-repo.git', binding_key: 's-gh' },
    access: 'write',
    githubToken: TOKEN,
  });
  assert.equal(code, 0);

  // The clone goes to the keyless HTTPS address, through the helper, with the machine's own
  // credential helpers emptied for this one command.
  assert.match(launch, /git -c credential\.helper= clone --quiet 'https:\/\/github\.com\/acme\/private-repo\.git' "\$CWD"/);
  assert.equal(launch.includes("'git@github.com:acme/private-repo.git'"), false, '不再用 SSH 地址取');
  assert.equal(launch.includes('--no-checkout'), false, '可写轮照旧由克隆签出');
  // The helper is written on the remote machine and holds no secret of its own; the token is in
  // the environment export beside it, and git is told to redact what it may still say.
  assert.match(launch, new RegExp(`chmod 700 '${REMOTE_RUN_DIR}/git-askpass.sh'`));
  assert.match(launch, new RegExp(`export GIT_ASKPASS='${REMOTE_RUN_DIR}/git-askpass.sh' TYCHO_GITHUB_TOKEN='${TOKEN}'`));
  assert.match(launch, /unset GIT_TRACE GIT_TRACE_PACKET GIT_TRACE_CURL GIT_TRACE2\b/);
  assert.match(launch, /export GIT_TRACE_REDACT=1/);
  const askpass = remoteAskpassScriptOf(launch);
  assert.match(askpass, /TYCHO_GITHUB_TOKEN/);
  assert.equal(askpass.includes(TOKEN), false, 'askpass 文件里没有令牌');
  // The address is never spelled with the token in it, and the helper is not taken away from a
  // round that may push with it.
  assert.equal(launch.includes(`x-access-token:${TOKEN}`), false);
  assert.equal(/rm -f [^\n]*git-askpass/.test(launch), false);

  // The Worker keeps what a writable round always had, plus the helper its own `git push` needs
  // now that the origin is the HTTPS address.
  for (const key of GITHUB_KEYS) {
    assert.match(runner, new RegExp(`export ${key}=`), `${key} 照旧给桥接的 Worker`);
  }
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
  assert.match(launch, /git -c credential\.helper= clone --quiet --no-checkout 'https:\/\/github\.com\/acme\/private-repo\.git' "\$CWD"/);
  assert.match(launch, /unset GIT_ASKPASS TYCHO_GITHUB_TOKEN/);
  assert.match(launch, new RegExp(`checkout --quiet --detach '${head}'`));
  assert.match(launch, /remote remove origin/);
  assert.ok(launch.indexOf('unset GIT_ASKPASS') < launch.indexOf('checkout --quiet --detach'), '签出之前先摘掉凭据环境');
  // The helper is destroyed before the Worker process is started.
  assert.match(launch, new RegExp(`rm -f '${REMOTE_RUN_DIR}/git-askpass.sh'`));
  assert.ok(launch.indexOf('rm -f ') < launch.indexOf('TYCHO_RUNNER_EOF'), 'askpass 在起 Worker 之前就销毁');

  // And none of the four names is exported to it.
  for (const key of GITHUB_KEYS) {
    assert.equal(new RegExp(`export ${key}=`).test(runner), false, `${key} 不进只读的桥接 Worker`);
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
  assert.equal(launch.includes('credential.helper='), false, '没有令牌就不动机器自己的配置');
  for (const key of GITHUB_KEYS) {
    assert.equal(new RegExp(`export ${key}=`).test(runner), false, `${key} 不给`);
  }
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

