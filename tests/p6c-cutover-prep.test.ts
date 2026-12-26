import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHmac, randomBytes, scryptSync } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { createHost } from '../src/cli/main.ts'
import { AuthManager } from '../src/host/auth.ts'
import { renameWithRetry } from '../src/migration/delta.ts'
import { import44 } from '../src/migration/legacy.ts'
import { readAccountSecret } from '../src/modules/identity/secrets.ts'
import { hash, safeReadSecret, type Binding, type BotConfig } from '../src/modules/im/core.ts'
import { Store } from '../src/store/store.ts'
import { createFullDomainScenario } from './helpers/v73-fixture.ts'

const REPO_ROOT = resolve(import.meta.dirname, '..')

test('renameWithRetry retries transient Windows EPERM/EBUSY/EACCES and fails fast on ENOENT', async () => {
  const codes = ['EPERM', 'EBUSY', 'EACCES']
  let attempts = 0
  await renameWithRetry('a', 'b', 5, async () => {
    const code = codes[attempts++]
    if (code) {
      const err = Object.assign(new Error(`transient ${code}`), { code })
      throw err
    }
  })
  assert.equal(attempts, 4)

  let nonRetryAttempts = 0
  await assert.rejects(
    () =>
      renameWithRetry('a', 'b', 5, async () => {
        nonRetryAttempts++
        throw Object.assign(new Error('missing'), { code: 'ENOENT' })
      }),
    { code: 'ENOENT' },
  )
  assert.equal(nonRetryAttempts, 1)

  let exhaustedAttempts = 0
  await assert.rejects(
    () =>
      renameWithRetry('a', 'b', 2, async () => {
        exhaustedAttempts++
        throw Object.assign(new Error('still locked'), { code: 'EPERM' })
      }),
    { code: 'EPERM' },
  )
  assert.equal(exhaustedAttempts, 2)
})

