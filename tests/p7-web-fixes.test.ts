import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { chromium } from 'playwright-core'
import { buildWeb } from '../build.ts'
import { createHost } from '../src/cli/main.ts'
import type { Emit, Input } from '../src/contracts/native.ts'
import { Handoff } from '../src/modules/handoff.ts'
import { ensureDefaultVault, setGrant, tool as wikiTool } from '../src/modules/wiki/index.ts'
import { AgentNode } from '../src/node/node.ts'
import { parseMermaidFlowchart } from '../src/web/content.ts'
import { trLabel } from '../src/web/i18n.ts'
import { formatQuotaDetails } from '../src/web/modules/accounts.ts'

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

    const assetsDir = join(data, 'public')
    await buildWeb(assetsDir)

    const secret = randomUUID(), nodeSecret = randomUUID(), peerSecret = randomUUID()
    const host = createHost({ data: join(data, 'host'), secret, nodes: { '01NODEALPHA000000000000001': nodeSecret, '01NODEBETA0000000000000002': peerSecret }, assets: assetsDir })
    const url = await host.listen()
    cleanup.push(() => { host.server.closeAllConnections(); return host.close() })

    let emit!: Emit
    const sent: Input[] = []
    const driverOpen = async (cfg: { thread?: string }, output: Emit) => {
      emit = output
      emit({ type: 'thread', thread: cfg.thread || 'th-p7' })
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

    // Seed D-16 schedule fire with status='delivered'
    host.store.putFire({ id: 'timer:delivered-1', rule: 'r-del', project: proj.id, topic: topic.id, at: Date.now(), status: 'delivered', result: 'ok' })

    // Seed D-10 real delivered copy on nodeB so handback can run end-to-end
    const handoff = new Handoff(host.hub, join(data, 'host'))
    const copyTopic = await handoff.copyWorkspace({ topic: topic.id, node: betaId, cwd: peerWorkspace, driver: 'agy', requireChat: false })
    await writeFile(join(copyTopic.cwd, 'README.md'), 'updated on peer\n')

    // Seed D-15 Wiki vault with a long unspaced commit title + read-only grant on roProj
    const vault = await ensureDefaultVault(host.hub, { projects: [proj.id, roProj.id] })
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
    await page.locator('input[name=password]').fill(secret)
    await click('连接')
    await wait('Default')

    // === D-16 DSH/ACP control labels localized in zh-CN ===
    await page.locator('.control.model').click()
    await page.getByLabel('模型', { exact: true }).waitFor({ state: 'visible' })
    await page.getByLabel('推理强度', { exact: true }).waitFor({ state: 'visible' })
    await page.keyboard.press('Escape')

    // === D-04 AGY Turbo ephemeral one-turn UI + D-13 single-line Mermaid + D-14 tool-call dedupe ===
    await page.locator('.control.permission').click()
    await page.getByLabel('模式', { exact: true }).selectOption('turbo')
    await click('应用选择')
    await wait('确认更改原生权限')
    await click('确认应用')
    await page.waitForFunction(() => document.querySelector('.control.permission')?.textContent?.includes('Default → Turbo'))
    assert.equal(host.store.needTopic(topic.id).settings.mode, undefined, 'mode=turbo must NEVER be persisted to topic settings')

    const editor = page.locator('.composer textarea')
    await editor.fill('运行单次 Turbo 与 Mermaid')
    await editor.press('Enter')
    await page.locator('.mermaid-card svg.mermaid-svg').waitFor({ state: 'visible' })
    await page.waitForFunction(() => {
      const t = document.querySelector('.control.permission')?.textContent || ''
      return t.includes('Default') && !t.includes('Turbo')
    })
    assert.equal(sent[0]?.settings?.mode, 'turbo')
    assert.equal(sent[0]?.settings?.confirmTurbo, 'true')
    assert.equal(host.store.needTopic(topic.id).settings.mode, undefined)

    // D-13 SVG labels & D-14 deduplicated steps (3 tc-1 updates -> 1 row, 2 identical -> 1 row = 2 total)
    const svgText = await page.locator('.mermaid-card svg.mermaid-svg').textContent()
    assert.ok(svgText?.includes('Desktop') && svgText?.includes('Tycho3'))
    assert.equal(await page.locator('.turn .process .step').count(), 2)

    // Next normal turn must NOT carry turbo
    await editor.fill('下一条普通消息')
    await editor.press('Enter')
    await wait('NORMAL_OK')
    assert.equal(sent[1]?.settings?.mode, undefined)
    assert.equal(sent[1]?.settings?.confirmTurbo, undefined)

    // === D-05 New-topic Setup navigation race (no jump-back even under concurrent SSE refresh) ===
    await click('新建')
    await wait('开始与「P7验证」对话')
    let delayedOnce = false
    await page.route('**/api/state', async (route) => {
      if (!delayedOnce) {
        delayedOnce = true
        host.hub.changed()
        await new Promise((r) => setTimeout(r, 120))
      }
      await route.continue().catch(() => {})
    })
    await page.locator('.control.location').click()
    await page.getByLabel('工作目录', { exact: true }).waitFor({ state: 'visible' })
    await click('确定')
    await page.locator('dialog.setup-modal').waitFor({ state: 'hidden' })
    await page.unroute('**/api/state')
    await new Promise((r) => setTimeout(r, 250))
    const newHashTopic = new URLSearchParams(new URL(page.url()).hash.slice(1)).get('t')
    assert.ok(newHashTopic && newHashTopic !== 'new' && newHashTopic !== topic.id, `Expected navigation to newly created topic, got: ${newHashTopic}`)

    // === D-06 Quota Card (zero [object Object], resolved machine name) + D-02 Node access re-verify ===
    await click('账号与机器')
    await wait('用量与性能')
    const accountsText = await page.locator('#view').innerText()
    assert.ok(!accountsText.includes('[object Object]'), 'Quota must never render [object Object]')
    assert.ok(!accountsText.includes(alphaId), 'Quota must display machine name, not raw ULID')
    assert.ok(accountsText.includes('主工作机') && accountsText.includes('已用 32%') && accountsText.includes('余额 12.50'))

    await click('机器节点')
    await wait('指纹已变化')
    const betaDetails = page.locator('details.manage-block', { hasText: '远端备机' })
    await betaDetails.locator('select[aria-label="跨机访问策略"]').selectOption('restricted')
    await betaDetails.getByRole('button', { name: '重新核验指纹', exact: true }).click()
    await wait('已重新核验机器指纹')
    const updatedPaired = host.store.getMeta<{ accessMode: string; user: string }>('paired-node-user', betaId)
    assert.equal(updatedPaired?.accessMode, 'restricted')
    assert.notEqual(updatedPaired?.user, 'stale-other-user')

    // === D-07 IM DND Quiet-Hours & Digest panel ===
    await click('外部连接')
    await wait('免打扰与摘要')
    await page.getByLabel('启用免打扰时段').check()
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

    // === D-08 Migrated legacy-local skill + 0-file hint ===
    await click('知识与技能')
    await wait('已迁移的本地技能')
    await wait('health-assistant')
    await wait('尚未拉取远端，点击刷新同步')

    // === D-09 Schedule Next-3-Runs Preview + D-16 modal toast inside open <dialog> + localized delivered ===
    await click('定时')
    await wait('已投递')
    await click('新建定时')
    const schedDialog = page.locator('dialog[open]')
    await schedDialog.getByLabel('频率').selectOption('cron')
    await schedDialog.getByLabel('Cron 表达式').fill('0 9 * * *')
    await schedDialog.getByRole('button', { name: '预览执行时间', exact: true }).click()
    await schedDialog.locator('.schedule-preview small', { hasText: /^3\./ }).waitFor({ state: 'visible' })
    // Trigger modal save error -> toast must mount inside open <dialog>
    await schedDialog.getByLabel('名称').fill('坏定时')
    await schedDialog.getByLabel('消息').fill('ping')
    await schedDialog.getByLabel('Cron 表达式').fill('invalid cron')
    await schedDialog.getByRole('button', { name: '保存', exact: true }).click()
    await schedDialog.locator('.dialog-notices .toast').waitFor({ state: 'visible' })
    await schedDialog.getByRole('button', { name: '关闭', exact: true }).click()

    // === D-10 Transfer provenance & handback UI ===
    await click('P7验证')
    await click('文件')
    await wait('最近移交与副本')
    await click('带回原工作区')
    const hbDialog = page.locator('dialog[open]')
    await wait('确认带回原工作区')
    assert.equal(await hbDialog.getByLabel('原位应用回原工作目录（未改动时直接合并）').isChecked(), true)
    await hbDialog.getByRole('button', { name: '确认带回', exact: true }).click()
    await hbDialog.waitFor({ state: 'hidden' })
    await wait('已原位带回原工作区')

    // === D-15 Wiki read-only hiding & History title overflow ===
    await click('P7只读知识')
    await click('项目知识')
    await wait('只读权限')
    await wait('Doc')
    assert.equal(await page.getByRole('button', { name: '新建页面', exact: true }).count(), 0)
    assert.equal(await page.getByRole('button', { name: '编辑', exact: true }).count(), 0)

    await click('P7验证')
    await click('项目知识')
    await wait('Doc')
    await click('提交历史')
    const histDialog = page.locator('dialog[open]')
    const infoBox = histDialog.locator('.wiki-history-info').first()
    const revertBtn = histDialog.getByRole('button', { name: '回退此提交', exact: true }).first()
    await infoBox.waitFor({ state: 'visible' })
    const [infoRect, btnRect] = await Promise.all([infoBox.boundingBox(), revertBtn.boundingBox()])
    assert.ok(infoRect && btnRect && infoRect.x + infoRect.width <= btnRect.x + 2, `Wiki history title overlapped revert button: ${JSON.stringify({ infoRect, btnRect })}`)
    await histDialog.getByRole('button', { name: '关闭', exact: true }).click()

    assert.deepEqual(errors, [])
  },
)
