// Catches hidden executor tags, clipped account rows, inaccessible text and stale deep links.
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { expect, test } from '@playwright/test';

const require = createRequire(import.meta.url);
const providers = ['Codex', 'DSH', 'Gemini', 'Claude', 'DSH'];
const names = ['codex 账号', '研发工作站', 'research.team@example.com', '团队订阅', '构建节点'];
function fixture() {
  const now = Date.now();
  const window = (label: string, used: number, hours: number) => ({
    window: label, used, at: new Date(now).toISOString(), resets_at: new Date(now + hours * 3600_000).toISOString(),
  });
  const readings = [
    [window('seven_day', .94, 101)],
    [window('gateway_unlimited:tylocal:$526.38', 0, 0)],
    [window('five_hour', .04, 2.25), window('seven_day', .97, 54)],
    [window('five_hour', .62, 1.5)],
    [window('gateway_unlimited:tylocal:$90.52', 0, 0)],
  ];
  const summaries = names.map((name, i) => {
    const machine = ['','DP-DM-XUEWZ','','','build-linux'][i];
    const executor = providers[i].toLowerCase(), key = 'login-' + i;
    const telemetry = { day_tokens: [244_550_000, 1239_500_000, 547_800_000, 8_320_000, 445_000][i],
      day_runs: [27, 69, 346, 6, 12][i], five_hour_tokens: 0, five_hour_runs: 0 };
    return { key, name, executor, slot_key: key, fallback_slot_keys: [], member_login_ids: [key],
      has_central_account: !machine && i !== 2, covered_machines: machine ? [machine] : i === 2 ? ['a','b','c','d','e'] : [],
      covered_pools: i === 2 ? ['gpu','research'] : i === 0 ? ['gpu'] : [], standing: 'usable', route: machine ? 'tylocal' : null,
      needs_relogin: false, resting: false, rest_until: null, refresh_login_id: key, usage: readings[i], telemetry, can_route: true };
  });
  const accounts = summaries.filter(s => s.has_central_account).map(s => ({ id: s.key, name: s.name, executor: s.executor,
    status: { active_runs: s.key === 'login-0' ? 2 : 0, usage: s.usage, rest: null }, tiers: {}, credential: 'set' }));
  const slots = { p1: ['login-0','login-2'], p2: ['login-1','login-3','login-4'], off: [] };
  return { accounts, logical_accounts: summaries, dispatch_slots: { standard: slots, light: slots } };
}

