// A restored AI row must accept one fresh E, even if unrelated reads lag.
// Old selections, held keys and failed reads must never send a second batch.
import { act, fireEvent, screen, waitFor } from '@testing-library/react';
import { expect, test, vi } from 'vitest';
import { QueryClient } from '@tanstack/react-query';
import { approvalsQuery, overviewQuery } from '@/lib/queries';
import { deferred, go, holdClock, open, pass, shellStream, type Handler } from '@/test/harness';
// Load the lazy route before the interaction clock starts on a cold test worker.
import '../inbox/index.tsx';

const review = '/api/inbox/review';
const undo = '/api/inbox/undo-review';
const all = () => screen.getByRole('button', { name: '全部标为已阅' });
const row = (name: string) => screen.queryByRole('button', { name: new RegExp(name) });
const press = (repeat = false) => fireEvent.keyDown(window, { key: 'e', repeat });

function stage(handle: Handler) {
  holdClock();
  const cards = ['甲', '乙', '丙'].map((name, i) => ({
    id: name, project_id: i ? 'b' : 'a', task_title: name + '的值班记录', state: 'answered',
    answered_via: 'router', questions: [], answers: ['已核对'], decided_at: new Date(Date.now() - i * 1000).toISOString(),
  }));
  const app = open('#/inbox?filter=ai', call => {
    if (call.path === '/api/projects') return { projects: [{ id: 'a', name: '一组' }, { id: 'b', name: '二组' }] };
    return handle(call) ?? (call.path === '/api/approvals' ? { approvals: cards } : undefined);
  });
  return { ...app, cards };
}

test('undo restores keyboard and button together before overview, sidebar or unassigned finish', async () => {
  const slow = deferred();
  let phase = 'initial';
  const { calls, user, waiting, cards } = stage(call => {
    if (call.path === review) { phase = 'marked'; return { token: 'batch' }; }
    if (call.path === undo) { phase = 'restored'; return { restored: 3 }; }
    if (phase === 'marked' && call.path === '/api/approvals') return { approvals: [] };
    if (phase === 'restored' && ['/api/overview', '/api/projects?view=sidebar', '/api/messages/unassigned'].includes(call.path)) return slow.promise;
  });
  await screen.findByRole('heading', { name: '甲的值班记录' });
  await user.click(all());
  await user.click(await screen.findByRole('button', { name: '撤销' }));
  await screen.findByRole('heading', { name: '甲的值班记录' });
  expect(waiting('/api/overview')).toBeGreaterThan(0);
  await user.click(row('乙的值班记录')!);
  press();
  expect(calls).toEqual([
    { method: 'POST', path: review, body: { ids: cards.map(c => c.id) } },
    { method: 'POST', path: undo, body: { token: 'batch' } },
    { method: 'POST', path: review, body: { ids: ['乙'] } },
  ]);
  slow.resolve(undefined);
  await waitFor(() => expect(waiting('/api/overview')).toBe(0));
});

test('overview alone cannot unlock stale rows, failed approval refresh requires a read, never a replay', async () => {
  const write = deferred(), read = deferred();
  let phase = 'initial';
  const { calls, cards, waiting, user } = stage(call => {
    if (call.path === review) { phase = 'writing'; return write.promise; }
    if (call.path === '/api/approvals' && phase === 'writing') return read.promise;
    if (call.path === '/api/approvals' && phase === 'retry') return { approvals: cards.slice(2) };
  });
  await screen.findByRole('heading', { name: '甲的值班记录' });
  press();
  press();
  expect(all()).toBeDisabled();
  expect(screen.queryByRole('button', { name: '撤销' })).toBeNull();
  write.resolve({ token: 'batch' });
  await waitFor(() => expect(waiting('/api/approvals')).toBe(1));
  expect(waiting('/api/overview')).toBe(0);
  expect(all()).toBeDisabled();
  press();
  read.reject(new Error('审批读取失败'));
  await screen.findByText(/审批读取失败/);
  expect(all()).toBeDisabled();
  press();
  phase = 'retry';
  await user.click(screen.getByRole('button', { name: '重试' }));
  await waitFor(() => expect(all()).toBeEnabled());
  expect(row('乙的值班记录')).toBeNull();
  press(true);
  press();
  await pass();
  expect(calls).toHaveLength(1);
  await user.click(row('丙的值班记录')!);
  press();
  expect(calls.at(-1)?.body).toEqual({ ids: ['丙'] });
});

