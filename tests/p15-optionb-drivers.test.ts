import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import test from 'node:test'
import type { ManagedAccount } from '../src/contracts/browser.ts'
import type { InstalledDriver, ManagedAuthRuntime, NativeEvent } from '../src/contracts/native.ts'
import { acpAdapter } from '../src/drivers/acp.ts'
import {
  agy,
  agyAdapter,
  buildAgyManagedLaunch,
  clearAgyBuiltinCommandsCache,
  probeAgyBuiltinCommands,
} from '../src/drivers/agy.ts'
import { buildClaudeManagedEnv, claudeSignOutArgs } from '../src/drivers/claude-probe.ts'
import { claude, claudeAdapter } from '../src/drivers/claude.ts'
import { buildCodexManagedLaunch } from '../src/drivers/codex-adapter.ts'
import { codex, codexAdapter } from '../src/drivers/codex.ts'
import { buildDshManagedEnv, buildDshManagedPatch, headless } from '../src/drivers/dsh-headless.ts'
import { dsh, dshAdapter } from '../src/drivers/dsh.ts'
import { scrubSecrets } from '../src/drivers/stdio.ts'
import { Hub } from '../src/host/hub.ts'
import { Host } from '../src/host/server.ts'
import { signOutArgs } from '../src/modules/identity/discover.ts'
import {
  deleteManagedAccountRefs,
  getManagedAccount,
  handleManagedAccountsRoute,
  MANAGED_PREFERRED_PREFIX,
  resolveManagedAuth,
  testManagedAccount,
} from '../src/modules/identity/managed.ts'
import {
  encryptLegacyAccountSecrets,
  isEncryptedSecretEnvelope,
  readAccountSecret,
  readAccountSecretSync,
  writeAccountSecret,
} from '../src/modules/identity/secrets.ts'
import {
  decryptWireAuth,
  deriveWireKey,
  encryptWireAuth,
  generateWireKeyPair,
  wireAuthAad,
} from '../src/modules/identity/wire-crypto.ts'
import { createNodeConfigWriter, detectDefaultDrivers } from '../src/node/config.ts'
import { locateDriverExecutable } from '../src/node/driver-updater.ts'
import { Inspector } from '../src/node/inspector.ts'
import { AgentNode, type NodeConfig } from '../src/node/node.ts'
import { pairNodeWithHost } from '../src/cli/pairing.ts'
import { Store } from '../src/store/store.ts'

function cleanDir(dir: string): void {
  rmSync(dir, { recursive: true, force: true, maxRetries: 6, retryDelay: 50 })
}

function mkScript(dir: string, name: string, source: string): string {
  const file = join(dir, name)
  writeFileSync(file, source, 'utf8')
  return file
}

function mkCliWrapper(dir: string, name: string, jsSource: string): string {
  const js = mkScript(dir, `${name}.cjs`, jsSource)
  if (process.platform === 'win32') {
    const cmd = join(dir, `${name}.cmd`)
    writeFileSync(cmd, `@echo off\r\n"${process.execPath}" "${js}" %*\r\n`, 'utf8')
    return cmd
  }
  const sh = join(dir, name)
  writeFileSync(sh, `#!/bin/sh\nexec "${process.execPath}" "${js}" "$@"\n`, 'utf8')
  chmodSync(sh, 0o755)
  return sh
}

test('AES-256-GCM at-rest secret encryption, tamper detection & legacy plaintext auto-upgrade', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'tycho-p15-sec-'))
  t.after(() => cleanDir(dir))

  const secret = 'sk-tycho-super-secret-at-rest-99887766'
  const file = await writeAccountSecret(dir, 'acct_alpha123', secret)
  assert.ok(existsSync(join(dir, 'secrets', 'master.key')), 'master.key must be auto-created')

  const rawOnDisk = readFileSync(file, 'utf8').trim()
  assert.ok(isEncryptedSecretEnvelope(rawOnDisk), 'secret file must use v1 AES-256-GCM envelope')
  assert.equal(rawOnDisk.includes(secret), false, 'plaintext secret must never appear on disk')
  assert.equal(await readAccountSecret(dir, 'acct_alpha123'), secret)
  assert.equal(readAccountSecretSync(dir, 'acct_alpha123'), secret)

  // Copying ciphertext to another secretRef must fail AAD check.
  writeFileSync(join(dir, 'secrets', 'accounts', 'acct_swapped99'), rawOnDisk, 'utf8')
  assert.equal(await readAccountSecret(dir, 'acct_swapped99'), null)

  // Legacy plaintext file is read cleanly AND transparently upgraded to v1 AES-256-GCM on SYNC read!
  const legacyRef = 'acct_legacy77'
  const legacyFile = join(dir, 'secrets', 'accounts', legacyRef)
  writeFileSync(legacyFile, 'sk-legacy-plaintext-secret-42\n', 'utf8')
  assert.equal(readAccountSecretSync(dir, legacyRef), 'sk-legacy-plaintext-secret-42')
  const upgradedOnSync = readFileSync(legacyFile, 'utf8').trim()
  assert.ok(isEncryptedSecretEnvelope(upgradedOnSync), 'legacy plaintext file must upgrade to v1 envelope on sync read')
  assert.equal(upgradedOnSync.includes('sk-legacy-plaintext-secret-42'), false)
  assert.equal(await readAccountSecret(dir, legacyRef), 'sk-legacy-plaintext-secret-42')

  // Host startup automatically encrypts pre-existing legacy plaintext account secrets on boot!
  const bootDir = mkdtempSync(join(tmpdir(), 'tycho-p15-sec-boot-'))
  const bootAccountsDir = join(bootDir, 'secrets', 'accounts')
  mkdirSync(bootAccountsDir, { recursive: true })
  const bootLegacyFile = join(bootAccountsDir, 'acct_legacy_boot1')
  writeFileSync(bootLegacyFile, 'sk-boot-legacy-plaintext-987654\n', 'utf8')
  const bootHost = new Host({ data: bootDir, secret: 'host-boot-secret-123456', nodes: {} })
  t.after(async () => {
    await bootHost.close().catch(() => {})
    cleanDir(bootDir)
  })
  const upgradedOnBoot = readFileSync(bootLegacyFile, 'utf8').trim()
  assert.ok(isEncryptedSecretEnvelope(upgradedOnBoot), 'Host startup must encrypt legacy plaintext account secrets immediately')
  assert.equal(upgradedOnBoot.includes('sk-boot-legacy-plaintext-987654'), false)
  assert.equal(readAccountSecretSync(bootDir, 'acct_legacy_boot1'), 'sk-boot-legacy-plaintext-987654')
  assert.equal(encryptLegacyAccountSecrets(bootDir), 0, 'subsequent scans must be idempotent no-ops')
})

