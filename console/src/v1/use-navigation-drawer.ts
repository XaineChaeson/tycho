import { useCallback, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react';
import { useLocation } from 'react-router';

// Crossing the breakpoint replaces the trigger, sometimes inside a now-closed drawer.
export function focusInvoker(trigger: HTMLElement | null) {
  if (!trigger) return;
  if (trigger.isConnected) trigger.focus();
  else (document.getElementById('open-navigation') ?? document.getElementById(trigger.id))?.focus();
}

export function useNavigationDrawer(overlayOpen: boolean) {
  const location = useLocation();
  const [media] = useState(() => matchMedia('(width < 840px)'));
  const subscribe = useCallback((sync: () => void) => {
    media.addEventListener('change', sync);
    return () => media.removeEventListener('change', sync);
  }, [media]);
  const narrow = useSyncExternalStore(subscribe, () => media.matches);
  const [drawerOpen, setDrawerOpen] = useState(false);
  // Changing a portal container remounts its form and loses unsaved edits.
  const inDrawer = narrow || (drawerOpen && overlayOpen);
  const drawerRef = useRef<HTMLDialogElement>(null);
  const language = location.pathname === '/system' && new URLSearchParams(location.search).get('setting') === 'ui.locale';

  useLayoutEffect(() => {
    setDrawerOpen(language && inDrawer);
    if (language && !inDrawer) document.getElementById('sidebar-language')?.focus();
  }, [location.key, language, inDrawer]);

  useLayoutEffect(() => {
    const el = drawerRef.current;
    if (!el) return;
    if (drawerOpen && inDrawer) {
      const target = el.querySelector<HTMLElement>(language ? '#sidebar-language' : '#close-navigation');
      if (el.open) target?.focus();
      else {
        // Native dialog focus runs inside showModal, before a subsequent focus() can redirect it.
        target?.setAttribute('autofocus', '');
        el.showModal();
        target?.removeAttribute('autofocus');
      }
    } else if (el.open) el.close();
  }, [drawerOpen, language, inDrawer]);

  return { inDrawer, drawerOpen, setDrawerOpen, drawerRef };
}
