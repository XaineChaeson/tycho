import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { chromium } from 'playwright-core'
import { createHost } from '../src/cli/main.ts'
import type { Emit, Input } from '../src/contracts/native.ts'
import { Handoff } from '../src/modules/handoff.ts'
import { ensureDefaultVault, setGrant, tool as wikiTool } from '../src/modules/wiki/index.ts'
import { saveRule } from '../src/modules/work.ts'
import { AgentNode } from '../src/node/node.ts'
import { parseMermaidFlowchart } from '../src/web/content.ts'
import { trLabel } from '../src/web/i18n.ts'
import { formatQuotaDetails } from '../src/web/lib/quota.ts'
import { candidateAssets } from './rig.ts'

const executablePath = process.env.TYCHO_BROWSER

test('P7 unit: single-line semicolon Mermaid parser, nested Quota formatter & dynamic i18n labels', () => {
  const parsed = parseMermaidFlowchart('flowchart LR; A[Desktop] --> B[Tycho3]; B -->|ok| C[Done]')
  assert.equal(parsed.edges.length, 2)
  assert.equal(parsed.labels.get('A'), 'Desktop')
  assert.equal(parsed.labels.get('B'), 'Tycho3')
  assert.equal(parsed.labels.get('C'), 'Done')

  const lines = formatQuotaDetails({
    rateLimits: {
      limitId: 'codex',
      limitName: 'Codex',
      primary: { usedPercent: 28, windowDurationMins: 300, resetsAt: 1766840000 },
      credits: { balance: '9.50' },
    },
    rateLimitsByLimitId: {
      codex: { limitId: 'codex', limitName: 'Codex', primary: { usedPercent: 28, windowDurationMins: 300 } },
    },
    rateLimitResetCredits: { balance: '4.00' },
  })
  assert.ok(lines.length >= 2)
  assert.ok(!lines.join(' ').includes('[object Object]'))
  assert.match(lines.join(' '), /28%/)

  assert.equal(trLabel('model', 'Model', 'zh-CN'), '模型')
  assert.equal(trLabel('effort', 'Reasoning effort', 'zh-CN'), '推理强度')
  assert.equal(trLabel('delivered', 'delivered', 'zh-CN'), '已投递')
  assert.equal(trLabel('delivered', 'delivered', 'en'), 'Delivered')
})

