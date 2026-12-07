// Same-machine concurrency isolation for threads that share one hot repository (Wave 2B).
//
// Two threads of one project that run at the same time on the same machine must not write one
// working directory: they would fight over one HEAD, one index and one set of uncommitted files.
// Each thread gets its own `git worktree` instead — its own directory, its own branch
// (`tycho/thread/<key>`) and its own Git index — cut from the same base commit, so two threads
// can change the same file without seeing each other, and a merge back into the main line still
// produces a real diff or a real conflict.
//
// Two locks, because there are two different races:
//
//   - the metadata lock (`<git-common-dir>/tycho-worktrees.lock`, one per canonical repository)
//     serializes the Git commands that write under `.git` — `worktree add`, `worktree prune` — so
//     two threads never race on `.git/worktrees` or on `index.lock`;
//   - the execution lease (`<root>/.leases/<key>.json`, one per workspace) is the single-active
//     claim, taken with an atomic `wx` create carrying the lease id, pid, generation and expiry.
//     A second start of the same workspace is refused with `WORKSPACE_BUSY`; it is never quietly
//     handed the same directory.
//
// Where the workspaces live: `<git-common-dir>/tycho-worktrees` by default — inside the
// repository's own Git directory, so nothing appears in `git status`, nothing of the owner's
// working tree is touched, and the path is derivable again from the repository alone after a
// crash (`inspectWorkspace`, `pruneStaleLeases`). A caller that keeps its state elsewhere names
// `worktreesRoot` on the binding instead.
//
// What is never done here: `git init` of a directory that is not a repository (`NOT_GIT_REPO`);
// removing a workspace that has uncommitted work without `force: true` (`WORKSPACE_DIRTY`);
// removing a path that is not provably this repository's worktree (`WORKSPACE_IDENTITY_MISMATCH`);
// following a junction or symbolic link out of a workspace while removing it; and deleting a
// branch, a commit or an untracked file belonging to a lease that is still valid.
//
// A claim is a cooperation, not a promise kept forever: it carries a life (`ttlMs`) and the moment
// its holder began (a pid alone names another process once the first has died). A round that
// outlives its `ttlMs` must name a longer one — there is no renewal here — and a claim whose holder
// is provably gone is taken over at once, keeping every file the holder left behind.
import { randomUUID } from 'node:crypto';
import { lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmdirSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { isAbsolute, join, relative, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { runGitProcess } from '../service/git-process.ts';
import { isAlive, processStart } from '../service/lock.ts';
import { shownGitWords } from './source.ts';

// A Git command on a cold disk and a worktree of a large repository can take a while; past this
// the command is refused rather than waited on for ever.
const GIT_TIMEOUT_MS = 120_000;
// How much of what Git says is held in this process: enough for the line that says why.
const GIT_SAID_MAX = 8 * 1024 * 1024;

const WORKTREES_DIR_NAME = 'tycho-worktrees';
const META_DIR_NAME = '.meta';
const LEASES_DIR_NAME = '.leases';
// The metadata lock is named after the repository, not after the worktrees root: two callers that
// keep the workspaces in two different places still write into the one `.git` below, and one lock
// per canonical repository is what serializes them.
const LOCK_FILE_NAME = 'tycho-worktrees.lock';
const RECORD_SUFFIX = '.json';

// The branch a thread's commits live on. A name of this program's own, so nothing the machine's
// Git configuration says is taken as the branch to work on.
const BRANCH_PREFIX = 'tycho/thread/';

// A workspace key becomes a directory name and a branch name, so only what is safe in both is
// accepted: no separator, no `..`, no control character, nothing Windows strips from a name.
const KEY_MAX = 64;
const KEY_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const WINDOWS_RESERVED = /^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])$/i;

// The environment variables that would point the child Git at another repository, another index
// or another object store. An outer Git environment belongs to whatever started this process,
// never to the workspace commands here, which name their own directory with `cwd`.
const GIT_REDIRECT_VARIABLES = new Set([
  'GIT_DIR',
  'GIT_WORK_TREE',
  'GIT_INDEX_FILE',
  'GIT_COMMON_DIR',
  'GIT_NAMESPACE',
  'GIT_PREFIX',
  'GIT_OBJECT_DIRECTORY',
  'GIT_ALTERNATE_OBJECT_DIRECTORIES',
]);

// How long one claim is good for unless the caller says otherwise. The bound is the claim's own
// life: a claim that has run out may be taken over, so a round that outlives its `ttlMs` must name
// a longer one (there is no renewal here). A holder that has died is taken over at once, whatever
// the bound says (`leaseStaleReason`).
const DEFAULT_LEASE_TTL_MS = 24 * 60 * 60_000;

// One hold of the metadata lock spans a bounded number of Git commands — the create path runs at
// most eleven of them (the base, the prune, the branch look, the add, one ancestry question, and
// the four of one identity look) — and each command is bounded by GIT_TIMEOUT_MS. Their product is
// therefore the longest a hold of this program's can legitimately stand, and the time bound below
// is derived from it so that a holder that is still alive can never be preempted by the clock.
const GIT_COMMANDS_PER_HOLD = 12;
const HOLD_MAX_MS = GIT_COMMANDS_PER_HOLD * GIT_TIMEOUT_MS;

// How long a caller waits for a holder that is still alive before it refuses. The wait is shorter
// than HOLD_MAX_MS on purpose: a waiter that has run out of patience reports rather than takes the
// lock. Only a holder that is provably gone, or a lock that has stood past every hold this module
// can take, is ever taken over — two writers under one `.git` at once is what this lock prevents.
const LOCK_WAIT_MS = 5 * 60_000;
// A lock whose holder is provably gone is taken over at once; one whose holder is still alive is
// only taken over once it has stood past any hold this module can take legitimately.
const LOCK_STALE_MS = HOLD_MAX_MS + 60_000;
const LOCK_POLL_MS = 25;

// A workspace about to be claimed is not a moment: the lease is written before the worktree is
// made, so a lock file left by a crashed claim is taken over on the next attempt.
const LEASE_CLAIM_ATTEMPTS = 3;

// Windows lets go of a directory a moment after the last handle closes; a removal that meets that
// moment waits and tries again rather than failing a caller that did nothing wrong.
const REMOVE_RETRY_DELAYS_MS = [25, 50, 100, 200, 400, 800];

export type WorkspaceErrorCode =
  // The binding named a key that cannot be a directory name or a branch name.
  | 'INVALID_WORKSPACE_KEY'
  // The path is not a Git repository (no `.git`): the caller falls back to its single-directory
  // exclusive lock and its own queue. `git init` is never run here.
  | 'NOT_GIT_REPO'
  // Another claim on this workspace is still valid. Deterministic: the same start is refused
  // every time until the holder releases or its claim is provably gone.
  | 'WORKSPACE_BUSY'
  // No claim of this id is held: nothing was released.
  | 'LEASE_MISMATCH'
  // The workspace holds uncommitted or untracked work and `remove` was asked for without force.
  | 'WORKSPACE_DIRTY'
  // The directory at the managed path is not provably this repository's worktree on the recorded
  // branch, or the recorded HEAD is no longer an ancestor of it (HEAD drift).
  | 'WORKSPACE_IDENTITY_MISMATCH'
  // The existing workspace was cut from another base commit than the one this binding names.
  | 'WORKSPACE_BASE_MISMATCH'
  // The repository's metadata lock was not free in time.
  | 'WORKSPACE_LOCK_TIMEOUT'
  // Git refused, could not be run, or did not answer in time.
  | 'GIT_FAILED';

