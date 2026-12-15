// Guards pure-remote PR/MR landing tasks created by `integrate_task` / `POST /api/tasks/:id/integrate`:
//
// Failures this file prevents:
// - a pure-remote PR/MR landing child task inheriting a repo checkout & `thread_worktree`,
//   blocking on `tycho-worktrees.lock` (300s timeout) or `.clone.lock` instead of running in an
//   empty task directory with zero checkout and zero lock wait;
// - a landing task misusing the project's default source when its parent had no source (`null`),
//   or silently falling back to another source when the parent's pinned source was removed/changed;
// - a landing task accepting a PR/MR URL belonging to a different repository ("错仓") or proceeding
//   after the project's pinned source was removed or edited;
// - host-managed GitHub token leaking to a GitLab landing run in a mixed-source project, or failing
//   to reach a legitimate github.com pure-remote landing run;
// - natural-language guessing bypassing worktrees on ordinary tasks, reviews, folder-source landing
//   tasks, or landing tasks lacking full PR/MR URL + full commit SHA proof;
// - revoking `integrate` grant, machine, pool, or login authorization after queuing a router-created
//   landing task still launching a run or silently switching machines;
// - head-changed (409), failed, unknown, missing-commit, non-hex-commit, or duplicate receipts
//   recording `task.integrate`, `merged` trigger fires, or `integrated` pushes more than once or
//   without a verified merge commit.
import './guard.ts';
import assert from 'node:assert/strict';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { claudeAdapter } from '../adapters/claude.ts';
import { DEFAULT_OUTPUT_POLICY } from '../node/capture.ts';
import { createOutputPool } from '../node/output-pool.ts';
import { boxOf, machineScope, readExit } from '../node/runbox.ts';
import { managedRepoRootOf, prepareRunSource, WORKSPACE_SPEC_FILE } from '../node/source.ts';
import { runWatch } from '../node/watch.ts';
import { snapshotFiles, writeSnapshot, type Snapshot } from '../runner/snapshot.ts';
import { createDispatcher, type DispatcherOptions } from '../service/dispatcher.ts';
import { createLandingTask, landableOf } from '../service/land.ts';
import { processStart } from '../service/lock.ts';
import type { RunRow } from '../service/ledger.ts';
import { createNodes } from '../service/nodes.ts';
import { createTools } from '../service/tools.ts';
import { comparePullRequestToRepo, isFullCommitSha, isMergedCommitRef, parsePullRequestUrl, parseRepoIdentity } from '../shared/pull-request.ts';
import { snapshotSourceOf, type Source } from '../shared/sources.ts';
import { consoleApp } from './console-helpers.ts';
import { hasGit } from './git-repo.ts';
import { accepting, claudeTier, DISPATCH_TUNED, fixture, memoryLogins, memoryMachines, NODES_TUNED, RUN_LIMIT_MS, testMachine, tuned, USER } from './helpers.ts';

const noGit = hasGit() ? false : '这台机器上没有可用的 git';
const LOGIN = { id: 't1', name: 't1', executor: 'claude', tiers: { standard: claudeTier('/tiers/execute.json') } };
const SRC_COMMIT = 'a'.repeat(40);
const OTHER_COMMIT = 'd'.repeat(40);
const MERGED_COMMIT = 'b'.repeat(40);
const GH_REPO_URL = 'git@github.com:acme/demo.git';
const GH_PR_URL = 'https://github.com/acme/demo/pull/245';
const GL_REPO_URL = 'git@gitlab.example.test:team/sub/service.git';
const GL_MR_URL = 'https://gitlab.example.test/team/sub/service/-/merge_requests/19';

interface ControlledMergeRequest {
  platform: 'github' | 'gitlab';
  target: string;
  repoFlag?: string;
  sha: string;
  args: string[];
  ghTokenPresent: boolean;
}

async function startControlledMergeServer(
  t: TestContext,
  handler: (req: ControlledMergeRequest) => { status: number; body: Record<string, unknown> },
): Promise<{ url: string; requests: ControlledMergeRequest[] }> {
  const requests: ControlledMergeRequest[] = [];
  const server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')) as ControlledMergeRequest;
    requests.push(parsed);
    const reply = handler(parsed);
    res.writeHead(reply.status, { 'content-type': 'application/json' });
    res.end(JSON.stringify(reply.body));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address();
  assert.ok(addr && typeof addr === 'object');
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
  return { url: `http://127.0.0.1:${addr.port}/merge`, requests };
}

function createFakeMergeBinDir(t: TestContext): string {
  const binDir = mkdtempSync(join(tmpdir(), 'tycho-fake-merge-bin-'));
  t.after(() => rmSync(binDir, { recursive: true, force: true }));

  const cliScript = (platform: 'github' | 'gitlab') => `#!/usr/bin/env node
const url = process.env.TYCHO_TEST_MERGE_API;
const args = process.argv.slice(2);
let target = '';
let sha = '';
let repoFlag = '';
for (let i = 0; i < args.length; i += 1) {
  const a = args[i];
  if (a === '--match-head-commit' || a === '--sha') { sha = args[++i] ?? ''; continue; }
  if (a === '-R' || a === '--repo') { repoFlag = args[++i] ?? ''; continue; }
  if (i >= 2 && !a.startsWith('-') && !target) target = a;
}
const res = await fetch(url, {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({
    platform: ${JSON.stringify(platform)},
    target,
    ...(repoFlag ? { repoFlag } : {}),
    sha,
    args,
    ghTokenPresent: Boolean(process.env.GH_TOKEN && process.env.GH_TOKEN.length > 0),
  }),
});
const data = await res.json();
if (!res.ok) {
  console.error(data.error || ('HTTP ' + res.status));
  process.exit(1);
}
console.log(JSON.stringify(data));
`;

  // Fake worker executor that reads brief.md, runs the real gh/glab command from brief.md,
  // verifies it is not inside a git worktree when pure-remote, and emits the receipt JSON.
  const workerScript = `#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const briefPath = process.env.TYCHO_TEST_BRIEF;
const outPath = process.env.TYCHO_TEST_RESULT;
const brief = readFileSync(briefPath, 'utf8');
const cwd = process.cwd();
const hasGit = existsSync(join(cwd, '.git'));
const mode = process.env.TYCHO_TEST_CLI || 'gh';

let cmd = '';
let cmdArgs = [];
if (mode === 'gh') {
  const m = brief.match(/gh pr merge (\\S+) --match-head-commit ([0-9a-f]+)/i);
  if (!m) throw new Error('brief missing gh pr merge command');
  cmd = 'gh';
  cmdArgs = ['pr', 'merge', m[1], '--match-head-commit', m[2]];
} else {
  const m = brief.match(/glab mr merge (\\S+) --sha ([0-9a-f]+)/i);
  if (!m) throw new Error('brief missing glab mr merge command');
  cmd = 'glab';
  cmdArgs = ['mr', 'merge', m[1], '--sha', m[2]];
}

let receipt;
try {
  const stdout = execFileSync(cmd, cmdArgs, { encoding: 'utf8', env: process.env });
  const data = JSON.parse(stdout.trim());
  if (data.unknown === true) {
    receipt = { status: 'done', summary: '远端返回未确认', artifacts: [{ kind: 'commit', ref: 'unknown' }] };
  } else {
    receipt = {
      status: 'done',
      summary: '已合入主线',
      artifacts: [{ kind: 'report', ref: 'merge.md' }, { kind: 'commit', ref: data.merge_commit_sha }],
    };
  }
} catch (err) {
  const stderr = String(err.stderr || err.message || 'merge failed').trim();
  receipt = { status: 'done', summary: stderr, artifacts: [{ kind: 'report', ref: 'merge.md' }] };
}
writeFileSync(outPath, JSON.stringify({ cwd, hasGit, receipt, ghToken: process.env.GH_TOKEN ?? null }));
`;

  const ghPath = join(binDir, 'gh');
  const glabPath = join(binDir, 'glab');
  const workerPath = join(binDir, 'fake-merge-worker.mjs');
  writeFileSync(ghPath, cliScript('github'), { mode: 0o755 });
  writeFileSync(glabPath, cliScript('gitlab'), { mode: 0o755 });
  writeFileSync(workerPath, workerScript, { mode: 0o755 });
  chmodSync(ghPath, 0o755);
  chmodSync(glabPath, 0o755);
  chmodSync(workerPath, 0o755);
  return binDir;
}

