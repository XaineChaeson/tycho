import { strict as assert } from 'node:assert'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { Fault } from '../src/contracts/errors.ts'
import { adoptPendingSkill, bundle, listGrants, rollbackSkillGrant, selectSkills, update, type Source } from '../src/modules/skills/index.ts'
import { command } from '../src/modules/wiki/git.ts'
import { rollbackSkillOnNode, syncSkillsOnNode } from '../src/node/skills-sync.ts'
import { Store } from '../src/store/store.ts'

test('Skills M3: refresh preserves grants + pendingRevision, mirror/projection, personal preservation & rollback', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'tycho-skills-m3-'))
  const store = new Store(join(dir, 'host.db'))
  t.after(async () => { store.close(); await rm(dir, { recursive: true, force: true, maxRetries: 10 }) })

  const upstream = join(dir, 'upstream'), git = (...a: string[]) => command(upstream, a)
  const guideDir = join(upstream, 'skills', 'guide'), personalDir = join(upstream, 'skills', 'my-personal')
  await mkdir(guideDir, { recursive: true }); await mkdir(personalDir, { recursive: true })
  await git('init', '--template=', '-b', 'main')

  const v1Doc = '---\nname: Guide\ndescription: v1\n---\nHello V1\n'
  await writeFile(join(guideDir, 'SKILL.md'), v1Doc)
  await writeFile(join(guideDir, 'binary.dat'), Buffer.from([0, 255, 128, 1]))
  await writeFile(join(personalDir, 'SKILL.md'), '---\nname: Personal\ndescription: upstream\n---\nUPSTREAM\n')
  await git('add', '--', 'skills'); await git('commit', '-qm', 'v1')
  await writeFile(join(guideDir, 'untracked.txt'), 'secret draft')

  store.putMachine({ id: 'M1', name: 'Node 1' })
  const src1 = (await update(store, { action: 'register', name: 'team', remote: upstream, subpath: 'skills' })) as Source
  const guideV1 = src1.skills.find((s) => s.slug === 'guide')!
  const personalV1 = src1.skills.find((s) => s.slug === 'my-personal')!
  selectSkills(store, { source: src1.id, slug: 'guide', revision: guideV1.revision, machines: ['M1'] })
  selectSkills(store, { source: src1.id, slug: 'my-personal', revision: personalV1.revision, machines: ['M1'] })

  // 1. Refresh preserves grant & records pendingRevision + diff (NO silent wipe!)
  const v2Doc = '---\nname: Guide\ndescription: v2\n---\nHello V2\n'
  await writeFile(join(guideDir, 'SKILL.md'), v2Doc); await writeFile(join(guideDir, 'extra.md'), 'Extra\n')
  await git('add', '--', 'skills/guide/SKILL.md', 'skills/guide/extra.md'); await git('commit', '-qm', 'v2')
  const src2 = (await update(store, { id: src1.id, action: 'refresh', commit: src1.commit })) as Source
  const guideV2 = src2.skills.find((s) => s.slug === 'guide')!
  assert.notEqual(guideV2.revision, guideV1.revision)

  const guideGrant = listGrants(store, src1.id).find((g) => g.slug === 'guide')!
  assert.deepEqual(guideGrant.machines, ['M1'])
  assert.equal(guideGrant.revision, guideV1.revision)
  assert.equal(guideGrant.pendingRevision, guideV2.revision)
  assert.deepEqual(guideGrant.pendingDiff?.modified, ['SKILL.md'])
  assert.deepEqual(guideGrant.pendingDiff?.added, ['extra.md'])

  // 2. bundle(store, nodeUid) returns committed UTF-8 SkillBundleItem[] at approved v1
  const bundlesV1 = await bundle(store, 'M1')
  const bGuideV1 = bundlesV1.find((b) => b.slug === 'guide')!
  assert.equal(bGuideV1.revision, guideV1.revision)
  assert.equal(bGuideV1.files['SKILL.md'], v1Doc)
  assert.equal(bGuideV1.files['untracked.txt'], undefined)
  assert.equal(bGuideV1.files['binary.dat'], undefined)

  // 3. Mirror + projection + SAME-NAME PERSONAL INSTALL PRESERVATION
  const nodeData = join(dir, 'node-data'), targetDir = join(dir, 'home-skills')
  const localPersonalFile = join(targetDir, 'my-personal', 'SKILL.md')
  await mkdir(join(targetDir, 'my-personal'), { recursive: true })
  await writeFile(localPersonalFile, 'MY PERSONAL LOCAL INSTALL')

  const sync1 = syncSkillsOnNode(nodeData, bundlesV1, { targetDirs: [targetDir] })
  assert.deepEqual(sync1, { installed: ['guide'], updated: [], removed: [], preservedPersonal: ['my-personal'], unchanged: [] })
  assert.equal(await readFile(join(targetDir, 'guide', 'SKILL.md'), 'utf8'), v1Doc)
  assert.equal(await readFile(localPersonalFile, 'utf8'), 'MY PERSONAL LOCAL INSTALL')
  assert.ok(existsSync(join(nodeData, 'skills-mirror', 'guide', guideV1.revision, 'SKILL.md')))

  const syncSame = syncSkillsOnNode(nodeData, bundlesV1, { targetDirs: [targetDir] })
  assert.deepEqual(syncSame, { installed: [], updated: [], removed: [], preservedPersonal: ['my-personal'], unchanged: ['guide'] })

  // 4. Adopt v2 -> update projection while keeping v1 mirrored -> rollback restores v1
  const adopted = adoptPendingSkill(store, src1.id, 'guide')
  assert.equal(adopted.revision, guideV2.revision)
  assert.equal(adopted.pendingRevision, undefined)
  assert.equal(adopted.previousRevision, guideV1.revision)

  const sync2 = syncSkillsOnNode(nodeData, await bundle(store, 'M1'), { targetDirs: [targetDir] })
  assert.deepEqual(sync2.updated, ['guide'])
  assert.deepEqual(sync2.preservedPersonal, ['my-personal'])
  assert.equal(await readFile(join(targetDir, 'guide', 'SKILL.md'), 'utf8'), v2Doc)
  assert.equal(await readFile(localPersonalFile, 'utf8'), 'MY PERSONAL LOCAL INSTALL')

  assert.deepEqual(rollbackSkillOnNode(nodeData, 'guide', { targetDirs: [targetDir] }), { slug: 'guide', restoredRevision: guideV1.revision })
  assert.equal(await readFile(join(targetDir, 'guide', 'SKILL.md'), 'utf8'), v1Doc)
  assert.equal(existsSync(join(targetDir, 'guide', 'extra.md')), false)
  assert.throws(() => rollbackSkillOnNode(nodeData, 'guide', { targetDirs: [targetDir] }), (e: any) => e instanceof Fault && e.status === 409)
  assert.equal(rollbackSkillGrant(store, src1.id, 'guide').revision, guideV1.revision)

  // 5. Safe revoke removes ONLY Tycho-managed projection, leaving personal install untouched
  selectSkills(store, { source: src1.id, slug: 'guide', revision: guideV2.revision, machines: [] })
  selectSkills(store, { source: src1.id, slug: 'my-personal', revision: personalV1.revision, machines: [] })
  const syncRevoke = syncSkillsOnNode(nodeData, await bundle(store, 'M1'), { targetDirs: [targetDir] })
  assert.deepEqual(syncRevoke.removed, ['guide'])
  assert.equal(existsSync(join(targetDir, 'guide')), false)
  assert.equal(await readFile(localPersonalFile, 'utf8'), 'MY PERSONAL LOCAL INSTALL')

  // 6. homeProjection: 'none' mirrors without projecting into targetDirs
  const unusedTarget = join(dir, 'unused-target')
  const mirrorRes = syncSkillsOnNode(join(dir, 'mirror-only'), bundlesV1, { targetDirs: [unusedTarget], homeProjection: 'none' })
  assert.deepEqual(mirrorRes.installed.sort(), ['guide', 'my-personal'])
  assert.equal(existsSync(unusedTarget), false)
})
