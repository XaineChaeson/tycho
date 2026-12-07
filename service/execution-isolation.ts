// Execution isolation (Wave 2A): the contract a node declares, the trust the Host holds, the one
// judgement that decides whether an external request may reach a native executor, and the launch spec
// that keeps such a run inside a sandbox it cannot leave.
//
// Three facts stay apart, because a node is an authority on none of the others:
//   1. The declaration (`NodeIsolationCapabilities`) is what a node reports about itself: which
//      mechanisms it can offer, and which switches its mechanism is designed to provide.
//   2. The trust record (`NodeTrustRecord`) is Host configuration written by the owner: which node
//      may run external work, under which mechanism, and which boot generation it must prove.
//   3. The boot probe is the evidence that the sandbox was actually on: measured on this boot, under
//      the mechanism the Host allows, with every switch the contract requires reading true.
// A self-report never substitutes for Host configuration, and neither substitutes for the probe: a
// node that says it passed is a claim, and the Host only acts on what it configured and what the
// probe measured.
//
// No origin, mechanism or switch is ever read out of a request payload. The frozen snapshot is the
// only source of provenance, and an unknown field is refused rather than ignored: a field this
// contract does not understand today can never silently widen tomorrow's decision.
//
// The judgement returns a value and never throws for a policy outcome. `denied` is a request that is
// out of bounds, `suspend_unisolated` is a request isolation could not cover, `host_typed_query_only`
// is the read-only path that needs no sandbox, `isolated_native_readonly` is a sandboxed native
// executor, and `standard_trusted` keeps owner and internal work under the authorization boundaries
// that already govern it. `denied` is deliberately not folded into `suspend_unisolated`: a denied
// external write is out of bounds, not a request waiting for better isolation, and a later change
// must not be able to start treating it as one. Only malformed input throws, because that is a bug
// in the caller rather than a policy answer.
//
// Error bodies are developer-facing English with a machine-readable `code`, so a refusal owes no
// translation entry: the code is the contract and a log line is the only reader.
import type { Clock } from './execution-policy.ts';

// ----------------------------------------------------------------------------------------------
// Vocabulary
// ----------------------------------------------------------------------------------------------

// Who the work came from. The values match the service's provenance vocabulary, but they are named
// for the request they describe: the Host freezes this field before anything reaches this module.
export const REQUEST_ORIGINS = ['owner', 'internal', 'external'] as const;

export type RequestOrigin = (typeof REQUEST_ORIGINS)[number];

export function isRequestOrigin(value: unknown): value is RequestOrigin {
  return typeof value === 'string' && (REQUEST_ORIGINS as readonly string[]).includes(value);
}

// How a node can hold a native executor apart from the host it runs on. `none` is a real answer: it
// says the node has no mechanism, and it can never be granted the isolated native path.
export const ISOLATION_MECHANISMS = ['linux_namespace', 'macos_sandbox', 'container', 'none'] as const;

export type IsolationMechanism = (typeof ISOLATION_MECHANISMS)[number];

export function isIsolationMechanism(value: unknown): value is IsolationMechanism {
  return typeof value === 'string' && (ISOLATION_MECHANISMS as readonly string[]).includes(value);
}

// What a request wants to do, in one vocabulary shared by the payload, the declaration and the
// judgement. `read_query` and `filesystem_read` are the whole read-only set: they are the only
// capabilities an external request can be granted, and the only ones the typed query path answers.
export const EXTERNAL_DENIED_CAPABILITIES = [
  'filesystem_write',
  'subprocess_write',
  'git_write',
  'mcp_write',
  'network_egress',
  'env_secret_read',
  'socket_access',
  'plugin_load',
  'shared_session_reuse',
] as const;

export type ExternalDeniedCapability = (typeof EXTERNAL_DENIED_CAPABILITIES)[number];

export const EXECUTION_CAPABILITIES = ['read_query', 'filesystem_read', ...EXTERNAL_DENIED_CAPABILITIES] as const;

export type ExecutionCapability = (typeof EXECUTION_CAPABILITIES)[number];

export function isExecutionCapability(value: unknown): value is ExecutionCapability {
  return typeof value === 'string' && (EXECUTION_CAPABILITIES as readonly string[]).includes(value);
}

export function isExternalDeniedCapability(value: ExecutionCapability): value is ExternalDeniedCapability {
  return (EXTERNAL_DENIED_CAPABILITIES as readonly string[]).includes(value);
}

// The switches a sandbox must actually provide. Each one is a fact about this boot, not a promise
// about a mechanism; the declaration says the mechanism is designed to provide it, and the boot
// probe says it was measured on.
export const REQUIRED_ISOLATION_SWITCHES = [
  'filteredReadonlyMounts',
  'emptyHome',
  'envAllowlist',
  'isolatedNetwork',
  'inheritToChildren',
  'separateModelTransport',
  'noSharedNativeSession',
  'noPlugins',
  'noHostCredentials',
] as const;

export type RequiredIsolationSwitch = (typeof REQUIRED_ISOLATION_SWITCHES)[number];

// ----------------------------------------------------------------------------------------------
// Errors
// ----------------------------------------------------------------------------------------------

export const ISOLATION_ERROR_CODES = ['INVALID_INPUT', 'UNSAFE_PATH', 'UNSAFE_ENV', 'UNSAFE_ENDPOINT'] as const;

export type IsolationErrorCode = (typeof ISOLATION_ERROR_CODES)[number];

export class IsolationError extends Error {
  override name = 'IsolationError';
  readonly code: IsolationErrorCode;
  // Structured context for the caller. It never carries a path value verbatim beyond the field name
  // and the reason: a refusal that echoed the path it refused would put a stranger's input into the
  // service's own logs.
  readonly detail: Readonly<Record<string, unknown>>;

  constructor(code: IsolationErrorCode, message: string, detail: Readonly<Record<string, unknown>> = {}) {
    super(message);
    this.code = code;
    this.detail = detail;
  }
}

const invalidInput = (message: string, detail: Readonly<Record<string, unknown>> = {}): IsolationError =>
  new IsolationError('INVALID_INPUT', message, detail);

