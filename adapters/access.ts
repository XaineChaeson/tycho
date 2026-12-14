import type { Adapter, Executors, ExecutorIsolationCapability, IsolationBackendMechanism, RouterSteerCapability } from './types.ts';
import { compareVersions, versionOf } from './version.ts';
import { ADAPTERS, EXECUTOR_IDS } from './all.ts';
import { registry } from './registry.ts';
import { runtimeAdapter } from './capabilities.ts';
import { remoteLeadAccess } from '../shared/adapter-capabilities.ts';

export { ADAPTERS, EXECUTOR_IDS };

export function registeredAdapter(id: string): Adapter | undefined {
  const adapter = registry.get(id);
  const caps = registry.capabilitiesOf(id);
  return adapter && caps ? runtimeAdapter(adapter, caps) : undefined;
}

export function registeredExecutors(ids: readonly string[] = EXECUTOR_IDS): Record<string, Adapter> {
  const result: Record<string, Adapter> = Object.create(null);
  for (const id of ids) {
    const adapter = registeredAdapter(id);
    if (adapter) result[id] = adapter;
  }
  return result;
}

function allowedBy(executors: Executors, id: string) {
  if (executors === ADAPTERS) return registeredAdapter(id);
  const selected = Object.hasOwn(executors, id) ? executors[id] : undefined;
  const current = registry.get(id);
  if (!selected || !current) return;
  // A freshly registered executor with the same id cannot inherit an earlier grant.
  if ('capabilities' in selected && selected.capabilities !== current.capabilities) return;
  return selected;
}

export function workerRoleError(executors: Executors, executor: string, review: boolean): string | undefined {
  const adapter = allowedBy(executors, executor);
  if (!adapter) return 'EXECUTOR_UNKNOWN：执行器未登记';
  const required = review ? 'review' : 'worker';
  if (!registry.supports(executor, required) || adapter.roles?.[required] !== true) return 'ROLE_NOT_ALLOWED：执行器不支持这项任务';
  return undefined;
}

function registered(executor: string): Adapter {
  const adapter = registeredAdapter(executor);
  if (!adapter) throw new Error('EXECUTOR_UNKNOWN：执行器未登记');
  return adapter;
}

export function requireLeadAccess(executor: string, access: 'readonly' | 'controller', nodeController?: boolean) {
  const adapter = registered(executor);
  if (!isRouterExecutor(executor) || !adapter.lead) throw new Error('ROLE_NOT_ALLOWED：执行器不能担任负责人');
  // Local calls have no node. Remote callers pass an explicit capability, including false if absent.
  const controller = arguments.length < 3 || nodeController === true;
  if (remoteLeadAccess(registry.capabilitiesOf(executor), 'owner', access, controller) !== access) {
    throw new Error('ACCESS_MODE_UNSUPPORTED：执行器或机器不支持这项本机权限');
  }
  return adapter.lead;
}

export function requireSideAsk(executor: string) {
  const adapter = registered(executor);
  if (!registry.supports(executor, 'sideAsk') || typeof adapter.sideAsk?.buildLaunch !== 'function' ||
      typeof adapter.sideAsk.parseOutput !== 'function') throw new Error('CAPABILITY_UNSUPPORTED：执行器不支持侧问');
  return adapter.sideAsk;
}

export function isRouterExecutor(value: unknown): value is import('../shared/node-protocol.ts').NodeLeadTurnStart['executor'] {
  if (typeof value !== 'string' || !registry.supports(value, 'lead')) return false;
  const adapter = registeredAdapter(value);
  return adapter?.roles?.lead === true && adapter.canRoute === true &&
    typeof adapter.lead?.locateCommand === 'function' && typeof adapter.lead.buildLaunch === 'function' &&
    typeof adapter.lead.parseLine === 'function';
}

export function manualResumeCommand(executor: string | null | undefined, session: string | null): string | null {
  if (!executor || !session || !/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(session)) return null;
  const prefix = registeredAdapter(executor)?.manualResumePrefix;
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
  return routerSteerForAdapter(registeredAdapter(executor), version, executor);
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
  const supplied = isolationForAdapter(allowedBy(executors, executor), executor);
  if (!supplied.supported) return supplied;
  const declared = registry.isolationOf(executor);
  if (!declared.supported) return declared;
  const mechanisms = supplied.mechanisms.filter(mechanism => declared.mechanisms.includes(mechanism));
  return mechanisms.length ? { ...declared, mechanisms }
    : { supported: false, reason: '没有共同的隔离能力', requirements: [] };
}

export function supportsExecutorIsolation(
  executor: string | undefined,
  mechanism?: IsolationBackendMechanism,
): boolean {
  const cap = executorIsolationCapability(executor);
  if (!cap.supported) return false;
  return mechanism === undefined ? cap.mechanisms.length > 0 : cap.mechanisms.includes(mechanism);
}
