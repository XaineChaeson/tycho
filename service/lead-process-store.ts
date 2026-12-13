// Ephemeral, strictly bounded per-turn public process store for Local & Remote Leads on Host.
// No SQLite tables and no disk persistence are enabled in production (`persistence` defaults to undefined).
// Native Harness events (`claudeAdapter.parse`) and Host-admitted Tycho MCP `router_call` steps
// share one monotonic per-turn `seq`, deduplicated by verifiable source keys/sequences, while
// native tool outputs stay behind authorized on-demand reads and never travel over SSE.
import { claudeAdapter } from '../adapters/claude.ts';
import type { NormalizedEvent, ToolOutput } from '../shared/adapter-types.ts';
import type { SseRouterStepPayload } from '../shared/contracts/sse.ts';
import {
  createLeadPublicTracker,
  LEAD_PROCESS_LIMITS,
  utf8ByteLength,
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
  events: LeadProcessEvent[];
  results?: Record<string, { output?: ToolOutput; reasonText?: string }>;
}

// Optional persistence hook — ALWAYS `undefined` in product runtime (Storage Gate).
// Used solely by isolated temporary fixture prototypes to verify persistence capacity,
// redaction, truncation, legacy missing history, cleanup, and rollback without touching production.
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

interface StoredResult {
  output?: ToolOutput;
  reasonText?: string;
  bytes: number;
}

interface TurnEntry {
  messageId: string;
  projectId: string;
  leadId: string | null;
  segmentId: string | null;
  events: LeadProcessEvent[];
  eventBytes: number;
  firstSeq: number;
  nextSeq: number;
  dropped: number;
  toolCount: number;
  ended: boolean;
  endedAt: number | null;
  finalReplyPresent: boolean;
  terminalMarked: boolean;
  seenSourceSeq: Map<string, number>;
  seenKeys: Set<string>;
  results: Map<string, StoredResult>;
  resultsBytes: number;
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

export interface LeadProcessStore {
  beginTurn(scope: LeadTurnScope, opts?: { sourceKey?: string; hide?: (s: string) => string; remoteTurnId?: string; machineId?: string }): void;
  ingestLocalLine(scope: LeadTurnScope, sourceKey: string, line: string, hide?: (s: string) => string): void;
  recordNativeEvent(scope: LeadTurnScope, item: SanitizedLeadEvent, opts?: { sourceKey?: string; sourceSeq?: number; dedupeKey?: string }): LeadProcessEvent | null;
  recordRemoteBatch(scope: LeadTurnScope, remoteTurnId: string, machineId: string, batch: readonly NodeLeadTurnProcessEvent[], opts?: { dropped?: number }): LeadProcessEvent[];
  recordTychoStep(row: RouterStepRow, phase: 'start' | 'end', opts?: { turnCount?: number }): LeadProcessEvent | null;
  markEnded(messageId: string, opts: { finalReplyPresent: boolean; interrupted?: boolean; abnormalError?: string }): void;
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
  stats(): { turns: number; totalEvents: number; totalEventBytes: number; totalResultBytes: number };
}

const EVICTED_HISTORY_CAP = 256;

function approxEventBytes(item: LeadProcessEvent): number {
  return utf8ByteLength(JSON.stringify(item));
}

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

  function rememberEvicted(messageId: string): void {
    evicted.delete(messageId);
    evicted.add(messageId);
    while (evicted.size > EVICTED_HISTORY_CAP) {
      const oldest = evicted.values().next().value;
      if (oldest === undefined) break;
      evicted.delete(oldest);
    }
  }

