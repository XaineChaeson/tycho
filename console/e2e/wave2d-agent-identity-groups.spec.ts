// Also catches clipped workspace and Wiki actions, including the chat portal at the rail breakpoint.
// Real Edge Playwright E2E for Wave 2D:
// - Agent identity editing (Lucide icon, Emoji, monogram + 8 OKLCH colors) from both sidebar `...`
//   menu and Agent Settings page, with reload persistence verification.
// - Server-persisted collapsible sidebar groups (create, rename, collapse/expand, reorder, safe
//   dissolve without deleting any project) + drag-and-drop (intra-group, cross-group, group order)
//   and menu parity across 1920/1440/390 light & dark viewports.
// - Enforces WCAG AA contrast (>= 4.5:1) on rendered `.project-mark` badges in both light and dark
//   schemes, 0 horizontal overflow, 0 bare 26-char ULIDs, and captures 6 visual audit screenshots.
import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { expect, test, type BrowserContext, type Page } from '@playwright/test';

const preferEdge = !process.env.CI && (process.platform === 'darwin' || process.platform === 'win32');
test.use({ channel: preferEdge ? 'msedge' : undefined });

const SHOTS = process.env.TYCHO_WAVE2D_SHOTS ?? null;
const DIR = fileURLToPath(new URL('.', import.meta.url));
const REPO = fileURLToPath(new URL('../..', import.meta.url));

interface StageInfo {
  url: string;
  login: string;
  ids: Record<string, string>;
}

let host: ChildProcess;
let stage: StageInfo;
let signedIn: Awaited<ReturnType<BrowserContext['storageState']>>;

async function assertCleanSurface(page: Page, width: number, label: string): Promise<void> {
  await page.evaluate(() => document.fonts.ready);
  const text = await page.locator('body').innerText();
  expect(text, `${label} must not expose bare 26-char ULIDs`).not.toMatch(/\b[0-9A-HJKMNP-TV-Z]{26}\b/);
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
  expect(overflow, `${label} must not overflow horizontally at ${width}px`).toBeLessThanOrEqual(1);
}

