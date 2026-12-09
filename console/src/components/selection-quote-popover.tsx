import { MessageCircleQuestion, Quote, X } from 'lucide-react';
import { useEffect, useLayoutEffect, useRef, useState, type RefObject } from 'react';
import { createPortal } from 'react-dom';
import { useI18n } from '@/lib/i18n';
import { trimQuoteExcerpt, type QuoteSourceKey } from '@/lib/quotes';
import './selection-quote-popover.css';

export interface SelectedExcerpt {
  messageId: string | undefined;
  source: string;
  sourceKey: QuoteSourceKey;
  excerpt: string;
}

interface SelectionAction {
  rect: DOMRect;
  selection: SelectedExcerpt;
}

function closestQuotable(node: Node | null): HTMLElement | null {
  const el = node instanceof Element ? node : node?.parentElement;
  if (!el || el.closest('input, textarea, select, button, [contenteditable="true"]')) return null;
  return el.closest<HTMLElement>('[data-quotable]');
}

function readSelection(root: HTMLElement | null): SelectionAction | null {
  const sel = window.getSelection();
  if (!sel || sel.isCollapsed || sel.rangeCount !== 1) return null;
  const body = closestQuotable(sel.anchorNode);
  if (!body || !root?.contains(body) || closestQuotable(sel.focusNode) !== body) return null;
  const source = body.dataset.quoteSource;
  const sourceKey = body.dataset.quoteSourceKey;
  if (!source || (sourceKey !== 'router' && sourceKey !== 'owner' && sourceKey !== 'worker')) return null;
  const excerpt = trimQuoteExcerpt(sel.toString());
  if (!excerpt) return null;
  const rect = sel.getRangeAt(0).getBoundingClientRect();
  if (!rect.width && !rect.height) return null;
  const scrollBox = body.closest('[data-scroll]')?.getBoundingClientRect();
  const viewport = window.visualViewport;
  const top = Math.max(scrollBox?.top ?? 0, viewport?.offsetTop ?? 0);
  const bottom = Math.min(scrollBox?.bottom ?? Infinity, (viewport?.offsetTop ?? 0) + (viewport?.height ?? window.innerHeight));
  if (rect.bottom <= top || rect.top >= bottom) return null;
  return {
    rect,
    selection: { messageId: body.dataset.messageId, source, sourceKey, excerpt },
  };
}

export function SelectionQuotePopover({ rootRef, onQuote, onSideAsk }: {
  rootRef: RefObject<HTMLElement | null>;
  onQuote: ((selection: SelectedExcerpt) => boolean) | undefined;
  onSideAsk: (selection: SelectedExcerpt) => void;
}) {
  const { t } = useI18n();
  const [action, setAction] = useState<SelectionAction | null>(null);
  const toolbar = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const capture = () => {
      const next = readSelection(rootRef.current);
      if (!next && toolbar.current?.contains(document.activeElement)) return;
      setAction(next);
    };
    const hide = () => setAction(null);
    const onKey = (event: KeyboardEvent) => { if (event.key === 'Escape') hide(); };
    const reposition = () => {
      if (!toolbar.current) return;
      capture();
    };
    document.addEventListener('selectionchange', capture);
    document.addEventListener('keydown', onKey);
    window.addEventListener('scroll', reposition, true);
    window.addEventListener('resize', reposition);
    const viewport = window.visualViewport;
    viewport?.addEventListener('resize', reposition);
    viewport?.addEventListener('scroll', reposition);
    return () => {
      document.removeEventListener('selectionchange', capture);
      document.removeEventListener('keydown', onKey);
      window.removeEventListener('scroll', reposition, true);
      window.removeEventListener('resize', reposition);
      viewport?.removeEventListener('resize', reposition);
      viewport?.removeEventListener('scroll', reposition);
    };
  }, [rootRef]);

  useLayoutEffect(() => {
    const bar = toolbar.current;
    if (!bar || !action) return;
    const place = () => {
      const { rect } = action;
      const viewport = window.visualViewport;
      const x = viewport?.offsetLeft ?? 0;
      const y = viewport?.offsetTop ?? 0;
      const edge = Number.parseFloat(getComputedStyle(bar).paddingLeft) || 0;
      const width = bar.offsetWidth;
      const height = bar.offsetHeight;
      const right = x + (viewport?.width ?? document.documentElement.clientWidth);
      const bottom = y + (viewport?.height ?? window.innerHeight);
      const above = rect.top - height - edge;
      const top = above >= y + edge ? above : rect.bottom + edge;
      bar.style.top = Math.max(y + edge, Math.min(top, bottom - height - edge)) + 'px';
      bar.style.left = Math.max(x + edge, Math.min(rect.left + (rect.width - width) / 2, right - width - edge)) + 'px';
    };
    place();
    const observer = new ResizeObserver(place);
    observer.observe(bar);
    return () => observer.disconnect();
  }, [action]);

  if (!action) return null;
  const selection = action.selection;
  function clear() {
    setAction(null);
    window.getSelection()?.removeAllRanges();
  }

  return createPortal(
    <div ref={toolbar} data-quote-popover role="toolbar" aria-label={t('quote.selection')}
      className="selection-toolbar"
      onPointerDown={event => event.preventDefault()}
      onKeyDown={event => {
        if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
        const buttons = Array.from(event.currentTarget.querySelectorAll('button')).filter(button => button.offsetWidth);
        const index = buttons.indexOf(event.target as HTMLButtonElement);
        if (index < 0) return;
        event.preventDefault();
        const step = event.key === 'ArrowRight' ? 1 : -1;
        buttons[(index + step + buttons.length) % buttons.length]?.focus();
      }}>
      {onQuote && <>
        <button type="button" className="selection-apply"
          onClick={() => { if (onQuote(selection)) clear(); }}>
          <Quote aria-hidden="true" />{t('quote.action')}
        </button>
        <span className="selection-divider" aria-hidden="true" />
      </>}
      <button type="button" tabIndex={onQuote ? -1 : 0}
        onClick={() => { onSideAsk(selection); clear(); }}>
        <MessageCircleQuestion aria-hidden="true" />{t('sideAsk.action')}
      </button>
      <button type="button" tabIndex={-1} className="selection-dismiss" aria-label={t('common.close')} onClick={clear}>
        <X aria-hidden="true" />
      </button>
    </div>,
    document.body,
  );
}
