import assert from 'node:assert/strict'
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { test } from 'node:test'
import { Fault } from '../src/contracts/errors.ts'
import type { ToNode } from '../src/contracts/protocol.ts'
import { route as inspectRoute } from '../src/host/routes/inspect.ts'
import {
  adoptPendingSkill,
  listNodeSync,
  recordNodeSkillRevision,
  recordNodeSync,
  route as skillsRoute,
  selectSkills,
  update as updateSkillSource,
  type Source as SkillSource,
} from '../src/modules/skills/index.ts'
import {
  buildCatalog,
  computeFleetDrift,
  getCellSyncState,
  getSkillDriftSummary,
  type Registry as WebSkillRegistry,
} from '../src/web/components/skills/skills-types.ts'
import {
  buildFolderLabels,
  groupPagesBySpace,
  serializePageFrontmatter,
} from '../src/web/components/wiki/wiki-helpers.ts'
import { command as gitCmd, location as wikiLocation } from '../src/modules/wiki/git.ts'
import {
  ensureDefaultVault,
  residentPages,
  route as wikiRoute,
  tool as wikiTool,
} from '../src/modules/wiki/index.ts'
import { sha } from '../src/modules/wiki/pages.ts'
import { startTestHost } from './rig.ts'

const setupHost = (t: test.TestContext) =>
  startTestHost(t, {
    prefix: 'tycho-p20-core-',
    routes: [inspectRoute, skillsRoute, wikiRoute],
  })

