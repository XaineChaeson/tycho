// Shared Server-Sent Events (SSE) wire contract between `service/http.ts` (`Stream.publish`)
// and `console/src/lib/live.ts` (`EventSource`). Compile-time typed with zero runtime deps.
import type { NormalizedEvent } from '../adapter-types.ts';

export interface SseDeltaPayload {
  message_id: string;
  text: string;
  reply_to?: string;
  project_id?: string | null;
  segment_id?: string | null;
  lead_id?: string | null;
}

export interface SseTaskPayload {
  id: string;
  state: string;
}

export interface SseRunEventPayload {
  run_id: string;
  index: number;
  event: NormalizedEvent;
}

export interface SseChangedPayload {
  // Currently an empty signal; clients coalesce bursts and invalidate active queries.
  readonly domain?: string;
}

export interface SseEventMap {
  changed: SseChangedPayload;
  ping: Record<string, never>;
  delta: SseDeltaPayload;
  message: unknown;
  task: SseTaskPayload;
  run_event: SseRunEventPayload;
}

export type SseEventName = keyof SseEventMap;
