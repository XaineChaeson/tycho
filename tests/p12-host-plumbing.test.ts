import assert from 'node:assert/strict'
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { request as httpRequest } from 'node:http'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { verifyReleaseManifest } from '../src/cli/service.ts'
import type { Control } from '../src/contracts/api.ts'
import { Fault } from '../src/contracts/errors.ts'
import type { Command } from '../src/contracts/protocol.ts'
import { DriverUpdateManager } from '../src/host/driver-updates.ts'
import { type Connection, mergeDriverControlCatalogs } from '../src/host/hub.ts'
import { Host, readPagedEntries } from '../src/host/server.ts'
import { ACTION_CARD_KINDS, ACTION_CARD_SPECS, cancelActionCard, createActionCard, listActionCards } from '../src/modules/action-cards.ts'
import { Handoff, route as handoffRoute, type CheckpointMetadata, type PrepareResult } from '../src/modules/handoff.ts'
import { AgentNode, type Installed } from '../src/node/node.ts'
import { rig, until } from './rig.ts'

const sha256 = (data: string | Buffer) => createHash('sha256').update(data).digest('hex')
const login = async (base: string, secret: string) => {
  const res = await fetch(`${base}/api/login`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-tycho': '1' }, body: JSON.stringify({ secret }) })
  await res.text(); assert.equal(res.status, 200); return res.headers.get('set-cookie')!.split(';')[0]!
}
const reqJson = async (method: 'GET' | 'POST', url: string, cookie: string, body?: unknown) => {
  const headers: Record<string, string> = method === 'GET' ? { cookie } : { cookie, 'content-type': 'application/json', 'x-tycho': '1' }
  const res = await fetch(url, { method, headers, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) })
  return { status: res.status, data: await res.json().catch(() => null) }
}
const rawGet = (base: string, rawPath: string, cookie?: string) => new Promise<{ status: number; headers: Record<string, string | string[] | undefined>; body: string }>((resolve, reject) => {
  const u = new URL(base)
  const req = httpRequest({ hostname: u.hostname, port: Number(u.port), method: 'GET', path: rawPath, agent: false, headers: { connection: 'close', ...(cookie ? { cookie } : {}) } }, (res) => {
    const chunks: Buffer[] = []
    res.on('data', (c) => chunks.push(c)); res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks).toString('utf8') }))
  })
  req.on('error', reject); req.end()
})
const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-c', 'user.name=test', '-c', 'user.email=t@localhost', '-c', 'core.hooksPath=/dev/null', ...args], { cwd, windowsHide: true, env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' } }).toString().trim()

