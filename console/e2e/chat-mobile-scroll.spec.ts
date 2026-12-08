// Native touch, compositor inertia and a late frame must never steal the reader's position.
// All turns, streamed drafts, tool calls and attachments come through the isolated Host.
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { once } from 'node:events';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { expect, test, type Browser, type BrowserContext, type CDPSession, type Page } from '@playwright/test';

const root = fileURLToPath(new URL('../..', import.meta.url));
let stage: { url: string; login: string; wave2: { chatId: string; historyId: string } };
let host: ChildProcessWithoutNullStreams;
let browser: Browser;
let storage: Awaited<ReturnType<BrowserContext['storageState']>>;
let context: BrowserContext;
let page: Page;
let touch: CDPSession;
let errors: string[];

declare global {
  interface Window {
    scrollWrites: number;
    releaseScrollFrames?: () => void;
  }
}

const pane = () => page.locator('[data-scroll]').filter({ has: page.getByRole('log') });
const jump = () => page.getByRole('button', { name: /^(回到底部|有新输出)$/ });
const gap = () => pane().evaluate(box => box.scrollHeight - box.clientHeight - box.scrollTop);
const writes = () => page.evaluate(() => window.scrollWrites);

async function point(type: 'touchStart' | 'touchMove' | 'touchEnd', y?: number) {
  await touch.send('Input.dispatchTouchEvent', {
    type, touchPoints: y === undefined ? [] : [{ x: 170, y, id: 0, radiusX: 4, radiusY: 4 }],
  });
}

async function swipe(distance: number) {
  const bounds = (await pane().boundingBox())!;
  const y = bounds.y + (distance < 0 ? 0.78 : 0.22) * bounds.height;
  await point('touchStart', y);
  for (let i = 1; i <= 4; i++) await point('touchMove', y + distance * i / 4);
  await point('touchEnd');
}

async function post(path: string, data: object) {
  const response = await page.evaluate(async ({ path, data }) => {
    const res = await fetch(path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-tycho-message-request': crypto.randomUUID().replaceAll('-', '') },
      body: JSON.stringify(data),
    });
    return { status: res.status, body: await res.text() };
  }, { path, data });
  expect(response.status, response.body).toBeLessThan(300);
}
async function send(text: string, attachments: string[] = []) {
  await post('/api/messages', { text, project_id: stage.wave2.chatId, attachment_ids: attachments });
}

test.beforeAll(async ({ playwright }) => {
  host = spawn(process.execPath, ['tests/console-stage.ts'], {
    cwd: root, env: { ...process.env, TYCHO_WAVE2_STAGE: '1', TYCHO_MOBILE_SCROLL_STAGE: '1' },
  });
  host.stderr.pipe(process.stderr);
  for await (const line of createInterface({ input: host.stdout })) {
    if (line.startsWith('{')) { stage = JSON.parse(line); break; }
  }
  if (!stage) throw new Error('Isolated Host exited before login');
  browser = await playwright.chromium.launch(process.platform === 'win32' && !process.env.CI ? { channel: 'msedge' } : {});
  const login = await browser.newPage({ baseURL: stage.url });
  await login.goto(stage.login);
  await login.getByRole('button', { name: '进入' }).click();
  await expect(login.locator('[data-slot="v1-topbar"]')).toBeVisible();
  storage = await login.context().storageState();
  await login.close();
});
test.afterAll(async () => {
  await browser?.close();
  if (host && host.exitCode === null) {
    const exit = once(host, 'exit');
    host.stdin.end();
    await exit;
  }
});

test.beforeEach(async () => {
  context = await browser.newContext({ storageState: storage, baseURL: stage.url, viewport: { width: 390, height: 844 },
    isMobile: true, hasTouch: true, reducedMotion: 'reduce', colorScheme: 'light' });
  page = await context.newPage();
  errors = [];
  page.on('console', m => { if (m.type() === 'error') errors.push(m.text()); });
  page.on('pageerror', err => errors.push(err.message));
  await page.addInitScript(() => {
    window.scrollWrites = 0;
    const native = Object.getOwnPropertyDescriptor(Element.prototype, 'scrollTop')!;
    Object.defineProperty(Element.prototype, 'scrollTop', {
      ...native, set(this: Element, value: number) {
        if (this.matches('[data-scroll]')) window.scrollWrites++;
        native.set!.call(this, value);
      },
    });
  });
  touch = await page.context().newCDPSession(page);
  await page.goto('/#/agents/' + stage.wave2.chatId + '/chat');
  await expect(pane()).toContainText('本班交接记录');
  await page.evaluate(() => document.fonts.ready);
  await expect.poll(() => pane().evaluate(box => box.scrollHeight - box.clientHeight)).toBeGreaterThan(500);
  await expect.poll(gap).toBeLessThanOrEqual(2);
});
test.afterEach(async () => {
  await context?.close();
  expect(errors).toEqual([]);
});

test('24px drag pauses writes at touchstart and keeps a shallow reading position', async () => {
  const b = (await pane().boundingBox())!;
  const y = b.y + b.height / 2;
  await point('touchStart', y);
  const before = await writes();
  await send('请确认接班人的工作窗口。');
  await expect(pane()).toContainText('回复：请确认接班人的工作窗口');
  expect(await writes()).toBe(before);
  await point('touchMove', y + 24);
  await point('touchEnd');
  await expect(jump()).toBeVisible();
  expect(await gap()).toBeGreaterThan(2);
  expect(await writes()).toBe(before);
});

