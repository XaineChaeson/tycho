// The offline Console must paginate its own GET samples and restore the selected task after Back.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdir } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';
import test from 'node:test';
import { launchBrowser } from '../scripts/browser.mjs';
import { serve } from '../scripts/serve.mjs';

test('usage pages stay offline, scoped and read-only', async () => {
  const browser = await launchBrowser();
  const dist = resolve(process.env.TYCHO_DOCS_CHECK_DIST ?? fileURLToPath(new URL('../dist', import.meta.url)));
  const { url, close } = await serve(dist);
  try {
    // The PR preview is archived separately. Never ship verification images to Pages.
    const refs = spawnSync('git', ['for-each-ref', '--points-at=HEAD', '--format=%(refname)', 'refs/remotes/pull'], { encoding: 'utf8' });
    const preview = refs.status === 0 && /^refs\/remotes\/pull\/\d+\/merge$/m.test(refs.stdout);
    const shots = process.env.TYCHO_DOCS_SHOTS || (preview && resolve(dist, 'usage-checks'));
    if (shots) await mkdir(shots, { recursive: true });
    const page = await browser.newPage({ hasTouch: true });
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
        if (shots) await page.screenshot({
          path: resolve(shots, `usage-${width}-${colorScheme}.png`), animations: 'disabled',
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
      const group = await read('&project=' + a.tasks[0].project_id);
      const changed = await read('&page=2&version=' + '0'.repeat(64));
      const back = await read('&anchor=' + b.tasks[0].task_id);
      return [a.tasks.length + b.tasks.length === a.total, changed.page, back.page,
        group.total > 0 && group.total < a.total && group.tasks.every(t => t.project_id === a.tasks[0].project_id),
        (await fetch(path, { method: 'POST' })).ok,
        ...await Promise.all(['&page=0', '&page=2&page=1', '&login=unknown', '&project=unknown', '&extra=x'].map(async suffix => (await fetch(path + suffix)).ok))];
    });
    assert.deepEqual(checks, [true, 1, 2, true, false, false, false, false, false, false]);
    // Use an older synthetic node only inside this test. Do not submit an upgrade.
    await page.route('**/scene-zh.json', async route => {
      const scene = await (await route.fetch()).json();
      const fleet = scene.seedMap['/api/machines'];
      const node = fleet.machines.find(m => m.id === 'linux-gpu-01').node;
      fleet.host_version = '1.7.0';
      node.release.version = '1.6.0';
      node.release_check = 'sample';
      await route.fulfill({ json: scene });
    });
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto(url + 'demo/?lang=zh&go=machines');
    const release = page.locator('[data-slot="machine-release"] button').first();
    await release.waitFor();
    assert.ok(await release.evaluate(el => el.getBoundingClientRect().height >= 44));
    await release.evaluate(el => el.scrollIntoView({ block: 'center', behavior: 'instant' }));
    if (shots) await page.screenshot({ path: resolve(shots, 'machine-release-390.png'), animations: 'disabled' });
    assert.deepEqual(escaped, []);
  } finally {
    await browser.close();
    await close();
  }
});
