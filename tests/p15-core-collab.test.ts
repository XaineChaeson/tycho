import assert from 'node:assert/strict'
import test from 'node:test'
import { Fault } from '../src/contracts/errors.ts'
import type { Open } from '../src/contracts/native.ts'
import { ensureTopicGrant } from '../src/host/scope.ts'
import {
  MAIL_WAKE_RATE_LIMIT,
  MAX_MAIL_WAKE_HOPS,
  canContact,
  contactRelation,
  listContactableProjects,
  listMail,
  replyMail,
  resolveMailTarget,
  safeWakeSettings,
  sendMail,
  type MailMessage,
} from '../src/modules/mail.ts'
import * as mcp from '../src/modules/mcp.ts'
import { CORE_ACTIONS, route as proposalsRoute } from '../src/modules/proposals.ts'
import {
  listMail as workListMail,
  replyMail as workReplyMail,
  route as workRoute,
  sendMail as workSendMail,
} from '../src/modules/work.ts'
import { rig, until } from './rig.ts'

async function callMcp(base: string, token: string, name: string, args: Record<string, unknown> = {}) {
  const res = await fetch(`${base}/mcp`, {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
  })
  const body = (await res.json()) as any
  if (body.error) throw new Error(body.error.message)
  if (body.result?.isError) throw new Error(body.result.content[0].text)
  return JSON.parse(body.result.content[0].text)
}

