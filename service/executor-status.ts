// Dispatch uses the machine’s reported executor installation and credential state.
import { ADAPTERS } from '../adapters/all.ts';
import { executorAuthState } from '../shared/node-protocol.ts';
import type { CredentialCheck, ExecutorDeclarations, MinVersion } from '../adapters/types.ts';
import type { NodeExecutorReport, NodeExecutorStatus, ReportedStatus } from '../shared/node-protocol.ts';

export type Reported = (machineId: string, executor: string) => ReportedStatus | null;

// Only an uninstalled executor blocks dispatch. minVersion / status.unusable are advisory only.
export function unusableHere(status: NodeExecutorStatus | null, _min?: MinVersion): string | undefined {
  if (status === null) return undefined;
  if (status.worker_issue === 'denied') return '节点用户没有启动权限';
  if (status.worker_issue === 'runtime') return '缺少命令运行库';
  if (status.probe_failure === 'timeout') return '命令核对超时';
  if (status.probe_failure === 'launch') return '命令启动失败';
  if (status.probe_failure === 'version') return '版本核对失败';
  if (!status.installed) return status.desktop_present ? '只发现桌面应用，缺少命令行工具' : '没装';
  return undefined;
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

const hasExplicitLoginProbe = (status: NodeExecutorStatus) => ADAPTERS[status.executor]?.loginStatus !== undefined;

export const reportedAuthState = (status: NodeExecutorStatus) =>
  executorAuthState(status, { explicitLoginProbe: hasExplicitLoginProbe(status) });

export const ownLoginHere = (status: NodeExecutorStatus | null): boolean =>
  status !== null && unusableHere(status) === undefined && (status.logged_in ?? !hasExplicitLoginProbe(status));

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

export function placementListener(wake: () => void) {
  const placementReports = new Map<string,string>();
  return (machineId: string, report: NodeExecutorReport) => {
    const placement = JSON.stringify(report.executors.map((status) => [
      status.executor, status.installed, status.logged_in, status.unusable ?? null,
      status.credential?.adopted,
    ]));
    if (placementReports.get(machineId) !== placement) {
      placementReports.set(machineId, placement);
      wake();
    }
  };
}
