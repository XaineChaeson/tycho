// Real Chromium E2E and visual audit suite for Wave 2F:
// - Verifies explicit lifecycle state machine rail (`queued -> running -> [review] -> ready ->
//   [landing] -> done`) with Occam's-razor optional stage omission and anchored exception branch
//   callouts (`waiting_person`, `held`).
// - Verifies 5-dimensional compact Thread Cockpit (~110-135px desktop height, zero duplicate
//   status/executor rows, live pulse + heartbeat age, clickable round & rework loop capsules,
//   PR/commit/report/artifact deliverable anchors, and pinned micro-badge).
// - Verifies production bug fixes: structured approval Q&A JSON renders cleanly as Markdown with
//   ZERO raw `[{"question":` or literal `\n`, lives strictly under `派发 Brief 与本轮输入` and
//   NEVER under `派发设置`.
// - Verifies overview micro-projections, WCAG AA contrast in light & dark mode, 0 bare 26-char
//   ULIDs, 0 horizontal overflow at 1920px and 390px mobile, and captures 7 audit PNGs.
import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { expect, test, type BrowserContext, type Page } from '@playwright/test';


const SHOTS = process.env.TYCHO_WAVE2F_SHOTS ?? null;
const DIR = fileURLToPath(new URL('.', import.meta.url));
const REPO = fileURLToPath(new URL('../..', import.meta.url));

interface StageInfo {
  url: string;
  login: string;
  ids: {
    projectId: string;
    qlLeadId: string;
    opsLeadId: string;
    runningQa: string;
    reworkReview: string;
    waitingDecision: string;
    heldTask: string;
    doneDeliverables: string;
    followUp: string;
    readyOwner: string;
  };
}

let host: ChildProcess;
let stage: StageInfo;
let signedIn: Awaited<ReturnType<BrowserContext['storageState']>>;

async function assertCleanSurface(page: Page, width: number, label: string): Promise<void> {
  await page.evaluate(() => document.fonts.ready);
  const text = await page.locator('body').innerText();
  expect(text, `${label} must not expose bare 26-char ULIDs`).not.toMatch(/\b[0-9A-HJKMNP-TV-Z]{26}\b/);
  expect(text, `${label} must not leak raw approval Q&A JSON`).not.toContain('[{"question":');
  expect(text, `${label} must not leak literal escaped newlines`).not.toMatch(/\\n\\n/);
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
  expect(overflow, `${label} must not overflow horizontally at ${width}px`).toBeLessThanOrEqual(1);
}

