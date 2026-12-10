// Detect eager reads, stale round evidence, or a collapsed disclosure that takes over a phone's live pane.
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { expect, test } from '@playwright/test';

type Stage = {
  url: string;
  login: string;
  wave2: { historyId: string; reportId: string; chatId: string; cardId: string };
};

test('a compact task brief separates the current revision from both frozen runs at desktop and 390px', async ({ playwright }) => {
  const browser = await playwright.chromium.launch(process.platform === 'win32' && !process.env.CI ? { channel: 'msedge' } : {});
  const child = spawn(process.execPath, ['tests/console-stage.ts'], {
    cwd: fileURLToPath(new URL('../..', import.meta.url)),
    env: { ...process.env, TYCHO_WAVE2_STAGE: '1' },
    stdio: ['pipe', 'pipe', 'inherit'],
  });
  try {
    let stage: Stage | undefined;
    for await (const line of createInterface({ input: child.stdout })) {
      if (line.startsWith('{')) { stage = JSON.parse(line) as Stage; break; }
    }
    if (!stage) throw new Error('隔离服务未就绪');
    const { historyId, reportId, chatId, cardId } = stage.wave2;
    const page = await browser.newPage({ baseURL: stage.url });
    await page.goto(stage.login);
    await page.getByRole('button', { name: '进入' }).click();

    const snapshots: string[] = [];
    page.on('request', request => {
      const path = new URL(request.url()).pathname;
      if (/^\/api\/runs\/[^/]+\/snapshot$/.test(path)) snapshots.push(path);
    });
    for (const width of [1440, 1728, 1920, 390]) {
      const before = snapshots.length;
      await page.setViewportSize({ width, height: 844 });
      await page.goto(`/#/agents/${chatId}/work?task=${cardId}`);
      const toggle = page.getByRole('button', { name: '派发 Brief 与本轮输入' });
      await expect(toggle).toHaveAttribute('aria-expanded', 'false');
      await expect(page.locator('[data-slot="task-brief"]').getByText('核对版本切换前后的延迟分布', { exact: true })).toHaveCount(0);

      await page.goto(`/#/agents/${historyId}/work?task=${reportId}`);
      const section = page.locator('[data-slot="task-brief"]');
      await expect(toggle).toHaveAttribute('aria-expanded', 'false');
      if (width >= 1728) {
        const workspace = page.locator('[data-slot="v1-work-page"]');
        await expect.poll(() => workspace.evaluate(view => {
          const pane = view.querySelector('[data-slot="v1-work-inspector"]');
          return (pane?.getBoundingClientRect().width ?? 0) / view.getBoundingClientRect().width;
        })).toBeGreaterThan(0.38);
      }
      const rect = await toggle.boundingBox();
      expect(rect!.height).toBeLessThanOrEqual(32);
      expect(rect!.y).toBeLessThan(550);
      await toggle.click();
      await expect(section.getByText('保存本次上线的核验结果', { exact: true })).toBeVisible();
      await expect(section.getByText('核对交接窗口', { exact: true })).toBeVisible();
      await expect(section.getByText('值班同事能查到记录', { exact: true })).toBeVisible();
      await expect(section.getByRole('link', { name: '交接核验说明.md' })).toBeVisible();
      await expect(section).toContainText('https://example.test/release.git');
      expect(snapshots).toHaveLength(before);

      const rounds = page.locator('[data-slot="v1-cockpit-rounds"] button[data-round-id]');
      const ids = await rounds.evaluateAll(buttons => buttons.map(button => (button as HTMLElement).dataset.roundId!));
      expect(ids).toHaveLength(2);
      await section.getByRole('button', { name: /发给执行器的本轮冻结输入/ }).click();
      await expect(section.getByText('交付复核修订 2', { exact: true })).toBeVisible();
      await rounds.first().click();
      await expect(section.getByText('交付复核修订 1', { exact: true })).toBeVisible();
      await expect(section.getByText('交付复核修订 2', { exact: true })).toHaveCount(0);
      await expect(section).toContainText('交接前的记录 1');
      await expect(section.getByRole('link', { name: '下载完整原始快照（JSON）' })).toHaveAttribute('href', `/api/runs/${ids[0]}/snapshot`);
      for (const id of ids) expect(snapshots).toContain(`/api/runs/${id}/snapshot`);

      const clipped = await section.locator('button,p,pre,a,dt,dd').evaluateAll(nodes => nodes.filter(node => {
        const box = node.getBoundingClientRect();
        return box.width > 0 && (box.left < -0.5 || box.right > innerWidth + 0.5 || node.scrollWidth > node.clientWidth + 1);
      }).map(node => node.tagName));
      expect(clipped).toEqual([]);
      if (width === 1440 && process.env.TYCHO_BRIEF_SCREENSHOT) {
        await page.screenshot({ path: process.env.TYCHO_BRIEF_SCREENSHOT, animations: 'disabled' });
      }
    }
  } finally {
    child.stdin.end();
    if (child.exitCode === null) await once(child, 'exit');
    await browser.close();
  }
});
