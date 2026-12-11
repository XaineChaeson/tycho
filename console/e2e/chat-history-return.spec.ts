// A long read-only transcript used to scroll its only topic control off screen.
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { expect, test } from '@playwright/test';

test('both history views return to the same writable chat, draft and delivery target', async ({ page }) => {
  const host = spawn(process.execPath, ['console/e2e/chat-history-stage.mjs'], {
    cwd: fileURLToPath(new URL('../..', import.meta.url)), stdio: ['pipe', 'pipe', 'inherit'],
  });
  const closed = once(host, 'close');
  try {
    let stage: { team: string; first: string; url: string; login: string } | undefined;
    for await (const line of createInterface({ input: host.stdout })) {
      if (line.startsWith('{')) { stage = JSON.parse(line); break; }
    }
    if (!stage) throw new Error('Fixture failed to start');
    const { team, first, url, login } = stage;
    await page.goto(url + login);
    await page.getByRole('button', { name: '进入', exact: true }).click();
    await page.goto(url + '/#/agents/' + team + '/chat');
    const composer = page.locator('[data-slot="v1-chat-composer"] textarea');
    const picker = page.getByRole('combobox', { name: '切换历史对话' });
    const resume = page.getByRole('link', { name: '返回当前对话' });
    const draft = '请接着核对当前对话的交接记录';
    const identity = page.getByRole('link', { name: /当前响应/ });
    const responding = await identity.innerText();
    await composer.fill(draft);
    const current = await picker.inputValue();
    await expect(picker.locator('option:checked')).toHaveText('当前对话 #2');
    for (const value of [first, 'legacy']) {
      if (value === first) await picker.press('Home');
      else await picker.selectOption('legacy');
      const message = page.getByText(value === first ? '交接记录 60 · 核对本轮控制台验收结果' : '分段前的交接记录', { exact: true });
      await expect(message).toBeVisible();
      await expect(resume).toBeInViewport({ ratio: 1 });
      await expect(composer).toHaveCount(0);
      await page.reload();
      await expect(message).toBeVisible();
      await page.goBack();
      await expect(composer).toHaveValue(draft);
      await page.goForward();
      await expect(resume).toBeInViewport();
      await expect(resume).toBeFocused();
      await page.keyboard.press('Enter');
      await expect(composer).toBeEditable();
      await expect(composer).toHaveValue(draft);
      await expect(picker).toHaveValue(current);
      await expect(identity).toHaveText(responding);
      await expect(picker.locator('option')).toHaveCount(3);
      await page.setViewportSize({ width: 390, height: 844 });
    }
    const sent = page.waitForResponse(r => r.request().method() === 'POST' && new URL(r.url()).pathname === '/api/messages');
    await composer.press('Enter');
    const response = await sent;
    expect(response.ok()).toBeTruthy();
    expect(response.request().postDataJSON()).toMatchObject({ project_id: team, text: draft });
    const accepted = await response.json();
    const messages = await page.request.get(url + '/api/messages?segment=' + current);
    expect((await messages.json()).messages).toEqual(expect.arrayContaining([expect.objectContaining({ id: accepted.id, text: draft, project_id: team })]));
    const archived = await page.request.get(url + '/api/messages?segment=' + first);
    expect((await archived.json()).messages.some((row: { text: string }) => row.text === draft)).toBe(false);
  } finally {
    host.stdin.end();
    await closed;
  }
});
