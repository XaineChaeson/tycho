// Prevent responsive panes from passing a document-width check while individual controls or
// paragraphs are clipped. Evidence uses real ledger, Git and file data and the real SSE socket.
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { expect, test, type Locator, type Page } from '@playwright/test';

const repo = fileURLToPath(new URL('../..', import.meta.url));
const output = process.env.TYCHO_WAVE2_SHOTS;
type Stage = { url: string; login: string; wave2: { chatId: string; historyId: string; reportId: string; olderFile: string; cardId: string } };

async function insideViewport(locator: Locator): Promise<void> {
  expect(await locator.count(), locator.toString()).toBeGreaterThan(0);
  const overflow = await locator.evaluateAll(nodes => nodes.flatMap(node => {
    const box = node.getBoundingClientRect();
    if (!box.width || !box.height) return [];
    return box.left < -0.5 || box.right > innerWidth + 0.5
      ? [{ tag: node.tagName, text: node.textContent?.slice(0, 45), left: box.left, right: box.right }] : [];
  }));
  expect(overflow, locator.toString()).toEqual([]);
}

async function capture(page: Page, name: string): Promise<void> {
  await page.evaluate(() => document.fonts.ready.then(() => undefined));
  if (output) {
    mkdirSync(output, { recursive: true });
    await page.screenshot({ path: join(output, name), animations: 'disabled' });
  }
}

