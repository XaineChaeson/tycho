import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createSshBridgeBackend, parseSshTarget, shQuote, type SshExecResult, type SshTransport } from '../node/ssh-bridge.ts';
import { boxOf } from '../node/runbox.ts';
import { ARTIFACTS_PLACEHOLDER, MATERIALS_PLACEHOLDER } from '../shared/node-protocol.ts';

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
