// Prevent a stage-only mock from hiding a broken path from a scheduled turn to Git and back.
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { expect, test } from '@playwright/test';

test('Wiki run history opens the original diff and reads back the recorded revert', async ({ page }) => {
  const child = spawn(process.execPath, ['tests/console-stage.ts'], {
    cwd: fileURLToPath(new URL('../..', import.meta.url)),
    stdio: ['pipe', 'pipe', 'inherit'],
    env: { ...process.env, TYCHO_WIKI_RUNS_STAGE: '1' },
  });
  try {
    const lines = createInterface({ input: child.stdout });
    const { value: line } = await lines[Symbol.asyncIterator]().next();
    if (!line) throw Error('Wiki stage exited before startup');
    const { url, login, wikiRuns } = JSON.parse(line);
    const capture = async (name: string, width: number, height: number) => {
      await page.setViewportSize({ width, height });
      await page.evaluate(() => document.fonts.ready.then(() => undefined));
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBeTruthy();
      if (process.env.TYCHO_RUN_SHOTS)
        await page.screenshot({ path: process.env.TYCHO_RUN_SHOTS + '/' + name + '.png', animations: 'disabled' });
    };
    await page.goto(url + login);
    await page.getByRole('button', { name: '进入' }).click();
    await page.waitForURL('**/#/dispatch');
    await page.goto(url + '/#/wiki?tab=patrol&vault=' + wikiRuns.vault);
    const list = page.locator('[data-slot=wiki-runs]');
    await list.getByText('定时整理').first().click();
    await expect(list.getByText('已提交').first()).toBeVisible();
    await list.getByText('手动巡检').first().click();
    await capture('history', 1440, 900);
    await page.goto(url + '/#/agents/' + wikiRuns.project + '/schedule');
    await page
      .locator('summary')
      .filter({ hasText: /触发记录|历史|最近触发/ })
      .first()
      .click();
    await page.getByText('本次 Wiki 操作').last().click();
    const details = page.locator('[data-slot=wiki-run-detail]').last();
    await expect(details.getByText('规则第 1 版')).toBeVisible();
    const newer = page.getByText('本次 Wiki 操作').first();
    await newer.click();
    const second = page.locator('[data-slot=wiki-run-detail]').first();
    for (const label of [
      '规则第 2 版',
      '内容相同，未新建提交',
      '页面已更新，请重新核对',
      '涉及人类锁定段，已拦截',
      '当前授权不允许此操作',
    ]) {
      await expect(second.getByText(label)).toBeVisible();
    }
    await expect(second.getByText('回滚此提交')).toHaveCount(0);
    await second.scrollIntoViewIfNeeded();
    await capture('skips', 1440, 900);
    await newer.click();
    await details.getByText('查看差异').first().click();
    await expect(details.getByText('值班记录已核对。', { exact: false }).first()).toBeVisible();
    await details.scrollIntoViewIfNeeded();
    await capture('diff', 1920, 1080);
    await page.setViewportSize({ width: 390, height: 844 });
    await details.scrollIntoViewIfNeeded();
    await expect(details).not.toContainText(/\b[0-9A-HJKMNP-TV-Z]{26}\b/);
    await capture('mobile', 390, 844);
    await details.getByText('回滚此提交').click();
    await page.getByRole('button', { name: '确认回滚' }).click();
    await expect(details.getByText('已撤回')).toBeVisible();
    await page.reload();
    await page
      .locator('summary')
      .filter({ hasText: /触发记录|历史|最近触发/ })
      .first()
      .click();
    await page.getByText('本次 Wiki 操作').last().click();
    await expect(details.getByText('已撤回')).toBeVisible();
    await details.getByText('查看撤回差异').click();
    await expect(details.locator('[data-diff-kind=removed]').filter({ hasText: '值班记录已核对。' })).toBeVisible();
    await page.setViewportSize({ width: 1440, height: 900 });
    await details.scrollIntoViewIfNeeded();
    await capture('reverted', 1440, 900);
  } finally {
    if (child.exitCode === null) {
      const stopped = once(child, 'exit');
      child.stdin.end();
      await stopped;
    }
  }
});
