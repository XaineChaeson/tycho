// Pure SSOT derivation for Wave 2F Thread Cockpit & Overview Micro-Projection:
// - Explicit lifecycle state machine rail (`queued -> running -> [review] -> ready -> [landing] -> done`)
//   with optional stages omitted unless applicable (Occam's razor).
// - Exception branch anchoring (`waiting_person` / `held` / `review_held` / `abandoned` /
//   `waiting_timer` / `needs_verification`) beneath the blocked stage without overwriting the rail.
// - Live ball ownership, real-time execution pulse, round/rework loop capsules, deliverable anchors,
//   and compact overview micro-projections shared across Agent Work, Companion Rail, and Dispatch List.
import { lostLine, queuedWaitReason, taskLine } from '@shared/labels.ts';
import { pullRequestReading } from '@shared/pull-request.ts';
import {
  isTaskDelegatedReady,
  isTaskInReview,
  isTaskReadyForOwner,
  isTaskReviewHeld,
  isTerminalTaskState,
} from '@shared/task-semantics.ts';
import type { Site } from '@/lib/timeline';
import type { Run, Task, TaskPage } from '@/lib/types';
import { formatDurationCompact, formatElapsedCompact, humanizeDisplayPath } from '../primitives';
import { taskExecutionLabel } from '../task-presentation';
import type en from './en.json';

export type WorkCopyKey = keyof typeof en;
export type WorkCopyFn = (key: WorkCopyKey, params?: Record<string, string | number>) => string;

export type LifecycleStageId = 'queued' | 'running' | 'review' | 'ready' | 'landing' | 'done';
export type StageNodeState = 'completed' | 'active' | 'blocked' | 'upcoming';
export type CockpitTone = 'running' | 'waiting' | 'failed' | 'success' | 'review' | 'ended';

export interface LifecycleStageNode {
  id: LifecycleStageId;
  label: string;
  status: StageNodeState;
  tone: CockpitTone;
}

export type BranchKind =
  | 'waiting_person'
  | 'held'
  | 'review_held'
  | 'abandoned'
  | 'waiting_timer'
  | 'needs_verification'
  | 'queued_blocked';

export interface LifecycleBranch {
  kind: BranchKind;
  anchorStage: LifecycleStageId;
  anchorIndex: number;
  title: string;
  reason: string | null;
  tone: CockpitTone;
  openApprovalId: string | null;
  reviewTaskId: string | null;
  canResume: boolean;
  openDiag: boolean;
}

export interface ThreadLifecycleModel {
  stages: LifecycleStageNode[];
  activeStageId: LifecycleStageId;
  branch: LifecycleBranch | null;
}

export interface BallOwnershipModel {
  label: string;
  detail: string | null;
  elapsed: string | null;
  tone: CockpitTone;
  reviewTaskId: string | null;
}

export interface LivePulseModel {
  stepText: string;
  heartbeatText: string;
  heartbeatAgeSec: number;
  stale: boolean;
  calls: number;
  failures: number;
}

export type RoundLoopEntry =
  | {
      kind: 'run';
      run: Run;
      round: number;
      executor: string;
      status: 'running' | 'done' | 'failed' | 'interrupted' | 'waiting';
      selected: boolean;
      elapsed: string;
    }
  | {
      kind: 'review';
      id: string;
      title: string;
      status: 'pass' | 'reject' | 'cannot' | 'running';
    };

export interface DeliverableAnchorModel {
  prUrl: string | null;
  prLabel: string | null;
  prStatus: 'merged' | 'merging' | 'ready' | 'linked' | 'problem' | null;
  prProblem: string | null;
  branch: string | null;
  shortCommit: string | null;
  reportCount: number;
  artifactCount: number;
  hasAny: boolean;
}

export interface TaskMicroProjection {
  stage: string;
  owner: string | null;
  tone: CockpitTone;
}