// ----------------------------------------------------------------------------------------------
// Small shape helpers: one place decides what a well-formed value is
// ----------------------------------------------------------------------------------------------

const IDENTIFIER_MAX = 200;
const HOST_PATH_MAX = 4096;
const ARGUMENT_MAX = 4096;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

// A closed shape: a field this contract does not declare is refused, never carried along. This is
// what keeps a payload from smuggling a field that a later change might start reading.
function assertKnownFields(value: Record<string, unknown>, allowed: readonly string[], field: string): void {
  const unknown = Object.keys(value).filter((key) => !allowed.includes(key)).sort();
  if (unknown.length > 0) {
    throw invalidInput(`${field} has unknown field(s)`, { field, unknown });
  }
}

const truncate = (value: string, max = 40): string => (value.length > max ? `${value.slice(0, max)}...` : value);

function identifierDefect(value: unknown, field: string): string | null {
  if (typeof value !== 'string') return `${field}_must_be_a_string`;
  if (value.length === 0) return `${field}_must_not_be_empty`;
  if (value.length > IDENTIFIER_MAX) return `${field}_too_long`;
  if (value !== value.trim()) return `${field}_has_whitespace`;
  if (/[\u0000-\u001f\u007f]/.test(value)) return `${field}_has_control_characters`;
  return null;
}

function requireIdentifier(value: unknown, field: string): string {
  const defect = identifierDefect(value, field);
  if (defect !== null) throw invalidInput(`${field} must be a non-empty opaque identifier (${defect})`, { field, defect });
  return value as string;
}

// ----------------------------------------------------------------------------------------------
// Host paths: canonical, absolute, and out of the places that hold credentials or hosts
// ----------------------------------------------------------------------------------------------

// A host path is either canonical and outside this set, or it is refused. The set holds the places
// that carry credentials, host control, sockets and kernel state; the mount contract never reaches
// them, and a request that asks for one is either a bug or an attempt.
const SENSITIVE_SEGMENTS = new Set([
  '.ssh', '.aws', '.gnupg', '.kube', '.docker', '.tycho', '.git', '.netrc', '.npmrc', '.git-credentials',
]);
// The first segment of a host path: kernel and firmware trees no read-only source run needs.
const SENSITIVE_ROOT_SEGMENTS = new Set(['proc', 'sys', 'dev', 'boot']);

interface PathPolicy {
  // A sandbox path lives inside the sandbox it names, so the host's sensitive places are not its
  // concern; a host path is the one that must stay out of them.
  readonly hostPath: boolean;
}

// One walk decides path hygiene. It answers a defect name instead of throwing so that the capability
// parser can fail closed and record why, and the launch spec builder can throw with the same answer.
function pathDefect(value: unknown, policy: PathPolicy): string | null {
  if (typeof value !== 'string') return 'not_a_string';
  if (value.length === 0) return 'empty';
  if (value.length > HOST_PATH_MAX) return 'too_long';
  if (value !== value.trim()) return 'leading_or_trailing_whitespace';
  if (/[\u0000-\u001f\u007f]/.test(value)) return 'control_characters';

  const slashed = value.replace(/\\/g, '/');
  const drive = /^[A-Za-z]:/.test(slashed);
  const rest = drive ? slashed.slice(2) : slashed;
  if (!rest.startsWith('/')) return 'not_absolute';
  const segments = rest.split('/').slice(1);
  if (segments.length === 0) return 'filesystem_root';

  for (const segment of segments) {
    if (segment === '') return 'empty_segment';
    // Windows strips trailing dots and spaces from a name, so `.. `, `...` and `repo.` name the same
    // entry as `..` and `repo`. A spelling that is not the canonical one is refused rather than
    // resolved: two spellings must never reach two different sandboxes.
    if (segment.replace(/[. ]+$/, '') === '') return 'dot_segment';
    if (segment !== segment.replace(/[. ]+$/, '')) return 'non_canonical_segment';
    if (segment.includes(':')) return 'alternate_data_stream';
    if (policy.hostPath) {
      const bare = segment.toLowerCase();
      if (SENSITIVE_SEGMENTS.has(bare)) return `sensitive:${bare}`;
      if (/^agent\.\d+$/.test(bare)) return 'ssh_agent_socket';
      if (bare.endsWith('.sock')) return 'socket';
    }
  }
  if (policy.hostPath && SENSITIVE_ROOT_SEGMENTS.has((segments[0] ?? '').toLowerCase())) return 'system_tree';
  return null;
}

function requireHostPath(value: unknown, field: string, policy: PathPolicy): string {
  const defect = pathDefect(value, policy);
  if (defect !== null) {
    throw new IsolationError('UNSAFE_PATH', `${field} is not a safe ${policy.hostPath ? 'host' : 'sandbox'} path (${defect})`, { field, defect });
  }
  return value as string;
}

const hostPathDefect = (value: unknown): string | null => pathDefect(value, { hostPath: true });

// The one model transport boundary a sandboxed executor may reach. It must be transport-only and
// carry no credential of its own: an endpoint with userinfo, a query or a fragment is refused, and a
// plaintext endpoint is allowed only on this machine. Shape is checked here; the sandbox never holds
// the credential that would open it (that stays with the transport, outside the sandbox).
const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]', '::1']);

function endpointDefect(value: unknown): string | null {
  if (typeof value !== 'string' || value.length === 0) return 'not_a_string';
  if (value.length > HOST_PATH_MAX) return 'too_long';
  if (value !== value.trim()) return 'leading_or_trailing_whitespace';
  if (/[\u0000-\u001f\u007f]/.test(value)) return 'control_characters';
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return 'not_a_url';
  }
  if (url.username !== '' || url.password !== '') return 'carries_credentials';
  if (url.search !== '' || url.hash !== '') return 'carries_query_or_fragment';
  if (url.protocol === 'https:') return null;
  if (url.protocol === 'http:' && LOOPBACK_HOSTS.has(url.hostname)) return null;
  return 'not_a_secure_transport';
}

