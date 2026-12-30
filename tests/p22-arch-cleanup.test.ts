import assert from 'node:assert/strict'
import { createHmac, randomBytes, randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { WebSocketServer, type WebSocket } from 'ws'
import { createHost } from '../src/cli/main.ts'
import type { NativeEvent } from '../src/contracts/native.ts'
import { readTurnAlignedEntries } from '../src/host/server.ts'
import { ACTION_CARD_KINDS, createActionCard } from '../src/modules/action-cards.ts'
import { contextPreview } from '../src/modules/continuity.ts'
import * as identity from '../src/modules/identity/index.ts'
import { getDndConfig, getChannelToggles, setDndConfig } from '../src/modules/im/index.ts'
import type { Frame } from '../src/modules/im/wecom.ts'
import { resolveStdioBridgeSecret } from '../src/modules/mcp-client.ts'
import * as mcp from '../src/modules/mcp.ts'
import * as ops from '../src/modules/operations/index.ts'
import { route as proposalsRoute } from '../src/modules/proposals.ts'
import {
  bundle as skillBundle,
  recordNodeSync,
  selectSkills,
  update as updateSkillSource,
  type Source as SkillSource,
} from '../src/modules/skills/index.ts'
import { command as gitCmd, location as wikiLocation } from '../src/modules/wiki/git.ts'
import * as wiki from '../src/modules/wiki/index.ts'
import * as work from '../src/modules/work.ts'
import { rig, startTestHost, until } from './rig.ts'

async function rpc(base: string, token: string, payload: unknown, path = '/mcp') {
  const res = await fetch(`${base}${path}`, {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify(payload),
  })
  return { status: res.status, body: (await res.json()) as any }
}

async function callMcp(base: string, token: string, name: string, args: Record<string, unknown> = {}, path = '/mcp') {
  const { status, body } = await rpc(
    base,
    token,
    { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } },
    path,
  )
  if (status !== 200 || body.error || body.result?.isError) {
    throw new Error(body.error?.message ?? body.result?.content?.[0]?.text ?? `HTTP ${status}`)
  }
  return JSON.parse(body.result.content[0].text)
}

test('Pillar 1 (3A): built-in chat tools auto-mounted without project.mcp, direct external token mint/revoke, TYCHO_MCP_TOKEN_ENV', async (t) => {
  const seenGrants: Array<string | undefined> = []
  const r = await rig(
    [
      {
        id: 'mock',
        label: 'Mock',
        command: 'mock',
        open: async (cfg, emit) => {
          seenGrants.push(cfg.mcp?.[0]?.env?.TYCHO_MCP_GRANT)
          return {
            async send({ id, text }) {
              emit({ type: 'start', id, turn: id })
              emit({ type: 'answer', id, turn: id, text: `echo:${text}` })
              emit({ type: 'end', id, turn: id, state: 'completed' })
            },
            async close() {},
          }
        },
      },
    ],
    undefined,
    { routes: [mcp.route, proposalsRoute, wiki.route, ops.route], publicRoute: mcp.publicRoute },
  )
  t.after(() => r.close())

  // Project created WITHOUT project.mcp (and even mcp: false) STILL auto-mounts built-in chat grant
  const cwd = r.node.config.folders[0]!
  const proj = await r.api('project', { name: 'PlainProj', mcp: false, node: 'local', driver: 'mock', cwd })
  const lead = await r.api('project', { name: 'PlainLead', parent: proj.id })
  const topic = await r.api('topic', { project: proj.id, name: 'AutoTools' })
  await r.send(topic, 'hello')
  await r.done(topic, 1)

  const topicGrant = seenGrants[0]
  assert.ok(topicGrant, 'built-in chat job must auto-mount TYCHO_MCP_GRANT even when project.mcp is false')

  // Internal topic scope works on /mcp AND proposals can be applied without project.mcp === true
  const ctx = await callMcp(r.base, topicGrant!, 'project_context')
  assert.equal(ctx.project.id, proj.id)
  const prop = await callMcp(r.base, topicGrant!, 'propose_config_change', {
    action_id: 'project.icon',
    params: { icon: '🚀' },
    reason: 'set icon',
  })
  const applied = await r.api('proposals', { id: prop.id, decision: 'apply' })
  assert.equal(applied.state, 'applied')

  // External token minting works directly for project / wiki / readonly WITHOUT project.mcp === true
  for (const mode of ['project', 'wiki', 'readonly'] as const) {
    const minted = await r.api('mcp', { project: proj.id, mode })
    assert.ok(minted.secret && minted.mode === mode)
    const ep = mode === 'wiki' ? '/wiki-mcp' : '/mcp'
    const init = await rpc(r.base, minted.secret, { jsonrpc: '2.0', id: 1, method: 'initialize' }, ep)
    assert.equal(init.status, 200)
    assert.ok(init.body.result?.serverInfo)
  }

  // Child Lead token minting works when Parent is active, and revoke immediately invalidates external tokens
  const leadTok = (await r.api('mcp', { project: lead.id, mode: 'project' })).secret as string
  assert.equal((await callMcp(r.base, leadTok, 'project_context')).project.id, lead.id)
  await r.api('mcp', { project: lead.id, revoke: true })
  const afterRevoke = await rpc(r.base, leadTok, { jsonrpc: '2.0', id: 2, method: 'tools/list' })
  assert.equal(afterRevoke.status, 401)

  // Archived project & Child Lead under archived Parent are strictly blocked
  const leadTok2 = (await r.api('mcp', { project: lead.id, mode: 'project' })).secret as string
  await r.api('project', { id: proj.id, archived: true })
  await assert.rejects(r.api('mcp', { project: proj.id, mode: 'project' }))
  await assert.rejects(r.api('mcp', { project: lead.id, mode: 'project' }))
  assert.equal((await rpc(r.base, leadTok2, { jsonrpc: '2.0', id: 3, method: 'tools/list' })).status, 403)

  // mcp-client TYCHO_MCP_TOKEN_ENV resolution priority
  assert.equal(
    resolveStdioBridgeSecret({
      TYCHO_MCP_TOKEN_ENV: 'CUSTOM_TYCHO_SECRET',
      CUSTOM_TYCHO_SECRET: 'tok-from-custom',
      TYCHO_MCP_GRANT: 'tok-fallback',
    }),
    'tok-from-custom',
  )
  assert.equal(
    resolveStdioBridgeSecret(
      {
        TYCHO_MCP_TOKEN_ENV: 'WIKI_CUSTOM_KEY',
        WIKI_CUSTOM_KEY: 'wiki-custom',
        TYCHO_KNOWLEDGE_TOKEN: 'wiki-default',
      },
      '/wiki-mcp',
    ),
    'wiki-custom',
  )
  assert.equal(resolveStdioBridgeSecret({ TYCHO_MCP_GRANT: 'fallback-grant' }), 'fallback-grant')
})

