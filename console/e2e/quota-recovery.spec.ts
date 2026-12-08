// Guards the visible quota and machine recovery claims under a real cooldown and a failed state read.
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { expect, test } from '@playwright/test';

test('a cooldown keeps its unknown reading and a failed host state cannot confirm recovery', async ({ playwright }) => {
  const browser = await playwright.chromium.launch(process.platform === 'win32' && !process.env.CI ? { channel: 'msedge' } : {});
  const child = spawn(process.execPath, ['tests/console-stage.ts'], {
    cwd: fileURLToPath(new URL('../..', import.meta.url)), stdio: ['pipe', 'pipe', 'inherit'],
    env: { ...process.env, TYCHO_QUOTA_COOLDOWN_STAGE: '1' },
  });
  try {
    const [line] = await once(createInterface({ input: child.stdout }), 'line');
    const stage = JSON.parse(line);
    const page = await browser.newPage({ baseURL: stage.url, viewport: { width: 1440, height: 900 } });
    await page.goto(stage.login);
    await page.getByRole('button', { name: '进入', exact: true }).click();
    const trigger = page.getByRole('button', { name: /账号额度：.*限流冷却/ });
    await trigger.click();
    const dialog = page.getByRole('dialog', { name: '账号与额度' });
    await expect(dialog.getByText('限流冷却', { exact: true })).toBeVisible();
    await expect(trigger).not.toContainText('0%');
    if (process.env.TYCHO_WAVE2B_SHOTS) {
      await page.screenshot({ animations: 'disabled', path: join(process.env.TYCHO_WAVE2B_SHOTS, '01-cooling-quota-1440.png') });
    }
    await page.keyboard.press('Escape');
    await page.route('**/api/state', route => route.fulfill({ status: 503, json: { error: '主机状态暂不可读' } }));
    await page.setViewportSize({ width: 1920, height: 1080 });
    await page.goto('/#/compute?tab=machines');
    await page.reload();
    const recovery = page.locator('[data-slot="v1-recovery-state"]');
    await expect(recovery.getByText('核对失败')).toBeVisible();
    await expect(recovery.getByText('已确认')).toHaveCount(0);
    if (process.env.TYCHO_WAVE2B_SHOTS) {
      await page.screenshot({ animations: 'disabled', path: join(process.env.TYCHO_WAVE2B_SHOTS, '02-state-503-1920.png') });
    }
  } finally {
    await browser.close();
    if (child.exitCode === null) { const exit = once(child, 'exit'); child.stdin.end(); await exit; }
  }
});
