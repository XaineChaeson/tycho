// Reactive React provider for Tycho's hot-pluggable language pack engine (`@shared/i18n.ts`).
// Zero hardcoded language pairs (`bi()` is intentionally forbidden): every UI string resolves
// through `t(key, params)` against built-in JSON packs or `<dataDir>/locales/*.json` plugins.
import { createContext, useCallback, useContext, useEffect, useMemo, useSyncExternalStore, type ReactNode } from 'react';
import {
  DEFAULT_LOCALE,
  canonicalizeLocaleId,
  getActiveLocale,
  installBuiltinMessages,
  getLocalePack,
  getLocaleRegistryVersion,
  listLocalePackSummaries,
  onLocaleChange,
  replaceDirectoryLocalePacks,
  setActiveLocale,
  t as translateRaw,
  type Locale,
  type LocalePack,
  type LocalePackSummary,
  type MessageKey,
  type TranslationParams,
} from '@shared/i18n.ts';
import { api } from '@/lib/api';

const STORAGE_KEY = 'tycho.locale';

export { translateRaw as translate };
export type { Locale, LocalePack, LocalePackSummary, MessageKey, TranslationParams };

export interface LocalesDirectoryResponse {
  dir: string | null;
  active: string;
  locales: LocalePackSummary[];
}

function readStoredLocale(): Locale {
  try {
    const saved = localStorage.getItem(STORAGE_KEY);
    if (saved) return saved;
  } catch {
    // Ignore storage refusal.
  }
  return DEFAULT_LOCALE;
}

function writeStoredLocale(locale: Locale): void {
  try {
    localStorage.setItem(STORAGE_KEY, locale);
  } catch {
    // Ignore storage refusal.
  }
}

let directory: LocalesDirectoryResponse | null = null;
let selection = 0;
const builtinLoaders = {
  'zh-CN': () => import('@shared/locales/zh-CN/messages.ts'),
  en: () => import('@shared/locales/en/messages.ts'),
};

function builtinId(id: string): keyof typeof builtinLoaders | undefined {
  const base = id.split('-')[0];
  return base === 'en' ? 'en' : base === 'zh' ? 'zh-CN' : undefined;
}

// Load the selected base before applying a drop-in override. The host already resolves
// custom fallback chains, including other external packs, in the same detail response.
async function activateLocale(raw: string): Promise<void> {
  const request = ++selection;
  const id = canonicalizeLocaleId(raw);
  const summary = directory?.locales.find(item => item.id === id);
  const base = summary?.builtin === false ? undefined : builtinId(id);
  const builtin = base ? builtinLoaders[base]() : undefined;
  let external: LocalePack | undefined;
  if (!base || summary?.has_override) {
    try {
      const detail = await api<{ pack: LocalePack; resolved_messages?: Record<string, string> }>(
        '/api/locales/' + encodeURIComponent(id),
      );
      external = { ...detail.pack, messages: detail.resolved_messages ?? detail.pack.messages };
    } catch {
      // Built-in overrides can fall back to their installed base.
    }
  }
  let target = base ?? id;
  if (!base && !external) target = DEFAULT_LOCALE;
  const messages = await (builtin ?? (target === DEFAULT_LOCALE ? builtinLoaders['zh-CN']() : undefined));
  if (request !== selection) return;
  if (messages) installBuiltinMessages(base ?? DEFAULT_LOCALE, messages.default);
  replaceDirectoryLocalePacks(external ? [external] : []);
  setActiveLocale(target);
  writeStoredLocale(target);
}

async function readDirectory(): Promise<LocalesDirectoryResponse | null> {
  try {
    return await api<LocalesDirectoryResponse>('/api/locales');
  } catch {
    return null;
  }
}

export async function initializeConsoleLocale(): Promise<void> {
  directory = await readDirectory();
  await activateLocale(directory?.active || readStoredLocale());
}

async function syncDirectoryLocalePacks(): Promise<LocalesDirectoryResponse | null> {
  const listing = await readDirectory();
  if (listing) {
    directory = listing;
    await activateLocale(getActiveLocale());
  }
  return listing;
}

export interface I18nContextValue {
  locale: Locale;
  pack: LocalePack | undefined;
  packs: LocalePackSummary[];
  localesDir: string | null;
  setLocale: (next: Locale) => void;
  refreshPacks: () => Promise<LocalesDirectoryResponse | null>;
  t: (key: MessageKey | (string & {}), params?: TranslationParams) => string;
}

const I18nContext = createContext<I18nContextValue | null>(null);

export function I18nProvider({ children, initialLocale }: { children: ReactNode; initialLocale?: Locale }) {
  useEffect(() => {
    if (initialLocale && initialLocale !== getActiveLocale()) void activateLocale(initialLocale);
  }, [initialLocale]);

  const registryVersion = useSyncExternalStore(
    onLocaleChange,
    getLocaleRegistryVersion,
    getLocaleRegistryVersion,
  );
  const locale = getActiveLocale();

  useEffect(() => {
    const pack = getLocalePack(locale);
    if (typeof document !== 'undefined') {
      document.documentElement.lang = locale;
      document.documentElement.dir = pack?.direction ?? 'ltr';
    }
  }, [locale, registryVersion]);

  const setLocale = useCallback((raw: Locale) => { void activateLocale(raw); }, []);

  const value = useMemo<I18nContextValue>(() => {
    const pack = getLocalePack(locale);
    const packs = directory?.locales ?? listLocalePackSummaries();
    const t = (key: MessageKey | (string & {}), params?: TranslationParams): string =>
      translateRaw(key, params, locale);
    return { locale, pack, packs, localesDir: directory?.dir ?? null, setLocale, refreshPacks: syncDirectoryLocalePacks, t };
  }, [locale, registryVersion, setLocale]);

  return <I18nContext value={value}>{children}</I18nContext>;
}

export function useI18n(): I18nContextValue {
  const ctx = useContext(I18nContext);
  if (ctx) return ctx;
  const current = getActiveLocale();
  return {
    locale: current,
    pack: getLocalePack(current),
    packs: directory?.locales ?? listLocalePackSummaries(),
    localesDir: directory?.dir ?? null,
    setLocale: (next) => {
      void activateLocale(next);
    },
    refreshPacks: syncDirectoryLocalePacks,
    t: (key, params) => translateRaw(key, params, current),
  };
}
