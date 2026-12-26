import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { runCli } from '../src/cli/main.ts'
import type { Entry, State } from '../src/contracts/api.ts'
import { open as openCodex } from '../src/drivers/codex.ts'
import { connect as connectCodexRpc } from '../src/drivers/codex-rpc.ts'
import { route as maintenanceRoute } from '../src/host/maintenance.ts'
import { route as inspectRoute } from '../src/host/routes/inspect.ts'
import { Host } from '../src/host/server.ts'
import {
  applyDeltaToStagedLegacy,
  exportPostCutoverDelta,
  ROLLBACK_AUDIT_FILE,
  verifyDeltaBundle,
} from '../src/migration/delta.ts'
import { import44 } from '../src/migration/legacy.ts'
import { createBackup, restoreBackup } from '../src/modules/backup.ts'
import { route as wikiRoute } from '../src/modules/wiki/index.ts'
import { route as workRoute } from '../src/modules/work.ts'
import { AgentNode } from '../src/node/node.ts'
import { Store } from '../src/store/store.ts'
import { fixture as codexFixture } from './codex-provider.ts'
import { createBoundLegacyScenario } from './helpers/v73-fixture.ts'
import { until } from './rig.ts'

const CODEX_BIN = process.env.TYCHO_CODEX_TEST_BIN || process.env.TYCHO_TEST_CODEX

const sha256Bytes = (buf: Buffer) => createHash('sha256').update(buf).digest('hex')

function git(cwd: string, args: string[]): string {
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.toUpperCase().startsWith('GIT_')))
  return execFileSync('git', ['-c', 'core.longpaths=true', '-c', 'core.autocrlf=false', '-c', 'user.name=Tycho', '-c', 'user.email=tycho@localhost', ...args], {
    cwd,
    encoding: 'utf8',
    windowsHide: true,
    env: { ...env, GIT_TERMINAL_PROMPT: '0' },
  }).trim()
}

async function initSampleWikiRepo(dir: string, initialRelPath: string, content: string): Promise<string> {
  await mkdir(join(dir, ...initialRelPath.split('/').slice(0, -1)), { recursive: true })
  git(dir, ['init', '-b', 'main'])
  await writeFile(join(dir, ...initialRelPath.split('/')), content, 'utf8')
  git(dir, ['add', '.'])
  git(dir, ['commit', '-m', 'pre-cutover initial wiki page'])
  return git(dir, ['rev-parse', 'HEAD'])
}

