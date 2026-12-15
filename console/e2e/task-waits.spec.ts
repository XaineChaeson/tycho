// Prevent a scheduled wake from looking like a third running or queued task.
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { expect, test } from '@playwright/test';

test('companion separates a real wake from two running rows and opens its thread', async ({ browser }) => {
  const child = spawn(process.execPath, ['tests/console-stage.ts'], {
    cwd: fileURLToPath(new URL('../..', import.meta.url)),
    env: { ...process.env, TYCHO_WAVE2_STAGE: '1', TYCHO_WAIT_STAGE: '1' }, stdio: ['pipe', 'pipe', 'inherit'],
  });
  try {
    let stage: { url: string; login: string; wave2: { chatId: string; cardId: string } } | undefined;
    for await (const line of createInterface({ input: child.stdout })) {
      if (line.startsWith('{')) { stage = JSON.parse(line); break; }
    }
    if (!stage) throw new Error('隔离服务未就绪');
    const { chatId, cardId } = stage.wave2;
    const page = await browser.newPage({ baseURL: stage.url, timezoneId: 'Asia/Shanghai',
      viewport: { width: 1440, height: 900 }, colorScheme: 'light', reducedMotion: 'reduce' });
    await page.route('**/api/tasks?top=1', async route => {
      const response = await route.fetch();
      const listing = await response.json();
      const card = listing.tasks.find((task: { id: string }) => task.id === cardId);
      for (const [index, title] of ['核对分组名单和访问范围', '检查离线导出的报表'].entries()) {
        listing.tasks.push({ ...card, id: 'sample-' + index, title, state: 'running', summary: { leaf: true, dot: 'running' },
          wake_at: null, reason: null, created_at: '2025-01-01T00:00:00Z', updated_at: '2025-01-01T00:00:00Z' });
      }
      await route.fulfill({ response, json: listing });
    });
    await page.goto(stage.login);
    await page.getByRole('button', { name: '进入' }).click();
    await expect(page.getByRole('heading', { name: '派发态势', exact: true })).toBeVisible();
    await page.goto('/#/agents/' + chatId + '/chat');
    const rail = page.locator('[data-slot="v1-chat-companion"]');
    const timer = rail.locator('[data-task-open="' + cardId + '"]');
    await expect(rail.locator('[data-task-open]')).toHaveCount(3);
    await expect(rail.getByText(/执行中 ·/)).toHaveCount(2);
    await page.evaluate(() => document.fonts.ready);
    if (process.env.TYCHO_WAIT_SHOTS) await page.screenshot({ path: join(process.env.TYCHO_WAIT_SHOTS, 'three.png') });
    await expect(timer).toContainText('2032-01-02 00:30');
    await expect(timer).toContainText('等低峰窗口复查请求延迟');
    await expect(timer).not.toContainText('排队');
    await timer.press('Enter');
    const branch = page.locator('[data-slot="v1-cockpit-branch"]');
    await expect(branch).toContainText('2032-01-02 00:30');
    await expect(branch).toContainText('等低峰窗口复查请求延迟');
    if (process.env.TYCHO_WAIT_SHOTS) await page.screenshot({ path: join(process.env.TYCHO_WAIT_SHOTS, 'detail.png') });
    await page.getByRole('textbox', { name: /补充指令/ }).fill('样本已到，现在复查');
    const continued = page.waitForResponse(r => r.request().method() === 'POST' && r.url().endsWith('/' + cardId + '/continue'));
    await page.getByRole('button', { name: '附说明并续跑' }).click();
    expect((await continued).ok()).toBe(true);
    await expect(page.locator('[data-slot="v1-cockpit-lifecycle"]')).not.toContainText('等低峰窗口');
    await expect(page.locator('[data-slot="v1-run-identity"]')).toContainText(/等待派发|执行中/);
    await page.close();
  } finally {
    child.stdin.end();
    if (child.exitCode === null) await once(child, 'exit');
  }
});
