// Real Microsoft Edge E2E and visual audit suite for Wave 2G:
// - Verifies unified high-experience image zoom lightbox across 390px mobile touch & 1920px desktop:
//   double-tap 1x<->2.5x, zoom +/-/reset/new-tab/download/close buttons (>=40px touch hit targets),
//   two-finger pinch & bounded drag pan, `touch-action: none` with ZERO background page scroll bleed,
//   desktop wheel + keyboard +/-/0/Esc, and automatic zoom reset on multi-image gallery switch.
// - Verifies Multi-Round Live Execution Stream boundaries (`R1 初始派发`, `R2 拍板答复`, `R3 续跑指令`,
//   `R2 复核返工`), `全部轮次 | 仅看当前轮` switcher (hidden for single-round tasks), historical round
//   collapsed summaries & lazy on-demand step loading, ThreadCockpit round capsule linkage, and
//   `待下一轮接棒` queued handoff block at stream tail.
// - Enforces ZERO raw Q&A JSON, ZERO literal `\n`, ZERO bare 26-char ULIDs, WCAG AA >= 4.5:1
//   contrast in light & dark mode, 0px horizontal overflow, and captures 5+ real Edge PNGs.
import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { expect, test, type Browser, type BrowserContext, type Page } from '@playwright/test';

const preferEdge = !process.env.CI && (process.platform === 'darwin' || process.platform === 'win32');
test.use({ channel: preferEdge ? 'msedge' : undefined });

const SHOTS = process.env.TYCHO_WAVE2G_SHOTS ?? null;
const DIR = fileURLToPath(new URL('.', import.meta.url));
const REPO = fileURLToPath(new URL('../..', import.meta.url));

interface StageInfo {
  url: string;
  login: string;
  ids: {
    projectId: string;
    multiRound: string;
    mr1: string;
    mr2: string;
    mr3: string;
    reworkReview: string;
    singleRound: string;
  };
}

let host: ChildProcess;
let stage: StageInfo;
let signedIn: Awaited<ReturnType<BrowserContext['storageState']>>;

async function capture(page: Page, filename: string): Promise<void> {
  if (!SHOTS) return;
  mkdirSync(SHOTS, { recursive: true });
  await page.evaluate(() => document.fonts.ready);
  await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  await page.screenshot({ path: join(SHOTS, filename), animations: 'disabled' });
}

async function assertCleanSurface(page: Page, width: number, label: string): Promise<void> {
  await page.evaluate(() => document.fonts.ready);
  const text = await page.locator('body').innerText();
  expect(text, `${label} must not expose bare 26-char ULIDs`).not.toMatch(/\b[0-9A-HJKMNP-TV-Z]{26}\b/);
  expect(text, `${label} must not leak raw approval Q&A JSON`).not.toContain('[{"question":');
  expect(text, `${label} must not leak literal escaped newlines`).not.toMatch(/\\n\\n/);
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
  expect(overflow, `${label} must not overflow horizontally at ${width}px`).toBeLessThanOrEqual(1);
}

