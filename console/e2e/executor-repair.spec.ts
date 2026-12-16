// Real-browser E2E & visual verification for WP4:
// - Strict loopback-only network isolation (zero external requests from browser or stage host)
// - Unified ExecutorRepairCard on Task Diagnostics (executor_env_error) + native modal confirm + Esc focus restore
// - Draft preservation across modal open/cancel & diagnostics tab switches
// - Real service repair -> node apply_executor_update(repair:true) -> v72 ledger.repairStore auto-recovery of held task
// - 4-layer separation: source_error and owner_paused NEVER render ExecutorRepairCard
// - Owner Inbox ("待主人处理") includes needs_owner_approval and excludes owner_paused / technical_blocked
// - Dense 33-machine Compute Fleet renders truthful probe status labels (缺少命令运行库 / 仅检测到桌面应用)
// - Captures light & dark screenshots at 390×844, 1440×900, 1920×1080 + 20px font stress + mechanical DOM probe.
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { expect, test, type Page } from '@playwright/test';

const REPO = fileURLToPath(new URL('../..', import.meta.url));
const SHOTS_DIR = process.env.TYCHO_WP4_SHOTS || '';
const PROBE_LOG = SHOTS_DIR ? join(SHOTS_DIR, 'visual-probe.jsonl') : '';

interface StageInfo {
  url: string;
  login: string;
  projectId: string;
  taskEnvId: string;
  taskEnvNoOptInId: string;
  taskSourceId: string;
  taskPausedId: string;
  taskNeedsOwnerId: string;
}

async function setTheme(page: Page, theme: 'light' | 'dark') {
  await page.emulateMedia({ colorScheme: theme, reducedMotion: 'reduce' });
  await page.evaluate((mode) => {
    document.documentElement.dataset.theme = mode;
    document.documentElement.classList.toggle('dark', mode === 'dark');
    document.documentElement.style.colorScheme = mode;
  }, theme);
}

