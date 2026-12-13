// Prevents the inbox bulk toolbar from clipping a keyboard-focused checkbox, focus ring, or row,
// while ensuring already-visible rows, sticky headers, unchecking, and pointer clicks stay stable.
import { fireEvent, screen } from '@testing-library/react';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { holdClock, open } from '@/test/harness';
import { revealFocusedInQueue, syncQueueStickyOffset } from '../inbox/queue-focus.ts';
import '../inbox/index.tsx';

function rect(top: number, bottom: number, left = 0, right = 390): DOMRect {
  return {
    top, bottom, left, right, x: left, y: top,
    width: right - left, height: bottom - top,
    toJSON: () => ({}),
  };
}

function buildQueueDom(opts: {
  scrollerTop?: number;
  clientHeight: number;
  scrollHeight: number;
  scrollTop: number;
  headerHeight?: number;
  rowTop: number;
  rowBottom: number;
  targetTop: number;
  targetBottom: number;
  inGroupHeader?: boolean;
}) {
  const scroller = document.createElement('div');
  scroller.className = 'triage-scroll';
  const scrollerTop = opts.scrollerTop ?? 150;
  scroller.getBoundingClientRect = () => rect(scrollerTop, scrollerTop + opts.clientHeight);
  Object.defineProperty(scroller, 'clientHeight', { configurable: true, value: opts.clientHeight });
  Object.defineProperty(scroller, 'scrollHeight', { configurable: true, value: opts.scrollHeight });
  scroller.scrollTop = opts.scrollTop;

  const section = document.createElement('section');
  section.dataset.inboxGroup = 'outbox';
  const header = document.createElement('header');
  header.className = 'triage-group';
  const headerH = opts.headerHeight ?? 44;
  header.getBoundingClientRect = () => rect(
    opts.inGroupHeader ? opts.rowTop : scrollerTop,
    opts.inGroupHeader ? opts.rowBottom : scrollerTop + headerH,
  );

  const row = document.createElement('div');
  row.className = 'triage-row';
  row.getBoundingClientRect = () => rect(opts.rowTop, opts.rowBottom);

  const target = document.createElement('input');
  target.type = 'checkbox';
  target.getBoundingClientRect = () => rect(opts.targetTop, opts.targetBottom, 14.5, 29.5);
  target.style.outlineStyle = 'solid';
  target.style.outlineWidth = '2px';
  target.style.outlineOffset = '2px';

  if (opts.inGroupHeader) header.append(target);
  else row.append(target);
  section.append(header, row);
  scroller.append(section);
  document.body.append(scroller);
  return { scroller, header, row, target };
}

afterEach(() => {
  document.body.innerHTML = '';
  vi.restoreAllMocks();
});

describe('revealFocusedInQueue', () => {
  test('scrolls minimally inside .triage-scroll when bulk toolbar clips the focused row and checkbox', () => {
    vi.spyOn(window, 'innerHeight', 'get').mockReturnValue(844);
    const { scroller, target } = buildQueueDom({
      scrollerTop: 150,
      clientHeight: 563, // 844 - 150 - 131
      scrollHeight: 2511,
      scrollTop: 1781,
      rowTop: 697,
      rowBottom: 758,
      targetTop: 719.5,
      targetBottom: 734.5,
    });
    const delta = revealFocusedInQueue(scroller, target);
    expect(delta).toBe(45);
    expect(scroller.scrollTop).toBe(1826);
  });

  test('leaves scrollTop untouched when checkbox, focus ring and row are already visible', () => {
    vi.spyOn(window, 'innerHeight', 'get').mockReturnValue(844);
    const { scroller, target } = buildQueueDom({
      scrollerTop: 150,
      clientHeight: 563,
      scrollHeight: 2511,
      scrollTop: 400,
      rowTop: 260,
      rowBottom: 321,
      targetTop: 282.5,
      targetBottom: 297.5,
    });
    expect(revealFocusedInQueue(scroller, target)).toBe(0);
    expect(scroller.scrollTop).toBe(400);
  });

  test('scrolls up minimally when row top is clipped behind the sticky group header', () => {
    vi.spyOn(window, 'innerHeight', 'get').mockReturnValue(844);
    const { scroller, target } = buildQueueDom({
      scrollerTop: 150,
      clientHeight: 563,
      scrollHeight: 2511,
      scrollTop: 500,
      headerHeight: 44,
      rowTop: 175,
      rowBottom: 236,
      targetTop: 197.5,
      targetBottom: 212.5,
    });
    expect(revealFocusedInQueue(scroller, target)).toBe(-19);
    expect(scroller.scrollTop).toBe(481);
  });

  test('reveals a group header checkbox near the bottom without counting its own height as sticky occlusion', () => {
    vi.spyOn(window, 'innerHeight', 'get').mockReturnValue(844);
    const { scroller, target } = buildQueueDom({
      scrollerTop: 150,
      clientHeight: 563,
      scrollHeight: 2511,
      scrollTop: 1500,
      rowTop: 700,
      rowBottom: 744,
      targetTop: 714.5,
      targetBottom: 729.5,
      inGroupHeader: true,
    });
    expect(revealFocusedInQueue(scroller, target)).toBe(31);
    expect(scroller.scrollTop).toBe(1531);
  });

  test('falls back to keeping focus ring visible when a row exceeds remaining scrollport height', () => {
    vi.spyOn(window, 'innerHeight', 'get').mockReturnValue(320);
    const { scroller, target } = buildQueueDom({
      scrollerTop: 150,
      clientHeight: 120, // visibleBottom = 270, visibleTop = 194, visibleHeight = 76
      scrollHeight: 2000,
      scrollTop: 600,
      headerHeight: 44,
      rowTop: 210,
      rowBottom: 330, // rowHeight = 120 > visibleHeight 76
      targetTop: 265,
      targetBottom: 280, // ringBottom = 284 > 270
    });
    expect(revealFocusedInQueue(scroller, target)).toBe(14);
    expect(scroller.scrollTop).toBe(614);
  });

  test('syncQueueStickyOffset writes and clears the sticky scroll-padding custom property', () => {
    const { scroller, header } = buildQueueDom({
      clientHeight: 500,
      scrollHeight: 2000,
      scrollTop: 0,
      headerHeight: 48.2,
      rowTop: 200,
      rowBottom: 261,
      targetTop: 222,
      targetBottom: 237,
    });
    syncQueueStickyOffset(scroller);
    expect(scroller.style.getPropertyValue('--triage-sticky-offset')).toBe('53px');
    header.remove();
    syncQueueStickyOffset(scroller);
    expect(scroller.style.getPropertyValue('--triage-sticky-offset')).toBe('');
  });
});