function requireModelTransportEndpoint(value: unknown, field: string): string {
  const defect = endpointDefect(value);
  if (defect !== null) {
    throw new IsolationError('UNSAFE_ENDPOINT', `${field} is not a transport-only model endpoint (${defect})`, { field, defect });
  }
  return value as string;
}

// ----------------------------------------------------------------------------------------------
// Node declaration (what a node reports about itself)
// ----------------------------------------------------------------------------------------------

// The boot self-test: the only evidence that the switches were on. `checks` is the switch reading,
// keyed by the switch name, so a probe and a declaration can be compared field by field.
export interface StartupProbe {
  readonly bootId: string;
  readonly probedAt: string;
  readonly passed: boolean;
  readonly mechanism: IsolationMechanism;
  readonly checks: Readonly<Record<string, boolean>>;
}

export interface NodeIsolationCapabilities {
  readonly nodeId: string;
  // True only when the whole declaration was well formed and declared itself supported. Any missing,
  // malformed or unknown field fails this closed, and the reason is recorded in `defects`.
  readonly supported: boolean;
  readonly mechanisms: readonly IsolationMechanism[];
  readonly modelTransportEndpoint: string;
  readonly isolatedTempDir: string;
  readonly filteredReadonlyMounts: boolean;
  readonly emptyHome: boolean;
  readonly envAllowlist: boolean;
  readonly isolatedNetwork: boolean;
  readonly inheritToChildren: boolean;
  readonly separateModelTransport: boolean;
  readonly noSharedNativeSession: boolean;
  readonly noPlugins: boolean;
  readonly noHostCredentials: boolean;
  readonly startupProbe: StartupProbe;
  // What this declaration got wrong, for a log line and for a test. The decision never reads it: the
  // machine-readable outcome is `supported` plus the reason codes the judgement derives.
  readonly defects: readonly string[];
}

const CAPABILITY_FIELDS = [
  'nodeId', 'supported', 'mechanisms', 'modelTransportEndpoint', 'isolatedTempDir',
  ...REQUIRED_ISOLATION_SWITCHES, 'startupProbe',
  // The parser's own diagnostics. They are accepted so that the normal form re-reads to itself, and
  // the judgement never reads them: `supported` and the reason codes are the whole contract.
  'defects',
] as const;

const PROBE_FIELDS = ['bootId', 'probedAt', 'passed', 'mechanism', 'checks'] as const;

const UNSAFE_PROBE: StartupProbe = Object.freeze({
  bootId: '', probedAt: '', passed: false, mechanism: 'none', checks: Object.freeze({}),
});

function parseStartupProbe(raw: unknown, defects: string[]): StartupProbe {
  if (!isPlainObject(raw)) {
    defects.push('startup_probe_missing');
    return UNSAFE_PROBE;
  }
  for (const key of Object.keys(raw).sort()) {
    if (!(PROBE_FIELDS as readonly string[]).includes(key)) defects.push(`startup_probe_unknown_field:${truncate(key)}`);
  }
  const bootId = typeof raw.bootId === 'string' && identifierDefect(raw.bootId, 'bootId') === null ? raw.bootId : '';
  if (bootId === '') defects.push('startup_probe_boot_id_missing');
  // A timestamp that is not an instant is not a fresh probe: it stays empty and the judgement reads
  // it as invalid, which is the same refusal as an expired one.
  const probedAt = typeof raw.probedAt === 'string' && Number.isFinite(Date.parse(raw.probedAt)) ? raw.probedAt : '';
  if (probedAt === '') defects.push('startup_probe_timestamp_invalid');
  if (typeof raw.passed !== 'boolean') defects.push('startup_probe_passed_missing');
  if (!isIsolationMechanism(raw.mechanism)) defects.push('startup_probe_mechanism_unknown');

  const checks: Record<string, boolean> = {};
  if (!isPlainObject(raw.checks)) {
    defects.push('startup_probe_checks_missing');
  } else {
    for (const key of Object.keys(raw.checks).sort()) {
      if (key === '') {
        defects.push('startup_probe_check_name_empty');
        continue;
      }
      const reading = raw.checks[key];
      if (typeof reading !== 'boolean') {
        defects.push(`startup_probe_check_not_boolean:${truncate(key)}`);
        continue;
      }
      checks[key] = reading;
    }
  }

  return Object.freeze({
    bootId,
    probedAt,
    passed: raw.passed === true,
    mechanism: isIsolationMechanism(raw.mechanism) ? raw.mechanism : 'none',
    checks: Object.freeze(checks),
  });
}