test('M5 delta CLI & integrity: export-delta, verify tamper detection, secret exclusion, and rollback-drill CLI', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'tycho-delta-cli-'))
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 6 }))

  const legacyDir = join(root, 'legacy')
  const nativeDir = join(root, 'native')
  const outDir = join(root, 'drill-out')
  await mkdir(legacyDir, { recursive: true })
  await writeFile(join(legacyDir, 'ledger.db'), 'legacy-sentinel-bytes-v73', 'utf8')
  const legacyHashBefore = sha256Bytes(await readFile(join(legacyDir, 'ledger.db')))

  // Seed a pre-cutover Wiki repo in legacyDir/wiki/default and clone it into nativeDir/wiki/default
  const preHead = await initSampleWikiRepo(join(legacyDir, 'wiki', 'default'), 'shared/index.md', '# Pre-Cutover\n')
  await mkdir(join(nativeDir, 'wiki'), { recursive: true })
  git(join(nativeDir, 'wiki'), ['clone', '--quiet', join(legacyDir, 'wiki', 'default'), 'default'])
  await writeFile(join(nativeDir, 'wiki', 'default', 'shared', 'post.md'), '# Post-Cutover Page\n', 'utf8')
  git(join(nativeDir, 'wiki', 'default'), ['add', '.'])
  git(join(nativeDir, 'wiki', 'default'), ['commit', '-m', 'post-cutover wiki update'])
  const postHead = git(join(nativeDir, 'wiki', 'default'), ['rev-parse', 'HEAD'])

  // Seed nativeDir/host.db with watermark, post-cutover event, work, file, vault, and a secret file that MUST be excluded
  const store = new Store(join(nativeDir, 'host.db'))
  const proj = store.putProject({ id: 'p1', name: 'Proj 1', mcp: true, chat: true })
  const topic = store.putTopic({ id: 't1', project: proj.id, name: 'Topic 1', node: 'local', driver: 'codex', cwd: root, settings: {}, updated: Date.now() })
  const preSeq = store.insertEntryEvent(topic.id, { type: 'user', text: 'pre-cutover', id: 'pre-1' }, Date.now() - 5000, 'history:pre-1') ?? 0
  const baselineAt = Date.now() - 1000
  store.putMeta('migration', 'v73', { importedAt: baselineAt, sourceSchema: 73, baselineEventSeq: preSeq, wikiHeads: { default: preHead } })
  store.insertEntryEvent(topic.id, { type: 'user', text: 'post-cutover-msg', id: 'post-1' }, Date.now())
  store.putReceipt({ id: 'post-1', topic: topic.id, digest: 'abc', state: 'completed', at: Date.now() })
  store.putWork({ id: 'w1', project: proj.id, topic: topic.id, name: 'Post Work', state: 'open', version: 1, at: Date.now(), notes: [] })
  store.putVault({ id: 'default', name: 'Default Wiki', branch: 'main', projects: [proj.id] })
  await mkdir(join(nativeDir, 'files'), { recursive: true })
  await writeFile(join(nativeDir, 'files', 'f1'), 'post-cutover-file-bytes', 'utf8')
  store.putFile({ path: 'f1', project: proj.id, name: 'report.txt', size: 23, mime: 'text/plain' })
  await mkdir(join(nativeDir, 'secrets'), { recursive: true })
  await writeFile(join(nativeDir, 'secrets', 'passphrase'), 'top-secret-never-export', 'utf8')
  store.close()

  // Run `tycho rollback-drill` via CLI
  const logs: string[] = []
  const drill = (await runCli(['rollback-drill', legacyDir, nativeDir, outDir], { stdout: (l) => logs.push(l) })) as any
  assert.equal(drill.ok, true)
  assert.equal(drill.verified.ok, true)
  assert.equal(existsSync(join(outDir, 'delta', 'secrets')), false, 'delta bundle must never include secrets/')
  assert.equal(drill.exported.manifest.counts.events, 1)
  assert.equal(drill.exported.manifest.counts.files, 1)
  assert.equal(drill.applied.appliedWikis[0].mode, 'fast-forward')
  assert.equal(drill.applied.appliedWikis[0].headCommit, postHead)
  assert.equal(git(join(outDir, 'staged-legacy', 'wiki', 'default'), ['rev-parse', 'HEAD']), postHead)
  assert.equal(await readFile(join(outDir, 'staged-legacy', 'wiki', 'default', 'shared', 'post.md'), 'utf8'), '# Post-Cutover Page\n')
  assert.equal(await readFile(join(outDir, 'staged-legacy', 'post-cutover-files', 'f1'), 'utf8'), 'post-cutover-file-bytes')
  assert.equal(sha256Bytes(await readFile(join(legacyDir, 'ledger.db'))), legacyHashBefore, 'legacyDir must stay untouched')

  // Verify tamper rejection & non-empty target refusal
  const cliDelta = join(root, 'cli-delta')
  await runCli(['export-delta', nativeDir, cliDelta], { stdout: () => {} })
  const okCheck = (await runCli(['export-delta', 'verify', cliDelta], { stdout: () => {} })) as any
  assert.equal(okCheck.ok, true)
  await writeFile(join(cliDelta, 'files', 'f1'), 'tampered-bytes', 'utf8')
  const badCheck = await verifyDeltaBundle(cliDelta)
  assert.equal(badCheck.ok, false)
  await assert.rejects(applyDeltaToStagedLegacy(legacyDir, cliDelta, join(root, 'should-fail')), /校验未通过/)
  await assert.rejects(exportPostCutoverDelta(nativeDir, cliDelta), /必须为空/)
})

