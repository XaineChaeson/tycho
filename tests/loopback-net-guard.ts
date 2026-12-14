// Strict loopback-only network guard for isolated tests and E2E stages.
// Blocks ANY non-loopback outbound `fetch`, `http.request/get`, or `https.request/get`
// BEFORE DNS lookup or socket creation, preventing fake test credentials or startup
// background refreshers (models, npm updates, GitHub releases, quota probes) from ever
// contacting real external endpoints. Propagates to child Node processes via NODE_OPTIONS.
import { createRequire, syncBuiltinESMExports } from 'node:module';

const PRELOAD = '--import=' + import.meta.url;
const INSTALLED = Symbol.for('tycho.test.loopbackNetGuard');
const BLOCKED = Symbol.for('tycho.test.loopbackNetGuard.blocked');

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);

function isLoopbackHost(rawHost: string | null | undefined): boolean {
  if (!rawHost) return false;
  const trimmed = rawHost.trim().toLowerCase();
  if (LOOPBACK_HOSTS.has(trimmed)) return true;
  // Strip optional port (e.g. `127.0.0.1:4321` or `[::1]:4321`).
  const bracketed = trimmed.match(/^(\[::1\])(?::\d+)?$/);
  if (bracketed) return true;
  const hostOnly = trimmed.replace(/:\d+$/, '');
  return LOOPBACK_HOSTS.has(hostOnly);
}

function recordBlocked(target: string): Error {
  const store = (globalThis as Record<symbol, string[] | undefined>)[BLOCKED] ?? [];
  store.push(target);
  (globalThis as Record<symbol, string[] | undefined>)[BLOCKED] = store;
  return new Error(`[loopback-net-guard] Blocked non-loopback outbound request: ${target}`);
}

export function getBlockedOutboundUrls(): readonly string[] {
  return [...((globalThis as Record<symbol, string[] | undefined>)[BLOCKED] ?? [])];
}

function resolveFetchUrl(input: Parameters<typeof fetch>[0]): URL {
  if (input instanceof URL) return input;
  const raw = input instanceof Request ? input.url : String(input);
  return new URL(raw);
}

function extractNodeTarget(args: readonly unknown[], defaultProtocol: 'http:' | 'https:'): { allowed: boolean; label: string } {
  const first = args[0];
  if (typeof first === 'string') {
    try {
      const u = new URL(first);
      return { allowed: isLoopbackHost(u.hostname), label: `${u.origin}${u.pathname}` };
    } catch {
      return { allowed: false, label: first };
    }
  }
  if (first instanceof URL) {
    return { allowed: isLoopbackHost(first.hostname), label: `${first.origin}${first.pathname}` };
  }
  if (first && typeof first === 'object') {
    const opts = first as { socketPath?: string; hostname?: string; host?: string; path?: string; protocol?: string };
    if (typeof opts.socketPath === 'string' && opts.socketPath.length > 0) {
      return { allowed: true, label: `unix:${opts.socketPath}` };
    }
    const host = opts.hostname ?? opts.host ?? 'localhost';
    const proto = opts.protocol ?? defaultProtocol;
    const path = typeof opts.path === 'string' ? opts.path : '/';
    return { allowed: isLoopbackHost(host), label: `${proto}//${host}${path}` };
  }
  return { allowed: false, label: `${defaultProtocol}//unknown` };
}

export function installLoopbackNetGuard(): void {
  const g = globalThis as Record<symbol, unknown>;
  if (g[INSTALLED]) return;
  g[INSTALLED] = true;
  g[BLOCKED] = [];

  const existingOpts = process.env.NODE_OPTIONS ?? '';
  if (!existingOpts.split(/\s+/).includes(PRELOAD)) {
    process.env.NODE_OPTIONS = `${existingOpts} ${PRELOAD}`.trim();
  }

  const nativeFetch = globalThis.fetch.bind(globalThis);
  globalThis.fetch = ((input: Parameters<typeof fetch>[0], init?: RequestInit): Promise<Response> => {
    let url: URL;
    try {
      url = resolveFetchUrl(input);
    } catch {
      return Promise.reject(recordBlocked(String(input)));
    }
    if (!isLoopbackHost(url.hostname)) {
      return Promise.reject(recordBlocked(`${url.origin}${url.pathname}`));
    }
    return nativeFetch(input, init);
  }) as typeof fetch;

  const req = createRequire(import.meta.url);
  for (const [modName, proto] of [['node:http', 'http:'], ['node:https', 'https:']] as const) {
    const mod = req(modName) as Record<string, (...args: unknown[]) => unknown>;
    for (const fnName of ['request', 'get'] as const) {
      const original = mod[fnName]!;
      mod[fnName] = (...args: unknown[]) => {
        const target = extractNodeTarget(args, proto);
        if (!target.allowed) throw recordBlocked(target.label);
        return Reflect.apply(original, mod, args);
      };
    }
  }
  syncBuiltinESMExports();
}

installLoopbackNetGuard();
