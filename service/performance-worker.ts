import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { parentPort, workerData } from 'node:worker_threads';
import {
  LEAD_POLL_REPLIES, PERFORMANCE_EXECUTORS, PERFORMANCE_PHASES,
  type PerformanceGap, type PerformanceLatency, type PerfV1,
} from '../shared/performance.ts';
import { performanceTime, type PerformanceQuery, type ReportRequest } from './performance.ts';
import type { UsageTaskPage } from '../shared/usage.ts';
import { readTaskPage } from './usage-tasks.ts';
import { usageReport, type UsageReport } from './usage.ts';
import {
  fragmentationSql, invalidSql, latencySql, MAX_LATENCY_GROUPS, messagesSql, phasesSql,
  pollsSql, reuseSql, reviewsSql, runCoverageSql, stateGapsSql,
} from './performance-sql.ts';

const MINUTE = 60_000;
const MAX_GAPS = 128;

const count = (value: unknown): number => {
  if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) return value;
  throw new Error('invalid performance aggregate');
};
const ratio = (numerator: number, denominator: number): number | null => denominator === 0 ? null : numerator / denominator;

function clippedGap(value: unknown, from: string, to: string): PerformanceGap | null {
  if (!value || typeof value !== 'object') return null;
  const raw = value as Partial<PerformanceGap>;
  const a = performanceTime(raw.from);
  const b = performanceTime(raw.to);
  if (!a || !b || a >= to || b <= from || a >= b || raw.metric !== 'state' && raw.metric !== 'lead_poll') return null;
  return { from: a < from ? from : a, to: b > to ? to : b, metric: raw.metric };
}

function mergedGaps(gaps: PerformanceGap[]): PerformanceGap[] {
  const result: PerformanceGap[] = [];
  for (const gap of gaps.sort((a, b) => a.metric.localeCompare(b.metric) || a.from.localeCompare(b.from))) {
    const previous = result.at(-1);
    if (previous?.metric === gap.metric && previous.to >= gap.from) {
      if (previous.to < gap.to) previous.to = gap.to;
    } else {
      result.push({ ...gap });
    }
  }
  if (result.length > MAX_GAPS) throw new Error('too many performance gaps');
  return result;
}

