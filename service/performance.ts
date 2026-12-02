import { Worker } from 'node:worker_threads';
import { PERFORMANCE_DAY_MS, PERFORMANCE_MAX_DAYS, type PerfV1 } from '../shared/performance.ts';

export interface PerformanceQuery {
  from: string;
  to: string;
  asOf: string;
  project: string | null;
}

const UTC = /^(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d)(?:\.(\d{1,3}))?(?:Z|\+00:00)$/;

export function performanceTime(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const match = UTC.exec(raw);
  if (!match) return null;
  const iso = `${match[1]}.${(match[2] ?? '').padEnd(3, '0')}Z`;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) && new Date(ms).toISOString() === iso ? iso : null;
}

export function performanceQuery(params: URLSearchParams, now: number): PerformanceQuery {
  const from = performanceTime(params.get('from'));
  const requestedTo = performanceTime(params.get('to'));
  const asOf = new Date(now).toISOString();
  const project = params.get('project_id');
  if (!from || !requestedTo || project === '' || project !== null && project.length > 256
    || ['from', 'to', 'project_id'].some((key) => params.getAll(key).length > 1)
    || Date.parse(requestedTo) - Date.parse(from) > PERFORMANCE_MAX_DAYS * PERFORMANCE_DAY_MS) {
    throw new Error('invalid performance query');
  }
  const to = requestedTo < asOf ? requestedTo : asOf;
  if (from >= to) throw new Error('invalid performance query');
  return { from, to, asOf, project };
}

interface Read {
  result: Promise<PerfV1>;
  cancel(): void;
  subscribers: number;
}

// Bound CPU, memory, and the number of WAL readers even when clients request distinct windows.
const MAX_READS = 2;
const READ_TIMEOUT_MS = 10_000;
const reads = new Map<string, Read>();

export async function readPerformance(path: string, query: PerformanceQuery, signal?: AbortSignal): Promise<PerfV1> {
  signal?.throwIfAborted();
  // Each shared result carries the snapshot's as_of from the first request. The
  // effective interval and exact authorization scope have to match.
  const key = JSON.stringify([path, query.project, query.from, query.to]);
  let read = reads.get(key);
  if (!read) {
    if (reads.size >= MAX_READS) throw new Error('performance reader busy');
    const cancelled = new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT));
    const worker = new Worker(new URL('./performance-worker.ts', import.meta.url), {
      workerData: { path, query, cancelled, timeout: READ_TIMEOUT_MS },
      env: {},
      execArgv: [],
      resourceLimits: { maxOldGenerationSizeMb: 64 },
    });
    const { promise, resolve, reject } = Promise.withResolvers<PerfV1>();
    const cancel = () => {
      Atomics.store(cancelled, 0, 1);
      reject(new Error('performance read cancelled'));
    };
    const timeout = setTimeout(cancel, READ_TIMEOUT_MS);
    worker.once('message', (answer: PerfV1 | null) => {
      if (answer) resolve(answer);
      else reject(new Error('performance read failed'));
    });
    worker.once('error', () => reject(new Error('performance read failed')));
    worker.once('exit', () => {
      clearTimeout(timeout);
      reads.delete(key);
      reject(new Error('performance read ended'));
    });
    read = { result: promise, cancel, subscribers: 0 };
    reads.set(key, read);
  }
  read.subscribers++;
  const { promise, reject } = Promise.withResolvers<never>();
  const abort = () => reject(new Error('performance read cancelled'));
  signal?.addEventListener('abort', abort, { once: true });
  try {
    return await Promise.race([read.result, promise]);
  } finally {
    signal?.removeEventListener('abort', abort);
    read.subscribers--;
    if (signal?.aborted && read.subscribers === 0) read.cancel();
  }
}
