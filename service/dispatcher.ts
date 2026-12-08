import { isUtf8 } from 'node:buffer';
import { setImmediate as yieldTurn } from 'node:timers/promises';
import { createDispatchLoop } from './dispatch-loop.ts';
import { posix, win32 } from 'node:path';
import type { Executors } from '../adapters/types.ts';
import { noReviewerText, otherOutText, sameExecutorText, type SameExecutor } from '../shared/review.ts';
import { bindingKey, snapshotSourceOf, sourceLabel, type SnapshotSource, type TaskSource } from '../shared/sources.ts';
import { parseReviewOf } from './review.ts';
import type { Runner } from '../runner/runner.ts';
import type { CheckSite, Snapshot, SnapshotProjectFileInput, SnapshotWorkspace, Login, LoginStore, Machine, MachineStore } from '../runner/snapshot.ts';
import {
  authorizeNodeExecution,
  buildSnapshotWorkspace,
  prepareSnapshot,
  eligibleMachines,
  extractProjectFileIds,
  machineAllowed,
  runMachineUid,
  workspaceAuthDomainOf,
  workspaceResumeCompatible,
} from '../runner/snapshot.ts';
import {
  parseExecutionRequestSnapshot,
  type ExecutionAuthorization,
  type ExecutionRequestSnapshot,
  type IsolatedLaunchProfile,
  type NodeIsolationCapabilities,
  type RequestOrigin,
} from './execution-isolation.ts';
import { isTextFileMime, readProjectFileBytes } from './project-files.ts';
import { InputError } from './errors.ts';
import { PolicyError, type PauseEpochToken } from './execution-policy.ts';
import { agentIdFor, budgetKeyForScope } from './ledger-policy.ts';
import type { Ctx, Ledger, RunMetaRow, RunResumeFields, RunRow, TaskRow } from './ledger.ts';
import { loginRefused, neverStarted, workerNeverRan } from './ledger.ts';
import type { Wait } from './pick.ts';
import { blockedBy, loginStandings, nearQuotaLimit, taskCandidates, excludedExecutors, outReason, pickLogin, placementGroups, sameExecutorReviewers, usable } from './pick.ts';
import type { PlacementGroup } from './pick.ts';
import { fitsHere, ownLoginHere, type Reported } from './executor-status.ts';
import { fitWikiForRound } from './wiki-brief.ts';
import { fitSkillsForRound, nativeSkillSlugs } from './skill-catalog.ts';
import type { WikiLimits } from './wiki-limits.ts';
import { effectiveRouteOfLogin, matchDispatchSlot, type TierDispatchSlots } from '../shared/dispatch-slots.ts';
import { resolveTier } from '../shared/tiers.ts';
import type { PlacedBy } from '../shared/tasks.ts';
import { parseTaskPrefer } from '../shared/tasks.ts';
import type { NodeSkillsReport } from '../shared/node-protocol.ts';
import { matchesLabels } from '../shared/node-pools.ts';
import { poolAllowedForProject } from './node-pools.ts';
import { GITHUB_FETCH_UPGRADE_REQUIRED, requiresGitHubHttpsFetch } from '../shared/github-remote.ts';

const DEFAULT_TASK_PROJECT_FILES_LIMIT = 20;
const DEFAULT_TASK_PROJECT_FILES_MB_LIMIT = 10;

// What a stretch of a brief costs against the budget it is fitted to, counted the one way
// (service/wiki-brief.ts, service/skill-catalog.ts).
const bytesOf = (text: string): number => Buffer.byteLength(text, 'utf8');

const DISPATCHER: Ctx = { actor: 'dispatcher' };
// How long before an ephemeral machine that was told to leave, and is still here, is told
// again: long enough for one that answered to have left, short enough for one that died
// before leaving and came back.
const DEFAULT_RETIRE_AGAIN_MS = 60_000;
const RESUMABLE_EXIT = ['completed', 'interrupted', 'auth', 'quota', 'failed'];
const DISPATCH_ACTIONS = new Set([
  'task.create', 'task.queue', 'task.resume', 'task.rework', 'task.continue', 'task.auto_continue', 'task.wake',
  'task.schedule_wake', 'task.update', 'task.accept', 'task.abandon', 'task.early_failover', 'task.source_machine',
  'run.settle', 'dispatch.capacity_released', 'run.unknown', 'approval.answer', 'approval.auto_proceed',
  'project.update', 'project.resume', 'project.pause', 'project.delete', 'project.archive', 'project.unarchive', 'project.force_stop',
  'lead.pause', 'lead.resume', 'breaker.clear',
  'setting.update', 'dispatch.configuration', 'pause.set', 'ledger.restore_confirm', 'input.add', 'input.update', 'input.delete', 'input.void',
  'account.create', 'account.update', 'account.delete', 'account.credential_set',
  'machine_login.create', 'machine_login.update', 'machine_login.delete', 'pool_login.update',
  'login.rest_end', 'login.signed_in_again', 'node_pool.create', 'node_pool.update', 'node_pool.delete',
  'machine.create', 'machine.update', 'machine.delete', 'machine.drain', 'machine.destroyed',
  'machine.isolation_trust',
  'machine.join', 'machine.join_pool', 'machine.join_spawned', 'machine.join_reclaimed',
]);
type DispatchStep = 'launched' | 'held' | 'blocked' | 'raced';

export interface DispatcherOptions {
  ledger: Ledger;
  dataDir?: string;
  runner: Pick<Runner, 'launch' | 'watch' | 'findMachine' | 'lostCandidates' | 'presume' | 'sweep'>;
  logins: LoginStore;
  machines: MachineStore;
  // The executors that have an adapter, by name, with what each declares about continuing
  // a session. Read at each dispatch: an executor that cannot take one back is started
  // fresh, whatever the previous round left.
  executors: Executors;
  // How much Wiki a round may carry (docs/design/knowledge-and-skills.md §4.1). Read at each
  // dispatch; the ledger holds the same three budgets for its own readers.
  wikiLimits: () => WikiLimits;
  // Each Run keeps the limit it started with, so it goes into the snapshot.
  runTimeoutMs: () => number;
  modelIdleTimeoutMs?: () => number;
  // Whether a machine's client is here now, and whether it speaks another node protocol.
  // A folder source waits for its one machine, and an older client takes no work until it is
  // upgraded; both are said on the Task page (docs/design/code-sources.md §2).
  connected?: (machineId: string) => boolean;
  outputReady?: (machineId:string)=>boolean;
  refusedProtocol?: (machineId: string) => boolean;
  intervalMs?: number;
  watchIntervalMs?: number;
  // The same grace period the Runner judges lost Runs by. Read when used.
  lostGraceMs: () => number;
  // How many more Runs a login may hold than the ones after it in the tier's order,
  // and the share of its quota from which a login is kept for last. Read at each pick.
  frontLead: () => number;
  usageWarnAt: () => number;
  maxProjectFiles?: () => number;
  maxProjectFilesMb?: () => number;
  retireRetryMs?: () => number;
  now?: () => number;
  // A login has had no machine to offer for a whole grace period: only the owner can
  // add one. `since` is when this stretch began.
  onNoMachine?: (loginId: string, since: string) => void;
  // Whether a machine a task spawned can run this executor, by what it reported about
  // itself (docs/design/nodes.md §1.3, the fourth part of the intersection). Absent, or
  // nothing reported yet, counts as "not known to be missing".
  capable?: (machineId: string, executor: string) => boolean;
  // Last executor status from the machine, if one has arrived.
  reported?: Reported;
  supportsIndependentReview?: (machineId: string) => boolean;
  hasGitHubToken?: () => boolean;
  supportsGitHubHttpsFetch?: (machineId: string) => boolean;
  reportedSkills?: (machineId: string) => NodeSkillsReport | null;
  // Latest v7 node isolation capabilities reported by each machine (service/nodes.ts).
  reportedIsolation?: (machineId: string) => NodeIsolationCapabilities | null;
  // Optional override to construct the frozen ExecutionRequestSnapshot for a task (primarily
  // for tests or callers explicitly requesting `nativeReadonlyTools: true` with filtered mounts).
  executionRequestFor?: (
    task: TaskRow,
    ctx: {
      origin: RequestOrigin;
      sessionOrigin: RequestOrigin | null;
      machine?: Machine;
      login?: Login;
      source?: SnapshotSource;
    },
  ) => ExecutionRequestSnapshot;
  // Whether a machine's own login of this executor is being made on it right now (service/
  // sign-ins.ts): that login takes no new work until the sign-in is over. Not a refusal of the
  // login and not a failure: the Task waits as for any machine. Absent: none ever is.
  signingIn?: (machineId: string, executor: string) => boolean;
  // Tell an ephemeral machine its work here is over, so that it leaves by itself. Only
  // sent once its quota's task has ended and nothing runs on it. False: it is not connected
  // now, and nothing was sent.
  retire?: (machineId: string) => Promise<boolean>;
  log?: (line: string) => void;
}

// A login with work waiting and no machine that answers.
export interface WaitingLogin {
  login_id: string;
  login_name: string;
  since: string;
  // Past the grace period, which is when the owner is told.
  overdue: boolean;
}

function isFailedResumeRun(run: Pick<RunMetaRow, 'error_json' | 'exit_kind' | 'receipt_json'>): boolean {
  let err: { resume_failed?: unknown } | null = null;
  try {
    err = run.error_json ? (JSON.parse(run.error_json) as { resume_failed?: unknown } | null) : null;
  } catch {
    err = null;
  }
  return err?.resume_failed === true || (run.exit_kind === 'failed' && run.receipt_json === null);
}

function failedResumeRefsOf(runs: readonly RunRow[]): Set<string> {
  const failed = new Set<string>();
  for (const run of runs) {
    if (!isFailedResumeRun(run)) continue;
    let snap: { session_ref?: unknown } | null = null;
    try {
      snap = JSON.parse(run.snapshot_json) as { session_ref?: unknown } | null;
    } catch {
      snap = null;
    }
    const triedRef = typeof snap?.session_ref === 'string' && snap.session_ref.trim() !== '' ? snap.session_ref.trim() : null;
    if (triedRef) failed.add(triedRef);
  }
  return failed;
}

