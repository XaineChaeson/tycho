// Real Microsoft Edge E2E regression & visual proof suite for v1.3.3 independent critic fixes:
// - P1-1: 390x844 dark mobile touch + `--blink-settings=minimumFontSize=20` with multi-line router
//   halted error + pinned decisions strip + cross-agent receipt:
//   * diagnostic & recovery buttons stack vertically (zero narrow text-column crush)
//   * long diagnostic folds behind `<details>` by default and reveals full trace on demand
//   * transcript scroll container keeps >= 220px visible height (never crushed to 0px)
//   * cross-agent receipt can be read, expanded, and collapsed; recovery buttons >= 40px & hit-tested
// - P1-2: Selected main-agent and sub-lead capsule pending count badges meet >= 4.5:1 WCAG AA
//   contrast in both light and dark themes (eliminating 1.445:1 brown-on-indigo regression).
// - P2: Agent Settings -> Execution & Models global router/tier links reach >= 40px touch height
//   with clear spacing on 390x844 mobile touch.
import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { expect, test, type BrowserContext, type Locator, type Page } from '@playwright/test';

const preferEdge = !process.env.CI && (process.platform === 'darwin' || process.platform === 'win32');
const DIR = fileURLToPath(new URL('.', import.meta.url));
const REPO = fileURLToPath(new URL('../..', import.meta.url));
const SHOTS = process.env.TYCHO_V133_P1_SHOTS ?? null;

interface StageInfo {
  url: string;
  login: string;
  primaryAgentId: string;
  haltedAgentId: string;
  leadId: string;
}

let host: ChildProcess;
let stage: StageInfo;
let signedIn: Awaited<ReturnType<BrowserContext['storageState']>>;

