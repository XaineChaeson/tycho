import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { PATCH_LIST } from '../shared/tier-form.ts';
import { parseLeadStreamJson } from './claude.ts';
import { dshCredential, dshProvider } from './dsh-provider.ts';
import { bridgeLead } from './lead-launch.ts';
import type { Provider, Tier } from './types.ts';
import type { SideAskDriver } from './side-ask.ts';

export const DSH_LEAD_COMMAND = 'dsh-lead-preview';
const bridge = 'router-dsh.ts';
const variable = dshCredential({ provider: { line: 'custom' } }).variable;

function environment(source: NodeJS.ProcessEnv, home?: string) {
  if (!home) throw new Error('缺少负责人隔离目录');
  const env = Object.fromEntries(Object.entries(source).filter(([name]) =>
    /^(?:PATH|PATHEXT|SYSTEMROOT|WINDIR|TMP|TEMP|TMPDIR|LANG|LC_ALL|TYCHO_ROUTER_MARKER)$/i.test(name)));
  // The relay ignores this public placeholder. Never give the candidate a provider credential.
  return { ...env, [variable]: 'tycho-loopback', HOME: home, USERPROFILE: home,
    DSH_HOME: join(home, 'dsh'), DSH_AGENTS_HOME: join(home, 'agents') };
}

function checked(input: Provider | undefined) {
  const line = dshProvider.check(input);
  if ('problem' in line || line.provider.line !== 'custom' || line.provider.more ||
    typeof line.provider.baseURL !== 'string' || !/^http:\/\/127\.0\.0\.1:[1-9]\d{0,4}(?:\/[a-z0-9_-]+)*$/.test(line.provider.baseURL)) {
    throw new Error('负责人候选只接受预先绑定的回环验收线路');
  }
  return { url: line.provider.baseURL, provider: line.provider };
}

function selection(tier?: Tier) {
  const fields = PATCH_LIST.parse(tier?.text ?? '');
  if (fields?.provider === 'tycho' && fields.model) return fields;
}

// A URL alone cannot identify a protocol and catalog. Bind both peers to the same
// immutable declarations before launch. No account discovery or mutable URL cache.
export function dshLeadDrivers(lines: readonly Provider[]) {
  const routes = new Map<string, Provider>();
  for (const line of lines) {
    const { url, provider } = checked(line);
    if (routes.has(url)) throw new Error('回环验收地址重复');
    routes.set(url, provider);
  }
  function profile(url?: string, model?: string, effort?: string) {
    const provider = url && routes.get(url);
    const selected = provider && dshProvider.models(provider)?.find(row => row.id === model);
    if (!provider || !model || !selected || (effort && !selected.efforts?.includes(effort))) {
      throw new Error('负责人线路、模型或强度未通过核对');
    }
    // A new attempt must be authorized and recorded by the Host. The SDK otherwise retries five times.
    const patch = dshProvider.config({ ...provider, more: 'retryPolicy: { mode: normal, maxRetries: 0 }' });
    return { provider: dshProvider.route(provider), model, effort, patches: [patch.text] };
  }
  const lead = bridgeLead({
    bridge, managedHomeTag: 'router', locateCommand: () => [DSH_LEAD_COMMAND],
    credentialEnvVar: () => variable,
    parseLine(line) {
      const events = parseLeadStreamJson(line);
      if (!events.some(event => event.kind === 'diagnostic' && event.level === 'fatal')) return events;
      const result = dshRecord(JSON.parse(line));
      if (result.error_kind !== 'transient_network' || result.tool_activity !== false) return events;
      return events.map(event => event.kind === 'diagnostic' ? { ...event, cause: 'network' as const } : event);
    },
  }, input => {
    if (input.access !== 'readonly' || !input.token) throw new Error('负责人候选仅允许托管的只读验收');
    return environment(input.env, input.managedHome);
  }, input => ({ cwd: input.cwd, profile: profile(input.baseUrl, input.model, input.effort) }));
  const sideAsk: SideAskDriver = {
    buildLaunch({ workDir, prompt, baseUrl, tier, secret }) {
      const selected = selection(tier);
      if (!secret || !selected) throw new Error('侧问缺少已核实的托管线路');
      return { command: process.execPath, args: [fileURLToPath(new URL('../service/' + bridge, import.meta.url)), '--side-ask'],
        env: environment(process.env, workDir),
        stdin: JSON.stringify({ question: prompt, profile: profile(baseUrl, selected.model, selected.effort || undefined) }) };
    },
    parseOutput(stdout) {
      try {
        const answer: unknown = JSON.parse(stdout);
        return typeof answer === 'string' ? answer.trim() : '';
      } catch { return ''; }
    },
  };
  return {
    lead, sideAsk,
    providerBaseUrl(input: Provider | undefined) {
      const { url, provider } = checked(input);
      if (JSON.stringify(routes.get(url)) !== JSON.stringify(provider)) throw new Error('负责人验收线路不匹配');
      return url;
    },
    checkRouterTier(tier: Tier) {
      return selection(tier) ? undefined : '请在托管线路上明确选择负责人模型';
    },
  };
}

