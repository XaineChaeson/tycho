// Catch a renderer or a second dictionary slipping into any initial asset, regardless of chunk names.
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { expect, test, type Response } from '@playwright/test';
import { BUILTIN_EN_MESSAGES, BUILTIN_ZH_CN_MESSAGES } from '../../shared/locales/index.ts';

test('dispatch downloads its selected dictionary, then renders math and diagrams on demand', async ({ playwright }) => {
  const browser = await playwright.chromium.launch(process.platform === 'win32' && !process.env.CI ? { channel: 'msedge' } : {});
  const child = spawn(process.execPath, ['tests/console-stage.ts'], {
    cwd: fileURLToPath(new URL('../..', import.meta.url)), stdio: ['pipe', 'pipe', 'inherit'],
  });
  const key = 'tsk.release.hostBusy';
  try {
    let stage: { url: string; login: string; project: string } | undefined;
    for await (const line of createInterface({ input: child.stdout })) {
      if (line.startsWith('{')) { stage = JSON.parse(line); break; }
    }
    if (!stage) throw new Error('隔离服务未就绪');
    const page = await browser.newPage({ baseURL: stage.url, serviceWorkers: 'block' });
    const assets: Response[] = [];
    page.on('response', response => {
      if (/\/assets\/.*\.(js|css)$/.test(response.url())) assets.push(response);
    });
    async function initialBytes() {
      return (await Promise.all(assets.map(response => response.text()))).join('\n');
    }

    await page.goto(stage.login);
    await page.getByRole('button', { name: '进入' }).click();
    await expect(page.getByRole('link', { name: '派发' })).toBeVisible();
    const chinese = await initialBytes();
    expect(chinese.includes(BUILTIN_ZH_CN_MESSAGES[key])).toBe(true);
    expect(chinese.includes(BUILTIN_EN_MESSAGES[key]!)).toBe(false);
    expect(chinese.includes('KaTeX parse error')).toBe(false);
    expect(chinese.includes('KaTeX_AMS-Regular')).toBe(false);

    const saved = page.waitForResponse(res => res.url().endsWith('/api/settings/ui.locale') && res.request().method() === 'PUT');
    await page.getByRole('button', { name: '切换语言' }).click();
    expect((await saved).ok()).toBe(true);
    await expect(page.getByRole('link', { name: 'Dispatch' })).toBeVisible();
    assets.length = 0;
    await page.reload();
    await expect(page.getByRole('link', { name: 'Dispatch' })).toBeVisible();
    const english = await initialBytes();
    expect(english.includes(BUILTIN_EN_MESSAGES[key]!)).toBe(true);
    expect(english.includes(BUILTIN_ZH_CN_MESSAGES[key])).toBe(false);

    await page.goto('/#/agents/' + stage.project + '/files?q=proof');
    const input = page.locator('input[type=file]');
    await input.setInputFiles({ name: 'proof.md', mimeType: 'text/markdown',
      buffer: Buffer.from('$E=mc^2$\n\n```mermaid\ngraph TD\nA-->B\n```') });
    await page.getByRole('button', { name: /proof\.md/ }).first().click();
    await expect(page.locator('.katex math')).toHaveCount(1);
    await expect(page.locator('[data-slot="mermaid-block"] svg[id^="tycho-mermaid"]')).toBeVisible();
  } finally {
    await browser.close();
    if (child.exitCode === null) { const exit = once(child, 'exit'); child.stdin.end(); await exit; }
  }
});
