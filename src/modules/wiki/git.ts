import { execFile, execFileSync, type ExecException } from 'node:child_process'
import { existsSync, lstatSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { lstat, mkdir, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, delimiter, dirname, isAbsolute, join, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { Fault, ensure } from '../../contracts/errors.ts'
import type { Hub } from '../../host/hub.ts'
import type { Store } from '../../store/store.ts'
import { inside } from '../../util/path.ts'

export type Vault = { id: string; name: string; projects: string[]; branch: string; remote?: string; writePrefixes?: string[] }
export type Blob = { path: string; blob: string; content: string }
export type CommitEntry = { commit: string; parent?: string; time: string; title: string; files: string[] }
type Env = Record<string, string>
const inflight = new Map<string, Promise<unknown>>()
const SHA_RE = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/
const NETWORK_CMDS = new Set(['clone', 'fetch', 'pull', 'push', 'ls-remote'])
const WIN32_MSYS2_RETRY_CMDS = new Set([
  'clone', 'fetch', 'ls-remote', 'pull', 'push',
  'rev-parse', 'ls-tree', 'cat-file', 'log', 'status', 'symbolic-ref',
  'merge-base', 'diff-tree', 'rev-list', 'ls-files', 'remote', 'check-ref-format', 'config',
])
const MSYS2_TRANSIENT_RE =
  /\*\*\* fatal error - (?:add_item|cygheap|couldn't create signal pipe|Unable to remap)|msys-2\.0\.dll|Couldn't reserve space for cygwin's heap|(?:sh\.exe|msys-2\.0\.dll|\*\*\* fatal error)[^\r\n]*errno 1\b/i
const MAX_WIN32_MSYS2_ATTEMPTS = 3
const GITHUB_HEADER_KEY = 'http.https://github.com/.extraHeader'
let configEnvOk: boolean | undefined

export function isGitHubHttpsUrl(remote?: string): boolean {
  try { const u = new URL((remote ?? '').trim()); return u.protocol === 'https:' && u.hostname.toLowerCase() === 'github.com' && !u.username && !u.password }
  catch { return false }
}

export function readGitHubToken(dataDir?: string): string | undefined {
  if (!dataDir) return undefined
  const file = join(dataDir, 'secrets', 'github')
  try { const st = lstatSync(file); if (!st.isFile() || st.isSymbolicLink()) return undefined } catch { return undefined }
  const raw = readFileSync(file, 'utf8').trim()
  if (!raw) return undefined
  let token = raw
  if (raw[0] === '{') { try { const p = JSON.parse(raw) as Record<string, unknown>, v = p.token ?? p.pat ?? p.access_token; token = typeof v === 'string' ? v.trim() : '' } catch { return undefined } }
  return token && !/[\x00-\x1f\x7f]/.test(token) ? token : undefined
}
export function scrubGitSecrets(text: string, token?: string): string {
  const b64 = token ? Buffer.from(`x-access-token:${token}`, 'utf8').toString('base64') : ''
  return (token ? text.split(b64).join('[REDACTED]').split(token).join('[REDACTED]') : text)
    .replace(/AUTHORIZATION:\s*basic\s+[A-Za-z0-9+/=]+/gi, 'AUTHORIZATION: basic [REDACTED]')
    .replace(/\b(?:gh[pousr]_[A-Za-z0-9_]{8,}|github_pat_[A-Za-z0-9_]{8,})\b/g, '[REDACTED]')
    .replace(/(https?:\/\/)[^/\s@]+@/gi, '$1[REDACTED]@')
}
export function githubAuthEnv(remote?: string, dataDir?: string, baseEnv?: Env): Env {
  const token = isGitHubHttpsUrl(remote) ? readGitHubToken(dataDir) : undefined
  if (!token) return baseEnv ?? {}
  const prev = Number(baseEnv?.GIT_CONFIG_COUNT ?? 0), idx = Number.isInteger(prev) && prev > 0 ? prev : 0
  return { ...(baseEnv ?? {}), GIT_CONFIG_COUNT: String(idx + 1), [`GIT_CONFIG_KEY_${idx}`]: GITHUB_HEADER_KEY, [`GIT_CONFIG_VALUE_${idx}`]: `AUTHORIZATION: basic ${Buffer.from(`x-access-token:${token}`, 'utf8').toString('base64')}` }
}
function readOriginUrl(cwd: string): string | undefined {
  for (const cfg of [join(cwd, '.git', 'config'), join(cwd, 'config')]) {
    let text: string; try { text = readFileSync(cfg, 'utf8') } catch { continue }
    let inOrigin = false
    for (const line of text.split(/\r?\n/).map((l) => l.trim())) {
      if (!line || line[0] === '#' || line[0] === ';') continue
      if (line[0] === '[') { inOrigin = /^\[remote\s+"origin"\]$/i.test(line); continue }
      const m = inOrigin ? /^url\s*=\s*(.+)$/i.exec(line) : null; if (m) return m[1]!.trim()
    }
  }
}
function gitSupportsConfigEnv(): boolean {
  if (configEnvOk !== undefined) return configEnvOk
  try { const m = /(\d+)\.(\d+)/.exec(execFileSync('git', ['--version'], { encoding: 'utf8', windowsHide: true, timeout: 5000 })); configEnvOk = m ? Number(m[1]) > 2 || (Number(m[1]) === 2 && Number(m[2]) >= 31) : true }
  catch { configEnvOk = true }
  return configEnvOk
}
export function resolveGitAuthEnv(cwd: string, args: string[], env?: Env): { env: Env; token?: string; remote?: string } {
  const base = env ?? {}
  if (!NETWORK_CMDS.has(args[0] ?? '') || Object.values(base).some((v) => v.toLowerCase() === GITHUB_HEADER_KEY.toLowerCase())) return { env: base }
  const parent = dirname(resolve(cwd)), dataDir = basename(parent) === 'wiki' || basename(parent) === 'skill-index' ? dirname(parent) : undefined
  const remote = args.find(isGitHubHttpsUrl) ?? readOriginUrl(cwd), token = isGitHubHttpsUrl(remote) ? readGitHubToken(dataDir) : undefined
  return token ? { env: githubAuthEnv(remote, dataDir, base), token, remote } : { env: base }
}
function makeAskpass(token: string): { dir: string; env: Env } {
  const dir = mkdtempSync(join(tmpdir(), 'tycho-askpass-')), win = process.platform === 'win32', file = join(dir, win ? 'askpass.cmd' : 'askpass.sh')
  writeFileSync(file, win ? '@echo off\r\necho %~1 | findstr /i "username" >nul && (echo x-access-token) || (echo %TYCHO_GIT_TOKEN%)\r\n' : '#!/bin/sh\ncase "$1" in *[Uu]sername*) printf "%s\\n" "x-access-token" ;; *) printf "%s\\n" "$TYCHO_GIT_TOKEN" ;; esac\n', { mode: 0o700 })
  return { dir, env: { GIT_ASKPASS: file, TYCHO_GIT_TOKEN: token } }
}

export async function exclusive<T>(path: string, work: () => Promise<T>) {
  const prior = inflight.get(path)
  const task = prior ? prior.then(work, work) : work()
  inflight.set(path, task)
  try { return await task } finally { if (inflight.get(path) === task) inflight.delete(path) }
}

export function location(hub: Hub, id: string) {
  ensure(/^[A-Za-z0-9_-]{1,128}$/.test(id), '知识库编号无效')
  const db = hub.store.db.location()
  ensure(db, '知识库需要持久存储')
  return join(dirname(db), 'wiki', id)
}

export const isBareRepo = (dir: string) =>
  !existsSync(join(dir, '.git')) && existsSync(join(dir, 'HEAD')) && existsSync(join(dir, 'objects'))

export function allowedCloneRoots(store?: Store): string[] {
  const roots = (process.env.TYCHO_LOCAL_CLONE_ROOTS ?? '').split(delimiter).map((s) => s.trim()).filter(Boolean)
  if (store) {
    const db = store.db.location()
    if (db) roots.push(dirname(db))
    for (const m of store.listMachines()) roots.push(...m.folders)
    const extra = store.getMeta<string[]>('wiki-config', 'clone-roots')
    if (Array.isArray(extra)) roots.push(...extra)
  }
  return [...new Set(roots.map((r) => resolve(r)))]
}

export async function command(cwd: string, args: string[], input?: string, env?: Env, optional = false): Promise<Buffer> {
  const subcmd = args[0] ?? ''
  const hooksPath = (args.includes('--bare') || isBareRepo(cwd)) ? join(cwd, 'tycho-empty-hooks') : join(cwd, '.git', 'tycho-empty-hooks')
  const resolved = resolveGitAuthEnv(cwd, args, env)
  const baseEnv = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.toUpperCase().startsWith('GIT_')))
  const canRetryMsys2 = process.platform === 'win32' && WIN32_MSYS2_RETRY_CMDS.has(subcmd)
  const maxAttempts = canRetryMsys2 ? MAX_WIN32_MSYS2_ATTEMPTS : 1

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    let extraEnv = resolved.env, askpassDir: string | undefined
    if (resolved.token && !gitSupportsConfigEnv()) {
      const ap = makeAskpass(resolved.token)
      askpassDir = ap.dir
      extraEnv = { ...(env ?? {}), ...ap.env }
    }
    const result = await new Promise<{ ok: true; out: Buffer } | { ok: false; err: ExecException; stderr: string }>((resolveRun) => {
      const git = execFile('git', [
        '-c', 'core.longpaths=true', '-c', 'core.autocrlf=false', '-c', 'core.quotePath=false', '-c', 'core.hooksPath=' + hooksPath,
        '-c', 'user.name=Tycho', '-c', 'user.email=tycho@localhost', '-c', 'commit.gpgSign=false',
        '-c', 'core.fsmonitor=false', '-c', 'protocol.ext.allow=never', ...(askpassDir ? ['-c', 'credential.helper='] : []), '--literal-pathspecs', ...args,
      ], {
        cwd, encoding: 'buffer', windowsHide: true, timeout: 60000, maxBuffer: 64 * 1024 * 1024,
        env: { ...baseEnv, GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0', ...extraEnv },
      }, (err, out, stderr) => {
        if (askpassDir) rmSync(askpassDir, { recursive: true, force: true })
        if (!err) return resolveRun({ ok: true, out })
        resolveRun({ ok: false, err, stderr: Buffer.isBuffer(stderr) ? stderr.toString('utf8') : String(stderr ?? '') })
      })
      git.stdin?.on('error', () => {})
      git.stdin?.end(input)
    })
    if (result.ok) return result.out
    if (canRetryMsys2 && attempt < maxAttempts && MSYS2_TRANSIENT_RE.test(result.stderr)) {
      if (subcmd === 'clone' && args.at(-1) === '.') {
        await rm(join(cwd, '.git'), { recursive: true, force: true, maxRetries: 5 }).catch(() => {})
      }
      await delay(150 + Math.floor(Math.random() * 251))
      continue
    }
    if (optional && result.err.code === 1) return Buffer.alloc(0)
    throw new Fault(scrubGitSecrets('Git ' + subcmd + ' 未完成，请检查仓库、分支、文件改动和远端登录。', resolved.token), 409)
  }
  throw new Fault(scrubGitSecrets('Git ' + subcmd + ' 未完成，请检查仓库、分支、文件改动和远端登录。', resolved.token), 409)
}

const git = async (dir: string, ...args: string[]) => (await command(dir, args)).toString().trimEnd()
export const head = (dir: string) => git(dir, 'rev-parse', '--verify', 'HEAD')
export const dirty = async (dir: string) => !!await git(dir, 'status', '--porcelain=v1', '--untracked-files=all')
const branch = (dir: string) => git(dir, 'symbolic-ref', '--short', 'HEAD')

export async function verifyCommit(dir: string, sha: string): Promise<string> {
  ensure(SHA_RE.test(sha), '提交号无效')
  return (await git(dir, 'rev-parse', '--verify', `${sha}^{commit}`)).trim()
}

export function endpoint(remote: string, allowedRoots?: string[]) {
  ensure(!/[\x00-\x1f]/.test(remote) && !remote.startsWith('-'), '仓库地址无效')
  if (/^git@[\w.-]+:[\w./-]+$/.test(remote)) return
  if (isAbsolute(remote)) {
    ensure(!remote.startsWith('\\\\') && !remote.startsWith('//'), '不支持网络共享路径作为本地仓库', 403, 'LOCAL_CLONE_DENIED')
    ensure(!remote.split(/[\\/]/).includes('..'), '本地仓库路径不能包含相对穿越段', 400, 'INVALID_PATH')
    let info
    try { info = lstatSync(remote) } catch { throw new Fault('本地仓库路径不存在', 404, 'LOCAL_CLONE_NOT_FOUND') }
    ensure(info.isDirectory() && !info.isSymbolicLink(), '本地仓库必须是真实目录而非链接', 403, 'LOCAL_CLONE_DENIED')
    const real = realpathSync(remote)
    ensure(existsSync(join(real, '.git')) || isBareRepo(real), '本地路径不是有效的 Git 仓库', 400, 'LOCAL_CLONE_INVALID')
    const roots = [...new Set([...(allowedRoots ?? []), ...(process.env.TYCHO_LOCAL_CLONE_ROOTS ?? '').split(delimiter).map((s) => s.trim()).filter(Boolean)])]
    if (roots.length) {
      const ok = roots.some((r) => { try { return inside(realpathSync(r), real) } catch { return inside(resolve(r), real) } })
      ensure(ok, '本地仓库路径不在允许的克隆根目录内。', 403, 'LOCAL_CLONE_DENIED')
    }
    return
  }
  ensure(URL.canParse(remote), '请填写 Git 仓库地址，或主机上的绝对路径')
  const url = new URL(remote)
  ensure(['https:', 'ssh:'].includes(url.protocol) && !url.password && !url.search && !url.hash && (!url.username || url.protocol === 'ssh:'), '请使用不含凭据的 Git 地址，通过主机 Git 登录。')
}

export async function initialize(dir: string, remote?: string, ref?: string, allowedRoots?: string[]) {
  if (remote) endpoint(remote, allowedRoots)
  const branchName = ref || 'main'
  ensure(/^[\p{L}\d_][\p{L}\d./_-]*$/u.test(branchName), '分支名无效')
  const parent = dirname(dir)
  await mkdir(parent, { recursive: true, mode: 0o700 })
  ensure(!(await lstat(parent)).isSymbolicLink(), '知识库根目录不能是链接')
  await mkdir(dir, { mode: 0o700 })
  if (remote) await git(dir, 'clone', '-c', 'core.longpaths=true', '--no-hardlinks', '--no-recurse-submodules', '--template=', ...(ref ? ['--branch', ref] : []), '--', remote, '.')
  else await git(dir, 'init', '-q', '--template=', '-b', branchName)
  if (!(await command(dir, ['rev-parse', '--verify', '--quiet', 'HEAD'], undefined, undefined, true)).length) {
    await git(dir, 'symbolic-ref', 'HEAD', 'refs/heads/' + branchName)
    await git(dir, 'commit', '--allow-empty', '-qm', '建立知识库')
  }
  return branch(dir)
}

export async function checkout(dir: string, v: Vault) {
  for (const path of [dirname(dir), dir, join(dir, '.git')]) {
    const info = await lstat(path).catch(() => null)
    ensure(info?.isDirectory() && !info.isSymbolicLink(), '知识库目录无效或被替换', 409)
  }
  const [root, commit, ref] = (await git(dir, 'rev-parse', '--show-toplevel', 'HEAD', '--abbrev-ref', 'HEAD')).split(/\r?\n/)
  ensure(resolve(root) === resolve(dir), '知识库工作目录不一致', 409)
  ensure(ref === v.branch, '知识库已切换分支，请恢复已登记的分支。', 409)
  return commit
}

const clean = async (dir: string) => ensure(!await dirty(dir), '知识库存在未提交改动。请先在主机提交或另存，再同步。', 409)

const cache = new Map<string, Blob[]>()
export async function snapshot(dir: string, current: string, revision?: string): Promise<{ commit: string; pages: Blob[] }> {
  const commit = revision ?? current
  if (commit !== current) {
    ensure(SHA_RE.test(commit), '提交号无效')
    await git(dir, 'merge-base', '--is-ancestor', commit, current)
  }
  const key = dir + '@' + commit
  const cached = cache.get(key)
  if (cached) return { commit, pages: cached }
  const tree = await git(dir, 'ls-tree', '-r', '-z', '--full-tree', commit)
  const paths = tree.split('\0').flatMap((entry) => {
    const m = /^100(?:644|755) blob (\w+)\t([^\x00-\x1f]+\.md)$/iu.exec(entry)
    return m ? [{ path: m[2], blob: m[1] }] : []
  })
  if (!paths.length) return { commit, pages: [] }
  const bytes = await command(dir, ['cat-file', '--batch'], paths.map((p) => p.blob + '\n').join(''))
  let offset = 0
  const pages = paths.map(({ path, blob }) => {
    const newline = bytes.indexOf(10, offset)
    const [sha, type, n] = bytes.toString('ascii', offset, newline).split(' ')
    ensure(sha === blob && type === 'blob' && /^\d+$/.test(n) && bytes[newline + 1 + Number(n)] === 10, 'Git 页面读取不完整')
    offset = newline + Number(n) + 2
    const content = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes.subarray(newline + 1, offset - 1))
    return { path, blob, content }
  })
  if (bytes.length <= 4 * 1024 * 1024) {
    if (cache.size >= 4) cache.delete(cache.keys().next().value!)
    cache.set(key, pages)
  }
  return { commit, pages }
}