export class WorkspaceError extends Error {
  override readonly name = 'WorkspaceError';
  readonly code: WorkspaceErrorCode;
  readonly detail: Record<string, unknown>;

  constructor(code: WorkspaceErrorCode, message: string, detail: Record<string, unknown> = {}) {
    super(message);
    this.code = code;
    this.detail = detail;
  }
}

// What one thread asks for. `repoRoot` is any path in the repository (the top-level is resolved
// through Git); `key` is the thread's identity, normalized as a directory and branch name;
// `baseCommit` is what a newly cut branch starts from, `HEAD` of the repository when it is not
// named. The key is also what a release names back, so `AcquiredWorkspace` is itself a
// `WorkspaceLeaseRef`.
export interface WorkspaceBinding {
  repoRoot: string;
  key: string;
  baseCommit?: string;
  // The identity generation of the code that runs in the workspace. Recorded with the worktree
  // and compared on reuse: a workspace made by another generation is not silently taken over.
  generation?: number;
  // Where the managed worktrees live. Default: `<git-common-dir>/tycho-worktrees`.
  worktreesRoot?: string;
}

// The claim's terms. The lease id is made here and returned in `AcquiredWorkspace`; a release
// names it back.
export interface WorkspaceLease {
  // Who holds it (the round or thread), recorded for the reader of a stuck workspace.
  owner?: string;
  // How long the claim is good for. Default `DEFAULT_LEASE_TTL_MS`.
  ttlMs?: number;
  // The pid that holds it. Default: this process.
  pid?: number;
}

export interface AcquiredWorkspace {
  // The normalized key: what the directory and the branch are named after.
  key: string;
  repoRoot: string;
  worktreesRoot: string;
  // The worktree's working directory: what the thread runs in.
  dir: string;
  branch: string;
  // The commit the branch was asked to start from, resolved to a commit id.
  baseCommit: string;
  // Where the branch stands now.
  head: string;
  leaseId: string;
  expiresAt: number;
  // Exactly one of these is true. `reused` is a verified take-up of an existing workspace, never
  // a guess: the identity checks in `reuseWorktree` come first.
  created: boolean;
  reused: boolean;
}

// What a release needs to name: the same things the acquire was given, plus the lease id.
// `AcquiredWorkspace` satisfies this as it is.
export interface WorkspaceLeaseRef {
  repoRoot: string;
  key: string;
  leaseId: string;
  worktreesRoot?: string;
  // What to record as the workspace's base when the workspace has no record of its own yet.
  baseCommit?: string;
}

export interface ReleaseOptions {
  // `keep` (default) leaves the worktree, its branch, its index and its uncommitted work in
  // place for the next round of the same key; `remove` takes the worktree away.
  mode?: 'keep' | 'remove';
  // With `remove`: take away a workspace that holds uncommitted or untracked work.
  force?: boolean;
}

export interface ReleaseResult {
  key: string;
  repoRoot: string;
  dir: string;
  branch: string;
  leaseId: string;
  released: boolean;
  mode: 'keep' | 'remove';
  worktree: 'kept' | 'removed' | 'absent';
  // Whether uncommitted or untracked work was there when the release ran.
  dirty: boolean;
  head: string | null;
}

// The claim as its file holds it: the on-disk shape, written only by `claimLease` and read back
// through the inspection types. Nothing outside this module reads or writes it. `pid_start` is
// the moment the system says the holding process began, as text that only compares with itself
// (`service/lock.ts`): a pid alone names another process once the first has died.
interface LeaseRecord {
  workspace_key: string;
  lease_id: string;
  owner: string | null;
  pid: number;
  pid_start: string | null;
  generation: number;
  acquired_at: number;
  expires_at: number;
}

export interface LeaseInspection {
  leaseId: string;
  owner: string | null;
  pid: number;
  generation: number;
  acquiredAt: number;
  expiresAt: number;
  // Provably no longer an active claim: expired, or its pid is gone.
  stale: boolean;
}

export interface WorkspaceInspection {
  key: string;
  repoRoot: string;
  worktreesRoot: string;
  dir: string;
  // The branch this key's worktree is expected to be on.
  branch: string;
  exists: boolean;
  // The directory exists and is provably this repository's linked worktree.
  worktreeOfRepo: boolean;
  // What the worktree is actually on; null when there is no worktree to read.
  actualBranch: string | null;
  head: string | null;
  // The recorded base commit of the workspace, null when nothing was recorded.
  baseCommit: string | null;
  modified: boolean;
  untracked: boolean;
  dirty: boolean;
  lease: LeaseInspection | null;
}

export interface PruneOptions {
  // Where the managed worktrees live, when the repository itself cannot be resolved (its
  // directory is gone but the records are not).
  worktreesRoot?: string;
  now?: number;
}

export interface PrunedLease {
  key: string;
  leaseId: string | null;
  pid: number | null;
  expiresAt: number | null;
  reason: 'expired' | 'dead-process' | 'reused-pid';
}

export interface PruneResult {
  root: string;
  // The claim files that were there to look at.
  scanned: number;
  // Claims that are still active, and files that are not a claim this module can read: neither is
  // removed (only a claim that is provably gone is), and both are left for their reader.
  kept: number;
  pruned: PrunedLease[];
  // The keys whose file could not be read as a claim. Left in place and reported: what cannot be
  // read cannot be proven stale.
  unreadable: string[];
}

interface RepoLayout {
  repoRoot: string;
  commonDir: string;
  worktreesRoot: string;
  // The one metadata lock of this repository, wherever the workspaces are kept.
  lockPath: string;
}

interface MetaRecord {
  workspace_key: string;
  repo_root: string;
  dir: string;
  branch: string;
  base_commit: string;
  head: string;
  generation: number;
  created_at: number;
  updated_at: number;
}

interface GitAnswer {
  code: number;
  out: string;
  err: string;
}

// A key as a directory name and a branch name, or a refusal. Nothing is trimmed or replaced: a
// key that is not already safe is a key this module will not guess at, so that two threads can
// never be normalized onto one directory.
export function safeWorkspaceKey(raw: unknown): string {
  if (typeof raw !== 'string' || raw === '' || raw.length > KEY_MAX) {
    throw new WorkspaceError('INVALID_WORKSPACE_KEY', `工作区编号不能当目录名和分支名用（${JSON.stringify(raw).slice(0, 60)}）：它必须是 ${KEY_MAX} 个字符以内的非空文字`, { key: raw });
  }
  if (!KEY_PATTERN.test(raw) || raw.includes('..') || /[. ]$/.test(raw) || WINDOWS_RESERVED.test(raw)) {
    throw new WorkspaceError('INVALID_WORKSPACE_KEY', `工作区编号不能当目录名和分支名用（${JSON.stringify(raw).slice(0, 60)}）：只允许字母、数字、点、下划线和短横线，且不能以点开头、不能含「..」、不能是 Windows 保留名`, { key: raw });
  }
  return raw;
}

