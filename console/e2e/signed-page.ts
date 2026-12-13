// Only the dispatch fixture has a single, known loopback document to seed.
import { isDeepStrictEqual } from 'node:util';
import type { Browser, BrowserContext, BrowserContextOptions, Request } from '@playwright/test';

type Snapshot = Awaited<ReturnType<BrowserContext['storageState']>>;

function verify(kind: string, valid: boolean) {
  if (!valid) throw new Error('Fixture state mismatch: ' + kind);
}

function shape(value: unknown, fields: string) {
  return !!value && typeof value === 'object' &&
    Object.getPrototypeOf(value) === Object.prototype && Object.getOwnPropertySymbols(value).length === 0 &&
    isDeepStrictEqual(Object.getOwnPropertyNames(value).sort(), fields.split(' ').sort());
}

export async function signedPage(browser: Browser, base: string, state: Snapshot,
  options: Omit<BrowserContextOptions, 'storageState'>) {
  const url = new URL(base);
  verify('snapshot', shape(state, 'cookies origins') && Array.isArray(state.origins) && state.origins.length === 1);
  const source = state.origins[0];
  verify('origin', shape(source, 'origin localStorage') && url.protocol === 'http:' &&
    url.hostname === '127.0.0.1' && source.origin === url.origin);
  const entries = source.localStorage;
  verify('localStorage', Array.isArray(entries) && entries.length > 0 &&
    Array.from(entries).every(item => shape(item, 'name value') && typeof item.name === 'string' && typeof item.value === 'string') &&
    new Set(entries.map(item => item.name)).size === entries.length);
  verify('cookies', Array.isArray(state.cookies) && state.cookies.length > 0 && Array.from(state.cookies).every(cookie =>
    shape(cookie, 'name value domain path expires httpOnly secure sameSite') &&
    typeof cookie.name === 'string' && typeof cookie.value === 'string' && cookie.domain === url.hostname &&
    typeof cookie.path === 'string' && Number.isFinite(cookie.expires) && typeof cookie.httpOnly === 'boolean' &&
    typeof cookie.secure === 'boolean' && ['Strict', 'Lax', 'None'].includes(cookie.sameSite)));

  const page = await browser.newPage({ ...options, storageState: { cookies: state.cookies, origins: [] } });
  let unused = true;
  async function firstGoto(destination: string) {
    try {
      verify('first navigation', unused && new URL(destination).origin === source.origin);
      unused = false;
      verify('cookie readback', isDeepStrictEqual(await page.context().cookies(), state.cookies));
      // An intervening redirect or reload would make the first-document check ambiguous.
      let documents = 0;
      function count(request: Request) {
        if (request.isNavigationRequest() && request.frame() === page.mainFrame()) documents++;
      }
      const init = await page.addInitScript(({ origin, localStorage: items }) => {
        if (top !== window || location.origin !== origin) return;
        const key = Symbol.for('fixture.initialEquality');
        const fresh = !Reflect.has(window, key) && !localStorage.length && document.readyState === 'loading';
        if (fresh) for (const item of items) localStorage.setItem(item.name, item.value);
        const equal = fresh && localStorage.length === items.length &&
          items.every(item => localStorage.getItem(item.name) === item.value);
        Object.defineProperty(window, key, { value: equal, configurable: true });
      }, source);
      page.on('request', count);
      try {
        const response = await page.goto(destination);
        verify('single document', documents === 1 && !!response?.ok());
      } finally {
        page.off('request', count);
        await init.dispose();
      }
      verify('before scripts', await page.evaluate(() => {
        const key = Symbol.for('fixture.initialEquality');
        const equal = Reflect.get(window, key) === true;
        return Reflect.deleteProperty(window, key) && equal;
      }));
    } catch (error) {
      await page.close();
      throw error;
    }
  }
  return { page, firstGoto };
}
