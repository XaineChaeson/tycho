// Guards reachable system destinations, layout in both color schemes, and real Wiki-backed assistant preferences.
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { expect, test, type Page } from '@playwright/test';

test.use({channel: (process.platform === 'darwin' || process.platform === 'win32') && !process.env.CI ? 'msedge' : undefined});

const sizes = [{width:1920,height:1080}, {width:1440,height:900}, {width:390,height:844}, {width:360,height:800}];
const sections = [
  ['概览', '/system', '完整自检'],
  ['连接与渠道', '/system/channels', '所有连接'],
  ['设备与安全', '/system/security', '登录策略'],
  ['通知', '/system/notifications', '此刻的通知示例'],
  ['更新与备份', '/system/maintenance', '重启负责人'],
  ['高级参数', '/system/settings', '仅看已改'],
] as const;

async function inspectLayout(page: Page) {
  expect(await page.locator('body').innerText()).not.toMatch(/\b[0-7][0-9A-HJKMNP-TV-Z]{25}\b/);
  const widths = await page.evaluate(() => [document.documentElement, ...document.querySelectorAll<HTMLElement>('[data-slot="system-content"], [role="dialog"]')]
    .filter(el => el.clientWidth > 0).map(el => ({available:el.clientWidth, content:el.scrollWidth})));
  for (const {available,content} of widths) expect(content).toBeLessThanOrEqual(available + 1);
}

async function screenshot(page: Page, name: string) {
  const out = process.env.TYCHO_SYSTEM_ASSISTANT_SHOTS;
  if (out) {
    await page.evaluate(() => document.fonts.ready);
    await page.screenshot({path: join(out,name + '.png'), animations:'disabled'});
  }
}

test('owner can reach six system sections at each screen size and save real assistant preferences', async ({browser}) => {
  const host = spawn(process.execPath,['tests/console-stage.ts'],{
    cwd:fileURLToPath(new URL('../..',import.meta.url)), stdio:['pipe','pipe','inherit'],
  });
  const page = await browser.newPage({viewport:sizes[1], colorScheme:'light', reducedMotion:'reduce'});
  try {
    let stage: {url:string;login:string} | undefined;
    for await (const line of createInterface({input:host.stdout})) {
      if (line.startsWith('{')) {stage = JSON.parse(line); break;}
    }
    if (!stage) throw new Error('Isolated console host exited before login');
    await page.goto(new URL(stage.login,stage.url).href);
    await page.locator('#enter button').click();
    await page.waitForURL('**/#/dispatch');
    await page.goto(stage.url + '/#/system');
    const preference = '每天下午帮我安排休息，答复简短。';
    await page.getByRole('button',{name:'新建智能体',exact:true}).click();
    const dialog = page.getByRole('dialog');
    await dialog.getByLabel('名字',{exact:true}).fill('午后休息助手');
    await dialog.getByLabel(/希望它长期怎样帮你/).fill(preference);
    await expect(dialog.locator('details')).not.toHaveAttribute('open','');
    await inspectLayout(page);
    await screenshot(page,'01-create-assistant-1440-light');
    await dialog.getByRole('button',{name:'建立',exact:true}).click();
    await expect(page).toHaveURL(/#\/agents\/[^/]+\/chat$/);
    const settingsUrl = page.url().replace(/\/chat$/, '/settings');
    await page.goto(settingsUrl);
    await page.locator('[data-slot="agent-settings-nav"]').getByRole('link', { name: /职责与偏好/ }).click();
    const preferences = page.getByRole('region',{name:'职责与偏好',exact:true});
    await expect(preferences.getByText(preference,{exact:true})).toBeVisible();
    await preferences.getByRole('button',{name:'修改'}).click();
    const updated = '每天下午安排一次休息。给我两句以内的提醒。';
    await preferences.getByRole('textbox').fill(updated);
    await preferences.getByRole('button',{name:'保存'}).click();
    await expect(preferences.getByRole('status')).toContainText('已保存到修订');
    await page.reload();
    await expect(preferences.getByText(updated,{exact:true})).toBeVisible();
    await expect(page.getByRole('heading',{name:'能力边界',exact:true})).toBeVisible();
    await inspectLayout(page);
    await screenshot(page,'02-assistant-preferences-1440-light');

    const enabled = await page.request.put(stage.url+'/api/settings/push.quietHoursEnabled', {
      headers:{Origin:stage.url},data:{value:true},
    });
    expect(enabled.ok()).toBe(true);
    for (const size of sizes) {
      await page.setViewportSize(size);
      for (const scheme of ['light','dark'] as const) {
        await page.emulateMedia({colorScheme:scheme});
        await page.goto(stage.url + '/#/system');
        const nav = page.getByRole('navigation',{name:'系统管理分区'});
        for (const [name,route,evidence] of sections) {
          if (size.width >= 1180) {
            const bounds = await nav.boundingBox();
            expect(bounds?.width).toBeGreaterThanOrEqual(200);
            expect(bounds?.width).toBeLessThanOrEqual(232);
            await nav.getByRole('link',{name,exact:true}).click();
          } else {
            await nav.getByRole('combobox').selectOption(route);
          }
          await expect(page.getByRole('heading',{name,exact:true,level:2})).toBeVisible();
          const anchor = route === '/system/channels' ? page.getByRole('list',{name:evidence}) : page.getByText(evidence,{exact:true}).first();
          await expect(anchor).toBeVisible();
          await inspectLayout(page);
          if (route === '/system' && size.width === 1920 && scheme === 'light') await screenshot(page,'03-system-overview-1920-light');
          if (route === '/system/channels' && size.width === 1440 && scheme === 'dark') {
            await page.getByRole('link',{name:/企业微信/}).click();
            await expect(page.getByRole('heading',{name:'机器人凭据'})).toBeVisible();
            await expect(page.getByLabel('WeCom Secret')).toHaveValue('');
            await inspectLayout(page);
            await screenshot(page,'04-wecom-detail-1440-dark');
          }
          if (route === '/system/notifications' && size.width === 1440 && scheme === 'light') await screenshot(page,'05-notifications-1440-light');
          if (route === '/system/maintenance' && size.width === 1920 && scheme === 'dark') await screenshot(page,'06-maintenance-1920-dark');
          if (route === '/system/channels' && size.width === 390 && scheme === 'light') await screenshot(page,'07-channels-390-light');
          if (route === '/system/security' && size.width === 360 && scheme === 'dark') await screenshot(page,'08-security-360-dark');
        }
        await page.goto(settingsUrl + '?section=preferences');
        await expect(preferences.getByText(updated,{exact:true})).toBeVisible();
        await inspectLayout(page);
        if (size.width < 1180) await page.getByRole('button',{name:'打开导航',exact:true}).click();
        await page.getByRole('button',{name:'新建智能体',exact:true}).click();
        const create = page.getByRole('dialog',{name:'新建智能体',exact:true});
        await expect(create.getByLabel('名字',{exact:true})).toBeInViewport();
        await expect(create.getByLabel(/希望它长期怎样帮你/)).toBeInViewport();
        await inspectLayout(page);
        await page.keyboard.press('Escape');
        if (size.width < 1180) await page.keyboard.press('Escape');
      }
    }
  } finally {
    await page.close();
    if (host.exitCode === null) {
      const exited = once(host,'exit');
      host.stdin.end();
      await exited;
    }
  }
});
