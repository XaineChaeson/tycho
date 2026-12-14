// Controlled SSH/SFTP assisted executor installation/repair gate and orchestrator.
// Completely independent of AI turns: enforces closed action allowlist, explicit Host-stored
// helper trust, project authorization, config permission checks, pinned Ed25519 host key,
// and relative TTL; falls back to local minimal bootstrap when SSH assist is unavailable.
import { createHash } from 'node:crypto';
import { registry } from '../adapters/registry.ts';
import {
  ALLOWED_ASSIST_ACTIONS,
  type ExecutorAssistAction,
  type ExecutorAssistTransfer,
  type ExecutorAssistance,
  type NodeExecutorAssist,
  type NodeExecutorReport,
} from '../shared/node-protocol.ts';
import type { ExecutorJobAssistMeta, ExecutorUpdateJobView } from '../shared/executor-updates.ts';
import { AssistGateError, InputError } from './errors.ts';
import type { Ledger } from './ledger.ts';
import type { Machines } from './machines.ts';
import { NodeAway, NodeCommandTimeout, NodeRefused, type Nodes } from './nodes.ts';

const HELPER_TRUST_SETTING_KEY = 'wp4_helper_trust_v1';
const ASSIST_COMMAND_TIMEOUT_MS = 180_000;
const MIN_TTL_MS = 1_000;
const MAX_TTL_MS = 600_000;
export const DEFAULT_ASSIST_TTL_MS = 300_000;
const ED25519_FINGERPRINT_RE = /^SHA256:[A-Za-z0-9+/=]{16,128}$/;
const SAFE_ARTIFACT_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const SHA256_HEX_RE = /^[a-f0-9]{64}$/;

// Canonical assist token matching node/executor-assist.ts:assistTokenOf.
function canonicalAssistToken(request: ExecutorAssistance): string {
  return createHash('sha256').update(JSON.stringify([
    request.project,
    request.helper_uid,
    request.helper_node_id,
    request.target_uid,
    request.target_node_id,
    request.action,
    request.executor,
    request.fingerprint,
    request.authorized_ttl_ms,
    request.expires,
    request.attempt,
    request.plan,
    request.transfer ?? null,
  ])).digest('hex');
}

export interface HelperTrustRecord {
  helper_machine_id: string;
  helper_machine_uid: string;
  helper_node_id: string;
  target_machine_id: string;
  target_machine_uid: string;
  trusted: boolean;
  host_key_fingerprint: string;
  granted_at: string;
  granted_by: string;
}

export interface HelperTrustStore {
  list(): HelperTrustRecord[];
  save(records: HelperTrustRecord[]): void;
}

export function createLedgerHelperTrustStore(
  ledger: Pick<Ledger, 'jobWatermark' | 'noteJobWatermark'>,
): HelperTrustStore {
  return {
    list(): HelperTrustRecord[] {
      const raw = ledger.jobWatermark(HELPER_TRUST_SETTING_KEY);
      if (typeof raw !== 'string' || !raw.trim()) return [];
      try {
        const parsed = JSON.parse(raw);
        return Array.isArray(parsed) ? parsed as HelperTrustRecord[] : [];
      } catch {
        return [];
      }
    },
    save(records: HelperTrustRecord[]): void {
      ledger.noteJobWatermark(HELPER_TRUST_SETTING_KEY, JSON.stringify(records));
    },
  };
}

export function grantHelperTrust(
  store: HelperTrustStore,
  record: Omit<HelperTrustRecord, 'trusted' | 'granted_at'> & { granted_at?: string },
): HelperTrustRecord {
  if (!ED25519_FINGERPRINT_RE.test(record.host_key_fingerprint)) {
    throw new InputError('受控协助必须提供固定的 Ed25519 主机密钥指纹（SHA256:...）');
  }
  const entry: HelperTrustRecord = {
    ...record,
    trusted: true,
    granted_at: record.granted_at ?? new Date().toISOString(),
  };
  const rest = store.list().filter(
    (item) => !(item.helper_machine_uid === entry.helper_machine_uid && item.target_machine_uid === entry.target_machine_uid),
  );
  store.save([entry, ...rest]);
  return entry;
}