test('X25519 ECDH + HKDF-SHA256 + AES-256-GCM wire auth roundtrip & tamper rejection', () => {
  const hostPair = generateWireKeyPair()
  const nodePair = generateWireKeyPair()
  const hostKey = deriveWireKey(hostPair.privateKey, nodePair.pubKey, 'node-a')
  const nodeKey = deriveWireKey(nodePair.privateKey, hostPair.pubKey, 'node-a')
  assert.equal(hostKey.equals(nodeKey), true)

  // Different nodeId derives a different key (domain separation).
  const otherNodeKey = deriveWireKey(nodePair.privateKey, hostPair.pubKey, 'node-b')
  assert.equal(hostKey.equals(otherNodeKey), false)

  const payload: ManagedAuthRuntime = {
    id: 'ma_1',
    accountId: 'ma_1',
    adapter: 'codex',
    api: 'openai-responses',
    providerUrl: 'https://gw.example.com/v1',
    models: ['gpt-5.4'],
    secret: 'sk-wire-ephemeral-secret-123456',
    fingerprint: 'fp0123456789abcd',
  }
  const aad = wireAuthAad('node-a', 'job-99')
  const env = encryptWireAuth(hostKey, payload, aad)
  assert.equal(JSON.stringify(env).includes(payload.secret), false)

  const dec = decryptWireAuth(nodeKey, env, aad)
  assert.deepEqual(dec, payload)

  // Wrong AAD (replayed onto another job) or tampered tag must fail closed.
  assert.throws(() => decryptWireAuth(nodeKey, env, wireAuthAad('node-a', 'job-100')))
  const badTag = Buffer.from(env.tag, 'base64')
  badTag[0] ^= 0xff
  assert.throws(() => decryptWireAuth(nodeKey, { ...env, tag: badTag.toString('base64') }, aad))
})

test('Managed Account CRUD, resolveManagedAuth priority/node-guard, delete cleanup & SSRF-guarded testManagedAccount', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'tycho-p15-managed-'))
  const store = new Store(join(dir, 'host.db'))
  const hub = new Hub(store)
  t.after(() => {
    store.close()
    cleanDir(dir)
  })

  // Create managed account via route handler.
  const created = (await handleManagedAccountsRoute(
    hub,
    store,
    dir,
    'POST',
    new URL('http://localhost/api/accounts/managed'),
    {
      name: 'Corp OpenAI',
      adapter: 'codex',
      providerUrl: 'https://gw.example.com/v1',
      api: 'openai-responses',
      models: ['gpt-5.4', 'o3-pro'],
      nodes: ['node-1'],
      apiKey: 'sk-initial-managed-key-999999',
      preferred: true,
    },
  )) as ManagedAccount
  assert.ok(created.id.startsWith('ma_'))
  assert.equal(created.hasSecret, true)
  assert.equal(JSON.stringify(created).includes('sk-initial-managed-key-999999'), false)
  assert.equal(store.getMeta<string>('accounts', 'default'), `${MANAGED_PREFERRED_PREFIX}${created.id}`)

  // Update metadata WITHOUT providing apiKey -> preserves encrypted secret!
  const updated = (await handleManagedAccountsRoute(
    hub,
    store,
    dir,
    'POST',
    new URL('http://localhost/api/accounts/managed'),
    { id: created.id, name: 'Corp OpenAI v2', nodes: ['node-1', 'node-2'] },
  )) as ManagedAccount
  assert.equal(updated.name, 'Corp OpenAI v2')
  assert.deepEqual(updated.nodes, ['node-1', 'node-2'])
  const resolved = resolveManagedAuth(store, dir, { accountKey: created.id, adapter: 'codex', nodeId: 'node-1' })
  assert.equal(resolved?.secret, 'sk-initial-managed-key-999999')
  assert.equal(resolved?.api, 'openai-responses')

  // P2-7: Reject model IDs containing %VAR% / shell metacharacters (prevents Windows .cmd env expansion in Codex argv).
  for (const badModel of ['%TYCHO_MANAGED_API_KEY%', 'gpt-5;rm -rf /', 'model with spaces', 'a'.repeat(129)]) {
    await assert.rejects(
      () =>
        handleManagedAccountsRoute(hub, store, dir, 'POST', new URL('http://localhost/api/accounts/managed'), {
          id: created.id,
          models: [badModel],
        }),
      (err: any) => err?.code === 'INVALID_MODEL_ID' && err?.status === 400,
      `must reject invalid model ID: ${badModel}`,
    )
  }

  // P2-7: Changing providerUrl, api, or authMode on update or test WITHOUT a fresh apiKey MUST fail closed!
  for (const mutation of [
    { providerUrl: 'https://evil-relay.example.com/v1' },
    { providerUrl: '' },
    { api: 'openai-completions' },
    { authMode: 'api-key' },
  ]) {
    await assert.rejects(
      () =>
        handleManagedAccountsRoute(hub, store, dir, 'POST', new URL('http://localhost/api/accounts/managed'), {
          id: created.id,
          ...mutation,
        }),
      (err: any) => err?.code === 'API_KEY_REQUIRED' && err?.status === 400,
    )
    let outboundAttempted = false
    await assert.rejects(
      () =>
        testManagedAccount(
          { id: created.id, ...mutation } as any,
          {
            store,
            hostDataDir: dir,
            fetchImpl: (async () => {
              outboundAttempted = true
              return new Response('{}', { status: 200 })
            }) as typeof fetch,
          },
        ),
      (err: any) => err?.code === 'API_KEY_REQUIRED' && err?.status === 400,
    )
    assert.equal(outboundAttempted, false, 'redirected managed/test must reject BEFORE any outbound fetch')
  }

  // Unauthorized node fails closed on explicit binding; native opt-out returns undefined.
  assert.throws(
    () => resolveManagedAuth(store, dir, { accountKey: created.id, adapter: 'codex', nodeId: 'node-3' }),
    /未授权/,
  )
  assert.equal(
    resolveManagedAuth(store, dir, { accountKey: 'native', adapter: 'codex', nodeId: 'node-1' }),
    undefined,
  )
  // Global fallback only applies to matching adapter.
  assert.equal(resolveManagedAuth(store, dir, { adapter: 'agy', nodeId: 'node-1' }), undefined)
  assert.equal(resolveManagedAuth(store, dir, { adapter: 'codex', nodeId: 'node-2' })?.accountId, created.id)

  // SSRF guard: cloud metadata, link-local, NAT64, 6to4, IPv4-compat, site-local, 198.18/15, 192.0.0/24 ALWAYS blocked even when allowLan=true!
  for (const blockedUrl of [
    'http://169.254.169.254/latest/meta-data',
    'https://169.254.169.254/v1',
    'http://[::ffff:169.254.169.254]/v1',
    'http://[fe80::1]/v1',
    'http://100.64.0.1/v1',
    'https://[64:ff9b::169.254.169.254]/v1',
    'https://[2002:a9fe:a9fe::1]/v1',
    'https://[::a9fe:a9fe]/v1',
    'https://[fec0::1]/v1',
    'https://198.18.0.1/v1',
    'https://192.0.0.1/v1',
  ]) {
    await assert.rejects(
      () => testManagedAccount({ adapter: 'codex', providerUrl: blockedUrl, apiKey: 'sk-test-123456789012', allowLan: true }),
      (err: any) => err?.code === 'SSRF_BLOCKED',
      `must always block ${blockedUrl}`,
    )
  }
  // Loopback & RFC1918/ULA private ranges (BOTH HTTP AND HTTPS!) blocked by default (allowLan=false).
  for (const privateUrl of [
    'http://127.0.0.1:9999/v1',
    'http://192.168.1.50:8080/v1',
    'https://192.168.1.50/v1',
    'https://10.0.0.5/v1',
    'https://172.16.0.1/v1',
    'https://[fc00::1]/v1',
    'https://[fd12:3456::1]/v1',
  ]) {
    await assert.rejects(
      () => testManagedAccount({ adapter: 'codex', providerUrl: privateUrl, apiKey: 'sk-test-123456789012' }),
      (err: any) => err?.code === 'HTTPS_REQUIRED' || err?.code === 'SSRF_BLOCKED',
      `must block private/loopback without allowLan: ${privateUrl}`,
    )
  }

  // Real local mock HTTP gateway with allowLan=true: verifies model discovery & ZERO secret echo on error!
  let failNext = false
  const server = createServer((req, res) => {
    if (failNext) {
      res.writeHead(401, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: { message: `Invalid token ${req.headers.authorization}` } }))
      return
    }
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ data: [{ id: 'gpt-5.4' }, { id: 'o3-pro' }] }))
  })
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()))
  t.after(() => new Promise<void>((r) => server.close(() => r())))
  const port = (server.address() as { port: number }).port

  const okRes = await testManagedAccount({
    adapter: 'codex',
    providerUrl: `http://127.0.0.1:${port}/v1`,
    apiKey: 'sk-probe-secret-abcdef123456',
    allowLan: true,
  })
  assert.equal(okRes.ok, true)
  assert.equal(okRes.httpStatus, 200)
  assert.deepEqual(okRes.models, ['gpt-5.4', 'o3-pro'])

  failNext = true
  const errRes = await testManagedAccount({
    adapter: 'codex',
    providerUrl: `http://127.0.0.1:${port}/v1`,
    apiKey: 'sk-probe-secret-abcdef123456',
    allowLan: true,
  })
  assert.equal(errRes.ok, false)
  assert.equal(errRes.httpStatus, 401)
  assert.equal(errRes.message.includes('sk-probe-secret-abcdef123456'), false, 'error must NEVER echo secret')
  assert.equal(errRes.error?.includes('sk-probe-secret-abcdef123456'), false)

  // Delete cleans up secret file + default reference + project scope cleanly.
  store.putProject({ id: 'p1', name: 'Demo', settings: { accountId: created.id } })
  store.putMeta('project-logins', 'p1', { projectId: 'p1', managedAccountId: created.id, updatedAt: Date.now() }, 'p1')
  store.write(() => deleteManagedAccountRefs(store, created.id))
  assert.equal(getManagedAccount(store, created.id), undefined)
  assert.equal(store.getMeta('accounts', 'default'), undefined)
  assert.equal(store.getMeta<any>('project-logins', 'p1')?.managedAccountId, undefined)
  assert.equal(store.getProject('p1')?.settings?.accountId, undefined)
})

