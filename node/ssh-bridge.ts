import { reviewRound } from './run-workspace.ts';
// Node-side deterministic SSH bridge backend (docs/design/node-pools.md §4.3).
//
// Runs on a jumpbox or developer workstation that can reach both the Tycho Host (outbound
// HTTPS) and a remote compute machine (outbound SSH). Zero LLM tokens, zero SSH keys on the
// Tycho Host, zero vendor/cluster coupling: every remote operation is a deterministic POSIX
// shell script sent over SSH stdin (`bash -s`), reusing 100% of `node/client.ts`'s poll loop,
// token auth, output capture, and pool enrollment.
import { spawn } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { InputError } from '../service/errors.ts';
import { artifactSubpathIsUsable } from '../service/releases.ts';
import type {
  NodeArtifact, NodeExecutorReport, NodeFileHash, NodeRange, NodeSourceHead, NodeStartResult, NodeState, NodeStopResult,
} from '../shared/node-protocol.ts';
import {
  ARTIFACTS_PLACEHOLDER, ARTIFACTS_TOML_PLACEHOLDER, HOST_URL_ENV, JOIN_MATERIALS_ENV,
  MATERIALS_PLACEHOLDER, NODE_ARTIFACT_MAX_DEPTH, NODE_ARTIFACT_MAX_ENTRIES, NODE_CHUNK_BYTES, tomlString, wayProblem,
} from '../shared/node-protocol.ts';
import type { SnapshotSource } from '../shared/sources.ts';
import type { NodeBridgeBackend, NodeBridgeStartContext } from './client.ts';
import { probeExecutors, shippedQuestions } from './executors.ts';
import type { CommandAnswer, CommandRun } from './executors.ts';
import { runOutputPath, taskDirRelative } from './runbox.ts';
import type { RunBox } from './runbox.ts';
import { fetchTransportOf, fetchTransportName, githubCredentialArgs, redactedGitSaid, shownGitWords, type FetchTransport } from './source.ts';
import { GITHUB_ASKPASS_SCRIPT } from '../shared/github-askpass.ts';

const DEFAULT_SSH_TIMEOUT_MS = 60_000;
const GIT_PREP_TIMEOUT_MS = 180_000;
const TAIL_INTERVAL_MS = 1_000;
const STOP_WAIT_MS = 8_000;
const DEFAULT_REMOTE_DIR = '~/.tycho-bridge';

export interface ParsedSshTarget {
  destination: string;
  port?: number;
  display: string;
}

/**
 * Parse `[ssh://][user@]host[:port]` or `[user@][ipv6]:port` safely, rejecting option-injection
 * (leading `-`), whitespace, and control characters.
 */
export function parseSshTarget(raw: string): ParsedSshTarget {
  const trimmed = raw.trim();
  if (!trimmed || /[\s\r\n\0]/.test(trimmed)) {
    throw new InputError(`SSH 目标格式不对：${JSON.stringify(raw)}`);
  }
  let body = trimmed;
  if (body.startsWith('ssh://')) body = body.slice('ssh://'.length);
  if (!body || body.startsWith('-')) {
    throw new InputError(`SSH 目标不能以 '-' 开头：${trimmed}`);
  }
  // Extract optional user@ prefix
  let user = '';
  const at = body.lastIndexOf('@');
  if (at !== -1) {
    user = body.slice(0, at);
    body = body.slice(at + 1);
    if (!user || user.startsWith('-') || /[^a-zA-Z0-9._-]/.test(user)) {
      throw new InputError(`SSH 用户名不合法：${user}`);
    }
  }
  let host = body;
  let port: number | undefined;
  const bracketed = /^\[([^\]]+)\](?::(\d+))?$/.exec(body);
  if (bracketed) {
    host = bracketed[1]!;
    if (bracketed[2] !== undefined) port = Number(bracketed[2]);
  } else {
    const colon = body.lastIndexOf(':');
    if (colon !== -1 && body.indexOf(':') === colon) {
      const maybePort = body.slice(colon + 1);
      if (!/^\d+$/.test(maybePort)) throw new InputError(`SSH 端口不合法：${maybePort}`);
      host = body.slice(0, colon);
      port = Number(maybePort);
    }
  }
  if (!host || host.startsWith('-') || /[^a-zA-Z0-9._:-]/.test(host)) {
    throw new InputError(`SSH 主机名不合法：${host}`);
  }
  if (port !== undefined && (!Number.isInteger(port) || port < 1 || port > 65_535)) {
    throw new InputError(`SSH 端口范围应为 1-65535：${port}`);
  }
  const destination = user ? `${user}@${host}` : host;
  const display = port === undefined ? destination : `${destination}:${port}`;
  return { destination, ...(port === undefined ? {} : { port }), display };
}

