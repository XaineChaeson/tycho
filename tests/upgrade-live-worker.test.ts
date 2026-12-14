// Wave 2E-10 release proof: live worker continuity across v66 → v67 Host hot-upgrade/restart,
// mixed v7 node bidirectional compatibility, start-confirmation disconnect / revision / late-result
// guards, and docs/design/phase1-design.md §11 seven fault categories (before-commit & after-commit).
//
// Failure modes prevented:
//   - a long-running Worker on an old-protocol-shaped v7 node (no `isolation` capability) being
//     lost, re-launched, or double-adopted when the Host upgrades v66 → v67 and restarts, or
//     `run_one_active` failing to block a second active Run for the same Task;
//   - mixed v7 nodes losing ordinary work when omitting `isolation`, or unisolated external rounds
//     falling back to ordinary native execution instead of `host_typed_query_only` / `suspend_unisolated`,
//     or stale probes / changed `bootId` being accepted as valid isolation proofs;
//   - disconnects before/after start confirmation, task revision bumps, or stop intent letting a
//     late or stale-revision result overwrite current state or double-settle;
//   - pre-commit / post-commit failures across all seven §11 fault classes:
//     (1) pre-upgrade backup copy failure, (2) mid-DDL transaction abort, (3) crash after writing
//     `schema_version` before commit, (4) crash immediately after migration commit, (5) crash between
//     commit and response/writeback (inbound acceptance, settlement, dual-channel approval override),
//     (6) pause epochs and open circuit breakers surviving restart and rejecting stale launch races,
//     and (7) rollback/restore via `ledger.before-v67.db` plus `tycho wiki migrate-v66` idempotency
//     on v67 and explicit refusal of v68+.
import './guard.ts';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { createConnection, createServer, type Server, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { ADAPTERS, executorIsolationCapability } from '../adapters/access.ts';
import { claudeAdapter } from '../adapters/claude.ts';
import type { Adapter } from '../adapters/types.ts';
import { createClient, factsOf, identityOf, writeToken } from '../node/client.ts';
import {
  createNodeIsolationProbe,
  toWireIsolationReport,
} from '../node/isolated-launch.ts';
import {
  boxOf,
  readExit,
  readWatchEvidence,
  readWorkerEvidence,
} from '../node/runbox.ts';
import { Unreachable, type PlacedFile, type RemoteHost, type StartRequest, type StartedRound } from '../runner/host.ts';
import { createRunner } from '../runner/runner.ts';
import { prepareSnapshot, type Account } from '../runner/snapshot.ts';
import { Db, SCHEMA_VERSION, verifySnapshot } from '../service/db.ts';
import {
  REQUIRED_ISOLATION_SWITCHES,
  authorizeExecution,
  parseExecutionRequestSnapshot,
  parseIsolationCapabilities,
  parseNodeTrustRecord,
  type NodeIsolationCapabilities,
  type NodeTrustRecord,
} from '../service/execution-isolation.ts';
import {
  PolicyError,
  breakerScopeKey,
  type EventOrigin,
} from '../service/execution-policy.ts';
import {
  createLedgerBreakerStore,
  createLedgerCircuitBreaker,
} from '../service/ledger-policy-store.ts';
import { createLedgerNotificationStore } from '../service/ledger-notification-store.ts';
import {
  agentIdFor,
  budgetKeyForScope,
} from '../service/ledger-policy.ts';
import { openLedger, type Ledger, type RunRow } from '../service/ledger.ts';
import { isAlive } from '../service/lock.ts';
import { startService } from '../service/main.ts';
import { planV66Migration, runV66Migration } from '../service/migrate-v66.ts';
import { createNodes } from '../service/nodes.ts';
import { createOutboxRouter } from '../service/notification-routing.ts';
import { restoreBackup } from '../service/restore.ts';
import {
  RehearsalSafetyError,
  rehearseLedgerV67,
  validateRehearsalPaths,
} from '../scripts/rehearse-ledger-v67.ts';
import { NODE_PROTOCOL, type NodeIsolationCapabilitiesReport } from '../shared/node-protocol.ts';
import { consoleApp } from './console-helpers.ts';
import {
  CONSOLE_DIST,
  NODES_TUNED,
  RUNNER_TUNED,
  USER,
  content,
  fixture,
  holdMachine,
  memoryLogins,
  memoryMachines,
  seed,
  signedInEverywhere,
  testCredentialRef,
  testMachine,
  uidsOf,
  writeTokenFile,
} from './helpers.ts';
import { FAKE, MACHINE_TABLE_MS, STAND_IN_EXECUTORS, removeTree, tableReadable, until } from './node-run-fixture.ts';
import { readSchemaV66Sql } from './v67-store-fixture.ts';

const AT = '2026-12-08T02:00:00.000Z';
const AT_MS = Date.parse(AT);
const ENDPOINT = 'https://model-transport.example.test/v1';
const GIT_AUTHOR = ['-c', 'user.name=Tycho Test', '-c', 'user.email=test@tycho.local'];
const LIVE_OPTIONS = { timeout: 180_000 };

void tableReadable();

interface ProxyWire {
  port: number;
  target: { port: number };
}

async function openProxyWire(t: TestContext): Promise<ProxyWire> {
  const sockets = new Set<Socket>();
  const target = { port: 0 };
  const server: Server = createServer((from) => {
    if (target.port <= 0) {
      from.destroy();
      return;
    }
    const to = createConnection({ host: '127.0.0.1', port: target.port });
    sockets.add(from);
    sockets.add(to);
    from.pipe(to);
    to.pipe(from);
    const closeBoth = (): void => {
      from.destroy();
      to.destroy();
    };
    from.on('error', closeBoth);
    to.on('error', closeBoth);
    from.on('close', () => {
      sockets.delete(from);
      to.destroy();
    });
    to.on('close', () => {
      sockets.delete(to);
      from.destroy();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as { port: number }).port;
  t.after(() => {
    for (const sock of [...sockets]) sock.destroy();
    sockets.clear();
    return new Promise<void>((resolve) => server.close(() => resolve()));
  });
  return { port, target };
}

function ledgerBytesHash(path: string): string {
  const hash = createHash('sha256');
  for (const suffix of ['', '-wal', '-shm'] as const) {
    if (existsSync(path + suffix)) hash.update(suffix).update(readFileSync(path + suffix));
  }
  return hash.digest('hex');
}

function makeV66File(t: TestContext, seedFn?: (conn: DatabaseSync) => void): { dir: string; path: string } {
  const dir = mkdtempSync(join(tmpdir(), 'tycho-upgrade-v66-'));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  const path = join(dir, 'ledger.db');
  const conn = new DatabaseSync(path);
  try {
    conn.exec('PRAGMA foreign_keys = ON');
    conn.exec(readSchemaV66Sql());
    seedFn?.(conn);
  } finally {
    conn.close();
  }
  return { dir, path };
}

// Re-materializes a closed v67 SQLite file into an authentic v66 ledger file containing only v66
// tables and v66 columns, with `setting.schema_version = 66` and v67-only snapshot keys stripped,
// so restarting the v67 Host genuinely exercises the `v66 → v67` upgrade path over an active Run.
function materializeAsAuthenticV66Ledger(ledgerPath: string): void {
  const tmpV66 = `${ledgerPath}.as-v66.tmp`;
  for (const suffix of ['', '-wal', '-shm'] as const) rmSync(tmpV66 + suffix, { force: true });

  const src = new DatabaseSync(ledgerPath);
  try {
    src.exec('PRAGMA wal_checkpoint(TRUNCATE)');
  } finally {
    src.close();
  }

  const dst = new DatabaseSync(tmpV66);
  const read = new DatabaseSync(ledgerPath, { readOnly: true });
  try {
    dst.exec('PRAGMA foreign_keys = OFF');
    dst.exec(readSchemaV66Sql());
    // Clear the seed `schema_version` row so we copy settings cleanly and then pin `66`.
    dst.exec('DELETE FROM setting');

    const v66Tables = (dst.prepare(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name",
    ).all() as { name: string }[]).map((row) => row.name);

    for (const table of v66Tables) {
      const hasInSrc = read.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(table);
      if (!hasInSrc) continue;
      const dstCols = (dst.prepare(`SELECT name FROM pragma_table_info('${table}') ORDER BY cid`).all() as { name: string }[])
        .map((c) => c.name);
      const srcColSet = new Set(
        (read.prepare(`SELECT name FROM pragma_table_info('${table}') ORDER BY cid`).all() as { name: string }[])
          .map((c) => c.name),
      );
      const shared = dstCols.filter((col) => srcColSet.has(col));
      if (shared.length === 0) continue;

      const quoted = shared.map((c) => `"${c}"`).join(', ');
      const placeholders = shared.map(() => '?').join(', ');
      const rows = read.prepare(`SELECT ${quoted} FROM "${table}"`).all() as Record<string, unknown>[];
      const insert = dst.prepare(`INSERT INTO "${table}" (${quoted}) VALUES (${placeholders})`);

      for (const row of rows) {
        const values = shared.map((col) => {
          const val = row[col];
          if (table === 'run' && col === 'snapshot_json' && typeof val === 'string') {
            const parsed = JSON.parse(val) as Record<string, unknown>;
            delete parsed.policy;
            delete parsed.workspace;
            delete parsed.execution_request;
            return JSON.stringify(parsed);
          }
          return val ?? null;
        });
        insert.run(...(values as never[]));
      }
    }

    dst.prepare("UPDATE setting SET value_json = '66' WHERE key = 'schema_version'").run();
    dst.exec('PRAGMA foreign_keys = ON');
    const fkErrors = dst.prepare('PRAGMA foreign_key_check').all();
    assert.deepEqual(fkErrors, [], 'synthesized pre-upgrade v66 ledger must satisfy all FKs');
    const integrity = dst.prepare('PRAGMA integrity_check').all() as { integrity_check: string }[];
    assert.deepEqual(integrity.map((r) => r.integrity_check), ['ok']);
  } finally {
    read.close();
    dst.close();
  }

  for (const suffix of ['-wal', '-shm'] as const) rmSync(ledgerPath + suffix, { force: true });
  renameSync(tmpV66, ledgerPath);
  assert.equal(verifySnapshot(ledgerPath).get('schema_version'), '66');
}

function passingCapabilities(
  nodeId: string,
  bootId: string,
  tempDir: string,
  probedAt: string,
): NodeIsolationCapabilities {
  const checks = Object.fromEntries(REQUIRED_ISOLATION_SWITCHES.map((key) => [key, true]));
  return parseIsolationCapabilities({
    nodeId,
    supported: true,
    mechanisms: ['linux_namespace'],
    modelTransportEndpoint: ENDPOINT,
    isolatedTempDir: tempDir,
    filteredReadonlyMounts: true,
    emptyHome: true,
    envAllowlist: true,
    isolatedNetwork: true,
    inheritToChildren: true,
    separateModelTransport: true,
    noSharedNativeSession: true,
    noPlugins: true,
    noHostCredentials: true,
    startupProbe: {
      bootId,
      probedAt,
      passed: true,
      mechanism: 'linux_namespace',
      checks,
    },
  });
}

function trustFor(nodeId: string, expectedBootId: string, overrides: Partial<NodeTrustRecord> = {}): NodeTrustRecord {
  return parseNodeTrustRecord({
    nodeId,
    trustedForExternalIsolation: true,
    allowedMechanisms: ['linux_namespace'],
    expectedBootId,
    maxProbeAgeMs: 10 * 60_000,
    ...overrides,
  });
}

function git(repo: string, args: readonly string[]): string {
  return execFileSync('git', ['-C', repo, ...GIT_AUTHOR, ...args], { encoding: 'utf8', windowsHide: true }).trim();
}

function tableNames(conn: DatabaseSync): string[] {
  return (conn.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all() as { name: string }[])
    .map((row) => row.name);
}

// ---------------------------------------------------------------------------
// 1. Live worker continuity across v66 → v67 Host hot-upgrade & restart with
//    an old-protocol-shaped v7 node (no `isolation` capability)
// ---------------------------------------------------------------------------

test('热升级连续性：真实长任务跨 v66→v67 主机升级重启由旧协议形态 v7 节点重连完成，单次启动与采纳且 run_one_active 生效', LIVE_OPTIONS, async (t) => {
  if (!(await tableReadable())) {
    t.skip('当前环境无法读取本机进程表，跳过真实长任务进程连续性核验');
    return;
  }

  const previousAuth = process.env.FAKE_CLAUDE_AUTH;
  process.env.FAKE_CLAUDE_AUTH = 'out';
  const workDir = mkdtempSync(join(tmpdir(), 'tycho-hot-upgrade-'));
  const hostDataDir = join(workDir, 'host');
  const nodeDir = join(workDir, 'node');
  const releaseFile = join(workDir, 'release-worker.flag');
  const launchLogFile = join(workDir, 'worker-launches.log');
  const wrapperScript = join(workDir, 'counting-fake-executor.mjs');
  mkdirSync(hostDataDir, { recursive: true });
  mkdirSync(nodeDir, { recursive: true });

  // Wrap fake-executor.mjs so every Worker process spawn appends its PID; proving single-start.
  writeFileSync(
    wrapperScript,
    `import { appendFileSync } from 'node:fs';\n` +
      `appendFileSync(${JSON.stringify(launchLogFile)}, String(process.pid) + '\\n');\n` +
      `await import(${JSON.stringify(pathToFileURL(FAKE).href)});\n`,
    'utf8',
  );

  const wire = await openProxyWire(t);
  const origin = `http://127.0.0.1:${wire.port}`;
  let host: Awaited<ReturnType<typeof startService>> | undefined;
  const clientController = new AbortController();
  let clientDone: Promise<void> | undefined;

  t.after(async () => {
    try {
      if (!existsSync(releaseFile)) writeFileSync(releaseFile, 'cleanup\n');
      clientController.abort();
      await clientDone?.catch(() => {});
      await host?.stop().catch(() => {});
      await removeTree(workDir);
    } finally {
      if (previousAuth === undefined) delete process.env.FAKE_CLAUDE_AUTH;
      else process.env.FAKE_CLAUDE_AUTH = previousAuth;
    }
  });

  const countingAdapter: Adapter = {
    ...claudeAdapter,
    canRoute: false,
    credentialCheck: undefined,
    listModels: undefined,
    quotaRead: undefined,
    launch: () => ({
      argv: [process.execPath, wrapperScript],
      env: { TYCHO_FAKE_EXIT: '0', TYCHO_FAKE_WAIT_FILE: releaseFile },
    }),
    resume: () => ({
      argv: [process.execPath, wrapperScript],
      env: { TYCHO_FAKE_EXIT: '0', TYCHO_FAKE_WAIT_FILE: releaseFile },
    }),
  };

  seed(hostDataDir, { settings: { 'node.commandTimeoutMs': 15_000, 'node.pollHoldMs': 5_000, 'node.gapSlackMs': 10_000 } });

  const startHost = async () => {
    const svc = await startService({
      dataDir: hostDataDir,
      port: 0,
      consoleDir: CONSOLE_DIST,
      claude: [process.execPath, join(import.meta.dirname, 'fake-claude.mjs')],
      adapters: { claude: countingAdapter },
      reportedExecutors: signedInEverywhere(['claude']),
      dispatchIntervalMs: 20,
      watchIntervalMs: 20,
      outboxIntervalMs: 30,
      degradedRecoveryMs: 30,
      stopWaitMs: 3_000,
      lostGraceMs: () => 30_000,
    });
    wire.target.port = svc.port;
    return svc;
  };

  host = await startHost();

  // Enroll an old-protocol-shaped v7 node: strips `isolation` from poll payloads and reports v0.2.69.
  const facts = { node_id: 'b1c2d3e4f5060718', name: 'old-v7-node', platform: 'test', hostname: 'old-v7.local' };
  const req = host.nodes.register(facts);
  const approved = host.nodes.approve(req.code, USER);
  assert.ok(approved);
  const claimed = host.nodes.claim(req.secret);
  assert.equal(claimed.state, 'approved');
  const nodeToken = claimed.state === 'approved' ? claimed.token : '';

  const identity = identityOf(nodeDir);
  writeToken(identity, nodeToken);

  let legacyPollCount = 0;
  const legacyV7Fetch: typeof globalThis.fetch = async (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    if (url.endsWith('/api/node/poll') && typeof init?.body === 'string') {
      const payload = JSON.parse(init.body) as Record<string, unknown>;
      delete payload.isolation;
      payload.version = '0.2.69';
      legacyPollCount += 1;
      return globalThis.fetch(input, { ...init, body: JSON.stringify(payload) });
    }
    return globalThis.fetch(input, init);
  };

  const client = createClient({
    dataDir: nodeDir,
    origin,
    token: nodeToken,
    facts: factsOf(identity, 'old-v7-node'),
    log: () => {},
    executors: STAND_IN_EXECUTORS,
    fetch: legacyV7Fetch,
  });
  clientDone = client.run(clientController.signal).catch(() => {});
  await until(() => host!.nodes.connected(approved.id), '旧协议形态 v7 节点首次连入');
  assert.ok(legacyPollCount >= 1);

  const account: Account = {
    id: 't1',
    name: 't1',
    executor: 'claude',
    tiers: { standard: content('{"model":"stub"}') },
  };
  writeTokenFile(hostDataDir, 't1', 'token-hot-upgrade');
  host.ledger.putAccount(account, USER, testCredentialRef('t1'));
  const projectId = host.ledger.createProject(
    { name: '热升级验证', logins: ['t1'], machines: uidsOf(host.ledger, [approved.id]) },
    USER,
  );
  const task = host.ledger.createTask({ projectId, title: '长任务热升级', goal: '跨升级连续完成' }, USER);
  host.ledger.queueTask(task.id, USER);

  const runningBefore = await until(
    () => host!.ledger.listRuns(task.id).find((r) => r.state === 'running'),
    '升级前长任务进入 running',
  );
  const box = boxOf(nodeDir, `.tycho/tasks/${task.id}/runs/${runningBefore.id}`);
  const watchBefore = await until(() => {
    const ev = readWatchEvidence(box);
    return ev.pid && ev.at ? ev : undefined;
  }, '升级前 watch 进程证据落盘');
  const workerBefore = await until(() => {
    const ev = readWorkerEvidence(box);
    return ev.pid && ev.at ? ev : undefined;
  }, '升级前 Worker 进程证据落盘');
  assert.equal(isAlive(watchBefore.pid!), true);
  assert.equal(isAlive(workerBefore.pid!), true);
  const launchesBefore = await until(() => {
    if (!existsSync(launchLogFile)) return undefined;
    const lines = readFileSync(launchLogFile, 'utf8').trim().split('\n').filter(Boolean);
    return lines.length > 0 ? lines : undefined;
  }, 'Worker 首次启动日志落盘');
  assert.equal(launchesBefore.length, 1, '升级前只启动了一次 Worker');

  // Stop Host #1 while keeping the old-shape v7 node client & live watch+Worker running.
  wire.target.port = 0;
  await host.stop();
  host = undefined;

  assert.equal(isAlive(watchBefore.pid!), true, '主机停机期间 watch 进程保持存活');
  assert.equal(isAlive(workerBefore.pid!), true, '主机停机期间 Worker 进程保持存活');

  // Materialize the closed ledger as an authentic v66 ledger so Host #2 executes real v66 → v67 upgrade.
  const ledgerPath = join(hostDataDir, 'ledger.db');
  materializeAsAuthenticV66Ledger(ledgerPath);
  assert.equal(existsSync(join(hostDataDir, 'ledger.before-v67.db')), false);

  // Start Host #2 (v67): upgrades v66 → v67, retains `ledger.before-v67.db`, and accepts legacy v7 reconnect.
  const pollsBeforeRestart = legacyPollCount;
  host = await startHost();

  {
    using liveRead = new DatabaseSync(ledgerPath, { readOnly: true });
    const row = liveRead.prepare("SELECT value_json FROM setting WHERE key = 'schema_version'").get() as { value_json: string };
    assert.equal(row.value_json, String(SCHEMA_VERSION));
  }
  assert.equal(existsSync(join(hostDataDir, 'ledger.before-v67.db')), true);
  assert.equal(verifySnapshot(join(hostDataDir, 'ledger.before-v67.db')).get('schema_version'), '66');

  await until(() => host!.nodes.connected(approved.id) && legacyPollCount > pollsBeforeRestart, '旧协议形态节点重连 v67 主机');
  const reclaimed = await until(
    () => host!.ledger.listRuns(task.id).find((r) => r.state === 'running'),
    'v67 主机清点找回升级前运行中的 Run',
  );
  assert.equal(reclaimed.id, runningBefore.id, '仍是同一 Run');
  assert.equal(reclaimed.marker, runningBefore.marker, '仍是同一 marker');
  assert.equal(reclaimed.task_revision, runningBefore.task_revision, '仍是同一修订');
  assert.deepEqual(host.ledger.listRuns(task.id).map((r) => r.id), [runningBefore.id], '未额外起第二轮');

  // Verify `run_one_active` unique index is enforced on the upgraded v67 ledger while Run is active.
  {
    using probeConn = new DatabaseSync(ledgerPath);
    assert.throws(
      () => probeConn.prepare(
        `INSERT INTO run (id, created_at, task_id, task_revision, host, state, marker, snapshot_json)
         VALUES ('run-dup-active', ?, ?, ?, 'host-dup', 'launching', 'tycho-run:dup', '{}')`,
      ).run(AT, task.id, runningBefore.task_revision),
      /UNIQUE constraint failed: run\.task_id|run_one_active/i,
      'run_one_active 唯一约束在升级后的 v67 账本上必须阻止同一任务的第二个活跃 Run',
    );
  }

  // Same watch & worker PID/start identity, still only 1 launch.
  assert.deepEqual(readWatchEvidence(box), watchBefore, 'watch 进程身份未变');
  assert.deepEqual(readWorkerEvidence(box), workerBefore, 'Worker 进程身份未变');
  const launchesMid = readFileSync(launchLogFile, 'utf8').trim().split('\n').filter(Boolean);
  assert.equal(launchesMid.length, 1, '热升级重连后仍只启动过一次');

  // Release the Worker and let Host #2 settle the pre-upgrade Run end-to-end.
  writeFileSync(releaseFile, 'go\n');
  const ended = await until(
    () => host!.ledger.listRuns(task.id).find((r) => r.state === 'ended'),
    '长任务在 v67 主机上完成并结算',
    MACHINE_TABLE_MS,
  );
  assert.equal(ended.id, runningBefore.id);
  assert.equal(ended.marker, runningBefore.marker);
  assert.equal(ended.task_revision, runningBefore.task_revision);
  assert.equal(ended.exit_kind, 'completed');
  assert.equal(ended.exit_code, 0);
  assert.deepEqual(host.ledger.listRuns(task.id).map((r) => r.id), [runningBefore.id], '全周期仅一轮');

  const launchesAfter = readFileSync(launchLogFile, 'utf8').trim().split('\n').filter(Boolean);
  assert.equal(launchesAfter.length, 1, '全周期 Worker 仅启动一次');
  assert.ok(readExit(box) !== null);

  // Adopted strictly once: replaying settlement on the ended Run must not re-adopt or double-record.
  const taskStateBeforeReplay = host.ledger.getTask(task.id).state;
  const settleReplay = host.ledger.settleRun(ended.id, 0, {
    status: 'done',
    summary: '重复迟到回执',
    artifacts: [{ kind: 'report', ref: 'dup.md' }],
  });
  assert.equal(settleReplay.late, true, '已结束 Run 重复结算只能记为迟到/忽略');
  assert.equal(host.ledger.getTask(task.id).state, taskStateBeforeReplay);

  {
    using readConn = new DatabaseSync(ledgerPath, { readOnly: true });
    const endedChanges = readConn.prepare(
      "SELECT count(*) AS n FROM change WHERE run_id = ? AND action = 'run.settle'",
    ).get(ended.id) as { n: number };
    assert.equal(endedChanges.n, 1, 'run.settle 结算变更记录仅一次');
  }
});

// ---------------------------------------------------------------------------
// 2. Mixed v7 bidirectional compatibility: legacy node runs ordinary tasks,
//    unisolated external rounds route to typed / suspend_unisolated,
//    and changed bootId / stale probe are rejected
// ---------------------------------------------------------------------------

test('混合 v7 双向兼容：旧节点普通任务正常，无隔离证明外部新轮走 typed/suspend_unisolated，换 boot 与过期探测被识别拒绝', async (t) => {
  const f = fixture(t);
  const nodes = createNodes({ ledger: f.ledger, ...NODES_TUNED });
  const app = await consoleApp(t, {
    f,
    nodes,
    roundCredential: async (runId) => ({ run_id: runId, value: 'sk-host-secret' }),
  });
  const isoRoot = join(f.dir, 'iso-tmp').replace(/\\/g, '/');
  mkdirSync(isoRoot, { recursive: true });

  // Legacy v7 node polls WITHOUT `isolation` field.
  const legacy = nodes.admitLocal({
    name: 'legacy-v7-compat',
    node_id: 'c1d2e3f4a5b60701',
    platform: 'linux',
    hostname: 'legacy-compat.local',
  }, USER);
  assert.equal(legacy.state, 'approved');
  const legacyPoll = await fetch(`${app.url}/api/node/poll`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${legacy.token}` },
    body: JSON.stringify({ protocol: NODE_PROTOCOL, runs: [], version: '0.2.69' }),
  });
  assert.equal(legacyPoll.status, 200, '旧协议形态 v7 节点无 isolation 字段仍正常 poll');

  // Ordinary owner task creates & settles cleanly targeting the legacy v7 machine.
  const ordinaryTask = f.ledger.createTask({ projectId: f.projectId, title: '旧节点普通任务', goal: '正常交付' }, USER);
  f.ledger.queueTask(ordinaryTask.id, USER);
  const ordinarySnap = prepareSnapshot(ordinaryTask, app.accounts.get('t1')!, ADAPTERS, { timeoutMs: 60_000 });
  const ordinaryRun = f.ledger.createRun(ordinaryTask.id, {
    login: app.accounts.get('t1')!,
    machine: app.machines.get('legacy-v7-compat')!,
    snapshot: ordinarySnap,
    expectedRevision: ordinaryTask.revision,
  }, USER);
  f.ledger.markRunRunning(ordinaryRun.id);
  const ordinarySettled = f.ledger.settleRun(ordinaryRun.id, 0, {
    status: 'done',
    summary: '旧节点普通任务完成',
    artifacts: [{ kind: 'report', ref: 'ok.md' }],
  });
  assert.equal(ordinarySettled.late, false);
  assert.equal(f.ledger.getRun(ordinaryRun.id).exit_kind, 'completed');

  // Unisolated / legacy v7 node: external read routes to `host_typed_query_only`; external native-tool
  // request without typed fallback routes to `suspend_unisolated` (never ordinary native spawn).
  const legacyCaps = parseIsolationCapabilities({
    nodeId: 'c1d2e3f4a5b60701',
    supported: false,
    mechanisms: [],
    startupProbe: {
      bootId: 'boot-legacy',
      probedAt: AT,
      passed: false,
      mechanism: 'none',
      checks: Object.fromEntries(REQUIRED_ISOLATION_SWITCHES.map((k) => [k, false])),
    },
  });
  const untrustedRecord = parseNodeTrustRecord({
    nodeId: 'c1d2e3f4a5b60701',
    trustedForExternalIsolation: false,
    allowedMechanisms: [],
    expectedBootId: 'boot-legacy',
    maxProbeAgeMs: 600_000,
  });

  const extReadTyped = authorizeExecution(
    parseExecutionRequestSnapshot({
      origin: 'external',
      sessionOrigin: null,
      requestedCapabilities: ['read_query'],
      nativeReadonlyTools: false,
      hasTypedQueryFallback: true,
    }),
    legacyCaps,
    untrustedRecord,
    () => AT_MS,
  );
  assert.equal(extReadTyped.decision, 'host_typed_query_only');

  const extNativeNoFallback = authorizeExecution(
    parseExecutionRequestSnapshot({
      origin: 'external',
      sessionOrigin: null,
      requestedCapabilities: ['read_query', 'filesystem_read'],
      nativeReadonlyTools: true,
      hasTypedQueryFallback: false,
    }),
    legacyCaps,
    untrustedRecord,
    () => AT_MS,
  );
  assert.equal(extNativeNoFallback.decision, 'suspend_unisolated');

  // Modern v7 node reporting valid isolation proof: verify boot change & probe expiry detection.
  const modern = nodes.admitLocal({
    name: 'modern-v7-compat',
    node_id: 'c1d2e3f4a5b60702',
    platform: 'linux',
    hostname: 'modern-compat.local',
  }, USER);
  assert.equal(modern.state, 'approved');
  const freshCaps = passingCapabilities('c1d2e3f4a5b60702', 'boot-1', isoRoot, AT);
  const modernPoll = await fetch(`${app.url}/api/node/poll`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${modern.token}` },
    body: JSON.stringify({
      protocol: NODE_PROTOCOL,
      runs: [],
      version: '0.2.99',
      isolation: toWireIsolationReport(freshCaps),
    }),
  });
  assert.equal(modernPoll.status, 200);

  // Built-in adapters still honestly report `supported: false`.
  for (const exec of ['claude', 'codex', 'gemini', 'dsh'] as const) {
    assert.equal(executorIsolationCapability(exec)?.supported, false);
  }

  const modernTrust = trustFor('c1d2e3f4a5b60702', 'boot-1', { maxProbeAgeMs: 5 * 60_000 });
  const extWorkdir = join(f.dir, 'ext-readonly-repo').replace(/\\/g, '/');
  mkdirSync(extWorkdir, { recursive: true });
  const extNativeReq = parseExecutionRequestSnapshot({
    origin: 'external',
    sessionOrigin: null,
    requestedCapabilities: ['read_query', 'filesystem_read'],
    nativeReadonlyTools: true,
    hasTypedQueryFallback: false,
    launchRequest: {
      workdir: extWorkdir,
      mounts: [{ hostPath: extWorkdir, sandboxPath: extWorkdir }],
      command: 'node',
      args: ['-v'],
      env: { PATH: '/usr/bin' },
    },
  });

  // 1) Matching boot + fresh probe -> allowed under verified trust.
  const allowedNow = authorizeExecution(extNativeReq, freshCaps, modernTrust, () => AT_MS + 60_000);
  assert.equal(allowedNow.decision, 'isolated_native_readonly');

  // 2) Boot changed -> rejected (`suspend_unisolated` with PROBE_BOOT_ID_MISMATCH).
  const rebootedCaps = passingCapabilities('c1d2e3f4a5b60702', 'boot-2', isoRoot, AT);
  const bootChanged = authorizeExecution(extNativeReq, rebootedCaps, modernTrust, () => AT_MS + 60_000);
  assert.equal(bootChanged.decision, 'suspend_unisolated');
  assert.ok(
    bootChanged.reasons.includes('PROBE_BOOT_ID_MISMATCH'),
    `换 boot 必须被识别拒绝，实际理由：${bootChanged.reasons.join(', ')}`,
  );

  // 3) Expired probe -> rejected (`suspend_unisolated` with PROBE_STALE).
  const expired = authorizeExecution(extNativeReq, freshCaps, modernTrust, () => AT_MS + 10 * 60_000);
  assert.equal(expired.decision, 'suspend_unisolated');
  assert.ok(
    expired.reasons.includes('PROBE_STALE'),
    `过期探测必须被识别拒绝，实际理由：${expired.reasons.join(', ')}`,
  );

  // 4) Node-side probe cache invalidates persisted disk proof on boot change and expiry.
  const persistFile = join(f.dir, 'probe-cache.json');
  writeFileSync(persistFile, JSON.stringify(toWireIsolationReport(freshCaps)));
  let simBoot = 'boot-2';
  let simNow = AT_MS + 1_000;
  let probeCalls = 0;
  const nodeProbe = createNodeIsolationProbe({
    nodeId: 'c1d2e3f4a5b60702',
    readBootId: () => simBoot,
    now: () => simNow,
    reprobeIntervalMs: 60_000,
    stateFile: persistFile,
    backendProbe: ({ nodeId, bootId, probedAt }) => {
      probeCalls += 1;
      return toWireIsolationReport(passingCapabilities(nodeId, bootId, isoRoot, probedAt));
    },
  });
  const firstProbed = nodeProbe.current();
  assert.equal(probeCalls, 1, '换 boot 后丢弃磁盘旧证明并重探');
  assert.equal(firstProbed.startupProbe.bootId, 'boot-2');
  simNow += 70_000;
  const secondProbed = nodeProbe.current();
  assert.equal(probeCalls, 2, '探测过期后自动重探');
  assert.equal(secondProbed.startupProbe.probedAt, new Date(simNow).toISOString());

  // 5) External Run credential fetch is strictly refused with 409 even on a modern node.
  const extTask = f.ledger.createTask({ projectId: f.projectId, title: '外部只读凭据保护', goal: '查状态' }, USER);
  f.ledger.queueTask(extTask.id, USER);
  const extSnap = prepareSnapshot(extTask, app.accounts.get('t1')!, ADAPTERS, {
    timeoutMs: 60_000,
    executionRequest: extNativeReq,
  });
  const extRun = f.ledger.createRun(extTask.id, {
    login: app.accounts.get('t1')!,
    machine: app.machines.get('modern-v7-compat')!,
    snapshot: extSnap,
    expectedRevision: extTask.revision,
  }, USER);
  const credRes = await fetch(`${app.url}/api/node/runs/${extRun.id}/credential`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${modern.token}` },
    body: JSON.stringify({}),
  });
  assert.equal(credRes.status, 409);
});

// ---------------------------------------------------------------------------
// 3. Disconnect before/after start confirmation, revision change & late result
// ---------------------------------------------------------------------------

function collectPlacedFiles(rootDir: string, prefix = ''): PlacedFile[] {
  const out: PlacedFile[] = [];
  for (const name of readdirSync(join(rootDir, prefix))) {
    const rel = prefix ? `${prefix}/${name}` : name;
    const full = join(rootDir, rel);
    if (statSync(full).isDirectory()) {
      out.push(...collectPlacedFiles(rootDir, rel));
    } else {
      const buf = readFileSync(full);
      out.push({ path: rel, sha256: createHash('sha256').update(buf).digest('hex'), bytes: buf.length });
    }
  }
  return out;
}

test('启动确认前后失联、修订变更与迟到结果不误采纳', async (t) => {
  const f = fixture(t);
  let startCount = 0;
  let nextStartThrows = true;
  let remoteAlive = true;

  const stubHost: RemoteHost = {
    async place(_runDir: string, localDir: string): Promise<PlacedFile[]> {
      return collectPlacedFiles(localDir);
    },
    async start(_req: StartRequest): Promise<StartedRound> {
      startCount += 1;
      if (nextStartThrows) throw new Unreachable('失联：启动确认丢失');
      return { code: 0, stdout: '', stderr: '', confirmed: true, pid: 4242, startedAt: AT };
    },
    async state() {
      return {
        started: true,
        launcher_alive: remoteAlive,
        pid_alive: remoteAlive,
        marked: remoteAlive,
        exit: remoteAlive ? null : 0,
        unknown: null,
      };
    },
    async list() {
      return [];
    },
    async readRange() {
      return { bytes: Buffer.alloc(0), size: 0, mtime: 0 };
    },
    async stop() {},
    async artifacts() {
      return [];
    },
    async dropRun() {},
    connected() {
      return true;
    },
  };

  const registeredH1 = f.ledger.getMachine(f.login.machine.id)!;
  const runner = createRunner({
    ledger: f.ledger,
    connect: () => stubHost,
    logins: memoryLogins({ [f.login.login.id]: f.login.login }, f.ledger),
    machines: memoryMachines({ [registeredH1.id]: registeredH1 }),
    adapters: ADAPTERS,
    ...RUNNER_TUNED,
    lostGraceMs: () => 50,
  });

  // Case 3A: Disconnect BEFORE start confirmation.
  const task1 = f.ledger.createTask({ projectId: f.projectId, title: '确认前失联', goal: '测试启动确认丢失' }, USER);
  f.ledger.queueTask(task1.id, USER);
  const snap1 = prepareSnapshot(task1, f.login.login, ADAPTERS, { timeoutMs: 60_000 });
  const run1 = f.ledger.createRun(task1.id, {
    login: f.login.login,
    machine: registeredH1,
    snapshot: snap1,
    expectedRevision: task1.revision,
  }, USER);
  await runner.launch(run1);

  const afterDrop = f.ledger.getRun(run1.id);
  assert.equal(startCount, 1);
  assert.notEqual(afterDrop.state, 'ended', '启动确认丢失后未证实旧执行不在前，不得判死或结束');
  // Both ledger state check and SQLite `run_one_active` block a second Run while old launch is unconfirmed.
  assert.throws(
    () => f.ledger.createRun(task1.id, {
      login: f.login.login,
      machine: registeredH1,
      snapshot: snap1,
      expectedRevision: task1.revision,
    }, USER),
    /状态为.*不能派发|已有一个活跃|UNIQUE|active/i,
  );
  assert.throws(
    () => f.force(
      `INSERT INTO run (id, created_at, task_id, task_revision, host, state, marker, snapshot_json)
       VALUES ('run-dup-unconfirmed', ?, ?, ?, 'h1', 'launching', 'm-dup', '{}')`,
      AT, task1.id, String(task1.revision),
    ),
    /UNIQUE constraint failed: run\.task_id/i,
  );

  // Machine reconnects & reports the process is alive -> recovers to `running` without re-starting.
  await runner.recover();
  assert.equal(f.ledger.getRun(run1.id).state, 'running');
  assert.equal(startCount, 1, '重连核实后不重复启动');

  // Case 3B: Disconnect AFTER start confirmation -> lost & continued with Run 2 -> late Run 1 result ignored.
  const lostSettle = f.ledger.settleRun(run1.id, null, null, { kind: 'lost', reason: '节点失联超宽限期' });
  assert.equal(lostSettle.late, false);
  assert.equal(f.ledger.getRun(run1.id).exit_kind, 'lost');

  nextStartThrows = false;
  const run2 = f.ledger.createRun(task1.id, {
    login: f.login.login,
    machine: registeredH1,
    snapshot: snap1,
    expectedRevision: task1.revision,
  }, USER);
  await runner.launch(run2);
  assert.equal(f.ledger.getRun(run2.id).state, 'running');
  const run2Settle = f.ledger.settleRun(run2.id, 0, {
    status: 'done',
    summary: '接续轮次 Run2 完成',
    artifacts: [{ kind: 'report', ref: 'run2.md' }],
  });
  assert.equal(run2Settle.late, false);
  const task1AfterRun2 = f.ledger.getTask(task1.id);

  // Late Run 1 reports a conflicting `done` receipt after Run 2 already won -> NOT adopted.
  const lateRun1 = f.ledger.settleRun(run1.id, 0, {
    status: 'done',
    summary: '迟到旧轮次 Run1 报告',
    artifacts: [{ kind: 'report', ref: 'stale-run1.md' }],
  });
  assert.equal(lateRun1.late, true, '已被接续的旧轮次迟到结果不得被采纳');
  assert.equal(f.ledger.getTask(task1.id).state, task1AfterRun2.state);
  assert.equal(f.ledger.getRun(run1.id).exit_kind, 'lost', '旧轮次原终态不被迟到成功覆写');

  // Case 3C: Task revision bumped -> stale-revision Run result not adopted for new revision.
  const task2 = f.ledger.createTask({ projectId: f.projectId, title: '修订变更测试', goal: '初始目标' }, USER);
  f.ledger.queueTask(task2.id, USER);
  const snapRev1 = prepareSnapshot(task2, f.login.login, ADAPTERS, { timeoutMs: 60_000 });
  const runRev1 = f.ledger.createRun(task2.id, {
    login: f.login.login,
    machine: registeredH1,
    snapshot: snapRev1,
    expectedRevision: 1,
  }, USER);
  f.ledger.markRunRunning(runRev1.id);

  // Active execution refuses in-place goal edit; once interrupted/lost, bumping revision isolates rev 2 from rev 1's late receipt.
  assert.throws(() => f.ledger.updateTask(task2.id, { goal: '修订 2 新目标' }, USER), /正在执行.*先中断/);
  f.ledger.settleRun(runRev1.id, null, null, { kind: 'lost', reason: '修订变更前失联' });
  f.ledger.updateTask(task2.id, { goal: '修订 2 新目标' }, USER);
  assert.equal(f.ledger.getTask(task2.id).revision, 2);

  const staleRevSettle = f.ledger.settleRun(runRev1.id, 0, {
    status: 'done',
    summary: '旧修订 1 的迟到回执',
    artifacts: [{ kind: 'report', ref: 'rev1.md' }],
  });
  assert.equal(staleRevSettle.late, true, '旧修订结果不得作为新修订采纳');
  assert.notEqual(f.ledger.getTask(task2.id).state, 'done', '修订 2 不得被修订 1 回执直接置 done');
  assert.notEqual(f.ledger.getTask(task2.id).state, 'ready', '修订 2 不得被修订 1 回执置 ready');

  // Also prove an active Run whose `task_revision` lags behind `task.revision` is refused as stale (`late: true`).
  const task2b = f.ledger.createTask({ projectId: f.projectId, title: '在途旧修订保护', goal: '旧目标' }, USER);
  f.ledger.queueTask(task2b.id, USER);
  const runStaleActive = f.ledger.createRun(task2b.id, {
    login: f.login.login,
    machine: registeredH1,
    snapshot: prepareSnapshot(task2b, f.login.login, ADAPTERS, { timeoutMs: 60_000 }),
    expectedRevision: 1,
  }, USER);
  f.ledger.markRunRunning(runStaleActive.id);
  f.force('UPDATE task SET revision = 2 WHERE id = ?', task2b.id);
  const activeStaleSettle = f.ledger.settleRun(runStaleActive.id, 0, {
    status: 'done',
    summary: '旧修订在途结果',
    artifacts: [{ kind: 'report', ref: 'stale-active.md' }],
  });
  assert.equal(activeStaleSettle.late, true, 'task_revision != task.revision 的在途结算必须标为 late 不采纳');
  assert.notEqual(f.ledger.getTask(task2b.id).state, 'ready');
  assert.notEqual(f.ledger.getTask(task2b.id).state, 'done');

  // Case 3D: Stop intent is never overwritten by a late success receipt.
  const task3 = f.ledger.createTask({ projectId: f.projectId, title: '停止意图保护', goal: '测试停止' }, USER);
  f.ledger.queueTask(task3.id, USER);
  const runStop = f.ledger.createRun(task3.id, {
    login: f.login.login,
    machine: registeredH1,
    snapshot: prepareSnapshot(task3, f.login.login, ADAPTERS, { timeoutMs: 60_000 }),
    expectedRevision: 1,
  }, USER);
  f.ledger.markRunRunning(runStop.id);
  f.ledger.markRunStopping(runStop.id, USER);
  f.ledger.settleRun(runStop.id, 0, {
    status: 'done',
    summary: '停止中的成功回执',
    artifacts: [{ kind: 'report', ref: 'stopped.md' }],
  });
  assert.equal(f.ledger.getRun(runStop.id).exit_kind, 'interrupted', '停止意图不被成功回执覆盖');
  assert.notEqual(f.ledger.getTask(task3.id).state, 'done');
  assert.notEqual(f.ledger.getTask(task3.id).state, 'ready');
});

// ---------------------------------------------------------------------------
// 4. phase1-design.md §11 Faults 1–4: Migration copy failure, mid-DDL failure,
//    schema_version-written-uncommitted crash, and post-commit process exit
// ---------------------------------------------------------------------------

test('§11 故障 1–4：副本创建失败、DDL 中途失败、schema_version 已写未提交、提交后进程退出', (t) => {
  class InjectedCrash extends Error {}

  // Fault 1: Pre-upgrade backup copy (`ledger.before-v67.db`) creation fails -> fails closed, v66 untouched.
  {
    const { dir, path: v66Path } = makeV66File(t, (conn) => {
      conn.prepare('INSERT INTO project (id, created_at, name) VALUES (?, ?, ?)').run('p-copy-fail', AT, 'CopyFail');
    });
    const blockingDir = join(dir, 'ledger.before-v67.db');
    mkdirSync(blockingDir, { recursive: true });
    writeFileSync(join(blockingDir, 'keep'), 'non-empty-blocks-rename');
    const beforeHash = ledgerBytesHash(v66Path);

    assert.throws(
      () => new Db(v66Path, false, {}, { log: () => {} }),
      /之前要先留一份副本.*没有升级/,
    );
    assert.equal(ledgerBytesHash(v66Path), beforeHash, '副本创建失败时账本字节一字不动');
    assert.equal(verifySnapshot(v66Path).get('schema_version'), '66');
    assert.equal(existsSync(join(dir, 'ledger.before-v67.db.partial')), false, '失败不留 .partial 垃圾');

    // Clear obstacle -> recovery succeeds cleanly.
    rmSync(blockingDir, { recursive: true, force: true });
    const recovered = new Db(v66Path, false, {}, { log: () => {} });
    recovered.close();
    assert.equal(verifySnapshot(v66Path).get('schema_version'), String(SCHEMA_VERSION));
    assert.equal(verifySnapshot(join(dir, 'ledger.before-v67.db')).get('schema_version'), '66');
  }

  // Fault 2: Mid-DDL / mid-transaction failure before schema_version write & COMMIT -> full DDL rollback.
  {
    const { path: v66Path } = makeV66File(t, (conn) => {
      conn.prepare('INSERT INTO project (id, created_at, name) VALUES (?, ?, ?)').run('p-ddl-fail', AT, 'DdlFail');
      conn.prepare(
        `INSERT INTO approval (id, created_at, task_id, project_id, questions_json, state, action_json)
         VALUES ('ap-mid-ddl', ?, NULL, 'p-ddl-fail', '[]', 'open', '{"kind":"deliver_project_message"}')`,
      ).run(AT);
      // Fires inside `closeRetiredProjectMessageApprovals` AFTER all ALTER TABLE and CREATE TABLE DDL ran.
      conn.exec(`
        CREATE TRIGGER fail_mid_v67_migration
        BEFORE UPDATE ON approval
        BEGIN
          SELECT RAISE(ABORT, 'injected mid-DDL transaction abort');
        END;
      `);
    });

    assert.throws(
      () => new Db(v66Path, false, {}, { log: () => {} }),
      /injected mid-DDL transaction abort/,
    );

    // Verify every ALTER TABLE and CREATE TABLE rolled back atomically.
    assert.equal(verifySnapshot(v66Path).get('schema_version'), '66');
    {
      using check = new DatabaseSync(v66Path, { readOnly: true });
      const tables = tableNames(check);
      assert.equal(tables.includes('accepted_event'), false, 'DDL 中途失败必须回滚新建表');
      assert.equal(tables.includes('breaker_scope'), false);
      assert.equal(tables.includes('notification_batch'), false);
      const projCols = (check.prepare("SELECT name FROM pragma_table_info('project')").all() as { name: string }[]).map((c) => c.name);
      assert.equal(projCols.includes('pause_epoch'), false, 'DDL 中途失败必须回滚 ALTER TABLE 列');
      const ap = check.prepare("SELECT state FROM approval WHERE id = 'ap-mid-ddl'").get() as { state: string };
      assert.equal(ap.state, 'open');
      assert.deepEqual((check.prepare('PRAGMA integrity_check').all() as { integrity_check: string }[]).map((r) => r.integrity_check), ['ok']);
      assert.deepEqual(check.prepare('PRAGMA foreign_key_check').all(), []);
    }

    // Remove the fault trigger and verify clean recovery to v67.
    {
      using fix = new DatabaseSync(v66Path);
      fix.exec('DROP TRIGGER fail_mid_v67_migration');
    }
    const ok = new Db(v66Path, false, {}, { log: () => {} });
    ok.close();
    assert.equal(verifySnapshot(v66Path).get('schema_version'), String(SCHEMA_VERSION));
  }

  // Fault 3: Crash after `schema_version` is written to 67 inside transaction, before COMMIT.
  {
    const { dir, path: v66Path } = makeV66File(t, (conn) => {
      conn.prepare('INSERT INTO project (id, created_at, name) VALUES (?, ?, ?)').run('p-pre-commit', AT, 'PreCommit');
      conn.prepare(
        `INSERT INTO approval (id, created_at, task_id, project_id, questions_json, state, action_json)
         VALUES ('ap-pre-commit', ?, NULL, 'p-pre-commit', '[]', 'open', '{"kind":"deliver_project_message"}')`,
      ).run(AT);
    });

    assert.throws(
      () => new Db(v66Path, false, {
        beforeMigrationCommit(from) {
          if (from === 66) throw new InjectedCrash('crash right after schema_version write, before COMMIT');
        },
      }, { log: () => {} }),
      InjectedCrash,
    );

    assert.equal(verifySnapshot(v66Path).get('schema_version'), '66');
    assert.equal(verifySnapshot(join(dir, 'ledger.before-v67.db')).get('schema_version'), '66');
    {
      using check = new DatabaseSync(v66Path, { readOnly: true });
      assert.equal(tableNames(check).includes('accepted_event'), false);
      assert.equal((check.prepare("SELECT state FROM approval WHERE id = 'ap-pre-commit'").get() as { state: string }).state, 'open');
      assert.equal((check.prepare("SELECT count(*) AS n FROM change WHERE action = 'approval.close'").get() as { n: number }).n, 0);
    }

    // Reopen recovers and commits cleanly.
    const ok = new Db(v66Path, false, {}, { log: () => {} });
    ok.close();
    assert.equal(verifySnapshot(v66Path).get('schema_version'), String(SCHEMA_VERSION));
  }

  // Fault 4: Process exits immediately AFTER migration COMMIT (`afterMigrationCommit`).
  {
    const { dir, path: v66Path } = makeV66File(t, (conn) => {
      conn.prepare('INSERT INTO project (id, created_at, name) VALUES (?, ?, ?)').run('p-post-commit', AT, 'PostCommit');
      conn.prepare(
        `INSERT INTO approval (id, created_at, task_id, project_id, questions_json, state, action_json)
         VALUES ('ap-post-commit', ?, NULL, 'p-post-commit', '[]', 'open', '{"kind":"deliver_project_message"}')`,
      ).run(AT);
    });

    assert.throws(
      () => new Db(v66Path, false, {
        afterMigrationCommit(from) {
          if (from === 66) throw new InjectedCrash('process exit right after COMMIT');
        },
      }, { log: () => {} }),
      InjectedCrash,
    );

    // Already committed to v67; backup copy preserved as v66.
    assert.equal(verifySnapshot(v66Path).get('schema_version'), '67');
    const backupPath = join(dir, 'ledger.before-v67.db');
    assert.equal(verifySnapshot(backupPath).get('schema_version'), '66');
    const backupHashBeforeReopen = ledgerBytesHash(backupPath);

    // Reopen finishes any remaining step cleanly while keeping ledger.before-v67.db untouched and retired approval closed once.
    const reopened = new Db(v66Path, false, {}, { log: () => {} });
    reopened.close();
    assert.equal(verifySnapshot(v66Path).get('schema_version'), String(SCHEMA_VERSION));
    assert.equal(ledgerBytesHash(backupPath), backupHashBeforeReopen, '已提交后重启不得覆盖 ledger.before-v67.db');
    {
      using check = new DatabaseSync(v66Path, { readOnly: true });
      assert.equal((check.prepare("SELECT state FROM approval WHERE id = 'ap-post-commit'").get() as { state: string }).state, 'closed');
      assert.equal((check.prepare("SELECT count(*) AS n FROM change WHERE action = 'approval.close'").get() as { n: number }).n, 1);
      assert.deepEqual(check.prepare('PRAGMA foreign_key_check').all(), []);
    }
  }
});

// ---------------------------------------------------------------------------
// 5. phase1-design.md §11 Fault 5: Crash between COMMIT and writeback
//    (inbound acceptance, Run settlement, and dual-channel approval override)
// ---------------------------------------------------------------------------

test('§11 故障 5：提交与回写间中断（入站受理、Run 结算与双通道答复修订覆盖的提交前/后语义）', (t) => {
  class CrashBetween extends Error {}
  const dir = mkdtempSync(join(tmpdir(), 'tycho-commit-writeback-'));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  const ledgerPath = join(dir, 'ledger.db');

  let projectId = '';
  let taskId = '';
  let runId = '';
  let approvalId = '';

  {
    const init = openLedger(ledgerPath);
    try {
      init.setWhitelist({ console: ['user', 'owner'], wecom: ['owner'] }, USER);
      projectId = init.createProject({ name: '提交回写测试', loginMode: 'all' }, USER);
      const account: Account = { id: 'a1', name: 'a1', executor: 'claude', tiers: { standard: content('{}') } };
      init.putAccount(account, USER, testCredentialRef('a1'));
      const m1 = testMachine('m1', 'h1', 'n1');
      holdMachine(init, m1);
      const registeredM1 = init.getMachine('m1')!;
      const task = init.createTask({ projectId, title: '结算崩溃任务', goal: '核验提交后回写中断' }, USER);
      init.queueTask(task.id, USER);
      taskId = task.id;
      const run = init.createRun(task.id, {
        login: account,
        machine: registeredM1,
        snapshot: prepareSnapshot(task, account, ADAPTERS, { timeoutMs: 60_000 }),
        expectedRevision: 1,
      }, USER);
      init.markRunRunning(run.id);
      runId = run.id;
      const ap = init.openProjectDecision(projectId, {
        title: '双通道审批',
        mode: 'blocking',
        questions: [{ question: '是否放行？' }],
      }, USER);
      approvalId = ap.id;
    } finally {
      init.close();
    }
  }

  // 5A. Inbound message: beforeCommit rolls back completely; afterCommit commits & replay is idempotent duplicate.
  {
    const beforeCrashLedger = openLedger(ledgerPath, {
      testHooks: {
        beforeCommit(actions) {
          if (actions.includes('message.receive')) throw new CrashBetween('before message commit');
        },
      },
    });
    try {
      assert.throws(
        () => beforeCrashLedger.receiveMessage({
          channel: 'console',
          externalId: 'ext-crash-1',
          actor: 'user',
          text: '关键指令',
          projectId,
        }),
        CrashBetween,
      );
      assert.equal(beforeCrashLedger.policy.listAcceptedByMessageId('ext-crash-1').length, 0);
    } finally {
      beforeCrashLedger.close();
    }

    const afterCrashLedger = openLedger(ledgerPath, {
      testHooks: {
        afterCommit(actions, retire) {
          if (actions.includes('message.receive')) {
            retire();
            throw new CrashBetween('process died after COMMIT before HTTP reply');
          }
        },
      },
    });
    try {
      assert.throws(
        () => afterCrashLedger.receiveMessage({
          channel: 'console',
          externalId: 'ext-crash-1',
          actor: 'user',
          text: '关键指令',
          projectId,
        }),
        CrashBetween,
      );
    } finally {
      afterCrashLedger.close();
    }

    // Restart & replay identical externalId: must resolve as duplicate with zero extra rows.
    const recovered = openLedger(ledgerPath);
    try {
      const replay = recovered.receiveMessage({
        channel: 'console',
        externalId: 'ext-crash-1',
        actor: 'user',
        text: '关键指令',
        projectId,
      });
      assert.equal(replay.fresh, undefined, '提交后中断再重放必须识别为已受理重复件');
      const accepted = recovered.policy.listAcceptedByMessageId(replay.id);
      assert.equal(accepted.length, 1);
      assert.equal(accepted[0]!.event.acceptedSeq, 1);
    } finally {
      recovered.close();
    }
  }

  // 5B. Run settlement: beforeCommit keeps Run active; afterCommit commits once & replay is late no-op.
  {
    const beforeSettleCrash = openLedger(ledgerPath, {
      testHooks: {
        beforeCommit(actions) {
          if (actions.includes('run.settle')) throw new CrashBetween('before settle commit');
        },
      },
    });
    try {
      assert.throws(
        () => beforeSettleCrash.settleRun(runId, 0, {
          status: 'done',
          summary: '完成交付',
          artifacts: [{ kind: 'report', ref: 'r.md' }],
        }),
        CrashBetween,
      );
      assert.equal(beforeSettleCrash.getRun(runId).state, 'running');
    } finally {
      beforeSettleCrash.close();
    }

    const afterSettleCrash = openLedger(ledgerPath, {
      testHooks: {
        afterCommit(actions, retire) {
          if (actions.includes('run.settle')) {
            retire();
            throw new CrashBetween('after settle commit before caller acknowledgement');
          }
        },
      },
    });
    try {
      assert.throws(
        () => afterSettleCrash.settleRun(runId, 0, {
          status: 'done',
          summary: '完成交付',
          artifacts: [{ kind: 'report', ref: 'r.md' }],
        }),
        CrashBetween,
      );
    } finally {
      afterSettleCrash.close();
    }

    const afterRestart = openLedger(ledgerPath);
    try {
      assert.equal(afterRestart.getRun(runId).state, 'ended');
      assert.equal(afterRestart.getRun(runId).exit_kind, 'completed');
      const replay = afterRestart.settleRun(runId, 0, {
        status: 'done',
        summary: '重放交付',
        artifacts: [{ kind: 'report', ref: 'r.md' }],
      });
      assert.equal(replay.late, true, '提交后重启重放结算不得重复采纳');
      assert.equal(afterRestart.getTask(taskId).state, 'ready');
    } finally {
      afterRestart.close();
    }
  }

  // 5C. Dual-channel approval race + owner revision override.
  {
    const ledger = openLedger(ledgerPath);
    try {
      const first = ledger.answerApproval(approvalId, ['批准'], 'owner', 'wecom');
      assert.equal(first.status, 'accepted');
      assert.equal(ledger.getApprovalCard(approvalId)?.state, 'answered');
      const second = ledger.answerApproval(approvalId, ['拒绝'], 'owner', 'console');
      assert.notEqual(second.status, 'accepted', '双通道竞争第二份答卷必须被拒绝');
      assert.equal(ledger.getApprovalCard(approvalId)?.answers_json, '["批准"]');

      const overridden = ledger.overrideApproval(approvalId, ['改为灰度放行'], 'owner', 'console');
      assert.equal(overridden.answers_json, '["改为灰度放行"]');
      assert.equal(overridden.prior_answers_json, '["批准"]');
      {
        using read = new DatabaseSync(ledgerPath, { readOnly: true });
        const row = read.prepare('SELECT answer_revision FROM approval WHERE id = ?').get(approvalId) as { answer_revision: number };
        assert.equal(row.answer_revision, 2, '主人显式纠正必须推进 answer_revision');
      }
    } finally {
      ledger.close();
    }
  }
});

// ---------------------------------------------------------------------------
// 6. phase1-design.md §11 Fault 6: Pause epochs & circuit breaker survive
//    restart and reject stale launch races before `host.start`
// ---------------------------------------------------------------------------

test('§11 故障 6：全局/项目/分管暂停代次与开路熔断跨重启持久化，过期代次启动竞争在 host.start 前撤回', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'tycho-pause-breaker-restart-'));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  const ledgerPath = join(dir, 'ledger.db');

  let projectId = '';
  let leadId = '';
  let staleToken = '';
  let scopeKey = '';
  let account!: Account;
  const machine = testMachine('m-pause', 'h-pause', 'n-pause');

  {
    const ledger = openLedger(ledgerPath);
    try {
      projectId = ledger.createProject({ name: '暂停熔断跨重启', loginMode: 'all' }, USER);
      leadId = ledger.createLead(projectId, { name: 'ops', charter: '运维' }, USER).id;
      account = { id: 'a-pause', name: 'a-pause', executor: 'claude', tiers: { standard: content('{}') } };
      ledger.putAccount(account, USER, testCredentialRef('a-pause'));
      holdMachine(ledger, machine);

      staleToken = ledger.policy.pauseEpochTokenFor(projectId, leadId);
      ledger.setPause(true, USER);
      ledger.setProjectPaused(projectId, true, USER);
      ledger.setLeadPaused(leadId, true, USER);

      // Open external circuit breaker & emit single interrupt notification.
      const db = new Db(ledgerPath, false, {}, { log: () => {} });
      try {
        const breaker = createLedgerCircuitBreaker(db.sqlite, { failureLimit: 2 }, () => AT_MS);
        const scope = { agentId: agentIdFor(projectId), origin: 'external' as EventOrigin, budgetKey: budgetKeyForScope(projectId) };
        scopeKey = breakerScopeKey(scope);
        breaker.settleEffect({ ...scope, runId: 'r-tech-1', end: { kind: 'technical_failure', reason: 'transport_error' } });
        const opened = breaker.settleEffect({ ...scope, runId: 'r-tech-2', end: { kind: 'technical_failure', reason: 'transport_error' } });
        assert.equal(opened.state, 'open');
        assert.equal(opened.generation, 1);

        const ntfStore = createLedgerNotificationStore(db.sqlite);
        const router = createOutboxRouter(ntfStore, () => AT_MS);
        const firstNotif = router.enqueueNotification({
          recipientKey: 'owner',
          event: { type: 'breaker_opened', scopeKey, breakerEpoch: 1 },
          payload: { project_id: projectId, reason: 'consecutive_technical_failures' },
          dedupeKey: `breaker:${scopeKey}:1:first`,
        });
        assert.equal(firstNotif.status, 'queued');
      } finally {
        db.close();
      }
    } finally {
      ledger.close();
    }
  }

  // Reopen ledger (simulating full Host restart).
  const reopened = openLedger(ledgerPath);
  try {
    assert.equal(reopened.policy.globalPauseState().paused, true);
    assert.equal(reopened.policy.globalPauseState().pauseEpoch, 1);
    assert.equal(reopened.getProject(projectId).pause_epoch, 1);
    assert.ok(reopened.getProject(projectId).paused_at !== null);
    assert.equal(reopened.getLead(leadId).pause_epoch, 1);
    assert.ok(reopened.getLead(leadId).paused_at !== null);

    // Paused state blocks `createRun` directly after restart.
    const registeredMachine = reopened.getMachine(machine.id)!;
    const raceTask = reopened.createTask({ projectId, leadId, title: '重启后竞争启动', goal: '不应启动' }, USER);
    reopened.queueTask(raceTask.id, USER);
    assert.throws(
      () => reopened.createRun(raceTask.id, {
        login: account,
        machine: registeredMachine,
        snapshot: prepareSnapshot(raceTask, account, ADAPTERS, { timeoutMs: 60_000 }),
        expectedRevision: 1,
        expectedPauseEpoch: staleToken,
      }, USER),
      /已全局暂停|暂停/,
    );

    // Even after unpausing, stale pause epoch captured before restart is still refused with STALE_PAUSE_EPOCH.
    reopened.setPause(false, USER);
    reopened.setProjectPaused(projectId, false, USER);
    reopened.setLeadPaused(leadId, false, USER);
    assert.throws(
      () => reopened.createRun(raceTask.id, {
        login: account,
        machine: registeredMachine,
        snapshot: prepareSnapshot(raceTask, account, ADAPTERS, { timeoutMs: 60_000 }),
        expectedRevision: 1,
        expectedPauseEpoch: staleToken,
      }, USER),
      (err: unknown) => err instanceof PolicyError && err.code === 'STALE_PAUSE_EPOCH',
    );

    // An already-created Run whose pause epoch is superseded right before `Runner.launch` withdraws
    // as `not_started` BEFORE calling `host.start`.
    const tokenBeforePauseRace = reopened.policy.pauseEpochTokenFor(projectId, leadId);
    const runBeforePause = reopened.createRun(raceTask.id, {
      login: account,
      machine: registeredMachine,
      snapshot: prepareSnapshot(raceTask, account, ADAPTERS, { timeoutMs: 60_000 }),
      expectedRevision: 1,
      expectedPauseEpoch: tokenBeforePauseRace,
    }, USER);
    // Owner hits pause right before Runner.launch sends `host.start`.
    reopened.setProjectPaused(projectId, true, USER);

    let hostStartCalls = 0;
    const stubPauseHost: RemoteHost = {
      async place(_runDir, localDir) {
        return collectPlacedFiles(localDir);
      },
      async start() {
        hostStartCalls += 1;
        return { code: 0, stdout: '', stderr: '', confirmed: true };
      },
      async state() {
        return { started: false, launcher_alive: false, pid_alive: false, marked: false, exit: 0, unknown: null };
      },
      async list() {
        return [];
      },
      async readRange() {
        return { bytes: Buffer.alloc(0), size: 0, mtime: 0 };
      },
      async stop() {},
      async artifacts() {
        return [];
      },
      async dropRun() {},
      connected() {
        return true;
      },
    };
    const runner = createRunner({
      ledger: reopened,
      connect: () => stubPauseHost,
      logins: memoryLogins({ [account.id]: account }, reopened),
      machines: memoryMachines({ [registeredMachine.id]: registeredMachine }),
      adapters: ADAPTERS,
      ...RUNNER_TUNED,
    });

    await runner.launch(runBeforePause);
    assert.equal(hostStartCalls, 0, '启动前暂停生效必须在 host.start 之前撤回');
    const withdrawn = reopened.getRun(runBeforePause.id);
    assert.equal(withdrawn.state, 'ended');
    assert.equal(withdrawn.exit_kind, 'lost');
    assert.match(withdrawn.error_json ?? '', /not_started|暂停/, '撤回记录须标明 not_started 暂停撤回原因');
  } finally {
    reopened.close();
  }

  // Verify open circuit breaker and single-interrupt uniqueness survive restart.
  const reopenedDb = new Db(ledgerPath, false, {}, { log: () => {} });
  try {
    const breakerRecord = createLedgerBreakerStore(reopenedDb.sqlite).read(scopeKey);
    assert.equal(breakerRecord?.state, 'open');
    assert.equal(breakerRecord?.generation, 1);

    const ntfStore = createLedgerNotificationStore(reopenedDb.sqlite);
    const router = createOutboxRouter(ntfStore, () => AT_MS + 1_000);
    const dupInterrupt = router.enqueueNotification({
      recipientKey: 'owner',
      event: { type: 'breaker_opened', scopeKey, breakerEpoch: 1 },
      payload: { project_id: projectId, reason: 'repeated_after_restart' },
      dedupeKey: `breaker:${scopeKey}:1:after-restart`,
    });
    assert.equal(dupInterrupt.status, 'suppressed_duplicate_epoch', '重启后同代次熔断不得二次发送未压制中断');
    assert.equal(dupInterrupt.record?.status, 'suppressed');
  } finally {
    reopenedDb.close();
  }
});

// ---------------------------------------------------------------------------
// 7. phase1-design.md §11 Fault 7: Old-package rollback (`ledger.before-v67.db`),
//    `restoreBackup` before/after-replace crashes, and Wiki `migrate-v66`
//    convergence & rerun idempotency on v67 / refusal on v68+
// ---------------------------------------------------------------------------

test('§11 故障 7：旧包副本 ledger.before-v67.db 回退与 restoreBackup 崩溃恢复，以及 Wiki migrate-v66 重跑幂等与 v68+ 拒绝', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'tycho-restore-wiki-fault7-'));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));

  // Build a real Git wiki repo for convergence/idempotency checks.
  const wikiRepo = join(root, 'wiki-repo');
  mkdirSync(wikiRepo, { recursive: true });
  git(wikiRepo, ['init', '-q', '-b', 'main']);
  mkdirSync(join(wikiRepo, 'env'), { recursive: true });
  writeFileSync(join(wikiRepo, 'env/ops.md'), '# Ops\n\n初始运维说明\n');
  git(wikiRepo, ['add', '-A']);
  git(wikiRepo, ['commit', '-q', '-m', 'init']);
  const initSha = git(wikiRepo, ['rev-parse', 'HEAD']);
  writeFileSync(join(wikiRepo, 'env/ops.md'), '# Ops\n\nv66 迁移后的运维说明\n');
  git(wikiRepo, ['add', '-A']);
  git(wikiRepo, ['commit', '-q', '-m', 'migrate v66']);
  const migratedSha = git(wikiRepo, ['rev-parse', 'HEAD']);

  // Seed an authentic v66 ledger with active work + wiki_vault + wiki_commit behind HEAD.
  const dataDir = join(root, 'data');
  mkdirSync(dataDir, { recursive: true });
  const liveLedgerPath = join(dataDir, 'ledger.db');
  {
    const conn = new DatabaseSync(liveLedgerPath);
    try {
      conn.exec('PRAGMA foreign_keys = ON');
      conn.exec(readSchemaV66Sql());
      conn.prepare('INSERT INTO project (id, created_at, name) VALUES (?, ?, ?)').run('p-v66', AT, 'OldV66');
      conn.prepare(
        `INSERT INTO task (id, created_at, project_id, title, goal, state, created_by)
         VALUES ('t-v66-q', ?, 'p-v66', '旧排队任务', '目标', 'queued', 'owner')`,
      ).run(AT);
      conn.prepare(
        `INSERT INTO message (id, created_at, channel, external_id, direction, actor, text, state, at, project_id)
         VALUES ('m-v66-open', ?, 'console', 'ext-v66-1', 'in', 'owner', '旧待处理消息', 'received', ?, 'p-v66')`,
      ).run(AT, AT);
      conn.prepare(
        `INSERT INTO outbox (id, created_at, channel, kind, payload_json, state, next_at)
         VALUES ('ob-v66-1', ?, 'wecom', 'markdown', '{"text":"pending"}', 'pending', ?)`,
      ).run(AT, AT);
      conn.prepare(
        `INSERT INTO wiki_vault (id, created_at, updated_at, name, repo_path, branch, published_commit, is_default)
         VALUES ('v-main', ?, ?, 'Main', ?, 'main', ?, 1)`,
      ).run(AT, AT, wikiRepo, initSha);
      conn.prepare(
        `INSERT INTO wiki_commit (vault_id, commit_sha, parent_sha, at, actor_ref, origin, operation_key, summary, paths_json)
         VALUES ('v-main', ?, ?, ?, 'migration', 'migrate-v66', 'v65-proposal:ops', '迁移收敛', '["env/ops.md"]')`,
      ).run(migratedSha, initSha, AT);
    } finally {
      conn.close();
    }
  }

  // Upgrade live ledger v66 → v67 via Db and verify `ledger.before-v67.db` is standalone v66.
  {
    const upgraded = openLedger(liveLedgerPath, { log: () => {} });
    upgraded.createProject({ name: 'v67 新增项目' }, USER);
    upgraded.close();
  }
  const beforeV67Path = join(dataDir, 'ledger.before-v67.db');
  assert.equal(existsSync(beforeV67Path), true);
  assert.equal(verifySnapshot(beforeV67Path).get('schema_version'), '66');
  {
    using preConn = new DatabaseSync(beforeV67Path, { readOnly: true });
    assert.equal(tableNames(preConn).includes('accepted_event'), false, 'ledger.before-v67.db 不含 v67 新表');
    assert.deepEqual(preConn.prepare('PRAGMA foreign_key_check').all(), []);
  }

  // Copy `ledger.before-v67.db` aside as our backup source before restore tests.
  const backupCopy = join(root, 'backup-v66.db');
  copyFileSync(beforeV67Path, backupCopy);

  // A v66 restore is allowed only in a separate location. The newly written project survives both faults.
  assert.throws(() => restoreBackup(dataDir,backupCopy), /旧版备份/);
  const recovery = join(root,'recovery');
  const restoredPath = join(recovery,'ledger.db');
  // 7A. A crash before replace leaves the recovery destination empty.
  assert.throws(
    () => restoreBackup(recovery, backupCopy, {
      beforeReplace() {
        throw new Error('injected crash before replace');
      },
    }),
    /injected crash before replace/,
  );
  assert.equal(existsSync(restoredPath), false);
  {
    const live = openLedger(liveLedgerPath);
    try {
      assert.equal(live.getRestore(), null, '替换前崩溃不留恢复标记');
      assert.ok(live.listProjects().some((p) => p.name === 'v67 新增项目'), '原 v67 账本完好保留');
    } finally {
      live.close();
    }
  }

  // 7B. `restoreBackup` crashes AFTER replace -> restored v66 copy is upgraded to v67 and sealed paused.
  assert.throws(
    () => restoreBackup(recovery, backupCopy, {
      afterReplace() {
        throw new Error('injected crash after replace');
      },
    }),
    /injected crash after replace/,
  );
  {
    const restored = openLedger(restoredPath);
    try {
      assert.equal(verifySnapshot(restoredPath).get('schema_version'), String(SCHEMA_VERSION));
      assert.equal(restored.dispatchConditions().paused, true, '恢复后必须处于暂停状态');
      assert.ok(restored.getRestore() !== null, '恢复后必须带 setting.restore 清点标记');
      assert.equal(restored.getTask('t-v66-q').state, 'held');
      assert.equal(restored.getMessage('m-v66-open').state, 'unverified');
      assert.equal(restored.outbox.listGivenUp().length, 1);
      // Unpausing before confirming restore is refused.
      assert.throws(() => restored.setPause(false, USER), /确认清点/);
      restored.abandonTask('t-v66-q', '演练放弃', USER);
      restored.confirmRestore(USER);
      restored.setPause(false, USER);
      assert.equal(restored.dispatchConditions().paused, false);
    } finally {
      restored.close();
    }
  }

  // 7C. Wiki `migrate-v66` convergence & rerun idempotency on current schema + explicit future refusal.
  const currentVer = String(SCHEMA_VERSION);
  const futureVer = String(SCHEMA_VERSION + 1);
  const awayRepo = `${wikiRepo}.away`;
  renameSync(wikiRepo, awayRepo);
  try {
    const missing = await runV66Migration({ dbPath: liveLedgerPath, log: () => {} });
    assert.equal(missing.status, 'needs_convergence');
    assert.equal(missing.schema_version, currentVer);
  } finally {
    renameSync(awayRepo, wikiRepo);
  }

  const converged = await runV66Migration({ dbPath: liveLedgerPath, log: () => {} });
  assert.equal(converged.status, 'done');
  assert.equal(converged.schema_version, currentVer);
  assert.deepEqual(converged.convergence.map((c) => c.action), ['converged']);

  const hashAfterConverge = ledgerBytesHash(liveLedgerPath);
  const rerun = await runV66Migration({ dbPath: liveLedgerPath, log: () => {} });
  assert.equal(rerun.status, 'already_migrated');
  assert.equal(rerun.schema_version, currentVer);
  assert.equal(ledgerBytesHash(liveLedgerPath), hashAfterConverge, 'Wiki migrate-v66 幂等重跑一字节不写');

  // Unknown future ledger (> SCHEMA_VERSION) refused with zero writes.
  const futurePath = join(root, `future-v${futureVer}.db`);
  copyFileSync(liveLedgerPath, futurePath);
  {
    using bump = new DatabaseSync(futurePath);
    bump.prepare("UPDATE setting SET value_json = ? WHERE key = 'schema_version'").run(futureVer);
  }
  const futureHash = ledgerBytesHash(futurePath);
  const planFuture = await planV66Migration({ dbPath: futurePath, log: () => {} });
  assert.equal(planFuture.status, 'unsupported');
  assert.equal(planFuture.schema_version, futureVer);
  const runFuture = await runV66Migration({ dbPath: futurePath, log: () => {} });
  assert.equal(runFuture.status, 'unsupported');
  assert.equal(ledgerBytesHash(futurePath), futureHash, '拒绝未来版本时账本零写入');
  assert.ok(SCHEMA_VERSION >= 67);
});

// ---------------------------------------------------------------------------
// 8. Isolated-copy rehearsal script safety guardrails & 14-point GO verdict
// ---------------------------------------------------------------------------

test('隔离副本演练脚本：严格拒绝默认生产路径/TYCHO_DATA/在线数据目录/原地改写，并在独立样本副本上跑通 14 项 GO 判据', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'tycho-rehearse-script-test-'));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));

  const fakeHome = join(root, 'fake-home');
  const defaultProdDir = join(fakeHome, '.tycho');
  const customDataDir = join(root, 'custom-prod-data');
  const liveDir = join(root, 'live-dir');
  const sampleDir = join(root, 'sample-v66');
  const workDir = join(root, 'isolated-workdir');
  mkdirSync(defaultProdDir, { recursive: true });
  mkdirSync(customDataDir, { recursive: true });
  mkdirSync(liveDir, { recursive: true });
  mkdirSync(sampleDir, { recursive: true });

  const prodCopy = join(defaultProdDir, 'ledger.db');
  const customCopy = join(customDataDir, 'ledger.db');
  const liveCopy = join(liveDir, 'ledger.db');
  const sampleCopy = join(sampleDir, 'v66-copy.db');

  // Seed a rich v66 fixture ledger copy covering skills, narrow run metadata, reports, files,
  // legacy pushes, historical project_ask playback, retired open deliver_project_message cards,
  // and answered/task-bound/unknown approvals.
  {
    const conn = new DatabaseSync(sampleCopy);
    try {
      conn.exec('PRAGMA foreign_keys = ON');
      conn.exec(readSchemaV66Sql());
      conn.prepare('INSERT INTO project (id, created_at, name, login_mode) VALUES (?, ?, ?, ?)').run('p-s1', AT, 'SampleAlpha', 'all');
      conn.prepare(
        `INSERT INTO project_lead (id, created_at, updated_at, project_id, name, last_active_at)
         VALUES ('lead-s1', ?, ?, 'p-s1', 'kernel', ?)`,
      ).run(AT, AT, AT);
      conn.prepare(
        `INSERT INTO machine (id, uid, created_at, updated_at, host, node_id)
         VALUES ('mac-s1', 'uid-mac-s1', ?, ?, 'host-s1', 'node-s1')`,
      ).run(AT, AT);
      conn.prepare(
        `INSERT INTO task (id, created_at, project_id, lead_id, title, goal, state, created_by, skills_json)
         VALUES ('task-s1', ?, 'p-s1', 'lead-s1', 'SampleTask', 'Goal', 'done', 'owner', '["skill-a"]')`,
      ).run(AT);
      conn.prepare(
        `INSERT INTO run (id, created_at, task_id, task_revision, host, state, exit_code, exit_kind, started_at, ended_at, marker, role_id, role_name, tier, executor, receipt_json, artifacts_json, snapshot_json)
         VALUES ('run-s1', ?, 'task-s1', 1, 'host-s1', 'ended', 0, 'completed', ?, ?, 'tycho-run:s1', 'implement', '实现', 'standard', 'codex', ?, ?, ?)`,
      ).run(
        AT,
        AT,
        '2026-12-08T02:01:00.000Z',
        JSON.stringify({ status: 'done', summary: 'done', artifacts: [{ kind: 'report', ref: 'r.md' }] }),
        JSON.stringify([{ name: 'r.md', sha256: 'a'.repeat(64), bytes: 12 }]),
        JSON.stringify({ brief: 'v66 brief payload', tier: 'standard', executor: 'codex' }),
      );
      conn.prepare(
        `INSERT INTO change (id, created_at, at, actor, task_id, run_id, action, detail_json)
         VALUES ('ch-rep-1', ?, ?, 'runner', 'task-s1', 'run-s1', 'run.report', ?)`,
      ).run(AT, AT, JSON.stringify({ text: 'report text', complete: true }));
      conn.prepare(
        `INSERT INTO project_file (id, project_id, name, mime, size, sha256, kind, origin, created_at, updated_at, retention)
         VALUES ('pf-1', 'p-s1', 'spec.md', 'text/markdown', 42, ?, 'doc', 'owner', ?, ?, 'project')`,
      ).run('b'.repeat(64), AT, AT);
      conn.prepare(
        `INSERT INTO message (id, created_at, channel, external_id, direction, actor, text, state, at, project_id)
         VALUES ('msg-ask-1', ?, 'project_ask', 'ext-ask-1', 'in', 'other', '历史问询', 'processed', ?, 'p-s1')`,
      ).run(AT, AT);
      conn.prepare(
        `INSERT INTO push (id, created_at, key, level, kind, project_id, payload_json, state)
         VALUES ('push-legacy-1', ?, 'k-legacy-1', 'result', 'done', 'p-s1', '{"ok":true}', 'sent')`,
      ).run(AT);
      conn.prepare(
        `INSERT INTO approval (id, created_at, task_id, project_id, title, questions_json, state, action_json)
         VALUES ('ap-retire-s1', ?, NULL, 'p-s1', '退役卡', '[]', 'open', '{"kind":"deliver_project_message"}')`,
      ).run(AT);
      conn.prepare(
        `INSERT INTO approval (id, created_at, task_id, project_id, title, questions_json, state, decided_at, answers_json, action_json)
         VALUES ('ap-answered-s1', ?, NULL, 'p-s1', '已答卡', '[]', 'answered', ?, '["好"]', '{"kind":"deliver_project_message"}')`,
      ).run(AT, AT);
    } finally {
      conn.close();
    }
  }
  copyFileSync(sampleCopy, prodCopy);
  copyFileSync(sampleCopy, customCopy);
  copyFileSync(sampleCopy, liveCopy);
  writeFileSync(join(liveDir, 'lock'), '{"pid":1}');

  const testEnv = { TYCHO_DATA: customDataDir };

  // Safety refusals.
  assert.throws(() => validateRehearsalPaths({ workdir: workDir, env: testEnv, homeDir: fakeHome }), RehearsalSafetyError);
  assert.throws(() => validateRehearsalPaths({ source: sampleCopy, env: testEnv, homeDir: fakeHome }), RehearsalSafetyError);
  assert.throws(
    () => validateRehearsalPaths({ source: prodCopy, workdir: workDir, env: testEnv, homeDir: fakeHome }),
    /拒绝操作生产或默认目录/,
  );
  assert.throws(
    () => validateRehearsalPaths({ source: customCopy, workdir: workDir, env: testEnv, homeDir: fakeHome }),
    /拒绝操作生产或默认目录/,
  );
  assert.throws(
    () => validateRehearsalPaths({ source: liveCopy, workdir: workDir, env: testEnv, homeDir: fakeHome }),
    /疑似在线数据目录/,
  );
  assert.throws(
    () => validateRehearsalPaths({ source: sampleCopy, workdir: sampleDir, env: testEnv, homeDir: fakeHome }),
    /拒绝原地或重叠目录/,
  );
  const nonEmptyWorkdir = join(root, 'non-empty-wd');
  mkdirSync(nonEmptyWorkdir, { recursive: true });
  writeFileSync(join(nonEmptyWorkdir, 'existing.txt'), 'nope');
  assert.throws(
    () => validateRehearsalPaths({ source: sampleCopy, workdir: nonEmptyWorkdir, env: testEnv, homeDir: fakeHome }),
    /空目录/,
  );

  // Full isolated 14-point rehearsal on the explicit v66 copy.
  const { report, reportJsonPath, reportMdPath } = await rehearseLedgerV67({
    source: sampleCopy,
    workdir: workDir,
    samples: 5,
    label: 'fixture',
    env: {},
    homeDir: fakeHome,
  });

  assert.equal(report.verdict, 'GO', JSON.stringify(report.checks.filter((c) => c.status !== 'pass'), null, 2));
  assert.equal(report.checks.length, 14);
  assert.equal(report.passed_count, 14);
  assert.equal(report.failed_count, 0);
  assert.equal(report.source.untouched, true);
  assert.equal(report.scale.retired_approvals_closed, 1);
  assert.equal(existsSync(reportJsonPath), true);
  assert.equal(existsSync(reportMdPath), true);

  // Reports must be redacted (no raw secret/host home paths or project names leaked).
  const jsonText = readFileSync(reportJsonPath, 'utf8');
  const mdText = readFileSync(reportMdPath, 'utf8');
  assert.equal(jsonText.includes('SampleAlpha'), false, '脱敏报告不得泄露项目名');
  assert.equal(jsonText.includes(fakeHome), false, '脱敏报告不得泄露用户主目录路径');
  assert.equal(mdText.includes(`# Ledger v66 → v${SCHEMA_VERSION} 隔离副本演练报告（GO）`), true);
});