test('P12 Host: State.activity, 3-state settings, offline Turbo block, idempotent clientCreateId & catalog replacement', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'tycho-p12-hub-')), workDir = join(dir, 'ws'), secret = randomBytes(24).toString('hex')
  await mkdir(workDir, { recursive: true })
  const host = new Host({ data: join(dir, 'host'), secret, nodes: {} }), base = await host.listen()
  t.after(async () => { await host.close(); await rm(dir, { recursive: true, force: true, maxRetries: 6 }) })

  const delivered: Command[] = []
  const link: Connection = {
    deliver(packet) {
      if (packet.type === 'job') delivered.push(packet.job.command)
      if (packet.type === 'inspect' && packet.op === 'probe_controls') {
        host.hub.probe.get(packet.id)?.resolve([
          { id: 'model', label: '模型', category: 'model', source: 'catalog', options: [{ id: 'model-v2', label: 'Model V2', meta: { efforts: [] } }] },
          { id: 'mode', label: '权限', category: 'mode', source: 'catalog', options: [{ id: 'default', label: '默认' }] },
        ] satisfies Control[])
      }
    },
    close: () => {},
  }
  host.hub.connect({ id: 'n1', name: 'Box1', online: true, platform: 'win32', folders: [workDir], drivers: [{ id: 'agy', adapter: 'agy', label: 'AGY', available: true, controls: [{ id: 'mode', label: '权限', category: 'mode', source: 'cli', options: [{ id: 'default', label: '默认' }] }] }] }, link)
  const cookie = await login(base, secret)
  const p1 = host.hub.project({ name: 'P1', node: 'n1', driver: 'agy', cwd: workDir }), p2 = host.hub.project({ name: 'P2', node: 'n1', driver: 'agy', cwd: workDir })

  // 1. Idempotent POST /api/topic via clientCreateId
  const payload = { project: p1.id, node: 'n1', driver: 'agy', cwd: workDir, clientCreateId: 'create-key-1', settings: { effort: '', model: 'm-init' } }
  const c1 = await reqJson('POST', `${base}/api/topic`, cookie, payload), c2 = await reqJson('POST', `${base}/api/topic`, cookie, payload)
  assert.equal(c1.status, 200); assert.equal(c1.data.settings.effort, ''); assert.equal(c2.data.id, c1.data.id); assert.equal(host.store.listTopics(p1.id).length, 1)
  const cConflict = await reqJson('POST', `${base}/api/topic`, cookie, { ...payload, name: 'Different' })
  assert.equal(cConflict.status, 409); assert.equal(cConflict.data.code, 'IDEMPOTENCY_CONFLICT')

  // 2. 3-state settings serialization
  const t1Id: string = c1.data.id, t2 = host.hub.topic({ project: p2.id, name: 'T2' })
  assert.deepEqual(host.hub.topic({ id: t1Id, settings: { effort: '', model: undefined as any, mode: 'plan' } }).settings, { effort: '', mode: 'plan' })
  assert.equal((await reqJson('POST', `${base}/api/send`, cookie, { topic: t1Id, id: 'msg-1', text: 'reset', settings: { effort: '' } })).status, 200)
  const sent1 = delivered.find((c) => c.op === 'send' && c.input.id === 'msg-1')
  assert.deepEqual(sent1?.op === 'send' ? sent1.input.settings : null, { effort: '' })
  assert.equal((await reqJson('POST', `${base}/api/send`, cookie, { topic: t1Id, id: 'msg-2', text: 'timer', settings: {} })).status, 200)
  const sent2 = delivered.find((c) => c.op === 'send' && c.input.id === 'msg-2')
  assert.deepEqual(sent2?.op === 'send' ? sent2.input.settings : null, { effort: '' })

  // 3. Authoritative State.activity
  host.store.putPendingRequest({ topic: t1Id, request: 'req-a', choices: ['allow'] })
  host.store.putPendingRequest({ topic: t2.id, request: 'req-b', choices: ['deny'] })
  const st1 = await reqJson('GET', `${base}/api/state`, cookie)
  assert.deepEqual(st1.data.activity.inflightTopicIds, [t1Id])
  assert.deepEqual(st1.data.activity.pendingNativeRequests, [{ id: 'req-a', topic: t1Id, project: p1.id }, { id: 'req-b', topic: t2.id, project: p2.id }])
  host.hub.receive('n1', { id: randomUUID(), topic: t1Id, event: { type: 'resolved', request: 'req-a' } })
  host.hub.receive('n1', { id: randomUUID(), topic: t1Id, event: { type: 'end', id: 'msg-1', state: 'completed' } })
  host.hub.receive('n1', { id: randomUUID(), topic: t1Id, event: { type: 'end', id: 'msg-2', state: 'completed' } })
  const st2 = await reqJson('GET', `${base}/api/state`, cookie)
  assert.deepEqual(st2.data.activity.inflightTopicIds, []); assert.deepEqual(st2.data.activity.pendingNativeRequests, [{ id: 'req-b', topic: t2.id, project: p2.id }])

  // 4. Authoritative catalog replacement
  host.hub.receive('n1', { id: randomUUID(), topic: t1Id, event: { type: 'controls', controls: [{ id: 'model', label: '模型', category: 'model', current: 'v1', options: [{ id: 'v1', label: 'V1' }, { id: 'old', label: 'Old' }] }, { id: 'effort', label: '推理', category: 'effort', options: [{ id: 'low', label: 'Low' }, { id: 'high', label: 'High' }] }, { id: 'legacy_only', label: 'Legacy', options: [{ id: 'x', label: 'X' }] }] } })
  assert.deepEqual((await reqJson('GET', `${base}/api/state`, cookie)).data.nodes[0].drivers[0].controls.map((c: Control) => c.id).sort(), ['effort', 'mode', 'model'])
  const fresh = await reqJson('POST', `${base}/api/driver/controls`, cookie, { node: 'n1', driver: 'agy', cwd: workDir })
  assert.deepEqual(fresh.data.controls.map((c: Control) => c.id).sort(), ['mode', 'model'])
  assert.deepEqual(fresh.data.controls.find((c: Control) => c.id === 'model').options, [{ id: 'model-v2', label: 'Model V2', meta: { efforts: [] } }])
  assert.equal(host.store.getMeta('driver-controls', 'n1:agy'), undefined)
  const merged = mergeDriverControlCatalogs(
    [{ id: 'model', label: '模型', category: 'model', source: 'catalog', options: [{ id: 'm2', label: 'M2', meta: { efforts: [] } }] }],
    [{ id: 'model', label: '模型', category: 'model', source: 'session', options: [{ id: 'm1', label: 'M1' }, { id: 'm2', label: 'M2' }] }, { id: 'effort', label: '推理', category: 'effort', source: 'session', options: [{ id: 'high', label: 'High' }] }],
  )
  assert.equal(merged?.length, 1); assert.deepEqual(merged?.[0]?.options, [{ id: 'm2', label: 'M2', meta: { efforts: [] } }])

  // 5. Offline Turbo outbox block
  host.hub.disconnect('n1', link)
  const outboxBefore = host.store.countOutbox()
  for (const body of [{ topic: t1Id, id: 'turbo-off-1', text: 'go', settings: { mode: 'turbo', confirmTurbo: 'true' } }, { topic: t1Id, id: 'turbo-off-2', text: 'go', settings: { mode: 'turbo' } }, { topic: t1Id, id: 'turbo-off-3', text: 'go', confirmTurbo: true, settings: { mode: 'default' } }]) {
    const blocked = await reqJson('POST', `${base}/api/send`, cookie, body)
    assert.equal(blocked.status, 409); assert.equal(blocked.data.code, 'TURBO_OFFLINE_BLOCKED'); assert.equal(host.store.getReceipt(body.id), undefined)
  }
  assert.equal(host.store.countOutbox(), outboxBefore)
  host.hub.connect({ id: 'n1', name: 'Box1', online: true, platform: 'win32', folders: [workDir], drivers: [{ id: 'agy', label: 'AGY' }] }, link)
  assert.equal((await reqJson('POST', `${base}/api/send`, cookie, { topic: t1Id, id: 'turbo-on-1', text: 'go', settings: { mode: 'turbo' }, confirmTurbo: true })).status, 200)
  const turboCmd = delivered.find((c) => c.op === 'send' && c.input.id === 'turbo-on-1')
  assert.equal(turboCmd?.op === 'send' ? turboCmd.input.settings?.mode : null, 'turbo'); assert.equal(turboCmd?.op === 'send' ? turboCmd.input.settings?.confirmTurbo : null, 'true')
  assert.equal(host.store.needTopic(t1Id).settings.mode, 'plan'); assert.equal(host.store.needTopic(t1Id).settings.confirmTurbo, undefined)
})

