import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { chmod, lstat, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { userInfo } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { promisify } from 'node:util'
import { ensure, uid } from '../contracts/errors.ts'
import { renameWithRetry } from '../migration/delta.ts'
import { hash, safeUnlink, type Binding, type BotConfig, type GroupContextEntry } from '../modules/im/core.ts'
import { service as WECOM_SERVICE_URL } from '../modules/im/wecom.ts'
import { Store } from '../store/store.ts'
import { inside } from '../util/path.ts'

const execFileAsync = promisify(execFile)
const SAFE_REF = /^[A-Za-z0-9_-]{8,96}$/
const LEGACY_SCRYPT_RE = /^scrypt-v1:([0-9a-f]{32}):([0-9a-f]{64})$/
const WEIXIN_HOST_RE = /^(?:https:\/\/)?(?:[a-z0-9-]+\.)+weixin\.qq\.com\/?$/i

export type BindLegacySecretsResult = {
  ok: true
  legacyDataDir: string
  nativeDataDir: string
  bound: { wecom: boolean; weixin: boolean; passphrase: boolean; accounts: number; inboundSources: number; github: boolean }
  skipped: string[]
}

async function restrictWindowsAcl(filePath: string): Promise<void> {
  if (process.platform !== 'win32') return
  const user = userInfo().username
  if (!user) return
  try {
    await execFileAsync('icacls', [filePath, '/inheritance:r', '/grant:r', `${user}:(R,W)`], { windowsHide: true, timeout: 5_000 })
  } catch { /* best-effort in constrained Windows environments */ }
}

async function writeOwnerSecret(target: string, body: string): Promise<void> {
  await mkdir(dirname(target), { recursive: true, mode: 0o700 })
  const temp = `${target}.tmp-${uid()}`
  try {
    await writeFile(temp, body, { encoding: 'utf8', mode: 0o600, flag: 'wx' })
    await chmod(temp, 0o600).catch(() => {})
    await restrictWindowsAcl(temp)
    await renameWithRetry(temp, target)
    await chmod(target, 0o600).catch(() => {})
    await restrictWindowsAcl(target)
  } finally {
    await rm(temp, { force: true }).catch(() => {})
  }
}

async function readLegacyRegularFile(root: string, filePath: string): Promise<string | null> {
  const full = resolve(filePath)
  if (!inside(root, full) || !existsSync(full)) return null
  const info = await lstat(full)
  if (!info.isFile() || info.isSymbolicLink()) return null
  return await readFile(full, 'utf8')
}

function normalizeWeixinBase(raw: unknown): string {
  const input = typeof raw === 'string' && raw.trim() ? raw.trim() : 'https://ilinkai.weixin.qq.com'
  ensure(WEIXIN_HOST_RE.test(input), '微信接口域名不受支持', 400)
  return new URL(input.includes('://') ? input : `https://${input}`).origin
}

function readLegacyLedgerRefs(legacyRoot: string): {
  accountRefs: Map<string, string>
  inboundKeys: Map<string, Array<{ id: string; createdAt: string; retiresAt: string | null }>>
  wecomBotId?: string
} {
  const accountRefs = new Map<string, string>()
  const inboundKeys = new Map<string, Array<{ id: string; createdAt: string; retiresAt: string | null }>>()
  let wecomBotId: string | undefined
  const dbPath = join(legacyRoot, 'ledger.db')
  if (!existsSync(dbPath)) return { accountRefs, inboundKeys, wecomBotId }
  const db = new DatabaseSync(dbPath, { readOnly: true })
  try {
    db.exec('PRAGMA query_only=ON; PRAGMA busy_timeout=5000;')
    const tables = new Set((db.prepare("SELECT name FROM sqlite_schema WHERE type='table'").all() as Array<{ name: string }>).map((r) => r.name))
    if (tables.has('account')) {
      for (const r of db.prepare('SELECT id, credential_ref FROM account WHERE credential_ref IS NOT NULL').all() as Array<{ id: string; credential_ref: string }>) {
        const ref = String(r.credential_ref ?? '').trim()
        if (ref) accountRefs.set(String(r.id), ref)
      }
    }
    if (tables.has('inbound_key')) {
      for (const r of db.prepare('SELECT id, source_id, created_at, retires_at FROM inbound_key ORDER BY created_at, id').all() as Array<Record<string, any>>) {
        const sid = String(r.source_id), list = inboundKeys.get(sid) ?? (inboundKeys.set(sid, []), inboundKeys.get(sid)!)
        list.push({ id: String(r.id), createdAt: String(r.created_at ?? ''), retiresAt: r.retires_at ? String(r.retires_at) : null })
      }
    }
    if (tables.has('setting')) {
      const row = db.prepare("SELECT value_json FROM setting WHERE key='tunables' ORDER BY rowid DESC LIMIT 1").get() as { value_json?: string } | undefined
      if (row?.value_json) {
        try {
          const parsed = JSON.parse(row.value_json) as Record<string, unknown>
          if (typeof parsed?.['wecom.botId'] === 'string' && parsed['wecom.botId'].trim()) wecomBotId = parsed['wecom.botId'].trim()
        } catch { /* ignore malformed tunables */ }
      }
    }
  } finally { db.close() }
  return { accountRefs, inboundKeys, wecomBotId }
}

function parsePassphrasePayload(raw: string, now: number): Record<string, unknown> | null {
  const trimmed = raw.trim()
  const m = LEGACY_SCRYPT_RE.exec(trimmed)
  if (m) {
    return {
      algo: 'scrypt', N: 16384, r: 8, p: 1,
      salt: Buffer.from(m[1]!, 'utf8').toString('hex'),
      hash: m[2]!, updatedAt: now,
    }
  }
  try {
    const parsed = JSON.parse(trimmed) as Record<string, unknown>
    if (parsed?.algo === 'scrypt' && typeof parsed.salt === 'string' && typeof parsed.hash === 'string') {
      return {
        algo: 'scrypt', N: Number(parsed.N) || 16384, r: Number(parsed.r) || 8, p: Number(parsed.p) || 1,
        salt: parsed.salt, hash: parsed.hash, updatedAt: Number(parsed.updatedAt) || now,
      }
    }
  } catch { /* unrecognized */ }
  return null
}

/** Local-only zero-echo cutover secret binder: copies 2.9.44 secrets into Tycho 3.0 0o600 files without writing any secret bytes to SQLite or output. */
export async function bindLegacySecrets(legacyDataDir: string, nativeDataDir: string, opts: { now?: number } = {}): Promise<BindLegacySecretsResult> {
  const legacyRoot = resolve(legacyDataDir), nativeRoot = resolve(nativeDataDir), now = opts.now ?? Date.now()
  ensure(existsSync(legacyRoot) && (await lstat(legacyRoot)).isDirectory(), '旧版数据目录不存在', 404)
  ensure(existsSync(join(nativeRoot, 'host.db')), '新版数据目录缺少 host.db，请先执行 import44', 404)
  ensure(legacyRoot !== nativeRoot && !inside(legacyRoot, nativeRoot) && !inside(nativeRoot, legacyRoot), '新旧数据目录不能重叠', 400)

  const legacySecrets = join(legacyRoot, 'secrets'), nativeImSecrets = join(nativeRoot, 'im-secrets')
  const bound = { wecom: false, weixin: false, passphrase: false, accounts: 0, inboundSources: 0, github: false }
  const skipped: string[] = []
  const legacyRefs = readLegacyLedgerRefs(legacyRoot)
  const store = new Store(join(nativeRoot, 'host.db'))

  try {
    // 1. Passphrase (`secrets/passphrase`) -> `native/secrets/passphrase` (0o600 JSON compatible with AuthManager.verifyPassphrase)
    const rawPass = await readLegacyRegularFile(legacyRoot, join(legacySecrets, 'passphrase'))
    if (!rawPass || !rawPass.trim()) skipped.push('passphrase:missing')
    else {
      const payload = parsePassphrasePayload(rawPass, now)
      if (!payload) skipped.push('passphrase:invalid-format')
      else {
        await writeOwnerSecret(join(nativeRoot, 'secrets', 'passphrase'), JSON.stringify(payload) + '\n')
        bound.passphrase = true
      }
    }

    // 2. WeCom (`secrets/wecom`) -> `native/im-secrets/wecom-<uid>` + `im_channels['bot']` + re-key legacy bindings/group-context
    const rawWecom = await readLegacyRegularFile(legacyRoot, join(legacySecrets, 'wecom'))
    const wecomSecret = rawWecom?.trim() ?? ''
    if (!wecomSecret) skipped.push('wecom:missing')
    else {
      const wecomMeta = store.getMeta<Record<string, unknown>>('settings', 'wecom')
      const tunables = store.getMeta<Record<string, unknown>>('settings', 'tunables')
      const botId = [wecomMeta?.botId, tunables?.['wecom.botId'], legacyRefs.wecomBotId].find((v): v is string => typeof v === 'string' && v.trim().length > 0)?.trim()
      if (!botId) skipped.push('wecom:missing-bot-id')
      else {
        const file = join(nativeImSecrets, `wecom-${uid()}`), prev = store.getImChannel<BotConfig>('bot')
        await writeOwnerSecret(file, wecomSecret)
        try {
          store.write(() => {
            store.putImChannel<BotConfig>('bot', { id: botId, url: WECOM_SERVICE_URL, file })
            for (const b of store.listImBindings<Binding>()) {
              if (b.bot === 'legacy-wecom' && (!b.channel || b.channel === 'wecom')) {
                store.putImBinding<Binding>({ ...b, bot: botId })
                const oldCtxKey = hash('legacy-wecom', b.chat)
                const oldCtx = store.getMeta<GroupContextEntry[]>('im_group_context', oldCtxKey)
                if (oldCtx) {
                  store.putMeta('im_group_context', hash(botId, b.chat), oldCtx, b.chat)
                  store.removeMeta('im_group_context', oldCtxKey)
                }
              }
            }
          })
          if (prev?.file && prev.file !== file && inside(nativeImSecrets, prev.file)) safeUnlink(prev.file)
          bound.wecom = true
        } catch (err) { safeUnlink(file); throw err }
      }
    }

    // 3. Weixin / iLink (`secrets/weixin.json`) -> `native/im-secrets/weixin-<uid>` + `im_channels['weixin']`
    const rawWx = await readLegacyRegularFile(legacyRoot, join(legacySecrets, 'weixin.json'))
    if (!rawWx || !rawWx.trim()) skipped.push('weixin:missing')
    else {
      let wxProfile: Record<string, unknown> | null = null
      try {
        const parsed = JSON.parse(rawWx) as Record<string, any>
        const auth = parsed?.auth && typeof parsed.auth === 'object' ? parsed.auth : parsed
        const bot = String(auth?.botId ?? auth?.bot ?? '').trim()
        const actor = String(auth?.userId ?? auth?.actor ?? '').trim()
        const token = String(auth?.token ?? '').trim()
        if (bot && actor && token) {
          const base = normalizeWeixinBase(auth?.baseUrl ?? auth?.base)
          const context = typeof parsed?.context === 'string' && parsed.context.trim() ? parsed.context.trim() : undefined
          const cursor = typeof parsed?.cursor === 'string' ? parsed.cursor : ''
          wxProfile = { bot, actor, token, base, ...(context ? { context } : {}), cursor, pending: [], ...(parsed?.expired ? { expired: true } : {}) }
        }
      } catch { /* invalid JSON */ }
      if (!wxProfile) skipped.push('weixin:invalid-format')
      else {
        const file = join(nativeImSecrets, `weixin-${uid()}`), prev = store.getImChannel<string>('weixin')
        const wxId = `wx-${hash(String(wxProfile.bot), String(wxProfile.actor))}`
        await writeOwnerSecret(file, JSON.stringify(wxProfile))
        try {
          store.write(() => {
            store.putImChannel('weixin', file)
            for (const b of store.listImBindings<Binding>()) {
              if (b.bot === 'legacy-weixin' && b.channel === 'weixin') store.putImBinding<Binding>({ ...b, bot: wxId })
            }
          })
          if (prev && prev !== file && inside(nativeImSecrets, prev)) safeUnlink(prev)
          bound.weixin = true
        } catch (err) { safeUnlink(file); throw err }
      }
    }

    // 4. Accounts (`secrets/accounts/<credential_ref>`) -> `native/secrets/accounts/<ref>` + `accounts` row pointer (ZERO secret bytes in SQLite)
    const accountRows = store.stmt("SELECT id, data_json FROM accounts WHERE kind IN ('imported', 'ledger-account', 'managed') ORDER BY rowid").all() as Array<{ id: string; data_json: string }>
    for (const row of accountRows) {
      const acc = JSON.parse(row.data_json) as Record<string, unknown>
      const ref = legacyRefs.accountRefs.get(row.id) ?? (typeof acc.secretRef === 'string' ? acc.secretRef : undefined)
      if (!ref) continue
      if (!SAFE_REF.test(ref)) { skipped.push(`account:${row.id}:invalid-ref`); continue }
      const rawCred = await readLegacyRegularFile(legacyRoot, join(legacySecrets, 'accounts', ref))
      const secret = rawCred?.trim() ?? ''
      if (!secret || secret.length > 65_536) { skipped.push(`account:${row.id}:missing`); continue }
      await writeOwnerSecret(join(nativeRoot, 'secrets', 'accounts', ref), secret)
      store.write(() => {
        const updated = { ...acc, secretRef: ref, hasSecret: true, needsCredential: false }
        store.stmt('UPDATE accounts SET data_json = ? WHERE id = ?').run(JSON.stringify(updated), row.id)
      })
      bound.accounts++
    }

    // 5. Inbound Webhook Sources (`secrets/triggers/<keyId>`) -> `native/im-secrets/inbound-<uid>` + `im_sources.file` + `im-source-meta`
    type StoredImSource = { id: string; project: string; topic: string; binding?: string; name: string; kind: string; mode: string; file: string; repo?: string; instruction?: string; reply?: boolean }
    for (const src of store.listImSources<StoredImSource>()) {
      const sourceId = String(src.id)
      const metaKeys = store.getMeta<Array<{ id: string; createdAt?: string; retiresAt?: string | null }>>('legacy-inbound-keys', sourceId)
      const keys = (Array.isArray(metaKeys) && metaKeys.length ? metaKeys : (legacyRefs.inboundKeys.get(sourceId) ?? []))
        .slice().sort((a, b) => String(a.createdAt ?? '').localeCompare(String(b.createdAt ?? '')) || String(a.id).localeCompare(String(b.id)))
      const activeKey = [...keys].reverse().find((k) => !k.retiresAt)
      if (!activeKey) { skipped.push(`inbound:${sourceId}:no-active-key`); continue }
      if (!SAFE_REF.test(activeKey.id)) { skipped.push(`inbound:${sourceId}:invalid-key-id`); continue }
      const rawActive = await readLegacyRegularFile(legacyRoot, join(legacySecrets, 'triggers', activeKey.id))
      const activeSecret = rawActive?.trim() ?? ''
      if (!activeSecret) { skipped.push(`inbound:${sourceId}:missing-key`); continue }

      const activeFile = join(nativeImSecrets, `inbound-${uid()}`)
      await writeOwnerSecret(activeFile, activeSecret)

      let retiringFile: string | undefined, retiringAt: number | undefined
      const retiringKey = [...keys].reverse().find((k) => k.retiresAt && Date.parse(k.retiresAt) > now && SAFE_REF.test(k.id))
      if (retiringKey) {
        const rawRet = await readLegacyRegularFile(legacyRoot, join(legacySecrets, 'triggers', retiringKey.id))
        if (rawRet?.trim()) {
          retiringFile = join(nativeImSecrets, `inbound-${uid()}`)
          await writeOwnerSecret(retiringFile, rawRet.trim())
          retiringAt = Date.parse(retiringKey.retiresAt!)
        }
      }

      const prevMeta = store.getMeta<Record<string, unknown>>('im-source-meta', sourceId) ?? {}
      const staleFiles = [
        ...(typeof src.file === 'string' && src.file && src.file !== activeFile && inside(nativeImSecrets, src.file) ? [src.file] : []),
        ...(typeof (prevMeta.retiring as any)?.file === 'string' && inside(nativeImSecrets, (prevMeta.retiring as any).file) ? [String((prevMeta.retiring as any).file)] : []),
      ]
      try {
        store.write(() => {
          store.putImSource({ ...src, file: activeFile })
          const nextMeta: Record<string, unknown> = {
            ...prevMeta,
            enabled: prevMeta.legacyEnabled === undefined ? true : Boolean(prevMeta.legacyEnabled),
            needsSecret: false,
            ...(retiringFile && retiringAt ? { retiring: { file: retiringFile, retiresAt: retiringAt } } : {}),
          }
          if (!retiringFile) delete nextMeta.retiring
          store.putMeta('im-source-meta', sourceId, nextMeta, String(src.project ?? ''))
        })
        for (const f of staleFiles) safeUnlink(f)
        bound.inboundSources++
      } catch (err) {
        safeUnlink(activeFile); safeUnlink(retiringFile)
        throw err
      }
    }

    // 6. GitHub (`secrets/github`) -> `native/secrets/github` (0o600) + non-secret status
    const rawGh = await readLegacyRegularFile(legacyRoot, join(legacySecrets, 'github'))
    if (!rawGh || !rawGh.trim()) skipped.push('github:missing')
    else {
      await writeOwnerSecret(join(nativeRoot, 'secrets', 'github'), rawGh.trim() + '\n')
      store.write(() => store.putMeta('settings', 'github-secret', { configured: true, boundAt: now }))
      bound.github = true
    }

    store.checkpoint()
    return { ok: true, legacyDataDir: legacyRoot, nativeDataDir: nativeRoot, bound, skipped }
  } finally {
    store.close()
  }
}
