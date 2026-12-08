// Console v1.0.0 Real-Browser Live-Sync E2E Gate (Chromium / Edge):
// Boots the real Node 24 Tycho service (`tests/console-stage.ts`) serving the production
// `console/dist` bundle, signs in through the real one-time link, verifies default `/` lands
// directly in `V1Shell` (`#/dispatch`, permanent `data-ui="v1"`, zero classic/preview switcher),
// verifies adaptive 1–2 level Agent sidebar tree, bookmark compatibility redirects, Wave 3B
// compute-pool sleep/wake/reconcile controls (`#/compute?tab=machines`), real setting persistence
// across reload, live SSE synchronization without page reload, and tool exit-1 semantics in the
// Dispatch Inspector — all with zero console/page errors.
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
      problems.push(text);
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

test('Console v1.0.0 default `/` sign-in, canonical & compat routes, Wave 3B controls, settings persistence, and live SSE sync', async () => {
  // 1. Auth gate redirects unauthenticated visits to /login, then one-time link signs in directly to V1Shell (`#/dispatch`).
  await page.goto('/');
  await expect(page).toHaveURL(/\/login$/);
  await page.goto(stage.login);
  await page.locator('#enter button').click();
  await expect(page).toHaveURL(/#\/dispatch$/);
  await expect(page.locator('html')).toHaveAttribute('data-ui', 'v1');
  await expect(page.getByRole('button', { name: /经典版|体验新版|Classic|Try v1/i })).toHaveCount(0);
  await expect(page.getByRole('link', { name: /经典版|体验新版|Classic|Try v1/i })).toHaveCount(0);

  // Adaptive 1-2 level sidebar tree: single-level `养生小天才` (flat) + two-level `ty` & `cluster` (nested).
  const agentsNav = page.getByRole('navigation', { name: '智能体' });
  await expect(agentsNav.locator('[data-agent-tree="flat"]', { hasText: '养生小天才' })).toBeVisible();
  const tyGroup = agentsNav.locator(`[data-v1-agent-group="${stage.demo.tyAgentId}"]`);
  await expect(tyGroup).toHaveAttribute('data-agent-tree', 'nested');
  await expect(tyGroup.getByRole('link', { name: /前端架构/ })).toBeVisible();

  // 2. Navigate across canonical Console v1.0.0 views & compatibility redirects.
  for (const hash of [
    '#/inbox',
    '#/wiki',
    '#/compute',
    '#/compute?tab=slots',
    '#/compute?tab=machines',
    '#/system',
    '#/system/channels',
    '#/system/settings',
    `#/agents/${stage.project}/chat`,
    `#/agents/${stage.project}/work`,
    `#/agents/${stage.project}/files`,
    `#/agents/${stage.project}/wiki`,
    `#/agents/${stage.project}/settings`,
    '#/dispatch',
  ]) {
    await page.goto(`${stage.url}/${hash}`);
    await expect(page.locator('main')).toBeVisible();
  }

  // Compatibility redirects preserve query parameters transparently.
  await page.goto(`${stage.url}/#/v1/compute?tab=machines`);
  await expect(page).toHaveURL(/#\/compute\?tab=machines$/);
  await page.goto(`${stage.url}/#/projects/${stage.demo.tyAgentId}?lead=${stage.demo.tyFrontendLeadId}`);
  await expect(page).toHaveURL(new RegExp(`#/agents/${stage.demo.tyAgentId}/chat\\?lead=${stage.demo.tyFrontendLeadId}$`));
  await page.goto(`${stage.url}/#/machines`);
  await expect(page).toHaveURL(/#\/compute\?tab=machines$/);

  // 3. Wave 3B Compute Pool sleep / wake / reconcile controls on `#/compute?tab=machines`.
  const poolPanel = page.locator('[data-pool-compute="gpu-elastic"]');
  await expect(poolPanel).toBeVisible();
  await expect(poolPanel).toContainText('cluster-api');
  await expect(poolPanel).not.toContainText('vault:stage-gpu-token');
  await expect(poolPanel).not.toContainText('01M9STAGEWAKEUNKNOWN000001');

  // Active instance `gpu-worker-01` shows inline idle_too_short park gate & 409 PARK_BLOCKED refusal inside `<dialog>`.
  const worker01 = poolPanel.locator('[data-compute-instance="gpu-worker-01"]');
  await expect(worker01.locator('[data-park-blocks="gpu-worker-01"]')).toBeVisible();
  await worker01.getByRole('button', { name: '休眠' }).click();
  const parkDialog = page.locator('dialog[open]');
  await expect(parkDialog).toBeVisible();
  await expect(parkDialog.getByRole('button', { name: '取消' })).toBeFocused();
  expectingParkConflict = true;
  await parkDialog.getByRole('button', { name: '确认休眠' }).click();
  await expect(parkDialog.getByRole('alert')).toContainText('休眠已被安全门禁拒绝');
  expectingParkConflict = false;
  await parkDialog.getByRole('button', { name: '取消' }).click();
  await expect(parkDialog).toHaveCount(0);

  // Parked instance `gpu-worker-02` wakes cleanly to `active`.
  const worker02 = poolPanel.locator('[data-compute-instance="gpu-worker-02"]');
  await expect(worker02).toHaveAttribute('data-instance-state', 'parked');
  await worker02.getByRole('button', { name: '唤醒' }).click();
  const wakeDialog = page.locator('dialog[open]');
  await expect(wakeDialog).toBeVisible();
  await wakeDialog.getByRole('button', { name: '确认唤醒' }).click();
  await expect(wakeDialog).toHaveCount(0);
  await expect(worker02).toHaveAttribute('data-instance-state', 'active', { timeout: 10_000 });

  // Instance `gpu-worker-03` with unconfirmed open wake op shows open op (`待核实`) and reconciles cleanly to `active`.
  const worker03 = poolPanel.locator('[data-compute-instance="gpu-worker-03"]');
  const openOps = poolPanel.locator('[data-slot="v1-pool-open-ops"]');
  await expect(openOps).toContainText('gpu-worker-03');
  await expect(openOps).toContainText('待核实');
  await worker03.getByRole('button', { name: '核实状态' }).click();
  const reconcileDialog = page.locator('dialog[open]');
  await expect(reconcileDialog).toBeVisible();
  await reconcileDialog.getByRole('button', { name: '立即核实' }).click();
  await expect(reconcileDialog).toHaveCount(0);
  await expect(worker03).toHaveAttribute('data-instance-state', 'active', { timeout: 10_000 });

  // 4. Real setting persistence across reload (`#/settings/quota.warnPercent` -> `#/system/settings?setting=quota.warnPercent`).
  await page.goto(`${stage.url}/#/settings/quota.warnPercent`);
  await expect(page).toHaveURL(/#\/system\/settings\?setting=quota\.warnPercent$/);
  const settingRow = page.locator('[id="setting-quota.warnPercent"]');
  await expect(settingRow).toBeVisible();
  const warnInput = settingRow.getByRole('spinbutton', { name: '低余量自动切流阈值' });
  await warnInput.fill('75');
  await settingRow.getByRole('button', { name: '保存' }).click();
  await expect(settingRow.getByRole('button', { name: '保存' })).toHaveCount(0);
  await page.reload();
  await expect(page.locator('[id="setting-quota.warnPercent"]').getByRole('spinbutton', { name: '低余量自动切流阈值' })).toHaveValue('75');

  // 5. Live SSE synchronization without page reload: open Trigger drawer on Agent Timeline and create a trigger behind the scenes.
  await page.goto(`${stage.url}/#/agents/${stage.project}/work?view=timeline`);
  await expect(page.locator('main')).toBeVisible();
  await page.getByRole('button', { name: '管理触发器' }).first().click();
  const drawer = page.getByRole('dialog');
  await expect(drawer).toBeVisible();
  const created = await page.evaluate(async (projectId) => {
    const res = await fetch(`/api/projects/${encodeURIComponent(projectId)}/triggers`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'E2E Live Sync Trigger',
        source: 'schedule',
        schedule: { kind: 'every', every_ms: 3_600_000, anchor: '2026-12-02T00:00:00Z' },
        instruction: 'verify live sse refresh',
      }),
    });
    return { status: res.status, text: await res.text() };
  }, stage.project);
  expect(created.status, created.text).toBe(201);
  await expect(drawer).toContainText('E2E Live Sync Trigger', { timeout: 10_000 });
  await page.keyboard.press('Escape');

  // 6. Exercise both meanings of exit 1 (neutral search miss vs failed test) in the Dispatch Inspector via `#/task/:running`.
  await page.route('**/api/runs/*/events*', (route) => route.fulfill({
    json: {
      loaded: true,
      first_index: 0,
      events: ['rg legacyFlag src', 'npm test'].flatMap((command, i) => [
        { kind: 'tool.start', id: String(i), category: 'run', name: 'Bash', title: command, input: command },
        { kind: 'tool.end', id: String(i), exitCode: 1, isError: false },
      ]),
    },
  }));
  await page.goto(`${stage.url}/#/task/${stage.running}`);
  await expect(page).toHaveURL(new RegExp(`#/dispatch\\?task=${stage.running}$`));
  const negative = page.locator('[data-tool][data-status="negative"]');
  const failed = page.locator('[data-tool][data-status="failed"]');
  await expect(negative).toContainText(/退出码 1|exit 1/);
  await expect(failed).toContainText('npm test');
  await expect(negative.locator('.text-destructive')).toHaveCount(0);
  await expect(failed.locator('summary .text-destructive')).toBeVisible();

  expect(problems, `unexpected browser console/page errors: ${problems.join('; ')}`).toEqual([]);
});