test('P20 Skills: GET /api/skills/file supports root, nested, executable, binary, >256KB UTF-8, ref pinning, 404 & traversal blocks', async (t) => {
  const { data, store, req } = await setupHost(t)
  const upstream = join(data, 'skill-upstream')
  const git = (...args: string[]) => gitCmd(upstream, args)
  const pkgDir = join(upstream, 'skills', 'deploy-kit')
  await mkdir(join(pkgDir, 'references'), { recursive: true })
  await mkdir(join(pkgDir, 'scripts'), { recursive: true })
  await mkdir(join(pkgDir, 'assets'), { recursive: true })
  await git('init', '--template=', '-b', 'main')

  const v1Doc = '---\nname: Deploy Kit\ndescription: Cluster deploy\n---\n# V1\n'
  const nestedDoc = '# Playbook\n\nStep 1: Verify cluster health.\n'
  const scriptDoc = '#!/usr/bin/env bash\necho "deploy ok"\n'
  const binBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0xff, 0x10])
  // Multi-byte CJK string > 256 KB so truncation splits inside a 3-byte UTF-8 char
  const bigUtf8 = '中'.repeat(95_000)

  await writeFile(join(pkgDir, 'SKILL.md'), v1Doc)
  await writeFile(join(pkgDir, 'references', 'playbook.md'), nestedDoc)
  await writeFile(join(pkgDir, 'scripts', 'check.sh'), scriptDoc)
  await writeFile(join(pkgDir, 'assets', 'logo.bin'), binBytes)
  await writeFile(join(pkgDir, 'references', 'large-zh.md'), bigUtf8)
  await git('add', '--', 'skills')
  await git('update-index', '--chmod=+x', 'skills/deploy-kit/scripts/check.sh')
  await git('commit', '-qm', 'v1')

  store.putMachine({ id: 'M1', name: 'Node 1' })
  const src1 = (await updateSkillSource(store, {
    action: 'register',
    name: 'team',
    remote: upstream,
    subpath: 'skills',
  })) as SkillSource
  const kitV1 = src1.skills.find((s) => s.slug === 'deploy-kit')!
  selectSkills(store, { source: src1.id, slug: 'deploy-kit', revision: kitV1.revision, machines: ['M1'] })

  // 1. Root file (via skill=) & nested file (via slug=)
  const rootRes = await req(`skills/file?${new URLSearchParams({ source: src1.id, skill: 'deploy-kit', path: 'SKILL.md' })}`)
  assert.equal(rootRes.status, 200)
  assert.deepEqual(rootRes.body, {
    source: src1.id,
    slug: 'deploy-kit',
    path: 'SKILL.md',
    commit: src1.commit,
    size: Buffer.byteLength(v1Doc, 'utf8'),
    executable: false,
    binary: false,
    truncated: false,
    content: v1Doc,
  })

  const nestedRes = await req(
    `skills/file?${new URLSearchParams({ source: src1.id, slug: 'deploy-kit', path: 'references/playbook.md' })}`,
  )
  assert.equal(nestedRes.status, 200)
  assert.equal(nestedRes.body.path, 'references/playbook.md')
  assert.equal(nestedRes.body.content, nestedDoc)
  assert.equal(nestedRes.body.executable, false)
  assert.equal(nestedRes.body.binary, false)

  // 2. Executable script preserves executable: true
  const execRes = await req(
    `skills/file?${new URLSearchParams({ source: src1.id, skill: 'deploy-kit', path: 'scripts/check.sh' })}`,
  )
  assert.equal(execRes.status, 200)
  assert.equal(execRes.body.executable, true)
  assert.equal(execRes.body.content, scriptDoc)

  // 3. Binary file returns binary: true and empty content
  const binRes = await req(
    `skills/file?${new URLSearchParams({ source: src1.id, skill: 'deploy-kit', path: 'assets/logo.bin' })}`,
  )
  assert.equal(binRes.status, 200)
  assert.equal(binRes.body.binary, true)
  assert.equal(binRes.body.truncated, false)
  assert.equal(binRes.body.content, '')
  assert.equal(binRes.body.size, binBytes.length)

  // 4. >256KB multi-byte UTF-8 text truncates cleanly without falsely flagging binary
  const bigRes = await req(
    `skills/file?${new URLSearchParams({ source: src1.id, skill: 'deploy-kit', path: 'references/large-zh.md' })}`,
  )
  assert.equal(bigRes.status, 200)
  assert.equal(bigRes.body.binary, false)
  assert.equal(bigRes.body.truncated, true)
  assert.ok(Buffer.byteLength(bigRes.body.content, 'utf8') <= 256 * 1024)
  assert.ok(bigRes.body.content.startsWith('中中中'))

  // 5. Upstream refresh keeps granted revision by default, while ref=latest and ref=<commit> resolve accurately
  const v2Doc = '---\nname: Deploy Kit\ndescription: Cluster deploy v2\n---\n# V2\n'
  await writeFile(join(pkgDir, 'SKILL.md'), v2Doc)
  await git('add', '--', 'skills/deploy-kit/SKILL.md')
  await git('commit', '-qm', 'v2')
  const src2 = (await updateSkillSource(store, { id: src1.id, action: 'refresh', commit: src1.commit })) as SkillSource

  const grantedView = await req(`skills/file?${new URLSearchParams({ source: src1.id, skill: 'deploy-kit', path: 'SKILL.md' })}`)
  assert.equal(grantedView.status, 200)
  assert.equal(grantedView.body.commit, src1.commit)
  assert.equal(grantedView.body.content, v1Doc)

  const latestView = await req(
    `skills/file?${new URLSearchParams({ source: src1.id, skill: 'deploy-kit', path: 'SKILL.md', ref: 'latest' })}`,
  )
  assert.equal(latestView.status, 200)
  assert.equal(latestView.body.commit, src2.commit)
  assert.equal(latestView.body.content, v2Doc)

  const explicitRefView = await req(
    `skills/file?${new URLSearchParams({ source: src1.id, skill: 'deploy-kit', path: 'SKILL.md', ref: src2.commit })}`,
  )
  assert.equal(explicitRefView.status, 200)
  assert.equal(explicitRefView.body.commit, src2.commit)
  assert.equal(explicitRefView.body.content, v2Doc)

  // 6. Traversal & invalid input rejection (400)
  const badQueries: Array<Record<string, string>> = [
    { source: '../etc', skill: 'deploy-kit', path: 'SKILL.md' },
    { source: src1.id, skill: '../escape', path: 'SKILL.md' },
    { source: src1.id, skill: 'deploy-kit', path: '../secret.txt' },
    { source: src1.id, skill: 'deploy-kit', path: 'references/../SKILL.md' },
    { source: src1.id, skill: 'deploy-kit', path: '/etc/passwd' },
    { source: src1.id, skill: 'deploy-kit', path: 'references\\playbook.md' },
    { source: src1.id, skill: 'deploy-kit', path: '.git/HEAD' },
    { source: src1.id, skill: 'deploy-kit', path: '' },
    { source: src1.id, skill: 'deploy-kit', path: 'SKILL.md', ref: '--evil-flag' },
  ]
  for (const params of badQueries) {
    const bad = await req(`skills/file?${new URLSearchParams(params)}`)
    assert.equal(bad.status, 400, `expected 400 for ${JSON.stringify(params)}, got ${bad.status}`)
  }

  // 7. Missing file, missing skill, missing commit (404)
  assert.equal(
    (await req(`skills/file?${new URLSearchParams({ source: src1.id, skill: 'deploy-kit', path: 'nope.md' })}`)).status,
    404,
  )
  assert.equal(
    (await req(`skills/file?${new URLSearchParams({ source: src1.id, skill: 'missing-skill', path: 'SKILL.md' })}`)).status,
    404,
  )
  assert.equal(
    (await req(`skills/file?${new URLSearchParams({ source: src1.id, skill: 'deploy-kit', path: 'SKILL.md', ref: '0'.repeat(40) })}`))
      .status,
    404,
  )
})

