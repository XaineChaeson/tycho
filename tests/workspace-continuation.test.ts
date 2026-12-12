// Prevent PR delivery from stranding a thread, admitting a foreign ref, or rewriting a
// previous Worker's index and files during restart, interrupted recovery or retention.
import './guard.ts';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { selectProcesses } from '../node/hostprocess.ts';
import { dropTaskCode, readExit, readLeft, readNotStarted } from '../node/runbox.ts';
import { prepareRunSource, readRunWorkspaceRef } from '../node/source.ts';
import { readSourceHead } from '../node/source-head.ts';
import { inspectWorkspace, pruneStaleLeases, releaseWorkspace } from '../node/thread-worktree.ts';
import { runWatch } from '../node/watch.ts';
import { recoverManagedWorkspaces } from '../node/workspace-recovery.ts';
import { threadWorkspaceKey } from '../runner/snapshot.ts';
import { roundCode } from '../service/review.ts';
import { bindingKey } from '../shared/sources.ts';
import { fixture, USER } from './helpers.ts';
import { git, scratchRepo } from './git-repo.ts';
import { machine, noGit, run, withSource } from './node-watch-fixture.ts';

const branch = 'fix/evidence';
const digest = (path: string) => createHash('sha256').update(readFileSync(path)).digest('hex');

async function delivered(t: TestContext, mode: 'switch' | 'stay' | 'local' | 'existing' = 'switch') {
  const m = machine(t);
  const origin = scratchRepo(t, 'pr-origin');
  const base = origin.commit('.gitignore', 'ignored\n');
  const f = fixture(t);
  const task = f.queuedTask().id;
  const pinned = { id: 's-pr', kind: 'repo' as const, url: origin.dir };
  const binding = bindingKey(pinned);
  const key = threadWorkspaceKey(task, binding);
  const spec = { mode: 'thread_worktree', thread_id: task, binding_key: binding, key, generation: 0, auth_domain: 'project:' + f.projectId + ':owner' };
  const registered = 'tycho/thread/' + key;
  const source = { kind: 'repo' as const, url: origin.dir, binding_key: binding };
  f.force('UPDATE project SET sources_json = ? WHERE id = ?', JSON.stringify([pinned]), f.projectId);
  f.force('UPDATE task SET source_json = ? WHERE id = ?', JSON.stringify({ source_id: pinned.id, pinned }), task);
  const input = { ...f.login, snapshot: { ...f.login.snapshot, source, workspace: spec } };
  const original = f.ledger.createRun(task, input, USER);
  f.ledger.markRunRunning(original.id);
  function boxFor(id: string) {
    const box = withSource(t, m, task, id, source);
    writeFileSync(join(box.runDir, 'snapshot', 'workspace.json'), JSON.stringify(spec));
    return box;
  }
  if (mode === 'existing') {
    const initial = await prepareRunSource(boxFor(run.r10), false);
    assert.ok(typeof initial !== 'string' && initial.workspace);
    assert.equal(git(['branch', branch], initial.cwd).code, 0);
    await releaseWorkspace(initial.workspace);
  }
  const first = boxFor(original.id);
  const worker = `
    const git = (...args) => require('node:child_process').execFileSync('git', args);
    const write = require('node:fs').writeFileSync;
    if ('${mode}' === 'existing') git('switch', '${branch}');
    else if ('${mode}' !== 'stay') git('switch', '-c', '${branch}');
    write('change', 'keep me');
    write('ignored', 'also keep me');
    git('add', 'change');
    git('commit', '-m', 'delivery');
    if ('${mode}' !== 'local') git('push', 'origin', 'HEAD:refs/heads/${branch}');
  `;
  assert.equal(await runWatch({ dataDir: m.dataDir, runDir: first.relative, round: 1,
    argv: [process.execPath, '-e', worker], env: {}, credentialVariable: null }), 0);
  assert.equal(readExit(first), 0, readFileSync(join(first.runDir, 'stderr.log'), 'utf8'));
  assert.equal(readLeft(first), 'none');
  const ref = readRunWorkspaceRef(first)!;
  const dir = ref.dir;
  function at(...args: string[]) {
    const answer = git(args, dir);
    assert.equal(answer.code, 0, answer.err);
    return answer.out.trim();
  }
  const head = at('rev-parse', 'HEAD');
  assert.notEqual(base, head);
  const observed = readSourceHead(first)!;
  assert.equal(observed.start, base);
  assert.equal(observed.head, head);
  assert.equal(observed.branch, mode === 'stay' ? registered : branch);
  if (mode !== 'local') {
    assert.equal(git(['rev-parse', branch], origin.dir).out.trim(), head);
    if (mode !== 'stay') assert.equal(observed.remote_head, head);
  }
  const state = () => [at('rev-parse', 'HEAD'), at('ls-files', '-s'), digest(at('rev-parse', '--absolute-git-dir') + '/index'),
    digest(join(dir, 'change')), digest(join(dir, 'ignored'))];
  const snapshot = state();
  const artifacts = [{ kind: 'commit' as const, ref: head }];
  const receipt = { status: 'done' as const, summary: '完成', artifacts: mode === 'local'
    ? artifacts : [...artifacts, { kind: 'branch' as const, ref: branch }] };
  f.ledger.settleRun(original.id, 0, receipt, { sourceHead: observed });
  assert.equal(f.task(task).state, 'ready');
  const ledger = f.open();
  const settled = ledger.listRuns(task)[0]!;
  assert.equal(roundCode(settled, source)?.commit, head);
  if (mode !== 'local') assert.equal(roundCode(settled, source)?.branch, branch);
  ledger.reworkTask(task, '继续处理', f.task(task).revision, USER);
  const next = boxFor(ledger.createRun(task, input, USER).id);
  return { task, spec, key, registered, m, first, next, boxFor, ref, at, head, base, state, snapshot, dir };
}