// Parse the wire declaration once, then rely on the normal form. Fail-closed means two things here:
// anything missing, malformed or unknown degrades to `supported: false`, and the identity of the
// node is the one part that is not optional — a declaration without a node id names nothing, so the
// caller cannot pair it with a trust record and the Host has nothing to answer for.
export function parseIsolationCapabilities(raw: unknown): NodeIsolationCapabilities {
  if (!isPlainObject(raw)) throw invalidInput('isolation capabilities must be an object');
  const nodeId = requireIdentifier(raw.nodeId, 'capabilities.nodeId');
  const defects: string[] = [];

  for (const key of Object.keys(raw).sort()) {
    if (!(CAPABILITY_FIELDS as readonly string[]).includes(key)) defects.push(`unknown_field:${truncate(key)}`);
  }
  // A legacy read-only flag is a statement about access, not about isolation. It is never evidence
  // for this contract, so its presence is refused by name rather than merely ignored.
  if ('localAccess' in raw) defects.push('legacy_local_access_is_not_isolation');
  if (typeof raw.supported !== 'boolean') defects.push('supported_missing');

  const mechanisms: IsolationMechanism[] = [];
  if (!Array.isArray(raw.mechanisms)) {
    defects.push('mechanisms_missing');
  } else {
    for (const candidate of raw.mechanisms) {
      if (!isIsolationMechanism(candidate)) {
        defects.push(`mechanism_unknown:${truncate(typeof candidate === 'string' ? candidate : String(candidate))}`);
        continue;
      }
      if (candidate === 'none') {
        defects.push('mechanism_none_declared');
        continue;
      }
      const bare = candidate;
      if (!mechanisms.includes(bare)) mechanisms.push(bare);
    }
  }

  const endpoint = requireEndpointCandidate(raw.modelTransportEndpoint, defects);
  const isolatedTempDir = requireTempDirCandidate(raw.isolatedTempDir, defects);

  const switches: Record<RequiredIsolationSwitch, boolean> = {} as Record<RequiredIsolationSwitch, boolean>;
  for (const name of REQUIRED_ISOLATION_SWITCHES) {
    if (typeof raw[name] !== 'boolean') {
      defects.push(`${name}_missing`);
      switches[name] = false;
      continue;
    }
    switches[name] = raw[name] === true;
  }

  const startupProbe = parseStartupProbe(raw.startupProbe, defects);

  // Every defect closes the declaration, so `declared supported` plus `no defect` is the only way in.
  const supported = raw.supported === true && defects.length === 0;

  return Object.freeze({
    nodeId,
    supported,
    mechanisms: Object.freeze(mechanisms),
    modelTransportEndpoint: endpoint,
    isolatedTempDir,
    filteredReadonlyMounts: switches.filteredReadonlyMounts,
    emptyHome: switches.emptyHome,
    envAllowlist: switches.envAllowlist,
    isolatedNetwork: switches.isolatedNetwork,
    inheritToChildren: switches.inheritToChildren,
    separateModelTransport: switches.separateModelTransport,
    noSharedNativeSession: switches.noSharedNativeSession,
    noPlugins: switches.noPlugins,
    noHostCredentials: switches.noHostCredentials,
    startupProbe,
    defects: Object.freeze(defects.slice().sort()),
  });
}

function requireEndpointCandidate(value: unknown, defects: string[]): string {
  const defect = endpointDefect(value);
  if (defect !== null) {
    defects.push(`model_transport_endpoint_${defect}`);
    return '';
  }
  return value as string;
}

function requireTempDirCandidate(value: unknown, defects: string[]): string {
  const defect = hostPathDefect(value);
  // A node picks its own temporary root, so a sensitive host path there means its isolation story is
  // not sound; it is refused here and the launch spec builder refuses it again.
  if (defect !== null) {
    defects.push(`isolated_temp_dir_${defect}`);
    return '';
  }
  return value as string;
}

// ----------------------------------------------------------------------------------------------
// Host trust (what the owner configured)
// ----------------------------------------------------------------------------------------------

// Host configuration, never node self-report. Only a record that names the node, allows a real
// mechanism and expects a boot generation can ever authorise the isolated native path.
export interface NodeTrustRecord {
  readonly nodeId: string;
  readonly trustedForExternalIsolation: boolean;
  readonly allowedMechanisms: readonly IsolationMechanism[];
  readonly expectedBootId: string;
  // When configured, a probe older than this is stale. Absent means the boot id alone decides the
  // generation, and an unreadable timestamp still fails closed.
  readonly maxProbeAgeMs?: number;
}

const TRUST_FIELDS = ['nodeId', 'trustedForExternalIsolation', 'allowedMechanisms', 'expectedBootId', 'maxProbeAgeMs'] as const;

// Host configuration is written by the Host, so a defect here is loud rather than degraded: a typo in
// an allowlist or a trust flag must not quietly leave a node looking untrusted for months.
export function parseNodeTrustRecord(raw: unknown): NodeTrustRecord {
  if (!isPlainObject(raw)) throw invalidInput('a node trust record is required');
  assertKnownFields(raw, TRUST_FIELDS, 'nodeTrust');
  const nodeId = requireIdentifier(raw.nodeId, 'nodeTrust.nodeId');
  if (typeof raw.trustedForExternalIsolation !== 'boolean') throw invalidInput('nodeTrust.trustedForExternalIsolation must be a boolean', { field: 'trustedForExternalIsolation' });
  const expectedBootId = requireIdentifier(raw.expectedBootId, 'nodeTrust.expectedBootId');

  const allowedMechanisms: IsolationMechanism[] = [];
  if (!Array.isArray(raw.allowedMechanisms)) throw invalidInput('nodeTrust.allowedMechanisms must be an array', { field: 'allowedMechanisms' });
  for (const candidate of raw.allowedMechanisms) {
    if (!isIsolationMechanism(candidate) || candidate === 'none') {
      throw invalidInput('nodeTrust.allowedMechanisms may only name a real isolation mechanism', { field: 'allowedMechanisms' });
    }
    if (!allowedMechanisms.includes(candidate)) allowedMechanisms.push(candidate);
  }

  if (raw.maxProbeAgeMs !== undefined) {
    if (typeof raw.maxProbeAgeMs !== 'number' || !Number.isInteger(raw.maxProbeAgeMs) || raw.maxProbeAgeMs < 0) {
      throw invalidInput('nodeTrust.maxProbeAgeMs must be a non-negative integer', { field: 'maxProbeAgeMs' });
    }
  }

  return Object.freeze({
    nodeId,
    trustedForExternalIsolation: raw.trustedForExternalIsolation,
    allowedMechanisms: Object.freeze(allowedMechanisms),
    expectedBootId,
    ...(raw.maxProbeAgeMs === undefined ? {} : { maxProbeAgeMs: raw.maxProbeAgeMs }),
  });
}

// ----------------------------------------------------------------------------------------------
// The frozen request snapshot
// ----------------------------------------------------------------------------------------------

export interface ExecutionRequestSnapshot {
  readonly origin: RequestOrigin;
  // The permission domain the native session already belongs to, when one is reused. Equal origins
  // are the same domain; anything else is a cross-domain reuse and is refused outright.
  readonly sessionOrigin?: RequestOrigin | null;
  readonly requestedCapabilities: readonly ExecutionCapability[];
  // The payload asked for the executor's own read-only tools rather than the Host's typed queries.
  // It is a request, never a grant: the isolated native path still has to be earned below.
  readonly nativeReadonlyTools?: boolean;
  // Whether the Host has a typed query path that can answer this request instead. The Host decides
  // this; a payload cannot claim it.
  readonly hasTypedQueryFallback?: boolean;
  readonly launchRequest?: IsolatedLaunchRequest;
}

