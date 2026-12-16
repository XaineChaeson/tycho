import type { NodeFacts, NodeIsolationCapabilitiesReport, NodeJoinAnswer, NodeJoinRequest, NodePoolJoin } from '../shared/node-protocol.ts';
import { NODE_HOLD_HEADER, NODE_POLL_MARGIN_MS, NODE_PROTOCOL } from '../shared/node-protocol.ts';

// How long a request may take to be answered. Not a setting: the client runs on another
// machine and has no configuration of its own, and these are the client's own patience,
// not behaviour the owner tunes. How long a poll is held is the host's (NODE_HOLD_HEADER).
export const DEFAULT_REQUEST_MS = 60_000;

export class NodeHttpError extends Error {
  override name = 'NodeHttpError';
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

// A request ends by itself after `ms`, or after the limit it is given again, and a stop
// ends it at once. The timer does not keep this process alive: a client that has been told
// to stop has to be able to leave.
function within(ms: number, signal?: AbortSignal): { signal: AbortSignal; done(): void; again(ms: number): void } {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const arm = (limit: number): void => {
    clearTimeout(timer);
    timer = setTimeout(() => controller.abort(new Error(`请求超过 ${limit} 毫秒没有回答`)), limit);
    timer.unref?.();
  };
  arm(ms);
  return {
    signal: signal === undefined ? controller.signal : AbortSignal.any([controller.signal, signal]),
    done: () => clearTimeout(timer),
    again: arm,
  };
}

// The hold a poll's answer says the host is keeping it for, when it says one.
function holdOf(response: Response): number | undefined {
  const said = response.headers.get(NODE_HOLD_HEADER);
  const hold = said === null ? Number.NaN : Number(said);
  return Number.isSafeInteger(hold) && hold >= 0 ? hold : undefined;
}

// The join itself, which needs no token: the six digits point at the request, and the
// secret the machine kept is what exchanges for one (docs/design/nodes.md §9). It is one
// function so that `tycho node join` and a test reach the host the same way.
export async function joinHost(options: {
  origin: string;
  facts: NodeFacts;
  claim?: { secret: string };
  // The other way in (nodes.md §1.3): a one-time material and the secret this machine made
  // for it, in place of the six digits.
  invite?: { material: string; secret: string };
  // Pool enrollment (docs/design/node-pools.md): pool-scoped token + idempotent claim secret.
  pool_join?: NodePoolJoin;
  // Optional v7 execution isolation self-report and startup probe proof.
  isolation?: NodeIsolationCapabilitiesReport;
  fetch?: typeof globalThis.fetch;
}): Promise<NodeJoinAnswer> {
  const doFetch = options.fetch ?? globalThis.fetch;

  const response = await doFetch(`${options.origin.replace(/\/+$/, '')}/api/node/join`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      protocol: NODE_PROTOCOL, facts: options.facts,
      ...(options.claim === undefined ? {} : { claim: options.claim }),
      ...(options.invite === undefined ? {} : { invite: options.invite }),
      ...(options.pool_join === undefined ? {} : { pool_join: options.pool_join }),
      ...(options.isolation === undefined ? {} : { isolation: options.isolation }),
    } satisfies NodeJoinRequest),
    signal: within(DEFAULT_REQUEST_MS).signal,
  });
  const text = await response.text();
  const answer = (text ? JSON.parse(text) : {}) as NodeJoinAnswer & { error?: string };
  if (!response.ok) throw new NodeHttpError(response.status, answer.error ?? `加入失败：主机回答 ${response.status}`);
  return answer;
}

export function createClientTransport(options: { origin: string; token: string; fetch?: typeof globalThis.fetch }) {
  const doFetch = options.fetch ?? globalThis.fetch;
  const base = options.origin.replace(/\/+$/, '');

  async function call<T>(path: string, body: unknown, timeoutMs: number, signal?: AbortSignal, held = false): Promise<T> {
    const clock = within(timeoutMs, signal);
    try {
      let payload = JSON.stringify({ protocol: NODE_PROTOCOL, ...(body as object) });
      // Leave the entire existing 1 MiB poll allowance available to mandatory reports.
      if (path === '/api/node/poll' && Buffer.byteLength(payload) > 1024 * 1024) {
        const poll = body as import('../shared/node-protocol.ts').NodePollRequest;
        if (poll.output?.storage) payload = JSON.stringify({ ...poll, protocol: NODE_PROTOCOL,
          output: { ...poll.output, storage: undefined } });
      }
      const response = await doFetch(`${base}${path}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${options.token}` },
        body: payload,
        // A stop ends the request it is waiting on: a poll held open would otherwise keep
        // this process alive until the hold runs out.
        signal: clock.signal,
      });
      // A held poll waits as long as the host said it holds it, and the way between them.
      const hold = held ? holdOf(response) : undefined;
      if (hold !== undefined) clock.again(hold + NODE_POLL_MARGIN_MS);
      const text = await response.text();
      if (!response.ok) {
        let message = text;
        try {
          message = (JSON.parse(text) as { error?: string }).error ?? text;
        } catch {
          // Not JSON: the text is what there is.
        }
        throw new NodeHttpError(response.status, message || `主机回答 ${response.status}`);
      }
      return (text ? JSON.parse(text) : {}) as T;
    } finally {
      clock.done();
    }
  }

  const post = <T>(path: string, body: unknown, timeoutMs = DEFAULT_REQUEST_MS, signal?: AbortSignal, held = false): Promise<T> => call<T>(path, body, timeoutMs, signal, held);

  async function get<T>(path: string, timeoutMs = DEFAULT_REQUEST_MS, reuse?: string): Promise<T> {
    const clock = within(timeoutMs);
    try {
      const response = await doFetch(`${base}${path}`, {
        headers: { Authorization: `Bearer ${options.token}`, ...(reuse ? { 'X-Tycho-Reuse': reuse } : {}) },
        signal: clock.signal,
      });
      const text = await response.text();
      if (!response.ok) throw new NodeHttpError(response.status, text);
      return (text ? JSON.parse(text) : {}) as T;
    } finally {
      clock.done();
    }
  }

  async function getBinary(path: string, timeoutMs = DEFAULT_REQUEST_MS): Promise<Buffer> {
    const clock = within(timeoutMs);
    try {
      const response = await doFetch(`${base}${path}`, {
        headers: { Authorization: `Bearer ${options.token}` },
        signal: clock.signal,
      });
      if (!response.ok) {
        const text = await response.text().catch(() => '');
        throw new NodeHttpError(response.status, text || `HTTP ${response.status}`);
      }
      return Buffer.from(await response.arrayBuffer());
    } finally {
      clock.done();
    }
  }

  return { base, post, get, getBinary };
}
