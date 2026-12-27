import { Fault } from '../../contracts/errors.ts'
import type { DesktopClientRecord } from '../../host/desktop-bridge.ts'
import {
  ACTION_CARD_SPECS, CARD_ACTION_ALIASES, scrubLegacyPayload, scrubSecrets,
  type ActionCard, type ActionCardKind, type ActionCardStatus,
} from '../../modules/action-cards.ts'
import type { DndConfig } from '../../modules/im/dnd.ts'
import type { Note, Rule, RuleKind, Work } from '../../modules/work.ts'
import { normalizeExecutorFields, normalizeLegacyDriver, type Row, type V73Context } from '../legacy.ts'

const TERMINAL_TASK_STATES = new Set(['done', 'completed', 'abandoned', 'cancelled'])
const ACTIVE_OP_STATES = new Set(['running', 'pending', 'in_progress', 'open', 'queued', 'active'])
const SAFE_TUNABLE_KEYS = [
  'ui.locale', 'http.port', 'http.host', 'http.publicUrl', 'http.reverseProxyPort',
  'im.wecom.chat', 'im.wecom.notify', 'im.wecom.approveLogin', 'wecom.owner', 'wecom.botId',
  'im.weixin.chat', 'im.weixin.notify', 'im.weixin.approveLogin',
  'push.quietHoursEnabled', 'push.quietHoursStart', 'push.quietHoursEnd',
  'push.quietHoursUtcOffsetMinutes', 'push.quietHoursTz', 'push.digestWindowMs',
  'backup.enabled', 'backup.intervalHours', 'backup.retainCount', 'backup.dir',
  'config.agentAutoApply',
] as const
const EXTERNALLY_HANDLED_SETTINGS = new Set([
  'schema_version', 'project_identities_v1', 'project_sidebar_groups_v1', 'project_contacts', 'skill_registry', 'skill_registry_v1', 'restore',
])
const EXTERNALLY_HANDLED_PREFIXES = [
  'paired_node_user.', 'project_native_machines.', 'project_scheduler.', 'project_contacts.', 'native_workspace.', 'work_title.',
]
const DROPPED_LEGACY_SETTINGS = new Set([
  'console_sessions', 'pause.epoch', 'host_version_state', 'release_handled', 'executor_update_jobs_v1',
  'wiki.patrol_last_attempt_at', 'consolidation.last_nightly_at', 'perf_lead_poll_since', 'perf_state_since',
])
const isEmptyFlight = (val: unknown): boolean =>
  val === null || val === undefined || val === false ||
  (typeof val === 'string' && !val.trim()) ||
  (Array.isArray(val) && val.length === 0) ||
  (typeof val === 'object' && !Array.isArray(val) && Object.keys(val as Row).length === 0)
const settingPrefix = (key: string): string => {
  const i = key.search(/[.:]/)
  return i > 0 ? `${key.slice(0, i + 1)}*` : key
}
const asRecord = (val: unknown): Record<string, unknown> =>
  val && typeof val === 'object' && !Array.isArray(val) ? { ...(val as Record<string, unknown>) } : {}
const LEGACY_CARD_KIND_MAP: Record<string, ActionCardKind> = {
  account_credential_rotate: 'account_rotate_api_key', machine_executor_sign_in: 'oauth_login_codex',
  manage_console_sessions: 'passphrase_manage', pool_create_with_token: 'admit_device_or_machine',
  pool_token_manage: 'admit_device_or_machine', machine_isolation_trust: 'admit_device_or_machine',
  security_setting_change: 'passphrase_manage',
}

const mapProposalStatus = (s: string): 'pending' | 'applied' | 'declined' | 'reverted' =>
  s === 'pending' ? 'pending' : s === 'applied' || s === 'direct_applied' || s === 'auto_applied' ? 'applied' : s === 'reverted' ? 'reverted' : 'declined'

