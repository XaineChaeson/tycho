import assert from 'node:assert/strict'
import { randomBytes, randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import { chromium } from 'playwright-core'
import type { Entry, State } from '../src/contracts/api.ts'
import { open as openCodex } from '../src/drivers/codex.ts'
import { connect as connectCodexRpc } from '../src/drivers/codex-rpc.ts'
import { route as maintenanceRoute } from '../src/host/maintenance.ts'
import { route as inspectRoute } from '../src/host/routes/inspect.ts'
import { Host } from '../src/host/server.ts'
import { import44 } from '../src/migration/legacy.ts'
import { route as continuityRoute } from '../src/modules/continuity.ts'
import { AgentNode } from '../src/node/node.ts'
import { Store } from '../src/store/store.ts'
import { fixture as codexFixture } from './codex-provider.ts'
import { createBoundLegacyScenario, createV73Fixture } from './helpers/v73-fixture.ts'
import { candidateAssets, until } from './rig.ts'

const CODEX_BIN = process.env.TYCHO_CODEX_TEST_BIN || process.env.TYCHO_TEST_CODEX
const BROWSER_BIN = process.env.TYCHO_BROWSER

test('import44: resolves machine id->uid, reads v73 setting KVs, selects trusted context, cleans failed staging, and includes legacy history in continuity', async (t) => {
  const workRoot = mkdtempSync(join(tmpdir(), 'tycho-legacy-unit-'))
  t.after(() => rmSync(workRoot, { recursive: true, force: true, maxRetries: 4 }))

  const legacyDir = join(workRoot, 'legacy')
  const separateFilesRoot = join(workRoot, 'separate-files')
  const importedDir = join(workRoot, 'imported')
  const cwd = join(workRoot, 'repo')
  mkdirSync(cwd, { recursive: true })

  // Build v73 fixture with BOTH an open trusted context AND a later closed untrusted context
  // to verify smart context selection does not blindly take the last row.
  const scenario = createBoundLegacyScenario(legacyDir, {
    cwd,
    threadId: 'thr_smart_select_001',
    machineId: 'mac-legacy-id',
    machineUid: 'uid-live-machine',
    unconfirmedState: 'processing',
    attachmentName: 'notes.txt',
    attachmentContent: 'exact-v73-attachment-body',
  })

  // Also test `filesRoot` separation: copy attachment out to separateFilesRoot and delete from legacyDir
  const movedFile = join(separateFilesRoot, 'projects', scenario.projectId, 'files', scenario.attachmentId)
  mkdirSync(dirname(movedFile), { recursive: true })
  writeFileSync(movedFile, readFileSync(scenario.attachmentPath))
  rmSync(scenario.attachmentPath)

  // Add a second project with scheduler disabled (`project_scheduler.<id> = false`) and a closed later context on scenario.segmentId
  const extraDir = join(workRoot, 'legacy-extra')
  const extraFixture = createV73Fixture(extraDir, {
    machines: [{ id: 'mac-old', uid: 'uid-real', host: 'box-1', nodeId: 'node-1' }],
    projects: [
      { id: 'proj-core-only', name: '仅核心项目', machines: ['mac-old'], schedulerEnabled: false },
    ],
    segments: [
      { id: 'seg-smart', projectId: 'proj-core-only', seq: 1, title: '真实工作标题', workspace: { uid: 'uid-real', machine: 'mac-old', nodeId: 'node-1', path: cwd } },
    ],
    contexts: [
      {
        id: 'ctx-good-open',
        segmentId: 'seg-smart',
        projectId: 'proj-core-only',
        sessionRef: 'thr_good_open',
        state: 'open',
        hostMachineUid: 'uid-real',
        machineId: 'mac-old',
        executor: 'codex',
        cwd,
        trustedOwnerController: true,
      },
      {
        id: 'ctx-later-closed-untrusted',
        segmentId: 'seg-smart',
        projectId: 'proj-core-only',
        sessionRef: 'thr_bad_closed',
        state: 'closed',
        hostMachineUid: 'uid-real',
        machineId: 'mac-old',
        executor: 'codex',
        cwd,
        credentialRef: 'managed-cred-ref',
        trustedOwnerController: false,
      },
    ],
  })

  const resA = await import44(scenario.dbPath, importedDir, { filesRoot: separateFilesRoot })
  assert.equal(resA.projects, 2)
  assert.equal(resA.topics, 2)
  assert.equal(resA.entries, 3)
  assert.deepEqual(resA.gaps.missingFiles, undefined)
  assert.ok(!resA.gaps.unboundTopics?.includes(scenario.segmentId))

  const storeA = new Store(join(importedDir, 'host.db'))
  try {
    const machines = storeA.listMachines()
    assert.equal(machines.length, 1)
    assert.equal(machines[0]!.id, 'uid-live-machine')
    assert.equal(machines[0]!.user, 'tycho-owner')
    assert.deepEqual(machines[0]!.folders, [cwd])

    const project = storeA.needProject(scenario.projectId)
    assert.deepEqual(project.machines, ['uid-live-machine'])
    assert.equal(project.chat, true)
    assert.equal(project.icon, '核')

    const topic = storeA.needTopic(scenario.segmentId)
    assert.equal(topic.name, '原线程接续验证')
    assert.equal(topic.node, 'uid-live-machine')
    assert.equal(topic.thread, 'thr_smart_select_001')
    assert.equal(topic.cwd, cwd)
    assert.equal(topic.revision, 2)

    // Verify completed vs unconfirmed migrated events and receipts
    const evs = storeA.readEvents(0, scenario.segmentId).map((c) => (c.type === 'entry' ? c.entry : null)).filter(Boolean) as Entry[]
    assert.equal(evs.length, 4) // 3 message events + 1 unconfirmed status event
    assert.equal((evs[0]!.detail as any)?.completed, true)
    assert.equal((evs[1]!.detail as any)?.completed, true)
    assert.equal((evs[2]!.detail as any)?.unconfirmed, true)
    assert.equal((evs[2]!.detail as any)?.files?.[0]?.path, scenario.attachmentId)
    assert.equal(evs[3]!.type, 'status')
    assert.equal(evs[3]!.state, 'unconfirmed')

    const rDone = storeA.needReceipt(scenario.historyMessageIds[0])
    assert.equal(rDone.state, 'completed')
    assert.ok(rDone.digest)
    const rUnconf = storeA.needReceipt(scenario.unconfirmedMessageId)
    assert.equal(rUnconf.state, 'unconfirmed')
    assert.equal(storeA.countOutbox(), 0)
    assert.equal(storeA.countInflight(), 0)

    // Verify sidebarGroups & pairedNodeUser metadata persisted
    assert.deepEqual(storeA.getMeta('sidebarGroups', 'default'), { order: ['核心验证'], collapsed: [] })
    assert.ok(storeA.getMeta('pairedNodeUser', 'uid-live-machine'))

    // Verify continuity.ts includes legacy messages AND unresolved receipt warning
    const followTopic = storeA.putTopic({
      id: 'topic-followup',
      from: scenario.segmentId,
      project: scenario.projectId,
      name: '新上下文',
      node: 'uid-live-machine',
      driver: 'codex',
      cwd,
      settings: {},
      updated: Date.now(),
    })
    const cont = continuityRoute({
      method: 'GET',
      url: new URL(`http://localhost/api/continuity?topic=${followTopic.id}`),
      store: storeA,
    } as any) as { text: string; source: string }
    assert.equal(cont.source, scenario.segmentId)
    assert.ok(cont.text.includes('历史第一条：确认当前分支状态'), 'continuity must include legacy user message')
    assert.ok(cont.text.includes('历史第一条答复：当前分支干净'), 'continuity must include legacy assistant answer')
    assert.ok(cont.text.includes(`原消息尚无终态，不要自动重做 · ${scenario.unconfirmedMessageId}`))
  } finally {
    storeA.close()
  }

  // Test smart router_context selection & project_scheduler=false + machine id->uid in project.machines_json
  const importedExtra = join(workRoot, 'imported-extra')
  await import44(extraFixture.dbPath, importedExtra)
  const storeExtra = new Store(join(importedExtra, 'host.db'))
  try {
    const p = storeExtra.needProject('proj-core-only')
    assert.equal(p.chat, false)
    assert.deepEqual(p.machines, ['uid-real'])
    const seg = storeExtra.needTopic('seg-smart')
    assert.equal(seg.name, '真实工作标题')
    assert.equal(seg.thread, 'thr_good_open')
    assert.equal(seg.node, 'uid-real')
  } finally {
    storeExtra.close()
  }

  // Test staging cleanup on error (invalid schema_version fails & leaves zero staging dirs)
  const badDir = join(workRoot, 'bad-legacy')
  mkdirSync(badDir, { recursive: true })
  const badDbPath = join(badDir, 'ledger.db')
  const badStore = new Store(badDbPath)
  badStore.close()
  const badDestParent = join(workRoot, 'bad-out-parent')
  mkdirSync(badDestParent, { recursive: true })
  await assert.rejects(import44(badDbPath, join(badDestParent, 'target')))
  assert.deepEqual(readdirSync(badDestParent), [], 'failed import44 must remove staging directory')

  // Test reference synthetic backup exact count compatibility when present on this host
  const refBackup = 'D:/code/reports/tycho-2.9/native3/backup/ledger.db'
  if (existsSync(refBackup)) {
    const refOut = join(workRoot, 'ref-imported')
    const refRes = await import44(refBackup, refOut)
    assert.equal(refRes.projects, 2)
    assert.equal(refRes.topics, 1)
    assert.equal(refRes.work, 3)
    assert.equal(refRes.entries, 3)
    assert.deepEqual(refRes.gaps.unboundTopics, ['seg'])
    assert.deepEqual(refRes.gaps.suspendedRules, ['r'])
    assert.equal(refRes.gaps.openTasks?.length, 2)
    assert.equal(refRes.gaps.unaccountedTables, undefined)
  }
})

test(
  'HANDOFF.md step-1 vertical E2E: bound v73 thread -> import44 -> observe while Desktop holds writer -> send -> restart -> continue',
  { skip: !CODEX_BIN, timeout: 90_000 },
  async (t) => {
    const workRoot = mkdtempSync(join(tmpdir(), 'tycho-legacy-e2e-'))
    const closers: Array<() => Promise<void>> = []
    t.after(async () => {
      for (const close of closers.reverse()) {
        try {
          await close()
        } catch {
          // best-effort teardown
        }
      }
      rmSync(workRoot, { recursive: true, force: true, maxRetries: 6 })
    })

    // 1. Start isolated Codex Responses provider & independent "Desktop" client holding a real thread
    const codex = await codexFixture(CODEX_BIN!)
    closers.push(() => codex.close())

    let desktopTurn1Done = false
    const desktop = await connectCodexRpc(
      codex.config,
      (method) => {
        if (method === 'turn/completed') desktopTurn1Done = true
      },
      () => {},
    )
    closers.push(() => desktop.close())

    const started = await desktop.call('thread/start', { cwd: codex.config.cwd })
    const threadId: string = started.thread.id
    assert.ok(threadId, 'independent Codex client must return real threadId')

    const legacyPrompt = 'Legacy user prompt: verify repository state'
    const legacyAnswer = '已完成第 1 轮'
    const unconfirmedPrompt = 'Legacy unconfirmed request: MUST NEVER REPLAY'
    await desktop.call('turn/start', {
      threadId,
      input: [{ type: 'text', text: legacyPrompt, text_elements: [] }],
    })
    await until(() => desktopTurn1Done && codex.calls.length === 1, 20_000)

    // Verify independent Desktop still holds the real thread with 1 completed turn
    const initialRead = await desktop.call('thread/read', { threadId, includeTurns: true })
    assert.equal(initialRead.thread.turns.length, 1)

    // 2. Construct isolated 2.9.44 v73 backup bound to that exact threadId & cwd, with id !== uid,
    //    completed historical turn, 1 unconfirmed processing request, and 1 SHA-256 verified attachment
    const legacyDir = join(workRoot, 'legacy-backup')
    const scenario = createBoundLegacyScenario(legacyDir, {
      cwd: codex.config.cwd,
      threadId,
      executor: 'codex',
      machineId: 'mac-legacy-desktop-1',
      machineUid: 'node-uid-live-1',
      unconfirmedState: 'processing',
      historyUserText: legacyPrompt,
      historyAssistantText: legacyAnswer,
      unconfirmedText: unconfirmedPrompt,
      attachmentName: 'handoff-evidence.txt',
      attachmentContent: 'legacy-attachment-verified-bytes\n',
    })

    // 3. Run import44 into brand-new isolated nativeHostDir
    const nativeHostDir = join(workRoot, 'native-host')
    const nativeNodeDir = join(workRoot, 'native-node')
    const importResult = await import44(scenario.dbPath, nativeHostDir)
    assert.equal(importResult.projects, 2)
    assert.equal(importResult.topics, 2)
    assert.equal(importResult.entries, 3)
    assert.ok(!importResult.gaps.unboundTopics?.includes(scenario.segmentId))

    const hostSecret = randomBytes(24).toString('hex')
    const nodeSecret = randomBytes(24).toString('hex')
    const webAssetsDir = BROWSER_BIN ? await candidateAssets() : undefined

    const startPair = async () => {
      const host = new Host({
        data: nativeHostDir,
        secret: hostSecret,
        nodes: { [scenario.machineUid]: nodeSecret },
        assets: webAssetsDir,
        routes: [inspectRoute, continuityRoute, maintenanceRoute],
      })
      const base = await host.listen()
      const node = new AgentNode({
        url: base,
        data: nativeNodeDir,
        id: scenario.machineUid,
        name: 'Migrated Workstation',
        folders: [codex.config.cwd],
        drivers: [
          {
            id: 'codex',
            label: 'Codex',
            adapter: 'codex',
            command: CODEX_BIN!,
            env: codex.config.env,
            open: openCodex,
          },
        ],
        secret: nodeSecret,
      }).start()

      const loginRes = await fetch(`${base}/api/login`, {
        method: 'POST',
        headers: { 'x-tycho': '1' },
        body: JSON.stringify({ secret: hostSecret }),
      })
      assert.equal(loginRes.status, 200)
      const cookie = loginRes.headers.get('set-cookie')!.split(';')[0]!

      const api = async <T = any>(path: string, body?: unknown): Promise<T> => {
        const res = await fetch(`${base}/api/${path}`, {
          method: body !== undefined ? 'POST' : 'GET',
          headers: { 'x-tycho': '1', cookie },
          body: body !== undefined ? JSON.stringify(body) : undefined,
        })
        const json = (await res.json()) as any
        if (!res.ok) throw new Error(`${path} -> ${res.status}: ${json.error}`)
        return json as T
      }

      await until(async () => (await api<State>('state')).nodes.some((n) => n.id === scenario.machineUid && n.online), 15_000)

      const stop = async () => {
        await node.close()
        host.server.closeAllConnections()
        await host.close()
      }
      return { host, node, base, cookie, api, stop }
    }

    // 4. Boot Host + AgentNode on imported directory while Desktop STILL holds threadId!
    let pair = await startPair()
    let pairClosed = false
    const closeCurrentPair = async () => {
      if (!pairClosed) {
        pairClosed = true
        await pair.stop()
      }
    }
    closers.push(closeCurrentPair)

    // Verify migrated attachment is readable via /api/file
    const fileRes = await fetch(`${pair.base}/api/file?id=${encodeURIComponent(scenario.attachmentId)}`, {
      headers: { cookie: pair.cookie },
    })
    assert.equal(fileRes.status, 200)
    assert.equal(await fileRes.text(), 'legacy-attachment-verified-bytes\n')

    // 5. Open topic + POST /api/observe while Desktop holds writer lock
    const obsRes = await pair.api<{ observing: boolean }>('observe', { topic: scenario.segmentId })
    assert.equal(obsRes.observing, true)

    // Wait for Codex observation to connect and emit controls/queue status
    await until(async () => {
      const rows = await pair.api<Entry[]>(`entries?topic=${scenario.segmentId}`)
      return rows.some((e) => e.type === 'controls' || (e.type === 'status' && e.state === 'queue'))
    }, 20_000)
    await sleep(300)

    const entriesAfterObserve = await pair.api<Entry[]>(`entries?topic=${scenario.segmentId}`)
    const legacyUsers = entriesAfterObserve.filter((e) => e.type === 'user' && e.text === legacyPrompt)
    const legacyAnswers = entriesAfterObserve.filter((e) => e.type === 'answer' && e.text === legacyAnswer)
    assert.equal(legacyUsers.length, 1, `Historical user prompt must appear EXACTLY ONCE, got ${legacyUsers.length}`)
    assert.equal(legacyAnswers.length, 1, `Historical assistant answer must appear EXACTLY ONCE, got ${legacyAnswers.length}`)
    assert.ok(
      entriesAfterObserve.some((e) => e.type === 'user' && e.text === unconfirmedPrompt && (e.detail as any)?.unconfirmed === true),
      'Unconfirmed legacy request must remain visible',
    )
    assert.ok(
      entriesAfterObserve.some((e) => e.type === 'status' && e.state === 'unconfirmed'),
      'Unconfirmed legacy status indicator must remain visible',
    )
    assert.equal(codex.calls.length, 1, 'Observing migrated topic must NEVER replay legacy unconfirmed request')

    // Optional real Edge Playwright browser UI assertions when TYCHO_BROWSER is available
    let browser: Awaited<ReturnType<typeof chromium.launch>> | undefined
    let page: Awaited<ReturnType<NonNullable<typeof browser>['newPage']>> | undefined
    const pageErrors: string[] = []
    if (BROWSER_BIN) {
      browser = await chromium.launch({ executablePath: BROWSER_BIN, headless: true })
      closers.push(() => browser!.close())
      page = await browser.newPage({ viewport: { width: 1280, height: 800 } })
      page.on('pageerror', (err) => pageErrors.push(err.message))
      page.setDefaultTimeout(10_000)

      const topicUrl = `${pair.base}/#p=${encodeURIComponent(scenario.projectId)}&v=chat&t=${encodeURIComponent(scenario.segmentId)}`
      await page.goto(topicUrl)
      await page.getByLabel('连接密钥').fill(hostSecret)
      await page.getByRole('button', { name: '连接', exact: true }).click()
      await page.getByText(legacyAnswer, { exact: true }).first().waitFor()

      // Verify migrated completed reply is NOT stuck on "正在处理…", hides empty steps, and has working copy/quote/time actions
      const log = page.getByRole('log', { name: '对话记录' })
      const timelineText = await log.innerText()
      assert.ok(!timelineText.includes('正在处理…'), `Migrated completed turn must NOT be stuck on "正在处理…"; got: ${timelineText}`)
      const migratedTurn = log.getByRole('article').filter({ hasText: legacyAnswer })
      assert.equal(await migratedTurn.locator('details').count(), 0, 'Migrated completed turn without steps should hide empty details')
      assert.equal(await migratedTurn.getByTestId('turn-activity').count(), 0, 'Migrated completed turn without steps should hide empty activity rail')
      assert.equal(await migratedTurn.getByRole('button', { name: '复制' }).count(), 1, 'Migrated answer should show copy action')
      assert.equal(await migratedTurn.getByRole('button', { name: '引用' }).count(), 1, 'Migrated answer should show quote action')
      assert.equal(await migratedTurn.locator('time').count(), 1, 'Migrated answer should show timestamp')
      await page.getByText('尚未确认送达，可继续发送', { exact: true }).first().waitFor()

      // Verify composer is usable (not locked by legacy unconfirmed request)
      const textarea = page.getByRole('textbox', { name: '消息' })
      assert.equal(await textarea.isDisabled(), false)
    }

    // 6. Send a brand-new message via Tycho while Desktop still holds threadId
    const newReqId = randomUUID()
    const newPrompt = 'New follow-up while Desktop holds thread'
    await pair.api('send', { topic: scenario.segmentId, id: newReqId, text: newPrompt })

    // Because Desktop is holding threadId idle, Codex enqueues ONLY newReqId onto Desktop's queue
    const queuedItem = await until(async () => {
      const { data } = await desktop.call('thread/queue/list', { threadId })
      return data.find((item: any) => item.clientUserMessageId === newReqId) ?? null
    }, 20_000)
    const queueAfterSend = (await desktop.call('thread/queue/list', { threadId })).data
    assert.deepEqual(
      queueAfterSend.map((item: any) => item.clientUserMessageId),
      [newReqId],
      'Only the new message may enter Codex native queue (never the unconfirmed legacy request)',
    )
    assert.equal(codex.calls.length, 1, 'Unconfirmed legacy request must not have been executed')

    // Start the queued turn on Desktop while holding a gate so we can verify progress stays unfolded before end
    const releaseTurn2 = codex.hold(2)
    await desktop.call('thread/queue/start', { threadId, queuedSubmissionId: queuedItem.id })
    await until(() => codex.calls.length === 2, 15_000)

    if (page) {
      await page.getByText('正在核对第 2 轮').first().waitFor()
      // Native turn 2 is still running without answer text -> TurnActivity stays OPEN (zero raw <details>)
      assert.equal(await page.locator('details').count(), 0)
      assert.equal(await page.locator('[data-testid="turn-activity"] > button').last().getAttribute('aria-expanded'), 'true')
    }

    releaseTurn2()
    await until(async () => {
      const rows = await pair.api<Entry[]>(`entries?topic=${scenario.segmentId}`)
      return rows.some((e) => e.type === 'end' && e.id === newReqId && e.state === 'completed')
    }, 20_000)

    if (page) {
      await page.getByText('已完成第 2 轮', { exact: true }).first().waitFor()
      // Native turn 2 completed with final answer -> TurnActivity folds automatically
      await until(
        async () => (await page!.locator('[data-testid="turn-activity"] > button').last().getAttribute('aria-expanded')) === 'false',
        5_000,
      )
      await browser!.close()
      browser = undefined
      page = undefined
    }

    // Release Desktop writer, then restart BOTH Host and AgentNode on the same nativeHostDir!
    await desktop.close()
    await closeCurrentPair()

    // 7. Restart BOTH Host and AgentNode -> re-observe -> verify zero duplication -> send turn 3 on SAME threadId
    pair = await startPair()
    pairClosed = false
    await pair.api('observe', { topic: scenario.segmentId })
    await until(async () => {
      const rows = await pair.api<Entry[]>(`entries?topic=${scenario.segmentId}`)
      return rows.some((e) => e.type === 'controls')
    }, 20_000)
    await sleep(300)

    const entriesAfterRestart = await pair.api<Entry[]>(`entries?topic=${scenario.segmentId}`)
    assert.equal(
      entriesAfterRestart.filter((e) => e.type === 'user' && e.text === legacyPrompt).length,
      1,
      'After Host+Node restart, legacy user prompt must STILL appear exactly once',
    )
    assert.equal(
      entriesAfterRestart.filter((e) => e.type === 'user' && e.text === newPrompt).length,
      1,
      'After Host+Node restart, turn-2 prompt must appear exactly once',
    )
    assert.equal(codex.calls.length, 2, 'Restart must NEVER replay unconfirmed legacy request')

    const turn3Id = randomUUID()
    const turn3Prompt = 'Post-restart follow-up on same native thread'
    await pair.api('send', { topic: scenario.segmentId, id: turn3Id, text: turn3Prompt })
    await until(async () => {
      const rows = await pair.api<Entry[]>(`entries?topic=${scenario.segmentId}`)
      return rows.some((e) => e.type === 'end' && e.id === turn3Id && e.state === 'completed')
    }, 25_000)

    assert.equal(codex.calls.length, 3, 'Total model calls across all 3 turns must be exactly 3')
    assert.ok(codex.calls.every((body) => !body.includes(unconfirmedPrompt)), 'Legacy unconfirmed request must NEVER appear in any model call')
    assert.deepEqual(pageErrors, [])

    // Close Host+Node cleanly and inspect the real Codex thread directly to prove all 3 turns landed on the SAME threadId
    await closeCurrentPair()
    const reader = await connectCodexRpc(codex.config, () => {}, () => {})
    closers.push(() => reader.close())
    const finalThread = await reader.call('thread/read', { threadId, includeTurns: true })
    assert.equal(finalThread.thread.id, threadId)
    assert.equal(finalThread.thread.turns.length, 3)
    assert.deepEqual(
      finalThread.thread.turns.map((turn: any) => turn.items[0].clientId),
      [null, newReqId, turn3Id],
    )
  },
)
