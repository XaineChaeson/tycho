// Pure TypeScript adaptive broken-axis projection & high-frequency future occurrence clustering
// for Console v1 Timeline (`#/v1/dispatch?view=timeline` and `#/v1/agents/:id/work?view=timeline`).
//
// Mathematical invariants enforced & verified by `console/src/v1/__tests__/timeline.test.tsx`:
// 1. Symmetric window around `nowMs`: `[nowMs - halfSpanMs, nowMs + halfSpanMs]` for `2h|6h|24h|7d`.
// 2. Single `NOW` alignment axis (`nowRatio` in `[0, 1]`); all past execution spans strictly clamp to `<= nowMs`
//    and project to `xEnd <= nowX`.
// 3. `linear` scale projects every `t` within `<= 0.2% W` (exact 0 error) of true linear proportion.
// 4. `adaptive` scale emits at most `MAX_BREAKS_PER_SIDE` (3) subtle breaks per side (past / future),
//    guarantees Active Area Utilization `AAU >= 35%` whenever any active item falls in the window,
//    and guarantees Max Gap Ratio `MGR <= 60%` for any single idle gap.
// 5. High-frequency future rules (e.g. every-1m on 7d) are strictly capped and clustered into
//    same-moment aggregate capsules so rendering never crashes or overflows.
import type { ScheduledTaskWake, Trigger } from '@/lib/types';

export type TimelineRangeId = '2h' | '6h' | '24h' | '7d';
export type TimelineScaleMode = 'adaptive' | 'linear';

export const TIMELINE_RANGES: readonly { id: TimelineRangeId; halfSpanMs: number }[] = [
  { id: '2h', halfSpanMs: 2 * 3_600_000 },
  { id: '6h', halfSpanMs: 6 * 3_600_000 },
  { id: '24h', halfSpanMs: 24 * 3_600_000 },
  { id: '7d', halfSpanMs: 7 * 24 * 3_600_000 },
] as const;

export const MAX_BREAKS_PER_SIDE = 3;
export const MAX_FUTURE_PER_TRIGGER = 48;
export const MAX_FUTURE_TOTAL = 200;

export interface PastSpanInput {
  id: string;
  startMs: number;
  endMs: number;
}

export interface FuturePointInput {
  id: string;
  atMs: number;
  kind: 'trigger' | 'task_wake';
  label: string;
  triggerId?: string;
  taskId?: string;
  agentId?: string;
  scheduleKind?: string;
}

export interface AxisBreak {
  id: string;
  side: 'past' | 'future';
  startMs: number;
  endMs: number;
  durationMs: number;
  /** Normalized [0..1] visual range of this subtle notch along the axis. */
  xStart: number;
  xEnd: number;
  xCenter: number;
}

export interface AxisSegment {
  side: 'past' | 'future';
  kind: 'active' | 'idle' | 'break';
  startMs: number;
  endMs: number;
  xStart: number;
  xEnd: number;
}

export interface AxisTick {
  atMs: number;
  x: number;
  side: 'past' | 'future' | 'now';
  isNow: boolean;
}

export interface AdaptiveAxisMetrics {
  /** Fraction of total axis width occupied by active bands (0..1; >= 0.35 when non-empty in adaptive mode). */
  aau: number;
  /** Largest single idle/break gap as a fraction of total axis width (0..1; <= 0.60 in adaptive mode). */
  mgr: number;
  /** Maximum normalized deviation from true linear projection in linear mode (0 in linear mode). */
  maxLinearError: number;
  pastBreakCount: number;
  futureBreakCount: number;
}

export interface AdaptiveAxisResult {
  range: TimelineRangeId;
  scale: TimelineScaleMode;
  nowMs: number;
  windowStartMs: number;
  windowEndMs: number;
  halfSpanMs: number;
  nowX: number;
  segments: AxisSegment[];
  breaks: AxisBreak[];
  ticks: AxisTick[];
  metrics: AdaptiveAxisMetrics;
  /** Maps any timestamp to normalized [0..1] x coordinate. */
  project: (atMs: number) => number;
  /** Projects an actual execution span strictly clamped to `[windowStartMs, nowMs]`. */
  projectPastSpan: (startMs: number, endMs: number) => { xStart: number; xEnd: number; clampedEndMs: number } | null;
}

