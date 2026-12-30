import type { Driver, Entry, FileRef, Machine, NativeEvent, Project, Topic } from '../contracts/api.ts'
import type { Job } from '../contracts/protocol.ts'

export type StoredFile = FileRef & { project: string; size: number }
export type ReceiptRecord = { id: string; topic: string; digest?: string; state: string; at: number }
export type PendingRequestRecord = { topic: string; request: string; turn?: string; choices?: string[] }
export type BrowserSessionRecord = { id: string; expires: number; device: string }
export type ScopeRecord = {
  tokenHash: string
  projectId: string
  topicId?: string
  nodeId?: string
  actor?: string
}
export type LoginAttemptRecord = { id: string; node: string; browser: string }
export type MailRecord = { id: string; from: string; to: string; text: string; at: number }
export type ChangeEvent = { type: 'entry'; entry: Entry } | { type: 'state'; seq: number }
export type NodeWorkRecord = Job & { phase: 'ready' | 'started' }
export type OpsReceiptRecord<T = unknown> = { id: string; digest: string; result: T; at: number }

export type SqlRow = Record<string, any>

export const placeholders = (count: number) => Array.from({ length: count }, () => '?').join(', ')

export const boolToInt = (value: boolean | undefined): number | null =>
  value === undefined ? null : value ? 1 : 0

export const intToBool = (value: unknown): boolean | undefined =>
  value === null || value === undefined ? undefined : Boolean(value)

export const parseJson = <T>(raw: unknown): T => JSON.parse(String(raw)) as T

export const parseOptionalJson = <T>(raw: unknown): T | undefined =>
  raw === null || raw === undefined ? undefined : (JSON.parse(String(raw)) as T)

export function stripUndefined<T extends Record<string, unknown>>(obj: T): T {
  for (const key of Object.keys(obj)) {
    if (obj[key] === undefined) delete obj[key]
  }
  return obj
}

export const extractManagedId = (settings: Record<string, string> | undefined): string | undefined => {
  const raw = settings?.managedAccountId ?? settings?.accountId
  if (typeof raw !== 'string') return undefined
  const trimmed = raw.trim()
  if (!trimmed) return undefined
  if (trimmed === 'native' || trimmed === '__native__') return 'native'
  if (trimmed.startsWith('managed:ma_')) return trimmed.slice('managed:'.length)
  return trimmed.startsWith('ma_') ? trimmed : undefined
}

export const mapProject = (r: SqlRow): Project => {
  const settings = parseOptionalJson<Record<string, string>>(r.settings_json)
  return stripUndefined<Project>({
    id: String(r.id),
    parent: r.parent_id ?? undefined,
    name: String(r.name),
    order: r.sort_order ?? undefined,
    icon: r.icon ?? undefined,
    group: r.group_name ?? undefined,
    note: r.note ?? undefined,
    node: r.node ?? undefined,
    driver: r.driver ?? undefined,
    cwd: r.cwd ?? undefined,
    archived: intToBool(r.archived),
    mcp: intToBool(r.mcp),
    chat: intToBool(r.chat),
    machines: parseOptionalJson<string[]>(r.machines_json),
    contacts: parseOptionalJson<string[]>(r.contacts_json),
    managedAccountId: extractManagedId(settings),
    settings,
  })
}

export const mapMachine = (r: SqlRow): Machine =>
  stripUndefined<Machine>({
    id: String(r.id),
    user: r.user_name ?? undefined,
    name: String(r.name),
    online: Boolean(r.online),
    drivers: parseJson<Driver[]>(r.drivers_json),
    folders: parseJson<string[]>(r.folders_json),
    platform: String(r.platform ?? ''),
  })

