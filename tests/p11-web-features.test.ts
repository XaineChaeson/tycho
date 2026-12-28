import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { chromium } from 'playwright-core'
import { buildWeb } from '../build.ts'
import { createHost } from '../src/cli/main.ts'
import type { Emit, Input } from '../src/contracts/native.ts'
import { AgentNode } from '../src/node/node.ts'

const executablePath = process.env.TYCHO_BROWSER

test('P11 static hygiene: token-only CSS & zero style.cssText / window.confirm in web modules', async () => {
  const modDir = join(import.meta.dirname, '..', 'src', 'web', 'modules')
  for (const cssFile of ['manage.css', 'modules.css']) {
    const css = await readFile(join(modDir, cssFile), 'utf8')
    assert.doesNotMatch(css, /#[0-9a-fA-F]{3,8}\b/, `Raw hex color found in ${cssFile}`)
    assert.doesNotMatch(css, /transition\s*:\s*all\b/i, `Forbidden transition: all in ${cssFile}`)
    assert.doesNotMatch(css, /font-weight\s*:\s*550\b/, `Forbidden font-weight: 550 in ${cssFile}`)
  }
  for (const tsFile of ['manage.ts', 'accounts.ts', 'connections.ts', 'skills.ts', 'transfer.ts', 'index.ts']) {
    const src = await readFile(join(modDir, tsFile), 'utf8')
    assert.doesNotMatch(src, /style\.cssText\b/, `Inline style.cssText found in ${tsFile}`)
    assert.doesNotMatch(src, /\b(?:window\.)?confirm\s*\(/, `Blocking confirm() found in ${tsFile}`)
  }
})

test(
  'P11 web E2E: #t=new pre-chat controls, project/topic permanent delete, fleet harness upgrade matrix & redesigned settings views',
  { skip: executablePath ? false : 'Set TYCHO_BROWSER to Chromium/Edge binary', timeout: 90000 },
  async (t) => {
    const data = await mkdtemp(join(tmpdir(), 'tycho-p11-web-'))
    const cleanup: (() => Promise<void>)[] = []
    t.after(async () => {
      for (const close of cleanup.reverse()) await close().catch(() => {})
      await rm(data, { force: true, recursive: true, maxRetries: 5 })
    })

    const wsA = join(data, 'work-a'), wsB = join(data, 'work-b'), assetsDir = join(data, 'public')
    await mkdir(wsA, { recursive: true })
    await mkdir(wsB, { recursive: true })
    await buildWeb(assetsDir)

    const secret = randomUUID(), secA = randomUUID(), secB = randomUUID()
    const host = createHost({ data: join(data, 'host'), secret, nodes: { 'node-a': secA, 'node-b': secB }, assets: assetsDir })
    const url = await host.listen()
    cleanup.push(() => { host.server.closeAllConnections(); return host.close() })

    const sent: Array<{ driver: string; input: Input }> = []
    const mockOpen = (driver: string, reply: string) => async (cfg: { thread?: string }, output: Emit) => {
      output({ type: 'thread', thread: cfg.thread || `th-${driver}` })
      return {
        async send(input: Input) {
          sent.push({ driver, input })
          output({ type: 'ack', id: input.id })
          output({ type: 'start', id: input.id, turn: input.id })
          output({ type: 'answer', id: input.id, turn: input.id, text: reply })
          output({ type: 'end', id: input.id, turn: input.id, state: 'completed' })
        },
        async close() {},
      }
    }

    const nodeA = new AgentNode({
      data: join(data, 'node-a'), id: 'node-a', name: 'NodeAlpha', folders: [wsA], url, secret: secA,
      drivers: [
        {
          id: 'codex', adapter: 'codex', command: 'fake', label: 'Codex', version: '0.110.0', login: true, canSignIn: true,
          account: 'dev@example.com', plan: 'plus',
          usage: { rateLimits: { limitId: 'codex', primary: { usedPercent: 45, windowDurationMins: 300 } } },
          updatePlan: { supported: true, method: 'npm', key: 'codex-npm-1' },
          controls: [
            {
              id: 'model', label: 'Model', category: 'model', source: 'catalog',
              options: [
                { id: 'gpt-5.4', label: 'GPT-5.4', meta: { efforts: [{ id: 'low', label: 'Low' }, { id: 'high', label: 'High' }] } },
                { id: 'gpt-5.4-mini', label: 'GPT-5.4 Mini', meta: { efforts: [{ id: 'minimal', label: 'Minimal' }, { id: 'medium', label: 'Medium' }] } },
              ],
            },
            { id: 'effort', label: 'Reasoning effort', category: 'effort', source: 'catalog', options: [{ id: 'low', label: 'Low' }, { id: 'high', label: 'High' }] },
            { id: 'permissions', label: 'Permissions', category: 'permission', source: 'catalog', options: [{ id: ':read-only', label: 'Read-only' }, { id: ':workspace', label: 'Workspace' }] },
          ],
          open: mockOpen('codex', 'FIRST_TURN_OK'),
        },
        {
          id: 'dsh', adapter: 'dsh', command: 'fake', label: 'DSH', version: '0.2.0', login: true, canSignIn: false,
          updatePlan: { supported: false, method: 'unsupported', key: 'dsh-desktop', reason: 'Desktop bundled' },
          controls: [
            { id: 'model', label: 'Model', category: 'model', source: 'catalog', options: [{ id: 'deepseek-chat', label: 'DeepSeek Chat' }] },
            { id: 'mode', label: 'Mode', category: 'permission', source: 'catalog', options: [{ id: 'read-only', label: 'Read-only' }, { id: 'workspace-write', label: 'Workspace' }] },
          ],
          open: mockOpen('dsh', 'DSH_OK'),
        },
      ],
    }).start()

    const nodeB = new AgentNode({
      data: join(data, 'node-b'), id: 'node-b', name: 'NodeBeta', folders: [wsB], url, secret: secB,
      drivers: [
        { id: 'codex', adapter: 'codex', command: 'fake', label: 'Codex', version: '0.120.0', login: true, canSignIn: true, updatePlan: { supported: true, method: 'npm', key: 'codex-npm-2' }, open: async () => ({ async send() {}, async close() {} }) },
        { id: 'agy', adapter: 'agy', command: 'fake', label: 'Antigravity', version: '1.6.4', login: true, canSignIn: true, updatePlan: { supported: true, method: 'agy-builtin', key: 'agy-bin-1' }, open: async () => ({ async send() {}, async close() {} }) },
      ],
    }).start()
    cleanup.push(() => nodeA.close(), () => nodeB.close())

    for (let i = 0; i < 200; i++) {
      if (host.hub.live.has('node-a') && host.hub.live.has('node-b')) break
      await new Promise((r) => setTimeout(r, 20))
    }
    assert.ok(host.hub.live.has('node-a') && host.hub.live.has('node-b'))

    // Offline-safe deterministic upstream cache (codex ref=0.120.0 -> only node-a 0.110.0 is outdated)
    host.store.putMeta('driver-updates-upstream', 'default', {
      codex: { package: '@openai/codex', version: '0.120.0', checkedAt: Date.now() },
      claude: { package: '@anthropic-ai/claude-code', version: '2.1.0', checkedAt: Date.now() },
      agy: { checkedAt: Date.now() },
      dsh: { package: '@deepseek-ai/dsh', version: '0.2.0', checkedAt: Date.now() },
    })

    const mainProj = host.hub.project({ name: 'P11Main', node: 'node-a', driver: 'codex', cwd: wsA })
    const delProj = host.hub.project({ name: 'DeleteMe', node: 'node-a', driver: 'codex', cwd: wsA })
    const archTopic = host.hub.topic({ project: mainProj.id, name: 'ArchiveThenDelete', node: 'node-a', driver: 'codex', cwd: wsA })
    host.hub.topic({ project: delProj.id, name: 'TempTopic', node: 'node-a', driver: 'codex', cwd: wsA })
    host.store.putMeta('im-external-queue', 'ext-q-1', { id: 'ext-q-1', source: 'src-1', project: mainProj.id, topic: archTopic.id, queue: 'ops-alerts', state: 'queued', at: Date.now() }, mainProj.id)
    host.store.putSkillSource({
      id: randomUUID(), name: 'TeamSkills', remote: 'https://example.com/team-skills.git', branch: 'main', subpath: '', commit: 'abcdef123456', updated: Date.now(),
      skills: [{ slug: 'review-code', name: 'review-code', description: 'Code review helper', bytes: 4096, files: 3, revision: 'abcdef123456' }],
    })

    const browser = await chromium.launch({ executablePath, headless: true })
    cleanup.push(() => browser.close())
    const page = await browser.newPage({ viewport: { width: 1400, height: 860 } })
    const errors: string[] = []
    page.on('pageerror', (e) => errors.push(e.message))
    page.setDefaultTimeout(9000)

    const click = async (name: string) => page.getByRole('button', { name, exact: true }).first().click()
    const wait = async (text: string) => page.getByText(text, { exact: true }).first().waitFor()

    // 1. Pre-chat #t=new controls (driver switch, dynamic Model -> Effort coupling, permission before Turn 1)
    await page.goto(`${url}/#p=${mainProj.id}&v=chat&t=new`)
    await page.locator('input[name=password]').fill(secret)
    await click('连接')
    await wait('开始与「P11Main」对话')

    const topicsBeforePrechat = host.store.listTopics().length
    await page.locator('.control.model').click()
    await page.getByLabel('工具 / Harness', { exact: true }).waitFor({ state: 'visible' })
    assert.ok(!(await page.locator('.popup').innerText()).includes('尚未提供可切换选项'))

    await page.getByLabel('工具 / Harness', { exact: true }).selectOption('dsh')
    assert.ok((await page.getByLabel('模型', { exact: true }).locator('option').allTextContents()).includes('DeepSeek Chat'))
    assert.equal(host.store.listTopics().length, topicsBeforePrechat)

    await page.getByLabel('工具 / Harness', { exact: true }).selectOption('codex')
    await page.getByLabel('模型', { exact: true }).selectOption('gpt-5.4-mini')
    const effortOpts = await page.getByLabel('推理强度', { exact: true }).locator('option').allTextContents()
    assert.ok(effortOpts.includes('Minimal') && effortOpts.includes('Medium'))
    await page.getByLabel('推理强度', { exact: true }).selectOption('medium')
    await click('应用选择')

    await page.locator('.control.permission').click()
    await page.getByLabel('权限', { exact: true }).selectOption(':workspace')
    await click('应用选择')

    const editor = page.locator('.composer textarea')
    await editor.fill('First turn prechat test')
    await editor.press('Enter')
    await wait('FIRST_TURN_OK')
    assert.equal(sent.length, 1)
    assert.equal(sent[0].driver, 'codex')
    assert.deepEqual({ m: sent[0].input.settings?.model, e: sent[0].input.settings?.effort, p: sent[0].input.settings?.permissions }, { m: 'gpt-5.4-mini', e: 'medium', p: ':workspace' })

    // 2. Topic History: Archive -> "显示已归档" switch -> Permanent Delete
    await click('对话历史')
    const histDialog = page.locator('dialog[open]')
    const archRow = histDialog.locator('.history-item', { hasText: 'ArchiveThenDelete' })
    await archRow.locator('button[aria-label="归档对话"]').click()
    await page.locator('dialog[open]').last().getByRole('button', { name: '归档对话', exact: true }).click()
    await archRow.waitFor({ state: 'hidden' })

    await histDialog.getByLabel('显示已归档', { exact: true }).check()
    const archivedVisibleRow = histDialog.locator('.history-item', { hasText: 'ArchiveThenDelete' })
    await archivedVisibleRow.waitFor({ state: 'visible' })
    assert.equal(await archivedVisibleRow.locator('button[aria-label="恢复对话"]').count(), 1)
    await archivedVisibleRow.locator('button[aria-label="永久删除对话"]').click()
    await page.locator('dialog[open]').last().getByRole('button', { name: '永久删除对话', exact: true }).click()
    await archivedVisibleRow.waitFor({ state: 'hidden' })
    assert.equal(host.store.listTopics().some((x) => x.id === archTopic.id), false)
    await histDialog.getByRole('button', { name: '关闭', exact: true }).click()

    // 3. Project Settings: Defaults + canSignIn=false lozenge + Danger Zone Permanent Project Delete
    await click('设置')
    await click('执行与模型')
    assert.equal(await page.locator('.toggle-switch input[role="switch"]').count() >= 1, true)
    await page.getByLabel('Harness 与账号').selectOption('dsh')
    await wait('客户端登录')
    assert.equal(await page.locator('.inline-auth-cell button', { hasText: /^登录|重新登录$/ }).count(), 0)

    await page.getByLabel('Harness 与账号').selectOption('codex')
    await wait('新对话默认选项')
    await page.getByLabel('模型', { exact: true }).selectOption('gpt-5.4-mini')
    await page.getByLabel('推理强度', { exact: true }).selectOption('medium')
    await page.getByLabel('权限', { exact: true }).selectOption(':workspace')
    await click('保存项目设置')
    await wait('项目设置已保存')
    assert.deepEqual(host.store.needProject(mainProj.id).settings, { model: 'gpt-5.4-mini', effort: 'medium', permissions: ':workspace' })

    await click('DeleteMe')
    await page.locator('#top .page-title', { hasText: 'DeleteMe' }).waitFor({ state: 'visible' })
    await click('设置')
    await page.locator('.danger-group').waitFor({ state: 'visible' })
    await click('永久删除项目')
    const delModal = page.locator('dialog[open]')
    await delModal.getByText('不会删除本地代码目录和 Git 知识库', { exact: false }).waitFor({ state: 'visible' })
    const confirmDelBtn = delModal.getByRole('button', { name: '确认永久删除', exact: true })
    assert.equal(await confirmDelBtn.isDisabled(), true)
    const nameBox = delModal.locator('input[type="text"], input:not([type])').first()
    await nameBox.fill('WrongName')
    assert.equal(await confirmDelBtn.isDisabled(), true)
    await nameBox.fill('DeleteMe')
    assert.equal(await confirmDelBtn.isDisabled(), false)
    await confirmDelBtn.click()
    await delModal.waitFor({ state: 'hidden' })
    assert.equal(host.store.listProjects().some((x) => x.id === delProj.id), false)

    // 4. Accounts & Machines: Quota Grid, Usage Table, Fleet Harness Version Matrix, Upgrade & Policy
    await click('账号与机器')
    await page.locator('.quota-grid progress.quota-meter').first().waitFor({ state: 'visible' })
    assert.equal(await page.locator('table.data-table').count() >= 1, true)
    const accClip = await page.evaluate(() => ({
      clippedRows: [...document.querySelectorAll('.settings-group .setting-row')].filter((r) => r.scrollWidth > r.clientWidth + 1).length,
      clippedLoz: [...document.querySelectorAll('.manage .lozenge')].filter((l) => l.scrollWidth > l.clientWidth + 1).length,
    }))
    assert.deepEqual(accClip, { clippedRows: 0, clippedLoz: 0 })

    let upgradePayload: unknown = null
    await page.route('**/api/drivers/updates/run', async (route) => {
      upgradePayload = route.request().postDataJSON()
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ jobs: [{ id: 'j-1', node: 'node-a', driver: 'codex', adapter: 'codex', state: 'waiting_idle', startedAt: Date.now(), updatedAt: Date.now() }] }) })
    })
    await click('机器节点')
    await page.locator('table.fleet-matrix-table').waitFor({ state: 'visible' })
    await wait('工具版本矩阵'); await wait('可升级'); await wait('一键升级 (1)'); await wait('不支持远程升级')

    await page.locator('table.fleet-matrix-table tbody tr', { hasText: 'NodeAlpha' }).getByRole('button', { name: '升级', exact: true }).first().click()
    await wait('已提交升级任务')
    assert.deepEqual(upgradePayload, { targets: [{ node: 'node-a', driver: 'codex' }] })
    await page.unroute('**/api/drivers/updates/run')

    // Failed job lozenge + expandable scrubbed log detail
    await page.route('**/api/drivers/updates', async (route) => {
      const resp = await route.fetch(), body = await resp.json()
      const rowA = body.matrix.find((r: any) => r.nodeId === 'node-a')
      if (rowA?.drivers?.codex) rowA.drivers.codex.job = { id: 'job-fail-1', node: 'node-a', driver: 'codex', adapter: 'codex', state: 'failed', error: 'exit 1', outputTail: 'npm ERR! scrubbed-log-tail', startedAt: Date.now(), updatedAt: Date.now() }
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(body) })
    }, { times: 1 })
    await click('账号'); await click('机器节点')
    await wait('升级失败')
    await page.locator('.matrix-log > summary').first().click()
    await page.locator('.matrix-log pre.code-block', { hasText: 'scrubbed-log-tail' }).waitFor({ state: 'visible' })

    await page.locator('.policy-disclosure > summary').click()
    await page.getByLabel('启用空闲自动升级', { exact: true }).check()
    await click('保存策略')
    await wait('已保存自动升级策略')
    assert.equal(host.store.getMeta<{ enabled: boolean }>('driver-update-policy', 'default')?.enabled, true)

    assert.equal(await page.locator('.fleet-grid details.manage-block.machine-card').count(), 2)
    const nodeACard = page.locator('details.manage-block.machine-card', { hasText: 'NodeAlpha' })
    if (!(await nodeACard.evaluate((el) => (el as HTMLDetailsElement).open))) await nodeACard.locator('summary').click()
    await nodeACard.getByText('客户端登录', { exact: true }).waitFor({ state: 'visible' })
    assert.ok((await nodeACard.locator('select[aria-label="跨机访问策略"]').evaluate((el) => el.getBoundingClientRect().width)) >= 140)
    await page.setViewportSize({ width: 1024, height: 900 })
    const matrix1024 = await page.evaluate(() => ({
      col0: Math.round(document.querySelector('table.fleet-matrix-table tbody tr td:first-child')?.getBoundingClientRect().width ?? 0),
      overflow: document.documentElement.scrollWidth > window.innerWidth,
    }))
    assert.ok(matrix1024.col0 >= 180 && !matrix1024.overflow, `Fleet matrix collapsed at 1024px: ${JSON.stringify(matrix1024)}`)
    await page.setViewportSize({ width: 1280, height: 900 })

    // 5. Connections, Skills, Files & System Redesigned IA
    await click('外部连接')
    await page.locator('.channels-grid').waitFor({ state: 'visible' })
    assert.equal(await page.locator('.dnd-grid').count(), 1)
    assert.equal(await page.locator('.toggle-switch input[role="switch"]').count() >= 2, true)
    await page.locator('.ops-seg-bar button', { hasText: '外部队列与日志' }).click()
    await page.locator('table.data-table', { hasText: 'ops-alerts' }).waitFor({ state: 'visible' })

    await click('知识与技能')
    await page.locator('table.data-table', { hasText: 'review-code' }).waitFor({ state: 'visible' })

    await click('P11Main')
    await page.locator('#top .page-title', { hasText: 'P11Main' }).waitFor({ state: 'visible' })
    await click('文件')
    await page.locator('.files-workspace').waitFor({ state: 'visible' })
    await wait('Git 工作区')
    assert.equal(await page.locator('.files-workspace table.data-table').count() >= 1, true)

    await click('系统')
    await page.locator('.subnav-shell').waitFor({ state: 'visible' })
    assert.equal(await page.locator('.subnav-rail button').count(), 4)
    assert.equal(await page.locator('.kpi-strip .kpi-tile').count(), 4)
    assert.equal(await page.locator('.subnav-content .settings-group').count() >= 2, true)
    assert.equal(await page.locator('.subnav-content table.data-table').count() >= 3, true)

    // 6. English i18n zero-CJK check across redesigned Machines Matrix, Connections & System + mobile zero-overflow
    await page.evaluate(() => localStorage.setItem('tycho.language', 'en'))
    await page.reload({ waitUntil: 'domcontentloaded' })
    await page.locator('.subnav-shell').waitFor({ state: 'visible' })
    for (const [btn, waitSel] of [['Accounts & machines', '.quota-grid'], ['Connections', '.channels-grid'], ['System', '.subnav-shell']] as const) {
      await click(btn)
      await page.locator(waitSel).first().waitFor({ state: 'visible' })
      if (btn === 'Accounts & machines') {
        await click('Machines')
        await page.locator('table.fleet-matrix-table').waitFor({ state: 'visible' })
      }
      const txt = (await page.locator('#view').innerText()).replace(/“(?:我想换个项目|固定当前项目)”/g, '')
      assert.doesNotMatch(txt, /[\u4e00-\u9fff]/, `Untranslated CJK on English ${btn}: ${txt.slice(0, 300)}`)
    }
    await page.setViewportSize({ width: 390, height: 844 })
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true, 'Mobile 390px overflow on System')

    assert.deepEqual(errors, [])
  },
)
