// Exercise the real owner HTTP route and a simulated node. The probe must not submit the draft.
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { test, expect } from '@playwright/test';

test('a fresh report restores the pinned choice in place and only Enter sends', async ({ page }) => {
  const child = spawn(process.execPath, ['console/e2e/subscription-stage.mjs', '--recheck'], {
    cwd: fileURLToPath(new URL('../..', import.meta.url)), stdio: ['pipe', 'pipe', 'inherit'],
  });
  const closed = once(child, 'close');
  try {
    const lines = createInterface({ input: child.stdout });
    const { url, login, project } = JSON.parse((await once(lines, 'line'))[0]);
    await page.goto(url + login);
    await page.getByRole('button', { name: '进入', exact: true }).click();
    await page.goto(url + '/#/agents/' + project + '/chat');
    const input = page.locator('[data-slot="v1-chat-composer"] textarea');
    const draft = '继续核对交接';
    await input.fill(draft);
    const history = page.getByText('验收记录 45 · 核对项目交接与执行状态', { exact: true });
    await expect(history).toBeVisible();
    const requests: string[] = [];
    page.on('request', request => {
      const path = new URL(request.url()).pathname;
      if (path.endsWith('/chat-model') || path === '/api/messages') requests.push(request.method() + ' ' + path);
    });
    const picker = page.getByRole('button', { name: /选择执行器和模型/ });
    await picker.press('Enter');
    await expect(page.getByRole('dialog')).toContainText('报告已过期');
    await page.getByRole('button', { name: '刷新机器报告' }).press('Enter');
    await expect(page.getByRole('button', { name: 'fixture-next', exact: true })).toHaveAttribute('aria-pressed', 'true');
    await page.keyboard.press('Escape');
    await expect(picker).toBeFocused();
    await expect(picker).toContainText('fixture-next · low');
    await expect(input).toHaveValue(draft);
    await expect(history).toBeVisible();
    const path = '/api/projects/' + project + '/chat-model';
    expect(requests.filter(r => !r.startsWith('GET /api/messages'))).toEqual(['GET ' + path, 'POST ' + path]);
    await input.press('Enter');
    await expect(page.getByText('workstation-b · gemini · fixture-next · low · 新会话', { exact: true }).first()).toBeVisible();
    expect(requests.filter(r => r === 'POST /api/messages')).toHaveLength(1);
  } finally {
    child.stdin.end();
    await closed;
  }
});
