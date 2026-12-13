import { useCallback, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react';
import { useLocation } from 'react-router';

// Crossing the breakpoint replaces the trigger, sometimes inside a now-closed drawer.
export function focusInvoker(trigger: HTMLElement | null, openLabel: string) {
  if (!trigger) return;
  if (trigger.isConnected) trigger.focus();
  else {
    const open = document.querySelector<HTMLElement>(`main button[aria-label="${CSS.escape(openLabel)}"]`);
    (open?.getClientRects().length ? open : document.getElementById(trigger.id))?.focus();
  }
}

export function useNavigationDrawer(overlayOpen: boolean) {
  const location = useLocation();
  const [media] = useState(() => matchMedia('(width < 840px)'));
  const subscribe = useCallback((sync: () => void) => {
    media.addEventListener('change', sync);
    return () => media.removeEventListener('change', sync);
  }, [media]);
  const narrow = useSyncExternalStore(subscribe, () => media.matches);
  const [request, setDrawerOpen] = useState<boolean | 'language'>(false);
  const drawerOpen = Boolean(request);
  // Changing a portal container remounts its form and loses unsaved edits.
  const inDrawer = narrow || (drawerOpen && overlayOpen);
  const drawerRef = useRef<HTMLDialogElement>(null);
  const language = location.pathname === '/system' && new URLSearchParams(location.search).get('setting') === 'ui.locale';

  useLayoutEffect(() => {
    // A bookmark is a navigation event. Replaying it on resize would move an open form.
    setDrawerOpen(language && media.matches ? 'language' : false);
    if (language && !media.matches) document.getElementById('sidebar-language')?.focus();
  }, [location.key, language, media]);

  useLayoutEffect(() => {
    const el = drawerRef.current;
    if (!el) return;
    if (request && inDrawer) {
      const target = el.querySelector<HTMLElement>(request === 'language' ? '#sidebar-language' : '#close-navigation');
      if (el.open) target?.focus();
      else {
        // Native dialog focus runs inside showModal, before a subsequent focus() can redirect it.
        target?.setAttribute('autofocus', '');
        el.showModal();
        target?.removeAttribute('autofocus');
      }
    } else if (el.open) {
      el.close();
      setDrawerOpen(false);
    }
  }, [request, inDrawer]);

  return { inDrawer, drawerOpen, setDrawerOpen, drawerRef };
}
