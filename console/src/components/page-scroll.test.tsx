// A reading gesture must revoke a queued follow before React or ResizeObserver can move the viewport.
import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, test, vi } from 'vitest';
import { PageScroll } from './page-scroll';

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

test('a shallow gesture holds through new output, resize, stale frames and another pane jumping', () => {
  const frames: FrameRequestCallback[] = [];
  vi.stubGlobal('requestAnimationFrame', (fn: FrameRequestCallback) => frames.push(fn));
  vi.stubGlobal('cancelAnimationFrame', () => {});
  const flush = () => act(() => frames.splice(0).forEach(fn => fn(0)));
  const view = (output: number, segment = 'one') => <>
    <PageScroll follow opens="latest" resetKey={segment} output={output}>{output}</PageScroll>
    <PageScroll follow opens="latest" output={output}>side</PageScroll>
  </>;
  const { container, rerender } = render(view(1));
  const [box, side] = container.querySelectorAll<HTMLElement>('[data-scroll]');
  let height = 600;
  Object.defineProperties(box!, { clientHeight: { value: 100 }, scrollHeight: { get: () => height } });
  const writes: number[] = [];
  let top = 500;
  Object.defineProperty(box!, 'scrollTop', { get: () => top, set: (v: number) => { writes.push(v); top = Math.min(height - 100, v); } });
  fireEvent.touchStart(box!, { touches: [{ clientY: 80 }] });
  rerender(view(2));
  flush();
  expect(writes).toEqual([]);
  fireEvent.touchMove(box!, { touches: [{ clientY: 91 }] });
  fireEvent.touchEnd(box!, { touches: [] });
  top -= 11;
  fireEvent.scroll(box!);
  height += 70;
  rerender(view(3));
  fireEvent.keyDown(side!, { key: 'End' });
  flush();
  expect(writes).toEqual([]);
  expect(screen.getByRole('button', { name: '有新输出' })).toBeVisible();
  fireEvent.wheel(box!, { deltaY: 10 });
  height -= 81;
  fireEvent.scroll(box!);
  rerender(view(4));
  flush();
  expect(writes).toEqual([]);
  fireEvent.keyDown(box!, { key: 'End' });
  height += 100;
  rerender(view(5));
  flush();
  expect(top).toBe(height - 100);
  expect(screen.queryByRole('button', { name: '有新输出' })).not.toBeInTheDocument();
});

test('a scroll event alone cannot unlock, and a segment change invalidates callbacks from its predecessor', () => {
  const frames: FrameRequestCallback[] = [];
  vi.stubGlobal('requestAnimationFrame', (fn: FrameRequestCallback) => frames.push(fn));
  vi.stubGlobal('cancelAnimationFrame', () => {});
  const view = (segment: string, output: number) => <PageScroll follow opens="latest" resetKey={segment} output={output}>{output}</PageScroll>;
  const { container, rerender } = render(view('old', 1));
  const box = container.querySelector<HTMLElement>('[data-scroll]')!;
  Object.defineProperties(box, { clientHeight: { value: 100 }, scrollHeight: { value: 700 } });
  rerender(view('old', 2));
  const retired = frames.splice(0);
  rerender(view('new', 1));
  fireEvent.keyDown(box, { key: 'PageUp' });
  box.scrollTop = 600;
  fireEvent.scroll(box);
  act(() => retired.forEach(fn => fn(0)));
  expect(screen.getByRole('button', { name: '回到底部' })).toBeVisible();
  box.scrollTop = 550;
  fireEvent.wheel(box, { deltaY: 100 });
  box.scrollTop = 600;
  fireEvent.scroll(box);
  expect(screen.queryByRole('button', { name: '回到底部' })).not.toBeInTheDocument();
});

test('a live run ending preserves its own reading lock, while an already finished run opens at its head', () => {
  const panel = (id: string, ended: boolean, count: number) => (
    <PageScroll key={id} follow resetKey={id} opens={ended ? 'head' : 'latest'} output={count}>{count}</PageScroll>
  );
  const { container, rerender } = render(panel('active', false, 1));
  fireEvent.keyDown(container.querySelector('[data-scroll]')!, { key: 'Home' });
  rerender(panel('active', false, 2));
  expect(screen.getByRole('button', { name: '有新输出' })).toBeVisible();
  rerender(panel('active', true, 2));
  expect(screen.getByRole('button', { name: '有新输出' })).toBeVisible();
  rerender(panel('earlier', true, 8));
  expect(screen.queryByRole('button', { name: '有新输出' })).not.toBeInTheDocument();
});
