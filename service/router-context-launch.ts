// What a Router/Lead context was launched with, read back from the record (v1.4.0 Wave B4 split).
//
// The CLI keeps a conversation under the directory and executor it ran in, and the owner's local
// grant is part of what a running process was handed. `service/session-host.ts` decides what to do
// with these fields; reading the record itself lives here, once, so the rotation rules and the
// prompt a process is started with cannot read it two different ways.
import { access, stat } from 'node:fs/promises';
import { constants } from 'node:fs';
import { resolveRouterCwd } from './router-binding.ts';
import { routerExecutorOf } from '../adapters/router-executor.ts';
import type { MachineInputs } from '../shared/machine-inputs.ts';
import type { Tier } from '../adapters/types.ts';
import { authorizeNodeExecution, instructionsOf } from '../runner/snapshot.ts';
import { mergeOrigins } from './execution-policy.ts';
import { parseExecutionRequestSnapshot, type ExecutionAuthorization, type ExecutionRequestSnapshot, type RequestOrigin } from './execution-isolation.ts';
import type { AgentLocalAccess } from './agent-placement.ts';
import { executorIsolationCapability, registeredAdapter } from '../adapters/access.ts';
import {
  checkLeadRouteLaunchPolicy, validateLeadRouteStamp, decideLeadRouteContextReuse, parseStrictJson, requiresLeadRouteV1,
} from '../shared/lead-route.ts';
import type { Ledger, RouterScope } from './ledger.ts';
import type { RouterLaunch, SessionHostOptions } from './session-host.ts';
import type { ContextRow, MessageRow } from './messages.ts';

export interface HeldLaunch {
  lead_route?: unknown;
  placement_mode?: unknown;
  cwd?: unknown;
  router_cwd?: unknown;
  substituted?: unknown;
  code_dir?: unknown;
  executor?: unknown;
  login_generation?: unknown;
  catalog_digest?: unknown;
  privilege_domain?: unknown;
  execution_decision?: unknown;
  execution_origin?: unknown;
  // The owner's grant this context was opened under. Absent on a context from before v70, which is
  // read as `readonly`: a record this build cannot read grants nothing.
  local_access?: unknown;
}

// A record this build cannot read holds nothing: "no directory held" leaves the CLI's own resume to
// decide, and "no grant held" is read as the safe one by the caller.
export function heldLaunch(context: ContextRow): HeldLaunch {
  const parsed = parseStrictJson(context.launch_json ?? '{}');
  const held = parsed.ok ? parsed.value : undefined;
  if (held && typeof held === 'object' && !Array.isArray(held)) return held as HeldLaunch;
  // Legacy contexts persisted the JSON literal null. This still has no stamp for v1.
  if (parsed.ok && held === null) return {};
  // A corrupt record cannot prove that a legacy resume is safe either.
  return { lead_route: null };
}

export function heldStamp(context: ContextRow) {
  if (!context.login_id) return;
  const checked = validateLeadRouteStamp(heldLaunch(context).lead_route, { loginId: context.login_id });
  return checked.ok ? checked.value : undefined;
}

export function sameLogin(context: ContextRow, spec: RouterLaunch, login: string | null) {
  const held = heldLaunch(context);
  if (context.login_id !== login || held.lead_route === null) return false;
  if (spec.loginGeneration !== undefined && (context.credential_ref !== (spec.credentialRef ?? null)
    || (spec.route ? held.login_generation : held.login_generation ?? null) !== spec.loginGeneration)) return false;
  const result = decideLeadRouteContextReuse({
    requiresRouteV1: requiresLeadRouteV1(registeredAdapter(spec.executor ?? '')),
    savedStampRaw: held.lead_route, currentStamp: spec.route?.stamp,
  });
  return result.ok && result.value.reuse;
}

export function launchAllowed(spec: RouterLaunch, sideLead?: string | null) {
  const requiresRouteV1 = requiresLeadRouteV1(registeredAdapter(spec.executor ?? ''));
  // #235 treats null as absent at these optional boundaries.
  if (spec.route === null || (requiresRouteV1 && ('baseUrl' in spec || 'base_url' in spec || 'provider' in spec))) return false;
  const decision = checkLeadRouteLaunchPolicy({
    requiresRouteV1, route: spec.route, expectedExecutor: spec.executor, expectedLoginId: spec.account,
    legacyBaseUrl: spec.baseUrl,
  });
  if (!decision.ok) return false;
  if (decision.value.mode === 'legacy') return spec.routeCurrent === undefined;
  return !!(spec.account && spec.token && spec.tier?.text && spec.credentialRef && spec.loginVersion
    && spec.loginGeneration !== undefined && spec.routeCurrent?.(spec, decision.value.route.stamp, sideLead));
}

export function ownsAttempt(ledger: Ledger, row: MessageRow) {
  const now = ledger.getMessage(row.id);
  return now.state === 'processing' && now.project_id === row.project_id && now.lead_id === row.lead_id
    && now.segment_id === row.segment_id && now.attempt_seq === row.attempt_seq;
}