test('P12 Host: true forward readPagedEntries catch-up across >2,000 events without skipping', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'tycho-p12-catchup-')), workDir = join(dir, 'ws'), secret = randomBytes(24).toString('hex')
  await mkdir(workDir, { recursive: true })
  const host = new Host({ data: join(dir, 'host'), secret, nodes: {} }), base = await host.listen()
  t.after(async () => { await host.close(); await rm(dir, { recursive: true, force: true, maxRetries: 6 }) })
  host.store.putMachine({ id: 'n1', name: 'N1', online: false, platform: 'linux', folders: [workDir], drivers: [{ id: 'codex', label: 'Codex' }] })
  const topic = host.hub.topic({ project: host.hub.project({ name: 'StreamProj', node: 'n1', driver: 'codex', cwd: workDir }).id, name: 'LongTopic' })
  const seqs: number[] = []
  host.store.write(() => { for (let i = 1; i <= 2_150; i++) seqs.push(host.store.insertEntryEvent(topic.id, { type: 'delta', text: `ev-${i}` }, 1_700_000_000_000 + i, `src:${i}`)!) })
  const cookie = await login(base, secret), collected: number[] = []
  for (let cursor = seqs[49]!;;) {
    const res = await reqJson('GET', `${base}/api/entries?topic=${encodeURIComponent(topic.id)}&after=${cursor}&limit=500`, cookie)
    assert.equal(res.status, 200); if (!res.data.length) break
    for (const item of res.data) collected.push(item.seq); cursor = res.data.at(-1).seq
  }
  assert.deepEqual(collected, seqs.slice(50))
  const latest = readPagedEntries(host.store, topic.id, 0, undefined, 20)
  assert.deepEqual(latest.map((e) => e.seq), seqs.slice(-20))
  assert.deepEqual(readPagedEntries(host.store, topic.id, 0, latest[0]!.seq, 20).map((e) => e.seq), seqs.slice(-40, -20))
})