test('bindLegacySecrets binds 2.9.44 secrets with 0o600, zero plaintext echo in SQLite/stdout, working auth & inbound HMAC', async () => {
  const root = await mkdtemp(join(tmpdir(), 'tycho-p6c-secrets-'))
  try {
    const legacyDir = join(root, 'legacy')
    const nativeDir = join(root, 'native')
    const scenario = createFullDomainScenario(legacyDir)

    // Prepare synthetic 2.9.44 secrets (distinct high-entropy tokens to assert zero leak anywhere)
    const plainPass = 'OwnerPassphrase-2026-Cutover!'
    const passSalt = randomBytes(16).toString('hex')
    const passHash = scryptSync(plainPass, passSalt, 32).toString('hex')
    const wecomBotId = 'aibTestBotCutover01'
    const wecomSecret = `WECOM_SECRET_${randomBytes(18).toString('hex')}`
    const wxToken = `WX_ILINK_TOKEN_${randomBytes(18).toString('hex')}`
    const apiSecret = `sk-test-legacy-api-${randomBytes(18).toString('hex')}`
    const oauthSecret = `codex-oauth-v1:${'A'.repeat(5200)}_${randomBytes(12).toString('hex')}`
    const activeInboundSecret = `whsec_${randomBytes(32).toString('base64')}`
    const retiringInboundSecret = `whsec_${randomBytes(32).toString('base64')}`
    const githubPat = `ghp_TestLegacyPat${randomBytes(16).toString('hex')}`

    // Populate legacy DB rows for tunables.wecom.botId, 2 accounts, and 1 standard-webhooks source w/ active + retiring keys
    const legacyDb = new DatabaseSync(scenario.dbPath)
    const apiRef = '18a53174-b294-42ba-8f8a-937fa7f376cf'
    const oauthRef = 'oauth-bf73dd37-e086-49fe-a4d7-9570d67d10bf'
    const sourceId = '01M847Z4GB2NEF6Z6E829T6PCA'
    const activeKeyId = '01M847ZAMPJAAH25FM9K45H6G7'
    const retiringKeyId = '01M847ZAMPJAAH25FM9K45H6G6'
    const futureRetire = new Date(Date.now() + 3600_000).toISOString()
    try {
      const tunRow = legacyDb.prepare("SELECT value_json FROM setting WHERE key='tunables'").get() as { value_json?: string } | undefined
      const tunObj = tunRow?.value_json ? JSON.parse(tunRow.value_json) : {}
      tunObj['wecom.botId'] = wecomBotId
      legacyDb.prepare("INSERT OR REPLACE INTO setting (id, created_at, key, value_json) VALUES ('set-tunables', '2026-12-26T00:00:00.000Z', 'tunables', ?)").run(JSON.stringify(tunObj))

      const accRows = legacyDb.prepare('SELECT id FROM account ORDER BY rowid').all() as Array<{ id: string }>
      assert.ok(accRows.length >= 1, 'fixture must contain at least one account')
      legacyDb.prepare('UPDATE account SET credential_ref = ? WHERE id = ?').run(apiRef, accRows[0]!.id)
      legacyDb.prepare(
        `INSERT INTO account (id, name, executor, provider_json, tiers_json, credential_ref, created_at, updated_at)
         VALUES (?, ?, ?, NULL, '{}', ?, ?, ?)`,
      ).run('acc-oauth-cutover', 'Codex OAuth', 'codex', oauthRef, '2026-12-25T00:00:00.000Z', '2026-12-25T00:00:00.000Z')

      const proj = legacyDb.prepare('SELECT id FROM project LIMIT 1').get() as { id: string }
      legacyDb.prepare(
        `INSERT INTO inbound_source (id, name, kind, enabled, projects_json, push_final, result_reply, broadcast_groups, broadcast_group_ids_json, created_by, created_at, updated_at)
         VALUES (?, ?, 'standard-webhooks', 1, ?, 1, 0, 0, '[]', 'owner', '2026-12-25T00:00:00.000Z', '2026-12-25T00:00:00.000Z')`,
      ).run(sourceId, 'Cutover Webhook', JSON.stringify([proj.id]))
      legacyDb.prepare(
        `INSERT INTO inbound_key (id, source_id, created_at, created_by, retires_at) VALUES (?, ?, '2026-12-24T00:00:00.000Z', 'owner', ?)`,
      ).run(retiringKeyId, sourceId, futureRetire)
      legacyDb.prepare(
        `INSERT INTO inbound_key (id, source_id, created_at, created_by, retires_at) VALUES (?, ?, '2026-12-25T00:00:00.000Z', 'owner', NULL)`,
      ).run(activeKeyId, sourceId)
    } finally {
      legacyDb.close()
    }

    // Write legacy 2.9.44 secrets files
    mkdirSync(join(legacyDir, 'secrets', 'accounts'), { recursive: true })
    mkdirSync(join(legacyDir, 'secrets', 'triggers'), { recursive: true })
    writeFileSync(join(legacyDir, 'secrets', 'passphrase'), `scrypt-v1:${passSalt}:${passHash}\n`, 'utf8')
    writeFileSync(join(legacyDir, 'secrets', 'wecom'), `${wecomSecret}\n`, 'utf8')
    writeFileSync(
      join(legacyDir, 'secrets', 'weixin.json'),
      JSON.stringify({
        version: 1,
        auth: { token: wxToken, botId: 'wx-bot-1', userId: 'wx-user-1', baseUrl: 'https://ilinkai.weixin.qq.com' },
        cursor: 'cur-42',
        context: 'ctx-99',
        pending: [{ stale: true }],
        sends: {},
        seen: [],
        controls: {},
        rejected: [],
      }),
      'utf8',
    )
    writeFileSync(join(legacyDir, 'secrets', 'accounts', apiRef), `${apiSecret}\n`, 'utf8')
    writeFileSync(join(legacyDir, 'secrets', 'accounts', oauthRef), `${oauthSecret}\n`, 'utf8')
    writeFileSync(join(legacyDir, 'secrets', 'triggers', activeKeyId), `${activeInboundSecret}\n`, 'utf8')
    writeFileSync(join(legacyDir, 'secrets', 'triggers', retiringKeyId), `${retiringInboundSecret}\n`, 'utf8')
    writeFileSync(join(legacyDir, 'secrets', 'github'), `${githubPat}\n`, 'utf8')

    // 1. Run import44 (migrates structure without secrets)
    await import44(scenario.dbPath, nativeDir)

    // 2. Run CLI `node main.ts bind-legacy-secrets <legacyDir> <nativeDir>`
    const stdout = execFileSync(process.execPath, [join(REPO_ROOT, 'main.ts'), 'bind-legacy-secrets', legacyDir, nativeDir], {
      cwd: REPO_ROOT,
      encoding: 'utf8',
      windowsHide: true,
    })
    const parsed = JSON.parse(stdout)
    assert.equal(parsed.ok, true)
    assert.equal(parsed.bound.wecom, true)
    assert.equal(parsed.bound.weixin, true)
    assert.equal(parsed.bound.passphrase, true)
    assert.equal(parsed.bound.accounts, 2)
    assert.equal(parsed.bound.inboundSources, 1)
    assert.equal(parsed.bound.github, true)

    // 3. Hard security invariant: ZERO plaintext secret bytes in stdout OR native host.db (+ WAL)
    const secrets = [plainPass, wecomSecret, wxToken, apiSecret, oauthSecret, activeInboundSecret, retiringInboundSecret, githubPat]
    const dbBytes = readFileSync(join(nativeDir, 'host.db'))
    const walPath = join(nativeDir, 'host.db-wal')
    const walBytes = existsSync(walPath) ? readFileSync(walPath) : Buffer.alloc(0)
    for (const s of secrets) {
      assert.equal(stdout.includes(s), false, 'secret leaked in CLI stdout')
      assert.equal(dbBytes.includes(Buffer.from(s, 'utf8')), false, 'secret leaked in host.db')
      assert.equal(walBytes.includes(Buffer.from(s, 'utf8')), false, 'secret leaked in host.db-wal')
    }

    // 4. Verify 0o600 permissions on Unix & working AuthManager passphrase verification
    const passFile = join(nativeDir, 'secrets', 'passphrase')
    assert.equal(existsSync(passFile), true)
    if (process.platform !== 'win32') assert.equal(statSync(passFile).mode & 0o777, 0o600)
    const auth = new AuthManager(randomBytes(24).toString('hex'), {}, { dataDir: nativeDir })
    assert.equal(auth.hasPassphrase(), true)
    assert.equal(await auth.verifyPassphrase(plainPass), true)
    assert.equal(await auth.verifyPassphrase('wrong-passphrase'), false)

    // 5. Verify WeCom, Weixin, Accounts & Inbound bindings
    const store = new Store(join(nativeDir, 'host.db'))
    try {
      const bot = store.getImChannel<BotConfig>('bot')
      assert.equal(bot?.id, wecomBotId)
      assert.equal(safeReadSecret(bot?.file)?.trim(), wecomSecret)
      const wecomBindings = store.listImBindings<Binding>().filter((b) => !b.channel || b.channel === 'wecom')
      assert.ok(wecomBindings.every((b) => b.bot === wecomBotId))
      for (const b of wecomBindings) {
        assert.ok(store.getMeta('im_group_context', hash(wecomBotId, b.chat)) !== undefined || b.chat === '')
      }

      const wxFile = store.getImChannel<string>('weixin')
      assert.ok(wxFile && existsSync(wxFile))
      const wxData = JSON.parse(readFileSync(wxFile, 'utf8'))
      assert.equal(wxData.bot, 'wx-bot-1')
      assert.equal(wxData.actor, 'wx-user-1')
      assert.equal(wxData.token, wxToken)
      assert.equal(wxData.cursor, 'cur-42')
      assert.deepEqual(wxData.pending, [])

      assert.equal(await readAccountSecret(nativeDir, apiRef), apiSecret)
      assert.equal(await readAccountSecret(nativeDir, oauthRef), oauthSecret)
      const accRows = store.stmt("SELECT data_json FROM accounts WHERE kind = 'imported'").all() as Array<{ data_json: string }>
      const boundAccs = accRows.map((r) => JSON.parse(r.data_json)).filter((a) => a.hasSecret === true && a.needsCredential === false)
      assert.equal(boundAccs.length, 2)
      assert.equal(readFileSync(join(nativeDir, 'secrets', 'github'), 'utf8').trim(), githubPat)
    } finally {
      store.close()
    }

    // 6. E2E Standard-Webhooks HMAC verification against live Host using BOTH active & retiring bound keys
    const host = createHost({ data: nativeDir, secret: randomBytes(24).toString('hex'), nodes: {}, host: '127.0.0.1', port: 0 })
    const baseUrl = await host.listen()
    try {
      const sign = (secret: string, eventId: string, ts: string, body: string) =>
        `v1,${createHmac('sha256', Buffer.from(secret.slice(6), 'base64')).update(`${eventId}.${ts}.${body}`).digest('base64')}`
      const ts = String(Math.floor(Date.now() / 1000))
      const payload = JSON.stringify({ alert: 'cutover-ping' })

      const okActive = await fetch(`${baseUrl}/inbound/${sourceId}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'webhook-id': 'evt-active-1', 'webhook-timestamp': ts, 'webhook-signature': sign(activeInboundSecret, 'evt-active-1', ts, payload) },
        body: payload,
      })
      assert.equal(okActive.status, 200)

      const okRetiring = await fetch(`${baseUrl}/inbound/${sourceId}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'webhook-id': 'evt-retiring-1', 'webhook-timestamp': ts, 'webhook-signature': sign(retiringInboundSecret, 'evt-retiring-1', ts, payload) },
        body: payload,
      })
      assert.equal(okRetiring.status, 200)

      const badSig = await fetch(`${baseUrl}/inbound/${sourceId}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'webhook-id': 'evt-bad-1', 'webhook-timestamp': ts, 'webhook-signature': 'v1,invalid' },
        body: payload,
      })
      assert.equal(badSig.status, 401)
    } finally {
      await host.close()
    }
  } finally {
    await rm(root, { recursive: true, force: true, maxRetries: 5 }).catch(() => {})
  }
})
