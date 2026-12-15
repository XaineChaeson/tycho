import { createHash } from 'node:crypto';
import { existsSync, lstatSync, readFileSync, realpathSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import type { RunBox } from './runbox.ts';
import type { ManagedRepoWorkspaceSpec } from './source.ts';

// A workspace key becomes a directory name and a branch name, so only what is safe in both is
// accepted: no separator, no `..`, no control character, nothing Windows strips from a name.
const KEY_MAX = 64;
const KEY_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const WINDOWS_RESERVED = /^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])$/i;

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
  // The repository's metadata lock was not free in time, or an existing lock could not be verified.
  | 'WORKSPACE_LOCK_TIMEOUT'
  // Creating a worktree metadata lock or execution lease failed safely without leaving an empty lock.
  | 'WORKSPACE_LOCK_FAILED'
  // Git refused, could not be run, or did not answer in time.
  | 'GIT_FAILED';

export class WorkspaceError extends Error {
  override readonly name = 'WorkspaceError';
  readonly code: WorkspaceErrorCode;
  readonly detail: Record<string, unknown>;

  constructor(code: WorkspaceErrorCode, message: string, detail: Record<string, unknown> = {}, options?: ErrorOptions) {
    super(message, options);
    this.code = code;
    this.detail = detail;
  }
}

export interface RepoLayout {
  repoRoot: string;
  commonDir: string;
  worktreesRoot: string;
  // The one metadata lock of this repository, wherever the workspaces are kept.
  lockPath: string;
}

export interface MetaRecord {
  workspace_key: string;
  repo_root: string;
  dir: string;
  branch: string;
  base_commit: string;
  head: string;
  generation: number;
  created_at: number;
  updated_at: number;
  switched?: { owner: string; lease: string; branch: string; start: string };
}

export interface GitAnswer {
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

// Deterministically derives a safe directory/branch workspace key from immutable thread identity,
// source bindingKey and workspace generation, then validates through `safeWorkspaceKey`.
export function threadWorkspaceKey(threadId: string, bindingKey: string, generation = 0): string {
  if (!Number.isSafeInteger(generation) || generation < 0) {
    throw new RangeError('工作区代次必须是不小于 0 的整数');
  }
  const cleanThread = threadId.replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^[._-]+|[._-]+$/g, '').slice(0, 16) || 'thread';
  const cleanBinding = bindingKey.replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^[._-]+|[._-]+$/g, '').slice(0, 12) || 'src';
  const digest = createHash('sha256')
    .update(`${threadId}\u0000${bindingKey}\u0000${generation}`)
    .digest('hex')
    .slice(0, 16);
  const raw = `wt-${cleanThread}-${cleanBinding}-g${generation}-${digest}`.replace(/\.{2,}/g, '.');
  return safeWorkspaceKey(raw);
}

export interface ManagedContext {
  box: RunBox;
  spec: ManagedRepoWorkspaceSpec;
  url: string;
  fetchUrl: string;
}

type Git = (args: readonly string[], cwd: string, input?: string) => Promise<GitAnswer>;
const oid = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/;
const present = (path: string) => lstatSync(path, { throwIfNoEntry: false }) !== undefined;

function refuse(key: string, why: string): never {
  throw new WorkspaceError('WORKSPACE_IDENTITY_MISMATCH', `工作区 ${key} 的${why}，已保留现场。请核实原轮次和分支后再继续。`, { key });
}

function json(path: string, key: string): Record<string, unknown> {
  try {
    if (lstatSync(path).isFile()) {
      const value = JSON.parse(readFileSync(path, 'utf8'));
      if (value && typeof value === 'object' && !Array.isArray(value)) return value;
    }
  } catch {
    // A missing observation cannot authorize a repair.
  }
  return refuse(key, '登记或结算记录读不出来');
}

function taskFile({ box, spec }: ManagedContext) {
  return join(box.taskDir, '.workspaces', spec.key + '.json');
}

// Check before even creating a clone. A different authorization domain or transport
// can map the very same key to another root and must not replace its registration.
export function checkManagedBinding(ctx: ManagedContext, repo: string): void {
  const { spec, box } = ctx;
  const { key, binding_key, generation } = spec;
  if (box.taskId !== spec.thread_id || key !== threadWorkspaceKey(box.taskId, binding_key, generation)
      || !/^project:[^:]+:(owner|internal)$/.test(spec.auth_domain)) refuse(key, '线程、授权域或绑定代次不符');
  const root = join(repo, '.git', 'tycho-worktrees');
  for (const path of [dirname(taskFile(ctx)), dirname(repo), repo, join(repo, '.git'), root, join(root, '.leases'), join(root, '.meta')]) {
    if (present(path) && !lstatSync(path).isDirectory()) refuse(key, '登记路径异常');
  }
  if (!present(taskFile(ctx))) return;
  const record = json(taskFile(ctx), key);
  if (record.version !== 1 || record.task_id !== box.taskId || record.binding_key !== binding_key
      || record.key !== key || record.generation !== generation || record.branch !== 'tycho/thread/' + key
      || (record.auth_domain !== undefined && record.auth_domain !== spec.auth_domain)
      || !existsSync(repo) || record.repo_root !== realpathSync.native(repo)) refuse(key, '任务登记、授权域或来源身份不符');
}