const SNAPSHOT_FIELDS = ['origin', 'sessionOrigin', 'requestedCapabilities', 'nativeReadonlyTools', 'hasTypedQueryFallback', 'launchRequest'] as const;

export function parseExecutionRequestSnapshot(raw: unknown): ExecutionRequestSnapshot {
  if (!isPlainObject(raw)) throw invalidInput('an execution request snapshot is required');
  assertKnownFields(raw, SNAPSHOT_FIELDS, 'snapshot');
  if (!isRequestOrigin(raw.origin)) throw invalidInput('snapshot.origin must be owner, internal or external', { field: 'origin' });
  if (raw.sessionOrigin !== undefined && raw.sessionOrigin !== null && !isRequestOrigin(raw.sessionOrigin)) {
    throw invalidInput('snapshot.sessionOrigin must be owner, internal or external when present', { field: 'sessionOrigin' });
  }
  if (!Array.isArray(raw.requestedCapabilities)) throw invalidInput('snapshot.requestedCapabilities must be an array', { field: 'requestedCapabilities' });
  for (const capability of raw.requestedCapabilities) {
    if (!isExecutionCapability(capability)) throw invalidInput('every requested capability must name a known capability', { field: 'requestedCapabilities' });
  }
  for (const name of ['nativeReadonlyTools', 'hasTypedQueryFallback'] as const) {
    if (raw[name] !== undefined && typeof raw[name] !== 'boolean') throw invalidInput(`snapshot.${name} must be a boolean when present`, { field: name });
  }
  if (raw.launchRequest !== undefined && !isPlainObject(raw.launchRequest)) throw invalidInput('snapshot.launchRequest must be an object when present', { field: 'launchRequest' });

  return Object.freeze({
    origin: raw.origin,
    sessionOrigin: raw.sessionOrigin === undefined ? null : raw.sessionOrigin,
    requestedCapabilities: Object.freeze([...(raw.requestedCapabilities as ExecutionCapability[])]),
    nativeReadonlyTools: raw.nativeReadonlyTools === true,
    hasTypedQueryFallback: raw.hasTypedQueryFallback === true,
    ...(raw.launchRequest === undefined ? {} : { launchRequest: raw.launchRequest as unknown as IsolatedLaunchRequest }),
  });
}

// ----------------------------------------------------------------------------------------------
// The launch spec: the sandbox a granted run is handed
// ----------------------------------------------------------------------------------------------

export interface IsolatedMountRequest {
  readonly hostPath: string;
  readonly sandboxPath: string;
}

export interface IsolatedLaunchRequest {
  // The directory the executor starts in. It must be one of the sandbox paths or below one, so a
  // granted run can never be handed a working directory it cannot see.
  readonly workdir: string;
  readonly mounts: readonly IsolatedMountRequest[];
  readonly command: string;
  readonly args?: readonly string[];
  readonly env: Readonly<Record<string, string>>;
}

export interface IsolatedLaunchMount {
  readonly hostPath: string;
  readonly sandboxPath: string;
  // The contract's own field: a request has no way to ask for a writable mount, and the built spec
  // always says read-only.
  readonly readonly: true;
}

export type EnvDropReason = 'credential_like' | 'not_allowlisted';

export interface IsolatedLaunchSpec {
  readonly nodeId: string;
  readonly mechanism: IsolationMechanism;
  readonly bootId: string;
  readonly workdir: string;
  readonly mounts: readonly IsolatedLaunchMount[];
  readonly command: string;
  readonly args: readonly string[];
  readonly env: Readonly<Record<string, string>>;
  // What the sanitizer dropped and why, so a run that lost its environment says so rather than
  // looking like it was started with one.
  readonly envDropped: readonly { readonly key: string; readonly reason: EnvDropReason }[];
  readonly emptyHome: true;
  readonly home: string;
  readonly tempDir: string;
  readonly modelTransportEndpoint: string;
  readonly egressPolicy: 'model_transport_only';
  readonly inheritIsolationToChildren: true;
  readonly pluginsDisabled: true;
  readonly sharedSessionDisabled: true;
}

// The environment a sandboxed executor may see. Everything else is dropped: the list is the whole
// set of names that survive, and it holds nothing that names a machine, a credential or a network
// secret. A recognised credential name is reported as such before the allowlist is consulted, so the
// drop log stays exact.
export const ISOLATION_ENV_ALLOWLIST = ['PATH', 'LANG', 'LC_ALL', 'TZ', 'TERM', 'NO_COLOR'] as const;

const CREDENTIAL_KEY_RE = /(?:TOKEN|SECRET|KEY|PASSWORD|PASSWD|CREDENTIAL|COOKIE|AUTH|PROXY|SOCKET|SESSION|PRIVATE|CERT)/i;
// The prefixes of the model and repository credentials this service itself carries. They are listed
// separately from the pattern because they are the ones a mistaken environment inherits from the
// Host, and a name is the only thing that can be reported here: no value is ever read.
const CREDENTIAL_KEY_PREFIXES = [
  'OPENAI_', 'ANTHROPIC_', 'GEMINI_', 'DEEPSEEK_', 'GITHUB_', 'GH_', 'SSH_', 'TYCHO_',
  'AWS_', 'AZURE_', 'GOOGLE_',
] as const;

function looksLikeCredentialKey(key: string): boolean {
  const upper = key.toUpperCase();
  if (CREDENTIAL_KEY_PREFIXES.some((prefix) => upper.startsWith(prefix))) return true;
  return CREDENTIAL_KEY_RE.test(upper);
}

// The frozen profile a granted run is launched with. It carries the one endpoint the sandbox may
// reach and the temporary root the sandbox owns; it carries no credential of any kind.
export interface IsolatedLaunchProfile {
  readonly nodeId: string;
  readonly mechanism: IsolationMechanism;
  readonly bootId: string;
  readonly modelTransportEndpoint: string;
  readonly isolatedTempDir: string;
}

