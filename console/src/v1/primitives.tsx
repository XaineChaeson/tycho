import { toneOf, type Tone } from '@/components/bits';
// Core UI primitives for Console v1 (twenty × orca pure achromatic craft + native web APIs).
import { useEffect, useId, useRef, type ComponentProps, type KeyboardEvent, type PointerEvent, type ReactNode } from 'react';
import { useI18n } from '@/lib/i18n';
import { cn } from '@/lib/utils';

const TONE_TEXT: Record<Tone | 'review', string> = {
  review: 'text-[var(--state-review)]',
  running: 'text-[var(--state-running)]',
  waiting: 'text-[var(--state-waiting)]',
  failed: 'text-[var(--state-failed)]',
  success: 'text-[var(--state-success)]',
  ended: 'text-[var(--state-ended)]',
};

const TONE_PILL: Record<Tone, string> = {
  running: 'bg-[var(--state-running-soft)] text-[var(--state-running)]',
  waiting: 'bg-[var(--state-waiting-soft)] text-[var(--state-waiting)]',
  failed: 'bg-[var(--state-failed-soft)] text-[var(--state-failed)]',
  success: 'bg-[var(--state-success-soft)] text-[var(--state-success)]',
  ended: 'bg-[var(--state-ended-soft)] text-[var(--state-ended)]',
};

// Fixed 16px state glyph slot (orca AgentStateDot contract): state transitions never jitter titles.
export function V1StatusGlyph({
  state,
  className,
}: {
  state: string;
  className?: string;
}) {
  const tone = state === 'waiting_timer' ? 'review' : toneOf(state);
  const ring = <circle cx="8" cy="8" r="6" fill="none" stroke="currentColor" strokeWidth="1.5" />;
  const disc = <circle cx="8" cy="8" r="6.75" fill="currentColor" />;
  const cutout = {
    fill: 'none',
    stroke: 'var(--surface-primary)',
    strokeWidth: 1.6,
    strokeLinecap: 'round',
    strokeLinejoin: 'round',
  } as const;

  const shape = (() => {
    switch (state) {
      case 'running':
        return (
          <>
            <circle cx="8" cy="8" r="6" fill="none" stroke="currentColor" strokeWidth="1.5" opacity="0.24" />
            <path
              d="M8 2a6 6 0 0 1 6 6"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.65"
              strokeLinecap="round"
              className="origin-center motion-safe:animate-turn"
            />
          </>
        );
      case 'stopping':
        return <>{ring}<rect x="5.75" y="5.75" width="4.5" height="4.5" rx="1" fill="currentColor" /></>;
      case 'queued':
        return <>{ring}<circle cx="8" cy="8" r="1.6" fill="currentColor" /></>;
      case 'waiting_timer':
        return <>{ring}<path d="M8 4.8V8l2 1.4" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" /></>;
      case 'needs_verification':
        return (
          <>
            <circle cx="8" cy="8" r="6" fill="none" stroke="currentColor" strokeWidth="1.5" strokeDasharray="2.5 2.2" />
            <circle cx="8" cy="8" r="1.6" fill="currentColor" />
          </>
        );
      case 'ready':
        return <>{ring}<circle cx="8" cy="8" r="3.2" fill="currentColor" /></>;
      case 'waiting_person':
        return (
          <>
            {disc}
            <path d="M6.4 6.4a1.7 1.7 0 1 1 2.4 1.5c-.55.3-.8.65-.8 1.2" {...cutout} />
            <circle cx="8" cy="11.4" r="0.85" fill="var(--surface-primary)" />
          </>
        );
      case 'held':
        return <>{disc}<path d="M6.5 5.6v4.8M9.5 5.6v4.8" {...cutout} /></>;
      case 'done':
        return <>{disc}<path d="m5.1 8.2 2 2L10.9 6" {...cutout} /></>;
      case 'abandoned':
        return <>{disc}<path d="m5.8 5.8 4.4 4.4M10.2 5.8l-4.4 4.4" {...cutout} /></>;
      default:
        return <circle cx="8" cy="8" r="6" fill="none" stroke="currentColor" strokeWidth="1.5" strokeDasharray="2.5 2.2" />;
    }
  })();

  return (
    <span
      data-slot="v1-status-glyph"
      data-state={state}
      data-tone={tone}
      className={cn('inline-flex size-4 flex-none items-center justify-center', TONE_TEXT[tone], className)}
      aria-hidden="true"
    >
      <svg viewBox="0 0 16 16" className="size-3.5">
        {shape}
      </svg>
    </span>
  );
}