function setupBench(t: TestContext, machineIds = ['h1'], dispatchOpts: Partial<DispatcherOptions> = {}) {
  const f = fixture(t);
  const launched: RunRow[] = [];
  const offered: string[][] = [];
  memoryMachines(Object.fromEntries(machineIds.map((id) => [id, testMachine(id)])), f.ledger).list();
  const machines = { get: (id: string) => f.ledger.getMachine(id), list: () => f.ledger.listMachines() };
  const logins = memoryLogins({ [LOGIN.id]: LOGIN }, f.ledger);
  const dispatcher = createDispatcher({
    ...DISPATCH_TUNED,
    runTimeoutMs: tuned('run.timeoutMs'),
    ledger: f.ledger,
    ...dispatchOpts,
    runner: {
      findMachine: async (_login, candidates) => {
        offered.push(candidates.map((m) => m.id));
        return candidates[0];
      },
      lostCandidates: () => [],
      presume: async () => 'unknown',
      sweep: async () => {},
      launch: async (run) => { launched.push(run); },
      watch: async () => {},
    },
    logins,
    machines,
    executors: { claude: claudeAdapter },
    log: () => {},
  });
  t.after(() => dispatcher.stop());
  const tools = createTools({
    ledger: f.ledger,
    runner: { interrupt: async () => 'ended', events: () => [], abandon: async () => {} },
    logins,
    machines,
    accept: accepting(f.ledger),
  });
  const callRouter = async (name: string, args: unknown, leadId?: string | null) => {
    const res = await tools.call(name, args, { actor: 'router' }, { projectId: f.projectId, ...(leadId ? { leadId } : {}) });
    return { text: res.content[0]!.text, isError: res.isError === true };
  };
  const createAcceptedParent = (opts: { sourceId?: string | null; pr: string; commit: string; source?: Source }) => {
    const task = f.ledger.createTask({
      projectId: f.projectId,
      title: '功能实现 #245',
      goal: '完成实现并开 PR',
      acceptance: '测试通过',
      loginId: LOGIN.id,
      ...(opts.sourceId === undefined ? {} : { sourceId: opts.sourceId }),
    }, USER);
    f.ledger.queueTask(task.id, USER);
    const pinned = f.ledger.taskSource(task.id);
    const run = f.ledger.createRun(task.id, {
      login: LOGIN,
      machine: f.ledger.getMachine('h1')!,
      expectedRevision: task.revision,
      snapshot: {
        timeout_ms: RUN_LIMIT_MS,
        brief: 'b',
        ...(pinned ? { source: snapshotSourceOf(pinned.pinned) } : {}),
      },
    }, USER);
    f.ledger.markRunRunning(run.id);
    f.ledger.settleRun(run.id, 0, {
      status: 'done',
      summary: '已开 PR',
      artifacts: [{ kind: 'report', ref: 'r.md' }, { kind: 'commit', ref: opts.commit }, { kind: 'pr', ref: opts.pr }],
    });
    f.ledger.acceptTask(task.id, '验收通过', USER);
    return f.task(task.id);
  };
  return { f, dispatcher, launched, offered, tools, callRouter, createAcceptedParent };
}

async function reserveRunOutput(dataDir: string, nodeId: string, runDir: string, snap: Snapshot): Promise<string | undefined> {
  if (!snap.output_capture) return undefined;
  const pool = createOutputPool({ root: join(machineScope(dataDir), 'output'), nodeId });
  const reserved = await pool.reserve({ run_dir: runDir, spec: snap.output_capture }, DEFAULT_OUTPUT_POLICY, () => ({ bytes: 0 }));
  assert.equal(reserved.state, 'ready', '测试输出池预留应成功');
  return snap.output_capture.source;
}

test('F32: 纯远端 GitHub PR 合入免建工作树，工作树元数据锁与克隆锁被活进程占用时零检出零等待并完成一次准确合入', { skip: noGit }, async (t) => {
  const { f, dispatcher, launched, callRouter, createAcceptedParent } = setupBench(t);
  f.ledger.setProjectGrants(f.projectId, ['accept', 'integrate'], USER);
  f.ledger.setProjectSources(f.projectId, [{ kind: 'repo', url: GH_REPO_URL }], USER);
  const [repoSource] = f.ledger.projectSources(f.projectId);
  assert.ok(repoSource && repoSource.kind === 'repo');

  const parent = createAcceptedParent({ sourceId: repoSource.id, pr: GH_PR_URL, commit: SRC_COMMIT });
  const heard = f.ledger.createTrigger(f.projectId, {
    name: '已合入订阅',
    instruction: '后续发布 {{task_id}}',
    source: 'event',
    event: { kind: 'merged' },
  }, USER);

  // Real integrate_task path
  const callRes = await callRouter('integrate_task', { task_id: parent.id });
  assert.equal(callRes.isError, false, callRes.text);
  const child = f.ledger.listTasks({ projectId: f.projectId }).find((task) => task.parent_id === parent.id && task.landing_json !== null);
  assert.ok(child, '合入子任务应已创建');
  assert.equal(f.ledger.taskSource(child.id)?.source_id, repoSource.id, '保留项目仓库身份');

  await dispatcher.tick();
  assert.equal(launched.length, 1, '合入子任务应成功派发');
  const landRun = launched[0]!;
  const snap = JSON.parse(landRun.snapshot_json) as Snapshot;

  // Core assertion: pure-remote landing MUST NOT emit source.json or workspace.json (thread_worktree)
  assert.equal(snap.source, undefined, '纯远端合入快照不应携带本地检出 source');
  assert.equal(snap.workspace?.mode, 'empty', '纯远端合入快照应使用 empty 空目录模式');
  const files = snapshotFiles(snap);
  assert.equal(files.some((file) => file.path === 'source.json'), false, '不应下发 source.json');
  assert.equal(files.some((file) => file.path === WORKSPACE_SPEC_FILE), false, '不应下发 workspace.json');

  // Now hold BOTH the managed repo's metadata lock (`tycho-worktrees.lock`) AND `.clone.lock`
  // with a LIVE PID (this process + its real process start timestamp) inside an isolated node dataDir!
  const nodeDataDir = mkdtempSync(join(tmpdir(), 'tycho-f32-node-'));
  const isoHome = mkdtempSync(join(tmpdir(), 'tycho-f32-home-'));
  t.after(() => {
    rmSync(nodeDataDir, { recursive: true, force: true });
    rmSync(isoHome, { recursive: true, force: true });
  });
  const box = boxOf(nodeDataDir, `tasks/${child.id}/runs/${landRun.id}`);
  writeSnapshot(snap, join(box.runDir, 'snapshot'));

  // Seed BOTH SSH and HTTPS managed repo directories at the exact paths `prepareRunSource` would target
  // if it tried to checkout, and place live locks on both `.git/tycho-worktrees.lock` and `.clone.lock`.
  const liveLock = JSON.stringify({ token: 'held-by-test', pid: process.pid, start: processStart(process.pid) ?? null, at: Date.now() }) + '\n';
  const lockPaths: string[] = [];
  for (const fetch of [{ url: GH_REPO_URL }, { url: 'https://github.com/acme/demo.git', env: { GH_TOKEN: 'ghp_test_token' } }]) {
    const managedRoot = managedRepoRootOf(box, `project:${f.projectId}:owner`, fetch);
    mkdirSync(join(managedRoot, '.git'), { recursive: true });
    const metaLockPath = join(managedRoot, '.git', 'tycho-worktrees.lock');
    const cloneLockPath = `${managedRoot}.clone.lock`;
    writeFileSync(metaLockPath, liveLock, { mode: 0o600 });
    writeFileSync(cloneLockPath, liveLock, { mode: 0o600 });
    lockPaths.push(metaLockPath, cloneLockPath);
  }

  const prepStart = Date.now();
  const prepared = await prepareRunSource(box, false, { GH_TOKEN: 'ghp_test_token' });
  const prepElapsed = Date.now() - prepStart;
  assert.ok(typeof prepared !== 'string', `prepareRunSource 不应失败或卡锁：${String(prepared)}`);
  assert.ok(prepElapsed < 2000, `锁占用时应毫秒级返回而非卡等待（实际 ${prepElapsed}ms）`);
  assert.equal(existsSync(join(prepared.cwd, '.git')), false, '工作目录必须为空任务目录，无 git 检出');
  for (const lockPath of lockPaths) {
    assert.equal(existsSync(lockPath), true, '不得破坏或清理他人的元数据锁或克隆锁');
  }

  // Execute real runWatch with controlled loopback GitHub merge server and fake gh CLI.
  const api = await startControlledMergeServer(t, (req) => {
    assert.equal(req.platform, 'github');
    assert.equal(req.target, GH_PR_URL);
    assert.equal(req.sha, SRC_COMMIT);
    assert.equal(req.args.includes('--admin'), false);
    assert.equal(req.ghTokenPresent, true, 'GitHub 纯远端合入仍应拿到托管 GH_TOKEN');
    return { status: 200, body: { merged: true, merge_commit_sha: MERGED_COMMIT } };
  });
  const binDir = createFakeMergeBinDir(t);
  const resultFile = join(isoHome, 'worker-result.json');
  const h1NodeId = f.ledger.getMachine('h1')!.nodeId;
  const outputSource = await reserveRunOutput(nodeDataDir, h1NodeId, `tasks/${child.id}/runs/${landRun.id}`, snap);
  const watchStart = Date.now();
  const exitCode = await runWatch({
    dataDir: nodeDataDir,
    nodeId: h1NodeId,
    ...(outputSource ? { source: outputSource } : {}),
    runDir: `tasks/${child.id}/runs/${landRun.id}`,
    round: 1,
    argv: [process.execPath, join(binDir, 'fake-merge-worker.mjs')],
    env: {
      HOME: isoHome,
      PATH: `${binDir}:${process.env.PATH ?? ''}`,
      TYCHO_TEST_MERGE_API: api.url,
      TYCHO_TEST_BRIEF: join(box.runDir, 'snapshot', 'brief.md'),
      TYCHO_TEST_RESULT: resultFile,
      TYCHO_TEST_CLI: 'gh',
    },
    credentialVariable: null,
    githubToken: 'ghp_test_managed_token_f32',
    timeoutMs: 30_000,
  });
  const watchElapsed = Date.now() - watchStart;
  assert.equal(exitCode, 0, 'watch 应正常结束');
  assert.equal(readExit(box), 0, 'worker 退出码应为 0');
  assert.ok(watchElapsed < 10_000, `端到端合入不得等待锁（实际 ${watchElapsed}ms）`);
  assert.equal(api.requests.length, 1, '受控远端合入接口应恰好被调用一次');

  const workerResult = JSON.parse(readFileSync(resultFile, 'utf8')) as { cwd: string; hasGit: boolean; receipt: Record<string, unknown>; ghToken: string | null };
  assert.equal(workerResult.hasGit, false, 'Worker 实际工作目录不应存在 .git');
  assert.equal(workerResult.ghToken, 'ghp_test_managed_token_f32');

  // Settle run and verify parent/child receipts and events happen strictly once.
  f.ledger.markRunRunning(landRun.id);
  f.ledger.settleRun(landRun.id, 0, workerResult.receipt as never);
  assert.equal(f.task(child.id).state, 'done', '合入子任务应关闭为 done');
  const changes = f.peek<{ task_id: string; detail_json: string }>(
    `SELECT task_id, detail_json FROM change WHERE action = 'task.integrate'`,
  );
  assert.equal(changes.length, 1, '父任务应仅记录一次 task.integrate');
  assert.equal(changes[0]!.task_id, parent.id);
  assert.deepEqual(JSON.parse(changes[0]!.detail_json), {
    branch: null,
    commit: MERGED_COMMIT,
    source_commit: SRC_COMMIT,
    pr: GH_PR_URL,
    landing_task_id: child.id,
  });
  assert.equal(f.ledger.listTriggerFires({ triggerId: heard.id, limit: 10 }).length, 1, 'merged 事件应仅触发一次');
  assert.equal(f.peek(`SELECT 1 FROM push WHERE kind = 'integrated'`).length, 1, 'integrated 推送应仅一次');
});

