// Shared Server-Sent Events (SSE) wire contract between `service/http.ts` (`Stream.publish`)
// and `console/src/lib/live.ts` (`EventSource`). Compile-time typed with zero runtime deps.
import type { NormalizedEvent } from '../adapter-types.ts';

export interface SseDeltaPayload {
  attempt_seq?: number;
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
  // The change domain(s) the commit touched, as a comma-separated tag for older clients and
  // as the same list for new ones. Absent means "every domain": a client reads everything
  // again. `project_id`/`lead_id` narrow that read when every change of the window shares
  // one scope; null means the window reached several scopes (or none it can name).
  readonly domain?: string;
  readonly domains?: string[];
  readonly project_id?: string | null;
  readonly lead_id?: string | null;
}

// One step of the Router's turn, live: public process events (`text`, `tool.start`,
// `tool.progress`, `tool.end`, `diagnostic`, `interrupted`, `truncated`) in monotonic
// Host `seq` order. Native tool result bodies are never broadcast over SSE; they are
// read on demand by reference. Optional fields keep older Console clients compatible.
export interface SseRouterStepPayload {
  message_id: string;
  project_id: string;
  lead_id: string | null;
  event: NormalizedEvent;
  turn_count?: number;
  seq?: number;
  attempt_seq?: number;
  coalesced?: true;
  source?: 'native' | 'tycho';
  has_output?: boolean;
  output_bytes?: number;
}

export interface SseEventMap {
  changed: SseChangedPayload;
  ping: Record<string, never>;
  delta: SseDeltaPayload;
  message: unknown;
  task: SseTaskPayload;
  run_event: SseRunEventPayload;
  router_step: SseRouterStepPayload;
}

export type SseEventName = keyof SseEventMap;
