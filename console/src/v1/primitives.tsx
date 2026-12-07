// Reusable high-craft Operate primitives for Console v1 (`#/v1/*`, shared by PR-A1 through PR-A6).
// Every status cue pairs semantic color with a non-color icon/shape/text mark (WCAG 1.4.1),
// numeric badges use `tabular-nums`, and high-consequence confirmations use native `<dialog>`
// with initial focus placed on the safe Cancel action.
import {
  Activity,
  AlertCircle,
  ArrowLeftRight,
  Clock,
  HelpCircle,
  Loader2,
  Minus,
} from 'lucide-react';
import {
  useEffect,
  useId,
  useRef,
  type ComponentProps,
  type CSSProperties,
  type ReactNode,
} from 'react';
import { useI18n } from '@/lib/i18n';
import { cn } from '@/lib/utils';
import type { V1SemanticTone } from './types.ts';

interface TonePalette {
  dot: string;
  fg: string;
  bg: string;
  bd: string;
}

const TONE_STYLE: Record<V1SemanticTone, TonePalette> = {
  running: { dot: 'var(--st-run)', fg: 'var(--st-run-fg)', bg: 'var(--st-run-bg)', bd: 'var(--st-run-bd)' },
  info: { dot: 'var(--st-info)', fg: 'var(--st-info-fg)', bg: 'var(--st-info-bg)', bd: 'var(--st-info-bd)' },
  warn: { dot: 'var(--st-warn)', fg: 'var(--st-warn-fg)', bg: 'var(--st-warn-bg)', bd: 'var(--st-warn-bd)' },
  error: { dot: 'var(--st-err)', fg: 'var(--st-err-fg)', bg: 'var(--st-err-bg)', bd: 'var(--st-err-bd)' },
  failover: { dot: 'var(--st-failover)', fg: 'var(--st-failover-fg)', bg: 'var(--st-failover-bg)', bd: 'var(--st-failover-bd)' },
  idle: { dot: 'var(--st-idle)', fg: 'var(--st-idle-fg)', bg: 'var(--st-idle-bg)', bd: 'var(--st-idle-bd)' },
  unknown: { dot: 'var(--st-unknown)', fg: 'var(--st-unknown-fg)', bg: 'var(--st-unknown-bg)', bd: 'var(--st-unknown-bd)' },
};

export function V1StatusDot({
  tone,
  pulse,
  size = 'sm',
  label,
  className,
}: {
  tone: V1SemanticTone;
  pulse?: boolean;
  size?: 'sm' | 'md';
  label?: string;
  className?: string;
}) {
  const palette = TONE_STYLE[tone];
  const animated = pulse ?? tone === 'running';
  return (
    <span
      data-slot="v1-status-dot"
      data-tone={tone}
      style={{ backgroundColor: palette.dot }}
      className={cn(
        'inline-block flex-none rounded-full',
        size === 'md' ? 'size-[7px]' : 'size-[6px]',
        animated && 'v1-dot-pulse',
        className,
      )}
      {...(label ? { role: 'img', 'aria-label': label, title: label } : { 'aria-hidden': true })}
    />
  );
}

function DefaultToneIcon({ tone, pulse }: { tone: V1SemanticTone; pulse?: boolean }) {
  switch (tone) {
    case 'running':
      return <V1StatusDot tone="running" pulse={pulse ?? true} size="sm" />;
    case 'info':
      return <Loader2 className="v1-spin size-3 flex-none" strokeWidth={1.5} aria-hidden="true" />;
    case 'warn':
      return <Clock className="size-3 flex-none" strokeWidth={1.5} aria-hidden="true" />;
    case 'error':
      return <AlertCircle className="size-3 flex-none" strokeWidth={1.5} aria-hidden="true" />;
    case 'failover':
      return <ArrowLeftRight className="size-3 flex-none" strokeWidth={1.5} aria-hidden="true" />;
    case 'unknown':
      return <HelpCircle className="size-3 flex-none" strokeWidth={1.5} aria-hidden="true" />;
    case 'idle':
    default:
      return <Minus className="size-3 flex-none" strokeWidth={1.5} aria-hidden="true" />;
  }
}

