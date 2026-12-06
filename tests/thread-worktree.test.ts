// What this file guards: two threads of one hot repository that run at the same time must not
// write one working directory — no shared index, no shared HEAD, no silently lost untracked file,
// and no second start quietly handed a workspace the first one still holds. It also guards every
// place the module must refuse instead of guess: a key that is a path, a directory that is not
// this repository's worktree, a HEAD that drifted away from what was recorded, a directory that is
// not a repository at all, a removal that would take uncommitted work with it, and a removal that
// would follow a junction out of the workspace and delete what the main library keeps there.
import './guard.ts';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, rmdirSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';
import { test } from 'node:test';
import { runGitProcess } from '../service/git-process.ts';
import { processStart } from '../service/lock.ts';
import { hasGit, scratchRepo, type ScrapRepo } from './git-repo.ts';
import {
  acquireWorkspace,
  inspectWorkspace,
  pruneStaleLeases,
  releaseWorkspace,
  WorkspaceError,
  type WorkspaceErrorCode,
} from '../node/thread-worktree.ts';

const noGit = hasGit() ? false : '这台机器上没有可用的 git';
// A machine that cannot say when a process began cannot tell a reused pid from its holder.
const noProcessStart = processStart(process.pid) === undefined ? '这台机器读不到进程的启动时刻' : false;

// Where the module keeps what it manages under its default managed root, the repository's own Git
// directory: one key's claim, one key's record, and the repository's one metadata lock. A test
// writes these directly to stage exactly what a crash or a takeover leaves behind.
const managedRootOf = (repo: string): string => join(repo, '.git', 'tycho-worktrees');
const claimFileOf = (repo: string, key: string): string => join(managedRootOf(repo), '.leases', `${key}.json`);
const metaFileOf = (repo: string, key: string): string => join(managedRootOf(repo), '.meta', `${key}.json`);
const lockFileOf = (repo: string): string => join(repo, '.git', 'tycho-worktrees.lock');

// What one claim file says its holder is called. Null when it is not there, and when it is not
// readable yet — both are the same answer to a caller waiting for another promise to get there.
function leaseOwnerOf(path: string): string | null {
  try {
    const value = JSON.parse(readFileSync(path, 'utf8')) as { owner?: unknown };
    return typeof value.owner === 'string' ? value.owner : null;
  } catch {
    return null;
  }
}

// Waiting for something another promise has to do first. The thing waited for is a real state on
// disk, and a state that never arrives is said out loud rather than waited out for ever.
async function waitFor(ready: () => boolean, what: string): Promise<void> {
  for (let attempt = 0; attempt < 400; attempt += 1) {
    if (ready()) return;
    await sleep(25);
  }
  throw new Error(`等了 10 秒还没等到：${what}`);
}

async function say(cwd: string, args: readonly string[]): Promise<{ code: number; out: string; err: string }> {
  try {
    const { stdout, stderr } = await runGitProcess(args, { cwd, env: process.env, timeout: 60_000 });
    return { code: 0, out: stdout, err: stderr };
  } catch (error) {
    const held = error as { code?: unknown; stdout?: unknown; stderr?: unknown };
    return {
      code: typeof held.code === 'number' ? held.code : -1,
      out: typeof held.stdout === 'string' ? held.stdout : '',
      err: typeof held.stderr === 'string' ? held.stderr : '',
    };
  }
}

async function ok(cwd: string, args: readonly string[]): Promise<string> {
  const answer = await say(cwd, args);
  assert.equal(answer.code, 0, `git ${args.join(' ')} 不该失败：${answer.err}`);
  return answer.out;
}

// A refusal is only worth anything if it says which refusal it is.
function refusedWith(code: WorkspaceErrorCode): (error: unknown) => boolean {
  return (error: unknown) => {
    assert.ok(error instanceof WorkspaceError, `要的是 WorkspaceError（${code}），来的是 ${String(error)}`);
    assert.equal(error.code, code);
    return true;
  };
}

async function writeAndCommit(dir: string, file: string, text: string, message: string): Promise<void> {
  writeFileSync(join(dir, file), text);
  await ok(dir, ['add', '-A']);
  await ok(dir, ['commit', '-q', '-m', message]);
}

const headOf = async (dir: string): Promise<string> => (await ok(dir, ['rev-parse', 'HEAD'])).trim();
// A directory link goes with `rmdir` on Windows and `unlink` elsewhere; a test that leaves one
// behind must take the link itself away, never what it points at.
function removeLinkAt(path: string): void {
  try {
    rmdirSync(path);
    return;
  } catch {
    // Not a directory link (or gone already): a file link, or nothing.
  }
  try {
    unlinkSync(path);
  } catch {
    // Gone already.
  }
}

const worktreePaths = async (repo: string): Promise<string[]> =>
  (await ok(repo, ['worktree', 'list', '--porcelain']))
    .split('\n')
    .filter((line) => line.startsWith('worktree '))
    .map((line) => line.slice('worktree '.length).trim());

