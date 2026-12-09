// Prevents AI and stale decisions inflating the badge, bulk approval of live questions,
// and local triage actions losing their undo, keyboard, or mobile behavior.
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { expect, test, type Page } from '@playwright/test';

test.use({ channel: process.platform === 'win32' && !process.env.CI ? 'msedge' : undefined });

async function capture(page: Page, name: string) {
  await page.evaluate(() => document.fonts.ready);
  await expect(page.locator('body')).not.toContainText(/[0-9A-HJKMNP-TV-Z]{26}/);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(page.viewportSize()!.width);
  if (process.env.TYCHO_INBOX_SHOTS) await page.screenshot({ animations: 'disabled', path: join(process.env.TYCHO_INBOX_SHOTS, name + '.png') });
}

test('inbox triages real blockers, samples AI decisions and restores batch actions', async ({ browser }) => {
  const child = spawn(process.execPath, ['console/e2e/inbox-stage.mjs'], {
    cwd: fileURLToPath(new URL('../..', import.meta.url)), stdio: ['pipe', 'pipe', 'inherit'],
  });
  try {
    let stage: { url: string; login: string } | undefined;
    for await (const line of createInterface({ input: child.stdout })) {
      if (line.startsWith('{')) { stage = JSON.parse(line); break; }
    }
    if (!stage) throw new Error('收件箱测试账本未就绪');
    const page = await browser.newPage({ baseURL: stage.url, viewport: { width: 1920, height: 1080 }, reducedMotion: 'reduce', colorScheme: 'light' });
    await page.goto(stage.login);
    await page.locator('#enter button').click();
    await page.waitForURL('**/#/dispatch');
    await page.goto('/#/inbox');
    const businessWrites: string[] = [];
    page.on('request', request => {
      if (request.method() === 'POST' && /\/api\/(approvals\/[^/]+\/(answer|override)|config-proposals\/[^/]+\/(approve|reject))/.test(request.url())) {
        businessWrites.push(new URL(request.url()).pathname);
      }
    });
    const pending = page.getByRole('tab', { name: /待你处理/ });
    const ai = page.getByRole('tab', { name: /AI 已代办/ });
    const history = page.getByRole('tab', { name: /已处理|历史/ });
    const undo = page.getByRole('button', { name: '撤销', exact: true });
    const box = (title: RegExp) => page.getByRole('checkbox', { name: title });
    const badge = page.locator('a[href="#/inbox"]').filter({ visible: true });
    await expect(pending).toHaveAttribute('aria-selected', 'true');
    await expect(badge).toContainText(/4/);
    await expect(box(/确认发布窗口/)).toBeVisible();
    await expect(box(/已结束的灰度演练|安排回退演练/)).toHaveCount(0);
    const surface = page.locator('[data-slot="v1-inbox-page"]');
    const lightBackground = await surface.evaluate(el => getComputedStyle(el).backgroundColor);
    await capture(page, '01-grouped-1920-light');
    await page.emulateMedia({ colorScheme: 'dark' });
    await expect(surface).not.toHaveCSS('background-color', lightBackground);
    await capture(page, '08-grouped-1920-dark');

    await box(/确认发布窗口/).check();
    await box(/单机最大并行会话数/).check();
    await expect(page.getByText(/逐项|逐条|单独核对/).first()).toBeVisible();
    await expect(page.getByRole('toolbar').getByRole('button', { name: '标为已阅' })).toHaveCount(0);
    await page.keyboard.press('Escape');
    await expect(box(/确认发布窗口/)).not.toBeChecked();
    await ai.click();
    await expect(box(/归档上周值班记录|归档已结案任务/)).toHaveCount(0);
    const aiRows = box(/安排回退演练|补齐交接记录|复查流量采样/);
    await expect(aiRows).toHaveCount(3);
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.emulateMedia({ colorScheme: 'dark' });
    await page.getByRole('button', { name: /安排回退演练/ }).click();
    await expect(page.getByRole('button', { name: /改判|修改结论/ })).toBeVisible();
    await expect(page.getByRole('button', { name: '展开完整结论' })).toHaveAttribute('aria-expanded', 'false');
    await capture(page, '02-ai-1440-dark');

    await aiRows.first().click();
    await aiRows.last().click({ modifiers: ['Shift'] });
    await expect(aiRows.and(page.locator(':checked'))).toHaveCount(3);
    await capture(page, '03-batch-1440-dark');
    await page.getByRole('button', { name: /^标为已阅$|^归档$/ }).first().click();
    await expect(aiRows).toHaveCount(0);
    await expect(undo).toBeVisible();
    await pending.click();
    await box(/确认发布窗口/).check();
    await capture(page, '04-undo-1440-dark');
    await undo.click();
    await ai.click();
    await expect(aiRows).toHaveCount(3);

    await page.keyboard.press('Escape');
    await page.keyboard.press('j');
    await page.keyboard.press('x');
    await expect(aiRows.and(page.locator(':checked'))).toHaveCount(1);
    await page.keyboard.press('Escape');
    await page.keyboard.press('k');
    await page.keyboard.press('Enter');
    await expect(page.getByRole('button', { name: /改判|修改结论/ })).toBeVisible();
    await page.keyboard.press('e');
    await expect(aiRows).toHaveCount(2);
    await undo.click();
    await expect(aiRows).toHaveCount(3);
    await page.getByRole('button', { name: /全部标为已阅/ }).click();
    await expect(aiRows).toHaveCount(0);
    const ledgerReviews = async () => {
      const { approvals } = await (await page.request.get('/api/approvals')).json() as {
        approvals: { task_title: string; reviewed_at: string | null }[];
      };
      return approvals.filter(card => ['复查流量采样', '补齐交接记录', '安排回退演练'].includes(card.task_title) && card.reviewed_at).length;
    };
    expect(await ledgerReviews()).toBe(3);
    await undo.click();
    await expect.poll(ledgerReviews).toBe(0);

    await history.click();
    await expect(history).toHaveAttribute('aria-selected', 'true');
    await expect(page.getByRole('button', { name: /已结束的灰度演练/ })).toBeVisible();
    const search = page.getByRole('searchbox');
    await search.pressSequentially('jkxe');
    await expect(search).toHaveValue('jkxe');
    await search.fill('');
    await expect(page.getByRole('button', { name: /归档上周值班记录/ })).toBeVisible();
    await expect(page.getByRole('button', { name: /已结束的灰度演练/ })).toBeVisible();
    await expect(page.getByRole('button', { name: /归档已结案任务/ }).first()).toBeVisible();
    await page.getByRole('combobox', { name: '按类型筛选' }).selectOption('decision');
    await page.getByRole('combobox', { name: '按智能体筛选收件箱' }).selectOption({ label: '发布值班' });
    await search.fill('灰度演练');
    await expect(page.getByRole('button', { name: /已结束的灰度演练/ })).toBeVisible();
    await expect(page.getByRole('button', { name: /归档上周值班记录/ })).toHaveCount(0);
    await page.getByRole('combobox', { name: '按智能体筛选收件箱' }).selectOption('');
    await pending.click();
    await page.setViewportSize({ width: 390, height: 844 });
    await capture(page, '05-mobile-390-dark');
    await page.emulateMedia({ colorScheme: 'light' });
    await expect(surface).toHaveCSS('background-color', lightBackground);
    await capture(page, '06-mobile-390-light');
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.clock.install();
    await box(/确认发布窗口/).check();
    await page.getByRole('button', { name: '稍后提醒' }).click();
    await page.getByRole('button', { name: '明天 09:00' }).click();
    await expect(box(/确认发布窗口/)).toHaveCount(0);
    await undo.click();
    await expect(box(/确认发布窗口/)).toBeVisible();
    const groups = page.getByRole('checkbox', { name: /全选|选择整组/ });
    for (const group of await groups.all()) await group.check();
    await page.getByRole('button', { name: /稍后提醒/ }).click();
    await page.getByText('1 小时后', { exact: true }).click();
    await expect(box(/确认发布窗口/)).toHaveCount(0);
    await page.clock.fastForward(5100);
    await expect(undo).toHaveCount(0);
    await capture(page, '07-zero-1440-light');
    await page.reload();
    await expect(pending).toBeVisible();
    await expect(box(/确认发布窗口/)).toHaveCount(0);
    await page.clock.fastForward(3_600_000);
    await expect(box(/确认发布窗口/)).toBeVisible();
    await expect(badge).toContainText(/4/);
    expect(businessWrites).toEqual([]);
    await page.close();
  } finally {
    if (child.exitCode === null) { const done = once(child, 'exit'); child.stdin.end(); await done; }
  }
});