export function V1StatusBadge({
  tone,
  label,
  icon,
  pulse,
  className,
}: {
  tone: V1SemanticTone;
  label: string;
  icon?: ReactNode;
  pulse?: boolean;
  className?: string;
}) {
  const palette = TONE_STYLE[tone];
  const style: CSSProperties = {
    color: palette.fg,
    backgroundColor: palette.bg,
    borderColor: palette.bd,
  };
  return (
    <span
      data-slot="v1-status-badge"
      data-tone={tone}
      style={style}
      className={cn(
        'inline-flex items-center gap-1.5 rounded-[var(--radius-pill)] border px-2 py-0.5 text-[11px] leading-[14px] font-medium whitespace-nowrap',
        tone === 'unknown' && 'v1-unknown-hatch',
        className,
      )}
    >
      {icon ?? <DefaultToneIcon tone={tone} pulse={pulse} />}
      <span>{label}</span>
    </span>
  );
}

export function V1CountBadge({
  value,
  tone = 'idle',
  label,
  prefix,
  className,
}: {
  value: number | string;
  tone?: V1SemanticTone | 'accent';
  label?: string;
  prefix?: ReactNode;
  className?: string;
}) {
  const style: CSSProperties = tone === 'accent'
    ? {
        color: 'var(--accent-fg)',
        backgroundColor: 'var(--accent-soft)',
        borderColor: 'var(--accent-border)',
      }
    : {
        color: TONE_STYLE[tone].fg,
        backgroundColor: TONE_STYLE[tone].bg,
        borderColor: TONE_STYLE[tone].bd,
      };
  return (
    <span
      data-slot="v1-count-badge"
      data-tone={tone}
      style={style}
      title={label}
      aria-label={label}
      className={cn(
        'v1-num inline-flex min-w-[20px] flex-none items-center justify-center gap-1 rounded-[var(--radius-pill)] border px-1.5 py-[1px] font-mono text-[11px] leading-[14px] font-medium whitespace-nowrap',
        className,
      )}
    >
      {prefix}
      <span>{value}</span>
    </span>
  );
}

export function V1Divider({
  orientation = 'horizontal',
  subtle = false,
  className,
}: {
  orientation?: 'horizontal' | 'vertical';
  subtle?: boolean;
  className?: string;
}) {
  const color = subtle ? 'var(--border-subtle)' : 'var(--border-default)';
  if (orientation === 'vertical') {
    return (
      <span
        role="separator"
        aria-orientation="vertical"
        style={{ backgroundColor: color }}
        className={cn('inline-block w-px self-stretch flex-none', className)}
      />
    );
  }
  return (
    <hr
      style={{ borderColor: color }}
      className={cn('my-0 w-full border-0 border-t', className)}
    />
  );
}

export function V1Panel({
  title,
  description,
  action,
  elevated = false,
  noPadding = false,
  className,
  children,
  ...props
}: Omit<ComponentProps<'section'>, 'title'> & {
  title?: ReactNode;
  description?: ReactNode;
  action?: ReactNode;
  elevated?: boolean;
  noPadding?: boolean;
}) {
  return (
    <section
      data-slot="v1-panel"
      style={{
        backgroundColor: elevated ? 'var(--bg-elevated)' : 'var(--bg-surface)',
        borderColor: 'var(--border-default)',
        boxShadow: elevated ? 'var(--shadow-md)' : 'var(--shadow-sm)',
      }}
      className={cn('min-w-0 rounded-[var(--radius-md)] border', className)}
      {...props}
    >
      {title || description || action ? (
        <header
          style={{ borderColor: 'var(--border-subtle)' }}
          className="flex min-w-0 items-center justify-between gap-3 border-b px-3.5 py-2.5"
        >
          <div className="min-w-0">
            {title ? (
              <h2
                style={{ color: 'var(--fg-primary)' }}
                className="truncate text-[13px] leading-[18px] font-semibold"
              >
                {title}
              </h2>
            ) : null}
            {description ? (
              <p
                style={{ color: 'var(--fg-muted)' }}
                className="mt-0.5 text-[12px] leading-[16px]"
              >
                {description}
              </p>
            ) : null}
          </div>
          {action ? <div className="flex flex-none items-center gap-1.5">{action}</div> : null}
        </header>
      ) : null}
      <div className={cn('min-w-0', !noPadding && 'p-3.5')}>{children}</div>
    </section>
  );
}

export function V1Kbd({
  children,
  className,
}: {
  children: ReactNode;
  className?: string;
}) {
  return (
    <kbd
      translate="no"
      style={{
        color: 'var(--fg-muted)',
        backgroundColor: 'var(--bg-subtle)',
        borderColor: 'var(--border-default)',
        boxShadow: 'var(--shadow-sm)',
      }}
      className={cn(
        'inline-flex flex-none items-center justify-center rounded-[var(--radius-xs)] border px-1.5 py-[1px] font-mono text-[11px] leading-[14px] font-medium whitespace-nowrap select-none',
        className,
      )}
    >
      {children}
    </kbd>
  );
}

