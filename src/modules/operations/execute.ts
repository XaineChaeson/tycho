import { execFile, spawn, type ChildProcess } from 'node:child_process'
import { createHash } from 'node:crypto'
import { lstat, realpath } from 'node:fs/promises'
import { userInfo } from 'node:os'
import { isAbsolute, join, resolve } from 'node:path'
import { stripVTControlCharacters } from 'node:util'
import { ensure, required } from '../../contracts/errors.ts'
import type { NodeConfig } from '../../node/node.ts'
import { openOpsStore, type OpsReceiptRecord, type OpsStore } from '../../store/store.ts'
import { inside } from '../../util/path.ts'

export const DEFAULT_OP_TIMEOUT_MS = 60_000
export const MAX_OP_TIMEOUT_MS = 600_000
export const MAX_OP_OUTPUT_BYTES = 256 * 1024

const WIN_UTF8_PREFIX =
  '[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false); $OutputEncoding = [Console]::OutputEncoding; '

export type Action = {
  machine_id: string
  user: string
  name: string
  platform: string
  cwd: string
  command?: string
  argv?: string[]
  stdin?: string
  timeout_ms?: number
  work_id?: string
  claim_id?: string
}

export type Result = {
  state: 'completed' | 'unknown' | 'failed' | 'running' | 'cancelled'
  stdout?: string
  stderr?: string
  exit_code?: number
  signal?: string
  truncated?: boolean
  timed_out?: boolean
}

type Receipt = OpsReceiptRecord<Result>

type ActiveOp = {
  child: ChildProcess
  cancelled: boolean
  signal?: string
  startedAt: number
}

type CachedOpsStore = {
  store: OpsStore
  refs: number
  timer?: ReturnType<typeof setTimeout>
}

const activeChildren = new Map<string, ActiveOp>()
const opsStores = new Map<string, CachedOpsStore>()
const ALLOWED_SIGNALS = new Set<NodeJS.Signals>(['SIGTERM', 'SIGINT', 'SIGKILL', 'SIGHUP'])

function acquireOpsStore(dataDir: string): { store: OpsStore; release: () => void } {
  const key = resolve(join(dataDir, 'operations.db'))
  let entry = opsStores.get(key)
  if (!entry) {
    entry = { store: openOpsStore(key), refs: 0 }
    opsStores.set(key, entry)
  }
  if (entry.timer) {
    clearTimeout(entry.timer)
    entry.timer = undefined
  }
  entry.refs++
  let released = false
  return {
    store: entry.store,
    release: () => {
      if (released) return
      released = true
      const cur = opsStores.get(key)
      if (!cur) return
      cur.refs = Math.max(0, cur.refs - 1)
      if (cur.refs === 0) {
        cur.timer = setTimeout(() => {
          const latest = opsStores.get(key)
          if (latest && latest.refs === 0) {
            opsStores.delete(key)
            latest.store.close()
          }
        }, 250)
        cur.timer.unref()
      }
    },
  }
}

export function closeOpsStores(): void {
  for (const [key, entry] of opsStores) {
    if (entry.timer) clearTimeout(entry.timer)
    opsStores.delete(key)
    entry.store.close()
  }
}

class TailBuffer {
  private chunks: Buffer[] = []
  private total = 0
  truncated = false
  private limit: number

  constructor(limit: number) {
    this.limit = limit
  }

  push(chunk: Buffer): void {
    if (!chunk.length) return
    if (chunk.length >= this.limit) {
      this.chunks = [chunk.subarray(chunk.length - this.limit)]
      this.total = this.limit
      this.truncated = true
      return
    }
    this.chunks.push(chunk)
    this.total += chunk.length
    if (this.total > this.limit) {
      this.truncated = true
      let excess = this.total - this.limit
      while (excess > 0 && this.chunks.length) {
        const head = this.chunks[0]!
        if (head.length <= excess) {
          this.chunks.shift()
          this.total -= head.length
          excess -= head.length
        } else {
          this.chunks[0] = head.subarray(excess)
          this.total -= excess
          excess = 0
        }
      }
    }
  }

  toString(): string {
    return stripVTControlCharacters(Buffer.concat(this.chunks, this.total).toString('utf8'))
  }
}

function killTree(child: ChildProcess, signal: NodeJS.Signals = 'SIGTERM'): void {
  if (child.exitCode !== null || child.signalCode !== null) return
  if (process.platform === 'win32' && child.pid) {
    execFile('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true }, () => {
      if (child.exitCode === null && child.signalCode === null) {
        try {
          child.kill()
        } catch {
          // already exited
        }
      }
    })
    return
  }
  try {
    child.kill(signal)
  } catch {
    // already exited
  }
}

