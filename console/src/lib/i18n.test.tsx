import { afterEach, describe, expect, test } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import { BUILTIN_EN_MESSAGES, BUILTIN_ZH_CN_MESSAGES } from '@shared/locales/index.ts';
import { registerLocalePack, replaceDirectoryLocalePacks, setActiveLocale, t } from '@shared/i18n.ts';
import { open, serve } from '@/test/harness';
import { App } from '@/app';
import { initializeConsoleLocale } from './i18n';

describe('hot-pluggable internationalization engine', () => {
  afterEach(() => {
    localStorage.removeItem('tycho.locale');
    replaceDirectoryLocalePacks([]);
    setActiveLocale('zh-CN');
    document.documentElement.lang = 'zh-CN';
    document.documentElement.dir = 'ltr';
  });

  test('built-in zh-CN and en JSON packs maintain exact key parity with readable values', () => {
    const zhKeys = Object.keys(BUILTIN_ZH_CN_MESSAGES).sort();
    const enKeys = Object.keys(BUILTIN_EN_MESSAGES).sort();
    expect(enKeys).toEqual(zhKeys);
    for (const [locale, messages] of [['zh-CN', BUILTIN_ZH_CN_MESSAGES], ['en', BUILTIN_EN_MESSAGES]] as const) {
      for (const [key, value] of Object.entries(messages)) {
        const label = `${locale}[${key}]`;
        expect(value.trim().length, label).toBeGreaterThan(0);
        expect(value, label).not.toMatch(/\p{Cs}/u);
        expect(value, label).not.toContain('\uFFFD');
        expect(value.trim(), label).not.toMatch(/^(?:[?\uFF1F]\s*)+$/u);
      }
    }
  });

  test('the Chinese release card explains that the host upgrade is still in progress', () => {
    expect(t('tsk.release.hostBusy', undefined, 'zh-CN')).toBe('宿主机正在升级，等它完成后再上线。');
  });

  test('hot-plugging a new language pack at runtime switches UI dynamically with automatic fallback', () => {
    registerLocalePack({
      id: 'ja',
      name: 'Japanese',
      nativeName: '日本語',
      shortLabel: 'JA',
      direction: 'ltr',
      fallback: 'en',
      messages: {
        'nav.overview': '概要',
        'nav.accounts': 'アカウント',
      },
    });
    setActiveLocale('ja');
    expect(t('nav.overview')).toBe('概要');
    expect(t('nav.accounts')).toBe('アカウント');
    // Unprovided key falls back cleanly to fallback ('en')
    expect(t('nav.machines')).toBe('Machines');
  });

  test('selecting English from the sidebar language menu switches UI chrome and persists ui.locale', async () => {
    const { user, calls } = open('#/', (call) => {
      if (call.method === 'PUT' && call.path === '/api/settings/ui.locale') return { ok: true };
      return undefined;
    });

    expect(await screen.findByRole('link', { name: '派发' })).toBeInTheDocument();
    expect(document.documentElement.lang).toBe('zh-CN');

    await user.click(screen.getByRole('button', { name: /切换语言|Switch language/ }));

    expect(await screen.findByRole('link', { name: 'Dispatch' })).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Inbox' })).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Accounts & Nodes' })).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'System' })).toBeInTheDocument();
    expect(document.documentElement.lang).toBe('en');
    expect(localStorage.getItem('tycho.locale')).toBe('en');

    await waitFor(() => {
      expect(calls).toContainEqual({
        path: '/api/settings/ui.locale',
        method: 'PUT',
        body: { value: 'en' },
      });
    });
  });

  test('starts in the active directory language and fetches only its overridden messages', async () => {
    const { reads } = serve(({ path }) => {
      if (path === '/api/locales') return { dir: '/locales', active: 'en', locales: [
        { id: 'en', builtin: true, has_override: true },
        { id: 'ja', builtin: false, has_override: false },
      ] };
      if (path === '/api/locales/en') return {
        pack: { id: 'en', name: 'English', nativeName: 'English', shortLabel: 'EN', direction: 'ltr', messages: { 'v1.shell.navDispatch': 'Dispatch override' } },
      };
      return undefined;
    });
    await initializeConsoleLocale();
    render(<App />);
    expect(await screen.findByRole('link', { name: 'Dispatch override' })).toBeVisible();
    expect(screen.getByRole('link', { name: 'Inbox' })).toBeVisible();
    expect(reads).not.toContain('/api/locales/ja');
  });

  test('server state.locale synchronizes console language on load', async () => {
    open('#/', (call) => {
      if (call.path === '/api/state') {
        return {
          locale: 'en',
          router: { alive: true, error: null, host_error: null, restarting: false, turn: null, projects: [] },
          dispatch: { degraded: false, recovering: false, paused: null },
          channels: { wecom: null },
          gateway: { state: 'off', since: null, error: null },
          launching_runs: [],
        };
      }
      return undefined;
    });

    expect(await screen.findByRole('link', { name: 'Dispatch' })).toBeInTheDocument();
    expect(document.documentElement.lang).toBe('en');
  });
});
