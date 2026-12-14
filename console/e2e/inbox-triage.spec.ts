// Prevents AI and stale decisions inflating the badge, bulk approval of live questions,
// local triage actions losing their undo, keyboard, or mobile behavior, and inbox search
// placeholder contrast falling below WCAG AA in light or dark mode.
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { expect, test, type Browser, type Page } from '@playwright/test';

test.use({ channel: process.platform === 'win32' && !process.env.CI ? 'msedge' : undefined });

interface SearchPlaceholderContrast {
  placeholderRatio: number;
  valueRatio: number;
  valueVsPlaceholderDist: number;
  placeholderColor: string;
  placeholderOpacity: number;
  effectiveBgHex: string;
  effectivePlaceholderHex: string;
  effectiveValueHex: string;
  ariaLabel: string | null;
  placeholder: string | null;
}

async function measureSearchPlaceholderContrast(page: Page): Promise<SearchPlaceholderContrast> {
  return page.evaluate(() => {
    const clamp01 = (v: number) => Math.min(1, Math.max(0, v));
    const parsePct = (tok: string, scale = 1) => {
      const s = tok.trim();
      return s.endsWith('%') ? (parseFloat(s) / 100) * scale : parseFloat(s);
    };
    const parseAngleDeg = (tok: string) => {
      const s = tok.trim().toLowerCase();
      if (s === 'none') return 0;
      if (s.endsWith('deg')) return parseFloat(s);
      if (s.endsWith('rad')) return (parseFloat(s) * 180) / Math.PI;
      if (s.endsWith('grad')) return parseFloat(s) * 0.9;
      if (s.endsWith('turn')) return parseFloat(s) * 360;
      return parseFloat(s);
    };
    const linToSrgb = (c: number) => {
      const v = clamp01(c);
      return v <= 0.0031308 ? 12.92 * v : 1.055 * v ** (1 / 2.4) - 0.055;
    };
    const oklabToSrgb255 = (L: number, a: number, b: number): [number, number, number] => {
      const l_ = L + 0.3963377774 * a + 0.2158037573 * b;
      const m_ = L - 0.1055613458 * a - 0.0638541728 * b;
      const s_ = L - 0.0894841775 * a - 1.2914855480 * b;
      const l = l_ * l_ * l_;
      const m = m_ * m_ * m_;
      const s = s_ * s_ * s_;
      return [
        linToSrgb(+4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s) * 255,
        linToSrgb(-1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s) * 255,
        linToSrgb(-0.0041960863 * l - 0.7034186147 * m + 1.7076147010 * s) * 255,
      ];
    };
    const parseColor = (raw: string): [number, number, number, number] => {
      const s = raw.trim().toLowerCase();
      if (!s || s === 'transparent') return [0, 0, 0, 0];
      let m = /^rgba?\((.+)\)$/.exec(s);
      if (m) {
        const [rgbPart, alphaPart] = m[1]!.split('/');
        const parts = rgbPart!.trim().split(/[\s,]+/).filter(Boolean);
        const a = alphaPart !== undefined ? parsePct(alphaPart) : parts[3] !== undefined ? parsePct(parts[3]!) : 1;
        return [parsePct(parts[0]!, 255), parsePct(parts[1]!, 255), parsePct(parts[2]!, 255), clamp01(a)];
      }
      m = /^color\(srgb\s+(.+)\)$/.exec(s);
      if (m) {
        const [rgbPart, alphaPart] = m[1]!.split('/');
        const parts = rgbPart!.trim().split(/\s+/).filter(Boolean);
        const a = alphaPart !== undefined ? parsePct(alphaPart) : 1;
        return [clamp01(parseFloat(parts[0]!)) * 255, clamp01(parseFloat(parts[1]!)) * 255, clamp01(parseFloat(parts[2]!)) * 255, clamp01(a)];
      }
      m = /^oklab\((.+)\)$/.exec(s);
      if (m) {
        const [labPart, alphaPart] = m[1]!.split('/');
        const parts = labPart!.trim().split(/\s+/).filter(Boolean);
        const L = parsePct(parts[0]!);
        const a = parts[1]!.endsWith('%') ? (parseFloat(parts[1]!) / 100) * 0.4 : parseFloat(parts[1]!);
        const b = parts[2]!.endsWith('%') ? (parseFloat(parts[2]!) / 100) * 0.4 : parseFloat(parts[2]!);
        const alpha = alphaPart !== undefined ? parsePct(alphaPart) : 1;
        return [...oklabToSrgb255(L, a, b), clamp01(alpha)];
      }
      m = /^oklch\((.+)\)$/.exec(s);
      if (m) {
        const [lchPart, alphaPart] = m[1]!.split('/');
        const parts = lchPart!.trim().split(/\s+/).filter(Boolean);
        const L = parsePct(parts[0]!);
        const C = parts[1]!.endsWith('%') ? (parseFloat(parts[1]!) / 100) * 0.4 : parseFloat(parts[1]!);
        const rad = (parseAngleDeg(parts[2]!) * Math.PI) / 180;
        const alpha = alphaPart !== undefined ? parsePct(alphaPart) : 1;
        return [...oklabToSrgb255(L, C * Math.cos(rad), C * Math.sin(rad)), clamp01(alpha)];
      }
      throw new Error(`Unsupported CSS color: ${raw}`);
    };
    const blend = (fg: [number, number, number, number], bg: [number, number, number]): [number, number, number] => [
      fg[0] * fg[3] + bg[0] * (1 - fg[3]),
      fg[1] * fg[3] + bg[1] * (1 - fg[3]),
      fg[2] * fg[3] + bg[2] * (1 - fg[3]),
    ];
    const luminance = ([r, g, b]: [number, number, number]) => {
      const lin = (c: number) => {
        const v = clamp01(c / 255);
        return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
      };
      return 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b);
    };
    const ratio = (a: [number, number, number], b: [number, number, number]) => {
      const l1 = luminance(a);
      const l2 = luminance(b);
      return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
    };
    const toHex = ([r, g, b]: [number, number, number]) =>
      '#' + [r, g, b].map(v => Math.round(clamp01(v / 255) * 255).toString(16).padStart(2, '0')).join('');

    const input = document.querySelector<HTMLInputElement>('.triage-search input');
    if (!input) throw new Error('Missing .triage-search input');
    const chain: Element[] = [];
    for (let cur: Element | null = input; cur; cur = cur.parentElement) chain.unshift(cur);
    const isDark = document.documentElement.dataset.theme === 'dark'
      || (document.documentElement.dataset.theme !== 'light' && window.matchMedia('(prefers-color-scheme: dark)').matches);
    let bg: [number, number, number] = isDark ? [0, 0, 0] : [255, 255, 255];
    let ancestorOpacity = 1;
    for (const node of chain) {
      const cs = getComputedStyle(node);
      const op = parseFloat(cs.opacity);
      ancestorOpacity *= Number.isFinite(op) ? op : 1;
      const c = parseColor(cs.backgroundColor);
      if (c[3] > 0) bg = blend([c[0], c[1], c[2], clamp01(c[3] * ancestorOpacity)], bg);
    }

    const inputStyle = getComputedStyle(input);
    const phStyle = getComputedStyle(input, '::placeholder');
    const phRaw = parseColor(phStyle.color);
    const phOpacity = Number.isFinite(parseFloat(phStyle.opacity)) ? parseFloat(phStyle.opacity) : 1;
    const phEff = blend([phRaw[0], phRaw[1], phRaw[2], clamp01(phRaw[3] * phOpacity * ancestorOpacity)], bg);
    const valRaw = parseColor(inputStyle.color);
    const valEff = blend([valRaw[0], valRaw[1], valRaw[2], clamp01(valRaw[3] * ancestorOpacity)], bg);
    return {
      placeholderRatio: ratio(phEff, bg),
      valueRatio: ratio(valEff, bg),
      valueVsPlaceholderDist: Math.hypot(valEff[0] - phEff[0], valEff[1] - phEff[1], valEff[2] - phEff[2]),
      placeholderColor: phStyle.color,
      placeholderOpacity: phOpacity,
      effectiveBgHex: toHex(bg),
      effectivePlaceholderHex: toHex(phEff),
      effectiveValueHex: toHex(valEff),
      ariaLabel: input.getAttribute('aria-label'),
      placeholder: input.getAttribute('placeholder'),
    };
  });
}

