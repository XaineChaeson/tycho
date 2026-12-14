// Controlled SSH/SFTP assisted executor installation/repair gate and orchestrator.
// Completely independent of AI turns: enforces closed action allowlist, explicit Host-stored
// helper trust, project authorization, config permission checks, pinned Ed25519 host key,
// and relative TTL; falls back to local minimal bootstrap when SSH assist is unavailable.
import { registry } from '../adapters/registry.ts';
import {
  ALLOWED_ASSIST_ACTIONS,
  type ExecutorAssistAction,
  type ExecutorAssistTransfer,
  type NodeExecutorAssist,
} from '../shared/node-protocol.ts';
import type { ExecutorJobAssistMeta, ExecutorUpdateJobView } from '../shared/executor-updates.ts';
import { AssistGateError, InputError } from './errors.ts';
import type { Ledger } from './ledger.ts';
import type { Machines } from './machines.ts';
import type { Nodes } from './nodes.ts';

const HELPER_TRUST_SETTING_KEY = 'wp4_helper_trust_v1';
const ASSIST_COMMAND_TIMEOUT_MS = 180_000;
const MIN_TTL_MS = 1_000;
const MAX_TTL_MS = 600_000;
export const DEFAULT_ASSIST_TTL_MS = 300_000;
const ED25519_FINGERPRINT_RE = /^SHA256:[A-Za-z0-9+/=]{16,128}$/;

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
  if (options.hostKeySha256 && trust && options.hostKeySha256 !== trust.host_key_fingerprint) {
    throw new AssistGateError('HELPER_NOT_TRUSTED', '协助通道请求的主机密钥指纹与主机登记不一致');
  }
  if (!options.nodes.connected(helper.id)) {
    throw new InputError(`协助机器「${helper.id}」当前离线，无法执行受控协助`);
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

export async function confirmExecutorAssistance(options: {
  nodes: Pick<Nodes, 'send' | 'connected'>;
  job: ExecutorUpdateJobView;
  valid: () => boolean;
}): Promise<{ ok: boolean; error?: string; errorCode?: string }> {
  const assist = options.job.assist;
  if (!assist || !options.job.attempt_id) {
    return { ok: false, error: '缺少受控协助元数据' };
  }
  if (!options.valid()) {
    return { ok: false, error: '协助授权或机器登记已变化，已中止' };
  }
  if (!options.nodes.connected(assist.helper_machine_id)) {
    return { ok: false, error: `协助机器 ${assist.helper_machine_id} 已离线` };
  }
  if (!(ALLOWED_ASSIST_ACTIONS as readonly string[]).includes(assist.action)) {
    throw new AssistGateError('ACTION_NOT_IN_ALLOWLIST', `受控协助动作不在白名单内：${assist.action}`);
  }
  const steps: readonly ('prepare' | 'trigger' | 'consume')[] = assist.transfer
    ? ['prepare', 'trigger', 'consume']
    : ['prepare', 'consume'];
  for (const step of steps) {
    if (!options.valid()) {
      return { ok: false, error: '协助过程中机器登记或项目授权已变化，已停止后续步骤' };
    }
    const payload: Omit<NodeExecutorAssist, 'id'> = {
      kind: 'executor_assist',
      step,
      request: {
        helper_uid: assist.helper_uid,
        helper_node_id: assist.helper_node_id,
        target_uid: assist.target_uid,
        target_node_id: assist.target_node_id,
        project: assist.project,
        executor: assist.executor,
        action: step === 'prepare' && assist.transfer ? 'staged_verified_transfer' : assist.action,
        fingerprint: assist.fingerprint,
        authorized_ttl_ms: assist.authorized_ttl_ms,
        expires: assist.expires,
        attempt: options.job.attempt_id,
        plan: assist.plan,
        ...(assist.transfer ? { transfer: assist.transfer } : {}),
      },
    };
    const reply = await options.nodes.send(
      assist.helper_machine_id,
      payload,
      ASSIST_COMMAND_TIMEOUT_MS,
      options.valid,
    ) as { ok?: boolean; error?: string; code?: string } | undefined;
    if (!reply || reply.ok !== true) {
      return {
        ok: false,
        error: typeof reply?.error === 'string' && reply.error.trim() ? reply.error.trim() : '受控 SSH/SFTP 协助步骤未通过',
        ...(typeof reply?.code === 'string' ? { errorCode: reply.code } : {}),
      };
    }
  }
  return { ok: true };
}
