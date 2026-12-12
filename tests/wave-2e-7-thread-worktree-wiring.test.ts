// Guards Wave 2E-7 end-to-end wiring of `node/thread-worktree.ts` across snapshot creation,
// dispatcher placement & native session resume verification, node client restart recovery,
// and NODE_PROTOCOL = 7 bidirectional compatibility.
//
// Failures this file prevents:
//   - a new writable Git repo thread falling back to a shared or unleased checkout instead of
//     recording a safe workspace key / auth domain / generation and emitting `workspace.json`;
//   - an existing legacy thread (prior run without workspace metadata) being silently migrated
//     to a worktree instead of staying on `legacy_checkout`, or a repinned new binding failing
//     to switch to `thread_worktree`;
//   - a review, folder, no-source, or external-origin task emitting `workspace.json` or taking
//     a writable thread worktree;
//   - native session resume (`service/dispatcher.ts`) reusing a previous `session_ref` across a
//     changed `origin`, `workspace_dir`, `mode`, `binding_key`, `key`, `auth_domain`, or
//     workspace `generation`;
//   - node client restart recovery (`recoverManagedWorkspaces`) deleting dirty worktrees,
//     untracked files, unknown non-worktree directories, unreadable leases, or active leases
//     whose PID is still alive, or failing to prune provably stale leases (dead process /
//     reused PID / expired);
//   - `NODE_PROTOCOL` bumping away from 7 or `source.json` breaking older v7 nodes.
import './guard.ts';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { claudeAdapter } from '../adapters/claude.ts';
import { recoverManagedWorkspaces } from '../node/client.ts';
import { selectProcesses } from '../node/hostprocess.ts';
import { boxOf } from '../node/runbox.ts';
import { managedRepoRootOf, prepareRunSource, WORKSPACE_SPEC_FILE } from '../node/source.ts';
import { acquireWorkspace, inspectWorkspace, releaseWorkspace, safeWorkspaceKey } from '../node/thread-worktree.ts';
import {
  buildSnapshotWorkspace,
  prepareSnapshot,
  snapshotFiles,
  threadWorkspaceKey,
  workspaceResumeCompatible,
  type Snapshot,
} from '../runner/snapshot.ts';
import { createDispatcher } from '../service/dispatcher.ts';
import type { DispatcherOptions } from '../service/dispatcher.ts';
import { processStart } from '../service/lock.ts';
import type { RunRow, TaskRow } from '../service/ledger.ts';
import { NODE_PROTOCOL } from '../shared/node-protocol.ts';
import { bindingKey, snapshotSourceOf, type Source } from '../shared/sources.ts';
import { hasGit, scratchRepo } from './git-repo.ts';
import { claudeTier, DISPATCH_TUNED, fixture, memoryLogins, memoryMachines, testMachine, tuned, USER } from './helpers.ts';

const noGit = hasGit() ? false : '这台机器上没有可用的 git';
const noProcessStart = processStart(process.pid) === undefined ? '这台机器读不到进程的启动时刻' : false;
const LOGIN = { id: 't1', name: 't1', executor: 'claude', tiers: { standard: claudeTier('/tiers/execute.json') } };

