import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { promisify } from 'node:util'
import { run, runCli, startHost, startNode } from '../src/cli/main.ts'
import type { InstalledDriver, NativeEvent } from '../src/contracts/native.ts'
import { TYCHO_VERSION } from '../src/contracts/protocol.ts'
import { openACP } from '../src/drivers/acp.ts'
import { agyAdapter } from '../src/drivers/agy.ts'
import { getAdapter, listAdapters } from '../src/drivers/registry.ts'
import { menuOrder } from '../src/drivers/stdio.ts'
import { Host } from '../src/host/server.ts'
import { parseStatus, signInArgs } from '../src/modules/identity/discover.ts'
import { Store } from '../src/store/store.ts'
import { until } from './rig.ts'

const execFileAsync = promisify(execFile)
const MAIN_TS = join(import.meta.dirname, '..', 'main.ts')
const runMain = (args: string[]) => execFileAsync(process.execPath, [MAIN_TS, ...args], { encoding: 'utf8', windowsHide: true, timeout: 15_000 })

async function reserveFreePort(): Promise<number> {
  const srv = createServer()
  srv.listen(0, '127.0.0.1')
  await once(srv, 'listening')
  const addr = srv.address()
  const port = addr && typeof addr !== 'string' ? addr.port : 0
  await new Promise<void>((resolve) => srv.close(() => resolve()))
  return port
}

test('P0-3: registry aliases legacy "gemini" to agyAdapter without duplicating listAdapters()', () => {
  assert.equal(getAdapter('gemini'), agyAdapter)
  assert.equal(getAdapter('gemini'), getAdapter('agy'))
  const ids = listAdapters().map((a) => a.id)
  assert.equal(ids.filter((id) => id === 'agy').length, 1)
  assert.equal(ids.includes('gemini'), false)
  assert.equal(getAdapter('toString'), undefined)
  assert.equal(getAdapter('__proto__'), undefined)

  const parsed = parseStatus('gemini', 'Signed in as Legacy.User@Example.org (Google OAuth).\n', 0)
  assert.equal(parsed.login, true)
  assert.ok(parsed.identity)
  const legacyDriver: InstalledDriver = { id: 'gemini', adapter: 'gemini', label: 'Antigravity', command: 'agy', env: { TYCHO_HEADLESS: '1' } }
  assert.deepEqual(signInArgs(legacyDriver), ['acp', '--login'])
})

test('P1-1: root main.ts forwards --help, version, init, status, doctor, export-delta, and run()', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'tycho-p6-main-cli-'))
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 5 }))

  const helpRes = await runMain(['--help'])
  assert.match(helpRes.stdout, /Usage: tycho <command>/)
  assert.match(helpRes.stdout, /export-delta/)
  assert.match(helpRes.stdout, /rollback-drill/)
  assert.equal((await runMain(['version'])).stdout.trim(), TYCHO_VERSION)

  const cfgDir = join(root, 'cfg')
  await runMain(['init', cfgDir])
  assert.ok(existsSync(join(cfgDir, 'host.json')) && existsSync(join(cfgDir, 'node.json')))
  const statusJson = JSON.parse((await runMain(['status', cfgDir, '--json'])).stdout)
  assert.equal(statusJson.host.configured, true)
  assert.equal(statusJson.node.configured, true)

  const nativeDir = join(root, 'native-data')
  const store = new Store(join(nativeDir, 'host.db'))
  const proj = store.putProject({ id: 'p-cli', name: 'CLI Test' })
  const topic = store.putTopic({ id: 't-cli', project: proj.id, name: 'Topic', node: 'local', driver: 'agy', cwd: root, settings: {}, updated: Date.now() })
  const baseSeq = store.insertEntryEvent(topic.id, { type: 'user', text: 'before', id: 'u0' }, Date.now() - 2000, 'h:0') ?? 0
  store.putMeta('migration', 'v73', { importedAt: Date.now() - 1000, sourceSchema: 73, baselineEventSeq: baseSeq, wikiHeads: {} })
  store.insertEntryEvent(topic.id, { type: 'user', text: 'after', id: 'u1' }, Date.now())
  store.close()

  const docJson = JSON.parse((await runMain(['doctor', nativeDir, '--storage'])).stdout)
  assert.equal(docJson.ok, true)
  assert.ok(docJson.storage.totalBytes > 0)

  const deltaDir = join(root, 'delta-out')
  assert.equal(JSON.parse((await runMain(['export-delta', nativeDir, deltaDir])).stdout).manifest.counts.events, 1)
  assert.equal(JSON.parse((await runMain(['export-delta', 'verify', deltaDir])).stdout).ok, true)

  const initDir2 = join(root, 'cfg-run')
  await run('init', initDir2)
  assert.equal(existsSync(join(initDir2, 'host.json')), true)
})