async function assertSearchPlaceholderReadable(page: Page, label: string) {
  const m = await measureSearchPlaceholderContrast(page);
  expect(m.ariaLabel?.trim(), `${label}: search input keeps accessible name`).toBeTruthy();
  expect(m.placeholder?.trim(), `${label}: search input keeps placeholder`).toBeTruthy();
  expect(m.placeholderRatio, `${label}: ::placeholder ${m.effectivePlaceholderHex} on ${m.effectiveBgHex} (${m.placeholderColor}, opacity=${m.placeholderOpacity})`).toBeGreaterThanOrEqual(4.5);
  expect(m.valueRatio, `${label}: typed value ${m.effectiveValueHex} on ${m.effectiveBgHex}`).toBeGreaterThanOrEqual(4.5);
  expect(m.valueVsPlaceholderDist, `${label}: typed value ${m.effectiveValueHex} stays distinguishable from placeholder ${m.effectivePlaceholderHex}`).toBeGreaterThanOrEqual(40);
}

async function capture(page: Page, name: string) {
  await page.evaluate(() => document.fonts.ready);
  await expect(page.locator('body')).not.toContainText(/[0-9A-HJKMNP-TV-Z]{26}/);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(page.viewportSize()!.width);
  if (process.env.TYCHO_INBOX_SHOTS) await page.screenshot({ animations: 'disabled', path: join(process.env.TYCHO_INBOX_SHOTS, name + '.png') });
}

async function withInbox(browser: Browser, run: (page: Page) => Promise<void>, touch = false) {
  const child = spawn(process.execPath, ['console/e2e/inbox-stage.mjs'], {
    cwd: fileURLToPath(new URL('../..', import.meta.url)), stdio: ['pipe', 'pipe', 'inherit'],
  });
  try {
    let stage: { url: string; login: string } | undefined;
    for await (const line of createInterface({ input: child.stdout })) {
      if (line.startsWith('{')) { stage = JSON.parse(line); break; }
    }
    if (!stage) throw new Error('收件箱测试账本未就绪');
    const page = await browser.newPage({ baseURL: stage.url, hasTouch: touch, viewport: touch ? { width: 390, height: 844 } : { width: 1920, height: 1080 }, reducedMotion: 'reduce', colorScheme: 'light' });
    await page.goto(stage.login);
    await page.locator('#enter button').click();
    await page.waitForURL('**/#/dispatch');
    await page.goto('/#/inbox');
    try { await run(page); } finally { await page.close(); }
  } finally {
    if (child.exitCode === null) { const done = once(child, 'exit'); child.stdin.end(); await done; }
  }
}