export type V1ButtonVariant = 'primary' | 'secondary' | 'ghost' | 'danger' | 'danger-solid';
export type V1ButtonSize = 'xs' | 'sm' | 'md' | 'icon';

const BTN_VARIANT: Record<V1ButtonVariant, string> = {
  primary: 'border-transparent bg-[var(--cta-bg)] text-[var(--cta-fg)] hover:bg-[var(--cta-hover)]',
  secondary: 'border-[var(--border-input)] bg-[var(--surface-subtle)] text-[var(--fg-primary)] hover:bg-[var(--bg-hover)] hover:border-[var(--border-strong)]',
  ghost: 'border-transparent bg-transparent text-[var(--fg-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--fg-primary)]',
  danger: 'border-[var(--failed-border)] bg-[var(--state-failed-soft)] text-[var(--state-failed)] hover:opacity-90',
  'danger-solid': 'border-transparent bg-[var(--state-failed)] text-[var(--cta-fg)] hover:opacity-90',
};

const BTN_SIZE: Record<V1ButtonSize, string> = {
  xs: 'h-6 gap-1 rounded-[var(--radius-v1-xs)] px-2 text-2xs',
  sm: 'h-7 gap-1.5 rounded-[var(--radius-v1-sm)] px-2.5 text-xs',
  md: 'h-8 gap-1.5 rounded-[var(--radius-v1-sm)] px-3 text-sm',
  icon: 'size-7 rounded-[var(--radius-v1-sm)] p-0 justify-center',
};

export interface V1ButtonProps extends ComponentProps<'button'> {
  variant?: V1ButtonVariant;
  size?: V1ButtonSize;
}

export function V1Button({
  variant = 'secondary',
  size = 'sm',
  type = 'button',
  className,
  ...props
}: V1ButtonProps) {
  return (
    <button
      type={type}
      data-v1-btn={variant}
      className={cn(
        'inline-flex flex-none cursor-pointer items-center font-medium whitespace-nowrap border select-none',
        'transition-[background-color,color,border-color,opacity] duration-[75ms]',
        'disabled:pointer-events-none disabled:opacity-45',
        BTN_VARIANT[variant],
        BTN_SIZE[size],
        className,
      )}
      {...props}
    />
  );
}

export function V1Badge({
  tone = 'neutral',
  wrap = false,
  className,
  children,
  title,
  ...props
}: {
  tone?: Tone | 'neutral';
  wrap?: boolean;
  className?: string;
  children: ReactNode;
  title?: string;
} & Omit<ComponentProps<'span'>, 'children' | 'className' | 'title'>) {
  return (
    <span
      title={title}
      className={cn(
        'inline-flex items-center gap-1 rounded-[var(--radius-v1-xs)] px-1.5 text-2xs font-medium',
        wrap ? 'min-h-5 max-w-full py-0.5 leading-normal whitespace-normal wrap-anywhere' : 'h-5 flex-none whitespace-nowrap',
        tone === 'neutral'
          ? 'bg-[var(--surface-muted)] text-[var(--fg-secondary)]'
          : TONE_PILL[tone],
        className,
      )}
      {...props}
    >
      {children}
    </span>
  );
}

export function V1SectionLabel({
  className,
  children,
}: {
  className?: string;
  children: ReactNode;
}) {
  return (
    <span
      className={cn(
        'text-[11px] leading-4 font-semibold tracking-[0.02em] text-[var(--fg-tertiary)] select-none',
        className,
      )}
    >
      {children}
    </span>
  );
}

export function V1Empty({
  icon,
  title,
  description,
  action,
  className,
}: {
  icon?: ReactNode;
  title: string;
  description?: string;
  action?: ReactNode;
  className?: string;
}) {
  return (
    <div className={cn('flex flex-col items-center justify-center gap-2 px-6 py-12 text-center', className)}>
      {icon ? <div className="text-[var(--fg-tertiary)]" aria-hidden="true">{icon}</div> : null}
      <p className="text-sm font-medium text-[var(--fg-primary)]">{title}</p>
      {description ? <p className="max-w-sm text-xs text-[var(--fg-secondary)] tabular-nums">{description}</p> : null}
      {action ? <div className="mt-1">{action}</div> : null}
    </div>
  );
}

