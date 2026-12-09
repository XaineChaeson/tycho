// Prevents false confirmation and unsafe actions when either recovery input has no current reading.
import { screen, waitFor, within } from '@testing-library/react';
import { expect, test } from 'vitest';
import { deferred, holdClock, IDLE_STATE, open, pass, refusal } from '@/test/harness';
import { POLL_MS } from '@/lib/queries';

const machines = { machines: [], pools: [], invites: [] };
const accounts = { accounts: [], executors: [], logical_accounts: [] };
const recovery = () => within(screen.getByText('恢复待核实状态').closest('section')!);

test.each(['/api/state', '/api/machines'])('waits for %s before confirming, even when the other query has finished', async (path) => {
  const delayed = deferred();
  holdClock();
  const { waiting } = open('#/compute?tab=machines', call => {
    if (call.path === path) return delayed.promise;
    if (call.path === '/api/accounts') return accounts;
    if (call.path === '/api/machines') return machines;
    return undefined;
  });
  await waitFor(() => expect(waiting(path)).toBeGreaterThan(0));
  expect(await screen.findByText('正在核对…')).toBeInTheDocument();
  expect(recovery().queryByText('已确认')).toBeNull();
  delayed.resolve(path === '/api/state' ? IDLE_STATE : machines);
  await waitFor(() => expect(screen.queryByText('恢复待核实状态')).toBeNull());
});

test.each(['/api/state', '/api/machines'])('shows a read failure when %s returns 503, including after an earlier success', async (path) => {
  let failing = true;
  holdClock();
  open('#/compute?tab=machines', call => {
    if (call.path === path && failing) throw refusal('服务暂不可用', 503);
    if (call.path === '/api/accounts') return accounts;
    if (call.path === '/api/machines') return machines;
    return undefined;
  });
  expect(await screen.findByText('无法读取核对所需的数据。')).toBeInTheDocument();
  expect(recovery().queryByText('已确认')).toBeNull();
  failing = false;
  await pass(POLL_MS);
  await waitFor(() => expect(screen.queryByText('恢复待核实状态')).toBeNull());
  failing = true;
  await pass(POLL_MS);
  expect(await screen.findByText('刷新失败，显示上次成功读取的数据。')).toBeInTheDocument();
  expect(recovery().queryByText('已确认')).toBeNull();
});

test.each([
  [null, true],
  ['http://localhost:8787', true],
  ['http://127.0.0.1:8787', true],
  ['http://[::1]:8787', true],
  ['https://host.example.test', false],
] as const)('join command preserves %s and explains addresses that only reach this host', async (publicUrl, localOnly) => {
  const { user } = open('#/compute?tab=machines', call => {
    if (call.path === '/api/accounts') return accounts;
    if (call.path === '/api/machines') return { ...machines, public_url: publicUrl };
    return undefined;
  });
  await screen.findByText('尚未接入任何执行机器。');
  await user.click(screen.getByRole('button', { name: '接入机器' }));
  expect(screen.getByText(`tycho node join --to ${publicUrl || window.location.origin}`)).toBeVisible();
  const configure = screen.queryByRole('link', { name: '配置可达地址' });
  if (localOnly) {
    expect(configure).toHaveAttribute('href', '#/system/channels?setting=http.publicUrl');
    expect(screen.getByText(/它指向远端机器自己/)).toBeVisible();
  } else {
    expect(configure).toBeNull();
  }
});

test('a fresh running count blocks removal even with no pending output or task links', async () => {
  holdClock();
  let active = 0;
  const { user, calls } = open('#/compute?tab=machines', call => {
    if (call.path === '/api/accounts') return accounts;
    if (call.path === '/api/machines') return { ...machines, machines: [{
      id: 'worker', uid: 'registered-worker', active_runs: active, node: { connected: true, reported_runs: active },
    }] };
    return undefined;
  });
  await user.click(await screen.findByText('机器管理'));
  await user.click(screen.getByRole('button', { name: '移除机器' }));
  const confirm = within(screen.getByRole('dialog', { name: /确认移除/ })).getByRole('button', { name: '确认移除' });
  expect(confirm).toBeEnabled();
  active = 2;
  await pass(POLL_MS);
  expect(confirm).toBeDisabled();
  await user.click(confirm);
  expect(calls.some(call => call.method === 'DELETE')).toBe(false);
  await user.click(screen.getByRole('button', { name: '取消' }));
  await user.click(screen.getByRole('button', { name: /移除机器/ }));
  const reason = within(screen.getByRole('dialog', { name: /移除机器/ }));
  expect(reason.getByText(/在跑 2 轮/)).toBeVisible();
  expect(reason.getByRole('link', { name: '查看任务' })).toHaveAttribute('href', '#/dispatch?machine=worker');
});