test('inbox triages real blockers, samples AI decisions and restores batch actions', ({ browser }) =>
  withInbox(browser, async page => {
    const businessWrites: string[] = [];
    page.on('request', request => {
      if (request.method() === 'POST' && /\/api\/(approvals\/[^/]+\/(answer|override)|config-proposals\/[^/]+\/(approve|reject))/.test(request.url())) {
        businessWrites.push(new URL(request.url()).pathname);
      }
    });
    const pending = page.getByRole('tab', { name: /待你处理/ });
    const ai = page.getByRole('tab', { name: /AI 已代办/ });
    const history = page.getByRole('tab', { name: /已处理|历史/ });
    const undo = page.getByRole('button', { name: '撤销', exact: true });
    const box = (title: RegExp) => page.getByRole('checkbox', { name: title });
    const badge = page.locator('a[href="#/inbox"]').filter({ visible: true });
    await expect(pending).toHaveAttribute('aria-selected', 'true');
    await expect(badge).toContainText(/4/);
    await expect(box(/确认发布窗口/)).toBeVisible();
    await expect(box(/已结束的灰度演练|安排回退演练/)).toHaveCount(0);
    const surface = page.locator('[data-slot="v1-inbox-page"]');
    const lightBackground = await surface.evaluate(el => getComputedStyle(el).backgroundColor);
    await assertSearchPlaceholderReadable(page, 'inbox-1920-light');
    await capture(page, '01-grouped-1920-light');
    await page.emulateMedia({ colorScheme: 'dark' });
    await expect(surface).not.toHaveCSS('background-color', lightBackground);
    await assertSearchPlaceholderReadable(page, 'inbox-1920-dark');
    await capture(page, '08-grouped-1920-dark');

    await box(/确认发布窗口/).check();
    await box(/单机最大并行会话数/).check();
    await expect(page.getByText(/逐项|逐条|单独核对/).first()).toBeVisible();
    await expect(page.getByRole('toolbar').getByRole('button', { name: '标为已阅' })).toHaveCount(0);
    await page.keyboard.press('Escape');
    await expect(box(/确认发布窗口/)).not.toBeChecked();
    await ai.click();
    await expect(box(/归档上周值班记录|归档已结案任务/)).toHaveCount(0);
    const aiRows = box(/安排回退演练|补齐交接记录|复查流量采样/);
    await expect(aiRows).toHaveCount(3);
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.emulateMedia({ colorScheme: 'dark' });
    await page.getByRole('button', { name: /安排回退演练/ }).click();
    await expect(page.getByRole('button', { name: /改判|修改结论/ })).toBeVisible();
    await expect(page.getByRole('button', { name: '展开完整结论' })).toHaveAttribute('aria-expanded', 'false');
    await capture(page, '02-ai-1440-dark');

    await aiRows.first().click();
    await aiRows.last().click({ modifiers: ['Shift'] });
    await expect(aiRows.and(page.locator(':checked'))).toHaveCount(3);
    await capture(page, '03-batch-1440-dark');
    await page.getByRole('button', { name: /^标为已阅$|^归档$/ }).first().click();
    await expect(aiRows).toHaveCount(0);
    await expect(undo).toBeVisible();
    await pending.click();
    await box(/确认发布窗口/).check();
    await capture(page, '04-undo-1440-dark');
    await undo.click();
    await ai.click();
    await expect(aiRows).toHaveCount(3);

    await page.keyboard.press('Escape');
    await page.keyboard.press('j');
    await page.keyboard.press('x');
    await expect(aiRows.and(page.locator(':checked'))).toHaveCount(1);
    await page.keyboard.press('Escape');
    await page.keyboard.press('k');
    await page.keyboard.press('Enter');
    await expect(page.getByRole('button', { name: /改判|修改结论/ })).toBeVisible();
    await page.keyboard.press('e');
    await expect(aiRows).toHaveCount(2);
    await undo.click();
    await expect(aiRows).toHaveCount(3);
    await page.getByRole('button', { name: /全部标为已阅/ }).click();
    await expect(aiRows).toHaveCount(0);
    const ledgerReviews = async () => {
      const { approvals } = await (await page.request.get('/api/approvals')).json() as {
        approvals: { task_title: string; reviewed_at: string | null }[];
      };
      return approvals.filter(card => ['复查流量采样', '补齐交接记录', '安排回退演练'].includes(card.task_title) && card.reviewed_at).length;
    };
    expect(await ledgerReviews()).toBe(3);
    await undo.click();
    await expect.poll(ledgerReviews).toBe(0);

    await history.click();
    await expect(history).toHaveAttribute('aria-selected', 'true');
    await expect(page.getByRole('button', { name: /已结束的灰度演练/ })).toBeVisible();
    const search = page.getByRole('searchbox');
    await search.pressSequentially('jkxe');
    await expect(search).toHaveValue('jkxe');
    await search.fill('');
    await expect(page.getByRole('button', { name: /归档上周值班记录/ })).toBeVisible();
    await expect(page.getByRole('button', { name: /已结束的灰度演练/ })).toBeVisible();
    await expect(page.getByRole('button', { name: /归档已结案任务/ }).first()).toBeVisible();
    await page.getByRole('combobox', { name: '按类型筛选' }).selectOption('decision');
    await page.getByRole('combobox', { name: '按智能体筛选收件箱' }).selectOption({ label: '发布值班' });
    await search.fill('灰度演练');
    await expect(page.getByRole('button', { name: /已结束的灰度演练/ })).toBeVisible();
    await expect(page.getByRole('button', { name: /归档上周值班记录/ })).toHaveCount(0);
    await page.getByRole('combobox', { name: '按智能体筛选收件箱' }).selectOption('');
    await pending.click();
    await page.setViewportSize({ width: 390, height: 844 });
    await capture(page, '05-mobile-390-dark');
    await page.emulateMedia({ colorScheme: 'light' });
    await expect(surface).toHaveCSS('background-color', lightBackground);
    await capture(page, '06-mobile-390-light');
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.clock.install();
    await box(/确认发布窗口/).check();
    await page.getByRole('button', { name: '稍后提醒' }).click();
    await page.getByRole('button', { name: '明天 09:00' }).click();
    await expect(box(/确认发布窗口/)).toHaveCount(0);
    await undo.click();
    await expect(box(/确认发布窗口/)).toBeVisible();
    const groups = page.getByRole('checkbox', { name: /全选|选择整组/ });
    for (const group of await groups.all()) await group.check();
    await page.getByRole('button', { name: /稍后提醒/ }).click();
    await page.getByText('1 小时后', { exact: true }).click();
    await expect(box(/确认发布窗口/)).toHaveCount(0);
    await page.clock.fastForward(5100);
    await expect(undo).toHaveCount(0);
    await capture(page, '07-zero-1440-light');
    await page.reload();
    await expect(pending).toBeVisible();
    await expect(box(/确认发布窗口/)).toHaveCount(0);
    await page.clock.fastForward(3_600_000);
    await expect(box(/确认发布窗口/)).toBeVisible();
    await expect(badge).toContainText(/4/);
    expect(businessWrites).toEqual([]);
  }));

