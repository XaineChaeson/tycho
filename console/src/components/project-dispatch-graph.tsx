// Lightweight visual dispatch topology for a project's works and derived child threads.
// Supports two switchable views with zero external graph dependencies:
// - `hud`: 45-degree chamfered PCB blueprint with copper traces, solder pads, and telemetry codes.
// - `trace`: Chronological Gantt swimlanes with dispatch sequence numbers, time ruler, wait vs run bars, and parent span brackets.
import { CalendarRange, Moon, Sun } from 'lucide-react';
import { useEffect, useId, useMemo, useState } from 'react';
import { taskLine, taskStateLabels } from '@shared/labels.ts';
import { parseLoginName } from '@shared/logins.ts';
import { isActiveExecutionState, isScheduledTaskState, isTerminalTaskState } from '@shared/task-semantics.ts';
import { formatTime } from '@shared/time.ts';
import { toneOf, type Tone } from '@/components/bits';
import { useI18n, type TranslationParams } from '@/lib/i18n';
import { resolveMachineDisplayName } from '@/lib/machines';
import type { Machine, Project, ProjectLead, Task, TaskAssignment, TaskRunSpan } from '@/lib/types';
import { cn } from '@/lib/utils';

type TranslateFn = (key: string, params?: TranslationParams) => string;

export type DispatchGraphMode = 'hud' | 'trace';
type GanttZoom = 'auto' | '1h' | '6h' | '24h';
type HistoryScope = 'active' | '6h' | '24h' | 'custom' | 'all';

const CANVAS_TONE_KEY = 'tycho.dispatchGraphTone';
const FALLBACK_RECENT_DONE = 3;
const GANTT_TICKS = [0, 0.25, 0.5, 0.75, 1] as const;
const ULID_RE = /^[0-9A-HJKMNP-TV-Z]{26}$/i;
const GANTT_ZOOM_OPTIONS: { id: GanttZoom; labelKey: string; windowMs: number | null }[] = [
  { id: 'auto', labelKey: 'proj.graph.ganttZoomAuto', windowMs: null },
  { id: '1h', labelKey: 'proj.graph.ganttZoom1h', windowMs: 3_600_000 },
  { id: '6h', labelKey: 'proj.graph.ganttZoom6h', windowMs: 6 * 3_600_000 },
  { id: '24h', labelKey: 'proj.graph.ganttZoom24h', windowMs: 24 * 3_600_000 },
];
const HISTORY_SCOPE_OPTIONS: { id: HistoryScope; labelKey: string; windowMs: number | null }[] = [
  { id: 'active', labelKey: 'proj.graph.scopeActive', windowMs: null },
  { id: '6h', labelKey: 'proj.graph.scope6h', windowMs: 6 * 3_600_000 },
  { id: '24h', labelKey: 'proj.graph.scope24h', windowMs: 24 * 3_600_000 },
  { id: 'custom', labelKey: 'proj.graph.scopeCustom', windowMs: null },
  { id: 'all', labelKey: 'proj.graph.scopeAll', windowMs: null },
];

function formatLocalDateTimeInput(ms: number): string {
  const d = new Date(ms);
  const yyyy = d.getFullYear();
  const mm = String(d.getMonth() + 1).padStart(2, '0');
  const dd = String(d.getDate()).padStart(2, '0');
  const hh = String(d.getHours()).padStart(2, '0');
  const min = String(d.getMinutes()).padStart(2, '0');
  return `${yyyy}-${mm}-${dd}T${hh}:${min}`;
}

function parseLocalDateTimeInput(raw: string): number | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const ms = new Date(trimmed).getTime();
  return Number.isFinite(ms) ? ms : null;
}

interface ParsedRunSpan {
  id: string;
  createdMs: number;
  startedMs: number | null;
  endedMs: number | null;
  state: string;
  exitKind: string | null;
  isLive: boolean;
  tone: Tone;
}

interface DispatchNode {
  id: string;
  code: string;
  parentId: string | null;
  depth: number;
  kind: 'router' | 'lead' | 'work' | 'sub' | 'review' | 'cluster';
  leadId?: string | null;
  title: string;
  state: string;
  stateLabel: string;
  tone: Tone;
  actor: string;
  detailLine: string;
  startMs: number | null;
  runStartMs: number | null;
  endMs: number | null;
  wakeAt: string | null;
  runSpans: ParsedRunSpan[];
  isLive: boolean;
  isScheduled: boolean;
  children: DispatchNode[];
}

interface GanttRow {
  node: DispatchNode;
  seqIndex: number | null;
  parentStartMs: number | null;
  spanStartMs: number | null;
  spanEndMs: number | null;
  hasChildren: boolean;
}

interface PositionedNode {
  node: DispatchNode;
  x: number;
  y: number;
  w: number;
  h: number;
}

const DEEP_TONE_COLOR: Record<Tone, string> = {
  running: '#38bdf8',
  waiting: '#f59e0b',
  failed: '#f43f5e',
  success: '#10b981',
  ended: '#94a3b8',
};

const ADAPTIVE_TONE_COLOR: Record<Tone, string> = {
  running: 'var(--running)',
  waiting: 'var(--waiting)',
  failed: 'var(--failed)',
  success: 'var(--success)',
  ended: 'var(--ended)',
};

const SCHEDULED_COLOR_DEEP = '#a78bfa';
const SCHEDULED_COLOR_ADAPTIVE = '#7c3aed';

function loadDeepTone(): boolean {
  try {
    if (typeof localStorage === 'undefined') return false;
    const raw = localStorage.getItem(CANVAS_TONE_KEY);
    if (raw === 'deep') return true;
    return false;
  } catch {
    return false;
  }
}

function saveDeepTone(deep: boolean): void {
  try {
    if (typeof localStorage === 'undefined') return;
    localStorage.setItem(CANVAS_TONE_KEY, deep ? 'deep' : 'adaptive');
  } catch {
    // Ignore storage errors in restricted environments.
  }
}

function parseIsoMs(iso: string | null | undefined): number | null {
  if (!iso) return null;
  const parsed = Date.parse(iso);
  return Number.isFinite(parsed) ? parsed : null;
}

function isTerminalState(state: string): boolean {
  return isTerminalTaskState(state);
}

function isBranchActive(task: Task, byParent: Map<string, Task[]>): boolean {
  if (!isTerminalState(task.state)) return true;
  const kids = byParent.get(task.id) ?? [];
  return kids.some((child) => isBranchActive(child, byParent));
}

function classifyChildKind(task: Task): 'review' | 'cluster' | 'sub' {
  if (task.review_gate || /审阅|review/i.test(task.title) || /审阅|review/i.test(task.assignment?.role_name ?? '')) { // i18n-ignore
    return 'review';
  }
  if (/集群|cluster|worker|验证|回归|dev|prod/i.test(task.title)) { // i18n-ignore
    return 'cluster';
  }
  return 'sub';
}

function formatCompactActor(assignment: TaskAssignment | null | undefined, fallbackLogin: string | null | undefined, t: TranslateFn): string {
  const role = assignment?.role_name?.trim() || null;
  const rawLogin = assignment?.login_name?.trim() || fallbackLogin?.trim() || null;
  const rawMachine = assignment?.machine_name?.trim() || null;

  let runner: string | null = null;
  if (rawLogin) {
    const parsed = parseLoginName(rawLogin);
    if (parsed.kind === 'machine') {
      const machine = rawMachine ?? parsed.machine;
      runner = machine ? `${parsed.executor}@${machine}` : parsed.executor;
    } else {
      runner = rawMachine ? `${parsed.account}@${rawMachine}` : parsed.account;
    }
  } else if (rawMachine) {
    runner = `@${rawMachine}`;
  }

  if (role && runner) return `${role} // ${runner}`;
  if (runner) return runner;
  if (role) return t('proj.graph.actorRolePending', { role });
  return t('proj.graph.actorPending');
}

function formatDuration(ms: number): string {
  const secs = Math.max(0, Math.floor(ms / 1000));
  if (secs < 60) return `${secs}s`;
  const mins = Math.floor(secs / 60);
  if (mins < 60) {
    const rem = secs % 60;
    return rem > 0 ? `${mins}m ${String(rem).padStart(2, '0')}s` : `${mins}m`;
  }
  const hrs = Math.floor(mins / 60);
  const remMins = mins % 60;
  return remMins > 0 ? `${hrs}h ${remMins}m` : `${hrs}h`;
}

function formatClock(ms: number, includeSeconds = false): string {
  const date = new Date(ms);
  const hh = String(date.getHours()).padStart(2, '0');
  const mm = String(date.getMinutes()).padStart(2, '0');
  if (!includeSeconds) return `${hh}:${mm}`;
  const ss = String(date.getSeconds()).padStart(2, '0');
  return `${hh}:${mm}:${ss}`;
}

function formatAxisTick(ms: number, spanMs: number, multiDay: boolean): string {
  if (multiDay) {
    const date = new Date(ms);
    const mo = String(date.getMonth() + 1).padStart(2, '0');
    const dd = String(date.getDate()).padStart(2, '0');
    return `${mo}-${dd} ${formatClock(ms)}`;
  }
  return formatClock(ms, spanMs < 2 * 60_000);
}

function isSameLocalDay(aMs: number, bMs: number): boolean {
  const a = new Date(aMs);
  const b = new Date(bMs);
  return a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate();
}

function isQueuedState(state: string): boolean {
  return state === 'queued';
}

function runSpanTone(span: Pick<TaskRunSpan, 'state' | 'exit_kind'>, fallback: Tone): Tone {
  if (span.state !== 'ended') return 'running';
  if (span.exit_kind === 'completed') return 'success';
  if (span.exit_kind === 'quota' || span.exit_kind === 'interrupted') return 'waiting';
  if (span.exit_kind === 'failed' || span.exit_kind === 'auth' || span.exit_kind === 'lost') return 'failed';
  return fallback;
}

