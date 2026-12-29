import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { chromium } from 'playwright-core'
import { createHost } from '../src/cli/main.ts'
import type { Machine, State } from '../src/contracts/api.ts'
import { formatManualNodeUpdateCommand } from '../src/host/node-bundle.ts'
import { AgentNode } from '../src/node/node.ts'
import { candidateAssets, until } from './rig.ts'

const executablePath = process.env.TYCHO_BROWSER

test(
  'P16 web E2E: web bundle drift banner, Nodes build parity + 1-click sync + legacy snippet, and Accounts KPI truncation',
  {
    skip: executablePath ? false : 'Set TYCHO_BROWSER to Chromium/Edge binary',
    timeout: 90_000,
  },
  async (t) => {
    const data = await mkdtemp(join(tmpdir(), 'tycho-p16-web-e2e-'))
    const cleanup: Array<() => Promise<void>> = []
    t.after(async () => {
      for (const close of cleanup.reverse()) await close().catch(() => {})
      await rm(data, { recursive: true, force: true, maxRetries: 6 })
    })

    const wsDir = join(data, 'ws')
    await mkdir(wsDir, { recursive: true })

    const secret = randomUUID()
    const nodeSecret = randomUUID()
    const host = createHost({
      data: join(data, 'host'),
      secret,
      nodes: { 'node-live': nodeSecret },
      assets: await candidateAssets(),
    })
    const url = await host.listen()
    cleanup.push(() => {
      host.server.closeAllConnections()
      return host.close()
    })

    const longEmail = 'xainechaeson.very.long.account@googlemail-enterprise.example.com'
    const nodeLive = new AgentNode({
      data: join(data, 'node-live'),
      id: 'node-live',
      name: '工作站同步',
      folders: [wsDir],
      url,
      secret: nodeSecret,
      drivers: [
        {
          id: 'agy',
          adapter: 'agy',
          command: process.execPath,
          label: 'Antigravity',
          version: '1.6.5',
          login: true,
          account: longEmail,
          identity: 'agy-p16-long-email',
          canSignIn: false,
          canSignOut: true,
          open: async () => ({ async send() {}, async close() {} }),
        },
      ],
    }).start()
    cleanup.push(() => nodeLive.close())

    await until(() => host.hub.live.has('node-live'), 10_000)

    // Configure long masked email as global preferred account for KPI card 4 overflow verification
    const loginRes = await fetch(`${url}/api/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-tycho': '1' },
      body: JSON.stringify({ secret }),
    })
    const cookie = loginRes.headers.get('set-cookie')!.split(';')[0]!
    const prefRes = await fetch(`${url}/api/accounts`, {
      method: 'POST',
      headers: { cookie, 'content-type': 'application/json', 'x-tycho': '1' },
      body: JSON.stringify({
        adapter: 'agy',
        identity: 'agy-p16-long-email',
        name: longEmail,
        nodes: ['node-live'],
        preferred: true,
      }),
    })
    assert.equal(prefRes.ok, true, `Failed to set preferred account: ${prefRes.status}`)

    const browser = await chromium.launch({ executablePath, headless: true })
    cleanup.push(() => browser.close())
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } })
    const errors: string[] = []
    page.on('pageerror', (e) => errors.push(e.message))
    page.setDefaultTimeout(10_000)

    // Mutable server-side simulation layer over real /api/state & /api/machines/update
    const hostCodeBuildId = 'a1b2c3d4e5f60718'
    let simulatedWebBuildId: string | null = null
    let autoNodeUpdated = false
    let inlineNodeUpdated = false
    let bulkNodeUpdated = false
    let failFirstAutoUpdate = true
    const updateCalls: string[] = []
    let stateFetchCount = 0

    await page.route('**/api/state', async (route) => {
      const real = await route.fetch()
      if (!real.ok()) {
        await route.fulfill({ response: real })
        return
      }
      stateFetchCount++
      const payload = (await real.json()) as State
      const liveNode = payload.nodes.find((n) => n.id === 'node-live')
      const baseDrivers = liveNode?.drivers ?? []
      const syncedNode: Machine = {
        ...(liveNode ?? {
          id: 'node-live',
          name: '工作站同步',
          online: true,
          drivers: baseDrivers,
          folders: [wsDir],
          platform: 'linux',
        }),
        version: '3.0.0',
        buildId: hostCodeBuildId,
        buildOutdated: false,
        canSelfUpdate: true,
      }
      const autoNode: Machine = {
        id: 'node-auto',
        name: '可自动更新节点',
        user: 'dev',
        online: true,
        drivers: [],
        folders: [wsDir],
        platform: 'win32',
        version: '3.0.0',
        buildId: autoNodeUpdated ? hostCodeBuildId : '1111222233334444',
        buildOutdated: !autoNodeUpdated,
        canSelfUpdate: true,
      }
      const inlineNode: Machine = {
        id: 'node-inline',
        name: '行内同步节点',
        user: 'ci',
        online: true,
        drivers: [],
        folders: [wsDir],
        platform: 'linux',
        version: '3.0.0',
        buildId: inlineNodeUpdated ? hostCodeBuildId : '4444555566667777',
        buildOutdated: !inlineNodeUpdated,
        canSelfUpdate: true,
      }
      const bulkNode: Machine = {
        id: 'node-bulk',
        name: '批量同步节点',
        user: 'ops',
        online: true,
        drivers: [],
        folders: [wsDir],
        platform: 'linux',
        version: '3.0.0',
        buildId: bulkNodeUpdated ? hostCodeBuildId : '5555666677778888',
        buildOutdated: !bulkNodeUpdated,
        canSelfUpdate: true,
      }
      const legacyNode: Machine = {
        id: 'node-legacy',
        name: '旧版Mac节点',
        user: 'xaine',
        online: true,
        drivers: [],
        folders: [wsDir],
        platform: 'darwin',
        version: '3.0.0',
        buildOutdated: true,
        canSelfUpdate: false,
        manualUpdateCommand: formatManualNodeUpdateCommand('darwin', '3.0.0'),
      }

      const webBuildId = simulatedWebBuildId ?? payload.hostBuild?.webBuildId ?? ''
      const patched: State = {
        ...payload,
        hostBuild: {
          version: '3.0.0',
          buildId: hostCodeBuildId,
          webBuildId,
        },
        nodes: [syncedNode, autoNode, inlineNode, bulkNode, legacyNode],
      }
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify(patched),
      })
    })

    await page.route('**/api/machines/update', async (route) => {
      const body = JSON.parse(route.request().postData() || '{}') as { node?: string }
      const target = String(body.node || '')
      updateCalls.push(target)
      if (target === 'node-auto' && failFirstAutoUpdate) {
        failFirstAutoUpdate = false
        await route.fulfill({
          status: 409,
          contentType: 'application/json',
          body: JSON.stringify({
            error: '目标机器仍有进行中的对话回合，请完成后再同步',
            code: 'NODE_INFLIGHT',
          }),
        })
        return
      }
      if (target === 'node-auto') autoNodeUpdated = true
      if (target === 'node-inline') inlineNodeUpdated = true
      if (target === 'node-bulk') bulkNodeUpdated = true
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          ok: true,
          node: target,
          previousBuildId:
            target === 'node-auto'
              ? '1111222233334444'
              : target === 'node-inline'
                ? '4444555566667777'
                : '5555666677778888',
          appliedBuildId: hostCodeBuildId,
          restarting: true,
        }),
      })
    })

    // Boot and sign in via real LoginGate
    await page.goto(`${url}/#overview`)
    await page.getByLabel('连接密钥').fill(secret)
    await page.getByRole('button', { name: '连接', exact: true }).click()
    await page.locator('#shell').waitFor({ state: 'visible' })

    // Verify <meta name="tycho-build"> is emitted by build.ts into index.html
    const initialMetaBuild = await page.evaluate(
      () => document.querySelector('meta[name="tycho-build"]')?.getAttribute('content')?.trim() ?? '',
    )
    assert.match(initialMetaBuild, /^[a-f0-9]{16}$/, `Expected 16-hex tycho-build meta tag, got: ${initialMetaBuild}`)

    // =========================================================================
    // 1. Web Bundle Drift Banner (workspace + settings + dismiss + newer build)
    // =========================================================================
    const banner = page.locator('[data-testid="web-update-banner"]')
    assert.equal(await banner.count(), 0, 'Banner must stay hidden when webBuildId matches meta tag')

    // Trigger drift via SSE state broadcast
    simulatedWebBuildId = 'feedface00000002'
    host.hub.changed()
    await banner.waitFor({ state: 'visible' })
    assert.equal(await banner.getAttribute('role'), 'status')
    assert.equal(await banner.getAttribute('aria-live'), 'polite')
    assert.equal(await banner.getAttribute('data-host-build'), 'feedface00000002')
    await banner.getByText('控制台已发布新版本，刷新页面即可使用最新界面').waitFor({ state: 'visible' })
    await banner.getByRole('button', { name: '立即刷新' }).waitFor({ state: 'visible' })
    await banner.getByRole('button', { name: '稍后' }).waitFor({ state: 'visible' })

    // Must be in normal document flow (never fixed/colliding with #tycho-desktop-update-bar)
    const bannerPosition = await banner.evaluate((el) => getComputedStyle(el).position)
    assert.notEqual(bannerPosition, 'fixed', 'UpdateAvailableBanner must stay in normal document flow')

    // Also verify banner renders at top of SettingsShell
    await page.goto(`${url}/#settings/nodes`)
    await banner.waitFor({ state: 'visible' })

    // Dismiss hides banner and stays hidden across another refresh on the same build
    await banner.getByRole('button', { name: '稍后' }).click()
    await banner.waitFor({ state: 'hidden' })
    const fetchesBeforeSame = stateFetchCount
    host.hub.changed()
    await until(() => stateFetchCount > fetchesBeforeSame, 5_000)
    assert.equal(await banner.count(), 0, 'Dismissed banner must stay hidden for same hostWebBuildId')

    // Visibility recovery (>= 10s away) triggers lightweight refresh and reveals a newer build
    simulatedWebBuildId = 'feedface00000003'
    const fetchesBeforeVis = stateFetchCount
    await page.evaluate(() => {
      const origNow = Date.now
      let offset = 0
      Date.now = () => origNow.call(Date) + offset
      Object.defineProperty(document, 'hidden', { configurable: true, get: () => true })
      document.dispatchEvent(new Event('visibilitychange'))
      offset = 12_000
      Object.defineProperty(document, 'hidden', { configurable: true, get: () => false })
      document.dispatchEvent(new Event('visibilitychange'))
      Date.now = origNow
    })
    await until(() => stateFetchCount > fetchesBeforeVis, 5_000)
    await banner.waitFor({ state: 'visible' })
    assert.equal(await banner.getAttribute('data-host-build'), 'feedface00000003')

    // Clicking 立即刷新 reloads the page and clears banner once build matches
    simulatedWebBuildId = null
    await Promise.all([
      page.waitForNavigation({ waitUntil: 'domcontentloaded' }),
      banner.getByRole('button', { name: '立即刷新' }).click(),
    ])
    await page.getByRole('heading', { name: '节点与工具' }).waitFor({ state: 'visible' })
    assert.equal(await banner.count(), 0, 'Banner must be cleared after refreshing onto matching build')

    // =========================================================================
    // 2. NodesPage Fleet Build Parity & 1-Click Remote Node Update
    // =========================================================================
    await page.getByText('4 台在线机器的节点程序落后于主控版本（主控 a1b2c3d4）').waitFor({ state: 'visible' })
    const syncAllBtn = page.getByRole('button', { name: '一键同步可更新节点' })
    await syncAllBtn.waitFor({ state: 'visible' })

    const syncedRow = page.locator('tbody tr', { hasText: '工作站同步' })
    await syncedRow.getByText('已同步').waitFor({ state: 'visible' })
    await syncedRow.getByText('a1b2c3d4').waitFor({ state: 'visible' })

    const autoRow = page.locator('tbody tr', { hasText: '可自动更新节点' })
    await autoRow.getByText('版本落后').waitFor({ state: 'visible' })
    await autoRow.getByRole('button', { name: '同步更新' }).waitFor({ state: 'visible' })

    const inlineRow = page.locator('tbody tr', { hasText: '行内同步节点' })
    await inlineRow.getByText('版本落后').waitFor({ state: 'visible' })
    await inlineRow.getByRole('button', { name: '同步更新' }).click()
    await inlineRow.getByText('已同步').waitFor({ state: 'visible' })
    await page.getByText('3 台在线机器的节点程序落后于主控版本（主控 a1b2c3d4）').waitFor({ state: 'visible' })

    const legacyRow = page.locator('tbody tr', { hasText: '旧版Mac节点' })
    await legacyRow.getByText('版本落后').waitFor({ state: 'visible' })
    assert.equal(
      await legacyRow.getByRole('button', { name: '同步更新' }).count(),
      0,
      'Legacy non-self-updatable node must not show inline 同步更新 button',
    )

    // 2A. Legacy node NodeSheet: explanation Callout + OS-tailored CodeSnippet
    await legacyRow.click()
    const sheet = page.getByRole('dialog').last()
    await sheet.waitFor({ state: 'visible' })
    await sheet.getByText('节点程序版本').waitFor({ state: 'visible' })
    await sheet.getByText('3.0.0 · 旧版').waitFor({ state: 'visible' })
    await sheet.getByText('主控版本: 3.0.0 · a1b2c3d4').waitFor({ state: 'visible' })
    await sheet
      .getByText('该节点尚未支持一键在线同步（旧版节点或开发仓库模式），本次手动更新后，后续更新即可直接在控制台一键同步')
      .waitFor({ state: 'visible' })
    // Renders exact server-supplied manualUpdateCommand (single source of truth, zero git pull)
    const expectedManual = formatManualNodeUpdateCommand('darwin', '3.0.0')
    await sheet.getByText('macOS (launchctl)').waitFor({ state: 'visible' })
    const snippetText = (await sheet.locator('pre').textContent()) ?? ''
    assert.equal(snippetText, expectedManual)
    assert.ok(snippetText.includes('tycho update --from'))
    assert.ok(snippetText.includes('launchctl kickstart -k'))
    assert.equal(snippetText.includes('git pull'), false)
    assert.equal(snippetText.includes('app/current'), false)
    assert.equal(await sheet.getByRole('button', { name: '同步至主控版本' }).count(), 0)
    await sheet.getByRole('button', { name: '关闭' }).last().click()
    await sheet.waitFor({ state: 'hidden' })

    // 2B. Updatable node NodeSheet: inline error (NODE_INFLIGHT) then successful 1-click sync
    await autoRow.click()
    await sheet.waitFor({ state: 'visible' })
    await sheet.getByText('3.0.0 · 11112222').waitFor({ state: 'visible' })
    const syncBtn = sheet.getByRole('button', { name: '同步至主控版本' })
    await syncBtn.click()
    await sheet.getByRole('alert').getByText('目标机器仍有进行中的对话回合，请完成后再同步').waitFor({ state: 'visible' })

    // Retry succeeds -> shows receipt and updates badge to 已与主控同步
    await syncBtn.click()
    await sheet.getByText('已应用主控版本 a1b2c3d4，节点正在自动重启并重连…').waitFor({ state: 'visible' })
    await sheet.getByText('已与主控同步').waitFor({ state: 'visible' })
    await sheet.getByRole('button', { name: '关闭' }).last().click()
    await sheet.waitFor({ state: 'hidden' })

    // 2C. Bulk 1-click sync on NodesPage updates remaining eligible node (node-bulk)
    await page.getByText('2 台在线机器的节点程序落后于主控版本（主控 a1b2c3d4）').waitFor({ state: 'visible' })
    await syncAllBtn.click()
    await page.getByText('1 台在线机器的节点程序落后于主控版本（主控 a1b2c3d4）').waitFor({ state: 'visible' })
    assert.equal(await syncAllBtn.count(), 0, 'Bulk sync button hides once only legacy outdated nodes remain')
    assert.deepEqual(updateCalls, ['node-inline', 'node-auto', 'node-auto', 'node-bulk'])

    // =========================================================================
    // 3. Accounts KPI Truncation Fix (0 horizontal overflow on long masked email)
    // =========================================================================
    await page.goto(`${url}/#settings/accounts`)
    await page.getByRole('heading', { name: '账号', exact: true }).waitFor({ state: 'visible' })
    await page.locator(`span[title="${longEmail}"]`).waitFor({ state: 'visible' })

    for (const width of [1440, 1024]) {
      await page.setViewportSize({ width, height: 900 })
      const kpiCheck = await page.evaluate((expectedEmail) => {
        const valueEl = [...document.querySelectorAll('span[title]')].find(
          (el) => el.getAttribute('title') === expectedEmail,
        )
        if (!valueEl) return { found: false as const }
        const card = valueEl.closest('.rounded-card') as HTMLElement | null
        if (!card) return { found: false as const }
        const grid = card.parentElement as HTMLElement | null
        const allCards = grid ? ([...grid.children] as HTMLElement[]) : [card]
        const cardRect = card.getBoundingClientRect()
        const valRect = valueEl.getBoundingClientRect()
        const cs = getComputedStyle(valueEl)
        return {
          found: true as const,
          overflowingCards: allCards.filter((c) => c.scrollWidth > c.clientWidth + 1).length,
          cardScrollWidth: card.scrollWidth,
          cardClientWidth: card.clientWidth,
          valRight: valRect.right,
          cardRight: cardRect.right,
          textOverflow: cs.textOverflow,
          overflowX: cs.overflowX,
          title: valueEl.getAttribute('title'),
        }
      }, longEmail)

      assert.equal(kpiCheck.found, true, `Expected KPI value with title=${longEmail} at ${width}px`)
      assert.equal(kpiCheck.overflowingCards, 0, `No KPI card may overflow horizontally at ${width}px`)
      assert.ok(
        kpiCheck.cardScrollWidth <= kpiCheck.cardClientWidth + 1,
        `Card scrollWidth (${kpiCheck.cardScrollWidth}) must be <= clientWidth (${kpiCheck.cardClientWidth}) at ${width}px`,
      )
      assert.ok(
        kpiCheck.valRight <= kpiCheck.cardRight + 0.5,
        `Value right (${kpiCheck.valRight}) must stay within card right (${kpiCheck.cardRight}) at ${width}px`,
      )
      assert.equal(kpiCheck.textOverflow, 'ellipsis')
      assert.equal(kpiCheck.overflowX, 'hidden')
    }

    assert.deepEqual(errors, [], `Unexpected page errors: ${errors.join('; ')}`)
  },
)
