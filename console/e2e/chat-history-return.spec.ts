// A long transcript must keep the way back in reach. Home on a closed macOS select can leave the topic unchanged.
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { expect, test, type Page } from '@playwright/test';

for (const input of ['keyboard', 'mouse'] as const) {
  test(`${input}: both history views return to the same writable chat, draft and delivery target`, async ({ page }) => {
    await checkHistory(page, input);
  });
}

async function checkHistory(page: Page, input: 'keyboard' | 'mouse') {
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
    const chat = url + '/#/agents/' + team + '/chat';
    await page.goto(chat);
    const composer = page.locator('[data-slot="v1-chat-composer"] textarea');
    const picker = page.getByRole('combobox', { name: '切换历史对话' });
    const resume = page.getByRole('link', { name: '返回当前对话' });
    const draft = '请接着核对当前对话的交接记录';
    const identity = page.getByRole('link', { name: /当前响应/ });
    // This fixture's login was removed. The first render can still show a loading label.
    const responding = '当前响应 · 未知登录 · 使用执行器默认档位';
    await expect(identity).toHaveText(responding);
    await composer.pressSequentially(draft);
    await expect(composer).toHaveValue(draft);
    const current = await picker.inputValue();
    await expect(picker.locator('option:checked')).toHaveText('当前对话 #2');
    for (const value of [first, 'legacy']) {
      if (input === 'keyboard') {
        await page.getByRole('button', { name: '旁问', exact: true }).press('Tab');
        await expect(picker).toBeFocused();
        // Playwright types non-ASCII via insertText, which skips native select typeahead.
        const keys = await page.context().newCDPSession(page);
        const key = value === first ? '历' : '未';
        await keys.send('Input.dispatchKeyEvent', { type: 'keyDown', key, text: key });
        await keys.send('Input.dispatchKeyEvent', { type: 'keyUp', key });
        await keys.detach();
      } else {
        // Render the native picker in-page so Playwright can hit-test and click its options.
        await page.addStyleTag({ content: `
          select[aria-label="切换历史对话"], select[aria-label="切换历史对话"]::picker(select) { appearance: base-select }
        ` });
        await picker.click();
        await picker.getByRole('option', { name: value === first ? '历史对话 #1' : /未分段的历史对话/ }).click();
      }
      await expect(page).toHaveURL(value === first ? chat + '?segment=' + first : url + '/#/legacy?project=' + team);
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
      if (input === 'keyboard') await page.keyboard.press('Enter');
      else await resume.click();
      await expect(page).toHaveURL(chat);
      await expect(composer).toBeEditable();
      await expect(composer).toHaveValue(draft);
      await expect(picker).toHaveValue(current);
      await expect(identity).toHaveText(responding);
      await expect(picker.locator('option')).toHaveCount(3);
      await page.setViewportSize({ width: 390, height: 844 });
    }
    const sent = page.waitForResponse(r => r.request().method() === 'POST' && new URL(r.url()).pathname === '/api/messages');
    if (input === 'keyboard') await composer.press('Enter');
    else await page.getByRole('button', { name: '发送', exact: true }).click();
    const response = await sent;
    expect(response.ok()).toBeTruthy();
    expect(response.request().postDataJSON()).toMatchObject({ project_id: team, text: draft });
    const accepted = await response.json();
    const messages = await page.request.get(url + '/api/messages?segment=' + current);
    expect((await messages.json()).messages).toEqual(expect.arrayContaining([expect.objectContaining({ id: accepted.id, text: draft, project_id: team })]));
    for (const query of ['segment=' + first, 'legacy=1&project=' + team]) {
      const archived = await page.request.get(url + '/api/messages?' + query);
      expect(archived.ok()).toBeTruthy();
      expect((await archived.json()).messages.some((row: { text: string }) => row.text === draft)).toBe(false);
    }
  } finally {
    host.stdin.end();
    await closed;
  }
}
