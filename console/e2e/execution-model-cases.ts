// A shared executor must not hide which model worked, even in the mobile inspector.
import { expect, test } from '@playwright/test';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';

test('390px keeps reported models available from compact graph cards, thread rows and the first detail screen', async ({ browser }) => {
  const server = spawn(process.execPath, ['tests/console-stage.ts'], {
    cwd: fileURLToPath(new URL('../..', import.meta.url)), stdio: ['pipe', 'pipe', 'inherit'],
    env: { ...process.env, TYCHO_EXECUTION_MODEL_STAGE: '1' },
  });
  const page = await browser.newPage({ viewport: { width: 390, height: 844 }, reducedMotion: 'reduce' });
  const exited = once(server, 'exit');
  try {
    let stage: { url: string; login: string; modelProject: string } | undefined;
    for await (const line of createInterface({ input: server.stdout })) {
      if (line.startsWith('{')) { stage = JSON.parse(line); break; }
    }
    if (!stage) throw new Error('Execution model stage exited before startup');
    await page.goto(new URL(stage.login, stage.url).href);
    await page.getByRole('button', { name: '进入', exact: true }).click();
    await page.goto(stage.url + '/#/dispatch?agent=' + stage.modelProject);
    const titles = ['复核部署回执', '核对安装包清单'];
    const labels = ['review-model-A · claude · h1', 'review-model-B · claude · h1'];
    const graph = page.locator('[data-slot="dispatch-graph"]');
    for (const [i, title] of titles.entries()) {
      const card = graph.getByRole('button', { name: new RegExp(title) });
      await expect(card).toHaveAttribute('title', new RegExp(labels[i]));
      await expect(card).not.toContainText(labels[i]);
      await card.click();
      const identity = page.locator('[data-slot="v1-run-identity"]');
      await expect(identity).toContainText(labels[i]);
      await expect(identity).toBeInViewport({ ratio: 1 });
      await page.locator('[data-slot="task-detail-close"]').click();
      await expect(identity).toHaveCount(0);
    }
    await page.goto(stage.url + '/#/agents/' + stage.modelProject + '/chat');
    await page.getByRole('button', { name: '展开伴随栏' }).click();
    const rail = page.locator('[data-slot="v1-chat-companion"]');
    for (const [i, title] of titles.entries()) {
      await expect(rail.getByRole('button', { name: new RegExp(title) })).toContainText(labels[i]);
    }
    const shots = process.env.TYCHO_EXECUTION_MODEL_SHOTS;
    if (shots) await page.screenshot({ path: join(shots, 'thread-list.png') });
    await rail.getByRole('button', { name: new RegExp(titles[0]) }).click();
    const identity = page.locator('[data-slot="v1-run-identity"]');
    await expect(identity).toContainText(labels[0]);
    await expect(identity).toBeInViewport({ ratio: 1 });
    if (shots) await page.screenshot({ path: join(shots, 'thread-detail.png') });
  } finally {
    await page.close();
    server.stdin.end();
    await exited;
  }
});
