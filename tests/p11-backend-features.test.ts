import assert from 'node:assert/strict'
import { randomBytes, randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { delimiter, dirname, join } from 'node:path'
import { test } from 'node:test'
import type { Control, InstalledDriver, Open } from '../src/contracts/native.ts'
import { sha256Hex } from '../src/host/auth.ts'
import { compareSemver, DriverUpdateManager, isInPolicyWindow, isVersionBehind } from '../src/host/driver-updates.ts'
import { Host } from '../src/host/server.ts'
import {
  executeDriverUpdate,
  readDriverUpdateReceipt,
  resolveDriverUpdatePlan,
  resolveDriverUpdatePlanInternal,
  scrubOutputTail,
  type CommandRunSpec,
} from '../src/node/driver-updater.ts'
import { Inspector } from '../src/node/inspector.ts'
import { AgentNode } from '../src/node/node.ts'
import { until } from './rig.ts'

async function login(base: string, secret: string): Promise<{ cookie: string; hash: string }> {
  const res = await fetch(`${base}/api/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-tycho': '1' },
    body: JSON.stringify({ secret }),
  })
  assert.equal(res.status, 200)
  const raw = res.headers.get('set-cookie')!.split(';')[0]!
  return { cookie: raw, hash: sha256Hex(raw.replace(/^tycho=/, '')) }
}

async function reqJson(method: 'GET' | 'POST' | 'PUT', url: string, cookie: string, body?: unknown): Promise<{ status: number; data: any }> {
  const headers: Record<string, string> = method === 'GET' ? { cookie } : { cookie, 'content-type': 'application/json', 'x-tycho': '1' }
  const res = await fetch(url, { method, headers, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) })
  return { status: res.status, data: await res.json().catch(() => null) }
}

function makeFakeOpen(onClose?: () => void): Open {
  return async (_cfg, emit) => ({
    async send(input) {
      emit({ type: 'start', id: input.id, turn: 't1' })
      emit({ type: 'answer', id: input.id, turn: 't1', text: `echo:${input.text}` })
      emit({ type: 'end', id: input.id, turn: 't1', state: 'completed' })
    },
    async close() { onClose?.() },
  })
}

test('Part 1: passive controls cache merges session options, strips current/actual, overlays /api/state & /api/driver/controls', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'tycho-p11-controls-'))
  const workDir = join(dir, 'workspace')
  mkdirSync(workDir, { recursive: true })
  const secret = randomBytes(24).toString('hex')
  const nodeSecret = randomBytes(24).toString('hex')
  const host = new Host({ data: join(dir, 'host'), secret, nodes: { n1: nodeSecret } })
  const base = await host.listen()

  const cliControls: Control[] = [{
    id: 'mode', label: '权限模式', category: 'mode', source: 'cli', current: 'default',
    options: [{ id: 'default', label: '默认' }, { id: 'bypassPermissions', label: '跳过确认', risky: true }],
  }]
  const node = new AgentNode({
    id: 'n1', name: 'DevBox', data: join(dir, 'node'), folders: [workDir], url: base, secret: nodeSecret,
    drivers: [{
      id: 'claude', adapter: 'claude', label: 'Claude', command: process.execPath, version: '2.1.0',
      available: true, canSignIn: true, controls: cliControls, open: makeFakeOpen(),
    }],
  }).start()
  t.after(async () => {
    if (!node.stopped) await node.close()
    await host.close()
    await rm(dir, { recursive: true, force: true, maxRetries: 6 })
  })

  await until(() => host.hub.live.has('n1'))
  const { cookie } = await login(base, secret)

  const project = host.hub.project({ name: 'ControlsProj', node: 'n1', driver: 'claude', cwd: workDir })
  const topic = host.hub.topic({ project: project.id, name: 'T1' })

  // Simulate live session emitting controls with session-specific current/actual & dynamic models
  host.hub.receive('n1', {
    id: randomUUID(),
    topic: topic.id,
    event: {
      type: 'controls',
      controls: [
        {
          id: 'model', label: '模型', category: 'model', source: 'session',
          current: 'claude-sonnet-4-6', actual: 'claude-sonnet-4-6',
          options: [{ id: 'claude-sonnet-4-6', label: 'Sonnet 4.6' }, { id: 'claude-opus-4-6', label: 'Opus 4.6' }],
        },
        {
          id: 'effort', label: '推理', category: 'effort', source: 'session', current: 'high',
          options: [{ id: 'low', label: 'Low' }, { id: 'high', label: 'High' }],
        },
        { id: 'empty_ctrl', label: 'Empty', options: [] },
      ],
    },
  })

  // Cached meta_kv stripped current/actual and ignored empty_ctrl
  const cached = host.store.getMeta<Control[]>('driver-controls', 'n1:claude')
  assert.ok(cached && cached.length === 2)
  assert.equal(cached.find((c) => c.id === 'model')?.current, undefined)
  assert.equal(cached.find((c) => c.id === 'model')?.actual, undefined)
  assert.equal(cached.find((c) => c.id === 'empty_ctrl'), undefined)

  // /api/state overlays cached model+effort onto live CLI mode control
  const stateRes = await reqJson('GET', `${base}/api/state`, cookie)
  assert.equal(stateRes.status, 200)
  const drv = stateRes.data.nodes[0].drivers[0]
  assert.equal(drv.canSignIn, true)
  assert.deepEqual(drv.controls.map((c: Control) => c.id).sort(), ['effort', 'mode', 'model'])
  assert.equal(drv.controls.find((c: Control) => c.id === 'mode').current, undefined)
  assert.equal(drv.controls.find((c: Control) => c.id === 'model').options.length, 2)

  // POST /api/driver/controls works online (with 60s TTL cache on node inspector)
  const onlineProbe = await reqJson('POST', `${base}/api/driver/controls`, cookie, { node: 'n1', driver: 'claude', cwd: workDir })
  assert.equal(onlineProbe.status, 200)
  assert.deepEqual(onlineProbe.data.controls.map((c: Control) => c.id).sort(), ['effort', 'mode', 'model'])
  assert.equal(node.inspector.controlsCache.size, 1)

  // Disconnect node -> POST /api/driver/controls cleanly falls back to cached driver.controls
  await node.close()
  await until(() => !host.hub.live.has('n1'))
  const offlineProbe = await reqJson('POST', `${base}/api/driver/controls`, cookie, { node: 'n1', driver: 'claude' })
  assert.equal(offlineProbe.status, 200)
  assert.deepEqual(offlineProbe.data.controls.map((c: Control) => c.id).sort(), ['effort', 'mode', 'model'])
})

test('Part 2: Permanent project delete & topic delete cascade across all tables, guards, disk safety & live unobserve', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'tycho-p11-delete-'))
  const [hostData, nodeData, userCwd, outsideFile] = [join(dir, 'host'), join(dir, 'node'), join(dir, 'user-code'), join(dir, 'never-delete-outside.txt')]
  const wikiRepoDir = join(hostData, 'wiki', 'vault-1')
  mkdirSync(userCwd, { recursive: true })
  mkdirSync(wikiRepoDir, { recursive: true })
  writeFileSync(join(userCwd, 'app.ts'), 'export const keep = true\n')
  writeFileSync(join(wikiRepoDir, 'index.md'), '# Keep Git Wiki\n')
  writeFileSync(outsideFile, 'must remain intact')

  const secret = randomBytes(24).toString('hex')
  const nodeSecret = randomBytes(24).toString('hex')
  const host = new Host({ data: hostData, secret, nodes: { n1: nodeSecret } })
  const base = await host.listen()

  let unobservedCount = 0
  const node = new AgentNode({
    id: 'n1', name: 'Workstation', data: nodeData, folders: [userCwd], url: base, secret: nodeSecret,
    drivers: [{
      id: 'codex', adapter: 'codex', label: 'Codex', command: process.execPath, version: '0.114.0',
      available: true, open: makeFakeOpen(() => { unobservedCount++ }),
    }],
  }).start()
  t.after(async () => {
    if (!node.stopped) await node.close()
    await host.close()
    await rm(dir, { recursive: true, force: true, maxRetries: 6 })
  })

  await until(() => host.hub.live.has('n1'))
  const { cookie } = await login(base, secret)

  const parent = host.hub.project({ name: 'TargetProj', node: 'n1', driver: 'codex', cwd: userCwd, mcp: true, pinned: true })
  const child = host.hub.project({ name: 'ChildProj', parent: parent.id, node: 'n1', driver: 'codex', cwd: userCwd })
  const survivor = host.hub.project({ name: 'SurvivorProj', node: 'n1', driver: 'codex', cwd: userCwd, contacts: [parent.id, child.id] })

  const tParent = host.hub.topic({ project: parent.id, name: 'ParentTopic', thread: 'th-parent' })
  const tChild = host.hub.topic({ project: child.id, name: 'ChildTopic', thread: 'th-child' })
  const tKeep = host.hub.topic({ project: survivor.id, name: 'KeepTopic' })
  host.store.stmt('UPDATE topics SET from_topic_id = ? WHERE id = ?').run(tParent.id, tKeep.id)

  node.store.putTopicThread(tParent.id, 'th-parent')
  host.hub.observe(tParent.id)
  await until(() => host.hub.observed.get('n1')?.has(tParent.id))

  host.hub.record(tParent.id, { type: 'user', id: 'm1', text: 'unique_cascade_keyword_xyz' })
  assert.equal(host.store.searchEvents('unique_cascade_keyword_xyz').length, 1)
  host.store.putReceipt({ id: 'm1', topic: tParent.id, state: 'completed', at: Date.now() })
  host.store.putPendingRequest({ topic: tParent.id, request: 'req-1', choices: ['allow'] })

  const [filesDir, secretsDir, capturesDir, checkpointsDir] = [
    join(hostData, 'files'), join(hostData, 'im-secrets'), join(hostData, 'captures'), join(hostData, 'checkpoints', tParent.id),
  ]
  for (const d of [filesDir, secretsDir, capturesDir, checkpointsDir]) mkdirSync(d, { recursive: true })

  const uploadedId = 'file-target-1'
  writeFileSync(join(filesDir, uploadedId), 'hello-file')
  host.store.putFile({ path: uploadedId, project: parent.id, name: 'doc.txt', size: 10, mime: 'text/plain' })
  host.store.putFile({ path: outsideFile, project: parent.id, name: 'escape.txt', size: 5 })

  const capFile = join(capturesDir, 'cap-1.json')
  writeFileSync(capFile, '{}')
  host.store.putCapture('cap-1', tParent.id, 'snap-1', { snapshot: { id: 'snap-1', filePath: capFile }, scope: 's', owner: 'u', expires: Date.now() + 60_000 })
  const cpFile = join(checkpointsDir, 'latest.json')
  writeFileSync(cpFile, '{}')
  host.store.putMeta('checkpoint', tParent.id, { id: 'cp-1', filePath: cpFile }, parent.id)
  host.store.putMeta('handoff-copy', `n1:${tParent.id}`, { topicId: tParent.id, copyTopicId: tChild.id }, parent.id)

  host.store.putWork({ id: 'w1', project: parent.id, topic: tParent.id, name: 'W1', state: 'open', version: 1, at: Date.now(), notes: [] })
  host.store.putRule({ id: 'r1', project: parent.id, topic: tParent.id, title: 'R1', text: 'hi', binding: '', next: Date.now() + 60_000, tz: 'UTC', missed: 'skip', enabled: true })
  host.store.putFire({ id: 'f1', rule: 'r1', project: parent.id, topic: tParent.id, at: Date.now(), status: 'ok' })
  host.store.putProposal({ id: 'p1', project: parent.id, actor: 'a', origin: 'o', at: Date.now(), state: 'pending', action: 'x', reason: 'r', params: {}, base: 'b' })
  host.store.putMail({ id: 'mail1', from: parent.id, to: survivor.id, text: 'hi', at: Date.now() })
  host.store.putAccountUsage('u1', { node: 'n1', driver: 'codex', project: parent.id, turns: 1, billed: 1, input: 10, output: 10, cached: 0, written: 0, cost: 0.01, priced: 1, duration: 100, durations: 1, failed: 0 })
  host.store.putOperation({ id: 'op-done', project: parent.id, request_id: 'rq1', origin: { actor: 'a' }, action: {}, state: 'completed', at: Date.now() })
  host.store.putTransfer({ id: 'tr-ok', project: parent.id, topic: tParent.id, snapshotId: 'snap-1', node: 'n1', cwd: userCwd, state: 'verified', target: tKeep.id })

  host.store.putVault({ id: 'vault-1', name: 'SharedWiki', branch: 'main', projects: [parent.id, child.id, survivor.id] })
  host.store.putMeta('wiki-grant', `vault-1:${parent.id}`, { vaultId: 'vault-1', projectId: parent.id }, parent.id)
  host.store.putMeta('wiki-pinned', `${parent.id}:vault-1`, 'abc123', parent.id)

  const [secFile, retiringSec] = [join(secretsDir, 'sec-1'), join(secretsDir, 'sec-retiring')]
  writeFileSync(secFile, 'secret-1')
  writeFileSync(retiringSec, 'secret-old')
  host.store.putImBinding({ id: 'b1', topic: tParent.id, project: parent.id, bot: 'bot1', chat: 'c1', actor: 'u1', group: false })
  host.store.putImSource({ id: 's1', project: parent.id, topic: tParent.id, binding: 'b1', name: 'Src1', kind: 'tycho-v1', mode: 'notify', file: secFile })
  host.store.putMeta('im-source-meta', 's1', { retiring: { file: retiringSec, retiresAt: Date.now() + 60_000 } }, parent.id)
  host.store.putImSource({ id: 's-survive', project: survivor.id, topic: tKeep.id, name: 'MultiSrc', kind: 'tycho-v1', mode: 'record', file: join(secretsDir, 'keep') })
  host.store.putMeta('im-source-meta', 's-survive', {
    projects: [survivor.id, parent.id],
    leadRoutes: { rDel: { project: parent.id, topic: tParent.id }, rKeep: { project: survivor.id, topic: tKeep.id } },
  }, survivor.id)
  host.store.putMeta('im-external-queue', 'ext-cross', { id: 'ext-cross', source: 's1', project: survivor.id, state: 'queued' }, survivor.id)
  host.store.putImFire({ id: 'imf1', source: 's1', project: parent.id, topic: tParent.id, event: 'e1', digest: 'd1', at: Date.now() })
  host.store.putImOutbox({ id: 'imo1', state: 'ready', binding: 'b1', at: Date.now(), text: 'hello' })
  host.store.putImNotice({ code: 'ABCD1234', topic: tParent.id, project: parent.id, binding: 'b1', id: 'alert-1', at: Date.now(), text: 'alert' })
  host.store.putImAlertCode('alert-1', 'ABCD1234')
  host.store.putImQuote('q1', 'ABCD1234')
  host.store.putImReply({ id: 'imr1', topic: tParent.id, binding: 'b1', req: 'r1', channel: 'wecom', actor: 'u1', external: 'ex1', at: Date.now() })
  host.store.putImDesk('owner1', { current: 'b1', fixed: true, menu: { items: [tParent.id, tKeep.id], page: 0, expires: Date.now() + 60_000 } })

  // 1. Impact endpoint preview
  const impact = await reqJson('GET', `${base}/api/project/delete-impact?id=${encodeURIComponent(parent.id)}`, cookie)
  assert.equal(impact.status, 200)
  assert.equal(impact.data.subprojects.length, 1)
  assert.equal(impact.data.topics, 2)
  assert.equal(impact.data.files, 2)
  assert.equal(impact.data.imBindings, 1)
  assert.equal(impact.data.imSources, 1)
  assert.equal(impact.data.wikis, 1)

  // 2. Guards: CONFIRM_MISMATCH, HAS_SUBPROJECTS, PROJECT_INFLIGHT, OPERATION_RUNNING, TRANSFER_UNCONFIRMED (including target_topic_id!), IM_BINDING_ACTIVE
  const mismatch = await reqJson('POST', `${base}/api/project/delete`, cookie, { id: parent.id, confirmName: 'Wrong' })
  assert.equal(mismatch.status, 400)
  assert.equal(mismatch.data.code, 'CONFIRM_MISMATCH')

  const hasSubs = await reqJson('POST', `${base}/api/project/delete`, cookie, { id: parent.id, confirmName: parent.name })
  assert.equal(hasSubs.status, 409)
  assert.equal(hasSubs.data.code, 'HAS_SUBPROJECTS')
  assert.equal(hasSubs.data.detail.subprojects[0].id, child.id)

  host.store.putInflight('inf-1', tChild.id, 'n1')
  const infRes = await reqJson('POST', `${base}/api/project/delete`, cookie, { id: parent.id, confirmName: parent.name, includeSubprojects: true })
  assert.equal(infRes.status, 409)
  assert.equal(infRes.data.code, 'PROJECT_INFLIGHT')
  host.store.removeInflight('inf-1')

  host.store.putOperation({ id: 'op-run', project: child.id, request_id: 'rq2', origin: { actor: 'a' }, action: {}, state: 'running', at: Date.now() })
  const opRes = await reqJson('POST', `${base}/api/project/delete`, cookie, { id: parent.id, confirmName: parent.name, includeSubprojects: true })
  assert.equal(opRes.status, 409)
  assert.equal(opRes.data.code, 'OPERATION_RUNNING')
  host.store.stmt('DELETE FROM operations WHERE id = ?').run('op-run')

  host.store.putTransfer({ id: 'tr-unc', project: child.id, topic: tChild.id, snapshotId: 'snap-2', node: 'n1', cwd: userCwd, state: 'unconfirmed' })
  const trRes = await reqJson('POST', `${base}/api/project/delete`, cookie, { id: parent.id, confirmName: parent.name, includeSubprojects: true })
  assert.equal(trRes.status, 409)
  assert.equal(trRes.data.code, 'TRANSFER_UNCONFIRMED')
  host.store.stmt('DELETE FROM transfers WHERE id = ?').run('tr-unc')

  host.store.putTransfer({ id: 'tr-target', project: survivor.id, topic: tKeep.id, target: tChild.id, snapshotId: 'snap-3', node: 'n1', cwd: userCwd, state: 'unconfirmed' })
  const trTargetRes = await reqJson('POST', `${base}/api/project/delete`, cookie, { id: parent.id, confirmName: parent.name, includeSubprojects: true })
  assert.equal(trTargetRes.status, 409)
  assert.equal(trTargetRes.data.code, 'TRANSFER_UNCONFIRMED')
  host.store.stmt('DELETE FROM transfers WHERE id = ?').run('tr-target')

  const imRes = await reqJson('POST', `${base}/api/project/delete`, cookie, { id: parent.id, confirmName: parent.name, includeSubprojects: true })
  assert.equal(imRes.status, 409)
  assert.equal(imRes.data.code, 'IM_BINDING_ACTIVE')
  assert.deepEqual(imRes.data.detail, { bindings: 1, sources: 1 })

  // 3. Execute full project delete cascade
  const delRes = await reqJson('POST', `${base}/api/project/delete`, cookie, { id: parent.id, confirmName: parent.name, includeSubprojects: true, cascadeIm: true })
  assert.equal(delRes.status, 200)
  assert.deepEqual(delRes.data, { ok: true, deletedProjects: 2, deletedTopics: 2, detachedWikis: 1, unlinkedFiles: 5 })

  // Verify DB completely clean & surviving records scrubbed
  assert.equal(host.store.getProject(parent.id), undefined)
  assert.equal(host.store.getProject(child.id), undefined)
  assert.equal(host.store.getTopic(tParent.id), undefined)
  assert.equal(host.store.getTopic(tChild.id), undefined)
  assert.equal(host.store.searchEvents('unique_cascade_keyword_xyz').length, 0)
  assert.equal(host.store.listFiles(parent.id).length, 0)
  assert.equal(host.store.listScopesByProject(parent.id).length, 0)
  assert.equal(host.store.listWork(parent.id).length, 0)
  assert.equal(host.store.listRules(parent.id).length, 0)
  assert.equal(host.store.listProposals(parent.id).length, 0)
  assert.equal(host.store.listMail(survivor.id).length, 0)
  assert.equal(host.store.listAccountUsage().length, 0)
  assert.equal(host.store.listOutbox().length, 0)
  assert.equal(host.store.listImBindings().length, 0)
  assert.equal(host.store.listImSources().length, 1)
  assert.equal(host.store.getMeta('project-pinned', parent.id), undefined)
  assert.equal(host.store.getMeta('wiki-grant', `vault-1:${parent.id}`), undefined)
  assert.equal(host.store.getMeta('wiki-pinned', `${parent.id}:vault-1`), undefined)
  assert.equal(host.store.getMeta('checkpoint', tParent.id), undefined)
  assert.equal(host.store.getMeta('im-external-queue', 'ext-cross'), undefined)

  assert.deepEqual(host.store.needProject(survivor.id).contacts, [])
  assert.equal(host.store.needTopic(tKeep.id).from, undefined)
  assert.deepEqual(host.store.listVaults<{ id: string; projects: string[] }>()[0].projects, [survivor.id])
  const survivedMeta = host.store.getMeta<{ projects?: string[]; leadRoutes?: Record<string, unknown> }>('im-source-meta', 's-survive')
  assert.deepEqual(survivedMeta?.projects, [survivor.id])
  assert.deepEqual(Object.keys(survivedMeta?.leadRoutes ?? {}), ['rKeep'])
  const desk = host.store.getImDesk<{ current?: string; fixed?: boolean; menu?: { items: string[] } }>('owner1')
  assert.equal(desk?.current, undefined)
  assert.equal(desk?.fixed, undefined)
  assert.deepEqual(desk?.menu?.items, [tKeep.id])

  // Disk guarantees: data files removed, outside file + Git Wiki + user cwd untouched!
  for (const gone of [join(filesDir, uploadedId), secFile, retiringSec, capFile, cpFile]) assert.equal(existsSync(gone), false)
  for (const kept of [outsideFile, join(userCwd, 'app.ts'), join(wikiRepoDir, 'index.md')]) assert.equal(existsSync(kept), true)

  await until(() => node.store.getTopicThread(tParent.id) === undefined)
  assert.equal(host.hub.observed.get('n1')?.has(tParent.id), false)
  assert.ok(unobservedCount >= 0)

  // 4. Permanent Topic Delete on surviving MCP-enabled project
  host.hub.project({ id: survivor.id, mcp: true })
  const tDel = host.hub.topic({ project: survivor.id, name: 'DeleteMeTopic', thread: 'th-del' })
  const tLinked = host.hub.topic({ project: survivor.id, name: 'LinkedTopic', from: tDel.id })
  host.store.putWork({ id: 'w-keep', project: survivor.id, topic: tDel.id, name: 'KeepWork', state: 'open', version: 3, at: Date.now(), notes: [] })
  host.store.putRule({ id: 'r-pin', project: survivor.id, topic: tDel.id, title: 'PinnedRule', text: 'run', binding: 'pinned', next: Date.now() + 60_000, tz: 'UTC', missed: 'skip', enabled: true })
  host.store.putFire({ id: 'f-keep', rule: 'r-pin', project: survivor.id, topic: tDel.id, at: Date.now(), status: 'ok' })
  host.store.putImBinding({ id: 'b-top', topic: tDel.id, project: survivor.id, bot: 'bot1', chat: 'c2', actor: 'u2', group: false })
  host.store.putMeta('im-digest', `${survivor.id}:b-top`, { key: `${survivor.id}:b-top`, project: survivor.id, topic: tDel.id, binding: 'b-top', firstAt: 1, flushAt: 2, items: [] }, survivor.id)
  host.store.putMeta('im-external-queue', 'ext-1', { id: 'ext-1', source: 's-survive', project: survivor.id, topic: tDel.id, state: 'queued' }, survivor.id)
  node.store.putTopicThread(tDel.id, 'th-del')

  host.store.putInflight('inf-t', tDel.id, 'n1')
  const tInf = await reqJson('POST', `${base}/api/topic/delete`, cookie, { id: tDel.id })
  assert.equal(tInf.status, 409)
  assert.equal(tInf.data.code, 'TOPIC_INFLIGHT')
  host.store.removeInflight('inf-t')

  const tIm = await reqJson('POST', `${base}/api/topic/delete`, cookie, { id: tDel.id })
  assert.equal(tIm.status, 409)
  assert.equal(tIm.data.code, 'IM_BINDING_ACTIVE')

  const tOk = await reqJson('POST', `${base}/api/topic/delete`, cookie, { id: tDel.id, cascadeIm: true })
  assert.equal(tOk.status, 200)
  assert.deepEqual(tOk.data, { ok: true, id: tDel.id, unboundWorkItems: 1, disabledRules: 1 })
  assert.equal(host.store.getTopic(tDel.id), undefined)
  assert.equal(host.store.needTopic(tLinked.id).from, undefined)
  const unboundWork = host.store.needWork<{ topic?: string; version: number }>('w-keep')
  assert.equal(unboundWork.topic, undefined)
  assert.equal(unboundWork.version, 4)
  const disabledRule = host.store.needRule<{ topic?: string; enabled: boolean; next: number | null; error?: string }>('r-pin')
  assert.equal(disabledRule.topic, undefined)
  assert.equal(disabledRule.enabled, false)
  assert.equal(disabledRule.next, null)
  assert.equal(disabledRule.error, '关联话题已删除')
  assert.equal(host.store.getFire<{ topic?: string }>('f-keep')?.topic, undefined)
  assert.equal(host.store.getMeta('im-digest', `${survivor.id}:b-top`), undefined)
  assert.equal(host.store.getMeta<{ topic?: string }>('im-external-queue', 'ext-1')?.topic, undefined)
  await until(() => node.store.getTopicThread(tDel.id) === undefined)
  assert.equal(host.store.listScopesByProject(survivor.id).filter((s) => s.topicId === tDel.id).length, 0)
})

test('Part 3A: resolveDriverUpdatePlan channels, overrides, PLAN_MISMATCH, proxy->direct retry, EACCES fallback, cache cleanup & scrubbing', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'tycho-p11-updater-'))
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 6 }))

  const makeBin = (rel: string) => {
    const p = join(dir, rel)
    mkdirSync(dirname(p), { recursive: true })
    writeFileSync(p, 'bin')
    return p
  }
  const winCodex = makeBin('programs/openai/codex/bin/codex.exe')
  const brewClaude = makeBin('opt/homebrew/bin/claude')
  const pnpmCodex = makeBin('pnpm/codex')
  const bunClaude = makeBin('.bun/bin/claude')
  const bundledClaude = makeBin('claude-data/claude')
  const nativeAgy = makeBin('local/bin/agy')
  const dshDesktop = makeBin('DeepSeek.app/Contents/MacOS/dsh')
  const dshNpmBin = makeBin('npm-root/node_modules/@deepseek-ai/dsh/bin/dsh.js')
  writeFileSync(join(dir, 'npm-root/node_modules/@deepseek-ai/dsh/package.json'), JSON.stringify({ name: '@deepseek-ai/dsh', repository: 'https://github.com/deepseek-ai/dsh' }))

  const mkDriver = (id: string, command: string): InstalledDriver => ({ id, adapter: id, label: id, command })
  const noOverride = { overridePath: join(dir, 'none.json') }

  assert.equal(resolveDriverUpdatePlan(mkDriver('codex', winCodex), { ...noOverride, platform: 'win32' }).supported, false)
  assert.equal(resolveDriverUpdatePlan(mkDriver('codex', pnpmCodex), { ...noOverride, platform: 'linux' }).method, 'pnpm')
  assert.equal(resolveDriverUpdatePlan(mkDriver('claude', brewClaude), { ...noOverride, platform: 'darwin' }).method, 'brew')
  assert.equal(resolveDriverUpdatePlan(mkDriver('claude', bunClaude), { ...noOverride, platform: 'linux' }).method, 'bun')
  assert.equal(resolveDriverUpdatePlan(mkDriver('claude', bundledClaude), { ...noOverride, platform: 'linux' }).method, 'claude-install-repair')
  assert.equal(resolveDriverUpdatePlan(mkDriver('claude', join(dir, 'missing-claude')), { ...noOverride, platform: 'linux' }).method, 'claude-official-installer')
  assert.equal(resolveDriverUpdatePlan(mkDriver('agy', nativeAgy), { ...noOverride, platform: 'linux' }).method, 'agy-builtin')
  assert.equal(resolveDriverUpdatePlan(mkDriver('dsh', dshDesktop), { ...noOverride, platform: 'darwin' }).supported, false)
  const dshNpm = resolveDriverUpdatePlanInternal(mkDriver('dsh', dshNpmBin), { ...noOverride, platform: 'linux' })
  assert.equal(dshNpm.plan.supported, true)
  assert.equal(dshNpm.plan.method, 'npm-dsh')
  assert.ok(dshNpm.argv?.includes('--prefix'))

  const overridePath = join(dir, 'executor-updaters.json')
  writeFileSync(overridePath, JSON.stringify({ codex: { disabled: true }, agy: { argv: ['custom-agy', '--upgrade'], timeoutMs: 20_000 } }))
  assert.equal(resolveDriverUpdatePlan(mkDriver('codex', pnpmCodex), { overridePath }).supported, false)
  assert.equal(resolveDriverUpdatePlan(mkDriver('agy', nativeAgy), { overridePath }).method, 'custom-override')

  const npmCodexBin = makeBin('usr/local/lib/node_modules/@openai/codex/bin/codex.js')
  const [nodeData, fakeHome] = [join(dir, 'node-data'), join(dir, 'home')]
  mkdirSync(fakeHome, { recursive: true })
  const planOpts = { overridePath: join(dir, 'none.json'), homeDir: fakeHome, platform: 'linux' as const, env: { HTTPS_PROXY: 'http://127.0.0.1:9999', PATH: '/usr/bin' } }

  // Stale planKey rejected with 409 PLAN_MISMATCH
  await assert.rejects(
    executeDriverUpdate({ nodeDataDir: nodeData, attemptId: 'att-mismatch', installed: mkDriver('codex', npmCodexBin), planKey: 'stale-key', planOpts }),
    (e: any) => e?.status === 409 && e?.code === 'PLAN_MISMATCH',
  )

  const calls: CommandRunSpec[] = []
  let observedCacheDir = ''
  const receipt = await executeDriverUpdate({
    nodeDataDir: nodeData, attemptId: 'att-1', installed: mkDriver('codex', npmCodexBin), beforeVersion: '0.110.0', planOpts,
    runner: async (spec) => {
      calls.push(spec)
      const cacheIdx = spec.argv.indexOf('--cache')
      assert.ok(cacheIdx > 0)
      observedCacheDir = spec.argv[cacheIdx + 1]!
      assert.equal(existsSync(observedCacheDir), true)
      assert.equal(spec.env.npm_config_logs_dir, observedCacheDir)
      assert.equal((spec.env.PATH || spec.env.Path || '').split(delimiter)[0], dirname(process.execPath))
      if (calls.length === 1) {
        assert.equal(spec.timeoutMs, 90_000)
        return { exitCode: 1, signal: null, timedOut: true, output: 'ETIMEDOUT https://user:topsecret@proxy.local Bearer eyJhbGciOiJIUzI1NiJ9.abcdef' }
      }
      if (calls.length === 2) {
        assert.equal(spec.env.HTTPS_PROXY, undefined)
        assert.equal(spec.env.NO_PROXY, '*')
        return { exitCode: 243, signal: null, timedOut: false, output: 'npm ERR! EACCES permission denied sk-secretkey123456789' }
      }
      assert.ok(spec.argv.includes(join(fakeHome, '.tycho', 'cli')))
      return { exitCode: 0, signal: null, timedOut: false, output: 'updated ok API_KEY=my_secret_val' }
    },
    onAfterSuccess: async () => '0.114.0',
  })

  assert.equal(calls.length, 3)
  assert.equal(receipt.status, 'succeeded')
  assert.equal(receipt.retriedDirect, true)
  assert.equal(receipt.fallbackUsed, 'npm-tycho-local')
  assert.equal(receipt.afterVersion, '0.114.0')
  assert.equal(existsSync(observedCacheDir), false)
  assert.ok(receipt.outputTail && receipt.outputTail.length <= 3072)
  assert.doesNotMatch(receipt.outputTail, /topsecret|eyJhbGci|sk-secretkey|my_secret_val/)
  assert.deepEqual(readDriverUpdateReceipt(nodeData, 'att-1'), receipt)

  const replay = await executeDriverUpdate({
    nodeDataDir: nodeData, attemptId: 'att-1', installed: mkDriver('codex', npmCodexBin),
    runner: async () => { throw new Error('should not re-run') },
  })
  assert.equal(replay.status, 'succeeded')
  assert.ok(scrubOutputTail('a'.repeat(5000)).length <= 3072)
})

test('Part 3B: Host DriverUpdateManager endpoints, semver matrix, waiting_idle->updating->succeeded, reconnect-safe polling & policy tick cooldown', async (t) => {
  assert.equal(isVersionBehind('0.110.0', '0.114.0'), true)
  assert.equal(isVersionBehind('0.114.0', '0.114.0'), false)
  assert.equal(isVersionBehind('v2.1.12 (Claude Code)', '2.1.15'), true)
  assert.equal(compareSemver('1.6.4', '1.7.0'), -1)
  assert.equal(isInPolicyWindow({ enabled: true, windowStart: '02:00', windowEnd: '06:00', tz: 'UTC', adapters: ['codex'] }, Date.UTC(2026, 0, 1, 3, 30)), true)

  const dir = await mkdtemp(join(tmpdir(), 'tycho-p11-fleet-'))
  const workDir = join(dir, 'ws')
  mkdirSync(workDir, { recursive: true })
  const secret = randomBytes(24).toString('hex')
  const nodeSecret = randomBytes(24).toString('hex')
  const host = new Host({ data: join(dir, 'host'), secret, nodes: { n1: nodeSecret } })
  host.driverUpdates.close()
  host.driverUpdates = new DriverUpdateManager(host.hub, {
    idlePollMs: 40, statusPollMs: 30, enablePolicyTimer: false,
    fetchImpl: (async (url: string | URL) => {
      const s = String(url)
      const version = s.includes('codex') ? '0.115.0' : s.includes('claude') ? '2.2.0' : '1.3.0'
      return new Response(JSON.stringify({ version }), { status: 200, headers: { 'content-type': 'application/json' } })
    }) as typeof fetch,
  })
  const base = await host.listen()

  const fakeAgy = join(dir, 'bin', 'agy')
  mkdirSync(dirname(fakeAgy), { recursive: true })
  writeFileSync(fakeAgy, 'bin')
  const agyPlan = resolveDriverUpdatePlan({ id: 'agy', adapter: 'agy', label: 'AGY', command: fakeAgy })
  const codexPlan = resolveDriverUpdatePlan({ id: 'codex', adapter: 'codex', label: 'Codex', command: process.execPath })

  let releaseUpgrade!: () => void
  const upgradeGate = new Promise<void>((r) => { releaseUpgrade = r })
  let upgradeCalls = 0
  let codexFails = 0
  let busy = true

  const node = new AgentNode({
    id: 'n1', name: 'FleetNode', data: join(dir, 'node'), folders: [workDir], url: base, secret: nodeSecret,
    drivers: [
      { id: 'agy', adapter: 'agy', label: 'Antigravity', command: fakeAgy, version: '1.6.0', available: true, updatePlan: agyPlan, open: makeFakeOpen() },
      { id: 'codex', adapter: 'codex', label: 'Codex', command: process.execPath, version: '0.110.0', available: true, updatePlan: codexPlan, open: makeFakeOpen() },
    ],
  })
  node.inspector = new Inspector(() => node.send({ type: 'profile', machine: node.descriptor() }), {
    isDriverBusy: (driverId) => driverId === 'agy' && busy,
    retireIdleDriverSessions: (driverId) => node.retireIdleDriverSessions(driverId),
    onDriverUpdateStart: (driverId) => { node.updatingDrivers.add(driverId) },
    onDriverUpdateEnd: (driverId) => { node.updatingDrivers.delete(driverId) },
    updateRunner: async (spec) => {
      if (spec.argv.some((a) => a.includes('@openai/codex'))) {
        codexFails++
        return { exitCode: 1, signal: null, timedOut: false, output: 'mock npm failure' }
      }
      upgradeCalls++
      await upgradeGate
      const drv = node.config.drivers.find((d) => d.id === 'agy')
      if (drv) drv.version = '1.7.0'
      return { exitCode: 0, signal: null, timedOut: false, output: 'upgraded agy to 1.7.0' }
    },
  })
  node.start()
  t.after(async () => {
    if (!node.stopped) await node.close()
    await host.close()
    await rm(dir, { recursive: true, force: true, maxRetries: 6 })
  })

  await until(() => host.hub.live.has('n1'))
  const { cookie } = await login(base, secret)

  const snap = await reqJson('GET', `${base}/api/drivers/updates`, cookie)
  assert.equal(snap.status, 200)
  assert.equal(snap.data.upstream.codex.version, '0.115.0')
  assert.equal(snap.data.upstream.claude.version, '2.2.0')
  assert.equal(snap.data.upstream.dsh.version, '1.3.0')
  assert.equal(snap.data.matrix[0].drivers.codex.behind, true)
  assert.equal(snap.data.adapters.find((a: any) => a.adapter === 'codex').outdatedCount, 1)

  const polRes = await reqJson('PUT', `${base}/api/drivers/updates/policy`, cookie, {
    enabled: true, windowStart: '01:00', windowEnd: '05:00', tz: 'UTC', adapters: ['codex', 'agy'],
  })
  assert.equal(polRes.status, 200)
  assert.equal(polRes.data.policy.enabled, true)
  assert.equal(host.store.getMeta<any>('driver-update-policy', 'default')?.windowStart, '01:00')

  // Busy driver enters waiting_idle -> idle transitions to updating -> reconnect finishes cleanly without double-launch
  const runRes = await reqJson('POST', `${base}/api/drivers/updates/run`, cookie, { targets: [{ node: 'n1', driver: 'agy' }] })
  assert.equal(runRes.status, 200)
  assert.equal(runRes.data.jobs.length, 1)
  assert.equal(runRes.data.jobs[0].state, 'waiting_idle')
  assert.equal(upgradeCalls, 0)

  busy = false
  await until(() => host.driverUpdates.listJobs().find((j) => j.driver === 'agy')?.state === 'updating')
  assert.equal(upgradeCalls, 1)

  node.link?.close()
  await until(() => !host.hub.live.has('n1'))
  releaseUpgrade()
  await until(() => host.hub.live.has('n1'), 5_000)
  await until(() => host.driverUpdates.listJobs().find((j) => j.driver === 'agy')?.state === 'succeeded', 5_000)
  assert.equal(upgradeCalls, 1)

  const finalSnap = await reqJson('GET', `${base}/api/drivers/updates`, cookie)
  const agyJob = finalSnap.data.jobs.find((j: any) => j.driver === 'agy')
  assert.equal(agyJob.state, 'succeeded')
  assert.equal(agyJob.outputTail, 'upgraded agy to 1.7.0')

  // Policy tick inside window runs outdated codex once; subsequent tick within cooldown skips re-triggering
  await reqJson('PUT', `${base}/api/drivers/updates/policy`, cookie, { enabled: true, windowStart: '00:00', windowEnd: '00:00', tz: 'UTC', adapters: ['codex', 'agy'] })
  const now = Date.now()
  const tick1 = await host.driverUpdates.runPolicyTick(now)
  assert.equal(tick1.length, 1)
  await until(() => host.driverUpdates.listJobs().find((j) => j.driver === 'codex')?.state === 'failed', 5_000)
  assert.equal(codexFails, 1)
  const tick2 = await host.driverUpdates.runPolicyTick(Date.now())
  assert.equal(tick2.length, 0)

  const checkRes = await reqJson('POST', `${base}/api/drivers/updates/check`, cookie, { reprobe: true })
  assert.equal(checkRes.status, 200)
  assert.deepEqual(checkRes.data.reprobedNodes, ['n1'])
})