test(
  'P7 web fixes E2E: D-02, D-04, D-05, D-06, D-07, D-08, D-09, D-10, D-13, D-14, D-15 & D-16',
  {
    skip: executablePath ? false : 'Set TYCHO_BROWSER to Chromium/Edge binary',
    timeout: 90000,
  },
  async (t) => {
    const data = await mkdtemp(join(tmpdir(), 'tycho-p7-web-'))
    const cleanup: (() => Promise<void>)[] = []
    t.after(async () => {
      for (const close of cleanup.reverse()) await close().catch(() => {})
      await rm(data, { force: true, recursive: true, maxRetries: 5 })
    })

    const workspace = join(data, 'repo-main')
    const peerWorkspace = join(data, 'repo-peer')
    await mkdir(workspace, { recursive: true })
    await mkdir(peerWorkspace, { recursive: true })
    const gitEnv = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' }
    const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@localhost', ...args], { cwd, windowsHide: true, env: gitEnv })
    git(workspace, 'init', '-q', '--template=', '-b', 'main')
    await writeFile(join(workspace, 'README.md'), 'hello handback\n')
    git(workspace, 'add', 'README.md')
    git(workspace, 'commit', '-qm', 'initial')

    const secret = randomUUID(), nodeSecret = randomUUID(), peerSecret = randomUUID()
    const host = createHost({ data: join(data, 'host'), secret, nodes: { '01NODEALPHA000000000000001': nodeSecret, '01NODEBETA0000000000000002': peerSecret }, assets: await candidateAssets() })
    const url = await host.listen()
    cleanup.push(() => { host.server.closeAllConnections(); return host.close() })

    let emit!: Emit
    const sent: Input[] = []
    const driverOpen = async (cfg: { thread?: string }, output: Emit) => {
      emit = output
      emit({ type: 'thread', thread: cfg.thread || `th-${randomUUID()}` })
      emit({
        type: 'controls',
        controls: [
          {
            id: 'mode',
            label: 'Mode',
            category: 'mode',
            actual: 'default',
            requiresConfirm: true,
            options: [
              { id: 'default', label: 'Default' },
              { id: 'turbo', label: 'Turbo', risky: true, description: 'Single-turn turbo' },
            ],
          },
          { id: 'model', label: 'Model', category: 'model', actual: 'm1', options: [{ id: 'm1', label: 'M1' }] },
          { id: 'effort', label: 'Reasoning effort', category: 'effort', actual: 'high', options: [{ id: 'high', label: 'High' }] },
        ],
      })
      return {
        async send(input: Input) {
          sent.push(input)
          emit({ type: 'ack', id: input.id })
          emit({ type: 'start', id: input.id, turn: input.id })
          if (sent.length === 1) {
            emit({ type: 'progress', turn: input.id, text: 'Start-Sleep -Seconds 25', detail: { toolCallId: 'tc-1', status: 'pending' } })
            emit({ type: 'progress', turn: input.id, text: 'Start-Sleep -Seconds 25', detail: { toolCallId: 'tc-1', status: 'running' } })
            emit({ type: 'progress', turn: input.id, text: 'Start-Sleep -Seconds 25', detail: { toolCallId: 'tc-1', status: 'completed' } })
            emit({ type: 'progress', turn: input.id, text: '重复步骤' })
            emit({ type: 'progress', turn: input.id, text: '重复步骤' })
            emit({ type: 'answer', turn: input.id, id: input.id, text: '```mermaid\nflowchart LR; A[Desktop] --> B[Tycho3]\n```' })
          } else {
            emit({ type: 'answer', turn: input.id, id: input.id, text: 'NORMAL_OK' })
          }
          emit({ type: 'end', turn: input.id, id: input.id, state: 'completed' })
        },
        async close() {},
      }
    }

    const alphaId = '01NODEALPHA000000000000001'
    const betaId = '01NODEBETA0000000000000002'
    const nodeA = new AgentNode({
      data: join(data, 'node-a'), id: alphaId, name: '主工作机', folders: [workspace], url, secret: nodeSecret,
      drivers: [{
        id: 'agy', command: 'fake', label: 'Antigravity', login: true, plan: 'pro',
        usage: {
          rateLimits: { limitId: 'codex', limitName: 'Codex', primary: { usedPercent: 32, windowDurationMins: 300, resetsAt: 1766840000 }, credits: { balance: '12.50' } },
          rateLimitsByLimitId: { codex: { limitId: 'codex', limitName: 'Codex', primary: { usedPercent: 32, windowDurationMins: 300 } } },
          rateLimitResetCredits: { balance: '5.00' },
        },
        open: driverOpen,
      }],
    }).start()
    const nodeB = new AgentNode({
      data: join(data, 'node-b'), id: betaId, name: '远端备机', folders: [peerWorkspace], url, secret: peerSecret,
      drivers: [{ id: 'agy', command: 'fake', label: 'Antigravity', login: true, open: async () => ({ async send() {}, async close() {} }) }],
    }).start()
    cleanup.push(() => nodeA.close(), () => nodeB.close())

    for (let i = 0; i < 200; i++) {
      if (host.hub.live.has(alphaId) && host.hub.live.has(betaId)) break
      await new Promise((r) => setTimeout(r, 20))
    }
    assert.ok(host.hub.live.has(alphaId) && host.hub.live.has(betaId))

    const proj = host.hub.project({ name: 'P7验证', node: alphaId, driver: 'agy', cwd: workspace })
    const roProj = host.hub.project({ name: 'P7只读知识', node: alphaId, driver: 'agy', cwd: workspace })
    const topic = host.hub.topic({ project: proj.id, name: '主对话', node: alphaId, driver: 'agy', cwd: workspace, thread: 'th-p7' })

    // Seed D-02 mismatched paired-node-user fingerprint on betaId
    host.store.putMeta('paired-node-user', betaId, {
      nodeId: betaId, user: 'stale-other-user', platform: 'darwin v1.0', accessMode: 'default_paired', verifiedAt: Date.now() - 60_000,
    })

    // Seed D-08 legacy-local skill + migrated 0-file Git skill source
    host.store.putSkillGrant(JSON.stringify(['legacy-local', 'health-assistant']), {
      source: 'legacy-local', slug: 'health-assistant', revision: 'legacy', machines: [alphaId],
    })
    host.store.putMeta('legacy-skill-registry', 'health-assistant', {
      slug: 'health-assistant', source: 'legacy-local', enabled: true, quarantined: false, loading: 'on_demand',
    }, 'legacy-local')
    host.store.putSkillSource({
      id: randomUUID(), name: 'MigratedGit', remote: 'https://example.com/skills.git', branch: 'main', subpath: '',
      commit: 'abc123456789', updated: Date.now(), skills: [{ slug: 'unfetched-skill', name: 'unfetched-skill', description: '', bytes: 0, files: 0, revision: 'abc123456789' }],
    })

    // Seed D-16 schedule rule + fire with status='delivered' for timeline & localization
    const tlRule = saveRule(host.hub, {
      project: proj.id, title: '每日巡检任务', text: 'check cluster', mode: 'independent',
      kind: 'interval', everyMs: 3_600_000, runAt: Date.now() + 1_800_000, tz: 'Asia/Shanghai',
    })
    host.store.putFire({ id: 'timer:delivered-1', rule: tlRule.id, project: proj.id, topic: topic.id, at: Date.now() - 300_000, status: 'delivered', result: 'ok' })

    // Seed D-10 real delivered copy on nodeB so handback can run end-to-end
    const handoff = new Handoff(host.hub, join(data, 'host'))
    const copyTopic = await handoff.copyWorkspace({ topic: topic.id, node: betaId, cwd: peerWorkspace, driver: 'agy', requireChat: false })
    await writeFile(join(copyTopic.cwd, 'README.md'), 'updated on peer\n')

    // Seed D-15 Wiki vault with a long unspaced commit title + read-only grant on roProj
    const vault = await ensureDefaultVault(host.hub, { projects: [proj.id, roProj.id] })
    await setGrant(host.hub, { vault_id: vault.id, project: proj.id, writePrefixes: [`projects/${proj.id}`] })
    await setGrant(host.hub, { vault_id: vault.id, project: roProj.id, writePrefixes: [`projects/${roProj.id}`] })
    await wikiTool(host.hub, roProj.id, 'write_wiki', {
      vault_id: vault.id,
      path: `projects/${roProj.id}/doc.md`,
      content: '# Doc\n\nRead-only body',
      rationale: 'seed ro page',
    })
    await wikiTool(host.hub, proj.id, 'write_wiki', {
      vault_id: vault.id,
      path: `projects/${proj.id}/doc.md`,
      content: '# Doc\n\nBody',
      rationale: `wiki(projects/${proj.id}/very-long-unspaced-commit-subject-to-test-wrapping-without-overlap.md)`,
    })
    await setGrant(host.hub, { vault_id: vault.id, project: roProj.id, readPrefixes: [`projects/${roProj.id}`], writePrefixes: [] })

    const browser = await chromium.launch({ executablePath, headless: true })
    cleanup.push(() => browser.close())
    const page = await browser.newPage({ viewport: { width: 1380, height: 860 } })
    const errors: string[] = []
    page.on('pageerror', (e) => errors.push(e.message))
    page.setDefaultTimeout(9000)

    const click = async (name: string) => page.getByRole('button', { name, exact: true }).first().click()
    const wait = async (text: string) => page.getByText(text, { exact: true }).first().waitFor()

    await page.goto(`${url}/#p=${proj.id}&v=chat&t=${topic.id}`)
    await page.getByLabel('连接密钥').fill(secret)
    await click('连接')
    await page.getByRole('button', { name: /^权限 · Default/ }).waitFor()

    // === D-16 DSH/ACP control labels localized in zh-CN ===
    await page.getByRole('button', { name: /^Antigravity · M1/ }).click()
    await page.getByRole('listbox', { name: '模型' }).waitFor()
    await page.getByRole('group', { name: '推理强度' }).waitFor()
    await page.keyboard.press('Escape')

    // === D-04 (P15/P17 upgraded) Session-Persistent interactive AGY Turbo (1-click calm trigger) + D-13 Mermaid + D-14 step dedupe ===
    const permTrigger = page.getByTestId('permission-trigger')
    const turboTrigger = page.locator('[data-testid="permission-trigger"][data-mode="turbo"]')
    const waitTopicMode = async (expected: string | undefined) => {
      for (let i = 0; i < 150; i++) {
        if (host.store.needTopic(topic.id).settings.mode === expected) return
        await new Promise((r) => setTimeout(r, 20))
      }
      assert.equal(host.store.needTopic(topic.id).settings.mode, expected)
    }
    const armTurbo = async () => {
      await permTrigger.click()
      await page.getByRole('radio', { name: /Turbo/ }).click()
      assert.equal(await page.getByRole('alertdialog').count(), 0, 'Turbo must enable directly in 1 click without a nagging modal')
      await turboTrigger.waitFor()
      assert.equal((await permTrigger.innerText()).trim(), 'Turbo')
      await waitTopicMode('turbo')
    }
    const disarmTurbo = async () => {
      await permTrigger.click()
      await page.getByRole('radio', { name: /^Default/ }).click()
      await page.locator('[data-testid="permission-trigger"][data-mode="default"]').waitFor()
      await waitTopicMode('default')
    }
    await armTurbo()
    assert.equal(host.store.needTopic(topic.id).settings.mode, 'turbo', 'SSOT Turbo persists cleanly on topic')
    assert.equal(host.store.needTopic(topic.id).settings.turboSession, undefined)
    assert.equal(await page.evaluate(() => Object.values(sessionStorage).some((v) => v.includes('turbo'))), false, 'Turbo state stays out of sessionStorage')
    await disarmTurbo()

    await armTurbo()
    await page.reload({ waitUntil: 'domcontentloaded' })
    await turboTrigger.waitFor()

    const editor = page.getByRole('textbox', { name: '消息' })
    await editor.fill('运行会话级 Turbo 与 Mermaid')
    await editor.press('Enter')
    await page.locator('.mermaid-card svg.mermaid-svg').waitFor({ state: 'visible' })
    await turboTrigger.waitFor()
    assert.equal(sent[0]?.settings?.mode, 'turbo')
    assert.equal(sent[0]?.settings?.turboSession, undefined)
    assert.equal(sent[0]?.settings?.confirmTurbo, undefined)

    const svgText = await page.locator('.mermaid-card svg.mermaid-svg').textContent()
    assert.ok(svgText?.includes('Desktop') && svgText?.includes('Tycho3'))
    assert.equal(await page.locator('details').count(), 0)
    await page.locator('[data-testid="turn-activity"] > button').first().click()
    assert.equal(await page.getByTestId('activity-step').count(), 2)

    await disarmTurbo()
    await editor.fill('下一条普通消息')
    await page.getByRole('button', { name: '发送消息', exact: true }).click()
    await wait('NORMAL_OK')
    assert.equal(sent[1]?.settings?.mode, 'default')
    assert.equal(sent[1]?.settings?.turboSession, undefined)
    assert.equal(sent[1]?.settings?.confirmTurbo, undefined)

    // === G-09 RESOLVED: #t=new env/model/effort changes create 0 topics until first Send (with concurrent SSE race check) ===
    await click('新建')
    await wait('开始与「P7验证」对话')
    const topicsBeforeDraft = host.store.listTopics().length
    await page.getByRole('button', { name: /主工作机/ }).first().click()
    const locSheet = page.getByRole('dialog', { name: '选择执行环境' })
    await locSheet.getByLabel('工作目录', { exact: true }).waitFor()
    await locSheet.getByRole('button', { name: '确定', exact: true }).click()
    await locSheet.waitFor({ state: 'hidden' })
    assert.equal(host.store.listTopics().length, topicsBeforeDraft, 'G-09: editing env on #t=new must create 0 topics')
    assert.equal(new URLSearchParams(new URL(page.url()).hash.slice(1)).get('t'), 'new')

    let delayedOnce = false
    await page.route('**/api/state', async (route) => {
      if (!delayedOnce) { delayedOnce = true; host.hub.changed(); await new Promise((r) => setTimeout(r, 120)) }
      await route.continue().catch(() => {})
    })
    await editor.fill('首条消息触发建话题')
    await editor.press('Enter')
    await wait('NORMAL_OK')
    await page.unroute('**/api/state')
    await new Promise((r) => setTimeout(r, 200))
    const newHashTopic = new URLSearchParams(new URL(page.url()).hash.slice(1)).get('t')
    assert.equal(host.store.listTopics().length, topicsBeforeDraft + 1)
    assert.ok(newHashTopic && newHashTopic !== 'new' && newHashTopic !== topic.id, `Expected navigation to newly created topic, got: ${newHashTopic}`)

    // === D-06 Quota Card (#settings/usage) + D-02 Node access re-verify (#settings/nodes + NodeSheet) ===
    await page.locator('#sidebar').getByRole('button', { name: /^设置/ }).click()
    await click('用量')
    await page.getByText('主工作机', { exact: false }).first().waitFor()
    const usageText = await page.locator('main').innerText()
    assert.ok(!usageText.includes('[object Object]'), 'Quota must never render [object Object]')
    assert.ok(!usageText.includes(alphaId), 'Quota must display machine name, not raw ULID')
    assert.ok(usageText.includes('主工作机') && usageText.includes('剩余 68%') && usageText.includes('余额 12.50'))

    await click('节点与工具')
    await wait('指纹已变化')
    await click('远端备机')
    const betaSheet = page.getByRole('dialog', { name: '远端备机' })
    await betaSheet.getByRole('radiogroup', { name: '跨机访问策略' }).getByText('仅项目显式授权', { exact: true }).click()
    await wait('已更新机器访问策略')
    await betaSheet.getByRole('button', { name: '重新核验指纹', exact: true }).click()
    await wait('已重新核验机器指纹')
    const updatedPaired = host.store.getMeta<{ accessMode: string; user: string }>('paired-node-user', betaId)
    assert.equal(updatedPaired?.accessMode, 'restricted')
    assert.notEqual(updatedPaired?.user, 'stale-other-user')
    await betaSheet.getByRole('button', { name: '关闭', exact: true }).first().click()

    // === D-07 IM DND Quiet-Hours & Digest (#settings/channels/notifications) ===
    await click('消息渠道')
    await page.getByRole('tab', { name: '免打扰与通知', exact: true }).click()
    await wait('免打扰与摘要')
    await page.getByRole('switch', { name: '启用免打扰时段' }).click()
    await page.getByLabel('开始时间').fill('23:00')
    await page.getByLabel('结束时间').fill('07:00')
    await page.getByLabel('时区或 UTC 偏移').fill('Asia/Shanghai')
    await page.getByLabel('摘要聚合窗口（分钟）').fill('15')
    await click('保存免打扰设置')
    await wait('已保存免打扰设置')
    const savedDnd = host.store.getMeta<{ enabled: boolean; start: string; end: string; tz?: string; digestWindowMs?: number }>('im-dnd', 'global')
    assert.equal(savedDnd?.enabled, true)
    assert.equal(savedDnd?.start, '23:00')
    assert.equal(savedDnd?.tz, 'Asia/Shanghai')
    assert.equal(savedDnd?.digestWindowMs, 900000)

    // === D-08 Migrated legacy-local skill + 0-file hint (#settings/skills) ===
    await click('个人技能')
    await wait('已迁移的本地技能')
    await wait('health-assistant')
    await wait('尚未拉取远端，点击刷新同步')

    // === D-09 Schedule Timeline + Next-3-Runs Preview + inline modal alert + D-16 localized delivered ===
    await click('返回工作区')
    await click('定时')
    await wait('已投递')
    const tlChart = page.getByTestId('schedule-timeline-chart')
    const tlSvg = tlChart.locator('svg').first()
    await tlSvg.waitFor()
    const svgBox = await tlSvg.boundingBox()
    assert.ok(svgBox && svgBox.width > 200 && svgBox.height > 100, 'Schedule timeline SVG rendered')
    // Horizon switch: 24h -> 7d shows projected + past fire counts
    await page.getByRole('button', { name: '24h', exact: true }).click()
    assert.equal(await page.getByRole('button', { name: '24h', exact: true }).getAttribute('aria-pressed'), 'true')
    await page.getByRole('button', { name: '7d', exact: true }).click()
    assert.equal(await page.getByRole('button', { name: '7d', exact: true }).getAttribute('aria-pressed'), 'true')
    await page.getByText(/未来 \d+ 次 · 近期 \d+ 次/).waitFor()
    // Verify no unresolved light-dark() leaked into ECharts SVG attributes
    const svgMarkup = await tlSvg.evaluate((el) => el.outerHTML)
    assert.equal(svgMarkup.includes('light-dark('), false, 'ECharts SVG must resolve light-dark() tokens')
    // Click a rendered scatter marker in ECharts SVG to open the Rule Detail Sheet
    const markerPos = await tlSvg.evaluate((svg) => {
      const paths = [...svg.querySelectorAll('path')].filter((p) => {
        const fill = p.getAttribute('fill')
        if (!fill || fill === 'none' || fill === 'transparent') return false
        const r = p.getBoundingClientRect()
        return r.width >= 6 && r.width <= 26 && r.height >= 6 && r.height <= 26
      })
      const target = paths[0]
      if (!target) return null
      const r = target.getBoundingClientRect()
      return { x: r.left + r.width / 2, y: r.top + r.height / 2, count: paths.length }
    })
    assert.ok(markerPos && markerPos.count >= 2, `Expected >=2 scatter markers (past + upcoming), got ${JSON.stringify(markerPos)}`)
    await page.mouse.click(markerPos.x, markerPos.y)
    const detailSheet = page.getByRole('dialog', { name: '每日巡检任务' })
    await detailSheet.waitFor()
    await detailSheet.getByText('未来计划').waitFor()
    await detailSheet.getByText('近期执行').waitFor()
    await detailSheet.getByRole('button', { name: '跳转到对话', exact: true }).first().waitFor()
    await page.keyboard.press('Escape')
    await detailSheet.waitFor({ state: 'hidden' })

    await click('新建定时')
    const schedDialog = page.getByRole('dialog', { name: '新建定时' })
    await schedDialog.getByRole('button', { name: '定期执行', exact: true }).click()
    await schedDialog.getByLabel('Cron 表达式').fill('0 9 * * *')
    await schedDialog.getByText(/^3\./).waitFor()
    await schedDialog.getByLabel('名称').fill('坏定时')
    await schedDialog.getByLabel('消息').fill('ping')
    await schedDialog.getByLabel('Cron 表达式').fill('invalid cron')
    await schedDialog.getByRole('button', { name: '保存', exact: true }).click()
    await schedDialog.getByRole('alert').waitFor()
    await schedDialog.getByRole('button', { name: '取消', exact: true }).click()

    // === D-10 Transfer provenance & handback UI ===
    await page.locator('#sidebar').getByRole('button', { name: 'P7验证', exact: true }).click()
    await click('文件')
    await wait('最近移交与副本')
    await click('带回原工作区')
    const hbDialog = page.getByRole('dialog', { name: '确认带回原工作区' })
    assert.equal(await hbDialog.getByRole('checkbox', { name: '原位应用回原工作目录（未改动时直接合并）' }).isChecked(), true)
    await hbDialog.getByRole('button', { name: '确认带回', exact: true }).click()
    await hbDialog.waitFor({ state: 'hidden' })
    await wait('已原位带回原工作区')

    // === D-15 Wiki read-only hiding & History title overflow ===
    await page.locator('#sidebar').getByRole('button', { name: 'P7只读知识', exact: true }).click()
    await click('项目知识')
    await wait('只读权限')
    await page.locator('article').getByRole('heading', { name: 'Doc', exact: true }).waitFor()
    assert.equal(await page.getByRole('button', { name: '新建页面', exact: true }).count(), 0)
    assert.equal(await page.getByRole('button', { name: '编辑', exact: true }).count(), 0)

    await page.locator('#sidebar').getByRole('button', { name: 'P7验证', exact: true }).click()
    await click('项目知识')
    await page.locator('article').getByRole('heading', { name: 'Doc', exact: true }).waitFor()
    await click('提交历史')
    const histDialog = page.getByRole('dialog', { name: '提交历史' })
    const titleBox = histDialog.getByText(/very-long-unspaced-commit-subject/).first()
    const revertBtn = histDialog.getByRole('button', { name: '回退此提交', exact: true }).first()
    await titleBox.waitFor()
    const [infoRect, btnRect] = await Promise.all([titleBox.boundingBox(), revertBtn.boundingBox()])
    assert.ok(infoRect && btnRect && (infoRect.x + infoRect.width <= btnRect.x + 2 || infoRect.y + infoRect.height <= btnRect.y + 2), `Wiki history title overlapped revert button: ${JSON.stringify({ infoRect, btnRect })}`)
    await histDialog.getByRole('button', { name: '关闭', exact: true }).first().click()

    // === SSOT Turbo stays active when node goes offline (no hidden auto-disarm!) ===
    await page.goto(`${url}/#p=${proj.id}&v=chat&t=${topic.id}`)
    await page.locator('[data-testid="permission-trigger"][data-mode="default"]').waitFor()
    await armTurbo()
    await nodeA.close()
    await page.getByText('执行机器已离线，新消息将排队。').waitFor()
    await turboTrigger.waitFor({ state: 'visible' })
    assert.equal(host.store.needTopic(topic.id).settings.mode, 'turbo')
    await permTrigger.click()
    assert.equal(await page.getByRole('radio', { name: /Turbo/ }).isDisabled(), false)
    await page.keyboard.press('Escape')

    assert.deepEqual(errors, [])
  },
)
