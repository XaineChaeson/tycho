// Native launches also require host-owned tool grants, scratch paths and environment policy.
// The shared projection never invents those values for a caller with only a portable context.
import type { AdapterCapabilities, DriverContext } from '../shared/adapter-capabilities.ts';
import type { Adapter } from './types.ts';
import type { LeadDriver, LeadLaunchContext } from './lead-launch.ts';
import type { SideAskDriver } from './side-ask.ts';

const native = Symbol('native driver');
type NativeDeclarations = AdapterCapabilities & { [native]: Adapter };
const strings = (env: NodeJS.ProcessEnv) => Object.fromEntries(
  Object.entries(env).filter((pair): pair is [string, string] => typeof pair[1] === 'string'),
);

export function declareCapabilities(id: string, adapter: Adapter): Adapter & { capabilities: AdapterCapabilities } {
  const caps: NativeDeclarations = {
    [native]: adapter,
    get roles() { return adapter.roles; },
    get leadAccess() { return adapter.leadAccess; },
    get isolation() { return adapter.isolation; },
    get lead(): AdapterCapabilities['lead'] {
      const driver = adapter.lead;
      if (!driver || !adapter.canRoute || typeof driver.locateCommand !== 'function' ||
        typeof driver.buildLaunch !== 'function' || typeof driver.parseLine !== 'function') return;
      return {
        replyMode: driver.replyMode,
        locateCommand: driver.locateCommand()[0], managedHomeTag: driver.managedHomeTag ?? id,
        credentialEnvVar: driver.credentialEnvVar?.(),
        buildLaunch(ctx: DriverContext & { native?: LeadLaunchContext }) {
          if (!ctx.native || ctx.native.access !== ctx.access) throw new Error('负责人启动缺少本轮授权');
          const { command, args, env } = driver.buildLaunch(ctx.native);
          return { argv: [command, ...args], env: strings(env) };
        },
        parseLine: line => driver.parseLine(line).map(event => ({ channel: 'process' as const, event })),
      };
    },
    get sideAsk(): AdapterCapabilities['sideAsk'] {
      const driver = adapter.sideAsk;
      if (!driver || typeof driver.buildLaunch !== 'function' || typeof driver.parseOutput !== 'function') return;
      return {
        buildLaunch(ctx: DriverContext & { native?: Parameters<SideAskDriver['buildLaunch']>[0]; argv?: string[] }) {
          if (!ctx.native || !ctx.argv?.length || ctx.access !== 'readonly') throw new Error('侧问启动缺少本轮授权');
          const result = driver.buildLaunch(ctx.native);
          return { argv: [...ctx.argv, ...result.args], env: strings(result.env) };
        },
        parseOutput(raw: string, workDir?: string) {
          if (!workDir) throw new Error('侧问缺少临时目录');
          return driver.parseOutput(raw, workDir);
        },
      };
    },
    mcp: { workerInject: !!adapter.workerInject, leadVerifyTools: !!adapter.lead },
    resume: { supported: !!adapter.resumable, withTierChange: !!adapter.resumeWithTierChange,
      manualPrefix: adapter.manualResumePrefix ?? undefined },
    tier: { fileName: adapter.tierFileName, checkRouterTier: adapter.checkRouterTier },
    usage: adapter.usage ?? { cumulativeOnResume: false },
    identity: { groupingPolicy: adapter.identity?.groupingPolicy ?? 'account', subscriptionIdentity: adapter.subscriptionIdentity },
    display: adapter.display ?? { displayName: id, loginHint: '', allowsAmbientRouterFallback: false, fallbackOrder: 100 },
  };
  return Object.assign(adapter, { capabilities: caps });
}

// The remote credential check compares the exact driver seen at dispatch. Cache only the
// bridge, never the role or grant, and invalidate it when the registered driver changes.
const leadBridges = new WeakMap<Adapter, { source: NonNullable<AdapterCapabilities['lead']>; driver: LeadDriver }>();
function leadBridge(adapter: Adapter, lead: AdapterCapabilities['lead']): LeadDriver | undefined {
  if (!lead?.locateCommand || typeof lead.locateCommand !== 'string') return;
  const held = leadBridges.get(adapter);
  if (held?.source === lead) return held.driver;
  const driver: LeadDriver = {
    replyMode: lead.replyMode ?? 'legacy',
    locateCommand: () => [lead.locateCommand],
    managedHomeTag: lead.managedHomeTag,
    credentialEnvVar: lead.credentialEnvVar ? () => lead.credentialEnvVar! : undefined,
    buildLaunch({ cwd, prompt, resume, access, token }) {
      if (token && !lead.credentialEnvVar) throw new Error('未声明负责人凭据交付方式');
      const { argv: [command, ...args], env } = lead.buildLaunch({ cwd: cwd ?? '', prompt, session_ref: resume, access });
      if (!command) throw new Error('缺少负责人执行器命令');
      const credential = token && lead.credentialEnvVar ? { [lead.credentialEnvVar]: token } : {};
      return { command, args, env: { ...env, ...credential }, config: {} };
    },
    parseLine: line => lead.parseLine(line).filter(item => item.channel === 'process').map(item => item.event),
  };
  leadBridges.set(adapter, { source: lead, driver });
  return driver;
}

export function runtimeAdapter(adapter: Adapter, caps: AdapterCapabilities): Adapter {
  if (native in caps && caps[native] === adapter) return adapter;
  const { lead, sideAsk } = caps;
  return {
    ...adapter, roles: caps.roles, leadAccess: caps.leadAccess, isolation: caps.isolation,
    canRoute: caps.roles?.lead === true && !!lead, display: caps.display,
    usage: caps.usage, identity: caps.identity, subscriptionIdentity: caps.identity?.subscriptionIdentity,
    tierFileName: caps.tier?.fileName, checkRouterTier: caps.tier?.checkRouterTier,
    resumable: caps.resume?.supported, resumeWithTierChange: caps.resume?.withTierChange,
    manualResumePrefix: caps.resume?.manualPrefix ?? null,
    workerInject: caps.mcp?.workerInject ? adapter.workerInject : undefined,
    lead: leadBridge(adapter, lead),
    sideAsk: sideAsk && {
      buildLaunch({ workDir, prompt, tier, secret }) {
        if (secret) throw new Error('未声明侧问凭据交付方式');
        const { argv: [command, ...args], env } = sideAsk.buildLaunch({ cwd: workDir, prompt, tier, access: 'readonly' });
        if (!command) throw new Error('缺少侧问执行器命令');
        return { command, args, env };
      },
      parseOutput: raw => sideAsk.parseOutput(raw),
    },
  };
}
