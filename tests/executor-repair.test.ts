// Covers PE32+ CUI console validation, Windows positive executorRepairable assertions
// (fixing #228 worker-recovery.test.ts:42's unreachable branch on Windows CI),
// revocation via NodeAway phase='queued', and hardened node/executor-assist.ts policy/TTL gates.
import './guard.ts';
import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { ADAPTERS } from '../adapters/all.ts';
import { loadVerifiedAssistPolicy, NodeAssistError } from '../node/executor-assist.ts';
import { probeExecutors, questionsFrom } from '../node/executors.ts';
import { launchOf } from '../node/launch.ts';
import { readLookupEnv } from '../node/lookup-env.ts';
import { installation } from '../node/executor-install.ts';
import {
  classifyWorkerPathSource,
  collectDesktopEvidence,
  consoleExecutable,
  isUnsafeExecutorPath,
  verifyWin32ExecutableEntry,
} from '../node/win32-pe.ts';
import { executorInstallable, executorRepairable } from '../shared/executor-updates.ts';
import { createExecutorUpdates } from '../service/executor-updates.ts';
import { NodeAway } from '../service/node-delivery.ts';
import { fixture } from './helpers.ts';

// Constructs a minimal valid PE32+ image header with configurable Windows Subsystem
// (3 = IMAGE_SUBSYSTEM_WINDOWS_CUI, 2 = IMAGE_SUBSYSTEM_WINDOWS_GUI).
function makePeBuffer(subsystem: number): Buffer {
  const buf = Buffer.alloc(512, 0);
  buf.write('MZ', 0, 'ascii');
  buf.writeUInt32LE(0x80, 0x3c);
  buf.write('PE\0\0', 0x80, 'ascii');
  buf.writeUInt16LE(0x8664, 0x84);
  buf.writeUInt16LE(0x00f0, 0x94);
  buf.writeUInt16LE(0x020b, 0x98);
  buf.writeUInt16LE(subsystem, 0xdc);
  return buf;
}

test('consoleExecutable accepts PE32+ CUI (subsystem 3) and rejects GUI (subsystem 2) and non-PE files', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'tycho-pe-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const cui = join(dir, 'tool-cui.exe');
  const gui = join(dir, 'tool-gui.exe');
  const txt = join(dir, 'not-pe.exe');
  writeFileSync(cui, makePeBuffer(3));
  writeFileSync(gui, makePeBuffer(2));
  writeFileSync(txt, 'hello world');

  assert.equal(consoleExecutable(cui), true);
  assert.equal(consoleExecutable(gui), false);
  assert.equal(consoleExecutable(txt), false);
});

test('verifyWin32ExecutableEntry rejects GUI binaries and unsafe WindowsApps aliases while accepting CUI executables', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'tycho-win-entry-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const env: NodeJS.ProcessEnv = { LOCALAPPDATA: dir, USERPROFILE: dir };
  const binDir = join(dir, 'Programs', 'Codex');
  mkdirSync(binDir, { recursive: true });
  const cui = join(binDir, 'codex.exe');
  const gui = join(binDir, 'codex-gui.exe');
  writeFileSync(cui, makePeBuffer(3));
  writeFileSync(gui, makePeBuffer(2));

  assert.doesNotThrow(() => verifyWin32ExecutableEntry('codex', cui, env, {}));
  assert.throws(() => verifyWin32ExecutableEntry('codex', gui, env, {}), /命令行程序/);
  assert.equal(
    isUnsafeExecutorPath('codex', 'C:\\Users\\demo\\AppData\\Local\\Microsoft\\WindowsApps\\codex.exe', 'win32'),
    true,
    'WindowsApps alias must be rejected as unsafe',
  );
  assert.equal(
    classifyWorkerPathSource(cui, { PATH: '' }, { PATH: binDir }, 'win32'),
    'refreshed',
  );
  assert.equal(
    classifyWorkerPathSource(cui, { PATH: '' }, { PATH: '' }, 'win32'),
    'fallback',
  );
});

