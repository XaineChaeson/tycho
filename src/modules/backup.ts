import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { createReadStream, existsSync } from 'node:fs'
import { chmod, copyFile, lstat, mkdir, mkdtemp, readdir, readFile, rm, rmdir, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, isAbsolute, join, posix, relative, resolve, sep } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { Fault, ensure, uid } from '../contracts/errors.ts'
import type { Route } from '../host/server.ts'
import { HOST_SCHEMA_VERSION } from '../store/schema.ts'
import { Store } from '../store/store.ts'
import { renameWithRetry } from '../util/fs.ts'
import { inside } from '../util/path.ts'

export const BACKUP_MARKER = '.tycho-backup'
export const BACKUP_MANIFEST = 'backup.json'
export const RESTORE_META_NS = 'restore'
export const RESTORE_META_KEY = 'pending'

const VAULT_ID_RE = /^[A-Za-z0-9_-]{1,128}$/
const SAFE_NAME_RE = /^[A-Za-z0-9._-]{1,128}$/
const SHA256_RE = /^[a-f0-9]{64}$/

export type BackupFileEntry = { path: string; sha256: string; size: number }
export type BackupWikiEntry = {
  id: string
  name: string
  branch: string
  remote?: string
  bundle: string
  sha256: string
  size: number
  head?: string
}
export type BackupManifest = {
  format: 1
  version: string
  createdAt: string
  schemaVersion: number
  label?: string
  excluded: string[]
  db: { file: 'host.db'; sha256: string; size: number; quickCheck: 'ok' }
  files: BackupFileEntry[]
  wikis: BackupWikiEntry[]
}
export type CreateBackupOptions = { store?: Store; label?: string; version?: string; ignoreMissingWikis?: boolean }
export type CreateBackupResult = { ok: true; backupDir: string; manifest: BackupManifest }
export type VerifyBackupResult = {
  ok: boolean
  backupDir: string
  manifest?: BackupManifest
  checkedFiles: number
  checkedWikis: number
  errors: string[]
}
export type RestorePendingState = {
  status: 'pending'
  restoredAt: string
  backupCreatedAt: string
  backupDir: string
  pausedRules: number
  filesRestored: number
  wikisRestored: number
}
export type RestoreBackupOptions = { verify?: boolean }
export type RestoreBackupResult = {
  ok: true
  backupDir: string
  targetDataDir: string
  pausedRules: number
  restoredFiles: number
  restoredWikis: number
  restorePending: RestorePendingState
}
export type DoctorCheckStatus = 'ok' | 'warn' | 'fail'
export type DoctorCheck = {
  name: string
  status: DoctorCheckStatus
  message: string
  details?: Record<string, unknown>
}
export type StorageBreakdown = {
  totalBytes: number
  dbBytes: number
  walBytes: number
  filesBytes: number
  wikiBytes: number
  secretsBytes: number
  backupsBytes: number
  otherBytes: number
}
export type DoctorOptions = { storage?: boolean; store?: Store }
export type DoctorReport = {
  ok: boolean
  hostData: string
  checkedAt: string
  schemaVersion: number | null
  restorePending: RestorePendingState | null
  checks: DoctorCheck[]
  storage?: StorageBreakdown
}
export type BackupSummary = {
  id: string
  path: string
  createdAt: string
  label?: string
  version: string
  schemaVersion: number
  dbSize: number
  fileCount: number
  wikiCount: number
}

