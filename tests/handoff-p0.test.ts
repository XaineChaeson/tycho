import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { test } from 'node:test'
import { route as maintenanceRoute } from '../src/host/maintenance.ts'
import type { Connection } from '../src/host/hub.ts'
import {
  pruneExpiredCaptures,
  route as handoffRoute,
  type CaptureMetadata,
  type TransferReconcileProbe,
  type TransferRecord,
} from '../src/modules/handoff.ts'
import { AgentNode, type Installed } from '../src/node/node.ts'
import { rig, until } from './rig.ts'

const demoDrivers: Installed[] = [
  {
    id: 'demo',
    command: 'dummy',
    label: 'demo',
    open: async () => {
      throw new Error('must not start native driver during transfer tests')
    },
  },
]

function initRepo(dir: string): void {
  const git = (...args: string[]) =>
    execFileSync(
      'git',
      ['-c', 'user.name=test', '-c', 'user.email=t@localhost', '-c', 'core.hooksPath=/dev/null', ...args],
      {
        cwd: dir,
        windowsHide: true,
        env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' },
      },
    )
  git('init', '-q', '--template=')
  git('add', '.')
  git('commit', '-qm', 'base')
}

test('handoff P0: capture stores payload on disk (not in SQLite) and cleans up after prepare', async (t) => {
  const temp = await mkdtemp(join(tmpdir(), 'tycho-handoff-p0-disk-'))
  const src = join(temp, 'source')
  const targetDir = join(temp, 'target')
  await mkdir(src)
  await mkdir(targetDir)

  const sentinel = 'TYCHO_DISK_ONLY_PAYLOAD_SENTINEL_'.repeat(2048)
  await writeFile(join(src, 'payload.txt'), sentinel)
  initRepo(src)
  await writeFile(join(src, 'payload.txt'), `${sentinel}\nmodified`)

  const peerSecret = randomUUID()
  const r = await rig(demoDrivers, src, { routes: [handoffRoute, maintenanceRoute], nodes: { peer: peerSecret } })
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
    await rm(temp, { recursive: true, force: true, maxRetries: 4 })
  })
  await until(() => r.host.hub.live.has('peer'))

  const topic = await r.create('disk-capture')
  const captured = await r.api<{ id: string }>('capture', { topic: topic.id, files: [] })

  // Inspect raw SQLite row in captures table: MUST contain lightweight metadata ONLY, never base64 payload.
  const rows = r.host.store.db.prepare('SELECT id, snapshot_json FROM captures').all() as Array<{
    id: string
    snapshot_json: string
  }>
  assert.equal(rows.length, 1)
  assert.ok(!rows[0].snapshot_json.includes('TYCHO_DISK_ONLY_PAYLOAD_SENTINEL_'))
  const meta = JSON.parse(rows[0].snapshot_json) as CaptureMetadata & { data?: unknown }
  assert.equal(meta.data, undefined)
  assert.equal(meta.id, captured.id)
  assert.equal(meta.project, topic.project)
  assert.equal(meta.topic, topic.id)
  assert.equal(meta.sourceNode, 'local')
  assert.equal(meta.sourceCwd, src)
  assert.ok(meta.bytes > 0)
  assert.ok(meta.createdAt > 0 && meta.expiresAt > meta.createdAt)
  assert.ok(resolve(meta.filePath).startsWith(resolve(r.host.config.data, 'captures')))
  assert.equal(existsSync(meta.filePath), true)

  const diskSnapshot = JSON.parse(await readFile(meta.filePath, 'utf8')) as { id: string; data: string[] }
  assert.equal(diskSnapshot.id, captured.id)
  assert.ok(Array.isArray(diskSnapshot.data) && diskSnapshot.data.length >= 2)

  // Consume capture via prepare and verify both SQLite row and disk file are removed.
  const copy = await r.api('prepare', {
    topic: topic.id,
    id: captured.id,
    node: 'peer',
    cwd: targetDir,
    driver: 'demo',
  })
  assert.equal(await readFile(join(copy.cwd, 'payload.txt'), 'utf8'), `${sentinel}\nmodified`)
  assert.equal(existsSync(meta.filePath), false)
  const remainingRows = r.host.store.db.prepare('SELECT COUNT(*) AS n FROM captures').get() as { n: number }
  assert.equal(Number(remainingRows.n), 0)

  const transfers = await r.api<TransferRecord[]>('transfers')
  assert.equal(transfers.length, 1)
  assert.equal(transfers[0].state, 'verified')
  assert.equal(transfers[0].target, copy.id)
  assert.equal(transfers[0].targetPath, copy.cwd)
})