export type V1ButtonVariant = 'primary' | 'secondary' | 'ghost' | 'danger';
export type V1ButtonSize = 'xs' | 'sm' | 'md';

export function V1Button({
  variant = 'secondary',
  size = 'sm',
  className,
  style,
  type = 'button',
  ...props
}: ComponentProps<'button'> & {
  variant?: V1ButtonVariant;
  size?: V1ButtonSize;
}) {
  const variantStyle: CSSProperties = (() => {
    switch (variant) {
      case 'primary':
        return {
          backgroundColor: 'var(--accent)',
          borderColor: 'var(--accent)',
          color: 'var(--accent-on-solid)',
        };
      case 'danger':
        return {
          backgroundColor: 'var(--st-err)',
          borderColor: 'var(--st-err)',
          color: 'var(--accent-on-solid)',
        };
      case 'ghost':
        return {
          backgroundColor: 'transparent',
          borderColor: 'transparent',
          color: 'var(--fg-secondary)',
        };
      case 'secondary':
      default:
        return {
          backgroundColor: 'var(--bg-surface)',
          borderColor: 'var(--border-default)',
          color: 'var(--fg-primary)',
          boxShadow: 'var(--shadow-sm)',
        };
    }
  })();

  const sizeClass = size === 'xs'
    ? 'min-h-[var(--hit-xs)] px-2 text-[12px] leading-[16px]'
    : size === 'md'
      ? 'min-h-[var(--hit-md)] px-3.5 text-[13px] leading-[19px]'
      : 'min-h-[var(--hit-sm)] px-2.5 text-[12px] leading-[16px]';

  return (
    <button
      type={type}
      data-slot="v1-button"
      data-variant={variant}
      style={{ ...variantStyle, ...style }}
      className={cn(
        'inline-flex flex-none cursor-pointer items-center justify-center gap-1.5 rounded-[var(--radius-sm)] border font-medium whitespace-nowrap transition-[background-color,border-color,color,opacity] duration-150',
        'hover:brightness-105 active:brightness-95 disabled:cursor-default disabled:opacity-45',
        sizeClass,
        className,
      )}
      {...props}
    />
  );
}

export function V1Skeleton({ className }: { className?: string }) {
  return <div aria-hidden="true" className={cn('v1-skeleton rounded-[var(--radius-xs)]', className)} />;
}

export function V1LoadingCard({
  title,
  rows = 3,
  className,
}: {
  title?: string;
  rows?: number;
  className?: string;
}) {
  const { t } = useI18n();
  return (
    <div
      data-slot="v1-loading-card"
      role="status"
      aria-busy="true"
      aria-label={title ?? t('common.loading')}
      style={{
        backgroundColor: 'var(--bg-surface)',
        borderColor: 'var(--border-default)',
        boxShadow: 'var(--shadow-sm)',
      }}
      className={cn('grid gap-3 rounded-[var(--radius-md)] border p-4', className)}
    >
      <div className="flex items-center justify-between gap-3">
        <V1Skeleton className="h-4 w-36" />
        <V1Skeleton className="h-4 w-14" />
      </div>
      <div className="grid gap-2">
        {Array.from({ length: rows }, (_, index) => (
          <V1Skeleton
            key={index}
            className={cn('h-3.5', index === rows - 1 ? 'w-2/3' : 'w-full')}
          />
        ))}
      </div>
      <span className="sr-only">{title ?? t('common.loading')}</span>
    </div>
  );
}

export function V1EmptyCard({
  icon,
  title,
  headingLevel = 'p',
  description,
  action,
  className,
}: {
  icon?: ReactNode;
  title: ReactNode;
  headingLevel?: 'h1' | 'h2' | 'h3' | 'p';
  description?: ReactNode;
  action?: ReactNode;
  className?: string;
}) {
  const TitleTag = headingLevel;
  return (
    <div
      data-slot="v1-empty-card"
      style={{
        backgroundColor: 'var(--bg-surface)',
        borderColor: 'var(--border-default)',
      }}
      className={cn(
        'flex flex-col items-center justify-center gap-2.5 rounded-[var(--radius-md)] border border-dashed px-6 py-10 text-center',
        className,
      )}
    >
      <span
        aria-hidden="true"
        style={{
          backgroundColor: 'var(--bg-subtle)',
          borderColor: 'var(--border-default)',
          color: 'var(--fg-muted)',
        }}
        className="flex size-9 items-center justify-center rounded-[var(--radius-md)] border [&_svg]:size-4"
      >
        {icon ?? <Activity strokeWidth={1.5} />}
      </span>
      <TitleTag
        style={{ color: 'var(--fg-primary)' }}
        className={cn(
          'font-semibold',
          headingLevel === 'h1'
            ? 'text-[16px] leading-[22px] tracking-[-0.02em]'
            : 'text-[14px] leading-[20px]',
        )}
      >
        {title}
      </TitleTag>
      {description ? (
        <p
          style={{ color: 'var(--fg-muted)' }}
          className="max-w-[54ch] text-[13px] leading-[19px]"
        >
          {description}
        </p>
      ) : null}
      {action ? <div className="mt-1 flex flex-wrap items-center justify-center gap-2">{action}</div> : null}
    </div>
  );
}