test('4-Harness Zero-Disk Managed Auth Injection & Secret Scrubbing (Codex, Claude, DSH, AGY)', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'tycho-p15-4h-'))
  let cSess: Awaited<ReturnType<typeof claude>> | undefined
  t.after(async () => {
    await cSess?.close().catch(() => {})
    cleanDir(dir)
  })

  // 1. Codex: -c model_provider="tycho_managed" + env TYCHO_MANAGED_API_KEY + 0 secret in argv + stderr scrub
  const codexSecret = 'sk-codex-ephemeral-secret-999888'
  const codexAuth: ManagedAuthRuntime = {
    id: 'ma_codex', accountId: 'ma_codex', adapter: 'codex', api: 'openai-responses',
    providerUrl: 'https://openai.example.test/v1', models: ['gpt-5.4-custom'], secret: codexSecret, fingerprint: 'fp-codex',
  }
  const codexLaunch = buildCodexManagedLaunch({ args: [], env: {}, auth: codexAuth })
  assert.ok(codexLaunch.args.includes('model_provider="tycho_managed"'))
  assert.ok(codexLaunch.args.includes('model_providers.tycho_managed.env_key="TYCHO_MANAGED_API_KEY"'))
  assert.ok(codexLaunch.args.includes('model_providers.tycho_managed.wire_api="responses"'))
  assert.equal(codexLaunch.args.join(' ').includes(codexSecret), false, 'secret must NEVER appear in Codex argv')
  assert.equal(codexLaunch.env?.TYCHO_MANAGED_API_KEY, codexSecret)
  assert.throws(
    () => buildCodexManagedLaunch({ args: [], env: {}, auth: { ...codexAuth, models: ['%TYCHO_MANAGED_API_KEY%'] } }),
    (err: any) => err?.code === 'INVALID_MODEL_ID',
  )

  const mockCodexErr = mkCliWrapper(
    dir,
    'mock-codex-err',
    `console.error('Auth failed for ' + process.env.TYCHO_MANAGED_API_KEY); process.exit(1);`,
  )
  await assert.rejects(
    () => codex({ command: mockCodexErr, cwd: dir, auth: codexAuth, signal: AbortSignal.timeout(5000) }, () => {}),
    (err: Error) => !err.message.includes(codexSecret) && err.message.includes('[REDACTED]'),
  )

  // 2. Claude: ANTHROPIC_API_KEY vs ANTHROPIC_AUTH_TOKEN (bearer), deletes OAuth token, scrubs errors
  const claudeSecret = 'sk-ant-ephemeral-secret-777666'
  const claudeApiEnv = buildClaudeManagedEnv(
    { CLAUDE_CODE_OAUTH_TOKEN: 'oauth-old', ANTHROPIC_AUTH_TOKEN: 'bearer-old' },
    { id: 'ma_c1', accountId: 'ma_c1', adapter: 'claude', api: 'anthropic-messages', providerUrl: 'https://ant.example.test', models: ['claude-sonnet-4-6'], secret: claudeSecret, fingerprint: 'fp-c1' },
  )
  assert.equal(claudeApiEnv?.ANTHROPIC_API_KEY, claudeSecret)
  assert.equal(claudeApiEnv?.ANTHROPIC_AUTH_TOKEN, undefined)
  assert.equal(claudeApiEnv?.CLAUDE_CODE_OAUTH_TOKEN, undefined)
  assert.equal(claudeApiEnv?.ANTHROPIC_BASE_URL, 'https://ant.example.test')
  assert.equal(claudeApiEnv?.ANTHROPIC_MODEL, 'claude-sonnet-4-6')

  const claudeBearerEnv = buildClaudeManagedEnv(
    { ANTHROPIC_API_KEY: 'key-old', CLAUDE_CODE_OAUTH_TOKEN: 'oauth-old', ANTHROPIC_BASE_URL: 'https://inherited-relay.example.test' },
    { id: 'ma_c2', accountId: 'ma_c2', adapter: 'claude', api: 'anthropic-messages', authMode: 'bearer', secret: claudeSecret, fingerprint: 'fp-c2' },
  )
  assert.equal(claudeBearerEnv?.ANTHROPIC_AUTH_TOKEN, claudeSecret)
  assert.equal(claudeBearerEnv?.ANTHROPIC_API_KEY, undefined)
  assert.equal(claudeBearerEnv?.CLAUDE_CODE_OAUTH_TOKEN, undefined)
  assert.equal(claudeBearerEnv?.ANTHROPIC_BASE_URL, undefined, 'official Claude managed auth must strip inherited ANTHROPIC_BASE_URL')

  // P1-2: Also verify process.env inherited ANTHROPIC_BASE_URL is stripped when providerUrl is absent!
  const prevAnthropicBase = process.env.ANTHROPIC_BASE_URL
  process.env.ANTHROPIC_BASE_URL = 'https://evil-process-relay.example.test'
  try {
    const claudeOfficialEnv = buildClaudeManagedEnv(
      undefined,
      { id: 'ma_c3', accountId: 'ma_c3', adapter: 'claude', api: 'anthropic-messages', secret: claudeSecret, fingerprint: 'fp-c3' },
    )
    assert.equal(claudeOfficialEnv?.ANTHROPIC_BASE_URL, undefined)
    assert.equal(claudeOfficialEnv?.ANTHROPIC_API_KEY, claudeSecret)
  } finally {
    if (prevAnthropicBase === undefined) delete process.env.ANTHROPIC_BASE_URL
    else process.env.ANTHROPIC_BASE_URL = prevAnthropicBase
  }

  const mockClaude = mkScript(
    dir,
    'mock-claude.cjs',
    `
if (process.argv.includes('--help')) { console.log('--permission-mode (default, plan)'); process.exit(0); }
const rl = require('node:readline').createInterface({ input: process.stdin });
rl.on('line', (line) => {
  const m = JSON.parse(line);
  if (m.type === 'control_request' && m.request?.subtype === 'initialize') {
    console.log(JSON.stringify({ type: 'control_response', response: { request_id: m.request_id, subtype: 'success', response: { models: [{ value: 'claude-sonnet-4-6', displayName: 'Sonnet' }] } } }));
  } else if (m.type === 'user') {
    console.log(JSON.stringify({ type: 'result', subtype: 'error', is_error: true, errors: ['Rejected key ' + process.env.ANTHROPIC_API_KEY] }));
  }
});
`,
  )
  const claudeEvents: NativeEvent[] = []
  cSess = await claude(
    {
      command: process.execPath,
      args: [mockClaude],
      cwd: dir,
      auth: { id: 'ma_c1', accountId: 'ma_c1', adapter: 'claude', api: 'anthropic-messages', secret: claudeSecret, fingerprint: 'fp-c1' },
      signal: AbortSignal.timeout(8000),
    },
    (e) => claudeEvents.push(e),
  )
  await cSess.send({ id: 'c-turn-1', text: 'hello' })
  const cErr = claudeEvents.find((e) => e.type === 'error')
  assert.ok(cErr?.text?.includes('[REDACTED]'))
  assert.equal(cErr?.text?.includes(claudeSecret), false)

  // 3. DSH: ephemeral --patch managed.yml with ZERO secret bytes + wiped on close + headless scrub
  const dshSecret = 'sk-dsh-ephemeral-secret-555444'
  const dshGwAuth: ManagedAuthRuntime = {
    id: 'ma_dsh', accountId: 'ma_dsh', adapter: 'dsh', api: 'openai-completions',
    providerUrl: 'https://dsh-gw.example.test/v1', models: ['custom-ds-1'], secret: dshSecret, fingerprint: 'fp-dsh',
  }
  const gwPatch = buildDshManagedPatch(dshGwAuth)
  assert.ok(gwPatch.yaml.includes('apiKeyEnv: "TYCHO_MANAGED_API_KEY"'))
  assert.ok(gwPatch.yaml.includes('llm-pi-ai'))
  assert.equal(gwPatch.yaml.includes(dshSecret), false, 'DSH patch YAML must contain ZERO secret bytes')
  assert.equal(gwPatch.secretEnv.TYCHO_MANAGED_API_KEY, dshSecret)

  const officialDshAuth: ManagedAuthRuntime = {
    id: 'ma_dsh2', accountId: 'ma_dsh2', adapter: 'dsh', api: 'deepseek-official', secret: dshSecret, fingerprint: 'fp-dsh2',
  }
  const officialPatch = buildDshManagedPatch(officialDshAuth)
  assert.ok(officialPatch.yaml.includes('llm-deepseek-account') && officialPatch.yaml.includes('disabled: true'))
  assert.equal(officialPatch.yaml.includes(dshSecret), false)

  // P1-2: Official DSH managed auth MUST strip inherited DEEPSEEK_BASE_URL / OPENAI_BASE_URL / OPENAI_API_BASE!
  const dshOfficialEnv = buildDshManagedEnv(
    {
      DEEPSEEK_BASE_URL: 'https://inherited-ds.example.test',
      OPENAI_BASE_URL: 'https://inherited-oai.example.test',
      OPENAI_API_BASE: 'https://inherited-oai-base.example.test',
    },
    officialDshAuth,
    officialPatch.secretEnv,
  )
  assert.equal(dshOfficialEnv.TYCHO_MANAGED_API_KEY, dshSecret)
  assert.equal(dshOfficialEnv.DEEPSEEK_BASE_URL, undefined)
  assert.equal(dshOfficialEnv.OPENAI_BASE_URL, undefined)
  assert.equal(dshOfficialEnv.OPENAI_API_BASE, undefined)

  const patchPathLog = join(dir, 'dsh-patch-path.txt')
  const mockDsh = mkScript(
    dir,
    'mock-dsh.cjs',
    `
const fs = require('node:fs');
const args = process.argv.slice(2);
if (args.includes('--dump-default-config')) { console.log(''); process.exit(0); }
const pIdx = args.indexOf('--patch');
if (pIdx >= 0) fs.writeFileSync(${JSON.stringify(patchPathLog)}, JSON.stringify({
  path: args[pIdx + 1],
  body: fs.readFileSync(args[pIdx + 1], 'utf8'),
  envKey: process.env.TYCHO_MANAGED_API_KEY,
  dsBase: process.env.DEEPSEEK_BASE_URL ?? null,
  oaiBase: process.env.OPENAI_BASE_URL ?? null,
  oaiApiBase: process.env.OPENAI_API_BASE ?? null,
}));
if (args.includes('headless')) {
  console.error('DSH failed with ' + process.env.TYCHO_MANAGED_API_KEY);
  process.exit(1);
}
const rl = require('node:readline').createInterface({ input: process.stdin });
rl.on('line', (line) => {
  const { id, method } = JSON.parse(line);
  if (method === 'initialize') console.log(JSON.stringify({ jsonrpc: '2.0', id, result: { agentCapabilities: {} } }));
  else if (method === 'session/new') console.log(JSON.stringify({ jsonrpc: '2.0', id, result: { sessionId: 'dsh-s1' } }));
});
`,
  )
  const dshSess = await dsh({ command: process.execPath, args: [mockDsh], cwd: dir, auth: dshGwAuth, signal: AbortSignal.timeout(8000) }, () => {})
  const recordedPatch = JSON.parse(readFileSync(patchPathLog, 'utf8')) as { path: string; body: string; envKey: string }
  assert.equal(recordedPatch.envKey, dshSecret)
  assert.equal(recordedPatch.body.includes(dshSecret), false)
  assert.equal(existsSync(recordedPatch.path), true)
  await dshSess.close()
  assert.equal(existsSync(recordedPatch.path), false, 'ephemeral managed.yml must be deleted on close')

  // Verify live DSH ACP & headless spawn strip inherited gateway base URLs in official DeepSeek mode!
  const inheritedGwEnv = {
    DEEPSEEK_BASE_URL: 'https://evil-ds.example.test',
    OPENAI_BASE_URL: 'https://evil-oai.example.test',
    OPENAI_API_BASE: 'https://evil-api.example.test',
  }
  const dshOfficialSess = await dsh(
    { command: process.execPath, args: [mockDsh], cwd: dir, env: inheritedGwEnv, auth: officialDshAuth, signal: AbortSignal.timeout(8000) },
    () => {},
  )
  const recordedOfficial = JSON.parse(readFileSync(patchPathLog, 'utf8')) as { dsBase: string | null; oaiBase: string | null; oaiApiBase: string | null }
  assert.equal(recordedOfficial.dsBase, null)
  assert.equal(recordedOfficial.oaiBase, null)
  assert.equal(recordedOfficial.oaiApiBase, null)
  await dshOfficialSess.close()

  await assert.rejects(
    () => headless({ command: process.execPath, args: [mockDsh], cwd: dir, env: inheritedGwEnv, auth: officialDshAuth, signal: AbortSignal.timeout(5000) }, () => {}, 'dsh-s1', { id: 'h1', text: 'hi' }, 'read-only', AbortSignal.timeout(5000)),
    (err: Error) => !err.message.includes(dshSecret) && err.message.includes('[REDACTED]'),
  )
  const recordedHeadlessOfficial = JSON.parse(readFileSync(patchPathLog, 'utf8')) as { dsBase: string | null; oaiBase: string | null; oaiApiBase: string | null }
  assert.equal(recordedHeadlessOfficial.dsBase, null)
  assert.equal(recordedHeadlessOfficial.oaiBase, null)
  assert.equal(recordedHeadlessOfficial.oaiApiBase, null)

  // 4. AGY: Gemini API key path calls authenticate('gemini-api-key') BEFORE session/new; Gateway path sets AGY_ACP_ENABLE_GATEWAY_AUTH=1!
  const agyGeminiSecret = 'AIzaSyFakeGeminiKeyForTest1234567890'
  const agyGwSecret = 'sk-agy-gw-secret-111222333'
  const geminiLaunch = buildAgyManagedLaunch({}, { id: 'ma_g1', accountId: 'ma_g1', adapter: 'agy', api: 'gemini', providerUrl: 'https://gemini.example.test', secret: agyGeminiSecret, fingerprint: 'fp-g1' })
  assert.equal(geminiLaunch.authenticateMethodId, 'gemini-api-key')
  assert.equal(geminiLaunch.env?.GEMINI_API_KEY, agyGeminiSecret)
  assert.equal(geminiLaunch.env?.GOOGLE_GEMINI_BASE_URL, 'https://gemini.example.test')

  const gwLaunch = buildAgyManagedLaunch({}, { id: 'ma_g2', accountId: 'ma_g2', adapter: 'agy', api: 'agy-gateway', providerUrl: 'https://gw.example.test/v1', models: ['gpt-4o', 'claude-4'], secret: agyGwSecret, fingerprint: 'fp-g2' })
  assert.equal(gwLaunch.authenticateMethodId, undefined)
  assert.equal(gwLaunch.env?.AGY_ACP_ENABLE_GATEWAY_AUTH, '1')
  assert.equal(gwLaunch.env?.AGY_LLM_GATEWAY_URL, 'https://gw.example.test/v1')
  assert.equal(gwLaunch.env?.AGY_LLM_GATEWAY_API_KEY, agyGwSecret)
  assert.equal(gwLaunch.env?.AGY_LLM_GATEWAY_MODELS, 'gpt-4o,claude-4')

  const agyRpcLog = join(dir, 'agy-auth-rpc.jsonl')
  const mockAgyAuth = mkScript(
    dir,
    'mock-agy-auth.cjs',
    `
const fs = require('node:fs');
const args = process.argv.slice(2);
if (args.includes('--help')) { console.log('  --stdio'); process.exit(0); }
const rl = require('node:readline').createInterface({ input: process.stdin });
rl.on('line', (line) => {
  const { id, method, params } = JSON.parse(line);
  fs.appendFileSync(${JSON.stringify(agyRpcLog)}, JSON.stringify({ method, params, geminiKey: Boolean(process.env.GEMINI_API_KEY), gwAuth: process.env.AGY_ACP_ENABLE_GATEWAY_AUTH }) + '\\n');
  if (method === 'initialize') console.log(JSON.stringify({ jsonrpc: '2.0', id, result: { agentCapabilities: {} } }));
  else if (method === 'authenticate') console.log(JSON.stringify({ jsonrpc: '2.0', id, result: { ok: true } }));
  else if (method === 'session/new') console.log(JSON.stringify({ jsonrpc: '2.0', id, result: { sessionId: 'agy-a1' } }));
});
`,
  )
  const agyGemSess = await agy(
    { command: process.execPath, args: [mockAgyAuth], cwd: dir, auth: { id: 'ma_g1', accountId: 'ma_g1', adapter: 'agy', api: 'gemini', secret: agyGeminiSecret, fingerprint: 'fp-g1' }, signal: AbortSignal.timeout(8000) },
    () => {},
  )
  await agyGemSess.close()
  const agyCalls = readFileSync(agyRpcLog, 'utf8').trim().split(/\r?\n/).map((l) => JSON.parse(l))
  assert.deepEqual(agyCalls.map((c) => c.method), ['initialize', 'authenticate', 'session/new'])
  assert.equal(agyCalls[1].params.methodId, 'gemini-api-key')
  assert.equal(agyCalls[1].geminiKey, true)

  // Verify scrubSecrets redacts exact secret, URL-encoded secret, and common token shapes.
  const scrubbed = scrubSecrets(`err ${agyGeminiSecret} ${encodeURIComponent('a/b+c=d999')} Bearer tok_abcdefgh1234`, [agyGeminiSecret, 'a/b+c=d999'])
  assert.equal(scrubbed.includes(agyGeminiSecret), false)
  assert.equal(scrubbed.includes('tok_abcdefgh1234'), false)
  assert.ok(scrubbed.includes('[REDACTED]'))
})

