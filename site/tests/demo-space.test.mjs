// Keep the disk, output budget and unknown recovery dependencies distinct in the static Console.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdir } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { launchBrowser } from '../scripts/browser.mjs';
import { serve } from '../scripts/serve.mjs';

const dist = resolve(process.env.TYCHO_DOCS_CHECK_DIST ?? join(import.meta.dirname, '../dist'));

function previewShots() {
  if (process.env.TYCHO_DOCS_SHOTS) return process.env.TYCHO_DOCS_SHOTS;
  // Only the PR preview is an evidence archive. Never add test images to Pages.
  const refs = spawnSync('git', ['for-each-ref', '--points-at=HEAD', '--format=%(refname)', 'refs/remotes/pull'], { encoding: 'utf8' });
  if (refs.status === 0 && /^refs\/remotes\/pull\/\d+\/merge$/m.test(refs.stdout)) return join(dist, 'storage-checks');
}

test('offline capacity is read-only and the backup estimate stays unknown', async () => {
  const browser = await launchBrowser();
  const { url, close } = await serve(dist);
  try {
    const shots = previewShots();
    if (shots) await mkdir(shots, { recursive: true });
    for (const [width, height] of [[390, 844], [1440, 900], [1920, 1080]]) for (const theme of ['light', 'dark']) {
      const touch = width === 390;
      const lang = width === 1920 ? 'en' : 'zh';
      const en = lang === 'en';
      const page = await browser.newPage({ viewport: { width, height }, colorScheme: theme, hasTouch: touch, isMobile: touch });
      const escaped = [];
      page.on('request', request => {
        const target = new URL(request.url());
        if (target.origin !== new URL(url).origin || target.pathname.startsWith('/api/')) escaped.push(target.pathname);
      });
      const capture = async (item, name) => {
        await page.evaluate(() => document.fonts.ready);
        await item.evaluate(el => el.scrollIntoView({ block: 'center', behavior: 'instant' }));
        assert.ok(await item.evaluate(el => el.scrollWidth <= el.clientWidth + 1));
        assert.equal(await page.evaluate(() => document.documentElement.dataset.theme), theme);
        if (shots) await page.screenshot({ path: join(shots, [name, width, theme, lang].join('-') + '.png'), animations: 'disabled' });
      };
      await page.addInitScript(value => localStorage.setItem('starlight-theme', value), theme);
      const demo = url + 'demo/?lang=' + lang + '#';
      await page.goto(demo + '/compute?tab=machines');
      const disk = page.locator('[data-machine-id="linux-gpu-01"] [data-slot="machine-space"]');
      await disk.getByText(en ? /Output disk has less/ : /输出盘余量不足/).waitFor();
      await page.locator('[data-machine-id="macbook-pro"]').getByText(en ? /Insufficient output budget/ : /输出预算不足/).waitFor();
      const summary = disk.locator('summary');
      if (touch) await summary.tap();
      else await summary.press('Enter');
      await disk.getByText(en ? /Each round reserves/ : /每轮预留/).waitFor();
      await capture(disk, 'machine');
      if (touch) {
        const pane = page.locator('[data-slot="v1-compute-machines"]');
        const budget = pane.locator('[data-machine-id="macbook-pro"] [data-slot="machine-space"]');
        const warning = budget.getByRole('status').locator('p');
        assert.equal(await warning.innerText(), '输出预算不足一轮。请等结果回传，或核对待传输出预算。');
        const before = await pane.evaluate(el => el.scrollTop);
        await capture(budget, 'machine-budget');
        assert.ok(await pane.evaluate(el => el.scrollTop) > before, 'The machine list must scroll to the second warning');
        // A rendered paragraph can still be clipped by the pane or covered by the demo footer.
        const visible = await warning.evaluate(el => {
          const bounds = el.closest('[data-slot="v1-compute-machines"]').getBoundingClientRect();
          const range = document.createRange();
          range.selectNodeContents(el);
          const lines = [...range.getClientRects()];
          return el.scrollWidth <= el.clientWidth && el.scrollHeight <= el.clientHeight && lines.length > 0 &&
            lines.every(({ left, right, top, bottom }) => {
              if (left < Math.max(0, bounds.left) || right > Math.min(innerWidth, bounds.right) ||
                  top < Math.max(0, bounds.top) || bottom > Math.min(innerHeight, bounds.bottom)) return false;
              return [left + 1, (left + right) / 2, right - 1].every(x =>
                [top + 1, (top + bottom) / 2, bottom - 1].every(y => el.contains(document.elementFromPoint(x, y))));
            });
        });
        assert.ok(visible, 'Every line of the second warning must be in view and unobscured');
      }
      await page.goto(demo + '/system/maintenance');
      const preview = page.locator('[data-slot="backup-space"]');
      const button = preview.getByRole('button');
      await button.waitFor();
      assert.equal(await preview.getByRole('status').innerText(), '');
      if (touch) await button.tap();
      else await button.press('Enter');
      await preview.getByText(en ? /Rollback set unknown/ : /当前回退集无法确认/).waitFor();
      await preview.getByText(en ? /Reclaimable space unknown/ : /可释放上限未知/).waitFor();
      await capture(preview, 'backup');
      const check = await page.evaluate(async () => {
        const path = '/api/backup/space';
        const read = async () => (await fetch(path)).json();
        const first = await read();
        const invalid = await Promise.all([fetch(path + '?dir=test'), fetch(path, {method:'POST'}), fetch('/api/backup', {method:'POST'})]);
        return { first, next: await read(), rejected: invalid.every(r => !r.ok) };
      });
      assert.equal(check.rejected, true);
      assert.deepEqual(check.next, check.first);
      assert.equal(check.first.rollback, 'unknown');
      assert.equal(check.first.reclaimable, null);
      assert.equal(escaped.length, 0);
      await page.close();
    }
  } finally {
    await browser.close();
    await close();
  }
});
