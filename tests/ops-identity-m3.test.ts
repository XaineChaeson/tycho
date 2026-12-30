import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import type { Machine } from '../src/contracts/api.ts'
import { route as inspectRoute } from '../src/host/routes/inspect.ts'
import { groups, keyOf } from '../src/modules/identity/groups.ts'
import * as identity from '../src/modules/identity/index.ts'
import * as mcp from '../src/modules/mcp.ts'
import { closeOpsStores } from '../src/modules/operations/execute.ts'
import * as ops from '../src/modules/operations/index.ts'
import { route as workRoute } from '../src/modules/work.ts'
import { AgentNode } from '../src/node/node.ts'
import { rig, until } from './rig.ts'

async function callMcp(base: string, token: string, name: string, args: Record<string, unknown> = {}) {
  const res = await fetch(`${base}/mcp`, {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
  })
  const body: any = await res.json()
  if (!res.ok || body.error || body.result?.isError) {
    throw new Error(body.result?.content?.[0]?.text ?? body.error?.message ?? 'mcp error')
  }
  return JSON.parse(body.result.content[0].text)
}

test('M3 operations: subdir cwd, UTF-8 output, bounded truncation, control_node cancel, paired_node_user & scoped GET', async (t) => {
  const peerSecret = randomUUID()
  const r = await rig([], undefined, {
    routes: [ops.route, mcp.route, workRoute],
    publicRoute: mcp.publicRoute,
    nodes: { target: peerSecret },
  })
  const rootDir = join(r.node.config.folders[0], 'target-root')
  const subDir = join(rootDir, 'nested', 'sub')
  await mkdir(subDir, { recursive: true })
  const peer = new AgentNode({
    url: r.base,
    id: 'target',
    name: 'Peer',
    secret: peerSecret,
    data: join(r.node.config.data, 'peer'),
    folders: [rootDir],
    drivers: [],
  }).start()
  const detachOps = ops.attach(r.host.hub)
  t.after(async () => {
    detachOps()
    closeOpsStores()
    await peer.close()
    await r.close()
  })
  await until(() => r.host.hub.live.has('target'))

  const projA = await r.api('project', { name: 'Alpha', mcp: true, machines: ['local', 'target'] })
  const projB = await r.api('project', { name: 'Beta', mcp: true })
  const tokA = (await r.api('mcp', { project: projA.id })).secret

  // 1. Subdirectory cwd within registered root works; parent escape rejected
  await assert.rejects(
    callMcp(r.base, tokA, 'exec_node', { machine_id: 'target', cwd: join(rootDir, '..'), request_id: 'esc', argv: [process.execPath, '-v'] }),
  )
  const subOp = await callMcp(r.base, tokA, 'exec_node', {
    machine_id: 'target',
    cwd: subDir,
    request_id: 'sub-utf8',
    command: process.platform === 'win32' ? "Write-Output '中文输出正常'" : "printf '中文输出正常\\n'",
  })
  const subRes = await r.api('operations', { id: subOp.operation_id, decision: 'approve' })
  assert.equal(subRes.state, 'completed')
  assert.equal(subRes.result.exit_code, 0)
  assert.match(subRes.result.stdout, /中文输出正常/)

  // 2. Bounded 256KB output buffer truncates cleanly (never kills with SIGKILL -> unknown!)
  const bigOp = await callMcp(r.base, tokA, 'exec_node', {
    machine_id: 'target',
    cwd: subDir,
    request_id: 'big-out',
    argv: [process.execPath, '-e', "process.stdout.write('A'.repeat(300*1024) + 'TAIL_MARKER')"],
  })
  const bigRes = await r.api('operations', { id: bigOp.operation_id, decision: 'approve' })
  assert.equal(bigRes.state, 'completed')
  assert.equal(bigRes.result.truncated, true)
  assert.ok(bigRes.result.stdout.endsWith('TAIL_MARKER'))
  assert.ok(Buffer.byteLength(bigRes.result.stdout, 'utf8') <= 256 * 1024)

  // 3. Scoped GET /api/operations hides stdout by default & filters by project + limit
  const defaultList = await r.api(`operations?project=${projA.id}&limit=2`)
  assert.equal(defaultList.length, 2)
  assert.equal(defaultList[0].result.stdout, undefined)
  const withOutput = await r.api(`operations?project=${projA.id}&limit=1&includeOutput=true`)
  assert.ok(withOutput[0].result.stdout.endsWith('TAIL_MARKER'))
  assert.equal((await r.api(`operations?project=${projB.id}`)).length, 0)

  // 4. control_node cancels a live running operation cleanly -> state 'cancelled'
  const slowOp = await callMcp(r.base, tokA, 'exec_node', {
    machine_id: 'target',
    cwd: subDir,
    request_id: 'slow-cancel',
    argv: [process.execPath, '-e', 'setTimeout(() => {}, 30000)'],
    timeout_ms: 25_000,
  })
  const approvePromise = r.api('operations', { id: slowOp.operation_id, decision: 'approve' })
  await until(() => r.host.store.needOperation<ops.Operation>(slowOp.operation_id).state === 'running')
  const ctrl = await callMcp(r.base, tokA, 'control_node', { operation_id: slowOp.operation_id, action: 'cancel' })
  assert.equal(ctrl.controlled, true)
  const cancelled = await approvePromise
  assert.equal(cancelled.state, 'cancelled')

  // 5. work_id / claim_id fence enforcement
  const work = await r.api('work', { project: projA.id, action: 'create', name: 'Fenced', text: 'do' })
  const claimed = await r.api('work', { project: projA.id, action: 'claim', id: work.id, clientInstance: 'cli-1' })
  await assert.rejects(
    callMcp(r.base, tokA, 'exec_node', {
      machine_id: 'target',
      cwd: subDir,
      request_id: 'bad-fence',
      argv: [process.execPath, '-v'],
      work_id: work.id,
      claim_id: 'wrong-claim',
    }),
  )
  const okFence = await callMcp(r.base, tokA, 'exec_node', {
    machine_id: 'target',
    cwd: subDir,
    request_id: 'good-fence',
    argv: [process.execPath, '-v'],
    work_id: work.id,
    claim_id: claimed.claimId,
  })
  assert.equal(okFence.state, 'pending')

  // 6. paired_node_user mismatch blocks execution until re-verified; restricted/none enforced
  r.host.store.putMeta('paired-node-user', 'target', {
    nodeId: 'target',
    user: 'different-os-user',
    platform: process.platform,
    accessMode: 'default_paired',
    verifiedAt: Date.now(),
  })
  await assert.rejects(
    callMcp(r.base, tokA, 'exec_node', { machine_id: 'target', cwd: subDir, request_id: 'mismatch', argv: [process.execPath, '-v'] }),
    /系统用户指纹已变化/,
  )
  // Re-verify with restricted mode -> explicit project Alpha allowed, wildcard Beta blocked
  await r.api('operations/node-access', { node: 'target', accessMode: 'restricted' })
  const tokB = (await r.api('mcp', { project: projB.id })).secret
  await assert.rejects(
    callMcp(r.base, tokB, 'exec_node', { machine_id: 'target', cwd: subDir, request_id: 'beta-rest', argv: [process.execPath, '-v'] }),
    /显式授权/,
  )
  const afterVerify = await callMcp(r.base, tokA, 'exec_node', {
    machine_id: 'target',
    cwd: subDir,
    request_id: 'alpha-ok',
    argv: [process.execPath, '-v'],
  })
  assert.equal(afterVerify.state, 'pending')
})

