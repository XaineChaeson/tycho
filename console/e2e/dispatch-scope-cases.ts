// The browser must never inflate the open scope with ancestors or hide a grandchild's risk under a green batch.
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { expect, test } from '@playwright/test';

test('dispatch counts survive filtering, folding and switching views', async ({ page }) => {
  const server = spawn(process.execPath, ['tests/console-stage.ts'], {
    cwd: fileURLToPath(new URL('../..', import.meta.url)), stdio: ['pipe', 'pipe', 'inherit'],
    env: { ...process.env, TYCHO_EXECUTION_STAGE: '1' },
  });
  try {
    let stage: { url: string; login: string; waterfallProject: string } | undefined;
    for await (const line of createInterface({ input: server.stdout })) {
      if (line.startsWith('{')) { stage = JSON.parse(line); break; }
    }
    if (!stage) throw new Error('Missing isolated console stage');
    const project_id = stage.waterfallProject;
    const created_at = new Date().toISOString();
    const task = (id: string, title: string, state: string, parent_id?: string) =>
      ({ project_id, id, title, state, parent_id, created_at, run_spans: [] });
    const tasks = [task('parent', '八个模块的交付清单', 'abandoned')];
    const children = Array.from({length:8}, (_,i) => task('child'+i, '合入：普通校对记录 '+i, 'done', 'parent'));
    children.push(task('leaf', '核对移动布局中的长标题和面板边界', 'needs_verification', 'child0'));
    await page.route(url => url.pathname === '/api/tasks', route => route.fulfill({json:{tasks,children}}));
    await page.route(url => url.pathname === '/api/tasks/ended', route =>
      route.fulfill({json:{works:[], children:[], next:null,total:0}}));
    await page.goto(new URL(stage.login, stage.url).href);
    await page.getByRole('button', {name:'进入',exact:true}).click();
    await expect(page).toHaveURL(/#\//);
    await page.goto(stage.url + '/#/agents/' + project_id + '/work?view=graph');
    const graph = page.locator('[data-slot="dispatch-graph"]');
    await expect(graph.locator('[data-node-kind="task"]')).toHaveCount(1);
    await expect(graph).toContainText('派发任务不在当前视图');
    await expect(graph.locator('path[data-edge-kind]')).toHaveCount(0);
    const toolbar = page.locator('[data-slot="v1-work-toolbar"]');
    await toolbar.getByRole('button',{name:'全部',exact:true}).click();
    const batch = graph.locator('[data-batch-toggle]');
    await expect(batch).toContainText('1 待核实');
    await expect(batch).toContainText('8 个子任务');
    for (const [width,height] of [[360,800],[390,844],[1440,900],[1920,1080]] as const) {
      await page.setViewportSize({width,height});
      await page.emulateMedia({colorScheme:width===390 || width===1920 ? 'dark':'light'});
      await expect(graph).toHaveAttribute('data-layout',width<600?'tree':'columns');
      await expect(graph.locator('.graph-owner')).toContainText('10 项任务');
      await expect(graph.locator('[data-node-kind="task"]')).toHaveCount(1);
      if (width >= 600) await expect(graph.locator('path[data-edge-kind]')).toHaveCount(2);
      await page.evaluate(() => document.fonts.ready.then(()=>undefined));
      await batch.scrollIntoViewIfNeeded();
      expect(await batch.evaluate(el => {
        const r = el.getBoundingClientRect();
        return r.height >= 40 && r.left >= 0 && r.right <= innerWidth &&
          el.contains(document.elementFromPoint(r.x+r.width/2, r.y+r.height/2));
      })).toBe(true);
      const shots = process.env.TYCHO_CONTEXT_SHOTS;
      if (shots) {
        mkdirSync(shots,{recursive:true});
        await page.screenshot({path:join(shots,'dispatch-scope-'+width+'.png'),animations:'disabled'});
      }
      await batch.click();
      await expect(graph.locator('[data-node-kind="task"]')).toHaveCount(10);
      await expect(graph.locator('.graph-owner')).toContainText('10 项任务');
      await expect(graph.locator('[data-node-id="leaf"]')).toContainText('核实执行现场');
      await batch.click();
      await expect(batch).toHaveAttribute('aria-expanded','false');
    }
    await toolbar.getByRole('button',{name:'未关闭',exact:true}).click();
    await toolbar.getByRole('tab',{name:'泳道时间线'}).click();
    await expect(page.locator('[data-lane-id="leaf"]')).toBeVisible();
    await toolbar.getByRole('tab',{name:'列表'}).click();
    await expect(page.locator('[data-slot="v1-work-row"]')).toHaveCount(1);
  } finally {
    const stopped = server.exitCode === null ? once(server,'exit') : undefined;
    server.stdin.end();
    await stopped;
  }
});
