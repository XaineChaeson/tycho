// A registered account offer must survive HTTP projection, and a revoked
// offer must discard any unsent secret. No browser route serves the directory.
import '../../tests/guard.ts';
import assert from 'node:assert/strict';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { chromium, expect } from '@playwright/test';
import { EXECUTOR_IDS } from '../../adapters/all.ts';
import { registeredExecutors } from '../../adapters/access.ts';
import { registry } from '../../adapters/registry.ts';
import { consoleApp } from '../../tests/console-helpers.ts';
import { withFakeAdapters } from '../../tests/wp2-fixture.ts';
import { outsideLoopback } from './browser-policy.ts';

const shots = process.env.TYCHO_WP2_SHOTS;
const sizes = shots ? [[390, 844], [1440, 900], [1920, 1080]] : [[1440, 900]];

test('registered offers reach the built Console and lose access on revocation', async t => {
  await withFakeAdapters(async ids => {
    const app = await consoleApp(t, {
      consoleDir: resolve('console/dist'), executors: registeredExecutors([...EXECUTOR_IDS, ...ids]),
    });
    const id = 'fake-full';
    const unregistered = 'unknown-unregistered-exec';
    const data = await (await app.get('/api/accounts')).json();
    assert.deepEqual(data.account_logins[id], [{ way: 'key', available: true }]);
    assert.deepEqual(data.account_logins['fake-worker-only'], []);
    assert.equal(data.executors.includes(unregistered), false);
    assert.equal(registry.supports('fake-worker-only', 'lead'), false);
    const offer = registry.get(id);
    const original = offer.accountLogin;
    const browser = await chromium.launch({
      channel: !process.env.CI && ['win32', 'darwin'].includes(process.platform) ? 'msedge' : undefined,
    });
    try {
      for (const [width, height] of sizes) for (const theme of shots ? ['light', 'dark'] : ['light']) {
        const context = await browser.newContext({
          viewport: { width, height }, isMobile: width === 390, hasTouch: width === 390,
          colorScheme: theme, reducedMotion: 'reduce', locale: 'zh-CN', serviceWorkers: 'block',
        });
        try {
          // Install routing only for this case. Routing globally would turn off
          // HTTP caching in independent cold/warm navigation measurements.
          await context.route(outsideLoopback, route => route.abort('blockedbyclient'));
          const page = await context.newPage();
          const writes = [];
          page.on('request', request => {
            if (request.method() !== 'GET' && request.url().endsWith('/api/accounts')) writes.push(request.method());
          });
          await page.goto(app.url + await app.newLink());
          await page.getByRole('button', { name: '进入', exact: true }).click();
          await page.waitForURL(url => url.pathname !== '/login');
          await page.goto(app.url + '/#/compute');
          await page.getByRole('button', { name: '添加账号' }).click();
          const dialog = page.getByRole('dialog');
          const radio = dialog.getByRole('radio', { name: /fake-full/ });
          const next = dialog.getByRole('button', { name: '下一步' });
          const secret = dialog.locator('input[type=password]');
          await expect(dialog.getByRole('radio', { name: /fake-worker-only/ })).toBeDisabled();
          await expect(dialog.getByText(unregistered)).toHaveCount(0);
          await radio.check();
          await radio.focus();
          await expect(radio).toBeFocused();
          await expect(radio).toBeChecked();
          await expect(radio).toBeInViewport();
          if (shots) await page.screenshot({ path: join(shots, `wp2-registry-${width}-${theme}.png`), animations: 'disabled' });
          await next.click();
          await secret.fill('discard-this-fixture');
          offer.accountLogin = [];
          app.stream.publish('changed', {});
          await expect(radio).toBeDisabled();
          await expect(secret).toHaveCount(0);
          offer.accountLogin = original;
          app.stream.publish('changed', {});
          await expect(radio).toBeEnabled();
          await radio.check();
          await next.click();
          await expect(secret).toHaveValue('');
          await page.keyboard.press('Escape');
          await expect(dialog).toHaveCount(0);
          assert.deepEqual(writes, []);
        } finally {
          offer.accountLogin = original;
          await context.close();
        }
      }
    } finally {
      await browser.close();
    }
  });
  assert.equal(registry.get('fake-full'), undefined);
});
