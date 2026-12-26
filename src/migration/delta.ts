import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { createReadStream, existsSync } from 'node:fs'
import { copyFile, lstat, mkdir, mkdtemp, readdir, readFile, rename, rm, rmdir, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { Fault, ensure, uid } from '../contracts/errors.ts'
import { TYCHO_VERSION } from '../contracts/protocol.ts'
import { inside } from '../util/path.ts'

export const DELTA_MARKER = '.tycho-delta'
export const DELTA_MANIFEST = 'delta-manifest.json'
export const DELTA_PAYLOAD = 'delta.json'
export const ROLLBACK_AUDIT_FILE = 'post-cutover-delta-audit.json'

const SAFE_ID_RE = /^[A-Za-z0-9._-]{1,128}$/
const SHA256_RE = /^[a-f0-9]{64}$/

export type MigrationWatermark = {
  importedAt?: number | string
  sourceSchema?: number
  baselineEventSeq?: number
  wikiHeads?: Record<string, string | { head?: string }>
  baselineFilePaths?: string[]
}

export type DeltaFileEntry = {
  path: string
  project: string
  name: string
  mime?: string
  sha256: string
  size: number
}

export type DeltaWikiEntry = {
  id: string
  name: string
  branch: string
  baseCommit?: string
  headCommit: string
  hasNewCommits: boolean
  bundle: string
  sha256: string
  size: number
}

export type DeltaCounts = {
  events: number
  receipts: number
  workItems: number
  operations: number
  mailMessages: number
  scheduleFires: number
  files: number
  wikis: number
}

export type DeltaManifest = {
  format: 1
  version: string
  createdAt: string
  sourceDataDir: string
  baselineSeq: number
  baselineAt: number
  excluded: string[]
  payload: { file: typeof DELTA_PAYLOAD; sha256: string; size: number }
  counts: DeltaCounts
  files: DeltaFileEntry[]
  wikis: DeltaWikiEntry[]
}

export type DeltaPayload = {
  exportedAt: string
  watermark: MigrationWatermark | null
  baselineSeq: number
  baselineAt: number
  projects: Array<{ id: string; name: string }>
  topics: Array<{ id: string; project: string; name: string; node: string; driver: string; cwd: string; thread?: string }>
  events: Array<{
    seq: number
    topic: string | null
    time: number
    type: string | null
    eventId: string | null
    turnId: string | null
    requestId: string | null
    state: string | null
    text: string | null
    data: unknown
    source: string | null
  }>
  receipts: Array<{ id: string; topic: string; digest: string | null; state: string; at: number }>
  workItems: Array<{
    id: string
    project: string
    topic: string | null
    name: string
    state: string
    version: number
    at: number
    holder: string | null
    notes: unknown
  }>
  operations: Array<{
    id: string
    project: string
    requestId: string
    actor: string
    state: string
    at: number
    decided: number | null
    action: unknown
    result: unknown
  }>
  mailMessages: Array<{ id: string; from: string; to: string; text: string; at: number }>
  scheduleFires: Array<{
    id: string
    rule: string
    project: string
    topic: string | null
    at: number
    status: string
    result: string | null
  }>
}

export type ExportDeltaOptions = { sinceSeq?: number; sinceAt?: number }
export type ExportDeltaResult = { ok: true; deltaDir: string; manifest: DeltaManifest }
export type VerifyDeltaResult = {
  ok: boolean
  deltaDir: string
  manifest?: DeltaManifest
  checkedFiles: number
  checkedWikis: number
  errors: string[]
}
export type AppliedWikiRecord = {
  id: string
  repoPath: string
  branch: string
  baseCommit?: string
  headCommit: string
  mode: 'fast-forward' | 'branch-import' | 'cloned'
  fsck: 'ok'
}
export type ApplyDeltaResult = {
  ok: true
  legacyDataDir: string
  deltaDir: string
  stagedOutputDir: string
  auditPath: string
  appliedWikis: AppliedWikiRecord[]
  appliedFiles: Array<{ path: string; destPath: string; sha256: string; size: number }>
  counts: DeltaCounts
}

function runGit(cwd: string, args: string[], allowFail = false): Promise<{ ok: boolean; stdout: string; stderr: string }> {
  return new Promise((done, reject) => {
    const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.toUpperCase().startsWith('GIT_')))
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
      (err, stdout, stderr) => {
        if (!err) return done({ ok: true, stdout: stdout.trimEnd(), stderr: stderr.trimEnd() })
        if (allowFail) return done({ ok: false, stdout: stdout.trimEnd(), stderr: (stderr || err.message).trimEnd() })
        reject(new Fault(`Git ${args[0]} 失败: ${(stderr || err.message).trim()}`, 409, 'GIT_COMMAND_FAILED'))
      },
    )
  })
}