export async function historyWithFiles(dir: string, path?: string, ref = 'HEAD'): Promise<CommitEntry[]> {
  const raw = (await command(dir, ['log', '--max-count=100', '-m', '--first-parent', '--name-only', '-z', '--format=%x1e%H%x1f%P%x1f%aI%x1f%s%x1f', ref, '--', ...(path ? [path] : [])])).toString('utf8')
  const entries: CommitEntry[] = [], seen = new Set<string>()
  for (const chunk of raw.split('\x1e')) {
    if (!chunk) continue
    const i1 = chunk.indexOf('\x1f'), i2 = chunk.indexOf('\x1f', i1 + 1), i3 = chunk.indexOf('\x1f', i2 + 1), i4 = chunk.indexOf('\x1f', i3 + 1)
    if (i1 < 0 || i2 < 0 || i3 < 0 || i4 < 0) continue
    const commit = chunk.slice(0, i1).trim()
    if (!commit || seen.has(commit)) continue
    seen.add(commit)
    const parent = chunk.slice(i1 + 1, i2).trim().split(/\s+/)[0] || undefined
    const files = chunk.slice(i4 + 1).split('\0').map((s) => s.replace(/^[\r\n]+|[\r\n]+$/g, '')).filter(Boolean)
    entries.push({ commit, ...(parent ? { parent } : {}), time: chunk.slice(i2 + 1, i3), title: chunk.slice(i3 + 1, i4), files })
  }
  return entries
}

