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
  firstSeq: number;
  nextSeq: number;
  dropped: number;
  ended: boolean;
  finalReplyPresent: boolean;
  finalReplyOnly?: boolean;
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
  ring: BoundedEventRing<LeadProcessEvent>;
  results: BoundedResultCache;
  nextSeq: number;
  toolCount: number;
  ended: boolean;
  endedAt: number | null;
  finalReplyPresent: boolean;
  finalReplyOnly: boolean;
  terminalMarked: boolean;
  seenSourceSeq: Map<string, number>;
  remoteTrackers: Map<string, ContiguousSeqTracker<NodeLeadTurnProcessEvent>>;
  seenKeys: Set<string>;
  remoteTurnId: string | null;
  remoteMachineId: string | null;
  tracker?: LeadPublicTracker;
  trackerKey?: string;
}

export interface LeadProcessStoreOptions {
  publish?: (event: 'router_step', data: SseRouterStepPayload) => void;
  limits?: Partial<LeadProcessLimits>;
  now?: () => number;
  remoteOutputReader?: RemoteOutputReader;
  persistence?: LeadProcessPersistenceHook;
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

export interface LeadProcessStore {
  beginTurn(scope: LeadTurnScope, opts?: { sourceKey?: string; hide?: (s: string) => string; remoteTurnId?: string; machineId?: string }): void;
  ingestLocalLine(scope: LeadTurnScope, sourceKey: string, line: string, hide?: (s: string) => string): void;
  recordNativeEvent(scope: LeadTurnScope, item: SanitizedLeadEvent, opts?: { sourceKey?: string; sourceSeq?: number; dedupeKey?: string }): LeadProcessEvent | null;
  recordRemoteBatch(
    scope: LeadTurnScope,
    remoteTurnId: string,
    machineId: string,
    batch: readonly NodeLeadTurnProcessEvent[],
    opts?: { firstSeq?: number; dropped?: number; flush?: boolean },
  ): LeadProcessEvent[];
  recordTychoStep(row: RouterStepRow, phase: 'start' | 'end', opts?: { turnCount?: number }): LeadProcessEvent | null;
  markEnded(messageId: string, opts: { finalReplyPresent: boolean; finalReplyText?: string; interrupted?: boolean; abnormalError?: string }): void;
  summary(messageId: string, scope?: { projectId: string; leadId: string | null }): LeadProcessSummary | undefined;
  snapshot(
    scope: { messageId: string; turnMessageId?: string; projectId: string; leadId: string | null },
    opts?: { afterSeq?: number; ended?: boolean; finalReplyPresent?: boolean },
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

// A settled turn whose only recorded events are text identical to the final reply leaves the
// trajectory drawer empty once final-reply deduplication runs, so omit the redundant summary pill.
function isTextOnlyMatchingFinal(items: readonly LeadProcessEvent[], finalReplyText: string): boolean {
  if (items.length === 0) return false;
  let combined = '';
  for (const item of items) {
    if (item.event.kind !== 'text') return false;
    combined += item.event.text;
  }
  return combined.trim() === finalReplyText.trim();
}

export function createLeadProcessStore(options: LeadProcessStoreOptions = {}): LeadProcessStore {
  const limits: LeadProcessLimits = { ...LEAD_PROCESS_LIMITS, ...options.limits };
  const now = options.now ?? (() => Date.now());
  const publish = options.publish;
  const persistence = options.persistence;
  const turns = new Map<string, TurnEntry>();
  const evicted = new Set<string>();
  const maxPendingPerRemote = Math.min(limits.maxEventsPerTurn, limits.maxAuxEntries);
  const maxRemoteTrackersPerTurn = Math.min(limits.maxAuxEntries, 64);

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
        ring: createBoundedEventRing<LeadProcessEvent>(limits),
        results: createBoundedResultCache(limits),
        nextSeq: 0,
        toolCount: 0,
        ended: false,
        endedAt: null,
        finalReplyPresent: false,
        finalReplyOnly: false,
        terminalMarked: false,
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
      firstSeq: entry.ring.firstSeq(),
      nextSeq: entry.nextSeq,
      dropped: entry.ring.dropped(),
      ended: entry.ended,
      finalReplyPresent: entry.finalReplyPresent,
      ...(entry.finalReplyOnly ? { finalReplyOnly: true } : {}),
      events: [...entry.ring.items()],
      ...(Object.keys(results).length > 0 ? { results } : {}),
    });
  }