test('Pillar 2 (1A): Wiki Lead inheritance, effectiveAccess, folders, grant union/reset, detach cleanup, ghost removal & closed-loop AI 自动加载', async (t) => {
  const receivedPrompts: string[] = []
  const r = await rig(
    [
      {
        id: 'mock',
        label: 'Mock',
        command: 'mock',
        open: async (_cfg, emit) => ({
          async send({ id, text }) {
            receivedPrompts.push(text)
            emit({ type: 'start', id, turn: id })
            emit({ type: 'answer', id, turn: id, text: 'done' })
            emit({ type: 'end', id, turn: id, state: 'completed' })
          },
          async close() {},
        }),
      },
    ],
    undefined,
    { routes: [mcp.route, proposalsRoute, wiki.route], publicRoute: mcp.publicRoute },
  )
  t.after(() => r.close())

  const cwd = r.node.config.folders[0]!
  const parent = await r.api('project', { name: 'Cluster', node: 'local', driver: 'mock', cwd })
  const leadInherited = await r.api('project', { name: 'ComputeLead', parent: parent.id })
  const leadOverride = await r.api('project', { name: 'DataLead', parent: parent.id })
  const unrelated = await r.api('project', { name: 'OtherProj' })

  const vault = await r.api('wiki/register', { name: 'TeamWiki', projects: [parent.id] })

  // No projects/<ULID> ghost default write prefix when none is granted
  const initialList = (await wiki.tool(r.host.hub, parent.id, 'list_wiki', { vault_id: vault.id })) as any
  assert.deepEqual(initialList.vaults[0].write_path_prefixes, [])
  await assert.rejects(
    wiki.tool(r.host.hub, parent.id, 'write_wiki', {
      vault_id: vault.id,
      path: `projects/${parent.id}/ghost.md`,
      content: '# Ghost\n',
      rationale: 'should fail without explicit write grant',
    }),
  )

  // Seed multi-level pages (including an always_load resident page and a wiki-pinned page)
  await r.api('wiki/page', {
    vault_id: vault.id,
    path: 'cluster/ops/runbook.md',
    content: '---\ntitle: Cluster Runbook\nalways_load: true\n---\n# Runbook\n\nAlways check GPU health first.\n',
  })
  await r.api('wiki/page', {
    vault_id: vault.id,
    path: 'cluster/data/schema.md',
    content: '---\ntitle: Data Schema\n---\n# Schema\n\nPinned reference.\n',
  })
  await r.api('wiki/page', {
    vault_id: vault.id,
    path: 'private/hr.md',
    content: '# HR Private\n',
  })

  // POST /api/wiki/grants: auto-unions writePrefixes into readPrefixes (no 403 contradiction!)
  const parentGrant = await r.api('wiki/grants', {
    vault_id: vault.id,
    project: parent.id,
    readPrefixes: ['cluster/ops'],
    writePrefixes: ['cluster/data'],
  })
  assert.deepEqual(parentGrant.readPrefixes.sort(), ['cluster/data', 'cluster/ops'])
  assert.deepEqual(parentGrant.writePrefixes, ['cluster/data'])

  // No asymmetric trap on new grant: setting readPrefixes alone does NOT force writePrefixes = []
  const asymGrant = await r.api('wiki/grants', {
    vault_id: vault.id,
    project: unrelated.id,
    readPrefixes: ['private'],
  })
  assert.equal(asymGrant.writePrefixes, undefined)

  // Child Lead override + GET /api/wiki effectiveAccess + folders + GET /api/wiki/folders
  await r.api('wiki/grants', {
    vault_id: vault.id,
    project: leadOverride.id,
    readPrefixes: ['cluster/data'],
    writePrefixes: ['cluster/data'],
  })
  const wikiResp = await r.api('wiki')
  const v = wikiResp.vaults.find((x: any) => x.id === vault.id)
  assert.equal(v.effectiveAccess[parent.id].mode, 'direct')
  assert.equal(v.effectiveAccess[parent.id].writable, true)
  assert.equal(v.effectiveAccess[leadInherited.id].mode, 'inherited')
  assert.equal(v.effectiveAccess[leadInherited.id].inheritedFrom, parent.id)
  assert.equal(v.effectiveAccess[leadInherited.id].writable, true)
  assert.equal(v.effectiveAccess[leadOverride.id].mode, 'override')
  assert.equal(v.effectiveAccess[leadOverride.id].inheritedFrom, parent.id)
  assert.deepEqual(v.effectiveAccess[leadOverride.id].readPrefixes, ['cluster/data'])
  assert.deepEqual(v.folders, [
    { path: 'cluster', count: 2 },
    { path: 'cluster/data', count: 1 },
    { path: 'cluster/ops', count: 1 },
    { path: 'private', count: 1 },
  ])
  const foldersEndpoint = await r.api(`wiki/folders?vault_id=${vault.id}`)
  assert.deepEqual(foldersEndpoint.folders, v.folders)

  // Child Lead inheriting Parent access ACTUALLY gets Wiki MCP tools, resources, initialize instructions, continuity, and proposals!
  assert.equal(wiki.vaultAccessible(r.host.store, vault, leadInherited.id), true)
  const leadToken = (await r.api('mcp', { project: leadInherited.id })).secret as string
  const leadTools = (await rpc(r.base, leadToken, { jsonrpc: '2.0', id: 1, method: 'tools/list' })).body.result.tools.map(
    (x: any) => x.name,
  )
  assert.ok(leadTools.includes('list_wiki') && leadTools.includes('read_wiki') && leadTools.includes('write_wiki'))
  const leadInit = await rpc(r.base, leadToken, { jsonrpc: '2.0', id: 2, method: 'initialize' })
  assert.match(leadInit.body.result.instructions ?? '', /Always check GPU health first/)
  const leadRes = (await rpc(r.base, leadToken, { jsonrpc: '2.0', id: 3, method: 'resources/list' })).body.result.resources
  assert.ok(leadRes.some((res: any) => res.uri.includes('runbook.md')))

  // Continuity sees inherited vault for Child Lead
  const srcTopic = await r.api('topic', { project: leadInherited.id, name: 'Src' })
  const dstTopic = await r.api('topic', { project: leadInherited.id, from: srcTopic.id, name: 'Dst' })
  const preview = contextPreview(r.host.store, dstTopic.id)
  assert.ok(preview.onDemand.some((m) => m.kind === 'wiki' && m.ids?.includes(vault.id)))

  // Proposals needVault works for Child Lead + list_wiki includes wiki-pinned pages in resident!
  const pinProp = await callMcp(r.base, leadToken, 'propose_config_change', {
    action_id: 'wiki.pinned.set',
    params: { vault_id: vault.id, pages: ['cluster/data/schema.md'] },
    reason: 'pin schema',
  })
  assert.equal((await r.api('proposals', { id: pinProp.id, decision: 'apply' })).state, 'applied')
  const leadListWiki = (await callMcp(r.base, leadToken, 'list_wiki', { vault_id: vault.id })) as any
  assert.deepEqual(
    leadListWiki.resident.map((p: any) => p.path).sort(),
    ['cluster/data/schema.md', 'cluster/ops/runbook.md'],
  )

  // lead.create proposal without wiki_prefixes leaves it undefined so new Lead inherits Parent cleanly
  const parentTok = (await r.api('mcp', { project: parent.id })).secret as string
  const createLeadProp = await callMcp(r.base, parentTok, 'propose_config_change', {
    action_id: 'lead.create',
    params: { name: 'InfraLead', charter: 'Manage infra' },
    reason: 'new lead',
  })
  await r.api('proposals', { id: createLeadProp.id, decision: 'apply' })
  const infraLead = r.host.store.listProjects().find((p) => p.name === 'InfraLead')!
  assert.equal(r.host.store.getMeta<any>('lead-meta', infraLead.id)?.wiki_prefixes, undefined)
  const infraWiki = (await wiki.tool(r.host.hub, infraLead.id, 'list_wiki', { vault_id: vault.id })) as any
  assert.ok(infraWiki.pages.some((p: any) => p.path === 'cluster/ops/runbook.md'))

  // GET /api/wiki/page includes audienceProjects for always_load pages (while MCP read_wiki omits it)
  const manualPage = await r.api(`wiki/page?vault_id=${vault.id}&path=${encodeURIComponent('cluster/ops/runbook.md')}`)
  assert.ok(Array.isArray(manualPage.audienceProjects))
  assert.ok(manualPage.audienceProjects.some((p: any) => p.id === parent.id && p.mode === 'direct'))
  assert.ok(manualPage.audienceProjects.some((p: any) => p.id === leadInherited.id && p.mode === 'inherited'))
  assert.ok(!manualPage.audienceProjects.some((p: any) => p.id === leadOverride.id))
  const mcpPage = (await wiki.tool(r.host.hub, parent.id, 'read_wiki', {
    cite: `wiki:${vault.id}/cluster/ops/runbook.md`,
  })) as any
  assert.equal(mcpPage.audienceProjects, undefined)

  // Closed-loop AI 自动加载 on outbound chat delivery: Turn 1 injects, Turn 2 skips, edit -> Turn 3 re-injects; events table stays clean!
  const chatTopic = await r.api('topic', { project: leadInherited.id, name: 'ResidentChat' })
  await r.send(chatTopic, 'first question')
  await r.done(chatTopic, 1)
  assert.match(receivedPrompts[0]!, /Always check GPU health first/)
  assert.match(receivedPrompts[0]!, /first question/)
  const storedEvents = await r.entries(chatTopic)
  const userEv1 = storedEvents.find((e) => e.type === 'user')!
  assert.equal(userEv1.text, 'first question', 'visible user event in SQLite must never be polluted with residentContext')

  await r.send(chatTopic, 'second question')
  await r.done(chatTopic, 2)
  assert.equal(receivedPrompts[1], 'second question', 'unchanged resident bundle must not be re-injected on turn 2')

  await r.api('wiki/page', {
    vault_id: vault.id,
    path: 'cluster/ops/runbook.md',
    base_content_sha256: manualPage.content_sha256,
    content: '---\ntitle: Cluster Runbook\nalways_load: true\n---\n# Runbook\n\nUpdated GPU policy v2.\n',
  })
  await r.send(chatTopic, 'third question')
  await r.done(chatTopic, 3)
  assert.match(receivedPrompts[2]!, /Updated GPU policy v2/)

  // Over-24KiB resident bundle falls back to summaries + exact cites + read_wiki instruction
  await r.api('wiki/page', {
    vault_id: vault.id,
    path: 'cluster/ops/huge.md',
    content: `---\ntitle: Huge Resident\nalways_load: true\n---\n# Huge\n\n${'A'.repeat(28_000)}\n`,
  })
  const bigBundle = await wiki.buildResidentWikiContext(r.host.hub, parent.id)
  assert.ok(bigBundle)
  assert.ok(Buffer.byteLength(bigBundle.text, 'utf8') <= wiki.MAX_RESIDENT_INLINE_BYTES)
  assert.match(bigBundle.text, /read_wiki/)
  assert.ok(bigBundle.text.includes('cluster/ops/huge.md'))

  // POST /api/wiki/grants reset: true reverts Lead override cleanly to inherited
  await r.api('wiki/grants', { vault_id: vault.id, project: leadOverride.id, reset: true })
  const afterReset = (await r.api('wiki')).vaults.find((x: any) => x.id === vault.id)
  assert.equal(afterReset.effectiveAccess[leadOverride.id].mode, 'inherited')
  assert.equal(afterReset.grants[leadOverride.id], undefined)

  // POST /api/wiki/detach Parent cleans up orphaned child Lead wiki-grant & wiki-pinned; full detach cleans wiki-pinned
  await r.api('wiki/grants', { vault_id: vault.id, project: leadOverride.id, readPrefixes: ['cluster/data'] })
  await r.api('wiki/detach', { vault_id: vault.id, project: parent.id })
  assert.equal(wiki.getGrant(r.host.store, vault.id, leadOverride.id), undefined)
  assert.equal(r.host.store.getMeta('wiki-pinned', `${leadInherited.id}:${vault.id}`), undefined)
  r.host.store.putMeta('wiki-pinned', `${unrelated.id}:${vault.id}`, ['private/hr.md'], unrelated.id)
  await r.api('wiki/detach', { vault_id: vault.id })
  assert.equal(r.host.store.getMeta('wiki-pinned', `${unrelated.id}:${vault.id}`), undefined)
})