test(
  'Acceptance #8 isolated cutover & bidirectional rollback drill with live untouched Desktop Codex client',
  { skip: !CODEX_BIN, timeout: 90_000 },
  async (t) => {
    const workRoot = await mkdtemp(join(tmpdir(), 'tycho-accept8-drill-'))
    const closers: Array<() => Promise<void>> = []
    t.after(async () => {
      for (const close of closers.reverse()) {
        await close().catch(() => {})
      }
      await rm(workRoot, { recursive: true, force: true, maxRetries: 6 })
    })

    // 1. Start independent "Desktop" Codex client holding a live threadId — keep running UNTOUCHED across entire drill!
    const codex = await codexFixture(CODEX_BIN!)
    closers.push(() => codex.close())

    let desktopCompletedTurns = 0
    const desktop = await connectCodexRpc(
      codex.config,
      (method) => {
        if (method === 'turn/completed') desktopCompletedTurns++
      },
      () => {},
    )
    closers.push(() => desktop.close())

    const started = await desktop.call('thread/start', { cwd: codex.config.cwd })
    const threadId: string = started.thread.id
    assert.ok(threadId)

    await desktop.call('turn/start', {
      threadId,
      input: [{ type: 'text', text: 'Pre-cutover Turn 1 on Desktop', text_elements: [] }],
    })
    await until(() => desktopCompletedTurns === 1 && codex.calls.length === 1, 20_000)

    // 2. Build isolated 2.9.44 legacyDir (bound thread + attachment + real Git Wiki repo) & record ledger.db SHA-256
    const legacyDir = join(workRoot, 'legacy-2944')
    const scenario = createBoundLegacyScenario(legacyDir, {
      cwd: codex.config.cwd,
      threadId,
      executor: 'codex',
      machineId: 'mac-drill-old',
      machineUid: 'uid-drill-live',
      historyUserText: 'Pre-cutover Turn 1 on Desktop',
      historyAssistantText: '已完成第 1 轮',
      attachmentName: 'pre-cutover.txt',
      attachmentContent: 'pre-cutover-bytes',
    })
    const preWikiHead = await initSampleWikiRepo(
      join(legacyDir, 'wiki', 'default'),
      `projects/${scenario.projectId}/baseline.md`,
      '---\ntitle: Baseline\n---\n\nPre-cutover wiki content\n',
    )
    const legacyDbShaBefore = sha256Bytes(await readFile(scenario.dbPath))

    // 3. Run import44 into nativeHostDir -> boot tycho-native Host + Node
    const nativeHostDir = join(workRoot, 'native-host')
    const nativeNodeDir = join(workRoot, 'native-node')
    await import44(scenario.dbPath, nativeHostDir)

    // Seed vault mirror & migration watermark if not yet present from legacy.ts
    const nativeWikiDir = join(nativeHostDir, 'wiki', 'default')
    if (!existsSync(nativeWikiDir)) {
      await mkdir(join(nativeHostDir, 'wiki'), { recursive: true })
      git(join(nativeHostDir, 'wiki'), ['clone', '--quiet', join(legacyDir, 'wiki', 'default'), 'default'])
    }
    const seedStore = new Store(join(nativeHostDir, 'host.db'))
    const baselineEventSeq = seedStore.maxEventSeq()
    if (!seedStore.listVaults<{ id: string }>().some((v) => v.id === 'default')) {
      seedStore.putVault({ id: 'default', name: 'Drill Wiki', branch: 'main', projects: [scenario.projectId] })
    }
    const existingWm = seedStore.getMeta<Record<string, unknown>>('migration', 'v73') ?? {}
    seedStore.putMeta('migration', 'v73', {
      importedAt: Date.now(),
      sourceSchema: 73,
      baselineEventSeq,
      baselineFilePaths: [scenario.attachmentId],
      wikiHeads: { default: preWikiHead },
      ...existingWm,
    })
    seedStore.close()

    // Plant a host secret to verify exportPostCutoverDelta strictly excludes secrets/
    await mkdir(join(nativeHostDir, 'secrets'), { recursive: true })
    await writeFile(join(nativeHostDir, 'secrets', 'passphrase'), 'do-not-export-secret', 'utf8')

    const hostSecret = randomBytes(24).toString('hex')
    const nodeSecret = randomBytes(24).toString('hex')
    const host = new Host({
      data: nativeHostDir,
      secret: hostSecret,
      nodes: { [scenario.machineUid]: nodeSecret },
      routes: [inspectRoute, maintenanceRoute, wikiRoute, workRoute],
    })
    const base = await host.listen()
    const node = new AgentNode({
      url: base,
      data: nativeNodeDir,
      id: scenario.machineUid,
      name: 'Drill Workstation',
      folders: [codex.config.cwd],
      drivers: [{ id: 'codex', label: 'Codex', adapter: 'codex', command: CODEX_BIN!, env: codex.config.env, open: openCodex }],
      secret: nodeSecret,
    }).start()
    let stopped = false
    const stopNative = async () => {
      if (stopped) return
      stopped = true
      await node.close()
      host.server.closeAllConnections()
      await host.close()
    }
    closers.push(stopNative)

    const loginRes = await fetch(`${base}/api/login`, {
      method: 'POST',
      headers: { 'x-tycho': '1' },
      body: JSON.stringify({ secret: hostSecret }),
    })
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

    // Perform real post-cutover writes: (a) Turn 2 on SAME Codex threadId, (b) file upload, (c) Wiki commit, (d) Work note
    await api('observe', { topic: scenario.segmentId })
    await until(async () => (await api<Entry[]>(`entries?topic=${scenario.segmentId}`)).some((e) => e.type === 'controls'), 20_000)

    const turn2Id = randomUUID()
    await api('send', { topic: scenario.segmentId, id: turn2Id, text: 'Post-cutover Turn 2 via Tycho Native' })
    const queued = await until(async () => {
      const { data } = await desktop.call('thread/queue/list', { threadId })
      return data.find((q: any) => q.clientUserMessageId === turn2Id) ?? null
    }, 20_000)
    await desktop.call('thread/queue/start', { threadId, queuedSubmissionId: queued.id })
    await until(
      async () => (await api<Entry[]>(`entries?topic=${scenario.segmentId}`)).some((e) => e.type === 'end' && e.id === turn2Id),
      20_000,
    )

    const uploadedContent = Buffer.from('post-cutover-uploaded-evidence-payload\n', 'utf8')
    const upRes = await fetch(`${base}/api/upload?project=${encodeURIComponent(scenario.projectId)}&name=post-evidence.txt`, {
      method: 'POST',
      headers: { 'x-tycho': '1', cookie, 'content-type': 'text/plain' },
      body: uploadedContent,
    })
    assert.equal(upRes.status, 200)
    const uploadedFile = (await upRes.json()) as { path: string }

    const wikiSaved = await api('wiki/page', {
      project: scenario.projectId,
      vault_id: 'default',
      path: `projects/${scenario.projectId}/post-cutover-note.md`,
      rationale: 'Record post-cutover verification findings',
      content: '---\ntitle: Post Cutover Findings\n---\n\nAll checks captured.\n',
    })
    assert.equal(wikiSaved.mode, 'committed')

    const createdWork = await api('work', {
      project: scenario.projectId,
      topic: scenario.segmentId,
      action: 'create',
      name: 'Post-Cutover Work Item',
      text: 'Verify zero data loss on rollback',
    })
    assert.ok(createdWork.id)

    // 4. Execute 3-state graceful maintenance drain -> paused + WAL checkpoint (Desktop stays alive & untouched!)
    const drained = await api('maintenance', { action: 'drain' })
    assert.equal(drained.state, 'paused')
    const desktopReadDuringDrain = await desktop.call('thread/read', { threadId, includeTurns: true })
    assert.equal(desktopReadDuringDrain.thread.turns.length, 2)

    await stopNative()

    // 5. Export post-cutover delta -> verify -> apply to staged legacy rollback dir
    const deltaDir = join(workRoot, 'post-cutover-delta')
    const stagedRollbackDir = join(workRoot, 'staged-legacy-rollback')
    const exported = await exportPostCutoverDelta(nativeHostDir, deltaDir)
    assert.equal(exported.ok, true)
    assert.equal(existsSync(join(deltaDir, 'secrets')), false)
    assert.ok(exported.manifest.counts.events >= 2)
    assert.equal(exported.manifest.counts.files, 1)
    assert.equal(exported.manifest.counts.wikis, 1)

    const verified = await verifyDeltaBundle(deltaDir)
    assert.equal(verified.ok, true)
    assert.equal(verified.checkedFiles, 1)
    assert.equal(verified.checkedWikis, 1)

    const applied = await applyDeltaToStagedLegacy(legacyDir, deltaDir, stagedRollbackDir)
    assert.equal(applied.ok, true)
    assert.equal(applied.appliedWikis[0]!.fsck, 'ok')

    // 6. Verify ALL Acceptance #8 invariants:
    // (a) Original legacyDir/ledger.db is byte-for-byte unchanged
    assert.equal(sha256Bytes(await readFile(scenario.dbPath)), legacyDbShaBefore)

    // (b) Staged rollback dir has every post-cutover Wiki commit & passes `git fsck --full`
    const rolledWikiDir = join(stagedRollbackDir, 'wiki', 'default')
    const logOut = git(rolledWikiDir, ['log', '--oneline'])
    assert.match(logOut, /Record post-cutover verification findings/)
    assert.equal(git(rolledWikiDir, ['fsck', '--full']), '')
    assert.match(
      await readFile(join(rolledWikiDir, 'projects', scenario.projectId, 'post-cutover-note.md'), 'utf8'),
      /All checks captured/,
    )

    // (c) Staged rollback dir has the post-cutover uploaded file (exact SHA-256)
    const rolledFileBytes = await readFile(join(stagedRollbackDir, 'post-cutover-files', uploadedFile.path))
    assert.equal(sha256Bytes(rolledFileBytes), sha256Bytes(uploadedContent))

    // (d) Complete post-cutover audit JSON captures Turn 2 message/answer, receipt, and work item
    const audit = JSON.parse(await readFile(join(stagedRollbackDir, ROLLBACK_AUDIT_FILE), 'utf8'))
    assert.ok(audit.payload.events.some((e: any) => e.text === 'Post-cutover Turn 2 via Tycho Native'))
    assert.ok(audit.payload.receipts.some((r: any) => r.id === turn2Id && r.state === 'completed'))
    assert.ok(audit.payload.workItems.some((w: any) => w.id === createdWork.id && w.name === 'Post-Cutover Work Item'))

    // (e) Independent Desktop Codex client — untouched from Step 1 — seamlessly runs Turn 3 on the SAME threadId!
    await desktop.call('turn/start', {
      threadId,
      input: [{ type: 'text', text: 'Post-rollback Turn 3 directly on untouched Desktop', text_elements: [] }],
    })
    await until(() => desktopCompletedTurns === 3 && codex.calls.length === 3, 20_000)
    const finalThread = await desktop.call('thread/read', { threadId, includeTurns: true })
    assert.equal(finalThread.thread.id, threadId)
    assert.equal(finalThread.thread.turns.length, 3)
  },
)