export function localRegistrationChanged(ledger: Ledger, context: ContextRow) {
  const held = heldLaunch(context);
  return held.placement_mode === 'machine' || (held.lead_route === undefined
    ? context.host_machine_uid != null : !context.host_machine_uid || ledger.hostMachineUid() !== context.host_machine_uid);
}

export function contextChecks(options: SessionHostOptions, emptyDir: string) {
  const { ledger } = options;
  // Where a project's Router runs: the folder its default source names, when that folder is
  // on this machine (docs/design/code-sources.md §3); else the empty directory. A repository
  // source would mean cloning it here, which tycho does not do for the Router. `missing`: a
  // folder that was set but is not there. Looked at on disk only when a process starts, never
  // per message, and off the event loop: a drive that hangs holds up this project's start,
  // not the service.
  async function workDirOf(d: RouterScope & { unusableDir?: string }): Promise<{ dir: string; codeDir: string | null; missing?: string }> {
    const folder = routerSourceDir(d.projectId);
    if (folder === null) return { dir: emptyDir, codeDir: null };
    if (folder === d.unusableDir) return { dir: emptyDir, codeDir: folder, missing: folder };
    try {
      // Looked at and entered, because a process cannot be started in a directory it cannot
      // enter: `stat` alone would let that fail at the spawn.
      if ((await stat(folder)).isDirectory()) {
        await access(folder, constants.R_OK | constants.X_OK);
        return { dir: folder, codeDir: folder };
      }
    } catch {
      // Gone or unenterable: the Router reads nothing rather than not starting.
    }
    return { dir: emptyDir, codeDir: folder, missing: folder };
  }
  // The project's default source, when it is a folder on this machine: the one place a
  // project's code is read where it already is. A repository source, a folder on another
  // machine, or no source at all reads nothing. The decision itself — including which machine
  // is compared — lives in service/router-binding.ts, so it is written once; `hostMachine`
  // names this host's registration row, and the comparison is against that machine's
  // registration id (the same id a folder source is stored with), never against the row's name.
  function routerSourceDir(projectId: string): string | null {
    return resolveRouterCwd({ defaultSource: ledger.projectSources(projectId)[0], hostMachineUid: ledger.hostMachineUid() }).path;
  }

  const nextMessageDomain = (projectId: string, leadId: string | null): string | undefined => {
    const next = ledger.peekNextMessage(projectId, leadId);
    return next ? ledger.policy.resolveMessagePolicy(next).privilegeDomain : undefined;
  };
  const privilegeDomainChanged = (context: ContextRow, projectId: string, leadId: string | null): boolean => {
    const nextDomain = nextMessageDomain(projectId, leadId);
    if (nextDomain === undefined) return false;
    const held = heldLaunch(context).privilege_domain;
    const currentDomain = typeof held === 'string' && held.length > 0 ? held : 'trusted';
    return currentDomain !== nextDomain;
  };
  // Per message: the project's setting against the one the context was started under.
  // An external `host_typed_query_only` context deliberately pins `code_dir: null` (`emptyDir`)
  // and must not rebuild against the project's local code directory while serving external reads.
  const codeDirChanged = (context: ContextRow, projectId: string): boolean => {
    const held = heldLaunch(context);
    if (held.execution_decision === 'host_typed_query_only') return false;
    return held.code_dir !== undefined && held.code_dir !== routerSourceDir(projectId);
  };

  // A frozen request can constrain a turn beyond the message's own privilege domain.
  const executionDomainChanged = (context: ContextRow, origin: RequestOrigin) =>
    (heldLaunch(context).execution_origin === 'external') !== (origin === 'external');
  const heldLocalAccess = (context: ContextRow): AgentLocalAccess =>
    heldLaunch(context).local_access === 'controller' ? 'controller' : 'readonly';

  return { workDirOf, nextMessageDomain, privilegeDomainChanged, codeDirChanged, executionDomainChanged,
    heldLocalAccess, authorizeNextMessage: executionCheck(options) };
}

