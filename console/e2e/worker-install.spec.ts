// Prevents a stale check, keyboard cancel or HTTP failure from silently issuing a second installation.
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { expect, test } from '@playwright/test';

test('Windows worker setup from the machine and the blocked task', async ({ browser }) => {
  const child = spawn(process.execPath, ['tests/console-stage.ts'], {
    cwd: fileURLToPath(new URL('../..', import.meta.url)), stdio: ['pipe','pipe','inherit'],
  });
  const dir = process.env.TYCHO_WORKER_SHOTS;
  try {
    let seed: {url:string;login:string;project:string;work:string} | undefined;
    for await (const line of createInterface({ input: child.stdout })) {
      if (line.startsWith('{')) { seed = JSON.parse(line); break; }
    }
    if (!seed) throw new Error('Fixture did not start');
    const stage = seed;
    const context = await browser.newContext({ baseURL: stage.url, locale:'zh-CN', hasTouch:true });
    const page = await context.newPage();
    const link = new URL(stage.login, stage.url);
    const login = await page.request.post('/login', {headers:{Origin:link.origin},form:{credential:link.hash.slice(1)},maxRedirects:0});
    expect(login.status()).toBe(303);
    let installed = false, checks = 0, installs = 0;
    const uid = '01M9DGGHPYEVSH4XMGZE000100';
    const executors = ['codex','gemini'];
    const active: Record<string,unknown> = {};
    const at = () => new Date(1797200000000 + checks * 1000).toISOString();
    await page.route('**/api/machines', async route => {
      const raw = await (await route.fetch()).json();
      const machine = raw.machines[0];
      const node = { ...machine.node, connected:true, platform:'win32 v24', scope:null, ephemeral:false,
        executors:{at:at(),executors:executors.map(executor => installed && executor === 'codex' ?
          {executor, installed:true, logged_in:false, version:'codex-cli 0.162.0',worker_path:'refreshed'} :
          executor==='gemini' ? {executor,installed:false,logged_in:null,version:null,probe_failure:'version',worker_issue:'exit',
            update_supported:true,update_plan:{key:'b'.repeat(64),method:'agy-repair',resources:null}} :
          {executor, installed:false, logged_in:null, version:null, command_missing:true, probe_failure:'missing',
            chatgpt_present:true, desktop_present:executor === 'codex', update_supported:true,
            update_plan:{key:'a'.repeat(64),method:executor === 'codex' ? 'codex-install':'agy-install',resources:null}})} };
      const desk = {...machine,uid,id:'Studio',note:'设计工作站',host:'Studio',node,logins:[],managed_routes:{}};
      const others = Array.from({length:32},(_,i)=>({...machine,id:'build-'+i,uid:uid.slice(0,23)+String(200+i),
        note:i===2?'自动化构建与验收工作站 BuildAgentWithAnUnbrokenLongNameForTesting':'构建机 '+(i+1),
        node:{...machine.node,platform:'linux v24'}}));
      await route.fulfill({json:{...raw,machines:[desk,...others]}});
    });
    await page.route('**/api/executors/updates', route => route.fulfill({json:{policy:{enabled:false,executors:{}},
      upstream:{},jobs:[],active_by_key:active,admission:{host_block:null,unverified_by_machine:{}}}}));
    await page.route('**/api/tasks/*/dispatch-diagnostics',route=>route.fulfill({json:{
      blocked_by:'no_candidate',candidates:[],prediction:null,registered_runs:[],revision:1,
      worker_targets:executors.map(executor=>({executor,uid,project:stage.project,task:stage.work,revision:1,access:'none',scope:'b'.repeat(64)})),
    }}));
    await page.route('**/api/machines/Studio/check',route=>route.fulfill({json:{reachable:++checks>1}}));
    await page.route('**/api/executors/updates/run',route=>{
      const body = route.request().postDataJSON();
      expect(body.machine_ids).toEqual(['Studio']);
      expect(body.approvals[0].slice(0,4)).toEqual([uid,null,'a'.repeat(64),'install']);
      expect(body.approvals[0].slice(4)).toEqual([stage.project,stage.work,1,at(),'none','b'.repeat(64)]);
      installs++;
      installed = true;
      return route.fulfill({json:{queued:[{}]}});
    });
    page.on('requestfinished', request=>{
      const url = new URL(request.url());
      if (/^\/api\/(machines|executors\/updates|tasks\/[^/]+\/dispatch-diagnostics)/.test(url.pathname)) {
        console.log(request.method(),url.pathname.replace(/tasks\/[^/]+/,'tasks/:task'),Math.round(request.timing().responseEnd),'ms');
      }
    });
    const panel = page.locator('[data-slot="worker-repair"]').first();
    const install = panel.getByRole('button',{name:'安装 Codex CLI'});
    const shot = async (name:string) => {
      await page.evaluate(()=>document.fonts.ready);
      expect(await panel.innerText()).not.toMatch(/[A-Z0-9]{26}|[A-Z]:\\/);
      expect(await page.evaluate(()=>document.documentElement.scrollWidth <= innerWidth)).toBeTruthy();
      if (dir) await page.screenshot({path:join(dir,name+'.png'),animations:'disabled'});
    };
    await page.goto('/#/compute?tab=machines');
    await expect(install).toBeVisible();
    await expect(panel).toContainText('ChatGPT Desktop');
    const repair = panel.getByRole('button',{name:/修复 Antigravity/});
    await repair.press('Enter');
    await expect(page.getByRole('dialog',{name:/修复 Antigravity/})).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(repair).toBeFocused();
    const retry = panel.getByRole('button',{name:'重新核对'});
    await retry.click();
    await expect(panel).toContainText('核对失败');
    await retry.click();
    await expect(panel).toContainText('新报告');
    for (const theme of ['light','dark']) {
      await page.evaluate(theme=>localStorage.setItem('tycho.theme',theme),theme);
      await page.reload();
      for (const [width,height] of [[390,844],[1024,768],[1440,900],[1920,1080]]) {
        await page.setViewportSize({width,height});
        await expect(install).toBeVisible();
        await install.hover();
        await install.focus();
        await shot('machines-'+width+'-'+theme);
        await install.press('Enter');
        const confirm = page.getByRole('dialog',{name:/安装 Codex CLI/});
        await expect(confirm).toBeVisible();
        await expect(confirm.getByRole('button',{name:'取消'})).toBeFocused();
        if (width===390) await shot('confirm-'+width+'-'+theme);
        await page.keyboard.press('Escape');
        await expect(confirm).not.toBeVisible();
        await expect(install).toBeFocused();
      }
    }
    expect(installs).toBe(0);
    await page.goto('/#/dispatch?task='+stage.work+'&tab=diag');
    await expect(panel).toContainText('设计工作站');
    await expect(install).toBeVisible();
    for (const theme of ['dark','light']) {
      await page.evaluate(mode=>localStorage.setItem('tycho.theme',mode),theme);
      await page.reload();
      for (const [width,height] of [[390,844],[1440,900],[1920,1080]]) {
        await page.setViewportSize({width,height});
        await expect(install).toBeVisible();
        await install.focus();
        await shot('task-'+width+'-'+theme);
      }
    }
    await install.press('Enter');
    await page.keyboard.press('Tab');
    await page.keyboard.press('Enter');
    await expect(panel).toContainText('0.162.0');
    await expect(panel).toContainText('项目没有可用登录');
    expect(installs).toBe(1);
    await context.close();
  } finally {
    child.stdin.end();
    if (child.exitCode === null) await once(child,'exit');
  }
});
