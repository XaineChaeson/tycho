// Recovery never submits the default, even when an older service only supports reading.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { expect, test, vi } from 'vitest';
import { deferred, refusal, serve } from '@/test/harness';
import { ChatChoice, chatChoiceUrl } from '../chat/chat-choice';

const url = chatChoiceUrl('p', 'lead');
const selection = { executor: 'claude', model: 'sample', effort: 'high' };
const empty = { selection, requested: selection, inherited: {}, models: [], groups: [], problem: '报告过期' };
const ready = { ...empty, problem: null, groups: [{ executor: 'claude', models: [{ id: 'sample', efforts: ['high'] }] }] };
const picker = () => screen.getByRole('button', { name: /选择执行器和模型/ });
function mount() {
  const client = new QueryClient();
  const show = (path: string, topic: string) => <QueryClientProvider client={client}>
    <ChatChoice key={path + topic} url={path} topic={topic} initial={empty} />
  </QueryClientProvider>;
  const view = render(show(url, 'a'));
  return { client, user: userEvent.setup(), switchTo: (path: string, topic: string) => view.rerender(show(path, topic)) };
}

test('recheck uses one scoped probe and restores choices without saving', async () => {
  const pending = deferred();
  const { calls, reads } = serve(c => c.method === 'GET' ? { ...empty, topic: 'a', check: { kind: 'machine', key: 'stamp' } } : pending.promise);
  const { user } = mount();
  await user.click(picker());
  await user.dblClick(await screen.findByRole('button', { name: '刷新机器报告' }));
  expect(screen.getByRole('status')).toHaveTextContent(/正在/);
  pending.resolve({ ...ready, topic: 'a' });
  expect(await screen.findByRole('button', { name: 'high' })).toHaveAttribute('aria-pressed', 'true');
  expect(calls).toEqual([{ path: url, method: 'POST', body: { topic: 'a', key: 'stamp' } }]);
  expect(reads).toEqual([url]);
  await user.keyboard('{Escape}');
  await waitFor(() => expect(picker()).toHaveFocus());
  expect(picker()).toHaveTextContent('sample · high');
});

test('legacy answers allow only re-reading, a refusal does not offer stale choices', async () => {
  let attempt = 0;
  const { calls, reads } = serve(() => {
    if (++attempt === 2) throw refusal('private details', 403);
    return attempt === 1 ? empty : ready;
  });
  const { user } = mount();
  await user.click(picker());
  await user.click(await screen.findByRole('button', { name: '重新核对' }));
  await screen.findByText(/无权|拒绝/);
  expect(screen.queryByText(/private/)).toBeNull();
  await user.click(screen.getByRole('button', { name: '重新核对' }));
  await screen.findByRole('button', { name: 'sample' });
  expect(calls).toEqual([]);
  expect(reads).toHaveLength(3);
});

for (const [name, path, topic] of [['topic', url, 'b'], ['project', chatChoiceUrl('q', 'lead'), 'a'],
  ['role', chatChoiceUrl('p', null), 'a']] as const) {
  test('a late probe cannot populate the new ' + name, async () => {
    const pending = deferred();
    let first = true;
    const { calls, waiting } = serve(c => {
      if (c.method === 'POST') return pending.promise;
      if (!first) return { ...empty, topic, selection: null, problem: '当前机器离线' };
      first = false;
      return { ...empty, topic: 'a', check: { kind: 'catalog', key: 'one' } };
    });
    const { user, switchTo } = mount();
    await user.click(picker());
    await user.click(await screen.findByRole('button', { name: '刷新账号目录' }));
    switchTo(path, topic);
    await user.click(picker());
    await screen.findByText('当前机器离线');
    pending.resolve({ ...ready, topic: 'a' });
    await waitFor(() => expect(waiting()).toBe(0));
    expect(screen.queryByRole('button', { name: 'sample' })).toBeNull();
    expect(picker()).toHaveTextContent('跟随默认');
    expect(calls).toHaveLength(1);
  });
}

test('a mismatched topic cannot be edited, an explicit reset is a separate write', async () => {
  let first = true;
  const { calls } = serve(c => {
    if (c.method === 'PUT') return { ...ready, selection: null };
    const topic = first ? 'old' : 'a';
    first = false;
    return { ...empty, topic };
  });
  const { user } = mount();
  await user.click(picker());
  await screen.findByText(/话题已变更/);
  expect(screen.getByRole('button', { name: '跟随默认' })).toBeDisabled();
  await user.click(screen.getByRole('button', { name: '重新核对' }));
  await screen.findByText('报告过期');
  expect(calls).toEqual([]);
  await user.click(screen.getByRole('button', { name: '跟随默认' }));
  await waitFor(() => expect(picker()).toHaveTextContent('跟随默认'));
  expect(calls).toEqual([{ method: 'PUT', path: url, body: { topic: 'a', selection: null } }]);
});

test('a timed out response cannot restore options and retry only reads', async () => {
  const late = deferred();
  const { calls, reads } = serve(c => c.method === 'POST' ? late.promise :
    { ...empty, topic: 'a', check: { kind: 'machine', key: 'one' } });
  const { user } = mount();
  await user.click(picker());
  const probe = await screen.findByRole('button', { name: '刷新机器报告' });
  const deadline = new AbortController();
  const timeout = vi.spyOn(AbortSignal, 'timeout').mockReturnValueOnce(deadline.signal);
  try {
    await user.click(probe);
    deadline.abort(new DOMException('timeout', 'TimeoutError'));
    late.resolve({ ...ready, topic: 'a' });
    await screen.findByText(/核对超时/);
    expect(screen.queryByRole('button', { name: 'sample' })).toBeNull();
    await user.click(screen.getByRole('button', { name: '重新核对' }));
    await screen.findByRole('button', { name: '刷新机器报告' });
    expect(calls).toHaveLength(1);
    expect(reads).toHaveLength(2);
  } finally {
    timeout.mockRestore();
  }
});

test('opening a healthy menu twice reuses the current topic read', async () => {
  const { reads, calls } = serve(() => ({ ...ready, topic: 'a' }));
  const { user } = mount();
  for (let i = 0; i < 2; ++i) {
    await user.click(picker());
    await screen.findByRole('button', { name: 'sample' });
    await user.keyboard('{Escape}');
    await waitFor(() => expect(picker()).toHaveFocus());
  }
  expect(reads).toEqual([url]);
  expect(calls).toEqual([]);
});

test('a live invalidation during a probe does not replace its result with an earlier report', async () => {
  const pending = deferred();
  const { calls, reads } = serve(c => c.method === 'POST' ? pending.promise :
    { ...empty, topic: 'a', check: { kind: 'machine', key: 'stamp' } });
  const { user, client } = mount();
  await user.click(picker());
  await user.click(await screen.findByRole('button', { name: '刷新机器报告' }));
  await waitFor(() => expect(calls).toHaveLength(1));
  const refresh = client.invalidateQueries({ queryKey: ['chat-choice'] });
  pending.resolve({ ...ready, topic: 'a' });
  await refresh;
  expect(reads).toEqual([url]);
  expect(calls).toHaveLength(1);
  expect(await screen.findByRole('button', { name: 'high' })).toHaveAttribute('aria-pressed', 'true');
});
