// The offline Console must paginate its own GET samples and restore the selected task after Back.
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';
import test from 'node:test';
import { launchBrowser } from '../scripts/browser.mjs';
import { serve } from '../scripts/serve.mjs';

test('usage pages stay offline, scoped and read-only', async () => {
  const browser = await launchBrowser();
  const { url, close } = await serve(resolve(process.env.TYCHO_DOCS_CHECK_DIST ?? fileURLToPath(new URL('../dist', import.meta.url))));
  try {
    const page = await browser.newPage();
    const escaped = [];
    page.on('request', request => {
      const target = new URL(request.url());
      if (target.origin !== new URL(url).origin || target.pathname.startsWith('/api/')) escaped.push(target.pathname);
    });
    const button = name => page.getByRole('button', { name, exact: true });
    const rows = page.locator('section[aria-labelledby="usage-tasks"] a.grid');
    await page.goto(url + 'demo/?lang=zh#/compute?tab=usage');
    await button('查看全部任务').focus();
    await page.keyboard.press('Enter');
    await rows.nth(19).waitFor();
    assert.equal(await rows.count(), 20);
    for (const [width, height] of [[1440, 900], [1920, 1080], [390, 844]]) {
      await page.setViewportSize({ width, height });
      for (const colorScheme of ['light', 'dark']) {
        await page.evaluate(theme => window.postMessage({ type: 'tycho-demo-theme', theme }, location.origin), colorScheme);
        await page.locator('html[data-theme="' + colorScheme + '"]').waitFor();
        await page.evaluate(() => document.fonts.ready);
        const geometry = await rows.first().evaluate(el => ({
          grid: getComputedStyle(el).display,
          fits: el.scrollWidth <= el.clientWidth + 1 && document.documentElement.scrollWidth <= innerWidth,
          touch: el.getBoundingClientRect().height >= 44,
        }));
        assert.deepEqual(geometry, { grid: 'grid', fits: true, touch: true });
        if (process.env.TYCHO_CI_BROWSER === 'chromium') {
          const shot = await page.screenshot({ type: 'jpeg', quality: 78, animations: 'disabled' });
          const chunks = shot.toString('base64').match(/.{1,4096}/g);
          chunks.forEach((chunk, i) => console.log('USAGE-SAMPLE', width, colorScheme, i, chunks.length, chunk));
        }
        if (process.env.TYCHO_DOCS_SHOTS) await page.screenshot({
          path: resolve(process.env.TYCHO_DOCS_SHOTS, `usage-${width}-${colorScheme}.png`), animations: 'disabled',
        });
      }
    }
    await page.setViewportSize({ width: 1440, height: 900 });
    const first = await rows.first().getAttribute('href');
    await button('下一页').click();
    await rows.first().getByText('21', { exact: true }).waitFor();
    const target = await rows.first().getAttribute('href');
    assert.notEqual(first, target);
    await rows.first().focus();
    await page.keyboard.press('Enter');
    await page.waitForURL(u => u.hash === target);
    await page.locator('[data-slot="v1-dispatch-inspector"]').waitFor();
    await page.goBack();
    await page.locator('a.grid:focus').waitFor();
    assert.equal(await rows.first().getAttribute('href'), target);
    assert.ok(await rows.first().evaluate(el => document.activeElement === el));
    await button('返回排行').click();
    await button('查看全部任务').waitFor();
    const checks = await page.evaluate(async () => {
      const end = new Date();
      end.setHours(24, 0, 0, 0);
      const start = new Date(end);
      start.setDate(start.getDate() - 7);
      const path = '/api/usage/tasks?' + new URLSearchParams({ from: start.toISOString(), to: end.toISOString(), tz: String(-new Date().getTimezoneOffset()) });
      const read = async suffix => (await fetch(path + suffix)).json();
      const a = await read('');
      const b = await read('&page=2&version=' + a.version);
      const changed = await read('&page=2&version=' + '0'.repeat(64));
      const back = await read('&anchor=' + b.tasks[0].task_id);
      return [a.tasks.length + b.tasks.length === a.total, changed.page, back.page,
        (await fetch(path, { method: 'POST' })).ok,
        ...await Promise.all(['&page=0', '&page=2&page=1', '&login=unknown', '&project=unknown', '&extra=x'].map(async suffix => (await fetch(path + suffix)).ok))];
    });
    assert.deepEqual(checks, [true, 1, 2, false, false, false, false, false, false]);
    assert.deepEqual(escaped, []);
  } finally {
    await browser.close();
    await close();
  }
});