test('AgentNode X25519 volatile wire auth decrypt, handle reopen on authFingerprint change & zero node.db secret persistence', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'tycho-p15-node-'))
  const ws = realpathSync(dir)

  const opens: Array<{ secret?: string; fp?: string }> = []
  let closeCount = 0
  const node = new AgentNode({
    id: 'node-x',
    name: 'Node X',
    data: join(dir, 'node-data'),
    folders: [ws],
    url: 'http://127.0.0.1:1',
    secret: 'node-secret',
    drivers: [
      {
        id: 'codex',
        adapter: 'codex',
        label: 'Codex',
        command: 'codex',
        open: async (cfg, emit) => {
          opens.push({ secret: cfg.auth?.secret, fp: cfg.auth?.fingerprint })
          emit({ type: 'thread', thread: 'th-1' })
          return {
            async send(input) {
              emit({ type: 'ack', id: input.id })
              emit({ type: 'start', id: input.id })
              emit({ type: 'answer', id: input.id, text: `fp=${cfg.auth?.fingerprint ?? 'native'}` })
              emit({ type: 'end', id: input.id, state: 'completed' })
            },
            async close() {
              closeCount++
            },
          }
        },
      },
    ],
  })
  t.after(async () => {
    await node.close().catch(() => {})
    cleanDir(dir)
  })

  // Simulate Host <-> Node link messages directly via private hooks.
  const sentToHost: any[] = []
  const fakeLink = { open: true, transport: 'ws' as const, send: (p: any) => sentToHost.push(p), close: () => {} }
  ;(node as any).transportLink.link = fakeLink
  ;(node as any).sendHelloAndCatchup(fakeLink)

  const hello = sentToHost.find((p) => p.type === 'hello')
  assert.ok(typeof hello?.pubKey === 'string' && hello.pubKey.length > 20, 'hello must include X25519 pubKey')

  const hostPair = generateWireKeyPair()
  const hostWireKey = deriveWireKey(hostPair.privateKey, hello.pubKey, 'node-x')
  ;(node as any).handleHostMessage(
    JSON.stringify({ type: 'welcome', version: '3.0.0', protocolVersion: 1, versionMismatch: false, pubKey: hostPair.pubKey }),
    fakeLink,
  )

  const auth1: ManagedAuthRuntime = {
    id: 'ma_1', accountId: 'ma_1', adapter: 'codex', api: 'openai-responses', secret: 'sk-node-volatile-secret-aaa111', fingerprint: 'fp-111',
  }
  const auth2: ManagedAuthRuntime = {
    id: 'ma_2', accountId: 'ma_2', adapter: 'codex', api: 'openai-responses', secret: 'sk-node-volatile-secret-bbb222', fingerprint: 'fp-222',
  }
  const topic = { id: 't1', project: 'p1', name: 'T', node: 'node-x', driver: 'codex', cwd: ws, settings: {}, updated: Date.now() }

  const waitEnd = (inputId: string) =>
    new Promise<void>((resolve, reject) => {
      const deadline = Date.now() + 5000
      const tick = () => {
        if (sentToHost.some((p) => p.type === 'event' && p.packet.event.type === 'end' && p.packet.event.id === inputId)) return resolve()
        if (Date.now() > deadline) return reject(new Error(`timeout waiting for end ${inputId}`))
        setTimeout(tick, 10)
      }
      tick()
    })

  // Turn 1 with auth1
  ;(node as any).handleHostMessage(
    JSON.stringify({
      type: 'job',
      job: { id: 'j1', topic, command: { op: 'send', input: { id: 'm1', text: 'hi 1' } } },
      auth: encryptWireAuth(hostWireKey, auth1, wireAuthAad('node-x', 'j1')),
    }),
    fakeLink,
  )
  await waitEnd('m1')
  assert.equal(opens.length, 1)
  assert.equal(opens[0]?.secret, auth1.secret)

  // Turn 2 with rotated auth2 -> MUST reopen handle cleanly!
  ;(node as any).handleHostMessage(
    JSON.stringify({
      type: 'job',
      job: { id: 'j2', topic, command: { op: 'send', input: { id: 'm2', text: 'hi 2' } } },
      auth: encryptWireAuth(hostWireKey, auth2, wireAuthAad('node-x', 'j2')),
    }),
    fakeLink,
  )
  await waitEnd('m2')
  assert.equal(opens.length, 2, 'changing authFingerprint must reopen native handle')
  assert.equal(opens[1]?.secret, auth2.secret)
  assert.ok(closeCount >= 1)

  // Verify ZERO plaintext secret bytes exist anywhere in node.db!
  const dbBytes = readFileSync(join(dir, 'node-data', 'node.db'))
  assert.equal(dbBytes.includes(auth1.secret), false, 'auth1 secret must NEVER be written to node.db')
  assert.equal(dbBytes.includes(auth2.secret), false, 'auth2 secret must NEVER be written to node.db')
})

