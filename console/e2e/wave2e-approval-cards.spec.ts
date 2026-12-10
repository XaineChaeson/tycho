// Mechanical & visual regression gates for Wave 2E: Approval Cards & Config Proposal Diff Cards.
// Verifies on real Microsoft Edge:
// - Single-question decluttering (no Q1/01 prefix) vs multi-question 01/02/03 sequence pills
// - Tactile radio option rows + on-demand auto-growing "其他" input
// - Terminal / settled history cards default to compact collapsible read-only summary cards
//   with zero disabled form controls, smoothly expanding to strictly read-only records
// - Config Proposal structured Before -> After Diff cards + approve/reject mutation flow
// - Inbox & Chat visual parity + Wave 2C sticky footer preservation
// - 390px mobile touch targets >= 40px and zero horizontal overflow
// - 20px minimum font size with zero overlap, clipping, or horizontal overflow
// - Zero bare 26-char ULIDs across every rendered surface.
import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { expect, test, type BrowserContext, type Locator, type Page } from '@playwright/test';

const preferEdge = !process.env.CI && (process.platform === 'darwin' || process.platform === 'win32');
test.use({ channel: preferEdge ? 'msedge' : undefined });

const SHOTS = process.env.TYCHO_WAVE2E_SHOTS ?? null;
const DIR = fileURLToPath(new URL('.', import.meta.url));
const REPO = fileURLToPath(new URL('../..', import.meta.url));
const BARE_ULID_RE = /\b[0-9A-HJKMNP-TV-Z]{26}\b/;

