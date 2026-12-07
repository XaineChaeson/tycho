import { createHash } from 'node:crypto';
import type { Login, LoginStore } from '../runner/snapshot.ts';
import { formatTaskProjectFilesScope, inRange } from '../runner/snapshot.ts';
import { ulid } from './ids.ts';
import {
  isPreviewableArtifactMime,
  isProjectFileKind,
  isTextFileMime,
  normalizeProjectFileMime,
  normalizeProjectFileName,
  PROJECT_FILE_KINDS,
  readProjectFileBytes,
  removeProjectFileBytes,
  toProjectFileSummary,
  workerDeliverableMatcher,
  writeProjectFileBytes,
  type ProjectFileKind,
} from './project-files.ts';
import type { Runner } from '../runner/runner.ts';
import { loginStatusLine, machineEndLines, machineScopeText, machineSourceText, nodeReleaseText } from '../shared/labels.ts';
import { loginName } from '../shared/logins.ts';
import { TASK_STATES } from '../shared/task-semantics.ts';
import { resolveTier, TIERS, TIER_IDS, type TierId } from '../shared/tiers.ts';
import { VERDICT_LABELS, type VerdictRecord } from '../shared/review.ts';
import { parseReviewOf, taskCreationIntent } from './review.ts';
import { JOIN_MATERIALS_ENV, HOST_URL_ENV } from '../shared/node-protocol.ts';
import type { NodeReleaseHeld } from '../shared/node-protocol.ts';
import type { Acceptor } from './accept.ts';
import type { TaskOperation } from './router-calls.ts';
import { redactWorkerDiagnosticText } from './router-call-text.ts';
import { createLandingTask } from './land.ts';
import { isPackageName, type ReleaseFile } from './releases.ts';
import { GRANT_IDS, GRANTS, notGrantedText } from '../shared/grants.ts';
import { loginStatus } from './accounts.ts';
import { ConfirmationRequired, DegradedError, InputError } from './errors.ts';
import {
  ACTION_KINDS,
  PolicyError,
  isGatedAction,
  isGrantRequiredAction,
  mergeOrigins,
  type ActionKind,
  type EventOrigin,
  type PauseEpochToken,
} from './execution-policy.ts';
import type { Ctx, Ledger, RunMetaRow, RunRow, TaskRow, TaskState } from './ledger.ts';
import type { TriggerView } from './triggers.ts';
import { INTERNAL_EVENT_KINDS, INTERNAL_EVENT_LABELS, INTERNAL_EVENT_WHEN } from '../shared/internal-events.ts';
import { TRIGGER_SOURCES } from '../shared/triggers.ts';
import {
  PROJECT_MESSAGE_CLOSURE,
  PROJECT_MESSAGE_MAX_BYTES,
  PROJECT_MESSAGE_SUMMARY_MAX_CHARS,
  type ProjectMessageOrigin,
} from '../shared/triggers.ts';
import { machineEnds } from './ledger.ts';
import type { Machines } from './machines.ts';
import type { Nodes } from './nodes.ts';
import { blockedBy, candidateLogins, loginStandings } from './pick.ts';
import type { Reported } from './executor-status.ts';
import { WIKI_TOOL_NAMES, type WikiTokenGrant, type WikiToolName } from '../shared/wiki.ts';
import { parseTaskPrefer } from '../shared/tasks.ts';
import { callLibrary, createLibrary, type Caller } from './library.ts';
import { historyEvidenceInputSchema } from './history-evidence.ts';
import { OPEN_REQUESTS_PAGE, requestView } from './router-material.ts';
import { readRunReport, reportFilesOf } from './reports.ts';
import { runErrorView } from './run-view.ts';
import { described, json, object, problem, STRING, type Args, type Schema, type ToolResult } from './tool-schema.ts';
import type { SourceView, TaskSource } from '../shared/sources.ts';
import { parseGitHubRepo, type GitHubService } from './github.ts';
import { IM_CHANNELS, type ImChannel } from '../shared/im.ts';
import { AGENT_TUNABLE_SETTINGS, type ConfigProposalChange, type ConfigProposals } from './config-proposals.ts';
import { dispatchSlotIdentity, logicalAccountKey, type DispatchSlotsConfig } from '../shared/dispatch-slots.ts';
import type { DispatchPresets } from './settings.ts';
import { EXECUTOR_IDS } from '../adapters/all.ts';
import { poolMemberVersion, poolVersionCounts } from '../shared/node-pools.ts';
import { poolAllowedForProject } from './node-pools.ts';

export type { ToolResult } from './tool-schema.ts';

// The project (and optional domain lead) a call was bound to (project-sessions §4, domain-leads §6):
// derived strictly by the service from the process/turn token, never from anything the model sends.
// A turn working another project's cross-project message carries what the Host itself stamped on
// that message (project-sessions §4): its original trigger source.
export interface CrossProjectTurn {
  origin: ProjectMessageOrigin;
}

export interface Scope {
  projectId: string;
  leadId?: string | null;
  crossProject?: CrossProjectTurn;
  // Who set this turn going, as the Host stamped it from the ledger's own inbound batch
  // (`resolveBatchPolicy` / `projectMessageOriginOf`, never a model's claim). It is what decides
  // both tool authorization and how far a Wiki read may reach.
  origin?: ProjectMessageOrigin;
  // Frozen event-level ActionKind constraints for `internal` events (Wave 2C/2E).
  eventConstraints?: readonly ActionKind[];
  // Causal root `accepted_event.id` for the current turn batch.
  rootEventId?: string | null;
  // Pause epoch token captured when the turn began; gated write calls fail if pause state changed.
  pauseEpoch?: PauseEpochToken | null;
}

export interface ToolDeclaration {
  readonly actionKind: ActionKind;
  readonly scope: 'both' | 'project_router' | 'lead';
  readonly crossProjectReadOnly: boolean;
}

// Single authoritative declaration table for every MCP tool offered to Project Routers and Domain
// Leads (Wave 2E-5). `PROJECT_ROUTER_ONLY_TOOLS`, `LEAD_ONLY_TOOLS`, `CROSS_PROJECT_READ_ONLY_TOOLS`,
// `CROSS_PROJECT_WRITE_TOOLS`, and `TOOL_ACTION_KINDS` are all derived from this one table so
// adding a tool is one row and can never drift between discovery and execution.
// Notice there is intentionally NO model-callable `settle_run` tool: settlement is Host-only.
export const TOOL_DECLARATIONS: Readonly<Record<string, ToolDeclaration>> = {
  // ---- Read & ask-user tools (allowed in cross-project external read-only mode) ----
  ask_user: { actionKind: 'ask_user', scope: 'both', crossProjectReadOnly: true },
  get_dispatch_policy: { actionKind: 'read_query', scope: 'both', crossProjectReadOnly: true },
  get_project: { actionKind: 'read_query', scope: 'both', crossProjectReadOnly: true },
  get_run_log: { actionKind: 'read_query', scope: 'both', crossProjectReadOnly: true },
  get_run_report: { actionKind: 'read_query', scope: 'both', crossProjectReadOnly: true },
  get_task: { actionKind: 'read_query', scope: 'both', crossProjectReadOnly: true },
  github_get_pr: { actionKind: 'read_query', scope: 'both', crossProjectReadOnly: true },
  github_list_prs: { actionKind: 'read_query', scope: 'both', crossProjectReadOnly: true },
  list_config_proposals: { actionKind: 'read_query', scope: 'both', crossProjectReadOnly: true },
  list_decisions: { actionKind: 'read_query', scope: 'both', crossProjectReadOnly: true },
  list_leads: { actionKind: 'read_query', scope: 'project_router', crossProjectReadOnly: true },
  list_logins: { actionKind: 'read_query', scope: 'both', crossProjectReadOnly: true },
  list_machines: { actionKind: 'read_query', scope: 'both', crossProjectReadOnly: true },
  list_open_requests: { actionKind: 'read_query', scope: 'both', crossProjectReadOnly: true },
  list_pools: { actionKind: 'read_query', scope: 'both', crossProjectReadOnly: true },
  list_project_files: { actionKind: 'read_query', scope: 'both', crossProjectReadOnly: true },
  list_tasks: { actionKind: 'read_query', scope: 'both', crossProjectReadOnly: true },
  list_triggers: { actionKind: 'read_query', scope: 'both', crossProjectReadOnly: true },
  list_unverified_requests: { actionKind: 'read_query', scope: 'both', crossProjectReadOnly: true },
  list_wiki: { actionKind: 'read_query', scope: 'both', crossProjectReadOnly: true },
  read_group_context: { actionKind: 'read_query', scope: 'both', crossProjectReadOnly: true },
  read_project_file: { actionKind: 'read_query', scope: 'both', crossProjectReadOnly: true },
  read_wiki: { actionKind: 'read_query', scope: 'both', crossProjectReadOnly: true },
  search_history_evidence: { actionKind: 'read_query', scope: 'both', crossProjectReadOnly: true },
  search_wiki: { actionKind: 'read_query', scope: 'both', crossProjectReadOnly: true },

  // ---- Write, dispatch, delegation, reply, and scheduling tools ----
  abandon_task: { actionKind: 'direct_write', scope: 'both', crossProjectReadOnly: false },
  accept_task: { actionKind: 'direct_write', scope: 'both', crossProjectReadOnly: false },
  answer_approval: { actionKind: 'direct_write', scope: 'both', crossProjectReadOnly: false },
  conclude_thread: { actionKind: 'direct_write', scope: 'both', crossProjectReadOnly: false },
  confirm_machine_destroyed: { actionKind: 'direct_write', scope: 'both', crossProjectReadOnly: false },
  confirm_machine_retained: { actionKind: 'direct_write', scope: 'both', crossProjectReadOnly: false },
  continue_task: { actionKind: 'delegate_write', scope: 'both', crossProjectReadOnly: false },
  create_task: { actionKind: 'delegate_write', scope: 'both', crossProjectReadOnly: false },
  create_trigger: { actionKind: 'schedule_write', scope: 'both', crossProjectReadOnly: false },
  ensure_lead: { actionKind: 'delegate_write', scope: 'project_router', crossProjectReadOnly: false },
  hold_task: { actionKind: 'direct_write', scope: 'both', crossProjectReadOnly: false },
  integrate_task: { actionKind: 'merge', scope: 'both', crossProjectReadOnly: false },
  interrupt_task: { actionKind: 'direct_write', scope: 'both', crossProjectReadOnly: false },
  invite_machine: { actionKind: 'direct_write', scope: 'both', crossProjectReadOnly: false },
  // Cross-project messaging is strictly `delegate_write` and never opens under read-only cross-agent auth.
  message_project: { actionKind: 'delegate_write', scope: 'both', crossProjectReadOnly: false },
  post_group_update: { actionKind: 'direct_write', scope: 'both', crossProjectReadOnly: false },
  propose_config_change: { actionKind: 'direct_write', scope: 'both', crossProjectReadOnly: false },
  propose_lead_retire: { actionKind: 'direct_write', scope: 'project_router', crossProjectReadOnly: false },
  release_task: { actionKind: 'release', scope: 'both', crossProjectReadOnly: false },
  // Direct external inbound turns may post a single public receipt reply (`actionKind: 'reply'`),
  // while cross-project external turns remain blocked (`crossProjectReadOnly: false`).
  reply_to_inbound_source: { actionKind: 'reply', scope: 'both', crossProjectReadOnly: false },
  report_to_project_router: { actionKind: 'delegate_write', scope: 'lead', crossProjectReadOnly: false },
  resume_task: { actionKind: 'direct_write', scope: 'both', crossProjectReadOnly: false },
  retire_pool_node: { actionKind: 'direct_write', scope: 'both', crossProjectReadOnly: false },
  rework_task: { actionKind: 'delegate_write', scope: 'both', crossProjectReadOnly: false },
  route_to_lead: { actionKind: 'delegate_write', scope: 'project_router', crossProjectReadOnly: false },
  schedule_wake: { actionKind: 'schedule_write', scope: 'both', crossProjectReadOnly: false },
  set_trigger_enabled: { actionKind: 'schedule_write', scope: 'both', crossProjectReadOnly: false },
  update_lead: { actionKind: 'direct_write', scope: 'project_router', crossProjectReadOnly: false },
  update_task: { actionKind: 'direct_write', scope: 'both', crossProjectReadOnly: false },
  update_trigger: { actionKind: 'schedule_write', scope: 'both', crossProjectReadOnly: false },
  write_project_file: { actionKind: 'direct_write', scope: 'both', crossProjectReadOnly: false },
  write_wiki: { actionKind: 'wiki_write', scope: 'both', crossProjectReadOnly: false },
};

export const PROJECT_ROUTER_ONLY_TOOLS: ReadonlySet<string> = new Set(
  Object.entries(TOOL_DECLARATIONS).filter(([, decl]) => decl.scope === 'project_router').map(([name]) => name),
);
export const LEAD_ONLY_TOOLS: ReadonlySet<string> = new Set(
  Object.entries(TOOL_DECLARATIONS).filter(([, decl]) => decl.scope === 'lead').map(([name]) => name),
);
export const CROSS_PROJECT_READ_ONLY_TOOLS: ReadonlySet<string> = new Set(
  Object.entries(TOOL_DECLARATIONS).filter(([, decl]) => decl.crossProjectReadOnly).map(([name]) => name),
);
export const CROSS_PROJECT_WRITE_TOOLS: ReadonlySet<string> = new Set(
  Object.entries(TOOL_DECLARATIONS).filter(([, decl]) => !decl.crossProjectReadOnly).map(([name]) => name),
);
export const TOOL_ACTION_KINDS: Readonly<Record<string, ActionKind>> = Object.fromEntries(
  Object.entries(TOOL_DECLARATIONS).map(([name, decl]) => [name, decl.actionKind]),
);

// What a message says about itself, as its own MCP text block next to the structured result: the
// answer arrives in this project's inbox by itself, so nothing in this turn waits for it.
const MESSAGE_PROJECT_ASYNC_HINT =
  '[异步契约] 跨项目消息是异步的：对方项目处理完后，答复会自动回到本项目收件箱并唤醒你。本轮不要轮询、不要等待，可以继续推进其他无关事项。'
  + PROJECT_MESSAGE_CLOSURE;

// A Router's tool: its arguments may depend on the project, as a login's choices do.
interface RouterTool {
  name: string;
  description: string;
  inputSchema: Schema | ((here: Scope) => Schema);
  priorResult?(args: unknown, ctx: Ctx, here: Scope): string | undefined;
  run(args: Args, ctx: Ctx, here: Scope): string | Promise<string>;
}

// The `source` argument create_task and update_task take (docs/design/code-sources.md §3): the
// id of one of this project's sources, from get_project's list. Absent: the default, the first.
// A adds it to both schemas and their runs, checks the id against the project's list, and pins
// the Task to that item as it stands then; an update may move the pin.
export interface TaskSourceArgument {
  source?: string | null;
}

// The part of get_project's answer that tells the Router where the project's code can come from
// and what is already running where (docs/design/code-sources.md §3). Every source in the
// project's order, its default marked and labelled (shared/sources.ts SourceView), and for each
// source id the Tasks that have a live Run on it — the fact the Router arranges concurrency by.
// A renders it; D shows the same list on the project page, which is the only place it is edited.
export interface ProjectSourcesView {
  sources: SourceView[];
  running_by_source: Record<string, string[]>;
}


interface ToolOptions {
  readReport?: (run: RunRow, ref: string, range?: { offset?: number; limit?: number }) => ReturnType<typeof readRunReport>;
  ledger: Ledger;
  dataDir?: string;
  github?: Pick<GitHubService, 'listPullRequests' | 'getPullRequest'>;
  runner: Pick<Runner, 'interrupt' | 'events' | 'abandon'>;
  // Every login a round can run as: the accounts and the machines' own logins.
  logins: LoginStore;
  // The machines there are, for list_machines.
  machines: Pick<Machines, 'list'>;
  // What a machine last reported about one of its executors, for list_logins: whether a
  // machine's own login is signed in there now. Absent: nothing reported.
  reported?: Reported;
  // Accepting a Task, which is also when its Run's artifacts come back: one implementation
  // for this entrance and the page's, so a release is never made of half an acceptance.
  accept: Acceptor;
  // Putting a package in place: the console's own entry, which the Router reaches only for
  // what its project grants.
  release?: (runId: string, chosen: ReleaseFile, ctx: Ctx) => { started: boolean; version: string };
  // Whether a machine is connected now (and optional command delivery for retire_pool_node).
  nodes?: Pick<Nodes, 'connected'> & Partial<Pick<Nodes, 'send' | 'reportedCapabilities' | 'reportedAutoUpdate' | 'refusesProtocol'>>;
  // What a machine last said about the version it runs, and this host's own version, for
  // list_machines (docs/design/nodes.md §1.4). Absent in a test that does not ask about it.
  nodeRelease?: { host: string; reported: (machineId: string) => NodeReleaseHeld | null };
  serviceManager?: (machineId: string) => import('../shared/service-manager.ts').ServiceManagerReport | null;
  localSkills?: (machineId: string) => import('../shared/node-protocol.ts').NodeLocalSkillSummary[] | null | undefined;
  // What the owner's settings allow a quota for spawned machines to be (nodes.md §1.3),
  // read at each call: the most machines one may register, its default span and its longest,
  // and how long a material lasts.
  inviteLimits?: () => { maxMachines: number; ttlMs: number; maxTtlMs: number; materialTtlMs: number };
  // The executors the Router can be running on: what a knowledge gate of its proposals may not
  // run on (docs/design/knowledge-and-skills.md §3). Prefer `routerExecutorsFor(projectId)` so
  // only the actual executor backing that project's Router is excluded instead of every adapter
  // capable of routing.
  routerExecutors?: string[];
  routerExecutorsFor?: (projectId: string) => string[];
  // Optional self-configuration proposal engine & live dispatch policy reader so Router can
  // inspect load-balancing policy and propose (or safely auto-apply) project/global tuning.
  configProposals?: ConfigProposals;
  dispatchPolicy?: (projectId: string) => {
    warn_percent: number;
    max_runs_per_machine: number;
    agent_auto_apply: boolean;
    global_slots: DispatchSlotsConfig | null;
    project_slots: DispatchSlotsConfig | null;
    project_router: { account: string | null; tier: string | null };
  };
  openRequestsPage?: () => number;
  maxProjectFiles?: () => number;
  maxProjectFilesMb?: () => number;
  // The named dispatch presets the owner configured (`dispatch.presets`, service/settings.ts),
  // read at each call so a preset added now is usable in the next one. Absent: none configured.
  dispatchPresets?: () => DispatchPresets;
  onWakeScope?: (projectId: string, leadId: string | null) => void;
}

