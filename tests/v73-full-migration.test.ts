import assert from 'node:assert/strict'
import { createHash, generateKeyPairSync } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { bindDesktopClient, listDesktopClients } from '../src/host/desktop-bridge.ts'
import { Host } from '../src/host/server.ts'
import { exportPostCutoverDelta, verifyDeltaBundle } from '../src/migration/delta.ts'
import { DROPPED_LEGACY_TABLES, import44, MIGRATED_TABLES } from '../src/migration/legacy.ts'
import type { LegacyAccountRecord, LegacyUsageRow } from '../src/migration/v73/identity.ts'
import { scrubLegacyPayload } from '../src/modules/action-cards.ts'
import { runDoctor } from '../src/modules/backup.ts'
import { hash, readGroupContext } from '../src/modules/im/core.ts'
import { getDndConfig } from '../src/modules/im/dnd.ts'
import { tool as wikiTool } from '../src/modules/wiki/index.ts'
import { getWork, type Rule } from '../src/modules/work.ts'
import { Store } from '../src/store/store.ts'
import { createFullDomainScenario, createV73Fixture } from './helpers/v73-fixture.ts'

const sha256File = (p: string) => createHash('sha256').update(readFileSync(p)).digest('hex')

test('v73 full-domain migration: all 57 tables accounted, wiki bundles restored & verified, zero secrets, zero outbox, source immutable', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'tycho-v73-full-'))
  const closers: Array<() => Promise<void> | void> = []
  t.after(async () => {
    for (const fn of closers.reverse()) await fn()
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  })

  const scenario = createFullDomainScenario(join(root, 'backup'))
  const aug = new DatabaseSync(scenario.dbPath)
  try {
    const nowIso = '2026-12-25T09:00:00.000Z'
    const putSet = (k: string, v: unknown) =>
      aug.prepare('INSERT OR REPLACE INTO setting (id, created_at, key, value_json) VALUES (?, ?, ?, ?)').run(`set-${k}`, nowIso, k, JSON.stringify(v))

    aug.prepare('INSERT INTO usage (id, at, duration_ms) VALUES (?, ?, 1500)').run('usage-null-only', nowIso)
    aug.prepare("INSERT INTO usage (id, at, login_id, model, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, list_cost_usd, duration_ms) VALUES (?, ?, 'mlogin-codex-1', 'gpt-5.4', 0, 0, 0, 0, 0, 250)").run('usage-zero-reported', nowIso)
    aug.prepare("INSERT INTO task (id, created_at, project_id, title, goal, scope, acceptance, state, created_by, verdict_json) VALUES ('task-open-1', ?, ?, '进行中的旧任务', '验证非终态暂停', 'src/', '人工复核', 'running', 'owner', ?)").run(nowIso, scenario.projectId, JSON.stringify({ summary: '待复核' }))
    aug.prepare("INSERT INTO message (id, created_at, channel, external_id, direction, actor, text, state, final, at, project_id, segment_id) VALUES ('msg-unassigned-1', ?, 'wecom', 'ext-unassigned-1', 'in', 'owner', '未归属话题的历史消息', 'received', 0, ?, ?, NULL)").run(nowIso, nowIso, scenario.projectId)

    putSet('native_work.seg-full-1', { version: 'wver-2', holder: 'desktop-agent-1', claim_id: 'claim-99' })
    putSet('native_work_request.req-1', { id: 'req-1', action: 'claim', at: nowIso })
    putSet('native_op.op-active-1', { id: 'op-active-1', state: 'running', tool: 'deploy' })
    putSet('native_fence.fence-1', { id: 'fence-1', active: true, epoch: 3 })
    putSet('native_flight.flight-1', { id: 'flight-1', segmentId: 'seg-full-1', startedAt: nowIso })
    putSet('native_checkpoint.seg-full-1', { seq: 42, at: nowIso })
    putSet('native_workspace_latest.seg-full-1', { path: '/repo/work', updatedAt: nowIso })
    putSet('native_workspace_pending.seg-full-1', { path: '/repo/next' })
    putSet('project_message_reply:deliv-001', { delivery_id: 'deliv-001', reply: '收到，已排期处理' })
    putSet('pause.user', { paused: true, by: 'owner', at: nowIso })
    putSet('host_machine_uid', scenario.machineUid)

    aug.prepare("INSERT INTO router_call (id, project_id, message_id, message_ids_json, name, started_at, finished_at) VALUES ('rcall-open-1', ?, 'msg-full-in-1', '[\"msg-full-in-1\"]', 'dispatch', ?, NULL)").run(scenario.projectId, nowIso)
    aug.prepare("INSERT INTO compute_operation (id, pool_id, resource_uid, expected_revision, action, state, intent_hash, created_at, updated_at) VALUES ('cop-1', 'pool-1', 'res-1', 1, 'wake', 'pending', 'h1', ?, ?)").run(nowIso, nowIso)
    aug.prepare("INSERT INTO notification_batch (batch_key, recipient_key, window_end_at, committed_at, status, item_ids_json) VALUES ('nb-open-1', 'owner', ?, ?, 'open', '[\"push-1\"]')").run(nowIso, nowIso)
  } finally { aug.close() }

  const dbShaBefore = sha256File(scenario.dbPath), destDir = join(root, 'native-imported')
  const res = await import44(scenario.dbPath, destDir)

  // 1. Source ledger.db byte-for-byte immutability & strict 56-user-table accounting
  assert.equal(sha256File(scenario.dbPath), dbShaBefore)
  assert.equal(MIGRATED_TABLES.size, 36)
  assert.equal(DROPPED_LEGACY_TABLES.size, 20)
  assert.equal(res.tableAccounting.migrated.length, 36)
  assert.equal(res.tableAccounting.droppedLegacy.length, 20)
  assert.deepEqual(res.tableAccounting.unaccounted, [])
  assert.equal(res.gaps.unaccountedTables, undefined)

  // Pre-cutover active safety flags
  assert.deepEqual(res.gaps.unfinishedRouterCalls, ['rcall-open-1'])
  assert.deepEqual(res.gaps.activeComputeOperations, ['cop-1'])
  assert.deepEqual(res.gaps.openNotificationBatches, ['nb-open-1'])
  assert.deepEqual(res.gaps.openTasks, ['task-open-1'])
  assert.deepEqual(res.gaps.accountSecretsRequired, ['acc-gateway-1'])
  assert.equal(res.gaps.inboundSecretsRequired?.length, 1)
  assert.deepEqual(res.gaps.priorOutbox, ['outbox-unknown-1'])
  assert.deepEqual(res.gaps.priorApprovals, ['appr-open-1'])
  assert.deepEqual(res.gaps.priorActionCards, ['card-open-1'])
  assert.deepEqual(res.gaps.skillSourceRequired, ['skill-src-1'])
  assert.deepEqual(res.gaps.activeWorkClaims, ['seg-full-1'])
  assert.deepEqual(res.gaps.activeNativeOps, ['op-active-1'])
  assert.deepEqual(res.gaps.activeNativeFences, ['fence-1'])
  assert.deepEqual(res.gaps.inFlightTurns, ['flight-1'])
  assert.deepEqual(res.gaps.pausedByUser, ['pause.user'])
  assert.deepEqual(res.gaps.messagesWithoutTopic, ['msg-unassigned-1'])
  assert.equal(res.gaps.suspendedRules?.length, 3)

  const store = new Store(join(destDir, 'host.db'))
  let storeOpen = true
  closers.push(() => { if (storeOpen) { storeOpen = false; store.close() } })

  // 2. Zero auto-execution / zero auto-send + exact watermark for delta.ts
  assert.equal(store.countOutbox(), 0)
  assert.equal(store.countInflight(), 0)
  assert.equal(store.listImOutbox().length, 0)
  assert.equal(store.listPendingRequests().length, 0)
  const wm = store.getMeta<Record<string, any>>('migration', 'v73')
  assert.equal(wm?.sourceSchema, 73)
  assert.equal(typeof wm?.importedAt, 'number')
  assert.equal(wm?.baselineEventSeq, store.maxEventSeq())
  assert.ok(wm?.wikiHeads[scenario.defaultVaultId]?.head && wm?.wikiHeads[scenario.pinnedVaultId]?.head)

  // 3. Identity: ledger-account with zero plaintext secrets, machine_login/refusal/login_state, null-vs-zero usage
  const importedAccounts = store.listImportedAccounts<LegacyAccountRecord>()
  assert.equal(importedAccounts.length, 1)
  assert.equal(importedAccounts[0]!.kind, 'ledger-account')
  assert.equal(importedAccounts[0]!.needsCredential, true)
  assert.equal(importedAccounts[0]!.origin, 'https://gateway.example.internal/v1')
  assert.ok(!readFileSync(join(destDir, 'host.db'), 'latin1').includes('secret-ref-do-not-migrate'))

  assert.ok(store.getMeta('legacy-machine-login', 'mlogin-codex-1'))
  assert.ok(store.getMeta('machine-login-refusal', `${scenario.machineUid}:claude`))
  const loginState = store.getMeta<Record<string, any>>('legacy-login-state', 'mlogin-codex-1')
  assert.equal(loginState?.stale, true)
  assert.equal(loginState?.identity?.account_id, 'acct-verified-1')
  assert.equal('rest_seq' in (loginState ?? {}), false)

  assert.equal(store.getMeta<LegacyUsageRow>('legacy-usage', 'usage-null-only')?.inputTokens, null)
  assert.equal(store.getMeta<LegacyUsageRow>('legacy-usage', 'usage-zero-reported')?.inputTokens, 0)
  const aggRows = store.listAccountUsage<any>()
  assert.equal(aggRows.find((u) => u.node === 'legacy' && u.project === 'legacy')?.billed, 0)
  const zeroAgg = aggRows.find((u) => u.node === scenario.machineUid && u.driver === 'codex' && u.project === 'legacy')
  assert.equal(zeroAgg?.billed, 1)
  assert.equal(zeroAgg?.priced, 1)

  // 4. Skills, IM, Inbound, TriggerFire & TriggerCursor
  assert.equal(store.listSkillSources().length, 1)
  assert.deepEqual(store.listSkillGrants<any>()[0]?.machines, [scenario.machineUid])
  assert.equal(store.listImBindings().length, 1)
  assert.equal(readGroupContext(store, 'legacy-wecom', 'wr-group-001').length, 1)
  assert.equal(store.getImDesk<any>(hash('wecom-bot-1', 'dm-owner', 'owner-userid'))?.current, scenario.projectId)
  assert.equal(store.getImNotice<any>('01ABCDEF')?.project, scenario.projectId)
  assert.equal(store.getImAlertCode('push-1'), '01ABCDEF')

  const [inSrc] = store.listImSources<any>()
  assert.ok(inSrc && inSrc.file === '')
  assert.equal(store.getMeta<any>('im-source-meta', inSrc.id)?.enabled, false)
  assert.deepEqual(store.getMeta<any[]>('legacy-inbound-keys', inSrc.id)?.map((k) => k.state).sort(), ['active', 'retiring'])
  assert.equal(store.listRecentImFires().length, 1)
  assert.equal(store.listFires().length, 1)
  assert.ok(store.getMeta<any>('inbound-receipt-reply', store.listRecentImFires<any>()[0].id)?.text?.includes('磁盘告警'))
  assert.equal(store.getMeta<any>('schedule-cursor', 'rule-cron-1')?.doneAtIso, '2026-12-25T01:00:00.000Z')

  // 5. Tasks, Runs, Approvals, Proposals, Action Cards, Desktop Tombstone, Rules & Setting KVs
  assert.equal(getWork(store, 'task-full-1')?.notes.some((n) => n.id === 'inp-full-1'), true)
  assert.equal(getWork(store, 'task-open-1')?.state, 'paused')
  assert.equal(getWork(store, 'task-open-1')?.verdict, '待复核')
  assert.equal('snapshot_json' in (store.getMeta<any>('legacy-run', 'run-full-1') ?? {}), false)
  assert.equal(store.getMeta<any>('review-queue', 'approval:appr-open-1')?.readOnly, true)
  assert.equal(store.listProposals().length, 2)
  assert.equal(store.getMeta<any>('action-card', 'card-open-1')?.status, 'expired')
  assert.equal(store.getMeta<any>('action-card', 'card-done-1')?.status, 'completed')

  assert.equal(listDesktopClients(store).length, 2)
  const pubPem = generateKeyPairSync('ed25519').publicKey.export({ type: 'spki', format: 'pem' }).toString()
  assert.throws(() => bindDesktopClient(store, { installId: 'desk-revoked-1', name: 'Rebind', platform: 'darwin', publicKey: pubPem }), /吊销/)

  const rules = store.listRules<Rule>()
  assert.equal(rules.length, 3)
  assert.ok(rules.every((r) => !r.enabled))
  assert.deepEqual(['rule-cron-1', 'rule-interval-1', 'rule-once-1'].map((id) => store.getMeta<any>('rule-meta', id)?.kind), ['cron', 'interval', 'once'])

  assert.equal(store.getMeta<any>('legacy-unassigned-message', 'msg-unassigned-1')?.text, '未归属话题的历史消息')
  assert.equal(store.listMail().length, 1)
  assert.equal(store.getMeta<any>('settings', 'locale'), 'zh-CN')
  assert.equal(getDndConfig(store).enabled, true)
  assert.equal(store.getMeta<any>('settings', 'host-machine-uid'), scenario.machineUid)
  assert.ok(store.getMeta('nativeCheckpoint', 'seg-full-1') && store.getMeta('nativeWorkspaceLatest', 'seg-full-1') && store.getMeta('nativeWorkspacePending', 'seg-full-1'))

  // 6. Live Git Wiki verification, pinned_commit & empty write_path_prefixes read-only enforcement, doctor & delta check
  assert.ok(existsSync(join(destDir, 'wiki', scenario.defaultVaultId, '.git')) && existsSync(join(destDir, 'wiki', scenario.pinnedVaultId, '.git')))
  assert.deepEqual(store.getMeta<any>('lead-meta', scenario.leadId)?.wiki_prefixes, ['global', `projects/${scenario.projectId}`])
  assert.equal(store.getMeta<any>('wiki-index', scenario.defaultVaultId)?.pageCount, 2)
  assert.deepEqual(store.getMeta<any>('wiki-grant', `${scenario.pinnedVaultId}:${scenario.projectId}`)?.writePrefixes, [])
  storeOpen = false; store.close()

  const host = new Host({ data: destDir, secret: 'v73-migration-test-secret-012345', nodes: {} })
  closers.push(() => host.close())
  const listed = (await wikiTool(host.hub, scenario.projectId, 'list_wiki', {})) as any
  assert.equal(listed.vaults.length, 2)
  assert.equal(listed.pages.length, 3)
  assert.equal(((await wikiTool(host.hub, scenario.projectId, 'read_wiki', { cite: `wiki:${scenario.defaultVaultId}/global/principles.md` })) as any).title, '核心工程约定')
  await assert.rejects(wikiTool(host.hub, scenario.projectId, 'write_wiki', { vault_id: scenario.pinnedVaultId, path: 'specs/new.md', rationale: 'blocked', content: '# x' }), /VAULT_PINNED_READONLY|禁止写入/)
  await assert.rejects(wikiTool(host.hub, scenario.projectId, 'write_wiki', { vault_id: scenario.defaultVaultId, path: 'global/forbidden.md', rationale: 'blocked', content: '# x' }), /授权|写入/)

  const doctor = await runDoctor(destDir)
  assert.equal(doctor.ok, true)
  const deltaDir = join(root, 'delta-check')
  const deltaRes = await exportPostCutoverDelta(destDir, deltaDir)
  assert.equal(deltaRes.manifest.counts.wikis, 2)
  assert.equal((await verifyDeltaBundle(deltaDir)).ok, true)
})

