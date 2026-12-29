import assert from 'node:assert/strict'
import { createHmac } from 'node:crypto'
import { mkdir, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { test } from 'node:test'
import type { Job, ToNode } from '../src/contracts/protocol.ts'
import { publicRoute as imPublicRoute, route as imRoute } from '../src/modules/im/index.ts'
import { route as skillsRoute, selectSkills, update as updateSkillSource, type Source as SkillSource } from '../src/modules/skills/index.ts'
import { command as gitCmd, historyWithFiles, location as wikiLocation } from '../src/modules/wiki/git.ts'
import { ensureDefaultVault, route as wikiRoute } from '../src/modules/wiki/index.ts'
import { startTestHost } from './rig.ts'

const setupHost = (t: test.TestContext, opts: { publicUrl?: string } = {}) =>
  startTestHost(t, {
    prefix: 'tycho-p14-wws-',
    publicUrl: opts.publicUrl,
    routes: [imRoute, skillsRoute, wikiRoute],
    publicRoute: imPublicRoute,
  })

function signTychoV1(secret: string, eventId: string, body: string, project = '') {
  const stamp = String(Math.floor(Date.now() / 1000))
  const sig = createHmac('sha256', secret).update(['v1', stamp, eventId, project, body].join('\n')).digest('hex')
  return {
    'content-type': 'application/json',
    'x-tycho-timestamp': stamp,
    'x-tycho-event-id': eventId,
    'x-tycho-project': project,
    'x-tycho-signature': sig,
  }
}

test('Webhooks: topicMode=new auto-creates dated/titled topics without warm-up, dedupes cleanly, and inherits project settings', async (t) => {
  const { data, hub, store, url, req } = await setupHost(t)
  const jobs: Job[] = []
  hub.connect(
    { id: 'n1', name: 'local', online: true, folders: [data], platform: 'test', drivers: [{ id: 'mock', label: 'mock' }] },
    { deliver: (p) => { if (p.type === 'job') jobs.push(p.job) }, close() {} },
  )
  const proj = hub.project({
    name: 'ZeroTopicProj',
    node: 'n1',
    driver: 'mock',
    cwd: data,
    settings: { mode: 'turbo', permissions: 'full', model: 'gpt-5', effort: 'high' },
  })
  assert.equal(store.listTopics(proj.id).length, 0)

  // 1. Create session webhook with topicMode='new' on a project with 0 topics
  const created = await req('im/source', {
    name: '监控告警',
    project: proj.id,
    topicMode: 'new',
    mode: 'session',
    instruction: '分析告警并给出排查步骤',
  })
  assert.equal(created.status, 200)
  assert.equal(created.body.topicMode, 'new')
  assert.equal(created.body.authMode, 'hmac')

  // 2. First inbound fire creates a clean dated/titled topic & wakes session (inherits project settings verbatim)
  const payload1 = JSON.stringify({ title: 'CPU告警', message: 'gpu-01 cpu=96%' })
  const r1 = await fetch(`${url}${created.body.path}`, {
    method: 'POST',
    headers: signTychoV1(created.body.secret, 'evt-new-1', payload1),
    body: payload1,
  })
  assert.equal(r1.status, 200)
  const j1 = (await r1.json()) as any
  assert.equal(j1.receipts[0].duplicate, false)
  const topic1Id = j1.receipts[0].topic_id as string
  assert.ok(topic1Id)
  assert.equal(store.listTopics(proj.id).length, 1)
  const topic1 = store.needTopic(topic1Id)
  assert.ok(topic1.name.includes('监控告警') && topic1.name.includes('CPU告警'))
  assert.equal(jobs.length, 1)
  assert.equal(jobs[0]!.topic.id, topic1Id)
  assert.equal(jobs[0]!.command.op, 'send')
  if (jobs[0]!.command.op === 'send') {
    assert.deepEqual(jobs[0]!.command.input.settings, { mode: 'turbo', permissions: 'full', model: 'gpt-5', effort: 'high' })
    assert.ok(jobs[0]!.command.input.text.includes('分析告警并给出排查步骤'))
    assert.ok(jobs[0]!.command.input.text.includes('gpu-01 cpu=96%'))
  }

  // 3. Duplicate delivery does NOT create an orphan topic or duplicate job
  const rDup = await fetch(`${url}${created.body.path}`, {
    method: 'POST',
    headers: signTychoV1(created.body.secret, 'evt-new-1', payload1),
    body: payload1,
  })
  assert.equal(rDup.status, 200)
  const jDup = (await rDup.json()) as any
  assert.equal(jDup.receipts[0].duplicate, true)
  assert.equal(jDup.receipts[0].topic_id, topic1Id)
  assert.equal(store.listTopics(proj.id).length, 1)
  assert.equal(jobs.length, 1)

  // 4. Second distinct event creates a second topic
  const payload2 = JSON.stringify({ message: 'disk full on node-2' })
  const r2 = await fetch(`${url}${created.body.path}`, {
    method: 'POST',
    headers: signTychoV1(created.body.secret, 'evt-new-2', payload2),
    body: payload2,
  })
  assert.equal(r2.status, 200)
  const topic2Id = ((await r2.json()) as any).receipts[0].topic_id as string
  assert.notEqual(topic2Id, topic1Id)
  assert.equal(store.listTopics(proj.id).length, 2)
  assert.equal(jobs.length, 2)

  // 5. mode='record' with topicMode='new' creates topic without waking agent
  const recSrc = (await req('im/source', { name: '审计留痕', project: proj.id, topicMode: 'new', mode: 'record' })).body
  const recBody = JSON.stringify({ title: '部署完成', version: '3.0.1' })
  const rRec = await fetch(`${url}${recSrc.path}`, {
    method: 'POST',
    headers: signTychoV1(recSrc.secret, 'evt-rec-1', recBody),
    body: recBody,
  })
  assert.equal(rRec.status, 200)
  const recTopicId = ((await rRec.json()) as any).receipts[0].topic_id as string
  assert.ok(recTopicId)
  assert.equal(store.listTopics(proj.id).length, 3)
  assert.equal(jobs.length, 2)
})

test('Webhooks: POST /api/im/source/update preserves endpoint ID & secret and enforces enabled toggle', async (t) => {
  const { data, hub, store, url, req } = await setupHost(t)
  const jobs: Job[] = []
  hub.connect(
    { id: 'n1', name: 'local', online: true, folders: [data], platform: 'test', drivers: [{ id: 'mock', label: 'mock' }] },
    { deliver: (p) => { if (p.type === 'job') jobs.push(p.job) }, close() {} },
  )
  const projA = hub.project({ name: 'ProjA', node: 'n1', driver: 'mock', cwd: data })
  const projB = hub.project({ name: 'ProjB', node: 'n1', driver: 'mock', cwd: data })
  const topicA = hub.topic({ project: projA.id, name: 'FixedA' })

  const created = (await req('im/source', { name: 'Initial', project: projA.id, topic: topicA.id, mode: 'record' })).body
  const fileBefore = store.needImSource<{ file: string }>(created.id).file

  // Update in-place: rename, switch to session + topicMode=new + ProjB + multi-project + leadRoutes
  const updated = await req('im/source/update', {
    id: created.id,
    name: 'RenamedHook',
    project: projB.id,
    topicMode: 'new',
    mode: 'session',
    instruction: 'Triage incident carefully',
    projects: [projB.id, projA.id],
    leadRoutes: { alpha: { project: projA.id, topic: topicA.id } },
    enabled: true,
  })
  assert.equal(updated.status, 200)
  assert.equal(updated.body.id, created.id)
  assert.equal(updated.body.path, created.path)
  assert.equal(updated.body.name, 'RenamedHook')
  assert.equal(updated.body.project, projB.id)
  assert.equal(updated.body.topicMode, 'new')
  assert.equal(updated.body.topic, '')
  assert.equal(updated.body.mode, 'session')
  assert.equal(updated.body.instruction, 'Triage incident carefully')
  assert.equal(updated.body.enabled, true)
  assert.equal(updated.body.needsSecret, false)
  assert.equal(store.needImSource<{ file: string }>(created.id).file, fileBefore)
  assert.ok(!JSON.stringify(updated.body).includes(created.secret))

  // Original secret STILL works seamlessly after update!
  const payload = JSON.stringify({ message: 'after-update' })
  const fired = await fetch(`${url}${created.path}`, {
    method: 'POST',
    headers: signTychoV1(created.secret, 'evt-upd-1', payload),
    body: payload,
  })
  assert.equal(fired.status, 200)
  assert.equal(jobs.length, 1)
  assert.equal(jobs[0]!.topic.project, projB.id)

  // Disable source in-place -> 403 SOURCE_DISABLED
  const disabled = await req('im/source/update', { id: created.id, enabled: false })
  assert.equal(disabled.status, 200)
  assert.equal(disabled.body.enabled, false)
  const blocked = await fetch(`${url}${created.path}`, {
    method: 'POST',
    headers: signTychoV1(created.secret, 'evt-upd-2', payload),
    body: payload,
  })
  assert.equal(blocked.status, 403)
  assert.equal(((await blocked.json()) as any).code, 'SOURCE_DISABLED')

  // Re-enable -> original secret works again
  await req('im/source/update', { id: created.id, enabled: true })
  const resumed = await fetch(`${url}${created.path}`, {
    method: 'POST',
    headers: signTychoV1(created.secret, 'evt-upd-3', payload),
    body: payload,
  })
  assert.equal(resumed.status, 200)
  assert.equal(jobs.length, 2)
})

test('Webhooks: opt-in authMode=bearer with constant-time auth, 24h grace rotation, fail-closed HMAC, and scrubbed 401/403 telemetry', async (t) => {
  const { data, hub, store, url, req } = await setupHost(t, { publicUrl: 'https://tycho.example.com/' })
  const jobs: Job[] = []
  hub.connect(
    { id: 'n1', name: 'local', online: true, folders: [data], platform: 'test', drivers: [{ id: 'mock', label: 'mock' }] },
    { deliver: (p) => { if (p.type === 'job') jobs.push(p.job) }, close() {} },
  )
  const proj = hub.project({ name: 'Alerts', node: 'n1', driver: 'mock', cwd: data })
  const otherProj = hub.project({ name: 'Forbidden', node: 'n1', driver: 'mock', cwd: data })
  const topic = hub.topic({ project: proj.id, name: 'Main' })

  // 1. Default HMAC-only source MUST fail-closed (401) when called with Authorization: Bearer <REAL_SECRET>
  const hmacSrc = (await req('im/source', { name: 'HmacOnly', project: proj.id, topic: topic.id, mode: 'record' })).body
  assert.equal(hmacSrc.authMode, 'hmac')
  const bearerOnHmac = await fetch(`${url}${hmacSrc.path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${hmacSrc.secret}` },
    body: JSON.stringify({ message: 'try bearer on hmac' }),
  })
  assert.equal(bearerOnHmac.status, 401)
  assert.equal(((await bearerOnHmac.json()) as any).code, 'BEARER_NOT_ALLOWED')

  // 2. Opt-in Bearer source: 1-line curl style works, invalid/missing rejected, 24h grace rotation works!
  const bearerSrc = (await req('im/source', {
    name: 'UptimeKuma',
    project: proj.id,
    topicMode: 'new',
    mode: 'session',
    authMode: 'bearer',
    instruction: 'Handle alert',
    reply: true,
  })).body
  assert.equal(bearerSrc.authMode, 'bearer')

  // Missing / wrong Bearer -> 401
  assert.equal((await fetch(`${url}${bearerSrc.path}`, { method: 'POST', body: JSON.stringify({ a: 1 }) })).status, 401)
  assert.equal((await fetch(`${url}${bearerSrc.path}`, {
    method: 'POST',
    headers: { authorization: 'Bearer wrong-token-value' },
    body: JSON.stringify({ a: 1 }),
  })).status, 401)

  // Valid Bearer without x-tycho-event-id triggers cleanly every time
  const b1 = await fetch(`${url}${bearerSrc.path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${bearerSrc.secret}` },
    body: JSON.stringify({ message: 'service down', secret: 'my-body-secret-123' }),
  })
  assert.equal(b1.status, 200)
  const b1Json = (await b1.json()) as any
  assert.equal(b1Json.receipts[0].duplicate, false)

  // Valid Bearer WITH explicit x-tycho-event-id enforces idempotency
  const bIdem1 = await fetch(`${url}${bearerSrc.path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${bearerSrc.secret}`, 'x-tycho-event-id': 'kuma-1' },
    body: JSON.stringify({ status: 'down' }),
  })
  assert.equal(((await bIdem1.json()) as any).receipts[0].duplicate, false)
  const bIdem2 = await fetch(`${url}${bearerSrc.path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${bearerSrc.secret}`, 'x-tycho-event-id': 'kuma-1' },
    body: JSON.stringify({ status: 'down' }),
  })
  assert.equal(((await bIdem2.json()) as any).receipts[0].duplicate, true)

  // Rotate secret with 24h grace: BOTH retiring and active secrets pass; expired retiring secret fails (401)
  const rotated = (await req('im/rotate-source', { id: bearerSrc.id, graceMs: 60_000 })).body
  assert.equal((await fetch(`${url}${bearerSrc.path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${bearerSrc.secret}` },
    body: JSON.stringify({ message: 'retiring-ok' }),
  })).status, 200)
  const bNew = await fetch(`${url}${bearerSrc.path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${rotated.secret}` },
    body: JSON.stringify({ message: 'active-ok' }),
  })
  assert.equal(bNew.status, 200)
  const activeFireId = ((await bNew.json()) as any).receipts[0].fire_id as string

  // GET /inbound/:id/result/:fireId also works with Bearer auth
  const resRead = await fetch(`${url}${bearerSrc.path}/result/${activeFireId}`, {
    headers: { authorization: `Bearer ${rotated.secret}` },
  })
  assert.equal(resRead.status, 200)
  assert.equal(((await resRead.json()) as any).status, 'pending')

  // Expire grace window -> old secret rejected with 401
  const meta = store.getMeta<any>('im-source-meta', bearerSrc.id)!
  store.putMeta('im-source-meta', bearerSrc.id, { ...meta, retiring: { ...meta.retiring, retiresAt: Date.now() - 1000 } }, proj.id)
  assert.equal((await fetch(`${url}${bearerSrc.path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${bearerSrc.secret}` },
    body: JSON.stringify({ message: 'retiring-expired' }),
  })).status, 401)

  // 403 unauthorized project header logged with scrubbed preview
  const forbidden = await fetch(`${url}${bearerSrc.path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${rotated.secret}`, 'x-tycho-project': otherProj.id },
    body: JSON.stringify({ message: `probe leak ${rotated.secret}` }),
  })
  assert.equal(forbidden.status, 403)

  // Verify richer /api/im/status telemetry & strict secret scrubbing
  const statusRes = (await req('im/status?limit=50')).body
  assert.equal(statusRes.publicUrl, 'https://tycho.example.com')
  const statusStr = JSON.stringify(statusRes)
  assert.ok(!statusStr.includes(hmacSrc.secret), 'HMAC secret must never appear in status')
  assert.ok(!statusStr.includes(bearerSrc.secret), 'Old Bearer secret must never appear in status')
  assert.ok(!statusStr.includes(rotated.secret), 'New Bearer secret must never appear in status')
  assert.ok(!statusStr.includes('wrong-token-value'), 'Caller bad Bearer token must never appear in status')
  assert.ok(!statusStr.includes('my-body-secret-123'), 'Body secret field must be scrubbed')

  const srcEntry = statusRes.sources.find((s: any) => s.id === bearerSrc.id)
  assert.equal(srcEntry.authMode, 'bearer')
  assert.equal(srcEntry.topicMode, 'new')
  assert.equal(srcEntry.instruction, 'Handle alert')
  assert.equal(srcEntry.needsSecret, false)
  assert.equal(srcEntry.enabled, true)

  const deliveries = statusRes.deliveries as any[]
  assert.ok(deliveries.some((d) => d.sourceId === hmacSrc.id && d.status === 'rejected_401' && d.httpStatus === 401 && d.error))
  assert.ok(deliveries.some((d) => d.sourceId === bearerSrc.id && d.status === 'rejected_403' && d.httpStatus === 403 && d.error))
  assert.ok(deliveries.some((d) => d.fireId === activeFireId && d.sourceId === bearerSrc.id && d.projectId === proj.id && d.topicId && d.preview === 'active-ok'))
  // Unauthenticated 401/403 rejections must stay in bounded memory, never writing host.db
  assert.equal(store.getMeta('im-inbound-log', 'rejections'), undefined)
  // Disabled source 403 must never record unauthenticated body text
  await req('im/source/update', { id: bearerSrc.id, enabled: false })
  const disRes = await fetch(`${url}${bearerSrc.path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ message: 'unauth-disabled-body-sentinel' }),
  })
  assert.equal(disRes.status, 403)
  const statusAfterDis = (await req('im/status?limit=50')).body
  assert.equal(JSON.stringify(statusAfterDis).includes('unauth-disabled-body-sentinel'), false)
  assert.equal(store.getMeta('im-inbound-log', 'rejections'), undefined)
})

test('Webhooks: 1-click server-signed self-test (POST /api/im/source/test) across dryRun, HMAC, Bearer, and GitHub', async (t) => {
  const { data, hub, store, url, req } = await setupHost(t)
  const jobs: Job[] = []
  hub.connect(
    { id: 'n1', name: 'local', online: true, folders: [data], platform: 'test', drivers: [{ id: 'mock', label: 'mock' }] },
    { deliver: (p) => { if (p.type === 'job') jobs.push(p.job) }, close() {} },
  )
  const proj = hub.project({ name: 'SelfTest', node: 'n1', driver: 'mock', cwd: data })

  const hmacSession = (await req('im/source', {
    name: 'HmacTest', project: proj.id, topicMode: 'new', mode: 'session', instruction: 'Reply OK',
  })).body
  const bearerRec = (await req('im/source', {
    name: 'BearerTest', project: proj.id, topicMode: 'new', mode: 'record', authMode: 'bearer',
  })).body
  const ghRec = (await req('im/source', {
    name: 'GhTest', kind: 'github', repo: 'acme/rocket', project: proj.id, topicMode: 'new', mode: 'record',
  })).body

  // Unauthenticated call must fail 401
  const unauth = await fetch(`${url}/api/im/source/test`, {
    method: 'POST',
    headers: { 'X-Tycho': '1', 'Content-Type': 'application/json' },
    body: JSON.stringify({ id: hmacSession.id }),
  })
  assert.equal(unauth.status, 401)

  // Dry run validates without creating topics or sending jobs
  const dry = await req('im/source/test', { id: hmacSession.id, dryRun: true })
  assert.equal(dry.status, 200)
  assert.equal(dry.body.ok, true)
  assert.equal(dry.body.dryRun, true)
  assert.equal(dry.body.status, 'dry_run')
  assert.equal(dry.body.projectId, proj.id)
  assert.equal(store.listTopics(proj.id).length, 0)
  assert.equal(jobs.length, 0)

  // Live self-test with custom message creates topic & wakes agent, returning topicId + fireId
  const live = await req('im/source/test', { id: hmacSession.id, message: 'Custom self-test ping' })
  assert.equal(live.status, 200)
  assert.equal(live.body.ok, true)
  assert.ok(live.body.fireId)
  assert.equal(live.body.projectId, proj.id)
  assert.ok(live.body.topicId)
  assert.ok(live.body.detail)
  assert.ok(!JSON.stringify(live.body).includes(hmacSession.secret))
  assert.equal(store.listTopics(proj.id).length, 1)
  assert.equal(jobs.length, 1)
  assert.equal(jobs[0]!.topic.id, live.body.topicId)
  if (jobs[0]!.command.op === 'send') {
    assert.ok(jobs[0]!.command.input.text.includes('Custom self-test ping'))
  }

  // Bearer & GitHub self-tests both succeed end-to-end
  const bearerTest = await req('im/source/test', { id: bearerRec.id, message: 'bearer ping' })
  assert.equal(bearerTest.status, 200)
  assert.equal(bearerTest.body.ok, true)
  assert.ok(bearerTest.body.topicId)

  const ghTest = await req('im/source/test', { id: ghRec.id })
  assert.equal(ghTest.status, 200)
  assert.equal(ghTest.body.ok, true)
  assert.ok(ghTest.body.topicId)
})

test('Skills metadata: GET /api/skills/detail & GET /api/skills/diff + strict path-traversal rejection', async (t) => {
  const { data, store, req } = await setupHost(t)
  const upstream = join(data, 'skill-upstream')
  const git = (...args: string[]) => gitCmd(upstream, args)
  const guideDir = join(upstream, 'skills', 'guide')
  const hugeDir = join(upstream, 'skills', 'huge')
  await mkdir(join(guideDir, 'references'), { recursive: true })
  await mkdir(hugeDir, { recursive: true })
  await git('init', '--template=', '-b', 'main')

  const v1Doc = '---\nname: Guide Skill\ndescription: Helps debug systems\nlicense: MIT\n---\n# Guide V1\n\nRun checks.\n'
  await writeFile(join(guideDir, 'SKILL.md'), v1Doc)
  await writeFile(join(guideDir, 'references', 'old.md'), 'old ref\n')
  await writeFile(join(guideDir, 'binary.dat'), Buffer.from([0, 1, 255, 2]))
  await writeFile(join(hugeDir, 'SKILL.md'), `---\nname: Huge\ndescription: big\n---\n${'A'.repeat(270 * 1024)}`)
  await git('add', '--', 'skills')
  await git('commit', '-qm', 'v1')

  store.putMachine({ id: 'M1', name: 'Node 1' })
  const src1 = (await updateSkillSource(store, { action: 'register', name: 'team', remote: upstream, subpath: 'skills' })) as SkillSource
  const guideV1 = src1.skills.find((s) => s.slug === 'guide')!
  selectSkills(store, { source: src1.id, slug: 'guide', revision: guideV1.revision, machines: ['M1'] })

  // 1. GET /api/skills/detail (both `skill=` and `slug=` params work!)
  const detailRes = await req(`skills/detail?${new URLSearchParams({ source: src1.id, skill: 'guide' })}`)
  assert.equal(detailRes.status, 200)
  assert.equal(detailRes.body.frontmatter.name, 'Guide Skill')
  assert.equal(detailRes.body.frontmatter.description, 'Helps debug systems')
  assert.equal(detailRes.body.frontmatter.license, 'MIT')
  assert.equal(detailRes.body.content, v1Doc)
  assert.equal(detailRes.body.body, '# Guide V1\n\nRun checks.\n')
  assert.deepEqual(
    detailRes.body.files.map((f: any) => f.path),
    ['SKILL.md', 'binary.dat', 'references/old.md'],
  )

  const slugAlias = await req(`skills/detail?${new URLSearchParams({ source: src1.id, slug: 'guide' })}`)
  assert.equal(slugAlias.status, 200)
  assert.equal(slugAlias.body.slug, 'guide')

  // Bounded <= 256 KB
  const hugeDetail = await req(`skills/detail?${new URLSearchParams({ source: src1.id, skill: 'huge' })}`)
  assert.equal(hugeDetail.status, 200)
  assert.equal(hugeDetail.body.truncated, true)
  assert.ok(Buffer.byteLength(hugeDetail.body.content, 'utf8') <= 256 * 1024)

  // 2. Upstream update + refresh -> GET /api/skills/diff returns exact baseCommit, headCommit & per-file before/after
  const v2Doc = '---\nname: Guide Skill\ndescription: Helps debug v2\nlicense: MIT\n---\n# Guide V2\n\nNew instructions.\n'
  await writeFile(join(guideDir, 'SKILL.md'), v2Doc)
  await writeFile(join(guideDir, 'extra.md'), 'Extra guide\n')
  await rm(join(guideDir, 'references', 'old.md'))
  await writeFile(join(guideDir, 'binary.dat'), Buffer.from([0, 9, 255, 8]))
  await git('add', '-A', '--', 'skills')
  await git('commit', '-qm', 'v2')
  const src2 = (await updateSkillSource(store, { id: src1.id, action: 'refresh', commit: src1.commit })) as SkillSource

  const diffRes = await req(`skills/diff?${new URLSearchParams({ source: src1.id, skill: 'guide' })}`)
  assert.equal(diffRes.status, 200)
  assert.equal(diffRes.body.baseCommit, src1.commit)
  assert.equal(diffRes.body.headCommit, src2.commit)
  const byPath = new Map<string, any>(diffRes.body.files.map((f: any) => [f.path, f]))
  assert.equal(byPath.get('SKILL.md')?.status, 'modified')
  assert.equal(byPath.get('SKILL.md')?.before, v1Doc)
  assert.equal(byPath.get('SKILL.md')?.after, v2Doc)
  assert.equal(byPath.get('extra.md')?.status, 'added')
  assert.equal(byPath.get('extra.md')?.before, '')
  assert.equal(byPath.get('extra.md')?.after, 'Extra guide\n')
  assert.equal(byPath.get('references/old.md')?.status, 'removed')
  assert.equal(byPath.get('references/old.md')?.before, 'old ref\n')
  assert.equal(byPath.get('references/old.md')?.after, '')
  assert.equal(byPath.get('binary.dat')?.binary, true)
  assert.equal(byPath.get('binary.dat')?.before, '')
  assert.equal(byPath.get('binary.dat')?.after, '')

  // 3. Path-traversal rejection on both endpoints
  for (const endpoint of ['skills/detail', 'skills/diff']) {
    for (const [source, skill] of [
      ['../etc', 'guide'],
      ['a/b', 'guide'],
      [src1.id, '../escape'],
      [src1.id, 'a/b'],
      [src1.id, 'a\\b'],
      [src1.id, '.git'],
      [src1.id, '..'],
    ]) {
      const bad = await req(`${endpoint}?${new URLSearchParams({ source, skill })}`)
      assert.equal(bad.status, 400, `${endpoint} must reject source=${source} skill=${skill}`)
    }
  }
})

test('Wiki summary().links, Wiki history parent SHA, and /api/driver/commands route wiring', async (t) => {
  const { data, hub, req } = await setupHost(t)
  const proj = hub.project({ name: 'Knowledge' })
  const vault = await ensureDefaultVault(hub, proj.id)

  const pIndex = (await req('wiki/page', {
    project: proj.id,
    vault_id: vault.id,
    path: 'index.md',
    content: '# Index\n\nSee [[docs/arch]] and [[docs/runbook|Runbook]].\n',
    rationale: 'seed index',
  })).body
  const pArch1 = (await req('wiki/page', {
    project: proj.id,
    vault_id: vault.id,
    path: 'docs/arch.md',
    content: '# Arch v1\n\nBack to [[index]].\n',
    rationale: 'seed arch v1',
  })).body
  const pArch2 = (await req('wiki/page', {
    project: proj.id,
    vault_id: vault.id,
    path: 'docs/arch.md',
    content: '# Arch v2\n\nBack to [[index]] and [[docs/runbook]].\n',
    rationale: 'update arch v2',
    base_blob: pArch1.blob,
  })).body

  // 1. GET /api/wiki/pages includes links[] in summary()
  const listed = await req(`wiki/pages?${new URLSearchParams({ project: proj.id, vault_id: vault.id })}`)
  assert.equal(listed.status, 200)
  const indexSummary = listed.body.pages.find((p: any) => p.path === 'index.md')
  const archSummary = listed.body.pages.find((p: any) => p.path === 'docs/arch.md')
  assert.deepEqual(indexSummary.links, ['docs/arch', 'docs/runbook'])
  assert.deepEqual(archSummary.links, ['index', 'docs/runbook'])

  // 2. GET /api/wiki/history & historyWithFiles() include first parent SHA (omitted on root commit)
  const hist = await req(`wiki/history?${new URLSearchParams({ project: proj.id, vault_id: vault.id, path: 'docs/arch.md' })}`)
  assert.equal(hist.status, 200)
  assert.equal(hist.body.commits.length, 2)
  assert.equal(hist.body.commits[0].commit, pArch2.commit)
  assert.equal(hist.body.commits[0].parent, pArch1.commit)
  assert.equal(hist.body.commits[1].commit, pArch1.commit)
  assert.equal(hist.body.commits[1].parent, pIndex.commit)

  const allEntries = await historyWithFiles(wikiLocation(hub, vault.id))
  const rootCommit = allEntries.at(-1)!
  assert.equal(rootCommit.parent, undefined)

  // 3. GET & POST /api/driver/commands wired cleanly to Hub.driverCommands
  const probedCommands = [
    { id: 'compact', name: 'compact', trigger: '/', kind: 'command', description: 'Compact session context' },
    { id: 'skill:guide', name: 'guide', trigger: '$', kind: 'skill', description: 'Run guide' },
  ]
  const link = {
    deliver: (p: ToNode) => {
      if (p.type === 'inspect' && p.op === 'probe_commands') {
        hub.probe.get(p.id)?.resolve(probedCommands)
      }
    },
    close() {},
  }
  hub.connect(
    { id: 'n1', name: 'local', online: true, folders: [data], platform: 'test', drivers: [{ id: 'codex', label: 'Codex' }] },
    link,
  )

  const postCmds = await req('driver/commands', { node: 'n1', driver: 'codex', cwd: data, forceReload: true })
  assert.equal(postCmds.status, 200)
  assert.equal(postCmds.body.cached, false)
  assert.deepEqual(postCmds.body.commands, probedCommands)

  hub.disconnect('n1', link)
  const getCmds = await req(`driver/commands?${new URLSearchParams({ node: 'n1', driver: 'codex', cwd: data })}`)
  assert.equal(getCmds.status, 200)
  assert.equal(getCmds.body.cached, true)
  assert.deepEqual(getCmds.body.commands, probedCommands)
})