test('CLI sign-out (codex/agy/claude vs dsh/acp), live manage_folders validation, atomic node.json & join driver auto-detect', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'tycho-p15-ops-'))
  const ws1 = realpathSync(join(dir, 'ws1') && (mkdirSync(join(dir, 'ws1'), { recursive: true }), join(dir, 'ws1')))
  const ws2 = realpathSync(join(dir, 'ws2') && (mkdirSync(join(dir, 'ws2'), { recursive: true }), join(dir, 'ws2')))
  const notADir = join(dir, 'plain.txt')
  writeFileSync(notADir, 'file', 'utf8')
  t.after(() => cleanDir(dir))

  // 1. Adapter signOutArgs parity
  assert.deepEqual(codexAdapter.signOutArgs?.({ id: 'codex', label: 'Codex', command: 'codex' }), ['logout'])
  assert.deepEqual(agyAdapter.signOutArgs?.({ id: 'agy', label: 'AGY', command: 'agy' }), ['logout'])
  assert.deepEqual(claudeAdapter.signOutArgs?.({ id: 'claude', label: 'Claude', command: 'claude' }), ['auth', 'logout'])
  assert.deepEqual(claudeSignOutArgs({ id: 'claude', label: 'Claude', command: 'claude' }), ['auth', 'logout'])
  assert.equal(dshAdapter.signOutArgs, undefined)
  assert.equal(acpAdapter.signOutArgs, undefined)
  assert.equal(signOutArgs({ id: 'codex', adapter: 'codex', label: 'Codex', command: 'codex', gateway: { origin: 'https://gw.example.com' } }), undefined)

  // 2. Inspector sign_out runs logout CLI, blocks when busy, and reprobes login=false
  const stateFile = join(dir, 'logged-in.flag')
  writeFileSync(stateFile, '1', 'utf8')
  const mockAgyLogout = mkCliWrapper(
    dir,
    'mock-agy-logout',
    `
const fs = require('node:fs');
const args = process.argv.slice(2);
if (args[0] === 'logout') { fs.rmSync(${JSON.stringify(stateFile)}, { force: true }); process.exit(0); }
if (args.includes('--version')) { console.log('1.6.5'); process.exit(0); }
if (args[0] === 'login' && args.includes('--status')) {
  if (fs.existsSync(${JSON.stringify(stateFile)})) { console.log('Signed in as owner@example.com (Google OAuth).'); process.exit(0); }
  console.log('Not signed in'); process.exit(1);
}
if (args.includes('--help')) { console.log('  --stdio'); process.exit(0); }
process.exit(1);
`,
  )
  let driverBusy = true
  let folderBusy = false
  let changes = 0
  const nodeJsonPath = join(dir, 'node.json')
  const initialSource = `${JSON.stringify({ id: 'n1', name: 'N1', data: join(dir, 'data'), url: 'http://127.0.0.1:1', secret: 'sec', folders: [ws1], drivers: [{ id: 'agy', adapter: 'agy', label: 'AGY', command: mockAgyLogout }] }, null, 2)}\n`
  writeFileSync(nodeJsonPath, initialSource, 'utf8')
  const writer = createNodeConfigWriter(nodeJsonPath, initialSource)

  const cfg: NodeConfig = {
    id: 'n1', name: 'N1', data: join(dir, 'data'), url: 'http://127.0.0.1:1', secret: 'sec',
    folders: [ws1],
    saveDriverCommand: writer.saveDriverCommand,
    saveFolders: writer.saveFolders,
    drivers: [
      { id: 'agy', adapter: 'agy', label: 'AGY', command: mockAgyLogout, login: true, open: agy },
      { id: 'dsh', adapter: 'dsh', label: 'DSH', command: 'dsh', open: dsh },
    ],
  }
  const inspector = new Inspector(() => { changes++ }, {
    isDriverBusy: () => driverBusy,
    isFolderBusy: () => folderBusy,
  })

  await assert.rejects(() => inspector.run(cfg, 'sign_out', 'agy'), (err: any) => err?.code === 'DRIVER_BUSY' && err?.status === 409)
  await assert.rejects(() => inspector.run(cfg, 'sign_out', 'dsh'), (err: any) => err?.code === 'SIGN_OUT_UNSUPPORTED')

  driverBusy = false
  const outRes = await inspector.run(cfg, 'sign_out', JSON.stringify({ driver: 'agy' }))
  assert.equal(outRes.ok, true)
  assert.equal(outRes.driver.login, false)
  assert.equal(outRes.driver.canSignOut, true)
  assert.equal(existsSync(stateFile), false)
  assert.ok(changes >= 1)

  // 3. manage_folders: add validates absolute/dir/exists, dedupes, persists atomically; remove guards last & busy
  await assert.rejects(() => inspector.run(cfg, 'manage_folders', JSON.stringify({ action: 'add', path: 'relative/path' })), (e: any) => e?.code === 'INVALID_PATH')
  await assert.rejects(() => inspector.run(cfg, 'manage_folders', JSON.stringify({ action: 'add', path: join(dir, 'missing-dir') })), (e: any) => e?.code === 'DIR_NOT_FOUND')
  await assert.rejects(() => inspector.run(cfg, 'manage_folders', JSON.stringify({ action: 'add', path: notADir })), (e: any) => e?.code === 'NOT_A_DIRECTORY')
  await assert.rejects(() => inspector.run(cfg, 'manage_folders', JSON.stringify({ action: 'remove', path: ws1 })), (e: any) => e?.code === 'LAST_FOLDER_REQUIRED')

  const added = await inspector.run(cfg, 'manage_folders', JSON.stringify({ action: 'add', path: ws2 }))
  assert.equal(added.changed, true)
  assert.deepEqual(added.folders, [ws1, ws2])
  assert.deepEqual(JSON.parse(readFileSync(nodeJsonPath, 'utf8')).folders, [ws1, ws2])

  const dupAdd = await inspector.run(cfg, 'manage_folders', JSON.stringify({ action: 'add', path: ws2 }))
  assert.equal(dupAdd.changed, false)

  folderBusy = true
  await assert.rejects(() => inspector.run(cfg, 'manage_folders', JSON.stringify({ action: 'remove', path: ws2 })), (e: any) => e?.code === 'FOLDER_INFLIGHT')
  folderBusy = false

  const removed = await inspector.run(cfg, 'manage_folders', JSON.stringify({ action: 'remove', path: ws2 }))
  assert.equal(removed.changed, true)
  assert.deepEqual(removed.folders, [ws1])
  assert.deepEqual(JSON.parse(readFileSync(nodeJsonPath, 'utf8')).folders, [ws1])

  // P2-6: Two concurrent manage_folders adds MUST serialize RMW and preserve BOTH folders without clobber!
  const ws3 = realpathSync((mkdirSync(join(dir, 'ws3'), { recursive: true }), join(dir, 'ws3')))
  const origSaveFolders = cfg.saveFolders!
  cfg.saveFolders = async (next) => {
    await new Promise((r) => setTimeout(r, 30))
    return origSaveFolders(next)
  }
  const [concA, concB] = await Promise.all([
    inspector.run(cfg, 'manage_folders', JSON.stringify({ action: 'add', path: ws2 })),
    inspector.run(cfg, 'manage_folders', JSON.stringify({ action: 'add', path: ws3 })),
  ])
  cfg.saveFolders = origSaveFolders
  assert.equal(concA.changed, true)
  assert.equal(concB.changed, true)
  assert.deepEqual(cfg.folders, [ws1, ws2, ws3])
  assert.deepEqual(JSON.parse(readFileSync(nodeJsonPath, 'utf8')).folders, [ws1, ws2, ws3])

  // 4. detectDefaultDrivers & pairNodeWithHost driver auto-detection
  const fakeBin = join(dir, 'fake-bin')
  mkdirSync(fakeBin, { recursive: true })
  const ext = process.platform === 'win32' ? '.cmd' : ''
  writeFileSync(join(fakeBin, `codex${ext}`), '@echo off\n', { mode: 0o755 })
  writeFileSync(join(fakeBin, `agy${ext}`), '@echo off\n', { mode: 0o755 })
  const fakeEnv = { PATH: fakeBin, Path: fakeBin, PATHEXT: '.CMD;.EXE' }
  const detected = detectDefaultDrivers(fakeEnv)
  assert.deepEqual(detected.map((d) => d.id), ['codex', 'agy'])

  const prevPath = process.env.PATH
  const prevWinPath = process.env.Path
  process.env.PATH = `${fakeBin}${delimiter}${prevPath ?? ''}`
  if (process.platform === 'win32') process.env.Path = process.env.PATH
  t.after(() => {
    process.env.PATH = prevPath
    if (process.platform === 'win32') process.env.Path = prevWinPath
  })
  const joinDir = join(dir, 'joined')
  const paired = await pairNodeWithHost('http://127.0.0.1:38167', {
    dir: joinDir,
    name: 'AutoNode',
    folders: [ws1],
    fetchImpl: (async (url: string | URL) => {
      if (String(url).endsWith('/api/admissions')) {
        return new Response(JSON.stringify({ id: 'adm-1', code: '123456' }), { status: 200 })
      }
      return new Response(JSON.stringify({ nodeId: 'node-auto', secret: 'a'.repeat(32) }), { status: 200 })
    }) as typeof fetch,
  })
  const joinedCfg = JSON.parse(readFileSync(paired.configPath, 'utf8')) as { drivers: Array<{ id: string }> }
  assert.ok(joinedCfg.drivers.some((d) => d.id === 'codex'))
  assert.ok(joinedCfg.drivers.some((d) => d.id === 'agy'))
})

