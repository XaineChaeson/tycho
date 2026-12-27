import { scrubLegacyPayload } from '../../modules/action-cards.ts'
import { hash, MAX_GROUP_CONTEXT, type Binding, type GroupContextEntry, type ImChannel } from '../../modules/im/core.ts'
import type { Grant as SkillGrant, Skill, Source as SkillSource } from '../../modules/skills/index.ts'
import type { Row, V73Context } from '../legacy.ts'

const EIGHT_CHAR_CODE_RE = /(?:^|[:/_\s-])([0-9A-Za-z]{8})$/
const TERMINAL_PUSH_STATES = new Set(['sent', 'delivered', 'closed', 'done', 'dismissed', 'cancelled', 'expired', 'skipped'])

function extractAlarmCode(pushRow: Row, payload: Row): string {
  const fromPayload = typeof payload.code === 'string' ? payload.code.trim() : ''
  if (/^[0-9A-Za-z]{6,16}$/.test(fromPayload)) return fromPayload
  return EIGHT_CHAR_CODE_RE.exec(String(pushRow.key ?? '').trim())?.[1]
    ?? (String(pushRow.id).replace(/[^0-9A-Za-z]/g, '').slice(0, 8).toUpperCase() || 'LEGACY00')
}

const mapInboundKind = (raw: unknown): 'tycho-v1' | 'standard-webhooks' | 'github' =>
  raw === 'standard-webhooks' || raw === 'github' || raw === 'tycho-v1' ? raw : 'tycho-v1'

function mapInboundMode(handler: Row | null, pushFinal: boolean): 'notify' | 'record' | 'session' | 'external' {
  const m = typeof handler?.mode === 'string' ? handler.mode : ''
  if (m === 'chat' || m === 'session') return 'session'
  if (m === 'external') return 'external'
  return m === 'notify' || pushFinal ? 'notify' : 'record'
}