test('handoff P0: expired captures are garbage-collected from both disk and SQLite', async (t) => {
  const temp = await mkdtemp(join(tmpdir(), 'tycho-handoff-p0-gc-'))
  const src = join(temp, 'source')
  const targetDir = join(temp, 'target')
  await mkdir(src)
  await mkdir(targetDir)
  await writeFile(join(src, 'a.txt'), 'hello')
  initRepo(src)

  const peerSecret = randomUUID()
  const r = await rig(demoDrivers, src, { routes: [handoffRoute, maintenanceRoute], nodes: { peer: peerSecret } })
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
    await rm(temp, { recursive: true, force: true, maxRetries: 4 })
  })
  await until(() => r.host.hub.live.has('peer'))

  const topic = await r.create('gc-test')
  const first = await r.api<{ id: string }>('capture', { topic: topic.id, files: [] })
  const firstRow = r.host.store.db.prepare('SELECT id, snapshot_json FROM captures').get() as {
    id: string
    snapshot_json: string
  }
  const firstMeta = JSON.parse(firstRow.snapshot_json) as CaptureMetadata
  assert.equal(existsSync(firstMeta.filePath), true)

  // Re-capturing the exact same workspace state should replace the previous file without leaving orphans.
  await r.api('capture', { topic: topic.id, files: [] })
  assert.equal(existsSync(firstMeta.filePath), false)
  const secondRow = r.host.store.db.prepare('SELECT id, snapshot_json FROM captures').get() as {
    id: string
    snapshot_json: string
  }
  const secondMeta = JSON.parse(secondRow.snapshot_json) as CaptureMetadata
  assert.equal(existsSync(secondMeta.filePath), true)

  // Force expiry and invoke pruneExpiredCaptures directly.
  r.host.store.db.prepare('UPDATE captures SET expires = ? WHERE id = ?').run(Date.now() - 1000, secondRow.id)
  const pruned = pruneExpiredCaptures(r.host.store, r.host.config.data)
  assert.equal(pruned.removedRows, 1)
  assert.equal(pruned.removedFiles, 1)
  assert.equal(existsSync(secondMeta.filePath), false)
  assert.equal(
    Number((r.host.store.db.prepare('SELECT COUNT(*) AS n FROM captures').get() as { n: number }).n),
    0,
  )

  // Capture again, force expiry, and verify prepare rejects and prunes both DB row and file.
  const third = await r.api<{ id: string }>('capture', { topic: topic.id, files: [] })
  const thirdRow = r.host.store.db.prepare('SELECT id, snapshot_json FROM captures').get() as {
    id: string
    snapshot_json: string
  }
  const thirdMeta = JSON.parse(thirdRow.snapshot_json) as CaptureMetadata
  assert.equal(third.id, first.id)
  r.host.store.db.prepare('UPDATE captures SET expires = ? WHERE id = ?').run(Date.now() - 1000, thirdRow.id)

  await assert.rejects(
    r.api('prepare', { topic: topic.id, id: third.id, node: 'peer', cwd: targetDir, driver: 'demo' }),
    /重新预览/,
  )
  assert.equal(existsSync(thirdMeta.filePath), false)
  assert.deepEqual(await readdir(join(r.host.config.data, 'captures')), [])
})

test('handoff P0: deterministic prepare failure marks transfer failed and never blocks maintenance.drain()', async (t) => {
  const temp = await mkdtemp(join(tmpdir(), 'tycho-handoff-p0-fail-'))
  const src = join(temp, 'source')
  const targetDir = join(temp, 'target')
  await mkdir(src)
  await mkdir(targetDir)
  await writeFile(join(src, 'a.txt'), 'one')
  initRepo(src)

  const peerSecret = randomUUID()
  const r = await rig(demoDrivers, src, { routes: [handoffRoute, maintenanceRoute], nodes: { peer: peerSecret } })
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
    await rm(temp, { recursive: true, force: true, maxRetries: 4 })
  })
  await until(() => r.host.hub.live.has('peer'))

  const topic = await r.create('fail-drain')
  const captured = await r.api<{ id: string }>('capture', { topic: topic.id, files: [] })
  const row = r.host.store.db.prepare('SELECT snapshot_json FROM captures').get() as { snapshot_json: string }
  const meta = JSON.parse(row.snapshot_json) as CaptureMetadata

  // Remove the target directory on disk so the peer deterministically rejects prepare.
  await rm(targetDir, { recursive: true, force: true })

  await assert.rejects(
    r.api('prepare', { topic: topic.id, id: captured.id, node: 'peer', cwd: targetDir, driver: 'demo' }),
  )

  // Capture file must still be cleaned up in finally.
  assert.equal(existsSync(meta.filePath), false)
  assert.equal(r.host.store.countUnconfirmedTransfers(), 0)

  const transfers = await r.api<TransferRecord[]>('transfers')
  assert.equal(transfers.length, 1)
  assert.equal(transfers[0].state, 'failed')
  assert.equal(transfers[0].ambiguous, false)
  assert.ok(transfers[0].error && transfers[0].error.length > 0)

  // maintenance.drain() must succeed immediately with zero unconfirmed transfers.
  const drained = await r.api<{ paused: boolean; transfers: number }>('maintenance', { action: 'drain' })
  assert.equal(drained.paused, true)
  assert.equal(drained.transfers, 0)
  await r.api('maintenance', { action: 'resume' })
})