const updatedTimesCache = new Map<string, Map<string, string>>()

export async function pageUpdatedTimes(dir: string, ref = 'HEAD', maxCommits = 200): Promise<Map<string, string>> {
  const cacheable = SHA_RE.test(ref) && maxCommits === 200
  const key = cacheable ? `${dir}@${ref}` : ''
  if (cacheable) {
    const cached = updatedTimesCache.get(key)
    if (cached) return cached
  }
  const raw = (
    await command(dir, [
      'log', `--max-count=${maxCommits}`, '-m', '--first-parent', '--name-only', '-z', '--format=%x1e%aI%x1f', ref,
    ])
  ).toString('utf8')
  const out = new Map<string, string>()
  for (const chunk of raw.split('\x1e')) {
    if (!chunk) continue
    const sep = chunk.indexOf('\x1f')
    if (sep < 0) continue
    const time = chunk.slice(0, sep).trim()
    if (!time) continue
    for (const rawFile of chunk.slice(sep + 1).split('\0')) {
      const file = rawFile.replace(/^[\r\n]+|[\r\n]+$/g, '')
      if (file && !out.has(file)) out.set(file, time)
    }
  }
  if (cacheable) {
    if (updatedTimesCache.size >= 4) updatedTimesCache.delete(updatedTimesCache.keys().next().value!)
    updatedTimesCache.set(key, out)
  }
  return out
}

