// Controlled, closed-allowlist SSH/SFTP assist channel (architecture contract §5.2.1 & M-06).
// Enforces five non-bypassable local gates:
//   1. Closed action allowlist (`readonly_probe`, `staged_verified_transfer`, `controlled_install_trigger`)
//   2. Helper config file security (`lstat` non-symlink, regular file, owner UID match, `0600` mode, <= 7d expiry)
//   3. Strict pinned Ed25519 host key (`StrictHostKeyChecking=yes`, `BatchMode=yes`, `ForwardAgent=no`, `ClearAllForwardings=yes`)
//   4. Explicit target `--machine-uid` & `--data-dir` binding (no default dataDir assumption, no hardcoded `/usr/bin/ssh`)
//   5. Optional SFTP staged transfer verifies exact SHA-256 checksum & safe basename; zero arbitrary shell or service startup.
import { execFile, execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { basename, isAbsolute, join, resolve } from 'node:path';
import { promisify } from 'node:util';
import {
  ALLOWED_ASSIST_ACTIONS,
  type ExecutorAssistAction,
  type ExecutorAssistance,
} from '../shared/node-protocol.ts';
import { existingIdentity } from './client-identity.ts';

export const ASSIST_CONFIG_FILENAME = 'executor-assist.json';
export const ASSIST_MAX_CONFIG_TTL_MS = 7 * 24 * 60 * 60 * 1000; // 7 days hard ceiling
export const ASSIST_MAX_REQUEST_TTL_MS = 10 * 60 * 1000; // 10 minutes per-request ceiling
const ALLOWED_ACTION_SET: ReadonlySet<string> = new Set(ALLOWED_ASSIST_ACTIONS);
const SAFE_ARTIFACT_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const SHA256_HEX_RE = /^[a-f0-9]{64}$/;

export type NodeAssistErrorCode =
  | 'HELPER_NOT_TRUSTED'
  | 'HELPER_CONFIG_INSECURE_PERMISSIONS'
  | 'ACTION_NOT_IN_ALLOWLIST'
  | 'ASSIST_VERIFICATION_FAILED';

export class NodeAssistError extends Error {
  readonly code: NodeAssistErrorCode;

  constructor(code: NodeAssistErrorCode, message: string) {
    super(message);
    this.name = 'NodeAssistError';
    this.code = code;
  }
}

export interface AssistLocalContext {
  dir: string;
  node: string;
  machineUid?: string;
  principal?: () => string;
  now?: () => number;
  platform?: NodeJS.Platform;
  uid?: () => number;
  resolveBinary?: (tool: 'ssh' | 'sftp') => string;
  runSsh?: (binary: string, args: string[], timeoutMs: number) => Promise<void>;
  runSftp?: (binary: string, args: string[], timeoutMs: number) => Promise<void>;
}

export interface AssistPolicyFile {
  helper_uid: string;
  helper_node_id: string;
  target_uid: string;
  target_node_id: string;
  project: string;
  executor: string;
  allowed_actions: ExecutorAssistAction[];
  address: string;
  user: string;
  port: number;
  hostKey: string;
  target_data_dir: string;
  staging_dir?: string;
  target_staging_dir?: string;
  expires: number;
}

const hashJson = (value: unknown): string => createHash('sha256').update(JSON.stringify(value)).digest('hex');

export function assistTokenOf(request: ExecutorAssistance): string {
  return hashJson([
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
  ]);
}

export function assistIdentity(dataDir: string, expectedNodeId?: string, machineUid?: string): AssistLocalContext {
  const identity = existingIdentity(dataDir);
  if (!identity || (expectedNodeId && identity.id !== expectedNodeId)) {
    throw new NodeAssistError('ASSIST_VERIFICATION_FAILED', 'SSH 协助未核实：节点登记标识不符');
  }
  return { dir: identity.dir, node: identity.id, ...(machineUid ? { machineUid } : {}) };
}

function defaultPrincipal(platform: NodeJS.Platform = process.platform): string {
  if (platform !== 'win32') return String(process.getuid!());
  const root = process.env.SystemRoot;
  if (!root || !/^[a-z]:\\/i.test(root)) {
    throw new NodeAssistError('ASSIST_VERIFICATION_FAILED', 'SSH 协助未核实：无法定位系统目录');
  }
  const sid = execFileSync(join(root, 'System32', 'whoami.exe'), ['/user', '/fo', 'csv', '/nh'], {
    windowsHide: true,
    encoding: 'utf8',
    timeout: 3000,
    maxBuffer: 4096,
    stdio: ['ignore', 'pipe', 'ignore'],
  }).match(/,"(S-1-[0-9-]+)"\s*$/)?.[1];
  if (!sid) throw new NodeAssistError('ASSIST_VERIFICATION_FAILED', 'SSH 协助未核实：无法读取当前用户 SID');
  return sid;
}

function ownerDigest(local: AssistLocalContext): string {
  const principal = (local.principal ?? (() => defaultPrincipal(local.platform)))();
  return hashJson([local.node, local.machineUid ?? null, principal]);
}

function requestsFolder(local: AssistLocalContext): string {
  return join(local.dir, 'executor-assist-requests');
}

function resolveTrustedTool(tool: 'ssh' | 'sftp'): string {
  const candidates = [
    `/usr/bin/${tool}`,
    `/bin/${tool}`,
    `/usr/local/bin/${tool}`,
    `/opt/homebrew/bin/${tool}`,
  ];
  for (const path of candidates) {
    if (existsSync(path)) return path;
  }
  throw new NodeAssistError('ASSIST_VERIFICATION_FAILED', `协助机未找到受信任的 ${tool} 客户端`);
}

// Gate 3: non-symlink, regular file, owner UID match, mode 0600 (zero group/other bits), <= 7d expiry.
export function loadVerifiedAssistPolicy(
  configPath: string,
  options: { now?: number; platform?: NodeJS.Platform; currentUid?: number } = {},
): AssistPolicyFile {
  const platform = options.platform ?? process.platform;
  const now = options.now ?? Date.now();
  let st;
  try {
    st = lstatSync(configPath);
  } catch {
    throw new NodeAssistError('HELPER_NOT_TRUSTED', '协助机缺少本地协助许可配置');
  }
  if (st.isSymbolicLink() || !st.isFile()) {
    throw new NodeAssistError('HELPER_CONFIG_INSECURE_PERMISSIONS', '协助配置文件不能是符号链接或非普通文件');
  }
  if (platform !== 'win32') {
    const uid = options.currentUid ?? process.getuid?.();
    if (uid !== undefined && st.uid !== uid) {
      throw new NodeAssistError('HELPER_CONFIG_INSECURE_PERMISSIONS', '协助配置文件属主必须为当前运行用户');
    }
    if ((st.mode & 0o077) !== 0) {
      throw new NodeAssistError('HELPER_CONFIG_INSECURE_PERMISSIONS', '协助配置文件权限过宽，必须仅当前用户可读（0600）');
    }
  }
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(configPath, 'utf8'));
  } catch {
    throw new NodeAssistError('ASSIST_VERIFICATION_FAILED', '协助配置文件不是合法 JSON');
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new NodeAssistError('ASSIST_VERIFICATION_FAILED', '协助配置格式无效');
  }
  const policy = raw as Partial<AssistPolicyFile>;
  if (
    !Number.isSafeInteger(policy.expires)
    || policy.expires! <= now
    || policy.expires! > now + ASSIST_MAX_CONFIG_TTL_MS
  ) {
    throw new NodeAssistError('HELPER_CONFIG_INSECURE_PERMISSIONS', '协助配置已过期或超过 7 天硬上限');
  }
  if (
    typeof policy.address !== 'string' || !/^[a-z0-9][a-z0-9.-]{0,252}$/i.test(policy.address)
    || typeof policy.user !== 'string' || !/^[a-z0-9_][a-z0-9_.-]{0,63}$/i.test(policy.user)
    || !Number.isInteger(policy.port) || policy.port! < 1 || policy.port! > 65535
    || typeof policy.hostKey !== 'string'
    || typeof policy.target_data_dir !== 'string' || policy.target_data_dir.trim() === ''
    || /[\r\n\0'"`$\\;|&<>]/.test(policy.target_data_dir)
    || !Array.isArray(policy.allowed_actions) || policy.allowed_actions.length === 0
  ) {
    throw new NodeAssistError('ASSIST_VERIFICATION_FAILED', '协助配置缺少合法的目标地址、用户、端口或数据目录');
  }
  for (const act of policy.allowed_actions) {
    if (!ALLOWED_ACTION_SET.has(act)) {
      throw new NodeAssistError('ACTION_NOT_IN_ALLOWLIST', `协助配置包含不在白名单内的动作：${String(act)}`);
    }
  }
  return policy as AssistPolicyFile;
}

