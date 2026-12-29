import { execFile, spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { createInterface } from 'node:readline'
import { setTimeout as delay } from 'node:timers/promises'
import type { Control, Emit, NativeConfig, NativeEvent, Option } from '../contracts/native.ts'

export type Row = Record<string, any>

const MAX_STDERR_TAIL = 4096

export function secretsFromConfig(cfg: Pick<NativeConfig, 'auth' | 'redactSecrets'>): string[] {
  const list: string[] = []
  if (cfg.auth?.secret) list.push(cfg.auth.secret)
  if (cfg.redactSecrets?.length) {
    for (const item of cfg.redactSecrets) {
      if (item && !list.includes(item)) list.push(item)
    }
  }
  return list
}

export function scrubSecrets(text: string, secrets?: readonly string[]): string {
  if (!text) return text
  let out = text
  if (secrets?.length) {
    for (const raw of secrets) {
      const secret = raw?.trim()
      if (!secret || secret.length < 4) continue
      out = out.replaceAll(secret, '[REDACTED]')
      if (secret.length >= 8) {
        const encoded = encodeURIComponent(secret)
        if (encoded !== secret) out = out.replaceAll(encoded, '[REDACTED]')
        const b64 = Buffer.from(secret, 'utf8').toString('base64')
        if (b64 !== secret) out = out.replaceAll(b64, '[REDACTED]')
      }
    }
  }
  return out
    .replace(/(Bearer\s+)[A-Za-z0-9._~+/=-]{8,}/gi, '$1[REDACTED]')
    .replace(/\b(?:sk|rk|pk)-[A-Za-z0-9_-]{12,}\b/g, '[REDACTED]')
    .replace(/\bAIza[A-Za-z0-9_-]{20,}\b/g, '[REDACTED]')
    .replace(/(x-(?:goog-)?api-key\s*[:=]\s*)\S+/gi, '$1[REDACTED]')
}

export function scrubError(err: unknown, secrets?: readonly string[]): Error {
  if (err instanceof Error) {
    const cleaned = scrubSecrets(err.message, secrets)
    if (cleaned === err.message) return err
    const copy = new Error(cleaned)
    copy.name = err.name
    if ('code' in err && (err as { code?: unknown }).code !== undefined) {
      ;(copy as { code?: unknown }).code = (err as { code?: unknown }).code
    }
    if ('status' in err && (err as { status?: unknown }).status !== undefined) {
      ;(copy as { status?: unknown }).status = (err as { status?: unknown }).status
    }
    return copy
  }
  return new Error(scrubSecrets(String(err), secrets))
}

export function mergeAuthModelsControl(controls: Control[], authModels?: readonly string[]): Control[] {
  if (!authModels?.length) return controls
  const extra: Option[] = authModels
    .map((m) => m.trim())
    .filter(Boolean)
    .map((id) => ({ id, label: id }))
  if (!extra.length) return controls
  const idx = controls.findIndex((c) => c.id === 'model' || c.category === 'model')
  if (idx < 0) {
    return [
      { id: 'model', label: '模型', category: 'model', scope: 'session', source: 'config', options: extra },
      ...controls,
    ]
  }
  const existing = controls[idx]!
  const seen = new Set(extra.map((o) => o.id))
  const merged = [...extra, ...existing.options.filter((o) => !seen.has(o.id))]
  return controls.map((c, i) => (i === idx ? { ...c, options: merged } : c))
}

function quoteCmdArg(arg: string): string {
  if (/[\r\n\0]/.test(arg)) {
    throw new Error('命令参数包含非法控制字符')
  }
  return `"${arg.replaceAll('"', '""')}"`
}

export function resolveSpawn(
  command: string,
  args: string[],
): { file: string; args: string[]; windowsVerbatimArguments: boolean } {
  if (process.platform === 'win32' && /\.(?:cmd|bat)$/i.test(command)) {
    const cmdLine = `"${[command, ...args].map(quoteCmdArg).join(' ')}"`
    return {
      file: process.env.ComSpec || 'cmd.exe',
      args: ['/d', '/s', '/c', cmdLine],
      windowsVerbatimArguments: true,
    }
  }
  return { file: command, args, windowsVerbatimArguments: false }
}

function killTree(pid: number | undefined, fallback: () => void): void {
  if (process.platform === 'win32' && pid) {
    execFile('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true }, () => {
      fallback()
    })
    return
  }
  fallback()
}

export function help(cfg: NativeConfig, args: string[]): Promise<string> {
  const { command, cwd, env, signal } = cfg
  const target = resolveSpawn(command, args)
  return new Promise((resolve) => {
    execFile(
      target.file,
      target.args,
      {
        cwd,
        env,
        signal,
        windowsHide: true,
        windowsVerbatimArguments: target.windowsVerbatimArguments,
        timeout: 8000,
        encoding: 'utf8',
      },
      (error, out, err) => resolve(error ? '' : `${out}\n${err}`),
    )
  })
}