export async function commitChangedFiles(dir: string, commit: string): Promise<{ parent: string; files: string[] }> {
  const verified = await verifyCommit(dir, commit)
  const parent = (await git(dir, 'rev-parse', '--verify', `${verified}^`)).trim()
  const raw = (await command(dir, ['diff-tree', '--no-commit-id', '--name-only', '-r', '-z', parent, verified])).toString('utf8')
  return { parent, files: raw.split('\0').filter(Boolean) }
}

async function withIndex<T>(dir: string, base: string, title: string, mutate: (run: (a: string[], d?: string) => Promise<string>, env: Env) => Promise<T>) {
  await clean(dir)
  const scratch = await mkdtemp(join(dir, '.git', 'tycho-'))
  try {
    const env = { GIT_INDEX_FILE: join(scratch, 'index') }
    const run = async (args: string[], data?: string) => (await command(dir, args, data, env)).toString().trim()
    await run(['read-tree', base])
    const extra = await mutate(run, env)
    const tree = await run(['write-tree'])
    const commit = await run(['commit-tree', tree, '-p', base], title + '\n')
    await clean(dir)
    ensure(await head(dir) === base, '知识库已更新，请重新读取页面。', 409)
    await git(dir, 'merge', '--ff-only', '--no-overwrite-ignore', commit)
    ensure(await head(dir) === commit, '知识库写入未确认，请检查历史。', 409)
    return { commit, extra }
  } finally { await rm(scratch, { recursive: true, force: true, maxRetries: 5 }) }
}