test('p15 collab: natural project-family contact graph (Parent <-> Lead <-> Sibling) works with zero manual contacts', async (t) => {
  const open: Open = async () => ({ async send() {}, async close() {} })
  const r = await rig([{ id: 'codex', command: 'codex', label: 'Codex', open }], undefined, {
    routes: [mcp.route, workRoute],
    publicRoute: mcp.publicRoute,
  })
  t.after(() => r.close())

  const cwd = r.node.config.folders[0]!
  const cluster = await r.api('project', { name: 'TY-cluster', mcp: true, node: 'local', driver: 'codex', cwd })
  const qlLead = await r.api('project', {
    name: 'QuantumLab 体系',
    parent: cluster.id,
    note: '负责 QL 研究与因子引擎',
    mcp: true,
    node: 'local',
    driver: 'codex',
    cwd,
  })
  const infraLead = await r.api('project', {
    name: 'Infra 运维',
    parent: cluster.id,
    mcp: true,
    node: 'local',
    driver: 'codex',
    cwd,
  })
  const evalLead = await r.api('project', {
    name: 'Eval 评测',
    parent: cluster.id,
    mcp: true,
  })
  const archivedLead = await r.api('project', {
    name: 'Archived Lead',
    parent: cluster.id,
    archived: true,
    mcp: true,
  })
  const external = await r.api('project', { name: 'External Ops', mcp: true })

  // Verify work.ts re-exports match mail.ts
  assert.equal(workSendMail, sendMail)
  assert.equal(workReplyMail, replyMail)
  assert.equal(workListMail, listMail)

  // Verify pure relation helper
  const s = r.host.store
  assert.equal(contactRelation(s.needProject(cluster.id), s.needProject(qlLead.id)), 'lead')
  assert.equal(contactRelation(s.needProject(qlLead.id), s.needProject(cluster.id)), 'parent')
  assert.equal(contactRelation(s.needProject(qlLead.id), s.needProject(infraLead.id)), 'sibling')
  assert.equal(contactRelation(s.needProject(cluster.id), s.needProject(external.id)), null)
  assert.equal(contactRelation(s.needProject(cluster.id), s.needProject(cluster.id)), null)
  assert.equal(contactRelation(s.needProject(cluster.id), s.needProject(archivedLead.id)), null)
  assert.equal(canContact(s.needProject(qlLead.id), s.needProject(evalLead.id)), true)
  assert.equal(canContact(s.needProject(qlLead.id), s.needProject(external.id)), false)

  const clusterTok = (await r.api('mcp', { project: cluster.id })).secret
  const qlTok = (await r.api('mcp', { project: qlLead.id })).secret
  const infraTok = (await r.api('mcp', { project: infraLead.id })).secret

  // 1. Parent list_contacts returns all 3 active Leads with relation='lead' and rich metadata
  const parentContacts = await callMcp(r.base, clusterTok, 'list_contacts')
  assert.equal(parentContacts.length, 3)
  assert.ok(parentContacts.every((c: any) => c.relation === 'lead' && c.parent === cluster.id))
  const qlEntry = parentContacts.find((c: any) => c.id === qlLead.id)
  assert.deepEqual(qlEntry, {
    id: qlLead.id,
    name: 'QuantumLab 体系',
    relation: 'lead',
    note: '负责 QL 研究与因子引擎',
    parent: cluster.id,
    node: 'local',
    driver: 'codex',
  })
  assert.equal(parentContacts.some((c: any) => c.id === archivedLead.id || c.id === external.id), false)

  // 2. Lead list_contacts returns parent first, then siblings sorted by name
  const qlContacts = await callMcp(r.base, qlTok, 'list_contacts')
  assert.equal(qlContacts[0].id, cluster.id)
  assert.equal(qlContacts[0].relation, 'parent')
  assert.deepEqual(
    qlContacts.slice(1).map((c: any) => ({ id: c.id, relation: c.relation })),
    [
      { id: evalLead.id, relation: 'sibling' },
      { id: infraLead.id, relation: 'sibling' },
    ],
  )

  // 3. Parent -> Lead send_mail + Lead -> Parent reply_message (zero manual contacts)
  const p2l = await callMcp(r.base, clusterTok, 'send_mail', { target: qlLead.id, text: '请汇总本周 QL 进度' })
  assert.equal(p2l.to, qlLead.id)
  assert.equal(p2l.woken, undefined)
  const qlInbox = await callMcp(r.base, qlTok, 'list_mail')
  const receivedByQl = qlInbox.find((m: any) => m.delivery_id === p2l.delivery_id)
  assert.ok(receivedByQl?.seal)
  const l2pReply = await callMcp(r.base, qlTok, 'reply_message', {
    delivery_id: receivedByQl.delivery_id,
    seal: receivedByQl.seal,
    text: 'QL 因子管线已完成验收',
  })
  assert.equal(l2pReply.to, cluster.id)
  assert.equal(l2pReply.in_reply_to, p2l.delivery_id)

  // 4. Lead -> Parent send_mail + Parent reply
  const l2p = await callMcp(r.base, qlTok, 'send_mail', { target: cluster.id, text: '请求分配新机器' })
  const pReply = await callMcp(r.base, clusterTok, 'reply_message', {
    delivery_id: l2p.delivery_id,
    seal: l2p.seal,
    text: '已批准使用 local',
  })
  assert.equal(pReply.to, qlLead.id)

  // 5. Sibling Lead <-> Sibling Lead send_mail + reply_message
  const s2s = await callMcp(r.base, qlTok, 'send_mail', { target: infraLead.id, text: '请帮忙扩容 ClickHouse' })
  assert.equal(s2s.to, infraLead.id)
  const sReply = await callMcp(r.base, infraTok, 'reply_message', {
    delivery_id: s2s.delivery_id,
    seal: s2s.seal,
    text: '今晚 22:00 完成扩容',
  })
  assert.equal(sReply.to, qlLead.id)
})

