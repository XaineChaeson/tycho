import { randomBytes } from 'node:crypto'
import { existsSync, realpathSync, statSync } from 'node:fs'
import { mkdir, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { Fault, ensure, required } from '../contracts/errors.ts'
import type { Control, DiscoverResult } from '../contracts/native.ts'
import { TYCHO_PROTOCOL_VERSION, TYCHO_VERSION } from '../contracts/protocol.ts'
import { getAdapter } from '../drivers/registry.ts'
import { withProbeCwd } from '../drivers/stdio.ts'
import { AuthManager } from '../host/auth.ts'
import { Hub, stripControlSessionState } from '../host/hub.ts'
import { beginDrain, checkDrainComplete, route as maintenance } from '../host/maintenance.ts'
import { route as admin } from '../host/routes/inspect.ts'
import { Host, type Config } from '../host/server.ts'
import { applyDeltaToStagedLegacy, exportPostCutoverDelta, verifyDeltaBundle } from '../migration/delta.ts'
import { cancelActionCard, completeActionCard, startActionCard, type ActionCard } from '../modules/action-cards.ts'
import { backupRoute, createBackup, restoreBackup, runDoctor, verifyBackup } from '../modules/backup.ts'
import { route as continuity } from '../modules/continuity.ts'
import { Handoff, route as handoff } from '../modules/handoff.ts'
import * as accounts from '../modules/identity/index.ts'
import * as im from '../modules/im/index.ts'
import {
  installMcpConfig, removeMcpConfig, serveMcpStdio, serveWikiMcpStdio, statusMcpConfig,
  type McpConfigOptions, type McpHarness,
} from '../modules/mcp-cli.ts'
import * as mcp from '../modules/mcp.ts'
import * as operations from '../modules/operations/index.ts'
import { route as proposals } from '../modules/proposals.ts'
import { route as sideQuestion } from '../modules/side-question.ts'
import * as skills from '../modules/skills/index.ts'
import {
  allowedCloneRoots, checkout, commitChangedFiles, exclusive, historyWithFiles,
  location as wikiLocation, push as wikiPush, revertCommitFiles, save as wikiSave, snapshot as wikiSnapshot,
  type Vault,
} from '../modules/wiki/git.ts'
import * as wiki from '../modules/wiki/index.ts'
import { describe as describeWikiPage, markdown as validateWikiMd, summary as summarizeWikiPage } from '../modules/wiki/pages.ts'
import * as work from '../modules/work.ts'
import { healDshDriver, resolveDriverPath, type DshCandidateOptions } from '../node/driver-paths.ts'
import { resolveDriverUpdatePlan } from '../node/driver-updater.ts'
import { AgentNode, type Installed } from '../node/node.ts'
import { Store } from '../store/store.ts'
import { acquireLock, createNodeConfigWriter, pairNodeWithHost, readLock, releaseLock, stopDaemon, updateLock } from './pairing.ts'
import { installRelease, manageService, rollbackRelease, type ServiceAction, type ServicePlatform } from './service.ts'

type Profile = Omit<Installed, 'open' | 'env'> & { adapter: string; env?: NodeJS.ProcessEnv }
export type CliIo = {
  stdout?: (line: string) => void; stderr?: (line: string) => void
  stdin?: NodeJS.ReadableStream; stdoutStream?: NodeJS.WritableStream
  fetchImpl?: typeof fetch; version?: string
}
export type StartedHost = { host: Host; url: string; lockDir: string; close: () => Promise<void> }
export type StartedNode = { node: AgentNode; lockDir: string; close: () => Promise<void> }

const ALL_HARNESSES: McpHarness[] = ['codex', 'claude', 'agy', 'dsh', 'dsh-headless']
const BOOL_FLAGS = new Set(['json', 'dry-run', 'storage', 'help', 'wiki', 'no-open', 'all', 'node', 'remember', 'force', 'allow-restore-pending', 'h', 'v'])
const HELP_TEXT = `Tycho CLI v${TYCHO_VERSION}
Usage: tycho <command> [options]

  init [dir]                                      Initialize host.json & node.json
  host <cfg> | run [dir]                          Start Host daemon (PID lock + graceful drain)
  status [dir] [--json]                           Check Host/Node lockfiles & live health
  stop [dir] [--node|--all]                       Gracefully drain and stop daemon(s)
  open [dir] [--remember] [--json]                Mint a one-time console login URL
  node <cfg> | join <url> | status | leave        Manage local AgentNode & 6-digit pairing
  mcp <install|status|remove|serve> | wiki-mcp    Manage or run MCP stdio bridge
  wiki <list|log|revert|push|lint> [--data <dir>] Offline/local Wiki vault inspection & ops
  backup <dataDir> <destDir>                      Create verified online backup
  restore --from <backupDir> --to <dataDir>       Verify and atomically restore backup
  doctor <dataDir> [--storage]                    Run integrity, vault & storage diagnostics
  service <install|uninstall|start|stop|status> [--dry-run]
  update --from <path> [--app-root <dir>] | rollback [--app-root <dir>]
  import44 <src> <dest> [--files-root <dir>]      Import 2.9.44 v73 database & files
  bind-legacy-secrets <legacyDir> <nativeDir>     Bind 2.9.44 0o600 secrets into 3.0 (zero-echo)
  export-delta <nativeDataDir> <destDir> [--since-seq <n>]  Export post-cutover delta bundle
  rollback-drill <legacyDir> <nativeDataDir> <outDir>       Run staged rollback drill (read-only)
  version | --help                                Print version or help`

export function createHost(config: Config): Host {
  mcp.setMcpCallbacks({
    handoffToTycho: (ctx, project, args) =>
      work.handoffToTycho(ctx.req.hub, project.id, {
        title: typeof args.title === 'string' ? args.title : undefined,
        summary: typeof args.summary === 'string' ? args.summary : undefined,
        topic: ctx.scope.topic?.id,
        scope: typeof args.scope === 'string' ? args.scope : undefined,
        acceptance: typeof args.acceptance === 'string' ? args.acceptance : undefined,
      }, ctx.scope.actor),
    workspaceStatus: (ctx, project) =>
      ctx.scope.topic
        ? new Handoff(ctx.req.hub, ctx.req.data).workspaceStatus(ctx.scope.topic.id)
        : { project: project.name, folder: project.cwd, machine: project.node, driver: project.driver },
    checkpointWorkspace: (ctx, _project, args) => {
      ensure(ctx.scope.topic, '当前连接未绑定话题，无法保存工作区检查点', 409)
      const files = Array.isArray(args.files) ? args.files.filter((f): f is string => typeof f === 'string') : []
      return new Handoff(ctx.req.hub, ctx.req.data).checkpointWorkspace(ctx.scope.topic.id, { files })
    },
    copyWorkspace: (ctx, _project, args) => {
      ensure(ctx.scope.topic, '当前连接未绑定话题，无法复制工作区', 409)
      const files = Array.isArray(args.files) ? args.files.filter((f): f is string => typeof f === 'string') : undefined
      return new Handoff(ctx.req.hub, ctx.req.data).copyWorkspace({
        topic: ctx.scope.topic.id, node: required(args.node, '目标机器'), driver: required(args.driver, '目标工具'),
        cwd: required(args.cwd, '目标目录'), id: typeof args.id === 'string' ? args.id : undefined, files, login: ctx.scope.actor,
      })
    },
  })
  const host = new Host({
    ...config,
    publicRoute: (req) => (req.url.pathname === '/mcp' || req.url.pathname === '/wiki-mcp' ? mcp.publicRoute(req) : im.publicRoute(req)),
    routes: [admin, maintenance, backupRoute(), proposals, operations.route, continuity, sideQuestion, accounts.route, skills.route, handoff, work.route, mcp.route, wiki.route, im.route],
  })
  const resolveOrigin = () => {
    const pub = host.config.publicUrl?.replace(/\/+$/, '')
    if (pub) return pub
    const addr = host.server.address()
    if (addr && typeof addr !== 'string') return `http://127.0.0.1:${addr.port}`
    return host.config.port ? `http://127.0.0.1:${host.config.port}` : ''
  }
  const decideNodeAdmission = (taskId: string, approved: boolean, actor: string) => {
    const byId = host.auth.listAdmissions(host.store).find((a) => a.id === taskId)
    const decided = host.auth.decideAdmission(host.store, {
      ...(byId ? { id: byId.id } : { code: taskId }),
      decision: approved ? 'approve' : 'deny',
    })
    host.hub.changed()
    const target = decided.issuedNodeId ?? decided.nodeName ?? decided.nodeId ?? decided.id
    return {
      accepted: true,
      title: approved ? '已允许接入' : '已拒绝接入',
      summary: `操作人：${actor} · 目标：${target}`,
    }
  }
  im.setImHooks(host.hub, {
    baseUrl: resolveOrigin(),
    onLoginCommand: (ctx) => {
      const minted = host.auth.createLoginToken(host.store, { label: `im:${ctx.channel}:${ctx.actor}` })
      const base = resolveOrigin()
      return { url: `${base}/login?token=${minted.token}`, expiresAt: minted.expiresAt }
    },
    onNodeAdmission: (ctx) => decideNodeAdmission(ctx.taskId, ctx.approved, ctx.actor),
    onCardAction: async (ctx) => {
      const approved = /(?:^|:)approve(?::|$)/.test(ctx.eventKey)
      const rejected = /(?:^|:)reject(?::|$)/.test(ctx.eventKey)
      ensure(approved || rejected, '不支持的审批动作', 400)
      const card = host.store.getMeta<ActionCard>('action-card', ctx.taskId)
      if (card) {
        if (approved) {
          if (card.status === 'open') startActionCard(host.hub, card.id, `wecom:${ctx.actor}`)
          completeActionCard(host.hub, card.id, { actor: `wecom:${ctx.actor}`, summary: `已由企微 ${ctx.actor} 确认` })
          return { accepted: true, title: '已批准', summary: `${card.title} · 操作人：${ctx.actor}` }
        }
        cancelActionCard(host.hub, card.id, { actor: `wecom:${ctx.actor}`, reason: `企微 ${ctx.actor} 拒绝` })
        return { accepted: true, title: '已拒绝', summary: `${card.title} · 操作人：${ctx.actor}` }
      }
      if (host.auth.listAdmissions(host.store).some((a) => a.id === ctx.taskId)) {
        return decideNodeAdmission(ctx.taskId, approved, ctx.actor)
      }
      const op = host.store.getOperation<operations.Operation>(ctx.taskId)
      if (op && op.state === 'pending') {
        await operations.route({
          url: new URL('http://localhost/api/operations'),
          method: 'POST',
          body: { id: op.id, decision: approved ? 'approve' : 'reject' },
          store: host.store,
          hub: host.hub,
          driverUpdates: host.driverUpdates,
          data: host.config.data,
          login: `wecom:${ctx.actor}`,
        } as any)
        return { accepted: true, title: approved ? '已批准' : '已拒绝', summary: `操作 ${op.id} · 操作人：${ctx.actor}` }
      }
      const pendingProp = host.store.listPendingProposals<{ id: string }>().find((p) => p.id === ctx.taskId)
      if (pendingProp) {
        await proposals({
          url: new URL('http://localhost/api/proposals'),
          method: 'POST',
          body: { id: pendingProp.id, decision: approved ? 'apply' : 'reject' },
          store: host.store,
          hub: host.hub,
          driverUpdates: host.driverUpdates,
          data: host.config.data,
          login: `wecom:${ctx.actor}`,
        } as any)
        return { accepted: true, title: approved ? '已应用' : '已拒绝', summary: `提议 ${pendingProp.id} · 操作人：${ctx.actor}` }
      }
      return { accepted: false, title: '未找到审批单', summary: '未找到对应的待审批记录或已在控制台处理。' }
    },
  })
  host.onClose.push(accounts.attach(host.hub), operations.attach(host.hub), work.attach(host.hub), im.attach(host.hub))
  return host
}

const hasModelCatalog = (controls: Control[] | undefined): boolean =>
  Boolean(controls?.some((c) => (c.category === 'model' || c.id === 'model') && c.options.length > 0))

export async function prepareNodeDrivers(
  profiles: Profile[],
  defaultCwd?: string,
  opts?: {
    saveDriverCommand?: (id: string, previous: string, command: string) => Promise<void>
    dshCandidateOpts?: DshCandidateOptions
  },
): Promise<Installed[]> {
  const drivers: Installed[] = profiles.map((profile) => {
    const adapter = getAdapter(profile.adapter)
    ensure(adapter, '原生适配器不存在')
    return accounts.configureGateway({ ...profile, open: adapter.open })
  })
  await Promise.all(drivers.map(async (driver) => {
    const runtimeEnv = driver.env ? { ...process.env, ...driver.env } : process.env
    const buildRuntime = (command = driver.command) =>
      withProbeCwd({ ...driver, command, env: driver.env ? { ...process.env, ...driver.env } : undefined }, defaultCwd)
    let runtimeDriver = buildRuntime()
    let resolvedPath = resolveDriverPath(driver.command, runtimeEnv, opts?.dshCandidateOpts)
    let discovered: DiscoverResult = await accounts.discover(runtimeDriver).catch((): DiscoverResult => ({ available: false }))
    if (driver.adapter === 'dsh') {
      const healed = await healDshDriver({
        driver,
        currentResolvedPath: resolvedPath,
        currentDiscovered: discovered,
        runtimeEnv,
        discoverNext: (nextCommand) => accounts.discover(buildRuntime(nextCommand)),
        saveDriverCommand: opts?.saveDriverCommand,
        opts: opts?.dshCandidateOpts,
      })
      if (healed.healed) {
        driver.command = healed.command
        runtimeDriver = buildRuntime(healed.command)
        discovered = healed.discovered
      }
      resolvedPath = healed.resolvedPath
    }
    Object.assign(driver, discovered, { resolvedPath: resolvedPath ?? discovered.resolvedPath })
    const adapter = getAdapter(driver.adapter)
    driver.canSignIn = discovered.canSignIn ?? Boolean(accounts.signInArgs(driver))
    driver.canSignOut = discovered.canSignOut ?? Boolean(accounts.signOutArgs(driver))
    let controls = stripControlSessionState(discovered.controls, 'catalog')
    if (driver.available && adapter?.probeControls && discovered.probeStatus === undefined && !hasModelCatalog(controls)) {
      const probed = stripControlSessionState(await adapter.probeControls(runtimeDriver, defaultCwd).catch(() => []), 'catalog')
      if (probed.length) controls = probed
    }
    driver.controls = controls.length ? controls : undefined
    try {
      driver.updatePlan = discovered.updatePlan ?? resolveDriverUpdatePlan(runtimeDriver)
    } catch {
      // Never block node startup if update-plan resolution fails unexpectedly.
    }
  }))
  return drivers
}

function parseArgs(argv: string[]) {
  const pos: string[] = [], flags: Record<string, string | boolean> = {}, multi: Record<string, string[]> = {}
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!
    if (arg === '--') { pos.push(...argv.slice(i + 1)); break }
    if (arg.startsWith('--')) {
      const eq = arg.indexOf('='), key = eq === -1 ? arg.slice(2) : arg.slice(2, eq)
      if (eq !== -1) { const val = arg.slice(eq + 1); flags[key] = val; (multi[key] ??= []).push(val) }
      else if (BOOL_FLAGS.has(key)) flags[key] = true
      else {
        const next = argv[++i]
        ensure(next !== undefined && !next.startsWith('--'), `选项 --${key} 缺少参数值`)
        flags[key] = next; (multi[key] ??= []).push(next)
      }
    } else if (arg === '-h' || arg === '-v') flags[arg.slice(1)] = true
    else pos.push(arg)
  }
  return { pos, flags, multi }
}