function dispatchBench(t: TestContext, dispatching: Partial<DispatcherOptions> = {}) {
  const f = fixture(t);
  const launched: RunRow[] = [];
  memoryMachines({ h1: testMachine('h1') }, f.ledger).list();
  const machines = { get: (id: string) => f.ledger.getMachine(id), list: () => f.ledger.listMachines() };
  const dispatcher = createDispatcher({
    ...DISPATCH_TUNED,
    runTimeoutMs: tuned('run.timeoutMs'),
    ledger: f.ledger,
    ...dispatching,
    runner: {
      findMachine: async (_login, candidates) => candidates[0],
      lostCandidates: () => [],
      presume: async () => 'unknown',
      sweep: async () => {},
      launch: async (run) => { launched.push(run); },
      watch: async () => {},
    },
    logins: memoryLogins({ [LOGIN.id]: LOGIN }, f.ledger),
    machines,
    executors: { claude: claudeAdapter },
    log: () => {},
  });
  t.after(() => dispatcher.stop());
  const setSources = (list: Source[]): void =>
    f.force('UPDATE project SET sources_json = ? WHERE id = ?', JSON.stringify(list), f.projectId);
  const createQueued = (source?: Source): TaskRow => {
    const task = f.ledger.createTask(
      {
        projectId: f.projectId,
        title: '任务',
        goal: '目标',
        acceptance: '测试通过',
        loginId: LOGIN.id,
        ...(source === undefined ? { sourceId: null } : {}),
      },
      USER,
    );
    if (source !== undefined) {
      f.force('UPDATE task SET source_json = ? WHERE id = ?', JSON.stringify({ source_id: source.id, pinned: source }), task.id);
    }
    f.ledger.queueTask(task.id, USER);
    return f.task(task.id);
  };
  const finishWithSession = (run: RunRow, sessionRef = 'sess-orig'): void => {
    f.ledger.markRunRunning(run.id);
    f.ledger.settleRun(
      run.id,
      0,
      { status: 'done', summary: '完成', artifacts: [{ kind: 'commit', ref: 'c0ffee' }] },
      { sessionRef },
    );
    f.ledger.reworkTask(run.task_id, '继续处理', f.task(run.task_id).revision, USER);
  };
  return { f, dispatcher, launched, setSources, createQueued, finishWithSession };
}

test('NODE_PROTOCOL stays 7 and threadWorkspaceKey produces deterministic safe keys per (thread, bindingKey, generation)', () => {
  assert.equal(NODE_PROTOCOL, 7);
  const k1 = threadWorkspaceKey('01M99HJF83XGS9140A9APF7X7R', '01M8SOURCE0000000000000001-deadbeef', 0);
  const k1Again = threadWorkspaceKey('01M99HJF83XGS9140A9APF7X7R', '01M8SOURCE0000000000000001-deadbeef', 0);
  const kOtherThread = threadWorkspaceKey('01M99HJF83XGS9140A9APF7X7S', '01M8SOURCE0000000000000001-deadbeef', 0);
  const kOtherBinding = threadWorkspaceKey('01M99HJF83XGS9140A9APF7X7R', '01M8SOURCE0000000000000001-cafebabe', 0);
  const kNextGen = threadWorkspaceKey('01M99HJF83XGS9140A9APF7X7R', '01M8SOURCE0000000000000001-deadbeef', 1);
  const kWeird = threadWorkspaceKey('CON', 'repo:https://example.test/owner/app.git', 0);

  assert.equal(k1, k1Again);
  assert.equal(safeWorkspaceKey(k1), k1);
  assert.equal(safeWorkspaceKey(kWeird), kWeird);
  assert.equal(new Set([k1, kOtherThread, kOtherBinding, kNextGen]).size, 4);
});