for (const [width, height, theme, filename] of [
  [1440, 900, 'light', 'quota-popover-light-1440.png'],
  [1920, 1080, 'dark', 'quota-popover-dark-1920.png'],
  [390, 844, 'light', 'quota-popover-mobile-390-minfont20.png'],
] as const) {
  test('quota popover ' + width + 'px ' + theme, async ({ playwright, channel }) => {
    const mobile = width === 390;
    const browser = await playwright.chromium.launch({ channel, args: mobile ? ['--blink-settings=minimumFontSize=20'] : [] });
    const child = spawn(process.execPath, ['tests/console-stage.ts'], {
      cwd: fileURLToPath(new URL('../..', import.meta.url)), stdio: ['pipe','pipe','inherit'],
    });
    try {
      const [line] = await once(createInterface({ input: child.stdout }), 'line');
      const stage = JSON.parse(line);
      const page = await browser.newPage({ baseURL: stage.url, viewport: { width, height }, colorScheme: theme,
        hasTouch: mobile, reducedMotion: 'reduce' });
      const data = fixture();
      await page.route('**/api/accounts', async route => {
        const base = await (await route.fetch()).json();
        await route.fulfill({ json: { ...base, ...data, pool_logins: [], login_groups: [] } });
      });
      await page.route('**/api/quota', route => route.fulfill({ json: { logins: data.logical_accounts.map(a => ({
        login_id: a.key, status: { active_runs: a.key === 'login-0' ? 2 : 0, usage: a.usage }, read: { reading: false },
      })) } }));
      await page.addInitScript({ path: require.resolve('axe-core/axe.min.js') });
      await page.goto(stage.login);
      await page.locator('#enter button').click();
      await page.waitForURL('**/#/dispatch');
      await page.goto('/#/inbox');
      await page.reload();
      await expect(page.locator('[data-slot="v1-inbox-queue"]')).toContainText('写冒烟测试');
      const trigger = page.locator('[data-slot="account-quota-trigger"]:visible');
      await trigger.click();
      const dialog = page.getByRole('dialog', { name: '账号与额度' });
      await expect(dialog.locator('[data-slot="quota-provider"]')).toHaveText(providers);
      await expect(dialog.getByText('在跑 2 轮')).toBeVisible();
      await expect(dialog.getByText('网关 tylocal · DP-DM-XUEWZ')).toBeVisible();
      await expect(dialog.getByText('30天 $526.38 · 不限额')).toBeVisible();
      await expect(dialog.getByText('P1', { exact: true })).toHaveCount(2);
      await expect(dialog.getByText('P2', { exact: true })).toHaveCount(3);
      const first = dialog.getByRole('link', { name: names[0] });
      await first.hover();
      await expect(first).toHaveCSS('text-decoration-line', 'none');
      await first.focus();
      await expect(first).toBeFocused();
      await expect(dialog.locator('[title]')).toHaveCount(0);
      await page.mouse.move(width - 1, height - 1);
      await page.evaluate(() => document.fonts.ready);
      const issues = await dialog.evaluate(async el => {
        const axe = (window as unknown as { axe: typeof import("axe-core") }).axe;
        return (await axe.run(el, { runOnly: ['color-contrast'] })).violations.map(v => v.nodes.map(n => n.failureSummary));
      });
      expect(issues).toEqual([]);
      const rows = dialog.locator('.quota-account');
      const list = dialog.locator('[data-slot="quota-list"]');
      if (!mobile) {
        const panel = await dialog.boundingBox();
        expect(panel!.width).toBe(400);
        expect(panel!.height).toBeLessThanOrEqual(580);
        expect(await list.evaluate(el => el.scrollHeight - el.clientHeight)).toBeLessThanOrEqual(1);
      } else {
        expect(await first.evaluate(el => parseFloat(getComputedStyle(el).fontSize))).toBeGreaterThanOrEqual(20);
        expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
        for (const control of await dialog.locator('button, a').all()) {
          const rect = await control.boundingBox();
          expect(Math.min(rect!.width, rect!.height)).toBeGreaterThanOrEqual(40);
        }
      }
      const overlaps = await rows.evaluateAll(els => els.flatMap(row => {
        const children = Array.from(row.firstElementChild!.children, el => el.getBoundingClientRect());
        return children.some((r, i) => i > 0 && children[i-1].right > r.left + 1)
          || row.scrollWidth > row.clientWidth + 1 ? [row.textContent] : [];
      }));
      expect(overlaps).toEqual([]);
      await expect(dialog.locator('[data-slot="quota-provider"]')).toHaveText(providers);
      if (process.env.TYCHO_QUOTA_SHOTS) await page.screenshot({ path: join(process.env.TYCHO_QUOTA_SHOTS, filename) });
      await rows.last().scrollIntoViewIfNeeded();
      await expect(rows.last().getByRole('button')).toBeInViewport({ratio:1});
      await dialog.getByRole('link', { name: '调槽位' }).click();
      await expect(page).toHaveURL(/#\/compute\?tab=slots$/);
      await expect(dialog).toHaveCount(0);
      await trigger.click();
      await page.getByRole('link', { name: names[0], exact: true }).click();
      await expect(page.getByRole('dialog', { name: names[0] })).toBeVisible();
    } finally {
      await browser.close();
      if (child.exitCode === null && !child.signalCode) { const exit = once(child, 'close'); child.stdin.end(); await exit; }
    }
  });
}
