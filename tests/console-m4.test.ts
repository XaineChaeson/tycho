import assert from 'node:assert/strict'
import { generateKeyPairSync, sign } from 'node:crypto'
import { mkdir, mkdtemp, readdir, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { chromium } from 'playwright-core'
import { buildWeb } from '../build.ts'
import type { Emit } from '../src/contracts/native.ts'
import { bindDesktopClient } from '../src/host/desktop-bridge.ts'
import { route as inspectRoute } from '../src/host/routes/inspect.ts'
import { route as maintenanceRoute } from '../src/host/maintenance.ts'
import { Host } from '../src/host/server.ts'
import { backupRoute } from '../src/modules/backup.ts'
import { route as wikiRoute } from '../src/modules/wiki/index.ts'
import { route as workRoute } from '../src/modules/work.ts'
import { AgentNode } from '../src/node/node.ts'

const executablePath = process.env.TYCHO_BROWSER
const PNG_1X1 = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+pK3kAAAAASUVORK5CYII=',
  'base64',
)
const MINI_PDF = Buffer.from('%PDF-1.4\n1 0 obj<<>>endobj\ntrailer<<>>\n%%EOF\n', 'utf8')

test('console-m4 static: SW safety rules and zero blocking confirm()', async () => {
  const webDir = join(import.meta.dirname, '..', 'src', 'web')
  const sw = await readFile(join(webDir, 'sw.ts'), 'utf8')
  assert.match(sw, /skipWaiting\(\)/)
  assert.match(sw, /clients\.claim\(\)/)
  assert.match(sw, /tycho-/)
  assert.match(sw, /api\|mcp\|wiki-mcp/)
  const walk = async (dir: string): Promise<string[]> => (await Promise.all((await readdir(dir, { withFileTypes: true })).map((e) => e.isDirectory() ? walk(join(dir, e.name)) : /\.(ts|tsx)$/.test(e.name) ? [join(dir, e.name)] : []))).flat()
  for (const file of await walk(webDir)) {
    const src = await readFile(file, 'utf8')
    assert.doesNotMatch(src, /\b(?:window\.)?confirm\s*\(/, `blocking confirm() in ${file}`)
  }
})

test('console-m4 browser: lightbox, XSS-safe math/mermaid, sidebar, companion, desktop bridge, admission & backup (zh+en)', {
  skip: executablePath ? false : 'Set TYCHO_BROWSER to Chromium/Edge binary',
  timeout: 60000,
}, async t => {
  const data = await mkdtemp(join(tmpdir(), 'tycho-m4-web-'))
  const cleanup: (() => Promise<void>)[] = []
  t.after(async () => {
    for (const fn of cleanup.reverse()) await fn().catch(() => {})
    await rm(data, { recursive: true, force: true, maxRetries: 4 })
  })
  const workspace = join(data, 'work')
  await mkdir(workspace, { recursive: true })
  const secret = 'm4-console-secret-' + crypto.randomUUID()
  const nodeSecret = 'm4-node-secret-' + crypto.randomUUID()
  let emit!: Emit
  let lastTurnId = ''
  const host = new Host({
    data,
    secret,
    nodes: { local: nodeSecret },
    assets: data,
    routes: [inspectRoute, maintenanceRoute, workRoute, wikiRoute, backupRoute()],
  })
  const baseUrl = await host.listen()
  cleanup.push(() => { host.server.closeAllConnections(); return host.close() })
  const node = new AgentNode({
    data,
    id: 'local',
    name: 'DevBox',
    folders: [workspace],
    drivers: [{
      id: 'adapter',
      command: 'fake',
      label: 'MockAgent',
      open: async (c, output) => {
        emit = output
        emit({ type: 'thread', thread: c.thread || 'thr-m4' })
        return {
          async send(v) {
            lastTurnId = v.id
            emit({ type: 'ack', id: v.id })
            emit({ type: 'start', id: v.id, turn: v.id })
          },
          async close() {},
        }
      },
    }],
    url: baseUrl,
    secret: nodeSecret,
  }).start()
  cleanup.push(() => node.close())
  await buildWeb(data)

  // Seed grouped projects, topic, bound Ed25519 desktop client, and pending 6-digit admission
  const pA = host.hub.project({ name: 'Alpha', group: 'Core', order: 0, node: 'local', driver: 'adapter', cwd: workspace })
  const pB = host.hub.project({ name: 'Beta', group: 'Core', order: 1, node: 'local', driver: 'adapter', cwd: workspace })
  host.hub.project({ name: 'Ops', group: 'Infra', order: 0, node: 'local', driver: 'adapter', cwd: workspace })
  const topic = host.hub.topic({ project: pA.id, node: 'local', driver: 'adapter', cwd: workspace, name: 'M4 Thread' })
  const { publicKey, privateKey } = generateKeyPairSync('ed25519')
  const pubPem = publicKey.export({ type: 'spki', format: 'pem' }).toString()
  const installId = 'desktop-m4-test-01'
  bindDesktopClient(host.store, { installId, name: 'Workstation Shell', platform: 'win32', publicKey: pubPem, executionOptIn: true })
  const pendingAdmit = host.auth.createAdmission(host.store, { kind: 'browser', device: 'Tablet Safari', ip: '127.0.0.1' })

  const browser = await chromium.launch({ executablePath, headless: true })
  cleanup.push(() => browser.close())

  // 1. Fresh context testing 6-Digit Device Code login flow end-to-end
  const admitCtx = await browser.newContext({ viewport: { width: 1280, height: 800 } })
  const admitPage = await admitCtx.newPage()
  admitPage.setDefaultTimeout(7000)
  await admitPage.goto(baseUrl)
  await admitPage.getByRole('button', { name: '6位设备码', exact: true }).click()
  await admitPage.getByRole('button', { name: '获取 6 位设备码', exact: true }).click()
  const codeText = (await admitPage.getByText(/^\d{3}\s\d{3}$/).innerText()).replace(/\s+/g, '')
  assert.match(codeText, /^\d{6}$/)
  host.auth.decideAdmission(host.store, { code: codeText, decision: 'approve' })
  await admitPage.getByRole('textbox', { name: '消息' }).waitFor()
  await admitCtx.close()

  // 2. Main desktop context with __TYCHO_DESKTOP__ bridge injected
  const ctx = await browser.newContext({ viewport: { width: 1380, height: 840 } })
  const signFor = (method: string, path: string, ts: number) =>
    sign(null, Buffer.from(`${installId}\n${ts}\n${method}\n${path}`, 'utf8'), privateKey).toString('base64')
  await ctx.exposeFunction('__signDesktop', (method: string, path: string, ts: number) => signFor(method, path, ts))
  await ctx.addInitScript((id: string) => {
    const badgeCalls: number[] = []
    ;(window as any).__badgeCalls = badgeCalls
    ;(window as any).__TYCHO_DESKTOP__ = {
      installId: id,
      platform: 'win32',
      version: '3.0.0',
      signOrigin: ({ method, path, ts }: { method: string; path: string; ts: number }) =>
        (window as any).__signDesktop(method, path, ts),
      setBadge: (n: number) => { badgeCalls.push(n) },
      nodeStatus: () => ({ running: true, nodeId: 'local', version: '3.0.0' }),
    }
  }, installId)

  const page = await ctx.newPage()
  const errors: string[] = []
  page.on('pageerror', e => errors.push(e.message))
  page.setDefaultTimeout(7000)

  const desktopHeaderReq = page.waitForRequest(req => req.url().endsWith('/api/state') && Boolean(req.headers()['x-tycho-desktop-id']))
  await page.goto(baseUrl)
  await page.getByLabel('连接密钥').fill(secret)
  await page.getByRole('button', { name: '连接', exact: true }).click()
  const verifiedReq = await desktopHeaderReq
  assert.equal(verifiedReq.headers()['x-tycho-desktop-id'], installId)
  assert.ok(verifiedReq.headers()['x-tycho-desktop-sig'])
  const editor = page.getByRole('textbox', { name: '消息' })
  await editor.waitFor()

  // Verify signed desktop origin passes Host Ed25519 verification on real API call
  const sendResPromise = page.waitForResponse(res => res.url().endsWith('/api/send') && res.request().method() === 'POST')

  // 3. Attachment Lightbox + Tauri update bar z-index layering (Scenario 10)
  await page.locator('input[type=file]').first().setInputFiles([
    { name: 'img-1.png', mimeType: 'image/png', buffer: PNG_1X1 },
    { name: 'img-2.png', mimeType: 'image/png', buffer: PNG_1X1 },
    { name: 'spec.pdf', mimeType: 'application/pdf', buffer: MINI_PDF },
    { name: 'notes.txt', mimeType: 'text/plain', buffer: Buffer.from('Line 1\nLine 2\n' + 'x'.repeat(2048)) },
  ])
  await page.getByText('notes.txt', { exact: true }).waitFor()
  await editor.fill('Check attachments')
  await editor.press('Enter')
  const sendRes = await sendResPromise
  assert.equal(sendRes.request().headers()['x-tycho-desktop-id'], installId)
  const sendJson = await sendRes.json() as { desktopOrigin?: { thisMachine?: boolean; installId?: string } }
  assert.equal(sendJson.desktopOrigin?.thisMachine, true)
  assert.equal(sendJson.desktopOrigin?.installId, installId)
  const log = page.getByRole('log', { name: '对话记录' })
  await log.getByRole('button', { name: 'img-1.png' }).click()
  const dialog = page.getByRole('dialog')
  await dialog.locator('img').waitFor()
  const zOrder = await page.evaluate(() => {
    const bar = document.createElement('div')
    bar.id = 'tycho-desktop-update-bar'
    bar.style.cssText = 'position:fixed;bottom:16px;left:16px;z-index:var(--z-update,15)'
    document.body.append(bar)
    const pop = document.querySelector('[role="dialog"]')!
    const res = { barZ: Number(getComputedStyle(bar).zIndex), dialogZ: Number(getComputedStyle(pop).zIndex) }
    bar.remove()
    return res
  })
  assert.ok(zOrder.barZ === 15 && zOrder.dialogZ > zOrder.barZ, `Dialog must sit above Tauri update bar: ${JSON.stringify(zOrder)}`)
  await dialog.getByText('1 / 4', { exact: true }).waitFor()
  await page.keyboard.press('ArrowRight')
  await dialog.getByText('2 / 4', { exact: true }).waitFor()
  await dialog.getByRole('heading', { name: 'img-2.png' }).waitFor()
  await page.keyboard.press('ArrowRight')
  const pdfFrame = dialog.locator('iframe[title="spec.pdf"]')
  await pdfFrame.waitFor()
  assert.match((await pdfFrame.getAttribute('src')) ?? '', /^\/api\/file\?id=.+&inline=1$/)
  await page.keyboard.press('ArrowRight')
  await dialog.locator('pre').waitFor()
  assert.equal(await dialog.getByRole('button', { name: '复制内容', exact: true }).isVisible(), true)
  await page.keyboard.press('ArrowLeft')
  await dialog.getByText('3 / 4', { exact: true }).waitFor()
  await dialog.getByRole('button', { name: '关闭', exact: true }).click()

  // 4. XSS-safe LaTeX Math & Mermaid rendering
  const answerMd = [
    'Inline $E = mc^2$ and price \\$50 and code `$raw$` and xss $<img src=x onerror="window.__xss=1">$.',
    '',
    '$$\\frac{\\alpha + \\beta}{2}$$',
    '',
    '```mermaid',
    'graph LR',
    'A["<img src=x onerror=window.__xss=2>"] --> B[Done]',
    '```',
  ].join('\n')
  emit({ type: 'answer', turn: lastTurnId || 'm4-turn', text: answerMd })
  emit({ type: 'end', turn: lastTurnId || 'm4-turn', state: 'completed' })
  await page.locator('.math-inline').first().waitFor()
  await page.locator('.math-block .math-frac').waitFor()
  await page.locator('.mermaid-card .mermaid-svg').waitFor()
  const renderAudit = await page.evaluate(() => ({
    xss: (window as any).__xss,
    badScript: document.querySelectorAll('[role="log"] script, [role="log"] [onerror]').length,
    text: document.querySelector('[role="log"] .markdown')?.textContent || '',
  }))
  assert.equal(renderAudit.xss, undefined)
  assert.equal(renderAudit.badScript, 0)
  assert.match(renderAudit.text, /\$50/)
  assert.match(renderAudit.text, /\$raw\$/)
  await page.locator('.mermaid-card .mermaid-toggle').click()
  assert.equal(await page.locator('.mermaid-card').evaluate(e => e.classList.contains('expanded')), true)

  // 5. Sidebar group collapse, pin, drag handle, and wide-desktop companion pane
  await page.getByRole('button', { name: 'Alpha 的操作', exact: true }).click({ force: true })
  await page.getByRole('button', { name: '置顶', exact: true }).click()
  await page.locator('#sidebar').getByText('置顶', { exact: true }).first().waitFor()

  const coreToggle = page.locator('#sidebar').getByRole('button', { name: /Core/ })
  await coreToggle.click()
  assert.equal(await page.getByTestId(`project-row-${pB.id}`).count(), 0)
  await coreToggle.click()
  assert.equal(await page.getByTestId(`project-row-${pB.id}`).count(), 1)
  assert.ok((await page.getByRole('button', { name: '拖动排序' }).count()) >= 3)

  await page.getByRole('button', { name: '分屏侧栏', exact: true }).click()
  await page.getByRole('button', { name: '关闭分屏', exact: true }).waitFor()
  assert.equal(await editor.isVisible(), true)
  const companion = page.locator('aside').last()
  await companion.getByRole('tab', { name: '文件', exact: true }).click()
  await companion.getByText('img-1.png').waitFor()
  await page.getByRole('button', { name: '关闭分屏', exact: true }).click()
  assert.equal(await page.getByRole('button', { name: '关闭分屏', exact: true }).count(), 0)

  // 5b. Command Palette Ctrl+K Escape dismiss (non-empty query & empty query) + composer placeholder sync on project switch
  await page.keyboard.press('Control+k')
  const palette = page.getByRole('dialog', { name: '搜索' })
  await palette.waitFor()
  await page.keyboard.type('用量')
  await palette.getByText('用量', { exact: true }).first().waitFor()
  await page.keyboard.press('Escape')
  await palette.waitFor({ state: 'hidden' })
  await page.keyboard.press('Control+k')
  await palette.waitFor()
  await page.keyboard.press('Escape')
  await palette.waitFor({ state: 'hidden' })
  await page.locator('#sidebar').getByRole('button', { name: 'Beta', exact: true }).click()
  await page.getByRole('heading', { name: '开始与「Beta」对话' }).waitFor()
  assert.equal(await page.getByRole('textbox', { name: '消息' }).getAttribute('placeholder'), '发消息给「Beta」')

  // 6. Dedicated Settings Shell: Security (6-digit admission, bound desktop revoke, passphrase) & Maintenance (Backup & Doctor)
  await page.locator('#sidebar').getByRole('button', { name: /^设置/ }).click()
  await page.getByRole('button', { name: '安全', exact: true }).click()
  await page.getByText(`准入码 ${pendingAdmit.code}`).waitFor()
  await page.getByRole('button', { name: '批准', exact: true }).click()
  await page.getByText('暂无待批准的设备请求。').waitFor()

  await page.getByText('Workstation Shell').waitFor()
  await page.getByRole('button', { name: '永久吊销', exact: true }).click()
  await page.getByRole('alertdialog').getByRole('button', { name: '永久吊销', exact: true }).click()
  await page.getByText('已永久吊销', { exact: true }).waitFor()

  await page.getByRole('button', { name: '设置口令', exact: true }).click()
  await page.getByRole('dialog').getByLabel('登录口令').fill('my-strong-passphrase')
  await page.getByRole('dialog').getByRole('button', { name: '保存', exact: true }).click()
  await page.getByText('已设置登录口令').first().waitFor()

  await page.getByRole('button', { name: '系统维护', exact: true }).click()
  await page.getByRole('button', { name: '立即备份', exact: true }).click()
  await page.getByText('已创建在线备份').waitFor()
  await page.getByRole('button', { name: '运行巡检', exact: true }).click()
  await page.getByRole('dialog', { name: '巡检结果' }).waitFor()
  await page.getByRole('dialog').getByRole('button', { name: '关闭', exact: true }).first().click()

  // 7. Switch to English and assert zero untranslated Chinese on Maintenance & Security settings
  await page.evaluate(() => localStorage.setItem('tycho.language', 'en'))
  await page.reload({ waitUntil: 'domcontentloaded' })
  await page.getByText('Online Backup & Doctor', { exact: true }).waitFor()
  assert.doesNotMatch(await page.locator('main').innerText(), /[\u4e00-\u9fff]/)
  await page.getByRole('button', { name: 'Security', exact: true }).click()
  await page.getByText('Device Admissions (6-Digit)', { exact: true }).waitFor()
  await page.getByText('Bound Desktop Clients', { exact: true }).waitFor()
  await page.getByText('Sign-in Passphrase', { exact: true }).waitFor()
  const enSecurityText = await page.locator('main').innerText()
  assert.doesNotMatch(enSecurityText, /[\u4e00-\u9fff]/, `untranslated CJK in English security view:\n${enSecurityText}`)

  assert.deepEqual(errors, [])
  await ctx.close()
  assert.ok(topic.id)
})