test('p15 collab: cross-project auth denies by default, allows when listed, and preserves CONTACT_REVOKED on reply', async (t) => {
  const open: Open = async () => ({ async send() {}, async close() {} })
  const r = await rig([{ id: 'codex', command: 'codex', label: 'Codex', open }], undefined, { routes: [workRoute] })
  t.after(() => r.close())

  const projA = r.host.hub.project({ name: 'Project A' })
  const projB = r.host.hub.project({ name: 'Project B' })
  const archivedC = r.host.hub.project({ name: 'Archived C', archived: true })

  // Denied by default for external ID & self ID; archived ID returns 409 PROJECT_ARCHIVED
  assert.throws(
    () => sendMail(r.host.hub, projA.id, projB.id, 'uninvited'),
    (e: unknown) => e instanceof Fault && e.status === 403 && e.code === 'CONTACT_DENIED',
  )
  assert.throws(
    () => sendMail(r.host.hub, projA.id, projA.id, 'self'),
    (e: unknown) => e instanceof Fault && e.status === 403 && e.code === 'CONTACT_DENIED',
  )
  assert.throws(
    () => sendMail(r.host.hub, projA.id, archivedC.id, 'archived'),
    (e: unknown) => e instanceof Fault && e.status === 409 && e.code === 'PROJECT_ARCHIVED',
  )

  // Authorize cross-project contact
  r.host.hub.project({ id: projA.id, contacts: [projB.id] })
  const listA = listContactableProjects(r.host.store, r.host.store.needProject(projA.id))
  assert.deepEqual(
    listA.map((x) => ({ id: x.project.id, relation: x.relation })),
    [{ id: projB.id, relation: 'contact' }],
  )

  const sent = sendMail(r.host.hub, projA.id, projB.id, '跨项目合作邀约')
  assert.equal(sent.to, projB.id)

  // Revoke cross-project contact -> reply MUST throw 403 CONTACT_REVOKED (and even mailOnly+wake MUST reject!)
  r.host.hub.project({ id: projA.id, contacts: [] })
  assert.throws(
    () => replyMail(r.host.hub, sent.deliveryId, '尝试回信', sent.seal, { fromProject: projB.id }),
    (e: unknown) => e instanceof Fault && e.status === 403 && e.code === 'CONTACT_REVOKED',
  )
  assert.throws(
    () => replyMail(r.host.hub, sent.deliveryId, '尝试借 mailOnly 唤醒', sent.seal, { fromProject: projB.id, mailOnly: true, wake: true }),
    (e: unknown) => e instanceof Fault && e.status === 403 && e.code === 'CONTACT_REVOKED',
  )
})

test('p15 collab: ergonomic name resolution, tier priority, ambiguity 409, and zero leakage of external project names', async (t) => {
  const open: Open = async () => ({ async send() {}, async close() {} })
  const r = await rig([{ id: 'codex', command: 'codex', label: 'Codex', open }], undefined, { routes: [workRoute] })
  t.after(() => r.close())

  const cluster = r.host.hub.project({ name: 'TY-cluster' })
  const qlLead = r.host.hub.project({ name: 'QuantumLab 体系', parent: cluster.id })
  const retiredLead = r.host.hub.project({ name: 'Retired Lead', parent: cluster.id, archived: true })

  // Two external organizations with identically named child leads
  const orgA = r.host.hub.project({ name: 'OrgA' })
  const sharedA = r.host.hub.project({ name: 'Backend', parent: orgA.id })
  const orgB = r.host.hub.project({ name: 'OrgB' })
  const sharedB = r.host.hub.project({ name: 'Backend', parent: orgB.id })

  // Completely uncontactable secret external project
  const secretExternal = r.host.hub.project({ name: 'TopSecretAlpha' })

  // Exact name, case-insensitive, and qualified `<parent> / <name>` & `<parent> · <name>`
  const s = r.host.store
  const fromCluster = () => s.needProject(cluster.id)
  assert.equal(resolveMailTarget(s, fromCluster(), 'QuantumLab 体系').id, qlLead.id)
  assert.equal(resolveMailTarget(s, fromCluster(), 'quantumlab 体系').id, qlLead.id)
  assert.equal(resolveMailTarget(s, fromCluster(), 'TY-cluster / QuantumLab 体系').id, qlLead.id)
  assert.equal(resolveMailTarget(s, fromCluster(), 'ty-cluster · quantumlab 体系').id, qlLead.id)
  assert.equal(resolveMailTarget(s, fromCluster(), 'TY-cluster/QuantumLab 体系').id, qlLead.id)

  // Security boundary: uncontactable external project name & archived lead name MUST return 404 without leaking existence
  for (const probe of [secretExternal.name, 'CompletelyMissingName', retiredLead.name]) {
    assert.throws(
      () => sendMail(r.host.hub, cluster.id, probe, 'probe'),
      (e: unknown) =>
        e instanceof Fault &&
        e.status === 404 &&
        e.code === 'NOT_FOUND' &&
        !e.message.includes(secretExternal.name) &&
        !e.message.includes(secretExternal.id),
    )
  }

  // Same-tier ambiguity: both OrgA/Backend and OrgB/Backend are explicit contacts -> 409 AMBIGUOUS_CONTACT
  r.host.hub.project({ id: cluster.id, contacts: [sharedA.id, sharedB.id] })
  assert.throws(
    () => sendMail(r.host.hub, cluster.id, 'Backend', 'who?'),
    (e: unknown) =>
      e instanceof Fault &&
      e.status === 409 &&
      e.code === 'AMBIGUOUS_CONTACT' &&
      e.message.includes(sharedA.id) &&
      e.message.includes(sharedB.id) &&
      e.message.includes('Backend'),
  )
  // Qualified parent disambiguates cleanly
  assert.equal(sendMail(r.host.hub, cluster.id, 'OrgA / Backend', 'for A').to, sharedA.id)
  assert.equal(sendMail(r.host.hub, cluster.id, 'OrgB · Backend', 'for B').to, sharedB.id)

  // Cross-tier priority: cluster's own Lead named 'Backend' beats explicit 'contact' tier
  const ownBackend = r.host.hub.project({ name: 'Backend', parent: cluster.id })
  assert.equal(sendMail(r.host.hub, cluster.id, 'Backend', 'to own lead').to, ownBackend.id)
})

