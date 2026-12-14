// Dispatch uses the machine's reported executor installation and credential state.
// Registration and worker eligibility are resolved exclusively via WP0's adapters/registry.ts
// so unknown, empty, prototype-inherited, or non-worker executors always fail closed (C-04).
import { registry } from '../adapters/registry.ts';
import { executorAuthState } from '../shared/node-protocol.ts';
import type { CredentialCheck, ExecutorDeclarations, MinVersion } from '../adapters/types.ts';
import type { NodeExecutorReport, NodeExecutorStatus, ReportedStatus } from '../shared/node-protocol.ts';

export type Reported = (machineId: string, executor: string) => ReportedStatus | null;

function registeredAdapter(executor: unknown) {
  if (typeof executor !== 'string' || executor.trim() === '' || executor !== executor.trim()) return undefined;
  return registry.get(executor);
}

function eligibleWorkerAdapter(executor: unknown) {
  const entry = registeredAdapter(executor);
  if (!entry) return undefined;
  if (entry.capabilities !== undefined && !registry.supports(executor as string, 'worker')) return undefined;
  return entry;
}

// Unregistered, ineligible, uninstalled, or probe-broken executors block dispatch with factual reasons.
// Advisory fields (minVersion / status.unusable) do not block dispatch.
export function unusableHere(status: NodeExecutorStatus | null, _min?: MinVersion): string | undefined {
  if (status === null) return undefined;
  const entry = registeredAdapter(status.executor);
  if (!entry) return '未注册执行器';
  if (entry.capabilities !== undefined && !registry.supports(status.executor, 'worker')) {
    return '执行器未声明任务执行能力';
  }
  if (!status.installed) {
    if (status.worker_issue === 'denied') return '节点用户没有启动权限';
    if (status.worker_issue === 'runtime') return '缺少命令运行库';
    if (status.worker_issue === 'gui') return '只检测到桌面应用';
    if (status.probe_failure === 'timeout') return '命令核对超时';
    if (status.probe_failure === 'launch') return '命令启动失败';
    if (status.probe_failure === 'version') return '版本核对失败';
    if (status.desktop_present) return '只检测到桌面应用';
    return '没装';
  }
  if (status.probe_failure === 'version' && status.version === null) return '版本核对失败';
  return undefined;
}

// Complete placement-affecting status fingerprint so dispatch wakes whenever probe failure
// or worker issue changes, not only when `installed` flips.
export function placementFingerprint(report: NodeExecutorReport): string {
  return JSON.stringify(report.executors.map((status) => [
    status.executor,
    status.installed,
    status.logged_in,
    status.unusable ?? null,
    status.probe_failure ?? null,
    status.worker_issue ?? null,
    status.credential?.adopted ?? null,
  ]));
}

export function placementListener(wake: (reason: string) => void): (machineId: string, report: NodeExecutorReport) => void {
  const seen = new Map<string, string>();
  return (machineId: string, report: NodeExecutorReport) => {
    const next = placementFingerprint(report);
    if (seen.get(machineId) !== next) {
      seen.set(machineId, next);
      wake('executor_probe');
    }
  };
}

type CredentialDeclarations = Pick<ExecutorDeclarations, 'minVersion' | 'credentialCheck'>;

export function asksAboutToken(
  declarations: CredentialDeclarations | undefined,
): declarations is CredentialDeclarations & { credentialCheck: CredentialCheck } {
  return declarations?.credentialCheck !== undefined;
}

// Credential adoption probe is advisory only: never blocks task dispatch when the executor is installed.
export function accountHere(
  status: NodeExecutorStatus | null,
  declarations: CredentialDeclarations | undefined,
): { ok: true; advisory?: string } | { ok: false; why: string; settled: boolean } {
  const unusable = unusableHere(status, declarations?.minVersion);
  if (unusable !== undefined) return { ok: false, why: unusable, settled: true };
  if (asksAboutToken(declarations) && status?.credential && !status.credential.adopted) {
    return { ok: true, advisory: `账号的令牌在这台机器上可能不会被采用：${status.credential.error ?? '没说原因'}` };
  }
  return { ok: true };
}

export const reportedAuthState = (status: NodeExecutorStatus) => {
  const adapter = eligibleWorkerAdapter(status.executor);
  if (!adapter || !adapter.probe) return 'unusable';
  return executorAuthState(status, { explicitLoginProbe: adapter.loginStatus !== undefined });
};

export const ownLoginHere = (status: NodeExecutorStatus | null): boolean => {
  if (status === null || typeof status !== 'object') return false;
  const adapter = eligibleWorkerAdapter(status.executor);
  if (!adapter || !adapter.probe) return false;
  if (unusableHere(status) !== undefined) return false;
  if (status.logged_in === true) return true;
  if (status.logged_in === false) return false;
  if (status.logged_in === null || status.logged_in === undefined) {
    return adapter.loginStatus === undefined;
  }
  return false;
};

export interface RoundNeed {
  account?: boolean;
}

export const fitsHere = (
  status: NodeExecutorStatus | null,
  need: RoundNeed,
  declarations?: CredentialDeclarations,
): boolean =>
  unusableHere(status, declarations?.minVersion) === undefined
  && (!need.account || accountHere(status, declarations).ok);