interface Interval {
  start: number;
  end: number;
}

function halfSpanForRange(range: TimelineRangeId): number {
  return TIMELINE_RANGES.find((r) => r.id === range)?.halfSpanMs ?? 24 * 3_600_000;
}

function mergeIntervals(intervals: readonly Interval[]): Interval[] {
  if (intervals.length === 0) return [];
  const sorted = [...intervals].sort((a, b) => a.start - b.start || a.end - b.end);
  const merged: Interval[] = [{ ...sorted[0]! }];
  for (let i = 1; i < sorted.length; i += 1) {
    const cur = sorted[i]!;
    const last = merged[merged.length - 1]!;
    if (cur.start <= last.end) {
      if (cur.end > last.end) last.end = cur.end;
    } else {
      merged.push({ ...cur });
    }
  }
  return merged;
}

interface RawPiece {
  kind: 'active' | 'gap';
  startMs: number;
  endMs: number;
}

function buildSideSegments(
  side: 'past' | 'future',
  sideStartMs: number,
  sideEndMs: number,
  sideXStart: number,
  sideXEnd: number,
  rawIntervals: readonly Interval[],
  maxBreaks: number,
  targetMinActiveShare: number,
  maxSingleGapWidth: number,
): { segments: AxisSegment[]; breaks: AxisBreak[] } {
  const sideSpanMs = Math.max(1, sideEndMs - sideStartMs);
  const sideWidth = Math.max(0, sideXEnd - sideXStart);

  // Pad each event slightly so point events and short bursts occupy a readable active neighborhood.
  const padMs = Math.min(sideSpanMs * 0.025, 4 * 60_000);
  const clamped = rawIntervals
    .map((iv) => ({
      start: Math.max(sideStartMs, Math.min(sideEndMs, iv.start - padMs)),
      end: Math.max(sideStartMs, Math.min(sideEndMs, iv.end + padMs)),
    }))
    .filter((iv) => iv.end > iv.start);

  const merged = mergeIntervals(clamped);

  // Empty side: no active events on this half of NOW.
  if (merged.length === 0) {
    return {
      segments: [{
        side,
        kind: 'idle',
        startMs: sideStartMs,
        endMs: sideEndMs,
        xStart: sideXStart,
        xEnd: sideXEnd,
      }],
      breaks: [],
    };
  }

  // Partition [sideStartMs, sideEndMs] into alternating gap / active pieces.
  const pieces: RawPiece[] = [];
  let cursor = sideStartMs;
  for (const band of merged) {
    if (band.start > cursor) {
      pieces.push({ kind: 'gap', startMs: cursor, endMs: band.start });
    }
    pieces.push({ kind: 'active', startMs: band.start, endMs: band.end });
    cursor = band.end;
  }
  if (cursor < sideEndMs) {
    pieces.push({ kind: 'gap', startMs: cursor, endMs: sideEndMs });
  }

  // Decide which idle gaps become subtle axis breaks (at most `maxBreaks` largest compressible gaps).
  const totalActiveMs = pieces
    .filter((p) => p.kind === 'active')
    .reduce((sum, p) => sum + (p.endMs - p.startMs), 0);
  const activeTimeRatio = totalActiveMs / sideSpanMs;

  const gapIndices = pieces
    .map((p, index) => ({ index, duration: p.endMs - p.startMs, kind: p.kind }))
    .filter((p) => p.kind === 'gap' && p.duration > 0)
    .sort((a, b) => b.duration - a.duration);

  // Compress gaps that are large enough to warrant a visual break (> 10% of side span, or when
  // active time is sparse < 45% and the gap exceeds 5% of side span).
  const minBreakMs = activeTimeRatio < 0.45 ? sideSpanMs * 0.05 : sideSpanMs * 0.12;
  const breakSet = new Set<number>(
    gapIndices
      .filter((g) => g.duration >= minBreakMs)
      .slice(0, maxBreaks)
      .map((g) => g.index),
  );

  // Visual width of each break notch: compact (~3% of full axis, bounded inside sideWidth).
  const breakCount = breakSet.size;
  const singleBreakWidth = breakCount > 0
    ? Math.min(0.032, (sideWidth * 0.14) / breakCount)
    : 0;
  const totalBreakWidth = breakCount * singleBreakWidth;
  const usableWidth = Math.max(0.0001, sideWidth - totalBreakWidth);

  const nonBreakGaps = pieces
    .map((p, idx) => ({ p, idx }))
    .filter(({ p, idx }) => p.kind === 'gap' && !breakSet.has(idx));
  const activePieces = pieces
    .map((p, idx) => ({ p, idx }))
    .filter(({ p }) => p.kind === 'active');

  const totalResidualGapMs = nonBreakGaps.reduce((s, { p }) => s + (p.endMs - p.startMs), 0);
  const totalNonBreakMs = Math.max(1, totalActiveMs + totalResidualGapMs);

  // Compute target visual share for active bands vs residual (unbroken) idle gaps.
  // Active bands must get at least `targetMinActiveShare` of `usableWidth`, AND no residual gap
  // may exceed `maxSingleGapWidth` so MGR <= 60% and AAU >= 35% hold under all distributions.
  const rawActiveShare = totalActiveMs / totalNonBreakMs;
  const desiredActiveWidth = nonBreakGaps.length === 0
    ? usableWidth
    : Math.max(usableWidth * targetMinActiveShare, usableWidth * rawActiveShare);
  const initialGapBudget = Math.max(0, usableWidth - desiredActiveWidth);

  // Assign residual gap widths proportionally, clamping every single gap to `maxSingleGapWidth`.
  const pieceWidths = new Array<number>(pieces.length).fill(0);
  let assignedGapWidth = 0;
  for (const { p, idx } of nonBreakGaps) {
    const share = totalResidualGapMs > 0 ? (p.endMs - p.startMs) / totalResidualGapMs : 0;
    const w = Math.min(maxSingleGapWidth, initialGapBudget * share);
    pieceWidths[idx] = w;
    assignedGapWidth += w;
  }

  for (const idx of breakSet) {
    pieceWidths[idx] = singleBreakWidth;
  }

  // Distribute all remaining width across active bands proportionally to duration with a readable floor.
  const activeBudget = Math.max(0, sideWidth - totalBreakWidth - assignedGapWidth);
  const minBandWidth = activePieces.length > 0
    ? Math.min(0.035, (activeBudget * 0.5) / activePieces.length)
    : 0;
  const flexBudget = Math.max(0, activeBudget - minBandWidth * activePieces.length);
  for (const { p, idx } of activePieces) {
    const share = totalActiveMs > 0
      ? (p.endMs - p.startMs) / totalActiveMs
      : 1 / activePieces.length;
    pieceWidths[idx] = minBandWidth + flexBudget * share;
  }

  // Convert widths into monotonic [xStart, xEnd] segments and collect break metadata.
  const segments: AxisSegment[] = [];
  const breaks: AxisBreak[] = [];
  let xCursor = sideXStart;
  for (let idx = 0; idx < pieces.length; idx += 1) {
    const piece = pieces[idx]!;
    const isLast = idx === pieces.length - 1;
    const xEnd = isLast ? sideXEnd : Math.min(sideXEnd, xCursor + pieceWidths[idx]!);
    const kind: AxisSegment['kind'] = piece.kind === 'active'
      ? 'active'
      : breakSet.has(idx)
        ? 'break'
        : 'idle';
    segments.push({
      side,
      kind,
      startMs: piece.startMs,
      endMs: piece.endMs,
      xStart: xCursor,
      xEnd,
    });
    if (kind === 'break') {
      breaks.push({
        id: `${side}-break-${breaks.length}`,
        side,
        startMs: piece.startMs,
        endMs: piece.endMs,
        durationMs: piece.endMs - piece.startMs,
        xStart: xCursor,
        xEnd,
        xCenter: (xCursor + xEnd) / 2,
      });
    }
    xCursor = xEnd;
  }

  return { segments, breaks };
}