test('Pillar 3 (2A): turn-boundary-aligned /api/entries pagination preserves full turns and backward compat', async (t) => {
  const { host, api } = await startTestHost(t, { prefix: 'tycho-p22-entries-' })
  host.store.putMachine({ id: 'n1', name: 'N1', online: false, platform: 'linux', folders: ['/w'], drivers: [{ id: 'codex', label: 'Codex' }] })
  const proj = host.hub.project({ name: 'ChatProj', node: 'n1', driver: 'codex', cwd: '/w' })
  const topic = host.hub.topic({ project: proj.id, name: 'LongChat' })

  // Seed 8 complete turns, each with user + start + 15 progress/delta + answer + end (19 rows/turn = 152 rows)
  host.store.write(() => {
    let ts = 1_700_000_000_000
    for (let turnIdx = 1; turnIdx <= 8; turnIdx++) {
      const mid = `m-${turnIdx}`
      const tid = `t-${turnIdx}`
      const add = (ev: NativeEvent, tag: string) =>
        host.store.insertEntryEvent(topic.id, ev, ts++, `${tid}:${tag}`)
      add({ type: 'user', id: mid, text: `question-${turnIdx}` }, 'u')
      add({ type: 'start', id: mid, turn: tid }, 's')
      for (let d = 1; d <= 15; d++) add({ type: 'delta', id: mid, turn: tid, text: `d${d}` }, `d${d}`)
      add({ type: 'answer', id: mid, turn: tid, text: `answer-${turnIdx}` }, 'a')
      add({ type: 'end', id: mid, turn: tid, state: 'completed' }, 'e')
    }
  })

  // 1. Legacy ?limit=5 still returns plain Entry[]
  const legacy = await api(`entries?topic=${topic.id}&limit=5`)
  assert.ok(Array.isArray(legacy) && legacy.length === 5)

  // 2. Turn-aligned pagination: turns=3&envelope=1 walks cleanly 3 -> 3 -> 2 without ever splitting a turn!
  const p1 = await api(`entries?topic=${topic.id}&turns=3&envelope=1`)
  assert.equal(p1.hasMore, true)
  assert.equal(p1.entries[0].type, 'user')
  assert.equal(p1.entries[0].text, 'question-6')
  assert.equal(p1.entries.at(-1).type, 'end')
  assert.equal(p1.oldestSeq, p1.entries[0].seq)

  const p2 = await api(`entries?topic=${topic.id}&turns=3&before=${p1.oldestSeq}&envelope=1`)
  assert.equal(p2.hasMore, true)
  assert.equal(p2.entries[0].type, 'user')
  assert.equal(p2.entries[0].text, 'question-3')
  assert.equal(p2.entries.at(-1).type, 'end')

  const p3 = await api(`entries?topic=${topic.id}&turns=3&before=${p2.oldestSeq}&envelope=1`)
  assert.equal(p3.hasMore, false)
  assert.equal(p3.entries[0].type, 'user')
  assert.equal(p3.entries[0].text, 'question-1')
  assert.equal(p3.entries.length + p2.entries.length + p1.entries.length, 8 * 19)

  // 3. Mid-turn maxRows ceiling triggers backward extension up to maxExtend so oldest turn is NOT split!
  const extended = readTurnAlignedEntries(host.store, topic.id, { turns: 5, maxRows: 25, maxExtend: 30 })
  assert.equal(extended.entries[0]!.type, 'user', 'backward extension must reach the oldest included turn user boundary')
  assert.equal(extended.hasMore, true)
})

