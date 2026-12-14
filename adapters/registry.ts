// Builtins stay owned by ADAPTERS. No provider discovery or loading from a request or setting.
import { ADAPTERS } from './all.ts';
import type { Adapter, ExecutorIsolationCapability } from './types.ts';
import { allowsRole, type AdapterCapabilities, type AdapterRole } from '../shared/adapter-capabilities.ts';

type Entry = Adapter & { capabilities?: AdapterCapabilities };
export interface AdapterRegistry {
  get(id: string): Entry | undefined;
  capabilitiesOf(id: string): AdapterCapabilities | undefined;
  supports(id: string, role: AdapterRole): boolean;
  isolationOf(id: string): ExecutorIsolationCapability;
}

const testEntries = new Map<string, Entry>();
function get(id: string): Entry | undefined {
  return Object.hasOwn(ADAPTERS,id) ? ADAPTERS[id] : testEntries.get(id);
}

export const registry: AdapterRegistry = Object.freeze({
  get,
  capabilitiesOf: (id: string) => get(id)?.capabilities,
  supports: (id: string, role: AdapterRole) => allowsRole(get(id)?.capabilities,role),
  isolationOf(id: string): ExecutorIsolationCapability {
    const entry = get(id);
    const cap = entry?.capabilities ? entry.capabilities.isolation : entry?.isolation;
    if (cap?.supported === false || (cap?.supported === true && Array.isArray(cap.mechanisms) && cap.mechanisms.length)) return cap;
    return { supported: false, requirements: [], reason: '未声明隔离能力' };
  },
});

export function registerTestAdapter(id: string, adapter: Adapter & { capabilities: AdapterCapabilities }): () => void {
  if (process.env.TYCHO_TEST_GUARD !== '1' || !process.env.NODE_TEST_CONTEXT) throw new Error('仅测试可注册执行器');
  if (!/^[a-z][a-z0-9-]*$/.test(id) || id in ADAPTERS || testEntries.has(id)) throw new Error('执行器编号无效或已注册');
  testEntries.set(id,adapter);
  return () => { if (testEntries.get(id) === adapter) testEntries.delete(id); };
}