const branchNameOf = (key: string): string => `${BRANCH_PREFIX}${key}`;

const metaFileOf = (root: string, key: string): string => join(root, META_DIR_NAME, `${key}${RECORD_SUFFIX}`);
const leaseFileOf = (root: string, key: string): string => join(root, LEASES_DIR_NAME, `${key}${RECORD_SUFFIX}`);

// A path as the file system finally names it, with links and junctions on the way followed. Two
// spellings of one directory must compare equal, or two threads would take the same workspace for
// two.
function finalPath(path: string): string {
  const abs = resolve(path);
  try {
    return realpathSync.native(abs);
  } catch {
    return abs;
  }
}

// Letter case does not tell two paths apart on Windows.
const samePath = (a: string, b: string): boolean => (process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b);

// Whether `path` is inside `root` and not `root` itself. Lexical on purpose: a link at the path
// is the thing being removed, never a way through to what it points at.
function insidePath(path: string, root: string): boolean {
  const rel = relative(root, path);
  return rel !== '' && !rel.startsWith('..') && !isAbsolute(rel);
}

const lstatIfAny = (path: string): ReturnType<typeof lstatSync> | undefined => {
  try {
    return lstatSync(path);
  } catch {
    return undefined;
  }
};

// One file away, waiting out the moment Windows keeps a just-written or just-scanned file.
// True when the file is gone afterwards — removed here, or not there at all — and false when it
// would not go; a caller that cares reads the state again rather than being told by an exception.
async function removeFileQuietly(path: string): Promise<boolean> {
  for (const delay of [0, ...REMOVE_RETRY_DELAYS_MS]) {
    if (delay > 0) await sleep(delay);
    try {
      unlinkSync(path);
      return true;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'ENOENT') return true;
      if (!TRANSIENT_REMOVE_CODES.has(code ?? '')) return false;
    }
  }
  return false;
}

// The environment the workspace commands run in: the variables that would redirect Git to
// another repository, index or object store taken out, and no terminal question ever asked.
function workspaceGitEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [name, value] of Object.entries(process.env)) {
    if (GIT_REDIRECT_VARIABLES.has(name.toUpperCase())) continue;
    env[name] = value;
  }
  env.GIT_TERMINAL_PROMPT = '0';
  return env;
}

// One Git command of this module. Its exit code is the whole question, and what it said is cut to
// what a reason may carry and stripped of anything that looks like a credential before it is
// repeated. A command that cannot be started or that outlives its deadline is a failure of this
// program, not an answer from Git.
async function git(args: readonly string[], cwd: string): Promise<GitAnswer> {
  try {
    const { stdout, stderr } = await runGitProcess(args, {
      cwd,
      env: workspaceGitEnv(),
      timeout: GIT_TIMEOUT_MS,
      maxBuffer: GIT_SAID_MAX,
    });
    return { code: 0, out: stdout, err: stderr };
  } catch (error) {
    const held = error as { code?: unknown; stdout?: unknown; stderr?: unknown };
    if (typeof held.code !== 'number') {
      throw new WorkspaceError('GIT_FAILED', `git ${args[0] ?? ''} 没能跑起来或超时了：${(error as Error).message}`, { args: [...args], cwd });
    }
    return {
      code: held.code,
      out: typeof held.stdout === 'string' ? held.stdout : '',
      err: typeof held.stderr === 'string' ? held.stderr : '',
    };
  }
}

const saidOf = (answer: GitAnswer): string => shownGitWords(`${answer.out}${answer.err}`);

async function mustGit(args: readonly string[], cwd: string, why: string): Promise<string> {
  const answer = await git(args, cwd);
  if (answer.code !== 0) {
    throw new WorkspaceError('GIT_FAILED', `${why}（git ${args[0] ?? ''} 退出码 ${answer.code}${saidOf(answer) === '' ? '' : `：${saidOf(answer)}`}）`, { args: [...args], cwd });
  }
  return answer.out;
}

// The repository this binding lives in, resolved through Git: the top-level working directory, its
// common Git directory (what a linked worktree shares), and where the managed worktrees live. The
// path given may be reached through a link or a junction — a spelling of a directory the owner
// uses — so it is followed here and named finally by the file system.
async function resolveRepo(repoRoot: string, worktreesRoot?: string): Promise<RepoLayout> {
  const path = resolve(repoRoot);
  let found;
  try {
    found = statSync(path);
  } catch {
    found = undefined;
  }
  if (found === undefined || !found.isDirectory()) {
    throw new WorkspaceError('NOT_GIT_REPO', `工作区所在的位置不是一个目录：${path}`, { repoRoot: path });
  }
  const top = await git(['rev-parse', '--show-toplevel'], path);
  if (top.code !== 0) {
    throw new WorkspaceError('NOT_GIT_REPO', `${path} 不是 Git 仓库，没有 .git：工作区只能建在 Git 仓库上${saidOf(top) === '' ? '' : `（${saidOf(top)}）`}`, { repoRoot: path });
  }
  const canonicalRoot = finalPath(top.out.trim());
  const common = await git(['rev-parse', '--git-common-dir'], canonicalRoot);
  if (common.code !== 0) {
    throw new WorkspaceError('NOT_GIT_REPO', `${canonicalRoot} 不是 Git 仓库：说不清它的 .git 在哪里`, { repoRoot: canonicalRoot });
  }
  const named = common.out.trim();
  const commonDir = finalPath(isAbsolute(named) ? named : resolve(canonicalRoot, named));
  const root = worktreesRoot !== undefined && worktreesRoot !== '' ? resolve(worktreesRoot) : join(commonDir, WORKTREES_DIR_NAME);
  return { repoRoot: canonicalRoot, commonDir, worktreesRoot: root, lockPath: join(commonDir, LOCK_FILE_NAME) };
}

interface LockRecord {
  token: string;
  pid: number;
  at: number;
}

function parseLock(text: string): LockRecord | null {
  let held: Record<string, unknown>;
  try {
    const value: unknown = JSON.parse(text);
    if (value === null || typeof value !== 'object' || Array.isArray(value)) return null;
    held = value as Record<string, unknown>;
  } catch {
    return null;
  }
  if (typeof held.token !== 'string' || typeof held.pid !== 'number' || typeof held.at !== 'number') return null;
  return { token: held.token, pid: held.pid, at: held.at };
}

const readLock = (path: string): LockRecord | null => {
  const text = readFileText(path);
  return text === null ? null : parseLock(text);
};