for (const mode of ['switch', 'stay', 'local'] as const) {
  test('真实 watch 提交结算后重启，第二轮同目录启动，保留提交、索引和文件 ' + mode, { skip: noGit }, async t => {
    const { task, key, registered, m, next, ref, at, head, state, snapshot } = await delivered(t, mode);
    await recoverManagedWorkspaces({ dataDir: m.dataDir });
    const marker = join(m.dataDir, 'started');
    const result = await m.start(task, next.runId, 2, { env: { TYCHO_FAKE_TOUCH: marker } });
    assert.equal(result, 0, readNotStarted(next)?.not_started ?? 'Worker 未启动');
    assert.equal(readExit(next), 0);
    assert.ok(existsSync(marker));
    assert.equal(readRunWorkspaceRef(next)?.dir, ref.dir);
    assert.equal(readSourceHead(next)?.start, head);
    assert.equal(at('symbolic-ref', '--short', 'HEAD'), registered);
    if (mode !== 'stay') assert.equal(at('rev-parse', branch), head);
    assert.deepEqual(state(), snapshot);
    assert.equal((await inspectWorkspace({ repoRoot: ref.repo_root, key })).lease, null);
    await dropTaskCode(m.dataDir, 'tasks/' + task, selectProcesses());
    await dropTaskCode(m.dataDir, 'tasks/' + task, selectProcesses());
    assert.ok(!existsSync(ref.dir));
    if (mode !== 'stay') assert.equal(git(['rev-parse', branch], ref.repo_root).out.trim(), head);
    assert.equal(git(['rev-parse', registered], ref.repo_root).out.trim(), head);
  });
}

test('既有分支即使从同一提交出发且已推送，也不能认领', { skip: noGit }, async t => {
  const { registered, next, at, base } = await delivered(t, 'existing');
  assert.match(String(await prepareRunSource(next, false)), /新建|已有|归属/);
  assert.equal(at('rev-parse', registered), base);
});