test('P20 Skills: recordNodeSync persists receipts on /api/skills/sync and exposes nodeSync on GET /api/skill-sources', async (t) => {
  const { data, hub, store, api, req } = await setupHost(t)
  const upstream = join(data, 'sync-upstream')
  const git = (...args: string[]) => gitCmd(upstream, args)
  const skillDir = join(upstream, 'skills', 'ops')
  await mkdir(skillDir, { recursive: true })
  await git('init', '--template=', '-b', 'main')
  await writeFile(join(skillDir, 'SKILL.md'), '---\nname: Ops\ndescription: v1\n---\nV1\n')
  await git('add', '--', 'skills')
  await git('commit', '-qm', 'v1')

  // Direct unit check on recordNodeSync + recordNodeSkillRevision + listNodeSync
  const rec = recordNodeSync(store, 'node-direct', [
    { slug: 'alpha', revision: 'rev-1' },
    { slug: 'beta', revision: 'rev-b1' },
  ])
  assert.ok(typeof rec.syncedAt === 'number' && rec.syncedAt > 0)
  assert.deepEqual(rec.revisions, { alpha: 'rev-1', beta: 'rev-b1' })
  assert.deepEqual(listNodeSync(store)['node-direct']?.revisions, { alpha: 'rev-1', beta: 'rev-b1' })
  const patched = recordNodeSkillRevision(store, 'node-direct', 'alpha', 'rev-0')
  assert.deepEqual(patched.revisions, { alpha: 'rev-0', beta: 'rev-b1' })
  assert.deepEqual(listNodeSync(store)['node-direct']?.revisions, { alpha: 'rev-0', beta: 'rev-b1' })

  let failSync = false
  let rollbackRevision = ''
  const receivedSyncPayloads: any[] = []
  hub.connect(
    { id: 'n1', name: 'NodeOne', online: true, folders: [data], platform: 'test', drivers: [] },
    {
      deliver: (p: ToNode) => {
        if (p.type === 'inspect' && p.op === 'sync_skills') {
          const entry = hub.probe.get(p.id)
          if (failSync) {
            entry?.reject(new Fault('sync failed on node', 500))
          } else {
            receivedSyncPayloads.push(JSON.parse(p.arg))
            entry?.resolve({ installed: ['ops'], updated: [], removed: [], preservedPersonal: [], unchanged: [] })
          }
        } else if (p.type === 'inspect' && p.op === 'rollback_skill') {
          const entry = hub.probe.get(p.id)
          const parsed = JSON.parse(p.arg) as { slug: string }
          entry?.resolve({ slug: parsed.slug, restoredRevision: rollbackRevision })
        }
      },
      close() {},
    },
  )

  const src1 = (await updateSkillSource(store, {
    action: 'register',
    name: 'team',
    remote: upstream,
    subpath: 'skills',
  })) as SkillSource
  const opsV1 = src1.skills.find((s) => s.slug === 'ops')!

  // Batch POST /api/skills payload shape also works cleanly
  const batchRes = await req('skills', {
    source: src1.id,
    skills: [{ slug: 'ops', revision: opsV1.revision, machines: ['n1'] }],
  })
  assert.equal(batchRes.status, 200)

  // Failed sync MUST NOT record nodeSync receipt
  failSync = true
  const failedSync = await req('skills/sync', { node: 'n1' })
  assert.equal(failedSync.status, 500)
  assert.equal((await api('skill-sources')).nodeSync.n1, undefined)

  // Successful sync records receipt and exposes it via GET /api/skill-sources
  failSync = false
  const okSync = await api('skills/sync', { node: 'n1' })
  assert.deepEqual(okSync.installed, ['ops'])
  assert.equal(receivedSyncPayloads.length, 1)

  const reg1 = await api('skill-sources')
  assert.ok(reg1.nodeSync.n1)
  assert.ok(typeof reg1.nodeSync.n1.syncedAt === 'number')
  assert.deepEqual(reg1.nodeSync.n1.revisions, { ops: opsV1.revision })

  // Upstream update + adopt + resync updates receipt revision
  await writeFile(join(skillDir, 'SKILL.md'), '---\nname: Ops\ndescription: v2\n---\nV2\n')
  await git('add', '--', 'skills/ops/SKILL.md')
  await git('commit', '-qm', 'v2')
  const src2 = (await updateSkillSource(store, { id: src1.id, action: 'refresh', commit: src1.commit })) as SkillSource
  const opsV2 = src2.skills.find((s) => s.slug === 'ops')!
  adoptPendingSkill(store, src1.id, 'ops')

  await api('skills/sync', { node: 'n1' })
  const reg2 = await api('skill-sources')
  assert.deepEqual(reg2.nodeSync.n1.revisions, { ops: opsV2.revision })

  // Node mirror rollback ({ node, slug }) updates nodeSync[node].revisions[slug] to restoredRevision,
  // accurately triggering drift against the newer Host grant (opsV2.revision).
  rollbackRevision = opsV1.revision
  const rbRes = await api('skills/rollback', { node: 'n1', slug: 'ops' })
  assert.deepEqual(rbRes, { slug: 'ops', restoredRevision: opsV1.revision })
  const reg3 = await api('skill-sources')
  assert.deepEqual(reg3.nodeSync.n1.revisions, { ops: opsV1.revision })
  const driftAfterRollback = computeFleetDrift(reg3 as WebSkillRegistry, [
    { id: 'n1', name: 'NodeOne', online: true, folders: [data], platform: 'test', drivers: [] },
  ])
  assert.deepEqual(driftAfterRollback.get('n1')?.updated, ['ops'])
  assert.equal(driftAfterRollback.get('n1')?.hasDrift, true)
})