export function revokeHelperTrust(
  store: HelperTrustStore,
  helperMachineUid: string,
  targetMachineUid: string,
): void {
  store.save(
    store.list().filter(
      (item) => !(item.helper_machine_uid === helperMachineUid && item.target_machine_uid === targetMachineUid),
    ),
  );
}

export function setHelperTrustEntry(options: {
  store: HelperTrustStore;
  machines: Pick<Machines, 'list'>;
  helperMachineId: string;
  targetMachineId: string;
  trusted: boolean;
  hostKeyFingerprint?: string;
  actor: string;
}): { trusted: boolean; record: HelperTrustRecord | null; list: HelperTrustRecord[] } {
  const permanent = options.machines.list().filter((m) => !m.leftAt && !m.drainAt && !m.ephemeral && !m.poolId);
  const helper = permanent.find((m) => m.id === options.helperMachineId);
  const target = permanent.find((m) => m.id === options.targetMachineId);
  if (!helper) throw new InputError(`找不到可用的常驻协助机器：${options.helperMachineId}`);
  if (!target) throw new InputError(`找不到可用的常驻目标机器：${options.targetMachineId}`);
  if (helper.uid === target.uid) throw new InputError('协助机器与目标机器不能是同一台机器');
  if (!options.trusted) {
    revokeHelperTrust(options.store, helper.uid, target.uid);
    return { trusted: false, record: null, list: options.store.list() };
  }
  const fp = typeof options.hostKeyFingerprint === 'string' ? options.hostKeyFingerprint.trim() : '';
  if (!ED25519_FINGERPRINT_RE.test(fp)) {
    throw new InputError('受控协助必须提供固定的 Ed25519 主机密钥指纹（SHA256:...）');
  }
  const record = grantHelperTrust(options.store, {
    helper_machine_id: helper.id,
    helper_machine_uid: helper.uid,
    helper_node_id: helper.nodeId,
    target_machine_id: target.id,
    target_machine_uid: target.uid,
    host_key_fingerprint: fp,
    granted_by: options.actor,
  });
  return { trusted: true, record, list: options.store.list() };
}

export function findTrustedHelperRecord(
  store: HelperTrustStore,
  helper: { id: string; uid: string; nodeId: string; helperTrust?: boolean },
  target: { id: string; uid: string },
  explicitFingerprint?: string,
): HelperTrustRecord | null {
  const found = store.list().find(
    (item) => item.trusted === true
      && item.helper_machine_uid === helper.uid
      && item.helper_node_id === helper.nodeId
      && item.target_machine_uid === target.uid,
  );
  if (found) return found;
  if (helper.helperTrust === true && explicitFingerprint && ED25519_FINGERPRINT_RE.test(explicitFingerprint)) {
    return {
      helper_machine_id: helper.id,
      helper_machine_uid: helper.uid,
      helper_node_id: helper.nodeId,
      target_machine_id: target.id,
      target_machine_uid: target.uid,
      trusted: true,
      host_key_fingerprint: explicitFingerprint,
      granted_at: new Date().toISOString(),
      granted_by: 'host_machine_trust',
    };
  }
  return null;
}

export interface AssistGateCheckInput {
  action: string;
  helper: {
    id?: string;
    uid?: string;
    nodeId?: string;
    trusted: boolean;
    authorized_for_target: boolean;
    config_mode?: number;
    config_is_symlink?: boolean;
    host_key_pinned?: boolean;
    host_key_fingerprint?: string;
  };
  ttlMs?: number;
}