function read(db: DatabaseSync, query: PerformanceQuery): PerfV1 {
  const { from, to, asOf, project } = query;
  const base = { p: project, f: from, e: to };
  const statement = (sql: string) => {
    const stmt = db.prepare(sql);
    stmt.setAllowUnknownNamedParameters(true);
    return stmt;
  };
  const one = (sql: string) => statement(sql).get(base)!;
  const all = (sql: string, extra: Record<string, SQLInputValue> = {}) => statement(sql).all({ ...base, ...extra });

  const settings = new Map<string, unknown>();
  for (const row of all(`SELECT key, value_json FROM setting WHERE key IN
    ('perf_state_since','perf_lead_poll_since','perf_coverage_gaps')`)) {
    if (typeof row.key !== 'string' || typeof row.value_json !== 'string') continue;
    try { settings.set(row.key, JSON.parse(row.value_json)); } catch { /* missing coverage */ }
  }
  const stateSince = performanceTime(settings.get('perf_state_since'));
  const leadPollSince = performanceTime(settings.get('perf_lead_poll_since'));
  const gaps: PerformanceGap[] = [];
  for (const [metric, since] of [['state', stateSince], ['lead_poll', leadPollSince]] as const) {
    if (since === null || since > from) gaps.push({ from, to: since && since < to ? since : to, metric });
  }
  const interruptions = settings.get('perf_coverage_gaps');
  const stateInterruptions: (PerformanceGap & { project_id: string | null })[] = [];
  const pollInterruptions: { from: number; to: number; project_id: string | null }[] = [];
  if (Array.isArray(interruptions)) {
    for (const raw of interruptions) {
      const projectId = raw?.project_id ?? null;
      if (projectId !== null && (typeof projectId !== 'string' || project !== null && projectId !== project)) continue;
      const gap = clippedGap(raw, from, to);
      if (gap) {
        gaps.push(gap);
        if (gap.metric === 'state') stateInterruptions.push({ ...gap, project_id: projectId });
        else pollInterruptions.push({ from: Date.parse(gap.from), to: Date.parse(gap.to), project_id: projectId });
      }
    }
  }

  const sf = stateSince && stateSince > from ? stateSince : from;
  const phases: PerfV1['phases'] = [];
  let heldMs = 0;
  let idleMs = 0;
  let heldOpen = 0;
  let invalidStates = 0;
  if (stateSince !== null && sf < to) {
    for (const row of all(phasesSql, { sf, gaps: JSON.stringify(stateInterruptions) })) {
      const duration = count(row.task_ms);
      if (row.phase === 'open') heldOpen = duration;
      else if (row.phase === 'invalid') invalidStates = duration;
      else {
        const phase = PERFORMANCE_PHASES.find((value) => value === row.phase);
        if (!phase) throw new Error('unknown performance phase');
        phases.push({ phase, task_ms: duration });
        if (phase === 'held') {
          heldMs = duration;
          idleMs = count(row.idle_ms ?? 0);
        }
      }
    }
    phases.sort((a, b) => PERFORMANCE_PHASES.indexOf(a.phase) - PERFORMANCE_PHASES.indexOf(b.phase));
    if (invalidStates > 0) {
      for (const row of all(stateGapsSql, { sf, limit: MAX_GAPS + 1 })) {
        const gap = clippedGap({ metric: 'state', from: row.a, to: row.b }, from, to);
        if (gap) gaps.push(gap);
      }
    }
  }

  const latencies: PerformanceLatency[] = [];
  let unknownPoolRuns = 0;
  for (const row of all(latencySql)) {
    const values = { n: count(row.n), p50_ms: count(row.p50_ms), p90_ms: count(row.p90_ms) };
    if (row.dimension === 'executor') {
      const group = PERFORMANCE_EXECUTORS.find((value) => value === row.label);
      if (!group) throw new Error('invalid performance executor');
      latencies.push({ dimension: 'executor', group, ...values });
    } else if (row.dimension === 'pool') {
      const group = row.label;
      if (group === 'unknown') unknownPoolRuns = values.n;
      if (group === 'unknown' || group === 'unpooled') latencies.push({ dimension: 'pool', group, ...values });
      else if (typeof group === 'string' && /^pool:[1-9][0-9]{0,2}$/.test(group)) {
        latencies.push({ dimension: 'pool', group: `pool:${Number(group.slice(5))}`, ...values });
      } else throw new Error('invalid performance pool');
    } else throw new Error('invalid performance dimension');
  }
  if (latencies.length > MAX_LATENCY_GROUPS) throw new Error('too many latency groups');

  const fragments = one(fragmentationSql);
  const roots = count(fragments.roots);
  const tasks = count(fragments.tasks);
  const runs = count(fragments.runs);
  const messages = one(messagesSql);
  const messageCount = count(messages.messages);
  const directTasks = count(messages.direct_tasks);

  const reuse = one(reuseSql);
  const opportunities = count(reuse.opportunities);
  const attempted = count(reuse.attempted);
  const confirmed = count(reuse.confirmed);
  const failed = count(reuse.failed);

  const reviews = one(reviewsSql);
  const pass = count(reviews.pass);
  const reject = count(reviews.reject);
  const rejectedProducts = count(reviews.rejected_products);
  const confirmedReworked = count(reviews.confirmed_reworked);
  const runCoverage = one(runCoverageSql);

  const lo = leadPollSince ? Math.ceil(Math.max(Date.parse(from), Date.parse(leadPollSince)) / MINUTE) * MINUTE : 0;
  const hi = Math.floor(Date.parse(to) / MINUTE) * MINUTE;
  const completeMinutes = leadPollSince !== null && lo < hi;
  let attempts = 0;
  let replies = 0;
  let replyMs = 0;
  const outcomes = new Map<unknown, number>();
  if (completeMinutes) {
    for (const row of all(pollsSql, { lo, hi, gaps: JSON.stringify(pollInterruptions) })) {
      const calls = count(row.calls);
      outcomes.set(row.outcome, calls);
      if (row.outcome === 'preflight_disconnected') continue;
      attempts += calls;
      if (LEAD_POLL_REPLIES.some((reply) => reply === row.outcome)) {
        replies += calls;
        replyMs += count(row.ms);
      }
    }
  }

  return {
    version: 1, from, to, as_of: asOf,
    coverage: {
      state_since: stateSince, lead_poll_since: leadPollSince,
      poll_from: completeMinutes ? new Date(lo).toISOString() : null,
      poll_to: completeMinutes ? new Date(hi).toISOString() : null,
      unknown_pool_runs: unknownPoolRuns, invalid_rows: count(count(one(invalidSql).invalid) + invalidStates),
      excluded_unstarted: count(runCoverage.excluded_unstarted), open_runs: count(runCoverage.open_runs),
      gaps: mergedGaps(gaps),
    },
    fragmentation: {
      roots, tasks, tasks_per_root: ratio(tasks, roots), runs, runs_per_root: ratio(runs, roots),
      split_rate: ratio(count(fragments.split), roots), messages: messageCount,
      direct_tasks: directTasks, direct_per_message: ratio(directTasks, messageCount),
    },
    reuse: {
      opportunities, attempted, confirmed, failed, unconfirmed: count(attempted - confirmed - failed),
      unknown: count(reuse.unknown), hit_rate: ratio(confirmed, opportunities), confirmation_rate: ratio(confirmed, attempted),
    },
    phases,
    reviews: {
      pass, reject, cannot: count(reviews.cannot), stale: count(reviews.stale), invalid: count(reviews.invalid),
      pass_rate: ratio(pass, pass + reject), reject_rate: ratio(reject, pass + reject),
      rejected_products: rejectedProducts, confirmed_reworked: confirmedReworked,
      unattributed_rework: count(reviews.unattributed_rework), confirmed_rework_rate: ratio(confirmedReworked, rejectedProducts),
    },
    latencies,
    held: { held_ms: heldMs, idle_ms: idleMs, open: heldOpen },
    lead_status: {
      attempts: count(attempts), replies: count(replies), transport_errors: count(attempts - replies),
      timeouts: outcomes.get('timeout') ?? 0, away: outcomes.get('away') ?? 0, refused: outcomes.get('refused') ?? 0,
      invalid_response: outcomes.get('invalid_response') ?? 0, other: outcomes.get('other') ?? 0,
      preflight_disconnected: outcomes.get('preflight_disconnected') ?? 0,
      remote_failed: outcomes.get('failed') ?? 0, remote_missing: outcomes.get('missing') ?? 0,
      success_rate: ratio(replies, attempts), mean_rtt_ms: ratio(count(replyMs), replies),
    },
  };
}