// High-consequence write-gate dialog backed by native `<dialog>` + `showModal()`.
// Follows modern-web-guidance `dialog`: no redundant `role="dialog"` / `aria-modal` / manual focus
// trap, resets `returnValue` on close, keeps `closedby="closerequest"` (Esc only, no accidental
// click-outside dismiss), and always places initial focus on the safe Cancel action.
export function V1ConfirmDialog({
  open,
  title,
  description,
  confirmLabel,
  cancelLabel,
  tone = 'danger',
  busy = false,
  confirmDisabled = false,
  error,
  onConfirm,
  onCancel,
  children,
}: {
  open: boolean;
  title: ReactNode;
  description?: ReactNode;
  confirmLabel: ReactNode;
  cancelLabel?: ReactNode;
  tone?: 'danger' | 'warn' | 'accent';
  busy?: boolean;
  confirmDisabled?: boolean;
  error?: string | null;
  onConfirm: () => void;
  onCancel: () => void;
  children?: ReactNode;
}) {
  const { t } = useI18n();
  const titleId = useId();
  const descId = useId();
  const dialogRef = useRef<HTMLDialogElement>(null);
  const cancelRef = useRef<HTMLButtonElement>(null);
  const resolvedCancel = cancelLabel ?? t('common.cancel');

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    if (open) {
      if (!dialog.open) {
        if (typeof dialog.showModal === 'function') {
          dialog.showModal();
        } else {
          dialog.setAttribute('open', '');
        }
      }
      cancelRef.current?.focus();
    } else if (dialog.open) {
      if (typeof dialog.close === 'function') {
        dialog.close();
      } else {
        dialog.removeAttribute('open');
      }
    }
  }, [open]);

  const confirmVariant: V1ButtonVariant = tone === 'accent' ? 'primary' : 'danger';

  return (
    <dialog
      ref={dialogRef}
      data-slot="v1-confirm-dialog"
      aria-labelledby={titleId}
      aria-describedby={description ? descId : undefined}
      {...({ closedby: 'closerequest' } as Record<string, string>)}
      className="v1-dialog"
      onCancel={(event) => {
        event.preventDefault();
        if (!busy) onCancel();
      }}
      onClose={(event) => {
        // Clear stale returnValue across re-opens per modern-web-guidance `dialog`.
        event.currentTarget.returnValue = '';
        if (open && !busy) onCancel();
      }}
    >
      <div className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto p-5">
        <div className="grid gap-1.5">
          <h2
            id={titleId}
            style={{ color: 'var(--fg-primary)' }}
            className="text-[15px] leading-[22px] font-semibold tracking-[-0.01em]"
          >
            {title}
          </h2>
          {description ? (
            <p
              id={descId}
              style={{ color: 'var(--fg-secondary)' }}
              className="text-[13px] leading-[19px]"
            >
              {description}
            </p>
          ) : null}
        </div>
        {children}
        {error ? (
          <p
            role="alert"
            style={{
              color: 'var(--st-err-fg)',
              backgroundColor: 'var(--st-err-bg)',
              borderColor: 'var(--st-err-bd)',
            }}
            className="rounded-[var(--radius-sm)] border px-3 py-2 text-[12px] leading-[17px]"
          >
            {error}
          </p>
        ) : null}
      </div>
      <div
        style={{
          borderColor: 'var(--border-subtle)',
          backgroundColor: 'var(--bg-subtle)',
        }}
        className="flex flex-none flex-wrap items-center justify-end gap-2 border-t px-5 py-3"
      >
        <V1Button
          ref={cancelRef}
          autoFocus
          variant="secondary"
          size="sm"
          disabled={busy}
          onClick={onCancel}
        >
          {resolvedCancel}
        </V1Button>
        <V1Button
          variant={confirmVariant}
          size="sm"
          disabled={busy || confirmDisabled}
          onClick={onConfirm}
        >
          {confirmLabel}
        </V1Button>
      </div>
    </dialog>
  );
}
