import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { chromium } from 'playwright-core'
import { createHost } from '../src/cli/main.ts'
import type { Emit, Input } from '../src/contracts/native.ts'
import { selectSkills, update as updateSkillSource, type Source as SkillSource } from '../src/modules/skills/index.ts'
import { command as gitCmd } from '../src/modules/wiki/git.ts'
import { ensureDefaultVault, tool as wikiTool } from '../src/modules/wiki/index.ts'
import { AgentNode } from '../src/node/node.ts'
import { candidateAssets, pickSelect } from './rig.ts'

const executablePath = process.env.TYCHO_BROWSER

async function makeMockCodexCli(dir: string, skillPath: string): Promise<string> {
  const jsPath = join(dir, 'mock-codex-p14.cjs')
  const script = `
const rl = require('node:readline').createInterface({ input: process.stdin });
rl.on('close', () => process.exit(0));
const send = (m) => console.log(JSON.stringify(m));
const args = process.argv.slice(2);
if (args.includes('--version')) { console.log('codex-cli 0.180.0'); process.exit(0); }

rl.on('line', (line) => {
  if (!line.trim()) return;
  const m = JSON.parse(line);
  if (m.id == null) return;
  if (m.method === 'initialize') return send({ id: m.id, result: {} });
  if (m.method === 'model/list') {
    return send({ id: m.id, result: { data: [{ model: 'gpt-5.5', displayName: 'GPT-5.5', isDefault: true, defaultReasoningEffort: 'medium', supportedReasoningEfforts: ['low', 'medium', 'high'] }] } });
  }
  if (m.method === 'skills/list') {
    return send({
      id: m.id,
      result: {
        data: [{
          cwd: m.params?.cwds?.[0] || '',
          skills: [{ name: 'lint-fix', description: 'Run automated lint checks', path: ${JSON.stringify(skillPath)}, scope: 'user', enabled: true }],
          errors: [],
        }],
      },
    });
  }
  if (m.method === 'collaborationMode/list') {
    return send({
      id: m.id,
      result: {
        data: [
          { name: 'Plan', mode: 'plan', model: 'gpt-5.5', reasoning_effort: 'medium' },
          { name: 'Default', mode: 'default', model: 'gpt-5.5', reasoning_effort: 'medium' },
        ],
      },
    });
  }
  if (m.method === 'thread/fork') {
    return send({ id: m.id, result: { thread: { id: 'th-sideq-fork-1' }, model: m.params?.model || 'gpt-5.5' } });
  }
  if (m.method === 'thread/start') {
    return send({ id: m.id, result: { thread: { id: 'th-sideq-start-1' }, model: m.params?.model || 'gpt-5.5' } });
  }
  if (m.method === 'turn/start') {
    const tid = 'turn-sq-1';
    send({ id: m.id, result: { turn: { id: tid, status: 'inProgress' } } });
    send({
      method: 'item/completed',
      params: { threadId: m.params.threadId, turnId: tid, item: { id: 'a-sq', type: 'agentMessage', text: '**Side answer**: buffer is pooled.' } },
    });
    send({ method: 'turn/completed', params: { threadId: m.params.threadId, turn: { id: tid, status: 'completed', items: [] } } });
    return;
  }
  if (m.method === 'thread/unsubscribe') {
    return send({ id: m.id, result: { status: 'unsubscribed' } });
  }
  send({ id: m.id, error: { code: -32601, message: 'unknown ' + m.method } });
});
`
  await writeFile(jsPath, script, 'utf8')
  const wrapper = process.platform === 'win32' ? join(dir, 'codex-p14.cmd') : join(dir, 'codex-p14.sh')
  await writeFile(
    wrapper,
    process.platform === 'win32'
      ? `@echo off\r\n"${process.execPath}" "${jsPath}" %*\r\n`
      : `#!/bin/sh\nexec "${process.execPath}" "${jsPath}" "$@"\n`,
    { mode: 0o755 },
  )
  return wrapper
}

