// The Wiki workspace's wide-screen pass, for looking at the cleaned Knowledge page on the browser
// this machine actually has. Not an assertion suite: with `TYCHO_WIKI_SHOTS=<directory>` set it
// opens the real console on the real stage service in the installed Edge (none is downloaded, and
// without Edge the run says so) and writes the wiki workspace at the sizes the design brief asks
// for. Every other page's picture is `smoke.spec.ts`'s `TYCHO_E2E_SHOTS`.
//
// One answer is the spec's own: the stage's Wiki vault is a single hand-made commit
// (tests/composer-seed.ts) and the ledger's commit index is written by the write path rather than
// rebuilt from Git history, so a fresh stage holds fewer entries than this pass needs to show the
// feed. `GET /api/wiki/vaults/:id/commits` is therefore answered with three representative rows —
// and the run prints whether it had to. Everything else in the picture (login, vault, pages, the
// reader, the grants, the chrome) is the service's own answer.
import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { mkdirSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { expect, test, type Browser, type Page } from '@playwright/test';

const SHOTS = process.env.TYCHO_WIKI_SHOTS ?? null;
const DESKTOP = { width: 1440, height: 900 };
const WIDE = { width: 1920, height: 1080 };
const REPO = fileURLToPath(new URL('../..', import.meta.url));

interface Stage {
  url: string;
  project: string;
  login: string;
}

interface WikiAnswer {
  vaults: { id: string; name: string }[];
  projects: { id: string; name: string }[];
}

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

// Shut the page up before the picture: the CJK webfont is bundled but still arrives after first
// paint, and a shot taken mid-swap would read as a layout that never ships. Motion is off for the
// whole pass (`prefers-reduced-motion`, which the console honours by killing animation and
// transition), so a pulsing dot cannot land mid-breath in the file.
async function settle(): Promise<void> {
  await page.evaluate(() => document.fonts.ready.then(() => undefined));
  await page.evaluate(() => new Promise((resolve) => {
    requestAnimationFrame(() => requestAnimationFrame(() => resolve(null)));
  }));
}

async function shoot(name: string, size: { width: number; height: number }): Promise<void> {
  await page.setViewportSize(size);
  await settle();
  await page.screenshot({ path: `${SHOTS}/${name}-${size.width}x${size.height}.png` });
}

test.beforeAll(async ({ playwright }) => {
  if (SHOTS === null) return;
  mkdirSync(SHOTS, { recursive: true });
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
  page = await browser.newPage({ baseURL: stage.url, viewport: DESKTOP });
  page.on('console', (message) => { if (message.type() === 'error') problems.push(message.text()); });
  page.on('pageerror', (error) => problems.push(String(error)));
  await page.goto(stage.login);
  await page.getByRole('button', { name: '进入' }).click();
  await expect(page.getByRole('heading', { level: 1, name: '派发态势' })).toBeVisible();
});

test.afterAll(async () => {
  await browser?.close();
  if (!service || service.exitCode !== null) return;
  service.stdin!.end();
  await Promise.race([once(service, 'exit'), new Promise((resolve) => setTimeout(resolve, 15_000))]);
  if (service.exitCode === null) service.kill();
});

test('the wiki workspace is pictured wide', async () => {
  test.skip(SHOTS === null, '没有要截图（TYCHO_WIKI_SHOTS 没有设置）');

  await page.goto('/#/wiki');
  await expect(page.getByRole('tablist', { name: '记忆库工作区标签' }).getByRole('tab', { name: '变更审计' })).toBeVisible();
  await page.emulateMedia({ reducedMotion: 'reduce' });

  // What the service says the vault and its projects are: the feed's rows are named with the same
  // project names, so a room in the picture reads as the project rather than as an id.
  const real = await page.request.get('/api/wiki');
  const wiki = (await real.json()) as WikiAnswer;
  const vault = wiki.vaults[0]!;
  if (wiki.vaults.length > 1) await page.getByRole('combobox', { name: '切换记忆库' }).selectOption(vault.id);
  const project = wiki.projects.find((entry) => entry.id === stage.project) ?? wiki.projects[0];
  const room = project ? `projects/${project.id}` : 'projects';

  const commits = { commits: [
    {
      vault_id: vault.id, commit_sha: 'b41d0c2f7e8a9503126bd4c7f0a1e2538d9c6b47', parent_sha: '7c9f1a03d5b28e64a0f312bc9e7d48052a6c3f19',
      at: '2026-12-01T09:12:00Z', actor_ref: 'router', origin: 'tool', operation_key: 'tool-01M9ZN4T',
      reverts_sha: null, summary: 'wiki(write): 试跑的接口约定与新发布窗口', paths: [`${room}/console-api.md`, 'global/release-window.md'],
    },
    {
      vault_id: vault.id, commit_sha: '7c9f1a03d5b28e64a0f312bc9e7d48052a6c3f19', parent_sha: '3d21a0f4b6c5e82710a9d3f5b8c74e0216af9d3b',
      at: '2026-12-01T08:40:00Z', actor_ref: 'owner', origin: 'console', operation_key: null,
      reverts_sha: null, summary: 'wiki(write): 发布窗口改到每个工作日的 10:00', paths: ['global/release-window.md'],
    },
    {
      vault_id: vault.id, commit_sha: '3d21a0f4b6c5e82710a9d3f5b8c74e0216af9d3b', parent_sha: '9e6b2c81f4a70d35c8b1e0a7d2f4938b6c05a7e1',
      at: '2026-11-30T17:05:00Z', actor_ref: 'owner', origin: 'cli', operation_key: null,
      reverts_sha: 'c1f7e30a9b64d2850f3ea71c95b6d0428e7a0c31', summary: 'wiki(revert): 回退 c1f7e30a', paths: ['docs/deploy.md'],
    },
  ], next_cursor: null };
  const count = await page.request.get(`/api/wiki/vaults/${vault.id}/commits?limit=25`);
  const realCount = count.ok() ? ((await count.json()) as { commits?: unknown[] }).commits?.length ?? 0 : 0;
  if (realCount < commits.commits.length) {
    await page.route(`**/api/wiki/vaults/${vault.id}/commits*`, (route) => route.fulfill({ json: commits }));
  }
  console.log(`wiki shots: the ledger held ${realCount} commit(s); the feed shows ${commits.commits.length}`);

  // The change log is the surface this pass exists for: it must show real rows and a revert each.
  // Both required pictures are taken here, at the desk's width and at the wide one: this is the
  // cleaned workspace's own new surface, and it is the one that has to earn the 1920 window.
  await page.getByRole('tab', { name: '变更审计' }).click();
  await expect(page.getByText('wiki(write): 试跑的接口约定与新发布窗口')).toBeVisible();
  await expect(page.getByRole('button', { name: '回滚此提交' })).toHaveCount(3);
  await shoot('wiki-workspace', DESKTOP);
  await shoot('wiki-workspace', WIDE);

  // The reader, where the tree, the article and the in-page outline share the width.
  await page.getByRole('tab', { name: '文档阅读' }).click();
  await expect(page.getByLabel('检索记忆库页面')).toBeVisible();
  await shoot('wiki-docs', DESKTOP);
  await shoot('wiki-docs', WIDE);

  // The grants, where the write prefixes are shown and edited, and the vault's default visibility
  // waits folded away.
  await page.getByRole('tab', { name: '访问与授权' }).click();
  await expect(page.getByRole('heading', { name: '智能体读写授权' })).toBeVisible();
  await shoot('wiki-access', DESKTOP);

  expect(problems, `控制台报错：${problems.join('\n')}`).toEqual([]);
});