export function migrateSkillsAndIm(ctx: V73Context) {
  const { store } = ctx
  let skillSources = 0, skillGrants = 0, imBindings = 0, imContextGroups = 0, frontDesks = 0
  let pushes = 0, noticeCollisions = 0, outboxFlagged = 0, inboundSources = 0, inboundKeys = 0, inboundFires = 0, scheduleFires = 0, triggerCursors = 0

  // 1. `skill_source` -> `skill_sources` (NEVER fetch remote during migration)
  const sourceCommits = new Map<string, string>()
  for (const row of ctx.sql('SELECT * FROM skill_source ORDER BY rowid')) {
    const id = String(row.id), commit = String(row.published_commit ?? '')
    sourceCommits.set(id, commit)
    const syncedSlugs = ctx.parseJson<string[]>(row.synced_slugs_json, [])
    const skills: Skill[] = syncedSlugs.map((slug) => ({ slug: String(slug), name: String(slug), description: '', bytes: 0, files: 0, revision: commit || 'legacy' }))
    const src: SkillSource = {
      id, name: String(row.name), remote: String(row.remote_url), branch: String(row.branch || 'main'),
      subpath: String(row.subpath || ''), commit, updated: ctx.parseTs(row.last_synced_at || row.updated_at || row.created_at), skills,
    }
    store.putSkillSource(src)
    store.putMeta('legacy-skill-source', id, {
      id, includeSlugs: ctx.parseJson<string[]>(row.include_slugs_json, []), skippedSlugs: ctx.parseJson<string[]>(row.skipped_slugs_json, []),
      autoSyncIntervalMs: Number(row.auto_sync_interval_ms ?? 900_000), enabled: Boolean(row.enabled),
      lastCheckedAt: row.last_checked_at ? String(row.last_checked_at) : null,
      lastSyncedAt: row.last_synced_at ? String(row.last_synced_at) : null,
      syncError: row.sync_error ? String(row.sync_error) : null, quarantined: true,
    }, id)
    ctx.recordGap('skillSourceRequired', id)
    skillSources++
  }

  // 2. `setting['skill_registry']` -> `skill_grants` + quarantine preservation (UID-resolved)
  const permanentMachines = store.listMachines()
  const permanentUids = new Set(permanentMachines.map((m) => m.id))
  const pairedPermanentUids = permanentMachines.filter((m) => Boolean(m.user || store.getMeta('pairedNodeUser', m.id))).map((m) => m.id)
  const defaultPairedUids = pairedPermanentUids.length ? pairedPermanentUids : permanentMachines.map((m) => m.id)

  const registry = ctx.settingObject('skill_registry') ?? ctx.settingObject('skill_registry_v1')
  if (registry) {
    for (const [slug, rawEntry] of Object.entries(registry)) {
      if (!rawEntry || typeof rawEntry !== 'object') continue
      const entry = rawEntry as Row
      const rawMachines = Array.isArray(entry.machine_ids) ? entry.machine_ids : Array.isArray(entry.machines) ? entry.machines : []
      let machines = [...new Set(rawMachines.map((id: unknown) => ctx.resolveMachineUid(String(id)) ?? String(id)).filter(Boolean))]
      const sourceId = typeof entry.source_key === 'string' && entry.source_key ? entry.source_key : 'legacy-local'
      const quarantined = Boolean(entry.quarantined) || entry.enabled === false
      const revision = typeof entry.revision === 'string' && entry.revision ? entry.revision : sourceCommits.get(sourceId) || 'legacy'
      if (!quarantined && !machines.length) {
        const resolved = new Set<string>()
        if (Array.isArray(entry.project_ids) && entry.project_ids.length > 0) {
          for (const rawPid of entry.project_ids) {
            const proj = store.getProject(String(rawPid))
            if (!proj) continue
            const rootPid = proj.parent ?? proj.id
            const rootProj = rootPid === proj.id ? proj : store.getProject(rootPid)
            const pnm = store.getMeta<Row>('projectNativeMachines', rootPid)
            if (pnm?.inherited) {
              for (const u of defaultPairedUids) resolved.add(u)
            } else if (pnm && Array.isArray(pnm.machines)) {
              for (const m of pnm.machines as Row[]) {
                const u = typeof m?.machine_uid === 'string' ? m.machine_uid : ''
                if (u && permanentUids.has(u)) resolved.add(u)
              }
            } else {
              const explicit = (rootProj?.machines ?? []).filter((u) => permanentUids.has(u))
              for (const u of explicit.length ? explicit : defaultPairedUids) resolved.add(u)
            }
          }
        } else if (entry.machine_ids == null && entry.machines == null && entry.project_ids == null) {
          for (const u of defaultPairedUids) resolved.add(u)
        }
        machines = [...resolved]
      }
      store.putMeta('legacy-skill-registry', slug, {
        slug, source: sourceId, enabled: entry.enabled !== false, quarantined,
        loading: typeof entry.loading === 'string' ? entry.loading : 'on_demand',
        projectIds: Array.isArray(entry.project_ids) ? entry.project_ids : null, machines, revision,
      }, sourceId)
      if (!quarantined && machines.length) {
        store.putSkillGrant<SkillGrant>(JSON.stringify([sourceId, slug]), { source: sourceId, slug, revision, machines })
        skillGrants++
      }
    }
  }

  // 3. `im_group_binding` -> `im_bindings` + `meta_kv('im-group-policy')`
  const bindingByProject = new Map<string, string>()
  for (const row of ctx.sql('SELECT * FROM im_group_binding ORDER BY rowid')) {
    const id = String(row.id), channel: ImChannel = row.channel === 'weixin' ? 'weixin' : 'wecom', projectId = String(row.project_id)
    const allowedSenders = ctx.parseJson<string[]>(row.allowed_senders_json, [])
    store.putImBinding<Binding>({ id, topic: ctx.topicForProject(projectId), project: projectId, bot: `legacy-${channel}`, chat: String(row.chat_id), actor: allowedSenders[0] ?? '', group: true, channel })
    if (!bindingByProject.has(projectId)) bindingByProject.set(projectId, id)
    store.putMeta('im-group-policy', id, {
      id, channel, chatId: String(row.chat_id), chatName: String(row.chat_name ?? ''), projectId,
      enabled: Boolean(row.enabled), triggerMode: String(row.trigger_mode ?? 'mention_only'),
      allowAllSenders: Boolean(row.allow_all_senders), allowedSenders,
      ruleKeywords: ctx.parseJson<string[]>(row.rule_keywords_json, []),
      cooldownSeconds: Number(row.cooldown_seconds ?? 60), inlineContextCount: Number(row.inline_context_count ?? 6),
      acceptMedia: Boolean(row.accept_media), notifyEvents: Boolean(row.notify_events),
      lastTriggeredAt: row.last_triggered_at ? String(row.last_triggered_at) : null,
    }, projectId)
    imBindings++
  }

  // 4. `im_group_context` -> bounded 200-entry ring buffer per group
  const ctxBuckets = new Map<string, { channel: ImChannel; chatId: string; entries: GroupContextEntry[] }>()
  for (const row of ctx.sql('SELECT * FROM im_group_context ORDER BY created_at, id')) {
    const channel: ImChannel = row.channel === 'weixin' ? 'weixin' : 'wecom', chatId = String(row.chat_id), key = `${channel}:${chatId}`
    const bucket = ctxBuckets.get(key) ?? (ctxBuckets.set(key, { channel, chatId, entries: [] }), ctxBuckets.get(key)!)
    bucket.entries.push({ msgid: String(row.external_id || row.id), actor: String(row.actor_name || row.actor), at: ctx.parseTs(row.created_at), text: String(row.text ?? '').slice(0, 1000) })
  }
  for (const { channel, chatId, entries } of ctxBuckets.values()) {
    store.putMeta('im_group_context', hash(`legacy-${channel}`, chatId), entries.slice(-MAX_GROUP_CONTEXT), chatId)
    imContextGroups++
  }

  // 5. `front_desk` -> `im_desks` + `meta_kv('legacy-front-desk')`
  for (const row of ctx.sql('SELECT * FROM front_desk ORDER BY rowid')) {
    const bot = String(row.bot), chat = String(row.chat), sender = String(row.sender), projectId = row.project_id ? String(row.project_id) : undefined
    store.putImDesk(hash(bot, chat, sender), { ...(projectId ? { current: projectId } : {}), fixed: true })
    store.putMeta('legacy-front-desk', String(row.id), { id: String(row.id), bot, chat, sender, projectId: projectId ?? null, updatedAt: String(row.updated_at ?? row.created_at ?? '') }, projectId ?? '')
    frontDesks++
  }

  // 6. `push` -> `im_notices` + `im_ids` (8-char alarm feedback correlation IDs & project/topic mapping)
  const noticeByCode = new Map<string, { at: number; id: string }>()
  for (const row of ctx.sql('SELECT * FROM push ORDER BY created_at ASC, id ASC')) {
    const id = String(row.id), payload = scrubLegacyPayload(ctx.parseJson<unknown>(row.payload_json, {}))
    const payloadObj: Row = payload && typeof payload === 'object' && !Array.isArray(payload) ? (payload as Row) : {}
    const code = extractAlarmCode(row, payloadObj), projectId = row.project_id ? String(row.project_id) : ''
    const topicId = (typeof payloadObj.topic_id === 'string' && payloadObj.topic_id) || ctx.topicForProject(projectId)
    const at = ctx.parseTs(row.created_at), prev = noticeByCode.get(code)
    if (prev) noticeCollisions++
    if (!prev || at > prev.at || (at === prev.at && id >= prev.id)) {
      noticeByCode.set(code, { at, id })
      store.putImNotice({ code, topic: topicId, project: projectId, binding: bindingByProject.get(projectId) ?? 'legacy', id, at, text: String(payloadObj.text ?? payloadObj.summary ?? row.kind ?? '') })
    }
    store.putImAlertCode(id, code)
    store.putMeta('legacy-push', id, {
      id, key: String(row.key), code, level: String(row.level), kind: String(row.kind), projectId: projectId || null, topicId: topicId || null,
      state: String(row.state), reminded: Number(row.reminded ?? 0), recipientKey: row.recipient_key ? String(row.recipient_key) : null,
      eventType: row.event_type ? String(row.event_type) : null, eventKey: row.event_key ? String(row.event_key) : null, payload,
    }, projectId)
    if (!TERMINAL_PUSH_STATES.has(String(row.state))) ctx.recordGap('priorPushes', id)
    pushes++
  }

  // 7. `outbox` -> ONLY `gaps.priorOutbox` & read-only archive (NEVER insert into `outbox` or `im_outbox`!)
  for (const row of ctx.sql('SELECT * FROM outbox ORDER BY rowid')) {
    const id = String(row.id)
    store.putMeta('legacy-outbox', id, {
      id, channel: String(row.channel), kind: String(row.kind), state: String(row.state), tries: Number(row.tries ?? 0),
      nextAt: String(row.next_at ?? ''), error: row.error ? String(row.error) : null, payload: scrubLegacyPayload(ctx.parseJson<unknown>(row.payload_json, {})),
    })
    if (row.state !== 'sent' && row.state !== 'done') { ctx.recordGap('priorOutbox', id); outboxFlagged++ }
  }

  // 8. `inbound_source` -> `im_sources` preserving EXACT `id` (`/inbound/<id>`), disabled + `gaps.inboundSecretsRequired`
  for (const row of ctx.sql('SELECT * FROM inbound_source ORDER BY rowid')) {
    const id = String(row.id)
    if (row.deleted_at) { store.putMeta('legacy-inbound-deleted', id, { id, name: String(row.name), deletedAt: String(row.deleted_at) }); continue }
    const projects = ctx.parseJson<string[]>(row.projects_json, []), primaryProject = projects[0] ?? ''
    const handler = ctx.parseJson<Row | null>(row.handler_json, null), leadRoutes = ctx.parseJson<Row | null>(row.lead_routes_json, null)
    store.putImSource({
      id, project: primaryProject, topic: ctx.topicForProject(primaryProject), name: String(row.name),
      kind: mapInboundKind(row.kind), mode: mapInboundMode(handler, Boolean(row.push_final)), file: '',
      ...(row.note ? { instruction: String(row.note) } : {}), ...(row.result_reply ? { reply: true } : {}),
    })
    store.putMeta('im-source-meta', id, {
      enabled: false, legacyEnabled: Boolean(row.enabled), needsSecret: true, projects,
      ...(leadRoutes ? { leadRoutes } : {}), ...(handler ? { handler } : {}),
      pushFinal: Boolean(row.push_final), broadcastGroups: Boolean(row.broadcast_groups),
      broadcastGroupIds: ctx.parseJson<string[]>(row.broadcast_group_ids_json, []),
    }, primaryProject)
    ctx.recordGap('inboundSecretsRequired', id)
    inboundSources++
  }

  // 9. `inbound_key` -> active/retiring metadata ONLY (zero plaintext secrets)
  const keysBySource = new Map<string, Row[]>()
  for (const row of ctx.sql('SELECT * FROM inbound_key ORDER BY created_at, id')) {
    const sourceId = String(row.source_id), list = keysBySource.get(sourceId) ?? (keysBySource.set(sourceId, []), keysBySource.get(sourceId)!)
    list.push({ id: String(row.id), sourceId, createdAt: String(row.created_at), createdBy: String(row.created_by), retiresAt: row.retires_at ? String(row.retires_at) : null, state: row.retires_at ? 'retiring' : 'active' })
    inboundKeys++
  }
  for (const [sourceId, keys] of keysBySource) store.putMeta('legacy-inbound-keys', sourceId, keys, sourceId)

  // 10. `inbound_receipt_reply`, non-expired `trigger_fire` dedupe rows, and `trigger_cursor`
  const receiptReplyByFire = new Map<string, string | null>()
  for (const r of ctx.sql('SELECT fire_id, text FROM inbound_receipt_reply ORDER BY rowid')) receiptReplyByFire.set(String(r.fire_id), r.text === null ? null : String(r.text))

  for (const row of ctx.sql('SELECT * FROM trigger_fire ORDER BY created_at, id')) {
    const id = String(row.id), projectId = String(row.project_id), topicId = ctx.topicForProject(projectId)
    const keepUntilMs = row.keep_until ? ctx.parseTs(row.keep_until) : 0, expired = keepUntilMs > 0 && keepUntilMs < ctx.now
    if (row.source_id) {
      const sourceId = String(row.source_id), replyText = receiptReplyByFire.get(id)
      if (replyText !== undefined) store.putMeta('inbound-receipt-reply', id, { fireId: id, text: replyText }, sourceId)
      if (!expired) {
        store.putImFire({ id, source: sourceId, project: projectId, topic: topicId, event: String(row.event_id), digest: String(row.digest), at: ctx.parseTs(row.created_at), ...(row.message_id ? { run: String(row.message_id) } : {}) })
        inboundFires++
      }
      store.putMeta('legacy-inbound-fire', id, {
        id, sourceId, projectId, eventId: String(row.event_id), digest: String(row.digest), outcome: String(row.outcome),
        keepUntil: String(row.keep_until ?? ''), expired, delivery: ctx.parseJson<Row | null>(row.delivery_json, null),
        ...(replyText !== undefined ? { receiptReply: replyText } : {}),
      }, sourceId)
    } else if (row.trigger_id) {
      store.putFire({ id, rule: String(row.trigger_id), project: projectId, ...(topicId ? { topic: topicId } : {}), at: ctx.parseTs(row.scheduled_at || row.created_at), status: String(row.outcome), ...(row.message_id ? { result: String(row.message_id) } : {}) })
      scheduleFires++
    }
  }
  for (const cur of ctx.sql('SELECT * FROM trigger_cursor ORDER BY rowid')) {
    const triggerId = String(cur.trigger_id)
    store.putMeta('schedule-cursor', triggerId, { triggerId, doneAt: ctx.parseTs(cur.done_at), doneAtIso: String(cur.done_at) }, triggerId)
    triggerCursors++
  }

  return { skillSources, skillGrants, imBindings, imContextGroups, frontDesks, pushes, noticeCollisions, outboxFlagged, inboundSources, inboundKeys, inboundFires, scheduleFires, triggerCursors }
}