const strFlag = (flags: Record<string, string | boolean>, key: string) => (typeof flags[key] === 'string' ? flags[key] : undefined)
const numFlag = (flags: Record<string, string | boolean>, key: string) => {
  const raw = strFlag(flags, key)
  if (raw === undefined) return undefined
  const n = Number(raw); ensure(Number.isFinite(n), `选项 --${key} 必须是数字`); return n
}
const resolveBaseDir = (dirArg?: string) => (dirArg ? resolve(dirArg) : process.env.TYCHO_HOME ? resolve(process.env.TYCHO_HOME) : join(homedir(), '.tycho'))
const resolveConfigFile = (target: string, file: 'host.json' | 'node.json') => {
  const r = resolve(target)
  return existsSync(r) && statSync(r).isDirectory() ? { configPath: join(r, file), lockDir: r } : { configPath: r, lockDir: dirname(r) }
}
const readJsonOptional = async <T = Record<string, any>>(filePath: string): Promise<T | null> =>
  existsSync(filePath) ? readFile(filePath, 'utf8').then((s) => JSON.parse(s) as T).catch(() => null) : null

function bindSignals(close: () => Promise<void>) {
  const onStop = () => void close()
  process.once('SIGINT', onStop); process.once('SIGTERM', onStop)
  if (process.connected) process.once('disconnect', onStop)
  return () => {
    process.off('SIGINT', onStop); process.off('SIGTERM', onStop)
    if (process.connected) process.off('disconnect', onStop)
  }
}