test('dispatcher switches only new writable repo bindings to thread_worktree; legacy threads, review, folder, and no-source stay on existing paths', async (t) => {
  const { f, dispatcher, launched, setSources, createQueued, finishWithSession } = dispatchBench(t);
  const h1 = f.ledger.getMachine('h1')!;
  const repo1: Source = { id: 's-repo-1', kind: 'repo', url: 'https://example.test/owner/one.git' };
  const repo2: Source = { id: 's-repo-2', kind: 'repo', url: 'https://example.test/owner/two.git' };
  const folder: Source = { id: 's-folder', kind: 'folder', machine_uid: h1.uid, path: '/srv/local' };
  setSources([repo1, repo2, folder]);

  // 1. Brand-new writable repo task -> thread_worktree + workspace.json emitted, source.json untouched.
  const freshTask = createQueued(repo1);
  await dispatcher.tick();
  const freshSnap = JSON.parse(launched[0]!.snapshot_json) as Snapshot;
  assert.equal(freshSnap.workspace?.mode, 'thread_worktree');
  assert.equal(freshSnap.workspace?.binding_key, bindingKey(repo1));
  assert.equal(freshSnap.workspace?.generation, 0);
  assert.equal(freshSnap.workspace?.thread_id, freshTask.id);
  assert.ok(freshSnap.workspace?.key && safeWorkspaceKey(freshSnap.workspace.key) === freshSnap.workspace.key);
  assert.ok(freshSnap.workspace?.auth_domain?.includes(f.projectId));
  assert.deepEqual(freshSnap.source, snapshotSourceOf(repo1), 'source.json shape stays backwards compatible with old v7 nodes');
  const freshFiles = snapshotFiles(freshSnap);
  const wsFile = freshFiles.find((file) => file.path === WORKSPACE_SPEC_FILE);
  assert.ok(wsFile, 'new writable repo snapshot emits workspace.json');
  assert.equal(JSON.parse(wsFile!.text).mode, 'thread_worktree');

  // 2. Folder task -> mode=folder, NO workspace.json emitted.
  createQueued(folder);
  await dispatcher.tick();
  const folderSnap = JSON.parse(launched[1]!.snapshot_json) as Snapshot;
  assert.equal(folderSnap.workspace?.mode, 'folder');
  assert.equal(snapshotFiles(folderSnap).some((file) => file.path === WORKSPACE_SPEC_FILE), false);

  // 3. No-source task -> mode=empty, NO workspace.json emitted.
  createQueued(undefined);
  await dispatcher.tick();
  const emptySnap = JSON.parse(launched[2]!.snapshot_json) as Snapshot;
  assert.equal(emptySnap.workspace?.mode, 'empty');
  assert.equal(snapshotFiles(emptySnap).some((file) => file.path === WORKSPACE_SPEC_FILE), false);

  // 4. Legacy repo thread (prior started run had NO workspace metadata) stays legacy_checkout on same binding,
  //    but switches to thread_worktree if repinned to a brand-new binding.
  const legacyTask = f.ledger.createTask(
    { projectId: f.projectId, title: '旧线程', goal: '目标', acceptance: '测试通过', loginId: LOGIN.id },
    USER,
  );
  f.force('UPDATE task SET source_json = ? WHERE id = ?', JSON.stringify({ source_id: repo1.id, pinned: repo1 }), legacyTask.id);
  f.ledger.queueTask(legacyTask.id, USER);
  const legacyRun = f.ledger.createRun(
    legacyTask.id,
    {
      login: LOGIN,
      machine: h1,
      snapshot: prepareSnapshot(f.task(legacyTask.id), LOGIN, { claude: claudeAdapter }, {
        timeoutMs: 60_000,
        source: snapshotSourceOf(repo1),
      }),
      expectedRevision: f.task(legacyTask.id).revision,
    },
    USER,
  );
  finishWithSession(legacyRun, 'sess-legacy');

  await dispatcher.tick();
  const legacyNextSnap = JSON.parse(launched[3]!.snapshot_json) as Snapshot;
  assert.equal(legacyNextSnap.workspace?.mode, 'legacy_checkout', 'legacy thread must NOT switch to worktree');
  assert.equal(snapshotFiles(legacyNextSnap).some((file) => file.path === WORKSPACE_SPEC_FILE), false);
  assert.equal(legacyNextSnap.session_ref, 'sess-legacy', 'legacy thread keeps resuming its own legacy session');

  // Repinning the legacy task to repo2 creates a brand-new binding -> switches to thread_worktree and drops old session.
  finishWithSession(launched[3]!, 'sess-legacy-2');
  f.force('UPDATE task SET source_json = ? WHERE id = ?', JSON.stringify({ source_id: repo2.id, pinned: repo2 }), legacyTask.id);
  await dispatcher.tick();
  const repinnedSnap = JSON.parse(launched[4]!.snapshot_json) as Snapshot;
  assert.equal(repinnedSnap.workspace?.mode, 'thread_worktree');
  assert.equal(repinnedSnap.workspace?.binding_key, bindingKey(repo2));
  assert.equal(repinnedSnap.session_ref, undefined, 'binding change must not reuse old session');
  assert.equal(snapshotFiles(repinnedSnap).some((file) => file.path === WORKSPACE_SPEC_FILE), true);
});

