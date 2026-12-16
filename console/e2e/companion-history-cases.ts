// Exercise the browser's actual cached detail, modal handoff and light-dark() colour resolution.
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { expect, test } from '@playwright/test';

for (const [width, height, colorScheme] of [[1440, 900, 'light'], [390, 844, 'dark']] as const) {
  test(`scheduled clock and archived detail at ${width}×${height} in ${colorScheme} mode`, async ({ browser }) => {
    const host = spawn(process.execPath, ['console/e2e/chat-history-stage.mjs'], {
      cwd: fileURLToPath(new URL('../..', import.meta.url)), stdio: ['pipe', 'pipe', 'inherit'],
    });
    const closed = once(host, 'close');
    let release!: () => void;
    const detail = new Promise<void>(resolve => { release = resolve; });
    try {
      let stage: { team: string; url: string; login: string } | undefined;
      for await (const line of createInterface({ input: host.stdout })) {
        if (line.startsWith('{')) { stage = JSON.parse(line); break; }
      }
      if (!stage) throw new Error('隔离服务未就绪');
      const { team, url, login } = stage;
      const page = await browser.newPage({ viewport: { width, height }, colorScheme, hasTouch: width < 840,
        timezoneId: 'Asia/Shanghai', reducedMotion: 'reduce' });
      await page.addInitScript(project_id => {
        window.EventSource = class extends EventSource {
          constructor(url: string | URL, init?: EventSourceInit) {
            super(url, init);
            if (url === '/api/stream') window.addEventListener('archive', () => {
              this.dispatchEvent(new MessageEvent('changed', { data: JSON.stringify({ domain: 'tasks', project_id }) }));
            });
          }
        };
      }, team);
      const at = '2026-01-02T00:00:00Z';
      const row = (id: string, title: string, state: string) => ({ id, title, state, project_id: team, updated_at: at });
      const held = { ...row('check', '核对结果', 'held'), hold_kind: 'owner_paused' };
      const done = { ...held, state: 'done', hold_kind: null, thread_lifecycle: 'archived', thread_archived_at: at };
      const timer = { ...row('wake', '预约复查', 'waiting_timer'), wake_at: '2037-01-12T03:00:00Z', reason: '核对清单' };
      const running = row('live', '整理记录', 'running');
      const runs = ['failed', 'completed'].map(exit_kind => ({ id: exit_kind, state: 'ended', exit_kind,
        created_at: at, started_at: at, ended_at: at, host: 'local' }));
      let archived = false;
      const writes: string[] = [];
      await page.route(/\/api\/tasks(?:[/?]|$)/, async route => {
        const req = route.request();
        const { pathname, searchParams } = new URL(req.url());
        if (req.method() !== 'GET') {
          writes.push(pathname);
          return route.abort();
        }
        if (pathname === '/api/tasks' && searchParams.has('top')) return route.fulfill({ json: {
          tasks: archived ? [timer, running] : [held, timer, running], ended_counts: { [team]: archived ? 1 : 0 },
        } });
        if (pathname === '/api/tasks/ended') return route.fulfill({ json: { works: [done], children: [], total: 1, next: null } });
        if (pathname !== '/api/tasks/check') return route.continue();
        const task = archived ? done : held;
        if (task === done) await detail;
        return route.fulfill({ json: { task, work: task, runs: task === done ? runs : [], children: [], approvals: [],
          inputs: [], releases: { packages: [], intent: null, last: null } } });
      });
      await page.goto(url + login);
      await page.getByRole('button', { name: '进入', exact: true }).click();
      await expect(page).toHaveURL(/#\/dispatch/);
      await page.goto(url + '/#/agents/' + team + '/chat');
      if (width < 840) await page.getByRole('button', { name: '展开伴随栏' }).click();
      const rail = page.locator('[data-slot="v1-chat-companion"]');
      const wake = rail.locator('[data-task-open="wake"]');
      await expect(wake).toContainText('2037-01-12 11:00 UTC+08:00');
      await expect(wake).toContainText('核对清单');
      const styles = await rail.evaluate(el => {
        const color = (selector: string) => getComputedStyle(el.querySelector(selector)!).color;
        const probe = document.createElement('span');
        probe.style.color = 'var(--state-review)';
        el.append(probe);
        const scheduled = getComputedStyle(probe).color;
        probe.remove();
        return { scheduled, clock: color('[data-state="waiting_timer"] svg path'),
          label: color('[data-task-open="wake"] [data-slot="v1-micro-projection"] > span'),
          running: color('[data-state="running"]'), text: el.querySelector('[data-task-open="wake"]')!.textContent };
      });
      expect(styles.clock).toBe(styles.label);
      expect(styles.clock).not.toBe(styles.running);
      expect(styles.clock).toBe(styles.scheduled);
      const check = rail.locator('[data-task-open="check"]');
      const resume = page.getByRole('button', { name: '恢复执行' });
      await check.click();
      await resume.click();
      await expect(page.getByRole('button', { name: '确认续跑' })).toBeEnabled();
      await page.locator('dialog.v1-dialog').getByRole('button', { name: '取消' }).click();
      await page.getByRole('button', { name: '关闭检视器' }).click();
      await expect(check).toBeVisible();
      archived = true;
      await page.evaluate(() => window.dispatchEvent(new Event('archive')));
      await rail.getByText('已结束的工作', { exact: true }).click();
      const pending = page.waitForRequest(req => req.url().endsWith('/api/tasks/check'));
      await check.click();
      await pending;
      const glyph = page.locator('[data-slot="v1-inspector-topbar"] [data-slot="v1-status-glyph"]');
      await expect(glyph).toHaveAttribute('data-state', 'done');
      await expect(resume).toHaveCount(0);
      const pendingState = await glyph.getAttribute('data-state');
      release();
      await expect(page.locator('article[data-round-id]')).toHaveCount(2);
      await page.getByRole('button', { name: /查看第 1 轮/ }).click();
      await expect(page.locator('article[data-round-id="failed"]')).toHaveAttribute('data-round-selected', 'true');
      await expect(resume).toHaveCount(0);
      expect(writes).toEqual([]);
      console.log('Companion DOM', JSON.stringify({ width, height, colorScheme, ...styles, pendingState,
        rounds: await page.locator('article[data-round-id]').evaluateAll(rows => rows.map(r => r.getAttribute('data-round-id'))),
        resume: await resume.count(), writes }));
      await page.close();
    } finally {
      release();
      host.stdin.end();
      await closed;
    }
  });
}