test('P12 Host & Service: strict asset-manifest.json allowlist serving + release verification', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'tycho-p12-assets-')), assetsDir = join(dir, 'dist'), secret = randomBytes(24).toString('hex')
  await mkdir(join(assetsDir, 'assets'), { recursive: true })
  await writeFile(join(assetsDir, 'index.html'), '<!doctype html><title>Tycho</title>')
  await writeFile(join(assetsDir, 'sw.js'), 'self.addEventListener("fetch",()=>{})')
  await writeFile(join(assetsDir, 'assets', 'app-abc123.js'), 'export const ok = 1;\n')
  await writeFile(join(assetsDir, 'assets', 'app-abc123.js.map'), '{"version":3}')
  await writeFile(join(assetsDir, 'assets', 'unlisted.js'), 'console.log("unlisted")')
  await writeFile(join(dir, 'outside-secret.txt'), 'secret-data')
  await writeFile(join(assetsDir, 'asset-manifest.json'), JSON.stringify({ version: 1, files: { '/': { path: 'index.html', mime: 'text/html; charset=utf-8', immutable: false }, '/index.html': { path: 'index.html', mime: 'text/html; charset=utf-8', immutable: true }, '/sw.js': { path: 'sw.js', mime: 'text/javascript; charset=utf-8', immutable: true }, '/assets/app-abc123.js': { path: 'assets/app-abc123.js', mime: 'text/javascript; charset=utf-8', immutable: true }, '/asset-manifest.json': { path: 'asset-manifest.json', mime: 'application/json', immutable: false }, '/assets/app-abc123.js.map': { path: 'assets/app-abc123.js.map', mime: 'application/json', immutable: false }, '/assets/escape.txt': { path: '../outside-secret.txt', mime: 'text/plain', immutable: false } } }))
  const host = new Host({ data: join(dir, 'host'), secret, nodes: {}, assets: assetsDir }), base = await host.listen()
  t.after(async () => { await host.close(); await rm(dir, { recursive: true, force: true, maxRetries: 6 }) })
  const cookie = await login(base, secret)

  const html = await rawGet(base, '/'), sw = await rawGet(base, '/sw.js'), chunk = await rawGet(base, '/assets/app-abc123.js')
  assert.equal(html.status, 200); assert.equal(html.headers['content-type'], 'text/html; charset=utf-8'); assert.equal(html.headers['cache-control'], 'no-store'); assert.equal(html.headers['x-content-type-options'], 'nosniff')
  assert.equal(sw.status, 200); assert.equal(sw.headers['cache-control'], 'no-store')
  assert.equal(chunk.status, 200); assert.equal(chunk.headers['content-type'], 'text/javascript; charset=utf-8'); assert.equal(chunk.headers['cache-control'], 'public, max-age=31536000, immutable'); assert.equal(chunk.headers['x-content-type-options'], 'nosniff')
  for (const bad of ['/asset-manifest.json', '/assets/app-abc123.js.map', '/app.js.map', '/assets/unlisted.js', '/assets/escape.txt', '/assets/', '/assets', '/assets/%2e%2e/asset-manifest.json', '/assets/../outside-secret.txt', '/%2e%2e/outside-secret.txt']) {
    assert.equal((await rawGet(base, bad)).status, 404); assert.equal((await rawGet(base, bad, cookie)).status, 404)
  }

  const legacyDir = join(dir, 'legacy-dist'); await mkdir(legacyDir, { recursive: true }); await writeFile(join(legacyDir, 'index.html'), '<h1>Legacy</h1>')
  const legacyHost = new Host({ data: join(dir, 'host-legacy'), secret, nodes: {}, assets: legacyDir }), legacyBase = await legacyHost.listen()
  try { assert.equal((await rawGet(legacyBase, '/')).status, 200); assert.equal((await rawGet(legacyBase, '/asset-manifest.json')).status, 404); assert.equal((await rawGet(legacyBase, '/app.js.map')).status, 404) } finally { await legacyHost.close() }

  const relOk = join(dir, 'rel-ok'), idx = '<!doctype html>', js = 'export const v = 1;\n'
  const cleanManifest = JSON.stringify({ version: 1, files: { '/': { path: 'index.html', mime: 'text/html; charset=utf-8', immutable: false }, '/assets/app-123.js': { path: 'assets/app-123.js', mime: 'text/javascript; charset=utf-8', immutable: true } } })
  await mkdir(join(relOk, 'dist', 'assets'), { recursive: true })
  await writeFile(join(relOk, 'dist', 'index.html'), idx); await writeFile(join(relOk, 'dist', 'assets', 'app-123.js'), js); await writeFile(join(relOk, 'dist', 'asset-manifest.json'), cleanManifest)
  await writeFile(join(relOk, 'manifest.json'), JSON.stringify({ version: '3.0.1', files: { 'dist/index.html': sha256(idx), 'dist/assets/app-123.js': sha256(js), 'dist/asset-manifest.json': sha256(cleanManifest) } }))
  assert.equal((await verifyReleaseManifest(relOk)).version, '3.0.1')
  await writeFile(join(relOk, 'manifest.json'), JSON.stringify({ version: '3.0.1', files: { 'dist/index.html': sha256(idx), 'dist/asset-manifest.json': sha256(cleanManifest) } }))
  await assert.rejects(verifyReleaseManifest(relOk), (e: any) => e instanceof Fault && e.code === 'RELEASE_ASSET_MISSING')
})

