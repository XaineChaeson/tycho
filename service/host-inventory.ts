// Freeze the set before allowing new placements. A later scan of active runs could
// accidentally verify a brand new launch while its snapshot is still uploading.
import { setTimeout as sleep } from 'node:timers/promises';
import { runMachineUid, type Machine } from '../runner/snapshot.ts';
import type { Runner } from '../runner/runner.ts';
import type { Ledger, RunRow } from './ledger.ts';

export function createRunInventory() {
  const machines = new Set<string>();
  const runs = new Set<string>();
  const batches = new Map<string, RunRow[]>();
  const workers = new Map<string, Promise<void>>();
  let available = Promise.withResolvers<void>();
  async function idle() {
    while (workers.size) await Promise.allSettled(workers.values());
  }

  return {
    pending: (machine: Machine) => machines.has(machine.id),
    recoveringRun: (id: string) => runs.has(id),
    idle,
    async start(ledger: Ledger, runner: Runner, signal: AbortSignal, wake: (reason: string) => void,
      log: (message: string) => void, mode: 'restore' | 'repair' | 'boot') {
      if (signal.aborted) return;
      ledger.continueStranded();
      const active = ledger.listActiveRuns();
      batches.clear();
      runs.clear();
      machines.clear();
      const verify = async (batch: RunRow[]) => {
        for (const result of await runner.recover(signal, batch)) {
          if ('error' in result) log(`Run ${result.runId} 核实失败：${result.error}`);
        }
      };
      // A failed write may have interrupted a live upload. Until those intents
      // are reconciled the old call must still observe the global start barrier.
      if (mode === 'restore' || active.some(run => !run.machine_id || !run.node_id || !runMachineUid(run)
        || (mode === 'repair' && run.state === 'launching'))) {
        await idle();
        if (signal.aborted) return;
        await verify(active);
        machines.clear();
        runs.clear();
        return;
      }
      // A second repair can arrive while a previous verification is still in flight.
      // Coalesce queued work by machine. An old result cannot release a newer batch.
      for (const [id, batch] of Map.groupBy(active, run => run.machine_id!)) {
        machines.add(id);
        batches.set(id, batch);
        for (const run of batch) runs.add(run.id);
      }
      available = Promise.withResolvers<void>();
      async function check(id: string, batch: RunRow[]) {
        for (const run of batch) {
          if (signal.aborted || ledger.dispatchConditions().degraded || batches.has(id)) return;
          try {
            await verify([run]);
          } catch (err) {
            if (signal.aborted || ledger.dispatchConditions().degraded || batches.has(id)) return;
            log(`Run ${run.id} 清点中断：${String(err)}`);
            if (ledger.getRun(run.id).state !== 'ended') ledger.markRunUnknown(run.id, 'unverifiable', '启动清点中断，等待再次核实');
          }
        }
        if (signal.aborted || ledger.dispatchConditions().degraded || batches.has(id)) return;
        for (const run of batch) runs.delete(run.id);
        machines.delete(id);
        available.resolve();
        wake('machine_inventory');
      }
      function pump() {
        if (signal.aborted || ledger.dispatchConditions().degraded) return;
        for (const [id, batch] of batches) {
          if (workers.size === 4) return;
          if (workers.has(id)) continue;
          batches.delete(id);
          workers.set(id, check(id, batch)
            .catch(err => log(`机器 ${id} 清点失败：${String(err)}`))
            .finally(() => { workers.delete(id); pump(); }));
        }
      }
      pump();
      // After a write failure only lift the global barrier once at least one
      // independent machine is accounted for, or the whole pass has ended.
      if (mode === 'repair' && ledger.listMachines().every(machine => machines.has(machine.id))) {
        await Promise.race([idle(), available.promise]);
      }
    },
  };
}

export async function waitForInventory(work: unknown[], waitMs: number, log: (line: string) => void) {
  const done = Promise.allSettled(work).then(() => true);
  if (!await Promise.race([done, sleep(waitMs, false, { ref: false })])) log(`恢复任务 ${waitMs} 毫秒内没有收尾，不再等`);
}

export function startupTiming(log: (line: string) => void) {
  const startupAt = performance.now();
  let phaseAt = startupAt;
  const phases: string[] = [];
  const phase = (name: string, detail = ''): void => {
    const now = performance.now();
    const elapsed = (now - phaseAt) / 1000;
    phases.push(`${name} ${elapsed.toFixed(2)} 秒${detail}`);
    if (elapsed > 5) log(`启动阶段 ${name} 用了 ${elapsed.toFixed(2)} 秒${detail}`);
    phaseAt = now;
  };
  let cleanup = '清理旧负责人进行中';
  return {
    phase,
    async reportCleanup(work: Promise<{ queries: number; matches: number }>) {
      const at = performance.now();
      try {
        const { queries, matches } = await work;
        const timing = `${((performance.now() - at) / 1000).toFixed(2)} 秒（查询 ${queries} 次，匹配 ${matches} 个进程）`;
        cleanup = '清理旧负责人 ' + timing;
        log('启动阶段 清理旧负责人 用了 ' + timing);
      } catch (err) {
        cleanup = '清理旧负责人失败';
        log(`${cleanup}：${String(err)}`);
      }
    },
    summary() {
      log(`启动用了 ${((performance.now() - startupAt) / 1000).toFixed(2)} 秒：${[...phases, cleanup].join('、')}`);
    },
  };
}
