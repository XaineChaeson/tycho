import { execFile } from 'node:child_process'
import { createHash, timingSafeEqual } from 'node:crypto'
import { createReadStream, existsSync } from 'node:fs'
import { copyFile, lstat, mkdir, readFile, readlink, rename, rm, symlink, unlink, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join, relative, resolve } from 'node:path'
import type { AssetManifest } from '../contracts/api.ts'
import { Fault, ensure, uid } from '../contracts/errors.ts'
import { inside } from '../util/path.ts'

export type ServicePlatform = 'linux' | 'darwin' | 'win32'
export type ServiceAction = 'install' | 'uninstall' | 'start' | 'stop' | 'status'
export type ServiceOptions = {
  name?: string; role?: 'host' | 'node'; execPath?: string; args?: string[]; configPath?: string
  workingDir?: string; dataDir?: string; env?: Record<string, string>; description?: string
  homeDir?: string; platform?: ServicePlatform; dryRun?: boolean
}
export type ServiceSpec = { platform: ServicePlatform; name: string; label: string; unitPath: string; content: string; commands: Record<ServiceAction, string[]>; commandLines: Record<ServiceAction, string> }
export type ManageServiceResult = { ok: boolean; dryRun: boolean; action: ServiceAction; platform: ServicePlatform; spec: ServiceSpec; planned: string[]; executed: string[]; stdout?: string; stderr?: string }
export type ReleaseManifest = { version?: string; files: Record<string, string> | Array<{ path: string; sha256: string }> }
export type ReleaseState = { current: string | null; previous: string | null; updatedAt: string | null; currentPath: string | null; previousPath: string | null }
export type InstallReleaseOptions = { version?: string; checksums?: Record<string, string>; force?: boolean }
export type InstallReleaseResult = { ok: true; version: string; previous: string | null; appRoot: string; versionDir: string; currentPath: string; previousPath: string | null; verifiedFiles: number }
export type RollbackReleaseResult = { ok: true; rolledBackFrom: string | null; current: string; previous: string | null; appRoot: string; currentPath: string }

const SAFE_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/, SHA256_RE = /^[a-f0-9]{64}$/i
const LOCK_FILE = 'install.lock', STATE_FILE = 'release-state.json'