test('P1-4: acp.ts availableModes[].id, stdio.ts menuOrder persistent, and agy.ts headless signInArgs', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'tycho-p6-drivers-'))
  let session: Awaited<ReturnType<typeof openACP>> | undefined
  t.after(async () => {
    await session?.close().catch(() => {})
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  })

  const ordered = menuOrder(['persistent', 'xhigh', 'low', 'medium', 'high', 'ultra'].map((id) => ({ id, label: id })))
  assert.deepEqual(ordered.map((o) => o.id), ['low', 'medium', 'high', 'xhigh', 'ultra', 'persistent'])

  const baseDriver: InstalledDriver = { id: 'agy', label: 'Antigravity', command: 'agy' }
  assert.deepEqual(agyAdapter.signInArgs!({ ...baseDriver, env: { TYCHO_HEADLESS: '1' } }), ['acp', '--login'])
  assert.deepEqual(agyAdapter.signInArgs!({ ...baseDriver, env: { TYCHO_HEADLESS: '0' } }), ['login'])
  assert.deepEqual(agyAdapter.signInArgs!({ ...baseDriver, env: { TYCHO_HEADLESS: '1' }, loginArgs: ['custom', '--oauth'] }), ['custom', '--oauth'])
  assert.equal(agyAdapter.signInArgs!({ ...baseDriver, env: { TYCHO_HEADLESS: '1' }, gateway: { origin: 'https://gw.example.com', api: 'gemini' } }), undefined)
  if (process.platform !== 'linux' || process.env.DISPLAY || process.env.WAYLAND_DISPLAY) assert.deepEqual(agyAdapter.signInArgs!(baseDriver), ['login'])

  const mockAcp = join(dir, 'mock-agy-modes.cjs')
  await writeFile(mockAcp, `
const rl = require('node:readline').createInterface({ input: process.stdin });
const send = (m) => console.log(JSON.stringify({ jsonrpc: '2.0', ...m }));
let currentModeId = 'default';
const availableModes = [{ id: 'default', name: 'Default' }, { id: 'accept-edits', name: 'Accept Edits' }, { id: 'plan', name: 'Plan' }];
rl.on('line', (line) => {
  const { id, method, params: p = {} } = JSON.parse(line);
  if (method === 'initialize') send({ id, result: { agentCapabilities: {} } });
  else if (method === 'session/new') send({ id, result: { sessionId: 's-modes', modes: { currentModeId, availableModes } } });
  else if (method === 'session/set_mode') { currentModeId = p.modeId; send({ id, result: { currentModeId } }); }
});`, 'utf8')

  const events: NativeEvent[] = []
  session = await openACP({ command: process.execPath, cwd: dir, signal: AbortSignal.timeout(8_000) }, (e) => events.push(e), [], () => ({ args: [mockAcp] }))
  const modeCtrl = events.find((e) => e.type === 'controls')?.controls?.find((c) => c.id === 'mode')
  assert.equal(modeCtrl?.current, 'default')
  assert.deepEqual(modeCtrl?.options.map((o) => ({ id: o.id, label: o.label })), [
    { id: 'default', label: 'Default' }, { id: 'accept-edits', label: 'Accept Edits' }, { id: 'plan', label: 'Plan' },
  ])
  await session.configure({ mode: 'plan' })
  assert.equal([...events].reverse().find((e) => e.type === 'controls')?.controls?.find((c) => c.id === 'mode')?.current, 'plan')
})