test('GitLab MR 纯远端合入支持与混源项目零 GitHub Token 泄露', { skip: noGit }, async (t) => {
  const { f, dispatcher, launched, callRouter, createAcceptedParent } = setupBench(t);
  f.ledger.setProjectGrants(f.projectId, ['accept', 'integrate'], USER);
  f.ledger.setProjectSources(f.projectId, [
    { kind: 'repo', url: GH_REPO_URL },
    { kind: 'repo', url: GL_REPO_URL },
  ], USER);
  const [ghSource, glSource] = f.ledger.projectSources(f.projectId);
  assert.ok(ghSource && glSource);

  const glParent = createAcceptedParent({ sourceId: glSource.id, pr: GL_MR_URL, commit: SRC_COMMIT });
  const ghParent = createAcceptedParent({ sourceId: ghSource.id, pr: GH_PR_URL, commit: SRC_COMMIT });

  assert.equal((await callRouter('integrate_task', { task_id: glParent.id })).isError, false);
  assert.equal((await callRouter('integrate_task', { task_id: ghParent.id })).isError, false);
  const glChild = f.ledger.listTasks({ projectId: f.projectId }).find((task) => task.parent_id === glParent.id)!;
  const ghChild = f.ledger.listTasks({ projectId: f.projectId }).find((task) => task.parent_id === ghParent.id)!;
  assert.equal(f.ledger.taskSource(glChild.id)?.source_id, glSource.id);

  await dispatcher.tick();
  await dispatcher.tick();
  const glRun = launched.find((r) => r.task_id === glChild.id)!;
  const ghRun = launched.find((r) => r.task_id === ghChild.id)!;
  assert.ok(glRun && ghRun);

  const glSnap = JSON.parse(glRun.snapshot_json) as Snapshot;
  assert.equal(glSnap.source, undefined, 'GitLab 纯远端合入同样免检出');
  assert.equal(glSnap.workspace?.mode, 'empty');
  assert.match(glSnap.brief, new RegExp(`glab mr merge ${GL_MR_URL} --sha ${SRC_COMMIT}`));

  // Verify real HTTP credential endpoint (`runNeedsGitHubToken`) never leaks host GitHub token to GitLab landing,
  // while STILL providing it to the github.com pure-remote landing run AND fallback same-repo GitHub landing run,
  // and refusing unrelated unpinned github.com PRs!
  const fallbackParent = createAcceptedParent({ sourceId: ghSource.id, pr: `${GH_PR_URL}?w=1`, commit: SRC_COMMIT });
  const fallbackLand = createLandingTask(f.ledger, fallbackParent.id, USER);
  const unrelatedParent = createAcceptedParent({ sourceId: null, pr: 'https://github.com/unrelated/other/pull/9', commit: SRC_COMMIT });
  const unrelatedLand = createLandingTask(f.ledger, unrelatedParent.id, USER);
  await dispatcher.tick();
  await dispatcher.tick();
  const fallbackRun = launched.find((r) => r.task_id === fallbackLand.child.id)!;
  const unrelatedRun = launched.find((r) => r.task_id === unrelatedLand.child.id)!;
  assert.ok(fallbackRun && unrelatedRun);
  assert.equal((JSON.parse(fallbackRun.snapshot_json) as Snapshot).source?.kind, 'repo', '带 query 的同仓 PR 保守回退仓库检出');
  const nodes = createNodes({ ledger: f.ledger, ...NODES_TUNED });
  const app = await consoleApp(t, {
    f,
    nodes,
    github: { hasToken: () => true, readToken: () => 'ghp_mixed_project_secret_1234' } as never,
    roundCredential: async () => null,
  });
  const admitted = nodes.admitLocal({ node_id: 'f'.repeat(32), name: 'worker-mixed', platform: 'linux', hostname: 'worker-mixed' }, USER);
  assert.equal(admitted.state, 'approved');
  const nodeToken = admitted.token;
  await fetch(`${app.url}/api/node/poll`, {
    method: 'POST',
    headers: { authorization: `Bearer ${nodeToken}`, 'content-type': 'application/json' },
    body: JSON.stringify({ protocol: 7, wait_ms: 0, capabilities: { github_https_fetch: true } }),
  });
  const workerMachine = f.ledger.getMachine(admitted.machine_id)!;
  f.ledger.rehostRun(glRun.id, workerMachine);
  f.ledger.rehostRun(ghRun.id, workerMachine);
  f.ledger.rehostRun(fallbackRun.id, workerMachine);
  f.ledger.rehostRun(unrelatedRun.id, workerMachine);
  const glCredRes = await fetch(`${app.url}/api/node/runs/${glRun.id}/credential`, {
    method: 'POST',
    headers: { authorization: `Bearer ${nodeToken}`, 'content-type': 'application/json' },
    body: JSON.stringify({ protocol: 7 }),
  });
  assert.equal(glCredRes.status, 409, 'GitLab 纯远端合入不得领取宿主 GitHub Token');
  const ghCredRes = await fetch(`${app.url}/api/node/runs/${ghRun.id}/credential`, {
    method: 'POST',
    headers: { authorization: `Bearer ${nodeToken}`, 'content-type': 'application/json' },
    body: JSON.stringify({ protocol: 7 }),
  });
  assert.equal(ghCredRes.status, 200, 'GitHub 纯远端合入应领取宿主 GitHub Token');
  const ghCredBody = await ghCredRes.json() as { github_token?: string };
  assert.equal(ghCredBody.github_token, 'ghp_mixed_project_secret_1234');
  const fallbackCredRes = await fetch(`${app.url}/api/node/runs/${fallbackRun.id}/credential`, {
    method: 'POST',
    headers: { authorization: `Bearer ${nodeToken}`, 'content-type': 'application/json' },
    body: JSON.stringify({ protocol: 7 }),
  });
  assert.equal(fallbackCredRes.status, 200, '保守回退本地检出的 github.com 合入轮仍应领取宿主 GitHub Token 以完成 HTTPS 拉取');
  const unrelatedCredRes = await fetch(`${app.url}/api/node/runs/${unrelatedRun.id}/credential`, {
    method: 'POST',
    headers: { authorization: `Bearer ${nodeToken}`, 'content-type': 'application/json' },
    body: JSON.stringify({ protocol: 7 }),
  });
  assert.equal(unrelatedCredRes.status, 409, '无源合入指向非本项目仓库的 github.com PR 不得领取宿主 GitHub Token');

  // Run synthetic GitLab merge in watch with lock held
  const nodeDataDir = mkdtempSync(join(tmpdir(), 'tycho-gl-node-'));
  const isoHome = mkdtempSync(join(tmpdir(), 'tycho-gl-home-'));
  t.after(() => {
    rmSync(nodeDataDir, { recursive: true, force: true });
    rmSync(isoHome, { recursive: true, force: true });
  });
  const box = boxOf(nodeDataDir, `tasks/${glChild.id}/runs/${glRun.id}`);
  writeSnapshot(glSnap, join(box.runDir, 'snapshot'));
  const api = await startControlledMergeServer(t, (req) => {
    assert.equal(req.platform, 'gitlab');
    assert.equal(req.target, GL_MR_URL);
    assert.equal(req.sha, SRC_COMMIT);
    assert.equal(req.ghTokenPresent, false, 'GitLab 合入环境不得携带 GH_TOKEN');
    return { status: 200, body: { merged: true, merge_commit_sha: MERGED_COMMIT } };
  });
  const binDir = createFakeMergeBinDir(t);
  const resultFile = join(isoHome, 'gl-result.json');
  const glSnapFresh = JSON.parse(f.run(glRun.id).snapshot_json) as Snapshot;
  writeSnapshot(glSnapFresh, join(box.runDir, 'snapshot'));
  const glOutputSource = await reserveRunOutput(nodeDataDir, workerMachine.nodeId, `tasks/${glChild.id}/runs/${glRun.id}`, glSnapFresh);
  const code = await runWatch({
    dataDir: nodeDataDir,
    nodeId: workerMachine.nodeId,
    ...(glOutputSource ? { source: glOutputSource } : {}),
    runDir: `tasks/${glChild.id}/runs/${glRun.id}`,
    round: 1,
    argv: [process.execPath, join(binDir, 'fake-merge-worker.mjs')],
    env: {
      HOME: isoHome,
      PATH: `${binDir}:${process.env.PATH ?? ''}`,
      TYCHO_TEST_MERGE_API: api.url,
      TYCHO_TEST_BRIEF: join(box.runDir, 'snapshot', 'brief.md'),
      TYCHO_TEST_RESULT: resultFile,
      TYCHO_TEST_CLI: 'glab',
    },
    credentialVariable: null,
    timeoutMs: 30_000,
  });
  assert.equal(code, 0);
  const res = JSON.parse(readFileSync(resultFile, 'utf8')) as { hasGit: boolean; receipt: Record<string, unknown> };
  assert.equal(res.hasGit, false);
  f.ledger.markRunRunning(glRun.id);
  f.ledger.settleRun(glRun.id, 0, res.receipt as never);
  assert.equal(f.task(glChild.id).state, 'done');
  assert.equal(f.peek(`SELECT 1 FROM change WHERE action = 'task.integrate' AND task_id = ?`, glParent.id).length, 1);
});