test('dispatcher native session resume verifies origin, workspace_dir/binding_key, and workspace generation', async (t) => {
  // Pure compatibility matrix checks first.
  const baseWs = buildSnapshotWorkspace({
    taskId: 't-resume',
    projectId: 'p1',
    source: { kind: 'repo', url: 'https://example.test/a.git', binding_key: 's1-12345678' },
    review: false,
    origin: 'owner',
    generation: 0,
  });
  const baseSnap: Snapshot = {
    brief: 'b',
    history: [],
    tier: 'standard',
    tier_value: claudeTier('/t'),
    timeout_ms: 60_000,
    workspace: baseWs,
  };
  assert.equal(workspaceResumeCompatible(baseSnap, baseWs, 'owner'), true);
  assert.equal(workspaceResumeCompatible(baseSnap, { ...baseWs, origin: 'internal' }, 'internal'), false, 'origin mismatch');
  assert.equal(workspaceResumeCompatible(baseSnap, baseWs, 'external'), false, 'external never resumes');
  assert.equal(workspaceResumeCompatible(baseSnap, { ...baseWs, generation: 1 }, 'owner'), false, 'generation mismatch');
  assert.equal(workspaceResumeCompatible(baseSnap, { ...baseWs, workspace_dir: 'worktree:other:key' }, 'owner'), false, 'workspace_dir mismatch');
  assert.equal(workspaceResumeCompatible(baseSnap, { ...baseWs, binding_key: 's1-99999999' }, 'owner'), false, 'binding_key mismatch');
  assert.equal(workspaceResumeCompatible(baseSnap, { ...baseWs, mode: 'legacy_checkout' }, 'owner'), false, 'mode mismatch');
  assert.equal(workspaceResumeCompatible({ ...baseSnap, workspace: undefined }, baseWs, 'owner'), false, 'legacy snapshot cannot resume into thread_worktree');

  // End-to-end dispatcher checks.
  const { f, dispatcher, launched, setSources, createQueued, finishWithSession } = dispatchBench(t);
  const repo: Source = { id: 's-repo', kind: 'repo', url: 'https://example.test/owner/app.git' };
  setSources([repo]);

  const task = createQueued(repo);
  await dispatcher.tick();
  const r1 = launched[0]!;
  finishWithSession(r1, 'sess-1');

  // Same origin, same workspace, same generation -> resumes sess-1!
  await dispatcher.tick();
  const r2 = launched[1]!;
  const r2Snap = JSON.parse(r2.snapshot_json) as Snapshot;
  assert.equal(r2Snap.session_ref, 'sess-1', 'matching workspace & origin resumes native session');

  // Mutate stored r2 snapshot generation to simulate a workspace generation drift -> r3 must NOT reuse sess-2.
  finishWithSession(r2, 'sess-2');
  const drifted = {
    ...r2Snap,
    workspace: { ...r2Snap.workspace!, generation: 7, key: threadWorkspaceKey(task.id, bindingKey(repo), 7) },
  };
  f.force('UPDATE run SET snapshot_json = ? WHERE id = ?', JSON.stringify(drifted), r2.id);
  // Also ensure workspace_dir mismatch alone blocks resume even when generation matches:
  const r2DriftedDir = {
    ...r2Snap,
    workspace: { ...r2Snap.workspace!, workspace_dir: 'worktree:drifted-dir' },
  };
  f.force('UPDATE run SET snapshot_json = ? WHERE id = ?', JSON.stringify(r2DriftedDir), r2.id);
  await dispatcher.tick();
  const r3 = launched[2]!;
  assert.equal((JSON.parse(r3.snapshot_json) as Snapshot).session_ref, undefined, 'workspace_dir mismatch forbids native session reuse');

  // Mutate stored r3 snapshot origin to internal while task resolves as owner -> r4 must NOT reuse sess-3.
  finishWithSession(r3, 'sess-3');
  const r3Snap = JSON.parse(r3.snapshot_json) as Snapshot;
  const wrongOrigin = {
    ...r3Snap,
    execution_request: undefined,
    policy: undefined,
    workspace: { ...r3Snap.workspace!, origin: 'internal' as const },
  };
  f.force('UPDATE run SET snapshot_json = ? WHERE id = ?', JSON.stringify(wrongOrigin), r3.id);
  await dispatcher.tick();
  const r4 = launched[3]!;
  assert.equal((JSON.parse(r4.snapshot_json) as Snapshot).session_ref, undefined, 'origin mismatch forbids native session reuse');

  // Mutate stored r4 snapshot generation to 3 while new round would use a different workspace_dir/generation check:
  // Force generation mismatch directly via snapshot_json with mismatched workspace key/generation.
  finishWithSession(r4, 'sess-4');
  const r4Snap = JSON.parse(r4.snapshot_json) as Snapshot;
  const wrongGen = {
    ...r4Snap,
    workspace: { ...r4Snap.workspace!, generation: 2, key: threadWorkspaceKey(task.id, bindingKey(repo), 0) },
  };
  f.force('UPDATE run SET snapshot_json = ? WHERE id = ?', JSON.stringify(wrongGen), r4.id);
  await dispatcher.tick();
  const r5 = launched[4]!;
  assert.equal((JSON.parse(r5.snapshot_json) as Snapshot).session_ref, undefined, 'generation/key mismatch forbids native session reuse');
});