export const mapTopic = (r: SqlRow): Topic => {
  const settings = parseJson<Record<string, string>>(r.settings_json)
  return stripUndefined<Topic>({
    id: String(r.id),
    project: String(r.project_id),
    from: r.from_topic_id ?? undefined,
    revision: r.revision ?? undefined,
    name: String(r.name),
    node: String(r.node ?? ''),
    driver: String(r.driver ?? ''),
    cwd: String(r.cwd ?? ''),
    thread: r.thread ?? undefined,
    managedAccountId: extractManagedId(settings),
    settings,
    updated: Number(r.updated),
    archived: intToBool(r.archived),
  })
}

export const mapEventEntry = (r: SqlRow): Entry => ({
  ...parseJson<NativeEvent>(r.data_json),
  seq: Number(r.seq),
  time: Number(r.time),
  topic: String(r.topic_id),
})

export const mapReceipt = (r: SqlRow): ReceiptRecord =>
  stripUndefined<ReceiptRecord>({
    id: String(r.id),
    topic: String(r.topic_id),
    digest: r.digest ?? undefined,
    state: String(r.state),
    at: Number(r.at),
  })

export const mapPendingRequest = (r: SqlRow): PendingRequestRecord =>
  stripUndefined<PendingRequestRecord>({
    topic: String(r.topic_id),
    request: String(r.request_id),
    turn: r.turn_id ?? undefined,
    choices: parseOptionalJson<string[]>(r.choices_json),
  })

export const mapFile = (r: SqlRow): StoredFile =>
  stripUndefined<StoredFile>({
    path: String(r.path),
    project: String(r.project_id),
    name: String(r.name),
    size: Number(r.size),
    mime: r.mime ?? undefined,
  })

export const mapSession = (r: SqlRow): BrowserSessionRecord => ({
  id: String(r.id),
  expires: Number(r.expires),
  device: String(r.device),
})

export const mapScope = (r: SqlRow): ScopeRecord =>
  stripUndefined<ScopeRecord>({
    tokenHash: String(r.token_hash),
    projectId: String(r.project_id),
    topicId: r.topic_id ?? undefined,
    nodeId: r.node_id ?? undefined,
    actor: r.actor ?? undefined,
  })

export const mapMail = (r: SqlRow): MailRecord => ({
  id: String(r.id),
  from: String(r.from_project_id),
  to: String(r.to_project_id),
  text: String(r.text),
  at: Number(r.at),
})

export const mapWorkItem = <T>(r: SqlRow): T =>
  stripUndefined({
    id: String(r.id),
    project: String(r.project_id),
    topic: r.topic_id ?? undefined,
    name: String(r.name),
    state: String(r.state),
    version: Number(r.version),
    at: Number(r.at),
    holder: r.holder ?? undefined,
    notes: parseJson(r.notes_json),
  }) as T

export const mapRule = <T>(r: SqlRow): T =>
  stripUndefined({
    id: String(r.id),
    project: String(r.project_id),
    work: r.work_id ?? undefined,
    topic: r.topic_id ?? undefined,
    title: String(r.title),
    text: String(r.text),
    mode: r.mode ?? undefined,
    binding: String(r.binding),
    next: r.next_at === null || r.next_at === undefined ? null : Number(r.next_at),
    cron: r.cron ?? undefined,
    tz: String(r.tz),
    missed: String(r.missed),
    enabled: Boolean(r.enabled),
    error: r.error ?? undefined,
  }) as T

export const mapFire = <T>(r: SqlRow): T =>
  stripUndefined({
    id: String(r.id),
    rule: String(r.rule_id),
    project: String(r.project_id),
    topic: r.topic_id ?? undefined,
    at: Number(r.at),
    status: String(r.status),
    result: r.result ?? undefined,
  }) as T

export const mapProposal = <T>(r: SqlRow): T =>
  stripUndefined({
    id: String(r.id),
    project: String(r.project_id),
    actor: String(r.actor),
    origin: String(r.origin),
    at: Number(r.at),
    state: String(r.state),
    action: String(r.action),
    reason: String(r.reason),
    key: r.idempotency_key ?? undefined,
    params: parseJson(r.params_json),
    base: String(r.base_snapshot),
  }) as T

