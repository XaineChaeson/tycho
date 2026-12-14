// Unified authorized executor repair/install/assist submission path shared by Direct HTTP
// (`POST /api/executors/updates/run`) and L2 config proposals (`executor.updates.run`).
// Enforces full canonical `request_id` intent binding (target, mode, channel, plan, before_version,
// access, assist grant, task, revision, authoritative blocked_epoch, auto_recover_on_recheck)
// with durable bounded ledger persistence, read-only exact replay, fail-closed 409 conflict on
// any parameter mutation or unverifiable legacy record, and single-point M-04 recovery registration.
import { createHash } from 'node:crypto';
import type {
  ExecutorAssistAction,
  ExecutorAssistTransfer,
  ExecutorJobAssistMeta,
  ExecutorJobRepairMeta,
  ExecutorUpdateChannel,
  ExecutorUpdateJobView,
  ExecutorUpdateMode,
} from '../shared/executor-updates.ts';
import type { NodeExecutorReport } from '../shared/node-protocol.ts';
import { InputError, RepairPlanStaleError, RepairRequestConflictError } from './errors.ts';
import {
  createLedgerHelperTrustStore,
  validateProjectAssistAuthorization,
  type HelperTrustStore,
} from './executor-assist.ts';
import {
  registerTaskRecovery,
  repairTarget,
  taskHoldEpoch,
  type RecoveryEligibilityLedger,
} from './executor-recovery-guard.ts';
import type { ExecutorUpdates } from './executor-updates.ts';
import type { Ledger, TaskRow } from './ledger.ts';
import type { Machines } from './machines.ts';
import type { Nodes } from './nodes.ts';

const REPAIR_REQUEST_INDEX_KEY = 'wp4_repair_requests_v1';
const REPAIR_REQUEST_INDEX_MAX = 200;
const REQUEST_ID_RE = /^[a-f0-9]{32}$/;

export interface CanonicalRepairIntent {
  version: 1;
  project_id: string;
  machine_id: string;
  machine_uid: string;
  executor: string;
  mode: ExecutorUpdateMode;
  channel: ExecutorUpdateChannel;
  plan_key: string;
  before_version: string | null;
  access: 'managed' | 'local' | 'none';
  assist_digest: string | null;
  task_id: string | null;
  task_revision: number | null;
  blocked_epoch: number | null;
  auto_recover_on_recheck: boolean;
}

interface StoredRepairRequestRecord {
  request_id: string;
  intent_digest: string;
  intent: CanonicalRepairIntent;
  job_id: string;
  job_snapshot: ExecutorUpdateJobView;
  recorded_at: string;
}

export function normalizeRequestId(raw: unknown): string | undefined {
  if (raw === undefined || raw === null || raw === '') return undefined;
  if (typeof raw !== 'string' || !REQUEST_ID_RE.test(raw)) {
    throw new InputError('request_id 必须是 32 位小写十六进制字符串');
  }
  return raw;
}

export function canonicalAssistDigest(assist: ExecutorJobAssistMeta | undefined): string | null {
  if (!assist) return null;
  return createHash('sha256').update(JSON.stringify({
    helper_machine_id: assist.helper_machine_id,
    helper_uid: assist.helper_uid,
    helper_node_id: assist.helper_node_id,
    target_uid: assist.target_uid,
    target_node_id: assist.target_node_id,
    project: assist.project,
    executor: assist.executor,
    action: assist.action,
    fingerprint: assist.fingerprint,
    authorized_ttl_ms: assist.authorized_ttl_ms,
    plan: assist.plan,
    transfer: assist.transfer
      ? { artifact_name: assist.transfer.artifact_name, sha256: assist.transfer.sha256 }
      : null,
  })).digest('hex');
}

export function canonicalRepairIntentDigest(intent: CanonicalRepairIntent): string {
  return createHash('sha256').update(JSON.stringify({
    version: 1,
    project_id: intent.project_id,
    machine_id: intent.machine_id,
    machine_uid: intent.machine_uid,
    executor: intent.executor,
    mode: intent.mode,
    channel: intent.channel,
    plan_key: intent.plan_key,
    before_version: intent.before_version,
    access: intent.access,
    assist_digest: intent.assist_digest,
    task_id: intent.task_id,
    task_revision: intent.task_revision,
    blocked_epoch: intent.blocked_epoch,
    auto_recover_on_recheck: intent.auto_recover_on_recheck,
  })).digest('hex');
}

