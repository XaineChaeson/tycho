// Only upstream discovery and timers are ephemeral. The ledger owns approvals and
// attempts, while the original node owns installer execution and completion evidence.
import { matchesRepairReport, freshRepairReport, planMatchesAction, taskConsentValid, type RepairScopeLedger } from './executor-repair-scope.ts';
import { repairTarget } from './executor-repair.ts';
import {
  createLedgerHelperTrustStore,
  DEFAULT_ASSIST_TTL_MS,
  isAssistStillValid,
  runAssistedPrelude,
} from './executor-assist.ts';
import { scrubSecrets } from './run-diagnostics.ts';
import { ADAPTERS } from '../adapters/all.ts';
import type { NodeExecutorReport, NodeUpdateExecutorResult } from '../shared/node-protocol.ts';
import {
  EXECUTOR_UPDATE_HISTORY_MAX,
  EXECUTOR_UPDATE_OUTPUT_MAX_CHARS,
  cliReference,
  inMaintenanceWindow,
  installationsOverlap,
  versionOf,
  isLikelyManualUpdate,
  isVersionBehind,
  jobKey,
  normalizeExecutorAutoUpdatePolicy,
  slotKey,
  type ExecutorAutoUpdatePolicy,
  type ExecutorFleetStatus,
  type ExecutorJobAssistMeta,
  type ExecutorJobRepairMeta,
  type ExecutorRepairChannel,
  type ExecutorUpdateJobView,
  type ExecutorUpdateTrigger,
  type UpstreamVersionInfo,
} from '../shared/executor-updates.ts';
import { ulid } from './ids.ts';
import { AttemptInProgressError, DegradedError, RepairRequestConflictError } from './errors.ts';
import { NodeAway, NodeCommandTimeout } from './node-delivery.ts';
import type { Ledger } from './ledger.ts';
import type { Machines } from './machines.ts';
import type { Nodes } from './nodes.ts';
import type { Notify } from './notify.ts';

const DEFAULT_UPSTREAM_TTL_HOURS = 6; // 6h in-memory TTL
const UPSTREAM_TIMEOUT_MS = 8_000;
const IDLE_POLL_MS = 10_000;
const DEFAULT_SCHEDULER_TICK_MINUTES = 15; // 15m check cadence
const UPDATE_COMMAND_TIMEOUT_SLACK_MS = 30_000;
const DEFAULT_UPDATE_NODE_TIMEOUT_MS = 300_000;
export const MAX_AUTO_STATUS_QUERIES = 2;

interface UpstreamSource {
  source: string;
  url: string;
  parse: (body: string) => string | null;
}

const npmLatest = (pkg: string): UpstreamSource => ({
  source: `npm:${pkg}`,
  url: `https://registry.npmjs.org/${encodeURIComponent(pkg)}/latest`,
  parse: (body) => {
    const parsed = JSON.parse(body) as { version?: unknown };
    return typeof parsed.version === 'string' && parsed.version.trim() !== '' ? parsed.version.trim() : null;
  },
});

const UPSTREAM_SOURCES: Record<string, UpstreamSource> = Object.fromEntries(
  Object.entries(ADAPTERS).flatMap(([executor, adapter]) => adapter.upstreamNpmPackage
    ? [[executor, npmLatest(adapter.upstreamNpmPackage)]] : []),
);

export interface ExecutorUpdatesOptions {
  ledger: RepairScopeLedger & Pick<Ledger, 'executorUpdateJobs' | 'saveExecutorUpdateJobs' | 'executorAutoUpdatePolicy' | 'setExecutorAutoUpdatePolicy' | 'listActiveRunsMeta' | 'composerMachines' | 'dispatchConditions' | 'getRestore'> & Partial<Pick<Ledger, 'jobWatermark' | 'noteJobWatermark' | 'scopePaused'>>;
  machines: Pick<Machines, 'list'>;
  nodes: Pick<Nodes, 'connected' | 'reportedExecutors' | 'reportedRuns' | 'send' | 'noteExecutors'>;
  notify?: Pick<Notify, 'executorUpdated'>;
  onChanged?: () => void;
  onJobFinished?: (job: ExecutorUpdateJobView, report?: NodeExecutorReport) => void;
  fetch?: typeof fetch;
  now?: () => number;
  log?: (line: string) => void;
  upstreamTtlHours?: () => number;
  schedulerTickMinutes?: () => number;
  nodeTimeoutMs?: () => number;
}

