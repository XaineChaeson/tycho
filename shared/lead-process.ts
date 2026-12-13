// Pure shared contract & sanitization for ordered Harness public process events on Lead turns.
// Shared across Host (`service/`), Node (`node/`), and Console (`console/`) with zero runtime deps.
// Only authorized public facts enter this stream: never hidden reasoning (`thinking`), raw logs,
// system prompts, credentials, or tool output bodies (native tool outputs stay behind on-demand reads).
import type { FileChange, NormalizedEvent, ToolCall, ToolOutput } from './adapter-types.ts';
import { t } from './i18n.ts';
import { ROUTER_RECEIPT } from './trajectory.ts';

export type LeadProcessSource = 'native' | 'tycho';

export interface LeadProcessEvent {
  seq: number;
  event: NormalizedEvent;
  source?: LeadProcessSource;
  has_output?: true;
  output_bytes?: number;
}

export interface LeadProcessSummary {
  count: number;
  tool_count: number;
  available: boolean;
}

export interface LeadProcessSnapshot {
  message_id: string;
  turn_message_id: string;
  available: boolean;
  persisted: boolean;
  reason?: 'history_missing' | 'evicted' | 'unsupported';
  first_seq: number;
  next_seq: number;
  dropped: number;
  ended: boolean;
  final_reply_present: boolean;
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
  endedTtlMs: 30 * 60_000,
};

const TYCHO_MCP_PREFIX = /^mcp__?tycho__?/i;
const UTF8_ENCODER = new TextEncoder();
const UTF8_DECODER = new TextDecoder();

export function isTychoMcpToolName(name: string): boolean {
  return TYCHO_MCP_PREFIX.test(name.trim());
}

export function stripTychoMcpPrefix(name: string): string {
  return name.trim().replace(TYCHO_MCP_PREFIX, '');
}