export function controlOp(
  id: string,
  action: 'cancel' | 'signal' = 'cancel',
  signal?: string,
): { id: string; controlled: boolean; state: string; signal?: string } {
  ensure(/^op_[a-f0-9-]{36}$/.test(id), '操作编号无效。')
  ensure(action === 'cancel' || action === 'signal', '不支持的控制指令。')
  const sig = (signal ?? 'SIGTERM') as NodeJS.Signals
  if (action === 'signal') ensure(ALLOWED_SIGNALS.has(sig), '不支持的进程信号。')

  const active = activeChildren.get(id)
  if (!active) return { id, controlled: false, state: 'not_running' }
  active.cancelled = true
  active.signal = action === 'cancel' ? 'SIGTERM' : sig
  killTree(active.child, active.signal as NodeJS.Signals)
  if (process.platform !== 'win32' && active.signal !== 'SIGKILL') {
    const forceTimer = setTimeout(() => killTree(active.child, 'SIGKILL'), 2_000)
    forceTimer.unref()
  }
  return { id, controlled: true, state: 'cancelling', signal: active.signal }
}

export const digest = (input: Action): string =>
  createHash('sha256').update(JSON.stringify(input)).digest('hex')

export function validate(input: Action): void {
  const { command, argv, stdin, timeout_ms, work_id, claim_id } = input
  ensure((command !== undefined) !== (argv !== undefined), '请选择一条命令或一个参数数组。')
  if (command !== undefined) {
    required(command, '命令', 8192)
  } else {
    ensure(
      Array.isArray(argv) && argv.length > 0 && argv.length <= 128 && required(argv[0], '程序名'),
      '请指定程序和参数。',
    )
  }
  if (timeout_ms !== undefined) {
    ensure(
      typeof timeout_ms === 'number' && Number.isInteger(timeout_ms) && timeout_ms >= 1_000 && timeout_ms <= MAX_OP_TIMEOUT_MS,
      `超时时间需在 1000 到 ${MAX_OP_TIMEOUT_MS} 毫秒之间。`,
    )
  }
  for (const text of [
    input.machine_id,
    input.name,
    input.user,
    input.cwd,
    ...(argv ?? [command]),
    ...(stdin === undefined ? [] : [stdin]),
    ...(work_id === undefined ? [] : [work_id]),
    ...(claim_id === undefined ? [] : [claim_id]),
  ]) {
    ensure(
      typeof text === 'string' && text.length <= 8192 && !/[\0-\x08\x0b-\x1f\x7f-\x9f\p{Cf}\u2028\u2029]/u.test(text),
      '操作中存在无法显示的字符或参数过长。',
    )
  }
  ensure(Buffer.byteLength(JSON.stringify(input)) <= 24 * 1024, '操作过长。')
}

async function verifyCwdInRoots(folders: string[], cwd: string): Promise<string> {
  ensure(isAbsolute(cwd), '目标目录不在登记范围内。', 403)
  let info
  try {
    info = await lstat(cwd)
  } catch {
    ensure(false, '目标目录不存在或无法访问。', 403)
  }
  ensure(info.isDirectory(), '目标路径必须是目录。', 403)
  const targetReal = await realpath(cwd)
  const rootReals = await Promise.all(
    folders.map(async (folder) => {
      try {
        return await realpath(folder)
      } catch {
        return null
      }
    }),
  )
  ensure(
    rootReals.some((root) => root !== null && inside(root, targetReal)),
    '目标目录不在登记范围内。',
    403,
  )
  return targetReal
}