describe('V1InboxPage keyboard reveal gating', () => {
  function stageInbox() {
    holdClock();
    const cards = Array.from({ length: 5 }, (_, i) => ({
      id: `card-${i + 1}`,
      project_id: 'p1',
      task_title: `待办核对 ${i + 1}`,
      state: 'open',
      questions: [{ question: '是否放行？', options: ['放行', '暂缓'] }],
      created_at: new Date(Date.now() - i * 1000).toISOString(),
    }));
    return open('#/inbox', call => {
      if (call.path === '/api/projects') return { projects: [{ id: 'p1', name: '发布值班' }] };
      if (call.path === '/api/approvals') return { approvals: cards };
      return undefined;
    });
  }

  test('only keyboard Space when .triage-scroll shrinks adjusts scrollTop; label pointer click and uncheck do not', async () => {
    vi.spyOn(window, 'innerHeight', 'get').mockReturnValue(844);
    stageInbox();
    const checkbox = await screen.findByRole('checkbox', { name: /待办核对 5/ });
    const scroller = document.querySelector<HTMLElement>('.triage-scroll')!;
    const row = checkbox.closest<HTMLElement>('.triage-row')!;

    const currentClientHeight = () => document.querySelector('.triage-actions') ? 563 : 694;
    Object.defineProperty(scroller, 'clientHeight', { configurable: true, get: currentClientHeight });
    Object.defineProperty(scroller, 'scrollHeight', { configurable: true, value: 2400 });
    scroller.getBoundingClientRect = () => rect(150, 150 + currentClientHeight());
    row.getBoundingClientRect = () => rect(697, 758);
    checkbox.getBoundingClientRect = () => rect(719.5, 734.5, 14.5, 29.5);
    scroller.scrollTop = 1670;

    // 1. Pointer click on <label> (even if synthetic checkbox click has detail === 0) must NOT scroll
    const label = checkbox.closest('label')!;
    fireEvent.pointerDown(label);
    fireEvent.click(checkbox, { detail: 0 });
    expect(checkbox).toBeChecked();
    expect(scroller.scrollTop).toBe(1670);

    // 2. Keyboard Space uncheck grows clientHeight -> must NOT scroll
    checkbox.focus();
    fireEvent.keyDown(checkbox, { key: ' ', code: 'Space' });
    fireEvent.click(checkbox, { detail: 0 });
    expect(checkbox).not.toBeChecked();
    expect(scroller.scrollTop).toBe(1670);

    // 3. Keyboard Space check shrinks clientHeight (694 -> 563) -> scrolls minimally by +45px
    fireEvent.keyDown(checkbox, { key: ' ', code: 'Space' });
    fireEvent.click(checkbox, { detail: 0 });
    expect(checkbox).toBeChecked();
    expect(scroller.scrollTop).toBe(1715);
  });
});
