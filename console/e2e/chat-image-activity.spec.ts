// Guard against competing previews while the lazy module loads.
// Verify role alignment against rendered reply text and image delivery against the native CLI input.
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { once } from 'node:events';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { test, expect, type Browser, type BrowserContext, type Locator, type Page } from '@playwright/test';

const root = fileURLToPath(new URL('../..', import.meta.url));
let host: ChildProcessWithoutNullStreams;
let browser: Browser;
let storage: Awaited<ReturnType<BrowserContext['storageState']>>;
let stage: { url: string; login: string; wave2: { chatId: string }; imageInputLog: string };
let page: Page;
const editor = () => page.locator('[data-slot="v1-chat-composer"] textarea');
const log = () => page.getByRole('log');
const lefts = async (...nodes: Locator[]): Promise<number[]> => {
  const handles = await Promise.all(nodes.map(node => node.elementHandle()));
  try {
    // Sample every compared element in one synchronous layout pass so an async ResizeObserver
    // update (e.g. companion rail mount/resize after setViewportSize) cannot split the pair.
    return await page.evaluate(els => els.map(el => el!.getBoundingClientRect().left), handles);
  } finally {
    await Promise.all(handles.map(handle => handle?.dispose()));
  }
};
async function capture(name: string) {
  await page.evaluate(() => document.fonts.ready);
  expect(await page.locator('body').innerText()).not.toMatch(/\b[0-7][0-9A-HJKMNP-TV-Z]{25}\b/);
  if (process.env.TYCHO_UX_SHOTS) await page.screenshot({ path: join(process.env.TYCHO_UX_SHOTS, name), animations: 'disabled' });
}

test.beforeAll(async ({ playwright }) => {
  host = spawn(process.execPath, ['tests/console-stage.ts'], {
    cwd: root, env: { ...process.env, TYCHO_WAVE2_STAGE: '1', TYCHO_MOBILE_SCROLL_STAGE: '1', TYCHO_CHAT_IMAGES_STAGE: '1' },
  });
  host.stderr.pipe(process.stderr);
  for await (const line of createInterface({ input: host.stdout })) {
    if (line.startsWith('{')) { stage = JSON.parse(line); break; }
  }
  if (!stage) throw new Error('隔离服务未就绪');
  const preferEdge = !process.env.CI && (process.platform === 'darwin' || process.platform === 'win32');
  browser = await playwright.chromium.launch(preferEdge ? { channel: 'msedge' } : {});
  const login = await browser.newPage({ baseURL: stage.url });
  await login.goto(stage.login);
  await login.getByRole('button', { name: '进入' }).click();
  await expect(login.getByRole('heading', { name: '派发态势', exact: true })).toBeVisible();
  storage = await login.context().storageState();
  await login.context().close();
});

test.beforeEach(async () => {
  page = await browser.newPage({ baseURL: stage.url, storageState: storage, viewport: { width: 1440, height: 900 }, reducedMotion: 'reduce' });
  await page.goto('/#/agents/' + stage.wave2.chatId + '/chat');
  await expect(editor()).toBeEnabled();
});
test.afterEach(async () => { await page?.context().close(); });
test.afterAll(async () => {
  await browser?.close();
  if (host && host.exitCode === null) {
    const ended = once(host, 'exit');
    host.stdin.end();
    await ended;
  }
});

