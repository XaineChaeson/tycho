import { execFile, spawn, type ChildProcess } from 'node:child_process'
import { createHash } from 'node:crypto'
import { statSync } from 'node:fs'
import { lstat, mkdir, readdir, realpath, rename, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, isAbsolute, join } from 'node:path'
import { stripVTControlCharacters } from 'node:util'
import { Fault, ensure, required, uid } from '../contracts/errors.ts'
import type { Driver } from '../contracts/api.ts'
import type { Control, DiscoverResult, InstalledDriver, ManagedAuthRuntime, NativeCommand } from '../contracts/native.ts'
import type {
  DriverUpdateRunRequest,
  DriverUpdateStatusRequest,
  ProbeCommandsRequest,
  ProbeControlsRequest,
} from '../contracts/protocol.ts'
import { cliPrefix } from '../drivers/acp.ts'
import { getAdapter } from '../drivers/registry.ts'
import { resolveSpawn, withProbeCwd } from '../drivers/stdio.ts'
import { discover, signInArgs, signOutArgs } from '../modules/identity/discover.ts'
import { configureGateway } from '../modules/identity/gateway.ts'
import { provider } from '../modules/identity/groups.ts'
import { inside } from '../util/path.ts'
import { driverFreshnessSignature, healDshDriver, resolveDriverPath, type DshCandidateOptions } from './driver-paths.ts'
import { toPublicDriver } from './link.ts'
import {
  executeDriverUpdate,
  locateDriverExecutable,
  readDriverUpdateReceipt,
  resolveDriverUpdatePlan,
  resolveDriverUpdatePlanInternal,
  type CommandRunner,
  type PlanResolveOptions,
} from './driver-updater.ts'
import type { Installed, NodeConfig } from './node.ts'

export type InspectorHooks = {
  appRoot?: string
  isNodeBusy?: () => boolean
  canSelfUpdate?: () => boolean
  onSelfUpdateStart?: () => void
  onSelfUpdateEnd?: (restarting: boolean) => void
  isDriverBusy?: (driverId: string) => boolean
  isFolderBusy?: (folderPath: string) => boolean
  onFolderRemoved?: (folderPath: string) => void
  retireIdleDriverSessions?: (driverId: string) => Promise<void>
  onDriverUpdateStart?: (driverId: string) => void
  onDriverUpdateEnd?: (driverId: string) => void
  updateRunner?: CommandRunner
  updatePlanOpts?: PlanResolveOptions
  dshCandidateOpts?: DshCandidateOptions
}

const CONTROLS_CACHE_TTL_MS = 60_000
const COMMANDS_CACHE_TTL_MS = 30_000
const CONFIG_ENV_KEYS = ['DSH_HOME', 'CODEX_HOME', 'CLAUDE_CONFIG_DIR', 'OPENAI_BASE_URL', 'ANTHROPIC_BASE_URL', 'GOOGLE_GEMINI_BASE_URL', 'DEEPSEEK_BASE_URL', 'HOME', 'USERPROFILE'] as const

const hasModelCatalog = (controls: Control[] | undefined): boolean =>
  Boolean(controls?.some((c) => (c.category === 'model' || c.id === 'model') && c.options.length > 0))

function controlsCacheKeyOf(driver: Installed, canonicalCwd: string): string {
  const runtimeEnv = driver.env ? { ...process.env, ...driver.env } : process.env
  const exe = locateDriverExecutable(driver.command, runtimeEnv)
  let binSig = exe ?? driver.command
  if (exe) {
    try {
      const st = statSync(exe)
      binSig += `:${Math.trunc(st.mtimeMs)}:${st.size}`
    } catch { /* ignore */ }
  }
  const envSig = CONFIG_ENV_KEYS.map((k) => `${k}=${driver.env?.[k] ?? ''}`).join(';')
  const cfgGen = createHash('sha256')
    .update(JSON.stringify([binSig, driver.version ?? '', driver.args ?? [], driver.gateway?.origin ?? '', driver.gateway?.model ?? '', envSig]))
    .digest('hex')
    .slice(0, 16)
  const loginIdentity = `${driver.login ?? ''}:${driver.identity ?? ''}:${driver.account ?? ''}`
  return `${driver.id}\0${cfgGen}\0${loginIdentity}\0${canonicalCwd}`
}

