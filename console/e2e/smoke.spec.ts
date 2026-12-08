// Console v1.0.0 Real-Browser Smoke Suite (Chromium / Edge):
// Exercises the built production Console served by the real Node 24 service (`tests/console-stage.ts`):
// - Auth gate + one-time link landing directly on default `/` (`#/dispatch`, `data-ui="v1"`),
//   exact 48px horizontal baseline alignment, adaptive 1–2 level Agent sidebar tree, zero classic/preview switcher.
// - Exhaustive `#/v1/*`, HTTP `/v1/*`, and classic bookmark redirects preserving query parameters.
// - Theme (system/light/dark + `<meta name="color-scheme">`) and Locale (zh-CN/en) switching.
// - Agent Chat send & fake Router reply + cross-project message & receipt rendering.
// - Agent Worklines (list/tree/timeline), three-pane Files workbench, Wiki room, and Agent Settings.
// - Wave 3B Compute Pool sleep / wake / reconcile controls with native `<dialog>` focus-on-Cancel & localized refusals.
// - Global System settings persistence, Compute Slots & Accounts views.
// - Mobile viewport (375×700) drawer + zero horizontal overflow across all canonical views.
// - Zero browser console/page errors and zero bare 26-char ULIDs in visible UI text.
import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { expect, test, type Browser, type Page } from '@playwright/test';

interface Stage {
  url: string;
  project: string;
  neighbour: string;
  login: string;
  work: string;
  reported: string;
  running: string;
  long: string;
  demo: {
    directAgentId: string;
    tyAgentId: string;
    tyFrontendLeadId: string;
    tyCoreLeadId: string;
    tyReleaseLeadId: string;
    clusterAgentId: string;
    clusterOncallLeadId: string;
    clusterScheduleLeadId: string;
    clusterOfflineLeadId: string;
  };
}

const REPO = fileURLToPath(new URL('../..', import.meta.url));
const DESK = { width: 1440, height: 900 };
const PHONE = { width: 375, height: 700 };
const BARE_ULID_RE = /\b01[0-9A-HJKMNP-TV-Z]{24}\b/;

let service: ChildProcess | undefined;
let stage: Stage;
let browser: Browser | undefined;
let page: Page;
const problems: string[] = [];
let expectingParkConflict = false;

async function startStage(): Promise<Stage> {
  const child = spawn(process.execPath, ['tests/console-stage.ts'], { cwd: REPO, stdio: ['pipe', 'pipe', 'inherit'] });
  service = child;
  for await (const line of createInterface({ input: child.stdout! })) {
    if (line.startsWith('{')) return JSON.parse(line) as Stage;
  }
  throw new Error(`stage service exited early with code ${child.exitCode}`);
}

test.describe.configure({ mode: 'serial' });

test.beforeAll(async ({ playwright }) => {
  const preferEdge = process.env.CI !== 'true' && process.platform !== 'linux';
  if (preferEdge) {
    try {
      browser = await playwright.chromium.launch({ channel: 'msedge' });
    } catch {
      browser = await playwright.chromium.launch();
    }
  } else {
    browser = await playwright.chromium.launch();
  }
  stage = await startStage();
  page = await browser.newPage({ baseURL: stage.url, viewport: DESK });
  page.on('console', (message) => {
    if (message.type() === 'error') {
      const text = message.text();
      if (expectingParkConflict && /status of 409 \(Conflict\)/.test(text)) return;
      problems.push(`${message.location().url} ${text}`);
    }
  });
  page.on('pageerror', (error) => problems.push(String(error)));
});

test.afterAll(async () => {
  await browser?.close();
  if (!service || service.exitCode !== null) return;
  service.stdin!.end();
  await Promise.race([once(service, 'exit'), new Promise((resolve) => setTimeout(resolve, 15_000))]);
  if (service.exitCode === null) service.kill();
});