function parseTaskRunSpans(task: Task, fallbackTone: Tone): ParsedRunSpan[] {
  const source: readonly Pick<TaskRunSpan, 'id' | 'created_at' | 'started_at' | 'ended_at' | 'state' | 'exit_kind'>[] =
    task.run_spans && task.run_spans.length > 0
      ? task.run_spans
      : task.latest_run
        ? [task.latest_run]
        : [];
  const parsed: ParsedRunSpan[] = [];
  for (const raw of source) {
    const createdMs = parseIsoMs(raw.created_at) ?? parseIsoMs(raw.started_at);
    if (createdMs === null) continue;
    const startedMs = parseIsoMs(raw.started_at);
    const endedMs = parseIsoMs(raw.ended_at);
    const isLive = raw.state !== 'ended';
    parsed.push({
      id: raw.id,
      createdMs,
      startedMs,
      endedMs,
      state: raw.state,
      exitKind: raw.exit_kind,
      isLive,
      tone: runSpanTone(raw, fallbackTone),
    });
  }
  return parsed;
}

function totalActiveRunMs(spans: readonly ParsedRunSpan[], nowMs: number): number {
  let sum = 0;
  for (const span of spans) {
    const start = span.startedMs ?? span.createdMs;
    const end = span.isLive ? nowMs : (span.endedMs ?? start);
    if (end > start) sum += end - start;
  }
  return sum;
}

function effectiveNodeEndMs(node: DispatchNode, nowMs: number): number | null {
  if (node.isLive || isQueuedState(node.state)) return nowMs;
  let maxEnd = node.endMs ?? node.startMs;
  for (const span of node.runSpans) {
    const spanEnd = span.isLive ? nowMs : (span.endedMs ?? span.startedMs ?? span.createdMs);
    if (maxEnd === null || spanEnd > maxEnd) maxEnd = spanEnd;
  }
  return maxEnd;
}

function elapsedLabel(node: DispatchNode, nowMs: number, t: TranslateFn): string {
  if (node.kind === 'router') return t('proj.graph.elapsedContinuous');
  if (node.kind === 'lead') return node.stateLabel;
  if (node.state === 'waiting_timer') {
    if (node.wakeAt) return t('proj.graph.elapsedScheduled', { at: formatTime(node.wakeAt, new Date(nowMs)) });
    return taskStateLabels.waiting_timer ?? t('proj.graph.legendScheduled');
  }
  if (node.state === 'needs_verification') {
    return taskStateLabels.needs_verification ?? node.stateLabel;
  }
  if (node.state === 'held' || node.state === 'waiting_person') {
    return t('proj.graph.elapsedNeedsAttention');
  }
  if (node.state === 'queued') {
    return taskStateLabels.queued ?? t('cli.queuing');
  }
  if (node.runSpans.length > 0) {
    const activeMs = totalActiveRunMs(node.runSpans, nowMs);
    if (activeMs > 0 || node.isLive) return formatDuration(activeMs);
  }
  if (node.startMs !== null) {
    const end = node.isLive ? nowMs : (effectiveNodeEndMs(node, nowMs) ?? nowMs);
    return formatDuration(Math.max(0, end - node.startMs));
  }
  return node.stateLabel;
}

function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

function formatLeadActor(
  lead: ProjectLead | undefined,
  t: TranslateFn,
  machines: readonly Pick<Machine, 'id' | 'uid'>[] = [],
): string {
  if (!lead) return t('proj.graph.leadActorDefault');
  const rawMachine = lead.online_machines?.[0] ?? lead.placement_machines[0];
  const firstMachine = rawMachine ? resolveMachineDisplayName(machines, rawMachine) : undefined;
  const place = lead.placement_mode === 'machine'
    ? (firstMachine ? `@${firstMachine}` : t('proj.leads.placementMachine', { machines: 'node' }))
    : 'Host';
  return `${t('proj.graph.leadActorPrefix')} // ${place}`;
}

function taskTimeBounds(task: Task, nowMs: number): { startMs: number | null; endMs: number | null } {
  const startMs = parseIsoMs(task.created_at) ?? parseIsoMs(task.latest_run?.started_at);
  const live = task.state === 'running' || task.state === 'stopping';
  const endMs = live
    ? nowMs
    : (parseIsoMs(task.finished_at ?? task.closed_at ?? task.summary?.ended_at ?? task.latest_run?.ended_at ?? task.updated_at) ?? startMs);
  return { startMs, endMs };
}

function branchTimeBounds(work: Task, byParent: Map<string, Task[]>, nowMs: number): { startMs: number | null; endMs: number | null } {
  let minStart: number | null = null;
  let maxEnd: number | null = null;
  const visit = (task: Task): void => {
    const { startMs, endMs } = taskTimeBounds(task, nowMs);
    if (startMs !== null && (minStart === null || startMs < minStart)) minStart = startMs;
    if (endMs !== null && (maxEnd === null || endMs > maxEnd)) maxEnd = endMs;
    for (const child of byParent.get(task.id) ?? []) visit(child);
  };
  visit(work);
  return { startMs: minStart, endMs: maxEnd };
}

interface HistoryFilter {
  scope: HistoryScope;
  nowMs: number;
  customStartMs: number | null;
  customEndMs: number | null;
  rangeInvalid: boolean;
}