test('p15 collab: wake=true creates non-Turbo topic with delivery_id/seal envelope, enforces hop limit, rate limit, and all safety guards without losing mail', async (t) => {
  const deliveries: Array<{ text: string; settings?: Record<string, string> }> = []
  const open: Open = async (_, emit) => ({
    async send({ id, text, settings }) {
      deliveries.push({ text, settings })
      emit({ type: 'ack', id })
      emit({ type: 'answer', turn: id, id, text: 'received' })
      emit({ type: 'end', turn: id, id, state: 'completed' })
    },
    async close() {},
  })
  const r = await rig([{ id: 'codex', command: 'codex', label: 'Codex', open }], undefined, {
    routes: [mcp.route, workRoute],
    publicRoute: mcp.publicRoute,
  })
  t.after(() => r.close())

  const cwd = r.node.config.folders[0]!
  const turboSettings = {
    model: 'gpt-5',
    effort: 'high',
    mode: 'turbo',
    turboSession: 'true',
    turbo_session: 'true',
    confirmTurbo: 'true',
    permissions: 'turbo',
    permission: 'turbo',
    approvalPolicy: 'turbo',
  }
  assert.deepEqual(safeWakeSettings(turboSettings), { model: 'gpt-5', effort: 'high' })
  // P2-8: safeWakeSettings drops EVERY key in PERMISSION_SETTING_KEYS (eliminating denylist gaps like dontAsk).
  assert.deepEqual(
    safeWakeSettings({
      model: 'claude-sonnet',
      mode: 'dontAsk',
      permissions: 'default',
      permission: 'allow',
      approvalPolicy: 'on-request',
    }),
    { model: 'claude-sonnet' },
  )

  const parent = await r.api('project', {
    name: 'TY-cluster',
    mcp: true,
    node: 'local',
    driver: 'codex',
    cwd,
    settings: turboSettings,
  })
  const lead = await r.api('project', {
    name: 'QuantumLab 体系',
    parent: parent.id,
    mcp: true,
    node: 'local',
    driver: 'codex',
    cwd,
    settings: turboSettings,
  })
  const unconfiguredLead = await r.api('project', {
    name: 'Unconfigured Lead',
    parent: parent.id,
    mcp: true,
  })
  const chatOffLead = await r.api('project', {
    name: 'ChatOff Lead',
    parent: parent.id,
    mcp: true,
    chat: false,
    node: 'local',
    driver: 'codex',
    cwd,
  })

  // 1. Online wake=true via topic-scoped MCP send_mail (by name!): wakes Lead in non-Turbo topic with envelope
  const originTopic = await r.api('topic', { project: parent.id, name: 'Origin Topic', node: 'local', driver: 'codex', cwd })
  const originTopicGrant = ensureTopicGrant(r.host.store, new Map(), originTopic.id, parent.id, 'local')
  const hop1 = await callMcp(r.base, originTopicGrant, 'send_mail', {
    target: 'QuantumLab 体系',
    text: '请立即核查数据口径差异',
    wake: true,
  })
  assert.equal(hop1.woken, true)
  assert.ok(hop1.wakeTopicId)

  await until(() => deliveries.length === 1)
  const wakeTopic1 = r.host.store.needTopic(hop1.wakeTopicId)
  assert.equal(wakeTopic1.project, lead.id)
  assert.equal(wakeTopic1.name, '协作 · 来自 TY-cluster')
  assert.equal(wakeTopic1.settings.mode, undefined)
  assert.equal(wakeTopic1.settings.turboSession, undefined)
  assert.equal(wakeTopic1.settings.turbo_session, undefined)
  assert.equal(wakeTopic1.settings.confirmTurbo, undefined)
  assert.equal(wakeTopic1.settings.permissions, undefined)
  assert.equal(wakeTopic1.settings.permission, undefined)
  assert.equal(wakeTopic1.settings.approvalPolicy, undefined)
  assert.equal(wakeTopic1.settings.model, 'gpt-5')
  assert.equal(wakeTopic1.settings.effort, 'high')

  assert.equal(deliveries[0]!.settings?.mode, undefined)
  assert.equal(deliveries[0]!.settings?.confirmTurbo, undefined)
  assert.equal(deliveries[0]!.settings?.model, 'gpt-5')
  assert.match(deliveries[0]!.text, /\[协作来信 · 来自「TY-cluster」\]/)
  assert.ok(deliveries[0]!.text.includes(hop1.delivery_id))
  assert.ok(deliveries[0]!.text.includes(hop1.seal))
  assert.ok(deliveries[0]!.text.includes('请立即核查数据口径差异'))
  assert.ok(deliveries[0]!.text.includes('reply_message'))

  const meta1 = r.host.store.getMeta<{ depth: number; deliveryId: string; fromProject: string; fromTopic?: string }>('mail-wake', wakeTopic1.id)
  assert.deepEqual(meta1, { depth: 1, deliveryId: hop1.delivery_id, fromProject: parent.id, fromTopic: originTopic.id })

  // 2. Multi-hop loop protection via real topic-scoped MCP tokens:
  //    Hop 1 (from wakeTopic1, depth=1) -> reply_message wake=true -> wakes Parent (depth=2)
  const topic1Grant = ensureTopicGrant(r.host.store, new Map(), wakeTopic1.id, lead.id, 'local')
  const hop2 = await callMcp(r.base, topic1Grant, 'reply_message', {
    delivery_id: hop1.delivery_id,
    seal: hop1.seal,
    text: '已核查完毕，口径已对齐',
    wake: true,
  })
  assert.equal(hop2.woken, true)
  assert.ok(hop2.wakeTopicId)
  await until(() => deliveries.length === 2)
  const wakeTopic2 = r.host.store.needTopic(hop2.wakeTopicId)
  assert.equal(wakeTopic2.project, parent.id)
  assert.equal(
    r.host.store.getMeta<{ depth: number }>('mail-wake', wakeTopic2.id)?.depth,
    MAX_MAIL_WAKE_HOPS,
  )

  //    Hop 2 (from wakeTopic2, depth=2 >= MAX_MAIL_WAKE_HOPS) -> send_mail wake=true MUST NOT wake, MUST still persist mail!
  const beforeLeadInboxCount = listMail(r.host.store, lead.id).length
  const topic2Grant = ensureTopicGrant(r.host.store, new Map(), wakeTopic2.id, parent.id, 'local')
  const hop3 = await callMcp(r.base, topic2Grant, 'send_mail', {
    target: lead.id,
    text: '第三次自动往返应被防循环截断',
    wake: true,
  })
  assert.equal(hop3.woken, false)
  assert.equal(hop3.wakeReason, 'hop_limit_reached')
  assert.equal(hop3.wakeTopicId, undefined)
  assert.equal(listMail(r.host.store, lead.id).length, beforeLeadInboxCount + 1)
  assert.equal(deliveries.length, 2)

  // 2b. P2-8: Missing or foreign fromTopic initializes sourceDepth = MAX_MAIL_WAKE_HOPS - 1 (at most 1 single hop)!
  const parentTok = (await r.api('mcp', { project: parent.id })).secret
  const nodelessWake = await callMcp(r.base, parentTok, 'send_mail', {
    target: lead.id,
    text: '无话题作用域单跳唤醒',
    wake: true,
  })
  assert.equal(nodelessWake.woken, true)
  assert.ok(nodelessWake.wakeTopicId)
  assert.equal(
    r.host.store.getMeta<{ depth: number }>('mail-wake', nodelessWake.wakeTopicId)?.depth,
    MAX_MAIL_WAKE_HOPS,
    'nodeless scope must start at MAX_MAIL_WAKE_HOPS - 1 so recipient lands at MAX_MAIL_WAKE_HOPS',
  )
  const nodelessBounceGrant = ensureTopicGrant(r.host.store, new Map(), nodelessWake.wakeTopicId, lead.id, 'local')
  const nodelessBounce = await callMcp(r.base, nodelessBounceGrant, 'reply_message', {
    delivery_id: nodelessWake.delivery_id,
    seal: nodelessWake.seal,
    text: '单跳后不可再自动弹回',
    wake: true,
  })
  assert.equal(nodelessBounce.woken, false)
  assert.equal(nodelessBounce.wakeReason, 'hop_limit_reached')

  // Spoofed foreign fromTopic (topic belonging to lead.id passed when sending from parent.id) also capped at 1 hop!
  const spoofedRes = sendMail(r.host.hub, parent.id, lead.id, '伪造他项目话题', { wake: true, fromTopic: wakeTopic1.id })
  assert.equal(spoofedRes.woken, true)
  const spoofMeta = r.host.store.getMeta<{ depth: number; fromTopic?: string }>('mail-wake', spoofedRes.wakeTopicId!)
  assert.equal(spoofMeta?.depth, MAX_MAIL_WAKE_HOPS)
  assert.equal(spoofMeta?.fromTopic, undefined)
  await until(() => deliveries.length === 4)

  // 3. Safety guards: every blocked wake still persists the mail cleanly
  //    a) target_unconfigured
  const uncfg = sendMail(r.host.hub, parent.id, unconfiguredLead.id, '未配置节点', { wake: true })
  assert.equal(uncfg.woken, false)
  assert.equal(uncfg.wakeReason, 'target_unconfigured')
  assert.ok(listMail(r.host.store, unconfiguredLead.id).some((m) => m.deliveryId === uncfg.deliveryId))

  //    b) chat_disabled
  const chatOff = sendMail(r.host.hub, parent.id, chatOffLead.id, '对话暂停', { wake: true })
  assert.equal(chatOff.woken, false)
  assert.equal(chatOff.wakeReason, 'chat_disabled')
  assert.ok(listMail(r.host.store, chatOffLead.id).some((m) => m.deliveryId === chatOff.deliveryId))

  //    c) maintenance_paused
  r.host.hub.paused = true
  const pausedRes = sendMail(r.host.hub, parent.id, lead.id, '维护中来信', { wake: true })
  r.host.hub.paused = false
  assert.equal(pausedRes.woken, false)
  assert.equal(pausedRes.wakeReason, 'maintenance_paused')
  assert.ok(listMail(r.host.store, lead.id).some((m) => m.deliveryId === pausedRes.deliveryId))

  //    d) node_offline
  const savedConn = r.host.hub.live.get('local')!
  r.host.hub.live.delete('local')
  const offlineRes = sendMail(r.host.hub, parent.id, lead.id, '离线来信', { wake: true })
  r.host.hub.live.set('local', savedConn)
  assert.equal(offlineRes.woken, false)
  assert.equal(offlineRes.wakeReason, 'node_offline')
  assert.ok(listMail(r.host.store, lead.id).some((m) => m.deliveryId === offlineRes.deliveryId))

  //    e) node_not_allowed (machine out of project scope)
  r.host.store.putMachine({ id: 'other-node', name: 'Other', online: false, platform: 'linux', drivers: [], folders: [] })
  r.host.hub.project({ id: lead.id, machines: ['other-node'] })
  const notAllowedRes = sendMail(r.host.hub, parent.id, lead.id, '范围外机器', { wake: true })
  r.host.hub.project({ id: lead.id, machines: ['local'] })
  assert.equal(notAllowedRes.woken, false)
  assert.equal(notAllowedRes.wakeReason, 'node_not_allowed')
  assert.ok(listMail(r.host.store, lead.id).some((m) => m.deliveryId === notAllowedRes.deliveryId))

  // 4. HTTP routes /api/mail and /api/mail/reply support wake=true
  const httpMail = await r.api<MailMessage>('mail', { from: parent.id, to: 'QuantumLab 体系', text: 'HTTP 唤醒', wake: true })
  assert.equal(httpMail.woken, true)
  assert.ok(httpMail.wakeTopicId)
  const httpReply = await r.api<MailMessage>('mail/reply', {
    deliveryId: httpMail.deliveryId,
    seal: httpMail.seal,
    text: 'HTTP 回信唤醒',
    project: lead.id,
    wake: true,
  })
  assert.equal(httpReply.woken, true)
  assert.ok(httpReply.wakeTopicId)

  // 5. Legacy callbacks.replyMail compatibility in mcp.ts: wake=true works even if callback omits wake
  const leadTok = (await r.api('mcp', { project: lead.id })).secret
  mcp.setMcpCallbacks({
    replyMail: (ctx, project, args) => {
      const deliveryId = String(args.delivery_id)
      const replied = replyMail(ctx.req.hub, deliveryId, String(args.text), String(args.seal), { fromProject: project.id })
      return { ...replied, delivery_id: replied.deliveryId, in_reply_to: replied.replyTo ?? deliveryId }
    },
  })
  t.after(() => mcp.setMcpCallbacks({ replyMail: undefined }))
  const cbReply = await callMcp(r.base, leadTok, 'reply_message', {
    delivery_id: httpMail.deliveryId,
    seal: httpMail.seal,
    text: '通过旧回调也应成功唤醒',
    wake: true,
  })
  assert.equal(cbReply.woken, true)
  assert.ok(cbReply.wakeTopicId)

  // 6. Per-sender sliding-window rate limit (10 wakes per 60s)
  const burstSender = await r.api('project', { name: 'Burst Sender', parent: parent.id, mcp: true })
  for (let i = 0; i < MAIL_WAKE_RATE_LIMIT; i++) {
    const res = sendMail(r.host.hub, burstSender.id, lead.id, `burst-${i}`, { wake: true })
    assert.equal(res.woken, true, `wake #${i + 1} should succeed`)
  }
  const overLimit = sendMail(r.host.hub, burstSender.id, lead.id, 'burst-overflow', { wake: true })
  assert.equal(overLimit.woken, false)
  assert.equal(overLimit.wakeReason, 'rate_limited')
  assert.ok(listMail(r.host.store, lead.id).some((m) => m.deliveryId === overLimit.deliveryId))
})