// A lock whose holder is gone is taken over at once; one that is still alive is only taken over
// once it has stood past any hold this module can take legitimately.
const lockIsStale = (held: LockRecord, now: number): boolean =>
  now - held.at >= LOCK_STALE_MS || (Number.isSafeInteger(held.pid) && held.pid > 0 && !isAlive(held.pid));

// The metadata lock: one per canonical repository, held across the Git commands of one workspace
// write. Two that saw the same stale lock may both create one; only the one whose token is in the
// file holds it, and the other finds out by reading it back.
async function withRepoLock<T>(layout: RepoLayout, work: () => Promise<T>): Promise<T> {
  const lockPath = layout.lockPath;
  const token = `${process.pid}:${Date.now()}:${randomUUID()}`;
  const started = Date.now();
  for (;;) {
    let taken = false;
    try {
      writeFileSync(lockPath, `${JSON.stringify({ token, pid: process.pid, at: Date.now() })}\n`, { flag: 'wx', mode: 0o600 });
      taken = true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    }
    if (taken) {
      if (readLock(lockPath)?.token === token) break;
      await sleep(LOCK_POLL_MS);
      continue;
    }
    const now = Date.now();
    const text = readFileText(lockPath);
    const held = text === null ? null : parseLock(text);
    // Nothing this module wrote, or a lock that is provably not held any more: and it goes only
    // while the file still holds what was read, or a holder that took the name in the meantime
    // would be left running beside us.
    if (held === null || lockIsStale(held, now)) {
      if (text === null) await removeFileQuietly(lockPath);
      else await removeClaimIfUnchanged(lockPath, text);
      continue;
    }
    if (now - started >= LOCK_WAIT_MS) {
      throw new WorkspaceError('WORKSPACE_LOCK_TIMEOUT', `${layout.repoRoot} 的 worktree 元数据锁等了 ${Math.round((now - started) / 1000)} 秒还没空出来（持有者 pid ${held.pid}）：这一轮的 workspace 没有建`, { repoRoot: layout.repoRoot, lock: lockPath, holder: held });
    }
    await sleep(LOCK_POLL_MS);
  }
  try {
    return await work();
  } finally {
    const held = readLock(lockPath);
    if (held?.token === token) await removeFileQuietly(lockPath);
  }
}

