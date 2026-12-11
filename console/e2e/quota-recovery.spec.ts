// Guards the visible quota and machine recovery claims under a real cooldown and a failed state read.
import "./quota-popover-cases";
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { expect, test } from '@playwright/test';

test('a cooldown keeps its unknown reading and a failed host state cannot confirm recovery', async ({ playwright }) => {
  const browser = await playwright.chromium.launch(!process.env.CI && ['win32', 'darwin'].includes(process.platform) ? { channel: 'msedge' } : {});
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
    await expect(dialog.getByText('冷却中', { exact: true })).toBeVisible();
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

for (const width of [1920, 390]) {
  test(`machine output stays quiet until intervention or an attempted removal at ${width}px`, async ({ playwright }) => {
    const browser = await playwright.chromium.launch(
      !process.env.CI && ['win32', 'darwin'].includes(process.platform) ? { channel: 'msedge' } : {},
    );
    const child = spawn(process.execPath, ['tests/console-stage.ts'], {
      cwd: fileURLToPath(new URL('../..', import.meta.url)), stdio: ['pipe', 'pipe', 'inherit'],
    });
    try {
      const [line] = await once(createInterface({ input: child.stdout }), 'line');
      const stage = JSON.parse(line);
      const page = await browser.newPage({ baseURL: stage.url, viewport: { width, height: width === 390 ? 844 : 1080 } });
      const issue = '输出存储无法核实（output 预留回收 · JSON 格式损坏 · output/aaaaaaaaaa…/lease.json）';
      const task = { task_id: stage.running, title: '核对训练结果', state: 'running' };
      await page.route('**/api/machines', async route => {
        const response = await route.fetch();
        const data = await response.json();
        const base = data.machines[0];
        const machines = ['studio-linux', 'studio-mac', 'render-node', 'office-linux'].map((id, i) => ({
          ...base, id, uid: id, pool_id: null, managed_routes: {}, active_runs: i === 1 ? 1 : 0, unfinished_tasks: i === 1 ? [task] : [],
          node: { ...base.node, connected: i !== 3, reported_runs: i === 1 ? 1 : 0, reported_unknown: 0, bounded_output: 1,
            output: { capacity: { limit_bytes: 1024, reserved_bytes: 128, used_bytes: 64, external_bytes: 0, free_bytes: 832, available_runs: i === 2 ? 0 : 6, ...(i === 2 ? { issue } : {}) }, unknown_sources: i === 2 ? 2 : 0 },
            executors: { executors: [
              { executor: 'codex', installed: true, version: 'codex-cli 0.172.0', logged_in: i !== 1 },
              { executor: 'claude', installed: true, version: '2.1.332 (Claude Code)', logged_in: true },
              { executor: 'gemini', installed: true, version: '1.5.27', logged_in: true },
              { executor: 'dsh', installed: true, version: 'dsh 0.2.2-rc.5', logged_in: true },
            ] },
          },
        }));
        const poolMember = { ...machines[0], id: 'gpu-node-01', uid: 'gpu-node-01', pool_id: 'gpu-elastic' };
        const pools = data.pools.map((pool: { id: string }) => pool.id === 'gpu-elastic'
          ? { ...pool, online_nodes: 1, total_nodes: 1, description: '模式 1 直连，共享执行器登录目录，每个容器使用独立的工作副本。' } : pool);
        await route.fulfill({ json: { ...data, pools, machines: [...machines, poolMember] } });
      });
      await page.goto(stage.login);
      await page.locator('#enter button').click();
      await page.waitForURL('**/#/dispatch');
      await page.goto('/#/compute?tab=machines');
      const idle = page.locator('[data-machine-id="studio-linux"]');
      const busy = page.locator('[data-machine-id="studio-mac"]');
      const unknown = page.locator('[data-machine-id="render-node"]');
      await expect(unknown).toBeVisible();
      const warning = unknown.getByRole('status').filter({ hasText: 'JSON 格式损坏' });
      await expect(warning).toContainText('lease.json');
      expect(await warning.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
      const capture = async (name: string) => {
        if (!process.env.TYCHO_MACHINE_SHOTS) return;
        await page.evaluate(() => document.fonts.ready);
        await page.screenshot({ path: join(process.env.TYCHO_MACHINE_SHOTS, `${name}-${width}.png`), animations: 'disabled' });
      };
      await capture('machines');
      await expect(page.getByText('恢复待核实状态')).toHaveCount(0);
      for (const row of [idle, busy]) {
        await expect(row.getByText(/待传输出|未知来源/)).not.toBeVisible();
        await expect(row.getByText(/输出有界/)).not.toBeVisible();
      }
      await expect(unknown.getByText('待传输出有 2 个未知来源')).toBeVisible();
      await unknown.getByRole('button', { name: /待传输出有 2 个未知来源/ }).click();
      await expect(unknown.getByText(/核对.*节点/)).toBeVisible();
      await expect(unknown.getByRole('link', { name: '查看任务' })).toHaveCount(0);
      await unknown.getByRole('button', { name: '机器管理', exact: true }).click();
      for (const version of ['Codex 0.172.0', 'Claude 2.1.332', 'Gemini 1.5.27', 'DSH 0.2.2-rc.5']) {
        await expect(idle.getByText(version, { exact: true })).toBeVisible();
      }
      await expect(idle.getByRole('button', { name: /重新登录/ })).toHaveCount(0);
      await expect(busy.getByRole('button', { name: /登录订阅/ })).toBeVisible();
      await expect(page.locator('[data-machine-id="office-linux"]')).toContainText(/离线|已断开/);
      await idle.getByText('机器管理').click();
      await expect(idle.getByRole('button', { name: /重新登录.*Codex/ })).toBeVisible();
      await idle.getByRole('button', { name: /移除机器/ }).click();
      await expect(page.getByRole('dialog').getByText('存在未确认待传输出')).toBeVisible();
      await page.keyboard.press('Escape');
      await expect(idle.getByRole('button', { name: /移除机器/ })).toBeFocused();
      await idle.getByText('机器管理').click();
      await busy.getByText('机器管理').click();
      await busy.getByRole('button', { name: /移除机器/ }).focus();
      await page.keyboard.press('Enter');
      const reason = page.getByRole('dialog', { name: /移除机器/ });
      await expect(reason.getByRole('link', { name: task.title })).toHaveAttribute('href', '#/dispatch?task=' + task.task_id);
      await expect(reason.getByRole('button', { name: '确认移除' })).toHaveCount(0);
      await capture('remove');
      await page.keyboard.press('Escape');
      await expect(busy.getByRole('button', { name: /移除机器/ })).toBeFocused();
      await idle.getByText('机器管理').click();
      await expect(idle).not.toContainText(/输出有界|余\s*\d+\s*轮/, { useInnerText: true });

      // Switch to dedicated Compute Pools tab to verify pool compute panel and collapsible note.
      await page.getByRole('tab', { name: '算力池' }).click();
      await expect(page.locator('[data-pool-compute="gpu-elastic"]')).toBeVisible();
      const pools = page.locator('[data-pool-id="gpu-elastic"]');
      await expect(pools.getByText('gpu-node-01', { exact: true })).toBeVisible();
      await expect(pools.getByText(/共享执行器登录目录/)).not.toBeVisible();
      if (width === 390) {
        await pools.scrollIntoViewIfNeeded();
        await capture('pools');
      }
      await pools.locator('summary').filter({ hasText: '备注' }).click();
      await expect(pools.getByText(/共享执行器登录目录/)).toBeVisible();
      await pools.locator('summary').filter({ hasText: '备注' }).click();
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
    } finally {
      await browser.close();
      if (child.exitCode === null) { const exit = once(child, 'exit'); child.stdin.end(); await exit; }
    }
  });
}
