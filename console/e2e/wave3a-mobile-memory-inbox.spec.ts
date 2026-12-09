// Guards against narrow layouts hiding inbox scope or crowding out the Wiki reader.
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, test } from '@playwright/test';
import type { ProjectKnowledgeAccess } from '../../shared/collaboration.ts';

const root = fileURLToPath(new URL('../..', import.meta.url));

test('mobile Wiki dedicates the reading surface to the page and keeps directory state, inbox agent filter is reachable', async ({ playwright }) => {
  const browser = await playwright.chromium.launch(process.platform === 'win32' && !process.env.CI ? { channel: 'msedge' } : {});
  const child = spawn(process.execPath, ['tests/console-stage.ts'], {
    cwd: root, env: { ...process.env, TYCHO_WAVE2_STAGE: '1', TYCHO_WAVE3A_STAGE: '0' }, stdio: ['pipe', 'pipe', 'inherit'],
  });
  try {
    let stage: { url: string; login: string; project: string } | undefined;
    for await (const line of createInterface({ input: child.stdout })) {
      if (line.startsWith('{')) { stage = JSON.parse(line); break; }
    }
    if (!stage) throw new Error('隔离服务未就绪');
    const page = await browser.newPage({ baseURL: stage.url, viewport: { width: 390, height: 844 }, colorScheme: 'light', reducedMotion: 'reduce' });
    await page.goto(stage.login);
    await page.locator('#enter button').click();
    await page.waitForURL('**/#/dispatch');
    const project = stage.project;
    const access: ProjectKnowledgeAccess = await (await page.request.get('/api/projects/' + project + '/collaboration')).json();
    const vault = access.wiki_vaults.find(v => v.name === '试跑知识库')!;
    const note = { title: '值班交接约定', page_id: 'projects/' + project + '/handover' };
    const added = await page.request.post('/api/wiki/vaults/' + vault.id + '/pages', {
      headers: { Origin: stage.url },
      data: {
        path: note.page_id + '.md', rationale: '记下本周交班顺序',
        new_content: '# 值班交接约定\n\n交班前核对本轮交付、待确认通知与回退记录。接班人从线程继续跟进。\n\n## 每次交班\n\n1. 先核实上线窗口与负责人的可用时间。\n2. 把仍需人工核实的通知留在收件箱。\n3. 在线程附上本轮核验记录。',
      },
    });
    expect(added.ok(), await added.text()).toBe(true);
    await page.goto('/#/agents/' + project + '/wiki?' + new URLSearchParams({ vault: vault.id, page: note.page_id }));
    const memory = page.locator('[data-wiki-mode="agent"]');
    await expect(memory.getByRole('heading', { name: note.title })).toBeVisible();

    const directory = page.getByRole('button',{name:'页面目录'});
    await expect(memory.getByRole('searchbox')).not.toBeVisible();
    await expect(memory.getByRole('button',{name:'Worker'})).not.toBeVisible();
    const reader = await memory.locator('[data-slot="v1-wiki-reader"]').boundingBox();
    expect(reader!.width).toBeGreaterThanOrEqual(380);
    if (process.env.TYCHO_WAVE3A_SHOTS) {
      await page.evaluate(() => document.fonts.ready);
      await page.screenshot({ path: join(process.env.TYCHO_WAVE3A_SHOTS,'w3a-wiki-reader-390.png') });
    }
    const budget = memory.getByRole('button',{name:/上下文预算/});
    await budget.click();
    await expect(page.getByRole('dialog').getByRole('button',{name:'Worker'})).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(budget).toBeFocused();
    // A short landscape window makes this real seeded directory overflow.
    await page.setViewportSize({width:390,height:230});
    await directory.click();
    const drawer = page.getByRole('dialog');
    const scroll = drawer.locator('[data-slot="wiki-directory-scroll"]');
    const position = await scroll.evaluate(node => {
      node.scrollTop = node.scrollHeight;
      return node.scrollTop;
    });
    expect(position).toBeGreaterThan(0);
    await page.keyboard.press('Escape');
    await directory.click();
    expect(await scroll.evaluate(node => node.scrollTop)).toBe(position);
    await page.setViewportSize({width:390,height:844});
    await drawer.getByRole('searchbox').fill('值班');
    await drawer.getByRole('button',{name:/值班交接约定/}).click();
    await expect(drawer).toHaveCount(0);
    await directory.click();
    await expect(drawer.getByRole('searchbox')).toHaveValue('值班');
    await page.keyboard.press('Escape');
    await expect(directory).toBeFocused();
    for (const width of [360, 390]) {
      await page.setViewportSize({ width, height: 844 });
      await page.goto('/#/system/settings');
      await expect(page.getByRole('combobox', { name: '系统管理分区' })).toBeInViewport({ ratio: 1 });
      await page.getByRole('searchbox').fill('router.materialKb');
      await page.locator('[data-slot="v1-system-settings"] button[aria-expanded=false]').click();
      await expect(page.locator('[id="setting-router.materialKb"] input')).toBeVisible();
      if (width === 360 && process.env.TYCHO_WAVE2B_SHOTS) {
        await page.screenshot({ animations: 'disabled', path: join(process.env.TYCHO_WAVE2B_SHOTS, '03-system-360.png') });
      }
      await page.goto('/#/inbox');
      const filters = page.getByRole('tablist', { name: '收件箱' });
      await expect(filters.getByRole('tab').first()).toBeInViewport({ ratio: 1 });
      await expect(filters.getByRole('tab').nth(1)).toBeInViewport({ ratio: 1 });
      await page.getByRole('button', { name: '筛选收件箱' }).click();
      await expect(page.getByRole('combobox', { name: '按智能体筛选收件箱' })).toBeInViewport({ ratio: 1 });
      if (width === 360 && process.env.TYCHO_WAVE2B_SHOTS) {
        await page.screenshot({ animations: 'disabled', path: join(process.env.TYCHO_WAVE2B_SHOTS, '04-inbox-360.png') });
      }
      await page.keyboard.press('Escape');
    }
    await page.getByRole('button', { name: '筛选收件箱' }).click();
    const agent = page.getByRole('combobox',{name:'按智能体筛选收件箱'});
    await expect(agent).toBeInViewport();
    await agent.selectOption(project);
    await expect(page).toHaveURL(new RegExp('agent='+project));
  } finally {
    await browser.close();
    if (child.exitCode === null) {
      const done = once(child, 'exit');
      child.stdin.end();
      await done;
    }
  }
});