function projectOnSegments(segments: readonly AxisSegment[], atMs: number, windowStartMs: number, windowEndMs: number): number {
  if (segments.length === 0) return 0;
  if (atMs <= windowStartMs) return 0;
  if (atMs >= windowEndMs) return 1;
  for (const seg of segments) {
    if (atMs >= seg.startMs && atMs <= seg.endMs) {
      const span = seg.endMs - seg.startMs;
      if (span <= 0) return seg.xStart;
      const t = (atMs - seg.startMs) / span;
      return seg.xStart + t * (seg.xEnd - seg.xStart);
    }
  }
  const last = segments[segments.length - 1]!;
  return atMs < segments[0]!.startMs ? 0 : last.xEnd;
}

function buildTicks(
  segments: readonly AxisSegment[],
  nowMs: number,
  nowX: number,
  windowStartMs: number,
  windowEndMs: number,
  project: (ms: number) => number,
): AxisTick[] {
  const ticks: AxisTick[] = [
    { atMs: nowMs, x: nowX, side: 'now', isNow: true },
  ];
  const minSpacing = 0.11;

  const tryAdd = (atMs: number, side: 'past' | 'future') => {
    const x = project(atMs);
    if (ticks.some((existing) => Math.abs(existing.x - x) < minSpacing)) return;
    ticks.push({ atMs, x, side, isNow: false });
  };

  // Edge ticks first so both ends of the range are clearly anchored.
  tryAdd(windowStartMs, 'past');
  tryAdd(windowEndMs, 'future');

  // Place ticks at boundaries and midpoints of active bands so zoomed-in clusters show local time.
  for (const seg of segments) {
    if (seg.kind === 'break') continue;
    if (seg.xEnd - seg.xStart < 0.08) continue;
    tryAdd(seg.startMs, seg.side);
    tryAdd(Math.round((seg.startMs + seg.endMs) / 2), seg.side);
    tryAdd(seg.endMs, seg.side);
  }

  return ticks.sort((a, b) => a.x - b.x);
}