export function executionCheck(options: Pick<SessionHostOptions, 'ledger' | 'executionRequestFor' | 'adapterIsolationFor' | 'reportedIsolation' | 'now'>) {
  const { ledger } = options;
  function sessionOriginOfContext(context: ContextRow | undefined, nextOrigin: RequestOrigin): RequestOrigin | null {
    if (!context) return null;
    const held = heldLaunch(context);
    const prevDomain = typeof held.privilege_domain === 'string' && held.privilege_domain.length > 0
      ? held.privilege_domain
      : 'trusted';
    const nextDomain = nextOrigin === 'external' ? 'external' : 'trusted';
    if (prevDomain === nextDomain) return null;
    if (prevDomain === 'external') return 'external';
    return held.execution_origin === 'internal' ? 'internal' : 'owner';
  }

  return function authorizeNextMessage(
    scope: RouterScope,
    message: MessageRow,
    target: { executor: string; machineId?: string | null; machineUid?: string | null; reusingContext?: ContextRow },
  ): { request: ExecutionRequestSnapshot; auth: ExecutionAuthorization } {
    if (message.project_id !== scope.projectId || (message.lead_id ?? null) !== scope.leadId) throw new Error('scope_mismatch');
    const origin: RequestOrigin = ledger.policy.resolveMessagePolicy(message).origin;
    const sessionOrigin = sessionOriginOfContext(target.reusingContext, origin);
    const raw = options.executionRequestFor
      ? options.executionRequestFor(message, { origin, sessionOrigin, machineId: target.machineId ?? null })
      : origin === 'external'
        ? {
            origin: 'external' as const,
            sessionOrigin,
            requestedCapabilities: ['read_query'] as const,
            nativeReadonlyTools: false,
            hasTypedQueryFallback: true,
          }
        : {
            origin,
            sessionOrigin,
            requestedCapabilities: ['read_query', 'filesystem_read', 'filesystem_write', 'subprocess_write'] as const,
            nativeReadonlyTools: false,
            hasTypedQueryFallback: false,
          };
    const snapshot = parseExecutionRequestSnapshot(raw);
    const request = snapshot.origin === origin ? snapshot : parseExecutionRequestSnapshot({
      ...snapshot, origin: mergeOrigins([snapshot.origin, origin]),
    });
    const resolvedMachineId = target.machineId ?? ledger.hostMachine() ?? null;
    const machine = resolvedMachineId ? ledger.getMachine(resolvedMachineId) : undefined;
    const nodeId = machine?.nodeId ?? target.machineUid ?? resolvedMachineId ?? 'host';
    const adapterIso = options.adapterIsolationFor
      ? (options.adapterIsolationFor(target.executor) ?? null)
      : executorIsolationCapability(target.executor);
    const auth = authorizeNodeExecution({
      request,
      nodeId,
      capabilities: resolvedMachineId ? (options.reportedIsolation?.(resolvedMachineId) ?? null) : null,
      trust: machine?.externalIsolationTrust ?? null,
      adapterIsolation: adapterIso,
      now: options.now,
    });
    return { request, auth };
  };
}

// The v1 bridge reports its native handshake before reading stdin. Legacy CLIs require input first.
export function managedInit(lines: import('node:readline').Interface, timeout: number,
  tools: readonly string[], expected: { model?: string; effort?: string }) {
  return new Promise<Record<string, unknown> | undefined>(resolve => {
    const timer = setTimeout(failed, timeout);
    function failed() { finish(); }
    function finish(event?: Record<string, unknown>) {
      clearTimeout(timer);
      lines.off('line', first);
      lines.off('close', failed);
      resolve(event);
    }
    function first(raw: string) {
      const parsed = parseStrictJson(raw);
      if (!parsed.ok || !parsed.value || typeof parsed.value !== 'object') return failed();
      const event = parsed.value as Record<string, unknown>;
      const actual = event.tools;
      if (event.type !== 'system' || event.subtype !== 'init' || event.tools_verified !== true
        || !Array.isArray(actual) || tools.length !== actual.length || new Set(actual).size !== actual.length
        || !tools.every(name => actual.includes(name)) || !expected.model || event.model !== expected.model
        || event.effort !== expected.effort || typeof event.session_id !== 'string' || !event.session_id.trim()) return failed();
      finish(event);
    }
    lines.once('line', first);
    lines.once('close', failed);
  });
}

// The settings a Router's own settings file starts from: a content tier's text, nothing for no
// tier, and none at all for a tier that is a file on this machine (or settings written inline),
// which is handed to the CLI as it is.
export const routerSettingsText = (tier: Tier | undefined): string => tier?.text ?? '{}';

export function routerInputs(tier: Tier | undefined, executor?: string): MachineInputs {
  const exec = routerExecutorOf(executor);
  const adapter = registeredAdapter(exec)!;
  return {
    instructions: instructionsOf(exec, routerSettingsText(tier), null),
    memory: { scope: adapter.memory?.scope ?? 'unknown', ...(adapter.memory?.why ? { why: adapter.memory.why } : {}) },
    knowledge_mcp: { may_use: '负责人保留原生 MCP 能力' },
  };
}

export function heldProcessLaunch({ token: _token, route, launchReady: _ready, ...spec }: RouterLaunch): RouterLaunch {
  if (!route) return spec;
  const { claude, path, executor, executorVersion, account, accountName, credentialRef, loginVersion,
    loginGeneration, routeCurrent, leaseExpiresAt, tier } = spec;
  return { claude, path, executor, executorVersion, account, accountName, credentialRef, loginVersion,
    loginGeneration, routeCurrent, leaseExpiresAt, tier };
}