test('E reviews exactly the selected restored decision while overview is still pending', ({ browser }) =>
  withInbox(browser, async page => {
    const rows = page.locator('[data-inbox-group="ai"] [data-row-key]');
    const writes: string[][] = [];
    page.on('request', request => {
      if (request.url().endsWith('/api/inbox/review')) writes.push(request.postDataJSON().ids);
    });
    await page.getByRole('tab', { name: /AI 已代办/ }).click();
    await expect(rows).toHaveCount(3);
    await page.getByRole('button', { name: '全部标为已阅' }).click();
    await expect(rows).toHaveCount(0);
    const undo = page.getByRole('button', { name: '撤销' });
    await expect(undo).toBeEnabled();
    let release!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    const requested = page.waitForRequest('**/api/overview');
    await page.route('**/api/overview', async route => {
      await held;
      await route.continue();
    });
    try {
      await undo.click();
      await requested;
      await expect(rows).toHaveCount(3);
      await page.keyboard.press('j');
      const selected = rows.and(page.locator('[aria-pressed=true]'));
      await expect(rows.nth(1)).toHaveAttribute('aria-pressed', 'true');
      const id = (await selected.getAttribute('data-row-key'))!.split(':')[1]!;
      const queueHeight = () => page.locator('.triage-scroll').evaluate(el => el.clientHeight);
      const before = await queueHeight();
      let finish!: () => void;
      const writing = new Promise<void>(resolve => { finish = resolve; });
      await page.route('**/api/inbox/review', async route => { await writing; await route.continue(); });
      try {
        await page.keyboard.press('e');
        await expect(page.getByRole('status').filter({ hasText: '保存中' })).toBeVisible();
        expect(await queueHeight()).toBe(before);
        await page.keyboard.press('e');
      } finally { finish(); }
      await expect(rows).toHaveCount(2);
      expect(writes).toEqual([expect.arrayContaining([id]), [id]]);
      const { approvals } = await (await page.request.get('/api/approvals')).json();
      expect(approvals.filter((c: { reviewed_at: string | null }) => c.reviewed_at)
        .map((c: { id: string }) => c.id)).toEqual([id]);
    } finally { release(); }
  }));

test('touch review and partial undo keep a newer answer and never consume E', ({ browser }) =>
  withInbox(browser, async page => {
    const writes: string[] = [];
    page.on('request', request => {
      if (request.method() === 'POST' && request.url().includes('/api/inbox/')) writes.push(new URL(request.url()).pathname);
    });
    await page.getByRole('tab', { name: /AI 已代办/ }).tap();
    const rows = page.locator('[data-inbox-group="ai"] [data-row-key]');
    await expect(rows).toHaveCount(3);
    const id = (await rows.first().getAttribute('data-row-key'))!.split(':')[1]!;
    await page.keyboard.press('e');
    const markAll = page.getByRole('button', { name: '全部标为已阅' });
    expect(await markAll.evaluate(button => button.clientHeight)).toBeGreaterThanOrEqual(40);
    await markAll.tap();
    await expect(rows).toHaveCount(0);
    const result = await page.request.post('/api/approvals/' + id + '/override', {
      data: { answers: ['今天发布'] }, headers: { Origin: new URL(page.url()).origin },
    });
    expect(result.ok()).toBe(true);
    const undo = page.getByRole('button', { name: '撤销', exact: true });
    expect(await undo.evaluate(button => button.clientHeight)).toBeGreaterThanOrEqual(40);
    await undo.tap();
    await expect(page.getByText(/已撤回 2\/3 项/)).toBeVisible();
    await expect(rows).toHaveCount(2);
    expect(writes).toEqual(['/api/inbox/review', '/api/inbox/undo-review']);
    const { approvals } = await (await page.request.get('/api/approvals')).json();
    expect(approvals.find((c: { id: string }) => c.id === id).answers).toEqual(['今天发布']);
  }, true));

