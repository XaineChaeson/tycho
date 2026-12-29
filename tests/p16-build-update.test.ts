import assert from 'node:assert/strict'
import { createHash, randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { gunzipSync, gzipSync } from 'node:zlib'
import { WebSocket } from 'ws'
import { buildWeb } from '../build.ts'
import { Fault } from '../src/contracts/errors.ts'
import type { ToHost, ToNode } from '../src/contracts/protocol.ts'
import {
  buildHostNodeBundle,
  clearNodeBundleCache,
  formatManualNodeUpdateCommand,
  type NodeBundlePayload,
} from '../src/host/node-bundle.ts'
import { Host } from '../src/host/server.ts'
import { AgentNode } from '../src/node/node.ts'
import { applyNodeSelfUpdate } from '../src/node/self-update.ts'
import {
  canSelfUpdateRoot,
  clearBuildIdCaches,
  computeCodeBuildId,
  computeWebBuildId,
  DEFAULT_APP_ROOT,
  getCachedCodeBuildId,
} from '../src/util/build-id.ts'

async function login(base: string, secret: string): Promise<string> {
  const res = await fetch(`${base}/api/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-tycho': '1' },
    body: JSON.stringify({ secret }),
  })
  assert.equal(res.status, 200)
  await res.text()
  return res.headers.get('set-cookie')!.split(';')[0]!
}

async function reqJson(
  method: 'GET' | 'POST',
  url: string,
  cookie: string,
  body?: unknown,
): Promise<{ status: number; data: any }> {
  const headers: Record<string, string> =
    method === 'GET' ? { cookie } : { cookie, 'content-type': 'application/json', 'x-tycho': '1' }
  const res = await fetch(url, {
    method,
    headers,
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  })
  return { status: res.status, data: await res.json().catch(() => null) }
}

async function waitFor<T>(probe: () => T | Promise<T>, timeoutMs = 4_000): Promise<NonNullable<T>> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const val = await probe()
    if (val) return val as NonNullable<T>
    await delay(15)
  }
  assert.fail('timed out waiting for condition')
}

async function createSampleAppRoot(
  root: string,
  opts: {
    eol?: '\n' | '\r\n'
    marker: string
    deps?: Record<string, string>
    extraRuntimeFile?: { rel: string; content: string }
    includeExcludedNoise?: boolean
    includeGit?: boolean
  },
): Promise<void> {
  const eol = opts.eol ?? '\n'
  const deps = opts.deps ?? { ws: '^8.23.4', yaml: '^2.9.1' }
  await mkdir(join(root, 'src', 'util'), { recursive: true })
  await mkdir(join(root, 'src', 'node'), { recursive: true })
  await writeFile(
    join(root, 'package.json'),
    JSON.stringify({ name: 'tycho-test-app', version: '3.0.0', dependencies: deps }, null, 2).replace(/\n/g, eol) + eol,
  )
  await writeFile(join(root, 'main.ts'), `export const ENTRY = ${JSON.stringify(opts.marker)}${eol}`)
  await writeFile(
    join(root, 'src', 'util', 'marker.ts'),
    `export const MARKER = ${JSON.stringify(opts.marker)}${eol}export const LINE2 = 'ok'${eol}`,
  )
  await writeFile(join(root, 'src', 'node', 'runtime.ts'), `export const NODE_TAG = ${JSON.stringify(opts.marker)}${eol}`)
  if (opts.extraRuntimeFile) {
    const full = join(root, ...opts.extraRuntimeFile.rel.split('/'))
    await mkdir(join(full, '..'), { recursive: true })
    await writeFile(full, opts.extraRuntimeFile.content.replace(/\n/g, eol))
  }
  if (opts.includeExcludedNoise) {
    await mkdir(join(root, 'src', 'web'), { recursive: true })
    await mkdir(join(root, 'dist'), { recursive: true })
    await mkdir(join(root, 'secrets'), { recursive: true })
    await mkdir(join(root, 'node_modules', 'fake-pkg'), { recursive: true })
    await writeFile(join(root, 'src', 'web', 'App.tsx'), `export const UI = ${JSON.stringify(opts.marker + '-ui')}\n`)
    await writeFile(join(root, 'dist', 'app.js'), 'console.log("built")\n')
    await writeFile(join(root, 'secrets', 'passphrase'), 'super-secret-do-not-bundle\n')
    await writeFile(join(root, '.env'), 'API_KEY=secret-env-value\n')
    await writeFile(join(root, 'node_modules', 'fake-pkg', 'index.ts'), 'export const dep = 1\n')
  }
  if (opts.includeGit) {
    await mkdir(join(root, '.git'), { recursive: true })
    await writeFile(join(root, '.git', 'HEAD'), 'ref: refs/heads/main\n')
  }
}

test('P16-1: computeCodeBuildId normalizes CRLF vs LF identically and excludes web/dist/secrets/node_modules/symlinks', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'tycho-p16-hash-'))
  t.after(async () => rm(dir, { recursive: true, force: true, maxRetries: 6 }))

  const lfRoot = join(dir, 'lf')
  const crlfRoot = join(dir, 'crlf')
  await createSampleAppRoot(lfRoot, { eol: '\n', marker: 'same-v1', includeExcludedNoise: false })
  await createSampleAppRoot(crlfRoot, { eol: '\r\n', marker: 'same-v1', includeExcludedNoise: true, includeGit: true })

  // Best-effort symlink check (some Windows policies restrict file symlinks without Developer Mode)
  let createdSymlink = false
  try {
    await writeFile(join(dir, 'outside-secret.ts'), 'export const SECRET = "leak"\n')
    await symlink(join(dir, 'outside-secret.ts'), join(crlfRoot, 'src', 'util', 'linked.ts'))
    createdSymlink = true
  } catch {
    // skip symlink assertion if OS disallows unprivileged symlinks
  }

  const lfInfo = computeCodeBuildId(lfRoot)
  const crlfInfo = computeCodeBuildId(crlfRoot)
  assert.match(lfInfo.buildId, /^[a-f0-9]{16}$/)
  assert.equal(lfInfo.buildId, crlfInfo.buildId, 'CRLF and LF trees with excluded noise must hash identically')
  assert.equal(lfInfo.packageDepsHash, crlfInfo.packageDepsHash)
  assert.equal(lfInfo.fileCount, crlfInfo.fileCount)

  // Key order in package.json dependencies must also produce identical packageDepsHash
  await writeFile(
    join(lfRoot, 'package.json'),
    JSON.stringify({ name: 'tycho-test-app', version: '3.0.0', dependencies: { yaml: '^2.9.1', ws: '^8.23.4' } }, null, 2) + '\n',
  )
  assert.equal(computeCodeBuildId(lfRoot).packageDepsHash, crlfInfo.packageDepsHash)

  // Modifying runtime code changes buildId
  await writeFile(join(lfRoot, 'src', 'util', 'marker.ts'), 'export const MARKER = "changed-v2"\n')
  assert.notEqual(computeCodeBuildId(lfRoot).buildId, crlfInfo.buildId)

  // canSelfUpdateRoot blocks .git unless TYCHO_ALLOW_DEV_SELF_UPDATE=1, and blocks TYCHO_DISABLE_SELF_UPDATE=1
  assert.equal(canSelfUpdateRoot(lfRoot), true)
  assert.equal(canSelfUpdateRoot(crlfRoot), false, '.git dev repo must disable self-update by default')

  const prevAllow = process.env.TYCHO_ALLOW_DEV_SELF_UPDATE
  const prevDisable = process.env.TYCHO_DISABLE_SELF_UPDATE
  try {
    process.env.TYCHO_ALLOW_DEV_SELF_UPDATE = '1'
    assert.equal(canSelfUpdateRoot(crlfRoot), true)
    process.env.TYCHO_DISABLE_SELF_UPDATE = '1'
    assert.equal(canSelfUpdateRoot(lfRoot), false)
    assert.equal(canSelfUpdateRoot(crlfRoot), false)
  } finally {
    if (prevAllow === undefined) delete process.env.TYCHO_ALLOW_DEV_SELF_UPDATE
    else process.env.TYCHO_ALLOW_DEV_SELF_UPDATE = prevAllow
    if (prevDisable === undefined) delete process.env.TYCHO_DISABLE_SELF_UPDATE
    else process.env.TYCHO_DISABLE_SELF_UPDATE = prevDisable
  }

  if (createdSymlink) {
    const bundle = buildHostNodeBundle(crlfRoot)
    const unpacked = JSON.parse(gunzipSync(bundle.gzipBytes).toString('utf8')) as NodeBundlePayload
    assert.equal(unpacked.files.some((f) => f.path.includes('linked.ts')), false, 'symlinks must never enter bundle')
  }
})

test('P16-2: buildWeb() injects matching <meta name="tycho-build"> into index.html and asset-manifest.json', async (t) => {
  const outDir = await mkdtemp(join(tmpdir(), 'tycho-p16-webbuild-'))
  t.after(async () => rm(outDir, { recursive: true, force: true, maxRetries: 6 }))

  const manifest = await buildWeb(outDir)
  assert.ok(manifest.buildId, 'AssetManifest must include buildId')
  assert.match(manifest.buildId, /^[a-f0-9]{16}$/)

  const manifestDisk = JSON.parse(await readFile(join(outDir, 'asset-manifest.json'), 'utf8'))
  assert.equal(manifestDisk.buildId, manifest.buildId)

  const html = await readFile(join(outDir, 'index.html'), 'utf8')
  const metaMatch = html.match(/<meta\s+name="tycho-build"\s+content="([a-f0-9]{16})"\s*\/>/)
  assert.ok(metaMatch, 'dist/index.html must include <meta name="tycho-build" content="..." />')
  assert.equal(metaMatch[1], manifest.buildId)
  assert.ok(html.indexOf(metaMatch[0]) < html.indexOf('</head>'), 'meta tag must appear before </head>')

  // computeWebBuildId reads manifest.buildId AND falls back to app.js + app.css if manifest removed
  assert.equal(computeWebBuildId(outDir), manifest.buildId)
  await rm(join(outDir, 'asset-manifest.json'))
  const fallbackId = computeWebBuildId(outDir)
  assert.ok(fallbackId && /^[a-f0-9]{16}$/.test(fallbackId))
})

test('P16-3: GET /api/node/bundle enforces strict node auth (static + paired) and leaks zero secrets/dist/node_modules', async (t) => {
  clearNodeBundleCache()
  const dir = await mkdtemp(join(tmpdir(), 'tycho-p16-bundle-'))
  const hostApp = join(dir, 'host-app')
  const assetsDir = join(dir, 'dist')
  await createSampleAppRoot(hostApp, { marker: 'host-v2', includeExcludedNoise: true, includeGit: true })
  await mkdir(assetsDir, { recursive: true })
  await writeFile(
    join(assetsDir, 'asset-manifest.json'),
    JSON.stringify({ version: 1, buildId: 'abcdef0123456789', files: {} }),
  )

  const secret = randomBytes(24).toString('hex')
  const staticNodeSecret = randomBytes(24).toString('hex')
  const host = new Host({
    data: join(dir, 'host-data'),
    secret,
    nodes: { 'static-node': staticNodeSecret },
    appRoot: hostApp,
    assets: assetsDir,
  })
  const base = await host.listen()
  t.after(async () => {
    await host.close()
    await rm(dir, { recursive: true, force: true, maxRetries: 6 })
  })

  // /api/health exposes non-secret buildId & webBuildId
  const healthRes = await fetch(`${base}/api/health`)
  assert.equal(healthRes.status, 200)
  const health = await healthRes.json()
  assert.equal(health.buildId, computeCodeBuildId(hostApp).buildId)
  assert.equal(health.webBuildId, 'abcdef0123456789')

  // Reject unauthenticated, wrong token, missing X-Tycho-Node, mismatched X-Tycho-Node, and browser cookie
  const cookie = await login(base, secret)
  assert.equal((await fetch(`${base}/api/node/bundle`)).status, 401)
  assert.equal((await fetch(`${base}/api/node/bundle`, { headers: { cookie } })).status, 401)
  assert.equal(
    (await fetch(`${base}/api/node/bundle`, {
      headers: { authorization: 'Bearer wrong-token-000000000000', 'x-tycho-node': 'static-node' },
    })).status,
    401,
  )
  assert.equal(
    (await fetch(`${base}/api/node/bundle`, {
      headers: { authorization: `Bearer ${staticNodeSecret}` },
    })).status,
    401,
  )
  assert.equal(
    (await fetch(`${base}/api/node/bundle`, {
      headers: { authorization: `Bearer ${staticNodeSecret}`, 'x-tycho-node': 'other-node' },
    })).status,
    401,
  )

  // Pair a dynamic node via 6-digit admission and verify paired node auth gets 200
  const admitRes = await fetch(`${base}/api/admissions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ kind: 'node', nodeId: 'paired-node', nodeName: 'Paired Box' }),
  })
  const admit = await admitRes.json()
  await reqJson('POST', `${base}/api/admissions/decide`, cookie, {
    id: admit.id,
    decision: 'approve',
    nodeId: 'paired-node',
  })
  const claimRes = await fetch(`${base}/api/admissions/claim`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ id: admit.id, code: admit.code }),
  })
  const claimed = await claimRes.json()
  assert.equal(claimed.nodeId, 'paired-node')

  const bundleRes = await fetch(`${base}/api/node/bundle`, {
    headers: { authorization: `Bearer ${claimed.secret}`, 'x-tycho-node': 'paired-node' },
  })
  assert.equal(bundleRes.status, 200)
  assert.equal(bundleRes.headers.get('content-type'), 'application/gzip')
  assert.equal(bundleRes.headers.get('cache-control'), 'no-store')
  const expectedBuildId = computeCodeBuildId(hostApp).buildId
  assert.equal(bundleRes.headers.get('x-tycho-build-id'), expectedBuildId)

  const gzipBytes = Buffer.from(await bundleRes.arrayBuffer())
  const actualSha = createHash('sha256').update(gzipBytes).digest('hex')
  assert.equal(bundleRes.headers.get('x-tycho-bundle-sha256'), actualSha)

  const rawJson = gunzipSync(gzipBytes).toString('utf8')
  const parsed = JSON.parse(rawJson) as NodeBundlePayload
  assert.equal(parsed.v, 1)
  assert.equal(parsed.buildId, expectedBuildId)
  assert.equal(rawJson.includes('super-secret-do-not-bundle'), false)
  assert.equal(rawJson.includes('secret-env-value'), false)
  for (const f of parsed.files) {
    assert.equal(f.path.startsWith('src/web/'), false, `must not bundle ${f.path}`)
    assert.equal(f.path.startsWith('dist/'), false, `must not bundle ${f.path}`)
    assert.equal(f.path.startsWith('secrets/'), false, `must not bundle ${f.path}`)
    assert.equal(f.path.startsWith('node_modules/'), false, `must not bundle ${f.path}`)
    assert.equal(f.path.startsWith('.git/'), false, `must not bundle ${f.path}`)
    assert.equal(f.path, f.path.replaceAll('\\', '/'))
  }
})

