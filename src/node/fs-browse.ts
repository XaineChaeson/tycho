import { execFile } from 'node:child_process'
import { lstat, mkdir, readdir, realpath, rename, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, dirname, isAbsolute, join } from 'node:path'
import type { BrowseDirAnchor, BrowseDirEntry, BrowseDirsResult } from '../contracts/api.ts'
import { Fault, ensure, required } from '../contracts/errors.ts'
import { inside } from '../util/path.ts'

const SAFE_DIR_NAME =
  /^(?!\.{1,2}$)(?!(?:con|conin\$|conout\$|prn|aux|nul|lpt\d|com\d)(?:\..*)?$)[^\x00-\x1f\\/:*?"<>|\uFFFD]+$/i

const BROWSE_MAX_DIRS = 500

export function assertSafeDirName(name: string): string {
  const cleaned = required(name, '目录名称', 180).trim()
  ensure(cleaned.length > 0 && !/[ .]$/.test(cleaned) && SAFE_DIR_NAME.test(cleaned), '目录名称无效', 400)
  return cleaned
}

export function normalizeComparePath(p: string): string {
  if (process.platform === 'win32') {
    const slash = p.replaceAll('/', '\\')
    const cleaned = /^[a-zA-Z]:\\+$/.test(slash) ? `${slash.slice(0, 2)}\\` : slash.replace(/\\+$/, '')
    return cleaned.toLowerCase()
  }
  return p === '/' ? '/' : p.replace(/\/+$/, '')
}

export function assertValidBrowsePath(
  rawPath: string,
  label: string,
  platform: NodeJS.Platform = process.platform,
): void {
  ensure(rawPath.length <= 4000 && !rawPath.includes('\0'), `${label}路径无效`, 400, 'INVALID_PATH')
  if (platform === 'win32') {
    ensure(!/^[\\/]{2}/.test(rawPath), `${label}路径无效`, 400, 'INVALID_PATH')
    ensure(/^[A-Za-z]:[\\/]/.test(rawPath), '请提供绝对路径', 400, 'INVALID_PATH')
    return
  }
  ensure(isAbsolute(rawPath), '请提供绝对路径', 400, 'INVALID_PATH')
}

export async function resolveDirOrFault(rawPath: string, label: string): Promise<string> {
  assertValidBrowsePath(rawPath, label)
  let resolved: string
  try {
    resolved = await realpath(rawPath)
  } catch (err: any) {
    if (err?.code === 'EACCES' || err?.code === 'EPERM') {
      throw new Fault(`${label}无访问权限`, 403, 'DIR_FORBIDDEN')
    }
    throw new Fault(`${label}不存在或无法访问`, 404, 'DIR_NOT_FOUND')
  }
  if (process.platform === 'win32') {
    ensure(!/^[\\/]{2}/.test(resolved) && /^[A-Za-z]:[\\/]/.test(resolved), `${label}路径无效`, 400, 'INVALID_PATH')
  }
  const st = await stat(resolved).catch(() => null)
  ensure(st?.isDirectory(), `${label}不是目录`, 400, 'NOT_A_DIRECTORY')
  return resolved
}

async function resolveExistingDir(rawPath: string): Promise<string | null> {
  if (!rawPath) return null
  return resolveDirOrFault(rawPath, '目录').catch(() => null)
}

export function parseWindowsDrivesOutput(stdout: string): string[] {
  const seen = new Set<string>()
  const drives: string[] = []
  for (const match of stdout.matchAll(/(?:^|[\s:\0])([A-Za-z]):\\/g)) {
    const root = `${match[1]!.toUpperCase()}:\\`
    if (!seen.has(root)) {
      seen.add(root)
      drives.push(root)
    }
  }
  return drives
}

async function enumerateWindowsDrives(knownPaths: string[]): Promise<string[]> {
  const fromFsutil = await new Promise<string[] | null>((resolve) => {
    execFile(
      'fsutil',
      ['fsinfo', 'drives'],
      { timeout: 1000, windowsHide: true, encoding: 'utf8' },
      (err, stdout) => {
        if (err || !stdout) return resolve(null)
        const parsed = parseWindowsDrivesOutput(stdout)
        resolve(parsed.length > 0 ? parsed : null)
      },
    )
  })
  if (fromFsutil) return fromFsutil

  const letters = new Set<string>()
  for (const p of knownPaths) {
    const match = /^([A-Za-z]):[\\/]/.exec(p)
    if (match) letters.add(match[1]!.toUpperCase())
  }
  const verified = await Promise.all(
    [...letters].sort().map(async (letter) => {
      const root = `${letter}:\\`
      return (await stat(root).catch(() => null))?.isDirectory() ? root : null
    }),
  )
  return verified.filter((root): root is string => root !== null)
}

async function buildBrowseContext(folders: string[]): Promise<{
  anchors: BrowseDirAnchor[]
  registeredSet: Set<string>
  firstRegistered?: string
  homeDir?: string
}> {
  const registeredSet = new Set<string>()
  const resolvedFolders: string[] = []
  for (const f of folders) registeredSet.add(normalizeComparePath(f))
  const settled = await Promise.all(folders.map((f) => resolveExistingDir(f)))
  for (const real of settled) {
    if (!real) continue
    registeredSet.add(normalizeComparePath(real))
    resolvedFolders.push(real)
  }

  const anchors: BrowseDirAnchor[] = []
  const seen = new Set<string>()
  const addAnchor = (anchor: BrowseDirAnchor) => {
    const key = normalizeComparePath(anchor.path)
    if (seen.has(key)) return
    seen.add(key)
    anchors.push(anchor)
  }

  const homeDir = (await resolveExistingDir(homedir())) ?? undefined
  if (homeDir) addAnchor({ label: '~', path: homeDir, kind: 'home' })
  for (const folder of resolvedFolders) {
    addAnchor({ label: basename(folder) || folder, path: folder, kind: 'registered' })
  }
  if (process.platform === 'win32') {
    const knownPaths = [...resolvedFolders, ...folders, ...(homeDir ? [homeDir] : [])]
    const drives = await enumerateWindowsDrives(knownPaths)
    for (const root of drives) addAnchor({ label: root, path: root, kind: 'drive' })
  } else {
    addAnchor({ label: '/', path: '/', kind: 'root' })
  }

  return { anchors, registeredSet, firstRegistered: resolvedFolders[0], homeDir }
}

export async function resolveRegisteredRoots(folders: string[]): Promise<string[]> {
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

export async function resolveRegisteredCwd(folders: string[], cwd: string | undefined): Promise<string | undefined> {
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

export async function browseDirs(folders: string[], arg: string): Promise<BrowseDirsResult> {
  const payload = arg.trim() ? (JSON.parse(arg) as { path?: string; showHidden?: boolean }) : {}
  const showHidden = payload.showHidden === true
  const rawPath = typeof payload.path === 'string' ? payload.path.trim() : ''
  const { anchors, registeredSet, firstRegistered, homeDir } = await buildBrowseContext(folders)
  const resolved = rawPath
    ? await resolveDirOrFault(rawPath, '目标目录')
    : (firstRegistered ? await resolveExistingDir(dirname(firstRegistered)) : null) ??
      firstRegistered ??
      homeDir ??
      anchors[0]?.path
  ensure(resolved, '没有可浏览的目录', 404, 'DIR_NOT_FOUND')

  let rawEntries
  try {
    rawEntries = await readdir(resolved, { withFileTypes: true })
  } catch (err: any) {
    if (err?.code === 'EACCES' || err?.code === 'EPERM') {
      throw new Fault('无法读取目标目录内容（权限不足或系统保护目录）', 403, 'DIR_UNREADABLE')
    }
    throw new Fault('目标目录不存在或无法访问', 404, 'DIR_NOT_FOUND')
  }

  const candidates = rawEntries
    .filter((e) => (showHidden || !e.name.startsWith('.')) && (e.isDirectory() || e.isSymbolicLink()))
    .sort((a, b) => {
      const cmp = a.name.toLowerCase().localeCompare(b.name.toLowerCase())
      return cmp !== 0 ? cmp : a.name.localeCompare(b.name)
    })

  const dirs: BrowseDirEntry[] = []
  let truncated = false
  for (const entry of candidates) {
    const fullPath = join(resolved, entry.name)
    if (!entry.isDirectory() && !(await stat(fullPath).catch(() => null))?.isDirectory()) continue
    if (dirs.length >= BROWSE_MAX_DIRS) {
      truncated = true
      break
    }
    dirs.push({
      name: entry.name,
      path: fullPath,
      hidden: entry.name.startsWith('.'),
      registered: registeredSet.has(normalizeComparePath(fullPath)),
    })
  }

  const up = dirname(resolved)
  return {
    path: resolved,
    ...(up && up !== resolved ? { parent: up } : {}),
    platform: process.platform,
    registered: registeredSet.has(normalizeComparePath(resolved)),
    anchors,
    dirs,
    ...(truncated ? { truncated: true } : {}),
  }
}

export async function browseMkdir(arg: string): Promise<{ path: string; name: string }> {
  const payload = JSON.parse(arg || '{}') as { parent?: string; name?: string }
  const parentReal = await resolveDirOrFault(required(payload.parent, '父目录', 4000).trim(), '目标父目录')
  const name = assertSafeDirName(payload.name ?? '')
  const target = join(parentReal, name)
  ensure(inside(parentReal, target), '目录路径越界', 403, 'INVALID_PATH')
  ensure(!(await lstat(target).then(() => true, () => false)), '同名目录或文件已存在', 409, 'DIR_EXISTS')
  try {
    await mkdir(target)
  } catch (err: any) {
    if (err?.code === 'EEXIST') throw new Fault('同名目录或文件已存在', 409, 'DIR_EXISTS')
    if (err?.code === 'EACCES' || err?.code === 'EPERM') throw new Fault('无权在此目录创建子目录', 403, 'DIR_FORBIDDEN')
    throw err
  }
  return { path: await realpath(target), name }
}

export async function createDir(folders: string[], arg: string): Promise<{ path: string; name: string }> {
  const payload = JSON.parse(arg) as { parent?: string; name?: string }
  const roots = await resolveRegisteredRoots(folders)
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

export async function renameDir(
  folders: string[],
  arg: string,
): Promise<{ oldPath: string; path: string; name: string }> {
  const payload = JSON.parse(arg) as { path?: string; newName?: string }
  const sourceReal = await realpath(required(payload.path, '目标目录'))
  const roots = await resolveRegisteredRoots(folders)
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

export async function listDirectories(
  folders: string[],
  arg: string,
): Promise<{ path: string; folders: string[]; files: Array<{ name: string; size: number }>; parent?: string }> {
  const roots = await resolveRegisteredRoots(folders)
  ensure(roots.length > 0, '没有可用的已登记工作目录', 404)
  let targetPath: string
  try {
    targetPath = await realpath(arg || roots[0]!)
  } catch {
    throw new Fault('目标目录不存在或无法访问', 404, 'DIR_NOT_FOUND')
  }
  const root = roots.find((candidate) => inside(candidate, targetPath))
  ensure(root, '只能查看已登记工作目录', 403)
  const subFolders: string[] = []
  const files: Array<{ name: string; size: number }> = []
  for (const entry of (await readdir(targetPath, { withFileTypes: true })).slice(0, 2000)) {
    if (entry.isDirectory()) subFolders.push(entry.name)
    if (entry.isFile()) {
      const info = await stat(join(targetPath, entry.name)).catch(() => null)
      files.push({ name: entry.name, size: info?.size ?? 0 })
    }
  }
  return {
    path: targetPath,
    folders: subFolders,
    files,
    parent: targetPath === root ? undefined : dirname(targetPath),
  }
}