test('M3 identity: 0o600 managed API-key isolation, time-range tz usage, quota refresh & project login scope', async (t) => {
  const stubDriver = {
    id: 'codex-a',
    adapter: 'codex',
    label: 'Codex A',
    command: process.execPath,
    login: true,
    identity: 'id-hash-1',
    account: 'a***@example.com',
    usage: { input: 10, output: 20, window: '5h' },
    open: () => {
      throw new Error('unused')
    },
  }
  const quotaOnlyDriver = {
    id: 'claude-q',
    adapter: 'claude',
    label: 'Claude Quota',
    command: process.execPath,
    usage: { input: 5, output: 5 },
    open: () => {
      throw new Error('unused')
    },
  }
  const r = await rig([stubDriver, quotaOnlyDriver], undefined, { routes: [identity.route] })
  const detachIdentity = identity.attach(r.host.hub)
  t.after(async () => {
    detachIdentity()
    await r.close()
  })

  // 1. Managed API-key secret stored ONLY in 0o600 file under <hostData>/secrets/accounts/<ref>, NEVER in host.db
  const secretValue = 'sk-live-super-secret-value-987654321'
  const created = await r.api('accounts/managed', {
    name: 'Prod Gateway Key',
    adapter: 'codex',
    providerUrl: 'https://api.example.com/v1',
    apiKey: secretValue,
  })
  assert.equal(created.hasSecret, true)
  assert.ok(!JSON.stringify(created).includes(secretValue))
  const secretFile = join(r.host.config.data, 'secrets', 'accounts', created.secretRef)
  const rawCiphertext = (await readFile(secretFile, 'utf8')).trim()
  assert.ok(rawCiphertext.startsWith('v1:'), 'Managed API key must be AES-256-GCM encrypted at rest')
  assert.ok(!rawCiphertext.includes(secretValue), 'Raw API key must never be stored in plaintext on disk')
  assert.equal(await identity.readAccountSecret(r.host.config.data, created.secretRef), secretValue)
  r.host.store.checkpoint()
  const dbBytes = await readFile(join(r.host.config.data, 'host.db'))
  assert.ok(!dbBytes.includes(Buffer.from(secretValue, 'utf8')), 'raw API key must never appear in host.db')

  // Remove via HTTP POST { id, remove: true } removes both secret file and metadata
  await r.api('accounts/managed', { id: created.id, remove: true })
  assert.equal(existsSync(secretFile), false)
  assert.equal((await r.api('accounts/managed')).items.length, 0)

  // Also verify HTTP DELETE /api/accounts/managed removes secret file & DB row
  const created2 = await r.api('accounts/managed', { name: 'Second Key', adapter: 'claude', apiKey: 'sk-ant-second-secret-123456' })
  const secretFile2 = join(r.host.config.data, 'secrets', 'accounts', created2.secretRef)
  assert.equal(existsSync(secretFile2), true)
  const delRes = await fetch(`${r.base}/api/accounts/managed?id=${encodeURIComponent(created2.id)}`, {
    method: 'DELETE',
    headers: { 'x-tycho': '1', cookie: r.cookie },
    body: '{}',
  })
  assert.equal(delRes.status, 200)
  const delOut = await delRes.json()
  assert.deepEqual(delOut, { ok: true, id: created2.id, impact: { projects: [], topics: 0, isDefault: false } })
  assert.equal(existsSync(secretFile2), false)

  // 2. Time-range & timezone usage queries
  const proj = await r.api('project', { name: 'UsageProj', node: 'local', driver: 'codex-a', cwd: r.node.config.folders[0] })
  const topic = await r.api('topic', { project: proj.id })
  const t1 = Date.UTC(2026, 5, 10, 17, 0, 0) // 2026-06-11 01:00 in Asia/Shanghai, 2026-06-10 in UTC
  const t2 = Date.UTC(2026, 5, 12, 10, 0, 0)
  r.host.hub.record(topic.id, {
    type: 'end',
    state: 'completed',
    detail: { usage: { input_tokens: 100, output_tokens: 50 }, cost: 0.25 },
  })
  r.host.store.stmt('UPDATE events SET time = ? WHERE seq = ?').run(t1, r.host.hub.seq)
  r.host.hub.record(topic.id, {
    type: 'end',
    state: 'completed',
    detail: { usage: { input_tokens: 200, output_tokens: 80 }, cost: 0.5 },
  })
  r.host.store.stmt('UPDATE events SET time = ? WHERE seq = ?').run(t2, r.host.hub.seq)
  const shanghai = await r.api(`usage?from=${t1 - 1000}&to=${t1 + 1000}&tz=Asia/Shanghai&project=${proj.id}&account=codex-a`)
  assert.equal(shanghai.summary.turns, 1)
  assert.equal(shanghai.summary.input, 100)
  assert.equal(shanghai.byDay[0].day, '2026-06-11')
  const utc = await r.api(`usage?from=${t1 - 1000}&to=${t1 + 1000}&tz=UTC&project=${proj.id}`)
  assert.equal(utc.byDay[0].day, '2026-06-10')

  // 3. Login statuses, quota view & per-project pinned/allowlist scope
  assert.equal(identity.loginStatusOf(stubDriver), 'confirmed')
  assert.equal(identity.loginStatusOf(quotaOnlyDriver), 'quota_only')
  assert.equal(identity.loginStatusOf({ id: 'x', label: 'X', login: false }), 'signed_out')
  assert.equal(identity.loginStatusOf({ id: 'y', label: 'Y' }), 'unknown')

  const quota = await r.api('quota')
  assert.equal(quota.items.find((i: any) => i.driver === 'codex-a').status, 'confirmed')
  assert.equal(quota.items.find((i: any) => i.driver === 'claude-q').status, 'quota_only')

  await r.api('accounts/project-scope', {
    project: proj.id,
    allowlist: ['local:claude-q'],
    pinned: { node: 'local', driver: 'claude-q' },
  })
  assert.deepEqual(identity.preferred(r.host.hub, undefined, undefined, proj.id), { node: 'local', driver: 'claude-q' })

  const refreshed = await r.api('quota/refresh', { node: 'local' })
  assert.deepEqual(refreshed.refreshed, ['local'])
  assert.ok(refreshed.items.every((i: any) => typeof i.updatedAt === 'number'))
})