test('waiting, tool steps, draft and final text share the assistant edge', async () => {
  const message = '请在这个长回合核对采样图，等待首段输出。';
  await editor().fill(message);
  await editor().press('Enter');
  const activity = log().locator('[data-slot="router-activity"]');
  const baseline = log().getByText('采样窗口、版本和待查事项均已登记。下一个值班窗口继续跟踪异常请求。', { exact: true });
  await expect(activity).toContainText('等待模型输出');
  await expect(activity).toContainText('已 0 步');
  await expect(log().getByText('开始做', { exact: true })).toHaveCount(0);
  const widths = [1440, 1920, 390];
  const resize = async (width: number) => {
    await page.setViewportSize({ width, height: width === 390 ? 844 : width === 1920 ? 1080 : 900 });
    await expect(page.locator('#chat-companion')).toHaveCount(width === 390 ? 0 : 1);
  };
  for (const width of widths) {
    await resize(width);
    const [activityLeft, baselineLeft] = await lefts(activity, baseline);
    expect(activityLeft).toBeCloseTo(baselineLeft, 0);
  }
  host.stdin.write('first-delta\n');
  const draft = log().getByText('开始做', { exact: true });
  await expect(draft).toBeVisible();
  host.stdin.write('wave2-step\n');
  await activity.getByRole('button', { name: /已 1 步/ }).click();
  const tool = activity.locator('summary').filter({ hasText: 'list_tasks' });
  await expect(tool).toBeVisible();
  for (const width of widths) {
    await resize(width);
    await page.emulateMedia({ colorScheme: width === 390 ? 'dark' : 'light' });
    const [x, draftLeft, stepLeft, toolLeft, ownerLeft] = await lefts(
      baseline,
      draft,
      activity.getByRole('button', { name: /已 1 步/ }),
      tool,
      log().getByText(message, { exact: true }),
    );
    for (const childLeft of [draftLeft, stepLeft, toolLeft]) expect(childLeft).toBeCloseTo(x, 0);
    expect(ownerLeft).toBeGreaterThan(x);
    await tool.scrollIntoViewIfNeeded();
    if (width !== 1920) await capture('assistant-activity-' + width + '.png');
  }
  host.stdin.write('finish-chat\n');
  const final = log().getByText('采样图已核对，交接记录已更新。', { exact: true });
  await expect(final).toBeVisible();
  for (const width of widths) {
    await resize(width);
    const [finalLeft, baselineLeft] = await lefts(final, baseline);
    expect(finalLeft).toBeCloseTo(baselineLeft, 0);
  }
  await expect(activity).toHaveCount(0);
});

