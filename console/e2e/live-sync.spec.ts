// Wave 4 Real-Browser Live-Sync E2E Gate (Chromium / Edge):
// Boots the real Node 24 Tycho service (`tests/console-stage.ts`) serving the production
// `console/dist` bundle, signs in through the real one-time link, visits Overview, Project,
// Triggers, Accounts, and Machines with zero console/page errors, and verifies live SSE
// synchronization when a project/task state changes behind the scenes without page reload.
// Also saves an executor default through the real settings controls and verifies it survives reload.
import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { expect, test, type Browser, type Page } from '@playwright/test';

interface Stage {
  url: string;
  project: string;
  login: string;
  work: string;
  reported: string;
  running: string;
  long: string;
}

const REPO = fileURLToPath(new URL('../..', import.meta.url));
const DESK = { width: 1280, height: 800 };

let service: ChildProcess | undefined;
let stage: Stage;
let browser: Browser | undefined;
let page: Page;
const problems: string[] = [];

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
    if (message.type() === 'error') problems.push(message.text());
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

test('real browser sign-in, core route navigation, and live SSE cross-view sync with zero runtime errors', async () => {
  // 1. Auth gate redirects unauthenticated visits to /login, then one-time link signs in.
  await page.goto('/');
  await expect(page).toHaveURL(/\/login$/);
  await page.goto(stage.login);
  await page.locator('#enter button').click();
  await expect(page).toHaveURL(`${stage.url}/`);
  await expect(page.getByRole('heading', { level: 1 })).toBeVisible();

  // 2. Navigate across core console views served from real production dist + live API.
  for (const hash of [
    `#/projects/${stage.project}`,
    `#/projects/${stage.project}/work`,
    `#/projects/${stage.project}/triggers`,
    '#/accounts',
    '#/machines',
    '#/decisions',
    '#/usage',
    '#/',
  ]) {
    await page.goto(`${stage.url}/${hash}`);
    await expect(page.locator('main')).toBeVisible();
  }

  await page.goto(`${stage.url}/#/settings/tier.default.codex.standard`);
  const defaultTier = page.locator('[id="setting-tier.default.codex.standard"]');
  const model = defaultTier.getByLabel('模型', { exact: true });
  const effort = defaultTier.getByRole('combobox', { name: '推理强度', exact: true });
  await expect(model).toBeVisible();
  await expect(effort).toBeVisible();
  await model.fill('tier-e2e');
  await effort.selectOption('high');
  await defaultTier.getByRole('button', { name: '保存', exact: true }).click();
  await expect(defaultTier.getByRole('status')).toHaveText('已保存');
  await page.reload();
  await expect(model).toHaveValue('tier-e2e');
  await expect(effort).toHaveValue('high');
  await page.screenshot({ path: test.info().outputPath('executor-defaults.png') });

  // 3. Live SSE synchronization test: while viewing the Triggers page, create a new trigger
  //    behind the scenes via the authenticated API and assert the open DOM updates live via
  //    SSE `changed` -> QueryClient invalidation without reloading the page.
  await page.goto(`${stage.url}/#/projects/${stage.project}/triggers`);
  await expect(page.locator('main')).toBeVisible();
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

  await expect(page.locator('main')).toContainText('E2E Live Sync Trigger', { timeout: 10_000 });

  // Freeze the display events to exercise both meanings of exit 1 on the real task page.
  await page.route('**/api/runs/*/events*', route => route.fulfill({ json: {
    loaded: true, first_index: 0, events: ['rg legacyFlag src', 'npm test'].flatMap((command, i) => [
      { kind: 'tool.start', id: String(i), category: 'run', name: 'Bash', title: command, input: command },
      { kind: 'tool.end', id: String(i), exitCode: 1, isError: false },
    ]),
  } }));
  await page.goto(`${stage.url}/#/task/${stage.running}`);
  const negative = page.locator('[data-tool][data-status="negative"]');
  const failed = page.locator('[data-tool][data-status="failed"]');
  await expect(negative).toContainText(/退出码 1|exit 1/);
  await expect(failed).toContainText('npm test');
  await expect(negative.locator('.text-destructive')).toHaveCount(0);
  await expect(failed.locator('summary .text-destructive')).toBeVisible();
  await negative.scrollIntoViewIfNeeded();
  await page.screenshot({ path: test.info().outputPath('timeline.png') });

  expect(problems, `unexpected browser console/page errors: ${problems.join('; ')}`).toEqual([]);
});
