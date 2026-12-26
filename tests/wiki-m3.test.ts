import { strict as assert } from 'node:assert'
import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { Fault } from '../src/contracts/errors.ts'
import { Host } from '../src/host/server.ts'
import { command, endpoint, isBareRepo, location } from '../src/modules/wiki/git.ts'
import { ensureDefaultVault, lint, residentPages, route, tool } from '../src/modules/wiki/index.ts'
import { matchesPrefix, sha } from '../src/modules/wiki/pages.ts'

async function setupHost(t: test.TestContext) {
  const data = await mkdtemp(join(tmpdir(), 'tycho-wiki-m3-')), secret = randomUUID()
  const host = new Host({ data, secret, nodes: {}, routes: [route] })
  t.after(async () => { await host.close(); await rm(data, { recursive: true, force: true, maxRetries: 10 }) })
  const url = await host.listen()
  let cookie = ''
  const req = async (path: string, body?: object) => {
    const r = await fetch(`${url}/api/${path}`, { method: body ? 'POST' : 'GET', body: body && JSON.stringify(body), headers: { cookie, 'X-Tycho': '1' } })
    if (!cookie) cookie = r.headers.get('set-cookie')?.split(';')[0] ?? ''
    return { status: r.status, ok: r.ok, body: (await r.json()) as any }
  }
  const api = async (path: string, body?: object) => { const r = await req(path, body); if (!r.ok) throw new Fault(r.body.error, r.status); return r.body }
  await api('login', { secret })
  return { data, host, api, req }
}