function luminance(rgb: readonly [number, number, number]): number {
  const [r, g, b] = rgb.map((byte) => {
    const v = byte / 255;
    return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
}

function contrastRatio(a: readonly [number, number, number], b: readonly [number, number, number]): number {
  const la = luminance(a);
  const lb = luminance(b);
  return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05);
}

async function resolveCssRgb(page: Page, color: string): Promise<[number, number, number]> {
  return page.evaluate((value) => {
    const canvas = document.createElement('canvas');
    canvas.width = 1;
    canvas.height = 1;
    const ctx = canvas.getContext('2d')!;
    ctx.fillStyle = value;
    ctx.fillRect(0, 0, 1, 1);
    const [r, g, b] = ctx.getImageData(0, 0, 1, 1).data;
    return [r!, g!, b!] as [number, number, number];
  }, color);
}

async function assertHitTestable(locator: Locator, label: string): Promise<void> {
  const result = await locator.evaluate((el) => {
    const rect = el.getBoundingClientRect();
    const cx = rect.left + rect.width / 2;
    const cy = rect.top + rect.height / 2;
    const top = document.elementFromPoint(cx, cy);
    return {
      inViewport: cx >= 0 && cy >= 0 && cx <= window.innerWidth && cy <= window.innerHeight,
      hitOk: Boolean(top && (el === top || el.contains(top) || top.contains(el))),
      topTag: top?.tagName ?? null,
    };
  });
  expect(result.inViewport, `${label}: must be inside viewport`).toBe(true);
  expect(result.hitOk, `${label}: must not be occluded (hit ${result.topTag})`).toBe(true);
}

test.beforeAll(async ({ playwright }) => {
  host = spawn(process.execPath, [join(DIR, 'v133-critic-p1-stage.mjs')], {
    cwd: REPO,
    stdio: ['pipe', 'pipe', 'inherit'],
  });
  for await (const line of createInterface({ input: host.stdout! })) {
    if (line.startsWith('{')) {
      stage = JSON.parse(line) as StageInfo;
      break;
    }
  }
  if (!stage) throw new Error('v1.3.3 critic P1 stage failed to boot');

  const browser = await playwright.chromium.launch(preferEdge ? { channel: 'msedge' } : {});
  try {
    const page = await browser.newPage({ baseURL: stage.url });
    await page.goto(stage.login);
    await page.getByRole('button', { name: '进入' }).click();
    await expect(page.locator('[data-slot="v1-main"]')).toBeVisible();
    // Wait until the real failing router has emitted its multi-line error into `/api/state`.
    await expect.poll(async () => page.evaluate(async () => {
      const res = await fetch('/api/state');
      const data = await res.json();
      return Boolean(data?.router?.error || data?.router?.projects?.some((p: { error?: string | null }) => p.error));
    }), { timeout: 20_000 }).toBe(true);
    signedIn = await page.context().storageState();
  } finally {
    await browser.close();
  }
});

test.afterAll(async () => {
  if (host?.exitCode === null) {
    const done = once(host, 'exit');
    host.stdin!.end();
    await done;
  }
});

test('P1-1: 390x844 dark touch + minimumFontSize=20 halted chat stays readable with expandable receipt and vertical actions', async ({ playwright }) => {
  const browser = await playwright.chromium.launch({
    ...(preferEdge ? { channel: 'msedge' } : {}),
    args: ['--blink-settings=minimumFontSize=20'],
  });
  const errors: string[] = [];
  try {
    const context = await browser.newContext({
      baseURL: stage.url,
      storageState: signedIn,
      viewport: { width: 390, height: 844 },
      colorScheme: 'dark',
      hasTouch: true,
      isMobile: true,
      reducedMotion: 'reduce',
    });
    const page = await context.newPage();
    page.on('pageerror', (err) => errors.push(String(err)));

    await page.goto(`/#/agents/${stage.haltedAgentId}/chat`);
    await page.evaluate(() => document.fonts.ready);

    // Verify native Blink minimumFontSize=20 actually took effect.
    const haltedCard = page.locator('[data-slot="v1-chat-router-stopped"]');
    await expect(haltedCard).toBeVisible();
    const minFontApplied = await haltedCard.evaluate((el) => parseFloat(getComputedStyle(el).fontSize));
    expect(minFontApplied, 'minimumFontSize=20 must be active').toBeGreaterThanOrEqual(20);

    // Verify pinned decisions strip is visible simultaneously.
    await expect(page.locator('[data-slot="v1-chat-pinned-decisions"]')).toBeVisible();

    // Verify zero horizontal overflow.
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
    expect(overflow, '390x844 dark minFont=20 zero horizontal overflow').toBeLessThanOrEqual(1);

    // Verify transcript scroller keeps generous readable height (>= 220px, never crushed to 0px).
    const scroller = page.locator('[data-scroll]').filter({ has: page.getByRole('log') });
    await expect(scroller).toBeVisible();
    const scrollerBox = (await scroller.boundingBox())!;
    expect(scrollerBox.height, 'Chat transcript scroll height must be >= 220px').toBeGreaterThanOrEqual(220);

    // Verify halted diagnostic folds behind closed `<details>` by default, clamps to 1-2 lines, and stacks vertically above actions.
    const details = haltedCard.locator('[data-slot="v1-chat-router-error-details"]');
    await expect(details).toBeVisible();
    await expect(details).not.toHaveAttribute('open', '');
    const summaryBox = (await details.locator('summary').boundingBox())!;
    const haltedCardBox = (await haltedCard.boundingBox())!;
    expect(summaryBox.width, 'Halted summary must use full card width instead of a narrow side column').toBeGreaterThanOrEqual(280);
    expect(summaryBox.height, 'Collapsed halted summary must clamp to 1-2 lines instead of showing full stack trace').toBeLessThanOrEqual(96);
    expect(haltedCardBox.height, 'Collapsed halted card must remain compact on 390x844 minFont=20').toBeLessThanOrEqual(170);

    const restartBtn = haltedCard.getByRole('button', { name: '重启驱动' });
    const settingsLink = haltedCard.getByRole('link', { name: '检查设置' });
    await restartBtn.scrollIntoViewIfNeeded();
    const restartBox = (await restartBtn.boundingBox())!;
    const settingsBox = (await settingsLink.boundingBox())!;
    expect(restartBox.y, 'Recovery actions must stack below diagnostic summary on narrow mobile').toBeGreaterThanOrEqual(summaryBox.y + summaryBox.height - 2);
    expect(restartBox.height, 'Restart button touch height >= 40px').toBeGreaterThanOrEqual(40);
    expect(settingsBox.height, 'Settings link touch height >= 40px').toBeGreaterThanOrEqual(40);
    await assertHitTestable(restartBtn, 'P1-1 restart button');
    await assertHitTestable(settingsLink, 'P1-1 settings link');

    // Switch transcript into reading mode (real wheel gesture) and verify cross-agent receipt can be read, expanded, and collapsed.
    await page.mouse.move(scrollerBox.x + scrollerBox.width / 2, scrollerBox.y + scrollerBox.height / 2);
    await page.mouse.wheel(0, -1200);
    await scroller.evaluate((el) => { el.scrollTop = 0; });
    const receipt = page.locator('[data-slot="v1-chat-cross-agent"]');
    await receipt.scrollIntoViewIfNeeded();
    await expect(receipt).toBeVisible();
    const revealBtn = receipt.getByText('展开正文');
    await revealBtn.click();
    await expect(receipt).toContainText('slot_state');
    await expect(receipt.getByText('收起正文')).toBeVisible();
    await receipt.evaluate((el) => el.scrollIntoView({ block: 'start', behavior: 'instant' }));

    // Capture the clean mobile halted-chat proof with expanded cross-agent receipt + compact halted card + visible actions.
    if (SHOTS) {
      mkdirSync(SHOTS, { recursive: true });
      await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
      await page.screenshot({ path: join(SHOTS, 'p1-1-mobile-halted-readable.png'), animations: 'disabled' });
    }

    // Verify receipt collapses back cleanly AND halted diagnostic details expand/collapse cleanly.
    await receipt.getByText('收起正文').click();
    await expect(receipt.getByText('展开正文')).toBeVisible();
    await details.locator('summary').click();
    await expect(details).toHaveAttribute('open', '');
    await expect(details).toContainText('ERR_INVALID_ARG_TYPE');
    await details.locator('summary').click();
    await expect(details).not.toHaveAttribute('open', '');

    expect(errors).toEqual([]);
    await context.close();
  } finally {
    await browser.close();
  }
});

test('P1-2: selected main-agent and sub-lead pending count badges pass >= 4.5:1 WCAG AA in light and dark themes', async ({ playwright }) => {
  const browser = await playwright.chromium.launch(preferEdge ? { channel: 'msedge' } : {});
  const errors: string[] = [];
  const shots: Buffer[] = [];
  try {
    for (const theme of ['light', 'dark'] as const) {
      const context = await browser.newContext({
        baseURL: stage.url,
        storageState: signedIn,
        viewport: { width: 1280, height: 760 },
        colorScheme: theme,
        reducedMotion: 'reduce',
      });
      const page = await context.newPage();
      page.on('pageerror', (err) => errors.push(String(err)));
      await page.goto(`/#/agents/${stage.primaryAgentId}/chat`);
      await page.evaluate(() => document.fonts.ready);

      const bar = page.locator('[data-slot="v1-lead-capsule-bar"]');
      await expect(bar).toBeVisible();

      // 1. Check selected Main Agent capsule pending badge contrast.
      const mainTab = bar.getByRole('tab', { name: /主智能体/ });
      await expect(mainTab).toHaveAttribute('aria-selected', 'true');
      const mainBadge = mainTab.locator('[data-slot="v1-lead-pending-badge"]');
      await expect(mainBadge).toHaveText('2');
      const mainStyles = await mainBadge.evaluate((el) => {
        const cs = getComputedStyle(el);
        const parentCs = getComputedStyle(el.parentElement!);
        return { fg: cs.color, bg: cs.backgroundColor, capsuleBg: parentCs.backgroundColor };
      });
      const mainFg = await resolveCssRgb(page, mainStyles.fg);
      const mainBg = await resolveCssRgb(page, mainStyles.bg);
      const mainCapsuleBg = await resolveCssRgb(page, mainStyles.capsuleBg);
      const mainTextRatio = contrastRatio(mainFg, mainBg);
      const mainSurfaceRatio = contrastRatio(mainBg, mainCapsuleBg);
      expect(mainTextRatio, `${theme} selected main-agent badge text contrast (${mainTextRatio.toFixed(2)}:1)`).toBeGreaterThanOrEqual(4.5);
      expect(mainSurfaceRatio, `${theme} selected main-agent badge vs capsule contrast (${mainSurfaceRatio.toFixed(2)}:1)`).toBeGreaterThanOrEqual(3);

      if (SHOTS) {
        await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
        shots.push(await page.screenshot({ clip: { x: 0, y: 0, width: 1280, height: 220 }, animations: 'disabled' }));
      }

      // 2. Switch to Sub-Lead capsule and check its selected pending badge contrast.
      const leadTab = bar.getByRole('tab', { name: /发布总控分管/ });
      await leadTab.click();
      await expect(leadTab).toHaveAttribute('aria-selected', 'true');
      const leadBadge = leadTab.locator('[data-slot="v1-lead-pending-badge"]');
      await expect(leadBadge).toHaveText('2');
      const leadStyles = await leadBadge.evaluate((el) => {
        const cs = getComputedStyle(el);
        const parentCs = getComputedStyle(el.parentElement!);
        return { fg: cs.color, bg: cs.backgroundColor, capsuleBg: parentCs.backgroundColor };
      });
      const leadFg = await resolveCssRgb(page, leadStyles.fg);
      const leadBg = await resolveCssRgb(page, leadStyles.bg);
      const leadCapsuleBg = await resolveCssRgb(page, leadStyles.capsuleBg);
      const leadTextRatio = contrastRatio(leadFg, leadBg);
      const leadSurfaceRatio = contrastRatio(leadBg, leadCapsuleBg);
      expect(leadTextRatio, `${theme} selected sub-lead badge text contrast (${leadTextRatio.toFixed(2)}:1)`).toBeGreaterThanOrEqual(4.5);
      expect(leadSurfaceRatio, `${theme} selected sub-lead badge vs capsule contrast (${leadSurfaceRatio.toFixed(2)}:1)`).toBeGreaterThanOrEqual(3);

      if (SHOTS) {
        await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
        shots.push(await page.screenshot({ clip: { x: 0, y: 0, width: 1280, height: 220 }, animations: 'disabled' }));
      }
      await context.close();
    }

    // Compose a 4-strip proof sheet (Light main, Light sub-lead, Dark main, Dark sub-lead).
    if (SHOTS && shots.length === 4) {
      mkdirSync(SHOTS, { recursive: true });
      const board = await browser.newPage({ viewport: { width: 1280, height: 880 } });
      await board.setContent(
        shots.map((buf) => `<img width="1280" height="220" alt="" src="data:image/png;base64,${buf.toString('base64')}" />`).join(''),
      );
      await board.addStyleTag({ content: 'body{margin:0;background:#111}img{display:block;border-bottom:1px solid #444}' });
      await board.locator('img').evaluateAll((imgs) => Promise.all(imgs.map((img) => (img as HTMLImageElement).decode())));
      await board.screenshot({ path: join(SHOTS, 'p1-2-light-dark-selected-badge.png') });
      await board.close();
    }
    expect(errors).toEqual([]);
  } finally {
    await browser.close();
  }
});

test('P2: 390x844 mobile touch Agent Settings Execution & Models global links reach >= 40px with clear spacing', async ({ playwright }) => {
  const browser = await playwright.chromium.launch(preferEdge ? { channel: 'msedge' } : {});
  const errors: string[] = [];
  try {
    const context = await browser.newContext({
      baseURL: stage.url,
      storageState: signedIn,
      viewport: { width: 390, height: 844 },
      colorScheme: 'light',
      hasTouch: true,
      isMobile: true,
      reducedMotion: 'reduce',
    });
    const page = await context.newPage();
    page.on('pageerror', (err) => errors.push(String(err)));

    await page.goto(`/#/agents/${stage.primaryAgentId}/settings?section=runtime`);
    await page.evaluate(() => document.fonts.ready);

    const linksWrap = page.locator('[data-slot="v1-runtime-global-links"]');
    await expect(linksWrap).toBeVisible();
    await linksWrap.scrollIntoViewIfNeeded();

    const links = await linksWrap.getByRole('link').all();
    expect(links).toHaveLength(2);
    const boxes = [];
    for (let i = 0; i < links.length; i += 1) {
      const box = (await links[i]!.boundingBox())!;
      expect(box.height, `Global router link ${i} touch height must be >= 40px`).toBeGreaterThanOrEqual(40);
      await assertHitTestable(links[i]!, `P2 global router link ${i}`);
      boxes.push(box);
    }

    // Check clear separation between the two links (either horizontal >= 8px or vertical >= 6px, zero overlap).
    const [a, b] = [boxes[0]!, boxes[1]!];
    const sameRow = Math.abs(a.y - b.y) < 12;
    if (sameRow) {
      expect(b.x - (a.x + a.width), 'Horizontal spacing between global links').toBeGreaterThanOrEqual(8);
    } else {
      expect(b.y - (a.y + a.height), 'Vertical spacing between stacked global links').toBeGreaterThanOrEqual(6);
    }

    // Also verify Card 3 bridge links meet >= 40px touch height.
    const bridgeLinks = await page.locator('[data-slot="v1-agent-runtime-dispatch-bridge"] a').all();
    for (let i = 0; i < bridgeLinks.length; i += 1) {
      const box = (await bridgeLinks[i]!.boundingBox())!;
      expect(box.height, `Dispatch bridge link ${i} touch height must be >= 40px`).toBeGreaterThanOrEqual(40);
    }

    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
    expect(overflow, '390x844 mobile settings zero horizontal overflow').toBeLessThanOrEqual(1);

    if (SHOTS) {
      mkdirSync(SHOTS, { recursive: true });
      await page.locator('[data-slot="v1-agent-router-config"]').scrollIntoViewIfNeeded();
      await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
      await page.screenshot({ path: join(SHOTS, 'p2-mobile-runtime-touch-links.png'), animations: 'disabled' });
    }

    expect(errors).toEqual([]);
    await context.close();
  } finally {
    await browser.close();
  }
});
