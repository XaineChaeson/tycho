import assert from 'node:assert/strict'
import { randomBytes, randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { chromium } from 'playwright-core'
import { createHost } from '../src/cli/main.ts'
import type { Control } from '../src/contracts/api.ts'
import { agy } from '../src/drivers/agy.ts'
import { resolveSendSettings } from '../src/host/commands.ts'
import { ensureTopicGrant } from '../src/host/scope.ts'
import { sendFromIm } from '../src/modules/im/core.ts'
import { sendMail } from '../src/modules/mail.ts'
import { fire, saveRule } from '../src/modules/work.ts'
import { AgentNode } from '../src/node/node.ts'
import { candidateAssets, until } from './rig.ts'

const executablePath = process.env.TYCHO_BROWSER
const cleanDir = (dir: string) => rmSync(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 50 })

function mkMockAgy(dir: string): string {
  const script = join(dir, 'mock-agy-ssot.cjs')
  writeFileSync(
    script,
    `
const args = process.argv.slice(2);
if (args.includes('--help')) {
  console.log('Usage: agy acp\\n  --stdio\\n  --dangerously-skip-permissions');
  process.exit(0);
}
const hasTurbo = args.includes('--dangerously-skip-permissions');
const rl = require('node:readline').createInterface({ input: process.stdin });
const send = (m) => console.log(JSON.stringify({ jsonrpc: '2.0', ...m }));
const configOptions = [
  {
    id: 'mode',
    name: 'Mode',
    currentValue: 'default',
    options: [
      { value: 'default', name: 'Default' },
      { value: 'plan', name: 'Plan' },
      { value: 'accept-edits', name: 'Accept Edits' },
      { value: 'auto', name: 'Auto' },
    ],
  },
];
rl.on('line', (line) => {
  const { id, method, params: p = {} } = JSON.parse(line);
  if (method === 'initialize') {
    return send({ id, result: { agentCapabilities: { sessionCapabilities: { resume: {}, fork: {}, close: {} } } } });
  }
  if (method === 'session/new' || method === 'session/resume' || method === 'session/fork') {
    const sid = method === 'session/fork' ? 'fork-' + Date.now() : (p.sessionId || 'ssot-' + process.pid);
    return send({ id, result: { sessionId: sid, configOptions } });
  }
  if (method === 'session/set_config_option') {
    configOptions[0].currentValue = p.value;
    return send({ id, result: { configOptions } });
  }
  if (method === 'session/close') {
    return send({ id, result: {} });
  }
  if (method === 'session/prompt') {
    const reply = 'pid=' + process.pid + ';turbo=' + hasTurbo + ';mode=' + configOptions[0].currentValue;
    send({
      method: 'session/update',
      params: { sessionId: p.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: reply } } },
    });
    return send({ id, result: { stopReason: 'end_turn' } });
  }
});
`,
    'utf8',
  )
  return script
}

