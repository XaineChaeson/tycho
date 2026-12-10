// Exercise the same ledger-backed rule form from global and scoped entry points, including local-day
// markers, history filters and real mutation persistence, at narrow and wide Edge viewports.
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { expect, test as base, type Page } from '@playwright/test';
import type { Trigger, TriggersPage } from '../src/lib/types.ts';

const test = base.extend<{ scheduleStage: { page: Page; project: string; url: string } }>({
  scheduleStage: async ({ browser }, use) => {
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
      await use({page, project:stage.waterfallProject, url:stage.url});
      expect(errors).toEqual([]);
      await page.close();
    } finally {
      const stopped=child.exitCode===null ? once(child,'exit') : undefined;
      child.stdin.end();
      await stopped;
    }
  },
});
test.use({ channel: (process.platform === 'darwin' || process.platform === 'win32') && !process.env.CI ? 'msedge' : undefined });

test('schedule overview opens the right rule and the chosen agent owns new rules',
  async ({scheduleStage}) => {
    const {page,project}=scheduleStage;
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
    },project);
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
    await global.getByLabel('选择智能体').selectOption(project);
    await global.getByRole('link',{name:'新建定时'}).click();
    const form=agent.getByRole('form',{name:'新建定时'});
    await form.getByRole('textbox',{name:'规则名称'}).fill('验收后记录结果');
    await form.getByRole('textbox',{name:'触发指令'}).fill('验收完成后记录结果。');
    await form.getByLabel('触发方式').selectOption('event');
    await form.getByRole('button',{name:'保存规则'}).click();
    await expect(agent.getByRole('heading',{name:'验收后记录结果'})).toBeVisible();
    await agent.getByRole('button',{name:'停用',exact:true}).click();
    await expect(agent.getByLabel('状态')).toHaveValue('disabled');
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
  });

// Same-name copies must retain their identity and keep their review and acceptance requirements.
test('saved copies keep their own detail, enabled state and review settings', async ({scheduleStage}) => {
  const {page,project,url}=scheduleStage;
  const path = '/api/projects/' + project + '/triggers';
  const intent = { independent_review: true, review_focus: '核对发版记录和构建摘要', owner_accept_required: false };
  const name = '发布前巡检';
  const seeded = await page.request.post(path, {
    headers: { Origin: url },
    data: { name, instruction: '核对生产环境的发布记录。', source: 'schedule',
      schedule: { kind: 'cron', expr: '0 8 * * *', zone: 'Asia/Shanghai' }, ...intent },
  });
  expect(seeded.status()).toBe(201);
  const original: Trigger = (await seeded.json()).trigger;
  const route = '/#/agents/' + project + '/schedule?rule=';
  await page.goto(route + original.id);
  const detail = page.getByRole('article', {name:'规则详情'});
  const form = page.getByRole('form', {name:'新建定时'});
  const readRules = async (): Promise<Trigger[]> => {
    const response = await page.request.get(path);
    expect(response.ok()).toBe(true);
    return ((await response.json()) as TriggersPage).triggers;
  };
  async function saveCopy() {
    const created = page.waitForResponse(r => r.request().method() === 'POST' && new URL(r.url()).pathname === path);
    await form.getByRole('button', {name:'保存规则'}).click();
    const response = await created;
    expect(response.status()).toBe(201);
    return (await response.json()).trigger as Trigger;
  }
  await detail.getByRole('button', {name:'复制为草稿'}).click();
  const instruction = '先核对预发布环境，再汇报差异。';
  await form.getByLabel('触发指令').fill(instruction);
  const copy = await saveCopy();
  expect(copy.id).not.toBe(original.id);
  await expect(detail.getByText(instruction)).toBeVisible();
  await expect(page).toHaveURL(new RegExp('rule=' + copy.id));
  if (process.env.TYCHO_WAVE5_SHOTS) {
    await page.evaluate(() => document.fonts.ready);
    await page.screenshot({path:join(process.env.TYCHO_WAVE5_SHOTS, 'rule-copy.png')});
  }
  await detail.getByRole('button', {name:'停用', exact:true}).click();
  await expect(detail.getByRole('button', {name:'启用', exact:true})).toBeVisible();
  const rules = await readRules();
  expect(rules.find(rule => rule.id === original.id)).toMatchObject({name, enabled:true});
  expect(rules.find(rule => rule.id === copy.id)).toMatchObject({name, enabled:false, instruction});

  await page.goto(route + original.id);
  await detail.getByRole('button', {name:'复制为草稿'}).click();
  await expect(form.getByRole('combobox', {name:'独立复核',exact:true})).toHaveValue('true');
  await expect(form.getByRole('combobox', {name:'由主人验收',exact:true})).toHaveValue('false');
  await expect(form.getByLabel('复核关注点', {exact:false})).toHaveValue(intent.review_focus);
  await form.getByLabel('规则名称').fill('发布后巡检');
  const renamed = await saveCopy();
  await expect(detail.getByRole('heading', {name:'发布后巡检'})).toBeVisible();
  expect((await readRules()).find(rule => rule.id === renamed.id)).toMatchObject(intent);

  await page.goto(route + copy.id);
  await detail.getByRole('button', {name:'修改'}).click();
  const edit = page.getByRole('form');
  await edit.getByRole('combobox', {name:'独立复核'}).selectOption('false');
  await edit.getByRole('combobox', {name:'由主人验收'}).selectOption('true');
  await edit.getByRole('textbox', {name:/复核关注点/}).fill('');
  await edit.getByRole('button', {name:'保存规则'}).click();
  await expect(detail.getByRole('button', {name:'启用', exact:true})).toBeVisible();
  await expect(page).toHaveURL(new RegExp('rule=' + copy.id));
  expect((await readRules()).find(rule => rule.id === copy.id)).toMatchObject({
    enabled:false, independent_review:false, review_focus:null, owner_accept_required:true,
  });
});