test('Pillar 4 (Audit Cleanups): usage filters, read_skill pin, webhook DND+Lead inherit, createHost IM hooks, proposals, managedAccountId, inheritance, handoff, cascade, files', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'tycho-p22-p4-'))
  const secret = randomBytes(24).toString('hex')
  const gateway = new WebSocketServer({ port: 0, host: '127.0.0.1' })
  await once(gateway, 'listening')
  const wsPort = (gateway.address() as { port: number }).port
  const frames: Frame[] = []
  let wecomWs!: WebSocket
  gateway.on('connection', (ws) => {
    wecomWs = ws
    ws.on('message', (raw) => {
      const f = JSON.parse(raw.toString()) as Frame
      frames.push(f)
      ws.send(JSON.stringify({ headers: f.headers, errcode: 0, body: { msgid: `m-${f.headers.req_id}` } }))
    })
  })

  const host = createHost({ data: join(dir, 'host'), secret, nodes: {}, port: 0 })
  const base = await host.listen()
  t.after(async () => {
    await host.close()
    for (const c of gateway.clients) c.terminate()
    gateway.close()
    await rm(dir, { recursive: true, force: true, maxRetries: 10 })
  })

  const loginRes = await fetch(`${base}/api/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-tycho': '1' },
    body: JSON.stringify({ secret }),
  })
  const cookie = loginRes.headers.get('set-cookie')!.split(';')[0]!
  const api = async <T = any>(path: string, body?: unknown): Promise<T> => {
    const res = await fetch(`${base}/api/${path}`, {
      method: body !== undefined ? 'POST' : 'GET',
      headers: { cookie, 'x-tycho': '1', ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    })
    const parsed = await res.json().catch(() => null)
    if (!res.ok) throw new Error(parsed?.error ?? `HTTP ${res.status}`)
    return parsed as T
  }

  const workDir = join(dir, 'work')
  await mkdir(workDir, { recursive: true })
  const wireKey = randomBytes(32)
  const connectBox = (id: string) =>
    host.hub.connect(
      {
        id,
        name: id,
        online: true,
        platform: 'linux',
        user: 'alice',
        folders: [workDir],
        drivers: [
          { id: 'codex', adapter: 'codex', label: 'Codex' },
          { id: 'claude', adapter: 'claude', label: 'Claude' },
        ],
      },
      {
        wireKey,
        deliver(p) {
          if (p.type === 'inspect' && p.op === 'activity') {
            host.hub.probe.get(p.id)?.resolve({
              branch: 'main', head: 'abc', detached: false, staged: [], unstaged: [], untracked: [], withheld: [], clean: true, digest: 'd1',
            })
          }
        },
        close() {},
      },
    )
  connectBox('box-a')
  connectBox('box-b')

  // 1. GET /api/usage filters node & driver across summary, byDay, and byRoute
  const pUse = host.hub.project({ name: 'UsageP', node: 'box-a', driver: 'codex', cwd: workDir })
  const tA = host.hub.topic({ project: pUse.id, node: 'box-a', driver: 'codex', cwd: workDir, name: 'TA' })
  const tB = host.hub.topic({ project: pUse.id, node: 'box-b', driver: 'claude', cwd: workDir, name: 'TB' })
  host.hub.record(tA.id, { type: 'end', state: 'completed', detail: { usage: { input_tokens: 100, output_tokens: 20 }, cost: 1 } })
  host.hub.record(tB.id, { type: 'end', state: 'completed', detail: { usage: { input_tokens: 400, output_tokens: 80 }, cost: 4 } })
  const filteredUsage = await api(`usage?node=box-a&driver=codex`)
  assert.equal(filteredUsage.summary.turns, 1)
  assert.equal(filteredUsage.summary.input, 100)
  assert.equal(filteredUsage.byRoute.length, 1)
  assert.equal(filteredUsage.byDay[0].input, 100)

  // 2. 5-arg skills.bundle() resolves granted revision via COMMIT_NS even after un-adopted upstream refresh!
  const upstream = join(workDir, 'skills-up')
  await mkdir(join(upstream, 'skills', 'audit'), { recursive: true })
  await gitCmd(upstream, ['init', '--template=', '-b', 'main'])
  await writeFile(join(upstream, 'skills', 'audit', 'SKILL.md'), '---\nname: Audit\ndescription: v1\n---\nV1_BODY\n')
  await gitCmd(upstream, ['add', '--', 'skills'])
  await gitCmd(upstream, ['commit', '-qm', 'v1'])
  const src1 = (await updateSkillSource(host.store, { action: 'register', name: 'up', remote: upstream, subpath: 'skills' })) as SkillSource
  const v1Rev = src1.skills[0]!.revision
  selectSkills(host.store, { source: src1.id, slug: 'audit', revision: v1Rev, machines: ['box-a'] })
  await writeFile(join(upstream, 'skills', 'audit', 'SKILL.md'), '---\nname: Audit\ndescription: v2\n---\nV2_BODY\n')
  await gitCmd(upstream, ['add', '--', 'skills'])
  await gitCmd(upstream, ['commit', '-qm', 'v2'])
  await updateSkillSource(host.store, { id: src1.id, action: 'refresh', commit: src1.commit })
  const bundled = await skillBundle(host.store, 'box-a', src1.id, 'audit', v1Rev)
  assert.match(Buffer.from(bundled.files[0]!.data, 'base64').toString('utf8'), /V1_BODY/)

  // 3. Parent->Lead inheritance (node/driver/cwd/managedAccountId/archived) + managedAccountId shadowing fix
  const managed = await api('accounts/managed', { name: 'TeamKey', adapter: 'codex', apiKey: 'sk-test-managed-1234567890' })
  const parentProj = host.hub.project({ name: 'ParentCo', node: 'box-a', driver: 'codex', cwd: workDir, managedAccountId: managed.id })
  const childLead = host.hub.project({ name: 'ChildLead', parent: parentProj.id })
  // Child Lead inherits node/driver/cwd on topic creation, schedule creation, mail wake, and managedAccountId!
  const leadTopic = host.hub.topic({ project: childLead.id, name: 'InheritedTopic' })
  assert.equal(leadTopic.node, 'box-a')
  assert.equal(leadTopic.driver, 'codex')
  assert.equal(leadTopic.cwd, workDir)
  const resolvedAuth = identity.resolveManagedAuth(host.store, host.config.data, {
    adapter: 'codex',
    nodeId: 'box-a',
    projectId: childLead.id,
  })
  assert.equal(resolvedAuth?.id, managed.id)
  const rule = work.saveRule(host.hub, { project: childLead.id, title: 'Daily', text: 'check', mode: 'independent', cron: '0 9 * * *', tz: 'UTC' })
  assert.ok(rule.id)
  const mailSent = work.sendMail(host.hub, parentProj.id, childLead.id, 'please check', { wake: true })
  assert.equal(mailSent.woken, true)
  // Clearing via setProjectLoginScope also clears project.settings.managedAccountId (no shadowing!)
  await api('accounts/project-scope', { project: parentProj.id, managedAccountId: null })
  assert.equal(host.store.needProject(parentProj.id).settings?.managedAccountId, undefined)
  assert.equal(
    identity.resolveManagedAuth(host.store, host.config.data, { adapter: 'codex', nodeId: 'box-a', projectId: parentProj.id }),
    undefined,
  )

  // 4. Handoff /api/activity works with project.chat === false
  host.hub.project({ id: parentProj.id, chat: false })
  const act = await api(`activity?topic=${leadTopic.id}`)
  assert.equal(act.branch, 'main')
  host.hub.project({ id: parentProj.id, chat: true })

  // 5. Proposals fixes: project.pin, wiki.vault.register (initialize), inbound.create/toggle (im-source-meta), im.dnd.set (preserve start/end), im.notify.set (im-toggles), machine.paired_policy.set (paired-node-user)
  const tok = (await api('mcp', { project: parentProj.id })).secret as string
  const applyProp = async (action_id: string, params: Record<string, unknown>) => {
    const p = await callMcp(base, tok, 'propose_config_change', { action_id, params, reason: `test ${action_id}` })
    return api('proposals', { id: p.id, decision: 'apply' })
  }
  await applyProp('project.pin', { pinned: true })
  assert.equal(host.store.getMeta('project-pinned', parentProj.id), true)
  assert.equal((await api('state')).projects.find((p: any) => p.id === parentProj.id).pinned, true)

  await applyProp('wiki.vault.register', { name: 'PropVault', branch: 'main' })
  const regVault = host.store.listVaults<any>().find((v) => v.name === 'PropVault')!
  assert.ok(existsSync(join(wikiLocation(host.hub, regVault.id), '.git')), 'wiki.vault.register must initialize git repo')

  const tHook = host.hub.topic({ project: parentProj.id, name: 'Hooks' })
  await applyProp('inbound.create', { topic: tHook.id, name: 'CI', kind: 'tycho-v1', mode: 'session', instruction: 'Handle CI event' })
  const createdSrc = host.store.listImSources<any>().find((s) => s.name === 'CI')!
  assert.equal(host.store.getMeta<any>('im-source-meta', createdSrc.id)?.enabled, true)
  await applyProp('inbound.toggle', { id: createdSrc.id, enabled: false })
  assert.equal(host.store.getMeta<any>('im-source-meta', createdSrc.id)?.enabled, false)

  setDndConfig(host.store, parentProj.id, { enabled: true, start: '23:15', end: '07:45', tz: 'Asia/Shanghai' })
  await applyProp('im.dnd.set', { enabled: false })
  const dndAfter = getDndConfig(host.store, parentProj.id)
  assert.equal(dndAfter.enabled, false)
  assert.equal(dndAfter.start, '23:15')
  assert.equal(dndAfter.end, '07:45')
  // Child Lead inherits Parent DND config!
  assert.equal(getDndConfig(host.store, childLead.id).start, '23:15')

  await applyProp('im.notify.set', { enabled: false, channel: 'wecom' })
  assert.equal(getChannelToggles(host.store, 'wecom').notify, false)
  await applyProp('im.notify.set', { enabled: true, channel: 'wecom' })

  await applyProp('machine.paired_policy.set', { id: 'box-a', policy: 'restricted' })
  assert.equal(host.store.getMeta<any>('paired-node-user', 'box-a')?.accessMode, 'restricted')

  // 6. Webhook alerts routed through dnd.sendAlert() respect quiet hours + Lead parent DND
  await api('im/config', { id: 'bot', secret: 'bot-sec', url: `ws://127.0.0.1:${wsPort}` })
  await until(() => frames.some((f) => f.cmd === 'aibot_subscribe'))
  const binding = await api('im/bind', { project: childLead.id, topic: leadTopic.id, actor: 'u1', group: false })
  setDndConfig(host.store, parentProj.id, { enabled: true, start: '00:00', end: '23:59', tz: 'UTC', digestWindowMs: 60_000 })
  const wh = await api('im/source', { name: 'AlertHook', kind: 'tycho-v1', mode: 'notify', binding: binding.id })
  const stamp = String(Math.floor(Date.now() / 1000))
  const payload = JSON.stringify({ message: 'quiet alert' })
  const sig = createHmac('sha256', wh.secret).update(['v1', stamp, 'ev-dnd-1', childLead.id, payload].join('\n')).digest('hex')
  const whRes = await fetch(`${base}${wh.path}`, {
    method: 'POST',
    body: payload,
    headers: { 'x-tycho-timestamp': stamp, 'x-tycho-event-id': 'ev-dnd-1', 'x-tycho-project': childLead.id, 'x-tycho-signature': sig },
  })
  assert.equal(whRes.status, 200)
  await delay(60)
  assert.equal(frames.filter((f) => f.cmd === 'aibot_send_msg').length, 0, 'webhook notify must be deferred during inherited quiet hours')

  // 7. createHost() IM hooks: 登录 -> real /login?token= session, /login?im_token= redemption, WeCom cards -> real admission & action-card!
  await api('im/toggles', { channel: 'wecom', approveLogin: true, chat: true, notify: true })
  wecomWs.send(JSON.stringify({
    cmd: 'aibot_msg_callback',
    headers: { req_id: 'req-login' },
    body: { msgid: 'm-login', aibotid: 'bot', from: { userid: 'u1' }, chatid: 'u1', chattype: 'single', msgtype: 'text', text: { content: '登录' } },
  }))
  const loginFrame = await until(() => frames.find((f) => f.headers.req_id === 'req-login' && f.body?.stream?.finish))
  const loginUrl = /https?:\/\/[^\s]+\/login\?token=[a-f0-9]+/.exec(loginFrame.body.stream.content)?.[0]
  assert.ok(loginUrl, `expected real login URL with token, got: ${loginFrame.body.stream.content}`)
  const red = await fetch(loginUrl!, { redirect: 'manual' })
  assert.equal(red.status, 302)
  assert.match(red.headers.get('set-cookie') ?? '', /tycho=/)

  // Also verify GET /login?im_token= direct redemption
  const rawImTok = randomBytes(24).toString('base64url')
  const { hash } = await import('../src/modules/im/core.ts')
  host.store.putMeta('im-login-token', hash('im-login-token', rawImTok), { actor: 'u1', channel: 'wecom', expires: Date.now() + 60_000, used: false }, 'wecom')
  const imRed = await fetch(`${base}/login?im_token=${rawImTok}`, { redirect: 'manual' })
  assert.equal(imRed.status, 302)
  assert.match(imRed.headers.get('set-cookie') ?? '', /tycho=/)
  assert.equal((await fetch(`${base}/login?im_token=${rawImTok}`, { redirect: 'manual' })).status, 401)

  // WeCom node admission card -> real auth.decideAdmission()
  const adm = host.auth.createAdmission(host.store, { kind: 'node', ip: '127.0.0.1', nodeName: 'GPU-Box' })
  wecomWs.send(JSON.stringify({
    cmd: 'aibot_event_callback',
    headers: { req_id: 'cb-admit' },
    body: {
      aibotid: 'bot', from: { userid: 'u1' }, chatid: 'u1', chattype: 'single',
      event: { eventtype: 'template_card_event', template_card_event: { task_id: adm.id, event_key: `admit:approve:${adm.id}` } },
    },
  }))
  await until(() => frames.some((f) => f.headers.req_id === 'cb-admit' && f.cmd === 'aibot_respond_update_msg'))
  assert.equal(host.auth.listAdmissions(host.store).find((a) => a.id === adm.id)?.state, 'approved')

  // WeCom approval card -> real ActionCard completion; missing target NEVER replies "已批准"
  assert.ok(ACTION_CARD_KINDS.includes('account_create_api_key'))
  const ac = createActionCard(host.hub, { kind: 'account_rotate_api_key', reason: 'rotate', actor: 'owner', origin: 'owner' })
  wecomWs.send(JSON.stringify({
    cmd: 'aibot_event_callback',
    headers: { req_id: 'cb-ac' },
    body: {
      aibotid: 'bot', from: { userid: 'u1' }, chatid: 'u1', chattype: 'single',
      event: { eventtype: 'template_card_event', template_card_event: { task_id: ac.id, event_key: `approve:${ac.id}` } },
    },
  }))
  await until(() => frames.some((f) => f.headers.req_id === 'cb-ac' && f.cmd === 'aibot_respond_update_msg'))
  assert.equal(host.store.getMeta<any>('action-card', ac.id)?.status, 'completed')

  wecomWs.send(JSON.stringify({
    cmd: 'aibot_event_callback',
    headers: { req_id: 'cb-miss' },
    body: {
      aibotid: 'bot', from: { userid: 'u1' }, chatid: 'u1', chattype: 'single',
      event: { eventtype: 'template_card_event', template_card_event: { task_id: 'nonexistent-id', event_key: 'approve:nonexistent-id' } },
    },
  }))
  const missResp = await until(() => frames.find((f) => f.headers.req_id === 'cb-miss' && f.cmd === 'aibot_respond_update_msg'))
  assert.notEqual(missResp.body.template_card.main_title.title, '已批准')
  assert.equal(host.store.getMeta('im-card-decisions', 'bot:nonexistent-id'), undefined)

  // 8. GET /api/files missing-project returns all files; invalid project returns 404
  host.store.putFile({ path: 'f1', project: parentProj.id, name: 'a.txt', size: 3 })
  assert.ok((await api('files')).some((f: any) => f.path === 'f1'))
  assert.equal((await fetch(`${base}/api/files?project=missing-proj`, { headers: { cookie } })).status, 404)

  // 9. Cascade cleanups: skill-sync-state, mail-wake, mail-wake-rate, topic-create, topic-wiki-resident
  recordNodeSync(host.store, 'box-b', [{ slug: 'audit', revision: v1Rev }])
  host.hub.disconnect('box-b', host.hub.live.get('box-b')!)
  host.hub.removeMachine({ id: 'box-b', forceUnbind: true })
  assert.equal(host.store.getMeta('skill-sync-state', 'box-b'), undefined)

  const tempP = host.hub.project({ name: 'CascadeProj', node: 'box-a', driver: 'codex', cwd: workDir })
  const tempT = host.hub.topic({ project: tempP.id, name: 'TempT', clientCreateId: 'cid-cascade-1' })
  host.store.putMeta('mail-wake', tempT.id, { depth: 1, deliveryId: 'd1', fromProject: parentProj.id }, tempP.id)
  host.store.putMeta('mail-wake-rate', tempP.id, [Date.now()], tempP.id)
  host.store.putMeta('topic-wiki-resident', tempT.id, 'sha-xyz', tempP.id)
  host.hub.deleteTopic({ id: tempT.id })
  assert.equal(host.store.getMeta('topic-create', 'cid-cascade-1'), undefined)
  assert.equal(host.store.getMeta('mail-wake', tempT.id), undefined)
  assert.equal(host.store.getMeta('topic-wiki-resident', tempT.id), undefined)
  host.hub.deleteProject({ id: tempP.id, confirmName: 'CascadeProj' })
  assert.equal(host.store.getMeta('mail-wake-rate', tempP.id), undefined)

  // 10. Round 1 Gate Regressions: unrecognized admit:* -> 未受理 (does not reject admission); admit:reject:* rejects
  const adm2 = host.auth.createAdmission(host.store, { kind: 'node', ip: '127.0.0.1', nodeName: 'GPU-Box-2' })
  wecomWs.send(JSON.stringify({
    cmd: 'aibot_event_callback',
    headers: { req_id: 'cb-admit-bad' },
    body: {
      aibotid: 'bot', from: { userid: 'u1' }, chatid: 'u1', chattype: 'single',
      event: { eventtype: 'template_card_event', template_card_event: { task_id: adm2.id, event_key: `admit:bogus:${adm2.id}` } },
    },
  }))
  const badAdmitResp = await until(() => frames.find((f) => f.headers.req_id === 'cb-admit-bad' && f.cmd === 'aibot_respond_update_msg'))
  assert.equal(badAdmitResp.body.template_card.main_title.title, '未受理')
  assert.equal(host.auth.listAdmissions(host.store).find((a) => a.id === adm2.id)?.state, 'pending')
  assert.equal(host.store.getMeta('im-card-decisions', `bot:${adm2.id}`), undefined)

  wecomWs.send(JSON.stringify({
    cmd: 'aibot_event_callback',
    headers: { req_id: 'cb-admit-rej' },
    body: {
      aibotid: 'bot', from: { userid: 'u1' }, chatid: 'u1', chattype: 'single',
      event: { eventtype: 'template_card_event', template_card_event: { task_id: adm2.id, event_key: `admit:reject:${adm2.id}` } },
    },
  }))
  await until(() => frames.some((f) => f.headers.req_id === 'cb-admit-rej' && f.cmd === 'aibot_respond_update_msg'))
  assert.equal(host.auth.listAdmissions(host.store).find((a) => a.id === adm2.id)?.state, 'denied')

  // 11. Round 1 Gate Regressions: Child Lead 'native' override beats Parent & Global managed API key (no fallback, no 409)
  const managed2 = await api('accounts/managed', { name: 'ParentCodexKey', adapter: 'codex', apiKey: 'sk-test-parent-9876543210' })
  await api('accounts/project-scope', { project: parentProj.id, managedAccountId: managed2.id })
  host.store.putMeta('accounts', 'default', `${identity.MANAGED_PREFERRED_PREFIX}${managed2.id}`)
  const childScope = await api('accounts/project-scope', { project: childLead.id, managedAccountId: 'native' })
  assert.equal(childScope.managedAccountId, 'native')
  assert.equal(host.store.needProject(childLead.id).managedAccountId, 'native')
  assert.equal(host.store.needProject(childLead.id).settings?.managedAccountId, 'native')
  assert.equal(
    identity.resolveManagedAuth(host.store, host.config.data, { adapter: 'codex', nodeId: 'box-a', projectId: childLead.id }),
    undefined,
    'Child Lead native override must not fall back to Parent or Global managed API key (same adapter)',
  )
  assert.equal(
    identity.resolveManagedAuth(host.store, host.config.data, { adapter: 'claude', nodeId: 'box-a', projectId: childLead.id }),
    undefined,
    'Child Lead native override must not throw 409 when Child uses another adapter',
  )
  // Clearing back to null restores inheritance from Parent
  await api('accounts/project-scope', { project: childLead.id, managedAccountId: null })
  assert.equal(
    identity.resolveManagedAuth(host.store, host.config.data, { adapter: 'codex', nodeId: 'box-a', projectId: childLead.id })?.id,
    managed2.id,
  )
  host.store.removeMeta('accounts', 'default')

  // 12. Round 1 Gate Regressions: Switching driver via POST /api/project clears incompatible project-logins.managedAccountId (no 409)
  const drvProj = await api('project', { name: 'DriverSwitch', node: 'box-a', driver: 'codex', cwd: workDir })
  await api('accounts/project-scope', { project: drvProj.id, managedAccountId: managed2.id })
  assert.equal(identity.getProjectLoginScope(host.store, drvProj.id)?.managedAccountId, managed2.id)
  // Simulate ProjectSettings.tsx sending driver='claude' with settings: {} and no explicit managedAccountId
  await api('project', { id: drvProj.id, driver: 'claude', settings: {} })
  assert.equal(identity.getProjectLoginScope(host.store, drvProj.id)?.managedAccountId, undefined)
  assert.equal(host.store.needProject(drvProj.id).managedAccountId, undefined)
  assert.equal(
    identity.resolveManagedAuth(host.store, host.config.data, { adapter: 'claude', nodeId: 'box-a', projectId: drvProj.id }),
    undefined,
  )
  // Also works when settings is omitted entirely on driver switch
  await api('project', { id: drvProj.id, driver: 'codex' })
  await api('accounts/project-scope', { project: drvProj.id, managedAccountId: managed2.id })
  await api('project', { id: drvProj.id, driver: 'claude' })
  assert.equal(identity.getProjectLoginScope(host.store, drvProj.id)?.managedAccountId, undefined)
  assert.equal(host.store.needProject(drvProj.id).managedAccountId, undefined)
  // Explicit incompatible managedAccountId with driver switch still fails with 409
  const badBind = await fetch(`${base}/api/project`, {
    method: 'POST',
    headers: { cookie, 'x-tycho': '1', 'content-type': 'application/json' },
    body: JSON.stringify({ id: drvProj.id, driver: 'claude', managedAccountId: managed2.id }),
  })
  assert.equal(badBind.status, 409)
})

