// Single shared task-fact extraction, canonical sorting, scope filtering, and view-gated
// projection pipeline for Dispatch Graph, Swimlanes, and List across Global Dispatch and Agent Worklines.
import { useQueryClient, type QueryKey } from '@tanstack/react-query';
import { useCallback, useEffect, useMemo, useState } from 'react';
import type { SetURLSearchParams } from 'react-router';
import { isTerminalTaskState, taskRecencyMs } from '@shared/task-semantics.ts';
import { PAGE, tasksQuery } from '@/lib/queries';
import type { Task } from '@/lib/types';
import { useStableTasks } from '../dispatch/use-stable-tasks';
import { parseReviewedTaskId, taskGroup, taskGroupOrder, taskMachine } from '../task-presentation';
import { executionView } from '../timeline/view-switch';
import {
  applyWorkScopeParams,
  dateWindow,
  inWorkScope,
  type DateWindowState,
  type WorkScopePreset,
} from './date-window';
import { isAccessRevokedError, purgeRevokedQueryData, useEndedTasks } from './use-ended-tasks';

export { isAccessRevokedError, parseReviewedTaskId, purgeRevokedQueryData };
export type TaskGroup = (typeof taskGroupOrder)[number];

export interface TaskFact {
  task: Task;
  group: TaskGroup;
  groupRank: number;
  recencyMs: number;
  windowTimeMs: number;
  isTerminal: boolean;
  needsOwnerAttention: boolean;
  reviewedTaskId: string | null;
  executor: string;
  machine: string;
  loginId: string | null;
}

const EMPTY_TASKS: readonly Task[] = [];
const EMPTY_FACTS: readonly TaskFact[] = [];

export function taskGroupRank(group: TaskGroup): number {
  return group === 'attention' ? 0 : group === 'active' ? 1 : group === 'pinned' ? 2 : 3;
}

export function extractTaskFact(task: Task): TaskFact {
  const group = taskGroup(task);
  const recencyMs = taskRecencyMs(task);
  return {
    task,
    group,
    groupRank: taskGroupRank(group),
    recencyMs,
    windowTimeMs: task.summary?.ended_at ? Date.parse(task.summary.ended_at) : recencyMs,
    isTerminal: isTerminalTaskState(task.state),
    needsOwnerAttention: group === 'attention',
    reviewedTaskId: parseReviewedTaskId(task),
    executor: task.assignment?.executor ?? task.latest_run?.executor ?? '',
    machine: taskMachine(task),
    loginId: task.latest_run?.login_id ?? task.assignment?.login_id ?? task.login_id ?? null,
  };
}

export function compareTaskFacts(a: TaskFact, b: TaskFact): number {
  return (a.groupRank - b.groupRank) || (b.recencyMs - a.recencyMs);
}

// Single-pass dedup + precomputed facts + canonical sort + per-project bucketing.
// Strictly derived from the current query snapshot; never cached across queries or projects.
export function buildTaskFactIndex(
  sources: readonly (readonly Task[] | undefined)[],
  options?: { excludeProjects?: ReadonlySet<string>; onlyProjectId?: string; bucketByProject?: boolean },
) {
  const exclude = options?.excludeProjects;
  const only = options?.onlyProjectId;
  const byId = new Map<string, TaskFact>();
  const facts: TaskFact[] = [];
  let hasLead = false;
  let hasRunning = false;

  for (const source of sources) {
    if (!source) continue;
    for (const item of source) {
      if (only !== undefined ? item.project_id !== only : Boolean(exclude && item.project_id && exclude.has(item.project_id))) {
        continue;
      }
      const existing = byId.get(item.id);
      if (existing) {
        // Older top listings can omit the immutable review binding. Never merge mutable state.
        if (existing.task.project_id === item.project_id && existing.task.review_of_json === undefined && item.review_of_json) {
          existing.task = { ...existing.task, review_of_json: item.review_of_json };
          existing.reviewedTaskId = parseReviewedTaskId(existing.task);
        }
        continue;
      }
      const fact = extractTaskFact(item);
      byId.set(item.id, fact);
      facts.push(fact);
      if (item.lead_id) hasLead = true;
      if (item.state === 'running') hasRunning = true;
    }
  }
  facts.sort(compareTaskFacts);

  const byProject = new Map<string, TaskFact[]>();
  if (options?.bucketByProject) {
    for (const fact of facts) {
      const pid = fact.task.project_id;
      if (!pid) continue;
      const bucket = byProject.get(pid);
      if (bucket) bucket.push(fact);
      else byProject.set(pid, [fact]);
    }
  }
  return { facts, byId, byProject, hasLead, hasRunning };
}

