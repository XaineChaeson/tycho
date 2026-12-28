import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, readdir, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { chromium } from 'playwright-core'
import { buildWeb } from '../build.ts'
import { createHost } from '../src/cli/main.ts'
import type { Emit, Input } from '../src/contracts/native.ts'
import { AgentNode } from '../src/node/node.ts'

const executablePath = process.env.TYCHO_BROWSER

test('P11 static hygiene: token-only CSS & zero style.cssText / window.confirm in src/web', async () => {
  const webDir = join(import.meta.dirname, '..', 'src', 'web')
  const appCss = await readFile(join(webDir, 'app.css'), 'utf8')
  assert.doesNotMatch(appCss, /#[0-9a-fA-F]{3,8}\b/, 'Raw hex color found in app.css')
  assert.doesNotMatch(appCss, /transition\s*:\s*all\b/i, 'Forbidden transition: all in app.css')
  assert.doesNotMatch(appCss, /font-weight\s*:\s*550\b/, 'Forbidden font-weight: 550 in app.css')
  const walk = async (dir: string): Promise<string[]> => (await Promise.all((await readdir(dir, { withFileTypes: true })).map((e) => e.isDirectory() ? walk(join(dir, e.name)) : /\.(ts|tsx)$/.test(e.name) ? [join(dir, e.name)] : []))).flat()
  for (const file of await walk(webDir)) {
    const src = await readFile(file, 'utf8')
    assert.doesNotMatch(src, /style\.cssText\b/, `Inline style.cssText found in ${file}`)
    assert.doesNotMatch(src, /\b(?:window\.)?confirm\s*\(/, `Blocking confirm() found in ${file}`)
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
                { id: 'gpt-5-nano', label: 'GPT-5 Nano', meta: { efforts: [] } },
              ],
            },
            { id: 'effort', label: 'Reasoning effort', category: 'effort', source: 'catalog', options: [{ id: 'low', label: 'Low' }, { id: 'high', label: 'High' }] },
            { id: 'permissions', label: 'Permissions', category: 'permission', source: 'catalog', options: [{ id: ':read-only', label: 'Read-only' }, { id: ':workspace', label: 'Workspace' }] },
            { id: 'approvalPolicy', label: 'Approval policy', category: 'permission', source: 'catalog', options: [{ id: 'on-request', label: 'On request' }, { id: 'never', label: 'Never' }, { id: 'untrusted', label: 'Untrusted' }] },
          ],
          open: mockOpen('codex', 'FIRST_TURN_OK'),
        },
        {
          id: 'dsh', adapter: 'dsh', command: 'fake', label: 'DSH', version: '0.2.0', login: true, canSignIn: false,
          updatePlan: { supported: false, method: 'unsupported', key: 'dsh-desktop', reason: 'Desktop bundled' },
          controls: [
            { id: 'model', label: 'Model', category: 'model', source: 'catalog', options: [{ id: '["deepseek-official","deepseek-v4-flash"]', label: 'DeepSeek V4 Flash' }] },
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

    // 1. A1 Single [Harness · Model · Effort] popover on #t=new + meta.efforts: [] auto-clear + Codex dual axes
    await page.goto(`${url}/#p=${mainProj.id}&v=chat&t=new`)
    await page.getByLabel('连接密钥').fill(secret)
    await click('连接')
    await wait('开始与「P11Main」对话')

    const topicsBeforePrechat = host.store.listTopics().length
    await page.getByRole('button', { name: /^Codex/ }).click()
    await page.getByRole('tab', { name: 'DSH', exact: true }).click()
    await page.getByRole('option', { name: /DeepSeek V4 Flash/ }).waitFor()
    assert.equal(host.store.listTopics().length, topicsBeforePrechat)

    await page.getByRole('tab', { name: 'Codex', exact: true }).click()
    await page.getByRole('option', { name: /GPT-5\.4 Mini/ }).click()
    await page.getByRole('button', { name: /^Codex · GPT-5\.4 Mini/ }).click()
    const effGrp = page.getByRole('group', { name: '推理强度' })
    assert.ok((await effGrp.getByRole('button').allTextContents()).includes('Minimal'))
    await effGrp.getByRole('button', { name: 'Medium', exact: true }).click()
    await page.getByRole('option', { name: /GPT-5 Nano/ }).click()
    await wait('已清除不兼容的推理强度设置')
    await page.getByRole('button', { name: /^Codex · GPT-5 Nano/ }).click()
    assert.equal(await page.getByRole('group', { name: '推理强度' }).count(), 0, 'meta.efforts: [] must hide effort strip')
    await page.getByRole('option', { name: /GPT-5\.4 Mini/ }).click()
    await page.getByRole('button', { name: /^Codex · GPT-5\.4 Mini/ }).click()
    assert.equal(await page.getByRole('group', { name: '推理强度' }).getByRole('button', { name: '沿用原生会话' }).getAttribute('aria-pressed'), 'true')
    await page.getByRole('group', { name: '推理强度' }).getByRole('button', { name: 'Medium', exact: true }).click()
    await page.keyboard.press('Escape')

    await page.getByRole('button', { name: /^权限 · / }).click()
    await page.getByRole('radiogroup', { name: '文件与执行范围' }).waitFor()
    const approvalGrp = page.getByRole('radiogroup', { name: '命令审批' })
    await approvalGrp.waitFor()
    assert.equal(await approvalGrp.getByRole('radio', { name: /Untrusted/ }).count(), 0, 'Retired untrusted fallback must be removed')
    await page.getByRole('radiogroup', { name: '文件与执行范围' }).getByRole('radio', { name: 'Workspace', exact: true }).click()
    await page.keyboard.press('Escape')

    const editor = page.getByRole('textbox', { name: '消息' })
    await editor.fill('First turn prechat test')
    await editor.press('Enter')
    await wait('FIRST_TURN_OK')
    assert.equal(sent.length, 1)
    assert.equal(sent[0].driver, 'codex')
    assert.deepEqual({ m: sent[0].input.settings?.model, e: sent[0].input.settings?.effort, p: sent[0].input.settings?.permissions }, { m: 'gpt-5.4-mini', e: 'medium', p: ':workspace' })

    // 2. Topic History: Archive -> Read-only archived view (G-12) + Restore -> Re-archive -> Permanent Delete
    await click('对话历史')
    const histDialog = page.getByRole('dialog', { name: '对话历史' })
    const archRow = histDialog.getByRole('listitem').filter({ hasText: 'ArchiveThenDelete' })
    await archRow.getByRole('button', { name: '归档对话', exact: true }).click()
    await histDialog.getByRole('switch', { name: '显示已归档' }).click()
    await histDialog.getByRole('button', { name: /ArchiveThenDelete/ }).click()
    await wait('已归档只读查看')
    assert.equal(await page.getByRole('textbox', { name: '消息' }).count(), 0, 'G-12: archived topic must be read-only without composer')
    await click('恢复对话')
    await editor.waitFor()

    await click('对话历史')
    await histDialog.getByRole('listitem').filter({ hasText: 'ArchiveThenDelete' }).getByRole('button', { name: '归档对话', exact: true }).click()
    const showArchSw = histDialog.getByRole('switch', { name: '显示已归档' })
    if ((await showArchSw.getAttribute('aria-checked')) !== 'true') await showArchSw.click()
    const archivedVisibleRow = histDialog.getByRole('listitem').filter({ hasText: 'ArchiveThenDelete' })
    await archivedVisibleRow.waitFor()
    await archivedVisibleRow.getByRole('button', { name: '永久删除对话', exact: true }).click()
    await page.getByRole('alertdialog').getByRole('button', { name: '永久删除对话', exact: true }).click()
    await archivedVisibleRow.waitFor({ state: 'hidden' })
    assert.equal(host.store.listTopics().some((x) => x.id === archTopic.id), false)
    await histDialog.getByRole('button', { name: '取消', exact: true }).click()

    // 3. 4-Section Project Settings: execution defaults + canSignIn=false lozenge + danger TypedDeleteDialog
    await click('项目设置')
    await click('执行')
    await page.getByRole('switch', { name: '启用对话与定时' }).waitFor()
    await page.getByLabel('Harness 与账号').selectOption('dsh')
    await wait('客户端登录')

    await page.getByLabel('Harness 与账号').selectOption('codex')
    await wait('新对话默认选项')
    await page.getByLabel('模型', { exact: true }).selectOption('gpt-5.4-mini')
    await page.getByLabel('推理强度', { exact: true }).selectOption('medium')
    await page.getByLabel('权限', { exact: true }).selectOption(':workspace')
    await click('保存')
    await wait('项目设置已保存')
    assert.deepEqual(host.store.needProject(mainProj.id).settings, { model: 'gpt-5.4-mini', effort: 'medium', permissions: ':workspace' })

    await page.locator('#sidebar').getByRole('button', { name: 'DeleteMe', exact: true }).click()
    await click('项目设置')
    await click('危险操作')
    await click('永久删除项目')
    const delModal = page.getByRole('dialog', { name: '永久删除项目' })
    await delModal.getByText('不会删除本地代码目录', { exact: false }).waitFor()
    const confirmDelBtn = delModal.getByRole('button', { name: '永久删除项目', exact: true })
    assert.equal(await confirmDelBtn.isDisabled(), true)
    const nameBox = delModal.getByPlaceholder('DeleteMe')
    await nameBox.fill('WrongName')
    assert.equal(await confirmDelBtn.isDisabled(), true)
    await nameBox.fill('DeleteMe')
    assert.equal(await confirmDelBtn.isDisabled(), false)
    await confirmDelBtn.click()
    await delModal.waitFor({ state: 'hidden' })
    assert.equal(host.store.listProjects().some((x) => x.id === delProj.id), false)

    // 4. 10-Destination Settings Shell + Legacy Hash Redirects + Usage + NodeSheet + Fleet Version Matrix
    for (const [legacy, target] of [['#machines', '#settings/nodes'], ['#connections', '#settings/channels'], ['#system', '#settings/maintenance'], ['#knowledge', '#settings/skills']] as const) {
      await page.evaluate((h) => { location.hash = h }, legacy)
      await page.waitForFunction((exp) => location.hash === exp, target)
    }
    const navButtons = await page.getByRole('navigation', { name: '设置' }).getByRole('button').allTextContents()
    assert.deepEqual(navButtons, ['常规', '账号', '用量', '节点与工具', '消息渠道', 'Webhooks', '个人技能', '知识库管理', '安全', '系统维护'])

    await click('用量')
    await page.getByRole('progressbar').first().waitFor()

    let upgradePayload: unknown = null
    await page.route('**/api/drivers/updates/run', async (route) => {
      upgradePayload = route.request().postDataJSON()
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ jobs: [{ id: 'j-1', node: 'node-a', driver: 'codex', adapter: 'codex', state: 'waiting_idle', startedAt: Date.now(), updatedAt: Date.now() }] }) })
    })
    await click('节点与工具')
    await click('NodeAlpha')
    const nodeSheet = page.getByRole('dialog', { name: 'NodeAlpha' })
    await nodeSheet.getByText('客户端登录', { exact: true }).waitFor()
    assert.ok((await nodeSheet.getByLabel('跨机访问策略').evaluate((el) => el.getBoundingClientRect().width)) >= 140)
    await nodeSheet.getByRole('button', { name: '关闭', exact: true }).first().click()

    await page.getByRole('tab', { name: '工具版本与升级', exact: true }).click()
    await wait('工具版本矩阵'); await wait('可升级'); await wait('一键升级 (1)'); await wait('不支持远程升级')
    await page.getByRole('row', { name: /NodeAlpha/ }).getByRole('button', { name: '升级', exact: true }).first().click()
    await wait('已提交升级任务')
    assert.deepEqual(upgradePayload, { targets: [{ node: 'node-a', driver: 'codex' }] })
    await page.unroute('**/api/drivers/updates/run')

    await page.route('**/api/drivers/updates', async (route) => {
      const resp = await route.fetch(), body = await resp.json()
      const rowA = body.matrix.find((r: any) => r.nodeId === 'node-a')
      if (rowA?.drivers?.codex) rowA.drivers.codex.job = { id: 'job-fail-1', node: 'node-a', driver: 'codex', adapter: 'codex', state: 'failed', error: 'exit 1', outputTail: 'npm ERR! scrubbed-log-tail', startedAt: Date.now(), updatedAt: Date.now() }
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(body) })
    }, { times: 1 })
    await page.reload({ waitUntil: 'domcontentloaded' })
    await wait('升级失败')
    await click('查看日志')
    await page.getByRole('dialog').getByText('scrubbed-log-tail').waitFor()
    await page.getByRole('dialog').getByRole('button', { name: '关闭', exact: true }).first().click()

    await page.getByText('自动更新策略').click()
    await page.getByRole('switch', { name: '启用空闲自动升级' }).click()
    await click('保存策略')
    await wait('已保存自动升级策略')
    assert.equal(host.store.getMeta<{ enabled: boolean }>('driver-update-policy', 'default')?.enabled, true)

    await page.setViewportSize({ width: 1024, height: 900 })
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true, 'Fleet matrix overflowed at 1024px')
    await page.setViewportSize({ width: 1280, height: 900 })

    // 5. Webhooks, Skills, Files & Maintenance destinations
    await click('Webhooks')
    await page.getByRole('tab', { name: '外部队列与日志', exact: true }).click()
    await page.getByText('ops-alerts').waitFor()

    await click('个人技能')
    await click('管理技能')
    await page.getByRole('dialog', { name: 'TeamSkills' }).getByText('review-code').waitFor()
    await page.getByRole('dialog', { name: 'TeamSkills' }).getByRole('button', { name: '关闭', exact: true }).click()

    await click('系统维护')
    await page.getByRole('tab', { name: /投递日志/ }).waitFor()

    // 6. English i18n zero-CJK check across Settings Shell + mobile 390x844 zero-overflow
    await page.evaluate(() => localStorage.setItem('tycho.language', 'en'))
    await page.reload({ waitUntil: 'domcontentloaded' })
    for (const [btn, waitText] of [['Usage', 'Last 7 days'], ['Nodes & harnesses', 'Nodes'], ['Channels', 'WeCom bot settings'], ['Maintenance', 'Online Backup & Doctor']] as const) {
      await click(btn)
      await page.getByText(waitText, { exact: true }).first().waitFor()
      if (btn === 'Nodes & harnesses') {
        await page.getByRole('tab', { name: 'Versions & upgrades', exact: true }).click()
        await page.getByText('Harness version matrix', { exact: true }).waitFor()
      }
      const txt = (await page.locator('main').innerText()).replace(/“(?:我想换个项目|固定当前项目)”/g, '')
      assert.doesNotMatch(txt, /[\u4e00-\u9fff]/, `Untranslated CJK on English ${btn}: ${txt.slice(0, 300)}`)
    }
    await page.setViewportSize({ width: 390, height: 844 })
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true, 'Mobile 390px overflow on Maintenance')

    assert.deepEqual(errors, [])
  },
)
