// A failed side question retries its original quote and history even after the owner starts the next draft.
import { fireEvent, render, screen } from '@testing-library/react';
import { expect, test, vi } from 'vitest';
import { I18nProvider } from '@/lib/i18n';
import { refusal, serve } from '@/test/harness';
import { SideAskDrawer } from './side-ask-drawer';

test('retry preserves the failed request and the next draft', async () => {
  let refused = false;
  const { calls } = serve(call => {
    if (!call.path.endsWith('/side-ask')) return;
    if (!refused) {
      refused = true;
      throw refusal('连接中断', 503);
    }
    return { answer: '补发成功', executor: 'test', duration_ms: 100 };
  });
  render(<I18nProvider initialLocale="zh-CN"><SideAskDrawer open projectId="p1" leadId="a"
    initialQuote={{ excerpt: '原引用' }} onClose={vi.fn()} onPromoteToMain={vi.fn()} /></I18nProvider>);
  const input = screen.getByRole('textbox');
  fireEvent.change(input, { target: { value: '原问题' } });
  fireEvent.keyDown(input, { key: 'Enter' });
  await screen.findByRole('alert');
  fireEvent.click(screen.getByRole('button', { name: '移除引用' }));
  fireEvent.change(input, { target: { value: '下一问' } });
  fireEvent.click(screen.getByRole('button', { name: '重试此问' }));
  await screen.findByText('补发成功');
  expect(calls.map(call => call.body)).toEqual([calls[0]!.body, calls[0]!.body]);
  expect(input).toHaveValue('下一问');
  expect(screen.getAllByText('原问题')).toHaveLength(1);
});
