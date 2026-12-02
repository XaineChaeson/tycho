// The chat box's `/` and `@` menus in a real browser, on the real service and the built console
// (tests/console-stage.ts, as the smoke suite uses it): the skill menu, the grouped context
// menu, the chips a pick leaves in the box, and the badges the sent message shows. It also
// writes the pictures the task's evidence needs — light Chinese at a desk's width, and dark
// English at a phone's — to TYCHO_COMPOSER_SHOTS when that is set.
//
// Run it with `npm run e2e -- composer-refs` from `console/` (the build comes first).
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
  // What the stage managed to seed; the Wiki group needs `git`, so the spec is told rather than
  // assuming.
  composer?: { wiki: boolean; wikiProblem?: string };
}

const REPO = fileURLToPath(new URL('../..', import.meta.url));
const DESK = { width: 1280, height: 800 };
const PHONE = { width: 375, height: 700 };
const SHOTS = process.env.TYCHO_COMPOSER_SHOTS ?? fileURLToPath(new URL('.results/composer-refs', import.meta.url));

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

// The composer's own text box. Named by its placeholder, which is translated, so the picture at
// a phone's width in English finds it the same way the Chinese one does.
const composer = (): ReturnType<Page['locator']> => page.locator('[data-slot="composer-box"] textarea');

async function shot(name: string): Promise<void> {
  mkdirSync(SHOTS, { recursive: true });
  await page.screenshot({ path: `${SHOTS}/${name}.png`, fullPage: false });
  await expect(page.getByRole('main')).toBeVisible();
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
});

test.afterAll(async () => {
  await browser?.close();
  if (!service || service.exitCode !== null) return;
  service.stdin!.end();
  await Promise.race([once(service, 'exit'), new Promise((resolve) => setTimeout(resolve, 15_000))]);
  if (service.exitCode === null) service.kill();
});