// 8px invisible hit zone over a crisp 1px seam; supports pointer drag, double-click reset, and arrow keys.
export function V1ResizeHandle({
  side = 'right',
  value,
  min,
  max,
  label,
  onResize,
  onReset,
  className,
}: {
  side?: 'left' | 'right';
  value: number;
  min: number;
  max: number;
  label: string;
  onResize: (next: number) => void;
  onReset: () => void;
  className?: string;
}) {
  const dragRef = useRef<{ startX: number; startWidth: number } | null>(null);

  function onPointerDown(event: PointerEvent<HTMLDivElement>) {
    if (event.button !== 0) return;
    event.preventDefault();
    event.currentTarget.setPointerCapture?.(event.pointerId);
    dragRef.current = { startX: event.clientX, startWidth: value };
    document.body.style.userSelect = 'none';
  }

  function onPointerMove(event: PointerEvent<HTMLDivElement>) {
    if (!dragRef.current) return;
    const dx = event.clientX - dragRef.current.startX;
    const raw = side === 'right' ? dragRef.current.startWidth + dx : dragRef.current.startWidth - dx;
    onResize(Math.max(min, Math.min(max, Math.round(raw))));
  }

  function onPointerUp(event: PointerEvent<HTMLDivElement>) {
    if (!dragRef.current) return;
    event.currentTarget.releasePointerCapture?.(event.pointerId);
    dragRef.current = null;
    document.body.style.userSelect = '';
  }

  function onKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    const step = event.shiftKey ? 40 : 16;
    if (event.key === 'ArrowLeft') {
      event.preventDefault();
      const next = side === 'right' ? value - step : value + step;
      onResize(Math.max(min, Math.min(max, next)));
    } else if (event.key === 'ArrowRight') {
      event.preventDefault();
      const next = side === 'right' ? value + step : value - step;
      onResize(Math.max(min, Math.min(max, next)));
    } else if (event.key === 'Home') {
      event.preventDefault();
      onReset();
    }
  }

  return (
    <div
      role="separator"
      aria-orientation="vertical"
      aria-label={label}
      aria-valuenow={value}
      aria-valuemin={min}
      aria-valuemax={max}
      tabIndex={0}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={onPointerUp}
      onPointerCancel={onPointerUp}
      onDoubleClick={onReset}
      onKeyDown={onKeyDown}
      title={label}
      className={cn(
        'group/resize relative z-10 w-2 -mx-1 flex-none cursor-col-resize select-none',
        'focus-visible:outline-none',
        className,
      )}
    >
      <span
        aria-hidden="true"
        className="pointer-events-none absolute inset-y-0 left-1/2 w-px -translate-x-1/2 bg-[var(--border-subtle)] transition-[background-color,width] duration-[75ms] group-hover/resize:w-[2px] group-hover/resize:bg-[var(--border-strong)] group-focus-visible/resize:w-[2px] group-focus-visible/resize:bg-[var(--accent-focus)]"
      />
    </div>
  );
}

// Native `<dialog>` confirmation write gate (follows modern-web-guidance `dialog` contract):
// - No `role="dialog"` / `aria-modal` / custom focus trap / custom Esc listener.
// - `autofocus` lands on the safe Cancel action.
// - Reads and resets `dialog.returnValue` on close so stale values never leak on Esc.
export interface V1ConfirmDialogProps {
  open: boolean;
  title: string;
  description: string;
  children?: ReactNode;
  confirmLabel: string;
  confirmDisabled?: boolean;
  destructive?: boolean;
  busy?: boolean;
  error?: string | null;
  onConfirm: () => void | Promise<void>;
  onClose: () => void;
}

