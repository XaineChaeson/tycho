// Colour scheme preference (`system` | `light` | `dark`) for the unified achromatic v1 Console.
// Keeps `:root[data-theme]` and `<meta name="color-scheme">` strictly in sync (modern-web-guidance:
// `dark-mode-toggle`) so `light-dark()` tokens and native controls adapt without FOUC.
import { t } from '@shared/i18n.ts';

export type ThemeChoice = 'system' | 'light' | 'dark';

const SCHEME_KEY = 'tycho.theme';

export function readTheme(): ThemeChoice {
  try {
    const held = localStorage.getItem(SCHEME_KEY);
    return held === 'light' || held === 'dark' ? held : 'system';
  } catch {
    return 'system';
  }
}

export function syncColorSchemeMeta(choice: ThemeChoice): void {
  if (typeof document === 'undefined') return;
  let meta = document.querySelector<HTMLMetaElement>('meta[name="color-scheme"]');
  if (!meta) {
    meta = document.createElement('meta');
    meta.name = 'color-scheme';
    document.head.appendChild(meta);
  }
  meta.content = choice === 'system' ? 'light dark' : choice;
}

export function applyTheme(choice: ThemeChoice): void {
  const root = document.documentElement;
  if (choice === 'system') root.removeAttribute('data-theme');
  else root.setAttribute('data-theme', choice);
  syncColorSchemeMeta(choice);
}

export function saveTheme(choice: ThemeChoice): void {
  try {
    if (choice === 'system') localStorage.removeItem(SCHEME_KEY);
    else localStorage.setItem(SCHEME_KEY, choice);
  } catch {
    // A browser that refuses storage still gets the scheme for this session.
  }
  applyTheme(choice);
}

export const THEME_CHOICES: { value: ThemeChoice; label: string }[] = [
  { value: 'system', get label() { return t('nav.themeSystem'); } },
  { value: 'light', get label() { return t('nav.themeLight'); } },
  { value: 'dark', get label() { return t('nav.themeDark'); } },
];