export function assertAssistGate(input: AssistGateCheckInput): {
  action: ExecutorAssistAction;
  ttlMs: number;
} {
  if (!(ALLOWED_ASSIST_ACTIONS as readonly string[]).includes(input.action)) {
    throw new AssistGateError(
      'ACTION_NOT_IN_ALLOWLIST',
      `受控协助动作不在白名单内：${input.action}（禁止远程 shell 或启动系统服务）`,
    );
  }
  if (!input.helper.trusted) {
    throw new AssistGateError(
      'HELPER_NOT_TRUSTED',
      '协助节点未获得主机显式信任授权，拒绝执行受控 SSH/SFTP 协助',
    );
  }
  if (!input.helper.authorized_for_target) {
    throw new AssistGateError(
      'HELPER_NOT_TRUSTED',
      '协助节点未被当前项目同时授权操作该目标机器，拒绝执行受控协助',
    );
  }
  if (input.helper.config_is_symlink === true) {
    throw new AssistGateError(
      'HELPER_CONFIG_INSECURE_PERMISSIONS',
      '协助配置文件为符号链接，存在越权替换风险，已拒绝',
    );
  }
  if (typeof input.helper.config_mode === 'number' && (input.helper.config_mode & 0o077) !== 0) {
    throw new AssistGateError(
      'HELPER_CONFIG_INSECURE_PERMISSIONS',
      `协助配置文件权限过宽（0${(input.helper.config_mode & 0o777).toString(8)}），必须限制为 0600 仅属主可读写`,
    );
  }
  if (input.helper.host_key_pinned === false
    || (input.helper.host_key_fingerprint !== undefined && !ED25519_FINGERPRINT_RE.test(input.helper.host_key_fingerprint))) {
    throw new AssistGateError(
      'HELPER_NOT_TRUSTED',
      '协助通道未固定目标机 Ed25519 主机密钥指纹，已拒绝非受控连接',
    );
  }
  const rawTtl = input.ttlMs ?? DEFAULT_ASSIST_TTL_MS;
  if (!Number.isFinite(rawTtl) || rawTtl < MIN_TTL_MS || rawTtl > MAX_TTL_MS) {
    throw new InputError(`受控协助授权有效期必须在 ${MIN_TTL_MS}..${MAX_TTL_MS} 毫秒之间`);
  }
  return { action: input.action as ExecutorAssistAction, ttlMs: Math.floor(rawTtl) };
}

export interface LocalBootstrapPlan {
  mode: 'local_minimal_bootstrap';
  remote_exec: false;
  executor: string;
  platform: string;
  summary: string;
  commands: readonly string[];
  notes: readonly string[];
}

export function localBootstrapFallback(executor: string, platform?: string): LocalBootstrapPlan {
  const adapter = registry.get(executor);
  const firstInstall = adapter?.installDiagnostics?.firstInstall;
  const normalizedPlatform = platform || 'unknown';
  const hints = firstInstall?.localBootstrapHint;
  const platKey = (normalizedPlatform === 'win32' || normalizedPlatform === 'darwin' || normalizedPlatform === 'linux')
    ? normalizedPlatform
    : 'linux';
  const hint = hints?.[platKey] ?? hints?.linux ?? hints?.win32;
  const commands: string[] = [];
  if (hint) commands.push(hint);
  else if (adapter?.upstreamNpmPackage) commands.push(`npm install -g ${adapter.upstreamNpmPackage}`);
  const summary = `请在目标机本机手动安装或修复 ${firstInstall?.vendorLabel ?? executor} 后回到控制台重新核对。`;
  return {
    mode: 'local_minimal_bootstrap',
    remote_exec: false,
    executor,
    platform: normalizedPlatform,
    summary,
    commands,
    notes: [
      '离线或未配置受信任 SSH 协助节点时，仅提供本机最小引导说明，不执行远程 shell 或拉起系统服务。',
      '在本机完成安装后，回到控制台点击「重新核对」即可刷新状态并在符合条件时自动恢复原任务。',
    ],
  };
}