function assertActionAllowed(action: unknown): asserts action is ExecutorAssistAction {
  if (typeof action !== 'string' || !ALLOWED_ACTION_SET.has(action)) {
    throw new NodeAssistError('ACTION_NOT_IN_ALLOWLIST', `拒绝不在受控白名单内的协助动作：${String(action)}`);
  }
}

function buildPinnedSshOptions(knownHostsFile: string): string[] {
  return [
    '-F', 'none',
    ...[
      'StrictHostKeyChecking=yes',
      'BatchMode=yes',
      'HostKeyAlias=tycho-assist-target',
      `UserKnownHostsFile=${knownHostsFile}`,
      'GlobalKnownHostsFile=none',
      'HostKeyAlgorithms=ssh-ed25519',
      'UpdateHostKeys=no',
      'VerifyHostKeyDNS=no',
      'ForwardAgent=no',
      'ClearAllForwardings=yes',
      'ConnectTimeout=8',
      'ConnectionAttempts=1',
      'PreferredAuthentications=publickey',
    ].flatMap((opt) => ['-o', opt]),
  ];
}

function verifyEd25519HostKey(hostKeyBase64: string, expectedFingerprint: string): void {
  const key = Buffer.from(hostKeyBase64, 'base64');
  const fingerprint = 'SHA256:' + createHash('sha256').update(key).digest('base64').replace(/=$/, '');
  if (
    key.toString('base64') !== hostKeyBase64
    || key.length !== 51
    || key.subarray(0, 19).toString('hex') !== '0000000b7373682d6564323535313900000020'
    || fingerprint !== expectedFingerprint
  ) {
    throw new NodeAssistError('HELPER_NOT_TRUSTED', '目标 SSH 主机公钥指纹不匹配');
  }
}