export function V1ConfirmDialog({
  open,
  title,
  description,
  confirmLabel,
  confirmDisabled = false,
  children,
  destructive = false,
  busy = false,
  error = null,
  onConfirm,
  onClose,
}: V1ConfirmDialogProps) {
  const { t } = useI18n();
  const titleId = useId();
  const descId = useId();
  const dialogRef = useRef<HTMLDialogElement | null>(null);
  const cancelRef = useRef<HTMLButtonElement | null>(null);

  useEffect(() => {
    const el = dialogRef.current;
    if (!el) return;
    if (open) {
      if (!el.open) {
        if (typeof el.showModal === 'function') {
          el.showModal();
        } else {
          // jsdom fallback where HTMLDialogElement.showModal is not implemented.
          el.setAttribute('open', '');
        }
      }
      cancelRef.current?.focus();
    } else if (el.open || el.hasAttribute('open')) {
      if (typeof el.close === 'function') {
        el.close();
      } else {
        el.removeAttribute('open');
      }
    }
  }, [open]);

  // Disabling both buttons during a write can leave focus on the document.
  useEffect(() => {
    if (open && !busy && error && dialogRef.current?.open && document.activeElement === document.body) {
      cancelRef.current?.focus({ preventScroll: true });
    }
  }, [open, busy, error]);

  return (
    <dialog
      ref={dialogRef}
      aria-labelledby={titleId}
      aria-describedby={descId}
      className="v1-dialog"
      onCancel={(event) => {
        if (busy) {
          event.preventDefault();
          return;
        }
        onClose();
      }}
      onClose={(event) => {
        const el = event.currentTarget;
        el.returnValue = '';
        // close() queues an event that can arrive after the same dialog has reopened.
        if (open && !el.open) onClose();
      }}
    >
      <div className="flex flex-col gap-3 p-5">
        <h2 id={titleId} className="text-sm font-semibold text-[var(--fg-primary)]">
          {title}
        </h2>
        <p id={descId} className="text-xs leading-5 text-[var(--fg-secondary)] wrap-anywhere">
          {description}
        </p>
        {children}
        {error ? (
          <p role="alert" className="rounded-[var(--radius-v1-xs)] bg-[var(--state-failed-soft)] px-2.5 py-1.5 text-xs text-[var(--state-failed)] wrap-anywhere">
            {error}
          </p>
        ) : null}
        <div className="mt-1 flex items-center justify-end gap-2">
          <V1Button
            ref={cancelRef}
            variant="secondary"
            size="sm"
            autoFocus
            disabled={busy}
            onClick={onClose}
          >
            {t('common.cancel')}
          </V1Button>
          <V1Button
            variant={destructive ? 'danger-solid' : 'primary'}
            size="sm"
            disabled={busy || confirmDisabled}
            onClick={() => void onConfirm()}
          >
            {busy ? t('common.sending') : confirmLabel}
          </V1Button>
        </div>
      </div>
    </dialog>
  );
}

// Crockford Base32 26-char ULID pattern: never expose bare internal IDs in visible UI text.
const BARE_ULID_RE = /\b[0-9A-HJKMNP-TV-Z]{26}\b/g;
const PROJECT_PATH_PREFIX_RE = /^projects\/[0-9A-HJKMNP-TV-Z]{26}\//i;

export function isBareUlid(value: string | null | undefined): boolean {
  if (!value) return false;
  return /^[0-9A-HJKMNP-TV-Z]{26}$/.test(value.trim());
}

export function humanizeDisplayPath(raw: string): string {
  const stripped = raw.replace(PROJECT_PATH_PREFIX_RE, '');
  return stripped.replace(BARE_ULID_RE, (token) => `#${token.slice(-4).toLowerCase()}`);
}

export function middleTruncateFilename(name: string, maxChars = 34): string {
  const clean = humanizeDisplayPath(name);
  if (clean.length <= maxChars) return clean;
  const slash = Math.max(clean.lastIndexOf('/'), clean.lastIndexOf('\\'));
  const base = slash >= 0 ? clean.slice(slash + 1) : clean;
  const dot = base.lastIndexOf('.');
  const ext = dot > 0 && base.length - dot <= 10 ? base.slice(dot) : '';
  const suffixLen = Math.max(ext.length + 4, 8);
  const headLen = Math.max(8, maxChars - suffixLen - 1);
  return `${clean.slice(0, headLen)}…${clean.slice(clean.length - suffixLen)}`;
}

export function formatElapsedCompact(startIso: string | null | undefined, endIso?: string | null, nowMs = Date.now()): string {
  if (!startIso) return '—';
  const start = Date.parse(startIso);
  if (!Number.isFinite(start)) return '—';
  const end = endIso ? Date.parse(endIso) : nowMs;
  return formatDurationCompact(end - start);
}

export function formatDurationCompact(ms: number): string {
  const diffSec = Math.max(0, Math.floor(ms / 1000));
  if (diffSec < 60) return `${diffSec}s`;
  const mins = Math.floor(diffSec / 60);
  const secs = diffSec % 60;
  if (mins < 60) return `${mins}m ${String(secs).padStart(2, '0')}s`;
  const hrs = Math.floor(mins / 60);
  const remMins = mins % 60;
  if (hrs < 24) return `${hrs}h ${remMins}m`;
  const days = Math.floor(hrs / 24);
  return `${days}d ${hrs % 24}h`;
}

export function moveTabFocus(event: KeyboardEvent<HTMLElement>) {
  if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
  const tabs = Array.from(event.currentTarget.querySelectorAll<HTMLElement>('[role="tab"]:not(:disabled)'));
  const index = tabs.indexOf(document.activeElement as HTMLElement);
  if (index < 0) return;
  event.preventDefault();
  const next = event.key === 'Home' ? 0 : event.key === 'End' ? tabs.length - 1
    : (index + (event.key === 'ArrowRight' ? 1 : -1) + tabs.length) % tabs.length;
  tabs[next]?.focus();
  tabs[next]?.click();
}
