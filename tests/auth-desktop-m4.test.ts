import assert from 'node:assert/strict'
import { generateKeyPairSync, randomBytes, sign } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { TYCHO_PROTOCOL_VERSION, TYCHO_VERSION } from '../src/contracts/protocol.ts'
import { PERSISTENT_SESSION_TTL_MS, TEMP_SESSION_TTL_MS } from '../src/host/auth.ts'
import { Host } from '../src/host/server.ts'
import { AgentNode } from '../src/node/node.ts'
import { until } from './rig.ts'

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

test('M4 auth: one-time tokens, scrypt passphrase, 12h/30d TTL, rate limit, Secure proxy & publicUrl origin', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'tycho-auth-m4-'))
  const secret = randomBytes(24).toString('hex')
  const host = new Host({
    data: join(dir, 'host'),
    secret,
    nodes: {},
    publicUrl: 'https://tycho.example.com',
    trustProxy: true,
    reverseProxyPort: 0,
    maxFailedAttempts: 3,
    rateWindowMs: 60_000,
  })
  const base = await host.listen()
  t.after(async () => {
    await host.close()
    await rm(dir, { recursive: true, force: true })
  })

  // 1. Public /api/health works both directly and through loopback reverseProxyPort
  const health = (await (await fetch(`${base}/api/health`)).json()) as any
  assert.equal(health.ok, true)
  assert.equal(health.version, TYCHO_VERSION)
  assert.ok(host.proxyUrl)
  const proxiedHealth = (await (await fetch(`${host.proxyUrl}/api/health`)).json()) as any
  assert.equal(proxiedHealth.ok, true)

  // 2. Plain HTTP login (temporary 12h, NO Secure flag) vs trusted HTTPS proxy login (30d + Secure flag + publicUrl origin)
  const tempLogin = await postJson(`${base}/api/login`, { secret, remember: false }, { 'x-tycho': '1' })
  assert.equal(tempLogin.status, 200)
  const tempCookie = tempLogin.headers.get('set-cookie')!
  assert.ok(!tempCookie.includes('Secure'), 'loopback HTTP dev cookie must not set Secure')
  assert.ok(tempCookie.includes(`Max-Age=${TEMP_SESSION_TTL_MS / 1000}`))
  const cookie = tempCookie.split(';')[0]

  const httpsLogin = await postJson(
    `${base}/api/login`,
    { secret, remember: true },
    {
      'x-tycho': '1',
      origin: 'https://tycho.example.com',
      'x-forwarded-proto': 'https',
    },
  )
  assert.equal(httpsLogin.status, 200)
  const httpsCookie = httpsLogin.headers.get('set-cookie')!
  assert.ok(httpsCookie.includes('; Secure'), 'trusted X-Forwarded-Proto: https must set Secure')
  assert.ok(httpsCookie.includes(`Max-Age=${PERSISTENT_SESSION_TTL_MS / 1000}`))

  // Foreign origin blocked with 403
  const badOrigin = await postJson(`${base}/api/login`, { secret }, { 'x-tycho': '1', origin: 'https://evil.example.net' })
  assert.equal(badOrigin.status, 403)

  // 3. One-time login token -> GET /login?token=... sets cookie & redirects, replay rejected
  const minted = await postJson(`${base}/api/login/token`, { remember: true, label: 'tycho open' }, { 'x-tycho': '1', cookie })
  assert.equal(minted.status, 200)
  assert.ok(minted.data.url.startsWith('https://tycho.example.com/login?token='))
  const redirectRes = await fetch(`${base}/login?token=${minted.data.token}`, { redirect: 'manual' })
  assert.equal(redirectRes.status, 302)
  assert.equal(redirectRes.headers.get('location'), '/')
  assert.ok(redirectRes.headers.get('set-cookie')?.includes('tycho='))
  const replay = await fetch(`${base}/login?token=${minted.data.token}`, { redirect: 'manual' })
  assert.equal(replay.status, 401)
  // Also verify POST /api/login accepting { token }
  const minted2 = await postJson(`${base}/api/login/token`, { remember: false }, { 'x-tycho': '1', cookie })
  assert.equal((await postJson(`${base}/api/login`, { token: minted2.data.token }, { 'x-tycho': '1' })).status, 200)

  // 4. Optional scrypt passphrase stored ONLY in 0o600 file, NEVER in host.db
  const passphrase = 'correct-horse-battery-staple-42'
  assert.equal((await (await fetch(`${base}/api/auth/passphrase`, { headers: { cookie } })).json() as any).configured, false)
  const setPass = await postJson(`${base}/api/auth/passphrase`, { passphrase }, { 'x-tycho': '1', cookie })
  assert.equal(setPass.status, 200)
  assert.equal(setPass.data.configured, true)
  const passFile = join(dir, 'host', 'secrets', 'passphrase')
  assert.equal(existsSync(passFile), true)
  assert.ok(!(await readFile(passFile, 'utf8')).includes(passphrase), 'passphrase file must store scrypt hash, never plaintext')
  host.store.checkpoint()
  const dbBytes = await readFile(join(dir, 'host', 'host.db'))
  assert.ok(!dbBytes.includes(Buffer.from(passphrase, 'utf8')), 'passphrase must never appear in host.db')

  const passLogin = await postJson(`${base}/api/login`, { passphrase }, { 'x-tycho': '1' })
  assert.equal(passLogin.status, 200)
  await postJson(`${base}/api/auth/passphrase`, { clear: true }, { 'x-tycho': '1', cookie })
  assert.equal((await postJson(`${base}/api/login`, { passphrase }, { 'x-tycho': '1' })).status, 401)

  // 5. Failed-login sliding-window rate limit -> 429 RATE_LIMITED
  const badIp = { 'x-tycho': '1', 'x-forwarded-for': '203.0.113.9' }
  for (let i = 0; i < 3; i++) {
    assert.equal((await postJson(`${base}/api/login`, { secret: 'wrong-secret-000000' }, badIp)).status, 401)
  }
  const limited = await postJson(`${base}/api/login`, { secret }, badIp)
  assert.equal(limited.status, 429)
  assert.equal(limited.data.code, 'RATE_LIMITED')

  const sessions = (await (await fetch(`${base}/api/auth/sessions`, { headers: { cookie } })).json()) as any
  assert.ok(sessions.sessions.some((s: any) => s.current === true))
})

