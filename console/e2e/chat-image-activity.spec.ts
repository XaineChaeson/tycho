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
let stage: { url: string; login: string; wave2: { chatId: string; traceLead: string; cardId: string }; imageInputLog: string };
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
    cwd: root, env: { ...process.env, TYCHO_WAVE2_STAGE: '1', TYCHO_MOBILE_SCROLL_STAGE: '1', TYCHO_CHAT_IMAGES_STAGE: '1', TYCHO_TRACE_STAGE: 'roles' },
  });
  host.stderr.pipe(process.stderr);
  for await (const line of createInterface({ input: host.stdout })) {
    if (line.startsWith('{')) { stage = JSON.parse(line); break; }
  }
  if (!stage) throw new Error('隔离服务未就绪');
  browser = await playwright.chromium.launch();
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
  await expect(activity).toContainText('正在回复');
  await expect(activity).toContainText('已 0 步');
  host.stdin.write('wave2-step\n');
  const detail = page.waitForResponse(r => r.url().endsWith('/trajectory?calls_only=1') && r.ok());
  await activity.getByRole('button', { name: /已 1 步/ }).click();
  const { calls: [call] } = await (await detail).json();
  expect(call.result).toContain('复查发布窗口内的请求延迟');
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
  await tool.press('Enter');
  await expect(activity.locator('pre').last()).toHaveText(JSON.parse(call.result).content[0].text);
  await expect(activity.locator('[data-tool]')).toHaveCount(1);
  host.stdin.write('finish-chat\n');
  const final = log().getByText('采样图已核对，交接记录已更新。', { exact: true });
  await expect(final).toBeVisible();
  for (const width of widths) {
    await resize(width);
    const [finalLeft, baselineLeft] = await lefts(final, baseline);
    expect(finalLeft).toBeCloseTo(baselineLeft, 0);
  }
  await expect(activity).toHaveCount(0);
  await page.reload();
  await log().getByRole('button', { name: /执行 1 步/ }).last().click();
  const sheet = page.getByRole('dialog');
  await sheet.locator('[data-tool] summary').filter({ hasText: 'list_tasks' }).click();
  await expect(sheet.locator('[data-tool] pre').last()).toHaveText(JSON.parse(call.result).content[0].text);
  await page.keyboard.press('Escape');
  await expect(sheet).toHaveCount(0);
  await resize(1440);
  const { chatId, cardId, traceLead } = stage.wave2;
  await page.goto('/#/agents/' + chatId + '/work?view=list&task=' + cardId);
  const worker = page.locator('[data-slot="v1-work-inspector"]');
  const workerCall = worker.locator('[data-tool]').filter({ hasText: 'list_tasks' });
  await expect(workerCall).toHaveCount(1);
  await workerCall.locator('summary').click();
  await expect(workerCall.locator('pre').last()).toHaveText(JSON.parse(call.result).content[0].text);
  await page.goto('/#/agents/' + chatId + '/chat?lead=' + traceLead);
  await editor().fill('长回合，请单独检查分管的采样任务。');
  await editor().press('Enter');
  await expect(log().getByText('开始做', { exact: true })).toBeVisible();
  host.stdin.write('lead-step\n');
  const leadRead = page.waitForResponse(r => r.url().endsWith('/trajectory?calls_only=1') && r.ok());
  await activity.getByRole('button', { name: /已 1 步/ }).click();
  const { calls: [leadCall] } = await (await leadRead).json();
  expect(leadCall.id).not.toBe(call.id);
  await tool.click();
  await expect(activity.locator('pre').last()).toHaveText(JSON.parse(leadCall.result).content[0].text);
  await expect(activity).not.toContainText('复查发布窗口内的请求延迟');
  await activity.getByRole('button', { name: /已 1 步/ }).click();
  host.stdin.write('lead-step\n'.repeat(34));
  const open = activity.getByRole('button', { name: /已 35 步/ });
  await expect(open).toBeVisible();
  const reads: string[] = [];
  page.on('request', r => {
    const url = new URL(r.url());
    if (url.pathname.endsWith('/trajectory')) reads.push(r.method() + url.search);
  });
  await open.click();
  await expect(activity.locator('[data-tool]')).toHaveCount(35);
  const group = activity.locator('[data-group] > details > summary').last();
  await group.click();
  const last = activity.locator('[data-tool]').last();
  await expect(last).toHaveAttribute('data-status', 'completed');
  await last.locator('summary').click();
  await expect(last.locator('pre').last()).toHaveText(JSON.parse(leadCall.result).content[0].text);
  expect(reads.filter(x => x.includes('call='))).toHaveLength(1);
  expect(reads.some(x => x.includes('after='))).toBe(false);
  await page.route('**/trajectory?after=*', route => route.fulfill({ status: 503, json: { error: '测试翻页失败' } }), { times: 1 });
  await activity.getByRole('button', { name: '更多调用' }).click();
  await expect(activity.getByText('测试翻页失败')).toBeVisible();
  const retried = page.waitForResponse(r => r.url().includes('/trajectory?after=') && r.ok());
  await activity.getByRole('button', { name: '重试' }).click();
  const { calls: tail } = await (await retried).json();
  expect(tail).toHaveLength(15);
  expect(reads.filter(x => x.includes('call='))).toEqual(['GET?calls_only=1&call=' + tail.at(-1).id]);
  await expect(activity.getByRole('button', { name: '更多调用' })).toHaveCount(0);
  await expect(activity.locator('[data-tool]')).toHaveCount(35);
  await expect(last.locator('pre').last()).toHaveText(JSON.parse(leadCall.result).content[0].text);
  const cursors = reads.filter(x => x.includes('after='));
  expect(cursors[1]).toBe(cursors[0]);
  expect(reads.every(x => x.startsWith('GET'))).toBe(true);
  host.stdin.write('finish-chat\n');
  await expect(final).toBeVisible();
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

