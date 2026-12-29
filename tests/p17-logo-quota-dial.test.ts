import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { chromium, type Page } from 'playwright-core'
import { createHost } from '../src/cli/main.ts'
import { AgentNode } from '../src/node/node.ts'
import { candidateAssets, until } from './rig.ts'

const executablePath = process.env.TYCHO_BROWSER
const screenshotDir = process.env.P17_SCREENSHOT_DIR || ''

async function snap(page: Page, name: string) {
  if (!screenshotDir) return
  await mkdir(screenshotDir, { recursive: true })
  await page.evaluate(async () => {
    const anims = document.getAnimations()
    if (anims.length) await Promise.allSettled(anims.map((a) => a.finished))
  })
  await page.screenshot({ path: join(screenshotDir, name), fullPage: false })
}

async function assertLogoSvg(page: Page, scopeSelector: string, expectedSize: number) {
  const info = await page.evaluate(
    ({ sel, size }) => {
      const root = document.querySelector(sel)
      if (!root) return { ok: false as const, reason: `Missing scope ${sel}` }
      const svg = root.querySelector('svg[data-testid="tycho-logo"]') as SVGSVGElement | null
      if (!svg) return { ok: false as const, reason: `Missing tycho-logo SVG in ${sel}` }
      const rect = svg.querySelector('rect')
      const path = svg.querySelector('path')
      const circle = svg.querySelector('circle')
      if (!rect || !path || !circle) {
        return { ok: false as const, reason: `Expected rect+path+circle inside ${sel}` }
      }
      const box = svg.getBoundingClientRect()
      const rectFill = getComputedStyle(rect).fill
      const pathStroke = getComputedStyle(path).stroke
      const circleFill = getComputedStyle(circle).fill
      return {
        ok: true as const,
        width: Math.round(box.width),
        height: Math.round(box.height),
        expectedSize: size,
        rx: rect.getAttribute('rx'),
        d: path.getAttribute('d'),
        cx: circle.getAttribute('cx'),
        cy: circle.getAttribute('cy'),
        r: circle.getAttribute('r'),
        rectFill,
        pathStroke,
        circleFill,
      }
    },
    { sel: scopeSelector, size: expectedSize },
  )
  assert.equal(info.ok, true, info.ok ? '' : info.reason)
  assert.equal(info.width, expectedSize, `Logo width in ${scopeSelector}`)
  assert.equal(info.height, expectedSize, `Logo height in ${scopeSelector}`)
  assert.equal(info.rx, '21')
  assert.equal(info.d, 'M24 33h52M50 33v41')
  assert.equal(info.cx, '74')
  assert.equal(info.cy, '60')
  assert.equal(info.r, '7')
  assert.ok(info.rectFill && info.rectFill !== 'none', `Expected filled rect, got ${info.rectFill}`)
  assert.ok(info.pathStroke && info.pathStroke !== 'none', `Expected stroked path, got ${info.pathStroke}`)
  assert.ok(info.circleFill && info.circleFill !== 'none', `Expected filled circle, got ${info.circleFill}`)
  assert.notEqual(info.rectFill, info.pathStroke, 'Logo T stroke must contrast with squircle fill')
}

async function assertNoOverflow(page: Page, label: string) {
  const metrics = await page.evaluate(() => {
    const sidebar = document.querySelector('#sidebar') as HTMLElement | null
    const dial = document.querySelector('[data-testid="sidebar-quota-dial"]') as HTMLElement | null
    const rows = [...document.querySelectorAll('[data-testid="quota-dial-row"]')] as HTMLElement[]
    const dialRect = dial?.getBoundingClientRect()
    const rowOverflows = dialRect
      ? rows.filter((r) => r.getBoundingClientRect().right > dialRect.right + 1 || r.scrollWidth > r.clientWidth + 1).length
      : 0
    return {
      docOverflow: document.documentElement.scrollWidth - window.innerWidth,
      sidebarOverflow: sidebar ? sidebar.scrollWidth - sidebar.clientWidth : -1,
      dialOverflow: dial ? dial.scrollWidth - dial.clientWidth : -1,
      rowCount: rows.length,
      rowOverflows,
    }
  })
  assert.ok(metrics.docOverflow <= 1, `[${label}] Document horizontal overflow: ${metrics.docOverflow}px`)
  assert.ok(metrics.sidebarOverflow <= 1, `[${label}] Sidebar horizontal overflow: ${metrics.sidebarOverflow}px`)
  assert.ok(metrics.dialOverflow <= 1, `[${label}] Quota dial horizontal overflow: ${metrics.dialOverflow}px`)
  assert.equal(metrics.rowOverflows, 0, `[${label}] Quota dial row overflow`)
}

