import assert from 'node:assert/strict'
import test from 'node:test'
import type { Open } from '../src/contracts/native.ts'
import { Fault } from '../src/contracts/errors.ts'
import { MAX_CONTINUITY_CHARS, TRUNCATION_MARKER, contextPreview, route as continuityRoute, truncateUtf16 } from '../src/modules/continuity.ts'
import {
  MAX_PROJECTIONS_PER_RULE, MAX_PROJECTIONS_TOTAL, MAX_PROJECTION_WINDOW_MS,
  attach, attachHandoff, changeWork, claimWork, dismissHandoff, fire, forceRecover, getRule, getWork,
  handoffToTycho, listIncomingHandoffs, listMail, nextRuns, projectUpcoming, releaseWork, replyMail, route as workRoute,
  saveProgress, saveRule, sendMail, tick, type Fire, type IncomingHandoff, type Rule, type Work,
} from '../src/modules/work.ts'
import { rig, until } from './rig.ts'

test('work M2: seq cursor replays missed fire answer/end events after restart', async (t) => {
  const open: Open = async (_, emit) => ({
    async send({ id, text }) {
      emit({ type: 'ack', id })
      emit({ type: 'start', turn: id, id })
      emit({ type: 'answer', turn: id, id, text: `done:${text}` })
      emit({ type: 'end', turn: id, id, state: 'completed' })
    },
    async close() {},
  })
  const r = await rig([{ id: 'a', command: 'a', label: 'Test', open }], undefined, { routes: [workRoute] })
  t.after(() => r.close())

  const topic = await r.create('定时恢复')
  const due = Date.now() + 5_000
  const rule = saveRule(r.host.hub, { project: topic.project, title: '重启回放', text: 'check-health', mode: 'independent', kind: 'once', runAt: due })

  const run = fire(r.host.hub, rule.id, false, due)!
  await until(() => r.host.store.readEvents(0, run.topic!).some((c) => c.type === 'entry' && c.entry.type === 'end' && c.entry.id === run.id))
  assert.equal(r.host.store.getFire<Fire>(run.id)?.status, 'pending')

  const stop = attach(r.host.hub)
  t.after(stop)
  const recovered = r.host.store.getFire<Fire>(run.id)!
  assert.equal(recovered.status, 'completed')
  assert.equal(recovered.result, 'done:check-health')
  assert.equal(r.host.store.getMeta<number>('work', 'seq'), r.host.hub.seq)
})

test('work M2: transient faults never disable rules, while permanent faults disable cleanly', async (t) => {
  const open: Open = async (_, emit) => ({
    async send({ id, text }) {
      emit({ type: 'ack', id })
      emit({ type: 'answer', turn: id, id, text })
      emit({ type: 'end', turn: id, id, state: 'completed' })
    },
    async close() {},
  })
  const r = await rig([{ id: 'a', command: 'a', label: 'Test', open }], undefined, { routes: [workRoute] })
  const stop = attach(r.host.hub)
  t.after(async () => {
    stop()
    await r.close()
  })

  const topic = await r.create('容错定时')
  const t0 = Date.now() + 60_000
  const rule = saveRule(r.host.hub, { project: topic.project, title: '每分钟巡检', text: 'ping', mode: 'independent', kind: 'interval', everyMs: 60_000, runAt: t0, missed: 'once' })

  r.host.hub.maintenanceState = 'draining'
  tick(r.host.hub, t0)
  let cur = getRule(r.host.hub, rule.id)!
  assert.equal(cur.enabled, true)
  assert.equal(cur.errorCount, 1)
  assert.equal(cur.error, undefined)

  r.host.hub.maintenanceState = 'running'
  const conn = r.host.hub.live.get(topic.node)!
  r.host.hub.live.delete(topic.node)
  tick(r.host.hub, cur.next!)
  cur = getRule(r.host.hub, rule.id)!
  assert.equal(cur.enabled, true)
  assert.equal(cur.errorCount, 2)
  assert.match(cur.lastError ?? '', /离线/)

  r.host.hub.live.set(topic.node, conn)
  const origSend = r.host.hub.send.bind(r.host.hub)
  r.host.hub.send = () => {
    throw new Fault('database is locked', 503, 'SQLITE_BUSY')
  }
  tick(r.host.hub, cur.next!)
  r.host.hub.send = origSend
  cur = getRule(r.host.hub, rule.id)!
  assert.equal(cur.enabled, true)
  assert.equal(cur.errorCount, 3)

  tick(r.host.hub, cur.next!)
  cur = getRule(r.host.hub, rule.id)!
  assert.equal(cur.enabled, true)
  assert.equal(cur.errorCount, 0)
  assert.equal(cur.lastError, undefined)
  assert.equal(r.host.store.listFires<Fire>(topic.project).length, 1)

  const w = changeWork(r.host.hub, topic.project, { action: 'create', name: '临时任务', topic: topic.id, text: 'do' }, 'owner')
  const bound = saveRule(r.host.hub, { project: topic.project, work: w.id, title: '已完结工作', text: 'follow', mode: 'work', kind: 'once', runAt: t0 + 120_000 })
  changeWork(r.host.hub, topic.project, { action: 'complete', id: w.id }, 'owner')
  tick(r.host.hub, t0 + 120_000)
  assert.equal(getRule(r.host.hub, bound.id)!.enabled, false)
  assert.ok(getRule(r.host.hub, bound.id)!.error)
})

