// A page-wide scroll, an escaping Markdown table or a docked touch toolbar can all pass DOM-only tests.
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { expect, test, type BrowserContext, type Locator, type Page } from '@playwright/test';

const evidence = process.env.TYCHO_WAVE1_SHOTS;
const directory = fileURLToPath(new URL('.', import.meta.url));
const sizes = [[2560, 1440], [1920, 1080], [1440, 900], [1024, 768], [390, 844]] as const;
let host: ReturnType<typeof spawn>;
let stage: { project: string; url: string; login: string };
let signedIn: Awaited<ReturnType<BrowserContext['storageState']>>;

async function capture(page: Page, name: string) {
  if (evidence) {
    await page.evaluate(() => document.fonts.ready);
    await page.screenshot({ path: join(evidence, name + '-after.png'), animations: 'disabled' });
  }
}

async function box(locator: Locator) {
  const rect = await locator.boundingBox();
  if (!rect) throw new Error('无法测量未显示的元素 ' + locator);
  return rect;
}

async function verifySkills(page: Page, width: number, dark: boolean) {
  await page.goto(stage.url + '/#/skills?skill=release-readiness');
  const article = page.getByRole('article');
  const sidebar = page.locator('aside').filter({ has: page.getByRole('searchbox', { name: '搜索技能' }) });
  const list = sidebar.getByRole('navigation');
  const footer = sidebar.locator('footer');
  const tables = article.locator('.prose-table');
  await expect(tables).toHaveCount(4);
  await expect(list.getByRole('link')).toHaveCount(14);
  await expect(page.getByRole('tablist')).toHaveCount(1);
  await expect(page.getByRole('heading', { level: 1, name: '技能目录' })).toBeVisible();
  await page.evaluate(() => document.fonts.ready);
  const left = await box(list);
  const localTable = tables.first();
  if (width === 1024 || width === 1440) {
    await expect(localTable.getByRole('columnheader')).toHaveCount(8);
    const range = await localTable.evaluate(el => {
      const max = el.scrollWidth - el.clientWidth;
      el.scrollLeft = max;
      const reached = el.scrollLeft;
      el.scrollLeft = 0;
      return { max, reached };
    });
    expect(range.max, 'G4 八列表格有实际横滚范围').toBeGreaterThan(0);
    expect(range.reached).toBe(range.max);
  }
  for (const destination of [600, Infinity]) {
    const position = await article.evaluate((el, target) => {
      el.scrollTop = target === 'end' ? el.scrollHeight : Number(target);
      return { top: el.scrollTop, max: el.scrollHeight - el.clientHeight };
    }, Number.isFinite(destination) ? String(destination) : 'end');
    expect(position.top).toBe(destination === 600 ? 600 : position.max);
    expect(position.max).toBeGreaterThan(600);
    expect((await box(list)).y, 'G2 目录随正文移动').toBe(left.y);
    const side = await box(sidebar);
    const path = await box(footer);
    if (width >= 1024) expect(Math.abs(side.y + side.height - page.viewportSize()!.height)).toBeLessThanOrEqual(8);
    expect(Math.abs(side.y + side.height - path.y - path.height), 'G3 目录页脚贴底').toBeLessThanOrEqual(8);
    const frame = await box(article);
    if (width >= 1024) expect(frame.x).toBeGreaterThanOrEqual(side.x + side.width - 1);
    const violations = await article.evaluate(el => {
      // Table cells and code lines may exceed their own scrollport. Its border must still fit the reader.
      const frame = el.getBoundingClientRect();
      return Array.from(el.querySelectorAll('*')).filter(child => {
        if (child.parentElement?.closest('.prose-table, pre')) return false;
        const r = child.getBoundingClientRect();
        return r.width > 0 && (r.left < frame.left - 1 || r.right > frame.right + 1);
      }).map(child => child.tagName + '.' + child.className);
    });
    expect(violations, 'G5 阅读区边界').toEqual([]);
    expect(await page.evaluate(() => [document.scrollingElement!.scrollTop,
      document.documentElement.scrollWidth - innerWidth, document.documentElement.scrollHeight - innerHeight]),
      'G1 页面滚动与横向溢出').toEqual([0, 0, 0]);
    if (width === 1920 && !dark) await capture(page, destination === 600 ? '1920-skills-scrolled' : '1920-skills-bottom');
    if (width === 1920 && dark && destination === 600) await capture(page, '1920-dark-skills');
  }
  if (width === 1024 && !dark) {
    await localTable.evaluate(el => el.scrollIntoView({ block: 'start' }));
    await capture(page, '1024-skills-wide-table');
  }
  await expect(page.locator('body')).not.toContainText(/\b[0-7][0-9A-HJKMNP-TV-Z]{25}\b/);
}