type RequestIndexLedger = Partial<Pick<Ledger, 'jobWatermark' | 'noteJobWatermark'>>;

function readRepairRequestIndex(ledger: RequestIndexLedger): StoredRepairRequestRecord[] {
  const raw = ledger.jobWatermark?.(REPAIR_REQUEST_INDEX_KEY);
  if (typeof raw !== 'string' || !raw.trim()) return [];
  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (item): item is StoredRepairRequestRecord => Boolean(
        item
        && typeof item === 'object'
        && typeof (item as StoredRepairRequestRecord).request_id === 'string'
        && typeof (item as StoredRepairRequestRecord).intent_digest === 'string'
        && typeof (item as StoredRepairRequestRecord).job_id === 'string'
        && (item as StoredRepairRequestRecord).intent
        && typeof (item as StoredRepairRequestRecord).intent === 'object'
        && (item as StoredRepairRequestRecord).job_snapshot
        && typeof (item as StoredRepairRequestRecord).job_snapshot === 'object',
      ),
    );
  } catch {
    return [];
  }
}

function saveRepairRequestRecord(ledger: RequestIndexLedger, record: StoredRepairRequestRecord): void {
  if (!ledger.noteJobWatermark) return;
  const rest = readRepairRequestIndex(ledger).filter((item) => item.request_id !== record.request_id);
  const next = [record, ...rest].slice(0, REPAIR_REQUEST_INDEX_MAX);
  ledger.noteJobWatermark(REPAIR_REQUEST_INDEX_KEY, JSON.stringify(next));
}

function canonicalIntentFromJob(job: ExecutorUpdateJobView): { intent: CanonicalRepairIntent; digest: string } | null {
  const digest = job.repair?.intent_digest;
  if (typeof digest !== 'string' || !/^[a-f0-9]{64}$/.test(digest)) return null;
  if (!job.install_project || !job.machine_uid || !job.plan?.key) return null;
  const mode: ExecutorUpdateMode = job.mode === 'repair' || job.mode === 'install' ? job.mode : 'update';
  const channel: ExecutorUpdateChannel = job.channel === 'assisted_ssh' ? 'assisted_ssh' : 'direct';
  const access = job.repair?.access === 'managed' || job.repair?.access === 'local' ? job.repair.access : 'none';
  const intent: CanonicalRepairIntent = {
    version: 1,
    project_id: job.install_project,
    machine_id: job.machine_id,
    machine_uid: job.machine_uid,
    executor: job.executor,
    mode,
    channel,
    plan_key: job.plan.key,
    before_version: job.before_version ?? null,
    access,
    assist_digest: canonicalAssistDigest(job.assist),
    task_id: job.repair?.task_id ?? null,
    task_revision: typeof job.repair?.task_revision === 'number' ? job.repair.task_revision : null,
    blocked_epoch: typeof job.repair?.blocked_epoch === 'number' ? job.repair.blocked_epoch : null,
    auto_recover_on_recheck: job.repair?.auto_recover_on_recheck === true,
  };
  if (canonicalRepairIntentDigest(intent) !== digest) return null;
  return { intent, digest };
}

function safeGetTask(ledger: Pick<Ledger, 'getTask'>, taskId: string | null): TaskRow | undefined {
  if (!taskId) return undefined;
  try {
    return ledger.getTask(taskId);
  } catch {
    return undefined;
  }
}

export interface AuthorizedRepairInput {
  project_id: string;
  machine_id?: string;
  machine_uid: string;
  executor: string;
  mode: ExecutorUpdateMode;
  channel: ExecutorUpdateChannel;
  plan_key: string;
  before_version: string | null;
  access?: 'managed' | 'local' | 'none' | null;
  request_id?: unknown;
  report_at?: string;
  task_id?: string | null;
  task_revision?: number | null;
  blocked_epoch?: number | null;
  auto_recover_on_recheck?: boolean;
  authorized_ttl_ms?: number;
  assist?: {
    helper_id: string;
    host_key_sha256?: string;
    action?: ExecutorAssistAction | string;
    transfer?: ExecutorAssistTransfer;
  };
}