const STAGE_KEY: Record<LifecycleStageId, WorkCopyKey> = {
  queued: 'stage.queued',
  running: 'stage.running',
  review: 'stage.review',
  ready: 'stage.ready',
  landing: 'stage.landing',
  done: 'stage.done',
};

function hasReviewStage(task: Task, detail?: TaskPage): boolean {
  if (task.review_of_json || detail?.review?.of) return false;
  return Boolean(
    task.independent_review
      || task.active_review
      || task.review_gate
      || detail?.review?.needs_review
      || detail?.review?.gate
      || (detail?.review?.reviews.length ?? 0) > 0,
  );
}

function hasLandingStage(task: Task, runs: readonly Run[], detail?: TaskPage): boolean {
  const land = detail?.landable;
  if (land && (land.landable || land.already_integrated || land.active_landing_task_id || land.pr)) {
    return true;
  }
  const releases = detail?.releases;
  if (releases && (releases.packages.length > 0 || releases.intent || releases.last)) {
    return true;
  }
  const candidates = runs.length > 0 ? runs : task.latest_run ? [task.latest_run] : [];
  return candidates.some((run) => {
    const pr = pullRequestReading(run.receipt);
    return Boolean(pr && 'url' in pr);
  });
}

function cleanReason(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  return humanizeDisplayPath(trimmed);
}