// Merge paged history facts not already in the base snapshot so switching projects never re-sorts
// unrelated projects. Concatenating baseScoped (already sorted) + extras lets TimSort merge linearly
// while preserving base-before-history stability on timestamp ties.
export function mergeHistoryFacts(
  baseScoped: readonly TaskFact[],
  baseById: ReadonlyMap<string, TaskFact>,
  historyTasks: readonly Task[],
  options?: { excludeProjects?: ReadonlySet<string>; scopeProjectId?: string },
) {
  if (historyTasks.length === 0) return { scopedFacts: baseScoped, allExtras: EMPTY_FACTS };
  const exclude = options?.excludeProjects;
  const scopePid = options?.scopeProjectId;
  const seen = new Set<string>();
  const allExtras: TaskFact[] = [];
  const scopedExtras: TaskFact[] = [];

  for (const item of historyTasks) {
    if (exclude && item.project_id && exclude.has(item.project_id)) continue;
    if (baseById.has(item.id) || seen.has(item.id)) continue;
    seen.add(item.id);
    const fact = extractTaskFact(item);
    allExtras.push(fact);
    if (!scopePid || item.project_id === scopePid) scopedExtras.push(fact);
  }
  if (scopedExtras.length === 0) return { scopedFacts: baseScoped, allExtras };
  const merged = [...baseScoped, ...scopedExtras].sort(compareTaskFacts);
  return { scopedFacts: merged, allExtras };
}

export function summarizeTaskFacts(sources: readonly (readonly TaskFact[])[]) {
  let running = 0;
  let queued = 0;
  let attention = 0;
  let scheduled = 0;
  let needsVerification = 0;
  const activeRunsByLogin = new Map<string, number>();
  const executors = new Set<string>();
  const machines = new Set<string>();

  const seen = new Set<string>();
  const occupied = new Set<string>();
  for (const list of sources) {
    for (const fact of list) {
      if (seen.has(fact.task.id)) continue;
      seen.add(fact.task.id);
      const state = fact.task.state;
      const run = fact.task.run_spans?.at(-1) ?? fact.task.latest_run;
      const active = (state === 'running' || state === 'stopping' || state === 'needs_verification')
        && run?.state !== 'ended';
      if (active && fact.loginId && !occupied.has(run?.id ?? fact.task.id)) {
        occupied.add(run?.id ?? fact.task.id);
        activeRunsByLogin.set(fact.loginId, (activeRunsByLogin.get(fact.loginId) ?? 0) + 1);
      }
      if (state === 'running') {
        running += 1;
      } else if (state === 'queued') queued += 1;
      else if (state === 'waiting_timer') scheduled += 1;
      else if (state === 'needs_verification') needsVerification += 1;
      if (fact.needsOwnerAttention) attention += 1;
      if (fact.executor) executors.add(fact.executor);
      if (fact.machine) machines.add(fact.machine);
    }
  }
  return { running, queued, attention, scheduled, needsVerification, activeRunsByLogin, executors, machines };
}

export function selectScopedTasks(
  scopedFacts: readonly TaskFact[],
  win: Pick<DateWindowState, 'scope' | 'dateStart' | 'explicitStart' | 'explicitEnd' | 'recentCutoffMs'>,
  predicate?: (fact: TaskFact) => boolean,
) {
  let recentEnded48hCount = 0;
  const filteredTasks: Task[] = [];
  for (const fact of scopedFacts) {
    if (fact.isTerminal && !(fact.windowTimeMs < win.recentCutoffMs)) recentEnded48hCount += 1;
    if (!inWorkScope(fact.task, win, fact.windowTimeMs)) continue;
    if (predicate && !predicate(fact)) continue;
    filteredTasks.push(fact.task);
  }
  return { filteredTasks, recentEnded48hCount };
}

