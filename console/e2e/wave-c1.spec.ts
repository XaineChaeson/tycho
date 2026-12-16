// Guards owner-only card submission, rollback, placement and remote observations on the real Console.
import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { expect, test, type BrowserContext, type Page, type Request } from '@playwright/test';
import type { Project } from '../src/lib/types';

let host: ChildProcess;
let stage: {url:string; login:string; agentId:string};
let session: Awaited<ReturnType<BrowserContext['storageState']>>;
const screenshots = process.env.TYCHO_C1_SHOTS;
async function shot(page: Page, name: string) {
  if (screenshots) await page.screenshot({path:join(screenshots, name + '.png'), animations:'disabled'});
}
test.beforeAll(async ({browser}) => {
  host = spawn(process.execPath, ['console/e2e/wave2e-stage.mjs'], {
    cwd:fileURLToPath(new URL('../..',import.meta.url)), stdio:['pipe','pipe','inherit'], env:{...process.env,TYCHO_C1_STAGE:'1'},
  });
  for await (const line of createInterface({input:host.stdout!})) {
    if (line.startsWith('{')) { stage = JSON.parse(line); break; }
  }
  const page = await browser.newPage();
  try {
    await page.goto(stage.url + stage.login);
    await page.getByRole('button',{name:'进入',exact:true}).click();
    await expect(page.locator('[data-slot="v1-main"]')).toBeVisible();
    session = await page.context().storageState();
  } finally { await page.close(); }
});
test.afterAll(async () => {
  if (host && host.exitCode === null) { const closed = once(host,'close'); host.stdin?.end(); await closed; }
});

// A reload can restore the selected machine from session storage even if the PUT failed.
async function savePlacement(page: Page) {
  const projects = stage.url + '/api/projects';
  const writes: Request[] = [];
  const record = (req: Request) => {
    if (req.method() === 'PUT' && req.url() === projects + '/' + stage.agentId) writes.push(req);
  };
  const state = () => page.evaluate(id => {
    const bar = document.querySelector('[data-slot="agent-settings-save-bar"]');
    return {
      draft: sessionStorage.getItem('tycho.agent.settings.' + id) !== null,
      bar: !!bar, alert: !!bar?.querySelector('[role="alert"]'), dialog: !!document.querySelector('dialog[open]'),
    };
  }, stage.agentId);
  const before = await state();
  const bar = page.locator('[data-slot="agent-settings-save-bar"]');
  async function inspect() {
    const req = writes[0];
    const response = req?.existingResponse();
    const body = req?.postDataJSON();
    const receipt = await response?.json().catch(() => null);
    const read = await page.request.get(projects).catch(() => null);
    const saved = (await read?.json().catch(() => null))?.projects?.find((p: Project) => p.id === stage.agentId);
    const matches = (p?: Project) => p?.id === stage.agentId && p.placement_mode === 'machine' && p.local_access === 'controller'
      && p.placement_machines?.length === 1 && p.placement_machines[0] === body?.placement_machines?.[0];
    const result = {
      puts: writes.length, status: response?.status() ?? null, failed: !!req?.failure(),
      error: receipt?.error?.match(/恢复|写入|权限|登录|机器|冲突|项目/)?.[0] ?? (receipt?.error ? 'other' : null),
      accepted: matches(receipt?.project), read: read?.status() ?? null, persisted: matches(saved), before, after: await state(),
    };
    console.log('placement save', JSON.stringify(result));
    return result;
  }
  page.on('request', record);
  try {
    await bar.locator('button').last().click();
    await expect(bar).toHaveCount(0);
  } catch (error) {
    await inspect().catch(() => console.log('placement save inspection unavailable'));
    throw error;
  } finally {
    page.off('request', record);
  }
  expect(await inspect()).toMatchObject({puts:1, status:200, accepted:true, read:200, persisted:true, after:{draft:false}});
}

