// Covers anchored pagination, actual pointer drops and stale bindings through both settings forms.
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { expect, test } from '@playwright/test';

test('read earlier messages, organize agents and repair unavailable logins', async ({page}) => {
  const host = spawn(process.execPath, ['console/e2e/chat-history-stage.mjs'], {
    cwd:fileURLToPath(new URL('../..', import.meta.url)), stdio:['pipe','pipe','inherit'],
  });
  const closed = once(host, 'close');
  const shot = async (name: string) => {
    if (!process.env.TYCHO_UX_SHOTS) return;
    await page.evaluate(() => document.fonts.ready);
    await page.screenshot({path:join(process.env.TYCHO_UX_SHOTS, name + '-1440.png'), animations:'disabled'});
  };
  try {
    let stage: {team:string; other:string; research:string; first:string; url:string; login:string} | undefined;
    for await (const line of createInterface({input:host.stdout})) {
      if (line.startsWith('{')) { stage = JSON.parse(line); break; }
    }
    if (!stage) throw new Error('Fixture failed to start');
    const {team, other, research, first, url, login} = stage;
    await page.setViewportSize({width:1440,height:900});
    await page.addInitScript(() => {
      const NativeSource = window.EventSource;
      window.EventSource = class extends NativeSource {
        constructor(url: string | URL, init?: EventSourceInit) {
          super(url, init);
          window.addEventListener('break-test-stream', () => {
            this.close();
            this.dispatchEvent(new Event('error'));
          }, {once:true});
        }
      };
    });
    await page.goto(url + login);
    await page.getByRole('button', {name:'进入', exact:true}).click();
    await page.goto(url + '/#/agents/' + team + '/chat');
    const scroller = page.locator('[data-slot="v1-chat-transcript-frame"] [data-scroll]');
    const earlier = page.getByRole('button', {name:'加载更早消息'});
    const text = (topic:string, index:number) => page.getByText(topic + '记录 ' + index + ' · 核对本轮控制台验收结果', {exact:true});
    for (const topic of ['上线','交接']) {
      if (topic === '交接') await page.goto(url + '/#/agents/'+team+'/chat?segment='+first);
      await expect(text(topic,60)).toBeVisible();
      await expect(text(topic,1)).toHaveCount(0);
      await scroller.focus();
      await page.keyboard.press('Home');
      // The button can enter the viewport before the native Home scroll finishes.
      await expect.poll(() => scroller.evaluate(box => box.scrollTop)).toBe(0);
      await expect(earlier).toBeInViewport();
      const anchor = text(topic,11);
      if (topic === '上线') await shot('v141-chat-load-earlier');
      const y = (await anchor.boundingBox())!.y;
      if (topic === '上线') await earlier.click();
      else await scroller.dispatchEvent('wheel', {deltaY:-80});
      await expect(text(topic,1)).toBeAttached();
      await expect.poll(async () => Math.abs((await anchor.boundingBox())!.y - y)).toBeLessThan(2);
      await expect(earlier).toHaveCount(0);
      if (topic === '上线') {
        const refresh = page.waitForResponse(response => {
          const path = new URL(response.url());
          return path.pathname === '/api/messages' && path.searchParams.has('segment') && !path.searchParams.has('before');
        });
        await page.evaluate(() => window.dispatchEvent(new Event('break-test-stream')));
        await (await refresh).finished();
        await expect(text(topic,1)).toBeAttached();
        await expect(earlier).toHaveCount(0);
      }
    }

    const nav = page.getByRole('navigation', {name:'智能体',exact:true});
    const newGroup = nav.getByRole('button', {name:'新建分组'});
    await expect(newGroup).toHaveCSS('opacity', '1');
    const row = (id:string) => nav.locator('[data-sidebar-agent="' + id + '"]');
    const title = (id:string) => row(id).locator('[data-v1-nav-row="agent"]');
    await expect(row(team)).toHaveAttribute('data-expanded','true');
    const order = () => nav.locator('[data-sidebar-agent]').evaluateAll(nodes => nodes.map(n => n.getAttribute('data-sidebar-agent')));
    await expect.poll(order).toEqual([other, team, research]);
    await title(other).dragTo(title(team), {targetPosition:{x:32,y:3}});
    await expect.poll(order).toEqual([team, other, research]);
    await title(research).dragTo(title(team), {targetPosition:{x:32,y:23}});
    await expect.poll(order).toEqual([team, research, other]);
    await newGroup.click();
    const dialog = page.getByRole('dialog');
    await dialog.getByLabel('分组名称').fill('交付');
    await dialog.getByRole('button',{name:'创建分组'}).click();
    const group = nav.locator('[data-sidebar-group="交付"]');
    await title(team).dragTo(group.locator('[data-group-toggle]'));
    await expect(group.locator('[data-sidebar-agent]')).toHaveCount(1);
    const from = (await title(other).boundingBox())!;
    const into = (await group.locator('[id^="v1-sidebar-group"]').boundingBox())!;
    await page.mouse.move(from.x + 30, from.y + 10);
    await page.mouse.down();
    await page.mouse.move(into.x + 2, into.y + 10, {steps:12});
    await page.mouse.move(into.x + 3, into.y + 11);
    await expect(group).toHaveAttribute('data-drop-position','inside');
    await shot('v141-sidebar-dnd-groups');
    await page.mouse.up();
    await expect(group.locator('[data-sidebar-agent]')).toHaveCount(2);
    // Drop into the ungrouped section outside its remaining agent row.
    await title(other).hover();
    await page.mouse.down();
    await page.mouse.move(into.x + 20, into.y + 4, {steps:8});
    const ungrouped = nav.locator('[data-sidebar-section="uncategorized"]');
    await ungrouped.hover({position:{x:15, y:5}});
    await page.mouse.up();
    await expect(ungrouped.locator('[data-sidebar-agent="' + other + '"]')).toBeVisible();

    await page.goto(url + '/#/agents/' + team + '/settings?section=runtime');
    const field = page.locator('#v1-agent-router-account');
    await expect(field).toHaveValue('build-station/gemini');
    await expect(field.locator('option:checked')).toContainText('已失效');
    await field.scrollIntoViewIfNeeded();
    await shot('v141-stale-router-account-warning');
    await page.getByRole('link',{name:/分管与协作/}).click();
    await page.getByRole('button',{name:'编辑验收分管'}).click();
    await expect(dialog.locator('option:checked').filter({hasText:'已失效'})).toHaveCount(1);
    await dialog.getByRole('button',{name:'恢复继承'}).click();
    await expect(dialog.getByRole('combobox',{name:'负责人登录'})).toHaveValue('');
  } finally { host.stdin.end(); await closed; }
});
