// Only the turn's tool frames enter this projection. Prose follows the message stream.
import { routerStepCall, ROUTER_CALL_RESULT_TEXT, type RouterCallTrace } from '@shared/trajectory.ts';
import type { NormalizedEvent } from './types';
import { projectSite } from './timeline';

export function appendRouterStep(previous: { events: readonly NormalizedEvent[]; count: number } | undefined,
  snapshot: number | undefined, event: NormalizedEvent, count?: number) {
  const events = previous?.events ?? [];
  const unseen = event.kind === 'tool.start' && !events.some(e => 'id' in e && e.id === event.id);
  const known = Math.max(snapshot ?? 0, previous?.count ?? 0);
  return { events: [...events, event].slice(-64), count: Math.max(known, count ?? known + Number(unseen)) };
}

// Unwrap only a plain MCP text response. Keep clipped, multi-part and extended records intact.
function resultText(raw: string): string {
  try {
    const envelope = JSON.parse(raw);
    const part = envelope?.content?.[0];
    if (Object.keys(envelope).length === 1 && Array.isArray(envelope.content) && envelope.content.length === 1
      && part?.type === 'text' && typeof part.text === 'string' && Object.keys(part).length === 2) return part.text;
  } catch { /* Plain text and byte-limited records need no decoding. */ }
  return raw;
}

// Successive reads can confirm a receipt, but a tool finishes only once.
export function mergeCall(previous: RouterCallTrace | undefined, call: RouterCallTrace): RouterCallTrace {
  if (!previous || previous.id !== call.id) return call;
  const best = previous.result_state ? previous : call;
  const other = best === previous ? call : previous;
  const same = best.result_state === other.result_state;
  return { ...best, request: best.request ?? other.request,
    result: best.result ?? (same ? other.result : null), finished_at: best.finished_at ?? (same ? other.finished_at : null),
    receipt_confirmed: best.receipt_confirmed || other.receipt_confirmed,
    committed: best.committed?.length ? best.committed : other.committed };
}

export function projectRouterSteps(live: readonly NormalizedEvent[], calls: readonly RouterCallTrace[], ended: boolean,
  finished?: ReadonlyMap<string, boolean>) {
  const saved = new Map<string, RouterCallTrace>();
  for (const call of calls) saved.set(call.id, mergeCall(saved.get(call.id), call));
  const events: Extract<NormalizedEvent, { kind: 'tool.start' | 'tool.end' }>[] = [];
  for (const call of saved.values()) {
    events.push({ kind: 'tool.start', id: call.id, ...routerStepCall(call) });
    if (call.result_state) events.push({
      kind: 'tool.end', id: call.id, isError: call.result_state !== 'returned',
      ...(call.result === null ? {} : { output: { text: resultText(call.result) } }),
      ...(call.result_state === 'returned' ? {} : { reason: ROUTER_CALL_RESULT_TEXT[call.result_state] }),
    });
  }
  // A page can precede a live end, but only a committed end supplies the result.
  for (const event of live) {
    if (event.kind !== 'tool.start' && event.kind !== 'tool.end') continue;
    const call = saved.get(event.id);
    if (event.kind === 'tool.start' || !call?.result_state) events.push(event);
  }
  // A closed page has no result to contribute, even if it already proved the call ended.
  if (finished?.size) for (let i = events.length - 1; i >= 0; i--) {
    const event = events[i]!;
    if (event.kind !== 'tool.start' || saved.get(event.id)?.result_state) continue;
    const isError = finished.get(event.id);
    if (isError !== undefined) events.push({ kind: 'tool.end', id: event.id, isError });
  }
  // The server pages by monotonically increasing call ID, including concurrent calls.
  events.sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
  const site = projectSite(events, ended);
  const tools = site.rows.flatMap(row => row.kind === 'tool' ? [row] : row.kind === 'group' ? row.tools : []);
  for (const row of tools) {
    const call = saved.get(row.id);
    if (call?.result_state === 'returned' && call.result === null) row.outputMissing = true;
    if (!call?.finished_at) continue;
    const duration = Date.parse(call.finished_at) - Date.parse(call.started_at);
    if (Number.isFinite(duration) && duration >= 0) row.durationMs = duration;
  }
  return { site, tools, saved };
}