interface FocusGeometry {
  activeLabel: string | null;
  checked: boolean | null;
  focusVisible: boolean;
  boxHeight: number;
  ringHeight: number;
  rowHeight: number;
  boxVisible: number;
  ringVisible: number;
  rowVisible: number;
  hitSelf: boolean;
  scrollTop: number;
  outerScrollY: number;
  docScrollTop: number;
  scrollWidth: number;
  viewportWidth: number;
  actionsHeight: number;
  minActionTarget: number;
}

async function measureActiveInQueue(page: Page): Promise<FocusGeometry> {
  return page.evaluate(() => {
    const scroller = document.querySelector<HTMLElement>('.triage-scroll')!;
    const active = document.activeElement as HTMLElement;
    const scrollerRect = scroller.getBoundingClientRect();
    const rect = active.getBoundingClientRect();
    const row = active.closest<HTMLElement>('.triage-row, .triage-group') ?? active;
    const rowRect = row.getBoundingClientRect();
    const cs = getComputedStyle(active);
    const outlineWidth = cs.outlineStyle === 'none' ? 0 : (parseFloat(cs.outlineWidth) || 0);
    const outlineOffset = cs.outlineStyle === 'none' ? 0 : (parseFloat(cs.outlineOffset) || 0);
    const outset = Math.max(0, outlineWidth + outlineOffset);
    const ring = { top: rect.top - outset, bottom: rect.bottom + outset };
    let visTop = 0;
    let visBottom = window.innerHeight;
    for (let anc = active.parentElement; anc; anc = anc.parentElement) {
      const acs = getComputedStyle(anc);
      if (/(auto|scroll|hidden|clip)/.test(acs.overflowY)) {
        const ar = anc.getBoundingClientRect();
        visTop = Math.max(visTop, ar.top);
        visBottom = Math.min(visBottom, ar.top + anc.clientHeight);
      }
    }
    const ownGroup = active.closest('.triage-group');
    for (const header of scroller.querySelectorAll<HTMLElement>('.triage-group')) {
      if (header === ownGroup) continue;
      const hr = header.getBoundingClientRect();
      if (hr.top <= scrollerRect.top + 1 && hr.bottom > visTop && hr.bottom <= rowRect.bottom) {
        if (header.closest('[data-inbox-group]') === active.closest('[data-inbox-group]')) {
          visTop = Math.max(visTop, hr.bottom);
        }
      }
    }
    const visible = (top: number, bottom: number) => Math.max(0, Math.min(bottom, visBottom) - Math.max(top, visTop));
    const cx = (rect.left + rect.right) / 2;
    const cy = (rect.top + rect.bottom) / 2;
    const hit = document.elementFromPoint(cx, cy);
    const actions = document.querySelector<HTMLElement>('.triage-actions');
    const actionButtons = actions ? [...actions.querySelectorAll<HTMLElement>('button')] : [];
    const minActionTarget = actionButtons.length
      ? Math.min(...actionButtons.map(b => Math.min(b.getBoundingClientRect().width, b.getBoundingClientRect().height)))
      : 0;
    return {
      activeLabel: active.getAttribute('aria-label'),
      checked: active instanceof HTMLInputElement ? active.checked : null,
      focusVisible: active.matches(':focus-visible'),
      boxHeight: rect.height,
      ringHeight: ring.bottom - ring.top,
      rowHeight: rowRect.height,
      boxVisible: visible(rect.top, rect.bottom),
      ringVisible: visible(ring.top, ring.bottom),
      rowVisible: visible(rowRect.top, rowRect.bottom),
      hitSelf: hit === active || Boolean(hit && (active.contains(hit) || hit.contains(active))),
      scrollTop: scroller.scrollTop,
      outerScrollY: window.scrollY,
      docScrollTop: document.documentElement.scrollTop,
      scrollWidth: document.documentElement.scrollWidth,
      viewportWidth: window.innerWidth,
      actionsHeight: actions ? actions.getBoundingClientRect().height : 0,
      minActionTarget,
    };
  });
}