  function appendEvent(
    entry: TurnEntry,
    event: NormalizedEvent,
    meta: { source: LeadProcessSource; hasOutput?: boolean; outputBytes?: number; turnCountOverride?: number },
  ): LeadProcessEvent {
    const seq = entry.nextSeq;
    entry.nextSeq += 1;
    entry.finalReplyOnly = false;
    if (event.kind === 'tool.start') entry.toolCount += 1;
    const hasOutput = meta.hasOutput === true && event.kind === 'tool.end';
    const outputBytes = hasOutput && typeof meta.outputBytes === 'number' && Number.isSafeInteger(meta.outputBytes) && meta.outputBytes >= 0
      ? meta.outputBytes
      : undefined;
    const item: LeadProcessEvent = {
      seq,
      event,
      source: meta.source,
      ...(hasOutput ? { has_output: true as const } : {}),
      ...(outputBytes !== undefined ? { output_bytes: outputBytes } : {}),
    };
    entry.ring.push(item);

    const turnCount = meta.turnCountOverride !== undefined
      ? Math.max(meta.turnCountOverride, entry.toolCount)
      : entry.toolCount;
    publish?.('router_step', {
      message_id: entry.messageId,
      project_id: entry.projectId,
      lead_id: entry.leadId,
      event: item.event,
      seq: item.seq,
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
    rec: { firstSeq: number; nextSeq: number; dropped: number; ended: boolean; finalReplyPresent: boolean; events: readonly LeadProcessEvent[] },
    opts?: { afterSeq?: number; ended?: boolean; finalReplyPresent?: boolean },
  ): LeadProcessSnapshot {
    const turnId = scope.turnMessageId ?? scope.messageId;
    const events = opts?.afterSeq === undefined
      ? [...rec.events]
      : rec.events.filter((e) => e.seq > opts.afterSeq!);
    return {
      message_id: scope.messageId,
      turn_message_id: turnId,
      available: true,
      persisted: persistence !== undefined,
      first_seq: rec.firstSeq,
      next_seq: rec.nextSeq,
      dropped: rec.dropped,
      ended: Boolean(opts?.ended || rec.ended),
      final_reply_present: Boolean(opts?.finalReplyPresent || rec.finalReplyPresent),
      events,
    };
  }

  return {
    beginTurn(scope, opts) {
      const entry = ensureTurn(scope);
      entry.ended = false;
      entry.endedAt = null;
      entry.finalReplyOnly = false;
      entry.terminalMarked = false;
      if (opts?.remoteTurnId) entry.remoteTurnId = opts.remoteTurnId;
      if (opts?.machineId) entry.remoteMachineId = opts.machineId;
      if (opts?.sourceKey && entry.trackerKey !== opts.sourceKey) {
        entry.trackerKey = opts.sourceKey;
        entry.tracker = createLeadPublicTracker({ ...(opts.hide ? { hide: opts.hide } : {}), limits });
      }
    },

    ingestLocalLine(scope, sourceKey, line, hide) {
      let raw: Record<string, unknown> | undefined;
      try {
        const parsedRaw = JSON.parse(line) as unknown;
        if (parsedRaw && typeof parsedRaw === 'object' && !Array.isArray(parsedRaw)) raw = parsedRaw as Record<string, unknown>;
      } catch {
        return;
      }
      const parsed = claudeAdapter.parse(line);
      if (parsed.length === 0) return;
      const entry = ensureTurn(scope);
      if (!entry.tracker || entry.trackerKey !== sourceKey) {
        entry.trackerKey = sourceKey;
        entry.tracker = createLeadPublicTracker({ ...(hide ? { hide } : {}), limits });
      }
      for (const item of entry.tracker.ingest(parsed, raw)) {
        if (item.event.kind === 'tool.end' && item.nativeOutput) {
          entry.results.set(item.event.id, item.nativeOutput, item.event.reason);
        }
        appendEvent(entry, item.event, {
          source: item.source,
          hasOutput: item.nativeOutput !== undefined,
          outputBytes: item.outputBytes,
        });
      }
    },

    recordNativeEvent(scope, item, opts) {
      const entry = ensureTurn(scope);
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
      });
    },

    recordRemoteBatch(scope, remoteTurnId, machineId, batch, opts) {
      const entry = ensureTurn(scope);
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
      const key = `tycho:${row.id}:${phase}`;
      const entry = ensureTurn({ messageId: row.message_id, projectId: row.project_id, leadId: row.lead_id });
      if (entry.seenKeys.has(key)) return null;
      addBoundedSet(entry.seenKeys, key, limits.maxAuxEntries);
      const wire = routerStepEvent(row, phase);
      return appendEvent(entry, wire.event, {
        source: 'tycho',
        ...(opts?.turnCount !== undefined ? { turnCountOverride: opts.turnCount } : {}),
      });
    },

    markEnded(messageId, opts) {
      const entry = turns.get(messageId);
      if (!entry) return;
      for (const tracker of entry.remoteTrackers.values()) {
        if (!tracker.hasGap()) continue;
        const flushed = tracker.push([], { flush: true });
        if (flushed.droppedGaps > 0) entry.ring.addDropped(flushed.droppedGaps);
        appendValidatedRemote(entry, flushed.ready);
      }
      if (!entry.terminalMarked) {
        entry.terminalMarked = true;
        if (opts.interrupted) {
          appendEvent(entry, { kind: 'interrupted' }, { source: 'native' });
        } else if (opts.abnormalError) {
          appendEvent(entry, { kind: 'diagnostic', level: 'fatal', message: clipUtf8Text(redactPublicText(opts.abnormalError), limits.maxReasonBytes).text }, { source: 'native' });
        }
      }
      entry.ended = true;
      entry.endedAt = now();
      entry.finalReplyPresent = opts.finalReplyPresent;
      entry.finalReplyOnly = opts.finalReplyPresent
        && opts.finalReplyText !== undefined
        && !opts.interrupted
        && !opts.abnormalError
        && entry.ring.dropped() === 0
        && entry.toolCount === 0
        && isTextOnlyMatchingFinal(entry.ring.items(), opts.finalReplyText);
      entry.tracker = undefined;
      // Keep flushed remote trackers' contiguous watermarks until turn eviction so late replays remain deduplicated.
      persistTurn(entry);
      evictIfNeeded();
    },

    summary(messageId, scope) {
      evictIfNeeded();
      const entry = turns.get(messageId);
      if (entry) {
        if (scope && !scopeMatches(entry, scope)) return undefined;
        if (entry.ended && entry.finalReplyOnly) return undefined;
        const total = entry.ring.items().length + entry.ring.dropped();
        return total === 0 ? undefined : { count: total, tool_count: entry.toolCount, available: true };
      }
      const saved = persistence?.load(messageId);
      if (saved && (!scope || scopeMatches(saved, scope))) {
        if (saved.ended && saved.finalReplyOnly) return undefined;
        const toolCount = saved.events.filter((e) => e.event.kind === 'tool.start').length;
        return { count: saved.events.length + saved.dropped, tool_count: toolCount, available: true };
      }
      return undefined;
    },

    snapshot(scope, opts) {
      evictIfNeeded();
      const turnId = scope.turnMessageId ?? scope.messageId;
      const entry = turns.get(turnId);
      if (entry && scopeMatches(entry, scope)) {
        return makeSnapshot(scope, {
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
        final_reply_present: opts?.finalReplyPresent ?? false,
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
            const remote = await options.remoteOutputReader(entry.remoteMachineId, entry.remoteTurnId, callId);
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