test('两条线程从同一基线各写各的：独立目录、独立分支、独立 index，合并时是真实冲突', { skip: noGit }, async (t) => {
  const repo: ScrapRepo = scratchRepo(t, 'wave2b-same-base');
  const base = repo.head();
  const [a, b] = await Promise.all([
    acquireWorkspace({ repoRoot: repo.dir, key: 'thread-a' }, { owner: 'a' }),
    acquireWorkspace({ repoRoot: repo.dir, key: 'thread-b' }, { owner: 'b' }),
  ]);

  assert.equal(a.created, true);
  assert.equal(a.reused, false);
  assert.equal(b.created, true);
  assert.equal(b.reused, false);
  assert.notEqual(a.dir, b.dir, '两条线程不在一个目录里');
  assert.notEqual(a.branch, b.branch, '两条线程不在一个分支上');
  assert.equal(a.baseCommit, base);
  assert.equal(b.baseCommit, base);
  assert.equal(a.head, base);
  assert.equal(b.head, base);
  assert.equal(a.branch, 'tycho/thread/thread-a');
  assert.equal(b.branch, 'tycho/thread/thread-b');

  // The same file, at the same time, in two threads: neither sees the other.
  await Promise.all([
    writeAndCommit(a.dir, 'README.md', 'A 写的', 'a: same file'),
    writeAndCommit(b.dir, 'README.md', 'B 写的', 'b: same file'),
  ]);
  assert.equal(readFileSync(join(a.dir, 'README.md'), 'utf8'), 'A 写的');
  assert.equal(readFileSync(join(b.dir, 'README.md'), 'utf8'), 'B 写的');
  assert.equal(readFileSync(join(repo.dir, 'README.md'), 'utf8'), '先是这个', '主库的工作树没有被两条线程碰到');
  assert.notEqual(await headOf(a.dir), await headOf(b.dir), '各自的提交各在各的分支上');
  assert.equal((await ok(a.dir, ['log', '-1', '--format=%s'])).trim(), 'a: same file');
  assert.equal((await ok(b.dir, ['log', '-1', '--format=%s'])).trim(), 'b: same file');
  assert.equal((await ok(repo.dir, ['status', '--porcelain'])), '', '主库工作树干净');
  assert.equal(await headOf(repo.dir), base, '主库的 HEAD 没动');
  assert.equal((await worktreePaths(repo.dir)).length, 3, '主库 + 两条线程');

  // The real diff each thread produced, and the real conflict when both come back.
  assert.match(await ok(repo.dir, ['diff', `main...${a.branch}`, '--', 'README.md']), /\+A 写的/);
  assert.match(await ok(repo.dir, ['diff', `main...${b.branch}`, '--', 'README.md']), /\+B 写的/);
  await ok(repo.dir, ['merge', '--no-edit', a.branch]);
  assert.equal(readFileSync(join(repo.dir, 'README.md'), 'utf8'), 'A 写的');
  const conflict = await say(repo.dir, ['merge', '--no-edit', b.branch]);
  assert.notEqual(conflict.code, 0, '两份都改了同一个文件，合并必须冲突');
  assert.match(await ok(repo.dir, ['status', '--porcelain', '--', 'README.md']), /^UU /m, '是真的合并冲突，不是被拒');
  assert.match(readFileSync(join(repo.dir, 'README.md'), 'utf8'), /<<<<<<</);
  await ok(repo.dir, ['merge', '--abort']);
  assert.equal((await ok(repo.dir, ['status', '--porcelain'])), '');
});

test('多条线程同时开工不撞 .git/worktrees 和 index.lock：建 worktree 也走元数据锁', { skip: noGit }, async (t) => {
  const repo = scratchRepo(t, 'wave2b-metadata-lock');
  const keys = ['lock-1', 'lock-2', 'lock-3', 'lock-4', 'lock-5', 'lock-6'];
  const all = await Promise.all(keys.map((key) => acquireWorkspace({ repoRoot: repo.dir, key: key }, { owner: key })));

  assert.equal(new Set(all.map((space) => space.dir)).size, keys.length, '每条线程一个自己的目录');
  assert.equal(new Set(all.map((space) => space.branch)).size, keys.length, '每条线程一个自己的分支');
  for (const space of all) {
    assert.equal(space.created, true);
    assert.equal(existsSync(join(space.dir, '.git')), true, `${space.key} 的 worktree 真的建出来了`);
    assert.equal((await ok(space.dir, ['symbolic-ref', '--short', '-q', 'HEAD'])).trim(), space.branch);
  }
  assert.equal((await worktreePaths(repo.dir)).length, keys.length + 1, '每条线程都被 Git 记为一个 worktree，没有半条');
  // The metadata lock is named after the repository, so it sits beside the repository's own Git
  // directory and is gone once the last writer is done.
  const commonDir = (await ok(repo.dir, ['rev-parse', '--git-common-dir'])).trim();
  const lockPath = resolve(repo.dir, commonDir, 'tycho-worktrees.lock');
  assert.equal(existsSync(lockPath), false, '元数据锁用完全部还回去了');
  assert.equal((await ok(repo.dir, ['status', '--porcelain'])), '', '主库工作树干净');

  // A lock left behind by a process that is long gone is taken over, and taking it over is what
  // shows the create path goes through the repository's one lock: a path that never looked at the
  // lock would leave this foreign file sitting here. The moment is older than any hold this module
  // can legitimately take (GIT_COMMANDS_PER_HOLD × GIT_TIMEOUT_MS), which is the point: while a
  // holder could still be working, the clock alone is not a reason to take its lock.
  writeFileSync(lockPath, `${JSON.stringify({ token: '一个已经不在的持有者留下的', pid: process.pid, at: Date.now() - 1_800_000 })}\n`);
  const afterTakeover = await acquireWorkspace({ repoRoot: repo.dir, key: 'lock-after-stale' }, { owner: 'takeover' });
  assert.equal(afterTakeover.created, true);
  assert.equal(existsSync(lockPath), false, '接管过之后锁也还回去了');
});

