// Pure shared contract & sanitization for ordered Harness public process events on Lead turns.
// Shared across Host (`service/`), Node (`node/`), and Console (`console/`) with zero runtime deps.
// Only authorized public facts enter this stream: never hidden reasoning (`thinking`), raw logs,
// system prompts, credentials, or tool output bodies (native tool outputs stay behind on-demand reads).
import type { DiagnosticLevel, FileChange, NormalizedEvent, ReadingError, ToolCall, ToolCategory, ToolOutput } from './adapter-types.ts';
import { t } from './i18n.ts';
import { ROUTER_RECEIPT } from './trajectory.ts';

import type { TurnEventChannel } from './session-contract.ts';
export type { TurnEventChannel } from './session-contract.ts';

export type LeadProcessSource = 'native' | 'tycho';

export interface LeadProcessEvent {
  seq: number;
  event: NormalizedEvent;
  source?: LeadProcessSource;
  attempt_seq?: number;
  channel?: TurnEventChannel;
  has_output?: true;
  output_bytes?: number;
}

export interface LeadProcessSummary {
  count: number;
  tool_count: number;
  available: boolean;
  attempt_seq?: number;
}

export interface LeadProcessSnapshot {
  message_id: string;
  turn_message_id: string;
  available: boolean;
  persisted: boolean;
  reason?: 'history_missing' | 'evicted' | 'unsupported';
  attempt_seq?: number;
  first_seq: number;
  next_seq: number;
  last_seq?: number;
  dropped: number;
  ended: boolean;
  final_reply_present: boolean;
  final_reply_ref?: {
    authoritative: 'message' | 'run_report';
    present: boolean;
  };
  events: LeadProcessEvent[];
}

export interface LeadProcessResultRead {
  message_id: string;
  call_id: string;
  source: LeadProcessSource;
  available: boolean;
  reason?: 'not_found' | 'history_missing' | 'evicted' | 'no_output' | 'node_offline' | 'unsupported';
  output?: ToolOutput;
  reason_text?: string;
}

export interface LeadProcessLimits {
  maxTurns: number;
  maxEventsPerTurn: number;
  maxTurnBytes: number;
  maxTextBytes: number;
  maxInputBytes: number;
  maxTitleBytes: number;
  maxProgressBytes: number;
  maxReasonBytes: number;
  maxOutputBytes: number;
  maxTurnResultsBytes: number;
  maxAuxEntries: number;
  endedTtlMs: number;
}

export const LEAD_PROCESS_LIMITS: LeadProcessLimits = {
  maxTurns: 64,
  maxEventsPerTurn: 500,
  maxTurnBytes: 128 * 1024,
  maxTextBytes: 8 * 1024,
  maxInputBytes: 4 * 1024,
  maxTitleBytes: 240,
  maxProgressBytes: 240,
  maxReasonBytes: 600,
  maxOutputBytes: 16 * 1024,
  maxTurnResultsBytes: 64 * 1024,
  maxAuxEntries: 1024,
  endedTtlMs: 30 * 60_000,
};

const TYCHO_MCP_PREFIX = /^mcp__?tycho__?/i;
const UTF8_ENCODER = new TextEncoder();
const UTF8_DECODER = new TextDecoder();
const VALID_CATEGORIES = new Set<ToolCategory>(['read', 'edit', 'run', 'search', 'other']);
const VALID_FILE_OPS = new Set<NonNullable<FileChange['op']>>(['add', 'update', 'delete']);
const VALID_DIAG_LEVELS = new Set<DiagnosticLevel>(['recovering', 'warning', 'fatal']);
const VALID_CAUSES = new Set<ReadingError['kind']>(['quota', 'auth', 'network', 'other']);

export function isTychoMcpToolName(name: string): boolean {
  return TYCHO_MCP_PREFIX.test(name.trim());
}

export function utf8ByteLength(text: string): number {
  return UTF8_ENCODER.encode(text).byteLength;
}

// FIFO/LRU bounded Set & Map helpers so auxiliary tracking collections stay O(1)-capped on long turns.
export function addBoundedSet<T>(set: Set<T>, value: T, cap: number): void {
  const limit = Math.max(1, cap);
  set.delete(value);
  set.add(value);
  while (set.size > limit) {
    const oldest = set.values().next().value;
    if (oldest === undefined) break;
    set.delete(oldest);
  }
}