export function buildAdaptiveAxis(input: {
  nowMs: number;
  range: TimelineRangeId;
  scale: TimelineScaleMode;
  pastSpans: readonly PastSpanInput[];
  futurePoints: readonly FuturePointInput[];
  windowStartMs?: number;
  windowEndMs?: number;
  maxBreaksPerSide?: number;
}): AdaptiveAxisResult {
  const { range, scale } = input;
  const maxBreaksPerSide = Math.min(MAX_BREAKS_PER_SIDE, Math.max(0, input.maxBreaksPerSide ?? MAX_BREAKS_PER_SIDE));
  const halfSpanMs = halfSpanForRange(range);
  const windowStartMs = input.windowStartMs ?? input.nowMs - halfSpanMs;
  const windowEndMs = input.windowEndMs ?? input.nowMs + halfSpanMs;
  const nowMs = Math.max(windowStartMs, Math.min(input.nowMs, windowEndMs));
  const fullSpanMs = windowEndMs - windowStartMs;

  // Strictly clamp past spans to `[windowStartMs, nowMs]` so actual runs never cross NOW.
  const pastIntervals: Interval[] = [];
  for (const span of input.pastSpans) {
    const start = Math.max(windowStartMs, span.startMs);
    const end = Math.min(nowMs, span.endMs);
    if (end >= start && start <= nowMs && end >= windowStartMs) {
      pastIntervals.push({ start, end: Math.max(end, start + 1_000) });
    }
  }

  // Future points strictly live in `[nowMs, windowEndMs]`.
  const futureIntervals: Interval[] = [];
  const pointFootprintMs = Math.max(60_000, Math.round(halfSpanMs * 0.01));
  for (const pt of input.futurePoints) {
    if (pt.atMs < nowMs || pt.atMs > windowEndMs) continue;
    futureIntervals.push({
      start: Math.max(nowMs, pt.atMs - pointFootprintMs),
      end: Math.min(windowEndMs, pt.atMs + pointFootprintMs),
    });
  }

  const hasPast = pastIntervals.length > 0;
  const hasFuture = futureIntervals.length > 0;

  if (scale === 'linear') {
    const nowX = (nowMs - windowStartMs) / fullSpanMs;
    const segments: AxisSegment[] = [
      { side: 'past', kind: hasPast ? 'active' : 'idle', startMs: windowStartMs, endMs: nowMs, xStart: 0, xEnd: nowX },
      { side: 'future', kind: hasFuture ? 'active' : 'idle', startMs: nowMs, endMs: windowEndMs, xStart: nowX, xEnd: 1 },
    ];
    const project = (atMs: number): number => {
      if (atMs <= windowStartMs) return 0;
      if (atMs >= windowEndMs) return 1;
      return (atMs - windowStartMs) / fullSpanMs;
    };
    const projectPastSpan = (startMs: number, endMs: number) => {
      const clampedStart = Math.max(windowStartMs, startMs);
      const clampedEnd = Math.min(nowMs, endMs);
      if (clampedEnd < windowStartMs || clampedStart > nowMs || clampedEnd < clampedStart) return null;
      return {
        xStart: project(clampedStart),
        xEnd: Math.min(nowX, project(clampedEnd)),
        clampedEndMs: clampedEnd,
      };
    };

    const mergedPast = mergeIntervals(pastIntervals);
    const mergedFuture = mergeIntervals(futureIntervals);
    const activeMs = [...mergedPast, ...mergedFuture].reduce((s, iv) => s + (iv.end - iv.start), 0);
    const ticks = buildTicks(segments, nowMs, nowX, windowStartMs, windowEndMs, project);
    return {
      range,
      scale,
      nowMs,
      windowStartMs,
      windowEndMs,
      halfSpanMs,
      nowX,
      segments,
      breaks: [],
      ticks,
      metrics: {
        aau: fullSpanMs > 0 ? Math.min(1, activeMs / fullSpanMs) : 0,
        mgr: hasPast || hasFuture ? Math.max(0, 1 - activeMs / fullSpanMs) : 1,
        maxLinearError: 0,
        pastBreakCount: 0,
        futureBreakCount: 0,
      },
      project,
      projectPastSpan,
    };
  }

  // Adaptive scale: dynamically split width around NOW so an empty half never inflates MGR > 60%
  // and active bands reliably occupy >= 35% of the axis.
  const nowX = nowMs === windowStartMs ? 0 : nowMs === windowEndMs ? 1 : hasPast && hasFuture
    ? 0.56
    : hasPast && !hasFuture
      ? 0.76
      : !hasPast && hasFuture
        ? 0.24
        : 0.5;

  const pastSide = buildSideSegments(
    'past',
    windowStartMs,
    nowMs,
    0,
    nowX,
    pastIntervals,
    maxBreaksPerSide,
    0.72,
    0.42,
  );
  const futureSide = buildSideSegments(
    'future',
    nowMs,
    windowEndMs,
    nowX,
    1,
    futureIntervals,
    maxBreaksPerSide,
    0.72,
    0.42,
  );

  const segments = [...pastSide.segments, ...futureSide.segments];
  const breaks = [...pastSide.breaks, ...futureSide.breaks];

  const project = (atMs: number): number => projectOnSegments(segments, atMs, windowStartMs, windowEndMs);
  const projectPastSpan = (startMs: number, endMs: number) => {
    const clampedStart = Math.max(windowStartMs, startMs);
    const clampedEnd = Math.min(nowMs, endMs);
    if (clampedEnd < windowStartMs || clampedStart > nowMs || clampedEnd < clampedStart) return null;
    const xStart = project(clampedStart);
    const xEnd = Math.min(nowX, project(clampedEnd));
    return { xStart, xEnd: Math.max(xStart, xEnd), clampedEndMs: clampedEnd };
  };

  const activeWidth = segments
    .filter((seg) => seg.kind === 'active')
    .reduce((sum, seg) => sum + (seg.xEnd - seg.xStart), 0);
  const maxGapWidth = segments
    .filter((seg) => seg.kind !== 'active')
    .reduce((max, seg) => Math.max(max, seg.xEnd - seg.xStart), 0);

  const ticks = buildTicks(segments, nowMs, nowX, windowStartMs, windowEndMs, project);

  return {
    range,
    scale,
    nowMs,
    windowStartMs,
    windowEndMs,
    halfSpanMs,
    nowX,
    segments,
    breaks,
    ticks,
    metrics: {
      aau: hasPast || hasFuture ? activeWidth : 0,
      mgr: hasPast || hasFuture ? maxGapWidth : 0.5,
      maxLinearError: 0,
      pastBreakCount: pastSide.breaks.length,
      futureBreakCount: futureSide.breaks.length,
    },
    project,
    projectPastSpan,
  };
}