export interface AuthorizedRepairDeps {
  ledger: RecoveryEligibilityLedger & Partial<Pick<Ledger, 'jobWatermark' | 'noteJobWatermark' | 'transaction' | 'repairStore'>>;
  machines?: Pick<Machines, 'list'>;
  nodes: Pick<Nodes, 'connected'> & Partial<Pick<Nodes, 'reportedExecutors'>>;
  updates: Pick<ExecutorUpdates, 'status' | 'triggerUpdate'>;
  trustStore?: HelperTrustStore;
}

export interface AuthorizedRepairResult {
  queued: ExecutorUpdateJobView[];
  replayed: boolean;
  status: ReturnType<ExecutorUpdates['status']>;
  login_required_after_install?: true;
}

function checkExistingRequestId(options: {
  reqId: string;
  ledger: AuthorizedRepairDeps['ledger'];
  updates: AuthorizedRepairDeps['updates'];
  incoming: CanonicalRepairIntent;
  incomingTask: TaskRow | undefined;
  explicitBlockedEpoch: number | undefined;
}): ExecutorUpdateJobView | null {
  const { reqId, ledger, updates, incoming, incomingTask, explicitBlockedEpoch } = options;
  const status = updates.status();
  const liveMatch = status.jobs.find((j) => j.install_request === reqId);
  const indexed = readRepairRequestIndex(ledger).find((entry) => entry.request_id === reqId);

  if (!liveMatch && !indexed) return null;

  let storedIntent: CanonicalRepairIntent | null = null;
  let storedDigest: string | null = null;
  let resultJob: ExecutorUpdateJobView | null = null;

  if (indexed) {
    if (canonicalRepairIntentDigest(indexed.intent) !== indexed.intent_digest) {
      throw new RepairRequestConflictError(
        `请求编号 ${reqId} 的历史记录缺少有效意图摘要，为防止越权复用已拒绝；请生成新的 request_id 重试`,
      );
    }
    storedIntent = indexed.intent;
    storedDigest = indexed.intent_digest;
    resultJob = status.jobs.find((j) => j.id === indexed.job_id) ?? liveMatch ?? indexed.job_snapshot;
  } else if (liveMatch) {
    const parsed = canonicalIntentFromJob(liveMatch);
    if (!parsed) {
      // Fail closed on legacy / unverifiable request_id records: never expand grants or attach tasks.
      throw new RepairRequestConflictError(
        `请求编号 ${reqId} 对应旧版或不可核验的修复记录，已拒绝复用；请使用新的 request_id 发起请求`,
      );
    }
    storedIntent = parsed.intent;
    storedDigest = parsed.digest;
    resultJob = liveMatch;
  }

  if (!storedIntent || !storedDigest || !resultJob) {
    throw new RepairRequestConflictError(`请求编号 ${reqId} 无法核验既有修复意图，已拒绝复用`);
  }

  // Determine effective blocked_epoch comparison:
  // - If caller passed an explicit blocked_epoch, it MUST equal storedIntent.blocked_epoch.
  // - If caller omitted blocked_epoch and the task is currently held, the current authoritative
  //   hold epoch MUST equal storedIntent.blocked_epoch (a newer hold epoch is a 409 conflict!).
  // - If caller omitted blocked_epoch and the task is no longer held (e.g. already recovered by
  //   the original request), treat as exact network retry ONLY when every other canonical field matches.
  let effectiveBlockedEpoch = incoming.blocked_epoch;
  if (explicitBlockedEpoch === undefined && storedIntent.task_id !== null && incoming.task_id === storedIntent.task_id) {
    if (incomingTask?.state === 'held') {
      const currentEpoch = ledger.listChanges
        ? taskHoldEpoch({ listChanges: ledger.listChanges }, incomingTask.id)
        : null;
      if (currentEpoch === null || currentEpoch !== storedIntent.blocked_epoch) {
        throw new RepairRequestConflictError(
          `请求编号 ${reqId} 已绑定阻塞代次 ${storedIntent.blocked_epoch ?? '无'}，与当前阻塞代次（${currentEpoch ?? '无法核验'}）冲突，已拒绝复用`,
        );
      }
      effectiveBlockedEpoch = currentEpoch;
    } else if (storedIntent.blocked_epoch !== null) {
      effectiveBlockedEpoch = storedIntent.blocked_epoch;
    }
  }

  const candidateDigest = canonicalRepairIntentDigest({
    ...incoming,
    blocked_epoch: effectiveBlockedEpoch,
  });
  if (candidateDigest !== storedDigest) {
    throw new RepairRequestConflictError(
      `请求编号 ${reqId} 已被不同目标、方案、协助参数或原任务恢复条件的修复请求使用，已拒绝复用（请生成新的 request_id）`,
    );
  }
  return resultJob;
}