export function setBoundedMap<K, V>(map: Map<K, V>, key: K, value: V, cap: number): void {
  const limit = Math.max(1, cap);
  map.delete(key);
  map.set(key, value);
  while (map.size > limit) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) break;
    map.delete(oldest);
  }
}

// UTF-8 safe head/tail clipping (25% head, 75% tail), mirroring `runner/display.ts` without Buffer.
export function clipUtf8Text(text: string, maxBytes: number): { text: string; omittedBytes: number } {
  const bytes = UTF8_ENCODER.encode(text);
  if (bytes.byteLength <= maxBytes) return { text, omittedBytes: 0 };
  if (maxBytes <= 0) return { text: '', omittedBytes: bytes.byteLength };
  const head = Math.floor(maxBytes * 0.25);
  const tail = maxBytes - head;
  const start = UTF8_DECODER.decode(bytes.subarray(0, head)).replace(/\uFFFD+$/, '');
  const end = UTF8_DECODER.decode(bytes.subarray(bytes.byteLength - tail)).replace(/^\uFFFD+/, '');
  const omittedBytes = Math.max(1, bytes.byteLength - utf8ByteLength(start) - utf8ByteLength(end));
  return { text: `${start}\n${t('sh.leadProcess.omittedBytes', { bytes: omittedBytes })}\n${end}`, omittedBytes };
}

function clipStr(text: string, maxBytes: number): string {
  return clipUtf8Text(text, maxBytes).text;
}