test('M4 6-digit browser & node admission + Host<->Node version negotiation', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'tycho-admit-m4-'))
  const workDir = join(dir, 'work')
  await mkdir(workDir, { recursive: true })
  const secret = randomBytes(24).toString('hex')
  const staticNodeSecret = randomBytes(24).toString('hex')
  const host = new Host({
    data: join(dir, 'host'),
    secret,
    nodes: { outdated: staticNodeSecret },
    maxFailedAttempts: 20,
  })
  const base = await host.listen()
  const loginRes = await postJson(`${base}/api/login`, { secret }, { 'x-tycho': '1' })
  const cookie = loginRes.headers.get('set-cookie')!.split(';')[0]
  const nodesToClose: AgentNode[] = []
  t.after(async () => {
    for (const n of nodesToClose) await n.close()
    await host.close()
    await rm(dir, { recursive: true, force: true })
  })

  // 1. Browser 6-digit admission lifecycle
  const bReq = await postJson(`${base}/api/admissions`, { kind: 'browser', device: 'iPad Safari', remember: true })
  assert.equal(bReq.status, 200)
  assert.match(bReq.data.code, /^\d{6}$/)
  assert.equal((await postJson(`${base}/api/admissions/claim`, { id: bReq.data.id, code: bReq.data.code })).data.state, 'pending')

  const pendingList = (await (await fetch(`${base}/api/admissions`, { headers: { cookie } })).json()) as any
  assert.ok(pendingList.items.some((i: any) => i.id === bReq.data.id))
  const approved = await postJson(
    `${base}/api/admissions/decide`,
    { code: bReq.data.code, decision: 'approve' },
    { 'x-tycho': '1', cookie },
  )
  assert.equal(approved.data.state, 'approved')
  const claimed = await postJson(`${base}/api/admissions/claim`, { id: bReq.data.id, code: bReq.data.code })
  assert.equal(claimed.status, 200)
  assert.equal(claimed.data.state, 'claimed')
  const admittedCookie = claimed.headers.get('set-cookie')!.split(';')[0]
  assert.equal((await fetch(`${base}/api/state`, { headers: { cookie: admittedCookie } })).status, 200)
  // Second claim rejected; denied admission rejects with 403 ADMISSION_DENIED
  assert.equal((await postJson(`${base}/api/admissions/claim`, { id: bReq.data.id, code: bReq.data.code })).status, 409)
  const dReq = await postJson(`${base}/api/admissions`, { kind: 'browser', device: 'Unknown' })
  await postJson(`${base}/api/admissions/decide`, { id: dReq.data.id, decision: 'deny' }, { 'x-tycho': '1', cookie })
  const dClaim = await postJson(`${base}/api/admissions/claim`, { id: dReq.data.id, code: dReq.data.code })
  assert.equal(dClaim.status, 403)
  assert.equal(dClaim.data.code, 'ADMISSION_DENIED')

  // 2. Node 6-digit pairing -> live WebSocket connection + version negotiation (match)
  const nReq = await postJson(`${base}/api/admissions`, { kind: 'node', nodeId: 'paired-1', nodeName: 'Lab GPU' })
  await postJson(`${base}/api/admissions/decide`, { id: nReq.data.id, decision: 'approve' }, { 'x-tycho': '1', cookie })
  const nClaim = await postJson(`${base}/api/admissions/claim`, { id: nReq.data.id, code: nReq.data.code })
  assert.equal(nClaim.data.kind, 'node')
  assert.equal(nClaim.data.nodeId, 'paired-1')
  assert.ok(nClaim.data.secret.length >= 32)
  host.store.checkpoint()
  assert.ok(!(await readFile(join(dir, 'host', 'host.db'))).includes(Buffer.from(nClaim.data.secret, 'utf8')))

  const pairedNode = new AgentNode({
    url: base,
    id: nClaim.data.nodeId,
    name: 'Lab GPU',
    secret: nClaim.data.secret,
    data: join(dir, 'node-paired'),
    folders: [workDir],
    drivers: [],
  }).start()
  nodesToClose.push(pairedNode)

  // 3. Outdated node version connects cleanly but surfaces versionMismatch: true
  const oldNode = new AgentNode({
    url: base,
    id: 'outdated',
    name: 'Legacy Box',
    secret: staticNodeSecret,
    data: join(dir, 'node-old'),
    folders: [workDir],
    drivers: [],
    version: '2.9.44',
    protocolVersion: TYCHO_PROTOCOL_VERSION,
  }).start()
  nodesToClose.push(oldNode)

  await until(() => Boolean(pairedNode.hostWelcome && oldNode.hostWelcome))
  assert.equal(pairedNode.hostWelcome!.version, TYCHO_VERSION)
  assert.equal(pairedNode.hostWelcome!.versionMismatch, false)
  assert.equal(oldNode.hostWelcome!.versionMismatch, true)

  const state = (await (await fetch(`${base}/api/state`, { headers: { cookie } })).json()) as any
  const pInfo = state.nodes.find((n: any) => n.id === 'paired-1')
  const oInfo = state.nodes.find((n: any) => n.id === 'outdated')
  assert.equal(pInfo.version, TYCHO_VERSION)
  assert.equal(pInfo.versionMismatch, false)
  assert.equal(oInfo.version, '2.9.44')
  assert.equal(oInfo.versionMismatch, true)
})

