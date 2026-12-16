// A reloaded draft, an archived topic and a truncated turn must never acquire a second or quotable partial answer.
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { expect, test } from '@playwright/test';

for (const mode of ['complete', 'cut', 'progress']) {
  test('Codex phased reply across refresh and settlement: ' + mode, async ({ page }) => {
    const host = spawn(process.execPath, ['tests/codex-reply-stage.ts', mode], {
      cwd: fileURLToPath(new URL('../..', import.meta.url)), stdio: ['pipe', 'pipe', 'inherit'],
    });
    const closed = once(host, 'close');
    try {
      let stage: { url: string; login: string; project: string } | undefined;
      for await (const line of createInterface({ input: host.stdout })) {
        if (line.startsWith('{')) { stage = JSON.parse(line); break; }
      }
      if (!stage) throw new Error('Missing synthetic reply fixture');
      await page.setViewportSize({width: 1440, height: 900});
      await page.goto(stage.url + stage.login);
      await page.getByRole('button', { name: '进入', exact: true }).click();
      await page.goto(stage.url + '/#/agents/' + stage.project + '/chat');
      const answer = page.locator('[data-slot="v1-msg-agent"]');
      const first = '三份记录都已核对。';
      const full = first + '第二项需要补签，另外两项已通过。';
      const checkFinal = async () => {
        await expect(answer).toHaveCount(1);
        await expect(answer.locator('[data-quotable]')).toHaveText(full);
        await expect(answer.getByRole('button', { name: /执行 3 步/ })).toBeVisible();
        await expect(page.locator('body')).not.toContainText('PRIVATE_SENTINEL');
      };
      if (mode === 'progress') {
        await expect(page.getByText('该请求未完成，已提交的操作如下')).toBeVisible();
        await expect(answer).toHaveCount(0);
        return;
      }
      await expect(answer).toContainText(first);
      await expect(answer.locator('[data-quotable]')).toHaveCount(0);
      await page.reload();
      await expect(answer).toContainText(first);
      await page.getByRole('button', { name: /正在回复.*已 3 步/ }).click();
      await expect(page.locator('[data-progress]')).toContainText('正在核对三份记录');
      await expect(answer).not.toContainText('正在核对');
      host.stdin.write('release\n');
      if (mode === 'cut') {
        for (const reload of [false, true]) {
          if (reload) await page.reload();
          await expect(answer.getByText('回复没有写完', { exact: true })).toHaveAttribute('role', 'status');
          await expect(answer.locator('[data-quotable]')).toHaveCount(0);
          await expect(answer.getByRole('button', { name: /引用/ })).toHaveCount(0);
        }
        return;
      }
      await checkFinal();
      await answer.getByRole('button', { name: /执行 3 步/ }).click();
      const sheet = page.getByRole('dialog');
      await expect(sheet.locator('[data-progress]')).toHaveText('进度：正在核对三份记录');
      // The collapsed audit record retains the answer, but the open process view must not repeat it.
      await expect(sheet).not.toContainText(first, { useInnerText: true });
      await expect(sheet).not.toContainText('PRIVATE_SENTINEL');
      await page.keyboard.press('Escape');
      await expect(sheet).toHaveCount(0);
      await page.reload();
      await checkFinal();
      await page.getByRole('button', { name: '新对话', exact: true }).click();
      await page.getByRole('button', { name: '开启新对话', exact: true }).click();
      await expect(answer).toHaveCount(0);
      await page.getByRole('button', { name: '历史对话' }).click();
      await page.getByRole('button', { name: /查看话题/ }).click();
      await expect(page.getByRole('link', { name: '返回当前对话' })).toBeVisible();
      await checkFinal();
      await page.reload();
      await checkFinal();
    } finally {
      host.stdin.end();
      await closed;
    }
  });
}