test('P16-4: End-to-end POST /api/machines/update downloads, verifies, atomically swaps files, restarts after reply, and clears buildOutdated', async (t) => {
  clearNodeBundleCache()
  const dir = await mkdtemp(join(tmpdir(), 'tycho-p16-e2e-'))
  const hostApp = join(dir, 'host-app')
  const nodeApp = join(dir, 'node-app')
  const workDir = join(dir, 'work')
  const nodeData = join(dir, 'node-data')
  await mkdir(workDir, { recursive: true })
  await mkdir(nodeData, { recursive: true })

  await createSampleAppRoot(hostApp, {
    marker: 'release-v2',
    extraRuntimeFile: { rel: 'src/util/new-feature.ts', content: 'export const FEATURE = "p16"\n' },
  })
  await createSampleAppRoot(nodeApp, {
    marker: 'release-v1',
    extraRuntimeFile: { rel: 'src/util/obsolete.ts', content: 'export const OLD = true\n' },
  })
  // Simulate installed node_modules alongside nodeApp that must remain untouched
  await mkdir(join(nodeApp, 'node_modules', 'kept-dep'), { recursive: true })
  await writeFile(join(nodeApp, 'node_modules', 'kept-dep', 'index.js'), 'module.exports = 42\n')

  const v1BuildId = computeCodeBuildId(nodeApp).buildId
  const v2BuildId = computeCodeBuildId(hostApp).buildId
  assert.notEqual(v1BuildId, v2BuildId)

  const secret = randomBytes(24).toString('hex')
  const nodeSecret = randomBytes(24).toString('hex')
  const host = new Host({
    data: join(dir, 'host-data'),
    secret,
    nodes: { 'mac-node': nodeSecret },
    appRoot: hostApp,
  })
  const base = await host.listen()
  let node1: AgentNode | undefined
  let node2: AgentNode | undefined
  t.after(async () => {
    await node2?.close()
    await node1?.close()
    await host.close()
    await rm(dir, { recursive: true, force: true, maxRetries: 6 })
  })

  let restartCalledAt = 0
  let responseReceivedAt = 0
  node1 = new AgentNode({
    id: 'mac-node',
    name: 'M5 Mac',
    data: nodeData,
    folders: [workDir],
    drivers: [],
    url: base,
    secret: nodeSecret,
    appRoot: nodeApp,
    onSelfUpdateRestart: async () => {
      restartCalledAt = Date.now()
      await node1?.close()
    },
  }).start()

  await waitFor(() => host.hub.live.has('mac-node') && Boolean(node1?.hostWelcome))
  assert.equal(node1.hostWelcome?.buildId, v2BuildId)
  assert.equal(node1.hostWelcome?.buildMismatch, true)

  const cookie = await login(base, secret)
  const stBefore = await reqJson('GET', `${base}/api/state`, cookie)
  assert.equal(stBefore.status, 200)
  assert.equal(stBefore.data.hostBuild.buildId, v2BuildId)
  const macBefore = stBefore.data.nodes.find((n: any) => n.id === 'mac-node')
  assert.equal(macBefore.buildId, v1BuildId)
  assert.equal(macBefore.buildOutdated, true)
  assert.equal(macBefore.canSelfUpdate, true)

  // Trigger 1-click remote self-update
  const updRes = await reqJson('POST', `${base}/api/machines/update`, cookie, { node: 'mac-node' })
  responseReceivedAt = Date.now()
  assert.equal(updRes.status, 200)
  assert.deepEqual(updRes.data, {
    ok: true,
    node: 'mac-node',
    previousBuildId: v1BuildId,
    appliedBuildId: v2BuildId,
    restarting: true,
  })
  assert.equal(restartCalledAt, 0, 'onSelfUpdateRestart must fire AFTER the result packet is flushed to Host')

  // Wait for deferred restart callback (~350ms) and node disconnect
  await waitFor(() => restartCalledAt > 0 && !host.hub.live.has('mac-node'))
  assert.ok(restartCalledAt >= responseReceivedAt, 'restart must happen after Host received result')

  // Verify atomic swap on disk: updated to v2, obsolete file removed, node_modules preserved, no temp dirs left
  assert.equal(computeCodeBuildId(nodeApp).buildId, v2BuildId)
  assert.equal(existsSync(join(nodeApp, 'src', 'util', 'new-feature.ts')), true)
  assert.equal(existsSync(join(nodeApp, 'src', 'util', 'obsolete.ts')), false)
  assert.equal(existsSync(join(nodeApp, 'node_modules', 'kept-dep', 'index.js')), true)
  const rootEntries = await readdir(nodeApp)
  assert.equal(rootEntries.some((n) => n.startsWith('.self-update-') || n === 'install.lock'), false)

  // Simulate supervisor restarting node process on updated nodeApp
  node2 = new AgentNode({
    id: 'mac-node',
    name: 'M5 Mac',
    data: nodeData,
    folders: [workDir],
    drivers: [],
    url: base,
    secret: nodeSecret,
    appRoot: nodeApp,
    onSelfUpdateRestart: async () => {},
  }).start()

  await waitFor(() => host.hub.live.has('mac-node') && node2?.hostWelcome?.buildMismatch === false)
  const stAfter = await reqJson('GET', `${base}/api/state`, cookie)
  const macAfter = stAfter.data.nodes.find((n: any) => n.id === 'mac-node')
  assert.equal(macAfter.buildId, v2BuildId)
  assert.equal(macAfter.buildOutdated, false)
  assert.equal(macAfter.canSelfUpdate, true)

  // Re-running update on already-current node returns alreadyCurrent: true cleanly
  const alreadyRes = await reqJson('POST', `${base}/api/machines/update`, cookie, { node: 'mac-node' })
  assert.equal(alreadyRes.status, 200)
  assert.deepEqual(alreadyRes.data, {
    ok: true,
    node: 'mac-node',
    alreadyCurrent: true,
    appliedBuildId: v2BuildId,
  })

  // Dynamic Host code upgrade immediately flips buildOutdated to true without node reconnect
  await writeFile(join(hostApp, 'src', 'util', 'marker.ts'), 'export const MARKER = "release-v3"\n')
  const v3BuildId = computeCodeBuildId(hostApp).buildId
  assert.notEqual(v3BuildId, v2BuildId)
  const stAfterHostUpgrade = await reqJson('GET', `${base}/api/state`, cookie)
  assert.equal(stAfterHostUpgrade.data.hostBuild.buildId, v3BuildId)
  const macAfterHostUpgrade = stAfterHostUpgrade.data.nodes.find((n: any) => n.id === 'mac-node')
  assert.equal(macAfterHostUpgrade.buildId, v2BuildId)
  assert.equal(macAfterHostUpgrade.buildOutdated, true)
})