test('默认来源不误用，父来源删除或变更时在建单与派发/建轮双端拒绝', async (t) => {
  const { f, dispatcher, launched, callRouter, createAcceptedParent } = setupBench(t);
  f.ledger.setProjectGrants(f.projectId, ['accept', 'integrate'], USER);
  const h1 = f.ledger.getMachine('h1')!;
  f.ledger.setProjectSources(f.projectId, [
    { kind: 'repo', url: 'https://github.com/acme/default-repo.git' },
    { kind: 'repo', url: GH_REPO_URL },
  ], USER);
  const [defaultRepo, secondaryRepo] = f.ledger.projectSources(f.projectId);
  assert.ok(defaultRepo && secondaryRepo);

  // 1. Parent explicitly created with `sourceId: null` MUST NOT misuse project default source!
  const noSourceParent = createAcceptedParent({ sourceId: null, pr: GH_PR_URL, commit: SRC_COMMIT });
  assert.equal(f.ledger.taskSource(noSourceParent.id), null);
  const noSourceRes = await callRouter('integrate_task', { task_id: noSourceParent.id });
  assert.equal(noSourceRes.isError, false, noSourceRes.text);
  const noSourceChild = f.ledger.listTasks({ projectId: f.projectId }).find((task) => task.parent_id === noSourceParent.id)!;
  assert.equal(f.ledger.taskSource(noSourceChild.id), null, '无来源父任务的合入子任务不得误用项目默认来源');

  // 2. Parent pinned to secondaryRepo, then secondaryRepo URL CHANGED -> MUST refuse at creation
  const changedParent = createAcceptedParent({ sourceId: secondaryRepo.id, pr: GH_PR_URL, commit: SRC_COMMIT });
  f.ledger.setProjectSources(f.projectId, [defaultRepo, { id: secondaryRepo.id, kind: 'repo', url: 'https://github.com/acme/other-repo.git' }], USER);
  assert.equal(landableOf(f.ledger, changedParent.id).landable, false);
  const changedRes = await callRouter('integrate_task', { task_id: changedParent.id });
  assert.equal(changedRes.isError, true, '来源已变更必须拒绝建单');
  assert.match(changedRes.text, /来源.*变更/);

  // Restore secondaryRepo URL so we can queue a valid landing child, then mutate it before dispatch/createRun
  f.ledger.setProjectSources(f.projectId, [defaultRepo, { id: secondaryRepo.id, kind: 'repo', url: GH_REPO_URL }], USER);
  const validParent = createAcceptedParent({ sourceId: secondaryRepo.id, pr: GH_PR_URL, commit: SRC_COMMIT });
  const created = createLandingTask(f.ledger, validParent.id, USER);
  assert.equal(created.made, true);
  // Mutate the project source URL (same id, different repo URL)
  f.ledger.setProjectSources(f.projectId, [defaultRepo, { id: secondaryRepo.id, kind: 'repo', url: 'https://github.com/acme/repointed.git' }], USER);
  assert.throws(
    () => f.ledger.createRun(created.child.id, { login: LOGIN, machine: h1, snapshot: { timeout_ms: RUN_LIMIT_MS, brief: 'b' }, expectedRevision: created.child.revision }, USER),
    /来源.*变更/,
    'createRun 事务内必须拒绝来源已变更的合入任务',
  );
  assert.equal(f.ledger.launchAuthorized(created.child.id, LOGIN.id, h1, { timeout_ms: RUN_LIMIT_MS, brief: 'b', tier: 'standard', tier_value: LOGIN.tiers.standard, history: [] }), false);
  await dispatcher.tick();
  assert.equal(f.task(created.child.id).state, 'held', '派发器必须挂起来源已变更的合入任务');
  assert.equal(launched.some((r) => r.task_id === created.child.id), false);

  // 3. Parent pinned to secondaryRepo, then secondaryRepo is REMOVED -> MUST refuse (not fall back to defaultRepo)
  f.ledger.setProjectSources(f.projectId, [defaultRepo], USER);
  assert.equal(landableOf(f.ledger, changedParent.id).landable, false);
  const removedRes = await callRouter('integrate_task', { task_id: changedParent.id });
  assert.equal(removedRes.isError, true, '来源已删除必须拒绝合入而非回退默认来源');
  assert.match(removedRes.text, /来源.*移除|不在项目/);
  assert.equal(f.ledger.listTasks({ projectId: f.projectId }).filter((task) => task.parent_id === changedParent.id).length, 0);
});

test('错仓拒绝：PR 所属仓库与绑定仓库不一致时在建单、派发和建轮均拒绝', async (t) => {
  const { f, dispatcher, launched, callRouter, createAcceptedParent } = setupBench(t);
  f.ledger.setProjectGrants(f.projectId, ['accept', 'integrate'], USER);
  f.ledger.setProjectSources(f.projectId, [{ kind: 'repo', url: GH_REPO_URL }], USER);
  const [repo] = f.ledger.projectSources(f.projectId);
  assert.ok(repo);

  const wrongOrgPr = 'https://github.com/evil/other-repo/pull/245';
  const wrongHostPr = 'https://gitlab.com/acme/demo/-/merge_requests/245';

  // Wrong repo in receipt
  const p1 = createAcceptedParent({ sourceId: repo.id, pr: wrongOrgPr, commit: SRC_COMMIT });
  assert.equal(landableOf(f.ledger, p1.id).landable, false);
  const r1 = await callRouter('integrate_task', { task_id: p1.id });
  assert.equal(r1.isError, true, '错仓 PR 必须拒绝');
  assert.match(r1.text, /不一致|仓库/);
  assert.equal(f.ledger.listTasks({ projectId: f.projectId }).filter((task) => task.parent_id === p1.id).length, 0);

  // Valid receipt PR, but explicit integrate_task({ pr }) overrides with wrong host/repo, query/fragment/files bypass, http downgrade, or path traversal
  const p2 = createAcceptedParent({ sourceId: repo.id, pr: GH_PR_URL, commit: SRC_COMMIT });
  for (const bypassPr of [
    wrongHostPr,
    'https://github.com/evil/other/pull/999?w=1',
    'https://github.com/evil/other/pull/999#discussion',
    'https://github.com/evil/other/pull/999/files',
    'https://gitlab.com/evil/other/merge_requests/1',
    'https://evil.example.com/acme/demo/changes/1',
    'http://github.com/acme/demo/pull/245',
    'https://github.com/evil/../acme/demo/pull/245',
  ]) {
    const res = await callRouter('integrate_task', { task_id: p2.id, pr: bypassPr });
    assert.equal(res.isError, true, `错仓/降级/穿越绕过必须拒绝: ${bypassPr}`);
    assert.match(res.text, /不一致|仓库/);
  }

  // Defense-in-depth: even if a landing task exists in DB with mismatched landing_json.pr vs source_json,
  // dispatcher & createRun MUST refuse it.
  const child = f.ledger.createTask({
    projectId: f.projectId,
    parentId: p2.id,
    sourceId: repo.id,
    title: '合入错仓',
    goal: '合入',
    landing: { of: p2.id, pr: wrongOrgPr, commit: SRC_COMMIT },
  }, USER);
  f.ledger.queueTask(child.id, USER);
  const h1 = f.ledger.getMachine('h1')!;
  assert.throws(
    () => f.ledger.createRun(child.id, { login: LOGIN, machine: h1, snapshot: { timeout_ms: RUN_LIMIT_MS, brief: 'b' }, expectedRevision: child.revision }, USER),
    /不一致|仓库/,
  );
  await dispatcher.tick();
  assert.equal(f.task(child.id).state, 'held');
  assert.equal(launched.length, 0);
});