test('同一个工作区的第二份并发启动被确定性拒绝，释放必须对上租约号', { skip: noGit }, async (t) => {
  const repo = scratchRepo(t, 'wave2b-lease');
  const binding = { repoRoot: repo.dir, key: 'lease-1' };
  const held = await acquireWorkspace(binding, { owner: 'first' });

  await assert.rejects(() => acquireWorkspace(binding, { owner: 'second' }), refusedWith('WORKSPACE_BUSY'));
  const atOnce = await Promise.allSettled([acquireWorkspace(binding), acquireWorkspace(binding)]);
  assert.deepEqual(atOnce.map((result) => result.status), ['rejected', 'rejected'], '同时开工也不会有人拿到');
  for (const result of atOnce) {
    assert.ok(result.status === 'rejected' && result.reason instanceof WorkspaceError && result.reason.code === 'WORKSPACE_BUSY');
  }

  await assert.rejects(
    () => releaseWorkspace({ repoRoot: binding.repoRoot, key: binding.key, leaseId: '不是这一份' }),
    refusedWith('LEASE_MISMATCH'),
  );
  await assert.rejects(
    () => releaseWorkspace({ repoRoot: binding.repoRoot, key: binding.key, leaseId: '不是这一份' }, { mode: 'remove' }),
    refusedWith('LEASE_MISMATCH'),
  );
  assert.equal(existsSync(held.dir), true, '租约号对不上时连摘除都别想');
  assert.equal((await inspectWorkspace(binding)).lease?.leaseId, held.leaseId, '拒绝释放之后租约还在原主手里');

  // The same repository reached through a link is the same workspace: one claim, one directory,
  // one branch — never a second workspace that would sit on top of the first.
  const aliasRoot = mkdtempSync(join(tmpdir(), 'tycho-wave2b-alias-'));
  const alias = join(aliasRoot, 'linked-repo');
  t.after(() => {
    removeLinkAt(alias);
    rmSync(aliasRoot, { recursive: true, force: true });
  });
  symlinkSync(repo.dir, alias, process.platform === 'win32' ? 'junction' : 'dir');
  const throughLink = await inspectWorkspace({ repoRoot: alias, key: binding.key });
  assert.equal(throughLink.dir, held.dir, '换了写法还是同一个受管路径');
  assert.equal(throughLink.repoRoot, (await inspectWorkspace(binding)).repoRoot, 'canonical 仓库根也是同一个');
  assert.equal(throughLink.lease?.leaseId, held.leaseId, '同一个工作区只有一份租约');
  await assert.rejects(() => acquireWorkspace({ repoRoot: alias, key: binding.key }), refusedWith('WORKSPACE_BUSY'));

  const released = await releaseWorkspace(held);
  assert.equal(released.released, true);
  assert.equal(released.mode, 'keep');
  assert.equal(released.worktree, 'kept', '默认保留热工作区');
  assert.equal((await inspectWorkspace(binding)).lease, null, '释放之后租约没了');

  const again = await acquireWorkspace(binding);
  assert.equal(again.reused, true, '释放后同一个 key 拿回来的是同一个现场');
  assert.equal(again.dir, held.dir);
});

test('租约在等仓库元数据锁的那段时间换了主：先来的那个不会拿到已经不属于它的工作区', { skip: noGit }, async (t) => {
  const repo = scratchRepo(t, 'wave2b-lease-handover');
  const binding = { repoRoot: repo.dir, key: 'handover-1' };

  // A live process holds the repository's metadata lock, so both callers below claim the workspace
  // and then wait on it. That wait is the window this test is about: a claim can run out while its
  // holder is still waiting for the lock.
  const lockPath = lockFileOf(repo.dir);
  writeFileSync(lockPath, `${JSON.stringify({ token: '拿着锁不放的那个', pid: process.pid, at: Date.now() })}\n`);
  t.after(() => {
    try {
      unlinkSync(lockPath);
    } catch {
      // The lock was already let go.
    }
  });

  const first = acquireWorkspace(binding, { owner: 'first', ttlMs: 50 });
  const claimPath = claimFileOf(repo.dir, binding.key);
  const refused = assert.rejects(() => first, refusedWith('WORKSPACE_BUSY'));
  await waitFor(() => leaseOwnerOf(claimPath) === 'first', '第一个人的租约写下来');
  await sleep(200); // 第一份租约已经过了时限
  const second = acquireWorkspace(binding, { owner: 'second' });
  await waitFor(() => leaseOwnerOf(claimPath) === 'second', '第二个人的租约接管了这个工作区');
  unlinkSync(lockPath); // 拿着锁的那个让开，两个等待者一前一后进去

  await refused;
  const held = await second;
  assert.equal(leaseOwnerOf(claimPath), 'second', '接管者的租约还在，先来的那个没有把它删掉');
  assert.equal((await inspectWorkspace(binding)).lease?.leaseId, held.leaseId, '工作区只有一个持有者');
  assert.equal((await inspectWorkspace(binding)).lease?.owner, 'second');
  assert.equal((await worktreePaths(repo.dir)).length, 2, '受管路径上只建了一个工作区');
  assert.equal(existsSync(join(held.dir, 'README.md')), true, '接管到的现场是好的');
});