test('switching agent and editing a filter during a write preserves the new checked subset', async () => {
  const write = deferred();
  let marked = false;
  const { calls, cards, user } = stage(call => {
    if (call.path === review) { marked = true; return write.promise; }
    if (call.path === '/api/approvals' && marked) return { approvals: cards.slice(1) };
    if (call.path === '/api/overview' && marked) throw new Error('概览读取失败');
  });
  await screen.findByRole('heading', { name: '甲的值班记录' });
  press();
  await user.selectOptions(screen.getByRole('combobox', { name: '按智能体筛选收件箱' }), 'b');
  await user.type(screen.getByRole('searchbox'), 'e');
  await user.clear(screen.getByRole('searchbox'));
  await user.click(screen.getByRole('checkbox', { name: /丙的值班记录/ }));
  write.resolve({ token: 'one' });
  await screen.findByText(/概览读取失败/);
  expect(screen.getByRole('checkbox', { name: /丙的值班记录/ })).toBeChecked();
  expect(all()).toBeEnabled();
  press();
  expect(calls.map(c => c.body)).toEqual([{ ids: ['甲'] }, { ids: ['丙'] }]);
});


test('a mixed queue waits only for the target source and stays usable during the next SSE read', async () => {
  const overview = deferred(), background = deferred();
  let phase = 'initial';
  const { user, cards, calls, waiting } = stage(call => {
    if (call.path === review) { phase = 'marked'; return { token: 'batch' }; }
    if (call.path === '/api/overview') return phase === 'initial' ? { recent_decisions: [{
      id: 'extra', task_title: '另一个结论', state: 'answered', answered_via: 'router',
      questions: [], answers: ['已核对'], decided_at: new Date(Date.now() - 60000).toISOString(),
    }] } : overview.promise;
    if (call.path === '/api/approvals' && phase === 'marked') return { approvals: cards.slice(1) };
    if (call.path === '/api/approvals' && phase === 'background') return background.promise;
  });
  await screen.findByRole('heading', { name: '甲的值班记录' });
  await screen.findByRole('button', { name: /另一个结论/ });
  press();
  await waitFor(() => expect(row('甲的值班记录')).toBeNull());
  await user.click(row('另一个结论')!);
  press();
  expect(all()).toBeDisabled();
  phase = 'background';
  shellStream().emit('changed', { domain: 'approvals' });
  await pass(250);
  expect(waiting('/api/approvals')).toBe(1);
  await user.click(screen.getByRole('checkbox', { name: /乙的值班记录/ }));
  expect(screen.getByRole('button', { name: '标为已阅' })).toBeEnabled();
  press();
  expect(calls.map(c => c.body)).toEqual([{ ids: ['甲'] }, { ids: ['乙'] }]);
  background.resolve({ approvals: cards.slice(2) });
  overview.resolve(undefined);
});

test('typing, open dialogs and repeat keydowns never mark the selection', async () => {
  const { user, calls } = stage(() => undefined);
  await screen.findByRole('heading', { name: '甲的值班记录' });
  await user.type(screen.getByRole('searchbox'), 'e');
  await user.clear(screen.getByRole('searchbox'));
  await user.click(row('甲的值班记录')!);
  press(true);
  const dialog = document.createElement('dialog');
  document.body.append(dialog);
  try {
    dialog.open = true;
    press();
    await pass();
    expect(calls).toHaveLength(0);
  } finally { dialog.remove(); }
});

