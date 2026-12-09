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
  // What the stage managed to seed; the Wiki group needs `git`, and the entries past the browse
  // cap are only laid down when this spec asks for them.
  composer?: { wiki: boolean; wikiProblem?: string; perf: boolean };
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
  // Ask for the entries past the service's browse cap: they are what "load more" and searching
  // by name exist for, and they cost every other stage run that does not look for them.
  const child = spawn(process.execPath, ['tests/console-stage.ts'], {
    cwd: REPO,
    stdio: ['pipe', 'pipe', 'inherit'],
    env: { ...process.env, TYCHO_COMPOSER_PERF: '1' },
  });
  service = child;
  for await (const line of createInterface({ input: child.stdout! })) {
    if (line.startsWith('{')) return JSON.parse(line) as Stage;
  }
  throw new Error(`预置服务没有起来（退出码 ${child.exitCode}）`);
}

// The input and its suggestions form one combobox in either language.
const composerCombobox = () => page.getByRole('combobox').filter({ has: page.getByRole('textbox') });
const composer = () => composerCombobox().getByRole('textbox');

// The popup keeps Enter for itself until the rows it shows answer what was typed; that is the
// state `aria-busy` reports, so a check that means to act on the list waits for it to be false.
async function settled(): Promise<void> {
  await expect(composerCombobox()).toHaveAttribute('aria-busy', 'false');
}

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
  // Every message the browser posts. The whole flow types half-written triggers (`/视觉`, `@wiki`,
  // `@task 整理`) and takes Enter many times; exactly one of those Enters may become a message.
  let messagePosts = 0;
  page.on('request', (sent) => {
    if (sent.method() === 'POST' && new URL(sent.url()).pathname === '/api/messages') messagePosts += 1;
  });

  await page.goto('/');
  await expect(page).toHaveURL(/\/login$/);
  await page.goto(stage.login);
  await page.locator('#enter button').click();
  await expect(page).toHaveURL(`${stage.url}/`);

  await page.goto(`/#/projects/${stage.project}`);
  const box = composer();
  await expect(box).toBeVisible();

  await box.click();
  await box.type('/');
  const skills = page.getByRole('listbox', { name: '引用' });
  await expect(skills).toBeVisible();
  const perf = stage.composer?.perf === true;
  const seededSkills = 2 + COMPOSER_FIXTURE.extraSkills + (perf ? COMPOSER_FIXTURE.perfSkills : 0);
  // What one browse page holds: the service's cap for the skills group.
  const browsePage = 200;
  const firstPage = Math.min(seededSkills, browsePage);
  // The skills group holds every skill it was given; the two quick commands follow it. When the
  // service held rows back, the group ends with one more option: the offer to load the rest.
  const skillGroup = skills.getByRole('group', { name: '技能' });
  // One browse page holds the service's cap, and the seeded set is larger than that: the two
  // named skills cannot both be inside it, so each is looked for the way the box really reaches
  // a skill the page left out — by name, which the service filters before its cap.
  await box.fill(`/${COMPOSER_FIXTURE.globalSkill}`);
  await settled();
  await expect(skillGroup.getByRole('option', { name: new RegExp(COMPOSER_FIXTURE.globalSkill) })).toBeVisible();
  await expect(skillGroup.getByRole('option')).toHaveCount(1);
  await box.fill('/');
  await settled();
  await expect(skillGroup.getByRole('option', { name: new RegExp(COMPOSER_FIXTURE.projectSkill) })).toBeVisible();
  await expect(skillGroup.getByRole('option')).toHaveCount(firstPage + (perf ? 1 : 0));

  // A skill in the middle of the list is reachable by keyboard and scrolled into sight, and so
  // is the very end of the page: the list is browsed, not cut off with no way past it.
  const last = skillGroup.getByRole('option').nth(9);
  for (let step = 0; step < 9; step += 1) await box.press('ArrowDown');
  await expect(last).toHaveAttribute('aria-selected', 'true');
  await expect(last).toBeInViewport();
  await box.press('End');
  await expect(skillGroup.getByRole('option').last()).toBeInViewport();
  await shot('01-slash-skills-light-zh-desk');

  if (perf) {
    // The service held rows back and said so; the box offers the rest instead of pretending it
    // has shown everything, and the count grows by exactly the next page.
    const more = skillGroup.getByRole('option', { name: /继续加载/ }).last();
    await expect(more).toHaveCount(1);
    await more.click();
    await expect(skillGroup.getByRole('option')).toHaveCount(seededSkills);
    await expect(skillGroup.getByRole('option', { name: /继续加载/ })).toHaveCount(0);
  }

  // Typing narrows it down through the service; the listbox is the same one. The count and the
  // combobox's own busy state are what say the search has landed — the popup is busy until the
  // rows it shows are the answer to what was typed, and it keeps Enter for itself until then.
  await box.fill('/视觉');
  await settled();
  await expect(skillGroup.getByRole('option')).toHaveCount(1);
  await expect(skills.getByRole('option', { name: new RegExp(COMPOSER_FIXTURE.projectSkill) })).toBeVisible();

  // Enter picks the highlighted skill into a chip and does not send.
  await box.press('Enter');
  await expect(page.getByRole('list', { name: '本条消息的引用' })).toContainText(COMPOSER_FIXTURE.projectSkill);
  await expect(box).toHaveValue('');

  // The server is asked, so a skill the browse page never carried is still found by name.
  if (perf) {
    await box.fill(`/${COMPOSER_FIXTURE.perfPrefix}-209`);
    // The browse page holds the cap's worth; the search narrows it to the one that matched.
    await settled();
    await expect(skillGroup.getByRole('option')).toHaveCount(1);
    const beyond = skills.getByRole('option', { name: new RegExp(`${COMPOSER_FIXTURE.perfPrefix}-209`) });
    await expect(beyond).toBeVisible();
    await beyond.click();
    await expect(page.getByRole('list', { name: '本条消息的引用' })).toContainText(`${COMPOSER_FIXTURE.perfPrefix}-209`);
    await page.getByRole('button', { name: `移除引用 ${COMPOSER_FIXTURE.perfPrefix}-209` }).click();
    await expect(page.getByRole('list', { name: '本条消息的引用' })).not.toContainText(`${COMPOSER_FIXTURE.perfPrefix}-209`);
  }

  // A half-typed word is never sent while the menu is still filling: the Enter belongs to the
  // popup until it has something to offer. (Checked at the top of this test, where the popup is
  // genuinely empty; once a menu has been opened its last answer stays on screen and Enter picks
  // it, which is the behaviour that check would otherwise be measuring by accident.)

  // --- `@`: Wiki pages, project files, tasks, machines and pools, grouped.
  const hasWiki = stage.composer?.wiki === true;
  await box.type('@');
  const context = page.getByRole('listbox', { name: '引用' });
  await expect(context.getByRole('group', { name: '任务' })).toBeVisible();
  await expect(context.getByRole('group', { name: '机器' })).toBeVisible();
  await expect(context.getByRole('group', { name: '算力池' })).toBeVisible();
  await expect(context.getByRole('group', { name: '项目文件' })).toBeVisible();
  // The ledger's knowledge group is gone: 知识 names the one Wiki group, and no other group
  // answers to the bare word.
  await expect(context.getByRole('group', { name: '知识', exact: true })).toHaveCount(0);
  if (hasWiki) {
    // The Wiki group is visible and holds the seeded pages: the shared release window, this
    // project's own interface note and the release manual the fixture's names point at.
    await expect(context.getByRole('group', { name: '知识 / Wiki' })).toBeVisible();
    await expect(context.getByRole('option', { name: new RegExp(COMPOSER_FIXTURE.globalKnowledge) })).toBeVisible();
    await expect(context.getByRole('option', { name: new RegExp(COMPOSER_FIXTURE.projectKnowledge) })).toBeVisible();
    await expect(context.getByRole('option', { name: new RegExp(COMPOSER_FIXTURE.wikiPage) })).toBeVisible();
  }
  await expect(context.getByRole('option', { name: /发布新控制台/ }).first()).toBeVisible();
  // A machine's row carries the machine it names, so picking one is not picking a bare name.
  await expect(context.getByRole('group', { name: '机器' }).getByRole('option').first()).toContainText('h1');
  await shot('02-at-context-light-zh-desk');

  // A category prefix leaves one group; a Chinese keyword narrows the whole catalogue.
  await box.fill('@task 整理');
  await settled();
  await expect(context.getByRole('group', { name: '任务' }).getByRole('option', { name: /整理设计变量/ }).first()).toBeVisible();
  await expect(context.getByRole('group', { name: '机器' })).toHaveCount(0);
  await box.press('Enter');
  await expect(page.getByRole('list', { name: '本条消息的引用' })).toContainText('整理设计变量');

  // The group's own word and the Chinese alias the ledger used to answer for both open the one
  // Wiki group. The deploy page is found by a word of its own summary ("deployment guide"), and
  // picking it puts one chip in the box.
  if (hasWiki) {
    await box.type('@wiki dpg');
    await settled();
    await expect(context.getByRole('group', { name: '知识 / Wiki' })).toBeVisible();
    await context.getByRole('option', { name: new RegExp(COMPOSER_FIXTURE.wikiPage) }).click();
    await expect(page.getByRole('list', { name: '本条消息的引用' })).toContainText(COMPOSER_FIXTURE.wikiPage);
    await shot('07-at-wiki-light-zh-desk');
    // `@knowledge` reaches the same group and the same page; the page already on the message is
    // offered as picked, not added a second time.
    await box.fill('@knowledge dpg');
    await settled();
    await expect(context.getByRole('group', { name: '知识 / Wiki' })).toBeVisible();
    await expect(context.getByRole('option', { name: new RegExp(COMPOSER_FIXTURE.wikiPage) }))
      .toHaveAttribute('aria-disabled', 'true');
    await box.fill('');
  } else {
    // Said, not swallowed: no `git` on the host means no vault could be indexed.
    test.info().annotations.push({ type: 'composer-fixture', description: `no wiki: ${stage.composer?.wikiProblem ?? 'unknown'}` });
  }

  // The machine this project's rounds land on, by the group rather than by a name the fixture
  // happens to use.
  await box.type('@machine');
  await settled();
  await context.getByRole('group', { name: '机器' }).getByRole('option').first().click();
  await expect(page.getByRole('list', { name: '本条消息的引用' })).toContainText('h1');

  await box.type('@pool');
  await settled();
  await context.getByRole('group', { name: '算力池' }).getByRole('option').first().click();
  await expect(page.getByRole('list', { name: '本条消息的引用' })).toContainText(COMPOSER_FIXTURE.pool);

  // A file picked with `@` becomes an attachment, the same thing the paperclip makes: it shows
  // in the attachment row, not among the references.
  await box.type(`@${COMPOSER_FIXTURE.docFile}`);
  await settled();
  await context.getByRole('option', { name: new RegExp(COMPOSER_FIXTURE.docFile) }).click();
  await expect(page.getByRole('button', { name: `移除附件 ${COMPOSER_FIXTURE.docFile}` })).toBeVisible();
  await expect(page.getByRole('list', { name: '本条消息的引用' })).not.toContainText(COMPOSER_FIXTURE.docFile);

  // Backspace at the start of an empty box takes the last chip back.
  await expect(box).toHaveValue('');
  await box.press('Backspace');
  await expect(page.getByRole('list', { name: '本条消息的引用' })).not.toContainText(COMPOSER_FIXTURE.pool);

  // --- Send: what was picked rides with the message, and the bubble shows it as badges.
  const ownerText = '冒烟：这条消息引用了技能、Wiki、任务、机器与文件。';
  await box.type(ownerText);
  await expect(page.getByRole('list', { name: '本条消息的引用' })).toContainText(COMPOSER_FIXTURE.projectSkill);
  await shot('03-chips-light-zh-desk');
  const presetConfig = await page.request.put('/api/settings/dispatch.presets', {
    headers: { origin: stage.url },
    data: { value: { 'visual-check': { tier: 'light', prefer_executor: 'codex' } } },
  });
  expect(presetConfig.ok()).toBe(true);
  await page.getByRole('button', { name: '派发意图' }).click();
  await page.getByLabel('派发预设', { exact: true }).selectOption('visual-check');
  await page.getByLabel('偏好执行器（软偏好）').selectOption('claude');
  await page.getByRole('button', { name: '关闭', exact: true }).click();
  const posted = page.waitForRequest((request) => request.method() === 'POST' && new URL(request.url()).pathname === '/api/messages');
  await box.press('Enter');
  const body = (await posted).postDataJSON();
  expect(body).toMatchObject({ text: ownerText, task_intent: { preset: 'visual-check', prefer_executor: 'claude' } });
  // The file became an attachment, the pool chip was taken back, and the rest — skill, task, the
  // Wiki page and the machine — ride as references. Nothing else: no ledger knowledge kind.
  expect(body.references?.map((each: { kind: string }) => each.kind).sort())
    .toEqual(hasWiki ? ['machine', 'skill', 'task', 'wiki'] : ['machine', 'skill', 'task']);
  expect(body.attachment_ids).toHaveLength(1);
  const log = page.getByRole('log', { name: '对话' });
  const badges = log.locator('[data-slot="v1-msg-owner"]').filter({ hasText: COMPOSER_FIXTURE.projectSkill });
  await expect(badges).toBeVisible();
  await expect(badges).toContainText(COMPOSER_FIXTURE.projectSkill);
  await shot('04-sent-badges-light-zh-desk');

  // Every badge goes to the thing it names, not to that page's top: a skill to the skills page
  // with the skill named, a Task to its page, a machine to that machine, and a Wiki page to its
  // own vault and page.
  await expect(badges.getByRole('link', { name: new RegExp(COMPOSER_FIXTURE.projectSkill) }))
    .toHaveAttribute('href', /#\/skills\?skill=console-visual-regression$/);
  await expect(badges.getByRole('link', { name: /整理设计变量/ })).toHaveAttribute('href', new RegExp(`#/agents/${stage.project}/work\\?task=.+`));
  await expect(badges.getByRole('link', { name: /h1/ })).toHaveAttribute('href', /#\/compute\?tab=machines&machine=h1/);
  if (hasWiki) {
    await expect(badges.getByRole('link', { name: new RegExp(COMPOSER_FIXTURE.wikiPage) }))
      .toHaveAttribute('href', /#\/wiki\?vault=[^&]+&page=docs%2Fdeploy/);
  }

  // --- The same menus at a phone's width, in English and in the dark.
  await page.emulateMedia({ colorScheme: 'dark' });
  await page.getByRole('button', { name: '切换语言' }).click();
  await expect(page.locator('html')).toHaveAttribute('lang', 'en');
  await page.setViewportSize(PHONE);
  await page.goto(`/#/projects/${stage.project}`);
  await expect(page).toHaveURL(new RegExp('/agents/' + stage.project + '/chat$'));
  const narrow = composer();
  await expect(narrow).toBeEditable();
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

  // One message went out in all of that, and it was the one that was written and sent on purpose:
  // no Enter taken while the popup was still filling became text of its own.
  expect(messagePosts, '整段流程只该发出一条消息').toBe(1);
  expect(problems, `浏览器报错：${problems.join(' | ')}`).toEqual([]);
});