test('Phase 22 Gate Regressions: slash command preserves byte-0 /, empty resident clears cache, multi-project MCP instructions <= 24 KiB', async (t) => {
  const receivedPrompts: string[] = []
  const r = await rig(
    [
      {
        id: 'mock',
        label: 'Mock',
        command: 'mock',
        open: async (_cfg, emit) => ({
          async send({ id, text }) {
            receivedPrompts.push(text)
            emit({ type: 'start', id, turn: id })
            emit({ type: 'answer', id, turn: id, text: 'ok' })
            emit({ type: 'end', id, turn: id, state: 'completed' })
          },
          async close() {},
        }),
      },
    ],
    undefined,
    { routes: [mcp.route, wiki.route], publicRoute: mcp.publicRoute },
  )
  t.after(() => r.close())

  const cwd = r.node.config.folders[0]!
  const projA = await r.api('project', { name: 'SlashProjA', node: 'local', driver: 'mock', cwd })
  const projB = await r.api('project', { name: 'SlashProjB', node: 'local', driver: 'mock', cwd })
  const vault = await r.api('wiki/register', { name: 'GateWiki', projects: [projA.id, projB.id] })
  await r.api('wiki/grants', { vault_id: vault.id, project: projA.id, readPrefixes: ['a'], writePrefixes: ['a'] })
  await r.api('wiki/grants', { vault_id: vault.id, project: projB.id, readPrefixes: ['b'], writePrefixes: ['b'] })

  const residentContent = '---\ntitle: Slash Policy\nalways_load: true\n---\n# Policy\n\nFollow byte-0 rule.\n'
  const savedPage = await r.api('wiki/page', { vault_id: vault.id, path: 'a/policy.md', content: residentContent })
  const topic = await r.api('topic', { project: projA.id, name: 'SlashTopic' })

  // 1. Slash command keeps leading `/` at byte 0 with residentContext appended after
  await r.send(topic, '/compact keep decisions')
  await r.done(topic, 1)
  assert.ok(receivedPrompts[0]!.startsWith('/compact keep decisions\n\n'), `expected byte-0 slash command, got: ${receivedPrompts[0]!.slice(0, 80)}`)
  assert.match(receivedPrompts[0]!, /Follow byte-0 rule/)
  assert.ok(r.host.store.getMeta('topic-wiki-resident', topic.id), 'topic-wiki-resident should be recorded')

  // 2. Emptying resident pages deletes stale topic-wiki-resident so re-enabling same content re-injects cleanly
  const disabled = await r.api('wiki/page', {
    vault_id: vault.id,
    path: 'a/policy.md',
    base_blob: savedPage.blob,
    content: '---\ntitle: Slash Policy\nalways_load: false\n---\n# Policy\n\nFollow byte-0 rule.\n',
  })
  await r.send(topic, 'normal turn while empty')
  await r.done(topic, 2)
  assert.equal(receivedPrompts[1], 'normal turn while empty')
  assert.equal(r.host.store.getMeta('topic-wiki-resident', topic.id), undefined, 'stale topic-wiki-resident must be cleared when empty')

  await r.api('wiki/page', {
    vault_id: vault.id,
    path: 'a/policy.md',
    base_blob: disabled.blob,
    content: residentContent,
  })
  await r.send(topic, 'turn after re-enable')
  await r.done(topic, 3)
  assert.match(receivedPrompts[2]!, /Follow byte-0 rule/, 're-enabling identical resident page must re-inject after cache cleared')
  assert.ok(receivedPrompts[2]!.endsWith('\n\nturn after re-enable'))

  // 3. Multi-project MCP initialize instructions strictly bounded to 24 KiB across projects
  await r.api('wiki/page', {
    vault_id: vault.id,
    path: 'a/big-a.md',
    content: `---\ntitle: Big A\nalways_load: true\n---\n${'X'.repeat(16_000)}\n`,
  })
  await r.api('wiki/page', {
    vault_id: vault.id,
    path: 'b/big-b.md',
    content: `---\ntitle: Big B\nalways_load: true\n---\n${'Y'.repeat(16_000)}\n`,
  })
  const nodeTok = (await r.api('mcp', { node: 'local' })).secret as string
  const initRes = await rpc(r.base, nodeTok, { jsonrpc: '2.0', id: 1, method: 'initialize' })
  assert.equal(initRes.status, 200)
  const instr: string = initRes.body.result.instructions ?? ''
  assert.ok(instr.length > 0, 'expected bounded multi-project instructions')
  assert.ok(
    Buffer.byteLength(instr, 'utf8') <= wiki.MAX_RESIDENT_INLINE_BYTES,
    `expected instructions <= 24 KiB, got ${Buffer.byteLength(instr, 'utf8')} bytes`,
  )
  assert.match(instr, /read_wiki/)
})
