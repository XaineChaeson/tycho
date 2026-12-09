// Selecting text inside a clipped panel must preserve its actions outside that panel.
import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { createRef } from 'react';
import { expect, test, vi } from 'vitest';
import { SelectionQuotePopover } from './selection-quote-popover';

test('the toolbar escapes the scroll container and quotes the latest selected range', () => {
  const root = createRef<HTMLDivElement>();
  const quote = vi.fn(() => true);
  render(<div ref={root}>
    <span data-quotable="" data-quote-source="Tycho" data-quote-source-key="router">Review the latest changes.</span>
    <SelectionQuotePopover rootRef={root} onQuote={quote} onSideAsk={vi.fn()} />
  </div>);
  const node = screen.getByText('Review the latest changes.').firstChild!;
  const select = (start: number, end: number) => {
    const range = document.createRange();
    range.setStart(node, start);
    range.setEnd(node, end);
    range.getBoundingClientRect = () => new DOMRect(30, 90, 24, 16);
    act(() => {
      const selection = window.getSelection()!;
      selection.removeAllRanges();
      selection.addRange(range);
      document.dispatchEvent(new Event('selectionchange'));
    });
  };
  select(0, 6);
  const toolbar = screen.getByRole('toolbar');
  expect(root.current).not.toContainElement(toolbar);
  select(11, 17);
  fireEvent.click(within(toolbar).getByRole('button', { name: '引用' }));
  expect(quote).toHaveBeenCalledWith(expect.objectContaining({ excerpt: 'latest', source: 'Tycho' }));
  expect(screen.queryByRole('toolbar')).toBeNull();
});