test('work M2: cron/interval/once, nextRuns(3), preview route, expiresAt, missed policy, owner-only conversation, and read-only independent mode', async (t) => {
  const settingsLog: Array<Record<string, string> | undefined> = []
  const open: Open = async (_, emit) => ({
    async send({ id, text, settings }) {
      settingsLog.push(settings)
      emit({ type: 'ack', id })
      emit({ type: 'answer', turn: id, id, text })
      emit({ type: 'end', turn: id, id, state: 'completed' })
    },
    async close() {},
  })
  const r = await rig([{ id: 'a', command: 'a', label: 'Test', open }], undefined, { routes: [workRoute] })
  t.after(() => r.close())

  const topic = await r.create('模式测试')
  r.host.hub.project({ id: topic.project, settings: { model: 'gpt-5', mode: 'turbo', permissions: 'full-access' } })
  const w = changeWork(r.host.hub, topic.project, { action: 'create', name: '核心任务', topic: topic.id, text: 'goal' }, 'owner')

  assert.throws(
    () => saveRule(r.host.hub, { project: topic.project, work: w.id, mode: 'conversation', title: 'AI 越权', text: 'no', kind: 'once', runAt: Date.now() + 60_000, source: 'ai' }),
    (e: unknown) => e instanceof Fault && e.status === 403 && e.code === 'CONVERSATION_SCHEDULE_OWNER_ONLY',
  )

  const baseMs = Date.UTC(2026, 0, 1, 0, 0, 0)
  const cronPreview = nextRuns({ kind: 'cron', cron: '0 9 * * *', tz: 'Asia/Tokyo' }, 3, baseMs)
  assert.deepEqual(cronPreview, [Date.UTC(2026, 0, 2, 0, 0, 0), Date.UTC(2026, 0, 3, 0, 0, 0), Date.UTC(2026, 0, 4, 0, 0, 0)])

  const apiPreview = await r.api<{ runs: number[] }>('schedule/preview', { kind: 'interval', everyMs: 30_000, runAt: baseMs + 30_000, expiresAt: baseMs + 75_000, count: 3, after: baseMs })
  assert.deepEqual(apiPreview.runs, [baseMs + 30_000, baseMs + 60_000])

  const tFire = Date.now() + 30_000
  r.host.store.putImBinding({ id: 'ops-oncall', bot: 'bot', chat: 'g-ops', actor: '', group: true, project: topic.project, topic: topic.id, channel: 'wecom' })
  r.host.store.putImBinding({ id: 'dev-lead', bot: 'bot', chat: 'g-dev', actor: '', group: true, project: topic.project, topic: topic.id, channel: 'wecom' })
  const ind = saveRule(r.host.hub, {
    project: topic.project, title: '独立巡检', text: 'check', mode: 'independent', kind: 'interval',
    everyMs: 60_000, runAt: tFire, expiresAt: tFire + 150_000, missed: 'skip', broadcastGroups: ['ops-oncall', 'dev-lead'],
  })
  assert.deepEqual(getRule(r.host.hub, ind.id)?.broadcastGroups, ['ops-oncall', 'dev-lead'])
  assert.equal(getRule(r.host.hub, ind.id)?.pushResult, true)
  fire(r.host.hub, ind.id, false, tFire)
  await until(() => settingsLog.length === 1)
  assert.equal(settingsLog[0]?.readOnly, undefined)
  assert.equal(settingsLog[0]?.schedule, 'true')
  assert.equal(settingsLog[0]?.mode, 'turbo')
  assert.equal(settingsLog[0]?.permissions, 'full-access')
  assert.equal(settingsLog[0]?.model, 'gpt-5')

  const nextAt = getRule(r.host.hub, ind.id)!.next!
  assert.equal(fire(r.host.hub, ind.id, false, nextAt + 90_000)!.status, 'skipped')
  assert.equal(settingsLog.length, 1)
  assert.equal(getRule(r.host.hub, ind.id)!.enabled, false)

  const lateTarget = Date.now() + 10_000
  const onceLate = saveRule(r.host.hub, { project: topic.project, title: '补跑', text: 'catch-up', mode: 'independent', kind: 'once', runAt: lateTarget, missed: 'once', readOnly: true })
  assert.equal(fire(r.host.hub, onceLate.id, false, lateTarget + 180_000)!.status, 'pending')
  await until(() => settingsLog.length === 2)
  assert.equal(settingsLog[1]?.readOnly, 'true')
  assert.equal(getRule(r.host.hub, onceLate.id)!.enabled, false)
})