const LAUNCH_REQUEST_FIELDS = ['workdir', 'mounts', 'command', 'args', 'env'] as const;
const MOUNT_FIELDS = ['hostPath', 'sandboxPath'] as const;
const PROFILE_FIELDS = ['nodeId', 'mechanism', 'bootId', 'modelTransportEndpoint', 'isolatedTempDir'] as const;

function parseLaunchProfile(raw: unknown): IsolatedLaunchProfile {
  if (!isPlainObject(raw)) throw invalidInput('an isolation launch profile is required');
  assertKnownFields(raw, PROFILE_FIELDS, 'profile');
  if (!isIsolationMechanism(raw.mechanism) || raw.mechanism === 'none') {
    throw invalidInput('profile.mechanism must name a real isolation mechanism', { field: 'mechanism' });
  }
  const mechanism: IsolationMechanism = raw.mechanism;
  return Object.freeze({
    nodeId: requireIdentifier(raw.nodeId, 'profile.nodeId'),
    mechanism,
    bootId: requireIdentifier(raw.bootId, 'profile.bootId'),
    modelTransportEndpoint: requireModelTransportEndpoint(raw.modelTransportEndpoint, 'profile.modelTransportEndpoint'),
    isolatedTempDir: requireHostPath(raw.isolatedTempDir, 'profile.isolatedTempDir', { hostPath: true }),
  });
}

// The sanitizer that turns a request and a granted profile into the one spec the sandbox is started
// with: read-only filtered mounts, a closed environment, an empty home, its own temporary root, one
// model transport endpoint and isolation inherited by whatever it starts.
export function buildIsolatedLaunchSpec(request: IsolatedLaunchRequest, profile: IsolatedLaunchProfile): IsolatedLaunchSpec {
  const launch = parseLaunchProfile(profile);
  if (!isPlainObject(request)) throw invalidInput('an isolated launch request is required');
  assertKnownFields(request, LAUNCH_REQUEST_FIELDS, 'launchRequest');

  const workdir = requireHostPath(request.workdir, 'launchRequest.workdir', { hostPath: false });
  if (!Array.isArray(request.mounts)) throw invalidInput('launchRequest.mounts must be an array', { field: 'mounts' });
  const mounts = request.mounts.map((mount, index) => {
    if (!isPlainObject(mount)) throw invalidInput(`launchRequest.mounts[${index}] must be an object`, { field: `mounts[${index}]` });
    // A request that tries to name a mount mode is refused here: a writable mount is not a field
    // value this contract has.
    assertKnownFields(mount, MOUNT_FIELDS, `launchRequest.mounts[${index}]`);
    return Object.freeze({
      hostPath: requireHostPath(mount.hostPath, `mounts[${index}].hostPath`, { hostPath: true }),
      sandboxPath: requireHostPath(mount.sandboxPath, `mounts[${index}].sandboxPath`, { hostPath: false }),
      readonly: true as const,
    });
  });
  const slashed = (path: string): string => path.replace(/\\/g, '/');
  const visible = mounts.some((mount) => workdir === mount.sandboxPath || slashed(workdir).startsWith(`${slashed(mount.sandboxPath)}/`));
  if (!visible) throw invalidInput('launchRequest.workdir must be one of the sandbox mount paths or below one', { field: 'workdir' });

  if (typeof request.command !== 'string' || request.command.length === 0 || request.command.length > ARGUMENT_MAX
    || request.command !== request.command.trim() || /[\s\u0000-\u001f\u007f]/.test(request.command)) {
    throw invalidInput('launchRequest.command must be one non-empty program name without whitespace', { field: 'command' });
  }
  const args: string[] = [];
  if (request.args !== undefined) {
    if (!Array.isArray(request.args)) throw invalidInput('launchRequest.args must be an array when present', { field: 'args' });
    for (const [index, argument] of request.args.entries()) {
      if (typeof argument !== 'string' || argument.length > ARGUMENT_MAX || /[\u0000-\u001f\u007f]/.test(argument)) {
        throw new IsolationError('UNSAFE_ENV', `launchRequest.args[${index}] must be a text argument without control characters`, { field: `args[${index}]` });
      }
      args.push(argument);
    }
  }

  if (!isPlainObject(request.env)) throw invalidInput('launchRequest.env must be an object', { field: 'env' });
  const env: Record<string, string> = {};
  const envDropped: { key: string; reason: EnvDropReason }[] = [];
  for (const key of Object.keys(request.env).sort()) {
    // The drop decision comes first: a key that never reaches the sandbox cannot carry a bad value
    // into it, and reporting why it was dropped is the whole point of keeping the list.
    if (looksLikeCredentialKey(key)) {
      envDropped.push({ key, reason: 'credential_like' });
      continue;
    }
    if (!(ISOLATION_ENV_ALLOWLIST as readonly string[]).includes(key.toUpperCase())) {
      envDropped.push({ key, reason: 'not_allowlisted' });
      continue;
    }
    const value = request.env[key];
    if (typeof value !== 'string' || /[\u0000-\u001f\u007f]/.test(value)) {
      throw new IsolationError('UNSAFE_ENV', `launchRequest.env.${key} must be a text value without control characters`, { field: `env.${key}` });
    }
    env[key] = value;
  }

  const separator = launch.isolatedTempDir.includes('\\') ? '\\' : '/';
  const root = launch.isolatedTempDir.replace(/[\\/]+$/, '');
  return Object.freeze({
    nodeId: launch.nodeId,
    mechanism: launch.mechanism,
    bootId: launch.bootId,
    workdir,
    mounts: Object.freeze(mounts),
    command: request.command,
    args: Object.freeze(args),
    env: Object.freeze(env),
    envDropped: Object.freeze(envDropped),
    emptyHome: true as const,
    home: `${root}${separator}home`,
    tempDir: `${root}${separator}tmp`,
    modelTransportEndpoint: launch.modelTransportEndpoint,
    egressPolicy: 'model_transport_only' as const,
    inheritIsolationToChildren: true as const,
    pluginsDisabled: true as const,
    sharedSessionDisabled: true as const,
  });
}