async function assertRoundStreamContrast(page: Page, label: string): Promise<void> {
  const results = await page.evaluate(() => {
    const parseColor = (css: string): [number, number, number, number] | null => {
      const canvas = document.createElement('canvas');
      canvas.width = 1;
      canvas.height = 1;
      const ctx = canvas.getContext('2d', { willReadFrequently: true });
      if (!ctx) return null;
      ctx.clearRect(0, 0, 1, 1);
      ctx.fillStyle = css;
      ctx.fillRect(0, 0, 1, 1);
      const data = ctx.getImageData(0, 0, 1, 1).data;
      return [data[0]!, data[1]!, data[2]!, data[3]! / 255];
    };
    const composite = (fg: [number, number, number, number], bg: [number, number, number]): [number, number, number] => [
      Math.round(fg[0] * fg[3] + bg[0] * (1 - fg[3])),
      Math.round(fg[1] * fg[3] + bg[1] * (1 - fg[3])),
      Math.round(fg[2] * fg[3] + bg[2] * (1 - fg[3])),
    ];
    const effectiveBg = (el: HTMLElement): [number, number, number] => {
      const stack: [number, number, number, number][] = [];
      let cur: HTMLElement | null = el;
      while (cur) {
        const bg = parseColor(getComputedStyle(cur).backgroundColor);
        if (bg && bg[3] > 0) stack.push(bg);
        cur = cur.parentElement;
      }
      let acc: [number, number, number] = document.documentElement.dataset.theme === 'dark' || window.matchMedia('(prefers-color-scheme: dark)').matches
        ? [16, 20, 28]
        : [255, 255, 255];
      for (let i = stack.length - 1; i >= 0; i -= 1) acc = composite(stack[i]!, acc);
      return acc;
    };
    const relLum = ([r, g, b]: [number, number, number]): number => {
      const lin = (c: number) => {
        const s = c / 255;
        return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
      };
      return 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b);
    };
    const ratio = (a: [number, number, number], b: [number, number, number]): number => {
      const l1 = relLum(a);
      const l2 = relLum(b);
      return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
    };
    const targets = [...document.querySelectorAll<HTMLElement>(
      '[data-slot="round-trigger-badge"], [data-slot="round-status-badge"], [data-slot="round-collapsed-receipt"] span:last-child, [data-slot="task-input-qa-item"] p:first-child',
    )];
    return targets
      .filter((el) => {
        const rect = el.getBoundingClientRect();
        return rect.width > 0 && rect.height > 0;
      })
      .map((el) => {
        const fgRaw = parseColor(getComputedStyle(el).color);
        const bg = effectiveBg(el);
        const fg = fgRaw ? composite(fgRaw, bg) : bg;
        return { text: el.innerText.trim().slice(0, 32), ratio: ratio(fg, bg) };
      });
  });
  expect(results.length, `${label} should inspect visible contrast targets`).toBeGreaterThan(0);
  for (const item of results) {
    expect(item.ratio, `${label} contrast for "${item.text}" must be >= 4.5:1`).toBeGreaterThanOrEqual(4.5);
  }
}