test('改头拒绝：远端 PR 头提交变化（409）时合入停住且父任务零合入事件与零推送', async (t) => {
  const { f, dispatcher, launched, callRouter, createAcceptedParent } = setupBench(t);
  f.ledger.setProjectGrants(f.projectId, ['accept', 'integrate'], USER);
  f.ledger.setProjectSources(f.projectId, [{ kind: 'repo', url: GH_REPO_URL }], USER);
  const [repo] = f.ledger.projectSources(f.projectId);
  const parent = createAcceptedParent({ sourceId: repo!.id, pr: GH_PR_URL, commit: SRC_COMMIT });
  const heard = f.ledger.createTrigger(f.projectId, { name: '已合入', instruction: '触发', source: 'event', event: { kind: 'merged' } }, USER);

  // Pre-creation expected commit mismatch
  assert.throws(
    () => createLandingTask(f.ledger, parent.id, USER, { expected: { pr: GH_PR_URL, commit: OTHER_COMMIT } }),
    /PR 或提交已变化/,
  );

  assert.equal((await callRouter('integrate_task', { task_id: parent.id })).isError, false);
  const child = f.ledger.listTasks({ projectId: f.projectId }).find((task) => task.parent_id === parent.id)!;
  await dispatcher.tick();
  const landRun = launched[0]!;

  // Controlled remote rejects because PR head moved to OTHER_COMMIT
  const api = await startControlledMergeServer(t, (req) => {
    assert.equal(req.sha, SRC_COMMIT);
    return { status: 409, body: { error: `Head branch was modified (expected ${SRC_COMMIT}, actual ${OTHER_COMMIT})` } };
  });
  const nodeDataDir = mkdtempSync(join(tmpdir(), 'tycho-head-node-'));
  const isoHome = mkdtempSync(join(tmpdir(), 'tycho-head-home-'));
  t.after(() => {
    rmSync(nodeDataDir, { recursive: true, force: true });
    rmSync(isoHome, { recursive: true, force: true });
  });
  const box = boxOf(nodeDataDir, `tasks/${child.id}/runs/${landRun.id}`);
  const headSnap = JSON.parse(landRun.snapshot_json) as Snapshot;
  writeSnapshot(headSnap, join(box.runDir, 'snapshot'));
  const binDir = createFakeMergeBinDir(t);
  const resultFile = join(isoHome, 'head-result.json');
  const h1NodeId = f.ledger.getMachine('h1')!.nodeId;
  const headOutputSource = await reserveRunOutput(nodeDataDir, h1NodeId, `tasks/${child.id}/runs/${landRun.id}`, headSnap);
  const code = await runWatch({
    dataDir: nodeDataDir,
    nodeId: h1NodeId,
    ...(headOutputSource ? { source: headOutputSource } : {}),
    runDir: `tasks/${child.id}/runs/${landRun.id}`,
    round: 1,
    argv: [process.execPath, join(binDir, 'fake-merge-worker.mjs')],
    env: {
      HOME: isoHome,
      PATH: `${binDir}:${process.env.PATH ?? ''}`,
      TYCHO_TEST_MERGE_API: api.url,
      TYCHO_TEST_BRIEF: join(box.runDir, 'snapshot', 'brief.md'),
      TYCHO_TEST_RESULT: resultFile,
      TYCHO_TEST_CLI: 'gh',
    },
    credentialVariable: null,
    githubToken: 'ghp_head_check_token',
    timeoutMs: 30_000,
  });
  assert.equal(code, 0);
  const res = JSON.parse(readFileSync(resultFile, 'utf8')) as { receipt: Record<string, unknown> };
  f.ledger.markRunRunning(landRun.id);
  f.ledger.settleRun(landRun.id, 0, res.receipt as never);
  assert.equal(f.task(child.id).state, 'held', '远端拒绝改头后子任务应停住');
  assert.match(f.task(child.id).reason ?? '', /Head branch was modified/);
  assert.equal(f.peek(`SELECT 1 FROM change WHERE action = 'task.integrate'`).length, 0);
  assert.equal(f.ledger.listTriggerFires({ triggerId: heard.id, limit: 10 }).length, 0);
  assert.equal(f.peek(`SELECT 1 FROM push WHERE kind = 'integrated'`).length, 0);
});

test('工作树必需场景不变：普通任务不按自然语言猜测，folder 合入保持原机原目录，缩写 SHA 保守保留检出', async (t) => {
  const { f, dispatcher, launched, offered, createAcceptedParent } = setupBench(t, ['h1', 'h2']);
  const h1 = f.ledger.getMachine('h1')!;
  const h2 = f.ledger.getMachine('h2')!;
  // Project only allows h1, while folder source explicitly names h2
  f.ledger.setProjectMachines(f.projectId, [h1.uid], USER);
  f.ledger.setProjectSources(f.projectId, [
    { kind: 'repo', url: GH_REPO_URL },
    { kind: 'folder', machine_uid: h2.uid, path: '/srv/local-repo' },
  ], USER);
  const [repo, folder] = f.ledger.projectSources(f.projectId);
  assert.ok(repo && folder && folder.kind === 'folder');

  // 1. Ordinary writable repo task whose natural language mentions `gh pr merge`: MUST STILL build thread_worktree!
  const ordinary = f.ledger.createTask({
    projectId: f.projectId,
    title: '合入 PR #245 并修改本地补丁',
    goal: `gh pr merge ${GH_PR_URL} --match-head-commit ${SRC_COMMIT}`,
    acceptance: '完成修改',
    loginId: LOGIN.id,
    sourceId: repo.id,
  }, USER);
  f.ledger.queueTask(ordinary.id, USER);
  await dispatcher.tick();
  const ordSnap = JSON.parse(launched[0]!.snapshot_json) as Snapshot;
  assert.deepEqual(ordSnap.source, snapshotSourceOf(repo), '普通任务严禁按自然语言猜测跳过仓库来源');
  assert.equal(ordSnap.workspace?.mode, 'thread_worktree');
  assert.equal(snapshotFiles(ordSnap).some((file) => file.path === WORKSPACE_SPEC_FILE), true);

  // 2. Folder-source landing task: MUST keep folder source, stay on h2 (never silently switch to h1!)
  const folderParent = f.ledger.createTask({
    projectId: f.projectId,
    title: '目录任务',
    goal: '原地修改',
    acceptance: '通过',
    loginId: LOGIN.id,
    sourceId: folder.id,
  }, USER);
  f.ledger.queueTask(folderParent.id, USER);
  const frun = f.ledger.createRun(folderParent.id, {
    login: LOGIN,
    machine: h2,
    expectedRevision: folderParent.revision,
    snapshot: { timeout_ms: RUN_LIMIT_MS, brief: 'b', source: snapshotSourceOf(folder) },
  }, USER);
  f.ledger.markRunRunning(frun.id);
  f.ledger.settleRun(frun.id, 0, {
    status: 'done',
    summary: '已开 PR',
    artifacts: [{ kind: 'commit', ref: SRC_COMMIT }, { kind: 'pr', ref: GH_PR_URL }],
  });
  f.ledger.acceptTask(folderParent.id, '通过', USER);
  const folderLand = createLandingTask(f.ledger, folderParent.id, USER);
  assert.equal(f.ledger.taskSource(folderLand.child.id)?.source_id, folder.id);
  offered.length = 0;
  await dispatcher.tick();
  const folderRun = launched.find((r) => r.task_id === folderLand.child.id)!;
  assert.ok(folderRun);
  assert.equal(folderRun.machine_id, 'h2', '文件夹来源的合入必须留在原机器，绝不静默换机');
  assert.deepEqual(offered, [['h2']]);
  const folderSnap = JSON.parse(folderRun.snapshot_json) as Snapshot;
  assert.equal(folderSnap.source?.kind, 'folder');
  assert.equal(folderSnap.workspace?.mode, 'folder');

  // 3. Landing task with abbreviated commit SHA (not provably full 40/64 hex): conservatively retains repo source
  const shortParent = createAcceptedParent({ sourceId: repo.id, pr: GH_PR_URL, commit: 'c0ffee' });
  const shortLand = createLandingTask(f.ledger, shortParent.id, USER);
  await dispatcher.tick();
  const shortRun = launched.find((r) => r.task_id === shortLand.child.id)!;
  const shortSnap = JSON.parse(shortRun.snapshot_json) as Snapshot;
  assert.equal(shortSnap.source?.kind, 'repo', '非完整 SHA 不能安全断定纯远端时保守保留原仓库路径');
  assert.equal(shortSnap.workspace?.mode, 'thread_worktree');

  // 4. Landing task with bare SSH host alias (unverifiable host, matching repo path): conservatively keeps repo source
  f.ledger.setProjectSources(f.projectId, [
    repo,
    folder,
    { kind: 'repo', url: 'git@gh-alias:acme/demo.git' },
  ], USER);
  const aliasRepo = f.ledger.projectSources(f.projectId).find((s) => s.kind === 'repo' && s.url === 'git@gh-alias:acme/demo.git')!;
  const aliasParent = createAcceptedParent({ sourceId: aliasRepo.id, pr: GH_PR_URL, commit: SRC_COMMIT });
  const aliasLand = createLandingTask(f.ledger, aliasParent.id, USER);
  await dispatcher.tick();
  const aliasRun = launched.find((r) => r.task_id === aliasLand.child.id)!;
  const aliasSnap = JSON.parse(aliasRun.snapshot_json) as Snapshot;
  assert.equal(aliasSnap.source?.kind, 'repo', '无法证实主机一致的 SSH 别名保守保留原仓库路径');
  assert.equal(aliasSnap.workspace?.mode, 'thread_worktree');
});

