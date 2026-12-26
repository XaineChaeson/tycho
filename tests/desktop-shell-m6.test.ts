import assert from 'node:assert/strict'
import { createPublicKey, generateKeyPairSync, randomBytes, sign, verify } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import test from 'node:test'
import { TYCHO_PROTOCOL_VERSION, TYCHO_VERSION } from '../src/contracts/protocol.ts'
import { Host } from '../src/host/server.ts'
import { desktopBridge, type DesktopNodeStatus, type TychoDesktopGlobal } from '../src/web/desktop.ts'

const REPO_ROOT = resolve(import.meta.dirname, '..')
const DESKTOP_ROOT = join(REPO_ROOT, 'desktop')
const TAURI_ROOT = join(DESKTOP_ROOT, 'src-tauri')

async function postJson(
  url: string,
  body: unknown,
  headers: Record<string, string> = {},
): Promise<{ status: number; headers: Headers; data: any }> {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(body),
    redirect: 'manual',
  })
  return { status: res.status, headers: res.headers, data: await res.json().catch(() => null) }
}

test('M6 desktop shell: Tauri v2 config, Cargo manifest, capabilities, icons, and launcher HTML are valid', async () => {
  const tauriConf = JSON.parse(await readFile(join(TAURI_ROOT, 'tauri.conf.json'), 'utf8'))
  assert.equal(tauriConf.productName, 'Tycho')
  assert.equal(tauriConf.identifier, 'io.tycho.desktop')
  assert.equal(tauriConf.version, TYCHO_VERSION)
  assert.equal(tauriConf.build.frontendDist, '../launcher')
  assert.equal(tauriConf.app.withGlobalTauri, true)
  assert.equal(tauriConf.app.windows[0].label, 'main')
  assert.ok(Array.isArray(tauriConf.bundle.icon) && tauriConf.bundle.icon.length >= 4)
  for (const relIcon of tauriConf.bundle.icon as string[]) {
    assert.equal(existsSync(join(TAURI_ROOT, relIcon)), true, `missing icon ${relIcon}`)
  }

  const cargoToml = await readFile(join(TAURI_ROOT, 'Cargo.toml'), 'utf8')
  for (const dep of [
    `version = "${TYCHO_VERSION}"`,
    'ed25519-dalek',
    'base64',
    'tauri = ',
    'tauri-plugin-single-instance',
    'tauri-plugin-global-shortcut',
    'tauri-plugin-notification',
    'tauri-plugin-opener',
    'reqwest',
    'sha2',
    'url',
  ]) {
    assert.ok(cargoToml.includes(dep), `Cargo.toml missing ${dep}`)
  }

  const defaultCap = JSON.parse(await readFile(join(TAURI_ROOT, 'capabilities', 'default.json'), 'utf8'))
  assert.equal(defaultCap.identifier, 'default')
  assert.deepEqual(defaultCap.windows, ['main'])
  assert.equal(defaultCap.local, true)
  for (const perm of ['core:default', 'notification:default', 'opener:default', 'global-shortcut:default', 'allow-get-config', 'allow-connect-server']) {
    assert.ok(defaultCap.permissions.includes(perm), `default capability missing ${perm}`)
  }

  const remoteCap = JSON.parse(await readFile(join(TAURI_ROOT, 'capabilities', 'remote-bridge.json'), 'utf8'))
  assert.equal(remoteCap.identifier, 'remote-bridge')
  assert.deepEqual(remoteCap.windows, ['main'])
  assert.equal(remoteCap.local, false)
  assert.ok(Array.isArray(remoteCap.remote?.urls) && remoteCap.remote.urls.length >= 2)
  for (const perm of [
    'core:default',
    'allow-desktop-bridge-info',
    'allow-desktop-sign-origin',
    'allow-desktop-notify',
    'allow-desktop-set-badge',
    'allow-desktop-node-status',
    'allow-desktop-open-external',
    'allow-desktop-check-update',
    'allow-desktop-apply-update',
    'allow-desktop-local-cli',
  ]) {
    assert.ok(remoteCap.permissions.includes(perm), `remote-bridge capability missing ${perm}`)
  }
  assert.ok(!remoteCap.permissions.includes('allow-connect-server'), 'remote origins must never invoke launcher commands')

  assert.equal(existsSync(join(DESKTOP_ROOT, 'launcher', 'logo.png')), true)
  const launcherHtml = await readFile(join(DESKTOP_ROOT, 'launcher', 'index.html'), 'utf8')
  assert.ok(launcherHtml.includes('http://127.0.0.1:38167'), 'launcher must default to Tycho 3.0 local port 38167')
  for (const cmd of ['get_config', 'connect_server', 'remove_recent_url', 'get_local_runtime_summary', 'start_local_host']) {
    assert.ok(launcherHtml.includes(cmd), `launcher missing Tauri command ${cmd}`)
  }
})

