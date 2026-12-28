import type { Driver, DriverUpdatePlan, Machine } from '../contracts/api.ts'
import { ensure, required, uid } from '../contracts/errors.ts'
import type { DriverUpdateAttemptReceipt } from '../node/driver-updater.ts'
import { provider } from '../modules/identity/groups.ts'
import type { Hub } from './hub.ts'

export type DriverUpdateJobState = 'waiting_idle' | 'updating' | 'succeeded' | 'failed'

export type DriverUpdateJob = {
  id: string
  attemptId: string
  node: string
  driver: string
  adapter: string
  state: DriverUpdateJobState
  beforeVersion?: string
  targetVersion?: string
  afterVersion?: string
  planKey?: string
  method?: string
  startedAt: number
  updatedAt: number
  finishedAt?: number
  error?: string
  outputTail?: string
}

export type UpstreamEntry = { package?: string; version?: string; checkedAt?: number; error?: string }

export type AdapterMatrixSummary = {
  adapter: string
  label: string
  referenceVersion?: string
  source: 'npm' | 'fleet' | 'none'
  outdatedCount: number
  outdatedTargets: Array<{ node: string; driver: string }>
}

export type MatrixDriverCell = {
  driverId: string
  adapter: string
  label: string
  installed: boolean
  available: boolean
  version?: string
  referenceVersion?: string
  behind: boolean
  canUpgrade: boolean
  updatePlan?: DriverUpdatePlan
  job?: DriverUpdateJob
}

export type MatrixRow = {
  nodeId: string
  nodeName: string
  online: boolean
  platform: string
  version?: string
  drivers: Record<string, MatrixDriverCell>
}

export type DriverUpdatePolicy = {
  enabled: boolean
  windowStart: string
  windowEnd: string
  tz: string
  adapters: string[]
  updatedAt?: number
}

export type DriverUpdatesSnapshot = {
  upstream: Record<string, UpstreamEntry>
  adapters: AdapterMatrixSummary[]
  matrix: MatrixRow[]
  jobs: DriverUpdateJob[]
  policy: DriverUpdatePolicy
}

export type DriverUpdateManagerOptions = {
  fetchImpl?: typeof fetch
  upstreamTtlMs?: number
  upstreamTimeoutMs?: number
  idlePollMs?: number
  statusPollMs?: number
  policyCheckMs?: number
  enablePolicyTimer?: boolean
}

const KNOWN_ADAPTERS: ReadonlyArray<{ id: string; label: string; npmPackage?: string }> = [
  { id: 'codex', label: 'Codex', npmPackage: '@openai/codex' },
  { id: 'claude', label: 'Claude', npmPackage: '@anthropic-ai/claude-code' },
  { id: 'agy', label: 'Antigravity' },
  { id: 'dsh', label: 'DSH', npmPackage: '@deepseek-ai/dsh' },
]

const UPSTREAM_NS = 'driver-updates-upstream'
const POLICY_NS = 'driver-update-policy'
const JOBS_NS = 'driver-update-jobs'
const DEFAULT_UPSTREAM_TTL_MS = 6 * 60 * 60_000
const DEFAULT_UPSTREAM_TIMEOUT_MS = 8_000
const DEFAULT_IDLE_POLL_MS = 10_000
const DEFAULT_STATUS_POLL_MS = 2_000
const DEFAULT_POLICY_CHECK_MS = 5 * 60_000
const POLICY_FAILURE_COOLDOWN_MS = 6 * 60 * 60_000
const MAX_STORED_JOBS = 50
const CLOCK_RE = /^([01]\d|2[0-3]):([0-5]\d)$/

const DEFAULT_POLICY: DriverUpdatePolicy = {
  enabled: false,
  windowStart: '02:00',
  windowEnd: '06:00',
  tz: 'UTC',
  adapters: ['codex', 'claude', 'agy', 'dsh'],
}

type ParsedSemver = { major: number; minor: number; patch: number; prerelease: string[] }