// The bytes of one small JSON record of this module's own, or null when it cannot be read.
function readJson(path: string): Record<string, unknown> | null {
  const text = readFileText(path);
  if (text === null) return null;
  try {
    const value: unknown = JSON.parse(text);
    return value !== null && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

function readFileText(path: string): string | null {
  try {
    return readFileSync(path, 'utf8');
  } catch {
    return null;
  }
}

// A claim as its bytes hold it, or null when the bytes are not one this module wrote.
function parseLease(text: string): LeaseRecord | null {
  let held: Record<string, unknown>;
  try {
    const value: unknown = JSON.parse(text);
    if (value === null || typeof value !== 'object' || Array.isArray(value)) return null;
    held = value as Record<string, unknown>;
  } catch {
    return null;
  }
  const key = held.workspace_key;
  const leaseId = held.lease_id;
  const pid = held.pid;
  const expires = held.expires_at;
  const acquired = held.acquired_at;
  if (typeof key !== 'string' || key === '' || typeof leaseId !== 'string' || leaseId === '') return null;
  if (!Number.isSafeInteger(pid) || (pid as number) <= 0) return null;
  if (typeof expires !== 'number' || typeof acquired !== 'number') return null;
  return {
    workspace_key: key,
    lease_id: leaseId,
    owner: typeof held.owner === 'string' ? held.owner : null,
    pid: pid as number,
    pid_start: typeof held.pid_start === 'string' ? held.pid_start : null,
    generation: Number.isSafeInteger(held.generation) ? (held.generation as number) : 0,
    acquired_at: acquired,
    expires_at: expires,
  };
}

const readLeaseFile = (path: string): LeaseRecord | null => {
  const text = readFileText(path);
  return text === null ? null : parseLease(text);
};

// Take one claim file away only while it still holds what was read: a claim written under us in
// the meantime is its holder's, not a stale one for whoever is looking to take.
async function removeClaimIfUnchanged(path: string, text: string): Promise<boolean> {
  if (readFileText(path) !== text) return false;
  return removeFileQuietly(path);
}

// Why this claim is no longer active, or null while it still is. Only what can be proven counts:
// the claim has run out, the process that holds it is gone, or the process wearing its pid is a
// different one (a pid the system handed on after the holder died).
function leaseStaleReason(record: LeaseRecord, now: number): 'expired' | 'dead-process' | 'reused-pid' | null {
  if (record.expires_at <= now) return 'expired';
  if (!isAlive(record.pid)) return 'dead-process';
  if (record.pid_start !== null) {
    const started = processStart(record.pid);
    if (started !== undefined && started !== record.pid_start) return 'reused-pid';
  }
  return null;
}

function writeLeaseFile(path: string, record: LeaseRecord): void {
  writeFileSync(path, `${JSON.stringify(record, null, 2)}\n`, { flag: 'wx', mode: 0o600 });
}

// One workspace claim, in a loop: the atomic create either takes the name or finds somebody
// else's claim there.
async function claimLease(layout: RepoLayout, key: string, record: LeaseRecord): Promise<void> {
  const path = leaseFileOf(layout.worktreesRoot, key);
  mkdirSync(join(layout.worktreesRoot, LEASES_DIR_NAME), { recursive: true });
  for (let attempt = 0; attempt < LEASE_CLAIM_ATTEMPTS; attempt += 1) {
    try {
      writeLeaseFile(path, record);
      // The name is only ours if the file still holds this claim: a holder that took it between
      // the write and this look is the holder, not us.
      if (holdsLease(layout, key, record.lease_id)) return;
      continue;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    }
    const text = readFileText(path);
    if (text === null) continue;
    const held = parseLease(text);
    // Nothing this module wrote, or a claim that is provably gone: both are taken away, and only
    // while the file still holds what was read.
    if (held === null || leaseStaleReason(held, Date.now()) !== null) {
      await removeClaimIfUnchanged(path, text);
      continue;
    }
    throw new WorkspaceError('WORKSPACE_BUSY', `工作区 ${key} 已经有一个还在生效的执行租约（租约 ${held.lease_id}，pid ${held.pid}，到期 ${new Date(held.expires_at).toISOString()}）：同一个工作区不会同时开两份`, { key, dir: join(layout.worktreesRoot, key), held });
  }
  throw new WorkspaceError('WORKSPACE_BUSY', `工作区 ${key} 的执行租约一直被别人占着，没能取到：同一个工作区不会同时开两份`, { key, dir: join(layout.worktreesRoot, key) });
}

// Whether the claim this process just wrote is still the one in the file.
const holdsLease = (layout: RepoLayout, key: string, leaseId: string): boolean =>
  readLeaseFile(leaseFileOf(layout.worktreesRoot, key))?.lease_id === leaseId;

function readMeta(layout: RepoLayout, key: string): MetaRecord | null {
  const held = readJson(metaFileOf(layout.worktreesRoot, key));
  if (held === null) return null;
  if (typeof held.branch !== 'string' || typeof held.head !== 'string' || typeof held.base_commit !== 'string') return null;
  return {
    workspace_key: typeof held.workspace_key === 'string' ? held.workspace_key : key,
    repo_root: typeof held.repo_root === 'string' ? held.repo_root : layout.repoRoot,
    dir: typeof held.dir === 'string' ? held.dir : join(layout.worktreesRoot, key),
    branch: held.branch,
    base_commit: held.base_commit,
    head: held.head,
    generation: Number.isSafeInteger(held.generation) ? (held.generation as number) : 0,
    created_at: typeof held.created_at === 'number' ? held.created_at : Date.now(),
    updated_at: typeof held.updated_at === 'number' ? held.updated_at : Date.now(),
  };
}

function writeMeta(layout: RepoLayout, key: string, meta: MetaRecord): void {
  const path = metaFileOf(layout.worktreesRoot, key);
  mkdirSync(join(layout.worktreesRoot, META_DIR_NAME), { recursive: true });
  writeFileSync(path, `${JSON.stringify(meta, null, 2)}\n`, { mode: 0o600 });
}

interface WorktreeIdentity {
  branch: string | null;
  head: string;
}

// What one directory proves about itself: its working tree top, the repository it shares, the
// branch it is on and where its HEAD stands. Null when the directory is not a working tree of
// this repository at all — the answer a caller must never guess at.
async function worktreeIdentity(dir: string, layout: RepoLayout): Promise<WorktreeIdentity | null> {
  const top = await git(['rev-parse', '--show-toplevel'], dir);
  if (top.code !== 0) return null;
  if (!samePath(finalPath(top.out.trim()), finalPath(dir))) return null;
  const common = await git(['rev-parse', '--git-common-dir'], dir);
  if (common.code !== 0) return null;
  const named = common.out.trim();
  const commonDir = finalPath(isAbsolute(named) ? named : resolve(dir, named));
  if (!samePath(commonDir, layout.commonDir)) return null;
  const head = await git(['rev-parse', 'HEAD'], dir);
  if (head.code !== 0) return null;
  const branch = await git(['symbolic-ref', '--short', '-q', 'HEAD'], dir);
  return { branch: branch.code === 0 ? branch.out.trim() : null, head: head.out.trim() };
}

interface StatusReport {
  modified: boolean;
  untracked: boolean;
}

// What the worktree holds that a commit would not: tracked changes, staged or not, and untracked
// files. `--no-optional-locks` keeps this look read-only, so an inspection never writes the index.
async function statusOf(dir: string): Promise<StatusReport> {
  const answer = await git(['--no-optional-locks', 'status', '--porcelain'], dir);
  if (answer.code !== 0) {
    throw new WorkspaceError('GIT_FAILED', `读不出 ${dir} 的工作区状态（git status 退出码 ${answer.code}${saidOf(answer) === '' ? '' : `：${saidOf(answer)}`}）`, { dir });
  }
  let modified = false;
  let untracked = false;
  for (const line of answer.out.split('\n')) {
    if (line === '') continue;
    if (line.startsWith('??')) untracked = true;
    else modified = true;
  }
  return { modified, untracked };
}

const isEmptyDirectory = (path: string): boolean => {
  try {
    return readdirSync(path).length === 0;
  } catch {
    return false;
  }
};

// One entry away, without ever going through a link: a junction or symbolic link is removed as
// the link it is, so what it points at — a main repository's `node_modules`, say — is never
// touched. Transient refusals of a just-released handle are retried; `rm -r` is never called.
async function removeEntry(path: string, retries = REMOVE_RETRY_DELAYS_MS): Promise<void> {
  const found = lstatIfAny(path);
  if (found === undefined) return;
  if (found.isSymbolicLink()) {
    await retried(() => removeLink(path), path, retries);
    return;
  }
  if (found.isDirectory()) {
    let entries;
    try {
      entries = readdirSync(path, { withFileTypes: true });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
      throw error;
    }
    for (const entry of entries) await removeEntry(join(path, entry.name), retries);
    await retried(() => rmdirSync(path), path, retries);
    return;
  }
  await retried(() => unlinkSync(path), path, retries);
}

const TRANSIENT_REMOVE_CODES = new Set(['EBUSY', 'EPERM', 'EACCES', 'ENOTEMPTY', 'EMFILE']);

async function retried(step: () => void, path: string, retries: readonly number[]): Promise<void> {
  for (let attempt = 0; ; attempt += 1) {
    try {
      step();
      return;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'ENOENT') return;
      if (!TRANSIENT_REMOVE_CODES.has(code ?? '') || attempt >= retries.length) {
        throw new WorkspaceError('GIT_FAILED', `清不掉 ${path}（${code ?? (error as Error).message}）：这一轮的工作区没有安全摘除`, { path, code });
      }
      await sleep(retries[attempt]!);
    }
  }
}

// Windows needs `rmdir` for a junction, which `lstat` reports as a link; a file link goes with
// `unlink`.
function removeLink(path: string): void {
  try {
    unlinkSync(path);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (process.platform === 'win32' && (code === 'EPERM' || code === 'EISDIR' || code === 'ENOTDIR' || code === 'EACCES')) {
      rmdirSync(path);
      return;
    }
    throw error;
  }
}

// Take the worktree away, and never more than the worktree: the target must be inside the managed
// root, and every link below it is removed as a link.
async function safelyRemoveTree(dir: string, root: string): Promise<void> {
  if (!insidePath(resolve(dir), resolve(root))) {
    throw new WorkspaceError('WORKSPACE_IDENTITY_MISMATCH', `拒绝删除受管工作区目录以外的路径：${dir}`, { dir, root });
  }
  await removeEntry(dir);
}

interface EnsuredWorktree {
  dir: string;
  branch: string;
  baseCommit: string;
  head: string;
  created: boolean;
  reused: boolean;
}

// The base commit of a branch that is being cut: what the binding names, `HEAD` of the repository
// otherwise, always resolved to a commit so that what is recorded is a commit and not a spelling.
async function resolveBase(layout: RepoLayout, binding: WorkspaceBinding): Promise<string> {
  const named = binding.baseCommit ?? 'HEAD';
  const answer = await git(['rev-parse', '--verify', '--quiet', `${named}^{commit}`], layout.repoRoot);
  if (answer.code !== 0 || answer.out.trim() === '') {
    throw new WorkspaceError('GIT_FAILED', `${layout.repoRoot} 里签不出基线提交 ${named}${saidOf(answer) === '' ? '' : `（${saidOf(answer)}）`}：这一轮的 workspace 没有建`, { repoRoot: layout.repoRoot, base: named });
  }
  return answer.out.trim();
}

// This key's branch outlived its worktree — a wiped temporary directory, an operator's `rm`. Taking
// it up again is only safe while it is provably this binding's line: the surviving record says what
// it was cut from and which generation it belongs to, and a binding that names a base must find its
// base behind where the branch stands or in the record. What cannot be reconciled is refused, so a
// rebuilt workspace is never made to claim a base the branch did not come from.
async function takeUpBranch(layout: RepoLayout, binding: WorkspaceBinding, key: string, branch: string, namedBase: string | undefined): Promise<string> {
  const surviving = readMeta(layout, key);
  if (surviving !== null && surviving.generation !== (binding.generation ?? 0)) {
    throw new WorkspaceError('WORKSPACE_IDENTITY_MISMATCH', `工作区 ${key} 的分支还在，但它是第 ${surviving.generation} 代建的，这一轮的绑定是第 ${binding.generation ?? 0} 代：不敢当成本次的工作区接着用`, { key, recorded: surviving.generation, binding: binding.generation ?? 0 });
  }
  if (surviving !== null) {
    if (namedBase !== undefined && surviving.base_commit !== namedBase) {
      throw new WorkspaceError('WORKSPACE_BASE_MISMATCH', `工作区 ${key} 的分支是从基线 ${surviving.base_commit} 切出来的，这一轮的绑定要 ${namedBase}：不敢把另一个基线的现场接着用`, { key, recorded: surviving.base_commit, binding: namedBase });
    }
    return surviving.base_commit;
  }
  const head = (await mustGit(['rev-parse', `refs/heads/${branch}`], layout.repoRoot, `读不出分支 ${branch} 的提交`)).trim();
  if (namedBase !== undefined) {
    // No record survives. What can be checked is that the named base is behind the branch, so that
    // the base written into the new record is one the branch provably stands on.
    const ancestor = await git(['merge-base', '--is-ancestor', namedBase, head], layout.repoRoot);
    if (ancestor.code !== 0) {
      throw new WorkspaceError('WORKSPACE_BASE_MISMATCH', `分支 ${branch} 不在基线 ${namedBase} 的来路上（这一轮的登记已经不在了）：不敢把它当成这个基线的工作区接着用`, { key, branch, head, binding: namedBase });
    }
  }
  // With no record and nothing named, the one commit the branch provably stands on is its own head:
  // recorded as the base rather than a cut point nobody can name.
  return namedBase ?? head;
}

// The workspace for one key: the existing one when it proves it is this repository's worktree on
// this key's branch, and a newly cut one otherwise. Called with the metadata lock held.
async function ensureWorktree(layout: RepoLayout, binding: WorkspaceBinding, key: string): Promise<EnsuredWorktree> {
  const dir = join(layout.worktreesRoot, key);
  const branch = branchNameOf(key);
  const bindingGeneration = binding.generation ?? 0;
  // What the binding names as its base, resolved once to a commit: a base is compared as the commit
  // it stands for, or two spellings of one base (`HEAD` and its hash) would look like two.
  const namedBase = binding.baseCommit === undefined ? undefined : await resolveBase(layout, binding);

  const found = lstatIfAny(dir);
  if (found !== undefined && found.isDirectory() && !found.isSymbolicLink()) {
    const identity = await worktreeIdentity(dir, layout);
    if (identity !== null) return reuseWorktree(layout, binding, key, dir, branch, identity, namedBase);
    // A directory that is not this repository's worktree is not ours to take, and not ours to
    // delete either — unless it is empty, which is all a failed `worktree add` can leave behind.
    if (!isEmptyDirectory(dir)) {
      throw new WorkspaceError('WORKSPACE_IDENTITY_MISMATCH', `受管路径上已经有一个目录，但它不是本仓库的 worktree，也不是空的：${dir}，不敢当成工作区用`, { key, dir });
    }
    await safelyRemoveTree(dir, layout.worktreesRoot);
  } else if (found !== undefined) {
    throw new WorkspaceError('WORKSPACE_IDENTITY_MISMATCH', `受管路径上放着一个连接，或者不是目录的东西：${dir}，不敢当成工作区用`, { key, dir });
  }

  mkdirSync(layout.worktreesRoot, { recursive: true });
  // A record of a worktree whose directory is gone would make the add below refuse.
  await mustGit(['worktree', 'prune'], layout.repoRoot, '清不掉已经不在的 worktree 记录');
  const known = await git(['show-ref', '--verify', '--quiet', `refs/heads/${branch}`], layout.repoRoot);
  // The branch outlives a removed worktree: a thread that comes back to the same key continues
  // its own commits rather than starting over from the base.
  const baseCommit = known.code === 0
    ? await takeUpBranch(layout, binding, key, branch, namedBase)
    : (namedBase ?? (await resolveBase(layout, binding)));
  const added = known.code === 0
    ? await git(['worktree', 'add', '--', dir, branch], layout.repoRoot)
    : await git(['worktree', 'add', '-b', branch, '--', dir, baseCommit], layout.repoRoot);
  if (added.code !== 0) {
    throw new WorkspaceError('GIT_FAILED', `没能为 ${key} 建出 worktree（${dir}，git worktree add 退出码 ${added.code}${saidOf(added) === '' ? '' : `：${saidOf(added)}`}）`, { key, dir, branch, base: baseCommit });
  }
  const identity = await worktreeIdentity(dir, layout);
  if (identity === null) {
    throw new WorkspaceError('WORKSPACE_IDENTITY_MISMATCH', `刚建出来的 worktree ${dir} 核实不了它属于本仓库`, { key, dir });
  }
  const now = Date.now();
  writeMeta(layout, key, {
    workspace_key: key,
    repo_root: layout.repoRoot,
    dir,
    branch,
    base_commit: baseCommit,
    head: identity.head,
    generation: bindingGeneration,
    created_at: now,
    updated_at: now,
  });
  return { dir, branch, baseCommit, head: identity.head, created: true, reused: false };
}

// Taking up what is already there, only after everything that identifies it agrees: the directory
// says it is this repository's working tree, the branch is this key's branch, the recorded
// generation is this binding's generation, what the binding names as its base is the base the
// workspace was cut from, and the recorded HEAD is still on the way to where the branch stands now.
// Anything else is a different workspace wearing this key. The checks that need the record are
// best-effort: a crash can leave a worktree whose record is gone (a lost-then-restored directory,
// an interrupted write), and then the branch identity is what remains to be checked.
async function reuseWorktree(
  layout: RepoLayout,
  binding: WorkspaceBinding,
  key: string,
  dir: string,
  branch: string,
  identity: WorktreeIdentity,
  namedBase: string | undefined,
): Promise<EnsuredWorktree> {
  if (identity.branch !== branch) {
    throw new WorkspaceError('WORKSPACE_IDENTITY_MISMATCH', `${dir} 现在在分支 ${identity.branch ?? '（游离 HEAD）'} 上，不是这个工作区的分支 ${branch}：不敢当成同一个工作区复用`, { key, dir, expected: branch, actual: identity.branch });
  }
  const meta = readMeta(layout, key);
  if (meta !== null) {
    if (meta.branch !== branch) {
      throw new WorkspaceError('WORKSPACE_IDENTITY_MISMATCH', `工作区记录说 ${key} 在分支 ${meta.branch} 上，目录里却是 ${branch}：不敢当成同一个工作区复用`, { key, dir, recorded: meta.branch, expected: branch });
    }
    if (meta.generation !== (binding.generation ?? 0)) {
      throw new WorkspaceError('WORKSPACE_IDENTITY_MISMATCH', `工作区 ${key} 是第 ${meta.generation} 代建的，这一轮的绑定是第 ${binding.generation ?? 0} 代：不敢当成同一个工作区复用`, { key, dir, recorded: meta.generation, binding: binding.generation ?? 0 });
    }
    if (namedBase !== undefined && meta.base_commit !== namedBase) {
      throw new WorkspaceError('WORKSPACE_BASE_MISMATCH', `工作区 ${key} 的基线是 ${meta.base_commit}，这一轮的绑定要 ${namedBase}：不敢把另一个基线的现场当成这一次的`, { key, dir, recorded: meta.base_commit, binding: namedBase });
    }
    if (meta.head !== identity.head) {
      // A thread that commits on its branch moves HEAD forward, and that is the workspace working
      // as it should; a HEAD that no longer has the recorded commit behind it is another story.
      const ancestor = await git(['merge-base', '--is-ancestor', meta.head, identity.head], layout.repoRoot);
      if (ancestor.code !== 0) {
        throw new WorkspaceError('WORKSPACE_IDENTITY_MISMATCH', `工作区 ${key} 记下的 HEAD ${meta.head} 已经不是现在这个 HEAD ${identity.head} 的来路（HEAD 漂移）：不敢当成同一个工作区复用`, { key, dir, recorded: meta.head, head: identity.head });
      }
    }
  }
  const baseCommit = meta?.base_commit ?? namedBase ?? identity.head;
  const now = Date.now();
  writeMeta(layout, key, {
    workspace_key: key,
    repo_root: layout.repoRoot,
    dir,
    branch,
    base_commit: baseCommit,
    head: identity.head,
    generation: binding.generation ?? 0,
    created_at: meta?.created_at ?? now,
    updated_at: now,
  });
  return { dir, branch, baseCommit, head: identity.head, created: false, reused: true };
}

function requirePositive(value: unknown, what: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
    throw new RangeError(`${what} 必须是正数`);
  }
  return value;
}

