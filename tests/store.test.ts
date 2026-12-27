import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { AuthManager } from '../src/host/auth.ts'
import { Hub } from '../src/host/hub.ts'
import { route as inspectRoute } from '../src/host/routes/inspect.ts'
import { Host } from '../src/host/server.ts'
import { HOST_SCHEMA_VERSION } from '../src/store/schema.ts'
import { Store, openNodeStore, openOpsStore } from '../src/store/store.ts'

test('relational schema version, SAVEPOINT nested rollback, isolated post-commit hooks and FTS5 search', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'tycho-store-'))
  const store = new Store(join(dir, 'host.db'))
  const nodeStore = openNodeStore(join(dir, 'node.db'))
  const opsStore = openOpsStore(join(dir, 'ops.db'))
  t.after(async () => {
    store.close()
    nodeStore.close()
    opsStore.close()
    await rm(dir, { recursive: true, force: true, maxRetries: 4 })
  })

  // 1. Versioned relational schema (zero legacy KV `record` table)
  const version = Number((store.db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version)
  assert.equal(version, HOST_SCHEMA_VERSION)
  const recordTable = store.db.prepare("SELECT name FROM sqlite_schema WHERE type='table' AND name='record'").get()
  assert.equal(recordTable, undefined)

  // 2. SAVEPOINT nested rollback preserves outer transaction and discards inner after() hooks
  const fired: string[] = []
  store.write(() => {
    store.putProject({ id: 'outer-proj', name: 'Outer' })
    store.after(() => fired.push('outer-1'))
    assert.throws(() => {
      store.write(() => {
        store.putProject({ id: 'inner-proj', name: 'Inner' })
        store.after(() => fired.push('inner-should-not-fire'))
        throw new Error('inner-boom')
      })
    }, /inner-boom/)
    store.after(() => {
      fired.push('throwing-listener')
      throw new Error('listener-boom')
    })
    store.after(() => fired.push('outer-2-still-runs'))
  })
  assert.ok(store.getProject('outer-proj'))
  assert.equal(store.getProject('inner-proj'), undefined)
  assert.deepEqual(fired, ['outer-1', 'throwing-listener', 'outer-2-still-runs'])

  // 3. FTS5 trigram (>=3 chars) + short CJK (<3 chars) search on events
  store.insertEntryEvent('t1', { type: 'user', text: '交接核对记录与AlphaBeta关键词' }, Date.now(), 's1')
  store.insertEntryEvent('t1', { type: 'progress', text: '交接核对进度不应命中搜索' }, Date.now(), 's2')
  store.insertEntryEvent('t1', { type: 'answer', text: '最终答复：已完成验证' }, Date.now(), 's3')
  assert.equal(store.searchEvents('交接核对').length, 1)
  assert.equal(store.searchEvents('AlphaBeta').length, 1)
  assert.equal(store.searchEvents('核对').length, 1)
  assert.equal(store.searchEvents('验证').length, 1)

  // 4. WAL checkpoint succeeds cleanly
  store.checkpoint()

  // 5. NodeStore & OpsStore use dedicated schemas without `record`
  assert.equal(
    nodeStore.db.prepare("SELECT name FROM sqlite_schema WHERE type='table' AND name='record'").get(),
    undefined,
  )
  assert.equal(
    opsStore.db.prepare("SELECT name FROM sqlite_schema WHERE type='table' AND name='record'").get(),
    undefined,
  )
})

test('AuthManager rejects malformed Origin with 403 and /api/inbox skips orphaned pending requests safely', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'tycho-auth-'))
  const secret = randomUUID()
  const host = new Host({ data: dir, secret, nodes: {}, routes: [inspectRoute] })
  t.after(async () => {
    await host.close()
    await rm(dir, { recursive: true, force: true, maxRetries: 4 })
  })
  const url = await host.listen()

  // Malformed Origin must be 403 (not 500)
  const badOrigin = await fetch(`${url}/api/login`, {
    method: 'POST',
    headers: { 'X-Tycho': '1', Origin: 'null' },
    body: JSON.stringify({ secret }),
  })
  assert.equal(badOrigin.status, 403)

  // Valid login + orphaned pending request does not crash /api/inbox
  const login = await fetch(`${url}/api/login`, {
    method: 'POST',
    headers: { 'X-Tycho': '1' },
    body: JSON.stringify({ secret }),
  })
  assert.equal(login.status, 200)
  const cookie = login.headers.get('set-cookie')!.split(';')[0]

  const hub = new Hub(host.store)
  const project = hub.project({ name: 'InboxTest' })
  host.store.putPendingRequest({ topic: project.id, request: 'orphan-req-without-event' })
  const inboxRes = await fetch(`${url}/api/inbox`, { headers: { cookie } })
  assert.equal(inboxRes.status, 200)
  assert.deepEqual(await inboxRes.json(), [])

  // Direct unit check on AuthManager
  const auth = new AuthManager(secret, {})
  assert.throws(() => auth.verifyConsoleSecret('wrong-secret-000000'), { status: 401 })
})