export function deriveThreadLifecycle(
  task: Task,
  runs: readonly Run[],
  detail: TaskPage | undefined,
  copy: WorkCopyFn,
  nowMs = Date.now(),
): ThreadLifecycleModel {
  const includeReview = hasReviewStage(task, detail);
  const includeLanding = hasLandingStage(task, runs, detail);

  const stageIds: LifecycleStageId[] = ['queued', 'running'];
  if (includeReview) stageIds.push('review');
  stageIds.push('ready');
  if (includeLanding) stageIds.push('landing');
  stageIds.push('done');

  const inReview = isTaskInReview(task);
  const reviewHeld = isTaskReviewHeld(task);
  const land = detail?.landable ?? null;
  const hasRuns = runs.length > 0 || Boolean(task.latest_run || task.run_spans?.length);
  const openApproval = detail?.approvals?.find((card) => card.state === 'open') ?? null;

  let activeStageId: LifecycleStageId = 'queued';
  let activeTone: CockpitTone = 'running';
  let blocked = false;
  let branch: Omit<LifecycleBranch, 'anchorIndex'> | null = null;

  if (task.state === 'done') {
    if (includeLanding && (land?.active_landing_task_id || (land?.landable && !land.already_integrated))) {
      activeStageId = 'landing';
      activeTone = land.active_landing_task_id ? 'running' : 'waiting';
    } else {
      activeStageId = 'done';
      activeTone = 'success';
    }
  } else if (task.state === 'abandoned') {
    activeStageId = hasRuns ? 'running' : 'queued';
    activeTone = 'ended';
    blocked = true;
    branch = {
      kind: 'abandoned',
      anchorStage: activeStageId,
      title: copy('branch.abandoned'),
      reason: cleanReason(task.reason) ?? cleanReason(taskLine(task, nowMs)),
      tone: 'ended',
      openApprovalId: null,
      reviewTaskId: null,
      canResume: false,
      openDiag: false,
    };
  } else if (task.state === 'waiting_person') {
    activeStageId = hasRuns ? 'running' : 'queued';
    activeTone = 'waiting';
    blocked = true;
    const firstQuestion = openApproval?.questions?.[0]?.question;
    branch = {
      kind: 'waiting_person',
      anchorStage: activeStageId,
      title: copy('branch.waiting_person'),
      reason: cleanReason(firstQuestion ?? task.reason ?? taskLine(task, nowMs)),
      tone: 'waiting',
      openApprovalId: openApproval?.id ?? null,
      reviewTaskId: null,
      canResume: !openApproval,
      openDiag: false,
    };
  } else if (task.state === 'held') {
    activeStageId = hasRuns ? 'running' : 'queued';
    const isBreaker = Boolean(task.reason && /breaker_open|BREAKER_OPEN|auth|熔断/i.test(task.reason)); // i18n-ignore
    activeTone = isBreaker ? 'failed' : 'waiting';
    blocked = true;
    branch = {
      kind: 'held',
      anchorStage: activeStageId,
      title: copy('branch.held'),
      reason: cleanReason(task.reason) ?? cleanReason(taskLine(task, nowMs)),
      tone: activeTone,
      openApprovalId: null,
      reviewTaskId: null,
      canResume: true,
      openDiag: false,
    };
  } else if (task.state === 'ready') {
    if (reviewHeld && includeReview) {
      activeStageId = 'review';
      activeTone = 'waiting';
      blocked = true;
      const gate = detail?.review?.gate ?? task.review_gate ?? null;
      branch = {
        kind: 'review_held',
        anchorStage: 'review',
        title: copy('branch.review_held'),
        reason: cleanReason(gate?.review_reason ?? gate?.message ?? task.accept_blocked),
        tone: 'waiting',
        openApprovalId: null,
        reviewTaskId: task.active_review ?? gate?.review_task_id ?? detail?.review?.reviews.at(-1)?.id ?? null,
        canResume: false,
        openDiag: false,
      };
    } else if (inReview && includeReview) {
      activeStageId = 'review';
      activeTone = 'review';
    } else {
      activeStageId = 'ready';
      activeTone = isTaskReadyForOwner(task) ? 'waiting' : 'running';
    }
  } else if (task.state === 'running' || task.state === 'stopping') {
    activeStageId = 'running';
    activeTone = 'running';
  } else if (task.state === 'needs_verification') {
    activeStageId = 'running';
    activeTone = 'waiting';
    blocked = true;
    branch = {
      kind: 'needs_verification',
      anchorStage: 'running',
      title: copy('branch.needs_verification'),
      reason: cleanReason(lostLine(task.lost, nowMs) ?? task.reason),
      tone: 'waiting',
      openApprovalId: null,
      reviewTaskId: null,
      canResume: false,
      openDiag: false,
    };
  } else if (task.state === 'waiting_timer') {
    activeStageId = hasRuns ? 'running' : 'queued';
    activeTone = 'waiting';
    blocked = true;
    branch = {
      kind: 'waiting_timer',
      anchorStage: activeStageId,
      title: copy('branch.waiting_timer'),
      reason: cleanReason(taskLine(task, nowMs)),
      tone: 'waiting',
      openApprovalId: null,
      reviewTaskId: null,
      canResume: false,
      openDiag: false,
    };
  } else {
    // draft / queued
    activeStageId = 'queued';
    activeTone = 'running';
    const waitReason = task.state === 'queued' ? cleanReason(queuedWaitReason(task, nowMs)) : null;
    if (waitReason) {
      blocked = true;
      activeTone = 'waiting';
      branch = {
        kind: 'queued_blocked',
        anchorStage: 'queued',
        title: copy('branch.queued_blocked'),
        reason: waitReason,
        tone: 'waiting',
        openApprovalId: null,
        reviewTaskId: null,
        canResume: false,
        openDiag: true,
      };
    }
  }

  const activeIdx = Math.max(0, stageIds.indexOf(activeStageId));
  const stages: LifecycleStageNode[] = stageIds.map((id, idx) => {
    if (idx < activeIdx) {
      return { id, label: copy(STAGE_KEY[id]), status: 'completed', tone: 'success' };
    }
    if (idx === activeIdx) {
      const terminalDone = id === 'done' && task.state === 'done';
      return {
        id,
        label: copy(STAGE_KEY[id]),
        status: terminalDone ? 'completed' : blocked ? 'blocked' : 'active',
        tone: terminalDone ? 'success' : activeTone,
      };
    }
    return { id, label: copy(STAGE_KEY[id]), status: 'upcoming', tone: 'ended' };
  });

  return {
    stages,
    activeStageId,
    branch: branch
      ? { ...branch, anchorIndex: Math.max(0, stageIds.indexOf(branch.anchorStage)) }
      : null,
  };
}