// Hit-test real coordinates, including the transparent area above and below the visible button.
async function verifyTapTarget(button: Locator) {
  const usable = await button.evaluate(el => {
    const rect = el.getBoundingClientRect();
    const x = rect.left + rect.width / 2;
    const y = rect.top + rect.height / 2;
    return [-21.5, 21.5].every(offset => el.contains(document.elementFromPoint(x, y + offset)) &&
      el.contains(document.elementFromPoint(x + offset, y)));
  });
  expect(usable, 'G22 按钮应覆盖连续的 44px 触摸区域').toBe(true);
}

async function verifyChat(page: Page, width: number, dark: boolean) {
  await page.goto(stage.url + '/#/agents/' + stage.project + '/chat');
  const chat = page.getByRole('log');
  const message = chat.locator('[data-slot="v1-msg-agent"]').filter({ hasText: '下一班需要继续观察请求延迟' });
  const excerpt = message.getByText('下一班需要继续观察请求延迟', { exact: true });
  await expect(chat.getByText('下一次延迟复查安排在哪个窗口？')).toBeVisible();
  const image = chat.getByRole('img', { name: '交接资料库.png' });
  await expect(image).toBeAttached();
  await expect(image).toHaveCSS('object-fit', 'contain');
  await page.evaluate(() => document.fonts.ready);
  await excerpt.evaluate(el => el.scrollIntoView({ block: 'center' }));
  await expect(excerpt).toBeInViewport();
  if (width === 1920 && !dark) await capture(page, '1920-chat');
  if (width === 390) {
    expect(await page.evaluate(() => matchMedia('(hover: none)').matches)).toBe(true);
    const caption = chat.getByText('交接资料库.png', { exact: true });
    const citeImage = chat.getByRole('button', { name: '引用此图' });
    await citeImage.scrollIntoViewIfNeeded();
    const title = await box(caption);
    const action = await box(citeImage);
    expect(title.x + title.width <= action.x || action.x + action.width <= title.x ||
      title.y + title.height <= action.y || action.y + action.height <= title.y, '文件名和图片引用按钮不能重叠').toBe(true);
    expect(await caption.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
    await verifyTapTarget(citeImage);
    await expect(message.locator('time')).toHaveCSS('opacity', '1');
    const quote = message.getByRole('button', { name: '引用', exact: true });
    await expect(quote).toHaveCSS('opacity', '1');
    await quote.scrollIntoViewIfNeeded();
    await verifyTapTarget(quote);
    await excerpt.evaluate(el => el.scrollIntoView({ block: 'center' }));
  }
  // Chromium touch emulation has no OS selection handles. Changing the actual Selection triggers the native event.
  await excerpt.evaluate(el => {
    const range = new Range();
    range.selectNodeContents(el);
    getSelection()!.removeAllRanges();
    getSelection()!.addRange(range);
  });
  const bar = page.getByRole('toolbar', { name: '引用所选片段' });
  await expect(bar).toBeVisible();
  await expect(bar).toHaveCSS('position', 'fixed');
  const geometry = await bar.evaluate(el => {
    const rect = el.getBoundingClientRect();
    const range = getSelection()!.getRangeAt(0).getBoundingClientRect();
    const buttons = [...el.querySelectorAll('button')].filter(button => button.getClientRects().length);
    const canvas = document.createElement('canvas').getContext('2d')!;
    // Browsers serialize design tokens and computed colors differently. Canvas resolves both.
    const color = (value: string) => { canvas.fillStyle = value; return canvas.fillStyle; };
    const cta = color(getComputedStyle(el).getPropertyValue('--cta-bg'));
    const isSolid = (value: string) => color(value) !== color('transparent');
    return { x: rect.x, y: rect.y, right: rect.right, bottom: rect.bottom, height: rect.height,
      shadow: getComputedStyle(el).boxShadow,
      distance: Math.max(range.top - rect.bottom, rect.top - range.bottom),
      heights: buttons.map(b => b.getBoundingClientRect().height),
      solidCta: buttons.some(b => color(getComputedStyle(b).backgroundColor) === cta),
      solidFraction: Math.max(0, ...buttons.filter(b => isSolid(getComputedStyle(b).backgroundColor))
        .map(b => b.getBoundingClientRect().width * b.getBoundingClientRect().height / (rect.width * rect.height))),
    };
  });
  expect(geometry.x).toBeGreaterThanOrEqual(0);
  expect(geometry.y).toBeGreaterThanOrEqual(0);
  expect(geometry.right).toBeLessThanOrEqual(width);
  expect(geometry.bottom).toBeLessThanOrEqual(page.viewportSize()!.height);
  expect(geometry.height).toBeGreaterThanOrEqual(32);
  expect(geometry.height).toBeLessThanOrEqual(40);
  expect(geometry.distance).toBeGreaterThanOrEqual(0);
  expect(geometry.distance).toBeLessThanOrEqual(16);
  expect(geometry.shadow).not.toBe('none');
  expect(geometry.solidCta).toBe(false);
  expect(geometry.solidFraction).toBeLessThanOrEqual(0.6);
  expect(new Set(geometry.heights).size).toBe(1);
  if (width === 390) {
    for (const button of await bar.getByRole('button').all()) await verifyTapTarget(button);
    if (!dark) await capture(page, '390-touch-quote-toolbar');
  } else if (width === 1440) {
    await capture(page, dark ? '1440-dark-quote-toolbar' : '1440-quote-toolbar');
  }
  await expect(page.locator('body')).not.toContainText(/\b[0-7][0-9A-HJKMNP-TV-Z]{25}\b/);
}

export function denseWorkspaceGates() {
  test.beforeAll(async ({ browser }) => {
    host = spawn(process.execPath, [join(directory, 'dense-workspace-stage.mjs')], { stdio: ['pipe', 'pipe', 'inherit'] });
    for await (const line of createInterface({ input: host.stdout! })) {
      if (line.startsWith('{')) { stage = JSON.parse(line); break; }
    }
    if (!stage) throw new Error('密集工作区未能就绪');
    const page = await browser.newPage({ baseURL: stage.url });
    try {
      await page.goto(stage.login);
      await page.getByRole('button', { name: '进入' }).click();
      await expect(page.locator('[data-slot="v1-main"]')).toBeVisible();
      signedIn = await page.context().storageState();
    } finally { await page.close(); }
  });
  test.afterAll(async () => {
    if (host?.exitCode === null) {
      const done = once(host, 'exit');
      host.stdin!.end();
      await done;
    }
  });

  for (const [width, height] of sizes) {
    for (const colorScheme of ['light', 'dark'] as const) {
      test(`密集工作区 ${width}×${height} ${colorScheme} · G1–G8、G22`, async ({ browser }) => {
        const page = await browser.newPage({ storageState: signedIn, viewport: { width, height }, colorScheme,
          hasTouch: width === 390, isMobile: width === 390, reducedMotion: 'reduce' });
        try {
          await verifySkills(page, width, colorScheme === 'dark');
          await verifyChat(page, width, colorScheme === 'dark');
        } finally { await page.close(); }
      });
    }
  }

  test('G23 发布包中不存在随视口截短技能目录的旧规则', () => {
    const assets = join(directory, '../dist/assets');
    const css = readdirSync(assets).filter(name => name.endsWith('.css'));
    expect(css.length).toBeGreaterThan(0);
    for (const name of css) {
      expect(readFileSync(join(assets, name), 'utf8')).not.toMatch(/max-height:\s*64vh\b/);
    }
  });
}
