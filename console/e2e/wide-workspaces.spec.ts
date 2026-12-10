// A full-width shell can hide a centered, narrow document. Measure the content inside each workspace.
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { expect, test, type Locator, type Page } from '@playwright/test';
import { denseWorkspaceGates } from './dense-workspace-gates';
import type { ProjectKnowledgeAccess } from '../../shared/collaboration.ts';

test.use({ channel: (process.platform === 'darwin' || process.platform === 'win32') && !process.env.CI ? 'msedge' : undefined });
test.describe('密集工作区', denseWorkspaceGates);
const slot = (name: string) => `[data-slot="${name}"]`;
const root = fileURLToPath(new URL('../..', import.meta.url));

async function measure(page: Page, name: string, content: Locator, bounds: Locator, width: number) {
  await expect(content).toBeVisible();
  const area = (await bounds.boundingBox())!;
  const box = (await content.boundingBox())!;
  const left = Math.round(box.x - area.x);
  const right = Math.round(area.x + area.width - box.x - box.width);
  const used = Math.round(100 * box.width / area.width);
  console.log(`${width} ${name} — ${used}% (${Math.round(box.width)}/${Math.round(area.width)}px), margins ${left}/${right}px`);
  expect(Math.min(left, right), name + ' centered margins').toBeLessThanOrEqual(48);
  expect(box.x, name).toBeGreaterThanOrEqual(-1);
  expect(box.x + box.width, name).toBeLessThanOrEqual(width + 1);
  if (width >= 1440) expect(used, name + ' workspace utilization').toBeGreaterThanOrEqual(82);
  expect(await page.evaluate(() => document.documentElement.scrollWidth), name).toBeLessThanOrEqual(width);
}

async function checkSkills(page: Page, width: number) {
  const directory = page.getByRole('navigation', {name:'目录技能（host:）'});
  const detail = page.getByRole('article');
  await page.goto('/#/skills');
  const search = page.getByRole('searchbox', {name:'搜索技能'});
  await expect(directory.getByRole('link', {name:/交付物核验/})).toBeVisible();
  if (width < 768) await search.fill('值班');
  const handover = directory.getByRole('link', {name:/值班交接/});
  await handover.click();
  await expect(handover).toHaveAttribute('aria-current','true');
  await expect(detail.getByRole('heading', {name:'值班交接'})).toBeVisible();
  await expect(detail.getByRole('switch', {name:'参与 Tycho 派发注入'})).toBeVisible();
  await expect(detail.getByText('先核对工作线，再登记接班回执。')).toBeVisible();
  await captureSkillsView(page, width, 'directory', detail);
  await page.getByRole('tab', {name:'Git 技能源',exact:true}).click();
  const source = page.getByRole('listitem', {name:'交付与值班手册'});
  await expect(source.getByRole('link', {name:'handover'})).toBeVisible();
  await expect(source.getByRole('button', {name:'立即同步'})).toBeEnabled();
  await captureSkillsView(page, width, 'sources', source);
}

async function captureSkillsView(page: Page, width: number, label: string, content: Locator) {
  // Skills adapt through navigation and readable details. Both must fit without horizontal scrolling.
  expect(await content.evaluate(node => node.scrollWidth - node.clientWidth)).toBeLessThanOrEqual(1);
  const main = page.getByRole('main');
  expect(await main.evaluate(node => node.scrollWidth - node.clientWidth)).toBeLessThanOrEqual(1);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
  const output = process.env.TYCHO_V13_SHOTS;
  if (output && (width === 1920 || width === 390)) {
    await page.evaluate(() => document.fonts.ready);
    await page.screenshot({path:join(output, `skills-${label}-${width}-light.png`), animations:'disabled'});
  }
}

