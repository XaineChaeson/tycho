import type { RouterModel, RouterModelReceipt } from '@shared/router-model.ts';
import { useI18n } from '@/lib/i18n';
import { humanizeDisplayPath } from '../primitives';

export function RouterReceipt({ receipt }: { receipt: RouterModelReceipt }) {
  const { t } = useI18n();
  const { requested, confirmed } = receipt;
  const differs = (key: keyof RouterModel) => requested[key] && confirmed[key] && requested[key] !== confirmed[key];
  const mismatch = differs('model') || differs('effort');
  const show = (values: RouterModel, fallback: string) =>
    [values.model, values.effort].map(value => (value ? humanizeDisplayPath(value) : fallback)).join(' · ');
  return (
    <details
      data-slot="router-receipt"
      className="max-w-full text-xs leading-5 wrap-anywhere text-[var(--fg-secondary)]"
    >
      <summary className="cursor-pointer rounded-sm py-1 hover:text-[var(--fg-primary)] focus-visible:outline-2">
        {t(mismatch ? 'router.choice.different' : 'router.choice.sent')} · {show(confirmed, t('router.choice.unknown'))}
      </summary>
      <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 pb-1">
        <dt>{t('router.choice.requested')}</dt>
        <dd>{show(requested, t('router.choice.default'))}</dd>
        <dt>{t('router.choice.confirmed')}</dt>
        <dd>{show(confirmed, t('router.choice.unknown'))}</dd>
        <dt>{t('router.choice.executor')}</dt>
        <dd>
          {receipt.executor} {receipt.version}
        </dd>
      </dl>
    </details>
  );
}