test('M6 desktop shell: Rust source aligns 100% with Tycho 3.0 bridge, endpoints, CLI, and strips 2.9.44 legacy', async () => {
  const [libRs, identityRs, runtimeRs, updaterRs, webDesktopTs, hostBridgeTs] = await Promise.all([
    readFile(join(TAURI_ROOT, 'src', 'lib.rs'), 'utf8'),
    readFile(join(TAURI_ROOT, 'src', 'identity.rs'), 'utf8'),
    readFile(join(TAURI_ROOT, 'src', 'local_runtime.rs'), 'utf8'),
    readFile(join(TAURI_ROOT, 'src', 'updater.rs'), 'utf8'),
    readFile(join(REPO_ROOT, 'src', 'web', 'desktop.ts'), 'utf8'),
    readFile(join(REPO_ROOT, 'src', 'host', 'desktop-bridge.ts'), 'utf8'),
  ])
  const allRust = [libRs, identityRs, runtimeRs, updaterRs].join('\n')

  // Every window.__TYCHO_DESKTOP__ contract symbol consumed by src/web/desktop.ts
  for (const symbol of [
    '__TYCHO_DESKTOP__',
    'installId',
    'platform',
    'version',
    'originHeaders',
    'signOrigin',
    'notify',
    'setBadge',
    'nodeStatus',
    'openExternal',
    'checkUpdate',
    'applyUpdate',
  ]) {
    assert.ok(libRs.includes(symbol), `lib.rs bridge missing ${symbol}`)
  }
  for (const webSym of ['originHeaders', 'signOrigin', 'notify', 'setBadge', 'nodeStatus', 'openExternal']) {
    assert.ok(webDesktopTs.includes(webSym), `src/web/desktop.ts sanity check for ${webSym}`)
  }

  // Exact Ed25519 request header names shared by Rust, web/desktop.ts, and host/desktop-bridge.ts
  for (const hdr of ['X-Tycho-Desktop-Id', 'X-Tycho-Desktop-Ts', 'X-Tycho-Desktop-Sig']) {
    assert.ok(identityRs.includes(hdr), `identity.rs missing header ${hdr}`)
    assert.ok(hostBridgeTs.includes(hdr.toLowerCase()), `desktop-bridge.ts missing header ${hdr.toLowerCase()}`)
  }

  // Every Tycho 3.0 /api/desktop/* endpoint wired in both Rust runtime client & WebView bridge
  for (const ep of [
    '/api/desktop/status',
    '/api/desktop/bind',
    '/api/desktop/clients',
    '/api/desktop/revoke',
    '/api/desktop/node',
    '/api/desktop/verify-origin',
    '/api/desktop/ping',
  ]) {
    assert.ok(hostBridgeTs.includes(ep), `host bridge defines ${ep}`)
    assert.ok(runtimeRs.includes(ep), `local_runtime.rs missing endpoint ${ep}`)
    assert.ok(libRs.includes(ep), `lib.rs init script missing endpoint ${ep}`)
  }

  // Core desktop shell features: single-instance, tray, Alt+Shift+T, DPAPI/0o600, Tycho 3.0 CLI actions, updater
  assert.ok(libRs.includes('tauri_plugin_single_instance::init'))
  assert.ok(libRs.includes('TrayIconBuilder::with_id'))
  assert.ok(libRs.includes('Modifiers::ALT | Modifiers::SHIFT') && libRs.includes('Code::KeyT'))
  assert.ok(identityRs.includes('CryptProtectData') && identityRs.includes('CryptUnprotectData'))
  assert.ok(identityRs.includes('from_mode(0o600)'))
  assert.ok(updaterRs.includes('apply_update_and_prepare_exit') && updaterRs.includes('prepare_startup_after_update'))
  for (const cliAction of ['"run"', '"node"', '"status"', '"stop"', '"update"', '"rollback"']) {
    assert.ok(runtimeRs.includes(cliAction), `local_runtime.rs missing Tycho 3.0 CLI action ${cliAction}`)
  }

  // Obsolete 2.9.44 legacy endpoints and executor-assist flows must be completely stripped
  for (const legacy of [
    '/api/desktop/bind/complete',
    '/api/desktop/device/link-existing',
    '/api/desktop/runtime/info',
    '/api/desktop/runtime/package',
    '/api/node/join',
    'tycho-desktop-v1:',
    'install-self',
    'NODE_PROTOCOL',
  ]) {
    assert.ok(!allRust.includes(legacy), `obsolete 2.9.44 legacy reference still present: ${legacy}`)
  }
})

