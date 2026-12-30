import { test } from 'node:test'
import { strict as assert } from 'node:assert'
import { setTimeout as delay } from 'node:timers/promises'
import { rig } from './rig.ts'
import { route as mcpRoute, publicRoute as mcpPublic } from '../src/modules/mcp.ts'
import { CORE_ACTIONS, route as proposalsRoute } from '../src/modules/proposals.ts'
import { ACTION_CARD_KINDS } from '../src/modules/action-cards.ts'
import type { Installed } from '../src/node/node.ts'

const stubDriver: Installed = {
  id: 'codex',
  label: 'Codex',
  adapter: 'codex',
  command: 'codex',
  available: true,
  open: async () => {
    throw new Error('not used')
  },
}

async function setup() {
  const r = await rig([stubDriver], undefined, { routes: [mcpRoute, proposalsRoute], publicRoute: mcpPublic })
  const cwd = r.host.store.needMachine('local').folders[0]!
  const project = await r.api('project', { name: 'Alpha', mcp: true, node: 'local', driver: 'codex', cwd })
  const { secret: token } = await r.api('mcp', { project: project.id })

  async function mcp(name: string, args: unknown = {}) {
    const res = await fetch(`${r.base}/mcp`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
    })
    const body = (await res.json()) as any
    if (body.error) throw new Error(body.error.message)
    if (body.result?.isError) throw new Error(body.result.content[0].text)
    return JSON.parse(body.result.content[0].text)
  }

  return { r, cwd, project, mcp }
}

test('catalog exposes 54 Core config actions across 10 domains + all 17 active security Action Cards', async (t) => {
  const { r, mcp } = await setup()
  t.after(() => r.close())

  const all = await mcp('list_config_actions', {})
  const proposals = all.filter((a: any) => a.delivery === 'proposal')
  const cards = all.filter((a: any) => a.delivery === 'action_card')

  assert.equal(proposals.length, Object.keys(CORE_ACTIONS).length)
  assert.ok(proposals.length >= 50, `expected >= 50 core actions, got ${proposals.length}`)
  assert.equal(cards.length, 17)
  assert.deepEqual(
    cards.map((c: any) => c.kind).sort(),
    [...ACTION_CARD_KINDS].sort(),
  )

  const domains = new Set(proposals.map((p: any) => p.domain))
  for (const d of ['project', 'lead', 'topic', 'schedule', 'wiki', 'skills', 'identity', 'im', 'machine', 'settings']) {
    assert.ok(domains.has(d), `missing domain ${d}`)
  }

  // Dropped legacy actions must NOT exist
  for (const dropped of ['host.replay.run', 'executor.assist.trust', 'dispatch.update_task_target']) {
    assert.equal(proposals.some((p: any) => p.action_id === dropped), false)
  }

  // Filter & alias lookup work, and Action Cards cannot be proposed via propose_config_change
  assert.equal((await mcp('list_config_actions', { domain: 'schedule' })).length, 6)
  assert.equal((await mcp('list_config_actions', { action_id: 'trigger.create' })).length, 1)
  await assert.rejects(
    mcp('propose_config_change', { action_id: 'wecom_secret_set', params: {}, reason: 'set secret' }),
    /安全操作卡/,
  )
})