const DEFAULT_LOG_TAIL = 50;
const DEFAULT_READ_FILE_CHARS = 32_000;
const MAX_READ_FILE_CHARS = 65_536;
const MAX_ROUTER_WRITE_BYTES = 2 * 1024 * 1024;
const TASK_PROJECT_FILES_LIMIT = 20;
const TASK_PROJECT_FILES_BYTES_LIMIT = 10 * 1024 * 1024;
// list_tasks: one page, and what the Router reads without noticing more than this.
const LIST_TASKS_LIMIT = 50;
const LIST_TASKS_MAX = 200;

const QUESTION: Schema = {
  type: 'object',
  properties: {
    question: STRING,
    about: described('可选：该题的背景、权衡或影响说明'),
    options: { type: 'array', items: STRING },
    recommend: { type: 'integer', description: '推荐选项的 0-based 序号' },
  },
  required: ['question'],
  additionalProperties: false,
};



// A trigger's time rule as the Router writes it; scheduleOf turns it into the ledger's.
const SCHEDULE: Schema = {
  ...object({
    kind: { type: 'string', enum: ['once', 'every', 'cron'], description: 'once 一次、every 固定间隔、cron' },
    at: described('once：带时区的时刻，ISO 8601'),
    every_minutes: { type: 'integer', description: 'every：隔多少分钟' },
    start_at: described('every：从哪个时刻起算（带时区），不填从现在起'),
    cron: described('cron：五个字段，分 时 日 月 星期，例如 0 8 * * 1-5'),
    zone: described('cron：IANA 时区，例如 Asia/Shanghai；不填用主机的时区'),
  }, ['kind']),
  description: '什么时候触发',
};
// What an internal-event trigger subscribes to (docs/design/triggers.md §2.3), from the one declaration.
const EVENT: Schema = {
  ...object({
    kind: { type: 'string', enum: [...INTERNAL_EVENT_KINDS], description: INTERNAL_EVENT_KINDS.map((kind) => `${kind}：${INTERNAL_EVENT_WHEN[kind]}`).join('；') },
    task_id: described('只看这个任务和它下面的任务；不填看本项目的全部任务'),
  }, ['kind']),
  description: '订阅哪种内部事件',
};
const MISSED: Schema = { type: 'string', enum: ['latest', 'skip'], description: '服务停着时错过的时刻：latest 补最近一次（默认），skip 跳过' };
const EXPIRES = described('截止时间，带时区；过了只记“过期”，不再投消息');
const PUSH_FINAL: Schema = { type: 'boolean', description: '处理完这条触发消息后，把你这一回合的最终回复推给主人' };
const RECENT_FIRES = 20;

function scheduleOf(given: Args): Record<string, unknown> {
  switch (given.kind) {
    case 'once':
      return { kind: 'once', at: given.at };
    case 'every':
      return { kind: 'every', every_ms: typeof given.every_minutes === 'number' ? given.every_minutes * 60_000 : undefined, anchor: given.start_at ?? new Date().toISOString() };
    default:
      return { kind: 'cron', expr: given.cron, zone: given.zone };
  }
}

function parsed(text: string | null): unknown {
  return text === null ? null : JSON.parse(text);
}

// What a Task is and what it runs on: its role by id and name, the tier it runs on now, and
// whether that is the role's default, an override, a review following its product, or an
// escalation — with its reason where it has one.
function dispatchFields(task: TaskRow) {
  return { tier: task.tier, independent_review: !!task.independent_review, review_focus: task.review_focus };
}

// What a review is bound to and what it concluded; for a reviewed Task, its reviews and
// whether acceptance is open. Read for the Router as the ledger holds it, never rebuilt.
function reviewFields(ledger: Pick<Ledger, 'reviewsOf' | 'reviewGate'>, task: TaskRow) {
  const verdictOf = (row: TaskRow) => {
    const verdict = row.verdict_json === null ? null : (JSON.parse(row.verdict_json) as VerdictRecord);
    return verdict === null ? null : { ...verdict, result: `${VERDICT_LABELS[verdict.result]}（${verdict.result}）` };
  };
  const binding = parseReviewOf(task.review_of_json);
  if (binding !== null) {
    const { task_id, run_id, revision, reviewed, files, writers } = binding;
    return {
      review_of: {
        task_id, run_id, revision, ...(reviewed === undefined ? {} : { reviewed }), files, excluded_executors: writers,
      },
      verdict: verdictOf(task),
    };
  }
  const reviews = ledger.reviewsOf(task.id).map((review) => ({ task_id: review.id, state: review.state, verdict: verdictOf(review) }));
  const gate = task.state === 'ready' ? ledger.reviewGate(task.id) : null;
  return reviews.length === 0 && gate === null ? {} : { reviews, ...(gate === null ? {} : { accept_blocked: gate }) };
}

function runView({ receipt_json, error_json, ...run }: RunMetaRow, currentName: (id: string) => string | undefined) {
  return { ...run, receipt: parsed(receipt_json), error: runErrorView({ ...run, error_json }, currentName) };
}

function latestSettlement(runs: RunMetaRow[]) {
  const last = runs.findLast((run) => run.state === 'ended');
  return last
    ? { run_id: last.id, exit_kind: last.exit_kind, exit_code: last.exit_code, receipt: parsed(last.receipt_json), ended_at: last.ended_at }
    : null;
}

function taskOperation(value: unknown, ctx: Ctx): TaskOperation | undefined {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const { operation_key, ...args } = value as Record<string, unknown>;
  if (operation_key === undefined) return undefined;
  if (typeof operation_key !== 'string' || !/^[a-zA-Z0-9_.:-]{1,128}$/.test(operation_key)) {
    throw new InputError('操作编号限 1 至 128 位字母、数字、点、下划线、冒号或连字符');
  }
  if (ctx.toolCallId === undefined) throw new InputError('操作编号需要从负责人工具入口传入');
  return {
    key: createHash('sha256').update(operation_key).digest('hex'),
    hash: createHash('sha256').update(stableArgs(args)).digest('hex'),
  };
}

function stableArgs(value: unknown): string {
  if (Array.isArray(value)) return '[' + value.map(stableArgs).join(',') + ']';
  if (value !== null && typeof value === 'object') {
    return '{' + Object.entries(value).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)
      .map(([key, item]) => JSON.stringify(key) + ':' + stableArgs(item)).join(',') + '}';
  }
  return JSON.stringify(value);
}

