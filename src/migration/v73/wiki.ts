import { execFile } from 'node:child_process'
import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { Fault, ensure } from '../../contracts/errors.ts'
import { snapshot } from '../../modules/wiki/git.ts'
import type { WikiGrant } from '../../modules/wiki/index.ts'
import { allProjectsReadPrefixes, expandVaultPrefixes, normalizePrefix, sha } from '../../modules/wiki/pages.ts'
import { inside } from '../../util/path.ts'
import type { Row, V73Context } from '../legacy.ts'

const VAULT_ID_RE = /^[A-Za-z0-9_-]{1,128}$/
const SHA_RE = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i
const BRANCH_RE = /^[\p{L}\d_][\p{L}\d./_-]*$/u

export type WikiHeadWatermark = { head: string; branch: string; publishedCommit: string; name: string }
type BackupBundleSpec = { id: string; location?: string; head?: string; branch?: string }

function runGit(cwd: string, args: string[], allowFail = false): Promise<{ ok: boolean; stdout: string; stderr: string }> {
  return new Promise((done, reject) => {
    const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.toUpperCase().startsWith('GIT_')))
    execFile(
      'git',
      ['-c', 'core.longpaths=true', '-c', 'core.autocrlf=false', '-c', 'core.quotePath=false', '-c', `core.hooksPath=${join(cwd, 'tycho-empty-hooks')}`, '-c', 'core.fsmonitor=false', '-c', 'protocol.ext.allow=never', ...args],
      { cwd, encoding: 'utf8', windowsHide: true, timeout: 60_000, maxBuffer: 32 * 1024 * 1024, env: { ...env, GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0' } },
      (err, stdout, stderr) => {
        if (!err) return done({ ok: true, stdout: stdout.trimEnd(), stderr: stderr.trimEnd() })
        if (allowFail) return done({ ok: false, stdout: stdout.trimEnd(), stderr: stderr.trimEnd() })
        reject(new Fault(`Git ${args[0]} 失败: ${(stderr || err.message).trim()}`, 409, 'WIKI_MIGRATION_GIT_FAILED'))
      },
    )
  })
}

async function verifyBundleFile(bundlePath: string): Promise<void> {
  const scratch = await mkdtemp(join(tmpdir(), 'tycho-v73-bundle-verify-'))
  try {
    await runGit(scratch, ['init', '-q', '--bare', '--template='])
    await runGit(scratch, ['bundle', 'verify', resolve(bundlePath)])
  } finally {
    await rm(scratch, { recursive: true, force: true, maxRetries: 5 }).catch(() => {})
  }
}

async function assertCommitExists(repoDir: string, commitSha: string, label: string): Promise<string> {
  const cleaned = commitSha.trim()
  ensure(SHA_RE.test(cleaned), `${label} 提交号格式无效: ${cleaned}`, 400, 'WIKI_INVALID_SHA')
  ensure((await runGit(repoDir, ['cat-file', '-e', `${cleaned}^{commit}`], true)).ok, `${label} 提交在归档 bundle 中不存在: ${cleaned}`, 409, 'WIKI_COMMIT_MISSING')
  return cleaned
}

function safeRemoteUrl(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined
  const trimmed = raw.trim()
  if (!trimmed || /[\x00-\x1f]/.test(trimmed) || trimmed.startsWith('-')) return undefined
  if (/^git@[\w.-]+:[\w./-]+$/.test(trimmed)) return trimmed
  try {
    const url = new URL(trimmed)
    if (['https:', 'ssh:'].includes(url.protocol) && !url.password && !url.search && !url.hash) return trimmed
  } catch { /* drop unsafe remote */ }
}

const normalizePrefixesSafe = (raw: unknown): string[] =>
  Array.isArray(raw) ? [...new Set(raw.filter((x): x is string => typeof x === 'string' && x.trim().length > 0).map((x) => normalizePrefix(x)))] : []