test('P20 Gate Regressions: multi-source duplicate slug drift, block YAML serialization, and legacy space card dedup', () => {
  const nodes = [{ id: 'm1', name: 'M1', online: true, folders: [], platform: 'linux', drivers: [] }]
  const registry: WebSkillRegistry = {
    sources: [
      {
        id: 'src-a',
        name: 'Team Repo',
        remote: 'https://example.com/a.git',
        branch: 'main',
        subpath: '',
        commit: 'aaaa',
        updated: 1,
        skills: [{ slug: 'deploy', name: 'Deploy A', description: '', bytes: 100, files: 1, revision: 'rev-a' }],
      },
      {
        id: 'src-b',
        name: 'Community Repo',
        remote: 'https://example.com/b.git',
        branch: 'main',
        subpath: '',
        commit: 'bbbb',
        updated: 1,
        skills: [{ slug: 'deploy', name: 'Deploy B', description: '', bytes: 100, files: 1, revision: 'rev-b' }],
      },
    ],
    grants: [{ source: 'src-a', slug: 'deploy', revision: 'rev-a', machines: ['m1'] }],
    nodeSync: { m1: { syncedAt: 1000, revisions: { deploy: 'rev-a' } } },
  }
  const catalog = buildCatalog(registry, nodes)
  const driftMap = computeFleetDrift(registry, nodes)
  const entryA = catalog.find((c) => c.source.id === 'src-a')!
  const entryB = catalog.find((c) => c.source.id === 'src-b')!
  assert.equal(getCellSyncState(entryA, 'm1', driftMap), 'synced')
  assert.equal(getCellSyncState(entryB, 'm1', driftMap), 'ungranted')
  assert.deepEqual(getSkillDriftSummary(entryB, nodes, driftMap).driftedNodes, [])

  // When ungranted across ALL sources, synced slug reports true 'remove' drift
  const revokedReg: WebSkillRegistry = { ...registry, grants: [] }
  const revokedCatalog = buildCatalog(revokedReg, nodes)
  const revokedDrift = computeFleetDrift(revokedReg, nodes)
  assert.deepEqual(revokedDrift.get('m1')?.removed, ['deploy'])
  assert.equal(getCellSyncState(revokedCatalog.find((c) => c.source.id === 'src-a')!, 'm1', revokedDrift), 'remove')

  // Block-style YAML frontmatter serialization (never inline `{ title: ... }`)
  const serialized = serializePageFrontmatter(
    undefined,
    { title: 'Cluster Guide', summary: 'Ops notes', tags: ['gpu', 'slurm'], alwaysLoad: true, reviewAfter: '' },
    '# Cluster Guide\n',
  )
  assert.ok(!serialized.includes('{ title:'), `expected block YAML, got:\n${serialized}`)
  assert.ok(serialized.includes('title: Cluster Guide\n'))
  assert.ok(serialized.includes('always_load: true\n'))

  // Merge legacy projects/<ULID>/ and clean ty-cluster/ into a single TY-cluster space card
  const ulid = '01K9XYZ1234567890ABCDEFGHJ'
  const projects = [{ id: ulid, name: 'TY-cluster', node: 'm1', cwd: '/work' }] as any
  const pages = [
    { page_id: 'p1', path: `projects/${ulid}/legacy.md`, title: 'Legacy Doc', updated_at: '2026-01-01T00:00:00Z' },
    { page_id: 'p2', path: 'ty-cluster/guardrails.md', title: 'Guardrails', updated_at: '2026-01-02T00:00:00Z' },
  ]
  const labels = buildFolderLabels(projects, 'zh-CN', pages)
  const spaces = groupPagesBySpace(pages, projects, labels, 'zh-CN')
  assert.equal(spaces.length, 1)
  assert.equal(spaces[0]!.label, 'TY-cluster')
  assert.equal(spaces[0]!.folderPrefix, 'ty-cluster')
  assert.equal(spaces[0]!.pages.length, 2)
})