test('P16-5: Security & failure guards (tampered SHA, deps changed, .git dev repo, inflight, busy, legacy node)', async (t) => {
  clearNodeBundleCache()
  const dir = await mkdtemp(join(tmpdir(), 'tycho-p16-guards-'))
  const hostApp = join(dir, 'host-app')
  const nodeApp = join(dir, 'node-app')
  const devApp = join(dir, 'dev-app')
  const workDir = join(dir, 'work')
  await mkdir(workDir, { recursive: true })

  await createSampleAppRoot(hostApp, { marker: 'host-v2', deps: { ws: '^8.23.4', yaml: '^2.9.1' } })
  await createSampleAppRoot(nodeApp, { marker: 'node-v1', deps: { ws: '^8.23.4', yaml: '^2.9.1' } })
  await createSampleAppRoot(devApp, { marker: 'dev-v1', includeGit: true })

  const secret = randomBytes(24).toString('hex')
  const nodeSecret = randomBytes(24).toString('hex')
  const legacySecret = randomBytes(24).toString('hex')
  const devSecret = randomBytes(24).toString('hex')

  const host = new Host({
    data: join(dir, 'host-data'),
    secret,
    nodes: { 'live-node': nodeSecret, 'legacy-node': legacySecret, 'dev-node': devSecret },
    appRoot: hostApp,
  })
  const base = await host.listen()
  const node = new AgentNode({
    id: 'live-node',
    name: 'Live Box',
    data: join(dir, 'live-data'),
    folders: [workDir],
    drivers: [],
    url: base,
    secret: nodeSecret,
    appRoot: nodeApp,
    onSelfUpdateRestart: async () => {},
  }).start()
  const devNode = new AgentNode({
    id: 'dev-node',
    name: 'Dev Box',
    data: join(dir, 'dev-data'),
    folders: [workDir],
    drivers: [],
    url: base,
    secret: devSecret,
    appRoot: devApp,
    onSelfUpdateRestart: async () => {},
  }).start()

  const wsUrl = base.replace(/^http/, 'ws') + '/link'
  const legacyWs = new WebSocket(wsUrl, { headers: { authorization: `Bearer ${legacySecret}` } })
  t.after(async () => {
    legacyWs.terminate()
    await node.close()
    await devNode.close()
    await host.close()
    await rm(dir, { recursive: true, force: true, maxRetries: 6 })
  })

  await once(legacyWs, 'open')
  let legacyWelcome: Extract<ToNode, { type: 'welcome' }> | undefined
  legacyWs.on('message', (raw) => {
    const pkt = JSON.parse(raw.toString()) as ToNode
    if (pkt.type === 'welcome') legacyWelcome = pkt
  })
  // Legacy pre-Phase-16 node omits hello.buildId and canSelfUpdate
  legacyWs.send(
    JSON.stringify({
      type: 'hello',
      version: '3.0.0',
      protocolVersion: 1,
      machine: {
        id: 'legacy-node',
        name: 'M5 Legacy',
        online: true,
        platform: 'darwin',
        folders: [workDir],
        drivers: [],
      },
    } satisfies ToHost),
  )

  await waitFor(
    () => host.hub.live.has('live-node') && host.hub.live.has('dev-node') && host.hub.live.has('legacy-node') && Boolean(legacyWelcome),
  )
  assert.equal(legacyWelcome?.buildMismatch, true)

  const cookie = await login(base, secret)
  const st = await reqJson('GET', `${base}/api/state`, cookie)
  const legacyState = st.data.nodes.find((n: any) => n.id === 'legacy-node')
  assert.equal(legacyState.buildId, undefined)
  assert.equal(legacyState.buildOutdated, true, 'legacy node without buildId must show buildOutdated: true')
  assert.equal(legacyState.canSelfUpdate, false)

  const devState = st.data.nodes.find((n: any) => n.id === 'dev-node')
  assert.equal(devState.buildOutdated, true)
  assert.equal(devState.canSelfUpdate, false, '.git dev repo must report canSelfUpdate: false')

  // Guard 1: legacy node -> 409 NODE_SELF_UPDATE_UNSUPPORTED with OS-tailored manualCommand matching Machine.manualUpdateCommand
  const legacyUpd = await reqJson('POST', `${base}/api/machines/update`, cookie, { node: 'legacy-node' })
  assert.equal(legacyUpd.status, 409)
  assert.equal(legacyUpd.data.code, 'NODE_SELF_UPDATE_UNSUPPORTED')
  assert.equal(legacyUpd.data.detail.os, 'darwin')
  assert.equal(legacyState.manualUpdateCommand, legacyUpd.data.detail.manualCommand)
  assert.equal(legacyState.manualUpdateCommand, formatManualNodeUpdateCommand('darwin'))
  assert.ok(String(legacyUpd.data.detail.manualCommand).includes('launchctl kickstart -k'))
  assert.equal(String(legacyUpd.data.detail.manualCommand).includes('git pull'), false)
  assert.equal(String(legacyUpd.data.detail.manualCommand).includes('app/current'), false)
  for (const plat of ['darwin', 'linux', 'win32'] as const) {
    const cmd = formatManualNodeUpdateCommand(plat, '3.0.0')
    assert.equal(cmd.includes('git pull'), false, `${plat} manual command must not assume git pull`)
    assert.equal(cmd.includes('app/current'), false, `${plat} manual command must not assume .git in app/current`)
    assert.ok(cmd.includes('tycho update --from'), `${plat} manual command must reference tycho update --from`)
    assert.ok(cmd.includes('versions'), `${plat} manual command must reference versions/<ver>`)
  }
  assert.ok(formatManualNodeUpdateCommand('linux').includes('systemctl --user restart tycho-node.service'))
  assert.ok(formatManualNodeUpdateCommand('win32').includes("Get-ScheduledTask -TaskName 'tycho-node*'"))
  assert.ok(formatManualNodeUpdateCommand('win32').includes('tycho stop --node'))

  // Guard 2: .git dev repo -> direct applyNodeSelfUpdate blocked with 409 SELF_UPDATE_DISABLED_IN_DEV
  const hostBundle = buildHostNodeBundle(hostApp)
  const devBefore = await readFile(join(devApp, 'main.ts'), 'utf8')
  await assert.rejects(
    () =>
      applyNodeSelfUpdate({
        appRoot: devApp,
        hostUrl: base,
        nodeId: 'dev-node',
        nodeSecret: devSecret,
        expectedBuildId: hostBundle.buildId,
        expectedBundleSha256: hostBundle.bundleSha256,
      }),
    (err: any) => err?.status === 409 && err?.code === 'SELF_UPDATE_DISABLED_IN_DEV',
  )
  assert.equal(await readFile(join(devApp, 'main.ts'), 'utf8'), devBefore)

  // Guard 3: tampered expectedBundleSha256 rejected without modifying nodeApp
  const nodeBefore = await readFile(join(nodeApp, 'main.ts'), 'utf8')
  await assert.rejects(
    () =>
      applyNodeSelfUpdate({
        appRoot: nodeApp,
        hostUrl: base,
        nodeId: 'live-node',
        nodeSecret: nodeSecret,
        expectedBuildId: hostBundle.buildId,
        expectedBundleSha256: '0'.repeat(64),
      }),
    (err: any) => err?.status === 400 && err?.code === 'BUNDLE_SHA256_MISMATCH',
  )
  assert.equal(await readFile(join(nodeApp, 'main.ts'), 'utf8'), nodeBefore)

  // Guard 4: path traversal / forbidden path inside bundle rejected without modifying nodeApp
  const evilPayload: NodeBundlePayload = {
    v: 1,
    version: '3.0.0',
    buildId: hostBundle.buildId,
    packageDepsHash: hostBundle.packageDepsHash,
    files: [
      {
        path: '../escape.ts',
        sha256: createHash('sha256').update('evil').digest('hex'),
        contentBase64: Buffer.from('evil').toString('base64'),
      },
    ],
  }
  const evilGzip = gzipSync(Buffer.from(JSON.stringify(evilPayload), 'utf8'))
  const evilSha = createHash('sha256').update(evilGzip).digest('hex')
  await assert.rejects(
    () =>
      applyNodeSelfUpdate({
        appRoot: nodeApp,
        hostUrl: base,
        nodeId: 'live-node',
        nodeSecret: nodeSecret,
        expectedBuildId: hostBundle.buildId,
        expectedBundleSha256: evilSha,
        fetchImpl: async () => new Response(evilGzip, { status: 200 }),
      }),
    (err: any) => err?.status === 400 && err?.code === 'BUNDLE_PATH_FORBIDDEN',
  )
  assert.equal(await readFile(join(nodeApp, 'main.ts'), 'utf8'), nodeBefore)

  // Guard 5: zip-bomb (> 32 MB uncompressed) rejected cleanly
  const bombGzip = gzipSync(Buffer.alloc(33 * 1024 * 1024, 0x41))
  const bombSha = createHash('sha256').update(bombGzip).digest('hex')
  await assert.rejects(
    () =>
      applyNodeSelfUpdate({
        appRoot: nodeApp,
        hostUrl: base,
        nodeId: 'live-node',
        nodeSecret: nodeSecret,
        expectedBuildId: hostBundle.buildId,
        expectedBundleSha256: bombSha,
        fetchImpl: async () => new Response(bombGzip, { status: 200 }),
      }),
    (err: any) => err?.status === 413 && err?.code === 'BUNDLE_TOO_LARGE',
  )

  // Guard 6: NODE_INFLIGHT blocks POST /api/machines/update with 409
  const proj = host.hub.project({ name: 'GuardProj', node: 'live-node', driver: 'codex', cwd: workDir })
  host.store.putInflight('inf-p16', 'topic-p16', 'live-node')
  const inflightRes = await reqJson('POST', `${base}/api/machines/update`, cookie, { node: 'live-node' })
  assert.equal(inflightRes.status, 409)
  assert.equal(inflightRes.data.code, 'NODE_INFLIGHT')
  host.store.removeInflight('inf-p16')

  // Guard 7: running operation blocks POST /api/machines/update with 409 NODE_BUSY
  host.store.putOperation({
    id: 'op-busy-p16',
    project: proj.id,
    origin: { actor: 'owner' },
    request_id: 'req-p16',
    action: { kind: 'sync', machine_id: 'live-node' },
    state: 'running',
    at: Date.now(),
  })
  const busyRes = await reqJson('POST', `${base}/api/machines/update`, cookie, { node: 'live-node' })
  assert.equal(busyRes.status, 409)
  assert.equal(busyRes.data.code, 'NODE_BUSY')
  host.store.stmt("UPDATE operations SET state = 'completed' WHERE id = ?").run('op-busy-p16')

  // Guard 8: DEPS_CHANGED_MANUAL_UPDATE propagated cleanly through POST /api/machines/update with 409 & matching manualCommand!
  await writeFile(
    join(hostApp, 'package.json'),
    JSON.stringify({ name: 'tycho-test-app', version: '3.0.0', dependencies: { ws: '^8.23.4', yaml: '^2.9.1', extra: '^1.0.0' } }, null, 2) + '\n',
  )
  const depsRes = await reqJson('POST', `${base}/api/machines/update`, cookie, { node: 'live-node' })
  assert.equal(depsRes.status, 409)
  assert.equal(depsRes.data.code, 'DEPS_CHANGED_MANUAL_UPDATE')
  assert.equal(depsRes.data.detail.manualCommand, formatManualNodeUpdateCommand(process.platform))
  assert.equal(await readFile(join(nodeApp, 'main.ts'), 'utf8'), nodeBefore)

  // Guard 9: NODE_OFFLINE blocks POST /api/machines/update with 409
  await node.close()
  await waitFor(() => !host.hub.live.has('live-node'))
  const offRes = await reqJson('POST', `${base}/api/machines/update`, cookie, { node: 'live-node' })
  assert.equal(offRes.status, 409)
  assert.equal(offRes.data.code, 'NODE_OFFLINE')
})