export function utf8ByteLength(text: string): number {
  return UTF8_ENCODER.encode(text).byteLength;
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

export interface SanitizedLeadEvent {
  event: NormalizedEvent;
  source: LeadProcessSource;
  nativeOutput?: ToolOutput;
  outputBytes?: number;
}

export interface LeadPublicTracker {
  ingest(events: readonly NormalizedEvent[], rawLine?: Record<string, unknown>): SanitizedLeadEvent[];
  isNativeTool(id: string): boolean;
  isTychoTool(id: string): boolean;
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

function sanitizeToolCall(call: ToolCall, redact: (s: string) => string, limits: LeadProcessLimits): ToolCall {
  return {
    category: call.category,
    name: clipStr(redact(call.name), 120),
    title: clipStr(redact(call.title), limits.maxTitleBytes),
    ...(call.input === undefined ? {} : { input: clipStr(redact(call.input), limits.maxInputBytes) }),
    ...(call.paths === undefined ? {} : { paths: call.paths.slice(0, 16).map((p) => clipStr(redact(p), limits.maxTitleBytes)) }),
  };
}

function stripPatchChanges(changes: readonly FileChange[] | undefined, redact: (s: string) => string, limits: LeadProcessLimits): FileChange[] | undefined {
  if (!changes || changes.length === 0) return undefined;
  return changes.slice(0, 32).map((c) => ({
    path: clipStr(redact(c.path), limits.maxTitleBytes),
    ...(c.op === undefined ? {} : { op: c.op }),
  }));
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
    isNativeTool: (id) => nativeTools.has(id),
    isTychoTool: (id) => tychoTools.has(id),
    ingest(events, rawLine) {
      const out: SanitizedLeadEvent[] = [];
      for (const event of events) {
        switch (event.kind) {
          // Never collect hidden reasoning, accounting frames, adapter truncations, or redundant turn.end.
          case 'thinking':
          case 'usage':
          case 'quota':
          case 'truncated':
          case 'turn.end':
            break;
          case 'text': {
            if (event.text === '') break;
            const text = clipStr(redact(event.text), limits.maxTextBytes);
            if (text !== '') out.push({ event: { kind: 'text', text }, source: 'native' });
            break;
          }
          case 'tool.start': {
            if (isTychoMcpToolName(event.name)) {
              tychoTools.add(event.id);
              break;
            }
            nativeTools.add(event.id);
            const { kind: _k, id, ...call } = event;
            out.push({
              event: { kind: 'tool.start', id, ...sanitizeToolCall(call, redact, limits) },
              source: 'native',
            });
            break;
          }
          case 'tool.progress': {
            if ((event.id && tychoTools.has(event.id)) || (event.name && isTychoMcpToolName(event.name))) break;
            const name = event.name === undefined ? undefined : clipStr(redact(event.name), 120);
            const text = event.text === undefined ? undefined : clipStr(redact(event.text), limits.maxProgressBytes);
            const elapsedSeconds = typeof event.elapsedSeconds === 'number' && Number.isFinite(event.elapsedSeconds) && event.elapsedSeconds >= 0
              ? event.elapsedSeconds
              : undefined;
            if (event.id === undefined && name === undefined && text === undefined && elapsedSeconds === undefined) break;
            out.push({
              event: {
                kind: 'tool.progress',
                ...(event.id === undefined ? {} : { id: event.id }),
                ...(name === undefined ? {} : { name }),
                ...(text === undefined ? {} : { text }),
                ...(elapsedSeconds === undefined ? {} : { elapsedSeconds }),
              },
              source: 'native',
            });
            break;
          }
          case 'tool.end': {
            if (tychoTools.has(event.id) || rawResultHasTychoReceipt(rawLine, event.id)) {
              tychoTools.add(event.id);
              break;
            }
            if (event.call && isTychoMcpToolName(event.call.name)) {
              tychoTools.add(event.id);
              break;
            }
            // Strip output body from broadcast event; keep bounded redacted output for on-demand reads only.
            let nativeOutput: ToolOutput | undefined;
            let outputBytes: number | undefined;
            if (event.output && event.output.text !== '') {
              const redacted = redact(event.output.text);
              outputBytes = utf8ByteLength(redacted);
              const clipped = clipUtf8Text(redacted, limits.maxOutputBytes);
              nativeOutput = {
                text: clipped.text,
                ...(event.output.executorTruncated ? { executorTruncated: true } : {}),
                ...(clipped.omittedBytes > 0 ? { omittedBytes: clipped.omittedBytes } : event.output.omittedBytes ? { omittedBytes: event.output.omittedBytes } : {}),
              };
            }
            const reason = event.reason === undefined ? undefined : clipStr(redact(event.reason), limits.maxReasonBytes);
            const call = event.call ? sanitizeToolCall(event.call, redact, limits) : undefined;
            const changes = stripPatchChanges(event.changes, redact, limits);
            out.push({
              event: {
                kind: 'tool.end',
                id: event.id,
                isError: event.isError,
                ...(call === undefined ? {} : { call }),
                ...(event.exitCode === undefined ? {} : { exitCode: event.exitCode }),
                ...(reason === undefined ? {} : { reason }),
                ...(changes === undefined ? {} : { changes }),
              },
              source: 'native',
              ...(nativeOutput === undefined ? {} : { nativeOutput, outputBytes }),
            });
            break;
          }
          case 'diagnostic': {
            const message = clipStr(redact(event.message), limits.maxReasonBytes);
            out.push({
              event: {
                kind: 'diagnostic',
                level: event.level,
                message,
                ...(event.cause === undefined ? {} : { cause: event.cause }),
                ...(event.attempt === undefined ? {} : { attempt: event.attempt }),
                ...(event.maxRetries === undefined ? {} : { maxRetries: event.maxRetries }),
              },
              source: 'native',
            });
            break;
          }
          case 'interrupted':
            out.push({ event: { kind: 'interrupted' }, source: 'native' });
            break;
        }
      }
      return out;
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
  const events: NodeTurnProcessEventItem[] = [];
  const outputs = new Map<string, { output?: ToolOutput; reasonText?: string; bytes: number }>();
  const evictedOutputs = new Set<string>();
  let eventBytes = 0;
  let outputsBytes = 0;
  let firstSeq = 0;
  let nextSeq = 0;
  let dropped = 0;

  return {
    ingest(parsed, rawLine) {
      for (const item of tracker.ingest(parsed, rawLine)) {
        const seq = nextSeq;
        nextSeq += 1;
        if (item.event.kind === 'tool.end' && item.nativeOutput) {
          const bytes = utf8ByteLength(item.nativeOutput.text) + (item.event.reason ? utf8ByteLength(item.event.reason) : 0);
          const prev = outputs.get(item.event.id);
          if (prev) {
            outputsBytes -= prev.bytes;
            outputs.delete(item.event.id);
          }
          while (outputsBytes + bytes > limits.maxTurnResultsBytes && outputs.size > 0) {
            const oldestKey = outputs.keys().next().value;
            if (oldestKey === undefined) break;
            const oldest = outputs.get(oldestKey)!;
            outputsBytes -= oldest.bytes;
            outputs.delete(oldestKey);
            evictedOutputs.add(oldestKey);
          }
          if (bytes <= limits.maxTurnResultsBytes) {
            outputs.set(item.event.id, {
              output: item.nativeOutput,
              ...(item.event.reason ? { reasonText: item.event.reason } : {}),
              bytes,
            });
            outputsBytes += bytes;
          } else {
            evictedOutputs.add(item.event.id);
          }
        }
        const wire: NodeTurnProcessEventItem = {
          seq,
          event: item.event,
          ...(item.nativeOutput ? { has_output: true as const } : {}),
          ...(item.outputBytes !== undefined ? { output_bytes: item.outputBytes } : {}),
        };
        const size = utf8ByteLength(JSON.stringify(wire));
        events.push(wire);
        eventBytes += size;
        while (events.length > 1 && (events.length > limits.maxEventsPerTurn || eventBytes > limits.maxTurnBytes)) {
          const removed = events.shift()!;
          eventBytes = Math.max(0, eventBytes - utf8ByteLength(JSON.stringify(removed)));
          dropped += 1;
          firstSeq = events[0]!.seq;
        }
        if (events.length === 1 && dropped === 0) firstSeq = wire.seq;
      }
    },

    sliceAfter(eventAfter) {
      const sliced = eventAfter === undefined
        ? [...events]
        : events.filter((item) => item.seq > eventAfter);
      return { events: sliced, firstSeq, dropped };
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
        reason: evictedOutputs.has(callId) ? 'evicted' : 'not_found',
      };
    },
  };
}