test('p15 collab: project.contacts.set proposal validates, plans diff, applies, enables cross-project mail, and reverts cleanly', async (t) => {
  const open: Open = async () => ({ async send() {}, async close() {} })
  const r = await rig([{ id: 'codex', command: 'codex', label: 'Codex', open }], undefined, {
    routes: [mcp.route, proposalsRoute, workRoute],
    publicRoute: mcp.publicRoute,
  })
  t.after(() => r.close())

  const projA = await r.api('project', { name: 'Alpha', mcp: true })
  const projB = await r.api('project', { name: 'Beta', mcp: true })
  const archivedProj = await r.api('project', { name: 'Archived', archived: true })
  const tokA = (await r.api('mcp', { project: projA.id })).secret

  // Exposed in CORE_ACTIONS and list_config_actions
  assert.ok(Object.hasOwn(CORE_ACTIONS, 'project.contacts.set'))
  const actionMeta = await callMcp(r.base, tokA, 'list_config_actions', { action_id: 'project.contacts.set' })
  assert.equal(actionMeta.length, 1)
  assert.equal(actionMeta[0].domain, 'project')
  assert.equal(actionMeta[0].delivery, 'proposal')
  assert.equal(actionMeta[0].reversible, true)

  // Rejects self, archived, and nonexistent project IDs
  await assert.rejects(
    callMcp(r.base, tokA, 'propose_config_change', {
      action_id: 'project.contacts.set',
      reason: 'self contact',
      params: { contacts: [projA.id] },
    }),
    /自身/,
  )
  await assert.rejects(
    callMcp(r.base, tokA, 'propose_config_change', {
      action_id: 'project.contacts.set',
      reason: 'archived contact',
      params: { contacts: [archivedProj.id] },
    }),
    /归档/,
  )
  await assert.rejects(
    callMcp(r.base, tokA, 'propose_config_change', {
      action_id: 'project.contacts.set',
      reason: 'missing contact',
      params: { contacts: ['non-existent-id'] },
    }),
    /不存在/,
  )

  // Cross-project send_mail blocked before proposal applied
  await assert.rejects(callMcp(r.base, tokA, 'send_mail', { target: projB.id, text: 'before' }), /没有此联系对象/)

  // Plan -> check structured diff -> approve/apply
  const proposed = await callMcp(r.base, tokA, 'propose_config_change', {
    action_id: 'project.contacts.set',
    reason: '授权与 Beta 跨项目协作',
    params: { contacts: [projB.id] },
  })
  assert.equal(proposed.state, 'pending')
  assert.deepEqual(proposed.before, { contacts: [] })
  assert.deepEqual(proposed.after, { contacts: [projB.id] })
  assert.deepEqual(proposed.diff, [{ path: 'contacts', op: 'replace', before: [], after: [projB.id] }])

  const applied = await r.api('proposals', { id: proposed.id, decision: 'apply' })
  assert.equal(applied.state, 'applied')
  assert.deepEqual(r.host.store.needProject(projA.id).contacts, [projB.id])

  // Cross-project send_mail now succeeds (both by ID and by name!)
  const sent = await callMcp(r.base, tokA, 'send_mail', { target: 'Beta', text: '授权后首次协作' })
  assert.equal(sent.to, projB.id)

  // Revert restores exact prior contacts state (undefined) and re-blocks cross-project send_mail
  const reverted = await r.api('proposal/revert', { id: proposed.id })
  assert.equal(reverted.state, 'reverted')
  assert.equal(r.host.store.needProject(projA.id).contacts, undefined)
  await assert.rejects(callMcp(r.base, tokA, 'send_mail', { target: projB.id, text: 'after revert' }), /没有此联系对象/)

  // Clearing an existing contacts list to [] and reverting back to [projB.id]
  r.host.hub.project({ id: projA.id, contacts: [projB.id] })
  const clearProp = await callMcp(r.base, tokA, 'propose_config_change', {
    action_id: 'project.contacts.set',
    reason: '清空跨项目白名单',
    params: { contacts: [] },
  })
  assert.deepEqual(clearProp.before, { contacts: [projB.id] })
  assert.deepEqual(clearProp.after, { contacts: [] })
  await r.api('proposals', { id: clearProp.id, decision: 'apply' })
  assert.deepEqual(r.host.store.needProject(projA.id).contacts, [])
  await r.api('proposal/revert', { id: clearProp.id })
  assert.deepEqual(r.host.store.needProject(projA.id).contacts, [projB.id])
})