export function validateProjectAssistAuthorization(options: {
  ledger: Pick<Ledger, 'composerMachines'>;
  machines: Pick<Machines, 'list'>;
  nodes: Pick<Nodes, 'connected'>;
  trustStore: HelperTrustStore;
  projectId: string;
  targetUid: string;
  helperId: string;
  executor: string;
  planKey: string;
  action?: string;
  hostKeySha256?: string;
  transfer?: ExecutorAssistTransfer;
  ttlMs?: number;
  now?: () => number;
}): {
  assist: ExecutorJobAssistMeta;
  trust: HelperTrustRecord;
  ttlMs: number;
} {
  const allowed = options.ledger.composerMachines(options.projectId);
  const target = allowed.find(
    (m) => m.uid === options.targetUid && !m.drainAt && !m.ephemeral && !m.poolId
      && (!m.scope?.executors || m.scope.executors.includes(options.executor)),
  );
  if (!target) {
    throw new InputError('目标机器不在当前项目允许的常驻机器范围内');
  }
  const helper = options.machines.list().find(
    (m) => m.id === options.helperId && !m.leftAt && !m.drainAt && !m.ephemeral && !m.poolId,
  );
  if (!helper) {
    throw new AssistGateError('HELPER_NOT_TRUSTED', `找不到可用的常驻协助机器：${options.helperId}`);
  }
  if (helper.uid === target.uid) {
    throw new AssistGateError('HELPER_NOT_TRUSTED', '协助机器与目标机器不能是同一台机器');
  }
  const helperAuthorized = allowed.some((m) => m.uid === helper.uid);
  const trust = findTrustedHelperRecord(
    options.trustStore,
    helper as typeof helper & { helperTrust?: boolean },
    target,
    options.hostKeySha256,
  );
  const fingerprint = trust?.host_key_fingerprint ?? options.hostKeySha256;
  const checked = assertAssistGate({
    action: options.action ?? 'controlled_install_trigger',
    helper: {
      id: helper.id,
      uid: helper.uid,
      nodeId: helper.nodeId,
      trusted: trust !== null,
      authorized_for_target: helperAuthorized,
      host_key_pinned: Boolean(fingerprint),
      host_key_fingerprint: fingerprint,
    },
    ttlMs: options.ttlMs,
  });
  if (checked.action === 'staged_verified_transfer') {
    if (!options.transfer
      || !SAFE_ARTIFACT_NAME_RE.test(options.transfer.artifact_name)
      || !SHA256_HEX_RE.test(options.transfer.sha256)) {
      throw new InputError('staged_verified_transfer 必须提供合法的制品名与 64 位 SHA-256 摘要');
    }
  } else if (options.transfer) {
    throw new InputError(`协助动作 ${checked.action} 不允许携带传输制品参数`);
  }
  if (options.hostKeySha256 && trust && options.hostKeySha256 !== trust.host_key_fingerprint) {
    throw new AssistGateError('HELPER_NOT_TRUSTED', '协助通道请求的主机密钥指纹与主机登记不一致');
  }
  if (!options.nodes.connected(helper.id)) {
    throw new InputError(`协助机器「${helper.id}」当前离线，无法执行受控协助`);
  }
  if (!options.nodes.connected(target.id)) {
    throw new InputError(`目标机器「${target.id}」当前离线，无法完成双端受控协助握手；请使用本地最小引导`);
  }
  const nowMs = (options.now ?? Date.now)();
  return {
    trust: trust!,
    ttlMs: checked.ttlMs,
    assist: {
      helper_machine_id: helper.id,
      helper_uid: helper.uid,
      helper_node_id: helper.nodeId,
      target_uid: target.uid,
      target_node_id: target.nodeId,
      project: options.projectId,
      executor: options.executor,
      action: checked.action,
      fingerprint: trust!.host_key_fingerprint,
      authorized_ttl_ms: checked.ttlMs,
      expires: nowMs + checked.ttlMs,
      plan: options.planKey,
      ...(options.transfer ? { transfer: options.transfer } : {}),
    },
  };
}

export function isAssistStillValid(options: {
  ledger: Pick<Ledger, 'composerMachines'> & Partial<Pick<Ledger, 'scopePaused'>>;
  machines: Pick<Machines, 'list'>;
  trustStore: HelperTrustStore;
  job: ExecutorUpdateJobView;
  now?: () => number;
}): boolean {
  const assist = options.job.assist;
  if (!assist) return false;
  if (!(ALLOWED_ASSIST_ACTIONS as readonly string[]).includes(assist.action)) return false;
  const currentTime = (options.now ?? Date.now)();
  if (!Number.isFinite(assist.expires) || currentTime >= assist.expires) return false;
  if (options.ledger.scopePaused?.(assist.project, null)) return false;
  const permanent = options.machines.list().filter((m) => !m.leftAt && !m.drainAt && !m.ephemeral && !m.poolId);
  const target = permanent.find((m) => m.id === options.job.machine_id);
  const helper = permanent.find((m) => m.id === assist.helper_machine_id);
  if (!target || target.uid !== assist.target_uid || target.nodeId !== assist.target_node_id) return false;
  if (!helper || helper.uid !== assist.helper_uid || helper.nodeId !== assist.helper_node_id) return false;
  if (helper.uid === target.uid) return false;
  let allowed: ReturnType<Ledger['composerMachines']>;
  try {
    allowed = options.ledger.composerMachines(assist.project);
  } catch {
    return false;
  }
  const targetAllowed = allowed.some(
    (m) => m.uid === target.uid && !m.drainAt && !m.ephemeral && !m.poolId
      && (!m.scope?.executors || m.scope.executors.includes(assist.executor)),
  );
  const helperAllowed = allowed.some((m) => m.uid === helper.uid && !m.drainAt && !m.ephemeral && !m.poolId);
  if (!targetAllowed || !helperAllowed) return false;
  const trust = findTrustedHelperRecord(
    options.trustStore,
    helper as typeof helper & { helperTrust?: boolean },
    target,
  );
  if (!trust || !trust.trusted || trust.host_key_fingerprint !== assist.fingerprint) return false;
  return true;
}