function parseStagedNormalFile(existing: string, path: string, missingMessage: string): { mode: '100644' | '100755'; blob: string } {
  const lines = existing ? existing.split(/\r?\n/).filter(Boolean) : []
  ensure(lines.length > 0, missingMessage, 404, 'NOT_FOUND')
  ensure(lines.length === 1, '页面必须是普通文件')
  const m = /^(100(?:644|755)) ([0-9a-f]+)\s+0\t(.+)$/i.exec(lines[0]!)
  ensure(m && m[3] === path, '页面必须是普通文件')
  return { mode: m[1] as '100644' | '100755', blob: m[2]! }
}

export async function save(dir: string, base: string, path: string, content: string, title: string) {
  const res = await withIndex(dir, base, title, async (run) => {
    const blob = await run(['hash-object', '-w', '--stdin'], content)
    const existing = await run(['ls-files', '--stage', '--', path])
    ensure(!existing || /^100(?:644|755) /.test(existing), '页面必须是普通文件')
    await run(['update-index', '--add', '--cacheinfo', existing.startsWith('100755 ') ? '100755' : '100644', blob, path])
    return blob
  })
  return { commit: res.commit, blob: res.extra }
}

export async function remove(dir: string, base: string, path: string, title: string) {
  const res = await withIndex(dir, base, title, async (run) => {
    const existing = await run(['ls-files', '--stage', '--', path])
    parseStagedNormalFile(existing, path, '未找到要删除的页面。')
    await run(['update-index', '--force-remove', '--', path])
  })
  return { commit: res.commit }
}