test('M6 desktop shell: Ed25519 SPKI prefix and canonical signing payload are E2E compatible with live Tycho 3.0 Host', async (t) => {
  const identityRs = await readFile(join(TAURI_ROOT, 'src', 'identity.rs'), 'utf8')
  const prefixMatch = identityRs.match(/ED25519_SPKI_PREFIX:\s*\[u8;\s*12\]\s*=\s*\[([^\]]+)\]/)
  assert.ok(prefixMatch, 'identity.rs must define 12-byte ED25519_SPKI_PREFIX')
  const rustSpkiPrefix = Buffer.from(
    prefixMatch[1]!
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean)
      .map((s) => Number.parseInt(s, 16)),
  )
  assert.equal(rustSpkiPrefix.length, 12)
  assert.ok(identityRs.includes('format!("{install_id}\\n{ts_ms}\\n{upper_method}\\n{pathname}")'))

  // Build SPKI PEM using the EXACT 12-byte prefix from Rust identity.rs + raw 32-byte Ed25519 pubkey
  const { publicKey, privateKey } = generateKeyPairSync('ed25519')
  const nodeSpkiDer = publicKey.export({ type: 'spki', format: 'der' }) as Buffer
  const rawPub32 = nodeSpkiDer.subarray(nodeSpkiDer.length - 32)
  const rustConstructedDer = Buffer.concat([rustSpkiPrefix, rawPub32])
  assert.deepEqual(rustConstructedDer, nodeSpkiDer, 'Rust SPKI prefix must match RFC 8410 Ed25519 SPKI DER byte-for-byte')
  const rustPem = `-----BEGIN PUBLIC KEY-----\n${rustConstructedDer.toString('base64')}\n-----END PUBLIC KEY-----\n`
  assert.equal(createPublicKey(rustPem).asymmetricKeyType, 'ed25519')

  // Spin up a real Tycho 3.0 Host and verify every /api/desktop/* route + Ed25519 header verification
  const dir = await mkdtemp(join(tmpdir(), 'tycho-desktop-m6-'))
  const secret = randomBytes(24).toString('hex')
  const host = new Host({ data: join(dir, 'host'), secret, nodes: {} })
  const base = await host.listen()
  const cookie = (await postJson(`${base}/api/login`, { secret }, { 'x-tycho': '1' })).headers.get('set-cookie')!.split(';')[0]!
  t.after(async () => {
    await host.close()
    await rm(dir, { recursive: true, force: true })
  })

  const installId = `desk_${randomBytes(16).toString('hex')}`
  const signLikeRust = (method: string, path: string, ts = Date.now()) => {
    const pathname = path.split('#')[0]!.split('?')[0]!
    const msg = `${installId}\n${ts}\n${method.toUpperCase()}\n${pathname}`
    const sig = sign(null, Buffer.from(msg, 'utf8'), privateKey).toString('base64')
    assert.equal(verify(null, Buffer.from(msg, 'utf8'), createPublicKey(rustPem), Buffer.from(sig, 'base64')), true)
    return {
      'X-Tycho-Desktop-Id': installId,
      'X-Tycho-Desktop-Ts': String(ts),
      'X-Tycho-Desktop-Sig': sig,
    }
  }

  // 1. Bind using Rust-constructed SPKI PEM
  const bound = await postJson(
    `${base}/api/desktop/bind`,
    { installId, name: 'Tauri-M6-Host', platform: 'win32', publicKey: rustPem, executionOptIn: true, machineUid: 'm_0123456789abcdef01234567' },
    { 'x-tycho': '1', cookie },
  )
  assert.equal(bound.status, 200)
  assert.equal(bound.data.installId, installId)

  // 2. Status & clients endpoints
  const status = (await (await fetch(`${base}/api/desktop/status`, { headers: { cookie } })).json()) as any
  assert.equal(status.version, TYCHO_VERSION)
  assert.equal(status.protocolVersion, TYCHO_PROTOCOL_VERSION)
  assert.equal(status.activeClients, 1)

  const clients = (await (await fetch(`${base}/api/desktop/clients`, { headers: { cookie } })).json()) as any
  assert.ok(clients.clients.some((c: any) => c.installId === installId))

  // 3. Verify origin + ping with exact Rust canonical header signing
  const verified = await postJson(
    `${base}/api/desktop/verify-origin`,
    {},
    { 'x-tycho': '1', cookie, ...signLikeRust('post', '/api/desktop/verify-origin?ignored=1') },
  )
  assert.equal(verified.status, 200)
  assert.equal(verified.data.verified, true)
  assert.equal(verified.data.thisMachine, true)
  assert.equal(verified.data.installId, installId)

  const ping = await postJson(
    `${base}/api/desktop/ping`,
    {},
    { 'x-tycho': '1', cookie, ...signLikeRust('POST', '/api/desktop/ping') },
  )
  assert.equal(ping.status, 200)
  assert.equal(ping.data.ok, true)
  assert.equal(ping.data.desktopOrigin.installId, installId)

  // 4. Node opt-in update
  const nodeRes = await postJson(
    `${base}/api/desktop/node`,
    { installId, executionOptIn: true, nodeId: 'local' },
    { 'x-tycho': '1', cookie },
  )
  assert.equal(nodeRes.status, 200)
  assert.equal(nodeRes.data.nodeId, 'local')

  // 5. Revoke creates immutable tombstone; identity reset creates a new installId that binds cleanly
  const revoked = await postJson(`${base}/api/desktop/revoke`, { installId, reason: 'rotation test' }, { 'x-tycho': '1', cookie })
  assert.equal(revoked.status, 200)
  const afterRevoke = await postJson(
    `${base}/api/desktop/verify-origin`,
    {},
    { 'x-tycho': '1', cookie, ...signLikeRust('POST', '/api/desktop/verify-origin') },
  )
  assert.equal(afterRevoke.status, 403)
  assert.equal(afterRevoke.data.code, 'DESKTOP_CLIENT_REVOKED')

  const rebindSame = await postJson(
    `${base}/api/desktop/bind`,
    { installId, name: 'ReuseAttempt', platform: 'win32', publicKey: rustPem },
    { 'x-tycho': '1', cookie },
  )
  assert.equal(rebindSame.status, 409)
  assert.equal(rebindSame.data.code, 'DESKTOP_CLIENT_REVOKED')
})

