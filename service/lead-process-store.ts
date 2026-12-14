// Ephemeral, strictly bounded per-turn public process store for Local & Remote Leads on Host.
// No SQLite tables and no disk persistence are enabled in production (`persistence` defaults to undefined).
// Native Harness events (`claudeAdapter.parse`) and Host-admitted Tycho MCP `router_call` steps
// share one monotonic per-turn `seq`, deduplicated and ordered via bounded contiguous sequence tracking,
// while native tool outputs stay behind authorized on-demand reads and never travel over SSE.
import { claudeAdapter } from '../adapters/claude.ts';
import type { NormalizedEvent, ToolOutput } from '../shared/adapter-types.ts';
import type { SseRouterStepPayload } from '../shared/contracts/sse.ts';
import {
  addBoundedSet,
  clipUtf8Text,
  createBoundedEventRing,
  createBoundedResultCache,
  createContiguousSeqTracker,
  createLeadPublicTracker,
  LEAD_PROCESS_LIMITS,
  redactPublicText,
  sanitizePublicProcessEvent,
  sanitizeToolOutput,
  setBoundedMap,
  type BoundedEventRing,
  type BoundedResultCache,
  type ContiguousSeqTracker,
  type LeadProcessEvent,
  type LeadProcessLimits,
  type LeadProcessResultRead,
  type LeadProcessSnapshot,
  type LeadProcessSource,
  type LeadProcessSummary,
  type LeadPublicTracker,
  type SanitizedLeadEvent,
  type TurnEventChannel,
} from '../shared/lead-process.ts';
import type { NodeLeadTurnOutputResult, NodeLeadTurnProcessEvent } from '../shared/node-protocol.ts';
import { routerStepEvent, type RouterStepRow } from '../shared/trajectory.ts';

export interface LeadTurnScope {
  messageId: string;
  projectId: string;
  leadId: string | null;
  segmentId?: string | null;
}

export interface LeadProcessPersistenceRecord {
  messageId: string;
  projectId: string;
  leadId: string | null;
  segmentId: string | null;
  attemptSeq?: number;
  firstSeq: number;
  nextSeq: number;
  dropped: number;
  ended: boolean;
  finalReplyPresent: boolean;
  events: LeadProcessEvent[];
  results?: Record<string, { output?: ToolOutput; reasonText?: string }>;
}

// Optional persistence hook — ALWAYS `undefined` in product runtime (Storage Gate).
// Used solely by isolated temporary fixture prototypes without touching production.
export interface LeadProcessPersistenceHook {
  save(record: LeadProcessPersistenceRecord): void;
  load(messageId: string): LeadProcessPersistenceRecord | null;
  delete?(messageId: string): void;
  clearProject?(projectId: string): void;
}

export type RemoteOutputReader = (
  machineId: string,
  turnId: string,
  callId: string,
) => Promise<NodeLeadTurnOutputResult | null>;

interface TurnEntry {
  messageId: string;
  projectId: string;
  leadId: string | null;
  segmentId: string | null;
  attemptSeq: number;
  ring: BoundedEventRing<LeadProcessEvent>;
  results: BoundedResultCache;
  nextSeq: number;
  toolCount: number;
  ended: boolean;
  endedAt: number | null;
  finalReplyPresent: boolean;
  terminalMarked: boolean;
  lastTailWasStreamDelta: boolean;
  seenSourceSeq: Map<string, number>;
  remoteTrackers: Map<string, ContiguousSeqTracker<NodeLeadTurnProcessEvent>>;
  seenKeys: Set<string>;
  remoteTurnId: string | null;
  remoteMachineId: string | null;
  parseLine?: (line: string) => NormalizedEvent[];
  tracker?: LeadPublicTracker;
  trackerKey?: string;
}

export interface LeadProcessStoreOptions {
  publish?: (event: 'router_step', data: SseRouterStepPayload) => void;
  limits?: Partial<LeadProcessLimits>;
  now?: () => number;
  remoteOutputReader?: RemoteOutputReader;
  persistence?: LeadProcessPersistenceHook;
  // Optional adapter line parser seam for WP2 multi-harness Lead turns (defaults to claudeAdapter.parse).
  parseLine?: (line: string) => NormalizedEvent[];
}

export interface LeadProcessStoreStats {
  turns: number;
  evictedTurns: number;
  totalEvents: number;
  totalEventBytes: number;
  totalResults: number;
  totalResultBytes: number;
  totalSeenKeys: number;
  totalSeenSources: number;
  totalPendingRemote: number;
  totalTrackedTools: number;
}

export type LeadTurnSettlementReason = 'stale_attempt' | 'duplicate_settlement';

