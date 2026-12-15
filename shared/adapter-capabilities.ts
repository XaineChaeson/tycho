import type { ExecutorIsolationCapability, NormalizedEvent, QuotaWindow, Tier } from './adapter-types.ts';
import type { ExecutorIdentity } from './logins.ts';
import type { TurnEventChannel } from './session-contract.ts';

export interface AdapterInstallerSpec {
  readonly command: string;
  readonly methods: readonly string[];
  readonly guiExclusions?: readonly string[];
}
export interface DriverContext {
  readonly cwd: string;
  readonly prompt: string;
  readonly session_ref?: string;
  readonly tier?: Tier;
  readonly access: 'readonly' | 'controller';
}
export interface DriverLaunch { argv: string[]; env: Record<string,string> }
export interface UnifiedLeadEvent { readonly channel: TurnEventChannel; readonly event: NormalizedEvent }

export interface AdapterCapabilities {
  readonly roles: { worker: boolean; lead: boolean; review: boolean; sideAsk: boolean };
  readonly leadAccess: { readonlyEnforcement: 'tool_sandbox' | 'none'; controllerSupported: boolean };
  readonly isolation: ExecutorIsolationCapability;
  readonly lead?: {
    locateCommand: string;
    buildLaunch(ctx: DriverContext): DriverLaunch;
    parseLine(line: string): readonly UnifiedLeadEvent[];
    replyMode?: 'phased' | 'legacy';
    managedHomeTag: string;
    credentialEnvVar?: string;
  };
  readonly sideAsk?: { buildLaunch(ctx: DriverContext): DriverLaunch; parseOutput(raw: string): string };
  readonly mcp: { workerInject?: boolean; leadVerifyTools: boolean };
  readonly resume: { supported: boolean; withTierChange: boolean; manualPrefix?: string };
  readonly tier: { fileName?: string; checkRouterTier?(tier: Tier): string | undefined };
  readonly usage: { cumulativeOnResume: boolean; normalizeQuotaWindow?(window: QuotaWindow): QuotaWindow };
  readonly identity: {
    subscriptionIdentity?(identity: ExecutorIdentity): boolean;
    groupingPolicy: 'account' | 'route_strict';
    validateCredential?(value: string): boolean;
  };
  readonly installer?: AdapterInstallerSpec;
  readonly display: { displayName: string; loginHint: string; allowsAmbientRouterFallback: boolean; fallbackOrder: number };
}

export type AdapterRole = keyof AdapterCapabilities['roles'];
export function allowsRole(caps: AdapterCapabilities | undefined, role: AdapterRole): boolean {
  if (caps?.roles?.[role] !== true) return false;
  switch (role) {
    case 'lead': return typeof caps.lead?.buildLaunch === 'function' && typeof caps.lead.parseLine === 'function';
    case 'sideAsk': return typeof caps.sideAsk?.buildLaunch === 'function' && typeof caps.sideAsk.parseOutput === 'function';
    case 'worker': case 'review': return true;
    default: return false;
  }
}

export function remoteLeadAccess(caps: AdapterCapabilities | undefined, origin: 'owner' | 'internal' | 'external',
  requested: 'readonly' | 'controller', controllerTurns?: boolean): 'readonly' | 'controller' | null {
  if (!allowsRole(caps,'lead') || !['owner','internal','external'].includes(origin)) return null;
  if (origin === 'external' || requested === 'readonly')
    return caps?.leadAccess?.readonlyEnforcement === 'tool_sandbox' ? 'readonly' : null;
  return requested === 'controller' && controllerTurns === true && caps?.leadAccess?.controllerSupported === true ? 'controller' : null;
}
