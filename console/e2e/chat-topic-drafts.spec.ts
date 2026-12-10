// A reload or topic change must not discard an uploaded draft or attach it to another topic.
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { expect, test } from '@playwright/test';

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
    const page = await browser.newPage({ baseURL: stage.url, viewport: { width: 390, height: 844 }, reducedMotion: 'reduce' });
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
    const segment = page.getByRole('combobox', { name: '切换历史对话' });
    const old = await segment.locator('option').evaluateAll(options => options.find(o => !(o as HTMLOptionElement).selected && (o as HTMLOptionElement).value !== 'legacy')?.getAttribute('value'));
    expect(old).toBeTruthy();
    await segment.selectOption(old!);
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
    await toggle.click();
    const rail = page.getByRole('dialog', { name: '实时线程' });
    await expect(rail.locator('header:visible')).toHaveCount(1);
    await expect(rail.getByRole('button', { name: '展开或收起伴随栏' })).toHaveCount(1);
    const first = rail.locator('[data-slot="v1-companion-work-item"]:visible').first();
    await expect(first).toContainText(/claude|codex|dsh|gemini/i);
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
