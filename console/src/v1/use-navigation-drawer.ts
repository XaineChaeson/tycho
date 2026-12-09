import { useEffect, useRef, useState } from 'react';
import { useLocation } from 'react-router';

export function useNavigationDrawer() {
  const location = useLocation();
  const [drawerOpen, setDrawerOpen] = useState(false);
  const drawerRef = useRef<HTMLDialogElement | null>(null);
  const closeDrawerBtnRef = useRef<HTMLButtonElement | null>(null);
  const language = location.pathname === '/system' && new URLSearchParams(location.search).get('setting') === 'ui.locale';

  useEffect(() => {
    const button = document.getElementById('sidebar-language');
    const inDrawer = language && !button?.getClientRects().length;
    setDrawerOpen(inDrawer);
    if (language && !inDrawer) button?.focus();
  }, [location.key, language]);

  // Sync native `<dialog>` for mobile navigation drawer.
  useEffect(() => {
    const el = drawerRef.current;
    if (!el) return;
    if (drawerOpen) {
      if (!el.open) {
        if (typeof el.showModal === 'function') el.showModal();
        else el.setAttribute('open', '');
      }
      (language ? el.querySelector<HTMLButtonElement>('#drawer-language') : closeDrawerBtnRef.current)?.focus();
    } else if (el.open || el.hasAttribute('open')) {
      if (typeof el.close === 'function') el.close();
      else el.removeAttribute('open');
    }
  }, [drawerOpen, language]);

  return {drawerOpen, setDrawerOpen, drawerRef, closeDrawerBtnRef};
}
