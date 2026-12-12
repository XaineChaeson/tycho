// From an empty task, a model with no usable default must wait for an explicit effort before writing.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { expect, test } from 'vitest';
import { refusal, serve } from '@/test/harness';
import { ChatChoice } from '../chat/chat-choice';

const url = '/api/tasks/task/chat-model';
const explicit = { id: 'sample', requiresEffort: true, efforts: ['medium', 'high'] };
const button = (name: string | RegExp) => screen.getByRole('button', { name });
const picker = () => button(/选择执行器和模型/);

function stage() {
  const query = new QueryClient();
  let groups = [
    { executor: 'codex', models: [explicit, { id: 'regular' }] },
    { executor: 'gemini', models: [{ id: 'sample' }] },
  ];
  let selection: unknown = null;
  let rejected = false;
  const { calls } = serve((call) => {
    if (call.path !== url) return;
    if (call.method === 'PUT') {
      if (rejected || !groups.length) throw refusal('所选组合不可用');
      selection = (call.body as { selection: unknown }).selection;
    }
    return { selection, requested: selection ?? {}, groups, models: [], inherited: {}, problem: null };
  });
  render(<QueryClientProvider client={query}><ChatChoice url={url} /></QueryClientProvider>);
  return {
    user: userEvent.setup(),
    calls,
    reject: () => { rejected = true; },
    revoke: () => { groups = []; },
  };
}

test('the keyboard can choose an effort with one atomic write, preserving the saved value on cancel', async () => {
  const { user, calls } = stage();
  await user.click(picker());
  const model = await screen.findByRole('button', { name: /^sample/ });
  model.focus();
  await user.keyboard('{Enter}');
  expect(model).toHaveAttribute('aria-expanded', 'true');
  expect(calls).toEqual([]);
  await user.tab();
  expect(button('medium')).toHaveFocus();
  await user.tab();
  await user.keyboard('{Enter}');
  await waitFor(() => expect(picker()).toHaveTextContent('codex · sample · high'));
  expect(calls).toEqual([{ method: 'PUT', path: url, body: { selection: { executor: 'codex', model: 'sample', effort: 'high' } } }]);
  await user.click(picker());
  await user.click(button(/^sample/));
  expect(button('high')).toHaveAttribute('aria-pressed', 'true');
  await user.keyboard('{Escape}');
  await waitFor(() => expect(picker()).toHaveFocus());
  await user.click(picker());
  expect(button(/^sample/)).toHaveAttribute('aria-expanded', 'false');
  expect(picker()).toHaveTextContent('codex · sample · high');
  expect(calls).toHaveLength(1);
});

test('switching executors drops the draft even for identical names, and a default still takes one click', async () => {
  const { user, calls } = stage();
  await user.click(picker());
  await user.click(await screen.findByRole('button', { name: /^sample/ }));
  expect(button('high')).toBeVisible();
  await user.click(button('gemini'));
  await user.click(button('codex'));
  expect(button(/^sample/)).toHaveAttribute('aria-expanded', 'false');
  await user.click(button('regular'));
  await waitFor(() => expect(picker()).toHaveTextContent('codex · regular'));
  expect(calls).toEqual([{ method: 'PUT', path: url, body: { selection: { executor: 'codex', model: 'regular' } } }]);
});

test('revocation before save removes stale options and keeps the previous selection', async () => {
  const { user, calls, revoke } = stage();
  await user.click(picker());
  await user.click(await screen.findByRole('button', { name: 'regular' }));
  await waitFor(() => expect(picker()).toHaveTextContent('codex · regular'));
  await user.click(picker());
  await user.click(button(/^sample/));
  revoke();
  await user.click(button('high'));
  expect(await screen.findByText('所选组合不可用')).toBeVisible();
  expect(screen.queryByRole('button', { name: 'high' })).toBeNull();
  expect(picker()).toHaveTextContent('codex · regular');
  expect(calls).toHaveLength(2);
});

test('a failed save does not silently switch the executor being browsed', async () => {
  const { user, reject } = stage();
  await user.click(picker());
  await user.click(await screen.findByRole('button', { name: 'gemini' }));
  reject();
  await user.click(button('sample'));
  expect(await screen.findByText('所选组合不可用')).toBeVisible();
  expect(button('gemini')).toHaveAttribute('aria-pressed', 'true');
});
