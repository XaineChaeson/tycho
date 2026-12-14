// Console-side sequenced Lead process state, snapshot reconciliation, and shared site status
// helpers (reused by RouterActivity, RouterTrajectory, CompanionRail, and Worker streams).
import type { SseRouterStepPayload } from '@shared/contracts/sse.ts';
import {
  LEAD_PROCESS_LIMITS,
  type LeadProcessEvent,
  type LeadProcessSnapshot,
} from '@shared/lead-process.ts';
import { ROUTER_CALL_RESULT_TEXT, type RouterCallTrace } from '@shared/trajectory.ts';
import { projectSite, type Site, type TimelineRow, type ToolRow } from './timeline.ts';
import type { NormalizedEvent } from './types.ts';

export interface LeadStepStreamState {
  events: readonly NormalizedEvent[];
  sequenced: readonly LeadProcessEvent[];
  count: number;
  attemptSeq?: number;
  firstSeq: number;
  nextSeq: number;
  dropped: number;
  hasGap: boolean;
}

const UNSEQUENCED_CAP = 64;

export function flattenSiteTools(rows: readonly TimelineRow[]): ToolRow[] {
  return rows.flatMap((row) => (row.kind === 'tool' ? [row] : row.kind === 'group' ? row.tools : []));
}

export function activeSiteStatus(site: Site): {
  runningTools: ToolRow[];
  currentTool: ToolRow | undefined;
  activeProgress: Extract<TimelineRow, { kind: 'progress' }> | undefined;
  retrying: Site['retrying'];
} {
  const tools = flattenSiteTools(site.rows);
  const runningTools = tools.filter((row) => row.status === 'running');
  const currentTool = runningTools.at(-1);
  let activeProgress: Extract<TimelineRow, { kind: 'progress' }> | undefined;
  for (let i = site.rows.length - 1; i >= 0; i -= 1) {
    const row = site.rows[i]!;
    if (row.kind === 'progress') {
      activeProgress = row;
      break;
    }
  }
  return { runningTools, currentTool, activeProgress, retrying: site.retrying };
}

function checkContiguousGap(items: readonly LeadProcessEvent[], firstSeq: number): boolean {
  if (items.length === 0) return false;
  if (items[0]!.seq > firstSeq) return true;
  for (let i = 1; i < items.length; i += 1) {
    if (items[i]!.seq !== items[i - 1]!.seq + 1) return true;
  }
  return false;
}