export async function startHost(
  configOrPath: string | Config,
  opts: { lockDir?: string; version?: string; attachSignals?: boolean } = {},
): Promise<StartedHost> {
  const resolved = typeof configOrPath === 'string' ? resolveConfigFile(configOrPath, 'host.json') : null
  const config = resolved ? (JSON.parse(await readFile(resolved.configPath, 'utf8')) as Config) : (configOrPath as Config)
  const lockDir = resolve(opts.lockDir ?? resolved?.lockDir ?? config.data)
  await acquireLock(lockDir, 'host', { port: config.port, configPath: resolved?.configPath, version: opts.version ?? TYCHO_VERSION })

  let host: Host, url: string
  try {
    host = createHost(config)
    url = await host.listen()
    await updateLock(lockDir, 'host', { port: Number(new URL(url).port) || host.config.port, url })
  } catch (err) {
    await releaseLock(lockDir, 'host').catch(() => {})
    throw err
  }

  let closing: Promise<void> | null = null, detach = () => {}
  const close = () => (closing ??= (async () => {
    detach()
    try {
      const drained = beginDrain(host.hub)
      const deadline = Date.now() + 5_000
      while (drained.state !== 'paused' && Date.now() < deadline && checkDrainComplete(host.hub).state !== 'paused') {
        await new Promise((r) => setTimeout(r, 50))
      }
    } catch { /* proceed with shutdown */ }
    try { await host.close() } finally { await releaseLock(lockDir, 'host').catch(() => {}) }
  })())
  if (opts.attachSignals) detach = bindSignals(close)
  return { host, url, lockDir, close }
}