function stripCatalogControls(controls: Control[] | undefined): Control[] | undefined {
  if (!controls?.length) return controls
  return controls.map((control) => {
    const { current: _c, actual: _a, ...rest } = control
    return rest
  })
}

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

const SAFE_DIR_NAME =
  /^(?!\.{1,2}$)(?!(?:con|prn|aux|nul|lpt\d|com\d)(?:\..*)?$)[^\x00-\x1f\\/:*?"<>|\uFFFD]+$/i

function assertSafeDirName(name: string): string {
  const cleaned = required(name, '目录名称', 180).trim()
  ensure(cleaned.length > 0 && !/[ .]$/.test(cleaned) && SAFE_DIR_NAME.test(cleaned), '目录名称无效', 400)
  return cleaned
}

async function resolveRegisteredRoots(folders: string[]): Promise<string[]> {
  const settled = await Promise.all(
    folders.map(async (folder) => {
      try {
        return await realpath(folder)
      } catch {
        return null
      }
    }),
  )
  return settled.filter((r): r is string => r !== null)
}

async function resolveRegisteredCwd(folders: string[], cwd: string | undefined): Promise<string | undefined> {
  if (!cwd) return undefined
  const target = await realpath(cwd)
  const roots = await resolveRegisteredRoots(folders)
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
  hooks?: InspectorHooks
  logins = new Map<string, LoginAttempt>()
  controlsCache = new Map<string, { controls: Control[]; until: number }>()
  commandsCache = new Map<string, { commands: NativeCommand[]; until: number }>()
  updatingDrivers = new Set<string>()
  updatingLockKeys = new Set<string>()
  activeUpdates = new Map<string, Promise<unknown>>()
  private driverUpdateGen = new Map<string, number>()
  private selfUpdating = false
  private folderQueue: Promise<unknown> = Promise.resolve()

  constructor(onChange: () => void, hooks?: InspectorHooks) {
    this.onChange = onChange
    this.hooks = hooks
  }

  get isSelfUpdating(): boolean {
    return this.selfUpdating
  }

  private serializeFolderOp<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.folderQueue.then(fn, fn)
    this.folderQueue = run.then(
      () => undefined,
      () => undefined,
    )
    return run
  }

  private clearControlsCache(driverId?: string): void {
    if (!driverId) {
      this.controlsCache.clear()
      return
    }
    const prefix = `${driverId}\0`
    for (const key of this.controlsCache.keys()) {
      if (key.startsWith(prefix)) this.controlsCache.delete(key)
    }
  }

  private clearCommandsCache(driverId?: string): void {
    if (!driverId) {
      this.commandsCache.clear()
      return
    }
    const prefix = `${driverId}\0`
    for (const key of this.commandsCache.keys()) {
      if (key.startsWith(prefix)) this.commandsCache.delete(key)
    }
  }

  private async refreshDriver(
    driver: Installed,
    defaultCwd?: string,
    saveDriverCommand?: NodeConfig['saveDriverCommand'],
    opts: { allowWhileUpdating?: boolean } = {},
  ): Promise<void> {
    const startGen = this.driverUpdateGen.get(driver.id) ?? 0
    const isSuperseded = (expectedCmd: string) =>
      expectedCmd !== driver.command ||
      (!opts.allowWhileUpdating && (this.updatingDrivers.has(driver.id) || (this.driverUpdateGen.get(driver.id) ?? 0) !== startGen))
    if (isSuperseded(driver.command)) return
    if (driver.gateway) configureGateway(driver)
    const canonicalCwd = defaultCwd ? await realpath(defaultCwd).catch(() => defaultCwd) : undefined
    const runtimeEnv = driver.env ? { ...process.env, ...driver.env } : process.env
    let runtime = withProbeCwd(withRuntimeEnv(driver), canonicalCwd)
    let resolvedPath = resolveDriverPath(driver.command, runtimeEnv, this.hooks?.dshCandidateOpts)
    let discovered: DiscoverResult = await discover(runtime).catch((): DiscoverResult => ({ available: false }))
    if (isSuperseded(runtime.command)) return // A concurrent update already started or switched executables.
    if (provider(driver) === 'dsh' && !this.updatingDrivers.has(driver.id)) {
      const healed = await healDshDriver({
        driver,
        currentResolvedPath: resolvedPath,
        currentDiscovered: discovered,
        runtimeEnv,
        discoverNext: (nextCommand) =>
          discover(withProbeCwd(withRuntimeEnv({ ...driver, command: nextCommand }), canonicalCwd)),
        saveDriverCommand,
        isStale: () => isSuperseded(runtime.command),
        opts: this.hooks?.dshCandidateOpts,
      })
      if (isSuperseded(runtime.command)) return
      if (healed.healed) {
        driver.command = healed.command
        runtime = withProbeCwd(withRuntimeEnv(driver), canonicalCwd)
        discovered = healed.discovered
      }
      resolvedPath = healed.resolvedPath
    }
    const adapter = getAdapter(provider(driver))
    let probedControls = discovered.controls
    if (discovered.available && adapter?.probeControls && discovered.probeStatus === undefined && !hasModelCatalog(probedControls)) {
      const probed = await adapter.probeControls(runtime, canonicalCwd).catch(() => undefined)
      if (probed?.length) probedControls = probed
    }
    let probedCommands = discovered.commands
    if (discovered.available && adapter?.probeCommands && !probedCommands?.length) {
      const probed = await adapter.probeCommands(runtime, canonicalCwd).catch(() => undefined)
      if (probed?.length) probedCommands = probed
    }
    if (isSuperseded(runtime.command)) return // A concurrent update already started or switched executables.
    const controls = stripCatalogControls(probedControls)
    const canSignIn = discovered.canSignIn ?? Boolean(signInArgs(driver))
    const canSignOut = discovered.canSignOut ?? Boolean(signOutArgs(driver))
    const updatePlan = resolveDriverUpdatePlan(runtime, this.hooks?.updatePlanOpts)
    const finalResolvedPath = resolvedPath ?? discovered.resolvedPath
    Object.assign(
      driver,
      { account: driver.gateway ? driver.account : undefined, identity: undefined, login: undefined, version: undefined, resolvedPath: undefined, plan: undefined, note: undefined, usage: undefined, available: undefined, controls: undefined, commands: undefined, canSignIn: undefined, canSignOut: undefined, updatePlan: undefined, probeStatus: undefined, probeError: undefined },
      discovered,
      { resolvedPath: finalResolvedPath, controls, ...(probedCommands?.length ? { commands: probedCommands } : {}), canSignIn, canSignOut, updatePlan },
    )
    this.clearControlsCache(driver.id)
    this.clearCommandsCache(driver.id)
  }

  async reprobeDrivers(cfg: NodeConfig, targetId = '', opts: { quietIfUnchanged?: boolean } = {}): Promise<Driver[]> {
    const allTargets = targetId ? cfg.drivers.filter((d) => d.id === targetId) : cfg.drivers
    ensure(allTargets.length > 0 || !targetId, '机器没有该工具', 404)
    const targets = opts.quietIfUnchanged ? allTargets.filter((d) => !this.updatingDrivers.has(d.id)) : allTargets
    const before = opts.quietIfUnchanged ? driverFreshnessSignature(cfg.drivers) : ''
    await Promise.all(targets.map((driver) => this.refreshDriver(driver, cfg.folders[0], cfg.saveDriverCommand)))
    if (!opts.quietIfUnchanged || driverFreshnessSignature(cfg.drivers) !== before) {
      this.onChange()
    }
    return cfg.drivers.map(toPublicDriver)
  }

  async run(cfg: NodeConfig, op: string, arg: string, auth?: ManagedAuthRuntime): Promise<any> {
    if (op === 'operation') {
      const { execute } = await import('../modules/operations/execute.ts')
      return execute(cfg, arg)
    }

    if (op === 'control_op') {
      const { id, action, signal } = JSON.parse(arg) as { id: string; action?: 'cancel' | 'signal'; signal?: string }
      const { controlOp } = await import('../modules/operations/execute.ts')
      return controlOp(id, action ?? 'cancel', signal)
    }

    if (op === 'side_question') {
      const { runSideQuestionInspect } = await import('../drivers/side-question.ts')
      return runSideQuestionInspect(cfg, arg, auth)
    }

    if (op === 'self_update') {
      try {
        const payload = JSON.parse(arg) as { expectedBuildId?: string; expectedBundleSha256?: string }
        ensure(!this.selfUpdating, '节点正在执行自更新，请稍候', 409, 'NODE_BUSY')
        const driverUpdating = this.updatingDrivers.size > 0 || this.activeUpdates.size > 0
        ensure(!driverUpdating, '节点正在执行工具升级，请等待完成后重试', 409, 'NODE_BUSY')
        ensure(!this.hooks?.isNodeBusy?.(), '节点仍有在途对话任务，请等待完成后重试', 409, 'NODE_INFLIGHT')
        const appRoot = this.hooks?.appRoot ?? cfg.appRoot
        ensure(appRoot, '缺少节点程序根目录', 500, 'SELF_UPDATE_CONFIG_ERROR')
        if (this.hooks?.canSelfUpdate && !this.hooks.canSelfUpdate()) {
          throw new Fault('当前节点不支持在线自更新（开发仓库模式或未配置重启器）', 409, 'SELF_UPDATE_DISABLED_IN_DEV')
        }
        const expectedBuildId = required(payload.expectedBuildId, '目标构建标识', 64).trim()
        const expectedBundleSha256 = required(payload.expectedBundleSha256, '更新包校验和', 128).trim()
        this.selfUpdating = true
        this.hooks?.onSelfUpdateStart?.()
        let restarting = false
        try {
          const { applyNodeSelfUpdate } = await import('./self-update.ts')
          const result = await applyNodeSelfUpdate({
            appRoot,
            hostUrl: cfg.url,
            nodeId: cfg.id,
            nodeSecret: cfg.secret,
            expectedBuildId,
            expectedBundleSha256,
            assertIdle: () => {
              ensure(
                this.updatingDrivers.size === 0 && this.activeUpdates.size === 0,
                '节点正在执行工具升级，请等待完成后重试',
                409,
                'NODE_BUSY',
              )
              ensure(!this.hooks?.isNodeBusy?.(), '节点仍有在途对话任务，请等待完成后重试', 409, 'NODE_INFLIGHT')
            },
          })
          restarting = Boolean(result?.ok === true && result?.restarting)
          return result
        } finally {
          if (!restarting || !this.hooks?.canSelfUpdate?.()) {
            this.selfUpdating = false
          }
          this.hooks?.onSelfUpdateEnd?.(restarting)
        }
      } catch (err) {
        if (err instanceof Fault) {
          return { ok: false, status: err.status, code: err.code ?? 'SELF_UPDATE_FAILED', error: err.message }
        }
        return {
          ok: false,
          status: 500,
          code: 'SELF_UPDATE_FAILED',
          error: err instanceof Error ? err.message : '节点自更新失败',
        }
      }
    }

    if (op === 'manage_folders') {
      const payload = JSON.parse(arg) as { action?: string; path?: string }
      const action = payload.action
      ensure(action === 'add' || action === 'remove', '目录操作类型无效', 400, 'INVALID_ACTION')
      const rawPath = required(payload.path, '工作目录路径', 4000).trim()
      const sameFolder = (a: string, b: string) =>
        process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b

      return this.serializeFolderOp(async () => {
        if (action === 'add') {
          ensure(isAbsolute(rawPath), '请提供绝对路径', 400, 'INVALID_PATH')
          let resolved: string
          try {
            resolved = await realpath(rawPath)
          } catch {
            throw new Fault('目标目录不存在或无法访问', 404, 'DIR_NOT_FOUND')
          }
          const st = await stat(resolved).catch(() => null)
          ensure(st?.isDirectory(), '目标路径不是目录', 400, 'NOT_A_DIRECTORY')
          if (cfg.folders.some((f) => sameFolder(f, resolved))) {
            return { ok: true, folders: [...cfg.folders], path: resolved, changed: false }
          }
          const nextFolders = [...cfg.folders, resolved]
          if (cfg.saveFolders) await cfg.saveFolders(nextFolders)
          cfg.folders.splice(0, cfg.folders.length, ...nextFolders)
          this.onChange()
          return { ok: true, folders: [...cfg.folders], path: resolved, changed: true }
        }

        const resolved = await realpath(rawPath).catch(() => rawPath)
        const idx = cfg.folders.findIndex((f) => sameFolder(f, rawPath) || sameFolder(f, resolved))
        ensure(idx >= 0, '工作目录未登记', 404, 'FOLDER_NOT_FOUND')
        ensure(cfg.folders.length > 1, '至少保留一个已登记工作目录', 409, 'LAST_FOLDER_REQUIRED')
        const target = cfg.folders[idx]!
        ensure(!this.hooks?.isFolderBusy?.(target), '该目录仍有正在执行的任务，无法移除', 409, 'FOLDER_INFLIGHT')
        const nextFolders = cfg.folders.filter((_, i) => i !== idx)
        if (cfg.saveFolders) await cfg.saveFolders(nextFolders)
        cfg.folders.splice(0, cfg.folders.length, ...nextFolders)
        this.hooks?.onFolderRemoved?.(target)
        this.onChange()
        return { ok: true, folders: [...cfg.folders], path: target, changed: true }
      })
    }

    if (op === 'sign_out' || op === 'logout') {
      let driverId = arg.trim()
      if (driverId.startsWith('{')) {
        const parsed = JSON.parse(driverId) as { driver?: string }
        driverId = required(parsed.driver, '工具')
      }
      driverId = required(driverId, '工具')
      const targetDriver = cfg.drivers.find((d) => d.id === driverId)
      ensure(targetDriver, '机器没有该工具', 404, 'DRIVER_NOT_FOUND')
      const outArgs = signOutArgs(targetDriver)
      ensure(outArgs && outArgs.length > 0, '该工具不支持远程退出登录', 400, 'SIGN_OUT_UNSUPPORTED')
      ensure(!this.hooks?.isDriverBusy?.(targetDriver.id), '该工具正在运行对话或升级，请等待完成后重试', 409, 'DRIVER_BUSY')
      await this.hooks?.retireIdleDriverSessions?.(targetDriver.id)

      const fullArgs = [...cliPrefix(targetDriver.args), ...outArgs]
      const target = resolveSpawn(targetDriver.command, fullArgs)
      await new Promise<void>((resolve, reject) => {
        execFile(
          target.file,
          target.args,
          {
            cwd: tmpdir(),
            env: targetDriver.env ? { ...process.env, ...targetDriver.env } : undefined,
            timeout: 15_000,
            windowsHide: true,
            windowsVerbatimArguments: target.windowsVerbatimArguments,
            encoding: 'utf8',
          },
          (err, stdout, stderr) => {
            if (!err) return resolve()
            const detail = stripVTControlCharacters(stderr || stdout || err.message).trim().slice(-240)
            reject(new Fault(detail || '退出登录失败', 502, 'SIGN_OUT_FAILED'))
          },
        )
      })
      await this.refreshDriver(targetDriver, cfg.folders[0], cfg.saveDriverCommand)
      this.onChange()
      return {
        ok: true,
        driver: {
          id: targetDriver.id,
          login: targetDriver.login,
          account: targetDriver.account,
          identity: targetDriver.identity,
          canSignIn: targetDriver.canSignIn,
          canSignOut: targetDriver.canSignOut,
        },
      }
    }

    if (op === 'sync_skills') {
      const payload = JSON.parse(arg) as {
        bundles: import('./skills-sync.ts').SkillBundleItem[]
        opts?: { targetDirs?: string[]; homeProjection?: 'manage' | 'none' }
      }
      const { defaultSkillTargetDirs, syncSkillsOnNode } = await import('./skills-sync.ts')
      const hasAgy = cfg.drivers.some((d) => d.available !== false && provider(d) === 'agy')
      const effectiveOpts =
        payload.opts?.homeProjection === 'none' || payload.opts?.targetDirs
          ? payload.opts
          : { ...payload.opts, targetDirs: defaultSkillTargetDirs(undefined, undefined, { includeGemini: hasAgy }) }
      const result = syncSkillsOnNode(cfg.data, payload.bundles, effectiveOpts)
      this.clearCommandsCache()
      return result
    }

    if (op === 'rollback_skill') {
      const payload = JSON.parse(arg) as { slug: string; opts?: { targetDirs?: string[] } }
      const { rollbackSkillOnNode } = await import('./skills-sync.ts')
      const result = rollbackSkillOnNode(cfg.data, payload.slug, payload.opts)
      this.clearCommandsCache()
      return result
    }

    if (op === 'create_dir') {
      const payload = JSON.parse(arg) as { parent?: string; name?: string }
      const roots = await resolveRegisteredRoots(cfg.folders)
      ensure(roots.length > 0, '没有可用的已登记工作目录', 404)
      const parentRaw = payload.parent || roots[0]
      const parentReal = await realpath(required(parentRaw, '父目录'))
      ensure(roots.some((root) => inside(root, parentReal)), '只能在已登记目录内创建子目录', 403)
      const name = assertSafeDirName(payload.name ?? '')
      const target = join(parentReal, name)
      ensure(inside(parentReal, target), '目录路径越界', 403)
      const exists = await lstat(target).then(() => true, () => false)
      ensure(!exists, '同名目录或文件已存在', 409)
      await mkdir(target)
      return { path: await realpath(target), name }
    }

    if (op === 'rename_dir') {
      const payload = JSON.parse(arg) as { path?: string; newName?: string }
      const sourceReal = await realpath(required(payload.path, '目标目录'))
      const roots = await resolveRegisteredRoots(cfg.folders)
      const root = roots.find((candidate) => inside(candidate, sourceReal))
      ensure(root, '只能操作已登记目录内的子目录', 403)
      ensure(!roots.includes(sourceReal), '禁止重命名已登记根目录', 403)
      ensure((await lstat(sourceReal)).isDirectory(), '仅支持重命名目录', 400)
      const newName = assertSafeDirName(payload.newName ?? '')
      const target = join(dirname(sourceReal), newName)
      ensure(inside(root, target), '目标路径越界', 403)
      const exists = await lstat(target).then(() => true, () => false)
      ensure(!exists, '目标名称已存在', 409)
      await rename(sourceReal, target)
      return { oldPath: sourceReal, path: await realpath(target), name: newName }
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
      const roots = await resolveRegisteredRoots(cfg.folders)
      ensure(roots.length > 0, '没有可用的已登记工作目录', 404)
      let targetPath: string
      try {
        targetPath = await realpath(arg || roots[0]!)
      } catch {
        throw new Fault('目标目录不存在或无法访问', 404, 'DIR_NOT_FOUND')
      }
      const root = roots.find((candidate) => inside(candidate, targetPath))
      ensure(root, '只能查看已登记工作目录', 403)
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

    if (op === 'list_threads' || op === 'preview_thread') {
      const payload = JSON.parse(arg) as { driver?: string; threadId?: string; cwd?: string; limit?: number }
      const installed = cfg.drivers.find((d) => d.id === required(payload.driver, '工具'))
      ensure(installed, '机器没有该工具', 404)
      const cwd = await resolveRegisteredCwd(cfg.folders, payload.cwd)
      const limit = payload.limit === undefined ? undefined : Math.max(1, Math.min(200, Math.floor(Number(payload.limit) || 20)))
      const adapter = getAdapter(provider(installed))
      if (op === 'list_threads') return adapter?.listThreads ? adapter.listThreads(withRuntimeEnv(installed), cwd, limit) : []
      const threadId = required(payload.threadId, '原生会话编号')
      return adapter?.previewThread ? adapter.previewThread(withRuntimeEnv(installed), threadId, cwd, limit) : null
    }

    if (op === 'probe_controls') {
      const payload = JSON.parse(arg) as ProbeControlsRequest
      const driverId = required(payload.driver, '工具')
      const installed = cfg.drivers.find((d) => d.id === driverId)
      ensure(installed, '机器没有该工具', 404)
      const defaultRoot = cfg.folders[0] ? await realpath(cfg.folders[0]).catch(() => cfg.folders[0]) : undefined
      const cwd = payload.cwd ? await resolveRegisteredCwd(cfg.folders, payload.cwd) : defaultRoot
      const cacheKey = controlsCacheKeyOf(installed, cwd ?? '')
      const now = Date.now()
      const cached = this.controlsCache.get(cacheKey)
      if (cached && cached.until > now) {
        return cached.controls
      }
      const adapter = getAdapter(provider(installed))
      let controls = stripCatalogControls(installed.controls) ?? []
      if (adapter?.probeControls) {
        const probed = await adapter.probeControls(withRuntimeEnv(installed), cwd).catch(() => undefined)
        if (probed?.length) {
          controls = stripCatalogControls(probed) ?? []
        }
      }
      this.controlsCache.set(cacheKey, { controls, until: now + CONTROLS_CACHE_TTL_MS })
      if ((!payload.cwd || cwd === defaultRoot) && controls.length) {
        installed.controls = controls
      }
      return controls
    }

    if (op === 'probe_commands') {
      const payload = JSON.parse(arg) as ProbeCommandsRequest
      const driverId = required(payload.driver, '工具')
      const installed = cfg.drivers.find((d) => d.id === driverId)
      ensure(installed, '机器没有该工具', 404)
      const defaultRoot = cfg.folders[0] ? await realpath(cfg.folders[0]).catch(() => cfg.folders[0]) : undefined
      const cwd = payload.cwd ? await resolveRegisteredCwd(cfg.folders, payload.cwd) : defaultRoot
      const cacheKey = controlsCacheKeyOf(installed, cwd ?? '')
      const now = Date.now()
      if (!payload.forceReload) {
        const cached = this.commandsCache.get(cacheKey)
        if (cached && cached.until > now) {
          return cached.commands
        }
      }
      const adapter = getAdapter(provider(installed))
      let commands = installed.commands ?? []
      if (adapter?.probeCommands) {
        const probed = await adapter
          .probeCommands(withRuntimeEnv(installed), cwd, { forceReload: Boolean(payload.forceReload) })
          .catch(() => undefined)
        if (Array.isArray(probed)) {
          commands = probed
        }
      }
      this.commandsCache.set(cacheKey, { commands, until: now + COMMANDS_CACHE_TTL_MS })
      if ((!payload.cwd || cwd === defaultRoot) && commands.length) {
        installed.commands = commands
      }
      return commands
    }

    if (op === 'driver_update_status') {
      const payload = JSON.parse(arg) as DriverUpdateStatusRequest
      const attemptId = required(payload.attemptId, '升级任务编号', 128)
      return readDriverUpdateReceipt(cfg.data, attemptId) ?? { attemptId, status: 'unknown' }
    }

    if (op === 'driver_update_run') {
      const payload = JSON.parse(arg) as DriverUpdateRunRequest
      const attemptId = required(payload.attemptId, '升级任务编号', 128)
      const driverId = required(payload.driver, '工具')
      const installed = cfg.drivers.find((d) => d.id === driverId)
      ensure(installed, '机器没有该工具', 404)

      const existing = readDriverUpdateReceipt(cfg.data, attemptId)
      if (existing) return existing

      const runtime = withRuntimeEnv(installed)
      const resolved = resolveDriverUpdatePlanInternal(runtime, this.hooks?.updatePlanOpts)
      if (payload.planKey && resolved.plan.key !== payload.planKey) {
        throw new Fault('本地安装方式已变更，请先重新探测后再升级', 409, 'PLAN_MISMATCH')
      }
      if (!resolved.plan.supported) {
        return executeDriverUpdate({
          nodeDataDir: cfg.data,
          attemptId,
          installed: runtime,
          planKey: payload.planKey,
          beforeVersion: payload.beforeVersion ?? installed.version,
          planOpts: this.hooks?.updatePlanOpts,
          runner: this.hooks?.updateRunner,
        })
      }

      if (
        this.selfUpdating ||
        this.updatingDrivers.has(driverId) ||
        this.updatingLockKeys.has(resolved.lockKey) ||
        this.hooks?.isDriverBusy?.(driverId)
      ) {
        return {
          attemptId,
          driver: driverId,
          method: resolved.plan.method,
          planKey: resolved.plan.key,
          status: 'busy',
          busy: true,
          startedAt: Date.now(),
        }
      }

      this.updatingDrivers.add(driverId)
      this.driverUpdateGen.set(driverId, (this.driverUpdateGen.get(driverId) ?? 0) + 1)
      this.updatingLockKeys.add(resolved.lockKey)
      this.hooks?.onDriverUpdateStart?.(driverId)
      try {
        await this.hooks?.retireIdleDriverSessions?.(driverId)
      } catch {
        // best-effort retirement of idle handles
      }

      const { saveDriverCommand } = cfg
      const jobPromise = executeDriverUpdate({
        nodeDataDir: cfg.data,
        attemptId,
        installed: runtime,
        planKey: payload.planKey,
        beforeVersion: payload.beforeVersion ?? installed.version,
        planOpts: this.hooks?.updatePlanOpts,
        runner: this.hooks?.updateRunner,
        activateFallback: saveDriverCommand && (async (command, version) => {
          const candidate = { ...installed, command }
          await this.refreshDriver(candidate, cfg.folders[0], undefined, { allowWhileUpdating: true })
          ensure(candidate.available && candidate.version === version && candidate.probeStatus !== 'failed', '备用工具验证失败')
          ensure(!installed.login || candidate.login === true, '备用工具登录状态异常')
          await saveDriverCommand(driverId, installed.command, command)
          Object.assign(installed, candidate)
          try { this.onChange() } catch { /* Already committed. Reconnect sends the updated descriptor. */ }
        }),
        onAfterSuccess: async () => {
          await this.refreshDriver(installed, cfg.folders[0], cfg.saveDriverCommand, { allowWhileUpdating: true })
          this.onChange()
          return installed.version
        },
      }).finally(() => {
        this.updatingDrivers.delete(driverId)
        this.updatingLockKeys.delete(resolved.lockKey)
        this.activeUpdates.delete(attemptId)
        this.hooks?.onDriverUpdateEnd?.(driverId)
      })
      this.activeUpdates.set(attemptId, jobPromise)
      return (
        readDriverUpdateReceipt(cfg.data, attemptId) ?? {
          attemptId,
          driver: driverId,
          method: resolved.plan.method,
          planKey: resolved.plan.key,
          status: 'running',
          startedAt: Date.now(),
        }
      )
    }

    if (op === 'reprobe_drivers') {
      return this.reprobeDrivers(cfg, arg.trim())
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