// A generation is a whole counter of the code that runs in the workspace. Only whole ones are
// accepted: anything else would be recorded and read back as 0, and every later reuse of the
// workspace would look like another generation's.
function requireGeneration(value: unknown, what: string): number {
  if (value === undefined) return 0;
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) throw new RangeError(`${what}必须是不小于 0 的整数`);
  return value;
}

// Take (or make) this thread's workspace and hold it for the caller. The claim comes first, so a
// second start of the same key is refused before any Git command runs for it.
export async function acquireWorkspace(binding: WorkspaceBinding, lease: WorkspaceLease = {}): Promise<AcquiredWorkspace> {
  const key = safeWorkspaceKey(binding.key);
  // Checked before anything is created: a generation that cannot be read back is not accepted.
  const generation = requireGeneration(binding.generation, '身份代次');
  const layout = await resolveRepo(binding.repoRoot, binding.worktreesRoot);
  const ttlMs = lease.ttlMs === undefined ? DEFAULT_LEASE_TTL_MS : requirePositive(lease.ttlMs, '租约时限');
  const pid = lease.pid === undefined ? process.pid : requirePositive(lease.pid, '租约的 pid');
  if (!Number.isSafeInteger(pid)) throw new RangeError('租约的 pid 必须是整数');
  const leaseId = randomUUID();
  const now = Date.now();
  const record: LeaseRecord = {
    workspace_key: key,
    lease_id: leaseId,
    owner: lease.owner ?? null,
    pid,
    pid_start: processStart(pid) ?? null,
    generation,
    acquired_at: now,
    expires_at: now + ttlMs,
  };
  await claimLease(layout, key, record);
  try {
    // The claim is taken first, so a second start of this key is refused before any Git command
    // runs for it; the Git commands themselves run under the repository's metadata lock, one
    // writer at a time (`.git/worktrees` and the index are shared by every thread of the repo).
    const ensured = await withRepoLock(layout, () => ensureWorktree(layout, binding, key));
    // Waiting for that lock can outlast the claim itself: a claim that ran out during the wait may
    // have been taken over by the time the lock is free, and the workspace about to be handed back
    // would then be one this process does not hold. The claim is looked at once more, and one that
    // is no longer this process's is refused rather than handed over.
    if (!holdsLease(layout, key, leaseId)) {
      throw new WorkspaceError('WORKSPACE_BUSY', `工作区 ${key} 的执行租约在等仓库元数据锁的时候换到别人手里了：这一轮没有拿到这个工作区`, { key, dir: ensured.dir, leaseId, held: readLeaseFile(leaseFileOf(layout.worktreesRoot, key)) });
    }
    return {
      key,
      repoRoot: layout.repoRoot,
      worktreesRoot: layout.worktreesRoot,
      dir: ensured.dir,
      branch: ensured.branch,
      baseCommit: ensured.baseCommit,
      head: ensured.head,
      leaseId,
      expiresAt: record.expires_at,
      created: ensured.created,
      reused: ensured.reused,
    };
  } catch (error) {
    // The claim was taken and the workspace was not: the claim goes back, so the next attempt is
    // not refused for a workspace this one never got.
    if (holdsLease(layout, key, leaseId)) await removeFileQuietly(leaseFileOf(layout.worktreesRoot, key));
    throw error;
  }
}