const singleLine = (v: string, label: string) => { ensure(!/[\r\n\0]/.test(v), `${label} 不能包含换行或空字节`, 400, 'INVALID_SERVICE_OPTION'); return v }
const xml = (v: string) => v.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;').replaceAll("'", '&apos;')
const qSystemd = (a: string) => /^[A-Za-z0-9_./:@%+=,-]+$/.test(singleLine(a, '参数')) ? a : `"${a.replaceAll('\\', '\\\\').replaceAll('"', '\\"')}"`
const qShell = (a: string) => /\s|["']/.test(a) ? `"${a.replaceAll('"', '\\"')}"` : a
const cmdLines = (cmds: Record<ServiceAction, string[]>) =>
  Object.fromEntries(Object.entries(cmds).map(([k, v]) => [k, v.map(qShell).join(' ')])) as Record<ServiceAction, string>

function resolvePlatform(platform?: ServicePlatform): ServicePlatform {
  const p = platform ?? process.platform
  ensure(p === 'linux' || p === 'darwin' || p === 'win32', `不支持的服务平台: ${p}`, 400, 'UNSUPPORTED_PLATFORM')
  return p
}

export function renderServiceSpec(platform: ServicePlatform, opts: ServiceOptions = {}): ServiceSpec {
  const p = resolvePlatform(platform), role = opts.role ?? 'host', name = opts.name ?? `tycho-${role}`
  ensure(SAFE_NAME_RE.test(name), '服务名称无效', 400, 'INVALID_SERVICE_NAME')
  const home = singleLine(opts.homeDir ?? homedir(), '主目录'), execPath = singleLine(opts.execPath ?? process.execPath, '可执行路径')
  const args = (opts.args ?? (opts.configPath ? [role, opts.configPath] : [role])).map((a) => singleLine(a, '启动参数'))
  const workingDir = singleLine(opts.workingDir ?? (opts.configPath ? dirname(opts.configPath) : process.cwd()), '工作目录')
  const description = singleLine(opts.description ?? `Tycho ${role === 'node' ? 'Node' : 'Host'} Service (${name})`, '服务描述')
  const envEntries = Object.entries(opts.env ?? {}).map(([k, v]) => {
    ensure(/^[A-Za-z_][A-Za-z0-9_]*$/.test(k), `环境变量名无效: ${k}`, 400, 'INVALID_ENV_KEY')
    return [k, singleLine(v, `环境变量 ${k}`)] as const
  })

  if (p === 'linux') {
    const label = `${name}.service`, unitPath = join(home, '.config', 'systemd', 'user', label)
    const content = [
      '[Unit]', `Description=${description}`, 'After=network-online.target', 'Wants=network-online.target', '',
      '[Service]', 'Type=simple', `WorkingDirectory=${qSystemd(workingDir)}`, `ExecStart=${[execPath, ...args].map(qSystemd).join(' ')}`,
      'Restart=on-failure', 'RestartSec=5', ...envEntries.map(([k, v]) => `Environment=${qSystemd(`${k}=${v}`)}`), '',
      '[Install]', 'WantedBy=default.target', '',
    ].join('\n')
    const commands: Record<ServiceAction, string[]> = {
      install: ['systemctl', '--user', 'enable', '--now', label], uninstall: ['systemctl', '--user', 'disable', '--now', label],
      start: ['systemctl', '--user', 'start', label], stop: ['systemctl', '--user', 'stop', label], status: ['systemctl', '--user', 'status', '--no-pager', label],
    }
    return { platform: 'linux', name, label, unitPath, content, commands, commandLines: cmdLines(commands) }
  }

  if (p === 'darwin') {
    const label = name.includes('.') ? name : `io.tycho.${name}`, unitPath = join(home, 'Library', 'LaunchAgents', `${label}.plist`)
    const logBase = singleLine(opts.dataDir ?? join(home, '.tycho', 'logs'), '日志目录')
    const envBlock = envEntries.length ? ['  <key>EnvironmentVariables</key><dict>', ...envEntries.map(([k, v]) => `    <key>${xml(k)}</key><string>${xml(v)}</string>`), '  </dict>'] : []
    const content = [
      '<?xml version="1.0" encoding="UTF-8"?>',
      '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
      '<plist version="1.0"><dict>',
      `  <key>Label</key><string>${xml(label)}</string>`,
      '  <key>ProgramArguments</key><array>', ...[execPath, ...args].map((a) => `    <string>${xml(a)}</string>`), '  </array>',
      `  <key>WorkingDirectory</key><string>${xml(workingDir)}</string>`, ...envBlock,
      '  <key>RunAtLoad</key><true/><key>KeepAlive</key><dict><key>SuccessfulExit</key><false/></dict>',
      `  <key>StandardOutPath</key><string>${xml(join(logBase, `${name}.out.log`))}</string>`,
      `  <key>StandardErrorPath</key><string>${xml(join(logBase, `${name}.err.log`))}</string>`,
      '</dict></plist>', '',
    ].join('\n')
    const commands: Record<ServiceAction, string[]> = {
      install: ['launchctl', 'load', '-w', unitPath], uninstall: ['launchctl', 'unload', '-w', unitPath],
      start: ['launchctl', 'start', label], stop: ['launchctl', 'stop', label], status: ['launchctl', 'list', label],
    }
    return { platform: 'darwin', name, label, unitPath, content, commands, commandLines: cmdLines(commands) }
  }

  const label = `Tycho\\${name}`, unitPath = join(opts.dataDir ?? join(home, '.tycho'), 'service', `${name}.task.xml`), argLine = args.map(qShell).join(' ')
  const content = [
    '<?xml version="1.0" encoding="UTF-16"?>',
    '<Task version="1.2" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">',
    `  <RegistrationInfo><Description>${xml(description)}</Description></RegistrationInfo>`,
    '  <Triggers><LogonTrigger><Enabled>true</Enabled></LogonTrigger></Triggers>',
    '  <Settings><MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy><DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries><StopIfGoingOnBatteries>false</StopIfGoingOnBatteries><RestartOnFailure><Interval>PT1M</Interval><Count>3</Count></RestartOnFailure><ExecutionTimeLimit>PT0S</ExecutionTimeLimit></Settings>',
    '  <Actions Context="Author"><Exec>',
    `    <Command>${xml(execPath)}</Command>`,
    ...(argLine ? [`    <Arguments>${xml(argLine)}</Arguments>`] : []),
    `    <WorkingDirectory>${xml(workingDir)}</WorkingDirectory>`,
    '  </Exec></Actions>', '</Task>', '',
  ].join('\n')
  const commands: Record<ServiceAction, string[]> = {
    install: ['schtasks', '/Create', '/TN', label, '/XML', unitPath, '/F'], uninstall: ['schtasks', '/Delete', '/TN', label, '/F'],
    start: ['schtasks', '/Run', '/TN', label], stop: ['schtasks', '/End', '/TN', label], status: ['schtasks', '/Query', '/TN', label, '/FO', 'LIST'],
  }
  return { platform: 'win32', name, label, unitPath, content, commands, commandLines: cmdLines(commands) }
}

const runCmd = (argv: string[]) => new Promise<{ stdout: string; stderr: string }>((done, reject) =>
  execFile(argv[0]!, argv.slice(1), { encoding: 'utf8', windowsHide: true, timeout: 15_000 }, (err, stdout, stderr) =>
    err ? reject(new Fault(`服务命令失败 (${argv[0]}): ${(stderr || err.message).trim()}`, 500, 'SERVICE_CMD_FAILED')) : done({ stdout, stderr }),
  ),
)

export async function manageService(action: ServiceAction, opts: ServiceOptions = {}): Promise<ManageServiceResult> {
  ensure(['install', 'uninstall', 'start', 'stop', 'status'].includes(action), `不支持的服务操作: ${String(action)}`, 400, 'INVALID_SERVICE_ACTION')
  const platform = resolvePlatform(opts.platform), spec = renderServiceSpec(platform, opts)
  const dryRun = Boolean(opts.dryRun || process.env.TYCHO_SERVICE_DRY_RUN === '1')
  const planned = [
    ...(action === 'install' ? [`write ${spec.unitPath}`, ...(platform === 'linux' ? ['systemctl --user daemon-reload'] : [])] : []),
    spec.commandLines[action],
    ...(action === 'uninstall' ? [`remove ${spec.unitPath}`] : []),
  ]
  if (dryRun) return { ok: true, dryRun: true, action, platform, spec, planned, executed: [] }

  const executed: string[] = []
  if (action === 'install') {
    await mkdir(dirname(spec.unitPath), { recursive: true, mode: 0o700 })
    await writeFile(spec.unitPath, platform === 'win32' ? `\uFEFF${spec.content}` : spec.content, { encoding: platform === 'win32' ? 'utf16le' : 'utf8', mode: 0o600 })
    executed.push(`write ${spec.unitPath}`)
    if (platform === 'linux') { await runCmd(['systemctl', '--user', 'daemon-reload']); executed.push('systemctl --user daemon-reload') }
  }
  const res = await runCmd(spec.commands[action])
  executed.push(spec.commandLines[action])
  if (action === 'uninstall') { await rm(spec.unitPath, { force: true }).catch(() => {}); executed.push(`remove ${spec.unitPath}`) }
  return { ok: true, dryRun: false, action, platform, spec, planned, executed, stdout: res.stdout, stderr: res.stderr }
}

const isPidAlive = (pid: number) => {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try { process.kill(pid, 0); return true } catch (err: any) { return err?.code === 'EPERM' }
}

async function withInstallLock<T>(appRoot: string, action: string, work: () => Promise<T>): Promise<T> {
  await mkdir(appRoot, { recursive: true, mode: 0o700 })
  const lockPath = join(appRoot, LOCK_FILE), payload = JSON.stringify({ pid: process.pid, action, createdAt: new Date().toISOString() }) + '\n'
  for (let i = 0; i < 2; i++) {
    try { await writeFile(lockPath, payload, { flag: 'wx', mode: 0o600 }); break }
    catch (err: any) {
      if (err?.code !== 'EEXIST') throw err
      const cur = await readFile(lockPath, 'utf8').then((s) => JSON.parse(s)).catch(() => null)
      if (cur && typeof cur.pid === 'number' && isPidAlive(cur.pid)) throw new Fault(`安装锁被占用 (PID ${cur.pid})`, 409, 'INSTALL_LOCKED')
      if (i === 1) throw new Fault('无法获取安装锁 install.lock', 409, 'INSTALL_LOCKED')
      await rm(lockPath, { force: true }).catch(() => {})
    }
  }
  try { return await work() } finally { await rm(lockPath, { force: true }).catch(() => {}) }
}

async function sha256File(filePath: string): Promise<string> {
  const hash = createHash('sha256')
  await new Promise<void>((done, reject) => createReadStream(filePath).on('data', (c) => hash.update(c)).on('end', () => done()).on('error', reject))
  return hash.digest('hex')
}

const shaEqual = (exp: string, act: string) =>
  SHA256_RE.test(exp) && SHA256_RE.test(act) && timingSafeEqual(Buffer.from(exp.toLowerCase(), 'hex'), Buffer.from(act.toLowerCase(), 'hex'))

function normRel(raw: string): string {
  const norm = raw.replaceAll('\\', '/').replace(/^\.\//, '')
  ensure(norm.length > 0 && !norm.startsWith('/') && !isAbsolute(raw) && !norm.split('/').includes('..') && !norm.includes('\0'), `发布清单非法路径: ${raw}`, 400, 'INVALID_RELEASE_PATH')
  return norm
}

function parseSha256Sums(text: string): Record<string, string> {
  const out: Record<string, string> = {}
  for (const raw of text.split(/\r?\n/)) {
    const t = raw.trim()
    if (!t || t.startsWith('#')) continue
    const m = /^([a-fA-F0-9]{64})\s+\*?(.+)$/.exec(t)
    ensure(m, `SHA256SUMS 格式无效: ${t}`, 400, 'INVALID_RELEASE_MANIFEST')
    out[normRel(m[2]!.trim())] = m[1]!.toLowerCase()
  }
  return out
}

export async function verifyReleaseManifest(sourceDir: string, checksums?: Record<string, string>): Promise<{ version?: string; files: Record<string, string> }> {
  const root = resolve(sourceDir), info = await lstat(root).catch(() => null)
  ensure(info?.isDirectory() && !info.isSymbolicLink(), '发布源目录不存在', 404, 'RELEASE_SOURCE_MISSING')
  let version: string | undefined, expected: Record<string, string> | undefined
  if (checksums) expected = Object.fromEntries(Object.entries(checksums).map(([k, v]) => [normRel(k), v.toLowerCase()]))
  else if (existsSync(join(root, 'manifest.json'))) {
    const raw = JSON.parse(await readFile(join(root, 'manifest.json'), 'utf8')) as ReleaseManifest
    if (typeof raw.version === 'string' && raw.version.trim()) version = raw.version.trim()
    expected = Array.isArray(raw.files)
      ? Object.fromEntries(raw.files.map((e) => [normRel(e.path), String(e.sha256).toLowerCase()]))
      : raw.files && typeof raw.files === 'object' ? Object.fromEntries(Object.entries(raw.files).map(([k, v]) => [normRel(k), String(v).toLowerCase()])) : undefined
  } else if (existsSync(join(root, 'SHA256SUMS'))) expected = parseSha256Sums(await readFile(join(root, 'SHA256SUMS'), 'utf8'))
  ensure(expected && Object.keys(expected).length > 0, '发布包缺少 SHA-256 校验清单 (manifest.json 或 SHA256SUMS)', 400, 'RELEASE_MANIFEST_MISSING')

  for (const [rel, expSha] of Object.entries(expected)) {
    const filePath = resolve(root, ...rel.split('/'))
    ensure(inside(root, filePath), `发布文件路径越界: ${rel}`, 400, 'INVALID_RELEASE_PATH')
    const fStat = await lstat(filePath).catch(() => null)
    ensure(fStat?.isFile() && !fStat.isSymbolicLink(), `发布文件缺失或非法: ${rel}`, 400, 'RELEASE_FILE_MISSING')
    ensure(shaEqual(expSha, await sha256File(filePath)), `发布文件 SHA-256 校验失败: ${rel}`, 400, 'RELEASE_CHECKSUM_MISMATCH')
  }
  const assetManifestRel = 'dist/asset-manifest.json'
  const distDir = resolve(root, 'dist')
  const assetManifestPath = join(distDir, 'asset-manifest.json')
  if (existsSync(assetManifestPath) || Object.hasOwn(expected, assetManifestRel)) {
    ensure(Object.hasOwn(expected, assetManifestRel), '发布包包含 dist/asset-manifest.json 但未纳入 SHA-256 校验清单', 400, 'RELEASE_ASSET_MANIFEST_UNVERIFIED')
    const amStat = await lstat(assetManifestPath).catch(() => null)
    ensure(amStat?.isFile() && !amStat.isSymbolicLink(), '发布资源清单缺失或非法: dist/asset-manifest.json', 400, 'RELEASE_FILE_MISSING')
    let parsed: AssetManifest
    try {
      parsed = JSON.parse(await readFile(assetManifestPath, 'utf8')) as AssetManifest
    } catch {
      throw new Fault('发布资源清单格式无效: dist/asset-manifest.json', 400, 'INVALID_ASSET_MANIFEST')
    }
    ensure(
      parsed && parsed.version === 1 && parsed.files && typeof parsed.files === 'object' && !Array.isArray(parsed.files) && Object.keys(parsed.files).length > 0,
      '发布资源清单结构无效: dist/asset-manifest.json',
      400,
      'INVALID_ASSET_MANIFEST',
    )
    for (const [urlPath, entry] of Object.entries(parsed.files)) {
      ensure(entry && typeof entry.path === 'string' && typeof entry.mime === 'string' && typeof entry.immutable === 'boolean', `资源清单项无效: ${urlPath}`, 400, 'INVALID_ASSET_MANIFEST')
      const safeRel = normRel(entry.path)
      ensure(safeRel.toLowerCase() !== 'asset-manifest.json' && !safeRel.toLowerCase().endsWith('.map'), `资源清单包含禁止路径: ${safeRel}`, 400, 'INVALID_ASSET_MANIFEST')
      const chunkPath = resolve(distDir, ...safeRel.split('/'))
      ensure(chunkPath !== distDir && inside(distDir, chunkPath), `资源清单文件路径越界: ${safeRel}`, 400, 'INVALID_RELEASE_PATH')
      const cStat = await lstat(chunkPath).catch(() => null)
      ensure(cStat?.isFile() && !cStat.isSymbolicLink(), `资源清单引用的静态文件缺失: dist/${safeRel}`, 400, 'RELEASE_ASSET_MISSING')
      ensure(Object.hasOwn(expected, `dist/${safeRel}`), `资源清单引用的静态文件未纳入校验清单: dist/${safeRel}`, 400, 'RELEASE_ASSET_MISSING')
    }
  }
  if (!version && existsSync(join(root, 'package.json'))) {
    try { const pkg = JSON.parse(await readFile(join(root, 'package.json'), 'utf8')); if (typeof pkg?.version === 'string') version = pkg.version.trim() } catch { /* ignore */ }
  }
  return { version, files: expected }
}

async function switchDirPointer(linkPath: string, targetDir: string): Promise<void> {
  const abs = resolve(targetDir)
  if (process.platform === 'win32') {
    const existing = await lstat(linkPath).catch(() => null)
    if (existing) { ensure(existing.isSymbolicLink(), `指针路径不是链接: ${linkPath}`, 409, 'INVALID_POINTER'); await unlink(linkPath) }
    await symlink(abs, linkPath, 'junction')
    return
  }
  const tmpLink = join(dirname(linkPath), `.${relative(dirname(linkPath), linkPath)}.tmp-${uid()}`)
  await symlink(abs, tmpLink, 'dir')
  try { await rename(tmpLink, linkPath) } catch (err) { await rm(tmpLink, { force: true }).catch(() => {}); throw err }
}

async function writeStateAtomic(appRoot: string, state: Omit<ReleaseState, 'currentPath' | 'previousPath'>): Promise<void> {
  const target = join(appRoot, STATE_FILE), tmp = `${target}.tmp-${uid()}`
  await writeFile(tmp, JSON.stringify(state, null, 2) + '\n', { mode: 0o600 })
  await rename(tmp, target)
}

export async function readReleaseState(appRoot: string): Promise<ReleaseState> {
  const root = resolve(appRoot), statePath = join(root, STATE_FILE)
  let current: string | null = null, previous: string | null = null, updatedAt: string | null = null
  if (existsSync(statePath)) {
    const raw = JSON.parse(await readFile(statePath, 'utf8')) as Partial<ReleaseState>
    current = typeof raw.current === 'string' ? raw.current : null
    previous = typeof raw.previous === 'string' ? raw.previous : null
    updatedAt = typeof raw.updatedAt === 'string' ? raw.updatedAt : null
  } else {
    const ptr = (n: string) => readlink(join(root, n)).then((d) => d.replace(/[\\/]+$/, '').split(/[\\/]/).pop() ?? null).catch(() => null)
    current = await ptr('current'); previous = await ptr('previous')
  }
  return { current, previous, updatedAt, currentPath: current ? join(root, 'versions', current) : null, previousPath: previous ? join(root, 'versions', previous) : null }
}

export async function installRelease(sourceDir: string, appRoot: string, opts: InstallReleaseOptions = {}): Promise<InstallReleaseResult> {
  const srcRoot = resolve(sourceDir), root = resolve(appRoot), verified = await verifyReleaseManifest(srcRoot, opts.checksums)
  const version = (opts.version ?? verified.version ?? '').trim()
  ensure(SAFE_NAME_RE.test(version), '必须提供合法的发布版本号', 400, 'INVALID_RELEASE_VERSION')
  return withInstallLock(root, `install:${version}`, async () => {
    const versionsDir = join(root, 'versions'), targetVersionDir = join(versionsDir, version)
    await mkdir(versionsDir, { recursive: true, mode: 0o700 })
    if (existsSync(targetVersionDir)) { ensure(opts.force, `版本 ${version} 已安装`, 409, 'RELEASE_ALREADY_INSTALLED'); await rm(targetVersionDir, { recursive: true, force: true, maxRetries: 5 }) }
    const stageDir = join(versionsDir, `.staging-${version}-${uid()}`)
    await mkdir(stageDir, { recursive: true, mode: 0o700 })
    try {
      for (const rel of Object.keys(verified.files)) {
        const from = resolve(srcRoot, ...rel.split('/')), to = resolve(stageDir, ...rel.split('/'))
        ensure(inside(stageDir, to), `暂存路径越界: ${rel}`, 400, 'INVALID_RELEASE_PATH')
        await mkdir(dirname(to), { recursive: true, mode: 0o700 })
        await copyFile(from, to)
      }
      for (const m of ['manifest.json', 'SHA256SUMS']) if (existsSync(join(srcRoot, m)) && !existsSync(join(stageDir, m))) await copyFile(join(srcRoot, m), join(stageDir, m))
      await rename(stageDir, targetVersionDir)
    } catch (err) { await rm(stageDir, { recursive: true, force: true, maxRetries: 5 }).catch(() => {}); throw err }

    const prevState = await readReleaseState(root)
    const previous = prevState.current && prevState.current !== version ? prevState.current : prevState.previous
    if (previous && existsSync(join(versionsDir, previous))) await switchDirPointer(join(root, 'previous'), join(versionsDir, previous))
    await switchDirPointer(join(root, 'current'), targetVersionDir)
    await writeStateAtomic(root, { current: version, previous: previous ?? null, updatedAt: new Date().toISOString() })
    return { ok: true, version, previous: previous ?? null, appRoot: root, versionDir: targetVersionDir, currentPath: join(root, 'current'), previousPath: previous ? join(root, 'previous') : null, verifiedFiles: Object.keys(verified.files).length }
  })
}

export async function rollbackRelease(appRoot: string): Promise<RollbackReleaseResult> {
  const root = resolve(appRoot)
  return withInstallLock(root, 'rollback', async () => {
    const state = await readReleaseState(root)
    ensure(state.previous && SAFE_NAME_RE.test(state.previous), '没有可回滚的上一版本', 404, 'NO_PREVIOUS_RELEASE')
    const targetDir = join(root, 'versions', state.previous)
    ensure(existsSync(targetDir), `上一版本目录已丢失: ${state.previous}`, 404, 'PREVIOUS_RELEASE_MISSING')
    const oldCurrent = state.current
    if (oldCurrent && oldCurrent !== state.previous && existsSync(join(root, 'versions', oldCurrent))) {
      await switchDirPointer(join(root, 'previous'), join(root, 'versions', oldCurrent))
    }
    await switchDirPointer(join(root, 'current'), targetDir)
    const nextPrevious = oldCurrent && oldCurrent !== state.previous ? oldCurrent : null
    await writeStateAtomic(root, { current: state.previous, previous: nextPrevious, updatedAt: new Date().toISOString() })
    return { ok: true, rolledBackFrom: oldCurrent, current: state.previous, previous: nextPrevious, appRoot: root, currentPath: join(root, 'current') }
  })
}
