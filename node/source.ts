// Where this round's code is, on the machine that runs it (docs/design/code-sources.md §2).
// The watch prepares it after the gate and before the Worker, and the Worker's working
// directory is the source's:
//
//   - repository, ordinary task: the Task's kept checkout for this source binding, under
//     `tasks/<task>/<binding key>/` (shared/sources.ts bindingKey). The first round of the
//     binding clones it with the machine's own git login; later rounds reuse it, uncommitted work
//     and all. Two bindings of one Task never share a directory (§8.7), so repinning the Task —
//     or the owner re-pointing the same source id elsewhere — leaves the old checkout where it is.
//   - repository, independent review: an isolated checkout at the bound commit or cloned HEAD,
//     with origin removed. The watch removes this checkout when the round ends.
//   - folder: the existing directory on this machine.
//   - no source: the Task's directory, with no checkout.
//
// Everything git says is read from files rather than pipes: a pipe is the one channel this
// environment denies a child process, and a file is what every platform gives it. The
// answers go to the round's own repo.log; a clone that fails carries what git said into the
// round's own reason, so that the host and the page can see it.
//
// A repository on github.com is fetched over the host's managed GitHub token when there is one
// (FetchTransport below): its keyless HTTPS address, with the token in the environment the fetch
// runs in. The address the owner gave it is what a `git@github.com:` source authenticates with —
// an SSH key and a host key tycho never relaxes — so the token has nothing to say to it, and the
// two must not be mixed.
import { spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { accessSync, closeSync, constants, existsSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, renameSync, rmSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { isAlive } from '../service/lock.ts';
import { renameSyncWithRetry, renameWithRetry } from '../shared/fs-retry.ts';
import { githubHttpsUrl } from '../shared/github-remote.ts';
import type { SnapshotSource } from '../shared/sources.ts';
import { checkManagedBinding } from './workspace-continuation.ts';
import type { RunBox } from './runbox.ts';
import { acquireWorkspace, releaseWorkspace, safeWorkspaceKey, type AcquiredWorkspace } from './thread-worktree.ts';

// A checkout the owner has open elsewhere can hold a lock for a while, and a repository can
// be large; past this the round is refused rather than waited on.
const GIT_TIMEOUT_MS = 120_000;
// How much of what git says is held in this process before it is filtered into the round's log:
// enough for the line that says why, not a whole transcript.
const GIT_SAID_MAX = 8 * 1024 * 1024;
// How much of what git said may travel on as a reason: enough for the line that says why, not
// a whole transcript. Cut from the front, because git says the reason last.
const GIT_WORDS_MAX = 600;

const SOURCE_BROKEN = (why: string): string => `这一轮的代码来源读不出来（snapshot/source.json：${why}）：这一轮没有开工`;
const FOLDER_MISSING = (path: string): string => `这一轮的代码是这台机器上的文件夹 ${path}，它不存在、不是文件夹，或者读不了：这一轮没有开工`;
const FOLDER_UNWRITABLE = (path: string): string => `这一轮的代码是这台机器上的文件夹 ${path}，它不可写（只读，或者没有权限）：这一轮没有开工`;
// What git said goes into the reason itself, cut and stripped: the log beside the round is not
// read by anything, so a DNS failure or a full disk would never be seen otherwise.
const CLONE_FAILED = (url: string, transport: string, said: string): string => `没能把仓库 ${url} 克隆到任务目录里（${transport}）${said === '' ? '（多半是这台机器没有访问权限）' : `：${said}`}：这一轮没有开工`;
const CHECKOUT_FAILED = (commit: string, said: string): string => `克隆下来的仓库里签不出提交 ${commit}${said === '' ? '' : `：${said}`}：这一轮没有开工`;
// A read-only round that named no commit gets the cloned HEAD, detached outside the fetch: when
// that detach itself fails there is no code for the round to be checked against.
const DETACH_FAILED = (said: string): string => `克隆下来的仓库里签不出它的 HEAD${said === '' ? '' : `：${said}`}：这一轮没有开工`;
const EXISTING_UNUSABLE = (url: string): string => `任务工作目录里的代码副本用不了：它不是一个可以接着做的仓库（见 repo.log），项目现在的远端是 ${url}：这一轮没有开工`;
// A binding identity that is not one: the directory a checkout is kept under is named by it, and
// a name that could point anywhere is refused rather than written to.
const BAD_BINDING_KEY = (key: string): string => `代码来源的绑定身份不能当一个目录名用（${JSON.stringify(key).slice(0, 60)}）：这一轮没有开工`;

// Where a repository is fetched from, and the environment the fetch runs in.
//
// A round of a project whose host holds a managed GitHub token reaches that repository over the
// token's own transport: its canonical HTTPS address (shared/github-remote.ts), with the host's
// one-time askpass in `env`. `git@github.com:` authenticates with an SSH key and its host key is
// a check tycho never relaxes, so a token has nothing to say to the address the owner typed; the
// token travels in this environment alone, never in the address, the `origin` the clone leaves
// behind, a command line or git's own words.
//
// A source that is not on github.com keeps the address and the transport it had: the host hands a
// token for GitHub repositories, and the askpass helper answers for github.com alone, so one
// arriving for another host's address would change nothing here (and is not offered to it).
//
// A read-only round's `env` is the watch's to destroy once the code is in place and before the
// Worker is started; a writable round keeps it, as it keeps the token in the Worker's own
// environment (node/watch.ts).
export interface FetchTransport {
  url: string;
  env?: Record<string, string>;
}

// The transport for one source address, given the host's GitHub environment for this round (the
// one node/watch.ts made, or none). Nothing here reads or rewrites the environment: an address
// that is not GitHub's is returned with no `env` at all, so the helper can never be reached from
// it by accident.
export function fetchTransportOf(url: string, githubEnv?: Record<string, string>): FetchTransport {
  if (githubEnv === undefined) return { url };
  const overHttps = githubHttpsUrl(url);
  return overHttps === null ? { url } : { url: overHttps, env: githubEnv };
}

export function fetchTransportName(fetch: FetchTransport): string {
  if (fetch.env !== undefined) return 'https+askpass';
  if (/^(?:ssh:\/\/|[^/:]+@[^/:]+:)/i.test(fetch.url)) return 'ssh';
  return fetch.url.match(/^([a-z]+):\/\//i)?.[1] ?? 'local';
}

// The arguments one git command that reaches the network with the host's GitHub credential of
// this round is run with, ahead of its own:
//
//   - `credential.helper=` empties the machine's own helpers, so nothing configured below — a
//     system, global or URL-specific helper, or a manager that would *keep* what it is given — is
//     asked for the owner's token or able to store it (GitHub's own credential manager does exactly
//     that), and the credential is this round's one-time askpass and nothing else;
//   - `credential.interactive=auto` puts the interactive question back to its default. A machine
//     whose configuration says `never` (or `false`) otherwise makes git refuse to ask at all — it
//     never reaches `GIT_ASKPASS`, and the fetch fails as if no credential had been handed over.
//     What this program wants is exactly what the default means: ask through the helper, never
//     through a terminal (`GIT_TERMINAL_PROMPT=0` is in the environment either way).
//
//   - protocol.ssh.allow=never refuses a global url.*.insteadOf that rewrites the managed
//     HTTPS URL to SSH, including a mirror fetch that uses its configured origin.
//
// A command that is not given that credential gets none of this either: clearing a helper of the
// machine's for a local command would be a change with nothing behind it, and the machine's own
// git configuration is the machine's.
export const githubCredentialArgs = (fetch: Pick<FetchTransport, 'env'>): string[] =>
  fetch.env === undefined ? [] : ['-c', 'credential.helper=', '-c', 'credential.interactive=auto', '-c', 'protocol.ssh.allow=never'];

// The debug variables git would echo a request's headers into. A trace of a fetch that carries the
// host's token writes the credential — or the `Authorization` header it is spent in — into that
// trace, and a trace goes to stderr, which is where the round's repo.log comes from: they are
// taken out of the environment the managed fetch runs in, in any case (a Windows environment is
// case-insensitive), and git is told to redact whatever it is left to say as well.
const GIT_DEBUG_PREFIXES = ['git_trace', 'git_curl_verbose'];

export function tightenedGitEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const clean: NodeJS.ProcessEnv = {};
  for (const [name, value] of Object.entries(env)) {
    if (GIT_DEBUG_PREFIXES.some((prefix) => name.toLowerCase().startsWith(prefix))) continue;
    clean[name] = value;
  }
  clean.GIT_TRACE_REDACT = '1';
  return clean;
}

// The secrets this round's git commands were handed: what must not be repeated into the round's
// repo.log, which is kept with the round and read by whoever reads the round.
export function gitSaidSecrets(env?: Record<string, string>): string[] {
  if (env === undefined) return [];
  const held = [env.TYCHO_GITHUB_TOKEN, env.GITHUB_TOKEN, env.GH_TOKEN]
    .filter((value): value is string => typeof value === 'string' && value !== '');
  return [...new Set(held)];
}

// What of git's own words may be written into the round's repo.log: the token this round was given
// taken out, and an `Authorization:` header or a `Basic` credential fragment taken out with it (a
// trace or a verbose request echoes both), and the user part of an address — a token is often put
// there, and git's own redaction leaves it alone.
export function redactedGitSaid(text: string, secrets: readonly string[]): string {
  let clean = text;
  for (const secret of secrets) if (secret !== '') clean = clean.split(secret).join('[已隐去的凭据]');
  return clean
    .replace(/(authorization:\s*)[^\r\n]*/gi, '$1[已隐去的凭据]')
    .replace(/(\bbasic\s+)[A-Za-z0-9+/=]{6,}/gi, '$1[已隐去的凭据]')
    .replace(/([a-z][a-z0-9+.-]*:\/\/)[^/@\s]*@/gi, '$1');
}

// What one git command said, filtered, appended where the round's git words belong. git's own words
// are held in this process and never put on a file of this machine unfiltered — a trace or a verbose
// request echoes the credential, and a file like that is one somebody could read later.
function appendSaid(log: string, said: string, extraEnv?: Record<string, string>): void {
  try {
    writeFileSync(log, redactedGitSaid(said, gitSaidSecrets(extraEnv)), { flag: 'a' });
  } catch {
    // A round that cannot write its words is still a round that ran the command.
  }
}

// One git command of the preparation. Its exit code is the whole question, and what it said is
// filtered before it is written (appendSaid above) — the command's output is buffered here, so
// nothing it says reaches a file of this machine unfiltered.
//
// `extraEnv` is the host's one-time GitHub credential, and only a command that reaches the network
// with it is given that: a `checkout`, a `config` or a `remote remove` is this machine's own
// business, and a credential handed to one of those is inherited by whatever hook or helper git
// starts for it.
function runGit(args: string[], dir: string | null, log: string, extraEnv?: Record<string, string>): boolean {
  let code: number | null = null;
  let said = '';
  try {
    const env: NodeJS.ProcessEnv = { ...process.env, ...(extraEnv ?? {}) };
    const answer = spawnSync('git', dir === null ? args : ['-C', dir, ...args], {
      encoding: 'utf8',
      // git's words are bounded: more than this is not a reason anybody reads, and a command that
      // says that much is one whose output is not worth holding.
      maxBuffer: GIT_SAID_MAX,
      timeout: GIT_TIMEOUT_MS,
      killSignal: 'SIGKILL',
      windowsHide: true,
      // The machine's own git login reaches the child through its environment, as for any other
      // git command: this is where credentials come from (docs/design/code-sources.md §2). With
      // the host's credential in it, its debug switches are taken out first.
      env: { ...(extraEnv === undefined ? env : tightenedGitEnv(env)), GIT_TERMINAL_PROMPT: '0' },
    });
    code = answer.status;
    // Standard error last, because that is where git puts the reason a command failed.
    said = `${answer.stdout ?? ''}${answer.stderr ?? ''}`;
  } catch {
    code = null;
    said = '';
  }
  appendSaid(log, said, extraEnv);
  return code === 0;
}

// Where one git command's words begin in the log: the log is appended to across all of a
// round's commands, so only what the command that failed wrote is read back.
const wordsAt = (log: string): number => {
  try {
    return statSync(log).size;
  } catch {
    return 0;
  }
};

// What git said from that moment on, as much as a reason may carry and with what must not
// travel on taken out (shownGitWords). Nothing here reads the round's own output: this is
// git's own stderr, in the round's repo.log.
function gitWords(log: string, from: number): string {
  let text = '';
  try {
    const end = statSync(log).size;
    const start = Math.max(from, end - GIT_WORDS_MAX * 4);
    if (end > start) {
      const held = Buffer.alloc(end - start);
      const fd = openSync(log, 'r');
      try {
        readSync(fd, held, 0, held.length, start);
      } finally {
        closeSync(fd);
      }
      text = held.toString('utf8');
    }
  } catch {
    return '';
  }
  return shownGitWords(text);
}

// What of git's words may be repeated to the host and shown on the Task page: an address's
// user part taken out (a token is often put there, and the reason travels to the ledger, the
// pages and a phone), a line that names a credential dropped, and the whole cut to the last
// stretch — git says the reason last. The Runner hides the secrets it knows on top of this;
// this is what the machine can tell by itself.
export function shownGitWords(text: string): string {
  const clean = text
    .replace(/([a-z][a-z0-9+.-]*:\/\/)[^/@\s]*@/gi, '$1')
    .split('\n')
    .filter((line) => !/password|passwd|token|authorization/i.test(line))
    .join('\n')
    .replace(/\s+/g, ' ')
    .trim();
  return clean.length > GIT_WORDS_MAX ? `…${clean.slice(-GIT_WORDS_MAX)}` : clean;
}

function readSource(box: RunBox): SnapshotSource | null | string {
  let text: string;
  try {
    text = readFileSync(join(box.runDir, 'snapshot', 'source.json'), 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    return SOURCE_BROKEN((error as Error).message);
  }
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch (error) {
    return SOURCE_BROKEN((error as Error).message);
  }
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return SOURCE_BROKEN('不是一项来源');
  const held = value as { kind?: unknown; url?: unknown; commit?: unknown; path?: unknown; binding_key?: unknown };
  // The binding identity the host prepared the round with (shared/sources.ts bindingKey) is
  // carried, never worked out here: the checkout directory is named after it, so a source the
  // owner re-pointed under the same id gets its own directory instead of reusing the one the old
  // address was cloned into. A round without one is a snapshot nobody wrote.
  if (typeof held.binding_key !== 'string' || !/^[\w-]{1,80}$/.test(held.binding_key)) {
    return held.binding_key === undefined
      ? SOURCE_BROKEN('来源没有绑定身份，说不清它的副本该放在哪个目录里')
      : BAD_BINDING_KEY(String(held.binding_key));
  }
  if (held.kind === 'folder') {
    if (typeof held.path !== 'string' || held.path === '') return SOURCE_BROKEN('文件夹来源没有路径');
    return { kind: 'folder', path: held.path, binding_key: held.binding_key };
  }
  if (held.kind === 'repo') {
    if (typeof held.url !== 'string' || held.url === '') return SOURCE_BROKEN('仓库来源没有地址');
    if (held.commit !== undefined && (typeof held.commit !== 'string' || !/^[0-9a-fA-F]+$/.test(held.commit))) {
      return SOURCE_BROKEN('要签出的提交不是一个提交号');
    }
    return {
      kind: 'repo',
      url: held.url,
      binding_key: held.binding_key,
      ...(typeof held.commit === 'string' ? { commit: held.commit } : {}),
    };
  }
  return SOURCE_BROKEN(`不认识的来源种类 ${JSON.stringify(String(held.kind)).slice(0, 40)}`);
}

// The branch a Task's rounds live on when one is made here: a name of this program's own, so
// that nothing the machine's configuration says is taken as the branch to work on.
const branchOf = (box: RunBox): string => `tycho/${box.taskId}`;

export const WORKDIR_ROOT_ENV = 'TYCHO_WORKDIR_ROOT';

function taskWorkDir(box: RunBox, workdirRoot?: string): string {
  const root = workdirRoot?.trim() || process.env[WORKDIR_ROOT_ENV]?.trim();
  return root ? join(root, box.taskId) : box.taskDir;
}

// Where a repository's kept checkout lives: one directory per binding of the Task (§8.7), named
// by the binding identity the snapshot carries, so that repinning it — or the owner re-pointing
// the same source id at another address — never puts another repository under work the first one
// left behind. A directory of an older name, or of a binding the Task no longer holds, is left
// for the retention period to clean (node/runbox.ts).
const keptDirOf = (box: RunBox, source: Extract<SnapshotSource, { kind: 'repo' }>, workdirRoot?: string): string =>
  join(taskWorkDir(box, workdirRoot), source.binding_key);

// Shared bare mirror cache under `<dataDir>/repo-mirrors/<sha256(url).slice(0, 16)>.git`:
// speeds up cold starts via `--reference-if-able` while keeping every task/run checkout standalone.
// `url` is the address the round fetches over (FetchTransport), not the one the owner typed: the
// mirror holds what that address gave, and its own `origin` is what a later round's `fetch` asks,
// so one repository reached over two transports is two mirrors rather than one fetched the wrong
// way (a `git@github.com:` mirror cannot be refreshed with a token, and one made with a token
// cannot be refreshed with an SSH key).
export const mirrorDirOf = (box: RunBox, url: string): string =>
  join(dirname(box.taskDir), '..', 'repo-mirrors', `${createHash('sha256').update(url).digest('hex').slice(0, 16)}.git`);

function isHealthyMirror(mirrorDir: string): boolean {
  return existsSync(join(mirrorDir, 'HEAD')) && existsSync(join(mirrorDir, 'objects'));
}

const MIRROR_LOCK_STALE_MS = 120_000;

function acquireMirrorLock(lockPath: string): boolean {
  const tryCreate = (): boolean => {
    try {
      writeFileSync(lockPath, `${process.pid}\n${Date.now()}\n`, { flag: 'wx', mode: 0o600 });
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST') return false;
      throw error;
    }
  };
  if (tryCreate()) return true;
  try {
    const st = statSync(lockPath);
    if (Date.now() - st.mtimeMs >= MIRROR_LOCK_STALE_MS) {
      rmSync(lockPath, { force: true });
      return tryCreate();
    }
  } catch {
    // Lock vanished or unreadable; fall back gracefully to direct clone.
  }
  return false;
}

// Best-effort bare mirror creation/update. Returns the mirror path when healthy, or null so the
// caller falls back silently to a direct `git clone` without polluting failure diagnostics.
// Both of its commands reach the network, so both are run with the round's transport: when the
// host holds a GitHub token for it, that is its one-time askpass and no credential helper of the
// machine's (githubCredentialArgs).
function ensureMirror(fetch: FetchTransport, mirrorDir: string, log: string): string | null {
  let locked = false;
  const lockPath = `${mirrorDir}.lock`;
  try {
    mkdirSync(dirname(mirrorDir), { recursive: true });
    locked = acquireMirrorLock(lockPath);
    if (!locked) return null;
    if (!existsSync(mirrorDir)) {
      const tmp = `${mirrorDir}.tmp.${process.pid}`;
      rmSync(tmp, { recursive: true, force: true });
      if (!runGit([...githubCredentialArgs(fetch), 'clone', '--mirror', '--quiet', '--', fetch.url, tmp], null, log, fetch.env)) {
        rmSync(tmp, { recursive: true, force: true });
        return null;
      }
      try {
        renameSyncWithRetry(tmp, mirrorDir);
      } catch {
        rmSync(tmp, { recursive: true, force: true });
        if (!isHealthyMirror(mirrorDir)) return null;
      }
      return isHealthyMirror(mirrorDir) ? mirrorDir : null;
    }
    if (!isHealthyMirror(mirrorDir)) return null;
    if (!runGit([...githubCredentialArgs(fetch), 'fetch', '--quiet', '--prune'], mirrorDir, log, fetch.env)) return null;
    return mirrorDir;
  } catch {
    return null;
  } finally {
    if (locked) {
      try {
        rmSync(lockPath, { force: true });
      } catch {
        // Best-effort lock cleanup; stale lock expiry handles leftovers.
      }
    }
  }
}

function cloneWithMirror(
  box: RunBox,
  fetch: FetchTransport,
  dest: string,
  noCheckout: boolean,
  log: string,
): { ok: true } | { ok: false; said: string } {
  appendSaid(log, `取源传输：${fetchTransportName(fetch)}\n`);
  const baseArgs = noCheckout ? ['clone', '--quiet', '--no-checkout'] : ['clone', '--quiet'];
  // The mirror is a copy of the address as this round reaches it, and is cached under that
  // address: its own `origin` is what a later round's `fetch` asks, so a mirror made over one
  // transport is never refreshed over another one that its login does not answer for.
  const mirror = ensureMirror(fetch, mirrorDirOf(box, fetch.url), log);
  if (mirror !== null) {
    if (runGit([...githubCredentialArgs(fetch), ...baseArgs, '--reference-if-able', mirror, '--dissociate', '--', fetch.url, dest], null, log, fetch.env)) {
      return { ok: true };
    }
    rmSync(dest, { recursive: true, force: true });
  }
  const from = wordsAt(log);
  if (runGit([...githubCredentialArgs(fetch), ...baseArgs, '--', fetch.url, dest], null, log, fetch.env)) {
    return { ok: true };
  }
  rmSync(dest, { recursive: true, force: true });
  return { ok: false, said: gitWords(log, from) };
}

// The Task's kept checkout for one source, cloned on the first round of it. The origin is the
// one the clone made: the source a Task is pinned to does not change under it (§8.11), so
// nothing rewrites it round after round and the machine's own git configuration — push URLs,
// refspecs, remote-tracking refs — is left to whoever works there. A round fetched over the
// host's GitHub token keeps that address as its origin: it names the same repository, carries no
// token, and is what the Worker's own `git push` asks — with the token it was given in its
// environment, or with the machine's own login when the host had none.
function keptRepo(box: RunBox, source: Extract<SnapshotSource, { kind: 'repo' }>, log: string, fetch: FetchTransport, workdirRoot?: string): { dir: string } | string {
  const repo = keptDirOf(box, source, workdirRoot);
  mkdirSync(dirname(repo), { recursive: true });
  if (!existsSync(repo)) {
    const incoming = `${repo}.incoming.${process.pid}`;
    rmSync(incoming, { recursive: true, force: true });
    const cloned = cloneWithMirror(box, fetch, incoming, false, log);
    if (!cloned.ok) {
      return CLONE_FAILED(source.url, fetchTransportName(fetch), cloned.said);
    }
    // A commit needs an identity, and the machine may have none. This clone belongs to the
    // Worker, so one is set here only where there is nothing to inherit — locally, with no
    // credential of the host's anywhere near it.
    if (!runGit(['config', 'user.email'], incoming, log)) runGit(['config', 'user.email', 'tycho@localhost'], incoming, log);
    if (!runGit(['config', 'user.name'], incoming, log)) runGit(['config', 'user.name', 'tycho'], incoming, log);
    // The move is the publication: a directory that is already there is a refusal, not this
    // tree moved inside it.
    try {
      renameSync(incoming, repo);
    } catch {
      rmSync(incoming, { recursive: true, force: true });
      if (!existsSync(repo)) return EXISTING_UNUSABLE(source.url);
    }
  } else if (!existsSync(join(repo, '.git'))) {
    return EXISTING_UNUSABLE(source.url);
  }
  return { dir: repo };
}

// A read-only round's own checkout, at the commit it names or at the cloned HEAD, with no
// origin: nothing of this round is pushed, and it is removed once the round is checked. Every
// read-only repository round gets one of its own — not the Task's kept checkout — so that what
// it finds is what the repository holds and never what an earlier round left behind.
function ownCheckout(box: RunBox, source: Extract<SnapshotSource, { kind: 'repo' }>, log: string, fetch: FetchTransport): { dir: string } | string {
  const own = join(box.runDir, 'repo');
  // Only the watch that took the gate gets here, once: anything there is a leftover.
  rmSync(own, { recursive: true, force: true });
  // The network fetches and nothing else — even the default branch is not checked out there
  // (`--no-checkout`): a `post-checkout` hook of the clone would otherwise run inside the command
  // that carries the host's credential, and inherit it. What is written into the working tree is
  // written afterwards, by a local command with none of that credential in its environment.
  const cloned = cloneWithMirror(box, fetch, own, true, log);
  if (!cloned.ok) {
    return CLONE_FAILED(source.url, fetchTransportName(fetch), cloned.said);
  }
  const checkoutFrom = wordsAt(log);
  const at = source.commit === undefined ? [] : [source.commit];
  if (!runGit(['checkout', '--quiet', '--detach', ...at], own, log)) {
    const said = gitWords(log, checkoutFrom);
    rmSync(own, { recursive: true, force: true });
    return source.commit === undefined ? DETACH_FAILED(said) : CHECKOUT_FAILED(source.commit, said);
  }
  // A read-only round is not given a remote: what it can reach with the machine's own git
  // login is not what its read-only way holds it to, so there is nothing to push to. The
  // branch the clone carried is dropped for the same reason; the clone's own HEAD is the code.
  runGit(['remote', 'remove', 'origin'], own, log);
  runGit(['branch', '-D', branchOf(box)], own, log);
  return { dir: own };
}

function folderDir(path: string, readOnly: boolean): { dir: string } | string {
  let found;
  try {
    found = statSync(path, { throwIfNoEntry: false });
  } catch {
    return FOLDER_MISSING(path);
  }
  if (found === undefined || !found.isDirectory()) return FOLDER_MISSING(path);
  try {
    // A check, not a write: tycho never puts anything in the owner's folder.
    accessSync(path, readOnly ? constants.R_OK : constants.R_OK | constants.W_OK);
  } catch {
    return readOnly ? FOLDER_MISSING(path) : FOLDER_UNWRITABLE(path);
  }
  return { dir: path };
}

// What the watch prepared for this round: the directory the Worker runs in, the checkout a
// read-only round is checked against (null: no code of tycho's), and the folder a read-only
// round reads for information (null: the source is not a folder). A string is why the round
// did not start.
export type PreparedSource =
  | string
  | { cwd: string; check: string | null; folder: string | null };

export type PreparedRunSource =
  | string
  | { cwd: string; check: string | null; folder: string | null; workspace?: AcquiredWorkspace };

export const WORKSPACE_SPEC_FILE = 'workspace.json';
export const TASK_WORKSPACES_DIR = '.workspaces';
export const RUN_WORKSPACE_REF_FILE = 'workspace-ref.json';

const MANAGED_WORKTREES_DIR = 'repo-worktrees';
const CLONE_LOCK_STALE_MS = GIT_TIMEOUT_MS + 60_000;
const CLONE_LOCK_POLL_MS = 25;
const GIT_REDIRECT_VARS = new Set([
  'GIT_DIR',
  'GIT_WORK_TREE',
  'GIT_INDEX_FILE',
  'GIT_COMMON_DIR',
  'GIT_NAMESPACE',
  'GIT_PREFIX',
  'GIT_OBJECT_DIRECTORY',
  'GIT_ALTERNATE_OBJECT_DIRECTORIES',
]);

const WORKSPACE_BROKEN = (why: string): string => `这一轮的工作区绑定读不出来（snapshot/${WORKSPACE_SPEC_FILE}：${why}）：这一轮没有开工`;

export interface ManagedRepoWorkspaceSpec {
  mode: 'thread_worktree';
  thread_id: string;
  binding_key: string;
  key: string;
  auth_domain: string;
  generation: number;
}

export interface TaskWorkspaceRecord {
  version: 1;
  run_id?: string;
  auth_domain?: string;
  task_id: string;
  binding_key: string;
  key: string;
  repo_root: string;
  worktrees_root: string;
  dir: string;
  branch: string;
  generation: number;
  recorded_at: string;
}

export interface RunWorkspaceRef {
  lease_id?: string;
  dir: string;
  repo_root: string;
  worktrees_root: string;
  key: string;
  branch: string;
  generation: number;
}

export function managedWorktreesBases(dataDir: string, workdirRoot?: string): string[] {
  const bases = [resolve(join(dataDir, MANAGED_WORKTREES_DIR))];
  const extraRoot = workdirRoot?.trim() || process.env[WORKDIR_ROOT_ENV]?.trim();
  if (extraRoot) {
    const extraBase = resolve(join(extraRoot, MANAGED_WORKTREES_DIR));
    if (!bases.some((each) => (process.platform === 'win32' ? each.toLowerCase() === extraBase.toLowerCase() : each === extraBase))) {
      bases.push(extraBase);
    }
  }
  return bases;
}

// One managed non-bare clone per (authorization domain, fetch transport, canonical URL):
// threads within the same authorization domain share objects and cut isolated linked worktrees;
// distinct projects, origins or transports never share one clone.
export function managedRepoRootOf(
  box: RunBox,
  authDomain: string,
  fetch: Pick<FetchTransport, 'url' | 'env'>,
  workdirRoot?: string,
): string {
  const root = workdirRoot?.trim() || process.env[WORKDIR_ROOT_ENV]?.trim();
  const base = root ? join(root, MANAGED_WORKTREES_DIR) : join(box.dataDir, MANAGED_WORKTREES_DIR);
  const domainHash = createHash('sha256')
    .update(`${authDomain}\u0000${fetchTransportName(fetch)}\u0000${fetch.url}`)
    .digest('hex')
    .slice(0, 24);
  return join(base, domainHash);
}

function readWorkspaceSpec(box: RunBox): ManagedRepoWorkspaceSpec | null | string {
  let text: string;
  try {
    text = readFileSync(join(box.runDir, 'snapshot', WORKSPACE_SPEC_FILE), 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    return WORKSPACE_BROKEN((error as Error).message);
  }
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch (error) {
    return WORKSPACE_BROKEN((error as Error).message);
  }
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return WORKSPACE_BROKEN('不是对象');
  const held = value as {
    mode?: unknown;
    thread_id?: unknown;
    binding_key?: unknown;
    key?: unknown;
    auth_domain?: unknown;
    generation?: unknown;
  };
  if (held.mode !== 'thread_worktree') return null;
  if (typeof held.thread_id !== 'string' || held.thread_id.trim() === '') return WORKSPACE_BROKEN('缺少 thread_id');
  if (typeof held.binding_key !== 'string' || held.binding_key.trim() === '') return WORKSPACE_BROKEN('缺少 binding_key');
  if (typeof held.auth_domain !== 'string' || held.auth_domain.trim() === '') return WORKSPACE_BROKEN('缺少 auth_domain');
  if (typeof held.generation !== 'number' || !Number.isSafeInteger(held.generation) || held.generation < 0) {
    return WORKSPACE_BROKEN('generation 必须是不小于 0 的整数');
  }
  let key: string;
  try {
    key = safeWorkspaceKey(held.key);
  } catch (error) {
    return (error as Error).message;
  }
  return {
    mode: 'thread_worktree',
    thread_id: held.thread_id,
    binding_key: held.binding_key,
    key,
    auth_domain: held.auth_domain,
    generation: held.generation,
  };
}

function writeJsonAtomic(path: string, value: unknown): void {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
  renameSync(tmp, path);
}

function recordTaskWorkspace(box: RunBox, spec: ManagedRepoWorkspaceSpec, acquired: AcquiredWorkspace): void {
  const record: TaskWorkspaceRecord = {
    version: 1,
    task_id: box.taskId,
    binding_key: spec.binding_key,
    run_id: box.runId,
    auth_domain: spec.auth_domain,
    key: acquired.key,
    repo_root: acquired.repoRoot,
    worktrees_root: acquired.worktreesRoot,
    dir: acquired.dir,
    branch: acquired.branch,
    generation: spec.generation,
    recorded_at: new Date().toISOString(),
  };
  writeJsonAtomic(join(box.taskDir, TASK_WORKSPACES_DIR, `${acquired.key}.json`), record);
}

function recordRunWorkspaceRef(box: RunBox, acquired: AcquiredWorkspace, generation: number): void {
  const ref: RunWorkspaceRef = {
    lease_id: acquired.leaseId,
    dir: acquired.dir,
    repo_root: acquired.repoRoot,
    worktrees_root: acquired.worktreesRoot,
    key: acquired.key,
    branch: acquired.branch,
    generation,
  };
  writeJsonAtomic(join(box.procDir, RUN_WORKSPACE_REF_FILE), ref);
}

export function readRunWorkspaceRef(box: RunBox): RunWorkspaceRef | null {
  try {
    const parsed = JSON.parse(readFileSync(join(box.procDir, RUN_WORKSPACE_REF_FILE), 'utf8')) as Partial<RunWorkspaceRef> | null;
    if (
      parsed && typeof parsed === 'object'
      && typeof parsed.dir === 'string' && parsed.dir !== ''
      && typeof parsed.repo_root === 'string' && parsed.repo_root !== ''
      && typeof parsed.worktrees_root === 'string' && parsed.worktrees_root !== ''
      && typeof parsed.key === 'string' && parsed.key !== ''
      && typeof parsed.branch === 'string' && parsed.branch !== ''
      && typeof parsed.generation === 'number' && Number.isSafeInteger(parsed.generation) && parsed.generation >= 0
    ) {
      return parsed as RunWorkspaceRef;
    }
  } catch {
    // Absent or unreadable: caller falls back to legacy checkout resolution.
  }
  return null;
}

export function listTaskWorkspaceRecordFiles(taskDir: string): string[] {
  const dir = join(taskDir, TASK_WORKSPACES_DIR);
  try {
    return readdirSync(dir)
      .filter((name) => name.endsWith('.json') && !name.startsWith('.'))
      .map((name) => join(dir, name));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
}

export function parseTaskWorkspaceRecord(rawText: string, expectedTaskId: string): TaskWorkspaceRecord {
  const value: unknown = JSON.parse(rawText);
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('工作区登记不是 JSON 对象');
  }
  const held = value as Partial<TaskWorkspaceRecord>;
  if (held.task_id !== expectedTaskId) {
    throw new Error(`工作区登记归属任务不符（期望 ${expectedTaskId}，实际 ${String(held.task_id)}）`);
  }
  const key = safeWorkspaceKey(held.key);
  if (
    typeof held.binding_key !== 'string' || held.binding_key === ''
    || typeof held.repo_root !== 'string' || held.repo_root === ''
    || typeof held.worktrees_root !== 'string' || held.worktrees_root === ''
    || typeof held.dir !== 'string' || held.dir === ''
    || typeof held.branch !== 'string' || held.branch === ''
    || typeof held.generation !== 'number' || !Number.isSafeInteger(held.generation) || held.generation < 0
  ) {
    throw new Error('工作区登记缺少必填字段');
  }
  return {
    version: 1,
    task_id: held.task_id,
    binding_key: held.binding_key,
    key,
    repo_root: held.repo_root,
    worktrees_root: held.worktrees_root,
    dir: held.dir,
    branch: held.branch,
    generation: held.generation,
    recorded_at: typeof held.recorded_at === 'string' ? held.recorded_at : '',
  };
}

function cleanLocalGitEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [name, value] of Object.entries(process.env)) {
    if (GIT_REDIRECT_VARS.has(name.toUpperCase())) continue;
    env[name] = value;
  }
  env.GIT_TERMINAL_PROMPT = '0';
  return env;
}

function gitLocalStdout(dir: string, args: readonly string[]): string | null {
  try {
    const answer = spawnSync('git', ['-C', dir, ...args], {
      encoding: 'utf8',
      maxBuffer: GIT_SAID_MAX,
      timeout: GIT_TIMEOUT_MS,
      killSignal: 'SIGKILL',
      windowsHide: true,
      env: cleanLocalGitEnv(),
    });
    return answer.status === 0 ? (answer.stdout ?? '').trim() : null;
  } catch {
    return null;
  }
}

interface CloneLockRecord {
  token: string;
  pid: number;
  at: number;
}

function parseCloneLock(text: string): CloneLockRecord | null {
  try {
    const value = JSON.parse(text) as Partial<CloneLockRecord> | null;
    if (value && typeof value.token === 'string' && typeof value.pid === 'number' && typeof value.at === 'number') {
      return { token: value.token, pid: value.pid, at: value.at };
    }
  } catch {
    // Malformed lock file.
  }
  return null;
}

async function withCloneLock<T>(lockPath: string, work: () => Promise<T>): Promise<T> {
  mkdirSync(dirname(lockPath), { recursive: true });
  const token = `${process.pid}:${Date.now()}:${randomUUID()}`;
  const deadline = Date.now() + GIT_TIMEOUT_MS;
  for (;;) {
    let created = false;
    try {
      writeFileSync(lockPath, `${JSON.stringify({ token, pid: process.pid, at: Date.now() })}\n`, { flag: 'wx', mode: 0o600 });
      created = true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    }
    if (created) {
      try {
        const readBack = parseCloneLock(readFileSync(lockPath, 'utf8'));
        if (readBack?.token === token) break;
      } catch {
        // Retry if lock vanished.
      }
      await sleep(CLONE_LOCK_POLL_MS);
      continue;
    }
    let raw: string | null = null;
    try {
      raw = readFileSync(lockPath, 'utf8');
    } catch {
      raw = null;
    }
    const held = raw === null ? null : parseCloneLock(raw);
    const stale = held === null
      || Date.now() - held.at >= CLONE_LOCK_STALE_MS
      || (Number.isSafeInteger(held.pid) && held.pid > 0 && !isAlive(held.pid));
    if (stale) {
      try {
        if (raw === null || readFileSync(lockPath, 'utf8') === raw) unlinkSync(lockPath);
      } catch {
        // Another contender already removed or replaced it.
      }
      continue;
    }
    if (Date.now() >= deadline) {
      throw new Error(`等待受管仓库克隆锁超时（持有者 pid ${held.pid}）：这一轮没有开工`);
    }
    await sleep(CLONE_LOCK_POLL_MS);
  }
  try {
    return await work();
  } finally {
    try {
      const held = parseCloneLock(readFileSync(lockPath, 'utf8'));
      if (held?.token === token) unlinkSync(lockPath);
    } catch {
      // Best-effort lock cleanup.
    }
  }
}

async function ensureManagedClone(
  box: RunBox,
  repoRoot: string,
  key: string,
  fetch: FetchTransport,
  sourceUrl: string,
  log: string,
): Promise<{ repoRoot: string; baseCommit?: string } | string> {
  return withCloneLock(`${repoRoot}.clone.lock`, async () => {
    if (!existsSync(repoRoot)) {
      const incoming = `${repoRoot}.incoming.${process.pid}.${Date.now()}`;
      rmSync(incoming, { recursive: true, force: true });
      const cloned = cloneWithMirror(box, fetch, incoming, false, log);
      if (!cloned.ok) {
        return CLONE_FAILED(sourceUrl, fetchTransportName(fetch), cloned.said);
      }
      if (!runGit(['config', 'user.email'], incoming, log)) runGit(['config', 'user.email', 'tycho@localhost'], incoming, log);
      if (!runGit(['config', 'user.name'], incoming, log)) runGit(['config', 'user.name', 'tycho'], incoming, log);
      try {
        await renameWithRetry(incoming, repoRoot);
      } catch {
        rmSync(incoming, { recursive: true, force: true });
        if (!existsSync(join(repoRoot, '.git'))) return EXISTING_UNUSABLE(sourceUrl);
      }
      return { repoRoot };
    }
    if (!existsSync(join(repoRoot, '.git'))) {
      return EXISTING_UNUSABLE(sourceUrl);
    }
    // Check whether this workspace key already exists in the managed clone (worktree, metadata, or branch).
    // Existing keys keep their recorded base/commits without re-fetching upstream; only brand-new
    // keys refresh `origin` best-effort so a new thread starts from the latest upstream commit.
    const worktreeRoot = join(repoRoot, '.git', 'tycho-worktrees');
    const keyAlreadyKnown = existsSync(join(worktreeRoot, key))
      || existsSync(join(worktreeRoot, '.meta', `${key}.json`))
      || gitLocalStdout(repoRoot, ['show-ref', '--verify', '--quiet', `refs/heads/tycho/thread/${key}`]) !== null;
    if (keyAlreadyKnown) {
      return { repoRoot };
    }
    let baseCommit: string | undefined;
    if (runGit([...githubCredentialArgs(fetch), 'fetch', '--quiet', 'origin'], repoRoot, log, fetch.env)) {
      const originHead = gitLocalStdout(repoRoot, ['rev-parse', '--verify', '--quiet', 'refs/remotes/origin/HEAD^{commit}']);
      if (originHead) {
        baseCommit = originHead;
      } else {
        const defaultBranch = gitLocalStdout(repoRoot, ['symbolic-ref', '--short', '-q', 'HEAD']);
        if (defaultBranch) {
          const remoteTip = gitLocalStdout(repoRoot, ['rev-parse', '--verify', '--quiet', `refs/remotes/origin/${defaultBranch}^{commit}`]);
          if (remoteTip) baseCommit = remoteTip;
        }
      }
    }
    return { repoRoot, ...(baseCommit === undefined ? {} : { baseCommit }) };
  });
}

// `githubEnv` is the host's one-time GitHub askpass environment for this round, when it has one
// (node/watch.ts made it from the token the host delivered). It reaches the fetch and nothing
// else here: this function is what a read-only round's code is prepared with, and the watch
// destroys it once this returns.
export function prepareSource(box: RunBox, readOnly: boolean, githubEnv?: Record<string, string>, workdirRoot?: string): PreparedSource {
  const source = readSource(box);
  if (typeof source === 'string') return source;
  const log = join(box.runDir, 'repo.log');
  if (source === null) {
    const cwd = taskWorkDir(box, workdirRoot);
    mkdirSync(cwd, { recursive: true });
    return { cwd, check: null, folder: null };
  }
  if (source.kind === 'folder') {
    const folder = folderDir(source.path, readOnly);
    return typeof folder === 'string' ? folder : { cwd: folder.dir, check: null, folder: folder.dir };
  }
  const fetch = fetchTransportOf(source.url, githubEnv);
  const repo = readOnly ? ownCheckout(box, source, log, fetch) : keptRepo(box, source, log, fetch, workdirRoot);
  if (typeof repo === 'string') return repo;
  return { cwd: repo.dir, check: readOnly ? repo.dir : null, folder: null };
}

// Async source preparation used by `node/watch.ts`. Switches ONLY new writable Git repository
// bindings (carrying `snapshot/workspace.json` with `mode: 'thread_worktree'` and having no
// pre-existing legacy checkout under `tasks/<task>/<binding_key>`) to `node/thread-worktree.ts`.
// Legacy dirty checkouts, review/read-only rounds, folder sources, no-source rounds, and legacy
// snapshots without `workspace.json` strictly keep their original paths.
export async function prepareRunSource(
  box: RunBox,
  readOnly: boolean,
  githubEnv?: Record<string, string>,
  workdirRoot?: string,
  lease?: { pid?: number; ttlMs?: number },
): Promise<PreparedRunSource> {
  const source = readSource(box);
  if (typeof source === 'string') return source;
  const log = join(box.runDir, 'repo.log');
  if (source === null) {
    const cwd = taskWorkDir(box, workdirRoot);
    mkdirSync(cwd, { recursive: true });
    return { cwd, check: null, folder: null };
  }
  if (source.kind === 'folder') {
    const folder = folderDir(source.path, readOnly);
    return typeof folder === 'string' ? folder : { cwd: folder.dir, check: null, folder: folder.dir };
  }
  const fetch = fetchTransportOf(source.url, githubEnv);
  if (readOnly) {
    const repo = ownCheckout(box, source, log, fetch);
    return typeof repo === 'string' ? repo : { cwd: repo.dir, check: repo.dir, folder: null };
  }
  // Strict legacy protection: an existing checkout at `tasks/<task>/<binding_key>` (including
  // uncommitted or untracked work) always stays in place and is never migrated or touched.
  const legacyDir = keptDirOf(box, source, workdirRoot);
  if (existsSync(legacyDir)) {
    const repo = keptRepo(box, source, log, fetch, workdirRoot);
    return typeof repo === 'string' ? repo : { cwd: repo.dir, check: null, folder: null };
  }
  const spec = readWorkspaceSpec(box);
  if (typeof spec === 'string') return spec;
  if (spec === null) {
    const repo = keptRepo(box, source, log, fetch, workdirRoot);
    return typeof repo === 'string' ? repo : { cwd: repo.dir, check: null, folder: null };
  }
  if (spec.binding_key !== source.binding_key) {
    return WORKSPACE_BROKEN(`工作区绑定键 ${spec.binding_key} 与来源绑定键 ${source.binding_key} 不一致`);
  }
  const repoRoot = managedRepoRootOf(box, spec.auth_domain, fetch, workdirRoot);
  const managed = { box, spec, url: source.url, fetchUrl: fetch.url };
  try {
    checkManagedBinding(managed, repoRoot);
  } catch (error) {
    return (error as Error).message;
  }
  const ensured = await ensureManagedClone(box, repoRoot, spec.key, fetch, source.url, log);
  if (typeof ensured === 'string') return ensured;
  let acquired: AcquiredWorkspace;
  try {
    acquired = await acquireWorkspace(
      {
        repoRoot: ensured.repoRoot,
        managed,
        key: spec.key,
        generation: spec.generation,
        ...(ensured.baseCommit === undefined ? {} : { baseCommit: ensured.baseCommit }),
      },
      {
        owner: `${box.taskId}/${box.runId}`,
        pid: lease?.pid ?? process.pid,
        ...(lease?.ttlMs === undefined ? {} : { ttlMs: lease.ttlMs }),
      },
    );
  } catch (error) {
    return (error as Error).message;
  }
  try {
    recordTaskWorkspace(box, spec, acquired);
    recordRunWorkspaceRef(box, acquired, spec.generation);
  } catch (error) {
    await releaseWorkspace(acquired, { mode: 'keep' }).catch(() => {});
    return `记录受管工作区指针失败：${(error as Error).message}：这一轮没有开工`;
  }
  return { cwd: acquired.dir, check: null, folder: null, workspace: acquired };
}

// Why this round did not start (its code could not be prepared, or its Worker could not be
// run), in the round's own words for it: appended.
export function noteNotStarted(box: RunBox, reason: string): void {
  try {
    mkdirSync(box.runDir, { recursive: true });
    writeFileSync(join(box.runDir, 'stderr.log'), `${reason}\n`, { flag: 'a' });
  } catch {
    // A round that cannot write its words is still a round that did not start.
  }
}