export async function move(dir: string, base: string, fromPath: string, toPath: string, title: string, content?: string) {
  ensure(fromPath !== toPath, '源路径与目标路径相同。', 400)
  const res = await withIndex(dir, base, title, async (run, env) => {
    const existing = await run(['ls-files', '--stage', '--', fromPath])
    const src = parseStagedNormalFile(existing, fromPath, '未找到要移动的页面。')
    const stagedList = (await command(dir, ['ls-files', '-z'], undefined, env)).toString('utf8').split('\0').filter(Boolean)
    const toLower = toPath.toLowerCase()
    ensure(
      !stagedList.some((p) => p !== fromPath && p.toLowerCase() === toLower),
      '目标路径已存在同名页面（含大小写冲突）。',
      409,
    )
    const blob = content !== undefined ? await run(['hash-object', '-w', '--stdin'], content) : src.blob
    await run(['update-index', '--force-remove', '--', fromPath])
    await run(['update-index', '--add', '--cacheinfo', src.mode, blob, toPath])
    return blob
  })
  return { commit: res.commit, blob: res.extra }
}

export async function revertCommitFiles(dir: string, base: string, parent: string, files: string[], title: string) {
  const res = await withIndex(dir, base, title, async (run, env) => {
    for (const path of files) {
      const entry = (await command(dir, ['ls-tree', '-z', parent, '--', path], undefined, env, true)).toString('utf8').split('\0')[0]
      if (entry) {
        const m = /^(100(?:644|755)) blob (\w+)\t/.exec(entry)
        ensure(m, '待回退文件必须是普通文件')
        await run(['update-index', '--add', '--cacheinfo', m[1], m[2], path])
      } else await run(['update-index', '--force-remove', '--', path])
    }
  })
  return res.commit
}

