// Guard real Host perspective changes, exact prompt copying, saved directory grants, and responsive workspaces.
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { expect, test, type Locator, type Page } from '@playwright/test';
import axe from 'axe-core';
import type { ProjectKnowledgeAccess } from '../../shared/collaboration.ts';

const repo = fileURLToPath(new URL('../..', import.meta.url));
const sizes = [{ width: 1920, height: 1080 }, { width: 1440, height: 900 }, { width: 390, height: 844 }];
const shots = process.env.TYCHO_CONTEXT_SHOTS;
const opaqueId = /\b01[0-9A-HJKMNP-TV-Z]{24}\b/;
interface Stage { url: string; login: string; demo: { tyAgentId: string; tyFrontendLeadId: string } }

async function inspectLayout(page: Page, panel: Locator, surface: string) {
  const old = page.viewportSize()!;
  for (const size of sizes) {
    await page.setViewportSize(size);
    for (const theme of ['light', 'dark'] as const) {
      await page.emulateMedia({ colorScheme: theme });
      await page.evaluate(() => document.fonts.ready.then(() => undefined));
      await expect(panel).toBeVisible();
      expect(await panel.innerText()).not.toMatch(opaqueId);
      const overflowing = await panel.evaluate(node => ({
        root: document.documentElement.scrollWidth > innerWidth,
        panel: node.scrollWidth > node.clientWidth + 1,
      }));
      expect(overflowing, surface + ' at ' + size.width).toEqual({ root: false, panel: false });
      const box = (await panel.boundingBox())!;
      const main = (await page.getByRole('main').boundingBox())!;
      expect(box.width).toBeGreaterThan(main.width * 0.82);
      if (surface === 'inspector' && size.width >= 1440) {
        const system = (await panel.getByRole('heading', { name: '系统提示与角色约束' }).boundingBox())!;
        const skills = (await panel.getByRole('heading', { name: '技能如何交付' }).boundingBox())!;
        expect(skills.y).toBeGreaterThanOrEqual(system.y + system.height);
        expect(Math.abs(skills.x - system.x)).toBeLessThanOrEqual(4);
      }
      if (surface === 'wiki-access') {
        const vaultPicker = (await page.getByRole('combobox', { name: '切换记忆库' }).boundingBox())!;
        const tabs = (await page.getByRole('tablist', { name: '记忆库工作区标签' }).boundingBox())!;
        expect(vaultPicker.y + vaultPicker.height).toBeLessThanOrEqual(tabs.y + 1);
        if (size.width >= 1440) {
          const [agents, tree, preview] = await Promise.all(['智能体授权清单','共享目录授权','生效预览'].map(name =>
            panel.getByRole('region', { name, exact: true }).boundingBox()));
          expect(agents!.x + agents!.width).toBeLessThanOrEqual(tree!.x);
          expect(tree!.x + tree!.width).toBeLessThanOrEqual(preview!.x);
        }
      }
      await page.evaluate(axe.source);
      const failures = await panel.evaluate(async node => {
        const checker: typeof axe = Reflect.get(window, 'axe');
        const { violations } = await checker.run(node, { runOnly: { type: 'tag', values: ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa'] } });
        return violations.map(v => ({ rule: v.id, targets: v.nodes.map(n => n.target) }));
      });
      expect(failures, surface + ' ' + theme + ' ' + size.width).toEqual([]);
      if (shots) await page.screenshot({ path: join(shots, surface + '-' + size.width + '-' + theme + '.png'), animations: 'disabled' });
    }
  }
  await page.setViewportSize(old);
  await page.emulateMedia({ colorScheme: 'light' });
}

test('inspect the assembled prompt and persist shared-directory grants on an isolated Host', async ({ playwright }) => {
  test.setTimeout(240_000);
  const browser = await playwright.chromium.launch();
  const service = spawn(process.execPath, ['tests/console-stage.ts'], { cwd: repo, stdio: ['pipe', 'pipe', 'inherit'],
    env: { ...process.env, TYCHO_WAVE2_STAGE: '1', TYCHO_WAVE3A_STAGE: '1', TYCHO_WIDE_STAGE: '1' } });
  try {
    let stage: Stage | undefined;
    for await (const line of createInterface({ input: service.stdout })) {
      if (line.startsWith('{')) { stage = JSON.parse(line); break; }
    }
    if (!stage) throw new Error('隔离服务未就绪');
    const context = await browser.newContext({ baseURL: stage.url, viewport: sizes[1], colorScheme: 'light', reducedMotion: 'reduce' });
    await context.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: stage.url });
    const page = await context.newPage();
    const errors: string[] = [];
    page.on('pageerror', error => errors.push(error.message));
    await page.goto(stage.login);
    await page.locator('#enter button').click();
    await page.waitForURL('**/#/dispatch');
    const project = stage.demo.tyAgentId;
    const knowledge: ProjectKnowledgeAccess = await (await page.request.get('/api/projects/' + project + '/collaboration')).json();
    const vault = knowledge.wiki_vaults.find(v => v.resident.some(p => p.title === '值班交接约定'))!;
    const memory = page.locator('[data-wiki-mode="agent"]');
    const previewPath = '/api/projects/' + project + '/context-preview';
    await page.goto('/#/agents/' + project + '/wiki');
    await expect(memory.getByRole('button', { name: '完整组装 Prompt 原文' })).toBeVisible();
    await inspectLayout(page, memory, 'inspector');
    const resident = memory.getByRole('link', { name: '值班交接约定', exact: true });
    await expect(resident).toHaveAttribute('href', /commit=[a-f0-9]{40}/);
    await resident.click();
    await expect(memory.getByRole('heading', { name: '值班交接约定' })).toBeVisible();
    await page.goBack();
    await expect(memory.getByRole('button', { name: '总负责人' })).toBeVisible();
    await memory.getByRole('button', { name: '分管', exact: true }).click();
    await memory.getByRole('combobox', { name: '分管', exact: true }).selectOption(stage.demo.tyFrontendLeadId);
    await expect(memory).toContainText('前端架构');
    await memory.getByRole('button', { name: 'Worker' }).click();
    await memory.getByRole('combobox', { name: '任务归属' }).selectOption(stage.demo.tyFrontendLeadId);
    const machine = knowledge.machines[1]!;
    await memory.getByRole('combobox', { name: '目标机器' }).selectOption(machine.id);
    const pick = memory.getByRole('combobox', { name: '执行器' });
    const [reply] = await Promise.all([
      page.waitForResponse(r => {
        const url = new URL(r.url());
        return url.pathname === previewPath && url.searchParams.get('role') === 'worker'
          && url.searchParams.get('lead_id') === stage.demo.tyFrontendLeadId && url.searchParams.get('machine_id') === machine.id && url.searchParams.get('executor') === 'dsh' && r.ok();
      }),
      pick.selectOption('dsh'),
    ]);
    await expect(memory).toContainText('未安排 Wiki 工具');
    const actual: { assembled_prompt_preview: string } = await reply.json();
    await expect(memory.getByRole('button', { name: '完整组装 Prompt 原文' })).toBeVisible();
    if (shots) await page.screenshot({ path: join(shots, 'worker-1440-light.png'), animations: 'disabled' });
    await memory.getByRole('button', { name: '完整组装 Prompt 原文' }).click();
    const raw = page.getByRole('dialog', { name: '完整组装 Prompt 原文' });
    expect(await raw.innerText()).not.toMatch(opaqueId);
    if (shots) await page.screenshot({ path: join(shots, 'assembled-prompt-1440-light.png'), animations: 'disabled' });
    await raw.getByRole('searchbox', { name: '搜索原文' }).fill('brief.md');
    await expect(raw.locator('mark').first()).toContainText(/brief\.md/i);
    await raw.getByRole('button', { name: '复制原文' }).click();
    // Windows' native text clipboard represents line breaks as CRLF.
    const expectedText = process.platform === 'win32' ? actual.assembled_prompt_preview.replace(/\r?\n/g, '\r\n') : actual.assembled_prompt_preview;
    const digest = (text: string) => createHash('sha256').update(text).digest('hex');
    await expect.poll(async () => digest(await page.evaluate(() => navigator.clipboard.readText()))).toBe(digest(expectedText));
    await page.keyboard.press('Escape');
    await expect(raw).toHaveCount(0);
    const note = vault.resident.find(p => p.title === '值班交接约定')!;
    await page.goto('/#/agents/' + project + '/wiki?' + new URLSearchParams({ vault: vault.id, page: note.page_id }));
    await memory.getByRole('button', { name: '编辑私有页' }).click();
    const editor = page.getByRole('dialog', { name: '编辑私有页' });
    const body = editor.getByRole('textbox', { name: '页面正文' });
    const addition = '下一班交接时核对维护记录。';
    await body.fill(await body.inputValue() + '\n\n' + addition);
    await editor.getByRole('button', { name: '保存', exact: true }).click();
    await expect(editor).toHaveCount(0);
    await expect(memory.getByText(addition, { exact: true })).toBeVisible();
    const vaultPath = '/api/wiki/vaults/' + vault.id;
    const added = await page.request.post(vaultPath + '/pages', { headers: { Origin: stage.url }, data: {
      path: 'operations/windows/main.md', rationale: '登记维护窗口',
      new_content: '---\ntitle: 维护窗口\nowner: owner\nscope: operations\nloading: resident\n---\n# 维护窗口\n\n执行变更前确认当前的维护窗口。',
    } });
    expect(added.ok(), await added.text()).toBe(true);
    await page.goto('/#/wiki?' + new URLSearchParams({ tab: 'access', vault: vault.id }));
    const access = page.locator('[data-slot="v1-wiki-access"]');
    const agent = access.getByRole('button').filter({ has: page.getByText('ty', { exact: true }) });
    await agent.click();
    const tree = access.getByRole('region', { name: '共享目录授权' });
    const row = tree.getByRole('group', { name: 'operations/', exact: true });
    const control = (name: string) => row.getByRole('radio', { name, exact: true });
    await expect(control('无权限')).toBeChecked();
    await control('只读').check();
    await expect(control('只读')).toBeChecked();
    await control('无权限').check();
    await expect(control('无权限')).toBeChecked();
    await control('可读写').check();
    const preview = access.getByRole('region', { name: '生效预览' });
    await expect(preview).toContainText('operations/');
    await access.getByRole('button', { name: '重置', exact: true }).click();
    await expect(control('无权限')).toBeChecked();
    await control('可读写').check();
    const [saved] = await Promise.all([
      page.waitForResponse(r => new URL(r.url()).pathname === vaultPath + '/grants' && r.request().method() === 'POST'),
      access.getByRole('button', { name: '保存授权', exact: true }).click(),
    ]);
    expect(saved.ok()).toBe(true);
    await page.reload();
    await agent.click();
    await expect(control('可读写')).toBeChecked();
    const persisted: ProjectKnowledgeAccess = await (await page.request.get('/api/projects/' + project + '/collaboration')).json();
    const granted = persisted.wiki_vaults.find(v => v.id === vault.id)!;
    expect(granted.effective_path_prefixes).toContain('operations/');
    expect(granted.write_path_prefixes).toContain('operations/');
    await row.getByRole('button', { name: /展开/ }).click();
    await expect(access.getByRole('group', { name: 'operations/windows/', exact: true })).toBeVisible();
    await tree.getByRole('searchbox', { name: '搜索共享目录' }).fill('windows');
    await expect(tree.getByRole('group', { name: 'playbooks/', exact: true })).toHaveCount(0);
    await tree.getByRole('searchbox', { name: '搜索共享目录' }).fill('');
    await inspectLayout(page, access, 'wiki-access');
    const defaults = access.locator('details').filter({ has: page.locator('summary').filter({ hasText: '默认可读范围' }) });
    await defaults.locator(':scope > summary').click();
    await defaults.getByRole('group', { name: 'operations/', exact: true }).getByRole('radio', { name: '只读' }).check();
    const [policy] = await Promise.all([
      page.waitForResponse(r => new URL(r.url()).pathname === vaultPath && r.request().method() === 'PATCH'),
      access.getByRole('button', { name: '保存默认策略' }).click(),
    ]);
    expect(policy.ok()).toBe(true);
    await page.reload();
    await agent.click();
    await expect(control('无权限')).toBeDisabled();
    await access.getByRole('button', { name: '移除显式授权' }).click();
    const [removed] = await Promise.all([
      page.waitForResponse(r => r.request().method() === 'DELETE' && new URL(r.url()).pathname === vaultPath + '/grants/' + project),
      page.getByRole('dialog').getByRole('button', { name: '确认撤销' }).click(),
    ]);
    expect(removed.ok()).toBe(true);
    await expect(control('只读')).toBeChecked();
    await access.getByRole('button', { name: '新增显式授权' }).click();
    await access.getByRole('button', { name: '保存授权', exact: true }).click();
    await expect(access.getByRole('button', { name: '移除显式授权' })).toBeVisible();
    expect(errors).toEqual([]);
  } finally {
    await browser.close();
    if (service.exitCode === null) {
      const ended = once(service, 'exit');
      service.stdin.end();
      await ended;
    }
  }
});
