// Native PDF plug-ins consume keys inside their process. Exercise real rendered page text, selection, paging and focus return.
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { expect, test } from '@playwright/test';

test('PDF text stays selectable and its focused page handles attachment navigation and Escape', async ({ playwright }) => {
  const root = fileURLToPath(new URL('../..', import.meta.url));
  const child = spawn(process.execPath, ['tests/console-stage.ts'], { cwd: root,
    env: { ...process.env, TYCHO_WAVE2_STAGE: '1' }, stdio: ['pipe', 'pipe', 'inherit'] });
  const browser = await playwright.chromium.launch(process.platform === 'win32' && !process.env.CI ? { channel: 'msedge' } : {});
  try {
    let stage: { url: string; login: string; wave2: { chatId: string } } | undefined;
    for await (const line of createInterface({ input: child.stdout })) {
      if (line.startsWith('{')) { stage = JSON.parse(line); break; }
    }
    if (!stage) throw new Error('隔离服务未就绪');
    const print = await browser.newPage();
    await print.setContent('<p style="break-after:page">First proof page</p><p>Second proof page</p>');
    const pdf = await print.pdf({format: 'A5'});
    await print.close();
    const page = await browser.newPage({ baseURL: stage.url, viewport: { width: 1280, height: 900 } });
    await page.goto(stage.login);
    await page.getByRole('button', { name: '进入' }).click();
    await expect(page.getByRole('heading', { name: '派发态势', exact: true })).toBeVisible();
    await page.goto('/#/agents/' + stage.wave2.chatId + '/chat');
    const composer = page.locator('[data-slot="v1-chat-composer"]');
    const input = composer.locator('input[type=file]');
    await expect(input).toBeEnabled();
    await input.setInputFiles([{ name: 'proof.pdf', mimeType: 'application/pdf', buffer: pdf },
      { name: 'note.txt', mimeType: 'text/plain', buffer: Buffer.from('Next attachment') }]);
    const opener = composer.getByRole('button', { name: '预览 proof.pdf' });
    await expect(composer.getByRole('button', { name: '预览 note.txt' })).toBeVisible();
    const violations = await page.evaluateHandle(() => {
      const seen: string[] = [];
      document.addEventListener('securitypolicyviolation', event => seen.push(event.violatedDirective + ': ' + event.blockedURI));
      return seen;
    });
    await opener.click();
    const panel = page.getByRole('dialog', { name: 'proof.pdf' });
    const reader = panel.getByRole('region', { name: 'proof.pdf' });
    const second = reader.getByText('Second proof page', { exact: true });
    await expect(reader.getByText('First proof page', { exact: true })).toBeVisible();
    await expect.poll(() => reader.locator('canvas').first().evaluate(canvas => {
      if (!(canvas instanceof HTMLCanvasElement)) return false;
      const context = canvas.getContext('2d');
      if (!context) return false;
      const pixels = context.getImageData(0, 0, canvas.width, canvas.height).data;
      return pixels.some((value, index) => index % 4 === 0 && value < 128 && pixels[index + 3] === 255);
    })).toBe(true);
    await reader.focus();
    await page.keyboard.press('PageDown');
    await expect.poll(() => reader.evaluate(node => node.scrollTop)).toBeGreaterThan(0);
    await second.scrollIntoViewIfNeeded();
    await expect(second).toBeInViewport();
    await second.dblclick();
    await expect.poll(() => page.evaluate(() => getSelection()?.toString().trim())).toMatch(/Second|proof|page/);
    await page.keyboard.press('ArrowRight');
    const next = page.getByRole('dialog', { name: 'note.txt' });
    await expect(next).toContainText('Next attachment');
    await page.keyboard.press('ArrowLeft');
    const first = reader.getByText('First proof page', { exact: true });
    await first.click();
    await expect(panel.getByRole('link', { name: '新标签页打开' })).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(panel).toBeHidden();
    await expect(opener).toBeFocused();
    expect(await violations.jsonValue()).toEqual([]);
    await input.setInputFiles({ name: 'damaged.pdf', mimeType: 'application/pdf', buffer: Buffer.from('%PDF-corrupt') });
    const damaged = composer.getByRole('button', { name: '预览 damaged.pdf' });
    await damaged.click();
    const failure = page.getByRole('dialog', { name: 'damaged.pdf' });
    await expect(failure.getByRole('alert')).toBeVisible();
    await expect(failure.getByRole('link', { name: '新标签页打开' })).toHaveAttribute('href', /^blob:/);
    await page.keyboard.press('Escape');
    await expect(damaged).toBeFocused();
  } finally {
    await browser.close();
    if (child.exitCode === null) { const exit = once(child, 'exit'); child.stdin.end(); await exit; }
  }
});