function buildDispatchTree(
  project: Project | undefined,
  works: readonly Task[],
  allChildren: readonly Task[],
  filter: HistoryFilter,
  t: TranslateFn,
  leads: readonly ProjectLead[] = [],
): {
  root: DispatchNode;
  totalCount: number;
  endedWorksCount: number;
  hiddenEndedCount: number;
  matchedWorkCount: number;
  hasRunning: boolean;
  hasLeadTier: boolean;
} {
  const byParent = new Map<string, Task[]>();
  for (const child of allChildren) {
    if (!child.parent_id) continue;
    const bucket = byParent.get(child.parent_id);
    if (bucket) bucket.push(child);
    else byParent.set(child.parent_id, [child]);
  }
  for (const list of byParent.values()) {
    list.sort((a, b) => (parseIsoMs(a.created_at) ?? 0) - (parseIsoMs(b.created_at) ?? 0));
  }

  const activeWorks = works.filter((w) => isBranchActive(w, byParent));
  const endedWorksCount = works.length - activeWorks.length;

  let visibleWorks: Task[];
  if (filter.scope === 'all') {
    visibleWorks = [...works];
  } else if (filter.scope === 'active') {
    visibleWorks = activeWorks.length > 0 ? activeWorks : works.slice(0, FALLBACK_RECENT_DONE);
  } else if (filter.scope === '6h' || filter.scope === '24h') {
    const windowMs = filter.scope === '6h' ? 6 * 3_600_000 : 24 * 3_600_000;
    const cutoff = filter.nowMs - windowMs;
    visibleWorks = works.filter((w) => {
      if (isBranchActive(w, byParent)) return true;
      const { endMs, startMs } = branchTimeBounds(w, byParent, filter.nowMs);
      const ref = endMs ?? startMs;
      return ref !== null && ref >= cutoff;
    });
  } else {
    // Custom free range: include any branch whose activity interval overlaps [customStartMs, customEndMs].
    if (filter.rangeInvalid) {
      visibleWorks = [...activeWorks];
    } else {
      visibleWorks = works.filter((w) => {
        const { startMs, endMs } = branchTimeBounds(w, byParent, filter.nowMs);
        const effStart = startMs ?? endMs;
        const effEnd = endMs ?? startMs;
        if (effStart === null || effEnd === null) return filter.customStartMs === null && filter.customEndMs === null;
        if (filter.customStartMs !== null && effEnd < filter.customStartMs) return false;
        if (filter.customEndMs !== null && effStart > filter.customEndMs) return false;
        return true;
      });
    }
  }
  const hiddenEndedCount = Math.max(0, works.length - visibleWorks.length);

  let totalCount = 0;
  let hasRunning = false;

  function toNode(task: Task, parentId: string, depth: number, code: string, kind: DispatchNode['kind']): DispatchNode {
    totalCount += 1;
    const isLive = task.state === 'running' || task.state === 'stopping';
    if (isLive) hasRunning = true;
    const rawKids = byParent.get(task.id) ?? [];
    const childNodes = rawKids.map((child, idx) => {
      const childKind = classifyChildKind(child);
      const prefix = childKind === 'review' ? 'REV' : childKind === 'cluster' ? 'CLU' : 'SUB';
      const parentSuffix = code.split('.')[1] ?? pad2(depth);
      const childCode = `${prefix}.${parentSuffix}${idx + 1}`;
      return toNode(child, task.id, depth + 1, childCode, childKind);
    });
    const effectiveState = task.summary?.dot ?? task.state;
    const isScheduled = isScheduledTaskState(task.state);
    const nodeTone: Tone = isScheduled ? 'ended' : toneOf(effectiveState);
    const runSpans = parseTaskRunSpans(task, nodeTone);
    const firstRun = runSpans[0];
    const lastRun = runSpans.at(-1);
    const startMs = parseIsoMs(task.created_at) ?? firstRun?.createdMs ?? null;
    const runStartMs = firstRun?.startedMs ?? parseIsoMs(task.latest_run?.started_at);
    const endMs = parseIsoMs(
      task.finished_at ?? task.closed_at ?? task.summary?.ended_at ?? task.latest_run?.ended_at ?? task.updated_at,
    ) ?? lastRun?.endedMs ?? null;
    return {
      id: task.id,
      code,
      parentId,
      depth,
      kind,
      leadId: task.lead_id ?? null,
      title: task.title,
      state: task.state,
      stateLabel: taskStateLabels[task.state] ?? task.state,
      tone: nodeTone,
      actor: formatCompactActor(task.assignment, task.login_name, t),
      detailLine: taskLine(task),
      startMs,
      runStartMs,
      endMs,
      wakeAt: task.wake_at ?? null,
      runSpans,
      isLive,
      isScheduled,
      children: childNodes,
    };
  }

  const worksWithLead = visibleWorks.filter((w) => Boolean(w.lead_id));
  const hasLeadTier = worksWithLead.length > 0;
  let rootChildren: DispatchNode[];

  if (!hasLeadTier) {
    rootChildren = visibleWorks.map((work, index) => toNode(work, '__router__', 1, `WRK.${pad2(index + 1)}`, 'work'));
  } else {
    const leadById = new Map(leads.map((l) => [l.id, l]));
    const directWorks = visibleWorks.filter((w) => !w.lead_id);
    const groupedByLead = new Map<string, Task[]>();
    for (const work of worksWithLead) {
      const lid = work.lead_id!;
      const bucket = groupedByLead.get(lid);
      if (bucket) bucket.push(work);
      else groupedByLead.set(lid, [work]);
    }
    // Preserve project lead order first, then any additional lead_id referenced by historical tasks.
    const orderedLeadIds: string[] = [];
    for (const lead of leads) {
      if (groupedByLead.has(lead.id)) orderedLeadIds.push(lead.id);
    }
    for (const lid of groupedByLead.keys()) {
      if (!orderedLeadIds.includes(lid)) orderedLeadIds.push(lid);
    }

    let workSeq = 0;
    const leadNodes: DispatchNode[] = orderedLeadIds.map((lid, idx) => {
      const lead = leadById.get(lid);
      const leadNodeId = `__lead:${lid}`;
      const list = groupedByLead.get(lid) ?? [];
      const childWorkNodes = list.map((work) => {
        workSeq += 1;
        return toNode(work, leadNodeId, 2, `WRK.${pad2(workSeq)}`, 'work');
      });
      const leadRunning = childWorkNodes.some((n) => isActiveExecutionState(n.state) || n.isLive);
      const leadWaiting = childWorkNodes.some((n) => n.tone === 'waiting' || n.tone === 'failed');
      const leadScheduled = !leadRunning && !leadWaiting && childWorkNodes.some((n) => n.isScheduled);
      const leadTone: Tone = leadRunning
        ? 'running'
        : leadWaiting
          ? 'waiting'
          : leadScheduled
            ? 'ended'
            : lead?.state === 'dormant'
              ? 'ended'
              : 'success';
      const leadTitle = lead?.name ?? list.find((w) => w.lead_name)?.lead_name ?? lid;
      const leadStateLabel = leadRunning
        ? t('proj.graph.leadStateRunning')
        : leadWaiting
          ? t('proj.graph.routerStateWaiting')
          : leadScheduled
            ? t('proj.graph.legendScheduled')
            : lead?.state === 'dormant'
              ? t('proj.leads.stateDormant')
              : t('proj.graph.routerStateReady');
      return {
        id: leadNodeId,
        code: `LEAD.${pad2(idx + 1)}`,
        parentId: '__router__',
        depth: 1,
        kind: 'lead',
        leadId: lid,
        title: leadTitle,
        state: leadRunning ? 'running' : leadWaiting ? 'waiting_person' : leadScheduled ? 'waiting_timer' : 'done',
        stateLabel: leadStateLabel,
        tone: leadTone,
        actor: formatLeadActor(lead, t),
        detailLine: t('proj.graph.leadDetailLine', { count: childWorkNodes.length }),
        startMs: null,
        runStartMs: null,
        endMs: null,
        wakeAt: null,
        runSpans: [],
        isLive: leadRunning,
        isScheduled: leadScheduled,
        children: childWorkNodes,
      };
    });

    const directWorkNodes = directWorks.map((work) => {
      workSeq += 1;
      return toNode(work, '__router__', 1, `WRK.${pad2(workSeq)}`, 'work');
    });

    rootChildren = [...directWorkNodes, ...leadNodes];
  }

  const anyRunning = rootChildren.some((n) => (n.kind === 'lead' ? n.isLive : (isActiveExecutionState(n.state) || n.isLive))) || hasRunning;
  const anyWaiting = rootChildren.some((n) => n.tone === 'waiting' || n.tone === 'failed');
  const anyScheduled = !anyRunning && !anyWaiting && rootChildren.some((n) => n.isScheduled);
  const routerTone: Tone = anyRunning ? 'running' : anyWaiting ? 'waiting' : anyScheduled ? 'ended' : 'success';
  const rawRouterAccount = project?.router?.account?.trim() || null;
  const routerAccount = project?.router?.account_name?.trim()
    || (rawRouterAccount && !ULID_RE.test(rawRouterAccount) ? rawRouterAccount : null);
  const routerActor = routerAccount
    ? t('proj.graph.routerActorAccount', { account: routerAccount })
    : t('proj.graph.routerActorDefault');

  const root: DispatchNode = {
    id: '__router__',
    code: 'SYS.00',
    parentId: null,
    depth: 0,
    kind: 'router',
    title: project?.name ? t('proj.graph.routerTitleNamed', { name: project.name }) : t('proj.graph.routerTitleDefault'),
    state: anyRunning ? 'running' : anyWaiting ? 'waiting_person' : anyScheduled ? 'waiting_timer' : 'done',
    stateLabel: anyRunning
      ? t('proj.graph.routerStateRunning')
      : anyWaiting
        ? t('proj.graph.routerStateWaiting')
        : anyScheduled
          ? t('proj.graph.legendScheduled')
          : t('proj.graph.routerStateReady'),
    tone: routerTone,
    actor: routerActor,
    detailLine: hasLeadTier
      ? t('proj.graph.routerDetailWithLeads', { leads: rootChildren.filter((c) => c.kind === 'lead').length, count: visibleWorks.length })
      : t('proj.graph.routerDetailLine', { count: rootChildren.length }),
    startMs: null,
    runStartMs: null,
    endMs: null,
    wakeAt: null,
    runSpans: [],
    isLive: anyRunning,
    isScheduled: anyScheduled,
    children: rootChildren,
  };

  return { root, totalCount, endedWorksCount, hiddenEndedCount, matchedWorkCount: visibleWorks.length, hasRunning, hasLeadTier };
}

function layoutHudTree(root: DispatchNode, hasLeadTier: boolean): {
  nodes: PositionedNode[];
  edges: { from: PositionedNode; to: PositionedNode }[];
  width: number;
  height: number;
} {
  const COL_W = hasLeadTier ? [192, 212, 236, 252] : [192, 236, 252];
  const NODE_H = hasLeadTier ? [74, 74, 74, 68] : [74, 74, 68];
  const COL_GAP = 66;
  const ROW_GAP = 16;
  const PAD_X = 20;
  const PAD_Y = 20;

  const colX = (depth: number): number => {
    let x = PAD_X;
    for (let d = 0; d < depth; d++) {
      x += (COL_W[Math.min(d, COL_W.length - 1)] ?? 252) + COL_GAP;
    }
    return x;
  };
  const nodeW = (depth: number): number => COL_W[Math.min(depth, COL_W.length - 1)] ?? 252;
  const nodeH = (depth: number): number => NODE_H[Math.min(depth, NODE_H.length - 1)] ?? 68;

  const positioned = new Map<string, PositionedNode>();
  const ordered: PositionedNode[] = [];

  function place(node: DispatchNode, topY: number): { centerY: number; bottomY: number } {
    const w = nodeW(node.depth);
    const h = nodeH(node.depth);
    const x = colX(node.depth);

    if (node.children.length === 0) {
      const item: PositionedNode = { node, x, y: topY, w, h };
      positioned.set(node.id, item);
      ordered.push(item);
      return { centerY: topY + h / 2, bottomY: topY + h };
    }

    let cursorY = topY;
    const childCenters: number[] = [];
    for (let i = 0; i < node.children.length; i++) {
      if (i > 0) cursorY += ROW_GAP;
      const res = place(node.children[i], cursorY);
      childCenters.push(res.centerY);
      cursorY = res.bottomY;
    }
    const midCenterY = (childCenters[0] + childCenters[childCenters.length - 1]) / 2;
    const y = Math.max(PAD_Y, Math.round(midCenterY - h / 2));
    const item: PositionedNode = { node, x, y, w, h };
    positioned.set(node.id, item);
    ordered.push(item);
    return { centerY: y + h / 2, bottomY: Math.max(cursorY, y + h) };
  }

  const placed = place(root, PAD_Y);
  let maxRight = 0;
  let maxBottom = placed.bottomY;
  for (const p of ordered) {
    if (p.x + p.w > maxRight) maxRight = p.x + p.w;
    if (p.y + p.h > maxBottom) maxBottom = p.y + p.h;
  }

  const edges: { from: PositionedNode; to: PositionedNode }[] = [];
  for (const p of ordered) {
    if (!p.node.parentId) continue;
    const parent = positioned.get(p.node.parentId);
    if (parent) edges.push({ from: parent, to: p });
  }

  return {
    nodes: ordered,
    edges,
    width: Math.max(720, maxRight + PAD_X),
    height: Math.max(220, maxBottom + PAD_Y),
  };
}

function collectLineage(root: DispatchNode, targetId: string | null): Set<string> | null {
  if (!targetId) return null;
  const parentMap = new Map<string, string | null>();
  const childrenMap = new Map<string, string[]>();

  function walk(node: DispatchNode): void {
    parentMap.set(node.id, node.parentId);
    childrenMap.set(node.id, node.children.map((c) => c.id));
    for (const c of node.children) walk(c);
  }
  walk(root);

  if (!parentMap.has(targetId)) return null;
  const keep = new Set<string>([targetId]);

  let cur = parentMap.get(targetId) ?? null;
  while (cur) {
    keep.add(cur);
    cur = parentMap.get(cur) ?? null;
  }

  const stack = [...(childrenMap.get(targetId) ?? [])];
  while (stack.length > 0) {
    const next = stack.pop()!;
    keep.add(next);
    for (const c of childrenMap.get(next) ?? []) stack.push(c);
  }
  return keep;
}