test('P20 Wiki Vault-First: global list/search/read/write (optional rationale)/delete/move/history/revert without project', async (t) => {
  const { hub, api, req } = await setupHost(t)
  const projA = hub.project({ name: 'Cluster' }).id
  const projB = hub.project({ name: 'Research' }).id
  const vault = await ensureDefaultVault(hub, { projects: [projA] })

  // 1. Standalone Vault-First register with empty projects works cleanly
  const standalone = await api('wiki/register', { name: 'Personal Vault', projects: [] })
  assert.deepEqual(standalone.projects, [])

  // 2. Create pure Markdown (zero frontmatter) & simplified frontmatter (tags + always_load) WITHOUT project or rationale!
  const createdPure = await api('wiki/page', {
    vault_id: vault.id,
    path: 'home/welcome.md',
    content: '# 欢迎来到知识库\n\n这里收录团队知识，参考 [[ty-cluster/gpu-guide]]。\n',
  })
  assert.equal(createdPure.mode, 'committed')
  assert.equal(createdPure.title, '欢迎来到知识库')
  assert.equal(createdPure.always_load, false)
  assert.equal(createdPure.loading, 'on_demand')

  const gpuDocV1 = [
    '---',
    'title: GPU 集群手册',
    'summary: 显卡调度与排队约定',
    'tags: [gpu, slurm, 运维]',
    'always_load: true',
    '---',
    '# GPU 集群手册',
    '',
    '返回 [[home/welcome]]。',
    '',
    '<!-- tycho:human-locked -->',
    '人工维护的告警值班表',
    '<!-- /tycho:human-locked -->',
    '',
  ].join('\n')
  const createdGpu = await api('wiki/page', {
    vault_id: vault.id,
    path: 'ty-cluster/gpu-guide.md',
    content: gpuDocV1,
  })
  assert.equal(createdGpu.always_load, true)
  assert.equal(createdGpu.loading, 'resident')
  assert.deepEqual(createdGpu.tags, ['gpu', 'slurm', '运维'])

  // Also add a page inside another project room and a comma-string tagged page
  await api('wiki/page', {
    vault_id: vault.id,
    path: `projects/${projB}/lab-notes.md`,
    content: '---\ntags: "ml, benchmark，ml"\nloading: resident\n---\n# Lab Notes\n\nLegacy resident doc.\n',
    rationale: '   ', // blank rationale falls back to default commit title
  })

  // Case-insensitive collision on create -> 409
  const collision = await req('wiki/page', {
    vault_id: vault.id,
    path: 'ty-cluster/GPU-Guide.md',
    content: '# Duplicate Case\n',
  })
  assert.equal(collision.status, 409)

  // 3. GET /api/wiki/pages WITHOUT project returns ALL vaults & pages + updated_at + vault metadata
  const listed = await api(`wiki/pages?${new URLSearchParams({ vault_id: vault.id })}`)
  assert.equal(listed.vaults.length, 1)
  assert.equal(listed.vaults[0].id, vault.id)
  assert.equal(listed.vaults[0].name, vault.name)
  assert.equal(listed.vaults[0].branch, 'main')
  assert.equal(listed.vaults[0].count, 3)
  assert.deepEqual(listed.vaults[0].projects, [projA])
  assert.equal(typeof listed.vaults[0].grants, 'object')
  assert.equal(listed.pages.length, 3)
  for (const p of listed.pages) {
    assert.ok(typeof p.updated_at === 'string' && !Number.isNaN(Date.parse(p.updated_at)), `expected ISO updated_at on ${p.path}`)
  }

  const labSummary = listed.pages.find((p: any) => p.path === `projects/${projB}/lab-notes.md`)
  assert.equal(labSummary.always_load, true)
  assert.equal(labSummary.loading, 'resident')
  assert.deepEqual(labSummary.tags, ['ml', 'benchmark'])

  // path_prefix filter & query search (including tag search!)
  const prefixed = await api(`wiki/pages?${new URLSearchParams({ vault_id: vault.id, path_prefix: 'ty-cluster/' })}`)
  assert.deepEqual(prefixed.pages.map((p: any) => p.path), ['ty-cluster/gpu-guide.md'])

  const searchedTag = await api(`wiki/pages?${new URLSearchParams({ vault_id: vault.id, query: 'slurm' })}`)
  assert.equal(searchedTag.total, 1)
  assert.equal(searchedTag.items[0].path, 'ty-cluster/gpu-guide.md')
  assert.ok(searchedTag.items[0].updated_at)

  // 4. GET /api/wiki/page WITHOUT project works via both ?vault_id&path and ?cite=
  const readByPath = await api(`wiki/page?${new URLSearchParams({ vault_id: vault.id, path: 'ty-cluster/gpu-guide.md' })}`)
  assert.equal(readByPath.content, gpuDocV1)
  assert.equal(readByPath.always_load, true)
  assert.deepEqual(readByPath.tags, ['gpu', 'slurm', '运维'])
  assert.equal(readByPath.locked_sections.length, 1)
  assert.equal(readByPath.backlinks.length, 1)
  assert.equal(readByPath.backlinks[0].path, 'home/welcome.md')

  const readByCite = await api(`wiki/page?${new URLSearchParams({ cite: `wiki:${vault.id}/home/welcome.md` })}`)
  assert.equal(readByCite.path, 'home/welcome.md')
  assert.equal(readByCite.backlinks.length, 1)
  assert.equal(readByCite.backlinks[0].path, 'ty-cluster/gpu-guide.md')

  // 5. Optimistic concurrency enforced on Vault-First update, optional rationale defaults cleanly
  const missingBase = await req('wiki/page', {
    vault_id: vault.id,
    path: 'ty-cluster/gpu-guide.md',
    content: '# Missing Base\n',
  })
  assert.equal(missingBase.status, 409)

  const staleBase = await req('wiki/page', {
    vault_id: vault.id,
    path: 'ty-cluster/gpu-guide.md',
    content: '# Stale Base\n',
    base_content_sha256: 'deadbeef',
  })
  assert.equal(staleBase.status, 409)

  const gpuDocV2 = gpuDocV1.replace('排队约定', '排队与抢占约定')
  const updatedGpu = await api('wiki/page', {
    vault_id: vault.id,
    path: 'ty-cluster/gpu-guide.md',
    content: gpuDocV2,
    base_content_sha256: readByPath.content_sha256,
  })
  assert.equal(updatedGpu.mode, 'committed')

  // Historical read via ?vault_id&path&commit=<oldSha>
  const oldSnapshotRead = await api(
    `wiki/page?${new URLSearchParams({ vault_id: vault.id, path: 'ty-cluster/gpu-guide.md', commit: createdGpu.commit })}`,
  )
  assert.equal(oldSnapshotRead.content, gpuDocV1)

  // 6. Vault-First history without project checks auto-generated commit messages
  const histGpu = await api(`wiki/history?${new URLSearchParams({ vault_id: vault.id, path: 'ty-cluster/gpu-guide.md' })}`)
  assert.equal(histGpu.commits.length, 2)
  assert.equal(histGpu.commits[0].title, '更新 GPU 集群手册')
  assert.equal(histGpu.commits[1].title, '创建 GPU 集群手册')

  // 7. Vault-First page-level revert restores V1
  const revertedPage = await api('wiki/revert', {
    vault_id: vault.id,
    commit: createdGpu.commit,
    path: 'ty-cluster/gpu-guide.md',
  })
  assert.equal(revertedPage.mode, 'reverted')
  const afterRevertRead = await api(`wiki/page?${new URLSearchParams({ vault_id: vault.id, path: 'ty-cluster/gpu-guide.md' })}`)
  assert.equal(afterRevertRead.content, gpuDocV1)

  // 8. POST /api/wiki/page/move: atomic rename, conflict 409, missing 404, optional content update
  assert.equal(
    (await req('wiki/page/move', { vault_id: vault.id, from_path: 'missing.md', to_path: 'dst.md' })).status,
    404,
  )
  assert.equal(
    (await req('wiki/page/move', { vault_id: vault.id, from_path: '../bad.md', to_path: 'dst.md' })).status,
    400,
  )
  assert.equal(
    (await req('wiki/page/move', { vault_id: vault.id, from_path: 'home/welcome.md', to_path: 'home/welcome.md' })).status,
    400,
  )
  assert.equal(
    (await req('wiki/page/move', { vault_id: vault.id, from_path: 'home/welcome.md', to_path: 'TY-CLUSTER/GPU-GUIDE.md' })).status,
    409,
  )

  const moved = await api('wiki/page/move', {
    vault_id: vault.id,
    from_path: 'home/welcome.md',
    to_path: 'guides/start.md',
    content: '# 新起点\n\n已移动到 guides/start.md。\n',
  })
  assert.equal(moved.mode, 'moved')
  assert.equal(moved.from_path, 'home/welcome.md')
  assert.equal(moved.to_path, 'guides/start.md')
  assert.ok(moved.blob)
  assert.equal(
    (await req(`wiki/page?${new URLSearchParams({ vault_id: vault.id, path: 'home/welcome.md' })}`)).status,
    404,
  )
  const movedRead = await api(`wiki/page?${new URLSearchParams({ vault_id: vault.id, path: 'guides/start.md' })}`)
  assert.equal(movedRead.title, '新起点')

  // 9. POST /api/wiki/page/delete: stale base -> 409, missing -> 404, valid -> deleted, commit-level revert recovers it!
  assert.equal(
    (await req('wiki/page/delete', { vault_id: vault.id, path: 'guides/start.md', base_content_sha256: 'wrong' })).status,
    409,
  )
  assert.equal(
    (await req('wiki/page/delete', { vault_id: vault.id, path: 'never-existed.md' })).status,
    404,
  )
  const deleted = await api('wiki/page/delete', {
    vault_id: vault.id,
    path: 'guides/start.md',
    base_content_sha256: movedRead.content_sha256,
  })
  assert.equal(deleted.mode, 'deleted')
  assert.equal(deleted.path, 'guides/start.md')
  assert.equal(
    (await req(`wiki/page?${new URLSearchParams({ vault_id: vault.id, path: 'guides/start.md' })}`)).status,
    404,
  )

  // Commit-level Vault-First revert restores deleted file!
  const restored = await api('wiki/revert', { vault_id: vault.id, commit: deleted.commit })
  assert.equal(restored.mode, 'reverted')
  assert.deepEqual(restored.paths, ['guides/start.md'])
  const restoredRead = await api(`wiki/page?${new URLSearchParams({ vault_id: vault.id, path: 'guides/start.md' })}`)
  assert.equal(restoredRead.title, '新起点')

  // 10. Deprecate hides from default global listing and shows when include_deprecated=true
  await api('wiki/page', {
    vault_id: vault.id,
    path: 'guides/start.md',
    action: 'deprecate',
    base_content_sha256: restoredRead.content_sha256,
  })
  const activeOnly = await api(`wiki/pages?${new URLSearchParams({ vault_id: vault.id })}`)
  assert.ok(!activeOnly.pages.some((p: any) => p.path === 'guides/start.md'))
  const withDep = await api(`wiki/pages?${new URLSearchParams({ vault_id: vault.id, include_deprecated: 'true' })}`)
  assert.ok(withDep.pages.some((p: any) => p.path === 'guides/start.md' && p.status === 'deprecated'))

  // Clean working tree after all atomic operations
  assert.equal((await gitCmd(wikiLocation(hub, vault.id), ['status', '--porcelain'])).toString().trim(), '')
})