// Lightweight 5-field cron cadence estimator (for future preview pins on 2h/6h/24h/7d).
// Never throws and enforces strict step cap so malformed or every-minute expressions stay fast.
function parseCronField(field: string, min: number, max: number): Set<number> | null {
  const out = new Set<number>();
  for (const part of field.split(',')) {
    const [base, stepRaw] = part.trim().split('/');
    const step = stepRaw ? Number(stepRaw) : 1;
    if (!Number.isInteger(step) || step <= 0) return null;
    if (base === '*') {
      for (let v = min; v <= max; v += step) out.add(v);
    } else if (base && base.includes('-')) {
      const [loRaw, hiRaw] = base.split('-');
      const lo = Number(loRaw);
      const hi = Number(hiRaw);
      if (!Number.isInteger(lo) || !Number.isInteger(hi) || lo > hi) return null;
      for (let v = Math.max(min, lo); v <= Math.min(max, hi); v += step) out.add(v);
    } else {
      const val = Number(base);
      if (!Number.isInteger(val) || val < min || val > max) return null;
      out.add(val);
    }
  }
  return out.size > 0 ? out : null;
}

function estimateCronIntervalMs(expr: string): number | null {
  const parts = expr.trim().split(/\s+/);
  if (parts.length !== 5) return null;
  const mins = parseCronField(parts[0]!, 0, 59);
  const hours = parseCronField(parts[1]!, 0, 23);
  const doms = parseCronField(parts[2]!, 1, 31);
  const dows = parseCronField(parts[4]!, 0, 7);
  if (!mins || !hours || !doms || !dows) return null;

  if (mins.size >= 60 && hours.size >= 24) return 60_000;
  if (hours.size >= 24 && mins.size > 1) return Math.max(60_000, Math.round((60 / mins.size) * 60_000));
  if (hours.size >= 24) return 3_600_000;
  if (hours.size > 1) return Math.max(3_600_000, Math.round((24 / hours.size) * 3_600_000));
  if (doms.size < 31 || dows.size < 7) return 24 * 3_600_000;
  return 24 * 3_600_000;
}