test('a project conversation offers its skills with `/` and its context with `@`, and what is picked reaches the message', async () => {
  await page.goto('/');
  await expect(page).toHaveURL(/\/login$/);
  await page.goto(stage.login);
  await page.locator('#enter button').click();
  await expect(page).toHaveURL(`${stage.url}/`);

  await page.goto(`/#/projects/${stage.project}`);
  const box = composer();
  await expect(box).toBeVisible();

  // --- `/`: every skill this project can use, global first, browsable past the fold.
  await box.click();
  await box.type('/');
  const skills = page.getByRole('listbox', { name: '引用' });
  await expect(skills).toBeVisible();
  const expectedSkills = 2 + COMPOSER_FIXTURE.extraSkills;
  // The skills group holds every skill; the two quick commands follow it.
  const skillGroup = skills.getByRole('group', { name: '技能' });
  await expect(skillGroup.getByRole('option')).toHaveCount(expectedSkills);
  await expect(skillGroup.getByRole('option', { name: new RegExp(COMPOSER_FIXTURE.globalSkill) })).toBeVisible();
  await expect(skillGroup.getByRole('option', { name: new RegExp(COMPOSER_FIXTURE.projectSkill) })).toBeVisible();
  // The last one is reachable by keyboard and scrolled into sight: the list is browsed, not cut
  // off at a handful with no way past them.
  const last = skillGroup.getByRole('option', { name: new RegExp(`${COMPOSER_FIXTURE.skillPrefix} 08`) });
  await expect(last).toHaveCount(1);
  for (let step = 1; step < expectedSkills; step += 1) await box.press('ArrowDown');
  await expect(last).toBeInViewport();
  await expect(box).toHaveAttribute('aria-activedescendant', new RegExp(`${await last.getAttribute('id')}$`));
  await shot('01-slash-skills-light-zh-desk');

  // Typing narrows it down; the listbox is the same one.
  await box.fill('/视觉');
  await expect(skills.getByRole('option', { name: new RegExp(COMPOSER_FIXTURE.projectSkill) })).toBeVisible();
  await expect(skills.getByRole('option', { name: new RegExp(COMPOSER_FIXTURE.globalSkill) })).toHaveCount(0);

  // Enter picks the highlighted skill into a chip and does not send.
  await box.press('Enter');
  await expect(page.getByRole('list', { name: '本条消息的引用' })).toContainText(COMPOSER_FIXTURE.projectSkill);
  await expect(box).toHaveValue('');

  // --- `@`: knowledge, Wiki pages, project files, tasks, machines and pools, grouped.
  await box.type('@');
  const context = page.getByRole('listbox', { name: '引用' });
  await expect(context.getByRole('group', { name: '知识' })).toBeVisible();
  await expect(context.getByRole('group', { name: '任务' })).toBeVisible();
  await expect(context.getByRole('group', { name: '机器' })).toBeVisible();
  await expect(context.getByRole('group', { name: '算力池' })).toBeVisible();
  await expect(context.getByRole('group', { name: '项目文件' })).toBeVisible();
  await expect(context.getByRole('option', { name: new RegExp(COMPOSER_FIXTURE.globalKnowledge) })).toBeVisible();
  await expect(context.getByRole('option', { name: /发布新控制台/ }).first()).toBeVisible();
  await expect(context.getByRole('option', { name: /h1/ }).first()).toBeVisible();
  await shot('02-at-context-light-zh-desk');

  // A category prefix leaves one group; a Chinese keyword narrows the whole catalogue.
  await box.fill('@task 整理');
  await expect(context.getByRole('group', { name: '任务' }).getByRole('option', { name: /整理设计变量/ }).first()).toBeVisible();
  await expect(context.getByRole('group', { name: '机器' })).toHaveCount(0);
  await box.press('Enter');
  await expect(page.getByRole('list', { name: '本条消息的引用' })).toContainText('整理设计变量');

  await box.type(`@${COMPOSER_FIXTURE.globalKnowledge}`);
  await context.getByRole('option', { name: new RegExp(COMPOSER_FIXTURE.globalKnowledge) }).click();
  await expect(page.getByRole('list', { name: '本条消息的引用' })).toContainText(COMPOSER_FIXTURE.globalKnowledge);

  // A page of the Domain Wiki this project is granted, by its own prefix.
  if (stage.composer?.wiki === true) {
    await box.type('@wiki');
    await expect(context.getByRole('group', { name: 'Wiki 页面' })).toBeVisible();
    await shot('07-at-wiki-light-zh-desk');
    await context.getByRole('option', { name: new RegExp(COMPOSER_FIXTURE.wikiPage) }).click();
    await expect(page.getByRole('list', { name: '本条消息的引用' })).toContainText(COMPOSER_FIXTURE.wikiPage);
  } else {
    // Said, not swallowed: no `git` on the host means no vault could be indexed.
    test.info().annotations.push({ type: 'composer-fixture', description: `no wiki: ${stage.composer?.wikiProblem ?? 'unknown'}` });
  }

  // The machine this project's rounds land on, by the group rather than by a name the fixture
  // happens to use.
  await box.type('@machine');
  await context.getByRole('group', { name: '机器' }).getByRole('option').first().click();
  await expect(page.getByRole('list', { name: '本条消息的引用' })).toContainText('h1');

  await box.type('@pool');
  await context.getByRole('group', { name: '算力池' }).getByRole('option').first().click();
  await expect(page.getByRole('list', { name: '本条消息的引用' })).toContainText(COMPOSER_FIXTURE.pool);

  // A file picked with `@` becomes an attachment, the same thing the paperclip makes: it shows
  // in the attachment row, not among the references.
  await box.type(`@${COMPOSER_FIXTURE.docFile}`);
  await context.getByRole('option', { name: new RegExp(COMPOSER_FIXTURE.docFile) }).click();
  await expect(page.getByRole('button', { name: `移除附件 ${COMPOSER_FIXTURE.docFile}` })).toBeVisible();
  await expect(page.getByRole('list', { name: '本条消息的引用' })).not.toContainText(COMPOSER_FIXTURE.docFile);

  // Backspace at the start of an empty box takes the last chip back.
  await expect(box).toHaveValue('');
  await box.press('Backspace');
  await expect(page.getByRole('list', { name: '本条消息的引用' })).not.toContainText(COMPOSER_FIXTURE.pool);

  // --- Send: what was picked rides with the message, and the bubble shows it as badges.
  await box.type('冒烟：这条消息引用了技能、知识、任务、机器与文件。');
  await expect(page.getByRole('list', { name: '本条消息的引用' })).toContainText(COMPOSER_FIXTURE.projectSkill);
  await shot('03-chips-light-zh-desk');
  const posted = page.waitForRequest((request) => request.method() === 'POST' && new URL(request.url()).pathname === '/api/messages');
  await box.press('Enter');
  const body = (await posted).postDataJSON() as { references?: { kind: string }[]; attachment_ids?: string[] };
  expect(body.references?.map((each) => each.kind).sort())
    .toEqual(stage.composer?.wiki === true ? ['knowledge', 'machine', 'skill', 'task', 'wiki'] : ['knowledge', 'machine', 'skill', 'task']);
  expect(body.attachment_ids).toHaveLength(1);
  const log = page.getByRole('log', { name: '对话' });
  const badges = log.getByRole('list', { name: '本条消息引用的东西' }).first();
  await expect(badges).toBeVisible();
  await expect(badges).toContainText(COMPOSER_FIXTURE.projectSkill);
  await shot('04-sent-badges-light-zh-desk');

  // Every badge goes to the thing it names, not to that page's top: a skill to its entry, a
  // Task to its page, a machine to that machine, and a Wiki page to its own vault and page.
  await expect(badges.getByRole('link', { name: new RegExp(COMPOSER_FIXTURE.projectSkill) })).toHaveAttribute('href', /\/knowledge\/entries\//);
  await expect(badges.getByRole('link', { name: new RegExp(COMPOSER_FIXTURE.globalKnowledge) })).toHaveAttribute('href', /\/knowledge\/entries\//);
  await expect(badges.getByRole('link', { name: /整理设计变量/ })).toHaveAttribute('href', /#\/task\//);
  await expect(badges.getByRole('link', { name: /h1/ })).toHaveAttribute('href', /#\/machines\?machine=h1/);
  if (stage.composer?.wiki === true) {
    await expect(badges.getByRole('link', { name: new RegExp(COMPOSER_FIXTURE.wikiPage) }))
      .toHaveAttribute('href', /#\/knowledge\?view=wiki&vault=[^&]+&page=docs%2Fdeploy/);
  }

  // --- The same menus at a phone's width, in English and in the dark.
  await page.emulateMedia({ colorScheme: 'dark' });
  await page.getByRole('button', { name: '切换语言' }).click();
  await page.getByRole('menuitem', { name: /English/ }).click();
  await expect(page.locator('html')).toHaveAttribute('lang', 'en');
  await page.setViewportSize(PHONE);
  await page.goto(`/#/projects/${stage.project}`);
  const narrow = composer();
  await expect(narrow).toBeVisible();
  await narrow.click();
  await narrow.type('/');
  await expect(page.getByRole('listbox', { name: 'References' })).toBeVisible();
  // Nothing sticks out sideways at this width.
  const sideways = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  expect(sideways).toBeLessThanOrEqual(1);
  await shot('05-slash-skills-dark-en-phone');
  await narrow.fill('@file');
  await expect(page.getByRole('listbox', { name: 'References' }).getByRole('option', { name: new RegExp(COMPOSER_FIXTURE.docFile) })).toBeVisible();
  await shot('06-at-files-dark-en-phone');
  await narrow.press('Escape');
  await expect(page.getByRole('listbox', { name: 'References' })).toHaveCount(0);

  expect(problems, `浏览器报错：${problems.join(' | ')}`).toEqual([]);
});
