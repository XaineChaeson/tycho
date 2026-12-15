// A capacity report can change while the user reads the original task.
// Navigation and drafting must recheck registration and never launch work.
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { expect, test } from '@playwright/test';

test('output wait links the pinned repository to its machine and drafts only for the same task', async ({browser}) => {
  const server = spawn(process.execPath, ['tests/console-stage.ts'], {
    cwd: fileURLToPath(new URL('../..', import.meta.url)),
    env: {...process.env, TYCHO_WAVE2_STAGE:'1', TYCHO_WAIT_STAGE:'1'}, stdio:['pipe','pipe','inherit'],
  });
  try {
    let stage: {url:string; login:string; wave2:{chatId:string; cardId:string}} | undefined;
    for await (const line of createInterface({input:server.stdout})) {
      if (line.startsWith('{')) { stage = JSON.parse(line); break; }
    }
    if (!stage) throw new Error('Missing isolated stage');
    const {chatId,cardId} = stage.wave2;
    const page = await browser.newPage({baseURL:stage.url, viewport:{width:1440,height:900}, reducedMotion:'reduce'});
    const id = 'LAB-QA-NODEWEST';
    const longName = '北区合成节点·数据归档校验与任务交接长名称测试·ArchiveReplicaWest';
    const reads = {machines:0, list:0, detail:0, writes:0};
    let mode = 'blocked';
    page.on('request', req => {
      if (req.method() !== 'GET' && /\/api\/(tasks|machines|projects)(\/|$)/.test(req.url())) reads.writes++;
    });
    await page.route('**/api/machines', async route => {
      reads.machines++;
      const response = await route.fetch(), data = await response.json();
      data.machines = [{id, host:id, uid:mode === 'replaced' ? 'new' : 'original', note:null, logins:[], active_runs:0,
        node:{connected:true, ephemeral:false, reported_runs:0, reported_unknown:0, bounded_output:1,
          output:{capacity:{limit_bytes:100, used_bytes:65, reserved_bytes:30, free_bytes:5, external_bytes:0, available_runs:0}}}}];
      data.machines.push({...data.machines[0], id:longName, host:longName, uid:'long-node'});
      await route.fulfill({response,json:data});
    });
    const fields = () => ({
      state:mode === 'running' ? 'running' : 'queued', reason:null, wake_at:null, machine_id:id, login_id:null,
      source:{source_id:'fixture', pinned:{kind:'repo',url:'https://example.com/repo.git'}}, source_state:'current',
      output_target:'fixed', output_restricted:false, resumable:false, latest_run:null, run_spans:[],
      waiting:mode === 'running' ? null : {full:[],rest:null,no_machine:[],output_waiting:[id]},
    });
    await page.route('**/api/tasks?top=1', async route => {
      reads.list++;
      const response = await route.fetch(), data = await response.json();
      const original = data.tasks.find((t:{id:string})=>t.id === cardId);
      Object.assign(original, fields(), {summary:{leaf:true,dot:fields().state}});
      if (mode === 'blocked') data.tasks.push({...original, id:'long-node-task', title:'复查归档', machine_id:longName,
        waiting:{...original.waiting, output_waiting:[longName]}});
      await route.fulfill({response,json:data});
    });
    await page.route('**/api/tasks/'+cardId, async route => {
      reads.detail++;
      const response = await route.fetch(), data = await response.json();
      Object.assign(data.task, fields());
      await route.fulfill({response,json:data});
    });
    await page.goto(stage.login);
    await page.getByRole('button',{name:'进入'}).click();
    await expect(page.getByRole('heading',{name:'派发态势',exact:true})).toBeVisible();
    const chat = '/#/agents/'+chatId+'/chat';
    await page.goto(chat);
    const open = page.locator('[data-task-open="'+cardId+'"]');
    const row = page.locator('[data-slot=v1-companion-work-item]').filter({has:open});
    const receipt = page.locator('[data-slot=v1-chat-receipt-cards]').filter({has:open});
    await expect(row).toContainText('待传输出容量受限');
    await expect(row).toContainText('已固定');
    await expect(row).toContainText('不足一轮');
    await expect(receipt).toContainText('待传输出容量受限');
    await expect(row).not.toContainText(/升级|磁盘满|并发上限/);
    await page.setViewportSize({width:1920,height:1080});
    const longLink = page.getByRole('link',{name:/ArchiveReplicaWest/});
    await expect(longLink).toBeVisible();
    await page.evaluate(() => document.fonts.ready);
    // Count lines of the action itself, regardless of how the name wraps.
    const layout = await longLink.evaluate(link => {
      const walker = document.createTreeWalker(link, NodeFilter.SHOW_TEXT);
      const lines = new Set<number>();
      for (let node = walker.nextNode(); node; node = walker.nextNode()) {
        const start = node.textContent?.indexOf('查看机器') ?? -1;
        if (start < 0) continue;
        const range = document.createRange();
        range.setStart(node, start);
        range.setEnd(node, start + 4);
        for (const rect of range.getClientRects()) lines.add(Math.round(rect.top));
      }
      return {lines:lines.size, fits:link.scrollWidth <= link.clientWidth + 1, height:link.getBoundingClientRect().height};
    });
    expect(layout.lines).toBe(1);
    expect(layout.fits).toBe(true);
    expect(layout.height).toBeGreaterThanOrEqual(24);
    await page.setViewportSize({width:1440,height:900});
    expect(reads.detail).toBe(0);
    console.log('output wait before opening', reads);
    await row.locator('[data-task-open]').press('Enter');
    const detail = page.locator('[data-slot=v1-work-inspector]');
    await detail.getByRole('link',{name:/LAB-QA-NODEWEST/}).click();
    await expect(page.locator('[data-link-target]')).toHaveAttribute('data-machine-id',id);
    await expect(page.locator('[data-slot=node-version-destination]')).toHaveCount(0);
    await page.goto(chat);
    const draft = row.getByRole('button',{name:'拟取消固定请求'});
    const input = page.locator('[data-slot=v1-chat-composer] textarea');
    await expect(draft).toBeVisible();
    mode = 'replaced';
    await draft.click();
    await expect(row).toContainText('任务或权限已变');
    await expect(input).toHaveValue('');
    mode = 'blocked';
    await page.reload();
    await draft.click();
    await expect(input).toHaveValue(/仍固定在 LAB-QA-NODEWEST.*不要新建任务或重复启动/);
    await expect(input).toBeFocused();
    mode = 'running';
    await page.reload();
    await expect(row).toContainText('执行中');
    await expect(receipt).toContainText('执行中');
    await expect(page.locator('[data-slot=output-options]')).toHaveCount(0);
    expect(reads.writes).toBe(0);
    console.log('output wait through recovery', reads);
    await page.close();
  } finally {
    server.stdin.end();
    if (server.exitCode === null) await once(server,'exit');
  }
});
