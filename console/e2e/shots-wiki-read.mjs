// Pictures of the Wiki read/context decoupling for the owner to look at: the grant panel (the
// retired cross-room checkbox replaced by the three-line scope note) and the project's Context tab
// with "授权与写策略" open. Not a test: run by hand against the stage service,
// `node e2e/shots-wiki-read.mjs <directory>`.
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { chromium } from '@playwright/test';

const out = process.argv[2];
if (!out) throw new Error('usage: node e2e/shots-wiki-read.mjs <directory>');
const REPO = fileURLToPath(new URL('../..', import.meta.url));
// A machine that has synced a global skill natively and one that kept its own same-named directory,
// so the Context tab's native-sync labels are on screen rather than described.
const child = spawn(process.execPath, ['tests/console-stage.ts'], {
  cwd: REPO,
  stdio: ['pipe', 'pipe', 'inherit'],
  env: { ...process.env, TYCHO_SKILL_SCREENSHOTS: '1' },
});
let stage;
for await (const line of createInterface({ input: child.stdout })) if (line.startsWith('{')) { stage = JSON.parse(line); break; }
const browser = await chromium.launch({ channel: 'msedge' });
try {
  const page = await browser.newPage({
    baseURL: stage.url,
    // Tall enough for the whole grant panel — the tab bar, the existing grant, the form and the
    // scope note — with the tab bar it belongs to still in frame.
    viewport: { width: 1440, height: 1100 },
    deviceScaleFactor: 2,
    colorScheme: 'light',
  });
  // The owner reads these in the light theme, which is a stored choice rather than a media query.
  await page.addInitScript(() => localStorage.setItem('tycho.theme', 'light'));
  await page.goto(stage.login);
  await page.getByRole('button', { name: '进入' }).click();
  await page.getByRole('heading', { level: 1, name: '总览' }).waitFor();

  // 1. 知识库 › 访问与授权 at 1440: the grant panel, where the switch used to be.
  await page.goto('/#/wiki');
  await page.getByRole('navigation', { name: '知识库工作区视图' }).getByRole('button', { name: /访问与授权/ }).click();
  const grants = page.getByRole('region', { name: '项目读取与提案授权' });
  await grants.getByText('这份授权管什么').waitFor();
  // The tab bar with 访问与授权 active is part of the picture; the panel must not start above it.
  await page.getByRole('navigation', { name: '知识库工作区视图' }).scrollIntoViewIfNeeded();
  await page.screenshot({ path: `${out}/wiki-grants-1440-light.png` });

  // 2. 项目 › 上下文 at 1920: the summary band, the pages, 授权与写策略 open, and the skills with
  // their native-sync labels — the whole page, because the question is whether its hierarchy holds.
  // A page of its own at 1 device pixel per CSS pixel, so a full-page picture stays a readable size.
  const wide = await browser.newPage({
    baseURL: stage.url,
    // Tall as well as wide: the console shell scrolls inside the page, so a full-page capture would
    // stop at the fold. The whole Context tab — summary band, pages, 授权与写策略 and the skills with
    // their native-sync labels — is one viewport instead.
    viewport: { width: 1920, height: 2400 },
    deviceScaleFactor: 1,
    colorScheme: 'light',
    storageState: await page.context().storageState(),
  });
  await wide.addInitScript(() => localStorage.setItem('tycho.theme', 'light'));
  await wide.goto(`/#/projects/${stage.project}/collaboration`);
  await wide.getByRole('heading', { name: '生效技能', exact: true }).waitFor();
  await wide.locator('summary').filter({ hasText: '授权与写策略' }).first().click();
  await wide.getByText('按需读取范围').first().waitFor();
  await wide.screenshot({ path: `${out}/project-context-policy-1920-light.png` });
} finally {
  await browser.close();
  child.stdin.end();
  await Promise.race([once(child, 'exit'), new Promise((resolve) => setTimeout(resolve, 15_000))]);
}