// Let the workspace go. `keep` leaves the hot workspace, its branch, its index and its uncommitted
// work where they are for the next round of the same key; `remove` takes the worktree away, and
// refuses while uncommitted or untracked work is there unless force says otherwise. The branch and
// its commits stay either way.
export async function releaseWorkspace(lease: WorkspaceLeaseRef, options: ReleaseOptions = {}): Promise<ReleaseResult> {
  const key = safeWorkspaceKey(lease.key);
  const mode = options.mode ?? 'keep';
  // A mode this module does not know is refused rather than quietly read as `keep`: a caller that
  // mistyped `remove` would otherwise be told nothing while its workspace stayed behind.
  if (mode !== 'keep' && mode !== 'remove') throw new RangeError(`释放工作区的方式只认 'keep' 或 'remove'（收到 ${JSON.stringify(options.mode)}）`);
  const layout = await resolveRepo(lease.repoRoot, lease.worktreesRoot);
  const dir = join(layout.worktreesRoot, key);
  const branch = branchNameOf(key);
  const leasePath = leaseFileOf(layout.worktreesRoot, key);
  const leaseText = readFileText(leasePath);
  const held = leaseText === null ? null : parseLease(leaseText);
  if (held === null || held.lease_id !== lease.leaseId) {
    throw new WorkspaceError('LEASE_MISMATCH', `工作区 ${key} 上没有这一份执行租约（${lease.leaseId}）：不释放别人的租约，也不假装释放过`, { key, dir, leaseId: lease.leaseId, held: held?.lease_id ?? null });
  }

  const found = lstatIfAny(dir);
  const exists = found !== undefined && found.isDirectory() && !found.isSymbolicLink();
  const identity = exists ? await worktreeIdentity(dir, layout) : null;
  const status: StatusReport = identity === null ? { modified: false, untracked: false } : await statusOf(dir);
  const dirty = status.modified || status.untracked;
  const head = identity?.head ?? null;

  if (mode === 'remove') {
    // Whatever is at the managed path, it is only removed when it is provably this repository's
    // worktree: an unreadable identity is not a licence to delete (the thread's uncommitted and
    // untracked files may be exactly what is in there), and neither is a link.
    if (found !== undefined && identity === null) {
      throw new WorkspaceError('WORKSPACE_IDENTITY_MISMATCH', `受管路径上的 ${dir} 不是本仓库的 worktree（是连接、外来目录，或者登记信息已经不在了）：不敢摘除，先人工核对`, { key, dir, linked: found.isSymbolicLink(), directory: found.isDirectory() });
    }
    if (exists && dirty && options.force !== true) {
      throw new WorkspaceError('WORKSPACE_DIRTY', `工作区 ${key}（${dir}）里还有没提交或没跟踪的改动，没有传 force 就不摘除：先收走现场，或者明确 force`, { key, dir, dirty, modified: status.modified, untracked: status.untracked });
    }
    try {
      if (exists) {
        await withRepoLock(layout, async () => {
          await safelyRemoveTree(dir, layout.worktreesRoot);
          await mustGit(['worktree', 'prune'], layout.repoRoot, `摘掉 ${key} 的 worktree 记录失败`);
        });
      }
    } finally {
      // The workspace is being taken away either way: its record and its claim go, so a Git refusal
      // part-way does not leave this key taken for a whole lease lifetime with nothing on disk. The
      // next acquire prunes whatever is left of the record itself.
      await removeFileQuietly(metaFileOf(layout.worktreesRoot, key));
      if (leaseText === null) await removeFileQuietly(leasePath);
      else await removeClaimIfUnchanged(leasePath, leaseText);
    }
    return { key, repoRoot: layout.repoRoot, dir, branch, leaseId: lease.leaseId, released: true, mode, worktree: exists ? 'removed' : 'absent', dirty, head };
  }

  if (exists && identity !== null) {
    await withRepoLock(layout, async () => {
      const meta = readMeta(layout, key);
      const now = Date.now();
      writeMeta(layout, key, {
        workspace_key: key,
        repo_root: layout.repoRoot,
        dir,
        branch,
        base_commit: meta?.base_commit ?? lease.baseCommit ?? identity.head,
        head: identity.head,
        generation: meta?.generation ?? 0,
        created_at: meta?.created_at ?? now,
        updated_at: now,
      });
    });
  }
  if (leaseText === null) await removeFileQuietly(leasePath);
  else await removeClaimIfUnchanged(leasePath, leaseText);
  return { key, repoRoot: layout.repoRoot, dir, branch, leaseId: lease.leaseId, released: true, mode, worktree: exists ? 'kept' : 'absent', dirty, head };
}

