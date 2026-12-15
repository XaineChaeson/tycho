// Shared stream-json parsing and framing helpers for both Local Leads (`service/session-host.ts`)
// and Remote Leads (`node/lead-turn.ts`). Single source of truth for context token sizing,
// adapter-based usage/quota/cause extraction, and stdin user/steer lines.
import type { Usage, NormalizedEvent } from './types.ts';

export const INCOMPLETE_REPLY = '未收到完整答复，结果待核实';

export type LeadUserContentBlock =
  | { type: 'text'; text: string }
  | { type: 'image'; source: { type: 'base64'; media_type: string; data: string } };

export function leadContextSize(usage: unknown): number | undefined {
  if (usage === null || typeof usage !== 'object') return undefined;
  const { input_tokens: fresh, cache_creation_input_tokens: written, cache_read_input_tokens: read } = usage as Record<string, unknown>;
  const parts = [fresh, written, read].map((each) => (typeof each === 'number' && Number.isFinite(each) ? each : 0));
  return typeof fresh === 'number' && Number.isFinite(fresh) ? parts.reduce((sum, each) => sum + each, 0) : undefined;
}

export const leadCauseOf = (events: readonly NormalizedEvent[], cause: string): boolean =>
  events.some((event) => event.kind === 'diagnostic' && event.cause === cause);

export function leadQuotaFigures(events: readonly NormalizedEvent[]): { window: string; used: number; resetsAt: string | null }[] {
  return events.flatMap((each) => (each.kind === 'quota' ? [{ window: each.window, used: each.used, resetsAt: each.resetsAt }] : []));
}

export function leadTurnUsage(events: readonly NormalizedEvent[]): Usage[] {
  return events.flatMap((each) => (each.kind === 'usage' ? each.usage : []));
}

export const leadUserLine = (content: string | readonly LeadUserContentBlock[]): string =>
  `${JSON.stringify({
    type: 'user',
    session_id: '',
    message: {
      role: 'user',
      content: typeof content === 'string' ? [{ type: 'text', text: content }] : content,
    },
    parent_tool_use_id: null,
  })}\n`;

export function leadExchangeAuditText(input: string | readonly LeadUserContentBlock[]): string {
  if (typeof input === 'string') return input;
  const parts: string[] = [];
  let imageCount = 0;
  for (const block of input) {
    if (block.type === 'text') parts.push(block.text);
    else if (block.type === 'image') imageCount += 1;
  }
  if (imageCount > 0) parts.push(`[附带 ${imageCount} 张图片，已作为多模态视觉输入发送]`);
  return parts.join('\n');
}

export const leadSteerLine = (id: string, text: string): string =>
  `${JSON.stringify({ type: 'control_request', request_id: id, request: { subtype: 'steer', text } })}\n`;
