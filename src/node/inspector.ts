import { spawn } from 'node:child_process'
import { readdir, realpath, stat } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { stripVTControlCharacters } from 'node:util'
import { ensure, uid } from '../contracts/errors.ts'
import { discover, signInArgs } from '../modules/identity/discover.ts'
import { inside } from '../util/path.ts'
import type { NodeConfig } from './node.ts'

type LoginAttempt = {
  driver: string
  state: string
  text: string
  url?: string
  until: number
}

export class Inspector {
  onChange: () => void
  logins = new Map<string, LoginAttempt>()

  constructor(onChange: () => void) {
    this.onChange = onChange
  }

  async run(cfg: NodeConfig, op: string, arg: string): Promise<any> {
    if (op === 'operation') {
      const { execute } = await import('../modules/operations/execute.ts')
      return execute(cfg, arg)
    }

    if (op === 'capture' || op === 'activity' || op === 'prepare') {
      const { cwd, files, snapshot, id } = JSON.parse(arg)
      ensure(cfg.folders.includes(cwd), '只允许在登记目录进行移交')
      const git = await import('../modules/transfer/index.ts')
      if (op === 'activity') return git.activity(cwd)
      if (op === 'capture') return git.capture(cwd, files, 12 * 1024 * 1024)
      const result = await git.prepare(cwd, snapshot, id, 12 * 1024 * 1024)
      if (!cfg.folders.includes(result.path)) {
        cfg.folders.push(result.path)
      }
      return result
    }

    if (op === 'directories') {
      const targetPath = await realpath(arg || cfg.folders[0])
      const roots = await Promise.all(cfg.folders.map((folder) => realpath(folder)))
      const root = roots.find((candidate) => inside(candidate, targetPath))
      ensure(root, '只能查看已登记工作目录')
      const folders: string[] = []
      const files: Array<{ name: string; size: number }> = []
      for (const entry of (await readdir(targetPath, { withFileTypes: true })).slice(0, 2000)) {
        if (entry.isDirectory()) folders.push(entry.name)
        if (entry.isFile()) {
          const info = await stat(join(targetPath, entry.name)).catch(() => null)
          files.push({ name: entry.name, size: info?.size ?? 0 })
        }
      }
      return {
        path: targetPath,
        folders,
        files,
        parent: targetPath === root ? undefined : dirname(targetPath),
      }
    }

    const now = Date.now()
    for (const [key, state] of this.logins) {
      if (state.until < now) this.logins.delete(key)
    }

    if (op === 'loginStatus') {
      const login = this.logins.get(arg)
      ensure(login, '登录请求已过期')
      return login
    }

    const driver = cfg.drivers.find((item) => item.id === arg)
    const args = driver && signInArgs(driver)
    ensure(op === 'login' && driver && args, '该工具需在执行机的原生客户端登录')

    for (const [id, item] of this.logins) {
      if (item.driver === arg && item.state === 'waiting') return { id }
    }

    const id = uid()
    const state: LoginAttempt = {
      driver: arg,
      state: 'waiting',
      text: '请在执行机上完成原生登录',
      until: Date.now() + 600_000,
    }
    this.logins.set(id, state)

    const child = spawn(driver.command, args, {
      env: driver.env,
      cwd: cfg.folders[0],
      windowsHide: true,
      timeout: 540_000,
      stdio: ['ignore', 'pipe', 'pipe'],
    })

    const consume = (chunk: Buffer) => {
      const text = stripVTControlCharacters(chunk.toString())
      const link = text.match(/https:\/\/[^\s<>"']+/)?.[0]
      if (link) state.url = link
      const deviceCode = text.match(/\b[A-Z0-9]{4}-[A-Z0-9]{4}\b/)?.[0]
      if (deviceCode) state.text = `原生登录验证码 ${deviceCode}`
    }
    child.stdout.on('data', consume)
    child.stderr.on('data', consume)

    const ended = async (success: boolean) => {
      if (state.state !== 'waiting') return
      delete state.url
      state.state = success ? 'completed' : 'failed'
      state.text = success ? '原生登录已完成，请刷新账号列表' : '登录未完成，请在执行机核对'
      if (success) {
        const discovered = await discover(driver).catch(() => ({}))
        Object.assign(driver, { account: undefined, identity: undefined, login: undefined }, discovered)
        this.onChange()
      }
    }
    child.on('error', () => void ended(false))
    child.on('close', (code) => void ended(code === 0))
    return { id }
  }
}