export function createTools({ ledger, dataDir, github, runner, readReport, logins, machines, accept, release, nodes, nodeRelease, serviceManager, localSkills, inviteLimits, reported, routerExecutors = [], routerExecutorsFor, configProposals, dispatchPolicy, openRequestsPage, maxProjectFiles, maxProjectFilesMb, dispatchPresets, onWakeScope }: ToolOptions) {
  const effectiveOpenRequestsPage = (): number => Math.max(1, Math.floor(openRequestsPage?.() ?? OPEN_REQUESTS_PAGE));
  const effectiveMaxProjectFiles = (): number => Math.max(1, Math.floor(maxProjectFiles?.() ?? TASK_PROJECT_FILES_LIMIT));
  const effectiveMaxProjectFilesBytes = (): number => Math.max(1, Math.floor(maxProjectFilesMb?.() ?? Math.floor(TASK_PROJECT_FILES_BYTES_LIMIT / (1024 * 1024)))) * 1024 * 1024;
  const presetsNow = (): DispatchPresets => dispatchPresets?.() ?? {};
  function projectStandings(projectId: string, at: number) {
    const mine = ledger.loginPool({ project_id: projectId }, true).ids.flatMap(id => {
      const login = logins.get(id);
      return login ? [login] : [];
    });
    return loginStandings(ledger, logins, mine, projectId, at);
  }

  // Raw slot keys are identifiers too. Publish only keys this project's own logins
  // can name, even when a hidden subscription peer contributed a quota reading.
  function visibleSlots(config: DispatchSlotsConfig | null, mine: readonly Login[]) {
    if (!config) return null;
    return Object.fromEntries(Object.entries(config).map(([tier, slots]) => {
      const keys = new Set(mine.flatMap(login => {
        if (!login.machine && !login.poolId) return [login.id];
        const identity = ledger.loginState(login.id).identity;
        const scoped = dispatchSlotIdentity(login, identity, tier as TierId, resolveTier(tier, login)?.value);
        return [login.id, `executor:${login.executor}`, logicalAccountKey(scoped, tier as TierId)];
      }));
      return [tier, Object.fromEntries(Object.entries(slots).map(([slot, ids]) => [slot, ids.filter((id: string) => keys.has(id))]))];
    }));
  }

  // The two placement fields a Task is created with (roles-and-tiers.md): what the call named
  // itself, and what the preset it named expands to underneath. A preset is a name the owner
  // registered (settings `dispatch.presets`), so one that is not there is refused loudly, with
  // what there is; an explicit field wins over the preset's, `null` included.
  const creationDispatch = (args: Args): { tier: TierId | undefined; preferExecutor: string | null | undefined } => {
    const named = typeof args.preset === 'string' ? args.preset.trim() : undefined;
    if (named === undefined) return { tier: args.tier, preferExecutor: args.prefer_executor };
    const presets = presetsNow();
    const preset = Object.hasOwn(presets, named) ? presets[named] : undefined;
    if (preset === undefined) {
      const known = Object.keys(presets);
      throw new InputError(known.length === 0
        ? `还没有配置任何派发预设，用不了 preset=${named}；可以直接传 tier 与 prefer_executor`
        : `没有这个派发预设：${named}（已配置的是：${known.join('、')}）`);
    }
    return {
      tier: args.tier ?? preset.tier,
      preferExecutor: args.prefer_executor === undefined ? preset.prefer_executor ?? null : args.prefer_executor,
    };
  };
  const requireProjectScope = (here: Scope): string => {
    if (!here.projectId || here.projectId.trim() === '') {
      throw new InputError('项目文件工具只能在项目上下文中使用');
    }
    return here.projectId;
  };
  const requireFilesDataDir = (): string => {
    if (!dataDir) throw new InputError('服务未配置文件存储目录，暂不支持读写项目文件');
    return dataDir;
  };
  const resolveGitHubRepo = (here: Scope, explicitRepo?: string): string => {
    const sources = ledger.projectSources(here.projectId);
    const authorized = new Map<string, string>();
    let firstSourceUrl: string | undefined;
    for (const source of sources) {
      if (source.kind !== 'repo') continue;
      const parsed = parseGitHubRepo(source.url);
      if (parsed === null) continue;
      const normalized = `${parsed.owner}/${parsed.repo}`.toLowerCase();
      if (!authorized.has(normalized)) authorized.set(normalized, source.url);
      if (firstSourceUrl === undefined) firstSourceUrl = source.url;
    }
    if (typeof explicitRepo === 'string' && explicitRepo.trim() !== '') {
      const trimmed = explicitRepo.trim();
      const parsed = parseGitHubRepo(trimmed);
      if (parsed === null) {
        throw new InputError(`无效的 GitHub 仓库标识：${trimmed}（应为 owner/repo 或 GitHub 仓库 URL）`);
      }
      const normalized = `${parsed.owner}/${parsed.repo}`.toLowerCase();
      const boundSourceUrl = authorized.get(normalized);
      if (boundSourceUrl === undefined) {
        throw new InputError(`当前项目未绑定 GitHub 仓库 ${parsed.owner}/${parsed.repo}，仅允许访问本项目已配置的 GitHub 仓库来源`);
      }
      return boundSourceUrl;
    }
    if (firstSourceUrl !== undefined) return firstSourceUrl;
    throw new InputError('当前项目尚未配置 GitHub 仓库来源，请先在项目设置中添加 GitHub 仓库来源');
  };
  const nameOf = (id: string | null): string | null => id === null ? null : logins.get(id)?.name ?? '（已删除的登录）';
  const idOf = (name: string): string => {
    const login = logins.list().find((login) => login.name === name);
    if (!login) throw new InputError(`没有这个登录：${name}（名字可能已改，请重新 list_logins）`);
    return login.id;
  };
  const taskLine = (task: TaskRow) => {
    const { id, project_id, lead_id, title, state, reason, priority, login_id, machine_id, revision } = task;
    return {
      id, project_id,
      ...(lead_id ? { lead_id } : {}),
      title, state, reason, priority,
      login_id: nameOf(login_id),
      ...(machine_id === null ? {} : { machine_id }),
      prefer: preferView(task),
      ...dispatchFields(task),
      ...sourceFields(task),
      resumable: ledger.isTaskResumable(task.id),
      ...(task.thread_pinned ? { thread_pinned: true } : {}),
      revision,
    };
  };
  // What the Task prefers, with the login names it knows (roles-and-tiers.md): the executor
  // its next rounds try first inside the slot that wins, and the retired Router list.
  const preferView = (task: TaskRow) => {
    const prefer = parseTaskPrefer(task.prefer_json);
    return prefer === null ? null : {
      ...(prefer.executor === undefined ? {} : { executor: prefer.executor }),
      login_ids: prefer.login_ids.map((id) => nameOf(id) ?? '（已删除的登录）'),
      reason: prefer.reason,
    };
  };

  // What a Task works on, as a page shows it: the source it is pinned to (shared/sources.ts
  // TaskSourceView — the pin, which update_task's source moves, how it stands against the
  // project's list now, and the owner's label), and nothing for a Task of a project with no
  // source. The same projection the Task page uses (ledger.taskSourceView).
  const sourceFields = (task: TaskRow) => ledger.taskSourceView(task);

  // The Sources the project names and the Tasks running on each of them: what the Router
  // arranges concurrency by (docs/design/code-sources.md §3). Only a live Run counts; a Task
  // whose pin is gone from the list is running nowhere the project names.
  function runningBySource(projectId: string): Record<string, string[]> {
    const running = Object.fromEntries(ledger.projectSources(projectId).map((source) => [source.id, [] as string[]]));
    const tasks = new Map(ledger.listTasks({ projectId }).map((task) => [task.id, task]));
    for (const run of ledger.listActiveRuns()) {
      const task = tasks.get(run.task_id);
      if (task === undefined || task.source_json === null) continue;
      const pinned = JSON.parse(task.source_json) as TaskSource;
      const list = running[pinned.source_id];
      if (list !== undefined && !list.includes(task.id)) list.push(task.id);
    }
    return running;
  }

  // ---- Which project an object belongs to: one answer for every tool (project-sessions §4) ----
  // Asked before anything is done, the review's taking-over of files included. A Task of
  // another project, or of none, is not this Router's: it reads as one that is not there.
  function ownTask(scope: Scope, taskId: string): TaskRow {
    const task = ledger.hasTask(taskId) ? ledger.getTask(taskId) : undefined;
    if (!task || task.project_id !== scope.projectId) throw new InputError(`任务不存在：${taskId}（只看得到本项目的任务）`);
    if (scope.leadId && (task.lead_id ?? null) !== scope.leadId) {
      throw new InputError(`无权操作任务 ${taskId}（该任务不属于本分管负责人作用域）`);
    }
    return task;
  }
  function ownRun(scope: Scope, runId: string): RunRow {
    const run = ledger.hasRun(runId) ? ledger.getRun(runId) : undefined;
    const task = run && ledger.hasTask(run.task_id) ? ledger.getTask(run.task_id) : undefined;
    if (!run || task?.project_id !== scope.projectId) throw new InputError('Run 不存在（只看得到本项目的 Run）');
    if (scope.leadId && (task?.lead_id ?? null) !== scope.leadId) {
      throw new InputError('无权访问该 Run（所属任务不属于本分管负责人作用域）');
    }
    return run;
  }
  // A trigger of this project (docs/design/triggers.md §7); another project's reads as one that is not there.
  function ownTrigger(scope: Scope, id: string): TriggerView {
    const trigger = ledger.getTrigger(id);
    if (!trigger || trigger.project_id !== scope.projectId) throw new InputError(`触发器不存在：${id}（只看得到本项目的触发器）`);
    return trigger;
  }
  // The logins this project may run as now: the ledger's one derivation (§5).
  const poolOf = (scope: Scope): string[] => ledger.loginPool({ project_id: scope.projectId }).ids;
  const projectPage = (scope: Scope): string => `控制台“项目”页里的项目 ${ledger.getProject(scope.projectId).name}（#/projects/${scope.projectId}/settings）`;


  function requireAllowed(scope: Scope, loginId: string): void {
    const refused = ledger.loginRefusal({ project_id: scope.projectId }, loginId) ?? (logins.get(loginId) ? undefined : `${loginName(loginId)} 不存在`);
    if (refused !== undefined) throw new InputError(refused);
  }

  function tierWarning(loginId: string, tier: string): string | undefined {
    const login = logins.get(loginId);
    if (login === undefined || resolveTier(tier, login) === undefined) {
      return `${loginName(login ?? loginId)} 没有档位 ${tier}，可选：${Object.keys(login?.tiers ?? {}).join('、')}`;
    }
    return undefined;
  }

  const allowedMachinesOf = (scope: Scope) => {
    const range = ledger.projectMachines(scope.projectId);
    const names = range.machines.map(({ name }) => name);
    const allows = (id: string): boolean => (names.length === 0 && range.gone > 0 ? false : inRange(names, id));
    return machines.list().filter((machine) => {
      if (machine.leftAt !== undefined) return false;
      if (machine.poolId !== undefined) {
        const pool = ledger.nodePools?.getPool(machine.poolId);
        return pool !== undefined && poolAllowedForProject(pool, scope.projectId);
      }
      return machine.scope === undefined ? allows(machine.id) : machine.scope.project_id === scope.projectId;
    });
  };

  // Retired registrations still belong to their pool or inviting project.
  function requireRetirementScope(machineId: string, here: Scope, includeRetired = true): void {
    const target = machines.list().find((m) => m.id === machineId);
    if (!target) throw new InputError(`机器不存在：${machineId}`);
    if (!includeRetired && target.leftAt !== undefined) throw new InputError(`机器 ${machineId} 不在本项目可用范围内`);
    if (target.poolId !== undefined) {
      const pool = ledger.nodePools?.getPool(target.poolId);
      if (!pool || !poolAllowedForProject(pool, here.projectId)) {
        throw new InputError(`机器 ${machineId} 不在本项目可用范围内`);
      }
    } else if (target.scope?.project_id !== here.projectId) {
      throw new InputError(`机器 ${machineId} 不属于本项目`);
    }
  }

  function candidateWarning(scope: Scope, tier: string, fixedMachine?: string | null): string | undefined {
    const allowed = poolOf(scope);
    const matching = candidateLogins({ login_id: null, tier }, allowed, logins, ledger.loginOrder(tier, scope.projectId));
    if (fixedMachine) {
      if (matching.some((login) => login.machine === undefined || login.machine === fixedMachine)) return undefined;
      if (matching.length > 0) {
        return `项目 ${ledger.getProject(scope.projectId).name} 允许的登录里没有能在机器 ${fixedMachine} 上跑的 ${tier} 档位登录（需托管账号或 ${fixedMachine} 本机登录）`;
      }
    }
    if (matching.length > 0) return undefined;
    const project = ledger.getProject(scope.projectId);
    if (allowed.length === 0) return `项目 ${project.name} 暂无可用登录（请主人在${projectPage(scope)}配置）`;
    const offered = allowed.map((id) => `${nameOf(id)}（${Object.keys(logins.get(id)?.tiers ?? {}).join('、') || '已不存在'}）`).join('，');
    return `项目 ${project.name} 当前登录里没有档位 ${tier}：${offered}`;
  }

  // Advisory placement check: returns a warning instead of rolling back task creation/update.
  function placeWarning(scope: Scope, task: TaskRow): string | undefined {
    const source = ledger.sourceRefusal(task);
    if (source !== undefined) return source;
    const tier = task.tier;
    if (tier === null) return undefined;
    const pinned = task.source_json === null ? null : (JSON.parse(task.source_json) as TaskSource);
    const folderUid = pinned?.pinned.kind === 'folder' ? pinned.pinned.machine_uid : undefined;
    const folderMachine = folderUid === undefined
      ? undefined
      : machines.list().find((each) => each.uid === folderUid)?.id;
    const fixedMachine = task.machine_id ?? folderMachine ?? null;
    return task.login_id !== null ? tierWarning(task.login_id, tier) : candidateWarning(scope, tier, fixedMachine);
  }

  // The values a login argument takes for this project, read when the tools are listed or a
  // call is checked: the same pool the checks above use. An empty enum is not a valid schema,
  // and a project with no login is allowed. `extra` are values that are not a login's id and
  // mean something of their own.
  const knownLogin = (scope: Scope, schema: Schema, extra: string[] = []): Schema => {
    const ids = poolOf(scope).flatMap((id) => { const login = logins.get(id); return login && login.name.length > 0 ? [login.name] : []; });
    const values = [...ids, ...extra.filter((value) => value.length > 0)];
    return values.length > 0 ? { ...schema, enum: values } : schema;
  };
  const LOGIN_ID_DESC = '可选：仅当主人明确点名指定某个账号/模型时才填，否则务必留空交由项目/全局优先级自动派发';
  const loginId = (scope: Scope): Schema => knownLogin(scope, described(LOGIN_ID_DESC));
  // Null clears the pinned login (Gemini API rejects empty strings inside JSON Schema enums).
  const loginIdOrNone = (scope: Scope): Schema => ({
    ...knownLogin(scope, described(`${LOGIN_ID_DESC}；填 null 取消固定`)),
    nullable: true,
  });

  const MACHINE_ID_DESC = '可选：指定任务在某台机器上执行（见 list_machines），不填则自动分配；无需绑定本机目录或额外登录，托管账号或该机自有登录均可直接跑';
  const machineId = (scope: Scope): Schema => {
    const ids = allowedMachinesOf(scope).map((machine) => machine.id);
    return ids.length > 0 ? { ...described(MACHINE_ID_DESC), enum: ids } : described(MACHINE_ID_DESC);
  };
  const machineIdOrNone = (scope: Scope): Schema => ({
    ...machineId(scope),
    description: `${MACHINE_ID_DESC}；填 null 取消固定机器`,
    nullable: true,
  });

  const SOURCE_TEXT = '代码来源 id（见 get_project.sources）；不填默认取项目首个来源（若指定了 machine_id 且首个来源是另一台机器的本机目录，则自动改用目标机器默认空任务目录）；填 null 显式使用目标机器默认空任务目录，无需绑定代码文件夹';
  const sourceId = (scope: Scope): Schema => {
    const ids = ledger.projectSources(scope.projectId).map((source) => source.id);
    return ids.length === 0
      ? { ...described(`${SOURCE_TEXT}（当前项目无代码来源）`), nullable: true }
      : { ...described(SOURCE_TEXT), enum: ids, nullable: true };
  };

  const PIN_THREAD = { type: 'boolean' as const, description: '按长期职责复用的执行线程可置顶。传 false 取消负责人置顶。' };
  const TIER = {
    type: 'string' as const,
    enum: [...TIER_IDS],
    description: TIERS.map((tier) => `${tier.id}（${tier.label}）`).join(' / '),
  };

  // The four Wiki tools, spoken through the one implementation the Worker's MCP also uses
  // (service/library.ts, docs/design/knowledge-and-skills.md §4). The Router and a project's Lead
  // hold both grants. A round that must not write — a review — is given `read` alone where the
  // round is known, at the token the Worker's MCP speaks with (service/http.ts). The project
  // comes from the round itself, never from an argument, so no argument can widen the scope.
  const wikiTools = createLibrary(ledger);
  const wikiToolByName = new Map(wikiTools.map((tool) => [tool.name, tool]));
  const ROUTER_WIKI_GRANTS: readonly WikiTokenGrant[] = ['read', 'write'];
  const wikiCaller = (ctx: Ctx, here: Scope): Caller => ({
    ctx, projectId: here.projectId, source: 'router', proposedBy: 'router',
    // An external inbound turn reads only inside this project's own directories; every other turn
    // reads the mounted vault on demand when it names a page or a directory itself.
    readScope: here.origin === 'external' ? 'project' : 'vault',
  });
  const wikiRow = (name: WikiToolName): RouterTool => {
    const tool = wikiToolByName.get(name);
    if (tool === undefined) throw new Error(`Wiki 工具 ${name} 没有实现：service/library.ts`);
    return {
      name,
      description: tool.description,
      inputSchema: tool.inputSchema,
      async run(args, ctx, here) {
        const answer = await callLibrary(wikiTools, name, args, wikiCaller(ctx, here), ROUTER_WIKI_GRANTS);
        const text = answer.content.map((block) => block.text).join('\n');
        // A refusal is the service's own answer, said as one rather than as a result.
        if (answer.isError) throw new InputError(text);
        return text;
      },
    };
  };

  const tools: RouterTool[] = [
    {
      name: 'invite_machine',
      description:
        `为任务申请临时机器接入名额（需项目开启“允许派生机器”）。一次性材料在下一轮启动时通过环境变量 ${JOIN_MATERIALS_ENV} 传给执行者，主机地址在 ${HOST_URL_ENV}；任务结束后机器自动注销。`,
      inputSchema: object(
        {
          task_id: STRING,
          executors: { type: 'array', items: STRING, description: '可选：限定可执行器列表' },
          max_machines: { type: 'integer', description: '可选：最多登记台数，默认 1' },
          valid_for_minutes: { type: 'integer', description: '可选：名额有效期（分钟）' },
        },
        ['task_id'],
      ),
      run({ task_id, executors, max_machines, valid_for_minutes }, ctx, here) {
        const task = ownTask(here, task_id);
        const limits = inviteLimits?.();
        if (!limits) throw new InputError('这台主机没有开放派生机器');
        const project = ledger.getProject(here.projectId);
        const most = limits.maxMachines;
        const count = max_machines ?? 1;
        if (count < 1) throw new InputError('max_machines 至少是 1');
        if (count > most) throw new InputError(`一条名额最多登记 ${most} 台（设置“一条接入名额最多登记几台”），申请的是 ${count} 台`);
        const ttlMs = valid_for_minutes === undefined ? limits.ttlMs : valid_for_minutes * 60_000;
        if (ttlMs <= 0) throw new InputError('valid_for_minutes 要是正数');
        if (ttlMs > limits.maxTtlMs) throw new InputError(`名额最长 ${Math.floor(limits.maxTtlMs / 60_000)} 分钟有效`);
        // The quota cannot name what the project could never run on such a machine: an
        // executor none of its accounts has, or a project that allows no account at all — a
        // machine's own login runs on its machine, and a spawned machine is a new one.
        const allowedAccounts = poolOf(here).flatMap((id) => { const login = logins.get(id); return login && login.machine === undefined ? [login] : []; });
        const executorsHad = new Set(allowedAccounts.map(({ executor }) => executor));
        const unknown = ((executors ?? []) as string[]).filter((each) => !executorsHad.has(each));
        const usable = allowedAccounts.filter((account) => executors === undefined || (executors as string[]).includes(account.executor));
        // The ledger decides first whether the project allows it at all; these checks are
        // in the same transaction, so a refusal leaves nothing written.
        const invite = ledger.transaction(() => {
          const made = ledger.createInvite({ taskId: task.id, executors: executors ?? null, ttlMs, maxMachines: count }, ctx);
          if (unknown.length > 0) throw new InputError(`项目 ${project.name} 的账号里没有这些执行器：${unknown.join('、')}（有的是：${[...executorsHad].join('、') || '没有'}）`);
          if (usable.length === 0) throw new InputError(`项目 ${project.name} 允许的登录里没有能用派生机器的账号：机器自己的登录只在它那台机器上跑，派生的机器要用 tycho 保管登录的账号`);
          return made;
        });
        return [
          `接入名额已申请：${invite.id}，任务 ${task.id}，最多 ${count} 台，到 ${invite.expires_at} 为止开始的轮次能拿到材料`,
          `派生的机器只接项目 ${project.name} 的活，能用它的账号：${usable.map(({ name }) => name).join('、')}`,
          task.state === 'running' || task.state === 'stopping'
            ? `这个任务的这一轮已经在跑，拿不到材料：材料在下一轮启动时交给执行者（环境变量 ${JOIN_MATERIALS_ENV}）`
            : `材料在这个任务下一轮启动时交给执行者（环境变量 ${JOIN_MATERIALS_ENV}），不经过你`,
          `每份材料从发出起 ${Math.round(limits.materialTtlMs / 60_000)} 分钟内有效（设置“接入材料的有效期”）`,
        ].join('\n');
      },
    },
    {
      name: 'list_logins',
      description:
        '列出本项目可用的登录（托管账号 account 和机器自有登录 machine），含名称 id、执行器、支持档位与顺序、当前并发和额度状态。',
      inputSchema: object({}),
      run: (args, _ctx, here) => {
        const at = Date.now();
        const standings = projectStandings(here.projectId, at);
        const counts = new Map(standings.map(row => [row.id, row.active]));
        const orders = new Map(TIER_IDS.map(tier => [tier, ledger.loginOrder(tier, here.projectId)]));
        return json(
          standings.map(({ login, quota, active_runs_project }) => {
            const own = login.machine !== undefined;
            const status = own && login.machine !== undefined ? reported?.(login.machine, login.executor) ?? null : null;
            // The figures are the subscription's, not this login's last report alone: two logins
            // of one quota owner must not tell the Router different stories.
            const learned = loginStatus(ledger, login, at, counts, quota);
            // A light round may use standard content while keeping its own queue position.
            const takes = TIER_IDS.flatMap((tier) => {
              const held = resolveTier(tier, login);
              if (held === undefined) return [];
              const position = orders.get(tier)?.indexOf(login.id) ?? -1;
              return position < 0 ? [] : [{ tier, from: held.from, order: position + 1 }];
            });
            const substitutes = takes.filter(({ tier, from }) => tier !== from);
            return {
              id: login.name,
              kind: login.poolId !== undefined ? 'pool' : own ? 'machine' : 'account',
              executor: login.executor,
              ...(login.poolId !== undefined ? { pool_id: login.poolId } : {}),
              ...(own ? { machine: login.machine, signed_in: status === null ? null : status.installed && status.logged_in !== false } : {}),
              tiers: takes.map(({ tier }) => tier),
              ...(substitutes.length === 0 ? {} : { tier_from: Object.fromEntries(substitutes.map(({ tier, from }) => [tier, from] as const)) }),
              order: Object.fromEntries(takes.map(({ tier, order }) => [tier, order] as const)),
              active_runs: learned.active_runs, active_runs_global: learned.active_runs, active_runs_project,
              max_runs: learned.max_runs,
              ...(learned.usage.length === 0 ? {} : { usage: learned.usage }),
              status: loginStatusLine(learned, at),
            };
          }),
        );
      },
    },
    {
      name: 'create_task',
      description: '为独立目标创建任务并排队。选择机器或池、档位及技能。跨模型独立复核默认关闭，可设置审阅焦点，或用 review_of 显式复核就绪产物。',
      inputSchema: (here) => object(
        {
          title: STRING, goal: STRING, acceptance: STRING, scope: STRING, operation_key: described('可选：幂等操作编号'), parent_id: described('可选：本项目父任务 id'), login_id: loginId(here), machine_id: machineId(here),
          pool_id: described('可选：目标算力池 ID（从 list_pools 获取，按池调度而非绑死单台机器）'),
          target_labels: { type: 'array', items: STRING, description: '可选：要求池节点具备的能力标签列表（如 ["gpu", "linux"]）' },
          prefer_machine_id: described('可选：软亲和优先机器 ID（该节点在线且空闲时优先复用热缓存，否则无缝回退同池其他节点）'),
          source: sourceId(here), tier: TIER,
          preset: described('可选：设置里登记过的派发预设名。按它展开 tier 与 prefer_executor；同一次调用里显式传的 tier 或 prefer_executor 覆盖预设对应的字段。预设名没有登记过会直接报错并列出已配置的'),
          prefer_executor: { type: 'string', enum: [...EXECUTOR_IDS], nullable: true, description: `可选：软偏好优先使用的执行器（${EXECUTOR_IDS.join('、')}）。只在该档位当前胜出的槽位里先试它，同槽没有它可用的登录就静默退回常规挑选；传 null 表示不偏好` },
          pin_thread: PIN_THREAD,
          independent_review: { type: 'boolean' }, review_focus: STRING, owner_accept_required: { type: 'boolean' },
          file_ids: { type: 'array', items: STRING, description: `可选：附带本项目文件（含文本、图片、PDF、数据集，最多 ${TASK_PROJECT_FILES_LIMIT} 个、总计 ${Math.floor(TASK_PROJECT_FILES_BYTES_LIMIT / (1024 * 1024))} MiB）写入快照 project-files/ 目录` },
          on_ready: { type: 'string', enum: ['notify_owner'], description: '可选：notify_owner 表示任务就绪时直接通知主人' },
          review_of: described('可选：审阅任务绑定的被审任务 id（本项目已结束过轮次的任务）'),
        },
        ['title', 'goal'],
      ),
      priorResult(args, ctx, here) {
        const operation = taskOperation(args, ctx);
        return operation === undefined ? undefined : ledger.taskOperation(here.projectId, operation);
      },
      async run(args, ctx, here) {
        const operation = taskOperation(args, ctx);
        const { title, goal, acceptance, scope, parent_id, machine_id, pool_id, target_labels, prefer_machine_id, source, review_of, file_ids, on_ready } = args;
        // The preset, if one was named, is expanded before anything is checked: the tier it
        // carries is the one this Task is created with, and prefer_executor is its soft
        // preference (the same `task.prefer` storage the Router's old login list used).
        const { tier, preferExecutor } = creationDispatch(args);
        let { login_id } = args;
        if (login_id !== undefined) login_id = idOf(login_id);
        const intent = taskCreationIntent(args);
        if (review_of !== undefined && args.pin_thread === true) throw new InputError('独立复核绑定单次产物，不能置顶为常驻执行线程');
        if (login_id !== undefined) requireAllowed(here, login_id);
        if (parent_id !== undefined) ownTask(here, parent_id);
        // Whose the reviewed Task is, before anything of it is taken over.
        if (review_of !== undefined) {
          ownTask(here, review_of);
          const existingReview = ledger.activeReview(review_of);
          if (existingReview !== null) {
            return ledger.transaction(() => {
              if (operation) {
                const prior = ledger.taskOperation(here.projectId, operation);
                if (prior !== undefined) return prior;
              }
              const result = `任务 ${review_of} 当前产物已有进行中的审阅任务：${existingReview.id}（${existingReview.state}），没有重复创建`;
              if (operation) ledger.saveTaskOperation(ctx.toolCallId!, operation, result);
              return result;
            });
          }
        }
        let effectiveScope: string | undefined = scope;
        if (file_ids !== undefined && file_ids.length > 0) {
          const projectId = requireProjectScope(here);
          const uniqueIds = [...new Set(file_ids as string[])];
          const maxFiles = effectiveMaxProjectFiles();
          const maxBytes = effectiveMaxProjectFilesBytes();
          if (uniqueIds.length > maxFiles) {
            throw new InputError(`一次最多附带 ${maxFiles} 个项目文件给执行者`);
          }
          const dir = requireFilesDataDir();
          const resolvedFiles: { id: string; name: string }[] = [];
          let totalBytes = 0;
          for (const fileId of uniqueIds) {
            const file = ledger.getProjectFile(projectId, fileId);
            if (!file) throw new InputError(`项目里没有这个文件：${fileId}`);
            const bytes = readProjectFileBytes(dir, projectId, file.id);
            if (bytes === null) throw new InputError(`文件 ${file.name}（${file.id}）在磁盘上不存在`);
            totalBytes += bytes.length;
            if (totalBytes > maxBytes) {
              throw new InputError(`附带的项目文件总大小超过 ${Math.floor(maxBytes / (1024 * 1024))} MiB 上限，请精简后再传给执行者`);
            }
            resolvedFiles.push({ id: file.id, name: file.name });
          }
          effectiveScope = formatTaskProjectFilesScope(scope, resolvedFiles);
        }
        // What the review is bound to is what the host takes over now from the reviewed
        // round; the ledger makes the binding from it and from the round it holds.
        const registered = review_of === undefined ? undefined : await accept.register(review_of);
        return ledger.transaction(() => {
          if (operation) {
            const existing = ledger.taskOperation(here.projectId, operation);
            if (existing !== undefined) return existing;
          }
          if (review_of !== undefined) {
            const existingReview = ledger.activeReview(review_of);
            if (existingReview !== null) {
              const result = `任务 ${review_of} 当前产物已有进行中的审阅任务：${existingReview.id}（${existingReview.state}），没有重复创建`;
              if (operation) ledger.saveTaskOperation(ctx.toolCallId!, operation, result);
              return result;
            }
          }
          const leadScope = here.leadId ? ledger.findLead(here.leadId) : undefined;
          const resolvedMachineId = machine_id !== undefined ? machine_id : (pool_id !== undefined ? undefined : (leadScope?.default_machine_id ?? undefined));
          const resolvedPoolId = pool_id !== undefined ? pool_id : (machine_id !== undefined ? undefined : (leadScope?.default_pool_id ?? undefined));
          const resolvedSourceId = source !== undefined ? source : (leadScope?.default_source_id ?? undefined);
          const created = ledger.createTask(
            {
              projectId: here.projectId, title, goal, acceptance, scope: effectiveScope, loginId: login_id, tier, independentReview: intent.independent_review, reviewFocus: intent.review_focus, ownerAcceptRequired: intent.owner_accept_required,
              ...(here.leadId ? { leadId: here.leadId } : {}),
              ...(parent_id === undefined ? {} : { parentId: parent_id }),
              ...(resolvedMachineId === undefined ? {} : { machineId: resolvedMachineId }),
              ...(resolvedPoolId === undefined ? {} : { poolId: resolvedPoolId }),
              ...(Array.isArray(target_labels) ? { targetLabels: target_labels as string[] } : {}),
              ...(prefer_machine_id === undefined ? {} : { preferMachineId: prefer_machine_id }),
              ...(preferExecutor === undefined ? {} : { prefer: { executor: preferExecutor } }),
              ...(resolvedSourceId === undefined ? {} : { sourceId: resolvedSourceId }),
              ...(on_ready === 'notify_owner' ? { onReady: on_ready } : {}),
              ...(review_of === undefined ? {} : { reviewOf: { taskId: review_of, ...registered } }),
            },
            ctx,
          );
          const warning = created.review_of_json === null ? placeWarning(here, created) : undefined;
          if (args.pin_thread === true) ledger.setTaskThreadState(created.id, { pinned: true }, ctx);
          ledger.queueTask(created.id, ctx);
          const base = review_of === undefined ? `任务已创建并排队：${created.id}` : `审阅任务已创建并排队：${created.id}，审的是任务 ${review_of} 最近一轮的产物`;
          const result = warning === undefined ? base : `${base}\n注意：${warning}`;
          if (operation) ledger.saveTaskOperation(ctx.toolCallId!, operation, result);
          return result;
        });
      },
    },
    {
      name: 'update_task',
      description:
        '更新本项目任务的目标、范围、验收标准、目标机器、代码来源、登录、算力档位或软偏好的执行器；改内容字段递增修订，传 requeue=true 可将 ready 任务立即重新排队。任务有在跑轮次时不要改目标/范围/验收标准，请改用 continue_task。',
      inputSchema: (here) => object(
        {
          independent_review: { type: 'boolean' }, review_focus: STRING, owner_accept_required: { type: 'boolean' }, expected_revision: { type: 'integer' },
          task_id: STRING, goal: STRING, acceptance: STRING, scope: STRING, login_id: loginIdOrNone(here), machine_id: machineIdOrNone(here),
          pool_id: { type: 'string', nullable: true, description: '可选：目标算力池 ID（传 null 或空字符串清空）' },
          target_labels: { type: 'array', items: STRING, nullable: true, description: '可选：要求池节点具备的标签列表（传 null 或空数组清空）' },
          prefer_machine_id: { type: 'string', nullable: true, description: '可选：软亲和优先机器 ID（传 null 或空字符串清空）' },
          prefer_executor: { type: 'string', enum: [...EXECUTOR_IDS], nullable: true, description: `可选：软偏好优先使用的执行器（${EXECUTOR_IDS.join('、')}）；传 null 清空，只在该档位当前胜出的槽位里先试` },
          source: sourceId(here), tier: TIER, requeue: { type: 'boolean' },
          pin_thread: PIN_THREAD,
        },
        ['task_id'],
      ),
      run({ task_id, goal, acceptance, scope, login_id, machine_id, pool_id, target_labels, prefer_machine_id, prefer_executor, source, tier, requeue, independent_review, review_focus, owner_accept_required, expected_revision, pin_thread }, ctx, here) {
        const clearingLogin = login_id === null || login_id === '';
        if (login_id !== undefined && !clearingLogin) login_id = idOf(login_id);
        const clearingMachine = machine_id === null || machine_id === '';
        const clearingPool = pool_id === null || pool_id === '';
        const clearingPrefer = prefer_machine_id === null || prefer_machine_id === '';
        ownTask(here, task_id);
        if (
          (goal !== undefined || acceptance !== undefined || scope !== undefined)
          && ledger.listActiveRuns().some((active) => active.task_id === task_id)
        ) {
          throw new InputError(`任务 ${task_id} 当前有运行中的轮次，不能直接修改目标/范围/验收标准（否则会令在跑轮次因修订过期而作废）；请改用 continue_task 发送后续指令`);
        }
        if (login_id && !clearingLogin) requireAllowed(here, login_id);
        const patch = Object.fromEntries(
          Object.entries({
            goal, acceptance, scope,
            independentReview: independent_review, reviewFocus: review_focus, ownerAcceptRequired: owner_accept_required,
            loginId: clearingLogin ? null : login_id,
            machineId: clearingMachine ? null : machine_id,
            poolId: clearingPool ? null : pool_id,
            targetLabels: target_labels,
            preferMachineId: clearingPrefer ? null : prefer_machine_id,
            // The storage is the Task's one preference: `executor: null` clears only that
            // field, keeping the retired login list it may still carry.
            prefer: prefer_executor === undefined ? undefined : { executor: prefer_executor },
            sourceId: source, tier, requeue,
          }).filter(
            ([, value]) => value !== undefined,
          ),
        );
        const { updated, warning } = ledger.transaction(() => {
          let next = pin_thread !== undefined
            ? ledger.setTaskThreadState(task_id, { pinned: pin_thread, expectedRevision: expected_revision }, ctx)
            : undefined;
          if (Object.keys(patch).length > 0) next = ledger.updateTask(task_id, { ...patch, expectedRevision: expected_revision }, ctx);
          if (!next) throw new InputError('没有要改的字段');
          const warn = next.login_id !== null || clearingLogin || machine_id !== undefined || source !== undefined || tier !== undefined ? placeWarning(here, next) : undefined;
          return { updated: next, warning: warn };
        });
        const base = `任务已更新：${updated.id}，修订 ${updated.revision}，状态 ${updated.state}`;
        return warning === undefined ? base : `${base}\n注意：${warning}`;
      },
    },
    {
      name: 'interrupt_task',
      description: '中断本项目一个任务当前的 Run。结算后任务进入 held，会收到内部事件。',
      inputSchema: object({ task_id: STRING }, ['task_id']),
      async run({ task_id }, ctx, here) {
        ownTask(here, task_id);
        const run = ledger.listActiveRuns().find((active) => active.task_id === task_id);
        if (!run) throw new InputError(`任务 ${task_id} 没有未结束的 Run`);
        const verdict = await runner.interrupt(run, ctx);
        return verdict === 'ended'
          ? `Run ${run.id} 已停止并结算`
          : `Run ${run.id} 已记下停止要求，当前核实结果是 ${verdict}，结算后会收到内部事件`;
      },
    },
    {
      name: 'get_project',
      description: '读取当前项目配置：名称、代码来源及各来源运行中任务、允许的登录/机器、派生机器开关与已授予权限（grants）。',
      inputSchema: object({}),
      run: async (_args, _ctx, here) => {
        const { id, name, spawn_machines, login_mode } = ledger.getProject(here.projectId);
        const effectiveGrants = ledger.effectiveProjectGrants(here.projectId, here.leadId ?? null);
        const { machines: held, gone } = ledger.projectMachines(here.projectId);
        const names = held.map(({ name }) => name);
        const sources = ledger.projectSourceViews(here.projectId);
        const lead = here.leadId ? ledger.findLead(here.leadId) : undefined;
        const directWork = !here.leadId ? ledger.directWorkSummary(here.projectId, 14) : undefined;
        return json({
          id, name,
          ...(lead ? {
            domain_lead: {
              id: lead.id,
              name: lead.name,
              charter: lead.charter,
              state: lead.state,
              placement_mode: lead.placement_mode,
              grants_customized: lead.grants_override !== null,
              default_source_id: lead.default_source_id,
              default_machine_id: lead.default_machine_id,
            },
          } : {}),
          ...(directWork && directWork.direct_count >= 4 ? { direct_work_14d: directWork } : {}),
          sources: sources.sources,
          ...(sources.pending.length === 0 ? {} : { sources_pending_machine: `清单里有 ${sources.pending.length} 个来源还在等主人选机器：主人在项目页选好之前，这些来源上的活做不了` }),
          running_by_source: runningBySource(here.projectId),
          spawn_machines: spawn_machines === 1,
          grants: Object.fromEntries(GRANT_IDS.map((grant) => [GRANTS[grant].label, effectiveGrants.includes(grant)])),
          login_mode: login_mode === 'all' ? '全部登录' : '只用所选',
          logins: poolOf(here).map(nameOf),
          machines: names,
          ...(gone === 0 ? {} : { machines_deleted: `清单里还有 ${gone} 台已经删掉的机器，它们不匹配任何机器${names.length === 0 ? '：这个项目现在哪台机器都不能用，要主人在项目页重新选' : ''}` }),
          page: `#/projects/${id}`,
        });
      },
    },
    {
      name: 'list_machines',
      description:
        '列出本项目可用的机器，含在线状态、主机名、环境备注、节点本地技能摘要及临时机器状态。',
      inputSchema: object({}),
      run: (_args, _ctx, here) => {
        const allowed = allowedMachinesOf(here);
        const roundsMap = typeof ledger.roundsByMachine === 'function' ? ledger.roundsByMachine() : undefined;
        const unfinishedMap = typeof ledger.nodePools?.unfinishedTasksByMachine === 'function' ? ledger.nodePools.unfinishedTasksByMachine() : undefined;
        const lastActivityMap = typeof ledger.nodePools?.lastActivityByMachine === 'function' ? ledger.nodePools.lastActivityByMachine() : undefined;
        const retainedMap = typeof ledger.retainedMachinesByUid === 'function' ? ledger.retainedMachinesByUid() : undefined;
        return json(allowed.map((machine) => {
          const rounds = roundsMap ? (roundsMap.get(machine.id) ?? { active: 0, unread: 0 }) : ledger.roundsOn(machine.id);
          const ends = machine.ephemeral === true
            ? machineEnds(machine, machine.inviteId === undefined ? undefined : ledger.getInvite(machine.inviteId), rounds.unread, retainedMap?.get(machine.uid) ?? null)
            : undefined;
          const nodeLocalSkills = localSkills?.(machine.id);
          const unfinished = unfinishedMap ? (unfinishedMap.get(machine.id) ?? []) : (ledger.nodePools?.unfinishedTasksOnMachine(machine.id) ?? []);
          const lastActivity = lastActivityMap ? (lastActivityMap.get(machine.id) ?? null) : (ledger.nodePools?.lastActivityOnMachine(machine.id) ?? null);
          return {
            id: machine.id, host: machine.host,
            ...(machine.note ? { note: machine.note } : {}),
            ...(machine.poolId ? { pool_id: machine.poolId } : {}),
            ...(machine.labels && machine.labels.length > 0 ? { labels: machine.labels } : {}),
            ...(machine.externalId ? { external_id: machine.externalId } : {}),
            ...(machine.transport ? { transport: machine.transport } : {}),
            connected: nodes?.connected(machine.id) ?? null,
            active_runs: rounds.active,
            idle_since: rounds.active > 0 ? null : (lastActivity ?? machine.joinedAt ?? null),
            ...(unfinished.length > 0 ? { unfinished_tasks: unfinished } : {}),
            service_manager: serviceManager?.(machine.id) ?? null,
            ...(nodeRelease === undefined ? {} : { tycho: nodeReleaseText(nodeRelease.reported(machine.id), nodeRelease.host) }),
            ...(nodeLocalSkills != null ? { local_skills: nodeLocalSkills } : {}),
            capabilities: nodes?.reportedCapabilities?.(machine.id) ?? null,
            auto_update: nodes?.reportedAutoUpdate?.(machine.id) ?? null,
            source: machineSourceText(machine.source),
            ephemeral: machine.ephemeral === true,
            ...(ends === undefined ? {} : {
              scope: machineScopeText(machine.scope),
              ends: Object.fromEntries(machineEndLines(ends).map(({ label, text }) => [label, text])),
            }),
          };
        }));
      },
    },
    {
      name: 'list_pools',
      description: '列出本项目可用的算力池（Node Pools）及其成员节点的客观运行事实（在线数、空闲数、排队等待任务数、标签、external_id、空闲起始时间及未收口任务），供按规范知识自主决策扩容、复用或安全退役。',
      inputSchema: object({}),
      run: (_args, _ctx, here) => {
        const pools = (ledger.nodePools?.listPools() ?? []).filter((pool) => poolAllowedForProject(pool, here.projectId));
        const allMachines = machines.list();
        const roundsMap = typeof ledger.roundsByMachine === 'function' ? ledger.roundsByMachine() : undefined;
        const unfinishedMap = typeof ledger.nodePools?.unfinishedTasksByMachine === 'function' ? ledger.nodePools.unfinishedTasksByMachine() : undefined;
        const lastActivityMap = typeof ledger.nodePools?.lastActivityByMachine === 'function' ? ledger.nodePools.lastActivityByMachine() : undefined;
        return json(pools.map((pool) => {
          const members = allMachines.filter((m) => m.poolId === pool.id && m.leftAt === undefined);
          const details = members.map((m) => {
            const connected = nodes?.connected(m.id) ?? false;
            const rounds = roundsMap ? (roundsMap.get(m.id) ?? { active: 0, unread: 0 }) : ledger.roundsOn(m.id);
            const unfinished = unfinishedMap ? (unfinishedMap.get(m.id) ?? []) : ledger.nodePools.unfinishedTasksOnMachine(m.id);
            const lastActivity = lastActivityMap ? (lastActivityMap.get(m.id) ?? null) : ledger.nodePools.lastActivityOnMachine(m.id);
            return {
              id: m.id,
              host: m.host,
              tycho: nodeReleaseText(nodeRelease?.reported(m.id), nodeRelease?.host),
              pool_version: poolMemberVersion({ connected, left_at: m.leftAt, drain_at: m.drainAt,
                release: nodeRelease?.reported(m.id), auto_update: nodes?.reportedAutoUpdate?.(m.id),
                protocol_mismatch: nodes?.refusesProtocol?.(m.id) ?? false }, nodeRelease?.host),
              capabilities: nodes?.reportedCapabilities?.(m.id) ?? null,
              auto_update: nodes?.reportedAutoUpdate?.(m.id) ?? null,
              connected,
              ephemeral: m.ephemeral === true,
              transport: m.transport ?? 'direct',
              ...(m.bridgeHost ? { bridge_host: m.bridgeHost } : {}),
              labels: m.labels ?? [],
              external_id: m.externalId ?? null,
              active_runs: rounds.active,
              draining: m.drainAt !== undefined,
              idle_since: rounds.active > 0 ? null : (lastActivity ?? m.joinedAt ?? null),
              unfinished_tasks: unfinished,
            };
          });
          const online = details.filter((d) => d.connected && !d.draining);
          const busy = online.filter((d) => d.active_runs > 0);
          return {
            id: pool.id,
            name: pool.name,
            description: pool.description,
            max_nodes: pool.maxNodes,
            trust_local_executors: pool.trustLocalExecutors,
            ...poolVersionCounts(details.map(member => member.pool_version)),
            has_enrollment_token: pool.hasToken,
            queued_tasks: ledger.nodePools.queuedTasksForPool(pool.id),
            online_nodes: online.length,
            idle_nodes: online.length - busy.length,
            busy_nodes: busy.length,
            nodes: details,
          };
        }));
      },
    },
    {
      name: 'retire_pool_node',
      description: '显式退役一个算力池节点（或临时节点），停止接新活并通知其注销退出。内置安全闸门：若节点有执行中的轮次或未收口任务（waiting_person/paused/stopped 等），默认拦截并列出明细，防止误删未保存进度；仅在确认安全后传 force: true 强制退役。返回 external_id 供外部资源回收。',
      inputSchema: object(
        {
          machine_id: described('要退役的节点机器 ID（从 list_pools / list_machines 获取）'),
          reason: described('可选：退役原因（记入审计日志）'),
          force: { type: 'boolean', description: '可选：true 时忽略未收口任务拦截强制排空退役（谨慎使用）' },
          keep_external: { type: 'boolean', description: '设为 true，在节点实际注销时自动确认保留外部实例。' },
        },
        ['machine_id'],
      ),
      async run({ machine_id, reason, force, keep_external }, ctx, here) {
        requireRetirementScope(String(machine_id), here, keep_external === true);
        const { machine, externalId } = ledger.retirePoolNode(
          String(machine_id),
          { ...(typeof reason === 'string' ? { reason } : {}), force: force === true, keepExternal: keep_external === true },
          ctx,
        );
        let signaled = false;
        if (machine.leftAt === undefined && nodes?.connected(machine.id) && nodes.send && ledger.roundsOn(machine.id).active === 0) {
          try {
            await nodes.send(machine.id, { kind: 'retire' });
            signaled = true;
          } catch {
            // Dispatcher's retireEphemeral sweep retries if the node momentarily disconnected.
          }
        }
        return json({
          machine_id: machine.id,
          pool_id: machine.poolId ?? null,
          external_id: externalId,
          draining: true,
          retire_sent: signaled,
          ...(keep_external === true ? { retained_at: ledger.machineRetained(machine.uid)?.at ?? null } : {}),
          note: keep_external === true
            ? '节点注销时自动确认保留外部实例，retained_at 为确认时间。'
            : signaled
              ? '已下发退池指令，节点注销后会释放令牌；若需销毁外部算力实例，请依据 external_id 清理并调用 confirm_machine_destroyed。'
              : '已标记排空，节点空闲且在线时会自动收到退池指令并注销。',
        });
      },
    },
    {
      name: 'confirm_machine_destroyed',
      description: '确认一台临时/算力池节点对应的外部算力实例已完成销毁，关闭控制台“实例销毁未确认”提示。',
      inputSchema: object({ machine_id: described('已完成外部销毁的机器 ID') }, ['machine_id']),
      run({ machine_id }, ctx, here) {
        requireRetirementScope(String(machine_id), here);
        const updated = ledger.confirmMachineDestroyed(String(machine_id), ctx);
        return json({ machine_id: updated.id, destroyed_at: updated.destroyedAt ?? null, left_at: updated.leftAt ?? null });
      },
    },
    {
      name: 'confirm_machine_retained',
      description: '确认已注销的临时或算力池节点保留外部实例，关闭待确认销毁提示。',
      inputSchema: object({ machine_id: described('已注销且保留外部实例的机器 ID') }, ['machine_id']),
      run({ machine_id }, ctx, here) {
        requireRetirementScope(String(machine_id), here);
        const { machine, retained } = ledger.confirmMachineRetained(String(machine_id), ctx);
        return json({ machine_id: machine.id, retained_at: retained.at, left_at: machine.leftAt ?? null });
      },
    },
    {
      name: 'list_tasks',
      description: `分页列出本项目任务；不传 states 时仅返回未结束任务（不含 done / abandoned），传 after 翻下一页。`,
      inputSchema: object({
        states: { type: 'array', items: { ...STRING, enum: [...TASK_STATES] } },
        lead_id: described('可选（仅总负责人有效）：按分管负责人 ID 过滤；传 "root" 只看总负责人直管任务'),
        limit: { type: 'integer', description: `每页条数（1–${LIST_TASKS_MAX}，默认 ${LIST_TASKS_LIMIT}）` },
        after: described('上一页返回的 next 任务 id'),
      }),
      run({ states, lead_id, limit, after }, _ctx, here) {
        const size = typeof limit === 'number' ? limit : LIST_TASKS_LIMIT;
        if (size < 1) throw new InputError('limit 至少是 1');
        const pageSize = Math.min(size, LIST_TASKS_MAX);
        const cursor = typeof after === 'string' && after !== '' ? after : undefined;
        if (cursor !== undefined && !(ledger.hasTask(cursor) && ledger.getTask(cursor).project_id === here.projectId)) {
          throw new InputError(`没有这个任务：${cursor}（after 要填本项目上一页最后一条的 id）`);
        }
        const effectiveLeadFilter: string | null | undefined = here.leadId
          ? here.leadId
          : lead_id === 'root'
            ? null
            : typeof lead_id === 'string' && lead_id.trim() !== ''
              ? lead_id.trim()
              : undefined;
        const rows = ledger.listTasks({
          projectId: here.projectId,
          ...(effectiveLeadFilter === undefined ? {} : { leadId: effectiveLeadFilter }),
          states,
          openOnly: !states?.length,
          after: cursor,
          limit: pageSize + 1,
        });
        const page = rows.slice(0, pageSize);
        const recentResumable = !states?.length && cursor === undefined
          ? (ledger.listRecentResumableTasks?.(here.projectId, 5, undefined, effectiveLeadFilter) ?? [])
          : [];
        const shown = {
          tasks: page.map(task => taskLine(task)),
          ...(rows.length > page.length ? { next: page.at(-1)!.id } : {}),
          ...(recentResumable.length > 0 ? { recent_resumable: recentResumable } : {}),
        };
        const tasks = json(shown);
        return ledger.dispatchConditions().paused ? `派发已暂停\n${tasks}` : tasks;
      },
    },
    {
      name: 'get_task',
      description: '查询本项目单个任务的完整账本详情：各轮 Run 及 report_files、补充输入、提问审批、反馈、交付文件（deliverables）与最近结算。',
      inputSchema: object({ task_id: STRING }, ['task_id']),
      run({ task_id }, _ctx, here) {
        const task = ownTask(here, task_id);
        const runs = ledger.listRunsMeta(task_id);
        const { prefer_json: _preference, ...shownTask } = task;
        const deliverables = task.project_id
          ? ledger
              .listProjectFiles(task.project_id)
              .filter(workerDeliverableMatcher([task.id], runs.map(run => run.id)))
              .map((row) => {
                const f = toProjectFileSummary(row);
                return {
                  id: f.id,
                  name: f.name,
                  mime: f.mime,
                  size: f.size,
                  kind: f.kind,
                  previewable: f.previewable,
                  is_image: f.is_image,
                  ref: `tycho-file://${f.id}`,
                  ...(f.is_image ? { image_markdown: `![${f.name}](/api/projects/${task.project_id}/files/${f.id}/raw)` } : {}),
                };
              })
          : undefined;
        return json({
          task: { ...shownTask, login_id: nameOf(task.login_id), prefer: preferView(task), ...dispatchFields(task),
            tier: task.tier,
            ...sourceFields(task), ...reviewFields(ledger, task) },
          runs: runs.map((run) => ({ ...runView(run, (id) => logins.get(id)?.name), report_files: reportFilesOf(run, ledger.runReport(run.id)), placed_by: ledger.placementOf(run.id) ?? null, login_id: run.login_id === null ? run.login_name : nameOf(run.login_id) })),
          owner_requests: ledger.taskOwnerRequests(task_id).map(requestView),
          inputs: ledger.listInputs(task_id),
          feedback: ledger.listTaskFeedback(task_id),
          approvals: ledger.listApprovals(task_id).map(({ questions_json, answers_json, ...approval }) => ({
            ...approval,
            questions: parsed(questions_json),
            answers: parsed(answers_json),
          })),
          ...(deliverables !== undefined ? { deliverables } : {}),
          latest_settlement: latestSettlement(runs),
        });
      },
    },
    {
      name: 'get_run_report',
      description: '读取本项目已结束 Run 的交付报告或产物文本（ref 取自 get_task 的 report_files 或产物相对路径），支持 offset / limit 分片读取。',
      inputSchema: object({
        run_id: STRING,
        ref: STRING,
        offset: { type: 'integer', description: '可选：起始字节偏移（默认 0）' },
        limit: { type: 'integer', description: '可选：最多读取字节数' },
      }, ['run_id', 'ref']),
      async run({ run_id, ref, offset, limit }, _ctx, here) {
        const run = ownRun(here, run_id);
        if (!readReport) throw new InputError('报告读取服务不可用');
        const range = offset !== undefined || limit !== undefined
          ? { ...(offset === undefined ? {} : { offset }), ...(limit === undefined ? {} : { limit }) }
          : undefined;
        return json(await readReport(run, ref, range));
      },
    },
    {
      name: 'get_run_log',
      description: '查看本项目某个 Run 最近保留的进度诊断事件（非交付报告）。',
      inputSchema: object({ run_id: STRING, tail: { type: 'integer', description: '最多返回条数，默认 50' } }, ['run_id']),
      run({ run_id, tail }, _ctx, here) {
        ownRun(here, run_id);
        return json(runner.events(run_id).slice(-(tail ?? DEFAULT_LOG_TAIL)));
      },
    },
    {
      name: 'accept_task',
      description: '验收通过（ready → done）并取回非代码产物（需项目授予验收权限；如需跳过独立审阅门禁须由主人在控制台操作）。',
      inputSchema: object({
        task_id: STRING,
        basis: described('可选：验收依据'),
      }, ['task_id']),
      async run({ task_id, basis }, ctx, here) {
        ownTask(here, task_id);
        const { stored, problem } = await accept.accept(task_id, basis ?? '', ctx, {});
        const said = stored.length === 0 ? '没有取到产物' : `取回了 ${stored.join('、')}`;
        return `任务已验收：${task_id}。${said}${problem === null ? '' : `；${problem}`}`;
      },
    },
    {
      name: 'integrate_task',
      description: '为已验收任务创建 PR 合入子任务（需项目授予并入主线权限），按核对提交号由执行器调用 gh/glab 合并。',
      inputSchema: object({
        task_id: STRING,
        pr: described('可选：指定要合入的 PR/MR 网址；不填取本轮回执中的 PR'),
      }, ['task_id']),
      async run({ task_id, pr }, ctx, here) {
        ownTask(here, task_id);
        // Enforce strict project ∩ lead `merge` grant via Wave 2C `effectiveAgentGrants` before
        // fine-grained task grant check, so a child lead can never widen a project's grants.
        if (!ledger.policy.effectiveActionGrants(here.projectId, here.leadId ?? null, { allowSyntheticLead: true }).includes('merge')) {
          throw new InputError(notGrantedText('integrate'));
        }
        ledger.requireGrant(task_id, 'integrate', ctx);
        let warning: string | undefined;
        const { made, child, pr: targetPr, commit } = createLandingTask(ledger, task_id, ctx, {
          beforeQueue: (created) => { warning = placeWarning(here, created); },
          ...(pr === undefined ? {} : { pr }),
        });
        const base = made
          ? `合入任务已创建并排队：${child.id}，合 ${targetPr} 里审过的提交 ${commit}`
          : `这个提交的合入任务还没结束：${child.id}（${child.state}），没有再建`;
        return warning === undefined ? base : `${base}\n注意：${warning}`;
      },
    },
    {
      name: 'release_task',
      description: '将已验收任务产出的发布包（tycho-<版本>.tar.gz）上线升级（需项目授予上线权限）。',
      inputSchema: object({ task_id: STRING, name: described('可选：发布包文件名，仅一个时可不填') }, ['task_id']),
      run({ task_id, name }, ctx, here) {
        ownTask(here, task_id);
        if (!ledger.policy.effectiveActionGrants(here.projectId, here.leadId ?? null, { allowSyntheticLead: true }).includes('release')) {
          throw new InputError(notGrantedText('release'));
        }
        ledger.requireGrant(task_id, 'release', ctx);
        const product = ledger.currentProduct(task_id);
        const packages = (product.files ?? []).filter((file) => isPackageName(file.name) && (name === undefined || file.name === name));
        if (product.runId === null || packages.length === 0) throw new InputError(name === undefined ? '这个任务的当前产物里没有发布包' : '这个任务的当前产物里没有 ' + name);
        if (packages.length > 1) throw new InputError('有 ' + packages.length + ' 个发布包：用 name 说上哪一个（' + packages.map((file) => file.name).join('、') + '）');
        if (release === undefined) throw new InputError('这个服务不能上线');
        const [chosen] = packages;
        const { started, version } = release(product.runId, { name: chosen!.name, sha256: chosen!.sha256, bytes: chosen!.bytes }, ctx);
        return started ? `开始上线 ${version}：这一回合结束后服务会停下换版本` : `已经有一次上线在进行（${version}），没有再起一次`;
      },
    },
    {
      name: 'continue_task',
      description: '为同一个目标和授权追加材料或指令。ready、held、done 立即重排，running、queued 将增量送入下一轮。符合复用条件时沿用原作者会话。目标、范围或验收定义变化须用 update_task 更新修订，独立审阅打回用 rework_task。',
      inputSchema: object(
        {
          task_id: STRING,
          note: described('发给现有任务的增量材料、新决策或补充指令。定义变更用 update_task。'),
          title: described('可选：为同一任务更新标题'),
          file_ids: { type: 'array', items: STRING, description: `可选：追加附带本项目文件（含新上传的截图/文档，最多 ${TASK_PROJECT_FILES_LIMIT} 个、总计 ${Math.floor(TASK_PROJECT_FILES_BYTES_LIMIT / (1024 * 1024))} MiB）写入续接快照 project-files/ 目录` },
          expected_revision: { type: 'integer', description: '可选：乐观锁修订号' },
        },
        ['task_id', 'note'],
      ),
      run({ task_id, note, title, file_ids, expected_revision }, ctx, here) {
        const existing = ownTask(here, task_id);
        let nextScope: string | undefined;
        if (file_ids !== undefined && file_ids.length > 0) {
          const projectId = requireProjectScope(here);
          const uniqueIds = [...new Set(file_ids as string[])];
          const maxFiles = effectiveMaxProjectFiles();
          const maxBytes = effectiveMaxProjectFilesBytes();
          if (uniqueIds.length > maxFiles) {
            throw new InputError(`一次最多附带 ${maxFiles} 个项目文件给执行者`);
          }
          const dir = requireFilesDataDir();
          const resolvedFiles: { id: string; name: string }[] = [];
          let totalBytes = 0;
          for (const fileId of uniqueIds) {
            const file = ledger.getProjectFile(projectId, fileId);
            if (!file) throw new InputError(`项目里没有这个文件：${fileId}`);
            const bytes = readProjectFileBytes(dir, projectId, file.id);
            if (bytes === null) throw new InputError(`文件 ${file.name}（${file.id}）在磁盘上不存在`);
            totalBytes += bytes.length;
            if (totalBytes > maxBytes) {
              throw new InputError(`附带的项目文件总大小超过 ${Math.floor(maxBytes / (1024 * 1024))} MiB 上限，请精简后再传给执行者`);
            }
            resolvedFiles.push({ id: file.id, name: file.name });
          }
          nextScope = formatTaskProjectFilesScope(existing.scope ?? undefined, resolvedFiles);
        }
        const res = ledger.continueTask(task_id, note, expected_revision, ctx, {
          ...(typeof title === 'string' && title.trim() !== '' ? { title: title.trim() } : {}),
          ...(nextScope !== undefined ? { scope: nextScope } : {}),
        });
        return res.active
          ? `后续指令已排队：${task_id}，当前轮次结束后自动续跑（异步推进，无需本轮等待）`
          : `任务已续接重排：${task_id}，后续指令将在下一轮送达（异步执行，完成时自动事件唤醒，无需本轮等待）`;
      },
    },
    {
      name: 'rework_task',
      description: '把 ready、held 或 done 的原任务退回给原作者。审阅打回时同时传入 review_run_id 和 product_run_id，账本核对结论及其所绑定的产物。人工返工可以省略两个编号。',
      inputSchema: object(
        {
          task_id: STRING,
          note: described('写给原任务作者的返工说明，列明证据与返工范围'),
          review_run_id: described('审阅打回时必填：给出 reject 的审阅轮次 ID，与 product_run_id 成对提交'),
          product_run_id: described('审阅打回时必填：被该审阅结论绑定的原任务产物轮次 ID'),
          expected_revision: { type: 'integer', description: '可选：乐观锁修订号' },
        },
        ['task_id', 'note'],
      ),
      run({ task_id, note, expected_revision, review_run_id, product_run_id }, ctx, here) {
        ownTask(here, task_id);
        let cause: { reviewRunId: string; productRunId: string } | undefined;
        if (review_run_id !== undefined || product_run_id !== undefined) {
          if (typeof review_run_id !== 'string' || !review_run_id.trim() || typeof product_run_id !== 'string' || !product_run_id.trim()) {
            throw new InputError('需同时提供非空的 review_run_id 和 product_run_id');
          }
          cause = { reviewRunId: review_run_id, productRunId: product_run_id };
        }
        ledger.reworkTask(task_id, note, expected_revision, ctx, cause);
        return `任务已退回接着做：${task_id}，说明会在下一轮送到机器上`;
      },
    },
    {
      name: 'resume_task',
      description: '将 held 状态（或无待答问题的 waiting_person）任务重新排队。',
      inputSchema: object({ task_id: STRING }, ['task_id']),
      run({ task_id }, ctx, here) {
        ownTask(here, task_id);
        ledger.resumeTask(task_id, ctx);
        return `任务已重新排队：${task_id}`;
      },
    },
    {
      name: 'hold_task',
      description: '暂停排队中或等待中的任务（移至 held），后续可用 resume_task 恢复。',
      inputSchema: object({ task_id: STRING, reason: described('暂停原因') }, ['task_id', 'reason']),
      run({ task_id, reason }, ctx, here) {
        ownTask(here, task_id);
        ledger.holdTask(task_id, reason, ctx);
        return `任务已暂停：${task_id}`;
      },
    },
    {
      name: 'abandon_task',
      description: '放弃任务（运行中的需先 interrupt_task；失联任务可直接放弃）。',
      inputSchema: object({ task_id: STRING, reason: described('可选：放弃原因') }, ['task_id']),
      async run({ task_id, reason }, ctx, here) {
        ownTask(here, task_id);
        await runner.abandon(task_id, reason ?? '', ctx);
        return `任务已放弃：${task_id}`;
      },
    },
    {
      name: 'list_decisions',
      description: '只读查验本项目已记录的项目级决策原件（含主人拍板人、拍板时间、原始提问与答复）。分管负责人可只读查验全项目共享的项目级决策及本分管自己的决策，用于核验主人正式授权依据。',
      inputSchema: object({
        decision_id: described('可选：精确查单条决策 ID'),
        state: { type: 'string', enum: ['open', 'answered'], description: '可选：按状态筛选（open 待拍板 / answered 已拍板）' },
        limit: { type: 'integer', description: '最多返回条数（1–50，默认 10）' },
      }),
      run({ decision_id, state, limit }, _ctx, here) {
        const formatCard = (card: ReturnType<Ledger['listProjectDecisions']>[number]) => {
          const questions = (() => { try { return JSON.parse(card.questions_json) as unknown; } catch { return []; } })();
          const answers = (() => { try { return card.answers_json ? JSON.parse(card.answers_json) as unknown : null; } catch { return null; } })();
          return {
            id: card.id,
            title: card.task_title,
            scope: card.lead_id ? `lead:${card.lead_name ?? card.lead_id}` : 'project',
            lead_id: card.lead_id,
            state: card.state,
            mode: card.mode,
            answered_by: card.answered_by,
            answered_via: card.answered_via,
            decided_at: card.decided_at,
            created_at: card.created_at,
            next_step: card.next_step,
            questions,
            answers,
          };
        };
        if (typeof decision_id === 'string' && decision_id.trim() !== '') {
          const card = ledger.getApprovalCard(decision_id.trim());
          if (!card || card.project_id !== here.projectId || card.task_id !== null) {
            throw new InputError(`找不到本项目的项目级决策：${decision_id}`);
          }
          if (here.leadId && card.lead_id !== null && card.lead_id !== here.leadId) {
            throw new InputError(`该决策属于其他分管私域，当前分管无权查看：${decision_id}`);
          }
          return json({ decisions: [formatCard(card)] });
        }
        const rows = ledger.listProjectDecisions(here.projectId, {
          ...(here.leadId ? { leadId: here.leadId } : {}),
          ...(state === 'open' || state === 'answered' ? { state } : {}),
          limit: typeof limit === 'number' && Number.isInteger(limit) ? limit : 10,
        });
        return json({ decisions: rows.map(formatCard) });
      },
    },
    {
      name: 'ask_user',
      description: '异步发起结构化决策卡（进入总览待办、项目页顶栏与决策看板）。调用后不会阻塞当前负责人会话：仅暂缓依赖该结论的分支，你可继续并行派发或推进其他无关事项，主人拍板或超时自动推进后系统会自动唤醒你。传 task_id 为任务级提问（任务转入 waiting_person）；省略 task_id 为项目级决策。按可逆性选 mode：advisory（低风险已自行敲定并报备，不阻塞也不发告警）、default_timeout（中风险，超时未答自动按推荐项推进，默认 30 分钟，可逆且不致过夜空转）、blocking（高风险不可逆，如生产上线/删库/对外发布，严格等主人拍板）。',
      inputSchema: object({
        task_id: described('可选：关联任务 ID；省略则发起项目级决策'),
        title: described('可选：决策短标题（项目级决策推荐填写）'),
        questions: { type: 'array', items: QUESTION },
        mode: { type: 'string', enum: ['blocking', 'default_timeout', 'advisory'], description: '决策推进模式：advisory 报备 / default_timeout 超时按默认推进 / blocking 严格阻塞' },
        default_answers: { type: 'array', items: STRING, description: '可选：各题默认答案；省略时自动取每题 options[recommend]' },
        auto_proceed_after_minutes: { type: 'integer', description: 'default_timeout 超时分钟数（5-720，默认 30）' },
        next_step: described('可选：拍板或超时推进后计划立即执行的下一步待办锚点（唤醒时自动回显）'),
      }, ['questions']),
      run({ task_id, title, questions, mode, default_answers, auto_proceed_after_minutes, next_step }, ctx, here) {
        if (task_id !== undefined && task_id !== '') {
          ownTask(here, task_id);
          const id = ledger.openApproval(task_id, questions, ctx, {
            mode,
            defaultAnswers: default_answers,
            autoProceedAfterMinutes: auto_proceed_after_minutes,
            nextStep: next_step,
          });
          return `任务问题已异步发出：${id}（仅该任务等待答复，负责人可继续并行处理其他无关事项）`;
        }
        const made = ledger.openProjectDecision(here.projectId, {
          title,
          questions,
          mode,
          defaultAnswers: default_answers,
          autoProceedAfterMinutes: auto_proceed_after_minutes,
          nextStep: next_step,
          ...(here.leadId ? { leadId: here.leadId } : {}),
        }, ctx);
        if (made.mode === 'advisory') return `已自主敲定并记录到决策看板（报备）：${made.id}`;
        if (made.mode === 'default_timeout') return `决策卡已异步挂出：${made.id}（不阻塞当前会话，请继续推进其他无关事项；若未答复，将于 ${made.auto_proceed_at} 按推荐项自动推进并唤醒你）`;
        return `决策卡已异步挂出（等待主人拍板）：${made.id}（不阻塞当前会话，仅暂缓依赖此结论的分支，可继续并行处理其他无关事项）`;
      },
    },
    {
      name: 'conclude_thread',
      description: '归档本作用域内已完成（done）的线程，移出近期可续接列表，保留历史记录。置顶线程须先取消置顶；主人设置的置顶由主人取消。',
      inputSchema: object({
        task_id: described('已完成（done）的任务 ID'),
        reason: described('可选：结案说明'),
      }, ['task_id']),
      run({ task_id, reason }, ctx, here) {
        ownTask(here, task_id);
        ledger.concludeThread(task_id, reason, ctx);
        return `线程已结案归档：${task_id}`;
      },
    },
    {
      name: 'answer_approval',
      description: '由项目负责人代为拍板并回答本项目某个 Worker 任务的待答问题（写入决策看板归属为「AI 自主敲定」，主人后续可随时改选）。不可用于审阅打回升级或项目级决策。',
      inputSchema: object({
        approval_id: described('待答问题 ID'),
        answers: { type: 'array', items: STRING, description: '按题序排列的答复列表' },
      }, ['approval_id', 'answers']),
      run({ approval_id, answers }, ctx, here) {
        const card = ledger.getApprovalCard(approval_id);
        if (!card || card.project_id !== here.projectId) throw new InputError(`找不到本项目的待答问题：${approval_id}`);
        if (here.leadId && card.task_id !== null) ownTask(here, card.task_id);
        const result = ledger.answerApproval(approval_id, answers, 'router', 'router', ctx.messageId);
        if (result.status === 'closed') return `问题 ${approval_id} 已关闭，无需答复`;
        return `已代为敲定并推进任务：${approval_id}（已记入决策看板，主人可随时改选）`;
      },
    },
    {
      name: 'schedule_wake',
      description: '预约到时重新排队，替换当前预约。',
      inputSchema: object({ task_id: STRING, at: described('ISO 8601，必须带时区'), reason: described('可选：预约唤醒原因说明') }, ['task_id', 'at']),
      run({ task_id, at, reason }, ctx, here) {
        ownTask(here, task_id);
        ledger.scheduleWake(task_id, at, ctx, typeof reason === 'string' ? reason : undefined);
        return `已预约：${task_id} 于 ${at}`;
      },
    },
    // Triggers (docs/design/triggers.md §7): this project's scheduled and internal-event ones.
    // Deleting one is the owner's, in the console. Inbound sources are tycho-wide and the owner's
    // alone: no tool here reaches them, and no key or secret is in any answer.
    {
      name: 'list_triggers',
      description: '列出本项目的定时/事件触发器、预约唤醒中的任务、下次触发时间与最近触发记录。',
      inputSchema: object({}),
      run: (_args, _ctx, here) => json({
        triggers: ledger.listTriggers(here.projectId).map(({ id, name, enabled, source, event, schedule_text, instruction, missed, expires_at, push_final, revision, next_at, next_local, next_error, zone, ended, rejected, problem }) =>
          ({ id, name, enabled, source, schedule: schedule_text, event, instruction, missed, expires_at, push_final, revision, next_at, next_local, next_error, zone, ended, rejected, problem })),
        scheduled_tasks: ledger.listTasks({ projectId: here.projectId, states: ['waiting_timer'] }).map(({ id, title, lead_id, wake_at, reason }) =>
          ({ id, title, lead_id: lead_id ?? null, wake_at, reason })),
        recent: ledger.listTriggerFires({ projectId: here.projectId, ruleOnly: true, limit: RECENT_FIRES }).map(({ trigger_id, trigger_name, event_id, scheduled_at, outcome, merged_count, merged_capped, message_id, message_state, created_at }) =>
          ({ trigger_id, trigger_name, event_id, scheduled_at, accepted_at: created_at, outcome, moments: merged_count, moments_at_least: merged_capped, message_id, message_state })),
      }),
    },
    {
      name: 'create_trigger',
      description: `创建本项目触发器：按定时（source="schedule"，支持 once/every/cron）或内部事件（source="event"，kind 可选 ${INTERNAL_EVENT_KINDS.map((kind) => `${kind}（${INTERNAL_EVENT_LABELS[kind]}）`).join('、')}）向负责人投递固定指令；push_final=true 时将回合最终回复推给主人。`,
      inputSchema: object({
        name: STRING,
        instruction: described('触发时投递的固定指令，可用 {{task_id}} 等事件占位符'),
        independent_review: { type: 'boolean' }, review_focus: STRING, owner_accept_required: { type: 'boolean' },
        source: { type: 'string', enum: [...TRIGGER_SOURCES], description: 'schedule（默认）或 event' },
        schedule: SCHEDULE,
        event: EVENT,
        missed: MISSED,
        expires_at: EXPIRES,
        push_final: PUSH_FINAL,
        lead_id: described('可选：将触发消息确定性直投指定分管负责人 ID'),
      }, ['name', 'instruction']),
      run({ name, instruction, source, schedule, event, missed, expires_at, push_final, lead_id, independent_review, review_focus, owner_accept_required }, ctx, here) {
        const targetLeadId = here.leadId ?? (typeof lead_id === 'string' && lead_id.trim() !== '' ? lead_id.trim() : null);
        const made = ledger.createTrigger(here.projectId, {
          name, instruction, source, ...(schedule === undefined ? {} : { schedule: scheduleOf(schedule) }), event, missed, expires_at, push_final, independent_review, review_focus, owner_accept_required,
          ...(targetLeadId ? { lead_id: targetLeadId } : {}),
        }, ctx);
        return made.source === 'event'
          ? `触发器已建：${made.id}，${made.schedule_text}`
          : `触发器已建：${made.id}，${made.schedule_text}，下一次 ${made.next_local ?? '无'}（${made.zone}）`;
      },
    },
    {
      name: 'update_trigger',
      description: '更新本项目触发器的名称、指令、定时/事件规则或截止时间（expires_at 传空串清除）。',
      inputSchema: object({ trigger_id: STRING, name: STRING, instruction: STRING, independent_review: { type: 'boolean' }, review_focus: STRING, owner_accept_required: { type: 'boolean' }, schedule: SCHEDULE, event: EVENT, missed: MISSED, expires_at: EXPIRES, push_final: PUSH_FINAL }, ['trigger_id']),
      run({ trigger_id, schedule, ...rest }, ctx, here) {
        ownTrigger(here, trigger_id);
        const changed = ledger.updateTrigger(trigger_id, { ...rest, ...(schedule === undefined ? {} : { schedule: scheduleOf(schedule) }) }, ctx);
        return changed.source !== 'schedule'
          ? `触发器已改：${changed.id}，修订 ${changed.revision}，${changed.schedule_text}`
          : `触发器已改：${changed.id}，修订 ${changed.revision}，下一次 ${changed.next_local ?? '无'}（${changed.zone}）`;
      },
    },
    {
      name: 'set_trigger_enabled',
      description: '停用或重新启用本项目的一个触发器。',
      inputSchema: object({ trigger_id: STRING, enabled: { type: 'boolean', description: 'false 停用，true 启用' } }, ['trigger_id', 'enabled']),
      run({ trigger_id, enabled }, ctx, here) {
        ownTrigger(here, trigger_id);
        const changed = ledger.setTriggerEnabled(trigger_id, enabled, ctx);
        if (!changed.enabled) return `触发器已停用：${changed.id}`;
        return changed.source !== 'schedule' ? `触发器已启用：${changed.id}，${changed.schedule_text}` : `触发器已启用：${changed.id}，下一次 ${changed.next_local ?? '无'}（${changed.zone}）`;
      },
    },
    {
      name: 'list_open_requests',
      description: `分页列出本项目尚未关联任务/操作的主人消息（每页最多 ${OPEN_REQUESTS_PAGE} 条，传 after 翻下一页）。`,
      inputSchema: object({ after: described('上一页最后一条的消息编号') }),
      run({ after }, _ctx, here) {
        const limit = effectiveOpenRequestsPage();
        const page = ledger.openRequests(here.projectId, { ...(after === undefined ? {} : { after }), limit, ...(here.leadId ? { leadId: here.leadId } : {}) });
        return json({ requests: page.map(requestView), next_after: page.length === limit ? page.at(-1)!.id : null });
      },
    },

    {
      name: 'list_unverified_requests',
      description: `分页列出本项目上次回合异常中断、待核实的主人消息及已提交操作（每页最多 ${OPEN_REQUESTS_PAGE} 条）。`,
      inputSchema: object({ after: described('上一页最后一条的消息编号') }),
      run({ after }, _ctx, here) {
        const limit = effectiveOpenRequestsPage();
        const page = ledger.unverifiedRequests(here.projectId, { ...(after === undefined ? {} : { after }), limit, ...(here.leadId ? { leadId: here.leadId } : {}) });
        return json({
          requests: page.map((row) => ({ ...requestView(row), committed: ledger.listChanges({ messageId: row.id }).filter(({ action }) => !action.startsWith('message.')).map(({ action, task_id, at }) => ({ action, task_id, at })) })),
          next_after: page.length === limit ? page.at(-1)!.id : null,
        });
      },
    },

    {
      name: 'reply_to_inbound_source',
      description: '仅当本轮入站消息明确说主人已允许回读时，提交一条适合来源读者的结果。只写本次请求可公开的结果状态，正文最多 2000 字节，不发送给其他来源，也不代替给主人的答复。',
      inputSchema: object({ text: described('可给本次请求来源看的纯文本结果') }, ['text']),
      run({ text }, ctx, here) {
        const reply = redactWorkerDiagnosticText(text.trim(), (body) => body);
        if (reply === '' || Buffer.byteLength(reply) > 2000) throw new InputError('回读答复需为 1 至 2000 字节');
        if (!ctx.messageId) throw new InputError('当前没有入站消息');
        ledger.publishInboundReply(here.projectId, ctx.messageId, reply, ctx);
        return '已登记。入站来源可凭原回执读取。';
      },
    },
    {
      name: 'search_history_evidence',
      description: '查本项目已结束轮次的当时报告、提交和知识版本。可按关键词、时间和提交前缀筛选；给出实际记录，未留下的字段标明未知。next_cursor 非空时，沿用搜索条件并把它填入 after 继续查。',
      inputSchema: historyEvidenceInputSchema,
      run: (args, _ctx, here) => json(ledger.searchHistoryEvidence(here.projectId, args)),
    },
    // The four Wiki tools (shared/wiki.ts), in the order the MCP offers them: the same
    // descriptions and schemas, the one implementation in service/library.ts, this round's
    // project and this round's grants.
    ...WIKI_TOOL_NAMES.map((name) => wikiRow(name)),
    {
      name: 'list_project_files',
      description: '列出本项目里的全部文件与可视化产物（图片、文档、HTML/SVG 交互产物），返回 id、文件名、MIME、大小、摘要与是否支持预览。',
      inputSchema: object({}),
      run(_args, _ctx, here) {
        const projectId = requireProjectScope(here);
        const rows = ledger.listProjectFiles(projectId);
        return json({ files: rows.map(toProjectFileSummary) });
      },
    },
    {
      name: 'read_project_file',
      description: '读取本项目里的一个文本类文件内容（文档、代码、JSON、CSV、Markdown、HTML、SVG 等）。二进制或位图图片不支持文本读取；用户发来的图片在消息回合里已直接作为视觉上下文提供。',
      inputSchema: object({
        file_id: described('文件编号（从 list_project_files 或消息附件说明获取）'),
        max_chars: { type: 'integer', description: `最多返回字符数，默认 ${DEFAULT_READ_FILE_CHARS}，上限 ${MAX_READ_FILE_CHARS}` },
      }, ['file_id']),
      run({ file_id, max_chars }, _ctx, here) {
        const projectId = requireProjectScope(here);
        if (max_chars !== undefined && (!Number.isSafeInteger(max_chars) || max_chars < 1)) {
          throw new InputError('max_chars 必须是正整数');
        }
        const limit = Math.min(max_chars ?? DEFAULT_READ_FILE_CHARS, MAX_READ_FILE_CHARS);
        const file = ledger.getProjectFile(projectId, file_id);
        if (!file) throw new InputError('项目里没有这个文件');
        const summary = toProjectFileSummary(file);
        if (!isTextFileMime(file.mime)) {
          return json({
            file: summary,
            readable_as_text: false,
            note: '二进制或图片文件不支持文本读取；图片会在用户发送消息时直接作为视觉上下文提供。',
          });
        }
        const dir = requireFilesDataDir();
        const bytes = readProjectFileBytes(dir, projectId, file.id);
        if (bytes === null) throw new InputError('文件在磁盘上不存在或已被清理');
        const text = bytes.toString('utf8');
        const truncated = text.length > limit;
        const content = truncated ? text.slice(0, limit) : text;
        return json({ file: summary, content, truncated });
      },
    },
    {
      name: 'write_project_file',
      description: '写入或更新本项目文本/可视化文件（HTML、SVG、Markdown、CSV/JSON 等，上限 2 MiB）。返回的 tycho-file://<id> 可写成 [标题](tycho-file://<id>) 在对话中直接渲染交互预览卡片。',
      inputSchema: object({
        name: described('文件名（例如 dashboard.html、diagram.svg、notes.md）'),
        content: described('UTF-8 文本内容（上限 2 MiB）。HTML/SVG 运行在离线沙箱（connect-src \'none\'），须内联 CSS/JS 且不引用外部 CDN；可直接使用控制台注入的主题 CSS 变量 --canvas、--background、--raised、--muted、--border、--foreground、--muted-foreground、--primary 及图表色 --series-1 至 --series-5（自动随浅/深色切换）'),
        mime: described('可选 MIME 类型；不填按扩展名推断'),
        kind: { type: 'string', enum: [...PROJECT_FILE_KINDS], description: '可选：artifact（预览产物）、doc（文档）、upload' },
        summary: described('可选一句话摘要'),
      }, ['name', 'content']),
      run({ name, content, mime, kind, summary }, _ctx, here) {
        const projectId = requireProjectScope(here);
        const dir = requireFilesDataDir();
        const normalizedName = normalizeProjectFileName(name);
        const normalizedMime = normalizeProjectFileMime(mime, normalizedName);
        if (!isTextFileMime(normalizedMime)) {
          throw new InputError('write_project_file 仅支持写入文本、HTML、SVG 或文档类文件');
        }
        if (kind !== undefined && !isProjectFileKind(kind)) {
          throw new InputError(`不支持的文件类型：${String(kind)}`);
        }
        const resolvedKind: ProjectFileKind = kind ?? (isPreviewableArtifactMime(normalizedMime) ? 'artifact' : 'doc');
        const bytes = Buffer.from(content, 'utf8');
        if (bytes.length > MAX_ROUTER_WRITE_BYTES) {
          throw new InputError('写入内容超过 2 MiB 上限，请精简后再写');
        }
        const normalizedSummary = typeof summary === 'string'
          ? (summary.trim() === '' ? null : summary.trim().slice(0, 500))
          : undefined;

        const existing = ledger.findProjectFileByName(projectId, normalizedName);
        let row;
        if (existing && existing.origin === 'router') {
          const previousBytes = readProjectFileBytes(dir, projectId, existing.id);
          const written = writeProjectFileBytes(dir, projectId, existing.id, bytes);
          try {
            row = ledger.updateProjectFile(projectId, existing.id, {
              name: normalizedName,
              mime: normalizedMime,
              size: written.size,
              sha256: written.sha256,
              kind: resolvedKind,
              ...(normalizedSummary === undefined ? {} : { summary: normalizedSummary }),
            });
          } catch (err) {
            try {
              if (previousBytes !== null) writeProjectFileBytes(dir, projectId, existing.id, previousBytes);
            } catch {
              // Best-effort restore on ledger update failure.
            }
            throw err;
          }
        } else {
          const fileId = ulid();
          const written = writeProjectFileBytes(dir, projectId, fileId, bytes);
          try {
            row = ledger.createProjectFile({
              id: fileId,
              projectId,
              name: normalizedName,
              mime: normalizedMime,
              size: written.size,
              sha256: written.sha256,
              kind: resolvedKind,
              origin: 'router',
              summary: normalizedSummary ?? null,
            });
          } catch (err) {
            try {
              removeProjectFileBytes(dir, projectId, fileId);
            } catch {
              // Ignore cleanup error while propagating ledger error.
            }
            throw err;
          }
        }

        const fileSummary = toProjectFileSummary(row);
        return json({
          file: fileSummary,
          ref: `tycho-file://${row.id}`,
          previewable: fileSummary.previewable,
          tip: fileSummary.previewable
            ? `回复主人时可用 [标题](tycho-file://${row.id}) 直接在对话中渲染交互预览卡片`
            : '文件已保存到项目文件区，可在“项目文件”抽屉查看或下载。',
        });
      },
    },
    {
      name: 'github_list_prs',
      description: '列出本项目已绑定 GitHub 仓库的 Pull Request 列表（只读）。不填 repo 时自动使用本项目的第一个 GitHub 仓库来源。需先在控制台“设置 › GitHub”连接 GitHub。',
      inputSchema: object({
        repo: described('可选：本项目已绑定的 GitHub 仓库（owner/repo 或 GitHub 仓库 URL）；不填时自动从本项目的代码来源推断'),
        state: { type: 'string', enum: ['open', 'closed', 'all'], description: 'PR 状态：open（默认）、closed 或 all' },
        limit: { type: 'integer', description: '最多返回条数，默认 20，上限 100' },
      }),
      async run({ repo, state, limit }, _ctx, here) {
        if (!github) throw new InputError('尚未连接 GitHub，请先在控制台“设置 › GitHub”中完成连接');
        if (limit !== undefined && (!Number.isInteger(limit) || limit < 1)) {
          throw new InputError('limit 必须是正整数');
        }
        const targetRepo = resolveGitHubRepo(here, repo);
        const pulls = await github.listPullRequests(targetRepo, (state as 'open' | 'closed' | 'all' | undefined) ?? 'open', limit ?? 20);
        return json({ repo: targetRepo, pulls });
      },
    },
    {
      name: 'github_get_pr',
      description: '查看本项目已绑定 GitHub 仓库指定编号的 Pull Request 详情与 CI 检查结果（只读）。不填 repo 时自动使用本项目的第一个 GitHub 仓库来源。需先在控制台“设置 › GitHub”连接 GitHub。',
      inputSchema: object({
        repo: described('可选：本项目已绑定的 GitHub 仓库（owner/repo 或 GitHub 仓库 URL）；不填时自动从本项目的代码来源推断'),
        number: { type: 'integer', description: 'PR 编号（正整数）' },
      }, ['number']),
      async run({ repo, number }, _ctx, here) {
        if (!github) throw new InputError('尚未连接 GitHub，请先在控制台“设置 › GitHub”中完成连接');
        const targetRepo = resolveGitHubRepo(here, repo);
        const detail = await github.getPullRequest(targetRepo, number);
        return json(detail);
      },
    },
    {
      name: 'read_group_context',
      description: '按需读取绑定到本项目的群聊近期消息历史与引用链（严格隔离到本项目已绑定的群聊）。返回按时间正序排列的群聊记录、每条关联的 linked_task_ids，以及向上翻页游标 next_before_id。',
      inputSchema: object({
        chat_id: described('可选：群聊 ID；本项目仅绑定一个群时可不填'),
        channel: { type: 'string', enum: [...IM_CHANNELS], description: '可选：消息通道（wecom 或 weixin）' },
        before_id: described('可选：向上翻页游标，填上次返回的 next_before_id'),
        reply_to_external_id: described('可选：按被引用消息的 external_id 回溯该消息及之前上下文'),
        limit: { type: 'integer', description: '返回条数（1 到 50 之间，默认 20）' },
      }),
      run({ chat_id, channel, before_id, reply_to_external_id, limit }, _ctx, here) {
        if (limit !== undefined && (!Number.isInteger(limit) || limit < 1 || limit > 50)) {
          throw new InputError('limit 必须是 1 到 50 之间的整数');
        }
        return json(
          ledger.readGroupContextForProject(here.projectId, {
            ...(channel !== undefined ? { channel: channel as ImChannel } : {}),
            ...(chat_id !== undefined ? { chatId: chat_id } : {}),
            ...(before_id !== undefined ? { beforeId: before_id } : {}),
            ...(reply_to_external_id !== undefined ? { replyToExternalId: reply_to_external_id } : {}),
            ...(limit !== undefined ? { limit } : {}),
          }),
        );
      },
    },
    {
      name: 'post_group_update',
      description: '向本项目绑定且开启播报的群聊发送阶段结论或最终结果（自动不含私有控制台链接）。',
      inputSchema: object({
        content: described('面向群内同事的简明结论（中文 Markdown，不含凭据或控制台地址）'),
        chat_id: described('可选：指定群聊 ID；省略则播报到全部已开启播报的绑定群'),
        channel: { type: 'string', enum: [...IM_CHANNELS], description: '可选：wecom 或 weixin' },
        task_id: described('可选：关联任务编号'),
      }, ['content']),
      run({ content, chat_id, channel, task_id }, ctx, here) {
        if (task_id !== undefined) ownTask(here, task_id);
        const result = ledger.postGroupUpdate(
          here.projectId,
          {
            content,
            ...(chat_id !== undefined ? { chatId: chat_id } : {}),
            ...(channel !== undefined ? { channel: channel as ImChannel } : {}),
            ...(task_id !== undefined ? { taskId: task_id } : {}),
          },
          ctx,
        );
        return json(result);
      },
    },
    {
      name: 'get_dispatch_policy',
      description: '查看当前全局与本项目的负载均衡与调度策略：各档位（light/standard）P1/P2/停用槽位、低余量切流阈值（quota.warnPercent，内部以已用占比 1-100 存储，如 85 表示剩 ≤ 15% 时切流）、单机最大并行会话数、各登录当前并行会话数上限与燃尽率压力、已登记的派发预设、项目负责人绑定，以及允许 Agent 调优的配置白名单。',
      inputSchema: object({}),
      run(args: Args, _ctx: Ctx, here: Scope) {

        const at = Date.now();
        const project = ledger.getProject(here.projectId);
        const policy = dispatchPolicy?.(here.projectId) ?? {
          warn_percent: 85,
          max_runs_per_machine: 0,
          agent_auto_apply: false,
          global_slots: ledger.dispatchSlots(),
          project_slots: ledger.projectDispatchSlots(here.projectId),
          project_router: {
            account: project.router_account,
            tier: project.router_tier,
          },
        };
        const rows = projectStandings(here.projectId, at);
        const mine = rows.map(row => row.login);
        const loginSummary = rows.map(row => {
          const { login, active, active_runs_project, usage, pressure, quota_kind } = row;
          return {
            id: login.id, name: login.name, executor: login.executor, machine: login.machine ?? null,
            max_runs: login.maxRuns ?? null, active_runs: active, active_runs_global: active, active_runs_project,
            blocked_by: blockedBy(row, at), quota_kind,
            peak_used_pct: usage === undefined ? null : Math.round(usage * 100), burn_pressure: pressure,
          };
        });
        return json({
          ...policy,
          global_slots: visibleSlots(policy.global_slots, mine),
          project_slots: visibleSlots(policy.project_slots, mine),
          tunable_settings: [...AGENT_TUNABLE_SETTINGS],
          logins: loginSummary,
          presets: presetsNow(),
          pending_proposals: configProposals?.list({ status: 'pending', projectId: here.projectId }).length ?? 0,
        });
      },
    },
    {
      name: 'propose_config_change',
      description: '提出一项项目级或全局级安全参数调优（如调整高额度切流阈值、单机或单账号最大并行会话数、P1/P2/停用派发槽位、或本项目负责人绑定）。默认生成待主人审批的变更提案卡；若主人已在设置页开启「允许 Tycho 自动应用安全调优」，则立即生效并记录可一键回滚的审计记录。禁止修改凭据、权限、端口或外部放行等安全红线项。',
      inputSchema: object({
        reason: described('调整原因（例如：Codex 7天额度仅剩 9% 且 3.7 天后才重置，建议先切流至 Gemini）'),
        kind: {
          type: 'string',
          enum: ['global_setting', 'global_dispatch_slots', 'project_dispatch_slots', 'project_router', 'login_max_runs'],
          description: '配置变更类型',
        },
        key: described('kind=global_setting 时填写白名单内的设置键名，如 quota.warnPercent、dispatch.maxRunsPerMachine'),
        value: described('kind=global_setting 时的目标值（以字符串传入，如 "85"、"2"、"true"、"09:00"）'),
        tier: { type: 'string', enum: [...TIER_IDS], nullable: true, description: 'kind=global_dispatch_slots / project_dispatch_slots / project_router 时的档位' },
        slots: {
          type: 'object',
          nullable: true,
          properties: {
            p1: { type: 'array', items: STRING },
            p2: { type: 'array', items: STRING },
            off: { type: 'array', items: STRING },
          },
          description: '槽位对象 { p1, p2, off }；project_dispatch_slots 填 null 表示恢复沿用全局',
        },
        account: { type: 'string', nullable: true, description: 'kind=project_router 时的目标负责人账号 ID，null 表示沿用全局' },
        login_id: described('kind=login_max_runs 时的目标登录 ID（可从 get_dispatch_policy 获取）'),
        max_runs: { type: 'integer', nullable: true, description: 'kind=login_max_runs 时的最大并行会话数（1..64），null 表示不限' },
      }, ['reason', 'kind']),
      run(args: Args, ctx: Ctx, here: Scope) {
        if (!configProposals) throw new InputError('配置调优服务未启用');
        const kind = String(args.kind);
        let change: ConfigProposalChange;
        if (kind === 'global_setting') {
          change = { kind: 'global_setting', key: String(args.key ?? '') as never, value: args.value as never };
        } else if (kind === 'global_dispatch_slots') {
          change = { kind: 'global_dispatch_slots', tier: String(args.tier ?? '') as never, slots: args.slots as never };
        } else if (kind === 'project_dispatch_slots') {
          change = { kind: 'project_dispatch_slots', project_id: here.projectId, tier: String(args.tier ?? '') as never, slots: (args.slots ?? null) as never };
        } else if (kind === 'project_router') {
          change = {
            kind: 'project_router',
            project_id: here.projectId,
            account: args.account === undefined ? null : (args.account as string | null),
            tier: args.tier === undefined ? null : (args.tier as never),
          };
        } else if (kind === 'login_max_runs') {
          change = {
            kind: 'login_max_runs',
            login_id: String(args.login_id ?? ''),
            max_runs: args.max_runs === undefined ? null : (args.max_runs as number | null),
          };
        } else {
          throw new InputError(`不支持的配置变更类型：${kind}`);
        }
        const result = configProposals.propose({
          projectId: here.projectId,
          actor: ctx.actor || `router:${here.projectId}`,
          reason: String(args.reason ?? ''),
          change,
        });
        return json({
          id: result.proposal.id,
          status: result.proposal.status,
          auto_applied: result.auto_applied,
          deduped: result.deduped,
          summary: result.proposal.summary,
          before: result.proposal.before_text,
          after: result.proposal.after_text,
        });
      },
    },
    {
      name: 'list_config_proposals',
      description: '查看当前待审批及近期已处理/自动生效的配置调优提案，避免重复提交。',
      inputSchema: object({
        status: { type: 'string', enum: ['pending', 'applied', 'auto_applied', 'rejected', 'reverted'], description: '可选状态过滤' },
      }),
      run(args: Args, _ctx: Ctx, here: Scope) {
        const items = configProposals?.list({
          projectId: here.projectId,
          ...(typeof args.status === 'string' ? { status: args.status as never } : {}),
        }) ?? [];
        return json({
          proposals: items.slice(0, 20).map((p) => ({
            id: p.id,
            created_at: p.created_at,
            scope: p.scope,
            status: p.status,
            summary: p.summary,
            before: p.before_text,
            after: p.after_text,
            reason: p.reason,
            decided_at: p.decided_at,
          })),
        });
      },
    },
    // ---- Domain Leads (2-level bounded hierarchy: docs/design/domain-leads.md) ----
    {
      name: 'list_leads',
      description: '列出本项目的分管负责人（含可编辑的配置、活跃任务与待拍板数）；传 include_dormant=true 可查休眠分管以便优先唤醒复用。',
      inputSchema: object({
        include_dormant: { type: 'boolean', description: '是否包含休眠（dormant）分管（默认 true）' },
        include_retired: { type: 'boolean', description: '是否包含已退役（retired）分管（默认 false）' },
      }),
      run({ include_dormant, include_retired }, _ctx, here) {
        const list = ledger.listLeads(here.projectId, {
          includeDormant: include_dormant !== false,
          includeRetired: include_retired === true,
        });
        return json({
          leads: list.map((l) => {
            const effectiveGrants = ledger.effectiveProjectGrants(here.projectId, l.id);
            return {
              id: l.id,
              name: l.name,
              charter: l.charter,
              state: l.state,
              pinned: l.pinned,
              dormant_after_days: l.dormant_after_days,
              placement_mode: l.placement_mode,
              placement_machines: l.placement_machines,
              offline_policy: l.offline_policy,
              default_source_id: l.default_source_id,
              default_machine_id: l.default_machine_id,
              default_pool_id: l.default_pool_id,
              wiki_prefixes: l.wiki_prefixes,
              grants: Object.fromEntries(GRANT_IDS.map((grant) => [GRANTS[grant].label, effectiveGrants.includes(grant)])),
              grants_customized: l.grants_override !== null,
              active_tasks: l.active_tasks,
              open_decisions: l.open_decisions,
              pending_messages: l.pending_messages,
              last_active_at: l.last_active_at,
            };
          }),
        });
      },
    },
    {
      name: 'ensure_lead',
      description: '按需成立或唤醒项目内分管负责人（先按名查重，命中休眠分管直接原地唤醒复用）。未超活跃软上限时直接生效并记一条 advisory 报备进决策看板（主人可一键撤回归并）；超过活跃软上限时自动转为 blocking 审批等待主人拍板。所有分管均为只读编排者，改代码/跑命令统一派发 Worker；分管交付授权（验收/并入主线/上线）默认继承项目并由主人在控制台按分管独立配置。',
      inputSchema: object({
        name: described('分管负责人简短名片（如“告警值守”、“门户开发”、“集群研究”）'),
        charter: described('职责边界说明：管什么、不管什么，用于分诊与防重复拆分'),
        reason: described('成立该分管负责人的业务依据'),
        placement_mode: { type: 'string', enum: ['host', 'machine'], description: '运行位置：host（默认，主机常驻）或 machine（指定内网机器/机器池）' },
        placement_machines: { type: 'array', items: STRING, description: 'placement_mode=machine 时的候选 machine.uid 列表（按优先级排序）' },
        offline_policy: { type: 'string', enum: ['queue', 'fallback_host'], description: '机器全离线策略：queue（默认入队等待）或 fallback_host（切回主机）' },
        default_source_id: described('可选：该分管派发任务时的默认代码来源 ID'),
        default_machine_id: described('可选：该分管派发任务时的默认目标机器 ID'),
        default_pool_id: described('可选：该分管派发任务时的默认目标算力池 ID'),
        wiki_prefixes: { type: 'array', items: STRING, description: '可选：优先加载的页面路径前缀' },
        owner_explicit: { type: 'boolean', description: '仅当主人在本轮对话中明确要求创建该分管时设为 true' },
      }, ['name', 'charter']),
      run(args: Args, ctx: Ctx, here: Scope) {
        const res = ledger.ensureLead(
          here.projectId,
          {
            name: String(args.name),
            charter: typeof args.charter === 'string' ? args.charter : '',
            ...(typeof args.reason === 'string' ? { reason: args.reason } : {}),
            ...(args.placement_mode === 'host' || args.placement_mode === 'machine' ? { placement_mode: args.placement_mode } : {}),
            ...(Array.isArray(args.placement_machines) ? { placement_machines: args.placement_machines as string[] } : {}),
            ...(args.offline_policy === 'queue' || args.offline_policy === 'fallback_host' ? { offline_policy: args.offline_policy } : {}),
            ...(typeof args.default_source_id === 'string' ? { default_source_id: args.default_source_id } : {}),
            ...(typeof args.default_machine_id === 'string' ? { default_machine_id: args.default_machine_id } : {}),
            ...(typeof args.default_pool_id === 'string' ? { default_pool_id: args.default_pool_id } : {}),
            ...(Array.isArray(args.wiki_prefixes) ? { wiki_prefixes: args.wiki_prefixes as string[] } : {}),
            ownerExplicit: args.owner_explicit === true,
          },
          ctx,
        );
        return json(res);
      },
    },
    {
      name: 'update_lead',
      description: '原地更新已有分管负责人的常规配置（名称、职责边界 charter、知识前缀、默认仓库/机器/算力池、休眠天数、置顶或运行位置），立即生效并落审计轨迹。交付授权（验收/并入主线/上线）仅限主人在控制台按分管调整，不可由本工具修改。',
      inputSchema: object({
        lead_id: described('目标分管负责人 ID（从 list_leads 获取）'),
        name: described('可选：新名称'),
        charter: described('可选：新的职责边界说明（管什么、不管什么）'),
        wiki_prefixes: { type: 'array', items: STRING, description: '可选：优先加载的页面路径前缀列表' },
        default_source_id: described('可选：默认代码来源 ID（传空字符串清空）'),
        default_machine_id: described('可选：默认目标机器 ID（传空字符串清空）'),
        default_pool_id: described('可选：默认目标算力池 ID（传空字符串清空）'),
        dormant_after_days: { type: 'integer', description: '可选：自定义休眠天数（1–365）' },
        pinned: { type: 'boolean', description: '可选：是否置顶（置顶后永不自动休眠）' },
        placement_mode: { type: 'string', enum: ['host', 'machine'], description: '可选：运行位置 host 或 machine' },
        placement_machines: { type: 'array', items: STRING, description: '可选：placement_mode=machine 时的候选 machine.uid 列表' },
        offline_policy: { type: 'string', enum: ['queue', 'fallback_host'], description: '可选：机器离线策略' },
      }, ['lead_id']),
      run(args: Args, ctx: Ctx, here: Scope) {
        const patch: Record<string, unknown> = {};
        if (typeof args.name === 'string') patch.name = args.name;
        if (typeof args.charter === 'string') patch.charter = args.charter;
        if (Array.isArray(args.wiki_prefixes)) patch.wiki_prefixes = args.wiki_prefixes as string[];
        if (typeof args.default_source_id === 'string') patch.default_source_id = args.default_source_id;
        if (typeof args.default_machine_id === 'string') patch.default_machine_id = args.default_machine_id;
        if (typeof args.default_pool_id === 'string') patch.default_pool_id = args.default_pool_id;
        if (typeof args.dormant_after_days === 'number') patch.dormant_after_days = args.dormant_after_days;
        if (typeof args.pinned === 'boolean') patch.pinned = args.pinned;
        if (args.placement_mode === 'host' || args.placement_mode === 'machine') patch.placement_mode = args.placement_mode;
        if (Array.isArray(args.placement_machines)) patch.placement_machines = args.placement_machines as string[];
        if (args.offline_policy === 'queue' || args.offline_policy === 'fallback_host') patch.offline_policy = args.offline_policy;
        const res = ledger.updateLeadByRouter(here.projectId, String(args.lead_id), patch, ctx);
        return json(res);
      },
    },
    {
      name: 'route_to_lead',
      description: '将命中的专业方向需求分诊路由给指定的分管负责人异步处理（若目标分管处于休眠状态会自动原地唤醒，并发执行不阻塞总负责人）。',
      inputSchema: object({
        lead_id: described('目标分管负责人 ID（从 list_leads 或 ensure_lead 获取）'),
        instruction: described('交给该分管负责人的清晰需求、上下文约束与期望交付物'),
        summary: described('可选：一句话主题摘要'),
        priority: { type: 'string', enum: ['low', 'normal', 'high', 'urgent'], description: '可选优先级' },
        related_task_ids: { type: 'array', items: STRING, description: '可选关联任务 ID' },
        related_decision_ids: { type: 'array', items: STRING, description: '可选：关联的项目级主人拍板决策 ID 列表（账本将自动核验并附带原件摘要给分管）' },
      }, ['lead_id', 'instruction']),
      run({ lead_id, instruction, summary, priority, related_task_ids, related_decision_ids }, ctx, here) {
        const res = ledger.routeToLead(
          here.projectId,
          String(lead_id),
          String(instruction),
          {
            ...(typeof summary === 'string' ? { summary } : {}),
            ...(typeof priority === 'string' ? { priority } : {}),
            ...(Array.isArray(related_task_ids) ? { related_task_ids: related_task_ids as string[] } : {}),
            ...(Array.isArray(related_decision_ids) ? { related_decision_ids: related_decision_ids as string[] } : {}),
          },
          ctx,
        );
        onWakeScope?.(here.projectId, res.lead.id);
        return json({
          routed: true,
          lead_id: res.lead.id,
          lead_name: res.lead.name,
          message_id: res.message_id,
          ...(res.verified_decision_ids.length > 0 ? { verified_decision_ids: res.verified_decision_ids } : {}),
        });
      },
    },
    {
      name: 'message_project',
      description: `向另一个项目发消息，用于协作、信息同步、澄清和任务转交。同一主机的项目默认互通。Host 从账本判定触发源，外部不可信入站只允许查询和答复，其他来件按收件项目授权处理。对方回合结束后，答复会自动回到本项目收件箱并唤醒你，无需轮询或等待。${PROJECT_MESSAGE_CLOSURE}`,
      inputSchema: object({
        project: described('目标项目：项目 ID，或与项目列表里一字不差的名称（不能填本项目）'),
        message: described(`消息正文：要对方做什么、期望回答哪些要点（最多 ${PROJECT_MESSAGE_MAX_BYTES} 字节，UTF-8）`),
        summary: described(`可选：一句话主题摘要（最多 ${PROJECT_MESSAGE_SUMMARY_MAX_CHARS} 个字，两端引用卡上显示）`),
        decision_id: described('可选：本项目已拍板的项目级决策 ID；账本核验通过后随消息附只读原件摘要'),
      }, ['project', 'message']),
      run({ project, message, summary, decision_id }, ctx, here) {
        const res = ledger.messageProject(here.projectId, String(project), String(message), {
          ...(typeof summary === 'string' ? { summary } : {}),
          ...(typeof decision_id === 'string' ? { decision_id } : {}),
        }, ctx);
        onWakeScope?.(res.target_project_id, null);
        return json({
          delivered: true,
          delivery_id: res.delivery_id,
          target_project_id: res.target_project_id,
          target_project_name: res.target_project_name,
          origin: res.origin,
          thread_id: res.thread_id,
          message_id: res.message_id,
          verified_decision_id: res.verified_decision_id,
          async: true,
        });
      },
    },
    {
      name: 'propose_lead_retire',
      description: '提议退役不再需要的分管负责人：自动在决策看板生成 blocking 拍板卡，经主人确认后安全退役并按方案迁移未结案任务。',
      inputSchema: object({
        lead_id: described('拟退役的分管负责人 ID'),
        reason: described('退役理由'),
        migrate_to_lead_id: described('可选：若名下仍有未结案任务，迁移到的目标分管 ID'),
        migrate_to_project: { type: 'boolean', description: '可选：true 表示将未结案任务迁回项目总负责人名下' },
      }, ['lead_id', 'reason']),
      run({ lead_id, reason, migrate_to_lead_id, migrate_to_project }, ctx, here) {
        const lead = ledger.getLead(String(lead_id));
        if (lead.project_id !== here.projectId) throw new InputError('分管负责人不属于当前项目');
        if (lead.state === 'retired') return `分管负责人「${lead.name}」已经处于退役状态`;
        const decision = ledger.openProjectDecision(
          here.projectId,
          {
            title: `退役分管负责人：${lead.name}`,
            mode: 'blocking',
            leadId: lead.id,
            questions: [{
              question: `项目负责人提议退役分管负责人「${lead.name}」（当前未结案任务 ${lead.active_tasks} 项）。理由：${String(reason)}。是否同意退役？`,
              options: ['同意退役该分管负责人', '暂不退役，保持现状'],
              recommend: 0,
            }],
            action: {
              kind: 'retire_lead',
              lead_id: lead.id,
              reason: String(reason),
              ...(typeof migrate_to_lead_id === 'string' && migrate_to_lead_id.trim() !== '' ? { migrate_to_lead_id: migrate_to_lead_id.trim() } : {}),
              ...(migrate_to_project === true ? { migrate_to_project: true } : {}),
            },
          },
          ctx,
        );
        return json({ proposed: true, approval_id: decision.id, lead_id: lead.id, lead_name: lead.name });
      },
    },
    {
      name: 'report_to_project_router',
      description: '（仅分管负责人可用）向项目总负责人提交简短结构化回执：用于汇报总控委派的里程碑完成，或上抛需跨方向协调的阻塞问题；内部常规推进与返工切勿逐轮上报。正文超出上限时自动截断并保留任务详情指引。',
      inputSchema: object({
        summary: described('结构化核心结论与交付要点（简明扼要）'),
        kind: { type: 'string', enum: ['milestone', 'escalation', 'blocked'], description: '汇报类型：milestone（里程碑完成，默认）/ escalation（跨方向升级）/ blocked（阻塞求助）' },
        task_ids: { type: 'array', items: STRING, description: '可选：关联任务 ID 列表' },
        deliverables: { type: 'array', items: STRING, description: '可选：交付物或 PR 链接摘要' },
        need_action: described('可选：希望项目总负责人协助协调的具体动作'),
      }, ['summary']),
      run({ summary, kind, task_ids, deliverables, need_action }, ctx, here) {
        if (!here.leadId) throw new InputError('只有分管负责人可以调用 report_to_project_router');
        const res = ledger.reportLeadToProjectRouter(
          here.projectId,
          here.leadId,
          String(summary),
          {
            ...(kind === 'milestone' || kind === 'escalation' || kind === 'blocked' ? { kind } : {}),
            ...(Array.isArray(task_ids) ? { task_ids: task_ids as string[] } : {}),
            ...(Array.isArray(deliverables) ? { deliverables: deliverables as string[] } : {}),
            ...(typeof need_action === 'string' && need_action.trim() !== '' ? { need_action: need_action.trim() } : {}),
          },
          ctx,
        );
        onWakeScope?.(here.projectId, null);
        return json({ reported: true, ...res });
      },
    },
  ];

  const byName = new Map(tools.map((tool) => [tool.name, tool]));
  // Fail fast if any runtime tool diverges from the single `TOOL_DECLARATIONS` table.
  for (const tool of tools) {
    if (!Object.hasOwn(TOOL_DECLARATIONS, tool.name)) {
      throw new Error(`MCP tool "${tool.name}" is missing from TOOL_DECLARATIONS`);
    }
  }
  for (const name of Object.keys(TOOL_DECLARATIONS)) {
    if (!byName.has(name)) {
      throw new Error(`TOOL_DECLARATIONS contains unknown MCP tool "${name}"`);
    }
  }

  const refused = (text: string): ToolResult => ({ content: [{ type: 'text', text }], isError: true });
  const schemaOf = (tool: RouterTool, here: Scope): Schema => (typeof tool.inputSchema === 'function' ? tool.inputSchema(here) : tool.inputSchema);
  const crossProjectRefusal = (name: string, here: Scope): string | undefined => {
    const decl = TOOL_DECLARATIONS[name];
    if (here.crossProject?.origin !== 'external' || decl?.crossProjectReadOnly) return undefined;
    return `本回合在只读模式下处理外部入站的跨项目消息，${name} 会写、派单或外发，被机械拒绝。`
      + '只做只读查询并如实答复。确实需要写操作时用 ask_user 请主人拍板。';
  };
  const resolveScopePolicy = (here: Scope, ctx?: Ctx): {
    origin: EventOrigin;
    eventConstraints: readonly ActionKind[];
    rootEventId: string | null;
  } => {
    const ctxIds = ctx
      ? [...(ctx.messageIds ?? []), ...(ctx.messageId ? [ctx.messageId] : [])]
      : [];
    const batch = ctxIds.length > 0 ? ledger.policy.resolveBatchPolicy(ctxIds) : null;
    const sources: EventOrigin[] = [];
    if (here.crossProject?.origin) sources.push(here.crossProject.origin);
    if (here.origin) sources.push(here.origin);
    if (batch) sources.push(batch.origin);
    const origin: EventOrigin = sources.length > 0 ? mergeOrigins(sources) : 'owner';
    const eventConstraints = here.eventConstraints ?? batch?.eventConstraints ?? ACTION_KINDS;
    const rootEventId = here.rootEventId ?? batch?.rootEventId ?? null;
    return { origin, eventConstraints, rootEventId };
  };
  const allowedInScope = (name: string, here: Scope): boolean => {
    const decl = TOOL_DECLARATIONS[name];
    if (!decl) return false;
    // Apply the same gate to tool discovery and to calls from a process holding an older list.
    if (crossProjectRefusal(name, here) !== undefined) return false;
    const isLead = Boolean(here.leadId);
    if (isLead && decl.scope === 'project_router') return false;
    if (!isLead && decl.scope === 'lead') return false;
    const { origin, eventConstraints, rootEventId } = resolveScopePolicy(here);
    if (origin === 'external') {
      const auth = ledger.policy.authorizeActionFor({
        projectId: here.projectId,
        leadId: here.leadId ?? null,
        origin,
        action: decl.actionKind,
        eventConstraints,
        rootEventId,
        checkBreaker: false,
        allowSyntheticLead: true,
      });
      if (!auth.allowed) return false;
    } else if (origin === 'internal' && here.eventConstraints !== undefined && isGrantRequiredAction(decl.actionKind)) {
      if (!eventConstraints.includes(decl.actionKind)) return false;
    }
    return true;
  };

  return {
    names: tools.map(({ name }) => name),
    namesFor: (here: Scope) => tools.filter(({ name }) => allowedInScope(name, here)).map(({ name }) => name),
    // As a project's Router or Domain Lead sees them: structurally enforces the 2-level ceiling.
    list: (here: Scope) => tools
      .filter(({ name }) => allowedInScope(name, here))
      .map((tool) => ({ name: tool.name, description: tool.description, inputSchema: schemaOf(tool, here) })),

    // A refusal is an answer: the Router reads the ledger's own words and adapts. `here` is the
    // project (and optional lead) the call was bound to before it was read (§4); nothing the model sends changes it.
    async call(name: string, args: unknown, ctx: Ctx, here: Scope): Promise<ToolResult> {
      // The guardrail at the call itself, not only in the listing: a turn working an external
      // project's message may not ask a third project on, and a read-only turn may not write —
      // whatever tools it believes it has.
      const crossRefusal = crossProjectRefusal(name, here);
      if (crossRefusal !== undefined) return refused(crossRefusal);
      const tool = byName.get(name);
      const decl = TOOL_DECLARATIONS[name];
      if (!tool || !decl) return refused(`没有这个工具：${name}`);
      const isLead = Boolean(here.leadId);
      if ((isLead && decl.scope === 'project_router') || (!isLead && decl.scope === 'lead')) {
        return refused(isLead
          ? `分管负责人不能调用 ${name}（系统硬性封顶 2 级，分管不能创建或路由下级分管）`
          : `项目总负责人不能调用仅限分管负责人使用的工具：${name}`);
      }

      const { origin, eventConstraints, rootEventId } = resolveScopePolicy(here, ctx);
      const auth = ledger.policy.authorizeActionFor({
        projectId: here.projectId,
        leadId: here.leadId ?? null,
        origin,
        action: decl.actionKind,
        eventConstraints,
        rootEventId,
        allowSyntheticLead: true,
      });
      if (!auth.allowed) {
        if (auth.code === 'EXTERNAL_READ_ONLY') {
          return refused(
            `本回合在只读模式下处理外部来源消息，${name} 属于受限写或派发操作，被机械拒绝。`
            + '只做只读查询并如实答复；确实需要写操作时用 ask_user 请主人拍板。',
          );
        }
        if (auth.code === 'PAUSED') {
          return refused(`当前执行作用域已暂停，${name} 被拒绝（请先恢复暂停）。`);
        }
        if (auth.code === 'BREAKER_OPEN' || auth.code === 'BREAKER_HALF_OPEN_BUSY') {
          return refused(`当前作用域已触发硬熔断，暂停新的写操作与派发（${name}）；待冷却试探或主人解除后再试。`);
        }
        if (auth.code === 'GRANT_MISSING') {
          // For `integrate_task`/`release_task`, defer project-grant refusal until after `ownTask`
          // when the event's frozen constraints themselves allow the action, so foreign task ids
          // continue returning "任务不存在（只看得到本项目的任务）" and own tasks return `notGrantedText`.
          const deferToTaskGrant = (name === 'integrate_task' || name === 'release_task')
            && (origin !== 'internal' || eventConstraints.includes(decl.actionKind));
          if (!deferToTaskGrant) {
            return refused(origin === 'internal'
              ? `当前内部事件的冻结约束未放行 ${name}（${decl.actionKind}），被机械拒绝。`
              : `当前作用域未授予 ${name} 所需权限（${decl.actionKind}），被机械拒绝。`);
          }
        }
      }

      const effectiveHere: Scope = {
        ...here,
        origin,
        eventConstraints,
        rootEventId,
      };
      try {
        if (isGatedAction(decl.actionKind) && here.pauseEpoch) {
          ledger.policy.verifyCurrentPauseEpoch(here.pauseEpoch, here.projectId, here.leadId ?? null);
        }
        // An operation already committed under this project can be read even if its
        // original login, role or source is no longer offered by the current schema.
        const asyncHint = '[异步契约] Worker 异步执行，产出、提问或结案时系统会自动事件唤醒下一轮，本轮无需 sleep 或轮询等待。';
        const held = tool.priorResult?.(args, ctx, effectiveHere);
        if (held !== undefined) {
          const blocks: { type: 'text'; text: string }[] = [{ type: 'text', text: held }];
          if (name === 'create_task' || name === 'continue_task') {
            blocks.push({ type: 'text', text: asyncHint });
          }
          return { content: blocks };
        }
        const invalid = problem(schemaOf(tool, effectiveHere), args ?? {}, 'arguments');
        if (invalid) return refused(invalid);
        const primary = await tool.run((args ?? {}) as Args, ctx, effectiveHere);
        const blocks: { type: 'text'; text: string }[] = [{ type: 'text', text: primary }];
        if (name === 'message_project') blocks.push({ type: 'text', text: MESSAGE_PROJECT_ASYNC_HINT });
        // Attach protocol facts in additional MCP text blocks so content[0] stays strictly structured.
        if (name === 'create_task' || name === 'continue_task') {
          const hints: string[] = [asyncHint];
          if (name === 'create_task' && !here.leadId && !(args as Record<string, unknown> | undefined)?.review_of) {
            const direct = ledger.directWorkSummary(here.projectId, 14);
            if (direct.direct_count > 0 && direct.direct_count % 6 === 0 && direct.active_leads < direct.soft_max_leads) {
              hints.push(`[组织负载] 近 14 天总负责人已累计直派 ${direct.direct_count} 条未归口任务（当前活跃分管 ${direct.active_leads}/${direct.soft_max_leads}）；如其中已演化出长期重复方向，可评估用 update_lead 扩边或 ensure_lead 归口。`);
            }
          }
          blocks.push({ type: 'text', text: hints.join('\n') });
        }
        // Surface real inbox backlog (`state = 'received'`) as a separate MCP text block (never
        // mutating content[0] JSON). Steered messages on `routerSteer.supported === true` executors
        // are already moved to `processing`; anything still in `received` (unsupported executor,
        // attachment-bearing message, or rejected steer) signals the turn to yield promptly.
        const activeMessageIds = [
          ...(ctx.messageIds ?? []),
          ...(ctx.messageId ? [ctx.messageId] : []),
        ];
        const pending = name !== 'route_to_lead' && name !== 'report_to_project_router'
          ? ledger.pendingReceivedSummary(here.projectId, here.leadId ?? null, activeMessageIds)
          : { count: 0, samples: [] };
        if (pending.count > 0) {
          const sampleText = pending.samples.length > 0 ? `（${pending.samples.join('；')}）` : '';
          blocks.push({
            type: 'text',
            text: `[收件箱排队] 当前作用域收件箱有 ${pending.count} 条待处理新消息${sampleText}。已派发的 Worker 会异步执行并在完成/阻塞时自动事件唤醒，请尽快结束本轮以便承接排队消息。`,
          });
        }
        return { content: blocks };
      } catch (err) {
        if (err instanceof InputError || err instanceof DegradedError || err instanceof PolicyError) return refused(err.message);
        // The ledger refused to do something the owner has not agreed to yet. The Router
        // reads what it would cost and asks; the same call with the consent goes through.
        if (err instanceof ConfirmationRequired) return refused(`${err.message}\n${json(err.detail)}`);
        throw err;
      }
    },
  };
}

export type Tools = ReturnType<typeof createTools>;
