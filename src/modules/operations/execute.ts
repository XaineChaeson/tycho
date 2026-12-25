import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { lstat, realpath } from 'node:fs/promises'
import { userInfo } from 'node:os'
import { isAbsolute, join, relative } from 'node:path'
import { stripVTControlCharacters } from 'node:util'
import { ensure, required } from '../../contracts/errors.ts'
import type { NodeConfig } from '../../node/node.ts'
import { openOpsStore, type OpsReceiptRecord } from '../../store/store.ts'

export type Action = {
  machine_id: string
  user: string
  name: string
  platform: string
  cwd: string
  command?: string
  argv?: string[]
  stdin?: string
}

export type Result = {
  state: 'completed' | 'unknown' | 'failed' | 'running'
  stdout?: string
  stderr?: string
  exit_code?: number
}

type Receipt = OpsReceiptRecord<Result>

export const digest = (input: Action): string =>
  createHash('sha256').update(JSON.stringify(input)).digest('hex')

export function validate(input: Action): void {
  const { command, argv, stdin } = input
  ensure((command !== undefined) !== (argv !== undefined), '请选择一条命令或一个参数数组。')
  if (command !== undefined) {
    required(command, '命令', 8192)
  } else {
    ensure(Array.isArray(argv) && argv.length > 0 && argv.length <= 128 && required(argv[0], '程序名'), '请指定程序和参数。')
  }
  for (const text of [
    input.machine_id,
    input.name,
    input.user,
    input.cwd,
    ...(argv ?? [command]),
    ...(stdin === undefined ? [] : [stdin]),
  ]) {
    ensure(
      typeof text === 'string' && text.length <= 8192 && !/[\0-\x08\x0b-\x1f\x7f-\x9f\p{Cf}\u2028\u2029]/u.test(text),
      '操作中存在无法显示的字符或参数过长。',
    )
  }
  ensure(Buffer.byteLength(JSON.stringify(input)) <= 24 * 1024, '操作过长。')
}

function runAction(action: Action): Promise<Result> {
  const [file, ...args] =
    action.argv ??
    (process.platform === 'win32'
      ? [
          join(process.env.SystemRoot!, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
          '-NoLogo',
          '-NonInteractive',
          '-NoProfile',
          '-Command',
          action.command!,
        ]
      : ['/bin/sh', '-c', action.command!])

  const env = Object.fromEntries(
    ['PATH', 'PATHEXT', 'SystemRoot', 'WINDIR', 'TEMP', 'TMP', 'TMPDIR', 'HOME', 'USER', 'USERPROFILE', 'LANG', 'LC_ALL'].map(
      (k) => [k, process.env[k]],
    ),
  )

  return new Promise<Result>((resolve) => {
    const processHandle = execFile(
      file,
      args,
      {
        cwd: action.cwd,
        env,
        windowsHide: true,
        shell: false,
        encoding: 'utf8',
        maxBuffer: 65536,
        timeout: 30_000,
        killSignal: 'SIGKILL',
      },
      (error, stdout, stderr) => {
        const exit = error ? error.code : 0
        const output = {
          stdout: stripVTControlCharacters(stdout ?? ''),
          stderr: stripVTControlCharacters(stderr ?? ''),
        }
        if (typeof exit === 'number') resolve({ ...output, state: 'completed', exit_code: exit })
        else if (exit === 'ENOENT' || exit === 'EACCES') resolve({ state: 'failed', stderr: '无法启动指定程序。' })
        else resolve({ ...output, state: 'unknown' })
      },
    )
    processHandle.stdin?.on('error', () => {})
    processHandle.stdin?.end(action.stdin)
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
  const store = openOpsStore(join(cfg.data, 'operations.db'))
  try {
    const lookup = () => {
      const old = store.getReceipt<Result>(id)
      if (old) ensure(old.digest === hash, '原操作内容与本次不符。', 409)
      return old
    }
    const prior = lookup()
    if (prior || read) return prior ?? null
    ensure(action && digest(action) === hash, '操作内容发生变化。')
    validate(action)
    const { cwd } = action
    ensure(
      action.machine_id === cfg.id &&
        action.platform === process.platform &&
        action.name === cfg.name &&
        action.user === userInfo().username,
      '执行身份已改变。',
    )
    ensure(
      cfg.folders.includes(cwd) &&
        isAbsolute(cwd) &&
        (await lstat(cwd)).isDirectory() &&
        relative(cwd, await realpath(cwd)) === '',
      '目标目录不在登记范围内。',
    )
    const saveReceipt = (result: Result) => store.putReceipt({ id, digest: hash, result, at: Date.now() })
    const saved = store.write(() => {
      const old = lookup()
      if (!old) saveReceipt({ state: 'unknown' })
      return old
    })
    if (saved) return saved
    return saveReceipt(await runAction(action))
  } finally {
    store.close()
  }
}