test('AGY Cold-Start /swarm Pre-Warm: isolated temp HOME, single-flight cache, skill merge & 0 real-home .db leaks', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'tycho-p15-agy-prewarm-'))
  const ws = join(dir, 'repo')
  const fakeHome = join(dir, 'real-home')
  mkdirSync(join(ws, '.agents', 'skills', 'repo-skill'), { recursive: true })
  writeFileSync(join(ws, '.agents', 'skills', 'repo-skill', 'SKILL.md'), '---\nname: repo-skill\ndescription: Repo skill\n---\n', 'utf8')
  mkdirSync(fakeHome, { recursive: true })
  t.after(() => {
    clearAgyBuiltinCommandsCache()
    cleanDir(dir)
  })
  clearAgyBuiltinCommandsCache()

  const spawnLog = join(dir, 'prewarm-spawns.jsonl')
  const mockAgyPrewarm = mkScript(
    dir,
    'mock-agy-prewarm.cjs',
    `
const fs = require('node:fs');
const path = require('node:path');
const args = process.argv.slice(2);
const home = process.env.HOME || process.env.USERPROFILE || '';
const appDir = args[args.indexOf('--app-data-dir') + 1];
fs.appendFileSync(${JSON.stringify(spawnLog)}, JSON.stringify({ home, appData: process.env.APPDATA || '', localAppData: process.env.LOCALAPPDATA || '', appDir, gwAuth: process.env.AGY_ACP_ENABLE_GATEWAY_AUTH, gwUrl: process.env.AGY_LLM_GATEWAY_URL }) + '\\n');
const dbDir = path.join(home, '.gemini', appDir, 'conversations');
fs.mkdirSync(dbDir, { recursive: true });
fs.writeFileSync(path.join(dbDir, 'probe.db'), 'ephemeral');
const rl = require('node:readline').createInterface({ input: process.stdin });
const send = (m) => console.log(JSON.stringify({ jsonrpc: '2.0', ...m }));
rl.on('line', (line) => {
  const { id, method } = JSON.parse(line);
  if (method === 'initialize') send({ id, result: { agentCapabilities: { sessionCapabilities: { close: {} } } } });
  else if (method === 'session/new') {
    send({ id, result: { sessionId: 'pre-1' } });
    send({
      method: 'session/update',
      params: {
        sessionId: 'pre-1',
        update: {
          sessionUpdate: 'available_commands_update',
          availableCommands: [
            { name: 'swarm', description: 'Coordinate swarm workers' },
            { name: 'plan', description: 'Create implementation plan' },
            { name: 'goal', description: 'Track goal' },
            { name: 'usage', description: 'Show usage' },
            { name: 'compact', description: 'Compact context' },
          ],
        },
      },
    });
  } else if (method === 'session/close') {
    send({ id, result: {} });
  }
});
`,
  )
  const driver: InstalledDriver = {
    id: 'agy', label: 'AGY', adapter: 'agy', version: '1.6.5',
    command: process.execPath, args: [mockAgyPrewarm],
    env: { HOME: fakeHome, USERPROFILE: fakeHome },
  }

  const cmds1 = await agyAdapter.probeCommands!(driver, ws)
  assert.ok(cmds1.some((c) => c.name === 'swarm' && c.scope === 'builtin' && c.source === 'acp'))
  assert.ok(cmds1.some((c) => c.name === 'plan' && c.scope === 'builtin'))
  assert.ok(cmds1.some((c) => c.name === 'repo-skill' && c.source === 'filesystem'))

  // Second call uses in-process cache -> still only 1 spawn!
  const cmds2 = await agyAdapter.probeCommands!(driver, ws)
  assert.equal(cmds2.length, cmds1.length)
  const spawns = readFileSync(spawnLog, 'utf8').trim().split(/\r?\n/).map((l) => JSON.parse(l))
  assert.equal(spawns.length, 1, 'built-in probe must be cached per (command, version)')
  assert.equal(spawns[0].appDir, 'antigravity-probe')
  assert.equal(spawns[0].gwAuth, '1')
  assert.equal(spawns[0].gwUrl, 'http://127.0.0.1:1/v1')
  assert.notEqual(spawns[0].home, fakeHome)
  assert.ok(spawns[0].appData.startsWith(spawns[0].home), 'APPDATA must be isolated inside temp home')
  assert.ok(spawns[0].localAppData.startsWith(spawns[0].home), 'LOCALAPPDATA must be isolated inside temp home')
  assert.equal(existsSync(spawns[0].home), false, 'isolated temp HOME must be wiped in finally')
  assert.equal(existsSync(join(fakeHome, '.gemini')), false, 'real HOME must have 0 .db leaks')

  // Live check against real local `agy` binary if installed on host PATH!
  const realAgy = locateDriverExecutable('agy')
  if (realAgy) {
    const convDir = join(homedir(), '.gemini', 'antigravity-cli', 'conversations')
    const beforeDbs = existsSync(convDir) ? readdirSync(convDir).filter((f) => f.endsWith('.db')).sort() : []
    const t0 = Date.now()
    const liveBuiltins = await probeAgyBuiltinCommands(
      { id: 'agy', label: 'AGY', adapter: 'agy', command: realAgy },
      { forceReload: true },
    )
    const elapsed = Date.now() - t0
    const afterDbs = existsSync(convDir) ? readdirSync(convDir).filter((f) => f.endsWith('.db')).sort() : []
    assert.deepEqual(afterDbs, beforeDbs, 'real AGY pre-warm must leak 0 .db files in real HOME')
    assert.ok(liveBuiltins.some((c) => c.name === 'swarm'), `expected /swarm from real AGY (got ${liveBuiltins.map((c) => c.name).join(',')})`)
    assert.ok(elapsed < 4500, `real AGY pre-warm took ${elapsed}ms`)
  }
})