test('Windows positive executorRepairable and corrupted-version probe flow (runs on ALL OSes and real Windows CI)', async (t) => {
  const isWin = process.platform === 'win32';
  const dir = mkdtempSync(join(tmpdir(), 'tycho-win-repair-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const userHome = isWin ? dir : 'C:\\Users\\tycho-test';
  const localAppData = isWin ? join(dir, 'AppData', 'Local') : 'C:\\Users\\tycho-test\\AppData\\Local';
  const brokenAgy = isWin
    ? join(localAppData, 'agy', 'bin', 'agy.exe')
    : 'C:\\Users\\tycho-test\\AppData\\Local\\agy\\bin\\agy.exe';
  if (isWin) {
    mkdirSync(join(localAppData, 'agy', 'bin'), { recursive: true });
    // Real PE32+ CUI executable so verifyWin32ExecutableEntry succeeds on real Windows CI.
    writeFileSync(brokenAgy, makePeBuffer(3));
  }

  const env: NodeJS.ProcessEnv = {
    LOCALAPPDATA: localAppData,
    USERPROFILE: userHome,
    APPDATA: isWin ? join(dir, 'AppData', 'Roaming') : 'C:\\Users\\tycho-test\\AppData\\Roaming',
    SystemRoot: isWin ? (process.env.SystemRoot ?? 'C:\\Windows') : 'C:\\Windows',
    PATH: '',
  };

  // 1. Corrupted version exit (code 1 with located path) sets probe_failure='version', worker_issue='exit'.
  const questions = questionsFrom({ gemini: ADAPTERS.gemini!, codex: ADAPTERS.codex! });
  const probe = await probeExecutors({
    questions,
    env,
    run: async (argv) => {
      if (argv[0] === 'agy') {
        return { stdout: '', stderr: 'broken wrapper', code: 1, path: brokenAgy };
      }
      if (argv[0] === 'codex') {
        return { stdout: '', stderr: '', code: 0xc0000135 };
      }
      return { stdout: '', stderr: '', code: null, commandMissing: true, failure: 'not found' };
    },
  });

  const gemini = probe.executors.find((e) => e.executor === 'gemini')!;
  assert.equal(gemini.installed, false);
  assert.equal(gemini.probe_failure, 'version');
  assert.equal(gemini.worker_issue, 'exit');
  assert.equal(gemini.command_missing, undefined);

  // Explicitly verify standalone repair planning resolves a valid repairable plan for gemini on win32!
  const repairInfo = installation(gemini, env, 'win32');
  assert.ok(repairInfo && 'descriptor' in repairInfo && repairInfo.descriptor, 'win32 standalone repair plan must be resolved for corrupted gemini installation');
  const repairStatus = {
    ...gemini,
    update_supported: true,
    update_plan: repairInfo.descriptor,
  };
  assert.equal(executorRepairable(repairStatus), true, 'positive executorRepairable assertion must hold without platform skip');
  assert.equal(executorInstallable(repairStatus), false, 'corrupted version must be repairable, not first-installable');

  // 2. Windows 0xc0000135 missing runtime DLL reports worker_issue='runtime', never command_missing.
  const codex = probe.executors.find((e) => e.executor === 'codex')!;
  assert.equal(codex.installed, false);
  assert.equal(codex.probe_failure, 'version');
  assert.equal(codex.worker_issue, 'runtime');
  assert.match(codex.error ?? '', /缺少命令运行库/);
  assert.equal(executorInstallable(codex), false);
});

test('queued revocation (NodeAway phase=queued) fails attempt as revoked immediately rather than entering reconciling', async (t) => {
  const f = fixture(t);
  const nowIso = new Date().toISOString();
  const machine = {
    id: 'win-desk',
    uid: 'uid-win-1',
    nodeId: 'node-win-1',
    host: 'win-desk',
    platform: 'win32',
    addedAt: nowIso,
    created_at: nowIso,
    updated_at: nowIso,
  };
  const planKey = 'b'.repeat(64);
  const manager = createExecutorUpdates({
    ledger: f.ledger,
    machines: { list: () => [machine] },
    nodes: {
      connected: () => true,
      reportedExecutors: () => ({
        at: new Date().toISOString(),
        executors: [{
          executor: 'codex',
          installed: true,
          version: '1.0.0',
          logged_in: true,
          update_supported: true,
          update_plan: { key: planKey, method: 'npm', resources: null },
        }],
      }),
      reportedRuns: () => [],
      send: async () => {
        throw new NodeAway('命令的有效期或机器登记已变化', 'queued');
      },
      noteExecutors: () => null,
    },
    fetch: async (input) => { throw new Error(`unexpected outbound fetch in isolated test: ${String(input)}`); },
  });

  manager.triggerUpdate({ executor: 'codex', machineIds: [machine.id], trigger: 'manual' });
  await manager.pumpWaitingJobs();
  const job = manager.status().jobs[0]!;
  assert.equal(job.state, 'failed');
  assert.equal(job.termination_reason, 'revoked');
  assert.ok(job.finished_at, 'queued revocation must terminate immediately');
});

test('node/executor-assist enforces 7-day config TTL ceiling and rejects non-allowlist actions in policy file', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'tycho-assist-verify-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const basePolicy = {
    helper_uid: 'h1',
    helper_node_id: 'nh1',
    target_uid: 'uid-1',
    target_node_id: 'nt1',
    project: 'p1',
    executor: 'codex',
    allowed_actions: ['controlled_install_trigger'],
    address: '127.0.0.1',
    user: 'ops',
    port: 22,
    hostKey: 'AAAAC3NzaC1lZDI1NTE5AAAAIAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
    target_data_dir: 'C:/tycho',
  };

  // Expired policy rejected.
  const expiredPath = join(dir, 'expired.json');
  writeFileSync(expiredPath, JSON.stringify({ ...basePolicy, expires: Date.now() - 1000 }));
  if (process.platform !== 'win32') chmodSync(expiredPath, 0o600);
  assert.throws(
    () => loadVerifiedAssistPolicy(expiredPath),
    (err: unknown) => err instanceof NodeAssistError && err.code === 'HELPER_CONFIG_INSECURE_PERMISSIONS',
  );

  // > 7 days TTL rejected.
  const overTtlPath = join(dir, 'over-ttl.json');
  writeFileSync(overTtlPath, JSON.stringify({ ...basePolicy, expires: Date.now() + 10 * 24 * 60 * 60 * 1000 }));
  if (process.platform !== 'win32') chmodSync(overTtlPath, 0o600);
  assert.throws(
    () => loadVerifiedAssistPolicy(overTtlPath),
    (err: unknown) => err instanceof NodeAssistError && err.code === 'HELPER_CONFIG_INSECURE_PERMISSIONS',
  );

  // Non-allowlist action (`start_system_service`) in policy rejected with ACTION_NOT_IN_ALLOWLIST.
  const badActionPath = join(dir, 'bad-action.json');
  writeFileSync(badActionPath, JSON.stringify({ ...basePolicy, allowed_actions: ['start_system_service'], expires: Date.now() + 60_000 }));
  if (process.platform !== 'win32') chmodSync(badActionPath, 0o600);
  assert.throws(
    () => loadVerifiedAssistPolicy(badActionPath),
    (err: unknown) => err instanceof NodeAssistError && err.code === 'ACTION_NOT_IN_ALLOWLIST',
  );
});

