import { Infinity as InfinityIcon } from 'lucide-react';
import { remainingPercent } from '@shared/labels.ts';
import { quotaSeverityTone, type QuotaSeverityTone } from '@shared/logical-accounts.ts';
import { fullTime } from '@shared/time.ts';
import { formatResetCountdown } from '@/components/account-quota-popover';
import type { UsageFigure } from '@/lib/logical-accounts';
import { cn } from '@/lib/utils';
import { V1Badge } from '../primitives.tsx';

export function quotaBarFillClass(tone: QuotaSeverityTone): string {
  if (tone === 'failed') return 'bg-[var(--state-danger)]';
  if (tone === 'waiting') return 'bg-[var(--state-warn)]';
  return 'bg-[var(--state-ok)]';
}

export function quotaTextClass(tone: QuotaSeverityTone): string {
  if (tone === 'failed') return 'text-[var(--state-failed)] font-semibold';
  if (tone === 'waiting') return 'text-[var(--state-waiting)] font-semibold';
  return 'text-[var(--state-success)] font-medium';
}

export function QuotaCell({
  figure,
  unlimited,
  knownAbsent = false,
  t,
}: {
  figure: UsageFigure | null;
  unlimited: { spent: string | null } | null;
  knownAbsent?: boolean;
  t: (key: string, params?: Record<string, string | number>) => string;
}) {
  if (unlimited) {
    return (
      <V1Badge tone="success">
        <InfinityIcon className="size-3" aria-hidden="true" />
        <span>
          {unlimited.spent
            ? t('v1b3.compute.quotaUnlimitedSpent', { spent: unlimited.spent })
            : t('v1b3.compute.quotaUnlimited')}
        </span>
      </V1Badge>
    );
  }
  if (!figure || !Number.isFinite(figure.used)) {
    return (
      <span className="text-xs text-[var(--fg-tertiary)]">
        {t(knownAbsent ? 'w3b.compute.missing' : 'v1b3.compute.quotaUnread')}
      </span>
    );
  }
  const rem = Math.max(0, Math.min(100, remainingPercent(figure.used)));
  const tone = quotaSeverityTone(rem);
  return (
    <div className="flex flex-col gap-1" data-quota-meter data-quota-tone={tone} data-quota-remaining={rem}>
      <div className="flex items-center gap-2">
        <div
          className="h-2 w-20 min-w-12 flex-none overflow-hidden rounded-full bg-[var(--surface-muted)] ring-1 ring-inset ring-[var(--border-subtle)]"
          aria-hidden="true"
        >
          <div
            data-quota-bar
            className={cn('h-full rounded-full transition-[width] duration-200 motion-reduce:transition-none', quotaBarFillClass(tone))}
            style={{ width: `${rem}%`, minWidth: rem > 0 ? '4px' : '0px' }}
          />
        </div>
        <span className={cn('shrink-0 whitespace-nowrap font-mono text-xs tabular-nums', quotaTextClass(tone))}>
          {rem}%
        </span>
      </div>
      {figure.resets_at ? (
        <span className="font-mono text-[10.5px] text-[var(--fg-tertiary)] tabular-nums" title={fullTime(figure.resets_at)}>
          {formatResetCountdown(figure.resets_at)}
        </span>
      ) : null}
    </div>
  );
}
