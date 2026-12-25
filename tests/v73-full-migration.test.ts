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

  // 2. Unexpected non-empty extra table -> flagged in `gaps.unaccountedTables`
  const extraFix = createV73Fixture(join(root, 'extra-backup'), { projects: [{ id: 'p2', name: 'Extra Table' }] })
  const extraDb = new DatabaseSync(extraFix.dbPath)
  extraDb.exec("CREATE TABLE mystery_future_table (id TEXT PRIMARY KEY); INSERT INTO mystery_future_table VALUES ('m1');")
  extraDb.close()
  assert.deepEqual((await import44(extraFix.dbPath, join(root, 'extra-out'))).gaps.unaccountedTables, ['mystery_future_table:1'])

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
