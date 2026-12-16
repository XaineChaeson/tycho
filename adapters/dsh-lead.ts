import { statSync } from 'node:fs';
import { createRequire } from 'node:module';
import { basename, isAbsolute, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Launch } from '../node/launch.ts';
import { checkLeadRouteLaunchPolicy, LeadRouteError, verifyLeadRouteProjection, type LeadRoute } from '../shared/lead-route.ts';
import { ROUTER_RECEIPT } from '../shared/trajectory.ts';
import { PATCH_LIST } from '../shared/tier-form.ts';
import { parseLeadStreamJson } from './claude.ts';
import { dshCredential, dshLeadSelection, dshProvider, dshWorkerProvider } from './dsh-provider.ts';
import { bridgeLead, type LeadLaunchContext } from './lead-launch.ts';
import type { Provider, Tier } from './types.ts';
import type { SideAskDriver } from './side-ask.ts';

export const DSH_LEAD_COMMAND = 'dsh-lead-preview';
const bridge = 'router-dsh.ts';
const variable = dshCredential({ provider: { line: 'custom' } }).variable;

function credential(token: string | undefined, preview: boolean) {
  if (!token || typeof token !== 'string' || !token.trim()) throw new LeadRouteError('invalid_structure');
  // The relay ignores this public placeholder. Never give the candidate a provider credential.
  return preview ? 'tycho-loopback' : token;
}