export function appendSequencedLeadStep(
  prev: LeadStepStreamState | undefined,
  snapshotCount: number,
  payload: SseRouterStepPayload,
): LeadStepStreamState {
  const {
    event,
    turn_count: turnCount,
    seq,
    attempt_seq: attemptSeq,
    coalesced,
    source,
    has_output: hasOutput,
    output_bytes: outputBytes,
  } = payload;

  // Attempt boundary isolation: ignore frames from an older attempt, and reset cleanly on a newer attempt.
  if (attemptSeq !== undefined && prev?.attemptSeq !== undefined) {
    if (attemptSeq < prev.attemptSeq) return prev;
    if (attemptSeq > prev.attemptSeq) {
      prev = undefined;
      snapshotCount = 0;
    }
  }
  const activeAttemptSeq = attemptSeq ?? prev?.attemptSeq;
  const prevEvents = prev?.events ?? [];
  const unseenStart = event.kind === 'tool.start' && !prevEvents.some((e) => 'id' in e && e.id === event.id);
  const known = Math.max(snapshotCount, prev?.count ?? 0);
  const baseCount = Math.max(known, turnCount ?? known + Number(unseenStart));
  // Legacy Host fallback: unsequenced frames stay capped at 64.
  if (seq === undefined) {
    const events = [...prevEvents, event].slice(-UNSEQUENCED_CAP);
    return {
      events,
      sequenced: prev?.sequenced ?? [],
      count: baseCount,
      ...(activeAttemptSeq === undefined ? {} : { attemptSeq: activeAttemptSeq }),
      firstSeq: prev?.firstSeq ?? 0,
      nextSeq: prev?.nextSeq ?? 0,
      dropped: prev?.dropped ?? 0,
      hasGap: prev?.hasGap ?? false,
    };
  }
  const bySeq = new Map<number, LeadProcessEvent>();
  for (const item of prev?.sequenced ?? []) bySeq.set(item.seq, item);
  if (coalesced || !bySeq.has(seq)) {
    bySeq.set(seq, {
      seq,
      event,
      ...(activeAttemptSeq === undefined ? {} : { attempt_seq: activeAttemptSeq }),
      ...(source ? { source } : {}),
      ...(hasOutput ? { has_output: true as const } : {}),
      ...(outputBytes !== undefined ? { output_bytes: outputBytes } : {}),
    });
  }
  let sequenced = [...bySeq.values()].sort((a, b) => a.seq - b.seq);
  let dropped = prev?.dropped ?? 0;
  let firstSeq = prev ? prev.firstSeq : 0;
  if (sequenced.length > LEAD_PROCESS_LIMITS.maxEventsPerTurn) {
    const excess = sequenced.length - LEAD_PROCESS_LIMITS.maxEventsPerTurn;
    sequenced = sequenced.slice(excess);
    dropped += excess;
    firstSeq = Math.max(firstSeq, sequenced[0]!.seq);
  }
  const nextSeq = sequenced.length > 0 ? sequenced[sequenced.length - 1]!.seq + 1 : firstSeq;
  return {
    events: sequenced.map((item) => item.event),
    sequenced,
    count: Math.max(baseCount, sequenced.filter((item) => item.event.kind === 'tool.start').length),
    ...(activeAttemptSeq === undefined ? {} : { attemptSeq: activeAttemptSeq }),
    firstSeq,
    nextSeq,
    dropped,
    hasGap: checkContiguousGap(sequenced, firstSeq),
  };
}

export function mergeLeadProcessSnapshot(
  live: LeadStepStreamState | undefined,
  snapshot: LeadProcessSnapshot | undefined,
): { events: LeadProcessEvent[]; dropped: number; attemptSeq?: number } {
  const snapAttempt = snapshot?.attempt_seq;
  const liveAttempt = live?.attemptSeq;
  // Never mix events across attempt boundaries: the higher attempt wins exclusively.
  if (snapAttempt !== undefined && liveAttempt !== undefined) {
    if (snapAttempt > liveAttempt) {
      return { events: [...(snapshot?.events ?? [])], dropped: snapshot?.dropped ?? 0, attemptSeq: snapAttempt };
    }
    if (liveAttempt > snapAttempt) {
      return { events: [...(live?.sequenced ?? [])], dropped: live?.dropped ?? 0, attemptSeq: liveAttempt };
    }
  }
  const bySeq = new Map<number, LeadProcessEvent>();
  for (const item of snapshot?.events ?? []) bySeq.set(item.seq, item);
  for (const item of live?.sequenced ?? []) {
    const existing = bySeq.get(item.seq);
    // Keep newer coalesced text from live SSE if it extends the snapshot's same-seq text event.
    if (!existing) {
      bySeq.set(item.seq, item);
    } else if (existing.event.kind === 'text' && item.event.kind === 'text' && item.event.text.length > existing.event.text.length) {
      bySeq.set(item.seq, item);
    }
  }
  const events = [...bySeq.values()].sort((a, b) => a.seq - b.seq);
  const dropped = Math.max(snapshot?.dropped ?? 0, live?.dropped ?? 0);
  const attemptSeq = snapAttempt ?? liveAttempt;
  return { events, dropped, ...(attemptSeq === undefined ? {} : { attemptSeq }) };
}

function unwrapMcpResultText(raw: string | null): string | null {
  if (raw === null) return null;
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    const content = parsed?.content;
    if (Object.keys(parsed).length === 1 && Array.isArray(content) && content.length === 1) {
      const only = content[0] as Record<string, unknown>;
      if (only?.type === 'text' && typeof only.text === 'string' && Object.keys(only).length === 2) return only.text;
    }
  } catch {
    // Plain text or arbitrary JSON: keep verbatim.
  }
  return raw;
}