test('Wiki M3: default vault, prefix ACL, subproject inheritance, pinned read-only & history leak block', async (t) => {
  const { data, host, api, req } = await setupHost(t)
  const projA = host.hub.project({ name: 'Alpha' }).id, projB = host.hub.project({ name: 'Beta' }).id
  const childA = host.hub.project({ name: 'Alpha-API', parent: projA }).id

  // Zero-config default vault under <hostData>/wiki/
  const def = await ensureDefaultVault(host.hub)
  assert.equal(def.id, 'default')
  assert.ok(existsSync(join(data, 'wiki', 'default', '.git')))
  assert.equal((await ensureDefaultVault(host.hub)).id, 'default')

  const savePage = (project: string, path: string, content: string, rationale: string, extra?: object) =>
    api('wiki/page', { project, vault_id: def.id, path, content, rationale, ...extra })

  const p1 = await savePage(projA, 'docs/guide.md', '# Guide V1\n', 'seed guide v1')
  const shaV1 = p1.commit as string
  await savePage(projA, 'docs/api/spec.md', '# API Spec\n', 'seed api spec')
  await savePage(projA, 'secret/keys.md', '# Secret Keys\n', 'seed secret')
  await savePage(projA, `projects/${projA}/pub.md`, '# Public A\n', 'Public A commit')
  await savePage(projB, `projects/${projB}/priv.md`, '# Private B\n', 'TOP_SECRET_B_SALARY')

  // Cross-project commit subject leak MUST be blocked on GET /api/wiki/history without path
  const histA = await api(`wiki/history?${new URLSearchParams({ project: projA, vault_id: def.id })}`)
  assert.ok(histA.commits.some((c: any) => c.title === 'Public A commit'))
  assert.ok(!histA.commits.some((c: any) => String(c.title).includes('TOP_SECRET_B_SALARY')))

  // Per-project readPrefixes + empty writePrefixes (strictly read-only, NEVER whole vault!)
  await api('wiki/grants', { vault_id: def.id, project: projA, readPrefixes: ['docs', `projects/${projA}`], writePrefixes: [] })
  const listedA = (await tool(host.hub, projA, 'list_wiki', { vault_id: def.id })) as any
  assert.ok(listedA.pages.some((p: any) => p.path === 'docs/guide.md'))
  assert.ok(!listedA.pages.some((p: any) => p.path === 'secret/keys.md'))
  assert.deepEqual(listedA.vaults[0].write_path_prefixes, [])
  await assert.rejects(tool(host.hub, projA, 'write_wiki', { vault_id: def.id, path: `projects/${projA}/x.md`, content: '# X', rationale: 'denied' }), (e: any) => e instanceof Fault && e.status === 403)
  assert.equal((await req('wiki/page', { project: projA, vault_id: def.id, path: 'docs/x.md', content: '# X', rationale: 'denied' })).status, 403)

  await api('wiki/grants', { vault_id: def.id, project: projA, writePrefixes: ['docs'] })
  const g1 = (await tool(host.hub, projA, 'read_wiki', { cite: `wiki:${def.id}/docs/guide.md` })) as any
  const p2 = await savePage(projA, 'docs/guide.md', '# Guide V2\n', 'update guide v2', { base_blob: g1.blob })
  assert.notEqual(p2.commit, shaV1)

  // Subproject inheritance & narrowing (never widened!), including file-level .md prefixes & '*' wildcard pages
  await api('wiki/grants', { vault_id: def.id, project: projA, writePrefixes: ['docs', `projects/${projA}`] })
  await savePage(projA, `projects/${projA}/only-one.md`, '---\nprojects: ["*"]\n---\n# Wildcard Room Page\n', 'seed wildcard room page')
  await savePage(projA, `projects/${projA}/other-room.md`, '# Other Room Page\n', 'seed other room page')
  await api('wiki/detach', { vault_id: def.id, project: childA })
  host.store.putMeta('lead-meta', childA, { state: 'active', wiki_prefixes: ['docs/api', `projects/${projA}/only-one.md`, 'secret'] }, projA)
  const childList = (await tool(host.hub, childA, 'list_wiki', { vault_id: def.id })) as any
  assert.deepEqual(childList.pages.map((p: any) => p.path).sort(), ['docs/api/spec.md', `projects/${projA}/only-one.md`].sort())
  assert.deepEqual(childList.vaults[0].write_path_prefixes.sort(), ['docs/api/', `projects/${projA}/only-one.md`].sort())
  assert.equal(matchesPrefix('a.md/evil.md', 'a.md'), false)
  assert.equal(matchesPrefix('a.md', 'a.md'), true)
  await tool(host.hub, childA, 'write_wiki', { vault_id: def.id, path: 'docs/api/new.md', content: '# Child', rationale: 'child write' })
  await assert.rejects(tool(host.hub, childA, 'write_wiki', { vault_id: def.id, path: 'docs/other.md', content: '# No', rationale: 'narrowed' }), (e: any) => e instanceof Fault && e.status === 403)
  await assert.rejects(tool(host.hub, childA, 'write_wiki', { vault_id: def.id, path: `projects/${projA}/other-room.md`, content: '# No', rationale: 'narrowed file' }), (e: any) => e instanceof Fault && e.status === 403)
  await assert.rejects(tool(host.hub, childA, 'write_wiki', { vault_id: def.id, path: 'secret/widen.md', content: '# No', rationale: 'no widen' }), (e: any) => e instanceof Fault && e.status === 403)

  // pinnedCommit read-only mode: reads at shaV1, rejects writes with 403 VAULT_PINNED_READONLY
  await api('wiki/grants', { vault_id: def.id, project: projA, pinnedCommit: shaV1 })
  const vaultsResp = await api(`wiki?${new URLSearchParams({ project: projA })}`)
  assert.equal(vaultsResp.vaults[0].grants[projA].pinnedCommit, shaV1)
  assert.equal(((await tool(host.hub, projA, 'read_wiki', { cite: `wiki:${def.id}/docs/guide.md` })) as any).body, '# Guide V1\n')
  await assert.rejects(tool(host.hub, projA, 'read_wiki', { cite: `wiki:${def.id}/docs/guide.md@${p2.commit}` }))
  await assert.rejects(
    tool(host.hub, projA, 'write_wiki', { vault_id: def.id, path: 'docs/new.md', content: '# No', rationale: 'pinned' }),
    (e: any) => e instanceof Fault && e.status === 403 && e.code === 'VAULT_PINNED_READONLY',
  )
  const pinnedRevert = await req('wiki/revert', { vault_id: def.id, project: projA, path: 'docs/guide.md', commit: shaV1 })
  assert.equal(pinnedRevert.status, 403)
  assert.match(pinnedRevert.body.error, /VAULT_PINNED_READONLY/)

  // Clear pin -> revert works cleanly
  await api('wiki/grants', { vault_id: def.id, project: projA, pinnedCommit: null })
  const reverted = await api('wiki/revert', { vault_id: def.id, project: projA, path: 'docs/guide.md', commit: shaV1, rationale: 'restore v1' })
  assert.equal(reverted.mode, 'reverted')
  assert.equal(((await tool(host.hub, projA, 'read_wiki', { cite: `wiki:${def.id}/docs/guide.md` })) as any).body, '# Guide V1\n')
})

