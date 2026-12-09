// Image controls must preserve keyboard focus. A wide data table must fill the preview
// on desktop and scroll within the document on phones.
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { expect, test } from '@playwright/test';

test('the file lightbox returns focus after keyboard navigation and the comparison slider retains its arrows', async ({ playwright }) => {
  const browser = await playwright.chromium.launch(process.platform === 'win32' && !process.env.CI ? { channel: 'msedge' } : {});
  const child = spawn(process.execPath, ['tests/console-stage.ts'], {
    cwd: fileURLToPath(new URL('../..', import.meta.url)), stdio: ['pipe', 'pipe', 'inherit'],
  });
  try {
    let stage: { url: string; login: string; project: string } | undefined;
    for await (const line of createInterface({ input: child.stdout })) {
      if (line.startsWith('{')) { stage = JSON.parse(line); break; }
    }
    if (!stage) throw new Error('隔离服务未就绪');
    const page = await browser.newPage({ baseURL: stage.url, viewport: { width: 390, height: 844 } });
    await page.goto(stage.login);
    await page.getByRole('button', { name: '进入' }).click();
    await page.goto('/#/agents/' + stage.project + '/files?q=' + encodeURIComponent('核验'));
    const files = page.getByRole('complementary', { name: '文件与产物' });
    const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jJxkAAAAASUVORK5CYII=', 'base64');
    await files.locator('input[type=file]').setInputFiles(['核验甲.png', '核验乙.png'].map(name => ({
      name, mimeType: 'image/png', buffer: png,
    })));
    await expect(files.getByRole('button', { name: /^核验乙\.png/ })).toBeVisible();
    await files.getByRole('button', { name: /^核验乙\.png/ }).click();
    const stageImage = page.locator('[data-slot="v1-files-preview"]');
    const opener = stageImage.getByRole('button', { name: '全屏缩放' }).last();
    await opener.click();
    const lightbox = page.locator('dialog[open][data-slot="image-lightbox"]');
    await expect(lightbox).toHaveAccessibleName('核验乙.png');
    await expect(lightbox.getByText('1 / 2', { exact: true })).toBeVisible();
    await lightbox.getByRole('button', { name: '下一个' }).click();
    await expect(lightbox).toHaveAccessibleName('核验甲.png');
    await expect(lightbox.getByRole('button', { name: '下一个' })).toBeDisabled();
    await page.keyboard.press('ArrowLeft');
    await expect(lightbox).toHaveAccessibleName('核验乙.png');
    await expect(lightbox.getByRole('button', { name: '上一个' })).toBeDisabled();
    const overflow = await lightbox.locator('button').evaluateAll(buttons => buttons.some(button => {
      const box = button.getBoundingClientRect();
      return box.width > 0 && (box.left < 0 || box.right > innerWidth);
    }));
    expect(overflow).toBe(false);
    await page.keyboard.press('Escape');
    await expect(lightbox).toHaveCount(0);
    await expect(opener).toBeFocused();
    await stageImage.getByRole('button', { name: '双图对比' }).click();
    await stageImage.getByRole('button', { name: '滑杆' }).click();
    const range = stageImage.getByRole('slider', { name: '滑杆' });
    await range.press('ArrowRight');
    await expect(range).toHaveValue('51');
    await range.press('ArrowLeft');
    await expect(range).toHaveValue('50');
    await expect(range).toBeFocused();

    const readings = Array.from({ length: 12 }, (_, i) => 'request_window_' + i);
    const markdown = ['# 核验数据', '', '采样区间的测量记录。', '', '| ' + readings.join(' | ') + ' |',
      '| ' + readings.map(() => '---').join(' | ') + ' |', '| ' + readings.map(() => '1').join(' | ') + ' |'].join('\n');
    await files.locator('input[type=file]').setInputFiles({ name: '核验数据.md', mimeType: 'text/markdown', buffer: Buffer.from(markdown) });
    await files.getByRole('button', { name: /核验数据.md/ }).click();
    const tableRegion = stageImage.getByRole('region').filter({ has: page.getByRole('table') });
    await expect(tableRegion).toBeVisible();
    for (const width of [1920, 1728, 1024, 390, 360]) {
      await page.setViewportSize({ width, height: 1080 });
      const preview = (await stageImage.boundingBox())!;
      const table = (await tableRegion.boundingBox())!;
      expect(table.x - preview.x).toBeLessThanOrEqual(48);
      expect(preview.width - table.width).toBeLessThanOrEqual(110);
      expect(table.x + table.width).toBeLessThanOrEqual(width);
      if (width <= 390) {
        await expect.poll(() => tableRegion.evaluate(el => el.scrollWidth - el.clientWidth)).toBeGreaterThan(0);
      }
    }
  } finally {
    await browser.close();
    if (child.exitCode === null) {
      const exit = once(child, 'exit');
      child.stdin.end();
      await exit;
    }
  }
});