export function dshRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {};
}

function extension(value: unknown) {
  return dshRecord(dshRecord(dshRecord(value)._meta).tychoLead);
}

export function dshLeadHandshake(init: unknown): boolean {
  const meta = extension(init);
  return meta.version === 1 && meta.receipts === true;
}

export function dshSideAskReady(init: unknown, session: unknown): boolean {
  const tools = extension(session).tools;
  return dshLeadHandshake(init) && Array.isArray(tools) && tools.length === 0;
}

export function dshLeadReady(init: unknown, session: unknown, requested: readonly string[]): boolean {
  const tools = extension(session).tools;
  return dshLeadHandshake(init)
    && Array.isArray(tools)
    && requested.length > 0
    && new Set(requested).size === requested.length
    && new Set(tools).size === requested.length
    && tools.length === requested.length
    && requested.every(name => tools.includes('mcp__tycho__' + name));
}

interface LeadFailure {
  is_error: true;
  result: string;
  api_error_status?: number;
  error_kind?: 'quota' | 'transient_network';
  tool_activity?: boolean;
}

export function dshLeadFailure(error: unknown): LeadFailure {
  const data = dshRecord(dshRecord(error).data);
  const code = data.tychoLeadCode;
  const status = data.status;
  const activity = typeof data.toolActivity === 'boolean' ? { tool_activity: data.toolActivity } : {};
  if (code === 'AUTH' || code === 'MISSING_CREDENTIAL' || code === 'INVALID_CREDENTIAL'
    || code === 'ACCOUNT_SIGN_IN_REQUIRED' || code === 'ACCOUNT_TOKEN_INVALID' || code === 'ACCOUNT_SIGNED_OUT'
    || status === 401 || status === 403) {
    return { is_error: true, result: 'dsh authentication required', api_error_status: status === 403 ? 403 : 401, ...activity };
  }
  if ((code === 'QUOTA' || code === 'ACCOUNT_QUOTA') && typeof data.toolActivity === 'boolean') {
    return { is_error: true, result: 'dsh 额度已用完', error_kind: 'quota', ...activity };
  }
  if ((code === 'TRANSPORT' || code === 'TIMEOUT' || code === 'SERVER') && data.toolActivity === false &&
      (status === undefined || (typeof status === 'number' && status >= 500 && status < 600))) {
    return { is_error: true, result: 'dsh 暂时连不上网关', error_kind: 'transient_network', ...activity };
  }
  if (code === 'RATE_LIMIT') return { is_error: true, result: 'dsh 暂时限流', ...activity };
  if (code === 'TOOLS_UNAVAILABLE') return { is_error: true, result: 'dsh 所需工具不可用', ...activity };
  return { is_error: true, result: 'dsh 回合未确认完成', ...activity };
}
