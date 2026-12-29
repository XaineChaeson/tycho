import { execFile } from 'node:child_process'
import { chmod, lstat, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { userInfo } from 'node:os'
import { dirname } from 'node:path'
import { promisify } from 'node:util'
import { ensure, uid } from '../contracts/errors.ts'
import { locateDriverExecutable } from './driver-updater.ts'

const execFileAsync = promisify(execFile)

export type DetectedDriverProfile = {
  id: string
  adapter: string
  label: string
  command: string
}

const DEFAULT_DRIVER_SPECS: readonly DetectedDriverProfile[] = [
  { id: 'codex', adapter: 'codex', label: 'Codex', command: 'codex' },
  { id: 'claude', adapter: 'claude', label: 'Claude Code', command: 'claude' },
  { id: 'agy', adapter: 'agy', label: 'Antigravity', command: 'agy' },
  { id: 'dsh', adapter: 'dsh', label: 'DeepSeek Harness', command: 'dsh' },
]

export function detectDefaultDrivers(env: NodeJS.ProcessEnv = process.env): DetectedDriverProfile[] {
  const detected: DetectedDriverProfile[] = []
  for (const spec of DEFAULT_DRIVER_SPECS) {
    if (locateDriverExecutable(spec.command, env)) {
      detected.push({ ...spec })
    }
  }
  return detected
}

async function restrictWindowsAcl(filePath: string): Promise<void> {
  if (process.platform !== 'win32') return
  let user: string
  try {
    user = userInfo().username
  } catch {
    return
  }
  if (!user) return
  try {
    await execFileAsync(
      'icacls',
      [filePath, '/inheritance:r', '/grant:r', `${user}:(R,W)`],
      { windowsHide: true, timeout: 5_000 },
    )
  } catch {
    // Best-effort hardening when icacls is unavailable.
  }
}

export async function atomicWriteSecure(filePath: string, content: string, expected?: string): Promise<void> {
  await mkdir(dirname(filePath), { recursive: true, mode: 0o700 })
  const temp = `${filePath}.tmp-${uid()}`
  try {
    await writeFile(temp, content, { encoding: 'utf8', mode: 0o600, flag: 'wx' })
    await chmod(temp, 0o600).catch(() => {})
    if (expected !== undefined) {
      ensure(
        (await lstat(filePath)).isFile() && (await readFile(filePath, 'utf8')) === expected,
        '节点配置已变更，请重启节点后重试',
        409,
        'NODE_CONFIG_CONFLICT',
      )
    }
    await rename(temp, filePath)
    await chmod(filePath, 0o600).catch(() => {})
    await restrictWindowsAcl(filePath)
  } finally {
    await rm(temp, { force: true }).catch(() => {})
  }
}

export type NodeConfigWriter = {
  saveDriverCommand: (id: string, previous: string, command: string) => Promise<void>
  saveFolders: (nextFolders: string[]) => Promise<void>
}

// Serialized atomic `node.json` writer shared across driver updates and folder edits
// so runtime discovery fields never bleed into `node.json` and concurrent edits never race.
export function createNodeConfigWriter(filePath: string, initialSource: string): NodeConfigWriter {
  let source = initialSource
  let chain: Promise<void> = Promise.resolve()

  const serialize = (fn: () => Promise<void>): Promise<void> => {
    const run = chain.then(fn)
    chain = run.catch(() => {})
    return run
  }

  return {
    saveDriverCommand(id: string, previous: string, command: string) {
      return serialize(async () => {
        const config = JSON.parse(source) as { drivers?: Array<{ id: string; command: string }> }
        const matches = (config.drivers ?? []).filter((d) => d.id === id)
        ensure(matches.length === 1 && matches[0]!.command === previous, '工具配置已变更或编号重复')
        matches[0]!.command = command
        const next = `${JSON.stringify(config, null, 2)}\n`
        await atomicWriteSecure(filePath, next, source)
        source = next
      })
    },
    saveFolders(nextFolders: string[]) {
      return serialize(async () => {
        ensure(
          Array.isArray(nextFolders) && nextFolders.length > 0 && nextFolders.every((p) => typeof p === 'string' && p.length > 0),
          '至少保留一个已登记工作目录',
          400,
          'INVALID_FOLDERS',
        )
        const config = JSON.parse(source) as { folders?: string[] }
        config.folders = [...nextFolders]
        const next = `${JSON.stringify(config, null, 2)}\n`
        await atomicWriteSecure(filePath, next, source)
        source = next
      })
    },
  }
}

export function driverCommandWriter(filePath: string, initialSource: string) {
  return createNodeConfigWriter(filePath, initialSource).saveDriverCommand
}