function buildGanttRows(root: DispatchNode, nowMs: number): GanttRow[] {
  const spans = new Map<string, { start: number | null; end: number | null }>();

  function computeSpan(node: DispatchNode): { start: number | null; end: number | null } {
    let minS = node.startMs;
    let maxE = effectiveNodeEndMs(node, nowMs);
    for (const child of node.children) {
      const c = computeSpan(child);
      if (c.start !== null && (minS === null || c.start < minS)) minS = c.start;
      if (c.end !== null && (maxE === null || c.end > maxE)) maxE = c.end;
    }
    const res = { start: minS, end: maxE };
    spans.set(node.id, res);
    return res;
  }
  computeSpan(root);

  // Order siblings chronologically by earliest activity (subtree start or own start)
  // so top-to-bottom visually waterfalls left-to-right like a Gantt schedule.
  const ordered: { node: DispatchNode; parentStartMs: number | null }[] = [];
  function walk(node: DispatchNode, parentStartMs: number | null): void {
    ordered.push({ node, parentStartMs });
    const sortedKids = [...node.children].sort((a, b) => {
      const sa = spans.get(a.id)?.start ?? a.startMs ?? Infinity;
      const sb = spans.get(b.id)?.start ?? b.startMs ?? Infinity;
      if (sa !== sb) return sa - sb;
      return (a.startMs ?? Infinity) - (b.startMs ?? Infinity);
    });
    const nextParentStart = node.kind === 'router' || node.kind === 'lead' ? null : node.startMs;
    for (const child of sortedKids) {
      walk(child, nextParentStart);
    }
  }
  walk(root, null);

  // Assign global chronological execution order (#1, #2, ...) across all non-orchestrator tasks.
  const taskEntries = ordered
    .map((item, idx) => ({ id: item.node.id, startMs: item.node.startMs, idx }))
    .filter((item) => ordered[item.idx]!.node.kind !== 'router' && ordered[item.idx]!.node.kind !== 'lead');
  taskEntries.sort((a, b) => {
    const sa = a.startMs ?? Infinity;
    const sb = b.startMs ?? Infinity;
    if (sa !== sb) return sa - sb;
    return a.idx - b.idx;
  });
  const seqById = new Map<string, number>();
  taskEntries.forEach((entry, order) => {
    seqById.set(entry.id, order + 1);
  });

  return ordered.map(({ node, parentStartMs }) => {
    const sp = spans.get(node.id) ?? { start: node.startMs, end: effectiveNodeEndMs(node, nowMs) };
    return {
      node,
      seqIndex: seqById.get(node.id) ?? null,
      parentStartMs,
      spanStartMs: sp.start,
      spanEndMs: sp.end,
      hasChildren: node.children.length > 0,
    };
  });
}

function pcbPath(x1: number, y1: number, x2: number, y2: number): string {
  const dy = y2 - y1;
  if (Math.abs(dy) < 2) return `M ${x1} ${y1} L ${x2} ${y2}`;
  const sign = Math.sign(dy);
  const absDy = Math.abs(dy);
  const availX = Math.max(12, x2 - x1);
  const bend1 = Math.min(22, absDy * 0.5, availX * 0.35);
  const bend2 = Math.min(10, Math.max(0, absDy - bend1));
  const midX = x1 + Math.round((availX - bend1 - bend2) * 0.44);
  return [
    `M ${x1} ${y1}`,
    `L ${midX} ${y1}`,
    `L ${midX + bend1} ${y1 + sign * bend1}`,
    `L ${midX + bend1} ${y2 - sign * bend2}`,
    `L ${midX + bend1 + bend2} ${y2}`,
    `L ${x2} ${y2}`,
  ].join(' ');
}

