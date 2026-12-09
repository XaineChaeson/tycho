// A rejected save or a cancelled navigation must preserve the open editor and its draft.
import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { createMemoryRouter, RouterProvider } from 'react-router';
import { expect, test, vi } from 'vitest';
import { Inspector } from '../inspector';

test('protects a dirty sheet across close, route change and document unload', async () => {
  const close = vi.fn();
  const discard = vi.fn();
  const save = vi.fn();
  const router = createMemoryRouter([
    { path: '/', element: <Inspector open dirty title="设置" onClose={close} onDiscard={discard} onSave={save} error="保存失败">
      <input aria-label="名称" defaultValue="草稿" />
    </Inspector> },
    { path: '/next', element: <p>下一页</p> },
  ]);
  const view = render(<RouterProvider router={router} />);
  const sheet = screen.getByRole('dialog');
  expect(sheet).toHaveAttribute('data-dirty', 'true');
  expect(within(sheet).getByRole('alert')).toHaveTextContent('保存失败');
  fireEvent.click(within(sheet).getByRole('button', { name: '保存' }));
  expect(save).toHaveBeenCalledTimes(1);
  const unload = new Event('beforeunload', { cancelable: true });
  window.dispatchEvent(unload);
  expect(unload.defaultPrevented).toBe(true);
  fireEvent.click(within(sheet).getByRole('button', { name: '关闭' }));
  fireEvent.click(within(screen.getByRole('alertdialog')).getByRole('button', { name: '取消' }));
  expect(screen.getByRole('textbox')).toHaveValue('草稿');
  expect(close).not.toHaveBeenCalled();
  await act(() => router.navigate('/next'));
  fireEvent.click(within(screen.getByRole('alertdialog')).getByRole('button', { name: '放弃更改' }));
  expect(await screen.findByText('下一页')).toBeVisible();
  expect(discard).toHaveBeenCalledOnce();
  view.unmount();
  router.dispose();
});