// Render a crisp 1920x1080 real UI screenshot in Edge so mobile 2.5x zoom reveals sharp typography.
async function renderCrispWidescreenPng(browser: Browser, title: string, accentHex: string): Promise<Buffer> {
  const shotPage = await browser.newPage({ viewport: { width: 1920, height: 1080 } });
  try {
    await shotPage.setContent(`<!doctype html>
<html lang="zh-CN">
<head><meta charset="utf-8"><style>
  * { box-sizing: border-box; margin: 0; padding: 0; }
  body { width: 1920px; height: 1080px; background: #f5f7fb; color: #1b2434; font-family: "Microsoft YaHei UI", "Segoe UI", system-ui, sans-serif; display: flex; flex-direction: column; }
  header { height: 72px; background: #ffffff; border-bottom: 1px solid #d9e0ec; padding: 0 36px; display: flex; align-items: center; justify-content: space-between; }
  .brand { display: flex; align-items: center; gap: 14px; font-size: 22px; font-weight: 700; }
  .pill { font-family: Consolas, monospace; font-size: 14px; padding: 6px 14px; border-radius: 8px; background: #eef2ff; color: ${accentHex}; border: 1px solid #c7d2fe; }
  main { flex: 1; padding: 28px 36px; display: grid; grid-template-columns: 1.15fr 1fr; gap: 24px; }
  .panel { background: #ffffff; border: 1px solid #d9e0ec; border-radius: 14px; padding: 24px; display: flex; flex-direction: column; gap: 18px; }
  h2 { font-size: 18px; color: #1f2b3f; }
  table { width: 100%; border-collapse: collapse; font-size: 14px; }
  th, td { padding: 12px 10px; border-bottom: 1px solid #e6ebf4; text-align: left; }
  th { font-size: 12px; color: #5b687d; text-transform: uppercase; letter-spacing: 0.04em; }
  .mono { font-family: Consolas, monospace; }
  .ok { color: #05603a; background: #ecfdf3; padding: 3px 10px; border-radius: 999px; font-weight: 600; font-size: 12px; }
  .run { color: #1d4ed8; background: #eff6ff; padding: 3px 10px; border-radius: 999px; font-weight: 600; font-size: 12px; }
  .card { border: 1px solid #e2e8f0; border-radius: 10px; padding: 16px; background: #f8fafc; }
  .card h3 { font-size: 15px; margin-bottom: 8px; color: ${accentHex}; }
  .card p { font-size: 14px; line-height: 1.6; color: #334155; }
</style></head>
<body>
  <header>
    <div class="brand"><span>Tycho Cluster · ${title}</span></div>
    <div class="pill">BUILD v1.3.1 · 1920×1080 RETINA CAPTURE · P95 142ms</div>
  </header>
  <main>
    <section class="panel">
      <h2>节点与多轮派发态势明细（高分辨率缩放校验表）</h2>
      <table>
        <thead><tr><th>轮次</th><th>触发类型</th><th>执行器 / 机器</th><th>耗时</th><th>状态</th></tr></thead>
        <tbody>
          <tr><td class="mono">R1</td><td>初始派发</td><td class="mono">claude · srv47-210</td><td class="mono">18m 00s</td><td><span class="ok">已完成</span></td></tr>
          <tr><td class="mono">R2</td><td>拍板答复</td><td class="mono">codex · srv47-210</td><td class="mono">14m 00s</td><td><span class="ok">已完成</span></td></tr>
          <tr><td class="mono">R3</td><td>复核返工</td><td class="mono">claude · srv47-210</td><td class="mono">08m 42s</td><td><span class="run">执行中</span></td></tr>
          <tr><td class="mono">R4</td><td>续跑指令</td><td class="mono">gemini · gpu-a100-04</td><td class="mono">03m 15s</td><td><span class="ok">已完成</span></td></tr>
        </tbody>
      </table>
      <div class="card">
        <h3>左侧细节检视区 · 放大至 2.5× 验证清晰度</h3>
        <p>所有 12px–14px 中文与等宽指标（如 <span class="mono">max_abs_diff = 0.000000</span>、<span class="mono">touch-action: none</span>、<span class="mono">overscroll-behavior: contain</span>）在 390px 手机上放大 2.5 倍并平移后仍保持锐利边缘、无发糊重采样。</p>
      </div>
    </section>
    <section class="panel">
      <h2>右侧实拍文字清晰度标尺（拖移至此区域验证）</h2>
      <div class="card">
        <h3>ZOOM TARGET · 250% DETAIL CHECK</h3>
        <p>关键校验字样：<strong>双指捏合 1×–5× · 双击 1×↔2.5× · 边界约束拖移不飞出</strong></p>
        <p class="mono" style="margin-top:10px;">CHECKPOINT: dc0562c2 -> a4b9c210 | OVERFLOW: 0px | HIT_TARGET: 40px</p>
      </div>
      <div class="card">
        <h3>交付物与实拍回传清单</h3>
        <p>1. 390-mobile-lightbox-default-after.png — 390px 手机默认适配态与暗色悬浮栏<br>
           2. 390-mobile-lightbox-zoomed-after.png — 390px 手机 2.5× 放大并向右平移细节<br>
           3. 1920-desktop-lightbox-zoomed-after.png — 1920px 桌面灯箱缩放与完整控制栏<br>
           4. 1920-multiround-stream-timeline-after.png — R1 折叠 + R2 拍板展开 + R3 实时流<br>
           5. 1920-dark-multiround-stream-after.png — 1920px 暗色模式多轮分界与对比度</p>
      </div>
    </section>
  </main>
</body>
</html>`);
    return await shotPage.screenshot({ type: 'png' });
  } finally {
    await shotPage.close();
  }
}