// Preserve stable group ordering in a single pass. Returns `tasks` directly when already
// monotonic so `useTaskHierarchy(listTasks, visibleTasks)` hits its O(1) identity fast path.
export function orderTasksByGroup(tasks: readonly Task[], factById?: ReadonlyMap<string, TaskFact>): readonly Task[] {
  if (tasks.length <= 1) return tasks;
  let lastRank = -1;
  let monotonic = true;
  for (const task of tasks) {
    const rank = factById?.get(task.id)?.groupRank ?? taskGroupRank(taskGroup(task));
    if (rank < lastRank) { monotonic = false; break; }
    lastRank = rank;
  }
  if (monotonic) return tasks;
  const buckets: [Task[], Task[], Task[], Task[]] = [[], [], [], []];
  for (const task of tasks) {
    buckets[factById?.get(task.id)?.groupRank ?? taskGroupRank(taskGroup(task))]!.push(task);
  }
  return [...buckets[0], ...buckets[1], ...buckets[2], ...buckets[3]];
}

export function shouldLoadEndedTasks(
  win: Pick<DateWindowState, 'scope' | 'invalidDates'>,
  allowEnded: boolean,
): boolean {
  if (win.invalidDates || !allowEnded) return false;
  return win.scope === 'all' || win.scope === 'custom' || win.scope === '48h';
}

