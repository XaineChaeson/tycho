import { Menu } from 'lucide-react';
import { createContext, useContext } from 'react';
import { AccountQuotaPopover } from '@/components/account-quota-popover';
import { useI18n } from '@/lib/i18n';

export const V1MobileNavContext = createContext<((open: boolean) => void) | null>(null);

export function MobileNavigation() {
  const setOpen = useContext(V1MobileNavContext);
  const { t } = useI18n();
  if (!setOpen) return null;
  return (
    <>
      <button
        type="button"
        aria-label={t('v1.shell.openNav')}
        id="open-navigation"
        aria-haspopup="dialog"
        onClick={event => {
          // Touch activation does not always focus the invoker for native dialog restoration.
          event.currentTarget.focus({ preventScroll: true });
          setOpen(true);
        }}
        className="inline-grid size-10 flex-none place-items-center rounded text-[var(--fg-secondary)] hover:bg-[var(--bg-hover)]"
      >
        <Menu className="size-4" aria-hidden="true" />
      </button>
      <AccountQuotaPopover compact className="size-10 w-10" />
    </>
  );
}
