import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { generateKeyPairSync, randomBytes, randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { createHost, startNode } from '../src/cli/main.ts'
import { Fault } from '../src/contracts/errors.ts'
import type { Open } from '../src/contracts/native.ts'
import { sha256Hex } from '../src/host/auth.ts'
import { revokeDesktopClient } from '../src/host/desktop-bridge.ts'
import { route as maintenanceRoute } from '../src/host/maintenance.ts'
import { Host } from '../src/host/server.ts'
import { HOST_SCHEMA_VERSION } from '../src/store/schema.ts'
import { Store } from '../src/store/store.ts'
import { route as handoffRoute, type HandbackResult, type PrepareResult } from '../src/modules/handoff.ts'
import { listGrants, selectSkills, update as updateSkillSource, type Source } from '../src/modules/skills/index.ts'
import { command as gitCommand } from '../src/modules/wiki/git.ts'
import { ensureDefaultVault, route as wikiRoute, tool as wikiTool } from '../src/modules/wiki/index.ts'
import { getRule, getWork, route as workRoute, type Rule, type Work } from '../src/modules/work.ts'
import { Inspector } from '../src/node/inspector.ts'
import { AgentNode, type Installed, type NodeConfig } from '../src/node/node.ts'
import { rig, until } from './rig.ts'

const PNG_1X1 = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+pK3kAAAAASUVORK5CYII=',
  'base64',
)
const MINI_PDF = Buffer.from('%PDF-1.4\n1 0 obj<<>>endobj\ntrailer<<>>\n%%EOF\n', 'utf8')

