// Guard focus restoration, in-place attachment preview, and quota inside the native mobile drawer on a real Host.
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { expect, test } from '@playwright/test';

const root = fileURLToPath(new URL('../..', import.meta.url));

test('the owner can inspect a draft or sent file and check quota without losing the conversation', async ({ playwright }) => {
  const child = spawn(process.execPath, ['tests/console-stage.ts'], {
    cwd: root, env: { ...process.env, TYCHO_WAVE2_STAGE: '1', TYCHO_WAVE3A_STAGE: '1' }, stdio: ['pipe', 'pipe', 'inherit'],
  });
  const browser = await playwright.chromium.launch(process.platform === 'win32' && !process.env.CI ? { channel: 'msedge' } : {});
  try {
    let stage: { url: string; login: string; wave2: { chatId: string } } | undefined;
    for await (const line of createInterface({ input: child.stdout })) {
      if (line.startsWith('{')) { stage = JSON.parse(line); break; }
    }
    if (!stage) throw new Error('隔离服务未就绪');
    const page = await browser.newPage({ baseURL: stage.url, viewport: { width: 1440, height: 900 }, colorScheme: 'light', reducedMotion: 'reduce' });
    await page.goto(stage.login);
    await page.getByRole('button', { name: '进入' }).click();
    await expect(page.getByRole('heading', { name: '派发态势', exact: true })).toBeVisible();
    await page.goto('/#/agents/' + stage.wave2.chatId + '/chat');
    const composer = page.locator('[data-slot="v1-chat-composer"]');
    const editor = composer.locator('textarea');
    const attach = composer.locator('input[type=file]');
    const documentName = '发布窗口核对清单.md';
    await expect(attach).toBeEnabled();
    await attach.setInputFiles({ name: documentName, mimeType: 'text/markdown', buffer: Buffer.from(
      '# 发布窗口核对清单\n\n本次核对覆盖发布前检查、观察窗口和交接。\n\n| 项目 | 验收条件 |\n| --- | --- |\n| 请求延迟 | 对照上次发布的同段采样 |\n| 回退版本 | 核对交接记录中的版本号 |\n| 值班交接 | 当班人员确认收到清单 |\n\n## 观察窗口\n\n记录切换时间，并跟踪三个连续采样窗口。') });
    const draft = composer.getByRole('button', { name: '预览 ' + documentName });
    await expect(draft).toBeVisible();
    await editor.fill('请按附件逐项复核本次发布。');
    await draft.click();
    const preview = page.getByRole('dialog', { name: documentName });
    await expect(preview.getByRole('heading', { name: '发布窗口核对清单', exact: true })).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(editor).toHaveValue('请按附件逐项复核本次发布。');
    await attach.setInputFiles({ name: 'controls.html', mimeType: 'text/html',
      buffer: Buffer.from('<input type="range" aria-label="Compare"><button>Details</button>') });
    const artifact = composer.getByRole('button', { name: '预览 controls.html' });
    await artifact.click();
    const artifactPreview = page.getByRole('dialog', {name: 'controls.html'});
    const frame = artifactPreview.frameLocator('iframe');
    const slider = frame.getByRole('slider');
    await slider.focus();
    await page.keyboard.press('ArrowLeft');
    await expect(slider).toHaveValue('49');
    await frame.getByRole('button', {name: 'Details'}).focus();
    await page.keyboard.press('ArrowLeft');
    await expect(preview).toBeVisible();
    await preview.getByRole('button', {name: '下一个'}).click();
    await slider.focus();
    await page.keyboard.press('Escape');
    await expect(artifactPreview).toBeHidden();
    await expect(artifact).toBeFocused();
    await editor.press('Enter');
    const sent = page.locator('[data-slot="v1-msg-owner"]').getByRole('button', { name: '预览 ' + documentName });
    await expect(sent).toBeVisible();
    await editor.fill('稍后补充接班人的确认结果。');
    const quota = page.locator('[data-slot="v1-sidebar"]').getByRole('button', { name: /账号额度/ });
    await quota.click();
    const readings = page.getByRole('dialog', { name: '账号与额度' });
    await expect(readings.getByRole('button', { name: '刷新全部额度' })).toBeEnabled();
    await expect(readings.getByText('剩 72%')).toBeVisible();
    await page.evaluate(() => document.fonts.ready);
    const output = process.env.TYCHO_WAVE3A_SHOTS;
    const quotaShot = output ? await page.screenshot({ animations: 'disabled' }) : null;
    await page.keyboard.press('Escape');
    await expect(quota).toBeFocused();
    await sent.click();
    await expect(preview.getByRole('link', { name: '在文件台打开' })).toBeVisible();
    await expect(preview.getByRole('cell', { name: '请求延迟' })).toBeVisible();
    if (output && quotaShot) {
      const fileShot = await page.screenshot({ animations: 'disabled' });
      const pair = await browser.newPage({ viewport: { width: 1440, height: 1800 } });
      await pair.setContent([quotaShot, fileShot].map(buffer =>
        '<img width="1440" height="900" alt="" src="data:image/png;base64,' + buffer.toString('base64') + '" />'
      ).join(''));
      await pair.addStyleTag({ content: 'body{margin:0}img{display:block}' });
      await pair.locator('img').evaluateAll(images => Promise.all(images.map(image => (image as HTMLImageElement).decode())));
      await pair.screenshot({ path: join(output, 'w3a-quota-and-chat-preview-1440.png') });
      await pair.close();
    }
    await page.keyboard.press('Escape');
    await page.setViewportSize({ width: 390, height: 844 });
    await page.getByRole('button', { name: '打开导航' }).click();
    const mobileQuota = page.locator('dialog[open]').getByRole('button', { name: /账号额度/ });
    await mobileQuota.click();
    await expect(readings.getByRole('link').first()).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(mobileQuota).toBeFocused();
    await page.keyboard.press('Escape');
    await page.setViewportSize({ width: 1728, height: 1000 });
    await page.getByRole('tab', { name: '最近文件' }).click();
    const rail = page.locator('[data-slot="v1-chat-companion"]');
    await rail.getByRole('searchbox').fill('接班手册');
    const found = rail.getByRole('link', { name: '接班手册.md' });
    await expect(found).toBeVisible();
    await expect(rail.getByRole('link', { name: /找到 1 个文件/ })).toBeVisible();
    await found.click();
    const catalog = page.getByRole('complementary', { name: '文件与产物' });
    const docName = '交班记录.md';
    const longSection = Array.from({ length: 35 }, (_, i) => '记录 ' + (i + 1)).join('\n\n');
    await catalog.locator('input[type=file]').setInputFiles({
      name: docName, mimeType: 'text/markdown',
      buffer: Buffer.from(['# 交班记录', '## 当日核对', longSection, '## 当日核对', longSection].join('\n\n')),
    });
    await catalog.getByRole('searchbox').fill(docName);
    await expect(catalog.getByText('找到 1 个文件')).toBeVisible();
    await catalog.getByRole('button', { name: /交班记录.md/ }).click();
    await page.setViewportSize({ width: 390, height: 844 });
    const properties = page.getByRole('button', { name: '属性与大纲' });
    await properties.click();
    const drawer = page.getByRole('dialog', { name: '属性与大纲' });
    await expect(drawer).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(properties).toBeFocused();
    await properties.click();
    await drawer.getByRole('button', { name: '当日核对', exact: true }).nth(1).click();
    await expect(drawer).toBeHidden();
    const headings = page.getByRole('heading', { name: '当日核对', exact: true });
    await expect(headings.nth(1)).toBeInViewport();
    await expect(headings.first()).not.toBeInViewport();

  } finally {
    await browser.close();
    if (child.exitCode === null) {
      const exit = once(child, 'exit');
      child.stdin.end();
      await exit;
    }
  }
});