test('P16-6: idempotent close() still closes store after stopped=true, selfUpdating guards turns + lock assertIdle, HTTP drain, and buildId cache', async (t) => {
  clearNodeBundleCache()
  clearBuildIdCaches()
  const dir = await mkdtemp(join(tmpdir(), 'tycho-p16-hardening-'))
  const hostApp = join(dir, 'host-app')
  const nodeApp = join(dir, 'node-app')
  const workDir = join(dir, 'work')
  const assetsDir = join(dir, 'assets')
  await mkdir(workDir, { recursive: true })
  await mkdir(assetsDir, { recursive: true })
  await createSampleAppRoot(hostApp, { marker: 'hardening-v2' })
  await createSampleAppRoot(nodeApp, { marker: 'hardening-v1' })

  const secret = randomBytes(24).toString('hex')
  const nodeSecret = randomBytes(24).toString('hex')
  const httpSecret = randomBytes(24).toString('hex')
  const host = new Host({
    data: join(dir, 'host-data'),
    secret,
    nodes: { 'close-node': nodeSecret, 'http-node': httpSecret },
    appRoot: hostApp,
    assets: assetsDir,
  })
  const base = await host.listen()

  let driverOpened = false
  const closeNode = new AgentNode({
    id: 'close-node',
    name: 'Close Test',
    data: join(dir, 'close-data'),
    folders: [workDir],
    drivers: [
      {
        id: 'mock',
        label: 'Mock',
        command: 'mock',
        open: async () => {
          driverOpened = true
          return { async send() {}, async close() {} }
        },
      },
    ],
    url: base,
    secret: nodeSecret,
    appRoot: nodeApp,
    onSelfUpdateRestart: async () => {},
  }).start()

  const httpNode = new AgentNode({
    id: 'http-node',
    name: 'HTTP Drain Node',
    data: join(dir, 'http-data'),
    folders: [workDir],
    drivers: [],
    url: base,
    secret: httpSecret,
    transport: 'http',
    appRoot: nodeApp,
    onSelfUpdateRestart: async () => {
      await httpNode.close()
    },
  }).start()

  t.after(async () => {
    await httpNode.close()
    await closeNode.close()
    await host.close()
    await rm(dir, { recursive: true, force: true, maxRetries: 6 })
  })

  await waitFor(() => host.hub.live.has('close-node') && host.hub.live.has('http-node'))
  assert.equal(httpNode.activeTransport, 'http')

  // 1. assertIdle inside withInstallLock aborts BEFORE atomic swap when a turn slips in during download
  const hostBundle = buildHostNodeBundle(hostApp)
  const v1Before = await readFile(join(nodeApp, 'main.ts'), 'utf8')
  let assertIdleCalled = false
  await assert.rejects(
    () =>
      applyNodeSelfUpdate({
        appRoot: nodeApp,
        hostUrl: base,
        nodeId: 'close-node',
        nodeSecret,
        expectedBuildId: hostBundle.buildId,
        expectedBundleSha256: hostBundle.bundleSha256,
        assertIdle: () => {
          assertIdleCalled = true
          throw new Fault('节点仍有在途对话任务，请等待完成后重试', 409, 'NODE_INFLIGHT')
        },
      }),
    (err: any) => err?.status === 409 && err?.code === 'NODE_INFLIGHT',
  )
  assert.equal(assertIdleCalled, true)
  assert.equal(await readFile(join(nodeApp, 'main.ts'), 'utf8'), v1Before, 'swap must not run when assertIdle throws')
  const entriesAfterAbort = await readdir(nodeApp)
  assert.equal(entriesAfterAbort.some((n) => n.startsWith('.self-update-') || n === 'install.lock'), false)

  // 2. While selfUpdating is true, incoming send jobs emit clean non-fatal NODE_BUSY status without starting a turn
  const proj = host.hub.project({ name: 'SelfUpdateReject', node: 'close-node', driver: 'mock', cwd: workDir })
  const topic = host.hub.topic({ project: proj.id, name: 'Busy Topic' })
  closeNode.selfUpdating = true
  const sendId = 'send-during-self-update'
  host.hub.send({ id: sendId, topic: topic.id, text: 'should be cleanly rejected' })
  await waitFor(() =>
    host.store
      .readEvents(0, topic.id)
      .some((c) => c.type === 'entry' && c.entry.type === 'status' && c.entry.id === sendId && c.entry.state === 'failed'),
  )
  const rejected = host.store
    .readEvents(0, topic.id)
    .flatMap((c) => (c.type === 'entry' ? [c.entry] : []))
    .find((e) => e.type === 'status' && e.id === sendId && e.state === 'failed')
  assert.equal((rejected?.detail as { code?: string } | undefined)?.code, 'NODE_BUSY')
  assert.equal(driverOpened, false, 'driver must not open while node is selfUpdating')
  assert.equal(closeNode.store.listActiveWork().length, 0, 'rejected send must not pollute active_work')
  assert.equal(host.store.getReceipt(sendId)?.state, 'failed')
  closeNode.selfUpdating = false

  // 3. handoff-m2 pattern: setting node.stopped = true before close() STILL closes SQLite store (no EBUSY unlink!)
  closeNode.stopped = true
  clearTimeout(closeNode.reconnect)
  closeNode.ws?.close()
  await waitFor(() => !host.hub.live.has('close-node'))
  await closeNode.close()
  await closeNode.close() // idempotent second call
  await rm(join(dir, 'close-data'), { recursive: true, force: false })
  assert.equal(existsSync(join(dir, 'close-data')), false, 'node.db & WAL must be cleanly closed and removable')

  // 4. HTTP transport self-update drains sendChain so Host receives result before node closes
  const cookie = await login(base, secret)
  const httpUpd = await reqJson('POST', `${base}/api/machines/update`, cookie, { node: 'http-node' })
  assert.equal(httpUpd.status, 200)
  assert.equal(httpUpd.data.ok, true)
  assert.equal(httpUpd.data.appliedBuildId, hostBundle.buildId)
  await waitFor(() => !host.hub.live.has('http-node'))
  assert.equal(computeCodeBuildId(nodeApp).buildId, hostBundle.buildId)

  // 5. computeWebBuildId caches by (assetsDir, mtimeMs, size) and refreshes on update/removal; default bundle syncs cached buildId
  await writeFile(join(assetsDir, 'asset-manifest.json'), JSON.stringify({ version: 1, buildId: '1111111111111111', files: {} }))
  assert.equal(computeWebBuildId(assetsDir), '1111111111111111')
  assert.equal(computeWebBuildId(assetsDir), '1111111111111111')
  await writeFile(
    join(assetsDir, 'asset-manifest.json'),
    JSON.stringify({ version: 1, buildId: '2222222222222222', extra: true, files: {} }),
  )
  assert.equal(computeWebBuildId(assetsDir), '2222222222222222')
  const defaultBundle = buildHostNodeBundle(DEFAULT_APP_ROOT)
  assert.equal(getCachedCodeBuildId(DEFAULT_APP_ROOT).buildId, defaultBundle.buildId)
})
