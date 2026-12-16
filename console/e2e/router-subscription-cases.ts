// The subscription must survive a normal UI save and reload, including the next two chat turns.
// Closing a long task picker must work without scrolling to its start or changing the task.
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { test, expect } from '@playwright/test';

test('a saved subscription reaches the authorized node on a new and a resumed conversation', async ({ page }) => {
  const child = spawn(process.execPath, ['console/e2e/subscription-stage.mjs'], {
    cwd: fileURLToPath(new URL('../..', import.meta.url)),
    stdio: ['pipe', 'pipe', 'inherit'],
  });
  const closed = once(child, 'close');
  const shot = async (name: string) => {
    if (process.env.TYCHO_SUBSCRIPTION_SHOTS)
      await page.screenshot({
        path: join(process.env.TYCHO_SUBSCRIPTION_SHOTS, name + '.png'),
        animations: 'disabled',
      });
  };
  try {
    let stage: { url: string; login: string; task: string; project: string } | undefined;
    for await (const line of createInterface({ input: child.stdout })) {
      if (line.startsWith('{')) {
        stage = JSON.parse(line);
        break;
      }
    }
    if (!stage) throw new Error('订阅验收服务未就绪');
    const { url, login, project } = stage;
    await page.goto(url + login);
    await page.getByRole('button', { name: '进入', exact: true }).click();
    const settings = url + '/#/agents/' + project + '/settings?section=runtime';
    const field = page.locator('#v1-agent-router-account');
    for (const [width, height] of [
      [1440, 900],
      [1920, 1080],
      [390, 844],
    ]) {
      await page.setViewportSize({ width, height });
      await page.goto(settings);
      await expect(field.locator('option:checked')).toContainText('已固定登录');
      await expect(field.locator('option:checked')).toContainText('reader@example.test');
      await expect(field).not.toContainText('host-a');
      await expect(field).toHaveAccessibleDescription(/host-a/);
      await page.getByRole('button', { name: '指定一份登录' }).click();
      const pin = page.getByRole('combobox', { name: '指定一份登录' });
      await expect(pin.locator('option:checked')).toContainText('host-a');
      await pin.click();
      await expect(pin.locator('option:checked')).toBeInViewport({ ratio: 1 });
      await page.keyboard.press('Escape');
      await expect(pin).toBeFocused();
      await page.getByRole('button', { name: '指定一份登录' }).click();
      await field.click();
      const checked = field.locator('option:checked');
      await expect(checked).toBeInViewport();
      await expect(checked).toBeVisible();
      await page.keyboard.press('Escape');
      await expect(field).toBeFocused();
      await expect(field.locator('option').filter({ hasText: '跟随订阅' })).toHaveCount(1);
      await shot('settings-' + width);
      await page.goto(url + '/#/compute?tab=accounts');
      const members = page.getByRole('button', { name: /7 个成员与机器/ }).first();
      await expect(members).toBeVisible();
      await shot('accounts-' + width);
      await members.click();
      await page.getByText('workstation-b', { exact: true }).last().scrollIntoViewIfNeeded();
      await shot('members-' + width);
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1)).toBe(true);
    }
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(settings);
    const ref = await field.locator('option').filter({ hasText: '跟随订阅' }).getAttribute('value');
    await field.selectOption(ref!);
    await page.locator('[data-slot="agent-settings-save-bar"] button').last().click();
    await expect(page.locator('[data-slot="agent-settings-save-bar"]')).toHaveCount(0);
    await page.reload();
    await expect(field).toHaveValue(ref!);
    await expect(page.locator('[data-slot="v1-agent-effective-runtime"]')).toContainText('workstation-b/gemini');
    await shot('saved-runtime');
    for (const [width, height] of [
      [1440, 900],
      [1920, 1080],
      [390, 844],
    ]) {
      await page.setViewportSize({ width, height });
      await field.scrollIntoViewIfNeeded();
      await field.focus();
      expect(await field.evaluate(el => parseFloat(getComputedStyle(el).lineHeight))).toBeGreaterThanOrEqual(24);
      await shot('selected-' + width);
    }
    await page.goto(url + '/#/agents/' + project + '/chat');
    for (const state of ['新会话', '续接']) {
      const input = page.locator('[data-slot="v1-chat-composer"] textarea');
      await input.fill('请核对本次登录 ' + state);
      await input.press('Enter');
      await expect(
        page.getByText('workstation-b · gemini · fixture-model · high · ' + state, { exact: true }).first(),
      ).toBeVisible();
      await page.reload();
    }
    const picker = page.getByRole('button', { name: /选择执行器和模型/ });
    for (const [width, height] of [
      [1440, 900],
      [1920, 1080],
      [390, 844],
    ]) {
      await page.setViewportSize({ width, height });
      for (const colorScheme of ['light', 'dark'] as const) {
        await page.emulateMedia({ colorScheme });
        await picker.click();
        await expect(page.getByRole('button', { name: 'fixture-next', exact: true })).toBeVisible();
        await shot('picker-' + width + '-' + colorScheme);
        expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1)).toBe(true);
        await page.keyboard.press('Escape');
        await expect(picker).toBeFocused();
      }
    }
    const writes: unknown[] = [];
    page.on('request', request => {
      if (request.method() === 'PUT' && new URL(request.url()).pathname.endsWith('/chat-model'))
        writes.push(request.postDataJSON());
    });
    const readChoice = async () => {
      const response = await page.request.get(url + '/api/projects/' + project + '/chat-model');
      expect(response.ok()).toBe(true);
      const { topic, selection, model_selection_version: version } = await response.json();
      return { topic, selection, version };
    };
    const before = await readChoice();
    expect(before.selection).toBeNull();
    const dialog = page.getByRole('dialog', { name: '选择执行器和模型', exact: true });
    const nextModel = dialog.getByRole('button', { name: 'fixture-next', exact: true });
    const expand = async () => {
      await picker.click();
      await expect(nextModel).toHaveAttribute('aria-expanded', 'false');
      await nextModel.click();
      await expect(nextModel).toHaveAttribute('aria-expanded', 'true');
      // The modal hides its trigger from the accessibility tree until it closes.
      await expect(page.locator('button[aria-label*="选择执行器和模型"]')).toHaveText('跟随默认');
      expect(await readChoice()).toEqual(before);
      expect(writes).toHaveLength(0);
    };
    await expand();
    await page.keyboard.press('Escape');
    await expect(picker).toBeFocused();
    await expect(picker).toHaveText('跟随默认');
    await expand();
    await dialog.getByRole('button', { name: 'low', exact: true }).click();
    await expect(dialog).toBeHidden();
    await expect(picker).toContainText('fixture-next · low');
    const selection = { executor: 'gemini', model: 'fixture-next', effort: 'low' };
    expect(writes).toEqual([{ topic: before.topic, expected_model_version: before.version, selection }]);
    expect(await readChoice()).toEqual({ topic: before.topic, version: before.version + 1, selection });
    await picker.click();
    await expect(page.getByText(/换模型后请重新选择推理强度/)).toBeVisible();
    await page.keyboard.press('Escape');
    await page.reload();
    await expect(picker).toContainText('fixture-next · low');
    expect(writes).toHaveLength(1);
    await page.setViewportSize({ width: 1440, height: 900 });
    const input = page.locator('[data-slot="v1-chat-composer"] textarea');
    await input.fill('请核对模型和推理强度');
    await input.press('Enter');
    await expect(
      page.getByText('workstation-b · gemini · fixture-next · low · 续接', { exact: true }).first(),
    ).toBeVisible();
    const receipt = page.locator('[data-slot="router-receipt"]').last();
    await expect(receipt).toContainText('fixture-next');
    await page.reload();
    await expect(receipt).toContainText('fixture-next');
    await receipt.locator('summary').click();
    await expect(receipt).toContainText('low');
    await expect(receipt.locator('dd').nth(0)).toHaveText('fixture-next · low');
    await expect(receipt.locator('dd').nth(1)).toHaveText('fixture-next · low');
    expect(writes).toHaveLength(1);
    for (const [width, height] of [
      [1440, 900],
      [1920, 1080],
      [390, 844],
    ]) {
      await page.setViewportSize({ width, height });
      await receipt.scrollIntoViewIfNeeded();
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1)).toBe(true);
      await shot('chat-' + width);
    }
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(url + '/#/agents/' + project + '/work?view=list&task=' + stage.task + '&tab=live');
    await picker.click();
    await page.getByRole('button', { name: 'fixture-next', exact: true }).click();
    await expect(picker).not.toContainText('fixture-next');
    await page.getByRole('button', { name: 'low', exact: true }).click();
    await expect(picker).toContainText('fixture-next · low');
    await page.reload();
    await expect(picker).toContainText('fixture-next · low');
    await shot('worker');
    await picker.click();
    await page.getByRole('button', { name: '跟随默认', exact: true }).click();
    const stored = async () =>
      (await (await page.request.get(url + '/api/tasks/' + stage.task + '/chat-model')).json()).selection;
    await expect.poll(stored).toBeNull();
    // Escape belongs to the popover, even when the surrounding inspector is not modal.
    await picker.click();
    await expect(page.getByRole('button', { name: 'fixture-next', exact: true })).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(picker).toBeFocused();
    // A portal outside a native modal is inert even when its buttons have layout boxes.
    for (const width of [390, 768]) {
      await page.setViewportSize({ width, height: 844 });
      const sheet = page.locator('dialog[data-slot="task-detail-sheet"][open]');
      await expect(sheet).toBeVisible();
      await picker.click();
      const model = sheet.getByRole('button', { name: 'fixture-next', exact: true });
      await expect(model).toBeVisible();
      if (width === 390) {
        const close = sheet.getByRole('dialog').getByRole('button', { name: '关闭', exact: true });
        const box = await close.boundingBox();
        expect(Math.min(box!.width, box!.height)).toBeGreaterThanOrEqual(44);
        for (const name of ['choice-20', '跟随默认']) {
          const row = sheet.getByRole('button', { name, exact: true });
          await row.scrollIntoViewIfNeeded();
          await expect(row).toBeInViewport({ ratio: 1 });
          // A locator click would scroll the close button back into view and hide the regression.
          await expect(close).toBeInViewport({ ratio: 1 });
          const { x, y, width, height } = (await close.boundingBox())!;
          expect(y + height).toBeLessThanOrEqual((await row.boundingBox())!.y);
          await page.mouse.click(x + width / 2, y + height / 2);
          await expect(picker).toBeFocused();
          expect(await stored()).toBeNull();
          await picker.click();
        }
      }
      await model.click();
      await sheet.getByRole('button', { name: '默认强度', exact: true }).click();
      await expect(picker).toContainText('fixture-next');
      await picker.click();
      await expect(model).toBeVisible();
      await page.keyboard.press('Escape');
      await expect(picker).toBeFocused();
      await expect(sheet).toBeVisible();
    }
  } finally {
    child.stdin.end();
    await closed;
  }
});