test('work M2: claimId + clientInstance fencing, idempotent requestId, forceRecover, handoff_to_tycho inbox, and replyMail correlation', async (t) => {
  const open: Open = async () => ({ async send() {}, async close() {} })
  const r = await rig([{ id: 'a', command: 'a', label: 'Test', open }], undefined, { routes: [workRoute] })
  t.after(() => r.close())

  const topic = await r.create('工作围栏')
  const projectA = topic.project
  const projectB = r.host.hub.project({ name: '协作方 B', chat: false }).id
  r.host.hub.project({ id: projectA, contacts: [projectB] })

  const createPayload = { action: 'create', name: '迁移核验', topic: topic.id, text: '核验脚本', scope: 'src/modules/work.ts', acceptance: '全绿', requestId: 'req-1' }
  const w1 = changeWork(r.host.hub, projectA, createPayload, 'owner')
  const w1Dup = changeWork(r.host.hub, projectA, createPayload, 'owner')
  assert.equal(w1Dup.id, w1.id)
  assert.equal(w1Dup.version, w1.version)
  assert.throws(() => changeWork(r.host.hub, projectA, { action: 'create', name: '冲突', text: 'diff', requestId: 'req-1' }, 'owner'), (e: unknown) => e instanceof Fault && e.code === 'IDEMPOTENCY_CONFLICT')

  const claimedA = claimWork(r.host.hub, projectA, { id: w1.id, clientInstance: 'cli-A' }, 'mcp:shared')
  assert.ok(claimedA.claimId && claimedA.clientInstance === 'cli-A')
  assert.throws(() => claimWork(r.host.hub, projectA, { id: w1.id, clientInstance: 'cli-B' }, 'mcp:shared'), (e: unknown) => e instanceof Fault && e.code === 'CLAIM_FENCE_MISMATCH')
  assert.throws(() => saveProgress(r.host.hub, projectA, { id: w1.id, text: 'stale', claimId: claimedA.claimId, clientInstance: 'cli-B' }, 'mcp:shared'), (e: unknown) => e instanceof Fault && e.code === 'CLAIM_FENCE_MISMATCH')
  assert.throws(() => saveProgress(r.host.hub, projectA, { id: w1.id, text: 'bad', claimId: 'wrong', clientInstance: 'cli-A' }, 'mcp:shared'), (e: unknown) => e instanceof Fault && e.code === 'CLAIM_FENCE_MISMATCH')

  const prog = saveProgress(r.host.hub, projectA, { id: w1.id, text: '单测通过', claimId: claimedA.claimId, clientInstance: 'cli-A', verdict: 'passed' }, 'mcp:shared')
  assert.equal(prog.verdict, 'passed')

  assert.throws(() => forceRecover(r.host.hub, projectA, { id: w1.id }, 'mcp:shared'), (e: unknown) => e instanceof Fault && e.status === 403 && e.code === 'OWNER_ONLY')
  const recovered = forceRecover(r.host.hub, projectA, { id: w1.id, text: '崩溃回收' }, 'owner')
  assert.equal(recovered.holder, undefined)
  assert.equal(recovered.claimId, undefined)
  assert.throws(() => releaseWork(r.host.hub, projectA, { id: w1.id, claimId: claimedA.claimId, clientInstance: 'cli-A' }, 'mcp:shared'), (e: unknown) => e instanceof Fault && e.code === 'CLAIM_FENCE_MISMATCH')

  const h1 = handoffToTycho(r.host.hub, projectA, { title: 'CLI 交接单', summary: '继续验证回滚', scope: 'scripts/', acceptance: '零丢失', topic: topic.id }, 'claude-cli')
  const h2 = await r.api<IncomingHandoff>('handoffs', { project: projectA, title: '过期便签', summary: '无需处理', from: 'codex-cli' })
  assert.equal((await r.api<IncomingHandoff[]>(`handoffs?project=${projectA}`)).length, 2)

  const attached = await r.api<{ handoff: IncomingHandoff; work: Work }>('handoff/attach', { id: h1.id })
  assert.equal(attached.handoff.state, 'attached')
  assert.equal(getWork(r.host.hub, attached.work.id)?.acceptance, '零丢失')
  assert.throws(() => attachHandoff(r.host.hub, h1.id), (e: unknown) => e instanceof Fault && e.status === 409)

  const dismissed = await r.api<IncomingHandoff>('handoff/dismiss', { id: h2.id, reason: '重复提交' })
  assert.equal(dismissed.state, 'dismissed')
  assert.equal(listIncomingHandoffs(r.host.hub, projectA).length, 0)
  assert.equal(listIncomingHandoffs(r.host.hub, projectA, { includeResolved: true }).length, 2)
  assert.throws(() => dismissHandoff(r.host.hub, h2.id), (e: unknown) => e instanceof Fault && e.status === 409)

  const sent = sendMail(r.host.hub, projectA, projectB, '请确认接口字段', { mailOnly: true })
  assert.throws(() => replyMail(r.host.hub, sent.deliveryId, '伪造', 'deadbeef'), (e: unknown) => e instanceof Fault && e.code === 'INVALID_MAIL_SEAL')
  assert.throws(() => replyMail(r.host.hub, 'missing', '回信', sent.seal), (e: unknown) => e instanceof Fault && e.code === 'DELIVERY_NOT_FOUND')
  assert.throws(() => replyMail(r.host.hub, sent.deliveryId, '越权', sent.seal, { fromProject: projectA }), (e: unknown) => e instanceof Fault && e.code === 'MAIL_PROJECT_MISMATCH')
  const replied = replyMail(r.host.hub, sent.deliveryId, '字段无误', sent.seal, { fromProject: projectB, mailOnly: true })
  assert.equal(replied.replyTo, sent.deliveryId)
  assert.equal(replied.mailOnly, true)
  assert.equal(listMail(r.host.hub, projectA).at(-1)?.replyTo, sent.deliveryId)

  const normalMail = sendMail(r.host.hub, projectA, projectB, '常规通知')
  r.host.hub.project({ id: projectA, contacts: [] })
  assert.throws(() => replyMail(r.host.hub, normalMail.deliveryId, '尝试回复', normalMail.seal), (e: unknown) => e instanceof Fault && e.code === 'CONTACT_REVOKED')
})