/** POSIX single-quote escaping: safe for arbitrary UTF-8 strings (rejecting NUL bytes). */
export function shQuote(value: string): string {
  if (value.includes('\0')) throw new Error('参数包含非法 NUL 字节');
  return `'${value.replaceAll("'", `'\\''`)}'`;
}

export interface SshExecResult {
  code: number | null;
  stdout: Buffer;
  stderr: Buffer;
}

export interface SshTransport {
  exec(script: string, options?: { timeoutMs?: number; signal?: AbortSignal }): Promise<SshExecResult>;
}

export interface OpenSshTransportOptions {
  target: ParsedSshTarget;
  sshKey?: string;
  sshBin?: string;
}

/** Deterministic OpenSSH transport passing every bash payload strictly over stdin. */
export function createOpenSshTransport(options: OpenSshTransportOptions): SshTransport {
  const sshBin = options.sshBin ?? 'ssh';
  const baseArgs = [
    '-o', 'BatchMode=yes',
    '-o', 'ConnectTimeout=20',
    '-o', 'ServerAliveInterval=30',
    '-o', 'ServerAliveCountMax=3',
    '-o', 'StrictHostKeyChecking=accept-new',
    ...(options.target.port === undefined ? [] : ['-p', String(options.target.port)]),
    ...(options.sshKey === undefined ? [] : ['-i', options.sshKey]),
    '--',
    options.target.destination,
    'bash', '-s',
  ];

  return {
    exec(script: string, opts = {}): Promise<SshExecResult> {
      const timeoutMs = opts.timeoutMs ?? DEFAULT_SSH_TIMEOUT_MS;
      return new Promise<SshExecResult>((resolve, reject) => {
        if (opts.signal?.aborted) {
          reject(new Error('SSH 命令已取消'));
          return;
        }
        const child = spawn(sshBin, baseArgs, {
          stdio: ['pipe', 'pipe', 'pipe'],
          windowsHide: true,
        });
        const stdoutChunks: Buffer[] = [];
        const stderrChunks: Buffer[] = [];
        let settled = false;
        const finish = (err: Error | null, res?: SshExecResult): void => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          opts.signal?.removeEventListener('abort', onAbort);
          if (err) reject(err);
          else resolve(res!);
        };
        const onAbort = (): void => {
          child.kill('SIGTERM');
          finish(new Error('SSH 命令已取消'));
        };
        const timer = setTimeout(() => {
          child.kill('SIGTERM');
          setTimeout(() => child.kill('SIGKILL'), 1_500).unref?.();
          finish(new Error(`SSH 执行超过 ${timeoutMs} 毫秒`));
        }, timeoutMs);
        timer.unref?.();
        opts.signal?.addEventListener('abort', onAbort, { once: true });

        child.stdout?.on('data', (chunk: Buffer) => stdoutChunks.push(chunk));
        child.stderr?.on('data', (chunk: Buffer) => stderrChunks.push(chunk));
        child.once('error', (error) => finish(new Error(`启动 ssh 失败：${error.message}`)));
        child.once('close', (code) => {
          finish(null, {
            code,
            stdout: Buffer.concat(stdoutChunks),
            stderr: Buffer.concat(stderrChunks),
          });
        });
        child.stdin?.on('error', () => { /* ignore EPIPE if remote closed early */ });
        child.stdin?.end(script.replace(/\r\n/g, '\n'), 'utf8');
      });
    },
  };
}

export interface SshBridgeOptions {
  target: ParsedSshTarget;
  sshKey?: string;
  remoteDir?: string;
  transport?: SshTransport;
  log?: (line: string) => void;
  tailIntervalMs?: number;
}

function readLocalSnapshotJson<T>(box: RunBox, file: string): T | null {
  const full = join(box.runDir, 'snapshot', file);
  if (!existsSync(full)) return null;
  try {
    return JSON.parse(readFileSync(full, 'utf8')) as T;
  } catch {
    return null;
  }
}

// The one-time helper a bridged round's git answers with on the remote machine: the same script a
// round that fetches here writes (shared/github-askpass.ts) — it answers for https on github.com
// alone, and holds no secret. Two paths, and neither outlives the process that needed it:
//
//   - the fetch's, written by the launch script and removed by its own EXIT trap, whatever happened;
//   - a round that may push gets one more, written by the Worker's own runner (a `git push` to the
//     fetched HTTPS origin needs something to answer with) and removed by that runner's trap.
//
// They are separate names because the launch script outlives the runner's start: one path would
// let the launch script's trap delete the helper the Worker was just given.
const FETCH_ASKPASS = '.git-fetch-askpass.sh';
const WORKER_ASKPASS = 'git-askpass.sh';

// git's own debug switches: with one of these in the environment, a fetch over the host's token
// would echo the request's headers — the credential among them — into whatever git says, which on
// the remote is the round's own log. They are taken out of the environment the bridged fetch runs
// in, and git is told to redact what it is left to say (node/source.ts does the same for a round
// that fetches here).
const GIT_DEBUG_UNSET = [
  'GIT_TRACE', 'GIT_TRACE_PACKET', 'GIT_TRACE_CURL', 'GIT_TRACE2', 'GIT_TRACE2_EVENT',
  'GIT_TRACE2_PERF', 'GIT_TRACE2_BRIEF', 'GIT_TRACE2_CONFIG_PARAMS', 'GIT_TRACE2_DST_DEBUG',
  'GIT_CURL_VERBOSE',
];

// Collects what one remote git command said into a shell variable, hands it to a function that
// writes it filtered, and gives back its exit code: the remote's own "in-memory buffer, redacted
// before it lands" (node/source.ts does the same here). git never writes to a file of the round
// directly, so an echo of the credential cannot be left on that machine's disk.
const SAY_FUNCTION = [
  '# What git said, with the credential taken out and an authorisation header dropped, appended to',
  '# the round\'s log: nothing of it is written to this machine unfiltered.',
  'git_words() {',
  '  __t="${1-}"; __k="${TYCHO_GITHUB_TOKEN-}"',
  '  if [ -n "$__k" ]; then __t="${__t//$__k/[已隐去的凭据]}"; fi',
  '  printf \'%s\\n\' "$__t" | grep -v -i \'authorization:\' || true',
  '}',
  'say() { git_words "$1" >> "$R/repo.log"; }',
].join('\n');

// What one repository round leaves behind on the remote machine about where its code stood
// (node/source-head.ts writes the same record for a round that runs on this machine): the HEAD it
// began from, the one it ended on, the branch, and — for a round that could push — the remote head
// of that branch, using the same transport as the clone. A reason a read failed travels base64.
function remoteHeadFacts(runDir: string, fetch: FetchTransport, mayPush: boolean, workerEnv: Record<string, string>): string[] {
  const lines = [
    '# Where this round\'s code stood, as this machine read it: the same record node/source-head.ts',
    '# writes for a round that runs here, in lines rather than JSON so that a shell can write it.',
    'if [ -d "$__cwd/.git" ]; then',
    '  __head=$(git -C "$__cwd" rev-parse --verify --quiet HEAD 2>/dev/null || printf \'\')',
    '  __branch=$(git -C "$__cwd" symbolic-ref --quiet HEAD 2>/dev/null || printf \'\')',
    '  __branch=${__branch#refs/heads/}',
    '  case "$__branch" in refs/*) __branch="" ;; esac',
    '  __remote=""',
    '  __problem=""',
  ];
  if (mayPush) {
    // The managed transport keeps the runner's askpass until its EXIT trap removes it.
    const git = ['git', ...githubCredentialArgs(fetch)].join(' ');
    const workerGitKeys = fetch.env === undefined
      ? Object.keys(workerEnv).filter((key) => /^git_(askpass$|config|ssh)/i.test(key) && validateEnvKey(key))
      : [];
    const scrubGit = fetch.env === undefined ? 'git_trace*|git_curl_verbose' : 'git_trace*|git_curl_verbose|git_ssh*|git_config*';
    lines.push(
      '  case "$__branch" in',
      '    "") __problem=$(printf \'%s\' \'工作目录不在任何一条分支上（HEAD 是分离的），问不了远端分支头\' | base64 | tr -d "\\r\\n") ;;',
      '    *)',
      // A sub-environment of its own: by this point the Worker's environment has been exported into
      // this script, and its git switches are not this program's transport.
      '      __said=$(',
      '        for __name in $(compgen -e); do',
      '          case "${__name,,}" in',
      `            ${scrubGit}) unset "$__name" ;;`,
      '          esac',
      '        done',
      ...(workerGitKeys.length === 0 ? [] : [`        unset ${workerGitKeys.join(' ')}`]),
      '        export GIT_TRACE_REDACT=1',
      `        ${git} -C "$__cwd" ls-remote -- ${shQuote(fetch.url)} "refs/heads/$__branch" 2>&1`,
      '      )',
      '      case "$?" in 0) ;; *) __problem=$(printf \'%s\' \'没能问远端：机器上可能没有这个仓库的访问权限\' | base64 | tr -d "\\r\\n") ;; esac',
      '      if [ -z "$__problem" ]; then',
      '        __remote=$(printf \'%s\\n\' "$__said" | awk -F\'\\t\' -v b="refs/heads/$__branch" \'$2==b {print $1}\' | head -n 1)',
      '        case "$__remote" in',
      '          \'\') __problem=$(printf \'远端对 `%s` 的回答里没有这一条\' "$__branch" | base64 | tr -d "\\r\\n") ;;',
      '        esac',
      '      fi',
      '      ;;',
      '  esac',
    );
  }
  lines.push(
    `  printf 'kind\\trepo\\nstart\\t%s\\nhead\\t%s\\nbranch\\t%s\\nremote_head\\t%s\\nproblem\\t%s\\n' "$__start" "$__head" "$__branch" "$__remote" "$__problem" > ${shQuote(`${runDir}/source-head`)}`,
    'fi',
  );
  return lines;
}

// What the remote record says, in the shape the rest of the program reads (NodeSourceHead): the
// commits and the branch are checked here, and the reason comes back from base64. Null when the
// record is not one: a machine that said nothing about the code is reported as one that said
// nothing, never as a round without code.
export function readRemoteSourceHead(text: string): NodeSourceHead | null {
  const fields = new Map<string, string>();
  for (const line of text.split('\n')) {
    const at = line.indexOf('\t');
    if (at > 0) fields.set(line.slice(0, at), line.slice(at + 1));
  }
  const kind = fields.get('kind');
  if (kind !== 'repo' && kind !== 'folder') return null;
  const commit = (value: string | undefined): string | null => (value !== undefined && /^[0-9a-f]{40}([0-9a-f]{24})?$/.test(value) ? value : null);
  const branch = fields.get('branch') ?? '';
  const remote = fields.get('remote_head') ?? '';
  let problem = '';
  try {
    problem = Buffer.from(fields.get('problem') ?? '', 'base64').toString('utf8').trim();
  } catch {
    problem = '';
  }
  return {
    kind,
    head: commit(fields.get('head')),
    start: commit(fields.get('start')),
    ...(branch === '' ? {} : { branch }),
    ...(remote === '' ? {} : { remote_head: commit(remote) }),
    ...(problem === '' ? {} : { problem: problem.slice(0, 300) }),
  };
}

function substitutePlaces(argv: readonly string[], dirs: { materials: string; artifacts: string }): string[] {
  return argv.map((arg) => arg
    .replaceAll(MATERIALS_PLACEHOLDER, () => dirs.materials)
    .replaceAll(ARTIFACTS_TOML_PLACEHOLDER, () => tomlString(dirs.artifacts))
    .replaceAll(ARTIFACTS_PLACEHOLDER, () => dirs.artifacts));
}

function validateSafeRelative(relative: string): string {
  const clean = relative.replace(/^\.tycho\//, '').replace(/\\/g, '/').replace(/^\/+/, '');
  if (!clean || clean.split('/').includes('..') || /[\0\r\n]/.test(clean)) {
    throw new Error(`路径不能用：${relative}`);
  }
  return clean;
}

function validateEnvKey(key: string): boolean {
  return /^[A-Za-z_][A-Za-z0-9_]*$/.test(key);
}

// The configured root may itself be a link. Every component below it belongs to this machine's data tree.
function remoteLinkGuard(root: string): string {
  return [
    'check_path() {',
    '  local p="$1"',
    `  while [ "$p" != ${shQuote(root)} ]; do`,
    '    if [ -L "$p" ]; then echo "路径包含链接，不能读取这一轮的文件" >&2; return 1; fi',
    '    p=${p%/*}',
    '  done',
    '}',
  ].join('\n');
}

interface ActiveTailer {
  drainAndFinish(exitCode: number | null, problem?: string): Promise<void>;
  stop(): void;
  done: Promise<void>;
}

/**
 * Create a `NodeBridgeBackend` backed by deterministic SSH commands.
 * Reuses `node/client.ts` for long-poll, pool auth, and local bounded output capture.
 */
export function createSshBridgeBackend(options: SshBridgeOptions): NodeBridgeBackend {
  const transport = options.transport ?? createOpenSshTransport({
    target: options.target,
    ...(options.sshKey === undefined ? {} : { sshKey: options.sshKey }),
  });
  const log = options.log ?? (() => {});
  const configuredRemoteDir = (options.remoteDir ?? DEFAULT_REMOTE_DIR).trim();
  if (!configuredRemoteDir || /[\r\n\0]/.test(configuredRemoteDir)) {
    throw new InputError(`远端工作目录不合法：${JSON.stringify(configuredRemoteDir)}`);
  }
  const tailIntervalMs = options.tailIntervalMs ?? TAIL_INTERVAL_MS;

  let resolvedRootPromise: Promise<string> | null = null;
  async function remoteRoot(): Promise<string> {
    if (resolvedRootPromise) return resolvedRootPromise;
    resolvedRootPromise = (async () => {
      if (configuredRemoteDir === '~' || configuredRemoteDir.startsWith('~/')) {
        const res = await transport.exec('printf "%s" "$HOME"\n', { timeoutMs: 20_000 });
        if (res.code !== 0) {
          resolvedRootPromise = null;
          throw new Error(`无法解析远端 $HOME：${res.stderr.toString('utf8').trim() || `exit ${res.code}`}`);
        }
        const home = res.stdout.toString('utf8').trim().replace(/\/+$/, '');
        if (!home.startsWith('/')) {
          resolvedRootPromise = null;
          throw new Error(`远端 $HOME 不是绝对路径：${home}`);
        }
        return configuredRemoteDir === '~'
          ? home
          : `${home}/${configuredRemoteDir.slice(2).replace(/^\/+/, '').replace(/\/+$/, '')}`;
      }
      return configuredRemoteDir.replace(/\/+$/, '');
    })();
    return resolvedRootPromise;
  }

  const tailers = new Map<string, ActiveTailer>();
  let closed = false;

  const remoteCommandRun: CommandRun = async (argv, timeoutMs, env, signal): Promise<CommandAnswer> => {
    const cmd = argv[0];
    if (!cmd) return { stdout: '', stderr: '', code: null, failure: '空命令' };
    const envLines: string[] = [];
    if (env) {
      for (const [k, v] of Object.entries(env)) {
        if (!validateEnvKey(k)) continue;
        envLines.push(`export ${k}=${shQuote(v)}`);
      }
    }
    const quotedArgs = argv.map(shQuote).join(' ');
    const script = [
      'if [ -f "$HOME/.profile" ]; then . "$HOME/.profile" >/dev/null 2>&1 || true; fi',
      'if [ -f "$HOME/.bashrc" ]; then . "$HOME/.bashrc" >/dev/null 2>&1 || true; fi',
      ...envLines,
      `if ! command -v ${shQuote(cmd)} >/dev/null 2>&1; then exit 127; fi`,
      `exec ${quotedArgs}`,
      '',
    ].join('\n');
    try {
      const res = await transport.exec(script, { timeoutMs, ...(signal === undefined ? {} : { signal }) });
      if (res.code === 127) {
        return { stdout: '', stderr: '', code: null, failure: `${cmd} 未在远端找到` };
      }
      return {
        stdout: res.stdout.toString('utf8'),
        stderr: res.stderr.toString('utf8'),
        code: res.code,
      };
    } catch (error) {
      return { stdout: '', stderr: '', code: null, failure: (error as Error).message };
    }
  };

  // Strip local-only probes (localIdentity reads jumpbox disk; quota probes run locally).
  const bridgeQuestions = shippedQuestions().map(({ localIdentity: _l, identityTalk: _i, quota: _q, ...rest }) => rest);

  async function readRemoteRange(relativePath: string, offset: number, bytes: number, fileLimitBytes?: number): Promise<NodeRange> {
    const clean = runOutputPath(relativePath);
    const root = await remoteRoot();
    const target = `${root}/${clean}`;
    const start = Math.max(0, Math.floor(offset));
    const want = Math.min(NODE_CHUNK_BYTES, Math.max(0, Math.floor(bytes)));
    const limitCheck = fileLimitBytes === undefined ? '' : `if [ "$SZ" -gt ${Math.floor(fileLimitBytes)} ]; then printf 'TOO_LARGE\\n'; exit 0; fi`;
    const script = [
      'set -eu',
      `F=${shQuote(target)}`,
      remoteLinkGuard(root),
      'check_path "$F"',
      'if [ ! -f "$F" ]; then printf "MISSING\\n"; exit 0; fi',
      'SZ=$(wc -c < "$F" | tr -d " ")',
      'MT=$(stat -c %Y "$F" 2>/dev/null || stat -f %m "$F" 2>/dev/null || printf 0)',
      limitCheck,
      'printf "OK %s %s\\n" "$SZ" "$MT"',
      `if [ ${want} -gt 0 ] && [ "$SZ" -gt ${start} ]; then`,
      `  dd if="$F" bs=1 skip=${start} count=${want} 2>/dev/null | base64 | tr -d '\\r\\n'`,
      '  printf "\\n"',
      'fi',
      '',
    ].join('\n');
    const res = await transport.exec(script, { timeoutMs: DEFAULT_SSH_TIMEOUT_MS });
    if (res.code !== 0) {
      throw new Error(`远端读取文件失败：${res.stderr.toString('utf8').trim() || `exit ${res.code}`}`);
    }
    const text = res.stdout.toString('utf8');
    const newline = text.indexOf('\n');
    const header = (newline === -1 ? text : text.slice(0, newline)).trim();
    if (header === 'MISSING') return { base64: '', size: 0, mtime: 0 };
    if (header === 'TOO_LARGE') throw new Error('报告超过文本查看上限');
    const match = /^OK (\d+) (\d+)$/.exec(header);
    if (!match) throw new Error(`远端文件返回格式异常：${header.slice(0, 80)}`);
    const body = newline === -1 ? '' : text.slice(newline + 1).trim();
    return {
      base64: body,
      size: Number(match[1]),
      mtime: Number(match[2]),
    };
  }

  async function remoteRunState(box: RunBox): Promise<NodeState> {
    const root = await remoteRoot();
    const runDir = `${root}/${box.relative}`;
    const script = [
      'set -u',
      `R=${shQuote(runDir)}`,
      'STARTED=0; [ -d "$R/started" ] && STARTED=1',
      'EXIT=""; [ -f "$R/exit" ] && EXIT=$(tr -d " \\r\\n" < "$R/exit")',
      'LEFT=""; [ -f "$R/left" ] && LEFT=$(tr -d " \\r\\n" < "$R/left")',
      'PID=""; [ -f "$R/worker-pid" ] && PID=$(tr -d " \\r\\n" < "$R/worker-pid")',
      'ALIVE=0',
      'if [ -n "$PID" ] && kill -0 "$PID" 2>/dev/null; then ALIVE=1; fi',
      'NOT_STARTED=""',
      'if [ -f "$R/not-started" ]; then NOT_STARTED=$(base64 < "$R/not-started" | tr -d "\\r\\n"); fi',
      'SOURCE_HEAD=""',
      'if [ -f "$R/source-head" ]; then SOURCE_HEAD=$(base64 < "$R/source-head" | tr -d "\\r\\n"); fi',
      'printf "%s\\t%s\\t%s\\t%s\\t%s\\t%s\\n" "$STARTED" "$ALIVE" "$EXIT" "$LEFT" "$NOT_STARTED" "$SOURCE_HEAD"',
      '',
    ].join('\n');
    const res = await transport.exec(script, { timeoutMs: 30_000 });
    if (res.code !== 0) {
      return {
        started: true,
        launcher_alive: false,
        pid_alive: false,
        marked: false,
        exit: null,
        unknown: `无法通过 SSH 查询远端状态：${res.stderr.toString('utf8').trim() || `exit ${res.code}`}`,
      };
    }
    const line = res.stdout.toString('utf8').trim();
    const [startedStr, aliveStr, exitStr, leftStr, notStartedB64, sourceHeadB64] = line.split('\t');
    const started = startedStr === '1';
    if (!started) {
      return { started: false, launcher_alive: false, pid_alive: false, marked: false, exit: null, unknown: null };
    }
    const exit = exitStr && /^-?\d+$/.test(exitStr) ? Number(exitStr) : null;
    const pidAlive = aliveStr === '1';
    const settled = exit !== null && leftStr === 'none' && !pidAlive;
    const notStarted = notStartedB64 ? Buffer.from(notStartedB64, 'base64').toString('utf8').trim() : '';
    // What the round's own runner read of its code once the Worker was over: absent on a round
    // that has not ended, and on one whose runner wrote none.
    const sourceHead = settled && sourceHeadB64 ? readRemoteSourceHead(Buffer.from(sourceHeadB64, 'base64').toString('utf8')) : null;
    return {
      started: true,
      launcher_alive: false,
      pid_alive: settled ? false : pidAlive,
      marked: false,
      exit,
      unknown: null,
      ...(notStarted ? { not_started: notStarted } : {}),
      ...(sourceHead === null ? {} : { source_head: sourceHead }),
    };
  }

  function startCaptureTailer(box: RunBox, capture: NonNullable<Awaited<ReturnType<NodeBridgeStartContext['openCapture']>>>): ActiveTailer {
    let stdoutOffset = 0;
    let stderrOffset = 0;
    let finished = false;
    let stopped = false;
    let finishing: Promise<void> | null = null;

    async function drainStream(stream: 'stdout' | 'stderr', fileName: string): Promise<void> {
      for (;;) {
        const currentOffset = stream === 'stdout' ? stdoutOffset : stderrOffset;
        const range = await readRemoteRange(`${box.relative}/${fileName}`, currentOffset, NODE_CHUNK_BYTES);
        if (!range.base64) break;
        const buf = Buffer.from(range.base64, 'base64');
        if (buf.length === 0) break;
        capture.feed(stream, buf);
        if (stream === 'stdout') stdoutOffset += buf.length;
        else stderrOffset += buf.length;
        if (currentOffset + buf.length >= range.size) break;
      }
    }

    async function drainAndFinish(exitCode: number | null, problem?: string): Promise<void> {
      if (finishing) return finishing;
      finishing = (async () => {
        try {
          if (!problem) {
            await drainStream('stdout', 'stdout.ndjson').catch(() => {});
            await drainStream('stderr', 'stderr.log').catch(() => {});
          }
          await capture.finish(exitCode, problem);
        } catch (error) {
          log(`桥接采集封存失败（${box.runId}）：${(error as Error).message}`);
        } finally {
          finished = true;
          tailers.delete(box.relative);
        }
      })();
      return finishing;
    }

    const done = (async () => {
      while (!finished && !stopped && !closed) {
        await sleep(tailIntervalMs);
        if (finished || stopped || closed) break;
        try {
          await drainStream('stdout', 'stdout.ndjson');
          await drainStream('stderr', 'stderr.log');
          const st = await remoteRunState(box);
          if (st.exit !== null && !st.pid_alive && !st.launcher_alive) {
            await drainAndFinish(st.exit);
            return;
          }
        } catch (error) {
          log(`桥接采集轮询异常（${box.runId}）：${(error as Error).message}`);
        }
      }
      if (!finished) {
        await drainAndFinish(null, '桥接客户端停止，采集未完成');
      }
    })();

    const handle: ActiveTailer = {
      drainAndFinish,
      stop: () => { stopped = true; },
      done,
    };
    tailers.set(box.relative, handle);
    return handle;
  }

  return {
    async probe(): Promise<NodeExecutorReport> {
      return probeExecutors({
        questions: bridgeQuestions,
        env: {},
        run: remoteCommandRun,
      });
    },

    async onPrepared(box: RunBox, files: NodeFileHash[]): Promise<void> {
      const root = await remoteRoot();
      const remoteRunDir = `${root}/${box.relative}`;
      const lines: string[] = [
        'set -euo pipefail',
        `R=${shQuote(remoteRunDir)}`,
        'TMP="$R/snapshot.incoming.$$"',
        'rm -rf "$TMP"',
        'mkdir -p "$TMP"',
      ];
      for (let i = 0; i < files.length; i += 1) {
        const file = files[i]!;
        const rel = validateSafeRelative(file.path);
        const localPath = join(box.runDir, 'snapshot', ...rel.split('/'));
        const contentB64 = readFileSync(localPath).toString('base64');
        const marker = `TYCHO_SNAP_${i}_EOF`;
        const parent = rel.includes('/') ? rel.slice(0, rel.lastIndexOf('/')) : '';
        if (parent) lines.push(`mkdir -p "$TMP/"${shQuote(parent)}`);
        lines.push(`base64 -d <<'${marker}' > "$TMP/"${shQuote(rel)}`);
        lines.push(contentB64);
        lines.push(marker);
      }
      lines.push('rm -rf "$R/snapshot"');
      lines.push('mv "$TMP" "$R/snapshot"');
      lines.push('');
      const res = await transport.exec(lines.join('\n'), { timeoutMs: DEFAULT_SSH_TIMEOUT_MS });
      if (res.code !== 0) {
        throw new Error(`同步快照到远端失败：${res.stderr.toString('utf8').trim() || `exit ${res.code}`}`);
      }
    },

    async start(ctx: NodeBridgeStartContext): Promise<NodeStartResult> {
      const { box, command } = ctx;
      const wrongWay = wayProblem(command.credential);
      if (wrongWay !== undefined) {
        return { code: 2, confirmed: false, pid: null, started_at: null, not_started_phase: 'credential', error: wrongWay };
      }
      const root = await remoteRoot();
      const remoteTaskDir = `${root}/tasks/${box.taskId}`;
      const remoteRunDir = `${root}/${box.relative}`;
      const remoteSnapshotDir = `${remoteRunDir}/snapshot`;
      const remoteArtifactsDir = `${remoteRunDir}/artifacts`;

      const capture = await ctx.openCapture();
      const argv = substitutePlaces(command.argv, { materials: remoteSnapshotDir, artifacts: remoteArtifactsDir });
      if (argv.length === 0) {
        await capture?.finish(null, '空启动命令');
        return { code: 2, confirmed: false, pid: null, started_at: null, not_started_phase: 'executor', error: '启动命令为空' };
      }

      const source = readLocalSnapshotJson<SnapshotSource>(box, 'source.json');
      const readOnly = reviewRound(box);
      // The host's GitHub token, when it has one for this round, reaches the remote git through a
      // one-time helper written there and nothing else: the same keyless HTTPS transport a round
      // that fetches here uses (node/source.ts fetchTransportOf), with the machine's credential
      // helpers cleared for the fetch and git's debug switches taken out. A source that is not
      // strictly that repository on github.com keeps the address the owner gave it, and is given no
      // token at all.
      const token = ctx.githubToken !== undefined && ctx.githubToken !== '' ? ctx.githubToken : null;
      const fetchAskpass = `${remoteRunDir}/${FETCH_ASKPASS}`;
      const workerAskpass = `${remoteRunDir}/${WORKER_ASKPASS}`;
      const fetch = source?.kind !== 'repo'
        ? null
        : token === null
          ? { url: source.url }
          : fetchTransportOf(source.url, { GIT_ASKPASS: fetchAskpass, TYCHO_GITHUB_TOKEN: token });
      // Whether the fetch really is the token's (strict github.com address) and therefore whether
      // there is a helper to write, use and take away.
      const tokenFetch = fetch?.env !== undefined;
      // What the launch script itself runs with: the git guards, and nothing of the host's `env`.
      // A `GIT_SSH_COMMAND`, a git configuration or anything else the Worker is meant to have must
      // not reach the clone — the fetch is this program's (its own transport, its own credential),
      // and the Worker's environment is injected after it (docs/design/code-sources.md §2).
      const launchEnvEntries: Record<string, string> = {
        GIT_TERMINAL_PROMPT: '0',
        GCM_INTERACTIVE: 'never',
        SSH_ASKPASS_REQUIRE: 'never',
        TYCHO_RUN: box.runId,
      };
      // What the Worker is given, exported once the code is in place and before it is started.
      const workerEnvEntries: Record<string, string> = {
        ...command.env,
        GIT_TERMINAL_PROMPT: '0',
        GCM_INTERACTIVE: 'never',
        SSH_ASKPASS_REQUIRE: 'never',
        TYCHO_RUN: box.runId,
      };
      if (command.credential !== null && ctx.credential !== undefined) {
        workerEnvEntries[command.credential.variable] = ctx.credential;
      }
      if (ctx.materials !== null) {
        workerEnvEntries[JOIN_MATERIALS_ENV] = ctx.materials.join(' ');
        workerEnvEntries[HOST_URL_ENV] = ctx.hostOrigin;
      }
      if (token !== null && !readOnly) {
        // A round that may write is handed the token as it always was; the helper is added when
        // there is one, so its own `git push` to the fetched (HTTPS) origin finds it.
        workerEnvEntries.GH_TOKEN = token;
        workerEnvEntries.GITHUB_TOKEN = token;
        if (tokenFetch) {
          workerEnvEntries.TYCHO_GITHUB_TOKEN = token;
          workerEnvEntries.GIT_ASKPASS = workerAskpass;
        }
      }

      // Build remote CWD preparation steps from snapshot/source.json
      const cwdPrep: string[] = [];
      if (source?.kind === 'folder') {
        cwdPrep.push(`CWD=${shQuote(source.path)}`);
        cwdPrep.push('if [ ! -d "$CWD" ]; then printf "NOT_STARTED 远端文件夹不存在：%s\\n" "$CWD"; exit 2; fi');
      } else if (source?.kind === 'repo' && fetch !== null) {
        const bindingKey = source.binding_key && /^[A-Za-z0-9._-]+$/.test(source.binding_key) ? source.binding_key : 'repo';
        const repoDir = readOnly ? `${remoteRunDir}/repo` : `${remoteTaskDir}/${bindingKey}`;
        cwdPrep.push(`CWD=${shQuote(repoDir)}`);
        if (tokenFetch) {
          // The helper lives on the remote machine for as long as the fetch needs it — and no
          // longer: this script's own EXIT trap takes it away whether the fetch worked or not, so a
          // failure cannot leave it behind. The token is in this script's environment (its stdin,
          // never a file of that machine); the helper holds no part of it.
          cwdPrep.push('umask 077');
          cwdPrep.push(`trap ${shQuote(`rm -f -- ${shQuote(fetchAskpass)}`)} EXIT`);
          cwdPrep.push(`printf '%s' ${shQuote(Buffer.from(GITHUB_ASKPASS_SCRIPT, 'utf8').toString('base64'))} | base64 -d > ${shQuote(fetchAskpass)}`);
          cwdPrep.push(`chmod 700 ${shQuote(fetchAskpass)}`);
          cwdPrep.push(`export GIT_ASKPASS=${shQuote(fetchAskpass)} TYCHO_GITHUB_TOKEN=${shQuote(token!)}`);
          cwdPrep.push(`unset ${GIT_DEBUG_UNSET.join(' ')}`);
          cwdPrep.push('export GIT_TRACE_REDACT=1');
        }
        // `-c credential.helper=` on the one command that carries the token: the machine's own
        // helpers — a system or global one, or a manager that keeps what it is given — are neither
        // asked for it nor able to store it.
        const credentialOff = githubCredentialArgs(fetch).map((arg) => `${arg} `).join('');
        if (readOnly) {
          cwdPrep.push('rm -rf "$CWD"');
          // The network fetches and nothing else: even the default branch is checked out later, by
          // a local command with none of that credential in its environment (a `post-checkout` hook
          // of the clone inherits only what its own command was given).
          cwdPrep.push(`__out=$(git ${credentialOff}clone --quiet --no-checkout ${shQuote(fetch.url)} "$CWD" 2>&1) || { say "$__out"; printf "NOT_STARTED 远端克隆仓库失败（${fetchTransportName(fetch)}）\\n"; git_words "$__out" | tail -c 2400; exit 2; }; say "$__out"`);
          if (tokenFetch) cwdPrep.push('unset GIT_ASKPASS TYCHO_GITHUB_TOKEN');
          const at = source.commit === undefined ? '' : ` ${shQuote(source.commit)}`;
          cwdPrep.push(`__out=$(git -C "$CWD" checkout --quiet --detach${at} 2>&1) || { say "$__out"; printf "NOT_STARTED 远端签出这一轮的代码失败\\n"; exit 2; }; say "$__out"`);
          cwdPrep.push('git -C "$CWD" remote remove origin >/dev/null 2>&1 || true');
          // Nothing of the host's credential is left for the Worker to find, and the helper that
          // would have answered with it is gone before the Worker is started.
          if (tokenFetch) cwdPrep.push(`rm -f ${shQuote(fetchAskpass)}`);
        } else {
          cwdPrep.push('if [ ! -d "$CWD/.git" ]; then');
          cwdPrep.push(`  __out=$(git ${credentialOff}clone --quiet ${shQuote(fetch.url)} "$CWD" 2>&1) || { say "$__out"; printf "NOT_STARTED 远端克隆仓库失败（${fetchTransportName(fetch)}）\\n"; git_words "$__out" | tail -c 2400; exit 2; }; say "$__out"`);
          if (source.branch) {
            cwdPrep.push(`  __out=$(git -C "$CWD" checkout --quiet ${shQuote(source.branch)} 2>&1); say "$__out"`);
          }
          if (source.commit) {
            cwdPrep.push(`  __out=$(git -C "$CWD" checkout --quiet ${shQuote(source.commit)} 2>&1); say "$__out"`);
          }
          cwdPrep.push('fi');
        }
      } else {
        cwdPrep.push(`CWD=${shQuote(remoteTaskDir)}`);
        cwdPrep.push('mkdir -p "$CWD" || workspace_failed "建立远端工作目录失败"');
      }

      const launchEnvExports = Object.entries(launchEnvEntries)
        .filter(([key]) => validateEnvKey(key))
        .map(([key, val]) => `export ${key}=${shQuote(val)}`);
      const workerEnvExports = Object.entries(workerEnvEntries)
        .filter(([key]) => validateEnvKey(key))
        .map(([key, val]) => `export ${key}=${shQuote(val)}`);

      // The Worker's own script: it inherits the environment the launch script built (the machine's
      // profile, then the host's values over it) and holds none of it — no credential, no token, no
      // materials — in its own text, because that text is written to a file of this machine. What it
      // does carry is what only it can do at the end: the record of where the round's code stood
      // (node/source-head.ts writes the same one for a round that runs here).
      const runnerScript = [
        '#!/usr/bin/env bash',
        'rm -f "$0"',
        'cd "$TYCHO_BRIDGE_CWD" || { printf "none\\n" > ' + shQuote(`${remoteRunDir}/left`) + '; printf "2\\n" > ' + shQuote(`${remoteRunDir}/exit`) + '; exit 2; }',
        '__cwd=$(pwd)',
        'unset TYCHO_BRIDGE_CWD',
        ...(source?.kind === 'repo' && fetch !== null
          ? ['__start=$(git -C "$__cwd" rev-parse --verify --quiet HEAD 2>/dev/null || printf \'\')']
          : []),
        ...(readOnly
          ? [
              '# Nothing of the host\'s GitHub credential reaches the Worker: whatever the machine\'s',
              '# own profile or the host\'s panel spelled, the four names are gone before it starts — in',
              '# any case, because an environment that is not case-sensitive reads Gh_Token as GH_TOKEN.',
              '# Bash\'s own name expansion and its list of exported names: no process is started for',
              '# a question this script can answer itself.',
              'for __tycho_name in $(compgen -e); do',
              '  case "${__tycho_name,,}" in',
              '    gh_token|github_token|tycho_github_token|git_askpass) unset "$__tycho_name" ;;',
              '  esac',
              'done',
              'unset __tycho_name',
            ]
          : []),
        ...(tokenFetch && !readOnly
          ? [
              '# A round that may write answers its own pushes with this helper: it holds no secret (the',
              '# token is in this process\'s environment), and this script\'s own EXIT trap takes it away.',
              `trap ${shQuote(`rm -f -- ${shQuote(workerAskpass)}`)} EXIT`,
              `printf '%s' ${shQuote(Buffer.from(GITHUB_ASKPASS_SCRIPT, 'utf8').toString('base64'))} | base64 -d > ${shQuote(workerAskpass)}`,
              `chmod 700 ${shQuote(workerAskpass)}`,
              `export GIT_ASKPASS=${shQuote(workerAskpass)}`,
            ]
          : []),
        'set +e',
        `${argv.map(shQuote).join(' ')} >>${shQuote(`${remoteRunDir}/stdout.ndjson`)} 2>>${shQuote(`${remoteRunDir}/stderr.log`)}`,
        'EC=$?',
        ...(source?.kind === 'repo' && fetch !== null ? remoteHeadFacts(remoteRunDir, fetch, !readOnly, workerEnvEntries) : []),
        `printf 'none\\n' > ${shQuote(`${remoteRunDir}/left.tmp`)} && mv ${shQuote(`${remoteRunDir}/left.tmp`)} ${shQuote(`${remoteRunDir}/left`)}`,
        `printf '%s\\n' "$EC" > ${shQuote(`${remoteRunDir}/exit.tmp`)} && mv ${shQuote(`${remoteRunDir}/exit.tmp`)} ${shQuote(`${remoteRunDir}/exit`)}`,
        'exit "$EC"',
        '',
      ].join('\n');

      const runnerB64 = Buffer.from(runnerScript, 'utf8').toString('base64');
      const launchScript = [
        'set -eu',
        SAY_FUNCTION,
        `R=${shQuote(remoteRunDir)}`,
        `T=${shQuote(remoteTaskDir)}`,
        'workspace_failed() { printf "WORKSPACE_FAILED %s\\n" "$1"; exit 2; }',
        'mkdir -p "$R" "$T/rounds" || workspace_failed "建立远端轮次目录失败"',
        'if ! mkdir "$R/started" 2>/dev/null; then',
        '  if [ -d "$R/started" ]; then printf "GATE_TAKEN\\n"; exit 3; fi',
        '  workspace_failed "建立远端启动闸门失败"',
        'fi',
        `printf '' > "$T/rounds/${command.round}" || workspace_failed "写入远端轮次标记失败"`,
        'mkdir -p "$R/artifacts" || workspace_failed "建立远端 artifacts/ 目录失败"',
        // The machine's own shell configuration, and then what this script itself needs: the
        // profile is sourced here — this text arrives on stdin and is never a file of the machine —
        // so the machine's configuration applies. The Worker's own environment comes after the
        // clone, below.
        'if [ -f "$HOME/.profile" ]; then . "$HOME/.profile" >/dev/null 2>&1 || true; fi',
        'if [ -f "$HOME/.bashrc" ]; then . "$HOME/.bashrc" >/dev/null 2>&1 || true; fi',
        // The profile can enable tracing. Disable it before exporting credentials.
        'set +x +v',
        ...launchEnvExports,
        ...cwdPrep,
        // The clone and the checkout are done: what the Worker is given is exported now, so that
        // nothing of it can reach the fetch (the host's `env`, the credential, the materials).
        ...workerEnvExports,
        'RUNNER="$R/.runner.$$.sh"',
        'umask 077',
        `base64 -d <<'TYCHO_RUNNER_EOF' > "$RUNNER" || workspace_failed "写入远端启动脚本失败"`,
        runnerB64,
        'TYCHO_RUNNER_EOF',
        'chmod 700 "$RUNNER" || workspace_failed "设置远端启动脚本权限失败"',
        'export TYCHO_BRIDGE_CWD="$CWD"',
        'if command -v setsid >/dev/null 2>&1; then',
        '  nohup setsid bash "$RUNNER" </dev/null >/dev/null 2>&1 &',
        'else',
        '  nohup bash "$RUNNER" </dev/null >/dev/null 2>&1 &',
        'fi',
        'WPID=$!',
        'printf "%s\\n" "$WPID" > "$R/worker-pid"',
        'NOW=$(date -u +"%Y-%m-%dT%H:%M:%SZ" 2>/dev/null || printf "")',
        'printf "STARTED %s %s\\n" "$WPID" "$NOW"',
        '',
      ].join('\n');
      let res: SshExecResult;
      const secrets = [ctx.credential, token, ctx.knowledgeToken].filter((secret): secret is string => typeof secret === 'string');
      try {
        res = await transport.exec(launchScript, { timeoutMs: GIT_PREP_TIMEOUT_MS });
      } catch (error) {
        const said = redactedGitSaid((error as Error).message, secrets);
        await capture?.finish(null, `远端启动失败：${said}`);
        return { code: 2, confirmed: false, pid: null, started_at: null, not_started_phase: 'launch', error: said };
      }

      const out = res.stdout.toString('utf8').trim();
      if (res.code === 3 || out === 'GATE_TAKEN') {
        await capture?.finish(null, '该轮次已启动');
        return { code: 3, confirmed: false, pid: null, started_at: null };
      }
      if (out.startsWith('WORKSPACE_FAILED ')) {
        const reason = redactedGitSaid(out.slice('WORKSPACE_FAILED '.length), secrets);
        const detail = shownGitWords(redactedGitSaid(res.stderr.toString('utf8'), secrets));
        const error = detail ? reason + '：' + detail : reason;
        await capture?.finish(null, error);
        return { code: 2, confirmed: false, pid: null, started_at: null, not_started_phase: 'workspace', error };
      }
      if (out.startsWith('NOT_STARTED ')) {
        const [message, ...gitOutput] = out.slice('NOT_STARTED '.length).split('\n');
        const said = shownGitWords(redactedGitSaid(gitOutput.join('\n'), secrets));
        const reason = redactedGitSaid(message!, secrets) + (said ? '：' + said : '');
        await capture?.finish(null, reason);
        return { code: 2, confirmed: false, pid: null, started_at: null, not_started_phase: 'source', error: reason };
      }
      const match = /^STARTED (\d+)(?: (\S+))?$/.exec(out.split('\n').pop()?.trim() ?? '');
      if (res.code !== 0 || !match) {
        const detail = redactedGitSaid(res.stderr.toString('utf8').trim() || out || `exit ${res.code}`, secrets);
        await capture?.finish(null, `远端启动失败：${detail}`);
        return { code: 2, confirmed: false, pid: null, started_at: null, not_started_phase: 'launch', error: detail };
      }
      const pid = Number(match[1]);
      const startedAt = match[2] ?? new Date().toISOString();
      if (capture) {
        startCaptureTailer(box, capture);
      }
      return { code: 0, confirmed: true, pid, started_at: startedAt };
    },

    async stop(box: RunBox): Promise<NodeStopResult> {
      const root = await remoteRoot();
      const runDir = `${root}/${box.relative}`;
      const script = [
        'set -u',
        `R=${shQuote(runDir)}`,
        'mkdir -p "$R"',
        'printf "" > "$R/stop"',
        'if [ -f "$R/worker-pid" ]; then',
        '  PID=$(tr -d " \\r\\n" < "$R/worker-pid")',
        '  if [ -n "$PID" ]; then',
        '    kill -TERM -"$PID" 2>/dev/null || kill -TERM "$PID" 2>/dev/null || true',
        '    for _ in 1 2 3 4 5 6 7 8 9 10; do',
        '      kill -0 "$PID" 2>/dev/null || break',
        '      sleep 0.3',
        '    done',
        '    if kill -0 "$PID" 2>/dev/null; then',
        '      kill -KILL -"$PID" 2>/dev/null || kill -KILL "$PID" 2>/dev/null || true',
        '      sleep 0.2',
        '    fi',
        '  fi',
        'fi',
        'ALIVE=0',
        'if [ -f "$R/worker-pid" ]; then',
        '  PID=$(tr -d " \\r\\n" < "$R/worker-pid")',
        '  [ -n "$PID" ] && kill -0 "$PID" 2>/dev/null && ALIVE=1',
        'fi',
        'if [ "$ALIVE" = "0" ] && [ ! -f "$R/exit" ]; then',
        '  printf "none\\n" > "$R/left"',
        '  printf "137\\n" > "$R/exit"',
        'fi',
        'printf "%s\\n" "$ALIVE"',
        '',
      ].join('\n');
      try {
        const res = await transport.exec(script, { timeoutMs: STOP_WAIT_MS + 10_000 });
        if (res.code !== 0) {
          return { alive: null, unknown: `停止远端进程失败：${res.stderr.toString('utf8').trim() || `exit ${res.code}`}` };
        }
        const alive = res.stdout.toString('utf8').trim() === '1';
        if (!alive) {
          const active = tailers.get(box.relative);
          if (active) await active.drainAndFinish(137);
        }
        return { alive };
      } catch (error) {
        return { alive: null, unknown: (error as Error).message };
      }
    },

    async state(box: RunBox): Promise<NodeState> {
      const st = await remoteRunState(box);
      const active = tailers.get(box.relative);
      if (active && st.exit !== null && !st.pid_alive && !st.launcher_alive) {
        await active.drainAndFinish(st.exit);
      }
      return st;
    },

    async aliveRuns(): Promise<{ task_id: string; run_id: string; alive: boolean | null }[]> {
      const root = await remoteRoot();
      const script = [
        'set -u',
        `TASKS=${shQuote(`${root}/tasks`)}`,
        '[ -d "$TASKS" ] || exit 0',
        'for TDIR in "$TASKS"/*; do',
        '  [ -d "$TDIR/runs" ] || continue',
        '  TID=$(basename "$TDIR")',
        '  for RDIR in "$TDIR/runs"/*; do',
        '    [ -d "$RDIR/started" ] || continue',
        '    RID=$(basename "$RDIR")',
        '    ALIVE=0',
        '    if [ -f "$RDIR/exit" ] && [ -f "$RDIR/left" ] && [ "$(tr -d " \\r\\n" < "$RDIR/left")" = "none" ]; then',
        '      ALIVE=0',
        '    elif [ -f "$RDIR/worker-pid" ]; then',
        '      PID=$(tr -d " \\r\\n" < "$RDIR/worker-pid")',
        '      [ -n "$PID" ] && kill -0 "$PID" 2>/dev/null && ALIVE=1',
        '    fi',
        '    printf "%s\\t%s\\t%s\\n" "$TID" "$RID" "$ALIVE"',
        '  done',
        'done',
        '',
      ].join('\n');
      const res = await transport.exec(script, { timeoutMs: 30_000 });
      if (res.code !== 0) {
        throw new Error(`远端清点运行中轮次失败：${res.stderr.toString('utf8').trim() || `exit ${res.code}`}`);
      }
      const runs: { task_id: string; run_id: string; alive: boolean | null }[] = [];
      for (const line of res.stdout.toString('utf8').split(/\r?\n/)) {
        if (!line.trim()) continue;
        const [taskId, runId, aliveStr] = line.split('\t');
        if (!taskId || !runId) continue;
        const rel = `tasks/${taskId}/runs/${runId}`;
        // Keep reporting alive until local capture tailer has finished sealing the result.
        const stillSealing = tailers.has(rel);
        runs.push({ task_id: taskId, run_id: runId, alive: aliveStr === '1' || stillSealing });
      }
      return runs;
    },

    async artifacts(box: RunBox): Promise<NodeArtifact[]> {
      const root = await remoteRoot();
      const dir = `${root}/${box.relative}/artifacts`;
      const script = [
        'set -eu -o pipefail',
        `D=${shQuote(dir)}`,
        remoteLinkGuard(root),
        'check_path "$D"',
        '[ -e "$D" ] || exit 0',
        '[ -d "$D" ] || { echo "产物路径不是目录" >&2; exit 1; }',
        'COUNT=0',
        `find "$D" -mindepth 1 -maxdepth ${NODE_ARTIFACT_MAX_DEPTH + 1} -print0 | while IFS= read -r -d "" F; do`,
        '  NAME=${F#"$D"/}',
        '  COUNT=$((COUNT + 1))',
        `  if [[ "$COUNT" -gt ${NODE_ARTIFACT_MAX_ENTRIES} || "$NAME" == ${'*/'.repeat(NODE_ARTIFACT_MAX_DEPTH)}* ]]; then`,
        '    echo "产物目录的深度或条目数超过上限" >&2; exit 1',
        '  fi',
        '  check_path "$F"',
        '  [ -e "$F" ] || { echo "产物清单在读取期间发生变化" >&2; exit 1; }',
        '  if [ ! -f "$F" ]; then printf "%s\\000-\\0000\\000" "$NAME"; continue; fi',
        '  BYTES=$(wc -c < "$F") || exit 1',
        '  SUM=$(sha256sum < "$F" 2>/dev/null || shasum -a 256 < "$F") || exit 1',
        '  printf "%s\\000%s\\000%s\\000" "$NAME" "${SUM%% *}" "$BYTES"',
        'done',
        '',
      ].join('\n');
      const res = await transport.exec(script, { timeoutMs: 30_000 });
      if (res.code !== 0) {
        throw new Error(`列举远端产物失败：${res.stderr.toString('utf8').trim() || `exit ${res.code}`}`);
      }
      const fields = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(res.stdout).split('\0');
      if (fields.pop() !== '' || fields.length % 3 !== 0) throw new Error('远端产物清单不完整');
      const found: NodeArtifact[] = [];
      for (let i = 0; i < fields.length; i += 3) {
        const [name, sha256, bytes] = fields.slice(i, i + 3);
        if (!name || !artifactSubpathIsUsable(name)) throw new Error(`远端产物清单损坏：文件路径不能用 ${JSON.stringify(name)}`);
        if (sha256 === '-' && bytes === '0') continue;
        if (!sha256 || !/^[a-f0-9]{64}$/i.test(sha256) || !bytes || !/^\d+$/.test(bytes.trim())) throw new Error('远端产物清单损坏');
        found.push({ name, sha256, bytes: Number(bytes) });
      }
      return found;
    },

    async readOutput(command, requireLimit = false): Promise<NodeRange> {
      if (requireLimit || command.file_limit_bytes !== undefined) {
        if (!Number.isSafeInteger(command.file_limit_bytes) || command.file_limit_bytes! < 0) {
          throw new Error('文件大小上限不合法');
        }
      }
      return readRemoteRange(command.path, command.offset, command.bytes, command.file_limit_bytes);
    },

    async dropRun(box: RunBox): Promise<void> {
      const st = await remoteRunState(box);
      if (st.pid_alive || st.launcher_alive) throw new Error(`这一轮还有远端进程，不能清理：${box.runId}`);
      const root = await remoteRoot();
      const target = `${root}/${box.relative}/snapshot`;
      await transport.exec(`rm -rf ${shQuote(target)}\n`, { timeoutMs: 20_000 });
    },

    async dropTaskCode(taskDir: string): Promise<void> {
      const rel = taskDirRelative(taskDir);
      const root = await remoteRoot();
      const target = `${root}/${rel}`;
      const script = [
        'set -u',
        `T=${shQuote(target)}`,
        '[ -d "$T" ] || exit 0',
        'for ENTRY in "$T"/*; do',
        '  [ -d "$ENTRY" ] || continue',
        '  B=$(basename "$ENTRY")',
        '  [ "$B" = "runs" ] || [ "$B" = "rounds" ] && continue',
        '  rm -rf "$ENTRY"',
        'done',
        '',
      ].join('\n');
      await transport.exec(script, { timeoutMs: 30_000 });
    },

    async close(): Promise<void> {
      closed = true;
      const pending: Promise<void>[] = [];
      for (const tailer of tailers.values()) {
        tailer.stop();
        pending.push(tailer.done);
      }
      await Promise.allSettled(pending);
    },
  };
}