function verifyFileSha256(filePath: string, expectedSha256: string): void {
  if (!SHA256_HEX_RE.test(expectedSha256)) {
    throw new NodeAssistError('ASSIST_VERIFICATION_FAILED', '传输制品缺少合法 SHA-256 摘要');
  }
  const actual = createHash('sha256').update(readFileSync(filePath)).digest('hex');
  if (actual !== expectedSha256) {
    throw new NodeAssistError('ASSIST_VERIFICATION_FAILED', '传输制品 SHA-256 校验不匹配');
  }
}

function advanceRequest(local: AssistLocalContext, token: string, from: 'pending' | 'ready'): void {
  if (!SHA256_HEX_RE.test(token)) {
    throw new NodeAssistError('ASSIST_VERIFICATION_FAILED', '协助令牌格式无效');
  }
  const now = (local.now ?? Date.now)();
  const base = join(requestsFolder(local), token);
  const proof = JSON.parse(readFileSync(`${base}.${from}`, 'utf8')) as {
    owner?: string;
    token?: string;
    local_deadline?: number;
    transfer?: { artifact_name: string; sha256: string };
  };
  if (
    proof.owner !== ownerDigest(local)
    || typeof proof.local_deadline !== 'number'
    || proof.local_deadline <= now
    || proof.token !== token
  ) {
    throw new NodeAssistError('ASSIST_VERIFICATION_FAILED', '协助令牌归属不符或已到期');
  }
  if (from === 'ready' && proof.transfer) {
    const stagedPath = join(local.dir, 'assist-staged', proof.transfer.artifact_name);
    if (!existsSync(stagedPath)) {
      throw new NodeAssistError('ASSIST_VERIFICATION_FAILED', '未找到已传输的制品文件');
    }
    verifyFileSha256(stagedPath, proof.transfer.sha256);
  }
  renameSync(`${base}.${from}`, `${base}.${from === 'pending' ? 'ready' : 'used'}`);
}

