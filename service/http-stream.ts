import type { SseChangedPayload, SseEventMap, SseEventName } from '../shared/contracts/sse.ts';
import type { ServerResponse } from 'node:http';

const MAX_STREAM_BUFFER_BYTES = 1024 * 1024;
const KEEPALIVE_MS = 15_000;

export interface Stream {
  publish<K extends SseEventName>(event: K, data: SseEventMap[K]): void;
  // A stream opened under a login ends with it; `owner` is what detach() finds it by.
  attach(response: ServerResponse, owner?: string, runs?: readonly string[], valid?: () => boolean): void;
  detach(owner: string): void;
  readonly size: number;
  close(): void;
}

const CHANGED_COALESCE_MS = 200;

export function createStream({
  keepaliveMs = KEEPALIVE_MS,
  changedCoalesceMs = CHANGED_COALESCE_MS,
}: { keepaliveMs?: number; changedCoalesceMs?: number } = {}): Stream {
  const clients = new Map<ServerResponse, { owner: string | undefined; runs: Set<string>; valid?: () => boolean }>();
  let changedTimer: ReturnType<typeof setTimeout> | undefined;
  // What the coalescing window has heard so far. The domains are a union; the scope survives
  // only while every signal names the same project and lead. A signal that names neither is
  // "unknown", and the frame goes out without narrowing anything.
  let pendingDomains: Set<string> | undefined;
  let pendingDomainWildcard = false;
  let pendingScopes = new Set<string>();
  let pendingScopeWildcard = false;

  function resetPendingChanged(): void {
    pendingDomains = undefined;
    pendingDomainWildcard = false;
    pendingScopes = new Set();
    pendingScopeWildcard = false;
  }

  function absorbChanged(payload: SseChangedPayload): void {
    const domains = payload.domains ?? (payload.domain ? payload.domain.split(',').map((part) => part.trim().toLowerCase()).filter(Boolean) : []);
    if (domains.length === 0) pendingDomainWildcard = true;
    else {
      pendingDomains ??= new Set();
      for (const domain of domains) pendingDomains.add(domain);
    }
    if (payload.project_id === undefined || payload.project_id === null) pendingScopeWildcard = true;
    else pendingScopes.add(JSON.stringify([payload.project_id, payload.lead_id ?? null]));
  }

  function pendingChangedFrame(): string {
    const frame: { domains?: string[]; domain?: string; project_id?: string | null; lead_id?: string | null } = {};
    if (!pendingDomainWildcard && pendingDomains !== undefined && pendingDomains.size > 0) {
      const domains = [...pendingDomains];
      Object.assign(frame, { domains, domain: domains.join(',') });
    }
    if (!pendingScopeWildcard && pendingScopes.size === 1) {
      const [projectId, leadId] = JSON.parse([...pendingScopes][0]!) as [string, string | null];
      Object.assign(frame, { project_id: projectId, lead_id: leadId });
    }
    return `event: changed\ndata: ${JSON.stringify(frame)}\n\n`;
  }

  // Whatever a slow reader has not taken stays in this process. Cut off, it reads the
  // snapshot again when it reconnects, which is the same as having missed an event.
  function send(client: ServerResponse, frame: string): void {
    client.write(frame);
    if (client.writableLength <= MAX_STREAM_BUFFER_BYTES) return;
    clients.delete(client);
    client.destroy();
  }

  function broadcast(frame: string, runId?: string): void {
    for (const [client, subscription] of clients) {
      if (runId !== undefined && !subscription.runs.has(runId)) continue;
      send(client, frame);
    }
  }

  function flushChanged(): void {
    changedTimer = undefined;
    if (clients.size === 0) {
      resetPendingChanged();
      return;
    }
    const frame = pendingChangedFrame();
    resetPendingChanged();
    broadcast(frame);
  }

  function heartbeat(): void {
    for (const [client, subscription] of clients) {
      if (subscription.valid && !subscription.valid()) {
        clients.delete(client);
        client.end();
      } else send(client, ': keepalive\n\nevent: ping\ndata: {}\n\n');
    }
  }
  const keepalive = setInterval(heartbeat, keepaliveMs);
  keepalive.unref();

  return {
    get size() {
      return clients.size;
    },
    publish(event, data) {
      // Fixed-window coalescing for invalidation-only `changed` signals: a rapid burst of
      // ledger writes collapses into one frame per window, with the domains unioned and the
      // scope kept only while every signal names the same one. Live `message`, `delta`, `task`,
      // `run_event` and `router_step` frames are never delayed.
      if (event === 'changed') {
        if (clients.size === 0) return;
        absorbChanged(data as SseChangedPayload);
        if (changedCoalesceMs > 0) {
          if (changedTimer === undefined) {
            changedTimer = setTimeout(flushChanged, changedCoalesceMs);
            changedTimer.unref?.();
          }
          return;
        }
        flushChanged();
        return;
      }
      const frame = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
      broadcast(frame, event === 'run_event' ? (data as { run_id: string }).run_id : undefined);
    },
    attach(response, owner, runs = [], valid) {
      response.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-store',
        Connection: 'keep-alive',
        // For the gateway's reverse proxy: nginx holds a response back until its buffer
        // fills unless the response itself says not to.
        'X-Accel-Buffering': 'no',
      });
      response.write(': connected\n\n');
      clients.set(response, { owner, runs: new Set(runs), valid });
      response.on('close', () => clients.delete(response));
    },
    detach(owner) {
      for (const [client, subscription] of clients) {
        if (subscription.owner !== owner) continue;
        clients.delete(client);
        client.end();
      }
    },
    close() {
      clearInterval(keepalive);
      if (changedTimer !== undefined) {
        clearTimeout(changedTimer);
        changedTimer = undefined;
      }
      for (const client of clients.keys()) client.end();
      clients.clear();
    },
  };
}
