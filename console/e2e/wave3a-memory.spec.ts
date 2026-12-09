// A private page is reachable only through the agent's grant. The global library and Git
// catalog stay independently navigable on the same Host, including a source's actual synced skill.
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, test } from '@playwright/test';
import type { ProjectKnowledgeAccess } from '../../shared/collaboration.ts';

const root = fileURLToPath(new URL('../..', import.meta.url));
const output = process.env.TYCHO_WAVE3A_SHOTS;

test('agent memory, global library and synced skill retain their own scopes', async ({ playwright }) => {
  const browser = await playwright.chromium.launch(process.platform === 'win32' && !process.env.CI ? { channel: 'msedge' } : {});
  const child = spawn(process.execPath, ['tests/console-stage.ts'], {
    cwd: root, env: { ...process.env, TYCHO_WAVE2_STAGE: '1', TYCHO_WAVE3A_STAGE: '1' }, stdio: ['pipe', 'pipe', 'inherit'],
  });
  try {
    let stage: { url: string; login: string; demo: { tyAgentId: string } } | undefined;
    for await (const line of createInterface({ input: child.stdout })) {
      if (line.startsWith('{')) { stage = JSON.parse(line); break; }
    }
    if (!stage) throw new Error('隔离服务未就绪');
    const page = await browser.newPage({ baseURL: stage.url, viewport: { width: 1440, height: 900 }, colorScheme: 'light', reducedMotion: 'reduce' });
    await page.goto(stage.login);
    await page.locator('#enter button').click();
    await page.waitForURL('**/#/dispatch');
    const project = stage.demo.tyAgentId;
    const access: ProjectKnowledgeAccess = await (await page.request.get('/api/projects/' + project + '/collaboration')).json();
    const vault = access.wiki_vaults.find(v => v.resident.some(p => p.title === '值班交接约定'))!;
    const note = vault.resident.find(p => p.title === '值班交接约定')!;
    expect(note.path).toMatch(/01M8X2HPR83N9RZW8BZAJ74EZ6\.md$/);
    expect(access.machines.length).toBeGreaterThanOrEqual(2);
    await page.goto('/#/agents/' + project + '/wiki?' + new URLSearchParams({ vault: vault.id, page: note.page_id }));
    const memory = page.locator('[data-wiki-mode="agent"]');
    await expect(memory.getByRole('heading', { name: note.title })).toBeVisible();
    await expect(memory).not.toContainText('01M8X2HPR83N9RZW8BZAJ74EZ6.md');
    await expect(memory).not.toContainText('别处的私人笔记');
    await expect(memory.getByRole('tab')).toHaveCount(0);
    await memory.getByRole('button', { name: 'Worker' }).click();
    const machine = access.machines[1]!;
    await Promise.all([
      page.waitForResponse(r => r.url().includes('role=worker&machine_id=' + encodeURIComponent(machine.id)) && r.ok()),
      memory.getByRole('combobox', { name: '目标机器' }).selectOption(machine.id),
    ]);
    await expect(memory).toContainText(/tokens/);
    await page.evaluate(() => document.fonts.ready);
    if (output) await page.screenshot({ path: join(output, 'w3a-agent-memory-clean-1440.png') });

    const frames: Buffer[] = [];
    const capture = async (height: number) => {
      if (output) frames.push(await page.screenshot({ clip: { x: 0, y: 0, width: 1440, height } }));
    };
    await memory.getByRole('link', { name: /到全局记忆库维护/ }).click();
    await expect(page.getByRole('tab', { name: '巡检与远端' })).toBeVisible();
    const vaultSelect = page.getByRole('combobox', { name: '切换记忆库' });
    expect(await vaultSelect.locator('option').count()).toBeGreaterThanOrEqual(2);
    await vaultSelect.selectOption(vault.id);
    await page.getByRole('button', { name: /值班交接约定/ }).click();
    await expect(page.getByRole('heading', { name: note.title })).toBeVisible();
    await capture(254);
    await page.getByRole('link', { name: '技能目录', exact: true }).click();
    await expect(page.getByRole('searchbox', { name: '搜索技能' })).toBeVisible();
    await page.getByRole('link', { name: 'Git 技能源', exact: true }).click();
    await expect(page.getByText('交付与值班手册', { exact: true })).toBeVisible();
    await page.getByRole('link', { name: 'handover', exact: true }).click();
    await expect(page.getByRole('heading', { name: '值班交接' })).toBeVisible();
    await capture(363);
    await expect(page.getByRole('article').getByRole('heading', {name:'值班交接'})).toBeVisible();
    await page.getByRole('link', { name: 'Git 技能源', exact: true }).click();
    await expect(page.getByRole('button', { name: '立即同步' })).toBeVisible();
    await capture(283);
    if (output) {
      const sheet = await browser.newPage({ viewport: { width: 1440, height: 900 } });
      await sheet.setContent('<style>body{margin:0}img{display:block}</style>' + frames.map(frame =>
        '<img alt="" src="data:image/png;base64,' + frame.toString('base64') + '">').join(''));
      await sheet.locator('img').evaluateAll(images => Promise.all(images.map(img => (img as HTMLImageElement).decode())));
      await sheet.screenshot({ path: join(output, 'w3a-skills-and-global-wiki-1440.png') });
    }
  } finally {
    await browser.close();
    if (child.exitCode === null) {
      const done = once(child, 'exit');
      child.stdin.end();
      await done;
    }
  }
});