  function evictIfNeeded(at = now()): void {
    const cutoff = at - limits.endedTtlMs;
    for (const [id, entry] of turns) {
      if (entry.ended && entry.endedAt !== null && entry.endedAt <= cutoff) {
        turns.delete(id);
        rememberEvicted(id);
      }
    }
    if (turns.size <= limits.maxTurns) return;
    const endedEntries = [...turns.values()]
      .filter((e) => e.ended)
      .sort((a, b) => (a.endedAt ?? 0) - (b.endedAt ?? 0));
    while (turns.size > limits.maxTurns && endedEntries.length > 0) {
      const oldest = endedEntries.shift()!;
      turns.delete(oldest.messageId);
      rememberEvicted(oldest.messageId);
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
        events: [],
        eventBytes: 0,
        firstSeq: 0,
        nextSeq: 0,
        dropped: 0,
        toolCount: 0,
        ended: false,
        endedAt: null,
        finalReplyPresent: false,
        terminalMarked: false,
        seenSourceSeq: new Map(),
        seenKeys: new Set(),
        results: new Map(),
        resultsBytes: 0,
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

  function storeResult(entry: TurnEntry, callId: string, output?: ToolOutput, reasonText?: string): void {
    const bytes = (output ? utf8ByteLength(output.text) : 0) + (reasonText ? utf8ByteLength(reasonText) : 0);
    if (bytes <= 0) return;
    const existing = entry.results.get(callId);
    if (existing) {
      entry.resultsBytes -= existing.bytes;
      entry.results.delete(callId);
    }
    while (entry.resultsBytes + bytes > limits.maxTurnResultsBytes && entry.results.size > 0) {
      const oldestKey = entry.results.keys().next().value;
      if (oldestKey === undefined) break;
      const oldest = entry.results.get(oldestKey)!;
      entry.resultsBytes -= oldest.bytes;
      entry.results.delete(oldestKey);
    }
    if (bytes <= limits.maxTurnResultsBytes) {
      entry.results.set(callId, { ...(output ? { output } : {}), ...(reasonText ? { reasonText } : {}), bytes });
      entry.resultsBytes += bytes;
    }
  }

  function persistTurn(entry: TurnEntry): void {
    if (!persistence) return;
    const results: Record<string, { output?: ToolOutput; reasonText?: string }> = {};
    for (const [id, rec] of entry.results) {
      results[id] = { ...(rec.output ? { output: rec.output } : {}), ...(rec.reasonText ? { reasonText: rec.reasonText } : {}) };
    }
    persistence.save({
      messageId: entry.messageId,
      projectId: entry.projectId,
      leadId: entry.leadId,
      segmentId: entry.segmentId,
      firstSeq: entry.firstSeq,
      nextSeq: entry.nextSeq,
      dropped: entry.dropped,
      ended: entry.ended,
      finalReplyPresent: entry.finalReplyPresent,
      events: [...entry.events],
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
    if (event.kind === 'tool.start') entry.toolCount += 1;
    const item: LeadProcessEvent = {
      seq,
      event,
      source: meta.source,
      ...(meta.hasOutput ? { has_output: true as const } : {}),
      ...(meta.outputBytes !== undefined ? { output_bytes: meta.outputBytes } : {}),
    };
    const size = approxEventBytes(item);
    entry.events.push(item);
    entry.eventBytes += size;
    while (
      entry.events.length > 1
      && (entry.events.length > limits.maxEventsPerTurn || entry.eventBytes > limits.maxTurnBytes)
    ) {
      const removed = entry.events.shift()!;
      entry.eventBytes = Math.max(0, entry.eventBytes - approxEventBytes(removed));
      entry.dropped += 1;
      entry.firstSeq = entry.events[0]!.seq;
    }
    if (entry.events.length === 1 && entry.dropped === 0) entry.firstSeq = item.seq;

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

  return {
    beginTurn(scope, opts) {
      const entry = ensureTurn(scope);
      entry.ended = false;
      entry.endedAt = null;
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
      const sanitized = entry.tracker.ingest(parsed, raw);
      for (const item of sanitized) {
        if (item.event.kind === 'tool.end' && item.nativeOutput) {
          storeResult(entry, item.event.id, item.nativeOutput, item.event.reason);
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
        entry.seenSourceSeq.set(opts.sourceKey, opts.sourceSeq);
      }
      if (opts?.dedupeKey) {
        if (entry.seenKeys.has(opts.dedupeKey)) return null;
        entry.seenKeys.add(opts.dedupeKey);
      }
      if (item.event.kind === 'tool.end' && item.nativeOutput) {
        storeResult(entry, item.event.id, item.nativeOutput, item.event.reason);
      }
      return appendEvent(entry, item.event, {
        source: item.source,
        hasOutput: item.nativeOutput !== undefined,
        outputBytes: item.outputBytes,
      });
    },

    recordRemoteBatch(scope, remoteTurnId, machineId, batch, opts) {
      const entry = ensureTurn(scope);
      entry.remoteTurnId = remoteTurnId;
      entry.remoteMachineId = machineId;
      if (opts?.dropped && opts.dropped > 0 && entry.seenSourceSeq.get(remoteTurnId) === undefined) {
        entry.dropped += opts.dropped;
      }
      const added: LeadProcessEvent[] = [];
      const sorted = [...batch].sort((a, b) => a.seq - b.seq);
      for (const item of sorted) {
        if (!Number.isSafeInteger(item.seq) || item.seq < 0) continue;
        const seen = entry.seenSourceSeq.get(remoteTurnId) ?? -1;
        if (item.seq <= seen) continue;
        entry.seenSourceSeq.set(remoteTurnId, item.seq);
        if (item.event.kind === 'thinking' || item.event.kind === 'usage' || item.event.kind === 'quota') continue;
        // Defense-in-depth: strip any unexpected `output` body from remote broadcast events.
        let safeEvent: NormalizedEvent = item.event;
        if (safeEvent.kind === 'tool.end' && safeEvent.output !== undefined) {
          const { output: _dropped, ...rest } = safeEvent;
          safeEvent = rest;
        }
        added.push(appendEvent(entry, safeEvent, {
          source: 'native',
          hasOutput: item.has_output === true,
          outputBytes: item.output_bytes,
        }));
      }
      return added;
    },

    recordTychoStep(row, phase, opts) {
      const key = `tycho:${row.id}:${phase}`;
      const entry = ensureTurn({
        messageId: row.message_id,
        projectId: row.project_id,
        leadId: row.lead_id,
      });
      if (entry.seenKeys.has(key)) return null;
      entry.seenKeys.add(key);
      const wire = routerStepEvent(row, phase);
      return appendEvent(entry, wire.event, {
        source: 'tycho',
        ...(opts?.turnCount !== undefined ? { turnCountOverride: opts.turnCount } : {}),
      });
    },

    markEnded(messageId, opts) {
      const entry = turns.get(messageId);
      if (!entry) return;
      if (!entry.terminalMarked) {
        entry.terminalMarked = true;
        if (opts.interrupted) {
          appendEvent(entry, { kind: 'interrupted' }, { source: 'native' });
        } else if (opts.abnormalError) {
          appendEvent(entry, { kind: 'diagnostic', level: 'fatal', message: opts.abnormalError }, { source: 'native' });
        }
      }
      entry.ended = true;
      entry.endedAt = now();
      entry.finalReplyPresent = opts.finalReplyPresent;
      entry.tracker = undefined;
      persistTurn(entry);
      evictIfNeeded();
    },

    summary(messageId, scope) {
      evictIfNeeded();
      const entry = turns.get(messageId);
      if (entry) {
        if (scope && !scopeMatches(entry, scope)) return undefined;
        if (entry.events.length === 0 && entry.dropped === 0) return undefined;
        return { count: entry.events.length + entry.dropped, tool_count: entry.toolCount, available: true };
      }
      if (persistence) {
        const saved = persistence.load(messageId);
        if (saved && (!scope || scopeMatches(saved, scope))) {
          const toolCount = saved.events.filter((e) => e.event.kind === 'tool.start').length;
          return { count: saved.events.length + saved.dropped, tool_count: toolCount, available: true };
        }
      }
      return undefined;
    },

    snapshot(scope, opts) {
      evictIfNeeded();
      const turnId = scope.turnMessageId ?? scope.messageId;
      const entry = turns.get(turnId);
      if (entry && scopeMatches(entry, scope)) {
        const afterSeq = opts?.afterSeq;
        const events = afterSeq === undefined
          ? [...entry.events]
          : entry.events.filter((e) => e.seq > afterSeq);
        return {
          message_id: scope.messageId,
          turn_message_id: turnId,
          available: true,
          persisted: persistence !== undefined,
          first_seq: entry.firstSeq,
          next_seq: entry.nextSeq,
          dropped: entry.dropped,
          ended: Boolean(opts?.ended || entry.ended),
          final_reply_present: Boolean(opts?.finalReplyPresent || entry.finalReplyPresent),
          events,
        };
      }
      if (persistence) {
        const saved = persistence.load(turnId);
        if (saved && scopeMatches(saved, scope)) {
          const afterSeq = opts?.afterSeq;
          const events = afterSeq === undefined
            ? [...saved.events]
            : saved.events.filter((e) => e.seq > afterSeq);
          return {
            message_id: scope.messageId,
            turn_message_id: turnId,
            available: true,
            persisted: true,
            first_seq: saved.firstSeq,
            next_seq: saved.nextSeq,
            dropped: saved.dropped,
            ended: opts?.ended ?? saved.ended,
            final_reply_present: opts?.finalReplyPresent ?? saved.finalReplyPresent,
            events,
          };
        }
      }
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
      const entry = turns.get(scope.messageId);
      if (entry) {
        if (!scopeMatches(entry, scope)) {
          return { message_id: scope.messageId, call_id: callId, source: 'native', available: false, reason: 'not_found' };
        }
        const local = entry.results.get(callId);
        if (local) {
          return {
            message_id: scope.messageId,
            call_id: callId,
            source: 'native',
            available: true,
            ...(local.output ? { output: local.output } : {}),
            ...(local.reasonText ? { reason_text: local.reasonText } : {}),
          };
        }
        if (entry.remoteTurnId && entry.remoteMachineId && options.remoteOutputReader) {
          try {
            const remote = await options.remoteOutputReader(entry.remoteMachineId, entry.remoteTurnId, callId);
            if (!remote) {
              return { message_id: scope.messageId, call_id: callId, source: 'native', available: false, reason: 'node_offline' };
            }
            if (!remote.found) {
              return { message_id: scope.messageId, call_id: callId, source: 'native', available: false, reason: remote.reason ?? 'not_found' };
            }
            return {
              message_id: scope.messageId,
              call_id: callId,
              source: 'native',
              available: true,
              ...(remote.output ? { output: remote.output } : {}),
              ...(remote.reason_text ? { reason_text: remote.reason_text } : {}),
            };
          } catch {
            return { message_id: scope.messageId, call_id: callId, source: 'native', available: false, reason: 'unsupported' };
          }
        }
        return { message_id: scope.messageId, call_id: callId, source: 'native', available: false, reason: 'no_output' };
      }
      if (persistence) {
        const saved = persistence.load(scope.messageId);
        if (saved && scopeMatches(saved, scope)) {
          const item = saved.results?.[callId];
          if (item) {
            return {
              message_id: scope.messageId,
              call_id: callId,
              source: 'native',
              available: true,
              ...(item.output ? { output: item.output } : {}),
              ...(item.reasonText ? { reason_text: item.reasonText } : {}),
            };
          }
          return { message_id: scope.messageId, call_id: callId, source: 'native', available: false, reason: 'no_output' };
        }
      }
      return {
        message_id: scope.messageId,
        call_id: callId,
        source: 'native',
        available: false,
        reason: evicted.has(scope.messageId) ? 'evicted' : 'history_missing',
      };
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
      let totalResultBytes = 0;
      for (const entry of turns.values()) {
        totalEvents += entry.events.length;
        totalEventBytes += entry.eventBytes;
        totalResultBytes += entry.resultsBytes;
      }
      return { turns: turns.size, totalEvents, totalEventBytes, totalResultBytes };
    },
  };
}
