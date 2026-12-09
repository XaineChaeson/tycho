// Guards the owner/device approval boundary and captures real, high-volume workspaces.
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { expect, test, type Page } from '@playwright/test';

const preferEdge = !process.env.CI && (process.platform === 'darwin' || process.platform === 'win32');
test.use({ channel: preferEdge ? 'msedge' : undefined });

test('a second browser requests admission again after rejection and receives its own session', async ({browser}) => {
  const service = spawn(process.execPath, ['tests/console-stage.ts'], {
    cwd:fileURLToPath(new URL('../..',import.meta.url)), stdio:['pipe','pipe','inherit'],
    env:{...process.env, TYCHO_WAVE2_STAGE:'1', TYCHO_WAVE3B_STAGE:'1'},
  });
  const owner = await browser.newPage({viewport:{width:1920,height:1080}});
  const guest = await browser.newPage();
  const output = process.env.TYCHO_WAVE3B_SHOTS;
  async function shot(page: Page, file: string) {
    if (output) await page.screenshot({path:join(output,file), animations:'disabled'});
  }
  try {
    let stage: {url:string;login:string;waterfallProject:string} | undefined;
    for await (const line of createInterface({input:service.stdout})) {
      if (line.startsWith('{')) { stage = JSON.parse(line); break; }
    }
    if (!stage) throw new Error('隔离服务启动失败');
    await owner.goto(new URL(stage.login, stage.url).href);
    await owner.getByRole('button',{name:'进入',exact:true}).click();
    await owner.goto(stage.url+'/#/system/security');
    await guest.goto(stage.url+'/login');
    await guest.locator('form[action="/login/device"] button').click();
    async function lookup() {
      const code = guest.getByRole('heading', {name:/^\d{6}$/});
      await owner.getByLabel('六位数字').fill(await code.innerText());
      await owner.getByRole('button',{name:'查找',exact:true}).click();
    }
    await owner.getByRole('button',{name:'放行新设备'}).click();
    await lookup();
    await owner.getByRole('button',{name:'不是我'}).click();
    await expect(guest.getByRole('heading',{name:'这次登录没有被放行'})).toBeVisible({timeout:15_000});
    await guest.locator('form[action="/login/device"] button').click();
    await lookup();
    await owner.getByRole('button',{name:/放行，只保持/}).click();
    await expect(guest).toHaveURL(/#\/dispatch$/, {timeout:15_000});
    await owner.getByRole('button',{name:'刷新设备'}).click();
    await expect(owner.getByRole('heading', {name:/Edge|Chromium|Chrome/})).toHaveCount(2);
    await shot(owner,'w3b-system-channels-and-settings-1920.png');

    await owner.goto(stage.url+'/#/compute');
    const account = owner.locator('tr[data-account-key]').filter({hasText:/同订阅合并.*7 端/});
    await expect(account).toBeVisible();
    await account.getByRole('button').first().click();
    await expect(owner.getByRole('dialog')).toBeVisible();
    await shot(owner,'w3b-compute-unified-accounts-1920.png');
    await owner.keyboard.press('Escape');
    await owner.setViewportSize({width:390,height:844});
    await expect(owner.getByRole('main')).toBeVisible();
    expect(await owner.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
    await shot(owner,'w3b-mobile-390-compute-and-settings.png');
    await owner.setViewportSize({width:1440,height:900});
    await owner.goto(stage.url+'/#/compute?pool=gpu-elastic');
    await expect(owner.locator('[data-pool-compute="gpu-elastic"]')).toBeVisible();
    await owner.locator('[data-pool-id="gpu-elastic"]').getByRole('button',{name:'管理算力池'}).click();
    await expect(owner.getByRole('dialog')).toBeVisible();
    await shot(owner,'w3b-compute-usage-and-pools-1440.png');
    await owner.keyboard.press('Escape');
    await owner.goto(stage.url+'/#/dispatch?view=timeline&window=48h&agent='+stage.waterfallProject);
    await expect(owner.getByRole('button',{name:/实际运行 ·/}).first()).toBeVisible();
    await expect(owner.getByRole('button',{name:/复核 · 独立复核/})).toBeVisible();
    await expect(owner.getByRole('button',{name:/重试 · 检查桌面安装/})).toBeVisible();
    await shot(owner,'w3b-dual-view-timeline-1440.png');
  } finally {
    await owner.close(); await guest.close();
    const ended = once(service,'exit');
    service.stdin.end();
    if (service.exitCode === null) await ended;
  }
});
