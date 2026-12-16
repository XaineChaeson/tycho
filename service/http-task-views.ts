import { roundInstruction } from '../shared/round-instruction.ts';
import { roundPreferences } from './round-preferences.ts';
import { modelFields } from '../shared/router-model.ts';
import { manualResumeCommand } from '../adapters/access.ts';
import { RECENT_ENDED } from '../shared/labels.ts';
import type { ServerResponse } from 'node:http';
import type { Logins } from './logins.ts';
import type { TaskSourceView } from '../shared/sources.ts';
import { parseTaskPrefer, type PlacedBy } from '../shared/tasks.ts';
import type { Login } from '../runner/snapshot.ts';
import type { Ledger, MachineRecord, RunAssignmentRow, RunMetaRow, RunRow, TaskRow } from './ledger.ts';
import { toProjectFileSummary, workerDeliverableMatcher, type ProjectFileSummary } from './project-files.ts';
import { scopeOwnAccount } from './router-binding.ts';
import { loginMissing, threadLifecycleOf, unconfirmedSince, unknownFrom, unreachableSince, unverifiableReason } from './run-state.ts';
import { isOwnerActionableCategory, taskBucketOf, type AttentionOwner, type TaskBucket, type TaskHoldKind } from '../shared/task-semantics.ts';
import { classifyHeldTask, classifyHeldTaskFromFacts, type HeldTaskClassificationFacts } from './executor-repair.ts';
import type { Wait } from './pick.ts';
import type { Settings } from './settings.ts';
import type { Machines } from './machines.ts';
import { executorOf, parseReviewOf } from './review.ts';
import { landableOf } from './land.ts';
import type { VerdictRecord } from '../shared/review.ts';
import { workSummaries, type WorkSummary } from './work-summary.ts';
import { runErrorView } from './run-view.ts';
import { reportFilesOf } from './reports.ts';
import { sendJson } from './http-response.ts';
import { hydrateTaskInputsWithOrigin } from './message-origin.ts';
import type { ExecutionModel } from './ledger-run-queries.ts';

export interface TaskAssignment {
  login_id: string | null;
  tier: string | null;
  login_name: string | null;
  executor: string | null;
  model: ExecutionModel | null;
  machine_name: string | null;
  placed_by: string | null;
  is_live: boolean;
}

export interface AttentionContext {
  handoffs: ReadonlyMap<string, 'router_processing' | 'router_queued'>;
  ownerRequested: ReadonlySet<string>;
  readySince: ReadonlyMap<string, string>;
  nowMs: number;
  isScopeHealthy: (projectId: string | null, leadId: string | null) => boolean;
  isScopeBusy: (projectId: string | null, leadId: string | null) => boolean;
  isDelegatedReady: (task: { id: string; state: string; project_id?: string | null; lead_id?: string | null; created_at?: string }) => boolean;
  isDelegatedReadyById: (taskId: string) => boolean;
}

interface TaskViewOptions {
  ledger: Pick<Ledger,
    'activeReview' | 'activeRunsByTask' | 'currentProduct' | 'dispatchConditions' | 'findLead' |
    'getProject' | 'getRestore' | 'getTask' | 'isReadyDelegatedToCoordinator' | 'isTaskResumable' |
    'latestRunAssignments' | 'latestRunsMeta' | 'leadNamesById' | 'listActiveRunsMeta' | 'listApprovalCards'
    | 'listApprovals' | 'listChanges' | 'listInputs' | 'listProjectFiles' | 'listRunSpans' | 'listRuns' |
    'listTaskSummaries' | 'listTasks' | 'loginState' | 'lostLimitReached' | 'placementOf' | 'placementsOf' |
    'projectStopped' | 'readyAcceptanceHandoffs' | 'readyOwnerRequestedIds' | 'readySinceByTaskId' |
    'reportsOfRuns' | 'resumableTaskIds' | 'reviewGate' | 'reviewGateInfo' | 'reviewsOf' | 'runExecutorOf' |
    'runExecutorsOf' | 'runModelsOf' | 'taskSourceView' | 'taskSourceViews' |
    'workerModel' | 'workerModelVersion' | 'workerPendingRound' | 'queuedInputMeta' | 'taskModelSnapshot'
    | 'readTaskInputOrigins' | 'listMachines' | 'machineRange' | 'machineAllowedInRange'
  > & Partial<Pick<Ledger, 'repairStore'>> & Parameters<typeof landableOf>[0];
  isMachineConnected?: (machineId: string) => boolean;
  session: { status(): unknown };
  settings: Pick<Settings, 'get'>;
  logins: Pick<Logins, 'get'>;
  machines: Pick<Machines, 'get'>;
  now?: () => number;
  taskWait?: (task: TaskRow) => Wait | null;
  lostGraceMs: () => number;
  releaseView(task: TaskRow, runs: readonly RunRow[]): unknown;
  restingUntil: typeof import('./ledger.ts').restingUntil;
}