test('searching during a write with an explicit selection must not advance to a newly filtered row', async () => {
  const write = deferred();
  let marked = false;
  const { user, cards, calls } = stage(call => {
    if (call.path === review) { marked = true; return write.promise; }
    if (call.path === '/api/approvals' && marked) return { approvals: cards.slice(1) };
  });
  await screen.findByRole('heading', { name: '甲的值班记录' });
  const search = screen.getByRole('searchbox');
  await user.type(search, '值班');
  await user.click(row('甲的值班记录')!);
  press();
  await user.clear(search);
  await user.type(search, '乙');
  write.resolve({ token: 'batch' });
  await screen.findByRole('button', { name: '撤销' });
  await waitFor(() => expect(all()).toBeEnabled());
  expect(row('乙的值班记录')).toHaveAttribute('aria-pressed', 'false');
  press();
  await pass();
  expect(calls).toHaveLength(1);
});

function withClient(handle: Handler) {
  const mount = vi.spyOn(QueryClient.prototype, 'mount');
  try {
    const app = stage(handle);
    return { ...app, client: mount.mock.instances.at(-1) as QueryClient };
  } finally { mount.mockRestore(); }
}

test('a cancelled post-write read reverts to idle success without authorizing the next E or batch', async () => {
  const slow = deferred();
  let phase = 'start';
  const { client, calls, cards, user } = withClient(call => {
    if (call.path === review) { phase = 'held'; return { token: 'batch' }; }
    if (call.path === '/api/approvals' && phase === 'held') return slow.promise;
    if (call.path === '/api/approvals' && phase === 'retry') return { approvals: cards.slice(1) };
  });
  await screen.findByRole('heading', { name: '甲的值班记录' });
  const before = client.getQueryState(approvalsQuery.queryKey)!.dataUpdateCount;
  press();
  await screen.findByRole('button', { name: '撤销' });
  await act(() => client.cancelQueries(approvalsQuery));
  await pass();
  expect(client.getQueryState(approvalsQuery.queryKey)).toMatchObject({
    status: 'success', fetchStatus: 'idle', dataUpdateCount: before,
  });
  await user.click(row('甲的值班记录')!);
  press();
  await pass();
  expect(calls.map(c => c.body)).toEqual([{ ids: ['甲'] }]);
  expect(all()).toBeDisabled();
  phase = 'retry';
  await user.click(screen.getByRole('button', { name: '重试' }));
  await waitFor(() => expect(all()).toBeEnabled());
  slow.resolve({ approvals: cards });
  await pass();
  expect(row('甲的值班记录')).toBeNull();
  expect(calls).toHaveLength(1);
  await user.click(row('乙的值班记录')!);
  press();
  expect(calls.at(-1)?.body).toEqual({ ids: ['乙'] });
});

test('a return to the inbox during a cancelled read waits for a successful SSE replacement', async () => {
  const stale = deferred(), replacement = deferred();
  let phase = 'start';
  const { client, cards, calls, user, waiting } = withClient(call => {
    if (call.path === review) { phase = 'waiting'; return { token: 'batch' }; }
    if (call.path === '/api/approvals' && phase !== 'start') return phase === 'replace' ? replacement.promise : stale.promise;
  });
  await screen.findByRole('heading', { name: '甲的值班记录' });
  press();
  await screen.findByRole('button', { name: '撤销' });
  await act(() => client.cancelQueries(approvalsQuery));
  await go('#/dispatch');
  await waitFor(() => expect(row('甲的值班记录')).toBeNull());
  await go('#/inbox?filter=ai');
  await screen.findByRole('heading', { name: '甲的值班记录' });
  expect(all()).toBeDisabled();
  press();
  phase = 'replace';
  const previous = waiting('/api/approvals');
  shellStream().emit('changed', { domain: 'approvals' });
  await pass(250);
  expect(waiting('/api/approvals')).toBeGreaterThan(previous);
  expect(all()).toBeDisabled();
  replacement.resolve({ approvals: cards.slice(1) });
  await waitFor(() => expect(all()).toBeEnabled());
  stale.resolve({ approvals: cards });
  await pass();
  expect(calls).toHaveLength(1);
  expect(row('甲的值班记录')).toBeNull();
  await user.click(row('乙的值班记录')!);
  press();
  expect(calls.at(-1)?.body).toEqual({ ids: ['乙'] });
});