const mapActionCardKind = (rawKind: string, rawActionId: string | null): ActionCardKind =>
  Object.hasOwn(ACTION_CARD_SPECS, rawKind)
    ? (rawKind as ActionCardKind)
    : (LEGACY_CARD_KIND_MAP[rawKind] ?? (rawActionId ? CARD_ACTION_ALIASES[rawActionId] : undefined) ?? 'destructive_delete')

function mapRuleKind(schedule: Row): { kind: RuleKind; cron?: string; everyMs?: number; runAt?: number } {
  const rawKind = String(schedule.kind ?? '').toLowerCase()
  if (rawKind === 'interval' || typeof schedule.every_ms === 'number' || typeof schedule.everyMs === 'number') {
    const everyMs = Number(schedule.every_ms ?? schedule.everyMs ?? 0)
    return { kind: 'interval', ...(Number.isFinite(everyMs) && everyMs > 0 ? { everyMs } : {}) }
  }
  if (rawKind === 'once' || schedule.at || schedule.run_at || schedule.runAt) {
    const rawAt = schedule.at ?? schedule.run_at ?? schedule.runAt
    const runAt = typeof rawAt === 'number' ? rawAt : typeof rawAt === 'string' ? Date.parse(rawAt) || undefined : undefined
    return { kind: 'once', ...(runAt ? { runAt } : {}) }
  }
  const cron = typeof schedule.expression === 'string' && schedule.expression.trim() ? schedule.expression.trim() : undefined
  return { kind: 'cron', ...(cron ? { cron } : {}) }
}

function normalizeVerdict(raw: string | null | undefined): string | undefined {
  if (!raw) return undefined
  try {
    const parsed = JSON.parse(raw)
    if (typeof parsed === 'string') return parsed
    if (parsed && typeof parsed === 'object') return typeof (parsed as Row).summary === 'string' ? (parsed as Row).summary : JSON.stringify(parsed)
  } catch { return raw }
}

function parseJsonFlexible(raw: string): unknown {
  try {
    const first = JSON.parse(raw)
    if (typeof first === 'string' && (first.startsWith('{') || first.startsWith('['))) {
      try { return JSON.parse(first) } catch { return first }
    }
    return first
  } catch { return raw }
}

export function assertRestoreGuard(ctx: V73Context, allowRestorePending?: boolean): void {
  const val = ctx.setting<unknown>('restore', undefined)
  if (val === undefined || val === null || val === false) return
  const active = val === true || (typeof val === 'string' && val.trim().length > 0 && val !== 'none' && val !== 'ok') ||
    (typeof val === 'object' && (val as Row).pending !== false && (val as Row).status !== 'confirmed')
  if (!active) return
  if (!allowRestorePending) {
    throw new Fault('旧账本处于未确认恢复状态 (setting.restore)，拒绝直接切流；请先确认恢复或显式开启 allowRestorePending。', 409, 'RESTORE_PENDING')
  }
  ctx.store.putMeta('restore', 'legacy-pending', val)
  ctx.recordGap('restorePending', 'setting:restore')
}