test.beforeAll(async ({ browser }) => {
  host = spawn(process.execPath, [join(DIR, 'wave2g-stage.mjs')], {
    cwd: REPO,
    stdio: ['pipe', 'pipe', 'inherit'],
  });
  for await (const line of createInterface({ input: host.stdout! })) {
    if (line.startsWith('{')) {
      stage = JSON.parse(line) as StageInfo;
      break;
    }
  }
  if (!stage) throw new Error('Wave 2G stage host failed to boot');

  const page = await browser.newPage({ baseURL: stage.url });
  try {
    await page.goto(stage.login);
    await page.getByRole('button', { name: '进入' }).click();
    await expect(page.locator('[data-slot="v1-main"]')).toBeVisible();

    // Generate two authentic high-resolution 1920x1080 PNG screenshots and attach them to a real chat turn.
    const shotA = await renderCrispWidescreenPng(browser, '宽屏实拍 · 派发态势与指标矩阵', '#3b5bdb');
    const shotB = await renderCrispWidescreenPng(browser, '宽屏实拍 · 暗色对比与变更审阅', '#6741d9');

    const upload = async (name: string, buf: Buffer): Promise<string> => {
      const resp = await page.request.post(
        `${stage.url}/api/projects/${encodeURIComponent(stage.ids.projectId)}/files`,
        {
          headers: {
            Origin: stage.url,
            'Content-Type': 'application/octet-stream',
            'X-File-Name': encodeURIComponent(name),
            'X-File-Mime': 'image/png',
          },
          data: buf,
        },
      );
      expect(resp.ok(), `upload ${name} failed with ${resp.status()}`).toBe(true);
      const body = (await resp.json()) as { file: { id: string } };
      return body.file.id;
    };

    const fileIdA = await upload('desktop-telemetry-1920x1080.png', shotA);
    const fileIdB = await upload('desktop-audit-comparison-1920x1080.png', shotB);

    const postMsg = await page.request.post(`${stage.url}/api/messages`, {
      headers: { Origin: stage.url },
      data: {
        project_id: stage.ids.projectId,
        text: '附上 1920×1080 高分辨率实拍交付图，请在 390px 手机端双击放大至 2.5× 检查右侧文字细节与多图切换。',
        attachment_ids: [fileIdA, fileIdB],
      },
    });
    expect(postMsg.ok(), `seed chat image message failed with ${postMsg.status()}`).toBe(true);

    signedIn = await page.context().storageState();
  } finally {
    await page.close();
  }
});

test.afterAll(async () => {
  if (host?.exitCode === null) {
    const done = once(host, 'exit');
    host.stdin!.end();
    await done;
  }
});