// §8: same login, same machine, same executor, same source binding, and a previous Run that left
// a session worth continuing (skipping any session_ref whose resume just failed immediately).
function matchResumableFields(
  last: RunMetaRow | undefined,
  fields: RunResumeFields | null,
  failedRefs: ReadonlySet<string>,
  login: Login,
  machine: Machine,
  executors: Executors,
  task: TaskRow,
  source: SnapshotSource | undefined,
  credentialRef: string | null,
): string | undefined {
  if (!last?.session_ref?.trim() || last.state !== 'ended' || !RESUMABLE_EXIT.includes(last.exit_kind ?? '')) return undefined;
  // A round that failed with nothing to show (a connect or route-discovery timeout, say) left no
  // session worth continuing: the id may exist, but resuming it inherits nothing and would stick
  // the Task to the same broken start. The same "no product" fact the history reports
  // (`historyEntry`): `exit_kind === 'failed'` with no receipt.
  if (last.exit_kind === 'failed' && last.receipt_json === null) return undefined;
  if (last.login_id !== login.id) return undefined;
  if (!fields || fields.machine_uid === undefined || fields.machine_uid !== machine.uid
    || last.machine_id !== machine.id || last.node_id === null || last.node_id !== machine.nodeId) return undefined;
  if (failedRefs.has(last.session_ref)) return undefined;
  const { executor } = fields;
  if (executor !== login.executor) return undefined;
  const adapter = executors[executor];
  if (adapter?.resumable !== true) return undefined;
  if (fields.source?.binding_key !== source?.binding_key || fields.source?.kind !== source?.kind) return undefined;
  if (source?.kind === 'folder' && (fields.source?.kind !== 'folder' || fields.source.path !== source.path)) return undefined;
  if (source?.kind === 'repo' && (fields.source?.kind !== 'repo' || fields.source.url !== source.url)) return undefined;
  if (task.review_of_json != null) return undefined;
  const tier = task.tier;
  if (!tier || fields.tier !== tier) return undefined;
  const value = resolveTier(tier, login)?.value;
  if (!value || (fields.tier_value?.text !== value.text && adapter.resumeWithTierChange !== true)) return undefined;
  // And to the line it ran on: a session continued on another endpoint would send the whole of
  // its history there.
  const line = login.provider === undefined ? undefined : adapter.provider?.config(login.provider).text;
  if (fields.line_text !== line || fields.permission_mode !== login.permissionMode
    || (fields.credential_ref ?? null) !== (credentialRef ?? null)) return undefined;
  const previousRoute = effectiveRouteOfLogin({ tiers: { value: fields.tier_value } });
  const currentRoute = effectiveRouteOfLogin({ tiers: { value } });
  if (previousRoute !== currentRoute) return undefined;
  return last.session_ref;
}

function workspaceForRound(
  task: TaskRow,
  rounds: readonly RunRow[],
  source: SnapshotSource | undefined,
  review: boolean,
  origin: RequestOrigin,
): SnapshotWorkspace {
  if (review || source === undefined || source.kind !== 'repo' || origin === 'external') {
    return buildSnapshotWorkspace({ taskId: task.id, projectId: task.project_id, source, review, origin });
  }
  let prevSameBinding: Snapshot | undefined;
  for (let i = rounds.length - 1; i >= 0; i -= 1) {
    try {
      const parsed = JSON.parse(rounds[i]!.snapshot_json) as Snapshot | null;
      if (parsed?.source?.kind === 'repo' && parsed.source.binding_key === source.binding_key) {
        prevSameBinding = parsed;
        break;
      }
    } catch {
      // Ignore malformed historical snapshots.
    }
  }
  if (prevSameBinding === undefined) {
    return buildSnapshotWorkspace({
      taskId: task.id,
      projectId: task.project_id,
      source,
      review: false,
      origin,
      legacyCheckout: false,
      generation: 0,
    });
  }
  if (prevSameBinding.workspace === undefined || prevSameBinding.workspace.mode === 'legacy_checkout') {
    return buildSnapshotWorkspace({
      taskId: task.id,
      projectId: task.project_id,
      source,
      review: false,
      origin,
      legacyCheckout: true,
      generation: 0,
    });
  }
  const expectedDomain = workspaceAuthDomainOf(task.project_id, origin);
  const prevGen = Number.isSafeInteger(prevSameBinding.workspace.generation) && prevSameBinding.workspace.generation >= 0
    ? prevSameBinding.workspace.generation
    : 0;
  const generation = prevSameBinding.workspace.auth_domain === expectedDomain ? prevGen : prevGen + 1;
  return buildSnapshotWorkspace({
    taskId: task.id,
    projectId: task.project_id,
    source,
    review: false,
    origin,
    legacyCheckout: false,
    generation,
  });
}

function resumableSession(
  rounds: RunRow[],
  login: Login,
  machine: Machine,
  executors: Executors,
  task: TaskRow,
  source: SnapshotSource | undefined,
  allRuns: readonly RunRow[],
  credentialRef: string | null,
  _report: ReturnType<Reported>,
  currentOrigin?: RequestOrigin,
  currentWorkspace?: SnapshotWorkspace,
): string | undefined {
  const last = rounds.at(-1);
  if (!last?.session_ref?.trim() || last.state !== 'ended' || !RESUMABLE_EXIT.includes(last.exit_kind ?? '')) return undefined;
  let previous: Snapshot;
  try { previous = JSON.parse(last.snapshot_json) as Snapshot; } catch { return undefined; }
  if (!previous) return undefined;
  if (!workspaceResumeCompatible(previous, currentWorkspace, currentOrigin)) {
    return undefined;
  }
  const fields: RunResumeFields = {
    machine_uid: runMachineUid(last),
    executor: previous.executor,
    source: previous.source,
    tier: previous.tier,
    tier_value: previous.tier_value,
    line_text: previous.line?.text,
    permission_mode: previous.permission_mode,
    credential_ref: previous.credential_ref ?? null,
  };
  return matchResumableFields(last, fields, failedResumeRefsOf(allRuns), login, machine, executors, task, source, credentialRef);
}

// §5.4: someone let this Task go on after a Run, and may have touched things since. Sending
// one back to work is the same situation from the other side: a person looked at what came
// back and would not take it, so the round that follows is told to check the site first
// rather than assume the round before it still holds.
function resumedAfterRun(changes: { action: string }[]): boolean {
  const lastRun = changes.findLastIndex(({ action }) => action === 'run.create');
  return lastRun >= 0 && changes.findLastIndex(({ action }) => action === 'task.resume' || action === 'task.rework') > lastRun;
}

// A lost round's bound inputs are never sent again (§4), so the next round is told
// what they were and that nobody knows whether they were acted on. So is the next round
// after one the quota ended halfway. A round no machine took is different: nothing of
// it ran, its inputs were not delivered and come again as pending, and the history says
// so instead of leaving it open.
function historyEntry(run: RunRow): unknown {
  const { inputs } = JSON.parse(run.snapshot_json) as Pick<Snapshot, 'inputs'>;
  const lost = workerNeverRan(run)
    ? { not_started: true, undelivered_inputs: inputs ?? [] }
    : run.exit_kind !== 'lost' && run.exit_kind !== 'quota' && run.exit_kind !== 'auth'
      && !(run.exit_kind === 'failed' && run.receipt_json === null)
    ? {}
    : neverStarted(run) ? { not_started: true, undelivered_inputs: inputs ?? [] } : { unconfirmed_inputs: inputs ?? [] };
  return {
    run_id: run.id,
    exit_kind: run.exit_kind,
    receipt: run.receipt_json === null ? null : (JSON.parse(run.receipt_json) as unknown),
    ended_at: run.ended_at,
    ...lost,
  };
}