test(
  'P14 web E2E: CommandPopover / & $, Quote & /btw SideQuestion, self-service Webhooks, Skills Inspector, 3-Pane Wiki & upgraded Settings',
  {
    skip: executablePath ? false : 'Set TYCHO_BROWSER to Chromium/Edge binary',
    timeout: 90000,
  },
  async (t) => {
    const data = await mkdtemp(join(tmpdir(), 'tycho-p14-web-e2e-'))
    const cleanup: (() => Promise<void>)[] = []
    t.after(async () => {
      for (const close of cleanup.reverse()) await close().catch(() => {})
      await rm(data, { recursive: true, force: true, maxRetries: 6 })
    })

    const ws = join(data, 'workspace')
    await mkdir(ws, { recursive: true })
    const skillPath = join(ws, '.agents', 'skills', 'lint-fix', 'SKILL.md')
    const mockCodexBin = await makeMockCodexCli(data, skillPath)

    const secret = randomUUID()
    const nodeSecret = randomUUID()
    const host = createHost({
      data: join(data, 'host'),
      secret,
      nodes: { local: nodeSecret },
      assets: await candidateAssets(),
    })
    const url = await host.listen()
    cleanup.push(() => {
      host.server.closeAllConnections()
      return host.close()
    })

    const sent: Input[] = []
    let emit!: Emit
    const node = new AgentNode({
      data: join(data, 'node'),
      id: 'local',
      name: '工作站甲',
      folders: [ws],
      url,
      secret: nodeSecret,
      drivers: [
        {
          id: 'codex',
          adapter: 'codex',
          command: mockCodexBin,
          label: 'Codex',
          version: '0.180.0',
          login: true,
          account: 'dev@example.com',
          plan: 'plus',
          usage: { rateLimits: { limitId: 'codex', limitName: 'Codex', primary: { usedPercent: 25, windowDurationMins: 300 } } },
          controls: [
            { id: 'model', label: 'Model', category: 'model', options: [{ id: 'gpt-5.5', label: 'GPT-5.5' }] },
            { id: 'effort', label: 'Reasoning effort', category: 'effort', options: [{ id: 'medium', label: 'Medium' }] },
          ],
          open: async (cfg, output) => {
            emit = output
            emit({ type: 'thread', thread: cfg.thread || `th-${randomUUID()}` })
            return {
              async send(input: Input) {
                sent.push(input)
                const idx = sent.length
                emit({ type: 'ack', id: input.id })
                emit({ type: 'start', id: input.id, turn: input.id })
                emit({ type: 'answer', id: input.id, turn: input.id, text: `主回复正文 ${idx}` })
                emit({
                  type: 'end',
                  id: input.id,
                  turn: input.id,
                  state: 'completed',
                  detail: { usage: { input: 1200, output: 450, cached: 300, cost: 0.0125 }, durationMs: 850 },
                })
              },
              async close() {},
            }
          },
        },
      ],
    }).start()
    cleanup.push(() => node.close())

    for (let i = 0; i < 200; i++) {
      if (host.hub.live.has('local')) break
      await new Promise((r) => setTimeout(r, 20))
    }
    assert.ok(host.hub.live.has('local'))

    const mainProj = host.hub.project({ name: 'P14主项目', node: 'local', driver: 'codex', cwd: ws })
    const zeroProj = host.hub.project({ name: 'ZeroTopicAlerts', node: 'local', driver: 'codex', cwd: ws })
    const mainTopic = host.hub.topic({ project: mainProj.id, name: '主对话', node: 'local', driver: 'codex', cwd: ws, thread: 'th-p14-main' })
    assert.equal(host.store.listTopics(zeroProj.id).length, 0)

    // Seed real Git Skill repository with v1 grant + v2 upstream update for Inspector & @codemirror/merge Diff
    const skillUpstream = join(data, 'host', 'skill-upstream')
    const guideDir = join(skillUpstream, 'skills', 'code-guide')
    await mkdir(join(guideDir, 'references'), { recursive: true })
    await gitCmd(skillUpstream, ['init', '--template=', '-b', 'main'])
    await writeFile(
      join(guideDir, 'SKILL.md'),
      '---\nname: Guide Skill\ndescription: Helps inspect architecture\nlicense: MIT\n---\n# Guide V1\n\nInitial checklist.\n',
    )
    await writeFile(join(guideDir, 'references', 'ref.md'), 'Reference V1\n')
    await gitCmd(skillUpstream, ['add', '--', 'skills'])
    await gitCmd(skillUpstream, ['commit', '-qm', 'v1'])
    const srcV1 = (await updateSkillSource(host.store, {
      action: 'register', name: 'TeamKit', remote: skillUpstream, subpath: 'skills',
    })) as SkillSource
    const guideSkill = srcV1.skills.find((s) => s.slug === 'code-guide')!
    selectSkills(host.store, { source: srcV1.id, slug: 'code-guide', revision: guideSkill.revision, machines: ['local'] })

    await writeFile(
      join(guideDir, 'SKILL.md'),
      '---\nname: Guide Skill\ndescription: Helps inspect architecture v2\nlicense: MIT\n---\n# Guide V2\n\nUpdated checklist with verification.\n',
    )
    await gitCmd(skillUpstream, ['add', '-A', '--', 'skills'])
    await gitCmd(skillUpstream, ['commit', '-qm', 'v2'])
    await updateSkillSource(host.store, { action: 'refresh', id: srcV1.id, commit: srcV1.commit })

    // Seed real Git Wiki Vault with nested folder, wikilinks, history (2 revisions) & lint issues (broken link + stale review)
    const vault = await ensureDefaultVault(host.hub, { projects: [mainProj.id] })
    const wikiPrefix = `projects/${mainProj.id}`
    await wikiTool(host.hub, mainProj.id, 'write_wiki', {
      vault_id: vault.id,
      path: `${wikiPrefix}/index.md`,
      content: `---\ntitle: Architecture Overview\nsummary: Core architecture\n---\n# Architecture Overview\n\nSee [[${wikiPrefix}/guides/deploy]] and [[${wikiPrefix}/guides/missing-page]].\n`,
      rationale: 'seed index',
    })
    const depV1 = (await wikiTool(host.hub, mainProj.id, 'write_wiki', {
      vault_id: vault.id,
      path: `${wikiPrefix}/guides/deploy.md`,
      content: `---\ntitle: Deploy Runbook\nreview_after: 2020-01-01\n---\n# Deploy Runbook\n\n## Steps\n\nInitial step linking [[${wikiPrefix}/index]].\n`,
      rationale: 'seed deploy v1',
    })) as { blob: string }
    await wikiTool(host.hub, mainProj.id, 'write_wiki', {
      vault_id: vault.id,
      path: `${wikiPrefix}/guides/deploy.md`,
      content: `---\ntitle: Deploy Runbook\nreview_after: 2020-01-01\n---\n# Deploy Runbook\n\n## Steps\n\nUpdated rollout step linking [[${wikiPrefix}/index]].\n`,
      rationale: 'update deploy v2',
      base_blob: depV1.blob,
    })

    const browser = await chromium.launch({ executablePath, headless: true })
    cleanup.push(() => browser.close())
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } })
    const errors: string[] = []
    page.on('pageerror', (e) => errors.push(e.message))
    page.setDefaultTimeout(10000)

    const click = async (name: string) => page.getByRole('button', { name, exact: true }).first().click()
    const wait = async (text: string) => page.getByText(text, { exact: true }).first().waitFor()

    await page.goto(`${url}/#p=${mainProj.id}&v=chat&t=${mainTopic.id}`)
    await page.getByLabel('连接密钥').fill(secret)
    await click('连接')
    const editor = page.getByRole('textbox', { name: '消息' })
    await editor.waitFor()

    // === 1. Native / & $ CommandPopover + removable Skill pill + passthrough ===
    await editor.click()
    await page.keyboard.type('/')
    const cmdList = page.getByRole('listbox', { name: '可用命令' })
    await cmdList.waitFor()
    await cmdList.getByRole('option', { name: /\/review/ }).first().click()
    assert.equal(await editor.inputValue(), '/review ')

    await page.keyboard.type('$')
    await cmdList.getByRole('option', { name: /\$lint-fix/ }).first().click()
    const removePillBtn = page.getByRole('button', { name: '移除技能引用 lint-fix', exact: true })
    await removePillBtn.waitFor()
    await removePillBtn.click()
    await removePillBtn.waitFor({ state: 'hidden' })
    assert.equal((await editor.inputValue()).includes('$lint-fix'), false)

    await editor.click()
    await page.keyboard.type('$')
    await cmdList.getByRole('option', { name: /\$lint-fix/ }).first().click()
    await removePillBtn.waitFor()
    await page.keyboard.type('check diff')
    await editor.press('Enter')
    await wait('主回复正文 1')
    assert.equal(sent.length, 1)
    assert.equal(sent[0]?.command?.name, 'review')
    assert.equal(sent[0]?.skills?.some((s) => s.name === 'lint-fix' && s.path === skillPath), true)

    // === 2. QuoteBanner byte-0 / preservation + non-blocking /btw & Alt+B SideQuestionPanel ===
    const log = page.getByRole('log', { name: '对话记录' })
    await log.getByRole('article').filter({ hasText: '主回复正文 1' }).getByRole('button', { name: '引用' }).click()
    const quoteBanner = page.getByTestId('quote-banner')
    await quoteBanner.waitFor()
    assert.match(await quoteBanner.innerText(), /主回复正文 1/)

    await editor.fill('/review focus on perf')
    await editor.press('Enter')
    await wait('主回复正文 2')
    await quoteBanner.waitFor({ state: 'hidden' })
    assert.equal(sent.length, 2)
    assert.equal(sent[1]?.text.startsWith('/review focus on perf\n\n> 主回复正文 1'), true)
    assert.equal(sent[1]?.command?.name, 'review')

    const entriesBeforeBtw = host.store.readEvents(0, mainTopic.id).length
    await editor.fill('/btw Why is buffer pooled?')
    await editor.press('Enter')
    const sidePanel = page.getByTestId('side-question-panel')
    await sidePanel.waitFor()
    await sidePanel.getByText('Side answer', { exact: false }).waitFor()
    await sidePanel.getByText('原生分叉 · 只读', { exact: true }).waitFor()
    assert.equal(host.store.readEvents(0, mainTopic.id).length, entriesBeforeBtw, '/btw must never write to main topic history')
    assert.equal(sent.length, 2)

    await sidePanel.getByRole('button', { name: '关闭', exact: true }).click()
    await sidePanel.waitFor({ state: 'hidden' })
    await page.keyboard.press('Alt+b')
    await sidePanel.waitFor()
    await page.keyboard.press('Alt+b')
    await sidePanel.waitFor({ state: 'hidden' })

    // === 3. Self-Service WebhooksPage (0 topics -> Bearer + session + topicMode=new -> snippets + 1-click test -> jump) ===
    await page.locator('#sidebar').getByRole('button', { name: /^设置/ }).click()
    await click('Webhooks')
    await click('添加事件来源')
    const createSheet = page.getByRole('dialog', { name: '添加事件来源' })
    await createSheet.waitFor()
    await createSheet.getByLabel('来源名称').fill('零话题告警')
    await pickSelect(createSheet, '目标项目', 'ZeroTopicAlerts')
    await createSheet.getByRole('radiogroup', { name: '触发模式' }).getByText('触发 Agent 会话', { exact: true }).click()
    await createSheet.getByRole('button', { name: '每次新建对话', exact: true }).click()
    await createSheet.getByLabel('固定处理指令').fill('总结告警并给出处理建议')
    await createSheet.getByRole('button', { name: 'Bearer 令牌', exact: true }).click()
    await createSheet.getByRole('button', { name: '创建并显示密钥', exact: true }).click()

    const detailSheet = page.getByRole('dialog', { name: '零话题告警' })
    await detailSheet.waitFor()
    assert.match(await detailSheet.innerText(), /http:\/\/127\.0\.0\.1:\d+\/inbound\//)
    await detailSheet.getByRole('button', { name: 'cURL', exact: true }).waitFor()
    assert.match(await detailSheet.innerText(), /Authorization: Bearer/)
    await detailSheet.getByRole('button', { name: 'Python', exact: true }).click()
    assert.match(await detailSheet.innerText(), /urllib\.request/)
    await detailSheet.getByRole('button', { name: 'Node.js', exact: true }).click()
    assert.match(await detailSheet.innerText(), /await fetch\(/)

    await detailSheet.getByRole('button', { name: '发送测试事件', exact: true }).click()
    await detailSheet.getByText('HTTP 200', { exact: true }).first().waitFor()
    const jumpBtn = detailSheet.getByRole('button', { name: /前往对话/ }).first()
    await jumpBtn.waitFor()
    assert.equal(host.store.listTopics(zeroProj.id).length, 1)
    await jumpBtn.click()
    await editor.waitFor()
    assert.match(new URL(page.url()).hash, new RegExp(`p=${zeroProj.id}`))

    // === 4. Skill-First SkillsPage (Catalog card -> Inspector Sheet: SKILL.md | Machine×Harness Matrix | CM6 Merge Diff) ===
    await page.locator('#sidebar').getByRole('button', { name: /^设置/ }).click()
    await click('个人技能')
    await page.getByRole('tab', { name: /技能目录/ }).waitFor()
    await wait('Guide Skill')
    await click('查看与配置')
    const skillSheet = page.getByRole('dialog', { name: 'Guide Skill' })
    await skillSheet.waitFor()
    await skillSheet.getByRole('heading', { name: 'Guide V1', exact: true }).waitFor()
    await skillSheet.getByText('references/ref.md', { exact: true }).waitFor()

    await skillSheet.getByRole('tab', { name: /机器与工具矩阵/ }).click()
    await skillSheet.getByText('工作站甲', { exact: true }).waitFor()
    await skillSheet.getByText('~/.codex/skills', { exact: true }).waitFor()

    await skillSheet.getByRole('tab', { name: /上游变更/ }).click()
    const skillDiff = skillSheet.locator('section[aria-label="差异对比"]')
    await skillDiff.locator('.cm-editor').first().waitFor()
    assert.match(await skillDiff.innerText(), /Guide V2/)
    await skillDiff.getByRole('button', { name: '分栏对比', exact: true }).click()
    await skillDiff.locator('.cm-mergeView').waitFor()
    await page.keyboard.press('Escape')
    await skillSheet.waitFor({ state: 'hidden' })

    // === 5. 3-Pane WikiView (FolderTree -> In-Place CM6 MarkdownEditor -> ECharts 6 WikiGraph SVG -> History GitDiffViewer) ===
    await click('返回工作区')
    await page.locator('#sidebar').getByRole('button', { name: 'P14主项目', exact: true }).click()
    await click('项目知识')
    const tree = page.getByRole('tree', { name: '目录树' })
    await tree.waitFor()
    const deployTreeItem = tree.getByText('Deploy Runbook', { exact: true })
    if ((await deployTreeItem.count()) === 0) {
      await tree.getByText('guides', { exact: true }).click()
    }
    await deployTreeItem.click()
    await page.locator('article').getByRole('heading', { name: 'Deploy Runbook', exact: true }).waitFor()
    await page.locator('aside[aria-label="本页目录"]').getByRole('button', { name: 'Steps', exact: true }).waitFor()

    await page.locator('article').getByRole('button', { name: '编辑', exact: true }).click()
    const cmContent = page.locator('.cm-editor .cm-content[aria-label="Markdown 正文和 YAML 文件头"]')
    await cmContent.waitFor()
    assert.match(await cmContent.innerText(), /Updated rollout step/)

    await click('取消')
    await page.getByRole('button', { name: '图谱', exact: true }).click()
    const graphHost = page.getByTestId('wiki-knowledge-graph')
    const graphSvg = graphHost.locator('svg').first()
    await graphSvg.waitFor()
    const graphBox = await graphSvg.boundingBox()
    assert.ok(graphBox && graphBox.width > 200 && graphBox.height > 200, 'WikiGraph SVG rendered')
    assert.equal((await graphSvg.evaluate((el) => el.outerHTML)).includes('light-dark('), false, 'WikiGraph must not leak light-dark()')

    await page.getByRole('button', { name: '阅读', exact: true }).click()
    await page.locator('article').getByRole('button', { name: '历史 Diff', exact: true }).click()
    const histSheet = page.getByRole('dialog', { name: '页面历史' })
    await histSheet.waitFor()
    const histDiff = histSheet.locator('section[aria-label="差异对比"]')
    await histDiff.locator('.cm-editor').first().waitFor()
    assert.match(await histDiff.innerText(), /Updated rollout step/)
    await page.keyboard.press('Escape')
    await histSheet.waitFor({ state: 'hidden' })

    // === 6. Upgraded Settings (General Theme preview cards, Usage ECharts UsageChart, WikiAdmin Lint table, 0 raw <select>) ===
    await page.locator('#sidebar').getByRole('button', { name: /^设置/ }).click()
    await click('常规')
    const themeGroup = page.getByRole('radiogroup', { name: '外观与主题' })
    await themeGroup.waitFor()
    assert.equal(await themeGroup.getByRole('radio').count(), 3)
    await themeGroup.getByText('深色', { exact: true }).click()
    assert.equal(await page.evaluate(() => document.documentElement.dataset.theme), 'dark')
    await themeGroup.getByText('浅色', { exact: true }).click()
    assert.equal(await page.evaluate(() => document.documentElement.dataset.theme), 'light')
    assert.equal(await page.locator('select').count(), 0, 'GeneralPage must have 0 raw <select>')

    await click('用量')
    const usageHost = page.getByTestId('usage-daily-chart')
    const usageSvg = usageHost.locator('svg').first()
    await usageSvg.waitFor()
    const usageBox = await usageSvg.boundingBox()
    assert.ok(usageBox && usageBox.width > 200 && usageBox.height > 120, 'UsageChart SVG rendered')
    assert.equal((await usageSvg.evaluate((el) => el.outerHTML)).includes('light-dark('), false, 'UsageChart must not leak light-dark()')
    assert.equal(await page.locator('select').count(), 0, 'UsagePage must have 0 raw <select>')

    await click('知识库管理')
    await click('检查问题')
    const lintDialog = page.getByRole('dialog', { name: /知识库巡检/ })
    await lintDialog.waitFor()
    await lintDialog.getByText('断链 1', { exact: true }).waitFor()
    await lintDialog.getByText('复核过期 1', { exact: true }).waitFor()
    await lintDialog.getByRole('button', { name: '前往修复', exact: true }).first().waitFor()
    await lintDialog.getByRole('button', { name: '关闭', exact: true }).first().click()
    await lintDialog.waitFor({ state: 'hidden' })
    assert.equal(await page.locator('select').count(), 0, 'WikiAdminPage must have 0 raw <select>')

    for (const nav of ['账号', '节点与工具', '消息渠道', 'Webhooks', '个人技能', '安全', '系统维护'] as const) {
      await click(nav)
      await page.waitForTimeout(80)
      assert.equal(await page.locator('select').count(), 0, `Settings/${nav} must have 0 raw <select>`)
    }

    assert.deepEqual(errors, [])
  },
)