async function prepareRemote(dir: string, v: Vault, allowedRoots?: string[]) {
  ensure(v.remote, '此知识库尚未连接 Git 远端')
  endpoint(v.remote, allowedRoots)
  ensure(await git(dir, 'remote', 'get-url', 'origin') === v.remote, '远端地址已更改，请检查登记。', 409)
  await clean(dir)
  const ref = 'refs/heads/' + v.branch
  await git(dir, 'check-ref-format', ref)
  return { ref, before: await head(dir), found: await git(dir, 'ls-remote', '--heads', 'origin', ref) }
}

export async function sync(dir: string, v: Vault, allowedRoots?: string[]) {
  const { ref, before, found } = await prepareRemote(dir, v, allowedRoots)
  if (found) {
    await git(dir, 'fetch', '--no-tags', 'origin', ref)
    const remote = await git(dir, 'rev-parse', '--verify', 'FETCH_HEAD')
    const [localAhead, remoteAhead] = (await git(dir, 'rev-list', '--left-right', '--count', before + '...' + remote)).split(/\s+/).map(Number)
    ensure(!localAhead || !remoteAhead, '本地和远端均有新提交。请先在主机合并冲突，双方版本均已保留。', 409)
    await clean(dir)
    ensure(await head(dir) === before, '同步期间本地发生了变更，请重新同步。', 409)
    if (remoteAhead) await git(dir, 'merge', '--ff-only', '--no-overwrite-ignore', remote)
    if (!localAhead) return { commit: remote, state: remoteAhead ? 'pulled' : 'current' }
  }
  await git(dir, 'push', 'origin', before + ':' + ref)
  return { commit: before, state: 'pushed' }
}

export async function push(dir: string, v: Vault, allowedRoots?: string[]) {
  const { ref, before, found } = await prepareRemote(dir, v, allowedRoots)
  if (found) {
    const remoteSha = found.split(/\s+/)[0]
    if (remoteSha === before) return { commit: before, ref, state: 'current' }
    await git(dir, 'fetch', '--no-tags', 'origin', ref)
    const [localAhead, remoteAhead] = (await git(dir, 'rev-list', '--left-right', '--count', before + '...' + remoteSha)).split(/\s+/).map(Number)
    ensure(remoteAhead === 0, '远端分支领先或已分叉，请先同步再推送（禁止强推）。', 409, 'WIKI_PUSH_NON_FF')
    if (localAhead === 0) return { commit: before, ref, state: 'current' }
  }
  await git(dir, 'push', 'origin', before + ':' + ref)
  const verified = (await git(dir, 'ls-remote', '--heads', 'origin', ref)).split(/\s+/)[0]
  ensure(verified === before, '远端推送引用校验失败。', 409, 'WIKI_PUSH_VERIFY_FAILED')
  return { commit: before, ref, state: 'pushed' }
}