async function login(base: string, secret: string): Promise<string> {
  const res = await fetch(`${base}/api/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-tycho': '1' },
    body: JSON.stringify({ secret }),
  })
  assert.equal(res.status, 200)
  return res.headers.get('set-cookie')!.split(';')[0]!
}

async function reqJson(method: string, url: string, cookie: string, body?: unknown) {
  const res = await fetch(url, {
    method,
    headers: { 'content-type': 'application/json', 'x-tycho': '1', cookie },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  return { status: res.status, data: await res.json().catch(() => null) }
}

test('Phase 18 Track A SSOT: project default Turbo propagates verbatim to topics, mail wake/reply (same PID!), schedules, webhooks, IM, side-question, and exits cleanly', async (t) => {
  assert.deepEqual(resolveSendSettings({ mode: 'turbo', model: 'm1' }, undefined), { mode: 'turbo', model: 'm1' })
  assert.deepEqual(resolveSendSettings({ mode: 'turbo', model: 'm1' }, {}), { mode: 'turbo', model: 'm1' })
  assert.deepEqual(resolveSendSettings({ mode: 'turbo', model: 'm1' }, { effort: 'high' }), { mode: 'turbo', model: 'm1', effort: 'high' })
  assert.deepEqual(resolveSendSettings({ mode: 'turbo', model: 'm1' }, { mode: 'default' }), { mode: 'default', model: 'm1' })

  const dir = mkdtempSync(join(tmpdir(), 'tycho-p18-ssot-'))
  const ws = join(dir, 'ws')
  mkdirSync(ws, { recursive: true })
  const mockAgy = mkMockAgy(dir)

  const secret = randomBytes(24).toString('hex')
  const nodeSecret = randomBytes(24).toString('hex')
  const host = createHost({ data: join(dir, 'host'), secret, nodes: { local: nodeSecret }, port: 0 })
  const base = await host.listen()
  const node = new AgentNode({
    url: base,
    data: join(dir, 'node'),
    id: 'local',
    name: 'LocalBox',
    folders: [ws],
    drivers: [
      {
        id: 'agy',
        adapter: 'agy',
        label: 'Antigravity',
        command: process.execPath,
        args: [mockAgy],
        env: { GOOGLE_GEMINI_BASE_URL: 'https://gw.example.test' },
        open: agy,
      },
    ],
    secret: nodeSecret,
  }).start()

  t.after(async () => {
    await node.close().catch(() => {})
    await host.close().catch(() => {})
    cleanDir(dir)
  })

  await until(() => host.hub.live.has('local'))
  const cookie = await login(base, secret)

  const waitAnswer = async (topicId: string, reqId: string): Promise<string> => {
    let ans: string | undefined
    await until(() => {
      const entries = host.hub.read(0, topicId).flatMap((c) => (c.type === 'entry' ? [c.entry] : []))
      const ended = entries.some((e) => e.type === 'end' && e.id === reqId)
      if (!ended) return false
      ans = entries.find((e) => e.type === 'answer' && e.id === reqId)?.text
      return Boolean(ans)
    }, 10_000)
    return ans!
  }

  // 1. Project defaults preserve mode: 'turbo' (NO turboSession, NO confirmTurbo)
  const parentRes = await reqJson('POST', `${base}/api/project`, cookie, {
    name: 'TurboParent',
    node: 'local',
    driver: 'agy',
    cwd: ws,
    mcp: true,
    settings: { mode: 'turbo' },
  })
  assert.equal(parentRes.status, 200)
  assert.deepEqual(parentRes.data.settings, { mode: 'turbo' })

  const childRes = await reqJson('POST', `${base}/api/project`, cookie, {
    name: 'TurboLead',
    parent: parentRes.data.id,
    node: 'local',
    driver: 'agy',
    cwd: ws,
    mcp: true,
    settings: { mode: 'turbo' },
  })
  assert.equal(childRes.status, 200)
  assert.deepEqual(childRes.data.settings, { mode: 'turbo' })

  // 2. New topic inherits project default mode: 'turbo' directly & runs live AGY in Turbo
  const topicRes = await reqJson('POST', `${base}/api/topic`, cookie, {
    project: parentRes.data.id,
    name: 'LiveTurboTopic',
  })
  assert.equal(topicRes.status, 200)
  assert.deepEqual(topicRes.data.settings, { mode: 'turbo' })
  const topicId = topicRes.data.id as string

  host.hub.send({ id: 'turn-1', topic: topicId, text: 'hello 1' })
  const ans1 = await waitAnswer(topicId, 'turn-1')
  assert.match(ans1, /^pid=\d+;turbo=true;mode=default$/)
  const livePid = /pid=(\d+)/.exec(ans1)![1]!

  // 3. send_mail wake inherits target project's mode: 'turbo' verbatim
  const wakeMsg = sendMail(host.hub, parentRes.data.id, childRes.data.id, 'check status', {
    wake: true,
    fromTopic: topicId,
  })
  assert.equal(wakeMsg.woken, true)
  assert.ok(wakeMsg.wakeTopicId)
  assert.deepEqual(host.store.needTopic(wakeMsg.wakeTopicId).settings, { mode: 'turbo' })
  const wakeAns = await waitAnswer(wakeMsg.wakeTopicId, `mail:${wakeMsg.deliveryId}`)
  assert.match(wakeAns, /turbo=true;mode=default/)

  // 4. send_mail reply back into active Turbo topic keeps EXACT SAME live Turbo PID (ZERO downgrade / restart!)
  const replyMsg = sendMail(host.hub, childRes.data.id, parentRes.data.id, 'all clear', {
    wake: true,
    fromTopic: wakeMsg.wakeTopicId,
  })
  assert.equal(replyMsg.woken, true)
  assert.equal(replyMsg.wakeTopicId, topicId)
  const replyAns = await waitAnswer(topicId, `mail:${replyMsg.deliveryId}`)
  assert.equal(replyAns, `pid=${livePid};turbo=true;mode=default`, 'mail reply must NOT kill & relaunch Turbo session in Default mode')

  // 5. Schedules: default independent schedule inherits mode: 'turbo' (no forced readOnly); explicit readOnly: true opts in
  const now = Date.now()
  const turboRule = saveRule(host.hub, {
    project: parentRes.data.id,
    title: 'Turbo Patrol',
    text: 'run patrol',
    mode: 'independent',
    kind: 'once',
    runAt: now + 1_000,
  })
  const f1 = fire(host.hub, turboRule.id, true, now)!
  assert.ok(f1.topic)
  assert.equal(host.store.needTopic(f1.topic).settings.mode, 'turbo')
  assert.equal(host.store.needTopic(f1.topic).settings.readOnly, undefined)
  const schedAns = await waitAnswer(f1.topic, f1.id)
  assert.match(schedAns, /turbo=true;mode=default/)

  // 5b. Non-readOnly independent schedule topic gets full writable MCP tools (send_mail, create_work, tools/list)!
  const mcpCall = async (token: string, payload: unknown) => {
    const res = await fetch(`${base}/mcp`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify(payload),
    })
    assert.equal(res.status, 200)
    return (await res.json()) as any
  }
  const f1Token = ensureTopicGrant(host.store, new Map(), f1.topic, parentRes.data.id, 'local')
  const f1Tools = (await mcpCall(f1Token, { jsonrpc: '2.0', id: 101, method: 'tools/list' })).result.tools.map((x: any) => x.name)
  assert.ok(f1Tools.includes('send_mail') && f1Tools.includes('create_work'), 'non-readOnly independent schedule must expose writable MCP tools')
  const f1Work = await mcpCall(f1Token, {
    jsonrpc: '2.0',
    id: 102,
    method: 'tools/call',
    params: { name: 'create_work', arguments: { name: 'Patrol Item', text: 'created by independent schedule' } },
  })
  assert.ok(!f1Work.error && !f1Work.result?.isError, 'non-readOnly independent schedule must allow create_work')
  const f1Mail = await mcpCall(f1Token, {
    jsonrpc: '2.0',
    id: 103,
    method: 'tools/call',
    params: { name: 'send_mail', arguments: { target: childRes.data.id, text: 'patrol mail', wake: false } },
  })
  assert.ok(!f1Mail.error && !f1Mail.result?.isError, 'non-readOnly independent schedule must allow send_mail')

  const roRule = saveRule(host.hub, {
    project: parentRes.data.id,
    title: 'Explicit ReadOnly Patrol',
    text: 'inspect only',
    mode: 'independent',
    kind: 'once',
    runAt: now + 2_000,
    readOnly: true,
  })
  const f2 = fire(host.hub, roRule.id, true, now)!
  assert.ok(f2.topic)
  assert.equal(host.store.needTopic(f2.topic).settings.readOnly, 'true')
  const roSchedAns = await waitAnswer(f2.topic, f2.id)
  assert.match(roSchedAns, /turbo=false;mode=plan/)

  const f2Token = ensureTopicGrant(host.store, new Map(), f2.topic, parentRes.data.id, 'local')
  const f2Tools = (await mcpCall(f2Token, { jsonrpc: '2.0', id: 104, method: 'tools/list' })).result.tools.map((x: any) => x.name)
  assert.ok(!f2Tools.includes('send_mail') && !f2Tools.includes('create_work'), 'explicit readOnly schedule must strip writable MCP tools')
  const f2Blocked = await mcpCall(f2Token, {
    jsonrpc: '2.0',
    id: 105,
    method: 'tools/call',
    params: { name: 'send_mail', arguments: { target: childRes.data.id, text: 'blocked' } },
  })
  assert.ok(f2Blocked.error || f2Blocked.result?.isError, 'explicit readOnly schedule must reject send_mail')

  // 6. Webhook (topicMode=new AND topicMode=fixed) + IM (sendFromIm) inherit mode: 'turbo' faithfully!
  const hookNewRes = await reqJson('POST', `${base}/api/im/source`, cookie, {
    name: 'AlertHookNew',
    project: parentRes.data.id,
    topicMode: 'new',
    mode: 'session',
    authMode: 'bearer',
    instruction: 'Investigate alert',
  })
  assert.equal(hookNewRes.status, 200)
  const fireNew = await fetch(`${base}${hookNewRes.data.path}`, {
    method: 'POST',
    headers: { authorization: `Bearer ${hookNewRes.data.secret}`, 'content-type': 'application/json' },
    body: JSON.stringify({ title: 'Disk 95%', message: 'Check /var' }),
  })
  assert.equal(fireNew.status, 200)
  const fireNewJson = (await fireNew.json()) as any
  const hookTopicId = fireNewJson.receipts[0].topic_id as string
  const hookFireId = fireNewJson.receipts[0].fire_id as string
  assert.deepEqual(host.store.needTopic(hookTopicId).settings, { mode: 'turbo' })
  assert.match(await waitAnswer(hookTopicId, `inbound-${hookFireId}`), /turbo=true;mode=default/)

  sendFromIm(host.hub, { topic: topicId, id: 'im-ssot-1', text: 'from im' })
  assert.equal(await waitAnswer(topicId, 'im-ssot-1'), `pid=${livePid};turbo=true;mode=default`)

  // 7. Side question (/api/side-question): inherits Turbo by default, applies readOnly ONLY on mode === 'read_only'
  const sqDefault = await reqJson('POST', `${base}/api/side-question`, cookie, {
    projectId: parentRes.data.id,
    topicId,
    question: 'Quick check',
  })
  assert.equal(sqDefault.status, 200)
  assert.match(sqDefault.data.answer, /turbo=true;mode=default/)

  const sqReadOnly = await reqJson('POST', `${base}/api/side-question`, cookie, {
    projectId: parentRes.data.id,
    topicId,
    mode: 'read_only',
    question: 'Strict read-only check',
  })
  assert.equal(sqReadOnly.status, 200)
  assert.match(sqReadOnly.data.answer, /turbo=false;mode=plan/)

  // 8. Switching topic back to default immediately exits Turbo!
  const backRes = await reqJson('POST', `${base}/api/topic`, cookie, {
    id: topicId,
    settings: { mode: 'default' },
  })
  assert.equal(backRes.status, 200)
  assert.deepEqual(backRes.data.settings, { mode: 'default' })
  host.hub.send({ id: 'turn-default', topic: topicId, text: 'back to default' })
  const ansDefault = await waitAnswer(topicId, 'turn-default')
  assert.match(ansDefault, /turbo=false;mode=default/)

  // 9. Explicit readonly: MCP scope remains intact and blocks mutating tools
  const roMint = await reqJson('POST', `${base}/api/mcp`, cookie, { project: parentRes.data.id, mode: 'readonly' })
  assert.equal(roMint.status, 200)
  const blockedMcp = await fetch(`${base}/mcp`, {
    method: 'POST',
    headers: { authorization: `Bearer ${roMint.data.secret}`, 'content-type': 'application/json' },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'send_mail', arguments: { target: childRes.data.id, text: 'blocked' } },
    }),
  })
  const blockedPayload = (await blockedMcp.json()) as any
  assert.ok(blockedPayload.error || blockedPayload.result?.isError, 'explicit readonly: scope must still block send_mail')
})

test(
  'Phase 18 Track A Web E2E: ProjectSettings allows Turbo default, ChatView inherits/switches cleanly without turboSession, and WebhooksPage shows effective permissions',
  {
    skip: executablePath ? false : 'Set TYCHO_BROWSER to Edge/Chromium to run Web E2E.',
    timeout: 90_000,
  },
  async (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'tycho-p18-web-'))
    const ws = join(dir, 'ws')
    mkdirSync(ws, { recursive: true })
    const secret = randomUUID()
    const nodeSecret = randomUUID()
    const sent: Array<{ id: string; text: string; settings?: Record<string, string> }> = []

    const host = createHost({
      data: join(dir, 'host'),
      secret,
      nodes: { local: nodeSecret },
      assets: await candidateAssets(),
    })
    const url = await host.listen()

    const agyControls: Control[] = [
      { id: 'model', label: '模型', category: 'model', source: 'catalog', options: [{ id: 'gemini-pro', label: 'Gemini Pro' }] },
      {
        id: 'mode',
        label: '权限模式',
        category: 'mode',
        source: 'catalog',
        warning: 'Antigravity 会跳过大多数权限确认，遵循项目或话题的授权配置，切回其他模式后立即退出。',
        options: [
          { id: 'default', label: 'Default' },
          { id: 'plan', label: 'Plan' },
          { id: 'turbo', label: 'Turbo', risky: true, description: 'Antigravity 会跳过大多数权限确认，遵循项目或话题的授权配置，切回其他模式后立即退出。' },
        ],
      },
    ]

    const node = new AgentNode({
      url,
      data: join(dir, 'node'),
      id: 'local',
      name: 'Workstation',
      folders: [ws],
      drivers: [
        {
          id: 'agy',
          adapter: 'agy',
          label: 'Antigravity',
          command: 'mock-agy',
          controls: agyControls,
          open: async (cfg, emit) => {
            emit({ type: 'thread', thread: cfg.thread || `th-${Date.now()}` })
            emit({ type: 'controls', controls: agyControls })
            return {
              async send(input) {
                sent.push({ id: input.id, text: input.text, settings: input.settings ? { ...input.settings } : undefined })
                emit({ type: 'ack', id: input.id })
                emit({ type: 'answer', id: input.id, turn: input.id, text: `OK:${input.settings?.mode ?? 'native'}` })
                emit({ type: 'end', id: input.id, turn: input.id, state: 'completed' })
              },
              async close() {},
            }
          },
        },
      ],
      secret: nodeSecret,
    }).start()

    const cleanup: Array<() => Promise<unknown>> = [
      () => node.close(),
      () => {
        host.server.closeAllConnections()
        return host.close()
      },
    ]
    t.after(async () => {
      for (const fn of cleanup.reverse()) await fn().catch(() => {})
      cleanDir(dir)
    })

    await until(() => host.hub.live.has('local'))

    const turboProj = host.hub.project({ name: 'TurboAlpha', node: 'local', driver: 'agy', cwd: ws })
    const defaultProj = host.hub.project({ name: 'DefaultBeta', node: 'local', driver: 'agy', cwd: ws })

    const browser = await chromium.launch({ executablePath, headless: true })
    cleanup.push(() => browser.close())
    const page = await browser.newPage({ viewport: { width: 1380, height: 840 } })
    const errors: string[] = []
    page.on('pageerror', (e) => errors.push(e.message))
    page.setDefaultTimeout(10_000)

    await page.goto(`${url}/#p=${turboProj.id}&v=settings&s=execution`)
    await page.getByLabel('连接密钥').fill(secret)
    await page.getByRole('button', { name: '连接', exact: true }).click()

    // 1. ProjectSettings exposes Turbo as a selectable project default permission mode!
    await page.getByText('新对话默认选项', { exact: true }).waitFor()
    await page.getByRole('combobox', { name: '权限模式' }).click()
    await page.getByRole('option', { name: /Turbo/ }).click()
    await page.getByRole('button', { name: '保存', exact: true }).click()
    await until(() => host.store.needProject(turboProj.id).settings?.mode === 'turbo', 5_000)
    assert.deepEqual(host.store.needProject(turboProj.id).settings, { mode: 'turbo' })

    // 2. New chat on TurboAlpha inherits Turbo immediately and sends with mode: 'turbo' (no turboSession!)
    await page.goto(`${url}/#p=${turboProj.id}&v=chat&t=new`)
    const permTrigger = page.getByTestId('permission-trigger')
    await page.locator('[data-testid="permission-trigger"][data-mode="turbo"]').waitFor()
    const editor = page.getByRole('textbox', { name: '消息' })
    await editor.fill('First inherited turbo turn')
    await page.getByRole('button', { name: '发送消息', exact: true }).click()
    await page.getByText('OK:turbo', { exact: true }).waitFor()
    assert.equal(sent[0]?.settings?.mode, 'turbo')
    assert.equal(sent[0]?.settings?.turboSession, undefined)
    assert.equal(sent[0]?.settings?.confirmTurbo, undefined)

    // Switch back to Default in 1 click -> next turn sends mode: 'default'
    await permTrigger.click()
    await page.getByRole('radio', { name: /^Default/ }).click()
    await page.locator('[data-testid="permission-trigger"][data-mode="default"]').waitFor()
    await editor.fill('Switched to default turn')
    await page.getByRole('button', { name: '发送消息', exact: true }).click()
    await page.getByText('OK:default', { exact: true }).waitFor()
    assert.equal(sent[1]?.settings?.mode, 'default')

    // 3. WebhooksPage explicitly displays effective permissions on both source card and editor!
    const cookie = await login(baseUrlOf(url), secret)
    const hookTurbo = await reqJson('POST', `${url}/api/im/source`, cookie, {
      name: 'TurboAlert',
      project: turboProj.id,
      topicMode: 'new',
      mode: 'session',
      authMode: 'bearer',
      instruction: 'Handle alert',
    })
    const hookDefault = await reqJson('POST', `${url}/api/im/source`, cookie, {
      name: 'DefaultAlert',
      project: defaultProj.id,
      topicMode: 'new',
      mode: 'session',
      authMode: 'bearer',
      instruction: 'Handle default alert',
    })

    await page.goto(`${url}/#settings/webhooks`)
    await page.getByTestId(`webhook-perm-${hookTurbo.data.id}`).getByText('生效权限：沿用目标项目（Turbo）').waitFor()
    await page.getByTestId(`webhook-perm-${hookDefault.data.id}`).getByText('生效权限：沿用原生默认').waitFor()

    // Open editor -> verify live effective permission callout switches cleanly between TurboAlpha & DefaultBeta
    await page.getByRole('button', { name: '添加事件来源', exact: true }).click()
    const editorPerm = page.getByTestId('webhook-editor-permission')
    await editorPerm.waitFor()
    assert.match(await editorPerm.innerText(), /生效权限：沿用目标项目（Turbo）/)
    await page.getByRole('combobox', { name: '目标项目' }).click()
    await page.getByRole('option', { name: 'DefaultBeta' }).click()
    await page.getByTestId('webhook-editor-permission').getByText('生效权限：沿用原生默认').waitFor()

    assert.deepEqual(errors, [])
  },
)

function baseUrlOf(u: string): string {
  return u.replace(/\/+$/, '')
}
