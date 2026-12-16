// The current wake and the selected dispatch must survive a narrow layout and a change of round.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { launchBrowser } from '../scripts/browser.mjs';
import { serve } from '../scripts/serve.mjs';

test('Canary history keeps old files and missing evidence separate from the current wake', async () => {
  const dist = resolve(process.env.TYCHO_DOCS_CHECK_DIST ?? join(import.meta.dirname, '../dist'));
  // Only a PR preview carries the visual evidence. Pages uses the same checks on main.
  const preview = process.env.CI && execFileSync('git', [
    'for-each-ref', '--points-at=HEAD', '--format=%(refname)', 'refs/remotes/pull',
  ], { encoding: 'utf8' }).trim();
  const shots = process.env.TYCHO_DOCS_SHOTS ?? (preview && join(dist, 'demo/history'));
  const browser = await launchBrowser();
  const server = await serve(dist);
  try {
    for (const [width, height] of [[1440, 900], [1920, 1080], [390, 844]]) {
      for (const theme of ['light', 'dark']) {
        const lang = width === 1920 ? 'en' : 'zh';
        const en = lang === 'en';
        const page = await browser.newPage({ viewport: { width, height }, colorScheme: theme,
          hasTouch: width === 390, reducedMotion: 'reduce' });
        const escaped = [];
        page.on('request', request => {
          const target = new URL(request.url());
          if (target.origin !== new URL(server.url).origin || target.pathname.startsWith('/api/')) escaped.push(target.pathname);
        });
        const base = server.url + 'demo/';
        const { seedMap } = await (await page.request.get(base + 'scene-' + lang + '.json')).json();
        const title = en ? 'Recheck retries after the canary' : '复查灰度部署的重试率';
        const { task, runs } = Object.values(seedMap).find(item => item?.task?.title === title && item.runs);
        assert.equal(runs.length, 2);
        await page.goto(base + '?lang=' + lang + '#/dispatch?view=timeline&task=' + task.id + '&run=' + runs[0].id + '&tab=live');
        const wake = page.locator('[data-branch-kind="waiting_timer"]');
        const pills = page.locator('[data-slot="v1-cockpit-rounds"] button[data-round-index]');
        const record = page.locator('[data-slot="round-placement"]');
        const cards = page.locator('[data-slot="round-turn-card"]');
        const capture = async (part, target) => {
          await target.scrollIntoViewIfNeeded();
          await page.evaluate(() => document.fonts.ready.then(() => {}));
          assert.ok((await wake.innerText()).includes(task.reason));
          assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
          assert.ok(await target.evaluate(el => el.scrollWidth <= el.clientWidth + 1));
          if (shots) await page.screenshot({ path: join(shots, `${part}-${width}-${theme}.png`), animations: 'disabled' });
        };
        await pills.first().click();
        await cards.first().locator('[data-slot="round-instruction"] button').click();
        const prompt = cards.first().locator('[data-slot="round-instruction-full"]');
        await prompt.getByText('retry-baseline.csv', { exact: true }).waitFor();
        assert.ok((await prompt.innerText()).includes(runs[0].instruction.goal));
        assert.ok(!(await prompt.innerText()).includes(task.goal));
        await capture('file', prompt);
        await cards.nth(1).getByText(en ? /No instruction summary/ : /本轮没有指令摘要/).waitFor();
        await page.locator('[data-slot="v1-thread-cockpit"]').getByRole('tab', { name: en ? 'Diagnostics' : '派发诊断' }).click();
        await record.getByText(en ? /reason for the switch/ : /改选原因未记录/).waitFor();
        assert.match(await record.innerText(), /codex.*claude/is);
        await capture('decision', record);
        await pills.nth(1).click();
        await record.getByText(en ? /Selection rule not recorded/ : /派发依据未记录/).waitFor();
        assert.doesNotMatch(await record.innerText(), /codex|retry-baseline/i);
        await capture('unknown', record);
        assert.deepEqual(escaped, []);
        await page.close();
      }
    }
  } finally {
    await browser.close();
    await server.close();
  }
});
