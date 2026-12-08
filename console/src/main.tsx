import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { initializeConsoleLocale } from './lib/i18n.tsx';
import { applyTheme, readTheme } from './lib/theme.ts';
import './index.css';

// Lock v1 root attribute and apply the browser's colour scheme before the first paint
// so the achromatic palette renders without a flash of the wrong scheme.
document.documentElement.removeAttribute('data-skin');
document.documentElement.setAttribute('data-ui', 'v1');
applyTheme(readTheme());

await initializeConsoleLocale();
const { App } = await import('./app.tsx');
createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);

if (
  import.meta.env.PROD
  && 'serviceWorker' in navigator
  && !('__TAURI_INTERNALS__' in window)
) {
  window.addEventListener('load', () => {
    void navigator.serviceWorker.register('/sw.js', { scope: '/' }).catch(() => {});
  });
}