test('inertia, a real router step, decoded attachment and final answer preserve the reading lock', async () => {
  const file = await page.evaluate(async project => {
    const canvas = document.createElement('canvas');
    canvas.width = 320; canvas.height = 160;
    const blob = await new Promise<Blob>(resolve => canvas.toBlob(b => resolve(b!), 'image/png'));
    const res = await fetch('/api/projects/' + project + '/files', { method: 'POST', body: blob, headers: {
      'Content-Type': 'application/octet-stream', 'X-File-Name': 'observation.png', 'X-File-Mime': 'image/png', 'X-File-Draft': '1',
    } });
    if (!res.ok) throw new Error(await res.text());
    return (await res.json()).file.id as string;
  }, stage.wave2.chatId);
  let release!: () => void;
  const decode = new Promise<void>(resolve => { release = resolve; });
  await page.route('**/files/' + file + '/raw', async route => { await decode; await route.continue(); });
  await swipe(180);
  await expect(jump()).toBeVisible();
  const before = await writes();
  await send('继续核对这个长回合的采样图。', [file]);
  await expect(pane()).toContainText('开始做');
  host.stdin.write('wave2-step\n');
  await expect(page.locator('[data-slot="router-activity"]').first()).toContainText('已 1 步');
  release();
  await pane().getByAltText('observation.png').evaluate(img => (img as HTMLImageElement).decode());
  await expect(page.getByRole('button', { name: '有新输出' })).toBeVisible();
  const screenshotDir = process.env.TYCHO_WAVE2A_SHOTS;
  if (screenshotDir) {
    const overflow = await page.locator('body *:visible').evaluateAll(nodes => nodes
      .filter(el => el.getBoundingClientRect().right > innerWidth + 0.5).map(el => el.tagName));
    expect(overflow).toEqual([]);
    await page.screenshot({ path: join(screenshotDir, '06-chat-reading-390.png') });
  }
  host.stdin.write('finish-chat\n');
  await expect(pane()).toContainText('采样图已核对，交接记录已更新。');
  expect(await writes()).toBe(before);
  expect(await gap()).toBeGreaterThan(2);
});

test('viewport growth and keyboard-sized shrinkage never resume following', async () => {
  await swipe(90);
  await expect(jump()).toBeVisible();
  const before = await writes();
  for (const height of [910, 610, 844]) {
    await page.setViewportSize({ width: 390, height });
    await expect.poll(() => page.evaluate(() => Math.round(visualViewport!.height))).toBe(height);
    await expect(jump()).toBeVisible();
  }
  await send('请确认视窗变化后的采样结果。');
  await expect(pane()).toContainText('回复：请确认视窗变化后的采样结果');
  expect(await writes()).toBe(before);
});

test('the jump button, End and an intentional native scroll to the physical bottom restore following', async () => {
  await swipe(100);
  await jump().tap();
  await expect.poll(gap).toBeLessThanOrEqual(2);
  await expect(jump()).toHaveCount(0);
  await swipe(100);
  await expect(jump()).toBeVisible();
  await pane().focus();
  await page.keyboard.press('End');
  await expect(jump()).toHaveCount(0);
  await expect.poll(gap).toBeLessThanOrEqual(2);
  await swipe(80);
  await expect(jump()).toBeVisible();
  await expect.poll(async () => {
    if (await gap() > 2) await swipe(-220);
    return jump().count();
  }).toBe(0);
  await expect.poll(gap).toBeLessThanOrEqual(2);
  await send('继续核对最近一组时刻。');
  await expect(pane()).toContainText('回复：继续核对最近一组时刻');
  await expect.poll(gap).toBeLessThanOrEqual(2);
});

test('queued frames from a previous conversation cannot move the current reader', async () => {
  // Hold the very next observer-scheduled frame until navigation has replaced its owner.
  await pane().evaluate(box => {
    const raf = window.requestAnimationFrame;
    const cancel = window.cancelAnimationFrame;
    const held = new Map<number, FrameRequestCallback>();
    let id = -1;
    window.requestAnimationFrame = fn => { held.set(id, fn); return id--; };
    window.cancelAnimationFrame = handle => { if (!held.has(handle)) cancel(handle); };
    window.releaseScrollFrames = () => { for (const fn of held.values()) fn(performance.now()); held.clear(); };
    (box.firstElementChild as HTMLElement).style.paddingBottom = '120px';
    return new Promise<void>(resolve => {
      const check = () => {
        if (!held.size) { raf(check); return; }
        window.requestAnimationFrame = raf;
        window.cancelAnimationFrame = cancel;
        resolve();
      };
      raf(check);
    });
  });
  await page.goto('/#/agents/' + stage.wave2.historyId + '/chat');
  await expect(page).toHaveURL(new RegExp(stage.wave2.historyId));
  await expect(page.locator('[data-slot="v1-chat-composer"] textarea')).toBeEnabled();
  await expect(pane()).not.toContainText('本班交接记录');
  await page.goto('/#/agents/' + stage.wave2.chatId + '/chat');
  await expect(pane()).toContainText('本班交接记录');
  await expect.poll(gap).toBeLessThanOrEqual(2);
  await swipe(100);
  await expect(jump()).toBeVisible();
  const before = await writes();
  await page.evaluate(() => window.releaseScrollFrames!());
  expect(await writes()).toBe(before);
  await expect(jump()).toBeVisible();
});

test('a reader who never touches follows incoming messages, delta growth and the final line', async () => {
  const before = await writes();
  await send('流式正对照：核验最新一条记录。');
  await expect(pane().getByText('终稿', { exact: true }).last()).toBeAttached();
  await expect(pane()).toContainText('流式正对照：核验最新一条记录');
  await expect.poll(gap).toBeLessThanOrEqual(2);
  await expect.poll(writes).toBeGreaterThan(before);
  await expect(jump()).toHaveCount(0);
});
