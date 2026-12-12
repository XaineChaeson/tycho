// All startup scopes are claimed synchronously. A marker from a closed context
// still fences its scope, even if the open context has already been cleared.
import { mkdirSync, readdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import type { ContextRow } from './messages.ts';
import type { Processes } from './processes.ts';

class SurvivingDriver extends Error {}

export function createRouterCleanup(options: {
  processes: Processes;
  routerDir: string;
  contexts(): ContextRow[];
  cleared(context: Pick<ContextRow, 'id' | 'marker'>): void;
  scope(project: string, lead: string | null): string;
  halt(reason: string): void;
  held(reason: string): void;
  changed(): void;
  log(message: string): void;
}) {
  const blocked = new Map<string, string>();
  let global = false;
  let reported = false;
  let survivor: string | undefined;
  let current: Promise<{ queries: number; matches: number }> | undefined;
  const clearing = new Map<string, Promise<void>>();
  let queries = 0;
  let matches = 0;

  async function find(marker: string) {
    queries++;
    const found = await options.processes.find(marker);
    matches += found.length;
    return found;
  }

  async function clear(context: Pick<ContextRow, 'id' | 'marker'>) {
    const { marker } = context;
    for (let attempt = 0; ; attempt++) {
      const found = await find(marker);
      if (found.length === 0) break;
      if (attempt === 3) throw new SurvivingDriver(`残留负责人进程清不掉：标记 ${marker}，pid ${found.join(', ')}`);
      for (const pid of found) await options.processes.kill(pid, marker);
      await sleep(500);
    }
    options.cleared(context);
  }

  function clearContext(context: Pick<ContextRow, 'id' | 'marker'>) {
    let work = clearing.get(context.id);
    if (!work) {
      work = clear(context).finally(() => clearing.delete(context.id));
      clearing.set(context.id, work);
    }
    return work;
  }

  async function inventory() {
    queries = matches = 0;
    global = true;
    survivor = undefined;
    reported = false;
    const contexts = options.contexts();
    const groups = Map.groupBy(contexts, row => row.project_id ? options.scope(row.project_id, row.lead_id ?? null) : null);
    blocked.clear();
    for (const key of groups.keys()) if (key !== null) blocked.set(key, '正在核实上次的负责人进程');
    for (const row of groups.get(null) ?? []) await clearContext(row);
    groups.delete(null);
    global = false;
    const entries = groups.entries();
    let failure: unknown;
    async function worker() {
      for (const [key, rows] of entries) {
        try {
          for (const row of rows) await clearContext(row);
          blocked.delete(key!);
        } catch (err) {
          failure ??= err;
          if (err instanceof SurvivingDriver) {
            if (!survivor) options.held(err.message);
            survivor ??= err.message;
            blocked.set(key!, err.message);
            options.log(err.message);
          } else {
            if (!reported) options.halt(String(err));
            reported = true;
            global = true;
          }
        }
        options.changed();
      }
    }
    await Promise.all(Array.from({ length: Math.min(groups.size, 4) }, worker));
    if (failure) throw failure;
    // Open contexts retain their rollout. Only a verified empty marker can retire a home.
    const retained = new Set(options.contexts().map(row => row.marker));
    mkdirSync(options.routerDir, { recursive: true });
    for (const entry of readdirSync(options.routerDir, { withFileTypes: true })) {
      const match = /^(?:codex|gemini)-home-([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i.exec(entry.name);
      if (!match || !entry.isDirectory() || retained.has(match[1]!)) continue;
      if ((await find(match[1]!)).length === 0) {
        try { rmSync(join(options.routerDir, entry.name), { recursive: true, force: true }); }
        catch (err) { options.log(`清理遗留负责人托管目录失败：${String(err)}`); }
      }
    }
    return { queries, matches };
  }

  return {
    clearContext,
    error: (scope: string) => blocked.get(scope),
    blocked: (scope: string) => global || blocked.has(scope),
    failed: () => survivor,
    needsRetry: () => global || blocked.size > 0,
    idle: () => current?.catch(() => {}),
    cleanup() {
      current ??= inventory().catch(err => {
        if (!survivor && !reported) { global = true; options.halt(String(err)); }
        throw err;
      }).finally(() => { current = undefined; });
      return current;
    },
  };
}