const runGit = (cwd: string, args: string[]) =>
  new Promise<string>((done, reject) => {
    const env = Object.fromEntries(
      Object.entries(process.env).filter(([k]) => !k.toUpperCase().startsWith('GIT_')),
    )
    execFile(
      'git',
      [
        '-c', 'core.longpaths=true',
        '-c', 'core.autocrlf=false',
        '-c', 'core.quotePath=false',
        '-c', `core.hooksPath=${join(cwd, 'tycho-empty-hooks')}`,
        '-c', 'core.fsmonitor=false',
        '-c', 'protocol.ext.allow=never',
        ...args,
      ],
      {
        cwd,
        encoding: 'utf8',
        windowsHide: true,
        timeout: 60_000,
        maxBuffer: 32 * 1024 * 1024,
        env: { ...env, GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0' },
      },
      (err, stdout, stderr) =>
        err
          ? reject(new Fault(`Git ${args[0]} 失败: ${(stderr || err.message).trim()}`, 409, 'GIT_COMMAND_FAILED'))
          : done(stdout.trimEnd()),
    )
  })

async function sha256File(filePath: string): Promise<{ sha256: string; size: number }> {
  const hash = createHash('sha256')
  let size = 0
  await new Promise<void>((done, reject) =>
    createReadStream(filePath)
      .on('data', (c: string | Buffer) => {
        const b = typeof c === 'string' ? Buffer.from(c) : c
        size += b.length
        hash.update(b)
      })
      .on('end', () => done())
      .on('error', reject),
  )
  return { sha256: hash.digest('hex'), size }
}

function safeRelPosix(relPath: string): string {
  const norm = relPath.split(sep).join('/')
  ensure(
    norm.length > 0 && !norm.startsWith('/') && !isAbsolute(relPath) && !norm.split('/').includes('..') && !norm.includes('\0'),
    `非法相对路径: ${relPath}`,
    400,
    'INVALID_PATH',
  )
  return norm
}

async function walkRegularFiles(rootDir: string, cur = rootDir, out: string[] = []): Promise<string[]> {
  if (!existsSync(cur)) return out
  for (const e of (await readdir(cur, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name))) {
    const full = join(cur, e.name), info = await lstat(full)
    if (info.isSymbolicLink()) continue
    if (info.isDirectory()) await walkRegularFiles(rootDir, full, out)
    else if (info.isFile()) out.push(safeRelPosix(relative(rootDir, full)))
  }
  return out
}

async function dirSizeBytes(target: string): Promise<number> {
  const info = await lstat(target).catch(() => null)
  if (!info || info.isSymbolicLink()) return 0
  if (info.isFile()) return info.size
  if (!info.isDirectory()) return 0
  let total = 0
  for (const e of await readdir(target, { withFileTypes: true })) total += await dirSizeBytes(join(target, e.name))
  return total
}

function checkSqlite(dbPath: string): { ok: boolean; quickCheck: string; userVersion: number } {
  const db = new DatabaseSync(dbPath, { readOnly: true })
  try {
    const rows = db.prepare('PRAGMA quick_check').all() as Array<{ quick_check?: string }>
    const quick = rows.length === 1 && rows[0]?.quick_check === 'ok' ? 'ok' : rows.map((r) => String(r.quick_check ?? '')).join('; ')
    const ver = db.prepare('PRAGMA user_version').get() as { user_version?: number } | undefined
    return { ok: quick === 'ok', quickCheck: quick || 'unknown', userVersion: Number(ver?.user_version ?? 0) }
  } finally { db.close() }
}

async function verifyBundle(bundlePath: string): Promise<void> {
  const scratch = await mkdtemp(join(tmpdir(), 'tycho-bundle-verify-'))
  try { await runGit(scratch, ['init', '-q', '--bare', '--template=']); await runGit(scratch, ['bundle', 'verify', resolve(bundlePath)]) }
  finally { await rm(scratch, { recursive: true, force: true, maxRetries: 5 }).catch(() => {}) }
}

async function ensureEmptyOrNew(targetDir: string, code: string, msg: string): Promise<boolean> {
  const info = await lstat(targetDir).catch(() => null)
  if (!info) return false
  ensure(!info.isSymbolicLink() && info.isDirectory() && (await readdir(targetDir)).length === 0, msg, 409, code)
  return true
}

async function commitStage(stageDir: string, targetDir: string, existedEmpty: boolean): Promise<void> {
  if (existedEmpty) {
    ensure((await readdir(targetDir)).length === 0, '目标目录在提交前变为非空', 409, 'TARGET_DIR_NOT_EMPTY')
    await rmdir(targetDir)
  }
  await renameWithRetry(stageDir, targetDir)
}

export async function createBackup(hostData: string, destDir: string, opts?: CreateBackupOptions): Promise<CreateBackupResult> {
  const srcRoot = resolve(hostData), dstRoot = resolve(destDir), srcDb = join(srcRoot, 'host.db')
  ensure(existsSync(srcDb) || Boolean(opts?.store), '源数据目录缺少 host.db', 404, 'HOST_DB_MISSING')
  await mkdir(dirname(dstRoot), { recursive: true, mode: 0o700 })
  const existedEmpty = await ensureEmptyOrNew(dstRoot, 'BACKUP_DEST_NOT_EMPTY', '备份目标目录已存在且非空')
  const stageDir = join(dirname(dstRoot), `.tycho-backup-stage-${uid()}`)
  await mkdir(stageDir, { recursive: true, mode: 0o700 })

  try {
    const snapDb = join(stageDir, 'host.db')
    if (opts?.store) opts.store.db.prepare('VACUUM INTO ?').run(snapDb)
    else {
      const db = new DatabaseSync(srcDb, { readOnly: true })
      try { db.exec('PRAGMA busy_timeout = 5000;'); db.prepare('VACUUM INTO ?').run(snapDb) } finally { db.close() }
    }
    await chmod(snapDb, 0o600).catch(() => {})
    const dbCheck = checkSqlite(snapDb)
    ensure(dbCheck.ok, `SQLite 快照完整性校验失败: ${dbCheck.quickCheck}`, 500, 'BACKUP_DB_CORRUPT')
    const dbHash = await sha256File(snapDb)

    const srcFiles = join(srcRoot, 'files'), stageFiles = join(stageDir, 'files'), files: BackupFileEntry[] = []
    if (existsSync(srcFiles)) {
      for (const rel of await walkRegularFiles(srcFiles)) {
        const srcFile = resolve(srcFiles, ...rel.split('/')), dstFile = resolve(stageFiles, ...rel.split('/'))
        ensure(inside(srcFiles, srcFile), '检测到越界附件路径', 403, 'INVALID_PATH')
        await mkdir(dirname(dstFile), { recursive: true, mode: 0o700 })
        await copyFile(srcFile, dstFile)
        const d = await sha256File(dstFile)
        files.push({ path: rel, sha256: d.sha256, size: d.size })
      }
    }

    const snapRead = new DatabaseSync(snapDb, { readOnly: true })
    let vaults: Array<{ id: string; name: string; branch: string; remote: string | null }> = []
    try { vaults = snapRead.prepare('SELECT id, name, branch, remote FROM wiki_vaults ORDER BY rowid').all() as typeof vaults } finally { snapRead.close() }

    const wikis: BackupWikiEntry[] = []
    if (vaults.length > 0) {
      await mkdir(join(stageDir, 'wikis'), { recursive: true, mode: 0o700 })
      for (const v of vaults) {
        ensure(VAULT_ID_RE.test(v.id), `非法知识库标识: ${v.id}`, 400, 'INVALID_VAULT_ID')
        const repoDir = join(srcRoot, 'wiki', v.id)
        if (!existsSync(repoDir)) {
          if (opts?.ignoreMissingWikis) continue
          throw new Fault(`知识库目录缺失: ${v.id}`, 404, 'WIKI_REPO_MISSING')
        }
        const bundleRel = posix.join('wikis', `${v.id}.bundle`)
        const bundlePath = join(stageDir, 'wikis', `${v.id}.bundle`)
        const headSha = (await runGit(repoDir, ['rev-parse', '--verify', 'HEAD'])).trim()
        await runGit(repoDir, ['bundle', 'create', bundlePath, '--all'])
        await verifyBundle(bundlePath)
        const d = await sha256File(bundlePath)
        wikis.push({
          id: v.id,
          name: v.name,
          branch: v.branch,
          ...(v.remote ? { remote: v.remote } : {}),
          bundle: bundleRel,
          sha256: d.sha256,
          size: d.size,
          head: headSha,
        })
      }
    }

    const manifest: BackupManifest = {
      format: 1,
      version: opts?.version ?? '3.0.0',
      createdAt: new Date().toISOString(),
      schemaVersion: dbCheck.userVersion,
      ...(opts?.label ? { label: opts.label } : {}),
      excluded: ['secrets'],
      db: { file: 'host.db', sha256: dbHash.sha256, size: dbHash.size, quickCheck: 'ok' },
      files,
      wikis,
    }
    await writeFile(join(stageDir, BACKUP_MANIFEST), JSON.stringify(manifest, null, 2) + '\n', { mode: 0o600 })
    await writeFile(join(stageDir, BACKUP_MARKER), `tycho-backup-v1\n${manifest.createdAt}\n`, { mode: 0o600 })
    await commitStage(stageDir, dstRoot, existedEmpty)
    return { ok: true, backupDir: dstRoot, manifest }
  } catch (err) {
    await rm(stageDir, { recursive: true, force: true, maxRetries: 5 }).catch(() => {})
    throw err
  }
}

export async function verifyBackup(backupDir: string): Promise<VerifyBackupResult> {
  const root = resolve(backupDir)
  const errors: string[] = []
  let manifest: BackupManifest | undefined
  let checkedFiles = 0
  let checkedWikis = 0
  if (!(await lstat(root).catch(() => null))?.isDirectory()) {
    return { ok: false, backupDir: root, checkedFiles: 0, checkedWikis: 0, errors: ['备份目录不存在'] }
  }
  if (!existsSync(join(root, BACKUP_MARKER))) errors.push(`缺少备份标记文件 ${BACKUP_MARKER}`)
  if (existsSync(join(root, 'secrets'))) errors.push('备份目录非法包含 secrets/ 明文密钥目录')

  const manifestPath = join(root, BACKUP_MANIFEST)
  if (!existsSync(manifestPath)) {
    return {
      ok: false,
      backupDir: root,
      checkedFiles,
      checkedWikis,
      errors: [...errors, `缺少清单文件 ${BACKUP_MANIFEST}`],
    }
  }
  try {
    const parsed = JSON.parse(await readFile(manifestPath, 'utf8')) as BackupManifest
    if (parsed?.format !== 1 || !parsed.db || !Array.isArray(parsed.files) || !Array.isArray(parsed.wikis)) {
      return {
        ok: false,
        backupDir: root,
        checkedFiles,
        checkedWikis,
        errors: [...errors, 'backup.json 清单格式无效'],
      }
    }
    manifest = parsed
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    return {
      ok: false,
      backupDir: root,
      checkedFiles,
      checkedWikis,
      errors: [...errors, `backup.json 解析失败: ${msg}`],
    }
  }

  const dbPath = join(root, manifest.db.file || 'host.db')
  if (!inside(root, resolve(dbPath)) || !existsSync(dbPath)) errors.push('缺少 host.db 快照文件')
  else {
    const d = await sha256File(dbPath)
    if (d.sha256 !== manifest.db.sha256 || d.size !== manifest.db.size) errors.push('host.db SHA-256 或大小与清单不匹配')
    try {
      const chk = checkSqlite(dbPath)
      if (!chk.ok) errors.push(`host.db PRAGMA quick_check 失败: ${chk.quickCheck}`)
      if (chk.userVersion > HOST_SCHEMA_VERSION) errors.push(`host.db schema 版本 ${chk.userVersion} 高于支持版本 ${HOST_SCHEMA_VERSION}`)
    } catch (err) { errors.push(`host.db 无法打开: ${err instanceof Error ? err.message : String(err)}`) }
  }

  const filesRoot = join(root, 'files'), expectedFiles = new Set<string>()
  for (const e of manifest.files) {
    try {
      const rel = safeRelPosix(e.path), full = resolve(filesRoot, ...rel.split('/'))
      expectedFiles.add(rel); ensure(inside(filesRoot, full), '附件路径越界', 400)
      const fStat = await lstat(full).catch(() => null)
      if (!fStat?.isFile() || fStat.isSymbolicLink()) { errors.push(`备份附件缺失或非法: ${rel}`); continue }
      const d = await sha256File(full)
      if (!SHA256_RE.test(e.sha256) || d.sha256 !== e.sha256 || d.size !== e.size) { errors.push(`备份附件校验不匹配: ${rel}`); continue }
      checkedFiles++
    } catch (err) { errors.push(`备份附件路径无效 (${e.path}): ${err instanceof Error ? err.message : String(err)}`) }
  }
  if (existsSync(filesRoot)) for (const actual of await walkRegularFiles(filesRoot)) if (!expectedFiles.has(actual)) errors.push(`发现清单外多余附件: ${actual}`)

  for (const w of manifest.wikis) {
    if (!VAULT_ID_RE.test(w.id)) {
      errors.push(`非法知识库编号: ${w.id}`)
      continue
    }
    let bundlePath: string
    try {
      bundlePath = resolve(root, ...safeRelPosix(w.bundle).split('/'))
      ensure(inside(join(root, 'wikis'), bundlePath), 'bundle 路径越界', 400)
    } catch {
      errors.push(`非法知识库 bundle 路径: ${w.bundle}`)
      continue
    }
    const bStat = await lstat(bundlePath).catch(() => null)
    if (!bStat?.isFile() || bStat.isSymbolicLink()) {
      errors.push(`知识库 bundle 缺失: ${w.id}`)
      continue
    }
    const d = await sha256File(bundlePath)
    if (!SHA256_RE.test(w.sha256) || d.sha256 !== w.sha256 || d.size !== w.size) {
      errors.push(`知识库 bundle SHA-256 不匹配: ${w.id}`)
      continue
    }
    try {
      await verifyBundle(bundlePath)
      checkedWikis++
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      errors.push(`知识库 bundle 验证失败 (${w.id}): ${msg}`)
    }
  }
  return { ok: errors.length === 0, backupDir: root, manifest, checkedFiles, checkedWikis, errors }
}

export async function restoreBackup(
  backupDir: string,
  targetDataDir: string,
  _opts?: RestoreBackupOptions,
): Promise<RestoreBackupResult> {
  const srcRoot = resolve(backupDir)
  const dstRoot = resolve(targetDataDir)
  const verified = await verifyBackup(srcRoot)
  ensure(
    verified.ok && verified.manifest,
    `备份校验失败，拒绝恢复: ${verified.errors.join('; ')}`,
    400,
    'BACKUP_VERIFY_FAILED',
  )
  const manifest = verified.manifest
  await mkdir(dirname(dstRoot), { recursive: true, mode: 0o700 })
  const existedEmpty = await ensureEmptyOrNew(
    dstRoot,
    'RESTORE_TARGET_NOT_EMPTY',
    '目标数据目录已存在且非空，拒绝直接覆盖运行中目录',
  )
  const stageDir = join(dirname(dstRoot), `.tycho-restore-stage-${uid()}`)
  await mkdir(stageDir, { recursive: true, mode: 0o700 })

  try {
    const stagedDb = join(stageDir, 'host.db')
    await copyFile(join(srcRoot, manifest.db.file), stagedDb)
    await chmod(stagedDb, 0o600).catch(() => {})

    const srcFiles = join(srcRoot, 'files')
    const dstFiles = join(stageDir, 'files')
    for (const f of manifest.files) {
      const rel = safeRelPosix(f.path)
      const from = resolve(srcFiles, ...rel.split('/'))
      const to = resolve(dstFiles, ...rel.split('/'))
      ensure(inside(srcFiles, from) && inside(dstFiles, to), '附件恢复路径越界', 400, 'INVALID_PATH')
      await mkdir(dirname(to), { recursive: true, mode: 0o700 })
      await copyFile(from, to)
    }

    if (manifest.wikis.length > 0) {
      await mkdir(join(stageDir, 'wiki'), { recursive: true, mode: 0o700 })
      for (const w of manifest.wikis) {
        const bundlePath = resolve(srcRoot, ...safeRelPosix(w.bundle).split('/'))
        const repoDir = join(stageDir, 'wiki', w.id)
        await runGit(stageDir, [
          'clone', '-c', 'core.longpaths=true', '--no-hardlinks', '--no-recurse-submodules',
          '--template=', '--branch', w.branch, '--', bundlePath, repoDir,
        ])
        await runGit(repoDir, w.remote ? ['remote', 'set-url', 'origin', w.remote] : ['remote', 'remove', 'origin'])
        await runGit(repoDir, ['fsck', '--full'])
        if (w.head) {
          const headNow = (await runGit(repoDir, ['rev-parse', '--verify', 'HEAD'])).trim()
          ensure(headNow === w.head, `知识库 ${w.id} 恢复后 HEAD 不一致`, 500, 'WIKI_RESTORE_MISMATCH')
        }
      }
    }

    const store = new Store(stagedDb)
    let restorePending: RestorePendingState
    let pausedRules = 0
    try {
      restorePending = store.write(() => {
        const cnt = store.stmt('SELECT COUNT(*) AS n FROM schedule_rules WHERE enabled != 0').get() as { n: number }
        pausedRules = Number(cnt.n)
        store.stmt('UPDATE schedule_rules SET enabled = 0').run()
        const pending: RestorePendingState = {
          status: 'pending',
          restoredAt: new Date().toISOString(),
          backupCreatedAt: manifest.createdAt,
          backupDir: srcRoot,
          pausedRules,
          filesRestored: manifest.files.length,
          wikisRestored: manifest.wikis.length,
        }
        store.putMeta(RESTORE_META_NS, RESTORE_META_KEY, pending)
        return pending
      })
      store.checkpoint()
    } finally {
      store.close()
    }

    await rm(`${stagedDb}-wal`, { force: true }).catch(() => {})
    await rm(`${stagedDb}-shm`, { force: true }).catch(() => {})
    await commitStage(stageDir, dstRoot, existedEmpty)
    return {
      ok: true,
      backupDir: srcRoot,
      targetDataDir: dstRoot,
      pausedRules,
      restoredFiles: manifest.files.length,
      restoredWikis: manifest.wikis.length,
      restorePending,
    }
  } catch (err) {
    await rm(stageDir, { recursive: true, force: true, maxRetries: 5 }).catch(() => {})
    throw err
  }
}

export async function runDoctor(hostData: string, opts?: DoctorOptions): Promise<DoctorReport> {
  const root = resolve(hostData), dbPath = join(root, 'host.db'), checks: DoctorCheck[] = []
  let schemaVersion: number | null = null, restorePending: RestorePendingState | null = null
  let ownDb: DatabaseSync | null = null, db: DatabaseSync | null = opts?.store?.db ?? null

  if (!db && !existsSync(dbPath)) checks.push({ name: 'sqlite', status: 'fail', message: '缺少 host.db 文件' })
  else {
    try {
      if (!db) { ownDb = new DatabaseSync(dbPath, { readOnly: true }); db = ownDb }
      const qRows = db.prepare('PRAGMA quick_check').all() as Array<{ quick_check?: string }>
      const quickOk = qRows.length === 1 && qRows[0]?.quick_check === 'ok'
      schemaVersion = Number((db.prepare('PRAGMA user_version').get() as { user_version?: number } | undefined)?.user_version ?? 0)
      const verOk = schemaVersion >= 1 && schemaVersion <= HOST_SCHEMA_VERSION
      checks.push({
        name: 'sqlite',
        status: quickOk && verOk ? 'ok' : 'fail',
        message: quickOk && verOk
          ? `SQLite 完整 (schema v${schemaVersion})`
          : `SQLite 异常 (user_version=${schemaVersion})`,
        details: {
          quickCheck: quickOk ? 'ok' : qRows.map((r) => r.quick_check),
          userVersion: schemaVersion,
        },
      })

      const meta = db
        .prepare('SELECT value_json FROM meta_kv WHERE namespace = ? AND key = ?')
        .get(RESTORE_META_NS, RESTORE_META_KEY) as { value_json?: string } | undefined
      if (meta?.value_json) {
        restorePending = JSON.parse(String(meta.value_json)) as RestorePendingState
        checks.push({
          name: 'restore_review',
          status: 'warn',
          message: `恢复复核待确认（已暂停 ${restorePending.pausedRules} 条规则）`,
          details: restorePending as unknown as Record<string, unknown>,
        })
      } else {
        checks.push({ name: 'restore_review', status: 'ok', message: '无待确认的恢复复核状态' })
      }

      const dbFiles = new Set((db.prepare('SELECT path FROM files').all() as Array<{ path: string }>).map((r) => String(r.path)))
      const diskFiles = new Set(existsSync(join(root, 'files')) ? await walkRegularFiles(join(root, 'files')) : [])
      const orphanedOnDisk = [...diskFiles].filter((f) => !dbFiles.has(f))
      const missingOnDisk = [...dbFiles].filter((f) => !diskFiles.has(f))
      checks.push({
        name: 'files',
        status: missingOnDisk.length ? 'fail' : orphanedOnDisk.length ? 'warn' : 'ok',
        message: missingOnDisk.length
          ? `缺少 ${missingOnDisk.length} 个附件`
          : orphanedOnDisk.length
            ? `发现 ${orphanedOnDisk.length} 个孤立附件`
            : `附件一致 (${dbFiles.size})`,
        details: { tracked: dbFiles.size, onDisk: diskFiles.size, orphanedOnDisk, missingOnDisk },
      })

      const vaults = db
        .prepare('SELECT id, name, branch FROM wiki_vaults ORDER BY rowid')
        .all() as Array<{ id: string; name: string; branch: string }>
      const unhealthy: string[] = []
      const warnings: string[] = []
      for (const v of vaults) {
        const repoDir = join(root, 'wiki', v.id)
        if (!existsSync(repoDir)) {
          unhealthy.push(`${v.id}: 目录缺失`)
          continue
        }
        try {
          await runGit(repoDir, ['rev-parse', '--verify', 'HEAD'])
          const br = (await runGit(repoDir, ['symbolic-ref', '--short', 'HEAD'])).trim()
          if (br !== v.branch) warnings.push(`${v.id}: 分支 ${br} != ${v.branch}`)
          await runGit(repoDir, ['fsck', '--connectivity-only'])
        } catch (err) {
          unhealthy.push(`${v.id}: ${err instanceof Error ? err.message : 'Git 检查失败'}`)
        }
      }
      checks.push({
        name: 'wiki',
        status: unhealthy.length ? 'fail' : warnings.length ? 'warn' : 'ok',
        message: unhealthy.length
          ? `${unhealthy.length} 个知识库异常`
          : warnings.length
            ? `${warnings.length} 个知识库分支警告`
            : `知识库健康 (${vaults.length})`,
        details: { count: vaults.length, unhealthy, warnings },
      })
    } catch (err) {
      checks.push({
        name: 'sqlite',
        status: 'fail',
        message: `无法检查 SQLite: ${err instanceof Error ? err.message : String(err)}`,
      })
    } finally {
      ownDb?.close()
    }
  }

  const secretsDir = join(root, 'secrets')
  if (!existsSync(secretsDir)) {
    checks.push({ name: 'secrets', status: 'ok', message: '未创建 secrets 目录' })
  } else {
    const issues: string[] = []
    let count = 0
    const inspect = async (cur: string) => {
      const info = await lstat(cur)
      if (info.isSymbolicLink()) {
        issues.push(`符号链接风险: ${relative(root, cur)}`)
        return
      }
      if (process.platform !== 'win32' && (info.mode & 0o077) !== 0) {
        issues.push(`权限过宽 (${(info.mode & 0o777).toString(8)}): ${relative(root, cur)}`)
      }
      if (!info.isDirectory()) {
        count++
        return
      }
      for (const e of await readdir(cur)) await inspect(join(cur, e))
    }
    await inspect(secretsDir)
    checks.push({
      name: 'secrets',
      status: issues.length ? 'warn' : 'ok',
      message: issues.length ? `密钥目录 ${issues.length} 项告警` : `密钥文件卫生正常 (${count})`,
      details: { count, issues },
    })
  }

  let storage: StorageBreakdown | undefined
  if (opts?.storage !== false) {
    const sz = async (p: string) => (existsSync(p) ? (await stat(p).catch(() => ({ size: 0 }))).size : 0)
    const dbBytes = await sz(dbPath)
    const walBytes = (await sz(`${dbPath}-wal`)) + (await sz(`${dbPath}-shm`))
    const filesBytes = await dirSizeBytes(join(root, 'files'))
    const wikiBytes = await dirSizeBytes(join(root, 'wiki'))
    const secretsBytes = await dirSizeBytes(secretsDir)
    const backupsBytes = await dirSizeBytes(join(root, 'backups'))
    const totalBytes = await dirSizeBytes(root)
    const otherBytes = Math.max(
      0,
      totalBytes - dbBytes - walBytes - filesBytes - wikiBytes - secretsBytes - backupsBytes,
    )
    storage = { totalBytes, dbBytes, walBytes, filesBytes, wikiBytes, secretsBytes, backupsBytes, otherBytes }
    if (opts?.storage) {
      checks.push({
        name: 'storage',
        status: 'ok',
        message: `总占用 ${totalBytes} B`,
        details: storage as unknown as Record<string, unknown>,
      })
    }
  }
  return {
    ok: checks.every((c) => c.status !== 'fail'),
    hostData: root,
    checkedAt: new Date().toISOString(),
    schemaVersion,
    restorePending,
    checks,
    ...(storage ? { storage } : {}),
  }
}

export async function listBackups(backupsDir: string): Promise<BackupSummary[]> {
  const root = resolve(backupsDir)
  if (!existsSync(root)) return []
  const items: BackupSummary[] = []
  for (const e of await readdir(root, { withFileTypes: true })) {
    if (!e.isDirectory()) continue
    const dir = join(root, e.name)
    if (!existsSync(join(dir, BACKUP_MARKER)) || !existsSync(join(dir, BACKUP_MANIFEST))) continue
    try {
      const m = JSON.parse(await readFile(join(dir, BACKUP_MANIFEST), 'utf8')) as BackupManifest
      if (m.format === 1) {
        items.push({
          id: e.name,
          path: dir,
          createdAt: m.createdAt,
          ...(m.label ? { label: m.label } : {}),
          version: m.version,
          schemaVersion: m.schemaVersion,
          dbSize: m.db.size,
          fileCount: m.files.length,
          wikiCount: m.wikis.length,
        })
      }
    } catch { /* skip corrupt */ }
  }
  return items.sort((a, b) => b.createdAt.localeCompare(a.createdAt))
}

export function confirmRestore(store: Store, opts?: { enableRules?: boolean | string[] }) {
  return store.write(() => {
    const hadPending = Boolean(store.getMeta<RestorePendingState>(RESTORE_META_NS, RESTORE_META_KEY))
    store.removeMeta(RESTORE_META_NS, RESTORE_META_KEY)
    let enabledRules = 0
    if (opts?.enableRules === true) {
      enabledRules = Number(store.stmt('UPDATE schedule_rules SET enabled = 1').run().changes)
    } else if (Array.isArray(opts?.enableRules)) {
      const stmt = store.stmt('UPDATE schedule_rules SET enabled = 1 WHERE id = ?')
      for (const id of opts.enableRules) {
        if (typeof id === 'string' && id) enabledRules += Number(stmt.run(id).changes)
      }
    }
    store.putMeta(RESTORE_META_NS, 'last-confirmed', {
      confirmedAt: new Date().toISOString(),
      hadPending,
      enabledRules,
    })
    return { ok: true as const, confirmed: true as const, restorePending: null, enabledRules }
  })
}

export function backupRoute(store?: Store, hostData?: string, backupsDir?: string): Route {
  return async (req) => {
    const p = req.url.pathname
    if (p !== '/api/backups' && p !== '/api/backup' && p !== '/api/doctor' && p !== '/api/restore/confirm') return
    const activeStore = store ?? req.store
    const dataDir = resolve(hostData ?? req.data)
    const bDir = resolve(backupsDir ?? join(dataDir, 'backups'))
    if (p === '/api/backups' && req.method === 'GET') {
      const restorePending = activeStore.getMeta<RestorePendingState>(RESTORE_META_NS, RESTORE_META_KEY) ?? null
      return { backupsDir: bDir, restorePending, backups: await listBackups(bDir) }
    }
    if (p === '/api/backup' && req.method === 'POST') {
      const label = typeof req.body?.label === 'string' ? req.body.label.trim().slice(0, 128) : undefined
      const stamp = new Date().toISOString().replace(/[:.]/g, '-')
      const rawName = typeof req.body?.name === 'string' ? req.body.name.trim() : ''
      const name = rawName || `backup-${stamp}-${uid().slice(0, 8)}`
      ensure(SAFE_NAME_RE.test(name), '备份目录名无效', 400, 'INVALID_BACKUP_NAME')
      const dest = resolve(bDir, name)
      ensure(inside(bDir, dest) && dirname(dest) === bDir, '备份路径越界', 403, 'INVALID_PATH')
      const created = await createBackup(dataDir, dest, { store: activeStore, label })
      return { ok: true, id: basename(dest), backupDir: created.backupDir, manifest: created.manifest }
    }
    if (p === '/api/doctor' && req.method === 'GET') {
      const sFlag = req.url.searchParams.get('storage')
      return await runDoctor(dataDir, {
        store: activeStore,
        storage: sFlag === '1' || sFlag === 'true' ? true : undefined,
      })
    }
    if (p === '/api/restore/confirm' && req.method === 'POST') {
      const enableRules =
        req.body?.enableRules === true || Array.isArray(req.body?.enableRules) ? req.body.enableRules : undefined
      return confirmRestore(activeStore, { enableRules })
    }
  }
}
