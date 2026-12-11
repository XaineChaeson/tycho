// The executors this program ships, in one place. The service hands them to the accounts,
// the dispatcher, the Runner and the pages, and a machine's client asks the same set about
// itself (docs/design/nodes.md §1.2): which executors exist is this program's own fact, not
// something a setting or a machine decides. An account names one of these and nothing else.
import { claudeAdapter } from './claude.ts';
import { codexAdapter } from './codex.ts';
import { dshAdapter } from './dsh.ts';
import { geminiAdapter } from './gemini.ts';
import type { Adapter, ExecutorIsolationCapability, IsolationBackendMechanism, RouterSteerCapability } from './types.ts';
import { compareVersions, versionOf } from './version.ts';

const BUILTIN_ADAPTERS = { claude: claudeAdapter, codex: codexAdapter, dsh: dshAdapter, gemini: geminiAdapter };
export type ExecutorId = keyof typeof BUILTIN_ADAPTERS;
export const EXECUTOR_IDS = Object.keys(BUILTIN_ADAPTERS) as ExecutorId[];
export const ADAPTERS: Record<string, Adapter> = BUILTIN_ADAPTERS;

export function isRouterExecutor(value: unknown): value is Exclude<ExecutorId, 'dsh'> {
  return typeof value === 'string' && Object.hasOwn(ADAPTERS, value) && ADAPTERS[value]?.canRoute === true;
}

export function manualResumeCommand(executor: string | null | undefined, session: string | null): string | null {
  if (!executor || !session || !/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(session)) return null;
  const prefix = ADAPTERS[executor]?.manualResumePrefix;
  return prefix ? `${prefix} ${session}` : null;
}

export function routerSteerForAdapter(
  adapter: Pick<Adapter, 'routerSteer'> | undefined,
  version?: string | null,
  label = 'executor',
): RouterSteerCapability {
  if (!adapter) return { supported: false, reason: `未知执行器：${label}` };
  const declared = adapter.routerSteer;
  if (!declared.supported || !declared.minVersion) return declared;
  const parsed = typeof version === 'string' ? versionOf(version) : undefined;
  if (parsed === undefined) {
    return {
      supported: false,
      reason: `${label} 版本未知，无法确认是否满足实时插入最低版本 ${declared.minVersion}`,
    };
  }
  if (compareVersions(parsed, declared.minVersion) < 0) {
    return {
      supported: false,
      reason: `${label} 当前版本 ${parsed} 低于实时插入最低版本 ${declared.minVersion}`,
    };
  }
  return declared;
}

export function routerSteerCapability(
  executor: string | undefined,
  version?: string | null,
): RouterSteerCapability {
  if (!executor) return { supported: false, reason: '未指定执行器' };
  return routerSteerForAdapter(ADAPTERS[executor], version, executor);
}

export function supportsRouterSteer(
  executor: string | undefined,
  version?: string | null,
): boolean {
  return routerSteerCapability(executor, version).supported;
}

export function isolationForAdapter(
  adapter: Pick<Adapter, 'isolation'> | undefined,
  label = 'executor',
): ExecutorIsolationCapability {
  if (!adapter) {
    return {
      supported: false,
      reason: `未知执行器：${label}`,
      requirements: [],
    };
  }
  return adapter.isolation;
}

export function executorIsolationCapability(
  executor: string | undefined,
): ExecutorIsolationCapability {
  if (!executor) {
    return {
      supported: false,
      reason: '未指定执行器',
      requirements: [],
    };
  }
  return isolationForAdapter(ADAPTERS[executor], executor);
}

export function supportsExecutorIsolation(
  executor: string | undefined,
  mechanism?: IsolationBackendMechanism,
): boolean {
  const cap = executorIsolationCapability(executor);
  if (!cap.supported) return false;
  return mechanism === undefined ? cap.mechanisms.length > 0 : cap.mechanisms.includes(mechanism);
}