async function sha256File(filePath: string): Promise<{ sha256: string; size: number }> {
  const hash = createHash('sha256')
  let size = 0
  await new Promise<void>((done, reject) =>
    createReadStream(filePath)
      .on('data', (chunk: string | Buffer) => {
        const buf = typeof chunk === 'string' ? Buffer.from(chunk) : chunk
        size += buf.length
        hash.update(buf)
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

async function ensureEmptyOrNew(targetDir: string, code: string, msg: string): Promise<boolean> {
  const info = await lstat(targetDir).catch(() => null)
  if (!info) return false
  ensure(!info.isSymbolicLink() && info.isDirectory() && (await readdir(targetDir)).length === 0, msg, 409, code)
  return true
}

const RETRYABLE_RENAME_CODES = new Set(['EPERM', 'EBUSY', 'EACCES'])

export async function renameWithRetry(
  src: string,
  dest: string,
  maxAttempts = 8,
  renameImpl: (from: string, to: string) => Promise<void> = rename,
): Promise<void> {
  const attempts = Math.max(1, maxAttempts)
  for (let i = 0; i < attempts; i++) {
    try {
      await renameImpl(src, dest)
      return
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | undefined)?.code
      if (!code || !RETRYABLE_RENAME_CODES.has(code) || i === attempts - 1) throw err
      const delayMs = Math.min(500, 50 * 2 ** i)
      await new Promise((r) => setTimeout(r, delayMs))
    }
  }
}

async function commitStage(stageDir: string, targetDir: string, existedEmpty: boolean): Promise<void> {
  if (existedEmpty) {
    ensure((await readdir(targetDir)).length === 0, '目标目录在提交前变为非空', 409, 'TARGET_DIR_NOT_EMPTY')
    await rmdir(targetDir)
  }
  await renameWithRetry(stageDir, targetDir)
}

function isGitRepoDir(dir: string): boolean {
  return existsSync(join(dir, '.git')) || (existsSync(join(dir, 'HEAD')) && existsSync(join(dir, 'objects')))
}

function locateVaultRepo(dataDir: string, vaultId: string): string | null {
  const candidates = [
    join(dataDir, 'wiki', vaultId),
    join(dataDir, 'wikis', vaultId),
    ...(vaultId === 'default' ? [join(dataDir, 'wiki')] : []),
  ]
  for (const dir of candidates) {
    if (isGitRepoDir(dir)) return dir
  }
  return null
}

async function verifyBundleFile(bundlePath: string): Promise<void> {
  const scratch = await mkdtemp(join(tmpdir(), 'tycho-delta-verify-'))
  try {
    await runGit(scratch, ['init', '-q', '--bare', '--template='])
    await runGit(scratch, ['bundle', 'verify', resolve(bundlePath)])
  } finally {
    await rm(scratch, { recursive: true, force: true, maxRetries: 5 }).catch(() => {})
  }
}

async function copyTreeRegular(srcDir: string, dstDir: string): Promise<void> {
  await mkdir(dstDir, { recursive: true })
  for (const entry of await readdir(srcDir, { withFileTypes: true })) {
    const src = join(srcDir, entry.name)
    const dst = join(dstDir, entry.name)
    const info = await lstat(src)
    if (info.isSymbolicLink()) continue
    if (info.isDirectory()) await copyTreeRegular(src, dst)
    else if (info.isFile()) await copyFile(src, dst)
  }
}

async function walkRegularFiles(rootDir: string, cur = rootDir, out: string[] = []): Promise<string[]> {
  if (!existsSync(cur)) return out
  for (const entry of (await readdir(cur, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name))) {
    const full = join(cur, entry.name)
    const info = await lstat(full)
    if (info.isSymbolicLink()) continue
    if (info.isDirectory()) await walkRegularFiles(rootDir, full, out)
    else if (info.isFile()) out.push(safeRelPosix(relative(rootDir, full)))
  }
  return out
}

function safeJsonParse(raw: unknown): unknown {
  if (typeof raw !== 'string') return null
  try {
    return JSON.parse(raw)
  } catch {
    return raw
  }
}

function readWatermark(db: DatabaseSync): MigrationWatermark | null {
  const row = db
    .prepare("SELECT value_json FROM meta_kv WHERE namespace = 'migration' AND key IN ('v73', 'import44') ORDER BY CASE key WHEN 'v73' THEN 0 ELSE 1 END LIMIT 1")
    .get() as { value_json?: string } | undefined
  if (!row?.value_json) return null
  try {
    return JSON.parse(row.value_json) as MigrationWatermark
  } catch {
    return null
  }
}

export async function exportPostCutoverDelta(
  nativeDataDir: string,
  destDir: string,
  opts: ExportDeltaOptions = {},
): Promise<ExportDeltaResult> {
  const srcRoot = resolve(nativeDataDir)
  const dstRoot = resolve(destDir)
  const dbPath = join(srcRoot, 'host.db')
  ensure(existsSync(dbPath), '源数据目录缺少 host.db', 404, 'HOST_DB_MISSING')
  ensure(!inside(srcRoot, dstRoot) && !inside(dstRoot, srcRoot), '增量导出目录不能与数据目录重叠', 400, 'INVALID_PATH')
  const existedEmpty = await ensureEmptyOrNew(dstRoot, 'DELTA_TARGET_NOT_EMPTY', '增量导出目标目录必须为空或尚不存在')

  const parent = dirname(dstRoot)
  await mkdir(parent, { recursive: true })
  const stage = join(parent, `.tycho-delta-stage-${basename(dstRoot)}-${uid().slice(0, 8)}`)
  await mkdir(stage, { recursive: true, mode: 0o700 })

  const db = new DatabaseSync(dbPath, { readOnly: true })
  try {
    db.exec('PRAGMA query_only = on')
    const watermark = readWatermark(db)
    const wmImportedAt =
      typeof watermark?.importedAt === 'number'
        ? watermark.importedAt
        : typeof watermark?.importedAt === 'string'
          ? Date.parse(watermark.importedAt) || 0
          : 0
    const baselineSeq = opts.sinceSeq ?? (typeof watermark?.baselineEventSeq === 'number' ? watermark.baselineEventSeq : 0)
    const baselineAt = opts.sinceAt ?? wmImportedAt
    const baselineFiles = new Set(watermark?.baselineFilePaths ?? [])

    const projects = (db.prepare('SELECT id, name FROM projects ORDER BY rowid').all() as Array<Record<string, any>>).map(
      (r) => ({ id: String(r.id), name: String(r.name) }),
    )
    const topics = (
      db.prepare('SELECT id, project_id, name, node, driver, cwd, thread FROM topics ORDER BY rowid').all() as Array<Record<string, any>>
    ).map((r) => ({
      id: String(r.id),
      project: String(r.project_id),
      name: String(r.name),
      node: String(r.node),
      driver: String(r.driver),
      cwd: String(r.cwd),
      ...(r.thread ? { thread: String(r.thread) } : {}),
    }))

    const rawEvents = db
      .prepare(
        `SELECT seq, topic_id, time, event_type, event_id, turn_id, request_id, state, text_body, data_json, source
         FROM events
         WHERE seq > ? AND (source IS NULL OR source NOT LIKE 'history:%')
           AND (? = 0 OR time >= ?)
         ORDER BY seq ASC`,
      )
      .all(baselineSeq, opts.sinceAt ?? 0, opts.sinceAt ?? 0) as Array<Record<string, any>>

    const events = rawEvents.map((r) => ({
      seq: Number(r.seq),
      topic: r.topic_id === null ? null : String(r.topic_id),
      time: Number(r.time),
      type: r.event_type === null ? null : String(r.event_type),
      eventId: r.event_id === null ? null : String(r.event_id),
      turnId: r.turn_id === null ? null : String(r.turn_id),
      requestId: r.request_id === null ? null : String(r.request_id),
      state: r.state === null ? null : String(r.state),
      text: r.text_body === null ? null : String(r.text_body),
      data: safeJsonParse(r.data_json),
      source: r.source === null ? null : String(r.source),
    }))
    const eventIdSet = new Set(events.map((e) => e.eventId).filter((id): id is string => Boolean(id)))

    const allReceipts = db
      .prepare('SELECT id, topic_id, digest, state, at FROM receipts ORDER BY at ASC, rowid ASC')
      .all() as Array<Record<string, any>>
    const receipts = allReceipts
      .filter((r) => Number(r.at) >= baselineAt || eventIdSet.has(String(r.id)))
      .map((r) => ({
        id: String(r.id),
        topic: String(r.topic_id),
        digest: r.digest === null ? null : String(r.digest),
        state: String(r.state),
        at: Number(r.at),
      }))

    const workItems = (
      db
        .prepare('SELECT id, project_id, topic_id, name, state, version, at, holder, notes_json FROM work_items WHERE at >= ? ORDER BY at ASC, rowid ASC')
        .all(baselineAt) as Array<Record<string, any>>
    ).map((r) => ({
      id: String(r.id),
      project: String(r.project_id),
      topic: r.topic_id === null ? null : String(r.topic_id),
      name: String(r.name),
      state: String(r.state),
      version: Number(r.version),
      at: Number(r.at),
      holder: r.holder === null ? null : String(r.holder),
      notes: safeJsonParse(r.notes_json),
    }))

    const operations = (
      db
        .prepare('SELECT id, project_id, request_id, actor, state, at, decided, action_json, result_json FROM operations WHERE at >= ? ORDER BY at ASC, rowid ASC')
        .all(baselineAt) as Array<Record<string, any>>
    ).map((r) => ({
      id: String(r.id),
      project: String(r.project_id),
      requestId: String(r.request_id),
      actor: String(r.actor),
      state: String(r.state),
      at: Number(r.at),
      decided: r.decided === null ? null : Number(r.decided),
      action: safeJsonParse(r.action_json),
      result: safeJsonParse(r.result_json),
    }))

    const mailMessages = (
      db
        .prepare('SELECT id, from_project_id, to_project_id, text, at FROM mail_messages WHERE at >= ? ORDER BY at ASC, rowid ASC')
        .all(baselineAt) as Array<Record<string, any>>
    ).map((r) => ({
      id: String(r.id),
      from: String(r.from_project_id),
      to: String(r.to_project_id),
      text: String(r.text),
      at: Number(r.at),
    }))

    const scheduleFires = (
      db
        .prepare('SELECT id, rule_id, project_id, topic_id, at, status, result FROM schedule_fires WHERE at >= ? ORDER BY at ASC, rowid ASC')
        .all(baselineAt) as Array<Record<string, any>>
    ).map((r) => ({
      id: String(r.id),
      rule: String(r.rule_id),
      project: String(r.project_id),
      topic: r.topic_id === null ? null : String(r.topic_id),
      at: Number(r.at),
      status: String(r.status),
      result: r.result === null ? null : String(r.result),
    }))

    // Export post-cutover uploaded files with SHA-256 verification (never exporting secrets/)
    const fileRows = db
      .prepare('SELECT path, project_id, name, size, mime FROM files ORDER BY rowid ASC')
      .all() as Array<Record<string, any>>
    const files: DeltaFileEntry[] = []
    const filesSrcRoot = join(srcRoot, 'files')
    const filesDstRoot = join(stage, 'files')
    for (const row of fileRows) {
      const rel = safeRelPosix(String(row.path))
      if (baselineFiles.has(rel)) continue
      const srcFile = join(filesSrcRoot, ...rel.split('/'))
      if (!existsSync(srcFile)) continue
      const info = await lstat(srcFile)
      if (!info.isFile() || info.isSymbolicLink()) continue
      if (!baselineFiles.size && baselineAt > 0 && info.mtimeMs + 1000 < baselineAt) continue
      const dstFile = join(filesDstRoot, ...rel.split('/'))
      await mkdir(dirname(dstFile), { recursive: true })
      await copyFile(srcFile, dstFile)
      const { sha256, size } = await sha256File(dstFile)
      files.push({
        path: rel,
        project: String(row.project_id),
        name: String(row.name),
        ...(row.mime ? { mime: String(row.mime) } : {}),
        sha256,
        size,
      })
    }

    // Export managed Git Wiki vaults as verified bundles
    const vaultRows = db
      .prepare('SELECT id, name, branch FROM wiki_vaults ORDER BY rowid ASC')
      .all() as Array<Record<string, any>>
    const wikis: DeltaWikiEntry[] = []
    const wikisDst = join(stage, 'wikis')
    for (const row of vaultRows) {
      const id = String(row.id)
      ensure(SAFE_ID_RE.test(id), `知识库编号无效: ${id}`, 400)
      const repoDir = locateVaultRepo(srcRoot, id)
      if (!repoDir) continue
      const headRes = await runGit(repoDir, ['rev-parse', '--verify', 'HEAD'], true)
      if (!headRes.ok || !headRes.stdout) continue
      const headCommit = headRes.stdout.trim()
      const rawBase = watermark?.wikiHeads?.[id]
      const baseCommit = typeof rawBase === 'string' ? rawBase : rawBase?.head
      await mkdir(wikisDst, { recursive: true })
      const bundleRel = `wikis/${id}.bundle`
      const bundlePath = join(wikisDst, `${id}.bundle`)
      await runGit(repoDir, ['bundle', 'create', resolve(bundlePath), '--all'])
      await verifyBundleFile(bundlePath)
      const { sha256, size } = await sha256File(bundlePath)
      wikis.push({
        id,
        name: String(row.name),
        branch: String(row.branch || 'main'),
        ...(baseCommit ? { baseCommit } : {}),
        headCommit,
        hasNewCommits: !baseCommit || baseCommit !== headCommit,
        bundle: bundleRel,
        sha256,
        size,
      })
    }

    const exportedAt = new Date().toISOString()
    const payload: DeltaPayload = {
      exportedAt,
      watermark,
      baselineSeq,
      baselineAt,
      projects,
      topics,
      events,
      receipts,
      workItems,
      operations,
      mailMessages,
      scheduleFires,
    }
    const payloadPath = join(stage, DELTA_PAYLOAD)
    await writeFile(payloadPath, JSON.stringify(payload, null, 2) + '\n', 'utf8')
    const payloadCheck = await sha256File(payloadPath)

    const manifest: DeltaManifest = {
      format: 1,
      version: TYCHO_VERSION,
      createdAt: exportedAt,
      sourceDataDir: srcRoot,
      baselineSeq,
      baselineAt,
      excluded: ['secrets'],
      payload: { file: DELTA_PAYLOAD, sha256: payloadCheck.sha256, size: payloadCheck.size },
      counts: {
        events: events.length,
        receipts: receipts.length,
        workItems: workItems.length,
        operations: operations.length,
        mailMessages: mailMessages.length,
        scheduleFires: scheduleFires.length,
        files: files.length,
        wikis: wikis.length,
      },
      files,
      wikis,
    }

    await writeFile(join(stage, DELTA_MANIFEST), JSON.stringify(manifest, null, 2) + '\n', 'utf8')
    await writeFile(join(stage, DELTA_MARKER), `tycho-delta-v1 ${exportedAt}\n`, 'utf8')
    await commitStage(stage, dstRoot, existedEmpty)
    return { ok: true, deltaDir: dstRoot, manifest }
  } catch (err) {
    await rm(stage, { recursive: true, force: true, maxRetries: 5 }).catch(() => {})
    throw err
  } finally {
    db.close()
  }
}

export async function verifyDeltaBundle(deltaDir: string): Promise<VerifyDeltaResult> {
  const root = resolve(deltaDir)
  const errors: string[] = []
  let manifest: DeltaManifest | undefined
  let checkedFiles = 0
  let checkedWikis = 0

  if (!existsSync(join(root, DELTA_MARKER))) errors.push(`缺少增量标记文件 ${DELTA_MARKER}`)
  if (existsSync(join(root, 'secrets'))) errors.push('增量包严禁包含 secrets 目录')

  const manifestPath = join(root, DELTA_MANIFEST)
  if (!existsSync(manifestPath)) {
    errors.push(`缺少清单文件 ${DELTA_MANIFEST}`)
    return { ok: false, deltaDir: root, checkedFiles, checkedWikis, errors }
  }

  try {
    manifest = JSON.parse(await readFile(manifestPath, 'utf8')) as DeltaManifest
    if (manifest.format !== 1) errors.push('不支持的增量清单格式版本')
  } catch {
    errors.push('增量清单 JSON 无法解析')
    return { ok: false, deltaDir: root, checkedFiles, checkedWikis, errors }
  }

  // Verify delta.json SHA-256
  const payloadPath = join(root, DELTA_PAYLOAD)
  if (!existsSync(payloadPath)) {
    errors.push(`缺少数据文件 ${DELTA_PAYLOAD}`)
  } else {
    const check = await sha256File(payloadPath)
    if (!SHA256_RE.test(manifest.payload?.sha256 ?? '') || check.sha256 !== manifest.payload.sha256) {
      errors.push(`${DELTA_PAYLOAD} SHA-256 校验失败`)
    } else {
      try {
        JSON.parse(await readFile(payloadPath, 'utf8'))
      } catch {
        errors.push(`${DELTA_PAYLOAD} JSON 损坏`)
      }
    }
  }

  // Verify every declared file & check for stray files under files/
  const filesRoot = join(root, 'files')
  const expectedFiles = new Set<string>()
  for (const entry of manifest.files ?? []) {
    try {
      const rel = safeRelPosix(entry.path)
      expectedFiles.add(rel)
      const full = join(filesRoot, ...rel.split('/'))
      if (!existsSync(full)) {
        errors.push(`缺少增量附件: ${rel}`)
        continue
      }
      const info = await lstat(full)
      if (!info.isFile() || info.isSymbolicLink()) {
        errors.push(`非法附件类型: ${rel}`)
        continue
      }
      const check = await sha256File(full)
      if (check.sha256 !== entry.sha256 || check.size !== entry.size) {
        errors.push(`附件校验失败: ${rel}`)
        continue
      }
      checkedFiles++
    } catch (err) {
      errors.push(err instanceof Error ? err.message : String(err))
    }
  }
  if (existsSync(filesRoot)) {
    for (const actual of await walkRegularFiles(filesRoot)) {
      if (!expectedFiles.has(actual)) errors.push(`发现未登记的增量附件: ${actual}`)
    }
  }

  // Verify every wiki bundle SHA-256 + `git bundle verify`
  for (const wiki of manifest.wikis ?? []) {
    try {
      const rel = safeRelPosix(wiki.bundle)
      const full = join(root, ...rel.split('/'))
      if (!existsSync(full)) {
        errors.push(`缺少知识库 bundle: ${rel}`)
        continue
      }
      const check = await sha256File(full)
      if (check.sha256 !== wiki.sha256 || check.size !== wiki.size) {
        errors.push(`知识库 bundle 校验失败: ${rel}`)
        continue
      }
      await verifyBundleFile(full)
      checkedWikis++
    } catch (err) {
      errors.push(`知识库 ${wiki.id} bundle 校验失败: ${err instanceof Error ? err.message : String(err)}`)
    }
  }

  return { ok: errors.length === 0, deltaDir: root, manifest, checkedFiles, checkedWikis, errors }
}

async function applyWikiBundle(stagedRoot: string, bundlePath: string, entry: DeltaWikiEntry): Promise<AppliedWikiRecord> {
  const existingRepo = locateVaultRepo(stagedRoot, entry.id)
  const branch = entry.branch || 'main'

  if (!existingRepo) {
    const destRepo = join(stagedRoot, 'wikis', entry.id)
    await mkdir(dirname(destRepo), { recursive: true })
    await runGit(dirname(destRepo), ['clone', '-c', 'core.longpaths=true', '--quiet', resolve(bundlePath), destRepo])
    await runGit(destRepo, ['fsck', '--full'])
    return {
      id: entry.id,
      repoPath: destRepo,
      branch,
      baseCommit: entry.baseCommit,
      headCommit: entry.headCommit,
      mode: 'cloned',
      fsck: 'ok',
    }
  }

  // Non-destructive fetch into isolated remote namespace first
  await runGit(existingRepo, ['fetch', '--quiet', resolve(bundlePath), '+refs/heads/*:refs/remotes/tycho-delta/*'])
  const bare = !existsSync(join(existingRepo, '.git'))
  const targetRef = `refs/heads/${branch}`
  const hasLocalHead = (await runGit(existingRepo, ['rev-parse', '--verify', targetRef], true)).ok
  const canFastForward =
    hasLocalHead &&
    (await runGit(existingRepo, ['merge-base', '--is-ancestor', targetRef, entry.headCommit], true)).ok

  let mode: AppliedWikiRecord['mode']
  if (canFastForward) {
    if (bare) {
      await runGit(existingRepo, ['update-ref', targetRef, entry.headCommit])
    } else {
      const currentBranch = (await runGit(existingRepo, ['rev-parse', '--abbrev-ref', 'HEAD'], true)).stdout.trim()
      if (currentBranch === branch) {
        await runGit(existingRepo, ['merge', '--ff-only', entry.headCommit])
      } else {
        await runGit(existingRepo, ['branch', '-f', branch, entry.headCommit])
      }
    }
    mode = 'fast-forward'
  } else {
    const importBranch = `post-cutover-delta-${entry.id}`
    await runGit(existingRepo, ['update-ref', `refs/heads/${importBranch}`, entry.headCommit])
    mode = 'branch-import'
  }

  await runGit(existingRepo, ['fsck', '--full'])
  return {
    id: entry.id,
    repoPath: existingRepo,
    branch,
    baseCommit: entry.baseCommit,
    headCommit: entry.headCommit,
    mode,
    fsck: 'ok',
  }
}

export async function applyDeltaToStagedLegacy(
  legacyDataDir: string,
  deltaDir: string,
  stagedOutputDir: string,
): Promise<ApplyDeltaResult> {
  const legacyRoot = resolve(legacyDataDir)
  const deltaRoot = resolve(deltaDir)
  const outRoot = resolve(stagedOutputDir)

  ensure(existsSync(legacyRoot) && (await stat(legacyRoot)).isDirectory(), '旧版数据目录不存在', 404, 'LEGACY_DIR_MISSING')
  ensure(
    !inside(legacyRoot, outRoot) && !inside(outRoot, legacyRoot),
    '回滚演练输出目录不能与原始旧版目录重叠',
    400,
    'INVALID_PATH',
  )
  const existedEmpty = await ensureEmptyOrNew(outRoot, 'ROLLBACK_TARGET_NOT_EMPTY', '回滚演练目标目录必须为空或尚不存在')

  const verification = await verifyDeltaBundle(deltaRoot)
  ensure(
    verification.ok && verification.manifest,
    `增量包校验未通过: ${verification.errors.join('; ')}`,
    409,
    'DELTA_INVALID',
  )
  const manifest = verification.manifest
  const payload = JSON.parse(await readFile(join(deltaRoot, DELTA_PAYLOAD), 'utf8')) as DeltaPayload

  const parent = dirname(outRoot)
  await mkdir(parent, { recursive: true })
  const stage = join(parent, `.tycho-rollback-stage-${basename(outRoot)}-${uid().slice(0, 8)}`)
  await mkdir(stage, { recursive: true, mode: 0o700 })

  try {
    // 1. Clone legacy directory cleanly into staging (original legacyDataDir is NEVER mutated)
    await copyTreeRegular(legacyRoot, stage)

    // 2. Apply post-cutover Git Wiki commits safely with `git fsck --full`
    const appliedWikis: AppliedWikiRecord[] = []
    for (const wiki of manifest.wikis) {
      const bundlePath = join(deltaRoot, ...safeRelPosix(wiki.bundle).split('/'))
      appliedWikis.push(await applyWikiBundle(stage, bundlePath, wiki))
    }

    // 3. Copy post-cutover files into post-cutover-files/ with SHA-256 verification
    const appliedFiles: Array<{ path: string; destPath: string; sha256: string; size: number }> = []
    const postFilesRoot = join(stage, 'post-cutover-files')
    for (const file of manifest.files) {
      const rel = safeRelPosix(file.path)
      const src = join(deltaRoot, 'files', ...rel.split('/'))
      const dst = join(postFilesRoot, ...rel.split('/'))
      await mkdir(dirname(dst), { recursive: true })
      await copyFile(src, dst)
      const check = await sha256File(dst)
      ensure(check.sha256 === file.sha256 && check.size === file.size, `回滚附件校验失败: ${rel}`, 409, 'DELTA_INVALID')
      appliedFiles.push({ path: rel, destPath: join('post-cutover-files', rel), sha256: check.sha256, size: check.size })
    }

    // 4. Persist complete post-cutover delta audit so zero writes are silently lost on rollback
    const audit = {
      format: 1,
      appliedAt: new Date().toISOString(),
      legacySourceDir: legacyRoot,
      deltaSourceDir: deltaRoot,
      manifest,
      appliedWikis: appliedWikis.map((w) => ({ ...w, repoPath: relative(stage, w.repoPath) })),
      appliedFiles,
      payload,
    }
    await writeFile(join(stage, ROLLBACK_AUDIT_FILE), JSON.stringify(audit, null, 2) + '\n', 'utf8')

    await commitStage(stage, outRoot, existedEmpty)
    return {
      ok: true,
      legacyDataDir: legacyRoot,
      deltaDir: deltaRoot,
      stagedOutputDir: outRoot,
      auditPath: join(outRoot, ROLLBACK_AUDIT_FILE),
      appliedWikis: appliedWikis.map((w) => ({ ...w, repoPath: join(outRoot, relative(stage, w.repoPath)) })),
      appliedFiles,
      counts: manifest.counts,
    }
  } catch (err) {
    await rm(stage, { recursive: true, force: true, maxRetries: 5 }).catch(() => {})
    throw err
  }
}