test('only overview-only IDs wait for a cancelled overview, even with distinct copies of one card', async () => {
  let marked = false;
  const slow = deferred();
  const { client, cards, calls, user } = withClient(call => {
    if (call.path === review) { marked = true; return { token: 'batch' }; }
    if (call.path === '/api/approvals' && marked) return { approvals: cards.slice(1) };
    if (call.path === '/api/overview') return marked ? slow.promise : { recent_decisions: [
      { ...cards[1], task_title: '过期标题' }, { ...cards[2], id: '丁', task_title: '独有记录' },
    ] };
  });
  await screen.findByRole('heading', { name: '甲的值班记录' });
  await screen.findByRole('button', { name: /独有记录/ });
  expect(row('过期标题')).toBeNull();
  press();
  await waitFor(() => expect(row('甲的值班记录')).toBeNull());
  await act(() => client.cancelQueries(overviewQuery));
  await user.click(row('独有记录')!);
  press();
  await pass();
  expect(calls).toHaveLength(1);
  expect(all()).toBeDisabled();
  await user.click(screen.getByRole('checkbox', { name: /乙的值班记录/ }));
  expect(screen.getByRole('button', { name: '标为已阅' })).toBeEnabled();
  press();
  expect(calls.map(c => c.body)).toEqual([{ ids: ['甲'] }, { ids: ['乙'] }]);
  slow.resolve(undefined);
});

test('same-frame keydowns and a remount cannot bypass a pending POST', async () => {
  const write = deferred();
  const { calls } = stage(call => call.path === review ? write.promise : undefined);
  await screen.findByRole('heading', { name: '甲的值班记录' });
  act(() => {
    for (const key of ['e', 'e']) window.dispatchEvent(new KeyboardEvent('keydown', { key }));
    all().click();
  });
  expect(calls).toHaveLength(1);
  await go('#/dispatch');
  await waitFor(() => expect(row('甲的值班记录')).toBeNull());
  await go('#/inbox?filter=ai');
  await screen.findByRole('heading', { name: '甲的值班记录' });
  press();
  expect(calls).toHaveLength(1);
  expect(all()).toBeDisabled();
  write.resolve({ token: 'batch' });
  await waitFor(() => expect(all()).toBeEnabled());
});

test('undo with an interrupted read needs a refresh even when the replacement returns identical data', async () => {
  const slow = deferred();
  let phase = 'start';
  const { client, calls, cards, user } = withClient(call => {
    if (call.path === review) { phase = 'marked'; return { token: 'batch' }; }
    if (call.path === undo) { phase = 'undo'; return { restored: 0 }; }
    if (call.path === '/api/approvals' && phase === 'undo') return slow.promise;
    if (call.path === '/api/approvals' && phase !== 'start') return { approvals: cards.slice(1) };
  });
  await screen.findByRole('heading', { name: '甲的值班记录' });
  press();
  await waitFor(() => expect(row('甲的值班记录')).toBeNull());
  await user.click(screen.getByRole('button', { name: '撤销' }));
  await screen.findByText(/已撤回 0\/1 项/);
  await act(() => client.cancelQueries(approvalsQuery));
  await screen.findByText(/列表刷新中断/);
  press();
  await pass();
  expect(all()).toBeDisabled();
  expect(calls.map(c => c.body)).toEqual([{ ids: ['甲'] }, { token: 'batch' }]);
  phase = 'refresh';
  await user.click(screen.getByRole('button', { name: '重试' }));
  await waitFor(() => expect(all()).toBeEnabled());
  slow.resolve({ approvals: cards });
  await pass();
  expect(calls).toHaveLength(2);
  expect(row('甲的值班记录')).toBeNull();
});