async function probeAndAssert(page: Page, label: string, options: { mobile?: boolean; checkRepairCard?: boolean } = {}) {
  const report = await page.evaluate(({ mobile, checkRepairCard }) => {
    const overflow = {
      scroll: document.documentElement.scrollWidth,
      client: document.documentElement.clientWidth,
    };
    const ulidRe = /\b[0-9A-HJKMNP-TV-Z]{26}\b/;
    const jsonLeakRe = /\{"[a-zA-Z0-9_]+":/;
    const proseLeaks: string[] = [];
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    let node: Node | null;
    while ((node = walker.nextNode())) {
      const parent = node.parentElement;
      if (!parent || parent.closest('code, pre, script, style')) continue;
      const style = getComputedStyle(parent);
      if (style.display === 'none' || style.visibility === 'hidden') continue;
      const txt = (node.textContent ?? '').trim();
      if (!txt) continue;
      if (ulidRe.test(txt) || jsonLeakRe.test(txt)) {
        proseLeaks.push(txt.slice(0, 80));
      }
    }
    const touchViolations: { text: string; width: number; height: number }[] = [];
    const occludedButtons: string[] = [];
    if (checkRepairCard) {
      const card = document.querySelector('[data-slot="v1-executor-repair-card"]');
      if (card) {
        const buttons = [...(card.querySelector('dialog[open]') ?? card).querySelectorAll('button')];
        for (const btn of buttons) {
          const rect = btn.getBoundingClientRect();
          if (rect.width <= 0 || rect.height <= 0) continue;
          if (mobile && Math.min(rect.width, rect.height) < 39.5) {
            touchViolations.push({ text: (btn.textContent ?? '').trim(), width: Math.round(rect.width), height: Math.round(rect.height) });
          }
          const cx = rect.left + rect.width / 2;
          const cy = rect.top + rect.height / 2;
          if (cx >= 0 && cy >= 0 && cx <= window.innerWidth && cy <= window.innerHeight) {
            const hit = document.elementFromPoint(cx, cy);
            if (hit && !btn.contains(hit) && hit !== btn) {
              occludedButtons.push((btn.textContent ?? '').trim());
            }
          }
        }
      }
    }
    return { overflow, proseLeaks, touchViolations, occludedButtons };
  }, { mobile: Boolean(options.mobile), checkRepairCard: Boolean(options.checkRepairCard) });

  if (PROBE_LOG) {
    mkdirSync(SHOTS_DIR, { recursive: true });
    appendFileSync(PROBE_LOG, JSON.stringify({ label, ...report }) + '\n');
  }
  expect(report.overflow.scroll, `${label} horizontal overflow`).toBeLessThanOrEqual(report.overflow.client + 1);
  expect(report.proseLeaks, `${label} raw ULID/JSON prose leaks`).toEqual([]);
  expect(report.touchViolations, `${label} mobile touch target >= 40px`).toEqual([]);
  expect(report.occludedButtons, `${label} repair card button occlusion`).toEqual([]);
}

async function captureShot(page: Page, name: string) {
  const archive = name.startsWith('machine-install-') || name.startsWith('wp4-repair-') || name.startsWith('wp4-diag-repair-');
  if (!SHOTS_DIR && !archive) return;
  if (SHOTS_DIR) mkdirSync(SHOTS_DIR, { recursive: true });
  await page.evaluate(() => document.fonts.ready.then(() => new Promise<void>((resolve) => {
    requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
  })));
  const path = SHOTS_DIR ? join(SHOTS_DIR, `${name}.png`) : test.info().outputPath(`compute-${name}.png`);
  await page.screenshot({ path, animations: 'disabled' });
}

test('WP4 unified diagnostics, repair card, hold/inbox separation, dense fleet, draft/focus safety, and 3-viewport light/dark visual gate', async ({ page }) => {
  if (PROBE_LOG) {
    mkdirSync(SHOTS_DIR, { recursive: true });
    writeFileSync(PROBE_LOG, '');
  }

  const externalRequests: string[] = [];
  const submitted: number[] = [];
  page.on('requestfinished', request => {
    if (new URL(request.url()).pathname !== '/api/executors/updates/run') return;
    const elapsed = request.timing().responseEnd;
    submitted.push(elapsed);
    console.log('repair-receipt-ms', submitted.length, elapsed);
    if (PROBE_LOG) appendFileSync(PROBE_LOG, JSON.stringify({ action: 'install-or-repair', count: submitted.length, elapsed }) + '\n');
  });
  await page.route('**/*', (route) => {
    const rawUrl = route.request().url();
    if (rawUrl.startsWith('data:') || rawUrl.startsWith('blob:')) {
      return route.continue();
    }
    const parsed = new URL(rawUrl);
    if (parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost' || parsed.hostname === '[::1]') {
      return route.continue();
    }
    externalRequests.push(rawUrl);
    return route.abort('blockedbyclient');
  });

  const host = spawn(process.execPath, ['console/e2e/executor-repair-stage.mjs'], {
    cwd: REPO,
    stdio: ['pipe', 'pipe', 'inherit'],
    env: { ...process.env },
  });
  const closed = once(host, 'close');
  const consoleErrors: string[] = [];
  const pageErrors: string[] = [];
  page.on('console', (msg) => { if (msg.type() === 'error') consoleErrors.push(msg.text()); });
  page.on('pageerror', (err) => pageErrors.push(String(err)));

  try {
    let stage: StageInfo | undefined;
    for await (const line of createInterface({ input: host.stdout })) {
      if (line.startsWith('{')) { stage = JSON.parse(line); break; }
    }
    if (!stage) throw new Error('WP4 E2E stage ended before printing startup JSON');

    await page.setViewportSize({ width: 1440, height: 900 });
    await setTheme(page, 'light');
    await page.goto(stage.url + stage.login);
    await page.getByRole('button', { name: '进入', exact: true }).click();
    await expect(page.locator('[data-ui="v1"]')).toBeVisible();

    // 1. Owner Inbox: needs_owner_approval appears; owner_paused and technical_blocked (source_error) do NOT!
    await page.goto(`${stage.url}/#/inbox`);
    await expect(page.getByRole('heading', { name: '需主人拍板确认恢复的任务' })).toBeVisible();
    await expect(page.getByText('主人主动暂停的排期任务')).toHaveCount(0);
    await expect(page.getByText('仓库克隆失败（取源层）')).toHaveCount(0);
    await probeAndAssert(page, 'inbox-1440-light');
    await captureShot(page, 'wp4-inbox-1440-light');

    // 2. Dense 33-machine Compute Fleet: truthful probe labels across 1440 & 1920 light/dark + scrolled state.
    await page.goto(`${stage.url}/#/compute?tab=machines`);
    const fleet = page.locator('[data-slot="v1-executor-fleet"]');
    await expect(fleet).toBeVisible();
    await expect(fleet).toContainText('缺少命令运行库');
    await expect(fleet).toContainText('仅检测到桌面应用');
    await expect(fleet).toContainText('版本核对失败');
    await probeAndAssert(page, 'fleet-1440-light');
    await captureShot(page, 'wp4-fleet-1440-light');

    await setTheme(page, 'dark');
    await probeAndAssert(page, 'fleet-1440-dark');
    await captureShot(page, 'wp4-fleet-1440-dark');

    await page.setViewportSize({ width: 1920, height: 1080 });
    await setTheme(page, 'light');
    await probeAndAssert(page, 'fleet-1920-light');
    await captureShot(page, 'wp4-fleet-1920-light');

    await setTheme(page, 'dark');
    await probeAndAssert(page, 'fleet-1920-dark');
    await captureShot(page, 'wp4-fleet-1920-dark');

    const desktop = page.locator('[data-machine-id="win-desktop-only"]');
    await desktop.getByRole('button', { name: '机器管理' }).click();
    const agy = desktop.locator('[data-machine-exec="gemini"]');
    await agy.getByRole('button', { name: '安装执行器' }).click();
    await agy.getByRole('combobox').selectOption({ label: 'WP4 诊断与修复验收' });
    const install = agy.getByRole('button', { name: '安装执行器' });
    for (const [width, height] of [[390, 844], [1440, 900], [1920, 1080]] as const) {
      await page.setViewportSize({ width, height });
      for (const theme of ['light', 'dark'] as const) {
        await setTheme(page, theme);
        await install.scrollIntoViewIfNeeded();
        await install.focus();
        const start = performance.now();
        await page.keyboard.press('Enter');
        await expect(page.getByRole('button', { name: '确认执行' })).toBeVisible();
        await expect(page.getByRole('dialog')).toContainText('WP4 诊断与修复验收');
        await expect(page.getByRole('dialog').getByRole('checkbox')).toHaveCount(0);
        const label = 'machine-install-' + width + '-' + theme;
        await probeAndAssert(page, label, { mobile: width === 390, checkRepairCard: true });
        console.log('repair-confirm-ms', label, Math.round(performance.now() - start));
        await captureShot(page, label);
        await page.keyboard.press('Escape');
        await expect(install).toBeFocused();
      }
    }
    expect(submitted).toHaveLength(0);

    // 3. Task Diagnostics on source_error: shows source alert, NEVER ExecutorRepairCard.
    await page.setViewportSize({ width: 1440, height: 900 });
    await setTheme(page, 'light');
    await page.goto(`${stage.url}/#/agents/${stage.projectId}/work?task=${stage.taskSourceId}&tab=diag`);
    await expect(page.locator('[data-slot="v1-work-diag-source-alert"]')).toBeVisible();
    await expect(page.locator('[data-slot="v1-executor-repair-card"]')).toHaveCount(0);
    await probeAndAssert(page, 'diag-source-1440-light');
    await captureShot(page, 'wp4-diag-source-1440-light');

    // 4. Task Diagnostics on executor_env_error: unified ExecutorRepairCard + local bootstrap across ALL 3 viewports × light/dark.
    await page.goto(`${stage.url}/#/agents/${stage.projectId}/work?task=${stage.taskEnvId}&tab=diag`);
    const card = page.locator('[data-slot="v1-executor-repair-card"]');
    await expect(card).toBeVisible();
    await expect(card).toContainText('win-workstation');
    await expect(card).toContainText('版本核对失败');
    await expect(card).toContainText('本机最小引导');

    // 1440×900 light & dark
    await probeAndAssert(page, 'diag-repair-1440-light', { checkRepairCard: true });
    await captureShot(page, 'wp4-diag-repair-1440-light');

    await setTheme(page, 'dark');
    await probeAndAssert(page, 'diag-repair-1440-dark', { checkRepairCard: true });
    await captureShot(page, 'wp4-diag-repair-1440-dark');

    // 1920×1080 light & dark
    await page.setViewportSize({ width: 1920, height: 1080 });
    await setTheme(page, 'light');
    await probeAndAssert(page, 'diag-repair-1920-light', { checkRepairCard: true });
    await captureShot(page, 'wp4-diag-repair-1920-light');

    await setTheme(page, 'dark');
    await probeAndAssert(page, 'diag-repair-1920-dark', { checkRepairCard: true });
    await captureShot(page, 'wp4-diag-repair-1920-dark');

    // 390×844 mobile light & dark (with touch target >= 40px check + scroll check)
    await page.setViewportSize({ width: 390, height: 844 });
    await setTheme(page, 'dark');
    await card.scrollIntoViewIfNeeded();
    await probeAndAssert(page, 'diag-repair-390-dark', { mobile: true, checkRepairCard: true });
    await captureShot(page, 'wp4-diag-repair-390-dark');

    await setTheme(page, 'light');
    await probeAndAssert(page, 'diag-repair-390-light', { mobile: true, checkRepairCard: true });
    await captureShot(page, 'wp4-diag-repair-390-light');

    // Mobile 390×844 confirmation dialog with default-OFF auto-recover toggle
    await card.getByRole('button', { name: '修复执行器' }).click();
    await expect(page.locator('[data-slot="v1-repair-auto-recover-toggle"]')).not.toBeChecked();
    await probeAndAssert(page, 'diag-repair-modal-390-light', { mobile: true, checkRepairCard: true });
    await captureShot(page, 'wp4-repair-modal-390-light');
    await page.keyboard.press('Escape');
    await expect(page.getByRole('button', { name: '确认执行' })).toHaveCount(0);

    // 20px root font-size stress check at 1440×900
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.evaluate(() => { document.documentElement.style.fontSize = '20px'; });
    await probeAndAssert(page, 'diag-repair-20px-stress', { checkRepairCard: true });
    await captureShot(page, 'wp4-diag-repair-20px-light');
    await page.evaluate(() => { document.documentElement.style.fontSize = ''; });

    // 5. Draft preservation + keyboard focus + native confirmation dialog Esc restore + end-to-end auto-recovery!
    // The editor unmounts on the diagnostics tab. A conditional check here used to skip the draft entirely.
    const live = page.getByRole('tab', { name: '实时流', exact: true });
    const diagnostics = page.getByRole('tab', { name: '派发诊断', exact: true });
    const followUpInput = page.getByRole('textbox', { name: /向该线程补充/ });
    const draftText = '待修复后核对 Windows 节点执行日志';
    await live.click();
    await followUpInput.fill(draftText);
    await diagnostics.click();

    const repairBtn = card.getByRole('button', { name: '修复执行器' });
    await repairBtn.focus();
    await expect(repairBtn).toBeFocused();
    await repairBtn.hover();
    await repairBtn.click();
    await expect(page.getByRole('button', { name: '确认执行' })).toBeVisible();
    // Explicit auto-recover opt-in MUST be rendered unchecked by default!
    const optInCheckbox = page.locator('[data-slot="v1-repair-auto-recover-toggle"]');
    await expect(optInCheckbox).toBeVisible();
    await expect(optInCheckbox).not.toBeChecked();
    await captureShot(page, 'wp4-repair-modal-1440-light');

    await setTheme(page, 'dark');
    await captureShot(page, 'wp4-repair-modal-1440-dark');
    await setTheme(page, 'light');

    // Esc closes modal, restores focus to repair button, and preserves unsaved draft text.
    await page.keyboard.press('Escape');
    await expect(page.getByRole('button', { name: '确认执行' })).toHaveCount(0);
    await expect(repairBtn).toBeFocused();
    await live.click();
    await expect(followUpInput).toHaveValue(draftText);
    await captureShot(page, 'wp4-repair-draft-after-esc-1440-light');
    await diagnostics.click();
    await expect(repairBtn).toBeVisible();

    // 5b. Conflict (409 ATTEMPT_IN_PROGRESS) & stale plan (409 PLAN_STALE_OR_NOT_ELIGIBLE) MUST display explicit error alert and NEVER "已提交"!
    const recoveryChoices: boolean[] = [];
    let interceptStage: 'conflict' | 'stale' | 'pass' = 'conflict';
    await page.route('**/api/executors/updates/run', (route) => {
      recoveryChoices.push(route.request().postDataJSON().repair.auto_recover_on_recheck);
      if (interceptStage === 'conflict') {
        interceptStage = 'stale';
        return route.fulfill({
          status: 409,
          contentType: 'application/json',
          body: JSON.stringify({ error: '该机器此执行器已有进行中的安装或修复尝试', code: 'ATTEMPT_IN_PROGRESS' }),
        });
      }
      if (interceptStage === 'stale') {
        interceptStage = 'pass';
        return route.fulfill({
          status: 409,
          contentType: 'application/json',
          body: JSON.stringify({ error: '目标机器的执行器方案、版本或在线状态已变化，未提交修复', code: 'PLAN_STALE_OR_NOT_ELIGIBLE' }),
        });
      }
      return route.continue();
    });

    await repairBtn.click();
    await expect(optInCheckbox).not.toBeChecked();
    await page.getByRole('button', { name: '确认执行' }).click();
    await expect(card.getByRole('alert')).toContainText('未提交修复：该机器此执行器已有进行中的安装或修复尝试');
    await expect(card.getByRole('status')).toHaveCount(0);
    await captureShot(page, 'wp4-repair-conflict-1440-light');

    await setTheme(page, 'dark');
    await captureShot(page, 'wp4-repair-conflict-1440-dark');
    await setTheme(page, 'light');

    await repairBtn.click();
    await expect(optInCheckbox).not.toBeChecked();
    await page.getByRole('button', { name: '确认执行' }).click();
    await expect(card.getByRole('alert')).toContainText('未提交修复：目标机器的执行器方案、版本或在线状态已变化');
    await expect(card.getByRole('status')).toHaveCount(0);
    await captureShot(page, 'wp4-repair-stale-1440-light');

    // 5c. Explicit opt-in execution -> check checkbox -> confirm -> real node runs apply_executor_update(repair:true) ->
    //     ONLY the explicitly opted-in task auto-recovers to queued; sibling non-opted-in held task stays held!
    await repairBtn.click();
    await expect(optInCheckbox).not.toBeChecked();
    await optInCheckbox.check();
    await expect(optInCheckbox).toBeChecked();
    await captureShot(page, 'wp4-repair-modal-checked-1440-light');

    const start = performance.now();
    const receipt = page.waitForResponse(response =>
      new URL(response.url()).pathname === '/api/executors/updates/run' && response.request().method() === 'POST');
    await page.getByRole('button', { name: '确认执行' }).click();
    await expect(card.getByRole('status')).toContainText('已提交至 win-workstation');

    const response = await receipt;
    expect(response.status()).toBe(200);
    expect(recoveryChoices).toEqual([false, false, true]);
    const result = await response.json();
    expect(result.replayed).toBe(false);
    expect(result.queued).toHaveLength(1);
    expect(result.queued[0]).toMatchObject({
      machine_id: 'win-workstation',
      repair: { task_id: stage.taskEnvId, auto_recover_on_recheck: true },
    });
    console.log('repair submission', response.status(), recoveryChoices, result.queued.length);

    await expect.poll(async () => {
      const res = await page.request.get(`${stage!.url}/api/tasks/${stage!.taskEnvId}`);
      expect(res.status()).toBe(200);
      const data = await res.json() as { task?: { state?: string } };
      return data.task?.state;
    }, { timeout: 10_000 }).toBe('queued');

    console.log('repair-recovered-ms', Math.round(performance.now() - start));
    const siblingRes = await page.request.get(`${stage.url}/api/tasks/${stage.taskEnvNoOptInId}`);
    expect(siblingRes.status()).toBe(200);
    const siblingData = await siblingRes.json() as { task?: { state?: string } };
    expect(siblingData.task?.state, 'sibling held task without explicit opt-in MUST remain held').toBe('held');

    await live.click();
    await expect(followUpInput).toHaveValue(draftText);
    await captureShot(page, 'wp4-repair-recovered-1440-light');
    const unexpectedConsoleErrors = consoleErrors.filter((msg) => !msg.includes('status of 409 (Conflict)'));
    expect(externalRequests, 'zero non-loopback requests allowed in isolated E2E').toEqual([]);
    expect(unexpectedConsoleErrors, 'browser console errors').toEqual([]);
    expect(pageErrors, 'browser page errors').toEqual([]);
  } finally {
    host.stdin.end();
    await closed;
  }
  expect((await closed)[0], 'repair stage ledger checks').toBe(0);
});