export function migrateWorkAndState(ctx: V73Context) {
  const { store } = ctx
  let tasks = 0, runs = 0, inputs = 0, approvals = 0, proposals = 0, actionCards = 0, desktopClients = 0, rules = 0, settingsMigrated = 0, projectMessages = 0

  // 1. `input` -> pre-indexed as historical notes on parent `task`
  const inputsByTask = new Map<string, Note[]>()
  for (const inp of ctx.sql('SELECT * FROM input ORDER BY created_at, id')) {
    const taskId = String(inp.task_id), list = inputsByTask.get(taskId) ?? (inputsByTask.set(taskId, []), inputsByTask.get(taskId)!)
    list.push({
      id: String(inp.id),
      kind: inp.kind === 'correction' || inp.kind === 'revision' ? 'revision' : inp.kind === 'withdraw' ? 'withdraw' : 'request',
      text: String(inp.text ?? ''), at: ctx.parseTs(inp.created_at), by: String(inp.actor ?? 'owner'),
      ...(inp.run_id ? { ref: String(inp.run_id) } : {}),
    })
    inputs++
  }

  // 2. `task` -> `work_items` + `work-meta` + `taskSource`; non-terminal tasks paused + `gaps.openTasks`
  for (const row of ctx.sql('SELECT * FROM task ORDER BY rowid')) {
    const id = String(row.id), project = ctx.projectScope(row)
    if (!project) { ctx.recordGap('unassignedTasks', id); continue }
    const at = ctx.parseTs(row.created_at), rawState = String(row.state ?? '')
    const isTerminal = Boolean(row.closed_at) || TERMINAL_TASK_STATES.has(rawState)
    const state: Work['state'] = isTerminal ? (rawState === 'abandoned' || rawState === 'cancelled' ? 'cancelled' : 'done') : 'paused'
    const scope = row.scope ? String(row.scope) : undefined, acceptance = row.acceptance ? String(row.acceptance) : undefined
    const verdict = normalizeVerdict(row.verdict_json)
    store.putWork<Work>({
      id, name: String(row.title), project, version: Math.max(1, Number(row.revision ?? 1)), at, state,
      notes: [{ id, kind: 'request', text: String(row.goal ?? ''), at, by: String(row.created_by ?? 'owner') }, ...(inputsByTask.get(id) ?? [])],
    })
    if (scope || acceptance || verdict) store.putMeta('work-meta', id, { ...(scope ? { scope } : {}), ...(acceptance ? { acceptance } : {}), ...(verdict ? { verdict } : {}) }, project)
    store.putMeta('taskSource', id, {
      state: rawState, revision: Number(row.revision ?? 1), goal: String(row.goal ?? ''), scope: scope ?? null, acceptance: acceptance ?? null,
      verdict: ctx.parseJson<unknown>(row.verdict_json, null), parentId: row.parent_id ? String(row.parent_id) : null,
      machineUid: row.machine_uid ? String(row.machine_uid) : ctx.resolveMachineUid(row.machine_id) ?? null,
      skills: ctx.parseJson<unknown>(row.skills_json, null), landing: ctx.parseJson<unknown>(row.landing_json, null),
      tier: String(row.tier ?? 'standard'), originMessageId: row.origin_message_id ? String(row.origin_message_id) : null,
    }, project)
    if (!isTerminal) ctx.recordGap('openTasks', id)
    tasks++
  }

  // 3. `run` -> compact read-only archive summary (deliberately drops bloated `snapshot_json`)
  for (const row of ctx.sql('SELECT * FROM run ORDER BY created_at, id')) {
    const id = String(row.id)
    store.putMeta('legacy-run', id, {
      id, taskId: String(row.task_id), taskRevision: Number(row.task_revision ?? 1),
      loginId: row.login_id ? String(row.login_id) : null, loginName: row.login_name ? String(row.login_name) : null,
      executor: row.executor ? normalizeLegacyDriver(row.executor) : null, tier: row.tier ? String(row.tier) : null, roleName: row.role_name ? String(row.role_name) : null,
      state: String(row.state), exitCode: row.exit_code == null ? null : Number(row.exit_code), exitKind: row.exit_kind ? String(row.exit_kind) : null,
      startedAt: row.started_at ? String(row.started_at) : null, endedAt: row.ended_at ? String(row.ended_at) : null,
      machineUid: ctx.resolveMachineUid(row.machine_id) ?? null, nodeId: row.node_id ? String(row.node_id) : null,
      receipt: ctx.parseJson<unknown>(row.receipt_json, null), error: ctx.parseJson<unknown>(row.error_json, null), artifacts: ctx.parseJson<unknown>(row.artifacts_json, null),
    }, String(row.task_id))
    runs++
  }

  // 4. `approval` -> read-only archive + open review queue (`gaps.priorApprovals`, NEVER auto-execute)
  for (const row of ctx.sql('SELECT * FROM approval ORDER BY created_at, id')) {
    const id = String(row.id), project = ctx.projectScope(row) || '', state = String(row.state)
    const questions = scrubLegacyPayload(ctx.parseJson<unknown>(row.questions_json, []))
    const title = row.title ? scrubSecrets(String(row.title)) : null
    store.putMeta('legacy-approval', id, {
      id, taskId: row.task_id ? String(row.task_id) : null, projectId: project || null, title,
      runId: row.run_id ? String(row.run_id) : null, state, mode: String(row.mode ?? 'blocking'), questions,
      answers: scrubLegacyPayload(ctx.parseJson<unknown>(row.answers_json, null)), answeredBy: row.answered_by ? String(row.answered_by) : null,
      answeredVia: row.answered_via ? String(row.answered_via) : null, decidedAt: row.decided_at ? String(row.decided_at) : null,
      nextStep: row.next_step ? String(row.next_step) : null, readOnly: true,
    }, project)
    if (state === 'open' || state === 'pending') {
      store.putMeta('review-queue', `approval:${id}`, { kind: 'legacy-approval', id, projectId: project || null, title: title ?? '旧版待审事项', questions, createdAt: ctx.parseTs(row.created_at), readOnly: true }, project)
      ctx.recordGap('priorApprovals', id)
    }
    approvals++
  }

  // 5. `config_proposal` -> `proposals` + `proposal-meta`
  for (const row of ctx.sql('SELECT * FROM config_proposal ORDER BY created_at, id')) {
    const id = String(row.id), project = ctx.projectScope(row) || 'global', state = mapProposalStatus(String(row.status))
    store.putProposal({
      id, project, actor: String(row.proposer), origin: String(row.origin), at: ctx.parseTs(row.created_at), state,
      action: String(row.action_id), reason: scrubSecrets(String(row.reason ?? '')),
      ...(row.idempotency_key ? { key: String(row.idempotency_key) } : {}),
      params: asRecord(scrubLegacyPayload(ctx.parseJson<unknown>(row.input_json, {}))), base: String(row.config_version || 'v73'),
    })
    store.putMeta('proposal-meta', id, {
      domain: String(row.domain), riskLevel: String(row.risk_level), delivery: String(row.delivery), scope: String(row.scope),
      summary: scrubSecrets(String(row.summary ?? '')), before: scrubLegacyPayload(ctx.parseJson<unknown>(row.before_json, {})),
      diff: scrubLegacyPayload(ctx.parseJson<unknown>(row.diff_json, [])), reversible: false, legacy: true, originalStatus: String(row.status),
      ...(row.decided_at ? { decidedAt: ctx.parseTs(row.decided_at) } : {}), ...(row.decided_by ? { decidedBy: String(row.decided_by) } : {}),
    }, project)
    if (state === 'pending') ctx.recordGap('pendingProposals', id)
    proposals++
  }

  // 6. `action_card` -> `meta_kv('action-card')` (open/in_progress tickets MUST expire -> `gaps.priorActionCards`)
  for (const row of ctx.sql('SELECT * FROM action_card ORDER BY created_at, id')) {
    const id = String(row.id), rawStatus = String(row.status), wasOpen = rawStatus === 'open' || rawStatus === 'in_progress'
    const status: ActionCardStatus = wasOpen ? 'expired' : (rawStatus === 'completed' || rawStatus === 'cancelled' || rawStatus === 'expired' ? rawStatus : 'expired')
    const kind = mapActionCardKind(String(row.card_kind), row.action_id ? String(row.action_id) : null), spec = ACTION_CARD_SPECS[kind]
    const project = ctx.projectScope(row) || undefined, params = asRecord(scrubLegacyPayload(ctx.parseJson<unknown>(row.params_json, {})))
    if (String(row.card_kind) !== kind) params.legacyCardKind = String(row.card_kind)
    const card: ActionCard = {
      id, kind, title: String(row.title || spec.title), page: spec.page, scope: row.scope === 'project' && project ? 'project' : 'global',
      ...(project ? { project } : {}), actor: row.origin === 'owner' ? 'owner' : 'legacy', origin: String(row.origin),
      reason: scrubSecrets(String(row.reason ?? '')), params, status, createdAt: ctx.parseTs(row.created_at),
      expiresAt: wasOpen ? ctx.now : ctx.parseTs(row.expires_at),
      ...(row.completed_at ? { completedAt: ctx.parseTs(row.completed_at) } : {}),
      ...(row.completed_by ? { completedBy: String(row.completed_by) } : {}),
      ...(row.receipt_summary ? { receiptSummary: scrubSecrets(String(row.receipt_summary)) } : {}),
    }
    store.putMeta('action-card', id, card, project ?? 'global')
    if (wasOpen) ctx.recordGap('priorActionCards', id)
    actionCards++
  }

  // 7. `desktop_client` -> `meta_kv('desktop-client', installId)` preserving `publicKey` & immutable `revokedAt` tombstone
  let preservedHostId: string | undefined
  for (const row of ctx.sql('SELECT * FROM desktop_client ORDER BY created_at, install_id')) {
    const installId = String(row.install_id), hostId = String(row.host_id), revokedAt = row.revoked_at ? ctx.parseTs(row.revoked_at) : undefined
    if (!preservedHostId && hostId) preservedHostId = hostId
    const record: DesktopClientRecord = {
      installId, name: String(row.name), platform: String(row.platform), publicKey: String(row.public_key), hostId,
      executionOptIn: revokedAt ? false : Boolean(row.execution_opt_in), boundAt: ctx.parseTs(row.created_at),
      ...(row.machine_uid ? { machineUid: String(row.machine_uid) } : {}), ...(row.node_id ? { nodeId: String(row.node_id) } : {}),
      ...(row.last_seen_at ? { lastSeenAt: ctx.parseTs(row.last_seen_at) } : {}), ...(revokedAt ? { revokedAt } : {}),
    }
    store.putMeta('desktop-client', installId, record)
    desktopClients++
  }
  if (preservedHostId) store.putMeta('desktop', 'host-id', preservedHostId)

  // 8. `trigger_rule` -> `schedule_rules` + `rule-meta` (cron/interval/once + expires_at + broadcast_groups; ALL suspended)
  for (const row of ctx.sql('SELECT * FROM trigger_rule WHERE deleted_at IS NULL ORDER BY rowid')) {
    const id = String(row.id), project = ctx.projectScope(row), params = ctx.parseJson<Row>(row.params_json, {})
    const schedule = (params.schedule && typeof params.schedule === 'object' ? params.schedule : {}) as Row
    const exec = (params.execution && typeof params.execution === 'object' ? params.execution : {}) as Row
    const { kind, cron, everyMs, runAt } = mapRuleKind(schedule)
    const rawMode = String(exec.mode ?? ''), mode: Rule['mode'] = rawMode === 'work' || rawMode === 'conversation' ? rawMode : 'independent'
    const expiresAt = row.expires_at ? ctx.parseTs(row.expires_at) || undefined : undefined
    const broadcastGroups = ctx.parseJson<string[]>(row.broadcast_group_ids_json, [])
    store.putRule<Rule>({
      id, project, title: String(row.name), text: String(row.instruction), work: exec.work_id ? String(exec.work_id) : undefined,
      mode, binding: '', enabled: false, next: null, missed: row.missed === 'skip' ? 'skip' : 'once',
      tz: String(schedule.zone || 'UTC'), ...(cron ? { cron } : {}), error: '历史规则未启用，请核对时间和接收位置',
    })
    store.putMeta('rule-meta', id, {
      kind, ...(everyMs !== undefined ? { everyMs } : {}), ...(runAt !== undefined ? { runAt } : {}),
      ...(expiresAt !== undefined ? { expiresAt } : {}), ...(broadcastGroups.length ? { broadcastGroups } : {}),
      source: row.created_by === 'owner' ? 'owner' : 'ai',
    }, project)
    ctx.recordGap('suspendedRules', id)
    rules++
  }

  // 9. ALL remaining 2.9.44 `setting` KV namespaces (0 silent drops)
  let externalHandled = 0, unknownCount = 0
  const droppedLegacySettings: string[] = [], unknownSettingPrefixes = new Set<string>()
  for (const { key, raw } of ctx.allSettings()) {
    const val = parseJsonFlexible(raw)
    if (key.startsWith('native_work.')) {
      const segId = key.slice(12), obj = val && typeof val === 'object' ? (val as Row) : { value: val }
      store.putMeta('nativeWork', segId, obj, store.getTopic(segId)?.project ?? '')
      if (obj.holder || obj.claim_id || obj.claimId) ctx.recordGap('activeWorkClaims', segId)
      settingsMigrated++
    } else if (key.startsWith('native_work_request.')) { store.putMeta('nativeWorkRequest', key.slice(20), val); settingsMigrated++ }
    else if (key.startsWith('native_notes.')) {
      const rest = key.slice(13)
      store.putMeta('nativeNotes', rest, val)
      if (val && typeof val === 'object') {
        const n = val as Row, topicId = typeof n.topic === 'string' ? n.topic : '', summary = typeof n.summary === 'string' ? n.summary.trim() : ''
        const work = topicId && summary ? store.getWork<Work>(topicId) : undefined
        if (work && !work.notes.some((x) => x.id === String(n.id ?? rest))) {
          const rk = String(n.kind ?? 'handoff')
          work.notes.push({ id: String(n.id ?? rest), kind: rk === 'correction' || rk === 'revision' ? 'revision' : rk === 'withdraw' ? 'withdraw' : 'handoff', text: summary, at: ctx.parseTs(n.at) || work.at, by: String(n.origin_uid ?? n.machine ?? 'legacy') })
          work.version += 1; store.putWork(work)
        }
      }
      settingsMigrated++
    } else if (key.startsWith('native_attached.')) { store.putMeta('nativeAttached', key.slice(16), val); settingsMigrated++ }
    else if (key.startsWith('native_op.')) {
      const id = key.slice(10)
      store.putMeta('nativeOp', id, val)
      if (ACTIVE_OP_STATES.has(val && typeof val === 'object' ? String((val as Row).state ?? (val as Row).status ?? '') : '')) ctx.recordGap('activeNativeOps', id)
      settingsMigrated++
    } else if (key.startsWith('native_fence.')) {
      const id = key.slice(13)
      store.putMeta('nativeFence', id, val)
      if (val && typeof val === 'object' ? !(val as Row).released && !(val as Row).released_at && (val as Row).active !== false : Boolean(val)) ctx.recordGap('activeNativeFences', id)
      settingsMigrated++
    } else if (key.startsWith('native_flight.')) {
      const id = key.slice(14)
      if (!isEmptyFlight(val)) { store.putMeta('nativeFlight', id, scrubLegacyPayload(val)); ctx.recordGap('inFlightTurns', id) }
      settingsMigrated++
    } else if (key.startsWith('native_checkpoint.')) { store.putMeta('nativeCheckpoint', key.slice(18), val); settingsMigrated++ }
    else if (key.startsWith('native_workspace_latest.')) { store.putMeta('nativeWorkspaceLatest', key.slice(24), val); settingsMigrated++ }
    else if (key.startsWith('native_workspace_pending.')) { store.putMeta('nativeWorkspacePending', key.slice(25), val); settingsMigrated++ }
    else if (key.startsWith('native_entry_grants.')) {
      const pid = key.slice(20); store.putMeta('legacy-entry-grant', pid, scrubLegacyPayload(val), pid); settingsMigrated++
    } else if (key.startsWith('node_grants.')) {
      const pid = key.slice(12); store.putMeta('legacy-node-grant', pid, scrubLegacyPayload(val), pid); settingsMigrated++
    } else if (key.startsWith('native_permission.')) {
      const segId = key.slice(18); store.putMeta('topic-permission', segId, scrubLegacyPayload(val), store.getTopic(segId)?.project ?? ''); settingsMigrated++
    } else if (key.startsWith('native_permission_report.')) {
      const segId = key.slice(25); store.putMeta('topic-permission-report', segId, scrubLegacyPayload(val), store.getTopic(segId)?.project ?? ''); settingsMigrated++
    } else if (key.startsWith('native_workspace_copy.')) {
      const rest = key.slice(22), obj = val && typeof val === 'object' && !Array.isArray(val) ? (val as Row) : undefined
      const scope = typeof obj?.project_id === 'string' ? obj.project_id : typeof obj?.project === 'string' ? obj.project : ''
      store.putMeta('handoff-copy', rest, scrubLegacyPayload(val), scope); settingsMigrated++
    } else if (key.startsWith('native_workspace_refresh.')) {
      store.putMeta('workspace-refresh', key.slice(25), scrubLegacyPayload(val)); settingsMigrated++
    } else if (key.startsWith('router.model:')) {
      const pid = normalizeLegacyDriver(key.slice(13))
      store.putMeta('router-model', pid, normalizeExecutorFields(scrubLegacyPayload(val)), ctx.validProjectIds.has(pid) ? pid : '')
      settingsMigrated++
    } else if (key === 'daily_brief') { store.putMeta('settings', 'daily_brief', scrubLegacyPayload(val)); settingsMigrated++ }
    else if (key === 'dispatch_slots' || key === 'task_timeouts') { store.putMeta('legacy-runtime-setting', key, scrubLegacyPayload(val)); settingsMigrated++ }
    else if (key.startsWith('project_message:')) {
      const deliveryId = key.slice(16), msg = val && typeof val === 'object' ? (val as Row) : null
      store.putMeta('legacy-project-message', deliveryId, val)
      if (msg) {
        const from = String(msg.from_lead || msg.from_project || ''), to = String(msg.to_lead || msg.to_project || ''), text = String(msg.summary ?? msg.text ?? msg.body ?? '')
        if (from && to && text && ctx.validProjectIds.has(from) && ctx.validProjectIds.has(to)) {
          store.putMail({ id: deliveryId, from, to, text, at: ctx.parseTs(msg.at || msg.created_at) || ctx.now })
          if (from !== to) {
            const fromProj = store.getProject(from)
            if (fromProj && !fromProj.contacts?.includes(to)) {
              fromProj.contacts = [...(fromProj.contacts ?? []), to]
              store.putProject(fromProj)
            }
          }
        }
      }
      projectMessages++; settingsMigrated++
    } else if (key.startsWith('project_message_reply:')) { store.putMeta('legacy-project-message-reply', key.slice(22), val); settingsMigrated++ }
    else if (key === 'tunables' && val && typeof val === 'object' && !Array.isArray(val)) {
      const t = val as Row, safe: Record<string, unknown> = {}
      for (const k of SAFE_TUNABLE_KEYS) if (t[k] !== undefined) safe[k] = typeof t[k] === 'string' ? scrubSecrets(t[k]) : t[k]
      store.putMeta('settings', 'tunables', safe)
      if (typeof safe['ui.locale'] === 'string') store.putMeta('settings', 'locale', safe['ui.locale'])
      if (safe['http.port'] !== undefined || safe['http.host'] !== undefined || safe['http.publicUrl'] !== undefined || safe['http.reverseProxyPort'] !== undefined) {
        store.putMeta('settings', 'http', {
          ...(safe['http.port'] !== undefined ? { port: safe['http.port'] } : {}),
          ...(safe['http.host'] !== undefined ? { host: safe['http.host'] } : {}),
          ...(safe['http.publicUrl'] !== undefined ? { publicUrl: safe['http.publicUrl'] } : {}),
          ...(safe['http.reverseProxyPort'] !== undefined ? { reverseProxyPort: safe['http.reverseProxyPort'] } : {}),
        })
      }
      if (safe['wecom.owner'] !== undefined || safe['wecom.botId'] !== undefined) {
        store.putMeta('settings', 'wecom', {
          ...(typeof safe['wecom.owner'] === 'string' ? { owner: safe['wecom.owner'] } : {}),
          ...(typeof safe['wecom.botId'] === 'string' ? { botId: safe['wecom.botId'] } : {}),
        })
      }
      for (const ch of ['wecom', 'weixin'] as const) {
        if (safe[`im.${ch}.chat`] !== undefined || safe[`im.${ch}.notify`] !== undefined || safe[`im.${ch}.approveLogin`] !== undefined) {
          store.putMeta('im-toggles', ch, { chat: safe[`im.${ch}.chat`] !== false, notify: safe[`im.${ch}.notify`] !== false, approveLogin: Boolean(safe[`im.${ch}.approveLogin`]) }, ch)
        }
      }
      if (safe['push.quietHoursEnabled'] !== undefined || safe['push.quietHoursStart'] !== undefined || safe['push.quietHoursEnd'] !== undefined) {
        const dnd: DndConfig = {
          enabled: Boolean(safe['push.quietHoursEnabled']), start: typeof safe['push.quietHoursStart'] === 'string' ? safe['push.quietHoursStart'] : '22:00',
          end: typeof safe['push.quietHoursEnd'] === 'string' ? safe['push.quietHoursEnd'] : '08:00', allowUrgent: true,
          ...(typeof safe['push.quietHoursUtcOffsetMinutes'] === 'number' ? { utcOffsetMinutes: safe['push.quietHoursUtcOffsetMinutes'] } : {}),
          ...(typeof safe['push.quietHoursTz'] === 'string' ? { tz: safe['push.quietHoursTz'] } : {}),
          ...(typeof safe['push.digestWindowMs'] === 'number' ? { digestWindowMs: safe['push.digestWindowMs'] } : {}),
        }
        store.putMeta('im-dnd', 'global', dnd)
      }
      if (safe['backup.enabled'] !== undefined || safe['backup.intervalHours'] !== undefined || safe['backup.retainCount'] !== undefined || safe['backup.dir'] !== undefined) {
        store.putMeta('settings', 'backup', {
          ...(safe['backup.enabled'] !== undefined ? { enabled: Boolean(safe['backup.enabled']) } : {}),
          ...(safe['backup.intervalHours'] !== undefined ? { intervalHours: Number(safe['backup.intervalHours']) } : {}),
          ...(safe['backup.retainCount'] !== undefined ? { retainCount: Number(safe['backup.retainCount']) } : {}),
          ...(typeof safe['backup.dir'] === 'string' ? { dir: safe['backup.dir'] } : {}),
        })
      }
      settingsMigrated++
    } else if (key === 'whitelist') { store.putMeta('settings', 'whitelist', val); settingsMigrated++ }
    else if (key === 'pause.user') {
      store.putMeta('settings', 'pause-user', val)
      if (val && (val === true || (typeof val === 'object' && (val as Row).paused !== false))) ctx.recordGap('pausedByUser', 'pause.user')
      settingsMigrated++
    } else if (key === 'host_machine_uid') { store.putMeta('settings', 'host-machine-uid', val); settingsMigrated++ }
    else if (EXTERNALLY_HANDLED_SETTINGS.has(key) || EXTERNALLY_HANDLED_PREFIXES.some((p) => key.startsWith(p))) { externalHandled++ }
    else if (DROPPED_LEGACY_SETTINGS.has(key)) { droppedLegacySettings.push(key) }
    else { unknownSettingPrefixes.add(settingPrefix(key)); unknownCount++; ctx.recordGap('unknownSettings', key) }
  }

  const settingAccounting = {
    migrated: settingsMigrated + externalHandled,
    droppedLegacy: droppedLegacySettings.sort(),
    unknownPrefixes: [...unknownSettingPrefixes].sort(),
    unknownCount,
  }
  return { tasks, runs, inputs, approvals, proposals, actionCards, desktopClients, rules, settingsMigrated, projectMessages, settingAccounting }
}