export function createTaskViews(options: TaskViewOptions) {
  const { ledger, session, releaseView } = options;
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
    const nowMs = Date.now();
    const ttlMs = warmThreadTtlMs();
    for (const work of works) {
      if (!ended(work)) continue;
      const key = work.project_id ?? '';
      const bucket = byProject.get(key);
      if (bucket) bucket.push(work);
      else byProject.set(key, [work]);
    }
    const keep = new Set<string>();
    const candidates: string[] = [];
    const limit = recentEndedLimit();
    for (const bucket of byProject.values()) {
      for (const [index, work] of bucket.sort(byEnding).entries()) {
        if (index < limit) {
          keep.add(work.id);
          continue;
        }
        // Only a potentially warm thread outside the preview depends on its last session.
        const lifecycle = threadLifecycleOf(work, true, nowMs, ttlMs);
        if (lifecycle === 'pinned') keep.add(work.id);
        if (lifecycle === 'warm') candidates.push(work.id);
      }
    }
    if (candidates.length) {
      for (const id of ledger.resumableTaskIds(candidates)) keep.add(id);
    }
    return works.filter((work) => !ended(work) || keep.has(work.id));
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

  interface PresentBatch {
    latestAssignments?: ReadonlyMap<string, RunAssignmentRow>;
    placements?: ReadonlyMap<string, PlacedBy>;
    resumableIds?: ReadonlySet<string>;
    sourceViews?: ReadonlyMap<string, TaskSourceView>;
    activeRuns?: ReadonlyMap<string, RunMetaRow>;
    runExecutors?: ReadonlyMap<string, string | null>;
    models?: ReadonlyMap<string, ExecutionModel>;
    loginsById?: Map<string, Login | undefined>;
    machinesById?: ReadonlyMap<string, MachineRecord | undefined>;
    heldFacts?: ReadonlyMap<string, HeldTaskClassificationFacts>;
  }

  function loginOf(id: string, logins?: Map<string, Login | undefined>): Login | undefined {
    if (logins?.has(id)) return logins.get(id);
    const login = options.logins.get(id);
    logins?.set(id, login);
    return login;
  }

  // The logins of a page's rounds, each asked for once: reading one is three queries of its own,
  // so a listing never asks twice for the same one. Null for a round whose login is gone.
  function loginsOf(runs: readonly { login_id: string | null }[]): Map<string, Login | undefined> {
    const logins = new Map<string, Login | undefined>();
    for (const run of runs) {
      if (run.login_id !== null) loginOf(run.login_id, logins);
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

  function batchPresentContext(tasks: readonly { id: string; state?: string; project_id?: string | null; source_json?: string | null }[], latest?: ReadonlyMap<string, RunAssignmentRow>, otherRounds: readonly string[] = []): PresentBatch {
    if (tasks.length === 0) {
      return { latestAssignments: new Map(), placements: new Map(), resumableIds: new Set(), sourceViews: new Map(), activeRuns: new Map(), runExecutors: new Map(), loginsById: new Map(), machinesById: new Map(), heldFacts: new Map() };
    }
    const taskIds = tasks.map((task) => task.id);
    const latestAssignments = latest ?? ledger.latestRunAssignments(taskIds);
    const latestRuns = [...latestAssignments.values()];
    const runIds = [...latestRuns.map((run) => run.id), ...otherRounds];
    const placements = ledger.placementsOf(runIds);
    const resumableIds = ledger.resumableTaskIds(taskIds);
    // The page's Tasks' pins and rounds, read once for the page rather than once per Task.
    const sourceViews = ledger.taskSourceViews(tasks);
    const activeRuns = ledger.activeRunsByTask(taskIds);
    const loginsById = loginsOf(latestRuns);
    const machinesById = machinesOf(latestRuns);
    const runExecutors = runExecutorsFor(latestRuns, loginsById);
    const models = ledger.runModelsOf(runIds);
    const heldIds = tasks.filter((task) => task.state === 'held').map((task) => task.id);
    const heldFacts = heldIds.length > 0 && ledger.repairStore?.heldClassificationFacts
      ? ledger.repairStore.heldClassificationFacts(heldIds)
      : new Map<string, HeldTaskClassificationFacts>();
    return { latestAssignments, placements, resumableIds, sourceViews, activeRuns, runExecutors, loginsById, machinesById, models, heldFacts };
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
      const runLogin = latestRun.login_id ? loginOf(latestRun.login_id, batch?.loginsById) : undefined;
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
        const pinnedLogin = loginOf(pinnedLoginId, batch?.loginsById);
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
      model: latestRun ? (batch?.models ?? ledger.runModelsOf([latestRun.id])).get(latestRun.id) ?? null : null,
      machine_name: machineName,
      placed_by: placedBy,
      is_live: task.state === 'running' || task.state === 'stopping' || (task.state === 'queued' && !latestRun),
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
    machine_uid?: string | null; model_selection_json?: string | null; pending_round_json?: string | null;
    recovery_json?: string | null; recovery_consumed_epoch?: number | null;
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
      : { login_ids: parsed.login_ids.map((id) => loginOf(id, batch?.loginsById)?.name ?? '（已删除的登录）'), reason: parsed.reason };
    // The stored pin is the ledger's; a page gets its projection (source, state, label) only.
    const { machine_uid: _uid, model_selection_json: _choice, pending_round_json: _pending,
      recovery_json: _recovery, recovery_consumed_epoch: _consumed, source_json: _stored, target_labels_json: rawTargetLabels, thread_pinned: rawPinned, thread_archived_at: rawArchivedAt,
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
    let holdKind: TaskHoldKind | undefined;
    if (task.state === 'waiting_person') {
      attentionOwner = 'owner';
    } else if (task.state === 'held') {
      const heldTask = { id: task.id, state: 'held' as const, reason: (task as { reason?: string | null }).reason ?? null };
      const preloaded = batch?.heldFacts?.get(task.id);
      const cat = preloaded ? classifyHeldTaskFromFacts(heldTask, preloaded) : classifyHeldTask(ledger, heldTask);
      holdKind = cat === 'none' ? 'technical_blocked' : cat;
      attentionOwner = isOwnerActionableCategory(holdKind) ? 'owner' : 'none';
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
      ...(holdKind ? { hold_kind: holdKind } : {}),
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
      ...(holdKind ? { hold_kind: holdKind } : {}),
      ...(task.state === 'ready' ? {
        accept_blocked: reviewGate?.message ?? null,
        active_review: activeReviewId,
        acceptance_handoff: acceptanceHandoff,
      } : {}),
      ...(loginId === undefined ? {} : { login_name: loginId === null ? null : loginOf(loginId, batch?.loginsById)?.name ?? '（已删除的登录）' }),
      ...(withPrefer ? { prefer } : {}),
    };
    if (task.state !== 'queued' && task.state !== 'needs_verification') return shown;
    const current = options.taskWait && ledger.getTask(task.id);
    const waiting = current && options.taskWait ? options.taskWait(current) : null;
    // A single eligible machine can also be an automatic choice. Summaries omit the
    // pin and origin so derive both from the same row used for admission.
    if (task.state === 'queued' && current && waiting?.output_waiting?.length) {
      const output_target = current.origin_message_id ? 'origin' : shown.source?.pinned.kind === 'folder'
        ? 'folder' : current.machine_id ? 'fixed' : 'auto';
      return { ...shown, waiting, output_target, machine_id: current.machine_id, revision: current.revision,
        output_restricted: !!(current.pool_id || current.target_labels_json || current.review_of_json || current.landing_json) };
    }
    if (task.state === 'queued') return waiting ? { ...shown, waiting } : shown;
    const run = batch?.activeRuns ? batch.activeRuns.get(task.id) : ledger.listActiveRunsMeta().find((active) => active.task_id === task.id);
    const unreachable = run && unreachableSince(run);
    const unconfirmed = run && unconfirmedSince(run);
    const since = unreachable ?? unconfirmed;
    return {
      ...shown,
      lost: {
        since: since ?? null,
        cause: unreachable ? 'unreachable' : unconfirmed ? 'unconfirmed' : 'unverified',
        eligible_at: since ? new Date(Date.parse(since) + options.lostGraceMs()).toISOString() : null,
        stopping: run !== undefined && unknownFrom(run) === 'stopping',
        blocked: continuationBlock(task.id, waiting !== null),
        waiting,
        missing_login: run !== undefined && loginMissing(run) ? run.login_name : null,
        unverifiable: (run && unverifiableReason(run)) ?? null,
      },
    };
  }

  function runMetaView(
    run: RunMetaRow,
    batch: PresentBatch,
    reports: ReturnType<Ledger['reportsOfRuns']>,
    executor: string | null = (run.login_id ? batch.loginsById?.get(run.login_id)?.executor : undefined) ?? batch.runExecutors?.get(run.id) ?? null,
  ) {
    return {
      ...run,
      executor,
      model: batch.models?.get(run.id) ?? null,
      placed_by: batch.placements?.get(run.id) ?? null,
      receipt: run.receipt_json === null ? null : JSON.parse(run.receipt_json),
      report_files: reportFilesOf(run, reports.get(run.id)),
      error: runErrorView(run, id => loginOf(id, batch.loginsById)?.name),
    };
  }

  // The four narrow columns are the storage behind the usage report and a task card's executor,
  // not a second report of the round: they are left out of this answer so that the ledger learning
  // to file a run without reading its snapshot (schema v65) changes no response body.
  function runView(
    { snapshot_json, role_id, role_name, tier, executor, ...run }: RunRow,
    batch: PresentBatch, reports: ReturnType<Ledger['reportsOfRuns']>, preference: string | null | undefined,
  ) {
    const snapshot = JSON.parse(snapshot_json) ?? {};
    const executorId = executorOf(snapshot) ?? null;
    const base = runMetaView(run, batch, reports, executorId);
    const request = snapshot.worker_model;
    return {
      ...base,
      instruction: roundInstruction(snapshot),
      prefer_executor: preference,
      ...(request && executorId && { worker_receipt: {
        executor: executorId, requested: modelFields(request.model, request.effort),
        confirmed: base.model?.source === 'reported' ? modelFields(base.model.name, undefined) : {},
      } }),
      resume_command: run.state === 'ended' ? manualResumeCommand(executorId, run.session_ref) : null,
    };
  }

  // Review on a Task's page (roles-and-tiers.md): for a review, what it is bound to
  // and what it concluded; for any Task, the reviews of it, why it cannot be accepted yet,
  // and the times a rejection moved it up a tier. All as the ledger holds it.
  function reviewView(task: TaskRow, changes: ReturnType<Ledger['listChanges']>) {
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
      escalations: changes.filter(({ action }) => action === 'task.escalate')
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

  function dispatchInfoOf(task: TaskRow, runs: readonly RunRow[], loginsById?: Map<string, Login | undefined>): {
    latest_login: string | null;
    latest_machine: string | null;
    failover_note: string | null;
  } {
    const latestRun = runs.at(-1);
    const loginDisplay = (run: RunRow | undefined): string | null => {
      if (!run) return null;
      if (run.login_name) return run.login_name;
      if (run.login_id) return loginOf(run.login_id, loginsById)?.name ?? run.login_id;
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
    const scopeLead = scopeLeadId ? ledger.findLead(scopeLeadId) : undefined;
    const projectAccount = task.project_id === null
      ? null
      : scopeOwnAccount({ lead: scopeLead, project: ledger.getProject(task.project_id) });
    const fallbackRestingMs = projectAccount ? options.restingUntil(ledger.loginState(projectAccount), Date.now()) : undefined;
    const resting_until = projectRouter?.resting_until
      ?? routerStatus.resting_until
      ?? (fallbackRestingMs !== undefined ? new Date(fallbackRestingMs).toISOString() : null);
    const activeRev = task.state === 'ready' ? ledger.activeReview(task.id) : null;
    const taskSum = summarize(task.id);
    const workSum = summarize(work.id);
    const childrenRows = all.filter(({ parent_id }) => parent_id === taskId);
    const family = work.id === task.id ? [task, ...childrenRows] : [task, work, ...childrenRows];
    const childLatestMeta = ledger.latestRunsMeta(family.map(row => row.id));
    const childBatch = batchPresentContext(family, childLatestMeta, runs.map(run => run.id));
    const reports = ledger.reportsOfRuns([...childrenRows.flatMap(child => childLatestMeta.get(child.id) ?? []), ...runs]);
    const taskView = { ...present({ ...task, summary: taskSum }, { leadNames, handoffs, attentionCtx, batch: childBatch }), summary: taskSum };
    const workView = work.id === task.id ? taskView : { ...present({ ...work, summary: workSum }, { leadNames, handoffs, attentionCtx, batch: childBatch }), summary: workSum };
    const changes = ledger.listChanges({ taskId });
    const preferences = roundPreferences(changes);
    const rawInputs = ledger.listInputs(taskId);
    const modelView = ledger.taskModelSnapshot(task, rawInputs);
    const hydratedInputs = hydrateTaskInputsWithOrigin(rawInputs, taskId, task.project_id, {
      ledger: ledger as Ledger,
      isMachineConnected: options.isMachineConnected,
    });
    return {
      task: taskView,
      review: reviewView(task, changes),
      landable: landableOf(ledger, task),
      dispatch_info: dispatchInfoOf(task, runs, childBatch.loginsById),
      automation: {
        router_busy: Boolean(projectRouter?.turn ?? (task.project_id === null ? routerStatus.turn : null)),
        resting_until,
        active_review_id: activeRev?.id ?? null,
        active_review_state: activeRev?.state ?? null,
      },
      summary: taskSum,
      work: workView,
      children: childrenRows.map((child) => {
        const childSum = summarize(child.id);
        const latestMeta = childLatestMeta.get(child.id);
        return {
          ...present({ ...child, summary: childSum }, { leadNames, handoffs, attentionCtx, batch: childBatch }),
          summary: childSum,
          latest_run: latestMeta ? runMetaView(latestMeta, childBatch, reports) : null,
        };
      }),
      runs: runs.map(run => runView(run, childBatch, reports, preferences.get(run.id))),
      inputs: hydratedInputs.map((input) => {
        if (input.state !== 'queued') return input;
        const info = modelView.queued_meta.get(input.id);
        return { ...input, worker_model: info?.worker_model ?? null, kind: info?.kind ?? input.kind ?? 'followup' };
      }),
      worker_model: modelView.worker_model,
      worker_model_version: modelView.worker_model_version,
      queued_round: modelView.queued_round,
      releases: releaseView(task, runs),
      deliverables: taskDeliverables(task, runs),
      approvals: ledger.listApprovals(taskId).map((approval) => ({
        ...approval,
        task_model_version: modelView.worker_model_version,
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

  function listTasks({ response, url }: { response: ServerResponse; url: URL }): void {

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

  return { buildAttentionContext, listWorks, ended, byEnding, currentWorks, descendants, batchPresentContext, present, runMetaView, taskPage, listTasks };
}
