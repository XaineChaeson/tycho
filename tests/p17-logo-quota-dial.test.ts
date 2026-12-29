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
    const footer = document.querySelector('#sidebar footer') as HTMLElement | null
    const popover = document.querySelector('[data-testid="quota-dial-popover"]') as HTMLElement | null
    const popRect = popover ? popover.getBoundingClientRect() : null
    const vw = window.innerWidth
    const vh = window.innerHeight
    return {
      docOverflow: document.documentElement.scrollWidth - vw,
      sidebarOverflow: sidebar ? sidebar.scrollWidth - sidebar.clientWidth : -1,
      footerOverflow: footer ? footer.scrollWidth - footer.clientWidth : -1,
      popoverOverflow: popover ? popover.scrollWidth - popover.clientWidth : 0,
      popoverClipped: popRect
        ? popRect.left < -1 || popRect.top < -1 || popRect.right > vw + 1 || popRect.bottom > vh + 1
        : false,
      popRect: popRect
        ? {
            left: Math.round(popRect.left),
            top: Math.round(popRect.top),
            right: Math.round(popRect.right),
            bottom: Math.round(popRect.bottom),
            vw,
            vh,
          }
        : null,
    }
  })
  assert.ok(metrics.docOverflow <= 1, `[${label}] Document horizontal overflow: ${metrics.docOverflow}px`)
  assert.ok(metrics.sidebarOverflow <= 1, `[${label}] Sidebar horizontal overflow: ${metrics.sidebarOverflow}px`)
  assert.ok(metrics.footerOverflow <= 1, `[${label}] Sidebar footer horizontal overflow: ${metrics.footerOverflow}px`)
  assert.ok(metrics.popoverOverflow <= 1, `[${label}] Popover horizontal overflow: ${metrics.popoverOverflow}px`)
  assert.equal(
    metrics.popoverClipped,
    false,
    `[${label}] Popover clipped outside viewport: ${JSON.stringify(metrics.popRect)}`,
  )
}