test('M4 desktop bridge: Ed25519 bind, signed origin verification, and immutable revocation tombstone', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'tycho-desktop-m4-'))
  const secret = randomBytes(24).toString('hex')
  const host = new Host({ data: join(dir, 'host'), secret, nodes: {} })
  const base = await host.listen()
  const cookie = (await postJson(`${base}/api/login`, { secret }, { 'x-tycho': '1' })).headers.get('set-cookie')!.split(';')[0]
  t.after(async () => {
    await host.close()
    await rm(dir, { recursive: true, force: true })
  })

  const { publicKey, privateKey } = generateKeyPairSync('ed25519')
  const pemPub = publicKey.export({ type: 'spki', format: 'pem' }).toString()
  const installId = 'desktop-win-001'

  const bound = await postJson(
    `${base}/api/desktop/bind`,
    { installId, name: 'Workstation', platform: 'win32', publicKey: pemPub, executionOptIn: true, machineUid: 'muid-1' },
    { 'x-tycho': '1', cookie },
  )
  assert.equal(bound.status, 200)
  assert.equal(bound.data.installId, installId)
  assert.ok(bound.data.hostId)

  const status = (await (await fetch(`${base}/api/desktop/status`, { headers: { cookie } })).json()) as any
  assert.equal(status.activeClients, 1)

  // Sign headers with Ed25519 private key & verify origin + ping
  const signHeaders = (method: string, path: string) => {
    const ts = String(Date.now())
    const sig = sign(null, Buffer.from(`${installId}\n${ts}\n${method}\n${path}`, 'utf8'), privateKey).toString('base64')
    return {
      'x-tycho': '1',
      cookie,
      'x-tycho-desktop-id': installId,
      'x-tycho-desktop-ts': ts,
      'x-tycho-desktop-sig': sig,
    }
  }
  const verified = await postJson(`${base}/api/desktop/verify-origin`, {}, signHeaders('POST', '/api/desktop/verify-origin'))
  assert.equal(verified.status, 200)
  assert.equal(verified.data.verified, true)
  assert.equal(verified.data.thisMachine, true)
  assert.equal(verified.data.machineUid, 'muid-1')

  const ping = await postJson(`${base}/api/desktop/ping`, {}, signHeaders('POST', '/api/desktop/ping'))
  assert.equal(ping.status, 200)
  assert.equal(ping.data.desktopOrigin.thisMachine, true)

  // Tampered signature rejected
  const tampered = await postJson(
    `${base}/api/desktop/verify-origin`,
    {},
    { ...signHeaders('POST', '/api/desktop/verify-origin'), 'x-tycho-desktop-sig': Buffer.alloc(64, 1).toString('base64') },
  )
  assert.equal(tampered.status, 403)

  // Update node binding
  const updated = await postJson(
    `${base}/api/desktop/node`,
    { installId, executionOptIn: false, nodeId: 'local' },
    { 'x-tycho': '1', cookie },
  )
  assert.equal(updated.data.nodeId, 'local')
  assert.equal(updated.data.executionOptIn, false)

  // Immutable revocation tombstone: revoke blocks future verify AND blocks re-binding same installId forever!
  const revoked = await postJson(`${base}/api/desktop/revoke`, { installId, reason: 'device lost' }, { 'x-tycho': '1', cookie })
  assert.equal(revoked.status, 200)
  assert.ok(revoked.data.revokedAt > 0)

  const afterRevokeVerify = await postJson(`${base}/api/desktop/verify-origin`, {}, signHeaders('POST', '/api/desktop/verify-origin'))
  assert.equal(afterRevokeVerify.status, 403)

  const rebind = await postJson(
    `${base}/api/desktop/bind`,
    { installId, name: 'Attacker Rebind', platform: 'win32', publicKey: pemPub },
    { 'x-tycho': '1', cookie },
  )
  assert.equal(rebind.status, 409)
  assert.equal(rebind.data.code, 'DESKTOP_CLIENT_REVOKED')
})