// What is at this key's managed path right now, read without writing anything: whether the
// worktree is there and provably this repository's, where its HEAD is, what it holds uncommitted,
// and whether a claim on it is still active. This is the look a crash recovery makes before it
// decides, and what Wave 2E reads before it takes a workspace over.
export async function inspectWorkspace(binding: WorkspaceBinding): Promise<WorkspaceInspection> {
  const key = safeWorkspaceKey(binding.key);
  const layout = await resolveRepo(binding.repoRoot, binding.worktreesRoot);
  const dir = join(layout.worktreesRoot, key);
  const branch = branchNameOf(key);
  const found = lstatIfAny(dir);
  const exists = found !== undefined && found.isDirectory() && !found.isSymbolicLink();
  const identity = exists ? await worktreeIdentity(dir, layout) : null;
  const status: StatusReport = identity === null ? { modified: false, untracked: false } : await statusOf(dir);
  const meta = readMeta(layout, key);
  const record = readLeaseFile(leaseFileOf(layout.worktreesRoot, key));
  const now = Date.now();
  return {
    key,
    repoRoot: layout.repoRoot,
    worktreesRoot: layout.worktreesRoot,
    dir,
    branch,
    exists,
    worktreeOfRepo: identity !== null,
    actualBranch: identity?.branch ?? null,
    head: identity?.head ?? null,
    baseCommit: meta?.base_commit ?? null,
    modified: status.modified,
    untracked: status.untracked,
    dirty: status.modified || status.untracked,
    lease: record === null
      ? null
      : {
        leaseId: record.lease_id,
        owner: record.owner,
        pid: record.pid,
        generation: record.generation,
        acquiredAt: record.acquired_at,
        expiresAt: record.expires_at,
        stale: leaseStaleReason(record, now) !== null,
      },
  };
}

// Take away the claims that are provably no longer active — expired, held by a process that is
// gone, or held by a process the system gave that pid after the holder died — and nothing else.
// Branches, commits, uncommitted work and untracked files are never the subject here: a workspace
// with a stale claim keeps every byte of its working tree. A file that cannot be read as a claim is
// left alone and reported, because what cannot be read cannot be proven stale; the claim path takes
// such a file over when the workspace is next acquired.
export async function pruneStaleLeases(repoRoot: string, options: PruneOptions = {}): Promise<PruneResult> {
  const now = options.now ?? Date.now();
  let root: string;
  try {
    root = (await resolveRepo(repoRoot, options.worktreesRoot)).worktreesRoot;
  } catch (error) {
    if (options.worktreesRoot === undefined || options.worktreesRoot === '') throw error;
    root = resolve(options.worktreesRoot);
  }
  const leasesDir = join(root, LEASES_DIR_NAME);
  let names: string[];
  try {
    names = readdirSync(leasesDir).filter((name) => name.endsWith(RECORD_SUFFIX));
  } catch {
    return { root, scanned: 0, kept: 0, pruned: [], unreadable: [] };
  }

  const pruned: PrunedLease[] = [];
  const unreadable: string[] = [];
  let kept = 0;
  for (const name of names) {
    const path = join(leasesDir, name);
    const key = name.slice(0, -RECORD_SUFFIX.length);
    const text = readFileText(path);
    if (text === null) continue;
    const record = parseLease(text);
    if (record === null) {
      unreadable.push(key);
      kept += 1;
      continue;
    }
    const reason = leaseStaleReason(record, now);
    if (reason === null) {
      kept += 1;
      continue;
    }
    const removed = await removeClaimIfUnchanged(path, text);
    if (!removed) {
      kept += 1;
      continue;
    }
    pruned.push({
      key,
      leaseId: record.lease_id,
      pid: record.pid,
      expiresAt: record.expires_at,
      reason,
    });
  }
  return { root, scanned: names.length, kept, pruned, unreadable };
}