export async function startNode(
  configOrPath: string | Record<string, any>,
  opts: {
    lockDir?: string
    version?: string
    attachSignals?: boolean
    appRoot?: string
    onSelfUpdateRestart?: () => void | Promise<void>
  } = {},
): Promise<StartedNode> {
  const resolved = typeof configOrPath === 'string' ? resolveConfigFile(configOrPath, 'node.json') : null
  const source = resolved ? await readFile(resolved.configPath, 'utf8') : undefined
  const raw: Record<string, any> = source !== undefined ? JSON.parse(source) : configOrPath as Record<string, any>
  const lockDir = resolve(opts.lockDir ?? resolved?.lockDir ?? raw.data)
  await acquireLock(lockDir, 'node', {
    url: typeof raw.url === 'string' ? raw.url : undefined, nodeId: typeof raw.id === 'string' ? raw.id : undefined,
    configPath: resolved?.configPath, version: opts.version ?? TYCHO_VERSION,
  })

  let node: AgentNode | undefined
  let closing: Promise<void> | null = null, detach = () => {}
  const close = () => (closing ??= (async () => {
    detach()
    try { await node?.close() } finally { await releaseLock(lockDir, 'node').catch(() => {}) }
  })())
  const onSelfUpdateRestart =
    opts.onSelfUpdateRestart ??
    (opts.attachSignals
      ? async () => {
          let timer: NodeJS.Timeout | undefined
          await Promise.race([
            close().catch(() => {}),
            new Promise<void>((r) => {
              timer = setTimeout(r, 5_000)
            }),
          ]).finally(() => clearTimeout(timer))
          process.exit(75)
        }
      : undefined)

  try {
    const resolvedFolders = await Promise.all(
      (raw.folders ?? []).map(async (p: string) => {
        try {
          return await realpath(p)
        } catch {
          console.error(`[tycho:node] skipping missing registered folder: ${p}`)
          return null
        }
      }),
    )
    const folders = [...new Set(resolvedFolders.filter((p): p is string => p !== null))]
    ensure(folders.length, '请先登记目录')
    const configWriter = resolved && source !== undefined ? createNodeConfigWriter(resolved.configPath, source) : undefined
    const drivers = await prepareNodeDrivers(raw.drivers ?? [], folders[0], {
      saveDriverCommand: configWriter?.saveDriverCommand,
    })
    node = new AgentNode({
      ...(raw as any),
      ...(opts.appRoot ? { appRoot: opts.appRoot } : {}),
      folders,
      drivers,
      saveDriverCommand: configWriter?.saveDriverCommand,
      saveFolders: configWriter?.saveFolders,
      ...(onSelfUpdateRestart ? { onSelfUpdateRestart } : {}),
    }).start()
  } catch (err) {
    await releaseLock(lockDir, 'node').catch(() => {})
    throw err
  }

  if (opts.attachSignals) detach = bindSignals(close)
  return { node, lockDir, close }
}

async function loginCookie(baseUrl: string, secret: string, fetchImpl: typeof fetch): Promise<string | undefined> {
  const res = await fetchImpl(`${baseUrl}/api/login`, {
    method: 'POST', headers: { 'content-type': 'application/json', 'x-tycho': '1' },
    body: JSON.stringify({ secret }), signal: AbortSignal.timeout(3_000),
  })
  return res.ok ? res.headers.get('set-cookie')?.split(';')[0] : undefined
}

