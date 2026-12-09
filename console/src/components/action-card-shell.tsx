// Unified, restrained card shell shared by approval cards, config proposal diff cards,
// and future v1.4.0 one-click / direct action cards across Chat, Inbox, and Compute views.
import { ChevronRight } from 'lucide-react';
import { useState, type ReactNode } from 'react';
import { cn } from '@/lib/utils';
import './action-card.css';

export type ActionPillTone = 'waiting' | 'accent' | 'running' | 'success' | 'neutral';

export function ActionStatusPill({
  tone,
  icon,
  children,
  title,
  className,
}: {
  tone: ActionPillTone;
  icon?: ReactNode;
  children: ReactNode;
  title?: string;
  className?: string;
}) {
  return (
    <span
      data-slot="action-status-pill"
      data-tone={tone}
      title={title}
      className={cn('action-pill', className)}
    >
      {icon ?? <span className="action-pill-dot" aria-hidden="true" />}
      <span>{children}</span>
    </span>
  );
}

export function ActionCardShell({
  id,
  ariaLabel,
  variant = 'card',
  emphasis = 'active',
  dataState,
  dataAttribution,
  dataSlot,
  statusPill,
  title,
  meta,
  children,
  footer,
  className,
}: {
  id?: string;
  ariaLabel?: string;
  variant?: 'card' | 'inspector';
  emphasis?: 'active' | 'settled';
  dataState?: string;
  dataAttribution?: string;
  dataSlot?: string;
  statusPill: ReactNode;
  title: ReactNode;
  meta?: ReactNode;
  children: ReactNode;
  footer?: ReactNode;
  className?: string;
}) {
  if (variant === 'inspector') {
    return (
      <div
        id={id}
        data-slot={dataSlot}
        data-state={dataState}
        data-attribution={dataAttribution}
        className={cn('action-inspector wide-reading inbox-detail-body flex flex-col gap-5', className)}
      >
        <header className="flex flex-col gap-2.5 border-b border-[var(--border-subtle)] pb-4">
          <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1.5">
            {statusPill}
            {meta ? <div className="action-card-meta">{meta}</div> : null}
          </div>
          <div className="min-w-0">{title}</div>
        </header>
        {children}
        {footer}
      </div>
    );
  }

  return (
    <section
      id={id}
      aria-label={ariaLabel}
      data-slot={dataSlot ?? 'action-card'}
      data-state={dataState}
      data-attribution={dataAttribution}
      data-emphasis={emphasis}
      className={cn('action-card', className)}
    >
      <header className="action-card-header">
        {statusPill}
        <div className="action-card-title">{title}</div>
        {meta ? <div className="action-card-meta">{meta}</div> : null}
      </header>
      <div className="action-card-body">{children}</div>
      {footer}
    </section>
  );
}

export function SettledSummaryCard({
  id,
  ariaLabel,
  dataState,
  dataAttribution,
  dataSlot,
  statusPill,
  title,
  meta,
  summary,
  children,
  defaultOpen = false,
  className,
}: {
  id?: string;
  ariaLabel?: string;
  dataState?: string;
  dataAttribution?: string;
  dataSlot?: string;
  statusPill: ReactNode;
  title: ReactNode;
  meta?: ReactNode;
  summary?: ReactNode;
  children: ReactNode;
  defaultOpen?: boolean;
  className?: string;
}) {
  const [open, setOpen] = useState(defaultOpen);
  return (
    <section
      id={id}
      aria-label={ariaLabel}
      data-slot={dataSlot ?? 'settled-action-card'}
      data-state={dataState}
      data-attribution={dataAttribution}
      data-emphasis="settled"
      className={cn('action-card', className)}
    >
      <details
        className="action-disclosure"
        open={open}
        onToggle={(event) => setOpen(event.currentTarget.open)}
      >
        <summary className="action-disclosure-summary">
          <div className="action-disclosure-head">
            <span className="action-disclosure-chevron" aria-hidden="true">
              <ChevronRight className="size-3.5" />
            </span>
            {statusPill}
            <span className="action-card-title text-[14px]">{title}</span>
            {meta ? <span className="action-card-meta">{meta}</span> : null}
          </div>
          {summary ? <div className="action-disclosure-excerpt">{summary}</div> : null}
        </summary>
        {open ? <div className="action-disclosure-body">{children}</div> : null}
      </details>
    </section>
  );
}