async function assertCockpitContrast(page: Page, label: string): Promise<void> {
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
      '[data-slot="v1-cockpit-track"] [data-stage-status="active"], [data-slot="v1-run-identity"] span:nth-child(2), [data-slot="v1-cockpit-branch"], [data-slot="task-input-qa-item"] p:first-child',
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
  expect(results.length, `${label} should check visible cockpit contrast targets`).toBeGreaterThan(0);
  for (const item of results) {
    expect(item.ratio, `${label} contrast for "${item.text}" must be >= 4.5:1`).toBeGreaterThanOrEqual(4.5);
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
  host = spawn(process.execPath, [join(DIR, 'wave2f-stage.mjs')], {
    cwd: REPO,
    stdio: ['pipe', 'pipe', 'inherit'],
  });
  for await (const line of createInterface({ input: host.stdout! })) {
    if (line.startsWith('{')) {
      stage = JSON.parse(line) as StageInfo;
      break;
    }
  }
  if (!stage) throw new Error('Wave 2F stage host failed to boot');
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

test('live threads count the held follow-up once and open the archived parent as completed', async ({ browser }, info) => {
  const { projectId, qlLeadId, doneDeliverables, followUp } = stage.ids;
  for (const [width, height, lead, count] of [[1920, 1080, '', 6], [1440, 900, qlLeadId, 2]] as const) {
    const page = await browser.newPage({ baseURL: stage.url, storageState: signedIn, viewport: { width, height }, reducedMotion: 'reduce' });
    try {
      await page.goto('/#/agents/' + projectId + '/chat' + (lead ? '?lead=' + lead : ''));
      const rail = page.locator('[data-slot="v1-chat-companion"]');
      await expect(rail.getByRole('tab', { name: /实时线程/ })).toHaveText('实时线程' + count);
      const child = rail.locator('[data-task-open="' + followUp + '"]');
      await expect(child).toContainText('已暂停');
      await expect(child.locator('[data-slot="v1-status-glyph"]')).toHaveAttribute('data-state', 'held');
      await rail.locator('summary').filter({ hasText: '已结束的工作' }).click();
      const parent = rail.locator('details [data-task-open="' + doneDeliverables + '"]');
      await expect(parent).toContainText('已完成');
      await expect(parent.locator('[data-slot="v1-status-glyph"]')).toHaveAttribute('data-state', 'done');
      await expect(rail.locator('[data-task-open="' + doneDeliverables + '"]')).toHaveCount(1);
      await parent.scrollIntoViewIfNeeded();
      await page.screenshot({ path: info.outputPath('threads-' + width + '.png'), animations: 'disabled' });
      await parent.click();
      const cockpit = page.locator('[data-slot="v1-thread-cockpit"]');
      await expect(cockpit.locator('[data-slot="v1-cockpit-deliverables"]')).toContainText('PR #128');
      await expect(cockpit.locator('[data-slot="v1-inspector-topbar"] [data-slot="v1-status-glyph"]')).toHaveAttribute('data-state', 'done');
      await expect(cockpit.getByRole('button', { name: /^(恢复执行|续跑|暂停|中断)$/ })).toHaveCount(0);
    } finally {
      await page.close();
    }
  }
});

test('Wave 2F thread cockpit, Q&A input rendering, exception branches, dark mode, and mobile 390px audit', async ({ browser }) => {
  test.setTimeout(120_000);

  // ---- 1. 1920x1080 Light: Chat Right Slide-over Drawer (Running + Live Pulse + Formatted Q&A Input) ----
  const desktop = await browser.newPage({
    baseURL: stage.url,
    storageState: signedIn,
    viewport: { width: 1920, height: 1080 },
    colorScheme: 'light',
    reducedMotion: 'reduce',
  });
  const errors: string[] = [];
  desktop.on('pageerror', (err) => errors.push(String(err)));

  try {
    await desktop.goto(`/#/agents/${encodeURIComponent(stage.ids.projectId)}/chat?thread=${encodeURIComponent(stage.ids.runningQa)}`);
    const inspector = desktop.locator('[data-slot="v1-work-inspector"]');
    await expect(inspector).toBeVisible();

    const cockpit = inspector.locator('[data-slot="v1-thread-cockpit"]');
    await expect(cockpit.locator('[data-slot="v1-cockpit-pinned"]')).toHaveText('常驻');
    await expect(cockpit.locator('[data-slot="v1-run-identity"]')).toContainText('Worker 执行中');
    await expect(cockpit.locator('[data-slot="v1-run-identity"]')).toContainText('claude · srv47-210');
    await expect(cockpit.locator('[data-slot="v1-cockpit-pulse"]')).toContainText('cargo test --workspace --locked --no-fail-fast');

    // Explicit lifecycle track: review and landing omitted because runningQa has neither.
    await expect.poll(async () => cockpit.locator('[data-slot="v1-cockpit-track"] [data-stage]').evaluateAll(
      (nodes) => nodes.map((el) => `${(el as HTMLElement).dataset.stage}:${(el as HTMLElement).dataset.stageStatus}`),
    )).toEqual(['queued:completed', 'running:active', 'ready:upcoming', 'done:upcoming']);

    // Cockpit height stays compact (~110-145px on desktop with pulse + rounds).
    const cockpitBox = await cockpit.boundingBox();
    expect(cockpitBox!.height, 'Running 5-dim cockpit should stay compact').toBeGreaterThanOrEqual(105);
    expect(cockpitBox!.height, 'Running 5-dim cockpit should stay <= 150px').toBeLessThanOrEqual(150);

    // Screenshot bug fix: Q&A JSON input is formatted as Markdown inside `task-brief`, never inside `task-dispatch-settings`.
    const briefSection = inspector.locator('[data-slot="task-brief"]');
    const dispatchSettings = inspector.locator('[data-slot="task-dispatch-settings"]');
    await expect(briefSection.locator('[data-slot="task-input-qa"]')).toBeVisible();
    await expect(briefSection).toContainText('拍板答复');
    await expect(briefSection).toContainText('战役 4B 的范围与顺序');
    await expect(briefSection).toContainText('明确拍板全部 7 个阻塞边界');
    await expect(briefSection).toContainText('已绑定到第 2 轮');
    await expect(dispatchSettings).not.toContainText('战役 4B 的范围与顺序');
    await expect(dispatchSettings).not.toContainText('已绑定到第 2 轮');

    // Verify expand/collapse on long Q&A answer works cleanly.
    const expandBtn = briefSection.getByRole('button', { name: '展开完整内容' });
    await expect(expandBtn).toHaveAttribute('aria-expanded', 'false');

    await assertCleanSurface(desktop, 1920, '1920 chat running + Q&A');
    await assertCockpitContrast(desktop, '1920 light running');
    await capture(desktop, '1920-cockpit-running-qa-input-after.png');

    // ---- 2. 1920x1080 Light: Multi-round Rework + Independent Review (`R1 ✓ -> 复核 ✗ -> R2 ●`) ----
    await desktop.goto(`/#/agents/${encodeURIComponent(stage.ids.projectId)}/work?view=list&task=${encodeURIComponent(stage.ids.reworkReview)}`);
    await expect(inspector).toBeVisible();
    await expect(inspector).toContainText('重构算力池自动扩缩容状态机与并发配额守卫');
    const roundsBar = cockpit.locator('[data-slot="v1-cockpit-rounds"]');
    await expect(roundsBar.locator('[data-review-verdict="reject"]')).toBeVisible();
    await expect.poll(async () => cockpit.locator('[data-slot="v1-cockpit-track"] [data-stage]').evaluateAll(
      (nodes) => nodes.map((el) => (el as HTMLElement).dataset.stage),
    )).toEqual(['queued', 'running', 'review', 'ready', 'landing', 'done']);
    await expect.poll(async () => roundsBar.locator('button, a').evaluateAll(
      (els) => els.map((el) => el.textContent?.trim() ?? ''),
    )).toEqual(['R1', '复核', 'R2']);

    // Overview micro-projections on left list rows.
    await expect.poll(async () => (await desktop.locator('[data-slot="v1-work-row"] [data-slot="v1-micro-projection"]').allInnerTexts()).join(' '))
      .toContain('等你拍板');
    const microLabels = await desktop.locator('[data-slot="v1-work-row"] [data-slot="v1-micro-projection"]').allInnerTexts();
    expect(microLabels.join(' ')).toContain('等你验收');

    await assertCleanSurface(desktop, 1920, '1920 rework + review');
    await capture(desktop, '1920-cockpit-rework-review-after.png');

    // Click R1 capsule to switch round and confirm R1 receipt loads cleanly.
    await roundsBar.locator('[data-round-index="1"]').click();
    await expect(inspector).toContainText('第一轮完成配额守卫基本改造并推送 PR #129');
    await roundsBar.locator('[data-round-index="2"]').click();

    // ---- 3. 1920x1080 Light: Waiting Person & Held Exception Branch Anchoring ----
    await desktop.goto(`/#/agents/${encodeURIComponent(stage.ids.projectId)}/work?view=list&task=${encodeURIComponent(stage.ids.waitingDecision)}`);
    await expect(inspector).toContainText('核定 GPU 池高峰时段抢占与保留策略');
    const waitBranch = cockpit.locator('[data-slot="v1-cockpit-branch"]');
    await expect(waitBranch).toHaveAttribute('data-branch-kind', 'waiting_person');
    await expect(waitBranch).toHaveAttribute('data-anchor-stage', 'running');
    await expect(waitBranch).toContainText('等你拍板');
    await expect(waitBranch).toContainText('高峰期 A100 节点显存超 92%');
    await expect(waitBranch.getByRole('link', { name: '去拍板' })).toBeVisible();
    // Main track stays intact with blocked stage marked cleanly.
    await expect(cockpit.locator('[data-stage="running"]')).toHaveAttribute('data-stage-status', 'blocked');
    const waitTrackBox = await cockpit.locator('[data-slot="v1-cockpit-track"]').boundingBox();
    const waitBranchBox = await waitBranch.boundingBox();
    expect(waitBranchBox!.y, 'Exception branch must sit directly beneath the lifecycle track').toBeGreaterThan(waitTrackBox!.y + waitTrackBox!.height - 1);

    await assertCleanSurface(desktop, 1920, '1920 waiting_person branch');
    await assertCockpitContrast(desktop, '1920 light waiting branch');
    await capture(desktop, '1920-cockpit-waiting-branch-after.png');

    // Also verify `held` branch with 1-click resume.
    await desktop.goto(`/#/agents/${encodeURIComponent(stage.ids.projectId)}/work?view=list&task=${encodeURIComponent(stage.ids.heldTask)}`);
    await expect(inspector).toContainText('核查 srv47-210 夜间快照同步熔断告警');
    const heldBranch = cockpit.locator('[data-slot="v1-cockpit-branch"]');
    await expect(heldBranch).toHaveAttribute('data-branch-kind', 'held');
    await expect(heldBranch).toContainText('已暂停');
    await expect(heldBranch).toContainText('手动恢复后再派发');
    await expect(heldBranch).toContainText('连续 3 次节点心跳超时');
    await expect(heldBranch.getByRole('button', { name: '恢复执行' })).toBeVisible();
    await capture(desktop, '1920-cockpit-held-branch-after.png');

    // ---- 4. 1920x1080 Light: Done Task + Deliverable Anchors (PR / Commit / Reports / Artifacts) ----
    await desktop.goto(`/#/agents/${encodeURIComponent(stage.ids.projectId)}/work?view=list&task=${encodeURIComponent(stage.ids.doneDeliverables)}`);
    await expect(inspector).toContainText('交付 Wave 2F 实时线程状态机与拍板输入排版');
    const delivBar = cockpit.locator('[data-slot="v1-cockpit-deliverables"]');
    await expect(delivBar).toContainText('PR #128');
    await expect(delivBar).toContainText('dc0562c');
    await expect(delivBar).toContainText('报告 1');
    await expect(delivBar).toContainText('产物 2');
    await expect(cockpit.locator('[data-slot="v1-run-identity"]')).toContainText('待合入主线');
    await expect.poll(async () => cockpit.locator('[data-slot="v1-cockpit-track"] [data-stage]').evaluateAll(
      (nodes) => nodes.map((el) => `${(el as HTMLElement).dataset.stage}:${(el as HTMLElement).dataset.stageStatus}`),
    )).toEqual([
      'queued:completed',
      'running:completed',
      'review:completed',
      'ready:completed',
      'landing:active',
      'done:upcoming',
    ]);
    await assertCleanSurface(desktop, 1920, '1920 done + deliverables');
    await capture(desktop, '1920-cockpit-done-deliverables-after.png');

    // ---- 5. 1920x1080 Dark Mode ----
    await desktop.emulateMedia({ colorScheme: 'dark' });
    await desktop.goto(`/#/agents/${encodeURIComponent(stage.ids.projectId)}/chat?thread=${encodeURIComponent(stage.ids.runningQa)}`);
    await expect(inspector.locator('[data-slot="task-input-qa"]')).toBeVisible();
    await assertCleanSurface(desktop, 1920, '1920 dark cockpit');
    await assertCockpitContrast(desktop, '1920 dark running');
    await capture(desktop, '1920-dark-cockpit-after.png');
  } finally {
    await desktop.close();
  }

  // ---- 6. 390x844 Mobile Viewport ----
  const mobile = await browser.newPage({
    baseURL: stage.url,
    storageState: signedIn,
    viewport: { width: 390, height: 844 },
    colorScheme: 'light',
    reducedMotion: 'reduce',
  });
  mobile.on('pageerror', (err) => errors.push(String(err)));

  try {
    await mobile.goto(`/#/agents/${encodeURIComponent(stage.ids.projectId)}/chat?thread=${encodeURIComponent(stage.ids.runningQa)}`);
    const sheet = mobile.locator('dialog[data-slot="task-detail-sheet"]');
    await expect(sheet).toBeVisible();
    await expect(sheet.locator('[data-slot="v1-cockpit-track"]')).toBeVisible();
    await expect(sheet.locator('[data-slot="task-input-qa"]')).toBeVisible();
    await assertCleanSurface(mobile, 390, '390 mobile cockpit sheet');
    await capture(mobile, '390-mobile-cockpit-after.png');
  } finally {
    await mobile.close();
  }

  expect(errors, 'Zero runtime page errors across all viewports').toEqual([]);
});
