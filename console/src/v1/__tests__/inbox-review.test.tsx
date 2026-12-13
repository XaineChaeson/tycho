// A restored AI row must accept one fresh E, even if unrelated reads lag.
// Old selections, held keys and failed reads must never send a second batch.
import { fireEvent, screen, waitFor } from '@testing-library/react';
import { expect, test } from 'vitest';
import { deferred, holdClock, open, pass, shellStream, type Handler } from '@/test/harness';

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