function git(cwd: string, ...args: string[]): string {
  return execFileSync(
    'git',
    ['-c', 'user.name=test', '-c', 'user.email=t@localhost', '-c', 'core.hooksPath=/dev/null', ...args],
    { cwd, windowsHide: true, env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' } },
  )
    .toString()
    .trim()
}

function initRepo(dir: string): void {
  git(dir, 'init', '-q', '--template=')
  git(dir, 'add', '.')
  git(dir, 'commit', '-qm', 'base')
}

async function login(base: string, secret: string): Promise<{ cookie: string; token: string; hash: string }> {
  const res = await fetch(`${base}/api/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-tycho': '1' },
    body: JSON.stringify({ secret }),
  })
  assert.equal(res.status, 200)
  const raw = res.headers.get('set-cookie')!.split(';')[0]!
  const token = raw.replace(/^tycho=/, '')
  return { cookie: raw, token, hash: sha256Hex(token) }
}

async function postJson(
  url: string,
  body: unknown,
  headers: Record<string, string> = {},
): Promise<{ status: number; headers: Headers; data: any }> {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-tycho': '1', ...headers },
    body: JSON.stringify(body),
  })
  return { status: res.status, headers: res.headers, data: await res.json().catch(() => null) }
}

test('F-03 & F-19: PDF/image inline serving with CSP frame-src + safe file deletion with containment check', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'tycho-p10-files-'))
  const secret = randomBytes(24).toString('hex')
  const host = new Host({ data: dir, secret, nodes: {} })
  const base = await host.listen()
  t.after(async () => {
    await host.close()
    await rm(dir, { recursive: true, force: true, maxRetries: 6 })
  })

  const { cookie } = await login(base, secret)
  const projA = host.hub.project({ name: 'Alpha' })
  const projB = host.hub.project({ name: 'Beta' })

  // 1. Default CSP includes frame-src 'self' blob:;
  const stateRes = await fetch(`${base}/api/state`, { headers: { cookie } })
  const csp = stateRes.headers.get('content-security-policy') ?? ''
  assert.match(csp, /frame-src 'self' blob:;/)

  const upload = async (project: string, name: string, bytes: Buffer, contentType: string) => {
    const res = await fetch(`${base}/api/upload?project=${encodeURIComponent(project)}&name=${encodeURIComponent(name)}`, {
      method: 'POST',
      headers: { 'x-tycho': '1', cookie, 'content-type': contentType },
      body: new Uint8Array(bytes),
    })
    assert.equal(res.status, 200)
    return (await res.json()) as { path: string; project: string; name: string; mime: string }
  }

  const pdfFile = await upload(projA.id, '设计文档.pdf', MINI_PDF, 'application/pdf')
  const pngFile = await upload(projA.id, 'chart.png', PNG_1X1, 'image/png')
  const spoofedPdf = await upload(projA.id, 'evil.pdf', Buffer.from('<html><script>alert(1)</script></html>'), 'application/pdf')
  const svgFile = await upload(projA.id, 'xss.svg', Buffer.from('<svg onload="alert(1)"></svg>'), 'image/svg+xml')

  // Default GET /api/file without ?inline=1 stays attachment + octet-stream
  const pdfAttach = await fetch(`${base}/api/file?id=${encodeURIComponent(pdfFile.path)}`, { headers: { cookie } })
  assert.equal(pdfAttach.status, 200)
  assert.match(pdfAttach.headers.get('content-disposition') ?? '', /^attachment;/)
  assert.equal(pdfAttach.headers.get('content-type'), 'application/octet-stream')
  assert.equal(pdfAttach.headers.get('x-content-type-options'), 'nosniff')

  // ?inline=1 on verified PDF -> inline + application/pdf + nosniff + same-origin frame-ancestors
  const pdfInline = await fetch(`${base}/api/file?id=${encodeURIComponent(pdfFile.path)}&inline=1`, { headers: { cookie } })
  assert.equal(pdfInline.status, 200)
  assert.match(pdfInline.headers.get('content-disposition') ?? '', /^inline; filename="[^"]+"/)
  assert.equal(pdfInline.headers.get('content-type'), 'application/pdf')
  assert.equal(pdfInline.headers.get('x-content-type-options'), 'nosniff')
  assert.match(pdfInline.headers.get('content-security-policy') ?? '', /frame-ancestors 'self'/)
  assert.deepEqual(Buffer.from(await pdfInline.arrayBuffer()), MINI_PDF)

  // ?inline=1 on verified PNG -> inline + image/png + nosniff
  const pngInline = await fetch(`${base}/api/file?id=${encodeURIComponent(pngFile.path)}&inline=1`, { headers: { cookie } })
  assert.equal(pngInline.status, 200)
  assert.match(pngInline.headers.get('content-disposition') ?? '', /^inline; filename="chart\.png"/)
  assert.equal(pngInline.headers.get('content-type'), 'image/png')
  assert.equal(pngInline.headers.get('x-content-type-options'), 'nosniff')

  // ?inline=1 on spoofed PDF or SVG MUST remain attachment + application/octet-stream!
  for (const unsafe of [spoofedPdf, svgFile]) {
    const res = await fetch(`${base}/api/file?id=${encodeURIComponent(unsafe.path)}&inline=1`, { headers: { cookie } })
    assert.equal(res.status, 200)
    assert.match(res.headers.get('content-disposition') ?? '', /^attachment;/)
    assert.equal(res.headers.get('content-type'), 'application/octet-stream')
    assert.equal(res.headers.get('x-content-type-options'), 'nosniff')
  }

  // F-19: POST /api/file/delete validates project ownership, deletes DB row + blob, enforces containment
  const blobPath = join(dir, 'files', pdfFile.path)
  assert.equal(existsSync(blobPath), true)

  const wrongProject = await postJson(`${base}/api/file/delete`, { project: projB.id, path: pdfFile.path }, { cookie })
  assert.equal(wrongProject.status, 403)
  assert.equal(wrongProject.data.code, 'FILE_PROJECT_MISMATCH')
  assert.equal(existsSync(blobPath), true)

  const deleted = await postJson(`${base}/api/file/delete`, { project: projA.id, path: pdfFile.path }, { cookie })
  assert.equal(deleted.status, 200)
  assert.equal(deleted.data.ok, true)
  assert.equal(deleted.data.path, pdfFile.path)
  assert.equal(existsSync(blobPath), false)
  assert.equal(host.store.getFile(pdfFile.path), undefined)

  const afterDelete = await fetch(`${base}/api/file?id=${encodeURIComponent(pdfFile.path)}`, { headers: { cookie } })
  assert.equal(afterDelete.status, 404)

  // Path traversal containment check: tampered file.path escaping data/files/ must be rejected
  host.store.putFile({ path: '../host.db', project: projA.id, name: 'escape.db', size: 10, mime: 'application/octet-stream' })
  const escaped = await postJson(`${base}/api/file/delete`, { project: projA.id, path: '../host.db' }, { cookie })
  assert.equal(escaped.status, 400)
  assert.equal(escaped.data.code, 'INVALID_FILE_PATH')
  assert.equal(existsSync(join(dir, 'host.db')), true)
})

test('F-04: Wiki grant null readPrefixes (allow-all), [] writePrefixes (read-only), null pinnedCommit, & global detach', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'tycho-p10-wiki-'))
  const secret = randomBytes(24).toString('hex')
  const host = new Host({ data: dir, secret, nodes: {}, routes: [wikiRoute] })
  const base = await host.listen()
  t.after(async () => {
    await host.close()
    await rm(dir, { recursive: true, force: true, maxRetries: 10 })
  })

  const { cookie } = await login(base, secret)
  const projA = host.hub.project({ name: 'WikiA' }).id
  const projB = host.hub.project({ name: 'WikiB' }).id
  const vault = await ensureDefaultVault(host.hub)

  const p1 = (await postJson(`${base}/api/wiki/page`, { project: projA, vault_id: vault.id, path: 'docs/guide.md', content: '# V1\n', rationale: 'v1' }, { cookie })).data
  await postJson(`${base}/api/wiki/page`, { project: projA, vault_id: vault.id, path: 'secret/notes.md', content: '# Secret\n', rationale: 'secret' }, { cookie })
  const g1 = (await wikiTool(host.hub, projA, 'read_wiki', { cite: `wiki:${vault.id}/docs/guide.md` })) as any
  await postJson(`${base}/api/wiki/page`, { project: projA, vault_id: vault.id, path: 'docs/guide.md', content: '# V2\n', rationale: 'v2', base_blob: g1.blob }, { cookie })

  // Restrict readPrefixes to ['docs'], explicit read-only writePrefixes: [], and pin to V1
  const restricted = await postJson(
    `${base}/api/wiki/grants`,
    { vault_id: vault.id, project: projA, readPrefixes: ['docs'], writePrefixes: [], pinnedCommit: p1.commit },
    { cookie },
  )
  assert.equal(restricted.status, 200)
  let listed = (await wikiTool(host.hub, projA, 'list_wiki', { vault_id: vault.id })) as any
  assert.deepEqual(listed.pages.map((p: any) => p.path), ['docs/guide.md'])
  assert.equal(((await wikiTool(host.hub, projA, 'read_wiki', { cite: `wiki:${vault.id}/docs/guide.md` })) as any).body, '# V1\n')

  // Clear readPrefixes via null (allow-all!), keep writePrefixes: [] (read-only), clear pinnedCommit via null
  const updated = await postJson(
    `${base}/api/wiki/grants`,
    { vault_id: vault.id, project: projA, readPrefixes: null, writePrefixes: [], pinnedCommit: null },
    { cookie },
  )
  assert.equal(updated.status, 200)
  assert.equal(updated.data.readPrefixes, undefined)
  assert.equal(updated.data.unrestrictedRead, true)
  assert.deepEqual(updated.data.writePrefixes, [])
  assert.equal(updated.data.pinnedCommit, undefined)

  listed = (await wikiTool(host.hub, projA, 'list_wiki', { vault_id: vault.id })) as any
  assert.deepEqual(listed.pages.map((p: any) => p.path).sort(), ['docs/guide.md', 'secret/notes.md'])
  assert.equal(((await wikiTool(host.hub, projA, 'read_wiki', { cite: `wiki:${vault.id}/docs/guide.md` })) as any).body, '# V2\n')
  const writeDenied = await postJson(
    `${base}/api/wiki/page`,
    { project: projA, vault_id: vault.id, path: `projects/${projA}/blocked.md`, content: '# No\n', rationale: 'ro' },
    { cookie },
  )
  assert.equal(writeDenied.status, 403)

  // Clear writePrefixes via null -> restores default project room write permission
  const restoreWrite = await postJson(
    `${base}/api/wiki/grants`,
    { vault_id: vault.id, project: projA, writePrefixes: null },
    { cookie },
  )
  assert.equal(restoreWrite.status, 200)
  assert.equal(restoreWrite.data.writePrefixes, undefined)
  const writeOk = await postJson(
    `${base}/api/wiki/page`,
    { project: projA, vault_id: vault.id, path: `projects/${projA}/ok.md`, content: '# OK\n', rationale: 'rw' },
    { cookie },
  )
  assert.equal(writeOk.status, 200)

  // Global detach without project detaches the ENTIRE vault (even when multiple projects are attached)
  const detached = await postJson(`${base}/api/wiki/detach`, { vault_id: vault.id }, { cookie })
  assert.equal(detached.status, 200)
  assert.equal(detached.data.detached, vault.id)
  const vaultsAfter = await (await fetch(`${base}/api/wiki`, { headers: { cookie } })).json() as { vaults: any[] }
  assert.equal(vaultsAfter.vaults.length, 0)
  assert.equal(host.store.listVaults().length, 0)
  assert.ok(projB)
})

test('F-05: Skills sync tolerates legacy skills + pending updates, and /api/skills/rollback routes grant vs node cleanly', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'tycho-p10-skills-'))
  const workDir = join(dir, 'work')
  const targetDir = join(dir, 'projected-skills')
  await mkdir(workDir, { recursive: true })
  await mkdir(targetDir, { recursive: true })

  const secret = randomBytes(24).toString('hex')
  const nodeSecret = randomBytes(24).toString('hex')
  const host = createHost({ data: join(dir, 'host'), secret, nodes: { local: nodeSecret } })
  const base = await host.listen()
  const node = new AgentNode({
    url: base,
    data: join(dir, 'node'),
    id: 'local',
    name: 'LocalBox',
    folders: [workDir],
    drivers: [],
    secret: nodeSecret,
  }).start()
  t.after(async () => {
    await node.close()
    await host.close()
    await rm(dir, { recursive: true, force: true, maxRetries: 10 })
  })
  await until(() => host.hub.live.has('local'))
  const { cookie } = await login(base, secret)

  // Create upstream Git skill source v1 inside an allowed clone root (workDir)
  const upstream = join(workDir, 'upstream')
  const guideDir = join(upstream, 'skills', 'guide')
  await mkdir(guideDir, { recursive: true })
  await gitCommand(upstream, ['init', '--template=', '-b', 'main'])
  const v1Doc = '---\nname: Guide\ndescription: v1\n---\nHello V1\n'
  await writeFile(join(guideDir, 'SKILL.md'), v1Doc)
  await gitCommand(upstream, ['add', '--', 'skills'])
  await gitCommand(upstream, ['commit', '-qm', 'v1'])

  const src1 = (await updateSkillSource(host.store, { action: 'register', name: 'team', remote: upstream, subpath: 'skills' })) as Source
  const guideV1 = src1.skills.find((s) => s.slug === 'guide')!
  selectSkills(host.store, { source: src1.id, slug: 'guide', revision: guideV1.revision, machines: ['local'] })

  // Seed a legacy skill grant (non-UUID source) + advance upstream to v2 (pending update!)
  host.store.putSkillGrant(JSON.stringify(['legacy-local', 'old-legacy']), {
    source: 'legacy-local',
    slug: 'old-legacy',
    revision: 'legacy',
    machines: ['local'],
  })
  host.store.putMeta('legacy-skill-registry', 'old-legacy', {
    slug: 'old-legacy',
    source: 'legacy-local',
    machines: ['local'],
    enabled: true,
  })
  const v2Doc = '---\nname: Guide\ndescription: v2\n---\nHello V2\n'
  await writeFile(join(guideDir, 'SKILL.md'), v2Doc)
  await gitCommand(upstream, ['add', '--', 'skills/guide/SKILL.md'])
  await gitCommand(upstream, ['commit', '-qm', 'v2'])
  const src2 = (await updateSkillSource(host.store, { id: src1.id, action: 'refresh', commit: src1.commit })) as Source
  const guideV2 = src2.skills.find((s) => s.slug === 'guide')!
  assert.notEqual(guideV2.revision, guideV1.revision)

  // POST /api/skills/sync MUST succeed (NO 400 on legacy skill, NO 409 on pending update!) and install approved v1
  const sync1 = await postJson(`${base}/api/skills/sync`, { node: 'local', targetDirs: [targetDir] }, { cookie })
  assert.equal(sync1.status, 200)
  assert.deepEqual(sync1.data.installed, ['guide'])
  assert.equal(await readFile(join(targetDir, 'guide', 'SKILL.md'), 'utf8'), v1Doc)

  // POST /api/skills/adopt adopts v2 cleanly
  const adopted = await postJson(`${base}/api/skills/adopt`, { source: src1.id, slug: 'guide' }, { cookie })
  assert.equal(adopted.status, 200)
  assert.equal(adopted.data.revision, guideV2.revision)
  assert.equal(adopted.data.previousRevision, guideV1.revision)

  // Sync v2 to node
  const sync2 = await postJson(`${base}/api/skills/sync`, { node: 'local', targetDirs: [targetDir] }, { cookie })
  assert.equal(sync2.status, 200)
  assert.deepEqual(sync2.data.updated, ['guide'])
  assert.equal(await readFile(join(targetDir, 'guide', 'SKILL.md'), 'utf8'), v2Doc)

  // Node mirror rollback ({ node, slug }) restores node projection to v1
  const nodeRb = await postJson(`${base}/api/skills/rollback`, { node: 'local', slug: 'guide', targetDirs: [targetDir] }, { cookie })
  assert.equal(nodeRb.status, 200)
  assert.deepEqual(nodeRb.data, { slug: 'guide', restoredRevision: guideV1.revision })
  assert.equal(await readFile(join(targetDir, 'guide', 'SKILL.md'), 'utf8'), v1Doc)

  // Host grant rollback ({ source, slug }) is NO LONGER shadowed by inspect.ts!
  const grantRb = await postJson(`${base}/api/skills/rollback`, { source: src1.id, slug: 'guide' }, { cookie })
  assert.equal(grantRb.status, 200)
  assert.equal(grantRb.data.revision, guideV1.revision)
  assert.equal(listGrants(host.store, src1.id).find((g) => g.slug === 'guide')?.revision, guideV1.revision)

  // Adopt again and verify explicit { scope: 'grant', source, node, slug } also routes to Host grant rollback
  assert.equal((await postJson(`${base}/api/skills/adopt`, { source: src1.id, slug: 'guide' }, { cookie })).status, 200)
  const grantScopeRb = await postJson(
    `${base}/api/skills/rollback`,
    { scope: 'grant', source: src1.id, node: 'local', slug: 'guide' },
    { cookie },
  )
  assert.equal(grantScopeRb.status, 200)
  assert.equal(grantScopeRb.data.revision, guideV1.revision)
})

test('F-11: Server-persisted project pinning via meta_kv with zero schema version bump', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'tycho-p10-pin-'))
  const secret = randomBytes(24).toString('hex')
  const host = new Host({ data: dir, secret, nodes: {} })
  const base = await host.listen()
  t.after(async () => {
    await host.close()
    await rm(dir, { recursive: true, force: true, maxRetries: 6 })
  })

  const { cookie } = await login(base, secret)
  const version = Number((host.store.db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version)
  assert.equal(version, HOST_SCHEMA_VERSION)

  const p1 = (await postJson(`${base}/api/project`, { name: 'Alpha' }, { cookie })).data
  const p2 = (await postJson(`${base}/api/project`, { name: 'Beta' }, { cookie })).data

  // Pin Alpha
  const pinned = await postJson(`${base}/api/project`, { id: p1.id, pinned: true }, { cookie })
  assert.equal(pinned.status, 200)
  assert.equal(pinned.data.pinned, true)

  let state = await (await fetch(`${base}/api/state`, { headers: { cookie } })).json() as { projects: any[] }
  assert.equal(state.projects.find((p) => p.id === p1.id)?.pinned, true)
  assert.equal(state.projects.find((p) => p.id === p2.id)?.pinned, undefined)

  // Renaming Alpha without passing `pinned` MUST preserve pinned: true
  const renamed = await postJson(`${base}/api/project`, { id: p1.id, name: 'Alpha Prime' }, { cookie })
  assert.equal(renamed.status, 200)
  assert.equal(renamed.data.pinned, true)

  // Unpin Alpha
  const unpinned = await postJson(`${base}/api/project`, { id: p1.id, pinned: false }, { cookie })
  assert.equal(unpinned.status, 200)
  assert.equal(unpinned.data.pinned, false)
  state = await (await fetch(`${base}/api/state`, { headers: { cookie } })).json() as { projects: any[] }
  assert.equal(state.projects.find((p) => p.id === p1.id)?.pinned, undefined)
  assert.equal(host.store.getMeta('project-pinned', p1.id), undefined)
})

test('F-14 & F-15: Schedule kind transitions (including cron -> once at same next) & Work topic unbind', async (t) => {
  const open: Open = async () => ({ async send() {}, async close() {} })
  const r = await rig([{ id: 'a', command: 'a', label: 'Test', open }], undefined, { routes: [workRoute] })
  t.after(() => r.close())

  const topic = await r.create('ScheduleWork')
  const project = topic.project

  // F-15: Work topic bind -> unbind via topic: null -> rebind -> unbind via action: 'unbind'
  const w = await r.api<Work>('work', { action: 'create', project, name: 'Task 1', topic: topic.id, text: 'goal' })
  assert.equal(w.topic, topic.id)

  const unboundNull = await r.api<Work>('work', { action: 'bind', project, id: w.id, topic: null, version: w.version })
  assert.equal(unboundNull.topic, undefined)
  assert.equal(getWork(r.host.hub, w.id)?.topic, undefined)

  const rebound = await r.api<Work>('work', { action: 'bind', project, id: w.id, topic: topic.id, version: unboundNull.version })
  assert.equal(rebound.topic, topic.id)

  const unboundAction = await r.api<Work>('work', { action: 'unbind', project, id: w.id, version: rebound.version })
  assert.equal(unboundAction.topic, undefined)
  assert.equal(getWork(r.host.hub, w.id)?.topic, undefined)

  // F-14: cron -> once keeping EXACT same `next` timestamp MUST transition kind & clear cron
  const cronRule = await r.api<Rule>('schedule', {
    project,
    mode: 'independent',
    title: 'Daily Check',
    text: 'run check',
    kind: 'cron',
    cron: '0 9 * * *',
    tz: 'UTC',
  })
  assert.equal(cronRule.kind, 'cron')
  assert.equal(cronRule.cron, '0 9 * * *')
  const exactNext = cronRule.next!

  const toOnce = await r.api<Rule>('schedule', {
    id: cronRule.id,
    project,
    mode: 'independent',
    title: 'Daily Check',
    text: 'run check',
    kind: 'once',
    next: exactNext,
    tz: 'UTC',
  })
  assert.equal(toOnce.kind, 'once')
  assert.equal(toOnce.cron, undefined)
  assert.equal(toOnce.everyMs, undefined)
  assert.equal(toOnce.next, exactNext)
  assert.equal(toOnce.runAt, exactNext)
  const hydratedOnce = getRule(r.host.hub, cronRule.id)!
  assert.equal(hydratedOnce.kind, 'once')
  assert.equal(hydratedOnce.cron, undefined)
  assert.equal(hydratedOnce.everyMs, undefined)

  // once -> interval -> cron clears stale fields each time + expiresAt clear
  const futureExp = Date.now() + 86_400_000
  const toInterval = await r.api<Rule>('schedule', {
    id: cronRule.id,
    kind: 'interval',
    everyMs: 120_000,
    expiresAt: futureExp,
  })
  assert.equal(toInterval.kind, 'interval')
  assert.equal(toInterval.everyMs, 120_000)
  assert.equal(toInterval.cron, undefined)
  assert.equal(toInterval.runAt, undefined)
  assert.equal(toInterval.expiresAt, futureExp)

  const preview = await r.api<{ runs: number[] }>('schedule/preview', { kind: 'interval', everyMs: 60_000, count: 3 })
  assert.equal(preview.runs.length, 3)

  const backToCron = await r.api<Rule>('schedule', {
    id: cronRule.id,
    kind: 'cron',
    cron: '*/10 * * * *',
    expiresAt: null,
  })
  assert.equal(backToCron.kind, 'cron')
  assert.equal(backToCron.cron, '*/10 * * * *')
  assert.equal(backToCron.everyMs, undefined)
  assert.equal(backToCron.runAt, undefined)
  assert.equal(backToCron.expiresAt, undefined)
  const hydratedCron = getRule(r.host.hub, cronRule.id)!
  assert.equal(hydratedCron.everyMs, undefined)
  assert.equal(hydratedCron.expiresAt, undefined)
})

test('F-17: Directory browser stays resilient when one registered folder is missing on disk', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'tycho-p10-dir-'))
  const validDir = join(dir, 'valid')
  const outsideDir = join(dir, 'outside')
  const missingDir = join(dir, 'deleted-folder')
  await mkdir(join(validDir, 'sub'), { recursive: true })
  await mkdir(outsideDir, { recursive: true })
  await writeFile(join(validDir, 'readme.txt'), 'hi')
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 6 }))

  const inspector = new Inspector(() => {})
  const cfg: NodeConfig = {
    url: 'http://127.0.0.1:1',
    id: 'n1',
    name: 'N1',
    secret: 's'.repeat(24),
    data: join(dir, 'node'),
    folders: [missingDir, validDir],
    drivers: [],
  }

  // Explicit browse of validDir succeeds despite missingDir being in cfg.folders
  const res = await inspector.run(cfg, 'directories', validDir)
  assert.deepEqual(res.folders, ['sub'])
  assert.deepEqual(res.files.map((f: any) => f.name), ['readme.txt'])

  // Default browse (empty arg) falls back to first existing registered root instead of crashing on folders[0]
  const fallback = await inspector.run(cfg, 'directories', '')
  assert.deepEqual(fallback.folders, ['sub'])

  // Missing target returns clean 404 Fault; unregistered outside dir returns 403 Fault
  await assert.rejects(inspector.run(cfg, 'directories', missingDir), (e: any) => e instanceof Fault && e.status === 404)
  await assert.rejects(inspector.run(cfg, 'directories', outsideDir), (e: any) => e instanceof Fault && e.status === 403)

  // startNode() also skips missing registered folders instead of crashing daemon startup
  const hostSecret = randomBytes(24).toString('hex')
  const nodeSecret = randomBytes(24).toString('hex')
  const tempHost = new Host({ data: join(dir, 'host-start'), secret: hostSecret, nodes: { 'n-resilient': nodeSecret } })
  const tempUrl = await tempHost.listen()
  const started = await startNode({
    url: tempUrl,
    id: 'n-resilient',
    name: 'Resilient',
    secret: nodeSecret,
    data: join(dir, 'node-start'),
    folders: [missingDir, validDir],
    drivers: [],
  })
  try {
    await until(() => tempHost.hub.live.has('n-resilient'))
    assert.equal(started.node.config.folders.length, 1)
  } finally {
    await started.close()
    await tempHost.close()
  }
})

test('F-20: Handback honors explicit inPlace: false and leaves clean origin repo untouched', async (t) => {
  const demoDrivers: Installed[] = [
    { id: 'demo', command: 'dummy', label: 'demo', open: async () => { throw new Error('must not start') } },
  ]
  const temp = await mkdtemp(join(tmpdir(), 'tycho-p10-handback-'))
  const src = join(temp, 'src')
  const targetDir = join(temp, 'target')
  const stagingDir = join(temp, 'staging')
  await mkdir(src)
  await mkdir(targetDir)
  await mkdir(stagingDir)
  await writeFile(join(src, 'app.txt'), 'origin-v1')
  initRepo(src)

  const peerSecret = randomUUID()
  const r = await rig(demoDrivers, src, { routes: [handoffRoute], nodes: { peer: peerSecret } })
  r.node.config.folders.push(stagingDir)
  const localMachine = r.host.store.needMachine('local')
  localMachine.folders.push(stagingDir)
  r.host.store.putMachine(localMachine)

  const peer = new AgentNode({
    id: 'peer',
    secret: peerSecret,
    folders: [targetDir],
    drivers: demoDrivers,
    data: join(temp, 'peer-node'),
    url: r.base,
    name: 'peer',
  }).start()
  t.after(async () => {
    await peer.close()
    await r.close()
    await rm(temp, { recursive: true, force: true, maxRetries: 6 })
  })
  await until(() => r.host.hub.live.has('peer'))

  const origin = await r.create('clean-origin')
  const cap = await r.api<{ id: string }>('capture', { topic: origin.id, files: [] })
  const copy = await r.api<PrepareResult>('prepare', {
    topic: origin.id,
    id: cap.id,
    node: 'peer',
    cwd: targetDir,
    driver: 'demo',
  })

  await writeFile(join(copy.cwd, 'app.txt'), 'peer-modified-v2')
  await writeFile(join(copy.cwd, 'extra.txt'), 'untracked-extra')

  // Origin repo at `src` is 100% CLEAN, yet explicit `inPlace: false` MUST land in a fresh staging copy!
  const back = await r.api<HandbackResult>('handback', {
    topic: copy.id,
    files: ['extra.txt'],
    cwd: stagingDir,
    inPlace: false,
  })
  assert.equal(back.inPlace, false)
  assert.notEqual(back.cwd, src)
  assert.equal(await readFile(join(src, 'app.txt'), 'utf8'), 'origin-v1')
  assert.equal(existsSync(join(src, 'extra.txt')), false)
  assert.equal(await readFile(join(back.cwd, 'app.txt'), 'utf8'), 'peer-modified-v2')
  assert.equal(await readFile(join(back.cwd, 'extra.txt'), 'utf8'), 'untracked-extra')
})

test('F-21, F-25 & F-32: Drain->Paused SSE notification, maintenance-safe /api/desktop/bind, & instant SSE disconnect on /api/revoke', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'tycho-p10-sse-'))
  const secret = randomBytes(24).toString('hex')
  const host = new Host({ data: dir, secret, nodes: {}, routes: [maintenanceRoute] })
  const base = await host.listen()
  t.after(async () => {
    await host.close()
    await rm(dir, { recursive: true, force: true, maxRetries: 6 })
  })

  const sessionA = await login(base, secret)
  const sessionB = await login(base, secret)

  // Connect SSE listener for Session A
  const ctrlA = new AbortController()
  t.after(() => ctrlA.abort())
  const sseResA = await fetch(`${base}/api/stream?after=${host.hub.seq}`, {
    headers: { cookie: sessionA.cookie },
    signal: ctrlA.signal,
  })
  assert.equal(sseResA.status, 200)
  const readerA = sseResA.body!.getReader()
  const decoder = new TextDecoder()
  let bufA = ''
  const nextSseStateA = async () => {
    const deadline = Date.now() + 4_000
    while (Date.now() < deadline) {
      const idx = bufA.indexOf('\n\n')
      if (idx !== -1) {
        const chunk = bufA.slice(0, idx)
        bufA = bufA.slice(idx + 2)
        const dataLine = chunk.split('\n').find((l) => l.startsWith('data: '))
        if (dataLine) return JSON.parse(dataLine.slice(6))
        continue
      }
      const { value, done } = await Promise.race([
        readerA.read(),
        new Promise<{ value: undefined; done: true }>((resolve) => setTimeout(() => resolve({ value: undefined, done: true }), 2000)),
      ])
      if (done || !value) throw new Error('Timed out waiting for SSE state event')
      bufA += decoder.decode(value, { stream: true })
    }
    throw new Error('Timed out waiting for SSE state event')
  }

  // F-21: Seed an inflight turn -> beginDrain enters `draining` (emits SSE) -> clear inflight -> auto-promotes to `paused` (emits SSE!)
  host.store.putInflight('inflight-1', 't-drain', 'n-drain')
  const drainStart = await postJson(`${base}/api/maintenance`, { action: 'begin' }, { cookie: sessionA.cookie })
  assert.equal(drainStart.status, 200)
  assert.equal(drainStart.data.state, 'draining')
  const evDraining = await nextSseStateA()
  assert.equal(evDraining.type, 'state')

  host.store.removeInflight('inflight-1')
  const evPaused = await nextSseStateA()
  assert.equal(evPaused.type, 'state')
  assert.equal(host.hub.maintenanceState, 'paused')

  // F-25: While Host is paused, regular POST fails 503, unauth desktop/bind fails 401, auth desktop/bind succeeds 200, revoked fails 409!
  const blockedPost = await postJson(`${base}/api/project`, { name: 'Blocked' }, { cookie: sessionA.cookie })
  assert.equal(blockedPost.status, 503)
  assert.equal(blockedPost.data.code, 'MAINTENANCE_PAUSED')

  const { publicKey } = generateKeyPairSync('ed25519')
  const pemPub = publicKey.export({ type: 'spki', format: 'pem' }).toString()
  const installId = 'desktop-maint-001'

  const unauthBind = await postJson(`${base}/api/desktop/bind`, { installId, name: 'Desk', platform: 'win32', publicKey: pemPub })
  assert.equal(unauthBind.status, 401)
  assert.equal(unauthBind.data.code, 'UNAUTHENTICATED')

  const pausedBind = await postJson(
    `${base}/api/desktop/bind`,
    { installId, name: 'Desk', platform: 'win32', publicKey: pemPub },
    { cookie: sessionA.cookie },
  )
  assert.equal(pausedBind.status, 200)
  assert.equal(pausedBind.data.installId, installId)

  revokeDesktopClient(host.store, installId, 'revoked in test')
  const revokedBind = await postJson(
    `${base}/api/desktop/bind`,
    { installId, name: 'Desk', platform: 'win32', publicKey: pemPub },
    { cookie: sessionA.cookie },
  )
  assert.equal(revokedBind.status, 409)
  assert.equal(revokedBind.data.code, 'DESKTOP_CLIENT_REVOKED')

  // Resume maintenance emits SSE
  const resumed = await postJson(`${base}/api/maintenance`, { action: 'resume' }, { cookie: sessionA.cookie })
  assert.equal(resumed.status, 200)
  assert.equal(resumed.data.state, 'running')
  await until(() => host.hub.maintenanceState === 'running')

  // F-32: Connect Session B SSE -> revoke Session B from Session A -> SSE closes IMMEDIATELY & zero leaked events!
  const sseResB = await fetch(`${base}/api/stream?after=${host.hub.seq}`, {
    headers: { cookie: sessionB.cookie },
  })
  assert.equal(sseResB.status, 200)
  const readerB = sseResB.body!.getReader()
  const firstChunkB = await readerB.read()
  assert.equal(firstChunkB.done, false)
  assert.match(decoder.decode(firstChunkB.value), /: connected/)
  await until(() => [...host.clients.values()].includes(sessionB.hash))

  const t0 = Date.now()
  const revoked = await postJson(`${base}/api/revoke`, { id: sessionB.hash }, { cookie: sessionA.cookie })
  assert.equal(revoked.status, 200)
  assert.equal(revoked.data.ok, true)
  assert.equal([...host.clients.values()].includes(sessionB.hash), false)
  assert.equal(host.store.getMeta('session-meta', sessionB.hash), undefined)

  // Emit a sensitive event immediately after revoke — Session B must hit EOF cleanly without receiving it!
  host.hub.changed()
  const remainingB: string[] = []
  while (true) {
    const chunk = await Promise.race([
      readerB.read(),
      new Promise<never>((_, reject) => setTimeout(() => reject(new Error('Session B SSE did not close immediately!')), 2_000)),
    ])
    if (chunk.done) break
    remainingB.push(decoder.decode(chunk.value))
  }
  assert.ok(Date.now() - t0 < 2_000, 'SSE stream must close immediately on revoke')
  assert.equal(remainingB.join('').includes('"type":"state"'), false)
  assert.equal((await fetch(`${base}/api/state`, { headers: { cookie: sessionB.cookie } })).status, 401)
})

test('F-22: Multi-word FTS5 search splits whitespace terms with AND + short-token instr() fallback', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'tycho-p10-search-'))
  const store = new Store(join(dir, 'host.db'))
  t.after(async () => {
    store.close()
    await rm(dir, { recursive: true, force: true, maxRetries: 6 })
  })

  store.insertEntryEvent('t1', { type: 'user', text: 'Tycho 正在执行在线备份任务' }, Date.now(), 'e1')
  store.insertEntryEvent('t1', { type: 'answer', text: '仅提到 Tycho 控制台' }, Date.now(), 'e2')
  store.insertEntryEvent('t1', { type: 'answer', text: '仅提到 备份 两个字' }, Date.now(), 'e3')
  store.insertEntryEvent('t1', { type: 'user', text: 'Alpha middle words Gamma' }, Date.now(), 'e4')
  store.insertEntryEvent('t1', { type: 'progress', text: 'Tycho 备份 进度不应命中' }, Date.now(), 'e5')

  // Mixed >=3-char FTS5 token + <3-char CJK token in either order
  const mixed1 = store.searchEvents('tycho 备份')
  assert.equal(mixed1.length, 1)
  assert.match(mixed1[0]!.text ?? '', /在线备份任务/)

  const mixed2 = store.searchEvents('备份 tycho')
  assert.equal(mixed2.length, 1)
  assert.equal(mixed2[0]!.seq, mixed1[0]!.seq)

  // Multi-word >=3-char FTS5 terms non-consecutive
  const multiFts = store.searchEvents('Alpha Gamma')
  assert.equal(multiFts.length, 1)
  assert.match(multiFts[0]!.text ?? '', /Alpha middle words Gamma/)

  // Multi-word all <3-char short CJK tokens
  const multiShort = store.searchEvents('在线 任务')
  assert.equal(multiShort.length, 1)
  assert.equal(multiShort[0]!.seq, mixed1[0]!.seq)

  // Special FTS5 operator characters must not throw syntax error
  assert.deepEqual(store.searchEvents('tycho "OR" NOT foo-bar'), [])
})
