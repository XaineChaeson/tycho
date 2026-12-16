import { ArrowDown } from 'lucide-react';
import { createContext, useContext, useImperativeHandle, type Ref, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { useI18n } from '@/lib/i18n';
import { flushSync } from 'react-dom';
import { cn } from '@/lib/utils';

type Mode = 'following' | 'touching' | 'reading' | 'explicit-jump';
type Prompt = 'latest' | 'output' | null;

// Each mount owns the input, layout observations and pending writes for one scroll surface.
function watchScroll(box: HTMLElement, content: HTMLElement, opensAtEnd: boolean, prompt: (value: Prompt) => void) {
  let mode: Mode = opensAtEnd ? 'following' : 'reading';
  let unread = false;
  let fingerY: number | null = null;
  let dragTop: number | null = null;
  let frame: number | null = null;
  let generation = 0;
  let alive = true;
  let towardEnd: { from: number; height: number; viewport: number } | null = null;

  function revokeWrite() {
    generation++;
    if (frame !== null) cancelAnimationFrame(frame);
    frame = null;
  }

  function read() {
    revokeWrite();
    mode = 'reading';
    towardEnd = null;
    prompt(unread ? 'output' : 'latest');
  }

  function follow() {
    mode = 'following';
    unread = false;
    towardEnd = null;
    prompt(null);
  }

  function writeEnd(ticket: number) {
    if (!alive || ticket !== generation || (mode !== 'explicit-jump' && mode !== 'following')) return;
    const bottom = Math.max(0, box.scrollHeight - box.clientHeight);
    if (Math.abs(box.scrollTop - bottom) > 0.5) box.scrollTop = bottom;
  }

  function schedule() {
    if (!alive || (mode !== 'following' && mode !== 'explicit-jump') || frame !== null) return;
    const ticket = generation;
    frame = requestAnimationFrame(() => {
      if (!alive || generation !== ticket) return;
      frame = null;
      writeEnd(ticket);
    });
  }

  function jump() {
    revokeWrite();
    follow();
    mode = 'explicit-jump';
    writeEnd(generation);
  }

  // Native scroll events carry no cause. Only let one finish a matching gesture while its
  // geometry and content still match the input; a keyboard resize can land at bottom too.
  function permitEnd() {
    if (mode === 'following') return;
    towardEnd ??= { from: box.scrollTop, height: box.scrollHeight, viewport: box.clientHeight };
  }

  function onScroll() {
    // A compositor fling can still deliver scroll after End has written the new position.
    if (mode === 'explicit-jump') schedule();
    if (dragTop !== null) {
      if (box.scrollTop < dragTop) read();
      else if (box.scrollTop > dragTop && mode === 'reading' && !towardEnd) {
        towardEnd = { from: dragTop, height: box.scrollHeight, viewport: box.clientHeight };
      }
      dragTop = box.scrollTop;
    }
    if (fingerY !== null || !towardEnd) return;
    if (towardEnd.height !== box.scrollHeight || towardEnd.viewport !== box.clientHeight) {
      towardEnd = null;
      return;
    }
    if (box.scrollTop > towardEnd.from && box.scrollHeight - box.clientHeight - box.scrollTop <= 2) follow();
  }

  function onTouchStart(event: TouchEvent) {
    revokeWrite();
    towardEnd = null;
    fingerY = event.touches.length === 1 ? event.touches[0]!.clientY : null;
    if (fingerY === null) read();
    else if (mode === 'following' || mode === 'explicit-jump') mode = 'touching';
  }

  function onTouchMove(event: TouchEvent) {
    if (fingerY === null || event.touches.length !== 1) return;
    const y = event.touches[0]!.clientY;
    if (y > fingerY) read();
    else if (y < fingerY) permitEnd();
    fingerY = y;
  }

  function onTouchEnd(event: TouchEvent) {
    if (event.touches.length) return;
    fingerY = null;
    if (mode === 'touching') {
      follow();
      schedule();
    } else onScroll();
  }

  function onWheel(event: WheelEvent) {
    if (event.ctrlKey) return;
    if (event.deltaY < 0) read();
    else if (event.deltaY > 0) permitEnd();
  }

  function onKey(event: KeyboardEvent) {
    const target = event.target;
    if (!(target instanceof Element) || event.defaultPrevented || event.ctrlKey || event.metaKey || event.altKey
      || target.closest('input,textarea,select,[contenteditable=true]')) return;
    if (!box.contains(target) && !(target === document.body && document.querySelector('[data-scroll]') === box)) return;
    if (event.key === 'End') {
      event.preventDefault();
      jump();
    } else if (['Home', 'PageUp', 'ArrowUp'].includes(event.key) || (event.key === ' ' && event.shiftKey)) read();
    else if (['PageDown', 'ArrowDown', ' '].includes(event.key)) permitEnd();
  }

  function layoutChanged() {
    towardEnd = null;
    schedule();
  }

  const listeners = new AbortController();
  const passive = { passive: true, signal: listeners.signal };
  box.addEventListener('touchstart', onTouchStart, passive);
  box.addEventListener('touchmove', onTouchMove, passive);
  box.addEventListener('touchend', onTouchEnd, passive);
  box.addEventListener('touchcancel', () => { fingerY = null; read(); }, passive);
  box.addEventListener('wheel', onWheel, passive);
  box.addEventListener('pointerdown', event => { if (event.pointerType === 'mouse') dragTop = box.scrollTop; }, passive);
  window.addEventListener('pointerup', () => { dragTop = null; }, passive);
  box.addEventListener('scroll', onScroll, passive);
  box.addEventListener('scrollend', () => {
    if (fingerY === null) towardEnd = null;
    if (mode === 'explicit-jump' && box.scrollHeight - box.clientHeight - box.scrollTop <= 2) follow();
  }, passive);
  document.addEventListener('keydown', onKey, { signal: listeners.signal });
  window.visualViewport?.addEventListener('resize', layoutChanged, passive);
  const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(layoutChanged);
  observer?.observe(content, { box: 'border-box' });
  observer?.observe(box);
  // Expanding a step may change what is visible without changing the outer dimensions.
  const changes = new MutationObserver(() => { towardEnd = null; });
  changes.observe(content, { childList: true, characterData: true, attributes: true, subtree: true });
  if (opensAtEnd) writeEnd(generation);
  else if (box.scrollTop !== 0) box.scrollTop = 0;
  prompt(null);
  return {
    jump, read,
    output() {
      towardEnd = null;
      if (mode === 'following' || mode === 'explicit-jump') schedule();
      else {
        unread = true;
        if (mode === 'reading') prompt('output');
      }
    },
    stop() {
      alive = false;
      revokeWrite();
      listeners.abort();
      observer?.disconnect();
      changes.disconnect();
    },
  };
}

const PreserveReading = createContext<(commit: () => void) => void>(commit => commit());
export const usePreserveReading = () => useContext(PreserveReading);

export function PageScroll({ readRef, follow = false, opens = 'head', resetKey, output, className, contentClassName, children }: {
  readRef?: Ref<() => void>;
  follow?: boolean;
  opens?: 'head' | 'latest';
  resetKey?: string;
  output?: unknown;
  className?: string;
  contentClassName?: string;
  children: ReactNode;
}) {
  const { t } = useI18n();
  const box = useRef<HTMLDivElement>(null);
  const content = useRef<HTMLDivElement>(null);
  const controller = useRef<ReturnType<typeof watchScroll> | null>(null);
  useImperativeHandle(readRef, () => () => controller.current?.read(), []);
  const prepending = useRef(false);
  const lastOutput = useRef(output);
  const [prompt, setPrompt] = useState<Prompt>(null);

  useLayoutEffect(() => {
    lastOutput.current = output;
    if (!follow || !box.current || !content.current) {
      setPrompt(null);
      return;
    }
    controller.current = watchScroll(box.current, content.current, opens === 'latest', setPrompt);
    return () => {
      controller.current?.stop();
      controller.current = null;
    };
    // The opening position belongs to the new scope. A live run settling is the same scope.
  }, [follow, resetKey]);
  useLayoutEffect(() => {
    if (!prepending.current && !Object.is(lastOutput.current, output)) controller.current?.output();
    lastOutput.current = output;
  }, [output]);

  function preserveReading(commit: () => void) {
    const viewport = box.current;
    if (!viewport) return commit();
    controller.current?.read();
    const top = viewport.getBoundingClientRect().top;
    const items = viewport.querySelectorAll<HTMLElement>('[role="log"] > *');
    const visible = (item: HTMLElement) => item.getBoundingClientRect().bottom > top;
    const anchor = Array.from(viewport.querySelectorAll<HTMLElement>('[data-message-id]')).find(visible)
      ?? Array.from(items).find(visible);
    const before = anchor?.getBoundingClientRect().top;
    const height = viewport.scrollHeight;
    prepending.current = true;
    try { flushSync(commit); } finally { prepending.current = false; }
    viewport.scrollTop += anchor?.isConnected && before !== undefined
      ? anchor.getBoundingClientRect().top - before : viewport.scrollHeight - height;
  }

  function jump() {
    controller.current?.jump();
    box.current?.focus({ preventScroll: true });
  }

  return (
    <div className="relative flex min-h-0 min-w-0 flex-1 flex-col">
      <div ref={box} data-scroll="" tabIndex={0}
        className={cn('min-h-0 flex-1 overflow-y-auto overscroll-contain [overflow-anchor:none]', className)}>
        <div ref={content} className={cn('min-w-0', contentClassName)}><PreserveReading.Provider value={preserveReading}>{children}</PreserveReading.Provider></div>
      </div>
      {prompt && <button type="button" data-scroll-jump=""
        className="absolute right-3 bottom-2 z-10 inline-flex min-h-9 items-center gap-1.5 rounded-full border border-border bg-raised px-3 text-xs font-medium text-foreground hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring"
        onPointerUp={event => {
          // Chromium suppresses the compatibility click when a tap also stops a native fling.
          if (event.pointerType === 'touch' && event.isPrimary
            && event.currentTarget.contains(document.elementFromPoint(event.clientX, event.clientY))) jump();
        }}
        onClick={jump}>
        {t(prompt === 'output' ? 'v1.chat.newOutput' : 'v1.chat.jumpToLatest')}
        <ArrowDown className="size-3.5" aria-hidden="true" />
      </button>}
    </div>
  );
}