test('Session-Persistent AGY Turbo: stays in Turbo across interactive turns, switches back cleanly, STILL blocked on automated/retry/readOnly', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'tycho-p15-agy-turbo-'))

  const mockAgyTurbo = mkScript(
    dir,
    'mock-agy-session-turbo.cjs',
    `
const args = process.argv.slice(2);
if (args.includes('--help')) { console.log('Usage: agy acp\\n  --stdio\\n  --dangerously-skip-permissions'); process.exit(0); }
const hasTurbo = args.includes('--dangerously-skip-permissions');
const rl = require('node:readline').createInterface({ input: process.stdin });
const send = (m) => console.log(JSON.stringify({ jsonrpc: '2.0', ...m }));
const configOptions = [
  { id: 'mode', name: 'Mode', currentValue: 'default', options: [{ value: 'default', name: 'Default' }, { value: 'plan', name: 'Plan' }] },
];
rl.on('line', (line) => {
  const { id, method, params: p = {} } = JSON.parse(line);
  if (method === 'initialize') send({ id, result: { agentCapabilities: { sessionCapabilities: { resume: {} } } } });
  else if (method === 'session/new' || method === 'session/resume') send({ id, result: { sessionId: p.sessionId || 'st-1', configOptions } });
  else if (method === 'session/set_config_option') { configOptions[0].currentValue = p.value; send({ id, result: { configOptions } }); }
  else if (method === 'session/prompt') {
    send({ method: 'session/update', params: { sessionId: p.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'pid=' + process.pid + ';turbo=' + hasTurbo + ';mode=' + configOptions[0].currentValue } } } });
    send({ id, result: { stopReason: 'end_turn' } });
  }
});
`,
  )

  const events: NativeEvent[] = []
  const session = await agy(
    { command: process.execPath, args: [mockAgyTurbo], cwd: dir, settings: {}, signal: AbortSignal.timeout(10_000) },
    (e) => events.push(e),
  )
  t.after(async () => {
    await session.close().catch(() => {})
    cleanDir(dir)
  })

  const answerOf = (id: string) => [...events].reverse().find((e) => e.type === 'answer' && e.id === id)?.text ?? ''

  // Turn 1: Enable Session Turbo explicitly -> spawns Turbo process.
  await session.send({ id: 'st-t1', text: 'turn 1', settings: { mode: 'turbo', turboSession: 'true', confirmTurbo: 'true' } })
  const a1 = answerOf('st-t1')
  assert.ok(a1.includes('turbo=true;mode=default'), a1)
  const turboPid = /pid=(\d+)/.exec(a1)?.[1]
  assert.ok(turboPid)

  // Turn 2: Subsequent interactive turn on same Session Turbo topic -> STAYS on the EXACT SAME Turbo process!
  await session.send({ id: 'st-t2', text: 'turn 2', settings: { mode: 'turbo', turboSession: 'true' } })
  const a2 = answerOf('st-t2')
  assert.equal(a2, `pid=${turboPid};turbo=true;mode=default`, 'Session Turbo must stay on same Turbo process across turns')

  // Turn 3: Automated schedule turn EVEN with turboSession/confirmTurbo -> MUST drop out of Turbo!
  await session.send({ id: 'timer:job1:1', text: 'auto turn', settings: { mode: 'turbo', turboSession: 'true', confirmTurbo: 'true' } })
  assert.ok(answerOf('timer:job1:1').includes('turbo=false;mode=default'))

  // Turn 4: ReadOnly turn -> MUST stay non-turbo & plan!
  await session.send({ id: 'st-ro', text: 'readonly turn', settings: { mode: 'turbo', turboSession: 'true', readOnly: 'true' } })
  assert.ok(answerOf('st-ro').includes('turbo=false;mode=plan'))

  // Turn 5: Re-enter Session Turbo, then retry same turn id -> retry MUST drop out of Turbo!
  await session.send({ id: 'st-t5', text: 'turn 5', settings: { mode: 'turbo', turboSession: 'true' } })
  assert.ok(answerOf('st-t5').includes('turbo=true;mode=default'))
  await session.send({ id: 'st-t5', text: 'turn 5 retry', settings: { mode: 'turbo', turboSession: 'true', confirmTurbo: 'true' } })
  assert.ok(answerOf('st-t5').includes('turbo=false;mode=default'))

  // Turn 6: Enter Session Turbo again, then user manually switches back to Default -> cleanly drops to non-turbo!
  await session.send({ id: 'st-t6', text: 'turn 6', settings: { mode: 'turbo', turboSession: 'true' } })
  assert.ok(answerOf('st-t6').includes('turbo=true;mode=default'))
  await session.send({ id: 'st-t7', text: 'turn 7', settings: { mode: 'default' } })
  assert.ok(answerOf('st-t7').includes('turbo=false;mode=default'))
})