test('Prod config: Host/startHost supports explicit host.json reverseProxyPort + publicUrl + WS upgrade AND migrated tunables fallback', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'tycho-p6-host-cfg-'))
  const closers: Array<() => Promise<void>> = []
  t.after(async () => {
    for (const close of closers.reverse()) await close().catch(() => {})
    await rm(root, { recursive: true, force: true, maxRetries: 5 })
  })

  const secret = randomBytes(24).toString('hex'), nodeSecret = randomBytes(24).toString('hex')
  const prodPublicUrl = 'https://tycho.xainechaeson.top'

  // 1. Exact prod shape (8799 / 8800 / publicUrl / trustProxy)
  const prodShapeHost = new Host({ data: join(root, 'prod-shape'), secret, nodes: {}, port: 8799, reverseProxyPort: 8800, publicUrl: prodPublicUrl, trustProxy: true })
  closers.push(() => prodShapeHost.close())
  assert.deepEqual([prodShapeHost.config.port, prodShapeHost.config.reverseProxyPort, prodShapeHost.config.publicUrl, prodShapeHost.config.trustProxy], [8799, 8800, prodPublicUrl, true])

  // 2. Live startHost with explicit host.json + HTTPS proxy cookie + login token + WS /link upgrade via reverseProxyPort
  const explicitDir = join(root, 'explicit-host'), mainPort = await reserveFreePort(), proxyPort = await reserveFreePort()
  await mkdir(explicitDir, { recursive: true })
  const explicitCfg = join(explicitDir, 'host.json')
  await writeFile(explicitCfg, JSON.stringify({ data: join(explicitDir, 'data'), secret, nodes: { 'edge-node': nodeSecret }, port: mainPort, reverseProxyPort: proxyPort, publicUrl: prodPublicUrl, trustProxy: true }), { mode: 0o600 })
  const startedExplicit = await startHost(explicitCfg)
  closers.push(() => startedExplicit.close())
  assert.equal(startedExplicit.url, `http://127.0.0.1:${mainPort}`)
  assert.equal(startedExplicit.host.proxyUrl, `http://127.0.0.1:${proxyPort}`)
  assert.equal(((await (await fetch(`${startedExplicit.host.proxyUrl}/api/health`)).json()) as any).ok, true)

  const loginRes = await fetch(`${startedExplicit.host.proxyUrl}/api/login`, {
    method: 'POST', headers: { 'content-type': 'application/json', 'x-tycho': '1', origin: prodPublicUrl, 'x-forwarded-proto': 'https' },
    body: JSON.stringify({ secret }),
  })
  assert.equal(loginRes.status, 200)
  const setCookie = loginRes.headers.get('set-cookie') ?? ''
  assert.ok(setCookie.includes('; Secure'))
  const cookie = setCookie.split(';')[0]!
  const tokenRes = await fetch(`${startedExplicit.host.proxyUrl}/api/login/token`, {
    method: 'POST', headers: { 'content-type': 'application/json', 'x-tycho': '1', origin: prodPublicUrl, cookie }, body: '{}',
  })
  assert.ok(((await tokenRes.json()) as any).url.startsWith(`${prodPublicUrl}/login?token=`))

  const wsDir = join(root, 'ws-folder'); await mkdir(wsDir, { recursive: true })
  const liveNode = await startNode({ data: join(root, 'node-data'), id: 'edge-node', name: 'Edge', url: startedExplicit.host.proxyUrl, secret: nodeSecret, folders: [wsDir], drivers: [] })
  closers.push(() => liveNode.close())
  await until(async () => ((await (await fetch(`${startedExplicit.url}/api/state`, { headers: { cookie } })).json()) as { nodes: Array<{ id: string; online: boolean }> }).nodes.some((n) => n.id === 'edge-node' && n.online))

  // 3. Fallback from migrated meta_kv('settings', 'tunables') when omitted in host.json
  const migratedDir = join(root, 'migrated-host'), migratedData = join(migratedDir, 'host'), migratedProxyPort = await reserveFreePort()
  await mkdir(migratedDir, { recursive: true })
  const seedStore = new Store(join(migratedData, 'host.db'))
  seedStore.putMeta('settings', 'tunables', { 'http.publicUrl': prodPublicUrl, 'http.reverseProxyPort': migratedProxyPort })
  seedStore.close()
  const migratedCfg = join(migratedDir, 'host.json')
  await writeFile(migratedCfg, JSON.stringify({ data: migratedData, secret, nodes: {}, port: 0 }), { mode: 0o600 })

  const offlineOpen = (await runCli(['open', migratedDir, '--json'], { stdout: () => {} })) as { url: string }
  assert.ok(offlineOpen.url.startsWith(`${prodPublicUrl}/login?token=`))

  const startedMigrated = await startHost(migratedCfg)
  closers.push(() => startedMigrated.close())
  assert.deepEqual([startedMigrated.host.config.publicUrl, startedMigrated.host.config.reverseProxyPort, startedMigrated.host.config.trustProxy], [prodPublicUrl, migratedProxyPort, true])
  assert.equal(startedMigrated.host.proxyUrl, `http://127.0.0.1:${migratedProxyPort}`)
  assert.equal(((await (await fetch(`${startedMigrated.host.proxyUrl}/api/health`)).json()) as any).ok, true)

  // 4. Explicit host.json overrides migrated tunables; migrated 0/"" stays disabled
  const overrideHost = new Host({ data: migratedData, secret, nodes: {}, port: 0, publicUrl: 'https://override.example.com', reverseProxyPort: 0, trustProxy: false })
  closers.push(() => overrideHost.close())
  assert.deepEqual([overrideHost.config.publicUrl, overrideHost.config.reverseProxyPort, overrideHost.config.trustProxy], ['https://override.example.com', 0, false])

  const disabledData = join(root, 'disabled-tunables')
  const disabledStore = new Store(join(disabledData, 'host.db'))
  disabledStore.putMeta('settings', 'tunables', { 'http.publicUrl': '', 'http.reverseProxyPort': 0 })
  disabledStore.close()
  const disabledHost = new Host({ data: disabledData, secret, nodes: {}, port: 0 })
  closers.push(() => disabledHost.close())
  await disabledHost.listen()
  assert.deepEqual([disabledHost.config.publicUrl, disabledHost.config.reverseProxyPort, disabledHost.proxyUrl], [undefined, undefined, undefined])
})