// Conservative regex redaction for public Lead streams (shared between Host & Node without cross-layer imports).
const SECRET_PATTERNS: readonly [RegExp, string][] = [
  [/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/gi, '$1 [REDACTED]'],
  [/\b(sk-[A-Za-z0-9_-]{12,}|gh[pousr]_[A-Za-z0-9]{16,}|github_pat_[A-Za-z0-9_]{16,}|AIza[0-9A-Za-z_-]{20,})\b/g, '[REDACTED]'],
  [/([A-Za-z][A-Za-z0-9+.-]*:\/\/[^/\s:@]+:)[^/\s@]+@/g, '$1[REDACTED]@'],
  [/\b([A-Za-z_]*(?:TOKEN|SECRET|PASSWORD|API_KEY|ACCESS_KEY|PRIVATE_KEY)[A-Za-z0-9_]*\s*[=:]\s*)(?:"[^"]*"|'[^']*'|[^\s,;]+)/gi, '$1[REDACTED]'],
];

export function redactPublicText(text: string, hide?: (s: string) => string): string {
  let out = hide ? hide(text) : text;
  for (const [pattern, replacement] of SECRET_PATTERNS) {
    out = out.replace(pattern, replacement);
  }
  return out;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value !== '' ? value : undefined;
}

function sanitizeToolCall(raw: unknown, redact: (s: string) => string, limits: LeadProcessLimits): ToolCall | undefined {
  if (!isPlainRecord(raw)) return undefined;
  const category = typeof raw.category === 'string' && VALID_CATEGORIES.has(raw.category as ToolCategory)
    ? (raw.category as ToolCategory)
    : undefined;
  const name = nonEmptyString(raw.name);
  const title = nonEmptyString(raw.title);
  if (!category || !name || !title) return undefined;
  const input = nonEmptyString(raw.input);
  const paths = Array.isArray(raw.paths)
    ? raw.paths.filter((p): p is string => typeof p === 'string' && p !== '').slice(0, 16).map((p) => clipStr(redact(p), limits.maxTitleBytes))
    : [];
  return {
    category,
    name: clipStr(redact(name), 120),
    title: clipStr(redact(title), limits.maxTitleBytes),
    ...(input === undefined ? {} : { input: clipStr(redact(input), limits.maxInputBytes) }),
    ...(paths.length === 0 ? {} : { paths }),
  };
}

function stripPatchChanges(raw: unknown, redact: (s: string) => string, limits: LeadProcessLimits): FileChange[] | undefined {
  if (!Array.isArray(raw) || raw.length === 0) return undefined;
  const cleaned: FileChange[] = [];
  for (const entry of raw.slice(0, 32)) {
    if (!isPlainRecord(entry)) continue;
    const path = nonEmptyString(entry.path);
    if (!path) continue;
    const op = typeof entry.op === 'string' && VALID_FILE_OPS.has(entry.op as NonNullable<FileChange['op']>)
      ? (entry.op as NonNullable<FileChange['op']>)
      : undefined;
    cleaned.push({ path: clipStr(redact(path), limits.maxTitleBytes), ...(op ? { op } : {}) });
  }
  return cleaned.length > 0 ? cleaned : undefined;
}

// Strict whitelist & field validator for public Lead process events. Always builds a fresh object
// containing only verified public fields (strips extra fields, output bodies, patches, thinking, usage, quota).
export function sanitizePublicProcessEvent(
  raw: unknown,
  opts: { redact?: (s: string) => string; limits?: LeadProcessLimits } = {},
): NormalizedEvent | null {
  if (!isPlainRecord(raw) || typeof raw.kind !== 'string') return null;
  const limits = opts.limits ?? LEAD_PROCESS_LIMITS;
  const redact = opts.redact ?? ((s: string) => redactPublicText(s));
  switch (raw.kind) {
    case 'text': {
      const text = nonEmptyString(raw.text);
      if (!text) return null;
      const safe = clipStr(redact(text), limits.maxTextBytes);
      return safe ? { kind: 'text', text: safe } : null;
    }
    case 'tool.start': {
      const id = nonEmptyString(raw.id);
      const call = sanitizeToolCall(raw, redact, limits);
      return id && call ? { kind: 'tool.start', id: clipStr(id, 128), ...call } : null;
    }
    case 'tool.progress': {
      const id = nonEmptyString(raw.id);
      const name = nonEmptyString(raw.name);
      const text = nonEmptyString(raw.text);
      const elapsedSeconds = typeof raw.elapsedSeconds === 'number' && Number.isFinite(raw.elapsedSeconds) && raw.elapsedSeconds >= 0
        ? raw.elapsedSeconds
        : undefined;
      if (id === undefined && name === undefined && text === undefined && elapsedSeconds === undefined) return null;
      return {
        kind: 'tool.progress',
        ...(id === undefined ? {} : { id: clipStr(id, 128) }),
        ...(name === undefined ? {} : { name: clipStr(redact(name), 120) }),
        ...(text === undefined ? {} : { text: clipStr(redact(text), limits.maxProgressBytes) }),
        ...(elapsedSeconds === undefined ? {} : { elapsedSeconds }),
      };
    }
    case 'tool.end': {
      const id = nonEmptyString(raw.id);
      if (!id || typeof raw.isError !== 'boolean') return null;
      const call = raw.call === undefined ? undefined : sanitizeToolCall(raw.call, redact, limits);
      const exitCode = typeof raw.exitCode === 'number' && Number.isInteger(raw.exitCode) ? raw.exitCode : undefined;
      const reason = nonEmptyString(raw.reason);
      const changes = stripPatchChanges(raw.changes, redact, limits);
      return {
        kind: 'tool.end',
        id: clipStr(id, 128),
        isError: raw.isError,
        ...(call === undefined ? {} : { call }),
        ...(exitCode === undefined ? {} : { exitCode }),
        ...(reason === undefined ? {} : { reason: clipStr(redact(reason), limits.maxReasonBytes) }),
        ...(changes === undefined ? {} : { changes }),
      };
    }
    case 'diagnostic': {
      if (typeof raw.level !== 'string' || !VALID_DIAG_LEVELS.has(raw.level as DiagnosticLevel)) return null;
      if (typeof raw.message !== 'string') return null;
      const cause = typeof raw.cause === 'string' && VALID_CAUSES.has(raw.cause as ReadingError['kind'])
        ? (raw.cause as ReadingError['kind'])
        : undefined;
      const attempt = typeof raw.attempt === 'number' && Number.isSafeInteger(raw.attempt) && raw.attempt >= 0 ? raw.attempt : undefined;
      const maxRetries = typeof raw.maxRetries === 'number' && Number.isSafeInteger(raw.maxRetries) && raw.maxRetries >= 0 ? raw.maxRetries : undefined;
      return {
        kind: 'diagnostic',
        level: raw.level as DiagnosticLevel,
        message: clipStr(redact(raw.message), limits.maxReasonBytes),
        ...(cause === undefined ? {} : { cause }),
        ...(attempt === undefined ? {} : { attempt }),
        ...(maxRetries === undefined ? {} : { maxRetries }),
      };
    }
    case 'interrupted':
      return { kind: 'interrupted' };
    default:
      return null;
  }
}

export function sanitizeToolOutput(
  output: ToolOutput | undefined,
  opts: { redact?: (s: string) => string; limits?: LeadProcessLimits } = {},
): { output: ToolOutput; rawBytes: number } | undefined {
  if (!output || typeof output.text !== 'string' || output.text === '') return undefined;
  const limits = opts.limits ?? LEAD_PROCESS_LIMITS;
  const redact = opts.redact ?? ((s: string) => redactPublicText(s));
  const redacted = redact(output.text);
  const rawBytes = utf8ByteLength(redacted);
  const clipped = clipUtf8Text(redacted, limits.maxOutputBytes);
  return {
    rawBytes,
    output: {
      text: clipped.text,
      ...(output.executorTruncated ? { executorTruncated: true } : {}),
      ...(clipped.omittedBytes > 0 ? { omittedBytes: clipped.omittedBytes } : output.omittedBytes ? { omittedBytes: output.omittedBytes } : {}),
    },
  };
}

export interface SanitizedLeadEvent {
  event: NormalizedEvent;
  source: LeadProcessSource;
  channel?: TurnEventChannel;
  nativeOutput?: ToolOutput;
  outputBytes?: number;
}

export interface LeadPublicTracker {
  ingest(events: readonly NormalizedEvent[], rawLine?: Record<string, unknown>): SanitizedLeadEvent[];
  stats(): { nativeTools: number; tychoTools: number };
}

function rawResultHasTychoReceipt(rawLine: Record<string, unknown> | undefined, toolUseId: string): boolean {
  if (!rawLine || rawLine.type !== 'user') return false;
  const content = (rawLine.message as { content?: unknown } | undefined)?.content;
  if (!Array.isArray(content)) return false;
  for (const block of content) {
    if (!block || typeof block !== 'object') continue;
    const rec = block as { type?: unknown; tool_use_id?: unknown; content?: unknown };
    if (rec.type !== 'tool_result' || rec.tool_use_id !== toolUseId) continue;
    const inner = rec.content as { _meta?: Record<string, unknown> } | undefined;
    if (typeof inner?._meta?.[ROUTER_RECEIPT] === 'string') return true;
  }
  return false;
}

// Stateful per-turn filter for Harness stdout NormalizedEvents. Reliably separates Tycho MCP
// calls (which enter from Host-admitted `router_call`s) from native tools without guessing by name+time.
export function createLeadPublicTracker(options: {
  hide?: (text: string) => string;
  limits?: Partial<LeadProcessLimits>;
} = {}): LeadPublicTracker {
  const limits: LeadProcessLimits = { ...LEAD_PROCESS_LIMITS, ...options.limits };
  const redact = (text: string): string => redactPublicText(text, options.hide);
  const nativeTools = new Set<string>();
  const tychoTools = new Set<string>();

  return {
    stats: () => ({ nativeTools: nativeTools.size, tychoTools: tychoTools.size }),
    ingest(events, rawLine) {
      if (rawLine?.type === 'stream_event' && rawLine.channel === 'final_draft') return [];
      const out: SanitizedLeadEvent[] = [];
      for (const event of events) {
        if (event.kind === 'tool.start') {
          if (isTychoMcpToolName(event.name)) {
            addBoundedSet(tychoTools, event.id, limits.maxAuxEntries);
            continue;
          }
          addBoundedSet(nativeTools, event.id, limits.maxAuxEntries);
        } else if (event.kind === 'tool.progress') {
          if ((event.id && tychoTools.has(event.id)) || (event.name && isTychoMcpToolName(event.name))) continue;
        } else if (event.kind === 'tool.end') {
          if (tychoTools.has(event.id) || rawResultHasTychoReceipt(rawLine, event.id) || (event.call && isTychoMcpToolName(event.call.name))) {
            addBoundedSet(tychoTools, event.id, limits.maxAuxEntries);
            continue;
          }
        }
        const safe = sanitizePublicProcessEvent(event, { redact, limits });
        if (!safe) continue;
        if (event.kind === 'tool.end') {
          const outRes = sanitizeToolOutput(event.output, { redact, limits });
          out.push({
            event: safe,
            source: 'native',
            ...(outRes ? { nativeOutput: outRes.output, outputBytes: outRes.rawBytes } : {}),
          });
        } else {
          out.push({ event: safe, source: 'native' });
        }
      }
      return out;
    },
  };
}

export interface StoredProcessResult {
  output?: ToolOutput;
  reasonText?: string;
  bytes: number;
}

export interface BoundedResultCache {
  set(callId: string, output?: ToolOutput, reasonText?: string): void;
  get(callId: string): StoredProcessResult | undefined;
  isEvicted(callId: string): boolean;
  entries(): IterableIterator<[string, StoredProcessResult]>;
  size(): number;
  bytes(): number;
  evictedCount(): number;
}

// Byte- and count-bounded LRU cache for on-demand native tool outputs (shared by Host & Node).
export function createBoundedResultCache(limits: LeadProcessLimits): BoundedResultCache {
  const results = new Map<string, StoredProcessResult>();
  const evicted = new Set<string>();
  let totalBytes = 0;

  return {
    set(callId, output, reasonText) {
      const bytes = (output ? utf8ByteLength(output.text) : 0) + (reasonText ? utf8ByteLength(reasonText) : 0);
      if (bytes <= 0) return;
      const existing = results.get(callId);
      if (existing) {
        totalBytes -= existing.bytes;
        results.delete(callId);
      }
      while (
        results.size > 0
        && (totalBytes + bytes > limits.maxTurnResultsBytes || results.size >= limits.maxAuxEntries)
      ) {
        const oldestKey = results.keys().next().value;
        if (oldestKey === undefined) break;
        const oldest = results.get(oldestKey)!;
        totalBytes -= oldest.bytes;
        results.delete(oldestKey);
        addBoundedSet(evicted, oldestKey, limits.maxAuxEntries);
      }
      if (bytes <= limits.maxTurnResultsBytes) {
        evicted.delete(callId);
        results.set(callId, { ...(output ? { output } : {}), ...(reasonText ? { reasonText } : {}), bytes });
        totalBytes += bytes;
      } else {
        addBoundedSet(evicted, callId, limits.maxAuxEntries);
      }
    },
    get: (callId) => results.get(callId),
    isEvicted: (callId) => evicted.has(callId),
    entries: () => results.entries(),
    size: () => results.size,
    bytes: () => totalBytes,
    evictedCount: () => evicted.size,
  };
}

export interface BoundedEventRing<T extends { seq: number }> {
  push(item: T): void;
  replaceTail(item: T): boolean;
  addDropped(count: number): void;
  items(): readonly T[];
  sliceAfter(afterSeq?: number): T[];
  firstSeq(): number;
  dropped(): number;
  bytes(): number;
}

// Count- and byte-bounded FIFO ring buffer for per-turn process events (shared by Host & Node).
export function createBoundedEventRing<T extends { seq: number }>(limits: LeadProcessLimits): BoundedEventRing<T> {
  const events: T[] = [];
  let totalBytes = 0;
  let firstSeq = 0;
  let dropped = 0;

  return {
    push(item) {
      const size = utf8ByteLength(JSON.stringify(item));
      events.push(item);
      totalBytes += size;
      while (events.length > 1 && (events.length > limits.maxEventsPerTurn || totalBytes > limits.maxTurnBytes)) {
        const removed = events.shift()!;
        totalBytes = Math.max(0, totalBytes - utf8ByteLength(JSON.stringify(removed)));
        dropped += 1;
        firstSeq = events[0]!.seq;
      }
      if (events.length === 1 && dropped === 0) firstSeq = item.seq;
    },
    replaceTail(item) {
      if (events.length === 0) return false;
      const prev = events[events.length - 1]!;
      const prevBytes = utf8ByteLength(JSON.stringify(prev));
      const nextBytes = utf8ByteLength(JSON.stringify(item));
      events[events.length - 1] = item;
      totalBytes = Math.max(0, totalBytes - prevBytes) + nextBytes;
      while (events.length > 1 && totalBytes > limits.maxTurnBytes) {
        const removed = events.shift()!;
        totalBytes = Math.max(0, totalBytes - utf8ByteLength(JSON.stringify(removed)));
        dropped += 1;
        firstSeq = events[0]!.seq;
      }
      return true;
    },
    addDropped(count) {
      if (count > 0) dropped += count;
    },
    items: () => events,
    sliceAfter: (afterSeq) => (afterSeq === undefined ? [...events] : events.filter((item) => item.seq > afterSeq)),
    firstSeq: () => firstSeq,
    dropped: () => dropped,
    bytes: () => totalBytes,
  };
}

export interface ContiguousSeqPushResult<T> {
  ready: { seq: number; value: T }[];
  droppedGaps: number;
  cursor: number | undefined;
  hasGap: boolean;
}

export interface ContiguousSeqTracker<T> {
  push(
    items: readonly { seq: number; value: T }[],
    opts?: { firstSeq?: number; initialDropped?: number; flush?: boolean },
  ): ContiguousSeqPushResult<T>;
  cursor(): number | undefined;
  hasGap(): boolean;
  pendingCount(): number;
}

// Contiguous sequence reassembly tracker for remote Lead status batches (shared by Host poller & store).
// Holds out-of-order future sequences in a bounded map so recoverable gaps fill in exact order without
// advancing the poll cursor past missing items, while advancing past permanently evicted ranges (`firstSeq`)
// in O(pending log pending) without infinite refetch loops or misordering.
export function createContiguousSeqTracker<T>(options: { maxPending?: number } = {}): ContiguousSeqTracker<T> {
  const maxPending = Math.max(1, options.maxPending ?? LEAD_PROCESS_LIMITS.maxEventsPerTurn);
  let initialized = false;
  let nextExpected = 0;
  let contiguousSeq = -1;
  const pending = new Map<number, T>();

  const drain = (ready: { seq: number; value: T }[]): void => {
    while (pending.has(nextExpected)) {
      ready.push({ seq: nextExpected, value: pending.get(nextExpected)! });
      pending.delete(nextExpected);
      contiguousSeq = nextExpected;
      nextExpected += 1;
    }
  };

  return {
    cursor: () => (contiguousSeq >= 0 ? contiguousSeq : undefined),
    hasGap: () => pending.size > 0,
    pendingCount: () => pending.size,
    push(items, opts) {
      const ready: { seq: number; value: T }[] = [];
      let droppedGaps = 0;
      const valid = items.filter((item) => Number.isSafeInteger(item.seq) && item.seq >= 0);
      const validFirst = opts?.firstSeq !== undefined && Number.isSafeInteger(opts.firstSeq) && opts.firstSeq >= 0
        ? opts.firstSeq
        : undefined;

      if (!initialized) {
        if (validFirst !== undefined) {
          nextExpected = validFirst;
          contiguousSeq = validFirst - 1;
          initialized = true;
        } else if (valid.length > 0) {
          let minSeq = valid[0]!.seq;
          for (const each of valid) if (each.seq < minSeq) minSeq = each.seq;
          nextExpected = minSeq;
          contiguousSeq = minSeq - 1;
          initialized = true;
        }
        if (initialized && opts?.initialDropped !== undefined && Number.isSafeInteger(opts.initialDropped) && opts.initialDropped > 0) {
          droppedGaps += opts.initialDropped;
        }
      }

      if (initialized) {
        for (const item of valid) {
          if (item.seq < nextExpected || pending.has(item.seq)) continue;
          pending.set(item.seq, item.value);
        }
        drain(ready);

        // Mid-stream eviction: Node's oldest retained seq moved past `nextExpected`, proving the gap is permanent.
        if (validFirst !== undefined && validFirst > nextExpected) {
          const below = [...pending.keys()].filter((seq) => seq < validFirst).sort((a, b) => a - b);
          for (const seq of below) {
            if (seq > nextExpected) droppedGaps += seq - nextExpected;
            ready.push({ seq, value: pending.get(seq)! });
            pending.delete(seq);
            contiguousSeq = seq;
            nextExpected = seq + 1;
          }
          if (validFirst > nextExpected) {
            droppedGaps += validFirst - nextExpected;
            contiguousSeq = validFirst - 1;
            nextExpected = validFirst;
          }
          drain(ready);
        }

        // Hard memory bound: if an adversarial/buggy source withholds a seq forever, advance past the oldest gap.
        while (pending.size > maxPending) {
          let minPending = Infinity;
          for (const seq of pending.keys()) if (seq < minPending) minPending = seq;
          if (!Number.isFinite(minPending)) break;
          if (minPending > nextExpected) droppedGaps += minPending - nextExpected;
          nextExpected = minPending;
          drain(ready);
        }

        // Terminal flush: turn settled with unrecoverable gaps; mark missing gaps dropped and release held items in order.
        if (opts?.flush && pending.size > 0) {
          const rest = [...pending.keys()].sort((a, b) => a - b);
          for (const seq of rest) {
            if (seq > nextExpected) droppedGaps += seq - nextExpected;
            ready.push({ seq, value: pending.get(seq)! });
            pending.delete(seq);
            contiguousSeq = seq;
            nextExpected = seq + 1;
          }
        }
      }

      return {
        ready,
        droppedGaps,
        cursor: contiguousSeq >= 0 ? contiguousSeq : undefined,
        hasGap: pending.size > 0,
      };
    },
  };
}

export interface NodeTurnProcessEventItem {
  seq: number;
  event: NormalizedEvent;
  has_output?: true;
  output_bytes?: number;
}

export interface NodeTurnProcessBuffer {
  ingest(parsed: readonly NormalizedEvent[], rawLine?: Record<string, unknown>): void;
  sliceAfter(eventAfter?: number): { events: NodeTurnProcessEventItem[]; firstSeq: number; dropped: number };
  readOutput(turnId: string, callId: string): {
    turn_id: string;
    call_id: string;
    found: boolean;
    reason?: 'not_found' | 'evicted' | 'no_output';
    output?: ToolOutput;
    reason_text?: string;
  };
  stats(): {
    events: number;
    eventBytes: number;
    outputs: number;
    outputsBytes: number;
    evictedOutputs: number;
    trackedNativeTools: number;
    trackedTychoTools: number;
  };
}

// Bounded per-turn buffer used on remote Nodes (`node/lead-turn.ts`): keeps public process
// events (never hidden reasoning or tool output bodies) for incremental `lead_turn_status`
// polling, and caches bounded redacted native tool outputs separately for on-demand `lead_turn_output`.
export function createNodeTurnProcessBuffer(options: {
  hide?: (text: string) => string;
  limits?: Partial<LeadProcessLimits>;
} = {}): NodeTurnProcessBuffer {
  const limits: LeadProcessLimits = { ...LEAD_PROCESS_LIMITS, ...options.limits };
  const tracker = createLeadPublicTracker({ ...(options.hide ? { hide: options.hide } : {}), limits });
  const ring = createBoundedEventRing<NodeTurnProcessEventItem>(limits);
  const outputs = createBoundedResultCache(limits);
  let nextSeq = 0;
  let lastTailWasStreamDelta = false;

  return {
    ingest(parsed, rawLine) {
      const isStreamEvent = rawLine?.type === 'stream_event';
      for (const item of tracker.ingest(parsed, rawLine)) {
        if (item.channel === 'final_draft') continue;
        if (isStreamEvent && item.event.kind === 'text' && lastTailWasStreamDelta) {
          const tail = ring.items().at(-1);
          if (tail && tail.event.kind === 'text') {
            const combined = clipUtf8Text(tail.event.text + item.event.text, limits.maxTextBytes).text;
            ring.replaceTail({ ...tail, event: { kind: 'text', text: combined } });
            continue;
          }
        }
        const seq = nextSeq;
        nextSeq += 1;
        if (item.event.kind === 'tool.end' && item.nativeOutput) {
          outputs.set(item.event.id, item.nativeOutput, item.event.reason);
        }
        ring.push({
          seq,
          event: item.event,
          ...(item.nativeOutput ? { has_output: true as const } : {}),
          ...(item.outputBytes !== undefined ? { output_bytes: item.outputBytes } : {}),
        });
        lastTailWasStreamDelta = isStreamEvent && item.event.kind === 'text';
      }
    },

    sliceAfter(eventAfter) {
      return { events: ring.sliceAfter(eventAfter), firstSeq: ring.firstSeq(), dropped: ring.dropped() };
    },

    readOutput(turnId, callId) {
      const found = outputs.get(callId);
      if (found) {
        return {
          turn_id: turnId,
          call_id: callId,
          found: true,
          ...(found.output ? { output: found.output } : {}),
          ...(found.reasonText ? { reason_text: found.reasonText } : {}),
        };
      }
      return {
        turn_id: turnId,
        call_id: callId,
        found: false,
        reason: outputs.isEvicted(callId) ? 'evicted' : 'not_found',
      };
    },

    stats() {
      const tr = tracker.stats();
      return {
        events: ring.items().length,
        eventBytes: ring.bytes(),
        outputs: outputs.size(),
        outputsBytes: outputs.bytes(),
        evictedOutputs: outputs.evictedCount(),
        trackedNativeTools: tr.nativeTools,
        trackedTychoTools: tr.tychoTools,
      };
    },
  };
}
