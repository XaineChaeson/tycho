import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { chromium } from 'playwright-core'
import { buildWeb } from '../build.ts'
import { createHost } from '../src/cli/main.ts'
import type { Emit, Input } from '../src/contracts/native.ts'
import { changeWork } from '../src/modules/work.ts'
import { AgentNode } from '../src/node/node.ts'

const executablePath = process.env.TYCHO_BROWSER

test(
  'web P0: migrated timeline, segmented answers, live module SSE updates, SSE resilience, sidebar reopen & UI hygiene',
  {
    skip: executablePath ? false : 'Set TYCHO_BROWSER to the Chromium binary to run this local integration.',
    timeout: 90000,
  },
  async (t) => {
    const data = await mkdtemp(join(tmpdir(), 'tycho-web-p0-'))
    const cleanup: (() => Promise<void>)[] = []
    t.after(async () => {
      for (const close of cleanup.reverse()) await close()
      await rm(data, { force: true, recursive: true, maxRetries: 5 })
    })

    const workspace = join(data, 'work-repo')
    const peerFolder = join(data, 'peer-work')
    const blockedFolder = join(data, 'blocked-work')
    await mkdir(workspace)
    await mkdir(peerFolder)
    await mkdir(blockedFolder)

    execFileSync(
      'git',
      ['-c', 'user.name=Test', '-c', 'user.email=test@localhost', 'init', '-q', '--template=', '-b', 'main'],
      { cwd: workspace, windowsHide: true, env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' } },
    )
    await writeFile(join(workspace, 'readme.txt'), 'initial')
    execFileSync(
      'git',
      ['-c', 'user.name=Test', '-c', 'user.email=test@localhost', 'add', 'readme.txt'],
      { cwd: workspace, windowsHide: true, env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' } },
    )
    execFileSync(
      'git',
      ['-c', 'user.name=Test', '-c', 'user.email=test@localhost', 'commit', '-qm', 'init'],
      { cwd: workspace, windowsHide: true, env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' } },
    )
    await writeFile(join(workspace, 'readme.txt'), 'modified')

    const secret = crypto.randomUUID()
    const nodeSecret = crypto.randomUUID()
    const peerSecret = crypto.randomUUID()
    const blockedSecret = crypto.randomUUID()

    const sent: Input[] = []
    const answered: unknown[] = []
    const errors: string[] = []
    let emit!: Emit

    const assetsDir = join(data, 'public')
    await buildWeb(assetsDir)

    const host = createHost({
      data: join(data, 'host'),
      secret,
      nodes: { local: nodeSecret, peer: peerSecret, blocked: blockedSecret },
      assets: assetsDir,
    })
    const url = await host.listen()
    cleanup.push(() => {
      host.server.closeAllConnections()
      return host.close()
    })

    const fakeDriver = {
      command: 'fake',
      id: 'adapter',
      label: '测试原生',
      open: async (c: { thread?: string }, output: Emit) => {
        emit = output
        emit({ type: 'thread', thread: c.thread || crypto.randomUUID() })
        return {
          async send(v: Input) {
            sent.push(v)
            emit({ type: 'ack', id: v.id })
            emit({ type: 'start', id: v.id, turn: v.id })
          },
          async close() {},
          async respond(request: string, choice: string, value?: unknown) {
            answered.push({ request, choice, value })
            emit({ type: 'resolved', request })
          },
        }
      },
    }

    const node = new AgentNode({
      data: join(data, 'node-local'),
      id: 'local',
      name: '设备甲',
      folders: [workspace],
      drivers: [fakeDriver],
      url,
      secret: nodeSecret,
    }).start()
    cleanup.push(() => node.close())

    const peerNode = new AgentNode({
      data: join(data, 'node-peer'),
      id: 'peer',
      name: '设备乙',
      folders: [peerFolder],
      drivers: [{ ...fakeDriver, open: async () => ({ async send() {}, async close() {} }) }],
      url,
      secret: peerSecret,
    }).start()
    cleanup.push(() => peerNode.close())

    const blockedNode = new AgentNode({
      data: join(data, 'node-blocked'),
      id: 'blocked',
      name: '未授权设备',
      folders: [blockedFolder],
      drivers: [{ ...fakeDriver, open: async () => ({ async send() {}, async close() {} }) }],
      url,
      secret: blockedSecret,
    }).start()
    cleanup.push(() => blockedNode.close())

    // Wait for all 3 nodes to connect
    for (let i = 0; i < 200; i++) {
      if (host.hub.live.has('local') && host.hub.live.has('peer') && host.hub.live.has('blocked')) break
      await new Promise((r) => setTimeout(r, 20))
    }
    assert.ok(host.hub.live.has('local') && host.hub.live.has('peer') && host.hub.live.has('blocked'))

    const project = host.hub.project({
      name: '验证项目',
      node: 'local',
      driver: 'adapter',
      cwd: workspace,
      machines: ['local', 'peer'],
    })
    const topic = host.hub.topic({ project: project.id, name: '历史迁移话题' })

    // Seed migrated legacy entries directly into the topic event log (matching legacy.ts contract)
    host.hub.record(
      topic.id,
      {
        id: 'legacy-u1',
        type: 'user',
        text: '旧版历史提问',
        state: 'done',
        turn: 'legacy-u1',
        detail: { channel: 'console', legacy: true, legacyId: 'legacy-u1', completed: true, files: [] },
      },
      'history:legacy-u1',
    )
    host.hub.record(
      topic.id,
      {
        id: 'legacy-a1',
        type: 'answer',
        text: '历史迁移答复正文',
        state: 'done',
        turn: 'legacy-a1',
        detail: { channel: 'console', legacy: true, legacyId: 'legacy-a1', completed: true },
      },
      'history:legacy-a1',
    )
    host.hub.record(
      topic.id,
      {
        id: 'legacy-u2',
        type: 'user',
        text: '未确认的历史请求',
        state: 'processing',
        turn: 'legacy-u2',
        detail: { channel: 'console', legacy: true, legacyId: 'legacy-u2', unconfirmed: true, files: [] },
      },
      'history:legacy-u2',
    )
    host.hub.record(
      topic.id,
      {
        id: 'legacy-u2',
        type: 'status',
        state: 'unconfirmed',
        text: '',
        detail: { legacy: true, legacyId: 'legacy-u2' },
      },
      'history:legacy-u2:status',
    )
    host.hub.record(
      topic.id,
      {
        id: 'legacy-p1',
        type: 'progress',
        text: '中断前的旧步骤',
        turn: 'legacy-p1',
        detail: { legacy: true, legacyId: 'legacy-p1', unconfirmed: true },
      },
      'history:legacy-p1',
    )

    const browser = await chromium.launch({ executablePath, headless: true })
    cleanup.push(() => browser.close())
    const p = await browser.newPage({ viewport: { width: 1380, height: 810 } })
    p.on('pageerror', (e) => errors.push(e.message))
    p.setDefaultTimeout(8000)

    const click = async (name: string) => p.getByRole('button', { name, exact: true }).first().click()
    const wait = async (text: string) => p.getByText(text, { exact: true }).first().waitFor()
    const editor = p.locator('.composer textarea')

    await p.goto(url)
    await p.locator('input[name=password]').fill(secret)
    await click('连接')

    // === (a) Migrated legacy reply & unconfirmed migrated turn ===
    await wait('历史迁移答复正文')
    const timelineText = await p.locator('.timeline').innerText()
    assert.ok(!timelineText.includes('正在处理…'), `Migrated history must not be stuck on 正在处理…; got: ${timelineText}`)

    const migratedReplyTurn = p.locator('article.turn').filter({ hasText: '历史迁移答复正文' })
    assert.equal(await migratedReplyTurn.locator('details.steps').isHidden(), true)
    assert.equal(await migratedReplyTurn.locator('.reply-actions button[aria-label="复制"]').count(), 1)
    assert.equal(await migratedReplyTurn.locator('.reply-actions button[aria-label="引用"]').count(), 1)
    assert.equal(await migratedReplyTurn.locator('.reply-actions time').count(), 1)
    // Click quote button to verify action works
    await migratedReplyTurn.locator('.reply-actions button[aria-label="引用"]').click()
    assert.match(await editor.inputValue(), /^> 历史迁移答复正文/)
    await editor.fill('')

    // Unconfirmed user receipt and unconfirmed progress turn stay visible & open
    await wait('尚未确认送达，可继续发送')
    const unconfirmedTurn = p.locator('article.turn').filter({ hasText: '中断前的旧步骤' })
    assert.notEqual(await unconfirmedTurn.locator('details.steps').getAttribute('open'), null)
    assert.ok((await unconfirmedTurn.innerText()).includes('尚未确认送达'))

    // === (b) Segmented multi-part answer, cumulative answer, end.text fold & selection-safe render ===
    await editor.fill('第一轮分段测试')
    await editor.press('Enter')
    await p.waitForFunction(() => document.querySelectorAll('article.turn.running').length === 1)
    const firstId = sent[0].id

    emit({ type: 'progress', turn: firstId, text: '步骤一' })
    emit({ type: 'delta', turn: firstId, text: '第一段草稿' })
    emit({ type: 'answer', turn: firstId, text: '第一段完整答复' })
    emit({ type: 'progress', turn: firstId, text: '步骤二' })
    emit({ type: 'delta', turn: firstId, text: '第二段草稿' })
    emit({ type: 'answer', turn: firstId, text: '第二段完整答复' })

    await wait('第一段完整答复')
    await wait('第二段完整答复')
    // Must still be open before native end
    const segTurn = p.locator('article.turn').filter({ hasText: '第一段完整答复' })
    assert.notEqual(await segTurn.locator('details.steps').getAttribute('open'), null)

    // Tag existing rendered DOM node to verify selection-safe render on identical text during end
    await segTurn.locator('.markdown p').first().evaluate((el) => {
      ;(el as any).__sameDomNode = true
    })

    emit({ type: 'end', turn: firstId, id: firstId, state: 'completed' })
    await p.waitForFunction(
      () => {
        const turns = [...document.querySelectorAll('article.turn')]
        const target = turns.find((el) => el.textContent?.includes('第一段完整答复'))
        return Boolean(target && !target.classList.contains('running') && !target.querySelector('details.steps')?.hasAttribute('open'))
      },
    )
    // Both segments preserved and DOM node was NOT needlessly replaced on end
    const segText = await segTurn.locator('.markdown').innerText()
    assert.ok(segText.includes('第一段完整答复') && segText.includes('第二段完整答复'))
    assert.equal(await segTurn.locator('.markdown p').first().evaluate((el) => Boolean((el as any).__sameDomNode)), true)

    // Cumulative Codex-style answers must not duplicate prefix
    await editor.fill('第二轮累积答案测试')
    await editor.press('Enter')
    await p.waitForFunction(() => document.querySelectorAll('article.turn.running').length === 1)
    const secondId = sent[1].id
    emit({ type: 'progress', turn: secondId, text: '累积步骤' })
    emit({ type: 'answer', turn: secondId, text: '前半段唯一内容' })
    emit({ type: 'answer', turn: secondId, text: '前半段唯一内容\n\n后半段新增内容' })
    emit({ type: 'end', turn: secondId, id: secondId, state: 'completed' })
    await wait('后半段新增内容')
    const cumTurn = p.locator('article.turn').filter({ hasText: '后半段新增内容' })
    const cumText = await cumTurn.locator('.markdown').innerText()
    assert.equal(cumText.split('前半段唯一内容').length - 1, 1, `Cumulative prefix duplicated: ${cumText}`)
    assert.equal(await cumTurn.locator('details.steps').getAttribute('open'), null)

    // end.text fold bug: end carrying final text must fold details on completed
    await editor.fill('第三轮终点文本测试')
    await editor.press('Enter')
    await p.waitForFunction(() => document.querySelectorAll('article.turn.running').length === 1)
    const thirdId = sent[2].id
    emit({ type: 'progress', turn: thirdId, text: '终点步骤' })
    emit({ type: 'end', turn: thirdId, id: thirdId, state: 'completed', text: '最终总结文本' })
    await wait('最终总结文本')
    const endTextTurn = p.locator('article.turn').filter({ hasText: '最终总结文本' })
    assert.equal(await endTextTurn.locator('details.steps').getAttribute('open'), null)

    // === Native question non-hardcoded option ID attaches form values ===
    emit({
      type: 'request',
      request: 'custom-opt-req',
      text: '请确认自定义表单',
      options: [
        { id: 'confirm_custom', label: '确认提交' },
        { id: 'reject_once', label: '拒绝此次' },
      ],
      detail: { questions: [{ id: 'env', question: '目标环境' }] },
    })
    await wait('请确认自定义表单')
    await p.getByPlaceholder('请输入回答').fill('staging')
    await click('确认提交')
    await wait('原生请求已处理')
    assert.deepEqual(answered.at(-1), { request: 'custom-opt-req', choice: 'confirm_custom', value: { env: 'staging' } })

    // Reject option does not require filled form fields
    emit({
      type: 'request',
      request: 'reject-opt-req',
      text: '允许取消未填表单',
      options: [
        { id: 'allow_once', label: '允许' },
        { id: 'reject_once', label: '拒绝' },
      ],
      detail: { questions: [{ id: 'reason', question: '原因' }] },
    })
    await wait('允许取消未填表单')
    await click('拒绝')
    await wait('原生请求已处理')
    assert.deepEqual(answered.at(-1), { request: 'reject-opt-req', choice: 'reject_once', value: undefined })

    // === Sequential file upload queue (second upload while first in-flight must not be dropped) ===
    let releaseFirstUpload!: () => void
    let uploadCalls = 0
    await p.route('**/api/upload**', async (route) => {
      uploadCalls++
      if (uploadCalls === 1) {
        await new Promise<void>((resolve) => {
          releaseFirstUpload = resolve
        })
      }
      await route.continue()
    })
    await editor.evaluate((el) => {
      const d1 = new DataTransfer()
      d1.items.add(new File(['one'], '队列一.txt', { type: 'text/plain' }))
      el.dispatchEvent(new ClipboardEvent('paste', { clipboardData: d1, cancelable: true, bubbles: true }))
      const d2 = new DataTransfer()
      d2.items.add(new File(['two'], '队列二.txt', { type: 'text/plain' }))
      el.dispatchEvent(new ClipboardEvent('paste', { clipboardData: d2, cancelable: true, bubbles: true }))
    })
    await p.waitForFunction(() => document.querySelectorAll('.composer .attachments small').length > 0)
    releaseFirstUpload()
    await wait('队列一.txt')
    await wait('队列二.txt')
    await p.unroute('**/api/upload**')
    // Clear uploaded attachments from draft
    await p.locator('.composer .attachment button').first().click()
    await p.locator('.composer .attachment button').first().click()

    // === New topic 409 retains created topic ID so retry does not create duplicate empty topics ===
    await click('新建')
    await wait('开始与「验证项目」对话')
    const topicsBefore = host.hub.state().topics.length
    let sendIntercepted = 0
    await p.route('**/api/send', async (route) => {
      sendIntercepted++
      if (sendIntercepted === 1) {
        const body = route.request().postDataJSON()
        host.hub.topic({ id: body.topic, revision: body.revision, settings: { effort: 'low' } })
      }
      await route.continue()
    })
    await editor.fill('新话题首条消息')
    await editor.press('Enter')
    await wait('其他窗口已更改运行设置，请确认后发送')
    assert.equal(host.hub.state().topics.length, topicsBefore + 1)
    assert.equal(await editor.inputValue(), '新话题首条消息')
    // Retry send: must reuse the exact same newly created topic, NOT create a second one
    await editor.press('Enter')
    await p.waitForFunction(() => document.querySelectorAll('article.user').length === 1)
    assert.equal(host.hub.state().topics.length, topicsBefore + 1, 'Retry after 409 must not create duplicate topic')
    await p.unroute('**/api/send')

    // Settle the 4th turn so inflight clears before workspace transfer capture (enforces M2 workspace write fence)
    for (let i = 0; i < 200; i++) {
      if (sent.length >= 4) break
      await new Promise((r) => setTimeout(r, 20))
    }
    assert.equal(sent.length, 4)
    const fourthId = sent[3]!.id
    emit({ type: 'answer', turn: fourthId, id: fourthId, text: '新话题已答复' })
    emit({ type: 'end', turn: fourthId, id: fourthId, state: 'completed' })
    await wait('新话题已答复')
    const inflightCount = () => Number((host.store.stmt('SELECT COUNT(*) AS n FROM inflight').get() as { n: number }).n)
    for (let i = 0; i < 200; i++) {
      if (inflightCount() === 0) break
      await new Promise((r) => setTimeout(r, 20))
    }
    assert.equal(inflightCount(), 0)

    // === (d) Transient SSE / network drop must NOT log out the user ===
    await editor.fill('断网期间保留的草稿')
    let outage = true
    await p.route('**/api/stream**', (route) => (outage ? route.fulfill({ status: 503, body: 'restarting' }) : route.continue()))
    await p.route('**/api/state', (route) => (outage ? route.abort('failed') : route.continue()))

    // Force Host to drop active SSE connection so EventSource reconnects into the 503 outage
    for (const res of [...host.clients.keys()]) res.end()

    // Wait for reconnect badge to appear and survive past the first backoff retry (>1.5s)
    await p.locator('.reconnect-badge').waitFor({ state: 'visible' })
    await new Promise((r) => setTimeout(r, 1500))
    assert.equal(await p.locator('#login').isHidden(), true, 'Transient outage must NOT kick user back to login')
    assert.equal(await editor.inputValue(), '断网期间保留的草稿')

    // Record a server-side entry on the active topic while offline, then recover network
    const activeTopicId = new URLSearchParams(new URL(p.url()).hash.slice(1)).get('t')!
    host.hub.record(activeTopicId, { type: 'status', state: 'info', text: '重连后补齐的系统提示' })
    outage = false
    await p.unroute('**/api/stream**')
    await p.unroute('**/api/state')

    await p.locator('.reconnect-badge').waitFor({ state: 'hidden', timeout: 8000 })
    await wait('重连后补齐的系统提示')
    assert.equal(await editor.inputValue(), '断网期间保留的草稿')
    await editor.fill('')

    // === (c) Module view live-updates on SSE state + global view decoupled from #p=&t= ===
    await click('工作概览')
    await wait('工作概览')
    assert.equal(new URL(p.url()).hash, '#v=overview')
    await p.locator('.module-page').evaluate((el) => {
      ;(el as any).__overviewMounted = 'alive'
    })

    // Trigger SSE state via new work item + new project while staying on global overview
    changeWork(host.hub, project.id, { action: 'create', name: '实时推送的工作项', text: '测试 SSE 自动刷新' }, 'owner')
    host.hub.project({ name: '旁路新项目' })
    await wait('实时推送的工作项')
    assert.equal(
      await p.locator('.module-page').evaluate((el) => (el as any).__overviewMounted),
      'alive',
      'Global overview must live-update in place without remounting',
    )
    assert.equal(new URL(p.url()).hash, '#v=overview')

    // Project work view live-updates topic list when a new topic is created
    await click('验证项目')
    await click('工作')
    await wait('工作记录')
    host.hub.topic({ project: project.id, name: 'SSE新增的原生会话' })
    await wait('SSE新增的原生会话')

    // === (e) Collapsed desktop sidebar reopen button on non-chat views ===
    await click('对话')
    await p.locator('button[aria-label="收起侧栏"]').click()
    assert.equal(await p.locator('#sidebar').isHidden(), true)
    assert.equal(await p.locator('#top button[aria-label="展开侧栏"]').isVisible(), true)

    // Switch to project non-chat view (work) while collapsed -> reopen button MUST stay visible
    await click('工作')
    await wait('工作记录')
    assert.equal(await p.locator('#sidebar').isHidden(), true)
    assert.equal(await p.locator('#top button[aria-label="展开侧栏"]').isVisible(), true)

    // Navigate to global view (#v=overview) while collapsed -> reopen button MUST stay visible
    await p.evaluate(() => {
      location.hash = '#v=overview'
    })
    await p.locator('#top .page-title').filter({ hasText: '工作概览' }).waitFor({ state: 'visible' })
    assert.equal(await p.locator('#sidebar').isHidden(), true)
    assert.equal(await p.locator('#top button[aria-label="展开侧栏"]').isVisible(), true)

    // Click reopen -> sidebar becomes visible again
    await p.locator('#top button[aria-label="展开侧栏"]').click()
    assert.equal(await p.locator('#sidebar').isVisible(), true)

    // === Wiki CSS hygiene (no runtime <style> tag) & Knowledge single .module-page padding ===
    await click('知识与技能')
    await wait('个人技能')
    await wait('Git 知识库')
    assert.equal(await p.locator('.wiki-view style').count(), 0, 'wiki.ts must not inject runtime <style> tag')
    assert.equal(await p.locator('.module-page .module-page').count(), 0, 'knowledge must not nest .module-page inside .module-page')

    // === Transfer UI target filtering excludes source.node and unauthorized machines ===
    await click('验证项目')
    await click('文件')
    await wait('Git 工作区')
    await p.locator('select[aria-label="查看改动的话题"]').selectOption(topic.id)
    await click('查看改动')
    await wait('readme.txt')
    await click('生成移交清单')
    await wait('确认传送工作区')
    const targetOptions = await p.locator('dialog select[aria-label="目标机器"] option').allTextContents()
    assert.deepEqual(targetOptions, ['设备乙'])
    await click('关闭')

    // === Stacked toasts do not clobber each other ===
    await p.route('**/api/cancel', (route) => route.fulfill({ status: 400, contentType: 'application/json', body: JSON.stringify({ error: '模拟错误' }) }))
    await p.evaluate(() => {
      // Trigger two distinct toasts via UI helpers by dispatching two rapid failures isn't needed if we test the container
      const host = document.getElementById('notices')!
      host.replaceChildren()
    })
    await click('验证项目')
    // Trigger 2 rapid 12-file limit notices to verify stacking via real ui.notice()
    await editor.evaluate((el) => {
      const makeBatch = () => {
        const d = new DataTransfer()
        for (let i = 0; i < 13; i++) d.items.add(new File(['x'], `f${i}.txt`, { type: 'text/plain' }))
        return d
      }
      el.dispatchEvent(new ClipboardEvent('paste', { clipboardData: makeBatch(), cancelable: true, bubbles: true }))
      el.dispatchEvent(new ClipboardEvent('paste', { clipboardData: makeBatch(), cancelable: true, bubbles: true }))
    })
    assert.equal(await p.locator('#notices .toast').count(), 2, 'notice() must stack toasts instead of overwriting')
    await p.unroute('**/api/cancel')

    // === Explicit 401 on /api/state DOES disconnect to login ===
    await p.route('**/api/state', (route) =>
      route.fulfill({ status: 401, contentType: 'application/json', body: JSON.stringify({ error: '请连接控制台' }) }),
    )
    await click('账号与机器')
    await p.locator('button[aria-label="刷新机器"]').click()
    await p.locator('#login').waitFor({ state: 'visible' })
    await p.unroute('**/api/state')

    assert.deepEqual(errors, [])
  },
)
