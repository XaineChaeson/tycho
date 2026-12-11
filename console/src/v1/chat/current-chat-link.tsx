import { ArrowLeft } from 'lucide-react';
import { useEffect, useRef } from 'react';
import { Link, useLocation } from 'react-router';
import { useI18n } from '@/lib/i18n';

export function CurrentChatLink({ to }: { to: string }) {
  const { t } = useI18n();
  const { key, state } = useLocation();
  const ref = useRef<HTMLAnchorElement>(null);
  useEffect(() => {
    if (state?.fromTopicPicker) ref.current?.focus({ preventScroll: true });
  }, [key, state]);
  return <Link ref={ref} to={to} state={{ focusTopicPicker: true }}
    className="inline-flex min-h-10 shrink-0 items-center gap-1.5 rounded-[var(--radius-v1-sm)] px-2.5 text-sm font-medium text-[var(--accent)] hover:bg-[var(--bg-hover)] focus-visible:outline-2 focus-visible:outline-[var(--accent-focus)]">
    <ArrowLeft className="size-4" aria-hidden="true" />{t('v1.chat.returnCurrent')}
  </Link>;
}
