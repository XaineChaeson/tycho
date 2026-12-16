// Newly spawned CLIs may not have faulted in their working set at the next sample.
// Bound the burst across all scopes, without waiting inside a driver or the poll loop.
const MiB = 1024 ** 2;
export function hostMemory(log: (line: string) => void, read = () => process.availableMemory(), now = () => performance.now()) {
  let paused = false;
  let previous = '';
  let starts: number[] = [];
  let preparing = 0;

  function sample() {
    let bytes: number;
    try { bytes = read(); } catch { bytes = NaN; }
    const known = Number.isSafeInteger(bytes) && bytes >= 0;
    if (known) paused = bytes < (paused ? 512 : 256) * MiB;
    const state = !known ? 'unknown' : paused ? 'paused' : bytes < 512 * MiB ? 'low' : 'normal';
    if (state !== previous) {
      const detail = known ? `（可用 ${Math.floor(bytes / MiB)} MiB）` : '';
      if (!known) log('主机内存读数缺失，' + (paused ? '保持暂停新增本机进程' : '限制本机进程启动速度'));
      else if (paused) log('主机内存不足，暂停新增本机负责人和本机任务，已启动的工作继续' + detail);
      else if (state === 'low') log('主机可用内存偏低，限制本机进程启动速度' + detail);
      else if (previous) log('主机可用内存恢复，重新核对排队工作' + detail);
      previous = state;
    }
    return state;
  }

  function ready(take = false, pending = 0) {
    const state = sample();
    if (paused) return false;
    const at = now();
    starts = starts.filter(time => time > at - 1000);
    if (pending + starts.length >= (state === 'normal' ? 2 : 1)) return false;
    if (take) starts.push(at);
    return true;
  }

  async function prepare(open: () => Promise<void>) {
    if (!ready(false, preparing)) return;
    preparing++;
    try { await open(); }
    finally { preparing--; }
  }

  return { sample, ready, prepare };
}
export type HostMemory = ReturnType<typeof hostMemory>;