test('cancelled overview after undo offers a read even while the restored extra row is still hidden', async () => {
  let phase = 'start';
  const held = deferred();
  const { client, calls, cards, user, waiting } = withClient(call => {
    if (call.path === review) { phase = 'marked'; return { token: 'extra' }; }
    if (call.path === undo) { phase = 'undo'; return { restored: 1 }; }
    if (call.path === '/api/overview') return phase === 'undo' ? held.promise : { recent_decisions: [
      { ...cards[1], id: '丁', task_title: '独有记录', reviewed_at: phase === 'marked' ? new Date().toISOString() : null },
    ] };
  });
  const extra = await screen.findByRole('button', { name: /独有记录/ });
  await user.click(extra);
  press();
  await waitFor(() => expect(row('独有记录')).toBeNull());
  await user.click(screen.getByRole('button', { name: '撤销' }));
  await waitFor(() => expect(waiting('/api/overview')).toBe(1));
  await act(() => client.cancelQueries(overviewQuery));
  await waitFor(() => expect(all()).toBeEnabled());
  await pass();
  expect(screen.getByRole('alert')).toHaveTextContent('列表刷新中断');
  phase = 'retry';
  await user.click(screen.getByRole('button', { name: '重试' }));
  await screen.findByRole('button', { name: /独有记录/ });
  held.resolve({ recent_decisions: [] });
  await pass();
  expect(calls.map(c => c.body)).toEqual([{ ids: ['丁'] }, { token: 'extra' }]);
});

test('equal decision timestamps preserve overview ordering but the approval page owns the content', async () => {
  const at = new Date().toISOString();
  const { cards, calls } = stage(call => {
    if (call.path === '/api/approvals') return { approvals: cards.map(card => ({ ...card, decided_at: at })) };
    if (call.path === '/api/overview') return { recent_decisions: [
      { ...cards[1], task_title: '旧标题', decided_at: at }, { ...cards[0], decided_at: at },
    ] };
    if (call.path === review) return { token: 'batch' };
  });
  await screen.findByRole('heading', { name: '乙的值班记录' });
  expect(row('旧标题')).toBeNull();
  press();
  expect(calls.map(c => c.body)).toEqual([{ ids: ['乙'] }]);
});

test('retrying an interrupted overview keeps the in-flight undo read and its loading status', async () => {
  const pending = deferred(), overview = deferred();
  let phase = 'start', reads = 0, overviews = 0;
  const { client, cards, calls, user, waiting } = withClient(call => {
    if (call.path === review) { phase = 'marked'; return { token: 'batch' }; }
    if (call.path === undo) { phase = 'undo'; return { restored: 1 }; }
    if (call.path === '/api/approvals' && phase === 'marked') return { approvals: cards.slice(1) };
    if (phase !== 'undo') return;
    if (call.path === '/api/approvals') { reads++; return pending.promise; }
    if (call.path === '/api/overview' && ++overviews === 1) return overview.promise;
  });
  await screen.findByRole('heading', { name: '甲的值班记录' });
  press();
  await waitFor(() => expect(row('甲的值班记录')).toBeNull());
  await user.click(screen.getByRole('button', { name: '撤销' }));
  await waitFor(() => expect(waiting('/api/approvals')).toBe(1));
  await act(() => client.cancelQueries(overviewQuery));
  expect(await screen.findByRole('alert')).toHaveTextContent('列表刷新中断');
  expect(all()).toBeDisabled();
  press();
  await pass();
  expect(calls).toHaveLength(2);
  const status = document.querySelector('.triage-tools [role=status]');
  expect(status).toHaveTextContent('加载中');
  expect(status).toBeVisible();
  await user.click(screen.getByRole('button', { name: '重试' }));
  await waitFor(() => expect(screen.queryByRole('alert')).toBeNull());
  expect(overviews).toBe(2);
  expect(reads).toBe(1);
  expect(all()).toBeDisabled();
  pending.resolve({ approvals: cards });
  await waitFor(() => expect(all()).toBeEnabled());
  expect(status).toBeEmptyDOMElement();
  expect(calls).toHaveLength(2);
  await user.click(row('甲的值班记录')!);
  press();
  expect(calls.map(c => c.body)).toEqual([{ ids: ['甲'] }, { token: 'batch' }, { ids: ['甲'] }]);
  overview.resolve({});
});