// ----------------------------------------------------------------------------------------------
// The judgement
// ----------------------------------------------------------------------------------------------

export const EXECUTION_DECISIONS = ['host_typed_query_only', 'isolated_native_readonly', 'suspend_unisolated', 'denied', 'standard_trusted'] as const;

export type ExecutionDecision = (typeof EXECUTION_DECISIONS)[number];

// The machine-readable reason a request did not take the isolated native path. A code is added by
// the rule that found it, never by the caller.
export const EXECUTION_ISOLATION_REASONS = [
  'EXTERNAL_ISOLATION_DENIED',
  'FORBIDDEN_CROSS_ORIGIN_SESSION',
  'UNTRUSTED_NODE',
  'CAPABILITIES_UNSUPPORTED',
  'MECHANISM_NONE',
  'MECHANISM_NOT_ALLOWED',
  'MECHANISM_NOT_DECLARED',
  'PROBE_NOT_PASSED',
  'PROBE_BOOT_ID_MISMATCH',
  'PROBE_STALE',
  'PROBE_TIMESTAMP_INVALID',
  'FILTERED_READONLY_MOUNTS_REQUIRED',
  'EMPTY_HOME_REQUIRED',
  'ENV_ALLOWLIST_REQUIRED',
  'ISOLATED_NETWORK_REQUIRED',
  'INHERIT_TO_CHILDREN_REQUIRED',
  'SEPARATE_MODEL_TRANSPORT_REQUIRED',
  'NO_SHARED_NATIVE_SESSION_REQUIRED',
  'NO_PLUGINS_REQUIRED',
  'NO_HOST_CREDENTIALS_REQUIRED',
  'LAUNCH_REQUEST_MISSING',
  'LAUNCH_SPEC_UNSAFE',
] as const;

export type ExecutionIsolationReason = (typeof EXECUTION_ISOLATION_REASONS)[number];

export const ISOLATION_SWITCH_REASONS: Readonly<Record<RequiredIsolationSwitch, ExecutionIsolationReason>> = Object.freeze({
  filteredReadonlyMounts: 'FILTERED_READONLY_MOUNTS_REQUIRED',
  emptyHome: 'EMPTY_HOME_REQUIRED',
  envAllowlist: 'ENV_ALLOWLIST_REQUIRED',
  isolatedNetwork: 'ISOLATED_NETWORK_REQUIRED',
  inheritToChildren: 'INHERIT_TO_CHILDREN_REQUIRED',
  separateModelTransport: 'SEPARATE_MODEL_TRANSPORT_REQUIRED',
  noSharedNativeSession: 'NO_SHARED_NATIVE_SESSION_REQUIRED',
  noPlugins: 'NO_PLUGINS_REQUIRED',
  noHostCredentials: 'NO_HOST_CREDENTIALS_REQUIRED',
});

export interface ExecutionAuthorization {
  readonly decision: ExecutionDecision;
  readonly origin: RequestOrigin;
  // Everything that stood in the way of the isolated native path, in evaluation order. Empty when
  // that path was granted, and empty too when it was never the request (the typed query path taken
  // by preference).
  readonly reasons: readonly ExecutionIsolationReason[];
  // The precise code for the outcome: the first reason, or null when the isolated native path was
  // granted or never asked for.
  readonly reason: ExecutionIsolationReason | null;
  // Non-empty only for the typed query path a read request falls back to, naming why the isolated
  // native path was not taken. A suspend carries the same codes in `reasons`.
  readonly fallbackReasons: readonly ExecutionIsolationReason[];
  readonly profile: IsolatedLaunchProfile | null;
  readonly launchSpec: IsolatedLaunchSpec | null;
}

const dedupe = (reasons: readonly ExecutionIsolationReason[]): ExecutionIsolationReason[] => [...new Set(reasons)];

function decide(
  origin: RequestOrigin,
  decision: ExecutionDecision,
  outcome: { reasons?: readonly ExecutionIsolationReason[]; fallbackReasons?: readonly ExecutionIsolationReason[]; profile?: IsolatedLaunchProfile | null; launchSpec?: IsolatedLaunchSpec | null } = {},
): ExecutionAuthorization {
  const reasons = Object.freeze(dedupe(outcome.reasons ?? []));
  const fallbackReasons = Object.freeze(dedupe(outcome.fallbackReasons ?? []));
  return Object.freeze({
    decision,
    origin,
    reasons,
    reason: (reasons[0] ?? null) as ExecutionIsolationReason | null,
    fallbackReasons,
    profile: outcome.profile ?? null,
    launchSpec: outcome.launchSpec ?? null,
  });
}

interface IsolationEvaluation {
  readonly reasons: readonly ExecutionIsolationReason[];
  readonly profile: IsolatedLaunchProfile | null;
  readonly launchSpec: IsolatedLaunchSpec | null;
}

