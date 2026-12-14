// Ensures the saved node folder, both Wiki schedules and a long offline machine name remain readable.
import './chat-model-check-cases';
import './chat-history-sidebar-cases';
import './router-subscription-cases';
import './router-repair-cases';
import { expect, test } from '@playwright/test';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';

test('queued task cards, router placement, global Wiki schedule and offline account status', async ({ page }) => {
  const host = spawn(process.execPath, ['console/e2e/wave2e-stage.mjs'], {
    cwd: fileURLToPath(new URL('../..', import.meta.url)), stdio: ['pipe', 'pipe', 'inherit'],
    env: { ...process.env, TYCHO_ROUTER_TARGET_STAGE: '1' },
  });
  const closed = once(host, 'close');
  const shot = async (name: string) => {
    await page.evaluate(() => document.fonts.ready.then(() => undefined));
    if (process.env.TYCHO_ROUTER_TARGET_SHOTS) await page.screenshot({
      path: join(process.env.TYCHO_ROUTER_TARGET_SHOTS, name + '.png'), animations: 'disabled',
    });
  };
  try {
    let stage: { url: string; login: string; agentId: string; queueProject: string } | undefined;
    for await (const line of createInterface({ input: host.stdout })) {
      if (line.startsWith('{')) { stage = JSON.parse(line); break; }
    }
    if (!stage) throw new Error('Stage ended before startup');
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.emulateMedia({ colorScheme: 'light', reducedMotion: 'reduce' });
    await page.goto(stage.url + stage.login);
    await page.getByRole('button', { name: '进入', exact: true }).click();
    await page.goto(stage.url + '/#/agents/' + stage.queueProject + '/chat');
    const rail = page.locator('[data-slot="v1-chat-companion"]');
    const blocked = rail.getByRole('button', { name: /用全网托管 dsh/ });
    const ordinary = rail.getByRole('button', { name: /普通排队任务/ });
    const reason = '机器 XaineMBPM5.local 未检测到 dsh';
    await expect(blocked).toContainText(reason);
    await expect(blocked).not.toContainText(/等派发|升级/);
    await expect(ordinary).toContainText('排队 · 等派发');
    await expect(ordinary).not.toContainText(/未检测到|升级/);
    await shot('queued-task-chat-1440');
    if (process.env.TYCHO_ROUTER_TARGET_SHOTS) await blocked.screenshot({
      path: join(process.env.TYCHO_ROUTER_TARGET_SHOTS, 'queued-task-card.png'), animations: 'disabled',
    });
    await blocked.click();
    await expect(page.locator('[data-branch-kind="queued_blocked"]')).toContainText(reason);
    await page.goto(stage.url + '/#/agents/' + stage.agentId + '/settings?section=runtime');
    const runtime = page.locator('[data-slot="v1-agent-effective-runtime"]');
    await expect(runtime).toContainText('托管机器工作目录');
    await expect(runtime).toContainText('/srv/projects/release');
    await shot('v141-runtime-placement-light');
    const wiki = await (await page.request.get(stage.url + '/api/wiki')).json();
    await page.goto(stage.url + '/#/wiki?vault=' + wiki.vaults[0].id + '&tab=patrol');
    const schedule = page.locator('[data-slot="wiki-patrol-schedule"]');
    await expect(schedule).toContainText('上次沉淀');
    await expect(schedule).toContainText('巡检');
    await shot('v141-wiki-patrol-bar-light');
    await page.goto(stage.url + '/#/compute?tab=accounts');
    const link = page.locator('td[data-cell="status"] a').filter({ hasText: 'continuous-integration-west' }).first();
    await expect(link).toBeVisible();
    const fits = await link.evaluate(el => {
      const cell = el.closest('td')!.getBoundingClientRect();
      const range = document.createRange();
      range.selectNodeContents(el);
      return [...range.getClientRects()].every(rect => rect.left >= cell.left - 1 && rect.right <= Math.min(innerWidth, cell.right) + 1);
    });
    expect(fits).toBe(true);
    await shot('v141-accounts-offline-status-1440');
  } finally { host.stdin.end(); await closed; }
});