export function createExecutorUpdates({
  ledger,
  machines,
  nodes,
  notify,
  onChanged,
  onJobFinished,
  fetch: doFetch = fetch,
  now = Date.now,
  log = (line) => console.error(line),
  upstreamTtlHours = () => DEFAULT_UPSTREAM_TTL_HOURS,
  schedulerTickMinutes = () => DEFAULT_SCHEDULER_TICK_MINUTES,
  nodeTimeoutMs = () => DEFAULT_UPDATE_NODE_TIMEOUT_MS,
}: ExecutorUpdatesOptions) {
  const upstream = new Map<string, UpstreamVersionInfo>();
  const activeBySlot = new Map<string, ExecutorUpdateJobView>();
  const activeByKey = new Map<string, ExecutorUpdateJobView>();
  const history = ledger.executorUpdateJobs();

  const permanentMachines = () => machines.list().filter((m) => m.poolId === undefined && !m.ephemeral && m.leftAt === undefined);
  const slotOf = (job: Pick<ExecutorUpdateJobView, 'machine_id' | 'machine_uid' | 'executor'>): string =>
    job.machine_uid ? slotKey(job.machine_uid, job.executor) : jobKey(job.machine_id, job.executor);

  function rebuildMaps(items: readonly ExecutorUpdateJobView[]): void {
    activeBySlot.clear();
    activeByKey.clear();
    const liveUids = new Map(permanentMachines().map((m) => [m.id, m.uid]));
    for (const item of [...items].reverse()) {
      activeBySlot.set(slotOf(item), item);
      const liveUid = liveUids.get(item.machine_id);
      if (liveUid === undefined || !item.machine_uid || item.machine_uid === liveUid) {
        activeByKey.set(jobKey(item.machine_id, item.executor), item);
      }
    }
  }

  for (const job of history) {
    if (job.state === 'updating') {
      job.state = 'reconciling';
      job.wait_reason = job.plan ? 'receipt' : 'legacy';
    }
  }
  rebuildMaps(history);

  const inFlight = new Map<string, Promise<void>>();
  let upstreamInFlight: Promise<void> | null = null;
  let lastAutoCheckAt = 0;
  let idleTimer: NodeJS.Timeout | undefined;
  let schedulerTimer: NodeJS.Timeout | undefined;
  let started = false;
  let stopped = false;

  const isoNow = (): string => new Date(now()).toISOString();

  function recordJob(job: ExecutorUpdateJobView): void {
    const next = [job, ...history.filter((item) => item.id !== job.id)];
    let completed = 0;
    const retired: ExecutorUpdateJobView[] = [];
    const retained = next.filter(item => {
      if (!item.finished_at || ++completed <= EXECUTOR_UPDATE_HISTORY_MAX) return true;
      retired.push(item);
      return false;
    });
    // Persist to ledger first; only update in-memory state after durable commit succeeds.
    ledger.saveExecutorUpdateJobs(retained, retired);
    history.splice(0, history.length, ...retained);
    rebuildMaps(retained);
  }

  type HostBlock = ExecutorFleetStatus['admission']['host_block'];

  function hostBlock(): HostBlock {
    try {
      const dispatch = ledger.dispatchConditions();
      if (stopped || dispatch.degraded || dispatch.paused === null) return 'unavailable';
      if (dispatch.recovering) return 'recovering';
      return ledger.getRestore() ? 'restore_pending' : null;
    } catch {
      return 'unavailable';
    }
  }

  // Immediately terminate unfinished jobs whose machine registration (uid or nodeId) no longer
  // matches any live permanent registration so re-registered machines never deadlock their slot.
  function reconcileRegistrations(): void {
    if (stopped || hostBlock()) return;
    const live = new Map(permanentMachines().map((m) => [m.id, m]));
    for (const job of [...history]) {
      if (job.finished_at) continue;
      const m = live.get(job.machine_id);
      if (!m || (job.machine_uid && m.uid !== job.machine_uid) || (job.node_id && m.nodeId !== job.node_id)) {
        recordJob({
          ...job,
          state: 'failed',
          wait_reason: 'changed',
          termination_reason: 'registration_changed',
          error: '机器登记已变化，原尝试已终止，请针对当前登记重新检查',
          finished_at: isoNow(),
        });
      }
    }
  }

  function updateFacts(targets: ReturnType<typeof permanentMachines>) {
    let block = hostBlock();
    const busy = new Map<string, Set<string>>();
    const assigned = new Map<string, string>();
    function occupy(id: string, executor: string) {
      const held = busy.get(id) ?? new Set<string>();
      held.add(executor);
      busy.set(id, held);
    }
    const unknown = new Map<string, Set<string>>();
    function addUnknown(machineId: string, runId: string) {
      const runs = unknown.get(machineId) ?? new Set<string>();
      runs.add(runId);
      unknown.set(machineId, runs);
    }
    try {
      if (block !== 'unavailable') {
        for (const run of ledger.listActiveRunsMeta(true)) {
          if (!run.machine_id) continue;
          if (run.state === 'unknown') addUnknown(run.machine_id, run.id);
          else {
            const executor = typeof run.executor === 'string' ? run.executor : '';
            occupy(run.machine_id, executor);
            assigned.set(jobKey(run.machine_id, run.id), executor);
          }
        }
      }
    } catch {
      block = 'unavailable';
    }
    for (const machine of targets) {
      if (!nodes.connected(machine.id)) continue;
      for (const run of nodes.reportedRuns(machine.id)) {
        if (run.alive === null) addUnknown(machine.id, run.run_id);
        if (run.alive === true) occupy(machine.id, assigned.get(jobKey(machine.id, run.run_id)) ?? '');
      }
    }
    const admission = {
      host_block: block,
      unverified_by_machine: Object.fromEntries(targets.flatMap(({ id }) => {
        const count = unknown.get(id)?.size;
        return count ? [[id, count] as const] : [];
      })),
    };
    return { admission, busy };
  }

  function trimOutput(text: string | undefined): string | null {
    if (!text) return null;
    const trimmed = scrubSecrets(text.trim());
    if (!trimmed) return null;
    if (trimmed.length <= EXECUTOR_UPDATE_OUTPUT_MAX_CHARS) return trimmed;
    return `…${trimmed.slice(-EXECUTOR_UPDATE_OUTPUT_MAX_CHARS)}`;
  }

  async function refreshUpstream(force = false): Promise<Record<string, UpstreamVersionInfo>> {
    const nowMs = now();
    const upstreamTtlMs = Math.max(1, Math.floor(upstreamTtlHours())) * 60 * 60 * 1000;
    const stale = force || Object.keys(UPSTREAM_SOURCES).some((exec) => {
      const cached = upstream.get(exec);
      return !cached || (nowMs - Date.parse(cached.checked_at)) > upstreamTtlMs;
    });
    if (!stale) return Object.fromEntries(upstream.entries());

    if (upstreamInFlight) {
      await upstreamInFlight;
      return Object.fromEntries(upstream.entries());
    }

    upstreamInFlight = (async () => {
      await Promise.all(Object.entries(UPSTREAM_SOURCES).map(async ([executor, spec]) => {
        const checkedAt = isoNow();
        try {
          const response = await doFetch(spec.url, {
            headers: { accept: 'application/json' },
            signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
          });
          if (!response.ok) {
            const prev = upstream.get(executor);
            upstream.set(executor, {
              executor,
              latest: prev?.latest ?? null,
              source: spec.source,
              checked_at: checkedAt,
              error: `查询上游版本失败（HTTP ${response.status}）`,
            });
            return;
          }
          const latest = spec.parse(await response.text());
          upstream.set(executor, {
            executor,
            latest,
            source: spec.source,
            checked_at: checkedAt,
            error: latest ? null : '上游返回中未找到版本号',
          });
        } catch (err) {
          const prev = upstream.get(executor);
          upstream.set(executor, {
            executor,
            latest: prev?.latest ?? null,
            source: spec.source,
            checked_at: checkedAt,
            error: `无法访问上游源（${err instanceof Error ? err.message : String(err)}）`,
          });
        }
      }));
      onChanged?.();
    })().finally(() => {
      upstreamInFlight = null;
    });

    await upstreamInFlight;
    return Object.fromEntries(upstream.entries());
  }

  function ensureIdleTimer(): void {
    if (idleTimer || stopped) return;
    const hasWaiting = [...activeBySlot.values()].some((job) => !job.finished_at);
    if (!hasWaiting) return;
    idleTimer = setTimeout(() => {
      idleTimer = undefined;
      void pumpWaitingJobs();
    }, IDLE_POLL_MS);
    idleTimer.unref();
  }

  type Job = ExecutorUpdateJobView;
  function wait(job: Job, reason: Job['wait_reason'], blocker?: string) {
    const state = job.state === 'waiting_idle' ? 'waiting_idle' : 'reconciling';
    if (state !== job.state || reason !== job.wait_reason || blocker !== job.blocker) {
      recordJob({
        ...job,
        state,
        wait_reason: reason,
        blocker,
        ...(job.install_project && reason !== 'occupied' && { install_report_at: null }),
      });
    }
  }

  const currentStatus = (job: Job) => nodes.reportedExecutors(job.machine_id)?.executors.find((item) => item.executor === job.executor);

  function occupied(job: Job, facts: ReturnType<typeof updateFacts>): string | undefined {
    const report = nodes.reportedExecutors(job.machine_id);
    for (const executor of facts.busy.get(job.machine_id) ?? []) {
      const plan = report?.executors.find((item) => item.executor === executor)?.update_plan;
      if (executor === job.executor || installationsOverlap(job.plan, plan)) return executor;
    }
    for (const other of activeBySlot.values()) {
      if (other.id !== job.id && other.machine_id === job.machine_id && !other.finished_at
        && other.state !== 'waiting_idle' && installationsOverlap(job.plan, other.plan)) return other.executor;
    }
    return;
  }

  async function executeJob(
    job: Job,
    facts: ReturnType<typeof updateFacts>,
    options: { manualCheck?: boolean } = {},
  ): Promise<void> {
    const machine = permanentMachines().find((item) => item.id === job.machine_id);
    const checking = job.state !== 'waiting_idle';
    const failChanged = (reason: Job['termination_reason'] = 'registration_changed') => recordJob({
      ...job,
      state: 'failed',
      wait_reason: 'changed',
      termination_reason: reason,
      error: reason === 'revoked' ? '原任务或登录授权已变，未下发，请重新核对'
        : reason === 'registration_changed' ? '机器登记已变化，原尝试已终止，请针对当前登记重新检查'
        : '机器安装方式或版本已变化，请重新检查',
      finished_at: isoNow(),
    });
    if (!machine || (job.machine_uid && machine.uid !== job.machine_uid) || (job.node_id && machine.nodeId !== job.node_id)) {
      return failChanged('registration_changed');
    }

    if (!checking && !taskConsentValid(ledger, job, machine)) return failChanged('revoked');
    const assisted = job.channel === 'assisted_ssh' && job.assist !== undefined;
    if ((!assisted || checking) && !nodes.connected(machine.id)) {
      // Offline polls must never increment sent_status_queries.
      return wait(job, 'offline');
    }

    const current = currentStatus(job);
    const isRepairMode = job.repair?.mode === 'repair';
    if (checking) {
      if (!job.plan || !job.attempt_id) return wait(job, 'legacy');
      if (!options.manualCheck && (job.sent_status_queries ?? 0) >= MAX_AUTO_STATUS_QUERIES) return;
    } else {
      if (!assisted) {
        if (facts.admission.unverified_by_machine[machine.id]) return wait(job, 'unknown');
        if (!current) return wait(job, 'unknown');
        if (current.update_supported === false || current.update_plan?.key !== job.plan?.key) return failChanged();
        if (job.install_project && (!planMatchesAction(current, isRepairMode, !job.repair?.intent_digest) || !repairTarget(ledger, job.install_project, machine.uid, job.executor, { allowAnyAdapter: true }))) {
          return failChanged();
        }
        if (job.target_version) {
          if (!current.installed || current.update_supported !== true || !current.version || !versionOf(current.version)) return failChanged();
          if (!isVersionBehind(current.version, job.target_version)) {
            recordJob({ ...job, state: 'succeeded', updated: false, after_version: current.version, finished_at: isoNow() });
            return;
          }
        }
        if (current.version !== job.before_version) return failChanged();
      }
      if (job.trigger === 'auto') {
        const policy = ledger.executorAutoUpdatePolicy();
        if (!policy.enabled || !policy.executors[job.executor]) return failChanged();
        if (!inMaintenanceWindow(policy, new Date(now()))) return;
      }
      const blocker = occupied(job, facts);
      if (blocker !== undefined) return wait(job, blocker ? 'occupied' : 'unknown', blocker || undefined);
    }

    // A backup taken just before the send must derive the same attempt on restore.
    const attempt = (job.attempt ?? 0) + 1;
    const nextQueries = checking ? (job.sent_status_queries ?? 0) + 1 : (job.sent_status_queries ?? 0);
    const running: Job = checking
      ? { ...job, sent_status_queries: nextQueries, wait_reason: job.wait_reason === 'offline' ? 'receipt' : job.wait_reason }
      : {
        ...job,
        state: 'updating',
        attempt,
        attempt_id: `${job.id}-${attempt}`,
        sent_status_queries: nextQueries,
        wait_reason: undefined,
        blocker: undefined,
      };
    recordJob(running);

    const trustStore = ledger.jobWatermark && ledger.noteJobWatermark
      ? createLedgerHelperTrustStore({ jobWatermark: ledger.jobWatermark, noteJobWatermark: ledger.noteJobWatermark })
      : { list: () => [], save: () => {} };
    const registrationStillValid = () => {
      if (stopped || hostBlock()) return false;
      const latest = permanentMachines().find((m) => m.id === machine.id);
      if (!latest || (job.machine_uid && latest.uid !== job.machine_uid) || (job.node_id && latest.nodeId !== job.node_id)) return false;
      if (!checking && !taskConsentValid(ledger, job, latest)) return false;
      if (!checking && !assisted && job.repair?.intent_digest
        && !matchesRepairReport(ledger, job, nodes.reportedExecutors(latest.id), isRepairMode)) return false;
      if (job.install_project && !repairTarget(ledger, job.install_project, latest.uid, job.executor, { allowAnyAdapter: true })) return false;
      return true;
    };
    const deliveryValid = assisted
      ? () => registrationStillValid() && isAssistStillValid({ ledger, machines, trustStore, job: running, now })
      : registrationStillValid;

    if (assisted && !checking) {
      const prelude = await runAssistedPrelude({
        nodes,
        job: running,
        valid: deliveryValid,
        probeTimeoutMs: UPDATE_COMMAND_TIMEOUT_SLACK_MS,
      });
      if (stopped || activeBySlot.get(slotOf(running))?.attempt_id !== running.attempt_id) return;
      if (prelude.status === 'failed') {
        recordJob({ ...running, state: 'failed', termination_reason: prelude.reason, error: trimOutput(prelude.error) ?? '受控 SSH/SFTP 协助失败', finished_at: isoNow() });
        return;
      }
      if (prelude.status === 'reconcile') return wait(running, prelude.reason);
      if (prelude.status === 'probed') {
        const done: Job = {
          ...running,
          state: 'succeeded',
          method: 'readonly-probe',
          after_version: prelude.afterVersion,
          updated: false,
          error: null,
          finished_at: isoNow(),
        };
        recordJob(done);
        if (prelude.report) { nodes.noteExecutors(machine.id, prelude.report); onChanged?.(); }
        onJobFinished?.(done, prelude.report);
        return;
      }
    }

    const timeoutMs = Math.max(30_000, Math.floor(nodeTimeoutMs()));
    let raw: NodeUpdateExecutorResult | undefined;
    try {
      raw = await nodes.send(
        machine.id,
        job.plan ? {
          kind: checking ? 'executor_update_status' : 'apply_executor_update',
          mode: isRepairMode ? 'repair' : job.install_project ? 'install' : 'update',
          channel: job.channel ?? 'direct',
          ...(job.install_project && !isRepairMode && { install: true as const }),
          ...(isRepairMode && { repair: true as const }),
          ...(job.assist?.authorized_ttl_ms ? { authorized_ttl_ms: job.assist.authorized_ttl_ms } : {}),
          executor: job.executor,
          node_id: machine.nodeId,
          attempt_id: running.attempt_id!,
          plan_key: job.plan.key,
          before_version: job.before_version,
          target_version: job.target_version,
          timeout_ms: timeoutMs,
        } : { kind: 'update_executor', executor: job.executor, timeout_ms: timeoutMs },
        checking ? UPDATE_COMMAND_TIMEOUT_SLACK_MS : timeoutMs + UPDATE_COMMAND_TIMEOUT_SLACK_MS,
        checking ? registrationStillValid : deliveryValid,
      ) as NodeUpdateExecutorResult;
    } catch (error) {
      if (stopped) return;
      if (!checking && (error instanceof NodeAway || error instanceof NodeCommandTimeout) && error.phase === 'queued') {
        recordJob({
          ...running,
          state: 'failed',
          wait_reason: 'changed',
          termination_reason: 'revoked',
          error: '命令下发前机器登记或授权已变化，未向节点派发',
          finished_at: isoNow(),
        });
        return;
      }
      if (!job.plan && error instanceof Error && error.message.includes('不认识的命令')) {
        recordJob({ ...running, state: 'unsupported', error: '请等待节点客户端升级', finished_at: isoNow() });
        return;
      }
      return wait(running, job.plan ? 'receipt' : 'legacy');
    }
    if (stopped || activeBySlot.get(slotOf(running))?.attempt_id !== running.attempt_id) return;
    const original = permanentMachines().find((m) => m.id === machine.id);
    if (!original || (job.machine_uid && original.uid !== job.machine_uid) || (job.node_id && original.nodeId !== job.node_id)) {
      return failChanged('registration_changed');
    }
    if (!raw || raw.executor !== job.executor || typeof raw.ok !== 'boolean'
      || (job.plan && (raw.attempt_id !== running.attempt_id || raw.plan_key !== job.plan.key
        || raw.before_version !== job.before_version))) return wait(running, job.plan ? 'receipt' : 'legacy');
    if (raw.pending) return wait(running, raw.manual_check ? 'unknown' : 'receipt');
    if (raw.busy && !raw.ok && !raw.updated && !(assisted && raw.method === 'not-started')) {
      recordJob({ ...running, state: 'waiting_idle', wait_reason: 'occupied', blocker: raw.blocker });
      return;
    }
    const after = typeof raw.after_version === 'string' ? raw.after_version : null;
    if (raw.ok && job.plan && (raw.method !== job.plan.method || !after || !versionOf(after)
      || (job.target_version && isVersionBehind(after, job.target_version)))) return wait(running, 'receipt');
    const unsupported = raw.method === 'unsupported' || raw.method === 'disabled';
    const done: Job = {
      ...running,
      ...(job.install_project && !checking && job.install_report_at !== null && raw.ok && raw.updated === true
        && raw.report?.at && nodes.connected(machine.id) && { install_report_at: raw.report.at }),
      state: raw.ok ? 'succeeded' : unsupported ? 'unsupported' : 'failed',
      wait_reason: undefined,
      blocker: undefined,
      ...(raw.method === 'not-started' ? { termination_reason: 'not_started' as const } : {}),
      method: raw.method,
      after_version: after,
      updated: raw.ok && raw.updated === true,
      error: raw.ok ? null : trimOutput(raw.error) ?? '更新失败',
      output: trimOutput(raw.output),
      finished_at: isoNow(),
    };
    recordJob(done);
    // Job progress already publishes through the ledger. A probe can also change project eligibility.
    if (raw.report) {
      nodes.noteExecutors(machine.id, raw.report);
      onChanged?.();
    }
    onJobFinished?.(done, raw.report);
    if (done.updated && job.trigger === 'auto') notify?.executorUpdated(machine.id, job.executor, done.before_version, after);
  }

  function launch(job: Job, facts: ReturnType<typeof updateFacts>, options: { manualCheck?: boolean } = {}) {
    if (stopped || facts.admission.host_block || inFlight.has(job.id)) return;
    const pending = executeJob(job, facts, options).catch((error: unknown) => {
      log(`无法核对执行器升级：${String(error)}`);
    }).finally(() => {
      inFlight.delete(job.id);
      ensureIdleTimer();
    });
    if (activeBySlot.get(slotOf(job))?.state !== 'waiting_idle') inFlight.set(job.id, pending);
  }

  async function pumpWaitingJobs(): Promise<void> {
    if (stopped) return;
    reconcileRegistrations();
    const waiting = [...activeBySlot.values()].filter((job) => !job.finished_at);
    if (waiting.length) {
      const facts = updateFacts(permanentMachines());
      for (const job of waiting) launch(job, facts);
    }
    ensureIdleTimer();
    await Promise.all(inFlight.values());
  }

  async function queryOriginal(machineId: string): Promise<void> {
    if (stopped) return;
    reconcileRegistrations();
    const all = permanentMachines();
    const machine = all.find((m) => m.id === machineId);
    if (!machine || !nodes.connected(machine.id)) return;
    const facts = updateFacts(all);
    if (facts.admission.host_block) return;
    for (const job of activeBySlot.values()) {
      if (job.finished_at || job.state !== 'reconciling') continue;
      if (job.machine_id !== machine.id || (job.machine_uid && job.machine_uid !== machine.uid)) continue;
      launch(job, facts, { manualCheck: true });
    }
    await Promise.all(inFlight.values());
  }

  function triggerUpdate(input: {
    executor: string;
    machineIds?: string[];
    trigger?: ExecutorUpdateTrigger;
    outdatedOnly?: boolean;
    expectedVersion?: unknown;
    approvals?: unknown;
    installRequest?: unknown;
    repair?: boolean;
    repairMeta?: ExecutorJobRepairMeta;
    channel?: ExecutorRepairChannel;
    assist?: ExecutorJobAssistMeta;
    authorizedTtlMs?: number;
    rejectIfActive?: boolean;
  }): ExecutorUpdateJobView[] {
    const executor = input.executor.trim();
    if (!executor) return [];
    const trigger: ExecutorUpdateTrigger = input.trigger ?? 'manual';
    const allMachines = permanentMachines();
    const facts = updateFacts(allMachines);
    const block = facts.admission.host_block;
    if (block) {
      if (trigger === 'auto') return [];
      throw new DegradedError({
        recovering: '主机正在恢复清点，请稍后再升级。',
        restore_pending: '备份恢复待确认，请先在系统页完成核对。',
        unavailable: '主机暂时无法核对轮次，请稍后再试。',
      }[block]);
    }
    reconcileRegistrations();
    const selected = input.machineIds === undefined ? null : new Set(input.machineIds);
    const outdatedOnly = input.outdatedOnly === true || (!selected && trigger === 'manual');
    const reference = cliReference(upstream.get(executor)?.latest, allMachines.map((machine) =>
      nodes.reportedExecutors(machine.id)?.executors.find((item) => item.executor === executor && item.installed)?.version,
    )).ref;
    if (input.expectedVersion !== undefined && input.expectedVersion !== reference) return [];
    const assisted = input.channel === 'assisted_ssh' && input.assist !== undefined;
    let installProject: string | undefined;
    let approvedMode: 'install' | 'repair' | undefined;
    const targetIds = allMachines.filter((machine) => {
      if (selected && !selected.has(machine.id)) return false;
      if (!assisted && (!nodes.connected(machine.id) || facts.admission.unverified_by_machine[machine.id])) return false;
      if (assisted && !nodes.connected(input.assist!.helper_machine_id)) return false;
      const report = nodes.reportedExecutors(machine.id);
      if (input.repairMeta && !assisted && !freshRepairReport(ledger, report?.at)) return false;
      const status = report?.executors.find((item) => item.executor === executor);
      if (input.approvals !== undefined) {
        const approved = Array.isArray(input.approvals) && input.approvals[input.machineIds?.indexOf(machine.id) ?? -1];
        if (!Array.isArray(approved) || approved[0] !== machine.uid) return false;
        if ((!assisted || status !== undefined) && (approved[1] !== status?.version || approved[2] !== (status?.update_plan?.key ?? null))) return false;
        if (approved[3] === 'install' || approved[3] === 'repair') {
          const project = approved[4];
          const isRepair = approved[3] === 'repair' || input.repair === true;
          const allowedState = (assisted && !status) || planMatchesAction(status, isRepair, !input.repairMeta);
          if (typeof project !== 'string' || !project || trigger !== 'manual' || input.machineIds?.length !== 1
            || outdatedOnly || !allowedState || !repairTarget(ledger, project, machine.uid, executor, { allowAnyAdapter: true })) return false;
          installProject = project;
          approvedMode = isRepair ? 'repair' : 'install';
          return true;
        }
      }
      if (status?.installed === false) return false;
      if (outdatedOnly) {
        return status?.installed && status.update_supported === true
          && isVersionBehind(status.version, reference);
      }
      if (!selected && !status?.installed) return false;
      if (status?.update_supported === false) return false;
      if (trigger === 'auto' && status?.update_supported === undefined && isLikelyManualUpdate(executor, status?.path)) return false;
      return (selected && trigger === 'manual') || activeBySlot.get(slotKey(machine.uid, executor))?.state !== 'unsupported';
    }).map((machine) => machine.id);

    const reqId = typeof input.installRequest === 'string' && /^[a-f0-9]{32}$/.test(input.installRequest)
      ? input.installRequest
      : undefined;
    const queued: ExecutorUpdateJobView[] = [];
    for (const machineId of targetIds) {
      const machine = allMachines.find((item) => item.id === machineId)!;
      const slot = slotKey(machine.uid, executor);
      const jobMode = approvedMode ?? (input.repair ? 'repair' : installProject ? 'install' : 'update');
      const effectiveProject = installProject ?? input.repairMeta?.project_id ?? undefined;
      const expectedPlanKey = Array.isArray(input.approvals) && Array.isArray(input.approvals[input.machineIds?.indexOf(machineId) ?? -1])
        ? input.approvals[input.machineIds?.indexOf(machineId) ?? -1][2]
        : undefined;
      const sameReq = (j: ExecutorUpdateJobView) => reqId !== undefined
        && j.install_request === reqId
        && j.machine_uid === machine.uid
        && j.executor === executor
        && j.install_project === effectiveProject
        && (j.channel ?? 'direct') === (input.channel ?? 'direct')
        && (expectedPlanKey === undefined || j.plan?.key === expectedPlanKey)
        && (!input.rejectIfActive || (
          j.mode === jobMode
          && typeof j.repair?.intent_digest === 'string'
          && j.repair.intent_digest === input.repairMeta?.intent_digest
        ));
      if (input.rejectIfActive && reqId) {
        const byReq = history.find((j) => j.install_request === reqId);
        if (byReq) {
          if (sameReq(byReq)) {
            queued.push(byReq);
            continue;
          }
          throw new RepairRequestConflictError(`请求编号 ${reqId} 与既有修复请求的规范意图不一致或无法核验，已拒绝复用`);
        }
      }
      const existing = activeBySlot.get(slot);
      if (existing && !existing.finished_at) {
        if (sameReq(existing)) {
          queued.push(existing);
          continue;
        }
        if (input.rejectIfActive) {
          throw new AttemptInProgressError(`机器 ${machineId} 上的 ${executor} 已有进行中的安装或修复尝试（${existing.id}）`);
        }
        queued.push(existing);
        continue;
      }
      const status = nodes.reportedExecutors(machineId)?.executors.find((e) => e.executor === executor);
      const assistMeta = input.assist
        ? { ...input.assist, authorized_ttl_ms: input.authorizedTtlMs ?? input.assist.authorized_ttl_ms ?? DEFAULT_ASSIST_TTL_MS }
        : undefined;
      const repairMeta: ExecutorJobRepairMeta | undefined = input.repairMeta
        ?? (approvedMode
          ? {
            mode: approvedMode,
            project_id: effectiveProject ?? null,
            task_id: null,
            task_revision: null,
            report_at: nodes.reportedExecutors(machineId)?.at ?? isoNow(),
          }
          : undefined);
      const job: ExecutorUpdateJobView = {
        mode: jobMode,
        ...(effectiveProject && { install_project: effectiveProject }),
        ...(effectiveProject && reqId && { install_request: reqId }),
        ...(repairMeta && { repair: repairMeta }),
        ...(assistMeta && { assist: assistMeta, authorized_ttl_ms: assistMeta.authorized_ttl_ms }),
        channel: input.channel ?? 'direct',
        sent_status_queries: 0,
        machine_uid: machine.uid,
        node_id: machine.nodeId,
        plan: status?.update_plan ?? (assistMeta ? { key: assistMeta.plan, method: 'assisted-ssh', resources: null } : undefined),
        id: ulid(),
        machine_id: machineId,
        executor,
        trigger,
        ...(outdatedOnly && reference ? { target_version: reference } : {}),
        state: 'waiting_idle',
        method: status?.update_plan?.method ?? (assistMeta ? 'assisted-ssh' : null),
        before_version: status?.version ?? null,
        after_version: null,
        updated: false,
        error: null,
        output: null,
        started_at: isoNow(),
        finished_at: null,
      };
      recordJob(job);
      queued.push(job);
      launch(job, facts);
    }
    return queued;
  }

  async function runScheduledPass(): Promise<void> {
    if (hostBlock()) return;
    const policy = ledger.executorAutoUpdatePolicy();
    if (!policy.enabled) return;
    if (!inMaintenanceWindow(policy, new Date(now()))) return;
    const intervalMs = policy.intervalHours * 60 * 60 * 1000;
    if (lastAutoCheckAt > 0 && (now() - lastAutoCheckAt) < intervalMs) return;
    lastAutoCheckAt = now();

    const enabledExecutors = Object.entries(policy.executors)
      .filter(([, on]) => on)
      .map(([exec]) => exec);
    if (enabledExecutors.length === 0) return;

    await refreshUpstream(true);

    const allMachines = permanentMachines();
    for (const executor of enabledExecutors) {
      const installedVersions: (string | null)[] = [];
      for (const m of allMachines) {
        const status = nodes.reportedExecutors(m.id)?.executors.find((e) => e.executor === executor);
        if (status?.installed) installedVersions.push(status.version);
      }
      const upstreamLatest = upstream.get(executor)?.latest ?? null;
      const reference = cliReference(upstreamLatest, installedVersions).ref;
      if (!reference) continue;

      const outdatedMachines = allMachines
        .filter((m) => {
          if (!nodes.connected(m.id)) return false;
          const status = nodes.reportedExecutors(m.id)?.executors.find((e) => e.executor === executor);
          return status?.installed === true && isVersionBehind(status.version, reference);
        })
        .map((m) => m.id);

      if (outdatedMachines.length > 0) {
        log(`定时 CLI 更新：为 ${executor} 排队更新 ${outdatedMachines.length} 台落后机器（目标版本 ${reference}）`);
        triggerUpdate({ executor, machineIds: outdatedMachines, trigger: 'auto', outdatedOnly: true });
      }
    }
  }

  function status(): ExecutorFleetStatus {
    rebuildMaps(history);
    return {
      policy: ledger.executorAutoUpdatePolicy(),
      upstream: Object.fromEntries(upstream.entries()),
      jobs: [...history],
      active_by_key: Object.fromEntries(activeByKey.entries()),
      active_by_slot: Object.fromEntries(activeBySlot.entries()),
      admission: updateFacts(permanentMachines()).admission,
    };
  }

  function setPolicy(raw: unknown): ExecutorAutoUpdatePolicy {
    const normalized = normalizeExecutorAutoUpdatePolicy(raw);
    const saved = ledger.setExecutorAutoUpdatePolicy(normalized);
    onChanged?.();
    return saved;
  }

  function start(): void {
    if (started) return;
    started = true;
    stopped = false;
    ensureIdleTimer();
    void refreshUpstream(false).catch(() => {});
    const tickMs = Math.max(1, Math.floor(schedulerTickMinutes())) * 60 * 1000;
    schedulerTimer = setInterval(() => {
      void runScheduledPass().catch((err: unknown) => log(`定时检查 CLI 更新失败：${String(err)}`));
    }, tickMs);
    schedulerTimer.unref();
  }

  function stop(): void {
    stopped = true;
    started = false;
    if (idleTimer) {
      clearTimeout(idleTimer);
      idleTimer = undefined;
    }
    if (schedulerTimer) {
      clearInterval(schedulerTimer);
      schedulerTimer = undefined;
    }
  }

  return {
    status,
    refreshUpstream,
    triggerUpdate,
    queryOriginal,
    reconcileRegistrations,
    setPolicy,
    pumpWaitingJobs,
    runScheduledPass,
    start,
    stop,
  };
}

export type ExecutorUpdates = ReturnType<typeof createExecutorUpdates>;