// Each pipe owns only the process it started. Never kill by executable or directory.
export function pipe(cfg: NativeConfig, args: string[], receive: (msg: Row) => void) {
  cfg.signal.throwIfAborted()
  const target = resolveSpawn(cfg.command, args)
  const child = spawn(target.file, target.args, {
    cwd: cfg.cwd,
    env: cfg.env,
    windowsHide: true,
    windowsVerbatimArguments: target.windowsVerbatimArguments,
    stdio: 'pipe',
  })
  const lines = createInterface({ input: child.stdout, crlfDelay: Infinity })
  const { promise: done, resolve } = Promise.withResolvers<Error>()
  const exits = Promise.withResolvers<void>()
  let stopped = false
  let error: Error | undefined
  let stderrTail = ''
  const redact = secretsFromConfig(cfg)

  function fail(err: Error) {
    if (error) return
    error = scrubError(err, redact)
    resolve(error)
    void close()
  }

  child.stderr.on('data', (chunk: Buffer | string) => {
    stderrTail = (stderrTail + chunk.toString()).slice(-MAX_STDERR_TAIL)
  })
  child.on('error', fail)
  child.stdin.on('error', fail)
  lines.on('error', fail)
  lines.on('line', (line) => {
    let value: unknown
    try {
      value = JSON.parse(line)
    } catch {
      return // Some CLIs print startup diagnostics here
    }
    if (!stopped && value && typeof value === 'object') {
      try {
        receive(value as Row)
      } catch (err) {
        fail(err instanceof Error ? err : Error(String(err)))
      }
    }
  })

  child.once('close', (code, signal) => {
    cfg.signal.removeEventListener('abort', close)
    exits.resolve()
    const tail = scrubSecrets(stderrTail.trim(), redact)
    const detail = tail ? `: ${tail.slice(-500)}` : ''
    fail(Error(`原生程序已退出 (${signal ?? code})${detail}`))
  })

  function write(packet: Row) {
    if (stopped || !child.stdin.writable) throw error ?? Error('原生程序连接已断开')
    child.stdin.write(`${JSON.stringify(packet)}\n`)
  }

  async function close() {
    if (!stopped) {
      stopped = true
      child.stdin.end()
      await Promise.race([exits.promise, delay(2000, undefined, { ref: false })])
      if (child.exitCode === null && child.signalCode === null) {
        killTree(child.pid, () => {
          if (child.exitCode === null && child.signalCode === null) child.kill()
        })
      }
    }
    await exits.promise
  }

  cfg.signal.addEventListener('abort', close, { once: true })
  return { write, close, done }
}

export const EFFORT_ORDER = ['off', 'none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'persistent'] as const

const PROBE_CWD_SYM = Symbol.for('tycho.probeCwd')

export function withProbeCwd<T extends object>(target: T, cwd?: string): T {
  if (!cwd) return target
  return Object.defineProperty({ ...target }, PROBE_CWD_SYM, { value: cwd, enumerable: false })
}

export function probeCwdOf(target: unknown): string | undefined {
  if (!target || typeof target !== 'object') return undefined
  const val = (target as Record<symbol, unknown>)[PROBE_CWD_SYM]
  return typeof val === 'string' && val ? val : undefined
}

export function menuOrder(options: Option[]): Option[] {
  const rank = (x: Option) => {
    if (x.id === '') return -1
    const idx = EFFORT_ORDER.indexOf(x.id.toLowerCase() as (typeof EFFORT_ORDER)[number])
    return idx >= 0 ? idx : EFFORT_ORDER.length
  }
  return options.slice().sort((a, b) => rank(a) - rank(b))
}

// Only live, owner-local request handles can be answered. The public id never
// contains the provider id, which can be recycled after a process restart.
export function prompts(emit: Emit) {
  const active = new Map<string, { key: unknown; options: Option[]; reply: (choice: string, value?: unknown) => void }>()

  function forget(key?: unknown) {
    for (const [request, entry] of active) {
      if (key === undefined || key === entry.key) {
        active.delete(request)
        emit({ type: 'resolved', request })
      }
    }
  }

  function ask(
    key: unknown,
    text: string,
    detail: unknown,
    options: Option[],
    reply: (choice: string, value?: unknown) => void,
  ) {
    forget(key)
    const request = randomUUID()
    active.set(request, { key, options, reply })
    emit({ type: 'request', request, text, detail, options })
  }

  async function respond(request: string, choice: string, value?: unknown) {
    const entry = active.get(request)
    if (!entry || !entry.options.some((x) => x.id === choice)) {
      throw Error('申请或选项已失效')
    }
    entry.reply(choice, value)
    forget(entry.key)
  }

  return { ask, forget, respond }
}

export function turns(emit: Emit) {
  let id: string | undefined
  let seen = false

  function post(e: NativeEvent) {
    emit({ ...e, id, turn: id })
  }
  const questions = prompts(post)

  function start() {
    if (!seen) {
      seen = true
      post({ type: 'ack' })
      post({ type: 'start' })
    }
  }

  function begin(inputId: string) {
    if (id) throw Error('原生回合仍在运行')
    id = inputId
    seen = false
  }

  function finish(state: string, detail?: unknown) {
    questions.forget()
    post({ type: 'end', state, detail })
    id = undefined
  }

  function reset() {
    questions.forget()
    id = undefined
  }

  return {
    get active() {
      return Boolean(id)
    },
    begin,
    start,
    post,
    finish,
    reset,
    ...questions,
  }
}