test('Phase 6B Windows MAX_PATH regression: rollback-drill & restoreBackup handle >260-char wiki paths with core.longpaths=true', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'tycho-longpath-drill-'))
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 6 }))

  const deepRel = [
    'domains/cluster/playbooks',
    'segment-alpha-long-directory-name-0123456789abcdef',
    'segment-beta-long-directory-name-0123456789abcdef',
    'segment-gamma-long-directory-name-0123456789abcdef',
    'segment-delta-long-directory-name-0123456789abcdef',
    'deep-wiki-runbook-verification-page-exceeding-windows-max-path-260-chars.md',
  ].join('/')

  const legacyDir = join(root, 'legacy')
  const nativeDir = join(root, 'native')
  const drillOut = join(root, 'drill-out')
  const backupDir = join(root, 'backup-out')
  const restoreOut = join(root, 'restore-out')
  await mkdir(legacyDir, { recursive: true })
  await writeFile(join(legacyDir, 'ledger.db'), 'legacy-longpath-sentinel', 'utf8')

  const vaultId = '01M8HR0T0F9RX18HFTDEQE000C'
  const nativeWiki = join(nativeDir, 'wiki', vaultId)
  const head = await initSampleWikiRepo(nativeWiki, deepRel, '# Long Path Wiki Page\n')
  assert.ok(join(nativeWiki, ...deepRel.split('/')).length > 260, 'test fixture path must exceed Windows MAX_PATH (260)')

  const store = new Store(join(nativeDir, 'host.db'))
  store.putProject({ id: 'p1', name: 'LongPath Proj', mcp: true, chat: true })
  store.putVault({ id: vaultId, name: 'LongPath Wiki', branch: 'main', projects: ['p1'] })
  store.putMeta('migration', 'v73', { importedAt: Date.now(), sourceSchema: 73, baselineEventSeq: 0, wikiHeads: {} })
  store.close()

  // 1. rollback-drill clones deep-path wiki bundle into staged-legacy/wikis/<vaultId> with core.longpaths=true
  const drill = (await runCli(['rollback-drill', legacyDir, nativeDir, drillOut], { stdout: () => {} })) as any
  assert.equal(drill.ok, true)
  assert.equal(drill.applied.appliedWikis[0].mode, 'cloned')
  assert.equal(drill.applied.appliedWikis[0].headCommit, head)
  const clonedRepo = join(drillOut, 'staged-legacy', 'wikis', vaultId)
  assert.equal(git(clonedRepo, ['config', '--get', 'core.longpaths']), 'true')
  assert.equal(await readFile(join(clonedRepo, ...deepRel.split('/')), 'utf8'), '# Long Path Wiki Page\n')

  // 2. createBackup + restoreBackup also restore >260-char wiki cleanly and persist core.longpaths=true
  await createBackup(nativeDir, backupDir)
  const restored = await restoreBackup(backupDir, restoreOut)
  assert.equal(restored.ok, true)
  const restoredRepo = join(restoreOut, 'wiki', vaultId)
  assert.equal(git(restoredRepo, ['config', '--get', 'core.longpaths']), 'true')
  assert.equal(await readFile(join(restoredRepo, ...deepRel.split('/')), 'utf8'), '# Long Path Wiki Page\n')
})