// The five condition groups the brief names, evaluated together so a refusal reports every reason it
// found rather than only the first one.
function evaluateIsolation(
  request: ExecutionRequestSnapshot,
  capabilities: NodeIsolationCapabilities,
  trust: NodeTrustRecord,
  nowMs: number,
): IsolationEvaluation {
  const reasons: ExecutionIsolationReason[] = [];

  // 1. The Host's own record is the only authority; a node is never trusted because it says so, and
  //    the record must name the node that declared the capabilities.
  if (trust.trustedForExternalIsolation !== true) reasons.push('UNTRUSTED_NODE');
  if (trust.nodeId !== capabilities.nodeId) reasons.push('UNTRUSTED_NODE');

  // 2. The declaration must be sound. Any missing, malformed or unknown field already closed it.
  if (capabilities.supported !== true) reasons.push('CAPABILITIES_UNSUPPORTED');

  // 3. One mechanism: the one this boot's probe proved. The Host allowlist must name it, and the
  //    declaration must have offered it — a probe that reports a mechanism the node never declared is
  //    inconsistent evidence and is refused rather than resolved.
  const mechanism = capabilities.startupProbe.mechanism;
  if (mechanism === 'none') {
    reasons.push('MECHANISM_NONE');
  } else {
    if (!trust.allowedMechanisms.includes(mechanism)) reasons.push('MECHANISM_NOT_ALLOWED');
    if (!capabilities.mechanisms.includes(mechanism)) reasons.push('MECHANISM_NOT_DECLARED');
  }

  // 4. The probe must be of this generation and fresh. An instant that cannot be read is refused by
  //    the same rule as an expired one: a timestamp nobody can check is not evidence.
  if (capabilities.startupProbe.passed !== true) reasons.push('PROBE_NOT_PASSED');
  if (capabilities.startupProbe.bootId !== trust.expectedBootId) reasons.push('PROBE_BOOT_ID_MISMATCH');
  const probedAtMs = Date.parse(capabilities.startupProbe.probedAt);
  // An instant nobody can read and an instant in the future are both not evidence.
  if (!Number.isFinite(probedAtMs) || probedAtMs > nowMs) {
    reasons.push('PROBE_TIMESTAMP_INVALID');
  } else if (trust.maxProbeAgeMs !== undefined && nowMs - probedAtMs > trust.maxProbeAgeMs) {
    reasons.push('PROBE_STALE');
  }

  // 5. Every required switch must be both designed into the mechanism and measured on this boot.
  for (const name of REQUIRED_ISOLATION_SWITCHES) {
    if (capabilities[name] !== true || capabilities.startupProbe.checks[name] !== true) {
      reasons.push(ISOLATION_SWITCH_REASONS[name]);
    }
  }

  // 6. And the spec those switches produce must itself be safe: a request that reaches a credential
  //    store, a socket or the host's system trees is refused here as well as in the builder.
  let launchSpec: IsolatedLaunchSpec | null = null;
  if (request.launchRequest === undefined) {
    reasons.push('LAUNCH_REQUEST_MISSING');
  } else {
    const profile: IsolatedLaunchProfile = Object.freeze({
      nodeId: capabilities.nodeId,
      mechanism,
      bootId: capabilities.startupProbe.bootId,
      modelTransportEndpoint: capabilities.modelTransportEndpoint,
      isolatedTempDir: capabilities.isolatedTempDir,
    });
    try {
      launchSpec = buildIsolatedLaunchSpec(request.launchRequest, profile);
    } catch (error) {
      if (!(error instanceof IsolationError)) throw error;
      reasons.push('LAUNCH_SPEC_UNSAFE');
      launchSpec = null;
    }
  }

  const clean = dedupe(reasons);
  if (clean.length > 0) return { reasons: Object.freeze(clean), profile: null, launchSpec: null };

  const granted: IsolatedLaunchProfile = Object.freeze({
    nodeId: capabilities.nodeId,
    mechanism,
    bootId: capabilities.startupProbe.bootId,
    modelTransportEndpoint: capabilities.modelTransportEndpoint,
    isolatedTempDir: capabilities.isolatedTempDir,
  });
  return { reasons: Object.freeze([]), profile: granted, launchSpec };
}

// The one judgement the Host asks before a run is accepted, reserved or launched. Malformed input
// throws (a bug in the caller); every policy outcome is a value, and this module re-reads all three
// inputs through their parsers so a value that arrives typed but malformed is refused by the same
// rules. The snapshot's `origin` is the server-frozen provenance: the payload has no field to raise
// it, and an unknown field in the snapshot is refused rather than ignored.
export function authorizeExecution(
  snapshot: ExecutionRequestSnapshot,
  capabilities: NodeIsolationCapabilities,
  nodeTrust: NodeTrustRecord,
  clock: Clock = Date.now,
): ExecutionAuthorization {
  const request = parseExecutionRequestSnapshot(snapshot);
  const declaration = parseIsolationCapabilities(capabilities);
  const trust = parseNodeTrustRecord(nodeTrust);
  const nowMs = clock();
  if (typeof nowMs !== 'number' || !Number.isFinite(nowMs)) {
    throw invalidInput('clock must answer with a finite epoch-millisecond instant', { field: 'clock' });
  }

  // Cross-domain session reuse comes before every other rule: whatever the origin, one native session
  // belongs to one permission domain, and a request that would put two of them in one session is
  // refused without a fallback of any kind.
  if (request.sessionOrigin !== null && request.sessionOrigin !== request.origin) {
    return decide(request.origin, 'denied', { reasons: ['FORBIDDEN_CROSS_ORIGIN_SESSION'] });
  }

  // Owner and internal work keeps the authorization boundaries that already govern it. This module
  // neither widens nor pretends to sandbox them: it says so instead.
  if (request.origin !== 'external') return decide(request.origin, 'standard_trusted');

  // An external request is read-only, whatever it asked for: no isolation story makes a write, a
  // connection, a socket or a shared session acceptable, so the request is out of bounds outright.
  if (request.requestedCapabilities.some((capability) => isExternalDeniedCapability(capability))) {
    return decide(request.origin, 'denied', { reasons: ['EXTERNAL_ISOLATION_DENIED'] });
  }

  // The default preference for a read request is the typed query path: no shell, no native session,
  // no sandbox to trust. The isolated native path is only reached when the payload asks for native
  // read-only tools.
  if (request.nativeReadonlyTools !== true) return decide(request.origin, 'host_typed_query_only');

  const evaluated = evaluateIsolation(request, declaration, trust, nowMs);
  if (evaluated.reasons.length === 0) {
    return decide(request.origin, 'isolated_native_readonly', { profile: evaluated.profile, launchSpec: evaluated.launchSpec });
  }
  // Isolation could not cover the request. If the Host has a typed query path, the read request still
  // has an answer and the fallback reports why it was needed. Without one, nothing is started: an
  // unisolated executor is never the fallback.
  if (request.hasTypedQueryFallback === true) {
    return decide(request.origin, 'host_typed_query_only', { reasons: evaluated.reasons, fallbackReasons: evaluated.reasons });
  }
  return decide(request.origin, 'suspend_unisolated', { reasons: evaluated.reasons });
}