export function createDispatcher(options: DispatcherOptions) {
  const { ledger, runner, logins, machines, executors } = options;
  const sweepIntervalMs = Math.max(1, options.intervalMs ?? 5000);
  const intervalMs = Math.min(5000, sweepIntervalMs);
  const graceMs = options.lostGraceMs;
  const now = options.now ?? Date.now;
  const log = options.log ?? ((line: string) => console.error(line));
  const stopping = new AbortController();
  const watchers = new Map<string, Promise<void>>();
  // Login id to when it was first found without a machine that takes work. In memory: a
  // restart starts the count again, as it does for everything it has not seen itself, so
  // one stretch that spans a restart can be told twice.
  const starved = new Map<string, { since: number; told: boolean; projects: Set<string | null> }>();
  // Runs that came away from a judgment still unknown, with the turn it happened at:
  // they go behind the candidates that have not had theirs.
  const passed = new Map<string, number>();
  // Deduplicate `task.execution_suspended` audit records while a task waits for isolation readiness.
  const suspendedReasons = new Map<string, string>();
  let turns = 0;

  function executionOriginForTask(task: TaskRow): RequestOrigin {
    const resolved = ledger.policy.resolveTaskPolicy(task.id).origin;
    return resolved === 'owner' || resolved === 'external' ? resolved : 'internal';
  }

  function defaultExecutionRequest(origin: RequestOrigin, sessionOrigin: RequestOrigin | null): ExecutionRequestSnapshot {
    if (origin === 'external') {
      return parseExecutionRequestSnapshot({
        origin: 'external',
        sessionOrigin,
        requestedCapabilities: ['read_query'],
        nativeReadonlyTools: false,
        hasTypedQueryFallback: true,
      });
    }
    return parseExecutionRequestSnapshot({
      origin,
      sessionOrigin,
      requestedCapabilities: ['read_query', 'filesystem_read', 'filesystem_write', 'subprocess_write'],
      nativeReadonlyTools: false,
      hasTypedQueryFallback: false,
    });
  }

  function buildTaskExecutionRequest(
    task: TaskRow,
    ctx: { origin?: RequestOrigin; sessionOrigin?: RequestOrigin | null; machine?: Machine; login?: Login; source?: SnapshotSource } = {},
  ): ExecutionRequestSnapshot {
    const origin = ctx.origin ?? executionOriginForTask(task);
    const sessionOrigin = ctx.sessionOrigin ?? null;
    const raw = options.executionRequestFor
      ? options.executionRequestFor(task, { origin, sessionOrigin, machine: ctx.machine, login: ctx.login, source: ctx.source })
      : defaultExecutionRequest(origin, sessionOrigin);
    return parseExecutionRequestSnapshot(raw);
  }

  function authorizeMachineForTask(
    task: TaskRow,
    machine: Machine,
    login: Login,
    source?: SnapshotSource,
  ): { request: ExecutionRequestSnapshot; auth: ExecutionAuthorization } {
    const request = buildTaskExecutionRequest(task, { machine, login, source });
    const auth = authorizeNodeExecution({
      request,
      nodeId: machine.nodeId,
      capabilities: options.reportedIsolation?.(machine.id) ?? null,
      trust: machine.externalIsolationTrust ?? null,
      adapterIsolation: executors[login.executor]?.isolation ?? null,
      now,
    });
    return { request, auth };
  }
  const lastProject = new Map<number, string | null>();
  let launchesSinceOldest = 0;
  let lastScanAt = now();
  let sweeping: Promise<void> | undefined;
  let lastSweepAt = -Infinity;

  function follow(run: RunRow): void {
    if (watchers.has(run.id)) return;
    const { watchIntervalMs: pollMs } = options;
    const watching = runner
      .watch(run, { signal: stopping.signal, ...(pollMs === undefined ? {} : { intervalMs: pollMs }) })
      .catch((err: unknown) => log(`Run ${run.id} 跟踪中止：${String(err)}`))
      .finally(() => watchers.delete(run.id));
    watchers.set(run.id, watching);
  }

  // `task` is the Task as this dispatch read it, once: its permission chose the machine and
  // chooses the session and the snapshot's access here, and is never read again in between —
  // the role may change while a machine is being asked. createRun checks it still holds and
  // refuses the round otherwise; the Task stays queued and the next round places it afresh.
  async function prepare(
    task: TaskRow,
    login: Login,
    machine: Machine,
    runs: RunRow[],
    source: SnapshotSource | undefined,
    isolation?: { executionRequest: ExecutionRequestSnapshot; isolationProfile: IsolatedLaunchProfile | null },
  ): Promise<Snapshot> {
    // What the previous round left is what the last round that ran left.
    const rounds = runs.filter((run) => !neverStarted(run) && !workerNeverRan(run));
    const independent = task.review_of_json !== null;
    const origin = isolation?.executionRequest.origin ?? executionOriginForTask(task);
    // The name a round's skill sections say the project by (§4.1). A Task of no project is given
    // only the global skills.
    const project = task.project_id === null ? null : ledger.getProject(task.project_id);
    const executorReport = reportOf(machine, login.executor);
    const workspace = workspaceForRound(task, rounds, source, independent, origin);
    const sessionRef = independent || origin === 'external' || ledger.earlyFailoverPlacement(task) !== undefined || slotOf(login, task) === 'off'
      ? undefined
      : resumableSession(rounds, login, machine, executors, task, source, runs, ledger.accountCredentialRef(login.id), executorReport, origin, workspace);
    const last = rounds.at(-1);
    const resumedDefinitionChanged = sessionRef !== undefined && last !== undefined && last.task_revision !== task.revision;
    const left = last?.exit_kind;
    const checkSite: CheckSite | undefined = left === 'lost' || left === 'quota' || left === 'auth'
      ? left
      : resumedAfterRun(ledger.listChanges({ taskId: task.id })) ? 'resumed' : undefined;
    const projectFiles: SnapshotProjectFileInput[] = [];
    if (task.project_id !== null && options.dataDir) {
      const maxFiles = Math.max(1, Math.floor(options.maxProjectFiles?.() ?? DEFAULT_TASK_PROJECT_FILES_LIMIT));
      const maxBytes = Math.max(1, Math.floor(options.maxProjectFilesMb?.() ?? DEFAULT_TASK_PROJECT_FILES_MB_LIMIT)) * 1024 * 1024;
      const fileIds = extractProjectFileIds(task.scope).slice(0, maxFiles);
      if (fileIds.length > 0) {
        const rowsById = new Map(
          ledger.listProjectFilesByIds(task.project_id, fileIds).map((row) => [row.id, row]),
        );
        let totalBytes = 0;
        for (const fileId of fileIds) {
          const file = rowsById.get(fileId);
          if (!file) {
            log(`任务 ${task.id} 引用的项目文件 ${fileId} 已不存在，跳过写入快照`);
            continue;
          }
          let bytes: Buffer | null = null;
          try {
            bytes = readProjectFileBytes(options.dataDir, task.project_id, file.id);
          } catch (err) {
            log(`任务 ${task.id} 读取项目文件 ${file.id} 失败，跳过：${String(err)}`);
            continue;
          }
          if (bytes === null) {
            log(`任务 ${task.id} 引用的项目文件 ${file.id} 磁盘缺失，跳过写入快照`);
            continue;
          }
          if (totalBytes + bytes.length > maxBytes) {
            log(`任务 ${task.id} 附带的项目文件超出 ${maxBytes} 字节上限，跳过 ${file.name}`);
            continue;
          }
          totalBytes += bytes.length;
          projectFiles.push(
            isTextFileMime(file.mime) && isUtf8(bytes)
              ? { id: file.id, name: file.name, mime: file.mime, text: bytes.toString('utf8'), bytes: bytes.length }
              : { id: file.id, name: file.name, mime: file.mime, data: bytes, bytes: bytes.length },
          );
        }
      }
    }
    const wikiVaults = task.project_id === null || independent
      ? []
      : ledger.wiki.listProjectVaults(task.project_id)
          .filter((v) => v.effective_commit !== null)
          .map((v) => ({
            vault_id: v.id,
            name: v.name,
            commit: v.effective_commit!,
            ...(v.effective_path_prefixes.length > 0 ? { path_prefixes: v.effective_path_prefixes } : {}),
          }));
    const lead = task.lead_id ? ledger.findLead(task.lead_id) : undefined;
    const limits = options.wikiLimits();
    // The Wiki input this round is fitted to, frozen at the commits the project's grants name
    // (service/wiki-brief.ts). A Task with no project reads no Wiki of its own, and a review round
    // reads the file it was bound to instead.
    const wiki = task.project_id === null || independent
      ? undefined
      : await fitWikiForRound(ledger.wiki, {
          projectId: task.project_id,
          machineId: machine.id,
          // The lead's own path prefixes order the reading; the vault's grant decides what is read.
          pathPrefixes: lead?.wiki_prefixes ?? [],
        }, limits,
        // The Runner mounts the Wiki MCP on a project's round (runner/runner.ts, `wantsKnowledgeMcp`),
        // so a page can be read there and the brief carries the resident bodies and the catalog.
        true);
    const skills = fitSkillsForRound({
      entries: ledger.applicableSkills(task.project_id, machine.id),
      projectName: project?.name ?? '',
      nativeSlugs: nativeSkillSlugs(options.reportedSkills?.(machine.id), login.executor, login.machine === undefined && login.poolId === undefined),
      limits,
      taken: {
        briefBytes: bytesOf(wiki?.sections ?? ''),
        snapshotBytes: (wiki?.files ?? []).reduce((sum, file) => sum + bytesOf(file.text), 0),
      },
    });
    return prepareSnapshot(task, login, executors, {
      history: runs.map(historyEntry),
      ...(wiki ? { wiki } : {}),
      skills,
      ...(sessionRef ? { sessionRef } : {}),
      ...(resumedDefinitionChanged ? { resumedDefinitionChanged: true } : {}),
      timeoutMs: ledger.taskTimeoutMs(task.id) ?? login.timeoutMs ?? options.runTimeoutMs(),
      ...(options.modelIdleTimeoutMs ? { modelIdleTimeoutMs: options.modelIdleTimeoutMs() } : {}),
      ...(checkSite ? { checkSite } : {}),
      ...(source ? { source } : {}),
      // What the machine said of the executor: its version, which what a round is promised turns
      // on, and its own configuration there, which the snapshot records.
      executorReport,
      // The platform's way of spawning a machine, to a Task that has had a quota for one.
      // External isolated runs never receive host spawn/invite capabilities.
      spawn: origin === 'external' ? false : ledger.hadInvite(task.id),
      ...(projectFiles.length > 0 ? { projectFiles } : {}),
      ...(wikiVaults.length > 0 ? { wikiVaults } : {}),
      ...(isolation ? { executionRequest: isolation.executionRequest, isolationProfile: isolation.isolationProfile } : {}),
      workspace,
    });
  }

  // The login has no machine that takes work: it joins, or stays in, the record of
  // logins short of machines, and the owner is told once that has lasted a whole grace
  // period. That is waiting for capacity, not an error to retry.
  function shortOfMachines(login: Login, task: TaskRow): void {
    const waiting = starved.get(login.id) ?? { since: now(), told: false, projects: new Set<string | null>() };
    waiting.projects.add(task.project_id);
    starved.set(login.id, waiting);
    if (!waiting.told && now() - waiting.since >= graceMs()) {
      options.onNoMachine?.(login.id, new Date(waiting.since).toISOString());
      waiting.told = true;
    }
  }

  // The machines a login's new work may go to: an account's, any the project allows; a
  // machine's own login, its machine. The project's own identity narrows a spawned machine
  // to its quota's project; and one that is draining, or says it cannot run this executor,
  // is not offered new work. Both are about where new work goes, never about
  // where a Run already is: the Runner judges a Run on a draining machine by the same rules
  // as any other.
  function parseTargetLabels(raw: string | null | undefined): string[] {
    if (!raw) return [];
    try {
      const parsed = JSON.parse(raw) as unknown;
      return Array.isArray(parsed) ? parsed.filter((v): v is string => typeof v === 'string') : [];
    } catch {
      return [];
    }
  }

  function machineFitsTaskPool(machine: Machine, task: TaskRow): boolean {
    if (machine.poolId !== undefined) {
      const pool = ledger.nodePools?.getPool(machine.poolId);
      if (!pool || !poolAllowedForProject(pool, task.project_id)) return false;
    }
    if (task.pool_id) {
      if (machine.poolId !== task.pool_id) return false;
      const requiredLabels = parseTargetLabels(task.target_labels_json);
      if (!matchesLabels(machine.labels, requiredLabels)) return false;
    }
    return true;
  }

  function offeredMachines(login: Login, task: TaskRow,requireOutput=true): Machine[] {
    const range = ledger.machineRange(task);
    if ('conflict' in range) return [];
    const pin = pinOf(task);
    const fix = fixOf(task, pin);
    if (fix.kind === 'gone') return [];
    // A folder source names its machine outright: the project's allowed machines do not
    // narrow it (docs/design/code-sources.md §2). A repository source prefers the machine its
    // first round ran on so its checkout is reused when available, and falls back to any other
    // eligible machine if the original machine is offline or gone.
    const candidates = (() => {
      if (fix.kind === 'machine') {
        const allowed = fix.from === 'folder' ? [] : range.allowed;
        const scopeProject = fix.from === 'folder' ? (task.project_id ?? undefined) : range.projectId;
        return [fix.machine].filter((machine) => machineAllowed(machine, login, allowed, scopeProject));
      }
      const all = eligibleMachines(login, range.allowed, machines, range.projectId);
      if (fix.kind === 'prefer') {
        const idx = all.findIndex((machine) => machine.id === fix.machine.id && machine.uid === fix.machine.uid);
        if (idx > 0) return [all[idx]!, ...all.slice(0, idx), ...all.slice(idx + 1)];
      }
      return all;
    })();
    const failover = ledger.earlyFailoverPlacement(task);
    const scoped = candidates.filter((machine) => machineFitsTaskPool(machine, task)
      && (!failover || (failover.poolId === (machine.poolId ?? null) && !failover.excludeMachineUids?.includes(machine.uid!))));
    return scoped
      .filter(machine => task.review_of_json === null || (options.supportsIndependentReview?.(machine.id) ?? true))
      .filter(machine=>!requireOutput||options.outputReady?.(machine.id)===true)
      .filter((machine) => machine.drainAt === undefined && ledger.computeAcceptsDispatch(machine) && (!machine.ephemeral || (options.capable?.(machine.id, login.executor) ?? true)));
  }

  // What a machine said of an executor, or null when it has said nothing yet.
  const reportOf = (machine: Machine, executor: string) => options.reported?.(machine.id, executor) ?? null;

  // The source a Task's rounds are pinned to (docs/design/code-sources.md §1): its own pin. A
  // review inherited the pin of the Task it reviews when it was made, and it is frozen with the
  // binding (the reviewed commit) from then on. Reading the reviewed Task's pin here instead —
  // as this once did — would move an old review to wherever the author Task was repinned
  // afterwards, while its binding still names the commit of the old place: a round that runs
  // wrong cannot be corrected by a later settlement (§8.11).
  const pinOf = (task: TaskRow): TaskSource | null => ledger.taskSource(task.id);
  const machineOfUid = (uid: string): Machine | undefined => machines.list().find((each) => each.uid === uid);
  // A source as the owner reads it, for a stop reason.
  const pinText = (pin: TaskSource): string => sourceLabel(pin.pinned, pin.pinned.kind === 'folder' ? machineOfUid(pin.pinned.machine_uid)?.id : undefined);
  // Where a Task's rounds are fixed or preferred: a folder source or task.machine_id requires
  // its own machine; a repository source prefers the machine its first round ran on and falls
  // back cleanly to any eligible machine if the original machine is gone.
  type Fix =
    | { kind: 'none' }
    | { kind: 'machine'; machine: Machine; from: 'folder' | 'task' }
    | { kind: 'prefer'; machine: Machine }
    | { kind: 'gone'; why: string };
  const fixOf = (task: TaskRow, pin: TaskSource | null): Fix => {
    let folderMachine: Machine | undefined;
    if (pin?.pinned.kind === 'folder') {
      folderMachine = machineOfUid(pin.pinned.machine_uid);
      if (folderMachine === undefined || folderMachine.leftAt !== undefined) {
        return { kind: 'gone', why: `任务钉的来源里那台机器已经不在了：${pinText(pin)}。改派到别的来源，或者放弃这个任务` };
      }
    }
    if (task.machine_id !== null) {
      const target = machines.list().find((each) => each.id === task.machine_id && each.leftAt === undefined);
      if (target === undefined) {
        return { kind: 'gone', why: `任务指定的目标机器 ${task.machine_id} 已不存在或已注销：改派到别的机器，或者取消指定机器` };
      }
      if (folderMachine !== undefined && folderMachine.uid !== target.uid) {
        return { kind: 'gone', why: `任务指定的目标机器 ${target.id} 与代码来源 ${pinText(pin!)} 所在机器 ${folderMachine.id} 冲突：传 source: null 使用默认任务目录，或改派目标机器` };
      }
      return { kind: 'machine', machine: target, from: folderMachine ? 'folder' : 'task' };
    }
    if (folderMachine !== undefined) return { kind: 'machine', machine: folderMachine, from: 'folder' };
    if (task.prefer_machine_id) {
      const preferred = machines.list().find((each) =>
        each.id === task.prefer_machine_id
        && each.leftAt === undefined
        && each.drainAt === undefined
        && (!task.pool_id || each.poolId === task.pool_id));
      if (preferred !== undefined) return { kind: 'prefer', machine: preferred };
    }
    if (pin === null) return { kind: 'none' };
    // Whether a round worked on the very source binding the Task is pinned to now (shared/sources.ts
    // bindingKey): read only lightweight run metadata plus targeted JSON extracts — never `snapshot_json`.
    const candidateRuns = ledger.listRunsMeta(task.id).filter((run) =>
      run.machine_id !== null && !neverStarted(run) && !workerNeverRan(run),
    );
    if (candidateRuns.length === 0) return { kind: 'none' };
    const bindings = ledger.runSourceBindings(candidateRuns.map((run) => run.id));
    const expectedBindingKey = bindingKey(pin.pinned);
    const first = candidateRuns.find((run) => bindings.get(run.id)?.binding_key === expectedBindingKey);
    if (first === undefined) return { kind: 'none' };
    const firstUid = bindings.get(first.id)?.machine_uid;
    if (firstUid === undefined) return { kind: 'none' };
    const machine = machines.list().find((each) =>
      each.uid === firstUid && first.machine_id === each.id && first.node_id !== null && first.node_id === each.nodeId,
    );
    return machine === undefined || machine.leftAt !== undefined
      ? { kind: 'none' }
      : { kind: 'prefer', machine };
  };
  // Why a Task's pinned source or target machine stops it before any machine is asked: its source
  // is no longer in the project's list, the migration left it waiting for a machine, the pinned
  // machine is gone/disallowed, or the pinned login belongs to a different machine.
  const sourceStop = (task: TaskRow, pin: TaskSource | null, range: ReturnType<Ledger['machineRange']>): string | undefined => {
    if (task.pool_id) {
      const pool = ledger.nodePools?.getPool(task.pool_id);
      if (!pool) return `任务指定的算力池不存在：${task.pool_id}，请改派目标算力池或取消指定`;
      if (!poolAllowedForProject(pool, task.project_id)) {
        return `算力池 ${pool.id} 不允许本项目使用：改派其他算力池，或在机器页放开该池的项目授权`;
      }
    }
    if (pin !== null) {
      const refused = ledger.sourceRefusal({ id: task.id, project_id: task.project_id, source_json: JSON.stringify(pin) });
      if (refused !== undefined) return refused;
    }
    const fix = fixOf(task, pin);
    if (fix.kind === 'gone') return fix.why;
    if (fix.kind === 'machine') {
      if (fix.from === 'task' && !('conflict' in range)) {
        const poolOk = fix.machine.poolId !== undefined && (() => {
          const pool = ledger.nodePools?.getPool(fix.machine.poolId!);
          return pool !== undefined && poolAllowedForProject(pool, range.projectId);
        })();
        const allowed = poolOk || range.allowed.length === 0 || range.allowed.includes(fix.machine.id);
        const scopedOk = fix.machine.scope === undefined || fix.machine.scope.project_id === range.projectId;
        if (!allowed || !scopedOk) {
          return `任务指定的目标机器 ${fix.machine.id} 不在项目允许的机器范围内：改派到允许的机器，或调整项目允许的机器`;
        }
      }
      if (task.login_id !== null) {
        const pinnedLogin = logins.get(task.login_id);
        if (pinnedLogin?.machine !== undefined && pinnedLogin.machine !== fix.machine.id) {
          return `指定的登录 ${pinnedLogin.name} 只能在机器 ${pinnedLogin.machine} 上跑，与任务固定机器 ${fix.machine.id} 冲突：改钉托管账号 / ${fix.machine.id} 上的登录，或改派目标机器/代码来源`;
        }
      }
    }
    return undefined;
  };
  // The source one round is told about: the pin as it stands, and the commit a review is
  // checked out at (the reviewed round's own). A first repository round names no commit: the
  // machine clones and works on the branch as it is.
  const snapshotSourceFor = (task: TaskRow, pin: TaskSource | null): SnapshotSource | undefined => {
    if (pin === null) return undefined;
    const source = snapshotSourceOf(pin.pinned);
    if (source.kind !== 'repo') return source;
    const commit = parseReviewOf(task.review_of_json ?? null)?.reviewed?.commit;
    return commit === undefined ? source : { ...source, commit };
  };

  // A machine for the login that answers now, or nothing, in which case the Task stays
  // where it is and later rounds ask again. A machine's own login goes only where that
  // machine still reports itself signed in; an account's token goes with the round.
  function fittingMachines(login: Login, task: TaskRow, requireOutput = true, managedFetch = needsManagedFetch(task)): Machine[] {
    const declarations = executors[login.executor];
    const localLogin = login.machine !== undefined || login.poolId !== undefined;
    const source = snapshotSourceFor(task, pinOf(task));
    const preReq = buildTaskExecutionRequest(task, { login, source });
    const needsIsolatedNode = preReq.origin === 'external' && preReq.nativeReadonlyTools === true;
    return offeredMachines(login, task, requireOutput)
      .filter((machine) => options.connected?.(machine.id) !== false)
      .filter(machine => !managedFetch || options.supportsGitHubHttpsFetch?.(machine.id))
      .filter((machine) => fitsHere(reportOf(machine, login.executor), {
        ...(!localLogin ? { account: true } : {}),
      }, declarations))
      .filter((machine) => !localLogin || (ownLoginHere(reportOf(machine, login.executor)) && !options.signingIn?.(machine.id, login.executor)))
      .filter((machine) => !needsIsolatedNode || authorizeMachineForTask(task, machine, login, source).auth.decision === 'isolated_native_readonly');
  }

  function needsManagedFetch(task: TaskRow): boolean {
    return requiresGitHubHttpsFetch(pinOf(task)?.pinned) && options.hasGitHubToken?.() === true;
  }

  function sourceFailoverAvailable(task: TaskRow, loginId: string, poolId: string, failedMachineUid: string): boolean {
    const login = candidatesOf(task).find(candidate => candidate.id === loginId);
    return login !== undefined && fittingMachines(login, task).some(machine =>
      machine.poolId === poolId && machine.uid !== failedMachineUid && options.connected?.(machine.id) === true
      && options.refusedProtocol?.(machine.id) !== true);
  }

  async function machineFor(login: Login, task: TaskRow, forContinuation = false): Promise<Machine | undefined> {
    const offered = fittingMachines(login, task);
    const fix = fixOf(task, pinOf(task));
    const machine = fix.kind === 'prefer' && offered[0]?.uid === fix.machine.uid
      ? await runner.findMachine(login, offered, forContinuation, undefined, undefined, true)
      : await runner.findMachine(login, offered, forContinuation);
    // A Task fixed to one machine (a folder source, or a repository's later rounds) waits for
    // that machine; the owner already knows which one it is, so no login is reported short.
    if (!machine && fix.kind !== 'machine') shortOfMachines(login, task);
    return machine;
  }

  // §1.3: a spawned machine's ending, one fact at a time. Its quota's task ended, or its
  // instance was reported destroyed: it stops taking new work. Nothing of its runs any more
  // and none of its rounds ended unread: its evidence is all in. Idle and drained: told to
  // go, it leaves by itself; or, when its instance is already reported gone, its
  // registration ends here — there is nobody left to tell. Revoking the quota is not one of
  // these: that stops materials, not machines (nodes.md §9). What became of the instance is
  // never decided here — only the creating skill can say.
  const told = new Map<string, number>();
  function retireEphemeral(): void {
    const registered = ledger.ephemeralMachines();
    for (const id of told.keys()) if (!registered.some(({ machine }) => machine.id === id)) told.delete(id);
    if (registered.length === 0) return;
    const roundsMap = typeof ledger.roundsByMachine === 'function' ? ledger.roundsByMachine() : undefined;
    for (const { machine, invite } of registered) {
      // Pool nodes are never auto-drained by Host on a timer or single-task completion;
      // they drain only on explicit retirement (`drainAt`) or destruction confirmation.
      const isPoolNode = machine.poolId !== undefined;
      const task = invite === undefined ? undefined : ledger.getTask(invite.task_id);
      const over = isPoolNode
        ? (machine.drainAt !== undefined || machine.destroyedAt !== undefined)
        : (task === undefined || task.state === 'done' || task.state === 'abandoned' || machine.destroyedAt !== undefined);
      if (machine.drainAt === undefined) {
        if (!over) continue;
        ledger.drainMachine(machine.id, DISPATCHER);
      }
      const rounds = roundsMap ? (roundsMap.get(machine.id) ?? { active: 0, unread: 0 }) : ledger.roundsOn(machine.id);
      if (rounds.active > 0) continue;
      if (rounds.unread === 0 && machine.evidenceAt === undefined) ledger.confirmMachineEvidence(machine.id, DISPATCHER);
      // A registration that already ended (revoked, or left) had only its evidence to come.
      if (machine.leftAt !== undefined) continue;
      if (machine.destroyedAt !== undefined) {
        ledger.leaveMachine(machine.id, 'destroyed', DISPATCHER);
        continue;
      }
      // Told once, and again only after a while: the client leaves right after it answers,
      // and one that died before leaving is told again when it is back.
      const last = told.get(machine.id);
      const retireRetryMs = Math.max(1000, options.retireRetryMs?.() ?? DEFAULT_RETIRE_AGAIN_MS);
      if (options.retire === undefined || (last !== undefined && now() - last < retireRetryMs)) continue;
      told.set(machine.id, now());
      options.retire(machine.id)
        .then((sent) => { if (!sent) told.delete(machine.id); })
        .catch((err: unknown) => {
          told.delete(machine.id);
          log(`让临时机器 ${machine.id} 自己注销没成（它不在，或没答）：${String(err)}`);
        });
    }
  }

  // Whether a Run may still be created or judged gone. Asked again after every wait on a
  // machine: a stop, a pause, degraded mode or an inventory may have begun meanwhile.
  const sending = (): boolean => !stopping.signal.aborted && ledger.dispatchConditions().canDispatch;

  const picking = (preferExecutor?: string, at = now()) => ({
    now: at,
    lead: options.frontLead(),
    warnAt: options.usageWarnAt(),
    ...(preferExecutor === undefined ? {} : { preferExecutor }),
  });

  // The executor a Task asks to try first, as it stored it (docs/design/roles-and-tiers.md):
  // a soft preference the pick drops in silence when nothing in the winning slot matches.
  const preferredExecutorOf = (task: Pick<TaskRow, 'prefer_json'>): string | undefined =>
    parseTaskPrefer(task.prefer_json)?.executor;

  // Logical-account priority slots for this task's tier: project-level slot override first,
  // legacy linear project dispatch_order falls back to linear mode, otherwise global slots.
  function tierSlotsFor(task: Pick<TaskRow, 'tier' | 'project_id'>): TierDispatchSlots | undefined {
    const tier = task.tier;
    return tier === null ? undefined : ledger.taskDispatchPolicy(tier, task.project_id).slots;
  }

  function slotOf(login: Login, task: TaskRow) {
    const slots = tierSlotsFor(task);
    if (!slots) return undefined;
    const states = ledger.loginStates();
    return matchDispatchSlot(login, slots, logins.list(), id => states.get(id)?.identity, task.tier,
      task.tier ? resolveTier(task.tier, login)?.value : undefined).slot;
  }

  // The logins a Task may run as, in the tier's order (project override -> global default).
  // When a Task is fixed to one machine (folder source or task.machine_id), machine-local logins
  // belonging to other machines can never run it and are excluded up front.
  const allowedOf = (task: TaskRow): string[] => ledger.loginPool(task).ids;
  function compatibleWithFix(task: TaskRow, list: Login[]): Login[] {
    let filtered = list;
    if (task.pool_id) {
      filtered = filtered.filter((login) => {
        if (login.poolId !== undefined) return login.poolId === task.pool_id;
        if (login.machine !== undefined) {
          const m = machines.get(login.machine);
          return m !== undefined && m.poolId === task.pool_id;
        }
        return true;
      });
    }
    const fix = fixOf(task, pinOf(task));
    if (fix.kind !== 'machine') return filtered;
    return filtered.filter((login) =>
      (login.machine === undefined || login.machine === fix.machine.id)
      && (login.poolId === undefined || login.poolId === fix.machine.poolId));
  }
  function candidatesOf(task: TaskRow): Login[] {
    return compatibleWithFix(task, taskCandidates(ledger, logins, task));
  }
  // A review's fallback: logins of the executors that wrote its product (including a pinned
  // writer login when explicitly requested).
  function fallbackOf(task: TaskRow): Login[] {
    if (task.review_of_json !== null) return [];
    if (task.login_id !== null) {
      const writers = excludedExecutors(task);
      const pinned = logins.get(task.login_id);
      if (pinned && writers.includes(pinned.executor)) {
        return compatibleWithFix(task, [pinned]);
      }
      return [];
    }
    const raw = compatibleWithFix(task, sameExecutorReviewers(task, allowedOf(task), logins, ledger.loginOrder(task.tier, task.project_id)));
    return raw.filter(login => slotOf(login, task) !== 'off');
  }

  // Those logins as they stand now: what runs on each, whether it rests, how much of
  // its quota is used. `without` are logins known to have no machine that answers;
  // `except` is a Run not to count, for the Task that waits to go on in its place.
  function standing(task: TaskRow, candidates: readonly Login[], without: ReadonlySet<string>, except?: string, at = now()) {
    return loginStandings(ledger, logins, candidates, task.project_id, at, task.tier, tierSlotsFor(task), except)
      .map(row => ({ ...row, noMachine: without.has(row.id) || (task.login_id === null && row.match.slot === 'off') }));
  }

  // The groups a Task's next Run is tried in, in order (roles-and-tiers.md). A review's
  // group order asks the ledger which executors have already reviewed this product; a pin has
  // one group, its login, so no preference or spread narrows it.
  function groupsOf(task: TaskRow, candidates: readonly Login[]): PlacementGroup[] {
    const reviewed = task.login_id !== null || task.review_of_json === null ? [] : ledger.spreadExecutorsOf(task);
    return placementGroups(task, candidates, reviewed);
  }

  function resumableAffinity(task: TaskRow, candidates: readonly Login[]): { login: Login; machine: Machine } | undefined {
    if (task.review_of_json !== null || ledger.earlyFailoverPlacement(task) || executionOriginForTask(task) === 'external') return undefined;
    const runs = ledger.listRunsMeta(task.id);
    if (runs.length === 0) return undefined;
    const rounds = runs.filter((run) => !neverStarted(run) && !workerNeverRan(run));
    const last = rounds.at(-1);
    if (!last?.login_id || !last.session_ref?.trim() || last.state !== 'ended' || !RESUMABLE_EXIT.includes(last.exit_kind ?? '')) return undefined;
    const login = candidates.find((candidate) => candidate.id === last.login_id);
    if (!login || executors[login.executor]?.resumable !== true) return undefined;
    const matchingMachines = machines.list().filter((each) =>
      last.machine_id === each.id && last.node_id !== null && last.node_id === each.nodeId,
    );
    if (matchingMachines.length === 0) return undefined;
    const fields = ledger.runResumeFields(last.id);
    if (!fields?.machine_uid) return undefined;
    const machine = matchingMachines.find((each) => each.uid === fields.machine_uid);
    if (!machine) return undefined;
    const failedIds = runs.filter(isFailedResumeRun).map((run) => run.id);
    const failedRefs = failedIds.length === 0
      ? new Set<string>()
      : new Set(ledger.runSnapshotSessionRefs(failedIds).values());
    const ref = matchResumableFields(
      last,
      fields,
      failedRefs,
      login,
      machine,
      executors,
      task,
      snapshotSourceFor(task, pinOf(task)),
      ledger.accountCredentialRef(login.id),
    );
    return ref ? { login, machine } : undefined;
  }

  // Both the prediction and the probe loop ask this read-only question. A probe can
  // invalidate its answer; only createRun records a placement.
  function nextChoice(task: TaskRow, candidates: readonly Login[], statuses: ReturnType<typeof standing>,
    at: number, tryAffinity = true, grouped = true) {
    const pick = picking(preferredExecutorOf(task), at);
    const groups = grouped ? groupsOf(task, candidates) : [{ logins: candidates, placedBy: 'order' as const }];
    const byId = new Map(statuses.map(row => [row.id, row]));
    for (const group of groups) {
      const pool = group.logins.map(login => byId.get(login.id)!);
      const choice = pickLogin(pool, pick);
      if ('wait' in choice) continue;
      const winner = byId.get(choice.pick)!;
      const affinity = tryAffinity && grouped ? resumableAffinity(task, group.logins) : undefined;
      if (affinity) {
        const previous = byId.get(affinity.login.id)!;
        const preferredWins = pick.preferExecutor !== undefined && winner.executor === pick.preferExecutor && previous.executor !== pick.preferExecutor;
        const priorityWins = task.login_id === null && !nearQuotaLimit(winner, pick.warnAt) && (nearQuotaLimit(previous, pick.warnAt) || (winner.slot === 1 && previous.slot !== 1));
        if (previous.match.slot !== 'off' && usable(previous, at) && !preferredWins && !priorityWins) {
          const machine = fittingMachines(affinity.login, task).find(m => m.id === affinity.machine.id && m.uid === affinity.machine.uid);
          if (machine) return { login: affinity.login, placedBy: group.placedBy, affinity: machine };
        }
      }
      return { login: winner.login, placedBy: group.placedBy, affinity: undefined };
    }
    return undefined;
  }

  async function placeFor(
    task: TaskRow, candidates: readonly Login[], without: Set<string>, forContinuation = false, except?: string, grouped = true,
  ): Promise<{ login: Login; machine: Machine; placedBy: PlacedBy } | undefined> {
    let tryAffinity = true;
    for (;;) {
      const at = now();
      const choice = nextChoice(task, candidates, standing(task, candidates, without, except, at), at, tryAffinity, grouped);
      if (!choice) return undefined;
      const { login, affinity, placedBy } = choice;
      const machine = affinity
        ? await runner.findMachine(login, [affinity], forContinuation, undefined, undefined, true)
        : await machineFor(login, task, forContinuation);
      if (affinity) tryAffinity = false;
      if (!machine) {
        if (!affinity) without.add(login.id);
        continue;
      }
      if (affinity && resumableAffinity(task, candidates)?.machine.uid !== machine.uid) continue;
      const [after] = standing(task, [login], without, except);
      if (usable(after!, now())) return { login, machine, placedBy };
    }
  }

  // Every non-writer reviewer must be genuinely unavailable (offline/resting/missing_credential/rejected)
  // before falling back to sameExecutorReviewers. If any non-writer reviewer is merely busy
  // (outReason === undefined), return undefined so the review waits for an independent reviewer.
  function othersOut(task: TaskRow, candidates: readonly Login[], without: ReadonlySet<string>, except?: string): string[] | undefined {
    const at = now();
    const statuses = standing(task, candidates, without, except);
    const reasons: string[] = [];
    for (const candidate of statuses) {
      const reason = outReason(candidate, at);
      if (reason === undefined) return undefined;
      const name = logins.get(candidate.id)?.name ?? candidate.id;
      reasons.push(otherOutText(
        name, reason,
        candidate.restUntil === undefined ? undefined : new Date(candidate.restUntil).toISOString(), new Date(at),
      ));
    }
    return reasons;
  }

  // The logins a Task's next Run is picked from: its own, and for a review whose other
  // executors have no usable/busy login left, those of the executors that wrote its product as well.
  function poolOf(task: TaskRow, without: ReadonlySet<string>, except?: string): Login[] {
    const candidates = candidatesOf(task);
    const fallback = fallbackOf(task);
    return fallback.length > 0 && othersOut(task, candidates, without, except) !== undefined ? [...candidates, ...fallback] : candidates;
  }

  // Where a Task's next Run goes. Prefers non-writer logins; falls back to same-executor reviewers
  // ONLY when every non-writer reviewer is genuinely unavailable (never when merely busy).
  async function placeTask(
    task: TaskRow, candidates: readonly Login[], without: Set<string>, forContinuation = false, except?: string,
  ): Promise<{ login: Login; machine: Machine; placedBy: PlacedBy; sameExecutor?: SameExecutor } | undefined> {
    const place = candidates.length === 0 ? undefined : await placeFor(task, candidates, without, forContinuation, except);
    if (place) return place;
    const fallback = fallbackOf(task);
    if (fallback.length === 0) return undefined;
    const out = othersOut(task, candidates, without, except);
    if (out === undefined) return undefined;
    const second = await placeFor(task, fallback, without, forContinuation, except, false);
    if (!second) return undefined;
    return { ...second, placedBy: 'same_executor', sameExecutor: { executor: second.login.executor, reason: sameExecutorText(second.login.executor, out) } };
  }

  // §4: a Run out of contact past the grace period is judged at the moment its
  // continuation could be sent, so only when a machine is there to send it to. One a
  // round: the judgment is a last probe of a machine that has not been answering. A
  // candidate still unknown after its turn goes behind the others, so that one Run
  // nothing can be said about does not keep the rest from theirs.
  async function continueLost(): Promise<void> {
    const candidates = runner.lostCandidates();
    for (const id of passed.keys()) if (!candidates.some((run) => run.id === id)) passed.delete(id);
    candidates.sort((a, b) => (passed.get(a.id) ?? 0) - (passed.get(b.id) ?? 0));
    for (const run of candidates) {
      // Somewhere the continuation could go: a login of the Task that can take a Run,
      // not counting the one being judged, with a machine that answers now. Asked for
      // each candidate afresh: the judgment is final, and so is what it is made on.
      const task = ledger.getTask(run.task_id);
      // A paused project or paused lead starts nothing new (project-sessions §5): the old round is
      // left as it is, judged and continued once resumed.
      if (ledger.scopePaused(task.project_id, task.lead_id ?? null)) continue;
      if (!(await placeTask(task, candidatesOf(task), new Set(), true, run.id))) continue;
      if (!sending()) return;
      try {
        const verdict = await runner.presume(run, sending);
        log(`Run ${run.id} 失联超过宽限期，接续前再核实一次：${verdict}`);
      } catch (err) {
        log(`Run ${run.id} 接续前的核实出错：${String(err)}`);
      }
      if (ledger.getRun(run.id).state === 'unknown') passed.set(run.id, (turns += 1));
      return;
    }
  }

  // The logins known to have no machine that answers for this Task's project.
  const starvedFor = (task: TaskRow): Set<string> =>
    new Set([...starved].filter(([, wait]) => wait.projects.has(task.project_id)).map(([id]) => id));

  // Logins with work that needs a machine: a queued Task, or a Run waiting to be
  // judged so that its Task can go on.
  function loginsWithWork(): Map<string, Set<string | null>> {
    const waiting = runner.lostCandidates().map((run) => ledger.getTask(run.task_id));
    const wanted = new Map<string, Set<string | null>>();
    for (const task of [...ledger.queuedTasks(), ...waiting]) for (const {id} of poolOf(task, starvedFor(task))) {
      const projects = wanted.get(id) ?? new Set<string | null>();
      projects.add(task.project_id);
      wanted.set(id, projects);
    }
    return wanted;
  }

  // Creates the Run a prepared Round goes into, and starts it. Whatever launch did, the
  // Run exists from here on and only the watcher can resolve it.
  async function createAndLaunch(
    task: TaskRow, login: Login, machine: Machine, snapshot: Snapshot, sameExecutor: SameExecutor | undefined,
    placedBy: PlacedBy, dispatchVersion: string, loginVersion: string | undefined, failoverOf: string | undefined,
    expectedPauseEpoch: PauseEpochToken, executionAuth?: ExecutionAuthorization,
  ): Promise<DispatchStep> {
    const executionDecision = executionAuth === undefined ? undefined : {
      decision: executionAuth.decision,
      ...(executionAuth.reasons.length > 0 ? { reasons: executionAuth.reasons } : {}),
      ...(executionAuth.profile ? { mechanism: executionAuth.profile.mechanism, bootId: executionAuth.profile.bootId } : {}),
    };
    let run: RunRow;
    try {
      run = ledger.createRun(task.id, { login, machine, snapshot, expectedRevision: task.revision, dispatchVersion, dispatchNow: now(), loginVersion,
        failoverOf, placedBy, expectedPauseEpoch, ...(executionDecision ? { executionDecision } : {}), ...(sameExecutor ? { sameExecutor } : {}) }, DISPATCHER);
    } catch (err) {
      // Pause, a new revision, a move out of queued, breaker open or a change to the login arrived
      // since the reads above: the Task stays queued and the next round picks again.
      if (!(err instanceof InputError || err instanceof PolicyError)) throw err;
      log(`任务 ${task.id} 本轮未派发：${err.message}`);
      return err instanceof PolicyError && (err.code === 'BREAKER_OPEN' || err.code === 'BREAKER_HALF_OPEN_BUSY')
        ? 'blocked'
        : 'raced';
    }
    try {
      await runner.launch(run);
    } catch (err) {
      log(`Run ${run.id} 启动出错：${String(err)}`);
    }
    follow(run);
    // A machine that answers the probe and takes no upload is no machine to work on:
    // the login stays short of them until a start gets past its upload.
    if (neverStarted(ledger.getRun(run.id))) shortOfMachines(login, task);
    else {
      const waiting = starved.get(login.id);
      waiting?.projects.delete(task.project_id);
      if (waiting?.projects.size === 0) starved.delete(login.id);
    }
    return 'launched';
  }

  async function dispatchOne(task: TaskRow): Promise<DispatchStep> {
    if (task.wake_at && Date.parse(task.wake_at) > now()) return 'blocked';
    const failover = ledger.earlyFailoverPlacement(task);
    const without = new Set<string>();
    const candidates = candidatesOf(task);
    // Waiting will not fix a Task that cannot be prepared, and left queued it would
    // block the queue.
    const hold = (reason: string): DispatchStep => ledger.holdQueuedTask(task, reason, DISPATCHER) ? 'held' : 'raced';
    const range = ledger.machineRange(task);
    const unpinned = task.login_id === null ? undefined : ledger.loginRefusal(task, task.login_id);
    // The source the Task is pinned to, as the project holds it now: a source taken out of
    // the list, or a machine that registration has left, stops the Task with the reason.
    const pin = pinOf(task);
    const source = snapshotSourceFor(task, pin);
    // Wave 2E-6: route before spawn. Evaluate execution isolation before picking any machine or
    // creating any Run so denied external writes and host_typed_query_only requests never launch a Worker.
    const preRequest = buildTaskExecutionRequest(task, { source });
    if (preRequest.origin === 'external' || (preRequest.sessionOrigin !== null && preRequest.sessionOrigin !== preRequest.origin)) {
      const preAuth = authorizeNodeExecution({
        request: preRequest,
        nodeId: 'host-preflight',
        now,
      });
      if (preAuth.decision === 'denied') {
        suspendedReasons.delete(task.id);
        const reasonText = preAuth.reasons.join(', ') || 'EXTERNAL_ISOLATION_DENIED';
        ledger.noteAction('task.execution_denied', DISPATCHER, { taskId: task.id }, {
          project_id: task.project_id,
          origin: preAuth.origin,
          decision: preAuth.decision,
          reasons: [...preAuth.reasons],
        });
        return hold(`执行隔离拒绝：${reasonText}`);
      }
      if (preAuth.decision === 'host_typed_query_only' && preRequest.nativeReadonlyTools !== true) {
        suspendedReasons.delete(task.id);
        ledger.noteAction('task.execution_routed', DISPATCHER, { taskId: task.id }, {
          project_id: task.project_id,
          origin: preAuth.origin,
          decision: preAuth.decision,
          reasons: [...preAuth.reasons],
          fallback_reasons: [...preAuth.fallbackReasons],
        });
        return hold('外部只读请求由 Host 结构化只读查询（host_typed_query_only）承接，不启动普通原生 Worker');
      }
    }
    const stuck = ('conflict' in range ? range.conflict : undefined) ?? (unpinned === undefined ? undefined : `${unpinned}：改钉别的登录，或者取消钉住`) ?? sourceStop(task, pin, range);
    if (stuck !== undefined) return hold(stuck);
    const binding = parseReviewOf(task.review_of_json);
    const fallback = fallbackOf(task);
    const reviewers = candidates;
    if (reviewers.length === 0 && binding !== null && fallback.length === 0) {
      return hold(noReviewerText(binding.writers, task.tier));
    }
    const readers = [...candidates, ...fallback];
    if (readers.length === 0) {
      const fix = fixOf(task, pin);
      if (failover) return hold(failover.failureReason ?? '启动失败，同一算力池内没有可换用的合格登录');
      const reason = task.login_id === null
        ? (fix.kind === 'machine'
          ? `没有能在机器 ${fix.machine.id} 上跑的可用登录：项目允许的登录里既没有带档位 ${task.tier ?? '（未选）'} 的托管账号，也没有 ${fix.machine.id} 本机登录`
          : `没有可用的登录：项目允许的登录里没有带档位 ${task.tier ?? '（未选）'} 的`)
        : `没有可用的登录：${logins.get(task.login_id)?.name ?? '指定的登录已删除，请重新选择'}`;
      return hold(`派发失败：${reason}`);
    }
    if (preRequest.origin === 'external' && preRequest.nativeReadonlyTools === true) {
      const hasIsolatedMachine = readers.some((login) => fittingMachines(login, task).length > 0);
      if (!hasIsolatedMachine) {
        const allReasons = new Set<string>();
        for (const login of readers) {
          for (const machine of offeredMachines(login, task, false)) {
            const { auth } = authorizeMachineForTask(task, machine, login, source);
            for (const r of auth.reasons) allReasons.add(r);
            for (const r of auth.fallbackReasons) allReasons.add(r);
          }
        }
        if (allReasons.size === 0) {
          const fallbackAuth = authorizeNodeExecution({ request: preRequest, nodeId: 'no-isolated-node', now });
          for (const r of fallbackAuth.reasons) allReasons.add(r);
          for (const r of fallbackAuth.fallbackReasons) allReasons.add(r);
        }
        const reasonList = [...allReasons];
        if (preRequest.hasTypedQueryFallback === true) {
          suspendedReasons.delete(task.id);
          ledger.noteAction('task.execution_routed', DISPATCHER, { taskId: task.id }, {
            project_id: task.project_id,
            origin: preRequest.origin,
            decision: 'host_typed_query_only',
            fallback_reasons: reasonList,
          });
          return hold(`无合格隔离节点，外部只读请求降级走 Host 结构化只读查询（host_typed_query_only：${reasonList.join(', ')}）`);
        }
        const signature = reasonList.join(',');
        if (suspendedReasons.get(task.id) !== signature) {
          suspendedReasons.set(task.id, signature);
          ledger.noteAction('task.execution_suspended', DISPATCHER, { taskId: task.id }, {
            project_id: task.project_id,
            origin: preRequest.origin,
            decision: 'suspend_unisolated',
            reasons: reasonList,
          });
        }
        return 'blocked';
      }
    }
    if (needsManagedFetch(task)) {
      const online = readers.flatMap(login => fittingMachines(login, task, false, false))
        .filter(machine => options.connected?.(machine.id) === true);
      if (online.length && online.every(machine => !options.supportsGitHubHttpsFetch?.(machine.id))) {
        return hold([failover?.failureReason, GITHUB_FETCH_UPGRADE_REQUIRED].filter(Boolean).join('。'));
      }
    }
    const dispatchVersion = ledger.dispatchConfigVersion(task.project_id);
    const pauseEpoch = ledger.policy.pauseEpochTokenFor(task.project_id, task.lead_id ?? null);
    const loginVersions = new Map(readers.map((login) => [login.id, ledger.loginConfigVersion(login.id)]));
    const place = await placeTask(task, candidates, without);
    // The probes took as long as the machines liked.
    if (!sending()) return 'raced';
    // Its logins rest, are at their ceiling or have no machine: it waits in the queue,
    // and Tasks behind it that can go elsewhere still go.
    if (!place && failover?.excludeMachineUids && !readers.some(login =>
      fittingMachines(login, task).some(machine => options.connected?.(machine.id) === true && !options.refusedProtocol?.(machine.id)))) {
      return hold(`${failover.failureReason}。同池其他合格机器已不可用`);
    }
    if (!place) return 'blocked';
    const { login, machine, sameExecutor, placedBy } = place;
    if (options.connected?.(machine.id) === false) return 'blocked';
    if (!options.outputReady?.(machine.id) || logins.get(login.id)?.credential === 'missing') return 'raced';
    // Re-authorize right before freezing snapshot and creating the Run: trust, bootId or probe
    // freshness may have changed while probing machines.
    const { request: finalRequest, auth: finalAuth } = authorizeMachineForTask(task, machine, login, source);
    if (finalAuth.decision === 'denied') {
      suspendedReasons.delete(task.id);
      ledger.noteAction('task.execution_denied', DISPATCHER, { taskId: task.id }, {
        project_id: task.project_id,
        origin: finalAuth.origin,
        decision: finalAuth.decision,
        reasons: [...finalAuth.reasons],
      });
      return hold(`执行隔离拒绝：${finalAuth.reasons.join(', ') || 'EXTERNAL_ISOLATION_DENIED'}`);
    }
    if (finalAuth.decision === 'host_typed_query_only') {
      suspendedReasons.delete(task.id);
      ledger.noteAction('task.execution_routed', DISPATCHER, { taskId: task.id }, {
        project_id: task.project_id,
        origin: finalAuth.origin,
        decision: finalAuth.decision,
        fallback_reasons: [...finalAuth.fallbackReasons],
      });
      return hold(`外部只读请求由 Host 结构化只读查询承接（host_typed_query_only${finalAuth.fallbackReasons.length > 0 ? `：${finalAuth.fallbackReasons.join(', ')}` : ''}）`);
    }
    if (finalAuth.decision === 'suspend_unisolated') {
      const signature = finalAuth.reasons.join(',');
      if (suspendedReasons.get(task.id) !== signature) {
        suspendedReasons.set(task.id, signature);
        ledger.noteAction('task.execution_suspended', DISPATCHER, { taskId: task.id }, {
          project_id: task.project_id,
          origin: finalAuth.origin,
          decision: finalAuth.decision,
          reasons: [...finalAuth.reasons],
        });
      }
      return 'blocked';
    }
    suspendedReasons.delete(task.id);
    const runs = ledger.listRuns(task.id);
    // The snapshot is made before the Run exists: a source the round cannot be told about
    // — a value the executor would drop — is a Task held with the reason, never a Round
    // that starts without the code it was promised.
    let snapshot: Snapshot;
    try {
      snapshot = await prepare(task, login, machine, runs, source, {
        executionRequest: finalRequest,
        isolationProfile: finalAuth.profile,
      });
    } catch (err) {
      return hold(`派发失败：${(err as Error).message}`);
    }
    return createAndLaunch(task, login, machine, snapshot, sameExecutor, placedBy, dispatchVersion, loginVersions.get(login.id), failover?.runId, pauseEpoch, finalAuth);
  }

  // Also repairs a watcher that died on a failed write. A Run whose login was removed
  // is followed too: its watcher is what settles it as lost.
  function watchActive(): void {
    for (const run of ledger.listActiveRunsMeta()) {
      if (watchers.has(run.id)) continue;
      follow(ledger.getRun(run.id));
    }
  }

  function fairQueue(queue: TaskRow[]): TaskRow[] {
    const priorities = new Map<number, Map<string | null, TaskRow[]>>();
    for (const task of queue) {
      const projects = priorities.get(task.priority) ?? new Map<string | null, TaskRow[]>();
      priorities.set(task.priority, projects);
      const pending = projects.get(task.project_id) ?? [];
      projects.set(task.project_id, pending);
      pending.push(task);
    }
    const ordered: TaskRow[] = [];
    for (const [priority, projects] of priorities) {
      const groups = [...projects.entries()];
      const previous = groups.findIndex(([projectId]) => lastProject.get(priority) === projectId);
      let ring = [...groups.slice(previous + 1), ...groups.slice(0, previous + 1)].map(([, tasks]) => tasks);
      for (let index = 0; ring.length > 0; index += 1) {
        ring = ring.filter((tasks) => {
          const task = tasks[index];
          if (task) ordered.push(task);
          return index + 1 < tasks.length;
        });
      }
    }
    return ordered;
  }

  async function drainQueue(): Promise<void> {
    const queue = ledger.queuedTasks();
    const fair = fairQueue(queue);
    const oldest = [...queue].sort((a, b) => a.created_at.localeCompare(b.created_at) || a.id.localeCompare(b.id));
    const scanned = new Set<string>();
    let nextFair = 0;
    let nextOldest = 0;
    let selected = 0;
    let launched = 0;
    let startedAt = performance.now();
    while (scanned.size < queue.length && sending()) {
      const reserve = launchesSinceOldest >= 7;
      const candidates = reserve ? oldest : fair;
      let task: TaskRow;
      do {
        task = candidates[reserve ? nextOldest++ : nextFair++]!;
      } while (scanned.has(task.id));
      scanned.add(task.id);
      const result = await dispatchOne(task);
      if (result === 'launched') {
        lastProject.set(task.priority, task.project_id);
        launchesSinceOldest = reserve ? 0 : launchesSinceOldest + 1;
        launched += 1;
      }
      selected += 1;
      if (scanned.size < queue.length && (launched >= 16 || selected >= 64 || performance.now() - startedAt >= 25)) {
        await yieldTurn();
        launched = 0;
        selected = 0;
        startedAt = performance.now();
      }
    }
  }

  async function drain(first: boolean, maintain: boolean): Promise<void> {
    const { degraded, recovering } = ledger.dispatchConditions();
    if (degraded || recovering) return;
    lastScanAt = now();
    ledger.fireDueWakes(new Date(lastScanAt));
    watchActive();
    // Keep independent cleanup moving even when continuous wakes keep the fallback timer idle.
    if (!sweeping && (maintain || performance.now() - lastSweepAt >= sweepIntervalMs)) {
      lastSweepAt = performance.now();
      sweeping = runner.sweep()
        .catch((err: unknown) => log(`重连清理出错：${String(err)}`))
        .finally(() => { sweeping = undefined; });
    }
    if (!ledger.dispatchConditions().canDispatch) return;
    if (first) {
      retireEphemeral();
      await continueLost();
    }
    if (sending()) await drainQueue();
    // A login stays in the record for as long as work waits on it, whether or not this
    // drain got as far as asking about it.
    const wanted = loginsWithWork();
    for (const [id, waiting] of starved) {
      if (logins.get(id)?.credential === 'missing' || loginRefused(ledger.loginState(id), ledger.accountCredentialRef(id))) { starved.delete(id); continue; }
      for (const project of waiting.projects) if (!wanted.get(id)?.has(project)) waiting.projects.delete(project);
      if (waiting.projects.size === 0) starved.delete(id);
    }
  }

  const loop = createDispatchLoop({
    drain,
    delay: () => {
      if (ledger.dispatchConditions().degraded || ledger.dispatchConditions().recovering) return intervalMs;
      const at = now();
      const deadline = ledger.nextDispatchDeadline(lastScanAt, graceMs());
      return deadline === undefined ? intervalMs : Math.max(1, Math.min(intervalMs, deadline - at));
    },
    onError: (error) => log(`派发循环出错：${String(error)}`),
  });
  let unlisten: (() => void) | undefined;

  return {
    diagnostics(task: TaskRow) {
      const at = now();
      const runs = ledger.listRunsMeta(task.id);
      const policy = task.tier ? ledger.taskDispatchPolicy(task.tier, task.project_id) : undefined;
      const pool = candidatesOf(task);
      const eligible = new Set(pool.map(login => login.id));
      const visible = allowedOf(task).flatMap(id => { const login = logins.get(id); return login ? [login] : []; });
      const statuses = standing(task, visible, new Set(), undefined, at);
      const writers = excludedExecutors(task);
      const preferred = preferredExecutorOf(task);
      const candidates = statuses.map(row => {
        // Probes are an execution step. Only already reported machine facts are available here.
        const excluded = task.login_id !== null && task.login_id !== row.id ? 'pinned_elsewhere'
          : writers.includes(row.executor) ? 'review_author'
          : task.login_id === null && row.match.slot === 'off' ? 'off'
          : task.tier && !resolveTier(task.tier, row.login) ? 'missing_tier'
          : !eligible.has(row.id) ? 'placement_scope' : null;
        if (!excluded) row.noMachine = fittingMachines(row.login, task).length === 0;
        const blocked = excluded ?? blockedBy(row, at);
        return {
          id: row.id, name: row.login.name, executor: row.executor,
          slot: row.match.slot === 1 ? 'p1' : row.match.slot === 2 ? 'p2' : row.match.slot ?? null,
          matched_key: row.match.key, slot_reason: row.match.key ? 'configured' : policy?.slots ? 'default_p2' : 'linear_order',
          eligible: blocked === null, blocked_by: blocked, active_runs_global: row.active, active_runs_project: row.active_runs_project,
          max_runs: row.maxRuns ?? null, rest_until: row.restUntil === undefined ? null : new Date(row.restUntil).toISOString(),
          quota_kind: row.quota_kind, peak_used_pct: row.usage === undefined ? null : row.usage * 100,
          quota_windows: row.quota.windows.map(window => ({
            ...window, age_ms: Math.max(0, at - Date.parse(window.at)),
          })), burn_pressure: row.pressure,
          quota_band: row.usage === undefined ? 'unknown' : nearQuotaLimit(row, options.usageWarnAt()) ? 'near_limit' : 'fresh',
        };
      });
      const range = ledger.machineRange(task);
      const conditions = ledger.dispatchConditions();
      const taskPolicy = ledger.policy.resolveTaskPolicy(task.id);
      const scopeAgent = agentIdFor(task.project_id, task.lead_id ?? null);
      const breakerPeek = ledger.policy.peekBreakerState({
        agentId: scopeAgent,
        origin: taskPolicy.origin,
        budgetKey: budgetKeyForScope(task.project_id, task.lead_id ?? null),
      }, at);
      const breakerOpen = breakerPeek?.state === 'open';
      const blocked = task.state !== 'queued' ? task.state
        : conditions.degraded ? 'degraded' : conditions.recovering ? 'recovering'
        : conditions.paused || ledger.scopePaused(task.project_id, task.lead_id ?? null) ? 'paused'
        : breakerOpen ? 'breaker_open'
        : task.wake_at && Date.parse(task.wake_at) > at ? 'wake_at'
        : ('conflict' in range ? range.conflict : undefined)
          ?? (task.login_id ? ledger.loginRefusal(task, task.login_id) : undefined)
          ?? sourceStop(task, pinOf(task), range) ?? null;
      const choice = blocked ? undefined : nextChoice(task, pool, statuses, at);
      return {
        as_of: new Date(at).toISOString(), revision: task.revision, tier: task.tier,
        policy_source: policy ? `${policy.source}_${policy.slots ? 'slots' : 'order'}` : null,
        candidates, blocked_by: blocked ?? (choice ? null : 'no_candidate'),
        prediction: choice ? {
          login_id: choice.login.id, placed_by: choice.placedBy, affinity: Boolean(choice.affinity),
          prefer_executor: preferred ?? null,
          preference: !preferred ? 'none' : choice.login.executor === preferred ? 'matched' : 'fallback',
        } : null,
        registered_runs: runs.map(({ id, task_revision, login_id, machine_id, state }) => ({ id, task_revision, login_id, machine_id, state })),
      };
    },
    tick: loop.tick,
    sourceFailoverAvailable,
    healthyHistoryFallback(task: TaskRow, endingRunId: string, placement?: { loginIds: readonly string[]; poolId: string | null }): boolean {
      const candidates = candidatesOf(task).filter(login => !placement || placement.loginIds.includes(login.id));
      const at = now();
      return standing(task, candidates, new Set(), endingRunId, at).some(row => usable(row, at)
        && !nearQuotaLimit(row, options.usageWarnAt())
        && fittingMachines(row.login, task).some(machine => (!placement || (machine.poolId ?? null) === placement.poolId)
          && options.connected?.(machine.id) === true && !options.refusedProtocol?.(machine.id)));
    },
    wake: loop.wake,
    watchActive,

    waitingLogins: (): WaitingLogin[] =>
      [...starved].map(([id, { since }]) => ({
        login_id: id,
        login_name: logins.get(id)?.name ?? '已删除的登录',
        since: new Date(since).toISOString(),
        overdue: now() - since >= graceMs(),
      })),

    // What a Task in the queue, or one whose Run is out of contact, is waiting for when
    // none of its logins can take it now; null when one can, and the next rounds take it up.
    waitOf(task: TaskRow): Wait | null {
      if (task.state !== 'queued' && task.state !== 'needs_verification') return null;
      // A paused project's or paused lead's Task waits for the resume, not for a login.
      if (ledger.scopePaused(task.project_id, task.lead_id ?? null)) return null;
      const held = task.state === 'queued' ? undefined : ledger.listRunsMeta(task.id).find(run => run.state !== 'ended')?.id;
      const without = starvedFor(task);
      const pool = poolOf(task, without, held);
      if (pool.length === 0) return { rest: null, full: [], no_machine: [], no_candidate: true };
      // A Task fixed to one machine waits for that machine alone: a folder source's machine
      // named by the owner, or the machine a repository round's checkout is on. And work
      // waits while the machines it could go to speak another protocol (shared/node-protocol.ts).
      const fix = fixOf(task, pinOf(task));
      const offline = fix.kind === 'machine' && options.connected !== undefined && !options.connected(fix.machine.id) ? fix.machine.id : undefined;
      const outdated = [...new Set(pool.flatMap((login) => offeredMachines(login, task)
        .filter((machine) => options.refusedProtocol?.(machine.id) ?? false).map((machine) => machine.id)))];
      const statuses = standing(task, pool, without, held);
      const pick = picking(preferredExecutorOf(task));
      // A remembered machine shortage may itself be output admission. Keep every other
      // login restriction when comparing paths; choice still keeps its no_machine reason.
      const open = new Set(statuses.filter(candidate => usable({ ...candidate, noMachine: false }, pick.now)).map(candidate => candidate.id));
      const paths = pool.filter(login => open.has(login.id)).flatMap(login => fittingMachines(login, task, false))
        .filter(machine => options.connected?.(machine.id) !== false && options.refusedProtocol?.(machine.id) !== true);
      const outputWaiting = paths.length > 0 && paths.every(machine => options.outputReady?.(machine.id) !== true)
        ? [...new Set(paths.map(machine => machine.id))] : [];
      const choice = pickLogin(statuses, pick);
      if (!('wait' in choice)) {
        return offline === undefined && outdated.length === 0 && outputWaiting.length === 0
          ? null
          : { rest: null, full: [], no_machine: [], ...(outputWaiting.length ? { output_waiting: outputWaiting } : {}), ...(offline === undefined ? {} : { source_offline: offline }), ...(outdated.length === 0 ? {} : { outdated }) };
      }
      const name = (id: string): string => logins.get(id)?.name ?? '已删除的登录';
      const wait = choice.wait;
      return { ...wait, ...(outputWaiting.length?{output_waiting:outputWaiting}:{}), full: wait.full.map(name), no_machine: wait.no_machine.map(name),
        ...(wait.rejected ? { rejected: wait.rejected.map(name) } : {}),
        ...(wait.missing_credentials ? { missing_credentials: wait.missing_credentials.map(name) } : {}),
        ...(offline === undefined ? {} : { source_offline: offline }),
        ...(outdated.length === 0 ? {} : { outdated }),
        rest: wait.rest ? { ...wait.rest, login: name(wait.rest.login) } : null };
    },

    start(): void {
      if (stopping.signal.aborted || unlisten) return;
      unlisten = ledger.onLedgerActions((actions) => {
        if (actions.some((action) => DISPATCH_ACTIONS.has(action))) loop.wake('ledger_commit');
      });
      loop.start();
    },

    async stop(): Promise<void> {
      stopping.abort();
      unlisten?.();
      await loop.stop();
      await Promise.allSettled([...watchers.values(), sweeping]);
    },
  };
}
