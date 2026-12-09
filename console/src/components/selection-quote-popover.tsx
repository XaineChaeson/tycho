import { MessageCircleQuestion, Quote, X } from 'lucide-react';
import { useEffect, useRef, useState, type RefObject } from 'react';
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
  top: number;
  left: number;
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
  const viewport = body.closest('[data-scroll]')?.getBoundingClientRect();
  if (rect.bottom < (viewport?.top ?? 0) || rect.top > (viewport?.bottom ?? window.innerHeight)) return null;
  return {
    top: rect.top >= 52 ? rect.top - 44 : Math.min(rect.bottom + 6, window.innerHeight - 44),
    left: Math.min(Math.max(105, rect.left + rect.width / 2), window.innerWidth - 105),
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
  const cached = useRef<SelectedExcerpt | null>(null);
  const toolbar = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const capture = () => {
      const next = readSelection(rootRef.current);
      if (!next && toolbar.current?.contains(document.activeElement)) return;
      cached.current = next?.selection ?? null;
      setAction(next);
    };
    const hide = () => {
      cached.current = null;
      setAction(null);
    };
    const onKey = (event: KeyboardEvent) => { if (event.key === 'Escape') hide(); };
    const reposition = () => {
      if (!toolbar.current || getComputedStyle(toolbar.current).position !== 'fixed') return;
      capture();
    };
    document.addEventListener('selectionchange', capture);
    document.addEventListener('keydown', onKey);
    window.addEventListener('scroll', reposition, true);
    window.addEventListener('resize', reposition);
    return () => {
      document.removeEventListener('selectionchange', capture);
      document.removeEventListener('keydown', onKey);
      window.removeEventListener('scroll', reposition, true);
      window.removeEventListener('resize', reposition);
    };
  }, [rootRef]);

  if (!action) return null;
  function clear() {
    cached.current = null;
    setAction(null);
    window.getSelection()?.removeAllRanges();
  }

  return (
    <div ref={toolbar} data-quote-popover role="toolbar" aria-label={t('quote.selection')}
      className="selection-toolbar" style={{ top: action.top, left: action.left }}
      onPointerDown={event => event.preventDefault()}>
      <div className="selection-preview min-w-0 flex-1">
        <span className="block text-xs font-medium text-[var(--fg-primary)]">{t('quote.selection')}</span>
        <span className="block truncate text-xs text-[var(--fg-secondary)]">{action.selection.excerpt}</span>
      </div>
      {onQuote && <button type="button" className="selection-apply"
        onClick={() => { if (cached.current && onQuote(cached.current)) clear(); }}>
        <Quote size={14} aria-hidden="true" />{t('quote.action')}
      </button>}
      <button type="button" aria-label={t('sideAsk.action')} title={t('sideAsk.action')}
        onClick={() => { if (cached.current) onSideAsk(cached.current); clear(); }}>
        <MessageCircleQuestion size={15} aria-hidden="true" /><span className="selection-side-label">{t('sideAsk.action')}</span>
      </button>
      <button type="button" className="selection-dismiss" aria-label={t('common.close')} onClick={clear}>
        <X size={16} aria-hidden="true" />
      </button>
    </div>
  );
}
