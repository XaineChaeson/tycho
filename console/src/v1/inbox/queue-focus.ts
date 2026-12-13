// Keeps keyboard-focused queue controls visible inside .triage-scroll when .triage-actions shrinks it,
// without scrolling outer containers, jumping already-visible items, or fighting pointer/manual scroll.

function focusRingOutset(target: HTMLElement): number {
  const style = getComputedStyle(target);
  if (style.outlineStyle === 'none') return 0;
  const width = parseFloat(style.outlineWidth);
  const offset = parseFloat(style.outlineOffset);
  if (!Number.isFinite(width) || !Number.isFinite(offset)) return 0;
  return Math.max(0, width + offset);
}

function stickyCeiling(target: HTMLElement, scrollerTop: number): number {
  if (target.closest('.triage-group')) return scrollerTop;
  const header = target.closest('[data-inbox-group]')?.querySelector<HTMLElement>('.triage-group');
  const height = header ? header.getBoundingClientRect().height : 0;
  return scrollerTop + height;
}

export function syncQueueStickyOffset(scroller: HTMLElement): void {
  let maxHeader = 0;
  for (const header of scroller.querySelectorAll<HTMLElement>('.triage-group')) {
    maxHeader = Math.max(maxHeader, header.getBoundingClientRect().height);
  }
  if (maxHeader > 0) {
    const value = `${Math.ceil(maxHeader) + 4}px`;
    if (scroller.style.getPropertyValue('--triage-sticky-offset') !== value) {
      scroller.style.setProperty('--triage-sticky-offset', value);
    }
  } else {
    scroller.style.removeProperty('--triage-sticky-offset');
  }
}

export function revealFocusedInQueue(scroller: HTMLElement, target: HTMLElement): number {
  const scrollerRect = scroller.getBoundingClientRect();
  const scrollerTop = Math.max(0, scrollerRect.top);
  const viewportBottom = window.innerHeight > 0 ? window.innerHeight : scrollerRect.bottom;
  const visibleBottom = Math.min(viewportBottom, scrollerRect.bottom, scrollerRect.top + scroller.clientHeight);
  const visibleTop = Math.min(visibleBottom, stickyCeiling(target, scrollerTop));
  const visibleHeight = visibleBottom - visibleTop;
  if (visibleHeight <= 0) return 0;

  const targetRect = target.getBoundingClientRect();
  const outset = focusRingOutset(target);
  const ringTop = targetRect.top - outset;
  const ringBottom = targetRect.bottom + outset;
  const item = target.closest<HTMLElement>('.triage-row, .triage-group') ?? target;
  const itemRect = item.getBoundingClientRect();
  const fullTop = Math.min(itemRect.top, ringTop);
  const fullBottom = Math.max(itemRect.bottom, ringBottom);

  let delta = 0;
  if (fullBottom - fullTop <= visibleHeight) {
    if (fullBottom > visibleBottom + 0.01) delta = Math.ceil(fullBottom - visibleBottom);
    else if (fullTop < visibleTop - 0.01) delta = Math.floor(fullTop - visibleTop);
  } else if (ringBottom - ringTop <= visibleHeight) {
    if (ringBottom > visibleBottom + 0.01) delta = Math.ceil(ringBottom - visibleBottom);
    else if (ringTop < visibleTop - 0.01) delta = Math.floor(ringTop - visibleTop);
  } else {
    delta = Math.round(ringTop - visibleTop);
  }
  if (!delta) return 0;

  const maxScrollTop = Math.max(0, scroller.scrollHeight - scroller.clientHeight);
  const next = Math.max(0, Math.min(maxScrollTop, scroller.scrollTop + delta));
  const applied = next - scroller.scrollTop;
  if (applied !== 0) scroller.scrollTop = next;
  return applied;
}