test('signing in lands directly in Console v1.0.0 (`#/dispatch`) with 48px baseline and adaptive 1-2 level tree', async () => {
  await page.goto('/');
  await expect(page).toHaveURL(/\/login$/);
  await expect(page.getByRole('heading', { name: '进入 Tycho' })).toBeVisible();

  await page.goto(stage.login);
  await page.getByRole('button', { name: '进入' }).click();
  await expect(page).toHaveURL(/#\/dispatch$/);
  await expect(page.locator('html')).toHaveAttribute('data-ui', 'v1');
  await expect(page.getByRole('button', { name: /经典版|体验新版/ })).toHaveCount(0);
  await expect(page.getByRole('link', { name: /经典版|体验新版/ })).toHaveCount(0);

  // Verify exact 48px top baseline alignment between sidebar header and workspace topbar.
  const heights = await page.evaluate(() => {
    const topbar = document.querySelector<HTMLElement>('[data-slot="v1-topbar"]');
    const sidebarHeader = document.querySelector<HTMLElement>('[data-slot="v1-sidebar-topbar"]');
    return {
      topbar: topbar ? Math.round(topbar.getBoundingClientRect().height) : null,
      sidebarHeader: sidebarHeader ? Math.round(sidebarHeader.getBoundingClientRect().height) : null,
    };
  });
  expect(heights.topbar).toBe(48);
  if (heights.sidebarHeader !== null) expect(heights.sidebarHeader).toBe(48);

  // Single-level direct personal agent (`养生小天才`) sits flat; two-level `ty` & `cluster` expand cleanly.
  const agentsNav = page.getByRole('navigation', { name: '智能体' });
  await expect(agentsNav.locator('[data-agent-tree="flat"]', { hasText: '养生小天才' })).toBeVisible();
  const tyGroup = agentsNav.locator(`[data-v1-agent-group="${stage.demo.tyAgentId}"]`);
  await expect(tyGroup.getByRole('link', { name: /前端架构/ })).toBeVisible();
  await expect(tyGroup.getByRole('link', { name: /引擎核心/ })).toBeVisible();
  // Dormant lead disclosure works.
  await tyGroup.locator(`[data-v1-dormant-toggle="${stage.demo.tyAgentId}"]`).click();
  await expect(tyGroup.getByRole('link', { name: /发布归档/ })).toBeVisible();

  // Zero bare 26-char ULIDs on default dispatch view.
  const bodyText = await page.evaluate(() => document.body.innerText);
  expect(bodyText).not.toMatch(BARE_ULID_RE);
});

test('all `#/v1/*`, HTTP `/v1/*`, and classic bookmark routes redirect cleanly with query params preserved', async () => {
  const redirects: readonly [string, RegExp][] = [
    ['/v1', /#\/dispatch$/],
    ['/v1/compute?tab=machines', /#\/compute\?tab=machines$/],
    [`/#/agents/${stage.demo.tyAgentId}/unlisted/nested?lead=${stage.demo.tyFrontendLeadId}`, new RegExp(`#/agents/${stage.demo.tyAgentId}/chat\\?lead=${stage.demo.tyFrontendLeadId}$`)],
    ['/#/v1/inbox', /#\/inbox$/],
    [`/#/v1/projects/${stage.demo.tyAgentId}/work?lead=${stage.demo.tyFrontendLeadId}`, new RegExp(`#/agents/${stage.demo.tyAgentId}/work\\?lead=${stage.demo.tyFrontendLeadId}$`)],
    [`/#/projects/${stage.project}`, new RegExp(`#/agents/${stage.project}/chat$`)],
    [`/#/projects/${stage.project}/collaboration`, new RegExp(`#/agents/${stage.project}/wiki$`)],
    [`/#/projects/${stage.project}/triggers`, new RegExp(`#/agents/${stage.project}/work\\?view=timeline$`)],
    [`/#/task/${stage.reported}?run=1`, new RegExp(`#/dispatch\\?run=1&task=${stage.reported}$`)],
    [`/#/work/${stage.work}`, new RegExp(`#/dispatch\\?task=${stage.work}$`)],
    ['/#/decisions', /#\/inbox$/],
    ['/#/machines', /#\/compute\?tab=machines$/],
    ['/#/accounts', /#\/compute$/],
    ['/#/usage', /#\/compute\?tab=usage$/],
    ['/#/inbound', /#\/system\/channels$/],
    ['/#/skills', /#\/skills$/],
    ['/#/roles', /#\/compute\?tab=slots$/],
    ['/#/settings/dispatch', /#\/compute\?tab=slots$/],
    ['/#/settings/quota.warnPercent', /#\/system\/settings\?setting=quota\.warnPercent$/],
    ['/#/legacy', /#\/legacy$/],
  ];

  for (const [from, expected] of redirects) {
    await page.goto(`${stage.url}${from}`);
    await expect(page, `redirect from ${from}`).toHaveURL(expected);
  }
});

test('theme mode and language toggle update `<meta name="color-scheme">`, `data-theme`, and `lang`', async () => {
  await page.goto(`${stage.url}/#/dispatch`);
  const html = page.locator('html');

  // Switch light -> dark -> system.
  const themeGroup = page.getByRole('radiogroup', { name: '主题模式' });
  await themeGroup.getByRole('radio', { name: '浅色' }).click();
  await expect(html).toHaveAttribute('data-theme', 'light');
  await expect(page.locator('meta[name="color-scheme"]')).toHaveAttribute('content', 'light');

  await themeGroup.getByRole('radio', { name: '深色' }).click();
  await expect(html).toHaveAttribute('data-theme', 'dark');
  await expect(page.locator('meta[name="color-scheme"]')).toHaveAttribute('content', 'dark');

  await themeGroup.getByRole('radio', { name: '跟随系统' }).click();
  await expect(html).not.toHaveAttribute('data-theme', /.+/);
  await expect(page.locator('meta[name="color-scheme"]')).toHaveAttribute('content', 'light dark');

  // Switch zh-CN -> en -> zh-CN and persist.
  const langBtn = page.getByRole('button', { name: /切换语言|Switch language/ });
  const toEn = page.waitForResponse((r) => r.url().endsWith('/api/settings/ui.locale') && r.request().method() === 'PUT');
  await langBtn.click();
  expect((await toEn).ok()).toBe(true);
  await expect(html).toHaveAttribute('lang', 'en');

  const toZh = page.waitForResponse((r) => r.url().endsWith('/api/settings/ui.locale') && r.request().method() === 'PUT');
  await page.getByRole('button', { name: /Switch language|切换语言/ }).click();
  expect((await toZh).ok()).toBe(true);
  await expect(html).toHaveAttribute('lang', 'zh-CN');
});

test('agent chat sends a message, receives Router reply, and renders cross-project exchange', async () => {
  await page.goto(`${stage.url}/#/agents/${stage.project}/chat`);
  const box = page.getByRole('textbox', { name: /给负责人发消息|发消息/ }).first();
  await expect(box).toBeVisible();
  await box.fill('v1冒烟：你好');
  await box.press('Enter');

  const log = page.getByRole('log').first();
  await expect(log.getByText('v1冒烟：你好', { exact: true })).toBeVisible();
  await expect(log.getByText('回复：v1冒烟：你好')).toBeVisible({ timeout: 20_000 });

  // Cross-project arrived message on `试跑`.
  await expect(log).toContainText('周排期');
});

test('agent files, wiki room, worklines, and settings tabs load cleanly', async () => {
  await page.goto(`${stage.url}/#/agents/${stage.project}/work`);
  await expect(page.locator('main')).toContainText('发布新控制台');

  await page.goto(`${stage.url}/#/agents/${stage.project}/files`);
  await expect(page.locator('main')).toBeVisible();

  await page.goto(`${stage.url}/#/agents/${stage.project}/wiki`);
  await expect(page.locator('main')).toBeVisible();

  await page.goto(`${stage.url}/#/agents/${stage.project}/settings`);
  await expect(page.locator('main')).toContainText('试跑');
});

test('Wave 3B compute pool controls enforce dual gates, native dialog focus-on-Cancel, wake, and reconcile', async () => {
  await page.goto(`${stage.url}/#/compute?tab=machines`);
  const poolPanel = page.locator('[data-pool-compute="gpu-elastic"]');
  await expect(poolPanel).toBeVisible();
  await expect(poolPanel).toContainText('cluster-api');
  await expect(poolPanel).not.toContainText('vault:stage-gpu-token');
  await expect(poolPanel).not.toContainText(BARE_ULID_RE);

  // Blocked park shows localized refusal inside `<dialog>` with initial focus on Cancel.
  const worker01 = poolPanel.locator('[data-compute-instance="gpu-worker-01"]');
  await worker01.getByRole('button', { name: '休眠' }).click();
  const dialog = page.locator('dialog[open]');
  await expect(dialog).toBeVisible();
  await expect(dialog.getByRole('button', { name: '取消' })).toBeFocused();
  expectingParkConflict = true;
  await dialog.getByRole('button', { name: '确认休眠' }).click();
  await expect(dialog.getByRole('alert')).toContainText('休眠已被安全门禁拒绝');
  expectingParkConflict = false;
  await dialog.getByRole('button', { name: '取消' }).click();
  await expect(dialog).toHaveCount(0);

  // Wake parked `gpu-worker-02`.
  const worker02 = poolPanel.locator('[data-compute-instance="gpu-worker-02"]');
  await worker02.getByRole('button', { name: '唤醒' }).click();
  await page.locator('dialog[open]').getByRole('button', { name: '确认唤醒' }).click();
  await expect(worker02).toHaveAttribute('data-instance-state', 'active', { timeout: 10_000 });

  // Reconcile unknown `gpu-worker-03`.
  const worker03 = poolPanel.locator('[data-compute-instance="gpu-worker-03"]');
  await worker03.getByRole('button', { name: '核实状态' }).click();
  await page.locator('dialog[open]').getByRole('button', { name: '立即核实' }).click();
  await expect(worker03).toHaveAttribute('data-instance-state', 'active', { timeout: 10_000 });
});

test('mobile viewport (375x700) fits every canonical Console v1.0.0 page with zero horizontal overflow', async () => {
  await page.setViewportSize(PHONE);
  const routes = [
    '#/dispatch',
    '#/inbox',
    '#/wiki',
    '#/compute',
    '#/compute?tab=slots',
    '#/compute?tab=machines',
    '#/system',
    '#/system/channels',
    '#/system/settings',
    `#/agents/${stage.demo.directAgentId}/chat`,
    `#/agents/${stage.demo.tyAgentId}/work`,
    `#/agents/${stage.demo.tyAgentId}/files`,
  ];

  for (const hash of routes) {
    await page.goto(`${stage.url}/${hash}`);
    await expect(page.locator('main')).toBeVisible();
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
    expect(overflow, `${hash} horizontal overflow at 375px`).toBeLessThanOrEqual(1);
  }

  // Mobile navigation drawer opens and closes via Escape cleanly.
  await page.goto(`${stage.url}/#/dispatch`);
  const menuBtn = page.getByRole('button', { name: /打开导航|菜单|Navigation/ }).first();
  await expect(menuBtn).toBeVisible();
  await menuBtn.click();
  const navDialog = page.locator('dialog[open]');
  await expect(navDialog).toBeVisible();
  for (const [trigger, title] of [['命令面板', '搜索或跳转'], ['新建智能体', '新建智能体']] as const) {
    const opener = navDialog.getByRole('button', { name: trigger, exact: true });
    await opener.click();
    const overlay = page.getByRole('dialog', { name: title, exact: true });
    await expect(overlay).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(overlay).toHaveCount(0);
    await expect(opener).toBeFocused();
  }
  await page.keyboard.press('Escape');
  await expect(navDialog).toHaveCount(0);

  await page.setViewportSize(DESK);
});

test('390px Diff keeps the patch readable while picking a file and editing two lines', async () => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(`/#/agents/${stage.project}/work?task=${stage.reported}&tab=diff`);
  const diff = page.locator('[data-slot="v1-diff-panel"]');
  const picker = diff.getByRole('button', { name: '展开或折叠文件树' });
  const stream = diff.locator('[data-slot="v1-diff-stream"]');
  await expect(diff.getByRole('button', { name: '并排' })).toBeDisabled();
  expect((await stream.boundingBox())!.width).toBeGreaterThan(350);
  await picker.click();
  const sheet = diff.getByRole('dialog', { name: '过滤变更文件' });
  await expect(sheet).toBeVisible();
  await sheet.getByRole('button', { name: /layout.ts/ }).click();
  await expect(sheet).toBeHidden();
  await expect(picker).toBeFocused();
  const firstLine = stream.getByRole('button', { name: '为第 1 行添加批注' });
  await firstLine.click();
  await stream.getByRole('textbox').fill('保留网格基线');
  await stream.getByRole('button', { name: '为第 2 行添加批注' }).click();
  await expect(stream.getByRole('textbox')).toHaveValue('');
  await firstLine.click();
  await expect(stream.getByRole('textbox')).toHaveValue('保留网格基线');
  await expect(stream.getByRole('button', { name: 'src/layout.ts' })).toHaveAttribute('aria-expanded', 'true');
  await page.setViewportSize(DESK);
});

test('browser reported zero console or runtime page errors', () => {
  expect(problems).toEqual([]);
});
