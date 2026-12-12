// Mechanical regression gates (G20–G23, G18) for Wave 2C:
// - G20: Inbox bulk triage toolbar stays strictly inside the queue column (zero intersection with
//        inspector actions) and detail actions stay sticky at viewport bottom before/after scroll.
// - G21: System settings supports multi-open accordion and retains `data-dirty="true"` on modified
//        rows when another row opens or the modified row collapses; `--content-max` constrains 2K.
// - G23 + G18: Zero dead Tailwind breakpoints (`xl:`/`lg:`/`md:`) in built bundle, single-column
//        stacked Wiki Patrol (top sync summary bar + full-width issue list), left-nav single-column
//        Agent Settings (216px desktop nav / horizontal mobile pills + max-820px editing panel),
//        zero bare 26-char ULIDs in visible text, bounded 3-column Wiki access matrix without
//        deep-indent radio wrapping, flattened single-column Context Inspector scroll,
//        bounded Audit diff with sticky left line numbers, split Private Page Editor, and
//        Inspector side drawer for LeadEditor.
import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { mkdirSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { expect, test, type BrowserContext, type Locator, type Page } from '@playwright/test';

const preferEdge = !process.env.CI && (process.platform === 'darwin' || process.platform === 'win32');
test.use({ channel: preferEdge ? 'msedge' : undefined });

const SHOTS = process.env.TYCHO_WAVE2C_SHOTS ?? null;
const DIR = fileURLToPath(new URL('.', import.meta.url));
const REPO = fileURLToPath(new URL('../..', import.meta.url));
const VIEWPORTS = [
  [2560, 1440],
  [1920, 1080],
  [1440, 900],
  [390, 844],
] as const;

interface StageInfo {
  url: string;
  login: string;
  agentId: string;
  leadId: string;
  vaultId: string;
  privatePageId: string;
  ulidMachineId: string;
}

interface Box { x: number; y: number; width: number; height: number }

let host: ChildProcess;
let stage: StageInfo;
let signedIn: Awaited<ReturnType<BrowserContext['storageState']>>;

function intersects(a: Box, b: Box): boolean {
  return a.x < b.x + b.width - 0.5 && b.x < a.x + a.width - 0.5
    && a.y < b.y + b.height - 0.5 && b.y < a.y + a.height - 0.5;
}

async function measure(locator: Locator): Promise<Box> {
  const rect = await locator.boundingBox();
  if (!rect) throw new Error('Expected visible bounding box for ' + locator);
  return rect;
}

async function assertCleanSurface(page: Page, width: number, label: string): Promise<void> {
  await page.evaluate(() => document.fonts.ready);
  const text = await page.locator('body').innerText();
  expect(text, `${label} must not expose bare 26-char ULIDs`).not.toMatch(/\b[0-9A-HJKMNP-TV-Z]{26}\b/);
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
  expect(overflow, `${label} must not overflow horizontally at ${width}px`).toBeLessThanOrEqual(1);
}

async function capture(page: Page, filename: string): Promise<void> {
  if (!SHOTS) return;
  mkdirSync(SHOTS, { recursive: true });
  await page.evaluate(() => document.fonts.ready);
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  await page.screenshot({ path: join(SHOTS, filename), animations: 'disabled' });
}

test.beforeAll(async ({ browser }) => {
  host = spawn(process.execPath, [join(DIR, 'wave2c-stage.mjs')], {
    cwd: REPO,
    stdio: ['pipe', 'pipe', 'inherit'],
  });
  for await (const line of createInterface({ input: host.stdout! })) {
    if (line.startsWith('{')) {
      stage = JSON.parse(line) as StageInfo;
      break;
    }
  }
  if (!stage) throw new Error('Wave 2C stage host failed to boot');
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

test('G23 构建产物中零死 Tailwind 断点（xl:/lg:/md:）', () => {
  const srcRoot = join(DIR, '../src/v1');
  const walk = (dir: string, acc: string[] = []): string[] => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) walk(full, acc);
      else if (/\.(tsx?|css)$/.test(entry.name) && !entry.name.includes('.test.')) acc.push(full);
    }
    return acc;
  };
  const deadHits: string[] = [];
  for (const file of walk(srcRoot)) {
    const text = readFileSync(file, 'utf8');
    // Match class utility prefixes like `xl:grid-cols-2`, `lg:flex`, `md:px-4` inside quotes/templates.
    const matches = text.match(/(?:^|[\s"'`])(?:xl|lg|md):[a-zA-Z0-9_-]+/g);
    if (matches) deadHits.push(`${file}: ${matches.join(', ')}`);
  }
  expect(deadHits, 'Zero dead Tailwind xl:/lg:/md: breakpoints in console/src/v1').toEqual([]);

  const assets = join(DIR, '../dist/assets');
  const cssFiles = readdirSync(assets).filter(name => name.endsWith('.css'));
  expect(cssFiles.length).toBeGreaterThan(0);
  const bundleCss = cssFiles.map(name => readFileSync(join(assets, name), 'utf8')).join('\n');
  expect(bundleCss).not.toMatch(/\.xl\\:/);
  expect(bundleCss).not.toMatch(/\.lg\\:/);
  expect(bundleCss).not.toMatch(/\.md\\:/);
});

test('retired preset bookmarks lead to searchable settings without a preset editor', async ({ browser }) => {
  for (const [width, height] of VIEWPORTS) {
    const page = await browser.newPage({
      baseURL: stage.url, storageState: signedIn, viewport: { width, height },
      isMobile: width === 390, hasTouch: width === 390, reducedMotion: 'reduce',
    });
    try {
      await page.goto('/#/settings/dispatch.presets');
      await expect(page).toHaveURL(/#\/system\/settings$/);
      await expect(page.locator('[data-setting-row="router.tier"]')).toBeVisible();
      await page.getByRole('searchbox', { name: '搜索设置' }).fill('dispatch.');
      await expect(page.locator('[data-setting-row="dispatch.order.light"]')).toBeVisible();
      await expect(page.locator('[data-setting-row="dispatch.presets"]')).toHaveCount(0);
      await assertCleanSurface(page, width, 'settings-search');
      await capture(page, 'settings-' + width + '.png');
    } finally {
      await page.close();
    }
  }
});

for (const [width, height] of VIEWPORTS) {
  for (const colorScheme of ['light', 'dark'] as const) {
    test(`Wave 2C ${width}×${height} ${colorScheme} · G20/G21/G18/G23`, async ({ browser }) => {
      test.setTimeout(120_000);
      const page = await browser.newPage({
        baseURL: stage.url,
        storageState: signedIn,
        viewport: { width, height },
        colorScheme,
        hasTouch: width === 390,
        isMobile: width === 390,
        reducedMotion: 'reduce',
      });
      const consoleErrors: string[] = [];
      page.on('pageerror', err => consoleErrors.push(String(err)));
      try {
        // ---- 1. G20: Inbox bulk toolbar non-overlap + sticky detail actions ----
        await page.goto('/#/inbox');
        const queue = page.locator('[data-slot="v1-inbox-queue"]');
        await expect(queue).toBeVisible();
        const rowCheckboxes = queue.locator('.triage-row input[type="checkbox"]');
        await expect(rowCheckboxes.first()).toBeVisible();
        expect(await rowCheckboxes.count(), 'Dense inbox has >= 11 checkable items').toBeGreaterThanOrEqual(11);

        // Select the tall multi-question card first on desktop so detail overflows vertically.
        const tallBtn = queue.getByRole('button', { name: /生产发布窗口与灰度回退总确认/ });
        if (width >= 1024) {
          await tallBtn.click();
        }
        // Check 3 rows in the queue.
        for (let i = 0; i < 3; i++) {
          await rowCheckboxes.nth(i).check();
        }
        const toolbar = page.locator('[data-slot="triage-toolbar"]');
        await expect(toolbar).toBeVisible();
        // Pending selection must NOT offer a disabled "标为已阅" button.
        await expect(toolbar.getByRole('button', { name: '标为已阅' })).toHaveCount(0);

        // P0-2: Bulk action bar is a dedicated flex footer below `.triage-scroll` (zero occlusion at top/mid/bottom scroll).
        const queueScroll = queue.locator('.triage-scroll');
        const scrollBox = await measure(queueScroll);
        const toolbarBoxAny = await measure(toolbar);
        expect(toolbarBoxAny.y, 'P0-2 bulk toolbar sits strictly below queue scroll viewport').toBeGreaterThanOrEqual(scrollBox.y + scrollBox.height - 1);

        const maxQueueScroll = await queueScroll.evaluate((el) => Math.max(0, el.scrollHeight - el.clientHeight));
        const scrollStops = maxQueueScroll > 0 ? [0, Math.round(maxQueueScroll / 2), maxQueueScroll] : [0];
        for (const targetTop of scrollStops) {
          await queueScroll.evaluate((el, y) => { el.scrollTop = y; }, targetTop);
          const hitCheck = await queueScroll.evaluate((scrollEl) => {
            const sr = scrollEl.getBoundingClientRect();
            const actionsEl = document.querySelector('.triage-actions');
            const stickyTop = [...scrollEl.querySelectorAll<HTMLElement>('.triage-group')]
              .map((g) => g.getBoundingClientRect())
              .filter((r) => r.top <= sr.top + 2 && r.bottom > sr.top)
              .reduce((max, r) => Math.max(max, r.bottom), sr.top);
            const rows = [...scrollEl.querySelectorAll<HTMLElement>('.triage-row')];
            const hits: string[] = [];
            let checkedRows = 0;
            for (const row of rows) {
              const cb = row.querySelector<HTMLElement>('input[type="checkbox"]');
              const openBtn = row.querySelector<HTMLElement>('.triage-open');
              const titleEl = openBtn?.querySelector<HTMLElement>('span') ?? openBtn;
              if (!cb || !titleEl) continue;
              const cbR = cb.getBoundingClientRect();
              const tR = titleEl.getBoundingClientRect();
              const cbY = cbR.top + cbR.height / 2;
              const tY = tR.top + tR.height / 2;
              const cbVisible = cbY >= stickyTop + 4 && cbY <= sr.bottom - 4;
              const tVisible = tY >= stickyTop + 4 && tY <= sr.bottom - 4;
              if (!cbVisible || !tVisible) continue;
              checkedRows += 1;
              const cbHit = document.elementFromPoint(cbR.left + cbR.width / 2, cbY);
              const tHit = document.elementFromPoint(tR.left + Math.min(tR.width / 2, 80), tY);
              if (!cbHit || !row.contains(cbHit) || actionsEl?.contains(cbHit)) {
                hits.push(`checkbox occluded by ${cbHit?.tagName}.${cbHit?.className}`);
              }
              if (!tHit || !row.contains(tHit) || actionsEl?.contains(tHit)) {
                hits.push(`title occluded by ${tHit?.tagName}.${tHit?.className}`);
              }
            }
            return { checkedRows, hits };
          });
          expect(hitCheck.checkedRows, `P0-2 verified >= 1 visible row at scrollTop=${targetTop}`).toBeGreaterThan(0);
          expect(hitCheck.hits, `P0-2 zero bulk-bar occlusion at scrollTop=${targetTop}`).toEqual([]);
          if (width === 1920 && colorScheme === 'light' && targetTop === scrollStops[Math.min(1, scrollStops.length - 1)]) {
            await capture(page, '03-inbox-bulk-no-occlusion-after.png');
          }
        }
        await queueScroll.evaluate((el) => { el.scrollTop = 0; });

        if (width >= 1024) {
          const queueBox = await measure(queue);
          const toolbarBox = await measure(toolbar);
          const detail = page.locator('[data-slot="v1-inbox-detail"]');
          const actions = detail.locator('[data-slot="inspector-actions"]');
          await expect(actions).toBeVisible();
          const actionsBefore = await measure(actions);

          // G20a: toolbar stays inside queue column and NEVER intersects inspector actions.
          expect(toolbarBox.x + toolbarBox.width, 'G20 toolbar stays inside left queue').toBeLessThanOrEqual(queueBox.x + queueBox.width + 2);
          expect(intersects(toolbarBox, actionsBefore), 'G20 toolbar and inspector actions strictly disjoint').toBe(false);
          // G20b: sticky action bar stays inside viewport BEFORE scrolling detail.
          expect(actionsBefore.y + actionsBefore.height, 'G20 sticky actions visible before scroll').toBeLessThanOrEqual(height + 1);
          // On 2K, queue breaks past the old 560px ceiling for balanced proportions.
          if (width === 2560) {
            expect(queueBox.width, '2K elastic queue width exceeds 560px ceiling').toBeGreaterThan(560);
          }

          if (width === 2560 && colorScheme === 'light') await capture(page, '2560-inbox-bulk-selected-after.png');
          if (width === 1920 && colorScheme === 'dark') await capture(page, '1920-dark-inbox-after.png');

          // Scroll detail all the way to bottom and verify sticky action bar remains pinned & disjoint.
          const scrollMetrics = await detail.evaluate(el => {
            const max = el.scrollHeight - el.clientHeight;
            el.scrollTop = max;
            return { max, top: el.scrollTop };
          });
          const actionsAfter = await measure(actions);
          expect(actionsAfter.y + actionsAfter.height, 'G20 sticky actions stay within viewport after scroll').toBeLessThanOrEqual(height + 1);
          expect(intersects(toolbarBox, actionsAfter), 'G20 disjoint after detail scroll').toBe(false);
          if (width === 1920 && colorScheme === 'light') {
            expect(scrollMetrics.max, '1920 tall decision card exercises real detail scroll').toBeGreaterThan(0);
            await capture(page, '1920-inbox-detail-sticky-after.png');
          }
        } else if (width === 390 && colorScheme === 'light') {
          await capture(page, '390-mobile-inbox-after.png');
        }
        await assertCleanSurface(page, width, 'inbox');

        // ---- 2. Wiki Access Matrix (3-column independent scroll & no deep radio wrap) ----
        await page.goto('/#/wiki?tab=access');
        const accessPane = page.locator('[data-slot="v1-wiki-access"]');
        await expect(accessPane.getByRole('region', { name: '共享目录授权' })).toBeVisible();
        const tree = accessPane.locator('[data-slot="wiki-access-tree"]');
        await expect(tree).toBeVisible();

        // Expand nested levels down to depth 6 (`platform/runtime/scheduler/dispatch/policies/recovery/`).
        for (const label of [
          '展开 platform/',
          '展开 platform/runtime/',
          '展开 platform/runtime/scheduler/',
          '展开 platform/runtime/scheduler/dispatch/',
          '展开 platform/runtime/scheduler/dispatch/policies/',
          '展开 platform/runtime/scheduler/dispatch/policies/recovery/',
        ]) {
          const btn = accessPane.getByRole('button', { name: label });
          if (await btn.count()) await btn.click();
        }
        await expect(accessPane.getByRole('group', { name: 'platform/runtime/scheduler/dispatch/policies/recovery/runbook.md' })).toBeVisible();

        if (width >= 1440) {
          // Outer access pane must not scroll at desktop widths; middle tree scrolls independently.
          const outerScroll = await accessPane.evaluate(el => el.scrollHeight - el.clientHeight);
          expect(outerScroll, 'Wiki access matrix desktop outer container has zero vertical scroll').toBeLessThanOrEqual(2);
          const treeMetrics = await tree.evaluate(el => ({
            clientHeight: el.clientHeight,
            scrollHeight: el.scrollHeight,
            overflowY: getComputedStyle(el).overflowY,
          }));
          expect(treeMetrics.overflowY).toMatch(/auto|scroll/);
          expect(treeMetrics.scrollHeight, 'Expanded 6-level tree scrolls independently inside bounded height').toBeGreaterThan(treeMetrics.clientHeight);
          expect(treeMetrics.clientHeight).toBeLessThanOrEqual(height * 0.78);

          // Verify deep-indented row keeps its 3-state radio group aligned on the same horizontal band (no wrapping to next line).
          const deepRow = accessPane.getByRole('group', { name: 'platform/runtime/scheduler/dispatch/policies/recovery/runbook.md' });
          const nodeBox = await measure(deepRow.locator('.permission-node'));
          const optBox = await measure(deepRow.locator('.permission-options'));
          expect(optBox.x, 'Deep-indented 3-state radio stays to the right of node title').toBeGreaterThanOrEqual(nodeBox.x + nodeBox.width - 1);
          expect(Math.abs((optBox.y + optBox.height / 2) - (nodeBox.y + nodeBox.height / 2)), 'Deep radio vertically aligned').toBeLessThanOrEqual(20);
        }
        if (width === 2560 && colorScheme === 'light') await capture(page, '2560-wiki-access-matrix-after.png');
        await assertCleanSurface(page, width, 'wiki-access');

        // ---- 3. Wiki Patrol (Single-column stacked summary + full-width lint list + P2-5 localized badges) ----
        await page.goto('/#/wiki?tab=patrol');
        const patrol = page.locator('[data-slot="v1-wiki-patrol"]');
        await expect(patrol.getByRole('heading', { name: '远端同步与推送' })).toBeVisible();
        await expect(patrol.getByText('巡检报告')).toBeVisible();
        // P2-5: known lint issue enum codes must render localized Chinese labels while keeping raw code in title/data-lint-code.
        const deprecatedBadge = patrol.locator('[data-lint-code="deprecated_without_replacement"]').first();
        const brokenBadge = patrol.locator('[data-lint-code="broken_link"]').first();
        const staleBadge = patrol.locator('[data-lint-code="stale_page"]').first();
        await expect(deprecatedBadge).toHaveText('废弃未替换');
        await expect(deprecatedBadge).toHaveAttribute('title', 'deprecated_without_replacement');
        await expect(brokenBadge).toHaveText('失效链接');
        await expect(brokenBadge).toHaveAttribute('title', 'broken_link');
        await expect(staleBadge).toHaveText('待复核');
        await expect(staleBadge).toHaveAttribute('title', 'stale_page');
        const patrolText = await patrol.innerText();
        expect(patrolText, 'P2-5 patrol must not render raw English enum codes').not.toMatch(/\b(?:deprecated_without_replacement|broken_link|stale_page|missing_frontmatter|disputed_page|guardrail_reconcile)\b/);
        const summaryBox = await measure(patrol.locator('[data-slot="v1-wiki-patrol-summary"]'));
        const issuesBox = await measure(patrol.locator('[data-slot="v1-wiki-patrol-issues"]'));
        expect(issuesBox.y, 'Patrol lint list stacks strictly below top sync summary bar').toBeGreaterThanOrEqual(summaryBox.y + summaryBox.height - 1);
        expect(Math.abs(issuesBox.x - summaryBox.x), 'Patrol summary and issue list share left edge').toBeLessThanOrEqual(2);
        expect(Math.abs(issuesBox.width - summaryBox.width), 'Patrol summary and issue list share full single-column width').toBeLessThanOrEqual(4);
        if (width === 1920 && colorScheme === 'light') await capture(page, '1920-wiki-patrol-single-col-light.png');
        if (width === 1920 && colorScheme === 'dark') await capture(page, '1920-wiki-patrol-single-col-dark.png');
        await assertCleanSurface(page, width, 'wiki-patrol');

        // ---- 4. Wiki Audit Feed (bounded max-block-size diff + sticky left-0 line numbers) ----
        await page.goto('/#/wiki?tab=audit');
        const audit = page.locator('[data-slot="v1-wiki-audit"]');
        const commitSummary = audit.locator('[data-slot="v1-wiki-commit-row"] summary').first();
        await expect(commitSummary).toBeVisible();
        await commitSummary.click();
        const diffScroll = audit.locator('[data-slot="wiki-diff-scroll"]').first();
        await expect(diffScroll).toBeVisible();
        const diffCheck = await diffScroll.evaluate(el => {
          const maxBlock = parseFloat(getComputedStyle(el).maxBlockSize);
          const beforeLine = el.querySelector<HTMLElement>('[data-slot="diff-line-numbers"]')?.getBoundingClientRect().left ?? 0;
          const containerLeft = el.getBoundingClientRect().left;
          const maxScrollLeft = el.scrollWidth - el.clientWidth;
          el.scrollLeft = Math.min(240, maxScrollLeft);
          const afterLine = el.querySelector<HTMLElement>('[data-slot="diff-line-numbers"]')?.getBoundingClientRect().left ?? 0;
          return {
            height: el.clientHeight,
            maxBlock,
            scrollHeight: el.scrollHeight,
            maxScrollLeft,
            deltaFromContainer: Math.abs(afterLine - containerLeft),
            beforeDelta: Math.abs(beforeLine - containerLeft),
          };
        });
        expect(diffCheck.height, 'Audit diff is bounded by max-block-size').toBeLessThanOrEqual(520);
        expect(diffCheck.scrollHeight, 'Tall diff scrolls inside bounded container').toBeGreaterThan(diffCheck.height);
        if (diffCheck.maxScrollLeft > 20) {
          expect(diffCheck.deltaFromContainer, 'Sticky left-0 line numbers stay pinned during horizontal scroll').toBeLessThanOrEqual(2);
        }
        if (width === 1920 && colorScheme === 'light') await capture(page, '1920-wiki-audit-diff-after.png');
        await assertCleanSurface(page, width, 'wiki-audit');

        // ---- 5. Agent Memory: Context Inspector (flattened scroll) + Private Page Editor (split preview) ----
        await page.goto(`/#/agents/${stage.agentId}/wiki`);
        const ctxPane = page.locator('[data-slot="v1-wiki-context-inspector"]');
        await expect(ctxPane).toBeVisible();
        await expect(ctxPane.locator('[data-slot="v1-wiki-context-budget"]')).toBeVisible();
        const nestedVerticalScrollers = await ctxPane.evaluate(root => {
          return Array.from(root.querySelectorAll<HTMLElement>('*')).filter(el => {
            const style = getComputedStyle(el);
            return (style.overflowY === 'auto' || style.overflowY === 'scroll') && el.scrollHeight > el.clientHeight + 2;
          }).length;
        });
        expect(nestedVerticalScrollers, 'Context Inspector has zero nested vertical scroll containers').toBe(0);
        const ctxLayers = ctxPane.locator('[data-slot="v1-context-layers"] > div');
        const ctxFirst = await measure(ctxLayers.nth(0));
        const ctxSecond = await measure(ctxLayers.nth(1));
        expect(ctxSecond.y, 'Context Inspector stacks layers in single column').toBeGreaterThanOrEqual(ctxFirst.y + ctxFirst.height - 1);
        if (width === 1920 && colorScheme === 'light') await capture(page, '1920-wiki-context-inspector-after.png');
        await assertCleanSurface(page, width, 'wiki-context');

        await page.goto(`/#/agents/${stage.agentId}/wiki?view=room&vault=${stage.vaultId}&page=${encodeURIComponent(stage.privatePageId)}`);
        await expect(page.getByRole('button', { name: '编辑私有页' })).toBeVisible();
        await page.getByRole('button', { name: '编辑私有页' }).click();
        const privateEditor = page.locator('[data-slot="v1-wiki-private-editor"]');
        await expect(privateEditor).toBeVisible();
        const editorTextarea = privateEditor.getByRole('textbox', { name: '页面正文' });
        await expect(editorTextarea).toBeVisible();
        if (width >= 1024) {
          const taBox = await measure(editorTextarea);
          expect(taBox.height, 'Private page editor adapts to viewport height').toBeGreaterThanOrEqual(height * 0.55);
          await expect(privateEditor.locator('[data-slot="v1-wiki-private-preview"]')).toBeVisible();
        }
        if (width === 1920 && colorScheme === 'light') await capture(page, '1920-wiki-private-editor-after.png');
        await page.keyboard.press('Escape');
        await assertCleanSurface(page, width, 'wiki-private-editor');

        // ---- 6. Agent Settings: Left-nav + calm max-820px single-column + LeadEditor in Inspector + zero bare ULIDs ----
        await page.goto(`/#/agents/${stage.agentId}/settings`);
        const settingsNav = page.locator('[data-slot="agent-settings-nav"]');
        const settingsPanel = page.locator('[data-slot="agent-settings-panel"]');
        await expect(settingsNav).toBeVisible();
        await expect(settingsPanel).toBeVisible();
        const navBox = await measure(settingsNav);
        const panelBox = await measure(settingsPanel);
        if (width >= 1180) {
          expect(navBox.width, 'Desktop Agent Settings left nav stays ~216px').toBeGreaterThanOrEqual(200);
          expect(navBox.width, 'Desktop Agent Settings left nav stays ~216px').toBeLessThanOrEqual(232);
          expect(panelBox.x, 'Desktop Agent Settings panel sits right of left nav').toBeGreaterThanOrEqual(navBox.x + navBox.width - 1);
          expect(panelBox.width, 'Desktop Agent Settings single-column editing area constrained <= 820px').toBeLessThanOrEqual(822);
        } else {
          expect(panelBox.y, 'Mobile Agent Settings panel sits below top pill nav').toBeGreaterThanOrEqual(navBox.y + navBox.height - 1);
        }
        if (width === 1920 && colorScheme === 'light') await capture(page, '1920-agent-settings-light.png');
        if (width === 1920 && colorScheme === 'dark') await capture(page, '1920-agent-settings-dark.png');
        if (width === 390 && colorScheme === 'light') await capture(page, '390-agent-settings-mobile-light.png');
        await assertCleanSurface(page, width, 'agent-settings-general');

        // Navigate across sections cleanly via left/top nav.
        await settingsNav.getByRole('link', { name: /职责与偏好/ }).click();
        await expect(page).toHaveURL(/section=preferences/);
        await assertCleanSurface(page, width, 'agent-settings-preferences');

        await settingsNav.getByRole('link', { name: /代码与机器/ }).click();
        await expect(page).toHaveURL(/section=sources/);
        await expect(page.getByText('XaineMBPM5.local').first()).toBeVisible();
        await assertCleanSurface(page, width, 'agent-settings-sources');

        await settingsNav.getByRole('link', { name: /派发与权限/ }).click();
        await expect(page).toHaveURL(/section=dispatch/);
        await assertCleanSurface(page, width, 'agent-settings-dispatch');

        await settingsNav.getByRole('link', { name: /分管与协作/ }).click();
        await expect(page).toHaveURL(/section=team/);
        await assertCleanSurface(page, width, 'agent-settings-team');
        await page.getByRole('button', { name: '编辑发布总控分管' }).click();
        const leadSheet = page.locator('[data-slot="sheet"]');
        await expect(leadSheet).toBeVisible();
        await expect(leadSheet.locator('[data-slot="v1-lead-editor"]')).toBeVisible();
        await leadSheet.getByText('托管、权限与派发').click();
        await expect(leadSheet.getByRole('option', { name: 'XaineMBPM5.local' })).toBeAttached();
        await leadSheet.getByLabel('分管名称').fill('发布总控分管（已编辑）');
        await expect(leadSheet).toHaveAttribute('data-dirty', 'true');
        await expect(leadSheet.getByRole('button', { name: '保存' })).toBeVisible();
        if (width === 1920 && colorScheme === 'light') await capture(page, '1920-agent-settings-inspector-after.png');
        await assertCleanSurface(page, width, 'agent-settings-inspector');
        await leadSheet.getByRole('button', { name: '取消' }).click();
        await page.keyboard.press('Escape');

        await settingsNav.getByRole('link', { name: /危险操作/ }).click();
        await expect(page).toHaveURL(/section=danger/);
        await assertCleanSurface(page, width, 'agent-settings-danger');

        // ---- 7. G21: System Settings multi-open accordion + dirty draft visibility + 2K --content-max ----
        await page.goto('/#/system/settings');
        const settingsInner = page.locator('[data-slot="system-content-inner"]');
        await expect(settingsInner).toBeVisible();
        if (width === 2560) {
          const innerBox = await measure(settingsInner);
          expect(innerBox.width, 'System content constrained to --content-max (1680px) at 2K').toBeLessThanOrEqual(1682);
        }
        const rows = page.locator('[data-setting-row]');
        await expect(rows.first()).toBeVisible();
        // Pick two top-level standard settings for deterministic multi-open + dirty-state testing.
        // Use `router.tier` (which always has standard/light options regardless of configured accounts)
        // as the edited row, and `rows.nth(0)` (`router.account`) as the second simultaneously expanded row.
        const firstRow = page.locator('[data-setting-row="router.tier"]');
        const firstBtn = firstRow.locator('button[aria-expanded]');
        const secondBtn = rows.nth(0).locator('button[aria-expanded]');
        await firstBtn.click();
        const firstSelect = firstRow.locator('select').first();
        const curVal = await firstSelect.inputValue();
        await firstSelect.selectOption(curVal === 'light' ? 'standard' : 'light');
        await expect(firstRow).toHaveAttribute('data-dirty', 'true');

        // Expand second row -> BOTH stay open (>= 2) AND first row retains data-dirty="true".
        await secondBtn.click();
        expect(await page.locator('[data-setting-row] button[aria-expanded="true"]').count(), 'G21 multi-open >= 2').toBeGreaterThanOrEqual(2);
        await expect(firstRow).toHaveAttribute('data-dirty', 'true');
        if (width === 1920 && colorScheme === 'light') await capture(page, '1920-system-settings-dirty-after.png');

        // Collapse first row -> dirty marker + dot remain visible on collapsed row!
        await firstBtn.click();
        await expect(firstBtn).toHaveAttribute('aria-expanded', 'false');
        await expect(firstRow).toHaveAttribute('data-dirty', 'true');
        await expect(firstRow.locator('[data-slot="setting-dirty-dot"]')).toBeVisible();
        await assertCleanSurface(page, width, 'system-settings');

        // Check Maintenance tab version report is visible by default with readable machine hostnames.
        await page.goto('/#/system/maintenance');
        await expect(page.locator('[data-slot="v1-system-versions"]')).toHaveAttribute('open', '');
        await expect(page.getByRole('link', { name: 'XaineMBPM5.local' }).first()).toBeVisible();
        await assertCleanSurface(page, width, 'system-maintenance');

        expect(consoleErrors, 'Zero uncaught page errors').toEqual([]);
      } finally {
        await page.close();
      }
    });
  }
}