test('过期租约可以被接管，还在生效的不会被清掉', { skip: noGit }, async (t) => {
  const repo = scratchRepo(t, 'wave2b-expiry');

  // A claim with a life long enough that the assertions below are about the claim, not the clock.
  const heldKey = { repoRoot: repo.dir, key: 'held-1' };
  const held = await acquireWorkspace(heldKey, { owner: 'brief', ttlMs: 300_000 });
  assert.equal((await inspectWorkspace(heldKey)).lease?.stale, false, '还在生效的租约不是失效的');
  const stillHeld = await pruneStaleLeases(repo.dir);
  assert.equal(stillHeld.scanned, 1);
  assert.equal(stillHeld.kept, 1);
  assert.deepEqual(stillHeld.pruned, []);
  await assert.rejects(() => acquireWorkspace(heldKey), refusedWith('WORKSPACE_BUSY'));
  assert.equal((await inspectWorkspace(heldKey)).lease?.leaseId, held.leaseId);

  // A claim that has run out can be taken over, and nothing waits on the clock between the claim
  // running out and the look that decides it.
  const expiringKey = { repoRoot: repo.dir, key: 'expiring-1' };
  const expiring = await acquireWorkspace(expiringKey, { owner: 'brief', ttlMs: 50 });
  await sleep(200);
  assert.equal((await inspectWorkspace(expiringKey)).lease?.stale, true, '过了时限就是过期的');
  const cleaned = await pruneStaleLeases(repo.dir);
  assert.equal(cleaned.pruned.length, 1);
  assert.equal(cleaned.pruned[0]!.reason, 'expired');
  assert.equal(cleaned.pruned[0]!.leaseId, expiring.leaseId);

  const taken = await acquireWorkspace(expiringKey, { owner: 'takeover' });
  assert.equal(taken.reused, true, '接管的是同一个工作区，不是新的一份');
  assert.notEqual(taken.leaseId, expiring.leaseId);
  assert.ok(existsSync(join(taken.dir, 'README.md')), '工作区的东西一样没少');
});

test('持有者的 pid 落到别的进程手里时，那份租约是可证明失效的；读不出来的文件不碰', { skip: noGit || noProcessStart }, async (t) => {
  const repo = scratchRepo(t, 'wave2b-reused-pid');
  const binding = { repoRoot: repo.dir, key: 'reused-1' };
  const first = await acquireWorkspace(binding, { owner: 'gone' });

  // The process wearing that pid is alive and the claim has not run out — but it is not the process
  // the claim was written for, so the claim is provably not held any more.
  const claim = JSON.parse(readFileSync(claimFileOf(repo.dir, 'reused-1'), 'utf8')) as Record<string, unknown>;
  claim.pid_start = '另一个进程的启动时刻';
  writeFileSync(claimFileOf(repo.dir, 'reused-1'), `${JSON.stringify(claim)}\n`);
  assert.equal((await inspectWorkspace(binding)).lease?.stale, true);

  const cleaned = await pruneStaleLeases(repo.dir);
  assert.equal(cleaned.pruned.length, 1);
  assert.equal(cleaned.pruned[0]!.reason, 'reused-pid');
  const taken = await acquireWorkspace(binding, { owner: 'takeover' });
  assert.equal(taken.reused, true);
  assert.notEqual(taken.leaseId, first.leaseId);

  // A file that cannot be read as a claim is left where it is and reported: what cannot be read
  // cannot be proven stale.
  writeFileSync(claimFileOf(repo.dir, 'unreadable-1'), '{ 这不是一份租约');
  const looked = await pruneStaleLeases(repo.dir);
  assert.deepEqual(looked.unreadable, ['unreadable-1']);
  assert.equal(existsSync(claimFileOf(repo.dir, 'unreadable-1')), true, '读不出来的文件留在原地');
});

