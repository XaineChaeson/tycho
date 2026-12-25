import { execFile, spawn, type ChildProcess } from 'node:child_process'
import { readdir, realpath, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { stripVTControlCharacters } from 'node:util'
import { ensure, required, uid } from '../contracts/errors.ts'
import type { InstalledDriver } from '../contracts/native.ts'
import { getAdapter } from '../drivers/registry.ts'
import { resolveSpawn } from '../drivers/stdio.ts'
import { discover, signInArgs } from '../modules/identity/discover.ts'
import { configureGateway } from '../modules/identity/gateway.ts'
import { provider } from '../modules/identity/groups.ts'
import { inside } from '../util/path.ts'
import type { Installed, NodeConfig } from './node.ts'

type LoginAttempt = {
  driver: string
  state: string
  text: string
  url?: string
  until: number
  child?: ChildProcess
}

function withRuntimeEnv(driver: Installed): InstalledDriver {
  return {
    ...driver,
    env: driver.env ? { ...process.env, ...driver.env } : undefined,
  }
}

async function resolveRegisteredCwd(folders: string[], cwd: string | undefined): Promise<string | undefined> {
  if (!cwd) return undefined
  const target = await realpath(cwd)
  const roots = await Promise.all(folders.map((folder) => realpath(folder)))
  ensure(
    roots.some((root) => inside(root, target)),
    '只能访问已登记工作目录',
    403,
  )
  return target
}

function serializeLogin(attempt: LoginAttempt) {
  const { child: _child, ...publicState } = attempt
  return publicState
}

function terminateChild(child: ChildProcess | undefined): void {
  if (!child || child.exitCode !== null || child.signalCode !== null) return
  if (process.platform === 'win32' && child.pid) {
    execFile('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true }, () => {
      if (child.exitCode === null && child.signalCode === null) child.kill()
    })
    return
  }
  child.kill()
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

    if (op === 'list_threads') {
      const payload = JSON.parse(arg) as { driver?: string; cwd?: string; limit?: number }
      const driverId = required(payload.driver, '工具')
      const installed = cfg.drivers.find((d) => d.id === driverId)
      ensure(installed, '机器没有该工具', 404)
      const cwd = await resolveRegisteredCwd(cfg.folders, payload.cwd)
      const limit =
        payload.limit === undefined ? undefined : Math.max(1, Math.min(200, Math.floor(Number(payload.limit) || 20)))
      const adapter = getAdapter(provider(installed))
      if (!adapter?.listThreads) return []
      return adapter.listThreads(withRuntimeEnv(installed), cwd, limit)
    }

    if (op === 'preview_thread') {
      const payload = JSON.parse(arg) as { driver?: string; threadId?: string; cwd?: string; limit?: number }
      const driverId = required(payload.driver, '工具')
      const threadId = required(payload.threadId, '原生会话编号')
      const installed = cfg.drivers.find((d) => d.id === driverId)
      ensure(installed, '机器没有该工具', 404)
      const cwd = await resolveRegisteredCwd(cfg.folders, payload.cwd)
      const limit =
        payload.limit === undefined ? undefined : Math.max(1, Math.min(200, Math.floor(Number(payload.limit) || 20)))
      const adapter = getAdapter(provider(installed))
      if (!adapter?.previewThread) return null
      return adapter.previewThread(withRuntimeEnv(installed), threadId, cwd, limit)
    }

    if (op === 'reprobe_drivers') {
      const targetId = arg.trim()
      const targets = targetId ? cfg.drivers.filter((d) => d.id === targetId) : cfg.drivers
      ensure(targets.length > 0 || !targetId, '机器没有该工具', 404)
      await Promise.all(
        targets.map(async (driver) => {
          if (driver.gateway) configureGateway(driver)
          const discovered = await discover(withRuntimeEnv(driver)).catch(() => ({ available: false }))
          Object.assign(
            driver,
            {
              account: driver.gateway ? driver.account : undefined,
              identity: undefined,
              login: undefined,
              version: undefined,
              plan: undefined,
              note: undefined,
              available: undefined,
            },
            discovered,
          )
        }),
      )
      this.onChange()
      return cfg.drivers.map(({ id, label, adapter, version, login, account, identity, plan, note, available, gateway }) => ({
        id,
        label,
        adapter,
        version,
        login,
        account,
        identity,
        plan,
        note,
        available,
        gateway,
      }))
    }

    const now = Date.now()
    for (const [key, state] of this.logins) {
      if (state.until < now) {
        terminateChild(state.child)
        this.logins.delete(key)
      }
    }

    if (op === 'loginStatus') {
      const login = this.logins.get(arg)
      ensure(login, '登录请求已过期')
      return serializeLogin(login)
    }

    if (op === 'cancel_sign_in') {
      const login = this.logins.get(arg)
      ensure(login, '登录请求已过期', 404)
      if (login.state === 'waiting') {
        terminateChild(login.child)
        delete login.url
        delete login.child
        login.state = 'cancelled'
        login.text = '登录已取消'
      }
      return { ok: true, id: arg, state: login.state }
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

    const target = resolveSpawn(driver.command, args)
    const child = spawn(target.file, target.args, {
      env: driver.env ? { ...process.env, ...driver.env } : undefined,
      cwd: tmpdir(),
      windowsHide: true,
      windowsVerbatimArguments: target.windowsVerbatimArguments,
      timeout: 540_000,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    state.child = child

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
      delete state.child
      state.state = success ? 'completed' : 'failed'
      state.text = success ? '原生登录已完成，请刷新账号列表' : '登录未完成，请在执行机核对'
      if (success) {
        const discovered = await discover(withRuntimeEnv(driver)).catch(() => ({ available: false }))
        Object.assign(driver, { account: undefined, identity: undefined, login: undefined }, discovered)
        this.onChange()
      }
    }
    child.on('error', () => void ended(false))
    child.on('close', (code) => void ended(code === 0))
    return { id }
  }
}