async function cmdStatus(dirArg: string | undefined, asJson: boolean, io: CliIo) {
  const dir = resolveBaseDir(dirArg), fetchImpl = io.fetchImpl ?? fetch
  const [hostLock, nodeLock, hostCfg, nodeCfg] = await Promise.all([
    readLock(dir, 'host'), readLock(dir, 'node'),
    readJsonOptional<Record<string, any>>(join(dir, 'host.json')), readJsonOptional<Record<string, any>>(join(dir, 'node.json')),
  ])
  const hostUrl = (hostLock?.url ?? (hostLock?.port ? `http://127.0.0.1:${hostLock.port}` : hostCfg?.port ? `http://127.0.0.1:${hostCfg.port}` : '')).replace(/\/+$/, '')
  let reachable = false, health: Record<string, unknown> | null = null, maintenanceInfo: Record<string, unknown> | null = null
  if (hostUrl) {
    try {
      const hRes = await fetchImpl(`${hostUrl}/api/health`, { signal: AbortSignal.timeout(2_000) })
      if (hRes.ok) { reachable = true; health = (await hRes.json()) as Record<string, unknown> }
      if (reachable && typeof hostCfg?.secret === 'string' && hostCfg.secret) {
        const cookie = await loginCookie(hostUrl, hostCfg.secret, fetchImpl)
        if (cookie) {
          const mRes = await fetchImpl(`${hostUrl}/api/maintenance`, { headers: { cookie }, signal: AbortSignal.timeout(2_000) })
          if (mRes.ok) maintenanceInfo = (await mRes.json()) as Record<string, unknown>
        }
      }
    } catch { /* unreachable */ }
  }
  const report = {
    dir, version: io.version ?? TYCHO_VERSION,
    host: {
      configured: Boolean(hostCfg), running: Boolean(hostLock?.alive), staleLock: Boolean(hostLock && !hostLock.alive),
      pid: hostLock?.pid ?? null, port: hostLock?.port ?? (typeof hostCfg?.port === 'number' ? hostCfg.port : null),
      url: hostUrl || null, version: hostLock?.version ?? null, reachable, health, maintenance: maintenanceInfo,
    },
    node: {
      configured: Boolean(nodeCfg), running: Boolean(nodeLock?.alive), staleLock: Boolean(nodeLock && !nodeLock.alive),
      pid: nodeLock?.pid ?? null, nodeId: nodeLock?.nodeId ?? (typeof nodeCfg?.id === 'string' ? nodeCfg.id : null),
      url: nodeLock?.url ?? (typeof nodeCfg?.url === 'string' ? nodeCfg.url : null),
    },
  }
  const out = io.stdout ?? ((s: string) => console.log(s))
  if (asJson) out(JSON.stringify(report, null, 2))
  else {
    const fmt = (r: { running: boolean; staleLock: boolean; pid: number | null }) =>
      r.running ? `running (PID ${r.pid})` : r.staleLock ? `stale lock (PID ${r.pid})` : 'stopped'
    out(`Tycho ${report.version} [${dir}]\nHost: ${fmt(report.host)}${hostUrl ? ` ${hostUrl}` : ''}${reachable ? ' (healthy)' : ''}\nNode: ${fmt(report.node)}${report.node.nodeId ? ` (${report.node.nodeId})` : ''}`)
  }
  return report
}

async function cmdOpen(dirArg: string | undefined, flags: Record<string, string | boolean>, io: CliIo) {
  const dir = resolveBaseDir(dirArg ?? strFlag(flags, 'dir')), fetchImpl = io.fetchImpl ?? fetch
  const [hostLock, hostCfg] = await Promise.all([readLock(dir, 'host'), readJsonOptional<Config & { publicUrl?: string }>(join(dir, 'host.json'))])
  const baseUrl = (strFlag(flags, 'url') ?? hostLock?.url ?? (hostLock?.port ? `http://127.0.0.1:${hostLock.port}` : hostCfg?.port ? `http://127.0.0.1:${hostCfg.port}` : '')).replace(/\/+$/, '')
  const secret = strFlag(flags, 'secret') ?? hostCfg?.secret
  const remember = Boolean(flags.remember), ttlMs = numFlag(flags, 'ttl')
  let result: { token: string; url: string; expiresAt: number } | undefined

  if (baseUrl && secret) {
    try {
      const cookie = await loginCookie(baseUrl, secret, fetchImpl)
      if (cookie) {
        const res = await fetchImpl(`${baseUrl}/api/login/token`, {
          method: 'POST', headers: { 'content-type': 'application/json', 'x-tycho': '1', cookie },
          body: JSON.stringify({ remember, ...(ttlMs ? { ttlMs } : {}), label: 'tycho open' }), signal: AbortSignal.timeout(3_000),
        })
        if (res.ok) result = (await res.json()) as { token: string; url: string; expiresAt: number }
      }
    } catch { /* fallback to offline DB mint */ }
  }
  if (!result) {
    ensure(hostCfg?.data && secret, '未找到运行中的主机或有效的 host.json 配置', 404)
    const dbPath = join(resolve(hostCfg.data), 'host.db')
    ensure(existsSync(dbPath), '未找到主机账本 host.db，请先启动一次主机', 404)
    const store = new Store(dbPath)
    try {
      const minted = new AuthManager(secret, hostCfg.nodes ?? {}).createLoginToken(store, { remember, ttlMs, label: 'tycho open' })
      const migratedPublicUrl = store.getMeta<Record<string, unknown>>('settings', 'tunables')?.['http.publicUrl']
      const fallbackPublicUrl = typeof migratedPublicUrl === 'string' ? migratedPublicUrl.trim() : ''
      const origin = (hostCfg.publicUrl || fallbackPublicUrl || baseUrl || `http://127.0.0.1:${hostCfg.port ?? 38167}`).replace(/\/+$/, '')
      result = { ...minted, url: `${origin}/login?token=${minted.token}` }
    } finally { store.close() }
  }
  ;(io.stdout ?? ((s: string) => console.log(s)))(flags.json ? JSON.stringify(result, null, 2) : result.url)
  return result
}

