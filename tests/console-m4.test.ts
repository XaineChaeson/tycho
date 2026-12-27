import assert from 'node:assert/strict'
import { generateKeyPairSync, sign } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises'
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
  const sw = await readFile(join(import.meta.dirname, '..', 'src', 'web', 'sw.ts'), 'utf8')
  assert.match(sw, /skipWaiting\(\)/)
  assert.match(sw, /clients\.claim\(\)/)
  assert.match(sw, /tycho-static-v1/)
  assert.match(sw, /api\|mcp\|wiki-mcp/)
  for (const file of ['content.ts', 'desktop.ts', 'main.ts', 'ui.ts', 'modules/manage.ts']) {
    const src = await readFile(join(import.meta.dirname, '..', 'src', 'web', file), 'utf8')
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
  const codeText = (await admitPage.locator('.admission-code').innerText()).replace(/\s+/g, '')
  assert.match(codeText, /^\d{6}$/)
  host.auth.decideAdmission(host.store, { code: codeText, decision: 'approve' })
  await admitPage.locator('.composer textarea').waitFor()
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
  await page.locator('input[name=password]').fill(secret)
  await page.getByRole('button', { name: '连接', exact: true }).click()
  const verifiedReq = await desktopHeaderReq
  assert.equal(verifiedReq.headers()['x-tycho-desktop-id'], installId)
  assert.ok(verifiedReq.headers()['x-tycho-desktop-sig'])
  await page.locator('.composer textarea').waitFor()

  // Verify signed desktop origin passes Host Ed25519 verification on real API call
  const sendResPromise = page.waitForResponse(res => res.url().endsWith('/api/send') && res.request().method() === 'POST')

  // 3. Attachment Lightbox: gallery (<- / ->), PDF <iframe sandbox>, long-text preview + copy
  await page.locator('.composer input[type=file]').setInputFiles([
    { name: 'img-1.png', mimeType: 'image/png', buffer: PNG_1X1 },
    { name: 'img-2.png', mimeType: 'image/png', buffer: PNG_1X1 },
    { name: 'spec.pdf', mimeType: 'application/pdf', buffer: MINI_PDF },
    { name: 'notes.txt', mimeType: 'text/plain', buffer: Buffer.from('Line 1\nLine 2\n' + 'x'.repeat(2048)) },
  ])
  await page.getByText('notes.txt', { exact: true }).waitFor()
  await page.locator('.composer textarea').fill('Check attachments')
  await page.locator('.composer textarea').press('Enter')
  const sendRes = await sendResPromise
  assert.equal(sendRes.request().headers()['x-tycho-desktop-id'], installId)
  const sendJson = await sendRes.json() as { desktopOrigin?: { thisMachine?: boolean; installId?: string } }
  assert.equal(sendJson.desktopOrigin?.thisMachine, true)
  assert.equal(sendJson.desktopOrigin?.installId, installId)
  await page.locator('.timeline .attachment').first().waitFor()

  await page.locator('.timeline .attachment', { hasText: 'img-1.png' }).click()
  const dialog = page.locator('dialog.file-window[open]')
  await dialog.locator('img').waitFor()
  await dialog.getByText('1 / 4', { exact: true }).waitFor()
  await page.keyboard.press('ArrowRight')
  await dialog.getByText('2 / 4', { exact: true }).waitFor()
  assert.equal(await dialog.locator('.heading h2').innerText(), 'img-2.png')
  await page.keyboard.press('ArrowRight')
  const pdfFrame = dialog.locator('iframe.preview-pdf')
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
    badScript: document.querySelectorAll('.timeline script, .timeline [onerror]').length,
    text: document.querySelector('.timeline .turn .markdown')?.textContent || '',
  }))
  assert.equal(renderAudit.xss, undefined)
  assert.equal(renderAudit.badScript, 0)
  assert.match(renderAudit.text, /\$50/)
  assert.match(renderAudit.text, /\$raw\$/)
  await page.locator('.mermaid-card .mermaid-toggle').click()
  assert.equal(await page.locator('.mermaid-card').evaluate(e => e.classList.contains('expanded')), true)

  // 5. Sidebar group collapse, pin, 6-dot handle reorder, and wide-desktop companion pane
  await page.locator(`.project-row[data-project-id="${pA.id}"] .more`).click({ force: true })
  await page.getByRole('button', { name: '置顶', exact: true }).click()
  await page.getByRole('button', { name: /置顶/ }).first().waitFor()

  // Collapse Core group and verify Beta hides + persists
  const coreToggle = page.locator('.group-toggle', { hasText: 'Core' })
  await coreToggle.click()
  assert.equal(await page.locator(`.project-row[data-project-id="${pB.id}"]`).count(), 0)
  await coreToggle.click()
  assert.equal(await page.locator(`.project-row[data-project-id="${pB.id}"]`).count(), 1)
  assert.equal(await page.locator('.drag-handle').count() >= 3, true)

  // Companion pane toggle on wide desktop (1380px)
  await page.getByRole('button', { name: '分屏侧栏', exact: true }).click()
  await page.locator('.companion-pane').waitFor()
  assert.equal(await page.locator('.composer textarea').isVisible(), true)
  await page.locator('.companion-tabs').getByRole('button', { name: '文件', exact: true }).click()
  await page.locator('.companion-body').getByText('img-1.png').waitFor()
  await page.getByRole('button', { name: '关闭分屏', exact: true }).click()
  assert.equal(await page.locator('.companion-pane').count(), 0)

  // 6. System View: 6-digit admission approve, Online Backup & Doctor, Bound Desktop Client revoke, Passphrase
  await page.getByRole('button', { name: '系统', exact: true }).click()
  await page.getByText(`准入码 ${pendingAdmit.code}`).waitFor()
  await page.getByRole('button', { name: '批准', exact: true }).click()
  await page.getByText('暂无待批准的设备请求。').waitFor()

  await page.getByRole('button', { name: '立即备份', exact: true }).click()
  await page.getByText('已创建在线备份').waitFor()
  await page.getByRole('button', { name: '运行巡检', exact: true }).click()
  await page.locator('dialog[open] pre').waitFor()
  await page.locator('dialog[open]').getByRole('button', { name: '关闭', exact: true }).click()

  await page.getByText('Workstation Shell').waitFor()
  await page.getByRole('button', { name: '永久吊销', exact: true }).click()
  await page.locator('dialog[open]').getByRole('button', { name: '永久吊销', exact: true }).click()
  await page.getByText('已永久吊销', { exact: true }).waitFor()

  await page.getByRole('button', { name: '设置口令', exact: true }).click()
  await page.locator('dialog[open] input[type=password]').fill('my-strong-passphrase')
  await page.locator('dialog[open]').getByRole('button', { name: '保存', exact: true }).click()
  await page.getByText('已设置登录口令').first().waitFor()

  // 7. Switch to English and assert zero untranslated Chinese on System view
  await page.evaluate(() => localStorage.setItem('tycho.language', 'en'))
  await page.reload({ waitUntil: 'domcontentloaded' })
  await page.getByText('Device Admissions (6-Digit)', { exact: true }).waitFor()
  await page.getByText('Online Backup & Doctor', { exact: true }).waitFor()
  await page.getByText('Bound Desktop Clients', { exact: true }).waitFor()
  await page.getByText('Sign-in Passphrase', { exact: true }).waitFor()
  const enSystemText = await page.locator('#view').innerText()
  assert.doesNotMatch(enSystemText, /[\u4e00-\u9fff]/, `untranslated CJK in English system view:\n${enSystemText}`)

  assert.deepEqual(errors, [])
  await ctx.close()
  assert.ok(topic.id)
})
