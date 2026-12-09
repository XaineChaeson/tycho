// Touch selection can change without a pointerup. Its action must stay at the composer
// and preserve the selected excerpt through a tap, draft recovery, and submission.
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { expect, test, type Browser, type BrowserContext, type Locator } from '@playwright/test';

async function selectExcerpt(body: Locator, excerpt: string) {
  await body.evaluate((element, text) => {
    const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
    while (walker.nextNode()) {
      const node = walker.currentNode;
      const start = node.textContent!.indexOf(text);
      if (start < 0) continue;
      getSelection()!.setBaseAndExtent(node, start, node, start + text.length);
      return;
    }
    throw new Error('Seeded excerpt missing');
  }, excerpt);
}

let browser: Browser;
let host: ReturnType<typeof spawn>;
let stage: { login: string; url: string; wave2: { chatId: string } };
let storageState: Awaited<ReturnType<BrowserContext['storageState']>>;

test.beforeAll(async ({ playwright }) => {
  browser = await playwright.chromium.launch(process.platform === 'win32' && !process.env.CI ? { channel: 'msedge' } : {});
  host = spawn(process.execPath, ['tests/console-stage.ts'], {
    cwd: fileURLToPath(new URL('../..', import.meta.url)),
    env: { ...process.env, TYCHO_WAVE2_STAGE: '1', TYCHO_MOBILE_SCROLL_STAGE: '1' },
    stdio: ['pipe', 'pipe', 'inherit'],
  });
  for await (const line of createInterface({ input: host.stdout! })) {
    if (line.startsWith('{')) { stage = JSON.parse(line); break; }
  }
  if (!stage) throw new Error('Isolated Host exited before login');
  const login = await browser.newPage({ baseURL: stage.url });
  await login.goto(stage.login);
  await login.getByRole('button', { name: '进入' }).click();
  await expect(login.locator('[data-slot="v1-topbar"]')).toBeVisible();
  storageState = await login.context().storageState();
  await login.close();
});

test.afterAll(async () => {
  await browser?.close();
  if (host && host.exitCode === null) {
    const exit = once(host, 'exit');
    host.stdin!.end();
    await exit;
  }
});

test('touch selection docks above the input, restores the quote and draft, and sends them together', async () => {
  const page = await browser.newPage({ baseURL: stage.url, storageState, viewport: { width: 390, height: 844 },
    isMobile: true, hasTouch: true, colorScheme: 'light', reducedMotion: 'reduce' });
  await page.goto('/#/agents/' + stage.wave2.chatId + '/chat');
  const composer = page.locator('[data-slot="v1-chat-composer"]');
  const input = composer.locator('textarea').last();
  const draft = '请把这段观察补进交接记录。';
  const excerpt = '两个复核线程仍在等待最后一批观测';
  const message = page.getByRole('log').locator('[data-quotable]').filter({ hasText: excerpt });
  await input.fill(draft);
  await message.scrollIntoViewIfNeeded();
  await message.tap();
  // Edge touch emulation has no mobile OS selection handles. Set the browser's
  // actual selection without firing any synthetic mouse or selection events.
  await selectExcerpt(message, '复核线程');
  const bar = page.getByRole('toolbar', { name: '引用所选片段' });
  await expect(bar).toContainText('复核线程');
  // Updating the range like a native selection handle must not need another tap.
  await selectExcerpt(message, excerpt);
  await expect(bar).toContainText(excerpt);
  const selectionBottom = await page.evaluate(() => getSelection()!.getRangeAt(0).getBoundingClientRect().bottom);
  const barBox = (await bar.boundingBox())!;
  const inputBox = (await composer.locator('[data-slot="v1-composer-surface"]').boundingBox())!;
  expect(barBox.y).toBeGreaterThanOrEqual(selectionBottom);
  expect(inputBox.y - barBox.y - barBox.height).toBeGreaterThanOrEqual(-1);
  expect(inputBox.y - barBox.y - barBox.height).toBeLessThanOrEqual(12);
  const shots = process.env.TYCHO_V121_SHOTS;
  if (shots) await page.screenshot({ path: join(shots, 'v121-06-mobile-quote-390.png'), animations: 'disabled' });
  await bar.getByRole('button', { name: '引用', exact: true }).tap();
  const card = composer.locator('[data-quote-card]');
  await expect(card).toContainText(excerpt);
  await expect(input).toBeFocused();
  await page.reload();
  await expect(input).toHaveValue(draft);
  await expect(card).toContainText(excerpt);
  await composer.getByRole('button', { name: '发送', exact: true }).tap();
  const sent = page.getByRole('log').locator('[data-slot="v1-msg-owner"]').filter({ hasText: draft });
  await expect(sent.locator('[data-sent-quote]')).toContainText(excerpt);
  await expect(card).toHaveCount(0);
  await expect(input).toHaveValue('');
  await page.close();
});

test('fine-pointer selection floats near the range, rejects crossing messages, and dismisses on Escape', async () => {
  const page = await browser.newPage({ baseURL: stage.url, storageState, viewport: { width: 1440, height: 900 } });
  await page.goto('/#/agents/' + stage.wave2.chatId + '/chat');
  const body = page.getByRole('log').locator('[data-quotable]').filter({ hasText: '采样窗口、版本和待查事项均已登记' });
  await body.scrollIntoViewIfNeeded();
  await selectExcerpt(body, '采');
  const bar = page.getByRole('toolbar', { name: '引用所选片段' });
  await expect(bar).toBeVisible();
  await expect(bar).toHaveCSS('position', 'fixed');
  const selected = await page.evaluate(() => getSelection()!.getRangeAt(0).getBoundingClientRect().top);
  const box = (await bar.boundingBox())!;
  expect(selected - box.y - box.height).toBeGreaterThanOrEqual(0);
  expect(selected - box.y - box.height).toBeLessThan(16);
  await page.keyboard.press('Escape');
  await expect(bar).toHaveCount(0);
  await selectExcerpt(body, '采样窗口');
  await expect(bar).toBeVisible();
  await body.evaluate(el => {
    const other = el.closest('[role="log"]')!.querySelector('[data-quotable]')!;
    getSelection()!.setBaseAndExtent(el, 0, other, 0);
  });
  await expect(bar).toHaveCount(0);
  await page.close();
});