function checkPointers(layout: RepoLayout, key: string, record: Record<string, unknown>): string {
  const dir = join(layout.worktreesRoot, key);
  if (record.repo_root !== layout.repoRoot || record.worktrees_root !== layout.worktreesRoot || record.dir !== dir
      || record.branch !== 'tycho/thread/' + key || record.key !== key) refuse(key, '工作树登记路径或分支不符');
  return dir;
}

// Git follows a copied .git file even when the linked worktree points back elsewhere.
export function linkedAdmin(common: string, dir: string, key: string): string {
  const dot = join(dir, '.git');
  try {
    if (realpathSync.native(dir) === dir && lstatSync(dot).isFile()) {
      const pointer = readFileSync(dot, 'utf8').trim();
      const admin = resolve(dir, pointer.slice('gitdir: '.length));
      const back = join(admin, 'gitdir');
      if (pointer.startsWith('gitdir: ') && dirname(admin) === join(common, 'worktrees')
          && realpathSync.native(admin) === admin && lstatSync(back).isFile()
          && resolve(admin, readFileSync(back, 'utf8').trim()) === dot) return admin;
    }
  } catch {
    // Refuse a broken link just like a link to a different worktree.
  }
  return refuse(key, 'Git 双向登记路径不符');
}

export async function checkManagedTree(layout: RepoLayout, ctx: ManagedContext, meta: MetaRecord | null, git: Git) {
  const { key, generation } = ctx.spec;
  const { repoRoot, commonDir, worktreesRoot } = layout;
  checkManagedBinding(ctx, repoRoot);
  const origin = await git(['config', '--local', '--get-all', 'remote.origin.url'], repoRoot);
  if (origin.code || origin.out.trim() !== ctx.fetchUrl || commonDir !== join(repoRoot, '.git')
      || worktreesRoot !== join(commonDir, 'tycho-worktrees')) refuse(key, '仓库来源或真实路径不符');
  if (!present(taskFile(ctx))) {
    const ref = await git(['show-ref', '--verify', '--quiet', 'refs/heads/tycho/thread/' + key], repoRoot);
    if (present(join(worktreesRoot, key)) || present(join(worktreesRoot, '.meta', key + '.json')) || ref.code !== 1) {
      refuse(key, '任务登记缺失，不能接管已有目录或分支');
    }
    return;
  }
  const dir = checkPointers(layout, key, json(taskFile(ctx), key));
  if (!meta || meta.generation !== generation || meta.branch !== 'tycho/thread/' + key
      || !oid.test(meta.head) || !oid.test(meta.base_commit)) refuse(key, '仓库登记缺失或代次不符');
  linkedAdmin(commonDir, dir, key);
  if ((await git(['symbolic-ref', '-q', 'refs/heads/' + meta.branch], dir)).code !== 1) {
    refuse(key, '登记分支是间接引用或无法核实');
  }
}

function verifySettlement(ctx: ManagedContext, layout: RepoLayout, meta: MetaRecord, actual: string): string {
  const { spec, box } = ctx;
  const { key } = spec;
  const record = json(taskFile(ctx), key);
  const run = record.run_id;
  const switched = meta.switched;
  if (!switched || typeof switched.start !== 'string' || !oid.test(switched.start) || actual !== switched.branch || actual.startsWith('tycho/thread/')
      || typeof run !== 'string' || !/^[a-zA-Z0-9_-]+$/.test(run) || run === box.runId
      || switched.owner !== box.taskId + '/' + run || record.auth_domain !== spec.auth_domain) {
    refuse(key, '分支归属无法核实，只能恢复上一轮新建的分支');
  }
  const proc = join(dirname(box.procDir), run);
  const prior = join(dirname(box.runDir), run);
  const ref = json(join(proc, 'workspace-ref.json'), key);
  checkPointers(layout, key, ref);
  const source = json(join(prior, 'snapshot', 'source.json'), key);
  const workspace = json(join(prior, 'snapshot', 'workspace.json'), key);
  const end = json(join(proc, 'source-head'), key);
  if (ref.generation !== spec.generation || typeof switched.lease !== 'string' || !switched.lease || ref.lease_id !== switched.lease
      || source.kind !== 'repo' || source.url !== ctx.url || source.binding_key !== spec.binding_key
      || Object.entries(spec).some(([name, value]) => workspace[name] !== value)
      || end.kind !== 'repo' || end.start !== switched.start || end.head !== meta.head || end.branch !== actual) {
    refuse(key, '上轮来源、租约或结算身份不符');
  }
  try {
    if (readFileSync(join(prior, 'exit'), 'utf8').trim() === '0'
        && readFileSync(join(proc, 'left'), 'utf8').trim() === 'none') return switched.start;
  } catch {
    // A crash between release and exit has no settled outcome.
  }
  return refuse(key, '上轮结算不完整或执行未成功');
}