function compactActorDetail(task: Task, activeRun: Run | null): string | null {
  const label = taskExecutionLabel(task, activeRun ?? undefined);
  return label || null;
}

export function deriveBallOwner(
  task: Task,
  activeRun: Run | null,
  detail: TaskPage | undefined,
  copy: WorkCopyFn,
  nowMs = Date.now(),
): BallOwnershipModel {
  const actorDetail = compactActorDetail(task, activeRun);
  const runElapsed = activeRun
    ? (activeRun.state === 'ended' && !activeRun.ended_at
      ? null
      : formatElapsedCompact(activeRun.started_at ?? activeRun.created_at, activeRun.ended_at, nowMs))
    : null;
  const elapsed = runElapsed && runElapsed !== '—' ? runElapsed : null;

  if (task.state === 'running' || task.state === 'stopping') {
    return {
      label: copy(task.state === 'stopping' ? 'ball.workerStopping' : 'ball.workerRunning'),
      detail: actorDetail,
      elapsed,
      tone: 'running',
      reviewTaskId: null,
    };
  }

  if (task.state === 'queued' || task.state === 'draft') {
    const preferExec = task.prefer?.executor;
    return {
      label: preferExec ? copy('ball.queuedPrefer', { executor: preferExec }) : copy('ball.queued'),
      detail: actorDetail,
      elapsed: null,
      tone: task.waiting ? 'waiting' : 'running',
      reviewTaskId: null,
    };
  }

  if (task.state === 'waiting_person') {
    return {
      label: copy('ball.waitingPerson'),
      detail: actorDetail,
      elapsed,
      tone: 'waiting',
      reviewTaskId: null,
    };
  }

  if (task.state === 'held') {
    return {
      label: copy('ball.held'),
      detail: actorDetail,
      elapsed,
      tone: 'waiting',
      reviewTaskId: null,
    };
  }

  if (task.state === 'waiting_timer') {
    return {
      label: copy('ball.waitingTimer'),
      detail: actorDetail,
      elapsed: null,
      tone: 'waiting',
      reviewTaskId: null,
    };
  }

  if (task.state === 'needs_verification') {
    return {
      label: copy('ball.verifying'),
      detail: actorDetail,
      elapsed,
      tone: 'waiting',
      reviewTaskId: null,
    };
  }

  if (task.state === 'ready') {
    const gate = detail?.review?.gate ?? task.review_gate ?? null;
    const reviewTaskId = task.active_review ?? gate?.review_task_id ?? detail?.review?.reviews.at(-1)?.id ?? null;
    if (isTaskReviewHeld(task)) {
      return {
        label: copy('ball.reviewHeld'),
        detail: actorDetail,
        elapsed,
        tone: 'waiting',
        reviewTaskId,
      };
    }
    if (isTaskInReview(task)) {
      return {
        label: copy('ball.reviewRunning'),
        detail: actorDetail,
        elapsed,
        tone: 'review',
        reviewTaskId,
      };
    }
    if (isTaskDelegatedReady(task)) {
      const lead = task.lead_name?.trim();
      return {
        label: lead ? copy('ball.leadAccepting', { lead }) : copy('ball.routerAccepting'),
        detail: actorDetail,
        elapsed,
        tone: 'running',
        reviewTaskId: null,
      };
    }
    return {
      label: copy('ball.ownerAccept'),
      detail: actorDetail,
      elapsed,
      tone: 'waiting',
      reviewTaskId: null,
    };
  }

  if (task.state === 'done') {
    const land = detail?.landable;
    if (land?.active_landing_task_id) {
      return {
        label: copy('ball.landingActive'),
        detail: actorDetail,
        elapsed,
        tone: 'running',
        reviewTaskId: null,
      };
    }
    if (land?.landable && !land.already_integrated) {
      return {
        label: copy('ball.landingReady'),
        detail: actorDetail,
        elapsed,
        tone: 'waiting',
        reviewTaskId: null,
      };
    }
    if (land?.already_integrated) {
      return {
        label: copy('ball.landed'),
        detail: actorDetail,
        elapsed,
        tone: 'success',
        reviewTaskId: null,
      };
    }
    return {
      label: copy('ball.done'),
      detail: actorDetail,
      elapsed,
      tone: 'success',
      reviewTaskId: null,
    };
  }

  return {
    label: copy('ball.abandoned'),
    detail: actorDetail,
    elapsed,
    tone: 'ended',
    reviewTaskId: null,
  };
}