test('real workspaces keep every task, file, conversation and action reachable across seven viewport widths', async ({ playwright }) => {
  test.setTimeout(180_000);
  const browser = await playwright.chromium.launch(process.platform === 'win32' && !process.env.CI ? { channel: 'msedge' } : {});
  const child = spawn(process.execPath, ['tests/console-stage.ts'], {
    cwd: repo, env: { ...process.env, TYCHO_WAVE2_STAGE: '1' }, stdio: ['pipe', 'pipe', 'inherit'],
  });
  try {
    let stage: Stage | undefined;
    for await (const line of createInterface({ input: child.stdout })) {
      if (line.startsWith('{')) { stage = JSON.parse(line) as Stage; break; }
    }
    if (!stage) throw new Error('隔离服务未就绪');
    const { chatId, historyId, reportId, olderFile } = stage.wave2;
    const page = await browser.newPage({ baseURL: stage.url, colorScheme: 'light', reducedMotion: 'reduce',
      viewport: { width: 1728, height: 1000 } });
    const errors: string[] = [];
    page.on('pageerror', error => errors.push(error.message));
    await page.goto(stage.login);
    await page.getByRole('button', { name: '进入' }).click();
    await expect(page.getByRole('heading', { name: '派发态势', exact: true })).toBeVisible();
    const chat = `/#/agents/${chatId}/chat`;
    const receipt = page.locator('[data-slot="v1-chat-receipt-cards"] button').filter({ hasText: '复查发布窗口内的请求延迟' });
    await page.goto(chat);
    await expect(receipt).toBeVisible();
    await expect(page.getByRole('button', { name: /执行 1 步/ })).toBeVisible();
    const composer = page.locator('[data-slot="v1-chat-composer"] textarea');
    await composer.fill('继续核对这次长回合的发布清单，完成后告诉我结果。');
    await composer.press('Enter');
    const activity = page.locator('[data-slot="router-activity"]');
    await expect(activity).toHaveCount(2);
    child.stdin.write('wave2-step\n');
    await expect(activity.first()).toContainText('已 1 步');
    const header = page.locator('[data-slot="v1-topbar"]');
    for (const width of [1920, 1728]) {
      await page.setViewportSize({ width, height: width === 1920 ? 1080 : 1000 });
      const rail = page.locator('[data-slot="v1-chat-companion"]');
      await expect(rail).toBeVisible();
      const railBox = await rail.boundingBox();
      expect(railBox!.width).toBeGreaterThanOrEqual(320);
      expect(railBox!.width).toBeLessThanOrEqual(520);
      expect((await header.boundingBox())!.height).toBe(48);
      await insideViewport(header.locator('button:visible, a:visible'));
      await insideViewport(page.locator('[data-slot="v1-msg-agent"] p, [data-slot="v1-msg-agent"] code'));
    }
    await expect(activity.first().locator('time')).toBeVisible();
    await activity.first().getByRole('button').first().click();
    await expect(activity.first()).toContainText('list_tasks');
    await capture(page, 'w2-chat-1728-light.png');
    await activity.first().getByRole('button').first().click();

    for (const width of [360, 390, 412]) {
      await page.setViewportSize({ width, height: 844 });
      await insideViewport(page.locator('[data-slot="v1-msg-agent"] p, [data-slot="v1-msg-agent"] li, [data-slot="v1-msg-agent"] code'));
      await insideViewport(receipt);
      await insideViewport(receipt.locator('span'));
      await insideViewport(page.locator('[data-slot="v1-chat-composer"] button:visible, [data-slot="v1-chat-composer"] textarea'));
      if (width === 390) {
        await activity.first().scrollIntoViewIfNeeded();
        await expect(page.locator('[data-slot="v1-chat-composer"] [data-slot="router-activity"]')).toBeHidden();
        await capture(page, 'w2-mobile-390-chat.png');
      }
      await receipt.click();
      const sheet = page.locator('dialog[open][data-slot="task-detail-sheet"]');
      await expect(sheet.getByRole('heading', { name: '复查发布窗口内的请求延迟' })).toBeVisible();
      await insideViewport(sheet);
      expect((await sheet.boundingBox())!.width).toBeGreaterThanOrEqual(width - 2);
      if (width === 390) {
        await expect(sheet).toContainText(/release-window|summarize-latency/);
        await capture(page, 'w2-mobile-390-sheet.png');
      }
      await page.keyboard.press('Escape');
      await expect(sheet).toHaveCount(0);
      await expect(receipt).toBeFocused();
      for (const label of ['线程', '定时', '文件', '记忆', '设置', '对话']) {
        const tab = page.locator('[data-v1-agent-tab]').getByText(label, { exact: true });
        await tab.scrollIntoViewIfNeeded();
        await insideViewport(tab);
        await tab.click();
        await expect(tab.locator('..')).toHaveAttribute('aria-current', 'page');
      }
      await expect(receipt).toBeVisible();
    }

    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto('/#/inbox?filter=delivery');
    const delivery = page.locator('[data-inbox-group="delivery"]').getByRole('button', { name: /核对浅色与深色主题的对比度/ });
    await delivery.click();
    const inboxSheet = page.locator('dialog[data-slot="task-detail-sheet"]');
    await expect(inboxSheet.getByRole('button', { name: '放弃任务' })).toBeVisible();
    await expect(inboxSheet.getByLabel('返工说明')).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(inboxSheet).toHaveCount(0);
    await expect(delivery).toBeFocused();

    await page.emulateMedia({ colorScheme: 'dark' });
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(`/#/agents/${historyId}/work?view=list&task=${reportId}`);
    const history = page.locator('[data-slot="v1-work-history"]');
    await expect(page.getByRole('button', {name:'未关闭', exact:true})).toHaveAttribute('aria-pressed', 'true');
    await expect(history.locator('[data-slot="v1-work-row"]')).toHaveCount(0);
    const inspector = page.locator('[data-slot="v1-work-inspector"]');
    await expect(inspector).toContainText('交接窗口内 12 项探针全部通过');
    await inspector.getByRole('button', { name: /查看报告/ }).click();
    await expect(inspector.getByRole('heading', { name: '核验记录' })).toBeVisible();
    await capture(page, 'w2-work-1440-dark.png');
    await inspector.locator('[data-slot="v1-cockpit-rounds"] [data-round-index="1"]').click();
    await inspector.getByText('仅看当前轮', {exact:true}).click();
    await expect(inspector).toContainText('部署记录、回退版本与交接时间已核对');
    await expect(inspector).not.toContainText('交接窗口内 12 项探针全部通过');
    await page.getByRole('button', {name:'全部', exact:true}).click();
    const nextEnded = page.getByRole('button', { name: '加载更多', exact: true });
    await expect(nextEnded).toBeVisible();
    const extra = page.waitForResponse(response => {
      const url = new URL(response.url());
      return url.pathname === '/api/tasks/ended' && Boolean(url.searchParams.get('after')) && response.ok();
    });
    await nextEnded.click();
    await extra;
    await expect(nextEnded).toHaveCount(0);
    await expect(history).toContainText('发布窗口复盘 · 第 1 期');

    await page.emulateMedia({ colorScheme: 'light' });
    await page.setViewportSize({ width: 1024, height: 768 });
    await page.goto('/#/dispatch');
    const controls = page.locator('[data-slot="v1-topbar"] button:visible');
    await insideViewport(controls);
    expect(await controls.evaluateAll(nodes => nodes.every(node => {
      const box = node.getBoundingClientRect();
      return node.contains(document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2));
    }))).toBe(true);
    await page.goto(`/#/agents/${chatId}/files?file=${olderFile}`);
    await expect(page.locator('[data-slot="v1-files-preview"]')).toContainText('接班手册');
    await page.getByRole('button', { name: '属性与大纲' }).click();
    await insideViewport(page.locator('[data-slot="v1-files-properties"]'));
    await capture(page, 'w2-narrow-1024.png');
    expect(errors).toEqual([]);
  } finally {
    await browser.close();
    if (child.exitCode === null) {
      const exit = once(child, 'exit');
      child.stdin.end();
      await exit;
    }
  }
});