function load(): PerfV1 | UsageReport | UsageTaskPage {
  const { path, request, cancelled, timeout } = workerData as {
    path: string; request: ReportRequest; cancelled: Int32Array; timeout: number;
  };
  const limit = performance.now() + timeout;
  const check = () => {
    if (Atomics.load(cancelled, 0) || performance.now() >= limit) throw new Error('report query cancelled');
    return 1;
  };
  check();
  const db = new DatabaseSync(path, { readOnly: true, timeout: 500 });
  try {
    // Terminating a Worker alone may wait for a synchronous SQLite call to return.
    // The fixed statements check cancellation while visiting their input rows.
    db.function('perf_check', check);
    db.exec('PRAGMA query_only=ON; BEGIN');
    const report = request.kind === 'performance'
      ? read(db, request.query)
      : request.kind === 'tasks' ? readTaskPage(db, request.query, check)
      : usageReport({
        all<T>(sql: string, ...params: SQLInputValue[]): T[] {
          check();
          return db.prepare(sql).all(...params) as T[];
        },
      }, request.query, true);
    check();
    db.exec('COMMIT');
    return report;
  } finally {
    db.close();
  }
}

try {
  parentPort!.postMessage(load());
} catch {
  // Raw exceptions can include SQL, paths, or malformed stored data.
  parentPort!.postMessage(null);
}