export async function recoverBranch(
  layout: RepoLayout, ctx: ManagedContext, meta: MetaRecord | null, identity: { branch: string | null; head: string } | null,
  git: Git, checkLease: () => void,
): Promise<void> {
  const { key } = ctx.spec;
  if (!meta || !identity?.branch || identity.head !== meta.head) refuse(key, '当前分支或 HEAD 与结算登记不符');
  const actual = identity.branch;
  const start = verifySettlement(ctx, layout, meta, actual);
  const { dir, head, branch } = meta;
  const from = 'refs/heads/' + actual;
  const to = 'refs/heads/' + branch;
  const admin = linkedAdmin(layout.commonDir, dir, key);
  if (['index.lock', 'HEAD.lock', 'MERGE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'rebase-merge', 'rebase-apply', 'sequencer', 'BISECT_START']
    .some(name => present(join(admin, name)))) refuse(key, 'Git 操作尚未完成');
  const read = async (...args: string[]) => {
    const result = await git(args, dir);
    if (result.code !== 0) refuse(key, 'Git 分支或提交记录无法核实');
    return result.out.trimEnd();
  };
  await read('check-ref-format', from);
  const tip = await read('rev-parse', '--verify', to);
  if ((tip !== start && tip !== head) || start === head
      || (await git(['merge-base', '--is-ancestor', start, head], dir)).code !== 0
      || (await git(['merge-base', '--is-ancestor', meta.base_commit, start], dir)).code !== 0) {
    refuse(key, '登记分支已偏移、分叉或不能快进');
  }
  // The same commit on another ref proves nothing. Require a new local branch and an
  // uninterrupted sequence of commits in this linked worktree's own HEAD reflog.
  const history = async (ref: string) => (await read('reflog', 'show', '-n', '258', '--format=%H %gs', ref)).split('\n');
  const log = await history(from);
  const local = await history('HEAD');
  if (log.length < 2 || log.length > 257 || log[0]?.split(' ')[0] !== head
      || log.at(-1) !== start + ' branch: Created from HEAD'
      || local[log.length - 1] !== start + ' checkout: moving from ' + branch + ' to ' + actual
      || log.slice(0, -1).some((line, i) => line !== local[i] || !/^[0-9a-f]+ commit: /.test(line))) {
    refuse(key, '新分支创建或提交归属无法核实');
  }
  if (await read('--no-optional-locks', 'status', '--porcelain', '--untracked-files=normal', '--ignore-submodules=none')) {
    refuse(key, '目录有未提交或未跟踪的改动');
  }
  const trees = (await read('worktree', 'list', '--porcelain', '-z')).split('\0\0').map(entry => entry.split('\0'));
  const owners = trees.filter(fields => fields.includes('branch ' + from));
  const expected = process.platform === 'win32' ? dir.replaceAll('\\', '/') : dir;
  if (owners.length !== 1 || owners[0]![0] !== 'worktree ' + expected
      || trees.some(fields => fields.includes('branch ' + to))) refuse(key, '分支已被其他工作树占用或登记异常');
  for (const ref of [from, to]) {
    if ((await git(['symbolic-ref', '-q', ref], dir)).code !== 1) refuse(key, '分支是间接引用或无法核实');
  }
  if (await read('rev-parse', '--verify', from) !== head) refuse(key, '临时分支在核实期间发生变化');
  linkedAdmin(layout.commonDir, dir, key);
  checkLease();
  // Compare both old values. No checkout, index refresh, deletion or write to the PR
  // branch. Older Git rejects symref-update before committing either change.
  const input = `start\nupdate ${to} ${head} ${tip}\nsymref-update HEAD ${to} ref ${from}\nprepare\ncommit\n`;
  const result = await git(['update-ref', '--no-deref', '--stdin'], dir, input);
  if (result.code !== 0) refuse(key, '引用更新失败，请核实占用、分支变化及 Git 对 symref-update 的支持');
  checkLease();
  if (await read('rev-parse', '--verify', 'HEAD') !== head || await read('rev-parse', '--verify', from) !== head) {
    refuse(key, '恢复后提交身份不符');
  }
}
