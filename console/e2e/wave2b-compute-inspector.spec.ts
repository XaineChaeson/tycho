// Guards dense account rows, optimistic rollback, navigation with a draft, readable machine names and daily bar geometry.
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { expect, test, type Page } from '@playwright/test';

const widths = [[2560, 1440], [1920, 1080], [1440, 900], [390, 844]] as const;
const uid = (n: number) => '01M9DGGHPYEVSH4XMGZE' + String(n).padStart(6, '0');
const bareId = /\b[0-9A-HJKMNP-TV-Z]{26}\b/;
const preferEdge = !process.env.CI && (process.platform === 'darwin' || process.platform === 'win32');
test.use({ channel: preferEdge ? 'msedge' : undefined });

async function denseData(page: Page) {
  const names = ['平台工程', '移动端构建', '数据分析', '夜间验收', '文档维护', '客户端复核', '集成测试', '日常开发', '发布检查', '研究组', '值班账号'];
  const accounts = names.map((name, i) => ({
    name, id: uid(i), executor: ['claude','codex','gemini'][i % 3], credential: i === 10 ? 'rejected' : 'set',
    signed_in: true, max_runs: 2 + i % 4, can_route: true, tiers: {}, queued_tasks: 0,
    status: { active_runs: 0, rest: null, usage: [
      { window: '5h', used: .06 + i * .063, at: new Date().toISOString() },
      { window: '7d', used: .22 + i * .047, at: new Date().toISOString() },
    ] },
  }));
  const ids = accounts.map(a => a.id);
  await page.route('**/api/accounts', route => route.fulfill({json: {
    accounts, dispatch_config_version: 'v1', executors: ['claude','codex','gemini'], permission_modes: {}, tier_forms: {}, credential_executors: [],
    account_logins: { claude: [{way:'page',available:true}], codex:[{way:'device',available:true}] },
    dispatch_slots: { standard: {p1:ids.slice(0,5),p2:ids.slice(5,10),off:ids.slice(10)}, light:{p1:ids.slice(4,10),p2:ids.slice(0,4),off:ids.slice(10)} },
  }}));
  await page.route('**/api/quota', route => route.fulfill({json:{logins:[], stale_ms:60_000}}));
  await page.route('**/api/machines', async route => {
    const original = await (await route.fetch()).json();
    const machines = Array.from({length:8}, (_,i) => ({
      ...original.machines[0], id:uid(100+i), uid:uid(100+i), host:'studio-'+String(i+1).padStart(2,'0'), note:null, logins:[],
      pool_id:i<5 ? null : 'pool-'+i, active_runs:0, unfinished_tasks:[],
      node:{...original.machines[0].node, connected:true, reported_runs:0, reported_unknown:0, bounded_output:1,
        output:{unknown_sources:0,capacity:{available_runs:8, reserved_bytes:0}}, ends:null},
    }));
    const pools = ['持续集成', '模型评测', '按需构建'].map((name,i) => ({
      ...original.pools[0], name, id:'pool-'+(5+i), total_nodes:1, online_nodes:1, compute:null, provider:null, description:null,
    }));
    await route.fulfill({json:{machines,pools,invites:[]}});
  });
  await page.route('**/api/usage?**', async route => {
    const url = new URL(route.request().url());
    const from = url.searchParams.get('from')!;
    const offset = Number(url.searchParams.get('tz')) * 60_000;
    const usage = [3,5,4,8,6,9,5].flatMap((n,i) => ['platform','client'].map((project_id,j) => ({
      day:new Date(Date.parse(from)+offset+i*86_400_000).toISOString().slice(0,10),
      source:'run', project_id, executor:'codex', tier:'standard', login_id:ids[j], units:n,
      input:n*(j+1)*41000, output:n*3900, cache_read:n*1000, cache_write:0, unpriced:0, list_cost_usd:n*.6,
      without_usage:0,duration_ms:n*60000,
    })));
    await route.fulfill({json:{from,to:url.searchParams.get('to'),usage,units:usage,top_tasks:[],names:{projects:{platform:'平台工程',client:'客户端'},roles:{},logins:{}}}});
  });
}