test('v73 migration guards: restore-pending refusal, unaccounted table detection, wiki SHA tamper rejection & native3 parity', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'tycho-v73-guards-'))
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }))

  // 1. `setting['restore']` refuses cutover unless `allowRestorePending: true`
  const restoreFixture = createV73Fixture(join(root, 'restore-backup'), {
    projects: [{ id: 'p1', name: 'Restore Guard' }],
    settings: { restore: { pending: true, restored_at: '2026-12-25T00:00:00.000Z' } },
  })
  const blockedParent = join(root, 'blocked-out'); mkdirSync(blockedParent, { recursive: true })
  await assert.rejects(import44(restoreFixture.dbPath, join(blockedParent, 'dest')), /RESTORE_PENDING|未确认恢复/)
  assert.deepEqual(readdirSync(blockedParent), [])
  assert.deepEqual((await import44(restoreFixture.dbPath, join(root, 'allowed-out'), { allowRestorePending: true })).gaps.restorePending, ['setting:restore'])

  // 2. Unexpected non-empty extra table & unknown setting prefix -> flagged cleanly (0 silent drops)
  const extraFix = createV73Fixture(join(root, 'extra-backup'), {
    projects: [{ id: 'p2', name: 'Extra Table' }],
    settings: { 'mystery_future.alpha': { enabled: true } },
  })
  const extraDb = new DatabaseSync(extraFix.dbPath)
  extraDb.exec("CREATE TABLE mystery_future_table (id TEXT PRIMARY KEY); INSERT INTO mystery_future_table VALUES ('m1');")
  extraDb.close()
  const extraRes = await import44(extraFix.dbPath, join(root, 'extra-out'))
  assert.deepEqual(extraRes.gaps.unaccountedTables, ['mystery_future_table:1'])
  assert.deepEqual(extraRes.settingAccounting?.unknownPrefixes, ['mystery_future.*'])
  assert.equal(extraRes.settingAccounting?.unknownCount, 1)
  assert.deepEqual(extraRes.gaps.unknownSettings, ['mystery_future.alpha'])

  // 3. Tampered `wiki_page.content_sha256` -> hard rejection + staging cleanup
  const tamperScenario = createFullDomainScenario(join(root, 'tamper-backup'))
  const tdb = new DatabaseSync(tamperScenario.dbPath)
  tdb.prepare("UPDATE wiki_page SET content_sha256 = ? WHERE path = 'global/principles.md'").run('0'.repeat(64))
  tdb.close()
  const tamperParent = join(root, 'tamper-out'); mkdirSync(tamperParent, { recursive: true })
  await assert.rejects(import44(tamperScenario.dbPath, join(tamperParent, 'dest')), /SHA-256|校验失败/)
  assert.deepEqual(readdirSync(tamperParent), [])

  // 4. Reference `native3/backup/ledger.db` backward-compatibility check
  const refDb = 'D:/code/reports/tycho-2.9/native3/backup/ledger.db'
  if (existsSync(refDb)) {
    const refOut = join(root, 'ref-native3')
    const refRes = await import44(refDb, refOut)
    assert.equal(refRes.projects, 2); assert.equal(refRes.topics, 1); assert.equal(refRes.work, 3); assert.equal(refRes.entries, 3)
    assert.deepEqual(refRes.gaps.unboundTopics, ['seg']); assert.deepEqual(refRes.gaps.suspendedRules, ['r'])
    assert.equal(refRes.gaps.openTasks?.length, 2); assert.equal(refRes.gaps.unaccountedTables, undefined)
    const refStore = new Store(join(refOut, 'host.db'))
    try { assert.equal(refStore.countOutbox(), 0); assert.equal(refStore.countInflight(), 0) } finally { refStore.close() }
  }
})