async function assertBadgeContrast(page: Page, label: string): Promise<void> {
  const results = await page.evaluate(() => {
    const parseColor = (css: string): [number, number, number] | null => {
      const canvas = document.createElement('canvas');
      canvas.width = 1;
      canvas.height = 1;
      const ctx = canvas.getContext('2d', { willReadFrequently: true });
      if (!ctx) return null;
      ctx.clearRect(0, 0, 1, 1);
      ctx.fillStyle = css;
      ctx.fillRect(0, 0, 1, 1);
      const data = ctx.getImageData(0, 0, 1, 1).data;
      return [data[0]!, data[1]!, data[2]!];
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
    const badges = [...document.querySelectorAll<HTMLElement>('.project-mark[data-agent-color]')];
    return badges
      .filter((el) => {
        const rect = el.getBoundingClientRect();
        return rect.width > 0 && rect.height > 0;
      })
      .map((el) => {
        const style = getComputedStyle(el);
        const bg = parseColor(style.backgroundColor);
        const fg = parseColor(style.color);
        return {
          color: el.dataset.agentColor ?? 'unknown',
          kind: el.dataset.agentIdentityKind ?? 'abbr',
          ratio: bg && fg ? ratio(bg, fg) : 0,
        };
      });
  });
  expect(results.length, `${label} should render visible .project-mark badges`).toBeGreaterThan(0);
  for (const item of results) {
    expect(item.ratio, `${label} badge (${item.color}/${item.kind}) must meet WCAG AA >= 4.5:1`).toBeGreaterThanOrEqual(4.5);
  }
}

async function capture(page: Page, filename: string): Promise<void> {
  if (!SHOTS) return;
  mkdirSync(SHOTS, { recursive: true });
  await page.evaluate(() => document.fonts.ready);
  await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  await page.screenshot({ path: join(SHOTS, filename), animations: 'disabled' });
}

test.beforeAll(async ({ browser }) => {
  host = spawn(process.execPath, [join(DIR, 'wave2d-stage.mjs')], {
    cwd: REPO,
    stdio: ['pipe', 'pipe', 'inherit'],
  });
  for await (const line of createInterface({ input: host.stdout! })) {
    if (line.startsWith('{')) {
      stage = JSON.parse(line) as StageInfo;
      break;
    }
  }
  if (!stage) throw new Error('Wave 2D stage host failed to boot');
  const page = await browser.newPage({ baseURL: stage.url });
  try {
    await page.goto(stage.login);
    await page.getByRole('button', { name: '进入' }).click();
    await expect(page.locator('[data-slot="v1-main"]')).toBeVisible();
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

test('Wave 2D visual audit captures & WCAG contrast across 1920/1440/390 light and dark', async ({ browser }) => {
  test.setTimeout(120_000);

  // 1. 1920x1080 Light: Sidebar with curated icons/emojis/8-color OKLCH badges & collapsible groups.
  const desktopLight = await browser.newPage({
    baseURL: stage.url,
    storageState: signedIn,
    viewport: { width: 1920, height: 1080 },
    colorScheme: 'light',
    reducedMotion: 'reduce',
  });
  const errors: string[] = [];
  desktopLight.on('pageerror', (err) => errors.push(String(err)));

  try {
    await desktopLight.goto(`/#/agents/${encodeURIComponent(stage.ids.release!)}/chat`);
    const rail = desktopLight.locator('[data-slot="v1-sidebar"]');
    await expect(rail).toBeVisible();
    await expect(rail.locator('[data-sidebar-group="工程研发"]')).toBeVisible();
    await expect(rail.locator('[data-sidebar-group="个人生活"]')).toHaveAttribute('data-collapsed', 'true');
    await expect(desktopLight.getByText('是否同步在本次发版中开启默认侧栏分组提示？')).toBeVisible();
    await assertCleanSurface(desktopLight, 1920, '1920 light sidebar+workspace');
    await assertBadgeContrast(desktopLight, '1920 light');
    await capture(desktopLight, '1920-sidebar-identity-groups-after.png');

    // 2. Open `...` menu on an agent in sidebar to capture menu + groups showcase.
    const nodesRow = rail.locator(`[data-sidebar-agent="${stage.ids.nodes}"]`);
    await nodesRow.hover();
    await nodesRow.locator(`[data-agent-actions="${stage.ids.nodes}"]`).click();
    await expect(desktopLight.getByRole('menuitem', { name: '外观与图标' })).toBeVisible();
    await capture(desktopLight, '1920-sidebar-group-drag-menu-after.png');

    // 3. Open AgentIdentityDialog from sidebar menu and capture picker showcase.
    await desktopLight.getByRole('menuitem', { name: '外观与图标' }).click();
    await expect(desktopLight.getByRole('dialog')).toBeVisible();
    await expect(desktopLight.locator('[data-slot="v1-agent-identity-editor"]')).toBeVisible();
    await assertBadgeContrast(desktopLight, '1920 identity picker');
    await capture(desktopLight, '1920-agent-identity-picker-after.png');
    await desktopLight.keyboard.press('Escape');
    await expect(desktopLight.getByRole('dialog')).toBeHidden();
  } finally {
    await desktopLight.close();
  }

  // 4. 1920x1080 Dark: Verify dark OKLCH contrast & capture dark sidebar screenshot.
  const desktopDark = await browser.newPage({
    baseURL: stage.url,
    storageState: signedIn,
    viewport: { width: 1920, height: 1080 },
    colorScheme: 'dark',
    reducedMotion: 'reduce',
  });
  desktopDark.on('pageerror', (err) => errors.push(String(err)));
  try {
    await desktopDark.goto(`/#/agents/${encodeURIComponent(stage.ids.release!)}/chat`);
    const darkRail = desktopDark.locator('[data-slot="v1-sidebar"]');
    await darkRail.getByRole('radio', { name: '深色' }).click();
    await expect(desktopDark.locator('html')).toHaveAttribute('data-theme', 'dark');
    await expect(darkRail.locator('[data-sidebar-group="工程研发"]')).toBeVisible();
    await assertCleanSurface(desktopDark, 1920, '1920 dark sidebar+workspace');
    await assertBadgeContrast(desktopDark, '1920 dark');
    await capture(desktopDark, '1920-dark-sidebar-identity-groups-after.png');
  } finally {
    await desktopDark.close();
  }

  // 5. 1440x900 Light: Agent Settings page with in-place Identity Editor expanded.
  const settingsPage = await browser.newPage({
    baseURL: stage.url,
    storageState: signedIn,
    viewport: { width: 1440, height: 900 },
    colorScheme: 'light',
    reducedMotion: 'reduce',
  });
  settingsPage.on('pageerror', (err) => errors.push(String(err)));
  try {
    await settingsPage.goto(`/#/agents/${encodeURIComponent(stage.ids.release!)}/settings`);
    await expect(settingsPage.locator('[data-slot="v1-agent-identity-card"]')).toBeVisible();
    await settingsPage.locator('[data-slot="v1-agent-identity-trigger"]').click();
    await expect(settingsPage.locator('[data-slot="v1-agent-identity-editor"]')).toBeVisible();
    await assertCleanSurface(settingsPage, 1440, '1440 agent settings identity');
    await assertBadgeContrast(settingsPage, '1440 agent settings');
    await capture(settingsPage, '1440-agent-settings-identity-after.png');
  } finally {
    await settingsPage.close();
  }

  // 6. 390x844 Mobile Light: Open mobile drawer showing collapsible groups + touch `...` buttons.
  const mobilePage = await browser.newPage({
    baseURL: stage.url,
    storageState: signedIn,
    viewport: { width: 390, height: 844 },
    colorScheme: 'light',
    hasTouch: true,
    isMobile: true,
    reducedMotion: 'reduce',
  });
  mobilePage.on('pageerror', (err) => errors.push(String(err)));
  try {
    await mobilePage.goto(`/#/agents/${encodeURIComponent(stage.ids.release!)}/chat`);
    await mobilePage.getByRole('button', { name: '打开导航' }).click();
    const drawer = mobilePage.locator('dialog.v1-drawer-dialog[open]');
    await expect(drawer).toBeVisible();
    await expect(drawer.locator('[data-sidebar-group="工程研发"]')).toBeVisible();
    await assertCleanSurface(mobilePage, 390, '390 mobile sidebar drawer');
    await assertBadgeContrast(mobilePage, '390 mobile drawer');
    await capture(mobilePage, '390-mobile-sidebar-groups-after.png');
    // Verify touch `...` menu opens cleanly above the mobile <dialog> drawer.
    await drawer.locator(`[data-agent-actions="${stage.ids.nodes}"]`).click();
    await expect(drawer.getByRole('menuitem', { name: '外观与图标' })).toBeVisible();
    await expect(drawer.getByRole('menuitem', { name: '上移一位' })).toBeVisible();
    await mobilePage.keyboard.press('Escape');
  } finally {
    await mobilePage.close();
  }

  expect(errors, 'Zero uncaught page errors').toEqual([]);
});

test('Wave 2D interactive persistence: identity (icon & emoji + color), groups lifecycle, drag & menu reorder survive reload', async ({ browser }) => {
  test.setTimeout(120_000);
  const page = await browser.newPage({
    baseURL: stage.url,
    storageState: signedIn,
    viewport: { width: 1440, height: 900 },
    colorScheme: 'light',
    reducedMotion: 'reduce',
  });
  const errors: string[] = [];
  page.on('pageerror', (err) => errors.push(String(err)));

  try {
    // A. Edit identity to Lucide icon + color in Agent Settings & verify reload persistence.
    await page.goto(`/#/agents/${encodeURIComponent(stage.ids.sandbox!)}/settings`);
    await page.locator('[data-slot="v1-agent-identity-trigger"]').click();
    const inlineEditor = page.locator('[data-slot="v1-agent-identity-editor"]');
    await inlineEditor.getByRole('tab', { name: '图标' }).click();
    await inlineEditor.getByRole('button', { name: '闪电' }).click();
    await inlineEditor.getByRole('radio', { name: '紫罗兰' }).click();
    await inlineEditor.getByRole('button', { name: '保存外观' }).click();
    await expect(inlineEditor).toBeHidden();

    // Verify topbar & sidebar updated immediately.
    await expect(page.locator('[data-slot="v1-topbar"] .project-mark')).toHaveAttribute('data-agent-color', 'violet');
    await expect(page.locator('[data-slot="v1-topbar"] .project-mark')).toHaveAttribute('data-agent-identity-kind', 'icon');

    const rail = page.locator('[data-slot="v1-sidebar"]');

    // Reload and verify server persistence.
    await page.reload();
    await expect(page.locator('[data-slot="v1-topbar"] .project-mark')).toHaveAttribute('data-agent-color', 'violet');
    await expect(rail.locator(`[data-sidebar-agent="${stage.ids.sandbox}"] .project-mark`)).toHaveAttribute('data-agent-identity-kind', 'icon');

    // B. Edit identity to Emoji via sidebar `...` menu & verify reload persistence.
    const sandboxRow = rail.locator(`[data-sidebar-agent="${stage.ids.sandbox}"]`);
    await sandboxRow.hover();
    await sandboxRow.locator(`[data-agent-actions="${stage.ids.sandbox}"]`).click();
    await page.getByRole('menuitem', { name: '外观与图标' }).click();
    const idDialog = page.getByRole('dialog');
    await idDialog.getByRole('tab', { name: 'Emoji' }).click();
    await idDialog.getByRole('button', { name: '⚡' }).click();
    await idDialog.getByRole('radio', { name: '琥珀' }).click();
    await idDialog.getByRole('button', { name: '保存外观' }).click();
    await expect(idDialog).toBeHidden();

    await page.reload();
    await expect(rail.locator(`[data-sidebar-agent="${stage.ids.sandbox}"] .project-mark`)).toHaveAttribute('data-agent-color', 'amber');
    await expect(rail.locator(`[data-sidebar-agent="${stage.ids.sandbox}"] .project-mark`)).toHaveAttribute('data-agent-identity-kind', 'emoji');

    // C. Create group, move agent into it via menu, collapse group, rename group, and verify reload persistence.
    const agentNav = rail.getByRole('navigation', { name: '智能体' });
    await agentNav.hover();
    await agentNav.getByRole('button', { name: '新建分组' }).click();
    const createDialog = page.getByRole('dialog');
    await createDialog.getByLabel('分组名称').fill('灰度验证');
    await createDialog.getByRole('button', { name: '创建分组' }).click();
    await expect(rail.locator('[data-sidebar-group="灰度验证"]')).toBeVisible();

    // Drag '临时实验' across groups into '灰度验证' header (real HTML5 drag-and-drop).
    const dragSrc = rail.locator(`[data-sidebar-agent="${stage.ids.sandbox}"]`);
    const dropGroupHeader = rail.locator('[data-sidebar-group="灰度验证"] [data-group-toggle="灰度验证"]');
    await dragSrc.dragTo(dropGroupHeader);
    await expect(rail.locator('[data-sidebar-group="灰度验证"]').locator(`[data-sidebar-agent="${stage.ids.sandbox}"]`)).toBeVisible();

    // Drag-and-drop intra-group reorder inside '工程研发': drag '安全审计' above '发布值班'.
    const groupEng = rail.locator('[data-sidebar-group="工程研发"]');
    const beforeEngOrder = await groupEng.locator('[data-sidebar-agent]').evaluateAll((els) => els.map((el) => el.getAttribute('data-sidebar-agent')));
    expect(beforeEngOrder).toEqual([stage.ids.release, stage.ids.nodes, stage.ids.security]);
    await groupEng.locator(`[data-sidebar-agent="${stage.ids.security}"]`).dragTo(
      groupEng.locator(`[data-sidebar-agent="${stage.ids.release}"]`),
      { targetPosition: { x: 40, y: 4 } },
    );
    await expect.poll(async () =>
      groupEng.locator('[data-sidebar-agent]').evaluateAll((els) => els.map((el) => el.getAttribute('data-sidebar-agent'))),
    ).toEqual([stage.ids.security, stage.ids.release, stage.ids.nodes]);

    // Menu move down on '安全审计' swaps it back below '发布值班'.
    const secRow = groupEng.locator(`[data-sidebar-agent="${stage.ids.security}"]`);
    await secRow.hover();
    await secRow.locator(`[data-agent-actions="${stage.ids.security}"]`).click();
    await page.getByRole('menuitem', { name: '下移一位' }).click();
    await expect.poll(async () =>
      groupEng.locator('[data-sidebar-agent]').evaluateAll((els) => els.map((el) => el.getAttribute('data-sidebar-agent'))),
    ).toEqual([stage.ids.release, stage.ids.security, stage.ids.nodes]);

    // Drag-and-drop group reorder: drag '知识与研究' above '工程研发' and verify order persists.
    const groupsBefore = await rail.locator('[data-sidebar-group]').evaluateAll((els) => els.map((el) => el.getAttribute('data-sidebar-group')));
    expect(groupsBefore.slice(0, 2)).toEqual(['工程研发', '知识与研究']);
    await rail.locator('[data-sidebar-group="知识与研究"] [data-group-toggle="知识与研究"]').dragTo(
      rail.locator('[data-sidebar-group="工程研发"] [data-group-toggle="工程研发"]'),
      { targetPosition: { x: 40, y: 4 } },
    );
    await expect.poll(async () =>
      (await rail.locator('[data-sidebar-group]').evaluateAll((els) => els.map((el) => el.getAttribute('data-sidebar-group')))).slice(0, 2),
    ).toEqual(['知识与研究', '工程研发']);

    // Collapse '灰度验证', rename to '临时分组', then reload to verify persistence of order + group + collapse.
    await rail.locator('[data-group-toggle="灰度验证"]').click();
    await expect(rail.locator('[data-sidebar-group="灰度验证"]')).toHaveAttribute('data-collapsed', 'true');

    await rail.locator('[data-sidebar-group="灰度验证"]').hover();
    await rail.locator('[data-group-actions="灰度验证"]').click();
    await page.getByRole('menuitem', { name: '重命名分组' }).click();
    const renameDialog = page.getByRole('dialog');
    await renameDialog.getByLabel('分组名称').fill('临时分组');
    await renameDialog.getByRole('button', { name: '保存' }).click();
    await expect(rail.locator('[data-sidebar-group="临时分组"]')).toHaveAttribute('data-collapsed', 'true');

    await page.reload();
    await expect(rail.locator('[data-sidebar-group="临时分组"]')).toHaveAttribute('data-collapsed', 'true');
    const afterReloadEngOrder = await rail.locator('[data-sidebar-group="工程研发"] [data-sidebar-agent]')
      .evaluateAll((els) => els.map((el) => el.getAttribute('data-sidebar-agent')));
    expect(afterReloadEngOrder).toEqual([stage.ids.release, stage.ids.security, stage.ids.nodes]);

    // D. Safely dissolve '临时分组': confirm dialog removes group only and keeps '临时实验' under uncategorized.
    await rail.locator('[data-sidebar-group="临时分组"]').hover();
    await rail.locator('[data-group-actions="临时分组"]').click();
    await page.getByRole('menuitem', { name: '删除分组' }).click();
    const dissolveConfirm = page.locator('dialog.v1-dialog[open]');
    await expect(dissolveConfirm).toContainText('绝不会删除任何智能体');
    await dissolveConfirm.getByRole('button', { name: '确认解散分组' }).click();
    await expect(rail.locator('[data-sidebar-group="临时分组"]')).toHaveCount(0);

    await page.reload();
    await expect(rail.locator(`[data-sidebar-section="uncategorized"] [data-sidebar-agent="${stage.ids.sandbox}"]`)).toBeVisible();
    await assertCleanSurface(page, 1440, '1440 post-mutations');
  } finally {
    await page.close();
  }

  expect(errors, 'Zero uncaught page errors').toEqual([]);
});

// Measuring after a scroll would conceal clipped targets at the edge of the header.
async function checkTargets(page: Page, selector: string, mode: 'header' | 'drawer' = 'header') {
  const root = page.locator(selector);
  if (mode === 'drawer') await root.evaluate(el => Promise.all(el.getAnimations().map(a => a.finished)));
  const failures = await root.evaluateAll((roots, mode) => {
    const minimum = mode === 'drawer' ? 44 : 40;
    const misses = [];
    for (const el of roots.flatMap(root => [...root.querySelectorAll<HTMLElement>('button,a,select,summary,input:not([type=hidden]),textarea,[role=menuitem]')])) {
      if (!el.getClientRects().length || el.matches(':disabled,[aria-disabled=true]')) continue;
      if (mode === 'drawer') el.scrollIntoView({ block: 'center' });
      const { left, top, width, height } = el.getBoundingClientRect();
      const x = left + width / 2;
      const y = top + height / 2;
      const points = [[x, y], [left + 2, y], [left + width - 2, y], [x, top + 2], [x, top + height - 2]];
      if (width < minimum || height < minimum || points.some(([px, py]) => !el.contains(document.elementFromPoint(px!, py!)))) {
        misses.push([el.getAttribute('aria-label') ?? el.textContent, width, height]);
      }
    }
    return misses;
  }, mode);
  expect(failures).toEqual([]);
}

async function checkInsets(page: Page, header: string) {
  const bounds = await page.locator(header).evaluate(el => {
    const box = el.getBoundingClientRect();
    const main = el.closest('main')!.getBoundingClientRect();
    return [box.top, window.innerHeight - main.bottom, el.scrollWidth - el.clientWidth];
  });
  expect(bounds).toEqual([24, 20, 0]);
}

test('workspace header keeps the portalled companion action touch sized across the sidebar breakpoint', async ({ browser }) => {
  const page = await browser.newPage({ baseURL: stage.url, storageState: signedIn, isMobile: true, hasTouch: true });
  try {
    await page.goto('/#/agents/' + stage.ids.core + '/chat');
    const toggle = page.locator('[aria-controls=chat-companion]');
    const cdp = await page.context().newCDPSession(page);
    await cdp.send('Emulation.setSafeAreaInsetsOverride', { insets: { top: 24, bottom: 20, left: 36, right: 36 } });
    for (const width of [840, 915, 1024, 839]) {
      await page.setViewportSize({ width, height: 412 });
      await expect(page.locator('[data-slot=v1-sidebar]')).toBeVisible({ visible: width >= 840 });
      await expect(toggle).toBeVisible();
      expect((await toggle.boundingBox())!.height).toBeGreaterThanOrEqual(40);
      await checkTargets(page, '[data-slot=v1-topbar]');
      await checkInsets(page, '[data-slot=v1-topbar]');
      const editor = page.locator('[data-slot=v1-chat-page] textarea:visible').first();
      await expect(editor).toBeInViewport({ ratio: 1 });
      expect(await editor.evaluate(el => el.getBoundingClientRect().bottom <= window.innerHeight - 20)).toBe(true);
    }
  } finally {
    await page.close();
  }
});

test('workspace header wraps six tabs at large type and restores keyboard focus', async ({ playwright }) => {
  const browser = await playwright.chromium.launch({
    channel: preferEdge ? 'msedge' : undefined,
    args: ['--blink-settings=minimumFontSize=20'],
  });
  try {
    const page = await browser.newPage({
      baseURL: stage.url, storageState: signedIn, isMobile: true, hasTouch: true,
      viewport: { width: 360, height: 800 },
    });
    await page.goto('/#/agents/' + stage.ids.core + '/chat');
    const toggle = page.locator('[aria-controls=chat-companion]');
    await expect(toggle).toBeVisible();
    await page.evaluate(() => document.fonts.ready);
    await checkTargets(page, '[data-slot=v1-topbar]');
    await toggle.tap();
    await expect(page.locator('#chat-companion')).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(toggle).toBeFocused();
    await page.keyboard.press('Control+Alt+b');
    await expect(page.locator('#chat-companion')).toBeVisible();
    await page.keyboard.press('Control+Alt+b');
    await expect(page.locator('#chat-companion')).toBeHidden();
    await expect(toggle).toBeFocused();
    const open = page.getByRole('button', { name: '打开导航' });
    await open.press('Enter');
    await expect(page.getByRole('button', { name: '关闭导航' })).toBeFocused();
    await page.keyboard.press('Escape');
    await expect(open).toBeFocused();
    const tabs = page.locator('[data-v1-agent-tab]');
    await expect(tabs).toHaveCount(6);
    for (const tab of await tabs.all()) {
      await expect(tab).toBeInViewport({ ratio: 1 });
      await tab.tap();
      await expect(tab).toHaveAttribute('aria-current', 'page');
    }
  } finally {
    await browser.close();
  }
});

test('global Wiki header retains vault switching and safe insets on landscape touchscreens', async ({ browser }) => {
  const page = await browser.newPage({ baseURL: stage.url, storageState: signedIn, isMobile: true, hasTouch: true });
  try {
    await page.goto('/#/wiki');
    const header = '[data-wiki-mode="global"] > header';
    const select = page.locator(header + ' select');
    await select.selectOption({ label: '跨区域协同与交接记录 OperationsLongIdentifier' });
    await expect(page.locator(header + ' a')).toHaveCount(2);
    const cdp = await page.context().newCDPSession(page);
    await cdp.send('Emulation.setSafeAreaInsetsOverride', { insets: { top: 24, bottom: 20, left: 36, right: 36 } });
    for (const width of [839, 840, 915, 1024]) {
      await page.setViewportSize({ width, height: 412 });
      await expect(page.locator('[data-slot=v1-sidebar]')).toBeVisible({ visible: width >= 840 });
      await checkTargets(page, header);
      await checkInsets(page, header);
      const box = await page.locator(header).boundingBox();
      expect(box!.x + box!.width).toBeLessThanOrEqual(width - 36);
    }
  } finally {
    await page.close();
  }
});

test('workspace header leaves room for the editor in English on short screens', async ({ playwright }) => {
  const browser = await playwright.chromium.launch({
    channel: preferEdge ? 'msedge' : undefined,
    args: ['--blink-settings=minimumFontSize=20'],
  });
  try {
    const page = await browser.newPage({
      baseURL: stage.url, storageState: signedIn, isMobile: true, hasTouch: true,
      viewport: { width: 840, height: 412 },
    });
    await page.addInitScript(() => localStorage.setItem('tycho.locale', 'en'));
    await page.route('**/api/state', async route => {
      const response = await route.fetch();
      await route.fulfill({ response, json: { ...await response.json(), locale: 'en' } });
    });
    const cdp = await page.context().newCDPSession(page);
    await cdp.send('Emulation.setSafeAreaInsetsOverride', { insets: { top: 24, bottom: 20, left: 36, right: 36 } });
    await page.goto('/#/agents/' + stage.ids.core + '/chat');
    await expect(page.locator('[aria-controls=chat-companion]')).toHaveAccessibleName('Open companion');
    await page.evaluate(() => document.fonts.ready);
    await checkTargets(page, '[data-slot=v1-topbar]');
    const editor = page.locator('[data-slot=v1-chat-composer] textarea');
    await expect(editor).toBeInViewport({ ratio: 1 });
    expect(await editor.evaluate(el => el.getBoundingClientRect().bottom <= window.innerHeight - 20)).toBe(true);
  } finally {
    await browser.close();
  }
});

test('global Wiki header fits one long vault name and desktop mouse keeps compact actions', async ({ browser }) => {
  const page = await browser.newPage({ baseURL: stage.url, storageState: signedIn });
  try {
    const name = '跨区域协同与交接记录 OperationsLongIdentifier';
    await page.route('**/api/wiki', async route => {
      const response = await route.fetch();
      const wiki = await response.json();
      await route.fulfill({ response, json: { ...wiki, vaults: [{ ...wiki.vaults[0], name }] } });
    });
    await page.setViewportSize({ width: 360, height: 800 });
    await page.goto('/#/wiki');
    const header = '[data-wiki-mode="global"] > header';
    await expect(page.locator(header).getByTitle(name)).toBeVisible();
    await checkTargets(page, header);
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto('/#/agents/' + stage.ids.core + '/chat');
    const toggle = page.locator('[aria-controls=chat-companion]');
    await expect(toggle).toBeVisible();
    expect((await toggle.boundingBox())!.height).toBe(32);
  } finally {
    await page.close();
  }
});

// A tall child inside a compact row can overlap its neighbour even when its box passes.
test('mobile navigation keeps drawer and menu edges tappable at large type', async ({ playwright }) => {
  const browser = await playwright.chromium.launch({
    channel: preferEdge ? 'msedge' : undefined,
    args: ['--blink-settings=minimumFontSize=20'],
  });
  const page = await browser.newPage({
    baseURL: stage.url, storageState: signedIn, isMobile: true, hasTouch: true,
    viewport: { width: 360, height: 800 },
  });
  try {
    await page.goto('/#/agents/' + stage.ids.core + '/chat');
    await expect(page.locator('[aria-controls=chat-companion]')).toBeVisible();
    await page.evaluate(() => document.fonts.ready);
    const open = page.getByRole('button', { name: '打开导航' });
    await open.tap();
    const drawer = page.locator('dialog[open]');
    await expect(drawer.getByRole('button', { name: '关闭导航' })).toBeFocused();
    await expect(drawer.locator('[data-v1-tree-toggle]')).toBeVisible();
    await expect(page.locator('[data-sidebar-agent="' + stage.ids.core + '"]')).toHaveCount(1);
    for (const name of ['新建分组', '新建智能体']) {
      const create = drawer.getByRole('button', { name, exact: true });
      await create.tap();
      await expect(drawer.locator('[role=dialog] input').first()).toBeFocused();
      await checkTargets(page, 'dialog [role=dialog]', 'drawer');
      await page.keyboard.press('Escape');
      await expect(create).toBeFocused();
    }
    const cdp = await page.context().newCDPSession(page);
    await cdp.send('Emulation.setSafeAreaInsetsOverride', { insets: { top: 24, left: 32, bottom: 20 } });
    for (const width of [360, 390, 412, 800]) {
      await page.setViewportSize({ width, height: width === 800 ? 360 : 844 });
      await checkTargets(page, 'dialog[open]', 'drawer');
    }
    await drawer.locator('[data-agent-actions]').last().tap();
    await expect(drawer.getByRole('menu')).toBeVisible();
    await drawer.getByRole('menu').evaluate(el => Promise.all(el.getAnimations().map(a => a.finished)));
    const menu = drawer.getByRole('menu');
    await menu.evaluate(el => { el.scrollTop = 0; });
    const first = await menu.getByRole('menuitem').first().boundingBox();
    expect(first!.y).toBeGreaterThanOrEqual(24);
    await checkTargets(page, 'dialog [role=menu]', 'drawer');
    await page.keyboard.press('Escape');
    await expect(drawer.getByRole('menu')).toBeHidden();
    await page.keyboard.press('Escape');
    await expect(open).toBeFocused();
    await open.tap();
    await page.setViewportSize({ width: 1024, height: 768 });
    await expect(drawer).toBeHidden();
    await expect(page.locator('[data-sidebar-agent="' + stage.ids.core + '"]')).toHaveCount(1);
  } finally {
    await browser.close();
  }
});

// Nested scrollports used to leave less than two project rows, even in landscape.
test('short navigation scrolls continuously from global links to the last agent and management', async ({ browser }) => {
  const page = await browser.newPage({ baseURL: stage.url, storageState: signedIn, isMobile: true, hasTouch: true });
  try {
    await page.goto('/#/agents/' + stage.ids.core + '/chat');
    const drawer = page.locator('dialog[open]');
    for (const viewport of [{ width: 320, height: 640 }, { width: 800, height: 360 }]) {
      await page.setViewportSize(viewport);
      await page.getByRole('button', { name: '打开导航' }).tap();
      const list = drawer.getByRole('navigation', { name: '智能体' });
      const last = list.locator('[data-sidebar-agent] a').last();
      await expect(last).toBeAttached();
      expect(await list.evaluate(el => el.scrollHeight - el.clientHeight)).toBeLessThanOrEqual(1);
      // Elastic overscroll can move the sticky close button even when DOM hit tests pass.
      const sheet = drawer.locator('[data-slot=v1-sidebar-topbar]').locator('..');
      await expect(sheet).toHaveCSS('overscroll-behavior-y', 'none');
      await last.scrollIntoViewIfNeeded();
      await expect(last).toBeInViewport({ ratio: 1 });
      await drawer.locator('#sidebar-language').scrollIntoViewIfNeeded();
      await expect(drawer.getByRole('link', { name: '系统' })).toBeInViewport({ ratio: 1 });
      await drawer.getByRole('button', { name: '关闭导航' }).tap();
      await expect(drawer).toBeHidden();
    }
  } finally {
    await page.close();
  }
});

for (const name of ['新建分组', '新建智能体']) {
  test(name + ' preserves unsaved input and returns focus across the sidebar breakpoint', async ({ browser }) => {
    const page = await browser.newPage({
      baseURL: stage.url, storageState: signedIn, isMobile: true, hasTouch: true, viewport: { width: 839, height: 800 },
    });
    try {
      await page.goto('/#/agents/' + stage.ids.core + '/chat');
      await page.getByRole('button', { name: '打开导航' }).tap();
      const trigger = page.getByRole('button', { name, exact: true });
      await trigger.tap();
      const input = page.locator('[data-slot=dialog] input').first();
      await input.fill('尚未提交');
      await input.evaluate(el => (el as HTMLInputElement).setSelectionRange(1, 3));
      const field = await input.elementHandle();
      await page.setViewportSize({ width: 840, height: 800 });
      await expect(page.locator('[data-sidebar-agent="' + stage.ids.core + '"]')).toHaveCount(1);
      await expect(input).toBeInViewport();
      expect(await field.evaluate(el => el.isConnected)).toBe(true);
      await expect(input).toHaveValue('尚未提交');
      await expect(input).toHaveJSProperty('selectionStart', 1);
      await expect(input).toHaveJSProperty('selectionEnd', 3);
      await expect(input).toBeFocused();
      await page.keyboard.press('Escape');
      await expect(page.locator('dialog[open]')).toHaveCount(0);
      await expect(trigger).toBeFocused();
      await expect(trigger).toBeInViewport({ ratio: 1 });
      await trigger.tap();
      await input.fill('返回手机');
      await input.evaluate(el => (el as HTMLInputElement).setSelectionRange(1, 3));
      await page.setViewportSize({ width: 839, height: 800 });
      const open = page.getByRole('button', { name: '打开导航' });
      await expect(input).toHaveValue('返回手机');
      await expect(input).toHaveJSProperty('selectionStart', 1);
      await expect(input).toHaveJSProperty('selectionEnd', 3);
      await page.keyboard.press('Escape');
      await expect(open).toBeVisible();
      await expect(open).toBeFocused();
    } finally {
      await page.close();
    }
  });
}

test('native drawer focuses the intended action directly, including the language bookmark', async ({ browser }) => {
  const page = await browser.newPage({ baseURL: stage.url, storageState: signedIn, viewport: { width: 390, height: 844 } });
  try {
    await page.goto('/#/agents/' + stage.ids.core + '/chat');
    const open = page.getByRole('button', { name: '打开导航' });
    const drawer = page.locator('dialog.v1-drawer-dialog');
    await open.focus();
    await drawer.evaluate(el => el.addEventListener('focusin', event => {
      el.dataset.focusPath = (el.dataset.focusPath ?? '') + (event.target as HTMLElement).ariaLabel;
    }));
    await page.keyboard.press('Enter');
    await expect(drawer.getByRole('button', { name: '关闭导航' })).toBeFocused();
    expect(await drawer.getAttribute('data-focus-path')).toBe('关闭导航');
    await page.keyboard.press('Escape');
    await expect(open).toBeFocused();
    await page.goto('/#/system?setting=ui.locale');
    await expect(drawer.locator('#sidebar-language')).toBeFocused();
    expect(await drawer.getAttribute('data-focus-path')).toBe('关闭导航切换语言');
    await page.keyboard.press('Escape');
    await open.click();
    await expect(drawer.getByRole('button', { name: '关闭导航' })).toBeFocused();
    await page.mouse.click(380, 400);
    await expect(open).toBeFocused();
  } finally {
    await page.close();
  }
});

// A fixed eight-column grid can make 44px buttons overlap in the identity form.
test('agent menu on a phone can edit icons and move an agent without dragging', async ({ browser }) => {
  const page = await browser.newPage({
    baseURL: stage.url, storageState: signedIn, isMobile: true, hasTouch: true, viewport: { width: 360, height: 800 },
  });
  try {
    await page.goto('/#/agents/' + stage.ids.core + '/chat');
    await page.getByRole('button', { name: '打开导航' }).tap();
    const drawer = page.locator('dialog.v1-drawer-dialog');
    const rows = drawer.locator('[data-sidebar-group="工程研发"] [data-sidebar-agent]');
    await expect(rows.first()).toHaveAttribute('data-sidebar-agent', stage.ids.release!);
    const menu = rows.first().locator('[data-agent-actions]');
    await menu.tap();
    await drawer.getByRole('menuitem', { name: '外观与图标' }).tap();
    await drawer.getByRole('tab', { name: 'Emoji' }).tap();
    await checkTargets(page, 'dialog [role=dialog]', 'drawer');
    await page.keyboard.press('Escape');
    await menu.tap();
    const moved = page.waitForResponse(r => r.url().endsWith('/api/projects/reorder') && r.ok());
    await drawer.getByRole('menuitem', { name: '下移一位' }).tap();
    await moved;
    await expect(rows.nth(1)).toHaveAttribute('data-sidebar-agent', stage.ids.release!);
  } finally {
    await page.close();
  }
});

// A width change must not replay a bookmark and reparent the open form.
test('resizing on the language bookmark leaves the desktop form intact', async ({ browser }) => {
  const page = await browser.newPage({ baseURL: stage.url, storageState: signedIn, viewport: { width: 840, height: 800 } });
  // The shell can show and dismiss the form before the workspace chunk arrives.
  let release!: () => void;
  const loading = new Promise<void>(resolve => { release = resolve; });
  await page.route('**/assets/system-*.js', async route => { await loading; await route.continue(); });
  try {
    await page.goto('/#/system?setting=ui.locale', { waitUntil: 'domcontentloaded' });
    await expect(page.locator('#sidebar-language')).toBeFocused();
    await page.getByRole('button', { name: '新建智能体', exact: true }).click();
    const input = page.locator('#new-project-name');
    await input.fill('书签页草稿');
    const field = await input.elementHandle();
    await page.setViewportSize({ width: 839, height: 800 });
    await expect(page.locator('dialog.v1-drawer-dialog #sidebar-language')).toBeAttached();
    await expect(input).toHaveValue('书签页草稿');
    expect(await field.evaluate(el => el.isConnected)).toBe(true);
    await expect(input).toBeFocused();
    await page.keyboard.press('Escape');
    await expect(page.getByRole('main')).toBeFocused();
    release();
    await expect(page.getByRole('button', { name: '打开导航' })).toBeFocused();
  } finally {
    release();
    await page.close();
  }
});