export function deriveLivePulse(
  site: Site,
  heartbeatMs: number | null,
  copy: WorkCopyFn,
  nowMs = Date.now(),
): LivePulseModel {
  let stepText: string | null = null;
  if (site.retrying) {
    stepText = site.retrying.attempt !== undefined
      ? copy('pulse.retrying', { attempt: site.retrying.attempt, max: site.retrying.maxRetries ?? '?' })
      : copy('pulse.retryingSimple');
  } else {
    for (let i = site.rows.length - 1; i >= 0; i -= 1) {
      const row = site.rows[i]!;
      if (row.kind === 'tool') {
        stepText = row.call.title || row.call.name || row.call.category;
        break;
      }
      if (row.kind === 'group' && row.tools.length > 0) {
        const runningTool = row.tools.findLast((item) => item.status === 'running') ?? row.tools[row.tools.length - 1]!;
        stepText = runningTool.call.title || runningTool.call.name || runningTool.call.category;
        break;
      }
      if (row.kind === 'thinking' && row.live) {
        stepText = copy('pulse.thinking');
        break;
      }
    }
  }

  if (!stepText) {
    stepText = site.calls > 0
      ? copy('pulse.stepsProgressed', { calls: site.calls })
      : copy('pulse.waitingFirst');
  }

  const ageMs = heartbeatMs !== null ? Math.max(0, nowMs - heartbeatMs) : 0;
  const heartbeatAgeSec = Math.floor(ageMs / 1000);
  const heartbeatText = heartbeatMs === null || heartbeatAgeSec <= 2
    ? copy('pulse.heartbeatJustNow')
    : copy('pulse.heartbeat', { age: formatDurationCompact(ageMs) });

  return {
    stepText: humanizeDisplayPath(stepText),
    heartbeatText,
    heartbeatAgeSec,
    stale: heartbeatMs !== null && heartbeatAgeSec >= 120,
    calls: site.calls,
    failures: site.failures,
  };
}

function classifyRunStatus(run: Run): 'running' | 'done' | 'failed' | 'interrupted' | 'waiting' {
  if (run.state === 'running' || run.state === 'launching' || run.state === 'stopping') return 'running';
  if (run.state === 'unknown') return 'waiting';
  if (run.receipt?.status === 'done' || run.exit_kind === 'completed') return 'done';
  if (run.receipt?.status === 'waiting') return 'waiting';
  if (run.exit_kind === 'interrupted') return 'interrupted';
  return 'failed';
}