test('权限撤销与放置约束保留：入队后撤权阻断派发与建轮，原机/登录/池约束不扩大，主人合入不受总控授权影响', async (t) => {
  const { f, dispatcher, launched, offered, tools, callRouter, createAcceptedParent } = setupBench(t, ['h1', 'h2']);
  const h1 = f.ledger.getMachine('h1')!;
  const h2 = f.ledger.getMachine('h2')!;
  f.ledger.setProjectGrants(f.projectId, ['accept', 'integrate'], USER);
  f.ledger.setProjectSources(f.projectId, [{ kind: 'repo', url: GH_REPO_URL }], USER);
  const [repo] = f.ledger.projectSources(f.projectId);

  // 1. Router creates landing task while `integrate` is granted, then owner REVOKES `integrate` before dispatch
  const parent1 = createAcceptedParent({ sourceId: repo!.id, pr: GH_PR_URL, commit: SRC_COMMIT });
  assert.equal((await callRouter('integrate_task', { task_id: parent1.id })).isError, false);
  const routerChild = f.ledger.listTasks({ projectId: f.projectId }).find((task) => task.parent_id === parent1.id)!;
  assert.equal(routerChild.created_by, 'router');
  f.ledger.setProjectGrants(f.projectId, ['accept'], USER);

  const diagRevoked = dispatcher.diagnostics(f.task(routerChild.id));
  assert.match(diagRevoked.blocked_by ?? '', /没有授权.*并入主线/, '撤权后 diagnostics 必须如实报告阻塞而非预测候选');
  assert.equal(diagRevoked.prediction, null);
  assert.throws(
    () => f.ledger.createRun(routerChild.id, { login: LOGIN, machine: h1, snapshot: { timeout_ms: RUN_LIMIT_MS, brief: 'b' }, expectedRevision: routerChild.revision }, USER),
    /没有授权.*并入主线/,
    '撤权后 createRun 必须拒绝总控创建的合入任务',
  );
  assert.equal(f.ledger.launchAuthorized(routerChild.id, LOGIN.id, h1, { timeout_ms: RUN_LIMIT_MS, brief: 'b', tier: 'standard', tier_value: LOGIN.tiers.standard, history: [] }), false);
  await dispatcher.tick();
  assert.equal(f.task(routerChild.id).state, 'held', '撤权后派发器必须挂起总控合入任务');
  assert.equal(launched.length, 0);

  // 2. Owner-initiated landing (via Console) STILL runs even without Router `integrate` grant,
  //    AND honors explicit `machine_id` pin without silently switching machines!
  const parent2 = createAcceptedParent({ sourceId: repo!.id, pr: 'https://github.com/acme/demo/pull/246', commit: SRC_COMMIT });
  const ownerLand = createLandingTask(f.ledger, parent2.id, { actor: 'console' });
  f.ledger.updateTask(ownerLand.child.id, { machineId: 'h2', machineUid: h2.uid }, USER);
  offered.length = 0;
  await dispatcher.tick();
  const ownerRun = launched.find((r) => r.task_id === ownerLand.child.id)!;
  assert.ok(ownerRun, '主人发起的合入在无总控授权时照常运行');
  assert.equal(ownerRun.machine_id, 'h2', '合入任务指定原机约束不可静默换机');
  assert.deepEqual(offered, [['h2']]);
  assert.equal((JSON.parse(ownerRun.snapshot_json) as Snapshot).source, undefined);

  // 3. Revoking pinned machine from project allowed machines holds landing task rather than switching machine
  const parent3 = createAcceptedParent({ sourceId: repo!.id, pr: 'https://github.com/acme/demo/pull/247', commit: SRC_COMMIT });
  const pinnedLand = createLandingTask(f.ledger, parent3.id, { actor: 'console' });
  f.ledger.updateTask(pinnedLand.child.id, { machineId: 'h2', machineUid: h2.uid }, USER);
  f.ledger.setProjectMachines(f.projectId, [h1.uid], USER);
  await dispatcher.tick();
  assert.equal(f.task(pinnedLand.child.id).state, 'held', '目标机被撤权后必须停住而非静默换到 h1');
  assert.equal(launched.some((r) => r.task_id === pinnedLand.child.id), false);

  // 4. Domain Lead grant revocation, landing source immutability on updateTask, rehostRun guard, and pool/login scoping
  f.ledger.setProjectMachines(f.projectId, [h1.uid, h2.uid], USER);
  f.ledger.setProjectGrants(f.projectId, ['accept', 'integrate'], USER);
  const lead = f.ledger.createLead(f.projectId, { name: '发布分管', charter: '负责合入', grants_override: ['accept', 'integrate'] }, USER);
  const leadParent = f.ledger.createTask({
    projectId: f.projectId,
    leadId: lead.id,
    title: '分管任务',
    goal: '实现',
    loginId: LOGIN.id,
    sourceId: repo!.id,
  }, USER);
  f.ledger.queueTask(leadParent.id, USER);
  const lpRun = f.ledger.createRun(leadParent.id, {
    login: LOGIN,
    machine: h1,
    expectedRevision: leadParent.revision,
    snapshot: { timeout_ms: RUN_LIMIT_MS, brief: 'b', source: snapshotSourceOf(repo!) },
  }, USER);
  f.ledger.markRunRunning(lpRun.id);
  f.ledger.settleRun(lpRun.id, 0, {
    status: 'done',
    summary: '已开 PR',
    artifacts: [{ kind: 'commit', ref: SRC_COMMIT }, { kind: 'pr', ref: 'https://github.com/acme/demo/pull/248' }],
  });
  f.ledger.acceptTask(leadParent.id, '通过', USER);
  const leadCall = await callRouter('integrate_task', { task_id: leadParent.id }, lead.id);
  assert.equal(leadCall.isError, false, leadCall.text);
  const leadChild = f.ledger.listTasks({ projectId: f.projectId }).find((task) => task.parent_id === leadParent.id)!;
  assert.throws(
    () => f.ledger.updateTask(leadChild.id, { sourceId: null }, USER),
    /合入任务的来源随父任务与 PR 绑定/,
    '合入子任务不得通过 updateTask 抹除或改派来源绕过校验',
  );
  // Start a launching run on h1, then revoke project-level integrate grant while lead grants_override STILL contains integrate -> MUST refuse!
  const leadRun = f.ledger.createRun(leadChild.id, {
    login: LOGIN,
    machine: h1,
    expectedRevision: leadChild.revision,
    snapshot: { timeout_ms: RUN_LIMIT_MS, brief: 'b' },
  }, USER);
  f.ledger.setProjectGrants(f.projectId, ['accept'], USER);
  assert.throws(
    () => f.ledger.rehostRun(leadRun.id, h2),
    /没有授权.*并入主线/,
    '项目级撤销 integrate 后即使分管 grants_override 仍有 integrate，rehostRun 也必须拒绝',
  );
  assert.equal(f.ledger.launchAuthorized(leadChild.id, LOGIN.id, h1, { timeout_ms: RUN_LIMIT_MS, brief: 'b', tier: 'standard', tier_value: LOGIN.tiers.standard, history: [] }), false);
  // Restore project grant and instead revoke lead's grants_override -> MUST also refuse!
  f.ledger.setProjectGrants(f.projectId, ['accept', 'integrate'], USER);
  f.ledger.updateLead(lead.id, { grants_override: ['accept'] }, USER);
  assert.throws(
    () => f.ledger.rehostRun(leadRun.id, h2),
    /没有授权.*并入主线/,
    '分管撤权后 rehostRun 必须拒绝换机',
  );
  // Revoked pool authorization holds pool-pinned landing task rather than falling back to non-pool machines
  const otherProj = f.ledger.createProject({ name: '其他项目' }, USER);
  const { pool } = f.ledger.nodePools.createPool({ id: 'corp-pool', name: '内网池', project_ids: [f.projectId] }, USER);
  const poolParent = createAcceptedParent({ sourceId: repo!.id, pr: 'https://github.com/acme/demo/pull/249', commit: SRC_COMMIT });
  const poolLand = createLandingTask(f.ledger, poolParent.id, { actor: 'console' });
  f.ledger.updateTask(poolLand.child.id, { poolId: pool.id, targetLabels: ['corp'] }, USER);
  f.ledger.nodePools.updatePool(pool.id, { project_ids: [otherProj] }, USER);
  await dispatcher.tick();
  assert.equal(f.task(poolLand.child.id).state, 'held', '算力池撤权后合入任务必须停住而非扩大到池外机器');
  assert.equal(launched.some((r) => r.task_id === poolLand.child.id), false);

  // Revoked login authorization holds login-pinned landing task rather than switching login
  const loginParent = createAcceptedParent({ sourceId: repo!.id, pr: 'https://github.com/acme/demo/pull/250', commit: SRC_COMMIT });
  const loginLand = createLandingTask(f.ledger, loginParent.id, { actor: 'console' });
  f.ledger.updateTask(loginLand.child.id, { loginId: LOGIN.id }, USER);
  f.ledger.setProjectLogins(f.projectId, [], USER);
  assert.throws(
    () => f.ledger.createRun(loginLand.child.id, { login: LOGIN, machine: h1, snapshot: { timeout_ms: RUN_LIMIT_MS, brief: 'b' }, expectedRevision: loginLand.child.revision }, USER),
    /登录|授权|允许/,
    '登录被移出项目允许清单后 createRun 必须拒绝',
  );
  await dispatcher.tick();
  assert.equal(f.task(loginLand.child.id).state, 'held', '登录撤权后合入任务必须停住而非扩大登录范围');
  assert.equal(launched.some((r) => r.task_id === loginLand.child.id), false);

  // External origin must NEVER be allowed to call integrate_task even when project grants `integrate`
  f.ledger.setProjectLogins(f.projectId, [LOGIN.id], USER);
  const extParent = createAcceptedParent({ sourceId: repo!.id, pr: 'https://github.com/acme/demo/pull/251', commit: SRC_COMMIT });
  const extRes = await tools.call('integrate_task', { task_id: extParent.id }, { actor: 'router' }, { projectId: f.projectId, origin: 'external' });
  assert.equal(extRes.isError, true, '外部来源严禁触发 integrate_task');
  assert.equal(f.ledger.listTasks({ projectId: f.projectId }).filter((task) => task.parent_id === extParent.id).length, 0);
});