// Invoked on the target node by the closed remote SSH command:
//   tycho node assist-confirm --machine-uid <uid> --data-dir <dir> --token <token>
export function acceptAssistConfirm(local: AssistLocalContext, token: string): void {
  try {
    advanceRequest(local, token, 'pending');
  } catch (err) {
    if (err instanceof NodeAssistError) throw err;
    throw new NodeAssistError('ASSIST_VERIFICATION_FAILED', 'SSH 协助确认未通过');
  }
}

async function runHelperTrigger(local: AssistLocalContext, request: ExecutorAssistance, token: string): Promise<void> {
  const platform = local.platform ?? process.platform;
  const now = (local.now ?? Date.now)();
  if (local.node !== request.helper_node_id || (!local.runSsh && !local.runSftp && !['darwin', 'linux'].includes(platform))) {
    throw new NodeAssistError('HELPER_NOT_TRUSTED', '协助节点身份或平台不受支持');
  }
  const policy = loadVerifiedAssistPolicy(join(local.dir, ASSIST_CONFIG_FILENAME), {
    now,
    platform,
    ...(local.uid ? { currentUid: local.uid() } : {}),
  });
  if (
    policy.helper_uid !== request.helper_uid
    || policy.helper_node_id !== request.helper_node_id
    || policy.target_uid !== request.target_uid
    || policy.target_node_id !== request.target_node_id
    || policy.project !== request.project
    || policy.executor !== request.executor
    || !policy.allowed_actions.includes(request.action)
  ) {
    throw new NodeAssistError('HELPER_NOT_TRUSTED', '协助配置与本次授权范围不匹配');
  }
  verifyEd25519HostKey(policy.hostKey, request.fingerprint);
  const timeoutMs = Math.min(15_000, Math.max(1_000, request.authorized_ttl_ms));
  const temp = mkdtempSync(join(local.dir, 'assist-key-'));
  try {
    const hosts = join(temp, 'known_hosts');
    if (!local.runSsh && !local.runSftp && /[\s%"'$\\]/.test(hosts)) {
      throw new NodeAssistError('ASSIST_VERIFICATION_FAILED', '临时主机公钥文件路径包含不安全字符');
    }
    writeFileSync(hosts, `tycho-assist-target ssh-ed25519 ${policy.hostKey}\n`, { mode: 0o600, flag: 'wx' });
    const pinned = buildPinnedSshOptions(hosts);

    if (request.action === 'staged_verified_transfer') {
      const transfer = request.transfer;
      if (!transfer || !SAFE_ARTIFACT_NAME_RE.test(transfer.artifact_name) || !SHA256_HEX_RE.test(transfer.sha256)) {
        throw new NodeAssistError('ASSIST_VERIFICATION_FAILED', '受控 SFTP 传输缺少合法制品名或 SHA-256');
      }
      if (!policy.staging_dir || !isAbsolute(policy.staging_dir) || !policy.target_staging_dir) {
        throw new NodeAssistError('HELPER_NOT_TRUSTED', '协助配置未声明允许的 SFTP 暂存目录');
      }
      const localArtifact = resolve(policy.staging_dir, basename(transfer.artifact_name));
      if (!localArtifact.startsWith(resolve(policy.staging_dir))) {
        throw new NodeAssistError('ASSIST_VERIFICATION_FAILED', '制品路径越界');
      }
      verifyFileSha256(localArtifact, transfer.sha256);
      const batchFile = join(temp, 'sftp.batch');
      const remoteDest = `${policy.target_staging_dir.replace(/[\\/]+$/, '')}/${transfer.artifact_name}`;
      writeFileSync(batchFile, `put "${localArtifact}" "${remoteDest}"\n`, { mode: 0o600, flag: 'wx' });
      const sftpArgs = [...pinned, '-P', String(policy.port), '-b', batchFile, `${policy.user}@${policy.address}`];
      const sftpBin = (local.resolveBinary ?? resolveTrustedTool)('sftp');
      if (local.runSftp) {
        await local.runSftp(sftpBin, sftpArgs, timeoutMs);
      } else {
        await promisify(execFile)(sftpBin, sftpArgs, { timeout: timeoutMs, maxBuffer: 4096, killSignal: 'SIGKILL' });
      }
    }

    // Closed remote confirmation command carrying explicit --machine-uid and --data-dir.
    const remoteCmd = `tycho node assist-confirm --machine-uid ${request.target_uid} --data-dir ${policy.target_data_dir} --token ${token}`;
    const sshArgs = [...pinned, '-T', '-n', '-p', String(policy.port), '-l', policy.user, policy.address, remoteCmd];
    const sshBin = (local.resolveBinary ?? resolveTrustedTool)('ssh');
    if (local.runSsh) {
      await local.runSsh(sshBin, sshArgs, timeoutMs);
    } else {
      await promisify(execFile)(sshBin, sshArgs, { timeout: timeoutMs, maxBuffer: 4096, killSignal: 'SIGKILL' });
    }
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}

export function assistContextForStep(
  dataDir: string,
  nodeId: string,
  step: 'prepare' | 'trigger' | 'consume',
  request: ExecutorAssistance,
  overrides?: Partial<Omit<AssistLocalContext, 'dir' | 'node'>>,
): AssistLocalContext {
  const expectedUid = step === 'trigger' ? request.helper_uid : request.target_uid;
  if (overrides?.machineUid && overrides.machineUid !== expectedUid) {
    throw new NodeAssistError('ASSIST_VERIFICATION_FAILED', '节点登记 UID 与受控协助请求不匹配');
  }
  const base = assistIdentity(dataDir, nodeId, overrides?.machineUid ?? expectedUid);
  return overrides ? { ...base, ...overrides, machineUid: overrides.machineUid ?? expectedUid } : base;
}

export async function executeExecutorAssist(
  local: AssistLocalContext,
  step: 'prepare' | 'trigger' | 'consume',
  request: ExecutorAssistance,
): Promise<{ ok: true; confirmed: string }> {
  assertActionAllowed(request.action);
  const now = (local.now ?? Date.now)();
  if (
    !Number.isSafeInteger(request.authorized_ttl_ms)
    || request.authorized_ttl_ms <= 0
    || request.authorized_ttl_ms > ASSIST_MAX_REQUEST_TTL_MS
    || request.helper_node_id === request.target_node_id
    || request.helper_uid === request.target_uid
    || !SHA256_HEX_RE.test(request.plan)
  ) {
    throw new NodeAssistError('ASSIST_VERIFICATION_FAILED', '协助请求参数或有效期无效');
  }
  const token = assistTokenOf(request);
  if (step === 'trigger') {
    await runHelperTrigger(local, request, token);
    return { ok: true, confirmed: token };
  }
  if (local.node !== request.target_node_id || (local.machineUid && local.machineUid !== request.target_uid)) {
    throw new NodeAssistError('ASSIST_VERIFICATION_FAILED', '目标节点登记标识与协助请求不匹配');
  }
  if (step === 'consume') {
    advanceRequest(local, token, 'ready');
    return { ok: true, confirmed: token };
  }
  if (step === 'prepare') {
    const dir = requestsFolder(local);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    for (const name of readdirSync(dir)) {
      if (/^[a-f0-9]{64}\.(pending|ready|used)$/.test(name) && statSync(join(dir, name)).mtimeMs < now - ASSIST_MAX_REQUEST_TTL_MS) {
        rmSync(join(dir, name), { force: true });
      }
      if (name.startsWith(`${token}.`)) {
        throw new NodeAssistError('ASSIST_VERIFICATION_FAILED', '协助令牌已存在，拒绝重放');
      }
    }
    // Use relative TTL anchored to target node's own clock (avoids cross-machine clock skew).
    const localDeadline = now + request.authorized_ttl_ms;
    writeFileSync(
      join(dir, `${token}.pending`),
      JSON.stringify({
        owner: ownerDigest(local),
        token,
        local_deadline: localDeadline,
        ...(request.transfer ? { transfer: request.transfer } : {}),
      }),
      { flag: 'wx', mode: 0o600 },
    );
    return { ok: true, confirmed: token };
  }
  throw new NodeAssistError('ASSIST_VERIFICATION_FAILED', '未知协助步骤');
}