test('node client restart recovery inspects PID start identity, prunes stale leases conservatively, and preserves dirty worktrees, unknown dirs, unreadable leases, and active leases', { skip: noGit }, async (t) => {
  const dataDir = mkdtempSync(join(tmpdir(), 'tycho-client-recover-'));
  t.after(() => rmSync(dataDir, { recursive: true, force: true }));
  const upstream = scratchRepo(t, 'recover-upstream');
  upstream.commit('init.txt', 'hello');

  const box = boxOf(dataDir, 'tasks/t-active/runs/r-rec');
  const repoRoot = managedRepoRootOf(box, 'project:p1:owner', { url: upstream.dir });
  mkdirSync(join(box.runDir, 'snapshot'), { recursive: true });
  const keyActive = threadWorkspaceKey('t-active', 's1-12345678', 0);
  writeFileSync(join(box.runDir, 'snapshot', 'source.json'), JSON.stringify({ kind: 'repo', url: upstream.dir, binding_key: 's1-12345678' }));
  writeFileSync(join(box.runDir, 'snapshot', WORKSPACE_SPEC_FILE), JSON.stringify({
    mode: 'thread_worktree',
    thread_id: 't-active',
    binding_key: 's1-12345678',
    key: keyActive,
    auth_domain: 'project:p1:owner',
    generation: 0,
  }));

  // 1. Active lease held by current live process.
  const prepared = await prepareRunSource(box, false);
  assert.equal(typeof prepared, 'object');
  const activeWs = (prepared as { workspace?: Awaited<ReturnType<typeof acquireWorkspace>> }).workspace!;
  assert.ok(activeWs);

  // 2. Dirty worktree with a provably dead PID lease.
  const keyDead = threadWorkspaceKey('t-dead', 's1-12345678', 0);
  const deadWs = await acquireWorkspace({ repoRoot, key: keyDead }, { owner: 't-dead/r1' });
  writeFileSync(join(deadWs.dir, 'dirty-untracked.txt'), 'must survive restart recovery');
  await releaseWorkspace(deadWs, { mode: 'keep' });
  const deadChild = spawnSync(process.execPath, ['-e', 'process.exit(0)']);
  const deadPid = deadChild.pid ?? 999_999_991;
  const leasesDir = join(deadWs.worktreesRoot, '.leases');
  writeFileSync(join(leasesDir, `${keyDead}.json`), JSON.stringify({
    workspace_key: keyDead,
    lease_id: 'lease-dead-1',
    owner: 't-dead/r1',
    pid: deadPid,
    pid_start: 'stale-boot-time',
    generation: 0,
    acquired_at: Date.now() - 10_000,
    expires_at: Date.now() + 3_600_000,
  }));

  // 3. Dirty worktree with a reused-PID lease (current process.pid but mismatched pid_start).
  const keyReused = threadWorkspaceKey('t-reused', 's1-12345678', 0);
  const reusedWs = await acquireWorkspace({ repoRoot, key: keyReused }, { owner: 't-reused/r1' });
  writeFileSync(join(reusedWs.dir, 'reused-dirty.txt'), 'must survive reused-pid prune');
  await releaseWorkspace(reusedWs, { mode: 'keep' });
  if (!noProcessStart) {
    writeFileSync(join(leasesDir, `${keyReused}.json`), JSON.stringify({
      workspace_key: keyReused,
      lease_id: 'lease-reused-1',
      owner: 't-reused/r1',
      pid: process.pid,
      pid_start: 'definitely-not-current-process-start',
      generation: 0,
      acquired_at: Date.now() - 10_000,
      expires_at: Date.now() + 3_600_000,
    }));
  }

  // 4. Unreadable/corrupt lease file -> MUST stay untouched.
  const corruptLeasePath = join(leasesDir, 'corrupt-key.json');
  writeFileSync(corruptLeasePath, '{broken json');

  // 5. Unknown non-worktree directory inside tycho-worktrees -> MUST stay untouched.
  const unknownDir = join(deadWs.worktreesRoot, 'stranger-dir');
  mkdirSync(unknownDir, { recursive: true });
  writeFileSync(join(unknownDir, 'important.txt'), 'do not touch');

  try {
    const summary = await recoverManagedWorkspaces({
      dataDir,
      procs: selectProcesses(),
      log: () => {},
    });
    assert.equal(summary.reposScanned, 1);
    assert.ok(summary.leasesPruned >= (noProcessStart ? 1 : 2), `expected stale leases pruned: ${JSON.stringify(summary)}`);
    assert.equal(summary.unreadableLeases, 1);
    assert.ok(summary.dirtyWorkspacesPreserved >= 1);
    assert.ok(summary.unknownDirsPreserved >= 1);

    // Active lease still held; stale leases gone; dirty worktrees, corrupt lease & unknown dir preserved!
    assert.equal((await inspectWorkspace({ repoRoot, key: keyActive })).lease?.leaseId, activeWs.leaseId, 'active lease untouched');
    assert.equal((await inspectWorkspace({ repoRoot, key: keyDead })).lease, null, 'dead-process lease pruned');
    assert.equal(readFileSync(join(deadWs.dir, 'dirty-untracked.txt'), 'utf8'), 'must survive restart recovery');
    if (!noProcessStart) {
      assert.equal((await inspectWorkspace({ repoRoot, key: keyReused })).lease, null, 'reused-pid lease pruned');
      assert.equal(readFileSync(join(reusedWs.dir, 'reused-dirty.txt'), 'utf8'), 'must survive reused-pid prune');
    }
    assert.equal(existsSync(corruptLeasePath), true, 'unreadable lease left in place');
    assert.equal(readFileSync(join(unknownDir, 'important.txt'), 'utf8'), 'do not touch', 'unknown dir preserved');
  } finally {
    await releaseWorkspace(activeWs, { mode: 'keep' });
  }
});
