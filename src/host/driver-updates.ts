import type { Driver, DriverUpdatePlan, Machine } from '../contracts/api.ts'
import { ensure, required, uid } from '../contracts/errors.ts'
import type { DriverUpdateAttemptReceipt } from '../node/driver-updater.ts'
import { checkUpdate, type Operation } from '../modules/operations/index.ts'
import { provider } from '../modules/identity/groups.ts'
import type { Hub } from './hub.ts'

export type DriverUpdateJobState = 'waiting_idle' | 'updating' | 'succeeded' | 'failed'

type Target = {
  node: string
  driver: string
}

type Upstream = Record<string, UpstreamEntry>

export type DriverUpdateJob = Target & {
  id: string
  attemptId: string
  operationId?: string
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

export type UpstreamEntry = {
  package?: string
  version?: string
  checkedAt?: number
  error?: string
}

export type AdapterMatrixSummary = {
  adapter: string
  label: string
  referenceVersion?: string
  source: 'npm' | 'fleet' | 'none'
  outdatedCount: number
  outdatedTargets: Target[]
}

export type MatrixDriverCell = {
  driverId: string
  adapter: string
  label: string
  installed: boolean
  available: boolean
  version?: string
  resolvedPath?: string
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
  upstream: Upstream
  checkedAt?: number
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
  private upstreamCache?: Upstream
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
      adapters: Array.isArray(saved?.adapters) ? saved.adapters : [...DEFAULT_POLICY.adapters],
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

  private persistJobs(changed?: DriverUpdateJob): void {
    if (this.closed) return
    const store = this.hub.store
    const kept = this.listJobs().filter((job, index) => {
      if (index < MAX_STORED_JOBS || job.state === 'waiting_idle' || job.state === 'updating') {
        return true
      }
      this.jobs.delete(job.id)
      return false
    })
    try {
      store.write(() => {
        store.putMeta(JOBS_NS, 'recent', kept)
        if (!changed?.operationId) return
        const op = store.getOperation<Operation>(changed.operationId)
        if (!op) return
        const state =
          changed.state === 'succeeded' ? 'completed' : changed.state === 'failed' ? 'failed' : 'running'
        store.putOperation({
          ...op,
          decided: op.decided ?? Date.now(),
          state,
          result: {
            state,
            update_state: changed.state,
            ...(changed.afterVersion ? { after_version: changed.afterVersion } : {}),
            ...(changed.state === 'failed' && changed.error ? { error: changed.error } : {}),
          },
        })
      })
    } catch {
      /* store closing */
    }
  }

  listJobs(): DriverUpdateJob[] {
    return [...this.jobs.values()].sort((a, b) => b.startedAt - a.startedAt)
  }

  private cachedUpstream(): Upstream {
    if (!this.upstreamCache) {
      this.upstreamCache = this.hub.store.getMeta<Upstream>(UPSTREAM_NS, 'default') ?? {}
    }
    return this.upstreamCache
  }

  async getUpstream(forceRefresh = false): Promise<Upstream> {
    const now = Date.now()
    const next: Upstream = { ...this.cachedUpstream() }
    const allFresh = KNOWN_ADAPTERS.every(
      (adapter) => !adapter.npmPackage || now - (next[adapter.id]?.checkedAt ?? 0) < this.upstreamTtlMs,
    )
    if (!forceRefresh && allFresh) return next
    await Promise.all(
      KNOWN_ADAPTERS.map(async (adapter) => {
        if (!adapter.npmPackage) {
          next[adapter.id] = { checkedAt: now }
          return
        }
        const prev = next[adapter.id]
        if (!forceRefresh && prev?.checkedAt && now - prev.checkedAt < this.upstreamTtlMs) return
        try {
          const res = await this.fetchImpl(
            `https://registry.npmjs.org/${encodeURIComponent(adapter.npmPackage)}/latest`,
            {
              headers: { accept: 'application/json' },
              signal: AbortSignal.timeout(this.upstreamTimeoutMs),
            },
          )
          if (!res.ok) throw new Error(`HTTP ${res.status}`)
          const { version } = (await res.json()) as { version?: unknown }
          ensure(typeof version === 'string' && parseSemver(version), '上游没有返回有效版本')
          next[adapter.id] = { package: adapter.npmPackage, version: version.trim(), checkedAt: now }
        } catch (err) {
          next[adapter.id] = {
            package: adapter.npmPackage,
            version: prev?.version,
            checkedAt: now,
            error: err instanceof Error ? err.message : String(err),
          }
        }
      }),
    )

    this.upstreamCache = next
    try { this.hub.store.putMeta(UPSTREAM_NS, 'default', next) } catch { /* store closing */ }
    return { ...next }
  }

  // MCP reads never refresh the registry or use versions from other projects.
  cachedVersion(adapter: string): string | undefined {
    return this.cachedUpstream()[adapter]?.version
  }

  canAutoUpdate(
    node: string,
    update: { driver: string; adapter: string; before: string; target?: string },
  ): boolean {
    const policy = this.getPolicy()
    const { adapter, before, target, driver } = update
    const entry = this.cachedUpstream()[adapter]
    const now = Date.now()
    const primaryDriver = this.hub.store.needMachine(node).drivers.find((d) => provider(d) === adapter)
    const upstreamFresh = Boolean(!entry?.error && entry?.checkedAt && now - entry.checkedAt < this.upstreamTtlMs)
    return (
      isInPolicyWindow(policy, now) &&
      policy.adapters.includes(adapter) &&
      isVersionBehind(before, target) &&
      primaryDriver?.id === driver &&
      upstreamFresh &&
      !this.coolingDown(node, driver, before, now)
    )
  }

  private coolingDown(node: string, driver: string, version: string | undefined, now: number): boolean {
    const prev = this.latestJobFor(node, driver)
    return (
      prev?.state === 'failed' &&
      prev.beforeVersion === version &&
      now - (prev.finishedAt ?? prev.updatedAt) < POLICY_FAILURE_COOLDOWN_MS
    )
  }

  latestJobFor(nodeId: string, driverId: string): DriverUpdateJob | undefined {
    let best: DriverUpdateJob | undefined
    for (const job of this.jobs.values()) {
      if (job.node === nodeId && job.driver === driverId && (!best || job.startedAt > best.startedAt)) {
        best = job
      }
    }
    return best
  }

  private reference(
    adapter: string,
    nodes: Machine[],
    upstream: Upstream,
  ): Pick<AdapterMatrixSummary, 'source' | 'referenceVersion'> {
    const npm = upstream[adapter]?.version
    let fleet: string | undefined
    for (const node of nodes) {
      for (const drv of node.drivers) {
        if (provider(drv) === adapter && compareSemver(drv.version, fleet) > 0) {
          fleet = drv.version
        }
      }
    }
    const hasNpmPackage = KNOWN_ADAPTERS.some((a) => a.id === adapter && a.npmPackage)
    if (npm && (!fleet || (hasNpmPackage && compareSemver(npm, fleet) >= 0))) {
      return { source: 'npm', referenceVersion: npm }
    }
    return fleet ? { source: 'fleet', referenceVersion: fleet } : { source: 'none' }
  }

  async getSnapshot(opts: { refreshUpstream?: boolean } = {}): Promise<DriverUpdatesSnapshot> {
    const upstream = await this.getUpstream(Boolean(opts.refreshUpstream))
    const nodes = this.hub.state().nodes
    const adapters: AdapterMatrixSummary[] = KNOWN_ADAPTERS.map(({ id, label }) => ({
      adapter: id,
      label,
      ...this.reference(id, nodes, upstream),
      outdatedCount: 0,
      outdatedTargets: [],
    }))
    const matrix: MatrixRow[] = nodes.map((node) => {
      const drivers: Record<string, MatrixDriverCell> = {}
      for (const summary of adapters) {
        const { adapter, referenceVersion } = summary
        const drv = node.drivers.find((d) => provider(d) === adapter)
        const behind = isVersionBehind(drv?.version, referenceVersion)
        const canUpgrade = Boolean(drv && node.online && (drv.updatePlan?.supported ?? true))
        drivers[adapter] = {
          driverId: drv?.id ?? adapter,
          adapter,
          label: drv?.label ?? summary.label,
          installed: Boolean(drv && (drv.available !== false || drv.version)),
          available: Boolean(drv?.available),
          version: drv?.version,
          ...(drv?.resolvedPath ? { resolvedPath: drv.resolvedPath } : {}),
          referenceVersion,
          behind,
          canUpgrade,
          ...(drv?.updatePlan ? { updatePlan: drv.updatePlan } : {}),
          ...(drv ? { job: this.latestJobFor(node.id, drv.id) } : {}),
        }
        if (behind && canUpgrade && drv) {
          summary.outdatedTargets.push({ node: node.id, driver: drv.id })
          summary.outdatedCount = summary.outdatedTargets.length
        }
      }
      return {
        nodeId: node.id,
        nodeName: node.name,
        online: node.online,
        platform: node.platform,
        version: node.version,
        drivers,
      }
    })
    const checkedAt = Object.values(upstream).reduce<number | undefined>(
      (max, e) => (typeof e?.checkedAt === 'number' && Number.isFinite(e.checkedAt) ? Math.max(max ?? -Infinity, e.checkedAt) : max),
      undefined,
    )
    return {
      upstream,
      ...(checkedAt !== undefined ? { checkedAt } : {}),
      adapters,
      matrix,
      jobs: this.listJobs().slice(0, MAX_STORED_JOBS),
      policy: this.getPolicy(),
    }
  }

  async checkUpdates(opts: { reprobe?: boolean } = {}): Promise<DriverUpdatesSnapshot & { reprobedNodes: string[] }> {
    const reprobedNodes: string[] = []
    let updatedMachine = false
    if (opts.reprobe !== false && !this.hub.paused) {
      const isDriver = (d: unknown): d is Driver =>
        Boolean(d && typeof d === 'object' && typeof (d as Driver).id === 'string' && typeof (d as Driver).label === 'string')
      await Promise.all(
        [...this.hub.live.keys()].map(async (nodeId) => {
          try {
            const drivers = await this.hub.query(nodeId, 'reprobe_drivers', '')
            if (Array.isArray(drivers) && drivers.length > 0 && drivers.every(isDriver) && !this.closed) {
              const latest = this.hub.store.getMachine(nodeId)
              if (latest) {
                this.hub.store.putMachine({ ...latest, drivers })
                updatedMachine = true
              }
            }
            reprobedNodes.push(nodeId)
          } catch { /* ignore individual node reprobe failure */ }
        }),
      )
    }
    if (updatedMachine && !this.closed) this.hub.changed()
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

  private applyReceipt(job: DriverUpdateJob, receipt: DriverUpdateAttemptReceipt & { busy?: boolean }): boolean {
    const now = Date.now()
    const receiptMismatch =
      receipt.attemptId !== job.attemptId ||
      receipt.driver !== job.driver ||
      receipt.planKey !== job.planKey ||
      receipt.method !== job.method
    if (job.operationId && receiptMismatch) {
      job.state = 'failed'
      job.error = '升级回执与授权方案不匹配'
      job.updatedAt = now
      job.finishedAt = now
      return true
    }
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
        const targetUnconfirmed =
          job.operationId && (!parseSemver(afterVersion) || isVersionBehind(afterVersion, job.targetVersion))
        const verificationError =
          verifyActiveUpgrade(job, receipt, afterVersion) ??
          (targetUnconfirmed ? '复检未确认目标版本生效' : undefined)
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
    if (!job.operationId && (this.hub.paused || !this.hub.live.has(job.node))) {
      job.state = 'waiting_idle'
      job.updatedAt = Date.now()
      this.persistJobs(job)
      this.scheduleJobPoll(job.id, this.idlePollMs)
      return
    }
    try {
      if (job.operationId) {
        const op = this.hub.store.needOperation<Operation>(job.operationId)
        const { machine_id, update } = checkUpdate(this.hub, this, op)
        ensure(
          op.state === 'running' &&
            machine_id === job.node &&
            update.driver === job.driver &&
            update.key === job.planKey,
          '升级申请已变化。',
          409,
        )
        // If Host exits after sending, recover by receipt ID alone.
        job.state = 'updating'
        this.persistJobs(job)
      }
      const { attemptId, driver, planKey, beforeVersion } = job
      const receipt = (await this.hub.query(
        job.node,
        'driver_update_run',
        JSON.stringify({ attemptId, driver, planKey, beforeVersion }),
      )) as DriverUpdateAttemptReceipt & { busy?: boolean }
      const done = this.applyReceipt(job, receipt)
      this.persistJobs(job)
      this.hub.changed()
      if (!done) {
        this.scheduleJobPoll(job.id, job.state === 'waiting_idle' ? this.idlePollMs : this.statusPollMs)
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      if (job.operationId && /离线|未响应|断开/.test(message)) {
        // An uncertain transport result permits receipt polling, never another install.
        job.state = 'updating'
        this.persistJobs(job)
        this.scheduleJobPoll(job.id, this.statusPollMs)
      } else if (!job.operationId && (!this.hub.live.has(job.node) || /离线|未响应|断开/.test(message))) {
        job.state = 'waiting_idle'
        job.updatedAt = Date.now()
        this.persistJobs(job)
        this.scheduleJobPoll(job.id, this.idlePollMs)
      } else {
        const now = Date.now()
        job.state = 'failed'
        job.error = message
        job.updatedAt = now
        job.finishedAt = now
        this.persistJobs(job)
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
          this.persistJobs(job)
          this.hub.changed()
          return
        }
        this.scheduleJobPoll(job.id, this.statusPollMs)
        return
      }
      const done = this.applyReceipt(job, receipt)
      this.persistJobs(job)
      if (done) this.hub.changed()
      else this.scheduleJobPoll(job.id, this.statusPollMs)
    } catch {
      this.scheduleJobPoll(job.id, this.statusPollMs)
    }
  }

  async runUpdates(targets: Target[], operationId?: string): Promise<DriverUpdateJob[]> {
    ensure(Array.isArray(targets) && targets.length > 0 && targets.length <= 64, '请选择要升级的目标机器和工具', 400)
    ensure(!this.closed && (!operationId || targets.length === 1), '升级任务无效。', 409)
    const started: DriverUpdateJob[] = []
    const created: DriverUpdateJob[] = []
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
      ensure(!operationId || !existingActive, '该工具已经有升级任务。', 409)
      if (existingActive) {
        started.push(existingActive)
        continue
      }

      const now = Date.now()
      const adapterId = provider(drv)
      const targetVersion = operationId
        ? this.cachedVersion(adapterId)
        : this.reference(adapterId, this.hub.store.listMachines(), this.cachedUpstream()).referenceVersion
      const job: DriverUpdateJob = {
        id: uid(),
        attemptId: uid(),
        ...(operationId ? { operationId } : {}),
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
      created.push(job)
      started.push(job)
    }

    for (const job of created) this.jobs.set(job.id, job)
    this.persistJobs(operationId ? created[0] : undefined)
    await Promise.all(created.map((job) => this.dispatchRun(job)))
    return started.map((j) => ({ ...j }))
  }

  async runPolicyTick(nowMs = Date.now()): Promise<DriverUpdateJob[]> {
    if (this.closed || this.hub.paused) return []
    const policy = this.getPolicy()
    if (!policy.enabled || !isInPolicyWindow(policy, nowMs)) return []
    const snap = await this.getSnapshot({ refreshUpstream: false })
    const allowed = new Set(policy.adapters)
    const targets: Target[] = []
    for (const adapter of snap.adapters) {
      if (!allowed.has(adapter.adapter)) continue
      for (const target of adapter.outdatedTargets) {
        const cell = snap.matrix.find((r) => r.nodeId === target.node)?.drivers[adapter.adapter]
        if (cell?.updatePlan?.method === 'custom-override') continue
        if (this.coolingDown(target.node, target.driver, cell?.version, nowMs)) continue
        targets.push(target)
      }
    }
    return targets.length ? this.runUpdates(targets) : []
  }
}
