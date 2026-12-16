// A settled decision must stay readable when the same ledger record moves between readers.
// A remounted preview can have a different control and body while the page settles.
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { expect, test, type Locator } from '@playwright/test';

function readPreview(toggle: Locator) {
  return toggle.evaluate(button => {
    // useId belongs to this mount. Resolve the relation and measure in one DOM read.
    const id = button.getAttribute('aria-controls');
    const body = id && button.ownerDocument.getElementById(id);
    if (!button.isConnected || !body) throw new Error('当前决策按钮未关联正文');
    return {
      id, expanded: button.getAttribute('aria-expanded'),
      height: body.getBoundingClientRect().height,
      lineHeight: parseFloat(getComputedStyle(body).lineHeight),
      first: body.querySelector('strong')?.textContent,
      code: body.querySelector('li code')?.textContent,
      last: Array.from(body.querySelectorAll('li')).at(-1)?.textContent,
    };
  });
}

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
      mark(`${surface} 定位正文 controls=${await expand.getAttribute('aria-controls')}`);
      // Let Playwright check the live button's actionability without toggling it.
      await expand.click({ trial: true });
      const folded = await readPreview(expand);
      expect(folded.expanded).toBe('false');
      expect(folded.first).toBe('保留已验证的版本');
      expect(folded.code).toBe('manifest');
      const { height: collapsed, lineHeight } = folded;
      expect(collapsed).toBeLessThan(170);
      mark(`${surface} 折叠高度=${collapsed} 行高=${lineHeight} controls=${folded.id}`);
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
      const expanded = await readPreview(collapse);
      expect(expanded.expanded).toBe('true');
      expect(expanded.height).toBeGreaterThan(collapsed + 15);
      expect(expanded.last).toContain('记录交接时间');
      if (shots && surface === 'inbox') await page.screenshot({ path: join(shots, 'decision-inbox-expanded.png') });
      mark(`${surface} 展开高度=${expanded.height} controls=${expanded.id}，收起`);
      await collapse.click();
      await expect(expand).toHaveAttribute('aria-expanded', 'false');
      const closed = await readPreview(expand);
      expect(closed.expanded).toBe('false');
      expect(closed.height).toBe(collapsed);
      mark(`${surface} 已收起 高度=${closed.height} controls=${closed.id}`);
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