test('library, administration and agent workspaces use their available columns', async ({ browser }) => {
  test.setTimeout(240_000);
  const service = spawn(process.execPath, ['tests/console-stage.ts'], { cwd: root, stdio: ['pipe','pipe','inherit'],
    env: { ...process.env, TYCHO_WAVE2_STAGE:'1', TYCHO_WAVE3A_STAGE:'1', TYCHO_WAVE3B_STAGE:'1', TYCHO_SCHEDULE_STAGE:'1', TYCHO_WIDE_STAGE:'1' } });
  try {
    let stage: { url:string; login:string; demo:{tyAgentId:string}; waterfallProject:string; wave2:{chatId:string;olderFile:string;historyId:string;reportId:string} } | undefined;
    for await (const line of createInterface({ input: service.stdout })) {
      if (line.startsWith('{')) { stage = JSON.parse(line); break; }
    }
    if (!stage) throw new Error('隔离服务未就绪');
    const page = await browser.newPage({ baseURL: stage.url, colorScheme:'light', reducedMotion:'reduce' });
    await page.goto(stage.login);
    await page.locator('#enter button').click();
    await page.waitForURL('**/#/dispatch');
    const agent = stage.demo.tyAgentId;
    const { chatId, olderFile, historyId, reportId } = stage.wave2;
    const knowledge: ProjectKnowledgeAccess = await (await page.request.get('/api/projects/' + agent + '/collaboration')).json();
    const vault = knowledge.wiki_vaults.find(v => v.resident.some(n => n.title === '值班交接约定'))!;
    const note = vault.resident.find(n => n.title === '值班交接约定')!;
    const wiki = '?' + new URLSearchParams({vault:vault.id, page:note.page_id});
    const shots = process.env.TYCHO_V121_SHOTS;
    const work = '/agents/' + agent;
    const routes: readonly [string, string][] = [
      ['/wiki?tab=audit', slot('v1-wiki-audit') + ' > div:first-child'],
      ['/wiki?tab=access', slot('v1-wiki-access') + ' > div:first-child'],
      ['/wiki?tab=patrol', slot('v1-wiki-patrol') + ' > div:first-child'],
      ['/schedule', 'ul[aria-label="定时安排"]'],
      ['/agents/' + stage.waterfallProject + '/schedule', 'section[aria-label="定时"] header'],
      ['/compute', slot('v1-compute-accounts') + ' > div'],
      ['/compute?tab=slots', slot('v1-compute-slots') + ' > div'],
      ['/compute?tab=machines', slot('v1-compute-machines') + ' > div'],
      ['/compute?tab=pools', slot('v1-compute-pools') + ' > div'],
      ['/compute?tab=usage', slot('v1-compute-usage') + ' > .grid'],
      ['/system', slot('v1-system-health')],
      ['/system/channels', slot('v1-system-channels')],
      ['/system/security', slot('v1-system-security')],
      ['/system/settings', slot('v1-system-settings')],
      [work + '/settings', slot('agent-settings-layout')],
    ];
    for (const width of [1920, 1728, 1440, 1024, 390, 360]) {
      await page.setViewportSize({width, height:width >= 1440 ? 1080 : 844});
      const main = page.getByRole('main');
      for (const [route, selector] of routes) {
        await page.goto('/#' + route);
        const content = page.locator(selector).first();
        const bounds = route.startsWith('/system') ? page.locator(slot('system-content')) : main;
        await measure(page, route, content, bounds, width);
      }
      await checkSkills(page, width);
      for (const route of ['/wiki', work + '/wiki']) {
        await page.goto('/#' + route + wiki);
        const reader = page.locator(slot('v1-wiki-reader'));
        const article = page.locator(slot('wiki-article'));
        await expect(article.getByRole('heading', { name: note.title }).first()).toBeVisible();
        if (width >= 1440) {
          const articleBounds = (await article.boundingBox())!;
          const readerBounds = (await reader.boundingBox())!;
          expect(articleBounds.x - readerBounds.x).toBeLessThanOrEqual(40);
          const indexWidth = (await page.locator(slot('v1-wiki-tree')).boundingBox())!.width;
          expect(indexWidth).toBeGreaterThanOrEqual(300);
          expect(indexWidth).toBeLessThanOrEqual(361);
          const rail = page.locator(slot('wiki-reading-rail'));
          await expect(rail).toBeVisible();
          const railWidth = (await rail.boundingBox())!.width;
          expect(railWidth).toBeGreaterThanOrEqual(210);
          expect(railWidth).toBeLessThanOrEqual(265);
          expect(await rail.evaluate(n => getComputedStyle(n).position)).toBe('sticky');
          await expect(rail.getByRole('link', {name:'交接清单'})).toBeVisible();
        }
        const body = article.locator('.prose').first();
        await measure(page, route + ' article', body, article, width);
        const para = await body.locator('p').first().boundingBox();
        expect(para!.width).toBeLessThanOrEqual(980);
        expect(Math.abs(para!.x - (await body.boundingBox())!.x)).toBeLessThanOrEqual(2);
        if (width === 1920 && route === '/wiki') {
          expect(para!.width).toBeGreaterThanOrEqual(920);
          expect((await body.locator('table').boundingBox())!.width).toBeGreaterThan(para!.width);
          if (shots) { await page.evaluate(() => document.fonts.ready); await page.screenshot({path: join(shots, 'v121-07-wiki-wide-1920.png')}); }
        }
        await expect(reader).toBeVisible();
      }
      await page.goto('/#/inbox?filter=delivery');
      const delivery = page.locator('[data-inbox-group="delivery"] button').first();
      await delivery.click();
      const detail = width < 768 ? page.locator('dialog[open]') : page.locator(slot('v1-inbox-detail'));
      await measure(page, 'inbox detail', detail.locator('[data-slot="v1-inbox-delivery-detail"]'), detail, width);
      if (width < 768) await page.keyboard.press('Escape');
      await page.goto('/#/agents/' + chatId + '/files?file=' + olderFile);
      const preview = page.locator(slot('v1-files-preview'));
      await measure(page, 'file preview', preview.locator('article'), preview, width);
      await page.goto('/#/agents/' + historyId + '/work?view=list&task=' + reportId);
      const inspector = page.locator(slot('v1-work-inspector') + ':visible, dialog[open]:visible').last();
      await inspector.getByRole('button', {name:/查看报告/}).click();
      await measure(page, 'task report', inspector.locator('section.wide-reading').filter({has:page.getByRole('heading', {name:'核验记录'})}), inspector, width);
    }
    await page.close();
  } finally {
    if (service.exitCode === null) { const done = once(service, 'exit'); service.stdin.end(); await done; }
  }
});