test('身份、结算、分支、占用或现场不符只拒绝本次取源，重复核实不动文件和引用', { skip: noGit }, async t => {
  const { task, spec, key, registered, m, next, first, ref, at, base, head, state, snapshot, dir } = await delivered(t);
  const check = async (reason: RegExp) => {
    const before = at('show-ref');
    const result = await prepareRunSource(next, false);
    assert.match(String(result), reason);
    assert.equal(at('show-ref'), before);
    assert.equal(at('symbolic-ref', '--short', 'HEAD'), branch);
    assert.equal((await inspectWorkspace({ repoRoot: ref.repo_root, key })).lease, null);
  };
  const alter = async (path: string, replacement: string, reason: RegExp) => {
    const saved = readFileSync(path);
    writeFileSync(path, replacement);
    try { await check(reason); } finally { writeFileSync(path, saved); }
  };
  const specPath = join(next.runDir, 'snapshot', 'workspace.json');
  for (const patch of [{ generation: 1 }, { thread_id: 'foreign' }, { auth_domain: 'project:other:owner' }, { binding_key: 'other' }]) {
    await alter(specPath, JSON.stringify({ ...spec, ...patch }), /绑定|授权|工作区/);
  }
  const taskRecord = join(first.taskDir, '.workspaces', key + '.json');
  const meta = join(ref.worktrees_root, '.meta', key + '.json');
  const runRef = join(first.procDir, 'workspace-ref.json');
  const sourceHead = join(first.procDir, 'source-head');
  for (const [file, patch] of [[taskRecord, { dir: m.dataDir }], [meta, { generation: 1 }],
    [meta, { repo_root: m.dataDir }], [runRef, { lease_id: 'other' }], [sourceHead, { head: base }], [sourceHead, { branch: 'other' }]] as const) {
    await alter(file, JSON.stringify({ ...JSON.parse(readFileSync(file, 'utf8')), ...patch }), /登记|代|核实|结算|身份/);
  }
  await alter(join(first.procDir, 'left'), 'unverified\n', /结算/);
  const exit = join(first.runDir, 'exit');
  renameSync(exit, exit + '.pending');
  await check(/结算/);
  renameSync(exit + '.pending', exit);
  const gitDir = at('rev-parse', '--absolute-git-dir');
  await alter(join(gitDir, 'gitdir'), join(m.dataDir, '.git'), /登记|身份|路径/);
  const leaseFile = join(ref.worktrees_root, '.leases', key + '.json');
  writeFileSync(leaseFile, '{');
  await check(/租约/);
  assert.equal(readFileSync(leaseFile, 'utf8'), '{');
  rmSync(leaseFile);
  const held = join(gitDir, 'index.lock');
  writeFileSync(held, 'other');
  await check(/Git 操作/);
  rmSync(held);
  const path = join(dir, 'change');
  writeFileSync(path, 'dirty');
  await check(/未提交/);
  assert.equal(readFileSync(path, 'utf8'), 'dirty');
  writeFileSync(path, 'keep me');
  const untracked = join(dir, 'untracked');
  writeFileSync(untracked, 'unknown');
  await check(/未跟踪/);
  rmSync(untracked);
  const other = join(m.dataDir, 'occupied');
  at('worktree', 'add', other, registered);
  await check(/占用/);
  // The divergent tip tracks a file that this checkout ignores. Checking out
  // that tip even briefly would overwrite it without a normal dirty warning.
  writeFileSync(join(other, 'ignored'), 'different content');
  for (const args of [['add', '-f', 'ignored'], ['commit', '-m', 'fork']]) {
    assert.equal(git(args, other).code, 0);
  }
  at('worktree', 'remove', other);
  await check(/分叉|快进|偏移/);
  assert.deepEqual(state(), snapshot);
  assert.equal(at('rev-parse', branch), head);
  await assert.rejects(dropTaskCode(m.dataDir, 'tasks/' + task, selectProcesses()), /分支/);
  at('switch', '-c', 'foreign-after-exit');
  assert.match(String(await prepareRunSource(next, false)), /归属/);
  assert.equal(at('symbolic-ref', '--short', 'HEAD'), 'foreign-after-exit');
});

test('登记引用已快进而 HEAD 尚未改回时可重入，同键竞争只允许一个租约', { skip: noGit }, async t => {
  const { key, registered, next, boxFor, at, base, head, state, snapshot } = await delivered(t);
  at('update-ref', 'refs/heads/' + registered, head, base);
  const both = await Promise.all([next, boxFor(run.r3)].map(box => prepareRunSource(box, false)));
  const winner = both.find(result => typeof result !== 'string');
  assert.ok(winner?.workspace, String(both));
  assert.match(String(both.find(result => typeof result === 'string')), /租约/);
  assert.equal(at('symbolic-ref', '--short', 'HEAD'), registered);
  const { repoRoot, expiresAt, leaseId } = winner.workspace;
  await pruneStaleLeases(repoRoot, { now: expiresAt + 1 });
  assert.equal((await inspectWorkspace({ repoRoot, key })).lease?.leaseId, leaseId);
  await releaseWorkspace(winner.workspace);
  const again = await prepareRunSource(boxFor(run.r4), false);
  assert.ok(typeof again !== 'string' && again.workspace);
  await releaseWorkspace(again.workspace);
  assert.deepEqual(state(), snapshot);
});

test('旧工作树仅在原分支复用，登记缺失或同名引用转指他处时拒绝', { skip: noGit }, async t => {
  const { next, first, key, ref, at, registered, head } = await delivered(t, 'stay');
  const meta = join(ref.worktrees_root, '.meta', key + '.json');
  const taskRecord = join(first.taskDir, '.workspaces', key + '.json');
  const old = JSON.parse(readFileSync(taskRecord, 'utf8'));
  delete old.auth_domain;
  delete old.run_id;
  writeFileSync(taskRecord, JSON.stringify(old));
  renameSync(meta, meta + '.saved');
  assert.match(String(await prepareRunSource(next, false)), /登记/);
  renameSync(meta + '.saved', meta);
  const result = await prepareRunSource(next, false);
  assert.ok(typeof result !== 'string' && result.workspace);
  await releaseWorkspace(result.workspace);
  at('branch', 'foreign', head);
  at('symbolic-ref', 'refs/heads/' + registered, 'refs/heads/foreign');
  assert.match(String(await prepareRunSource(next, false)), /间接引用/);
  assert.equal(at('rev-parse', 'foreign'), head);
});