test('M6 desktop shell: src/web/desktop.ts desktopBridge consumes window.__TYCHO_DESKTOP__ cleanly', async (t) => {
  const prevWindow = (globalThis as any).window
  let notified: [string, string | undefined] | null = null
  let badge = -1
  const mockStatus: DesktopNodeStatus = {
    running: true,
    nodeId: 'local',
    machineUid: 'm_abcdef0123456789abcdef01',
    version: TYCHO_VERSION,
    executionOptIn: true,
  }
  const shell: TychoDesktopGlobal = {
    installId: 'desk_00112233445566778899aabbccddeeff',
    platform: 'win32',
    version: TYCHO_VERSION,
    originHeaders: async (method, path) => ({
      'X-Tycho-Desktop-Id': 'desk_00112233445566778899aabbccddeeff',
      'X-Tycho-Desktop-Ts': '1766724954000',
      'X-Tycho-Desktop-Sig': 'c2ln',
      'X-Untrusted-Header': `${method}:${path}`,
    }),
    notify: (title, body) => { notified = [title, body] },
    setBadge: (count) => { badge = count },
    nodeStatus: async () => mockStatus,
  }
  ;(globalThis as any).window = { __TYCHO_DESKTOP__: shell }
  t.after(() => {
    if (prevWindow === undefined) delete (globalThis as any).window
    else (globalThis as any).window = prevWindow
  })

  assert.equal(desktopBridge.isDesktop(), true)
  assert.deepEqual(desktopBridge.info(), {
    installId: 'desk_00112233445566778899aabbccddeeff',
    platform: 'win32',
    version: TYCHO_VERSION,
  })
  const headers = await desktopBridge.originHeaders('POST', '/api/send')
  assert.deepEqual(headers, {
    'X-Tycho-Desktop-Id': 'desk_00112233445566778899aabbccddeeff',
    'X-Tycho-Desktop-Ts': '1766724954000',
    'X-Tycho-Desktop-Sig': 'c2ln',
  })
  desktopBridge.notify('Tycho 通知', '有新的原生审批请求')
  desktopBridge.setBadge(3)
  assert.deepEqual(notified, ['Tycho 通知', '有新的原生审批请求'])
  assert.equal(badge, 3)
  assert.deepEqual(await desktopBridge.nodeStatus(), mockStatus)
})