test('P12 Updater G-07 verification, Action Cards G-01 disable/cleanup, and Handoff G-19 checkpoint & reuseCopy', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'tycho-p12-ops-')), src = join(dir, 'src'), targetDir = join(dir, 'target')
  await mkdir(src, { recursive: true }); await mkdir(targetDir, { recursive: true }); await writeFile(join(src, 'app.txt'), 'cp-v1')
  git(src, 'init', '-q', '--template='); git(src, 'add', '.'); git(src, 'commit', '-qm', 'base')
  const demoDrivers: Installed[] = [{ id: 'codex', adapter: 'codex', command: 'dummy', label: 'Codex', version: '0.110.0', open: async () => { throw new Error('unused') } }], peerSecret = randomUUID()
  const r = await rig(demoDrivers, src, { routes: [handoffRoute], nodes: { peer: peerSecret } })
  const peer = new AgentNode({ id: 'peer', secret: peerSecret, folders: [targetDir], drivers: demoDrivers, data: join(dir, 'peer-node'), url: r.base, name: 'peer' }).start()
  t.after(async () => { await peer.close(); await r.close(); await rm(dir, { recursive: true, force: true, maxRetries: 6 }) })
  await until(() => r.host.hub.live.has('peer'))

  const mgr = new DriverUpdateManager(r.host.hub, { idlePollMs: 30, statusPollMs: 20, enablePolicyTimer: false, fetchImpl: (async () => new Response(JSON.stringify({ version: '0.115.0' }), { status: 200 })) as typeof fetch })
  t.after(() => mgr.close()); await mgr.getUpstream(true)
  let receiptAfter: string | undefined = '0.110.0'
  r.host.hub.connect({ id: 'shadow-box', name: 'ShadowBox', online: true, platform: 'win32', folders: [src], drivers: [{ id: 'codex', adapter: 'codex', label: 'Codex', version: '0.110.0', available: true }] }, {
    deliver(packet) {
      if (packet.type === 'inspect' && packet.op === 'driver_update_run') {
        const arg = JSON.parse(packet.arg)
        r.host.hub.probe.get(packet.id)?.resolve({ attemptId: arg.attemptId, driver: 'codex', method: 'npm', planKey: 'k1', status: 'succeeded', startedAt: Date.now(), finishedAt: Date.now(), beforeVersion: '0.110.0', afterVersion: receiptAfter })
      }
    },
    close: () => {},
  })
  const [shadowJob] = await mgr.runUpdates([{ node: 'shadow-box', driver: 'codex' }])
  assert.equal(shadowJob!.state, 'failed'); assert.equal(shadowJob!.afterVersion, '0.110.0'); assert.match(shadowJob!.error ?? '', /影子路径|未升级/)
  receiptAfter = '0.115.0'
  const [okJob] = await mgr.runUpdates([{ node: 'shadow-box', driver: 'codex' }])
  assert.equal(okJob!.state, 'succeeded'); assert.equal(okJob!.afterVersion, '0.115.0')

  assert.equal(ACTION_CARD_KINDS.length, 15); assert.equal(Object.values(ACTION_CARD_SPECS).length, 15)
  assert.equal(ACTION_CARD_SPECS.account_create_api_key.disabled, true); assert.equal(ACTION_CARD_SPECS.account_rotate_api_key.disabled, true)
  for (const kind of ['account_create_api_key', 'account_rotate_api_key']) assert.throws(() => createActionCard(r.host.hub, { kind, reason: 'x', actor: 'owner', origin: 'owner' }), (e: any) => e instanceof Fault && e.code === 'ACTION_CARD_DISABLED')
  r.host.store.putMeta('action-card', 'legacy-api-card', { id: 'legacy-api-card', kind: 'account_rotate_api_key', title: '轮换账号 API 密钥', page: 'accounts', scope: 'global', actor: 'legacy', origin: 'legacy', reason: 'old', params: {}, status: 'open', createdAt: Date.now() - 1000, expiresAt: Date.now() + 60_000 }, 'global')
  assert.equal(listActionCards(r.host.store, { kind: 'account_rotate_api_key' }).length, 1); assert.equal(cancelActionCard(r.host.hub, 'legacy-api-card', { reason: 'cleanup' }).status, 'cancelled')

  const topic = await r.create('cp-handoff'), cp = await r.api<CheckpointMetadata>('checkpoint', { topic: topic.id, files: [] })
  r.host.hub.project({ id: topic.project, chat: false })
  assert.equal(new Handoff(r.host.hub, r.host.config.data).getCheckpoint(topic.id).exists, true)
  const cpViaHttp = await r.api<{ exists: boolean; id: string; sourceCwd: string }>(`checkpoint?topic=${topic.id}`)
  assert.equal(cpViaHttp.exists, true); assert.equal(cpViaHttp.id, cp.id); assert.equal(cpViaHttp.sourceCwd, src)
  r.host.hub.project({ id: topic.project, chat: true })
  const copyA = await r.api<PrepareResult>('prepare', { topic: topic.id, id: cp.id, node: 'peer', cwd: targetDir, driver: 'codex', useCheckpoint: true })
  const copyB = await r.api<PrepareResult>('prepare', { topic: topic.id, id: cp.id, node: 'peer', cwd: targetDir, driver: 'codex', useCheckpoint: true, reuseCopy: false })
  assert.equal(copyA.fromCheckpoint, true); assert.equal(copyB.fromCheckpoint, true); assert.equal(copyB.reused, false); assert.notEqual(copyB.cwd, copyA.cwd)
  assert.equal(await readFile(join(copyB.cwd, 'app.txt'), 'utf8'), 'cp-v1')
})