test('Phase 6B real-data regression: depth-5 payloads, gemini->agy, 10 settings + tunables + accounting, 0 false-positive gaps, null skill_registry & push collisions', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'tycho-v73-p6b-'))
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }))

  // Unit check: scrubLegacyPayload strips secret keys, scrubs tokens, handles depth 5 without throwing, truncates > 16
  let deep: Record<string, unknown> = { leaf: 'Bearer super_secret_token_12345678' }
  for (let i = 18; i >= 1; i--) deep = { [`l${i}`]: deep }
  const scrubbedDeep = scrubLegacyPayload(deep) as any
  assert.equal(scrubbedDeep.l1.l2.l3.l4.l5.l6.l7.l8.l9.l10.l11.l12.l13.l14.l15.l16.l17, '[TRUNCATED]')

  const nowIso = '2026-12-25T10:00:00.000Z'
  const cwd = join(root, 'repo')
  const fixture = createV73Fixture(join(root, 'backup'), {
    machines: [
      { id: 'mac-perm-1', uid: 'uid-perm-1', host: 'xaineubuntu', nodeId: 'node-1', pairedUser: { user: 'xaine', identity: 'id-1', shell: 'sh' } },
      { id: 'mac-perm-2', uid: 'uid-perm-2', host: 'winbox', nodeId: 'node-2', pairedUser: { user: 'win', identity: 'id-2', shell: 'powershell' } },
      { id: 'mac-eph-1', uid: 'uid-eph-1', host: 'ephemeral-pool', nodeId: 'node-e', ephemeral: true },
    ],
    projects: [
      {
        id: 'proj-explicit', name: '养生小天才', machines: ['mac-perm-1'],
        nativeMachines: { inherited: false, machines: [{ machine_uid: 'uid-perm-1', node_id: 'node-1', user: 'xaine', identity: 'id-1', shell: 'sh', revision: 'r1' }] },
      },
      {
        id: 'proj-inherited', name: '交接回执', machines: [],
        nativeMachines: { inherited: true, machines: [] },
      },
    ],
    segments: [
      { id: 'seg-gem-bound', projectId: 'proj-explicit', seq: 1, state: 'open', title: 'Gemini Bound' },
      { id: 'seg-gem-prior', projectId: 'proj-inherited', seq: 2, state: 'closed', title: 'Gemini Prior' },
    ],
    contexts: [
      { id: 'ctx-gem-1', segmentId: 'seg-gem-bound', projectId: 'proj-explicit', sessionRef: 'agy-sess-1', state: 'open', hostMachineUid: 'uid-perm-1', machineId: 'mac-perm-1', executor: 'gemini', cwd, trustedOwnerController: true },
      { id: 'ctx-gem-2', segmentId: 'seg-gem-prior', projectId: 'proj-inherited', sessionRef: 'agy-sess-prior', state: 'closed', hostMachineUid: 'uid-perm-2', machineId: 'mac-perm-2', executor: 'gemini', cwd, trustedOwnerController: false },
    ],
    accounts: [{ id: 'acc-gem', name: 'Gemini Acct', executor: 'gemini' }],
    machineLogins: [{ id: 'ml-gem', machineUid: 'uid-perm-1', machineId: 'mac-perm-1', executor: 'gemini' }],
    machineLoginRefusals: [{ machineUid: 'uid-perm-2', executor: 'gemini' }],
    loginStates: [{ id: 'ml-gem', identity: { executor: 'gemini', email: 'user@example.com' }, models: ['gemini-4-neon'] }],
    tasks: [{ id: 'task-gem', projectId: 'proj-explicit', title: 'Done Task', goal: 'g', state: 'done', closedAt: nowIso }],
    runs: [{ id: 'run-gem', taskId: 'task-gem', executor: 'gemini', machineId: 'mac-perm-1' }],
    usages: [
      { id: 'u-gem-ctx', contextId: 'ctx-gem-1', model: 'gemini-4-neon', inputTokens: 100, outputTokens: 50 },
      { id: 'u-gem-ml', loginId: 'ml-gem', model: 'gemini-4-neon', inputTokens: 20, outputTokens: 10 },
    ],
    approvals: [{
      id: 'appr-deep', projectId: 'proj-explicit', state: 'answered', title: 'Use Bearer abcdef1234567890',
      questions: [{ l1: { l2: { l3: { l4: { api_key: 'sk-proj-secret1234567890', note: 'ghp_1234567890abcdef1234567890' } } } } }],
      answers: { a: { b: { c: { d: { e: 'ok', token: 'drop-me' } } } } },
    }],
    configProposals: [{
      id: 'prop-deep', actionId: 'project.meta.update', domain: 'project', riskLevel: 'L1', delivery: 'approve_diff',
      scope: 'project', projectId: 'proj-explicit', reason: 'deep input', status: 'applied', summary: 'ok',
      input: { l1: { l2: { l3: { l4: { l5: 'sk-proj-1234567890abcdef', secret_key: 'drop' } } } } },
      before: { l1: { l2: { l3: { l4: { l5: 'prev' } } } } },
    }],
    actionCards: [{
      id: 'card-deep', cardKind: 'admit_device_or_machine', scope: 'global', title: 'deep card', reason: 'ok', status: 'completed',
      params: { l1: { l2: { l3: { l4: { l5: 'Bearer token_value_123456', password: 'drop' } } } } },
    }],
    outboxes: [{
      id: 'out-depth5', channel: 'wecom', kind: 'notify', state: 'sent',
      payload: { l1: { l2: { l3: { l4: { l5: 'kept ghp_1234567890abcdef1234567890', api_key: 'strip-me' } } } } },
    }],
    pushes: [
      { id: 'push-closed-1', key: 'alarm:proj:AABBCC11', projectId: 'proj-explicit', state: 'closed', payload: { code: 'AABBCC11', text: 'older alarm', l1: { l2: { l3: { l4: { l5: 'Bearer tok_1234567890' } } } } } },
      { id: 'push-skipped-1', key: 'alarm:proj:SKIP0001', projectId: 'proj-explicit', state: 'skipped', payload: { code: 'SKIP0001', text: 'skipped' } },
      { id: 'push-cancelled-1', key: 'alarm:proj:CANC0001', projectId: 'proj-explicit', state: 'cancelled', payload: { code: 'CANC0001', text: 'cancelled' } },
      { id: 'push-expired-1', key: 'alarm:proj:EXPR0001', projectId: 'proj-explicit', state: 'expired', payload: { code: 'EXPR0001', text: 'expired' } },
    ],
    settings: {
      skill_registry: {
        'health-assistant': { enabled: true, loading: 'on_demand', project_ids: ['proj-explicit'], machine_ids: null },
        'inherited-skill': { enabled: true, loading: 'on_demand', project_ids: ['proj-inherited'], machine_ids: [] },
        'disabled-skill': { enabled: false, loading: 'on_demand', project_ids: ['proj-explicit'], machine_ids: null },
      },
      'native_entry_grants.proj-explicit': { grants: ['folder-a'] },
      'node_grants.proj-explicit': { nodes: ['uid-perm-1'] },
      'native_permission.seg-gem-bound': { mode: 'accept-edits', revision: 'r2' },
      'native_permission_report.seg-gem-bound': { mode: 'accept-edits', checked: true },
      'native_workspace_copy.scope1.copy1': { id: 'copy1', uid: 'uid-perm-1', stage: 'ready', project_id: 'proj-explicit' },
      'native_workspace_refresh.ref1': { id: 'ref1', refreshedAt: nowIso },
      'router.model:proj-explicit': { root: { executor: 'gemini', model: 'gemini-4-neon', effort: 'high' } },
      daily_brief: { lastSent: '2026-12-25' },
      dispatch_slots: { standard: { p1: ['acc-gem'] } },
      task_timeouts: { 'task-gem': 60000 },
      tunables: {
        'http.port': 8799, 'http.publicUrl': 'https://tycho.example.top', 'http.reverseProxyPort': 8800,
        'backup.dir': '/var/backups/tycho', 'wecom.owner': 'woa_owner1', 'wecom.botId': 'aibR_bot1',
        'config.agentAutoApply': false, 'wecom.secret': 'NEVER_MIGRATE_SECRET',
      },
      'native_flight.empty-str': '',
      'native_flight.empty-null': null,
      'native_flight.empty-obj': {},
      // 9 ephemeral settings -> droppedLegacy
      console_sessions: { count: 2 },
      'pause.epoch': 5,
      host_version_state: { current: '2.9.44' },
      release_handled: '2.9.44',
      executor_update_jobs_v1: [],
      'wiki.patrol_last_attempt_at': nowIso,
      'consolidation.last_nightly_at': nowIso,
      perf_lead_poll_since: 100,
      perf_state_since: 200,
    },
  })

  // Insert colliding push with NEWER timestamp (inserted out-of-order via earlier created_at check) + false-positive dropped-table rows
  const db = new DatabaseSync(fixture.dbPath)
  try {
    db.prepare("INSERT INTO push (id, created_at, key, level, kind, project_id, payload_json, state) VALUES ('push-newer-collision', '2026-12-25T12:00:00.000Z', 'alarm:proj:AABBCC11:v2', 'urgent', 'alarm', 'proj-explicit', ?, 'delivered')").run(JSON.stringify({ code: 'AABBCC11', text: 'newest alarm wins' }))
    db.prepare("INSERT INTO push (id, created_at, key, level, kind, project_id, payload_json, state) VALUES ('push-oldest-collision', '2026-12-24T01:00:00.000Z', 'alarm:proj:AABBCC11:v0', 'info', 'alarm', 'proj-explicit', ?, 'closed')").run(JSON.stringify({ code: 'AABBCC11', text: 'oldest alarm loses' }))
    for (const st of ['delivered', 'closed', 'expired']) {
      db.prepare("INSERT INTO notification_batch (batch_key, recipient_key, window_end_at, committed_at, status, item_ids_json) VALUES (?, 'owner', ?, ?, ?, '[]')").run(`nb-${st}`, nowIso, nowIso, st)
    }
    db.prepare("INSERT INTO machine_replacement_plan (plan_id, actor_id, scope_hash, decision_json, decision_hash, state_fingerprint, created_at, expires_at) VALUES ('plan-expired', 'owner', 'sh1', '{\"state\":\"pending\"}', 'dh1', 'sf1', '2026-12-10T00:00:00.000Z', '2026-12-15T07:02:00.000Z')").run()
    db.prepare("INSERT INTO machine_replacement_plan (plan_id, actor_id, scope_hash, decision_json, decision_hash, state_fingerprint, created_at, expires_at) VALUES ('plan-terminal', 'owner', 'sh2', '{\"state\":\"cancelled\"}', 'dh2', 'sf2', '2026-12-10T00:00:00.000Z', '2099-01-01T00:00:00.000Z')").run()
  } finally { db.close() }

  const outDir = join(root, 'native')
  const res = await import44(fixture.dbPath, outDir)

  // Zero false-positive gaps on delivered/closed/empty/expired rows
  assert.equal(res.gaps.openNotificationBatches, undefined)
  assert.equal(res.gaps.priorPushes, undefined)
  assert.equal(res.gaps.inFlightTurns, undefined)
  assert.equal(res.gaps.pendingReplacementPlans, undefined)
  assert.equal(res.gaps.unknownSettings, undefined)

  // settingAccounting: all 9 ephemeral settings classified, 0 unknown prefixes
  assert.equal(res.settingAccounting?.droppedLegacy.length, 9)
  assert.deepEqual(res.settingAccounting?.unknownPrefixes, [])
  assert.equal(res.settingAccounting?.unknownCount, 0)

  const store = new Store(join(outDir, 'host.db'))
  try {
    // 1. Depth-5 payloads archived & scrubbed cleanly without throwing
    const outboxRec = store.getMeta<any>('legacy-outbox', 'out-depth5')
    assert.equal(outboxRec?.payload?.l1?.l2?.l3?.l4?.l5, 'kept [REDACTED]')
    assert.equal(outboxRec?.payload?.l1?.l2?.l3?.l4?.api_key, undefined)
    assert.equal(store.getMeta<any>('action-card', 'card-deep')?.params?.l1?.l2?.l3?.l4?.l5, 'Bearer [REDACTED]')
    assert.equal(store.getMeta<any>('action-card', 'card-deep')?.params?.l1?.l2?.l3?.l4?.password, undefined)
    assert.equal(store.getMeta<any>('legacy-approval', 'appr-deep')?.answers?.a?.b?.c?.d?.token, undefined)
    assert.equal(store.listProposals<any>().find((p) => p.id === 'prop-deep')?.params?.l1?.l2?.l3?.l4?.l5, '[REDACTED]')
    assert.ok(!readFileSync(join(outDir, 'host.db'), 'latin1').includes('NEVER_MIGRATE_SECRET'))

    // 2. Consistent 'gemini' -> 'agy' normalization across all entities
    assert.equal(store.needTopic('seg-gem-bound').driver, 'agy')
    assert.equal(store.needTopic('seg-gem-prior').driver, 'agy')
    assert.equal(store.getMeta<any>('priorThread', 'seg-gem-prior')?.driver, 'agy')
    assert.equal(store.listImportedAccounts<any>()[0]?.adapter, 'agy')
    assert.equal(store.listImportedAccounts<any>()[0]?.executor, 'agy')
    assert.equal(store.getMeta<any>('legacy-machine-login', 'ml-gem')?.executor, 'agy')
    assert.equal(store.getMeta<any>('machine-login-refusal', 'uid-perm-2:agy')?.executor, 'agy')
    assert.equal(store.getMeta<any>('legacy-login-state', 'ml-gem')?.driver, 'agy')
    assert.equal(store.getMeta<any>('legacy-login-state', 'ml-gem')?.identity?.executor, 'agy')
    assert.equal(store.getMeta<any>('legacy-run', 'run-gem')?.executor, 'agy')
    assert.equal(store.getMeta<any>('legacy-usage', 'u-gem-ctx')?.driverId, 'agy')
    assert.equal(store.getMeta<any>('legacy-usage', 'u-gem-ml')?.driverId, 'agy')
    assert.ok(store.listAccountUsage<any>().every((u) => u.driver !== 'gemini'))
    assert.equal(store.getMeta<any>('router-model', 'proj-explicit')?.root?.executor, 'agy')

    // 3. All 10 active setting namespaces + 6 new safe tunables preserved
    assert.deepEqual(store.getMeta('legacy-entry-grant', 'proj-explicit'), { grants: ['folder-a'] })
    assert.deepEqual(store.getMeta('legacy-node-grant', 'proj-explicit'), { nodes: ['uid-perm-1'] })
    assert.deepEqual(store.getMeta('topic-permission', 'seg-gem-bound'), { mode: 'accept-edits', revision: 'r2' })
    assert.deepEqual(store.getMeta('topic-permission-report', 'seg-gem-bound'), { mode: 'accept-edits', checked: true })
    assert.equal(store.getMeta<any>('handoff-copy', 'scope1.copy1')?.id, 'copy1')
    assert.equal(store.getMeta<any>('workspace-refresh', 'ref1')?.id, 'ref1')
    assert.deepEqual(store.getMeta('settings', 'daily_brief'), { lastSent: '2026-12-25' })
    assert.deepEqual(store.getMeta('legacy-runtime-setting', 'dispatch_slots'), { standard: { p1: ['acc-gem'] } })
    assert.deepEqual(store.getMeta('legacy-runtime-setting', 'task_timeouts'), { 'task-gem': 60000 })
    const tunables = store.getMeta<any>('settings', 'tunables')
    assert.equal(tunables['http.publicUrl'], 'https://tycho.example.top')
    assert.equal(tunables['http.reverseProxyPort'], 8800)
    assert.equal(tunables['backup.dir'], '/var/backups/tycho')
    assert.equal(tunables['wecom.owner'], 'woa_owner1')
    assert.equal(tunables['wecom.botId'], 'aibR_bot1')
    assert.equal(tunables['config.agentAutoApply'], false)
    assert.equal(tunables['wecom.secret'], undefined)
    assert.equal(store.getMeta<any>('settings', 'http')?.publicUrl, 'https://tycho.example.top')
    assert.equal(store.getMeta<any>('settings', 'http')?.reverseProxyPort, 8800)
    assert.equal(store.getMeta<any>('settings', 'backup')?.dir, '/var/backups/tycho')

    // 4. skill_registry machine_ids: null resolved via project_ids & inherited fallback (zero ephemeral)
    const grants = store.listSkillGrants<any>()
    assert.deepEqual(grants.find((g) => g.slug === 'health-assistant')?.machines, ['uid-perm-1'])
    assert.deepEqual(grants.find((g) => g.slug === 'inherited-skill')?.machines?.sort(), ['uid-perm-1', 'uid-perm-2'])
    assert.equal(grants.find((g) => g.slug === 'disabled-skill'), undefined)

    // 5. Push alarm-code collision: newest timestamp wins deterministically in im_notices, all preserved in im_ids & legacy-push
    assert.equal(store.getImNotice<any>('AABBCC11')?.id, 'push-newer-collision')
    assert.equal(store.getImNotice<any>('AABBCC11')?.text, 'newest alarm wins')
    for (const pid of ['push-closed-1', 'push-newer-collision', 'push-oldest-collision']) {
      assert.equal(store.getImAlertCode(pid), 'AABBCC11')
      assert.ok(store.getMeta('legacy-push', pid))
    }
  } finally { store.close() }
})

