import { createContext, useContext } from 'react';
import { AccountQuotaPopover } from '@/components/account-quota-popover';

export interface V1MobileNavState {
  open: boolean;
  openDrawer: () => void;
  closeDrawer: () => void;
}

export const V1MobileNavContext = createContext<V1MobileNavState>({
  open: false,
  openDrawer: () => {},
  closeDrawer: () => {},
});

export function useV1MobileNav(): V1MobileNavState {
  return useContext(V1MobileNavContext);
}

export function MobileQuotaButton() {
  return <AccountQuotaPopover compact className="shell:hidden" />;
}