export interface FutureExpansionResult {
  points: FuturePointInput[];
  disabledTriggerCount: number;
  truncated: boolean;
  truncatedCount: number;
}

/**
 * Expands enabled schedule triggers and `waiting_timer` task wakes into bounded future points
 * inside `[nowMs, windowEndMs]`. Disabled / ended triggers never enter the track and are counted
 * separately in `disabledTriggerCount`. High-frequency rules (e.g. every-1m on 7d) are safely
 * capped without freezing or overflowing.
 */
export function expandFutureOccurrences(input: {
  triggers: readonly Trigger[];
  scheduledTasks: readonly ScheduledTaskWake[];
  nowMs: number;
  windowEndMs: number;
  agentId?: string;
  maxPerTrigger?: number;
  maxTotal?: number;
}): FutureExpansionResult {
  const {
    triggers,
    scheduledTasks,
    nowMs,
    windowEndMs,
    agentId,
    maxPerTrigger = MAX_FUTURE_PER_TRIGGER,
    maxTotal = MAX_FUTURE_TOTAL,
  } = input;

  let disabledTriggerCount = 0;
  let truncated = false;
  let truncatedCount = 0;
  const points: FuturePointInput[] = [];

  for (const trig of triggers) {
    if (trig.ended !== null) continue;
    if (!trig.enabled) {
      disabledTriggerCount += 1;
      continue;
    }
    if (trig.source !== 'schedule' || !trig.next_at || trig.next_error) continue;
    const firstMs = Date.parse(trig.next_at);
    if (!Number.isFinite(firstMs) || firstMs > windowEndMs) continue;
    const expiresMs = trig.expires_at ? Date.parse(trig.expires_at) : Infinity;
    const limitEndMs = Number.isFinite(expiresMs) ? Math.min(windowEndMs, expiresMs) : windowEndMs;
    if (firstMs > limitEndMs) continue;

    const schedule = trig.schedule;
    let stepMs: number | null = null;
    if (schedule?.kind === 'every' && schedule.every_ms >= 60_000) {
      stepMs = schedule.every_ms;
    } else if (schedule?.kind === 'cron') {
      stepMs = estimateCronIntervalMs(schedule.expr);
    }

    if (stepMs === null || schedule?.kind === 'once') {
      if (firstMs >= nowMs) {
        if (points.length < maxTotal) {
          points.push({
            id: `trig:${trig.id}:${firstMs}`,
            atMs: firstMs,
            kind: 'trigger',
            label: trig.name,
            triggerId: trig.id,
            agentId,
            scheduleKind: schedule?.kind ?? 'once',
          });
        } else {
          truncated = true;
          truncatedCount += 1;
        }
      }
      continue;
    }

    // High-frequency projection with strict cap (`maxPerTrigger` & `maxTotal`).
    const totalPossible = Math.floor((limitEndMs - Math.max(nowMs, firstMs)) / stepMs) + 1;
    let addedForTrigger = 0;
    let t = firstMs;
    if (t < nowMs) {
      const stepsToNow = Math.ceil((nowMs - t) / stepMs);
      t += stepsToNow * stepMs;
    }
    while (t <= limitEndMs && addedForTrigger < maxPerTrigger) {
      if (points.length >= maxTotal) {
        truncated = true;
        truncatedCount += Math.max(1, totalPossible - addedForTrigger);
        break;
      }
      points.push({
        id: `trig:${trig.id}:${t}`,
        atMs: t,
        kind: 'trigger',
        label: trig.name,
        triggerId: trig.id,
        agentId,
        scheduleKind: schedule?.kind ?? 'every',
      });
      addedForTrigger += 1;
      t += stepMs;
    }
    if (totalPossible > addedForTrigger && t <= limitEndMs) {
      truncated = true;
      truncatedCount += Math.max(1, totalPossible - addedForTrigger);
    }
  }

  for (const wake of scheduledTasks) {
    if (wake.paused || !wake.wake_at) continue;
    const atMs = Date.parse(wake.wake_at);
    if (!Number.isFinite(atMs) || atMs < nowMs || atMs > windowEndMs) continue;
    if (points.length >= maxTotal) {
      truncated = true;
      truncatedCount += 1;
      continue;
    }
    points.push({
      id: `wake:${wake.id}:${atMs}`,
      atMs,
      kind: 'task_wake',
      label: wake.title,
      taskId: wake.id,
      agentId,
    });
  }

  points.sort((a, b) => a.atMs - b.atMs);
  return { points, disabledTriggerCount, truncated, truncatedCount };
}

