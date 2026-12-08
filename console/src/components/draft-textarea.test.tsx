// A controlled draft must grow and reset before paint, including on engines without field-sizing.
import { render, screen } from '@testing-library/react';
import { afterEach, expect, test, vi } from 'vitest';
import { DraftTextarea } from './draft-textarea';

afterEach(() => vi.restoreAllMocks());

test('fallback sizes the initial restored value, new lines and the cleared draft', () => {
  vi.stubGlobal('CSS', { supports: () => false });
  vi.spyOn(Element.prototype, 'scrollHeight', 'get').mockImplementation(function (this: HTMLTextAreaElement) {
    return this.value.split('\n').length * 20;
  });
  const draft = (value: string) => <DraftTextarea value={value} readOnly style={{ border: '1px solid' }} />;
  const { rerender } = render(draft('先前草稿\n下一行'));
  const box = screen.getByRole('textbox');
  expect(box).toHaveStyle({ height: '42px' });
  rerender(draft('甲\n乙\n丙'));
  expect(box).toHaveStyle({ height: '62px' });
  rerender(draft(''));
  expect(box.style.height).toBe('');
  expect(box).toHaveAttribute('rows', '1');
});

test('long drafts use native sizing with a viewport cap and immediate overflow scrolling', () => {
  vi.stubGlobal('CSS', { supports: () => true });
  const measure = vi.spyOn(Element.prototype, 'scrollHeight', 'get');
  render(<DraftTextarea value={'多行输入\n'.repeat(40)} readOnly />);
  const box = screen.getByRole('textbox');
  // jsdom exposes the style contract. The browser test checks its actual dimensions and caret.
  expect(box).toHaveClass('max-h-[min(260px,34vh)]', 'overflow-y-auto', 'transition-none');
  expect(box.style.height).toBe('');
  expect(measure).not.toHaveBeenCalled();
});
