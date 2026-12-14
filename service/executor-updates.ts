// Only upstream discovery and timers are ephemeral. The ledger owns approvals and
// attempts, while the original node owns installer execution and completion evidence.
import { confirmAssistance, helperAllowed, recoveryPreview } from './worker-assist.ts';
import { stillAllowed } from './worker-install.ts';
import { scrubSecrets } from './run-diagnostics.ts';
import { ADAPTERS } from '../adapters/all.ts';
import type { NodeUpdateExecutorResult } from '../shared/node-protocol.ts';
import {
  EXECUTOR_UPDATE_HISTORY_MAX,
  EXECUTOR_UPDATE_OUTPUT_MAX_CHARS,
  workerInstallable, workerRepairable,
  cliReference,
  inMaintenanceWindow,
  installationsOverlap,
  versionOf,
  isLikelyManualUpdate,
  isVersionBehind,
  jobKey,
  normalizeExecutorAutoUpdatePolicy,
  type ExecutorAutoUpdatePolicy,
  type ExecutorFleetStatus,
  type ExecutorUpdateJobView,
  type ExecutorUpdateTrigger,
  type UpstreamVersionInfo,
} from '../shared/executor-updates.ts';
import { ulid } from './ids.ts';
import { DegradedError } from './errors.ts';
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
  ledger: Ledger;
  machines: Pick<Machines, 'list'>;
  nodes: Pick<Nodes, 'connected' | 'reportedExecutors' | 'reportedRuns' | 'send' | 'noteExecutors'>;
  notify?: Pick<Notify, 'executorUpdated'>;
  onChanged?: () => void;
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
  fetch: doFetch = fetch,
  now = Date.now,
  log = (line) => console.error(line),
  upstreamTtlHours = () => DEFAULT_UPSTREAM_TTL_HOURS,
  schedulerTickMinutes = () => DEFAULT_SCHEDULER_TICK_MINUTES,
  nodeTimeoutMs = () => DEFAULT_UPDATE_NODE_TIMEOUT_MS,
}: ExecutorUpdatesOptions) {
  const upstream = new Map<string, UpstreamVersionInfo>();
  const activeByKey = new Map<string, ExecutorUpdateJobView>();
  const history = ledger.executorUpdateJobs();
  for (const job of [...history].reverse()) {
    if (job.state === 'updating') {
      job.state = 'reconciling';
      job.wait_reason = job.plan ? 'receipt' : 'legacy';
    }
    activeByKey.set(jobKey(job.machine_id, job.executor), job);
  }
  const inFlight = new Map<string, Promise<void>>();
  let upstreamInFlight: Promise<void> | null = null;
  let lastAutoCheckAt = 0;
  let idleTimer: NodeJS.Timeout | undefined;
  let schedulerTimer: NodeJS.Timeout | undefined;
  let started = false;
  let stopped = false;

  const isoNow = (): string => new Date(now()).toISOString();

  function recordJob(job: ExecutorUpdateJobView): void {
    const next = [job, ...history.filter(item => item.id !== job.id)];
    let completed = 0;
    const retained = next.filter(item => !item.finished_at || ++completed <= EXECUTOR_UPDATE_HISTORY_MAX);
    const consent = job.worker_install;
    if (consent) ledger.transaction(() => {
      ledger.saveExecutorUpdateJobs(retained);
      ledger.noteAction('worker.recovery',{actor:'service'},consent.task ? {taskId:consent.task} : {},{
        project_id:consent.project,revision:consent.revision,machine_uid:job.machine_uid,helper_uid:job.assist?.uid,
        job_id:job.id,attempt_id:job.attempt_id,executor:job.executor,method:job.assist?.action ?? job.method,
        state:job.state,reason:job.wait_reason,queries:job.queries,
      });
    });
    else ledger.saveExecutorUpdateJobs(retained);
    history.splice(0, history.length, ...retained);
    activeByKey.clear();
    for (const item of [...retained].reverse()) activeByKey.set(jobKey(item.machine_id, item.executor), item);
    onChanged?.();
  }

  const permanentMachines = () => machines.list().filter(m => m.poolId === undefined && !m.ephemeral && m.leftAt === undefined);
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

  const canPoll = (job: Job) => !job.finished_at && (!job.worker_install || (job.queries ?? 0) < 3);

  function ensureIdleTimer(): void {
    if (idleTimer || stopped) return;
    const hasWaiting = [...activeByKey.values()].some(canPoll);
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
    if (job.worker_install && state === 'reconciling') {
      const queries = (job.queries ?? 0) + 1;
      return recordJob({ ...job, state, queries, wait_reason: queries >= 3 ? 'unknown' : reason });
    }
    if (state !== job.state || reason !== job.wait_reason || blocker !== job.blocker) {
      recordJob({ ...job, state, wait_reason: reason, blocker });
    }
  }

  const currentStatus = (job: Job) => nodes.reportedExecutors(job.machine_id)?.executors.find(item => item.executor === job.executor);

  function occupied(job: Job, facts: ReturnType<typeof updateFacts>): string | undefined {
    const report = nodes.reportedExecutors(job.machine_id);
    for (const executor of facts.busy.get(job.machine_id) ?? []) {
      const plan = report?.executors.find(item => item.executor === executor)?.update_plan;
      if (executor === job.executor || installationsOverlap(job.plan, plan)) return executor;
    }
    for (const other of activeByKey.values()) {
      if (other.id !== job.id && other.machine_id === job.machine_id && !other.finished_at &&
          other.state !== 'waiting_idle' && installationsOverlap(job.plan, other.plan)) return other.executor;
    }
    return;
  }

  async function executeJob(job: Job, facts: ReturnType<typeof updateFacts>): Promise<void> {
    const machine = permanentMachines().find(item => item.id === job.machine_id);
    const checking = job.state !== 'waiting_idle';
    const changed = () => {
      if (checking) return wait(job, 'changed');
      recordJob({ ...job, state: 'failed', wait_reason: 'changed', error: '机器登记、安装方式或版本已变化，请重新检查', finished_at: isoNow() });
    };
    const diagnostic = job.assist?.action === 'check';
    if (checking && diagnostic) {
      recordJob({...job,state:'failed',error:'协助核对中断，请查看原机最新报告',finished_at:isoNow()});
      return;
    }
    const authorized = () => {
      const live = ledger.getMachine(job.machine_id);
      return !!live && live.uid === job.machine_uid && live.nodeId === job.node_id && !hostBlock() &&
        !!job.worker_install && now() < Date.parse(job.started_at)+600_000 &&
        stillAllowed(ledger,live,job.executor,job.worker_install) &&
        (!job.assist || helperAllowed(ledger,nodes,job.assist,live.uid,now()));
    };
    if (!checking && job.worker_install && !authorized()) return changed();
    if (!machine || machine.uid !== job.machine_uid || machine.nodeId !== job.node_id) return changed();
    if (!nodes.connected(machine.id)) return wait(job, 'offline');
    const current = currentStatus(job);
    if (checking) {
      if (!job.plan || !job.attempt_id) return wait(job, 'legacy');
    } else {
      if (facts.admission.unverified_by_machine[machine.id]) return wait(job, 'unknown');
      if (!current) return wait(job, 'unknown');
      if (!diagnostic && (current.update_supported === false || current.update_plan?.key !== job.plan?.key)) return changed();
      if (job.worker_install && !diagnostic && !workerInstallable(current) && !workerRepairable(current)) return changed();
      if (job.target_version) {
        if (!current.installed || current.update_supported !== true || !current.version || !versionOf(current.version)) return changed();
        if (!isVersionBehind(current.version, job.target_version)) {
          recordJob({ ...job, state: 'succeeded', updated: false, after_version: current.version, finished_at: isoNow() });
          return;
        }
      }
      if (current.version !== job.before_version) return changed();
      if (job.trigger === 'auto') {
        const policy = ledger.executorAutoUpdatePolicy();
        if (!policy.enabled || !policy.executors[job.executor]) return changed();
        if (!inMaintenanceWindow(policy, new Date(now()))) return;
      }
      const blocker = occupied(job, facts);
      if (blocker !== undefined) return wait(job, blocker ? 'occupied' : 'unknown', blocker || undefined);
    }

    // A backup taken just before the send must derive the same attempt on restore.
    const attempt = (job.attempt ?? 0) + 1;
    const running: Job = checking ? job : { ...job, state: 'updating', attempt, attempt_id: job.id + '-' + attempt,
      wait_reason: undefined, blocker: undefined };
    if (!checking) recordJob(running);
    const timeoutMs = Math.max(30_000, Math.floor(nodeTimeoutMs()));
    if (!checking && job.assist) {
      try {
        await confirmAssistance(nodes,running,authorized);
        if (diagnostic) {
          const raw = await nodes.send(machine.id,{kind:'probe'},timeoutMs,authorized);
          if (!authorized() || !nodes.noteExecutors(machine.id,raw)) throw new Error();
          recordJob({...running,state:'succeeded',finished_at:isoNow()});
          return;
        }
      } catch {
        recordJob({...running,state:'failed',error:'SSH 协助未核实，未下发安装。请核对两端授权、用户、公钥和连接。',finished_at:isoNow()});
        return;
      }
    }
    let raw: NodeUpdateExecutorResult | undefined;
    try {
      raw = await nodes.send(machine.id, job.plan ? {
        kind: checking ? 'executor_update_status' : 'apply_executor_update',
        ...(job.worker_install && { install: true as const,
          authorized_until: job.assist?.expires ?? Date.parse(job.started_at)+600_000 }),
        executor: job.executor, node_id: machine.nodeId, attempt_id: running.attempt_id!,
        plan_key: job.plan.key, before_version: job.before_version, target_version: job.target_version, timeout_ms: timeoutMs,
      } : { kind: 'update_executor', executor: job.executor, timeout_ms: timeoutMs },
      checking ? UPDATE_COMMAND_TIMEOUT_SLACK_MS : timeoutMs + UPDATE_COMMAND_TIMEOUT_SLACK_MS,
      !checking && job.worker_install ? authorized : undefined) as NodeUpdateExecutorResult;
    } catch (error) {
      if (stopped) return;
      if (!job.plan && error instanceof Error && error.message.includes('不认识的命令')) {
        recordJob({ ...running, state: 'unsupported', error: '请等待节点客户端升级', finished_at: isoNow() });
        return;
      }
      return wait(running, job.plan ? 'receipt' : 'legacy');
    }
    if (stopped || activeByKey.get(jobKey(machine.id, job.executor))?.attempt_id !== running.attempt_id) return;
    const original = permanentMachines().find(m => m.id === machine.id);
    if (!original || original.uid !== job.machine_uid || original.nodeId !== job.node_id) return wait(running, 'changed');
    if (!raw || raw.executor !== job.executor || typeof raw.ok !== 'boolean' ||
        (job.plan && (raw.attempt_id !== running.attempt_id || raw.plan_key !== job.plan.key ||
          raw.before_version !== job.before_version))) return wait(running, job.plan ? 'receipt' : 'legacy');
    if (raw.pending) return wait(running, raw.manual_check ? 'unknown' : 'receipt');
    if (raw.busy && !raw.ok && !raw.updated) {
      if (job.worker_install) {
        recordJob({...running,state:'failed',error:'原机确认未启动，请空闲后重新核对并确认',finished_at:isoNow()});
        return;
      }
      recordJob({ ...running, state: 'waiting_idle', wait_reason: 'occupied', blocker: raw.blocker });
      return;
    }
    const after = typeof raw.after_version === 'string' ? raw.after_version : null;
    if (raw.ok && job.plan && (raw.method !== job.plan.method || !after || !versionOf(after) ||
        (job.target_version && isVersionBehind(after, job.target_version)))) return wait(running, 'receipt');
    if (job.worker_install && raw.ok) {
      const installed = raw.report?.executors?.find(item => item.executor === job.executor);
      if (!raw.updated || !installed?.installed || !installed.path || installed.version !== after ||
          !nodes.noteExecutors(machine.id, raw.report)) return wait(running, 'receipt');
    }
    const unsupported = raw.method === 'unsupported' || raw.method === 'disabled';
    const done: Job = {
      ...running, state: raw.ok ? 'succeeded' : unsupported ? 'unsupported' : 'failed',
      wait_reason: undefined, blocker: undefined, method: raw.method, after_version: after,
      updated: raw.ok && raw.updated === true, error: raw.ok ? null : trimOutput(raw.error) ?? '更新失败',
      output: trimOutput(raw.output), finished_at: isoNow(),
    };
    recordJob(done);
    if (raw.report && !(job.worker_install && raw.ok)) nodes.noteExecutors(machine.id, raw.report);
    if (done.updated && job.trigger === 'auto') notify?.executorUpdated(machine.id, job.executor, done.before_version, after);
  }

  function launch(job: Job, facts: ReturnType<typeof updateFacts>) {
    if (stopped || facts.admission.host_block || inFlight.has(job.id)) return;
    const pending = executeJob(job, facts).catch((error: unknown) => {
      log(`无法核对执行器升级：${String(error)}`);
    }).finally(() => {
      inFlight.delete(job.id);
      ensureIdleTimer();
    });
    if (activeByKey.get(jobKey(job.machine_id, job.executor))?.state !== 'waiting_idle') inFlight.set(job.id, pending);
  }

  async function pumpWaitingJobs(): Promise<void> {
    if (stopped) return;
    const waiting = [...activeByKey.values()].filter(canPoll);
    if (waiting.length) {
      const facts = updateFacts(permanentMachines());
      for (const job of waiting) launch(job, facts);
    }
    ensureIdleTimer();
    await Promise.all(inFlight.values());
  }

  function triggerUpdate(input: {
    executor: string;
    machineIds?: string[];
    trigger?: ExecutorUpdateTrigger;
    outdatedOnly?: boolean;
    expectedVersion?: unknown;
    approvals?: unknown;
    assist?: Job['assist'];
    defer?: boolean;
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
    const selected = input.machineIds === undefined ? null : new Set(input.machineIds);
    const outdatedOnly = input.outdatedOnly === true || (!selected && trigger === 'manual');
    const reference = cliReference(upstream.get(executor)?.latest, allMachines.map(machine =>
      nodes.reportedExecutors(machine.id)?.executors.find(item => item.executor === executor && item.installed)?.version,
    )).ref;
    if (input.expectedVersion !== undefined && input.expectedVersion !== reference) return [];
    let consent: Job['worker_install'];
    const targetIds = allMachines.filter(machine => {
      if (selected && !selected.has(machine.id)) return false;
      if (!nodes.connected(machine.id) || facts.admission.unverified_by_machine[machine.id]) return false;
      const status = nodes.reportedExecutors(machine.id)?.executors.find(item => item.executor === executor);
      if (input.approvals !== undefined) {
        const approved = Array.isArray(input.approvals) && input.approvals[input.machineIds?.indexOf(machine.id) ?? -1];
        if (!Array.isArray(approved) || approved[0] !== machine.uid || approved[1] !== status?.version ||
            approved[2] !== (status?.update_plan?.key ?? null)) return false;
        if (approved[3] === 'install' || approved[3] === 'repair' || (approved[3] === 'check' && input.assist)) {
          const assist = input.assist;
          if (assist && (assist.action !== approved[3] || assist.target !== machine.nodeId || assist.executor !== executor ||
              assist.project !== approved[4] || !helperAllowed(ledger,nodes,assist,machine.uid,now()))) return false;
          const [, , , , project, task, revision, report, access, scope] = approved;
          if (trigger !== 'manual' || input.machineIds?.length !== 1 || outdatedOnly || input.expectedVersion !== undefined ||
              typeof report !== 'string' || !report || report !== nodes.reportedExecutors(machine.id)?.at ||
              (approved[3] === 'repair' ? !workerRepairable(status) : approved[3] !== 'check' && !workerInstallable(status)) || (project !== null && (typeof project !== 'string' || typeof task !== 'string' ||
                !Number.isInteger(revision) || typeof access !== 'string' || typeof scope !== 'string'))) return false;
          consent = { project, task, revision, report, ...(project !== null && { access, scope }) };
          return stillAllowed(ledger, machine, executor, consent);
        }
      }
      if (!status?.installed) return false;
      if (outdatedOnly) {
        return status?.installed && status.update_supported === true
          && isVersionBehind(status.version, reference);
      }
      if (!selected && !status?.installed) return false;
      if (status?.update_supported === false) return false;
      if (trigger === 'auto' && status?.update_supported === undefined && isLikelyManualUpdate(executor, status?.path)) return false;
      return selected && trigger === 'manual' || activeByKey.get(jobKey(machine.id, executor))?.state !== 'unsupported';
    }).map(machine => machine.id);

    const queued: ExecutorUpdateJobView[] = [];
    for (const machineId of targetIds) {
      const key = jobKey(machineId, executor);
      const existing = activeByKey.get(key);
      const machine = allMachines.find(item => item.id === machineId)!;
      if (consent && history.some(job => job.machine_uid === machine.uid && job.machine_id === machineId &&
        job.executor === executor && job.worker_install?.report === consent?.report && job.finished_at)) continue;
      if (existing && !existing.finished_at) {
        queued.push(existing);
        continue;
      }
      const status = nodes.reportedExecutors(machineId)?.executors.find((e) => e.executor === executor);
      const job: ExecutorUpdateJobView = {
        ...(consent && { worker_install: consent, ...(input.assist && { assist: input.assist }) }),
        machine_uid: machine.uid, node_id: machine.nodeId, plan: status?.update_plan,
        id: ulid(),
        machine_id: machineId,
        executor,
        trigger,
        ...(outdatedOnly && reference ? { target_version: reference } : {}),
        state: 'waiting_idle',
        method: status?.update_plan?.method ?? null,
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
      if (!input.defer) launch(job, facts);
      else queueMicrotask(() => {
        try {
          const durable = ledger.executorUpdateJobs();
          if (durable.some(item=>item.id===job.id)) launch(job,updateFacts(permanentMachines()));
          else {
            history.splice(0,history.length,...durable);
            activeByKey.clear();
            for (const item of [...durable].reverse()) activeByKey.set(jobKey(item.machine_id,item.executor),item);
          }
        } catch { log('无法核实审批提交，已停止下发'); }
      });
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
    return {
      policy: ledger.executorAutoUpdatePolicy(),
      upstream: Object.fromEntries(upstream.entries()),
      jobs: [...history],
      active_by_key: Object.fromEntries(activeByKey.entries()),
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
    // Warm up upstream version cache asynchronously once on startup (best-effort, non-blocking).
    void refreshUpstream(false).catch(() => {});
    const tickMs = Math.max(1, Math.floor(schedulerTickMinutes())) * 60 * 1000;
    schedulerTimer = setInterval(() => {
      void runScheduledPass().catch((err: unknown) => log(`定时检查 CLI 更新失败：${String(err)}`));
    }, tickMs);
    schedulerTimer.unref();
  }

  function preview(raw: Record<string,unknown>, project: string | null) {
    return recoveryPreview(ledger,nodes,now(),raw,project);
  }

  function approveRecovery(raw: Record<string,unknown>, project: string) {
    const {input} = preview(raw,project);
    if (!triggerUpdate({...input,defer:true}).length) throw new DegradedError('恢复条件已变化，请重新核对');
  }

  function queryOriginal(machine: string) {
    for (const job of activeByKey.values()) {
      if (job.machine_id === machine && !job.finished_at && job.worker_install && !canPoll(job))
        launch(job,updateFacts(permanentMachines()));
    }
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
    triggerUpdate, preview, approveRecovery, queryOriginal,
    setPolicy,
    pumpWaitingJobs,
    runScheduledPass,
    start,
    stop,
  };
}

export type ExecutorUpdates = ReturnType<typeof createExecutorUpdates>;