test('Phase 6C Wiki ACL regression: all_projects baseline union, TY-cluster + 3 subprojects, tycho own-room write, read-only [] & cross-project isolation', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'tycho-v73-wiki-acl-'))
  const closers: Array<() => Promise<void> | void> = []
  t.after(async () => {
    for (const fn of closers.reverse()) await fn()
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  })

  const tychoId = '01M6SQCD19CDY2H2Z6B5BG4ECQ'
  const clusterId = '01M83XKGPWQM4Q44G9PSJ3S1HB'
  const handoffId = '01MA9NK6CVH0WD0RA061MW6ERK'
  const roProjId = '01M9RO00000000000000000001'
  const leadOps = '01M8QZB1P762RKGXK3NSYBJWB2'
  const leadQl = '01M8QZC1Q6MB4RGH4TG5P35H5C'
  const leadData = '01M8QZTQGC1FZT2A6C9SZAW47A'
  const leadCheck = '01MAGQJCX7ASWCGGHG10W0BJ92'
  const vaultId = '01M8HR0T0F9RX18HFTDEQE000C'

  const fixture = createV73Fixture(join(root, 'backup'), {
    projects: [
      { id: tychoId, name: 'tycho' },
      { id: clusterId, name: 'TY-cluster' },
      { id: handoffId, name: '交接核对' },
      { id: roProjId, name: '只读项目' },
    ],
    leads: [
      {
        id: leadOps, projectId: clusterId, name: '集群平台与运维',
        wikiPrefixes: [`projects/${clusterId}/controller-and-access.md`, `projects/${clusterId}/pool-lifecycle.md`],
      },
      {
        id: leadQl, projectId: clusterId, name: 'QuantumLab 体系',
        wikiPrefixes: [`projects/${clusterId}/python-env-and-builds.md`],
      },
      {
        id: leadData, projectId: clusterId, name: '线上数据服务与任务',
        wikiPrefixes: [`projects/${clusterId}/prod-snapshots-and-tasks.md`, `projects/${clusterId}/tyob-reconcile-known-issues.md`],
      },
      { id: leadCheck, projectId: handoffId, name: '清单验算', wikiPrefixes: [] },
    ],
    wikis: [{
      id: vaultId,
      name: 'Tycho Domain Wiki',
      defaultAccess: 'all_projects',
      defaultPathPrefixes: ['env/', 'playbooks/', 'projects/{project_slug}/'],
      isDefault: true,
      pages: [
        { path: 'index.md', title: '总目录', body: '# Index\n', projects: ['*'] },
        { path: 'SCHEMA.md', title: '格式规范', body: '# Schema\n' },
        { path: 'env/hosts.md', title: '主机清单', body: '# Hosts\n', projects: ['*'] },
        { path: 'playbooks/deploy.md', title: '发布手册', body: '# Deploy\n' },
        { path: 'domains/cluster/arch.md', title: '集群架构', body: '# Cluster Arch\n' },
        { path: 'domains/other/secret.md', title: '其他领域', body: '# Other Domain\n' },
        { path: `projects/${clusterId}/guardrails.md`, title: '集群护栏', body: '# Guardrails\n', loading: 'resident', projects: [clusterId] },
        { path: `projects/${clusterId}/controller-and-access.md`, title: '控制器与接入', body: '# Controller\n', projects: [clusterId] },
        { path: `projects/${clusterId}/pool-lifecycle.md`, title: '资源池生命周期', body: '# Pool\n', projects: [clusterId] },
        { path: `projects/${clusterId}/python-env-and-builds.md`, title: 'Python 与构建', body: '# Python\n', projects: [clusterId] },
        { path: `projects/${clusterId}/prod-snapshots-and-tasks.md`, title: '生产快照与任务', body: '# Snapshots\n', projects: [clusterId] },
        { path: `projects/${clusterId}/tyob-reconcile-known-issues.md`, title: 'TYOB 对账问题', body: '# TYOB\n', projects: [clusterId] },
        { path: `projects/${clusterId}/legacy-note.md`, title: '已废弃笔记', body: '# Legacy\n', status: 'deprecated', projects: [clusterId] },
        { path: `projects/${tychoId}/roadmap.md`, title: 'Tycho 路线', body: '# Roadmap\n', projects: [tychoId] },
        { path: `projects/${handoffId}/checklist.md`, title: '核对清单', body: '# Checklist\n', projects: [handoffId] },
      ],
      grants: [
        { projectId: tychoId, pathPrefixes: [], writePathPrefixes: ['index.md', 'SCHEMA.md'] },
        {
          projectId: clusterId,
          pathPrefixes: ['domains/cluster/'],
          writePathPrefixes: ['domains/cluster/', 'env/', 'playbooks/', `projects/${clusterId}/`],
        },
        { projectId: roProjId, pathPrefixes: ['env/'], writePathPrefixes: [] },
      ],
    }],
  })

  const outDir = join(root, 'native')
  await import44(fixture.dbPath, outDir)
  const host = new Host({ data: outDir, secret: 'p6c-wiki-acl-test-secret-012345', nodes: {} })
  closers.push(() => host.close())

  const listPaths = async (pid: string, includeDeprecated = false) =>
    ((await wikiTool(host.hub, pid, 'list_wiki', { vault_id: vaultId, include_deprecated: includeDeprecated })) as any)

  // 1. TY-cluster sees root docs, env, playbooks, domains/cluster, AND all its own project pages (active + deprecated), never other projects/domains!
  const clusterActive = await listPaths(clusterId, false)
  const clusterActivePaths = clusterActive.pages.map((p: any) => p.path).sort()
  assert.deepEqual(clusterActivePaths, [
    'SCHEMA.md',
    'domains/cluster/arch.md',
    'env/hosts.md',
    'index.md',
    'playbooks/deploy.md',
    `projects/${clusterId}/controller-and-access.md`,
    `projects/${clusterId}/guardrails.md`,
    `projects/${clusterId}/pool-lifecycle.md`,
    `projects/${clusterId}/prod-snapshots-and-tasks.md`,
    `projects/${clusterId}/python-env-and-builds.md`,
    `projects/${clusterId}/tyob-reconcile-known-issues.md`,
  ].sort())
  const clusterAll = await listPaths(clusterId, true)
  assert.equal(clusterAll.pages.length, 12)
  assert.ok(clusterAll.pages.some((p: any) => p.path === `projects/${clusterId}/legacy-note.md`))
  assert.ok(!clusterAll.pages.some((p: any) => p.path.includes(handoffId) || p.path.includes(tychoId) || p.path.startsWith('domains/other/')))

  // 2. All 3 active subprojects of TY-cluster see their exact assigned .md pages (0 blind!) and clean write_path_prefixes (no trailing '/')
  const opsList = await listPaths(leadOps)
  assert.deepEqual(opsList.pages.map((p: any) => p.path).sort(), [
    `projects/${clusterId}/controller-and-access.md`,
    `projects/${clusterId}/pool-lifecycle.md`,
  ])
  assert.deepEqual(opsList.vaults[0].write_path_prefixes.sort(), [
    `projects/${clusterId}/controller-and-access.md`,
    `projects/${clusterId}/pool-lifecycle.md`,
  ])
  const qlList = await listPaths(leadQl)
  assert.deepEqual(qlList.pages.map((p: any) => p.path), [`projects/${clusterId}/python-env-and-builds.md`])
  const dataList = await listPaths(leadData)
  assert.deepEqual(dataList.pages.map((p: any) => p.path).sort(), [
    `projects/${clusterId}/prod-snapshots-and-tasks.md`,
    `projects/${clusterId}/tyob-reconcile-known-issues.md`,
  ])
  // Subproject can read & update its assigned page, and CANNOT read/write outside its narrowPrefixes
  const opsPage = (await wikiTool(host.hub, leadOps, 'read_wiki', { cite: `wiki:${vaultId}/projects/${clusterId}/pool-lifecycle.md` })) as any
  await wikiTool(host.hub, leadOps, 'write_wiki', {
    vault_id: vaultId, path: `projects/${clusterId}/pool-lifecycle.md`,
    base_content_sha256: opsPage.content_sha256, content: `---\nprojects: [${clusterId}]\n---\n# Pool Updated\n`, rationale: 'subproject edit',
  })
  await assert.rejects(wikiTool(host.hub, leadOps, 'read_wiki', { cite: `wiki:${vaultId}/projects/${clusterId}/python-env-and-builds.md` }))

  // 3. tycho (path_prefixes=[], write=[index.md, SCHEMA.md]) reads all shared + own room, writes index.md/SCHEMA.md/own room, blocked from cluster room & env write
  const tychoList = await listPaths(tychoId)
  assert.ok(tychoList.pages.some((p: any) => p.path === 'domains/cluster/arch.md'))
  assert.ok(tychoList.pages.some((p: any) => p.path === `projects/${tychoId}/roadmap.md`))
  assert.ok(!tychoList.pages.some((p: any) => p.path.startsWith(`projects/${clusterId}/`)))
  assert.deepEqual(tychoList.vaults[0].write_path_prefixes.sort(), ['SCHEMA.md', 'index.md', `projects/${tychoId}/`].sort())
  await wikiTool(host.hub, tychoId, 'write_wiki', {
    vault_id: vaultId, path: `projects/${tychoId}/new-spec.md`, content: '# Tycho Own Room\n', rationale: 'own room writable',
  })
  await assert.rejects(wikiTool(host.hub, tychoId, 'write_wiki', {
    vault_id: vaultId, path: 'env/hosts.md', content: '# No\n', rationale: 'not granted',
  }), /授权|写入/)

  // 4. 交接核对 (implicit all_projects, no grant) & subproject 清单验算: sees baseline + own room ONLY, strictly isolated from TY-cluster & domains/cluster!
  const handoffList = await listPaths(handoffId)
  assert.deepEqual(handoffList.pages.map((p: any) => p.path).sort(), [
    'SCHEMA.md',
    'env/hosts.md',
    'index.md',
    'playbooks/deploy.md',
    `projects/${handoffId}/checklist.md`,
  ].sort())
  const checkList = await listPaths(leadCheck)
  assert.deepEqual(checkList.pages.map((p: any) => p.path).sort(), handoffList.pages.map((p: any) => p.path).sort())
  await assert.rejects(wikiTool(host.hub, handoffId, 'read_wiki', { cite: `wiki:${vaultId}/projects/${clusterId}/guardrails.md` }))
  await assert.rejects(wikiTool(host.hub, handoffId, 'read_wiki', { cite: `wiki:${vaultId}/domains/cluster/arch.md` }))
  await assert.rejects(wikiTool(host.hub, handoffId, 'write_wiki', {
    vault_id: vaultId, path: 'SCHEMA.md', content: '# No\n', rationale: 'denied',
  }), /授权|写入/)

  // 5. Strictly read-only grant (write_path_prefixes=[]) stays writePrefixes=[] and blocks ALL writes (including own room!)
  const roList = await listPaths(roProjId)
  assert.deepEqual(roList.vaults[0].write_path_prefixes, [])
  await assert.rejects(wikiTool(host.hub, roProjId, 'write_wiki', {
    vault_id: vaultId, path: `projects/${roProjId}/blocked.md`, content: '# Blocked\n', rationale: 'read only',
  }), /授权|写入/)
})