test('重复与未知收讫保护：非合法提交号或未知结果不落合入，重复结算与重复子任务仅记录一次合入事件', async (t) => {
  const { f, dispatcher, launched, callRouter, createAcceptedParent } = setupBench(t);
  f.ledger.setProjectGrants(f.projectId, ['accept', 'integrate'], USER);
  f.ledger.setProjectSources(f.projectId, [{ kind: 'repo', url: GH_REPO_URL }], USER);
  const [repo] = f.ledger.projectSources(f.projectId);
  const parent = createAcceptedParent({ sourceId: repo!.id, pr: GH_PR_URL, commit: SRC_COMMIT });
  const heard = f.ledger.createTrigger(f.projectId, { name: '已合入', instruction: '触发', source: 'event', event: { kind: 'merged' } }, USER);

  // Duplicate integrate_task while active deduplicates
  const first = await callRouter('integrate_task', { task_id: parent.id });
  const second = await callRouter('integrate_task', { task_id: parent.id });
  assert.equal(first.isError, false);
  assert.match(second.text, /还没结束/);
  const child = f.ledger.listTasks({ projectId: f.projectId }).find((task) => task.parent_id === parent.id)!;

  // Round 1: end-to-end runWatch + synthetic controlled remote returning unknown/unconfirmed status -> MUST NOT mark integrated!
  await dispatcher.tick();
  const r1 = launched[0]!;
  const unkApi = await startControlledMergeServer(t, () => ({ status: 200, body: { unknown: true } }));
  const unkNodeDir = mkdtempSync(join(tmpdir(), 'tycho-unk-node-'));
  const unkHome = mkdtempSync(join(tmpdir(), 'tycho-unk-home-'));
  t.after(() => {
    rmSync(unkNodeDir, { recursive: true, force: true });
    rmSync(unkHome, { recursive: true, force: true });
  });
  const unkBox = boxOf(unkNodeDir, `tasks/${child.id}/runs/${r1.id}`);
  const unkSnap = JSON.parse(r1.snapshot_json) as Snapshot;
  writeSnapshot(unkSnap, join(unkBox.runDir, 'snapshot'));
  const unkBinDir = createFakeMergeBinDir(t);
  const unkResultFile = join(unkHome, 'unk-result.json');
  const h1NodeId = f.ledger.getMachine('h1')!.nodeId;
  const unkOutputSource = await reserveRunOutput(unkNodeDir, h1NodeId, `tasks/${child.id}/runs/${r1.id}`, unkSnap);
  const unkExit = await runWatch({
    dataDir: unkNodeDir,
    nodeId: h1NodeId,
    ...(unkOutputSource ? { source: unkOutputSource } : {}),
    runDir: `tasks/${child.id}/runs/${r1.id}`,
    round: 1,
    argv: [process.execPath, join(unkBinDir, 'fake-merge-worker.mjs')],
    env: {
      HOME: unkHome,
      PATH: `${unkBinDir}:${process.env.PATH ?? ''}`,
      TYCHO_TEST_MERGE_API: unkApi.url,
      TYCHO_TEST_BRIEF: join(unkBox.runDir, 'snapshot', 'brief.md'),
      TYCHO_TEST_RESULT: unkResultFile,
      TYCHO_TEST_CLI: 'gh',
    },
    credentialVariable: null,
    githubToken: 'ghp_unk_check_token',
    timeoutMs: 30_000,
  });
  assert.equal(unkExit, 0);
  const unkWorkerRes = JSON.parse(readFileSync(unkResultFile, 'utf8')) as { hasGit: boolean; receipt: Record<string, unknown> };
  assert.equal(unkWorkerRes.hasGit, false);
  f.ledger.markRunRunning(r1.id);
  f.ledger.settleRun(r1.id, 0, unkWorkerRes.receipt as never);
  assert.equal(f.task(child.id).state, 'held', '非合法提交号或未知收讫不得误判已合入');
  assert.equal(f.peek(`SELECT 1 FROM change WHERE action = 'task.integrate'`).length, 0);
  assert.equal(f.ledger.listTriggerFires({ triggerId: heard.id, limit: 10 }).length, 0);
  assert.equal(f.peek(`SELECT 1 FROM push WHERE kind = 'integrated'`).length, 0);

  // Round 2: lost / null receipt -> MUST NOT mark integrated!
  f.ledger.resumeTask(child.id, USER);
  await dispatcher.tick();
  const r2 = launched[1]!;
  f.ledger.markRunRunning(r2.id);
  f.ledger.settleRun(r2.id, null, null, { kind: 'lost', lost: { basis: 'presumed' } });
  assert.equal(f.peek(`SELECT 1 FROM change WHERE action = 'task.integrate'`).length, 0);

  // Round 3: genuine merge success (even if a queued input sits on child) -> settles parent & child ONCE with ZERO phantom auto_continue!
  if (f.task(child.id).state === 'held') f.ledger.resumeTask(child.id, USER);
  await dispatcher.tick();
  const r3 = launched[2]!;
  f.ledger.markRunRunning(r3.id);
  f.ledger.addInput(child.id, '补充说明', USER);
  f.ledger.settleRun(r3.id, 0, {
    status: 'done',
    summary: '已合入',
    artifacts: [{ kind: 'report', ref: 'r.md' }, { kind: 'commit', ref: MERGED_COMMIT }],
  });
  assert.equal(f.peek(`SELECT 1 FROM change WHERE action = 'task.auto_continue' AND task_id = ?`, child.id).length, 0, '合入任务结算不得产生虚假 task.auto_continue');
  // Repeat settleRun on same run -> idempotent!
  f.ledger.settleRun(r3.id, 0, {
    status: 'done',
    summary: '已合入',
    artifacts: [{ kind: 'report', ref: 'r.md' }, { kind: 'commit', ref: MERGED_COMMIT }],
  });
  // Even a second manual landing child settling for the same parent/commit (with UPPERCASE SHA + trailing slash PR) MUST NOT duplicate parent integration!
  const dupChild = f.ledger.createTask({
    projectId: f.projectId,
    parentId: parent.id,
    sourceId: repo!.id,
    title: '重复合入',
    goal: '合入',
    landing: { of: parent.id, pr: `${GH_PR_URL}/`, commit: SRC_COMMIT.toUpperCase() },
  }, USER);
  f.ledger.queueTask(dupChild.id, USER);
  const dupRun = f.ledger.createRun(dupChild.id, {
    login: LOGIN,
    machine: f.ledger.getMachine('h1')!,
    expectedRevision: dupChild.revision,
    snapshot: { timeout_ms: RUN_LIMIT_MS, brief: 'b' },
  }, USER);
  f.ledger.markRunRunning(dupRun.id);
  f.ledger.settleRun(dupRun.id, 0, {
    status: 'done',
    summary: '重复回执',
    artifacts: [{ kind: 'commit', ref: MERGED_COMMIT }],
  });

  assert.equal(f.task(child.id).state, 'done');
  assert.equal(f.peek(`SELECT 1 FROM change WHERE action = 'task.integrate' AND task_id = ?`, parent.id).length, 1, '父任务合入审计严格仅一次');
  assert.equal(f.ledger.listTriggerFires({ triggerId: heard.id, limit: 10 }).length, 1, 'merged 内部事件严格仅一次');
  assert.equal(f.peek(`SELECT 1 FROM push WHERE kind = 'integrated'`).length, 1, 'integrated 推送严格仅一次');
  const afterRes = await callRouter('integrate_task', { task_id: parent.id });
  assert.equal(afterRes.isError, true);
  assert.match(afterRes.text, /已经并入主线/);
});

