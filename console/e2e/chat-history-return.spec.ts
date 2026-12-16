// A long transcript must keep the way back in reach. Read-only previews must not retarget the owner's draft.
import './codex-phased-reply-cases';
import './companion-history-cases';
import { spawn } from 'node:child_process';
import { join } from 'node:path';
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
    cwd: fileURLToPath(new URL('../..', import.meta.url)),
    stdio: ['pipe', 'pipe', 'inherit'],
  });
  const closed = once(host, 'close');
  try {
    let stage: { team: string; first: string; url: string; login: string } | undefined;
    for await (const line of createInterface({ input: host.stdout })) {
      if (line.startsWith('{')) {
        stage = JSON.parse(line);
        break;
      }
    }
    if (!stage) throw new Error('Fixture failed to start');
    const { team, first, url, login } = stage;
    await page.goto(url + login);
    await page.getByRole('button', { name: '进入', exact: true }).click();
    const chat = url + '/#/agents/' + team + '/chat';
    await page.goto(chat);
    const composer = page.locator('[data-slot="v1-chat-composer"] textarea');
    const picker = page.getByRole('button', { name: '历史对话' });
    const resume = page.getByRole('link', { name: '返回当前对话' });
    const draft = '请接着核对当前对话的交接记录';
    const identity = page.getByRole('link', { name: /当前响应/ });
    // This fixture's login was removed. The first render can still show a loading label.
    const responding = '当前响应 · 未知登录';
    await expect(identity).toHaveText(responding);
    await composer.pressSequentially(draft);
    await expect(composer).toHaveValue(draft);
    const current = (await (await page.request.get(url + '/api/projects/' + team + '/conversation')).json()).segment;
    for (const value of [first, 'legacy']) {
      const item = page.getByRole('button', { name: value === first ? /查看话题/ : /早期记录/ });
      if (input === 'keyboard') {
        await picker.press('Enter');
        await item.press('Enter');
      } else {
        await picker.click();
        await item.click();
      }
      await expect(page).toHaveURL(value === first ? chat + '?segment=' + first : url + '/#/legacy?project=' + team);
      const message = page.getByText(value === first ? '交接记录 60 · 核对本轮控制台验收结果' : '分段前的交接记录', {
        exact: true,
      });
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
      await expect(picker).toBeVisible();
      await expect(identity).toHaveText(responding);

      await page.setViewportSize({ width: 390, height: 844 });
    }
    await picker.click();
    await page.getByRole('button', { name: /查看话题/ }).click();
    await page.getByRole('button', { name: '接到当前话题' }).click();
    await expect(composer).toHaveValue(draft);
    const read = async () => await (await page.request.get(url + '/api/projects/' + team + '/conversation')).json();
    expect((await read()).linked).toEqual([first]);
    expect((await read()).legacy).toBe(7);
    await picker.click();
    const find = page.getByRole('searchbox', { name: '搜索聊天记录' });
    if (input === 'mouse' && process.env.TYCHO_SUBSCRIPTION_SHOTS) {
      for (const [width, height] of [
        [390, 844],
        [1440, 900],
        [1920, 1080],
      ]) {
        await page.setViewportSize({ width, height });
        if (!(await find.isVisible())) await picker.click();
        await expect(find).toBeVisible();
        expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1)).toBe(true);
        await page.screenshot({
          path: join(process.env.TYCHO_SUBSCRIPTION_SHOTS, 'history-' + width + '.png'),
          animations: 'disabled',
        });
      }
    }
    await find.fill('交接记录 3 ·');
    await find.press('Enter');
    await page.getByRole('button', { name: /交接记录 3 ·/ }).click();
    await expect(page.getByText('交接记录 3 · 核对本轮控制台验收结果', { exact: true })).toBeInViewport();
    await expect(composer).toHaveValue(draft);
    await expect(page.getByText('交接记录 3 · 核对本轮控制台验收结果', { exact: true })).toHaveCount(1);
    await page.reload();
    await expect(composer).toHaveValue(draft);
    await picker.click();
    await page.getByRole('button', { name: /查看话题/ }).click();
    await page.getByRole('button', { name: '撤销接续' }).click();
    await expect(composer).toHaveValue(draft);
    expect((await read()).linked).toEqual([]);
    const sent = page.waitForResponse(
      (r) => r.request().method() === 'POST' && new URL(r.url()).pathname === '/api/messages',
    );
    if (input === 'keyboard') await composer.press('Enter');
    else await page.getByRole('button', { name: '发送', exact: true }).click();
    const response = await sent;
    expect(response.ok()).toBeTruthy();
    expect(response.request().postDataJSON()).toMatchObject({ project_id: team, topic: current, text: draft });
    const accepted = await response.json();
    const messages = await page.request.get(url + '/api/messages?segment=' + current);
    expect((await messages.json()).messages).toEqual(
      expect.arrayContaining([expect.objectContaining({ id: accepted.id, text: draft, project_id: team })]),
    );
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
