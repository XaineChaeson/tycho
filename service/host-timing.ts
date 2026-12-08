// Use the same threshold as the lag sampler. Only synchronous work can explain a blocked loop.
export const LAG_THRESHOLD_MS = 500;
type Category = 'node_poll' | 'sse' | 'overview' | 'task_page';

export function hostOperationTimer(enabled: () => boolean, log: (line: string) => void, now = () => performance.now()) {
  return <T>(category: Category, work: () => T): T => {
    if (!enabled()) return work();
    const start = now();
    try { return work(); }
    finally {
      const elapsed = now() - start;
      if (elapsed > LAG_THRESHOLD_MS) log(`host_slow_operation=${category} duration_ms=${Math.round(elapsed)}`);
    }
  };
}
