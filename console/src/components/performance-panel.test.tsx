// Guards the performance deep link, scope switches and refresh without quota writes.
import { screen, waitFor, within } from '@testing-library/react';
import { expect, test } from 'vitest';
import type { PerfV1 } from '@shared/performance.ts';
import { PERFORMANCE_DAY_MS } from '@shared/performance.ts';
import { holdClock, open, pass, refusal, type Handler } from '@/test/harness';

const REPORT: PerfV1 = {
  version: 1, from: '2026-01-01T00:00:00.000Z', to: '2026-01-08T00:00:00.000Z', as_of: '2026-01-08T00:00:00.000Z',
  coverage: { state_since: '2026-01-02T00:00:00.000Z', lead_poll_since: null, poll_from: null, poll_to: null,
    unknown_pool_runs: 1, invalid_rows: 0, excluded_unstarted: 0, open_runs: 0,
    gaps: [{ from: '2026-01-01T00:00:00.000Z', to: '2026-01-02T00:00:00.000Z', metric: 'state' }] },
  fragmentation: { roots: 1, tasks: 2, tasks_per_root: 2, runs: 3, runs_per_root: 3, split_rate: 1,
    messages: 0, direct_tasks: 0, direct_per_message: null },
  reuse: { opportunities: 2, attempted: 1, confirmed: 1, failed: 0, unconfirmed: 0, unknown: 0,
    hit_rate: 0.5, confirmation_rate: 1 },
  phases: [{ phase: 'execute', task_ms: 2000 }, { phase: 'held', task_ms: 1000 }],
  reviews: { pass: 0, reject: 0, cannot: 0, stale: 0, invalid: 0, pass_rate: null, reject_rate: null,
    rejected_products: 0, confirmed_reworked: 0, unattributed_rework: 0, confirmed_rework_rate: null },
  latencies: [{ dimension: 'pool', group: 'pool:1', n: 2, p50_ms: 2000, p90_ms: 3000 }],
  held: { held_ms: 1000, idle_ms: 1000, open: 1 },
  lead_status: { attempts: 0, replies: 0, transport_errors: 0, timeouts: 0, away: 0, refused: 0, invalid_response: 0, other: 0, preflight_disconnected: 0,
    remote_failed: 0, remote_missing: 0, success_rate: null, mean_rtt_ms: null },
};
const PERF = '/api/usage/performance?';
const handler: Handler = ({ path }) => {
  if (path === '/api/projects') return { projects: [{ id: 'p1', name: '甲项目' }] };
  if (path.startsWith(PERF)) return REPORT;
  return undefined;
};

test('shows exclusive time, partial coverage and latency samples with GET-only filters and refresh', async () => {
  const page = open('#/usage?view=performance', handler);
  expect(await screen.findByRole('heading', { name: '阶段用时' })).toBeInTheDocument();
  expect(screen.getByRole('link', { name: '耗时诊断' })).toHaveAttribute('aria-current', 'page');
  const table = screen.getByRole('table', { name: '执行器与算力池耗时' });
  expect(within(table).getByRole('row', { name: /池 1/ })).toHaveTextContent('3 秒');
  expect(screen.getByText('当前窗口的采集覆盖不完整')).toBeInTheDocument();
  await page.user.click(screen.getByText('覆盖与缺口'));
  expect(screen.getByText('尚未采集', { exact: true })).toBeInTheDocument();
  await page.user.selectOptions(await screen.findByRole('combobox', { name: '项目' }), 'p1');
  const reads = () => page.reads.filter((path) => path.startsWith(PERF));
  await waitFor(() => expect(reads().at(-1) ?? '').toContain('project_id=p1'));
  await page.user.click(screen.getByRole('radio', { name: '30 天' }));
  await waitFor(() => {
    const url = new URL(reads().at(-1)!, 'http://test.invalid');
    expect(Date.parse(url.searchParams.get('to')!) - Date.parse(url.searchParams.get('from')!)).toBe(30 * PERFORMANCE_DAY_MS);
  });
  await waitFor(() => expect(screen.getByRole('button', { name: '刷新诊断' })).toBeEnabled());
  const before = reads().length;
  await page.user.click(await screen.findByRole('button', { name: '刷新诊断' }));
  await waitFor(() => expect(reads().length).toBeGreaterThan(before));
  expect(page.calls).toEqual([]);
});

test('an older Host leaves a clear message and never polls quota', async () => {
  holdClock();
  const page = open('#/usage?view=performance', (call) => {
    if (call.path.startsWith(PERF)) throw refusal('internal raw error', 404);
    return handler(call);
  });
  expect(await screen.findByText('本主机版本尚无耗时诊断')).toBeInTheDocument();
  await pass(30_000);
  expect(screen.queryByText('internal raw error')).toBeNull();
  expect(page.reads.some((path) => path.startsWith('/api/quota'))).toBe(false);
  expect(page.calls).toEqual([]);
});