test('owner handles live actions in chat, changes runtime and reads remote evidence', async ({browser}) => {
  const page = await browser.newPage({storageState:session,viewport:{width:1440,height:900}});
  const observer = await browser.newPage({storageState:session});
  const agent = stage.url + '/#/agents/' + stage.agentId;
  const card = (title: string) => page.locator('[data-slot="secure-action-card"]').filter({hasText:title});
  try {
    await page.goto(agent + '/chat');
    const direct = page.locator('[data-state="direct_applied"]').first();
    await direct.scrollIntoViewIfNeeded();
    await shot(page,'proposal-collapsed');
    await expect.soft(direct.locator('summary')).toContainText('将简报时间移到 09:15 早班交接后。');
    await direct.locator('summary').click();
    await expect(direct).toContainText('L0');
    await expect(page.getByText('L2 · 高风险').first()).toBeVisible();
    await direct.getByRole('button',{name:'一键回滚'}).hover();
    if (screenshots) await direct.screenshot({path:join(screenshots, 'chat-expanded-diff.png'), animations:'disabled'});
    await direct.getByRole('button',{name:'一键回滚'}).click();
    await expect(page.locator('[data-state="reverted"]').first()).toBeVisible();

    const passphrase = card('管理控制台主人口令');
    await passphrase.getByRole('button',{name:'开始办理'}).click();
    await passphrase.getByLabel('新口令').focus();
    await shot(page,'chat-active-focus');
    await passphrase.getByLabel('新口令').fill('temporary-fixture-passphrase');
    await passphrase.getByRole('button',{name:'设置口令'}).click();
    await expect(passphrase).toHaveAttribute('data-state','completed');

    await observer.goto(agent + '/chat');
    const observed = observer.locator('[data-slot="secure-action-card"]').filter({hasText:'修改安全红线配置项'});
    await expect(observed).toHaveAttribute('data-state','open');
    const security = card('修改安全红线配置项');
    await security.getByRole('button',{name:'开始办理'}).click();
    await security.getByLabel('新的值').selectOption('false');
    // These three handlers return receipts only. Add the optional secret to one otherwise real
    // submit response to exercise the envelope used by token-minting adapters.
    const oneTime = 'disposable-test-reveal';
    await page.route('**/api/action-cards/*/submit', async route => {
      const response = await route.fetch();
      expect(response.headers()['cache-control']).toBe('no-store');
      await route.fulfill({response, json:{...await response.json(), one_time_secret:oneTime}});
    }, {times:1});
    await security.getByRole('button',{name:'保存安全设置'}).click();
    await expect(security).toHaveAttribute('data-state','completed');

    await expect(observed).toHaveAttribute('data-state','completed');
    await expect(observer.getByText(oneTime)).toHaveCount(0);
    await expect(security.getByText(oneTime)).toBeVisible();
    expect(await page.evaluate(value => JSON.stringify([localStorage, sessionStorage, location.href]).includes(value) ||
      [...document.querySelectorAll('*')].some(el => [...el.attributes].some(a => a.value.includes(value))), oneTime)).toBe(false);
    await page.reload();
    await expect(security).toHaveAttribute('data-state','completed');
    await expect(security.getByText(oneTime)).toHaveCount(0);

    const account = card('填写 API Key 新建托管账号');
    await account.getByRole('button',{name:'开始办理'}).click();
    await account.getByLabel('账号名称').fill('夜间值班');
    await account.getByLabel('执行器').selectOption('codex');
    await account.getByLabel('API Key').fill('sk-example-test-only-123456789');
    await account.getByRole('button',{name:'创建账号'}).click();
    await expect(account).toHaveAttribute('data-state','completed');

    await page.goto(agent + '/settings?section=runtime');
    const fields = page.locator('[data-slot="placement-fields"]');
    await fields.locator('select').first().selectOption('machine');
    const save = page.locator('[data-slot="agent-settings-save-bar"] button').last();
    await expect(save).toBeDisabled();
    await fields.getByLabel(/build-linux-01/).check();
    await fields.getByLabel('本机操作权').selectOption('controller');
    await expect(fields).toContainText('外部来件一律只读');
    await savePlacement(page);
    await page.reload();
    await expect(fields.getByLabel('本机操作权')).toHaveValue('controller');
    await expect(fields.getByLabel(/build-linux-01/)).toBeChecked();

    await page.goto(agent + '/wiki');
    const previewMachine = page.getByLabel('目标机器', {exact:false});
    const preview = page.waitForResponse(r => r.url().includes('context-preview?role=router&machine_id=build-linux-01.lan') && r.ok());
    await previewMachine.selectOption('build-linux-01.lan');
    await preview;

    await page.goto(agent + '/settings?section=team');
    const editLead = page.getByRole('button',{name:/编辑.*发布总控分管/});
    await editLead.click();
    const editor = page.locator('[data-slot="v1-lead-editor"]');
    await editor.locator('summary').click();
    await editor.getByLabel('本机操作权').selectOption('controller');
    await page.getByRole('button',{name:'保存', exact:true}).click();
    await expect(editor).toHaveCount(0);
    await editLead.click();
    await editor.locator('summary').click();
    await expect(editor.getByLabel('本机操作权')).toHaveValue('controller');
    await page.keyboard.press('Escape');

    await page.goto(stage.url + '/#/compute?tab=pools');
    const pool = page.locator('[data-pool-id="nightly-build"]');
    await expect(pool).toContainText('远端运行中');
    await pool.getByRole('button',{name:'核对远端状态'}).click();
    await expect(pool.getByRole('status').first()).toContainText(/提供|供应|绑定/);
    const check = await pool.getByRole('button',{name:'核对远端状态'}).boundingBox();
    const manage = await pool.getByRole('button',{name:'管理算力池'}).boundingBox();
    expect.soft(Math.abs(check!.y - manage!.y)).toBeLessThan(Math.min(check!.height, manage!.height));
    await pool.locator('summary').filter({hasText:'历史实例'}).click();
    await expect(pool.getByText('远端已销毁').first()).toBeVisible();
    await pool.getByText('远端已销毁').last().scrollIntoViewIfNeeded();
    await shot(page,'pool-expanded-history');
    const observedColumn = (kind: string) => pool.locator('[data-pool-node-history-kind="' + kind + '"] time').first().locator('..').boundingBox();
    expect.soft(Math.abs((await observedColumn('retained'))!.x - (await observedColumn('destroyed'))!.x)).toBeLessThanOrEqual(1);
  } finally { await observer.close(); await page.close(); }
});