function groupBy<T extends Row>(rows: Iterable<T>, key: string): Map<string, T[]> {
  const out = new Map<string, T[]>()
  for (const r of rows) {
    const k = String(r[key])
    const list = out.get(k)
    if (list) list.push(r)
    else out.set(k, [r])
  }
  return out
}

function readBackupWikiBundles(backupRoot: string): Map<string, BackupBundleSpec> {
  const out = new Map<string, BackupBundleSpec>()
  const p = join(backupRoot, 'backup.json')
  if (!existsSync(p)) return out
  try {
    const parsed = JSON.parse(readFileSync(p, 'utf8')) as { wiki_bundles?: unknown }
    if (Array.isArray(parsed?.wiki_bundles)) {
      for (const item of parsed.wiki_bundles) {
        if (item && typeof item === 'object' && typeof (item as Row).id === 'string') out.set((item as BackupBundleSpec).id, item as BackupBundleSpec)
      }
    }
  } catch { /* ignore invalid backup.json */ }
  return out
}

export async function migrateWiki(ctx: V73Context) {
  const { store } = ctx
  const backupBundles = readBackupWikiBundles(ctx.backupRoot)
  const wikiHeads: Record<string, WikiHeadWatermark> = {}

  const vaultRows = [...ctx.sql('SELECT * FROM wiki_vault ORDER BY rowid')]
  const grantsByVault = groupBy(ctx.sql('SELECT * FROM wiki_grant ORDER BY rowid'), 'vault_id')
  const pagesByVault = groupBy(ctx.sql('SELECT * FROM wiki_page ORDER BY rowid'), 'vault_id')
  const commitsByVault = groupBy(ctx.sql('SELECT * FROM wiki_commit ORDER BY rowid'), 'vault_id')

  // Migrate sub-project (`project_lead`) wiki_prefixes -> `meta_kv('lead-meta', leadId)` (read by wiki/index.ts)
  for (const lead of ctx.sql('SELECT id, project_id, wiki_prefixes_json FROM project_lead ORDER BY rowid')) {
    const prefixes = expandVaultPrefixes(ctx.parseJson<unknown>(lead.wiki_prefixes_json, []), String(lead.project_id))
    if (prefixes.length) store.putMeta('lead-meta', String(lead.id), { wiki_prefixes: prefixes }, String(lead.project_id))
  }

  const topLevelActiveProjects = store.listProjects().filter((p) => !p.parent && !p.archived).map((p) => p.id)
  let vaults = 0, restoredBundles = 0, grants = 0, commits = 0, verifiedPages = 0

  for (const row of vaultRows) {
    const id = String(row.id)
    ensure(VAULT_ID_RE.test(id), `非法知识库编号: ${id}`, 400, 'INVALID_VAULT_ID')
    const bundleSpec = backupBundles.get(id)
    const branch = String(row.branch || bundleSpec?.branch || 'main').trim()
    ensure(BRANCH_RE.test(branch), `知识库分支名无效: ${branch}`, 400, 'INVALID_BRANCH')
    const remote = safeRemoteUrl(row.remote_url)
    const vGrants = grantsByVault.get(id) ?? [], vPages = pagesByVault.get(id) ?? [], vCommits = commitsByVault.get(id) ?? []

    // NEVER read live `row.repo_path`; ONLY restore offline from `<backupRoot>/wikis/<id>.bundle`
    const bundlePath = join(ctx.backupRoot, 'wikis', `${id}.bundle`), hasBundle = existsSync(bundlePath)
    if (!hasBundle) {
      ensure(!bundleSpec, `backup.json 声明的知识库归档缺失: wikis/${id}.bundle`, 404, 'WIKI_BUNDLE_MISSING')
      ctx.recordGap('gitCheckoutRequired', id)
    }

    let headSha = row.published_commit ? String(row.published_commit) : '', verifiedTargetCommit = headSha
    const rebuiltPages: Array<{ path: string; sha256: string; blob: string }> = []

    if (hasBundle) {
      ensure(inside(ctx.backupRoot, realpathSync(bundlePath)) && lstatSync(bundlePath).isFile(), `非法知识库归档路径: ${id}`, 403)
      await verifyBundleFile(bundlePath)
      const wikiParent = join(ctx.stage, 'wiki'), repoDir = join(wikiParent, id)
      mkdirSync(wikiParent, { recursive: true, mode: 0o700 })

      const cloned = await runGit(wikiParent, ['clone', '-c', 'core.longpaths=true', '--no-hardlinks', '--no-recurse-submodules', '--template=', '--branch', branch, '--', resolve(bundlePath), repoDir], true)
      if (!cloned.ok) {
        if (existsSync(repoDir)) await rm(repoDir, { recursive: true, force: true, maxRetries: 4 })
        await runGit(wikiParent, ['clone', '-c', 'core.longpaths=true', '--no-hardlinks', '--no-recurse-submodules', '--template=', '--', resolve(bundlePath), repoDir])
        await runGit(repoDir, ['checkout', '-B', branch, row.published_commit ? String(row.published_commit) : 'HEAD'])
      }
      await runGit(repoDir, remote ? ['remote', 'set-url', 'origin', remote] : ['remote', 'remove', 'origin'])
      await runGit(repoDir, ['fsck', '--full'])

      headSha = (await runGit(repoDir, ['rev-parse', '--verify', 'HEAD'])).stdout.trim()
      if (bundleSpec?.head) await assertCommitExists(repoDir, bundleSpec.head, `backup.json(${id}).head`)
      verifiedTargetCommit = row.published_commit
        ? await assertCommitExists(repoDir, String(row.published_commit), `wiki_vault(${id}).published_commit`)
        : headSha
      for (const g of vGrants) if (g.pinned_commit) await assertCommitExists(repoDir, String(g.pinned_commit), `wiki_grant(${id}:${g.project_id}).pinned_commit`)
      for (const c of vCommits) await assertCommitExists(repoDir, String(c.commit_sha), `wiki_commit(${id})`)

      // Rebuild Markdown index at `published_commit` and cross-check every non-dirty `wiki_page` SHA-256
      const snap = await snapshot(repoDir, headSha, verifiedTargetCommit)
      const restoredByPath = new Map<string, string>()
      for (const file of snap.pages) {
        const digest = sha(file.content)
        restoredByPath.set(file.path, digest)
        rebuiltPages.push({ path: file.path, sha256: digest, blob: file.blob })
      }
      let expectedAtTarget = 0
      for (const p of vPages) {
        const pagePath = String(p.path)
        if (p.dirty) { ctx.recordGap('wikiDirtyPages', `${id}:${pagePath}`); continue }
        if (String(p.commit_sha) === verifiedTargetCommit) {
          expectedAtTarget++
          const actualSha = restoredByPath.get(pagePath)
          ensure(actualSha !== undefined, `知识库页面在还原提交中缺失: ${id}/${pagePath}`, 409, 'WIKI_PAGE_MISSING')
          ensure(actualSha === String(p.content_sha256), `知识库页面内容校验失败 (SHA-256 不匹配): ${id}/${pagePath}`, 409, 'WIKI_PAGE_SHA_MISMATCH')
          verifiedPages++
        }
      }
      if (expectedAtTarget > 0 && expectedAtTarget !== snap.pages.length) ctx.recordGap('wikiPageCountMismatch', `${id}:${expectedAtTarget}!=${snap.pages.length}`)
      wikiHeads[id] = { head: headSha, branch, publishedCommit: verifiedTargetCommit, name: String(row.name) }
      restoredBundles++
    }

    const grantedProjects = vGrants.map((g) => String(g.project_id)).filter((pid) => ctx.validProjectIds.has(pid))
    const projects = row.default_access === 'all_projects' ? [...new Set([...topLevelActiveProjects, ...grantedProjects])] : [...new Set(grantedProjects)]

    const defaultAccess = String(row.default_access ?? 'granted_only')
    const defaultPathPrefixes = normalizePrefixesSafe(ctx.parseJson<unknown>(row.default_path_prefixes_json, []))

    store.write(() => {
      store.putVault({ id, name: String(row.name), branch, ...(remote ? { remote } : {}), projects })
      store.putMeta('wiki-vault-meta', id, {
        id, name: String(row.name), description: String(row.description ?? ''), branch, isDefault: Boolean(row.is_default),
        defaultAccess,
        defaultPathPrefixes,
        publishedCommit: verifiedTargetCommit || null,
        lastSyncedAt: row.last_synced_at ? String(row.last_synced_at) : null,
        lastPushedCommit: row.last_pushed_commit ? String(row.last_pushed_commit) : null,
        lastPatrolAt: row.last_patrol_at ? String(row.last_patrol_at) : null,
        lastPatrolIssues: Number(row.last_patrol_issues ?? 0),
        lastPatrolSummary: row.last_patrol_summary ? String(row.last_patrol_summary) : null,
      }, id)
      // Align readPrefixes & writePrefixes with 2.9.44 semantics:
      // - `all_projects` baseline includes `index.md`, `SCHEMA.md`, expanded `default_path_prefixes_json`, and own room,
      //   unioned with grant `path_prefixes_json` and `write_path_prefixes_json` (never cross-project rooms).
      // - Empty `write_path_prefixes_json` (`[]`) or `pinned_commit` stays strictly read-only (`[]`), NEVER widened;
      //   non-empty write grants also preserve 2.9.44's own-room (`projects/<projectId>`) write right.
      for (const g of vGrants) {
        const projectId = String(g.project_id)
        const rawRead = expandVaultPrefixes(ctx.parseJson<unknown>(g.path_prefixes_json, []), projectId)
        const rawWrite = expandVaultPrefixes(ctx.parseJson<unknown>(g.write_path_prefixes_json, []), projectId)
        const pinnedCommit = g.pinned_commit ? String(g.pinned_commit).trim() : undefined
        let readPrefixes: string[] | undefined
        let unrestrictedRead: boolean | undefined
        if (rawRead.length === 0) {
          unrestrictedRead = true
        } else if (defaultAccess === 'all_projects') {
          readPrefixes = allProjectsReadPrefixes(defaultPathPrefixes, projectId, [...rawRead, ...rawWrite])
          if (readPrefixes === undefined) unrestrictedRead = true
        } else {
          readPrefixes = [...new Set([`projects/${projectId}`, ...rawRead, ...rawWrite])]
        }
        const writePrefixes = pinnedCommit || rawWrite.length === 0 ? [] : [...new Set([`projects/${projectId}`, ...rawWrite])]
        const grant: WikiGrant = {
          vaultId: id,
          projectId,
          ...(readPrefixes?.length ? { readPrefixes } : {}),
          ...(unrestrictedRead ? { unrestrictedRead: true } : {}),
          writePrefixes,
          ...(pinnedCommit ? { pinnedCommit } : {}),
        }
        store.putMeta('wiki-grant', `${id}:${projectId}`, grant, id)
        grants++
      }
      for (const c of vCommits) {
        const shaVal = String(c.commit_sha)
        store.putMeta('wiki-commit', `${id}:${shaVal}`, {
          vaultId: id, commitSha: shaVal, parentSha: c.parent_sha ? String(c.parent_sha) : null,
          at: String(c.at ?? ''), actorRef: String(c.actor_ref ?? ''), origin: String(c.origin ?? ''),
          operationKey: c.operation_key ? String(c.operation_key) : null, revertsSha: c.reverts_sha ? String(c.reverts_sha) : null,
          summary: String(c.summary ?? ''), paths: ctx.parseJson<string[]>(c.paths_json, []),
        }, id)
        commits++
      }
      if (hasBundle) store.putMeta('wiki-index', id, { vaultId: id, commit: verifiedTargetCommit, pageCount: rebuiltPages.length, pages: rebuiltPages }, id)
    })
    vaults++
  }

  return { vaults, restoredBundles, grants, commits, verifiedPages, wikiHeads }
}