test('URL 与仓库身份纯函数矩阵 + 控制台 POST /api/tasks/:id/integrate 错仓拒收', async (t) => {
  assert.deepEqual(parsePullRequestUrl('https://github.com/Acme/Demo/pull/245/'), {
    platform: 'github',
    scheme: 'https',
    host: 'github.com',
    port: '',
    repoPath: 'acme/demo',
    number: '245',
    repoUrl: 'https://github.com/Acme/Demo',
  });
  assert.deepEqual(parsePullRequestUrl('https://gitlab.example.test:8443/team/sub/app/-/merge_requests/19'), {
    platform: 'gitlab',
    scheme: 'https',
    host: 'gitlab.example.test',
    port: '8443',
    repoPath: 'team/sub/app',
    number: '19',
    repoUrl: 'https://gitlab.example.test:8443/team/sub/app',
  });
  for (const bad of [
    'https://github.com/acme/demo/pull/245/files',
    'https://github.com/acme/demo/pull/245?w=1',
    'https://github.com/acme/demo/pull/245?',
    'https://github.com/acme/demo/pull/245#comment',
    'https://github.com/acme/demo/pull/245#',
    'https://user:pass@github.com/acme/demo/pull/245',
    'https://@github.com/acme/demo/pull/245',
    'https://github.com/evil/../acme/demo/pull/245',
    'https://github.com/acme/demo/./pull/245',
    'https://github.com/acme/demo\\pull\\245',
    'http://github.com/acme/demo/pull/245',
    'https://github.com:8443/acme/demo/pull/245',
    'http://gitlab.com/acme/demo/-/merge_requests/1',
    'https://github.com/acme/demo/pull/0',
    'https://github.com/acme/demo/issues/245',
    'https://gitlab.com/solo/-/merge_requests/1',
    'https://custom.forge/changes/7',
  ]) {
    assert.equal(parsePullRequestUrl(bad), null, bad);
  }
  assert.equal(parseRepoIdentity('git@github.com:Acme/Demo.git')?.repoPath, 'acme/demo');
  assert.equal(parseRepoIdentity('https://github.com/evil/../acme/demo.git?x=1'), null);
  assert.equal(comparePullRequestToRepo('https://github.com/Acme/Demo/pull/245', 'git@github.com:acme/demo.git'), 'match');
  assert.equal(comparePullRequestToRepo('https://github.com/acme/demo/pull/245', 'ssh://git@github.com:22/acme/demo.git'), 'match');
  assert.equal(comparePullRequestToRepo('https://github.com/acme/demo/pull/245', 'ssh://git@github.com:2222/acme/demo.git'), 'mismatch');
  assert.equal(comparePullRequestToRepo('http://github.com/acme/demo/pull/245', 'git@github.com:acme/demo.git'), 'mismatch');
  assert.equal(comparePullRequestToRepo('http://gitlab.example.test/team/app/-/merge_requests/19', 'https://gitlab.example.test/team/app.git'), 'mismatch');
  assert.equal(comparePullRequestToRepo('https://github.com/evil/other/pull/999?w=1', 'git@github.com:acme/demo.git'), 'mismatch');
  assert.equal(comparePullRequestToRepo('https://github.com/evil/other/pull/999#disc', 'git@github.com:acme/demo.git'), 'mismatch');
  assert.equal(comparePullRequestToRepo('https://github.com/evil/other/pull/999/files', 'git@github.com:acme/demo.git'), 'mismatch');
  assert.equal(comparePullRequestToRepo('https://github.com/%65vil/other/pull/999', 'git@github.com:acme/demo.git'), 'mismatch');
  assert.equal(comparePullRequestToRepo('https://github.com/acme/demo/%2e%2e/%2e%2e/evil/other/pull/999', 'git@github.com:acme/demo.git'), 'mismatch');
  assert.equal(comparePullRequestToRepo('https://github.com/evil%2fother/x/pull/999', 'git@github.com:acme/demo.git'), 'mismatch');
  assert.equal(comparePullRequestToRepo('https://github.com/evil//other/pull/999', 'git@github.com:acme/demo.git'), 'mismatch');
  assert.equal(comparePullRequestToRepo('https://github.com/evil/other/issues/999', 'git@github.com:acme/demo.git'), 'mismatch');
  assert.equal(comparePullRequestToRepo('https://github.com/acme/demo-evil/issues/999', 'git@github.com:acme/demo.git'), 'mismatch');
  assert.equal(comparePullRequestToRepo('https://github.com/acme/demo/pull/245?title=hello%20world', 'git@github.com:acme/demo.git'), 'unverifiable');
  assert.equal(comparePullRequestToRepo('https://gitlab.com/evil/other/merge_requests/1', 'git@gitlab.com:acme/demo.git'), 'mismatch');
  assert.equal(comparePullRequestToRepo('https://evil.example.com/acme/demo/changes/1', 'git@github.com:acme/demo.git'), 'mismatch');
  assert.equal(comparePullRequestToRepo('https://github.com/acme/demo/pull/245?w=1', 'git@github.com:acme/demo.git'), 'unverifiable');
  assert.equal(comparePullRequestToRepo('https://gitlab.example.test:8443/team/sub/app/-/merge_requests/19', 'ssh://git@gitlab.example.test:2222/team/sub/app.git'), 'match');
  assert.equal(comparePullRequestToRepo('https://gitlab.example.test:8443/team/sub/app/-/merge_requests/19', 'https://gitlab.example.test:9443/team/sub/app.git'), 'mismatch');
  assert.equal(comparePullRequestToRepo('https://github.com:8443/acme/demo/pull/245', 'git@github.com:acme/demo.git'), 'mismatch');
  assert.equal(comparePullRequestToRepo('https://github.com/other/demo/pull/245', 'git@github.com:acme/demo.git'), 'mismatch');
  assert.equal(comparePullRequestToRepo('https://github.com/acme/demo/pull/245', 'git@gh-alias:acme/demo.git'), 'unverifiable');
  assert.equal(comparePullRequestToRepo('https://github.com/other/demo/pull/245', 'git@gh-alias:acme/demo.git'), 'mismatch');
  assert.equal(isFullCommitSha(SRC_COMMIT), true);
  assert.equal(isFullCommitSha('a'.repeat(64)), true);
  assert.equal(isFullCommitSha('c0ffee'), false);
  assert.equal(isMergedCommitRef('abcdef1'), true);
  assert.equal(isMergedCommitRef('unknown'), false);

  // Console POST /api/tasks/:id/integrate refuses wrong-repo PR with 400
  const { f, post } = await consoleApp(t);
  f.ledger.setProjectSources(f.projectId, [{ kind: 'repo', url: GH_REPO_URL }], USER);
  const [repo] = f.ledger.projectSources(f.projectId);
  const badTask = f.ledger.createTask({ projectId: f.projectId, title: '错仓任务', goal: '实现', sourceId: repo!.id }, USER);
  f.ledger.queueTask(badTask.id, USER);
  const run = f.ledger.createRun(badTask.id, { ...f.login, snapshot: { timeout_ms: RUN_LIMIT_MS, brief: 'b', source: snapshotSourceOf(repo!) }, expectedRevision: badTask.revision }, USER);
  f.ledger.markRunRunning(run.id);
  f.ledger.settleRun(run.id, 0, {
    status: 'done',
    summary: '开了错仓 PR',
    artifacts: [{ kind: 'commit', ref: SRC_COMMIT }, { kind: 'pr', ref: 'https://github.com/other/wrong/pull/1' }],
  });
  f.ledger.acceptTask(badTask.id, '看过', USER);
  assert.equal((await post(`/api/tasks/${badTask.id}/integrate`, {})).status, 400);
});
