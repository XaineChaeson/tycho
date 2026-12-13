import { useLayoutEffect, useRef, useState } from 'react';
import { useLocation } from 'react-router';

export function useNavigationDrawer() {
  const location = useLocation();
  const [media] = useState(() => matchMedia('(width < 840px)'));
  const [inDrawer, setInDrawer] = useState(media.matches);
  const [drawerOpen, setDrawerOpen] = useState(false);
  const drawerRef = useRef<HTMLDialogElement>(null);
  const closeDrawerBtnRef = useRef<HTMLButtonElement>(null);
  const language = location.pathname === '/system' && new URLSearchParams(location.search).get('setting') === 'ui.locale';

  useLayoutEffect(() => {
    const sync = () => setInDrawer(media.matches);
    media.addEventListener('change', sync);
    return () => media.removeEventListener('change', sync);
  }, [media]);

  useLayoutEffect(() => {
    setDrawerOpen(language && inDrawer);
    if (language && !inDrawer) document.getElementById('sidebar-language')?.focus();
  }, [location.key, language, inDrawer]);

  useLayoutEffect(() => {
    const el = drawerRef.current;
    if (!el) return;
    if (drawerOpen && inDrawer) {
      if (!el.open) el.showModal();
      (language ? document.getElementById('sidebar-language') : closeDrawerBtnRef.current)?.focus();
    } else if (el.open) el.close();
  }, [drawerOpen, language, inDrawer]);

  return { inDrawer, drawerOpen, setDrawerOpen, drawerRef, closeDrawerBtnRef };
}