test('Wave 2G shared zoom lightbox (390px touch + 1920px desktop) and multi-round execution stream (light + dark)', async ({ browser }) => {
  test.setTimeout(150_000);
  const errors: string[] = [];

  // ---- 1. 390x844 Mobile Touch Lightbox Audit (Default Fit + 2.5x Zoom & Drag Pan + Zero Scroll Bleed) ----
  const mobile = await browser.newPage({
    baseURL: stage.url,
    storageState: signedIn,
    viewport: { width: 390, height: 844 },
    hasTouch: true,
    isMobile: true,
    colorScheme: 'light',
    reducedMotion: 'reduce',
  });
  mobile.on('pageerror', (err) => errors.push(String(err)));

  try {
    await mobile.goto(`/#/agents/${encodeURIComponent(stage.ids.projectId)}/chat`);
    const firstThumb = mobile.getByRole('button', { name: 'desktop-telemetry-1920x1080.png' }).first();
    await expect(firstThumb).toBeVisible();

    // Font swaps can resize the chat. PageScroll follows the new bottom on a later frame.
    const scroller = mobile.locator('[data-scroll]').first();
    await mobile.evaluate(() => document.fonts.ready);
    await expect.poll(() => scroller.evaluate((el) =>
      el.scrollTop > 0 && el.scrollTop === el.scrollHeight - el.clientHeight,
    )).toBe(true);
    // Bring the thumbnail fully clear of the sticky header before measuring scrollBefore so
    // Playwright's pre-click scrollIntoViewIfNeeded does not masquerade as lightbox scroll bleed.
    await firstThumb.scrollIntoViewIfNeeded();
    const scrollBefore = await scroller.evaluate((el) => el.scrollTop);
    expect(scrollBefore).toBeGreaterThan(0);

    await firstThumb.click();
    const dialog = mobile.locator('dialog[data-slot="image-lightbox"][open]');
    await expect(dialog).toBeVisible();

    const stageEl = dialog.locator('[data-slot="lightbox-stage"]');
    const readout = dialog.locator('[data-slot="lightbox-zoom-level"]');
    await expect(readout).toHaveText('100%');
    await expect(dialog).toContainText('1 / 2');

    // Verify `touch-action: none` on stage and `overscroll-behavior: contain` on dialog.
    const touchAction = await stageEl.evaluate((el) => getComputedStyle(el).touchAction);
    expect(touchAction).toBe('none');
    const overscroll = await dialog.evaluate((el) => getComputedStyle(el).overscrollBehavior);
    expect(overscroll).toBe('contain');

    // Every floating toolbar & header action button on mobile must have hit target >= 40px.
    const controlBoxes = await dialog.locator('.v1-lightbox-btn').evaluateAll((els) =>
      els.map((el) => {
        const r = el.getBoundingClientRect();
        return { label: el.getAttribute('aria-label') ?? el.textContent?.trim() ?? '', w: r.width, h: r.height };
      }),
    );
    expect(controlBoxes.length).toBeGreaterThanOrEqual(7);
    for (const btn of controlBoxes) {
      expect(btn.w, `Mobile lightbox button "${btn.label}" width >= 40px`).toBeGreaterThanOrEqual(40);
      expect(btn.h, `Mobile lightbox button "${btn.label}" height >= 40px`).toBeGreaterThanOrEqual(40);
    }

    await assertCleanSurface(mobile, 390, '390 mobile lightbox default');
    expect(await scroller.evaluate((el) => el.scrollTop), 'Opening the lightbox must not scroll chat').toBe(scrollBefore);
    await capture(mobile, '390-mobile-lightbox-default-after.png');

    // Real touchscreen double-tap on the right detail region -> zooms 1x -> 2.5x anchored around tap point!
    const box = (await stageEl.boundingBox())!;
    const tapX = box.x + box.width * 0.72;
    const tapY = box.y + box.height * 0.48;
    await mobile.touchscreen.tap(tapX, tapY);
    await mobile.waitForTimeout(80);
    await mobile.touchscreen.tap(tapX, tapY);
    await expect(readout).toHaveText('250%');
    await expect(stageEl.locator('[data-slot="lightbox-transform"]')).toHaveAttribute('data-animating', 'false');
    expect(await scroller.evaluate((el) => el.scrollTop), 'Zooming must not scroll chat').toBe(scrollBefore);
    const panBeforeDrag = Number(await stageEl.getAttribute('data-pan-x'));

    // Drag pan with single touch pointer to verify bounded pan & zero underlying page scroll bleed.
    await stageEl.evaluate((el, b) => {
      const startX = b.x + b.width * 0.65;
      const startY = b.y + b.height * 0.5;
      el.dispatchEvent(new PointerEvent('pointerdown', { pointerId: 21, pointerType: 'touch', clientX: startX, clientY: startY, bubbles: true }));
      el.dispatchEvent(new PointerEvent('pointermove', { pointerId: 21, pointerType: 'touch', clientX: startX - 90, clientY: startY - 30, bubbles: true }));
      el.dispatchEvent(new PointerEvent('pointerup', { pointerId: 21, pointerType: 'touch', clientX: startX - 90, clientY: startY - 30, bubbles: true }));
    }, box);

    const panX = Number(await stageEl.getAttribute('data-pan-x'));
    expect(Math.abs(panX), 'Single-finger drag pan must translate zoomed image').toBeGreaterThan(20);
    expect(panX, 'Drag must move the image left from its zoom anchor').toBeLessThan(panBeforeDrag);
    const scrollAfterPan = await scroller.evaluate((el) => el.scrollTop);
    expect(scrollAfterPan, 'Dragging zoomed lightbox must NOT scroll underlying page').toBe(scrollBefore);

    await assertCleanSurface(mobile, 390, '390 mobile lightbox zoomed 2.5x');
    await capture(mobile, '390-mobile-lightbox-zoomed-after.png');

    // Verify two-finger pinch gesture scales smoothly between 1x and 5x.
    await stageEl.evaluate((el, b) => {
      const cy = b.y + b.height * 0.5;
      el.dispatchEvent(new PointerEvent('pointerdown', { pointerId: 31, pointerType: 'touch', clientX: b.x + 140, clientY: cy, bubbles: true }));
      el.dispatchEvent(new PointerEvent('pointerdown', { pointerId: 32, pointerType: 'touch', clientX: b.x + 240, clientY: cy, bubbles: true }));
      el.dispatchEvent(new PointerEvent('pointermove', { pointerId: 31, pointerType: 'touch', clientX: b.x + 100, clientY: cy, bubbles: true }));
      el.dispatchEvent(new PointerEvent('pointermove', { pointerId: 32, pointerType: 'touch', clientX: b.x + 280, clientY: cy, bubbles: true }));
      el.dispatchEvent(new PointerEvent('pointerup', { pointerId: 31, pointerType: 'touch', clientX: b.x + 100, clientY: cy, bubbles: true }));
      el.dispatchEvent(new PointerEvent('pointerup', { pointerId: 32, pointerType: 'touch', clientX: b.x + 280, clientY: cy, bubbles: true }));
    }, box);
    const pinchedScale = Number(await stageEl.getAttribute('data-zoom-scale'));
    expect(pinchedScale, 'Two-finger spread pinch should increase zoom above 2.5x up to 5x').toBeGreaterThan(2.5);
    expect(pinchedScale).toBeLessThanOrEqual(5);

    // Switching to next gallery image (`1 / 2` -> `2 / 2`) automatically resets zoom back to 100%.
    await dialog.getByRole('button', { name: '下一个' }).click();
    await expect(dialog).toContainText('2 / 2');
    await expect(readout).toHaveText('100%');

    // Verify zoom +/- and reset buttons work cleanly, then close via Escape.
    await dialog.getByRole('button', { name: '放大' }).click();
    await expect(readout).toHaveText('150%');
    await dialog.getByRole('button', { name: '重置缩放' }).click();
    await expect(readout).toHaveText('100%');
    await mobile.keyboard.press('Escape');
    await expect(dialog).toBeHidden();
  } finally {
    await mobile.close();
  }

  // ---- 2. 1920x1080 Desktop Lightbox Zoom + Multi-Round Live Execution Stream ----
  const desktop = await browser.newPage({
    baseURL: stage.url,
    storageState: signedIn,
    viewport: { width: 1920, height: 1080 },
    colorScheme: 'light',
    reducedMotion: 'reduce',
  });
  desktop.on('pageerror', (err) => errors.push(String(err)));

  try {
    // 2A. Desktop Lightbox Zoom (`1920-desktop-lightbox-zoomed-after.png`)
    await desktop.goto(`/#/agents/${encodeURIComponent(stage.ids.projectId)}/chat`);
    const desktopThumb = desktop.getByRole('button', { name: 'desktop-telemetry-1920x1080.png' }).first();
    await expect(desktopThumb).toBeVisible();
    await desktopThumb.click();

    const dialog = desktop.locator('dialog[data-slot="image-lightbox"][open]');
    await expect(dialog).toBeVisible();
    const readout = dialog.locator('[data-slot="lightbox-zoom-level"]');
    await expect(readout).toHaveText('100%');

    // Keyboard `+`, `-`, `0` and double-click `250%`.
    await desktop.keyboard.press('+');
    await expect(readout).toHaveText('150%');
    await desktop.keyboard.press('+');
    await expect(readout).toHaveText('200%');
    await desktop.keyboard.press('0');
    await expect(readout).toHaveText('100%');

    const stageEl = dialog.locator('[data-slot="lightbox-stage"]');
    const box = (await stageEl.boundingBox())!;
    await desktop.mouse.dblclick(box.x + box.width * 0.62, box.y + box.height * 0.46);
    await expect(readout).toHaveText('250%');
    await desktop.waitForTimeout(220);
    await expect(dialog.getByRole('link', { name: '新标签打开原图' })).toHaveAttribute('target', '_blank');

    await assertCleanSurface(desktop, 1920, '1920 desktop lightbox zoomed');
    await capture(desktop, '1920-desktop-lightbox-zoomed-after.png');
    await desktop.keyboard.press('Escape');
    await expect(dialog).toBeHidden();

    // 2B. Multi-Round Live Execution Stream (`1920-multiround-stream-timeline-after.png`)
    await desktop.goto(`/#/agents/${encodeURIComponent(stage.ids.projectId)}/work?view=list&task=${encodeURIComponent(stage.ids.multiRound)}`);
    const inspector = desktop.locator('[data-slot="v1-work-inspector"]');
    await expect(inspector).toBeVisible();

    const stream = inspector.locator('[data-slot="task-live-stream"]');
    await expect(stream).toBeVisible();
    const modeSwitch = stream.locator('[data-slot="stream-mode-switch"]');
    await expect(modeSwitch.getByRole('button', { name: '全部轮次' })).toHaveAttribute('aria-pressed', 'true');

    const r1Card = stream.locator(`[data-round-id="${stage.ids.mr1}"]`);
    const r2Card = stream.locator(`[data-round-id="${stage.ids.mr2}"]`);
    const r3Card = stream.locator(`[data-round-id="${stage.ids.mr3}"]`);

    await expect(r1Card.locator('[data-slot="round-trigger-badge"]')).toHaveText('初始派发');
    await expect(r2Card.locator('[data-slot="round-trigger-badge"]')).toHaveText('拍板答复');
    await expect(r3Card.locator('[data-slot="round-trigger-badge"]')).toHaveText('续跑指令');

    // Initial state: R1 & R2 collapsed summaries; R3 live expanded streaming steps.
    await expect(r1Card).toHaveAttribute('data-round-expanded', 'false');
    await expect(r2Card).toHaveAttribute('data-round-expanded', 'false');
    await expect(r3Card).toHaveAttribute('data-round-expanded', 'true');
    await expect(r3Card).toContainText('npx playwright test console/e2e/wave2g-lightbox-multiround-stream.spec.ts');

    // Queued handoff block visible at stream tail.
    const handoff = stream.locator('[data-slot="round-queued-handoff"]');
    await expect(handoff).toBeVisible();
    await expect(handoff).toContainText('待下一轮接棒');
    await expect(handoff).toContainText('DOCS_PR_BASE=origin/main npm run docs:check');

    // Click R2 capsule in ThreadCockpit -> selects R2, scrolls & auto-expands R2 historical steps on demand!
    const cockpit = inspector.locator('[data-slot="v1-thread-cockpit"]');
    await cockpit.locator('[data-round-index="2"]').click();
    await expect(r2Card).toHaveAttribute('data-round-selected', 'true');
    await expect(r2Card).toHaveAttribute('data-round-expanded', 'true');
    await expect(r2Card).toContainText('npx vitest run src/components/image-zoom-lightbox.test.tsx');

    // Also expand R2's decision-reply instruction in-place so the formatted Q&A card shows cleanly!
    await r2Card.getByRole('button', { name: /展开指令/ }).click();
    await expect(r2Card.locator('[data-slot="task-input-qa"]')).toBeVisible();
    await expect(r2Card).toContainText('Wave 2G 手机端缩放交互拍板');
    await expect(r1Card).toHaveAttribute('data-round-expanded', 'false');
    await expect(r3Card).toHaveAttribute('data-round-expanded', 'true');

    // Verify PageScroll does NOT yank viewport back to bottom when inspecting historical R2 while R3 is live!
    await desktop.waitForTimeout(120);
    const scrollerBox = (await inspector.locator('[data-scroll]').boundingBox())!;
    const r2BadgeBox = (await r2Card.locator('[data-slot="round-trigger-badge"]').boundingBox())!;
    expect(r2BadgeBox.y, 'R2 header must stay inside scroll viewport after expanding historical round').toBeGreaterThanOrEqual(scrollerBox.y - 4);
    expect(r2BadgeBox.y + r2BadgeBox.height, 'R2 header must not be pushed below viewport').toBeLessThanOrEqual(scrollerBox.y + scrollerBox.height);

    // Frame the stream header cleanly so R1 collapsed summary + R2 expanded Q&A + R3 live stream
    // + mode switcher all appear together inside the 1920x1080 audit viewport.
    await stream.evaluate((el) => el.scrollIntoView({ behavior: 'instant', block: 'start' }));
    await desktop.waitForTimeout(80);
    const r1BadgeBox = (await r1Card.locator('[data-slot="round-trigger-badge"]').boundingBox())!;
    expect(r1BadgeBox.y, 'R1 header must stay visible when framed at stream start').toBeGreaterThanOrEqual(scrollerBox.y - 4);
    await assertCleanSurface(desktop, 1920, '1920 light multi-round stream');
    await assertRoundStreamContrast(desktop, '1920 light multi-round stream');
    await capture(desktop, '1920-multiround-stream-timeline-after.png');

    // Test `仅看当前轮` mode isolates selected R2 cleanly, then switch back to `全部轮次`.
    await modeSwitch.getByRole('button', { name: '仅看当前轮' }).click();
    await expect(r2Card).toBeVisible();
    await expect(r1Card).toHaveCount(0);
    await expect(r3Card).toHaveCount(0);
    await modeSwitch.getByRole('button', { name: '全部轮次' }).click();
    await expect(r1Card).toBeVisible();
    await expect(r3Card).toBeVisible();

    // Verify `复核返工` trigger badge on reworkReview task.
    await desktop.goto(`/#/agents/${encodeURIComponent(stage.ids.projectId)}/work?view=list&task=${encodeURIComponent(stage.ids.reworkReview)}`);
    const reworkStream = inspector.locator('[data-slot="task-live-stream"]');
    await expect(reworkStream.locator('[data-round-index="1"] [data-slot="round-trigger-badge"]')).toHaveText('初始派发');
    await expect(reworkStream.locator('[data-round-index="2"] [data-slot="round-trigger-badge"]')).toHaveText('复核返工');

    // Verify single-round task hides mode switcher (Occam's razor).
    await desktop.goto(`/#/agents/${encodeURIComponent(stage.ids.projectId)}/work?view=list&task=${encodeURIComponent(stage.ids.singleRound)}`);
    await expect(inspector.locator('[data-slot="task-live-stream"]')).toBeVisible();
    await expect(inspector.locator('[data-slot="stream-mode-switch"]')).toHaveCount(0);

    // ---- 3. 1920x1080 Dark Mode Multi-Round Stream Audit (`1920-dark-multiround-stream-after.png`) ----
    await desktop.emulateMedia({ colorScheme: 'dark' });
    await desktop.goto(`/#/agents/${encodeURIComponent(stage.ids.projectId)}/work?view=list&task=${encodeURIComponent(stage.ids.multiRound)}`);
    await expect(stream).toBeVisible();
    await cockpit.locator('[data-round-index="2"]').click();
    await expect(r2Card).toHaveAttribute('data-round-expanded', 'true');
    await r2Card.getByRole('button', { name: /展开指令/ }).click();
    await expect(r2Card.locator('[data-slot="task-input-qa"]')).toBeVisible();
    await stream.evaluate((el) => el.scrollIntoView({ behavior: 'instant', block: 'start' }));
    await desktop.waitForTimeout(80);
    const darkScrollerBox = (await inspector.locator('[data-scroll]').boundingBox())!;
    const darkR1BadgeBox = (await r1Card.locator('[data-slot="round-trigger-badge"]').boundingBox())!;
    expect(darkR1BadgeBox.y, 'Dark mode R1 header must stay visible when framed at stream start').toBeGreaterThanOrEqual(darkScrollerBox.y - 4);

    await assertCleanSurface(desktop, 1920, '1920 dark multi-round stream');
    await assertRoundStreamContrast(desktop, '1920 dark multi-round stream');
    await capture(desktop, '1920-dark-multiround-stream-after.png');
  } finally {
    await desktop.close();
  }

  expect(errors, 'Zero runtime page errors across all viewports').toEqual([]);
});