export type AssistConfirmOutcome =
  | { outcome: 'confirmed'; token: string }
  | { outcome: 'failed_before_send'; reason: 'revoked' | 'assist_failed'; error: string; errorCode?: string }
  | { outcome: 'receipt_unknown'; step: 'prepare' | 'trigger' | 'consume'; error: string };

export async function confirmExecutorAssistance(options: {
  nodes: Pick<Nodes, 'send' | 'connected'>;
  job: ExecutorUpdateJobView;
  valid: () => boolean;
}): Promise<AssistConfirmOutcome> {
  const assist = options.job.assist;
  if (!assist || !options.job.attempt_id) {
    return { outcome: 'failed_before_send', reason: 'assist_failed', error: '缺少受控协助元数据' };
  }
  if (!(ALLOWED_ASSIST_ACTIONS as readonly string[]).includes(assist.action)) {
    throw new AssistGateError('ACTION_NOT_IN_ALLOWLIST', `受控协助动作不在白名单内：${assist.action}`);
  }
  if (!options.valid()) {
    return { outcome: 'failed_before_send', reason: 'revoked', error: '协助授权、信任、时效或机器登记已变化，已中止' };
  }
  if (!options.nodes.connected(options.job.machine_id)) {
    return { outcome: 'failed_before_send', reason: 'assist_failed', error: `目标机器 ${options.job.machine_id} 已离线` };
  }
  if (!options.nodes.connected(assist.helper_machine_id)) {
    return { outcome: 'failed_before_send', reason: 'assist_failed', error: `协助机器 ${assist.helper_machine_id} 已离线` };
  }

  // Identical request payload across prepare (target) -> trigger (helper) -> consume (target)
  // so assistTokenOf(request) matches across all three steps and remote assist-confirm.
  const request: ExecutorAssistance = {
    helper_uid: assist.helper_uid,
    helper_node_id: assist.helper_node_id,
    target_uid: assist.target_uid,
    target_node_id: assist.target_node_id,
    project: assist.project,
    executor: assist.executor,
    action: assist.action,
    fingerprint: assist.fingerprint,
    authorized_ttl_ms: assist.authorized_ttl_ms,
    expires: assist.expires,
    attempt: options.job.attempt_id,
    plan: assist.plan,
    ...(assist.transfer ? { transfer: assist.transfer } : {}),
  };
  const expectedToken = canonicalAssistToken(request);

  const planSteps: readonly { step: 'prepare' | 'trigger' | 'consume'; recipient: string }[] = [
    { step: 'prepare', recipient: options.job.machine_id },
    { step: 'trigger', recipient: assist.helper_machine_id },
    { step: 'consume', recipient: options.job.machine_id },
  ];

  for (const { step, recipient } of planSteps) {
    if (!options.valid()) {
      return {
        outcome: 'failed_before_send',
        reason: 'revoked',
        error: `协助步骤 ${step} 前授权、信任、时效或机器登记已变化，已停止后续步骤`,
      };
    }
    if (!options.nodes.connected(recipient)) {
      return {
        outcome: 'failed_before_send',
        reason: 'assist_failed',
        error: `协助步骤 ${step} 前节点 ${recipient} 已离线`,
      };
    }
    const payload: Omit<NodeExecutorAssist, 'id'> = {
      kind: 'executor_assist',
      step,
      request,
    };
    let reply: { ok?: boolean; confirmed?: string; error?: string; code?: string } | undefined;
    try {
      reply = await options.nodes.send(
        recipient,
        payload,
        ASSIST_COMMAND_TIMEOUT_MS,
        options.valid,
      ) as { ok?: boolean; confirmed?: string; error?: string; code?: string } | undefined;
    } catch (err) {
      if ((err instanceof NodeAway || err instanceof NodeCommandTimeout) && err.phase === 'queued') {
        return {
          outcome: 'failed_before_send',
          reason: 'revoked',
          error: err.message || '命令下发前机器登记、信任或授权已变化，未向节点派发',
        };
      }
      if (err instanceof NodeRefused) {
        return {
          outcome: 'failed_before_send',
          reason: 'assist_failed',
          error: err.message || `节点 ${recipient} 拒绝执行受控协助步骤 ${step}`,
        };
      }
      // Post-send timeout / disconnect / handed_out unknown receipt: NEVER fake terminal failure!
      return {
        outcome: 'receipt_unknown',
        step,
        error: err instanceof Error ? err.message : String(err),
      };
    }
    if (reply && reply.ok === false) {
      return {
        outcome: 'failed_before_send',
        reason: 'assist_failed',
        error: typeof reply.error === 'string' && reply.error.trim() ? reply.error.trim() : '受控 SSH/SFTP 协助步骤未通过',
        ...(typeof reply.code === 'string' ? { errorCode: reply.code } : {}),
      };
    }
    if (!reply || reply.ok !== true || reply.confirmed !== expectedToken) {
      return {
        outcome: 'receipt_unknown',
        step,
        error: `受控协助步骤 ${step} 回执不完整或令牌不匹配，保持互斥并转入只读对账`,
      };
    }
  }
  return { outcome: 'confirmed', token: expectedToken };
}