test('upfront validation rejects bad cron, bad tz, AI conversation mode, insecure URLs, bad enums, and secrets', async (t) => {
  const { r, project, mcp } = await setup()
  t.after(() => r.close())
  const topic = await r.api('topic', { project: project.id, name: 'Main' })

  // Bad cron
  await assert.rejects(
    mcp('propose_config_change', {
      action_id: 'schedule.create',
      reason: 'bad cron',
      params: { title: 'Daily', text: 'run', mode: 'independent', cron: '99 99 * * *', tz: 'UTC' },
    }),
    /Cron/,
  )
  // Bad IANA timezone
  await assert.rejects(
    mcp('propose_config_change', {
      action_id: 'schedule.create',
      reason: 'bad tz',
      params: { title: 'Daily', text: 'run', mode: 'independent', cron: '0 9 * * *', tz: 'Mars/Olympus' },
    }),
    /时区/,
  )
  // AI strictly blocked from mode: 'conversation' (both schedule.create and trigger.create alias)
  for (const action_id of ['schedule.create', 'trigger.create']) {
    await assert.rejects(
      mcp('propose_config_change', {
        action_id,
        reason: 'try conversation mode',
        params: { title: 'Chat', text: 'hi', mode: 'conversation', cron: '0 9 * * *', tz: 'Asia/Shanghai' },
      }),
      /conversation/,
    )
  }
  // Bad enum values
  await assert.rejects(
    mcp('propose_config_change', { action_id: 'machine.paired_policy.set', reason: 'bad', params: { id: 'local', policy: 'yolo' } }),
    /配对策略/,
  )
  await assert.rejects(
    mcp('propose_config_change', { action_id: 'im.dnd.set', reason: 'bad clock', params: { enabled: true, start: '25:99' } }),
    /HH:MM/,
  )
  // Non-HTTPS remote URL rejected; loopback HTTP & HTTPS accepted
  await assert.rejects(
    mcp('propose_config_change', { action_id: 'identity.gateway.configure', reason: 'insecure', params: { adapter: 'codex', origin: 'http://api.example.com/v1' } }),
    /HTTPS/,
  )
  await assert.rejects(
    mcp('propose_config_change', { action_id: 'identity.gateway.configure', reason: 'creds in url', params: { adapter: 'codex', origin: 'https://user:pass@api.example.com/v1' } }),
    /密钥|凭据|网关/,
  )
  const loopbackOk = await mcp('propose_config_change', {
    action_id: 'identity.gateway.configure',
    reason: 'local proxy',
    params: { adapter: 'codex', origin: 'http://127.0.0.1:8080/v1', key_env: 'OPENAI_API_KEY' },
  })
  assert.equal(loopbackOk.state, 'pending')

  // Secret fields & secret values rejected upfront
  await assert.rejects(
    mcp('propose_config_change', {
      action_id: 'inbound.create',
      reason: 'create hook with secret',
      params: { topic: topic.id, name: 'CI', kind: 'tycho-v1', secret: 'whsec_1234567890abcdef' },
    }),
    /密钥/,
  )
  await assert.rejects(
    mcp('propose_config_change', {
      action_id: 'inbound.create',
      reason: 'smuggle token in instruction',
      params: { topic: topic.id, name: 'CI', kind: 'tycho-v1', mode: 'session', instruction: 'Use sk-proj-1234567890abcdef to call API' },
    }),
    /密钥/,
  )
  await assert.rejects(
    mcp('propose_config_change', {
      action_id: 'project.rename',
      reason: 'token in reason: ghp_1234567890abcdef1234567890',
      params: { name: 'Beta' },
    }),
    /密钥/,
  )
})

