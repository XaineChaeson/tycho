// A settled decision must stay readable when the same ledger record moves between readers.
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { expect, test } from '@playwright/test';

test('chat, inbox and task show the recorded Markdown with a responsive six-line preview', async ({ browser }) => {
  const root = fileURLToPath(new URL('../..', import.meta.url));
  const start = performance.now();
  // Keep the last reached step in CI even if the test times out. Stage URLs contain login credentials.
  const mark = (step: string) => console.log(`[decision-reading +${Math.round(performance.now() - start)}ms] ${step}`);
  mark('等待夹具就绪');
  const service = spawn(process.execPath, ['tests/console-stage.ts'], {
    cwd: root, stdio: ['pipe', 'pipe', 'inherit'], env: { ...process.env, TYCHO_DECISION_READING_STAGE: '1' },
  });
  service.once('exit', (code, signal) => mark(`夹具退出 code=${code} signal=${signal}`));
  try {
    let stage: { url: string; login: string; project: string } | undefined;
    for await (const line of createInterface({ input: service.stdout })) {
      if (line.startsWith('{')) { stage = JSON.parse(line); break; }
    }
    if (!stage) throw new Error('隔离服务未就绪');
    mark('夹具就绪，打开登录页');
    const page = await browser.newPage({ baseURL: stage.url, reducedMotion: 'reduce' });
    await page.goto(stage.login);
    mark('点击进入');
    await page.locator('#enter button').click();
    mark('等待派发页');
    await page.waitForURL('**/#/dispatch');
    mark('读取决策');
    const { approvals } = await (await page.request.get('/api/approvals')).json();
    const card = approvals.find((a: { task_title: string }) => a.task_title === '核对版本切换方案');
    expect(card.answered_by).toBe('router');
    const shots = process.env.TYCHO_V13_SHOTS;
    for (const [surface, path, width, height] of [
      ['chat', '/agents/' + stage.project + '/chat', 1440, 900],
      ['inbox', '/inbox?item=decision:' + card.id, 1440, 900],
      ['task', '/agents/' + stage.project + '/work?task=' + card.task_id + '&tab=live', 390, 844],
    ] as const) {
      mark(`${surface} 进入 ${width}×${height}`);
      await page.setViewportSize({ width, height });
      await page.emulateMedia({ colorScheme: surface === 'chat' ? 'dark' : 'light' });
      await page.goto('/#' + path);
      if (surface === 'task') {
        mark('task 打开任务决策');
        await page.getByText(/^任务决策 · /).click();
      }
      mark(`${surface} 核对折叠状态`);
      const expand = page.getByRole('button', { name: '展开完整结论' });
      await expect(expand).toHaveAttribute('aria-expanded', 'false');
      mark(`${surface} 定位正文`);
      await expand.scrollIntoViewIfNeeded();
      const body = page.locator('[id="' + await expand.getAttribute('aria-controls') + '"]');
      const first = body.locator('strong').first();
      await expect(first).toHaveText('保留已验证的版本');
      await expect(body.locator('li code').first()).toHaveText('manifest');
      const collapsed = (await body.boundingBox())!.height;
      expect(collapsed).toBeLessThan(170);
      const lineHeight = await body.evaluate(element => parseFloat(getComputedStyle(element).lineHeight));
      mark(`${surface} 折叠高度=${collapsed} 行高=${lineHeight}`);
      expect(Math.round(collapsed / lineHeight)).toBe(6);
      if (shots && surface === 'chat') {
        const inline = page.locator('[data-attribution="ai"]').filter({ has: expand });
        await expect(inline).toContainText('AI 自主敲定');
        await inline.screenshot({ path: join(shots, 'decision-chat-dark-folded.png') });
      }
      if (shots && surface === 'inbox') await page.screenshot({ path: join(shots, 'decision-inbox-folded.png') });
      mark(`${surface} 展开`);
      await expand.click();
      const collapse = page.getByRole('button', { name: '收起', exact: true }).filter({ visible: true });
      await expect(collapse).toHaveAttribute('aria-expanded', 'true');
      const expanded = (await body.boundingBox())!.height;
      expect(expanded).toBeGreaterThan(collapsed + 15);
      await expect(body.locator('li').last()).toContainText('记录交接时间');
      if (shots && surface === 'inbox') await page.screenshot({ path: join(shots, 'decision-inbox-expanded.png') });
      mark(`${surface} 展开高度=${expanded}，收起`);
      await collapse.click();
      await expect(expand).toHaveAttribute('aria-expanded', 'false');
      mark(`${surface} 已收起`);
    }
    mark('关闭页面');
    await page.close();
    mark('页面已关闭');
  } finally {
    // Signal termination leaves exitCode null even after the only exit event.
    if (service.exitCode === null && service.signalCode === null) {
      mark('结束夹具输入，等待退出');
      const done = once(service, 'exit');
      service.stdin.end();
      await done;
    }
  }
  expect(service.exitCode).toBe(0);
});