test(
  'P17 web E2E: TychoLogo brand SVG + utility-bar SidebarQuotaDial gauge icon with remainingPct hover/click popover',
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

    // Sign in and verify empty quota state renders NULL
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
          usage: makeUsage(78, 92), // 剩余 78% (5h), 剩余 92% (7d)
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
          usage: makeUsage(88, 84), // 剩余 88% (5h), 剩余 84% (7d)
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
    // 3. Verify collapsed utility-bar gauge icon inside #sidebar footer (0 stacked card!)
    // -------------------------------------------------------------------------
    const dialTrigger = page.getByTestId('sidebar-quota-dial')
    await dialTrigger.waitFor({ state: 'visible' })
    await until(
      async () => ((await dialTrigger.getAttribute('aria-label')) ?? '').includes('Antigravity 剩余 78%'),
      5_000,
    )

    const triggerAria = (await dialTrigger.getAttribute('aria-label')) ?? ''
    assert.ok(triggerAria.startsWith('账户额度 · '), `aria-label must be prefixed with 账户额度 ·, got: ${triggerAria}`)
    assert.ok(
      triggerAria.includes('Antigravity 剩余 78%') && triggerAria.includes('Codex 剩余 88%'),
      `Unexpected aria-label: ${triggerAria}`,
    )
    assert.equal(await dialTrigger.getAttribute('data-quota-remaining'), '78', 'Trigger must reflect lowest remainingPct (78%)')

    const layoutCheck = await page.evaluate(() => {
      const footer = document.querySelector('#sidebar footer') as HTMLElement | null
      const trigger = footer?.querySelector('[data-testid="sidebar-quota-dial"]') as HTMLElement | null
      const firstChild = footer?.firstElementChild as HTMLElement | null
      const lightBtn = footer?.querySelector('button[aria-label="浅色"]') as HTMLElement | null
      const langBtn = footer?.querySelector('button[aria-label="切换到英文"]') as HTMLElement | null
      const logoutBtn = footer?.querySelector('button[aria-label="退出登录"]') as HTMLElement | null
      const svg = trigger?.querySelector('svg') as SVGSVGElement | null
      if (!footer || !trigger || !firstChild || !lightBtn || !langBtn || !logoutBtn || !svg) {
        return { ok: false as const }
      }
      const fRect = footer.getBoundingClientRect()
      const tRect = trigger.getBoundingClientRect()
      const lRect = lightBtn.getBoundingClientRect()
      const gRect = langBtn.getBoundingClientRect()
      const oRect = logoutBtn.getBoundingClientRect()
      const sRect = svg.getBoundingClientRect()
      return {
        ok: true as const,
        firstChildIsSearch: firstChild.textContent?.includes('搜索') ?? false,
        footerHeight: Math.round(fRect.height),
        triggerWidth: Math.round(tRect.width),
        triggerHeight: Math.round(tRect.height),
        svgWidth: Math.round(sRect.width),
        svgHeight: Math.round(sRect.height),
        circleCount: svg.querySelectorAll('circle').length,
        sameRowAsTheme: Math.abs(tRect.top - lRect.top) <= 2 && Math.abs(tRect.height - lRect.height) <= 2,
        betweenThemeAndLang: tRect.left > lRect.right && tRect.right <= gRect.left + 1,
        langBeforeLogout: gRect.right <= oRect.left + 1,
        popoverOpenAtRest: document.querySelectorAll('[data-testid="quota-dial-popover"]').length,
      }
    })
    assert.equal(layoutCheck.ok, true, 'Sidebar footer utility row controls must exist')
    assert.equal(layoutCheck.firstChildIsSearch, true, '搜索 must be the first item in #sidebar footer (0 stacked card above it)')
    assert.ok(layoutCheck.footerHeight <= 125, `Footer must stay compact (<=125px), got ${layoutCheck.footerHeight}px`)
    assert.equal(layoutCheck.triggerWidth, 28, 'Desktop trigger button width must be 28px')
    assert.equal(layoutCheck.triggerHeight, 28, 'Desktop trigger button height must be 28px')
    assert.equal(layoutCheck.svgWidth, 18, 'Gauge SVG width must be 18px')
    assert.equal(layoutCheck.svgHeight, 18, 'Gauge SVG height must be 18px')
    assert.equal(layoutCheck.circleCount, 3, 'Gauge SVG must render track + arc + central indicator dot')
    assert.equal(layoutCheck.sameRowAsTheme, true, 'Gauge button must align with sibling utility buttons')
    assert.equal(layoutCheck.betweenThemeAndLang, true, 'Gauge button must sit between theme buttons and language toggle')
    assert.equal(layoutCheck.langBeforeLogout, true, 'Language toggle must sit before logout button')
    assert.equal(layoutCheck.popoverOpenAtRest, 0, 'Popover must be closed at rest')

    // Verify 0 raw <select> and 0 raw <details>
    assert.equal(await page.locator('select, details').count(), 0)

    // Light mode collapsed sidebar screenshot
    await page.getByRole('button', { name: '浅色', exact: true }).click()
    await assertLogoSvg(page, '#sidebar', 22)
    await assertNoOverflow(page, '1440x900-collapsed-light')
    await snap(page, '03-sidebar-collapsed-light.png')

    // -------------------------------------------------------------------------
    // 4. Hover opens floating popover cleanly & displays unified 剩余 XX% (NO inversion!)
    // -------------------------------------------------------------------------
    await dialTrigger.hover()
    const popover = page.getByTestId('quota-dial-popover')
    await popover.waitFor({ state: 'visible' })
    await assertNoOverflow(page, '1440x900-popover-light')

    const accounts = popover.getByTestId('quota-dial-account')
    assert.equal(await accounts.count(), 2, '3 machines sharing 1 Codex + 1 AGY must collapse to 2 accounts')

    const popText = await popover.innerText()
    assert.ok(popText.includes('账户额度'), `Popover missing title 账户额度: ${popText}`)
    assert.ok(popText.includes('查看全部'), `Popover missing 查看全部 action: ${popText}`)
    assert.ok(popText.includes('Antigravity') && popText.includes('Ultra'), `Missing Antigravity Ultra: ${popText}`)
    assert.ok(popText.includes('Codex') && popText.includes('Pro'), `Missing Codex Pro: ${popText}`)
    assert.ok(popText.includes('xaine@e***.com') && popText.includes('dev@e***.com'), `Missing masked emails: ${popText}`)
    assert.equal(popText.includes('xaine@example.com'), false, 'Raw AGY email must not leak')
    assert.equal(popText.includes('dev@example.com'), false, 'Raw Codex email must not leak')
    assert.ok(popText.includes('3 台机器共享'), `Missing shared machines pill: ${popText}`)
    assert.ok(popText.includes('剩余 78%') && popText.includes('剩余 92%'), `Missing AGY remainingPct meters: ${popText}`)
    assert.ok(popText.includes('剩余 88%') && popText.includes('剩余 84%'), `Missing Codex remainingPct meters: ${popText}`)
    assert.equal(popText.includes('已用'), false, 'Must NEVER invert remainingPct to 已用 XX%')
    assert.ok(popText.includes('重置于'), `Missing reset timestamps: ${popText}`)
    assert.equal(await popover.getByRole('meter').count(), 4, 'Popover must render all 4 window MeterBars (2x 5h/7d)')
    assert.equal(await accounts.first().locator('svg[viewBox="0 0 24 24"] circle').count(), 2)

    // Verify MeterBar aria-valuenow values match remainingPct directly (78, 92, 88, 84)
    const meterValues = await popover.getByRole('meter').evaluateAll((els) =>
      els.map((el) => Number(el.getAttribute('aria-valuenow'))),
    )
    assert.deepEqual(meterValues, [78, 92, 88, 84], 'MeterBars must use remainingPct directly without 100-x inversion')

    // Move pointer smoothly from trigger into the floating panel -> stays open!
    await popover.hover()
    await page.waitForTimeout(220)
    assert.equal(await popover.isVisible(), true, 'Popover must stay open when pointer moves from icon into panel')
    await snap(page, '05-sidebar-popover-light.png')

    // Move pointer away into the empty workspace -> closes cleanly after leave-grace timer
    await page.mouse.move(900, 450)
    await popover.waitFor({ state: 'hidden' })

    // -------------------------------------------------------------------------
    // 5. Dark mode collapsed + click toggle + Escape dismiss
    // -------------------------------------------------------------------------
    await page.getByRole('button', { name: '深色', exact: true }).click()
    await assertLogoSvg(page, '#sidebar', 22)
    await assertNoOverflow(page, '1440x900-collapsed-dark')
    await snap(page, '04-sidebar-collapsed-dark.png')

    // Click trigger -> opens popover; Escape -> dismisses cleanly
    await dialTrigger.click()
    await popover.waitFor({ state: 'visible' })
    await assertNoOverflow(page, '1440x900-popover-dark')
    await snap(page, '06-sidebar-popover-dark.png')

    await page.keyboard.press('Escape')
    await popover.waitFor({ state: 'hidden' })

    // Keyboard Enter opens popover; second trigger click closes it cleanly
    await page.mouse.move(900, 450)
    await dialTrigger.focus()
    await page.keyboard.press('Enter')
    await popover.waitFor({ state: 'visible' })
    await dialTrigger.click()
    await popover.waitFor({ state: 'hidden' })

    // -------------------------------------------------------------------------
    // 6. Verify Warning (<=25% remaining) & Danger (<=10% remaining) tones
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
              usage: makeUsage(18, 40), // 剩余 18% -> warning (<=25%)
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
              usage: makeUsage(6, 15), // 剩余 6% -> danger (<=10%, lowest remaining!)
            },
          ],
        }),
      })
    })
    host.hub.changed()
    await until(
      async () =>
        (await dialTrigger.getAttribute('data-quota-tone')) === 'danger' &&
        (await dialTrigger.getAttribute('data-quota-remaining')) === '6',
      5_000,
    )

    // Open popover and verify trigger reflects danger (6%), AGY reflects warning (18%), Codex reflects danger (6%)
    await dialTrigger.click()
    await popover.waitFor({ state: 'visible' })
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
        const triggerArc = document.querySelector('[data-testid="sidebar-quota-dial"] svg')?.querySelectorAll('circle')[1]
        const accts = [...document.querySelectorAll('[data-testid="quota-dial-account"]')]
        const agyArc = accts.find((r) => r.textContent?.includes('Antigravity'))?.querySelectorAll('circle')[1]
        const codexArc = accts.find((r) => r.textContent?.includes('Codex'))?.querySelectorAll('circle')[1]
        return {
          warnToken: probe('var(--status-warning-fg)'),
          dangerToken: probe('var(--status-danger-fg)'),
          triggerStroke: triggerArc ? getComputedStyle(triggerArc).stroke : '',
          agyStroke: agyArc ? getComputedStyle(agyArc).stroke : '',
          codexStroke: codexArc ? getComputedStyle(codexArc).stroke : '',
        }
      })
      return (
        toneColors.triggerStroke === toneColors.dangerToken &&
        toneColors.agyStroke === toneColors.warnToken &&
        toneColors.codexStroke === toneColors.dangerToken
      )
    }, 3_000)

    // Also test Warning-only lowest remaining (18% remaining -> warning trigger ring)
    await page.keyboard.press('Escape')
    await popover.waitFor({ state: 'hidden' })
    await page.unroute('**/api/quota')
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
              usage: makeUsage(18, 40), // 剩余 18% -> warning (<=25%)
            },
          ],
        }),
      })
    })
    host.hub.changed()
    await until(
      async () =>
        (await dialTrigger.getAttribute('data-quota-tone')) === 'warning' &&
        (await dialTrigger.getAttribute('data-quota-remaining')) === '18',
      5_000,
    )
    await until(async () => {
      const check = await page.evaluate(() => {
        const el = document.createElement('span')
        el.style.color = 'var(--status-warning-fg)'
        document.body.append(el)
        const warnToken = getComputedStyle(el).color
        el.remove()
        const triggerArc = document.querySelector('[data-testid="sidebar-quota-dial"] svg')?.querySelectorAll('circle')[1]
        return triggerArc ? getComputedStyle(triggerArc).stroke === warnToken : false
      })
      return check
    }, 3_000)

    // Restore normal quota route
    await page.unroute('**/api/quota')
    host.hub.changed()
    await until(
      async () => (await dialTrigger.getAttribute('data-quota-tone')) === 'accent',
      5_000,
    )

    // -------------------------------------------------------------------------
    // 7. Responsive & Collision Check: 1024x768 (Compact) & 390x844 (Mobile Drawer)
    // -------------------------------------------------------------------------
    await page.getByRole('button', { name: '浅色', exact: true }).click()
    await page.setViewportSize({ width: 1024, height: 768 })
    await assertNoOverflow(page, '1024x768-compact-collapsed')
    await dialTrigger.click()
    await popover.waitFor({ state: 'visible' })
    await assertNoOverflow(page, '1024x768-compact-popover')
    await snap(page, '09-compact-1024-popover-light.png')
    await page.keyboard.press('Escape')
    await popover.waitFor({ state: 'hidden' })

    // Mobile 390x844 drawer + popover + 查看全部 navigation
    await page.setViewportSize({ width: 390, height: 844 })
    await page.getByRole('button', { name: '打开导航', exact: true }).click()
    await dialTrigger.waitFor({ state: 'visible' })
    await assertNoOverflow(page, '390x844-mobile-collapsed')
    await dialTrigger.click()
    await popover.waitFor({ state: 'visible' })
    await assertNoOverflow(page, '390x844-mobile-popover')
    await snap(page, '10-mobile-390-popover-light.png')

    // Click 查看全部 -> navigates directly to #settings/usage & closes popover + drawer
    await popover.getByTestId('quota-dial-view-all').click()
    await until(async () => (await page.evaluate(() => location.hash)) === '#settings/usage', 5_000)
    await page.getByRole('heading', { name: '用量', exact: true }).waitFor({ state: 'visible' })
    assert.equal(await popover.count(), 0, 'Popover must close on navigation')

    // -------------------------------------------------------------------------
    // 8. SettingsShell: TychoLogo (20px) + Usage parity (剩余 78% / 剩余 88%) + EN i18n
    // -------------------------------------------------------------------------
    await page.setViewportSize({ width: 1440, height: 900 })
    await assertLogoSvg(page, 'aside', 20)
    const usageCards = page.locator('main article')
    await usageCards.first().waitFor({ state: 'visible' })
    assert.equal(await usageCards.count(), 2, 'Settings Usage page must match 2 deduplicated quota cards')
    const usageText = await page.locator('main').innerText()
    assert.ok(
      usageText.includes('剩余 78%') && usageText.includes('剩余 92%') && usageText.includes('剩余 88%') && usageText.includes('剩余 84%'),
      `UsagePage must display matching 剩余 XX% values: ${usageText}`,
    )
    await snap(page, '07-settings-usage-light.png')

    // Return to workspace -> toggle English -> verify EN labels -> click account row -> #settings/usage
    await page.getByRole('button', { name: '返回工作区', exact: true }).click()
    await dialTrigger.waitFor({ state: 'visible' })
    await page.getByRole('button', { name: '切换到英文', exact: true }).click()
    await until(
      async () => ((await dialTrigger.getAttribute('aria-label')) ?? '').startsWith('Account quota · '),
      5_000,
    )
    const enAria = (await dialTrigger.getAttribute('aria-label')) ?? ''
    assert.ok(enAria.includes('78% left') && enAria.includes('88% left'), `Unexpected EN aria-label: ${enAria}`)
    await dialTrigger.click()
    await popover.waitFor({ state: 'visible' })
    const enPopText = await popover.innerText()
    assert.ok(
      enPopText.includes('Account quota') && enPopText.includes('View all') && enPopText.includes('78% left'),
      `EN popover labels missing: ${enPopText}`,
    )
    await page.keyboard.press('Escape')
    await popover.waitFor({ state: 'hidden' })

    // Switch back to zh-CN and Dark mode -> click Codex account row inside popover -> navigates to #settings/usage
    await page.getByRole('button', { name: 'Switch to Chinese', exact: true }).click()
    await until(
      async () => ((await dialTrigger.getAttribute('aria-label')) ?? '').startsWith('账户额度 · '),
      5_000,
    )
    await page.getByRole('button', { name: '深色', exact: true }).click()
    await dialTrigger.click()
    await popover.waitFor({ state: 'visible' })
    await popover.getByTestId('quota-dial-account').filter({ hasText: 'Codex' }).first().click()
    await until(async () => (await page.evaluate(() => location.hash)) === '#settings/usage', 5_000)
    await page.getByRole('heading', { name: '用量', exact: true }).waitFor({ state: 'visible' })
    await assertLogoSvg(page, 'aside', 20)
    await snap(page, '08-settings-usage-dark.png')

    assert.deepEqual(errors, [], `Unexpected page errors: ${errors.join('; ')}`)
  },
)