export function useExecutionPipeline(cfg: {
  params: URLSearchParams;
  setParams: SetURLSearchParams;
  hasListing: boolean;
  hasBaseError: boolean;
  baseRevoked?: boolean;
  extraRevokeKeys?: readonly QueryKey[];
  filterKeySuffix: string;
  baseSources: readonly (readonly Task[] | undefined)[];
  excludeProjects?: ReadonlySet<string>;
  onlyProjectId?: string;
  scopeProjectId?: string;
  bucketByProject?: boolean;
  ended: { project: string; lead: string; allowEnded: boolean };
  knownSubLeads?: boolean;
  memberFilter?: string;
  filterPredicate?: (fact: TaskFact) => boolean;
  groupListTasks?: boolean;
}) {
  const { params, setParams } = cfg;
  const client = useQueryClient();
  const baseRevoked = Boolean(cfg.baseRevoked);
  const effectiveHasListing = !baseRevoked && cfg.hasListing;
  const [windowAnchor] = useState(() => Date.now());
  const win = useMemo(() => dateWindow(params, windowAnchor), [params, windowAnchor]);
  const viewMode = executionView(params.get('view'));
  const selectedTaskId = params.get('task') || null;
  const searchText = params.get('q') ?? '';
  const endedEnabled = !baseRevoked && shouldLoadEndedTasks(win, cfg.ended.allowEnded);
  const history = useEndedTasks(
    cfg.ended.project,
    cfg.ended.lead,
    searchText,
    endedEnabled,
    win.scope === 'all' ? undefined : win.dateStart,
    win.scope === 'custom' ? win.dateEnd : undefined,
  );
  useEffect(() => {
    if (!baseRevoked) return;
    purgeRevokedQueryData(client, [
      tasksQuery.queryKey,
      [PAGE, 'ended-tasks'],
      [PAGE, 'task'],
      [PAGE, 'v1-dispatch-diagnostics'],
      ...(cfg.extraRevokeKeys ?? []),
    ]);
  }, [baseRevoked, client, cfg.extraRevokeKeys]);
  const [s0, s1, s2, s3] = baseRevoked ? [] : cfg.baseSources;
  const baseIndex = useMemo(
    () => buildTaskFactIndex([s0, s1, s2, s3], {
      excludeProjects: cfg.excludeProjects,
      onlyProjectId: cfg.onlyProjectId,
      bucketByProject: cfg.bucketByProject,
    }),
    [s0, s1, s2, s3, cfg.excludeProjects, cfg.onlyProjectId, cfg.bucketByProject],
  );
  const baseScoped = useMemo(
    () => (cfg.scopeProjectId ? (baseIndex.byProject.get(cfg.scopeProjectId) ?? EMPTY_FACTS) : baseIndex.facts),
    [baseIndex, cfg.scopeProjectId],
  );
  const historyTasks = baseRevoked || !endedEnabled || history.revoked ? EMPTY_TASKS : history.tasks;
  const { scopedFacts: projectFacts, allExtras } = useMemo(
    () => mergeHistoryFacts(baseScoped, baseIndex.byId, historyTasks, {
      excludeProjects: cfg.excludeProjects,
      scopeProjectId: cfg.onlyProjectId ?? (cfg.scopeProjectId || undefined),
    }),
    [baseScoped, baseIndex.byId, historyTasks, cfg.excludeProjects, cfg.onlyProjectId, cfg.scopeProjectId],
  );
  const hasSubLeads = Boolean(cfg.knownSubLeads || baseIndex.hasLead || allExtras.some((f) => Boolean(f.task.lead_id)));
  const hasRunning = baseIndex.hasRunning || allExtras.some((f) => f.task.state === 'running');
  const scopedFacts = useMemo(() => {
    if (!cfg.memberFilter || cfg.memberFilter === 'all') return projectFacts;
    return projectFacts.filter((f) => (cfg.memberFilter === 'root' ? !f.task.lead_id : f.task.lead_id === cfg.memberFilter));
  }, [projectFacts, cfg.memberFilter]);
  const factById = useMemo(() => {
    if (allExtras.length === 0) return baseIndex.byId;
    const map = new Map(baseIndex.byId);
    for (const fact of allExtras) map.set(fact.task.id, fact);
    return map;
  }, [baseIndex.byId, allExtras]);
  // View and inspector navigation replace URLSearchParams even when the time bounds are unchanged.
  const { scope, dateStart, explicitStart, explicitEnd, recentCutoffMs } = win;
  const { filteredTasks, recentEnded48hCount } = useMemo(
    () => selectScopedTasks(scopedFacts, { scope, dateStart, explicitStart, explicitEnd, recentCutoffMs }, cfg.filterPredicate),
    [scopedFacts, scope, dateStart, explicitStart, explicitEnd, recentCutoffMs, cfg.filterPredicate],
  );
  const filterKey = `${win.scope}|${win.from}|${win.to}|${cfg.filterKeySuffix}|${searchText.trim().toLowerCase()}`;
  const stable = useStableTasks(
    filteredTasks,
    effectiveHasListing ? filterKey : null,
    selectedTaskId,
    viewMode === 'list',
    history.appendedIds,
  );
  const graphTasks = stable.visibleTasks;
  const listTasks = useMemo(() => {
    if (viewMode !== 'list') return EMPTY_TASKS;
    return cfg.groupListTasks ? orderTasksByGroup(stable.visibleTasks, factById) : stable.visibleTasks;
  }, [viewMode, cfg.groupListTasks, stable.visibleTasks, factById]);

  const selectScope = useCallback((preset: WorkScopePreset) => {
    const next = new URLSearchParams(params);
    applyWorkScopeParams(next, preset);
    setParams(next, { replace: true });
  }, [params, setParams]);

  const selectTimelineTask = useCallback((taskId: string, runId?: string) => {
    const next = new URLSearchParams(params);
    next.set('task', taskId);
    if (runId) next.set('run', runId);
    else next.delete('run');
    setParams(next);
  }, [params, setParams]);

  return {
    win,
    viewMode,
    hasListing: effectiveHasListing,
    selectedTaskId,
    searchText,
    selectScope,
    selectTimelineTask,
    history,
    baseIndex,
    projectFacts,
    allExtras,
    factById,
    hasSubLeads,
    hasRunning,
    recentEnded48hCount,
    stable,
    graphTasks,
    listTasks,
    complete: !baseRevoked && !cfg.hasBaseError && (!history.enabled || (history.query.isSuccess && !history.query.isFetching && !history.query.hasNextPage)),
    selectedTaskSummary: baseRevoked || !selectedTaskId ? undefined : stable.visibleTasks.find(task => task.id === selectedTaskId),
  };
}
