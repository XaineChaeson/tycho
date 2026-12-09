// Failed optimistic edits must reveal the latest confirmed value, including concurrent server changes.
import { QueryClient, QueryClientProvider, useQuery } from '@tanstack/react-query';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { expect, test, vi } from 'vitest';
import { deferred } from '@/test/harness';
import { ApiError } from './api';
import { useInlineMutation } from './inline-edit';

test.each([409, 412, 500])('rolls back and refreshes version conflicts (%i)', async status => {
  const client = new QueryClient();
  const key = ['settings', 'display-name'];
  client.setQueryData(key, '原名');
  const read = vi.fn(async () => '服务器上的新名');
  const pending = deferred<string>();
  function Field() {
    const query = useQuery({ queryKey: key, queryFn: read, staleTime: Infinity });
    const edit = useInlineMutation({ queryKey: key, value: query.data!, save: () => pending.promise });
    return <><button onClick={() => edit.commit('草稿')}>{edit.value}</button>{edit.error && <span role="alert">{edit.error}</span>}</>;
  }
  render(<QueryClientProvider client={client}><Field /></QueryClientProvider>);
  fireEvent.click(screen.getByRole('button', { name: '原名' }));
  expect(await screen.findByRole('button', { name: '草稿' })).toBeVisible();
  await act(async () => pending.reject(new ApiError('写入失败', status, {})));
  expect(await screen.findByRole('alert')).toHaveTextContent('写入失败');
  expect(await screen.findByRole('button', { name: status === 500 ? '原名' : '服务器上的新名' })).toBeVisible();
  expect(read).toHaveBeenCalledTimes(status === 500 ? 0 : 1);
});

test('previews the submitted value until the server returns its canonical spelling', async () => {
  const client = new QueryClient();
  const key = ['skill', 'name'];
  client.setQueryData(key, '原名');
  const pending = deferred<string>();
  const save = vi.fn((_value: string) => pending.promise);
  function Field() {
    const { data } = useQuery<string>({ queryKey: key, enabled: false });
    const edit = useInlineMutation({ queryKey: key, value: data!, save });
    return <button onClick={() => edit.commit(' release ')}>{edit.value}</button>;
  }
  render(<QueryClientProvider client={client}><Field /></QueryClientProvider>);
  fireEvent.click(screen.getByRole('button', { name: '原名' }));
  expect(await screen.findByRole('button', { name: 'release' })).toBeVisible();
  expect(save.mock.calls[0]?.[0]).toBe(' release ');
  await act(async () => pending.resolve('Release'));
  expect(await screen.findByRole('button', { name: 'Release' })).toBeVisible();
  expect(client.getQueryData(key)).toBe('Release');
});