async function cmdMcp(isWiki: boolean, argv: string[], io: CliIo) {
  const { pos, flags } = parseArgs(argv), sub = pos[0] ?? (isWiki ? 'serve' : ''), out = io.stdout ?? ((s: string) => console.log(s))
  const endpoint: '/mcp' | '/wiki-mcp' = isWiki || flags.wiki || strFlag(flags, 'endpoint') === '/wiki-mcp' ? '/wiki-mcp' : '/mcp'
  if (sub === 'serve') {
    const url = strFlag(flags, 'url') ?? process.env.TYCHO_MCP_URL ?? 'http://127.0.0.1:38167'
    const tokenEnv = strFlag(flags, 'token-env') ?? process.env.TYCHO_MCP_TOKEN_ENV
    const token = strFlag(flags, 'token') ?? (tokenEnv ? process.env[tokenEnv] : undefined) ?? process.env.TYCHO_MCP_TOKEN ?? ''
    ensure(token, '请通过 --token 或环境变量提供 MCP 凭据')
    await (endpoint === '/wiki-mcp' ? serveWikiMcpStdio : serveMcpStdio)({ url, token, input: io.stdin, output: io.stdoutStream, fetchImpl: io.fetchImpl })
    return { served: true, endpoint }
  }
  ensure(sub === 'install' || sub === 'status' || sub === 'remove', '用法：tycho mcp <install|status|remove|serve> [harness|all]')
  const target = pos[1]
  const harnesses: McpHarness[] = !target || target === 'all' ? ALL_HARNESSES : (ensure(ALL_HARNESSES.includes(target as McpHarness), `未知 MCP 客户端：${target}`), [target as McpHarness])
  const opts: McpConfigOptions = {
    homeDir: strFlag(flags, 'home'), configDir: strFlag(flags, 'config-dir'), serverName: strFlag(flags, 'name'),
    url: strFlag(flags, 'url'), endpoint, tokenEnv: strFlag(flags, 'token-env'),
  }
  const fn = sub === 'install' ? installMcpConfig : sub === 'status' ? statusMcpConfig : removeMcpConfig
  const results = await Promise.all(harnesses.map((h) => fn(h, opts)))
  out(flags.json ? JSON.stringify(results, null, 2) : results.map((r) => `${r.harness}: ${'removed' in r ? (r.removed ? 'removed' : 'not-installed') : r.installed ? 'installed' : 'not-installed'} (${r.path})`).join('\n'))
  return results
}

async function resolveHostDataDir(dirOrData?: string): Promise<string> {
  const base = resolveBaseDir(dirOrData)
  if (existsSync(join(base, 'host.db'))) return base
  if (existsSync(join(base, 'host', 'host.db'))) return join(base, 'host')
  const hostCfg = await readJsonOptional<{ data?: string }>(join(base, 'host.json'))
  if (hostCfg?.data && existsSync(join(resolve(hostCfg.data), 'host.db'))) return resolve(hostCfg.data)
  throw new Fault(`未在 ${base} 找到 host.db 数据目录`, 404, 'DATA_DIR_NOT_FOUND')
}

async function cmdWiki(argv: string[], io: CliIo) {
  const { pos, flags } = parseArgs(argv), sub = pos[0]
  ensure(sub && ['list', 'log', 'revert', 'push', 'lint'].includes(sub), '用法：tycho wiki <list|log|revert|push|lint> [--data <dir>]')
  const dataDir = await resolveHostDataDir(strFlag(flags, 'data') ?? strFlag(flags, 'dir'))
  const vaultFlag = strFlag(flags, 'vault'), projectFlag = strFlag(flags, 'project')
  const store = new Store(join(dataDir, 'host.db')), hub = new Hub(store)
  const pickVaults = () => store.listVaults<Vault>().filter((v) => !vaultFlag || v.id === vaultFlag)
  const pickOne = () => { const m = pickVaults(); ensure(m.length, '未找到指定的知识库', 404); ensure(m.length === 1, '存在多个知识库，请使用 --vault 指定编号'); return m[0]! }
  try {
    let result: unknown
    if (sub === 'list') {
      result = projectFlag
        ? await wiki.tool(hub, projectFlag, 'list_wiki', vaultFlag ? { vault_id: vaultFlag } : {})
        : {
            vaults: await Promise.all(pickVaults().map(async (v) => {
              const dir = wikiLocation(hub, v.id), snap = await wikiSnapshot(dir, await checkout(dir, v))
              return { id: v.id, name: v.name, branch: v.branch, commit: snap.commit, pages: snap.pages.map((f) => summarizeWikiPage(describeWikiPage(f, snap.commit, v))) }
            })),
          }
    } else if (sub === 'log') {
      const v = pickOne(), dir = wikiLocation(hub, v.id); await checkout(dir, v)
      result = { vault_id: v.id, commits: (await historyWithFiles(dir, strFlag(flags, 'path'))).slice(0, Math.max(1, numFlag(flags, 'limit') ?? 20)) }
    } else if (sub === 'lint') {
      const targets = pickVaults(); ensure(targets.length, '未找到可检查的知识库', 404)
      const reports = await Promise.all(targets.map((v) => wiki.lint(hub, v.id, { project: projectFlag })))
      result = reports.length === 1 ? reports[0] : { ok: reports.every((r) => r.ok), reports }
    } else if (sub === 'push') {
      const v = pickOne(), dir = wikiLocation(hub, v.id)
      result = await exclusive(dir, async () => { await checkout(dir, v); return wikiPush(dir, v, allowedCloneRoots(store)) })
    } else {
      const commit = required(pos[1] ?? strFlag(flags, 'commit'), '提交号', 128).trim(), v = pickOne(), dir = wikiLocation(hub, v.id)
      const pathFlag = strFlag(flags, 'path'), title = (strFlag(flags, 'rationale') ?? `CLI revert ${commit.slice(0, 9)}`).replace(/[\r\n]+/g, ' ')
      result = await exclusive(dir, async () => {
        const headCommit = await checkout(dir, v)
        if (pathFlag) {
          const mdPath = validateWikiMd(pathFlag), oldSnap = await wikiSnapshot(dir, headCommit, commit)
          const oldBlob = oldSnap.pages.find((f) => f.path === mdPath); ensure(oldBlob, '目标提交中不存在该页面', 404)
          const saved = await wikiSave(dir, headCommit, mdPath, oldBlob.content, title)
          return { mode: 'reverted', vault_id: v.id, commit: saved.commit, restoredFrom: oldSnap.commit, path: mdPath }
        }
        const { parent, files } = await commitChangedFiles(dir, commit); ensure(files.length > 0, '该提交未修改任何文件')
        return { mode: 'reverted', vault_id: v.id, commit: await revertCommitFiles(dir, headCommit, parent, files, title), revertedCommit: commit, paths: files }
      })
    }
    ;(io.stdout ?? ((s: string) => console.log(s)))(JSON.stringify(result, null, 2))
    return result
  } finally { store.close() }
}