test('work M2: continuity enforces 32,768 UTF-16 budget with head/tail ellipsis, legacy history, corrections/withdrawals, pending approvals, transfers, and contextPreview buckets', async (t) => {
  const open: Open = async () => ({ async send() {}, async close() {} })
  const r = await rig([{ id: 'a', command: 'a', label: 'Test', open }], undefined, { routes: [workRoute, continuityRoute] })
  t.after(() => r.close())

  const src = await r.create('原始研究话题')
  const dst = r.host.hub.topic({ project: src.project, from: src.id, name: '接续话题' })

  const w1 = changeWork(r.host.hub, src.project, { action: 'create', name: '核心交接', topic: src.id, text: '原始目标', scope: 'core/', acceptance: '无回归' }, 'owner')
  const req1 = w1.notes[0]!.id
  const req2 = changeWork(r.host.hub, src.project, { action: 'request', id: w1.id, text: '临时项' }, 'owner').notes.at(-1)!.id
  changeWork(r.host.hub, src.project, { action: 'revision', id: w1.id, ref: req1, text: '修正目标：兼容 2.9.44' }, 'owner')
  changeWork(r.host.hub, src.project, { action: 'withdraw', id: w1.id, ref: req2 }, 'owner')
  changeWork(r.host.hub, src.project, { action: 'progress', id: w1.id, text: '已完成梳理' }, 'owner')
  changeWork(r.host.hub, src.project, { action: 'create', name: '其他工作项', text: '非当前话题' }, 'owner')

  r.host.hub.record(src.id, { type: 'request', request: 'req-approve-7', text: '允许执行迁移？', options: [{ id: 'allow', label: '允许' }] })
  r.host.store.putPendingRequest({ topic: src.id, request: 'req-approve-7', choices: ['allow', 'deny'] })
  r.host.store.putReceipt({ id: 'rcpt-done', topic: src.id, state: 'completed', at: Date.now() - 2_000 })
  r.host.store.putReceipt({ id: 'rcpt-open', topic: src.id, state: 'unconfirmed', at: Date.now() - 1_000 })
  r.host.store.putTransfer({ id: 'tr-1', project: src.project, topic: src.id, snapshotId: 'snap-abc', node: src.node, cwd: src.cwd, state: 'prepared', target: dst.id })
  r.host.store.putFile({ path: 'file-1', project: src.project, name: 'spec.md', size: 1024, mime: 'text/markdown' })
  r.host.store.putVault({ id: 'v1', name: '团队 Wiki', branch: 'main', projects: [src.project] })

  r.host.hub.record(src.id, { type: 'user', id: 'legacy-u1', text: '旧版历史问题', detail: { legacy: true } })
  r.host.hub.record(src.id, { type: 'answer', id: 'legacy-a1', text: `历史头部 ${'🚀A'.repeat(20_000)} 历史尾部`, detail: { legacy: true } })
  r.host.hub.record(src.id, { type: 'answer', id: 'native-a2', text: '最新原生回复_TAIL_MARKER' })

  const preview = contextPreview(r.host.store, dst.id)
  assert.ok(preview.text.length <= MAX_CONTINUITY_CHARS)
  assert.equal(preview.chars, preview.text.length)
  assert.equal(preview.truncated, true)
  assert.ok(preview.text.includes(TRUNCATION_MARKER))
  assert.equal(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(preview.text), false)

  for (const snippet of ['修正目标：兼容 2.9.44', `更正 [ref:${req1}`, `撤回 [ref:${req2}]`, 'req-approve-7', '允许执行迁移？', '原消息尚无终态，不要自动重做 · rcpt-open', 'snap-abc', '[历史]', '最新原生回复_TAIL_MARKER']) {
    assert.ok(preview.text.includes(snippet), `missing snippet: ${snippet}`)
  }
  assert.ok(preview.sent.some((s) => s.kind === 'corrections') && preview.sent.some((s) => s.kind === 'pending_approvals') && preview.sent.some((s) => s.kind === 'transfers'))
  assert.ok(preview.onDemand.some((d) => d.kind === 'files') && preview.onDemand.some((d) => d.kind === 'work') && preview.onDemand.some((d) => d.kind === 'wiki'))
  assert.equal(preview.receipted.length, 2)
  assert.equal(preview.receipted.filter((x) => x.unresolved).length, 1)

  const viaHttp = await r.api<typeof preview>(`continuity?topic=${dst.id}`)
  assert.equal(viaHttp.source, src.id)
  assert.equal(viaHttp.chars, preview.chars)
  const emojiCut = truncateUtf16('🚀'.repeat(40), 25)
  assert.ok(emojiCut.text.length <= 25 && !/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(emojiCut.text))
})

