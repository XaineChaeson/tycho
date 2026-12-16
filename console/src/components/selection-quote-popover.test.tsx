// A late transcript reflow can move the range without resizing the toolbar or changing selection.
// Selecting text inside a clipped panel must preserve its actions outside that panel.
import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { createRef } from 'react';
import { expect, test, vi } from 'vitest';
import { SelectionQuotePopover } from './selection-quote-popover';

test('the same selection tracks content growth and the subsequent scroll before the next paint', () => {
  const observers = new Map<Element, () => void>();
  vi.stubGlobal('ResizeObserver', class {
    notify: () => void;
    constructor(notify: () => void) { this.notify = notify; }
    observe(target: Element) { observers.set(target, this.notify); }
    disconnect() { observers.clear(); }
  });
  const root = createRef<HTMLDivElement>();
  render(<div ref={root}>
    <div data-scroll=""><div role="log">
      <span data-quotable="" data-quote-source="Tycho" data-quote-source-key="router">采样窗口</span>
    </div></div>
    <SelectionQuotePopover rootRef={root} onQuote={vi.fn()} onSideAsk={vi.fn()} />
  </div>);
  const log = screen.getByRole('log');
  const box = log.parentElement!;
  box.getBoundingClientRect = () => new DOMRect(0, 0, 800, 600);
  const range = document.createRange();
  range.selectNodeContents(screen.getByText('采样窗口').firstChild!);
  let top = 300;
  range.getBoundingClientRect = () => new DOMRect(200, top, 60, 16);
  const selection = window.getSelection()!;
  selection.removeAllRanges();
  selection.addRange(range);
  fireEvent(document, new Event('selectionchange'));
  const bar = screen.getByRole('toolbar');
  bar.style.paddingLeft = '4px';
  Object.defineProperty(bar, 'offsetHeight', { value: 32 });
  const gap = () => top - parseFloat(bar.style.top) - bar.offsetHeight;
  act(() => observers.get(bar)!());
  expect(gap()).toBe(4);
  top += 54;
  act(() => observers.get(log)?.());
  expect(gap()).toBe(4);
  top -= 54;
  act(() => {
    box.dispatchEvent(new Event('scroll'));
    expect(gap()).toBe(4);
  });
  expect(selection.toString()).toBe('采样窗口');
  fireEvent.keyDown(document, { key: 'Escape' });
  expect(observers.size).toBe(0);
  fireEvent.scroll(box);
  expect(screen.queryByRole('toolbar')).toBeNull();
  expect(selection.toString()).toBe('采样窗口');
});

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