test('P20 Wiki Regression: always_load resident receipts, project grants, and Agent MCP isolation remain strictly enforced', async (t) => {
  const { hub, api, req } = await setupHost(t)
  const projA = hub.project({ name: 'ClusterProj' }).id
  const projB = hub.project({ name: 'FinanceProj' }).id
  const vault = await ensureDefaultVault(hub, { projects: [projA, projB] })

  // Mount projA: whole vault readable (readPrefixes: null) + human folder writable (writePrefixes: ['ty-cluster'])
  const grantA = await api('wiki/grants', {
    vault_id: vault.id,
    project: projA,
    readPrefixes: null,
    writePrefixes: ['ty-cluster'],
  })
  assert.equal(grantA.unrestrictedRead, true)
  assert.deepEqual(grantA.writePrefixes, ['ty-cluster'])

  const alwaysDoc = '---\ntitle: Always On\nalways_load: true\ntags: [core]\n---\n# Always On\n\nCritical policy.\n'
  await api('wiki/page', { vault_id: vault.id, path: 'ty-cluster/policy.md', content: alwaysDoc })
  await api('wiki/page', {
    vault_id: vault.id,
    path: `projects/${projB}/secret.md`,
    content: '# Private Finance\n',
    rationale: 'FINANCE_SECRET_SUBJECT',
  })

  // 1. residentPages() includes always_load: true pages with valid SHA-256 receipts
  const resident = await residentPages(hub, projA, { vaultId: vault.id })
  assert.equal(resident.pages.length, 1)
  assert.equal(resident.pages[0]!.path, 'ty-cluster/policy.md')
  assert.equal(resident.pages[0]!.receipt.sha256, sha(alwaysDoc))

  // 2. Agent MCP write_wiki STILL requires rationale
  await assert.rejects(
    wikiTool(hub, projA, 'write_wiki', {
      vault_id: vault.id,
      path: 'ty-cluster/agent-note.md',
      content: '# Note\n',
    }),
    (e: any) => e instanceof Fault && e.status === 400,
  )

  // 3. Agent MCP write_wiki CANNOT create or overwrite always_load: true pages
  await assert.rejects(
    wikiTool(hub, projA, 'write_wiki', {
      vault_id: vault.id,
      path: 'ty-cluster/sneak.md',
      content: '---\nalways_load: true\n---\n# Sneak\n',
      rationale: 'try sneak resident',
    }),
    (e: any) => e instanceof Fault && e.status === 400,
  )
  const policyPage = (await wikiTool(hub, projA, 'read_wiki', { cite: `wiki:${vault.id}/ty-cluster/policy.md` })) as any
  await assert.rejects(
    wikiTool(hub, projA, 'write_wiki', {
      vault_id: vault.id,
      path: 'ty-cluster/policy.md',
      content: '# Overwrite\n',
      rationale: 'overwrite resident',
      base_content_sha256: policyPage.content_sha256,
    }),
    (e: any) => e instanceof Fault && e.status === 400,
  )

  // 4. Agent MCP write_wiki succeeds inside authorized human folder, fails outside it
  const written = (await wikiTool(hub, projA, 'write_wiki', {
    vault_id: vault.id,
    path: 'ty-cluster/agent-note.md',
    content: '# Agent Note\n',
    rationale: 'record runbook',
  })) as any
  assert.equal(written.mode, 'committed')

  await assert.rejects(
    wikiTool(hub, projA, 'write_wiki', {
      vault_id: vault.id,
      path: 'other-folder/forbidden.md',
      content: '# No\n',
      rationale: 'outside prefix',
    }),
    (e: any) => e instanceof Fault && e.status === 403,
  )

  // 5. Project isolation: projA cannot see projB room or history subjects; delete/move enforce writePrefixes & pinnedCommit
  await assert.rejects(
    wikiTool(hub, projA, 'read_wiki', { cite: `wiki:${vault.id}/projects/${projB}/secret.md` }),
    (e: any) => e instanceof Fault && e.status === 404,
  )
  const histA = await api(`wiki/history?${new URLSearchParams({ project: projA, vault_id: vault.id })}`)
  assert.ok(!histA.commits.some((c: any) => String(c.title).includes('FINANCE_SECRET_SUBJECT')))

  // Project-scoped delete & move respect writePrefixes
  assert.equal(
    (await req('wiki/page/delete', { project: projA, vault_id: vault.id, path: `projects/${projB}/secret.md` })).status,
    403,
  )
  assert.equal(
    (await req('wiki/page/move', {
      project: projA,
      vault_id: vault.id,
      from_path: 'ty-cluster/agent-note.md',
      to_path: 'other-folder/escaped.md',
    })).status,
    403,
  )
  const okProjMove = await api('wiki/page/move', {
    project: projA,
    vault_id: vault.id,
    from_path: 'ty-cluster/agent-note.md',
    to_path: 'ty-cluster/agent-note-v2.md',
  })
  assert.equal(okProjMove.mode, 'moved')

  // Pinned commit blocks project-scoped delete & move with 403 VAULT_PINNED_READONLY
  await api('wiki/grants', { vault_id: vault.id, project: projA, pinnedCommit: okProjMove.commit })
  const pinnedDel = await req('wiki/page/delete', {
    project: projA,
    vault_id: vault.id,
    path: 'ty-cluster/agent-note-v2.md',
  })
  assert.equal(pinnedDel.status, 403)
  assert.equal(pinnedDel.body.code, 'VAULT_PINNED_READONLY')

  const pinnedMove = await req('wiki/page/move', {
    project: projA,
    vault_id: vault.id,
    from_path: 'ty-cluster/agent-note-v2.md',
    to_path: 'ty-cluster/agent-note-v3.md',
  })
  assert.equal(pinnedMove.status, 403)
  assert.equal(pinnedMove.body.code, 'VAULT_PINNED_READONLY')

  // Unmount all projects via POST /api/wiki/projects with empty array works cleanly
  const unmounted = await api('wiki/projects', { vault_id: vault.id, projects: [] })
  assert.deepEqual(unmounted.projects, [])
})
