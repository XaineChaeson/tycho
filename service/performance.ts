import { Worker } from 'node:worker_threads';
import type { UsageTaskPage } from '../shared/usage.ts';
import type { TaskPageQuery } from './usage-tasks.ts';
import type { UsageQuery, UsageReport } from './usage.ts';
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

export type ReportRequest =
  | { kind: 'performance'; query: PerformanceQuery }
  | { kind: 'tasks'; query: TaskPageQuery }
  | { kind: 'usage'; query: UsageQuery };

type ReportResult = { performance: PerfV1; usage: UsageReport; tasks: UsageTaskPage };
type Report = ReportResult[keyof ReportResult];

interface Read {
  result: Promise<Report>;
  exited: Promise<void>;
  cancel(): void;
  subscribers: number;
}

// Bound CPU, memory, and the number of WAL readers even when clients request distinct reports.
const MAX_READS = 2;
const READ_TIMEOUT_MS = 10_000;

export function createReportReader() {
  const reads = new Map<string, Read>();
  let closed = false;

  async function read<Request extends ReportRequest>(
    path: string, key: string, request: Request, signal?: AbortSignal,
  ): Promise<ReportResult[Request['kind']]> {
    signal?.throwIfAborted();
    if (closed) throw new Error('report reader closed');
    let active = reads.get(key);
    if (!active) {
      if (reads.size >= MAX_READS) throw new Error('report reader busy');
      const cancelled = new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT));
      const worker = new Worker(new URL('./performance-worker.ts', import.meta.url), {
        workerData: { path, request, cancelled, timeout: READ_TIMEOUT_MS },
        env: {},
        execArgv: [],
        resourceLimits: { maxOldGenerationSizeMb: 64 },
      });
      const { promise, resolve, reject } = Promise.withResolvers<Report>();
      const exited = Promise.withResolvers<void>();
      const cancel = () => {
        Atomics.store(cancelled, 0, 1);
        reject(new Error('report read cancelled'));
      };
      const timeout = setTimeout(cancel, READ_TIMEOUT_MS);
      let answer: Report | null = null;
      worker.once('message', (value: typeof answer) => { answer = value; });
      worker.once('error', () => reject(new Error('report read failed')));
      worker.once('exit', (code) => {
        clearTimeout(timeout);
        reads.delete(key);
        if (code === 0 && answer !== null) resolve(answer);
        else reject(new Error('report read failed'));
        exited.resolve();
      });
      active = { result: promise, exited: exited.promise, cancel, subscribers: 0 };
      reads.set(key, active);
    }

    active.subscribers++;
    const abortWait = Promise.withResolvers<never>();
    const abort = () => abortWait.reject(new Error('report read cancelled'));
    signal?.addEventListener('abort', abort, { once: true });
    try {
      return await Promise.race([active.result, abortWait.promise]) as ReportResult[Request['kind']];
    } finally {
      signal?.removeEventListener('abort', abort);
      active.subscribers--;
      if (signal?.aborted && active.subscribers === 0) active.cancel();
    }
  }

  return {
    readPerformance(path: string, query: PerformanceQuery, signal?: AbortSignal): Promise<PerfV1> {
      // Shared results carry as_of from the first request with this window and authorization scope.
      const key = JSON.stringify(['performance', path, query.project, query.from, query.to]);
      return read(path, key, { kind: 'performance', query }, signal);
    },

    readTasks(path: string, query: TaskPageQuery, signal?: AbortSignal): Promise<UsageTaskPage> {
      return read(path, JSON.stringify(['tasks', path, query]), { kind: 'tasks', query }, signal);
    },

    readUsage(path: string, query: UsageQuery, signal?: AbortSignal): Promise<UsageReport> {
      const key = JSON.stringify(['usage', path, query.from, query.to, query.tzOffsetMinutes, query.projectId ?? null, query.loginIds ?? []]);
      return read(path, key, { kind: 'usage', query }, signal);
    },

    async close(): Promise<void> {
      closed = true;
      await Promise.all(Array.from(reads.values(), (active) => {
        active.cancel();
        return active.exited;
      }));
    },
  };
}