test('M3 inspector: skills sync/rollback wiring', async (t) => {
  const r = await rig([], undefined, { routes: [inspectRoute] })
  const skillTargetDir = await mkdtemp(join(tmpdir(), 'tycho-skill-proj-'))
  t.after(async () => {
    await rm(skillTargetDir, { recursive: true, force: true })
    await r.close()
  })

  // Skills sync + personal install preservation + rollback over Host -> Node Inspector
  const personalDir = join(skillTargetDir, 'my-personal')
  await mkdir(personalDir, { recursive: true })
  await writeFile(join(personalDir, 'SKILL.md'), 'personal-keep', 'utf8')

  const syncV1 = await r.api('skills/sync', {
    node: 'local',
    targetDirs: [skillTargetDir],
    bundles: [
      { slug: 'team-skill', revision: 'rev1', files: { 'SKILL.md': 'v1-content' } },
      { slug: 'my-personal', revision: 'rev1', files: { 'SKILL.md': 'should-not-overwrite' } },
    ],
  })
  assert.deepEqual(syncV1.installed, ['team-skill'])
  assert.deepEqual(syncV1.preservedPersonal, ['my-personal'])
  assert.equal(await readFile(join(personalDir, 'SKILL.md'), 'utf8'), 'personal-keep')

  const syncV2 = await r.api('skills/sync', {
    node: 'local',
    targetDirs: [skillTargetDir],
    bundles: [{ slug: 'team-skill', revision: 'rev2', files: { 'SKILL.md': 'v2-content' } }],
  })
  assert.deepEqual(syncV2.updated, ['team-skill'])
  assert.equal(await readFile(join(skillTargetDir, 'team-skill', 'SKILL.md'), 'utf8'), 'v2-content')

  const rolled = await r.api('skills/rollback', { node: 'local', slug: 'team-skill', targetDirs: [skillTargetDir] })
  assert.equal(rolled.restoredRevision, 'rev1')
  assert.equal(await readFile(join(skillTargetDir, 'team-skill', 'SKILL.md'), 'utf8'), 'v1-content')

  // /api/search respects clamped limit query parameter (1..100, default 100)
  const searchProj = r.host.hub.project({ name: 'SearchLimitProj', node: 'local', cwd: r.node.config.folders[0] })
  const searchTopic = r.host.store.putTopic({
    id: 'topic-search-limit',
    project: searchProj.id,
    name: 'SearchLimitTopic',
    node: 'local',
    driver: 'mock',
    cwd: r.node.config.folders[0]!,
    settings: {},
    updated: Date.now(),
  })
  for (let i = 1; i <= 5; i++) {
    r.host.hub.record(searchTopic.id, { type: 'user', id: `sl-${i}`, text: `SearchLimitNeedle entry ${i}` })
  }
  const limited = await r.api<unknown[]>('search?q=SearchLimitNeedle&limit=2')
  assert.equal(limited.length, 2)
  const clampedLow = await r.api<unknown[]>('search?q=SearchLimitNeedle&limit=0')
  assert.equal(clampedLow.length, 1)
  const defaultAll = await r.api<unknown[]>('search?q=SearchLimitNeedle')
  assert.equal(defaultAll.length, 5)
})