for (const [width,height] of widths) for (const theme of ['light','dark'] as const) {
  test(`G13–G19 compute at ${width} × ${height} in ${theme}`, async ({ page }) => {
    const service = spawn(process.execPath,['tests/console-stage.ts'],{
      cwd:fileURLToPath(new URL('../..',import.meta.url)),stdio:['pipe','pipe','inherit'],
    });
    const shot = async (filename: string) => {
      if (process.env.TYCHO_COMPUTE_SHOTS) await page.screenshot({path:join(process.env.TYCHO_COMPUTE_SHOTS,filename),animations:'disabled'});
    };
    try {
      const [line] = await once(createInterface({input:service.stdout}), 'line');
      const stage = JSON.parse(line);
      await page.setViewportSize({width,height});
      await page.addInitScript(theme => localStorage.setItem('tycho.theme',theme),theme);
      await denseData(page);
      await page.goto(new URL(stage.login,stage.url).href);
      await page.locator('#enter button').click();
      await page.waitForURL('**/#/dispatch');
      await page.goto(stage.url+'/#/compute', {waitUntil:'domcontentloaded'});
      const rows = page.locator('tr[data-account-key]');
      await expect(rows).toHaveCount(11);
      const tabs = page.getByRole('tab');
      await expect(tabs).toHaveCount(4);
      await expect(page.locator('body')).not.toContainText(bareId);
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
      if (width===2560) {
        const table = (await rows.first().locator('xpath=ancestor::table').boundingBox())!;
        const matrix = (await page.locator('[data-slot=slot-matrix]').boundingBox())!;
        expect(matrix.x).toBeGreaterThanOrEqual(table.x + table.width);
        expect(table.width / width).toBeGreaterThanOrEqual(.45);
        for (const row of await rows.all()) {
          await expect(row.getByRole('radio')).toHaveCount(6);
          for (const radio of await row.getByRole('radio').all()) await expect(radio).toBeInViewport();
        }
      }
      if (width===2560 && theme==='light') await shot('2560-accounts-xwide-after.png');
      if (width===390 && theme==='light') await shot('390-accounts-after.png');
      if (width===1920 && theme==='dark') await shot('1920-dark-accounts-after.png');
      const first = rows.filter({hasText:'平台工程'});
      const group = first.getByRole('radiogroup').first();
      const initial = group.locator(':checked');
      const initialName = await initial.getAttribute('aria-label');
      const next = group.getByRole('radio',{name:'off',exact:true});
      let finish!: () => void;
      const release = new Promise<void>(resolve => { finish=resolve; });
      await page.route('**/api/dispatch/slots', async route => {
        await release; await route.fulfill({status:500,json:{error:'保存失败，请重试'}});
      });
      await next.click();
      try {
        await expect(next).toBeChecked();
        await expect(first.locator('[data-dirty=true]')).toHaveCount(1);
        if (width===1440 && theme==='light') await shot('1440-accounts-inline-edit-after.png');
      } finally {finish();}
      await expect(first.getByRole('alert')).toBeVisible();
      await expect(group.getByRole('radio',{name:initialName!,exact:true})).toBeChecked();

      // Reopen from a clean visit, after the failed edit has been observed in the row.
      await page.reload({waitUntil:'domcontentloaded'});
      await first.getByRole('button',{name:'平台工程',exact:true}).click();
      const inspector = page.locator('[data-slot=sheet][role=dialog]');
      await expect(inspector).toBeVisible();
      await expect(page.locator('[role=dialog]:visible')).toHaveCount(1);
      await inspector.getByLabel('名字',{exact:true}).fill('平台工程 · 调整');
      const footer = page.getByRole('dialog').locator('footer');
      await expect(footer).toBeInViewport();
      if (width===1920 && theme==='light') await shot('1920-accounts-inspector-after.png');
      await inspector.getByRole('button',{name:'重新登录',exact:true}).click();
      await expect(inspector).toBeVisible();
      await expect(page.locator('[role=dialog]:visible')).toHaveCount(1);
      await page.locator('dialog[open]').getByRole('button',{name:'取消'}).click();
      await footer.getByRole('button',{name:'取消'}).click();
      await page.keyboard.press('Escape');
      await expect(inspector).toHaveCount(0);

      await tabs.filter({hasText:'调度槽位'}).click();
      await expect(page).toHaveURL(/tab=slots/);
      await expect(page.getByRole('tab',{selected:true})).toHaveCount(1);
      const policy = page.getByRole('radiogroup',{name:'平台工程 standard'});
      const change = policy.getByRole('radio',{name:'后备'});
      await change.click();
      if (width===1920 && theme==='light') await shot('1920-slots-tab-after.png');
      await tabs.filter({hasText:'机器与算力池'}).click();
      const confirm = page.locator('dialog[open]');
      await confirm.getByRole('button',{name:'取消'}).click();
      await expect(change).toBeChecked();
      await tabs.filter({hasText:'机器与算力池'}).click();
      await confirm.getByRole('button').last().click();
      await expect(page.locator('[data-machine-id]')).toHaveCount(5);
      await expect(page.locator('[data-pool-id]')).toHaveCount(3);
      await expect(page.locator('[data-pool-node]')).toHaveCount(3);
      await page.getByRole('button',{name:'机器管理',exact:true}).first().click();
      await expect(page.locator('body')).not.toContainText(/输出有界|余\s*\d+\s*轮/);
      await expect(page.locator('body')).not.toContainText(bareId);
      await page.getByRole('button',{name:'机器管理',exact:true}).first().click();
      if (width===2560 && theme==='light') await shot('2560-machines-calm-after.png');

      await tabs.filter({hasText:'历史用量与性能'}).click();
      const columns = page.locator('[data-day]');
      await expect(columns).toHaveCount(7);
      if (width === 2560) {
        const label = page.getByRole('rowheader', { name: '平台工程' }).getByText('平台工程');
        expect(await label.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
      }
      for (const column of await columns.all()) {
        const col = (await column.boundingBox())!;
        const bar = (await column.locator(':scope > div').boundingBox())!;
        expect(bar.width).toBeLessThanOrEqual(64);
        expect(bar.width/col.width).toBeGreaterThanOrEqual(.55);
        expect(col.height).toBeGreaterThanOrEqual(180);
        expect(col.height).toBeLessThanOrEqual(320);
      }
      if (width===2560 && theme==='light') await shot('2560-usage-chart-after.png');
    } finally {
      if (service.exitCode===null) { const ended=once(service,'exit'); service.stdin.end(); await ended; }
    }
  });
}