function environment(source: NodeJS.ProcessEnv, home?: string) {
  if (!home) throw new Error('缺少负责人隔离目录');
  const env = Object.fromEntries(Object.entries(source).filter(([name]) =>
    /^(?:PATH|PATHEXT|SYSTEMROOT|WINDIR|TMP|TEMP|TMPDIR|LANG|LC_ALL|TYCHO_ROUTER_MARKER)$/i.test(name)));
  return { ...env, HOME: home, USERPROFILE: home,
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

// Only the isolated preview needs to resolve a shim. The locator itself reads
// ADAPTERS, so defer its load until registration is complete.
function previewCommand() {
  const { launchOf } = createRequire(import.meta.url)('../node/launch.ts') as typeof import('../node/launch.ts');
  const found = launchOf([DSH_LEAD_COMMAND], process.env);
  if (found.verbatim || !isAbsolute(found.command)) throw new LeadRouteError('invalid_structure');
  return [found.command, ...found.args];
}

// A URL alone cannot identify a protocol and catalog. Preview only accepts
// distinct, prebound loopback fixtures and never consumes a managed route.
export function dshLeadDrivers(lines: readonly Provider[]) {
  const routes = new Map<string, Provider>();
  for (const line of lines) {
    const { url, provider } = checked(line);
    if (routes.has(url)) throw new Error('回环验收地址重复');
    routes.set(url, provider);
  }
  let pinned: string[] | undefined;
  return {
    ...drivers(() => [...(pinned ??= previewCommand())], routes),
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

// Input is the trusted installer's resolved launch, never user settings or a
// command supplied by the node protocol. Path checks do not attest an install.
export function dshManagedLeadDrivers(verified?: Launch, attest?: (argv: readonly string[]) => boolean) {
  const bound = verified && [verified.command, ...verified.args];
  const files = [...(bound ?? []), ...(verified?.found === undefined ? [] : [verified.found])];
  if (verified && (verified.verbatim !== false || verified.args.length > 1 ||
      files.some(path => typeof path !== 'string' || !isAbsolute(path) || /^(?:dsh|dsh-lead-preview)(?:\..*)?$/i.test(basename(path))))) {
    throw new LeadRouteError('invalid_structure');
  }
  function verifyInstallation(argv: readonly string[]) {
    try {
      return !!bound && bound.length === argv.length && bound.every((v, i) => argv[i] === v)
        && files.every(path => statSync(path).isFile()) && attest?.(Object.freeze([...bound])) === true;
    } catch { return false; }
  }
  const managed = drivers(() => {
    if (!bound) throw new LeadRouteError('route_required');
    if (!verifyInstallation(bound)) throw new LeadRouteError('invalid_structure');
    return [...bound];
  });
  return {
    ...managed, lead: { ...managed.lead, verifyInstallation },
    provider: bound && attest ? dshProvider : dshWorkerProvider,
    checkRouterTier(tier: Tier) {
      try { dshLeadSelection(tier); return undefined; }
      catch { return new LeadRouteError('tier_mismatch').message; }
    },
  };
}

type RouteInput = Pick<LeadLaunchContext, 'route' | 'baseUrl' | 'expectedStamp'>;
function managedProvider(input: RouteInput, tier: Tier) {
  const { route, baseUrl, expectedStamp } = input;
  if (!expectedStamp) throw new LeadRouteError('stamp_mismatch');
  if ('provider' in input || 'base_url' in input) throw new LeadRouteError('ambiguous_route_source');
  if (baseUrl === null) throw new LeadRouteError('ambiguous_route_source');
  const policy = checkLeadRouteLaunchPolicy({ requiresRouteV1: true, expectedExecutor: 'dsh', expectedStamp, route, legacyBaseUrl: baseUrl });
  if (!policy.ok) throw new LeadRouteError(policy.code);
  if (policy.value.mode !== 'v1') throw new LeadRouteError('route_required');
  const received = policy.value.route;
  const exact = verifyLeadRouteProjection(received, dshProvider.leadRouteV1(received.provider, tier),
    { expectedExecutor: 'dsh' });
  if (!exact.ok) throw new LeadRouteError(exact.code);
  return exact.value.provider;
}

function drivers(locateCommand: () => string[], preview?: ReadonlyMap<string, Provider>) {
  function profile(input: RouteInput, model?: string, effort?: string, tier?: Tier) {
    let provider: Provider;
    if (preview) {
      if (input.route !== undefined || input.expectedStamp !== undefined) throw new LeadRouteError('route_unexpected');
      const found = input.baseUrl && preview.get(input.baseUrl);
      if (!found) throw new LeadRouteError('route_required');
      provider = found;
    } else {
      if (typeof model !== 'string' || !model || (effort !== undefined && (typeof effort !== 'string' || !effort))) {
        throw new LeadRouteError('tier_mismatch');
      }
      // LeadLaunchContext already contains the parsed selection. Round-trip it
      // through the same form as side ask instead of admitting arbitrary YAML.
      const fields = { provider: dshProvider.route({ line: 'custom' }), model, effort: effort ?? '' };
      const selected = tier ?? { kind: 'content', text: PATCH_LIST.render(fields, '') };
      const parsed = dshLeadSelection(selected);
      if (parsed.model !== model || parsed.effort !== fields.effort) throw new LeadRouteError('tier_mismatch');
      provider = managedProvider(input, selected);
    }
    const selected = dshProvider.models(provider)?.find(row => row.id === model);
    if (!model || !selected || (effort && !selected.efforts?.includes(effort))) {
      throw new LeadRouteError('tier_mismatch');
    }
    // A new attempt must be authorized and recorded by the Host. The SDK otherwise retries five times.
    const patch = dshProvider.config({ ...provider, more: 'retryPolicy: { mode: normal, maxRetries: 0 }' });
    return { provider: dshProvider.route(provider), model, effort, image: selected.multimodal === true, patches: [patch.text] };
  }
  const transport = bridgeLead({
    bridge, managedHomeTag: 'router', locateCommand, replyMode: 'legacy',
    credentialEnvVar: () => variable,
    parseLine(line) {
      const events = parseLeadStreamJson(line);
      if (!events.some(event => event.kind === 'diagnostic' && event.level === 'fatal')) return events;
      const result = dshRecord(JSON.parse(line));
      // The shared stream parser also recognizes prose. This bridge only trusts explicit evidence.
      const cause = result.api_error_status === 401 || result.api_error_status === 403 ? 'auth'
        : result.error_kind === 'quota' && typeof result.tool_activity === 'boolean' ? 'quota'
        : result.error_kind === 'transient_network' && result.tool_activity === false ? 'network' : 'other';
      return events.map(event => event.kind === 'diagnostic' ? { ...event, cause } : event);
    },
  }, input => {
    if (input.access !== 'readonly') throw new LeadRouteError('invalid_structure');
    if (preview && input.route !== undefined) throw new LeadRouteError('route_unexpected');
    if (!preview) {
      const argv = locateCommand();
      if (input.argv.length !== argv.length || argv.some((part, i) => part !== input.argv[i])) {
        throw new LeadRouteError('invalid_structure');
      }
    }
    return environment(input.env, input.managedHome);
  }, input => ({ cwd: input.cwd, profile: profile(input, input.model, input.effort) }));
  const lead = {
    ...transport,
    buildLaunch(input: LeadLaunchContext) {
      const scope = input.tools;
      if (!Array.isArray(scope)) throw new LeadRouteError('invalid_structure');
      const tools = Object.freeze([...scope]);
      if (!validTools(tools)) throw new LeadRouteError('invalid_structure');
      const plan = transport.buildLaunch(input);
      plan.config = { ...plan.config, tools };
      plan.env[variable] = credential(input.token, !!preview);
      return plan;
    },
  };
  const sideAsk: SideAskDriver = {
    buildLaunch(input) {
      const selected = preview ? selection(input.tier) : input.tier && dshLeadSelection(input.tier);
      if (!selected) throw new LeadRouteError('tier_mismatch');
      const active = profile(input, selected.model, selected.effort || undefined, input.tier);
      const argv = locateCommand();
      return { command: process.execPath, args: [fileURLToPath(new URL('../service/' + bridge, import.meta.url)), '--side-ask'],
        env: { ...environment(process.env, input.workDir), [variable]: credential(input.secret, !!preview) },
        stdin: JSON.stringify({ question: input.prompt, profile: active, argv }) };
    },
    parseOutput(stdout) {
      try {
        const answer: unknown = JSON.parse(stdout);
        return typeof answer === 'string' ? answer.trim() : '';
      } catch { return ''; }
    },
  };
  return { lead, sideAsk };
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
  const version = dshRecord(init).protocolVersion;
  return (version === undefined || version === 1) && meta.version === 1 && meta.receipts === true;
}

export function dshSideAskReady(init: unknown, session: unknown): boolean {
  const tools = extension(session).tools;
  return dshLeadHandshake(init) && Array.isArray(tools) && tools.length === 0;
}

function validTools(names: readonly string[]) {
  return names.length > 0 && new Set(names).size === names.length
    && names.every(name => typeof name === 'string' && /^[a-zA-Z0-9_]+$/.test(name) && !name.startsWith('mcp__'));
}

export function dshLeadReady(init: unknown, session: unknown, requested: readonly string[]): boolean {
  const tools = extension(session).tools;
  return dshLeadHandshake(init)
    && Array.isArray(tools)
    && validTools(requested)
    && new Set(tools).size === requested.length
    && tools.length === requested.length
    && requested.every(name => tools.includes('mcp__tycho__' + name));
}

// ACP updates can prove activity, but a missing update cannot prove inactivity.
// A terminal update consumes the pairing even if the receipt is missing or invalid.
export function dshTurnTools(requested: readonly string[]) {
  const allowed = new Set(requested.map(name => 'mcp__tycho__' + name));
  const pending = new Map<string, string | undefined>();
  const confirmed = new Set<string>();
  let rejected = false;
  let observed: true | undefined;
  return {
    get observed() { return observed; },
    get rejected() { return rejected; },
    deny() { observed = true; rejected = true; },
    observe(update: Record<string, unknown>): string | undefined {
      const { sessionUpdate, toolCallId, status, title } = update;
      if (sessionUpdate !== 'tool_call' && sessionUpdate !== 'tool_call_update') return;
      observed = true;
      if (typeof toolCallId !== 'string' || !toolCallId.trim()) { rejected = true; return; }
      if (sessionUpdate === 'tool_call') {
        if (typeof title !== 'string' || !allowed.has(title)) { rejected = true; return; }
        pending.set(toolCallId, !pending.has(toolCallId) && status !== 'failed' && status !== 'completed' ? title : undefined);
        return;
      }
      const name = pending.get(toolCallId);
      if (title !== undefined && title !== name) { pending.set(toolCallId, undefined); return; }
      if (status !== 'completed' && status !== 'failed') return;
      pending.set(toolCallId, undefined);
      const receipt = dshRecord(update._meta)[ROUTER_RECEIPT];
      if (rejected || !name || status !== 'completed' || typeof receipt !== 'string'
        || !/^[0-7][0-9A-HJKMNP-TV-Z]{25}$/.test(receipt) || confirmed.has(receipt)) return;
      confirmed.add(receipt);
      return receipt;
    },
  };
}

interface LeadFailure {
  is_error: true;
  result: string;
  api_error_status?: number;
  error_kind?: 'quota' | 'transient_network';
  tool_activity?: boolean;
}

export function dshLeadFailure(error: unknown, observed?: true): LeadFailure {
  const data = dshRecord(dshRecord(error).data);
  const code = data.tychoLeadCode;
  const status = data.status;
  const toolActivity = observed || data.toolActivity;
  const activity = typeof toolActivity === 'boolean' ? { tool_activity: toolActivity } : {};
  if (code === 'AUTH' || code === 'MISSING_CREDENTIAL' || code === 'INVALID_CREDENTIAL'
    || code === 'ACCOUNT_SIGN_IN_REQUIRED' || code === 'ACCOUNT_TOKEN_INVALID' || code === 'ACCOUNT_SIGNED_OUT'
    || status === 401 || status === 403) {
    return { is_error: true, result: 'dsh authentication required', api_error_status: status === 403 ? 403 : 401, ...activity };
  }
  if ((code === 'QUOTA' || code === 'ACCOUNT_QUOTA') && (status === undefined || status === 402 || status === 429)
      && typeof data.toolActivity === 'boolean') {
    return { is_error: true, result: 'dsh 额度已用完', error_kind: 'quota', ...activity };
  }
  if ((code === 'TRANSPORT' || code === 'TIMEOUT' || code === 'SERVER') && toolActivity === false &&
      (status === undefined || (typeof status === 'number' && Number.isInteger(status) && status >= 500 && status < 600))) {
    return { is_error: true, result: 'dsh 暂时连不上网关', error_kind: 'transient_network', ...activity };
  }
  if (code === 'RATE_LIMIT') return { is_error: true, result: 'dsh 暂时限流', ...activity };
  if (code === 'TOOLS_UNAVAILABLE') return { is_error: true, result: 'dsh 所需工具不可用', ...activity };
  return { is_error: true, result: 'dsh 回合未确认完成', ...activity };
}
