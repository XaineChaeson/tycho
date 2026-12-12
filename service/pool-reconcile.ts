import type { Ledger } from './ledger.ts';

export interface PoolReconcileOptions {
  ledger: Pick<Ledger, 'computePool' | 'nodePools'>;
  // Whether a pass must not go on now: stopping, degraded, or still running the recovery
  // inventory. Read before each pool.
  blocked: () => boolean;
  log: (line: string) => void;
  // The cadence, read at the moment of the call: a pass that ran within this window is not
  // repeated. The retention pass fires on start-up and on every project delete as well as on its
  // timer, and only the timer's interval is the pool's clock. Absent: every call is a pass.
  intervalMs?: () => number;
  now?: () => number;
  onReady?: (poolId: string) => void;
}

export interface PoolReconciler {
  // Every configured pool, and every pool that still has an open operation (one in a pool whose
  // provider was removed is reported as held, not silently dropped).
  runOnce(signal?: AbortSignal, inventory?: boolean): Promise<void>;
  pending(poolId: string): boolean;
  idle(): Promise<unknown>;
}

export function createPoolReconciler(options: PoolReconcileOptions): PoolReconciler {
  const { ledger } = options;
  const now = (): number => (options.now ? options.now() : Date.now());
  const current = new Map<string, Promise<void>>();
  const pending = new Set<string>();
  const lastPass = new Map<string, number>();
  const queue: (() => Promise<void>)[] = [];
  let running = 0;

  function pump(): void {
    while (running < 4 && queue.length) {
      running++;
      void queue.shift()!().finally(() => { running--; pump(); });
    }
  }

  // The pools a pass has to ask about, deduplicated and in a stable order.
  function poolIdsToAsk(): string[] {
    const ids = new Set<string>();
    for (const operation of ledger.computePool.listOperations({ openOnly: true })) ids.add(operation.poolId);
    for (const pool of ledger.nodePools?.listPools() ?? []) {
      try {
        if (ledger.computePool.providerConfigured(pool.id)) ids.add(pool.id);
      } catch {
        // A pool that cannot be read is not a pool to ask: the open-operation side still names it
        // when it has work this host must not forget.
      }
    }
    return [...ids];
  }

  function schedule(poolId: string, signal?: AbortSignal): Promise<void> {
    const active = current.get(poolId);
    if (active) return active;
    const done = Promise.withResolvers<void>();
    current.set(poolId, done.promise);
    queue.push(async () => {
      try {
        if (signal?.aborted || options.blocked()) return;
        lastPass.set(poolId, now());
        const outcomes = await ledger.computePool.reconcilePool(poolId, signal);
        for (const outcome of outcomes) {
          if (outcome.error) options.log(`算力池 ${poolId} 操作 ${outcome.operationId} 核实失败：${outcome.error.message}`);
        }
        if (!signal?.aborted && !options.blocked() && pending.delete(poolId)) options.onReady?.(poolId);
      } catch (err) {
        options.log(`算力池 ${poolId} 定期核实异常：${String(err)}`);
      } finally {
        current.delete(poolId);
        done.resolve();
      }
    });
    return done.promise;
  }

  return {
    pending: id => pending.has(id),
    idle: () => Promise.all(current.values()),
    async runOnce(signal, inventory = false) {
      if (signal?.aborted || options.blocked()) return;
      const ids = new Set(poolIdsToAsk());
      const interval = options.intervalMs?.() ?? 0;
      const work: Promise<void>[] = [];
      for (const id of lastPass.keys()) if (!ids.has(id)) lastPass.delete(id);
      for (const id of pending) if (!ids.has(id) && !current.has(id)) pending.delete(id);
      for (const id of ids) {
        if (inventory) pending.add(id);
        const last = lastPass.get(id);
        if (!inventory && !current.has(id) && last !== undefined && now() - last < interval) continue;
        work.push(schedule(id, signal));
      }
      pump();
      await Promise.all(work);
    },
  };
}
