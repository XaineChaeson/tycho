// Guards against eager detail reads, missing-only tasks disappearing and old scope data leaking.
import { screen, waitFor } from '@testing-library/react';
import { expect, test } from 'vitest';
import { deferred, open, refusal } from '@/test/harness';
import '../compute/index';
import '../compute/usage-tab';

const row = { task_id: 'one', title: '第 52 期', project_id: 'p1', rounds: 2, without_usage: 1,
  input: 10, output: 0, cache_read: 2, cache_write: 0, priced: 1, list_cost_usd: 0, unpriced: 1 };
const summary = {
  units: [{ day: '2026-12-09', source: 'run', project_id: 'p1', units: 2, without_usage: 2, duration_ms: 1 }],
  usage: [], top_tasks: [{ ...row, input: 0, cache_read: 0 }], names: { projects: { p1: '试跑' }, roles: {}, logins: {} },
};
const result = { tasks: [row], total: 55, version: 'a'.repeat(64), page: 1 };

test('opens only on request even for an all-missing summary, keeps scope, paginates and returns', async () => {
  const { user, reads } = open('#/compute?tab=usage&project=p1&days=30&login=a&login=b', ({ path }) => {
    if (path.startsWith('/api/usage?')) return summary;
    if (path.startsWith('/api/usage/tasks?')) return path.includes('page=2') ? {
      ...result, page: 2, tasks: [{ ...row, title: '缺报轮', without_usage: 2 }, { ...row, task_id: 'two', title: '上报零', input: 0, cache_read: 0 }],
    } : result;
  });
  const more = await screen.findByRole('button', { name: '查看全部任务' });
  const details = () => reads.filter(path => path.startsWith('/api/usage/tasks?'));
  expect(details()).toHaveLength(0);
  more.focus();
  await user.keyboard('{Enter}');
  expect(await screen.findByRole('link', { name: /第 52 期/ })).toHaveAttribute('href', '#/dispatch?task=one');
  expect(details()[0]).toContain('project=p1&login=a&login=b');
  expect(screen.getByText(/已报 1 \/ 2 轮/)).toBeVisible();
  expect(screen.getByText('12 Token')).toBeVisible();
  await user.click(screen.getByRole('button', { name: '下一页' }));
  expect(await screen.findByRole('link', { name: /缺报轮/ })).toHaveTextContent('未上报');
  expect(screen.getByRole('link', { name: /上报零/ })).toHaveTextContent('0 Token');
  expect(details().at(-1)).toContain('version=' + result.version);
  await user.click(screen.getByRole('button', { name: '返回排行' }));
  expect(await screen.findByRole('button', { name: '查看全部任务' })).toHaveFocus();
});

test('a late page cannot paint over another period or a refusal', async () => {
  const late = deferred();
  const { user } = open('#/compute?tab=usage', ({ path }) => {
    if (path.startsWith('/api/usage?')) return summary;
    if (path.startsWith('/api/usage/tasks?')) {
      if (path.includes('page=2')) return late.promise;
      if (location.hash.includes('days=90')) throw refusal('已撤销读取权限', 403);
      return result;
    }
  });
  await user.click(await screen.findByRole('button', { name: '查看全部任务' }));
  await user.click(await screen.findByRole('button', { name: '下一页' }));
  await user.click(screen.getByRole('radio', { name: '90 天' }));
  late.resolve(result);
  await waitFor(() => expect(screen.getByText(/已撤销读取权限/)).toBeVisible());
  expect(screen.queryByRole('link', { name: /第 52 期/ })).toBeNull();
});