export interface FutureCluster {
  id: string;
  x: number;
  atMs: number;
  items: FuturePointInput[];
  /** 'single_trigger' -> hollow diamond, 'single_wake' -> hollow circle, 'capsule' -> same-moment aggregate pill. */
  shape: 'single_trigger' | 'single_wake' | 'capsule';
}

/**
 * Clusters future points that project within `minDeltaX` (normalized [0..1]) into
 * same-moment aggregate capsules so markers never overlap or clip outside [0, 1].
 */
export function clusterFuturePoints(
  points: readonly FuturePointInput[],
  project: (atMs: number) => number,
  minDeltaX = 0.024,
): FutureCluster[] {
  if (points.length === 0) return [];
  const projected = points
    .map((pt) => ({ pt, x: Math.max(0.01, Math.min(0.99, project(pt.atMs))) }))
    .sort((a, b) => a.x - b.x || a.pt.atMs - b.pt.atMs);

  const clusters: FutureCluster[] = [];
  for (const entry of projected) {
    const prev = clusters[clusters.length - 1];
    if (prev && Math.abs(entry.x - prev.x) <= minDeltaX) {
      prev.items.push(entry.pt);
      prev.shape = 'capsule';
    } else {
      clusters.push({
        id: `cluster:${entry.pt.id}`,
        x: entry.x,
        atMs: entry.pt.atMs,
        items: [entry.pt],
        shape: entry.pt.kind === 'task_wake' ? 'single_wake' : 'single_trigger',
      });
    }
  }
  return clusters;
}

export function formatDurationShort(ms: number): string {
  const sec = Math.max(0, Math.round(ms / 1000));
  if (sec < 60) return `${sec}s`;
  const min = Math.floor(sec / 60);
  if (min < 60) return `${min}m`;
  const hrs = Math.floor(min / 60);
  const remMin = min % 60;
  if (hrs < 24) return remMin > 0 ? `${hrs}h ${remMin}m` : `${hrs}h`;
  const days = Math.floor(hrs / 24);
  const remHrs = hrs % 24;
  return remHrs > 0 ? `${days}d ${remHrs}h` : `${days}d`;
}