test('a streamed formula closes before the final reply and keeps its source across reload', async ({}, info) => {
  await editor().fill('长回合，请演算振幅。');
  await editor().press('Enter');
  const reply = log().locator('[data-slot="v1-msg-agent"]').filter({ hasText: '平均振幅' });
  const display = reply.locator('.katex-display');
  await expect(reply).toContainText('Amp20=');
  await expect(display).toHaveCount(0);
  host.stdin.write('first-delta\n');
  await expect(display.locator('mfrac')).toHaveCount(2);
  await expect(log().locator('[data-slot="router-activity"]')).toBeVisible();
  host.stdin.write('finish-chat\n');
  const checkFinal = async () => {
    await expect(reply.locator('tbody td').last()).toHaveText('20 日');
    await expect(reply.locator('.katex-error')).toHaveText('\\frac{');
    await expect(reply.locator('strong')).toHaveText('条件排序');
    await expect(display.locator('munderover')).toHaveCount(1);
    await expect(display.locator('mfrac')).toHaveCount(2);
    await expect(reply.locator('annotation').first()).toHaveText('x_t');
  };
  await checkFinal();
  await page.reload();
  await checkFinal();
  const history = await page.request.get('/api/messages?project=' + stage.wave2.chatId + '&limit=50');
  const { messages } = await history.json();
  const saved = messages.find((row: { text: string }) => row.text.includes('平均振幅'));
  expect(saved.final).toBe(1);
  expect(saved.text).toContain('\\(x_t\\)');
  expect(saved.text).toContain('\\[Amp20=');
  expect(saved.text).toContain('\\right)\\]');
  for (const [width, height] of [[1440, 900], [1920, 1080], [390, 844]] as const) {
    await page.setViewportSize({ width, height });
    await expect(page.locator('#chat-companion')).toHaveCount(width === 390 ? 0 : 1);
    for (const colorScheme of ['light', 'dark'] as const) {
      await page.emulateMedia({ colorScheme });
      await page.evaluate(() => document.fonts.ready);
      await display.evaluate(el => el.scrollIntoView({ block: 'center' }));
      await expect(display).toBeInViewport();
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
      const overflow = await display.evaluate(el => {
        el.scrollLeft = el.scrollWidth;
        const distance = el.scrollLeft;
        el.scrollLeft = 0;
        return distance;
      });
      if (width === 390) expect(overflow).toBeGreaterThan(0);
      const name = 'formula-' + width + 'x' + height + '-' + colorScheme + '.png';
      const path = info.outputPath(name);
      const body = await page.screenshot({ path, animations: 'disabled' });
      await info.attach(name, { path, contentType: 'image/png' });
      console.log(name, 'scroll', overflow, 'sha256', createHash('sha256').update(body).digest('hex'));
    }
  }
  await reply.getByRole('button', { name: '引用', exact: true }).click();
  await page.locator('[data-quote-card] button[aria-expanded=false]').click();
  const quote = page.locator('[data-quote-card] p');
  await quote.evaluate(el => {
    window.getSelection()!.selectAllChildren(el);
    document.addEventListener('copy', event => {
      event.preventDefault();
      el.dataset.copied = window.getSelection()!.toString();
    }, { once: true });
  });
  await page.keyboard.press('Control+c');
  await expect(quote).toHaveAttribute('data-copied', saved.text);
});