export type LeadTurnPublishResult<T> =
  | { readonly published: true; readonly attempt_seq: number; readonly cache_missing: boolean; readonly value: T }
  | { readonly published: false; readonly reason: LeadTurnSettlementReason; readonly active_attempt_seq: number };

export interface LeadProcessStore {
  beginTurn(
    scope: LeadTurnScope,
    opts?: {
      sourceKey?: string;
      hide?: (s: string) => string;
      remoteTurnId?: string | null;
      machineId?: string | null;
      attemptSeq?: number;
      resetAttempt?: boolean;
      parseLine?: (line: string) => NormalizedEvent[];
    },
  ): void;
  ingestLocalLine(
    scope: LeadTurnScope,
    sourceKey: string,
    line: string,
    hide?: (s: string) => string,
    opts?: { attemptSeq?: number; parseLine?: (line: string) => NormalizedEvent[] },
  ): void;
  recordNativeEvent(
    scope: LeadTurnScope,
    item: SanitizedLeadEvent,
    opts?: { sourceKey?: string; sourceSeq?: number; dedupeKey?: string; attemptSeq?: number; streamDelta?: boolean },
  ): LeadProcessEvent | null;
  recordRemoteBatch(
    scope: LeadTurnScope,
    remoteTurnId: string,
    machineId: string,
    batch: readonly NodeLeadTurnProcessEvent[],
    opts?: { firstSeq?: number; dropped?: number; flush?: boolean; attemptSeq?: number },
  ): LeadProcessEvent[];
  recordTychoStep(row: RouterStepRow, phase: 'start' | 'end', opts?: { turnCount?: number; attemptSeq?: number }): LeadProcessEvent | null;
  markEnded(
    messageId: string,
    opts: { finalReplyPresent: boolean; finalReplyText?: string; interrupted?: boolean; abnormalError?: string; attemptSeq?: number },
  ): boolean;
  // WP1 -> WP2 settlement handoff seam:
  // - Callers (session-host / remote-lead-turns) pass the turn's `attemptSeq` (`>= 1`).
  // - Guarantees `markEnded` finishes BEFORE `publishTerminal()` runs.
  // - Rejects late stale attempts (`attemptSeq < activeAttempt`) and duplicate settlements
  //   (`attemptSeq <= settledAttempt` or already `terminalMarked`) WITHOUT invoking `publishTerminal()`.
  // - When the in-memory process cache is missing/evicted for an unsettled valid attempt, still invokes
  //   `publishTerminal()` once (`cache_missing: true`) and records a bounded settlement fence so legitimate
  //   final replies are never swallowed while subsequent duplicates remain blocked.
  settleTurnAndPublish<T>(
    messageId: string,
    opts: { finalReplyPresent: boolean; finalReplyText?: string; interrupted?: boolean; abnormalError?: string; attemptSeq?: number },
    publishTerminal: () => T,
  ): LeadTurnPublishResult<T>;
  summary(messageId: string, scope?: { projectId: string; leadId: string | null }): LeadProcessSummary | undefined;
  snapshot(
    scope: { messageId: string; turnMessageId?: string; projectId: string; leadId: string | null },
    opts?: { afterSeq?: number; attemptSeq?: number; ended?: boolean; finalReplyPresent?: boolean },
  ): LeadProcessSnapshot;
  readResult(
    scope: { messageId: string; projectId: string; leadId: string | null },
    callId: string,
  ): Promise<LeadProcessResultRead>;
  clearProject(projectId: string): void;
  evictExpired(at?: number): void;
  stats(): LeadProcessStoreStats;
}

const EVICTED_HISTORY_CAP = 256;

function scopeMatches(entry: { projectId: string; leadId: string | null }, scope: { projectId: string; leadId: string | null }): boolean {
  return entry.projectId === scope.projectId && entry.leadId === scope.leadId;
}