export const mapUsage = <T>(r: SqlRow): T =>
  ({
    node: String(r.node_id),
    driver: String(r.driver_id),
    project: String(r.project_id),
    turns: Number(r.turns),
    billed: Number(r.billed),
    input: Number(r.input_tokens),
    output: Number(r.output_tokens),
    cached: Number(r.cached_tokens),
    written: Number(r.written_tokens),
    cost: Number(r.cost),
    priced: Number(r.priced),
    duration: Number(r.duration_ms),
    durations: Number(r.durations),
    failed: Number(r.failed),
  }) as T

export const mapOperation = <T>(r: SqlRow): T =>
  stripUndefined({
    id: String(r.id),
    project: String(r.project_id),
    origin: parseJson(r.origin_json),
    request_id: String(r.request_id),
    action: parseJson(r.action_json),
    state: String(r.state),
    at: Number(r.at),
    decided: r.decided ?? undefined,
    result: parseOptionalJson(r.result_json),
  }) as T

export const mapVault = <T>(r: SqlRow): T =>
  stripUndefined({
    id: String(r.id),
    name: String(r.name),
    branch: String(r.branch),
    remote: r.remote ?? undefined,
    projects: parseJson<string[]>(r.projects_json),
    writePrefixes: parseOptionalJson<string[]>(r.write_prefixes_json),
  }) as T

export const mapSkillSource = <T>(r: SqlRow): T =>
  ({
    id: String(r.id),
    name: String(r.name),
    remote: String(r.remote),
    branch: String(r.branch),
    subpath: String(r.subpath),
    commit: String(r.commit_sha),
    updated: Number(r.updated),
    skills: parseJson(r.skills_json),
  }) as T

export const mapSkillGrant = <T>(r: SqlRow): T =>
  ({
    source: String(r.source_id),
    slug: String(r.slug),
    revision: String(r.revision),
    machines: parseJson<string[]>(r.machines_json),
  }) as T

export const mapImBinding = <T>(r: SqlRow): T =>
  stripUndefined({
    id: String(r.id),
    topic: String(r.topic_id),
    project: String(r.project_id),
    bot: String(r.bot),
    chat: String(r.chat),
    actor: String(r.actor),
    group: Boolean(r.is_group),
    channel: r.channel ?? undefined,
  }) as T

export const mapImSource = <T>(r: SqlRow): T =>
  stripUndefined({
    id: String(r.id),
    project: String(r.project_id),
    topic: String(r.topic_id),
    binding: r.binding_id ?? undefined,
    name: String(r.name),
    kind: String(r.kind),
    mode: String(r.mode),
    file: String(r.file_path),
    repo: r.repo ?? undefined,
    instruction: r.instruction ?? undefined,
    reply: intToBool(r.reply),
  }) as T

export const mapImFire = <T>(r: SqlRow): T =>
  stripUndefined({
    id: String(r.id),
    source: String(r.source_id),
    project: String(r.project_id),
    topic: String(r.topic_id),
    code: r.code ?? undefined,
    event: String(r.event_id),
    digest: String(r.digest),
    at: Number(r.at),
    run: r.run_id ?? undefined,
  }) as T

export const mapImOutbox = <T>(r: SqlRow): T =>
  stripUndefined({
    id: String(r.id),
    state: String(r.state),
    binding: String(r.binding_id),
    at: Number(r.at),
    text: String(r.text),
    reply: r.reply_id ?? undefined,
    code: r.code ?? undefined,
    menu: r.menu_owner ?? undefined,
  }) as T

export const mapImReply = <T>(r: SqlRow): T =>
  stripUndefined({
    id: String(r.id),
    topic: String(r.topic_id),
    binding: String(r.binding_id),
    req: String(r.req_id),
    channel: String(r.channel),
    actor: String(r.actor),
    external: String(r.external_id),
    at: Number(r.at),
    alert: r.alert_id ?? undefined,
    answer: r.answer ?? undefined,
    complete: intToBool(r.complete),
  }) as T