test('keyboard bulk selection keeps checkbox, focus ring and row visible without jumping visible items or pointer taps', async ({ playwright }) => {
  const child = spawn(process.execPath, ['console/e2e/inbox-stage.mjs', '--dense'], {
    cwd: fileURLToPath(new URL('../..', import.meta.url)), stdio: ['pipe', 'pipe', 'inherit'],
  });
  const browser = await playwright.chromium.launch({
    channel: !process.env.CI && (process.platform === 'darwin' || process.platform === 'win32') ? 'msedge' : undefined,
    args: ['--blink-settings=minimumFontSize=20'],
  });
  try {
    let stage: { url: string; login: string } | undefined;
    for await (const line of createInterface({ input: child.stdout })) {
      if (line.startsWith('{')) { stage = JSON.parse(line); break; }
    }
    if (!stage) throw new Error('收件箱测试账本未就绪');
    const ctx = await browser.newContext({
      baseURL: stage.url, viewport: { width: 390, height: 844 }, reducedMotion: 'reduce', colorScheme: 'light',
    });
    const page = await ctx.newPage();
    await page.goto(stage.login);
    await page.locator('#enter button').click();
    await page.waitForURL('**/#/dispatch');
    await page.goto('/#/inbox');
    await expect(page.locator('.triage-row')).toHaveCount(39);
    await page.evaluate(() => document.fonts.ready);

    // 1. Exact 216-recheck scenario across 3 narrow viewports × 2 themes (6 groups)
    for (const vp of [{ width: 360, height: 800 }, { width: 390, height: 844 }, { width: 412, height: 915 }]) {
      for (const theme of ['light', 'dark'] as const) {
        await page.setViewportSize(vp);
        await page.emulateMedia({ colorScheme: theme });
        if (vp.width === 390) await assertSearchPlaceholderReadable(page, `inbox-dense-390-20px-${theme}`);
        await page.evaluate(() => {
          const scroller = document.querySelector<HTMLElement>('.triage-scroll')!;
          scroller.scrollTop = scroller.scrollHeight - scroller.clientHeight - 36;
        });
        await page.locator('.triage-row').nth(36).locator('button.triage-open').evaluate(el => (el as HTMLElement).focus({ preventScroll: true }));
        await page.keyboard.press('Shift+Tab');
        const before = await measureActiveInQueue(page);
        expect(before.focusVisible).toBe(true);
        expect(before.checked).toBe(false);

        await page.keyboard.press('Space');
        await expect(page.locator('.triage-actions')).toBeVisible();
        const after = await measureActiveInQueue(page);
        expect(after.activeLabel).toBe(before.activeLabel);
        expect(after.checked).toBe(true);
        expect(after.focusVisible).toBe(true);
        expect(after.boxVisible).toBeGreaterThanOrEqual(after.boxHeight - 0.5);
        expect(after.ringVisible).toBeGreaterThanOrEqual(after.ringHeight - 0.5);
        expect(after.rowVisible).toBeGreaterThanOrEqual(after.rowHeight - 0.5);
        expect(after.hitSelf).toBe(true);
        expect(after.outerScrollY).toBe(0);
        expect(after.docScrollTop).toBe(0);
        expect(after.scrollWidth).toBeLessThanOrEqual(vp.width);
        expect(after.minActionTarget).toBeGreaterThanOrEqual(44);

        // Space again unchecks cleanly and stays visible
        await page.keyboard.press('Space');
        await expect(page.locator('.triage-actions')).toHaveCount(0);
        const unchecked = await measureActiveInQueue(page);
        expect(unchecked.checked).toBe(false);
        expect(unchecked.boxVisible).toBeGreaterThanOrEqual(unchecked.boxHeight - 0.5);
        expect(unchecked.hitSelf).toBe(true);
      }
    }

    // 2. Last row (0px from bottom) & 2nd-from-last row (25px from bottom)
    await page.setViewportSize({ width: 390, height: 844 });
    await page.emulateMedia({ colorScheme: 'light' });
    for (const [rowIndex, distFromBottom] of [[38, 0], [37, 25]] as const) {
      await page.evaluate(dist => {
        const scroller = document.querySelector<HTMLElement>('.triage-scroll')!;
        scroller.scrollTop = scroller.scrollHeight - scroller.clientHeight - dist;
      }, distFromBottom);
      await page.locator('.triage-row').nth(rowIndex).locator('button.triage-open').evaluate(el => (el as HTMLElement).focus({ preventScroll: true }));
      await page.keyboard.press('Shift+Tab');
      await page.keyboard.press('Space');
      await expect(page.locator('.triage-actions')).toBeVisible();
      const after = await measureActiveInQueue(page);
      expect(after.checked).toBe(true);
      expect(after.boxVisible).toBeGreaterThanOrEqual(after.boxHeight - 0.5);
      expect(after.ringVisible).toBeGreaterThanOrEqual(after.ringHeight - 0.5);
      expect(after.rowVisible).toBeGreaterThanOrEqual(after.rowHeight - 0.5);
      expect(after.hitSelf).toBe(true);
      await page.keyboard.press('Space');
      await expect(page.locator('.triage-actions')).toHaveCount(0);
    }

    // 3. Visible item near middle/top must NOT jump when checked via Space
    await page.evaluate(() => { document.querySelector<HTMLElement>('.triage-scroll')!.scrollTop = 0; });
    await page.locator('.triage-row').nth(1).locator('button.triage-open').evaluate(el => (el as HTMLElement).focus({ preventScroll: true }));
    await page.keyboard.press('Shift+Tab');
    const visibleBefore = await measureActiveInQueue(page);
    await page.keyboard.press('Space');
    await expect(page.locator('.triage-actions')).toBeVisible();
    const visibleAfter = await measureActiveInQueue(page);
    expect(visibleAfter.scrollTop).toBe(visibleBefore.scrollTop);
    expect(visibleAfter.checked).toBe(true);
    await page.keyboard.press('Space');
    await expect(page.locator('.triage-actions')).toHaveCount(0);

    // 4. Group header checkbox positioned near bottom stays visible after Space
    await page.evaluate(() => {
      const scroller = document.querySelector<HTMLElement>('.triage-scroll')!;
      const header = scroller.querySelector<HTMLElement>('[data-inbox-group="outbox"] .triage-group')!;
      scroller.scrollTop += header.getBoundingClientRect().bottom - scroller.getBoundingClientRect().bottom + 20;
    });
    const outboxGroupBox = page.locator('[data-inbox-group="outbox"] .triage-group input[type="checkbox"]');
    await outboxGroupBox.evaluate(el => (el as HTMLElement).focus({ preventScroll: true }));
    await page.keyboard.press('Space');
    await expect(page.locator('.triage-actions')).toBeVisible();
    const groupAfter = await measureActiveInQueue(page);
    expect(groupAfter.checked).toBe(true);
    expect(groupAfter.boxVisible).toBeGreaterThanOrEqual(groupAfter.boxHeight - 0.5);
    expect(groupAfter.rowVisible).toBeGreaterThanOrEqual(groupAfter.rowHeight - 0.5);
    expect(groupAfter.hitSelf).toBe(true);
    await page.keyboard.press('Space');
    await expect(page.locator('.triage-actions')).toHaveCount(0);

    // 4b. Sticky header edge + Tab/Shift+Tab round-trip & partial row under sticky header + Space
    await page.evaluate(() => {
      const scroller = document.querySelector<HTMLElement>('.triage-scroll')!;
      const row = scroller.querySelectorAll<HTMLElement>('[data-inbox-group="decisions"] .triage-row')[10]!;
      const headerH = scroller.querySelector<HTMLElement>('[data-inbox-group="decisions"] .triage-group')!.getBoundingClientRect().height;
      scroller.scrollTop += row.getBoundingClientRect().top - (scroller.getBoundingClientRect().top + headerH - 22);
    });
    await page.locator('[data-inbox-group="decisions"] .triage-row').nth(11).locator('input[type="checkbox"]').evaluate(el => (el as HTMLElement).focus({ preventScroll: true }));
    await page.keyboard.press('Shift+Tab');
    await page.keyboard.press('Shift+Tab');
    const stickyAfterShiftTab = await measureActiveInQueue(page);
    expect(stickyAfterShiftTab.boxVisible).toBeGreaterThanOrEqual(stickyAfterShiftTab.boxHeight - 0.5);
    expect(stickyAfterShiftTab.ringVisible).toBeGreaterThanOrEqual(stickyAfterShiftTab.ringHeight - 0.5);
    expect(stickyAfterShiftTab.rowVisible).toBeGreaterThanOrEqual(stickyAfterShiftTab.rowHeight - 0.5);
    expect(stickyAfterShiftTab.hitSelf).toBe(true);
    // Deliberately clip top of row 10 under sticky header, then Space (0 -> 1) clears sticky header too
    await page.evaluate(() => {
      const scroller = document.querySelector<HTMLElement>('.triage-scroll')!;
      const row = scroller.querySelectorAll<HTMLElement>('[data-inbox-group="decisions"] .triage-row')[10]!;
      const headerH = scroller.querySelector<HTMLElement>('[data-inbox-group="decisions"] .triage-group')!.getBoundingClientRect().height;
      scroller.scrollTop += row.getBoundingClientRect().top - (scroller.getBoundingClientRect().top + headerH - 18);
    });
    await page.keyboard.press('Space');
    await expect(page.locator('.triage-actions')).toBeVisible();
    const stickyAfterSpace = await measureActiveInQueue(page);
    expect(stickyAfterSpace.checked).toBe(true);
    expect(stickyAfterSpace.rowVisible).toBeGreaterThanOrEqual(stickyAfterSpace.rowHeight - 0.5);
    expect(stickyAfterSpace.hitSelf).toBe(true);
    await page.keyboard.press('Space');
    await expect(page.locator('.triage-actions')).toHaveCount(0);

    // 4c. Bulk toolbar growth on 2nd Space (outbox -> outbox + delivery adds guard copy) & Tab into toolbar + Shift+Tab back
    await page.evaluate(() => {
      const scroller = document.querySelector<HTMLElement>('.triage-scroll')!;
      scroller.scrollTop = scroller.scrollHeight - scroller.clientHeight - 36;
    });
    await page.locator('.triage-row').nth(36).locator('button.triage-open').evaluate(el => (el as HTMLElement).focus({ preventScroll: true }));
    await page.keyboard.press('Shift+Tab');
    await page.keyboard.press('Space');
    await expect(page.locator('.triage-actions')).toBeVisible();
    const outboxOnlyHeight = (await measureActiveInQueue(page)).actionsHeight;
    await page.locator('.triage-row').nth(35).locator('input[type="checkbox"]').evaluate(el => (el as HTMLElement).focus({ preventScroll: true }));
    // Put row 35 right near the bottom of .triage-scroll so toolbar growth clips it unless revealed
    await page.evaluate(() => {
      const scroller = document.querySelector<HTMLElement>('.triage-scroll')!;
      const row = scroller.querySelectorAll<HTMLElement>('.triage-row')[35]!;
      scroller.scrollTop += row.getBoundingClientRect().bottom - (scroller.getBoundingClientRect().top + scroller.clientHeight);
    });
    await page.keyboard.press('Space');
    await expect(page.getByText(/逐项核对/)).toBeVisible();
    const grownAfter = await measureActiveInQueue(page);
    expect(grownAfter.actionsHeight).toBeGreaterThan(outboxOnlyHeight);
    expect(grownAfter.rowVisible).toBeGreaterThanOrEqual(grownAfter.rowHeight - 0.5);
    expect(grownAfter.hitSelf).toBe(true);
    // Tab from last row into toolbar and Shift+Tab back
    await page.locator('.triage-row').nth(38).locator('button.triage-open').focus();
    await page.keyboard.press('Tab');
    expect(await page.evaluate(() => Boolean(document.activeElement?.closest('.triage-actions')))).toBe(true);
    await page.keyboard.press('Shift+Tab');
    expect(await page.evaluate(() => Boolean(document.activeElement?.closest('.triage-scroll')))).toBe(true);
    await page.getByRole('button', { name: '清空选择' }).click();
    await expect(page.locator('.triage-actions')).toHaveCount(0);

    // 5. Mouse click (including label padding) must NOT force-scroll
    await page.evaluate(() => {
      const scroller = document.querySelector<HTMLElement>('.triage-scroll')!;
      scroller.scrollTop = scroller.scrollHeight - scroller.clientHeight - 36;
    });
    const beforeMouseScroll = await page.locator('.triage-scroll').evaluate(el => el.scrollTop);
    await page.locator('.triage-row').nth(36).locator('label.triage-check').click({ position: { x: 4, y: 4 } });
    await expect(page.locator('.triage-actions')).toBeVisible();
    expect(await page.locator('.triage-scroll').evaluate(el => el.scrollTop)).toBe(beforeMouseScroll);
    await page.getByRole('button', { name: '清空选择' }).click();
    await expect(page.locator('.triage-actions')).toHaveCount(0);

    // 6. Touch tap must NOT force-scroll and preserves 44px controls
    const storageState = await ctx.storageState();
    const touchCtx = await browser.newContext({
      baseURL: stage.url, viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true, reducedMotion: 'reduce', storageState,
    });
    try {
      const touchPage = await touchCtx.newPage();
      await touchPage.goto('/#/inbox');
      await expect(touchPage.locator('.triage-row')).toHaveCount(39);
      await touchPage.evaluate(() => {
        const scroller = document.querySelector<HTMLElement>('.triage-scroll')!;
        scroller.scrollTop = scroller.scrollHeight - scroller.clientHeight - 36;
      });
      const beforeTouchScroll = await touchPage.locator('.triage-scroll').evaluate(el => el.scrollTop);
      await touchPage.locator('.triage-row').nth(36).locator('label.triage-check').tap();
      await expect(touchPage.locator('.triage-actions')).toBeVisible();
      expect(await touchPage.locator('.triage-scroll').evaluate(el => el.scrollTop)).toBe(beforeTouchScroll);
    } finally {
      await touchCtx.close();
    }

    // 7. Desktop 1024 / 1440: Space on bottom checkbox and X shortcut on focused row keep focus visible
    for (const [vp, scheme] of [[{ width: 1024, height: 768 }, 'light'], [{ width: 1440, height: 900 }, 'dark']] as const) {
      await page.setViewportSize(vp);
      await page.emulateMedia({ colorScheme: scheme });
      await page.evaluate(() => {
        const scroller = document.querySelector<HTMLElement>('.triage-scroll')!;
        scroller.scrollTop = scroller.scrollHeight - scroller.clientHeight;
      });
      await page.locator('.triage-row').last().locator('button.triage-open').click();
      await page.keyboard.press('x');
      await expect(page.locator('.triage-actions')).toBeVisible();
      const desktopX = await measureActiveInQueue(page);
      expect(desktopX.rowVisible).toBeGreaterThanOrEqual(desktopX.rowHeight - 0.5);
      expect(desktopX.hitSelf).toBe(true);
      await page.keyboard.press('Escape');
      await expect(page.locator('.triage-actions')).toHaveCount(0);
    }

    // 8. Batch toast appear + manual scroll + toast disappear must never yank scroll position
    await page.setViewportSize({ width: 390, height: 844 });
    await page.emulateMedia({ colorScheme: 'light' });
    await page.goto('/#/inbox');
    await expect(page.locator('.triage-row')).toHaveCount(39);
    await page.clock.install();
    await page.evaluate(() => {
      const scroller = document.querySelector<HTMLElement>('.triage-scroll')!;
      scroller.scrollTop = scroller.scrollHeight - scroller.clientHeight - 36;
    });
    await page.locator('.triage-row').nth(36).locator('button.triage-open').evaluate(el => (el as HTMLElement).focus({ preventScroll: true }));
    await page.keyboard.press('Shift+Tab');
    await page.keyboard.press('Space');
    await page.getByRole('button', { name: '稍后提醒' }).click();
    await page.getByRole('button', { name: '1 小时后' }).click();
    await expect(page.getByRole('button', { name: '撤销', exact: true })).toBeVisible();
    await page.evaluate(() => {
      const scroller = document.querySelector<HTMLElement>('.triage-scroll')!;
      scroller.scrollTop = 120;
    });
    await page.clock.fastForward(5100);
    await expect(page.getByRole('button', { name: '撤销', exact: true })).toHaveCount(0);
    expect(await page.locator('.triage-scroll').evaluate(el => el.scrollTop)).toBe(120);
    await ctx.close();
  } finally {
    await browser.close();
    if (child.exitCode === null) { const done = once(child, 'exit'); child.stdin.end(); await done; }
  }
});
