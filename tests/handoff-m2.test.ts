import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import type { Connection } from '../src/host/hub.ts'
import {
  Handoff,
  route as handoffRoute,
  type CheckpointMetadata,
  type HandbackResult,
  type HandoffCopyProvenance,
  type PrepareResult,
} from '../src/modules/handoff.ts'
import {
  capture,
  computeWorkspaceDigest,
  prepare,
  verifyCopyClean,
  workspaceStatus,
} from '../src/modules/transfer/index.ts'
import { AgentNode, type Installed } from '../src/node/node.ts'
import { rig, until } from './rig.ts'

const demoDrivers: Installed[] = [
  { id: 'demo', command: 'dummy', label: 'demo', open: async () => { throw new Error('must not start driver') } },
]

function git(cwd: string, ...args: string[]): string {
  return execFileSync(
    'git',
    ['-c', 'user.name=test', '-c', 'user.email=t@localhost', '-c', 'core.hooksPath=/dev/null', ...args],
    { cwd, windowsHide: true, env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' } },
  ).toString().trim()
}

function initRepo(dir: string): void {
  git(dir, 'init', '-q', '--template=')
  git(dir, 'add', '.')
  git(dir, 'commit', '-qm', 'base')
}

async function rawPost(base: string, cookie: string, path: string, body: unknown) {
  const res = await fetch(`${base}/api/${path}`, {
    method: 'POST',
    headers: { 'x-tycho': '1', cookie },
    body: JSON.stringify(body),
  })
  return { status: res.status, data: (await res.json()) as any }
}

test('M2 transfer: protected secrets & dependency bloat excluded into manifest.withheld, workspaceStatus & verifyCopyClean', async (t) => {
  const temp = await mkdtemp(join(tmpdir(), 'tycho-m2-secrets-'))
  const src = join(temp, 'src'), dest = join(temp, 'dest')
  await mkdir(src); await mkdir(dest)
  t.after(() => rm(temp, { recursive: true, force: true, maxRetries: 4 }))

  await writeFile(join(src, 'app.ts'), 'export const v = 1\n')
  initRepo(src)
  await writeFile(join(src, 'app.ts'), 'export const v = 2\n')
  await writeFile(join(src, 'staged.txt'), 'staged')
  git(src, 'add', 'staged.txt')
  await writeFile(join(src, 'notes.txt'), 'allowed-extra')

  const protectedFiles = [
    '.env', '.env.local', 'tls.pem', 'priv.key', 'id_rsa', 'id_ed25519.pub',
    '.npmrc', 'credentials.json', 'secrets/token.txt',
  ]
  const bloatFiles = ['node_modules/pkg/index.js', '.venv/pyvenv.cfg', '__pycache__/mod.pyc']
  for (const rel of [...protectedFiles, ...bloatFiles]) {
    await mkdir(join(src, rel, '..'), { recursive: true })
    await writeFile(join(src, rel), `content:${rel}`)
  }

  const st = await workspaceStatus(src)
  assert.equal(st.detached, false)
  assert.equal(st.clean, false)
  assert.deepEqual(st.staged, ['staged.txt'])
  assert.deepEqual(st.unstaged, ['app.ts'])
  assert.deepEqual(st.untracked, ['notes.txt'])
  assert.ok(st.digest.length === 64)
  const withheldPaths = st.withheld.map((w) => w.path)
  for (const p of protectedFiles) {
    assert.ok(withheldPaths.includes(p), `expected secret ${p} withheld`)
    assert.equal(st.withheld.find((w) => w.path === p)?.reason, 'protected_secret')
  }
  for (const p of bloatFiles) {
    assert.ok(withheldPaths.includes(p), `expected bloat ${p} withheld`)
    assert.equal(st.withheld.find((w) => w.path === p)?.reason, 'dependency_bloat')
  }

  // Explicit inclusion of private keys/secrets MUST be hard-blocked.
  for (const secret of ['.env', '.env.local', 'id_rsa', 'priv.key', 'secrets/token.txt', 'credentials.json']) {
    await assert.rejects(capture(src, [secret]), (err: any) => err?.status === 403 && err?.code === 'PROTECTED_FILE_BLOCKED')
  }

  // Dependency bloat passed in files is skipped & reported in manifest.withheld, never packed.
  const snap = await capture(src, ['notes.txt', 'node_modules/pkg/index.js'])
  assert.deepEqual(snap.manifest.files, ['notes.txt'])
  assert.equal(snap.manifest.withheld?.length, protectedFiles.length + bloatFiles.length)
  const copy = await prepare(dest, snap, snap.id)
  assert.equal(await readFile(join(copy.path, 'notes.txt'), 'utf8'), 'allowed-extra')
  for (const skipped of [...protectedFiles, ...bloatFiles]) {
    assert.equal(existsSync(join(copy.path, skipped)), false)
  }

  assert.equal(await verifyCopyClean(copy.path, snap.id), true)
  assert.equal(await verifyCopyClean(copy.path, computeWorkspaceDigest(snap.manifest)), true)
  await writeFile(join(copy.path, 'app.ts'), 'export const v = 999\n')
  assert.equal(await verifyCopyClean(copy.path, snap.id), false)
})

test('M2 handoff: checkpoint persistence & offline source fallback restore (fromCheckpoint: true)', async (t) => {
  const temp = await mkdtemp(join(tmpdir(), 'tycho-m2-checkpoint-'))
  const src = join(temp, 'src'), targetDir = join(temp, 'target')
  await mkdir(src); await mkdir(targetDir)
  await writeFile(join(src, 'work.txt'), 'checkpoint-v1')
  initRepo(src)
  await writeFile(join(src, 'work.txt'), 'checkpoint-v2-dirty')

  const peerSecret = randomUUID()
  const r = await rig(demoDrivers, src, { routes: [handoffRoute], nodes: { peer: peerSecret } })
  const peer = new AgentNode({
    id: 'peer', secret: peerSecret, folders: [targetDir], drivers: demoDrivers,
    data: join(temp, 'peer-node'), url: r.base, name: 'peer',
  }).start()
  t.after(async () => { await peer.close(); await r.close(); await rm(temp, { recursive: true, force: true, maxRetries: 4 }) })
  await until(() => r.host.hub.live.has('peer'))

  const topic = await r.create('offline-restore')
  const cp = await r.api<CheckpointMetadata>('checkpoint', { topic: topic.id, files: [] })
  const expectedFile = join(r.host.config.data, 'checkpoints', topic.id, 'latest.json')
  assert.equal(existsSync(expectedFile), true)
  assert.equal(cp.sourceNode, 'local')
  assert.equal(cp.sourceCwd, src)
  assert.ok(cp.checkpointAt > 0)

  const got = await r.api<{ exists: boolean; id: string; checkpointAt: number }>(`checkpoint?topic=${topic.id}`)
  assert.equal(got.exists, true)
  assert.equal(got.id, cp.id)
  assert.equal(got.checkpointAt, cp.checkpointAt)

  // Take source machine offline cleanly without double-closing r.node.store before r.close().
  r.node.stopped = true
  clearTimeout(r.node.reconnect)
  r.node.ws?.close()
  await until(() => !r.host.hub.live.has('local'))

  // Explicit opt-out MUST fail with 409.
  const optedOut = await rawPost(r.base, r.cookie, 'capture', { topic: topic.id, files: [], useCheckpoint: false })
  assert.equal(optedOut.status, 409)

  // Default capture while offline falls back to last confirmed checkpoint.
  const offlineCap = await r.api<{ id: string; fromCheckpoint?: boolean; checkpointAt?: number }>('capture', {
    topic: topic.id, files: [],
  })
  assert.equal(offlineCap.id, cp.id)
  assert.equal(offlineCap.fromCheckpoint, true)
  assert.equal(offlineCap.checkpointAt, cp.checkpointAt)

  const delivered = await r.api<PrepareResult>('prepare', {
    topic: topic.id, id: offlineCap.id, node: 'peer', cwd: targetDir, driver: 'demo',
  })
  assert.equal(delivered.fromCheckpoint, true)
  assert.equal(delivered.checkpointAt, cp.checkpointAt)
  assert.equal(await readFile(join(delivered.cwd, 'work.txt'), 'utf8'), 'checkpoint-v2-dirty')

  // Direct POST /api/prepare while offline (no fresh capture row) also restores from checkpoint and keeps checkpoint on disk.
  const direct = await r.api<PrepareResult>('prepare', {
    topic: topic.id, node: 'peer', cwd: targetDir, driver: 'demo',
  })
  assert.equal(direct.fromCheckpoint, true)
  assert.equal(direct.reused, true)
  assert.equal(existsSync(expectedFile), true)
})

test('M2 handoff: target copy reuse avoids duplicate folders + Handoff controller MCP methods', async (t) => {
  const temp = await mkdtemp(join(tmpdir(), 'tycho-m2-reuse-'))
  const src = join(temp, 'src'), targetDir = join(temp, 'target')
  await mkdir(src); await mkdir(targetDir)
  await writeFile(join(src, 'a.txt'), 'v1')
  initRepo(src)

  const peerSecret = randomUUID()
  const r = await rig(demoDrivers, src, { routes: [handoffRoute], nodes: { peer: peerSecret } })
  const peer = new AgentNode({
    id: 'peer', secret: peerSecret, folders: [targetDir], drivers: demoDrivers,
    data: join(temp, 'peer-node'), url: r.base, name: 'peer',
  }).start()
  t.after(async () => { await peer.close(); await r.close(); await rm(temp, { recursive: true, force: true, maxRetries: 4 }) })
  await until(() => r.host.hub.live.has('peer'))

  const topic = await r.create('reuse-topic')
  const handoff = new Handoff(r.host.hub, r.host.config.data)

  const ws = await handoff.workspaceStatus(topic.id)
  assert.equal(ws.online, true)
  assert.equal(ws.clean, true)
  assert.equal(ws.busy, false)

  const cp = await handoff.checkpointWorkspace(topic.id)
  assert.ok(cp.id)

  const copy1 = await handoff.copyWorkspace({ topic: topic.id, node: 'peer', cwd: targetDir, driver: 'demo' })
  assert.equal(copy1.reused, false)
  const foldersAfter1 = r.host.store.needMachine('peer').folders.length
  const prov = r.host.store.getMeta<HandoffCopyProvenance>('handoff-copy', `peer:${topic.id}`)
  assert.equal(prov?.targetCwd, copy1.cwd)
  assert.equal(prov?.originCwd, src)

  // Repeat copy with identical snapshot -> reused without creating another mkdtemp folder.
  const copy2 = await handoff.copyWorkspace({ topic: topic.id, node: 'peer', cwd: targetDir, driver: 'demo' })
  assert.equal(copy2.reused, true)
  assert.equal(copy2.cwd, copy1.cwd)
  assert.equal(r.host.store.needMachine('peer').folders.length, foldersAfter1)
  assert.equal((await readdir(targetDir)).filter((n) => n.startsWith('tycho-')).length, 1)

  // Advance source commit; clean target copy is updated in-place (reused: true, no duplicate folder).
  await writeFile(join(src, 'a.txt'), 'v2')
  git(src, 'add', 'a.txt'); git(src, 'commit', '-qm', 'v2')
  const copy3 = await handoff.copyWorkspace({ topic: topic.id, node: 'peer', cwd: targetDir, driver: 'demo' })
  assert.equal(copy3.reused, true)
  assert.equal(copy3.cwd, copy1.cwd)
  assert.equal(await readFile(join(copy3.cwd, 'a.txt'), 'utf8'), 'v2')
  assert.equal((await readdir(targetDir)).filter((n) => n.startsWith('tycho-')).length, 1)

  // Dirty target copy locally -> next copy must NOT clobber dirty copy, creates fresh copy instead.
  await writeFile(join(copy3.cwd, 'peer-wip.txt'), 'do-not-clobber')
  await writeFile(join(src, 'a.txt'), 'v3')
  git(src, 'add', 'a.txt'); git(src, 'commit', '-qm', 'v3')
  const copy4 = await handoff.copyWorkspace({ topic: topic.id, node: 'peer', cwd: targetDir, driver: 'demo' })
  assert.equal(copy4.reused, false)
  assert.notEqual(copy4.cwd, copy3.cwd)
  assert.equal(await readFile(join(copy3.cwd, 'peer-wip.txt'), 'utf8'), 'do-not-clobber')
  assert.equal(await readFile(join(copy4.cwd, 'a.txt'), 'utf8'), 'v3')
})

test('M2 handoff: return-trip handback applies changes safely & atomic in-place switchTopic', async (t) => {
  const temp = await mkdtemp(join(tmpdir(), 'tycho-m2-handback-'))
  const src = join(temp, 'src'), targetDir = join(temp, 'target'), stagingDir = join(temp, 'staging')
  await mkdir(src); await mkdir(targetDir); await mkdir(stagingDir)
  await writeFile(join(src, 'a.txt'), 'origin-v1')
  await writeFile(join(src, 'old.txt'), 'remove-on-peer')
  initRepo(src)
  await writeFile(join(src, '.env'), 'ORIGIN_SECRET=keep-me')

  const peerSecret = randomUUID()
  const r = await rig(demoDrivers, src, { routes: [handoffRoute], nodes: { peer: peerSecret } })
  r.node.config.folders.push(stagingDir)
  const localMachine = r.host.store.needMachine('local')
  localMachine.folders.push(stagingDir)
  r.host.store.putMachine(localMachine)

  const peer = new AgentNode({
    id: 'peer', secret: peerSecret, folders: [targetDir], drivers: demoDrivers,
    data: join(temp, 'peer-node'), url: r.base, name: 'peer',
  }).start()
  t.after(async () => { await peer.close(); await r.close(); await rm(temp, { recursive: true, force: true, maxRetries: 4 }) })
  await until(() => r.host.hub.live.has('peer'))

  const origin = await r.create('round-trip')
  const cap = await r.api<{ id: string }>('capture', { topic: origin.id, files: [] })
  const copy = await r.api<PrepareResult>('prepare', {
    topic: origin.id, id: cap.id, node: 'peer', cwd: targetDir, driver: 'demo',
  })
  const revBefore = copy.revision ?? 0

  // Modify files on peer copy (commit + unstaged + extra untracked).
  await writeFile(join(copy.cwd, 'a.txt'), 'peer-committed-v2')
  git(copy.cwd, 'rm', '-q', 'old.txt')
  git(copy.cwd, 'add', 'a.txt')
  git(copy.cwd, 'commit', '-qm', 'peer work')
  await writeFile(join(copy.cwd, 'a.txt'), 'peer-unstaged-v3')
  await writeFile(join(copy.cwd, 'returned.txt'), 'extra-back')

  const back = await r.api<HandbackResult>('handback', {
    topic: copy.id, files: ['returned.txt'], switchTopic: true,
  })
  assert.equal(back.switched, true)
  assert.equal(back.inPlace, true)
  assert.equal(back.id, copy.id)
  assert.equal(back.node, 'local')
  assert.equal(back.cwd, src)
  assert.equal(back.topic.revision, revBefore + 1)

  // Verify origin received all changes and preserved withheld .env.
  assert.equal(await readFile(join(src, 'a.txt'), 'utf8'), 'peer-unstaged-v3')
  assert.equal(git(src, 'show', 'HEAD:a.txt'), 'peer-committed-v2')
  assert.equal(existsSync(join(src, 'old.txt')), false)
  assert.equal(await readFile(join(src, 'returned.txt'), 'utf8'), 'extra-back')
  assert.equal(await readFile(join(src, '.env'), 'utf8'), 'ORIGIN_SECRET=keep-me')

  // Dirty-origin guard: modify origin unexpectedly -> handback without stagingCwd rejects with 409, with stagingCwd succeeds.
  const copy2Cap = await r.api<{ id: string }>('capture', { topic: origin.id, files: [] })
  const copy2 = await r.api<PrepareResult>('prepare', {
    topic: origin.id, id: copy2Cap.id, node: 'peer', cwd: targetDir, driver: 'demo',
  })
  await writeFile(join(src, 'a.txt'), 'conflicting-local-edit')
  await writeFile(join(copy2.cwd, 'a.txt'), 'peer-edit-2')
  const blocked = await rawPost(r.base, r.cookie, 'handback', { topic: copy2.id })
  assert.equal(blocked.status, 409)
  assert.equal(await readFile(join(src, 'a.txt'), 'utf8'), 'conflicting-local-edit')

  const stagedBack = await r.api<HandbackResult>('handback', {
    topic: copy2.id, stagingCwd: stagingDir, switchTopic: true,
  })
  assert.equal(stagedBack.inPlace, false)
  assert.equal(stagedBack.switched, true)
  assert.equal(await readFile(join(stagedBack.cwd, 'a.txt'), 'utf8'), 'peer-edit-2')
})

test('M2 handoff: write mutex rejects concurrent transfer & active inflight turn with HTTP 409 WORKSPACE_BUSY', async (t) => {
  const temp = await mkdtemp(join(tmpdir(), 'tycho-m2-mutex-'))
  const src = join(temp, 'src'), targetDir = join(temp, 'target')
  await mkdir(src); await mkdir(targetDir)
  await writeFile(join(src, 'a.txt'), 'one')
  initRepo(src)

  const r = await rig(demoDrivers, src, { routes: [handoffRoute] })
  t.after(async () => { await r.close(); await rm(temp, { recursive: true, force: true, maxRetries: 4 }) })

  // Simulated peer that pauses during prepare so the workspace write fence stays held.
  const paused = Promise.withResolvers<void>()
  const arrived = Promise.withResolvers<void>()
  const slowLink: Connection = {
    deliver: (packet) => {
      if (packet.type === 'inspect' && packet.op === 'prepare') {
        arrived.resolve()
        void paused.promise.then(() => {
          const call = r.host.hub.probe.get(packet.id)
          call?.reject(new Error('cancelled-for-test'))
        })
      }
    },
    close: () => {},
  }
  r.host.hub.connect({
    id: 'peer-slow', name: 'peer-slow', online: true, platform: process.platform,
    folders: [targetDir], drivers: [{ id: 'demo', label: 'demo' }],
  }, slowLink)

  const topic1 = await r.create('mutex-1')
  const topic2 = await r.api<{ id: string }>('topic', {
    project: topic1.project, node: 'local', cwd: src, driver: 'demo', name: 'mutex-2',
  })

  const cap = await r.api<{ id: string }>('capture', { topic: topic1.id, files: [] })
  const inflightPrepare = rawPost(r.base, r.cookie, 'prepare', {
    topic: topic1.id, id: cap.id, node: 'peer-slow', cwd: targetDir, driver: 'demo',
  })
  await arrived.promise

  // Concurrent capture & checkpoint on the fenced (local, src) workspace MUST fail with 409 WORKSPACE_BUSY.
  const busyCap = await rawPost(r.base, r.cookie, 'capture', { topic: topic2.id, files: [] })
  assert.equal(busyCap.status, 409)
  assert.match(String(busyCap.data.error), /WORKSPACE_BUSY/)

  const busyCp = await rawPost(r.base, r.cookie, 'checkpoint', { topic: topic1.id, files: [] })
  assert.equal(busyCp.status, 409)
  assert.match(String(busyCp.data.error), /WORKSPACE_BUSY/)

  // Release first transfer -> fence MUST be released in finally, allowing subsequent capture.
  paused.resolve()
  await inflightPrepare
  const afterFence = await rawPost(r.base, r.cookie, 'capture', { topic: topic1.id, files: [] })
  assert.equal(afterFence.status, 200)

  // Active inflight work on topic1 MUST block transfer on both topic1 AND sibling topic2 sharing (local, src).
  r.host.store.putInflight('turn-1', topic1.id, 'local')
  const busyInflight1 = await rawPost(r.base, r.cookie, 'capture', { topic: topic1.id, files: [] })
  const busyInflight2 = await rawPost(r.base, r.cookie, 'capture', { topic: topic2.id, files: [] })
  assert.equal(busyInflight1.status, 409)
  assert.match(String(busyInflight1.data.error), /WORKSPACE_BUSY/)
  assert.equal(busyInflight2.status, 409)
  assert.match(String(busyInflight2.data.error), /WORKSPACE_BUSY/)

  // Clearing inflight restores access.
  r.host.store.removeInflight('turn-1')
  const afterInflight = await rawPost(r.base, r.cookie, 'capture', { topic: topic2.id, files: [] })
  assert.equal(afterInflight.status, 200)
})