export function parseSemver(raw: string | undefined): ParsedSemver | null {
  if (!raw) return null
  const m = /(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?/.exec(raw.trim())
  return m ? { major: Number(m[1]), minor: Number(m[2]), patch: Number(m[3]), prerelease: m[4] ? m[4].split('.') : [] } : null
}

export function compareSemver(a: string | undefined, b: string | undefined): number {
  const pa = parseSemver(a)
  const pb = parseSemver(b)
  if (!pa && !pb) return 0
  if (!pa) return -1
  if (!pb) return 1
  if (pa.major !== pb.major) return pa.major - pb.major
  if (pa.minor !== pb.minor) return pa.minor - pb.minor
  if (pa.patch !== pb.patch) return pa.patch - pb.patch
  if (!pa.prerelease.length && !pb.prerelease.length) return 0
  if (!pa.prerelease.length) return 1
  if (!pb.prerelease.length) return -1
  for (let i = 0; i < Math.max(pa.prerelease.length, pb.prerelease.length); i++) {
    const ia = pa.prerelease[i]
    const ib = pb.prerelease[i]
    if (ia === undefined) return -1
    if (ib === undefined) return 1
    if (ia === ib) continue
    const na = /^\d+$/.test(ia) ? Number(ia) : NaN
    const nb = /^\d+$/.test(ib) ? Number(ib) : NaN
    if (!Number.isNaN(na) && !Number.isNaN(nb)) return na - nb
    if (!Number.isNaN(na)) return -1
    if (!Number.isNaN(nb)) return 1
    return ia < ib ? -1 : 1
  }
  return 0
}

export const isVersionBehind = (installed: string | undefined, reference: string | undefined): boolean =>
  Boolean(parseSemver(installed) && parseSemver(reference) && compareSemver(installed, reference) < 0)

function parseClockMinutes(clock: string): number {
  const m = CLOCK_RE.exec(clock.trim())
  ensure(m, '时间格式需为 HH:MM', 400, 'INVALID_TIME')
  return Number(m[1]) * 60 + Number(m[2])
}

function validateTz(tz: string): string {
  const trimmed = required(tz, '时区', 128).trim()
  if (trimmed === 'UTC' || trimmed === 'GMT') return trimmed
  try {
    new Intl.DateTimeFormat('en-GB', { timeZone: trimmed })
    return trimmed
  } catch {
    ensure(false, '时区格式无效', 400, 'INVALID_TIMEZONE')
  }
}

export function isInPolicyWindow(policy: DriverUpdatePolicy, nowMs = Date.now()): boolean {
  if (!policy.enabled) return false
  const start = parseClockMinutes(policy.windowStart)
  const end = parseClockMinutes(policy.windowEnd)
  if (start === end) return true
  let cur: number
  if (policy.tz === 'UTC' || policy.tz === 'GMT') {
    const d = new Date(nowMs)
    cur = d.getUTCHours() * 60 + d.getUTCMinutes()
  } else {
    const parts = new Intl.DateTimeFormat('en-GB', { timeZone: policy.tz, hour: '2-digit', minute: '2-digit', hour12: false }).formatToParts(new Date(nowMs))
    cur = (Number(parts.find((p) => p.type === 'hour')?.value ?? '0') % 24) * 60 + Number(parts.find((p) => p.type === 'minute')?.value ?? '0')
  }
  return start < end ? cur >= start && cur < end : cur >= start || cur < end
}

function verifyActiveUpgrade(
  job: DriverUpdateJob,
  receipt: DriverUpdateAttemptReceipt,
  afterVersion: string | undefined,
): string | undefined {
  const before = job.beforeVersion
  const target = job.targetVersion
  const hasBefore = Boolean(parseSemver(before))
  const hasTarget = Boolean(parseSemver(target))
  const hasAfter = Boolean(parseSemver(afterVersion))
  const behindTarget = hasBefore && hasTarget && isVersionBehind(before, target)
  const upgraded = hasBefore && hasAfter && compareSemver(afterVersion, before) > 0
  const reachedTarget = hasTarget && hasAfter && compareSemver(afterVersion, target) >= 0

  if (receipt.fallbackUsed && !upgraded && !reachedTarget) {
    return `升级安装到了备用目录 (${receipt.fallbackUsed})，但当前生效二进制未升级${afterVersion ? `（仍为 ${afterVersion}）` : ''}，请检查执行路径配置`
  }
  if (behindTarget) {
    if (!hasAfter) {
      return `升级命令已退出，但重新探测当前生效二进制未返回新版本（升级前 ${before}，目标 ${target}），升级可能落到了未生效的影子路径`
    }
    if (!upgraded && !reachedTarget) {
      return `升级命令已退出，但当前生效二进制仍为 ${afterVersion}（目标 ${target}），升级可能落到了未生效的影子路径`
    }
  } else if (hasBefore && hasAfter && compareSemver(afterVersion, before) < 0) {
    return `升级后当前生效二进制版本异常回退（${before} -> ${afterVersion}）`
  } else if (!hasBefore && hasTarget && !hasAfter) {
    return `升级命令已退出，但未能确认当前生效二进制版本（目标 ${target}）`
  }
  return undefined
}

export class DriverUpdateManager {
  private hub: Hub
  private fetchImpl: typeof fetch
  private upstreamTtlMs: number
  private upstreamTimeoutMs: number
  private idlePollMs: number
  private statusPollMs: number
  private upstreamCache: Record<string, UpstreamEntry> | null = null
  private jobs = new Map<string, DriverUpdateJob>()
  private timers = new Map<string, NodeJS.Timeout>()
  private policyTimer?: NodeJS.Timeout
  private closed = false

  constructor(hub: Hub, opts: DriverUpdateManagerOptions = {}) {
    this.hub = hub
    this.fetchImpl = opts.fetchImpl ?? fetch
    this.upstreamTtlMs = opts.upstreamTtlMs ?? DEFAULT_UPSTREAM_TTL_MS
    this.upstreamTimeoutMs = opts.upstreamTimeoutMs ?? DEFAULT_UPSTREAM_TIMEOUT_MS
    this.idlePollMs = opts.idlePollMs ?? DEFAULT_IDLE_POLL_MS
    this.statusPollMs = opts.statusPollMs ?? DEFAULT_STATUS_POLL_MS

    const stored = this.hub.store.getMeta<DriverUpdateJob[]>(JOBS_NS, 'recent')
    if (Array.isArray(stored)) {
      for (const job of stored) {
        if (!job || typeof job.id !== 'string') continue
        this.jobs.set(job.id, job)
        if (job.state === 'waiting_idle' || job.state === 'updating') {
          this.scheduleJobPoll(job.id, job.state === 'waiting_idle' ? this.idlePollMs : this.statusPollMs)
        }
      }
    }

    if (opts.enablePolicyTimer !== false) {
      this.policyTimer = setInterval(() => void this.runPolicyTick().catch(() => {}), opts.policyCheckMs ?? DEFAULT_POLICY_CHECK_MS)
      this.policyTimer.unref()
    }
  }

  close(): void {
    this.closed = true
    if (this.policyTimer) {
      clearInterval(this.policyTimer)
      this.policyTimer = undefined
    }
    for (const timer of this.timers.values()) clearTimeout(timer)
    this.timers.clear()
  }

  getPolicy(): DriverUpdatePolicy {
    const saved = this.hub.store.getMeta<Partial<DriverUpdatePolicy>>(POLICY_NS, 'default')
    return {
      enabled: Boolean(saved?.enabled ?? DEFAULT_POLICY.enabled),
      windowStart: saved?.windowStart ?? DEFAULT_POLICY.windowStart,
      windowEnd: saved?.windowEnd ?? DEFAULT_POLICY.windowEnd,
      tz: saved?.tz ?? DEFAULT_POLICY.tz,
      adapters: Array.isArray(saved?.adapters) && saved.adapters.length ? saved.adapters : [...DEFAULT_POLICY.adapters],
      ...(saved?.updatedAt ? { updatedAt: saved.updatedAt } : {}),
    }
  }

  setPolicy(patch: Partial<DriverUpdatePolicy>): DriverUpdatePolicy {
    const cur = this.getPolicy()
    const windowStart = patch.windowStart !== undefined ? patch.windowStart.trim() : cur.windowStart
    const windowEnd = patch.windowEnd !== undefined ? patch.windowEnd.trim() : cur.windowEnd
    parseClockMinutes(windowStart)
    parseClockMinutes(windowEnd)
    const tz = patch.tz !== undefined ? validateTz(patch.tz) : cur.tz
    const validIds = new Set(KNOWN_ADAPTERS.map((a) => a.id))
    let adapters = cur.adapters
    if (patch.adapters !== undefined) {
      ensure(Array.isArray(patch.adapters), 'adapters 格式无效')
      adapters = [...new Set(patch.adapters.map((a) => String(a).trim()).filter((a) => validIds.has(a)))]
    }
    const next: DriverUpdatePolicy = {
      enabled: patch.enabled !== undefined ? Boolean(patch.enabled) : cur.enabled,
      windowStart,
      windowEnd,
      tz,
      adapters,
      updatedAt: Date.now(),
    }
    this.hub.store.write(() => this.hub.store.putMeta(POLICY_NS, 'default', next))
    this.hub.changed()
    return next
  }

  private persistJobs(): void {
    const sorted = this.listJobs()
    if (sorted.length > MAX_STORED_JOBS) {
      for (const job of sorted.slice(MAX_STORED_JOBS)) {
        if (job.state === 'succeeded' || job.state === 'failed') this.jobs.delete(job.id)
      }
    }
    try { this.hub.store.putMeta(JOBS_NS, 'recent', sorted.slice(0, MAX_STORED_JOBS)) } catch { /* store closing */ }
  }

  listJobs(): DriverUpdateJob[] {
    return [...this.jobs.values()].sort((a, b) => b.startedAt - a.startedAt)
  }

  async getUpstream(forceRefresh = false): Promise<Record<string, UpstreamEntry>> {
    const now = Date.now()
    if (!this.upstreamCache) {
      this.upstreamCache = this.hub.store.getMeta<Record<string, UpstreamEntry>>(UPSTREAM_NS, 'default') ?? {}
    }
    const needsFetch =
      forceRefresh ||
      KNOWN_ADAPTERS.some((a) => a.npmPackage && (!this.upstreamCache?.[a.id]?.checkedAt || now - this.upstreamCache[a.id]!.checkedAt! >= this.upstreamTtlMs))
    if (!needsFetch) return { ...this.upstreamCache }

    const next: Record<string, UpstreamEntry> = { ...this.upstreamCache }
    await Promise.all(
      KNOWN_ADAPTERS.map(async (adapter) => {
        if (!adapter.npmPackage) { next[adapter.id] = { checkedAt: now }; return }
        const prev = next[adapter.id]
        if (!forceRefresh && prev?.checkedAt && now - prev.checkedAt < this.upstreamTtlMs) return
        try {
          const res = await this.fetchImpl(`https://registry.npmjs.org/${encodeURIComponent(adapter.npmPackage)}/latest`, {
            headers: { accept: 'application/json' },
            signal: AbortSignal.timeout(this.upstreamTimeoutMs),
          })
          if (!res.ok) {
            next[adapter.id] = { package: adapter.npmPackage, version: prev?.version, checkedAt: now, error: `HTTP ${res.status}` }
            return
          }
          const data = (await res.json()) as { version?: unknown }
          const version = typeof data?.version === 'string' && parseSemver(data.version) ? data.version.trim() : prev?.version
          next[adapter.id] = { package: adapter.npmPackage, version, checkedAt: now }
        } catch (err) {
          next[adapter.id] = { package: adapter.npmPackage, version: prev?.version, checkedAt: now, error: err instanceof Error ? err.message : String(err) }
        }
      }),
    )

    this.upstreamCache = next
    try { this.hub.store.putMeta(UPSTREAM_NS, 'default', next) } catch { /* store closing */ }
    return { ...next }
  }

  private latestJobFor(nodeId: string, driverId: string): DriverUpdateJob | undefined {
    let best: DriverUpdateJob | undefined
    for (const job of this.jobs.values()) {
      if (job.node === nodeId && job.driver === driverId && (!best || job.startedAt > best.startedAt)) best = job
    }
    return best
  }

  async getSnapshot(opts: { refreshUpstream?: boolean } = {}): Promise<DriverUpdatesSnapshot> {
    const upstream = await this.getUpstream(Boolean(opts.refreshUpstream))
    const nodes: Machine[] = this.hub.state().nodes

    const fleetMax = new Map<string, string>()
    for (const node of nodes) {
      for (const drv of node.drivers) {
        if (!drv.version || !parseSemver(drv.version)) continue
        const adapterId = provider(drv)
        const cur = fleetMax.get(adapterId)
        if (!cur || compareSemver(drv.version, cur) > 0) fleetMax.set(adapterId, drv.version)
      }
    }

    const refByAdapter = new Map<string, { version?: string; source: 'npm' | 'fleet' | 'none' }>()
    const outdatedTargetsByAdapter = new Map<string, Array<{ node: string; driver: string }>>()
    for (const meta of KNOWN_ADAPTERS) {
      const upVer = upstream[meta.id]?.version
      const flVer = fleetMax.get(meta.id)
      const ref =
        meta.npmPackage && upVer && (!flVer || compareSemver(upVer, flVer) >= 0)
          ? { version: upVer, source: 'npm' as const }
          : flVer
            ? { version: flVer, source: 'fleet' as const }
            : upVer
              ? { version: upVer, source: 'npm' as const }
              : { source: 'none' as const }
      refByAdapter.set(meta.id, ref)
      outdatedTargetsByAdapter.set(meta.id, [])
    }

    const matrix: MatrixRow[] = nodes.map((node) => {
      const cells: Record<string, MatrixDriverCell> = {}
      const byAdapter = new Map<string, Driver>()
      for (const drv of node.drivers) {
        const adapterId = provider(drv)
        if (!byAdapter.has(adapterId)) byAdapter.set(adapterId, drv)
      }
      for (const meta of KNOWN_ADAPTERS) {
        const drv = byAdapter.get(meta.id)
        const ref = refByAdapter.get(meta.id)?.version
        const behind = Boolean(drv?.version && ref && isVersionBehind(drv.version, ref))
        const plan = drv?.updatePlan
        const canUpgrade = Boolean(drv && node.online && (plan ? plan.supported : true))
        const job = drv ? this.latestJobFor(node.id, drv.id) : undefined
        cells[meta.id] = {
          driverId: drv?.id ?? meta.id,
          adapter: meta.id,
          label: drv?.label ?? meta.label,
          installed: Boolean(drv && (drv.available !== false || drv.version)),
          available: Boolean(drv?.available),
          version: drv?.version,
          referenceVersion: ref,
          behind,
          canUpgrade,
          ...(plan ? { updatePlan: plan } : {}),
          ...(job ? { job } : {}),
        }
        if (behind && canUpgrade && drv) outdatedTargetsByAdapter.get(meta.id)!.push({ node: node.id, driver: drv.id })
      }
      return { nodeId: node.id, nodeName: node.name, online: node.online, platform: node.platform, version: node.version, drivers: cells }
    })

    const adapters: AdapterMatrixSummary[] = KNOWN_ADAPTERS.map((meta) => {
      const ref = refByAdapter.get(meta.id)!
      const targets = outdatedTargetsByAdapter.get(meta.id)!
      return {
        adapter: meta.id,
        label: meta.label,
        ...(ref.version ? { referenceVersion: ref.version } : {}),
        source: ref.source,
        outdatedCount: targets.length,
        outdatedTargets: targets,
      }
    })

    return { upstream, adapters, matrix, jobs: this.listJobs().slice(0, MAX_STORED_JOBS), policy: this.getPolicy() }
  }

  async checkUpdates(opts: { reprobe?: boolean } = {}): Promise<DriverUpdatesSnapshot & { reprobedNodes: string[] }> {
    const reprobedNodes: string[] = []
    if (opts.reprobe !== false && !this.hub.paused) {
      await Promise.all(
        [...this.hub.live.keys()].map(async (nodeId) => {
          try {
            await this.hub.query(nodeId, 'reprobe_drivers', '')
            reprobedNodes.push(nodeId)
          } catch { /* ignore individual node reprobe failure */ }
        }),
      )
    }
    return { ...(await this.getSnapshot({ refreshUpstream: true })), reprobedNodes }
  }

  private scheduleJobPoll(jobId: string, delayMs: number): void {
    if (this.closed) return
    const prev = this.timers.get(jobId)
    if (prev) clearTimeout(prev)
    const timer = setTimeout(() => {
      this.timers.delete(jobId)
      void this.pollJob(jobId)
    }, delayMs)
    timer.unref()
    this.timers.set(jobId, timer)
  }

  private referenceVersionFor(adapterId: string): string | undefined {
    const upstream = this.upstreamCache ?? this.hub.store.getMeta<Record<string, UpstreamEntry>>(UPSTREAM_NS, 'default') ?? {}
    const meta = KNOWN_ADAPTERS.find((a) => a.id === adapterId)
    const upVer = upstream[adapterId]?.version
    let flVer: string | undefined
    for (const node of this.hub.store.listMachines()) {
      for (const drv of node.drivers) {
        if (!drv.version || !parseSemver(drv.version) || provider(drv) !== adapterId) continue
        if (!flVer || compareSemver(drv.version, flVer) > 0) flVer = drv.version
      }
    }
    if (meta?.npmPackage && upVer && (!flVer || compareSemver(upVer, flVer) >= 0)) return upVer
    return flVer ?? upVer
  }

  private applyReceipt(job: DriverUpdateJob, receipt: DriverUpdateAttemptReceipt & { busy?: boolean }): boolean {
    const now = Date.now()
    job.updatedAt = now
    if (receipt.busy || receipt.status === 'busy') {
      job.state = 'waiting_idle'
      return false
    }
    job.method = receipt.method || job.method
    job.planKey = receipt.planKey || job.planKey
    if (receipt.status === 'running') {
      job.state = 'updating'
      return false
    }
    if (receipt.status === 'succeeded' || receipt.status === 'failed') {
      job.outputTail = receipt.outputTail
      job.finishedAt = receipt.finishedAt ?? now
      if (receipt.status === 'succeeded') {
        const afterVersion = receipt.afterVersion ?? job.afterVersion
        job.afterVersion = afterVersion
        const verificationError = verifyActiveUpgrade(job, receipt, afterVersion)
        if (verificationError) {
          job.state = 'failed'
          job.error = verificationError
        } else {
          job.state = 'succeeded'
          job.error = undefined
        }
      } else {
        job.state = 'failed'
        job.error = receipt.error || '升级失败'
      }
      return true
    }
    return false
  }

  private async dispatchRun(job: DriverUpdateJob): Promise<void> {
    if (this.closed) return
    if (this.hub.paused || !this.hub.live.has(job.node)) {
      job.state = 'waiting_idle'
      job.updatedAt = Date.now()
      this.persistJobs()
      this.scheduleJobPoll(job.id, this.idlePollMs)
      return
    }
    try {
      const receipt = (await this.hub.query(
        job.node,
        'driver_update_run',
        JSON.stringify({
          attemptId: job.attemptId,
          driver: job.driver,
          ...(job.planKey ? { planKey: job.planKey } : {}),
          ...(job.beforeVersion ? { beforeVersion: job.beforeVersion } : {}),
        }),
      )) as DriverUpdateAttemptReceipt & { busy?: boolean }
      const done = this.applyReceipt(job, receipt)
      this.persistJobs()
      this.hub.changed()
      if (!done) this.scheduleJobPoll(job.id, job.state === 'waiting_idle' ? this.idlePollMs : this.statusPollMs)
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      if (!this.hub.live.has(job.node) || /离线|未响应|断开/.test(message)) {
        job.state = 'waiting_idle'
        job.updatedAt = Date.now()
        this.persistJobs()
        this.scheduleJobPoll(job.id, this.idlePollMs)
      } else {
        job.state = 'failed'
        job.error = message
        job.updatedAt = job.finishedAt = Date.now()
        this.persistJobs()
        this.hub.changed()
      }
    }
  }

  private async pollJob(jobId: string): Promise<void> {
    if (this.closed) return
    const job = this.jobs.get(jobId)
    if (!job || job.state === 'succeeded' || job.state === 'failed') return
    if (job.state === 'waiting_idle') {
      await this.dispatchRun(job)
      return
    }
    if (this.hub.paused || !this.hub.live.has(job.node)) {
      this.scheduleJobPoll(job.id, this.statusPollMs)
      return
    }
    try {
      const receipt = (await this.hub.query(job.node, 'driver_update_status', JSON.stringify({ attemptId: job.attemptId }))) as
        | (DriverUpdateAttemptReceipt & { busy?: boolean })
        | { attemptId: string; status: 'unknown' }
      if (receipt.status === 'unknown') {
        if (Date.now() - job.startedAt > 10 * 60_000) {
          job.state = 'failed'
          job.error = '未在执行节点找到升级回执'
          job.updatedAt = job.finishedAt = Date.now()
          this.persistJobs()
          this.hub.changed()
          return
        }
        this.scheduleJobPoll(job.id, this.statusPollMs)
        return
      }
      const done = this.applyReceipt(job, receipt)
      this.persistJobs()
      if (done) this.hub.changed()
      else this.scheduleJobPoll(job.id, this.statusPollMs)
    } catch {
      this.scheduleJobPoll(job.id, this.statusPollMs)
    }
  }

  async runUpdates(targets: Array<{ node: string; driver: string }>): Promise<DriverUpdateJob[]> {
    ensure(Array.isArray(targets) && targets.length > 0 && targets.length <= 64, '请选择要升级的目标机器和工具', 400)
    const started: DriverUpdateJob[] = []
    const seen = new Set<string>()
    for (const target of targets) {
      const nodeId = required(target?.node, '机器')
      const driverId = required(target?.driver, '工具')
      const pairKey = `${nodeId}\0${driverId}`
      if (seen.has(pairKey)) continue
      seen.add(pairKey)

      const machine = this.hub.store.needMachine(nodeId)
      const drv = machine.drivers.find((d) => d.id === driverId)
      ensure(drv, `机器 ${machine.name} 没有工具 ${driverId}`, 404)

      const existingActive = [...this.jobs.values()].find(
        (j) => j.node === nodeId && j.driver === driverId && (j.state === 'waiting_idle' || j.state === 'updating'),
      )
      if (existingActive) { started.push(existingActive); continue }

      const now = Date.now()
      const adapterId = provider(drv)
      const targetVersion = this.referenceVersionFor(adapterId)
      const job: DriverUpdateJob = {
        id: uid(),
        attemptId: uid(),
        node: nodeId,
        driver: driverId,
        adapter: adapterId,
        state: 'waiting_idle',
        beforeVersion: drv.version,
        ...(targetVersion ? { targetVersion } : {}),
        planKey: drv.updatePlan?.key,
        method: drv.updatePlan?.method,
        startedAt: now,
        updatedAt: now,
      }
      this.jobs.set(job.id, job)
      started.push(job)
    }

    this.persistJobs()
    await Promise.all(started.map((job) => (job.state === 'waiting_idle' ? this.dispatchRun(job) : Promise.resolve())))
    return started.map((j) => ({ ...j }))
  }

  async runPolicyTick(nowMs = Date.now()): Promise<DriverUpdateJob[]> {
    if (this.closed || this.hub.paused) return []
    const policy = this.getPolicy()
    if (!policy.enabled || !isInPolicyWindow(policy, nowMs)) return []
    const snap = await this.getSnapshot({ refreshUpstream: false })
    const allowed = new Set(policy.adapters)
    const targets: Array<{ node: string; driver: string }> = []
    for (const adapter of snap.adapters) {
      if (!allowed.has(adapter.adapter)) continue
      for (const target of adapter.outdatedTargets) {
        const prev = this.latestJobFor(target.node, target.driver)
        const curVer = snap.matrix.find((r) => r.nodeId === target.node)?.drivers[adapter.adapter]?.version
        if (
          prev?.state === 'failed' &&
          prev.beforeVersion === curVer &&
          nowMs - (prev.finishedAt ?? prev.updatedAt) < POLICY_FAILURE_COOLDOWN_MS
        ) {
          continue
        }
        targets.push(target)
      }
    }
    return targets.length ? this.runUpdates(targets) : []
  }
}