test('work M2: GET /api/schedule?until= projects upcoming runs with 14d clamp, per-rule 48 cap, and global 480 cap', async (t) => {
  const open: Open = async () => ({ async send() {}, async close() {} })
  const r = await rig([{ id: 'a', command: 'a', label: 'Test', open }], undefined, { routes: [workRoute] })
  t.after(() => r.close())

  const topic = await r.create('时间轴投影')
  const now = Date.now()
  const fast = saveRule(r.host.hub, { project: topic.project, title: '每分钟高频', text: 'fast', mode: 'independent', kind: 'cron', cron: '* * * * *', tz: 'UTC' })
  const daily = saveRule(r.host.hub, { project: topic.project, title: '每日巡检', text: 'daily', mode: 'independent', kind: 'interval', everyMs: 86_400_000, runAt: now + 3_600_000 })
  saveRule(r.host.hub, { project: topic.project, title: '暂停规则', text: 'off', mode: 'independent', kind: 'interval', everyMs: 60_000, runAt: now + 60_000, enabled: false })

  // Backward compatible without ?until=
  const legacy = await r.api<Record<string, unknown>>(`schedule?project=${topic.project}`)
  assert.equal('projections' in legacy, false)
  assert.equal('truncatedRules' in legacy, false)

  // Clamps to 14d max, enforces 48 runs/rule cap, excludes disabled rules
  const far = await r.api<{ projections: Array<{ ruleId: string; projectId: string; title: string; at: number }>; truncatedRules: string[] }>(
    `schedule?project=${topic.project}&until=${now + 60 * 86_400_000}`,
  )
  const fastRuns = far.projections.filter((p) => p.ruleId === fast.id)
  const dailyRuns = far.projections.filter((p) => p.ruleId === daily.id)
  assert.equal(fastRuns.length, MAX_PROJECTIONS_PER_RULE)
  assert.ok(far.truncatedRules.includes(fast.id))
  assert.equal(dailyRuns.length, 14)
  assert.ok(far.projections.every((p) => p.at <= now + MAX_PROJECTION_WINDOW_MS + 10_000 && p.projectId === topic.project && p.title.length > 0))
  assert.equal(far.projections.some((p) => p.title === '暂停规则'), false)

  // Clamps past ?until= to [now, now]
  const past = await r.api<{ projections: unknown[] }>(`schedule?project=${topic.project}&until=${now - 60_000}`)
  assert.equal(past.projections.length, 0)
  await assert.rejects(() => r.api(`schedule?project=${topic.project}&until=not-a-number`))

  // Global 480 cap across 12 high-frequency rules
  const many: Rule[] = Array.from({ length: 12 }, (_, i) => ({
    id: `r-${i}`, project: topic.project, title: `Rule ${i}`, text: 't', mode: 'independent', binding: '[]',
    kind: 'interval', everyMs: 60_000, next: now + 60_000 + i * 1_000, tz: 'UTC', missed: 'once', enabled: true,
  }))
  const capped = projectUpcoming(many, now + 86_400_000, now)
  assert.equal(capped.projections.length, MAX_PROJECTIONS_TOTAL)
  assert.equal(capped.truncatedRules.length, 12)
})