test('Windows codex first-install prefers standalone when LOCALAPPDATA is set, falls back to npm-tycho-local when absent, and blocks CODEX_HOME overrides', (t) => {
  const isWin = process.platform === 'win32';
  const dir = mkdtempSync(join(tmpdir(), 'tycho-win-first-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const home = isWin ? dir : 'C:\\Users\\tycho-test';
  const localAppData = isWin ? join(dir, 'AppData', 'Local') : 'C:\\Users\\tycho-test\\AppData\\Local';
  if (isWin) mkdirSync(localAppData, { recursive: true });
  const sysRoot = isWin ? (process.env.SystemRoot ?? 'C:\\Windows') : 'C:\\Windows';

  const missingCodex = () => ({
    executor: 'codex',
    installed: false,
    version: null,
    logged_in: null,
    probe_failure: 'missing' as const,
    command_missing: true as const,
  });

  // 1. With LOCALAPPDATA present: standalone codex-install is selected.
  const standaloneItem = missingCodex();
  const standalonePlan = installation(standaloneItem, { USERPROFILE: home, LOCALAPPDATA: localAppData, SystemRoot: sysRoot }, 'win32');
  assert.equal(standalonePlan?.descriptor.method, 'codex-install');

  // 2. With LOCALAPPDATA present + CODEX_HOME override: safety block holds (never falls back to npm).
  const blockedItem = missingCodex();
  const blockedPlan = installation(blockedItem, { USERPROFILE: home, LOCALAPPDATA: localAppData, SystemRoot: sysRoot, CODEX_HOME: join(home, 'custom') }, 'win32');
  assert.equal(blockedPlan, undefined);
  assert.equal((blockedItem as { install_block?: string }).install_block, 'unsupported');

  // 3. Without LOCALAPPDATA (minimal USERPROFILE env, e.g. #195 executor-resume): codex falls back to npm-tycho-local.
  const fallbackItem = missingCodex();
  const fallbackPlan = installation(fallbackItem, { HOME: home, USERPROFILE: home }, 'win32');
  assert.equal(fallbackPlan?.descriptor.method, 'npm-tycho-local');

  // 4. Without LOCALAPPDATA: gemini has no npm fallback and stays unsupported.
  const missingGemini = {
    executor: 'gemini',
    installed: false,
    version: null,
    logged_in: null,
    probe_failure: 'missing' as const,
    command_missing: true as const,
  };
  assert.equal(installation(missingGemini, { HOME: home, USERPROFILE: home }, 'win32'), undefined);
  assert.equal((missingGemini as { install_block?: string }).install_block, 'unsupported');
});

test('probeExecutors keeps 2-part stand-in versions for claude while rejecting non-semver garbage for repairable codex/gemini', async () => {
  const probe = await probeExecutors({
    questions: [
      { executor: 'claude', command: 'stub-cli', version: ['--version'] },
      { executor: 'codex', command: 'codex', version: ['--version'] },
    ],
    run: async (argv) => (
      argv[0] === 'stub-cli'
        ? { stdout: 'stub-cli 1.0\n', stderr: '', code: 0 }
        : { stdout: 'corrupted desktop wrapper\n', stderr: '', code: 0 }
    ),
  });
  const claude = probe.executors.find((e) => e.executor === 'claude')!;
  const codex = probe.executors.find((e) => e.executor === 'codex')!;
  assert.equal(claude.installed, true);
  assert.equal(claude.version, 'stub-cli 1.0');
  assert.equal(codex.installed, false);
  assert.equal(codex.probe_failure, 'version');
});

for (const [executor, command] of [['codex', 'codex'], ['gemini', 'agy']] as const) {
  test('Windows ' + command + ' distinguishes desktop evidence, ignores Store aliases and reuses the refreshed CLI', async () => {
    const local = 'C:\\Users\\fixture\\AppData\\Local';
    const inherited = { LOCALAPPDATA: local, Path: local + '\\Microsoft\\WindowsApps', PATHEXT: '.EXE' };
    const evidence = await collectDesktopEvidence(executor, inherited, {
      platform: 'win32', checkAppx: name => name === 'OpenAI.Codex',
      exists: path => path === local + '\\Programs\\Antigravity\\Antigravity.exe',
    });
    assert.equal(evidence.desktop_present, true);
    const cli = local + '\\fixture-bin\\' + command + '.exe';
    const options = { isFile: (file: string) => file === cli || file.includes('WindowsApps'), realpath: (file: string) => file };
    assert.throws(() => launchOf([command, '--version'], inherited, 'win32', options));
    const { env } = await readLookupEnv({ platform: 'win32', inherited,
      registry: args => args[1] === 'HKCU\\Environment' ? '    Path    REG_EXPAND_SZ    %LOCALAPPDATA%\\fixture-bin' : undefined });
    for (const args of [['--version'], ['fixture']]) {
      assert.equal(launchOf([command, ...args], env, 'win32', options).found, cli);
    }
    assert.equal(classifyWorkerPathSource(cli, inherited, env, 'win32'), 'refreshed');
    const report = await probeExecutors({ questions: [{ executor, command, version: ['--version'], login: ['login', 'status'] }],
      run: async argv => ({ code: argv[1] === '--version' ? 0 : 1, path: cli, stdout: 'fixture 1.2.3', stderr: '' }) });
    assert.equal(report.executors[0]?.installed, true);
    assert.equal(report.executors[0]?.logged_in, false);
    assert.equal(executorInstallable(report.executors[0]), false);
  });
}
