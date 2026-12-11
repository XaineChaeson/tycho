// The host's slow clock over the elastic pools (docs/design/node-pools.md §7): every pool whose
// provider is configured is asked, on the retention pass and on the start-up inventory, what became
// of its instances and of the operations this host issued and never heard back about.
//
// One pool's pass answers both halves, because `reconcilePool` runs the open-operation pass and the
// instance pass together. A pool with no provider configured is not asked at all: there is nobody
// to answer, and a wrong guess here is a destroy. One pool that fails is said and the next one
// still runs; the calls themselves are read-only status reads, and every write they lead to is the
// ledger's own decision (service/pool-lifecycle-reconcile.ts).
//
// One pass at a time: the timer and the start-up inventory never overlap, and a caller that asks
// while a pass is under way gets that same pass's answer.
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
}

export interface PoolReconciler {
  // Every configured pool, and every pool that still has an open operation (one in a pool whose
  // provider was removed is reported as held, not silently dropped).
  runOnce(signal?: AbortSignal): Promise<void>;
}

export function createPoolReconciler(options: PoolReconcileOptions): PoolReconciler {
  const { ledger } = options;
  const now = (): number => (options.now ? options.now() : Date.now());
  let current: Promise<void> | undefined;
  // When this host last started a pass. The attempt, not a success: a provider that cannot be
  // reached is asked again on the next tick, not on every retention pass in between.
  let lastPassAt: number | null = null;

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

  async function pass(signal?: AbortSignal): Promise<void> {
    // Before the reads: a stopped or degraded ledger must not be read for pool facts either, and
    // the recovery timer can fire once more while it is being closed.
    if (options.blocked()) return;
    const intervalMs = options.intervalMs?.();
    if (lastPassAt !== null && intervalMs !== undefined && Number.isFinite(intervalMs) && intervalMs > 0
      && now() - lastPassAt < intervalMs) return;
    lastPassAt = now();
    for (const poolId of poolIdsToAsk()) {
      if (options.blocked()) return;
      try {
        const outcomes = await ledger.computePool.reconcilePool(poolId, signal);
        for (const outcome of outcomes) {
          if (outcome.error) options.log(`算力池 ${poolId} 操作 ${outcome.operationId} 核实失败：${outcome.error.message}`);
        }
      } catch (err) {
        options.log(`算力池 ${poolId} 定期核实异常：${String(err)}`);
      }
    }
  }

  return {
    runOnce(signal?: AbortSignal): Promise<void> {
      current ??= pass(signal).finally(() => { current = undefined; });
      return current;
    },
  };
}