test('外层 Git 环境变量指着别处，workspace 也只认这个仓库', { skip: noGit }, async (t) => {
  const repo = scratchRepo(t, 'wave2b-git-env');
  const elsewhere = mkdtempSync(join(tmpdir(), 'tycho-wave2b-elsewhere-'));
  t.after(() => rmSync(elsewhere, { recursive: true, force: true }));
  const saved = new Map(['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE'].map((name) => [name, process.env[name]]));
  process.env.GIT_DIR = join(elsewhere, '.git');
  process.env.GIT_WORK_TREE = elsewhere;
  process.env.GIT_INDEX_FILE = join(elsewhere, 'index');
  try {
    const space = await acquireWorkspace({ repoRoot: repo.dir, key: 'env-1' });
    assert.equal(space.created, true);
    assert.equal(readFileSync(join(space.dir, 'README.md'), 'utf8'), '先是这个', '工作区是从这个仓库切出来的');
    assert.equal(existsSync(join(elsewhere, '.git')), false, '别处没有被当成仓库');
  } finally {
    for (const [name, value] of saved) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
  assert.equal((await worktreePaths(repo.dir)).length, 2, '这条线程照样登记在这个仓库里');
});

test('进程崩了以后接管的工作区，把提交、未提交和未跟踪的文件全留下', { skip: noGit }, async (t) => {
  const repo = scratchRepo(t, 'wave2b-crash');
  const key = 'crash-1';
  const binding = { repoRoot: repo.dir, key: key };

  // A real crash: a child process takes the workspace, works in it, and exits without releasing.
  const moduleUrl = pathToFileURL(join(import.meta.dirname, '..', 'node', 'thread-worktree.ts')).href;
  const script = `
    import { writeFileSync } from 'node:fs';
    import { execFileSync } from 'node:child_process';
    const { acquireWorkspace } = await import(${JSON.stringify(moduleUrl)});
    const space = await acquireWorkspace({ repoRoot: ${JSON.stringify(repo.dir)}, key: ${JSON.stringify(key)} }, { owner: 'crashed' });
    writeFileSync(space.dir + '/committed.txt', '提交过的\\n');
    execFileSync('git', ['-C', space.dir, 'add', '-A']);
    execFileSync('git', ['-C', space.dir, 'commit', '-q', '-m', 'crashed: committed']);
    writeFileSync(space.dir + '/README.md', '没提交的改动\\n');
    writeFileSync(space.dir + '/untracked.txt', '没跟踪的文件\\n');
  `;
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', script], { encoding: 'utf8', cwd: repo.dir });
  assert.equal(child.status, 0, `崩溃现场的子进程没能建出工作区：${child.stderr}`);

  const afterCrash = await inspectWorkspace(binding);
  assert.equal(afterCrash.exists, true);
  assert.equal(afterCrash.worktreeOfRepo, true);
  assert.equal(afterCrash.lease?.stale, true, '持有者的进程已经不在了');
  assert.equal(afterCrash.dirty, true, '没提交的改动和没跟踪的文件都还在现场');

  const cleaned = await pruneStaleLeases(repo.dir);
  assert.equal(cleaned.pruned.length, 1);
  assert.equal(cleaned.pruned[0]!.reason, 'dead-process');

  const taken = await acquireWorkspace(binding, { owner: 'takeover' });
  assert.equal(taken.reused, true, '接管的是崩溃留下的那个工作区');
  assert.equal(taken.dir, afterCrash.dir);
  assert.equal(taken.head, afterCrash.head);
  assert.equal(readFileSync(join(taken.dir, 'committed.txt'), 'utf8'), '提交过的\n', '提交过的文件还在');
  assert.equal(readFileSync(join(taken.dir, 'README.md'), 'utf8'), '没提交的改动\n', '没提交的改动还在');
  assert.equal(readFileSync(join(taken.dir, 'untracked.txt'), 'utf8'), '没跟踪的文件\n', '没跟踪的文件还在');

  // A clean hand-over keeps them too.
  await releaseWorkspace(taken);
  const next = await acquireWorkspace(binding, { owner: 'round-2' });
  assert.equal(next.reused, true);
  assert.equal(next.head, taken.head);
  assert.equal(readFileSync(join(next.dir, 'untracked.txt'), 'utf8'), '没跟踪的文件\n');
  assert.equal((await ok(next.dir, ['log', '-1', '--format=%s'])).trim(), 'crashed: committed', '分支上的提交一笔没少');
});

test('有没提交的东西时摘除被拒，force 才摘：主库、分支和别的工作区都不受影响', { skip: noGit }, async (t) => {
  const repo = scratchRepo(t, 'wave2b-dirty');
  const base = repo.head();
  const a = await acquireWorkspace({ repoRoot: repo.dir, key: 'dirty-a' });
  const b = await acquireWorkspace({ repoRoot: repo.dir, key: 'dirty-b' });
  writeFileSync(join(a.dir, 'README.md'), '改了没提交\n');
  writeFileSync(join(a.dir, 'untracked.txt'), '没跟踪\n');

  await assert.rejects(() => releaseWorkspace(a, { mode: 'remove' }), refusedWith('WORKSPACE_DIRTY'));
  assert.equal(existsSync(a.dir), true, '拒绝之后现场原样');
  assert.equal(readFileSync(join(a.dir, 'README.md'), 'utf8'), '改了没提交\n');
  assert.equal(readFileSync(join(a.dir, 'untracked.txt'), 'utf8'), '没跟踪\n');
  assert.equal((await inspectWorkspace({ repoRoot: repo.dir, key: 'dirty-a' })).lease?.leaseId, a.leaseId);

  const removed = await releaseWorkspace(a, { mode: 'remove', force: true });
  assert.equal(removed.worktree, 'removed');
  assert.equal(removed.dirty, true, '如实报告摘除时有没提交的东西');
  assert.equal(existsSync(a.dir), false);
  assert.equal((await ok(repo.dir, ['rev-parse', '--verify', 'refs/heads/' + a.branch])).trim(), base, '分支和它的提交留着');

  assert.equal(existsSync(join(b.dir, '.git')), true, '另一条线程的工作区没被牵连');
  assert.equal((await ok(b.dir, ['status', '--porcelain'])), '');
  assert.equal(existsSync(join(repo.dir, 'README.md')), true);
  assert.equal((await ok(repo.dir, ['status', '--porcelain'])), '', '主库工作树干净');
  assert.equal(await headOf(repo.dir), base);
  assert.equal((await worktreePaths(repo.dir)).length, 2, '主库 + 剩下那条线程');
});

test('热复用只认身份齐备的工作区：非法 key、非 Git 目录、别的基线、HEAD 漂移都确定性拒绝', { skip: noGit }, async (t) => {
  const repo = scratchRepo(t, 'wave2b-identity');
  const binding = { repoRoot: repo.dir, key: 'hot-1' };
  const first = await acquireWorkspace(binding, { owner: 'first' });
  assert.equal(first.created, true);
  assert.equal(first.reused, false);
  await releaseWorkspace(first);
  assert.equal((await inspectWorkspace(binding)).lease, null);

  const again = await acquireWorkspace(binding, { owner: 'second' });
  assert.equal(again.created, false);
  assert.equal(again.reused, true, 'keep 之后再来是同一个热工作区');
  assert.equal(again.dir, first.dir);
  assert.equal(again.branch, first.branch);
  assert.equal(again.head, first.head);
  assert.equal(again.baseCommit, first.baseCommit);
  assert.equal(again.reused && (await inspectWorkspace(binding)).worktreeOfRepo, true);
  await releaseWorkspace(again);

  // A different base than the one the workspace was cut from is not this workspace.
  const later = repo.commit('后来的一笔.txt', '另一条线');
  await assert.rejects(
    () => acquireWorkspace({ repoRoot: repo.dir, key: 'hot-1', baseCommit: later }),
    refusedWith('WORKSPACE_BASE_MISMATCH'),
  );
  assert.equal((await inspectWorkspace(binding)).lease, null, '被拒的那一次把自己拿的租约还了回去');

  // HEAD drift: the recorded HEAD is no longer on the way to where the branch points.
  await ok(repo.dir, ['checkout', '-q', '--orphan', 'orphan-line']);
  await ok(repo.dir, ['commit', '-q', '--allow-empty', '-m', 'unrelated root']);
  const unrelated = await headOf(repo.dir);
  await ok(repo.dir, ['checkout', '-q', 'main']);
  await ok(first.dir, ['reset', '--hard', unrelated]);
  await assert.rejects(() => acquireWorkspace(binding), refusedWith('WORKSPACE_IDENTITY_MISMATCH'));
  assert.equal((await inspectWorkspace(binding)).lease, null, '被拒的那一次没有把租约留在现场');

  // A key that is a path is not a key, and nothing is created for it.
  const escaping = join(repo.dir, '..', 'escape');
  await assert.rejects(
    () => acquireWorkspace({ repoRoot: repo.dir, key: '../escape' }),
    refusedWith('INVALID_WORKSPACE_KEY'),
  );
  assert.equal(existsSync(escaping), false);

  // A directory that is not a repository is refused, and is not turned into one.
  const plain = mkdtempSync(join(tmpdir(), 'tycho-wave2b-plain-'));
  t.after(() => rmSync(plain, { recursive: true, force: true }));
  await assert.rejects(
    () => acquireWorkspace({ repoRoot: plain, key: 'no-repo' }),
    refusedWith('NOT_GIT_REPO'),
  );
  await assert.rejects(() => inspectWorkspace({ repoRoot: plain, key: 'no-repo' }), refusedWith('NOT_GIT_REPO'));
  assert.equal(existsSync(join(plain, '.git')), false, '没有 git init');
});

test('工作区目录被删或只剩空壳时按策略重建并如实报告；别人的非空目录绝不碰', { skip: noGit }, async (t) => {
  const repo = scratchRepo(t, 'wave2b-damaged');
  const binding = { repoRoot: repo.dir, key: 'damaged-1' };
  const first = await acquireWorkspace(binding);
  await releaseWorkspace(first);

  // The directory the workspace was in is gone (a wiped temporary directory, an operator's rm).
  rmSync(first.dir, { recursive: true, force: true });
  const rebuilt = await acquireWorkspace(binding);
  assert.equal(rebuilt.created, true, '目录没了就重建，并且如实说这是新建的');
  assert.equal(rebuilt.reused, false);
  assert.equal(rebuilt.dir, first.dir, '重建还是在同一个受管路径上');
  assert.equal(existsSync(join(rebuilt.dir, '.git')), true);
  await releaseWorkspace(rebuilt);

  // What a failed `git worktree add` can leave: an empty directory in the way.
  rmSync(rebuilt.dir, { recursive: true, force: true });
  mkdirSync(rebuilt.dir, { recursive: true });
  const fromEmpty = await acquireWorkspace(binding);
  assert.equal(fromEmpty.created, true);
  assert.equal(existsSync(join(fromEmpty.dir, '.git')), true);
  await releaseWorkspace(fromEmpty);

  // A foreign directory at the managed path is neither taken nor deleted.
  rmSync(fromEmpty.dir, { recursive: true, force: true });
  mkdirSync(fromEmpty.dir, { recursive: true });
  writeFileSync(join(fromEmpty.dir, '别人的东西.txt'), '别动');
  await assert.rejects(() => acquireWorkspace(binding), refusedWith('WORKSPACE_IDENTITY_MISMATCH'));
  assert.equal(readFileSync(join(fromEmpty.dir, '别人的东西.txt'), 'utf8'), '别动');
  assert.equal((await inspectWorkspace(binding)).worktreeOfRepo, false);
  assert.equal((await inspectWorkspace(binding)).lease, null, '被拒的那一次把自己拿的租约还了回去');

  // A worktree whose own Git file is gone can no longer be proven to be one: taking it away is
  // refused, because what is in that directory may be the thread's only copy of its work.
  const torn = await acquireWorkspace({ repoRoot: repo.dir, key: 'damaged-2' });
  writeFileSync(join(torn.dir, '没提交的东西.txt'), '还没提交\n');
  rmSync(join(torn.dir, '.git'), { force: true });
  await assert.rejects(() => releaseWorkspace(torn, { mode: 'remove' }), refusedWith('WORKSPACE_IDENTITY_MISMATCH'));
  assert.equal(readFileSync(join(torn.dir, '没提交的东西.txt'), 'utf8'), '还没提交\n', '被拒之后一个字节都没删');
  assert.equal((await releaseWorkspace(torn)).worktree, 'kept', '只是放租约，工作区原样留着');
});

test('中文和空格的路径照样能建能删；摘除工作区不跟随 junction 动主库的 node_modules', { skip: noGit }, async (t) => {
  const repo = scratchRepo(t, '中文 空格');
  assert.match(repo.dir, /[\u4e00-\u9fa5]/, '仓库路径里有中文');
  assert.match(repo.dir, / /, '仓库路径里有空格');

  const space = await acquireWorkspace({ repoRoot: repo.dir, key: 'unicode-1' });
  assert.equal(space.created, true);
  assert.match(space.dir, /[\u4e00-\u9fa5]/, '受管路径一样在中文目录里');
  await writeAndCommit(space.dir, '工作记录.txt', '在这里写下了东西\n', 'unicode: 一笔提交');
  assert.equal(readFileSync(join(space.dir, '工作记录.txt'), 'utf8'), '在这里写下了东西\n');

  // The classic hazard: the main library keeps `node_modules` outside the workspace, and the
  // workspace has a junction pointing at it. Removing the workspace must take the link only.
  const mainLibrary = mkdtempSync(join(tmpdir(), 'tycho-主库-'));
  t.after(() => rmSync(mainLibrary, { recursive: true, force: true }));
  const modules = join(mainLibrary, 'node_modules');
  mkdirSync(join(modules, 'preserved'), { recursive: true });
  writeFileSync(join(modules, 'preserved', 'index.js'), '主库的依赖\n');
  const link = join(space.dir, 'node_modules');
  symlinkSync(modules, link, process.platform === 'win32' ? 'junction' : 'dir');

  const removed = await releaseWorkspace(space, { mode: 'remove', force: true });
  assert.equal(removed.worktree, 'removed');
  assert.equal(existsSync(link), false, '工作区里的链接随工作区一起没了');
  assert.equal(existsSync(modules), true, '主库的 node_modules 目录还在');
  assert.equal(readFileSync(join(modules, 'preserved', 'index.js'), 'utf8'), '主库的依赖\n', '里面的东西一个字没动');
  assert.equal(existsSync(join(repo.dir, 'README.md')), true, '仓库本身没被碰到');
  assert.equal((await ok(repo.dir, ['status', '--porcelain'])), '');
});

test('基线的写法归一之后等价：HEAD 和它的短哈希不会被自己第二次拒掉', { skip: noGit }, async (t) => {
  const repo = scratchRepo(t, 'wave2b-base-spelling');
  const key = 'spelling-1';
  const created = await acquireWorkspace({ repoRoot: repo.dir, key, baseCommit: 'HEAD' });
  assert.equal(created.created, true);
  assert.equal(created.baseCommit, repo.head(), '「HEAD」记下来的是它当时那笔提交');
  await releaseWorkspace(created);

  const fromHead = await acquireWorkspace({ repoRoot: repo.dir, key, baseCommit: 'HEAD' });
  assert.equal(fromHead.reused, true, '同一个基线的同一个写法是同一个工作区');
  assert.equal(fromHead.baseCommit, created.baseCommit);
  await releaseWorkspace(fromHead);

  const fromShort = await acquireWorkspace({ repoRoot: repo.dir, key, baseCommit: repo.head().slice(0, 7) });
  assert.equal(fromShort.reused, true, '同一笔提交的短哈希也是同一个基线');
  assert.equal(fromShort.baseCommit, created.baseCommit);
  await releaseWorkspace(fromShort);

  // A base that really is another commit is still refused.
  const later = repo.commit('后来的一笔.txt', '另一条线');
  await assert.rejects(() => acquireWorkspace({ repoRoot: repo.dir, key, baseCommit: later }), refusedWith('WORKSPACE_BASE_MISMATCH'));
});

test('目录没了但分支还在：按登记的基线重建，对不上就不重建，登记也没了只认登记在前面的基线', { skip: noGit }, async (t) => {
  const repo = scratchRepo(t, 'wave2b-rebuild-base');
  const key = 'rebuild-1';
  const first = await acquireWorkspace({ repoRoot: repo.dir, key });
  await writeAndCommit(first.dir, '自己的.txt', '工作区里的一笔提交\n', 'worktree: 自己的一笔');
  await releaseWorkspace(first);
  const branchHead = (await ok(repo.dir, ['rev-parse', `refs/heads/${first.branch}`])).trim();

  // The directory is gone (a wiped temporary directory); the record survives and says what the
  // branch was cut from.
  rmSync(first.dir, { recursive: true, force: true });
  const later = repo.commit('主线的后来.txt', '主线往前走');
  await assert.rejects(
    () => acquireWorkspace({ repoRoot: repo.dir, key, baseCommit: later }),
    refusedWith('WORKSPACE_BASE_MISMATCH'),
    '登记说分支是从别的基线切出来的，这一轮要的基线对不上，就不重建',
  );
  assert.equal((await ok(repo.dir, ['rev-parse', `refs/heads/${first.branch}`])).trim(), branchHead, '拒绝没有动那条分支');
  assert.equal((await inspectWorkspace({ repoRoot: repo.dir, key })).lease, null, '被拒的那一次把自己拿的租约还了回去');

  const rebuilt = await acquireWorkspace({ repoRoot: repo.dir, key });
  assert.equal(rebuilt.created, true, '重建会说清楚这是新建的');
  assert.equal(rebuilt.baseCommit, first.baseCommit, '记的还是原来那笔基线');
  assert.equal(existsSync(join(rebuilt.dir, '自己的.txt')), true, '分支上的提交一笔没少');
  await releaseWorkspace(rebuilt);

  // The record is gone as well: what remains checkable is that a named base is behind the branch,
  // so a rebuilt workspace never claims a base the branch did not come from.
  rmSync(rebuilt.dir, { recursive: true, force: true });
  rmSync(metaFileOf(repo.dir, key), { force: true });
  await assert.rejects(
    () => acquireWorkspace({ repoRoot: repo.dir, key, baseCommit: later }),
    refusedWith('WORKSPACE_BASE_MISMATCH'),
    '主线那笔提交不在分支的来路上，就不当成这个基线的工作区',
  );
  const reconciled = await acquireWorkspace({ repoRoot: repo.dir, key, baseCommit: first.baseCommit });
  assert.equal(reconciled.created, true);
  assert.equal(reconciled.baseCommit, first.baseCommit, '登记前面那笔基线可以接着用');
  assert.equal(existsSync(join(reconciled.dir, '自己的.txt')), true, '接着用的是分支自己的现场');
  await releaseWorkspace(reconciled);
});

test('拼错的释放方式和写不进登记的身份代次都当场拒绝，不静默当成 keep，也不写坏登记', { skip: noGit }, async (t) => {
  const repo = scratchRepo(t, 'wave2b-bad-options');
  const binding = { repoRoot: repo.dir, key: 'options-1' };

  await assert.rejects(
    () => acquireWorkspace({ repoRoot: repo.dir, key: 'options-1', generation: 1.5 }),
    RangeError,
    '不是整数的身份代次不会被写进登记',
  );
  const held = await acquireWorkspace(binding, { owner: 'first' });
  await assert.rejects(
    () => releaseWorkspace(held, { mode: 'delete' as unknown as 'keep' }),
    RangeError,
    '拼错的释放方式不会被当成 keep',
  );
  assert.equal(existsSync(held.dir), true, '拒绝之后工作区还在');
  assert.equal((await inspectWorkspace(binding)).lease?.leaseId, held.leaseId, '租约还在原主手里');
  await releaseWorkspace(held);

  // A generation that is a whole number is recorded, and a workspace of another generation is not
  // silently taken over.
  const third = await acquireWorkspace({ repoRoot: repo.dir, key: 'options-2', generation: 3 });
  assert.equal((await inspectWorkspace({ repoRoot: repo.dir, key: 'options-2' })).lease?.generation, 3);
  await releaseWorkspace(third);
  await assert.rejects(
    () => acquireWorkspace({ repoRoot: repo.dir, key: 'options-2', generation: 4 }),
    refusedWith('WORKSPACE_IDENTITY_MISMATCH'),
    '另一个代次的工作区不会被静默接管',
  );
  assert.equal((await inspectWorkspace({ repoRoot: repo.dir, key: 'options-2' })).lease, null, '被拒的那一次把租约还了回去');
  const same = await acquireWorkspace({ repoRoot: repo.dir, key: 'options-2', generation: 3 });
  assert.equal(same.reused, true, '同一个代次的热工作区还能用');
  await releaseWorkspace(same);
});
