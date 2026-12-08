import { useI18n } from '@/lib/i18n';

export function dateWindow(params: URLSearchParams) {
  const from = params.get('from') ?? '';
  const to = params.get('to') ?? '';
  const dateStart = from ? new Date(from + 'T00:00:00').getTime() : undefined;
  const endDate = to ? new Date(to + 'T00:00:00') : undefined;
  if (endDate) endDate.setDate(endDate.getDate() + 1);
  const dateEnd = endDate?.getTime();
  const invalidDates = Boolean((from && !Number.isFinite(dateStart)) || (to && !Number.isFinite(dateEnd))
    || (dateStart !== undefined && dateEnd !== undefined && dateStart >= dateEnd));
  return { from, to, dateStart, dateEnd, invalidDates };
}

export function DateFields({ from, to, change }: {
  from: string; to: string; change: (key: string, value: string) => void;
}) {
  const { t } = useI18n();
  return <>{(['from', 'to'] as const).map(key => <label key={key} className="flex items-center gap-1 text-xs">
    {t(key === 'from' ? 'w3.from' : 'w3.to')}
    <input type="date" value={key === 'from' ? from : to} min={key === 'to' ? from : undefined}
      max={key === 'from' ? to : undefined} onChange={event => change(key, event.target.value)}
      className="h-7 rounded-[var(--radius-v1-sm)] border border-[var(--border-input)] bg-[var(--surface-primary)] px-1" />
  </label>)}</>;
}
