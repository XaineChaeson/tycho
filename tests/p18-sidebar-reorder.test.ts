import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { chromium, type Locator, type Page } from 'playwright-core'
import { createHost } from '../src/cli/main.ts'
import {
  ensureGroupInOrder,
  getProjectGroupOrder,
  mutateProjectGroup,
  reorderProjects,
} from '../src/host/project-order.ts'
import { candidateAssets, until } from './rig.ts'

const executablePath = process.env.TYCHO_BROWSER
const screenshotDir = process.env.P18_SCREENSHOT_DIR || ''

async function authedJson<T>(
  baseUrl: string,
  cookie: string,
  path: string,
  body?: unknown,
): Promise<{ status: number; data: T }> {
  const res = await fetch(`${baseUrl}${path}`, {
    method: body === undefined ? 'GET' : 'POST',
    headers: {
      Cookie: cookie,
      ...(body === undefined ? {} : { 'X-Tycho': '1', 'Content-Type': 'application/json' }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  })
  const data = (await res.json()) as T
  return { status: res.status, data }
}

async function loginCookie(baseUrl: string, secret: string): Promise<string> {
  const res = await fetch(`${baseUrl}/api/login`, {
    method: 'POST',
    headers: { 'X-Tycho': '1', 'Content-Type': 'application/json' },
    body: JSON.stringify({ secret }),
  })
  assert.equal(res.status, 200)
  const raw = res.headers.get('set-cookie') ?? ''
  return raw.split(';')[0] ?? ''
}

async function snap(page: Page, name: string, waitAnimations = true) {
  if (!screenshotDir) return
  await mkdir(screenshotDir, { recursive: true })
  if (waitAnimations) {
    await page.evaluate(async () => {
      const anims = document.getAnimations()
      if (anims.length) await Promise.allSettled(anims.map((a) => a.finished))
    })
  }
  await page.screenshot({ path: join(screenshotDir, name), fullPage: false })
}

async function centerOf(locator: Locator): Promise<{ x: number; y: number }> {
  const box = await locator.boundingBox()
  assert.ok(box, 'Expected element bounding box to exist')
  return { x: box.x + box.width / 2, y: box.y + box.height / 2 }
}

async function pointerDrag(
  page: Page,
  from: { x: number; y: number },
  to: { x: number; y: number },
  steps = 16,
  holdBeforeDropMs = 80,
) {
  await page.mouse.move(from.x, from.y)
  await page.mouse.down()
  const dir = to.y >= from.y ? 1 : -1
  await page.mouse.move(from.x, from.y + dir * 10, { steps: 3 })
  await page.waitForTimeout(40)
  await page.mouse.move(to.x, to.y, { steps })
  if (holdBeforeDropMs > 0) await page.waitForTimeout(holdBeforeDropMs)
  await page.mouse.up()
  await page.locator('[data-dnd-dragging]').waitFor({ state: 'hidden', timeout: 3_000 }).catch(() => {})
  await page.waitForTimeout(80)
}

test('P18 Track C backend: independent project-group-order, atomic reorder, group CRUD, and hierarchy safety', async (t) => {
  const data = await mkdtemp(join(tmpdir(), 'tycho-p18-order-'))
  const cleanup: Array<() => Promise<void>> = []
  t.after(async () => {
    for (const fn of cleanup.reverse()) await fn().catch(() => {})
    await rm(data, { recursive: true, force: true, maxRetries: 6 })
  })

  const secret = randomUUID()
  const host = createHost({ data: join(data, 'host'), secret, nodes: {} })
  const baseUrl = await host.listen()
  cleanup.push(() => {
    host.server.closeAllConnections()
    return host.close()
  })
  const cookie = await loginCookie(baseUrl, secret)

  // 1. ensureGroupInOrder places new non-empty group before trailing "" or appends when "" is moved up
  ensureGroupInOrder(host.store, '')
  assert.deepEqual(getProjectGroupOrder(host.store), [''])
  ensureGroupInOrder(host.store, '投研')
  assert.deepEqual(getProjectGroupOrder(host.store), ['投研', ''])
  ensureGroupInOrder(host.store, '工程')
  assert.deepEqual(getProjectGroupOrder(host.store), ['投研', '工程', ''])

  // Move "" to top explicitly -> new category appends instead of inserting before ""
  reorderProjects(host.store, { groupOrder: ['', '投研', '工程'] })
  ensureGroupInOrder(host.store, '运维')
  assert.deepEqual(getProjectGroupOrder(host.store), ['', '投研', '工程', '运维'])

  // 2. Create projects (root + children)
  const p1 = host.hub.project({ name: '量化回测', group: '投研', order: 0 })
  const p2 = host.hub.project({ name: '因子工厂', group: '投研', order: 1 })
  const childA = host.hub.project({ name: '日频挖掘', parent: p2.id, order: 0 })
  const childB = host.hub.project({ name: '高频盘口', parent: p2.id, order: 1 })
  const p3 = host.hub.project({ name: '多机调度', group: '工程', order: 0 })

  // 3. POST /api/projects/group create + 409 duplicate
  const dupCreate = await authedJson<{ code?: string }>(baseUrl, cookie, '/api/projects/group', {
    action: 'create',
    name: '运维',
  })
  assert.equal(dupCreate.status, 409)
  assert.equal(dupCreate.data.code, 'GROUP_EXISTS')

  const okCreate = await authedJson<{ ok: boolean; groupOrder: string[] }>(baseUrl, cookie, '/api/projects/group', {
    action: 'create',
    name: '实验室',
  })
  assert.equal(okCreate.status, 200)
  assert.equal(okCreate.data.ok, true)
  assert.deepEqual(okCreate.data.groupOrder, ['', '投研', '工程', '运维', '实验室'])

  // 4. POST /api/projects/reorder: reorder projects within category NEVER alters groupOrder
  const beforeOrder = getProjectGroupOrder(host.store)
  const reorderInGroup = await authedJson<{ ok: boolean; groupOrder: string[] }>(
    baseUrl,
    cookie,
    '/api/projects/reorder',
    {
      projects: [
        { id: p2.id, group: '投研', order: 0, pinned: false },
        { id: p1.id, group: '投研', order: 1, pinned: false },
      ],
    },
  )
  assert.equal(reorderInGroup.status, 200)
  assert.deepEqual(reorderInGroup.data.groupOrder, beforeOrder)
  assert.equal(host.store.needProject(p2.id).order, 0)
  assert.equal(host.store.needProject(p1.id).order, 1)

  // 5. Moving project to "" clears group_name (undefined) & preserves empty source category "工程"
  const moveToUngrouped = await authedJson<{ ok: boolean }>(baseUrl, cookie, '/api/projects/reorder', {
    projects: [{ id: p3.id, group: '', order: 0, pinned: false }],
  })
  assert.equal(moveToUngrouped.status, 200)
  assert.equal(host.store.needProject(p3.id).group, undefined)
  assert.ok(getProjectGroupOrder(host.store).includes('工程'), 'Empty category must remain in groupOrder')

  // 6. Pinning & unpinning root project via reorder endpoint
  await authedJson(baseUrl, cookie, '/api/projects/reorder', {
    projects: [{ id: p1.id, order: 0, pinned: true }],
  })
  assert.equal(host.store.getMeta<boolean>('project-pinned', p1.id), true)
  assert.equal(host.store.needProject(p1.id).group, '投研', 'Pinning without group keeps original group')

  await authedJson(baseUrl, cookie, '/api/projects/reorder', {
    projects: [{ id: p1.id, group: '投研', order: 1, pinned: false }],
  })
  assert.equal(host.store.getMeta<boolean>('project-pinned', p1.id), undefined)

  // 7. Hierarchy safety: child projects ONLY update order, NEVER group or pinned
  const childReorder = await authedJson<{ ok: boolean }>(baseUrl, cookie, '/api/projects/reorder', {
    projects: [
      { id: childB.id, order: 0, group: '劫持分类', pinned: true },
      { id: childA.id, order: 1, group: '劫持分类', pinned: true },
    ],
  })
  assert.equal(childReorder.status, 200)
  const storedChildB = host.store.needProject(childB.id)
  const storedChildA = host.store.needProject(childA.id)
  assert.equal(storedChildB.order, 0)
  assert.equal(storedChildA.order, 1)
  assert.equal(storedChildB.parent, p2.id)
  assert.equal(storedChildB.group, undefined, 'Child project group must remain undefined')
  assert.equal(host.store.getMeta<boolean>('project-pinned', childB.id), undefined, 'Child project must never be pinned')

  // 8. Rename category updates projects AND preserves slot in groupOrder; 409 on collision
  const dupRename = await authedJson<{ code?: string }>(baseUrl, cookie, '/api/projects/group', {
    action: 'rename',
    name: '投研',
    nextName: '工程',
  })
  assert.equal(dupRename.status, 409)
  assert.equal(dupRename.data.code, 'GROUP_EXISTS')

  const okRename = await authedJson<{ ok: boolean; updatedProjects: number; groupOrder: string[] }>(
    baseUrl,
    cookie,
    '/api/projects/group',
    { action: 'rename', name: '投研', nextName: '量化研究' },
  )
  assert.equal(okRename.status, 200)
  assert.equal(okRename.data.updatedProjects, 2)
  assert.deepEqual(okRename.data.groupOrder, ['', '量化研究', '工程', '运维', '实验室'])
  assert.equal(host.store.needProject(p1.id).group, '量化研究')
  assert.equal(host.store.needProject(p2.id).group, '量化研究')

  // 9. Dissolve category removes category from groupOrder and moves projects to ungrouped (NEVER deletes!)
  const dissolve = mutateProjectGroup(host.store, { action: 'dissolve', name: '量化研究' })
  assert.equal(dissolve.action, 'dissolve')
  assert.equal(dissolve.movedProjects, 2)
  assert.deepEqual(dissolve.groupOrder, ['', '工程', '运维', '实验室'])
  assert.equal(host.store.needProject(p1.id).group, undefined)
  assert.equal(host.store.needProject(p2.id).group, undefined)
  assert.equal(host.store.needProject(childA.id).parent, p2.id, 'Child projects must survive category dissolve')

  // 10. Reorder categories independently
  const groupReorder = await authedJson<{ ok: boolean; groupOrder: string[] }>(
    baseUrl,
    cookie,
    '/api/projects/reorder',
    { groupOrder: ['实验室', '工程', '运维', ''] },
  )
  assert.equal(groupReorder.status, 200)
  assert.deepEqual(groupReorder.data.groupOrder, ['实验室', '工程', '运维', ''])

  // 11. Reorder setting a previously unseen non-empty item.group (without groupOrder) calls ensureGroupInOrder
  const implicitGroup = await authedJson<{ ok: boolean; groupOrder: string[] }>(
    baseUrl,
    cookie,
    '/api/projects/reorder',
    { projects: [{ id: p1.id, group: '新自动分类', order: 0 }] },
  )
  assert.equal(implicitGroup.status, 200)
  assert.equal(host.store.needProject(p1.id).group, '新自动分类')
  assert.deepEqual(implicitGroup.data.groupOrder, ['实验室', '工程', '运维', '新自动分类', ''])
})

test(
  'P18 Track C Edge E2E: two-tier @dnd-kit/react drag-and-drop, 450ms spring-loaded expand, menus & reload persistence',
  {
    skip: executablePath ? false : 'Set TYCHO_BROWSER to Chromium/Edge binary',
    timeout: 90_000,
  },
  async (t) => {
    const data = await mkdtemp(join(tmpdir(), 'tycho-p18-e2e-'))
    const cleanup: Array<() => Promise<void>> = []
    t.after(async () => {
      for (const fn of cleanup.reverse()) await fn().catch(() => {})
      await rm(data, { recursive: true, force: true, maxRetries: 6 })
    })

    const secret = randomUUID()
    const host = createHost({
      data: join(data, 'host'),
      secret,
      nodes: {},
      assets: await candidateAssets(),
    })
    const url = await host.listen()
    cleanup.push(() => {
      host.server.closeAllConnections()
      return host.close()
    })

    // Seed two categories + parent with 2 leads + ungrouped project
    const pQuant = host.hub.project({ name: '量化回测', group: '投研', order: 0 })
    const pFactor = host.hub.project({ name: '因子工厂', group: '投研', order: 1 })
    const cDaily = host.hub.project({ name: '日频挖掘', parent: pFactor.id, order: 0 })
    const cTick = host.hub.project({ name: '高频盘口', parent: pFactor.id, order: 1 })
    const pFleet = host.hub.project({ name: '多机调度', group: '工程', order: 0 })
    const pTerm = host.hub.project({ name: '终端网关', group: '工程', order: 1 })
    const pMisc = host.hub.project({ name: '临时试验', order: 0 })
    reorderProjects(host.store, { groupOrder: ['投研', '工程', ''] })

    const browser = await chromium.launch({ executablePath, headless: true })
    cleanup.push(() => browser.close())
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 2 })
    const errors: string[] = []
    page.on('pageerror', (e) => errors.push(e.message))
    page.setDefaultTimeout(10_000)

    let reorderCalls = 0
    page.on('request', (req) => {
      if (req.method() === 'POST' && new URL(req.url()).pathname === '/api/projects/reorder') {
        reorderCalls++
      }
    })

    await page.goto(url)
    await page.getByLabel('连接密钥').fill(secret)
    await page.getByRole('button', { name: '连接', exact: true }).click()
    await page.locator('#sidebar').waitFor({ state: 'visible' })
    await page.getByRole('button', { name: '浅色', exact: true }).click()

    const readGroupKeys = () =>
      page.locator('#sidebar [data-testid^="group-section-"]').evaluateAll((els) =>
        els.map((el) => el.getAttribute('data-group-key') ?? ''),
      )
    const readProjectIdsInGroup = (slug: string) =>
      page.locator(`#sidebar [data-testid="group-body-${slug}"] [data-project-id]`).evaluateAll((els) =>
        els.map((el) => el.getAttribute('data-project-id') ?? ''),
      )

    // 1. Zero HTML5 draggable attributes anywhere in #sidebar
    const nativeDraggables = await page.locator('#sidebar [draggable="true"]').count()
    assert.equal(nativeDraggables, 0, 'Sidebar must have zero HTML5 draggable attributes')
    assert.deepEqual(await readGroupKeys(), ['投研', '工程', ''])

    // 2. Normal click still navigates cleanly (distance constraint protects clicks)
    await page.getByTestId(`project-row-${pQuant.id}`).getByRole('button', { name: '量化回测', exact: true }).click()
    await until(async () => (await page.evaluate(() => location.hash)).includes(pQuant.id), 4_000)

    // 3. Create empty category "运维" via + Menu -> 新建分类 dialog
    await page.getByTestId('sidebar-add-menu').click()
    await page.getByRole('menuitem', { name: '新建分类' }).click()
    await page.getByLabel('分类名称').fill('运维')
    await page.getByRole('button', { name: '创建', exact: true }).click()
    await page.getByRole('dialog', { name: '新建分类', exact: true }).waitFor({ state: 'hidden' })
    await page.getByTestId('group-empty-运维').waitFor({ state: 'visible' })
    assert.deepEqual(await readGroupKeys(), ['投研', '工程', '运维', ''])

    // 4. Real pointer drag within category "投研": drag 量化回测 below 因子工厂 (category order unchanged!)
    reorderCalls = 0
    const fromQuant = await centerOf(page.getByTestId(`project-row-${pQuant.id}`))
    const toFactor = await centerOf(page.getByTestId(`project-row-${pFactor.id}`))
    await pointerDrag(page, fromQuant, { x: toFactor.x, y: toFactor.y + 8 })
    await until(async () => (await readProjectIdsInGroup('投研'))[0] === pFactor.id, 5_000)
    assert.equal(reorderCalls, 1, 'Within-category drag must issue exactly 1 atomic reorder request')
    assert.deepEqual(await readGroupKeys(), ['投研', '工程', '运维', ''], 'Project reorder must NEVER alter category order')

    // 5. Capture mid-drag screenshot of parent project with +2 个分管 badge + Escape cancels with 0 API calls
    const callsBeforeCancel = reorderCalls
    const fromFactor = await centerOf(page.getByTestId(`project-row-${pFactor.id}`))
    await page.mouse.move(fromFactor.x, fromFactor.y)
    await page.mouse.down()
    await page.mouse.move(fromFactor.x, fromFactor.y + 12, { steps: 3 })
    await page.getByTestId('dnd-overlay-project').waitFor({ state: 'visible' })
    await page.waitForTimeout(80)
    // Read live coordinates of 运维 after 因子工厂's 2 children collapse on pickup
    const toOps = await centerOf(page.getByTestId('group-header-运维'))
    await page.mouse.move(toOps.x, toOps.y, { steps: 14 })
    await page.waitForTimeout(260)
    const overlayText = await page.getByTestId('dnd-overlay-project').innerText()
    assert.ok(overlayText.includes('因子工厂') && overlayText.includes('+2 个分管'), `Unexpected overlay pill: ${overlayText}`)
    await snap(page, '02-p18-sidebar-dnd-dragging-light.png', false)

    await page.keyboard.press('Escape')
    await page.locator('[data-dnd-dragging]').waitFor({ state: 'hidden', timeout: 3_000 }).catch(() => {})
    await page.mouse.up()
    await page.waitForTimeout(220)
    assert.equal(reorderCalls, callsBeforeCancel, 'Escape cancel must make ZERO reorder API calls')
    assert.equal((await readProjectIdsInGroup('投研'))[0], pFactor.id, 'Escape must restore original order')

    // 6. Cross-category pointer drag: drag 多机调度 from 工程 into empty category 运维
    const fromFleet = await centerOf(page.getByTestId(`project-row-${pFleet.id}`))
    const toOpsHdr = await centerOf(page.getByTestId('group-header-运维'))
    await pointerDrag(page, fromFleet, toOpsHdr)
    await until(async () => (await readProjectIdsInGroup('运维')).includes(pFleet.id), 5_000)

    // 7. 450ms spring-loaded auto-expand: collapse 投研, hover 终端网关 over 投研 header -> expands -> drop inside
    const researchToggle = page.getByTestId('group-header-投研').getByRole('button', { name: /投研/ })
    await researchToggle.click()
    assert.equal(await page.getByTestId(`project-row-${pQuant.id}`).count(), 0, 'Collapsed category must hide children')

    const fromTerm = await centerOf(page.getByTestId(`project-row-${pTerm.id}`))
    const researchHdr = await centerOf(page.getByTestId('group-header-投研'))
    await page.mouse.move(fromTerm.x, fromTerm.y)
    await page.mouse.down()
    await page.mouse.move(fromTerm.x, fromTerm.y - 12, { steps: 3 })
    await page.mouse.move(researchHdr.x, researchHdr.y, { steps: 14 })
    // Hold > 450ms for spring-loaded expand!
    await page.getByTestId(`project-row-${pQuant.id}`).waitFor({ state: 'visible', timeout: 3_000 })
    const quantAfterExpand = await centerOf(page.getByTestId(`project-row-${pQuant.id}`))
    await page.mouse.move(quantAfterExpand.x, quantAfterExpand.y + 8, { steps: 10 })
    await page.waitForTimeout(80)
    await page.mouse.up()
    await page.locator('[data-dnd-dragging]').waitFor({ state: 'hidden', timeout: 3_000 }).catch(() => {})
    await page.waitForTimeout(80)
    await until(async () => (await readProjectIdsInGroup('投研')).includes(pTerm.id), 5_000)
    // Empty category 工程 remains visible with calm empty drop slot!
    await page.getByTestId('group-empty-工程').waitFor({ state: 'visible' })

    // 8. Tier-1 category drag reorder: drag 运维 header above 投研
    const fromOpsHdr = await centerOf(page.getByTestId('group-header-运维'))
    const toResHdr = await centerOf(page.getByTestId('group-header-投研'))
    await pointerDrag(page, fromOpsHdr, toResHdr)
    await until(async () => (await readGroupKeys())[0] === '运维', 5_000)

    // 9. Non-drag Menu + MenuSubmenu ("移动到分类 ▸"): move 临时试验 into 工程, then capture clean Light screenshot
    await page.getByRole('button', { name: '临时试验 的操作', exact: true }).click({ force: true })
    const moveSub = page.getByRole('menuitem', { name: '移动到分类' })
    await moveSub.hover()
    await page.getByRole('menuitem', { name: '工程', exact: true }).waitFor({ state: 'visible' })
    await snap(page, '01-p18-sidebar-categories-light.png')
    await page.getByRole('menuitem', { name: '工程', exact: true }).click()
    await until(async () => (await readProjectIdsInGroup('工程')).includes(pMisc.id), 5_000)

    // 10. Reload page and verify ALL reorders, cross-category moves, and category order persisted!
    const expectedGroups = await readGroupKeys()
    const expectedResearch = await readProjectIdsInGroup('投研')
    const expectedOps = await readProjectIdsInGroup('运维')
    const expectedEng = await readProjectIdsInGroup('工程')

    await page.reload()
    await page.locator('#sidebar').waitFor({ state: 'visible' })
    await until(async () => (await readGroupKeys())[0] === expectedGroups[0], 5_000)
    assert.deepEqual(await readGroupKeys(), expectedGroups, 'Category order must persist across reload')
    assert.deepEqual(await readProjectIdsInGroup('投研'), expectedResearch, '投研 projects must persist across reload')
    assert.deepEqual(await readProjectIdsInGroup('运维'), expectedOps, '运维 projects must persist across reload')
    assert.deepEqual(await readProjectIdsInGroup('工程'), expectedEng, '工程 projects must persist across reload')

    // Verify child projects (日频挖掘, 高频盘口) stayed attached to 因子工厂
    assert.equal(await page.getByTestId(`project-row-${cDaily.id}`).count(), 1)
    assert.equal(await page.getByTestId(`project-row-${cTick.id}`).count(), 1)

    // Verify 0 raw <select> and 0 raw <details>
    assert.equal(await page.locator('select, details').count(), 0)
    assert.deepEqual(errors, [], `Unexpected page errors: ${errors.join('; ')}`)
  },
)