test('Wiki M3: lint, resident receipts, non-forced push, bare hooksPath & local clone allowlist', async (t) => {
  const { data, host, api, req } = await setupHost(t)
  const proj = host.hub.project({ name: 'Ops' }).id, remote = join(data, 'remote.git')
  execFileSync('git', ['init', '-q', '--bare', '--template=', '--initial-branch=main', remote], { cwd: data, windowsHide: true })

  // Bare repo hooksPath & local clone allowlist
  assert.equal(isBareRepo(remote), true)
  assert.equal((await command(remote, ['rev-parse', '--is-bare-repository'])).toString().trim(), 'true')
  assert.equal(existsSync(join(remote, '.git')), false)
  const outside = await mkdtemp(join(tmpdir(), 'tycho-outside-'))
  t.after(() => rm(outside, { recursive: true, force: true, maxRetries: 5 }))
  execFileSync('git', ['init', '-q', '--bare', '--template=', '--initial-branch=main', outside], { cwd: data, windowsHide: true })
  assert.throws(() => endpoint(outside, [data]), (e: any) => e instanceof Fault && e.status === 403)
  const notGit = join(data, 'plain-dir'); await mkdir(notGit)
  assert.throws(() => endpoint(notGit, [data]), (e: any) => e instanceof Fault && e.status === 400)
  assert.throws(() => endpoint('file:///C:/repo'), Fault)

  const vault = await api('wiki/register', { name: 'OpsWiki', remote, projects: [proj] })
  const residentDoc = '---\ntitle: Runbook\nloading: resident\nreview_after: 2020-01-01\n---\n# Runbook\n\nSee [[missing-target]].\n'
  await api('wiki/page', { project: proj, vault_id: vault.id, path: 'runbook.md', content: residentDoc, rationale: 'add runbook' })
  await api('wiki/page', { project: proj, vault_id: vault.id, path: 'conflict.md', content: '# Bad\n<<<<<<< HEAD\nA\n=======\nB\n>>>>>>> other\n', rationale: 'conflict' })

  // Lint catches broken link, overdue review_after, and unresolved conflict marker
  const report = await lint(host.hub, vault.id)
  assert.equal(report.ok, false)
  assert.ok(report.issues.some((i) => i.kind === 'broken_link' && i.target === 'missing-target'))
  assert.ok(report.issues.some((i) => i.kind === 'overdue_review' && i.path === 'runbook.md'))
  assert.ok(report.issues.some((i) => i.kind === 'conflict_marker' && i.path === 'conflict.md'))
  assert.equal((await api(`wiki/lint?${new URLSearchParams({ vault_id: vault.id, project: proj })}`)).issues.length, report.issues.length)

  // Resident pages + SHA-256 read receipts
  const receipts = await residentPages(host.hub, proj)
  assert.equal(receipts.pages.length, 1)
  assert.equal(receipts.pages[0]!.path, 'runbook.md')
  assert.equal(receipts.pages[0]!.receipt.sha256, sha(residentDoc))
  assert.equal(receipts.bundle_sha256.length, 64)

  // Non-forced push succeeds with ref verify, rejects diverged remote (409)
  const pushed = await api('wiki/push', { vault_id: vault.id })
  assert.equal(pushed.state, 'pushed')
  assert.equal((await command(remote, ['rev-parse', 'refs/heads/main'])).toString().trim(), pushed.commit)
  const second = await api('wiki/register', { name: 'Peer', remote, projects: [proj] })
  await api('wiki/page', { project: proj, vault_id: second.id, path: 'peer.md', content: '# Peer', rationale: 'peer' })
  await api('wiki/push', { vault_id: second.id })
  await api('wiki/page', { project: proj, vault_id: vault.id, path: 'local.md', content: '# Local', rationale: 'local' })
  assert.equal((await req('wiki/push', { vault_id: vault.id })).status, 409)
  assert.ok(existsSync(location(host.hub, vault.id)))
})
