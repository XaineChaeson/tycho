// The executors this program ships, in one place. The service hands them to the accounts,
// the dispatcher, the Runner and the pages, and a machine's client asks the same set about
// itself (docs/design/nodes.md §1.2): which executors exist is this program's own fact, not
// something a setting or a machine decides. An account names one of these and nothing else.
import { claudeAdapter } from './claude.ts';
import { codexAdapter } from './codex.ts';
import { dshAdapter } from './dsh.ts';
import { geminiAdapter } from './gemini.ts';
import type { Adapter, Executors, ExecutorIsolationCapability, IsolationBackendMechanism, RouterSteerCapability } from './types.ts';
import { compareVersions, versionOf } from './version.ts';

const BUILTIN_ADAPTERS = { claude: claudeAdapter, codex: codexAdapter, dsh: dshAdapter, gemini: geminiAdapter };
export type ExecutorId = keyof typeof BUILTIN_ADAPTERS;
export const EXECUTOR_IDS = Object.keys(BUILTIN_ADAPTERS) as ExecutorId[];
export const ADAPTERS: Record<string, Adapter> = BUILTIN_ADAPTERS;

export function workerRoleError(executors: Executors, executor: string, review: boolean): string | undefined {
  const adapter = Object.hasOwn(executors, executor) ? executors[executor] : undefined;
  if (!adapter) return 'EXECUTOR_UNKNOWN：执行器未登记';
  const required = review ? 'review' : 'worker';
  if (adapter.roles?.[required] !== true) return 'ROLE_NOT_ALLOWED：执行器不支持这项任务';
  return undefined;
}

function registered(executor: string): Adapter {
  const adapter = Object.hasOwn(ADAPTERS, executor) && ADAPTERS[executor];
  if (!adapter) throw new Error('EXECUTOR_UNKNOWN：执行器未登记');
  return adapter;
}

export function requireLeadAccess(executor: string, access: 'readonly' | 'controller', nodeController?: boolean) {
  const adapter = registered(executor);
  if (!isRouterExecutor(executor) || !adapter.lead) throw new Error('ROLE_NOT_ALLOWED：执行器不能担任负责人');
  const allowed = access === 'readonly'
    ? adapter.leadAccess?.readonlyEnforcement === 'tool_sandbox'
    : access === 'controller' && adapter.leadAccess?.controllerSupported === true && (nodeController === undefined || nodeController === true);
  if (!allowed) throw new Error('ACCESS_MODE_UNSUPPORTED：执行器或机器不支持这项本机权限');
  return adapter.lead;
}

export function requireSideAsk(executor: string) {
  const adapter = registered(executor);
  if (adapter.roles?.sideAsk !== true || typeof adapter.sideAsk?.buildLaunch !== 'function' ||
      typeof adapter.sideAsk.parseOutput !== 'function') throw new Error('CAPABILITY_UNSUPPORTED：执行器不支持侧问');
  return adapter.sideAsk;
}

export function isRouterExecutor(value: unknown): value is import('../shared/node-protocol.ts').NodeLeadTurnStart['executor'] {
  if (typeof value !== 'string' || !Object.hasOwn(ADAPTERS, value)) return false;
  const adapter = ADAPTERS[value];
  return adapter?.roles?.lead === true && adapter.canRoute === true &&
    typeof adapter.lead?.locateCommand === 'function' && typeof adapter.lead.buildLaunch === 'function' &&
    typeof adapter.lead.parseLine === 'function';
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
  if (!adapter?.routerSteer) return { supported: false, reason: `未知执行器：${label}` };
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
  if (!adapter?.isolation || (adapter.isolation.supported && !Array.isArray(adapter.isolation.mechanisms))) {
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
  executors: Executors = ADAPTERS,
): ExecutorIsolationCapability {
  if (!executor) {
    return {
      supported: false,
      reason: '未指定执行器',
      requirements: [],
    };
  }
  return isolationForAdapter(Object.hasOwn(executors, executor) ? executors[executor] : undefined, executor);
}

export function supportsExecutorIsolation(
  executor: string | undefined,
  mechanism?: IsolationBackendMechanism,
): boolean {
  const cap = executorIsolationCapability(executor);
  if (!cap.supported) return false;
  return mechanism === undefined ? cap.mechanisms.length > 0 : cap.mechanisms.includes(mechanism);
}
