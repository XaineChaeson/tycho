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
  range: Range;
  body: HTMLElement;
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
  return {
    range: sel.getRangeAt(0),
    body,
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
    document.addEventListener('selectionchange', capture);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('selectionchange', capture);
      document.removeEventListener('keydown', onKey);
    };
  }, [rootRef]);

  useLayoutEffect(() => {
    const bar = toolbar.current;
    if (!bar || !action) return;
    const { body, range } = action;
    const scrollBox = body.closest('[data-scroll]');
    const viewport = window.visualViewport;
    const place = () => {
      // The transcript can reflow before its follow-to-bottom scroll. A DOMRect
      // captured at selectionchange would be stale during either update.
      const rect = range.getBoundingClientRect();
      const clip = scrollBox?.getBoundingClientRect();
      const x = viewport?.offsetLeft ?? 0;
      const y = viewport?.offsetTop ?? 0;
      const bottom = y + (viewport?.height ?? window.innerHeight);
      if (!body.isConnected || (!rect.width && !rect.height)
        || rect.bottom <= Math.max(clip?.top ?? 0, y) || rect.top >= Math.min(clip?.bottom ?? Infinity, bottom)) {
        if (!bar.contains(document.activeElement)) setAction(null);
        return;
      }
      const edge = Number.parseFloat(getComputedStyle(bar).paddingLeft) || 0;
      const width = bar.offsetWidth;
      const height = bar.offsetHeight;
      const right = x + (viewport?.width ?? document.documentElement.clientWidth);
      const above = rect.top - height - edge;
      const top = above >= y + edge ? above : rect.bottom + edge;
      bar.style.top = Math.max(y + edge, Math.min(top, bottom - height - edge)) + 'px';
      bar.style.left = Math.max(x + edge, Math.min(rect.left + (rect.width - width) / 2, right - width - edge)) + 'px';
    };
    place();
    const observer = new ResizeObserver(place);
    observer.observe(bar);
    observer.observe(body);
    if (scrollBox) observer.observe(scrollBox);
    if (scrollBox?.firstElementChild) observer.observe(scrollBox.firstElementChild, { box: 'border-box' });
    window.addEventListener('scroll', place, true);
    window.addEventListener('resize', place);
    viewport?.addEventListener('resize', place);
    viewport?.addEventListener('scroll', place);
    return () => {
      observer.disconnect();
      window.removeEventListener('scroll', place, true);
      window.removeEventListener('resize', place);
      viewport?.removeEventListener('resize', place);
      viewport?.removeEventListener('scroll', place);
    };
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