test(
  'P17 web E2E: TychoLogo brand SVG across LoginGate/Sidebar/SettingsShell + deduplicated SidebarQuotaDial widget',
  {
    skip: executablePath ? false : 'Set TYCHO_BROWSER to Chromium/Edge binary',
    timeout: 90_000,
  },
  async (t) => {
    const data = await mkdtemp(join(tmpdir(), 'tycho-p17-logo-quota-'))
    const cleanup: Array<() => Promise<void>> = []
    t.after(async () => {
      for (const close of cleanup.reverse()) await close().catch(() => {})
      await rm(data, { recursive: true, force: true, maxRetries: 6 })
    })

    const wsWin = join(data, 'ws-win')
    const wsMac = join(data, 'ws-mac')
    const wsOff = join(data, 'ws-off')
    await Promise.all([wsWin, wsMac, wsOff].map((dir) => mkdir(dir, { recursive: true })))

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

    const reset5h = Date.now() + 3 * 3600 * 1000
    const reset7d = Date.now() + 4 * 24 * 3600 * 1000
    const makeUsage = (primaryRem: number, secondaryRem: number) => ({
      rateLimits: {
        limitId: 'primary',
        primary: { remainingPercent: primaryRem, windowDurationMins: 300, resetsAt: reset5h },
        secondary: { remainingPercent: secondaryRem, windowDurationMins: 10080, resetsAt: reset7d },
      },
    })

    // Seed workspace projects so Sidebar looks realistic
    const mainProj = host.hub.project({ name: '量化投研控制台', group: '投研', node: 'node-win', driver: 'agy', cwd: wsWin })
    host.hub.project({ name: '多机调度核心', group: '工程', node: 'node-win', driver: 'codex', cwd: wsWin })
    host.hub.project({ name: '策略回测管线', group: '投研', node: 'node-mac', driver: 'agy', cwd: wsMac })

    const browser = await chromium.launch({ executablePath, headless: true })
    cleanup.push(() => browser.close())
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 2 })
    const errors: string[] = []
    page.on('pageerror', (e) => errors.push(e.message))
    page.setDefaultTimeout(10_000)

    // -------------------------------------------------------------------------
    // 1. LoginGate: TychoLogo (26px) in Light & Dark
    // -------------------------------------------------------------------------
    await page.goto(`${url}/#p=${mainProj.id}&v=chat&t=new`)
    await page.locator('#gate').waitFor({ state: 'visible' })
    await assertLogoSvg(page, '#gate', 26)
    await snap(page, '01-login-light.png')

    await page.evaluate(() => {
      document.documentElement.dataset.theme = 'dark'
    })
    await assertLogoSvg(page, '#gate', 26)
    await snap(page, '02-login-dark.png')
    await page.evaluate(() => {
      document.documentElement.dataset.theme = 'light'
    })

    // Sign in and verify empty quota state renders NULL (zero empty card clutter)
    await page.getByLabel('连接密钥').fill(secret)
    await page.getByRole('button', { name: '连接', exact: true }).click()
    await page.locator('#sidebar').waitFor({ state: 'visible' })
    await assertLogoSvg(page, '#sidebar', 22)
    assert.equal(await page.getByTestId('sidebar-quota-dial').count(), 0, 'Empty quota state must render null')

    // -------------------------------------------------------------------------
    // 2. Connect 2 online machines + 1 offline machine sharing 1 Codex + 1 AGY
    // -------------------------------------------------------------------------
    const nodeWin = new AgentNode({
      data: join(data, 'node-win'),
      id: 'node-win',
      name: '工作站甲',
      folders: [wsWin],
      url,
      secret: winSecret,
      drivers: [
        {
          id: 'agy',
          adapter: 'agy',
          command: process.execPath,
          label: 'Antigravity',
          version: '1.7.0',
          login: true,
          account: 'xaine@example.com',
          identity: 'agy-shared-id',
          plan: 'Ultra',
          usage: makeUsage(78, 92), // 22% used (5h), 8% used (7d)
          open: async () => ({ async send() {}, async close() {} }),
        },
        {
          id: 'codex',
          adapter: 'codex',
          command: process.execPath,
          label: 'Codex',
          version: '0.181.0',
          login: true,
          account: 'dev@example.com',
          identity: 'DEV@EXAMPLE.COM',
          plan: 'Pro',
          usage: makeUsage(88, 84), // 12% used (5h), 16% used (7d)
          open: async () => ({ async send() {}, async close() {} }),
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
          open: async () => ({ async send() {}, async close() {} }),
        },
        {
          id: 'claude',
          adapter: 'claude',
          command: process.execPath,
          label: 'Claude Code',
          version: '2.1.0',
          login: false,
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
          version: '1.7.0',
          login: true,
          account: 'xaine@example.com',
          identity: 'AGY-SHARED-ID',
          plan: 'Ultra',
          usage: makeUsage(75, 90),
          open: async () => ({ async send() {}, async close() {} }),
        },
        {
          id: 'codex',
          adapter: 'codex',
          command: process.execPath,
          label: 'Codex',
          version: '0.181.0',
          login: true,
          account: 'dev@example.com',
          identity: 'dev@example.com',
          plan: 'Pro',
          usage: makeUsage(86, 82),
          open: async () => ({ async send() {}, async close() {} }),
        },
      ],
    }).start()
    cleanup.push(() => nodeMac.close())

    await until(() => host.hub.live.has('node-win') && host.hub.live.has('node-mac'), 10_000)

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

    // -------------------------------------------------------------------------
    // 3. Verify deduplicated SidebarQuotaDial (2 dials, NOT 6) & footer position
    // -------------------------------------------------------------------------
    const dial = page.getByTestId('sidebar-quota-dial')
    await dial.waitFor({ state: 'visible' })
    const dialRows = dial.getByTestId('quota-dial-row')
    await until(async () => (await dialRows.count()) === 2, 5_000)
    assert.equal(await dialRows.count(), 2, '3 machines sharing 1 Codex + 1 AGY must collapse to 2 dials')

    // Confirm dial sits inside #sidebar footer, above 搜索 and 设置
    const positionCheck = await page.evaluate(() => {
      const footer = document.querySelector('#sidebar footer')
      const dialEl = footer?.querySelector('[data-testid="sidebar-quota-dial"]')
      const searchBtn = [...(footer?.querySelectorAll('button') ?? [])].find((b) => b.textContent?.includes('搜索'))
      const settingsBtn = [...(footer?.querySelectorAll('button') ?? [])].find((b) => b.textContent?.includes('设置'))
      if (!dialEl || !searchBtn || !settingsBtn) return { ok: false as const }
      const d = dialEl.getBoundingClientRect()
      const s = searchBtn.getBoundingClientRect()
      const st = settingsBtn.getBoundingClientRect()
      return {
        ok: true as const,
        aboveSearch: d.bottom <= s.top + 1,
        aboveSettings: s.bottom <= st.top + 1,
      }
    })
    assert.equal(positionCheck.ok, true, 'Quota dial must be inside #sidebar footer above 搜索 and 设置')
    assert.equal(positionCheck.aboveSearch, true, 'Quota dial must sit above 搜索')
    assert.equal(positionCheck.aboveSettings, true, '搜索 must sit above 设置')

    // Verify exact SVG ring & deduplicated labels/percentages
    const agyRow = dialRows.filter({ hasText: 'Antigravity' }).first()
    const codexRow = dialRows.filter({ hasText: 'Codex' }).first()
    assert.match(await agyRow.innerText(), /Antigravity/)
    assert.match(await agyRow.innerText(), /5h/)
    assert.match(await agyRow.innerText(), /22%/)
    assert.equal(await agyRow.locator('svg[viewBox="0 0 24 24"] circle').count(), 2)

    assert.match(await codexRow.innerText(), /Codex/)
    assert.match(await codexRow.innerText(), /5h/)
    assert.match(await codexRow.innerText(), /12%/)
    assert.equal(await codexRow.locator('svg[viewBox="0 0 24 24"] circle').count(), 2)

    // Verify 0 raw <select> and 0 raw <details>
    assert.equal(await page.locator('select, details').count(), 0)

    // Capture Light & Dark workspace screenshots (showing BOTH top-left logo + bottom-left quota dial)
    await page.getByRole('button', { name: '浅色', exact: true }).click()
    await assertLogoSvg(page, '#sidebar', 22)
    await assertNoOverflow(page, '1440x900-light')
    await snap(page, '03-sidebar-light.png')

    // Hover Antigravity row -> verify Base UI Tooltip (multi-window + masked email + 3 machines shared)
    await agyRow.hover()
    const tooltip = page.getByTestId('quota-dial-tooltip')
    await tooltip.waitFor({ state: 'visible' })
    const tipText = await tooltip.innerText()
    assert.ok(tipText.includes('Antigravity'), `Tooltip missing harness: ${tipText}`)
    assert.ok(tipText.includes('Ultra'), `Tooltip missing plan: ${tipText}`)
    assert.ok(tipText.includes('xaine@e***.com'), `Tooltip missing masked email: ${tipText}`)
    assert.equal(tipText.includes('xaine@example.com'), false, 'Raw unmasked email must not leak in tooltip')
    assert.ok(tipText.includes('3 台机器共享'), `Tooltip missing shared machines count: ${tipText}`)
    assert.ok(tipText.includes('已用 22%'), `Tooltip missing 5h used%: ${tipText}`)
    assert.ok(tipText.includes('已用 8%'), `Tooltip missing 7d used%: ${tipText}`)
    assert.ok(tipText.includes('重置于'), `Tooltip missing reset time: ${tipText}`)
    assert.equal(await tooltip.getByRole('meter').count(), 2, 'Tooltip must render both window MeterBars')
    await snap(page, '05-sidebar-tooltip-light.png')

    // Escape dismisses tooltip cleanly (WCAG 1.4.13)
    await page.keyboard.press('Escape')
    await tooltip.waitFor({ state: 'hidden' })

    // Switch to Dark mode -> inspect logo, dial, and tooltip in Dark mode
    await page.getByRole('button', { name: '深色', exact: true }).click()
    await assertLogoSvg(page, '#sidebar', 22)
    await assertNoOverflow(page, '1440x900-dark')
    await snap(page, '04-sidebar-dark.png')

    // Keyboard Tab focus on Codex row opens Base UI Tooltip cleanly (:focus-visible)
    await agyRow.focus()
    await page.keyboard.press('Tab')
    await tooltip.waitFor({ state: 'visible' })
    const codexTip = await tooltip.innerText()
    assert.ok(codexTip.includes('Codex') && codexTip.includes('dev@e***.com') && codexTip.includes('3 台机器共享'))
    assert.ok(codexTip.includes('已用 12%') && codexTip.includes('已用 16%'))
    await snap(page, '06-sidebar-tooltip-dark.png')
    await page.keyboard.press('Escape')
    await tooltip.waitFor({ state: 'hidden' })

    // -------------------------------------------------------------------------
    // 4. Verify Warning (75-89%) & Danger (>=90%) stroke colors via route override
    // -------------------------------------------------------------------------
    await page.route('**/api/quota', async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          items: [
            {
              node: 'node-win',
              nodeName: '工作站甲',
              online: true,
              driver: 'agy',
              adapter: 'agy',
              label: 'Antigravity',
              status: 'confirmed',
              account: 'xaine@example.com',
              identity: 'agy-shared-id',
              plan: 'Ultra',
              usage: makeUsage(18, 40), // 82% used -> warning
            },
            {
              node: 'node-win',
              nodeName: '工作站甲',
              online: true,
              driver: 'codex',
              adapter: 'codex',
              label: 'Codex',
              status: 'confirmed',
              account: 'dev@example.com',
              identity: 'dev@example.com',
              plan: 'Pro',
              usage: makeUsage(6, 15), // 94% used -> danger
            },
          ],
        }),
      })
    })
    host.hub.changed()
    await until(async () => (await agyRow.innerText()).includes('82%') && (await codexRow.innerText()).includes('94%'), 5_000)
    await until(async () => {
      const toneColors = await page.evaluate(() => {
        const probe = (expr: string) => {
          const el = document.createElement('span')
          el.style.color = expr
          document.body.append(el)
          const c = getComputedStyle(el).color
          el.remove()
          return c
        }
        const rows = [...document.querySelectorAll('[data-testid="quota-dial-row"]')]
        const agyArc = rows.find((r) => r.textContent?.includes('Antigravity'))?.querySelectorAll('circle')[1]
        const codexArc = rows.find((r) => r.textContent?.includes('Codex'))?.querySelectorAll('circle')[1]
        return {
          warnToken: probe('var(--status-warning-fg)'),
          dangerToken: probe('var(--status-danger-fg)'),
          agyStroke: agyArc ? getComputedStyle(agyArc).stroke : '',
          codexStroke: codexArc ? getComputedStyle(codexArc).stroke : '',
        }
      })
      return toneColors.agyStroke === toneColors.warnToken && toneColors.codexStroke === toneColors.dangerToken
    }, 3_000)
    await page.unroute('**/api/quota')
    host.hub.changed()
    await until(async () => (await agyRow.innerText()).includes('22%') && (await codexRow.innerText()).includes('12%'), 5_000)

    // -------------------------------------------------------------------------
    // 5. Responsive Overflow Check: 1024x768 (Compact) & 390x844 (Mobile Drawer)
    // -------------------------------------------------------------------------
    await page.getByRole('button', { name: '浅色', exact: true }).click()
    await page.setViewportSize({ width: 1024, height: 768 })
    await assertNoOverflow(page, '1024x768-compact')
    await snap(page, '09-compact-1024-light.png')

    await page.setViewportSize({ width: 390, height: 844 })
    await page.getByRole('button', { name: '打开导航', exact: true }).click()
    await dial.waitFor({ state: 'visible' })
    await assertNoOverflow(page, '390x844-mobile-drawer')
    await snap(page, '10-mobile-390-drawer-light.png')

    // Click dial row from mobile drawer -> navigates directly to #settings/usage & closes drawer
    await agyRow.click()
    await until(async () => (await page.evaluate(() => location.hash)) === '#settings/usage', 5_000)
    await page.getByRole('heading', { name: '用量', exact: true }).waitFor({ state: 'visible' })

    // -------------------------------------------------------------------------
    // 6. SettingsShell: TychoLogo (20px) in Light & Dark + Usage page parity
    // -------------------------------------------------------------------------
    await page.setViewportSize({ width: 1440, height: 900 })
    await assertLogoSvg(page, 'aside', 20)
    const usageCards = page.locator('main article')
    await usageCards.first().waitFor({ state: 'visible' })
    assert.equal(await usageCards.count(), 2, 'Settings Usage page must match 2 deduplicated quota cards')
    await snap(page, '07-settings-usage-light.png')

    // Return to workspace -> toggle English -> verify EN labels -> toggle Dark -> verify SettingsShell Dark
    await page.getByRole('button', { name: '返回工作区', exact: true }).click()
    await dial.waitFor({ state: 'visible' })
    await page.getByRole('button', { name: '切换到英文', exact: true }).click()
    await until(async () => (await dial.innerText()).includes('Quota') && (await dial.innerText()).includes('Usage'), 5_000)

    // Switch back to zh-CN and Dark mode for SettingsShell Dark screenshot
    await page.getByRole('button', { name: 'Switch to Chinese', exact: true }).click()
    await until(async () => (await dial.innerText()).includes('额度消耗'), 5_000)
    await page.getByRole('button', { name: '深色', exact: true }).click()
    await codexRow.click()
    await until(async () => (await page.evaluate(() => location.hash)) === '#settings/usage', 5_000)
    await page.getByRole('heading', { name: '用量', exact: true }).waitFor({ state: 'visible' })
    await assertLogoSvg(page, 'aside', 20)
    await snap(page, '08-settings-usage-dark.png')

    assert.deepEqual(errors, [], `Unexpected page errors: ${errors.join('; ')}`)
  },
)
