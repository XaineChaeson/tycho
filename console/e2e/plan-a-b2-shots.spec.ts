// The knowledge base, the skills page, the chat box's `@` menu and a de-noised machines page, in
// a real browser on the real service and the built console (tests/console-stage.ts, as the smoke
// and composer specs use it). It writes the pictures the cutover's evidence needs to
// TYCHO_B2_SHOTS when that is set, and otherwise only asserts what those pictures show.
//
// Run it with `npm run e2e -- plan-a-b2-shots` from `console/` (the build comes first).
import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { mkdirSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { expect, test, type Browser, type Page } from '@playwright/test';
import { COMPOSER_FIXTURE } from '../../tests/composer-fixture.ts';

interface Stage {
  url: string;
  project: string;
  login: string;
  composer?: { wiki: boolean; wikiProblem?: string; perf: boolean };
}

const REPO = fileURLToPath(new URL('../..', import.meta.url));
const DESK = { width: 1440, height: 900 };
const SHOTS = process.env.TYCHO_B2_SHOTS ?? fileURLToPath(new URL('.results/plan-a-b2', import.meta.url));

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
  throw new Error(`预置服务没有起来（退出码 ${child.exitCode}）`);
}

async function shot(name: string): Promise<void> {
  mkdirSync(SHOTS, { recursive: true });
  await page.evaluate(() => document.fonts.ready.then(() => undefined));
  await page.screenshot({ path: `${SHOTS}/${name}.png`, fullPage: false });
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
  page.on('console', (message) => { if (message.type() === 'error') problems.push(message.text()); });
  page.on('pageerror', (error) => problems.push(String(error)));
  await page.goto('/');
  await expect(page).toHaveURL(/\/login$/);
  await page.goto(stage.login);
  await page.locator('#enter button').click();
  await expect(page).toHaveURL(`${stage.url}/`);
});

test.afterAll(async () => {
  await browser?.close();
  if (!service || service.exitCode !== null) return;
  service.stdin!.end();
  await Promise.race([once(service, 'exit'), new Promise((resolve) => setTimeout(resolve, 15_000))]);
  if (service.exitCode === null) service.kill();
});

test('the knowledge base shows its vault, its write policy and its page reader', async () => {
  test.skip(stage.composer?.wiki !== true, `no wiki on this host: ${stage.composer?.wikiProblem ?? 'unknown'}`);
  await page.goto('/#/wiki');

  // The vault the stage seeded, with the page the reader opens on.
  await expect(page.getByRole('heading', { name: COMPOSER_FIXTURE.wikiVault })).toBeVisible();
  await expect(page.getByRole('heading', { level: 3, name: /发布手册|发布窗口约定/ })).toBeVisible();
  // The reader says how the page is handed to a round: the seeded deploy page is resident.
  await expect(page.getByText('常驻', { exact: true }).first()).toBeVisible();

  // The write policy view: the default policy and the rules under it.
  await page.getByRole('button', { name: '写策略' }).click();
  await expect(page.getByRole('heading', { name: '目录写策略' })).toBeVisible();
  await expect(page.getByRole('radiogroup', { name: '默认策略' })).toBeVisible();
  await expect(page.getByRole('heading', { name: '最近提交变动流' })).toBeVisible();
  await shot('wiki-page');

  // The change stream is where a committed revision is reverted from; with nothing committed yet
  // the section says so rather than showing an empty table.
  await expect(page.getByText('还没有已落库的提交。')).toBeVisible();
});

test('the skills page manages the host directory and the machine-local skills', async () => {
  await page.goto('/#/skills');

  await expect(page.getByRole('heading', { name: '目录技能（host:）' })).toBeVisible();
  // The stage seeded two host directory skills; both are rows of the list.
  const list = page.getByRole('navigation', { name: '目录技能（host:）' });
  await expect(list.getByRole('button', { name: new RegExp(COMPOSER_FIXTURE.globalSkill) })).toBeVisible();
  await expect(list.getByRole('button', { name: new RegExp(COMPOSER_FIXTURE.projectSkill) })).toBeVisible();
  // The binding editor: whether it is dispatched, how it loads, and who may see it.
  await expect(page.getByRole('switch', { name: '参与 Tycho 派发注入' })).toBeVisible();
  await expect(page.getByRole('radiogroup', { name: '加载方式' })).toBeVisible();
  await expect(page.getByRole('radiogroup', { name: '作用域' })).toBeVisible();
  // The Git skill sources are their own section of the same page.
  await expect(page.getByRole('heading', { name: /技能源|Git 技能源|技能来源/ })).toBeVisible();
  await shot('skills-page');
});

test('the chat box offers its `@` groups with the knowledge-base loading badge', async () => {
  await page.goto(`/#/projects/${stage.project}`);
  const box = page.locator('[data-slot="composer-box"] textarea');
  await expect(box).toBeVisible();
  await box.click();
  await box.type('@');

  const menu = page.getByRole('listbox', { name: '引用' });
  await expect(menu).toBeVisible();
  // Five groups, the knowledge base first, and none of them the retired ledger knowledge one.
  const wikiGroup = menu.getByRole('group', { name: '知识 / Wiki' });
  await expect(wikiGroup).toBeVisible();
  await expect(menu.getByRole('group', { name: '项目文件' })).toBeVisible();
  await expect(menu.getByRole('group', { name: '任务' })).toBeVisible();
  await expect(menu.getByRole('group', { name: '机器' })).toBeVisible();
  await expect(menu.getByRole('group', { name: '算力池' })).toBeVisible();
  await expect(menu.getByRole('group', { name: '知识', exact: true })).toHaveCount(0);
  // The seeded deploy page is resident, so its row carries that badge: the menu tells a page that
  // rides whole from one that is read on demand.
  await expect(wikiGroup.getByRole('option', { name: /发布手册/ }).first()).toBeVisible();
  await expect(wikiGroup.getByText('常驻', { exact: true }).first()).toBeVisible();
  await shot('composer-at-menu');
});

test('the machines page carries no global-entry noise', async () => {
  await page.goto('/#/machines');
  await expect(page.getByRole('heading', { level: 1, name: '机器' })).toBeVisible();
  const main = page.getByRole('main');
  // The stage's own machine is there, with its executors.
  await expect(main.getByRole('region', { name: '机器 h1' })).toBeVisible();
  // Nothing of the retired executor global entry is left: no banner, no entry status line, no
  // occupancy warning.
  await expect(main.getByText(/全局常驻知识入口|全局知识入口|入口占用|非 Tycho 生成的内容/)).toHaveCount(0);
  await shot('machines-clean');
  expect(problems, `浏览器报错：${problems.join(' | ')}`).toEqual([]);
});