test('reference owner and run images from chat, recent files, picker and file desk, then deliver both originals', async () => {
  await page.setViewportSize({ width: 1920, height: 1080 });
  const composer = page.locator('[data-slot="v1-chat-composer"]');
  const assistantImage = log().getByRole('article').filter({ hasText: '这是复查时保存的页面。' });
  await assistantImage.locator('img').hover();
  await assistantImage.getByRole('button', { name: '引用此图' }).click();
  await expect(composer.locator('img')).toBeVisible();
  await composer.getByRole('button', { name: /移除/ }).click();
  const chatBytes = readFileSync(join(root, 'docs/assets/preview-accounts.png'));
  await composer.locator('input[type=file]').setInputFiles({ name: 'image.png', mimeType: 'image/png', buffer: chatBytes });
  await expect(composer.locator('img')).toBeVisible();
  const first = '这是切换前的账号页面截图，请留作交接时的对照。';
  await editor().fill(first);
  const sendRequest = () => page.waitForRequest(req => req.method() === 'POST' && new URL(req.url()).pathname === '/api/messages');
  const posted = sendRequest();
  await editor().press('Enter');
  const [originalId] = (await posted).postDataJSON().attachment_ids;
  const original = log().locator('[data-slot="v1-msg-owner"]').filter({ hasText: first });
  await original.hover();
  await original.getByRole('button', { name: '引用此图' }).click();
  await expect(composer.locator('img')).toBeVisible();
  await expect(editor()).toHaveValue('');
  await composer.getByRole('button', { name: /移除/ }).click();
  await expect(composer.locator('img')).toHaveCount(0);
  await original.locator('img').click();
  await page.getByRole('dialog').getByRole('button', { name: '引用此图' }).click();
  await expect(editor()).toBeFocused();
  const rail = page.locator('[data-slot="v1-chat-companion"]');
  await rail.getByRole('tab', { name: /文件/ }).click();
  const artifact = rail.getByRole('listitem').filter({ hasText: '桌面布局.png' });
  const chatImage = rail.getByRole('listitem').filter({ hasText: /对话截图/ });
  for (const row of [chatImage, artifact]) {
    await row.locator('img').evaluate(img => (img as HTMLImageElement).decode());
    await expect(row.locator('img')).toHaveAttribute('loading', 'lazy');
    await expect(row.getByRole('button', { name: /引用到对话/ })).toBeAttached();
  }
  await expect(artifact).toContainText('复查值班控制台');
  await capture('recent-image-files-1920.png');
  await artifact.hover();
  await artifact.getByRole('button', { name: /引用到对话/ }).click();
  await expect(composer.locator('img')).toHaveCount(2);
  await composer.getByRole('button', { name: /移除.*桌面布局/ }).click();
  await editor().fill('@桌面布局');
  await expect(composer.getByRole('combobox')).toHaveAttribute('aria-busy', 'false');
  const option = page.getByRole('option').filter({ hasText: '复查值班控制台' }).filter({ hasText: '桌面布局' }).first();
  await expect(option.locator('img')).toBeVisible();
  await capture('image-picker-1920.png');
  await editor().press('ArrowDown');
  await editor().press('Enter');
  await expect(editor()).toHaveValue('');
  await expect(composer.locator('img')).toHaveCount(2);
  await composer.getByRole('button', { name: /移除.*桌面布局/ }).click();
  await composer.getByRole('button', { name: /引用最近文件/ }).click();
  await expect(page.getByRole('listbox')).toBeVisible();
  await editor().press('Escape');
  await editor().fill('');

  await page.goto('/#/agents/' + stage.wave2.chatId + '/files?q=' + encodeURIComponent('桌面布局'));
  const row = page.locator('[data-slot="v1-catalog-row"]').filter({ hasText: '桌面布局' }).locator('..');
  await row.locator('img').evaluate(img => (img as HTMLImageElement).decode());
  await capture('file-desk-image-1920.png');
  await row.locator('img').click();
  await expect(page.getByRole('dialog')).toBeVisible();
  await page.keyboard.press('Escape');
  await row.hover();
  await row.getByRole('button', { name: /引用到对话/ }).click();
  await expect(editor()).toBeFocused();
  await expect(composer.locator('img')).toHaveCount(2);
  const prompt = '请对照这两张截图，检查值班页面的布局和字号。';
  await editor().fill(prompt);
  await capture('referenced-image-chips-1920.png');
  const attached = sendRequest();
  await editor().press('Enter');
  const payload = (await attached).postDataJSON();
  expect(payload.text).toBe(prompt);
  expect(payload.attachment_ids).toContain(originalId);
  expect(new Set(payload.attachment_ids).size).toBe(2);
  const sent = log().locator('[data-slot="v1-msg-owner"]').filter({ hasText: prompt });
  await expect(sent.locator('img')).toHaveCount(2);
  const digest = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
  const expected = [digest(chatBytes), digest(readFileSync(join(root, 'docs/assets/wiki-wide.png')))].sort();
  await expect.poll(() => {
    const row = readFileSync(stage.imageInputLog, 'utf8').trim().split('\n').flatMap(line => {
      try { return [JSON.parse(line)]; } catch { return []; }
    }).findLast(record => record.user?.includes(prompt));
    return row?.imageDigests?.sort();
  }).toEqual(expected);
  await page.context().close();
  page = await browser.newPage({ baseURL: stage.url, storageState: storage, viewport: { width: 390, height: 844 },
    isMobile: true, hasTouch: true, reducedMotion: 'reduce' });
  await page.goto('/#/agents/' + stage.wave2.chatId + '/chat');
  const mobileMessage = log().locator('[data-slot="v1-msg-owner"]').filter({ hasText: prompt });
  const quote = mobileMessage.getByRole('button', { name: '引用此图' }).first();
  await expect(quote).toHaveCSS('opacity', '1');
  await quote.tap();
  await expect(page.locator('[data-slot="v1-chat-composer"] img')).toHaveCount(1);
  await mobileMessage.scrollIntoViewIfNeeded();
  await capture('referenced-images-sent-390.png');
  await mobileMessage.locator('img').first().tap();
  await expect(page.getByRole('dialog').getByRole('button', { name: '引用此图' })).toBeVisible();
});

