// A runtime change must preserve the topic and draft without resending the previous input.
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { expect, test } from '@playwright/test';

for (const role of ['root', 'lead']) test(role + ' keeps the topic across model changes and shows the new choice before opening the picker', async ({ browser }) => {
  const host = spawn(process.execPath, ['tests/console-stage.ts'], {
    cwd: fileURLToPath(new URL('../..', import.meta.url)),
    env: { ...process.env, TYCHO_WAVE2_STAGE: '1', TYCHO_CHOICE_STAGE: '1', TYCHO_TRACE_STAGE: '1' },
    stdio: ['pipe', 'pipe', 'inherit'],
  });
  const exit = once(host, 'exit');
  try {
    let stage: { login: string; url: string; choiceProbe: string; wave2: { chatId: string; traceLead: string } } | undefined;
    for await (const line of createInterface({ input: host.stdout })) {
      if (line.startsWith('{')) { stage = JSON.parse(line); break; }
    }
    if (!stage) throw new Error('Missing chat stage');
    const page = await browser.newPage({ baseURL: stage.url, reducedMotion: 'reduce' });
    await page.goto(stage.login);
    await page.getByRole('button', { name: '进入' }).click();
    await page.goto('/#/agents/' + stage.wave2.chatId + '/chat' + (role === 'lead' ? '?lead=' + stage.wave2.traceLead : ''));
    const input = page.locator('[data-slot=v1-chat-composer] textarea');
    const log = page.getByRole('log');
    const picker = page.getByRole('button', { name: /选择执行器和模型/ });
    const topics = new Set<string>();
    const receipt = log.locator('[data-slot=router-receipt]');
    const models = ['fixture-A', 'fixture-B'];
    for (const [index, text] of ['第一份样本', '继续核对'].entries()) {
      await input.fill(text);
      await picker.click();
      const saved = page.waitForResponse(r => new URL(r.url()).pathname.endsWith('/chat-model') && r.request().method() === 'PUT');
      await page.getByRole('button', { name: models[index]!, exact: true }).click();
      const response = await saved;
      expect(response.ok()).toBe(true);
      const { topic, selection } = response.request().postDataJSON();
      expect(topic).toBeTruthy();
      topics.add(topic);
      expect(selection).toEqual({ executor: 'claude', model: models[index] });
      await expect(picker).toContainText(models[index]!);
      await expect(input).toHaveValue(text);
      if (index) await expect(log.getByText('第一份样本', { exact: true })).toBeVisible();
      await input.press('Enter');
      await expect(log.getByText('回复：' + text, { exact: true })).toBeVisible();
      await expect(log.getByText(text, { exact: true })).toHaveCount(1);
    }
    expect(topics.size).toBe(1);
    const seen = readFileSync(stage.choiceProbe, 'utf8').trim().split('\n').map(line => JSON.parse(line));
    expect(seen.map(r => r.selected)).toEqual(models);
    expect(seen.map(r => r.resumed)).toEqual([false, true]);
    await input.fill('留在原话题');
    await page.reload();
    await expect(input).toHaveValue('留在原话题');
    const checkHistory = async () => {
      for (const [i, model] of models.entries()) {
        const fields = receipt.nth(i).locator('dd');
        await expect(fields.nth(0)).toContainText(model);
        await expect(fields.nth(1)).toContainText(model);
        await expect(fields.nth(2)).toContainText('claude');
      }
    };
    await checkHistory();
    await expect(picker).toContainText('fixture-B');
    // Observe the replacement trigger from its first DOM commit, before a catalog read can repair it.
    await picker.evaluate(old => {
      const watch = new MutationObserver(() => {
        if (old.isConnected) return;
        const button = document.querySelector<HTMLButtonElement>('[data-slot=v1-chat-composer] button[aria-label^="选择执行器和模型"]');
        if (!button) return;
        button.dataset.firstChoice = button.textContent ?? '';
        watch.disconnect();
      });
      watch.observe(document.body, { childList: true, subtree: true });
    });
    await page.getByRole('button', { name: '新对话', exact: true }).click();
    const reads: string[] = [];
    page.on('request', r => {
      if (new URL(r.url()).pathname.endsWith('/chat-model')) reads.push(r.method());
    });
    const refreshed = page.waitForResponse(r => r.url().includes('/conversation?meta_only=1') && r.ok());
    await page.getByRole('button', { name: '开启新对话', exact: true }).click();
    await expect(input).toHaveValue('');
    const latest = await (await refreshed).json();
    await expect(picker).toHaveAttribute('data-first-choice', /^跟随默认/);
    expect(latest.segment).toBeTruthy();
    expect(topics.has(latest.segment)).toBe(false);
    expect(latest.model_selection).toBeNull();
    await expect(picker).toContainText('跟随默认');
    await expect(picker).not.toContainText('fixture-B');
    await expect(receipt).toHaveCount(0);
    await expect(log.getByText('继续核对', { exact: true })).toHaveCount(0);
    await input.fill('第一份样本');
    await input.press('Enter');
    await expect(log.getByText('回复：第一份样本', { exact: true })).toHaveCount(1);
    await page.reload();
    await expect(receipt).toHaveCount(1);
    await expect(receipt.first().locator('dd').nth(1)).not.toContainText('fixture-B');
    await expect(picker).toContainText('跟随默认');
    await expect(log.getByText('继续核对', { exact: true })).toHaveCount(0);
    const delivered = readFileSync(stage.choiceProbe, 'utf8').trim().split('\n').map(line => JSON.parse(line));
    expect(delivered).toEqual([...seen, { resumed: false }]);
    expect(reads).toEqual([]);
    await page.getByRole('button', { name: '历史话题' }).click();
    await page.getByRole('button', { name: /查看话题/ }).first().click();
    await expect(page).toHaveURL(new RegExp('segment=' + [...topics][0]));
    await checkHistory();
    await page.getByText('此对话的未发送草稿').click();
    await expect(page.getByText('留在原话题', { exact: true })).toBeVisible();
    await page.close();
  } finally {
    host.stdin.end();
    await exit;
  }
});