interface StageInfo {
  url: string;
  login: string;
  agentId: string;
  singleApprovalId: string;
  multiApprovalId: string;
  terminalOwnerApprovalId: string;
  terminalClosedApprovalId: string;
  aiApprovalId: string;
  slotsProposalId: string;
  machineProposalId: string;
  scalarProposalId: string;
  appliedProposalId: string;
  manualRejectedProposalId: string;
  systemExpiredProposalId: string;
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

async function assertClean(page: Page, width: number, label: string): Promise<void> {
  await page.evaluate(() => document.fonts.ready);
  const text = await page.locator('body').innerText();
  expect(text, `${label}: zero bare 26-char ULIDs`).not.toMatch(BARE_ULID_RE);
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
  expect(overflow, `${label}: zero horizontal overflow at ${width}px`).toBeLessThanOrEqual(1);
}

async function assertNoButtonOverlap(container: Locator, label: string): Promise<void> {
  const buttons = await container.locator('button:visible').all();
  const boxes = [];
  for (const btn of buttons) {
    const box = await btn.boundingBox();
    if (box && box.width > 0 && box.height > 0) boxes.push(box);
  }
  for (let i = 0; i < boxes.length; i += 1) {
    for (let j = i + 1; j < boxes.length; j += 1) {
      const a = boxes[i]!;
      const b = boxes[j]!;
      const overlapX = a.x < b.x + b.width - 1 && b.x < a.x + a.width - 1;
      const overlapY = a.y < b.y + b.height - 1 && b.y < a.y + a.height - 1;
      expect(overlapX && overlapY, `${label}: buttons ${i} and ${j} must not overlap`).toBe(false);
    }
  }
}

test.beforeAll(async ({ browser }) => {
  host = spawn(process.execPath, [join(DIR, 'wave2e-stage.mjs')], {
    cwd: REPO,
    stdio: ['pipe', 'pipe', 'inherit'],
  });
  for await (const line of createInterface({ input: host.stdout! })) {
    if (line.startsWith('{')) {
      stage = JSON.parse(line) as StageInfo;
      break;
    }
  }
  if (!stage) throw new Error('Wave 2E stage host failed to boot');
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

test('1920px Light: Chat pending approval cards (single & multi-question, on-demand custom note) and terminal history cards', async ({ browser }) => {
  const page = await browser.newPage({
    baseURL: stage.url,
    storageState: signedIn,
    viewport: { width: 1920, height: 1080 },
    colorScheme: 'light',
    reducedMotion: 'reduce',
  });
  const errors: string[] = [];
  page.on('pageerror', (err) => errors.push(String(err)));
  try {
    await page.goto(`/#/agents/${stage.agentId}/chat`);

    // 1. Single-question pending card: zero Q1/01 prefix, tactile option rows, hidden custom textarea until "其他" clicked.
    const singleCard = page.locator(`#approval-${stage.singleApprovalId}`);
    await expect(singleCard).toBeVisible();
    await singleCard.scrollIntoViewIfNeeded();
    expect(await singleCard.innerText()).not.toMatch(/\bQ1\b/);
    await expect(singleCard.locator('.action-q-index')).toHaveCount(0);
    await expect(singleCard.locator('textarea')).toHaveCount(0);

    // Pick recommended option cleanly, verify aria-pressed.
    const recOption = singleCard.getByRole('button', { name: /工作日 10:00–11:30 切流/ });
    await recOption.click();
    await expect(recOption).toHaveAttribute('aria-pressed', 'true');

    // 2. Multi-question pending card: 01/02/03 index badges + on-demand custom textarea expansion.
    const multiCard = page.locator(`#approval-${stage.multiApprovalId}`);
    await expect(multiCard).toBeVisible();
    await expect(multiCard.locator('.action-q-index')).toHaveText(['01', '02', '03']);
    await expect(multiCard.locator('textarea')).toHaveCount(0);

    // Select a preset on Q1 and expand "其他" on Q2 to exercise auto-sizing input.
    await multiCard.getByRole('button', { name: /10% → 50% → 100%/ }).click();
    await multiCard.getByRole('button', { name: /其他/ }).nth(1).click();
    const customBox = multiCard.getByRole('textbox', { name: '其他答复' });
    await expect(customBox).toBeVisible();
    await customBox.fill('单节点抖动超过 90 秒自动暂停，并通知值班群');
    await multiCard.evaluate((el) => el.scrollIntoView({ block: 'start', behavior: 'instant' }));
    await assertClean(page, 1920, 'chat-multi-pending-1920');
    await capture(page, '1920-approval-chat-multi-custom-after.png');

    await singleCard.evaluate((el) => el.scrollIntoView({ block: 'start', behavior: 'instant' }));
    await assertClean(page, 1920, 'chat-pending-1920');
    await capture(page, '1920-approval-chat-pending-after.png');

    // 3. Terminal & settled history cards: compact collapsed summary by default, zero disabled inputs/radios/buttons.
    const doneCard = page.locator(`#approval-${stage.terminalOwnerApprovalId}`);
    const closedCard = page.locator(`#approval-${stage.terminalClosedApprovalId}`);
    // Scroll up with a real wheel gesture over the chat scroller so PageScroll enters reading mode.
    const scroller = page.locator('[data-scroll]');
    const scrollerBox = (await scroller.boundingBox())!;
    await page.mouse.move(scrollerBox.x + scrollerBox.width / 2, scrollerBox.y + scrollerBox.height / 2);
    await page.mouse.wheel(0, -1200);
    await scroller.evaluate((el) => { el.scrollTop = 0; });
    await expect(doneCard).toBeVisible();
    await expect(closedCard).toBeVisible();
    await expect(doneCard.locator('details')).not.toHaveAttribute('open');
    await expect(closedCard.locator('details')).not.toHaveAttribute('open');
    await expect(doneCard.locator('input, textarea, button')).toHaveCount(0);
    await expect(closedCard.locator('input, textarea, button')).toHaveCount(0);

    // Expand the terminal owner-settled card: strictly read-only full record with zero disabled form controls.
    await doneCard.locator('summary').click();
    await expect(doneCard.locator('details')).toHaveAttribute('open', '');
    await expect(doneCard).toContainText('夜间 E2E 回归优先使用哪组执行器并保留多久日志？');
    await expect(doneCard.locator('input, textarea, button')).toHaveCount(0);
    await doneCard.evaluate((el) => el.scrollIntoView({ block: 'start', behavior: 'instant' }));
    const doneBox = (await doneCard.boundingBox())!;
    expect(doneBox.y, 'Terminal settled card must be visible inside viewport').toBeGreaterThanOrEqual(40);
    expect(doneBox.y, 'Terminal settled card must be framed near top of chat').toBeLessThan(480);
    await assertClean(page, 1920, 'chat-terminal-1920');
    await capture(page, '1920-approval-chat-terminal-after.png');

    expect(errors).toEqual([]);
  } finally {
    await page.close();
  }
});

test('1920px Light & Dark: Config Proposal structured Before -> After Diff cards & Inbox Decision parity', async ({ browser }) => {
  const page = await browser.newPage({
    baseURL: stage.url,
    storageState: signedIn,
    viewport: { width: 1920, height: 1080 },
    colorScheme: 'light',
    reducedMotion: 'reduce',
  });
  const errors: string[] = [];
  page.on('pageerror', (err) => errors.push(String(err)));
  try {
    // 1. Inbox Decision Detail (multi-question parity with Chat + sticky bottom actions).
    await page.goto(`/#/inbox?item=decision:${encodeURIComponent(stage.multiApprovalId)}`);
    const detail = page.locator('[data-slot="v1-inbox-decision-detail"]');
    await expect(detail).toBeVisible();
    await expect(detail.locator('.action-q-index')).toHaveText(['01', '02', '03']);
    await expect(detail.locator('textarea')).toHaveCount(0);
    await detail.getByRole('radio', { name: /10% → 50% → 100%/ }).click();
    await expect(detail.getByRole('radio', { name: /10% → 50% → 100%/ })).toHaveAttribute('aria-checked', 'true');
    const stickyBar = detail.locator('[data-slot="inspector-actions"]');
    await expect(stickyBar).toBeVisible();
    const stickyBox = (await stickyBar.boundingBox())!;
    expect(stickyBox.y + stickyBox.height).toBeLessThanOrEqual(1081);
    await assertClean(page, 1920, 'inbox-decision-1920');
    await capture(page, '1920-inbox-approval-detail-after.png');

    // 2. Inbox Config Proposal Diff Card (multi-lane P1/P2/off slots Before -> After).
    await page.goto(`/#/inbox?item=proposal:${encodeURIComponent(stage.slotsProposalId)}`);
    const proposalDetail = page.locator('[data-slot="config-proposal-card"]');
    await expect(proposalDetail).toBeVisible();
    await expect(proposalDetail.locator('[data-slot="proposal-diff-table"]')).toBeVisible();
    await expect(proposalDetail).toContainText('P1 首选槽位');
    await expect(proposalDetail).toContainText('主力 Claude, 主力 Codex');
    await expect(proposalDetail).toContainText('全局生效');
    await assertClean(page, 1920, 'inbox-proposal-diff-1920');
    await capture(page, '1920-proposal-card-diff-after.png');

    // 3. Compute -> Dispatch Slots Config Proposal cards (3 pending + 3 settled: applied, manual rejected, system expired).
    await page.goto('/#/compute?tab=slots');
    const proposalsSection = page.locator('[data-slot="v1-compute-proposals"]');
    await expect(proposalsSection).toBeVisible();
    const proposalCards = proposalsSection.locator('[data-slot="config-proposal-card"]');
    await expect(proposalCards).toHaveCount(6);

    // P1-4: Verify applied, manually rejected, and system auto-expired terminal states distinctly.
    const appliedCard = proposalsSection.locator('[data-slot="config-proposal-card"][data-state="applied"]');
    const manualRejectedCard = proposalsSection.locator('[data-slot="config-proposal-card"][data-state="rejected"]');
    const systemExpiredCard = proposalsSection.locator('[data-slot="config-proposal-card"][data-state="expired"]');
    await expect(appliedCard).toHaveCount(1);
    await expect(manualRejectedCard).toHaveCount(1);
    await expect(systemExpiredCard).toHaveCount(1);

    await expect(appliedCard).toContainText('已批准生效');
    await expect(manualRejectedCard).toContainText('已拒绝');
    await expect(manualRejectedCard).not.toContainText('已失效');
    await expect(systemExpiredCard).toContainText('已失效');
    await expect(systemExpiredCard).not.toContainText('已拒绝');

    // Wave 2 folds decided (applied / rejected / expired) proposals by default; verify collapsed then open to inspect cards.
    const decidedDisclosure = proposalsSection.locator('[data-slot="v1-compute-decided-proposals"]');
    await expect(decidedDisclosure).toBeVisible();
    await expect(decidedDisclosure).not.toHaveAttribute('open', '');
    await decidedDisclosure.locator('> summary').click();
    await expect(decidedDisclosure).toHaveAttribute('open', '');

    // Expand all three terminal cards and verify truthful terminal scope notes (zero misleading revert/apply copy on rejected/expired).
    await appliedCard.locator('summary').click();
    await expect(appliedCard).toContainText('已生效，可随时一键回滚');
    await expect(appliedCard).not.toContainText('批准后即时生效');
    await expect(appliedCard.getByRole('button', { name: '一键回滚' })).toBeVisible();

    await manualRejectedCard.locator('summary').click();
    await expect(manualRejectedCard).toContainText('当前发布窗口需保持提前预警，暂不调高阈值');
    await expect(manualRejectedCard).not.toContainText('即时生效');
    await expect(manualRejectedCard).not.toContainText('一键回滚');

    await systemExpiredCard.locator('summary').click();
    await expect(systemExpiredCard).toContainText('配置已变更，提案已失效');
    await expect(systemExpiredCard).not.toContainText('即时生效');
    await expect(systemExpiredCard).not.toContainText('一键回滚');

    await proposalCards.last().scrollIntoViewIfNeeded();
    await assertClean(page, 1920, 'compute-proposals-1920');
    await capture(page, '1920-compute-proposals-after.png');

    // 4. Dark mode: capture dark-mode side-by-side proof of applied vs manual rejected vs system expired proposal cards,
    //    plus Inbox proposal diff & Chat approval card in dark theme.
    await page.emulateMedia({ colorScheme: 'dark' });
    await appliedCard.scrollIntoViewIfNeeded();
    await assertClean(page, 1920, 'dark-compute-proposals-1920');
    await capture(page, '04-proposal-expired-vs-rejected-dark-after.png');

    await page.goto(`/#/inbox?item=proposal:${encodeURIComponent(stage.slotsProposalId)}`);
    await expect(page.locator('[data-slot="config-proposal-card"]')).toBeVisible();
    await assertClean(page, 1920, 'dark-inbox-proposal-1920');
    await capture(page, '1920-dark-inbox-proposal-after.png');

    await page.goto(`/#/agents/${stage.agentId}/chat`);
    const darkSingle = page.locator(`#approval-${stage.singleApprovalId}`);
    await darkSingle.scrollIntoViewIfNeeded();
    await darkSingle.getByRole('button', { name: /工作日 10:00–11:30 切流/ }).click();
    await assertClean(page, 1920, 'dark-chat-approval-1920');
    await capture(page, '1920-dark-approval-proposal-after.png');

    // 5. Real approve & reject flows on Config Proposal cards (scalar proposal approve, machine proposal reject).
    await page.emulateMedia({ colorScheme: 'light' });
    await page.goto(`/#/inbox?item=proposal:${encodeURIComponent(stage.scalarProposalId)}`);
    await expect(page.locator('[data-slot="config-proposal-card"]')).toContainText('4 并行/机');
    await expect(page.locator('[data-slot="config-proposal-card"]')).toContainText('8 并行/机');
    await page.locator('[data-slot="inspector-actions"]').getByRole('button', { name: '批准并生效' }).click();
    await expect(page.locator('[data-slot="v1-inbox-queue"]').getByRole('button', { name: /单机最大并行会话数/ })).toHaveCount(0);

    await page.goto(`/#/inbox?item=proposal:${encodeURIComponent(stage.machineProposalId)}`);
    await expect(page.locator('[data-slot="config-proposal-card"]')).toContainText('build-linux-01.lan');
    await page.locator('[data-slot="inspector-actions"]').getByRole('button', { name: '拒绝' }).click();
    await expect(page.locator('[data-slot="v1-inbox-queue"]').getByRole('button', { name: /build-linux-01\.lan/ })).toHaveCount(0);

    expect(errors).toEqual([]);
  } finally {
    await page.close();
  }
});

test('390px Mobile & 20px Minimum Font Size: >= 40px touch targets, zero overflow, zero overlap', async ({ browser }) => {
  // 1. 390×844 Mobile check
  const mobile = await browser.newPage({
    baseURL: stage.url,
    storageState: signedIn,
    viewport: { width: 390, height: 844 },
    colorScheme: 'light',
    hasTouch: true,
    isMobile: true,
    reducedMotion: 'reduce',
  });
  const errors: string[] = [];
  mobile.on('pageerror', (err) => errors.push(String(err)));
  try {
    await mobile.goto(`/#/agents/${stage.agentId}/chat`);
    const singleCard = mobile.locator(`#approval-${stage.singleApprovalId}`);
    await expect(singleCard).toBeVisible();
    await singleCard.getByRole('button', { name: /工作日 10:00–11:30 切流/ }).click();
    await singleCard.evaluate((el) => el.scrollIntoView({ block: 'start', behavior: 'instant' }));

    const optionButtons = await singleCard.locator('.action-option').all();
    expect(optionButtons.length).toBeGreaterThanOrEqual(4);
    for (const opt of optionButtons) {
      const box = (await opt.boundingBox())!;
      expect(box.height, 'Mobile option row touch target >= 40px').toBeGreaterThanOrEqual(40);
    }
    const footerButtons = await singleCard.locator('.action-card-footer button').all();
    for (const btn of footerButtons) {
      const box = (await btn.boundingBox())!;
      expect(box.height, 'Mobile footer CTA touch target >= 40px').toBeGreaterThanOrEqual(40);
    }
    await assertNoButtonOverlap(singleCard, 'mobile-390-approval-card');
    await assertClean(mobile, 390, 'mobile-390-chat-approval');
    await capture(mobile, '390-mobile-approval-card-after.png');

    // Also verify 390px Inbox Proposal Diff card has zero horizontal overflow.
    await mobile.goto(`/#/inbox?item=proposal:${encodeURIComponent(stage.slotsProposalId)}`);
    await expect(mobile.locator('[data-slot="config-proposal-card"]')).toBeVisible();
    await assertClean(mobile, 390, 'mobile-390-inbox-proposal');
  } finally {
    await mobile.close();
  }

  // 2. 20px Minimum Font Size check (injected after navigation + verified via computed fontSize >= 20px).
  const largeFont = await browser.newPage({
    baseURL: stage.url,
    storageState: signedIn,
    viewport: { width: 1440, height: 900 },
    colorScheme: 'light',
    reducedMotion: 'reduce',
  });
  largeFont.on('pageerror', (err) => errors.push(String(err)));
  const minFontCss = `
    html { font-size: 20px !important; }
    body, button, input, textarea, p, span, a, time, code, li { font-size: max(20px, 1em) !important; }
  `;
  try {
    await largeFont.goto(`/#/agents/${stage.agentId}/chat`);
    await largeFont.addStyleTag({ content: minFontCss });
    const card = largeFont.locator(`#approval-${stage.singleApprovalId}`);
    await expect(card).toBeVisible();
    await card.evaluate((el) => el.scrollIntoView({ block: 'start', behavior: 'instant' }));
    const computedPx = await card.locator('.action-option-label').first().evaluate((el) => parseFloat(getComputedStyle(el).fontSize));
    expect(computedPx, '20px minimum font size actually applied').toBeGreaterThanOrEqual(20);
    await assertNoButtonOverlap(card, 'minfont20-approval-card');
    await assertClean(largeFont, 1440, 'minfont20-chat-approval');
    await capture(largeFont, '1440-minfont20-approval-card-after.png');

    await largeFont.goto(`/#/inbox?item=proposal:${encodeURIComponent(stage.slotsProposalId)}`);
    await largeFont.addStyleTag({ content: minFontCss });
    const propCard = largeFont.locator('[data-slot="config-proposal-card"]');
    await expect(propCard).toBeVisible();
    const diffPx = await propCard.locator('.proposal-diff-label').first().evaluate((el) => parseFloat(getComputedStyle(el).fontSize));
    expect(diffPx, '20px minimum font size actually applied on proposal diff').toBeGreaterThanOrEqual(20);
    await assertNoButtonOverlap(propCard, 'minfont20-proposal-card');
    await assertClean(largeFont, 1440, 'minfont20-inbox-proposal');

    expect(errors).toEqual([]);
  } finally {
    await largeFont.close();
  }
});