// Projects unified Lead public process events through Worker's `projectSite`, enriching
// Tycho MCP calls strictly by exact `router_call.id` (never by name+time), annotating native
// `hasOutput` flags for on-demand expansion, and suppressing an exact duplicate of final reply F.
export function projectLeadProcessSite(
  items: readonly LeadProcessEvent[],
  opts: {
    ended: boolean;
    dropped?: number;
    finalReplyText?: string;
    tychoCalls?: readonly RouterCallTrace[];
    fallbackEvents?: readonly NormalizedEvent[];
    finished?: ReadonlyMap<string, boolean>;
  },
): Site {
  const callById = new Map((opts.tychoCalls ?? []).map((call) => [call.id, call]));
  const nativeHasOutput = new Set<string>();
  const endedTycho = new Set<string>();
  const tychoStarts = new Set<string>();
  const normalized: NormalizedEvent[] = [];
  if ((opts.dropped ?? 0) > 0) {
    normalized.push({ kind: 'truncated', dropped: opts.dropped! });
  }
  if (items.length > 0) {
    for (const item of items) {
      let ev = item.event;
      if (item.source === 'native' && item.has_output && ev.kind === 'tool.end') {
        nativeHasOutput.add(ev.id);
      }
      if (item.source === 'tycho') {
        if (ev.kind === 'tool.start') tychoStarts.add(ev.id);
        if (ev.kind === 'tool.end') {
          endedTycho.add(ev.id);
          const saved = callById.get(ev.id);
          const text = saved ? unwrapMcpResultText(saved.result) : null;
          if (saved?.result_state) {
            ev = {
              ...ev,
              isError: saved.result_state !== 'returned',
              ...(text !== null ? { output: { text } } : {}),
              ...(saved.result_state === 'returned' ? {} : { reason: ROUTER_CALL_RESULT_TEXT[saved.result_state] }),
            };
          } else if (text !== null) {
            ev = { ...ev, output: { text } };
          }
        }
      }
      normalized.push(ev);
    }
    // Reconcile Tycho calls whose live tool.end was missed while collapsed or dropped.
    for (const id of tychoStarts) {
      if (endedTycho.has(id)) continue;
      const saved = callById.get(id);
      if (saved?.result_state) {
        const text = unwrapMcpResultText(saved.result);
        normalized.push({
          kind: 'tool.end',
          id,
          isError: saved.result_state !== 'returned',
          ...(text !== null ? { output: { text } } : {}),
          ...(saved.result_state === 'returned' ? {} : { reason: ROUTER_CALL_RESULT_TEXT[saved.result_state] }),
        });
      } else if (opts.finished?.has(id)) {
        normalized.push({ kind: 'tool.end', id, isError: opts.finished.get(id)! });
      }
    }
  } else if (opts.fallbackEvents && opts.fallbackEvents.length > 0) {
    normalized.push(...opts.fallbackEvents);
  }

  const site = projectSite(normalized, opts.ended);
  for (const row of flattenSiteTools(site.rows)) {
    if (nativeHasOutput.has(row.id)) row.hasOutput = true;
    const saved = callById.get(row.id);
    if (saved) {
      if (saved.result_state === 'returned' && saved.result === null) row.outputMissing = true;
      if (saved.finished_at) {
        const duration = Date.parse(saved.finished_at) - Date.parse(saved.started_at);
        if (Number.isFinite(duration) && duration >= 0) row.durationMs = duration;
      }
    }
  }

  // Never duplicate final reply F inside the settled trajectory when the last text chunk equals F.
  // When F is distinct from C (e.g. `A -> Read -> B -> C -> F`), C stays intact.
  const finalTrimmed = opts.ended && opts.finalReplyText ? opts.finalReplyText.trim() : '';
  if (finalTrimmed !== '' && site.rows.length > 0) {
    const last = site.rows[site.rows.length - 1]!;
    if (last.kind === 'text' && last.text.trim() === finalTrimmed) {
      return { ...site, rows: site.rows.slice(0, -1) };
    }
  }
  return site;
}
