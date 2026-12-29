import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { chromium } from 'playwright-core'
import { WebSocketServer } from 'ws'
import { createHost } from '../src/cli/main.ts'
import type { Emit, Input } from '../src/contracts/native.ts'
import type { Frame } from '../src/modules/im/wecom.ts'
import { AgentNode } from '../src/node/node.ts'
import { candidateAssets, pickSelect, until } from './rig.ts'

const executablePath = process.env.TYCHO_BROWSER

test(
  'P15 web E2E: Chat Timeline/ContextMeter/TurnActivity, Session-Persistent Turbo, Option B Accounts, Usage Dedup, Nodes/Channels & Project Family/Account Binding',
  {
    skip: executablePath ? false : 'Set TYCHO_BROWSER to Chromium/Edge binary',
    timeout: 90_000,
  },
  async (t) => {
    const data = await mkdtemp(join(tmpdir(), 'tycho-p15-web-e2e-'))
    const cleanup: Array<() => Promise<void>> = []
    t.after(async () => {
      for (const close of cleanup.reverse()) await close().catch(() => {})
      await rm(data, { recursive: true, force: true, maxRetries: 6 })
    })

    const wsMain = join(data, 'ws-main')
    const wsExtra = join(data, 'ws-extra')
    const wsMac = join(data, 'ws-mac')
    const wsOff = join(data, 'ws-off')
    await Promise.all([wsMain, wsExtra, wsMac, wsOff].map((dir) => mkdir(dir, { recursive: true })))

    // Local mock OpenAI-compatible gateway for P3 live Managed Account test
    const gwSecret = 'sk-p15-e2e-live-secret-112233445566'
    const gwServer = createServer((req, res) => {
      if (req.url === '/v1/models' && req.headers.authorization === `Bearer ${gwSecret}`) {
        res.statusCode = 200
        res.setHeader('content-type', 'application/json')
        res.end(JSON.stringify({ data: [{ id: 'gpt-5-gw' }, { id: 'o3-pro-gw' }] }))
        return
      }
      res.statusCode = 401
      res.setHeader('content-type', 'application/json')
      res.end(JSON.stringify({ error: { message: `bad auth ${req.headers.authorization ?? ''}` } }))
    })
    gwServer.listen(0, '127.0.0.1')
    await once(gwServer, 'listening')
    const gwPort = (gwServer.address() as { port: number }).port
    cleanup.push(() => new Promise((resolve) => gwServer.close(() => resolve())))

    // Local mock WeCom WebSocket gateway for P5 Channels test fire
    const wecomWs = new WebSocketServer({ port: 0, host: '127.0.0.1' })
    await once(wecomWs, 'listening')
    const wecomPort = (wecomWs.address() as { port: number }).port
    const wecomFrames: Frame[] = []
    wecomWs.on('connection', (ws) => {
      ws.on('message', (raw) => {
        const frame = JSON.parse(raw.toString()) as Frame
        wecomFrames.push(frame)
        ws.send(JSON.stringify({ headers: frame.headers, errcode: 0, body: { msgid: `msg-${frame.headers.req_id}` } }))
      })
    })
    cleanup.push(async () => {
      for (const client of wecomWs.clients) client.terminate()
      await new Promise<void>((resolve) => wecomWs.close(() => resolve()))
    })

    const secret = randomUUID()
    const winSecret = randomUUID()
    const macSecret = randomUUID()
    const host = createHost({
      data: join(data, 'host'),
      secret,
      nodes: { 'node-win': winSecret, 'node-mac': macSecret },
      assets: await candidateAssets(),
    })
    const url = await host.listen()
    cleanup.push(() => {
      host.server.closeAllConnections()
      return host.close()
    })

    const agySent: Input[] = []
    const makeUsage = (primaryRem: number, secondaryRem = 90) => ({
      rateLimits: {
        limitId: 'primary',
        primary: { remainingPercent: primaryRem, windowDurationMins: 300 },
        secondary: { remainingPercent: secondaryRem, windowDurationMins: 10080 },
      },
    })

    const agyControls = [
      { id: 'model', label: 'Model', category: 'model' as const, options: [{ id: 'm1', label: 'M1' }], current: 'm1' },
      {
        id: 'mode',
        label: 'Mode',
        category: 'permission' as const,
        options: [
          { id: 'default', label: 'Default' },
          { id: 'turbo', label: 'Turbo', risky: true, description: 'Full auto mode' },
        ],
        current: 'default',
        requiresConfirm: true,
      },
    ]

    const nodeWin = new AgentNode({
      data: join(data, 'node-win'),
      id: 'node-win',
      name: '工作站甲',
      folders: [wsMain],
      url,
      secret: winSecret,
      drivers: [
        {
          id: 'agy',
          adapter: 'agy',
          command: process.execPath,
          label: 'Antigravity',
          version: '1.6.5',
          login: true,
          account: 'xaine@example.com',
          identity: 'agy-shared-id',
          plan: 'Ultra',
          canSignIn: false,
          canSignOut: true,
          usage: makeUsage(78, 92),
          controls: agyControls,
          open: async (cfg, emit: Emit) => {
            const turboOnlyMode = cfg.thread === 'th-p15-turbo-only'
            const baseControls = turboOnlyMode
              ? [
                  { id: 'model', label: 'Model', category: 'model' as const, options: [{ id: 'm1', label: 'M1' }], current: 'm1' },
                  {
                    id: 'mode',
                    label: 'Mode',
                    category: 'permission' as const,
                    options: [{ id: 'turbo', label: 'Turbo', risky: true, description: 'Full auto mode' }],
                    requiresConfirm: true,
                  },
                ]
              : agyControls
            emit({ type: 'thread', thread: cfg.thread || `th-${randomUUID()}` })
            emit({ type: 'controls', controls: baseControls })
            return {
              async send(input: Input) {
                agySent.push(input)
                const idx = agySent.length
                emit({ type: 'ack', id: input.id })
                emit({ type: 'start', id: input.id, turn: input.id })
                if (turboOnlyMode && input.settings?.mode === 'turbo') {
                  // Simulate ACP processMode staying 'turbo' with ONLY [turbo] option exposed
                  emit({
                    type: 'controls',
                    controls: [
                      baseControls[0]!,
                      { ...baseControls[1]!, current: 'turbo', actual: 'turbo' },
                    ],
                  })
                }
                if (idx === 1) {
                  emit({ type: 'progress', turn: input.id, text: '先检查架构依赖与接口' })
                  emit({
                    type: 'progress',
                    turn: input.id,
                    text: 'Read src/host/hub.ts',
                    detail: { kind: 'read', rawInput: { path: 'src/host/hub.ts' }, toolCallId: 'tc-read-1', status: 'completed' },
                  })
                  emit({
                    type: 'progress',
                    turn: input.id,
                    text: 'npm run check',
                    detail: { kind: 'execute', rawInput: { command: 'npm run check' }, toolCallId: 'tc-cmd-1', status: 'completed' },
                  })
                  emit({
                    type: 'status',
                    turn: input.id,
                    state: 'usage',
                    text: '上下文使用 42% (84000 / 200000)',
                    detail: { used: 84000, size: 200000 },
                  })
                  emit({ type: 'answer', id: input.id, turn: input.id, text: '已完成 P15 聊天时间线检查' })
                  emit({
                    type: 'end',
                    id: input.id,
                    turn: input.id,
                    state: 'completed',
                    detail: { usage: { input: 12000, output: 3500, cached: 4000, cost: 0.024 }, durationMs: 1450 },
                  })
                  return
                }
                emit({
                  type: 'answer',
                  id: input.id,
                  turn: input.id,
                  text: `回合 ${idx} 完成（mode=${input.settings?.mode ?? 'none'}）`,
                })
                emit({ type: 'end', id: input.id, turn: input.id, state: 'completed', detail: { durationMs: 420 } })
              },
              async close() {},
            }
          },
        },
        {
          id: 'codex',
          adapter: 'codex',
          command: process.execPath,
          label: 'Codex',
          version: '0.180.0',
          login: true,
          account: 'dev@example.com',
          identity: 'DEV@EXAMPLE.COM',
          plan: 'Pro',
          canSignIn: true,
          canSignOut: true,
          usage: makeUsage(88, 84),
          open: async (cfg, emit: Emit) => {
            emit({ type: 'thread', thread: cfg.thread || `th-${randomUUID()}` })
            return {
              async send(input: Input) {
                emit({ type: 'ack', id: input.id })
                emit({ type: 'start', id: input.id, turn: input.id })
                emit({ type: 'answer', id: input.id, turn: input.id, text: 'CODEX_OK' })
                emit({ type: 'end', id: input.id, turn: input.id, state: 'completed' })
              },
              async close() {},
            }
          },
        },
        {
          id: 'dsh',
          adapter: 'dsh',
          command: process.execPath,
          label: 'DSH',
          version: '0.9.0',
          login: true,
          account: 'dsh-local',
          identity: 'dsh-local-id',
          canSignIn: false,
          canSignOut: false,
          open: async () => ({ async send() {}, async close() {} }),
        },
        {
          id: 'claude',
          adapter: 'claude',
          command: process.execPath,
          label: 'Claude Code',
          version: '2.1.0',
          login: false,
          canSignIn: true,
          canSignOut: true,
          open: async () => ({ async send() {}, async close() {} }),
        },
      ],
    }).start()
    cleanup.push(() => nodeWin.close())

    const nodeMac = new AgentNode({
      data: join(data, 'node-mac'),
      id: 'node-mac',
      name: 'MacBook-Pro',
      folders: [wsMac],
      url,
      secret: macSecret,
      drivers: [
        {
          id: 'agy',
          adapter: 'agy',
          command: process.execPath,
          label: 'Antigravity',
          version: '1.6.5',
          login: true,
          account: 'xaine@example.com',
          identity: 'AGY-SHARED-ID',
          plan: 'Ultra',
          canSignIn: false,
          canSignOut: true,
          usage: makeUsage(75, 90),
          open: async () => ({ async send() {}, async close() {} }),
        },
        {
          id: 'codex',
          adapter: 'codex',
          command: process.execPath,
          label: 'Codex',
          version: '0.180.0',
          login: true,
          account: 'dev@example.com',
          identity: 'dev@example.com',
          plan: 'Pro',
          canSignIn: true,
          canSignOut: true,
          usage: makeUsage(86, 82),
          open: async () => ({ async send() {}, async close() {} }),
        },
      ],
    }).start()
    cleanup.push(() => nodeMac.close())

    await until(() => host.hub.live.has('node-win') && host.hub.live.has('node-mac'), 10_000)

    // Seed 3rd offline machine sharing the same Codex + Antigravity accounts (for P4 dedup + P5 offline remove)
    host.store.putMachine({
      id: 'node-off',
      name: '旧离线备机',
      online: false,
      platform: 'linux',
      version: '3.0.0',
      folders: [wsOff],
      drivers: [
        {
          id: 'agy',
          adapter: 'agy',
          label: 'Antigravity',
          login: true,
          account: 'xaine@example.com',
          identity: 'agy-shared-id',
          plan: 'Ultra',
          usage: makeUsage(60, 70),
        },
        {
          id: 'codex',
          adapter: 'codex',
          label: 'Codex',
          login: true,
          account: 'dev@example.com',
          identity: 'dev@example.com',
          plan: 'Pro',
          usage: makeUsage(50, 65),
        },
      ],
    })
    host.hub.changed()

    // Seed project hierarchy for P1/P2/P5/P6: parent + 2 child Leads + 1 external project
    const parentProj = host.hub.project({ name: '主研发项目', node: 'node-win', driver: 'agy', cwd: wsMain })
    host.hub.project({ name: '分管前端', parent: parentProj.id, node: 'node-win', driver: 'codex', cwd: wsMain })
    host.hub.project({ name: '分管后端', parent: parentProj.id, node: 'node-win', driver: 'codex', cwd: wsMain })
    host.hub.project({ name: '外部审计项目', node: 'node-win', driver: 'codex', cwd: wsMain })
    const p1Topic = host.hub.topic({
      project: parentProj.id,
      name: 'P15主对话',
      node: 'node-win',
      driver: 'agy',
      cwd: wsMain,
      thread: 'th-p15-main',
    })
    const turboOnlyTopic = host.hub.topic({
      project: parentProj.id,
      name: 'P15仅Turbo选项',
      node: 'node-win',
      driver: 'agy',
      cwd: wsMain,
      thread: 'th-p15-turbo-only',
    })

    // Configure WeCom channel + binding against local mock WS server for P5
    const loginRes = await fetch(`${url}/api/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-tycho': '1' },
      body: JSON.stringify({ secret }),
    })
    const cookie = loginRes.headers.get('set-cookie')!.split(';')[0]!
    const apiPost = async (path: string, body: unknown) => {
      const r = await fetch(`${url}${path}`, {
        method: 'POST',
        headers: { cookie, 'content-type': 'application/json', 'x-tycho': '1' },
        body: JSON.stringify(body),
      })
      assert.equal(r.ok, true, `${path} failed with ${r.status}`)
      return r.json()
    }
    await apiPost('/api/im/config', { id: 'p15-bot', secret: 'bot-sec', url: `ws://127.0.0.1:${wecomPort}` })
    await until(async () => {
      const r = await fetch(`${url}/api/im/status`, { headers: { cookie } })
      const st = (await r.json()) as { connection?: string }
      return st.connection === 'ready'
    }, 8_000)
    await apiPost('/api/im/bind', { project: parentProj.id, topic: p1Topic.id, actor: 'ops-u1', group: false })

    const browser = await chromium.launch({ executablePath, headless: true })
    cleanup.push(() => browser.close())
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } })
    const errors: string[] = []
    page.on('pageerror', (e) => errors.push(e.message))
    page.setDefaultTimeout(10_000)

    const click = async (name: string) => page.getByRole('button', { name, exact: true }).first().click()
    const wait = async (text: string) => page.getByText(text, { exact: true }).first().waitFor()

    // =========================================================================
    // P1 · Redesigned Chat Timeline + ContextMeter + TurnActivity + ChatEmptyState
    // =========================================================================
    await page.goto(`${url}/#p=${parentProj.id}&v=chat&t=new`)
    await page.getByLabel('连接密钥').fill(secret)
    await click('连接')

    const emptyState = page.getByTestId('chat-empty-state')
    await emptyState.waitFor()
    await emptyState.getByRole('heading', { name: '开始与「主研发项目」对话', exact: true }).waitFor()
    await emptyState.getByRole('button', { name: /命令/ }).waitFor()
    await emptyState.getByRole('button', { name: /追问/ }).waitFor()

    // Switch to seeded AGY topic and run Turn 1
    await page.goto(`${url}/#p=${parentProj.id}&v=chat&t=${p1Topic.id}`)
    const editor = page.getByRole('textbox', { name: '消息' })
    await editor.waitFor()
    await editor.fill('请检查 P15 聊天时间线')
    await editor.press('Enter')
    await wait('已完成 P15 聊天时间线检查')

    // ContextMeter renders ONE SVG ring in Composer with 0 `上下文使用` spam inside [role="log"]
    const meter = page.getByTestId('context-meter')
    await meter.waitFor()
    assert.equal(await meter.count(), 1)
    assert.match(await meter.innerText(), /42%/)
    assert.ok((await meter.locator('svg circle').count()) >= 2, 'ContextMeter must render circular SVG ring')

    const log = page.getByRole('log', { name: '对话记录' })
    assert.equal((await log.innerText()).includes('上下文使用'), false, '0 上下文使用 spam allowed inside [role="log"]')
    assert.equal(await page.locator('details').count(), 0, '0 raw <details> elements allowed')

    // TurnActivity renders collapsed after Turn 1 completes and expands smoothly showing humanized steps
    const activityTrigger = log.locator('[data-testid="turn-activity"] > button').first()
    await activityTrigger.waitFor()
    assert.equal(await activityTrigger.getAttribute('aria-expanded'), 'false')
    await activityTrigger.click()
    assert.equal(await activityTrigger.getAttribute('aria-expanded'), 'true')
    const steps = log.getByTestId('activity-step')
    assert.equal(await steps.count(), 3)
    const stepsText = (await steps.allInnerTexts()).join('\n')
    assert.ok(stepsText.includes('思考过程') && stepsText.includes('先检查架构依赖与接口'))
    assert.ok(stepsText.includes('读取') && stepsText.includes('hub.ts'))
    assert.ok(stepsText.includes('执行命令') && stepsText.includes('npm run check'))

    // Quote assistant answer -> send follow-up -> verify User Bubble quote strip
    const firstAssistant = log.getByRole('article').filter({ hasText: '已完成 P15 聊天时间线检查' })
    await firstAssistant.getByRole('button', { name: '引用', exact: true }).click()
    await page.getByTestId('quote-banner').waitFor()
    await editor.fill('请补充细节')
    await editor.press('Enter')
    await wait('回合 2 完成（mode=none）')

    const quoteExcerpt = log.getByTestId('user-quote-excerpt').first()
    await quoteExcerpt.waitFor()
    assert.match(await quoteExcerpt.innerText(), /已完成 P15 聊天时间线检查/)
    assert.ok((await log.locator('[data-msg-role="user"]').last().innerText()).includes('请补充细节'))

    // =========================================================================
    // P2 · Session-Persistent AGY Turbo (Calm Native-Harness Trigger, 1-Click, Single-Row)
    // =========================================================================
    const permTrigger = page.getByTestId('permission-trigger')
    const turboActiveTrigger = page.locator('[data-testid="permission-trigger"][data-mode="turbo"]')
    await permTrigger.click()
    await page.getByRole('radio', { name: /Turbo/ }).click()
    assert.equal(await page.getByRole('alertdialog').count(), 0, 'Turbo must activate directly in 1 click without a nagging modal')
    await turboActiveTrigger.waitFor()
    assert.equal((await permTrigger.innerText()).trim(), 'Turbo')
    assert.equal(await page.getByTestId('turbo-active-pill').count(), 0, 'Old red split pill must not render')

    // Verify compact trigger keeps entire Composer footer on 1 single crisp row at 1440px (zero red fill)
    const [locBox, permBox, sendBox] = await Promise.all([
      page.locator('.composer .control.location').boundingBox(),
      permTrigger.boundingBox(),
      page.getByRole('button', { name: '发送消息', exact: true }).boundingBox(),
    ])
    assert.ok(locBox && permBox && sendBox, 'Composer footer controls must be visible')
    assert.ok(permBox.width < 110, `Compact Turbo trigger expected < 110px wide, got ${permBox.width}px`)
    assert.ok(
      Math.abs(permBox.y + permBox.height / 2 - (sendBox.y + sendBox.height / 2)) <= 6 &&
        Math.abs(locBox.y + locBox.height / 2 - (sendBox.y + sendBox.height / 2)) <= 6,
      `Composer footer must stay on 1 single row at 1440px: ${JSON.stringify({ locBox, permBox, sendBox })}`,
    )
    await page.mouse.move(0, 0)
    await until(
      async () => (await permTrigger.evaluate((el) => getComputedStyle(el).backgroundColor)) === 'rgba(0, 0, 0, 0)',
      3_000,
    )
    const triggerStyle = await permTrigger.evaluate((el) => {
      const cs = getComputedStyle(el)
      return { bg: cs.backgroundColor, border: cs.borderTopColor, color: cs.color }
    })
    assert.equal(triggerStyle.bg, 'rgba(0, 0, 0, 0)', 'Turbo trigger must have no alarm background fill')

    // Turbo Turn 1 (wait for POST /api/topic confirmTurbo save to finish before sending)
    await until(() => host.store.needTopic(p1Topic.id).settings.mode === 'turbo', 5_000)
    await editor.fill('Turbo 第一轮任务')
    await page.getByRole('button', { name: '发送消息', exact: true }).click()
    await wait('回合 3 完成（mode=turbo）')
    assert.equal(agySent[2]?.settings?.mode, 'turbo')
    assert.equal(agySent[2]?.settings?.turboSession, 'true')
    assert.equal(agySent[2]?.settings?.confirmTurbo, undefined, 'ordinary Turbo turn must NOT auto-inject confirmTurbo')
    assert.equal(await permTrigger.getAttribute('data-mode'), 'turbo', 'Turbo trigger MUST stay active after Turn 1 completes')

    // Turbo Turn 2 (still receives Turbo without re-arming!)
    await editor.fill('Turbo 第二轮任务')
    await page.getByRole('button', { name: '发送消息', exact: true }).click()
    await wait('回合 4 完成（mode=turbo）')
    assert.equal(agySent[3]?.settings?.mode, 'turbo')
    assert.equal(agySent[3]?.settings?.turboSession, 'true')
    assert.equal(agySent[3]?.settings?.confirmTurbo, undefined)
    assert.equal(await permTrigger.getAttribute('data-mode'), 'turbo')

    // Re-open PermissionPopover & pick Default -> cleanly exits back to Default in 1 click
    await permTrigger.click()
    await page.getByRole('radio', { name: /^Default/ }).click()
    await page.locator('[data-testid="permission-trigger"][data-mode="default"]').waitFor()
    assert.equal((await permTrigger.innerText()).trim(), 'Default')
    await until(() => host.store.needTopic(p1Topic.id).settings.mode !== 'turbo', 5_000)
    await editor.fill('退出 Turbo 后普通回合')
    await page.getByRole('button', { name: '发送消息', exact: true }).click()
    await wait('回合 5 完成（mode=default）')
    assert.equal(agySent[4]?.settings?.mode, 'default')
    assert.equal(agySent[4]?.settings?.turboSession, undefined)

    // P1-3 regression: When ACP exposes ONLY [turbo] (no 'default' option) and actual='turbo',
    // picking 沿用原生会话 MUST immediately clear turboActive and NEVER silently re-arm Turbo on the next turn!
    await page.goto(`${url}/#p=${parentProj.id}&v=chat&t=${turboOnlyTopic.id}`)
    await editor.waitFor()
    await permTrigger.click()
    await page.getByRole('radio', { name: /Turbo/ }).click()
    await turboActiveTrigger.waitFor()
    await until(() => host.store.needTopic(turboOnlyTopic.id).settings.turboSession === 'true', 5_000)
    await editor.fill('TurboOnly 开启回合')
    await page.getByRole('button', { name: '发送消息', exact: true }).click()
    await wait('回合 6 完成（mode=turbo）')
    // Now live controls report actual='turbo' with ONLY [turbo] option; picking 沿用原生会话 MUST disarm immediately!
    await permTrigger.click()
    await page.getByRole('radio', { name: '沿用原生会话', exact: true }).click()
    await turboActiveTrigger.waitFor({ state: 'hidden' })
    await until(() => host.store.needTopic(turboOnlyTopic.id).settings.turboSession === undefined, 5_000)
    await editor.fill('TurboOnly 退出后回合')
    await page.getByRole('button', { name: '发送消息', exact: true }).click()
    await wait('回合 7 完成（mode=none）')
    assert.equal(agySent[6]?.settings?.mode, undefined)
    assert.equal(agySent[6]?.settings?.turboSession, undefined)
    assert.equal(agySent[6]?.settings?.confirmTurbo, undefined)

    // =========================================================================
    // P3 · Accounts Option B Lifecycle + Native CLI Sign-Out Gating
    // =========================================================================
    await page.locator('#sidebar').getByRole('button', { name: /^设置/ }).click()
    await click('账号')
    await wait('自定义 API Key / 网关账号')

    // Verify Native CLI 退出登录 visibility gated strictly on (canSignOut && login)
    const signOutButtons = page.locator('main').getByRole('button', { name: '退出登录', exact: true })
    // Antigravity (node-win + node-mac) = 2, Codex (node-win + node-mac) = 2; DSH (canSignOut=false) = 0; Claude (login=false) = 0
    assert.equal(await signOutButtons.count(), 4)
    const dshCard = page.locator('main section').filter({ hasText: 'dsh-local' }).first()
    assert.equal(await dshCard.getByRole('button', { name: '退出登录', exact: true }).count(), 0)
    const claudeCard = page.locator('main section').filter({ hasText: 'Claude Code' }).first()
    assert.equal(await claudeCard.getByRole('button', { name: '退出登录', exact: true }).count(), 0)

    // Forward real /api/accounts/managed/test calls to local mock gateway with explicit allowLan: true
    let testApiHits = 0
    await page.route('**/api/accounts/managed/test', async (route) => {
      testApiHits++
      const payload = (route.request().postDataJSON() ?? {}) as Record<string, unknown>
      await route.continue({
        postData: JSON.stringify({ ...payload, allowLan: true }),
      })
    })

    // Click + 添加账号 -> verify OAuth tab -> switch to Managed API/Gateway tab -> test -> save
    await click('添加账号')
    const addSheet = page.getByRole('dialog', { name: '添加账号' })
    await addSheet.waitFor()
    await addSheet.getByText('执行机器', { exact: true }).waitFor()

    await addSheet.getByRole('tab', { name: '自定义 API Key / 网关', exact: true }).click()
    await addSheet.locator('input[name="name"]').fill('E2E 兼容网关')
    await addSheet.locator('input[name="providerUrl"]').fill(`http://127.0.0.1:${gwPort}/v1`)
    await addSheet.locator('input[name="apiKey"]').fill(gwSecret)

    await addSheet.getByRole('button', { name: '测试连通性', exact: true }).click()
    await addSheet.getByText(/连通正常 · HTTP 200/).waitFor()
    await addSheet.getByText('检测到 2 个模型', { exact: true }).waitFor()
    await addSheet.getByRole('button', { name: '填入模型列表', exact: true }).click()
    assert.equal((await addSheet.innerText()).includes(gwSecret), false, 'Secret must never echo in test UI')
    await addSheet.getByRole('button', { name: '保存账号', exact: true }).click()
    await addSheet.waitFor({ state: 'hidden' })

    // Verify masked preview & zero secret echo on AccountsPage, then test from card
    await wait('E2E 兼容网关')
    const managedCard = page.locator('main section').filter({ hasText: 'E2E 兼容网关' }).first()
    const cardText = await managedCard.innerText()
    assert.equal(cardText.includes(gwSecret), false, 'Raw API key must never render on AccountsPage')
    assert.ok(cardText.includes('5566') || cardText.includes('••'), `Expected masked preview in card: ${cardText}`)

    await managedCard.getByRole('button', { name: '测试连通', exact: true }).click()
    await managedCard.getByText(/连通正常 · HTTP 200/).waitFor()
    assert.ok(testApiHits >= 2, 'Both sheet test and card test must invoke POST /api/accounts/managed/test')

    // Edit Managed account
    await managedCard.getByRole('button', { name: '编辑', exact: true }).click()
    const editSheet = page.getByRole('dialog', { name: '编辑自定义账号' })
    await editSheet.waitFor()
    await editSheet.locator('input[name="name"]').fill('E2E 兼容网关 · 已更新')
    await editSheet.getByRole('button', { name: '保存修改', exact: true }).click()
    await editSheet.waitFor({ state: 'hidden' })
    await wait('E2E 兼容网关 · 已更新')

    // Delete Managed account
    const updatedCard = page.locator('main section').filter({ hasText: 'E2E 兼容网关 · 已更新' }).first()
    await updatedCard.getByRole('button', { name: '删除', exact: true }).click()
    const delDlg = page.getByRole('alertdialog')
    await delDlg.getByText('删除托管账号', { exact: true }).waitFor()
    await delDlg.getByRole('button', { name: '删除', exact: true }).click()
    await delDlg.waitFor({ state: 'hidden' })
    await page.getByText('E2E 兼容网关 · 已更新', { exact: true }).waitFor({ state: 'hidden' })
    await page.unroute('**/api/accounts/managed/test')

    // =========================================================================
    // P4 · Usage Account Deduplication (3 machines x 2 accounts -> 2 cards, NOT 6!)
    // =========================================================================
    await click('用量')
    const quotaCards = page.locator('main article')
    await quotaCards.first().waitFor()
    assert.equal(await quotaCards.count(), 2, '3 machines sharing 1 Codex + 1 AGY MUST collapse to 2 quota cards')
    assert.equal(await quotaCards.filter({ hasText: '3 台机器共享' }).count(), 2)
    assert.equal(await quotaCards.filter({ hasText: 'Antigravity · xaine@example.com' }).count(), 1)
    assert.equal(await quotaCards.filter({ hasText: 'Codex · dev@example.com' }).count(), 1)

    // =========================================================================
    // P5 · Nodes Lifecycle (JoinNodeSheet, Online Folders CRUD, Offline Remove) & Channels Test Fire
    // =========================================================================
    await click('节点与工具')
    await click('接入新机器')
    const joinSheet = page.getByRole('dialog', { name: '接入新机器' })
    await joinSheet.waitFor()
    await joinSheet.getByText(/\b\d{3}\s\d{3}\b/).waitFor()
    await joinSheet.getByRole('button', { name: 'Windows PowerShell', exact: true }).click()
    assert.match(await joinSheet.locator('pre code').innerText(), /tycho node join "http:\/\/127\.0\.0\.1:\d+" --code \d{6}/)
    await joinSheet.getByRole('button', { name: 'macOS / Linux', exact: true }).click()
    assert.match(await joinSheet.locator('pre code').innerText(), /tycho node join 'http:\/\/127\.0\.0\.1:\d+' --code \d{6}/)
    await joinSheet.getByRole('button', { name: '关闭', exact: true }).first().click()
    await joinSheet.waitFor({ state: 'hidden' })

    // Online NodeSheet: inline + 添加目录 & 移除
    await click('工作站甲')
    const winSheet = page.getByRole('dialog', { name: '工作站甲' })
    await winSheet.waitFor()
    // Last-folder protection: single folder cannot be removed
    assert.equal(await winSheet.getByRole('button', { name: '移除目录', exact: true }).first().isDisabled(), true)
    await winSheet.getByLabel('添加工作目录路径').fill(wsExtra)
    await winSheet.getByRole('button', { name: '添加目录', exact: true }).click()
    await winSheet.getByText(wsExtra, { exact: true }).waitFor()
    assert.equal(host.store.needMachine('node-win').folders.length, 2)

    const extraFolderRow = winSheet
      .locator('div')
      .filter({ has: page.getByText(wsExtra, { exact: true }) })
      .filter({ has: page.getByRole('button', { name: '移除目录', exact: true }) })
      .last()
    await extraFolderRow.getByRole('button', { name: '移除目录', exact: true }).click()
    const rmFolderDlg = page.getByRole('alertdialog')
    await rmFolderDlg.getByText('移除工作目录', { exact: true }).waitFor()
    await rmFolderDlg.getByRole('button', { name: '移除目录', exact: true }).click()
    await rmFolderDlg.waitFor({ state: 'hidden' })
    await winSheet.getByText(wsExtra, { exact: true }).waitFor({ state: 'hidden' })
    assert.equal(host.store.needMachine('node-win').folders.length, 1)
    await winSheet.getByRole('button', { name: '关闭', exact: true }).first().click()
    await winSheet.waitFor({ state: 'hidden' })

    // Offline NodeSheet: 移除离线机器
    await click('旧离线备机')
    const offSheet = page.getByRole('dialog', { name: '旧离线备机' })
    await offSheet.waitFor()
    await offSheet.getByRole('button', { name: '移除离线机器', exact: true }).click()
    const rmNodeDlg = page.getByRole('alertdialog')
    await rmNodeDlg.getByRole('heading', { name: '移除离线机器', exact: true }).waitFor()
    await rmNodeDlg.getByRole('button', { name: '移除离线机器', exact: true }).click()
    await rmNodeDlg.waitFor({ state: 'hidden' })
    await offSheet.waitFor({ state: 'hidden' })
    await page.getByText('旧离线备机', { exact: true }).waitFor({ state: 'hidden' })
    assert.equal(host.store.getMachine('node-off'), undefined)

    // ChannelsPage: 发送测试通知 -> inline success receipt
    await click('消息渠道')
    await wait('企微已连接')
    const bindRow = page.locator('tbody tr').filter({ hasText: 'ops-u1' }).first()
    await bindRow.waitFor()
    await bindRow.getByRole('button', { name: '发送测试通知', exact: true }).click()
    await bindRow.getByText(/测试已送达 · /).waitFor()
    assert.ok(wecomFrames.some((f) => f.cmd === 'aibot_send_msg'), 'Test notify must send real WeCom frame')

    // =========================================================================
    // P6 · Project Settings Family-Contact Clarity & Managed Account Binding
    // =========================================================================
    // Seed a managed AGY account for binding inside ProjectAccountSection
    const bindAcct = (await apiPost('/api/accounts/managed', {
      name: '研发专用 AGY 网关',
      adapter: 'agy',
      api: 'agy-gateway',
      providerUrl: `http://127.0.0.1:${gwPort}/v1`,
      apiKey: gwSecret,
      allowLan: true,
    })) as { id: string }

    await click('返回工作区')
    await page.locator('#sidebar').getByRole('button', { name: '主研发项目', exact: true }).click()
    await click('项目设置')

    // 协作与访问 tab: family auto-trust callout + 默认互通 lozenge on child Leads + external-only 允许联系的项目
    await click('协作与访问')
    await page
      .getByText('同项目树内（主项目 ↔ 子项目/分管 ↔ 同级分管）默认自动互通，无需手动勾选；以下仅用于授权跨项目协作。', {
        exact: true,
      })
      .waitFor()
    const childFrontRow = page.locator('tbody tr').filter({ hasText: '分管前端' }).first()
    await childFrontRow.getByText('默认互通', { exact: true }).waitFor()
    const childBackRow = page.locator('tbody tr').filter({ hasText: '分管后端' }).first()
    await childBackRow.getByText('默认互通', { exact: true }).waitFor()

    const extLabel = page.getByText('允许联系的项目', { exact: true })
    await extLabel.waitFor()
    const extBox = extLabel.locator('..')
    assert.equal(await extBox.getByRole('checkbox', { name: '外部审计项目', exact: true }).count(), 1)
    assert.equal(await extBox.getByRole('checkbox', { name: /分管前端/ }).count(), 0)
    assert.equal(await extBox.getByRole('checkbox', { name: /分管后端/ }).count(), 0)

    // 执行 tab: ProjectAccountSection managed account binding
    await click('执行')
    await pickSelect(page, '首选账号 / 网关', '研发专用 AGY 网关')
    await page.getByText(/新对话将通过自定义 API \/ 网关「研发专用 AGY 网关」执行/).waitFor()
    await click('保存账号偏好')
    await wait('已更新项目登录范围')
    const savedScope = host.store.getMeta<{ managedAccountId?: string }>('project-logins', parentProj.id)
    assert.equal(savedScope?.managedAccountId, bindAcct.id)

    assert.deepEqual(errors, [])
  },
)