for (const theme of ['light','dark'] as const) {
  test('dense cards, runtime and pool in ' + theme, async ({browser}) => {
    const page = await browser.newPage({storageState:session,colorScheme:theme,viewport:{width:theme === 'light' ? 1440 : 1920,height:theme === 'light' ? 900 : 1080}});
    try {
      const agent = stage.url + '/#/agents/' + stage.agentId;
      for (const [name, url, selector] of [
        ['chat', agent + '/chat','[data-slot="secure-action-card"]'],
        ['runtime', agent + '/settings?section=runtime','[data-slot="placement-fields"]'],
        ['pool',stage.url + '/#/compute?tab=pools','[data-pool-id="nightly-build"] button'],
      ] as const) {
        await page.goto(url);
        await page.locator(selector).first().scrollIntoViewIfNeeded();
        await expect(page.locator(selector).first()).toBeVisible();
        expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBeLessThanOrEqual(0);
        await shot(page, name + '-' + theme);
      }
    } finally { await page.close(); }
  });
}

test('mobile runtime fields fit at native minimum font size 20', async ({playwright}) => {
  const browser = await playwright.chromium.launch({ args:['--blink-settings=minimumFontSize=20']});
  try {
    const page = await browser.newPage({storageState:session,viewport:{width:390,height:844},isMobile:true,hasTouch:true});
    await page.goto(stage.url + '/#/agents/' + stage.agentId + '/settings?section=runtime');
    const fields = page.locator('[data-slot="placement-fields"]');
    await fields.locator('select').first().selectOption('machine');
    for (const zone of ['east','west','north']) await fields.getByLabel('continuous-integration-' + zone, {exact:false}).check();
    await page.locator('[data-slot="agent-settings-save-bar"] button').last().click();
    const runtime = page.locator('[data-slot="v1-agent-effective-runtime"]');
    const chips = runtime.locator('h3 + div > span');
    await expect(chips.first()).toContainText('continuous-integration-north');
    await runtime.evaluate(node => node.scrollIntoView({block:'start'}));
    await shot(page,'runtime-mobile-chips');
    const card = (await runtime.boundingBox())!;
    expect(await chips.count()).toBe(2);
    for (const chip of await chips.all()) {
      expect(parseFloat(await chip.evaluate(el => getComputedStyle(el).fontSize))).toBeGreaterThanOrEqual(20);
      const rect = (await chip.boundingBox())!;
      expect.soft(rect.x + rect.width).toBeLessThanOrEqual(Math.min(card.x + card.width, 390));
      expect.soft(await chip.evaluate(el => el.scrollHeight - el.clientHeight)).toBeLessThanOrEqual(1);
    }
    await fields.getByLabel('本机操作权').selectOption('controller');
    const warning = fields.getByRole('status').filter({hasText:'外部来件'});
    await warning.scrollIntoViewIfNeeded();
    await expect(warning).toHaveCSS('line-height', 'normal');
    await expect(fields).toBeVisible();
    for (const field of await fields.locator('select').all()) {
      const box = await field.boundingBox();
      expect(box?.height).toBeGreaterThanOrEqual(40);
    }
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(390);
    await shot(page,'runtime-mobile-390-minfont20');
    await page.goto(stage.url + '/#/compute?tab=pools');
    const hint = page.getByText('尚未配置实例托管，机器可通过加入令牌接入。');
    await hint.scrollIntoViewIfNeeded();
    const lines = await hint.evaluate(node => {
      const range = new Range();
      range.selectNodeContents(node);
      return [...range.getClientRects()].map(rect => ({top:rect.top, bottom:rect.bottom}));
    });
    expect(lines.length).toBeGreaterThan(1);
    for (let i = 1; i < lines.length; i++) expect(lines[i]!.top).toBeGreaterThanOrEqual(lines[i - 1]!.bottom);
    await page.setViewportSize({width:1024,height:768});
    const pool = page.locator('[data-pool-id="nightly-build"]');
    await pool.locator('summary').filter({hasText:'历史实例'}).click();
    const name = pool.locator('[data-pool-node-history-kind="retained"]').getByText('node-nightly-27',{exact:true});
    expect(await name.evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
  } finally { await browser.close(); }
});

test('inbox cancels a fallback action and keeps expired cards read-only in history', async ({browser}) => {
  const page = await browser.newPage({storageState:session, viewport:{width:1440,height:900}});
  try {
    const queue = page.locator('[data-slot="v1-inbox-queue"]');
    const detail = page.locator('[data-slot="v1-inbox-detail"] [data-slot="secure-action-card"]');
    await page.goto(stage.url + '/#/inbox?filter=pending');
    await queue.getByRole('button',{name:/轮换托管账号凭据/}).click();
    await expect(detail).toHaveAttribute('data-state','open');
    await detail.getByRole('button',{name:'取消卡片'}).click();
    await expect(queue.getByRole('button',{name:/轮换托管账号凭据/})).toHaveCount(0);
    await page.goto(stage.url + '/#/inbox?filter=history');
    await queue.getByRole('button',{name:/轮换托管账号凭据/}).click();
    await expect(detail).toHaveAttribute('data-state','cancelled');
    await queue.getByRole('button',{name:/管理控制台已登录会话/}).click();
    await expect(detail).toHaveAttribute('data-state','expired');
    await expect(detail.getByRole('button')).toHaveCount(0);
  } finally { await page.close(); }
});

for (const width of [1440, 390]) {
  test('secure card inspector shows history immediately at ' + width, async ({browser}) => {
    const page = await browser.newPage({storageState:session, viewport:{width,height:width === 390 ? 844 : 900}, hasTouch:width === 390});
    try {
      await page.goto(stage.url + '/#/inbox?filter=history');
      await page.getByRole('button',{name:/管理控制台已登录会话/}).click();
      const card = page.locator('[data-slot="secure-action-card"]:visible');
      await expect(card).toHaveAttribute('data-state','expired');
      await shot(page,'inbox-history-' + width);
      expect.soft(await card.evaluate(el => parseFloat(getComputedStyle(el).paddingInlineStart))).toBeGreaterThan(0);
      expect.soft(await card.evaluate(el => parseFloat(getComputedStyle(el).paddingInlineEnd))).toBeGreaterThan(0);
      await expect(card.getByText('上周申请的会话检查已过期。')).toBeVisible();
    } finally { await page.close(); }
  });
}