export async function runCli(argv: string[], io: CliIo = {}): Promise<unknown> {
  const out = io.stdout ?? ((s: string) => console.log(s))
  const errOut = io.stderr ?? ((s: string) => console.error(s))
  const emit = <T>(val: T): T => { out(JSON.stringify(val, null, 2)); return val }
  const [cmd, ...rest] = argv

  if (!cmd || cmd === 'help' || cmd === '--help' || cmd === '-h') { out(HELP_TEXT); return { help: true, text: HELP_TEXT } }
  if (cmd === 'version' || cmd === '--version' || cmd === '-v') {
    const info = { version: io.version ?? TYCHO_VERSION, protocolVersion: TYCHO_PROTOCOL_VERSION }
    out(parseArgs(rest).flags.json ? JSON.stringify(info) : info.version)
    return info
  }
  const { pos, flags, multi } = parseArgs(rest)

  if (cmd === 'init') {
    const dir = resolveBaseDir(pos[0] ?? strFlag(flags, 'dir'))
    await mkdir(dir, { recursive: true, mode: 0o700 })
    const secret = () => randomBytes(32).toString('hex'), nodeSecret = secret()
    const files = {
      'host.json': { data: join(dir, 'host'), secret: secret(), nodes: { local: nodeSecret }, port: 38167 },
      'node.json': { data: join(dir, 'node'), id: 'local', name: '本机', url: 'http://127.0.0.1:38167', secret: nodeSecret, folders: [process.cwd()], drivers: [] },
    }
    for (const [name, value] of Object.entries(files)) await writeFile(join(dir, name), JSON.stringify(value, null, 2), { flag: 'wx', mode: 0o600 })
    out(flags.json ? JSON.stringify({ dir, created: Object.keys(files) }) : '已创建独立配置，请在 node.json 登记工作目录和工具。')
    return { dir, created: Object.keys(files) }
  }
  if (cmd === 'host' || cmd === 'run') {
    const target = cmd === 'host' ? required(pos[0] ?? strFlag(flags, 'config'), '主机配置路径') : resolveBaseDir(pos[0] ?? strFlag(flags, 'dir'))
    const started = await startHost(target, { version: io.version, attachSignals: true })
    out(started.url); return started
  }
  if (cmd === 'status') return cmdStatus(pos[0] ?? strFlag(flags, 'dir'), Boolean(flags.json), io)
  if (cmd === 'stop') {
    const dir = resolveBaseDir(pos[0] ?? strFlag(flags, 'dir'))
    return emit(flags.all
      ? { host: await stopDaemon(dir, 'host', { drain: true, fetchImpl: io.fetchImpl }), node: await stopDaemon(dir, 'node', { drain: false, fetchImpl: io.fetchImpl }) }
      : await stopDaemon(dir, flags.node ? 'node' : 'host', { drain: !flags.node, fetchImpl: io.fetchImpl }))
  }
  if (cmd === 'open') return cmdOpen(pos[0], flags, io)
  if (cmd === 'node') {
    const sub = rest[0]
    if (sub === 'join') {
      const p = parseArgs(rest.slice(1)), url = required(p.pos[0] ?? strFlag(p.flags, 'url'), '主机地址')
      const res = await pairNodeWithHost(url, {
        dir: resolveBaseDir(strFlag(p.flags, 'dir')), name: strFlag(p.flags, 'name'), nodeId: strFlag(p.flags, 'node-id'),
        folders: p.multi.folder, timeoutMs: numFlag(p.flags, 'timeout'), pollIntervalMs: numFlag(p.flags, 'poll-interval'),
        fetchImpl: io.fetchImpl, onCode: ({ code }) => errOut(`配对验证码: ${code} (请在控制台批准此节点)`),
      })
      out(p.flags.json ? JSON.stringify(res, null, 2) : `节点已配对: ${res.nodeId} -> ${res.configPath}`); return res
    }
    if (sub === 'status') {
      const p = parseArgs(rest.slice(1)), dir = resolveBaseDir(p.pos[0] ?? strFlag(p.flags, 'dir'))
      const [lock, cfg] = await Promise.all([readLock(dir, 'node'), readJsonOptional<Record<string, any>>(join(dir, 'node.json'))])
      const info = {
        dir, configured: Boolean(cfg), running: Boolean(lock?.alive), staleLock: Boolean(lock && !lock.alive),
        pid: lock?.pid ?? null, nodeId: lock?.nodeId ?? cfg?.id ?? null, name: cfg?.name ?? null,
        url: lock?.url ?? cfg?.url ?? null, folders: Array.isArray(cfg?.folders) ? cfg.folders : [], drivers: Array.isArray(cfg?.drivers) ? cfg.drivers.length : 0,
      }
      out(p.flags.json ? JSON.stringify(info, null, 2) : `Node ${info.nodeId ?? '-'}: ${info.running ? `running (PID ${info.pid})` : 'stopped'}`); return info
    }
    if (sub === 'leave') {
      const p = parseArgs(rest.slice(1)), dir = resolveBaseDir(p.pos[0] ?? strFlag(p.flags, 'dir'))
      const stopped = await stopDaemon(dir, 'node', { drain: false, fetchImpl: io.fetchImpl }), cfgPath = join(dir, 'node.json')
      const removedConfig = existsSync(cfgPath); if (removedConfig) await rm(cfgPath, { force: true })
      const info = { left: true, dir, removedConfig, stopped }
      out(p.flags.json ? JSON.stringify(info, null, 2) : `已退出并移除节点配置: ${dir}`); return info
    }
    return startNode(required(pos[0] ?? strFlag(flags, 'config'), '节点配置路径'), { version: io.version, attachSignals: true })
  }
  if (cmd === 'mcp' || cmd === 'wiki-mcp') return cmdMcp(cmd === 'wiki-mcp', rest, io)
  if (cmd === 'wiki') return cmdWiki(rest, io)
  if (cmd === 'backup') {
    if (pos[0] === 'verify') return emit(await verifyBackup(required(pos[1] ?? strFlag(flags, 'from'), '备份目录')))
    return emit(await createBackup(resolve(required(pos[0] ?? strFlag(flags, 'data'), '源数据目录')), resolve(required(pos[1] ?? strFlag(flags, 'to'), '备份目标目录')), { label: strFlag(flags, 'label'), version: io.version ?? TYCHO_VERSION }))
  }
  if (cmd === 'restore') return emit(await restoreBackup(resolve(required(strFlag(flags, 'from') ?? pos[0], '备份源目录 (--from)')), resolve(required(strFlag(flags, 'to') ?? pos[1], '目标数据目录 (--to)'))))
  if (cmd === 'doctor') {
    const raw = resolveBaseDir(pos[0] ?? strFlag(flags, 'data') ?? strFlag(flags, 'dir'))
    const target = !existsSync(join(raw, 'host.db')) && existsSync(join(raw, 'host', 'host.db')) ? join(raw, 'host') : raw
    return emit(await runDoctor(target, { storage: flags.storage ? true : undefined }))
  }
  if (cmd === 'service') {
    const roleFlag = strFlag(flags, 'role')
    return emit(await manageService(required(pos[0], '服务操作') as ServiceAction, {
      dryRun: Boolean(flags['dry-run']), platform: strFlag(flags, 'platform') as ServicePlatform | undefined,
      role: roleFlag === 'node' ? 'node' : roleFlag === 'host' ? 'host' : undefined, name: strFlag(flags, 'name'),
      configPath: strFlag(flags, 'config'), workingDir: strFlag(flags, 'working-dir'), dataDir: strFlag(flags, 'data'),
      homeDir: strFlag(flags, 'home'), execPath: strFlag(flags, 'exec'),
    }))
  }
  if (cmd === 'update') {
    const from = resolve(required(strFlag(flags, 'from') ?? pos[0], '发布源目录 (--from)'))
    const appRoot = resolve(strFlag(flags, 'app-root') ?? join(resolveBaseDir(strFlag(flags, 'dir')), 'app'))
    return emit(await installRelease(from, appRoot, { version: strFlag(flags, 'version'), force: Boolean(flags.force) }))
  }
  if (cmd === 'rollback') return emit(await rollbackRelease(resolve(strFlag(flags, 'app-root') ?? pos[0] ?? join(resolveBaseDir(strFlag(flags, 'dir')), 'app'))))
  if (cmd === 'import44') {
    const { import44 } = await import('../migration/legacy.ts'), filesRoot = strFlag(flags, 'files-root')
    return emit(await import44(resolve(required(pos[0], '旧账本路径')), required(pos[1], '请提供新的目标目录'), {
      ...(filesRoot ? { filesRoot: resolve(filesRoot) } : {}),
      ...(flags['allow-restore-pending'] ? { allowRestorePending: true } : {}),
    }))
  }
  if (cmd === 'bind-legacy-secrets') {
    const { bindLegacySecrets } = await import('./cutover-secrets.ts')
    return emit(await bindLegacySecrets(resolve(required(pos[0] ?? strFlag(flags, 'legacy'), '旧版数据目录')), resolve(required(pos[1] ?? strFlag(flags, 'native'), '新版数据目录'))))
  }
  if (cmd === 'export-delta') {
    if (pos[0] === 'verify') return emit(await verifyDeltaBundle(resolve(required(pos[1] ?? strFlag(flags, 'from'), '增量包目录'))))
    const nativeData = resolve(required(pos[0] ?? strFlag(flags, 'data'), '新版数据目录'))
    const dest = resolve(required(pos[1] ?? strFlag(flags, 'to'), '增量导出目标目录'))
    return emit(await exportPostCutoverDelta(nativeData, dest, { sinceSeq: numFlag(flags, 'since-seq'), sinceAt: numFlag(flags, 'since-at') }))
  }
  if (cmd === 'rollback-drill') {
    const legacyDir = resolve(required(pos[0] ?? strFlag(flags, 'legacy'), '旧版数据目录'))
    const nativeData = resolve(required(pos[1] ?? strFlag(flags, 'native'), '新版数据目录'))
    const outDir = resolve(required(pos[2] ?? strFlag(flags, 'out'), '演练输出目录'))
    const deltaDir = join(outDir, 'delta')
    const stagedDir = join(outDir, 'staged-legacy')
    await mkdir(outDir, { recursive: true })
    const exported = await exportPostCutoverDelta(nativeData, deltaDir, { sinceSeq: numFlag(flags, 'since-seq'), sinceAt: numFlag(flags, 'since-at') })
    const verified = await verifyDeltaBundle(deltaDir)
    const applied = await applyDeltaToStagedLegacy(legacyDir, deltaDir, stagedDir)
    return emit({ ok: true, exported, verified, applied })
  }
  void multi
  throw new Fault(`未知命令: ${cmd} (运行 tycho --help 查看用法)`, 400, 'UNKNOWN_COMMAND')
}

export function isMainModule(entry: string | undefined, metaUrl: string): boolean {
  if (!entry) return false
  const resolved = resolve(entry)
  if (pathToFileURL(resolved).href === metaUrl) return true
  const metaPath = fileURLToPath(metaUrl)
  const same = (a: string, b: string) => (process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b)
  if (same(resolved, metaPath)) return true
  try {
    return same(realpathSync(resolved), realpathSync(metaPath))
  } catch {
    return false
  }
}

export async function run(action: string, path?: string, ...args: string[]): Promise<void> {
  const extra = args.length
    ? args
    : process.argv[2] === action && (path === undefined || process.argv[3] === path)
      ? process.argv.slice(path === undefined ? 3 : 4)
      : []
  await runCli([action, ...(path !== undefined ? [path] : []), ...extra])
}

if (isMainModule(process.argv[1], import.meta.url)) {
  await runCli(process.argv.slice(2))
}
