import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { chromium } from 'playwright-core'
import { createHost } from '../src/cli/main.ts'
import type { Emit, HarnessAdapter, Input } from '../src/contracts/native.ts'
import { registerAdapter, unregisterAdapter } from '../src/drivers/registry.ts'
import { AgentNode } from '../src/node/node.ts'
import { candidateAssets } from './rig.ts'

const executablePath = process.env.TYCHO_BROWSER

test(
  'web M1: native thread list/preview/in-place rebind, priorThread banner, actual-vs-next controls + risky confirm, live reprobe & sign-in cancel',
  {
    skip: executablePath ? false : 'Set TYCHO_BROWSER to the Chromium binary to run this local integration.',
    timeout: 90000,
  },
  async (t) => {
    const data = await mkdtemp(join(tmpdir(), 'tycho-web-m1-'))
    const cleanup: (() => Promise<void>)[] = []
    t.after(async () => {
      for (const close of cleanup.reverse()) await close()
      await rm(data, { force: true, recursive: true, maxRetries: 5 })
    })

    const workspace = join(data, 'work')
    await mkdir(workspace)

    const adapterId = `web-m1-${randomUUID().slice(0, 8)}`
    let probePhase = 1
    let emit!: Emit
    const sent: Input[] = []
    const errors: string[] = []

    const adapter: HarnessAdapter = {
      id: adapterId,
      label: '测试适配器',
      open: async (cfg, output) => {
        emit = output
        emit({ type: 'thread', thread: cfg.thread || 'th-alpha' })
        emit({
          type: 'controls',
          controls: [
            {
              id: 'custom_perm',
              label: '执行策略',
              category: 'permission',
              actual: 'safe',
              sticky: true,
              warning: 'DSH 权限会被原生端持久记住。',
              options: [
                { id: 'safe', label: '标准审查' },
                { id: 'turbo', label: '完全自动 (Turbo)', risky: true, description: '跳过确认直接执行' },
              ],
            },
            {
              id: 'custom_model',
              label: '模型档位',
              category: 'model',
              actual: 'm1',
              options: [
                { id: 'm1', label: '标准模型' },
                { id: 'm2', label: '高阶模型' },
              ],
            },
            {
              id: 'effort',
              label: '推理强度',
              category: 'effort',
              actual: 'high',
              options: [
                { id: '', label: '默认重置' },
                { id: 'high', label: '高' },
              ],
            },
          ],
        })
        return {
          async send(input) {
            sent.push(input)
            emit({ type: 'ack', id: input.id })
            emit({ type: 'start', id: input.id, turn: input.id })
            emit({ type: 'answer', id: input.id, turn: input.id, text: `收到:${input.text}` })
            emit({ type: 'end', id: input.id, turn: input.id, state: 'completed' })
          },
          async close() {},
        }
      },
      async discover() {
        if (probePhase === 1) {
          return { available: true, version: '1.0.1', login: false }
        }
        return { available: true, version: '2.0.0', login: true, account: 'alice@e***.org', plan: 'pro' }
      },
      signInArgs() {
        return ['-e', 'console.log("https://login.example.com/device ABCD-5678"); setInterval(() => {}, 10000)']
      },
      async listThreads(_installed, cwd) {
        return [
          { id: 'th-alpha', cwd, title: '旧线程甲', turnCount: 2, updatedAt: Date.now() - 60_000 },
          { id: 'th-beta', cwd, title: '新线程乙', active: true, turnCount: 4, updatedAt: Date.now() },
        ]
      },
      async previewThread(_installed, threadId, cwd) {
        if (threadId === 'th-beta') {
          return {
            id: 'th-beta',
            cwd,
            title: '新线程乙预览',
            active: true,
            totalTurns: 4,
            turns: [
              { id: 'u1', role: 'user', text: '预览里的用户消息' },
              { id: 'a1', role: 'assistant', text: '预览里的助手答复' },
            ],
          }
        }
        if (threadId === 'th-legacy-99') {
          return {
            id: 'th-legacy-99',
            cwd,
            title: '旧版历史线程',
            active: false,
            totalTurns: 3,
            turns: [{ id: 'lu1', role: 'user', text: '来自2.9.44的原始问题' }],
          }
        }
        return null
      },
    }

    registerAdapter(adapter)
    cleanup.push(async () => {
      unregisterAdapter(adapterId)
    })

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

    const initialDiscover = await adapter.discover({
      id: 'd-m1',
      adapter: adapterId,
      label: '测试适配器',
      command: process.execPath,
    })
    const node = new AgentNode({
      data: join(data, 'node'),
      id: 'local',
      name: '设备甲',
      folders: [workspace],
      drivers: [
        {
          id: 'd-m1',
          adapter: adapterId,
          command: process.execPath,
          label: '测试适配器',
          open: adapter.open,
          ...initialDiscover,
        },
      ],
      url,
      secret: nodeSecret,
    }).start()
    cleanup.push(() => node.close())

    for (let i = 0; i < 200; i++) {
      if (host.hub.live.has('local')) break
      await new Promise((r) => setTimeout(r, 20))
    }
    assert.ok(host.hub.live.has('local'))

    const project = host.hub.project({ name: 'M1项目', node: 'local', driver: 'd-m1', cwd: workspace })
    const topic = host.hub.topic({ project: project.id, name: '主话题', thread: 'th-alpha' })

    // Create a simulated unbound migrated topic with priorThread metadata
    const unboundId = 'unbound-legacy-topic'
    host.store.putTopic({
      id: unboundId,
      project: project.id,
      name: '待绑定旧话题',
      node: '',
      driver: 'd-m1',
      cwd: workspace,
      settings: {},
      updated: Date.now() - 5000,
    })
    host.store.putMeta(
      'priorThread',
      unboundId,
      { ref: 'th-legacy-99', node: 'local', driver: 'd-m1', cwd: workspace },
      project.id,
    )

    const browser = await chromium.launch({ executablePath, headless: true })
    cleanup.push(() => browser.close())
    const p = await browser.newPage({ viewport: { width: 1380, height: 810 } })
    p.on('pageerror', (e) => errors.push(e.message))
    p.setDefaultTimeout(8000)

    const click = async (name: string) => p.getByRole('button', { name, exact: true }).first().click()
    const wait = async (text: string) => p.getByText(text, { exact: true }).first().waitFor()

    await p.goto(`${url}/#p=${project.id}&v=chat&t=${topic.id}`)
    await p.getByLabel('连接密钥').fill(secret)
    await click('连接')

    // === 1. Control.category routing, sticky warning, inline risky confirm, custom persistent control & 3-state "" effort ===
    const permBtn = p.getByRole('button', { name: /^权限 · / })
    await permBtn.waitFor()
    await permBtn.click()
    await wait('DSH 权限会被原生端持久记住。')

    await p.getByRole('radio', { name: /完全自动 \(Turbo\)/ }).click()
    const confirmDlg = p.getByRole('alertdialog')
    await confirmDlg.waitFor()
    await confirmDlg.getByRole('button', { name: '取消', exact: true }).click()
    await confirmDlg.waitFor({ state: 'hidden' })
    assert.equal(host.store.needTopic(topic.id).settings.custom_perm, undefined)

    await permBtn.click()
    await p.getByRole('radio', { name: /完全自动 \(Turbo\)/ }).click()
    await confirmDlg.waitFor()
    await confirmDlg.getByRole('button', { name: '确认应用', exact: true }).click()
    await confirmDlg.waitFor({ state: 'hidden' })
    await p.getByRole('button', { name: /权限 · 完全自动 \(Turbo\)/ }).waitFor()
    assert.equal(host.store.needTopic(topic.id).settings.custom_perm, 'turbo')

    await p.getByRole('button', { name: /^测试适配器 · 标准模型/ }).click()
    await p.getByRole('group', { name: '推理强度' }).getByRole('button', { name: '默认重置', exact: true }).click()
    await p.keyboard.press('Escape')
    await p.waitForFunction(() => true)
    assert.equal(host.store.needTopic(topic.id).settings.effort, '')

    // === 2. Native thread list, preview & in-place rebind ===
    const topicsCountBefore = host.hub.state().topics.length
    await p.getByRole('button', { name: /^设备甲 · / }).first().click()
    const locSheet = p.getByRole('dialog', { name: '选择执行环境' })
    await locSheet.waitFor()
    await locSheet.getByRole('button', { name: /新线程乙/ }).click()
    await wait('新线程乙预览')
    await wait('预览里的用户消息')
    await wait('预览里的助手答复')

    await locSheet.getByRole('button', { name: '重新绑定当前话题', exact: true }).click()
    await locSheet.waitFor({ state: 'hidden' })
    assert.equal(host.store.needTopic(topic.id).thread, 'th-beta')
    assert.equal(host.hub.state().topics.length, topicsCountBefore)
    assert.equal(new URLSearchParams(new URL(p.url()).hash.slice(1)).get('t'), topic.id)

    // === 3. priorThread banner on unbound migrated topic + one-click preview & bind ===
    await p.goto(`${url}/#p=${project.id}&v=chat&t=${unboundId}`)
    await wait('原线程提示')
    await p.getByText('th-legacy-99').waitFor()
    await click('预览并绑定原线程')
    await locSheet.waitFor()
    await wait('旧版历史线程')
    await wait('来自2.9.44的原始问题')
    assert.equal(await locSheet.getByLabel('原生线程编号（可选）').inputValue(), 'th-legacy-99')

    await locSheet.getByRole('button', { name: '重新绑定当前话题', exact: true }).click()
    await locSheet.waitFor({ state: 'hidden' })
    assert.equal(host.store.needTopic(unboundId).thread, 'th-legacy-99')
    assert.equal(host.store.needTopic(unboundId).node, 'local')
    assert.equal(host.store.getMeta('priorThread', unboundId), undefined)
    await p.getByText('原线程提示', { exact: true }).waitFor({ state: 'hidden' })

    // === 4. Live Machine Re-probe & Sign-in Cancel (Settings Shell -> Nodes -> NodeSheet) ===
    await p.locator('#sidebar').getByRole('button', { name: /^设置/ }).click()
    await click('节点与工具')
    await click('设备甲')
    const nodeSheet = p.getByRole('dialog', { name: '设备甲' })
    await nodeSheet.getByText('测试适配器 1.0.1', { exact: true }).waitFor()
    await nodeSheet.getByText('尚未登录', { exact: true }).waitFor()

    probePhase = 2
    await nodeSheet.getByRole('button', { name: '重新探测', exact: true }).click()
    await nodeSheet.getByText('测试适配器 2.0.0', { exact: true }).waitFor()
    await nodeSheet.getByText('alice@e***.org · 已登录', { exact: true }).waitFor()

    let cancelRequested = false
    await p.route('**/api/sign-in/cancel', async (route) => {
      cancelRequested = true
      await route.continue()
    })
    await nodeSheet.getByRole('button', { name: '重新登录', exact: true }).first().click()
    const signInDlg = p.getByRole('dialog', { name: '登录 测试适配器' })
    await signInDlg.getByRole('link', { name: '打开登录页面', exact: true }).waitFor()
    await signInDlg.getByRole('button', { name: '取消', exact: true }).click()
    await signInDlg.waitFor({ state: 'hidden' })
    assert.equal(cancelRequested, true, 'Cancelling sign-in modal must call POST /api/sign-in/cancel')
    await p.unroute('**/api/sign-in/cancel')

    assert.deepEqual(errors, [])
  },
)