export function ProjectDispatchGraph({
  project,
  works,
  children,
  leads = [],
  mode,
  onSelectTask,
  onSelectLead,
  onOpenConversation,
}: {
  project: Project | undefined;
  works: readonly Task[];
  children: readonly Task[];
  leads?: readonly ProjectLead[];
  mode: DispatchGraphMode;
  onSelectTask: (taskId: string, leadId?: string | null) => void;
  onSelectLead?: (leadId: string) => void;
  onOpenConversation?: () => void;
}) {
  const { t } = useI18n();
  const [deepCanvas, setDeepCanvas] = useState<boolean>(loadDeepTone);
  const [historyScope, setHistoryScope] = useState<HistoryScope>('active');
  const [customStart, setCustomStart] = useState<string>('');
  const [customEnd, setCustomEnd] = useState<string>('');
  const [ganttZoom, setGanttZoom] = useState<GanttZoom>('auto');
  const [hoveredId, setHoveredId] = useState<string | null>(null);
  const [nowMs, setNowMs] = useState<number>(() => Date.now());
  const rangeStartId = useId();
  const rangeEndId = useId();
  const rangeErrorId = useId();

  const customStartMs = useMemo(() => parseLocalDateTimeInput(customStart), [customStart]);
  const customEndMs = useMemo(() => parseLocalDateTimeInput(customEnd), [customEnd]);
  const rangeInvalid = historyScope === 'custom'
    && customStartMs !== null
    && customEndMs !== null
    && customEndMs < customStartMs;

  const { root, totalCount, endedWorksCount, matchedWorkCount, hasRunning, hasLeadTier } = useMemo(
    () => buildDispatchTree(
      project,
      works,
      children,
      { scope: historyScope, nowMs, customStartMs, customEndMs, rangeInvalid },
      t,
      leads,
    ),
    [project, works, children, historyScope, nowMs, customStartMs, customEndMs, rangeInvalid, t, leads],
  );

  const selectHistoryScope = (next: HistoryScope): void => {
    if (next === 'custom' && customStart === '' && customEnd === '') {
      const now = Date.now();
      setCustomStart(formatLocalDateTimeInput(now - 24 * 3_600_000));
      setCustomEnd(formatLocalDateTimeInput(now));
    }
    setHistoryScope(next);
  };

  useEffect(() => {
    if (!hasRunning) return undefined;
    const timer = window.setInterval(() => setNowMs(Date.now()), 15_000);
    return () => window.clearInterval(timer);
  }, [hasRunning]);

  const lineage = useMemo(() => collectLineage(root, hoveredId), [root, hoveredId]);
  const hud = useMemo(() => (mode === 'hud' ? layoutHudTree(root, hasLeadTier) : null), [mode, root, hasLeadTier]);
  const ganttRows = useMemo(() => (mode === 'trace' ? buildGanttRows(root, nowMs) : []), [mode, root, nowMs]);

  const timeWindow = useMemo(() => {
    let minStart = Infinity;
    let maxEnd = -Infinity;
    let hasQueued = false;
    for (const row of ganttRows) {
      const { node } = row;
      if (node.kind === 'router' || node.kind === 'lead') continue;
      if (isQueuedState(node.state)) hasQueued = true;
      if (node.startMs !== null && node.startMs < minStart) minStart = node.startMs;
      if (node.runStartMs !== null && node.runStartMs < minStart) minStart = node.runStartMs;
      for (const span of node.runSpans) {
        if (span.createdMs < minStart) minStart = span.createdMs;
        const se = span.isLive ? nowMs : (span.endedMs ?? span.startedMs ?? span.createdMs);
        if (se > maxEnd) maxEnd = se;
      }
      const end = effectiveNodeEndMs(node, nowMs);
      if (end !== null && end > maxEnd) maxEnd = end;
      if (row.spanEndMs !== null && row.spanEndMs > maxEnd) maxEnd = row.spanEndMs;
    }
    const showNow = hasRunning || hasQueued;
    const presetMs = GANTT_ZOOM_OPTIONS.find((opt) => opt.id === ganttZoom)?.windowMs ?? null;
    if (presetMs !== null) {
      const padRight = Math.round(presetMs * 0.03);
      const axisStart = nowMs - presetMs;
      const axisEnd = nowMs + padRight;
      const span = axisEnd - axisStart;
      const multiDay = !isSameLocalDay(axisStart, axisEnd);
      const nowPct = Math.max(0, Math.min(100, ((nowMs - axisStart) / span) * 100));
      return { minStart: axisStart, axisEnd, span, multiDay, nowPct };
    }
    if (
      historyScope === 'custom'
      && customStartMs !== null
      && customEndMs !== null
      && customEndMs > customStartMs
    ) {
      const span = Math.max(60_000, customEndMs - customStartMs);
      const multiDay = !isSameLocalDay(customStartMs, customEndMs);
      const nowPct = showNow && nowMs >= customStartMs && nowMs <= customEndMs
        ? Math.max(0, Math.min(100, ((nowMs - customStartMs) / span) * 100))
        : null;
      return { minStart: customStartMs, axisEnd: customEndMs, span, multiDay, nowPct };
    }
    if (showNow && Number.isFinite(minStart) && nowMs > maxEnd) {
      maxEnd = nowMs;
    }
    if (!Number.isFinite(minStart) || !Number.isFinite(maxEnd) || maxEnd <= minStart) {
      const fallbackStart = nowMs - 15 * 60_000;
      const padRight = Math.round(15 * 60_000 * 0.03);
      const axisEnd = nowMs + padRight;
      const span = axisEnd - fallbackStart;
      return {
        minStart: fallbackStart,
        axisEnd,
        span,
        multiDay: false,
        nowPct: showNow ? Math.max(0, Math.min(100, ((nowMs - fallbackStart) / span) * 100)) : null,
      };
    }
    const rawSpan = Math.max(60_000, maxEnd - minStart);
    const padLeft = Math.round(rawSpan * 0.02);
    const padRight = Math.round(rawSpan * 0.03);
    const axisStart = minStart - padLeft;
    const axisEnd = maxEnd + padRight;
    const span = axisEnd - axisStart;
    const multiDay = !isSameLocalDay(axisStart, axisEnd);
    const nowPct = showNow ? Math.max(0, Math.min(100, ((nowMs - axisStart) / span) * 100)) : null;
    return { minStart: axisStart, axisEnd, span, multiDay, nowPct };
  }, [ganttRows, nowMs, hasRunning, ganttZoom, historyScope, customStartMs, customEndMs]);

  const toneColor = (tone: Tone): string => (deepCanvas ? DEEP_TONE_COLOR[tone] : ADAPTIVE_TONE_COLOR[tone]);
  const scheduledColor = deepCanvas ? SCHEDULED_COLOR_DEEP : SCHEDULED_COLOR_ADAPTIVE;
  const nodeColor = (node: Pick<DispatchNode, 'tone' | 'isScheduled'>): string =>
    (node.isScheduled ? scheduledColor : toneColor(node.tone));

  const toggleCanvas = (): void => {
    setDeepCanvas((prev) => {
      const next = !prev;
      saveDeepTone(next);
      return next;
    });
  };

  const handleNodeClick = (node: DispatchNode): void => {
    if (node.kind === 'router') {
      onOpenConversation?.();
      return;
    }
    if (node.kind === 'lead') {
      if (node.leadId && onSelectLead) onSelectLead(node.leadId);
      else onOpenConversation?.();
      return;
    }
    if (node.leadId) onSelectTask(node.id, node.leadId);
    else onSelectTask(node.id);
  };

  const showHistoryFilter = endedWorksCount > 0 || historyScope !== 'active';

  return (
    <section
      aria-label={mode === 'hud' ? t('proj.graph.ariaHud') : t('proj.graph.ariaTrace')}
      data-slot="project-dispatch-graph"
      data-mode={mode}
      className={cn(
        'overflow-hidden rounded-xl border transition-colors',
        deepCanvas ? 'dispatch-stage-deep' : 'dispatch-stage-adaptive border-border text-foreground',
      )}
    >
      {/* Top telemetry bar */}
      <div
        className={cn(
          'flex flex-wrap items-center justify-between gap-2 border-b px-3.5 py-2 text-2xs',
          deepCanvas ? 'border-white/10 text-[#94a3b8]' : 'border-border text-muted-foreground',
        )}
      >
        <div className="flex flex-wrap items-center gap-3 font-mono">
          <span className={cn('font-semibold tracking-wider', deepCanvas ? 'text-[#e2e8f0]' : 'text-foreground')}>
            {mode === 'hud' ? t('proj.graph.headerHud') : t('proj.graph.headerTrace')}
          </span>
          <span>{t('proj.graph.nodeCount', { count: totalCount + 1 })}</span>
          <span className="inline-flex items-center gap-1">
            <span className="size-1.5 rounded-full" style={{ background: toneColor('running') }} />{t('proj.graph.legendRunning')}
          </span>
          <span className="inline-flex items-center gap-1">
            <span className="size-1.5 rounded-full" style={{ background: scheduledColor }} />{t('proj.graph.legendScheduled')}
          </span>
          <span className="inline-flex items-center gap-1">
            <span className="size-1.5 rounded-full" style={{ background: toneColor('waiting') }} />{t('proj.graph.legendWaiting')}
          </span>
          <span className="inline-flex items-center gap-1">
            <span className="size-1.5 rounded-full" style={{ background: toneColor('failed') }} />{t('proj.graph.legendBlocked')}
          </span>
          <span className="inline-flex items-center gap-1">
            <span className="size-1.5 rounded-full" style={{ background: toneColor('success') }} />{t('proj.graph.legendDone')}
          </span>
        </div>

        <div
          role="toolbar"
          aria-label={t('proj.graph.toolbarAria')}
          className="flex flex-wrap items-center gap-2"
        >
          {mode === 'trace' ? (
            <>
              <div
                role="group"
                aria-label={t('proj.graph.ganttZoomAria')}
                className={cn(
                  'inline-flex items-center rounded-md border p-0.5',
                  deepCanvas ? 'border-white/15 bg-white/5' : 'border-border bg-muted/70',
                )}
              >
                {GANTT_ZOOM_OPTIONS.map((opt) => {
                  const active = ganttZoom === opt.id;
                  return (
                    <button
                      key={opt.id}
                      type="button"
                      aria-pressed={active}
                      onClick={() => setGanttZoom(opt.id)}
                      className={cn(
                        'min-h-6 cursor-pointer rounded-xs px-1.5 py-0.5 text-2xs font-medium whitespace-nowrap transition-colors focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-ring',
                        deepCanvas
                          ? 'text-[#94a3b8] hover:text-white aria-[pressed=true]:bg-white/15 aria-[pressed=true]:text-white'
                          : 'text-muted-foreground hover:text-foreground aria-[pressed=true]:bg-raised aria-[pressed=true]:text-foreground aria-[pressed=true]:shadow-xs',
                      )}
                    >
                      {t(opt.labelKey)}
                    </button>
                  );
                })}
              </div>
              <span
                role="separator"
                aria-orientation="vertical"
                className={cn('h-4 border-l', deepCanvas ? 'border-white/15' : 'border-border')}
              />
            </>
          ) : null}
          {showHistoryFilter ? (
            <>
              <div
                role="group"
                aria-label={t('proj.graph.scopeAria')}
                className={cn(
                  'inline-flex items-center rounded-md border p-0.5',
                  deepCanvas ? 'border-white/15 bg-white/5' : 'border-border bg-muted/70',
                )}
              >
                {HISTORY_SCOPE_OPTIONS.map((opt) => {
                  const active = historyScope === opt.id;
                  const label = opt.id === 'all' && endedWorksCount > 0
                    ? t('proj.graph.scopeAllWithCount', { count: endedWorksCount })
                    : t(opt.labelKey);
                  return (
                    <button
                      key={opt.id}
                      type="button"
                      aria-pressed={active}
                      onClick={() => selectHistoryScope(opt.id)}
                      className={cn(
                        'inline-flex min-h-6 cursor-pointer items-center gap-1 rounded-xs px-2 py-0.5 text-2xs font-medium whitespace-nowrap transition-colors focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-ring',
                        deepCanvas
                          ? 'text-[#94a3b8] hover:text-white aria-[pressed=true]:bg-white/15 aria-[pressed=true]:text-white'
                          : 'text-muted-foreground hover:text-foreground aria-[pressed=true]:bg-raised aria-[pressed=true]:text-foreground aria-[pressed=true]:shadow-xs',
                      )}
                    >
                      {opt.id === 'custom' ? <CalendarRange className="size-3" aria-hidden="true" /> : null}
                      {label}
                    </button>
                  );
                })}
              </div>
              <span
                role="separator"
                aria-orientation="vertical"
                className={cn('h-4 border-l', deepCanvas ? 'border-white/15' : 'border-border')}
              />
            </>
          ) : null}
          <button
            type="button"
            aria-pressed={deepCanvas}
            onClick={toggleCanvas}
            aria-label={deepCanvas ? t('proj.graph.switchAdaptiveAria') : t('proj.graph.switchDeepAria')}
            className={cn(
              'inline-flex min-h-6 cursor-pointer items-center gap-1 rounded-md border px-2 py-0.5 text-2xs font-medium transition-colors focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-ring',
              deepCanvas
                ? 'border-white/15 bg-white/5 text-[#cbd5e1] hover:border-white/30 hover:text-white'
                : 'border-border bg-raised text-foreground hover:border-border-strong',
            )}
          >
            {deepCanvas ? <Sun className="size-3" aria-hidden="true" /> : <Moon className="size-3" aria-hidden="true" />}
            {deepCanvas ? t('proj.graph.canvasDeep') : t('proj.graph.canvasAdaptive')}
          </button>
        </div>
      </div>

      {/* Progressive-disclosure custom time-range filter bar */}
      {historyScope === 'custom' ? (
        <search
          role="search"
          aria-label={t('proj.graph.customRangeAria')}
          className={cn(
            'flex flex-wrap items-center gap-x-3 gap-y-2 border-b px-3.5 py-2 text-xs',
            deepCanvas ? 'border-white/10 bg-white/[0.03] text-[#cbd5e1]' : 'border-border bg-muted/35 text-foreground',
          )}
        >
          <div className="flex flex-wrap items-center gap-1.5">
            <label htmlFor={rangeStartId} className={cn('text-2xs font-medium', deepCanvas ? 'text-[#94a3b8]' : 'text-muted-foreground')}>
              {t('proj.graph.customStartLabel')}
            </label>
            <input
              id={rangeStartId}
              name="range_start"
              type="datetime-local"
              value={customStart}
              aria-invalid={rangeInvalid || undefined}
              aria-describedby={rangeInvalid ? rangeErrorId : undefined}
              onChange={(event) => setCustomStart(event.target.value)}
              className={cn(
                'min-h-7 rounded-md border px-2 py-0.5 font-mono text-2xs tabular-nums accent-primary focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-ring',
                deepCanvas
                  ? 'border-white/20 bg-white/5 text-white [color-scheme:dark]'
                  : 'border-input bg-background text-foreground dark:[color-scheme:dark]',
                rangeInvalid && 'border-danger',
              )}
            />
          </div>
          <div className="flex flex-wrap items-center gap-1.5">
            <label htmlFor={rangeEndId} className={cn('text-2xs font-medium', deepCanvas ? 'text-[#94a3b8]' : 'text-muted-foreground')}>
              {t('proj.graph.customEndLabel')}
            </label>
            <input
              id={rangeEndId}
              name="range_end"
              type="datetime-local"
              value={customEnd}
              aria-invalid={rangeInvalid || undefined}
              aria-describedby={rangeInvalid ? rangeErrorId : undefined}
              onChange={(event) => setCustomEnd(event.target.value)}
              className={cn(
                'min-h-7 rounded-md border px-2 py-0.5 font-mono text-2xs tabular-nums accent-primary focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-ring',
                deepCanvas
                  ? 'border-white/20 bg-white/5 text-white [color-scheme:dark]'
                  : 'border-input bg-background text-foreground dark:[color-scheme:dark]',
                rangeInvalid && 'border-danger',
              )}
            />
          </div>
          {(customStart !== '' || customEnd !== '') ? (
            <button
              type="button"
              onClick={() => { setCustomStart(''); setCustomEnd(''); }}
              className={cn(
                'min-h-6 cursor-pointer rounded-md border px-2 py-0.5 text-2xs font-medium transition-colors focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-ring',
                deepCanvas
                  ? 'border-white/15 bg-white/5 text-[#cbd5e1] hover:border-white/30 hover:text-white'
                  : 'border-border bg-raised text-muted-foreground hover:border-border-strong hover:text-foreground',
              )}
            >
              {t('proj.graph.customClearBtn')}
            </button>
          ) : null}
          {rangeInvalid ? (
            <span id={rangeErrorId} role="status" className="text-2xs font-medium text-danger">
              {t('proj.graph.customRangeInvalid')}
            </span>
          ) : null}
        </search>
      ) : null}

      {/* Main visualization stage */}
      {matchedWorkCount === 0 && historyScope !== 'active' && !rangeInvalid ? (
        <div className={cn('flex flex-col items-center justify-center gap-2 px-4 py-10 text-center text-xs', deepCanvas ? 'text-[#94a3b8]' : 'text-muted-foreground')}>
          <p>{t('proj.graph.customEmptyHint')}</p>
          <button
            type="button"
            onClick={() => setHistoryScope('all')}
            className={cn(
              'min-h-7 cursor-pointer rounded-md border px-2.5 py-1 text-2xs font-medium transition-colors focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-ring',
              deepCanvas
                ? 'border-white/20 bg-white/10 text-white hover:bg-white/15'
                : 'border-border bg-raised text-foreground hover:border-border-strong',
            )}
          >
            {t('proj.graph.showAllBtn')}
          </button>
        </div>
      ) : mode === 'hud' && hud ? (
        <div className="overflow-x-auto p-3 sm:p-4">
          <div
            className="relative mx-auto"
            style={{ width: `${hud.width}px`, height: `${hud.height}px` }}
            onMouseLeave={() => setHoveredId(null)}
          >
            <svg
              viewBox={`0 0 ${hud.width} ${hud.height}`}
              aria-hidden="true"
              className="pointer-events-none absolute inset-0 h-full w-full overflow-visible"
            >
              {hud.edges.map(({ from, to }) => {
                const x1 = from.x + from.w;
                const y1 = from.y + from.h / 2;
                const x2 = to.x;
                const y2 = to.y + to.h / 2;
                const col = nodeColor(to.node);
                const dimmed = lineage !== null && (!lineage.has(from.node.id) || !lineage.has(to.node.id));
                const d = pcbPath(x1, y1, x2, y2);
                const isRunning = to.node.isLive;
                const isReview = to.node.kind === 'review';
                const isScheduledEdge = to.node.isScheduled;
                return (
                  <g key={`${from.node.id}->${to.node.id}`} style={{ opacity: dimmed ? 0.16 : (!isScheduledEdge && (to.node.tone === 'success' || to.node.tone === 'ended') ? 0.45 : 0.92), transition: 'opacity 150ms ease' }}>
                    <path
                      d={d}
                      fill="none"
                      stroke={col}
                      strokeWidth={isRunning ? 2 : 1.6}
                      strokeDasharray={!isRunning && (isReview || isScheduledEdge) ? '5 4' : undefined}
                      className={isRunning ? 'dispatch-dash-flow' : undefined}
                    />
                    <circle cx={x1 + 1} cy={y1} r="3.4" fill={deepCanvas ? '#060913' : 'var(--background)'} stroke={col} strokeWidth="1.7" />
                    <circle cx={x2 - 1} cy={y2} r="3.4" fill={col} />
                  </g>
                );
              })}
            </svg>

            {hud.nodes.map(({ node, x, y, w, h }) => {
              const col = nodeColor(node);
              const dimmed = lineage !== null && !lineage.has(node.id);
              const highlighted = hoveredId === node.id;
              return (
                <button
                  key={node.id}
                  type="button"
                  data-dispatch-node={node.id}
                  title={`${node.code} · ${node.title}\n${node.actor}\n${node.detailLine}`}
                  onMouseEnter={() => setHoveredId(node.id)}
                  onFocus={() => setHoveredId(node.id)}
                  onBlur={() => setHoveredId((cur) => (cur === node.id ? null : cur))}
                  onClick={() => handleNodeClick(node)}
                  style={{
                    left: `${x}px`,
                    top: `${y}px`,
                    width: `${w}px`,
                    height: `${h}px`,
                    opacity: dimmed ? 0.28 : 1,
                    background: node.kind === 'lead'
                      ? (deepCanvas ? 'rgba(20, 34, 61, 0.9)' : 'color-mix(in oklab, var(--brand-soft) 50%, var(--raised))')
                      : (deepCanvas ? 'rgba(13, 21, 38, 0.86)' : 'color-mix(in oklab, var(--raised) 94%, transparent)'),
                    borderColor: highlighted
                      ? col
                      : node.kind === 'lead'
                        ? (deepCanvas ? 'rgba(56, 189, 248, 0.42)' : 'var(--brand-border)')
                        : (deepCanvas ? 'rgba(148, 163, 184, 0.28)' : 'var(--border-strong)'),
                    boxShadow: highlighted ? `0 0 0 1px ${col}` : undefined,
                  }}
                  className={cn(
                    'dispatch-chamfer absolute flex flex-col justify-between border px-3 py-2 text-left transition-all duration-150',
                    deepCanvas ? 'text-[#f1f5f9] hover:brightness-110' : 'text-foreground hover:bg-hover/60',
                  )}
                >
                  <div className="flex items-center justify-between gap-2 font-mono text-2xs leading-none">
                    <span className="font-semibold tracking-wide" style={{ color: col }}>{node.code}</span>
                    <span className="inline-flex items-center gap-1" style={{ color: col }}>
                      <span
                        className={cn('size-1.5 rounded-full', node.isLive && 'animate-breathe')}
                        style={{ background: col }}
                      />
                      {node.stateLabel}
                    </span>
                  </div>
                  <div className="truncate text-xs font-semibold leading-tight">{node.title}</div>
                  <div
                    className="truncate font-mono text-2xs leading-none"
                    style={{ color: deepCanvas ? '#94a3b8' : 'var(--muted-foreground)' }}
                  >
                    {node.actor}
                  </div>
                </button>
              );
            })}
          </div>
        </div>
      ) : (
        <div className="overflow-x-auto p-3 sm:p-4" onMouseLeave={() => setHoveredId(null)}>
          <div className="min-w-[660px]">
            {/* Gantt header & proportional time ruler */}
            <div
              className={cn(
                'grid grid-cols-[minmax(230px,38%)_minmax(0,1fr)_4.5rem] items-end gap-3 border-b px-2.5 pb-2 font-mono text-2xs',
                deepCanvas ? 'border-white/10 text-[#8c9bb5]' : 'border-border text-muted-foreground',
              )}
            >
              <div className="truncate font-semibold tracking-wide">{t('proj.graph.ganttColWork')}</div>
              <div className="relative h-5" aria-label={t('proj.graph.ganttAxisAria')}>
                {GANTT_TICKS.map((tick) => {
                  const pct = tick * 100;
                  // Avoid overlapping clock ticks with the live NOW badge.
                  if (timeWindow.nowPct !== null && Math.abs(pct - timeWindow.nowPct) < 12) return null;
                  const label = formatAxisTick(
                    timeWindow.minStart + tick * timeWindow.span,
                    timeWindow.span,
                    timeWindow.multiDay,
                  );
                  return (
                    <span
                      key={tick}
                      style={{ left: `${pct}%` }}
                      className={cn(
                        'absolute bottom-0 whitespace-nowrap tabular-nums',
                        tick === 0 ? 'translate-x-0' : tick === 1 ? '-translate-x-full' : '-translate-x-1/2',
                      )}
                    >
                      {label}
                    </span>
                  );
                })}
                {timeWindow.nowPct !== null ? (
                  <span
                    style={{
                      left: `${timeWindow.nowPct}%`,
                      color: toneColor('running'),
                      background: deepCanvas ? 'rgba(6, 9, 19, 0.94)' : 'var(--background)',
                      borderColor: toneColor('running'),
                    }}
                    className={cn(
                      'absolute bottom-0 inline-flex items-center gap-1 whitespace-nowrap rounded-xs border px-1.5 py-0 text-[10px] font-semibold leading-tight tracking-wide tabular-nums',
                      timeWindow.nowPct > 88
                        ? '-translate-x-full'
                        : timeWindow.nowPct < 12
                          ? 'translate-x-0'
                          : '-translate-x-1/2',
                    )}
                  >
                    <span className="size-1.5 rounded-full animate-breathe" style={{ background: toneColor('running') }} />
                    {t('proj.graph.ganttNow')} · {formatClock(nowMs)}
                  </span>
                ) : null}
              </div>
              <div className="text-right font-semibold tracking-wide">{t('proj.graph.ganttColDuration')}</div>
            </div>

            {/* Swimlanes with shared vertical gridlines and NOW cursor */}
            <div className="relative mt-1.5 space-y-1">
              {/* Background gridlines aligned strictly to the middle timeline column */}
              <div
                aria-hidden="true"
                className="pointer-events-none absolute inset-0 grid grid-cols-[minmax(230px,38%)_minmax(0,1fr)_4.5rem] gap-3 px-2.5"
              >
                <div />
                <div className="relative h-full">
                  {GANTT_TICKS.map((tick) => (
                    <span
                      key={tick}
                      style={{
                        left: `${tick * 100}%`,
                        borderColor: deepCanvas ? 'rgba(148, 163, 184, 0.14)' : 'color-mix(in oklab, var(--border) 78%, transparent)',
                      }}
                      className="absolute inset-y-0 border-l border-dashed"
                    />
                  ))}
                  {timeWindow.nowPct !== null ? (
                    <span
                      style={{
                        left: `${timeWindow.nowPct}%`,
                        background: toneColor('running'),
                        opacity: 0.72,
                      }}
                      className="absolute inset-y-0 w-[1.5px] -translate-x-1/2"
                    />
                  ) : null}
                </div>
                <div />
              </div>

              {ganttRows.map((row) => {
                const { node, seqIndex, parentStartMs, spanStartMs, spanEndMs, hasChildren } = row;
                const col = nodeColor(node);
                const indentPx = Math.min(node.depth, 4) * 16;
                const dimmed = lineage !== null && !lineage.has(node.id);
                const highlighted = hoveredId === node.id;
                const elapsed = elapsedLabel(node, nowMs, t);
                const toRawPct = (ms: number): number => ((ms - timeWindow.minStart) / timeWindow.span) * 100;
                const toPct = (ms: number): number => Math.max(0, Math.min(100, toRawPct(ms)));

                const isOrchestrator = node.kind === 'router' || node.kind === 'lead';
                const queuedOnly = !isOrchestrator && isQueuedState(node.state);
                const ownStartMs = isOrchestrator ? (spanStartMs ?? timeWindow.minStart) : (node.startMs ?? timeWindow.minStart);
                const ownEndMs = isOrchestrator
                  ? (spanEndMs ?? timeWindow.axisEnd)
                  : (effectiveNodeEndMs(node, nowMs) ?? ownStartMs);

                const entirelyBeforeWindow = !isOrchestrator
                  && ownEndMs < timeWindow.minStart;
                const clippedLeft = ownStartMs < timeWindow.minStart && ownEndMs >= timeWindow.minStart;

                const minWidth = 1.4;
                let barLeft = toPct(ownStartMs);
                const rawRight = toPct(Math.max(ownStartMs, ownEndMs));
                if (barLeft > 100 - minWidth) barLeft = 100 - minWidth;
                const barRight = Math.min(100, Math.max(barLeft + minWidth, rawRight));
                const barWidth = Math.max(minWidth, barRight - barLeft);

                const hasRunSpans = !isOrchestrator && node.runSpans.length > 0;
                const hasWaitLead = !isOrchestrator
                  && !hasRunSpans
                  && !queuedOnly
                  && node.startMs !== null
                  && node.runStartMs !== null
                  && node.runStartMs > node.startMs + 1000
                  && node.runStartMs < ownEndMs;
                const runLeft = hasWaitLead ? Math.min(barRight - 0.8, Math.max(barLeft + 0.6, toPct(node.runStartMs!))) : barLeft;
                const waitWidth = hasWaitLead ? Math.max(0.6, runLeft - barLeft) : 0;
                const execWidth = Math.max(1.0, barRight - runLeft);

                const showBracket = !isOrchestrator
                  && hasChildren
                  && spanStartMs !== null
                  && spanEndMs !== null
                  && spanEndMs >= spanStartMs
                  && spanEndMs >= timeWindow.minStart;
                const bracketLeft = showBracket ? toPct(spanStartMs!) : 0;
                const bracketWidth = showBracket ? Math.max(minWidth, toPct(spanEndMs!) - bracketLeft) : 0;

                const showParentLead = !isOrchestrator
                  && node.depth > 1
                  && !entirelyBeforeWindow
                  && parentStartMs !== null
                  && node.startMs !== null
                  && node.startMs > parentStartMs;
                const leadLeft = showParentLead ? toPct(parentStartMs!) : 0;
                const leadWidth = showParentLead ? Math.max(0, barLeft - leadLeft) : 0;

                const startClockLabel = node.startMs !== null
                  ? formatAxisTick(node.startMs, timeWindow.span, timeWindow.multiDay)
                  : null;
                const endClockLabel = ownEndMs !== null
                  ? (node.isLive ? t('proj.graph.ganttNow') : formatAxisTick(ownEndMs, timeWindow.span, timeWindow.multiDay))
                  : null;
                const roundsNote = node.runSpans.length > 1
                  ? ` · ${t('proj.graph.ganttRounds', { count: node.runSpans.length })}`
                  : '';
                const timingSummary = startClockLabel && endClockLabel
                  ? `${startClockLabel} → ${endClockLabel} (${elapsed}${roundsNote})`
                  : elapsed;
                const firstWaitMs = hasRunSpans
                  ? (node.runSpans[0]!.startedMs !== null && node.runSpans[0]!.startedMs > node.runSpans[0]!.createdMs + 1000
                    ? node.runSpans[0]!.startedMs - node.runSpans[0]!.createdMs
                    : 0)
                  : (hasWaitLead && node.startMs !== null && node.runStartMs !== null ? node.runStartMs - node.startMs : 0);
                const waitSummary = firstWaitMs > 1000
                  ? `\n${t('proj.graph.ganttWaitDuration', { duration: formatDuration(firstWaitMs) })}`
                  : '';

                // Orchestrator dispatch pulse milestones (Project Router or Domain Lead).
                const routerMilestones = isOrchestrator
                  ? ganttRows
                    .filter((r) => (
                      node.kind === 'router'
                        ? (r.node.kind === 'work' && r.node.startMs !== null)
                        : (r.node.parentId === node.id && r.node.startMs !== null)
                    ))
                    .map((r) => ({
                      id: r.node.id,
                      seq: r.seqIndex,
                      tone: r.node.tone,
                      pct: toRawPct(r.node.startMs!),
                    }))
                    .filter((m) => m.pct >= -1 && m.pct <= 101)
                  : [];

                return (
                  <button
                    key={node.id}
                    type="button"
                    data-dispatch-node={node.id}
                    data-gantt-seq={seqIndex ?? undefined}
                    title={`${seqIndex ? `#${seqIndex} · ` : ''}${node.code} · ${node.title}\n${node.actor}\n${timingSummary}${waitSummary}\n${node.detailLine}`}
                    onMouseEnter={() => setHoveredId(node.id)}
                    onFocus={() => setHoveredId(node.id)}
                    onBlur={() => setHoveredId((cur) => (cur === node.id ? null : cur))}
                    onClick={() => handleNodeClick(node)}
                    style={{
                      opacity: dimmed ? 0.34 : 1,
                      background: deepCanvas
                        ? (node.kind === 'router'
                          ? 'rgba(15, 23, 42, 0.88)'
                          : node.kind === 'lead'
                            ? 'rgba(30, 41, 59, 0.78)'
                            : 'rgba(15, 23, 42, 0.62)')
                        : (node.kind === 'router'
                          ? 'color-mix(in oklab, var(--muted) 72%, var(--raised))'
                          : node.kind === 'lead'
                            ? 'color-mix(in oklab, var(--brand-soft) 45%, var(--raised))'
                            : 'color-mix(in oklab, var(--raised) 90%, transparent)'),
                      borderColor: highlighted
                        ? col
                        : (node.kind === 'lead'
                          ? (deepCanvas ? 'rgba(56, 189, 248, 0.28)' : 'var(--brand-border)')
                          : (deepCanvas ? 'rgba(148, 163, 184, 0.18)' : 'var(--border)')),
                    }}
                    className={cn(
                      'relative z-1 grid w-full grid-cols-[minmax(230px,38%)_minmax(0,1fr)_4.5rem] items-center gap-3 rounded-lg border px-2.5 py-2 text-left transition-all duration-150',
                      deepCanvas ? 'text-[#f1f5f9] hover:border-[#38bdf8]/60' : 'text-foreground hover:border-primary/60 hover:bg-hover/35',
                    )}
                  >
                    {/* Left lane label: tree + order badge + title + compact actor */}
                    <div className="min-w-0" style={{ paddingLeft: `${indentPx}px` }}>
                      <div className="flex min-w-0 items-center gap-1.5">
                        {node.depth > 0 ? (
                          <span
                            aria-hidden="true"
                            className="flex-none font-mono text-2xs"
                            style={{ color: deepCanvas ? '#64748b' : 'var(--faint)' }}
                          >
                            └─
                          </span>
                        ) : null}
                        {seqIndex !== null ? (
                          <span
                            className={cn(
                              'flex-none rounded-xs border px-1 py-0 font-mono text-[10px] font-semibold leading-tight tabular-nums',
                              deepCanvas
                                ? 'border-white/15 bg-white/8 text-[#cbd5e1]'
                                : 'border-border bg-muted text-muted-foreground',
                            )}
                          >
                            #{seqIndex}
                          </span>
                        ) : null}
                        {node.tone === 'failed' ? (
                          <span
                            aria-hidden="true"
                            className="size-2 flex-none rotate-45"
                            style={{ background: col }}
                          />
                        ) : (
                          <span
                            aria-hidden="true"
                            className={cn('size-2 flex-none rounded-full', node.isLive && 'animate-breathe')}
                            style={{ background: col }}
                          />
                        )}
                        <span className="flex-none font-mono text-2xs font-semibold" style={{ color: col }}>
                          {node.code}
                        </span>
                        <span className="min-w-0 truncate text-xs font-medium">{node.title}</span>
                      </div>
                      <div
                        className="mt-0.5 flex min-w-0 items-center gap-1.5 pl-4 font-mono text-[10px] leading-tight"
                        style={{ color: deepCanvas ? '#94a3b8' : 'var(--muted-foreground)' }}
                      >
                        <span className="min-w-0 truncate">{node.actor}</span>
                        <span aria-hidden="true">·</span>
                        <span className="flex-none" style={{ color: col }}>{node.stateLabel}</span>
                        {node.runSpans.length > 1 ? (
                          <>
                            <span aria-hidden="true">·</span>
                            <span className="flex-none">{t('proj.graph.ganttRounds', { count: node.runSpans.length })}</span>
                          </>
                        ) : null}
                      </div>
                    </div>

                    {/* Middle Gantt bar track */}
                    <div className="relative h-7 w-full">
                      {/* Parent-to-child dispatch causality dotted lead-in */}
                      {showParentLead && leadWidth > 0.4 ? (
                        <div
                          aria-hidden="true"
                          style={{
                            left: `${leadLeft}%`,
                            width: `${leadWidth}%`,
                            borderColor: deepCanvas ? 'rgba(148, 163, 184, 0.4)' : 'color-mix(in oklab, var(--muted-foreground) 45%, transparent)',
                          }}
                          className="pointer-events-none absolute top-1/2 -translate-y-1/2 border-t border-dashed"
                        >
                          <span
                            style={{
                              background: deepCanvas ? '#94a3b8' : 'var(--muted-foreground)',
                            }}
                            className="absolute -left-0.5 -top-[2.5px] size-1 rounded-full opacity-75"
                          />
                        </div>
                      ) : null}

                      {/* Parent subtree envelope summary bracket */}
                      {showBracket ? (
                        <div
                          aria-hidden="true"
                          data-gantt-bracket={node.id}
                          style={{
                            left: `${bracketLeft}%`,
                            width: `${bracketWidth}%`,
                            borderColor: col,
                            opacity: 0.65,
                          }}
                          className="pointer-events-none absolute top-0.5 h-1.5 border-x-[1.5px] border-t-[1.5px]"
                        />
                      ) : null}

                      {isOrchestrator ? (
                        /* Sleek dispatch pulse rail with exact milestone dots per dispatched work */
                        <div className="relative flex h-full w-full items-center" data-gantt-bar={node.id}>
                          <div
                            aria-hidden="true"
                            style={{
                              left: `${barLeft}%`,
                              width: `${barWidth}%`,
                              background: `color-mix(in srgb, ${col} 28%, transparent)`,
                            }}
                            className="absolute h-[2px] rounded-full"
                          />
                          {routerMilestones.map((m) => {
                            const mCol = toneColor(m.tone);
                            const clampedPct = Math.max(0.5, Math.min(99.5, m.pct));
                            const mDimmed = lineage !== null && !lineage.has(m.id);
                            return (
                              <span
                                key={m.id}
                                data-gantt-milestone={m.id}
                                style={{
                                  left: `${clampedPct}%`,
                                  background: mCol,
                                  opacity: mDimmed ? 0.25 : 1,
                                  boxShadow: `0 0 0 2px ${deepCanvas ? '#0f172a' : 'var(--raised)'}`,
                                }}
                                className="absolute size-2 -translate-x-1/2 rounded-full transition-opacity"
                              />
                            );
                          })}
                          <span
                            className="pointer-events-none relative z-1 ml-auto rounded-xs px-1 font-mono text-[10px]"
                            style={{
                              color: deepCanvas ? '#94a3b8' : 'var(--muted-foreground)',
                              background: deepCanvas ? 'rgba(15, 23, 42, 0.78)' : 'color-mix(in oklab, var(--muted) 75%, var(--raised))',
                            }}
                          >
                            {node.detailLine}
                          </span>
                        </div>
                      ) : entirelyBeforeWindow ? (
                        <div className="flex h-full items-center">
                          <span
                            data-gantt-offwindow={node.id}
                            className={cn(
                              'inline-flex items-center gap-1 rounded-xs border border-dashed px-1.5 py-0.5 font-mono text-[10px] whitespace-nowrap',
                              deepCanvas
                                ? 'border-white/15 text-[#94a3b8]'
                                : 'border-border text-muted-foreground',
                            )}
                          >
                            ◀ {t('proj.graph.ganttBeforeWindow')}
                          </span>
                        </div>
                      ) : hasRunSpans ? (
                        <>
                          {/* Slim lifecycle rail spanning task creation through end across multi-round pauses */}
                          <div
                            aria-hidden="true"
                            data-gantt-lifecycle={node.id}
                            style={{
                              left: `${barLeft}%`,
                              width: `${barWidth}%`,
                              background: `color-mix(in srgb, ${col} 22%, transparent)`,
                            }}
                            className="pointer-events-none absolute top-1/2 h-[2px] -translate-y-1/2 rounded-full"
                          />
                          {node.runSpans.map((span, idx) => {
                            const spanCol = toneColor(span.tone);
                            const execStart = span.startedMs ?? span.createdMs;
                            const execEnd = span.isLive ? nowMs : Math.max(execStart, span.endedMs ?? execStart);
                            if (execEnd < timeWindow.minStart && span.createdMs < timeWindow.minStart) return null;

                            const spanClippedLeft = execStart < timeWindow.minStart;
                            let runSegLeft = toPct(execStart);
                            const runSegRawRight = toPct(execEnd);
                            if (runSegLeft > 100 - minWidth) runSegLeft = 100 - minWidth;
                            const runSegRight = Math.min(100, Math.max(runSegLeft + minWidth, runSegRawRight));
                            const runSegWidth = Math.max(minWidth, runSegRight - runSegLeft);

                            const spanHasWait = span.startedMs !== null
                              && span.startedMs > span.createdMs + 1000
                              && span.startedMs >= timeWindow.minStart;
                            const waitSegLeft = spanHasWait ? toPct(span.createdMs) : runSegLeft;
                            const waitSegWidth = spanHasWait ? Math.max(0.5, runSegLeft - waitSegLeft) : 0;
                            const roundLabel = node.runSpans.length > 1
                              ? `R${idx + 1} · ${formatClock(execStart)}`
                              : formatClock(execStart);

                            return (
                              <span key={span.id} className="contents">
                                {spanHasWait && waitSegWidth > 0.3 ? (
                                  <div
                                    data-gantt-wait={node.id}
                                    style={{
                                      left: `${waitSegLeft}%`,
                                      width: `${waitSegWidth}%`,
                                      background: `color-mix(in srgb, ${spanCol} 10%, transparent)`,
                                      borderColor: `color-mix(in srgb, ${spanCol} 55%, transparent)`,
                                    }}
                                    className="absolute bottom-1 top-2 rounded-l-xs border border-r-0 border-dashed"
                                  />
                                ) : null}
                                <div
                                  data-gantt-bar={node.id}
                                  data-gantt-run={span.id}
                                  style={{
                                    left: `${runSegLeft}%`,
                                    width: `${runSegWidth}%`,
                                    background: `color-mix(in srgb, ${spanCol} 28%, transparent)`,
                                    borderColor: spanCol,
                                    boxShadow: highlighted ? `0 0 0 1px ${spanCol}` : undefined,
                                  }}
                                  className={cn(
                                    'absolute bottom-1 top-2 flex items-center overflow-hidden border',
                                    spanClippedLeft
                                      ? 'rounded-r-xs border-l-0'
                                      : spanHasWait
                                        ? 'rounded-r-xs'
                                        : 'rounded-xs',
                                  )}
                                >
                                  {!spanClippedLeft ? (
                                    <span
                                      aria-hidden="true"
                                      className="h-full w-1 flex-none"
                                      style={{ background: spanCol }}
                                    />
                                  ) : null}
                                  {runSegWidth >= 14 ? (
                                    <span
                                      className="truncate px-1.5 font-mono text-[10px] font-medium tabular-nums"
                                      style={{ color: deepCanvas ? '#f1f5f9' : 'var(--foreground)' }}
                                    >
                                      {roundLabel}
                                    </span>
                                  ) : null}
                                  {span.isLive ? (
                                    <div
                                      className="dispatch-scan-bar pointer-events-none absolute inset-y-0 w-1/3"
                                      style={{
                                        background: `linear-gradient(90deg, transparent, ${spanCol}, transparent)`,
                                        opacity: 0.72,
                                      }}
                                    />
                                  ) : null}
                                </div>
                              </span>
                            );
                          })}
                        </>
                      ) : (
                        <>
                          {/* Optional queued / wait lead segment before latest_run.started_at */}
                          {hasWaitLead ? (
                            <div
                              data-gantt-wait={node.id}
                              style={{
                                left: `${barLeft}%`,
                                width: `${waitWidth}%`,
                                background: `color-mix(in srgb, ${col} 10%, transparent)`,
                                borderColor: `color-mix(in srgb, ${col} 55%, transparent)`,
                              }}
                              className="absolute bottom-1 top-2 rounded-l-xs border border-r-0 border-dashed"
                            />
                          ) : null}

                          {/* Main execution / active bar */}
                          <div
                            data-gantt-bar={node.id}
                            style={{
                              left: `${runLeft}%`,
                              width: `${execWidth}%`,
                              background: queuedOnly
                                ? `color-mix(in srgb, ${col} 12%, transparent)`
                                : `color-mix(in srgb, ${col} 26%, transparent)`,
                              borderColor: col,
                              boxShadow: highlighted ? `0 0 0 1px ${col}` : undefined,
                            }}
                            className={cn(
                              'absolute bottom-1 top-2 flex items-center overflow-hidden border',
                              clippedLeft
                                ? 'rounded-r-xs border-l-0'
                                : hasWaitLead
                                  ? 'rounded-r-xs'
                                  : 'rounded-xs',
                              queuedOnly && 'border-dashed',
                            )}
                          >
                            {!queuedOnly && !clippedLeft ? (
                              <span
                                aria-hidden="true"
                                className="h-full w-1 flex-none"
                                style={{ background: col }}
                              />
                            ) : null}
                            {execWidth >= 14 && startClockLabel ? (
                              <span
                                className="truncate px-1.5 font-mono text-[10px] font-medium tabular-nums"
                                style={{ color: deepCanvas ? '#f1f5f9' : 'var(--foreground)' }}
                              >
                                {startClockLabel}
                              </span>
                            ) : null}
                            {node.isLive ? (
                              <div
                                className="dispatch-scan-bar pointer-events-none absolute inset-y-0 w-1/3"
                                style={{
                                  background: `linear-gradient(90deg, transparent, ${col}, transparent)`,
                                  opacity: 0.72,
                                }}
                              />
                            ) : null}
                          </div>
                        </>
                      )}
                    </div>

                    {/* Right aligned duration / status column */}
                    <span
                      className="text-right font-mono text-2xs font-medium whitespace-nowrap tabular-nums"
                      style={{ color: col }}
                    >
                      {elapsed}
                    </span>
                  </button>
                );
              })}
            </div>
          </div>
        </div>
      )}

      {/* Footer legend */}
      <div
        className={cn(
          'flex flex-wrap items-center justify-between gap-2 border-t px-3.5 py-2 text-2xs',
          deepCanvas ? 'border-white/10 text-[#8c9bb5]' : 'border-border text-muted-foreground',
        )}
      >
        <span>
          {mode === 'hud'
            ? t('proj.graph.footerHud')
            : t('proj.graph.footerTrace')}
        </span>
        <span className="font-mono">{hasLeadTier ? 'SYS · LEAD · WRK · SUB · REV · CLU' : 'SYS · WRK · SUB · REV · CLU'}</span>
      </div>
    </section>
  );
}
