// A reload or topic change must not discard an uploaded draft or attach it to another topic.
// A portalled companion must keep its own touch targets, keyboard order and focus return.
// A palette focused before the sheet hands over Escape must close on the first key.
// Dismissing an IME candidate must neither dismiss the companion nor erase the committed query.
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { expect, test, type Locator } from '@playwright/test';

test('refresh restores attachments, new topics isolate drafts, and the mobile header keeps quota and threads in reach', async ({ playwright }) => {
  const browser = await playwright.chromium.launch(!process.env.CI && (process.platform === 'darwin' || process.platform === 'win32') ? { channel: 'msedge' } : {});
  const child = spawn(process.execPath, ['tests/console-stage.ts'], {
    cwd: fileURLToPath(new URL('../..', import.meta.url)),
    env: { ...process.env, TYCHO_WAVE2_STAGE: '1', TYCHO_WAVE3B_STAGE: '1', TYCHO_EXECUTION_STAGE: '1' },
    stdio: ['pipe', 'pipe', 'inherit'],
  });
  try {
    let stage: { login: string; url: string; waterfallProject: string; wave2: { chatId: string } } | undefined;
    for await (const line of createInterface({ input: child.stdout })) {
      if (line.startsWith('{')) { stage = JSON.parse(line); break; }
    }
    if (!stage) throw new Error('Console stage did not start');
    const page = await browser.newPage({ baseURL: stage.url, hasTouch: true, viewport: { width: 390, height: 844 }, reducedMotion: 'reduce' });
    const errors: string[] = [];
    page.on('pageerror', e => errors.push(e.message));
    page.on('console', e => { if (e.type() === 'error') errors.push(e.text()); });
    await page.goto(stage.login);
    await page.getByRole('button', { name: '进入' }).click();
    await page.goto('/#/agents/' + stage.wave2.chatId + '/chat');
    const composer = page.locator('[data-slot="v1-chat-composer"]');
    const draft = composer.locator('textarea');
    await draft.fill('下周交接，附现场记录');
    await composer.locator('input[type=file]').setInputFiles({ name: 'handover.md', mimeType: 'text/markdown', buffer: Buffer.from('# 交接记录') });
    const attachment = composer.getByRole('button', { name: '预览 handover.md' });
    await expect(attachment).toBeVisible();
    await page.reload();
    await expect(draft).toHaveValue('下周交接，附现场记录');
    await attachment.click();
    const preview = page.getByRole('dialog', { name: 'handover.md' });
    await expect(preview).toBeVisible();
    await page.keyboard.press('Escape');
    await composer.getByRole('button', { name: '新对话', exact: true }).click();
    await page.getByRole('button', { name: '开启新对话', exact: true }).click();
    await expect(draft).toBeEditable();
    await expect(draft).toHaveValue('');
    await expect(attachment).toHaveCount(0);
    await page.getByRole('button',{name:'历史话题'}).click();
    await page.getByRole('button',{name:/查看话题/}).first().click();
    await expect(page).toHaveURL(/segment=/);
    const old = new URLSearchParams(page.url().split('?')[1]).get('segment');
    await page.getByText('此对话的未发送草稿').click();
    await expect(page.getByText('下周交接，附现场记录', { exact: true })).toBeVisible();
    await expect(page.getByRole('button', { name: '预览 handover.md' })).toBeVisible();

    const conversations: string[] = [];
    page.on('request', request => {
      if (request.url().includes('/projects/' + stage!.waterfallProject + '/conversation')) conversations.push(request.url());
    });
    await page.goto('/#/agents/' + stage.waterfallProject + '/chat');
    await expect(page.locator('[data-slot="v1-chat-composer"] textarea')).toBeEditable();
    expect(conversations.some(url => new URL(url).searchParams.get('segment') === old)).toBe(false);
    const header = page.locator('[data-slot="v1-topbar"]');
    const quota = header.getByRole('button', { name: /账号额度/ });
    await quota.click();
    await expect(page.getByRole('dialog', { name: '账号与额度' })).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(quota).toBeFocused();
    const toggle = header.getByRole('button', { name: '展开伴随栏' });
    await toggle.tap();
    const rail = page.getByRole('dialog', { name: '实时线程' });
    await expect(rail.locator('header:visible')).toHaveCount(1);
    const first = rail.locator('[data-slot="v1-companion-work-item"]:visible').first();
    await expect(first).toContainText(/claude|codex|dsh|gemini/i);
    const tabs = rail.getByRole('tab');
    const close = rail.getByRole('button', { name: '关闭', exact: true });
    const snooze = first.getByRole('button', { name: '静默' });
    for (const target of [tabs.first(), tabs.last(), close, first.locator('[data-task-open]'), snooze]) {
      await expect.poll(() => target.evaluate(el => {
        const { x, y, width, height } = el.getBoundingClientRect();
        return width >= 44 && height >= 44 && getComputedStyle(el).opacity === '1'
          && [[0.5, 0.5], [0.1, 0.1], [0.9, 0.1], [0.1, 0.9], [0.9, 0.9]]
            .every(([u, v]) => el.contains(document.elementFromPoint(x + u * width, y + v * height)));
      })).toBe(true);
    }
    await expect(tabs.first()).toBeFocused();
    await page.keyboard.press('ArrowRight');
    await expect(tabs.last()).toHaveAttribute('aria-selected', 'true');
    await page.keyboard.press('Tab');
    await expect(close).toBeFocused();
    const cdp = await page.context().newCDPSession(page);
    const cancelCandidate = async (input: Locator) => {
      await input.fill('交接');
      await input.press('End');
      await cdp.send('Input.imeSetComposition', { text: '记录', selectionStart: 2, selectionEnd: 2 });
      await expect(input).toHaveValue('交接记录');
      await page.keyboard.press('Escape');
      // Headless Chromium has no OS candidate window to send the cancellation.
      await cdp.send('Input.imeSetComposition', { text: '', selectionStart: 0, selectionEnd: 0 });
      await expect(input).toBeFocused();
      await expect(input).toHaveValue('交接');
    };
    const checkComposition = async () => {
      const search = page.locator('#chat-companion').getByRole('searchbox');
      await cancelCandidate(search);
      await page.keyboard.insertText('单');
      await expect(search).toHaveValue('交接单');
      const palette = page.getByRole('dialog').filter({ has: page.getByRole('combobox') });
      const command = palette.getByRole('combobox');
      for (const phase of ['focused', 'interactive', 'composing']) {
        await page.keyboard.press('Control+k');
        await expect(command).toBeFocused();
        if (phase !== 'focused') await expect(palette).toHaveCSS('pointer-events', 'auto');
        if (phase === 'composing') await cancelCandidate(command);
        await page.keyboard.press('Escape');
        await expect(palette).toHaveCount(0);
        await expect(search).toBeFocused();
        await expect(search).toHaveValue('交接单');
        await page.keyboard.insertText('据');
        await expect(search).toHaveValue('交接单据');
        await page.keyboard.press('Backspace');
      }
      await search.clear();
      await expect(search).toHaveValue('');
      await page.keyboard.press('Escape');
      await expect(toggle).toBeFocused();
    };
    await checkComposition();
    await toggle.tap();
    await close.tap();
    await expect(toggle).toBeFocused();
    await page.keyboard.press('Control+Alt+b');
    await expect(rail).toBeVisible();
    await snooze.tap();
    await expect(rail.getByRole('button', { expanded: false })).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(toggle).toBeFocused();
    await page.setViewportSize({ width: 1024, height: 768 });
    await toggle.tap();
    const inline = page.locator('#chat-companion');
    await inline.getByRole('button', { expanded: false }).tap();
    await inline.getByRole('button', { name: '取消静默' }).press('Enter');
    await expect(inline.getByRole('tab').first()).toBeFocused();
    await page.keyboard.press('ArrowRight');
    await checkComposition();
    await page.setViewportSize({ width: 390, height: 844 });
    await toggle.tap();
    await expect(snooze).toBeVisible();
    if (process.env.TYCHO_WAVE2A_SHOTS) await page.screenshot({ path: join(process.env.TYCHO_WAVE2A_SHOTS, '04-live-threads-390.png'), animations: 'disabled' });
    await first.locator('[data-task-open]').click();
    await expect(page.locator('[data-slot="v1-run-identity"]')).toContainText(/claude|codex|dsh|gemini/i);
    expect(errors).toEqual([]);
  } finally {
    child.stdin.end();
    if (child.exitCode === null) await once(child, 'exit');
    await browser.close();
  }
});