test('handoff P0: ambiguous disconnect keeps unconfirmed transfer and GET /api/transfers + POST /api/transfer/reconcile clear it for drain()', async (t) => {
  const temp = await mkdtemp(join(tmpdir(), 'tycho-handoff-p0-reconcile-'))
  const src = join(temp, 'source')
  const targetDir = join(temp, 'target')
  await mkdir(src)
  await mkdir(targetDir)
  await writeFile(join(src, 'a.txt'), 'one')
  initRepo(src)

  const peerSecret = randomUUID()
  const r = await rig(demoDrivers, src, { routes: [handoffRoute, maintenanceRoute], nodes: { 'peer-drop': peerSecret } })
  let realPeer: AgentNode | undefined
  t.after(async () => {
    if (realPeer) await realPeer.close()
    await r.close()
    await rm(temp, { recursive: true, force: true, maxRetries: 4 })
  })

  const topic = await r.create('reconcile-test')

  // Helper: attach a simulated peer that drops mid-flight as soon as inspect:prepare is sent.
  const connectDroppingPeer = () => {
    const link: Connection = {
      deliver: (packet) => {
        if (packet.type === 'inspect' && packet.op === 'prepare') {
          queueMicrotask(() => r.host.hub.disconnect('peer-drop', link))
        }
      },
      close: () => {},
    }
    r.host.hub.connect(
      {
        id: 'peer-drop',
        name: 'peer-drop',
        online: true,
        platform: process.platform,
        folders: [targetDir],
        drivers: [{ id: 'demo', label: 'demo' }],
      },
      link,
    )
  }

  // Scenario 1: mid-flight disconnect -> unconfirmed -> check on clean online target resolves to failed -> drain succeeds.
  connectDroppingPeer()
  const cap1 = await r.api<{ id: string }>('capture', { topic: topic.id, files: [] })
  await assert.rejects(
    r.api('prepare', { topic: topic.id, id: cap1.id, node: 'peer-drop', cwd: targetDir, driver: 'demo' }),
    /机器已断开/,
  )

  const unconfirmed1 = await r.api<TransferRecord[]>('transfers?state=unconfirmed')
  assert.equal(unconfirmed1.length, 1)
  assert.equal(unconfirmed1[0].state, 'unconfirmed')
  assert.equal(unconfirmed1[0].ambiguous, true)
  assert.ok(typeof unconfirmed1[0].createdAt === 'number')
  assert.equal(r.host.store.countUnconfirmedTransfers(), 1)

  // Maintenance status shows the unconfirmed transfer and cannot immediately reach paused=true.
  const maintBefore = await r.api<{ transfers: number }>('maintenance')
  assert.equal(maintBefore.transfers, 1)
  try {
    const drainResp = await r.api<{ paused?: boolean }>('maintenance', { action: 'drain' })
    assert.notEqual(drainResp.paused, true)
    await r.api('maintenance', { action: 'resume' })
  } catch {
    // 409 MAINTENANCE_BUSY is expected in 2-state drain.
  }

  // While target peer is offline, check reports offline cleanly without failing.
  const offlineCheck = await r.api<TransferRecord & { probe: TransferReconcileProbe }>('transfer/reconcile', {
    id: unconfirmed1[0].id,
    action: 'check',
  })
  assert.equal(offlineCheck.state, 'unconfirmed')
  assert.equal(offlineCheck.probe.online, false)

  // Bring real peer online with empty targetDir -> check deterministically resolves transfer to failed.
  realPeer = new AgentNode({
    id: 'peer-drop',
    secret: peerSecret,
    folders: [targetDir],
    drivers: demoDrivers,
    data: join(temp, 'peer-node'),
    url: r.base,
    name: 'peer-drop',
  }).start()
  await until(() => r.host.hub.live.has('peer-drop'))

  const onlineCheck = await r.api<TransferRecord & { probe: TransferReconcileProbe }>('transfer/reconcile', {
    id: unconfirmed1[0].id,
    action: 'check',
  })
  assert.equal(onlineCheck.state, 'failed')
  assert.equal(onlineCheck.probe.online, true)
  assert.deepEqual(onlineCheck.probe.candidateFolders, [])
  assert.equal(r.host.store.countUnconfirmedTransfers(), 0)

  const drained1 = await r.api<{ paused: boolean; transfers: number }>('maintenance', { action: 'drain' })
  assert.equal(drained1.paused, true)
  assert.equal(drained1.transfers, 0)
  await r.api('maintenance', { action: 'resume' })

  // Scenario 2: candidate tycho-* folder exists -> check stays unconfirmed -> explicit operator cancel clears it.
  await realPeer.close()
  realPeer = undefined
  await mkdir(join(targetDir, 'tycho-existing'))
  connectDroppingPeer()
  const cap2 = await r.api<{ id: string }>('capture', { topic: topic.id, files: [] })
  await assert.rejects(
    r.api('prepare', { topic: topic.id, id: cap2.id, node: 'peer-drop', cwd: targetDir, driver: 'demo' }),
    /机器已断开/,
  )
  const unconfirmed2 = await r.api<TransferRecord[]>('transfers?state=unconfirmed')
  assert.equal(unconfirmed2.length, 1)

  realPeer = new AgentNode({
    id: 'peer-drop',
    secret: peerSecret,
    folders: [targetDir],
    drivers: demoDrivers,
    data: join(temp, 'peer-node-2'),
    url: r.base,
    name: 'peer-drop',
  }).start()
  await until(() => r.host.hub.live.has('peer-drop'))

  const ambiguousCheck = await r.api<TransferRecord & { probe: TransferReconcileProbe }>('transfer/reconcile', {
    id: unconfirmed2[0].id,
    action: 'check',
  })
  assert.equal(ambiguousCheck.state, 'unconfirmed')
  assert.deepEqual(ambiguousCheck.probe.candidateFolders, ['tycho-existing'])

  const cancelled = await r.api<TransferRecord>('transfer/reconcile', {
    id: unconfirmed2[0].id,
    action: 'cancel',
    reason: 'operator verified and discarded copy',
  })
  assert.equal(cancelled.state, 'cancelled')
  assert.equal(cancelled.reconciledAction, 'cancel')
  assert.equal(cancelled.reconciledReason, 'operator verified and discarded copy')
  assert.ok(typeof cancelled.reconciledAt === 'number')

  // Reconciling an already resolved transfer must fail with 409.
  await assert.rejects(
    r.api('transfer/reconcile', { id: unconfirmed2[0].id, action: 'fail' }),
    /已处理/,
  )

  // Verify explicit 'fail' reconcile action and project/topic query filters.
  await realPeer.close()
  realPeer = undefined
  connectDroppingPeer()
  const cap3 = await r.api<{ id: string }>('capture', { topic: topic.id, files: [] })
  await assert.rejects(
    r.api('prepare', { topic: topic.id, id: cap3.id, node: 'peer-drop', cwd: targetDir, driver: 'demo' }),
    /机器已断开/,
  )
  const unconfirmed3 = await r.api<TransferRecord[]>(
    `transfers?project=${encodeURIComponent(topic.project)}&topic=${encodeURIComponent(topic.id)}&state=unconfirmed`,
  )
  assert.equal(unconfirmed3.length, 1)
  const failed = await r.api<TransferRecord>('transfer/reconcile', {
    id: unconfirmed3[0].id,
    action: 'fail',
    reason: 'operator confirmed target failed',
  })
  assert.equal(failed.state, 'failed')
  assert.equal(failed.reconciledAction, 'fail')
  assert.equal(failed.reconciledReason, 'operator confirmed target failed')

  const drained2 = await r.api<{ paused: boolean; transfers: number }>('maintenance', { action: 'drain' })
  assert.equal(drained2.paused, true)
  assert.equal(drained2.transfers, 0)
  await r.api('maintenance', { action: 'resume' })
})