async function holdPreview() {
  let release!: () => void;
  const chunk = new Promise<void>(resolve => { release = resolve; });
  await page.route('**/file-preview-*.js', async route => {
    await chunk;
    await route.continue();
  });
  return release;
}

test('loading the first attachment preview leaves the chat and its reading position intact', async () => {
  await page.setViewportSize({ width: 390, height: 844 });
  const trigger = log().getByRole('button', { name: /放大查看图片：值班页面/ });
  const image = trigger.locator('img');
  const pane = page.locator('[data-scroll]').filter({ has: log() });
  await pane.press('Home');
  // The reading indicator appears on keydown, before the compositor finishes scrolling.
  await expect.poll(() => pane.evaluate(box => box.scrollTop)).toBe(0);
  await image.scrollIntoViewIfNeeded();
  await image.evaluate(async img => {
    await (img as HTMLImageElement).decode();
    await document.fonts.ready;
  });
  const geometry = () => image.evaluate(img => {
    const pane = img.closest('[data-scroll]')!;
    return [pane.scrollTop, pane.scrollHeight, pane.clientHeight, img.getBoundingClientRect().top];
  });
  const release = await holdPreview();
  await trigger.focus();
  const before = await geometry();
  await page.keyboard.press('Enter');
  const loading = page.getByRole('status').filter({ hasText: '加载中…' });
  try {
    await expect(loading).toHaveCount(1);
    expect(await geometry()).toEqual(before);
    await expect(loading).toBeInViewport();
  } finally {
    release();
  }
  await expect(page.locator('dialog[open][data-slot="image-lightbox"]')).toBeVisible();
  await expect(loading).toHaveCount(0);
  await page.keyboard.press('Escape');
  await expect(trigger).toBeFocused();
  expect(await geometry()).toEqual(before);
});

for (const imageLast of [false, true]) {
  test(`only the last message preview opens while loading (${imageLast ? 'text to image' : 'image to text'})`, async () => {
    await page.setViewportSize({ width: 1920, height: 1080 });
    const image = log().getByRole('button', { name: /放大查看图片：值班页面/ });
    const text = log().getByRole('button', { name: /接班手册.md/ });
    const [first, last] = imageLast ? [text, image] : [image, text];
    const pane = page.locator('[data-scroll]').filter({ has: log() });
    await pane.press('Home');
    await expect.poll(() => pane.evaluate(box => box.scrollTop)).toBe(0);
    await image.locator('img').evaluate(async img => {
      await (img as HTMLImageElement).decode();
      await document.fonts.ready;
    });
    await text.evaluate(el => el.scrollIntoView({ block: 'end' }));
    await expect(first).toBeInViewport({ ratio: 1 });
    await expect(last).toBeInViewport({ ratio: 1 });
    const position = () => last.evaluate(el => [el.closest('[data-scroll]')!.scrollTop, el.getBoundingClientRect().y]);
    const before = await position();
    const loading = page.getByRole('status').filter({ hasText: '加载中…' });
    const release = await holdPreview();
    try {
      await first.click();
      await expect(loading).toBeInViewport();
      await last.click();
      await expect(last).toBeFocused();
      await expect(loading).toHaveCount(1);
      await page.keyboard.press('Escape');
      await expect(loading).toHaveCount(0);
      await expect(last).toBeFocused();
      await first.click();
      await last.click();
      await last.click();
      await expect(loading).toHaveCount(1);
      await expect(loading).toBeInViewport();
      expect(await position()).toEqual(before);
    } finally {
      release();
    }
    const dialog = page.locator('dialog[open]');
    await expect(dialog).toHaveAccessibleName(imageLast ? /值班页面/ : /接班手册/);
    await expect(loading).toHaveCount(0);
    await page.keyboard.press('Escape');
    await expect(dialog).toHaveCount(0);
    await expect(last).toBeFocused();
    expect(await position()).toEqual(before);
  });
}