test('structured before/after/diff, atomic pending dedupe, and targeted conflictHash', async (t) => {
  const { r, project, mcp } = await setup()
  t.after(() => r.close())

  // 1. Structured diff + atomic pending dedupe without idempotency_key
  const p1 = await mcp('propose_config_change', { action_id: 'project.rename', reason: 'rename', params: { name: 'Beta' } })
  const p2 = await mcp('propose_config_change', { action_id: 'project.rename', reason: 'rename again', params: { name: 'Beta' } })
  assert.equal(p2.id, p1.id)
  assert.deepEqual(p1.before, { name: 'Alpha' })
  assert.deepEqual(p1.after, { name: 'Beta' })
  assert.deepEqual(p1.diff, [{ path: 'name', op: 'replace', before: 'Alpha', after: 'Beta' }])
  assert.ok(p1.conflictHash)

  // Unrelated project.icon edit does NOT invalidate pending project.rename!
  await r.api('project', { id: project.id, icon: '🌟' })
  const appliedRename = await r.api('proposals', { id: p1.id, decision: 'apply' })
  assert.equal(appliedRename.state, 'applied')
  assert.equal(r.host.store.needProject(project.id).name, 'Beta')

  // 2. Targeted conflictHash: project.icon & project.group edit does NOT invalidate pending schedule proposal!
  const createSched = await mcp('propose_config_change', {
    action_id: 'schedule.create',
    reason: 'daily check',
    params: { title: 'Morning', text: 'check build', mode: 'independent', cron: '0 9 * * *', tz: 'Asia/Shanghai' },
  })
  await r.api('proposals', { id: createSched.id, decision: 'apply' })
  const ruleId = r.host.store.listRules<any>(project.id)[0].id

  const schedUpdate = await mcp('propose_config_change', {
    action_id: 'schedule.update',
    reason: 'move to 10am',
    params: { id: ruleId, cron: '0 10 * * *' },
  })
  const schedMissed = await mcp('propose_config_change', {
    action_id: 'schedule.missed.set',
    reason: 'skip missed',
    params: { id: ruleId, missed: 'skip' },
  })

  // Mutate project icon & group — MUST NOT invalidate pending schedule.update!
  await r.api('project', { id: project.id, icon: '🚀', group: 'platform' })
  const updated = await r.api('proposals', { id: schedUpdate.id, decision: 'apply' })
  assert.equal(updated.state, 'applied')
  assert.equal(r.host.store.needRule<any>(ruleId).cron, '0 10 * * *')

  // Now schedMissed targets the SAME rule that just changed -> MUST fail with conflict!
  await assert.rejects(r.api('proposals', { id: schedMissed.id, decision: 'apply' }), /变化/)
})

test('atomic apply and owner revert (/api/proposal/revert) restore exact prior state across domains', async (t) => {
  const { r, cwd, project, mcp } = await setup()
  t.after(() => r.close())
  const topic = await r.api('topic', { project: project.id, name: 'Ops' })

  const applyAndRevert = async (action_id: string, params: Record<string, unknown>, checkApplied: () => void, checkReverted: () => void) => {
    const p = await mcp('propose_config_change', { action_id, reason: `test ${action_id}`, params })
    const applied = await r.api('proposals', { id: p.id, decision: 'apply' })
    assert.equal(applied.state, 'applied')
    checkApplied()
    const reverted = await r.api('proposal/revert', { id: p.id })
    assert.equal(reverted.state, 'reverted')
    assert.ok(reverted.revertedAt)
    checkReverted()
    await assert.rejects(r.api('proposal/revert', { id: p.id }), /已应用/)
  }

  // project.icon (undefined -> emoji -> undefined)
  await applyAndRevert(
    'project.icon',
    { icon: '🧭' },
    () => assert.equal(r.host.store.needProject(project.id).icon, '🧭'),
    () => assert.equal(r.host.store.needProject(project.id).icon, undefined),
  )

  // project.create (create -> delete)
  const beforeCount = r.host.store.listProjects().length
  await applyAndRevert(
    'project.create',
    { name: 'TempProj', group: 'sandbox' },
    () => assert.equal(r.host.store.listProjects().length, beforeCount + 1),
    () => assert.equal(r.host.store.listProjects().length, beforeCount),
  )

  // lead.create + lead.state.set (apply lead first, then test state.set revert)
  const leadProp = await mcp('propose_config_change', { action_id: 'lead.create', reason: 'sub', params: { name: 'SubA', charter: 'v1' } })
  await r.api('proposals', { id: leadProp.id, decision: 'apply' })
  const lead = r.host.store.listProjects().find((p) => p.parent === project.id)!
  await applyAndRevert(
    'lead.state.set',
    { id: lead.id, state: 'retired' },
    () => {
      const cur = r.host.store.needProject(lead.id)
      assert.equal(cur.archived, true)
      assert.equal(cur.chat, false)
    },
    () => {
      const cur = r.host.store.needProject(lead.id)
      assert.equal(cur.archived, undefined)
      assert.equal(cur.chat, undefined)
    },
  )

  // topic.settings.set
  await applyAndRevert(
    'topic.settings.set',
    { id: topic.id, settings: { model: 'o3', effort: 'high' } },
    () => assert.deepEqual(r.host.store.needTopic(topic.id).settings, { model: 'o3', effort: 'high' }),
    () => assert.deepEqual(r.host.store.needTopic(topic.id).settings, {}),
  )

  // schedule.delete revert restores the deleted rule
  const schedP = await mcp('propose_config_change', {
    action_id: 'schedule.create',
    reason: 'nightly',
    params: { title: 'Nightly', text: 'run', mode: 'independent', cron: '0 2 * * *', tz: 'UTC' },
  })
  await r.api('proposals', { id: schedP.id, decision: 'apply' })
  const ruleId = r.host.store.listRules<any>(project.id)[0].id
  await applyAndRevert(
    'schedule.delete',
    { id: ruleId },
    () => assert.equal(r.host.store.getRule(ruleId), undefined),
    () => assert.equal(r.host.store.needRule<any>(ruleId).title, 'Nightly'),
  )

  // wiki.vault.register + skills.source.add + inbound.create + machine.folders.set + settings.backup.set
  await applyAndRevert(
    'wiki.vault.register',
    { name: 'Docs', branch: 'main', write_prefixes: ['notes'] },
    () => assert.equal(r.host.store.listVaults().length, 1),
    () => assert.equal(r.host.store.listVaults().length, 0),
  )
  await applyAndRevert(
    'skills.source.add',
    { name: 'TeamSkills', remote: 'https://github.com/acme/skills.git' },
    () => assert.equal(r.host.store.listSkillSources().length, 1),
    () => assert.equal(r.host.store.listSkillSources().length, 0),
  )
  await applyAndRevert(
    'inbound.create',
    { topic: topic.id, name: 'GH', kind: 'github', repo: 'acme/app', mode: 'session', instruction: 'Summarize PR' },
    () => assert.equal(r.host.store.listImSources().length, 1),
    () => assert.equal(r.host.store.listImSources().length, 0),
  )
  await applyAndRevert(
    'machine.folders.set',
    { id: 'local', folders: [cwd, `${cwd}-extra`] },
    () => assert.equal(r.host.store.needMachine('local').folders.length, 2),
    () => assert.deepEqual(r.host.store.needMachine('local').folders, [cwd]),
  )
  await applyAndRevert(
    'settings.backup.set',
    { enabled: true, cron: '0 3 * * *', tz: 'Asia/Shanghai', retention_days: 14 },
    () => assert.equal(r.host.store.getMeta<any>('settings', 'backup')?.retention_days, 14),
    () => assert.equal(r.host.store.getMeta('settings', 'backup'), undefined),
  )
})