export function executeAuthorizedRepair(
  deps: AuthorizedRepairDeps,
  input: AuthorizedRepairInput,
): AuthorizedRepairResult {
  const { ledger, machines, nodes, updates } = deps;
  if (!input.project_id || !input.machine_uid || !input.executor || !input.plan_key) {
    throw new InputError('请核对修复目标与项目授权（project_id、machine_uid、executor、plan_key）');
  }
  if (input.mode === 'update' && input.channel !== 'assisted_ssh') {
    throw new InputError('普通更新请走标准更新入口，安装/修复或受控协助必须指定对应模式');
  }

  // 1. Verify project & permanent machine authorization first (before any replay or dispatch).
  const target = repairTarget(ledger, input.project_id, input.machine_uid, input.executor, { allowAnyAdapter: true });
  if (!target || (input.machine_id && target.id !== input.machine_id)) {
    throw new InputError('请核对项目允许的常驻机器与执行器范围');
  }

  // 2. Verify trusted SSH assist authorization when channel === 'assisted_ssh'.
  let assistMeta: ReturnType<typeof validateProjectAssistAuthorization> | undefined;
  if (input.channel === 'assisted_ssh') {
    if (!machines || !input.assist?.helper_id) {
      throw new InputError('受控 SSH 协助必须指定已受信任且在线的协助机器');
    }
    const trustStore = deps.trustStore ?? (
      ledger.jobWatermark && ledger.noteJobWatermark
        ? createLedgerHelperTrustStore({ jobWatermark: ledger.jobWatermark, noteJobWatermark: ledger.noteJobWatermark })
        : undefined
    );
    if (!trustStore) {
      throw new InputError('当前账本不支持读取主机协助信任登记');
    }
    assistMeta = validateProjectAssistAuthorization({
      ledger,
      machines,
      nodes,
      trustStore,
      projectId: input.project_id,
      targetUid: input.machine_uid,
      helperId: input.assist.helper_id,
      executor: input.executor,
      planKey: input.plan_key,
      action: input.assist.action,
      hostKeySha256: input.assist.host_key_sha256 || undefined,
      transfer: input.assist.transfer,
      ttlMs: input.authorized_ttl_ms,
    });
  }

  const reqId = normalizeRequestId(input.request_id);
  const access: 'managed' | 'local' | 'none' = input.access === 'managed' || input.access === 'local'
    ? input.access
    : 'none';
  const taskId = typeof input.task_id === 'string' && input.task_id.trim() ? input.task_id.trim() : null;
  const explicitTaskRevision = typeof input.task_revision === 'number' && Number.isInteger(input.task_revision)
    ? input.task_revision
    : undefined;
  const explicitBlockedEpoch = typeof input.blocked_epoch === 'number' && Number.isInteger(input.blocked_epoch)
    ? input.blocked_epoch
    : undefined;
  const autoRecover = input.auto_recover_on_recheck === true;
  const taskRow = safeGetTask(ledger, taskId);
  const resolvedTaskRevision = taskId
    ? (explicitTaskRevision ?? taskRow?.revision ?? null)
    : null;
  const resolvedBlockedEpoch = taskId
    ? (explicitBlockedEpoch ?? (taskRow?.state === 'held' && ledger.listChanges ? taskHoldEpoch({ listChanges: ledger.listChanges }, taskRow.id) : null))
    : null;

  const canonicalIntent: CanonicalRepairIntent = {
    version: 1,
    project_id: input.project_id,
    machine_id: target.id,
    machine_uid: target.uid,
    executor: input.executor,
    mode: input.mode,
    channel: input.channel,
    plan_key: input.plan_key,
    before_version: input.before_version ?? null,
    access,
    assist_digest: canonicalAssistDigest(assistMeta?.assist),
    task_id: taskId,
    task_revision: resolvedTaskRevision,
    blocked_epoch: resolvedBlockedEpoch,
    auto_recover_on_recheck: autoRecover,
  };
  const intentDigest = canonicalRepairIntentDigest(canonicalIntent);

  // 3. Enforce canonical request_id replay / conflict BEFORE queueing or recovery registration.
  //    Exact replay returns read-only original result with ZERO job creation, ZERO registration,
  //    ZERO consumption, and ZERO dispatch. Any mutation or unverifiable legacy record fails 409.
  if (reqId) {
    const replayedJob = checkExistingRequestId({
      reqId,
      ledger,
      updates,
      incoming: canonicalIntent,
      incomingTask: taskRow,
      explicitBlockedEpoch,
    });
    if (replayedJob) {
      return {
        queued: [replayedJob],
        replayed: true,
        status: updates.status(),
        ...(access === 'none' ? { login_required_after_install: true } : {}),
      };
    }
  }

  const reported: NodeExecutorReport | null = nodes.reportedExecutors?.(target.id) ?? null;
  const repairMeta: ExecutorJobRepairMeta = {
    mode: input.mode,
    project_id: input.project_id,
    task_id: taskId,
    task_revision: resolvedTaskRevision,
    explicit_task_revision: explicitTaskRevision ?? null,
    report_at: input.report_at ?? reported?.at ?? new Date().toISOString(),
    access,
    auto_recover_on_recheck: autoRecover,
    blocked_epoch: resolvedBlockedEpoch,
    explicit_blocked_epoch: explicitBlockedEpoch ?? null,
    intent_digest: intentDigest,
    ...(access === 'none' ? { login_required_after_install: true } : {}),
  };

  const approvals = input.mode !== 'update'
    ? [[target.uid, input.before_version ?? null, input.plan_key, input.mode, input.project_id]]
    : undefined;

  const queued = updates.triggerUpdate({
    executor: input.executor,
    machineIds: [target.id],
    trigger: 'manual',
    outdatedOnly: false,
    ...(approvals ? { approvals } : {}),
    ...(reqId ? { installRequest: reqId } : {}),
    repair: input.mode === 'repair',
    repairMeta,
    channel: input.channel,
    rejectIfActive: true,
    ...(assistMeta ? { assist: assistMeta.assist, authorizedTtlMs: assistMeta.ttlMs } : {}),
    ...(typeof input.authorized_ttl_ms === 'number' && !assistMeta ? { authorizedTtlMs: input.authorized_ttl_ms } : {}),
  });
  if (queued.length === 0) {
    throw new RepairPlanStaleError('目标机器的执行器方案、版本或在线状态已变化，未提交修复；请先重新核对');
  }

  const job = queued[0]!;
  if (reqId) {
    saveRepairRequestRecord(ledger, {
      request_id: reqId,
      intent_digest: intentDigest,
      intent: canonicalIntent,
      job_id: job.id,
      job_snapshot: job,
      recorded_at: new Date().toISOString(),
    });
  }

  // 4. Register M-04 recovery intent ONLY on fresh submission when explicitly opted in.
  if (autoRecover && taskId && ledger.transaction && ledger.repairStore) {
    const currentStatus = reported?.executors.find((item) => item.executor === input.executor) ?? null;
    registerTaskRecovery(ledger as Parameters<typeof registerTaskRecovery>[0], {
      taskId,
      projectId: input.project_id,
      machineUid: target.uid,
      nodeId: job.node_id ?? target.nodeId,
      executor: input.executor,
      attemptId: job.attempt_id ?? job.id,
      autoRecoverOnRecheck: true,
      expectedRevision: explicitTaskRevision ?? taskRow?.revision,
      blockedEpoch: explicitBlockedEpoch,
      currentBrokenStatus: currentStatus,
    });
  }

  return {
    queued,
    replayed: false,
    status: updates.status(),
    ...(access === 'none' ? { login_required_after_install: true } : {}),
  };
}
