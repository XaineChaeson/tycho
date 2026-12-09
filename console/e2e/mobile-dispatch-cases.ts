// A compact graph can lose its second upstream, and a shrinking toolbar can send pause clicks to a view tab.
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { expect, test, type Locator, type Page } from '@playwright/test';

const preferEdge = !process.env.CI && (process.platform === 'darwin' || process.platform === 'win32');
test.use({ channel: preferEdge ? 'msedge' : undefined });
const viewports = [{ width: 360, height: 800 }, { width: 390, height: 844 }];
const testStage = test.extend<{ parent: 'release' | 'desktop'; dispatchURL: string }>({
  parent: ['release', { option: true }],
  dispatchURL: async ({ page, parent }, use) => {
    const child = spawn(process.execPath, ['tests/console-stage.ts'], {
      cwd: fileURLToPath(new URL('../..', import.meta.url)), stdio: ['pipe', 'pipe', 'inherit'],
      env: { ...process.env, TYCHO_WAVE3B_STAGE: '1', TYCHO_REVIEW_PARENT: parent },
    });
    try {
      for await (const line of createInterface({ input: child.stdout })) {
        if (!line.startsWith('{')) continue;
        const stage = JSON.parse(line);
        await page.goto(new URL(stage.login, stage.url).href);
        await page.getByRole('button', { name: '进入', exact: true }).click();
        await use(stage.url + '/#/dispatch?agent=' + stage.waterfallProject);
        return;
      }
      throw new Error('The isolated service exited before startup');
    } finally {
      if (child.exitCode === null) {
        const stopped = once(child, 'exit');
        child.stdin.end();
        await stopped;
      }
    }
  },
});

for (const [parent, title] of [['release', '核对本周发布候选'], ['desktop', '检查桌面安装与升级']] as const) {
  testStage.describe('compact review dispatched by ' + title, () => {
    testStage.use({ parent });
    testStage('names both upstream tasks on phones', async ({ page, dispatchURL }) => {
      await page.goto(dispatchURL + '&view=graph&window=48h');
      for (const viewport of viewports) {
        await page.setViewportSize(viewport);
        const graph = page.locator('[data-slot="dispatch-graph"]');
        await expect(graph).toHaveAttribute('data-layout', 'tree');
        const review = graph.getByRole('button', { name: /独立复核构建回执/ });
        await expect(review.getByText('由「' + title + '」派发', { exact: true })).toBeVisible();
        await expect(review.getByText('复核「构建候选包并登记校验值」', { exact: true })).toBeVisible();
        if (viewport.width === 360 && parent === 'release' && process.env.TYCHO_EXECUTION_SHOTS) {
          await review.scrollIntoViewIfNeeded();
          await page.evaluate(() => document.fonts.ready.then(() => undefined));
          await page.screenshot({ path: join(process.env.TYCHO_EXECUTION_SHOTS, 'mobile-dispatch.png'), animations: 'disabled' });
        }
      }
    });
  });
}

async function bounds(target: Locator) {
  await expect(target).toBeVisible();
  const rect = await target.boundingBox();
  if (!rect) throw new Error('Visible target has no bounds');
  return rect;
}

async function expectPaused(page: Page, paused: boolean) {
  await expect.poll(async () => {
    const response = await page.request.get(new URL('/api/state', page.url()).href);
    return (await response.json()).dispatch.paused;
  }).toBe(paused);
}

testStage('pause activates at both ends and the center on both phone widths', async ({ page, dispatchURL }) => {
  await page.goto(dispatchURL + '&view=list');
  const tabs = page.getByRole('tablist', { name: '派发视图切换' });
  for (const viewport of viewports) {
    await page.setViewportSize(viewport);
    const pause = page.getByRole('button', { name: '暂停全站派发', exact: true });
    const resume = page.getByRole('button', { name: '恢复全站派发', exact: true });
    for (const x of ['center', 'left', 'right']) {
      await expect(pause).toBeEnabled();
      const button = await bounds(pause);
      const offset = x === 'center' ? button.width / 2 : x === 'left' ? 2 : button.width - 2;
      await page.mouse.click(button.x + offset, button.y + button.height / 2);
      await expectPaused(page, true);
      await expect(tabs.getByRole('tab', { name: '列表' })).toHaveAttribute('aria-selected', 'true');
      await resume.click();
      await expectPaused(page, false);
    }
    const button = await bounds(pause);
    expect(Math.min(button.width, button.height)).toBeGreaterThanOrEqual(36);
    for (const tab of await tabs.getByRole('tab').all()) {
      const rect = await bounds(tab);
      expect(Math.min(rect.width, rect.height)).toBeGreaterThanOrEqual(36);
      expect(button.x + button.width <= rect.x || rect.x + rect.width <= button.x ||
        button.y + button.height <= rect.y || rect.y + rect.height <= button.y).toBe(true);
    }
  }
});