test('Action Cards lifecycle (open -> in_progress -> complete/cancel/expire) with strict zero-secret echo', async (t) => {
  const { r, project, mcp } = await setup()
  t.after(() => r.close())

  // 1. All 17 active kinds exposed via GET /api/action-cards
  const initial = await r.api('action-cards')
  assert.equal(initial.kinds.length, 17)
  assert.equal(initial.items.length, 0)

  // 2. MCP request_action_card scrubs secrets from reason & strips secret keys from params
  const rawApiSecret = 'sk-proj-SUPERSECRETVALUE1234567890'
  const rawWhSecret = 'whsec_TOPSECRETWEBHOOKVALUE987654321'
  const rawGhToken = 'ghp_1234567890abcdef1234567890abcdef'
  const card = await mcp('request_action_card', {
    kind: 'wecom_secret_set',
    reason: `Please update bot secret=${rawWhSecret} in console`,
    params: { bot: 'bot-1', api_key: rawApiSecret, corpsecret: 'RAW_CORP_SECRET_XYZ', note: `token ${rawGhToken}` },
    idempotency_key: 'card-1',
  })
  assert.equal(card.status, 'open')
  assert.equal(card.kind, 'wecom_secret_set')
  assert.equal(card.params.bot, 'bot-1')
  assert.equal(card.params.api_key, undefined)
  assert.equal(card.params.corpsecret, undefined)
  assert.ok(card.reason.includes('[REDACTED]'))
  assert.ok(!JSON.stringify(card).includes(rawApiSecret))
  assert.ok(!JSON.stringify(card).includes(rawWhSecret))
  assert.ok(!JSON.stringify(card).includes(rawGhToken))
  assert.ok(!JSON.stringify(card).includes('RAW_CORP_SECRET_XYZ'))

  // Idempotent MCP request returns same card
  const dup = await mcp('request_action_card', {
    kind: 'wecom_secret_set',
    reason: `Please update bot secret=${rawWhSecret} in console`,
    params: { bot: 'bot-1', api_key: rawApiSecret, corpsecret: 'RAW_CORP_SECRET_XYZ', note: `token ${rawGhToken}` },
    idempotency_key: 'card-1',
  })
  assert.equal(dup.id, card.id)

  // Cannot complete before start
  await assert.rejects(r.api('action-card/complete', { id: card.id }), /开始/)

  // Start -> Complete with secret-laden receipt -> strictly scrubbed, never persisted
  const started = await r.api('action-card/start', { id: card.id })
  assert.equal(started.status, 'in_progress')
  const completed = await r.api('action-card/complete', {
    id: card.id,
    secret: 'NEVER_PERSIST_THIS_SECRET',
    receipt: `Rotated key ${rawApiSecret} and ${rawWhSecret} successfully`,
  })
  assert.equal(completed.status, 'completed')
  assert.ok(completed.receiptSummary.includes('[REDACTED]'))
  assert.ok(!JSON.stringify(completed).includes(rawApiSecret))
  assert.ok(!JSON.stringify(completed).includes(rawWhSecret))
  assert.ok(!JSON.stringify(completed).includes('NEVER_PERSIST_THIS_SECRET'))

  // Verify raw SQLite meta_kv contains ZERO secret substrings
  const dbDump = JSON.stringify(r.host.store.stmt('SELECT value_json FROM meta_kv').all())
  for (const leak of [rawApiSecret, rawWhSecret, rawGhToken, 'RAW_CORP_SECRET_XYZ', 'NEVER_PERSIST_THIS_SECRET']) {
    assert.ok(!dbDump.includes(leak), `secret leaked into SQLite meta_kv: ${leak}`)
  }

  // Terminal card rejects further transitions
  await assert.rejects(r.api('action-card/cancel', { id: card.id }), /已结束/)

  // 3. Cancel flow (open -> cancelled)
  const toCancel = await r.api('action-card', { kind: 'maintenance_cutover', reason: 'planned cutover', project: project.id })
  const cancelled = await r.api('action-card/cancel', { id: toCancel.id, reason: 'postponed' })
  assert.equal(cancelled.status, 'cancelled')
  await assert.rejects(r.api('action-card/start', { id: toCancel.id }), /已结束/)

  // 4. TTL expiration flow (open -> expired)
  const shortLived = await r.api('action-card', { kind: 'oauth_login_codex', reason: 're-login', ttl_ms: 25 })
  await delay(45)
  await assert.rejects(r.api('action-card/start', { id: shortLived.id }), /已过期/)
  const expiredList = await r.api('action-cards?status=expired')
  assert.ok(expiredList.items.some((c: any) => c.id === shortLived.id && c.status === 'expired'))
})