test('P1-3 identity groups: case-insensitive adapter & non-gateway identity normalization merges across machines', () => {
  assert.equal(keyOf('AGY', 'XAINECHAESON@GMAIL.COM'), keyOf(' agy ', ' xainechaeson@gmail.com '))
  assert.notEqual(
    keyOf('codex', 'gateway:["gw-A","https://A.example","openai"]'),
    keyOf('codex', 'gateway:["gw-a","https://a.example","openai"]'),
  )

  const makeNode = (id: string, driver: Machine['drivers'][number]): Machine => ({
    id,
    name: id,
    online: true,
    platform: 'linux',
    folders: ['/work'],
    drivers: [driver],
  })

  const grouped = groups([
    makeNode('win', {
      id: 'agy',
      adapter: 'agy',
      label: 'Antigravity',
      login: true,
      account: 'xainechaeson@gmail.com',
      identity: 'xainechaeson@gmail.com',
    }),
    makeNode('ubuntu', {
      id: 'agy',
      adapter: 'AGY',
      label: 'Antigravity',
      login: true,
      account: 'XAINECHAESON@GMAIL.COM',
      identity: '  XAINECHAESON@GMAIL.COM  ',
    }),
    makeNode('mac', {
      id: 'agy',
      adapter: 'agy',
      label: 'Antigravity',
      login: true,
      account: 'xainechaeson@gmail.com',
      identity: 'XaineChaeson@Gmail.com',
    }),
    makeNode('offline-signed-out', {
      id: 'agy',
      adapter: 'agy',
      label: 'Antigravity',
      login: false,
      identity: 'xainechaeson@gmail.com',
    }),
    makeNode('gw-a', {
      id: 'codex-gw-a',
      adapter: 'Codex',
      label: 'Codex GW A',
      login: true,
      gateway: { id: 'GW-Alpha', origin: 'https://gw.example/A', api: 'openai' },
    }),
    makeNode('gw-b', {
      id: 'codex-gw-b',
      adapter: 'codex',
      label: 'Codex GW B',
      login: true,
      gateway: { id: 'gw-alpha', origin: 'https://gw.example/A', api: 'openai' },
    }),
  ])

  const mergedAgy = grouped.find((g) => g.key === keyOf('agy', 'xainechaeson@gmail.com'))
  assert.ok(mergedAgy, 'Case-variant AGY identities must merge into one identity group')
  assert.equal(mergedAgy.adapter, 'agy')
  assert.equal(mergedAgy.identity, 'xainechaeson@gmail.com')
  assert.deepEqual(
    mergedAgy.members.map((m) => m.node.id),
    ['win', 'ubuntu', 'mac'],
  )
  // Signed-out machine stays isolated; case-distinct gateway IDs stay distinct
  assert.equal(grouped.length, 4)
})
