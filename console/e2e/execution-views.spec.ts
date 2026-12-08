// Long idle intervals must preserve the recent burst, and narrow surfaces must keep every control and tick in view.
import { expect, test, type Page } from '@playwright/test';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import './mobile-dispatch-cases';
import './execution-model-cases';

test.use({channel:process.platform === 'win32' && !process.env.CI ? 'msedge' : undefined});
async function checkBounds(page: Page) {
  const overflowing = await page.locator('body *:visible').evaluateAll(elements => elements.filter(el => {
    const style = getComputedStyle(el);
    return style.visibility === 'visible' && style.clipPath !== 'inset(50%)' && el.getBoundingClientRect().right > innerWidth + .5;
  }).map(el => el.tagName+' '+el.className.toString()).slice(0,8));
  expect(overflowing).toEqual([]);
}

test('real overlapping rounds, causal review, remembered view and readable time marks across viewport sizes', async ({browser}) => {
  const server = spawn(process.execPath,['tests/console-stage.ts'],{
    cwd:fileURLToPath(new URL('../..',import.meta.url)),stdio:['pipe','pipe','inherit'],env:{...process.env,TYCHO_EXECUTION_STAGE:'1'},
  });
  const page = await browser.newPage({viewport:{width:1440,height:900}});
  const errors: string[] = [];
  const triggers: string[] = [];
  page.on('pageerror', err => errors.push(err.message));
  page.on('console', msg => { if (msg.type()==='error') errors.push(msg.text()); });
  page.on('request', req => { if (new URL(req.url()).pathname.endsWith('/triggers')) triggers.push(req.url()); });
  async function capture(file:string) {
    if (process.env.TYCHO_EXECUTION_SHOTS) await page.screenshot({path:join(process.env.TYCHO_EXECUTION_SHOTS,file),animations:'disabled'});
  }
  try {
    let stage: {url:string;login:string;waterfallProject:string} | undefined;
    for await (const line of createInterface({input:server.stdout})) { if (line.startsWith('{')) { stage=JSON.parse(line); break; } }
    if (!stage) throw new Error('Execution stage exited before startup');
    await page.goto(new URL(stage.login,stage.url).href);
    await page.getByRole('button',{name:'进入',exact:true}).click();
    const project = stage.waterfallProject;
    await page.goto(stage.url+'/#/dispatch?agent='+project);
    const graph = page.locator('[data-slot="dispatch-graph"]');
    await expect(graph).toHaveAttribute('data-layout','columns');
    await expect(graph.getByRole('button',{name:/独立复核构建回执/})).toBeVisible();
    await expect(graph.locator('path[data-edge-kind="review"]')).toHaveCount(1);
    const live = graph.locator('path[data-running]');
    await expect(live).toHaveCount(2);
    await graph.getByRole('button',{name:/构建候选包并登记校验值/}).hover();
    await expect(graph.locator('path[data-muted]').first()).toHaveAttribute('data-muted','true');
    await page.mouse.move(0,0);
    await checkBounds(page);
    await capture('01-dispatch-graph-1440.png');

    await page.getByRole('tab',{name:'泳道时间线'}).click();
    const timeline = page.locator('[data-slot="v1-timeline-panel"]');
    await expect(timeline.getByText('冻结上周审阅基线')).toHaveCount(0);
    const run = timeline.getByRole('button',{name:/实际运行 · 核对本周发布候选/});
    await expect(run).toBeVisible();
    await expect.poll(async () => (await run.boundingBox())!.width).toBeGreaterThan(160);
    await timeline.getByRole('button',{name:'全部',exact:true}).click();
    await expect(timeline.getByText('冻结上周审阅基线')).toBeVisible();
    await expect(timeline.locator('[title^="空闲"]').first()).toBeVisible();
    await timeline.getByRole('button',{name:'近 1h',exact:true}).click();
    await page.emulateMedia({colorScheme:'dark'});
    await capture('02-swimlanes-1440-dark.png');
    for (const [width,height] of [[1920,1080],[1024,768],[390,844],[360,800]] as const) {
      await page.setViewportSize({width,height});
      await page.goto(stage.url+'/#/dispatch?agent='+project);
      await expect(timeline).toBeVisible();
      await checkBounds(page);
      await page.goto(stage.url+'/#/agents/'+project+'/work');
      await expect(timeline).toBeVisible();
      const label = timeline.getByRole('button',{name:/^核对本周发布候选/});
      await expect(label).not.toContainText('发布核验');
      await expect(label).toContainText('claude');
      await expect(label).toContainText('h1');
      await checkBounds(page);
      if (width===390) {
        await page.emulateMedia({colorScheme:'light'});
        await capture('03-mobile-threads-390.png');
      }
      await page.getByRole('tab',{name:'派发图'}).click();
      await expect(graph.getByRole('button',{name:/独立复核构建回执/})).toBeVisible();
      if (width<500) await expect(graph).toHaveAttribute('data-layout','tree');
      await checkBounds(page);
      await page.getByRole('tab',{name:'泳道时间线'}).click();
    }
    await run.click();
    await expect(page).toHaveURL(/run=[^&]+/);
    expect(errors).toEqual([]);
    expect(triggers).toEqual([]);
  } finally {
    await page.close();
    const exited = server.exitCode === null ? once(server,'exit') : undefined;
    server.stdin.end();
    await exited;
  }
});