export type AssistedPreludeOutcome =
  | { status: 'proceed' }
  | { status: 'probed'; report?: NodeExecutorReport; afterVersion: string | null }
  | { status: 'failed'; reason: 'revoked' | 'assist_failed'; error: string }
  | { status: 'reconcile'; reason: 'receipt' | 'offline' };

export async function runAssistedPrelude(options: {
  nodes: Pick<Nodes, 'send' | 'connected'>;
  job: ExecutorUpdateJobView;
  valid: () => boolean;
  probeTimeoutMs: number;
}): Promise<AssistedPreludeOutcome> {
  const res = await confirmExecutorAssistance({
    nodes: options.nodes,
    job: options.job,
    valid: options.valid,
  }).catch((err: unknown): AssistConfirmOutcome => ({
    outcome: 'receipt_unknown',
    step: 'trigger',
    error: err instanceof Error ? err.message : String(err),
  }));
  if (res.outcome === 'failed_before_send') {
    return { status: 'failed', reason: res.reason, error: res.error };
  }
  if (res.outcome === 'receipt_unknown') {
    return { status: 'reconcile', reason: options.nodes.connected(options.job.machine_id) ? 'receipt' : 'offline' };
  }
  if (!options.valid()) {
    return { status: 'failed', reason: 'revoked', error: '协助授权、信任、时效或机器登记已变化，已中止下发' };
  }
  if (options.job.assist?.action !== 'readonly_probe') {
    return { status: 'proceed' };
  }
  try {
    const report = await options.nodes.send(
      options.job.machine_id,
      { kind: 'probe' },
      options.probeTimeoutMs,
      options.valid,
    ) as NodeExecutorReport | undefined;
    const afterVersion = report?.executors.find((e) => e.executor === options.job.executor)?.version ?? null;
    return { status: 'probed', report, afterVersion };
  } catch (err) {
    if ((err instanceof NodeAway || err instanceof NodeCommandTimeout) && err.phase === 'queued') {
      return { status: 'failed', reason: 'revoked', error: err.message || '只读探测派发前授权或机器登记已变化' };
    }
    if (err instanceof NodeRefused) {
      return { status: 'failed', reason: 'assist_failed', error: err.message || '只读探测被节点拒绝' };
    }
    return { status: 'reconcile', reason: options.nodes.connected(options.job.machine_id) ? 'receipt' : 'offline' };
  }
}