export function deriveRoundLoop(
  runs: readonly Run[],
  activeRunId: string | null,
  detail: TaskPage | undefined,
  nowMs = Date.now(),
): RoundLoopEntry[] {
  const reviews = detail?.review?.reviews ?? [];
  if (runs.length <= 1 && reviews.length === 0) return [];

  const entries: RoundLoopEntry[] = [];
  const placedReviews = new Set<string>();

  // Attach each review right after the worker round it judged: match direct `verdict.run_id`
  // when supplied (e.g. unit fixtures), otherwise place chronologically right after the latest
  // worker round that started before `verdict.at` so rework loops render `R1 -> 复核 ✗ -> R2`.
  const reviewAfterRun = new Map<string, typeof reviews>();
  for (const rev of reviews) {
    const boundRunId = rev.verdict?.run_id;
    let match = boundRunId ? runs.find((run) => run.id === boundRunId) : undefined;
    if (!match && rev.verdict?.at) {
      const verdictMs = Date.parse(rev.verdict.at);
      if (Number.isFinite(verdictMs)) {
        for (let i = runs.length - 1; i >= 0; i -= 1) {
          const run = runs[i]!;
          const runStartMs = Date.parse(run.started_at ?? run.created_at);
          if (Number.isFinite(runStartMs) && runStartMs <= verdictMs) {
            match = run;
            break;
          }
        }
      }
    }
    if (match) {
      const bucket = reviewAfterRun.get(match.id) ?? [];
      bucket.push(rev);
      reviewAfterRun.set(match.id, bucket);
      placedReviews.add(rev.id);
    }
  }

  runs.forEach((run, index) => {
    entries.push({
      kind: 'run',
      run,
      round: index + 1,
      executor: run.executor ?? 'run',
      status: classifyRunStatus(run),
      selected: run.id === activeRunId,
      elapsed: formatElapsedCompact(run.started_at ?? run.created_at, run.ended_at, nowMs),
    });

    const attached = reviewAfterRun.get(run.id) ?? [];
    for (const rev of attached) {
      entries.push({
        kind: 'review',
        id: rev.id,
        title: rev.title,
        status: rev.verdict?.result ?? (isTerminalTaskState(rev.state) ? 'cannot' : 'running'),
      });
    }
  });

  // Trailing reviews not pinned to a specific earlier run (e.g., active independent review).
  for (const rev of reviews) {
    if (placedReviews.has(rev.id)) continue;
    entries.push({
      kind: 'review',
      id: rev.id,
      title: rev.title,
      status: rev.verdict?.result ?? (isTerminalTaskState(rev.state) ? 'cannot' : 'running'),
    });
  }

  return entries;
}

function shortPrLabel(url: string): string {
  const match = url.match(/\/(?:pull|merge_requests|pulls)\/(\d+)\b/i);
  return match ? `PR #${match[1]}` : 'PR';
}

export function deriveDeliverableAnchors(
  activeRun: Run | null,
  runs: readonly Run[],
  detail: TaskPage | undefined,
): DeliverableAnchorModel {
  const current = activeRun !== null && activeRun.id === runs.at(-1)?.id;
  const prReading = pullRequestReading(activeRun?.receipt);
  const land = detail?.landable ?? null;

  let prUrl: string | null = null;
  let prProblem: string | null = null;
  let prStatus: DeliverableAnchorModel['prStatus'] = null;

  if (current && land?.pr) {
    prUrl = land.pr;
    prStatus = land.already_integrated
      ? 'merged'
      : land.active_landing_task_id
        ? 'merging'
        : land.landable
          ? 'ready'
          : 'linked';
  } else if (prReading && 'url' in prReading) {
    prUrl = prReading.url;
    prStatus = 'linked';
  } else if (prReading && 'problem' in prReading) {
    prProblem = prReading.problem;
    prStatus = 'problem';
  } else if (current && activeRun && activeRun.state !== 'ended') {
    // A running rework round inherits the PR opened by an earlier round until it settles its own receipt.
    for (let i = runs.length - 2; i >= 0; i -= 1) {
      const earlierPr = pullRequestReading(runs[i]?.receipt);
      if (earlierPr && 'url' in earlierPr) {
        prUrl = earlierPr.url;
        prStatus = 'linked';
        break;
      }
    }
  }

  const artifacts = activeRun?.receipt?.artifacts ?? [];
  const branchArtifact = artifacts.find((art) => art.kind === 'branch' && typeof art.ref === 'string');
  const commitArtifact = artifacts.find((art) => art.kind === 'commit' && typeof art.ref === 'string');
  const branch = typeof branchArtifact?.ref === 'string' ? branchArtifact.ref.trim() || null : null;
  const rawCommit = (current && land?.commit) || (typeof commitArtifact?.ref === 'string' ? commitArtifact.ref.trim() : null);
  const shortCommit = rawCommit ? rawCommit.slice(0, 7) : null;

  const releases = detail?.releases;
  const fetch = activeRun
    ? (releases?.earlier_fetches?.find((item) => item.run_id === activeRun.id)
      ?? (releases?.fetch?.run_id === activeRun.id ? releases.fetch : null))
    : null;
  const registeredCount = fetch?.registered?.files?.length ?? 0;
  const packageCount = activeRun ? (releases?.packages?.filter((pkg) => pkg.run_id === activeRun.id).length ?? 0) : 0;
  const deliverableFiles = detail?.deliverables?.length ?? 0;
  const reportCount = activeRun?.report_files?.length ?? 0;
  const artifactCount = registeredCount + packageCount + deliverableFiles;

  return {
    prUrl,
    prLabel: prUrl ? shortPrLabel(prUrl) : null,
    prStatus,
    prProblem,
    branch,
    shortCommit,
    reportCount,
    artifactCount,
    hasAny: Boolean(prUrl || prProblem || branch || shortCommit || reportCount > 0 || artifactCount > 0),
  };
}