test('remaining core domains (wiki/skills/identity/im/machine/settings/lead/topic/project) apply and revert cleanly', async (t) => {
  const { r, cwd, project, mcp } = await setup()
  t.after(() => r.close())
  const topic = await r.api('topic', { project: project.id, name: 'T1' })
  const apply = async (action_id: string, params: Record<string, unknown>) => {
    const p = await mcp('propose_config_change', { action_id, reason: action_id, params })
    return r.api('proposals', { id: p.id, decision: 'apply' })
  }
  const roundtrip = async (action_id: string, params: Record<string, unknown>) => {
    const applied = await apply(action_id, params)
    assert.equal(applied.state, 'applied')
    const rev = await r.api('proposal/revert', { id: applied.id })
    assert.equal(rev.state, 'reverted')
  }

  // project.* & lead.* & topic.*
  await roundtrip('project.pin', { pinned: true, order: 5 })
  await roundtrip('project.group', { group: 'core' })
  await roundtrip('project.chat.set', { enabled: false })
  await roundtrip('project.machines.set', { machines: ['local'] })
  await roundtrip('project.folders.set', { folders: [cwd] })
  await roundtrip('project.sources.set', { sources: ['docs'] })
  await roundtrip('project.defaults.set', { settings: { model: 'o3' } })
  await apply('lead.create', { name: 'L1' })
  const lead = r.host.store.listProjects().find((p) => p.parent === project.id)!
  await roundtrip('lead.rename', { id: lead.id, name: 'L2' })
  await roundtrip('lead.charter.set', { id: lead.id, charter: 'Own infra' })
  await roundtrip('lead.wiki_prefixes.set', { id: lead.id, prefixes: ['infra/notes'] })
  await roundtrip('lead.defaults.set', { id: lead.id, node: 'local', driver: 'codex', cwd })
  await roundtrip('project.archive', { project_id: lead.id })
  await roundtrip('topic.rename', { id: topic.id, name: 'T2' })
  await roundtrip('topic.rebind', { id: topic.id, node: 'local', driver: 'codex', cwd })
  await roundtrip('topic.archive', { id: topic.id, archived: true })

  // wiki.*
  await apply('wiki.vault.register', { name: 'KB', branch: 'main' })
  const vault = r.host.store.listVaults<any>()[0]
  await roundtrip('wiki.prefixes.set', { vault_id: vault.id, prefixes: ['shared'] })
  await roundtrip('wiki.pinned.set', { vault_id: vault.id, pages: ['shared/index.md'] })
  await roundtrip('wiki.grant.set', { vault_id: vault.id, projects: [project.id, lead.id] })
  await roundtrip('wiki.vault.detach', { vault_id: vault.id })

  // skills.*
  await apply('skills.source.add', { name: 'S1', remote: 'https://github.com/acme/skills.git' })
  const src = r.host.store.listSkillSources<any>()[0]
  await apply('skills.grant.set', { source: src.id, slug: 'lint', machines: ['local'] })
  await roundtrip('skills.grant.revoke', { source: src.id, slug: 'lint' })
  await roundtrip('skills.source.remove', { id: src.id })
  assert.equal(r.host.store.listSkillGrants(src.id).length, 1)

  // identity.*, im.*, machine.*, settings.*
  r.host.store.putAccountRegistration(JSON.stringify(['codex', 'acct-1']), { adapter: 'codex', identity: 'acct-1', name: 'Main', nodes: ['local'], updated: Date.now() })
  await roundtrip('identity.preferred.set', { adapter: 'codex', identity: 'acct-1' })
  await roundtrip('identity.login.refuse', { node: 'local', adapter: 'codex', reason: 'policy' })
  await roundtrip('identity.login.allow', { node: 'local', adapter: 'codex' })
  await apply('im.binding.set', { topic: topic.id, bot: 'bot-1', actor: 'u-1', channel: 'wecom' })
  const binding = r.host.store.listImBindings<any>(topic.id)[0]
  await apply('inbound.create', { topic: topic.id, name: 'Hook1', kind: 'tycho-v1', mode: 'session', instruction: 'Handle hook' })
  const hook = r.host.store.listImSources<any>()[0]
  await roundtrip('inbound.update', { id: hook.id, name: 'Hook2' })
  await roundtrip('inbound.toggle', { id: hook.id, enabled: false })
  await roundtrip('im.binding.remove', { id: binding.id })
  await roundtrip('im.dnd.set', { enabled: true, start: '22:00', end: '08:00', tz: 'Asia/Shanghai' })
  await roundtrip('im.notify.set', { enabled: true, on_error: true, channel: 'wecom' })
  await roundtrip('machine.note.set', { id: 'local', note: 'primary box' })
  await roundtrip('machine.paired_policy.set', { id: 'local', policy: 'allow' })
  await roundtrip('settings.locale.set', { locale: 'zh-CN' })
  await roundtrip('settings.maintenance.note', { note: 'Planned window' })
})

