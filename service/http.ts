import {outputReport,releasesFor,policyOf} from './node-output.ts';
import { manualResumeCommand } from '../adapters/all.ts';
import { MESSAGE_REQUEST_HEADER } from '../shared/contracts/messages.ts';
import type { SseChangedPayload, SseEventMap, SseEventName } from '../shared/contracts/sse.ts';
import type { Tier } from '../shared/adapter-types.ts';
import { deviceLoginMissingText, joinMissingText, modelText, NEEDS_LOGIN_TEXT, RECENT_ENDED, WORK_GROUPS, workGroup } from '../shared/labels.ts';
import { grantsOf } from '../shared/grants.ts';
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { createReadStream, existsSync, lstatSync, readFileSync, statSync } from 'node:fs';
import { readdir, readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { extname, join, relative, sep } from 'node:path';
import { createSkillsManifestCache, packAuthorizedSkillBundle, type SkillsManifestCacheOps } from './skill-bundles.ts';
import { deleteDirectoryTheme, listDirectoryThemes, saveDirectoryTheme, themesDirOf } from './themes.ts';
import { deleteDirectoryLocale, localesDirOf, saveDirectoryLocale, syncDirectoryLocales } from './locales.ts';
import {
  exportLocaleTemplate,
  getActiveLocale,
  getLocalePack,
  getResolvedMessages,
  listLocalePackSummaries,
  normalizeLocale,
  setActiveLocale,
} from '../shared/i18n.ts';
import { routerCallText } from './router-call-text.ts';
import type { OrphanReport, Runner } from '../runner/runner.ts';
import type { Auth } from './auth.ts';
import type { Backups } from './backup.ts';
import type { HostUpdateService } from './host-update.ts';
import type { ConfigProposals } from './config-proposals.ts';
import { deadLinkPage, deviceLoginFullPage, endedDeviceLoginPage, enterPage, notBuiltPage, tooManyPage, waitDeviceLoginPage } from './auth.ts';
import type { DoctorCheck } from './doctor.ts';
import { toJsonSchemaToolsList } from './tool-schema.ts';
import { WIKI_MCP, wikiMcpInstructions } from '../shared/wiki.ts';
import { assertSteady } from './degraded.ts';
import { ConfigConflict, ConfirmationRequired, DegradedError, InputError, RevisionConflict, WikiPageMissingError } from './errors.ts';
import { PolicyError } from './execution-policy.ts';
import { createComposerRefs, parseComposerScope } from './composer-refs.ts';
import { nativeSkillCounts, projectKnowledgeAccess, skillNativeSync } from './project-knowledge.ts';
import { routerKnowledgeMaterial, type RouterMaterial } from './router-material.ts';
import { fitWikiForRound } from './wiki-brief.ts';
import { fitSkillsForRound, nativeSkillSlugs } from './skill-catalog.ts';
import { wikiLimits } from './service-settings.ts';
import { estimateContextTokens, type ContextFitDiagnostics, type ContextPreview, type ContextPreviewBlock } from '../shared/collaboration.ts';
import { composerRequestReferences, countComposerReferences, groupComposerReferences, parseMessageReferences, type ComposerReference, type ComposerReferences } from '../shared/composer-references.ts';
import { hostZone } from './schedule.ts';
import type { Inbounds } from './inbound.ts';
import type { createProjectDirectory } from './project-directory.ts';
import { DIRECTORY_FEED_PATH } from '../shared/project-directory.ts';
import { INBOUND_KIND_ABOUT, INBOUND_KINDS, INBOUND_KIND_LABELS, INBOUND_REACH_LABELS, inboundReach, type RefusalReason } from '../shared/triggers.ts';
import type { GatewayStatus } from './gateway.ts';
import { ulid } from './ids.ts';
import type { WaitingLogin } from './dispatcher.ts';
import type { Logins } from './logins.ts';
import type { LoginSettingsInput } from './accounts.ts';
import { accountNameProblem, loginName, organizationIdOf, takesTypedLogin, typedLoginRefusal, type AccountLoginOffer } from '../shared/logins.ts';
import { isTierId, resolveTier, TIER_IDS, type TierId } from '../shared/tiers.ts';
import { equivalentSlotKeys, normalizeDispatchSlotsConfig, normalizeTierSlots, type DispatchSlotsConfig } from '../shared/dispatch-slots.ts';
import { dispatchOrderKey } from './settings.ts';
import { ROUTER_RECEIPT, routerCallReceipt, routerStepEvent, type RouterCallTrace } from '../shared/trajectory.ts';
import { debuglog } from 'node:util';
import { hostOperationTimer } from './host-timing.ts';
import { createStreamState } from './stream-state.ts';
import { changedPayloadOf } from './change-domains.ts';
import { isCompressibleType, StaticCompressionCache } from './static-compression.ts';
import { repoUrlsOf } from '../shared/sources.ts';
import type { TaskSourceView } from '../shared/sources.ts';
import { parseTaskPrefer, type PlacedBy } from '../shared/tasks.ts';
import { NO_PAGE_LOGIN_TEXT, UNSUPPORTED_TEXT } from '../shared/claude-login.ts';
import { NO_DEVICE_LOGIN_TEXT } from '../shared/codex-login.ts';
import { NO_MACHINE_SIGN_IN_TEXT } from '../shared/sign-in.ts';
import { isCodexOAuthLease, isCodexOAuthSecret } from '../adapters/codex-auth.ts';
import type { Login, Snapshot } from '../runner/snapshot.ts';
import type { ConsoleSession, Ctx, InviteRow, Ledger, AccountRecord, MachineRecord, RunAssignmentRow, RunMetaRow, RunRow, TaskRow } from './ledger.ts';
import { createReportReader, performanceQuery } from './performance.ts';
import type { LoginMode, MessageRow, ProjectRow } from './messages.ts';
import {
  buildSandboxedPreviewHtml,
  isPreviewableArtifactMime,
  isProjectFileKind,
  isRasterImageMime,
  MAX_IMAGE_FILE_BYTES,
  MAX_PROJECT_FILE_BYTES,
  normalizeProjectFileMime,
  normalizeProjectFileName,
  parseAttachmentIds,
  projectFilePath,
  readProjectFileBytes,
  removeProjectFileBytes,
  stageRemoveProjectFileBytes,
  isEphemeralProjectFile,
  toProjectFileSummary,
  workerDeliverableMatcher,
  writeProjectFileBytes,
  type ProjectFileKind,
  type ProjectFileRow,
  type ProjectFileSummary,
} from './project-files.ts';
import { loginRefused, machineEnds, materialEnd, NotFoundError, restingUntil, loginMissing, threadLifecycleOf, unconfirmedSince, unknownFrom, unreachableSince, unverifiableReason, usageNow, type MachineRetainedFact } from './ledger.ts';
import { readTaskDiff } from './diff.ts';
import { quotaOwnerKey, quotaRouteOf } from './quota-group.ts';
import { ownLoginHere, reportedAuthState } from './executor-status.ts';
import type { PoolTierDefaultsPatch } from './node-pools.ts';
import {
  ComputePoolError,
  type ProviderBinding,
} from '../shared/compute-provider.ts';
import type {
  ComputeInstanceView,
  ComputeOpHandle,
  ComputeOperationRecord,
  ParkEligibility,
  PoolWakeItem,
} from './compute-pool.ts';
import { inspectPoolProvider, type PoolProviderDiagnostic } from './compute-provider-factory.ts';
import { parsePoolLoginId, poolIsEmpty, poolMemberVersion, poolVersionCounts, type UnfinishedTaskRef } from '../shared/node-pools.ts';
import { classifyMachine, isUnreviewedAiDecision, taskBucketOf, type AttentionOwner, type TaskBucket } from '../shared/task-semantics.ts';
import { buildLogicalLoginAliasMap, computeFleetMachineCounts, resolveBackendLogicalAccounts, type BackendMachineInput } from './logical-accounts.ts';
import type { Wait } from './pick.ts';
import { taskCandidates } from './pick.ts';
import { createLoginLimit } from './login-limit.ts';
import type { LoginLimitPolicy } from './login-limit.ts';
import type { ReleaseIntent, ReleaseResult } from './releases.ts';
import { artifactNameIsUsable, artifactSubpathIsUsable, containedArtifactPath, nameIsSafe, registrationDir, releasesOf } from './releases.ts';
import { readBoundArtifact } from './artifact-file.ts';
import type { NodeReleases } from './node-release.ts';
import type { Acceptor } from './accept.ts';
import type { SessionHost } from './session-host.ts';
import type { SettingKey, Settings, SettingValue } from './settings.ts';
import { LOOPBACK as LOOPBACK_ADDRESS, settingKey } from './settings.ts';
import type { AccountInput, Accounts } from './accounts.ts';
import { absent, loginStatus } from './accounts.ts';
import type { QuotaReads } from './quota-read.ts';
import { latestQuota, type QuotaAlias, type QuotaLogin } from '../shared/usage.ts';
import type { UsageQuery } from './usage.ts';
import type { Machines } from './machines.ts';
import { consoleTaskIntent } from './dispatch-intent.ts';
import { executorOf, parseReviewOf, taskCreationIntent } from './review.ts';
import { createLandingTask, landableOf } from './land.ts';
import type { VerdictRecord } from '../shared/review.ts';
import { NodeAway, NodeCommandTimeout, NodeRefused, type Nodes } from './nodes.ts';
import { protocolMismatchText, NODE_HOLD_HEADER, NODE_LEAD_TOOLS_PREFIX, NODE_PROTOCOL, NODE_RELEASE_PATH, NODE_RELEASE_PACKAGE_PATH, NODE_RELEASE_SHA256_HEADER, NODE_RELEASE_VERSION_HEADER, NODE_SKILLS_PACKAGE_PREFIX } from '../shared/node-protocol.ts';
import type { NodeCredentialAnswer, NodeExecutorStatus, NodeFacts, NodeHandoverServiceResult, NodePollAnswer, NodeReleaseAnswer, NodeStartResult, NodeRunSummary, NodeSkillsManifest } from '../shared/node-protocol.ts';
import { isHandoverEligibleSystemdNodeService } from '../shared/service-manager.ts';
import type { LeadTurnAuth } from './lead-turn-auth.ts';
import type { RemoteLeadTurns } from './remote-lead-turns.ts';
import type { Models } from './models.ts';
import type { ExecutorUpdates } from './executor-updates.ts';
import { eligibleMachines, isExternalSnapshot, roundPrompt, runOnMachine } from '../runner/snapshot.ts';
import type { Tools } from './tools.ts';
import type { RunKnowledgeAuth, RunKnowledgeSession } from './run-knowledge-auth.ts';
import { callLibrary, createLibrary, type Caller } from './library.ts';
import { summarizeWork, workSummaries, type WorkSummary } from './work-summary.ts';
import { traceRun } from './trace.ts';
import { buildRunDiagnostics } from './run-diagnostics.ts';
import { extractTaskFacts } from './run-facts.ts';
import type { NormalizedEvent } from '../adapters/types.ts';
import { runErrorView } from './run-view.ts';
import { readRunReport, reportFilesOf } from './reports.ts';
import type { Weixin } from './weixin.ts';
import type { ImGroupBindingInput, ImGroupBindingPatch, ImGroupBindingView } from '../shared/im.ts';
import { GITHUB_FETCH_UPGRADE_REQUIRED, requiresGitHubHttpsFetch, strictGitHubRepo } from '../shared/github-remote.ts';
import type { GitHubService } from './github.ts';
import type { ReplayConsole } from './replay-console.ts';
import type { ClaudeLogin } from './claude-login.ts';
import type { CodexLogin } from './codex-login.ts';
import type { SignIns } from './sign-ins.ts';
import type { SideAskContext, SideAskInput, SideAskResult, SideAskTurn } from './side-ask.ts';

const MAX_BODY_BYTES = 1024 * 1024;
// GitHub's own hook payloads go up to 25 MB, and its signature covers every byte: an inbound
// request is read whole, then judged by the much smaller `triggers.dataLimitKb` before anything
// is stored. This is GitHub's protocol fact, not a behaviour of this service to tune.
const MAX_INBOUND_BODY_BYTES = 25 * 1024 * 1024;
const MAX_STREAM_BUFFER_BYTES = 1024 * 1024;
const DEFAULT_PAGE = 50;
const MAX_PAGE = 200;
// A project's conversation page reads this many of a segment's messages at once.
const CONVERSATION_LIMIT = 500;
// How many of a project's latest trigger occurrences its page shows.
const RECENT_FIRES = 30;
const TASK_POLL_MS = 1000;
const KEEPALIVE_MS = 15_000;
const CONSOLE_ACTOR = 'console';
// The console as its own toolchain builds it. The page is at "/" and nowhere else.
const CONSOLE_DIST = join(import.meta.dirname, '..', 'console', 'dist');
const CONSOLE_PAGE = 'index.html';
// Where the build puts files named after their content: a new build gives new names.
const HASHED_PREFIX = 'assets/';
const HASHED_CACHE = 'private, max-age=31536000, immutable';
// What the Router or a Worker writes reaches the page as text, never as markup; this is
// the second lock. Scripts, fonts and connections are this origin's and nothing else,
// and a style attribute written in markup is refused. A <style> element is allowed:
// the console's component library adds one of its own when a dialog opens.
const CONSOLE_POLICY = "default-src 'self'; img-src 'self' data: blob:; style-src 'self' 'unsafe-inline'; frame-src 'self' blob:";
const ARTIFACT_PREVIEW_POLICY = "sandbox allow-scripts; default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; connect-src 'none'; form-action 'none'; base-uri 'none'; frame-ancestors 'self'";
const RAW_FILE_POLICY = "default-src 'none'; sandbox";
const SAFE_INLINE_MIMES = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp', 'text/plain']);
const MAX_MESSAGE_ATTACHMENTS = 8;
const CONTENT_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.woff': 'font/woff',
  '.ttf': 'font/ttf',
};
// Static PWA install metadata and icons fetched by mobile OS/browser daemons without session cookies.
const PUBLIC_PWA_ASSET = /^\/(?:manifest\.webmanifest|icons\/[a-zA-Z0-9._-]+\.png)$/;
export const loginLinkPath = (credential: string): string => `/login#${credential}`;
const DEVICE_LOGIN = '/login/device';
const PENDING_COOKIE = 'tycho_pending';
const SETTING = '/api/settings/:key([\\w.]+)';
// An account as the console writes it, by the name each field has in the answers. The
// token goes in on the way in and never comes out.
const ACCOUNT_FIELDS: Record<string, keyof AccountInput> = {
  name: 'name',
  executor: 'executor',
  tiers: 'tiers',
  reset_tiers: 'resetTiers',
  permission_mode: 'permissionMode',
  timeout_ms: 'timeoutMs',
  max_runs: 'maxRuns',
  credential: 'credential',
  provider: 'provider',
};
// A machine's own login as the console writes it: the same settings an account carries.
const MACHINE_LOGIN_FIELDS: Record<string, keyof LoginSettingsInput> = {
  tiers: 'tiers',
  reset_tiers: 'resetTiers',
  permission_mode: 'permissionMode',
  timeout_ms: 'timeoutMs',
  max_runs: 'maxRuns',
};
const LOOPBACK = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);

// Whether what a caller showed is this secret, in time that does not depend on how much of
// it matched. Hashed first so that lengths do not have to agree.
function sameSecret(shown: unknown, expected: string | undefined): boolean {
  if (typeof shown !== 'string' || !expected) return false;
  const digest = (text: string): Buffer => createHash('sha256').update(text).digest();
  return timingSafeEqual(digest(shown), digest(expected));
}
// A Task whose machine is out of contact is being worked on by the rules, not by the owner.
const MOVING = new Set(['queued', 'running', 'stopping', 'needs_verification']);

type Visitor = ConsoleSession & { fromMemory?: true };

interface Asked {
  request: IncomingMessage;
  response: ServerResponse;
  url: URL;
  // What the `:name` parts of the route's path stood for, in order.
  params: string[];
  // The listener the request came in by. What comes in by the outside one is from the
  // internet, whatever address it shows: the gateway's requests arrive from this machine.
  outside: boolean;
}

// One row for everything the service answers except the pages. `outside: true` is what
// lets a route be reached through the gateway: a row without it is served on the inside
// listener only. A route for this machine's own processes, which shows the token that
// process was given, cannot carry the mark at all.
export type Route = {
  method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  path: string;
  // Reading the file catalog must not touch the ledger, including session timestamps.
  skipSessionWrite?: true;
} & (
  // `ifShown`: taken only by a request that shows a token. One without is left to the
  // row for browsers further down.
  | { token: () => string | readonly string[] | undefined; ifShown?: true; anonymous?: never; node?: never; nodeRelease?: never; wiki?: never; inbound?: never; outside?: never; handle(asked: Asked): unknown }
  | { anonymous: true; token?: never; node?: never; nodeRelease?: never; wiki?: never; inbound?: never; outside?: true; handle(asked: Asked): unknown }
  // A Wiki MCP client on this machine (docs/design/knowledge-and-skills.md §4.3): the Wiki token a
  // Run was given, from the loopback only, on the inside listener only — the type cannot mark it
  // outside. It opens the four Wiki tools and nothing else; a machine elsewhere reaches the
  // same tools through its node channel.
  | { wiki: true; token?: never; anonymous?: never; node?: never; nodeRelease?: never; inbound?: never; outside?: never; handle(asked: Asked & { runSession: RunKnowledgeSession }): unknown }
  // A machine's own client. Reachable from the internet, which is the point, and open to
  // no other kind of caller: neither a console cookie nor this machine's own token is
  // looked at here (nodes.md §5.3).
  | { node: true; outside: true; token?: never; anonymous?: never; nodeRelease?: never; wiki?: never; inbound?: never; handle(asked: Asked & { node: MachineRecord }): unknown }
  // Read-only release lookup/download routes: accept either a registered machine token or an
  // active (non-revoked, non-expired) pool enrollment token (`typ_...`) for pre-join bootstrap.
  // When authenticated with a pool token, `node` is `null` and handlers MUST perform zero writes.
  | { nodeRelease: true; outside: true; token?: never; anonymous?: never; node?: never; wiki?: never; inbound?: never; handle(asked: Asked & { node: MachineRecord | null }): unknown }
  // An inbound source's entrance (docs/design/triggers.md §2.2): its signature is its one
  // authentication, checked by the handler. Nothing else a request shows is looked at here — no
  // console cookie, no token of this machine or of the Router — and it opens nothing else.
  | { inbound: true; outside: true; token?: never; anonymous?: never; node?: never; nodeRelease?: never; wiki?: never; handle(asked: Asked): unknown }
  // The rest are for a browser that is signed in.
  | { anonymous?: never; token?: never; node?: never; nodeRelease?: never; wiki?: never; inbound?: never; outside?: true; handle(asked: Asked & { visitor: Visitor }): unknown }
);

// `:name` stands for one segment of the path, `:name(...)` for what the pattern in the
// brackets matches.
function pathPattern(path: string): RegExp {
  return new RegExp(`^${path.replace(/:\w+(?:\(([^)]+)\))?/g, (_part, pattern?: string) => `(${pattern ?? '[^/]+'})`)}$`);
}

// A row only a machine's own client may take, told apart from the rest so that the token
// check and the handler both know what they have.
type NodeRoute = Extract<Route, { node: true }>;
const isNodeRoute = (route: Route): route is NodeRoute => (route as { node?: true }).node === true;
type NodeReleaseRoute = Extract<Route, { nodeRelease: true }>;
const isNodeReleaseRoute = (route: Route): route is NodeReleaseRoute => (route as { nodeRelease?: true }).nodeRelease === true;
type WikiRoute = Extract<Route, { wiki: true }>;
const isWikiRoute = (route: Route): route is WikiRoute => (route as { wiki?: true }).wiki === true;
type InboundRoute = Extract<Route, { inbound: true }>;
const isInboundRoute = (route: Route): route is InboundRoute => (route as { inbound?: true }).inbound === true;

// How a route tells who may call it, for the list of what can be reached.
const authOf = (route: Route): 'token' | 'anonymous' | 'wiki' | 'node' | 'signature' | 'login' =>
  route.token ? 'token' : route.anonymous ? 'anonymous' : isWikiRoute(route) ? 'wiki' : (isNodeRoute(route) || isNodeReleaseRoute(route)) ? 'node' : isInboundRoute(route) ? 'signature' : 'login';

// What an inbound caller is answered when its request is not accepted (§2.2, §4): a full queue and
// a rate reached are "later", which a retry with the same event id may get past; so is a paused project.
const REFUSAL_STATUS: Record<RefusalReason, number> = {
  unsigned: 400,
  signature: 401,
  stale: 401,
  disabled: 403,
  conflict: 409,
  source: 409,
  too_large: 413,
  queue_full: 429,
  rate_trigger: 429,
  rate_global: 429,
  // Paused or archived by the owner: nothing runs now, and a retry after the restore is accepted.
  project_paused: 503,
  project_archived: 503,
  // Hard circuit breaker tripped for this scope: refuse new admissions until cooldown or clear.
  breaker_open: 503,
  // Well-formed and signed, but it names no project this source lets through.
  no_project: 422,
};

// Who the gateway or reverse proxy says a request is from: the rightmost non-empty entry
// in X-Forwarded-For (written by the trusted proxy via `$remote_addr` or
// `$proxy_add_x_forwarded_for`, ignoring any spoofed leftmost entries or unstripped
// X-Real-IP headers from clients). Without one, everything that comes in by the outside
// listener counts as one source.
function forwardedFrom(request: IncomingMessage): string {
  const header = request.headers['x-forwarded-for'];
  const raw = Array.isArray(header) ? header.join(',') : (header ?? '');
  const entries = raw.split(',').map((entry) => entry.trim()).filter(Boolean);
  return entries.at(-1) ?? '';
}

function requireConfigVersion(version: unknown, current: string | undefined): void {
  if (version === undefined) return;
  if (typeof version !== "string" || version.length !== 64) throw new InputError("配置版本格式无效");
  if (version !== current) throw new HttpError(409, "配置已变更，请重新读取后再保存");
}

class HttpError extends Error {
  status: number;

  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

interface Stream {
  publish<K extends SseEventName>(event: K, data: SseEventMap[K]): void;
  // A stream opened under a login ends with it; `owner` is what detach() finds it by.
  attach(response: ServerResponse, owner?: string, runs?: readonly string[], valid?: () => boolean): void;
  detach(owner: string): void;
  readonly size: number;
  close(): void;
}

function fileBytesMissing(dataDir: string, row: ProjectFileRow): boolean {
  return statSync(projectFilePath(dataDir, row.project_id, row.id), { throwIfNoEntry: false }) === undefined;
}

function fileSummaryWithAvailability(row: ProjectFileRow, dataDir?: string): ProjectFileSummary {
  const summary = toProjectFileSummary(row);
  if (dataDir && fileBytesMissing(dataDir, row)) summary.unavailable = true;
  return summary;
}

function messageAttachments(ids: readonly string[], byId?: ReadonlyMap<string, ProjectFileSummary>) {
  const attachments: ProjectFileSummary[] = [];
  const expired: string[] = [];
  for (const id of ids) {
    const file = byId?.get(id);
    if (file) attachments.push(file);
    else expired.push(id);
  }
  return {
    ...(attachments.length ? { attachments } : {}),
    ...(expired.length ? { expired_attachment_ids: expired } : {}),
  };
}

// What a message's stored `attachments_json` adds to an answer: the ids it names, the files the
// reader still has (when the caller looked them up) with the ones it no longer does, and the
// grouped citation references. One conversion serves the single live event and a whole page.
function messagePayloadOf(
  raw: string | null,
  files?: ReadonlyMap<string, ProjectFileSummary>,
): { ids: string[]; payload: Record<string, unknown> } {
  const ids = parseAttachmentIds(raw);
  const references = groupComposerReferences(parseMessageReferences(raw));
  return {
    ids,
    payload: {
      ...(files === undefined ? {} : messageAttachments(ids, files)),
      ...(countComposerReferences(references) > 0 ? { references } : {}),
    },
  };
}

// Best effort by design: a client that missed something reads the snapshot again.
export function hydrateMessageEvent(
  ledger: Pick<Ledger, 'listProjectFilesByIds' | 'confirmedTurnMessageIds'>,
  payload: unknown,
  dataDir?: string,
): unknown {
  if (payload === null || typeof payload !== 'object' || Array.isArray(payload)) return payload;
  const record = payload as Record<string, unknown>;
  const messageId = typeof record.id === 'string' ? record.id : null;
  const needsTurn = record.direction === 'in'
    && messageId !== null
    && !Object.hasOwn(record, 'turn_message_id');
  const turnPatch = needsTurn
    ? {
        turn_message_id: ledger.confirmedTurnMessageIds([
          record as unknown as Pick<MessageRow, 'id' | 'direction' | 'state' | 'project_id' | 'segment_id' | 'lead_id'>,
        ]).get(messageId) ?? null,
      }
    : undefined;
  if (Array.isArray(record.attachments)) return turnPatch ? { ...record, ...turnPatch } : payload;
  const raw = typeof record.attachments_json === 'string' ? record.attachments_json : null;
  const ids = parseAttachmentIds(raw);
  const files = typeof record.project_id === 'string' && ids.length > 0
    ? new Map(ledger.listProjectFilesByIds(record.project_id, ids).map((row) => [row.id, fileSummaryWithAvailability(row, dataDir)]))
    : undefined;
  const { payload: extra } = messagePayloadOf(raw, files);
  return Object.keys(extra).length > 0 || turnPatch ? { ...record, ...(turnPatch ?? {}), ...extra } : payload;
}

const CHANGED_COALESCE_MS = 200;

export function createStream({
  keepaliveMs = KEEPALIVE_MS,
  changedCoalesceMs = CHANGED_COALESCE_MS,
}: { keepaliveMs?: number; changedCoalesceMs?: number } = {}): Stream {
  const clients = new Map<ServerResponse, { owner: string | undefined; runs: Set<string>; valid?: () => boolean }>();
  let changedTimer: ReturnType<typeof setTimeout> | undefined;
  // What the coalescing window has heard so far. The domains are a union; the scope survives
  // only while every signal names the same project and lead. A signal that names neither is
  // "unknown", and the frame goes out without narrowing anything.
  let pendingDomains: Set<string> | undefined;
  let pendingDomainWildcard = false;
  let pendingScopes = new Set<string>();
  let pendingScopeWildcard = false;

  function resetPendingChanged(): void {
    pendingDomains = undefined;
    pendingDomainWildcard = false;
    pendingScopes = new Set();
    pendingScopeWildcard = false;
  }

  function absorbChanged(payload: SseChangedPayload): void {
    const domains = payload.domains ?? (payload.domain ? payload.domain.split(',').map((part) => part.trim().toLowerCase()).filter(Boolean) : []);
    if (domains.length === 0) pendingDomainWildcard = true;
    else {
      pendingDomains ??= new Set();
      for (const domain of domains) pendingDomains.add(domain);
    }
    if (payload.project_id === undefined || payload.project_id === null) pendingScopeWildcard = true;
    else pendingScopes.add(JSON.stringify([payload.project_id, payload.lead_id ?? null]));
  }

  function pendingChangedFrame(): string {
    const frame: { domains?: string[]; domain?: string; project_id?: string | null; lead_id?: string | null } = {};
    if (!pendingDomainWildcard && pendingDomains !== undefined && pendingDomains.size > 0) {
      const domains = [...pendingDomains];
      Object.assign(frame, { domains, domain: domains.join(',') });
    }
    if (!pendingScopeWildcard && pendingScopes.size === 1) {
      const [projectId, leadId] = JSON.parse([...pendingScopes][0]!) as [string, string | null];
      Object.assign(frame, { project_id: projectId, lead_id: leadId });
    }
    return `event: changed\ndata: ${JSON.stringify(frame)}\n\n`;
  }

  // Whatever a slow reader has not taken stays in this process. Cut off, it reads the
  // snapshot again when it reconnects, which is the same as having missed an event.
  function send(client: ServerResponse, frame: string): void {
    client.write(frame);
    if (client.writableLength <= MAX_STREAM_BUFFER_BYTES) return;
    clients.delete(client);
    client.destroy();
  }

  function broadcast(frame: string, runId?: string): void {
    for (const [client, subscription] of clients) {
      if (runId !== undefined && !subscription.runs.has(runId)) continue;
      send(client, frame);
    }
  }

  function flushChanged(): void {
    changedTimer = undefined;
    if (clients.size === 0) {
      resetPendingChanged();
      return;
    }
    const frame = pendingChangedFrame();
    resetPendingChanged();
    broadcast(frame);
  }

  function heartbeat(): void {
    for (const [client, subscription] of clients) {
      if (subscription.valid && !subscription.valid()) {
        clients.delete(client);
        client.end();
      } else send(client, ': keepalive\n\nevent: ping\ndata: {}\n\n');
    }
  }
  const keepalive = setInterval(heartbeat, keepaliveMs);
  keepalive.unref();

  return {
    get size() {
      return clients.size;
    },
    publish(event, data) {
      // Fixed-window coalescing for invalidation-only `changed` signals: a rapid burst of
      // ledger writes collapses into one frame per window, with the domains unioned and the
      // scope kept only while every signal names the same one. Live `message`, `delta`, `task`,
      // `run_event` and `router_step` frames are never delayed.
      if (event === 'changed') {
        if (clients.size === 0) return;
        absorbChanged(data as SseChangedPayload);
        if (changedCoalesceMs > 0) {
          if (changedTimer === undefined) {
            changedTimer = setTimeout(flushChanged, changedCoalesceMs);
            changedTimer.unref?.();
          }
          return;
        }
        flushChanged();
        return;
      }
      const frame = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
      broadcast(frame, event === 'run_event' ? (data as { run_id: string }).run_id : undefined);
    },
    attach(response, owner, runs = [], valid) {
      response.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-store',
        Connection: 'keep-alive',
        // For the gateway's reverse proxy: nginx holds a response back until its buffer
        // fills unless the response itself says not to.
        'X-Accel-Buffering': 'no',
      });
      response.write(': connected\n\n');
      clients.set(response, { owner, runs: new Set(runs), valid });
      response.on('close', () => clients.delete(response));
    },
    detach(owner) {
      for (const [client, subscription] of clients) {
        if (subscription.owner !== owner) continue;
        clients.delete(client);
        client.end();
      }
    },
    close() {
      clearInterval(keepalive);
      if (changedTimer !== undefined) {
        clearTimeout(changedTimer);
        changedTimer = undefined;
      }
      for (const client of clients.keys()) client.end();
      clients.clear();
    },
  };
}

export interface TaskAssignment {
  login_id: string | null;
  tier: string | null;
  login_name: string | null;
  executor: string | null;
  machine_name: string | null;
  placed_by: string | null;
  is_live: boolean;
}

type ProjectDispatchOrder = Partial<Record<TierId, string[]>>;
type EffectiveProjectDispatchOrder = Partial<Record<TierId, string[]>>;

export interface HttpOptions {
  // The Host supplies the data directory containing its live ledger.db.
  dataDir?: string;
  skillsManifestOps?: SkillsManifestCacheOps;
  weixin?: Weixin;
  github?: GitHubService;
  runKnowledgeAuth?: RunKnowledgeAuth;
  leadTurnAuth?: LeadTurnAuth;
  remoteLeadTurns?: Pick<RemoteLeadTurns, 'credentialForTurn'>;
  replay?: ReplayConsole;
  ledger: Ledger;
  tools: Pick<Tools, 'names' | 'list' | 'call'>;
  auth: Auth;
  session: Pick<SessionHost, 'admitTool' | 'toolTokens' | 'projectOfToken' | 'kick' | 'interrupt' | 'restart' | 'retryLead'> & Partial<Pick<SessionHost, 'releaseProject' | 'scopeOfToken' | 'retryMessage'>> & {
    status(): Omit<ReturnType<SessionHost['status']>, 'resting_until' | 'projects'> & {
      resting_until?: string | null;
      projects: (Omit<ReturnType<SessionHost['status']>['projects'][number], 'resting_until' | 'lead_id' | 'offline_reason' | 'turn_started_at' | 'remote_status_unknown'> & { resting_until?: string | null; lead_id?: string | null; offline_reason?: string | null; turn_started_at?: string | null; remote_status_unknown?: boolean })[];
    };
  };
  stream: Stream;
  runner?: Pick<Runner, 'events' | 'eventBase' | 'subscribe' | 'interrupt' | 'eventSnapshot' | 'abandon' | 'machines' | 'check' | 'checkMachine'> & Partial<Pick<Runner, 'readReportFile' | 'recoverRunReport' | 'readStderrSnippet'>>;
  accounts: Pick<Accounts, 'list' | 'get' | 'put' | 'remove' | 'executors' | 'permissionModes' | 'tierForms' | 'providerForms' | 'checkLine' | 'credentialExecutors' | 'accountLogins' | 'setCredential'> & Partial<Pick<Accounts, 'judgeReport' | 'machineQuotaOffered' | 'canRoute'>>;
  // Signing in to a Claude account from the console (docs/design/native-login.md). Absent in a
  // service without it: the page offers no login, and the routes say there is none.
  claudeLogin?: Pick<ClaudeLogin, 'executor' | 'available' | 'start' | 'get' | 'submit' | 'save' | 'cancel'>;
  codexLogin?: Pick<CodexLogin, 'executor' | 'available' | 'start' | 'get' | 'save' | 'cancel'>;
  // Signing a machine in to one of its executors, run on that machine (service/sign-ins.ts).
  // Absent in a service without it: the routes say there is none, and polls name no sign-in.
  signIns?: Pick<SignIns, 'start' | 'get' | 'submitCode' | 'cancel' | 'listFor'>;
  // Every login a round can run as, and the machines' own logins to set.
  logins: Pick<Logins, 'get' | 'list' | 'machineLogins' | 'putMachineLogin' | 'removeMachineLogin'>;
  // What an account's executor last reported about its models. Absent in a service without
  // one, and then an account shows no list rather than a made-up one.
  models?: Pick<Models, 'state' | 'refresh' | 'reschedule'> & Partial<Pick<Models, 'readLine'>>;
  // Multi-machine CLI fleet updater (version drift check, idle-safe updates, scheduled policy).
  executorUpdates?: Pick<ExecutorUpdates, 'status' | 'refreshUpstream' | 'triggerUpdate' | 'setPolicy'>;
  // Host automatic update check and safe one-click upgrade from GitHub Releases.
  hostUpdate?: Pick<HostUpdateService, 'status' | 'checkNow' | 'applyUpdate'>
    & Partial<Pick<HostUpdateService, 'desktopLatestManifest' | 'resolveDesktopDownload'>>;
  // Self-configuration proposal & safe-tuning engine (project & global operational settings).
  configProposals?: ConfigProposals;
  // Ephemeral read-only Side Ask runner for clarifying questions without mutating ledger history.
  sideAsk?: (projectId: string, context: SideAskContext, input: SideAskInput) => Promise<SideAskResult>;
  // Asking an account's quota now (docs/design/usage.md §3). Absent in a service without it:
  // the figures are only those the rounds report, and the page says nothing can be asked.
  quota?: Pick<QuotaReads, 'refusal' | 'read' | 'readStale' | 'state'>;
  machines: Pick<Machines, 'list' | 'get' | 'setNote' | 'remove'> & Partial<Pick<Machines, 'getIsolationTrust' | 'setIsolationTrust'>>;
  // The machines that came back by themselves: who is asking to be let in, who is
  // connected right now, and the one command each of them carries (nodes.md §5.3).
  nodes: Pick<Nodes, 'register' | 'claim' | 'pendingJoins' | 'decide' | 'admitLocal' | 'authenticate' | 'poll' | 'report' | 'leave' | 'connected' | 'lastSeen' | 'reportedRuns' | 'reportedExecutors' | 'askExecutors' | 'noteProtocol' | 'clearProtocol' | 'redeem' | 'noteRelease' | 'reportedRelease' | 'reportedOutput' | 'reportedServiceManager' | 'boundedOutput'> & Partial<Pick<Nodes, 'reportedSkills' | 'reportedIsolation' | 'send' | 'supportsLeadTurns' | 'supportsIndependentReview' | 'reportedCapabilities' | 'reportedAutoUpdate' | 'supportsGitHubHttpsFetch' | 'redeemPool' | 'refusesProtocol'>>;
  // The host's own release, as a machine's client fetches it (docs/design/nodes.md §1.4).
  // Absent in a service that has none to hand out: the routes answer with why.
  nodeRelease?: Pick<NodeReleases, 'answer' | 'package'>;
  // The setting node.releaseCheckMs, told to a client with every answer.
  nodeReleaseCheckMs: () => number;
  // What one round's snapshot is, as the files a machine writes: the machine fetches them
  // itself (nodes.md §8.2, "大块数据是机器来取的").
  roundSnapshot: (runId: string) => { run_dir: string; files: { path: string; text: string }[] } | null;
  // The account's token for one round, read at the moment it is handed over and never
  // written down. Null when that round has none to give.
  roundCredential: (runId: string) => Promise<{ run_id: string; value: string } | null> | { run_id: string; value: string } | null;
  // The one-time join materials for a round that is starting, minted at this call (nodes.md
  // §1.3). Null when the round's task has no open quota.
  roundInvite: (runId: string) => string[] | null;
  // Write-only from here: whether one is set is all any answer says about it.
  wecomSecret: { isSet(): boolean; set(secret: unknown, ctx: Ctx): void };
  reconnectWecom?: () => { connected: boolean; since: string | null; error: string | null } | null;
  // The inbound sources' keys and the check of a request's signature (docs/design/triggers.md §2.2).
  inbounds: Inbounds;
  projectDirectory?: ReturnType<typeof createProjectDirectory>;
  // Where the owner kept skill files by project before skills were ledger entries (the data
  // directory's `skills`): what the knowledge page's import reads by default, and nothing else.
  skillFolder: string;
  doctor: () => Promise<DoctorCheck[]>;
  // A login link as it has to be opened: on the address others reach the service by.
  loginUrl: (path: string) => string;
  // A project was deleted (project-sessions, "项目的生命周期"): what it left on disk is cleared
  // now rather than at the next housekeeping pass. Absent in a service without a disk to tidy.
  cleanupAfterProjectDelete?: () => void;
  // The address the pages are opened at through the gateway, which is where a write that
  // comes in by the outside listener has to be from. Empty when none is set.
  publicUrl?: () => string;
  gateway?: () => GatewayStatus;
  // The loopback port currently bound for the local reverse proxy outside listener (0 when off).
  reverseProxyPort?: () => number;
  // The clock the count of failed logins from outside runs by, and how many it lets by.
  now?: () => number;
  loginLimit: LoginLimitPolicy;
  // Logins with work waiting and no machine that answers, as the dispatcher last found.
  waitingLogins?: () => WaitingLogin[];
  // What a Task is waiting for when none of its logins can take it now, as the
  // dispatcher would find; null when one can.
  dispatchDiagnostics?: (task: TaskRow) => unknown;
  taskWait?: (task: TaskRow) => Wait | null;
  // The grace period the Runner judges by, for saying from when a lost Run may be continued.
  lostGraceMs: () => number;
  // How often a machine's client looks at its own executors again: told with every poll.
  nodeLookEveryMs: () => number;
  // How long a machine may spend on the one command that lists its executor's models
  // (node.modelListTimeoutMs), told with every poll answer. Its own span because it may have
  // to reach the vendor after a fresh sign-in, unlike the other probes.
  nodeModelListTimeoutMs: () => number;
  // How long a machine may spend on a read of one of its own logins' quota
  // (node.quotaReadTimeoutMs), told with every poll answer. Its own span too: one of these
  // commands counts a whole session's use before it answers.
  nodeQuotaReadTimeoutMs: () => number;
  // Separate from the tool token, which is handed to the Router's proxy.
  loginToken: string;
  // What this machine's own commands show: to stop the service, and to ask who it is.
  shutdownToken: string;
  // What only the running service knows about the release it is: whether its ledger can
  // be read at all and whether it can be written, whether the inventory that follows a
  // start has finished, and how long a release is watched for crashes. Asked by the
  // command putting a release in place, over the inside listener.
  releaseCheck: () => { ledger: string; degraded: boolean; recovering: boolean; health_window_ms: number; recovery_wait_ms?: number };
  // Lets the turn being handled finish, up to the owner's setting, before the service is
  // stopped. Answers anyway once that limit is past.
  drain: () => Promise<{ drained: boolean; waited_ms: number }>;
  // Accepting a Task and taking back what its Run left: one implementation for the page
  // and for the Router's own tool.
  accept: Acceptor;
  // On-demand pulling of Worker visual/document deliverables into project files before acceptance.
  deliverables?: { ingestTask(taskId: string): Promise<{ files: ProjectFileSummary[]; problem: string | null }> };
  // The release packages the Runs left, how the last launch ended, and putting one in
  // place: the one thing the console does that an installed copy does and a checkout
  // cannot.
  releases: {
    dataDir: string;
    version: string;
    last: () => ReleaseResult | null;
    // What the owner asked for, once no result has answered it yet.
    intent: () => ReleaseIntent | null;
    // Whether an upgrade command is at work right now: the one thing that makes a second
    // request for the same release a report rather than a second release.
    attempting: () => boolean;
    // Starting the upgrade command on the package the owner confirmed, by name, digest and
    // size. It outlives this service: it is the one that stops it.
    launch: (runId: string, chosen: { name: string; sha256: string; bytes: number }, ctx: Ctx) => { started: boolean; version: string };
  };
  // Who this service is and where it really listens.
  instance: () => Record<string, unknown>;
  onShutdown: () => void;
  channels?: () => unknown;
  // The last count of what the instances hold that a restored ledger does not know.
  orphans?: () => OrphanReport[];
  backup: Pick<Backups, 'status' | 'trigger'>;
  settings: Pick<Settings, 'list' | 'set' | 'reset' | 'get'>;
  // Read-only facts for the settings page, as they are when asked. Addresses and paths,
  // never what is behind them.
  deployment: () => Promise<{ title: string; value: string }[]>;
  // The built console, where a test keeps a stand-in. Absent means the one of this checkout.
  consoleDir?: string;
  log?: (line: string) => void;
}

function sendJson(response: ServerResponse, status: number, body: unknown, indent?: number): void {
  const bytes = Buffer.from(JSON.stringify(body, null, indent) ?? '', 'utf8');
  response.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'Content-Length': String(bytes.byteLength),
  });
  response.end(bytes);
}

function sendPage(response: ServerResponse, status: number, html: string): void {
  response.writeHead(status, {
    'Content-Type': 'text/html; charset=utf-8',
    'Cache-Control': 'no-store',
    // Not no-referrer: that would turn the form's own Origin into "null".
    'Referrer-Policy': 'strict-origin',
  });
  response.end(html);
}

// The one reader of request bodies. Bytes that are not UTF-8 (a Windows console's GBK)
// are refused, not decoded with replacement characters and stored as the text.
const UTF8 = new TextDecoder('utf-8', { fatal: true });

// A body as its bytes, for what is judged by exactly those: an inbound request's signature.
async function readBytes(request: IncomingMessage, limit = MAX_BODY_BYTES): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request as AsyncIterable<Buffer>) {
    size += chunk.length;
    if (size > limit) throw new HttpError(413, '请求体过大');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

async function readText(request: IncomingMessage): Promise<string> {
  const bytes = await readBytes(request);
  try {
    return UTF8.decode(bytes);
  } catch {
    throw new HttpError(400, '请求正文不是 UTF-8 编码，没有收下');
  }
}

function parseObject(text: string): Record<string, unknown> {
  try {
    const value: unknown = JSON.parse(text);
    if (value === null || typeof value !== 'object' || Array.isArray(value)) throw new Error('不是对象');
    return value as Record<string, unknown>;
  } catch {
    throw new HttpError(400, '请求体不是 JSON 对象');
  }
}

const USAGE_RANGE_MAX_MS = 366 * 24 * 60 * 60 * 1000;

// The range the usage page asks for: two instants and the reader's offset from UTC in minutes,
// so that its days are the reader's (docs/design/usage.md §4).
function usageQuery(url: URL): UsageQuery {
  const from = url.searchParams.get('from') ?? '';
  const to = url.searchParams.get('to') ?? '';
  const tz = Number(url.searchParams.get('tz') ?? '0');
  for (const [name, value] of [['from', from], ['to', to]] as const) {
    if (Number.isNaN(Date.parse(value))) throw new InputError(`${name} 应为一个时刻`);
  }
  if (!Number.isInteger(tz) || Math.abs(tz) > 14 * 60) throw new InputError('tz 应为与 UTC 相差的分钟数');
  // The page asks for 90 days at most; a year bounds what one read of the ledger sums.
  if (Date.parse(to) - Date.parse(from) > USAGE_RANGE_MAX_MS || Date.parse(to) < Date.parse(from)) throw new InputError('时间范围应在一年以内，且开始早于结束');
  const projectId = url.searchParams.get('project');
  const loginIds = [...new Set(url.searchParams.getAll('login').filter(Boolean))].sort();
  return { from: new Date(from).toISOString(), to: new Date(to).toISOString(), tzOffsetMinutes: tz,
    ...(projectId ? { projectId } : {}), ...(loginIds.length ? { loginIds } : {}) };
}

async function readJson(request: IncomingMessage): Promise<Record<string, unknown>> {
  return parseObject(await readText(request));
}

function pageSize(value: string | null, max = MAX_PAGE): number {
  if (value === null) return DEFAULT_PAGE;
  const size = Number(value);
  if (!Number.isInteger(size) || size < 1) throw new HttpError(400, 'limit 应为正整数');
  return Math.min(size, max);
}

// A write whose body may be left out: what a caller with nothing to say sends. Every
// field is then missing, and the route that asked says which ones it needed. Bytes that
// are not UTF-8 are not "nothing said": they are refused like anywhere else.
async function readJsonOrNone(request: IncomingMessage): Promise<Record<string, unknown>> {
  const text = await readText(request);
  try {
    return parseObject(text);
  } catch {
    return {};
  }
}

export function createHttp(options: HttpOptions) {
  const library = createLibrary(options.ledger);
  // What the chat box may offer for a project, and the server's own reading of a posted
  // reference (service/composer-refs.ts). A machine-local skill comes from what that machine
  // last reported, keyed the way the hub keys it: the machine's own id.
  const composerRefs = createComposerRefs(options.ledger, {
    localSkills: (machineId) => options.nodes.reportedSkills?.(machineId)?.local_skills ?? null,
  });
  const { ledger, tools, auth, session, stream, loginToken, shutdownToken, onShutdown } = options;
  const log = options.log ?? ((line: string) => console.error(line));
  const loginLimit = createLoginLimit(options.loginLimit, options.now);
  const timing = debuglog('tycho-host-timing');
  const measure = hostOperationTimer(() => timing.enabled, log);
  const reports = createReportReader();
  let closing = false;
  const runSubscriptions = new Map<string, { count: number; stop: () => void }>();
  const skillsManifestCache = createSkillsManifestCache({
    ...(options.now ? { now: options.now } : {}),
    refreshMs: () => options.settings.get('node.skillsManifestRefreshMs'),
    ...(options.skillsManifestOps ? { ops: options.skillsManifestOps } : {}),
  });
  const streamState = createStreamState(ledger, runSubscriptions, row => stream.publish('task', row));

  const imLoginChannels = (): { wecom: boolean; weixin: boolean } => {
    const ch = options.channels?.() as { wecom?: unknown; weixin?: { state?: unknown } | null } | undefined;
    return {
      wecom: Boolean(ch?.wecom) && options.settings.get('im.wecom.approveLogin'),
      weixin: ch?.weixin?.state === 'connected' && options.settings.get('im.weixin.approveLogin'),
    };
  };

  interface AttentionContext {
    handoffs: ReadonlyMap<string, 'router_processing' | 'router_queued'>;
    ownerRequested: ReadonlySet<string>;
    readySince: ReadonlyMap<string, string>;
    nowMs: number;
    isScopeHealthy: (projectId: string | null, leadId: string | null) => boolean;
    isScopeBusy: (projectId: string | null, leadId: string | null) => boolean;
    isDelegatedReady: (task: { id: string; state: string; project_id?: string | null; lead_id?: string | null; created_at?: string }) => boolean;
    isDelegatedReadyById: (taskId: string) => boolean;
  }

  function buildAttentionContext(allTasks?: readonly TaskRow[]): AttentionContext {
    const tasks = allTasks ?? ledger.listTasks();
    const byId = new Map(tasks.map((task) => [task.id, task]));
    const handoffs = ledger.readyAcceptanceHandoffs();
    const ownerRequested = ledger.readyOwnerRequestedIds();
    const readySince = ledger.readySinceByTaskId();
    const nowMs = (options.now ?? Date.now)();
    const router = session.status() as {
      error?: string | null;
      projects?: { project_id: string; lead_id?: string | null; turn?: string | null; error?: string | null; offline_reason?: string | null }[];
    };
    const scopeOf = (projectId: string | null, leadId: string | null) =>
      projectId === null
        ? undefined
        : router.projects?.find((each) => each.project_id === projectId && (each.lead_id ?? null) === leadId);
    const isScopeHealthy = (projectId: string | null, leadId: string | null): boolean => {
      if (projectId === null) return false;
      if (router.error) return false;
      const scope = scopeOf(projectId, leadId);
      if (scope?.error || scope?.offline_reason) return false;
      return true;
    };
    const isScopeBusy = (projectId: string | null, leadId: string | null): boolean =>
      Boolean(scopeOf(projectId, leadId)?.turn);
    const delegatedCache = new Map<string, boolean>();
    const isDelegatedReady = (task: { id: string; state: string; project_id?: string | null; lead_id?: string | null; created_at?: string }): boolean => {
      const cached = delegatedCache.get(task.id);
      if (cached !== undefined) return cached;
      if (task.state !== 'ready') {
        delegatedCache.set(task.id, false);
        return false;
      }
      const gate = ledger.reviewGateInfo(task.id);
      if (gate?.kind === 'in_review' || gate?.kind === 'review_held') {
        delegatedCache.set(task.id, false);
        return false;
      }
      const projectId = task.project_id ?? null;
      const leadId = task.lead_id ?? null;
      const delegated = ledger.isReadyDelegatedToCoordinator(
        { id: task.id, state: task.state, project_id: projectId, lead_id: leadId, created_at: task.created_at ?? '' },
        {
          handoffs,
          ownerRequested,
          readySince,
          scopeHealthy: isScopeHealthy(projectId, leadId),
          scopeBusy: isScopeBusy(projectId, leadId),
          nowMs,
        },
      );
      delegatedCache.set(task.id, delegated);
      return delegated;
    };
    const isDelegatedReadyById = (taskId: string): boolean => {
      const task = byId.get(taskId);
      return task ? isDelegatedReady(task) : false;
    };
    return { handoffs, ownerRequested, readySince, nowMs, isScopeHealthy, isScopeBusy, isDelegatedReady, isDelegatedReadyById };
  }

  // Every top-level work with its summary, over one reading of the ledger. A work has ended
  // when its summary says so; the ledger keeps every ended one, and the listings that are
  // read on every change carry only the most recent (`RECENT_ENDED`). The others are read a
  // page at a time from the ended list.
  function listWorks() {
    const all = ledger.listTasks();
    const attentionCtx = buildAttentionContext(all);
    const summarize = workSummaries(all, ledger.listApprovalCards(), { isDelegatedReady: attentionCtx.isDelegatedReadyById });
    const projectOf = new Map(all.map((task) => [task.id, task.project_id]));
    const works = ledger.listTaskSummaries({ top: true }).map((row) => ({ ...row, summary: summarize(row.id) }));
    return { all, works, projectOf, attentionCtx };
  }

  const ended = (work: { summary: WorkSummary }): boolean => work.summary.dot === 'done' || work.summary.dot === 'abandoned';
  // The most recently ended first; the id keeps works that ended at the same moment in one order.
  const byEnding = (a: { id: string; summary: WorkSummary }, b: { id: string; summary: WorkSummary }): number =>
    (b.summary.ended_at ?? '').localeCompare(a.summary.ended_at ?? '') || b.id.localeCompare(a.id);

  const recentEndedLimit = (): number => {
    const raw = options.settings.get('work.recentEndedPreviewLimit');
    return typeof raw === 'number' && Number.isInteger(raw) && raw > 0 ? raw : RECENT_ENDED;
  };
  const warmThreadTtlMs = (): number => {
    const raw = options.settings.get('thread.warmTtlHours');
    const hours = typeof raw === 'number' && Number.isInteger(raw) && raw > 0 ? raw : 36;
    return hours * 60 * 60 * 1000;
  };

  // Every work still open, and the most recent ended ones globally, in the order they came.
  function currentWorks<T extends { id: string; summary: WorkSummary }>(works: T[]): T[] {
    const recent = new Set(works.filter(ended).sort(byEnding).slice(0, recentEndedLimit()).map(({ id }) => id));
    return works.filter((work) => !ended(work) || recent.has(work.id));
  }

  // Every work still open, plus every pinned/warm resumable thread, plus up to `work.recentEndedPreviewLimit`
  // most recently ended works per project so history remains accessible without evicting active threads.
  function currentWorksPerProject<T extends {
    id: string;
    project_id: string | null;
    state: string;
    closed_at: string | null;
    created_at: string;
    thread_pinned?: number;
    thread_archived_at?: string | null;
    summary: WorkSummary;
  }>(works: T[]): T[] {
    const byProject = new Map<string, T[]>();
    const keptThreads = new Set<string>();
    const nowMs = Date.now();
    const ttlMs = warmThreadTtlMs();
    for (const work of works) {
      if (!ended(work)) continue;
      const lifecycle = threadLifecycleOf(work, ledger.isTaskResumable(work.id), nowMs, ttlMs);
      if (lifecycle === 'pinned' || lifecycle === 'warm') keptThreads.add(work.id);
      const key = work.project_id ?? '';
      const bucket = byProject.get(key);
      if (bucket) bucket.push(work);
      else byProject.set(key, [work]);
    }
    const recent = new Set<string>();
    const limit = recentEndedLimit();
    for (const bucket of byProject.values()) {
      for (const work of bucket.sort(byEnding).slice(0, limit)) recent.add(work.id);
    }
    return works.filter((work) => !ended(work) || keptThreads.has(work.id) || recent.has(work.id));
  }

  function endedCountsByProject<T extends { project_id: string | null; summary: WorkSummary }>(works: readonly T[]): Record<string, number> {
    const counts: Record<string, number> = {};
    for (const work of works) {
      if (!ended(work)) continue;
      const key = work.project_id ?? '';
      counts[key] = (counts[key] ?? 0) + 1;
    }
    return counts;
  }

  // The tasks under the given works, at any depth, in the ledger's order.
  function descendants<T extends { id: string; parent_id: string | null }>(all: T[], works: { id: string }[]): T[] {
    const under = new Set(works.map(({ id }) => id));
    const byParent = new Map<string, T[]>();
    for (const task of all) {
      if (!task.parent_id) continue;
      const siblings = byParent.get(task.parent_id);
      if (siblings) siblings.push(task);
      else byParent.set(task.parent_id, [task]);
    }
    for (const id of under) for (const child of byParent.get(id) ?? []) under.add(child.id);
    return all.filter((task) => task.parent_id !== null && under.has(task.id));
  }

  const waitingLogins = (): WaitingLogin[] => options.waitingLogins?.() ?? [];

  // What keeps a Task whose Run is past its grace period from going on right now. Null
  // when nothing does and the next round of dispatch takes it up.
  function continuationBlock(taskId: string, noMachine: boolean): 'recovering' | 'paused' | 'project_paused' | 'project_archived' | 'no_machine' | 'limit' | null {
    const { paused, recovering } = ledger.dispatchConditions();
    if (recovering || ledger.getRestore()) return 'recovering';
    if (paused) return 'paused';
    const held = ledger.projectStopped(ledger.getTask(taskId).project_id);
    if (held === 'archived') return 'project_archived';
    if (held === 'paused') return 'project_paused';
    if (noMachine) return 'no_machine';
    return ledger.lostLimitReached(taskId) ? 'limit' : null;
  }

  function activeReview(taskId: string) {
    return ledger.activeReview(taskId);
  }

  interface PresentBatch {
    latestAssignments?: ReadonlyMap<string, RunAssignmentRow>;
    placements?: ReadonlyMap<string, PlacedBy>;
    resumableIds?: ReadonlySet<string>;
    sourceViews?: ReadonlyMap<string, TaskSourceView>;
    activeRuns?: ReadonlyMap<string, RunMetaRow>;
    runExecutors?: ReadonlyMap<string, string | null>;
    loginsById?: ReadonlyMap<string, Login | undefined>;
    machinesById?: ReadonlyMap<string, MachineRecord | undefined>;
  }

  // The logins of a page's rounds, each asked for once: reading one is three queries of its own,
  // so a listing never asks twice for the same one. Null for a round whose login is gone.
  function loginsOf(runs: readonly { login_id: string | null }[]): Map<string, Login | undefined> {
    const logins = new Map<string, Login | undefined>();
    for (const run of runs) {
      if (run.login_id === null || logins.has(run.login_id)) continue;
      logins.set(run.login_id, options.logins.get(run.login_id));
    }
    return logins;
  }

  // The same for the machines a page's rounds ran on: one registration read each, not one per row.
  function machinesOf(runs: readonly { machine_id: string | null }[]): Map<string, MachineRecord | undefined> {
    const machines = new Map<string, MachineRecord | undefined>();
    for (const run of runs) {
      if (run.machine_id === null || machines.has(run.machine_id)) continue;
      machines.set(run.machine_id, options.machines.get(run.machine_id));
    }
    return machines;
  }

  // The executor of each of a page's rounds as the ledger's own fallback reads it, for the rounds
  // whose login is gone: one read for the page. A round whose login is still there answers from
  // the login, and one that recorded no executor says `null` without being read again.
  function runExecutorsFor(
    runs: readonly { id: string; login_id: string | null }[],
    logins: ReadonlyMap<string, Login | undefined>,
  ): Map<string, string | null> {
    const orphaned = runs.filter((run) => run.login_id === null || logins.get(run.login_id) === undefined).map((run) => run.id);
    return ledger.runExecutorsOf(orphaned);
  }

  function batchPresentContext(tasks: readonly { id: string; project_id?: string | null; source_json?: string | null }[], latest?: ReadonlyMap<string, RunAssignmentRow>): PresentBatch {
    if (tasks.length === 0) {
      return { latestAssignments: new Map(), placements: new Map(), resumableIds: new Set(), sourceViews: new Map(), activeRuns: new Map(), runExecutors: new Map(), loginsById: new Map(), machinesById: new Map() };
    }
    const taskIds = tasks.map((task) => task.id);
    const latestAssignments = latest ?? ledger.latestRunAssignments(taskIds);
    const runIds = [...latestAssignments.values()].map((run) => run.id);
    const placements = ledger.placementsOf(runIds);
    const resumableIds = ledger.resumableTaskIds(taskIds);
    // The page's Tasks' pins and rounds, read once for the page rather than once per Task.
    const sourceViews = ledger.taskSourceViews(tasks);
    const activeRuns = ledger.activeRunsByTask(taskIds);
    const loginsById = loginsOf([...latestAssignments.values()]);
    const machinesById = machinesOf([...latestAssignments.values()]);
    const runExecutors = runExecutorsFor([...latestAssignments.values()], loginsById);
    return { latestAssignments, placements, resumableIds, sourceViews, activeRuns, runExecutors, loginsById, machinesById };
  }

  function assignmentOf(
    task: {
      id: string;
      state: string;
      tier?: string | null;
      login_id?: string | null;
      machine_id?: string | null;
    },
    batch?: PresentBatch,
  ): TaskAssignment {
    const tier = task.tier ?? null;
    const pinnedLoginId = task.login_id ?? null;
    const latestRun = batch?.latestAssignments !== undefined
      ? batch.latestAssignments.get(task.id)
      : ledger.latestRunAssignments([task.id]).get(task.id);

    let loginName: string | null = null;
    let executor: string | null = null;
    let machineName: string | null = null;
    let placedBy: string | null = null;

    if (latestRun) {
      const runLogin = latestRun.login_id
        ? (batch?.loginsById !== undefined ? batch.loginsById.get(latestRun.login_id) : options.logins.get(latestRun.login_id))
        : undefined;
      loginName = runLogin?.name ?? latestRun.login_name ?? latestRun.login_id ?? null;
      // Login executor is immutable; only fall back to PK json_extract when the login was deleted.
      // A page read that fallback for all of its rounds at once, so the per-round read is only
      // reached where the page did not ask about this round.
      const runExecutor = batch?.runExecutors?.get(latestRun.id);
      executor = runLogin?.executor ?? (runExecutor !== undefined ? runExecutor : ledger.runExecutorOf(latestRun.id)) ?? null;
      const machine = latestRun.machine_id
        ? (batch?.machinesById !== undefined && batch.machinesById.has(latestRun.machine_id)
          ? batch.machinesById.get(latestRun.machine_id)
          : options.machines.get(latestRun.machine_id))
        : undefined;
      machineName = machine?.id ?? latestRun.machine_id ?? (latestRun.host || null);
      placedBy = batch?.placements !== undefined
        ? (batch.placements.get(latestRun.id) ?? null)
        : (ledger.placementOf(latestRun.id) ?? null);
    } else {
      if (pinnedLoginId !== null) {
        const pinnedLogin = batch?.loginsById !== undefined && batch.loginsById.has(pinnedLoginId)
          ? batch.loginsById.get(pinnedLoginId)
          : options.logins.get(pinnedLoginId);
        loginName = pinnedLogin?.name ?? null;
        executor = pinnedLogin?.executor ?? null;
        machineName = pinnedLogin?.machine ?? null;
      }
      if (task.machine_id) machineName = task.machine_id;
    }

    return {
      tier,
      login_id: latestRun?.login_id ?? pinnedLoginId,
      login_name: loginName,
      executor,
      machine_name: machineName,
      placed_by: placedBy,
      is_live: task.state === 'running' || task.state === 'queued',
    };
  }

  // What the pages say about a Task and the ledger does not hold: what a Task in the
  // queue waits for when none of its logins can take it (a quota to come back, a login
  // to free up, a machine to answer); and, for a Run nobody can speak for, since when the
  // wait that decides its fate has run (out of contact, or answering with no trace of the
  // start), when that wait has lasted the grace period, and what then still stands in the
  // way. That moment is when the Task may go on, never a promise that it will by then.
  // `prefer` is left out of listings that only need a Task's place in the queue: the
  // side column's works and their children never show it.
  function present<T extends {
    id: string; state: string; project_id?: string | null; lead_id?: string | null; source_json?: string | null;
    target_labels_json?: string | null; tier?: string | null;
    revision?: number;
    login_id?: string | null; machine_id?: string | null; thread_pinned?: number | boolean | null;
    thread_archived_at?: string | null; created_at?: string; summary?: WorkSummary;
  }>(
    task: T,
    { prefer: withPrefer = true, leadNames, handoffs, attentionCtx, batch }: {
      prefer?: boolean;
      leadNames?: ReadonlyMap<string, string>;
      handoffs?: ReadonlyMap<string, 'router_processing' | 'router_queued'>;
      attentionCtx?: AttentionContext;
      batch?: PresentBatch;
    } = {},
  ) {
    const loginId = (task as { login_id?: string | null }).login_id;
    const leadId = task.lead_id ?? null;
    const leadName = leadId === null
      ? null
      : (leadNames ? (leadNames.get(leadId) ?? null) : (ledger.findLead(leadId)?.name ?? null));
    const parsed = parseTaskPrefer((task as { prefer_json?: string | null }).prefer_json);
    const prefer = parsed === null
      ? null
      : { login_ids: parsed.login_ids.map((id) => options.logins.get(id)?.name ?? '（已删除的登录）'), reason: parsed.reason };
    // The stored pin is the ledger's; a page gets its projection (source, state, label) only.
    const { source_json: _stored, target_labels_json: rawTargetLabels, thread_pinned: rawPinned, thread_archived_at: rawArchivedAt,
      ...row } = task;
    let targetLabels: string[] | undefined;
    if (typeof rawTargetLabels === 'string' && rawTargetLabels.trim() !== '') {
      try {
        const parsedLabels = JSON.parse(rawTargetLabels);
        if (Array.isArray(parsedLabels)) targetLabels = parsedLabels.filter((x): x is string => typeof x === 'string');
      } catch { /* ignore malformed legacy json */ }
    }
    const resumable = batch?.resumableIds !== undefined
      ? batch.resumableIds.has(task.id)
      : ledger.isTaskResumable(task.id);
    const threadPinned = Boolean(rawPinned);
    const threadArchivedAt = rawArchivedAt ?? null;
    const threadLifecycle = threadLifecycleOf(
      {
        state: task.state,
        closed_at: (task as { closed_at?: string | null }).closed_at ?? null,
        created_at: (task as { created_at?: string }).created_at,
        thread_pinned: threadPinned,
        thread_archived_at: threadArchivedAt,
      },
      resumable,
      Date.now(),
      warmThreadTtlMs(),
    );
    const reviewGate = task.state === 'ready' ? ledger.reviewGateInfo(task.id) : null;
    const activeReviewId = task.state === 'ready' ? (ledger.activeReview(task.id)?.id ?? null) : null;
    const attCtx = attentionCtx ?? (task.state === 'ready' ? buildAttentionContext() : undefined);
    let acceptanceHandoff: 'router_processing' | 'router_queued' | 'owner' | null = null;
    let attentionOwner: AttentionOwner = 'none';
    if (task.state === 'waiting_person' || task.state === 'held') {
      attentionOwner = 'owner';
    } else if (task.state === 'ready') {
      if (reviewGate?.kind === 'in_review') {
        attentionOwner = 'none';
      } else if (reviewGate?.kind === 'review_held') {
        attentionOwner = 'owner';
        acceptanceHandoff = 'owner';
      } else {
        const inFlight = (handoffs ?? attCtx?.handoffs)?.get(task.id);
        const delegated = attCtx ? attCtx.isDelegatedReady(task) : false;
        if (delegated) {
          attentionOwner = leadId ? 'lead' : 'router';
          acceptanceHandoff = inFlight ?? 'router_queued';
        } else {
          attentionOwner = 'owner';
          acceptanceHandoff = 'owner';
        }
      }
    }
    const displayBucket: TaskBucket = taskBucketOf({
      state: task.state,
      summary: task.summary ?? null,
      review_gate: reviewGate,
      active_review: activeReviewId,
      attention_owner: attentionOwner,
      acceptance_handoff: acceptanceHandoff,
    });
    const shown = {
      ...row,
      lead_name: leadName,
      ...(batch?.sourceViews?.get(task.id) ?? ledger.taskSourceView(task)),
      ...(targetLabels === undefined ? {} : { target_labels: targetLabels }),
      assignment: assignmentOf(task, batch),
      resumable,
      thread_pinned: threadPinned,
      thread_archived_at: threadArchivedAt,
      thread_lifecycle: threadLifecycle,
      review_gate: reviewGate,
      attention_owner: attentionOwner,
      display_bucket: displayBucket,
      ...(task.state === 'ready' ? {
        accept_blocked: reviewGate?.message ?? null,
        active_review: activeReviewId,
        acceptance_handoff: acceptanceHandoff,
      } : {}),
      ...(loginId === undefined ? {} : { login_name: loginId === null ? null : options.logins.get(loginId)?.name ?? '（已删除的登录）' }),
      ...(withPrefer ? { prefer } : {}),
    };
    if (task.state !== 'queued' && task.state !== 'needs_verification') return shown;
    const waiting = options.taskWait?.(ledger.getTask(task.id)) ?? null;
    if (task.state === 'queued') return waiting ? { ...shown, waiting } : shown;
    const run = batch?.activeRuns ? batch.activeRuns.get(task.id) : ledger.listActiveRunsMeta().find((active) => active.task_id === task.id);
    const since = run && (unreachableSince(run) ?? unconfirmedSince(run));
    return {
      ...shown,
      lost: {
        since: since ?? null,
        eligible_at: since ? new Date(Date.parse(since) + options.lostGraceMs()).toISOString() : null,
        stopping: run !== undefined && unknownFrom(run) === 'stopping',
        blocked: continuationBlock(task.id, waiting !== null),
        waiting,
        missing_login: run !== undefined && loginMissing(run) ? run.login_name : null,
        unverifiable: (run && unverifiableReason(run)) ?? null,
      },
    };
  }

  // These routes serve this machine's own processes, whatever address the service is
  // bound to. Checked before the token: from anywhere else there is nothing to discuss.
  // `expected`: the one token the route takes, or each of several (every Router process has its own).
  function requireLocal(request: IncomingMessage, expected: string | readonly string[] | undefined): void {
    if (!LOOPBACK.has(request.socket.remoteAddress ?? '')) throw new HttpError(403, '只接受本机请求');
    const taken = typeof expected === 'string' ? [expected] : expected ?? [];
    if (!taken.some((each) => each !== '' && request.headers.authorization === `Bearer ${each}`)) throw new HttpError(401, 'token 无效');
  }

  const shownToken = (request: IncomingMessage): string | undefined => {
    const header = request.headers.authorization ?? '';
    return header.startsWith('Bearer ') ? header.slice(7) : undefined;
  };

  // §9: the cookie is sent whichever page in the browser asks, so a write has to show
  // that it came from this site. The host varies: loopback here, EasyTier from a phone.
  // Through the gateway there is one site, the public address: with none set nothing can
  // show that it came from there, and nothing is written.
  function requireSameOrigin(request: IncomingMessage, outside: boolean): void {
    const { origin, host } = request.headers;
    if (outside) {
      const publicUrl = options.publicUrl?.() ?? '';
      if (publicUrl === '') throw new HttpError(403, '还没有填对外地址，从外面进来的操作一律不接受。在主机上打开控制台，到“设置”里填上');
      if (origin === new URL(publicUrl).origin) return;
    } else if (origin === `http://${host}` || request.headers['sec-fetch-site'] === 'same-origin') return;
    throw new HttpError(403, '请求来源不被允许');
  }

  function createLoginLink({ response }: Asked): void {
    const link = auth.createLink();
    const path = loginLinkPath(link.credential);
    sendJson(response, 201, { path, expires_at: link.expires_at, url: options.loginUrl(path), external: Boolean(options.publicUrl?.()) });
  }

  // The owner's changes to how the service is set up wait for a ledger that can record
  // them and for the inventory to finish, like the settings do. The merge asks the same
  // rule itself, where it writes; this is the entrance.
  function requireSteady(what: string): void {
    assertSteady(ledger.dispatchConditions(), what);
  }

  function shutdown({ response }: Asked): void {
    // After the answer is out: stopping closes this connection too.
    response.once('finish', onShutdown);
    sendJson(response, 202, { stopping: true });
  }

  // Valid credentials always work. The quota only suppresses failed POST replies;
  // previewing or refreshing a link neither spends it nor consumes a failure slot.
  async function exchangeLink({ request, response, outside }: Asked): Promise<void> {
    requireSameOrigin(request, outside);
    if (request.headers['content-type']?.split(';')[0]?.trim().toLowerCase() !== 'application/x-www-form-urlencoded') {
      throw new HttpError(415, '登录需要表单正文');
    }
    const form = new URLSearchParams(await readText(request));
    if (form.getAll('credential').length !== 1 || [...form.keys()].some(key => key !== 'credential')) {
      throw new HttpError(400, '登录表单不完整');
    }
    const cookie = auth.login(form.get('credential')!, outside, request.headers['user-agent'] ?? '');
    if (!cookie) {
      const source = forwardedFrom(request);
      if (outside && loginLimit.closed(source)) sendPage(response, 429, tooManyPage());
      else {
        if (outside) loginLimit.failed(source);
        sendPage(response, 410, deadLinkPage(imLoginChannels()));
      }
      return;
    }
    response.writeHead(303, { 'Set-Cookie': cookie, Location: '/', 'Cache-Control': 'no-store', 'Referrer-Policy': 'strict-origin' });
    response.end();
  }

  async function loginWithPassphrase({ request, response, outside }: Asked): Promise<void> {
    requireSameOrigin(request, outside);
    if (request.headers['content-type']?.split(';')[0]?.trim().toLowerCase() !== 'application/x-www-form-urlencoded') {
      throw new HttpError(415, '登录需要表单正文');
    }
    const form = new URLSearchParams(await readText(request));
    if (form.getAll('passphrase').length !== 1 || [...form.keys()].some((key) => key !== 'passphrase')) {
      throw new HttpError(400, '登录表单不完整');
    }
    const source = forwardedFrom(request);
    if (outside && loginLimit.closed(source)) {
      sendPage(response, 429, tooManyPage());
      return;
    }
    const passphrase = form.get('passphrase')!;
    const key = outside ? (source || 'outside') : (request.socket.remoteAddress || 'global');
    const result = await auth.loginWithPassphrase(passphrase, outside, request.headers['user-agent'] ?? '', key);
    if (result.ok) {
      redirectLogin(response, result.cookie, '/');
      return;
    }
    if (result.reason === 'busy') {
      response.setHeader('Retry-After', String(result.retryAfterSec));
      sendPage(response, 429, enterPage(imLoginChannels(), { hasPassphrase: true, error: '当前登录请求过多，请稍后再试' }));
      return;
    }
    if (result.reason === 'locked') {
      response.setHeader('Retry-After', String(result.retryAfterSec));
      sendPage(response, 429, enterPage(imLoginChannels(), { hasPassphrase: true, error: '尝试次数过多，请稍后再试' }));
      return;
    }
    if (result.reason === 'invalid') {
      if (outside) loginLimit.failed(source);
      sendPage(response, 401, enterPage(imLoginChannels(), { hasPassphrase: true, error: '口令不正确，请重试' }));
      return;
    }
    sendPage(response, 404, enterPage(imLoginChannels(), { hasPassphrase: false }));
  }

  async function setPassphrase({ request, response }: Asked): Promise<void> {
    const { passphrase } = await readJson(request);
    requireSteady('设置主人口令');
    auth.setPassphrase(passphrase);
    sendJson(response, 200, { enabled: true });
  }

  function clearPassphrase({ response }: Asked): void {
    requireSteady('清除主人口令');
    auth.clearPassphrase();
    sendJson(response, 200, { enabled: false });
  }

  function redirectLogin(response: ServerResponse, cookie?: string | string[], location = '/'): void {
    response.writeHead(303, { ...(cookie ? { 'Set-Cookie': cookie } : {}), Location: location,
      'Cache-Control': 'no-store', 'Referrer-Policy': 'strict-origin' });
    response.end();
  }

  function pendingCredential(request: IncomingMessage): string | undefined {
    return (request.headers.cookie ?? '').split(';').map(pair => pair.trim().split('='))
      .find(([name]) => name === PENDING_COOKIE)?.[1];
  }

  function pendingCookie(outside: boolean, credential = '', remainingMs = 0): string {
    return `${PENDING_COOKIE}=${credential}; HttpOnly; SameSite=Strict; Path=${DEVICE_LOGIN}${outside ? '; Secure' : ''}; Max-Age=${Math.max(0, Math.floor(remainingMs / 1000))}`;
  }

  function beginDeviceLogin({ request, response, outside }: Asked): void {
    requireSameOrigin(request, outside);
    const source = forwardedFrom(request);
    if (outside && loginLimit.closed(source)) {
      sendPage(response, 429, tooManyPage());
      return;
    }
    // Creating a request is anonymous work, charged to the same quota as bad links.
    if (outside) loginLimit.failed(source);
    const created = auth.createDeviceLogin(outside, request.headers['user-agent'] ?? '', pendingCredential(request));
    if (!created) sendPage(response, 429, deviceLoginFullPage());
    else redirectLogin(response, pendingCookie(outside, created.credential, created.remaining_ms), DEVICE_LOGIN);
  }

  function waitDeviceLogin({ request, response, outside }: Asked): void {
    response.setHeader('Referrer-Policy', 'strict-origin');
    const result = auth.deviceLogin(pendingCredential(request) ?? '', outside);
    if (result.state === 'approved') redirectLogin(response, [result.cookie, pendingCookie(outside)]);
    else if (result.state === 'pending') sendPage(response, 200, waitDeviceLoginPage(result.request, imLoginChannels()));
    else {
      response.setHeader('Set-Cookie', pendingCookie(outside));
      sendPage(response, 410, endedDeviceLoginPage(result.state === 'rejected'));
    }
  }

  // The one place the owner lets something in by its six digits (nodes.md §1.1 step 2): a
  // device asking to log in, or a machine asking to join. The two keep their own numbers,
  // so one code can name both at once; then both are listed and the owner says which.
  function admissionsOf(code: unknown) {
    const device = auth.lookupDeviceLogin(code);
    const machine = options.nodes.pendingJoins().find((join) => join.code === code);
    return [
      ...(device ? [{ kind: 'device' as const, ...device }] : []),
      ...(machine ? [{ kind: 'machine' as const, ...machine }] : []),
    ];
  }

  async function admission({ request, response, visitor }: Asked & { visitor: Visitor }, action: 'lookup' | 'approve' | 'reject'): Promise<void> {
    const { code, kind, temporary = false } = await readJson(request);
    if (action === 'lookup') {
      const matches = admissionsOf(code);
      if (matches.length === 0) throw new HttpError(404, deviceLoginMissingText);
      sendJson(response, 200, { matches });
      return;
    }
    if (kind === 'device') {
      if (action === 'approve' && typeof temporary !== 'boolean') throw new InputError('temporary 应为布尔值');
      const found = auth.decideDeviceLogin(code, action === 'approve', { actor: `console:${visitor.id}` }, temporary === true);
      if (!found) throw new HttpError(404, deviceLoginMissingText);
      sendJson(response, 200, { kind, device: found.device, ...(action === 'approve' ? { duration_ms: found.duration_ms } : {}) });
      return;
    }
    if (kind !== 'machine') throw new InputError('kind 应为 device 或 machine');
    // The barrier is the hub's: a card's press meets the same one.
    const decided = options.nodes.decide({ code }, action === 'approve', { actor: CONSOLE_ACTOR });
    if (decided.state === 'approved') sendJson(response, 200, { kind, name: decided.join.name, machine: machineView(decided.machine) });
    else if (decided.state === 'rejected') sendJson(response, 200, { kind, name: decided.join.name });
    else throw new HttpError(404, joinMissingText);
  }

  // A read still works when the ledger cannot be written; only the summary suffers.
  function markSeen(id: string): void {
    try {
      auth.touch(id);
    } catch (err) {
      log(`写入上次打开时间失败：${String(err)}`);
    }
  }

  // A Router's step goes out live, from the row the ledger just wrote: the same `router_call.id`,
  // the redacted request as the input, and never the result body. Best effort: a page that misses
  // one reads the turn's steps with its next snapshot.
  function announceRouterStep(callId: string, phase: 'start' | 'end'): void {
    if (stream.size === 0) return;
    try {
      const row = ledger.routerStepRow(callId);
      if (!row) return;
      const payload = routerStepEvent(row, phase);
      if (phase === 'start') {
        const count = ledger.routerCallSummaries([row.message_id]).get(row.message_id)?.count;
        if (count !== undefined) payload.turn_count = count;
      }
      stream.publish('router_step', payload);
    } catch (err) {
      log(`广播负责人步骤 ${callId} 失败：${String(err)}`);
    }
  }

  async function callTool(request: IncomingMessage, response: ServerResponse): Promise<void> {
    // Before the first await: the call belongs to the process whose token it shows, the turn
    // that process is in and so that turn's project, however long its body takes
    // (project-sessions §4). No turn, no reason in the audit trail.
    const admission = session.admitTool(shownToken(request));
    if ('refused' in admission) {
      sendJson(response, 200, { content: [{ type: 'text', text: admission.refused }], isError: true });
      return;
    }
    try {
      const { name, arguments: args } = await readJson(request);
      if (typeof name !== 'string') throw new HttpError(400, '缺少工具名');
      // Asked again right before it acts: the service may have gone degraded or into an
      // inventory, or the turn been interrupted, while the body was on its way (§3).
      const late = admission.recheck();
      if (late !== undefined) {
        sendJson(response, 200, { content: [{ type: 'text', text: late }], isError: true });
        return;
      }
      const { messageId, messageIds, projectId, leadId, contextId, origin, eventConstraints, rootEventId, pauseEpoch, crossProject, redact } = admission;
      const toolCallId = ulid();
      const knownTool = tools.names.includes(name);
      ledger.startRouterCall({
        id: toolCallId, projectId, messageId, messageIds, contextId: contextId ?? null,
        name: knownTool ? name : '未知工具',
        request: knownTool ? routerCallText(args ?? {}, redact) : null,
      });
      announceRouterStep(toolCallId, 'start');
      const finish = (state: NonNullable<RouterCallTrace['result_state']>, text: string | null): void => {
        try {
          ledger.finishRouterCall(toolCallId, state, text);
          announceRouterStep(toolCallId, 'end');
        } catch {
          log(`记录负责人工具 ${toolCallId} 的返回失败`);
        }
      };
      try {
        const result = await tools.call(
          name,
          args,
          { actor: 'router', messageId, messageIds, toolCallId },
          {
            projectId,
            leadId,
            origin,
            ...(eventConstraints === undefined ? {} : { eventConstraints }),
            ...(rootEventId === undefined ? {} : { rootEventId }),
            ...(pauseEpoch === undefined ? {} : { pauseEpoch }),
            ...(crossProject === undefined ? {} : { crossProject }),
          },
        );
        const receipt = routerCallReceipt(result, {
          callId: toolCallId,
          storedText: result.isError ? null : routerCallText(result, redact),
          clientGone: response.destroyed || request.socket.destroyed,
        });
        finish(receipt.state, receipt.text);
        if (!response.destroyed) sendJson(response, 200, receipt.reply);
      } catch (error) {
        finish('failed', null);
        throw error;
      }
    } finally {
      admission.done();
    }
  }

  // As the asking process's scope sees them: a login's choices are that project's, and a
  // Domain Lead sees only 2-level-safe tools (§4, domain-leads §6).
  function listTools(request: IncomingMessage, response: ServerResponse): void {
    const token = shownToken(request);
    const scope = session.scopeOfToken?.(token);
    const projectId = scope?.projectId ?? session.projectOfToken(token);
    if (projectId === undefined) throw new HttpError(401, '这个负责人进程已经不在了');
    sendJson(response, 200, {
      tools: tools.list({
        projectId,
        ...(scope?.leadId ? { leadId: scope.leadId } : {}),
        ...(scope?.origin === undefined ? {} : { origin: scope.origin }),
        ...(scope?.eventConstraints === undefined ? {} : { eventConstraints: scope.eventConstraints }),
        ...(scope?.rootEventId === undefined ? {} : { rootEventId: scope.rootEventId }),
        ...(scope?.pauseEpoch === undefined ? {} : { pauseEpoch: scope.pauseEpoch }),
        ...(scope?.crossProject === undefined ? {} : { crossProject: scope.crossProject }),
      }),
    });
  }

  function requireDataDir(): string {
    const dir = options.dataDir ?? options.releases?.dataDir;
    if (!dir) throw new HttpError(500, '服务未配置数据目录，无法访问项目文件');
    return dir;
  }

  async function replyWithReport(response: ServerResponse, read: (signal: AbortSignal) => Promise<unknown>): Promise<void> {
    if (closing || response.destroyed) return;
    const abort = new AbortController();
    const cancel = () => abort.abort();
    response.once('close', cancel);
    try {
      const report = await read(abort.signal);
      if (!closing && !abort.signal.aborted) sendJson(response, 200, report);
    } catch (error) {
      if (!closing && !abort.signal.aborted) throw error;
    } finally {
      response.off('close', cancel);
    }
  }

  async function usage(response: ServerResponse, url: URL): Promise<void> {
    const query = usageQuery(url);
    // Embedded callers may use an in-memory ledger. A retired connection still reports
    // its own failure through the existing HTTP error handler.
    if (!options.dataDir || ledger.dispatchConditions().paused === null) {
      sendJson(response, 200, ledger.usageReport(query));
      return;
    }
    const path = join(options.dataDir, 'ledger.db');
    await replyWithReport(response, (signal) => reports.readUsage(path, query, signal));
  }

  async function usagePerformance(response: ServerResponse, url: URL): Promise<void> {
    response.setHeader('Cache-Control', 'no-store');
    let query;
    try {
      query = performanceQuery(url.searchParams, Date.now());
    } catch {
      throw new HttpError(400, '耗时诊断需要有效的 UTC 时间窗，最长为 90 天');
    }

    await replyWithReport(response, async (signal) => {
      try {
        // All Console sessions are owner sessions. Use the same project read check
        // as the other browser routes, including access to archived projects.
        if (query.project !== null) ledger.getProject(query.project);
        return await reports.readPerformance(join(requireDataDir(), 'ledger.db'), query, signal);
      } catch (error) {
        if (error instanceof InputError) throw new HttpError(error instanceof NotFoundError ? 404 : 400, '没有这个项目');
        throw new HttpError(503, '暂时无法读取耗时诊断');
      }
    });
  }

  function hydrateMessages(messages: readonly MessageRow[]): (MessageRow & { turn_message_id?: string | null; attachments?: ProjectFileSummary[]; references?: ComposerReferences })[] {
    const turns = ledger.confirmedTurnMessageIds(messages);
    const byProject = new Map<string, Set<string>>();
    const parsed = messages.map((msg) => {
      const ids = parseAttachmentIds(msg.attachments_json);
      if (ids.length > 0 && msg.project_id !== null) {
        let set = byProject.get(msg.project_id);
        if (!set) {
          set = new Set();
          byProject.set(msg.project_id, set);
        }
        for (const id of ids) set.add(id);
      }
      return { msg, ids };
    });
    const filesByProject = new Map<string, Map<string, ProjectFileSummary>>();
    for (const [projectId, idSet] of byProject) {
      const rows = ledger.listProjectFilesByIds(projectId, [...idSet]);
      filesByProject.set(projectId, new Map(rows.map((row) => [row.id, fileSummaryWithAvailability(row, requireDataDir())])));
    }
    return parsed.map(({ msg, ids }) => {
      const files = ids.length > 0 && msg.project_id !== null
        ? filesByProject.get(msg.project_id)
        : undefined;
      const { payload: extra } = messagePayloadOf(msg.attachments_json, files);
      const isInbound = msg.direction === 'in';
      if (!isInbound && Object.keys(extra).length === 0) return msg;
      return {
        ...msg,
        ...(isInbound ? { turn_message_id: turns.get(msg.id) ?? null } : {}),
        ...extra,
      };
    });
  }

  function attachmentDisposition(name: string): string {
    const ascii = name.replace(/[^A-Za-z0-9._ -]+/g, '_');
    const fallback = artifactNameIsUsable(ascii) ? ascii : 'download';
    const encoded = encodeURIComponent(name.toWellFormed()).replace(/[!'()*]/g, (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`);
    return `attachment; filename="${fallback}"; filename*=UTF-8''${encoded}`;
  }

  function listProjectFiles(response: ServerResponse, projectId: string): void {
    ledger.getProject(projectId);
    const files = ledger.listProjectFiles(projectId).map(row => fileSummaryWithAvailability(row, requireDataDir()));
    sendJson(response, 200, { files });
  }

  async function uploadProjectFile(request: IncomingMessage, response: ServerResponse, projectId: string): Promise<void> {
    requireSteady('上传项目文件');
    ledger.getProject(projectId);
    const draft = request.headers['x-file-draft'];
    if (draft !== undefined && draft !== '1') throw new HttpError(400, 'X-File-Draft 只接受 1');
    const rawContentType = typeof request.headers['content-type'] === 'string' ? request.headers['content-type'] : '';
    const baseContentType = rawContentType.split(';')[0]?.trim().toLowerCase() ?? '';

    let name: string;
    let mime: string;
    let kind: ProjectFileKind;
    let summary: string | null = null;
    let bytes: Buffer;

    if (baseContentType === 'application/json' && request.headers['x-file-name'] === undefined) {
      const rawBody = await readBytes(request, MAX_PROJECT_FILE_BYTES + 1024 * 1024);
      let textBody: string;
      try {
        textBody = UTF8.decode(rawBody);
      } catch {
        throw new HttpError(400, '请求正文不是 UTF-8 编码，没有收下');
      }
      const body = parseObject(textBody);
      if (typeof body.name !== 'string' || body.name.trim() === '') throw new HttpError(400, '缺少文件名：name');
      if (typeof body.content !== 'string') throw new HttpError(400, '缺少文件内容：content');
      if (body.mime !== undefined && typeof body.mime !== 'string') throw new HttpError(400, 'mime 应为字符串');
      if (body.kind !== undefined && !isProjectFileKind(body.kind)) throw new HttpError(400, 'kind 只能是 upload、artifact 或 doc');
      if (body.summary !== undefined && body.summary !== null && typeof body.summary !== 'string') {
        throw new HttpError(400, 'summary 应为字符串');
      }
      name = normalizeProjectFileName(body.name);
      mime = normalizeProjectFileMime(body.mime as string | undefined, name);
      bytes = Buffer.from(body.content, 'utf8');
      if (bytes.length > MAX_PROJECT_FILE_BYTES) throw new HttpError(413, '文件大小超过上限（最大 15 MiB）');
      if (isRasterImageMime(mime) && bytes.length > MAX_IMAGE_FILE_BYTES) {
        throw new HttpError(413, '图片大小不能超过 10 MiB');
      }
      kind = (body.kind as ProjectFileKind | undefined) ?? (isPreviewableArtifactMime(mime) ? 'artifact' : 'upload');
      if (typeof body.summary === 'string' && body.summary.trim() !== '') {
        summary = body.summary.trim().slice(0, 500);
      }
    } else {
      bytes = await readBytes(request, MAX_PROJECT_FILE_BYTES);
      const rawFileNameHeader = request.headers['x-file-name'];
      const rawFileNameStr = Array.isArray(rawFileNameHeader) ? rawFileNameHeader[0] : rawFileNameHeader;
      let decodedName = 'upload.bin';
      if (typeof rawFileNameStr === 'string' && rawFileNameStr.trim() !== '') {
        try {
          decodedName = decodeURIComponent(rawFileNameStr);
        } catch {
          throw new HttpError(400, 'X-File-Name 编码不合法');
        }
      }
      name = normalizeProjectFileName(decodedName);
      const rawKindHeader = request.headers['x-file-kind'];
      const rawKind = (Array.isArray(rawKindHeader) ? rawKindHeader[0] : rawKindHeader)?.trim();
      if (rawKind !== undefined && rawKind !== '' && !isProjectFileKind(rawKind)) {
        throw new HttpError(400, 'X-File-Kind 只能是 upload、artifact 或 doc');
      }
      const rawSummaryHeader = request.headers['x-file-summary'];
      const rawSummary = Array.isArray(rawSummaryHeader) ? rawSummaryHeader[0] : rawSummaryHeader;
      if (typeof rawSummary === 'string' && rawSummary.trim() !== '') {
        try {
          const trimmed = decodeURIComponent(rawSummary).trim();
          summary = trimmed === '' ? null : trimmed.slice(0, 500);
        } catch {
          throw new HttpError(400, 'X-File-Summary 编码不合法');
        }
      }
      const rawMimeHeader = typeof request.headers['x-file-mime'] === 'string' ? request.headers['x-file-mime'].trim() : undefined;
      mime = normalizeProjectFileMime(rawMimeHeader || rawContentType, name);
      if (isRasterImageMime(mime) && bytes.length > MAX_IMAGE_FILE_BYTES) {
        throw new HttpError(413, '图片大小不能超过 10 MiB');
      }
      kind = rawKind && isProjectFileKind(rawKind) ? rawKind : (isPreviewableArtifactMime(mime) ? 'artifact' : 'upload');
    }

    const dataDir = requireDataDir();
    const fileId = ulid();
    const { size, sha256 } = writeProjectFileBytes(dataDir, projectId, fileId, bytes);
    let row;
    try {
      row = ledger.createProjectFile({
        id: fileId,
        projectId,
        name,
        mime,
        size,
        sha256,
        kind,
        origin: 'owner',
        retention: draft === '1' ? 'temporary' : 'project',
        summary,
      });
    } catch (err) {
      try {
        removeProjectFileBytes(dataDir, projectId, fileId);
      } catch {
        // Ignore cleanup failure when propagating ledger error.
      }
      throw err;
    }
    sendJson(response, 201, { file: toProjectFileSummary(row) });
  }

  function getProjectFileRaw(request: IncomingMessage, response: ServerResponse, projectId: string, fileId: string, url: URL): void {
    ledger.getProject(projectId);
    const file = ledger.getProjectFile(projectId, fileId);
    if (!file) throw new HttpError(404, '项目文件不存在');
    const dataDir = requireDataDir();
    const etag = `"${file.sha256}"`;
    const ifNoneMatch = request.headers['if-none-match'];
    const matchesEtag = typeof ifNoneMatch === 'string' && ifNoneMatch.split(',').some((tag) => tag.trim() === etag || tag.trim() === `W/${etag}`);
    if (matchesEtag) {
      if (fileBytesMissing(dataDir, file)) throw new HttpError(404, '项目文件内容缺失');
      response.writeHead(304, {
        'Content-Security-Policy': RAW_FILE_POLICY,
        'Cache-Control': 'private, no-cache',
        ETag: etag,
      });
      response.end();
      return;
    }
    const bytes = readProjectFileBytes(dataDir, projectId, file.id);
    if (bytes === null) throw new HttpError(404, '项目文件内容缺失');
    const forceDownload = url.searchParams.get('download') === '1';
    const headers: Record<string, string> = {
      'Content-Type': file.mime,
      'X-Content-Type-Options': 'nosniff',
      'Content-Security-Policy': RAW_FILE_POLICY,
      'Cache-Control': 'private, no-cache',
      ETag: etag,
    };
    if (forceDownload || !SAFE_INLINE_MIMES.has(file.mime)) {
      headers['Content-Disposition'] = attachmentDisposition(file.name);
    }
    response.writeHead(200, headers);
    response.end(bytes);
  }

  function getProjectFilePreview(response: ServerResponse, projectId: string, fileId: string, url: URL): void {
    ledger.getProject(projectId);
    const file = ledger.getProjectFile(projectId, fileId);
    if (!file) throw new HttpError(404, '项目文件不存在');
    if (!isPreviewableArtifactMime(file.mime)) throw new HttpError(400, '该文件类型不支持沙箱预览');
    const bytes = readProjectFileBytes(requireDataDir(), projectId, file.id);
    if (bytes === null) throw new HttpError(404, '项目文件内容缺失');
    const themeParam = url.searchParams.get('theme');
    const themeHint = themeParam === 'light' || themeParam === 'dark' ? themeParam : undefined;
    const html = buildSandboxedPreviewHtml(bytes.toString('utf8'), file.mime, file.name, themeHint);
    response.writeHead(200, {
      'Content-Type': 'text/html; charset=utf-8',
      'X-Content-Type-Options': 'nosniff',
      'Cache-Control': 'no-store',
      'Content-Security-Policy': ARTIFACT_PREVIEW_POLICY,
    });
    response.end(html);
  }

  function pinProjectFile(response: ServerResponse, projectId: string, fileId: string): void {
    requireSteady('固定为项目文件');
    const file = ledger.pinProjectFile(projectId, fileId);
    if (!file) throw new HttpError(404, '项目文件不存在');
    sendJson(response, 200, { file: fileSummaryWithAvailability(file, requireDataDir()) });
  }

  function deleteProjectFile(response: ServerResponse, projectId: string, fileId: string, onlyEphemeral: boolean): void {
    requireSteady('删除项目文件');
    ledger.getProject(projectId);
    const dataDir = requireDataDir();
    const existing = ledger.getProjectFile(projectId, fileId);
    if (!existing) throw new HttpError(404, '项目文件不存在');
    if (onlyEphemeral && !isEphemeralProjectFile(existing)) throw new HttpError(409, '文件已固定，已保留');
    const staged = stageRemoveProjectFileBytes(dataDir, projectId, existing.id);
    let removed: ReturnType<typeof ledger.deleteProjectFile>;
    try {
      removed = ledger.deleteProjectFile(projectId, existing.id);
    } catch (err) {
      staged.rollback();
      throw err;
    }
    if (!removed) {
      staged.rollback();
      throw new HttpError(404, '项目文件不存在');
    }
    staged.commit();
    sendJson(response, 200, { deleted: true });
  }

  // Written on a project's page, it goes to that project's current segment; with no project it
  // waits for the owner to give it one, like any message that names none (project-sessions §2).
  async function postMessage(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const externalId = request.headers[MESSAGE_REQUEST_HEADER];
    if (externalId !== undefined && (typeof externalId !== 'string' || !/^[0-9a-f]{32}$/.test(externalId))) {
      throw new HttpError(400, '发送请求编号格式有误');
    }
    const body = await readJson(request);
    const rawText = body.text;
    if (rawText !== undefined && typeof rawText !== 'string') throw new HttpError(400, '消息内容应为文字');
    const text = rawText ?? '';
    const projectId = body.project_id;
    if (projectId !== undefined && (typeof projectId !== 'string' || projectId === '')) {
      throw new HttpError(400, 'project_id 要是一个项目编号');
    }
    let leadId: string | null = null;
    if (body.lead_id !== undefined && body.lead_id !== null && body.lead_id !== '') {
      if (typeof body.lead_id !== 'string') throw new HttpError(400, 'lead_id 要是一个分管负责人编号');
      if (projectId === undefined) throw new HttpError(400, '指定分管负责人时必须同时指定 project_id');
      const lead = requireProjectLead(projectId, body.lead_id);
      if (lead.state === 'retired') throw new InputError(`分管负责人「${lead.name}」已退役，无法发送新消息`);
      leadId = lead.id;
    }
    const taskIntent = consoleTaskIntent(body.task_intent);
    if (projectId === undefined && Object.keys(taskIntent).length > 0) throw new InputError("任务创建意图须指定项目");
    const rawAttachmentIds = body.attachment_ids;
    let attachmentIds: string[] = [];
    if (rawAttachmentIds !== undefined) {
      if (!Array.isArray(rawAttachmentIds) || rawAttachmentIds.some((each) => typeof each !== 'string' || each.trim() === '')) {
        throw new HttpError(400, 'attachment_ids 应为非空字符串数组');
      }
      attachmentIds = [...new Set(rawAttachmentIds as string[])];
      if (attachmentIds.length > MAX_MESSAGE_ATTACHMENTS) {
        throw new HttpError(400, `单条消息最多附带 ${MAX_MESSAGE_ATTACHMENTS} 个附件`);
      }
    }
    const requested = composerRequestReferences(body.references);
    if (requested === null) {
      throw new HttpError(400, 'references 应为形状正确的引用数组（/ 技能与 @ 上下文引用，条数不超过上限）');
    }
    let resolvedReferences: ComposerReference[] = [];
    if (requested.length > 0) {
      if (projectId === undefined) throw new HttpError(400, '带引用的消息必须指定项目：project_id');
      // The labels, revisions and slugs are the catalogue's: the client names an object, the
      // server says what it is. A reference of another project is refused here.
      resolvedReferences = await composerRefs.resolve(projectId, requested);
    }
    if (text.trim() === '' && attachmentIds.length === 0 && resolvedReferences.length === 0) throw new HttpError(400, '消息不能为空');
    if (attachmentIds.length > 0) {
      if (projectId === undefined) throw new HttpError(400, '带附件的消息必须指定项目：project_id');
      ledger.getProject(projectId);
      const found = ledger.listProjectFilesByIds(projectId, attachmentIds);
      if (found.length !== attachmentIds.length) {
        throw new HttpError(400, '存在无效或不属于当前项目的附件');
      }
    }
    const received = ledger.transaction(() => {
      if (projectId !== undefined && leadId !== null) {
        const lead = requireProjectLead(projectId, leadId);
        if (lead.state === 'dormant') {
          ledger.activateLead(leadId, { actor: CONSOLE_ACTOR });
        }
      }
      const result = ledger.receiveMessage({
        channel: 'console',
        externalId: externalId ?? ulid(),
        actor: CONSOLE_ACTOR,
        text,
        ...(projectId === undefined ? {} : { projectId }),
        ...(leadId === null ? {} : { leadId }),
        ...(attachmentIds.length > 0 ? { attachmentIds } : {}),
        ...(resolvedReferences.length > 0 ? { references: resolvedReferences } : {}),
        ...(Object.keys(taskIntent).length > 0 ? { taskIntent } : {}),
      });
      if (!result.fresh) return result;
      ledger.setMessageTaskIntent(result.id, taskIntent);
      if (projectId !== undefined && attachmentIds.length > 0) {
        ledger.linkProjectFilesToMessage(projectId, attachmentIds, result.id);
      }
      return result;
    });
    if (!received.fresh) {
      sendJson(response, 200, { ...received, duplicate: true });
      return;
    }
    stream.publish('message', hydrateMessages([ledger.getMessage(received.id)])[0]);
    session.kick();
    sendJson(response, 201, received);
  }

  function pushTaskChanges(): void {
    if (stream.size) streamState.tick(performance.now());
    else streamState.reset();
  }

  // A start that was never confirmed can still arrive, whatever the Run is called now.
  function launchingRuns() {
    const licensed = ledger.listActiveRunsMeta().filter((run) => run.state === 'launching' || unknownFrom(run) === 'launching');
    return licensed.map((run) => ({
      id: run.id,
      task_id: run.task_id,
      task_title: ledger.getTask(run.task_id).title,
      host: run.host,
      created_at: run.created_at,
      unconfirmed: run.state === 'unknown',
    }));
  }

  // §2: what the owner goes through after a restore. Run states are the inventory's result.
  function restoreView() {
    const mark = ledger.getRestore();
    if (!mark) return null;
    return {
      from: mark.from,
      backup_at: mark.backup_at,
      restored_at: mark.restored_at,
      held_tasks: ledger.restoreHeldTasks().map(({ id, title }) => ({ id, title })),
      unverified_messages: mark.message_ids.map((id) => {
        const { text, at } = ledger.getMessage(id);
        return { id, text, at, changes: ledger.listChanges({ messageId: id }).map((change) => ({ action: change.action, at: change.at })) };
      }),
      runs: mark.run_ids.map((id) => {
        const { task_id, host, state, exit_kind } = ledger.getRun(id);
        return { id, task_id, task_title: ledger.getTask(task_id).title, host, state, exit_kind };
      }),
      // The name captured when each missing login ran; a later namesake is a different login.
      missing_logins: [...new Set(ledger.listActiveRunsMeta().filter(loginMissing).map((run) => run.login_name))],
      missing_credentials: options.accounts.list().filter(({ credential }) => credential === 'missing').map(({ id, name }) => ({ id, name })),
      orphan_runs: options.orphans?.() ?? [],
    };
  }

  // The page has to be told about a retired connection, and the connection is what
  // the rest of this would read from.
  function stateOf() {
    const dispatch = ledger.dispatchConditions();
    const reachable = dispatch.paused !== null;
    return {
      version: options.releases.version,
      locale: normalizeLocale(options.settings.get('ui.locale')),
      dispatch,
      router: session.status(),
      active_runs: reachable ? ledger.countActiveRuns() : null,
      // §5: already past the check, so these may still start after the pause.
      launching_runs: dispatch.paused ? launchingRuns() : [],
      channels: options.channels?.() ?? { wecom: null },
      gateway: options.gateway?.() ?? { state: 'off', since: null, error: null },
      outbox: reachable ? ledger.outbox.counts() : null,
      restore: reachable ? restoreView() : null,
      backup: options.backup.status(),
    };
  }

  function routerTurn({ response, url, params: [messageId] }: Asked): void {
    const message = ledger.getMessage(messageId!);
    if (message.direction !== 'in' || message.project_id === null) throw new HttpError(404, '没有这条项目消息的回合');
    const after = url.searchParams.get('after');
    if (after !== null && !/^[0-9A-Z]{26}$/.test(after)) throw new InputError('无效的调用游标');
    sendJson(response, 200, ledger.routerTurnTrace(message.project_id, message.id, after));
  }

  function changesOf(messageId: string): unknown {
    ledger.getMessage(messageId);
    const changes = ledger.listChanges({ messageId });
    const ids = changes.flatMap(({ action, task_id }) => (action === 'task.create' && task_id ? [task_id] : []));
    const steps = ledger.routerCallSummaries([messageId]).get(messageId);
    return {
      changes,
      tasks: ids.length ? ledger.listTaskSummaries({ ids }).map((task) => present(task)) : [],
      ...(steps === undefined ? {} : { steps }),
    };
  }

  function formatApprovalCard(card: ReturnType<Ledger['listApprovalCards']>[number]) {
    let action: unknown = null;
    if (card.action_json) {
      try { action = JSON.parse(card.action_json); } catch { action = null; }
    }
    return {
      id: card.id,
      created_at: card.created_at,
      task_id: card.task_id,
      task_title: card.task_title,
      // A project's conversation & Decision Board read project_id and project_name directly.
      project_id: card.project_id,
      project_name: card.project_name ?? null,
      lead_id: card.lead_id ?? null,
      lead_name: card.lead_name ?? null,
      action,
      review_task_id: card.review_task_id ?? null,
      state: card.state,
      mode: card.mode ?? 'blocking',
      default_answers: card.default_answers_json === null ? null : JSON.parse(card.default_answers_json),
      auto_proceed_at: card.auto_proceed_at ?? null,
      auto_proceeded_at: card.auto_proceeded_at ?? null,
      questions: JSON.parse(card.questions_json),
      answers: card.answers_json === null ? null : JSON.parse(card.answers_json),
      answered_by: card.answered_by ?? null,
      answered_via: card.answered_via ?? null,
      decided_at: card.decided_at,
      prior_answers: card.prior_answers_json === null ? null : JSON.parse(card.prior_answers_json),
      prior_answered_by: card.prior_answered_by ?? null,
      prior_answered_via: card.prior_answered_via ?? null,
      reviewed_at: card.reviewed_at ?? null,
      reviewed_by: card.reviewed_by ?? null,
      next_step: card.next_step ?? null,
    };
  }

  function approvalCards(
    state: string | null,
    opts: { projectId?: string | null; leadId?: string | null; limit?: number; newestFirst?: boolean } = {},
  ) {
    return ledger.listApprovalCards({
      ...(state ? { state } : {}),
      ...(opts.projectId ? { projectId: opts.projectId } : {}),
      ...(opts.leadId !== undefined ? { leadId: opts.leadId } : {}),
      ...(opts.limit !== undefined ? { limit: opts.limit } : {}),
      ...(opts.newestFirst !== undefined ? { newestFirst: opts.newestFirst } : {}),
    }).map(formatApprovalCard);
  }

  function archivedProjectIds(): Set<string> {
    return new Set(ledger.listProjects().filter(({ archived_at }) => archived_at !== null).map(({ id }) => id));
  }

  function summary({ last_seen_at: since }: ConsoleSession): unknown {
    const archived = archivedProjectIds();
    const visible = (projectId: string | null | undefined): boolean => projectId == null || !archived.has(projectId);
    const all = ledger.listTasks().filter(({ project_id }) => visible(project_id));
    const attentionCtx = buildAttentionContext(all);
    const approvals = ledger.listApprovalCards().filter((card) => visible(card.project_id));
    const summarize = workSummaries(all, approvals, { isDelegatedReady: attentionCtx.isDelegatedReadyById });
    const works = ledger.listTaskSummaries({ top: true })
      .filter(({ project_id }) => visible(project_id))
      .map((work) => ({ ...work, summary: summarize(work.id) }));
    const openProjectDecisions = approvals.filter((card) => card.state === 'open' && card.task_id === null).length;
    return {
      since,
      delivered: works.filter(({ state, summary: s, updated_at }) => {
        const latestAt = s.ended_at && s.ended_at > updated_at ? s.ended_at : updated_at;
        return (s.dot === 'ready' || (s.dot === 'done' && state !== 'abandoned' && (s.counts.done ?? 0) > 0)) && latestAt > since;
      }).length,
      running: works.filter(({ summary: s }) => s.dot === 'running' || s.dot === 'needs_verification' || s.dot === 'waiting_timer').length,
      waiting: works.filter(({ summary: s }) => s.dot === 'waiting_person').length + openProjectDecisions,
    };
  }

  function kickAfterDecision(): void {
    setImmediate(async () => {
      if (closing) return;
      try {
        await session.kick();
      } catch (error) {
        log(`唤醒负责人失败：${String(error)}`);
      }
    });
  }

  async function answer(request: IncomingMessage, response: ServerResponse, approvalId: string): Promise<void> {
    const { answers } = await readJson(request);
    if (!Array.isArray(answers)) throw new HttpError(400, '缺少 answers');
    const result = ledger.answerApproval(approvalId, answers, CONSOLE_ACTOR, 'console');
    if (result.status === 'closed') throw new HttpError(409, '问题已关闭');
    sendJson(response, 200, result);
    kickAfterDecision();
  }

  async function overrideApproval(request: IncomingMessage, response: ServerResponse, approvalId: string): Promise<void> {
    const { answers } = await readJson(request);
    if (!Array.isArray(answers)) throw new HttpError(400, '缺少 answers');
    const updated = ledger.overrideApproval(approvalId, answers, CONSOLE_ACTOR, 'console');
    sendJson(response, 200, { status: 'overridden', approval: formatApprovalCard(updated) });
    kickAfterDecision();
  }

  function reviewApproval(response: ServerResponse, approvalId: string): void {
    const updated = ledger.reviewApproval(approvalId, CONSOLE_ACTOR, 'console');
    sendJson(response, 200, { status: 'reviewed', approval: formatApprovalCard(updated) });
  }

  async function updateTaskThread(request: IncomingMessage, response: ServerResponse, taskId: string): Promise<void> {
    const body = await readJson(request);
    const patch: { pinned?: boolean; archived?: boolean } = {};
    if (body.pinned !== undefined) {
      if (typeof body.pinned !== 'boolean') throw new HttpError(400, 'pinned 应为布尔值');
      patch.pinned = body.pinned;
    }
    if (body.archived !== undefined) {
      if (typeof body.archived !== 'boolean') throw new HttpError(400, 'archived 应为布尔值');
      patch.archived = body.archived;
    }
    if (patch.pinned === undefined && patch.archived === undefined) {
      throw new HttpError(400, '至少提供 pinned 或 archived');
    }
    const updated = ledger.setTaskThreadState(taskId, patch, { actor: CONSOLE_ACTOR });
    sendJson(response, 200, { task: present(updated) });
  }

  function closeApproval(response: ServerResponse, approvalId: string): void {
    ledger.closeApproval(approvalId, { actor: CONSOLE_ACTOR });
    sendJson(response, 200, { status: 'closed' });
  }

  // The four narrow columns are the storage behind the usage report and a task card's executor,
  // not a second report of the round: they are left out of this answer so that the ledger learning
  // to file a run without reading its snapshot (schema v65) changes no response body.
  function runView({ snapshot_json, role_id, role_name, tier, executor, ...run }: ReturnType<Ledger['getRun']>) {
    const executorId = executorOf(snapshot_json) ?? null;
    return {
      ...run,
      executor: executorId,
      resume_command: run.state === 'ended' ? manualResumeCommand(executorId, run.session_ref) : null,
      placed_by: options.ledger.placementOf(run.id) ?? null,
      receipt: run.receipt_json === null ? null : JSON.parse(run.receipt_json),
      report_files: reportFilesOf(run, ledger.runReport(run.id)),
      error: runErrorView(run, (id) => options.logins.get(id)?.name),
    };
  }

  function runMetaView(run: RunMetaRow, batch: PresentBatch, reports: ReturnType<Ledger['reportsOfRuns']>) {
    const runLogin = run.login_id ? batch.loginsById?.get(run.login_id) : undefined;
    return {
      ...run,
      executor: runLogin?.executor ?? batch.runExecutors?.get(run.id) ?? null,
      placed_by: batch.placements?.get(run.id) ?? null,
      receipt: run.receipt_json === null ? null : JSON.parse(run.receipt_json),
      report_files: reportFilesOf(run, reports.get(run.id)),
      error: runErrorView(run, id => batch.loginsById?.has(id) ? batch.loginsById.get(id)?.name : options.logins.get(id)?.name),
    };
  }

  // Review on a Task's page (roles-and-tiers.md): for a review, what it is bound to
  // and what it concluded; for any Task, the reviews of it, why it cannot be accepted yet,
  // and the times a rejection moved it up a tier. All as the ledger holds it.
  function reviewView(task: ReturnType<Ledger['getTask']>) {
    const verdictOf = (row: ReturnType<Ledger['getTask']>): VerdictRecord | null => (row.verdict_json === null ? null : JSON.parse(row.verdict_json));
    const binding = parseReviewOf(task.review_of_json);
    const reviewed = binding === null ? null : ledger.getTask(binding.task_id);
    return {
      of: binding === null ? null : { ...binding, reviewed_title: reviewed!.title, reviewed_state: reviewed!.state },
      verdict: verdictOf(task),
      reviews: ledger.reviewsOf(task.id).map((review) => ({ id: review.id, title: review.title, state: review.state, reason: review.reason, verdict: verdictOf(review) })),
      // What the round that made the current product ran as asks, not what the Task is now.
      needs_review: ledger.currentProduct(task.id).needsReview,
      blocked: task.state === 'ready' ? ledger.reviewGate(task.id) : null,
      gate: task.state === 'ready' ? ledger.reviewGateInfo(task.id) : null,
      escalations: ledger.listChanges({ taskId: task.id }).filter(({ action }) => action === 'task.escalate')
        .map(({ at, detail_json }) => ({ at, ...(JSON.parse(detail_json ?? '{}') as { review_task_id: string; from: string; to: string }) })),
    };
  }

  function taskDeliverables(task: TaskRow, runs: readonly RunRow[]): ProjectFileSummary[] {
    if (!task.project_id) return [];
    return ledger
      .listProjectFiles(task.project_id)
      .filter(workerDeliverableMatcher([task.id], runs.map(run => run.id)))
      .map(toProjectFileSummary);
  }

  function dispatchInfoOf(task: TaskRow, runs: readonly RunRow[]): {
    latest_login: string | null;
    latest_machine: string | null;
    failover_note: string | null;
  } {
    const latestRun = runs.at(-1);
    const loginDisplay = (run: RunRow | undefined): string | null => {
      if (!run) return null;
      if (run.login_name) return run.login_name;
      if (run.login_id) return options.logins.get(run.login_id)?.name ?? run.login_id;
      return null;
    };
    const isQuotaRun = (run: RunRow): boolean => {
      if (run.exit_kind === 'quota') return true;
      if (run.error_json) {
        try {
          const parsed = JSON.parse(run.error_json) as { quota?: unknown; reason?: unknown };
          if (parsed?.quota) return true;
          if (typeof parsed?.reason === 'string' && /quota|rate.?limit|额度|限流|429/i.test(parsed.reason)) return true;
        } catch {
          // ignore malformed json
        }
      }
      return false;
    };
    const loginKey = (run: RunRow): string | null => run.login_id ?? run.login_name ?? null;

    const latest_login = loginDisplay(latestRun);
    const latest_machine = latestRun?.machine_id ?? (latestRun?.host ? latestRun.host : null);
    let failover_note: string | null = null;

    if (latestRun) {
      if (isQuotaRun(latestRun) && task.state !== 'done' && task.state !== 'abandoned') {
        const oldName = loginDisplay(latestRun) ?? '当前账号';
        failover_note = `上一轮因账号 ${oldName} 触达额度上限，正在等待额度恢复或切换可用账号`;
      } else if (runs.length >= 2) {
        const prevQuotaRun = runs.slice(0, -1).findLast(isQuotaRun);
        if (prevQuotaRun) {
          const oldKey = loginKey(prevQuotaRun);
          const newKey = loginKey(latestRun);
          if (oldKey !== null && newKey !== null && oldKey !== newKey) {
            const oldName = loginDisplay(prevQuotaRun) ?? oldKey;
            const newName = loginDisplay(latestRun) ?? newKey;
            failover_note = `上一轮因账号 ${oldName} 触达额度上限，已自动切换至 ${newName} 继续执行`;
          }
        }
      }
    }
    return { latest_login, latest_machine, failover_note };
  }

  function taskPage(taskId: string): unknown {
    const task = ledger.getTask(taskId);
    const runs = ledger.listRuns(taskId);
    // One reading of the ledger serves the Task, its root work and every direct child: the
    // summaries and the child list used to re-read every Task once per row.
    const all = ledger.listTasks();
    const byId = new Map(all.map((row) => [row.id, row]));
    let work = task;
    while (work.parent_id !== null) work = byId.get(work.parent_id) ?? ledger.getTask(work.parent_id);
    const leadNames = ledger.leadNamesById();
    const attentionCtx = buildAttentionContext(all);
    const { handoffs } = attentionCtx;
    const summarize = workSummaries(all, ledger.listApprovalCards(), { isDelegatedReady: attentionCtx.isDelegatedReadyById });
    const routerStatus = session.status() as {
      turn?: string | null;
      resting_until?: string | null;
      projects?: { project_id: string; lead_id?: string | null; turn?: string | null; resting_until?: string | null }[];
    };
    const scopeLeadId = task.lead_id ?? null;
    const projectRouter = task.project_id === null
      ? undefined
      : routerStatus.projects?.find((each) => each.project_id === task.project_id && (each.lead_id ?? null) === scopeLeadId);
    const leadAccount = scopeLeadId ? (ledger.findLead(scopeLeadId)?.router_account ?? null) : null;
    const projectAccount = task.project_id === null ? null : (leadAccount ?? ledger.getProject(task.project_id).router_account);
    const fallbackRestingMs = projectAccount ? restingUntil(ledger.loginState(projectAccount), Date.now()) : undefined;
    const resting_until = projectRouter?.resting_until
      ?? routerStatus.resting_until
      ?? (fallbackRestingMs !== undefined ? new Date(fallbackRestingMs).toISOString() : null);
    const activeRev = task.state === 'ready' ? ledger.activeReview(task.id) : null;
    const taskSum = summarize(task.id);
    const workSum = summarize(work.id);
    const childrenRows = all.filter(({ parent_id }) => parent_id === taskId);
    const family = [task, work, ...childrenRows];
    const childLatestMeta = ledger.latestRunsMeta(family.map(row => row.id));
    const childBatch = batchPresentContext(family, childLatestMeta);
    const reports = ledger.reportsOfRuns(childrenRows.flatMap(child => childLatestMeta.get(child.id) ?? []));
    return {
      task: { ...present({ ...task, summary: taskSum }, { leadNames, handoffs, attentionCtx, batch: childBatch }), summary: taskSum },
      review: reviewView(task),
      landable: landableOf(ledger, task),
      dispatch_info: dispatchInfoOf(task, runs),
      automation: {
        router_busy: Boolean(projectRouter?.turn ?? (task.project_id === null ? routerStatus.turn : null)),
        resting_until,
        active_review_id: activeRev?.id ?? null,
        active_review_state: activeRev?.state ?? null,
      },
      summary: taskSum,
      work: { ...present({ ...work, summary: workSum }, { leadNames, handoffs, attentionCtx, batch: childBatch }), summary: workSum },
      children: childrenRows.map((child) => {
        const childSum = summarize(child.id);
        const latestMeta = childLatestMeta.get(child.id);
        return {
          ...present({ ...child, summary: childSum }, { leadNames, handoffs, attentionCtx, batch: childBatch }),
          summary: childSum,
          latest_run: latestMeta ? runMetaView(latestMeta, childBatch, reports) : null,
        };
      }),
      runs: runs.map(runView),
      inputs: ledger.listInputs(taskId),
      releases: releaseView(task, runs),
      deliverables: taskDeliverables(task, runs),
      approvals: ledger.listApprovals(taskId).map((approval) => ({
        ...approval,
        default_answers: approval.default_answers_json === null ? null : JSON.parse(approval.default_answers_json),
        questions: JSON.parse(approval.questions_json),
        answers: approval.answers_json === null ? null : JSON.parse(approval.answers_json),
        prior_answers: approval.prior_answers_json === null ? null : JSON.parse(approval.prior_answers_json),
        action: approval.action_json ? JSON.parse(approval.action_json) : null,
        reviewed_at: approval.reviewed_at ?? null,
        reviewed_by: approval.reviewed_by ?? null,
        next_step: approval.next_step ?? null,
      })),
    };
  }

  function overview(): unknown {
    const archived = archivedProjectIds();
    const visible = (projectId: string | null | undefined): boolean => projectId == null || !archived.has(projectId);
    const { all, works: listed, attentionCtx } = listWorks();
    const activeListed = listed.filter(({ project_id }) => visible(project_id));
    const tasks = new Map(all.map((task) => [task.id, task]));
    const poolVersions = poolVersionCounts(options.machines.list().filter(m => m.poolId !== undefined).map(memberVersion));
    const sevenDaysAgo = Date.now() - 7 * 24 * 60 * 60 * 1000;
    const today = new Date();
    const localDayKey = (d: Date): string =>
      `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
    const dailyKeys: string[] = [];
    const dailyCounts = new Map<string, number>();
    for (let offset = 6; offset >= 0; offset -= 1) {
      const key = localDayKey(new Date(today.getFullYear(), today.getMonth(), today.getDate() - offset));
      dailyKeys.push(key);
      dailyCounts.set(key, 0);
    }
    const allEnded = activeListed.filter(ended);
    const endedTotal = allEnded.length;
    let ended7d = 0;
    for (const work of allEnded) {
      const row = tasks.get(work.id);
      const at = work.summary.ended_at ?? row?.closed_at ?? row?.created_at ?? null;
      const ms = at ? Date.parse(at) : Number.NaN;
      if (Number.isNaN(ms)) continue;
      if (ms >= sevenDaysAgo) ended7d += 1;
      const key = localDayKey(new Date(ms));
      if (dailyCounts.has(key)) dailyCounts.set(key, (dailyCounts.get(key) ?? 0) + 1);
    }
    const dailyEnded7d = dailyKeys.map((day) => ({ day, count: dailyCounts.get(day) ?? 0 }));
    const leadNames = ledger.leadNamesById();
    const { handoffs } = attentionCtx;
    const shownWorks = currentWorks(activeListed);
    const shownWorkIds = shownWorks.map((work) => work.id);
    const latestWorkRuns = ledger.latestRunsMeta(shownWorkIds);
    const workBatch = batchPresentContext(shownWorks.map(work => tasks.get(work.id)!), latestWorkRuns);
    const reports = ledger.reportsOfRuns([...latestWorkRuns.values()]);
    const works = shownWorks.map((work) => {
      const latestMeta = latestWorkRuns.get(work.id);
      return {
        ...tasks.get(work.id)!,
        ...present(work, { leadNames, handoffs, attentionCtx, batch: workBatch }),
        latest_run: latestMeta ? runMetaView(latestMeta, workBatch, reports) : null,
      };
    });
    const moving = works.filter(({ summary }) => [...MOVING].some((state) => summary.counts[state]) || Boolean(summary.counts.in_review) || Boolean(summary.counts.router_ready));
    const scheduled = works.filter(({ summary }) => summary.dot === 'waiting_timer');
    const reviewTaskIds = new Set(all.filter((t) => t.review_of_json !== null).map((t) => t.id));
    const openCards = ledger.listApprovalCards({ state: 'open' }).filter((card) => visible(card.project_id));
    const openCardTaskIds = new Set(openCards.map((card) => card.task_id).filter((id): id is string => id !== null));
    const openProjectCardCount = openCards.filter((card) => card.task_id === null).length;
    const approvals = approvalCards('open').filter((card) => visible(card.project_id));
    const waiting = ledger.listTasks({ states: ['waiting_person'] }).filter((task) => visible(task.project_id));
    const parkedWaiting = waiting.filter((task) => !openCardTaskIds.has(task.id));
    const waitingCount = openCardTaskIds.size + openProjectCardCount + parkedWaiting.length;
    const answeredVisible = approvalCards('answered', { newestFirst: true }).filter((card) => visible(card.project_id));
    const recentDecisions = answeredVisible.slice(0, 8);
    const aiDecisions7d = answeredVisible.filter((card) => {
      const ms = card.decided_at ? Date.parse(card.decided_at) : Number.NaN;
      if (Number.isNaN(ms) || ms < sevenDaysAgo) return false;
      return card.answered_by === 'router' || card.answered_by === 'auto';
    }).length;
    const aiUnreviewed = answeredVisible.filter(isUnreviewedAiDecision).length;
    const pendingJoins = options.nodes.pendingJoins().length;
    const outboxFailures = ledger.outbox.listGivenUp().map((row) => {
      try {
        const payload = JSON.parse(row.payload_json) as { task_id?: unknown; project_id?: unknown };
        const taskId = typeof payload?.task_id === 'string' ? payload.task_id : null;
        const task = taskId ? tasks.get(taskId) : undefined;
        return { ...row, task_title: task?.title ?? null,
          project_id: task?.project_id ?? (typeof payload.project_id === 'string' ? payload.project_id : null) };
      } catch {
        return row;
      }
    });
    const state = stateOf();
    const heldWorks = works.filter((work) => {
      // Avoid double-surfacing standalone review tasks whose target work already surfaces `review_held`.
      if (reviewTaskIds.has(work.id)) {
        const raw = tasks.get(work.id);
        const reviewedId = raw?.review_of_json ? (JSON.parse(raw.review_of_json) as { task_id?: string }).task_id : null;
        if (reviewedId && works.some((w) => w.id === reviewedId && (w.summary.counts.review_held ?? 0) > 0)) return false;
      }
      return work.summary.dot === 'held' || (work.summary.counts.held ?? 0) > 0 || (work.summary.counts.review_held ?? 0) > 0;
    });
    return {
      counts: {
        waiting: waitingCount,
        moving: moving.length,
        scheduled: scheduled.length,
        ready: works.filter(({ summary }) => summary.dot === 'ready').length,
        ended_7d: ended7d,
        ended_total: endedTotal,
        pending_joins: pendingJoins,
        pool_outdated_nodes: poolVersions.outdated_nodes,
        pool_unreported_nodes: poolVersions.unreported_nodes,
        ai_decisions_7d: aiDecisions7d,
        ai_unreviewed: aiUnreviewed,
      },
      // §5: the one case about machines the rules cannot handle. A login short of
      // machines for less than the grace period is only a queue that waits.
      no_machine: waitingLogins().filter(({ overdue }) => overdue),
      // §5: a project with no usable login can run nothing, and no machine can change that.
      // The ledger's own pool derivation says which, and why (service/ledger.ts).
      no_login: ledger.projectsWithoutLogins(),
      launching: state.launching_runs,
      outbox: { ...ledger.outbox.counts(), failures: outboxFailures },
      approvals,
      recent_decisions: recentDecisions,
      parked_waiting: parkedWaiting.map((task) => present(task, { leadNames, handoffs, attentionCtx })),
      moving,
      scheduled,
      // Stopped work moves only on the owner's or the router's word, so it is listed
      // with what needs the owner, not with what has ended.
      held: heldWorks.map((work) => ({
        ...work,
        stopped_at: ledger.listChanges({ taskId: work.id }).findLast(({ action }) => action === 'task.hold')?.at
          ?? work.latest_run?.ended_at ?? null,
      })).sort((a, b) => (b.stopped_at ?? '').localeCompare(a.stopped_at ?? '')),
      recent: works.filter(ended).sort(byEnding).map((work) => ({
        ...work,
        finished_at: work.summary.ended_at ?? work.latest_run?.ended_at ?? null,
      })),
      daily_ended_7d: dailyEnded7d,
      state,
      restore: state.restore,
      backup: state.backup,
    };
  }

  // Serialize review requests for one product, including the artifact registration.
  const reviewRequests = new Map<string, Promise<string>>();
  async function requestReview(taskId: string): Promise<string> {
    const existing = reviewRequests.get(taskId);
    if (existing) return existing;
    const request = (async () => {
      const task = ledger.getTask(taskId);
      if (task.state !== 'ready' || task.project_id === null) throw new InputError('任务不在待验收状态');
      if (task.review_of_json || task.landing_json) throw new InputError('系统任务不能再发起复核');
      const active = () => activeReview(taskId);
      const prior = active();
      if (prior) return prior.id;

      const registered = await options.accept.register(taskId);
      return ledger.transaction(() => {
        if (ledger.getTask(taskId).state !== 'ready') throw new InputError('任务不在待验收状态');
        const current = active();
        if (current) return current.id;

        const review = ledger.createTask({ projectId: task.project_id, leadId: task.lead_id ?? null, title: `审阅：${task.title}`, goal: '独立审阅当前产物', acceptance: '交付审阅结论', reviewOf: { taskId, ...registered } }, { actor: CONSOLE_ACTOR });
        ledger.queueTask(review.id, { actor: CONSOLE_ACTOR });
        return review.id;
      });
    })();
    reviewRequests.set(taskId, request);
    try { return await request; } finally { reviewRequests.delete(taskId); }
  }

  async function taskAction(request: IncomingMessage, response: ServerResponse, taskId: string, action: string): Promise<void> {
    ledger.getTask(taskId);
    const ctx = { actor: CONSOLE_ACTOR };
    if (action === 'review') {
      sendJson(response, 200, { task_id: await requestReview(taskId) });
      return;
    }
    if (action === 'integrate') {
      const { expected } = await readJsonOrNone(request);
      if (expected !== undefined && (expected === null || typeof expected !== 'object' || !('pr' in expected) || typeof expected.pr !== 'string' || !('commit' in expected) || typeof expected.commit !== 'string')) {
        throw new InputError('请确认要合入的 PR 与提交');
      }
      const result = createLandingTask(ledger, taskId, ctx, expected === undefined ? undefined : {
        expected: { pr: expected.pr as string, commit: expected.commit as string },
      });
      sendJson(response, result.made ? 201 : 200, {
        made: result.made,
        task_id: result.child.id,
        pr: result.pr,
        commit: result.commit,
      });
      return;
    }
    if (action === 'hold') {
      const body = await readJsonOrNone(request);
      if (body.reason !== undefined && typeof body.reason !== 'string') throw new InputError('暂停理由要是字符串');
      const reason = typeof body.reason === 'string' && body.reason.trim() !== '' ? body.reason.trim() : '主人暂停';
      ledger.holdTask(taskId, reason, ctx);
      sendJson(response, 200, { ok: true });
      return;
    }
    if (action === 'interrupt') {
      const run = ledger.listActiveRuns().find((active) => active.task_id === taskId);
      if (!run) throw new InputError(`任务 ${taskId} 没有未结束的 Run`);
      if (!options.runner) throw new HttpError(503, '执行服务不可用');
      const verdict = await options.runner.interrupt(run, ctx);
      sendJson(response, 200, { run_id: run.id, verdict });
      return;
    }
    const body = action === 'resume' ? {} : await readJson(request);
    // What accepting brought back, when there was anything to bring: the answer says so.
    let artifacts: { stored: string[]; problem: string | null } | null = null;
    switch (action) {
      case 'resume':
        ledger.resumeTask(taskId, ctx);
        break;
      case 'abandon': {
        if (body.reason !== undefined && typeof body.reason !== 'string') throw new InputError('放弃理由要是字符串');
        const reason = body.reason ?? '';
        // The Runner knows what to do about a Run out of contact; without one there
        // is no such Run to ask about.
        if (options.runner) await options.runner.abandon(taskId, reason, ctx);
        else ledger.abandonTask(taskId, reason, ctx);
        break;
      }
      case 'accept': {
        if (body.basis !== undefined && typeof body.basis !== 'string') throw new InputError('验收依据要是字符串');
        const basis = body.basis ?? '';
        // Accepting is when the Run's own files come back to this machine: what it left
        // under artifacts/ is taken over the read channel the events come by, so that
        // the page can offer it as the next release. The ledger decides first — a Task
        // that cannot be accepted touches no machine — and the release record is written
        // only for an acceptance that happened.
        // "不经审阅验收" is the owner's alone (roles-and-tiers.md): the page asks for it in
        // so many words, and the ledger writes it on the timeline.
        if (body.without_review !== undefined && typeof body.without_review !== 'boolean') throw new InputError('without_review 要是 true 或 false');
        artifacts = await options.accept.accept(taskId, basis, ctx, body.without_review === true ? { withoutReview: true } : {});
        break;
      }
      case 'rework': {
        if (typeof body.note !== 'string') throw new InputError('退回说明不能为空');
        // Optional optimistic lock: when supplied, refuse notes written against an older revision.
        if (body.revision !== undefined && !Number.isInteger(body.revision)) throw new InputError('revision 要是整数');
        const id = ledger.reworkTask(taskId, body.note, body.revision as number | undefined, ctx);
        sendJson(response, 201, { id, task: ledger.getTask(taskId) });
        return;
      }
      case 'continue': {
        if (typeof body.note !== 'string' || body.note.trim() === '') throw new InputError('后续指令不能为空');
        if (body.revision !== undefined && !Number.isInteger(body.revision)) throw new InputError('revision 要是整数');
        const res = ledger.continueTask(taskId, body.note, body.revision as number | undefined, ctx);
        sendJson(response, 201, { id: res.id, queued: res.queued, active: res.active, task: ledger.getTask(taskId) });
        return;
      }
      case 'inputs': {
        if (typeof body.text !== 'string') throw new InputError('内容不能为空');
        const id = ledger.addInput(taskId, body.text, ctx);
        session.kick();
        sendJson(response, 201, { id });
        return;
      }
    }
    sendJson(response, 200, { task: ledger.getTask(taskId), ...(artifacts === null ? {} : { artifacts }) });
  }

  // Only show results that the installer tied to an attempt from this task's run.
  function releaseView(task: TaskRow, runs: readonly RunRow[]): unknown {
    const held = ledger.artifactsOf(task.id);
    const mine = releasesOf(options.releases.dataDir, held);
    const newest = held[0];
    const ownsRun = (id: string): boolean => task.project_id !== null && runs.some((run) => run.id === id);
    const result = options.releases.last();
    const requested = options.releases.intent();
    const last = result?.task_release && ownsRun(result.task_release.run_id) ? result : null;
    const answered = last?.task_release?.attempt_id !== undefined
      && last.task_release.attempt_id === requested?.attempt_id
      && last.task_release.run_id === requested.run_id;
    const intent = requested && ownsRun(requested.run_id) && !answered ? requested : null;
    const packages = task.project_id === null ? [] : mine.flatMap((release) =>
      release.packages.map(each => {
        const blocked = ledger.releaseGate(release.run_id, { name: each.file, sha256: each.sha256, bytes: each.bytes });
        return { run_id: release.run_id, at: release.at, ...each, ...(blocked ? { blocked_reason: blocked } : {}) };
      }));
    const fetches = held.filter(run => run.releases_dropped_at === null && (run.registration || run.problem)).map(run => ({
      run_id: run.run_id,
      registered: run.registration === null ? null : {
        at: run.registration.at,
        files: run.registration.files.filter(file => artifactNameIsUsable(file.name)).map(file => file.name),
      },
      failed: run.problem,
    }));
    const upgrading = options.releases.attempting();
    return {
      version: options.releases.version,
      last,
      // An intent no result has answered: still being done, or asked for and never
      // finished. Which of the two it is, is `attempting`.
      intent,
      attempting: intent !== null && upgrading,
      host_busy: intent === null && packages.length > 0 && upgrading,
      // The newest round's artifacts, both halves: the registration in use, and the last
      // taking since it that failed. A failed re-taking keeps the earlier product in use,
      // and is said all the same, with the way to ask again. A round the retention rule
      // cleared has no registration on disk to describe.
      fetch: fetches.find(item => item.run_id === newest?.run_id) ?? null,
      ...(fetches.some(item => item.run_id !== newest?.run_id) ? { earlier_fetches: fetches.filter(item => item.run_id !== newest?.run_id) } : {}),
      // The rounds whose registered copies the retention rule cleared: the page says so, and
      // offers nothing of them (docs/design/phase1-design.md "已结束的工作").
      dropped: mine.flatMap((release) => release.dropped_at === null ? [] : [{ run_id: release.run_id, at: release.dropped_at }]),
      packages,
    };
  }

  // What the page names: the package the owner confirmed, by the name, digest and size it
  // showed. Nothing else is started, and the service is not stopped here — the command
  // that is started stops it, after the turn being handled has finished.
  async function launchRelease({ request, response, url, params, visitor }: Asked & { visitor: Visitor }): Promise<void> {
    if (url.searchParams.get('confirm') !== '1') throw new InputError('上线要先确认：接口要带 ?confirm=1');
    const chosen = await readJsonOrNone(request);
    const { name, sha256, bytes } = chosen;
    if (typeof name !== 'string' || typeof sha256 !== 'string' || !Number.isInteger(bytes)) {
      throw new InputError('要说明上哪一个包：name、sha256、bytes');
    }
    const launched = options.releases.launch(params[0]!, { name, sha256, bytes: bytes as number }, { actor: `console:${visitor.id}` });
    // `started: false` is one release already under way: the answer is its state, not a
    // second one.
    sendJson(response, 202, { ...launched });
  }

  // Fetching again for a Task that was accepted while its machine was out of reach: the
  // problem is kept in the release record, and this is the way out of it.
  async function refetchArtifacts({ request, response, params }: Asked): Promise<void> {
    const { run_id } = await readJsonOrNone(request);
    if (run_id !== undefined && (typeof run_id !== 'string' || !run_id)) throw new InputError('轮次编号无效');
    sendJson(response, 200, await options.accept.refetch(params[0]!, run_id));
  }

  function downloadRunArtifact({ response, params: [runId], url }: Asked): void {
    const name = url.searchParams.get('name');
    if (!runId || !nameIsSafe(runId) || name === null || !artifactSubpathIsUsable(name)) throw new HttpError(400, '产物文件名或轮次编号无效');
    const held = ledger.artifactsOfRun(runId);
    const registration = held?.registration;
    if (held?.releases_dropped_at !== null || !registration || !nameIsSafe(registration.id)) throw new HttpError(404, '找不到这轮已登记的产物');
    const file = registration.files.find((entry) => entry.name === name);
    const path = file && containedArtifactPath(registrationDir(options.releases.dataDir, runId, registration.id), name);
    const body = path && readBoundArtifact(path, file);
    if (!body) throw new HttpError(404, '产物已清理或内容与登记摘要不符');
    response.writeHead(200, {
      'Content-Type': 'application/octet-stream',
      'Content-Disposition': attachmentDisposition(name.split('/').at(-1)!),
      'X-Content-Type-Options': 'nosniff',
      'Cache-Control': 'no-store',
    });
    response.end(body);
  }

  // Pulling visual/document deliverables from the latest ended Run into project files on demand,
  // including before the owner clicks Accept.
  async function syncTaskDeliverables({ response, params }: Asked): Promise<void> {
    const taskId = params[0]!;
    ledger.getTask(taskId);
    if (!options.deliverables) throw new HttpError(503, '产物自动拉取服务不可用');
    sendJson(response, 200, await options.deliverables.ingestTask(taskId));
  }

  async function putDispatchSlots(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const body = await readJson(request);

    if (!isTierId(body.tier)) {
      throw new InputError('请指定有效的档位（light / standard）');
    }
    const isStringArray = (value: unknown): value is string[] =>
      Array.isArray(value) && value.every((item) => typeof item === 'string');
    if (
      (body.p1 !== undefined && !isStringArray(body.p1))
      || (body.p2 !== undefined && !isStringArray(body.p2))
      || (body.off !== undefined && !isStringArray(body.off))
    ) {
      throw new InputError('派发槽位 p1 / p2 / off 必须是字符串数组');
    }
    const normalized = normalizeTierSlots({ p1: body.p1, p2: body.p2, off: body.off });
    if (!normalized) throw new InputError('派发槽位格式不正确');
    const saved = ledger.transaction(() => {
      requireConfigVersion(body.config_version, ledger.dispatchConfigVersion(null));
      return ledger.setTierDispatchSlots(body.tier as TierId, body.reset === true ? null : normalized);
    });
    sendJson(response, 200, {
      dispatch_slots: saved.slots,
      dispatch_config_version: ledger.dispatchConfigVersion(null),
      dispatch_order: Object.fromEntries(TIER_IDS.map((tier) => [tier, options.ledger.loginOrder(tier)])),
    });
  }

  async function changeSetting(
    request: IncomingMessage,
    response: ServerResponse,
    name: string,
    opts: { actor?: string; includeInternal?: boolean } = {},
  ): Promise<void> {
    const ctx = { actor: opts.actor ?? CONSOLE_ACTOR };
    const key = settingKey(name);

    if (request.method === "DELETE") options.settings.reset(key, ctx);
    else {
      const body = await readJson(request);
      requireConfigVersion(body.config_version, ledger.dispatchConfigVersion(null));
      options.settings.set(key, body.value as SettingValue<SettingKey>, ctx);
    }
    sendJson(response, 200, { settings: options.settings.list({ includeInternal: opts.includeInternal }), dispatch_config_version: ledger.dispatchConfigVersion(null) });
  }

  // The queued Tasks a login may be given: those pinned to it and those that name no
  // login and could run as it (respecting project overrides and disabled priority slots).
  function queuedByLogin(): Map<string, number> {
    const counts = new Map<string, number>();
    for (const task of ledger.listTasks({ states: ['queued'] })) {
      for (const login of taskCandidates(ledger, options.logins, task)) {
        counts.set(login.id, (counts.get(login.id) ?? 0) + 1);
      }
    }
    return counts;
  }

  // Every tier goes out as the value the ledger holds, kind and all: a page that cannot
  // tell content from a place on the machine would write one back as the other. A bare
  // string is still taken on the way in as the place it always was.
  const tierView = (login: Pick<Login, 'tiers' | 'tierSources'>) => ({
    tiers: login.tiers,
    tier_sources: login.tierSources,
    tier_origins: Object.fromEntries(TIER_IDS.map((tier) => [tier, resolveTier(tier, login)?.from ?? null])),
  });

  function accountView(
    account: AccountRecord,
    batch?: { activeRunsByLogin?: ReadonlyMap<string, number>; queued?: ReadonlyMap<string, number> },
  ) {
    const now = (options.now ?? Date.now)();
    // When the token this account holds came in, and when it is expected to run out: the
    // derivation the scan and the self-check use is the ledger's (docs/design/native-login.md
    // §2), so the page cannot add the days by a rule of its own. Both are null when nothing
    // recorded the moment or nothing declares a lifetime. Never a guess from the account's age.
    const { credentialAt, expected } = ledger.accountExpiry(account.id);
    const identity = ledger.loginState(account.id).identity;
    return {
      id: account.id,
      name: account.name,
      executor: account.executor,
      account_label: identity.accountLabel ?? null,
      plan_label: identity.planLabel ?? null,
      credential: account.credential ?? 'set',
      signed_in: account.signedIn === true,
      credential_at: credentialAt,
      expected_expiry: expected,
      // Whether this account may be the Router: the settings page lists only these.
      can_route: account.canRoute === true,
      ...tierView(account),
      config_version: ledger.loginConfigVersion(account.id),
      permission_mode: account.permissionMode ?? null,
      timeout_ms: account.timeoutMs ?? null,
      max_runs: account.maxRuns ?? null,
      // The line it is, for an executor whose account is one; its key is not in it.
      provider: account.provider ?? null,
      // What the executor last reported it may use, and when that was read. Nothing here
      // is what the owner set.
      models: options.models?.state(account.id) ?? { list: [], at: null, refreshing: false },
      // What the service has learned by using it; none of it is the owner's to set.
      status: loginStatus(ledger, account, now, batch?.activeRunsByLogin),
      created_at: account.created_at,
      updated_at: account.updated_at,
      queued_tasks: (batch?.queued ?? queuedByLogin()).get(account.id) ?? 0,
    };
  }

  const judgedExecutor = (entry: NodeExecutorStatus) => {
    const judge = options.accounts.judgeReport;
    return judge === undefined ? entry : judge(entry);
  };

  function poolMemberStats(poolId: string, executor: string, allMachines?: readonly MachineRecord[]) {
    const members = (allMachines ?? options.machines.list()).filter((m) => m.poolId === poolId && m.leftAt === undefined);
    const online = members.filter((m) => options.nodes.connected(m.id) && m.drainAt === undefined);
    const ownerKeys = new Set<string>();
    let signedIn = 0;
    let probeMachineId: string | null = null;
    for (const member of online) {
      const raw = options.nodes.reportedExecutors(member.id)?.executors.find((each) => each.executor === executor);
      const st = raw ? judgedExecutor(raw) : undefined;
      if (st && reportedAuthState(st) === 'signed_in') {
        signedIn += 1;
        if (!probeMachineId) probeMachineId = member.id;
        const owner = st.identity?.quotaOwner?.trim() || st.identity?.organizationId?.trim() || st.identity?.accountLabel?.trim();
        if (owner) ownerKeys.add(owner);
      }
    }
    if (!probeMachineId && online[0]) probeMachineId = online[0].id;
    return {
      member_count: members.length,
      online_members: online.length,
      signed_in_members: signedIn,
      identity_mixed: ownerKeys.size > 1,
      probeMachineId,
    };
  }

  function poolLoginView(
    login: Login,
    batch?: { allMachines?: readonly MachineRecord[]; activeRunsByLogin?: ReadonlyMap<string, number>; queued?: ReadonlyMap<string, number> },
  ) {
    const now = (options.now ?? Date.now)();
    const poolId = login.poolId ?? parsePoolLoginId(login.id)?.poolId ?? '';
    const pool = poolId ? ledger.nodePools?.getPool(poolId) : undefined;
    const identity = ledger.loginState(login.id).identity;
    const stats = poolId ? poolMemberStats(poolId, login.executor, batch?.allMachines) : { member_count: 0, online_members: 0, signed_in_members: 0, identity_mixed: false, probeMachineId: null };
    return {
      id: login.id,
      name: login.name,
      pool_id: poolId,
      pool_name: pool?.name ?? poolId,
      executor: login.executor,
      project_ids: pool?.projectIds ?? null,
      ...tierView(login),
      permission_mode: login.permissionMode ?? null,
      timeout_ms: login.timeoutMs ?? null,
      max_runs: login.maxRuns ?? (typeof ledger.getPoolLoginMaxRuns === 'function' ? ledger.getPoolLoginMaxRuns(login.id) : null),
      can_route: false as const,
      account_label: identity.accountLabel ?? null,
      plan_label: identity.planLabel ?? null,
      route_label: identity.routeLabel ?? null,
      identity_mixed: stats.identity_mixed,
      member_count: stats.member_count,
      online_members: stats.online_members,
      signed_in_members: stats.signed_in_members,
      status: loginStatus(ledger, login, now, batch?.activeRunsByLogin),
      queued_tasks: (batch?.queued ?? queuedByLogin()).get(login.id) ?? 0,
    };
  }

  // Every login and what its executor last said of its quota, with whether it can be asked
  // now (docs/design/usage.md §3). The figures are the same ones the accounts page and the
  // pick read: one place holds them, this only says how fresh they are and how to refresh.
  const NO_QUOTA_READ = '没有可以读额度的地方';
  // A machine's own login is asked on its machine, by that machine's client (Adapter.machineQuota,
  // docs/design/usage.md §3). An executor with no such declaration offers none; one whose machine
  // is away can be asked again once it is back. The last reading and the last failure are the
  // machine's own, from the report it sent: the figures beside them are the ledger's.
  const EXECUTOR_NO_QUOTA = '这个执行器不提供用量';
  const machineQuotaRefusal = (executor: string, machine: string, rejected: boolean): string | undefined => {
    if (options.accounts.machineQuotaOffered?.(executor) === false) return EXECUTOR_NO_QUOTA;
    const reported = options.nodes.reportedExecutors(machine)?.executors.find((each) => each.executor === executor);
    if (rejected || reported?.logged_in === false) return NEEDS_LOGIN_TEXT;
    if (reported?.installed === false) return '这台机器没有找到这个执行器';
    if (reported?.unusable !== undefined) return reported.unusable;
    return options.nodes.connected(machine) ? undefined : '这台机器不在线，等它连回来才能读';
  };
  // What the machine last said about this login's quota: when it read it and, when it read
  // nothing, why. Both are the report's, so a reading that never arrived shows as none.
  const machineQuotaReads = new Map<string, { started: number; deadline: number; previous: number }>();
  const machineQuotaKey = (machine: string, executor: string) => JSON.stringify([machine, executor]);
  const machineQuotaState = (machine: string, executor: string) => {
    const quota = options.nodes.reportedExecutors(machine)?.executors.find((each) => each.executor === executor)?.quota;
    const key = machineQuotaKey(machine, executor);
    const pending = machineQuotaReads.get(key);
    const now = (options.now ?? Date.now)();
    if (pending && (now >= pending.deadline || (quota && Date.parse(quota.at) > Math.max(pending.started, pending.previous)))) machineQuotaReads.delete(key);
    return {
      reading: machineQuotaReads.has(key), tried_at: quota?.at ?? null, failure: quota?.error ?? null,
      ...(quota?.absent === true ? { limited: '这次没有读到额度窗口，留着上次的读数' } : {}),
    };
  };
  const normalizeResetSecond = (raw: string | null | undefined, now: number): string | null => {
    if (typeof raw !== 'string' || raw.trim() === '') return null;
    const ms = Date.parse(raw);
    if (!Number.isFinite(ms) || ms <= 86_400_000 || ms <= now) return null;
    return new Date(Math.floor(ms / 1000) * 1000).toISOString();
  };
  const isBalanceQuotaWindow = (win: string): boolean =>
    win.startsWith('balance:')
    || win.startsWith('bonus_balance:')
    || win.startsWith('api_balance:')
    || win.startsWith('gateway_');
  const quotaCycleFingerprint = (
    row: { login_id: string; executor: string },
    now: number,
    route: string,
  ): { key: string; plan: string | null } | undefined => {
    const state = ledger.loginState(row.login_id);
    const usage = state.usage ?? [];
    const sevenDay = usage.find((w) => w.window === 'seven_day' && !isBalanceQuotaWindow(w.window));
    const fiveHour = usage.find((w) => w.window === 'five_hour' && !isBalanceQuotaWindow(w.window));
    const reset7 = normalizeResetSecond(sevenDay?.resets_at, now);
    const reset5 = normalizeResetSecond(fiveHour?.resets_at, now);
    const anchor = reset7 ? `7d:${reset7}` : reset5 ? `5h:${reset5}` : null;
    if (!anchor) return undefined;
    const plan = state.identity.planLabel?.trim().toLowerCase() || null;
    return { key: JSON.stringify([row.executor.toLowerCase(), route, anchor]), plan };
  };
  const groupLogins = <T extends { login_id: string; executor: string; machine: string | null; isPool?: boolean; identityMixed?: boolean; route?: string | null }>(rows: T[], now: number = (options.now ?? Date.now)()): T[][] => {
    // Two-pass account grouping (decoupling Account identity from Machine / NodePool surfaces):
    // Pass 1A (explicit verified identity — hard invariant: two distinct explicit identities NEVER merge):
    //   1. Confirmed organizationId or quotaOwner (from machine/provider identity probe), OR
    //   2. Identical non-empty accountLabel + identical routeLabel across scoped logins.
    // Pass 1B (route-only gateway grouping for keyless/route-identified executors such as dsh):
    //   When organizationId, quotaOwner, and accountLabel are all absent on scoped (machine/pool) logins
    //   but an explicit effective route exists (e.g. `lan-gw` vs `deepseek-official`), group by (executor, route).
    // Pass 2 (rolling quota-cycle fingerprint bridge for OSes where local credentials are OS-keyring locked,
    //   e.g. Windows agy DPAPI or offline nodes):
    //   An unlabeled scoped login whose active rolling window (`seven_day` / `five_hour`) has the exact same
    //   non-expired reset second + route + non-conflicting plan bridges into the uniquely matching account group.
    //   Mixed-identity pools (`identityMixed: true`), unlabeled logins with `resets_at: null`, wallet-only balances,
    //   or differing reset timestamps stay strictly separate.
    const isScoped = (row: T): boolean => row.machine !== null || row.isPool === true;
    const routeOfRow = (row: T): string => (row.route ?? ledger.loginState(row.login_id).identity.routeLabel)?.trim().toLowerCase() ?? '';
    const explicitKey = (row: T): string | undefined => {
      if (row.identityMixed) return undefined;
      const identity = ledger.loginState(row.login_id).identity;
      const route = routeOfRow(row);
      const organization = organizationIdOf(identity.organizationId);
      if (organization !== undefined) return quotaOwnerKey(row.executor, 'org', organization, route);
      if (typeof identity.quotaOwner === 'string' && identity.quotaOwner !== '') {
        return quotaOwnerKey(row.executor, 'owner', identity.quotaOwner, route);
      }
      const label = identity.accountLabel?.trim().toLowerCase();
      if (label) {
        return JSON.stringify([row.executor, 'label', label, route]);
      }
      return undefined;
    };
    const personal = new Set(rows.filter(isScoped).map(explicitKey));
    const explicitGroups = new Map<string, { rows: T[]; isExplicit: boolean; plans: Set<string>; fps: Set<string>; routes: Set<string> }>();
    const routeOnlyScoped: T[] = [];
    const unlabeledMachines: T[] = [];
    const order: string[] = [];

    const registerRow = (groupKey: string, row: T, isExplicit: boolean) => {
      let bucket = explicitGroups.get(groupKey);
      if (!bucket) {
        bucket = { rows: [], isExplicit, plans: new Set(), fps: new Set(), routes: new Set() };
        explicitGroups.set(groupKey, bucket);
        order.push(groupKey);
      }
      bucket.rows.push(row);
      const route = routeOfRow(row);
      if (route) bucket.routes.add(`${row.executor.toLowerCase()}::${route}`);
      const fp = quotaCycleFingerprint(row, now, routeOfRow(row));
      if (fp) {
        bucket.fps.add(fp.key);
        if (fp.plan) bucket.plans.add(fp.plan);
      } else {
        const plan = ledger.loginState(row.login_id).identity.planLabel?.trim().toLowerCase();
        if (plan) bucket.plans.add(plan);
      }
    };

    for (const row of rows) {
      const match = explicitKey(row);
      if (match !== undefined) {
        const key = personal.has(match) ? match : row.login_id;
        registerRow(key, row, true);
      } else if (!isScoped(row) || row.identityMixed) {
        registerRow(row.login_id, row, false);
      } else if (routeOfRow(row)) {
        routeOnlyScoped.push(row);
      } else {
        unlabeledMachines.push(row);
      }
    }

    // Pass 2A (unique-route bridge for keyless/partial-quotaOwner gateway logins such as dsh):
    // If a scoped login carries an explicit route (e.g. `lan-gw`) without a quotaOwner/accountLabel,
    // bridge it into the uniquely matching explicit (executor, route) group; if 2+ distinct explicit
    // owners share that route (ambiguous), fail closed; if 0 explicit owners exist, group route peers together.
    const routeOnlyByKey = new Map<string, string>();
    for (const row of routeOnlyScoped) {
      const routeKey = `${row.executor.toLowerCase()}::${routeOfRow(row)}`;
      const matchingExplicit: string[] = [];
      for (const [key, bucket] of explicitGroups) {
        if (!bucket.isExplicit) continue;
        if (bucket.routes.has(routeKey)) matchingExplicit.push(key);
      }
      if (matchingExplicit.length === 1) {
        registerRow(matchingExplicit[0]!, row, true);
        continue;
      }
      if (matchingExplicit.length > 1) {
        registerRow(row.login_id, row, false);
        continue;
      }
      const existingKey = routeOnlyByKey.get(routeKey);
      if (existingKey) {
        registerRow(existingKey, row, false);
      } else {
        routeOnlyByKey.set(routeKey, row.login_id);
        registerRow(row.login_id, row, false);
      }
    }

    const plansCompatible = (groupPlans: ReadonlySet<string>, candidatePlan: string | null): boolean => {
      if (!candidatePlan || groupPlans.size === 0) return true;
      return groupPlans.has(candidatePlan);
    };

    const unlabeledByFp = new Map<string, string>();
    for (const row of unlabeledMachines) {
      const fp = quotaCycleFingerprint(row, now, routeOfRow(row));
      if (!fp) {
        registerRow(row.login_id, row, false);
        continue;
      }
      // Try bridging into a uniquely matching explicit account group first.
      const matchingExplicit: string[] = [];
      for (const [key, bucket] of explicitGroups) {
        if (!bucket.isExplicit) continue;
        if (bucket.fps.has(fp.key) && plansCompatible(bucket.plans, fp.plan)) {
          matchingExplicit.push(key);
        }
      }
      if (matchingExplicit.length === 1) {
        registerRow(matchingExplicit[0]!, row, true);
        continue;
      }
      if (matchingExplicit.length > 1) {
        // Ambiguous: fail closed and keep independent.
        registerRow(row.login_id, row, false);
        continue;
      }
      // No explicit group matches: group unlabeled machine logins sharing the exact same (fp.key, plan).
      const fpBucketKey = `${fp.key}::${fp.plan ?? ''}`;
      const existingKey = unlabeledByFp.get(fpBucketKey);
      if (existingKey) {
        registerRow(existingKey, row, false);
      } else {
        unlabeledByFp.set(fpBucketKey, row.login_id);
        registerRow(row.login_id, row, false);
      }
    }

    return order.map((key) => explicitGroups.get(key)!.rows);
  };
  // Every login the page shows, already in its group. The rows are raw (one login each) so that
  // the page can merge them and a refresh can pick the one member to ask.
  const quotaGroups = (now: number): QuotaLogin[][] => {
    const telemetryMap = typeof ledger.recentLoginTelemetry === 'function' ? ledger.recentLoginTelemetry(now) : {};
    const aliases = typeof ledger.loginAliases === 'function' ? ledger.loginAliases() : {};
    type QuotaGroupItem = QuotaLogin & { isPool?: boolean; identityMixed?: boolean; route?: string | null };
    const rows: QuotaGroupItem[] = [];
    for (const account of options.accounts.list()) {
      const refusal = options.quota ? options.quota.refusal(account) : NO_QUOTA_READ;
      const telemetry = telemetryMap[account.id] ?? null;
      const identity = ledger.loginState(account.id).identity;
      const route = quotaRouteOf(account, ledger.loginState(account.id));
      rows.push({
        login_id: account.id, name: account.name, machine: null, executor: account.executor,
        display_name: aliases[account.id] ?? null,
        account_label: identity.accountLabel ?? null,
        plan_label: identity.planLabel ?? null,
        route_label: route,
        route: route,
        status: loginStatus(ledger, account, now),
        read: { available: refusal === undefined, ...(refusal === undefined ? {} : { why: refusal }), ...(options.quota?.state(account.id) ?? { reading: false, tried_at: null, failure: null, limited: null, retry_at: null }) },
        ...(telemetry ? { telemetry } : {}),
      });
    }
    for (const login of options.logins.machineLogins()) {
      const status = loginStatus(ledger, login, now);
      const refusal = machineQuotaRefusal(login.executor, login.machine, status.rejected === true);
      const telemetry = telemetryMap[login.id] ?? null;
      const identity = ledger.loginState(login.id).identity;
      const route = quotaRouteOf(login, ledger.loginState(login.id));
      rows.push({
        login_id: login.id, name: login.name, machine: login.machine, executor: login.executor,
        display_name: aliases[login.id] ?? null,
        account_label: identity.accountLabel ?? null,
        plan_label: identity.planLabel ?? null,
        route_label: route ?? identity.routeLabel ?? null,
        route,
        status: refusal === NEEDS_LOGIN_TEXT ? { ...status, rejected: true } : status,
        read: { available: refusal === undefined, ...(refusal === undefined ? {} : { why: refusal }), ...machineQuotaState(login.machine, login.executor) },
        ...(telemetry ? { telemetry } : {}),
      });
    }
    const poolLogins = typeof ledger.listPoolLocalLogins === 'function' ? ledger.listPoolLocalLogins() : [];
    for (const login of poolLogins) {
      const poolId = login.poolId ?? parsePoolLoginId(login.id)?.poolId ?? '';
      const stats = poolId ? poolMemberStats(poolId, login.executor) : null;
      const status = loginStatus(ledger, login, now);
      const hasAccountEvidence = (stats?.signed_in_members ?? 0) > 0
        || status.usage.length > 0
        || status.rest !== null
        || status.rejected === true;
      // Unsigned pools with no usage/rest/rejection are machine provisioning states, not billing accounts.
      if (!hasAccountEvidence) continue;
      const probeMachine = stats?.probeMachineId ?? null;
      const refusal = probeMachine
        ? machineQuotaRefusal(login.executor, probeMachine, status.rejected === true)
        : '算力池当前没有在线节点';
      const telemetry = telemetryMap[login.id] ?? null;
      const identity = ledger.loginState(login.id).identity;
      const route = quotaRouteOf(login, ledger.loginState(login.id));
      rows.push({
        login_id: login.id,
        name: login.name,
        machine: probeMachine,
        executor: login.executor,
        isPool: true,
        identityMixed: stats?.identity_mixed === true,
        display_name: aliases[login.id] ?? null,
        account_label: identity.accountLabel ?? null,
        plan_label: identity.planLabel ?? null,
        route_label: route ?? identity.routeLabel ?? null,
        route,
        status: refusal === NEEDS_LOGIN_TEXT ? { ...status, rejected: true } : status,
        read: {
          available: refusal === undefined,
          ...(refusal === undefined ? {} : { why: refusal }),
          ...(probeMachine ? machineQuotaState(probeMachine, login.executor) : { reading: false, tried_at: null, failure: null, limited: null, retry_at: null }),
        },
        ...(telemetry ? { telemetry } : {}),
      });
    }
    const stripMeta = ({ isPool: _p, identityMixed: _m, route: _r, ...clean }: QuotaGroupItem): QuotaLogin => clean;
    return groupLogins(rows, now).map((group) => {
      // Order centralized accounts first, then permanent machine logins, then pool logins.
      const ordered = [...group].sort((a, b) => {
        const rank = (item: QuotaGroupItem) => (!item.isPool && item.machine === null ? 0 : !item.isPool ? 1 : 2);
        return rank(a) - rank(b);
      });
      return ordered.map(stripMeta);
    });
  };

  const refreshTarget = (members: QuotaLogin[]): QuotaLogin | undefined =>
    members.find((row) => row.machine !== null && row.read.available) ?? members.find((row) => row.read.available);

  const sumQuotaTelemetry = (members: readonly QuotaLogin[]) => {
    let five_hour_tokens = 0;
    let five_hour_runs = 0;
    let day_tokens = 0;
    let day_runs = 0;
    let week_tokens = 0;
    let week_runs = 0;
    let total_tokens = 0;
    let total_runs = 0;
    let last_at: string | null = null;
    let any = false;
    for (const row of members) {
      if (!row.telemetry) continue;
      any = true;
      five_hour_tokens += row.telemetry.five_hour_tokens;
      five_hour_runs += row.telemetry.five_hour_runs;
      day_tokens += row.telemetry.day_tokens;
      day_runs += row.telemetry.day_runs;
      week_tokens += row.telemetry.week_tokens ?? row.telemetry.day_tokens;
      week_runs += row.telemetry.week_runs ?? row.telemetry.day_runs;
      total_tokens += row.telemetry.total_tokens ?? row.telemetry.week_tokens ?? row.telemetry.day_tokens;
      total_runs += row.telemetry.total_runs ?? row.telemetry.week_runs ?? row.telemetry.day_runs;
      if (row.telemetry.last_at && (!last_at || row.telemetry.last_at > last_at)) last_at = row.telemetry.last_at;
    }
    return any ? { five_hour_tokens, five_hour_runs, day_tokens, day_runs, week_tokens, week_runs, total_tokens, total_runs, last_at } : undefined;
  };

  const mergeQuotaGroup = (members: QuotaLogin[]): QuotaLogin => {
    const display = members.find((row) => row.machine === null) ?? members[0]!;
    const reader = refreshTarget(members) ?? members.find((row) => !row.status.rejected) ?? display;
    const latest = latestQuota(members, (row) => row.status.usage);
    const aliases = members.filter((row) => row.login_id !== display.login_id)
      .map(({ login_id, name, machine, executor }): QuotaAlias => ({ login_id, name, machine, executor }));
    const telemetry = sumQuotaTelemetry(members);
    return {
      login_id: display.login_id, name: display.name, machine: display.machine, executor: display.executor,
      display_name: members.map((row) => row.display_name).find(Boolean) ?? null,
      account_label: members.map((row) => row.account_label).find(Boolean) ?? null,
      plan_label: members.map((row) => row.plan_label).find(Boolean) ?? null,
      route_label: members.map((row) => row.route_label).find(Boolean) ?? null,
      status: {
        ...reader.status,
        active_runs: members.reduce((sum, row) => sum + row.status.active_runs, 0),
        usage: latest.status.usage,
        rejected: members.every((row) => row.status.rejected === true),
      },
      read: reader.read,
      ...(telemetry ? { telemetry } : {}),
      ...(aliases.length === 0 ? {} : { aliases }),
    };
  };
  const quotaPage = () => ({
    stale_ms: options.settings.get('quota.readStaleMs'),
    logins: quotaGroups((options.now ?? Date.now)()).map((members) => (members.length === 1 ? members[0]! : mergeQuotaGroup(members))),
  });
  // Ask a machine to look at its own executors without waiting for its answer. This starts its
  // own read of each of its logins' quota there: the read is beside the report, so the answer
  // comes back without it and the reading rides the machine's next poll, from where the page
  // gets it by the ledger's own "changed". A machine login of an executor with no reading, or
  // one whose machine is not here, is refused before anything is asked.
  function askMachineQuota(machine: string, executors: readonly string[]): void {
    const started = (options.now ?? Date.now)();
    const reported = options.nodes.reportedExecutors(machine)?.executors;
    const deadline = started + options.nodeQuotaReadTimeoutMs() + options.settings.get('node.pollHoldMs');
    for (const executor of executors) {
      const previous = reported?.find((each) => each.executor === executor)?.quota;
      machineQuotaReads.set(machineQuotaKey(machine, executor), { started, previous: previous ? Date.parse(previous.at) || 0 : 0, deadline });
    }
    void options.nodes.askExecutors(machine).catch((err: unknown) => {
      log(`让机器 ${machine} 现在看一次没做成：${(err as Error).message}`);
    });
  }

  // Start reads without waiting; with `all`, ask every available login; with neither, ask
  // accounts whose figures are stale. The page observes each result on its next GET.
  // Machines' own logins are asked on their own clock (node.executorRefreshMs) and by "刷新",
  // never by opening the page: the
  // read there belongs to the machine, and asking it is not the host's to schedule per view.
  async function refreshQuota(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const body = await readJsonOrNone(request) as { login_id?: unknown; all?: unknown };
    const quota = options.quota;
    if (body.login_id === undefined) {
      if (body.all === true) {
        const groups = quotaGroups((options.now ?? Date.now)());
        const targets = groups.flatMap((members) => refreshTarget(members) ?? []);
        const machines = new Map<string, string[]>();
        for (const target of targets) {
          if (target.machine !== null) {
            const executors = machines.get(target.machine) ?? [];
            executors.push(target.executor);
            machines.set(target.machine, executors);
          } else if (quota) {
            const account = options.accounts.get(target.login_id);
            if (account) void quota.read(account);
          }
        }
        for (const [machine, executors] of machines) askMachineQuota(machine, executors);
      } else {
        quota?.readStale(options.accounts.list().flatMap((row) => options.accounts.get(row.id) ?? []));
      }
      sendJson(response, 200, quotaPage());
      return;
    }
    if (typeof body.login_id !== 'string') throw new InputError('login_id 应为登录的编号');
    const group = quotaGroups((options.now ?? Date.now)()).find((members) => members.some((row) => row.login_id === body.login_id));
    if (group === undefined) throw new InputError(`没有这个账号：${body.login_id}`);
    const target = refreshTarget(group);
    if (target === undefined) {
      if (!quota && group.every((row) => row.machine === null)) throw new HttpError(503, NO_QUOTA_READ);
      const requested = group.find((row) => row.login_id === body.login_id) ?? group[0]!;
      throw new InputError(requested.read.why ?? NO_QUOTA_READ);
    }
    if (target.machine !== null) {
      askMachineQuota(target.machine, [target.executor]);
      sendJson(response, 200, quotaPage());
      return;
    }
    if (!quota) throw new HttpError(503, NO_QUOTA_READ);
    const account = options.accounts.get(target.login_id);
    if (!account) throw new InputError(`没有这个账号：${body.login_id}`);
    void quota.read(account);
    sendJson(response, 200, quotaPage());
  }

  const accountsPage = () => {
    const now = (options.now ?? Date.now)();
    const allMachines = options.machines.list();
    const allAccounts = options.accounts.list();
    const allMachineLogins = options.logins.machineLogins();
    const activeRunsByLogin = typeof ledger.activeRunsByLogin === 'function' ? ledger.activeRunsByLogin() : undefined;
    const viewBatch = { allMachines, activeRunsByLogin, queued: queuedByLogin() };
    const poolLogins = typeof ledger.listPoolLocalLogins === 'function' ? ledger.listPoolLocalLogins() : [];
    const poolViews = poolLogins.map((login) => poolLoginView(login, viewBatch));
    const activePoolLogins = poolLogins.filter((login, idx) => {
      const view = poolViews[idx]!;
      return view.signed_in_members > 0
        || (view.status?.usage?.length ?? 0) > 0
        || view.status?.rest !== null
        || view.status?.rejected === true;
    });
    const accounts = allAccounts.map((account) => accountView(account, viewBatch));
    const loginAliases = typeof ledger.loginAliases === 'function' ? ledger.loginAliases() : {};
    const loginTelemetry = typeof ledger.recentLoginTelemetry === 'function' ? ledger.recentLoginTelemetry() : {};
    const loginGroups = groupLogins([
      ...allAccounts.map((account) => ({
        login_id: account.id,
        executor: account.executor,
        machine: null,
        route: quotaRouteOf(account, ledger.loginState(account.id)),
      })),
      ...allMachineLogins.map((login) => ({
        login_id: login.id,
        executor: login.executor,
        machine: login.machine,
        route: quotaRouteOf(login, ledger.loginState(login.id)),
      })),
      ...activePoolLogins.map((login) => {
        const view = poolViews.find((v) => v.id === login.id);
        return {
          login_id: login.id,
          executor: login.executor,
          machine: null,
          isPool: true,
          identityMixed: view?.identity_mixed === true,
          route: quotaRouteOf(login, ledger.loginState(login.id)),
        };
      }),
    ], now).filter((group) => group.length > 1).map((group) => group.map((row) => row.login_id));
    // Decoupled from `machineView()`: logical-account resolution only needs machine lifecycle,
    // connection status, and configured machine-login status — zero per-machine `run` scans.
    const machineLoginsByMachine = new Map<string, Login[]>();
    for (const login of allMachineLogins) {
      if (!login.machine) continue;
      const list = machineLoginsByMachine.get(login.machine);
      if (list) list.push(login);
      else machineLoginsByMachine.set(login.machine, [login]);
    }
    const lightMachines: BackendMachineInput[] = allMachines.map((machine) => {
      const reported = options.nodes.reportedExecutors(machine.id);
      const said = new Map((reported?.executors ?? []).map((each) => [each.executor, each]));
      const configured = machineLoginsByMachine.get(machine.id) ?? [];
      return {
        id: machine.id,
        pool_id: machine.poolId ?? null,
        node: {
          connected: options.nodes.connected(machine.id),
          ephemeral: machine.ephemeral === true,
          ends: machine.ephemeral === true || machine.poolId !== undefined
            ? { left_at: machine.leftAt ?? null, drain_at: machine.drainAt ?? null }
            : null,
        },
        logins: configured.map((held) => {
          const reportedStatus = said.get(held.executor) ?? null;
          const signedIn = reportedStatus?.installed ? reportedStatus.logged_in : null;
          const state = ledger.loginState(held.id);
          const identity = reportedStatus?.installed === false || signedIn === false ? undefined : state.identity;
          return {
            id: held.id,
            executor: held.executor,
            configured: true,
            account_label: identity?.accountLabel ?? null,
            plan_label: identity?.planLabel ?? null,
            route_label: identity?.routeLabel ?? null,
            tiers: held.tiers ?? {},
            status: loginStatus(ledger, held, now, activeRunsByLogin),
            refused: loginRefused(state, null),
            usable_here: ownLoginHere(reportedStatus),
          };
        }),
      };
    });
    const logicalAccounts = resolveBackendLogicalAccounts({
      accounts,
      machines: lightMachines,
      pool_logins: poolViews,
      login_groups: loginGroups,
      login_aliases: loginAliases,
      login_telemetry: loginTelemetry,
      nowMs: now,
    });
    return {
    accounts,
    pool_logins: poolViews,
    logical_accounts: logicalAccounts,
    login_aliases: loginAliases,
    login_telemetry: loginTelemetry,
    login_groups: loginGroups,
    // Each tier's dispatch order as it stands now (roles-and-tiers.md): the logins the
    // owner listed for it first, then the rest. The accounts page's 派发顺序 section moves
    // names in this list and saves the result.
    dispatch_order: Object.fromEntries(TIER_IDS.map((tier) => [tier, options.ledger.loginOrder(tier)])),
    dispatch_slots: ledger.dispatchSlots(),
    dispatch_config_version: ledger.dispatchConfigVersion(null),

    executors: options.accounts.executors,
    // What each executor's own command takes for a permission mode, by executor: the
    // console offers the field only where the chosen executor declared any.
    permission_modes: options.accounts.permissionModes(),
    // And how each executor's tier is written and read: by executor, the shape of its text,
    // which values the form edits and the strengths its command takes.
    tier_forms: options.accounts.tierForms(),
    // And what defines a line, by executor, for one whose account is a line and its key.
    provider_forms: options.accounts.providerForms(),
    credential_executors: options.accounts.credentialExecutors,
    // How an account of each executor gets its login, as the executor declares it, and
    // whether each way can be done here now. Signing in on the executor's own page is a
    // login session on this host: there is one for the executor it serves and for no other,
    // and the helper it needs is Windows-only.
    account_logins: Object.fromEntries(Object.entries(options.accounts.accountLogins()).map(([executor, ways]) => [executor, ways.map((way): AccountLoginOffer => {
      // On a machine: the service runs it there, and says so when it cannot.
      if (way === 'machine') return options.signIns ? { way, available: true } : { way, available: false, why: NO_MACHINE_SIGN_IN_TEXT };
      if (way === 'device') {
        if (options.codexLogin?.executor !== executor) return { way, available: false, why: NO_DEVICE_LOGIN_TEXT };
        return options.codexLogin.available() ? { way, available: true } : { way, available: false, why: NO_DEVICE_LOGIN_TEXT };
      }
      if (way !== 'page') return { way, available: true };
      if (options.claudeLogin?.executor !== executor) return { way, available: false, why: NO_PAGE_LOGIN_TEXT };
      return options.claudeLogin.available() ? { way, available: true } : { way, available: false, why: UNSUPPORTED_TEXT };
    })])),
    };
  };

  // A project as the console shows it: what it may run on, and how much of its work is
  // moving or waiting for the owner. The counts are of top-level work, as the overview's are.
  // `sidebar` answers with the rail's own projection only: its place in the tree, whether it is
  // put away, and the counts. Nothing that costs a look at the tables behind deleting it, its
  // machines or its dispatch slots is read for a rail drawn on every change.
  function projectView(
    row: ProjectRow,
    context: {
      sidebar?: boolean;
      all?: readonly TaskRow[];
      attentionCtx?: AttentionContext;
      approvals?: ReturnType<Ledger['listApprovalCards']>;
    } = {},
  ) {
    const { id, name, spawn_machines, logins_json, login_mode, paused_at, archived_at, grants_json, router_account, router_tier, category, pinned, sort_order } = row;
    const own = context.all === undefined ? ledger.listTasks({ projectId: id }) : context.all.filter((task) => task.project_id === id);
    const attentionCtx = context.attentionCtx ?? buildAttentionContext(own);
    const summarize = workSummaries(own, context.approvals ?? ledger.listApprovalCards(), { isDelegatedReady: attentionCtx.isDelegatedReadyById });
    const topWorks = own
      .filter(({ parent_id }) => parent_id === null)
      .map((work) => {
        const summary = summarize(work.id);
        const attention_owner: AttentionOwner | undefined = attentionCtx.isDelegatedReady(work)
          ? (work.lead_id ? 'lead' : 'router')
          : undefined;
        return { summary, group: workGroup({ state: work.state, summary, attention_owner }) };
      });
    const moving = topWorks.filter(({ group }) => group === WORK_GROUPS.moving).length;
    const waiting = topWorks.filter(({ group, summary }) => group === WORK_GROUPS.waiting || summary.dot === 'ready').length + ledger.listProjectOpenDecisions(id).length;
    // Every work not over: what the archive confirmation counts.
    const unfinished = topWorks.filter(({ group }) => group !== WORK_GROUPS.ended).length;
    if (context.sidebar) {
      return {
        id,
        name,
        category: category ?? null,
        pinned: pinned === 1,
        sort_order: sort_order ?? 0,
        paused_at,
        archived_at,
        moving,
        waiting,
        unfinished,
      };
    }
    const sources = ledger.projectSourceViews(id);
    const projectLeads = ledger.listLeads(id, { includeDormant: true, includeRetired: false });
    return {
      id,
      name,
      category: category ?? null,
      pinned: pinned === 1,
      sort_order: sort_order ?? 0,
      active_leads: projectLeads.filter((l) => l.state === 'active').length,
      leads: projectLeads.map((l) => ({
        id: l.id,
        name: l.name,
        state: l.state,
        placement_mode: l.placement_mode,
        active_tasks: l.active_tasks,
        paused_at: l.paused_at,
        open_decisions: l.open_decisions,
      })),
      // Where its code comes from, in order, the first being the default; and the sources still
      // waiting for the owner to pick the machine the migration could not name.
      sources: sources.sources,
      sources_pending_machine: sources.pending,
      spawn_machines: spawn_machines === 1,
      paused_at,
      archived_at,
      // Nothing of it has left a record behind, or it is archived and no round of it is still
      // running: what may be deleted, why not when it may not, and what would go with it.
      deletable: ledger.projectDeletable(id),
      grants: grantsOf(grants_json),
      router: {
        account: router_account,
        account_name: router_account ? (options.logins.get(router_account)?.name ?? null) : null,
        tier: router_tier,
      },
      home: ledger.projectHome(id),
      logins: JSON.parse(logins_json) as string[],
      login_mode,
      // The logins it runs as now: the ledger's one derivation (project-sessions §5).
      pool: ledger.loginPool({ project_id: id }).ids,
      dispatch_order: projectDispatchOrderOf(id),
      dispatch_slots: projectDispatchSlotsOf(id),
      dispatch_config_version: ledger.dispatchConfigVersion(id),
      effective_dispatch_order: effectiveProjectDispatchOrderOf(id),

      // The machines it names, and how many it names that were deleted since: those match
      // nothing, so a list of only them allows no machine (service/ledger.ts machineRange).
      // Each by its registration, which is what a save sends back, and the name it goes by now.
      ...((({ machines, gone }) => ({ machines, machines_gone: gone }))(ledger.projectMachines(id))),
      moving,
      waiting,
      unfinished,
    };
  }

  function projectDispatchOrderOf(projectId: string): ProjectDispatchOrder | null {
    return ledger.projectDispatchOrder?.(projectId) ?? null;
  }

  function projectDispatchSlotsOf(projectId: string): DispatchSlotsConfig | null {
    return ledger.projectDispatchSlots?.(projectId) ?? null;
  }

  function effectiveProjectDispatchOrderOf(projectId: string): EffectiveProjectDispatchOrder {
    if (typeof ledger.effectiveProjectDispatchOrder === 'function') return ledger.effectiveProjectDispatchOrder(projectId);
    const pool = new Set(ledger.loginPool({ project_id: projectId }).ids);
    return Object.fromEntries(TIER_IDS.map(tier => [tier, ledger.loginOrder(tier).filter(id => pool.has(id))]));
  }

  // A project as the console's project page shows it. Its code sources are the same list the
  // Router's get_project answers with; nothing about a checkout is asked of the disk any more.
  function shownProject(row: ProjectRow): Record<string, unknown> {
    return projectView(row);
  }

  // The console's "新建项目" (project-sessions §5, §8 step 1): a name, and where its code comes
  // from — a list of repositories and machine folders, or none; the rest is optional. A new
  // project runs on every login.
  async function createProject(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const body = await readJson(request);
    if (typeof body.name !== 'string' || body.name.trim() === '') throw new InputError('项目要有名字');
    if (body.code_dir !== undefined || body.repo !== undefined) throw new InputError('项目的代码来自 sources（仓库或机器上的文件夹）：code_dir 和 repo 不再使用');
    // The list as written; the ledger names each new item and refuses an id it does not hold.
    const sources = body.sources;
    if (body.machines !== undefined && (!Array.isArray(body.machines) || body.machines.some((each: unknown) => typeof each !== 'string'))) throw new InputError('允许的机器要是一个登记号的清单');
    if (body.spawn_machines !== undefined && typeof body.spawn_machines !== 'boolean') throw new InputError('“允许派生机器”要是开或关');
    if (body.category !== undefined && body.category !== null && typeof body.category !== 'string') throw new InputError('项目分类要是文字或 null');
    if (body.pinned !== undefined && typeof body.pinned !== 'boolean') throw new InputError('置顶状态要是开或关');
    requireSteady('建项目');
    const id = ledger.createProject({
      name: body.name, loginMode: 'all', ...(sources === undefined ? {} : { sources }),
      ...(body.machines === undefined ? {} : { machines: body.machines as string[] }),
      ...(body.spawn_machines === true ? { spawnMachines: true } : {}),
      ...(body.category !== undefined ? { category: body.category as string | null } : {}),
      ...(body.pinned === true ? { pinned: true } : {}),
    }, { actor: CONSOLE_ACTOR });
    sendJson(response, 201, { project: shownProject(ledger.getProject(id)) });
  }

  function requireProjectLead(projectId: string, leadId: string) {
    ledger.getProject(projectId);
    const lead = ledger.findLead(leadId);
    if (!lead || lead.project_id !== projectId) throw new HttpError(404, `项目中找不到分管负责人：${leadId}`);
    return lead;
  }

  // A project's conversation (project-sessions §1): its segments, the one asked for (the current
  // one by default) with its messages, and whether it can be written to — only the current one
  // can. Before its first segment, what waits for it. Supports optional `lead` scope (`root` / null
  // for Project Router, or a Domain Lead ID). `metaOnly` answers the segment metadata alone, for a
  // client changing segments before it reads the one it lands on.
  function conversationOf(projectId: string, asked: string | null, askedLead: string | null = null, metaOnly = false) {
    const project = ledger.getProject(projectId);
    const leadId = askedLead && askedLead !== 'root' ? askedLead : null;
    const lead = leadId ? requireProjectLead(projectId, leadId) : null;
    const home = ledger.projectHome(projectId);
    const segments = ledger.listSegments(projectId, leadId);
    const current = ledger.currentSegment(projectId, leadId);
    const shown = asked ? segments.find(({ id }) => id === asked) : current;
    if (asked && !shown) throw new HttpError(404, `项目 ${project.name} 没有这一段对话：${asked}`);
    const messages = metaOnly ? [] : shown
      ? ledger.listMessages({ segmentId: shown.id, limit: CONVERSATION_LIMIT })
      : ledger.listMessages({ projectId, leadId, limit: CONVERSATION_LIMIT });
    const messagesTotal = shown
      ? ledger.countMessages({ segmentId: shown.id })
      : ledger.countMessages({ projectId, leadId });
    const router = session.status();
    const status = router.projects.find((each) => each.project_id === projectId && (each.lead_id ?? null) === leadId);
    const effectiveAccount = lead?.router_account ?? project.router_account;
    return {
      project: {
        id: project.id,
        name: project.name,
        paused_at: project.paused_at,
        archived_at: project.archived_at,
        dispatch_order: projectDispatchOrderOf(project.id),
        dispatch_slots: projectDispatchSlotsOf(project.id),
        effective_dispatch_order: effectiveProjectDispatchOrderOf(project.id),
      },
      ...(lead ? { lead_id: lead.id } : {}),
      segments: segments.map(({ id, seq, state, created_at, closed_at }) => ({ id, seq, state, created_at, closed_at })),
      segment: shown?.id ?? null,
      writable: (home === null || home.phase === 'owned')
        && (shown === undefined || shown.state === 'current')
        && (lead === null || lead.state !== 'retired'),
      home,
      messages: hydrateMessages(messages),
      messages_total: messagesTotal,
      messages_truncated: metaOnly ? false : messagesTotal > messages.length,
      // The executor contexts of the segment: a line in the conversation where one was rebuilt.
      contexts: shown
        ? ledger.listContexts(projectId).filter(({ segment_id }) => segment_id === shown.id)
          .map(({ id, created_at, state, closed_reason, closed_at, login_id }) => ({ id, created_at, state, closed_reason, closed_at, login_id }))
        : [],
      // How many of the old global record's messages are linked to this project (§6).
      legacy: leadId === null ? ledger.countMessages({ legacy: true, projectId, direction: 'in' }) : 0,
      busy: status?.turn ?? null,
      router_error: router.host_error ?? (status ? status.error
        : effectiveAccount === null && lead?.placement_mode !== 'machine' ? router.error : null),
      ...(status?.offline_reason ? { offline_reason: status.offline_reason } : {}),
      remote_status_unknown: status?.remote_status_unknown === true,
    };
  }

  function scopeOwnerReadyAndWaiting(projectId: string, leadId: string | null, allTasks: readonly TaskRow[], attentionCtx: AttentionContext) {
    const scopeTasks = allTasks.filter((t) => t.project_id === projectId && (t.lead_id ?? null) === leadId);
    const openApprovalTaskIds = new Set(
      ledger.listApprovalCards({ state: 'open' })
        .filter((card) => card.task_id !== null)
        .map((card) => card.task_id!),
    );
    let ownerReady = 0;
    let parkedWaiting = 0;
    for (const task of scopeTasks) {
      if (task.state === 'waiting_person' && !openApprovalTaskIds.has(task.id)) {
        parkedWaiting += 1;
      } else if (task.state === 'ready') {
        const gate = ledger.reviewGateInfo(task.id);
        if (gate?.kind !== 'in_review' && !attentionCtx.isDelegatedReady(task)) {
          ownerReady += 1;
        }
      }
    }
    return { ready_tasks: ownerReady, waiting_tasks: parkedWaiting };
  }

  function leadRuntimeView(
    projectId: string,
    lead: ReturnType<Ledger['listLeads']>[number],
    opts?: { allTasks?: readonly TaskRow[]; attentionCtx?: AttentionContext; projectPaused?: boolean },
  ) {
    const router = session.status();
    const status = router.projects.find((each) => each.project_id === projectId && each.lead_id === lead.id);
    const onlineMachines: string[] = [];
    let offlineReason: string | null = null;
    if (lead.placement_mode === 'machine') {
      const allMachines = ledger.listMachines();
      const pool = lead.placement_machines
        .map((ref) => allMachines.find((m) => m.id === ref || m.uid === ref))
        .filter((m): m is MachineRecord => m !== undefined);
      for (const m of pool) {
        if (options.nodes.connected(m.id)) onlineMachines.push(m.id);
      }
      if (!status?.turn && lead.state === 'active' && lead.offline_policy === 'queue'
        && !onlineMachines.some((id) => options.nodes.supportsLeadTurns?.(id))) {
        offlineReason = onlineMachines.length > 0
          ? `节点客户端待升级（${onlineMachines.join('、')}）`
          : pool.length > 0
            ? `托管机器离线（${pool.map((m) => m.id).join('、')}）`
            : '未配置候选托管机器';
      }
    }
    const notice = lead.placement_mode === 'machine' ? status?.remote_notice : null;
    const remoteNotice = notice && notice.kind !== 'offline' ? notice
      : offlineReason ? { kind: 'offline', message: offlineReason } : null;
    const normalized = opts?.allTasks && opts?.attentionCtx
      ? scopeOwnerReadyAndWaiting(projectId, lead.id, opts.allTasks, opts.attentionCtx)
      : null;
    return {
      ...lead,
      router_tier: lead.router_tier,
      ...(normalized ?? {}),
      ...(opts?.projectPaused ? { pending_messages: 0 } : {}),
      open_tasks: lead.active_tasks,
      busy: status?.turn ?? null,
      busy_since: status?.turn_started_at ?? null,
      effective_grants: ledger.effectiveProjectGrants(projectId, lead.id),
      online_machines: onlineMachines,
      offline_reason: offlineReason,
      remote_notice: remoteNotice,
      remote_status_unknown: status?.remote_status_unknown === true,
      error: status?.error ?? null,
    };
  }

  function listProjectLeads(response: ServerResponse, projectId: string, includeRetired: boolean): void {
    const project = ledger.getProject(projectId);
    const projectPaused = project.paused_at !== null || project.archived_at !== null;
    const allTasks = ledger.listTasks({ projectId });
    const attentionCtx = buildAttentionContext(allTasks);
    const leads = ledger.listLeads(projectId, { includeDormant: true, includeRetired })
      .map((lead) => leadRuntimeView(projectId, lead, { allTasks, attentionCtx, projectPaused }));
    const router = session.status();
    const rootStatus = router.projects.find((each) => each.project_id === projectId && (each.lead_id ?? null) === null);
    const rootLoad = ledger.rootLoadSummary(projectId);
    const rootNormalized = scopeOwnerReadyAndWaiting(projectId, null, allTasks, attentionCtx);
    const root = {
      ...rootLoad,
      ...rootNormalized,
      ...(projectPaused ? { pending_messages: 0 } : {}),
      busy: rootStatus?.turn ?? null,
      busy_since: rootStatus?.turn_started_at ?? null,
      effective_grants: ledger.effectiveProjectGrants(projectId, null),
      error: rootStatus?.error ?? null,
    };
    sendJson(response, 200, { leads, root });
  }

  // The optional fields a lead create or update may carry, converted once: an empty string names
  // nothing, and a field the body does not have is left for the ledger to keep as it is.
  function leadFieldsOf(body: Record<string, unknown>) {
    return {
      ...(typeof body.placement_mode === 'string' ? { placement_mode: body.placement_mode as 'host' | 'machine' } : {}),
      ...(Array.isArray(body.placement_machines) ? { placement_machines: body.placement_machines as string[] } : {}),
      ...(typeof body.offline_policy === 'string' ? { offline_policy: body.offline_policy as 'queue' | 'fallback_host' } : {}),
      ...(typeof body.local_access === 'string' ? { local_access: body.local_access as 'readonly' | 'controller' } : {}),
      ...(body.router_account !== undefined ? { router_account: body.router_account === null || body.router_account === '' ? null : String(body.router_account) } : {}),
      ...(body.router_tier !== undefined ? { router_tier: body.router_tier === null || body.router_tier === '' ? null : String(body.router_tier) } : {}),
      ...(body.default_source_id !== undefined ? { default_source_id: body.default_source_id === null || body.default_source_id === '' ? null : String(body.default_source_id) } : {}),
      ...(body.default_machine_id !== undefined ? { default_machine_id: body.default_machine_id === null || body.default_machine_id === '' ? null : String(body.default_machine_id) } : {}),
      ...(body.default_pool_id !== undefined ? { default_pool_id: body.default_pool_id === null || body.default_pool_id === '' ? null : String(body.default_pool_id) } : {}),
      ...(Array.isArray(body.wiki_prefixes) ? { wiki_prefixes: body.wiki_prefixes as string[] } : {}),
      ...(body.grants_override !== undefined ? { grants_override: body.grants_override === null ? null : (body.grants_override as string[]) } : {}),
      ...(body.dormant_after_days !== undefined ? { dormant_after_days: body.dormant_after_days === null || body.dormant_after_days === '' ? null : Number(body.dormant_after_days) } : {}),
      ...(typeof body.pinned === 'boolean' ? { pinned: body.pinned } : {}),
    };
  }

  async function createProjectLead(request: IncomingMessage, response: ServerResponse, projectId: string): Promise<void> {
    requireSteady('新建分管负责人');
    const body = await readJson(request);
    const lead = ledger.createLead(projectId, {
      name: String(body.name ?? ''),
      charter: String(body.charter ?? ''),
      ...leadFieldsOf(body),
    }, { actor: CONSOLE_ACTOR });
    stream.publish('changed', {});
    sendJson(response, 201, { lead: leadRuntimeView(projectId, lead) });
  }

  async function updateProjectLead(request: IncomingMessage, response: ServerResponse, projectId: string, leadId: string): Promise<void> {
    requireSteady('修改分管负责人');
    const current = requireProjectLead(projectId, leadId);
    const body = await readJson(request);
    const lead = ledger.updateLead(leadId, {
      ...(typeof body.name === 'string' ? { name: body.name } : {}),
      ...(typeof body.charter === 'string' ? { charter: body.charter } : {}),
      ...leadFieldsOf(body),
    }, { actor: CONSOLE_ACTOR });
    stream.publish('changed', {});
    session.kick();
    sendJson(response, 200, { lead: leadRuntimeView(projectId, lead) });
  }

  function activateProjectLead(response: ServerResponse, projectId: string, leadId: string): void {
    requireSteady('唤醒分管负责人');
    requireProjectLead(projectId, leadId);
    const lead = ledger.activateLead(leadId, { actor: CONSOLE_ACTOR });
    stream.publish('changed', {});
    session.kick();
    sendJson(response, 200, { lead: leadRuntimeView(projectId, lead) });
  }

  function retryProjectLead(response: ServerResponse, projectId: string, leadId: string): void {
    requireSteady('重试分管负责人');
    const lead = requireProjectLead(projectId, leadId);
    if (lead.placement_mode !== 'machine' || lead.state !== 'active') {
      throw new HttpError(409, '只有正在使用的远程托管分管可以重试');
    }
    session.retryLead(projectId, leadId);
    sendJson(response, 200, { lead: leadRuntimeView(projectId, lead) });
  }

  // The owner's retry of one unfinished request (project-sessions §5.1). Never a blind replay: a
  // turn that committed anything is refused here, and the owner decides what to do with what
  // stands. The ledger does the whole state change in one transaction, and only the scope the
  // message belongs to is woken — here or on the machine that hosts it.
  function retryUnverifiedMessage(response: ServerResponse, projectId: string, messageId: string): void {
    requireSteady('重试未完成的消息');
    const message = ledger.getMessage(messageId);
    if (message.project_id !== projectId) throw new HttpError(404, '这条消息不属于这个项目');
    if (message.state !== 'unverified') throw new HttpError(409, '只有未核实完成的消息可以重试');
    const committed = ledger.listChanges({ messageId }).filter((change) => change.action !== 'message.reply');
    if (committed.length > 0) {
      throw new HttpError(409, `这一回合已经提交过 ${committed.length} 项操作，不能再重放；请按已提交的操作自行处理`);
    }
    ledger.reopenUnverified(messageId);
    const reopened = ledger.getMessage(messageId);
    stream.publish('message', reopened);
    stream.publish('changed', {});
    // Optional for a page that renders without a Host behind it: without the wake the message is
    // still taken up by the next poll, only not at once.
    session.retryMessage?.(projectId, reopened.lead_id ?? null);
    sendJson(response, 200, { message: reopened });
  }

  async function retireProjectLead(request: IncomingMessage, response: ServerResponse, projectId: string, leadId: string): Promise<void> {
    requireSteady('退役分管负责人');
    requireProjectLead(projectId, leadId);
    const body = await readJson(request).catch(() => ({}) as Record<string, unknown>);
    const result = ledger.retireLead(leadId, {
      ...(typeof body.reason === 'string' && body.reason.trim() ? { reason: body.reason.trim() } : {}),
      ...(typeof body.migrate_to_lead_id === 'string' && body.migrate_to_lead_id.trim() ? { migrateToLeadId: body.migrate_to_lead_id.trim() } : {}),
      ...(body.migrate_to_project === true ? { migrateToProject: true } : {}),
    }, { actor: CONSOLE_ACTOR });
    stream.publish('changed', {});
    sendJson(response, 200, {
      lead: leadRuntimeView(projectId, result.lead),
      migrated_tasks: result.migrated_tasks,
      unbound_triggers: result.unbound_triggers,
      unbound_inbound: result.unbound_inbound,
    });
  }

  async function revokeMergeProjectLead(response: ServerResponse, projectId: string, leadId: string): Promise<void> {
    requireSteady('撤回并归并分管负责人');
    requireProjectLead(projectId, leadId);
    const result = ledger.revokeLeadAndMerge(leadId, { actor: CONSOLE_ACTOR });
    stream.publish('changed', {});
    session.kick();
    sendJson(response, 200, {
      lead: leadRuntimeView(projectId, result.lead),
      migrated_tasks: result.migrated_tasks,
      migrated_messages: result.migrated_messages,
      unbound_triggers: result.unbound_triggers,
      unbound_inbound: result.unbound_inbound,
    });
  }

  // "新话题": the current segment becomes history; what is queued goes to the new one (§3).
  // The owner's pause of one project (project-sessions §5), in effect at once and apart from the
  // page's draft. The Router of a resumed project takes up what waited.
  async function pauseProject(request: IncomingMessage, response: ServerResponse, projectId: string): Promise<void> {
    const body = await readJson(request);
    if (typeof body.paused !== 'boolean') throw new InputError('要说明暂停（true）还是恢复（false）');
    requireSteady(body.paused ? '暂停项目' : '恢复项目');
    const project = ledger.setProjectPaused(projectId, body.paused, { actor: CONSOLE_ACTOR });
    session.kick();
    sendJson(response, 200, { project: shownProject(project) });
  }

  // Putting a project away, and taking it out again (project-sessions, "项目的生命周期"). Like
  // the pause it acts at once, apart from the page's draft; a restored project's Router takes up
  // what waited, and a pause it had before is still there.
  async function archiveProject(request: IncomingMessage, response: ServerResponse, projectId: string): Promise<void> {
    const body = await readJson(request);
    if (typeof body.archived !== 'boolean') throw new InputError('要说明归档（true）还是恢复（false）');
    requireSteady(body.archived ? '归档项目' : '恢复项目');
    const project = ledger.setProjectArchived(projectId, body.archived, { actor: CONSOLE_ACTOR });
    if (body.archived) {
      // Immediately release an idle Router process instead of waiting 30 minutes (`router.idleMs`)
      // so the project is immediately ready for deletion or cleanup.
      await session.releaseProject?.(projectId);
    } else {
      session.kick();
    }
    sendJson(response, 200, { project: shownProject(project) });
  }

  // A project that never left a record behind goes at any time; one with history goes once it
  // is archived and no round is still running — or immediately in one step when `force: true` is
  // explicitly confirmed (which archives, interrupts & releases the Router, stops/force-ends active
  // runs including ones stranded on offline nodes, and deletes the project without waiting 30 min).
  async function deleteProject(request: IncomingMessage, response: ServerResponse, projectId: string): Promise<void> {
    const body = await readJson(request);
    const confirmName = body.confirm_name;
    const force = body.force === true;
    if (confirmName !== undefined && typeof confirmName !== 'string') throw new InputError('confirm_name 要是字符串');
    requireSteady('删项目');
    if (force) {
      const existing = ledger.getProject(projectId);
      if (confirmName !== undefined && confirmName !== '' && existing.name !== confirmName) {
        throw new InputError(`确认删除要把项目名写全：${existing.name}`);
      }
      if (existing.archived_at === null) {
        ledger.setProjectArchived(projectId, true, { actor: CONSOLE_ACTOR });
      }
      await session.releaseProject?.(projectId, { interrupt: true });
      const activeRuns = ledger.listProjectActiveRuns(projectId);
      if (activeRuns.length > 0 && options.runner) {
        // Best-effort interrupt/abandon bounded by 2.5s so an offline/broken-network node never blocks deletion.
        const stopReason = '删除项目时由主人立即中止';
        const activeTaskIds = [...new Set(activeRuns.map((run) => run.task_id))];
        const stopSignals = Promise.allSettled([
          ...activeRuns.map(async run => options.runner!.interrupt(run, { actor: CONSOLE_ACTOR })),
          ...activeTaskIds.map(async id => options.runner!.abandon(id, stopReason, { actor: CONSOLE_ACTOR })),
        ]).then(results => {
          for (const result of results) {
            if (result.status === 'rejected') log(`删除项目时停止执行未确认：${String(result.reason)}`);
          }
        });
        let timer: NodeJS.Timeout | undefined;
        try {
          await Promise.race([stopSignals, new Promise<void>(resolve => {
            timer = setTimeout(() => { log('删除项目时等待停止确认超时'); resolve(); }, 2_500);
          })]);
        } finally {
          clearTimeout(timer);
        }
      }
      ledger.forceEndProjectRuns(projectId, '删除项目时由主人立即中止', { actor: CONSOLE_ACTOR });
    }
    ledger.deleteProject(projectId, confirmName, { actor: CONSOLE_ACTOR });
    // Housekeeping, not part of the answer: a sweep that cannot finish leaves the bytes for
    // the next pass, and must not turn a deletion that committed into a failed request.
    try {
      options.cleanupAfterProjectDelete?.();
    } catch (err) {
      log(`删除项目 ${projectId} 后清理磁盘上的副本失败：${String(err)}`);
    }
    sendJson(response, 200, { deleted: true, ...(force ? { forced: true } : {}) });
  }

  async function newTopic(request: IncomingMessage, response: ServerResponse, projectId: string): Promise<void> {
    requireSteady('开新话题');
    const body = await readJson(request).catch(() => ({}) as Record<string, unknown>);
    const leadId = typeof body.lead_id === 'string' && body.lead_id.trim() !== '' ? body.lead_id.trim() : null;
    if (leadId !== null) requireProjectLead(projectId, leadId);
    const segment = ledger.newTopic(projectId, { actor: CONSOLE_ACTOR }, leadId);
    session.kick();
    sendJson(response, 201, { segment: { id: segment.id, seq: segment.seq, state: segment.state, created_at: segment.created_at, closed_at: segment.closed_at } });
  }

  async function sideAskProject(request: IncomingMessage, response: ServerResponse, projectId: string): Promise<void> {
    if (!options.sideAsk) throw new HttpError(503, '当前服务未启用临时追问功能');
    const project = ledger.getProject(projectId);
    const body = await readJson(request) as Record<string, unknown>;
    const question = typeof body.question === 'string' ? body.question.trim() : '';
    if (!question) throw new InputError('问题不能为空');
    if (question.length > 4000) throw new InputError('临时追问内容过长（最多 4000 字符）');
    let quote: { source?: string; excerpt: string } | undefined;
    if (body.quote && typeof body.quote === 'object' && !Array.isArray(body.quote)) {
      const qObj = body.quote as Record<string, unknown>;
      const excerpt = typeof qObj.excerpt === 'string' ? qObj.excerpt.trim() : '';
      if (excerpt) {
        const source = typeof qObj.source === 'string' && qObj.source.trim() !== '' ? qObj.source.trim() : undefined;
        quote = source ? { source, excerpt: excerpt.slice(0, 2000) } : { excerpt: excerpt.slice(0, 2000) };
      }
    }
    const history: SideAskTurn[] = [];
    if (Array.isArray(body.history)) {
      for (const item of body.history.slice(-8)) {
        if (!item || typeof item !== 'object') continue;
        const role = (item as Record<string, unknown>).role;
        const text = (item as Record<string, unknown>).text;
        if ((role === 'user' || role === 'assistant') && typeof text === 'string' && text.trim() !== '') {
          history.push({ role, text: text.trim().slice(0, 2000) });
        }
      }
    }
    const locale = typeof body.locale === 'string' && body.locale.trim()
      ? normalizeLocale(body.locale)
      : normalizeLocale(options.settings.get('ui.locale'));
    const rawLeadId = typeof body.lead_id === 'string' && body.lead_id.trim() !== '' && body.lead_id !== 'root'
      ? body.lead_id.trim()
      : null;
    const segment = ledger.currentSegment(projectId, rawLeadId);
    const recentMessages = (segment
      ? ledger.listMessages({ segmentId: segment.id, limit: 12 })
      : ledger.listMessages({ projectId, leadId: rawLeadId, limit: 12 }))
      .map((msg) => ({ direction: msg.direction, text: msg.text, created_at: msg.created_at }));
    const recentTasks = ledger.listTasks({ projectId })
      .filter((t) => (rawLeadId === null ? true : t.lead_id === rawLeadId))
      .slice(0, 8)
      .map((t) => ({ id: t.id, title: t.title, state: t.state, summary: t.reason ?? null }));
    const result = await options.sideAsk(
      projectId,
      { projectName: project.name, recentMessages, recentTasks },
      { question, quote, history, locale },
    );
    sendJson(response, 200, result);
  }

  // ---- A project's triggers (docs/design/triggers.md §7). The definition is parsed by the ledger,
  // the same entrance the Router's tools go through. ----

  const broadcastGroupSummary = ({ id, channel, chat_id, chat_name, project_id, enabled, notify_events }: ImGroupBindingView) =>
    ({ id, channel, chat_id, chat_name, project_id, enabled, notify_events });

  function triggersOf(response: ServerResponse, projectId: string): void {
    const project = ledger.getProject(projectId);
    const leadNames = ledger.leadNamesById();
    const scheduledTasks = ledger.listTasks({ projectId, states: ['waiting_timer'] })
      .sort((a, b) => (a.wake_at ?? '').localeCompare(b.wake_at ?? '') || a.id.localeCompare(b.id))
      .map((task) => ({
        id: task.id,
        title: task.title,
        lead_id: task.lead_id ?? null,
        lead_name: task.lead_id ? (leadNames.get(task.lead_id) ?? null) : null,
        wake_at: task.wake_at,
        reason: task.reason,
        paused: project.paused_at !== null || project.archived_at !== null,
      }));
    sendJson(response, 200, {
      triggers: ledger.listTriggers(projectId),
      scheduled_tasks: scheduledTasks,
      leads: ledger.listLeads(projectId, { includeDormant: true, includeRetired: false }).map(({ id, name, state }) => ({ id, name, state })),
      // Its own rules' occurrences: inbound events delivered here are the inbound page's, not
      // this project's triggers' (§2.2, §7).
      recent: ledger.listTriggerFires({ projectId, ruleOnly: true, limit: RECENT_FIRES }),
      recent_total: ledger.countTriggerFires({ projectId, ruleOnly: true }),
      groups: ledger.listImGroupBindings(projectId).map(broadcastGroupSummary),
      // What a new cron rule's zone is unless one is chosen, and how dense a rule may be.
      zone: hostZone(),
      min_interval_ms: options.settings.get('triggers.minIntervalMs'),
    });
  }

  // ---- Inbound sources (§2.2): tycho-wide, so one page of its own, never inside a project. ----

  function inboundPage() {
    const publicUrl = options.publicUrl?.() || null;
    const proxyPort = options.reverseProxyPort?.() ?? reverseProxy.port();
    const reach = inboundReach(options.gateway?.().state ?? 'off', { reverseProxyPort: proxyPort, publicUrl });
    return {
      sources: ledger.listInboundSources(),
      recent: ledger.listTriggerFires({ sourceOnly: true, withPublicReply: true, limit: RECENT_FIRES }),
      recent_total: ledger.countTriggerFires({ sourceOnly: true }),
      recent_counts: ledger.countTriggerFiresBySource(),
      recent_by_source: ledger.listRecentTriggerFiresBySource({ limitPerSource: RECENT_FIRES, withPublicReply: true }),
      projects: ledger.listProjects().map(({ id, name }) => ({
        id,
        name,
        repos: repoUrlsOf(ledger.projectSources(id)),
        leads: ledger.listLeads(id, { includeDormant: true, includeRetired: false }).map((l) => ({ id: l.id, name: l.name, state: l.state })),
      })),
      groups: ledger.listImGroupBindings().map(broadcastGroupSummary),
      kinds: INBOUND_KINDS.map((kind) => ({ kind, label: INBOUND_KIND_LABELS[kind], about: INBOUND_KIND_ABOUT[kind] })),
      reach: { reach, reach_text: INBOUND_REACH_LABELS[reach], public_url: publicUrl },
    };
  }

  const inboundFields = ({ name, kind, project_ids, lead_routes, note, push_final, result_reply, broadcast_groups, broadcast_group_ids }: Record<string, unknown>) =>
    ({ name, kind, project_ids, lead_routes, note, push_final, result_reply, broadcast_groups, broadcast_group_ids });

  async function createInboundSource(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const body = await readJson(request);
    requireSteady('建入站来源');
    sendJson(response, 201, { source: ledger.createInboundSource(inboundFields(body), { actor: CONSOLE_ACTOR }) });
  }

  async function putInboundSource(request: IncomingMessage, response: ServerResponse, id: string): Promise<void> {
    const body = await readJson(request);
    requireSteady('改入站来源');
    sendJson(response, 200, { source: ledger.updateInboundSource(id, inboundFields(body), { actor: CONSOLE_ACTOR }) });
  }

  async function setInboundEnabled(request: IncomingMessage, response: ServerResponse, id: string): Promise<void> {
    const { enabled } = await readJson(request);
    if (typeof enabled !== 'boolean') throw new InputError('enabled 要是开或关');
    requireSteady(enabled ? '启用入站来源' : '停用入站来源');
    sendJson(response, 200, { source: ledger.setInboundEnabled(id, enabled, { actor: CONSOLE_ACTOR }) });
  }

  function deleteInboundSource(response: ServerResponse, id: string): void {
    requireSteady('删除入站来源');
    ledger.deleteInboundSource(id, { actor: CONSOLE_ACTOR });
    sendJson(response, 200, {});
  }

  // A source's key, first or new, shown once in this answer and never again (§2.2).
  function issueInboundKey(response: ServerResponse, id: string): void {
    requireSteady('领取入站来源的密钥');
    const { key_id: keyId, secret, source } = options.inbounds.issue(id, { actor: CONSOLE_ACTOR });
    sendJson(response, 201, { key_id: keyId, secret, source });
  }

  // An inbound request (§2.2): its signature is checked by the translator of the source's kind,
  // and the rest judged by the ledger's one acceptance. An event already accepted answers with
  // the same receipt; each event of a repository that matches several projects is its own.
  async function receiveInbound({ request, response, params: [id] }: Asked): Promise<void> {
    // Nothing from outside reaches a source that is gone or has no key in force: answered as a
    // path nobody serves, before a body is read at all.
    const source = options.ledger.getInboundSource(id!);
    if (!source || !source.ready) throw new HttpError(404, '没有这个接口');
    const body = await readBytes(request, MAX_INBOUND_BODY_BYTES);
    const header = (name: string): string | null => {
      const value = request.headers[name.toLowerCase()];
      return typeof value === 'string' ? value : null;
    };
    const result = options.inbounds.receive(id!, { header, body });
    // Nothing from outside reaches it: answered as a path nobody serves.
    if (result === undefined) throw new HttpError(404, '没有这个接口');
    if (result.status === 'ping') {
      sendJson(response, 200, { accepted: false, ping: true });
      return;
    }
    if (result.status === 'refused') {
      if (source.kind === 'github' && result.reason === 'no_project' && header('x-github-event') === 'push') {
        try {
          const payload = JSON.parse(new TextDecoder('utf-8').decode(body)) as { repository?: { full_name?: string }; ref?: string };
          const fullName = payload?.repository?.full_name;
          if (typeof fullName === 'string' && fullName.trim() !== '') {
            const synced = await ledger.skillSources.syncMatchingGithubPush(fullName, typeof payload.ref === 'string' ? payload.ref : null, { actor: 'inbound' });
            if (synced.length > 0) {
              skillsManifestCache.invalidate();
              stream.publish('changed', {});
              sendJson(response, 200, {
                accepted: true,
                skill_sources: synced.map((r) => ({ id: r.source.id, name: r.source.name, changed: r.changed, commit: r.commit, error: r.error ?? null })),
              });
              return;
            }
          }
        } catch {
          // Fall through to standard refusal if payload wasn't JSON.
        }
      }
      sendJson(response, REFUSAL_STATUS[result.reason], { error: result.text, reason: result.reason });
      return;
    }
    if (source.kind === 'github' && header('x-github-event') === 'push') {
      try {
        const payload = JSON.parse(new TextDecoder('utf-8').decode(body)) as { repository?: { full_name?: string }; ref?: string };
        const fullName = payload?.repository?.full_name;
        if (typeof fullName === 'string' && fullName.trim() !== '') {
          const synced = await ledger.skillSources.syncMatchingGithubPush(fullName, typeof payload.ref === 'string' ? payload.ref : null, { actor: 'inbound' });
          if (synced.some((r) => r.changed)) {
            skillsManifestCache.invalidate();
            stream.publish('changed', {});
          }
        }
      } catch {
        // Ignore non-JSON push bodies.
      }
    }
    for (const receipt of result.receipts) {
      if (receipt.status === 'accepted' && !receipt.duplicate && receipt.message_id !== null) {
        stream.publish('message', hydrateMessages([ledger.getMessage(receipt.message_id)])[0]);
        session.kick();
      }
    }
    const refused = result.receipts.filter((receipt) => receipt.status === 'refused');
    // Nothing of a request that reached any project was taken: answer with the first refusal, so a
    // caller retrying with the same event ids gets past a full queue or a rate.
    if (result.receipts.length > 0 && refused.length === result.receipts.length) {
      const first = refused[0]!;
      if (first.status === 'refused') {
        sendJson(response, REFUSAL_STATUS[first.reason], { error: first.text, reason: first.reason });
        return;
      }
    }
    sendJson(response, 200, { accepted: true, receipts: result.receipts });
  }

  function readInboundReceipt({ request, response, params: [sourceId, receiptId], url }: Asked): void {
    if (url.search) throw new HttpError(404, '没有这个接口');
    const result = options.inbounds.readReceipt(sourceId!, receiptId!, (name) => {
      const value = request.headers[name.toLowerCase()];
      return typeof value === 'string' ? value : null;
    });
    if (result === undefined) throw new HttpError(404, '没有这个接口');
    sendJson(response, 200, result);
  }

  const triggerFields = ({ name, instruction, source, schedule, event, missed, expires_at, push_final, broadcast_groups, broadcast_group_ids, lead_id,
    independent_review, review_focus, owner_accept_required }: Record<string, unknown>) =>
    ({ name, instruction, source, schedule, event, missed, expires_at, push_final, broadcast_groups, broadcast_group_ids, lead_id,
      independent_review, review_focus, owner_accept_required });

  async function createTrigger(request: IncomingMessage, response: ServerResponse, projectId: string): Promise<void> {
    const body = await readJson(request);
    requireSteady('建触发器');
    sendJson(response, 201, { trigger: ledger.createTrigger(projectId, triggerFields(body), { actor: CONSOLE_ACTOR }) });
  }

  async function putTrigger(request: IncomingMessage, response: ServerResponse, id: string): Promise<void> {
    const body = await readJson(request);
    requireSteady('改触发器');
    sendJson(response, 200, { trigger: ledger.updateTrigger(id, triggerFields(body), { actor: CONSOLE_ACTOR }) });
  }

  async function setTriggerEnabled(request: IncomingMessage, response: ServerResponse, id: string): Promise<void> {
    const { enabled } = await readJson(request);
    if (typeof enabled !== 'boolean') throw new InputError('enabled 要是开或关');
    requireSteady(enabled ? '启用触发器' : '停用触发器');
    sendJson(response, 200, { trigger: ledger.setTriggerEnabled(id, enabled, { actor: CONSOLE_ACTOR }) });
  }

  function deleteTrigger(response: ServerResponse, id: string): void {
    requireSteady('删除触发器');
    ledger.deleteTrigger(id, { actor: CONSOLE_ACTOR });
    sendJson(response, 200, {});
  }

  function listImGroups(response: ServerResponse): void {
    sendJson(response, 200, {
      bindings: ledger.listImGroupBindings(),
      discovered: ledger.listDiscoveredImGroups(),
      discovered_total: ledger.countDiscoveredImGroups(),
      projects: ledger.listProjects().map(({ id, name }) => ({ id, name })),
    });
  }

  function listProjectImGroups(response: ServerResponse, projectId: string): void {
    ledger.getProject(projectId);
    sendJson(response, 200, {
      bindings: ledger.listImGroupBindings(projectId),
      discovered: ledger.listDiscoveredImGroups(),
      discovered_total: ledger.countDiscoveredImGroups(),
    });
  }

  async function createImGroup(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const body = await readJson(request);
    requireSteady('绑定群聊');
    const group = ledger.createImGroupBinding(body as unknown as ImGroupBindingInput, { actor: CONSOLE_ACTOR });
    stream.publish('changed', {});
    sendJson(response, 201, { group });
  }

  async function putImGroup(request: IncomingMessage, response: ServerResponse, id: string): Promise<void> {
    const body = await readJson(request);
    requireSteady('修改群聊绑定');
    const group = ledger.updateImGroupBinding(id, body as unknown as ImGroupBindingPatch, { actor: CONSOLE_ACTOR });
    stream.publish('changed', {});
    sendJson(response, 200, { group });
  }

  function deleteImGroup(response: ServerResponse, id: string): void {
    requireSteady('解绑群聊');
    ledger.deleteImGroupBinding(id, { actor: CONSOLE_ACTOR });
    stream.publish('changed', {});
    sendJson(response, 200, { deleted: true });
  }

  // The owner gives waiting messages a project: these ones, all at once (§2).
  async function assignMessages(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const { ids, project_id: projectId } = await readJson(request);
    if (!Array.isArray(ids) || ids.some((each) => typeof each !== 'string')) throw new InputError('要说明是哪几条消息：ids');
    if (typeof projectId !== 'string' || projectId === '') throw new InputError('要说明归到哪个项目：project_id');
    const rows = ledger.assignMessages(ids as string[], projectId, { actor: CONSOLE_ACTOR });
    const hydrated = hydrateMessages(rows);
    for (const row of hydrated) stream.publish('message', row);
    session.kick();
    sendJson(response, 200, { messages: hydrated });
  }

  // The list and its mode at once, as one change: the two are one choice, and a half-applied
  // edit would be a combination nobody chose. The code directory goes with them: it is what
  // every Task of the project is handed.
  async function putProject(request: IncomingMessage, response: ServerResponse, id: string): Promise<void> {

    const body = await readJson(request);
    const names = (value: unknown, what: string): string[] => {
      if (!Array.isArray(value) || value.some((each) => typeof each !== 'string')) throw new InputError(`${what}要是一个清单`);
      return value as string[];
    };
    if (Object.hasOwn(body, 'accounts')) throw new InputError('项目允许的是登录（logins）：账号和机器自己的登录都在这一个清单里');
    // A list only when the owner edits one; with no mode, sending it chooses "only these"
    // (project-sessions §1). A mode alone switches and keeps the list.
    const logins = body.logins === undefined ? undefined : names(body.logins, '允许的登录');
    if (body.login_mode !== undefined && body.login_mode !== 'all' && body.login_mode !== 'selected') {
      throw new InputError('登录方式只有“全部登录”（all）和“只用所选”（selected）');
    }
    const loginMode = body.login_mode as LoginMode | undefined;
    // By registration (machine.uid), never by name: a name may mean another machine by now.
    const machines = body.machines === undefined ? undefined : names(body.machines, '允许的机器（登记号）');
    // Before the code sources are looked at: a service that cannot write must not do the work
    // of checking them either.
    requireSteady('改项目');
    if (body.code_dir !== undefined || body.repo !== undefined) throw new InputError('项目的代码来自 sources（仓库或机器上的文件夹）：code_dir 和 repo 不再使用');
    // The list as written; the ledger names each new item and refuses an id it does not hold.
    const sources = body.sources;
    if (body.spawn_machines !== undefined && typeof body.spawn_machines !== 'boolean') throw new InputError('“允许派生机器”要是开或关');
    if (body.grants !== undefined && (!Array.isArray(body.grants) || !body.grants.every((each) => typeof each === 'string'))) throw new InputError('授权要是一组名字：grants');
    if (body.name !== undefined && typeof body.name !== 'string') throw new InputError('项目名要是文字');
    if (body.category !== undefined && body.category !== null && typeof body.category !== 'string') throw new InputError('项目分类要是文字或 null');
    if (body.pinned !== undefined && typeof body.pinned !== 'boolean') throw new InputError('置顶状态要是开或关');
    let router: { account: string | null; tier: string | null } | undefined;
    if (body.router !== undefined) {
      const raw = body.router;
      if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) throw new InputError('负责人设置无效');
      const { account, tier } = raw as Record<string, unknown>;
      if (account !== null && (typeof account !== 'string' || account === '')) throw new InputError('请选择负责人账号');
      if (tier !== null && (typeof tier !== 'string' || !isTierId(tier))) throw new InputError('请选择有效的负责人档位');
      if (account !== null) {
        const held = options.logins.get(account);
        if (!held || !(options.accounts.canRoute?.(held.executor) ?? options.accounts.get(account)?.canRoute) ||
          (held.machine && held.machine !== ledger.hostMachine())) {
          throw new InputError('请选择支持负责人的账号或本机登录');
        }
        if (tier !== null && !resolveTier(tier, held)) throw new InputError('这个登录没有所选档位');
      }
      router = { account, tier };
    }
    let dispatchOrder: ProjectDispatchOrder | null | undefined;
    if (Object.hasOwn(body, 'dispatch_order') && body.dispatch_order !== undefined) {
      const raw = body.dispatch_order;
      if (raw === null) {
        dispatchOrder = null;
      } else {
        if (typeof raw !== 'object' || Array.isArray(raw)) {
          throw new InputError('派发顺序应为 null 或按档位给出的登录清单对象');
        }
        const parsed: ProjectDispatchOrder = {};
        for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
          if (!isTierId(key)) {
            throw new InputError(`派发顺序包含无效档位：${key}`);
          }
          if (value === undefined) continue;
          if (!Array.isArray(value) || value.some((each) => typeof each !== 'string')) {
            throw new InputError(`派发顺序的 ${key} 档位应为登录编号清单`);
          }
          parsed[key as TierId] = value as string[];
        }
        dispatchOrder = parsed;
      }
    }
    let dispatchSlots: DispatchSlotsConfig | null | undefined;
    if (Object.hasOwn(body, 'dispatch_slots') && body.dispatch_slots !== undefined) {
      const raw = body.dispatch_slots;
      if (raw === null) {
        dispatchSlots = null;
      } else {
        if (typeof raw !== 'object' || Array.isArray(raw)) {
          throw new InputError('派发槽位应为 null 或按档位给出的槽位配置对象');
        }
        for (const key of Object.keys(raw as Record<string, unknown>)) {
          if (!isTierId(key)) {
            throw new InputError(`派发槽位包含无效档位：${key}`);
          }
        }
        const normalized = normalizeDispatchSlotsConfig(raw);
        if (!normalized) {
          throw new InputError('派发槽位格式不正确');
        }
        dispatchSlots = normalized;
      }
    }
    // The ledger's own checks decide what a project may be pointed at and what it may be
    // called, so the tool and the console cannot come to different conclusions about it.
    ledger.transaction(() => {
      if (typeof body.name === 'string') ledger.setProjectName(id, body.name, { actor: CONSOLE_ACTOR });
      if (Object.hasOwn(body, 'category') && body.category !== undefined) ledger.setProjectCategory(id, body.category as string | null, { actor: CONSOLE_ACTOR });
      if (typeof body.pinned === 'boolean') ledger.setProjectPinned(id, body.pinned, { actor: CONSOLE_ACTOR });
      if (logins || loginMode) ledger.setProjectLogins(id, logins, { actor: CONSOLE_ACTOR }, loginMode);
      requireConfigVersion(body.dispatch_config_version, ledger.dispatchConfigVersion(id));
      if (dispatchSlots !== undefined) ledger.setProjectDispatchSlots(id, dispatchSlots, { actor: CONSOLE_ACTOR });
      else if (dispatchOrder !== undefined) ledger.setProjectDispatchOrder(id, dispatchOrder, { actor: CONSOLE_ACTOR });
      if (machines) ledger.setProjectMachines(id, machines, { actor: CONSOLE_ACTOR });
      if (sources !== undefined) ledger.setProjectSources(id, sources, { actor: CONSOLE_ACTOR });
      if (typeof body.spawn_machines === 'boolean') ledger.setProjectSpawnMachines(id, body.spawn_machines, { actor: CONSOLE_ACTOR });
      if (Array.isArray(body.grants)) ledger.setProjectGrants(id, body.grants as string[], { actor: CONSOLE_ACTOR });
      if (router) ledger.setProjectRouter(id, router.account, router.tier, { actor: CONSOLE_ACTOR });
    });
    if (router) session.kick();
    sendJson(response, 200, { project: shownProject(ledger.getProject(id)) });
  }

  async function renameProjectCategory(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const body = await readJson(request);
    if (typeof body.from !== 'string' || body.from.trim() === '') throw new InputError('要说明原分类名：from');
    if (body.to !== undefined && body.to !== null && typeof body.to !== 'string') throw new InputError('目标分类名要是文字或 null');
    requireSteady('修改项目分类');
    const updated = ledger.renameProjectCategory(body.from, (body.to ?? null) as string | null, { actor: CONSOLE_ACTOR });
    const projects = ledger.listProjects().map((project) => shownProject(project));
    sendJson(response, 200, { updated, projects });
  }

  async function reorderProjects(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const body = await readJson(request);
    if (!Array.isArray(body.project_ids) || body.project_ids.some((each: unknown) => typeof each !== 'string')) {
      throw new InputError('project_ids 要是项目编号数组');
    }
    requireSteady('调整项目顺序');
    const updated = ledger.reorderProjects(body.project_ids as string[], { actor: CONSOLE_ACTOR });
    const projects = ledger.listProjects().map((project) => shownProject(project));
    sendJson(response, 200, { updated, projects });
  }

  function accountId(encoded: string): string {
    try {
      return decodeURIComponent(encoded);
    } catch {
      throw new InputError('账号编号不合法');
    }
  }

  // A page may hand an account's login only where the executor declares a way that has the
  // owner type the secret (an API key, a line and its key). A login obtained by a login session
  // this host runs, or one that belongs to a machine, reaches the ledger through that way alone
  // and never through an account form (docs/design/native-login.md §5): so for those executors
  // there is no account to make here, and no new credential to set. The check is at this
  // boundary and not deeper because the login window writes an account through the same store.
  function checkLoginHandedByPage(executor: string): void {
    // The executor comes from the request body: a name like "constructor" or "__proto__" must
    // read as one nobody declared, not as whatever the object's prototype holds there.
    const declared = Object.hasOwn(options.accounts.accountLogins(), executor) ? options.accounts.accountLogins()[executor]! : [];
    if (!takesTypedLogin(declared)) throw new InputError(typedLoginRefusal(executor));
  }

  function checkTypedSecretValue(value: unknown): void {
    if (typeof value === 'string' && (isCodexOAuthSecret(value) || isCodexOAuthLease(value))) {
      throw new InputError('授权令牌由登录流程自动保存，不能直接粘贴到密钥框里');
    }
  }

  async function putAccount(request: IncomingMessage, response: ServerResponse, id?: string): Promise<void> {
    const body = await readJson(request);
    const input: AccountInput = {};
    for (const [name, value] of Object.entries(body)) {
      if (name === "config_version") continue;
      const field = Object.hasOwn(ACCOUNT_FIELDS, name) ? ACCOUNT_FIELDS[name] : undefined;
      if (!field) throw new InputError(`账号没有 ${name} 这一项`);
      input[field] = value;
    }
    requireSteady('改账号');
    const existing = id === undefined ? undefined : options.accounts.get(id);
    if (id !== undefined && !existing) throw new InputError(`账号不存在：${id}`);
    // A new account here is one whose login is typed in this write; an existing account keeps
    // its login unless this write brings another one.
    const named = typeof input.executor === 'string' && input.executor !== '' ? input.executor : undefined;
    if (!absent(input.credential)) checkTypedSecretValue(input.credential);
    if (id === undefined) {
      if (named !== undefined) checkLoginHandedByPage(named);
    } else {
      const executor = named ?? existing!.executor;
      if (!absent(input.credential)) {
        checkLoginHandedByPage(executor);
        if (existing!.signedIn === true) throw new InputError('这个账号是通过授权登录的，不能直接填密钥；请点“重新登录”');
      }
    }
    // A name is not required to make an account: one with no name gets the ledger's default
    // (service/ledger.ts), and the answer carries the name it ended up with. An edit with no
    // name keeps the one it has (service/accounts.ts).
    if (id !== undefined) requireConfigVersion(body.config_version, ledger.loginConfigVersion(id));
    const { account, created } = options.accounts.put({ ...input, ...(id === undefined ? {} : { id }) }, { actor: CONSOLE_ACTOR });
    // Asked for before the answer goes out, and never waited on: saving an account must not
    // sit on a machine or a network round trip, and the page shows the query on its way
    // rather than an older list as if it were this moment's.
    askModels(account);
    if (created) askQuota(account.id);
    sendJson(response, created ? 201 : 200, { account: accountView(account), created });
  }

  // The projects the login was allowed by, and what each has left after it goes: the answer
  // names them, and the same list is in the confirmation body when there is one
  // (docs/design/native-login.md §2).
  function deleteAccount(response: ServerResponse, id: string, confirmed: boolean): void {
    requireSteady('删账号');
    const { projects } = options.accounts.remove(id, { actor: CONSOLE_ACTOR }, { confirmed });
    sendJson(response, 200, { deleted: true, projects });
  }

  // Replacing the login of an account that is one and its key: a new API key, or a new key for
  // a line. An account whose login tycho keeps only as the login window's own has no such
  // route — signing in again is how its credential is replaced (docs/design/native-login.md §5).
  async function setAccountCredential(request: IncomingMessage, response: ServerResponse, id: string): Promise<void> {
    const { value } = await readJson(request);
    requireSteady('换账号的密钥');
    const account = options.accounts.get(id);
    if (!account) throw new InputError(`账号不存在：${id}`);
    checkLoginHandedByPage(account.executor);
    if (account.signedIn === true) throw new InputError('这个账号是通过授权登录的，不能直接填密钥；请点“重新登录”');
    checkTypedSecretValue(value);
    options.accounts.setCredential(id, value, { actor: CONSOLE_ACTOR });
    // A token is what the account's own list is asked with, so it is asked again: like a
    // save, on its way while the answer goes out.
    askModels(options.accounts.get(id)!);
    sendJson(response, 200, { account: accountView(options.accounts.get(id)!) });
  }

  // A Claude login from the console (docs/design/native-login.md §二). The answers carry the
  // session's state and, while the owner is to open it, the whole authorization address; the
  // code and the token never come back out.
  function claudeLogin(): NonNullable<HttpOptions['claudeLogin']> {
    if (!options.claudeLogin) throw new InputError('这个服务不能在控制台登录 Claude');
    return options.claudeLogin;
  }

  function codexLogin(): NonNullable<HttpOptions['codexLogin']> {
    if (!options.codexLogin) throw new InputError('这个服务不能在控制台登录 Codex');
    return options.codexLogin;
  }

  function signIns(): NonNullable<HttpOptions['signIns']> {
    if (!options.signIns) throw new InputError('这个服务不能在机器上发起登录');
    return options.signIns;
  }

  async function startSignIn(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const { machine, executor, machine_uid } = await readJson(request);
    requireSteady('在机器上登录');
    sendJson(response, 201, { sign_in: signIns().start(machine, executor, machine_uid) });
  }

  async function submitSignInCode(request: IncomingMessage, response: ServerResponse, id: string): Promise<void> {
    const { code } = await readJson(request);
    requireSteady('提交登录授权码');
    sendJson(response, 200, { sign_in: signInOr404(await signIns().submitCode(id, code)) });
  }

  function signInOr404(view: ReturnType<NonNullable<HttpOptions['signIns']>['get']>): NonNullable<typeof view> {
    if (view === undefined) throw new HttpError(404, '没有这次登录（可能已经过期，或服务重启过）');
    return view;
  }

  async function startClaudeLogin(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const { account, mode } = await readJson(request);
    requireSteady('登录账号');
    sendJson(response, 201, { login: claudeLogin().start(account, mode, { actor: CONSOLE_ACTOR }) });
  }

  async function submitClaudeCode(request: IncomingMessage, response: ServerResponse, id: string): Promise<void> {
    const { code } = await readJson(request);
    requireSteady('登录账号');
    sendJson(response, 200, { login: claudeLogin().submit(id, code) });
  }

  // A new account's tiers and limits, as the account form writes them; the executor and the
  // token are the login's.
  async function saveClaudeLogin(request: IncomingMessage, response: ServerResponse, id: string): Promise<void> {
    const body = await readJson(request);
    const input: AccountInput = {};
    for (const [name, value] of Object.entries(body)) {
      const field = Object.hasOwn(ACCOUNT_FIELDS, name) ? ACCOUNT_FIELDS[name] : undefined;
      if (!field || field === 'credential' || field === 'executor' || field === 'name') throw new InputError(`登录后建账号没有 ${name} 这一项`);
      input[field] = value;
    }
    requireSteady('建账号');
    const { login, account } = claudeLogin().save(id, input, { actor: CONSOLE_ACTOR });
    options.models?.reschedule();
    askQuota(account.id);
    sendJson(response, 201, { login, account: accountView(options.accounts.get(account.id)!) });
  }

  async function startCodexLogin(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const { account, mode } = await readJson(request);
    requireSteady('登录账号');
    sendJson(response, 201, { login: codexLogin().start(account, mode, { actor: CONSOLE_ACTOR }) });
  }

  async function saveCodexLogin(request: IncomingMessage, response: ServerResponse, id: string): Promise<void> {
    const body = await readJson(request);
    const input: AccountInput = {};
    for (const [name, value] of Object.entries(body)) {
      const field = Object.hasOwn(ACCOUNT_FIELDS, name) ? ACCOUNT_FIELDS[name] : undefined;
      if (!field || field === 'credential' || field === 'executor' || field === 'name') throw new InputError(`登录后建账号没有 ${name} 这一项`);
      input[field] = value;
    }
    requireSteady('建账号');
    const { login, account } = codexLogin().save(id, input, { actor: CONSOLE_ACTOR });
    options.models?.reschedule();
    askQuota(account.id);
    sendJson(response, 201, { login, account: accountView(options.accounts.get(account.id)!) });
  }

  // Asked in the background, where the answer is not something anyone is waiting for: the
  // pages read the list again by themselves, and it says when it was read.
  function askModels(account: Login): void {
    const asked = options.models?.refresh(account);
    if (!asked) return;
    void asked
      .then((result) => {
        if (!result.ok) log(`${loginName(account)} 的模型列表没读到：${result.reason}`);
      })
      .catch((err: unknown) => log(`${loginName(account)} 的模型列表查询失败：${String(err)}`));
  }

  // A new account's quota, asked once it exists, so the account page shows its windows without
  // waiting for the usage page to be opened. The same rule as that page's: an account that
  // cannot be asked, or whose figures are fresh, is left alone, and the owner's setting that
  // turns stale reads off turns this off too. Never waited on: a read is a turn of the executor.
  function askQuota(id: string): void {
    const account = options.accounts.get(id);
    if (account) options.quota?.readStale([account]);
  }

  // The owner's "try now" for an account that rests after a used-up quota.
  function retryAccount(response: ServerResponse, id: string): void {
    requireSteady('让账号现在就试');
    ledger.endRest(id, { actor: CONSOLE_ACTOR });
    sendJson(response, 200, { account: accountView(options.accounts.get(id)!) });
  }

  function ownLogin(id: string): Login & { machine: string } {
    const login = options.logins.get(id);
    if (!login || login.machine === undefined) throw new InputError(`机器自己的登录不存在：${id}`);
    return login as Login & { machine: string };
  }

  async function putMachineLogin(request: IncomingMessage, response: ServerResponse, target: { id: string } | { uid: string; executor: string }): Promise<void> {
    const body = await readJson(request);
    const input: LoginSettingsInput = {};
    for (const [name, value] of Object.entries(body)) {
      if (name === "config_version") continue;
      const field = Object.hasOwn(MACHINE_LOGIN_FIELDS, name) ? MACHINE_LOGIN_FIELDS[name] : undefined;
      if (!field) throw new InputError(`机器自己的登录没有 ${name} 这一项`);
      input[field] = value;
    }
    requireSteady('改机器自己的登录');
    // Resolve after reading the body: a page bound to an old registration or deleted login
    // cannot change a new namesake, even if it was replaced while the request arrived.
    const held = 'id' in target ? ownLogin(target.id) : undefined;
    const machine = 'uid' in target
      ? ledger.listMachines().find((machine) => machine.uid === target.uid)
      : ledger.getMachine(held!.machine);
    if (!machine) throw new InputError(`机器登记不存在：${'uid' in target ? target.uid : target.id}`);
    if (machine.poolId !== undefined) {
      throw new InputError(`算力池节点 ${machine.id}（所属池 ${machine.poolId}）使用池级虚拟登录，不能创建单机登录`);
    }
    const machineId = machine.id;
    const executor = 'executor' in target ? target.executor : held!.executor;
    // Whether the machine's executor is set up here yet is the ledger's to answer: an owner
    // write creates the login when it is not there and replaces it when it is — the values
    // written are the owner's, over whatever the host adopted from the machine's report.
    const current = ledger.getMachineLogin(machineId, executor);
    requireConfigVersion(body.config_version, current ? ledger.loginConfigVersion(current.id) : undefined);
    const { created } = options.logins.putMachineLogin(machineId, executor, input, { actor: CONSOLE_ACTOR });
    sendJson(response, created ? 201 : 200, { machine: machineView(ledger.getMachine(machineId)!), created });
  }

  // Batch-sync shared settings (tiers, permission mode, timeout, concurrency) across all machine
  // logins belonging to one logical executor group, keeping OAuth authorization local per host
  // while unifying configuration management into a single action.
  async function putMachineLoginsBatch(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const body = await readJson(request);
    const rawIds = body.login_ids;
    if (!Array.isArray(rawIds) || rawIds.length === 0 || rawIds.some((id) => typeof id !== 'string' || !id.trim())) {
      throw new InputError('至少要选择一个要同步的机器登录');
    }
    const ids = [...new Set(rawIds.map((id) => (id as string).trim()))];
    const input: LoginSettingsInput = {};
    for (const [name, value] of Object.entries(body)) {
      if (name === 'login_ids') continue;
      const field = Object.hasOwn(MACHINE_LOGIN_FIELDS, name) ? MACHINE_LOGIN_FIELDS[name] : undefined;
      if (!field) throw new InputError(`机器自己的登录没有 ${name} 这一项`);
      input[field] = value;
    }
    requireSteady('批量同步逻辑账号配置');
    const targets = ids.map((id) => ownLogin(id));
    const executor = targets[0]!.executor;
    if (targets.some((each) => each.executor !== executor)) {
      throw new InputError('批量同步的登录必须属于同一个执行器');
    }
    const updatedMachines = new Map<string, ReturnType<typeof machineView>>();
    for (const target of targets) {
      options.logins.putMachineLogin(target.machine, target.executor, input, { actor: CONSOLE_ACTOR });
      const latest = ledger.getMachine(target.machine);
      if (latest) updatedMachines.set(latest.id, machineView(latest));
    }
    sendJson(response, 200, { machines: [...updatedMachines.values()], count: targets.length });
  }

  function deleteMachineLogin(response: ServerResponse, id: string): void {
    requireSteady('删机器自己的登录');
    const login = ownLogin(id);
    const { projects } = options.logins.removeMachineLogin(login.machine, login.executor, { actor: CONSOLE_ACTOR });
    sendJson(response, 200, { deleted: true, projects });
  }

  function retryMachineLogin(response: ServerResponse, id: string): void {
    requireSteady('让登录现在就试');
    if (parsePoolLoginId(id)) {
      const poolLogin = typeof ledger.listPoolLocalLogins === 'function'
        ? ledger.listPoolLocalLogins().find((each) => each.id === id)
        : undefined;
      if (!poolLogin) throw new InputError(`算力池登录不存在：${id}`);
      ledger.endRest(poolLogin.id, { actor: CONSOLE_ACTOR });
      sendJson(response, 200, { pool_login: poolLoginView(poolLogin) });
      return;
    }
    const login = ownLogin(id);
    ledger.endRest(login.id, { actor: CONSOLE_ACTOR });
    sendJson(response, 200, { machine: machineView(ledger.getMachine(login.machine)!) });
  }

  // The owner is waiting on this one, so the model list is asked along with the machine: the
  // same answer the page would otherwise have to come back for. A query that fails is said
  // beside the machine's own answer, and the list stays what it was. One machine is asked
  // (accounts-machines-decoupled "控制台"); with none to ask, the answer says so.
  // What a line serves, asked while the owner is writing it, with the key typed in the form.
  // Nothing is kept: the answer only fills the form, and saving is what makes it an account's.
  // A key the service keeps never goes out this way: the line here is the request's, and an
  // account's own is asked by its connection test, with the line it has.
  async function readLineModels(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const { executor, provider, key } = await readJson(request);
    if (typeof executor !== 'string') throw new InputError('要说是哪个执行器的线路');
    const line = options.accounts.checkLine(executor, provider);
    if (key !== undefined && key !== null && (typeof key !== 'string' || /[\s\0]/.test(key))) throw new InputError('密钥应为一段不含空白的文字');
    const secret = typeof key === 'string' && key !== '' ? key : undefined;
    if (!options.models?.readLine) throw new HttpError(503, '模型查询不可用');
    const answer = await options.models.readLine(executor, line, secret);
    sendJson(response, 200, answer.ok ? { models: answer.models, at: answer.at } : { models: [], reason: answer.reason });
  }

  async function checkAccount(response: ServerResponse, id: string): Promise<void> {
    const account = options.accounts.get(id);
    if (!account) throw new InputError(`账号不存在：${id}`);
    if (!options.runner) throw new HttpError(503, '执行服务不可用');
    const [machine, models] = await Promise.all([
      options.runner.check(account),
      options.models?.refresh(account) ?? Promise.resolve(undefined),
    ]);
    sendJson(response, 200, {
      account_id: id,
      machine,
      ...(machine === null ? { unchecked: `没有在线、装了 ${account.executor} 的机器，这次没有问机器` } : {}),
      models: options.models?.state(id) ?? { list: [], at: null, refreshing: false },
      ...(models === undefined || models.ok ? {} : { models_failure: models.reason }),
    });
  }


  // The models a machine's own login may use are that machine's to report (nodes.md §1.2):
  // its list with the moment it was read there, or why there is none. Nothing of the ledger's
  // and nothing asked from here: the same for a login the owner has not set up yet, which is
  // when its tiers are first filled in.
  function machineModels(machine: MachineRecord, reported: NodeExecutorStatus | null, at: string | null) {
    if (reported?.models) return { list: reported.models.list, at, refreshing: false, reason: reported.models.error ?? null };
    // Asked of nothing it could not run: not installed there, or a version this program's
    // commands do not work on. Only then is a silent client an old one.
    const reason = !options.nodes.connected(machine.id) ? modelText.machineOffline
      : reported === null ? modelText.machineNoExecutor
      : !reported.installed ? modelText.machineNotInstalled
      : reported.unusable !== undefined ? reported.unusable
      // Its version could not be read, and so nothing else was asked: the machine said why.
      : reported.version === null && reported.error !== undefined ? reported.error
      : modelText.machineSilent;
    return { list: [], at: null, refreshing: false, reason };
  }

  function managedCredentials() {
    const result = new Map<string, 'set' | 'missing' | 'rejected'>();
    for (const account of options.accounts.list()) {
      const state = account.credential ?? 'set';
      const previous = result.get(account.executor);
      if (!previous || state === 'set' || (previous === 'missing' && state === 'rejected')) result.set(account.executor, state);
    }
    return result;
  }

  interface MachineFleetBatch {
    managedCredentials: ReturnType<typeof managedCredentials>;
    roundsByMachine?: ReadonlyMap<string, { active: number; unread: number }>;
    lastActivityByMachine?: ReadonlyMap<string, string | null>;
    unfinishedTasksByMachine?: ReadonlyMap<string, UnfinishedTaskRef[]>;
    retainedByUid?: ReadonlyMap<string, MachineRetainedFact>;
    activeRunsByLogin?: ReadonlyMap<string, number>;
    queued?: ReadonlyMap<string, number>;
    allMachineLogins?: readonly Login[];
    loginAliases?: Readonly<Record<string, string>>;
  }

  function batchMachineFleet(): MachineFleetBatch {
    return {
      managedCredentials: managedCredentials(),
      roundsByMachine: typeof ledger.roundsByMachine === 'function' ? ledger.roundsByMachine() : undefined,
      lastActivityByMachine: typeof ledger.nodePools?.lastActivityByMachine === 'function' ? ledger.nodePools.lastActivityByMachine() : undefined,
      unfinishedTasksByMachine: typeof ledger.nodePools?.unfinishedTasksByMachine === 'function' ? ledger.nodePools.unfinishedTasksByMachine() : undefined,
      retainedByUid: typeof ledger.retainedMachinesByUid === 'function' ? ledger.retainedMachinesByUid() : undefined,
      activeRunsByLogin: typeof ledger.activeRunsByLogin === 'function' ? ledger.activeRunsByLogin() : undefined,
      queued: queuedByLogin(),
      allMachineLogins: options.logins.machineLogins(),
      loginAliases: typeof ledger.loginAliases === 'function' ? ledger.loginAliases() : {},
    };
  }

  // A machine's own login of one executor as the machines page shows it: what the machine
  // last said about being signed in and about its models, the owner's settings for it when
  // there are any, and what the service has learned using it.
  // `reported` is what the machine said of this executor, null when it said nothing of it;
  // `at` is when it said so.
  function machineLoginView(
    machine: MachineRecord,
    executor: string,
    reported: NodeExecutorStatus | null,
    at: string | null,
    batch?: MachineFleetBatch,
  ) {
    const signedIn = reported?.installed ? reported.logged_in : null;
    const held = (batch?.allMachineLogins ?? options.logins.machineLogins()).find((login) => login.machine === machine.id && login.executor === executor);
    const id = held?.id ?? null;
    const now = (options.now ?? Date.now)();
    const state = id === null ? undefined : ledger.loginState(id);
    const identity = reported?.installed === false || signedIn === false ? undefined
      : id === null ? reported?.identity : state?.identity;
    const aliases = batch?.loginAliases ?? (typeof ledger.loginAliases === 'function' ? ledger.loginAliases() : {});
    return {
      id, name: `${machine.id}/${executor}`, kind: 'machine' as const, machine: machine.id, executor, signed_in: signedIn,
      display_name: id ? aliases[id] ?? null : null,
      account_label: identity?.accountLabel ?? null,
      plan_label: identity?.planLabel ?? null,
      route_label: identity?.routeLabel ?? null,
      routes: identity?.routes ?? [],
      configured: held !== undefined,
      can_route: (options.accounts.canRoute?.(executor) ?? false) && machine.id === ledger.hostMachine(),
      router_reason: machine.id !== ledger.hostMachine() ? '不在主机上' : null,
      ...(held ? { ...tierView(held), config_version: ledger.loginConfigVersion(held.id) } : { tiers: {} }),
      permission_mode: held?.permissionMode ?? null,
      timeout_ms: held?.timeoutMs ?? null,
      max_runs: held?.maxRuns ?? null,
      status: held === undefined ? { active_runs: 0, max_runs: null, rest: null, usage: [] } : loginStatus(ledger, held, now, batch?.activeRunsByLogin),
      models: machineModels(machine, reported, at),
      queued_tasks: held === undefined ? 0 : (batch?.queued ?? queuedByLogin()).get(held.id) ?? 0,
      // The two facts dispatch goes by, from the one place each is judged: whether its
      // executor refused it under a round, and whether its machine's word lets it work there.
      refused: loginRefused(state, null),
      usable_here: ownLoginHere(reported),
    };
  }

  function memberVersion(machine: MachineRecord) {
    return poolMemberVersion({
      connected: options.nodes.connected(machine.id), left_at: machine.leftAt, drain_at: machine.drainAt,
      release: options.nodes.reportedRelease(machine.id), auto_update: options.nodes.reportedAutoUpdate?.(machine.id),
      protocol_mismatch: options.nodes.refusesProtocol?.(machine.id) ?? false,
    }, options.releases.version);
  }

  const presentProviderDiagnostic = (diag: PoolProviderDiagnostic) => ({
    status: diag.status,
    configured: diag.configured,
    supported: diag.supported,
    kind: diag.summary.kind,
    has_secret: diag.summary.hasSecret,
    config_keys: [...diag.summary.configKeys],
    capabilities: diag.capabilities,
    reason: diag.reason,
  });

  const presentComputeOperation = (op: ComputeOperationRecord) => ({
    id: op.id,
    pool_id: op.poolId,
    resource_uid: op.resourceUid,
    expected_revision: op.expectedRevision,
    action: op.action,
    state: op.state,
    intent_hash: op.intentHash,
    provider_op_ref: op.providerOpRef ?? null,
    reason: op.reason ?? null,
    next_at: op.nextAt ?? null,
    created_at: op.createdAt,
    updated_at: op.updatedAt,
  });

  const presentComputeInstance = (view: ComputeInstanceView, parkEligibility?: ParkEligibility | null) => ({
    pool_id: view.instance.poolId,
    resource_uid: view.instance.resourceUid,
    machine_uid: view.instance.machineUid,
    state: view.instance.state,
    revision: view.instance.revision,
    last_idle_at: view.instance.lastIdleAt,
    observed_at: view.instance.observedAt,
    needs_verification: view.instance.needsVerification,
    verification_reason: view.instance.verificationReason ?? null,
    provider_configured: view.providerConfigured,
    open_operation: view.openOperation ? presentComputeOperation(view.openOperation) : null,
    ...(parkEligibility === undefined
      ? {}
      : {
          park_eligibility: parkEligibility === null
            ? null
            : {
                eligible: parkEligibility.eligible,
                blocks: [...parkEligibility.blocks],
                idle_ms: parkEligibility.idleMs,
                required_idle_ms: parkEligibility.requiredIdleMs,
              },
        }),
  });

  // What a park or a wake answers with, whatever the pool's own shape is: the operation it
  // recorded, the instance as it now stands (the stored view, or the one the handle carries when
  // the pool has not listed it yet), and whether this call was a replay or merged into an open one.
  const presentComputeHandle = (
    handle: ComputeOpHandle,
    poolId: string,
  ) => {
    const view = ledger.computePool.getInstance(handle.instance.resourceUid);
    return {
      operation: presentComputeOperation(handle.operation),
      instance: view
        ? presentComputeInstance(view)
        : presentComputeInstance({
            instance: handle.instance,
            providerConfigured: ledger.computePool.providerConfigured(poolId),
            openOperation: null,
          }),
      replayed: handle.replayed,
      merged: handle.merged,
    };
  };

  const computePoolSummaryOf = (
    poolId: string,
    instances?: readonly ComputeInstanceView[],
    openOps?: readonly ComputeOperationRecord[],
  ) => {
    const poolInstances = instances
      ? instances.filter((entry) => entry.instance.poolId === poolId)
      : (typeof ledger.computePool?.listInstances === 'function' ? ledger.computePool.listInstances(poolId) : []);
    const poolOpenOps = openOps
      ? openOps.filter((op) => op.poolId === poolId)
      : (typeof ledger.computePool?.listOperations === 'function'
          ? ledger.computePool.listOperations({ poolId, openOnly: true })
          : []);
    let active = 0;
    let parked = 0;
    let destroyed = 0;
    let unknown = 0;
    let needsVerification = 0;
    for (const entry of poolInstances) {
      if (entry.instance.state === 'active') active += 1;
      else if (entry.instance.state === 'parked') parked += 1;
      else if (entry.instance.state === 'destroyed') destroyed += 1;
      else unknown += 1;
      if (entry.instance.needsVerification) needsVerification += 1;
    }
    return {
      instances: poolInstances.length,
      active,
      parked,
      destroyed,
      unknown,
      needs_verification: needsVerification,
      open_operations: poolOpenOps.length,
    };
  };

  const buildPoolView = (
    pool: ReturnType<NonNullable<Ledger['nodePools']>['listPools']>[number],
    allMachines: readonly MachineRecord[] = options.machines.list(),
    roundsByMachine?: ReadonlyMap<string, { active: number; unread: number }>,
    versionOfMember = memberVersion,
    computeBatch?: {
      providerByPool?: ReadonlyMap<string, PoolProviderDiagnostic>;
      instances?: readonly ComputeInstanceView[];
      openOps?: readonly ComputeOperationRecord[];
    },
  ) => {
    const members = allMachines.filter((m) => m.poolId === pool.id && m.leftAt === undefined);
    const online = members.filter((m) => options.nodes.connected(m.id) && m.drainAt === undefined);
    const busy = online.filter((m) => (roundsByMachine ? (roundsByMachine.get(m.id)?.active ?? 0) : ledger.roundsOn(m.id).active) > 0);
    const providerDiag = computeBatch?.providerByPool?.get(pool.id)
      ?? (typeof ledger.describePoolProvider === 'function'
        ? ledger.describePoolProvider(pool.id)
        : inspectPoolProvider(null));
    return {
      id: pool.id,
      name: pool.name,
      description: pool.description,
      project_ids: pool.projectIds,
      max_nodes: pool.maxNodes,
      trust_local_executors: pool.trustLocalExecutors,
      tier_defaults: pool.tierDefaults,
      token_prefix: pool.tokenPrefix,
      token_expires_at: pool.tokenExpiresAt,
      has_token: pool.hasToken,
      created_at: pool.createdAt,
      updated_at: pool.updatedAt,
      ...poolVersionCounts(members.map(versionOfMember)),
      total_nodes: members.length,
      online_nodes: online.length,
      idle_nodes: online.length - busy.length,
      busy_nodes: busy.length,
      queued_tasks: ledger.nodePools.queuedTasksForPool(pool.id),
      provider: presentProviderDiagnostic(providerDiag),
      compute: computePoolSummaryOf(pool.id, computeBatch?.instances, computeBatch?.openOps),
    };
  };

  const machineView = (machine: MachineRecord, batch?: MachineFleetBatch) => {
    // What the machine last said was running on it, counted as what it is: the rounds with a
    // process, and the ones it could not read. The rounds it merely holds are neither (§4.3).
    const runs = options.nodes.reportedRuns(machine.id);
    // And what it last read from its own executors: a fact about that machine and the user it
    // runs as, never an account (nodes.md §1.2). Null until it has said.
    const reported = options.nodes.reportedExecutors(machine.id);
    // Each read by this host's own declarations: whether it offers read-only, and whether its
    // version is one this host's commands work on.
    const executors = reported === null ? null : { ...reported, executors: reported.executors.map((entry) => {
      const item = judgedExecutor(entry);
      const auth_state = reportedAuthState(item);
      if (!item.identity) return { ...item, auth_state };
      const { quotaOwner: _owner, ...identity } = item.identity;
      return { ...item, identity, auth_state };
    }) };
    // Its own logins: every executor it says it is signed in to, and every one the owner has
    // set up here, signed in now or not (docs/design/accounts-machines-decoupled.md).
    const said = new Map((reported?.executors ?? []).map((each) => [each.executor, each]));
    const managedRoutes = Object.fromEntries(Array.from(batch?.managedCredentials ?? managedCredentials(), ([executor, credential]) => {
      const entry = said.get(executor);
      const route = !entry ? 'unreported' : !entry.installed ? 'not_installed'
        : credential !== 'set' ? credential : 'available';
      return [executor, route];
    }));
    const set = (batch?.allMachineLogins ?? options.logins.machineLogins()).filter((login) => login.machine === machine.id).map(({ executor }) => executor);
    const own = [...new Set([...[...said.values()].filter((each) => ownLoginHere(each)).map(({ executor }) => executor), ...set])];
    const rounds = batch?.roundsByMachine !== undefined
      ? (batch.roundsByMachine.get(machine.id) ?? { active: 0, unread: 0 })
      : ledger.roundsOn(machine.id);
    const unfinishedTasks = batch?.unfinishedTasksByMachine !== undefined
      ? (batch.unfinishedTasksByMachine.get(machine.id) ?? [])
      : (ledger.nodePools?.unfinishedTasksOnMachine(machine.id) ?? []);
    const lastActivity = batch?.lastActivityByMachine !== undefined
      ? (batch.lastActivityByMachine.get(machine.id) ?? null)
      : (ledger.nodePools?.lastActivityOnMachine(machine.id) ?? null);
    const { machine_class, lifecycle } = classifyMachine({
      poolId: machine.poolId ?? null,
      ephemeral: machine.ephemeral === true,
      drainAt: machine.drainAt ?? null,
      leftAt: machine.leftAt ?? null,
    });
    return {
      id: machine.id, uid: machine.uid, host: machine.host, note: machine.note ?? null,
      created_at: machine.created_at, updated_at: machine.updated_at,
      pool_id: machine.poolId ?? null,
      pool_version: machine.poolId ? memberVersion(machine) : null,
      machine_class,
      lifecycle,
      labels: machine.labels ?? [],
      external_id: machine.externalId ?? null,
      transport: machine.transport ?? 'direct',
      bridge_host: machine.bridgeHost ?? null,
      active_runs: rounds.active,
      idle_since: rounds.active > 0 ? null : (lastActivity ?? machine.joinedAt ?? null),
      unfinished_tasks: unfinishedTasks,
      managed_routes: managedRoutes,
      logins: own.map((executor) => machineLoginView(machine, executor, said.get(executor) ?? null, reported?.at ?? null, batch)),
      // Which client it is, and whether it is here now. Nothing here is a secret; the token's
      // hash never leaves the ledger.
      node: {
        node_id: machine.nodeId,
        platform: machine.platform ?? null,
        joined_at: machine.joinedAt ?? null,
        last_seen_at: options.nodes.lastSeen(machine.id),
        connected: options.nodes.connected(machine.id),
        reported_runs: runs.filter((run) => run.alive === true).length,
        reported_unknown: runs.filter((run) => run.alive === null).length,
        source: machine.source ?? null,
        ephemeral: machine.ephemeral === true,
        scope: machine.scope ?? null,
        // The endings of a spawned or pool machine, each its own fact (nodes.md §1.3, node-pools.md).
        ends: machine.ephemeral === true || machine.poolId !== undefined
          ? machineEnds(
            machine,
            machine.inviteId === undefined ? undefined : ledger.getInvite(machine.inviteId),
            rounds.unread,
            batch?.retainedByUid !== undefined
              ? (batch.retainedByUid.get(machine.uid) ?? null)
              : (typeof ledger.machineRetained === 'function' ? ledger.machineRetained(machine.uid) : null),
          )
          : null,
        executors,
        // Read-only metadata index of non-mirror local skills on this node (zero body/scripts).
        local_skills: options.nodes.reportedSkills?.(machine.id)?.local_skills,
        skill_projection: nativeSkillCounts(options.nodes.reportedSkills?.(machine.id)?.native),
        // What version it runs and what it is doing about being behind this host (§1.4).
        // Null: a client too old to report it.
        release: options.nodes.reportedRelease(machine.id),
        capabilities: options.nodes.reportedCapabilities?.(machine.id) ?? null,
        isolation: options.nodes.reportedIsolation?.(machine.id) ?? null,
        isolation_trust: machine.externalIsolationTrust ?? null,
        auto_update: options.nodes.reportedAutoUpdate?.(machine.id) ?? null,
        service_manager: options.nodes.reportedServiceManager(machine.id),
        bounded_output:options.nodes.boundedOutput(machine.id)?1:null,
        output: (() => {
          const report = options.nodes.reportedOutput(machine.id);
          if (!report) return null;
          const unknown_sources = report.references.items.filter((ref) => {
            try {
              const runId = ref.run_dir.split('/')[3];
              if (!runId) return true;
              const run = ledger.runOutputCaptureMeta(runId);
              return !run || run.source !== ref.source || run.node_id !== machine.nodeId || run.machine_id !== machine.id;
            } catch {
              return true;
            }
          }).length;
          return { ...report, unknown_sources };
        })(),
      },
    };
  };

  // --- the machines that come back by themselves (nodes.md §8.2, §5.3) --------------

  // §8.1: the version is checked before anything else is read. A mismatch is said as one,
  // never as a machine that has gone: that would judge a Run lost for being out of date. It
  // is also recorded against the machine, which is what keeps the judgment from happening
  // later anyway (§5.3).
  function checkProtocol(body: Record<string, unknown>, machine?: MachineRecord): void {
    if (body.protocol === NODE_PROTOCOL) {
      if (machine) options.nodes.clearProtocol(machine.id);
      return;
    }
    if (machine) options.nodes.noteProtocol(machine.id, typeof body.protocol === 'number' && Number.isInteger(body.protocol) ? body.protocol : null);
    throw new HttpError(426, typeof body.protocol === 'number' && Number.isInteger(body.protocol)
      ? protocolMismatchText(body.protocol)
      : `请求里没有协议版本：主机的是第 ${NODE_PROTOCOL} 版`);
  }

  // §6: while the ledger cannot take a write, no machine is given anything to do — not a
  // command, not the snapshot that would be started on, not the token a start would run on.
  function requireNodeSteady(): void {
    const { degraded, recovering } = ledger.dispatchConditions();
    if (degraded) throw new DegradedError('账本写入失败，服务处于降级模式，现在不给机器派活');
    if (recovering) throw new DegradedError('服务正在恢复清点，现在不给机器派活');
  }

  // The only node route without a token. The secret it hands back is kept by the machine
  // that asked; the host keeps only its hash, and only until it is collected.
  function nodeJoin({ request, response, outside }: Asked): Promise<void> {
    return readJson(request).then((body) => {
      checkProtocol(body);
      const claim = body.claim as { secret?: unknown } | undefined;
      // The other way in: a one-time material from a quota (nodes.md §1.3). No request to
      // approve is made; the ledger's answer is the whole of it.
      if (body.invite !== undefined) {
        requireNodeSteady();
        sendJson(response, 200, options.nodes.redeem(body.facts, body.invite, { actor: 'service' }, body.isolation));
        return;
      }
      if (body.pool_join !== undefined) {
        requireNodeSteady();
        if (!options.nodes.redeemPool) throw new InputError('当前主机未启用算力池接入');
        sendJson(response, 200, options.nodes.redeemPool(body.facts, body.pool_join, { actor: 'service' }, body.isolation));
        return;
      }
      // This host's own user, joining from this machine (§1.1 step 2). Only on the inside
      // listener: whatever comes in by the outside one is from the internet, whatever
      // address it shows. A token that does not match goes the ordinary way, unremarked.
      if (claim === undefined && !outside && LOOPBACK.has(request.socket.remoteAddress ?? '') && sameSecret(body.local_token, shutdownToken)) {
        requireNodeSteady();
        sendJson(response, 200, options.nodes.admitLocal(body.facts, { actor: 'service' }, body.isolation));
        return;
      }
      if (claim === undefined) {
        const created = options.nodes.register(body.facts, body.isolation);
        sendJson(response, 201, { protocol: NODE_PROTOCOL, state: 'pending', ...created });
        return;
      }
      const answer = options.nodes.claim(claim.secret);
      sendJson(response, answer.state === 'rejected' ? 403 : 200, answer);
    });
  }

  async function nodePoll({ request, response, node }: Asked & { node: MachineRecord }): Promise<void> {
    const body = await readJson(request);
    checkProtocol(body, node);
    requireNodeSteady();
    const runs = Array.isArray(body.runs) ? body.runs as NodeRunSummary[] : [];
    const abort = new AbortController();
    // The machine is gone when its request is: the hold ends rather than sitting out. A
    // response that has finished writing its answer is not that — 'close' comes with every
    // finished response too — and what the machine took is said by its next poll either way
    // (service/nodes.ts). A response destroyed before it finished is a connection that never
    // read anything, so nothing may be counted as handed to it.
    response.once('close', () => {
      if (!response.writableFinished) abort.abort();
    });
    const output=body.bounded_output===1?outputReport(body.output):undefined;
    const output_releases=releasesFor(ledger,node.id,node.nodeId!,output);
    const command = await measure('node_poll', () => options.nodes.poll(node.id, {
      service_manager:body.service_manager, bounded_output:body.bounded_output,output,output_ready:output_releases.length>0,
      output_survey_pending: body.output_survey_pending === true,
      runs,
      facts: (body.facts ?? {}) as NodeFacts,
      cursor: typeof body.cursor === 'string' ? body.cursor : null,
      // What the machine read from its own executors, as it reported it (nodes.md §1.2).
      ...(body.executors === undefined ? {} : { executors: body.executors }),
      ...(body.skills === undefined ? {} : { skills: body.skills }),
      // How the sign-ins it runs are going (service/sign-ins.ts).
      ...(body.sign_ins === undefined ? {} : { sign_ins: body.sign_ins }),
      // Whether it can be told to drop a Task's code copy (service/retention.ts).
      ...(body.drops_task_code === undefined ? {} : { drops_task_code: body.drops_task_code }),
      // Additive Phase 2 capabilities (e.g. node-hosted Domain Lead turns).
      ...(body.capabilities === undefined ? {} : { capabilities: body.capabilities }),
      // Optional v7 execution isolation self-report and startup probe proof (absent on older v7 nodes).
      ...(body.isolation === undefined ? {} : { isolation: body.isolation }),
    }, abort.signal, (holdMs) => {
      // The machine learns the hold from the poll itself, before it waits it out.
      response.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', [NODE_HOLD_HEADER]: String(holdMs) });
      response.flushHeaders();
    }));
    if (response.writableEnded || response.destroyed) return;
    const saidSkills = body.skills as { digest?: unknown } | undefined;
    let skillsManifest: NodeSkillsManifest | undefined;
    if (saidSkills !== undefined) {
      try {
        const registry = ledger.skillRegistry();
        // Nothing materializes a skill from a ledger entry any more (the SQLite library is gone):
        // every skill on disk is authorized by its own registry binding, so no entry id and no
        // per-entry machine list applies to any of them.
        const skillsDir = ledger.skillsDirPath();
        skillsManifest = skillsManifestCache.getForMachine({
          skillsDir,
          registry,
          skillsDiskRevision: ledger.skillsDiskRevision(),
          machineId: node.id,
        });
      } catch {
        skillsManifest = undefined;
      }
    }
    const startRun = command?.kind === 'start' && ledger.hasRun(command.run_id)
      ? ledger.getRun(command.run_id)
      : undefined;
    // Recheck the current poll as a client may downgrade after placement or staging.
    const issue = startRun ? nodeFetchIssue(startRun, node.id) : null;
    if (issue && command) {
      if (issue === reviewUpgradeRequired) options.nodes.report(node.id, command.id, false, null, issue);
      else options.nodes.report(node.id, command.id, true, {
        code: 2, confirmed: false, pid: null, started_at: null, error: issue, not_started_phase: 'source',
      } satisfies NodeStartResult);
    }
    const outgoingCommand = issue ? null : command?.kind === 'start' && runNeedsGitHubToken(startRun, supportsIndependentReview(node.id)) && options.github?.hasToken()
      ? { ...command, github: true as const }
      : command ?? null;
    const answer: NodePollAnswer = {
      ...(body.bounded_output===1?{output_policy:policyOf(name=>options.settings.get(name)),output_releases}:{}),
      protocol: NODE_PROTOCOL, command: outgoingCommand, look_every_ms: options.nodeLookEveryMs(),
      models_timeout_ms: options.nodeModelListTimeoutMs(),
      quota_timeout_ms: options.nodeQuotaReadTimeoutMs(),
      // Read as the answer goes out: a sign-in this answer starts is already in it.
      sign_ins: options.signIns?.listFor(node.id) ?? [],
      ...(skillsManifest === undefined || saidSkills?.digest === skillsManifest.digest ? {} : { skills: skillsManifest }),
    };
    if (response.headersSent) response.end(JSON.stringify(answer));
    else sendJson(response, 200, answer);
  }

  // Whether this machine's token is taken right now, answered without touching the queue:
  // a status question must not consume the command the machine was about to be given.
  async function nodeStatus({ request, response, node }: Asked & { node: MachineRecord }): Promise<void> {
    checkProtocol(await readJson(request), node);
    sendJson(response, 200, { protocol: NODE_PROTOCOL, machine_id: node.id, connected: options.nodes.connected(node.id) });
  }

  async function nodeReport({ request, response, node }: Asked & { node: MachineRecord }): Promise<void> {
    const body = await readJson(request);
    checkProtocol(body, node);
    if (typeof body.command_id !== 'string') throw new InputError('回报里没有命令 id');
    const known = options.nodes.report(node.id, body.command_id, body.ok === true, body.result, typeof body.error === 'string' ? body.error : undefined);
    sendJson(response, 202, { accepted: known });
  }

  // The snapshot travels to the machine, not from it: it fetches the files and reports
  // what it wrote (nodes.md §3, §6's last line). Where the round's code comes from is one
  // of those files (`source.json`); nothing binary travels beside them.
  function nodeSnapshot({ response, params, node }: Asked & { node: MachineRecord }): void {
    requireNodeSteady();
    const runId = params[0]!;
    const held = ledger.getRun(runId);
    if (!held) throw new InputError(`没有这一轮：${runId}`);
    if (!isThisMachine(held, node)) throw new HttpError(403, '这一轮不在这台机器上');
    const issue = nodeFetchIssue(held, node.id);
    if (issue) throw new HttpError(409, issue);
    const snapshot = options.roundSnapshot(runId);
    if (!snapshot) throw new InputError(`这一轮 ${runId} 没有可下的快照`);
    sendJson(response, 200, { protocol: NODE_PROTOCOL, ...snapshot });
  }

  // Only a project round whose code source is a repository on github.com receives the
  // host-managed GitHub token; a folder source, a project with no such repository, and a
  // knowledge task never do.
  //
  // Only clients supporting isolated review checkouts can receive fetch credentials for them.
  function runNeedsGitHubToken(run: RunRow | undefined, stripsAfterFetch: boolean): boolean {
    if (!run || run.state === 'ended') return false;
    if (!ledger.hasTask(run.task_id)) return false;
    const task = ledger.getTask(run.task_id);
    if (!task.project_id) return false;
    let snapshot: Snapshot;
    try {
      snapshot = JSON.parse(run.snapshot_json) as Snapshot;
    } catch {
      return false;
    }
    if (isExternalSnapshot(snapshot)) return false;
    if (task.review_of_json !== null) {
      return stripsAfterFetch && snapshot.source?.kind === 'repo' && strictGitHubRepo(snapshot.source.url) !== null;
    }
    // If this run is bound to an explicit repository source, decide strictly from THAT
    // repository URL so a GitLab/non-GitHub repo in a mixed-source project never receives
    // the host GitHub token (or feeds it to non-GitHub hosts via GIT_ASKPASS).
    if (snapshot.source?.kind === 'repo') {
      return strictGitHubRepo(snapshot.source.url) !== null;
    }
    return ledger.projectSources(task.project_id).some(
      (source) => source.kind === 'repo' && strictGitHubRepo(source.url) !== null,
    );
  }

  function nodeFetchIssue(run: RunRow, machineId: string): string | null {
    const task = ledger.getTask(run.task_id);
    if (task.review_of_json !== null && !supportsIndependentReview(machineId)) return reviewUpgradeRequired;
    if (!task.project_id || !options.github?.hasToken()) return null;
    const snapshot = JSON.parse(run.snapshot_json) as Snapshot;
    return requiresGitHubHttpsFetch(snapshot.source) && !options.nodes.supportsGitHubHttpsFetch?.(machineId)
      ? GITHUB_FETCH_UPGRADE_REQUIRED : null;
  }

  const reviewUpgradeRequired = '此节点客户端需要升级后才能执行独立复核';
  const supportsIndependentReview = (machineId: string): boolean =>
    options.nodes.supportsIndependentReview?.(machineId) ?? false;

  // Every active project run (excluding isolated knowledge gate/curation tasks) can receive
  // an ephemeral run-scoped Knowledge MCP token for zero-config access to project guardrails
  // and authorized Git LLM Wikis.
  function runKnowledgeMcpSpec(run: RunRow | undefined): { projectId: string; executor: string; readOnly: boolean; ttlMs?: number } | null {
    if (!run || run.state === 'ended') return null;
    if (!ledger.hasTask(run.task_id)) return null;
    const task = ledger.getTask(run.task_id);
    if (!task.project_id) return null;
    let snapshot: Snapshot;
    try {
      snapshot = JSON.parse(run.snapshot_json) as Snapshot;
    } catch {
      return null;
    }
    if (isExternalSnapshot(snapshot)) return null;
    const readOnly = task.review_of_json !== null;
    return {
      projectId: task.project_id,
      executor: snapshot.executor ?? 'worker',
      readOnly,
      ...(typeof snapshot.timeout_ms === 'number' ? { ttlMs: snapshot.timeout_ms } : {}),
    };
  }

  // §9: the account's token, handed to the round that is being started, over the channel
  // that exists for it and nowhere else. The guard is the Run's own record: a token the
  // owner has replaced since is not this round's to use.
  async function nodeCredential({ response, params, node }: Asked & { node: MachineRecord }): Promise<void> {
    requireNodeSteady();
    const runId = params[0]!;
    const run = ledger.getRun(runId);
    if (!run) throw new InputError(`没有这一轮：${runId}`);
    if (!isThisMachine(run, node)) throw new HttpError(403, '这一轮不在这台机器上');
    const issue = nodeFetchIssue(run, node.id);
    if (issue) throw new HttpError(409, issue);
    try {
      const parsedSnap = JSON.parse(run.snapshot_json) as Snapshot;
      if (isExternalSnapshot(parsedSnap)) {
        throw new HttpError(409, '外部隔离轮次不允许领取宿主凭据');
      }
    } catch (err) {
      if (err instanceof HttpError) throw err;
    }
    const held = await options.roundCredential(runId);
    // If this round explicitly pinned an account credential_ref, fail closed before minting any
    // auxiliary tokens (GitHub / ephemeral Knowledge MCP / join materials) when the credential
    // was rotated or revoked.
    let expectedCredRef: string | null = null;
    try {
      const parsed = JSON.parse(run.snapshot_json) as { credential_ref?: unknown };
      if (typeof parsed.credential_ref === 'string' && parsed.credential_ref.trim() !== '') {
        expectedCredRef = parsed.credential_ref;
      }
    } catch { /* ignore malformed snapshot */ }
    if (expectedCredRef !== null && !held) {
      const currentRef = run.login_id !== null ? ledger.accountCredentialRef(run.login_id) : null;
      if (currentRef !== expectedCredRef) {
        throw new HttpError(409, '这一轮记录的令牌已更换或失效');
      }
    }
    // The join materials ride the same channel (nodes.md §1.3): minted now, for this
    // round, by the host that keeps only their hashes. A round with neither has nothing here.
    const materials = options.roundInvite(runId);
    // Host-managed GitHub token rides the same channel: for a writable project round on a
    // github.com source, and for a read-only one on a machine whose client destroys it before the
    // Worker (see runNeedsGitHubToken).
    const githubToken = runNeedsGitHubToken(run, supportsIndependentReview(node.id)) ? (options.github?.readToken() ?? null) : null;
    // Ephemeral run-scoped Wiki MCP token rides the same secure channel for zero-config
    // Worker access to the project's authorized Git Wikis (revoked automatically on run end).
    const mcpSpec = options.runKnowledgeAuth ? runKnowledgeMcpSpec(run) : null;
    const knowledgeToken = mcpSpec
      ? options.runKnowledgeAuth!.issue({
          runId: run.id,
          taskId: run.task_id,
          projectId: mcpSpec.projectId,
          executor: mcpSpec.executor,
          grants: mcpSpec.readOnly ? ['read'] : ['read', 'write'],
          ...(mcpSpec.ttlMs === undefined ? {} : { ttlMs: mcpSpec.ttlMs }),
        })
      : null;
    if (!held && materials === null && githubToken === null && knowledgeToken === null) {
      throw new HttpError(409, '这一轮没有令牌可取');
    }
    const answer: NodeCredentialAnswer = {
      value: held?.value ?? null,
      materials,
      ...(githubToken !== null ? { github_token: githubToken } : {}),
      ...(knowledgeToken !== null ? { knowledge_token: knowledgeToken } : {}),
    };
    sendJson(response, 200, { protocol: NODE_PROTOCOL, ...answer });
  }

  // §7, §9: a Run belongs to the client identity it was dispatched to, not to the name the
  // owner reads. A machine deleted and joined again under the same name is another machine:
  // it inherits nothing of the old one, credentials included.
  function isThisMachine(run: RunRow, node: MachineRecord): boolean {
    // A round with no identity ran over SSH, on no client: it is no machine's to read.
    return runOnMachine(run, node);
  }

  // A machine's client says what version it runs and what it is doing about being behind this
  // host, and is told which version to run and where its package is (nodes.md §1.4). FROZEN
  // (shared/node-protocol.ts): no protocol check here — this is the way a client whose protocol
  // is refused finds out what to move to.
  async function nodeReleaseReport({ request, response, node }: Asked & { node: MachineRecord | null }): Promise<void> {
    if (node !== null) {
      const body = await readJson(request);
      options.nodes.noteRelease(node.id, body);
    } else {
      // Pool enrollment tokens get strictly read-only release metadata with zero host-side mutation.
      request.resume();
    }
    const answer: NodeReleaseAnswer = options.nodeRelease === undefined
      ? { version: options.releases.version, package: null, why: '这台主机没有可下发的发布包', check_every_ms: options.nodeReleaseCheckMs() }
      : await options.nodeRelease.answer();
    sendJson(response, 200, answer);
  }

  function nodeLeadTurnCredential({ response, params, node }: Asked & { node: MachineRecord }): void {
    requireNodeSteady();
    const turnId = params[0]!;
    const answer = options.remoteLeadTurns?.credentialForTurn(turnId, node.id);
    if (!answer) throw new HttpError(409, '该分管托管回合没有可领取的凭据（可能已结束或不属于本机）');
    sendJson(response, 200, answer);
  }

  function nodeLeadToolsList({ request, response }: Asked): void {
    const turnSession = options.leadTurnAuth?.authenticate(shownToken(request));
    if (!turnSession) throw new HttpError(401, '分管托管回合令牌无效或已吊销');
    const batch = ledger.policy.resolveBatchPolicy(turnSession.messageIds);
    sendJson(response, 200, {
      tools: tools.list({
        projectId: turnSession.projectId,
        leadId: turnSession.leadId,
        origin: batch.origin,
        eventConstraints: batch.eventConstraints,
        rootEventId: batch.rootEventId,
        ...(turnSession.pauseEpoch ? { pauseEpoch: turnSession.pauseEpoch } : {}),
        ...(batch.crossProject === undefined ? {} : { crossProject: batch.crossProject }),
      }),
    });
  }

  async function nodeLeadToolsCall({ request, response }: Asked): Promise<void> {
    const token = shownToken(request);
    const turnSession = options.leadTurnAuth?.authenticate(token);
    if (!turnSession) throw new HttpError(401, '分管托管回合令牌无效或已吊销');
    const { name, arguments: args } = await readJson(request);
    if (typeof name !== 'string') throw new HttpError(400, '缺少工具名');
    // Re-verify barrier & ephemeral token right before acting (disconnect/interrupt/degraded).
    const barriers = ledger.dispatchConditions();
    if (barriers.degraded || barriers.recovering) {
      sendJson(response, 200, {
        content: [{ type: 'text', text: barriers.degraded ? '账本写不进去，服务处于降级模式，工具不执行' : '服务正在恢复清点，工具不执行' }],
        isError: true,
      });
      return;
    }
    const stillValid = options.leadTurnAuth?.authenticate(token);
    if (!stillValid || stillValid.turnId !== turnSession.turnId) {
      sendJson(response, 200, {
        content: [{ type: 'text', text: '分管托管回合已结束或已吊销，工具不执行' }],
        isError: true,
      });
      return;
    }
    const { projectId, leadId, messageId, messageIds, contextId, pauseEpoch } = stillValid;
    const batch = ledger.policy.resolveBatchPolicy(messageIds);
    options.leadTurnAuth?.recordToolCall(stillValid.turnId);
    const toolCallId = ulid();
    const knownTool = tools.names.includes(name);
    ledger.startRouterCall({
      id: toolCallId,
      projectId,
      messageId,
      messageIds: [...messageIds],
      contextId,
      name: knownTool ? name : '未知工具',
      request: knownTool ? routerCallText(args ?? {}) : null,
    });
    announceRouterStep(toolCallId, 'start');
    const finish = (state: NonNullable<RouterCallTrace['result_state']>, text: string | null): void => {
      try {
        ledger.finishRouterCall(toolCallId, state, text);
        announceRouterStep(toolCallId, 'end');
      } catch {
        log(`记录节点托管分管工具 ${toolCallId} 的返回失败`);
      }
    };
    try {
      const result = await tools.call(
        name,
        args,
        { actor: 'router', messageId, messageIds: [...messageIds], toolCallId },
        {
          projectId,
          leadId,
          origin: batch.origin,
          eventConstraints: batch.eventConstraints,
          rootEventId: batch.rootEventId,
          ...(pauseEpoch ? { pauseEpoch } : {}),
          ...(batch.crossProject === undefined ? {} : { crossProject: batch.crossProject }),
        },
      );
      const receipt = routerCallReceipt(result, {
        callId: toolCallId,
        storedText: result.isError ? null : routerCallText(result),
        clientGone: response.destroyed || request.socket.destroyed,
      });
      finish(receipt.state, receipt.text);
      if (!response.destroyed) sendJson(response, 200, receipt.reply);
    } catch (error) {
      finish('failed', null);
      throw error;
    }
  }

  // The same package, as bytes. The client asked about it first and comes here only when it
  // was given a digest and a size.
  async function nodeReleasePackage({ response }: Asked & { node: MachineRecord | null }): Promise<void> {
    const held = options.nodeRelease === undefined ? { why: '这台主机没有可下发的发布包' } : await options.nodeRelease.package();
    if ('why' in held) throw new HttpError(409, `主机没有可下发的发布包：${held.why}`);
    const body = await readFile(held.file);
    response.writeHead(200, {
      'Content-Type': 'application/gzip',
      'Content-Length': String(body.length),
      [NODE_RELEASE_VERSION_HEADER]: held.version,
      [NODE_RELEASE_SHA256_HEADER]: held.sha256,
      'Cache-Control': 'no-store',
    });
    response.end(body);
  }

  function nodeSkillPackage({ response, params, node }: Asked & { node: MachineRecord }): void {
    let slug: string;
    try {
      slug = decodeURIComponent(params[0]!);
    } catch {
      throw new InputError('技能目录名不合法');
    }
    const packed = packAuthorizedSkillBundle({
      skillsDir: ledger.skillsDirPath(),
      registry: ledger.skillRegistry(),
      machineId: node.id,
      slug,
    });
    if (packed === null) throw new HttpError(404, '这个技能不存在或未授权给这台机器');
    response.writeHead(200, {
      'Content-Type': 'application/gzip',
      'Content-Length': String(packed.tarGz.length),
      'X-Tycho-Skill-Digest': packed.digest,
      'Cache-Control': 'no-store',
    });
    response.end(packed.tarGz);
  }

  // A machine the owner let in stays registered when its client leaves (the owner deletes
  // it); one a task spawned ends its registration here — its token dies with this write,
  // and the row keeps the fact (nodes.md §1.3).
  function nodeLeave({ response, node }: Asked & { node: MachineRecord }): void {
    if (node.ephemeral || (node.poolId !== undefined && node.drainAt !== undefined)) ledger.leaveMachine(node.id, 'leave', { actor: 'service' });
    options.nodes.leave(node.id);
    sendJson(response, 200, { left: true });
  }

  // The console takes a quota back: no round is handed its material any more, and one
  // already out stops redeeming. The machines it made are a separate matter (nodes.md §9).
  function revokeInvite({ response, params }: Asked): void {
    requireSteady('撤销接入名额');
    ledger.revokeInvite(params[0]!, { actor: CONSOLE_ACTOR });
    sendJson(response, 200, { revoked: true });
  }

  // A quota as the machines page shows it: what it allows, how many machines it let in,
  // and what became of its materials — a fact about the quota, said on each machine that
  // came in under it as its first ending (§1.3).
  function inviteView(invite: InviteRow) {
    return {
      id: invite.id, created_at: invite.created_at, project_id: invite.project_id, task_id: invite.task_id,
      executors: invite.executors_json === null ? null : (JSON.parse(invite.executors_json) as string[]),
      expires_at: invite.expires_at, max_machines: invite.max_machines, used: invite.used, revoked_at: invite.revoked_at,
      last_handed_at: invite.last_handed_at, last_run_id: invite.last_run_id,
      material: materialEnd(invite),
      machines: options.machines.list().filter((machine) => machine.inviteId === invite.id).map(({ id }) => id),
    };
  }

  // What the console's machine page shows about the machines asking to be let in.
  function listJoins({ response }: Asked): void {
    sendJson(response, 200, { protocol: NODE_PROTOCOL, joins: options.nodes.pendingJoins() });
  }

  // A machine's name, hostname and identity are its client's (nodes.md §5.4): only its owner note
  // and Host-owned external execution isolation trust configuration are editable here.
  async function putMachine(request: IncomingMessage, response: ServerResponse, id: string): Promise<void> {
    const body = await readJson(request);
    for (const key of Object.keys(body)) {
      if (key !== 'note' && key !== 'external_isolation_trust') {
        throw new InputError(key === 'id' || key === 'host' ? '机器名和主机名由机器上的客户端报上来，改不了：要换名字就在那台机器上用 --name 重新加入' : '机器没有 ' + key + ' 这一项');
      }
    }
    const hasNote = Object.hasOwn(body, 'note');
    const hasTrust = Object.hasOwn(body, 'external_isolation_trust');
    if (!hasNote && !hasTrust) throw new InputError('没有要改的');
    requireSteady('改机器');
    if (!options.machines.get(id)) throw new InputError('机器不存在：' + id);
    let machine = options.machines.get(id)!;
    if (hasNote) {
      machine = options.machines.setNote(id, body.note ?? null, { actor: CONSOLE_ACTOR });
    }
    if (hasTrust) {
      if (!options.machines.setIsolationTrust) throw new InputError('当前服务不支持配置外部隔离信任记录');
      machine = options.machines.setIsolationTrust(id, body.external_isolation_trust ?? null, { actor: CONSOLE_ACTOR });
    }
    sendJson(response, 200, { machine: machineView(machine) });
  }
  async function putTaskDispatch(request: IncomingMessage, response: ServerResponse, taskId: string): Promise<void> {
    const body = await readJson(request);
    for (const key of Object.keys(body)) if (!['tier', 'reason', 'independent_review', 'review_focus', 'owner_accept_required', 'expected_revision', 'requeue'].includes(key)) throw new InputError('未知派发设置 ' + key);
    const { tier, reason } = body;
    if (tier !== undefined && !isTierId(tier)) throw new InputError('档位必须为 light 或 standard');
    if (reason !== undefined && reason !== null && typeof reason !== 'string') throw new InputError('理由应为文字');
    const intent = taskCreationIntent(body);
    if (tier === undefined && Object.keys(intent).length === 0) throw new InputError('没有要改的设置');
    const task = ledger.updateTask(taskId, {
      independentReview: intent.independent_review, reviewFocus: intent.review_focus, ownerAcceptRequired: intent.owner_accept_required,
      expectedRevision: typeof body.expected_revision === "number" ? body.expected_revision : undefined,
      requeue: body.requeue === true,
      tier, tierReason: reason,
    }, { actor: CONSOLE_ACTOR });
    sendJson(response, 200, { task });
  }

  function deleteMachine(response: ServerResponse, id: string, confirmed: boolean): void {
    requireSteady('删机器');
    options.machines.remove(id, { actor: CONSOLE_ACTOR }, { confirmed });
    sendJson(response, 200, { deleted: true });
  }
  async function checkMachine(response: ServerResponse, id: string): Promise<void> {
    const machine = options.machines.get(id);
    if (!machine) throw new InputError('机器不存在：' + id);
    if (!options.runner) throw new HttpError(503, '执行服务不可用');
    sendJson(response, 200, await options.runner.checkMachine(machine));
  }

  const DIR_COMMAND_TIMEOUT_MS = 15_000;
  const HANDOVER_COMMAND_TIMEOUT_MS = 15_000;

  async function handoverMachineService(response: ServerResponse, id: string): Promise<void> {
    requireSteady('移交节点 systemd 托管');
    const machine = options.machines.get(id);
    if (!machine) throw new HttpError(404, `机器不存在：${id}`);
    if (!options.nodes.send) throw new HttpError(503, '这个服务不支持远程移交 systemd 托管');
    if (!options.nodes.connected(machine.id)) {
      throw new HttpError(409, `机器 ${machine.id} 当前不在线，无法移交 systemd 托管`);
    }
    if (machine.ephemeral) {
      throw new HttpError(409, `机器 ${machine.id} 是临时节点，不支持移交常驻 systemd 托管`);
    }
    if (machine.transport === 'ssh_bridge') {
      throw new HttpError(409, `机器 ${machine.id} 是 SSH 桥接节点，不支持移交本地 systemd 托管`);
    }
    const sm = options.nodes.reportedServiceManager(machine.id);
    const nodeService = sm?.services.find((service) => service.role === 'node');
    if (!nodeService) {
      throw new HttpError(409, `机器 ${machine.id} 尚未上报节点系统服务状态，暂无法移交 systemd 托管`);
    }
    if (nodeService.manager !== 'systemd') {
      throw new HttpError(409, `机器 ${machine.id} 的系统服务管理器不是 Linux systemd，不支持远程移交`);
    }
    if (nodeService.problem) {
      throw new HttpError(409, `机器 ${machine.id} 的 systemd 服务状态存在异常（${nodeService.problem.message}），无法移交`);
    }
    if (nodeService.installed !== true) {
      throw new HttpError(409, `机器 ${machine.id} 尚未安装节点 systemd 用户服务，请先在本机运行 tycho node service install`);
    }
    if (nodeService.running === true) {
      throw new HttpError(409, `机器 ${machine.id} 已由 systemd 托管运行中，无需移交`);
    }
    if (!isHandoverEligibleSystemdNodeService(nodeService, true)) {
      throw new HttpError(409, `机器 ${machine.id} 的 systemd 服务运行状态未知，暂无法移交`);
    }
    const rounds = ledger.roundsOn(machine.id);
    if (rounds.active > 0) {
      throw new HttpError(409, `机器 ${machine.id} 当前有 ${rounds.active} 个任务轮次正在运行，请等待空闲后再移交 systemd 托管`);
    }
    let raw: unknown;
    try {
      // Strictly zero-argument closed-set command; never forward caller-supplied fields.
      raw = await options.nodes.send(machine.id, { kind: 'handover_service' }, HANDOVER_COMMAND_TIMEOUT_MS);
    } catch (error) {
      if (error instanceof NodeAway) throw new HttpError(409, `机器 ${machine.id} 已断开连接，无法移交 systemd 托管`);
      if (error instanceof NodeCommandTimeout) {
        throw new HttpError(504, `机器 ${machine.id} 移交响应超时；如节点已触发退出，请等待片刻刷新确认`);
      }
      if (error instanceof NodeRefused) {
        if (error.message.includes('不认识的命令')) {
          throw new HttpError(501, `机器 ${machine.id} 的客户端版本较旧，尚未支持远程移交 systemd 托管，请先升级节点版本后重试`);
        }
        throw new InputError(error.message);
      }
      throw error;
    }
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      throw new HttpError(502, `机器 ${machine.id} 返回的移交结果格式无效`);
    }
    const result = raw as Partial<NodeHandoverServiceResult>;
    if (result.ok !== true || result.handed_over !== true) {
      const detail = typeof result.error === 'string' && result.error.trim() !== ''
        ? result.error.trim()
        : `机器 ${machine.id} 拒绝移交 systemd 托管`;
      if (result.reason === 'permission_denied') throw new HttpError(403, detail);
      if (result.reason === 'unsupported') throw new HttpError(501, detail);
      if (result.reason === 'invalid_arguments') throw new InputError(detail);
      if (
        result.busy === true
        || result.reason === 'busy'
        || result.reason === 'already_managed'
        || result.reason === 'not_installed'
        || result.reason === 'ownership_conflict'
        || result.reason === 'unavailable'
      ) {
        throw new HttpError(409, detail);
      }
      throw new HttpError(500, detail);
    }
    ledger.noteAction('machine.handover_service', { actor: CONSOLE_ACTOR });
    stream.publish('changed', {});
    sendJson(response, 200, {
      ok: true,
      handed_over: true,
      machine_id: machine.id,
      unit: typeof result.unit === 'string' ? result.unit : null,
    });
  }

  async function runMachineDirCommand(uid: string, command: { kind: 'browse_dirs'; path?: string; show_hidden?: boolean } | { kind: 'create_dir'; parent: string; name: string } | { kind: 'rename_dir'; path: string; name: string }): Promise<unknown> {
    const machine = ledger.listMachines().find((each) => each.uid === uid);
    if (!machine) throw new InputError(`机器登记不存在：${uid}`);
    if (!options.nodes.send) throw new HttpError(503, '这个服务不支持远程目录浏览');
    if (!options.nodes.connected(machine.id)) throw new HttpError(409, `机器 ${machine.id} 当前不在线，无法访问目录`);
    try {
      return await options.nodes.send(machine.id, command, DIR_COMMAND_TIMEOUT_MS);
    } catch (error) {
      if (error instanceof NodeAway) throw new HttpError(409, `机器 ${machine.id} 已断开连接，无法访问目录`);
      if (error instanceof NodeCommandTimeout) throw new HttpError(504, `机器 ${machine.id} 响应超时，请稍后重试`);
      if (error instanceof NodeRefused) {
        if (error.message.includes('不认识的命令')) {
          throw new HttpError(501, `机器 ${machine.id} 的客户端版本较旧，尚未支持远程目录操作，请等待节点自动升级或手动输入路径`);
        }
        throw new InputError(error.message);
      }
      throw error;
    }
  }

  async function browseMachineDirs(response: ServerResponse, uid: string, url: URL): Promise<void> {
    const path = url.searchParams.get('path') ?? undefined;
    const showHidden = url.searchParams.get('show_hidden') === '1';
    const result = await runMachineDirCommand(uid, { kind: 'browse_dirs', ...(path ? { path } : {}), ...(showHidden ? { show_hidden: true } : {}) });
    sendJson(response, 200, result);
  }

  async function createMachineDir(request: IncomingMessage, response: ServerResponse, uid: string): Promise<void> {
    const { parent, name } = await readJson(request);
    if (typeof parent !== 'string' || parent.trim() === '') throw new InputError('缺少父目录路径');
    if (typeof name !== 'string' || name.trim() === '') throw new InputError('请输入文件夹名称');
    const result = await runMachineDirCommand(uid, { kind: 'create_dir', parent: parent.trim(), name: name.trim() });
    sendJson(response, 201, result);
  }

  async function renameMachineDir(request: IncomingMessage, response: ServerResponse, uid: string): Promise<void> {
    const { path, name } = await readJson(request);
    if (typeof path !== 'string' || path.trim() === '') throw new InputError('缺少要重命名的目录路径');
    if (typeof name !== 'string' || name.trim() === '') throw new InputError('请输入新的文件夹名称');
    const result = await runMachineDirCommand(uid, { kind: 'rename_dir', path: path.trim(), name: name.trim() });
    sendJson(response, 200, result);
  }

  async function setWecomSecret(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const { secret } = await readJson(request);
    requireSteady('改企业微信的 Secret');
    try {
      options.wecomSecret.set(secret, { actor: CONSOLE_ACTOR });
    } catch (err) {
      if (err instanceof InputError || err instanceof DegradedError || err instanceof HttpError) throw err;
      log(`保存企业微信 Secret 失败：${err instanceof Error ? (err.stack ?? err.message) : String(err)}`);
      throw new HttpError(500, 'Secret 没有存下来，请查看服务端日志');
    }
    sendJson(response, 200, { secret_set: true });
  }

  function reconnectWecom(response: ServerResponse): void {
    requireSteady('重连企业微信');
    if (!options.reconnectWecom) throw new InputError('此服务不支持企业微信重连');
    const wecom = options.reconnectWecom();
    if (!wecom) throw new InputError('还没有启用企业微信：先填好 Bot ID、接收人和 Secret');
    sendJson(response, 200, { ok: true, wecom });
  }

  // The record first: a restart the ledger cannot record does not happen.
  function restartRouter(response: ServerResponse): void {
    requireSteady('重启负责人');
    const waitingFor = session.status().projects.find((scope) => scope.pid !== null && scope.turn)?.turn ?? null;
    ledger.noteAction('router.restart', { actor: CONSOLE_ACTOR });
    void session.restart();
    sendJson(response, 202, { restarting: true, waiting_for_turn: waitingFor });
  }

  async function settingsPage(includeInternal = false) {
    return {
      dispatch_config_version: ledger.dispatchConfigVersion(null),
      settings: options.settings.list({ includeInternal }),
      deployment: await options.deployment(),
      wecom: { secret_set: options.wecomSecret.isSet() },
      router: session.status(),
    };
  }

  function attachStream({ request, response, url, outside, visitor }: Asked & { visitor: Visitor }): void {
    const cookie = request.headers.cookie;
    const ids = [...new Set((url.searchParams.get('runs') ?? '').split(',').filter(Boolean))];
    const states = new Map(ledger.runStates(ids).map(row => [row.id, row.state]));
    const runs = ids.filter(id => {
      if (!states.has(id)) throw new InputError(`Run 不存在：${id}`);
      return states.get(id) !== 'ended';
    });
    // The filter validates every requested Run before attaching any listener.
    if (runs.length && !options.runner) throw new HttpError(503, '执行服务不可用');
    if (!stream.size) {
      streamState.reset();
      streamState.tick(performance.now());
    }
    stream.attach(response, visitor.id, runs, () => Boolean(auth.authenticate(cookie, outside)));
    for (const id of runs) {
      let subscription = runSubscriptions.get(id);
      if (!subscription) {
        const stop = options.runner!.subscribe(id, (event, index) => stream.publish('run_event', {
          run_id: id,
          index,
          event,
        }));
        subscription = { count: 0, stop };
        runSubscriptions.set(id, subscription);
      }
      subscription.count += 1;
    }
    response.once('close', () => {
      for (const id of runs) {
        const subscription = runSubscriptions.get(id);
        if (!subscription || --subscription.count > 0) continue;
        subscription.stop();
        runSubscriptions.delete(id);
      }
    });
  }

  // One scope's turn, one project's turns, or every turn under way.
  async function interrupt(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const body = await readJson(request).catch((error: unknown) => {
      if (error instanceof HttpError && error.status === 400) throw error;
      throw new HttpError(400, '无法读取中断请求正文');
    });
    const projectId = typeof body.project_id === 'string' && body.project_id !== '' ? body.project_id : undefined;
    const hasLeadParam = Object.hasOwn(body, 'lead_id');
    const leadId = hasLeadParam
      ? (typeof body.lead_id === 'string' && body.lead_id !== '' ? body.lead_id : null)
      : undefined;
    const { projects } = session.status();
    const turns = projects.filter((each) =>
      each.turn !== null
      && (projectId === undefined || each.project_id === projectId)
      && (leadId === undefined || (each.lead_id ?? null) === leadId),
    );
    for (const { turn } of turns) ledger.noteInterrupt(turn!, { actor: CONSOLE_ACTOR });
    sendJson(response, 200, { interrupted: turns.length > 0 ? session.interrupt(projectId, leadId) : false });
  }

  const consoleDir = options.consoleDir ?? CONSOLE_DIST;
  // One compressed form per resource build, kept for the process's life (bounded by the cache).
  const staticCompression = new StaticCompressionCache();

  // The files of the build, by the path each is asked for. Listed on every request: a
  // build made while the service runs is served without a restart. A link is not a file.
  async function consoleFiles(): Promise<Set<string>> {
    try {
      const entries = await readdir(consoleDir, { recursive: true, withFileTypes: true });
      return new Set(entries.filter((entry) => entry.isFile())
        .map((entry) => join(relative(consoleDir, entry.parentPath), entry.name).split(sep).join('/')));
    } catch (err) {
      // Not built yet, which the page says. Anything else is a failure of its own.
      if (['ENOENT', 'ENOTDIR'].includes((err as NodeJS.ErrnoException).code ?? '')) return new Set();
      throw err;
    }
  }

  // A request names a file only by being equal to one the listing holds; its path is
  // never made into a file name. Whatever it spells that is not in the build is not there.
  async function serveConsole(request: IncomingMessage, response: ServerResponse, { pathname, search }: URL): Promise<boolean> {
    if (pathname === '/v1' || pathname.startsWith('/v1/')) {
      const stripped = pathname.replace(/^\/v1(?=\/|$)/, '').replace(/\/{2,}/g, '/');
      const target = stripped && stripped !== '/' ? stripped : '/dispatch';
      const location = '/#' + target + search;
      response.writeHead(302, { Location: location, 'Cache-Control': 'no-store' });
      response.end();
      return true;
    }
    const files = await consoleFiles();
    let file: string;
    try {
      file = pathname === '/' ? CONSOLE_PAGE : decodeURIComponent(pathname.slice(1));
    } catch {
      return false;
    }
    if (pathname === '/' && !files.has(CONSOLE_PAGE)) {
      sendPage(response, 503, notBuiltPage());
      return true;
    }
    if (!files.has(file) || (file === CONSOLE_PAGE && pathname !== '/')) return false;
    let body: Buffer;
    try {
      body = await readFile(join(consoleDir, file));
    } catch (err) {
      // Gone since it was listed: a build is replacing the directory. It is not there,
      // which is an answer; the error would name where the files are on this machine.
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return false;
      throw err;
    }
    const contentType = CONTENT_TYPES[extname(file).toLowerCase()] ?? 'application/octet-stream';
    // A text body goes out in the form the request accepts (brotli, else gzip) — the same URL,
    // the same headers; only the bytes and Content-Encoding differ.
    const negotiated = staticCompression.negotiate(request, body, contentType);
    response.writeHead(200, {
      'Content-Type': contentType,
      // The type is the one said here: a browser does not guess another from the bytes.
      'X-Content-Type-Options': 'nosniff',
      // A hashed file never changes under its name; the page that names them is asked for
      // each time. Private: it is given behind a login, so no proxy on the way keeps a copy.
      'Cache-Control': file.startsWith(HASHED_PREFIX) ? HASHED_CACHE : 'no-cache',
      'Content-Security-Policy': CONSOLE_POLICY,
      ...(isCompressibleType(contentType) ? { Vary: 'Accept-Encoding' } : {}),
      ...(negotiated.encoding === null ? {} : { 'Content-Encoding': negotiated.encoding }),
    });
    response.end(negotiated.body);
    return true;
  }

  function refuseAnonymous(response: ServerResponse, api: boolean): void {
    if (api) {
      sendJson(response, 401, { error: '需要登录' });
      return;
    }
    response.writeHead(302, { Location: '/login', 'Cache-Control': 'no-store' });
    response.end();
  }

  // `segment`: one segment of a project's conversation; `legacy`: the old global record, and with
  // `project` the part of it linked to that project (project-sessions §6).
  function listMessages({ response, url, visitor }: Asked & { visitor: Visitor }): void {
    const after = url.searchParams.get('after') ?? undefined;
    const before = url.searchParams.get('before') ?? undefined;
    const segmentId = url.searchParams.get('segment') ?? undefined;
    const projectId = url.searchParams.get('project') ?? undefined;
    const limit = pageSize(url.searchParams.get('limit'), segmentId || projectId ? CONVERSATION_LIMIT : MAX_PAGE);
    const rawLead = url.searchParams.get('lead');
    const leadId = rawLead === null ? undefined : (rawLead === 'root' || rawLead === '' ? null : rawLead);
    const legacy = url.searchParams.get('legacy') === '1';
    const baseFilter = { ...(segmentId ? { segmentId } : {}), ...(projectId ? { projectId } : {}), ...(leadId !== undefined ? { leadId } : {}), ...(legacy ? { legacy } : {}) };
    const fetchLimit = after ? limit : limit + 1;
    const fetched = ledger.listMessages({ ...(after ? { after } : {}), ...(before ? { before } : {}), limit: fetchLimit, ...baseFilter });
    const hasMore = !after && fetched.length > limit;
    const messages = hasMore ? fetched.slice(fetched.length - limit) : fetched;
    const total = ledger.countMessages(baseFilter);
    const hydrated = hydrateMessages(messages);
    // What each request's turn changed, with the page it belongs to: a conversation is drawn
    // from one read, not one more per turn. Include confirmed `turn_message_id` anchors so
    // paginated pages still carry task capsules when the head message scrolled off.
    const changeIds = new Set<string>();
    for (const msg of hydrated) {
      if (msg.direction !== 'in') continue;
      changeIds.add(msg.id);
      if (msg.turn_message_id) changeIds.add(msg.turn_message_id);
    }
    const changes: Record<string, unknown> = {};
    // One read for the page: every turn's changes and every turn's steps, not one query per turn.
    const ids = [...changeIds];
    const byMessage = ledger.listChangesForMessages(ids);
    const stepSummaries = ledger.routerCallSummaries(ids);
    const capsuleIds = [...new Set(ids.flatMap((id) => (byMessage.get(id) ?? []).flatMap(({ action, task_id }) => (action === 'task.create' && task_id ? [task_id] : []))))];
    const capsules = capsuleIds.length ? ledger.listTaskSummaries({ ids: capsuleIds }).map((task) => present(task)) : [];
    for (const id of ids) {
      const rows = byMessage.get(id) ?? [];
      const steps = stepSummaries.get(id);
      if (rows.length === 0 && steps === undefined) continue;
      const created = new Set(rows.flatMap(({ action, task_id }) => (action === 'task.create' && task_id ? [task_id] : [])));
      changes[id] = {
        changes: rows,
        tasks: created.size ? capsules.filter((task) => created.has(task.id)) : [],
        ...(steps === undefined ? {} : { steps }),
      };
    }
    sendJson(response, 200, { messages: hydrated, changes, total, has_more: hasMore });
    // Only the whole picture counts as having seen it; a page of newer rows does not.
    if (!after && !before) markSeen(visitor.id);
  }

  function listTasks({ request, response, url }: Asked): void {

    const leadNames = ledger.leadNamesById();
    if (url.searchParams.get('top') !== '1') {
      const all = ledger.listTasks();
      const attentionCtx = buildAttentionContext(all);
      const summarize = workSummaries(all, ledger.listApprovalCards(), { isDelegatedReady: attentionCtx.isDelegatedReadyById });
      const summaries = ledger.listTaskSummaries();
      const batch = batchPresentContext(summaries);
      sendJson(response, 200, {
        tasks: summaries.map((task) => {
          const sum = summarize(task.id);
          return { ...present({ ...task, summary: sum }, { leadNames, handoffs: attentionCtx.handoffs, attentionCtx, batch }), summary: sum };
        }),
      });
      return;
    }
    // The side column's listing, read again on every change: every open work plus up to
    // `RECENT_ENDED` most recently ended works per project, together with true per-project
    // ended totals and all descendants under the returned works.
    const { all, works, attentionCtx } = listWorks();
    const shown = currentWorksPerProject(works);
    const kids = descendants(all, shown);
    const taskIds = [...shown.map((t) => t.id), ...kids.map((t) => t.id)];
    const spansByTask = ledger.listRunSpans(taskIds);
    // `?view=summary`: the rail's own projection (a capsule per work), optionally narrowed to
    // one project and lead. The default answer is every field it always had.
    if (url.searchParams.get('view') === 'summary') {
      const project = url.searchParams.get('project');
      const rawLead = url.searchParams.get('lead');
      const leadId = rawLead === null ? undefined : (rawLead === 'root' || rawLead === '' ? null : rawLead);
      const matches = (task: { project_id: string | null; lead_id?: string | null }): boolean =>
        (project === null || task.project_id === project)
        && (leadId === undefined || (task.lead_id ?? null) === leadId);
      const capsule = (task: { id: string; title: string; state: string; project_id: string | null; lead_id?: string | null; summary?: WorkSummary }) => ({
        id: task.id,
        title: task.title,
        state: task.state,
        project_id: task.project_id,
        lead_id: task.lead_id ?? null,
        summary: task.summary ?? null,
        run_spans: spansByTask.get(task.id) ?? [],
      });
      const visible = shown.filter(matches);
      sendJson(response, 200, {
        tasks: visible.map(capsule),
        children: kids.filter(matches).map(capsule),
        ended_counts: endedCountsByProject(works),
      });
      return;
    }
    const batch = batchPresentContext([...shown, ...kids]);
    sendJson(response, 200, {
      tasks: shown.map((task) => ({ ...present(task, { prefer: false, leadNames, handoffs: attentionCtx.handoffs, attentionCtx, batch }), run_spans: spansByTask.get(task.id) ?? [] })),
      children: kids.map((task) => ({ ...present(task, { prefer: false, leadNames, handoffs: attentionCtx.handoffs, attentionCtx, batch }), run_spans: spansByTask.get(task.id) ?? [] })),
      ended_counts: endedCountsByProject(works),
    });
  }

  // Ended works, the most recently ended first, a page at a time: by project, optional lead,
  // and by words in the title or the work's id.
  function listEndedWorks({ request, response, url }: Asked): void {

    const count = (name: string, fallback: number, min: number, max: number): number => {
      const text = url.searchParams.get(name);
      if (text === null) return fallback;
      const value = Number(text);
      if (!/^\d+$/.test(text) || value < min || value > max) throw new InputError(`${name} 要是 ${min} 到 ${max} 之间的整数`);
      return value;
    };
    const limit = count('limit', 50, 1, 200);
    // Where the last page ended, as `next` gave it: the next page starts after that work in the
    // order of ending, so works that end or reopen between two reads move no page boundary.
    const after = url.searchParams.get('after');
    const cut = after === null ? null : /^([^|]*)\|([^|]+)$/.exec(after);
    if (after !== null && !cut) throw new InputError('after 要用上一页回答里的 next');
    const mark = cut ? { id: cut[2]!, summary: { ended_at: cut[1] || null } as WorkSummary } : null;
    const bound = (key: string) => {
      const raw = url.searchParams.get(key);
      if (raw === null) return undefined;
      const ms = Date.parse(raw);
      if (!Number.isFinite(ms)) throw new InputError('日期范围无效');
      return ms;
    };
    const from = bound('from'), to = bound('to');
    const project = url.searchParams.get('project');
    const rawLead = url.searchParams.get('lead');
    const words = (url.searchParams.get('q') ?? '').trim().toLowerCase();
    const { all, works, projectOf, attentionCtx } = listWorks();
    const leadNames = ledger.leadNamesById();
    const matched = works
      .filter(work => {
        const ms = Date.parse(work.summary.ended_at ?? work.updated_at);
        return (from === undefined || ms >= from) && (to === undefined || ms < to);
      })
      .filter((work) => ended(work)
        && (project === null || projectOf.get(work.id) === project)
        && (rawLead === null || (rawLead === 'root' || rawLead === '' ? (work.lead_id ?? null) === null : work.lead_id === rawLead))
        && (!words || work.title.toLowerCase().includes(words) || work.id.toLowerCase() === words))
      .sort(byEnding);
    const rest = mark ? matched.filter((work) => byEnding(mark, work) < 0) : matched;
    const page = rest.slice(0, limit);
    const kids = descendants(all, page);
    const rows = [...page, ...kids];
    const batch = batchPresentContext(rows);
    const spans = ledger.listRunSpans(rows.map(task => task.id));
    const describe = (task: typeof rows[number]) => ({
      ...present(task, { prefer: false, leadNames, handoffs: attentionCtx.handoffs, attentionCtx, batch }),
      run_spans: spans.get(task.id) ?? [],
    });
    const last = page.at(-1);
    sendJson(response, 200, {
      total: matched.length,
      works: page.map(describe),
      children: kids.map(describe),
      next: last && rest.length > limit ? `${last.summary.ended_at ?? ''}|${last.id}` : null,
    });
  }

  function listConsoleSessions({ response, visitor }: Asked & { visitor: Visitor }): void {
    sendJson(response, 200, { sessions: auth.listSessions(visitor.id), ...auth.sessionDurations() });
  }

  function revokeConsoleSession(asked: Asked & { visitor: Visitor }): void {
    const { response, params: [id], visitor } = asked;
    if (id === visitor.id) {
      logout(asked);
      return;
    }
    if (!auth.revokeSession(id!, { actor: `console:${visitor.id}` })) throw new HttpError(404, '这台设备已经退出');
    stream.detach(id!);
    sendJson(response, 200, { ok: true });
  }

  function revokeOtherConsoleSessions({ response, visitor }: Asked & { visitor: Visitor }): void {
    const ids = auth.revokeOthers(visitor.id, { actor: `console:${visitor.id}` });
    for (const id of ids) stream.detach(id);
    sendJson(response, 200, { ok: true });
  }

  function logout({ response, outside, visitor }: Asked & { visitor: Visitor }): void {
    const cleared = auth.logout(visitor.id, outside);
    stream.detach(visitor.id);
    response.setHeader('Set-Cookie', cleared);
    sendJson(response, 200, {});
  }

  async function pause({ request, response }: Asked): Promise<void> {
    const { paused } = await readJson(request);
    if (typeof paused !== 'boolean') throw new InputError('paused 应为布尔值');
    ledger.setPause(paused, { actor: CONSOLE_ACTOR });
    sendJson(response, 200, { dispatch: ledger.dispatchConditions() });
  }

  async function runPart({ response, params: [runId, part] }: Asked): Promise<void> {
    const run = ledger.getRun(runId!);
    switch (part) {
      case 'events': {
        if (!options.runner) throw new HttpError(503, '执行服务不可用');
        const { events, firstIndex, loaded, reason } = await options.runner.eventSnapshot(run);
        sendJson(response, 200, { run_id: run.id, events, first_index: firstIndex, loaded, ...(reason === undefined ? {} : { reason }) });
        break;
      }
      case 'snapshot': {
        const snapshot = ledger.readRunSnapshot(run);
        sendJson(response, 200, {
          run_id: run.id,
          snapshot,
          ...(typeof snapshot?.brief === 'string' ? { prompt_preview: roundPrompt(snapshot) } : {}),
          executor: executorOf(snapshot) ?? null,
        });
        break;
      }
      case 'trace':
        sendJson(response, 200, traceRun(ledger, run.id));
        break;
    }
  }

  async function runDiagnostics({ response, params: [runId], url }: Asked): Promise<void> {
    let run: RunRow;
    try {
      run = ledger.getRun(runId!);
    } catch (err) {
      if (err instanceof InputError && err.message.includes('不存在')) throw new HttpError(404, err.message);
      throw err;
    }
    const task = ledger.getTask(run.task_id);
    const trace = traceRun(ledger, run.id);
    const snapshot = options.runner
      ? await options.runner.eventSnapshot(run)
      : { events: [] as readonly NormalizedEvent[], firstIndex: 0, loaded: false, reason: '执行服务不可用' };
    const stderr = options.runner?.readStderrSnippet
      ? await options.runner.readStderrSnippet(run)
      : { head: [] as string[], tail: [] as string[], loaded: false, reason: undefined as string | undefined };
    const bundle = buildRunDiagnostics({
      run,
      task,
      trace,
      events: snapshot.events,
      firstIndex: snapshot.firstIndex,
      loaded: snapshot.loaded,
      reason: snapshot.reason ?? null,
      stderrHead: stderr.head,
      stderrTail: stderr.tail,
      stderrLoaded: stderr.loaded,
      stderrReason: stderr.reason ?? null,
      platformVersion: options.releases.version,
    });
    if (url.searchParams.get('download') === '1') {
      const safeId = run.id.replace(/[^A-Za-z0-9._-]/g, '_');
      response.setHeader('Content-Disposition', `attachment; filename="tycho-run-${safeId}-diagnostics.json"`);
      sendJson(response, 200, bundle, 2);
      return;
    }
    sendJson(response, 200, bundle);
  }

  async function taskFacts({ response, params: [taskId] }: Asked): Promise<void> {
    const task = ledger.getTask(taskId!);
    const runs = ledger.listRuns(task.id);
    const reviewChanges = ledger.reviewsOf(task.id).flatMap((review) =>
      ledger.listChanges({ taskId: review.id }).filter((change) => change.action === 'review.verdict'),
    );
    const changes = [...ledger.listChanges({ taskId: task.id }), ...reviewChanges];
    const eventsByRun = new Map<string, readonly NormalizedEvent[]>();
    const coverageByRun = new Map<string, { loaded: boolean; firstIndex?: number; reason?: string | null }>();
    if (options.runner) {
      const CONCURRENCY = 4;
      let cursor = 0;
      const worker = async () => {
        while (cursor < runs.length) {
          const run = runs[cursor++]!;
          try {
            const snap = await options.runner!.eventSnapshot(run);
            eventsByRun.set(run.id, snap.events);
            coverageByRun.set(run.id, { loaded: snap.loaded, firstIndex: snap.firstIndex, reason: snap.reason ?? null });
          } catch (err) {
            eventsByRun.set(run.id, []);
            coverageByRun.set(run.id, { loaded: false, reason: (err as Error).message || '读取执行事件失败' });
          }
        }
      };
      await Promise.all(Array.from({ length: Math.min(CONCURRENCY, runs.length) }, worker));
    } else {
      for (const run of runs) {
        coverageByRun.set(run.id, { loaded: false, reason: '执行服务不可用' });
      }
    }
    sendJson(response, 200, extractTaskFacts({ task, runs, changes, eventsByRun, coverageByRun }));
  }

  function desktopReleasesDir(): string | null {
    const base = options.dataDir ?? options.releases?.dataDir;
    return base ? join(base, 'desktop-releases') : null;
  }

  async function desktopLatest({ response, url }: Asked): Promise<void> {
    const platform = url.searchParams.get('platform')?.trim() || '';
    const arch = url.searchParams.get('arch')?.trim() || '';
    const key = platform && arch ? `${platform}-${arch}` : platform;
    const dir = desktopReleasesDir();
    const manifestPath = dir ? join(dir, 'latest.json') : null;
    if (dir && manifestPath && existsSync(manifestPath)) {
      try {
        const raw = JSON.parse(readFileSync(manifestPath, 'utf8')) as {
          version?: unknown;
          published_at?: unknown;
          notes?: unknown;
          platforms?: Record<string, { filename?: unknown; sha256?: unknown; size?: unknown; installer_filename?: unknown; installer_sha256?: unknown }>;
        };
        const version = typeof raw.version === 'string' && raw.version.trim() ? raw.version.trim() : null;
        if (version && raw.platforms && typeof raw.platforms === 'object') {
          const picked = key ? raw.platforms[key] : undefined;
          const safeArtifact = (entry: { filename?: unknown; sha256?: unknown; size?: unknown; installer_filename?: unknown; installer_sha256?: unknown } | undefined) => {
            if (!entry || typeof entry.filename !== 'string' || !nameIsSafe(entry.filename)) return null;
            const sha256 = typeof entry.sha256 === 'string' && /^[0-9a-fA-F]{64}$/.test(entry.sha256) ? entry.sha256.toLowerCase() : null;
            if (!sha256 || !existsSync(join(dir, entry.filename))) return null;
            const installerFilename = typeof entry.installer_filename === 'string' && nameIsSafe(entry.installer_filename) && existsSync(join(dir, entry.installer_filename))
              ? entry.installer_filename
              : null;
            const installerSha256 = installerFilename && typeof entry.installer_sha256 === 'string' && /^[0-9a-fA-F]{64}$/.test(entry.installer_sha256)
              ? entry.installer_sha256.toLowerCase()
              : null;
            return {
              filename: entry.filename,
              sha256,
              size: typeof entry.size === 'number' && Number.isFinite(entry.size) ? entry.size : statSync(join(dir, entry.filename)).size,
              url: `/api/desktop/download/${encodeURIComponent(entry.filename)}`,
              ...(installerFilename && installerSha256 ? {
                installer_filename: installerFilename,
                installer_sha256: installerSha256,
                installer_url: `/api/desktop/download/${encodeURIComponent(installerFilename)}`,
              } : {}),
            };
          };
          const artifact = key ? safeArtifact(picked) : null;
          const platforms = Object.fromEntries(
            Object.entries(raw.platforms)
              .map(([k, v]) => [k, safeArtifact(v)] as const)
              .filter(([, v]) => v !== null),
          );
          sendJson(response, 200, {
            version,
            published_at: typeof raw.published_at === 'string' ? raw.published_at : null,
            notes: typeof raw.notes === 'string' ? raw.notes : null,
            ...(key ? { artifact } : {}),
            platforms,
          });
          return;
        }
      } catch {
        // Fall through to unified Host release bridge below.
      }
    }
    // Bridge unified GitHub Release desktop binaries through Host so legacy `v0.2.0`–`v0.2.3`
    // desktop clients and intranet clients receive verified same-origin desktop updates.
    if (options.hostUpdate?.desktopLatestManifest) {
      try {
        const bridged = await options.hostUpdate.desktopLatestManifest(key || undefined);
        if (bridged) {
          sendJson(response, 200, bridged);
          return;
        }
      } catch {
        // Return version: null on transient upstream error.
      }
    }
    sendJson(response, 200, { version: null });
  }

  async function desktopDownload({ response, params }: Asked): Promise<void> {
    const dir = desktopReleasesDir();
    const rawName = params[0] ?? '';
    let name: string;
    try { name = decodeURIComponent(rawName); } catch { throw new HttpError(400, '无效的文件名'); }
    if (!nameIsSafe(name) || !/\.(exe|dmg|AppImage|deb)$/i.test(name)) {
      throw new HttpError(404, '未找到桌面端安装包');
    }

    let filePath: string | null = null;
    // 1. Prefer locally hosted desktop-releases/latest.json artifacts when explicitly registered.
    if (dir) {
      const manifestPath = join(dir, 'latest.json');
      if (existsSync(manifestPath)) {
        try {
          const raw = JSON.parse(readFileSync(manifestPath, 'utf8')) as {
            platforms?: Record<string, { filename?: unknown; installer_filename?: unknown }>;
          };
          const registered = new Set<string>();
          for (const entry of Object.values(raw.platforms ?? {})) {
            if (typeof entry?.filename === 'string' && nameIsSafe(entry.filename)) registered.add(entry.filename);
            if (typeof entry?.installer_filename === 'string' && nameIsSafe(entry.installer_filename)) registered.add(entry.installer_filename);
          }
          if (registered.has(name)) filePath = join(dir, name);
        } catch {
          // Fall through to bridged unified release cache.
        }
      }
    }
    // 2. Otherwise download, SHA-256 verify, and cache from the unified GitHub Release.
    if (!filePath && options.hostUpdate?.resolveDesktopDownload) {
      filePath = await options.hostUpdate.resolveDesktopDownload(name);
    }
    if (!filePath) throw new HttpError(404, '未找到桌面端安装包');

    let st: ReturnType<typeof lstatSync>;
    try {
      st = lstatSync(filePath);
    } catch {
      throw new HttpError(404, '未找到桌面端安装包');
    }
    if (!st.isFile() || st.isSymbolicLink()) throw new HttpError(404, '未找到桌面端安装包');
    const stream = createReadStream(filePath);
    let headersSent = false;
    stream.on('open', () => {
      headersSent = true;
      response.writeHead(200, {
        'Content-Type': 'application/octet-stream',
        'Content-Length': String(st.size),
        'Content-Disposition': `attachment; filename="${name}"`,
        'Cache-Control': 'public, max-age=3600',
      });
      stream.pipe(response);
    });
    stream.on('error', () => {
      if (!headersSent && !response.headersSent) {
        sendJson(response, 404, { error: '未找到桌面端安装包' });
      } else {
        response.destroy();
      }
    });
    response.on('close', () => {
      if (!stream.destroyed) stream.destroy();
    });
  }

  const selfCheck = async ({ response }: Asked): Promise<void> => sendJson(response, 200, { checks: await options.doctor() });

  // What a Router's or a Lead's knowledge material costs, block by block, for the context preview.
  // The blocks are exactly what `routerKnowledgeMaterial` returns; the byte counts are the
  // authority and the token figures are the console's display-only estimate.
  const materialBlocks = (material: RouterMaterial, limitBytes: number, limitLabel: string) => {
    const source: { id: ContextPreviewBlock['id']; label: string; text: string }[] = [
      { id: 'wiki_resident', label: '常驻 Wiki 正文', text: material.residentText },
      { id: 'wiki_catalog', label: 'Wiki 目录与技能目录', text: material.catalog },
    ];
    const blocks: ContextPreviewBlock[] = source.filter((part) => part.text !== '').map((part) => {
      const bytes = Buffer.byteLength(part.text, 'utf8');
      return { id: part.id, label: part.label, bytes, tokens: estimateContextTokens(bytes) };
    });
    const text = source.map((part) => part.text).filter((each) => each !== '').join('\n\n');
    const bytes = Buffer.byteLength(text, 'utf8');
    return { limit_bytes: limitBytes, limit_label: limitLabel, blocks, text,
      total: { bytes, tokens: estimateContextTokens(bytes), over_limit: bytes > limitBytes } };
  };

  // The Wiki's own operations, shared by the two entrances that reach them: a signed-in browser (the
  // console's Knowledge page) and this machine's own `tycho wiki` command (cli/wiki.ts). They differ
  // only in who they are — a console session, or the local token in `service.json` — so each names
  // its own `actor`, the party the ledger records, and both rows call this one implementation.
  // Nothing here is a second way to write a Wiki.
  const wikiPage = async ({ response }: Asked) => {
    await ledger.wiki.ensureDefaultVault();
    sendJson(response, 200, {
      vaults: ledger.wiki.listVaults(),
      projects: ledger.listProjects().map(({ id, name }) => ({ id, name })),
      patrol: {
        interval_ms: options.settings.get('wiki.patrolIntervalMs'),
        sync_remote: options.settings.get('wiki.patrolSyncRemote'),
      },
    });
  };
  const wikiVaultPatch = (actor: string) => async ({ request, response, params: [id] }: Asked) => {
    const body = await readJson(request);
    sendJson(response, 200, {
      vault: await ledger.wiki.updateVault(id!, {
        ...(Object.hasOwn(body, 'is_default') ? { is_default: body.is_default } : {}),
        ...(Object.hasOwn(body, 'branch') ? { branch: body.branch } : {}),
        ...(Object.hasOwn(body, 'description') ? { description: body.description } : {}),
        ...(Object.hasOwn(body, 'remote_url') ? { remote_url: body.remote_url } : {}),
        ...(Object.hasOwn(body, 'default_access') ? { default_access: body.default_access } : {}),
        ...(Object.hasOwn(body, 'default_path_prefixes') ? { default_path_prefixes: body.default_path_prefixes } : {}),
      }, { actor }),
    });
  };
  const wikiPages = ({ response, params: [id] }: Asked) => sendJson(response, 200, { pages: ledger.wiki.listPages(id!) });
  // The Audit Feed: what the ledger kept of every commit, newest first, no bodies. `?path=` narrows
  // it to one page, `?limit=` bounds one answer and `?cursor=` is the opaque position the previous
  // answer ended at — the `next_cursor` it returned, `(at, commit_sha)`. One row past the limit is
  // asked for, so "there is more" is a fact about the ledger rather than a full-looking page.
  const WIKI_COMMITS_DEFAULT = 50;
  const WIKI_COMMITS_MAX = 200;
  const wikiCommits = ({ url, response, params: [id] }: Asked) => {
    const rawLimit = url.searchParams.get('limit');
    const asked = rawLimit === null ? WIKI_COMMITS_DEFAULT : Number(rawLimit);
    if (!Number.isInteger(asked) || asked < 1) throw new InputError('limit 要是一个正整数');
    const limit = Math.min(asked, WIKI_COMMITS_MAX);
    const path = url.searchParams.get('path');
    const cursor = url.searchParams.get('cursor');
    const rows = ledger.wiki.listCommits({
      vaultId: id!,
      ...(path === null || path === '' ? {} : { path }),
      limit: limit + 1,
      ...(cursor === null || cursor === '' ? {} : { cursor }),
    });
    const commits = rows.length > limit ? rows.slice(0, limit) : rows;
    const last = commits[commits.length - 1];
    sendJson(response, 200, {
      commits,
      next_cursor: rows.length > limit && last !== undefined ? `${last.at}|${last.commit_sha}` : null,
    });
  };
  const wikiRevert = (actor: string) => async ({ request, response, params: [id] }: Asked) => {
    const body = await readJson(request);
    const commit = typeof body.commit === 'string' ? body.commit.trim() : '';
    if (commit === '') throw new InputError('要给出要回退的提交号');
    sendJson(response, 200, await ledger.wiki.revertCommit(id!, commit, { actor }));
  };
  const wikiPush = (actor: string) => async ({ response, params: [id] }: Asked) => {
    sendJson(response, 200, await ledger.wiki.pushVault(id!, { actor }));
  };
  // The one page write there is: what `write_wiki`, `deprecatePage` and the console ask for,
  // straight into the vault's own serialized commit queue. It answers with the commit it made —
  // never with a proposal, whose whole lifecycle this tree no longer has.
  const wikiSubmitUpdate = (actor: string) => async ({ request, response, params: [id] }: Asked) => {
    const body = await readJson(request);
    sendJson(response, 200, await ledger.wiki.submitUpdate({
      vault_id: id!,
      path: body.path,
      new_content: body.new_content,
      project_id: typeof body.project_id === 'string' && body.project_id ? body.project_id : null,
      rationale: body.rationale,
      base_content_sha256: body.base_content_sha256,
      base_mutation_version: body.base_mutation_version,
      base_commit: body.base_commit,
      base_blob: body.base_blob,
      operation_key: body.operation_key ?? body.request_id,
    }, { actor }));
  };

  // Every route there is. The first match from the top answers.
  const routes: Route[] = [
    // For this machine's own processes, each showing the token it was given.
    { method: 'POST', path: '/tools/list', token: () => session.toolTokens(), handle: ({ request, response }: Asked) => listTools(request, response) },
    { method: 'POST', path: '/tools/call', token: () => session.toolTokens(), handle: ({ request, response }: Asked) => callTool(request, response) },
    { method: 'POST', path: '/api/login-links', token: () => loginToken, handle: createLoginLink },
    { method: 'POST', path: '/api/shutdown', token: () => shutdownToken, handle: shutdown },
    { method: 'GET', path: '/api/instance', token: () => shutdownToken, handle: ({ response }: Asked) => sendJson(response, 200, options.instance()) },
    // What only this service knows about the release it is running: a command putting a
    // new one in place asks here, and stops the service through this same token.
    { method: 'GET', path: '/api/release-check', token: () => shutdownToken, handle: ({ response }: Asked) => sendJson(response, 200, options.releaseCheck()) },
    { method: 'POST', path: '/api/drain', token: () => shutdownToken, handle: async ({ response }: Asked) => sendJson(response, 200, await options.drain()) },
    // The command on this machine asks with the token from service.json; a browser asks
    // with its cookie, further down.
    { method: 'GET', path: '/api/doctor', token: () => shutdownToken, ifShown: true, handle: selfCheck },
    {
      method: 'GET', path: '/api/settings', token: () => shutdownToken, ifShown: true,
      handle: async ({ request, response, url }: Asked) => sendJson(response, 200, await settingsPage(url.searchParams.get('include_internal') === '1')),
    },
    {
      method: 'PUT', path: SETTING, token: () => shutdownToken, ifShown: true,
      handle: ({ request, response, params }: Asked) => changeSetting(request, response, params[0]!, { actor: 'cli', includeInternal: true }),
    },
    {
      method: 'DELETE', path: SETTING, token: () => shutdownToken, ifShown: true,
      handle: ({ request, response, params }: Asked) => changeSetting(request, response, params[0]!, { actor: 'cli', includeInternal: true }),
    },
    // The Wiki, for the command on this machine (cli/wiki.ts). Each of these sits above the browser
    // row for the same path — `ifShown` leaves a request without a token to it — so the command and
    // the console's Knowledge page run the one implementation and cannot drift apart. The token
    // route carries no `outside`: the gateway cannot reach it at all.
    { method: 'GET', path: '/api/wiki', token: () => shutdownToken, ifShown: true, handle: wikiPage },
    { method: 'GET', path: '/api/wiki/vaults/:id/commits', token: () => shutdownToken, ifShown: true, handle: wikiCommits },
    { method: 'GET', path: '/api/wiki/vaults/:id/pages', token: () => shutdownToken, ifShown: true, handle: wikiPages },
    { method: 'POST', path: '/api/wiki/vaults/:id/revert', token: () => shutdownToken, ifShown: true, handle: wikiRevert('cli') },
    { method: 'POST', path: '/api/wiki/vaults/:id/push', token: () => shutdownToken, ifShown: true, handle: wikiPush('cli') },

    { method: 'GET', path: '/api/desktop/latest', anonymous: true, outside: true, handle: desktopLatest },
    { method: 'GET', path: '/api/desktop/download/:name', anonymous: true, outside: true, handle: desktopDownload },

    // Signing in.
    { method: 'GET', path: '/login', anonymous: true, outside: true, handle: ({ response }) => sendPage(response, 200, enterPage(imLoginChannels(), { hasPassphrase: auth.hasPassphrase() })) },
    { method: 'POST', path: '/login', anonymous: true, outside: true, handle: exchangeLink },
    { method: 'POST', path: '/login/passphrase', anonymous: true, outside: true, handle: loginWithPassphrase },

    { method: 'POST', path: '/login/device', anonymous: true, outside: true, handle: beginDeviceLogin },
    { method: 'GET', path: DEVICE_LOGIN, anonymous: true, outside: true, handle: waitDeviceLogin },

    // What the pages read and do.
    { method: 'GET', path: '/api/auth/passphrase', outside: true, handle: ({ response }) => sendJson(response, 200, { enabled: auth.hasPassphrase() }) },
    { method: 'PUT', path: '/api/auth/passphrase', outside: true, handle: setPassphrase },
    { method: 'DELETE', path: '/api/auth/passphrase', outside: true, handle: clearPassphrase },
    { method: 'POST', path: '/api/admissions/lookup', outside: true, handle: asked => admission(asked, 'lookup') },
    { method: 'POST', path: '/api/admissions/approve', outside: true, handle: asked => admission(asked, 'approve') },
    { method: 'POST', path: '/api/admissions/reject', outside: true, handle: asked => admission(asked, 'reject') },
    { method: 'GET', path: '/api/console-sessions', outside: true, handle: listConsoleSessions },
    { method: 'POST', path: '/api/console-sessions/:id/revoke', outside: true, handle: revokeConsoleSession },
    { method: 'POST', path: '/api/console-sessions/revoke-others', outside: true, handle: revokeOtherConsoleSessions },
    { method: 'GET', path: '/api/messages', outside: true, handle: listMessages },
    { method: 'POST', path: '/api/messages', outside: true, handle: ({ request, response }) => postMessage(request, response) },
    { method: 'GET', path: '/api/stream', outside: true, handle: attachStream },
    { method: 'GET', path: '/api/state', outside: true, handle: ({ response }) => sendJson(response, 200, stateOf()) },
    { method: 'GET', path: '/api/status', outside: true, handle: ({ response }) => sendJson(response, 200, stateOf()) },
    { method: 'GET', path: '/api/tasks', outside: true, handle: listTasks },
    { method: 'GET', path: '/api/tasks/ended', outside: true, handle: listEndedWorks },
    { method: 'GET', path: '/api/summary', outside: true, handle: ({ response, visitor }) => sendJson(response, 200, summary(visitor)) },
    {
      method: 'GET', path: '/api/approvals', outside: true,
      handle: ({ response, url }) => {
        const state = url.searchParams.get('state');
        const projectId = url.searchParams.get('project_id');
        const rawLead = url.searchParams.get('lead_id');
        const leadId = rawLead === null ? undefined : (rawLead === 'root' || rawLead === '' ? null : rawLead);
        const limitRaw = url.searchParams.get('limit');
        const parsedLimit = limitRaw ? Number(limitRaw) : undefined;
        const limit = parsedLimit !== undefined && Number.isInteger(parsedLimit) && parsedLimit > 0 ? Math.min(parsedLimit, 500) : undefined;
        const order = url.searchParams.get('order');
        const newestFirst = order === 'desc';
        sendJson(response, 200, { approvals: approvalCards(state, { projectId, ...(leadId !== undefined ? { leadId } : {}), limit, newestFirst }) });
      },
    },
    { method: 'POST', path: '/api/interrupt', outside: true, handle: ({ request, response }) => interrupt(request, response) },
    { method: 'GET', path: '/api/messages/unassigned', outside: true, handle: ({ response }) => sendJson(response, 200, { messages: ledger.unassignedMessages() }) },
    { method: 'POST', path: '/api/messages/assign', outside: true, handle: ({ request, response }) => assignMessages(request, response) },
    { method: 'POST', path: '/api/logout', outside: true, handle: logout },
    { method: 'GET', path: '/api/overview', outside: true, handle: ({ response }) => sendJson(response, 200, measure('overview', overview)) },
    { method: 'POST', path: '/api/pause', outside: true, handle: pause },
    {
      method: 'POST', path: '/api/restore/confirm', outside: true,
      handle({ response }) {
        ledger.confirmRestore({ actor: CONSOLE_ACTOR });
        sendJson(response, 200, { confirmed: true });
      },
    },
    { method: 'POST', path: '/api/backup', outside: true, handle: async ({ response }) => sendJson(response, 200, await options.backup.trigger()) },
    {
      method: 'GET', path: '/api/settings', outside: true,
      handle: async ({ request, response, url }) => sendJson(response, 200, await settingsPage(url.searchParams.get('include_internal') === '1')),
    },
    {
      method: 'GET', path: '/api/themes', outside: true,
      handle({ response }) {
        const dir = options.dataDir ?? options.releases?.dataDir;
        if (!dir) return sendJson(response, 200, { dir: null, themes: [] });
        sendJson(response, 200, { dir: themesDirOf(dir), themes: listDirectoryThemes(dir) });
      },
    },
    {
      method: 'POST', path: '/api/themes', outside: true,
      async handle({ request, response }) {
        const dir = requireDataDir();
        const body = await readJson(request);
        const saved = saveDirectoryTheme(dir, body);
        if (!saved.ok) throw new HttpError(400, saved.error);
        sendJson(response, 200, { dir: themesDirOf(dir), theme: saved.pack });
      },
    },
    {
      method: 'DELETE', path: '/api/themes/:id', outside: true,
      handle({ response, params }) {
        const dir = requireDataDir();
        const removed = deleteDirectoryTheme(dir, params[0]!);
        if (!removed) throw new HttpError(404, '找不到这个主题插件');
        sendJson(response, 200, { deleted: true });
      },
    },
    {
      method: 'GET', path: '/api/locales', outside: true,
      handle({ response }) {
        const dir = options.dataDir ?? options.releases?.dataDir;
        if (dir) syncDirectoryLocales(dir);
        sendJson(response, 200, {
          dir: dir ? localesDirOf(dir) : null,
          active: getActiveLocale(),
          locales: listLocalePackSummaries(),
        });
      },
    },
    {
      method: 'GET', path: '/api/locales/template', outside: true,
      handle({ url, response }) {
        const dir = options.dataDir ?? options.releases?.dataDir;
        if (dir) syncDirectoryLocales(dir);
        const base = url.searchParams.get('base') ?? 'en';
        sendJson(response, 200, exportLocaleTemplate(normalizeLocale(base)));
      },
    },
    {
      method: 'GET', path: '/api/locales/:id', outside: true,
      handle({ response, params }) {
        const dir = options.dataDir ?? options.releases?.dataDir;
        if (dir) syncDirectoryLocales(dir);
        const pack = getLocalePack(params[0]!);
        if (!pack) throw new HttpError(404, `Language pack not found: ${params[0]}`);
        sendJson(response, 200, {
          pack,
          resolved_messages: getResolvedMessages(pack.id),
        });
      },
    },
    {
      method: 'POST', path: '/api/locales', outside: true,
      async handle({ request, response }) {
        const dir = requireDataDir();
        const body = await readJson(request);
        const saved = saveDirectoryLocale(dir, body);
        if (!saved.ok) throw new HttpError(400, saved.error);
        const active = normalizeLocale(options.settings.get('ui.locale'));
        setActiveLocale(active);
        sendJson(response, 200, {
          dir: localesDirOf(dir),
          locale: saved.pack,
          locales: listLocalePackSummaries(),
        });
      },
    },
    {
      method: 'DELETE', path: '/api/locales/:id', outside: true,
      handle({ response, params }) {
        const dir = requireDataDir();
        const removed = deleteDirectoryLocale(dir, params[0]!);
        if (!removed) throw new HttpError(404, '找不到这个扩展语言包');
        const active = normalizeLocale(options.settings.get('ui.locale'));
        setActiveLocale(active);
        sendJson(response, 200, {
          deleted: true,
          active: getActiveLocale(),
          locales: listLocalePackSummaries(),
        });
      },
    },
    { method: 'GET', path: '/api/doctor', outside: true, handle: selfCheck },

    {
      method: 'GET', path: '/api/machines', outside: true,
      handle: ({ request, response }) => {
        const allMachines = options.machines.list();
        const fleetBatch = batchMachineFleet();

        const mappedMachines = allMachines.map((machine) => machineView(machine, fleetBatch));
        const versions = new Map(mappedMachines.map(m => [m.id, m.pool_version]));
        const computeBatch = {
          providerByPool: typeof ledger.describePoolProviders === 'function' ? ledger.describePoolProviders() : undefined,
          instances: typeof ledger.computePool?.listInstances === 'function' ? ledger.computePool.listInstances() : undefined,
          openOps: typeof ledger.computePool?.listOperations === 'function' ? ledger.computePool.listOperations({ openOnly: true }) : undefined,
        };
        const pools = (ledger.nodePools?.listPools() ?? []).map(pool =>
          buildPoolView(pool, allMachines, fleetBatch.roundsByMachine, m => versions.get(m.id) ?? null, computeBatch));
        sendJson(response, 200, {
          machines: mappedMachines,
          fleet_counts: computeFleetMachineCounts(mappedMachines),
          pools,
          invites: ledger.listInvites().map(inviteView),
          host_machine: ledger.hostMachine(),
          host_version: options.releases.version,
          public_url: options.publicUrl?.() || null,
        });
      },
    },
    {
      method: 'GET', path: '/api/pools', outside: true,
      handle: ({ request, response }) => {
        const allMachines = options.machines.list();
        const roundsByMachine = typeof ledger.roundsByMachine === 'function' ? ledger.roundsByMachine() : undefined;
        const computeBatch = {
          providerByPool: typeof ledger.describePoolProviders === 'function' ? ledger.describePoolProviders() : undefined,
          instances: typeof ledger.computePool?.listInstances === 'function' ? ledger.computePool.listInstances() : undefined,
          openOps: typeof ledger.computePool?.listOperations === 'function' ? ledger.computePool.listOperations({ openOnly: true }) : undefined,
        };

        const pools = ledger.nodePools.listPools().map((pool) => buildPoolView(pool, allMachines, roundsByMachine, memberVersion, computeBatch));
        sendJson(response, 200, { pools });
      },
    },
    {
      method: 'POST', path: '/api/pools', outside: true,
      handle: async ({ request, response }) => {
        requireSteady('新建算力池');
        const body = await readJson(request);
        const created = ledger.nodePools.createPool({
          id: body.id as string,
          name: body.name as string,
          description: body.description as string | null | undefined,
          project_ids: body.project_ids as string[] | null | undefined,
          max_nodes: body.max_nodes as number | null | undefined,
          trust_local_executors: body.trust_local_executors as string[] | null | undefined,
          tier_defaults: body.tier_defaults as PoolTierDefaultsPatch | undefined,
          token_ttl_ms: body.token_ttl_ms as number | null | undefined,
          ...(body.provider_binding !== undefined ? { provider_binding: body.provider_binding as ProviderBinding | null } : {}),
        }, { actor: CONSOLE_ACTOR });
        stream.publish('changed', {});
        sendJson(response, 201, {
          pool: buildPoolView(created.pool),
          token: created.token,
        });
      },
    },
    {
      method: 'PUT', path: '/api/pools/:id', outside: true,
      handle: async ({ request, response, params }) => {
        requireSteady('修改算力池');
        const body = await readJson(request);

        const pool = ledger.nodePools.updatePool(accountId(params[0]!), {
          ...(body.name !== undefined ? { name: body.name as string } : {}),
          ...(body.description !== undefined ? { description: body.description as string | null } : {}),
          ...(body.project_ids !== undefined ? { project_ids: body.project_ids as string[] | null } : {}),
          ...(body.max_nodes !== undefined ? { max_nodes: body.max_nodes as number | null } : {}),
          ...(body.trust_local_executors !== undefined ? { trust_local_executors: body.trust_local_executors as string[] | null } : {}),
          ...(body.tier_defaults !== undefined ? { tier_defaults: body.tier_defaults as PoolTierDefaultsPatch } : {}),
          ...(body.provider_binding !== undefined ? { provider_binding: body.provider_binding as ProviderBinding | null } : {}),
        }, { actor: CONSOLE_ACTOR });
        stream.publish('changed', {});
        sendJson(response, 200, {
          pool: buildPoolView(pool),
        });
      },
    },
    {
      method: 'GET', path: '/api/pools/:id/compute', outside: true,
      handle: async ({ response, params, url }) => {
        const poolId = accountId(params[0]!);
        const pool = ledger.nodePools.getPool(poolId);
        if (!pool) throw new NotFoundError(`算力池不存在：${poolId}`);
        const resourceUidFilter = url.searchParams.get('resource_uid') ?? undefined;
        const openOnly = url.searchParams.get('open_only') === '1';
        const includeParkEligibility = url.searchParams.get('include_park_eligibility') === '1';

        const provider = presentProviderDiagnostic(ledger.describePoolProvider(poolId));
        const views = ledger.computePool.listInstances(poolId)
          .filter((entry) => resourceUidFilter === undefined || entry.instance.resourceUid === resourceUidFilter);
        const instances = includeParkEligibility
          ? await Promise.all(views.map(async (view) => {
              if (view.instance.state === 'destroyed') return presentComputeInstance(view, null);
              const eligibility = await ledger.computePool.evaluatePark({
                poolId,
                resourceUid: view.instance.resourceUid,
              });
              return presentComputeInstance(view, eligibility);
            }))
          : views.map((view) => presentComputeInstance(view));
        const openOperations = ledger.computePool.listOperations({
          poolId,
          ...(resourceUidFilter !== undefined ? { resourceUid: resourceUidFilter } : {}),
          openOnly: true,
        }).map(presentComputeOperation);
        const operations = openOnly
          ? openOperations
          : ledger.computePool.listOperations({
              poolId,
              ...(resourceUidFilter !== undefined ? { resourceUid: resourceUidFilter } : {}),
            }).map(presentComputeOperation);

        sendJson(response, 200, {
          pool_id: poolId,
          provider,
          instances,
          open_operations: openOperations,
          operations,
        });
      },
    },
    {
      method: 'POST', path: '/api/pools/:id/compute/park', outside: true,
      handle: async ({ request, response, params }) => {
        requireSteady('休眠算力池实例');
        const poolId = accountId(params[0]!);
        if (!ledger.nodePools.getPool(poolId)) throw new NotFoundError(`算力池不存在：${poolId}`);
        const body = await readJson(request);
        const operationId = body.operation_id === undefined ? ulid() : (body.operation_id as string);
        const handle = await ledger.computePool.requestPark({
          poolId,
          resourceUid: body.resource_uid as string,
          operationId,
          expectedRevision: body.expected_revision as number,
        });
        stream.publish('changed', {});
        sendJson(response, 200, { ok: true, ...presentComputeHandle(handle, poolId) });
      },
    },
    {
      method: 'POST', path: '/api/pools/:id/compute/wake', outside: true,
      handle: async ({ request, response, params }) => {
        requireSteady('唤醒算力池实例');
        const poolId = accountId(params[0]!);
        if (!ledger.nodePools.getPool(poolId)) throw new NotFoundError(`算力池不存在：${poolId}`);
        const body = await readJson(request);
        if (Array.isArray(body.requests)) {
          const requests: PoolWakeItem[] = body.requests.map((raw) => {
            const item = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
            return {
              resourceUid: item.resource_uid as string,
              operationId: item.operation_id === undefined ? ulid() : (item.operation_id as string),
              expectedRevision: item.expected_revision as number,
            };
          });
          const outcomes = await ledger.computePool.requestWakeForPool({ poolId, requests });
          stream.publish('changed', {});
          sendJson(response, 200, {
            ok: true,
            outcomes: outcomes.map((entry) => ({
              resource_uid: entry.resourceUid,
              handle: entry.handle ? presentComputeHandle(entry.handle, poolId) : null,
              error: entry.error,
            })),
          });
          return;
        }
        const operationId = body.operation_id === undefined ? ulid() : (body.operation_id as string);
        const handle = await ledger.computePool.requestWake({
          poolId,
          resourceUid: body.resource_uid as string,
          operationId,
          expectedRevision: body.expected_revision as number,
        });
        stream.publish('changed', {});
        sendJson(response, 200, { ok: true, ...presentComputeHandle(handle, poolId) });
      },
    },
    {
      method: 'POST', path: '/api/pools/:id/compute/reconcile', outside: true,
      handle: async ({ request, response, params }) => {
        requireSteady('核实算力池操作');
        const poolId = accountId(params[0]!);
        if (!ledger.nodePools.getPool(poolId)) throw new NotFoundError(`算力池不存在：${poolId}`);
        const body = await readJson(request).catch(() => ({} as Record<string, unknown>));
        let outcomes;
        if (typeof body.operation_id === 'string' && body.operation_id.length > 0) {
          const existing = ledger.computePool.getOperation(body.operation_id);
          if (!existing || existing.poolId !== poolId) {
            throw new NotFoundError(`算力池 ${poolId} 不存在操作：${body.operation_id}`);
          }
          outcomes = [await ledger.computePool.reconcileOperation(body.operation_id)];
        } else {
          outcomes = await ledger.computePool.reconcilePool(poolId);
        }
        stream.publish('changed', {});
        sendJson(response, 200, {
          ok: true,
          outcomes: outcomes.map((entry) => ({
            operation_id: entry.operationId,
            resource_uid: entry.resourceUid,
            state: entry.state,
            settled: entry.settled,
            operation: presentComputeOperation(entry.operation),
            instance: entry.instance
              ? presentComputeInstance(
                  ledger.computePool.getInstance(entry.instance.resourceUid) ?? {
                    instance: entry.instance,
                    providerConfigured: ledger.computePool.providerConfigured(poolId),
                    openOperation: null,
                  },
                )
              : null,
            error: entry.error,
          })),
        });
      },
    },
    {
      method: 'DELETE', path: '/api/pools/:id', outside: true,
      handle: ({ response, params, url }) => {
        requireSteady('删除算力池');
        const id = accountId(params[0]!);
        ledger.transaction(() => {
          if (url.searchParams.get('empty') === '1') {
            const pool = ledger.nodePools.getPool(id);
            if (!pool) throw new NotFoundError(`算力池不存在：${id}`);
            if (!poolIsEmpty(buildPoolView(pool))) throw new HttpError(409, '池里仍有节点、受管实例、待核实操作或排队任务');
          }
          ledger.nodePools.deletePool(id, { actor: CONSOLE_ACTOR });
        });
        stream.publish('changed', {});
        sendJson(response, 200, { ok: true });
      },
    },
    {
      method: 'POST', path: '/api/pools/:id/token/rotate', outside: true,
      handle: async ({ request, response, params }) => {
        requireSteady('轮换算力池令牌');
        const body = await readJson(request).catch(() => ({} as Record<string, unknown>));
        const rotated = ledger.nodePools.rotatePoolToken(
          accountId(params[0]!),
          { ttlMs: body.token_ttl_ms as number | null | undefined },
          { actor: CONSOLE_ACTOR },
        );
        stream.publish('changed', {});
        sendJson(response, 200, {
          token: rotated.token,
          token_prefix: rotated.pool.tokenPrefix,
          token_expires_at: rotated.pool.tokenExpiresAt,
        });
      },
    },
    {
      method: 'DELETE', path: '/api/pools/:id/token', outside: true,
      handle: ({ response, params }) => {
        requireSteady('撤销算力池令牌');
        const pool = ledger.nodePools.revokePoolToken(accountId(params[0]!), { actor: CONSOLE_ACTOR });
        stream.publish('changed', {});
        sendJson(response, 200, { ok: true, has_token: pool.hasToken });
      },
    },
    {
      method: 'POST', path: '/api/machines/:id/retire', outside: true,
      handle: async ({ request, response, params }) => {
        const id = accountId(params[0]!);
        const body = await readJson(request).catch(() => ({} as Record<string, unknown>));
        const retireOptions = {
          ...(typeof body.reason === 'string' ? { reason: body.reason } : {}),
          force: body.force === true,
          keepExternal: body.keep_external === true,
        };
        if (!retireOptions.force) {
          const rounds = ledger.roundsOn(id);
          const unfinished = ledger.nodePools.unfinishedTasksOnMachine(id);
          if (rounds.active > 0 || unfinished.length > 0) {
            try {
              ledger.retirePoolNode(id, retireOptions, { actor: CONSOLE_ACTOR });
            } catch (err) {
              sendJson(response, 409, {
                error: (err as Error).message,
                needs_force: true,
                active_runs: rounds.active,
                unfinished_tasks: unfinished,
              });
              return;
            }
          }
        }
        const { machine, externalId } = ledger.retirePoolNode(
          id,
          retireOptions,
          { actor: CONSOLE_ACTOR },
        );
        let signaled = false;
        if (options.nodes.connected(machine.id) && options.nodes.send && ledger.roundsOn(machine.id).active === 0) {
          try {
            await options.nodes.send(machine.id, { kind: 'retire' });
            signaled = true;
          } catch {
            // Dispatcher sweep retries if momentarily disconnected.
          }
        }
        stream.publish('changed', {});
        sendJson(response, 200, { ok: true, machine_id: machine.id, external_id: externalId, retire_sent: signaled });
      },
    },
    {
      method: 'POST', path: '/api/machines/:id/destroyed', outside: true,
      handle: ({ response, params }) => {
        const updated = ledger.confirmMachineDestroyed(accountId(params[0]!), { actor: CONSOLE_ACTOR });
        stream.publish('changed', {});
        sendJson(response, 200, { ok: true, machine_id: updated.id, destroyed_at: updated.destroyedAt ?? null });
      },
    },
    {
      method: 'POST', path: '/api/machines/:id/retained', outside: true,
      handle: ({ response, params }) => {
        const { machine, retained } = ledger.confirmMachineRetained(accountId(params[0]!), { actor: CONSOLE_ACTOR });
        stream.publish('changed', {});
        sendJson(response, 200, { ok: true, machine_id: machine.id, retained_at: retained.at, retained_by: retained.by });
      },
    },
    {
      method: 'GET', path: '/api/executors/updates', outside: true,
      handle: ({ response }) => {
        if (!options.executorUpdates) throw new HttpError(503, '执行器更新服务未启用');
        sendJson(response, 200, options.executorUpdates.status());
      },
    },
    {
      method: 'POST', path: '/api/executors/updates/check', outside: true,
      handle: async ({ response }) => {
        if (!options.executorUpdates) throw new HttpError(503, '执行器更新服务未启用');
        await options.executorUpdates.refreshUpstream(true);
        sendJson(response, 200, options.executorUpdates.status());
      },
    },
    {
      method: 'POST', path: '/api/executors/updates/run', outside: true,
      handle: async ({ request, response }) => {
        if (!options.executorUpdates) throw new HttpError(503, '执行器更新服务未启用');
        const body = await readJson(request);
        const executor = typeof body.executor === 'string' ? body.executor.trim() : '';
        if (!executor) throw new InputError('请指定要更新的执行器');
        const machineIds = Array.isArray(body.machine_ids)
          ? body.machine_ids.filter((id): id is string => typeof id === 'string' && id.trim() !== '')
          : undefined;
        const queued = options.executorUpdates.triggerUpdate({
          executor,
          ...(machineIds && machineIds.length > 0 ? { machineIds } : {}),
          trigger: 'manual',
        });
        sendJson(response, 200, { queued, status: options.executorUpdates.status() });
      },
    },
    {
      method: 'PUT', path: '/api/executors/updates/policy', outside: true,
      handle: async ({ request, response }) => {
        if (!options.executorUpdates) throw new HttpError(503, '执行器更新服务未启用');
        const body = await readJson(request);
        const policy = options.executorUpdates.setPolicy(body);
        sendJson(response, 200, { policy, status: options.executorUpdates.status() });
      },
    },
    { method: 'DELETE', path: '/api/invites/:id', outside: true, handle: revokeInvite },
    { method: 'POST', path: '/api/machines/:id/check', outside: true, handle: ({ response, params }) => checkMachine(response, accountId(params[0]!)) },
    { method: 'POST', path: '/api/machines/:id/handover-service', outside: true, handle: ({ response, params }) => handoverMachineService(response, accountId(params[0]!)) },
    { method: 'PUT', path: '/api/machines/:id', outside: true, handle: ({ request, response, params }) => putMachine(request, response, accountId(params[0]!)) },
    { method: 'DELETE', path: '/api/machines/:id', outside: true, handle: ({ response, url, params }) => deleteMachine(response, accountId(params[0]!), url.searchParams.get('confirm') === '1') },
    // The machines that come back by themselves (nodes.md §8.2). `join` is the only node
    // route without a token: the six digits point at a request, and the secret the machine
    // kept is what exchanges for the token. Everything else takes a node token only.
    { method: 'POST', path: '/api/node/join', anonymous: true, outside: true, handle: nodeJoin },
    { method: 'POST', path: '/api/node/poll', node: true, outside: true, handle: nodePoll },
    { method: 'POST', path: '/api/node/status', node: true, outside: true, handle: nodeStatus },
    { method: 'POST', path: '/api/node/report', node: true, outside: true, handle: nodeReport },
    { method: 'GET', path: '/api/node/runs/:id/snapshot', node: true, outside: true, handle: nodeSnapshot },
    { method: 'POST', path: '/api/node/runs/:id/credential', node: true, outside: true, handle: nodeCredential },
    { method: 'POST', path: '/api/node/lead-turns/:id/credential', node: true, outside: true, handle: nodeLeadTurnCredential },
    { method: 'POST', path: `${NODE_LEAD_TOOLS_PREFIX}/list`, anonymous: true, outside: true, handle: nodeLeadToolsList },
    { method: 'POST', path: `${NODE_LEAD_TOOLS_PREFIX}/call`, anonymous: true, outside: true, handle: nodeLeadToolsCall },
    { method: 'POST', path: '/api/node/leave', node: true, outside: true, handle: nodeLeave },
    // FROZEN (nodes.md §1.4, shared/node-protocol.ts): no protocol check, and the shapes never
    // change. They are how a client whose protocol is refused finds and fetches the version,
    // and also let a pool node holding an active `typ_...` token read-only align before `join`.
    { method: 'POST', path: NODE_RELEASE_PATH, nodeRelease: true, outside: true, handle: nodeReleaseReport },
    { method: 'GET', path: NODE_RELEASE_PACKAGE_PATH, nodeRelease: true, outside: true, handle: nodeReleasePackage },
    { method: 'GET', path: `${NODE_SKILLS_PACKAGE_PREFIX}/:slug`, node: true, outside: true, handle: nodeSkillPackage },
    // What the owner does about them from the console.
    { method: 'GET', path: '/api/node/joins', outside: true, handle: listJoins },
    // The host's own skills/ directory as the console reads it (knowledge §4.1): every
    // `<slug>/SKILL.md` with its binding, so a skill that is switched off or bound to no
    // project is still the owner's to switch back on. `PUT /api/skills/registry/:slug` is the
    // only writer; a machine's own skills are reported per machine by `/api/machines`.
    {
      method: 'GET', path: '/api/skills', outside: true,
      handle: ({ response }) => {
        const scan = ledger.scanSkills();
        sendJson(response, 200, {
          dir: scan.dir,
          skills: scan.skills,
          ignored: scan.ignored,
          registry: ledger.skillRegistry(),
        });
      },
    },
    // Which projects and machines may use one skill in the directory (knowledge §4.1).
    {
      method: 'PUT', path: '/api/skills/registry/:slug', outside: true,
      handle: async ({ request, response, params }) => {
        requireSteady('修改技能绑定');
        let slug: string;
        try {
          slug = decodeURIComponent(params[0]!);
        } catch {
          throw new InputError('技能目录名不合法');
        }
        const binding = ledger.putSkillBinding(slug, await readJson(request), { actor: CONSOLE_ACTOR });
        sendJson(response, 200, { slug, binding });
      },
    },
    // Built-in generic Git-backed Host Skill Sources
    {
      method: 'GET', path: '/api/skill-sources', outside: true,
      handle: ({ response }) => sendJson(response, 200, { sources: ledger.skillSources.listSources() }),
    },
    {
      method: 'POST', path: '/api/skill-sources', outside: true,
      handle: async ({ request, response }) => {
        const body = await readJson(request);
        const created = await ledger.skillSources.createSource({
          name: body.name,
          remote_url: body.remote_url,
          branch: body.branch,
          subpath: body.subpath,
          include_slugs: body.include_slugs,
          auto_sync_interval_ms: body.auto_sync_interval_ms,
          enabled: body.enabled,
          auto_sync: body.auto_sync !== false,
        }, { actor: CONSOLE_ACTOR });
        skillsManifestCache.invalidate();
        stream.publish('changed', {});
        sendJson(response, 201, created);
      },
    },
    {
      method: 'POST', path: '/api/skill-sources/sync-all', outside: true,
      handle: async ({ response }) => {
        const results = await ledger.skillSources.syncAll({ actor: CONSOLE_ACTOR }, { force: true });
        skillsManifestCache.invalidate();
        stream.publish('changed', {});
        sendJson(response, 200, { results, sources: ledger.skillSources.listSources() });
      },
    },
    {
      method: 'PUT', path: '/api/skill-sources/:id', outside: true,
      handle: async ({ request, response, params: [id] }) => {
        const body = await readJson(request);
        const updated = await ledger.skillSources.updateSource(id!, {
          sync: body.sync === true,
          name: body.name,
          remote_url: body.remote_url,
          branch: body.branch,
          subpath: body.subpath,
          include_slugs: body.include_slugs,
          auto_sync_interval_ms: body.auto_sync_interval_ms,
          enabled: body.enabled,
        }, { actor: CONSOLE_ACTOR });
        skillsManifestCache.invalidate();
        stream.publish('changed', {});
        sendJson(response, 200, updated);
      },
    },
    {
      method: 'POST', path: '/api/skill-sources/:id/sync', outside: true,
      handle: async ({ response, params: [id] }) => {
        const result = await ledger.skillSources.syncSource(id!, { actor: CONSOLE_ACTOR }, { force: true });
        skillsManifestCache.invalidate();
        stream.publish('changed', {});
        sendJson(response, 200, result);
      },
    },
    {
      method: 'DELETE', path: '/api/skill-sources/:id', outside: true,
      handle: async ({ response, params: [id] }) => {
        await ledger.skillSources.deleteSource(id!, { actor: CONSOLE_ACTOR });
        skillsManifestCache.invalidate();
        stream.publish('changed', {});
        sendJson(response, 200, { deleted: true });
      },
    },
    // Git-backed LLM Wiki endpoints
    // Git-backed LLM Wiki endpoints. The ones the command on this machine also performs call the
    // same handlers the token rows above do (service/http.ts, cli/wiki.ts).
    { method: 'GET', path: '/api/wiki', outside: true, handle: wikiPage },
    {
      method: 'POST', path: '/api/wiki/patrol', outside: true,
      handle: async ({ request, response }) => {
        const body = await readJson(request);
        const syncRemote = typeof body.sync_remote === 'boolean'
          ? body.sync_remote
          : options.settings.get('wiki.patrolSyncRemote');
        if (typeof body.vault_id === 'string' && body.vault_id.trim() !== '') {
          const item = await ledger.wiki.patrolVault(body.vault_id.trim(), { actor: CONSOLE_ACTOR }, { syncRemote });
          const totalIssues = item.issues.length + (item.sync_error ? 1 : 0) + (item.push_error ? 1 : 0);
          sendJson(response, 200, { patrolled_at: item.patrolled_at, total_issues: totalIssues, vaults: [item] });
          return;
        }
        sendJson(response, 200, await ledger.wiki.patrolAll({ actor: CONSOLE_ACTOR }, { syncRemote }));
      },
    },
    {
      method: 'POST', path: '/api/wiki/vaults', outside: true,
      handle: async ({ request, response }) => {
        const body = await readJson(request);
        sendJson(response, 201, await ledger.wiki.createVault({
          name: body.name,
          repo_path: body.repo_path,
          remote_url: body.remote_url,
          branch: body.branch,
          description: body.description,
          default_access: body.default_access,
          default_path_prefixes: body.default_path_prefixes,
          ...(Object.hasOwn(body, 'is_default') ? { is_default: body.is_default } : {}),
          autoSync: body.auto_sync !== false,
        }, { actor: CONSOLE_ACTOR }));
      },
    },
    { method: 'PATCH', path: '/api/wiki/vaults/:id', outside: true, handle: wikiVaultPatch(CONSOLE_ACTOR) },
    { method: 'POST', path: '/api/wiki/vaults/:id/revert', outside: true, handle: wikiRevert(CONSOLE_ACTOR) },
    { method: 'POST', path: '/api/wiki/vaults/:id/push', outside: true, handle: wikiPush(CONSOLE_ACTOR) },
    {
      method: 'DELETE', path: '/api/wiki/vaults/:id', outside: true,
      handle: async ({ response, params: [id] }) => {
        await ledger.wiki.deleteVault(id!, { actor: CONSOLE_ACTOR });
        sendJson(response, 200, { ok: true });
      },
    },
    {
      method: 'POST', path: '/api/wiki/vaults/:id/sync', outside: true,
      handle: async ({ request, response, params: [id] }) => {
        const body = await readJson(request);
        const commit = typeof body.commit === 'string' && body.commit.trim() !== '' ? body.commit.trim() : undefined;
        sendJson(response, 200, await ledger.wiki.syncVault(id!, { actor: CONSOLE_ACTOR }, commit));
      },
    },
    {
      method: 'GET', path: '/api/wiki/vaults/:id/lint', outside: true,
      // The rule walk runs in the Wave 1B patrol worker, so the service answers this with a promise
      // (service/wiki.ts); the route awaits it rather than serializing one.
      handle: async ({ response, params: [id] }) => sendJson(response, 200, await ledger.wiki.lintVault(id!)),
    },
    { method: 'GET', path: '/api/wiki/vaults/:id/pages', outside: true, handle: wikiPages },
    // The Audit Feed, for the console as well: paged, no bodies, newest first (wiki_commit).
    { method: 'GET', path: '/api/wiki/vaults/:id/commits', outside: true, handle: wikiCommits },
    {
      method: 'GET', path: '/api/wiki/vaults/:id/page', outside: true,
      handle: async ({ url, response, params: [id] }) => {
        const pageId = url.searchParams.get('page_id') ?? '';
        const commit = url.searchParams.get('commit') ?? undefined;
        const projectId = url.searchParams.get('project_id') ?? undefined;
        try {
          sendJson(response, 200, await ledger.wiki.readPageForSession(id!, pageId, { commit, projectId }));
        } catch (error) {
          if (!(error instanceof WikiPageMissingError)) throw error;
          sendJson(response, 404, { error: error.message, code: 'wiki_page_missing' });
        }
      },
    },
    {
      method: 'GET', path: '/api/wiki/search', outside: true,
      handle: ({ url, response }) => {
        const query = url.searchParams.get('q') ?? '';
        const vaultId = url.searchParams.get('vault_id') ?? undefined;
        const projectId = url.searchParams.get('project_id') ?? undefined;
        sendJson(response, 200, { hits: ledger.wiki.searchPages({ query, ...(vaultId ? { vaultId } : {}), ...(projectId ? { projectId } : {}) }) });
      },
    },
    {
      method: 'POST', path: '/api/wiki/vaults/:id/grants', outside: true,
      handle: async ({ request, response, params: [id] }) => {
        const body = await readJson(request);
        sendJson(response, 200, {
          grant: await ledger.wiki.grantProject(id!, {
            project_id: body.project_id,
            pinned_commit: body.pinned_commit,
            // The write grant is the prefixes a project may write outside its own room; `path_prefixes`
            // stays the read scope (service/wiki.ts).
            write_path_prefixes: body.write_path_prefixes,
            path_prefixes: body.path_prefixes,
          }, { actor: CONSOLE_ACTOR }),
        });
      },
    },
    {
      method: 'DELETE', path: '/api/wiki/vaults/:id/grants/:projectId', outside: true,
      handle: async ({ response, params: [id, projectId] }) => {
        await ledger.wiki.revokeProject(id!, projectId!, { actor: CONSOLE_ACTOR });
        sendJson(response, 200, { ok: true });
      },
    },
    // The one page write route: a direct commit, never a proposal (brief §二.3). It sits where the
    // retired proposal queue's create route used to be; no route of that name survives.
    { method: 'POST', path: '/api/wiki/vaults/:id/pages', outside: true, handle: wikiSubmitUpdate(CONSOLE_ACTOR) },
    // A project's context: the Wiki and skills its grants and machines make effective.
    {
      method: 'GET', path: '/api/projects/:id/collaboration', outside: true,
      handle: async ({ response, params: [id] }) => {
        ledger.getProject(id!);
        sendJson(response, 200, await projectKnowledgeAccess(ledger, id!, options.nodes));
      },
    },
    // What one role would actually be handed of this project's Wiki and skills: the very functions
    // the round calls — `routerKnowledgeMaterial` for a Router or a Lead, `fitWikiForRound` +
    // `fitSkillsForRound` (in the dispatcher's own order and with its own arguments) for a Worker —
    // Read-only. This preview decides no round.
    {
      method: 'GET', path: '/api/projects/:id/context-preview', outside: true,
      handle: async ({ response, params: [id], url }) => {
        const projectId = id!;
        const project = ledger.getProject(projectId);
        const role = url.searchParams.get('role') ?? '';
        if (role !== 'router' && role !== 'lead' && role !== 'worker') {
          throw new HttpError(400, 'role 只能是 router、lead 或 worker');
        }
        const leadId = url.searchParams.get('lead_id');
        const machineId = url.searchParams.get('machine_id');
        const executor = url.searchParams.get('executor');
        const managed = url.searchParams.get('machine_login') !== 'true';
        if (role !== 'worker' && machineId !== null) throw new HttpError(400, 'role=router 或 role=lead 不接受 machine_id');
        if (role === 'router' && leadId !== null) throw new HttpError(400, 'role=router 不接受 lead_id');
        if (role === 'lead' && leadId === null) throw new HttpError(400, 'role=lead 必须给 lead_id');
        const lead = leadId === null ? null : requireProjectLead(projectId, leadId);
        const limits = wikiLimits(options.settings);
        if (role === 'router' || role === 'lead') {
          const material = routerKnowledgeMaterial(ledger, projectId, { pathPrefixes: lead?.wiki_prefixes ?? [] });
          const answer: ContextPreview = {
            role, project_id: projectId, lead_id: lead?.id ?? null, machine_id: null,
            diagnostics: [], native_sync: [],
            ...materialBlocks(material, options.settings.get('router.materialKb') * 1024, 'router.materialKb'),
          };
          sendJson(response, 200, answer);
          return;
        }
        if (machineId === null) throw new HttpError(400, 'role=worker 必须给 machine_id');
        const machine = ledger.composerMachines(projectId).find((each) => each.id === machineId);
        if (!machine) throw new HttpError(404, `这个项目没有授权机器：${machineId}`);
        const report = options.nodes.reportedSkills?.(machineId) ?? null;
        const entries = ledger.applicableSkills(projectId, machineId);
        const wiki = await fitWikiForRound(ledger.wiki, {
          projectId, machineId, pathPrefixes: lead?.wiki_prefixes ?? [], diagnostics: true,
        }, limits, true);
        const skills = fitSkillsForRound({
          entries,
          projectName: project.name,
          nativeSlugs: nativeSkillSlugs(report, executor, managed),
          limits,
          taken: {
            briefBytes: Buffer.byteLength(wiki.sections, 'utf8'),
            snapshotBytes: wiki.files.reduce((sum, file) => sum + Buffer.byteLength(file.text, 'utf8'), 0),
          },
          diagnostics: true,
        });
        const text = `${wiki.sections}${skills.sections}`;
        const textBytes = Buffer.byteLength(text, 'utf8');
        const blocks: ContextPreviewBlock[] = [
          { id: 'wiki_resident' as const, label: 'Wiki 正文与目录', text: wiki.sections },
          { id: 'skills' as const, label: '技能说明', text: skills.sections },
        ].filter((block) => block.text !== '').map((block) => {
          const bytes = Buffer.byteLength(block.text, 'utf8');
          return { id: block.id, label: block.label, bytes, tokens: estimateContextTokens(bytes) };
        });
        const answer: ContextPreview = {
          role: 'worker', project_id: projectId, lead_id: lead?.id ?? null, machine_id: machineId,
          limit_bytes: limits.briefBytes, limit_label: 'wiki.briefLimitKb',
          blocks,
          total: { bytes: textBytes, tokens: estimateContextTokens(textBytes), over_limit: textBytes > limits.briefBytes },
          diagnostics: [
            ...(wiki.diagnostics === undefined ? [] : [wiki.diagnostics]),
            ...(skills.diagnostics === undefined ? [] : [skills.diagnostics]),
          ],
          native_sync: entries.map((skill) => skillNativeSync(report, machineId, machine.host, skill.slug, skill.binding.project_ids !== null, executor)),
          text,
        };
        sendJson(response, 200, answer);
      },
    },
    // The Wiki MCP: on this machine by the run's own Wiki token (RPC + Streamable HTTP JSON-RPC
    // 2.0), from a machine elsewhere by that machine's node token plus the Wiki token in a header
    // of its own.
    { method: 'POST', path: '/api/wiki/mcp', wiki: true, handle: ({ request, response, runSession }) => wikiCall(request, response, runSession, '') },
    { method: 'POST', path: '/api/wiki/mcp/stream', wiki: true, handle: ({ request, response, runSession }) => wikiStreamMcp(request, response, runSession, '') },
    {
      method: 'POST', path: '/api/node/wiki/mcp', node: true, outside: true,
      handle: ({ request, response, node }) => {
        const auth = resolveWikiCaller(wikiTokenHeader(request));
        if (!auth) throw new HttpError(401, '知识令牌无效：它被吊销了，或者填错了。派发这一轮的机器会自己拿新的');
        return wikiCall(request, response, auth, '（机器 ' + node.id + '）');
      },
    },
    {
      method: 'POST', path: '/api/node/wiki/mcp/stream', node: true, outside: true,
      handle: ({ request, response, node }) => {
        const auth = resolveWikiCaller(wikiTokenHeader(request));
        if (!auth) throw new HttpError(401, '知识令牌无效：它被吊销了，或者填错了。派发这一轮的机器会自己拿新的');
        return wikiStreamMcp(request, response, auth, '（机器 ' + node.id + '）');
      },
    },
    { method: 'PUT', path: '/api/tasks/:id/dispatch', outside: true, handle: ({ request, response, params }) => putTaskDispatch(request, response, params[0]!) },
    { method: 'GET', path: '/api/accounts', outside: true, handle: ({ request, response, url }) => sendJson(response, 200, accountsPage()) },
    { method: 'GET', path: '/api/usage', outside: true, handle: ({ response, url }) => usage(response, url) },
    { method: 'GET', path: '/api/usage/performance', outside: true, handle: ({ response, url }) => usagePerformance(response, url) },
    { method: 'GET', path: '/api/usage/competence', outside: true, handle: ({ response, url }) => {
      const { from, to } = usageQuery(url);
      const logicalAccounts = buildLogicalLoginAliasMap(accountsPage().logical_accounts);
      sendJson(response, 200, ledger.competenceReport({ from, to, logicalAccounts }));
    } },
    { method: 'GET', path: '/api/quota', outside: true, handle: ({ response }) => sendJson(response, 200, quotaPage()) },
    { method: 'POST', path: '/api/quota/refresh', outside: true, handle: ({ request, response }) => refreshQuota(request, response) },
    { method: 'POST', path: '/api/accounts', outside: true, handle: ({ request, response }) => putAccount(request, response) },
    { method: 'POST', path: '/api/account-lines/models', outside: true, handle: ({ request, response }) => readLineModels(request, response) },
    {
      method: 'GET', path: DIRECTORY_FEED_PATH, outside: true, anonymous: true, handle: ({ request, response }) => {
        const feed = options.projectDirectory?.feed(request.headers.authorization);
        if (!feed) throw new HttpError(401, '服务目录令牌无效');
        sendJson(response, 200, feed);
      },
    },
    {
      method: 'GET', path: '/api/project-directory', outside: true, handle: async ({ response }) => {
        const view = await options.projectDirectory?.view();
        sendJson(response, 200, view ?? { local: null, peers: [] });
      },
    },
    {
      method: 'GET', path: '/api/projects', outside: true,
      handle: ({ response, url }) => {
        const projects = ledger.listProjects();
        // `?view=sidebar`: the rail's projection only, over one reading of the Tasks and one of
        // the approvals. The full answer (what may be deleted, machines, slots) is the default.
        if (url.searchParams.get('view') !== 'sidebar') {
          sendJson(response, 200, { projects: projects.map((project) => shownProject(project)) });
          return;
        }
        const all = ledger.listTasks();
        const attentionCtx = buildAttentionContext(all);
        const approvals = ledger.listApprovalCards();
        sendJson(response, 200, { projects: projects.map((project) => projectView(project, { sidebar: true, all, attentionCtx, approvals })) });
      },
    },
    { method: 'POST', path: '/api/projects', outside: true, handle: ({ request, response }) => createProject(request, response) },
    { method: 'POST', path: '/api/projects/reorder', outside: true, handle: ({ request, response }) => reorderProjects(request, response) },
    { method: 'POST', path: '/api/projects/categories/rename', outside: true, handle: ({ request, response }) => renameProjectCategory(request, response) },
    {
      method: 'GET', path: '/api/projects/:id/history-evidence', outside: true, handle: ({ response, params: [id], url }) => {
        ledger.getProject(id!);
        sendJson(response, 200, ledger.searchHistoryEvidence(id!, Object.fromEntries(url.searchParams)));
      },
    },
    {
      method: 'GET', path: '/api/projects/:id/composer-references', outside: true, handle: async ({ response, params, url }) => {
        // What the box may offer for this project. Read-only, and a project that is not there
        // is a 404 rather than an empty catalogue. `q` is an optional search: every group is
        // matched by it before its own cap, so a match past what a menu browses is still found.
        // `offset` asks for the next slice of every group, in the same order every time; the
        // answer's `has_more` says per group whether the service held anything back, so the box
        // can offer to load more instead of pretending it has shown everything.
        // `scope` asks for only the groups the caller needs (`skills`, `knowledge`, `wiki`,
        // `task`, `machine`, `pool`, or `context` for everything but skills): a group that is
        // not in it is not queried at all and answers empty (`service/composer-refs.ts`). A
        // word the service does not know is refused rather than quietly dropped.
        try {
          ledger.getProject(params[0]!);
        } catch (error) {
          if (error instanceof InputError) throw new HttpError(404, error.message);
          throw error;
        }
        const rawOffset = url.searchParams.get('offset');
        // Absent or blank is the first page. Anything else has to be a whole, non-negative
        // number: a value that is not is refused rather than rounded into one, because a box
        // that silently receives the wrong slice shows the owner the wrong entries.
        const offset = rawOffset === null || rawOffset.trim() === '' ? 0 : Number(rawOffset);
        if (!Number.isSafeInteger(offset) || offset < 0) throw new HttpError(400, `offset 要是不小于 0 的整数：${rawOffset}`);
        const rawScope = url.searchParams.get('scope');
        const scope = parseComposerScope(rawScope);
        if (scope === null) {
          throw new HttpError(400, `scope 只能取 skills、knowledge、wiki、task、machine、pool，或用 context 表示除技能外的那几组：${rawScope}`);
        }
        sendJson(response, 200, await composerRefs.catalogue(params[0]!, url.searchParams.get('q') ?? undefined, offset, scope));
      },
    },
    { method: 'GET', path: '/api/projects/:id/conversation', outside: true, handle: ({ response, params, url }) => sendJson(response, 200, conversationOf(params[0]!, url.searchParams.get('segment'), url.searchParams.get('lead'), url.searchParams.get('meta_only') === '1')) },
    { method: 'GET', path: '/api/projects/:id/leads', outside: true, handle: ({ request, response, params, url }) => listProjectLeads(response, params[0]!, url.searchParams.get('include_retired') === '1') },
    { method: 'POST', path: '/api/projects/:id/leads', outside: true, handle: ({ request, response, params }) => createProjectLead(request, response, params[0]!) },
    { method: 'PUT', path: '/api/projects/:id/leads/:leadId', outside: true, handle: ({ request, response, params }) => updateProjectLead(request, response, params[0]!, params[1]!) },
    { method: 'POST', path: '/api/projects/:id/leads/:leadId/retry', outside: true, handle: ({ response, params }) => retryProjectLead(response, params[0]!, params[1]!) },
    { method: 'POST', path: '/api/projects/:id/messages/:messageId/retry', outside: true, handle: ({ response, params }) => retryUnverifiedMessage(response, params[0]!, params[1]!) },
    { method: 'POST', path: '/api/projects/:id/leads/:leadId/activate', outside: true, handle: ({ response, params }) => activateProjectLead(response, params[0]!, params[1]!) },
    { method: 'POST', path: '/api/projects/:id/leads/:leadId/retire', outside: true, handle: ({ request, response, params }) => retireProjectLead(request, response, params[0]!, params[1]!) },
    { method: 'POST', path: '/api/projects/:id/leads/:leadId/revoke-merge', outside: true, handle: ({ response, params }) => revokeMergeProjectLead(response, params[0]!, params[1]!) },
    { method: 'GET', path: '/api/projects/:id/file-catalog', outside: true, skipSessionWrite: true, handle: ({ response, params: [id], url }) => {
      sendJson(response, 200, ledger.listProjectFileCatalog(id!, requireDataDir(), options.releases.dataDir, {
        kind: url.searchParams.get('kind'),
        q: url.searchParams.get('q') ?? undefined,
        category: url.searchParams.get('category'),
        cursor: url.searchParams.get('cursor'),
        limit: pageSize(url.searchParams.get('limit')),
      }));
    } },
    { method: 'GET', path: '/api/projects/:id/files', outside: true, handle: ({ response, params }) => listProjectFiles(response, params[0]!) },
    { method: 'POST', path: '/api/projects/:id/files', outside: true, handle: ({ request, response, params }) => uploadProjectFile(request, response, params[0]!) },
    { method: 'GET', path: '/api/projects/:id/files/:fileId/raw', outside: true, handle: ({ request, response, params, url }) => getProjectFileRaw(request, response, params[0]!, params[1]!, url) },
    { method: 'GET', path: '/api/projects/:id/files/:fileId/preview', outside: true, handle: ({ response, params, url }) => getProjectFilePreview(response, params[0]!, params[1]!, url) },
    { method: 'POST', path: '/api/projects/:id/files/:fileId/pin', outside: true, handle: ({ response, params }) => pinProjectFile(response, params[0]!, params[1]!) },
    { method: 'DELETE', path: '/api/projects/:id/files/:fileId', outside: true, handle: ({ response, params, url }) => deleteProjectFile(response, params[0]!, params[1]!, url.searchParams.get('only') === 'ephemeral') },
    { method: 'POST', path: '/api/projects/:id/new-topic', outside: true, handle: ({ request, response, params }) => newTopic(request, response, params[0]!) },
    { method: 'POST', path: '/api/projects/:id/side-ask', outside: true, handle: ({ request, response, params }) => sideAskProject(request, response, params[0]!) },
    { method: 'POST', path: '/api/projects/:id/pause', outside: true, handle: ({ request, response, params }) => pauseProject(request, response, params[0]!) },
    { method: 'POST', path: '/api/projects/:id/archive', outside: true, handle: ({ request, response, params }) => archiveProject(request, response, params[0]!) },
    { method: 'DELETE', path: '/api/projects/:id', outside: true, handle: ({ request, response, params }) => deleteProject(request, response, params[0]!) },
    { method: 'GET', path: '/api/projects/:id/triggers', outside: true, handle: ({ response, params }) => triggersOf(response, params[0]!) },
    { method: 'POST', path: '/api/projects/:id/triggers', outside: true, handle: ({ request, response, params }) => createTrigger(request, response, params[0]!) },
    { method: 'GET', path: '/api/projects/:id/groups', outside: true, handle: ({ response, params }) => listProjectImGroups(response, params[0]!) },
    { method: 'GET', path: '/api/im/groups', outside: true, handle: ({ response }) => listImGroups(response) },
    { method: 'POST', path: '/api/im/groups', outside: true, handle: ({ request, response }) => createImGroup(request, response) },
    { method: 'PUT', path: '/api/im/groups/:id', outside: true, handle: ({ request, response, params }) => putImGroup(request, response, params[0]!) },
    { method: 'DELETE', path: '/api/im/groups/:id', outside: true, handle: ({ response, params }) => deleteImGroup(response, params[0]!) },
    { method: 'PUT', path: '/api/triggers/:id', outside: true, handle: ({ request, response, params }) => putTrigger(request, response, params[0]!) },
    { method: 'POST', path: '/api/triggers/:id/enabled', outside: true, handle: ({ request, response, params }) => setTriggerEnabled(request, response, params[0]!) },
    { method: 'DELETE', path: '/api/triggers/:id', outside: true, handle: ({ response, params }) => deleteTrigger(response, params[0]!) },
    // Inbound sources (docs/design/triggers.md §2.2): tycho-wide, managed only from the console.
    { method: 'GET', path: '/api/inbound', outside: true, handle: ({ response }) => sendJson(response, 200, inboundPage()) },
    { method: 'POST', path: '/api/inbound', outside: true, handle: ({ request, response }) => createInboundSource(request, response) },
    { method: 'PUT', path: '/api/inbound/:id', outside: true, handle: ({ request, response, params }) => putInboundSource(request, response, params[0]!) },
    { method: 'POST', path: '/api/inbound/:id/enabled', outside: true, handle: ({ request, response, params }) => setInboundEnabled(request, response, params[0]!) },
    { method: 'DELETE', path: '/api/inbound/:id', outside: true, handle: ({ response, params }) => deleteInboundSource(response, params[0]!) },
    { method: 'POST', path: '/api/inbound/:id/key', outside: true, handle: ({ response, params }) => issueInboundKey(response, params[0]!) },
    // An inbound source's entrance: the one route the internet reaches without a login.
    { method: 'POST', path: '/inbound/:id([0-9A-Z]{26})', inbound: true, outside: true, handle: receiveInbound },
    { method: 'GET', path: '/inbound/:id([0-9A-Z]{26})/result/:receipt([0-9A-Z]{26})', inbound: true, outside: true, handle: readInboundReceipt },
    { method: 'PUT', path: '/api/projects/:id', outside: true, handle: ({ request, response, params }) => putProject(request, response, accountId(params[0]!)) },
    { method: 'PUT', path: '/api/wecom/secret', outside: true, handle: ({ request, response }) => setWecomSecret(request, response) },
    { method: 'POST', path: '/api/wecom/reconnect', outside: true, handle: ({ response }) => reconnectWecom(response) },
    { method: 'GET', path: '/api/weixin', outside: true, handle: ({ response }) => sendJson(response, 200, options.weixin?.status() ?? { state: 'disconnected' }) },
    { method: 'POST', path: '/api/weixin/login', outside: true, handle: async ({ response }) => {
      requireSteady('连接微信');
      if (!options.weixin) throw new InputError('此服务没有启用微信登录');
      sendJson(response, 200, await options.weixin.login());
    } },
    { method: 'POST', path: '/api/weixin/pin', outside: true, handle: async ({ request, response }) => {
      requireSteady('确认微信登录');
      if (!options.weixin) throw new InputError('此服务没有启用微信登录');
      const { pin } = await readJson(request);
      sendJson(response, 200, options.weixin.pin(pin));
    } },
    { method: 'DELETE', path: '/api/weixin', outside: true, handle: ({ response }) => {
      requireSteady('断开微信');
      if (!options.weixin) throw new InputError('此服务没有启用微信登录');
      sendJson(response, 200, options.weixin.disconnect());
    } },
    { method: 'GET', path: '/api/github', outside: true, handle: ({ response }) => {
      sendJson(response, 200, options.github?.status() ?? { connected: false, connection: null, client_id: null });
    } },
    { method: 'POST', path: '/api/github/pat', outside: true, handle: async ({ request, response }) => {
      requireSteady('连接 GitHub');
      if (!options.github) throw new InputError('此服务没有启用 GitHub 集成');
      const { token } = await readJson(request);
      if (typeof token !== 'string') throw new InputError('请填写 GitHub Personal Access Token');
      const connection = await options.github.connectPat(token);
      stream.publish('changed', {});
      sendJson(response, 200, { connected: true, connection });
    } },
    { method: 'POST', path: '/api/github/device/start', outside: true, handle: async ({ request, response }) => {
      requireSteady('发起 GitHub 授权');
      if (!options.github) throw new InputError('此服务没有启用 GitHub 集成');
      const { client_id } = await readJson(request);
      if (typeof client_id !== 'string') throw new InputError('请填写 GitHub OAuth App 的 Client ID');
      sendJson(response, 200, await options.github.startDeviceFlow(client_id));
    } },
    { method: 'POST', path: '/api/github/device/poll', outside: true, handle: async ({ request, response }) => {
      requireSteady('轮询 GitHub 授权');
      if (!options.github) throw new InputError('此服务没有启用 GitHub 集成');
      const { session_id } = await readJson(request);
      if (typeof session_id !== 'string') throw new InputError('缺少 session_id');
      const result = await options.github.pollDeviceFlow(session_id);
      if (result.state === 'connected') stream.publish('changed', {});
      sendJson(response, 200, result);
    } },
    { method: 'POST', path: '/api/github/check', outside: true, handle: async ({ response }) => {
      if (!options.github) throw new InputError('此服务没有启用 GitHub 集成');
      const connection = await options.github.check();
      stream.publish('changed', {});
      sendJson(response, 200, { connected: true, connection });
    } },
    { method: 'DELETE', path: '/api/github', outside: true, handle: ({ response }) => {
      requireSteady('断开 GitHub');
      if (!options.github) throw new InputError('此服务没有启用 GitHub 集成');
      options.github.disconnect();
      stream.publish('changed', {});
      sendJson(response, 200, { connected: false, connection: null });
    } },
    { method: 'POST', path: '/api/router/restart', outside: true, handle: ({ response }) => restartRouter(response) },
    { method: 'POST', path: '/api/releases/:run/launch', outside: true, handle: launchRelease },
    {
      method: 'GET', path: '/api/host/update', outside: true,
      handle: ({ response }) => {
        if (!options.hostUpdate) throw new HttpError(503, '此服务未启用主机更新检查');
        sendJson(response, 200, options.hostUpdate.status());
      },
    },
    {
      method: 'POST', path: '/api/host/update/check', outside: true,
      handle: async ({ response }) => {
        if (!options.hostUpdate) throw new HttpError(503, '此服务未启用主机更新检查');
        const next = await options.hostUpdate.checkNow();
        stream.publish('changed', {});
        sendJson(response, 200, next);
      },
    },
    {
      method: 'POST', path: '/api/host/update/apply', outside: true,
      handle: async ({ request, response, url }) => {
        if (!options.hostUpdate) throw new HttpError(503, '此服务未启用主机更新功能');
        const body = await readJson(request);
        const confirmed = url.searchParams.get('confirm') === '1' || body.confirm === true;
        if (!confirmed) throw new ConfirmationRequired('开始主机一键升级需要主人显式确认（confirm=1）', { confirm: 'host_update' });
        requireSteady('升级主机');
        if (body.version !== undefined && typeof body.version !== 'string') throw new InputError('version 要是字符串');
        if (body.allow_ledger_migration !== undefined && typeof body.allow_ledger_migration !== 'boolean') {
          throw new InputError('allow_ledger_migration 要是布尔值');
        }
        const result = await options.hostUpdate.applyUpdate({
          ...(typeof body.version === 'string' && body.version.trim() !== '' ? { version: body.version.trim() } : {}),
          allowLedgerMigration: body.allow_ledger_migration === true,
          actor: CONSOLE_ACTOR,
        });
        stream.publish('changed', {});
        sendJson(response, 200, result);
      },
    },
    { method: 'POST', path: '/api/tasks/:id/artifacts', outside: true, handle: refetchArtifacts },
    { method: 'POST', path: '/api/tasks/:id/deliverables', outside: true, handle: syncTaskDeliverables },
    { method: 'POST', path: '/api/accounts/:id/retry', outside: true, handle: ({ response, params }) => retryAccount(response, accountId(params[0]!)) },
    { method: 'POST', path: '/api/accounts/:id/check', outside: true, handle: ({ response, params }) => checkAccount(response, accountId(params[0]!)) },
    // A Claude login: start, look, the code, the new account's tiers, and cancel. The owner signs
    // in from a phone through the gateway as well.
    { method: 'POST', path: '/api/claude-logins', outside: true, handle: ({ request, response }) => startClaudeLogin(request, response) },
    { method: 'GET', path: '/api/claude-logins/:id', outside: true, handle: ({ response, params }) => sendJson(response, 200, { login: claudeLogin().get(params[0]!) }) },
    { method: 'POST', path: '/api/claude-logins/:id/code', outside: true, handle: ({ request, response, params }) => submitClaudeCode(request, response, params[0]!) },
    { method: 'POST', path: '/api/claude-logins/:id/save', outside: true, handle: ({ request, response, params }) => saveClaudeLogin(request, response, params[0]!) },
    { method: 'POST', path: '/api/claude-logins/:id/cancel', outside: true, handle: ({ response, params }) => sendJson(response, 200, { login: claudeLogin().cancel(params[0]!) }) },
    { method: 'POST', path: '/api/codex-logins', outside: true, handle: ({ request, response }) => startCodexLogin(request, response) },
    { method: 'GET', path: '/api/codex-logins/:id', outside: true, handle: ({ response, params }) => sendJson(response, 200, { login: codexLogin().get(params[0]!) }) },
    { method: 'POST', path: '/api/codex-logins/:id/save', outside: true, handle: ({ request, response, params }) => saveCodexLogin(request, response, params[0]!) },
    { method: 'POST', path: '/api/codex-logins/:id/cancel', outside: true, handle: ({ response, params }) => sendJson(response, 200, { login: codexLogin().cancel(params[0]!) }) },
    { method: 'POST', path: '/api/sign-ins', outside: true, handle: ({ request, response }) => startSignIn(request, response) },
    { method: 'GET', path: '/api/sign-ins/:id', outside: true, handle: ({ response, params }) => sendJson(response, 200, { sign_in: signInOr404(signIns().get(params[0]!)) }) },
    { method: 'POST', path: '/api/sign-ins/:id/code', outside: true, handle: ({ request, response, params }) => submitSignInCode(request, response, params[0]!) },
    { method: 'POST', path: '/api/sign-ins/:id/cancel', outside: true, handle: ({ response, params }) => sendJson(response, 200, { sign_in: signInOr404(signIns().cancel(params[0]!)) }) },
    { method: 'PUT', path: '/api/accounts/:id/credential', outside: true, handle: ({ request, response, params }) => setAccountCredential(request, response, accountId(params[0]!)) },
    { method: 'GET', path: '/api/machines/:uid/dirs', outside: true, handle: ({ response, url, params }) => browseMachineDirs(response, accountId(params[0]!), url) },
    { method: 'POST', path: '/api/machines/:uid/dirs', outside: true, handle: ({ request, response, params }) => createMachineDir(request, response, accountId(params[0]!)) },
    { method: 'PUT', path: '/api/machines/:uid/dirs', outside: true, handle: ({ request, response, params }) => renameMachineDir(request, response, accountId(params[0]!)) },
    { method: 'PUT', path: '/api/machines/:uid/logins/:executor', outside: true, handle: ({ request, response, params }) => putMachineLogin(request, response, { uid: accountId(params[0]!), executor: accountId(params[1]!) }) },
    { method: 'PUT', path: '/api/logins/batch', outside: true, handle: ({ request, response }) => putMachineLoginsBatch(request, response) },
    {
      method: 'PUT', path: '/api/logins/:id/max-runs', outside: true,
      handle: async ({ request, response, params }) => {
        requireSteady('修改最大并行会话数');
        const body = await readJson(request);
        const raw = body.max_runs;
        const maxRuns = raw === null || raw === '' || raw === undefined ? null : Number(raw);
        if (maxRuns !== null && (!Number.isInteger(maxRuns) || maxRuns < 1 || maxRuns > 64)) {
          throw new InputError('最大并行会话数需要为 1 到 64 的整数，或填 null 表示不限');
        }
        const updated = ledger.setLoginMaxRuns(accountId(params[0]!), maxRuns, { actor: CONSOLE_ACTOR });
        stream.publish('changed', {});
        sendJson(response, 200, updated);
      },
    },
    { method: 'PUT', path: '/api/logins/:id', outside: true, handle: ({ request, response, params }) => putMachineLogin(request, response, { id: accountId(params[0]!) }) },
    {
      method: 'DELETE', path: '/api/logins/:id', outside: true,
      handle: ({ response, params }) => deleteMachineLogin(response, accountId(params[0]!)),
    },
    { method: 'POST', path: '/api/logins/:id/retry', outside: true, handle: ({ response, params }) => retryMachineLogin(response, accountId(params[0]!)) },
    { method: 'PUT', path: '/api/accounts/:id', outside: true, handle: ({ request, response, params }) => putAccount(request, response, accountId(params[0]!)) },
    {
      method: 'DELETE', path: '/api/accounts/:id', outside: true,
      handle: ({ response, url, params }) => deleteAccount(response, accountId(params[0]!), url.searchParams.get('confirm') === '1'),
    },
    { method: 'PUT', path: '/api/dispatch/slots', outside: true, handle: ({ request, response }) => putDispatchSlots(request, response) },
    {
      method: 'GET', path: '/api/config-proposals', outside: true,
      handle: ({ response, url }) => {
        if (!options.configProposals) {
          sendJson(response, 200, { proposals: [], agent_auto_apply: false });
          return;
        }
        const statusParam = url.searchParams.get('status');
        const proposals = options.configProposals.list(
          statusParam ? { status: statusParam as never } : undefined,
        );
        sendJson(response, 200, {
          proposals,
          agent_auto_apply: options.settings.get('config.agentAutoApply'),
        });
      },
    },
    {
      method: 'POST', path: '/api/config-proposals/:id/approve', outside: true,
      handle: async ({ request, response, params }) => {
        if (!options.configProposals) throw new HttpError(503, '此服务未启用配置提案功能');
        requireSteady('批准配置调优提案');
        const body = await readJson(request);
        const note = typeof body.note === 'string' ? body.note : undefined;
        const proposal = options.configProposals.approve(params[0]!, { actor: CONSOLE_ACTOR }, note);
        stream.publish('changed', {});
        sendJson(response, 200, { proposal });
      },
    },
    {
      method: 'POST', path: '/api/config-proposals/:id/reject', outside: true,
      handle: async ({ request, response, params }) => {
        if (!options.configProposals) throw new HttpError(503, '此服务未启用配置提案功能');
        requireSteady('拒绝配置调优提案');
        const body = await readJson(request);
        const note = typeof body.note === 'string' ? body.note : undefined;
        const proposal = options.configProposals.reject(params[0]!, { actor: CONSOLE_ACTOR }, note);
        stream.publish('changed', {});
        sendJson(response, 200, { proposal });
      },
    },
    {
      method: 'POST', path: '/api/config-proposals/:id/revert', outside: true,
      handle: ({ response, params }) => {
        if (!options.configProposals) throw new HttpError(503, '此服务未启用配置提案功能');
        requireSteady('回滚配置调优变更');
        const proposal = options.configProposals.revert(params[0]!, { actor: CONSOLE_ACTOR });
        stream.publish('changed', {});
        sendJson(response, 200, { proposal });
      },
    },
    {
      method: 'PUT', path: '/api/logins/alias', outside: true,
      handle: async ({ request, response }) => {
        requireSteady('修改账号名称');
        const body = await readJson(request);
        const target = typeof body.target === 'string' ? body.target.trim() : '';
        if (!target) throw new InputError('缺少要重命名的账号标识');
        const rawName = body.name === null || body.name === undefined ? null : typeof body.name === 'string' ? body.name.trim() : undefined;
        if (rawName === undefined) throw new InputError('账号名称必须是文字');
        const account = ledger.getAccount(target);
        if (account) {
          if (!rawName) throw new InputError('先给这个账号起个名字');
          const problem = accountNameProblem(rawName);
          if (problem) throw new InputError(problem);
          ledger.renameAccount(account.id, rawName, { actor: CONSOLE_ACTOR });
          sendJson(response, 200, { target, name: rawName, login_aliases: ledger.loginAliases() });
          return;
        }
        const aliases = ledger.setLoginAlias(target, rawName || null);
        sendJson(response, 200, { target, name: aliases[target] ?? null, login_aliases: aliases });
      },
    },
    { method: 'PUT', path: SETTING, outside: true, handle: ({ request, response, params }) => changeSetting(request, response, params[0]!) },
    { method: 'DELETE', path: SETTING, outside: true, handle: ({ request, response, params }) => changeSetting(request, response, params[0]!) },
    {
      method: 'POST', path: '/api/outbox/:id/retry', outside: true,
      handle({ response, params }) {
          ledger.outbox.retry(params[0]!, { actor: CONSOLE_ACTOR });
          sendJson(response, 200, { retried: true });
      },
    },
    { method: 'GET', path: '/api/tasks/:id/dispatch-diagnostics', outside: true, handle: ({ response, params: [id] }) => {
      if (!ledger.hasTask(id!)) return sendJson(response, 404, { error: '任务不存在' });
      if (!options.dispatchDiagnostics) return sendJson(response, 503, { error: '派发诊断暂不可用' });
      sendJson(response, 200, options.dispatchDiagnostics(ledger.getTask(id!)));
    } },
    { method: 'GET', path: '/api/tasks/:id/facts', outside: true, handle: taskFacts },
    { method: 'GET', path: '/api/tasks/:id/diff', outside: true, handle: async ({ response, params, url }) => {
      const task = ledger.getTask(params[0]!);
      const runs = ledger.listRuns(task.id);
      const runId = url.searchParams.get('run');
      const diff = await readTaskDiff({
        dataDir: options.releases.dataDir,
        task,
        runs,
        runId,
        readRunEvents: options.runner
          ? async (run) => (await options.runner!.eventSnapshot(run)).events
          : undefined,
      });
      sendJson(response, 200, diff);
    } },
    { method: 'POST', path: '/api/tasks/:id/rollback', outside: true, handle: async ({ request, response, params }) => {
      const taskId = params[0]!;
      ledger.getTask(taskId);
      const body = await readJson(request);
      const commit = typeof body.commit === 'string' ? body.commit.trim() : '';
      if (!/^[0-9a-fA-F]{7,40}$/.test(commit)) {
        throw new InputError('commit 必须是 7 到 40 位十六进制提交号');
      }
      const note = `将当前工作分支代码回退到提交 ${commit} 并汇报状态，不强推远端`;
      const res = ledger.continueTask(taskId, note, undefined, { actor: CONSOLE_ACTOR });
      session.kick();
      sendJson(response, 201, { id: res.id, queued: res.queued, active: res.active, commit, task: ledger.getTask(taskId) });
    } },
    { method: 'PATCH', path: '/api/tasks/:id/inputs/:inputId', outside: true, handle: async ({ request, response, params }) => {
      const body = await readJson(request);
      if (typeof body.text !== 'string') throw new InputError('内容不能为空');
      const input = ledger.updateInput(params[0]!, params[1]!, body.text, { actor: CONSOLE_ACTOR });
      sendJson(response, 200, { input });
    } },
    { method: 'DELETE', path: '/api/tasks/:id/inputs/:inputId', outside: true, handle: ({ response, params }) => {
      ledger.deleteInput(params[0]!, params[1]!, { actor: CONSOLE_ACTOR });
      sendJson(response, 200, { deleted: true });
    } },
    { method: 'GET', path: '/api/tasks/:id/feedback', outside: true, handle: ({ response, params }) => sendJson(response, 200, { feedback: ledger.listTaskFeedback(params[0]!) }) },
    { method: 'POST', path: '/api/tasks/:id/feedback', outside: true, handle: async ({ request, response, params }) => {
      const feedback = ledger.addTaskFeedback(params[0]!, await readJson(request), { actor: CONSOLE_ACTOR });
      sendJson(response, 201, { feedback });
    } },
    { method: 'GET', path: '/api/tasks/:id', outside: true, handle: ({ request, response, params, url }) => sendJson(response, 200, measure('task_page', () => taskPage(params[0]!))) },
    { method: 'POST', path: '/api/tasks/:id/thread', outside: true, handle: ({ request, response, params }) => updateTaskThread(request, response, params[0]!) },
    {
      method: 'POST', path: '/api/tasks/:id/:action(resume|abandon|accept|rework|continue|interrupt|inputs|review|hold|integrate)', outside: true,
      handle: ({ request, response, params }) => taskAction(request, response, params[0]!, params[1]!),
    },
    { method: 'GET', path: '/api/runs/:id/:part(events|snapshot|trace)', outside: true, handle: runPart },
    { method: 'GET', path: '/api/runs/:id/diagnostics', outside: true, handle: runDiagnostics },
    { method: 'GET', path: '/api/runs/:id/artifact', outside: true, handle: downloadRunArtifact },
    { method: 'GET', path: '/api/runs/:id/report', outside: true, handle: async ({ response, params: [id], url }) => {
      const run = ledger.getRun(id!);
      sendJson(response, 200, await readRunReport({ run, ref: url.searchParams.get('ref'), dataDir: options.releases.dataDir,
        held: ledger.artifactsOfRun(run.id), readNode: options.runner?.readReportFile, finalMessage: ledger.runReport(run.id), recoverFinal: options.runner?.recoverRunReport }));
    } },
    { method: 'POST', path: '/api/outbox/confirm-all', outside: true, handle: async ({ request, response }) => {
      requireSteady('全部确认通知已收到');
      const { ids } = await readJson(request);
      if (!Array.isArray(ids) || ids.some(id => typeof id !== 'string' || !id)) throw new InputError('请选择要确认的通知');
      const count = ledger.outbox.confirmReceivedBatch(ids, { actor: CONSOLE_ACTOR });
      sendJson(response, 200, { confirmed: count });
    } },
    { method: 'POST', path: '/api/outbox/:id/confirm', outside: true, handle: ({ response, params }) => {
      requireSteady('确认通知已收到');
      ledger.outbox.confirmReceived(params[0]!, { actor: CONSOLE_ACTOR });
      sendJson(response, 200, { confirmed: true });
    } },
    { method: 'POST', path: '/api/outbox/:id/force-resend', outside: true, handle: ({ response, params }) => {
      requireSteady('强制重发通知');
      const forceResendSeq = ledger.outbox.forceResend(params[0]!, { actor: CONSOLE_ACTOR });
      sendJson(response, 200, { resent: true, force_resend_seq: forceResendSeq });
    } },
    { method: 'GET', path: '/api/replay/cases', outside: true, handle: ({ response }) => {
      if (!options.replay) throw new InputError('此服务没有安装隔离评测');
      sendJson(response, 200, options.replay.cases());
    } },
    { method: 'GET', path: '/api/replay/runs/:id/draft', outside: true, handle: ({ response, params, url }) => {
      if (!options.replay) throw new InputError('此服务没有安装隔离评测');
      sendJson(response, 200, options.replay.draft(params[0], url.searchParams.get('split') ?? 'release'));
    } },
    { method: 'POST', path: '/api/replay/run', outside: true, handle: async ({ request, response }) => {
      requireSteady('运行隔离评测');
      if (!options.replay) throw new InputError('此服务没有安装隔离评测');
      sendJson(response, 200, await options.replay.run(await readJson(request)));
    } },
    { method: 'GET', path: '/api/messages/:id/trajectory', outside: true, handle: routerTurn },
    { method: 'GET', path: '/api/messages/:id/changes', outside: true, handle: ({ request, response, params }) => sendJson(response, 200, changesOf(params[0]!)) },
    { method: 'POST', path: '/api/approvals/:id/answer', outside: true, handle: ({ request, response, params }) => answer(request, response, params[0]!) },
    { method: 'POST', path: '/api/approvals/:id/override', outside: true, handle: ({ request, response, params }) => overrideApproval(request, response, params[0]!) },
    { method: 'POST', path: '/api/approvals/:id/review', outside: true, handle: ({ response, params }) => reviewApproval(response, params[0]!) },
    { method: 'POST', path: '/api/approvals/:id/close', outside: true, handle: ({ response, params }) => closeApproval(response, params[0]!) },
  ];
  const patterns = routes.map((each) => ({ route: each, pattern: pathPattern(each.path) }));

  // The route a request is for, on the listener it came in by. On the outside listener a
  // route without the mark is not there: the request is answered as one for a path
  // nobody serves, so the answer does not even say that such a route exists.
  function find(request: IncomingMessage, pathname: string, outside: boolean): { route: Route; params: string[] } | undefined {
    for (const { route: each, pattern } of patterns) {
      if (each.method !== request.method || (outside && !each.outside)) continue;
      if (each.token && each.ifShown && request.headers.authorization === undefined) continue;
      const match = pattern.exec(pathname);
      if (match) return { route: each, params: match.slice(1) };
    }
    return undefined;
  }

  async function route(request: IncomingMessage, response: ServerResponse, outside: boolean): Promise<void> {
    const url = new URL(request.url ?? '/', 'http://127.0.0.1');
    const found = find(request, url.pathname, outside);
    if (!found && url.pathname.startsWith('/login/')) {
      if (request.method === 'GET') {
        sendPage(response, 410, deadLinkPage(imLoginChannels()));
        return;
      }
      throw new HttpError(404, '没有这个登录入口');
    }
    const asked: Asked = { request, response, url, params: found?.params ?? [], outside };
    if (found?.route.token) {
      requireLocal(request, found.route.token());
      await found.route.handle(asked);
      return;
    }
    if (found?.route.anonymous) {
      await found.route.handle(asked);
      return;
    }
    if (found && isWikiRoute(found.route)) {
      if (!LOOPBACK.has(request.socket.remoteAddress ?? '')) throw new HttpError(403, '知识服务只接受本机请求；别的机器经它自己的节点通道来');
      const header = request.headers.authorization ?? '';
      const auth = header.startsWith('Bearer ') ? resolveWikiCaller(header.slice(7)) : undefined;
      if (!auth) throw new HttpError(401, '知识令牌无效：它被吊销了，或者填错了。派发这一轮的机器会自己拿新的');
      await found.route.handle({ ...asked, runSession: auth });
      return;
    }
    if (found && isInboundRoute(found.route)) {
      try {
        await found.route.handle(asked);
      } catch (err) {
        // This entrance has no owner authentication. Expected protocol errors are public;
        // storage failures and other internals belong only in the service's log.
        if (err instanceof HttpError && err.status < 500) throw err;
        log(`入站请求处理失败：${String(err)}`);
        throw new HttpError(err instanceof DegradedError ? 503 : 500, '入站请求处理失败，请稍后重试');
      }
      return;
    }
    if (found && isNodeReleaseRoute(found.route)) {
      const header = request.headers.authorization ?? '';
      const bearer = header.startsWith('Bearer ') ? header.slice(7).trim() : '';
      const machine = bearer ? options.nodes.authenticate(bearer) : undefined;
      if (machine) {
        await found.route.handle({ ...asked, node: machine });
        return;
      }
      if (bearer && ledger.nodePools?.hasValidPoolToken(bearer, (options.now ?? Date.now)())) {
        await found.route.handle({ ...asked, node: null });
        return;
      }
      throw new HttpError(401, '节点令牌或算力池接入凭据无效、已撤销或已过期');
    }
    if (found && isNodeRoute(found.route)) {
      const nodeRoute = found.route;
      // §5.3: this group takes a node token and nothing else. A console cookie is not
      // looked at here, and a node token opens nothing below.
      const header = request.headers.authorization ?? '';
      const machine = header.startsWith('Bearer ') ? options.nodes.authenticate(header.slice(7)) : undefined;
      if (!machine) throw new HttpError(401, '机器令牌无效：这台机器已经被撤销，或者它的令牌不对。在这台机器上重新运行 tycho node join');
      await nodeRoute.handle({ ...asked, node: machine });
      return;
    }

    if (request.method === 'GET' && PUBLIC_PWA_ASSET.test(url.pathname)) {
      if (await serveConsole(request, response, url)) return;
      throw new HttpError(404, '没有这个资源');
    }

    const visitor = auth.authenticate(request.headers.cookie, outside);
    if (!visitor) {
      refuseAnonymous(response, url.pathname.startsWith('/api/'));
      return;
    }
    if (request.method !== 'GET') {
      requireSameOrigin(request, outside);
      if (visitor.fromMemory) throw new DegradedError('账本不可用，服务处于降级模式');
    }
    if (!visitor.fromMemory && !found?.route.skipSessionWrite) {
      try {
        auth.used(visitor.id);
      } catch (err) {
        log(`写入设备使用时间失败：${String(err)}`);
      }
      if (url.pathname !== '/api/logout') {
        try {
          const refreshed = auth.maybeRefreshSession(request.headers.cookie, visitor, outside);
          if (refreshed) response.setHeader('Set-Cookie', refreshed);
        } catch (err) {
          log(`延长控制台会话有效期失败：${String(err)}`);
        }
      }
    }
    if (found && !isNodeRoute(found.route) && !isNodeReleaseRoute(found.route) && !isWikiRoute(found.route) && !isInboundRoute(found.route)) {
      const browserRoute = found.route;
      await browserRoute.handle({ ...asked, visitor });
      return;
    }
    // Reachable from outside: past the table there are only the pages, which both
    // listeners serve to a browser that is signed in. Anything else goes in the table.
    if (request.method === 'GET' && !url.pathname.startsWith('/api/') && (await serveConsole(request, response, url))) return;
    throw new HttpError(404, '没有这个接口');
  }

  // ---- Wiki MCP (docs/design/knowledge-and-skills.md §4.3) ----

  function wikiTokenHeader(request: IncomingMessage): string {
    const header = request.headers['x-tycho-wiki-token'];
    return typeof header === 'string' ? header : '';
  }

  // A Wiki token is a round's own, minted when the machine took its credentials and revoked when
  // the round ended: it names the project it is bound to, and its grants, and nothing else.
  function resolveWikiCaller(token: string): RunKnowledgeSession | undefined {
    return token === '' ? undefined : options.runKnowledgeAuth?.authenticate(token);
  }

  // Who is asking, in the shape the library authorizes against: the project comes from the round's
  // token, never from an argument, so no argument can widen it. A Worker's round is not an inbound
  // turn: the knowledge tools it is granted reach the whole mounted vault on demand, while the
  // round's own brief and its resident injection stay at the project's default scope.
  function wikiCaller(session: RunKnowledgeSession, via: string): Caller {
    return { ctx: { actor: 'worker:' + session.name }, projectId: session.projectId, source: 'mcp', proposedBy: session.name + via, readScope: 'vault' };
  }

  // The four tools this token's grants open, and no others.
  const wikiToolsFor = (session: RunKnowledgeSession) => library.filter(({ grant }) => session.grants.includes(grant));

  // The Wiki MCP's one call, on this machine by the round's token or through a machine's node
  // channel: the four Wiki tools, by that token's grants, and nothing else.
  async function wikiCall(
    request: IncomingMessage,
    response: ServerResponse,
    session: RunKnowledgeSession,
    via: string,
  ): Promise<void> {
    const body = await readJson(request);
    if (body.method === 'tools/list') {
      sendJson(response, 200, { tools: wikiToolsFor(session).map(({ name, description, inputSchema }) => ({ name, description, inputSchema })) });
      return;
    }
    if (body.method !== 'tools/call') throw new InputError('只支持 tools/list 和 tools/call');
    sendJson(response, 200, await callLibrary(library, body.name, body.arguments, wikiCaller(session, via), session.grants));
  }

  // Standard Streamable HTTP JSON-RPC 2.0 MCP endpoint for Claude Code / Codex / Gemini / DSH
  // (speaks MCP protocol directly over HTTP without requiring a local stdio wrapper process).
  async function wikiStreamMcp(
    request: IncomingMessage,
    response: ServerResponse,
    session: RunKnowledgeSession,
    via: string,
  ): Promise<void> {
    const body = await readJson(request);
    const id = body.id;
    const method = typeof body.method === 'string' ? body.method : '';
    const params = (body.params && typeof body.params === 'object' ? body.params : {}) as { protocolVersion?: string; name?: string; arguments?: unknown };
    if (id === undefined) {
      response.writeHead(202);
      response.end();
      return;
    }
    const reply = (result: unknown) => sendJson(response, 200, { jsonrpc: '2.0', id, result });
    const fail = (code: number, message: string) => sendJson(response, 200, { jsonrpc: '2.0', id, error: { code, message } });

    switch (method) {
      case 'initialize':
        reply({
          protocolVersion: params.protocolVersion ?? '2025-03-26',
          capabilities: { tools: {} },
          serverInfo: { name: WIKI_MCP, version: '1.0' },
          instructions: wikiMcpInstructions(),
        });
        return;
      case 'ping':
        reply({});
        return;
      case 'tools/list': {
        const list = {
          tools: wikiToolsFor(session).map(({ name, description, inputSchema }) => ({ name, description, inputSchema })),
        };
        reply(toJsonSchemaToolsList(list));
        return;
      }
      case 'tools/call': {
        const result = await callLibrary(
          library,
          params.name,
          params.arguments,
          wikiCaller(session, via),
          session.grants,
        );
        reply(result);
        return;
      }
      default:
        fail(-32601, `不支持的方法：${method}`);
    }
  }

  function policyErrorStatus(err: PolicyError): number {
    switch (err.code) {
      case 'EVENT_ID_CONFLICT':
      case 'STALE_PAUSE_EPOCH':
      case 'ANSWER_ALREADY_CONSUMED':
        return 409;
      case 'BREAKER_OPEN':
      case 'BREAKER_HALF_OPEN_BUSY':
      case 'PAUSED':
        return 503;
      case 'EXTERNAL_READ_ONLY':
      case 'GRANT_MISSING':
      case 'AGENT_TARGET_REFUSED':
        return 403;
      case 'NOT_FOUND':
        return 404;
      case 'INVALID_INPUT':
      case 'AGENT_CYCLE_DETECTED':
        return 400;
    }
  }

  function computePoolErrorStatus(err: ComputePoolError): number {
    switch (err.code) {
      case 'INVALID_INPUT':
        return 400;
      case 'DESTROY_FORBIDDEN':
        return 403;
      case 'RESOURCE_NOT_FOUND':
        return 404;
      case 'PROVIDER_UNSUPPORTED_ACTION':
        return 501;
      case 'PROVIDER_UNCONFIGURED':
      case 'RESOURCE_TERMINAL':
      case 'REVISION_CONFLICT':
      case 'OPERATION_IN_FLIGHT':
      case 'OPERATION_CONFLICT':
      case 'PARK_BLOCKED':
        return 409;
    }
  }

  function report(response: ServerResponse, err: unknown): void {
    const unavailable = err instanceof DegradedError || ledger.dispatchConditions().paused === null;
    const confirm = err instanceof ConfirmationRequired;
    const policy = err instanceof PolicyError;
    const compute = err instanceof ComputePoolError;
    const expected = err instanceof HttpError || err instanceof NotFoundError || err instanceof InputError || confirm || unavailable || policy || compute;
    const status = err instanceof HttpError
      ? err.status
      : err instanceof NotFoundError
        ? 404
        : policy
          ? policyErrorStatus(err)
          : compute
            ? computePoolErrorStatus(err)
            : err instanceof RevisionConflict || err instanceof ConfigConflict
              ? 409
              : err instanceof InputError
                ? 400
                : confirm
                  ? 409
                  : unavailable
                    ? 503
                    : 500;
    if (!expected) {
      const requestId = randomBytes(6).toString('hex');
      const detail = err instanceof Error ? (err.stack ?? err.message) : String(err);
      log(`HTTP 处理失败 [${requestId}]：${detail}`);
      if (response.headersSent) response.end();
      else sendJson(response, 500, { error: '服务内部错误，请查看服务端日志', request_id: requestId });
      return;
    }
    if (status === 500) log(`HTTP 处理失败：${String(err)}`);
    if (response.headersSent) response.end();
    else sendJson(response, status, {
      error: (err as Error).message,
      ...(policy ? { code: err.code } : {}),
      ...(compute ? { code: err.code, detail: err.detail } : {}),
      ...(confirm ? { needs_confirm: true, ...err.detail } : {}),
    });
  }

  // Two listeners, one set of routes: what differs is which of them can be reached.
  const answerOn = (outside: boolean) => (request: IncomingMessage, response: ServerResponse): void => {
    route(request, response, outside).catch((err: unknown) => report(response, err));
  };
  const listenOn = (listener: Server, port: number, host: string): Promise<number> =>
    new Promise((resolve, reject) => {
      listener.once('error', reject);
      listener.listen(port, host, () => resolve((listener.address() as AddressInfo).port));
    });
  const server = createServer(answerOn(false));
  function outsideListener() {
    let current: Server | undefined;
    let boundPort = 0;
    function close(): Promise<void> {
      const listener = current;
      current = undefined;
      boundPort = 0;
      if (!listener) return Promise.resolve();
      listener.closeAllConnections();
      return new Promise((resolve) => listener.close(() => resolve()));
    }
    return {
      async listen(port: number): Promise<number> {
        await close();
        const listener = createServer(answerOn(true));
        try {
          const bound = await listenOn(listener, port, LOOPBACK_ADDRESS);
          current = listener;
          boundPort = bound;
          return bound;
        } catch (err) {
          if ((err as NodeJS.ErrnoException).code !== 'EADDRINUSE') throw err;
          throw new Error(`对外入口的端口 ${port} 被别的程序占着。请关闭占用它的程序，或修改对应的对外入口端口`, { cause: err });
        }
      },
      port: () => boundPort,
      close,
    };
  }
  const outside = outsideListener();
  const reverseProxy = outsideListener();
  // The one word that what a page shows may be out of date: no content, the page reads again
  // what it has on screen (docs/design/console.md, 数据怎么保持新). Each commit carries the
  // domains and scope it touched; the stream's window unions them, so several commits of one
  // request are still one word, and none of them is lost.
  const stopChanged = ledger.onChange((news) => {
    if (stream.size) streamState.changed(news);
    stream.publish('changed', changedPayloadOf(news));
  });
  const poll = setInterval(() => {
    try {
      measure('sse', pushTaskChanges);
    } catch (err) {
      log(`任务状态推送失败：${String(err)}`);
    }
  }, TASK_POLL_MS);
  poll.unref();

  return {
    // What there is to reach, and which of it through the gateway.
    routes: routes.map((each) => ({ method: each.method, path: each.path, outside: each.outside === true, auth: authOf(each) })),

    listen: (listenPort: number, host: string): Promise<number> => listenOn(server, listenPort, host),

    // Both apply the external route and authentication policy. The SSH gateway may
    // reconnect or be disabled without closing the local reverse proxy listener.
    outside,
    reverseProxy,

    async close(): Promise<void> {
      closing = true;
      const closeReports = reports.close();
      clearInterval(poll);
      stopChanged();
      skillsManifestCache.close();
      for (const subscription of runSubscriptions.values()) subscription.stop();
      runSubscriptions.clear();
      stream.close();
      await Promise.all([outside.close(), reverseProxy.close()]);
      server.closeAllConnections();
      await Promise.all([closeReports, new Promise<void>((resolve) => server.close(() => resolve()))]);
    },
  };
}