export function createLeadProcessStore(options: LeadProcessStoreOptions = {}): LeadProcessStore {
  const limits: LeadProcessLimits = { ...LEAD_PROCESS_LIMITS, ...options.limits };
  const now = options.now ?? (() => Date.now());
  const publish = options.publish;
  const persistence = options.persistence;
  const turns = new Map<string, TurnEntry>();
  const evicted = new Set<string>();
  // Bounded numeric-only fence (zero titles/text) blocking late stale attempts and duplicate
  // terminal publications even after a turn's process entry is evicted or never cached.
  const attemptFence = new Map<string, { activeAttempt: number; settledAttempt: number }>();
  const maxPendingPerRemote = Math.min(limits.maxEventsPerTurn, limits.maxAuxEntries);
  const maxRemoteTrackersPerTurn = Math.min(limits.maxAuxEntries, 64);

  function noteAttemptFence(messageId: string, activeAttempt: number, settledAttempt: number): void {
    const prev = attemptFence.get(messageId);
    setBoundedMap(
      attemptFence,
      messageId,
      {
        activeAttempt: Math.max(prev?.activeAttempt ?? 0, activeAttempt),
        settledAttempt: Math.max(prev?.settledAttempt ?? 0, settledAttempt),
      },
      limits.maxAuxEntries,
    );
  }

  function isStaleEventAttempt(messageId: string, attemptSeq: number | undefined): boolean {
    const entry = turns.get(messageId);
    const fence = attemptFence.get(messageId);
    // A cleared or evicted process may still settle, but only beginTurn can reopen its stream.
    if (fence && !entry) return true;
    if (attemptSeq !== undefined) {
      if (!Number.isSafeInteger(attemptSeq) || attemptSeq < 1) return true;
      if (fence && (attemptSeq < fence.activeAttempt || attemptSeq <= fence.settledAttempt)) return true;
      if (entry && (attemptSeq !== entry.attemptSeq || entry.terminalMarked)) return true;
    } else if (entry?.terminalMarked) {
      return true;
    }
    return false;
  }

  function evictIfNeeded(at = now()): void {
    const cutoff = at - limits.endedTtlMs;
    for (const [id, entry] of turns) {
      if (entry.ended && entry.endedAt !== null && entry.endedAt <= cutoff) {
        turns.delete(id);
        addBoundedSet(evicted, id, EVICTED_HISTORY_CAP);
      }
    }
    if (turns.size <= limits.maxTurns) return;
    const endedEntries = [...turns.values()]
      .filter((e) => e.ended)
      .sort((a, b) => (a.endedAt ?? 0) - (b.endedAt ?? 0));
    while (turns.size > limits.maxTurns && endedEntries.length > 0) {
      const oldest = endedEntries.shift()!;
      turns.delete(oldest.messageId);
      addBoundedSet(evicted, oldest.messageId, EVICTED_HISTORY_CAP);
    }
  }

  function ensureTurn(scope: LeadTurnScope): TurnEntry {
    let entry = turns.get(scope.messageId);
    if (!entry) {
      evicted.delete(scope.messageId);
      entry = {
        messageId: scope.messageId,
        projectId: scope.projectId,
        leadId: scope.leadId,
        segmentId: scope.segmentId ?? null,
        attemptSeq: 1,
        ring: createBoundedEventRing<LeadProcessEvent>(limits),
        results: createBoundedResultCache(limits),
        nextSeq: 0,
        toolCount: 0,
        ended: false,
        endedAt: null,
        finalReplyPresent: false,
        terminalMarked: false,
        lastTailWasStreamDelta: false,
        seenSourceSeq: new Map(),
        remoteTrackers: new Map(),
        seenKeys: new Set(),
        remoteTurnId: null,
        remoteMachineId: null,
      };
      turns.set(scope.messageId, entry);
      evictIfNeeded();
    } else if (scope.segmentId !== undefined && entry.segmentId === null) {
      entry.segmentId = scope.segmentId;
    }
    return entry;
  }

  function resetEntryForAttempt(entry: TurnEntry, nextAttemptSeq: number): void {
    entry.attemptSeq = nextAttemptSeq;
    entry.ring = createBoundedEventRing<LeadProcessEvent>(limits);
    entry.results = createBoundedResultCache(limits);
    entry.nextSeq = 0;
    entry.toolCount = 0;
    entry.ended = false;
    entry.endedAt = null;
    entry.finalReplyPresent = false;
    entry.terminalMarked = false;
    entry.lastTailWasStreamDelta = false;
    entry.seenSourceSeq.clear();
    entry.remoteTrackers.clear();
    entry.seenKeys.clear();
    entry.remoteTurnId = null;
    entry.remoteMachineId = null;
    entry.tracker = undefined;
    entry.trackerKey = undefined;
  }

  function persistTurn(entry: TurnEntry): void {
    if (!persistence) return;
    const results: Record<string, { output?: ToolOutput; reasonText?: string }> = {};
    for (const [id, rec] of entry.results.entries()) {
      results[id] = { ...(rec.output ? { output: rec.output } : {}), ...(rec.reasonText ? { reasonText: rec.reasonText } : {}) };
    }
    persistence.save({
      messageId: entry.messageId,
      projectId: entry.projectId,
      leadId: entry.leadId,
      segmentId: entry.segmentId,
      attemptSeq: entry.attemptSeq,
      firstSeq: entry.ring.firstSeq(),
      nextSeq: entry.nextSeq,
      dropped: entry.ring.dropped(),
      ended: entry.ended,
      finalReplyPresent: entry.finalReplyPresent,
      events: [...entry.ring.items()],
      ...(Object.keys(results).length > 0 ? { results } : {}),
    });
  }

  function appendEvent(
    entry: TurnEntry,
    event: NormalizedEvent,
    meta: { source: LeadProcessSource; hasOutput?: boolean; outputBytes?: number; turnCountOverride?: number; streamDelta?: boolean },
  ): LeadProcessEvent {
    // Coalesce consecutive local `stream_event` text_delta chunks in place so long answers
    // occupy one ring slot and never evict prior tool events from the bounded process buffer.
    if (meta.streamDelta && event.kind === 'text' && entry.lastTailWasStreamDelta) {
      const tail = entry.ring.items().at(-1);
      if (tail && tail.event.kind === 'text' && tail.source === meta.source) {
        const combined = clipUtf8Text(tail.event.text + event.text, limits.maxTextBytes).text;
        const updated: LeadProcessEvent = { ...tail, event: { kind: 'text', text: combined } };
        entry.ring.replaceTail(updated);
        publish?.('router_step', {
          message_id: entry.messageId,
          project_id: entry.projectId,
          lead_id: entry.leadId,
          event: updated.event,
          seq: updated.seq,
          attempt_seq: entry.attemptSeq,
          coalesced: true,
          source: meta.source,
          ...(entry.toolCount > 0 ? { turn_count: entry.toolCount } : {}),
        });
        persistTurn(entry);
        return updated;
      }
    }

    const seq = entry.nextSeq;
    entry.nextSeq += 1;
    if (event.kind === 'tool.start') entry.toolCount += 1;
    const hasOutput = meta.hasOutput === true && event.kind === 'tool.end';
    const outputBytes = hasOutput && typeof meta.outputBytes === 'number' && Number.isSafeInteger(meta.outputBytes) && meta.outputBytes >= 0
      ? meta.outputBytes
      : undefined;
    const item: LeadProcessEvent = {
      seq,
      event,
      source: meta.source,
      attempt_seq: entry.attemptSeq,
      channel: 'process',
      ...(hasOutput ? { has_output: true as const } : {}),
      ...(outputBytes !== undefined ? { output_bytes: outputBytes } : {}),
    };
    entry.ring.push(item);
    entry.lastTailWasStreamDelta = Boolean(meta.streamDelta && event.kind === 'text');

    const turnCount = meta.turnCountOverride !== undefined
      ? Math.max(meta.turnCountOverride, entry.toolCount)
      : entry.toolCount;
    publish?.('router_step', {
      message_id: entry.messageId,
      project_id: entry.projectId,
      lead_id: entry.leadId,
      event: item.event,
      seq: item.seq,
      attempt_seq: entry.attemptSeq,
      source: meta.source,
      ...(turnCount > 0 ? { turn_count: turnCount } : {}),
      ...(item.has_output ? { has_output: true } : {}),
      ...(item.output_bytes !== undefined ? { output_bytes: item.output_bytes } : {}),
    });
    persistTurn(entry);
    return item;
  }

  function appendValidatedRemote(entry: TurnEntry, ready: readonly { seq: number; value: NodeLeadTurnProcessEvent }[]): LeadProcessEvent[] {
    const added: LeadProcessEvent[] = [];
    for (const { value } of ready) {
      if ((value as { channel?: TurnEventChannel }).channel === 'final_draft') continue;
      const safe = sanitizePublicProcessEvent(value.event, { limits });
      if (!safe) continue;
      added.push(appendEvent(entry, safe, {
        source: 'native',
        hasOutput: value.has_output === true,
        outputBytes: value.output_bytes,
      }));
    }
    return added;
  }

  function makeSnapshot(
    scope: { messageId: string; turnMessageId?: string },
    rec: { attemptSeq?: number; firstSeq: number; nextSeq: number; dropped: number; ended: boolean; finalReplyPresent: boolean; events: readonly LeadProcessEvent[] },
    opts?: { afterSeq?: number; attemptSeq?: number; ended?: boolean; finalReplyPresent?: boolean },
  ): LeadProcessSnapshot {
    const turnId = scope.turnMessageId ?? scope.messageId;
    const attemptSeq = rec.attemptSeq ?? 1;
    // If the caller's cursor belongs to an earlier attempt, return the complete current attempt.
    const effectiveAfter = opts?.attemptSeq !== undefined && opts.attemptSeq !== attemptSeq ? undefined : opts?.afterSeq;
    const events = effectiveAfter === undefined
      ? [...rec.events]
      : rec.events.filter((e) => e.seq > effectiveAfter);
    const finalReplyPresent = Boolean(opts?.finalReplyPresent || rec.finalReplyPresent);
    const lastSeq = rec.events.length > 0 ? rec.events[rec.events.length - 1]!.seq : undefined;
    return {
      message_id: scope.messageId,
      turn_message_id: turnId,
      available: true,
      persisted: persistence !== undefined,
      attempt_seq: attemptSeq,
      first_seq: rec.firstSeq,
      next_seq: rec.nextSeq,
      ...(lastSeq === undefined ? {} : { last_seq: lastSeq }),
      dropped: rec.dropped,
      ended: Boolean(opts?.ended || rec.ended),
      final_reply_present: finalReplyPresent,
      final_reply_ref: { authoritative: 'message', present: finalReplyPresent },
      events,
    };
  }

  type SettleOutcome =
    | { accepted: true; attempt_seq: number; cache_missing: boolean }
    | { accepted: false; reason: LeadTurnSettlementReason; active_attempt_seq: number };

  function settleEnded(
    messageId: string,
    opts: { finalReplyPresent: boolean; finalReplyText?: string; interrupted?: boolean; abnormalError?: string; attemptSeq?: number },
  ): SettleOutcome {
    const entry = turns.get(messageId);
    const fence = attemptFence.get(messageId);
    const currentActive = Math.max(entry?.attemptSeq ?? 0, fence?.activeAttempt ?? 0);
    if (opts.attemptSeq !== undefined && (!Number.isSafeInteger(opts.attemptSeq) || opts.attemptSeq < 1)) {
      return { accepted: false, reason: 'stale_attempt', active_attempt_seq: currentActive };
    }
    const targetAttempt = opts.attemptSeq ?? (entry ? entry.attemptSeq : (currentActive > 0 ? currentActive : 1));
    if (currentActive > 0 && targetAttempt < currentActive) {
      return { accepted: false, reason: 'stale_attempt', active_attempt_seq: currentActive };
    }
    if ((entry && entry.terminalMarked && targetAttempt === entry.attemptSeq) || (fence && targetAttempt <= fence.settledAttempt)) {
      return { accepted: false, reason: 'duplicate_settlement', active_attempt_seq: Math.max(currentActive, targetAttempt) };
    }
    if (!entry) {
      // Cache missing or evicted for an unsettled valid attempt: record bounded settlement fence
      // and allow caller to publish the legitimate terminal reply once.
      noteAttemptFence(messageId, targetAttempt, targetAttempt);
      return { accepted: true, attempt_seq: targetAttempt, cache_missing: true };
    }
    if (targetAttempt > entry.attemptSeq) {
      resetEntryForAttempt(entry, targetAttempt);
    }
    for (const tracker of entry.remoteTrackers.values()) {
      if (!tracker.hasGap()) continue;
      const flushed = tracker.push([], { flush: true });
      if (flushed.droppedGaps > 0) entry.ring.addDropped(flushed.droppedGaps);
      appendValidatedRemote(entry, flushed.ready);
    }
    entry.terminalMarked = true;
    if (opts.interrupted) {
      appendEvent(entry, { kind: 'interrupted' }, { source: 'native' });
    } else if (opts.abnormalError) {
      appendEvent(entry, { kind: 'diagnostic', level: 'fatal', message: clipUtf8Text(redactPublicText(opts.abnormalError), limits.maxReasonBytes).text }, { source: 'native' });
    }
    entry.ended = true;
    entry.endedAt = now();
    entry.finalReplyPresent = opts.finalReplyPresent;
    entry.lastTailWasStreamDelta = false;
    entry.tracker = undefined;
    noteAttemptFence(messageId, targetAttempt, targetAttempt);
    // Keep flushed remote trackers' contiguous watermarks until turn eviction so late replays remain deduplicated.
    persistTurn(entry);
    evictIfNeeded();
    return { accepted: true, attempt_seq: targetAttempt, cache_missing: false };
  }

  return {
    beginTurn(scope, opts) {
      const fence = attemptFence.get(scope.messageId);
      const existed = turns.has(scope.messageId);
      const reqAttempt = opts?.attemptSeq;
      if (reqAttempt !== undefined && Number.isSafeInteger(reqAttempt) && reqAttempt >= 1) {
        if (fence && (reqAttempt < fence.activeAttempt || reqAttempt <= fence.settledAttempt)) return;
        const existing = turns.get(scope.messageId);
        if (existing && reqAttempt < existing.attemptSeq) return;
      }
      const entry = ensureTurn(scope);
      if (reqAttempt !== undefined && Number.isSafeInteger(reqAttempt) && reqAttempt >= 1) {
        if (!existed) {
          entry.attemptSeq = reqAttempt;
        } else if (reqAttempt > entry.attemptSeq || opts?.resetAttempt) {
          resetEntryForAttempt(entry, reqAttempt);
        }
      } else if (existed && opts?.resetAttempt) {
        resetEntryForAttempt(entry, Math.max(entry.attemptSeq, fence?.activeAttempt ?? 0) + 1);
      } else if (!existed && fence && fence.activeAttempt >= 1) {
        entry.attemptSeq = fence.settledAttempt >= fence.activeAttempt ? fence.settledAttempt + 1 : fence.activeAttempt;
      }
      entry.ended = false;
      entry.endedAt = null;
      entry.terminalMarked = false;
      noteAttemptFence(scope.messageId, entry.attemptSeq, fence?.settledAttempt ?? 0);
      if (opts?.remoteTurnId !== undefined) entry.remoteTurnId = opts.remoteTurnId;
      if (opts?.machineId !== undefined) entry.remoteMachineId = opts.machineId;
      if (opts?.parseLine) entry.parseLine = opts.parseLine;
      if (opts?.sourceKey && entry.trackerKey !== opts.sourceKey) {
        entry.trackerKey = opts.sourceKey;
        entry.tracker = createLeadPublicTracker({ ...(opts.hide ? { hide: opts.hide } : {}), limits });
      }
    },

    ingestLocalLine(scope, sourceKey, line, hide, opts) {
      if (isStaleEventAttempt(scope.messageId, opts?.attemptSeq)) return;
      let raw: Record<string, unknown> | undefined;
      try {
        const parsedRaw = JSON.parse(line) as unknown;
        if (parsedRaw && typeof parsedRaw === 'object' && !Array.isArray(parsedRaw)) raw = parsedRaw as Record<string, unknown>;
      } catch {
        return;
      }
      const entry = ensureTurn(scope);
      if (opts?.attemptSeq !== undefined && opts.attemptSeq !== entry.attemptSeq) return;
      noteAttemptFence(scope.messageId, entry.attemptSeq, 0);
      const parseLine = opts?.parseLine ?? entry.parseLine ?? options.parseLine ?? claudeAdapter.parse;
      const parsed = parseLine(line);
      if (parsed.length === 0) return;
      if (!entry.tracker || entry.trackerKey !== sourceKey) {
        entry.trackerKey = sourceKey;
        entry.tracker = createLeadPublicTracker({ ...(hide ? { hide } : {}), limits });
      }
      const isStreamEvent = raw?.type === 'stream_event';
      for (const item of entry.tracker.ingest(parsed, raw)) {
        if (item.channel === 'final_draft') continue;
        if (item.event.kind === 'tool.end' && item.nativeOutput) {
          entry.results.set(item.event.id, item.nativeOutput, item.event.reason);
        }
        appendEvent(entry, item.event, {
          source: item.source,
          hasOutput: item.nativeOutput !== undefined,
          outputBytes: item.outputBytes,
          streamDelta: isStreamEvent && item.event.kind === 'text',
        });
      }
    },

    recordNativeEvent(scope, item, opts) {
      if (isStaleEventAttempt(scope.messageId, opts?.attemptSeq)) return null;
      const entry = ensureTurn(scope);
      if (opts?.attemptSeq !== undefined && opts.attemptSeq !== entry.attemptSeq) return null;
      noteAttemptFence(scope.messageId, entry.attemptSeq, 0);
      // Physical channel isolation: final_draft tokens never enter the bounded process ring.
      if (item.channel === 'final_draft') return null;
      if (opts?.sourceKey !== undefined && opts.sourceSeq !== undefined) {
        const seen = entry.seenSourceSeq.get(opts.sourceKey) ?? -1;
        if (opts.sourceSeq <= seen) return null;
        const cap = Math.max(1, limits.maxAuxEntries - entry.remoteTrackers.size);
        setBoundedMap(entry.seenSourceSeq, opts.sourceKey, opts.sourceSeq, cap);
      }
      if (opts?.dedupeKey) {
        if (entry.seenKeys.has(opts.dedupeKey)) return null;
        addBoundedSet(entry.seenKeys, opts.dedupeKey, limits.maxAuxEntries);
      }
      const safe = sanitizePublicProcessEvent(item.event, { limits });
      if (!safe) return null;
      const outRes = safe.kind === 'tool.end' ? sanitizeToolOutput(item.nativeOutput, { limits }) : undefined;
      if (safe.kind === 'tool.end' && outRes) {
        entry.results.set(safe.id, outRes.output, safe.reason);
      }
      return appendEvent(entry, safe, {
        source: item.source,
        hasOutput: outRes !== undefined,
        outputBytes: item.outputBytes ?? outRes?.rawBytes,
        streamDelta: opts?.streamDelta && safe.kind === 'text',
      });
    },

    recordRemoteBatch(scope, remoteTurnId, machineId, batch, opts) {
      if (isStaleEventAttempt(scope.messageId, opts?.attemptSeq)) return [];
      const entry = ensureTurn(scope);
      if (opts?.attemptSeq !== undefined && opts.attemptSeq !== entry.attemptSeq) return [];
      noteAttemptFence(scope.messageId, entry.attemptSeq, 0);
      entry.remoteTurnId = remoteTurnId;
      entry.remoteMachineId = machineId;
      let tracker = entry.remoteTrackers.get(remoteTurnId);
      if (!tracker) {
        tracker = createContiguousSeqTracker<NodeLeadTurnProcessEvent>({ maxPending: maxPendingPerRemote });
        setBoundedMap(entry.remoteTrackers, remoteTurnId, tracker, maxRemoteTrackersPerTurn);
        while (entry.seenSourceSeq.size + entry.remoteTrackers.size > limits.maxAuxEntries && entry.seenSourceSeq.size > 0) {
          const oldest = entry.seenSourceSeq.keys().next().value;
          if (oldest === undefined) break;
          entry.seenSourceSeq.delete(oldest);
        }
      }
      const pushed = tracker.push(
        batch.map((each) => ({ seq: each.seq, value: each })),
        {
          ...(opts?.firstSeq !== undefined ? { firstSeq: opts.firstSeq } : {}),
          ...(opts?.dropped !== undefined ? { initialDropped: opts.dropped } : {}),
          ...(opts?.flush ? { flush: true } : {}),
        },
      );
      if (pushed.droppedGaps > 0) {
        entry.ring.addDropped(pushed.droppedGaps);
        persistTurn(entry);
      }
      return appendValidatedRemote(entry, pushed.ready);
    },

    recordTychoStep(row, phase, opts) {
      if (isStaleEventAttempt(row.message_id, opts?.attemptSeq)) return null;
      const key = `tycho:${row.id}:${phase}`;
      const entry = ensureTurn({ messageId: row.message_id, projectId: row.project_id, leadId: row.lead_id });
      if (opts?.attemptSeq !== undefined && opts.attemptSeq !== entry.attemptSeq) return null;
      noteAttemptFence(row.message_id, entry.attemptSeq, 0);
      if (entry.seenKeys.has(key)) return null;
      addBoundedSet(entry.seenKeys, key, limits.maxAuxEntries);
      const wire = routerStepEvent(row, phase);
      return appendEvent(entry, wire.event, {
        source: 'tycho',
        ...(opts?.turnCount !== undefined ? { turnCountOverride: opts.turnCount } : {}),
      });
    },

    markEnded(messageId, opts) {
      return settleEnded(messageId, opts).accepted;
    },

    settleTurnAndPublish(messageId, opts, publishTerminal) {
      const settled = settleEnded(messageId, opts);
      if (!settled.accepted) {
        return {
          published: false,
          reason: settled.reason,
          active_attempt_seq: settled.active_attempt_seq,
        };
      }
      return {
        published: true,
        attempt_seq: settled.attempt_seq,
        cache_missing: settled.cache_missing,
        value: publishTerminal(),
      };
    },

    summary(messageId, scope) {
      evictIfNeeded();
      const entry = turns.get(messageId);
      if (entry) {
        if (scope && !scopeMatches(entry, scope)) return undefined;
        const total = entry.ring.items().length + entry.ring.dropped();
        return total === 0 ? undefined : { count: total, tool_count: entry.toolCount, available: true, attempt_seq: entry.attemptSeq };
      }
      const saved = persistence?.load(messageId);
      if (saved && (!scope || scopeMatches(saved, scope))) {
        const total = saved.events.length + saved.dropped;
        if (total === 0) return undefined;
        const toolCount = saved.events.filter((e) => e.event.kind === 'tool.start').length;
        return { count: total, tool_count: toolCount, available: true, attempt_seq: saved.attemptSeq ?? 1 };
      }
      return undefined;
    },

    snapshot(scope, opts) {
      evictIfNeeded();
      const turnId = scope.turnMessageId ?? scope.messageId;
      const entry = turns.get(turnId);
      if (entry && scopeMatches(entry, scope)) {
        return makeSnapshot(scope, {
          attemptSeq: entry.attemptSeq,
          firstSeq: entry.ring.firstSeq(),
          nextSeq: entry.nextSeq,
          dropped: entry.ring.dropped(),
          ended: entry.ended,
          finalReplyPresent: entry.finalReplyPresent,
          events: entry.ring.items(),
        }, opts);
      }
      const saved = persistence?.load(turnId);
      if (saved && scopeMatches(saved, scope)) return makeSnapshot(scope, saved, opts);
      const finalReplyPresent = opts?.finalReplyPresent ?? false;
      return {
        message_id: scope.messageId,
        turn_message_id: turnId,
        available: false,
        persisted: persistence !== undefined,
        reason: evicted.has(turnId) ? 'evicted' : 'history_missing',
        first_seq: 0,
        next_seq: 0,
        dropped: 0,
        ended: opts?.ended ?? true,
        final_reply_present: finalReplyPresent,
        final_reply_ref: { authoritative: 'message', present: finalReplyPresent },
        events: [],
      };
    },

    async readResult(scope, callId) {
      evictIfNeeded();
      const reply = (
        available: boolean,
        extra: { output?: ToolOutput; reasonText?: string; reason?: LeadProcessResultRead['reason'] } = {},
      ): LeadProcessResultRead => ({
        message_id: scope.messageId,
        call_id: callId,
        source: 'native',
        available,
        ...(extra.output ? { output: extra.output } : {}),
        ...(extra.reasonText ? { reason_text: extra.reasonText } : {}),
        ...(extra.reason ? { reason: extra.reason } : {}),
      });
      const entry = turns.get(scope.messageId);
      if (entry) {
        if (!scopeMatches(entry, scope)) return reply(false, { reason: 'not_found' });
        const local = entry.results.get(callId);
        if (local) return reply(true, local);
        if (entry.results.isEvicted(callId)) return reply(false, { reason: 'evicted' });
        if (entry.remoteTurnId && entry.remoteMachineId && options.remoteOutputReader) {
          try {
            // Retry mutates the same entry; revocation removes it. Check both after the round trip.
            const { attemptSeq, remoteMachineId, remoteTurnId } = entry;
            const remote = await options.remoteOutputReader(remoteMachineId, remoteTurnId, callId);
            if (turns.get(scope.messageId) !== entry || entry.attemptSeq !== attemptSeq ||
                entry.remoteMachineId !== remoteMachineId || entry.remoteTurnId !== remoteTurnId) {
              return reply(false, { reason: 'not_found' });
            }
            if (!remote) return reply(false, { reason: 'node_offline' });
            if (!remote.found) return reply(false, { reason: remote.reason ?? 'not_found' });
            const output = sanitizeToolOutput(remote.output, { limits })?.output;
            const reasonText = typeof remote.reason_text === 'string' && remote.reason_text !== ''
              ? clipUtf8Text(redactPublicText(remote.reason_text), limits.maxReasonBytes).text
              : undefined;
            return reply(true, { output, reasonText });
          } catch {
            return reply(false, { reason: 'unsupported' });
          }
        }
        return reply(false, { reason: 'no_output' });
      }
      const saved = persistence?.load(scope.messageId);
      if (saved && scopeMatches(saved, scope)) {
        const item = saved.results?.[callId];
        return item ? reply(true, item) : reply(false, { reason: 'no_output' });
      }
      return reply(false, { reason: evicted.has(scope.messageId) ? 'evicted' : 'history_missing' });
    },

    clearProject(projectId) {
      for (const [id, entry] of turns) {
        if (entry.projectId === projectId) turns.delete(id);
      }
      persistence?.clearProject?.(projectId);
    },

    evictExpired: evictIfNeeded,

    stats() {
      let totalEvents = 0;
      let totalEventBytes = 0;
      let totalResults = 0;
      let totalResultBytes = 0;
      let totalSeenKeys = 0;
      let totalSeenSources = 0;
      let totalPendingRemote = 0;
      let totalTrackedTools = 0;
      for (const entry of turns.values()) {
        totalEvents += entry.ring.items().length;
        totalEventBytes += entry.ring.bytes();
        totalResults += entry.results.size();
        totalResultBytes += entry.results.bytes();
        totalSeenKeys += entry.seenKeys.size;
        totalSeenSources += entry.seenSourceSeq.size + entry.remoteTrackers.size;
        for (const rt of entry.remoteTrackers.values()) totalPendingRemote += rt.pendingCount();
        if (entry.tracker) {
          const ts = entry.tracker.stats();
          totalTrackedTools += ts.nativeTools + ts.tychoTools;
        }
      }
      return {
        turns: turns.size,
        evictedTurns: evicted.size,
        totalEvents,
        totalEventBytes,
        totalResults,
        totalResultBytes,
        totalSeenKeys,
        totalSeenSources,
        totalPendingRemote,
        totalTrackedTools,
      };
    },
  };
}