function runAction(opId: string, action: Action, cwd: string): Promise<Result> {
  const [file, ...args] =
    action.argv ??
    (process.platform === 'win32'
      ? [
          join(process.env.SystemRoot!, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
          '-NoLogo',
          '-NonInteractive',
          '-NoProfile',
          '-Command',
          `${WIN_UTF8_PREFIX}${action.command!}`,
        ]
      : ['/bin/sh', '-c', action.command!])

  const env = Object.fromEntries(
    ['PATH', 'PATHEXT', 'SystemRoot', 'WINDIR', 'TEMP', 'TMP', 'TMPDIR', 'HOME', 'USER', 'USERPROFILE', 'LANG', 'LC_ALL']
      .filter((k) => process.env[k] !== undefined)
      .map((k) => [k, process.env[k]]),
  )

  const timeoutMs = Math.min(MAX_OP_TIMEOUT_MS, Math.max(1_000, action.timeout_ms ?? DEFAULT_OP_TIMEOUT_MS))
  const stdoutBuf = new TailBuffer(MAX_OP_OUTPUT_BYTES)
  const stderrBuf = new TailBuffer(MAX_OP_OUTPUT_BYTES)

  return new Promise<Result>((resolveResult) => {
    let settled = false
    let timedOut = false
    const child = spawn(file, args, {
      cwd,
      env,
      windowsHide: true,
      shell: false,
      stdio: ['pipe', 'pipe', 'pipe'],
    })

    const active: ActiveOp = { child, cancelled: false, startedAt: Date.now() }
    activeChildren.set(opId, active)

    const timer = setTimeout(() => {
      timedOut = true
      killTree(child, 'SIGTERM')
      if (process.platform !== 'win32') {
        const hard = setTimeout(() => killTree(child, 'SIGKILL'), 2_000)
        hard.unref()
      }
    }, timeoutMs)
    timer.unref()

    const finish = (result: Result) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      activeChildren.delete(opId)
      resolveResult(result)
    }

    child.stdout?.on('data', (chunk: Buffer) => stdoutBuf.push(chunk))
    child.stderr?.on('data', (chunk: Buffer) => stderrBuf.push(chunk))

    child.on('error', (err: NodeJS.ErrnoException) => {
      const code = err.code
      if (code === 'ENOENT' || code === 'EACCES') {
        finish({ state: 'failed', stderr: '无法启动指定程序。' })
      } else {
        finish({
          state: 'unknown',
          stdout: stdoutBuf.toString(),
          stderr: stderrBuf.toString() || err.message,
          ...(stdoutBuf.truncated || stderrBuf.truncated ? { truncated: true } : {}),
        })
      }
    })

    child.on('close', (code, signal) => {
      const truncated = stdoutBuf.truncated || stderrBuf.truncated
      const base = {
        stdout: stdoutBuf.toString(),
        stderr: stderrBuf.toString(),
        ...(truncated ? { truncated: true } : {}),
      }
      if (active.cancelled) {
        finish({
          ...base,
          state: 'cancelled',
          signal: active.signal ?? signal ?? undefined,
          ...(typeof code === 'number' ? { exit_code: code } : {}),
        })
        return
      }
      if (timedOut) {
        finish({
          ...base,
          state: 'failed',
          timed_out: true,
          ...(typeof code === 'number' ? { exit_code: code } : {}),
        })
        return
      }
      if (typeof code === 'number') {
        finish({ ...base, state: 'completed', exit_code: code })
      } else {
        finish({ ...base, state: 'unknown', ...(signal ? { signal } : {}) })
      }
    })

    child.stdin?.on('error', () => {})
    child.stdin?.end(action.stdin)
  })
}

// The target journals the approved operation before spawn. A missing reply or
// restart can only lead to a lookup by that id, never another invocation.
export async function execute(cfg: NodeConfig, arg: string): Promise<Receipt | null> {
  const { id, hash, action, read } = JSON.parse(arg) as {
    id: string
    hash: string
    action?: Action
    read?: boolean
  }
  ensure(/^op_[a-f0-9-]{36}$/.test(id) && /^[a-f0-9]{64}$/.test(hash), '操作编号无效。')

  const { store, release } = acquireOpsStore(cfg.data)
  try {
    const lookup = () => {
      const old = store.getReceipt<Result>(id)
      if (old) ensure(old.digest === hash, '原操作内容与本次不符。', 409)
      return old
    }
    const prior = lookup()
    if (read) {
      if (activeChildren.has(id)) {
        return { id, digest: hash, result: { state: 'running' }, at: activeChildren.get(id)!.startedAt }
      }
      return prior ?? null
    }
    if (prior) return prior
    ensure(action && digest(action) === hash, '操作内容发生变化。')
    validate(action)
    ensure(
      action.machine_id === cfg.id &&
        action.platform === process.platform &&
        action.name === cfg.name &&
        action.user === userInfo().username,
      '执行身份已改变。',
    )
    const verifiedCwd = await verifyCwdInRoots(cfg.folders, action.cwd)
    const saveReceipt = (result: Result) => store.putReceipt({ id, digest: hash, result, at: Date.now() })
    const saved = store.write(() => {
      const old = lookup()
      if (!old) saveReceipt({ state: 'unknown' })
      return old
    })
    if (saved) return saved
    return saveReceipt(await runAction(id, action, verifiedCwd))
  } finally {
    release()
  }
}