export function deriveTaskMicroProjection(task: Task, copy: WorkCopyFn): TaskMicroProjection {
  const executor = task.assignment?.executor ?? task.latest_run?.executor ?? null;

  if (task.state === 'running' || task.state === 'stopping') {
    return {
      stage: copy('stage.running'),
      owner: executor ?? copy('micro.worker'),
      tone: 'running',
    };
  }
  if (task.state === 'waiting_person') {
    return {
      stage: copy('stage.running'),
      owner: copy('micro.waitingPerson'),
      tone: 'waiting',
    };
  }
  if (task.state === 'held') {
    return {
      stage: copy('branch.held'),
      owner: copy('micro.held'),
      tone: 'waiting',
    };
  }
  if (task.state === 'ready') {
    if (isTaskReviewHeld(task)) {
      return {
        stage: copy('stage.review'),
        owner: copy('micro.reviewHeld'),
        tone: 'waiting',
      };
    }
    if (isTaskInReview(task)) {
      return {
        stage: copy('stage.review'),
        owner: copy('micro.reviewing'),
        tone: 'review',
      };
    }
    if (isTaskDelegatedReady(task)) {
      const lead = task.lead_name?.trim();
      return {
        stage: copy('stage.ready'),
        owner: lead ? copy('micro.leadAccept', { lead }) : copy('micro.routerAccept'),
        tone: 'running',
      };
    }
    return {
      stage: copy('stage.ready'),
      owner: copy('micro.ownerAccept'),
      tone: 'waiting',
    };
  }
  if (task.state === 'queued' || task.state === 'draft') {
    const reason = task.state === 'queued' ? cleanReason(queuedWaitReason(task)) : null;
    return {
      stage: copy('stage.queued'),
      owner: reason ?? copy('micro.queued'),
      tone: reason ? 'waiting' : 'ended',
    };
  }
  if (task.state === 'waiting_timer') {
    return {
      stage: copy('stage.queued'),
      owner: copy('micro.timer'),
      tone: 'waiting',
    };
  }
  if (task.state === 'needs_verification') {
    return {
      stage: copy('stage.running'),
      owner: copy('micro.verifying'),
      tone: 'waiting',
    };
  }
  if (task.state === 'done') {
    return {
      stage: copy('stage.done'),
      owner: null,
      tone: 'success',
    };
  }
  return {
    stage: copy('branch.abandoned'),
    owner: null,
    tone: 'ended',
  };
}
