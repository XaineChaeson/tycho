// Exercise the same ledger-backed rule form from global and scoped entry points, including local-day
// markers, history filters and real mutation persistence, at narrow and wide Edge viewports.
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { expect, test } from '@playwright/test';

test('schedule overview opens the right rule and the chosen agent owns new rules', async ({playwright}) => {
  const browser = await playwright.chromium.launch(process.platform==='win32' && !process.env.CI ? {channel:'msedge'} : {});
  const child = spawn(process.execPath,['tests/console-stage.ts'],{
    cwd:fileURLToPath(new URL('../..',import.meta.url)), stdio:['pipe','pipe','inherit'],
    env:{...process.env,TYCHO_WAVE3B_STAGE:'1',TYCHO_SCHEDULE_STAGE:'1'},
  });
  try {
    let stage: {url:string;login:string;waterfallProject:string} | undefined;
    for await (const line of createInterface({input:child.stdout})) {
      if (line.startsWith('{')) { stage=JSON.parse(line); break; }
    }
    if (!stage?.waterfallProject) throw Error('Schedule stage did not initialize');
    const page = await browser.newPage({baseURL:stage.url, viewport:{width:1440,height:900}, reducedMotion:'reduce'});
    const errors:string[]=[];
    page.on('pageerror',error=>errors.push(error.message));
    page.on('console',entry=>{if(entry.type()==='error') errors.push(entry.text());});
    await page.goto(stage.login);
    await page.locator('#enter button').click();
    await expect(page).toHaveURL(/#\/dispatch$/);
    const result=await page.evaluate(async id=>{
      const names=['交接前核对值班清单','轮值检查构建结果','复查已登记的交付','归档发布窗口记录'];
      const status:number[]=[];
      for (const [i,name] of names.entries()) {
        const anchor=new Date(Date.now()+(20+i*150)*60_000);
        const response=await fetch('/api/projects/'+encodeURIComponent(id)+'/triggers',{method:'POST',
          headers:{'Content-Type':'application/json'},body:JSON.stringify({name,instruction:'核对发布候选的检查结果，将仍需处理的事项交给当班负责人。',
            source:'schedule',schedule:{kind:'every',every_ms:24*60*60_000,anchor:anchor.toISOString()}})});
        status.push(response.status);
      }
      return status;
    },stage.waterfallProject);
    expect(result).toEqual([201,201,201,201]);
    await page.goto('/#/schedule');
    const global=page.getByRole('region',{name:'全局定时'});
    await global.getByLabel('类型').selectOption('schedule');
    await global.getByRole('link',{name:/交接前核对值班清单/}).click();
    const agent=page.getByRole('region',{name:'定时',exact:true});
    await expect(agent.getByRole('heading',{name:'交接前核对值班清单'})).toBeVisible();
    await expect(agent.getByText(/未来三次触发/)).toBeVisible();
    const band=agent.getByRole('region',{name:'24 小时时间带'});
    await band.getByRole('button').first().click();
    for (const [width,height] of [[1920,1080],[1440,900],[1024,768],[390,844],[360,800]] as const) {
      await page.setViewportSize({width,height});
      for (const color of width===1440 ? ['dark','light'] as const : ['light'] as const) {
        await page.emulateMedia({colorScheme:color});
        await expect(band).toBeVisible();
        const overflow=await page.locator('main *, [data-slot="v1-agent-workspace"] *').evaluateAll(nodes=>nodes.flatMap(node=>{
          const box=node.getBoundingClientRect();
          if(!box.width || !box.height || box.right<=innerWidth+0.01) return [];
          return [{tag:node.tagName,text:node.textContent?.slice(0,24),right:box.right}];
        }));
        expect(overflow, String(width)).toEqual([]);
        if(width===390 && process.env.TYCHO_WAVE2A_SCREENSHOTS) {
          await page.evaluate(()=>document.fonts.ready.then(()=>undefined));
          await page.screenshot({path:join(process.env.TYCHO_WAVE2A_SCREENSHOTS,'05-schedule-390.png')});
        }
      }
    }
    await agent.getByRole('link',{name:'返回全局定时'}).click();
    await expect(global.getByLabel('类型')).toHaveValue('schedule');
    await global.getByRole('button',{name:'新建定时'}).click();
    await global.getByLabel('选择智能体').selectOption(stage.waterfallProject);
    await global.getByRole('link',{name:'新建定时'}).click();
    const form=agent.getByRole('form',{name:'新建定时'});
    await form.getByRole('textbox',{name:'规则名称'}).fill('验收后记录结果');
    await form.getByRole('textbox',{name:'触发指令'}).fill('验收完成后记录结果。');
    await form.getByLabel('触发方式').selectOption('event');
    await form.getByRole('button',{name:'保存规则'}).click();
    await expect(agent.getByRole('heading',{name:'验收后记录结果'})).toBeVisible();
    await agent.getByRole('button',{name:'停用',exact:true}).click();
    await expect(agent.getByRole('heading',{name:'验收后记录结果'})).toHaveCount(0);
    await agent.getByLabel('状态').selectOption('disabled');
    await expect(agent.getByRole('heading',{name:'验收后记录结果'})).toBeVisible();
    await agent.getByRole('button',{name:'复制为草稿'}).click();
    await form.getByRole('textbox',{name:'规则名称'}).fill('交接前记录复核');
    await form.getByRole('button',{name:'保存规则'}).click();
    const copied=agent.getByRole('heading',{name:'交接前记录复核'});
    await expect(copied).toBeVisible();
    await agent.getByRole('button',{name:'删除',exact:true}).click();
    await page.getByRole('dialog').getByRole('button',{name:/删除/}).click();
    await expect(copied).toHaveCount(0);
    await agent.getByRole('button',{name:'预约唤醒'}).click();
    for (const [title,action] of [['核对值班日志','立即唤醒'],['等候发布确认','暂挂']]) {
      const row=agent.getByRole('button',{name:new RegExp(title!)});
      await row.click();
      await agent.getByRole('button',{name:action,exact:true}).click();
      await expect(row).toHaveCount(0);
    }
    expect(errors).toEqual([]);
  } finally {
    await browser.close();
    if(child.exitCode===null) {
      const stopped=once(child,'exit');
      child.stdin.end();
      await stopped;
    }
  }
});
